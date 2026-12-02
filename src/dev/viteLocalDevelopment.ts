import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { UserConfig } from "vite";
import mkcert from "vite-plugin-mkcert";
import { sharedAuthPlugin } from "./viteSharedAuth";
import {
  TALKYBOT_PROXY_PREFIX,
  setupTalkybotProxyEnv,
  talkybotProxy,
  talkybotProxyLogger,
} from "./viteTalkybotProxy";

/** Local HTTPS and shared auth; called only when starting the Vite dev server. */
export const localDevelopmentConfig = (rootDir: string, port: number): UserConfig => {
  const certDir = join(rootDir, ".local/certs");
  const keyDir = join(rootDir, ".local/private");
  const caPath = join(rootDir, ".env.local.cert.pem");
  const ca = existsSync(caPath) ? readFileSync(caPath, "utf8") : undefined;
  mkdirSync(certDir, { recursive: true });
  mkdirSync(keyDir, { recursive: true });

  const authHost = process.env.AUTH_HOST || "emss-auth.fit.nasa.gov";
  // Route the browser's Talkybot traffic through a same-origin Vite proxy (see viteTalkybotProxy).
  const talkybotUpstream = setupTalkybotProxyEnv(
    `https://coda-local.fit.nasa.gov${port === 443 ? "" : `:${port}`}`
  );

  return {
    plugins: [
      mkcert({
        hosts: ["coda-local.fit.nasa.gov"],
        savePath: join(rootDir, ".local/mkcert"),
        // Keep the paths already mounted by the Docker preview.
        certFileName: join(certDir, "nginx.crt"),
        keyFileName: join(keyDir, "nginx.key"),
      }),
      process.env.MOCK_USER !== "true" &&
        sharedAuthPlugin({
          authOrigin: `https://${authHost}`,
          ca,
        }),
      talkybotUpstream ? talkybotProxyLogger(talkybotUpstream, authHost) : null,
    ],
    server: {
      allowedHosts: ["coda-local.fit.nasa.gov"],
      strictPort: true,
      proxy: talkybotUpstream
        ? { [TALKYBOT_PROXY_PREFIX]: talkybotProxy(talkybotUpstream, ca) }
        : undefined,
    },
  };
};
