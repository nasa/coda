import isNil from "lodash/isNil";
import isNull from "lodash/isNull";
import { appSecondsFromDateString, dateFromAppSeconds } from "utils/formatting";
import { isSameDate } from "utils/date";
import { weakMapMemoize } from "@reduxjs/toolkit";

/**
 * Converts a Source type to its abbreviated suffix for MediaMTX stream naming.
 * - ISS → "ISS"
 * - ARTEMIS → "ART"
 * - TEST_EVENTS/NBL → "TE"
 */
export function getSourceSuffix(source: Source): string {
  if (source === "ISS") {
    return "ISS";
  } else if (source === "ARTEMIS") {
    return "ART";
  } else {
    return "TE";
  }
}

/**
 * Formats a date as the UTC text drawn on top of video snapshots, e.g. "2026-12-22 14:46:21 UTC".
 */
export function formatSnapshotUtcText(date: Date): string {
  return `${date.toISOString().slice(0, 19).replace("T", " ")} UTC`;
}

/**
 * Builds the default file name for a video snapshot from the video source and the UTC time.
 * Downlink panes are labeled "DL<n>"; non-downlink panes use the active video file ID.
 * Colons are replaced because they are not allowed in Windows file names.
 * e.g. "ISS_DL3_2026-12-22T14-46-21Z.png"
 */
export function buildSnapshotFileName({
  source,
  channel,
  activeVideoFileID,
  date,
}: {
  source: Source;
  channel: number;
  activeVideoFileID: string;
  date: Date;
}): string {
  const videoSourceLabel = channel >= 0 ? `DL${channel + 1}` : activeVideoFileID || "video";
  const fileSafeVideoSourceLabel = videoSourceLabel.replace(/[^A-Za-z0-9_.-]+/g, "-");
  const utcStamp = `${date.toISOString().slice(0, 19).replace(/:/g, "-")}Z`;
  return `${source}_${fileSafeVideoSourceLabel}_${utcStamp}.png`;
}

/**
 * Returns the UTC time of the frame currently shown in the video.
 * When the UTC time of the video's first frame is known (MTX recordings are requested with an
 * exact start time), the frame time is that start time plus the video's playback position.
 * That is exact even when the video has drifted from the playhead. Otherwise the playhead time
 * is used, since the other players stay synced to the playhead.
 */
export function getSnapshotFrameDate({
  videoStartUtc,
  videoCurrentTimeSeconds,
  appSeconds,
  playheadDate,
}: {
  videoStartUtc?: string | null;
  videoCurrentTimeSeconds: number;
  appSeconds: number;
  playheadDate: string;
}): Date {
  if (videoStartUtc) {
    return new Date(new Date(videoStartUtc).getTime() + videoCurrentTimeSeconds * 1000);
  }
  return dateFromAppSeconds(appSeconds, playheadDate);
}

/**
 * Minimal typing for the File System Access API save dialog. It is only available in
 * Chromium-based browsers and is not part of TypeScript's DOM library.
 */
type ShowSaveFilePicker = (options: {
  suggestedName: string;
  types: { description: string; accept: Record<string, string[]> }[];
}) => Promise<{
  createWritable: () => Promise<{
    write: (data: Blob) => Promise<void>;
    close: () => Promise<void>;
  }>;
}>;

/**
 * Draws the current video frame at its native (decoded) resolution onto a canvas and
 * overlays the UTC text in the lower right corner.
 * Throws a SecurityError if the video was loaded cross-origin without CORS headers.
 */
