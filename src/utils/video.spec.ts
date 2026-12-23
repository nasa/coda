import {
  calculateChannelAvailability,
  hasHlsAvailable,
  hasIOAvailable,
  hasMtxAvailable,
  isAutoplayError,
  visibleVideosBySecond,
  filterVisibleVideos,
  determineVideoPlayerType,
  getSourceSuffix,
  buildSnapshotFileName,
  formatSnapshotUtcText,
  videoNeedsSnapshotProxy,
  buildVideoSnapshotProxyUrl,
  getSnapshotFrameDate,
  captureVideoSnapshot,
} from "./video";

/**
 * These tests verify the logic of helper functions imported directly from video.ts.
 */

describe("getSourceSuffix", () => {
  test("returns ISS for ISS source", () => {
    expect(getSourceSuffix("ISS")).toBe("ISS");
  });

  test("returns ART for ARTEMIS source", () => {
    expect(getSourceSuffix("ARTEMIS")).toBe("ART");
  });

  test("returns TE for TEST_EVENTS source", () => {
    expect(getSourceSuffix("TEST_EVENTS")).toBe("TE");
  });

  test("returns TE for NBL source", () => {
    expect(getSourceSuffix("NBL")).toBe("TE");
  });
});

describe("isAutoplayError", () => {
  test("returns true for Chrome autoplay error", () => {
    const error = new Error(
      "play() failed because the user didn't interact with the document first"
    );
    expect(isAutoplayError(error)).toBe(true);
  });

  test("returns true for Firefox autoplay error", () => {
    const error = new Error(
      "The play method is not allowed by the user agent or the platform in the current context, possibly because the user denied permission"
    );
    expect(isAutoplayError(error)).toBe(true);
  });

  test("returns true for Safari autoplay error", () => {
    const error = new Error(
      "The request is not allowed by the user agent or the platform in the current context, possibly because the user denied permission"
    );
    expect(isAutoplayError(error)).toBe(true);
  });

  test("returns false for unrelated errors", () => {
    const error = new Error("Network error");
    expect(isAutoplayError(error)).toBe(false);
  });

  test("handles non-Error objects", () => {
    expect(isAutoplayError("some string error")).toBe(false);
    expect(isAutoplayError({ message: "object error" })).toBe(false);
  });
});

describe("hasIOVideoAvailable", () => {
  test("returns true when video exists for channel at appSeconds + 1", () => {
    const visibleVideos = new Map<string, string[]>();
    visibleVideos.set("1001/0", ["video1.mp4"]);

    expect(hasIOAvailable(visibleVideos, 1000, 0)).toBe(true);
  });

  test("returns false when no video exists for channel", () => {
    const visibleVideos = new Map<string, string[]>();
    visibleVideos.set("1001/0", ["video1.mp4"]);

    expect(hasIOAvailable(visibleVideos, 1000, 1)).toBe(false);
  });
});

describe("hasHlsAvailable", () => {
  const createPlayhead = (appSeconds: number, date: string) => ({
    appSeconds,
    date,
  });

  test("returns false when playhead is not today", () => {
    const mtxHlsEndpoints: MTXHlsEndpoint[] = [{ name: "DL1_ISS", secondsAvailable: 3600 }];
    const playhead = createPlayhead(1000, "2020-01-01T00:00:00Z");

    expect(hasHlsAvailable(mtxHlsEndpoints, 1, "ISS", playhead.date, playhead.appSeconds)).toBe(
      false
    );
  });

  test("returns false when no matching endpoint exists", () => {
    const now = new Date();
    const mtxHlsEndpoints: MTXHlsEndpoint[] = [{ name: "DL2_ISS", secondsAvailable: 3600 }];
    const playhead = createPlayhead(
      Math.floor(now.getUTCHours() * 3600 + now.getUTCMinutes() * 60 + now.getUTCSeconds()),
      now.toISOString()
    );

    expect(hasHlsAvailable(mtxHlsEndpoints, 1, "ISS", playhead.date, playhead.appSeconds)).toBe(
      false
    );
  });

  test("uses TE suffix for non-ISS source", () => {
    const now = new Date();
    const mtxHlsEndpoints: MTXHlsEndpoint[] = [{ name: "DL1_TE", secondsAvailable: 3600 }];
    const playhead = createPlayhead(
      Math.floor(now.getUTCHours() * 3600 + now.getUTCMinutes() * 60 + now.getUTCSeconds()),
      now.toISOString()
    );

    expect(hasHlsAvailable(mtxHlsEndpoints, 1, "OTHER", playhead.date, playhead.appSeconds)).toBe(
      true
    );
  });
});

