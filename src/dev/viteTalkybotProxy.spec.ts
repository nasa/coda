import { afterEach, describe, expect, it, vi } from "vitest";
import {
  TALKYBOT_PROXY_PREFIX,
  setupTalkybotProxyEnv,
  talkybotAuthMismatch,
  talkybotProxy,
} from "./viteTalkybotProxy";

const localOrigin = "https://coda-local.fit.nasa.gov:3000";

describe("talkybotProxy", () => {
  const proxy = talkybotProxy("https://talkybot-int.fit.nasa.gov/");

  it("targets the Talkybot origin over websockets", () => {
    expect(proxy.target).toBe("https://talkybot-int.fit.nasa.gov");
    expect(proxy.ws).toBe(true);
    expect(proxy.changeOrigin).toBe(true);
  });

  it("strips the local proxy prefix", () => {
    expect(proxy.rewrite?.(`${TALKYBOT_PROXY_PREFIX}/api/v1/transcript/2026-01-01`)).toBe(
      "/api/v1/transcript/2026-01-01"
    );
    expect(proxy.rewrite?.(TALKYBOT_PROXY_PREFIX)).toBe("/");
  });
});

describe("setupTalkybotProxyEnv", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("points the client at the proxy and returns the real upstream", () => {
    vi.stubEnv("VITE_PUBLIC_TALKYBOT_URL", "https://talkybot-int.fit.nasa.gov");
    vi.stubEnv("CODA_DEV_TALKYBOT_UPSTREAM", "");

    expect(setupTalkybotProxyEnv(localOrigin)).toBe("https://talkybot-int.fit.nasa.gov");
    expect(process.env.VITE_PUBLIC_TALKYBOT_URL).toBe(`${localOrigin}/talkybot`);
  });

  it("never proxies to itself when Vite restarts with the rewritten URL", () => {
    vi.stubEnv("VITE_PUBLIC_TALKYBOT_URL", "https://talkybot.fit.nasa.gov");
    vi.stubEnv("CODA_DEV_TALKYBOT_UPSTREAM", "");
    setupTalkybotProxyEnv(localOrigin);

    expect(setupTalkybotProxyEnv(localOrigin)).toBe("https://talkybot.fit.nasa.gov");
  });

  it("is disabled without an absolute Talkybot URL", () => {
    vi.stubEnv("VITE_PUBLIC_TALKYBOT_URL", "");
    vi.stubEnv("CODA_DEV_TALKYBOT_UPSTREAM", "");

    expect(setupTalkybotProxyEnv(localOrigin)).toBeNull();
  });
});

describe("talkybotAuthMismatch", () => {
  it.each([
    ["https://talkybot-int.fit.nasa.gov", "emss-auth-int.fit.nasa.gov", false],
    ["https://talkybot.fit.nasa.gov", "emss-auth.fit.nasa.gov", false],
    ["https://talkybot.fit.nasa.gov", "emss-auth-int.fit.nasa.gov", true],
    ["https://talkybot-int.fit.nasa.gov", "emss-auth.fit.nasa.gov", true],
  ])("%s with %s → %s", (upstream, authHost, expected) => {
    expect(talkybotAuthMismatch(upstream, authHost)).toBe(expected);
  });
});
