# Video panes

Notes for working on the video pane components.

## Structure

- Two pane types use these components: `video_downlink` and `video_non_downlink`. Both render
  `VideoPaneChooser` in the pane body and their own header controls (`VideoDLPaneControls` /
  `VideoOtherPaneControls`), registered in the dockview pane and header-action maps.
- The pane body and header controls are **separate React trees**. They share state only through
  Redux (`state.framework.paneInstances[paneInstanceId].paneStateData`, typed `VideoPaneStateData`).
- `VideoPaneChooser` picks one player per playhead second via `determineVideoPlayerType` in the
  video utilities. Priority: IO, then HLS, then MTX, then the poster pane. If
  `VITE_PUBLIC_LIVE_STREAMS_ENABLED` is not `"true"`, it always renders the IO player.

| Player | Video source | How the `<video>` is loaded |
| ------ | ------------ | --------------------------- |
| IO | Imagery Online (`https://io.jsc.nasa.gov`), `mediaLowResURL` | Direct `src`, no `crossOrigin` |
| HLS | MediaMTX live (`VITE_PUBLIC_MEDIA_MTX_HLS_URL`) | hls.js Media Source Extensions (Safari: native `src`) |
| MTX | MediaMTX recordings `/get` (`VITE_PUBLIC_MEDIA_MTX_RECORDINGS_URL`) | Direct `src` |

- `channel` is the zero-based downlink index (downlink number is `channel + 1`); non-downlink
  panes use `channel === -1` and `activeVideoFileID`.
- Every player syncs its `<video>` to the app playhead (`ClockInterval` + `appSeconds`).

## Snapshot button (camera icon)

The camera button sits on the video, directly below the fullscreen (expand) button, in each
player (IO, HLS, MTX). It reuses the fullscreen button's `.expandBtn` class, so it only appears on
hover (or for 3 seconds after a touch, via `.expandBtnVisible`) and only while the fullscreen button
is shown; `.snapshotBtn` moves it down to `top: 40px`. It saves the current frame as a PNG.

- **Capture function:** `captureVideoSnapshot` in the video utilities. Each player passes its own
  `<video>` ref plus `source`, `channel`, `activeVideoFileID`, `appSeconds`, and `playheadDate`.
  Any new player needs the same button.
- **Resolution:** the canvas uses `videoWidth` × `videoHeight` (the decoded stream's native size,
  not the on-screen size). IO plays `mediaLowResURL`, so IO snapshots are only as large as that file.
- **UTC:** the playhead time (`dateFromAppSeconds(appSeconds, playheadDate)`), whole-second
  precision. Players tolerate about 1 second of drift (IO) or more (HLS/MTX), so the stamp can
  differ slightly from the exact frame time.
- **Overlay:** UTC text (`formatSnapshotUtcText`) drawn bottom-right on a translucent black box,
  font size 3.5% of image height (minimum 14px).
- **File name:** `buildSnapshotFileName` → `<Source>_<DLn | activeVideoFileID>_<YYYY-MM-DDTHH-MM-SS>Z.png`
  (colons replaced for Windows). Both helpers are in the video utilities and unit-tested.
- **Save prompt:** `window.showSaveFilePicker` (Chromium only). The picker is opened before any
  other `await` so the click still counts as user activation. Other browsers fall back to an
  `<a download>` link, which only prompts if the browser is set to ask where to save.
- **Cross-origin:** a canvas becomes "tainted" if a cross-origin video was loaded without
  `crossOrigin`, even if the server sends CORS headers. HLS and MTX `<video>` elements use
  `crossOrigin="anonymous"`; the MediaMTX server (`emss-lambda2.fit.nasa.gov`) echoes any
  `Origin` in `Access-Control-Allow-Origin`. hls.js MSE playback is never tainted.
  IO does **not** set `crossOrigin` because it is unverified whether IO sends CORS headers;
  adding it without server support would break IO playback. If capture is blocked, the user gets
  an alert explaining the server does not allow snapshots.