describe("hasMtxAvailable", () => {
  const createPlayhead = (appSeconds: number, date: string) => ({
    appSeconds,
    date,
  });

  test("returns false when mtxRecords is undefined", () => {
    const playhead = createPlayhead(1000, "2023-05-24T00:16:40Z");
    expect(hasMtxAvailable(undefined, playhead.date, playhead.appSeconds)).toBe(false);
  });

  test("returns true when playhead is within a recording range", () => {
    const playheadDate = "2023-05-24T00:16:40Z";
    const mtxRecords: MTXRecordingTimeRange[] = [
      { start: "2023-05-24T00:10:00Z", duration: 600 }, // 600 to 1200 appSeconds
    ];
    const playhead = createPlayhead(1000, playheadDate);

    expect(hasMtxAvailable(mtxRecords, playhead.date, playhead.appSeconds)).toBe(true);
  });

  test("returns false when playhead is before recording range", () => {
    const playheadDate = "2023-05-24T00:05:00Z";
    const mtxRecords: MTXRecordingTimeRange[] = [{ start: "2023-05-24T00:10:00Z", duration: 600 }];
    const playhead = createPlayhead(300, playheadDate);

    expect(hasMtxAvailable(mtxRecords, playhead.date, playhead.appSeconds)).toBe(false);
  });

  test("returns false when playhead is after recording range", () => {
    const playheadDate = "2023-05-24T00:25:00Z";
    const mtxRecords: MTXRecordingTimeRange[] = [
      { start: "2023-05-24T00:10:00Z", duration: 600 }, // ends at appSeconds 1200
    ];
    const playhead = createPlayhead(1500, playheadDate);

    expect(hasMtxAvailable(mtxRecords, playhead.date, playhead.appSeconds)).toBe(false);
  });

  test("returns false when record date does not match playhead date", () => {
    const playheadDate = "2023-05-24T00:16:40Z";
    const mtxRecords: MTXRecordingTimeRange[] = [{ start: "2023-05-23T00:10:00Z", duration: 600 }];
    const playhead = createPlayhead(1000, playheadDate);

    expect(hasMtxAvailable(mtxRecords, playhead.date, playhead.appSeconds)).toBe(false);
  });
});

