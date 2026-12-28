import {
  FetchFn,
  FetchJsonWithAuth,
  createFetchWithAuthFunctions,
  webAuthPopup,
} from "@emss/oauth2-proxy-frontend";
import type { Socket } from "socket.io-client";
import ConsoleLogger from "utils/logging/consoleLogger";

export let fetchWithAuth: FetchFn = async () => {
  throw new Error("fetchWithAuth() must be initialized first");
};

export let fetchJsonWithAuth: FetchJsonWithAuth = () => {
  throw new Error("fetchJsonWithAuth() must be initialized first");
};

export const setupFetchFns = (fqdn: string = ""): void => {
  const functions = createFetchWithAuthFunctions(
    webAuthPopup,
    fqdn + "/login",
    fqdn + "/oauth2/userinfo"
  );

  fetchWithAuth = functions.fetchWithAuth;
  fetchJsonWithAuth = functions.fetchJsonWithAuth;
};

type AuthWatchedSocket = Pick<
  Socket<ServerToClientEvents, ClientToServerEvents>,
  "connected" | "on" | "removeAllListeners" | "disconnect"
>;

/**
 * Probes `/oauth2/auth` when a Socket.IO connection fails. If the Launchpad session has expired
 * (`401` or `opaqueredirect`), runs `onBeforeRedirect`, disconnects the socket to stop reconnects,
 * and navigates to the current path and query string so nginx (or Vite shared auth) sends the user
 * through Launchpad and returns them to the same view.
 */
export const watchSocketForExpiredSession = (
  socket: AuthWatchedSocket,
  onBeforeRedirect?: () => void
): (() => void) => {
  let active = true;
  let controller: AbortController | null = null;

  const abortProbe = (): void => {
    controller?.abort();
    controller = null;
  };

  socket.on("connect", abortProbe);
  socket.on("connect_error", () => {
    if (!active || controller || socket.connected) return;
    const probeController = new AbortController();
    controller = probeController;

    void (async () => {
      try {
        const response = await fetch("/oauth2/auth", {
          cache: "no-store",
          redirect: "manual",
          signal: probeController.signal,
        });
        if (!active || probeController.signal.aborted || socket.connected) return;
        if (response.status === 401 || response.type === "opaqueredirect") {
          active = false;
          ConsoleLogger.warn(
            "Launchpad session expired while socket was disconnected; redirecting to refresh authentication."
          );
          onBeforeRedirect?.();
          socket.removeAllListeners();
          socket.disconnect();
          window.location.href = window.location.pathname + window.location.search;
        }
      } catch {
        // Server unreachable, offline, or probe aborted; let Socket.IO keep retrying.
      } finally {
        if (controller === probeController) {
          controller = null;
        }
      }
    })();
  });

  return () => {
    active = false;
    abortProbe();
  };
};
