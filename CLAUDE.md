# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

**CODA** (Contextual Operations Data Activation) is a NASA full-stack TypeScript web application for consolidating mission, training, and testing context into a unified platform with real-time data visualization, interactive maps, and historical event management.

This project is hosted on [GitLab](https://eegitlab.fit.nasa.gov), and its project ID is 670.

## Commands

```bash
npm i                        # Install dependencies
npm run dev                  # Start frontend (Vite HMR) + backend (ESBuild watch + auto-restart)
npm run build                # Production build (frontend + backend)
npm run test                 # Run tests (Vitest)
npm run test:coverage        # Run tests with coverage
npm run test:all             # Full check: lint + tsc + build + test
npm run lint                 # Lint JS and CSS in parallel
npm run lint:fix             # Auto-fix lint issues
npm run tsc                  # TypeScript type check

# Run a single test file
npx vitest src/path/to/file.spec.ts

# Database migrations
npm run migration:up
npm run migration:down
npm run migration:create

# Docker: start only the supporting services (PostgreSQL etc.)
npm run docker:services
```

Development requires PostgreSQL running (via `npm run docker:services`) before starting `npm run dev`. `src/dev/viteLocalDevelopment.ts` uses `vite-plugin-mkcert` to generate a trusted local certificate automatically; use `https://coda-local.fit.nasa.gov:3000`. Docker preview reuses the existing certificate; run `npm run dev:cert` once before `npm run docker:preview` if Vite has not already generated it. Certificate setup runs only for local development, not builds, Vite preview, or tests. With the default `MOCK_USER=false`, `src/dev/viteSharedAuth.ts` validates the shared session with `AUTH_HOST` and forwards the trusted JWT to the API, which binds to loopback in development. Use `MOCK_USER=true` explicitly for offline development after initial certificate setup. In `npm run dev`, the comm panel reaches Talkybot through a same-origin Vite proxy (`src/dev/viteTalkybotProxy.ts`, `/talkybot/*` → `VITE_PUBLIC_TALKYBOT_URL`), so Talkybot's CORS allowlist is not involved. `AUTH_HOST` must match the target Talkybot's auth; Vite warns at startup otherwise.

## Architecture

CODA is a **full-stack monorepo** with a clear frontend/backend split:

- **Frontend**: React 19 SPA, built by Vite → `.local/vite/dist/`
- **Backend**: Express 5 REST API + Socket.IO, bundled by ESBuild → `.local/express/dist/api.js`
- **Database**: PostgreSQL via MikroORM 6 (using entity decorators, `experimentalDecorators: true`)
- **State**: Redux Toolkit slices + async thunks on the client

### Source Layout

```
src/
├── components/          # React UI components
├── pages/               # React Router pages
├── store/               # Redux slices and thunks (thunk/ subdirectory)
├── server/
│   ├── express/         # HTTP server, REST routes, Socket.IO handlers
│   ├── database/        # MikroORM config, entity models, migrations, seeds
│   ├── processing/      # Business logic (ephemeris, GPS, day/night, graphs)
│   └── services/        # External API integrations
├── utils/               # Shared utilities (logging, env, Redux hooks)
├── packages/            # Reusable logic packages
└── typings/             # Global TypeScript type definitions
```

### Data Flow

```
External APIs (SpaceTrack, EMSS, Maestro, LaunchPad)
  → Express routes → Processing layer → MikroORM → PostgreSQL
  → Socket.IO events → Redux store → React components
```

REST API is served at `/api/v1/`. Key route groups: `/db/*` (CRUD), `/emss/*`, `/user/current`, `/external/daynight/*`, `/log/from-client`, `/restricted/*` (auth-gated restricted media delivery).

### Key Patterns

- **TypeScript strict mode** throughout; `baseUrl: "./src"` enables `import from "components/..."` style imports.
- **MikroORM RequestContext** wraps each HTTP request for identity-map isolation.
- **Socket.IO** handles real-time updates: GPS, sequences, video/photo timeline, ephemeris. (Talkybot connects directly client-to-server, not through CODA's socket.) The client socket retries reconnecting indefinitely on `coda.fit.nasa.gov` and up to 500 times elsewhere (`isProductionServerURL` in `SocketClient`).
- **Redux** uses `useAppSelector` / `useAppDispatch` wrappers — ESLint enforces this; bare `useSelector`/`useDispatch` imports are forbidden.
- **Lodash**: import specific functions only (`import sortBy from "lodash/sortBy"`), not the full package.
- **CSS Modules** for all component styling; Stylelint enforces CSS module best practices.

### Build Config Files

- `vite.config.mts` — Frontend build, dev proxy to backend port 3001, chunk splitting for react/plotly/mapbox/fonts/paper.
- `esbuild.mjs` — Backend ESM bundle, watch mode with auto-server-restart, Node debugger on port 8229.
- `vitest.config.mts` — Tests in `src/**/*.spec.ts`, JUnit output to `./junit.xml` for CI.
- `eslint.config.mjs` — ESLint 9 flat config with TypeScript, React, Prettier, and CSS Modules plugins.

### External Integrations

- **SpaceTrack**: TLE orbital data for ephemeris calculations
- **EMSS Matrix**: Mission operations data
- **Maestro**: Day/night terminator calculations
- **Talkybot**: Direct client-to-server real-time communication (browser connects straight to Talkybot's Socket.IO + REST API using the shared `.fit.nasa.gov` auth cookie)
- **LaunchPad**: NASA OAuth2 user authentication proxy
- **EMSS AD proxy**: Read-only NASA Active Directory user lookups (`AD_PROXY_URL`, authenticated with `EMSS_TOKEN`), used to search users by name or AUID for access groups
- **Mapbox/MapLibre**: Map rendering

### Authentication (shared auth)

- CODA no longer runs its own oauth2-proxy + redis sidecar. Nginx delegates
  auth via `auth_request` (`docker/nginx/root/etc/nginx/templates/route-require-auth.conf.template`) to a
  **shared** oauth2-proxy at `${AUTH_HOST}` (LaunchPad-backed), configured
  in `env.config.ts`. Every environment uses `emss-auth.fit.nasa.gov` to share
  authentication with the production Talkybot client. The official nginx entrypoint renders
  `docker/nginx/root/etc/nginx/templates/*.template` into `/etc/nginx/conf.d/`
  at container start, substituting `AUTH_HOST` and `AUTH_COOKIE_NAME`.
- Because the shared proxy's session cookie is scoped to `.fit.nasa.gov`, a
  user already signed in to any other EMSS app on that domain is
  automatically signed in here too.

### Deployment (GitLab CI)

- `int` branch → `coda-int.fit.nasa.gov`
- `prod` branch → `coda.fit.nasa.gov`
- Feature branches → element-named dev servers

## Component Docs Index

- `src/pages/admin/ACCESS_GROUPS.md` — access groups for restricted media: data model (`auids`, `managerAuids`), superuser vs. group manager vs. member permissions, the superuser Access Groups pages, the Restricted Video Access page (`/admin/restrictedVideoAccess`) where group managers add and remove AUIDs, the `/api/v1/db/accessGrants/managed` endpoints (adding an AUID that is already in the group returns 409), the AUID search picker (first name, last name, "last name, first name", or AUID) backed by the EMSS AD proxy (`/api/v1/db/accessGrants/directorySearch`, `AD_PROXY_URL`) with display names stored per AUID, the Access Group edit form layout (Group Members and Managers sections, each with either/or directory search or comma-separated textarea, then the current list with remove buttons, collapsible; names looked up on submit), the admin index "Permission Management" section, the startup audit that fills in missing display names (`backfillAccessGrantDisplayNames`), and `serverLogger` audit entries.