describe("calculateChannelAvailability", () => {
  const createPlayhead = (appSeconds: number, date: string) => ({
    appSeconds,
    date,
  });

  test("returns IO availability only when liveEnabled is false", () => {
    const playhead = createPlayhead(1000, "2023-05-24T00:16:40Z");
    const visibleVideos = new Map<string, string[]>();
    visibleVideos.set("1001/0", ["video.mp4"]); // channel 0 has IO video
    visibleVideos.set("1001/2", ["video.mp4"]); // channel 2 has IO video

    const result = calculateChannelAvailability(
      playhead.date,
      playhead.appSeconds,
      visibleVideos,
      {},
      [],
      "ISS",
      false // liveEnabled = false
    );

    expect(result).toEqual([true, false, true, false, false, false, false, false]);
  });

  test("returns all false when no videos available", () => {
    const playhead = createPlayhead(1000, "2023-05-24T00:16:40Z");
    const visibleVideos = new Map<string, string[]>();

    const result = calculateChannelAvailability(
      playhead.date,
      playhead.appSeconds,
      visibleVideos,
      {},
      [],
      "ISS",
      false
    );

    expect(result).toEqual([false, false, false, false, false, false, false, false]);
  });

  test("includes MTX availability when liveEnabled is true", () => {
    const playhead = createPlayhead(1000, "2023-05-24T00:16:40Z");
    const visibleVideos = new Map<string, string[]>();
    const mtxPlaybackAvailability: MTXPlaybackAvailability = {
      "1": [{ start: "2023-05-24T00:10:00Z", duration: 600 }], // channel 0 (DL1) has MTX
    };

    const result = calculateChannelAvailability(
      playhead.date,
      playhead.appSeconds,
      visibleVideos,
      mtxPlaybackAvailability,
      [],
      "ISS",
      true // liveEnabled = true
    );

    expect(result[0]).toBe(true); // channel 0 available via MTX
    expect(result[1]).toBe(false); // channel 1 not available
  });
});

describe("visibleVideosBySecond", () => {
  test("creates map with correct keys for videos", () => {
    const videos: VideoFile[] = [
      {
        id: "video1",
        start: 1716508800, // 2024-05-24T00:00:00Z
        end: 1716508802, // 2024-05-24T00:00:02Z
        downlink: 0,
      } as VideoFile,
    ];
    const date = new Date("2024-05-24T00:00:00Z");

    const result = visibleVideosBySecond(videos, date);

    expect(result.get("0/0")).toEqual(["video1"]);
    expect(result.get("1/0")).toEqual(["video1"]);
    expect(result.get("2/0")).toEqual(["video1"]);
  });

  test("returns empty map for empty video list", () => {
    const date = new Date("2024-05-24T00:00:00Z");
    const result = visibleVideosBySecond([], date);

    expect(result.size).toBe(0);
  });

  test("groups multiple videos at same second/downlink", () => {
    const videos: VideoFile[] = [
      {
        id: "video1",
        start: 1716508800,
        end: 1716508801,
        downlink: 0,
      } as VideoFile,
      {
        id: "video2",
        start: 1716508800,
        end: 1716508801,
        downlink: 0,
      } as VideoFile,
    ];
    const date = new Date("2024-05-24T00:00:00Z");

    const result = visibleVideosBySecond(videos, date);

    expect(result.get("0/0")).toEqual(["video1", "video2"]);
  });
});

describe("filterVisibleVideos", () => {
  test("filters videos that overlap with the given day", () => {
    const date = new Date("2024-05-24T00:00:00Z");
    const startOfDay = date.valueOf() / 1000;
    const videos: VideoFile[] = [
      { id: "v1", start: startOfDay + 100, end: startOfDay + 200 } as VideoFile, // within day
      { id: "v2", start: startOfDay - 100, end: startOfDay + 100 } as VideoFile, // overlaps start
      { id: "v3", start: startOfDay + 86300, end: startOfDay + 86500 } as VideoFile, // overlaps end
      { id: "v4", start: startOfDay - 200, end: startOfDay - 100 } as VideoFile, // before day
      { id: "v5", start: startOfDay + 86400, end: startOfDay + 86500 } as VideoFile, // after day
    ];

    const result = filterVisibleVideos(videos, date);

    expect(result.map((v) => v.id)).toEqual(["v1", "v2", "v3"]);
  });

  test("returns empty array for no overlapping videos", () => {
    const date = new Date("2024-05-24T00:00:00Z");
    const startOfDay = date.valueOf() / 1000;
    const videos: VideoFile[] = [
      { id: "v1", start: startOfDay - 200, end: startOfDay - 100 } as VideoFile, // before day
    ];

    const result = filterVisibleVideos(videos, date);

    expect(result).toEqual([]);
  });
});

