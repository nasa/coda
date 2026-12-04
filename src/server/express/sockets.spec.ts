// @vitest-environment node
import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Server as SocketServer } from "socket.io";
import { io as ioClient, type Socket as ClientSocket } from "socket.io-client";
import { globalValues } from "./global";
import { INSPECTOR_ROOM, setupSocketIO } from "./sockets";

const makeJwt = (roles: string[], auid = "testuser", displayName = "User, Test"): string =>
  [
    Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url"),
    Buffer.from(
      JSON.stringify({
        nasa_employeenumber: "123456789",
        nasa_email: `${auid}@nasa.gov`,
        nasa_auid: auid,
        nasa_givenname: "Test",
        nasa_surname: "User",
        nasa_displayname: displayName,
        nasa_role: roles,
        nasa_uscitizen: "us_citizen",
        nasa_uslpr: "not_us_lpr",
        nasa_usperson: "us_person",
      })
    ).toString("base64url"),
    "test-signature",
  ].join(".");

describe("Socket.IO authentication and inspector authorization (VDP-3656)", () => {
  let httpServer: HttpServer;
  let ioServer: SocketServer<
    ClientToServerEvents,
    ServerToClientEvents,
    InterServerEvents,
    Record<string, never>
  >;
  let baseUrl: string;
  const originalMockUser = process.env.MOCK_USER;

  beforeAll(async () => {
    process.env.MOCK_USER = "false";
    httpServer = createServer();
    ioServer = new SocketServer(httpServer, {
      transports: ["websocket"],
      path: "/api/v1/socketio",
      addTrailingSlash: false,
    });
    globalValues.socketio = ioServer;
    setupSocketIO();
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    baseUrl = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`;
  });

  beforeEach(() => {
    globalValues.serverSocketStatus.visitorsData = [];
  });

  afterAll(async () => {
    if (globalValues.socketInterval) {
      clearInterval(globalValues.socketInterval);
      globalValues.socketInterval = null;
    }
    await new Promise<void>((resolve) => ioServer.close(() => resolve()));
    globalValues.socketio = null;
    if (originalMockUser === undefined) {
      delete process.env.MOCK_USER;
    } else {
      process.env.MOCK_USER = originalMockUser;
    }
  });

  const connectClient = (accessToken?: string): ClientSocket =>
    ioClient(baseUrl, {
      path: "/api/v1/socketio",
      transports: ["websocket"],
      reconnection: false,
      extraHeaders: accessToken !== undefined ? { "X-Access-Token": accessToken } : undefined,
    });

  it("rejects an unauthenticated socket connection without X-Access-Token", async () => {
    const client = connectClient();
    try {
      const error = await new Promise<Error>((resolve, reject) => {
        client.once("connect_error", resolve);
        client.once("connect", () => reject(new Error("Should not connect without auth")));
      });
      expect(error.message).toBe("Unauthorized: Authentication required");
    } finally {
      client.disconnect();
    }
  });

  it("rejects a socket connection with a malformed X-Access-Token", async () => {
    const client = connectClient("not-a-valid-jwt");
    try {
      const error = await new Promise<Error>((resolve, reject) => {
        client.once("connect_error", resolve);
        client.once("connect", () => reject(new Error("Should not connect with invalid JWT")));
      });
      expect(error.message).toBe("Unauthorized: Authentication required");
    } finally {
      client.disconnect();
    }
  });

  it("ignores joinInspector from an authenticated non-superuser", async () => {
    const client = connectClient(makeJwt(["AEGIS-Editor"], "regular", "Regular, User"));
    try {
      await new Promise<void>((resolve, reject) => {
        client.once("connect", resolve);
        client.once("connect_error", reject);
      });

      const receivedEvents: string[] = [];
      client.on("visitorInspectorUpdate", () => receivedEvents.push("visitorInspectorUpdate"));
      client.on("fetchInspectorUpdate", () => receivedEvents.push("fetchInspectorUpdate"));
      client.on("spacetrackInspectorUpdate", () =>
        receivedEvents.push("spacetrackInspectorUpdate")
      );

      client.emit("joinInspector");
      await new Promise<void>((resolve) => setTimeout(resolve, 250));

      expect(receivedEvents).toEqual([]);
      const inspectorRoom = ioServer.sockets.adapter.rooms.get(INSPECTOR_ROOM);
      expect(inspectorRoom?.has(client.id ?? "") ?? false).toBe(false);
    } finally {
      client.disconnect();
    }
  });

  it.each([
    ["CODA-Superuser", ["CODA-Superuser"]],
    ["EMSS-Superuser", ["EMSS-Superuser"]],
  ])("allows joinInspector for an authenticated %s", async (_label, roles) => {
    const client = connectClient(makeJwt(roles, "admin", "Admin, User"));
    try {
      await new Promise<void>((resolve, reject) => {
        client.once("connect", resolve);
        client.once("connect_error", reject);
      });

      const visitorUpdate = new Promise<VisitorInspectorUpdate>((resolve) =>
        client.once("visitorInspectorUpdate", resolve)
      );
      const fetchUpdate = new Promise<FetchInspectorUpdate>((resolve) =>
        client.once("fetchInspectorUpdate", resolve)
      );
      const spacetrackUpdate = new Promise<SpaceTrackTrackerDataUpdate>((resolve) =>
        client.once("spacetrackInspectorUpdate", resolve)
      );

      client.emit("joinInspector");

      const [visitors, fetches, spacetrack] = await Promise.all([
        visitorUpdate,
        fetchUpdate,
        spacetrackUpdate,
      ]);
      expect(visitors.visitorsData).toEqual([]);
      expect(fetches.fetchTrackersSanitized).toBeDefined();
      expect(spacetrack.status).toBeDefined();
      expect(ioServer.sockets.adapter.rooms.get(INSPECTOR_ROOM)?.has(client.id ?? "")).toBe(true);
    } finally {
      client.disconnect();
    }
  });
});