const drawVideoFrameWithUtcOverlay = (
  videoElement: HTMLVideoElement,
  utcText: string
): HTMLCanvasElement => {
  const canvas = document.createElement("canvas");
  canvas.width = videoElement.videoWidth;
  canvas.height = videoElement.videoHeight;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Canvas 2D context is not available");

  context.drawImage(videoElement, 0, 0, canvas.width, canvas.height);

  // Scale the text with the image so it stays readable on both low and high resolution video
  const fontSizePixels = Math.max(14, Math.round(canvas.height * 0.035));
  const paddingPixels = Math.round(fontSizePixels * 0.4);
  const marginPixels = Math.round(fontSizePixels * 0.5);
  context.font = `600 ${fontSizePixels}px Inter, sans-serif`;
  context.textBaseline = "bottom";
  context.textAlign = "right";

  const textWidthPixels = context.measureText(utcText).width;
  const textRightX = canvas.width - marginPixels - paddingPixels;
  const textBottomY = canvas.height - marginPixels - paddingPixels;

  // Dark translucent box behind the text so it is readable over bright frames
  context.fillStyle = "rgb(0 0 0 / 60%)";
  context.fillRect(
    textRightX - textWidthPixels - paddingPixels,
    textBottomY - fontSizePixels - paddingPixels,
    textWidthPixels + paddingPixels * 2,
    fontSizePixels + paddingPixels * 2
  );
  context.fillStyle = "white";
  context.fillText(utcText, textRightX, textBottomY);

  return canvas;
};

const canvasToPngBlob = (canvas: HTMLCanvasElement): Promise<Blob> =>
  new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error("Could not encode snapshot as PNG"));
    }, "image/png");
  });

/**
 * Returns true when the browser will refuse to let JavaScript read this video's pixels:
 * it was loaded from another site without CORS mode (no crossOrigin attribute). Same-site
 * and Media Source Extensions (blob:) videos, such as hls.js playback, can be read directly.
 */
export function videoNeedsSnapshotProxy({
  currentSrc,
  crossOrigin,
  pageOrigin,
}: {
  currentSrc: string;
  crossOrigin: string | null;
  pageOrigin: string;
}): boolean {
  if (crossOrigin !== null) return false;
  if (!/^https?:/i.test(currentSrc)) return false;
  return new URL(currentSrc).origin !== pageOrigin;
}

/**
 * Same-origin URL that streams the given video file through the CODA server, so the snapshot
 * can read its pixels. The server only allows specific video hosts.
 */
export function buildVideoSnapshotProxyUrl(videoSourceUrl: string): string {
  return `/api/v1/restricted/videoSnapshotSource?url=${encodeURIComponent(videoSourceUrl)}`;
}

const VIDEO_SNAPSHOT_PROXY_TIMEOUT_MILLISECONDS = 30000;

/**
 * Loads the video through the CODA server in a hidden video element, seeks to the given time,
 * and draws that frame with the UTC overlay. The browser only downloads the byte ranges it
 * needs for that frame. The hidden element is unloaded afterward.
 */
const drawVideoFrameThroughProxy = (
  videoSourceUrl: string,
  frameTimeSeconds: number,
  utcText: string
): Promise<HTMLCanvasElement> =>
  new Promise((resolve, reject) => {
    const hiddenVideoElement = document.createElement("video");
    hiddenVideoElement.muted = true;
    hiddenVideoElement.preload = "auto";

    const cleanUp = () => {
      clearTimeout(timeoutId);
      hiddenVideoElement.onloadedmetadata = null;
      hiddenVideoElement.onseeked = null;
      hiddenVideoElement.onerror = null;
      hiddenVideoElement.removeAttribute("src");
      hiddenVideoElement.load();
    };
    const fail = (message: string) => {
      cleanUp();
      reject(new Error(message));
    };

    const timeoutId = setTimeout(
      () => fail("Timed out loading the video frame"),
      VIDEO_SNAPSHOT_PROXY_TIMEOUT_MILLISECONDS
    );
    hiddenVideoElement.onerror = () =>
      fail(
        `Could not load this video for the snapshot (${new URL(videoSourceUrl).hostname}). The host may not be enabled for snapshots.`
      );
    hiddenVideoElement.onloadedmetadata = () => {
      hiddenVideoElement.currentTime = frameTimeSeconds;
    };
    hiddenVideoElement.onseeked = () => {
      try {
        const canvas = drawVideoFrameWithUtcOverlay(hiddenVideoElement, utcText);
        cleanUp();
        resolve(canvas);
      } catch (error) {
        fail(error instanceof Error ? error.message : "Could not draw the video frame");
      }
    };

    hiddenVideoElement.src = buildVideoSnapshotProxyUrl(videoSourceUrl);
  });