describe("determineVideoPlayerType", () => {
  const createVideosState = (
    videoFiles: VideoFile[] = [],
    mtxHlsEndpoints: MTXHlsEndpoint[] = []
  ): VideosState => ({
    videoFiles,
    mtxPlaybackAvailability: {},
    mtxHlsEndpoints,
    metadataIo: null,
    metadataMtx: null,
  });

  test("returns IO when IO video is available", () => {
    // Use unique date to avoid memoization conflicts with other tests
    const date = new Date("2024-06-15T00:00:00Z");
    const startOfDay = date.valueOf() / 1000;
    // Video covers appSeconds 1000-1010 (relative to start of day)
    // hasIOVideoAvailable checks for appSeconds + 1, so playhead at 1001 checks key "1002/0"
    const videos = createVideosState([
      { id: "v1", start: startOfDay + 1000, end: startOfDay + 1010, downlink: 0 } as VideoFile,
    ]);

    const result = determineVideoPlayerType({
      downlinkNumber: 1,
      mtxPlaybackRecordsForDownlink: undefined,
      videos,
      date: "2024-06-15T00:00:00Z",
      appSeconds: 1001,
      source: "ISS",
    });

    expect(result).toBe("IO");
  });

  test("returns MTX when only MTX is available", () => {
    const videos = createVideosState();
    const mtxRecords: MTXRecordingTimeRange[] = [{ start: "2023-05-24T00:10:00Z", duration: 600 }];

    const result = determineVideoPlayerType({
      downlinkNumber: 1,
      mtxPlaybackRecordsForDownlink: mtxRecords,
      videos,
      date: "2023-05-24T00:16:40Z",
      appSeconds: 1000,
      source: "ISS",
    });

    expect(result).toBe("MTX");
  });

  test("returns NONE when no source is available", () => {
    const videos = createVideosState();

    const result = determineVideoPlayerType({
      downlinkNumber: 1,
      mtxPlaybackRecordsForDownlink: undefined,
      videos,
      date: "2023-05-24T00:16:40Z",
      appSeconds: 1000,
      source: "ISS",
    });

    expect(result).toBe("NONE");
  });
});

describe("hasHlsAvailable", () => {
  test("returns false when not today", () => {
    const mtxHlsEndpoints: MTXHlsEndpoint[] = [{ name: "DL1_ISS", secondsAvailable: 3600 }];

    const result = hasHlsAvailable(mtxHlsEndpoints, 1, "ISS", "2020-01-01T00:00:00Z", 1000);

    expect(result).toBe(false);
  });

  test("returns true when HLS is available today", () => {
    const now = new Date();
    const mtxHlsEndpoints: MTXHlsEndpoint[] = [{ name: "DL1_ISS", secondsAvailable: 3600 }];
    const nowAppSeconds = Math.floor(
      now.getUTCHours() * 3600 + now.getUTCMinutes() * 60 + now.getUTCSeconds()
    );

    const result = hasHlsAvailable(mtxHlsEndpoints, 1, "ISS", now.toISOString(), nowAppSeconds);

    expect(result).toBe(true);
  });
});

describe("formatSnapshotUtcText", () => {
  test("formats the date as UTC with second precision", () => {
    expect(formatSnapshotUtcText(new Date("2026-12-22T14:46:21.789Z"))).toBe(
      "2026-12-22 14:46:21 UTC"
    );
  });
});

