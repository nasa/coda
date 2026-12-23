import express, { Request, Response } from "express";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeWebReadableStream } from "node:stream/web";
import { getUser } from "packages/getUser";
import ConsoleLogger from "utils/logging/consoleLogger";

/**
 * Same-origin pass-through for video files, used only by the video pane snapshot button.
 *
 * Browsers refuse to let JavaScript read pixels from a video served by another site unless
 * that site sends CORS headers. Imagery Online does not, so the client loads a hidden copy of
 * the video through this route, seeks to the frame, and captures it. Playback does not use it.
 *
 * The response is streamed straight through: nothing is written to disk and only the current
 * chunk is held in memory. The browser's Range header is forwarded so it only downloads the
 * bytes it needs to decode the requested frame, not the whole (often multi-GB) file.
 *
 * NOTE: this endpoint MUST be reachable only via the launchpad-authed nginx path, and it only
 * fetches from the hosts below so it cannot be used to reach arbitrary servers.
 */

/**
 * Hosts the snapshot button may load video from. Add a host here when videos from another
 * server (e.g. a media override manifest hosted elsewhere) need snapshots.
 */
export const ALLOWED_VIDEO_SNAPSHOT_HOSTS = ["io.jsc.nasa.gov"];

/** Upstream response headers passed through to the browser. */
const FORWARDED_RESPONSE_HEADERS = [
  "content-type",
  "content-length",
  "content-range",
  "accept-ranges",
  "last-modified",
  "etag",
];

/**
 * Returns the parsed URL if it is an https URL on an allowed snapshot host, otherwise null.
 */
export const parseAllowedVideoSnapshotUrl = (rawUrl: unknown): URL | null => {
  if (typeof rawUrl !== "string" || rawUrl.trim() === "") return null;
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsedUrl.protocol !== "https:") return null;
  if (parsedUrl.username || parsedUrl.password) return null;
  if (parsedUrl.port && parsedUrl.port !== "443") return null;
  if (!ALLOWED_VIDEO_SNAPSHOT_HOSTS.includes(parsedUrl.hostname.toLowerCase())) return null;
  return parsedUrl;
};

const router = express.Router();

router.get("/", async (req: Request, res: Response): Promise<void> => {
  const user = getUser(req);
  if (user instanceof Error) {
    res.status(401).json({ status: "error", message: "Unauthorized: authentication required" });
    return;
  }

  const videoUrl = parseAllowedVideoSnapshotUrl(req.query.url);
  if (!videoUrl) {
    res.status(400).json({
      status: "error",
      message: `url must be an https video URL on one of: ${ALLOWED_VIDEO_SNAPSHOT_HOSTS.join(", ")}`,
    });
    return;
  }

  // Stop downloading from upstream as soon as the browser cancels (it does this on every seek)
  const upstreamAbortController = new AbortController();
  res.on("close", () => upstreamAbortController.abort());

  // Ask for the file as-is. Node's fetch silently decompresses gzip/br responses, which would
  // make the upstream Content-Length and Content-Range wrong for the bytes sent to the browser.
  const upstreamRequestHeaders: Record<string, string> = { "Accept-Encoding": "identity" };
  if (typeof req.headers.range === "string") upstreamRequestHeaders.Range = req.headers.range;

  let upstreamResponse: globalThis.Response;
  try {
    upstreamResponse = await fetch(videoUrl, {
      headers: upstreamRequestHeaders,
      // A redirect could point at a host outside the allowed list, so redirects are refused
      redirect: "manual",
      signal: upstreamAbortController.signal,
    });
  } catch (error) {
    if (upstreamAbortController.signal.aborted) return;
    ConsoleLogger.error(`Video snapshot source: failed to fetch ${videoUrl.href}`, error);
    res.status(502).json({ status: "error", message: "Failed to fetch video" });
    return;
  }

  const upstreamContentType = upstreamResponse.headers.get("content-type") ?? "";
  const isPassThroughStatus = upstreamResponse.status === 200 || upstreamResponse.status === 206;
  if (upstreamResponse.status === 416) {
    // Requested range is past the end of the file; let the browser handle it
    res.status(416);
    const contentRange = upstreamResponse.headers.get("content-range");
    if (contentRange) res.setHeader("Content-Range", contentRange);
    res.end();
    upstreamAbortController.abort();
    return;
  }
  if (!isPassThroughStatus || !upstreamContentType.startsWith("video/") || !upstreamResponse.body) {
    ConsoleLogger.warn(
      `Video snapshot source: upstream ${videoUrl.href} returned ${upstreamResponse.status} (${upstreamContentType || "no content-type"})`
    );
    upstreamAbortController.abort();
    res.status(502).json({ status: "error", message: "Upstream did not return a video" });
    return;
  }

  res.status(upstreamResponse.status);
  // If upstream compressed the response anyway, the body is decompressed, so its lengths no
  // longer match; let Express stream it without a Content-Length
  const isUpstreamCompressed =
    (upstreamResponse.headers.get("content-encoding") ?? "identity") !== "identity";
  for (const headerName of FORWARDED_RESPONSE_HEADERS) {
    if (isUpstreamCompressed && headerName === "content-length") continue;
    const headerValue = upstreamResponse.headers.get(headerName);
    if (headerValue) res.setHeader(headerName, headerValue);
  }
  res.setHeader("Cache-Control", "private, no-store");

  try {
    await pipeline(
      Readable.fromWeb(upstreamResponse.body as unknown as NodeWebReadableStream<Uint8Array>),
      res
    );
  } catch (error) {
    // The browser closing the connection mid-stream is normal when it seeks
    if (upstreamAbortController.signal.aborted) return;
    ConsoleLogger.error(`Video snapshot source: stream error for ${videoUrl.href}`, error);
    res.destroy();
  }
});

export default router;