/**
 * Time to keep a download's object URL alive. Revoking it right after the click can cancel the
 * download in some browsers (e.g. Firefox) because the browser reads the blob asynchronously.
 * FileSaver.js uses the same 40 second delay.
 */
const DOWNLOAD_OBJECT_URL_LIFETIME_MILLISECONDS = 40000;

/** Saves a blob through a regular browser download. */
const downloadBlob = (blob: Blob, fileName: string): void => {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = fileName;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  setTimeout(() => URL.revokeObjectURL(url), DOWNLOAD_OBJECT_URL_LIFETIME_MILLISECONDS);
};

/**
 * Browser only. Captures the current frame of a video pane's video, overlays the UTC time,
 * and asks the user where to save it. Browsers without a save dialog API fall back to a
 * regular download. Nothing is saved unless the frame was captured successfully.
 *
 * Videos the browser will not let JavaScript read (e.g. Imagery Online, which sends no CORS
 * headers) are re-loaded through the CODA server at the same playback position.
 */
export const captureVideoSnapshot = async ({
  videoElement,
  source,
  channel,
  activeVideoFileID,
  appSeconds,
  playheadDate,
  videoStartUtc,
}: {
  videoElement: HTMLVideoElement | null;
  source: Source;
  channel: number;
  activeVideoFileID: string;
  appSeconds: number;
  playheadDate: string;
  /** UTC time of the video's first frame, when the player knows it exactly (MTX recordings) */
  videoStartUtc?: string | null;
}): Promise<void> => {
  if (!videoElement || videoElement.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) {
    alert("There is no video frame to capture.");
    return;
  }

  const frameDate = getSnapshotFrameDate({
    videoStartUtc,
    videoCurrentTimeSeconds: videoElement.currentTime,
    appSeconds,
    playheadDate,
  });
  const fileName = buildSnapshotFileName({ source, channel, activeVideoFileID, date: frameDate });
  const utcText = formatSnapshotUtcText(frameDate);

  let canvasPromise: Promise<HTMLCanvasElement>;
  if (
    videoNeedsSnapshotProxy({
      currentSrc: videoElement.currentSrc,
      crossOrigin: videoElement.crossOrigin,
      pageOrigin: window.location.origin,
    })
  ) {
    // Record the playback position on click so the saved image is the frame the user saw
    canvasPromise = drawVideoFrameThroughProxy(
      videoElement.currentSrc,
      videoElement.currentTime,
      utcText
    );
  } else {
    // Draw the frame synchronously on click so the saved image is the frame the user saw,
    // even if the video keeps playing while the save dialog is open.
    try {
      const canvas = drawVideoFrameWithUtcOverlay(videoElement, utcText);
      // Reading the pixels is what triggers the cross-origin check, so do it before prompting
      canvas.getContext("2d")?.getImageData(0, 0, 1, 1);
      canvasPromise = Promise.resolve(canvas);
    } catch (error) {
      if (error instanceof DOMException && error.name === "SecurityError") {
        alert(
          "This video's server does not allow snapshots (it does not send CORS headers), so the frame cannot be captured."
        );
      } else {
        alert(`Snapshot failed: ${error instanceof Error ? error.message : "Unknown error"}`);
      }
      return;
    }
  }

  // Finish capturing and encoding the frame before asking where to save it, so a failed
  // capture never leaves an empty file behind
  let blob: Blob;
  try {
    blob = await canvasToPngBlob(await canvasPromise);
  } catch (error) {
    alert(`Snapshot failed: ${error instanceof Error ? error.message : "Unknown error"}`);
    return;
  }

  const showSaveFilePicker = (window as Window & { showSaveFilePicker?: ShowSaveFilePicker })
    .showSaveFilePicker;

  if (showSaveFilePicker) {
    try {
      const fileHandle = await showSaveFilePicker({
        suggestedName: fileName,
        types: [{ description: "PNG image", accept: { "image/png": [".png"] } }],
      });
      const writable = await fileHandle.createWritable();
      await writable.write(blob);
      await writable.close();
      return;
    } catch (error) {
      // The user closed the save dialog without choosing a location
      if (error instanceof DOMException && error.name === "AbortError") return;
      // The save dialog needs a recent click. A slow capture (loading the frame through the
      // CODA server) can outlast it, so fall back to a regular download.
      const isUserActivationExpired =
        error instanceof DOMException &&
        (error.name === "SecurityError" || error.name === "NotAllowedError");
      if (!isUserActivationExpired) {
        alert(`Snapshot failed: ${error instanceof Error ? error.message : "Unknown error"}`);
        return;
      }
    }
  }

  downloadBlob(blob, fileName);
};