describe("buildSnapshotFileName", () => {
  const date = new Date("2026-12-22T14:46:21.789Z");

  test("labels downlink panes by downlink number", () => {
    expect(buildSnapshotFileName({ source: "ISS", channel: 2, activeVideoFileID: "", date })).toBe(
      "ISS_DL3_2026-12-22T14-46-21Z.png"
    );
  });

  test("labels non-downlink panes by the active video file ID", () => {
    expect(
      buildSnapshotFileName({
        source: "ARTEMIS",
        channel: -1,
        activeVideoFileID: "jsc2026e012345",
        date,
      })
    ).toBe("ARTEMIS_jsc2026e012345_2026-12-22T14-46-21Z.png");
  });

  test("replaces characters that are not safe in file names", () => {
    expect(
      buildSnapshotFileName({
        source: "NBL",
        channel: -1,
        activeVideoFileID: "a/b:c d",
        date,
      })
    ).toBe("NBL_a-b-c-d_2026-12-22T14-46-21Z.png");
  });

  test("never contains colons", () => {
    const fileName = buildSnapshotFileName({
      source: "ISS",
      channel: 0,
      activeVideoFileID: "",
      date,
    });
    expect(fileName).not.toContain(":");
  });
});

describe("videoNeedsSnapshotProxy", () => {
  const pageOrigin = "https://coda.fit.nasa.gov";

  test("requires the proxy for an Imagery Online video loaded without CORS mode", () => {
    expect(
      videoNeedsSnapshotProxy({
        currentSrc: "https://io.jsc.nasa.gov/photos/vrps/15018/video/iss073m143281614.mp4",
        crossOrigin: null,
        pageOrigin,
      })
    ).toBe(true);
  });

  test("does not require the proxy when the video was loaded in CORS mode", () => {
    expect(
      videoNeedsSnapshotProxy({
        currentSrc: "https://emss-lambda2.fit.nasa.gov/recordings/get?path=DL1_ISS",
        crossOrigin: "anonymous",
        pageOrigin,
      })
    ).toBe(false);
  });

  test("does not require the proxy for Media Source Extensions (hls.js) playback", () => {
    expect(
      videoNeedsSnapshotProxy({
        currentSrc: "blob:https://coda.fit.nasa.gov/0b6f1c1e",
        crossOrigin: "anonymous",
        pageOrigin,
      })
    ).toBe(false);
    expect(
      videoNeedsSnapshotProxy({
        currentSrc: "blob:https://coda.fit.nasa.gov/0b6f1c1e",
        crossOrigin: null,
        pageOrigin,
      })
    ).toBe(false);
  });

  test("does not require the proxy for a same-origin video", () => {
    expect(
      videoNeedsSnapshotProxy({
        currentSrc: "https://coda.fit.nasa.gov/static/video.mp4",
        crossOrigin: null,
        pageOrigin,
      })
    ).toBe(false);
  });
});

describe("buildVideoSnapshotProxyUrl", () => {
  test("encodes the video URL into the same-origin proxy route", () => {
    expect(buildVideoSnapshotProxyUrl("https://io.jsc.nasa.gov/a b/video/x.mp4?t=1&u=2")).toBe(
      "/api/v1/restricted/videoSnapshotSource?url=https%3A%2F%2Fio.jsc.nasa.gov%2Fa%20b%2Fvideo%2Fx.mp4%3Ft%3D1%26u%3D2"
    );
  });
});

describe("getSnapshotFrameDate", () => {
  test("uses the video start time plus the playback position when the start time is known", () => {
    // The playhead says 14:46:21, but the MTX video has drifted and is showing 14:46:26.5
    expect(
      getSnapshotFrameDate({
        videoStartUtc: "2026-12-22T14:46:00Z",
        videoCurrentTimeSeconds: 26.5,
        appSeconds: 14 * 3600 + 46 * 60 + 21,
        playheadDate: "2026-12-22T00:00:00.000Z",
      }).toISOString()
    ).toBe("2026-12-22T14:46:26.500Z");
  });

  test("uses the playhead time when the video start time is not known", () => {
    expect(
      getSnapshotFrameDate({
        videoStartUtc: null,
        videoCurrentTimeSeconds: 999,
        appSeconds: 14 * 3600 + 46 * 60 + 21,
        playheadDate: "2026-12-22T00:00:00.000Z",
      }).toISOString()
    ).toBe("2026-12-22T14:46:21.000Z");
  });
});

