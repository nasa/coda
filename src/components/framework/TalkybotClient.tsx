import { FunctionComponent, useEffect, useRef } from "react";
import { io } from "socket.io-client";
import type { Socket } from "socket.io-client";
import { useAppDispatch } from "utils/useAppDispatch";
import { refEqual, useAppSelector } from "utils/useAppSelector";
import { usePlayheadDate } from "store/hooks";
import { isDataTypeValidForSource } from "utils/sourceDataTypeMap";
import {
  clearTalkybotAudioFiles,
  setTalkybotAudioFiles,
  upsertTalkybotAudioFile,
  retryTalkybot,
  setTalkybotConnectionError,
  talkybotFetchError,
} from "store/talkybot";
import {
  filterAudioFilesForSource,
  fetchTalkybotTranscript,
  getTalkybotBaseUrl,
  getTalkybotSetupError,
  toTbAudioFileConverted,
} from "utils/talkybot";
import ConsoleLogger from "utils/logging/consoleLogger";

/**
 * TalkybotClient — makes the CODA browser a *native Talkybot client*.
 *
 * Connects directly (cross-origin, with the shared `.fit.nasa.gov` auth cookie) to a
 * Talkybot server's Socket.IO + REST API and feeds the comm pane's Redux slice:
 *   - On (source, date) change it loads that date's transcript and CODA's legacy comm
 *     overrides, filters to the current CODA source, and replaces the slice contents.
 *   - A persistent socket pushes new utterances live; each is filtered to the current
 *     source + date (read via refs) and upserted.
 *
 * Replaces the old server-to-server path (talkybotS2sSocket + the talkybot data-fetch
 * config that pushed over CODA's own socket). Mounted alongside SocketClient.
 */

/** Talkybot client-facing socket events we consume. */
interface TalkybotServerToClientEvents {
  audioFile: (payload: TbAudioFileNative) => void;
}

