import isEqual from "lodash/isEqual";
import { setupFetchFns, fetchWithAuth } from "packages/fetchFns";
import { getCurrentUser } from "packages/getCurrentUser";
import ConsoleLogger from "utils/logging/consoleLogger";
import { Dispatch, FunctionComponent, SetStateAction, useEffect, useRef, useState } from "react";
import { io } from "socket.io-client";
import type { Socket } from "socket.io-client";
import { addDayNight } from "store/daynight";
import { addEphemera } from "store/ephemera";
import { setGPSTracks } from "store/gps";
import { setGraphsManifest } from "store/graphs";
import { addPhotos, buildPhotoCollections, setCollectionFilters } from "store/photos";
import { addSequences } from "store/sequences";
import { setPcdAudioData, clearPcdAudioData } from "store/pcdAudio";
import { setLiveVideoEnabled } from "store/user";
import { addVideos, setMtxPlayback, setRestrictedManifest } from "store/videos";
import { useAppDispatch } from "utils/useAppDispatch";
import { refEqual, useAppSelector } from "utils/useAppSelector";
import { isDataTypeValidForSource } from "utils/sourceDataTypeMap";
import { usePlayheadDate } from "store/hooks";

/**
 * Callers pass an origin (`https://coda.fit.nasa.gov`), so compare its hostname. Fall back to
 * comparing the raw string when `URL` cannot parse it.
 */
export const isProductionServerURL = (serverURL: string): boolean => {
  try {
    return new URL(serverURL).hostname === "coda.fit.nasa.gov";
  } catch {
    return serverURL === "coda.fit.nasa.gov";
  }
};

