import { io } from "socket.io-client";
import type { Socket } from "socket.io-client";
import { watchSocketForExpiredSession } from "packages/fetchFns";
import { getCurrentUser } from "packages/getCurrentUser";
import { isSuperuser } from "utils/user";

export const INSPECTOR_SOCKET_PATH = "/api/v1/socketio";

export type InspectorClientSocket = Socket<ServerToClientEvents, ClientToServerEvents>;

export interface ConnectInspectorSocketOptions {
  onConnectionStatusChange: (status: ConnectionStatus) => void;
  onConnectionError?: (error: string | null) => void;
  onUnauthorized: () => void;
  registerListeners: (socket: InspectorClientSocket, isActive: () => boolean) => void;
  getCurrentUserFn?: typeof getCurrentUser;
  createSocketFn?: (origin: string) => InspectorClientSocket;
  origin?: string;
}

const defaultCreateSocket = (origin: string): InspectorClientSocket =>
  io(origin, {
    transports: ["websocket"],
    upgrade: true,
    path: INSPECTOR_SOCKET_PATH,
  });

/**
 * Verifies superuser access, connects an inspector Socket.IO client, and joins the inspector room.
 * Reports "connected" only after the server acknowledges the join as authorized; disconnects and
 * invokes `onUnauthorized` if the user is not a superuser or the server rejects `joinInspector`.
 * Returns a synchronous cleanup function suitable for React `useEffect`.
 */
export const connectInspectorSocket = ({
  onConnectionStatusChange,
  onConnectionError,
  onUnauthorized,
  registerListeners,
  getCurrentUserFn = getCurrentUser,
  createSocketFn = defaultCreateSocket,
  origin,
}: ConnectInspectorSocketOptions): (() => void) => {
  let active = true;
  let socket: InspectorClientSocket | null = null;
  let stopWatchingAuth: (() => void) | null = null;

  const teardown = (leaveRoom: boolean): void => {
    stopWatchingAuth?.();
    stopWatchingAuth = null;
    if (!socket) return;
    const current = socket;
    socket = null;
    if (leaveRoom && current.connected) {
      current.emit("leaveInspector");
    }
    current.removeAllListeners();
    current.disconnect();
  };

  void (async () => {
    let user: EmssUser | Error;
    try {
      user = await getCurrentUserFn();
    } catch {
      if (active) onUnauthorized();
      return;
    }
    if (!active) return;

    if (user instanceof Error || !isSuperuser(user)) {
      onUnauthorized();
      return;
    }

    onConnectionStatusChange("connecting");
    onConnectionError?.(null);

    const nextSocket = createSocketFn(origin ?? window.location.origin);
    socket = nextSocket;
    stopWatchingAuth = watchSocketForExpiredSession(nextSocket, () => {
      active = false;
      stopWatchingAuth = null;
      socket = null;
    });

    nextSocket.on("connect", () => {
      if (!active) return;
      nextSocket.emit("joinInspector", (authorized: boolean) => {
        if (!active) return;
        if (authorized) {
          onConnectionStatusChange("connected");
          onConnectionError?.(null);
        } else {
          active = false;
          teardown(false);
          onUnauthorized();
        }
      });
    });

    nextSocket.on("disconnect", () => {
      if (!active) return;
      onConnectionStatusChange("disconnected");
    });

    nextSocket.on("connect_error", (error) => {
      if (!active) return;
      onConnectionStatusChange("failed");
      onConnectionError?.(error?.message ?? "Socket connection error");
    });

    registerListeners(nextSocket, () => active);
  })();

  return () => {
    active = false;
    teardown(true);
  };
};