const TalkybotClient: FunctionComponent = () => {
  const dispatch = useAppDispatch();
  // The base UTC date being viewed. usePlayheadDate() is guaranteed non-null: it returns
  // state.clock.date once view/index.tsx has applied the URL date, and falls back to today
  // (midnight Z) before then. We use it instead of the raw state.clock.date because for
  // ISS *today* (no `date` URL param) view/index.tsx never dispatches setDate — playhead
  // already equals today — so clock.date stays null forever and a raw-null guard would
  // never let us fetch (spinner spins forever). The fallback is the correct date for today,
  // and for any non-today URL date setDate is always dispatched before this settles.
  // Stays put during playback (the live playhead advances via appSeconds, not clock.date).
  const clockDate = usePlayheadDate();
  const source = useAppSelector((state) => state.framework.source, refEqual);
  const retryCount = useAppSelector((state) => state.talkybot.retryCount, refEqual);
  const hasError = useAppSelector(
    (state) => state.talkybot.metadata?.success === false || !!state.talkybot.connectionError,
    refEqual
  );
  const setupError = getTalkybotSetupError(window.location.href);

  // Returning from the Talkybot sign-in tab reloads transcripts and reconnects the socket.
  useEffect(() => {
    if (!hasError || setupError) return;
    const retry = () => dispatch(retryTalkybot());
    window.addEventListener("focus", retry);
    return () => window.removeEventListener("focus", retry);
  }, [hasError, setupError, dispatch]);

  // Latest source/date for the live socket handler to read without forcing a reconnect.
  const sourceRef = useRef<Source | null>(source);
  const dateRef = useRef<string | null>(null);
  sourceRef.current = source;

  // Persistent direct socket to Talkybot. Room membership (which channels the user can
  // hear) is decided server-side from the shared auth cookie; we filter what arrives.
  const socket = useRef<Socket<TalkybotServerToClientEvents> | null>(null);

  useEffect(() => {
    const baseUrl = getTalkybotBaseUrl();
    if (!baseUrl) {
      ConsoleLogger.error("TalkybotClient: VITE_PUBLIC_TALKYBOT_URL is not set");
      return;
    }
    if (setupError) return;

    // setTimeout(0) for the same StrictMode mount→unmount→remount reason as SocketClient.
    const timerId = setTimeout(() => {
      if (!socket.current) {
        // io() treats a URL path as a namespace, so carry any base path prefix (e.g. the
        // local Vite `/talkybot` proxy) in the socket path instead.
        const { origin, pathname } = new URL(baseUrl);
        socket.current = io(origin, {
          transports: ["websocket"],
          path: `${pathname.replace(/\/+$/, "")}/api/v1/socketio`,
          withCredentials: true,
        });
      }

      socket.current.on("audioFile", (payload: TbAudioFileNative) => {
        const currentSource = sourceRef.current;
        const currentDate = dateRef.current;
        if (!currentSource || !currentDate) return;

        const converted = toTbAudioFileConverted(payload);

        // Only keep files that route to the source the comm pane is showing...
        if (filterAudioFilesForSource([converted], currentSource).length === 0) return;
        // ...and that fall on the date currently being viewed.
        const fileDate = new Date(converted.startTime).toISOString().split("T")[0];
        if (fileDate !== currentDate) return;

        dispatch(upsertTalkybotAudioFile(converted));
      });
      socket.current.on("connect", () => dispatch(setTalkybotConnectionError(null)));
      socket.current.on("connect_error", () =>
        dispatch(setTalkybotConnectionError("Talkybot live updates are unavailable."))
      );
      socket.current.on("disconnect", () =>
        dispatch(setTalkybotConnectionError("Talkybot live updates are disconnected."))
      );
    }, 0);

    return () => {
      clearTimeout(timerId);
      if (socket.current) {
        socket.current.removeAllListeners();
        socket.current.disconnect();
        socket.current = null;
      }
    };
  }, [dispatch, retryCount, setupError]);

  // Load the transcript + legacy overrides whenever the source or viewed date changes.
  useEffect(() => {
    // clockDate is non-null (usePlayheadDate fallback) — see note above.
    const date = clockDate.split("T")[0];
    dateRef.current = date;

    if (!source || !isDataTypeValidForSource(source, "talkybot")) {
      dispatch(clearTalkybotAudioFiles());
      return;
    }

    let cancelled = false;
    const controller = new AbortController();
    const baseUrl = getTalkybotBaseUrl();
    if (!baseUrl) {
      ConsoleLogger.error("TalkybotClient: VITE_PUBLIC_TALKYBOT_URL is not set");
      return;
    }

    const load = async () => {
      dispatch(clearTalkybotAudioFiles());

      try {
        if (setupError) throw new Error(setupError);
        const nativeFiles = await fetchTalkybotTranscript(date, source, controller.signal);
        if (cancelled) return;

        const converted = nativeFiles.map(toTbAudioFileConverted);
        const audioFiles = filterAudioFilesForSource(converted, source);

        dispatch(
          setTalkybotAudioFiles({
            data: audioFiles,
            fetchMetadata: { success: true, timestamp: new Date().toISOString() },
          })
        );
      } catch (e) {
        if (cancelled) return;
        ConsoleLogger.warn("TalkybotClient: transcript load error:", e);
        dispatch(talkybotFetchError("Unable to load Talkybot communications."));
      }

      // Merge CODA's legacy comm overrides (JETT5/MS1/MS2, etc.) on top of live data.
      try {
        const res = await fetch(
          `/api/v1/external/comm-overrides?source=${encodeURIComponent(source)}&date=${encodeURIComponent(date)}`,
          { signal: controller.signal }
        );
        if (res.ok) {
          const overrideResponse = (await res.json()) as FetchResponse<TbAudioFileConverted[]>;
          if (!cancelled && Array.isArray(overrideResponse.data)) {
            for (const file of overrideResponse.data) {
              dispatch(upsertTalkybotAudioFile(file));
            }
          }
        }
      } catch (e) {
        if (cancelled) return;
        ConsoleLogger.warn("TalkybotClient: comm-overrides fetch error:", e);
      }
    };

    void load();

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [source, clockDate, dispatch, retryCount, setupError]);

  return <></>;
};

export default TalkybotClient;