const SocketClient: FunctionComponent<{
  socketStatus: ClientSocketStatus;
  setSocketStatus: Dispatch<SetStateAction<ClientSocketStatus>>;
}> = ({ socketStatus, setSocketStatus }) => {
  const dispatch = useAppDispatch();
  const playheadDate = usePlayheadDate();

  const source = useAppSelector((state) => state.framework.source, refEqual);

  //socket connection
  const socket = useRef<Socket<ServerToClientEvents, ClientToServerEvents>>(null);

  const [user, setUser] = useState<EmssUser | undefined>(undefined);

  // Ensure the user is logged in and get the user data
  useEffect(() => {
    setupFetchFns();
    getCurrentUser().then((thisUser) => {
      if (thisUser instanceof Error) {
        return;
      }
      setUser(thisUser as EmssUser);
    });
  }, []);

  // Handle Socket.IO connection lifecycle.
  // The setTimeout(0) below is solely to work around a local-dev Firefox bug where date changes cause socket reconnects to hang; see comment block below for details.
  // Socket creation is deferred with setTimeout(0) so that React StrictMode's
  // synchronous mount→unmount→remount cycle never opens a WebSocket connection
  // during the first (discarded) mount. Without this, Firefox leaves the aborted
  // first connection in a half-closed state that blocks subsequent attempts.
  useEffect(() => {
    if (!user || !source || !playheadDate) return;

    let restrictedRequest = 0;
    const socketUrl = window.location.origin;

    const timerId = setTimeout(() => {
      if (socket.current && !socket.current.connected) {
        socket.current.removeAllListeners();
        socket.current = null;
      }

      if (!socket.current) {
        socket.current = io(socketUrl, {
          transports: ["websocket"],
          path: "/api/v1/socketio",
          reconnectionAttempts: isProductionServerURL(socketUrl) ? Infinity : 500,
        });
      }

      const currentSocket = socket.current;

      currentSocket.on("connect", () => {
        const visitorData: VisitorData = {
          socketId: currentSocket.id ?? "",
          dateViewing: playheadDate.split("T")[0],
          source: source,
          user: user,
          appVersion: socketStatus.clientVersion,
          connectedAt: Date.now(),
          liveVideoEnabled: true,
        };
        currentSocket.emit("visitorJoin", visitorData);

        // Set metadata to "unneeded" for data types not valid for this source
        const unneededMetadata: FetchMetadata = {
          success: true,
          timestamp: new Date().toISOString(),
          unneeded: true,
        };

        if (!isDataTypeValidForSource(source, "daynight")) {
          dispatch(addDayNight({ data: { dayNight: [] }, fetchMetadata: unneededMetadata }));
        }
        if (!isDataTypeValidForSource(source, "ephemeris")) {
          dispatch(addEphemera({ data: [], fetchMetadata: unneededMetadata }));
        }
        if (
          !isDataTypeValidForSource(source, "wikiEvas") &&
          !isDataTypeValidForSource(source, "wikiTestEvents")
        ) {
          dispatch(addSequences({ data: [], fetchMetadata: unneededMetadata }));
        }
        if (!isDataTypeValidForSource(source, "gpstracks")) {
          dispatch(setGPSTracks({ data: [], fetchMetadata: unneededMetadata }));
        }
        if (!isDataTypeValidForSource(source, "graph")) {
          dispatch(setGraphsManifest({ data: null, fetchMetadata: unneededMetadata }));
        }
        if (!isDataTypeValidForSource(source, "pcdAudio")) {
          dispatch(clearPcdAudioData());
        }
      });

      currentSocket.on("disconnect", () => {
        setSocketStatus({
          connectionStatus: "disconnected",
          lastStatusFromServer: socketStatus.lastStatusFromServer,
          clientVersion: socketStatus.clientVersion,
        });
      });
      currentSocket.io.on("reconnect_attempt", () => {});
      currentSocket.io.on("reconnect", () => {
        setSocketStatus({
          connectionStatus: "connected",
          lastStatusFromServer: socketStatus.lastStatusFromServer,
          clientVersion: socketStatus.clientVersion,
        });
      });

      // For non-production environments. In production we will attempt reconnects infinitely
      currentSocket.io.on("reconnect_failed", () => {
        console.error("Socket reconnection failed after maximum attempts.");
      });

      // Incoming version number
      currentSocket.on("version", (appVersion: AppVersion) => {
        if (!isEqual(appVersion, socketStatus.clientVersion)) {
          if (socketStatus.clientVersion?.version) {
            alert(
              `A new version of CODA is available. Please refresh your browser to get the latest version. \nCurrent version: ${socketStatus.clientVersion.version}/${socketStatus.clientVersion.gitCommit}\nNew version: ${appVersion.version}/${appVersion.gitCommit} `
            );
          }
        }
      });

      // Incoming client counts
      currentSocket.on("statusFromServer", (statusFromServer: StatusFromServer) => {
        setSocketStatus((currentStatus) => {
          const visitorCountChanged =
            currentStatus.lastStatusFromServer.visitorCount !== statusFromServer.visitorCount;
          const versionChanged = !isEqual(
            currentStatus.clientVersion,
            statusFromServer.serverVersion
          );
          const connectionChanged = currentStatus.connectionStatus !== "connected";

          if (!visitorCountChanged && !versionChanged && !connectionChanged) {
            return currentStatus;
          }

          return {
            connectionStatus: "connected",
            lastStatusFromServer: statusFromServer,
            clientVersion: versionChanged
              ? statusFromServer.serverVersion
              : currentStatus.clientVersion,
          };
        });
      });

      // Incoming data updates
      currentSocket.on("dataUpdate", (dataUpdate: DataUpdate) => {
        const { response } = dataUpdate;
        if (!response) return;

        if (dataUpdate.type === "daynight") {
          const dataResponse = response as FetchResponse<DayNightStore>;
          dispatch(addDayNight(dataResponse));
        } else if (dataUpdate.type === "ephemeris") {
          const dataResponse = response as FetchResponse<EphemerisEntry[]>;
          dispatch(addEphemera(dataResponse));
        } else if (dataUpdate.type === "videos") {
          const dataResponse = response as FetchResponse<VideoFile[]>;
          dispatch(addVideos(dataResponse));
          const request = ++restrictedRequest;
          void fetchRestrictedManifest(source, playheadDate.split("T")[0]).then((manifest) => {
            if (request === restrictedRequest) dispatch(setRestrictedManifest(manifest));
          });
        } else if (dataUpdate.type === "photos") {
          const dataResponse = response as FetchResponse<PhotoFile[]>;
          dispatch(addPhotos(dataResponse));
          const photoCollectionsFilter = buildPhotoCollections(dataResponse.data ?? []);
          dispatch(setCollectionFilters(photoCollectionsFilter));
        } else if (dataUpdate.type === "wikiEvas") {
          const dataResponse = response as FetchResponse<Sequence[]>;
          dispatch(addSequences(dataResponse));
        } else if (dataUpdate.type === "wikiTestEvents") {
          const dataResponse = response as FetchResponse<Sequence[]>;
          dispatch(addSequences(dataResponse));
        } else if (dataUpdate.type === "mtxvideo") {
          const dataResponse = response as FetchResponse<MTXApiResponses>;
          dispatch(setMtxPlayback(dataResponse));
        } else if (dataUpdate.type === "gpstracks") {
          const dataResponse = response as FetchResponse<GPSTrack[]>;
          dispatch(setGPSTracks(dataResponse));
        } else if (dataUpdate.type === "graph") {
          const dataResponse = response as FetchResponse<GraphsManifest>;
          dispatch(setGraphsManifest(dataResponse));
        } else if (dataUpdate.type === "pcdAudio") {
          const dataResponse = response as FetchResponse<PcdAudioJson | null>;
          dispatch(setPcdAudioData(dataResponse));
        }
      });

      // Incoming live video restriction updates (admin can disable live video per session)
      currentSocket.on("liveVideoRestrictionUpdate", (update: LiveVideoRestrictionUpdate) => {
        dispatch(setLiveVideoEnabled(!update.disabled));
      });
    }, 0);

    return () => {
      restrictedRequest++; // Ignore pending responses for the previous user, source or date.
      dispatch(setRestrictedManifest(null));
      clearTimeout(timerId);
      if (socket.current) {
        socket.current.removeAllListeners();
        socket.current.disconnect();
        socket.current = null;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- adding dispatch, setSocketStatus, socketStatus would cause infinite reconnection loops
  }, [user, playheadDate, source]);

  return <></>;
};

export default SocketClient;

async function fetchRestrictedManifest(
  source: Source,
  dateWanted: string
): Promise<FetchResponse<VideoFile[]> | null> {
  try {
    const url = `/api/v1/restricted/videos?source=${encodeURIComponent(source)}&dateWanted=${encodeURIComponent(dateWanted)}`;
    const res = await fetchWithAuth(url);
    if (res.status === 204 || res.status === 401 || res.status === 403) return null;
    if (!res.ok) {
      ConsoleLogger.warn(`restricted videos fetch returned ${res.status}`);
      return null;
    }

    const manifest = (await res.json()) as FetchResponse<VideoFile[]>;
    if (manifest.fetchMetadata?.success && Array.isArray(manifest.data) && manifest.data.length) {
      return manifest;
    }
  } catch (e) {
    ConsoleLogger.warn("restricted videos fetch error:", e);
  }
  return null;
}