/**
 * Check whether the error is the browser blocking autoplay of unmuted videos.
 * See https://developers.google.com/web/updates/2017/09/autoplay-policy-changes
 */
export const isAutoplayError = (e: unknown): boolean => {
  // every browser displays a different error message
  const chrome_autoplay_error =
    /play\(\) failed because the user didn't interact with the document first/i;
  const firefox_autoplay_error =
    /The play method is not allowed by the user agent or the platform in the current context, possibly because the user denied permission/i;
  const safari_autoplay_error =
    /The request is not allowed by the user agent or the platform in the current context, possibly because the user denied permission/i;

  const errorString = String(e);
  const isChromeError = !isNull(errorString.match(chrome_autoplay_error));
  const isFirefoxError = !isNull(errorString.match(firefox_autoplay_error));
  const isSafariError = !isNull(errorString.match(safari_autoplay_error));

  return isChromeError || isFirefoxError || isSafariError;
};

// ============================================================================
// Video Availability Helpers
// ============================================================================

/**
 * Checks if IO video is available for the given channel at the current playhead position.
 */
export function hasIOAvailable(
  visibleVideos: Map<string, string[]>,
  appSeconds: number,
  channel: number
): boolean {
  return !isNil(visibleVideos.get(`${appSeconds + 1}/${channel}`));
}

/**
 * Checks if HLS streaming is available for the given channel at the current playhead position.
 * HLS is available when the playhead is today and within the HLS buffer duration.
 */
export function hasHlsAvailable(
  mtxHlsEndpoints: MTXHlsEndpoint[],
  downlinkNumber: number,
  source: string,
  date: string,
  appSeconds: number
): boolean {
  const now = new Date();
  const playheadDate = new Date(date);
  const nowAppSeconds = appSecondsFromDateString(now.toISOString());

  if (!isSameDate(playheadDate, now)) {
    return false;
  }

  const sourceSuffix = getSourceSuffix(source as Source);
  const endpointName = `DL${downlinkNumber}_${sourceSuffix}` as MTXHlsEndpointName;
  const hlsEndpoint = mtxHlsEndpoints.find((e) => e.name === endpointName);
  const duration = hlsEndpoint?.secondsAvailable ?? 0;

  return Math.abs(appSeconds - nowAppSeconds) < duration;
}

/**
 * Checks if MTX playback is available for the current playhead position.
 * MTX is available when there's a recording that covers the current playhead time.
 */
export function hasMtxAvailable(
  mtxRecords: MTXRecordingTimeRange[] | undefined,
  date: string,
  appSeconds: number
): boolean {
  if (!mtxRecords?.length) {
    return false;
  }

  const playheadDate = new Date(date);

  return mtxRecords.some((record) => {
    // MTX records were modified when fetched to look like they started at 00:00 today
    // if they started before today
    if (!isSameDate(new Date(record.start), playheadDate)) {
      return false;
    }

    const recordStartAppSeconds = appSecondsFromDateString(record.start);
    return (
      appSeconds >= recordStartAppSeconds && appSeconds < recordStartAppSeconds + record.duration
    );
  });
}

