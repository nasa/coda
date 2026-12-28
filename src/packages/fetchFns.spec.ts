import type { Socket } from "socket.io-client";
import { watchSocketForExpiredSession } from "./fetchFns";

type EventHandler = (...args: unknown[]) => void;

const createFakeSocket = () => {
  const listeners = new Map<string, Set<EventHandler>>();
  const socket = {
    connected: false,
    on: vi.fn((event: string, handler: EventHandler) => {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(handler);
      return socket;
    }),
    removeAllListeners: vi.fn(() => {
      listeners.clear();
      return socket;
    }),
    disconnect: vi.fn(() => {
      socket.connected = false;
      return socket;
    }),
    fire: (event: string, ...args: unknown[]) => {
      if (event === "connect") socket.connected = true;
      for (const handler of listeners.get(event) ?? []) {
        handler(...args);
      }
    },
  };
  return socket;
};

const flushMicrotasks = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe("watchSocketForExpiredSession", () => {
  let location: { pathname: string; search: string; href: string };

  beforeEach(() => {
    location = {
      pathname: "/",
      search: "?date=2026-10-28&s=4",
      href: "https://coda.fit.nasa.gov/?date=2026-10-28&s=4",
    };
    vi.stubGlobal("window", { location });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    ["401 Unauthorized", { status: 401, type: "basic" }],
    ["opaqueredirect", { status: 0, type: "opaqueredirect" }],
  ])(
    "stops reconnects and redirects to pathname + search when /oauth2/auth returns %s",
    async (_label, response) => {
      const fetchMock = vi.fn().mockResolvedValue(response);
      vi.stubGlobal("fetch", fetchMock);
      const fakeSocket = createFakeSocket();
      const onBeforeRedirect = vi.fn();

      watchSocketForExpiredSession(
        fakeSocket as unknown as Socket<ServerToClientEvents, ClientToServerEvents>,
        onBeforeRedirect
      );

      fakeSocket.fire("connect_error", new Error("websocket error"));
      await flushMicrotasks();

      expect(fetchMock).toHaveBeenCalledWith(
        "/oauth2/auth",
        expect.objectContaining({
          cache: "no-store",
          redirect: "manual",
          signal: expect.any(AbortSignal),
        })
      );
      expect(onBeforeRedirect).toHaveBeenCalledTimes(1);
      expect(fakeSocket.removeAllListeners).toHaveBeenCalledTimes(1);
      expect(fakeSocket.disconnect).toHaveBeenCalledTimes(1);
      expect(location.href).toBe("/?date=2026-10-28&s=4");
    }
  );

  it.each([
    ["202 valid session", () => Promise.resolve({ status: 202, type: "basic" })],
    ["200 local MOCK_USER fallback", () => Promise.resolve({ status: 200, type: "basic" })],
    ["502 auth proxy unavailable", () => Promise.resolve({ status: 502, type: "basic" })],
    ["network failure", () => Promise.reject(new TypeError("Failed to fetch"))],
  ])("does not redirect or disconnect on %s", async (_label, fetchImpl) => {
    vi.stubGlobal("fetch", vi.fn(fetchImpl));
    const fakeSocket = createFakeSocket();
    const onBeforeRedirect = vi.fn();

    watchSocketForExpiredSession(
      fakeSocket as unknown as Socket<ServerToClientEvents, ClientToServerEvents>,
      onBeforeRedirect
    );

    fakeSocket.fire("connect_error", new Error("websocket error"));
    await flushMicrotasks();

    expect(onBeforeRedirect).not.toHaveBeenCalled();
    expect(fakeSocket.removeAllListeners).not.toHaveBeenCalled();
    expect(fakeSocket.disconnect).not.toHaveBeenCalled();
    expect(location.href).toBe("https://coda.fit.nasa.gov/?date=2026-10-28&s=4");
  });

  it("keeps at most one /oauth2/auth probe in flight across repeated connect_error events", async () => {
    let resolveProbe!: (value: { status: number; type: string }) => void;
    const fetchMock = vi.fn(
      () =>
        new Promise<{ status: number; type: string }>((resolve) => {
          resolveProbe = resolve;
        })
    );
    vi.stubGlobal("fetch", fetchMock);
    const fakeSocket = createFakeSocket();

    watchSocketForExpiredSession(
      fakeSocket as unknown as Socket<ServerToClientEvents, ClientToServerEvents>
    );

    fakeSocket.fire("connect_error", new Error("websocket error"));
    fakeSocket.fire("connect_error", new Error("websocket error"));
    expect(fetchMock).toHaveBeenCalledTimes(1);

    resolveProbe({ status: 202, type: "basic" });
    await flushMicrotasks();

    fakeSocket.fire("connect_error", new Error("websocket error"));
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each(["connect", "cleanup"] as const)(
    "aborts and ignores an in-flight probe when %s occurs before it resolves",
    async (trigger) => {
      let capturedSignal: AbortSignal | undefined;
      let resolveProbe!: (value: { status: number; type: string }) => void;
      vi.stubGlobal(
        "fetch",
        vi.fn((_url: string, init?: RequestInit) => {
          capturedSignal = init?.signal ?? undefined;
          return new Promise<{ status: number; type: string }>((resolve) => {
            resolveProbe = resolve;
          });
        })
      );
      const fakeSocket = createFakeSocket();
      const onBeforeRedirect = vi.fn();

      const stop = watchSocketForExpiredSession(
        fakeSocket as unknown as Socket<ServerToClientEvents, ClientToServerEvents>,
        onBeforeRedirect
      );

      fakeSocket.fire("connect_error", new Error("websocket error"));
      if (trigger === "connect") {
        fakeSocket.fire("connect");
      } else {
        stop();
      }
      expect(capturedSignal?.aborted).toBe(true);

      resolveProbe({ status: 401, type: "basic" });
      await flushMicrotasks();

      expect(onBeforeRedirect).not.toHaveBeenCalled();
      expect(fakeSocket.disconnect).not.toHaveBeenCalled();
      expect(location.href).toBe("https://coda.fit.nasa.gov/?date=2026-10-28&s=4");
    }
  );
});
