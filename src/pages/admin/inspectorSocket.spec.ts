import { connectInspectorSocket, type InspectorClientSocket } from "./inspectorSocket";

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
    emit: vi.fn(),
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
      if (event === "disconnect") socket.connected = false;
      for (const handler of listeners.get(event) ?? []) {
        handler(...args);
      }
    },
  };
  return socket;
};

const makeUser = (roles: EMSSRole[]): EmssUser => ({
  uupic: "123456789",
  email: "user@nasa.gov",
  auid: "testuser",
  givenname: "Test",
  surname: "User",
  display_name: "User, Test",
  roles,
  uscitizen: true,
  legal_permanent_resident: false,
  usperson: true,
  ip_address: "127.0.0.1",
});

const flushMicrotasks = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

const joinInspectorAcks = (socket: ReturnType<typeof createFakeSocket>) =>
  socket.emit.mock.calls
    .filter(([event]) => event === "joinInspector")
    .map(([, ack]) => ack as (authorized: boolean) => void);

describe("connectInspectorSocket", () => {
  it.each([
    ["a non-superuser", makeUser(["AEGIS-Editor"])],
    ["an authentication error", new Error("Not authenticated")],
  ])("calls onUnauthorized without opening a socket for %s", async (_label, userResult) => {
    const createSocketFn = vi.fn();
    const onConnectionStatusChange = vi.fn();
    const onUnauthorized = vi.fn();
    const registerListeners = vi.fn();

    connectInspectorSocket({
      onConnectionStatusChange,
      onUnauthorized,
      registerListeners,
      getCurrentUserFn: vi.fn().mockResolvedValue(userResult),
      createSocketFn,
      origin: "https://coda.fit.nasa.gov",
    });

    await flushMicrotasks();

    expect(onUnauthorized).toHaveBeenCalledTimes(1);
    expect(createSocketFn).not.toHaveBeenCalled();
    expect(registerListeners).not.toHaveBeenCalled();
    expect(onConnectionStatusChange).not.toHaveBeenCalled();
  });

  it("does not open a socket if cleaned up before getCurrentUser resolves", async () => {
    let resolveUser!: (user: EmssUser) => void;
    const getCurrentUserFn = vi.fn(
      () =>
        new Promise<EmssUser>((resolve) => {
          resolveUser = resolve;
        })
    );
    const createSocketFn = vi.fn();
    const onUnauthorized = vi.fn();

    const cleanup = connectInspectorSocket({
      onConnectionStatusChange: vi.fn(),
      onUnauthorized,
      registerListeners: vi.fn(),
      getCurrentUserFn,
      createSocketFn,
      origin: "https://coda.fit.nasa.gov",
    });

    cleanup();
    resolveUser(makeUser(["CODA-Superuser"]));
    await flushMicrotasks();

    expect(createSocketFn).not.toHaveBeenCalled();
    expect(onUnauthorized).not.toHaveBeenCalled();
  });

  it("reports connected only after joinInspector is acknowledged true, and cleans up on unmount", async () => {
    const fakeSocket = createFakeSocket();
    const onConnectionStatusChange = vi.fn();
    const onConnectionError = vi.fn();
    const onUnauthorized = vi.fn();
    const registerListeners = vi.fn();

    const cleanup = connectInspectorSocket({
      onConnectionStatusChange,
      onConnectionError,
      onUnauthorized,
      registerListeners,
      getCurrentUserFn: vi.fn().mockResolvedValue(makeUser(["CODA-Superuser"])),
      createSocketFn: vi.fn(() => fakeSocket as unknown as InspectorClientSocket),
      origin: "https://coda.fit.nasa.gov",
    });

    await flushMicrotasks();
    expect(onConnectionStatusChange).toHaveBeenCalledWith("connecting");
    expect(registerListeners).toHaveBeenCalledTimes(1);

    // Connect emits joinInspector but must not report "connected" yet
    fakeSocket.fire("connect");
    expect(fakeSocket.emit).toHaveBeenCalledWith("joinInspector", expect.any(Function));
    expect(onConnectionStatusChange).toHaveBeenCalledTimes(1);

    // Server accepts joinInspector
    joinInspectorAcks(fakeSocket)[0](true);
    expect(onConnectionStatusChange).toHaveBeenLastCalledWith("connected");
    expect(onUnauthorized).not.toHaveBeenCalled();

    // Disconnect and reconnect re-joins and waits for acknowledgement again
    fakeSocket.fire("disconnect");
    expect(onConnectionStatusChange).toHaveBeenLastCalledWith("disconnected");

    fakeSocket.fire("connect");
    expect(onConnectionStatusChange).toHaveBeenLastCalledWith("disconnected");
    joinInspectorAcks(fakeSocket)[1](true);
    expect(onConnectionStatusChange).toHaveBeenLastCalledWith("connected");

    // Cleanup leaves inspector room, removes listeners, and disconnects
    cleanup();
    expect(fakeSocket.emit).toHaveBeenCalledWith("leaveInspector");
    expect(fakeSocket.removeAllListeners).toHaveBeenCalledTimes(1);
    expect(fakeSocket.disconnect).toHaveBeenCalledTimes(1);
  });

  it("disconnects and calls onUnauthorized without reporting connected when joinInspector is rejected", async () => {
    const fakeSocket = createFakeSocket();
    const onConnectionStatusChange = vi.fn();
    const onUnauthorized = vi.fn();

    connectInspectorSocket({
      onConnectionStatusChange,
      onUnauthorized,
      registerListeners: vi.fn(),
      getCurrentUserFn: vi.fn().mockResolvedValue(makeUser(["CODA-Superuser"])),
      createSocketFn: vi.fn(() => fakeSocket as unknown as InspectorClientSocket),
      origin: "https://coda.fit.nasa.gov",
    });

    await flushMicrotasks();
    fakeSocket.fire("connect");
    joinInspectorAcks(fakeSocket)[0](false);

    expect(onUnauthorized).toHaveBeenCalledTimes(1);
    expect(onConnectionStatusChange).not.toHaveBeenCalledWith("connected");
    expect(fakeSocket.emit).not.toHaveBeenCalledWith("leaveInspector");
    expect(fakeSocket.removeAllListeners).toHaveBeenCalledTimes(1);
    expect(fakeSocket.disconnect).toHaveBeenCalledTimes(1);
  });

  it("ignores a late joinInspector acknowledgement after cleanup", async () => {
    const fakeSocket = createFakeSocket();
    const onConnectionStatusChange = vi.fn();
    const onUnauthorized = vi.fn();

    const cleanup = connectInspectorSocket({
      onConnectionStatusChange,
      onUnauthorized,
      registerListeners: vi.fn(),
      getCurrentUserFn: vi.fn().mockResolvedValue(makeUser(["CODA-Superuser"])),
      createSocketFn: vi.fn(() => fakeSocket as unknown as InspectorClientSocket),
      origin: "https://coda.fit.nasa.gov",
    });

    await flushMicrotasks();
    fakeSocket.fire("connect");
    const ack = joinInspectorAcks(fakeSocket)[0];

    cleanup();
    onConnectionStatusChange.mockClear();
    ack(false);
    ack(true);

    expect(onConnectionStatusChange).not.toHaveBeenCalled();
    expect(onUnauthorized).not.toHaveBeenCalled();
  });

  it("reports failed status and error message on connect_error", async () => {
    const fakeSocket = createFakeSocket();
    const onConnectionStatusChange = vi.fn();
    const onConnectionError = vi.fn();

    connectInspectorSocket({
      onConnectionStatusChange,
      onConnectionError,
      onUnauthorized: vi.fn(),
      registerListeners: vi.fn(),
      getCurrentUserFn: vi.fn().mockResolvedValue(makeUser(["EMSS-Superuser"])),
      createSocketFn: vi.fn(() => fakeSocket as unknown as InspectorClientSocket),
      origin: "https://coda.fit.nasa.gov",
    });

    await flushMicrotasks();
    fakeSocket.fire("connect_error", new Error("Unauthorized: Authentication required"));

    expect(onConnectionStatusChange).toHaveBeenLastCalledWith("failed");
    expect(onConnectionError).toHaveBeenLastCalledWith("Unauthorized: Authentication required");
  });

  it("disconnects and redirects to the current URL when connect_error finds an expired session", async () => {
    const fakeSocket = createFakeSocket();
    const onUnauthorized = vi.fn();
    const location = {
      pathname: "/admin/socket-status",
      search: "?filter=active",
      href: "https://coda.fit.nasa.gov/admin/socket-status?filter=active",
    };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 401 })));
    vi.stubGlobal("window", { location });

    try {
      connectInspectorSocket({
        onConnectionStatusChange: vi.fn(),
        onUnauthorized,
        registerListeners: vi.fn(),
        getCurrentUserFn: vi.fn().mockResolvedValue(makeUser(["CODA-Superuser"])),
        createSocketFn: vi.fn(() => fakeSocket as unknown as InspectorClientSocket),
        origin: "https://coda.fit.nasa.gov",
      });

      await flushMicrotasks();
      fakeSocket.fire("connect_error", new Error("websocket error"));
      await flushMicrotasks();

      expect(fakeSocket.removeAllListeners).toHaveBeenCalledTimes(1);
      expect(fakeSocket.disconnect).toHaveBeenCalledTimes(1);
      expect(location.href).toBe("/admin/socket-status?filter=active");
      expect(onUnauthorized).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