/**
 * Calculate video availability for all 8 channels at current playhead time.
 * A channel is available if any source (IO, HLS, MTX) has video.
 */
export function calculateChannelAvailability(
  date: string,
  appSeconds: number,
  visibleVideos: Map<string, string[]>,
  mtxPlaybackAvailability: MTXPlaybackAvailability,
  mtxHlsEndpoints: MTXHlsEndpoint[],
  source: string,
  liveEnabled: boolean
): boolean[] {
  const availability: boolean[] = [];

  for (let channel = 0; channel < 8; channel++) {
    const downlinkNumber = channel + 1;
    const hasIo = hasIOAvailable(visibleVideos, appSeconds, channel);

    if (!liveEnabled) {
      availability.push(hasIo);
      continue;
    }

    const hasMtx = hasMtxAvailable(mtxPlaybackAvailability[downlinkNumber], date, appSeconds);
    const hasHls = hasHlsAvailable(mtxHlsEndpoints, downlinkNumber, source, date, appSeconds);

    availability.push(hasMtx || hasIo || hasHls);
  }

  return availability;
}

// ============================================================================
// Video Data Structure Helpers
// ============================================================================

/** Map seconds and downlinks to videos */
const indexVideosBySecond = weakMapMemoize(
  (videos: VideoFile[], startUTC: number): Map<string, string[]> => {
    const ret = new Map<string, string[]>();

    videos.forEach((video) => {
      for (let v = video.start; v <= Math.floor(video.end); v++) {
        // key in the form of "seconds-into-day/downlink"
        const key = `${v - startUTC}/${video.downlink}`;
        // value in the form of [videoID, ...]
        ret.set(key, [...(ret.get(key) ?? []), video.id]);
      }
    });

    return ret;
  }
);

/**
 * Create a data structure that maps seconds and downlinks to videos. Each key is in the form of "second/downlink", eg. "86399/6", indicating a video playing at 23:59 on downlink 6. The value is a list of video IDs playing at that second. Missing keys represent "second/downlink" without any videos. Keys can be iterated in ascending chronological order, but downlink order is not guaranteed
 */
export const visibleVideosBySecond = (videos: VideoFile[], date: Date): Map<string, string[]> =>
  indexVideosBySecond(videos, date.valueOf() / 1000);

/** Return a list of all videos that cover some part of the day */
export const filterVisibleVideos = (videos: VideoFile[], date: Date): VideoFile[] => {
  const startOfDay = date.valueOf() / 1000;
  const endOfDay = startOfDay + 86399;
  return videos.filter((video) => video.start < endOfDay && video.end > startOfDay);
};

// ============================================================================
// Video Player Type Determination
// ============================================================================

/**
 * Determines which video player type to use based on available sources.
 *
 * Priority:
 * 1. IO video (Imagery Online) - highest priority if available
 * 2. HLS - for near-live streaming within the available HLS window
 * 3. MTX - for recorded MediaMTX playback
 * 4. Returns "NONE" if no video source is available
 */
export function determineVideoPlayerType({
  downlinkNumber,
  mtxPlaybackRecordsForDownlink,
  videos,
  date,
  appSeconds,
  source,
}: {
  downlinkNumber: number;
  mtxPlaybackRecordsForDownlink: MTXRecordingTimeRange[] | undefined;
  videos: VideosState;
  date: string;
  appSeconds: number;
  source: string;
}): VideoPlayerType {
  if (downlinkNumber !== -1) {
    const visibleVideos = visibleVideosBySecond(videos.videoFiles, new Date(date));
    if (hasIOAvailable(visibleVideos, appSeconds, downlinkNumber - 1)) {
      return "IO";
    }
  }

  if (hasHlsAvailable(videos.mtxHlsEndpoints, downlinkNumber, source, date, appSeconds)) {
    return "HLS";
  }

  if (hasMtxAvailable(mtxPlaybackRecordsForDownlink, date, appSeconds)) {
    return "MTX";
  }

  return "NONE";
}