describe("captureVideoSnapshot", () => {
  /** Minimal browser globals so the snapshot flow can run in the Node test environment */
  const stubBrowser = ({ pngEncodingSucceeds }: { pngEncodingSucceeds: boolean }) => {
    const anchor = { href: "", download: "", click: vi.fn() };
    const canvas = {
      width: 0,
      height: 0,
      getContext: () => ({
        drawImage: vi.fn(),
        measureText: () => ({ width: 100 }),
        fillRect: vi.fn(),
        fillText: vi.fn(),
        getImageData: vi.fn(),
      }),
      toBlob: (callback: (blob: Blob | null) => void) =>
        callback(pngEncodingSucceeds ? new Blob(["png"]) : null),
    };
    vi.stubGlobal("HTMLMediaElement", { HAVE_CURRENT_DATA: 2 });
    vi.stubGlobal("alert", vi.fn());
    vi.stubGlobal("document", {
      createElement: (tagName: string) => (tagName === "canvas" ? canvas : anchor),
      body: { appendChild: vi.fn(), removeChild: vi.fn() },
    });
    const createObjectURL = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:snapshot");
    const revokeObjectURL = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
    return { anchor, createObjectURL, revokeObjectURL };
  };

  const stubSaveFilePicker = (showSaveFilePicker: () => Promise<unknown>) => {
    vi.stubGlobal("window", {
      location: { origin: "https://coda.fit.nasa.gov" },
      showSaveFilePicker,
    });
  };

  const captureArguments = () => ({
    videoElement: {
      readyState: 4,
      videoWidth: 1920,
      videoHeight: 1080,
      currentTime: 5,
      currentSrc: "blob:https://coda.fit.nasa.gov/0b6f1c1e",
      crossOrigin: "anonymous",
    } as unknown as HTMLVideoElement,
    source: "ISS" as Source,
    channel: 0,
    activeVideoFileID: "",
    appSeconds: 3600,
    playheadDate: "2026-12-22T00:00:00.000Z",
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  test("does not open the save dialog when the frame cannot be captured", async () => {
    stubBrowser({ pngEncodingSucceeds: false });
    const showSaveFilePicker = vi.fn();
    stubSaveFilePicker(showSaveFilePicker);

    await captureVideoSnapshot(captureArguments());

    expect(showSaveFilePicker).not.toHaveBeenCalled();
    expect(alert).toHaveBeenCalledWith("Snapshot failed: Could not encode snapshot as PNG");
  });

  test("writes the captured PNG to the file the user chose", async () => {
    stubBrowser({ pngEncodingSucceeds: true });
    const write = vi.fn();
    const close = vi.fn();
    const showSaveFilePicker = vi.fn(async () => ({
      createWritable: async () => ({ write, close }),
    }));
    stubSaveFilePicker(showSaveFilePicker);

    await captureVideoSnapshot(captureArguments());

    expect(showSaveFilePicker).toHaveBeenCalledWith(
      expect.objectContaining({ suggestedName: "ISS_DL1_2026-12-22T01-00-00Z.png" })
    );
    expect(write).toHaveBeenCalledWith(expect.any(Blob));
    expect(close).toHaveBeenCalled();
  });

  test("falls back to a download when the save dialog is refused after a slow capture", async () => {
    vi.useFakeTimers();
    const { anchor, revokeObjectURL } = stubBrowser({ pngEncodingSucceeds: true });
    stubSaveFilePicker(async () => {
      throw new DOMException("Must be handling a user gesture", "SecurityError");
    });

    await captureVideoSnapshot(captureArguments());

    expect(anchor.download).toBe("ISS_DL1_2026-12-22T01-00-00Z.png");
    expect(anchor.click).toHaveBeenCalled();
    // The object URL must stay alive until the browser has read the blob
    expect(revokeObjectURL).not.toHaveBeenCalled();
    vi.runAllTimers();
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:snapshot");
  });
});
