import type { ClientRequest } from "node:http";
import { Agent } from "node:https";
import { rootCertificates } from "node:tls";
import type { Plugin, ProxyOptions } from "vite";

export const TALKYBOT_PROXY_PREFIX = "/talkybot";

/** Remembers the real upstream across Vite restarts, after VITE_PUBLIC_TALKYBOT_URL is rewritten. */
const UPSTREAM_ENV = "CODA_DEV_TALKYBOT_UPSTREAM";

const isIntHost = (host: string): boolean => /-int\./.test(host);

/**
 * Same-origin proxy to Talkybot for local Vite development.
 *
 * Talkybot's CORS allowlist rejects `https://coda-local.fit.nasa.gov:3000`, so the browser instead calls
 * `/talkybot/*` on the Vite server, which forwards it — with the browser's shared session cookie —
 * to the real Talkybot.
 */
export const talkybotProxy = (target: string, ca?: string): ProxyOptions => {
  const upstream = new URL(target);
  const agent =
    upstream.protocol === "https:"
      ? new Agent({ ca: ca ? [...rootCertificates, ca] : undefined })
      : undefined;
  // Present as a same-origin request to Talkybot so its CORS/socket origin checks don't apply.
  const setOrigin = (outgoing: ClientRequest) => {
    if (outgoing.getHeader("origin")) outgoing.setHeader("Origin", upstream.origin);
    outgoing.removeHeader("referer");
  };

  return {
    target: upstream.origin,
    changeOrigin: true,
    ws: true,
    agent,
    proxyTimeout: 30000,
    rewrite: (path) => path.slice(TALKYBOT_PROXY_PREFIX.length) || "/",
    configure(proxy) {
      proxy.on("proxyReq", setOrigin);
      proxy.on("proxyReqWs", setOrigin);
    },
  };
};

/**
 * Resolve the real Talkybot upstream and point the client at the local proxy instead.
 *
 * Must run before Vite resolves VITE_* vars (process.env outranks .env files). Returns null when
 * no absolute Talkybot URL is configured.
 */
export const setupTalkybotProxyEnv = (localOrigin: string): string | null => {
  const proxyUrl = `${localOrigin}${TALKYBOT_PROXY_PREFIX}`;
  const configured = process.env.VITE_PUBLIC_TALKYBOT_URL;
  // On a Vite restart the env may already point at the proxy; never proxy to ourselves.
  const upstream =
    configured && !configured.startsWith(proxyUrl) ? configured : process.env[UPSTREAM_ENV];
  if (!upstream || !/^https?:\/\//.test(upstream)) return null;

  process.env[UPSTREAM_ENV] = upstream;
  process.env.VITE_PUBLIC_TALKYBOT_URL = proxyUrl;
  return upstream;
};

/** Warn when the proxy target can't share CODA's session. */
export const talkybotAuthMismatch = (upstream: string, authHost: string): boolean =>
  isIntHost(new URL(upstream).hostname) !== isIntHost(authHost);

export const talkybotProxyLogger = (upstream: string, authHost: string): Plugin => ({
  name: "coda-talkybot-proxy",
  apply: "serve",
  configureServer(server) {
    const { logger } = server.config;
    logger.info(`  Talkybot: ${TALKYBOT_PROXY_PREFIX}/* → ${upstream} (auth: ${authHost})`);
    if (talkybotAuthMismatch(upstream, authHost)) {
      logger.warn(
        `  Talkybot at ${upstream} likely uses different shared auth than AUTH_HOST=${authHost}; ` +
          "transcripts will fail to load."
      );
    }
  },
});
