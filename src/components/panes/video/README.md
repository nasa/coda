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
- **Cross-origin:** browsers block JavaScript from reading pixels of a video served by another
  site unless that site sends CORS headers (`Access-Control-Allow-Origin`) and the `<video>` was
  requested with `crossOrigin`. Drawing such a video marks the canvas unreadable and
  `getImageData`/`toBlob` throw `SecurityError`. How each player is handled:
  - **HLS / MTX:** `<video crossOrigin="anonymous">`. The MediaMTX server
    (`emss-lambda2.fit.nasa.gov`) echoes any `Origin` in `Access-Control-Allow-Origin`.
    hls.js playback uses a `blob:` Media Source URL, which is always readable.
  - **IO:** `io.jsc.nasa.gov` sends no CORS headers (checked against a real video file), so the
    IO player keeps loading without `crossOrigin` (adding it would stop IO playback). On click,
    `videoNeedsSnapshotProxy` detects this, and `captureVideoSnapshot` loads a hidden `<video>`
    from the same-origin proxy route (below), seeks to the visible player's `currentTime`, and
    captures that frame. The save dialog opens right away, in parallel with loading.

## Snapshot proxy route (`/api/v1/restricted/videoSnapshotSource?url=...`)

Server code: `src/server/express/routes/restricted/videoSnapshotSource.ts` (tests next to it).

- Streams the upstream video through to the browser. **Nothing is saved to disk**, only the
  current chunk is in memory, so there is nothing to clean up.
- Forwards the browser's `Range` header. IO supports range requests (`206 Partial Content`), so
  the browser downloads only the bytes for the requested frame, not the whole file (IO "low res"
  files can be over 2 GB).
- Aborts the upstream request when the browser closes the connection (browsers do this on seek).
- IO video files need no sign-in (verified: `200`/`206` with no cookies), so the server can
  fetch them directly.
- Security: requires a signed-in user (behind the launchpad-authed nginx `/api/v1/restricted`
  location and `getUser` in Express); only `https` on port 443, no embedded credentials; refuses
  upstream redirects; only passes through `video/*` responses; does not forward upstream cookies.
- Normal playback never uses this route.

### Other video hosts (must be added to the allowed list)

The route only fetches from hosts in **`ALLOWED_VIDEO_SNAPSHOT_HOSTS`**, at the top of
`src/server/express/routes/restricted/videoSnapshotSource.ts`. Only `io.jsc.nasa.gov` is listed.

Videos from any other host play normally, but the snapshot fails with "Could not load this video
for the snapshot (<host>). The host may not be enabled for snapshots." CODA has several such
hosts: **media override manifests**, managed on the Admin > Media Overrides page
(`/admin/mediaOverrides`, stored in the media override table). Each override's `url` points to a
`videoManifest.json` (fetched by `fetchForgedIoManifest`), and each video's `mediaLowResURL` in
that manifest can be on any server. Restricted overrides (`/api/v1/restricted/videos`) use the
same manifests.

To enable snapshots for one of those hosts:
1. Add its hostname (from the manifest's `mediaLowResURL` values, not the manifest `url`) to
   `ALLOWED_VIDEO_SNAPSHOT_HOSTS`.
2. Check it supports range requests and needs no sign-in:
   `curl -I -r 0-1023 <video URL>` should return `206 Partial Content` with `Content-Type: video/...`.
   A redirect or a non-video response is refused by the route.
3. Add a case for it in the route's tests.
