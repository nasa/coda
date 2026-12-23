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
player (IO, HLS, MTX). It is one shared component, `VideoSnapshotButton` (`video-snapshot-button.tsx`).
Each player passes it the same class string as its fullscreen button (`.expandBtn` plus
`.expandBtnVisible`), so it only appears on hover (or for 3 seconds after a touch) and only while
the fullscreen button is shown; the component's own `.snapshotBtn` moves it down to `top: 40px`.
It saves the current frame as a PNG.

- **Capture function:** `captureVideoSnapshot` in the video utilities. Each player renders
  `VideoSnapshotButton` with its `<video>` ref, `paneStateData`, and `appSeconds` (MTX also passes
  `videoStartUtc`); the button reads `source` and `playheadDate` from the store. Any new player
  needs the same button.
- **Resolution:** the canvas uses `videoWidth` × `videoHeight` (the decoded stream's native size,
  not the on-screen size). IO plays `mediaLowResURL`, so IO snapshots are only as large as that file.
- **UTC:** `getSnapshotFrameDate`.
  - **MTX:** the recording is requested with an exact `start` time (`lastURLStartTime`), so the frame
    time is that start plus the `<video>`'s `currentTime`. This is exact even though the player
    only resyncs to the playhead after 10 seconds of drift.
  - **IO / HLS:** the playhead time (`dateFromAppSeconds(appSeconds, playheadDate)`), whole-second
    precision. These players tolerate about 1 second of drift (IO) or more (HLS), so the stamp can
    differ slightly from the exact frame time.
- **Overlay:** UTC text (`formatSnapshotUtcText`) drawn bottom-right on a translucent black box,
  font size 3.5% of image height (minimum 14px).
- **File name:** `buildSnapshotFileName` → `<Source>_<DLn | activeVideoFileID>_<YYYY-MM-DDTHH-MM-SS>Z.png`
  (colons replaced for Windows). Both helpers are in the video utilities and unit-tested.
- **Save prompt:** the frame is captured and encoded to PNG first; if that fails, the user gets an
  alert and nothing is saved (no empty file is created). Then `window.showSaveFilePicker` (Chromium
  only) asks where to save. The picker needs recent user activation (about 5 seconds in Chrome), so
  if a slow IO proxy capture outlasts it and the picker throws `SecurityError`/`NotAllowedError`,
  the snapshot falls back to a download. Other browsers always use an `<a download>` link, which
  only prompts if the browser is set to ask where to save. The download's object URL is revoked
  after 40 seconds, not immediately, because some browsers (e.g. Firefox) read the blob
  asynchronously and cancel the download if it is revoked right after the click.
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
    captures that frame. The save dialog opens after the frame has loaded.

## Snapshot proxy route (`/api/v1/restricted/videoSnapshotSource?url=...`)

Server code: `src/server/express/routes/restricted/videoSnapshotSource.ts` (tests next to it).

- Streams the upstream video through to the browser. **Nothing is saved to disk**, only the
  current chunk is in memory, so there is nothing to clean up.
- Forwards the browser's `Range` header. IO supports range requests (`206 Partial Content`), so
  the browser downloads only the bytes for the requested frame, not the whole file (IO "low res"
  files can be over 2 GB).
- Sends `Accept-Encoding: identity` upstream. Node's `fetch` silently decompresses gzip/br
  responses, which would make the forwarded `Content-Length`/`Content-Range` wrong. If upstream
  compresses anyway, `Content-Length` is not forwarded.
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
