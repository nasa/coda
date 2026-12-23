import { once } from "node:events";
import type { AddressInfo } from "node:net";

import express from "express";

import videoSnapshotSourceRoute, { parseAllowedVideoSnapshotUrl } from "./videoSnapshotSource";

const IO_VIDEO_URL = "https://io.jsc.nasa.gov/photos/vrps/15018/video/iss073m143281614.mp4";

const app = express();
app.use("/api/v1/restricted/videoSnapshotSource", videoSnapshotSourceRoute);

const originalFetch = globalThis.fetch;
const originalMockUser = process.env.MOCK_USER;

/** Upstream requests the route made, captured by the fetch mock. */
let upstreamRequests: { url: string; init?: RequestInit }[] = [];
/** Response the fetch mock returns for upstream requests. */
let upstreamResponseFactory: () => Response = () => new Response(null, { status: 500 });

beforeEach(() => {
  process.env.MOCK_USER = "true";
  upstreamRequests = [];
  // Requests to the local test server go through the real fetch; everything else is upstream
  globalThis.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : input.toString();
    if (url.startsWith("http://127.0.0.1")) return originalFetch(input, init);
    upstreamRequests.push({ url, init });
    return upstreamResponseFactory();
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

afterAll(() => {
  if (originalMockUser === undefined) {
    delete process.env.MOCK_USER;
  } else {
    process.env.MOCK_USER = originalMockUser;
  }
});

const requestSnapshotSource = async (videoUrl: string, headers?: Record<string, string>) => {
  const server = app.listen(0);
  await once(server, "listening");
  try {
    const { port } = server.address() as AddressInfo;
    const response = await fetch(
      `http://127.0.0.1:${port}/api/v1/restricted/videoSnapshotSource?url=${encodeURIComponent(videoUrl)}`,
      { headers }
    );
    return { response, body: Buffer.from(await response.arrayBuffer()) };
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
};

describe("parseAllowedVideoSnapshotUrl", () => {
  test("accepts an https Imagery Online video URL", () => {
    expect(parseAllowedVideoSnapshotUrl(IO_VIDEO_URL)?.hostname).toBe("io.jsc.nasa.gov");
  });

  test.each([
    ["a host that is not allowed", "https://example.com/video.mp4"],
    [
      "a host that only contains the allowed name",
      "https://evil-io.jsc.nasa.gov.example.com/x.mp4",
    ],
    ["plain http", "http://io.jsc.nasa.gov/x.mp4"],
    ["a non-default port", "https://io.jsc.nasa.gov:8443/x.mp4"],
    ["embedded credentials", "https://user:pass@io.jsc.nasa.gov/x.mp4"],
    ["a non-URL string", "not a url"],
    ["an empty string", ""],
  ])("rejects %s", (_description, rawUrl) => {
    expect(parseAllowedVideoSnapshotUrl(rawUrl)).toBeNull();
  });

  test("rejects non-string values", () => {
    expect(parseAllowedVideoSnapshotUrl(undefined)).toBeNull();
    expect(parseAllowedVideoSnapshotUrl(["https://io.jsc.nasa.gov/x.mp4"])).toBeNull();
  });
});

describe("GET /api/v1/restricted/videoSnapshotSource", () => {
  test("returns 401 when the user is not signed in", async () => {
    process.env.MOCK_USER = "false";
    const { response } = await requestSnapshotSource(IO_VIDEO_URL);
    expect(response.status).toBe(401);
    expect(upstreamRequests).toHaveLength(0);
  });

  test("returns 400 and does not fetch for a host that is not allowed", async () => {
    const { response } = await requestSnapshotSource("https://example.com/video.mp4");
    expect(response.status).toBe(400);
    expect(upstreamRequests).toHaveLength(0);
  });

  test("forwards the Range header and streams the partial video response through", async () => {
    const videoBytes = Buffer.from("0123456789");
    upstreamResponseFactory = () =>
      new Response(videoBytes, {
        status: 206,
        headers: {
          "Content-Type": "video/mp4",
          "Content-Length": String(videoBytes.length),
          "Content-Range": "bytes 0-9/2166661920",
          "Accept-Ranges": "bytes",
          "Set-Cookie": "upstream=secret",
        },
      });

    const { response, body } = await requestSnapshotSource(IO_VIDEO_URL, { Range: "bytes=0-9" });

    expect(upstreamRequests).toHaveLength(1);
    expect(upstreamRequests[0].url).toBe(IO_VIDEO_URL);
    expect((upstreamRequests[0].init?.headers as Record<string, string>).Range).toBe("bytes=0-9");
    expect(upstreamRequests[0].init?.redirect).toBe("manual");
    expect((upstreamRequests[0].init?.headers as Record<string, string>)["Accept-Encoding"]).toBe(
      "identity"
    );

    expect(response.status).toBe(206);
    expect(response.headers.get("content-type")).toBe("video/mp4");
    expect(response.headers.get("content-length")).toBe("10");
    expect(response.headers.get("content-range")).toBe("bytes 0-9/2166661920");
    expect(response.headers.get("accept-ranges")).toBe("bytes");
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(body.equals(videoBytes)).toBe(true);
  });

  test("does not forward Content-Length when upstream compressed the response", async () => {
    upstreamResponseFactory = () =>
      new Response("0123456789", {
        status: 200,
        headers: { "Content-Type": "video/mp4", "Content-Length": "4", "Content-Encoding": "gzip" },
      });
    const { response, body } = await requestSnapshotSource(IO_VIDEO_URL);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-length")).toBeNull();
    expect(body.toString()).toBe("0123456789");
  });

  test("returns 502 when the upstream response is not a video", async () => {
    upstreamResponseFactory = () =>
      new Response("<html>login</html>", { status: 200, headers: { "Content-Type": "text/html" } });
    const { response } = await requestSnapshotSource(IO_VIDEO_URL);
    expect(response.status).toBe(502);
  });

  test("returns 502 instead of following an upstream redirect", async () => {
    upstreamResponseFactory = () =>
      new Response(null, { status: 302, headers: { Location: "https://example.com/x.mp4" } });
    const { response } = await requestSnapshotSource(IO_VIDEO_URL);
    expect(response.status).toBe(502);
    expect(upstreamRequests).toHaveLength(1);
  });
});
