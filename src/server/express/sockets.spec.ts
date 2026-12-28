// @vitest-environment node
import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Server as SocketServer } from "socket.io";
import { io as ioClient, type Socket as ClientSocket } from "socket.io-client";
import { globalValues } from "./global";
import * as getUserModule from "packages/getUser";
import { emitDataUpdate, emitDataUpdateToSource, INSPECTOR_ROOM, setupSocketIO } from "./sockets";

vi.mock("./routes/db/accessGrants", () => ({
  findRestrictedAccessesForUser: vi.fn().mockResolvedValue([]),
}));

vi.mock("./dataRetrievalScheduler", () => ({
  ALL_DATES_KEY: "notDateDependent",
  dataFetchConfigs: [],
  getSourceDateDataType: vi.fn().mockResolvedValue(null),
}));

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
    globalValues.serverSocketStatus.visitorsData.length = 0;
    globalValues.fetchTrackers = {};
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
      forceNew: true,
      extraHeaders: accessToken !== undefined ? { "X-Access-Token": accessToken } : undefined,
    });

  const connectAuthedClient = async (
    roles: string[],
    auid = "regular",
    displayName = "Regular, User"
  ): Promise<ClientSocket> => {
    const client = connectClient(makeJwt(roles, auid, displayName));
    await new Promise<void>((resolve, reject) => {
      client.once("connect", resolve);
      client.once("connect_error", reject);
    });
    return client;
  };

  const disconnectClient = async (client: ClientSocket): Promise<void> => {
    if (!client.connected) {
      client.disconnect();
      return;
    }
    const serverSocketId = client.id;
    client.disconnect();
    if (serverSocketId) {
      await vi.waitFor(() => expect(ioServer.of("/").sockets.has(serverSocketId)).toBe(false));
    }
  };

  const joinInspector = (client: ClientSocket): Promise<boolean> =>
    client.timeout(1000).emitWithAck("joinInspector") as Promise<boolean>;

  const makeVisitorPayload = (overrides: Record<string, unknown> = {}): VisitorData =>
    ({
      socketId: "client-reported-id",
      dateViewing: "2025-06-15",
      source: "ISS",
      appVersion: { version: "1.0.0", gitCommit: "abc" },
      user: {
        uupic: "123456789",
        email: "regular@nasa.gov",
        auid: "regular",
        givenname: "Regular",
        surname: "User",
        display_name: "Regular, User",
        roles: ["AEGIS-Editor"],
        uscitizen: true,
        legal_permanent_resident: false,
        usperson: true,
        ip_address: "127.0.0.1",
      },
      connectedAt: Date.now(),
      liveVideoEnabled: true,
      ...overrides,
    }) as unknown as VisitorData;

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

  it("rejects a socket connection with a null-payload JWT without leaking a TypeError", async () => {
    const nullPayloadJwt = [
      Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url"),
      Buffer.from("null").toString("base64url"),
      "test-signature",
    ].join(".");
    const client = connectClient(nullPayloadJwt);
    try {
      const error = await new Promise<Error>((resolve, reject) => {
        client.once("connect_error", resolve);
        client.once("connect", () => reject(new Error("Should not connect with null JWT payload")));
      });
      expect(error.message).toBe("Unauthorized: Authentication required");
    } finally {
      client.disconnect();
    }
  });

  it("rejects joinInspector with false acknowledgement from an authenticated non-superuser", async () => {
    const client = await connectAuthedClient(["AEGIS-Editor"], "regular", "Regular, User");
    try {
      const receivedEvents: string[] = [];
      client.on("visitorInspectorUpdate", () => receivedEvents.push("visitorInspectorUpdate"));
      client.on("fetchInspectorUpdate", () => receivedEvents.push("fetchInspectorUpdate"));
      client.on("spacetrackInspectorUpdate", () =>
        receivedEvents.push("spacetrackInspectorUpdate")
      );

      const authorized = await joinInspector(client);
      expect(authorized).toBe(false);

      expect(receivedEvents).toEqual([]);
      const inspectorRoom = ioServer.sockets.adapter.rooms.get(INSPECTOR_ROOM);
      expect(inspectorRoom?.has(client.id ?? "") ?? false).toBe(false);
    } finally {
      await disconnectClient(client);
    }
  });

  it.each([
    ["CODA-Superuser", ["CODA-Superuser"]],
    ["EMSS-Superuser", ["EMSS-Superuser"]],
  ])(
    "acknowledges true and allows joinInspector for an authenticated %s",
    async (_label, roles) => {
      const client = await connectAuthedClient(roles, "admin", "Admin, User");
      try {
        const visitorUpdate = new Promise<VisitorInspectorUpdate>((resolve) =>
          client.once("visitorInspectorUpdate", resolve)
        );
        const fetchUpdate = new Promise<FetchInspectorUpdate>((resolve) =>
          client.once("fetchInspectorUpdate", resolve)
        );
        const spacetrackUpdate = new Promise<SpaceTrackTrackerDataUpdate>((resolve) =>
          client.once("spacetrackInspectorUpdate", resolve)
        );

        const authorized = await joinInspector(client);
        expect(authorized).toBe(true);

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
        await disconnectClient(client);
      }
    }
  );

  it("allows joinInspector without an acknowledgement callback or with a non-function argument", async () => {
    const client = await connectAuthedClient(["CODA-Superuser"], "admin", "Admin, User");
    try {
      const visitorUpdate = new Promise<VisitorInspectorUpdate>((resolve) =>
        client.once("visitorInspectorUpdate", resolve)
      );
      client.emit("joinInspector");
      await visitorUpdate;
      expect(ioServer.sockets.adapter.rooms.get(INSPECTOR_ROOM)?.has(client.id ?? "")).toBe(true);

      const secondUpdate = new Promise<VisitorInspectorUpdate>((resolve) =>
        client.once("visitorInspectorUpdate", resolve)
      );
      (client as unknown as { emit: (event: string, arg: unknown) => void }).emit(
        "joinInspector",
        "not-a-function"
      );
      await secondUpdate;
      expect(ioServer.sockets.adapter.rooms.get(INSPECTOR_ROOM)?.has(client.id ?? "")).toBe(true);
    } finally {
      await disconnectClient(client);
    }
  });

  it("acknowledges false and does not crash if joinInspector throws while checking the user", async () => {
    const client = await connectAuthedClient(["CODA-Superuser"], "admin", "Admin, User");
    const getUserSpy = vi.spyOn(getUserModule, "getUser").mockImplementationOnce(() => {
      throw new TypeError("unexpected auth failure");
    });
    try {
      const authorized = await joinInspector(client);
      expect(authorized).toBe(false);
      expect(
        ioServer.sockets.adapter.rooms.get(INSPECTOR_ROOM)?.has(client.id ?? "") ?? false
      ).toBe(false);
    } finally {
      getUserSpy.mockRestore();
      await disconnectClient(client);
    }
  });

  describe("visitorJoin room validation and prefixing (MF-1)", () => {
    it.each([
      ["an unknown source", { source: "UNKNOWN", dateViewing: "2025-06-15" }],
      ["a prototype key as source", { source: "__proto__", dateViewing: "2025-06-15" }],
      ["an array source", { source: ["ISS"], dateViewing: "2025-06-15" }],
      ["a malformed date", { source: "ISS", dateViewing: "not-a-date" }],
      ["an impossible calendar date", { source: "ISS", dateViewing: "2025-02-30" }],
      [
        "a crafted split of another socket room name",
        { source: "victim", dateViewing: "socketid" },
      ],
    ])(
      "rejects visitorJoin with %s without joining a room or mutating tracking state",
      async (_label, overrides) => {
        const client = await connectAuthedClient(["AEGIS-Editor"], "regular", "Regular, User");
        try {
          const receivedRestrictions: LiveVideoRestrictionUpdate[] = [];
          client.on("liveVideoRestrictionUpdate", (payload) => receivedRestrictions.push(payload));

          client.emit("visitorJoin", makeVisitorPayload(overrides));
          // Wait for server to process earlier events in order
          expect(await joinInspector(client)).toBe(false);

          // Targeted emit to a socket-like room containing "_" must never reach this client
          ioServer.to("victim_socketid").emit("liveVideoRestrictionUpdate", { disabled: true });
          expect(await joinInspector(client)).toBe(false);

          const serverSocket = ioServer.of("/").sockets.get(client.id ?? "");
          expect([...(serverSocket?.rooms ?? [])]).toEqual([client.id]);
          expect(globalValues.serverSocketStatus.visitorsData).toEqual([]);
          expect(globalValues.fetchTrackers).toEqual({});
          expect(receivedRestrictions).toEqual([]);
        } finally {
          await disconnectClient(client);
        }
      }
    );

    it("rejects null visitorJoin payloads without crashing", async () => {
      const client = await connectAuthedClient(["AEGIS-Editor"], "regular", "Regular, User");
      try {
        client.emit("visitorJoin", null as unknown as VisitorData);
        expect(await joinInspector(client)).toBe(false);
        expect(globalValues.serverSocketStatus.visitorsData).toEqual([]);
      } finally {
        await disconnectClient(client);
      }
    });

    it("joins a prefixed viewing room for a valid source and date, delivers updates, and uses server socket.id", async () => {
      const victim = await connectAuthedClient(["AEGIS-Editor"], "victim", "Victim, User");
      const client = await connectAuthedClient(["AEGIS-Editor"], "regular", "Regular, User");
      try {
        victim.emit(
          "visitorJoin",
          makeVisitorPayload({ source: "ISS", dateViewing: "2025-06-15" })
        );
        expect(await joinInspector(victim)).toBe(false);

        // Attempt to spoof victim's socketId in client's visitorJoin payload
        client.emit(
          "visitorJoin",
          makeVisitorPayload({
            socketId: victim.id,
            source: "ISS",
            dateViewing: "2025-06-15",
          })
        );
        expect(await joinInspector(client)).toBe(false);

        const serverSocket = ioServer.of("/").sockets.get(client.id ?? "");
        expect([...(serverSocket?.rooms ?? [])]).toEqual([client.id, "view:ISS:2025-06-15"]);

        // Both visitors must be tracked under their real server socket IDs
        expect(globalValues.serverSocketStatus.visitorsData.map((v) => v.socketId).sort()).toEqual(
          [victim.id, client.id].sort()
        );

        // emitDataUpdate and emitDataUpdateToSource deliver to the prefixed room
        const directUpdate = new Promise<DataUpdate>((resolve) =>
          client.once("dataUpdate", resolve)
        );
        emitDataUpdate({
          source: "ISS",
          dataDate: "2025-06-15",
          dataUpdate: { type: "photos", response: { data: [] } as FetchResponse<unknown> },
        });
        expect((await directUpdate).type).toBe("photos");

        const sourceUpdate = new Promise<DataUpdate>((resolve) =>
          client.once("dataUpdate", resolve)
        );
        emitDataUpdateToSource({
          source: "ISS",
          dataUpdate: { type: "wikiEvas", response: { data: [] } as FetchResponse<unknown> },
        });
        expect((await sourceUpdate).type).toBe("wikiEvas");

        // Re-joining with a new source/date leaves the old room
        client.emit(
          "visitorJoin",
          makeVisitorPayload({ source: "ARTEMIS", dateViewing: "2025-07-01" })
        );
        expect(await joinInspector(client)).toBe(false);
        expect([...(serverSocket?.rooms ?? [])]).toEqual([client.id, "view:ARTEMIS:2025-07-01"]);
      } finally {
        await disconnectClient(client);
        await disconnectClient(victim);
      }
    });
  });
});
