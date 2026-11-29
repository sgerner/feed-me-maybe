# Agent Guidelines: Feed Me Maybe

## Overview

Self-hosted AI-powered RSS reader built with SvelteKit 3, Svelte 5 (runes), SQLite (`better-sqlite3`), Workbox PWA (`@vite-pwa/sveltekit`), and an optional Cloudflare Worker proxy (`reddit-proxy/`).

This repository runs two required GitHub Actions jobs in [`.github/workflows/ci.yml`](.github/workflows/ci.yml): `verify` and `docker`. Run the matching checks locally before opening or updating a pull request.

## Prerequisites

- **Node.js** `>=22.19.0` (CI and `Dockerfile` use Node 26) and **npm**
- **Python** `3.12+` with dev tools from `requirements-dev.txt` (`ruff`, `mypy`)
- **Docker** (with `curl` on the host) for container smoke verification

Install dependencies once per workspace:

```bash
npm ci
python3 -m pip install -r requirements-dev.txt
```

If your system Python is externally managed, install `requirements-dev.txt` inside `.venv` (`python3 -m venv .venv && . .venv/bin/activate && python -m pip install -r requirements-dev.txt`).

## Runtime Isolation Boundaries

TypeScript type checking (`npm run check`) and ESLint (`npm run lint`) isolate globals across five execution environments. Keep imports and global usage within each runtime's boundary:

- **SvelteKit App & Server (`tsconfig.json`)**: Covers `src/**` (excluding `src/sw.ts`), `static/**/*.js`, `reddit-proxy/**/*.ts`, and root config files with `"erasableSyntaxOnly": true`.
  - **Browser modules** (`**/*.svelte`, `static/**/*.js`, `src/lib/client/**`, `src/lib/components/**`, `src/lib/stores/**`, `src/lib/offline/sync.ts`, `src/lib/offline/index.ts`, `src/lib/utils/{disclosure-menu,focus-trap,keyboard-shortcuts}.ts`, `+page.ts`, `+layout.ts`) may use DOM globals (`window`, `document`, `localStorage`) and must not reference Node globals (`Buffer`, `process`).
  - **Server modules** (`src/lib/server/**`, `src/hooks.server.ts`, `src/env.ts`, `+server.ts`, `+page.server.ts`, `+layout.server.ts`) may use Node globals (`Buffer`, `process`) and must not reference DOM or worker globals (`window`, `document`, `localStorage`, `indexedDB`, `caches`, `self`).
  - **Shared modules** (`src/lib/**` outside `client/`, `server/`, `components/`, `stores/`, and `offline/`) must remain runtime-neutral.
- **Service Worker (`tsconfig.sw.json`)**: Extends `$app/tsconfig/service-worker` with `"types": []` and `"erasableSyntaxOnly": true` for `src/sw.ts` and its worker-safe `src/lib/offline/{db,outbox,state,store,types}.ts` dependencies. Keep `window`/`document` listeners in `src/lib/offline/sync.ts`, and do not reference DOM or Node globals in worker-imported modules.
- **CLI Evaluation Scripts (`tsconfig.scripts.json`)**: Covers `scripts/**` with `"types": ["node"]` and `"erasableSyntaxOnly": true` so scripts and imported server helpers run directly under `node --experimental-strip-types` (avoid `enum`, `namespace`, and constructor parameter properties).
- **Cloudflare Worker (`tsconfig.worker.json`)**: Covers `reddit-proxy/index.js` with `"lib": ["ES2023", "WebWorker"]` and `"types": []` (no DOM or Node globals).
- **Tests (`**/*.test.ts`)**: Vitest runs in Node and allows both `globals.node` and `globals.browser` so tests can read `process.env` and stub DOM/worker globals.

## Local CI Parity: `jobs.verify`

Set `APP_SECRET` to a random value of at least 32 characters when running tests locally (`vitest.config.ts` isolates `.env` loading to `src/`, so a root `.env` file is not loaded during Vitest runs):

```bash
export APP_SECRET=ci-only-test-key-not-for-production
```

Run the same verification sequence as `jobs.verify` in `.github/workflows/ci.yml` before opening or updating a pull request:

```bash
# Audit production dependencies
npm audit --omit=dev --audit-level=moderate

# Check formatting and runtime-scoped ESLint rules
npm run lint
npm run lint:python

# Run SvelteKit/TypeScript (app, SW, scripts, worker) and Python static checks
npm run check
npm run check:python

# Verify Drizzle scratch schema and migrations
npm run db:generate && npm run db:migrate

# Run Vitest (including reddit-proxy in workerd) and Python unit tests
APP_SECRET=ci-only-test-key-not-for-production npm test

# Build the SvelteKit application and dry-run bundle the Cloudflare Worker
APP_SECRET=ci-only-test-key-not-for-production npm run build
npm run build:worker
```

### Command Reference (`jobs.verify`)

- `npm run lint` — Prettier formatting check (`prettier --check .`) and runtime-scoped ESLint (`eslint --max-warnings=0 .`, fails on warnings). Use `npm run format` to auto-format Markdown, YAML, JSON, Svelte, and TypeScript files.
- `npm run lint:python` — Ruff lint checks on `scripts/`.
- `npm run check` — `svelte-kit sync`, `svelte-check --fail-on-warnings`, and `tsc` across `tsconfig.sw.json`, `tsconfig.scripts.json`, and `tsconfig.worker.json`.
- `npm run check:python` — `mypy` static type checks on `scripts/`.
- `npm run db:generate && npm run db:migrate` — Verifies Drizzle schema generation against the scratch database (`data/drizzle-scratch.db`).
- `npm test` — Runs Vitest (`npm run test:unit`, including `reddit-proxy` in `workerd`) and Python `unittest` (`npm run test:python`).
- `npm run build` — Runs `vite build` (`@sveltejs/adapter-node` + `@vite-pwa/sveltekit` `service-worker.js` bundle).
- `npm run build:worker` — Dry-run bundles the Cloudflare Worker (`reddit-proxy/wrangler.toml`) into `dist/reddit-proxy`.

## Local CI Parity: `jobs.docker`

`vite build` sets `$app/env` `building = true`, which skips runtime startup hooks in `src/hooks.server.ts`, `docker-entrypoint.sh`, SQLite initialization in `/app/data`, and externalized `node_modules` resolution. Always run the container smoke check when touching `Dockerfile`, `docker-entrypoint.sh`, `package.json` dependencies, authentication, or server startup code:

```bash
docker build -t feed-me-maybe:ci .
npm run test:container
```

`npm run test:container` runs [`scripts/smoke-container.sh`](scripts/smoke-container.sh), which:

1. Starts `feed-me-maybe:ci` detached as `USER node` (`uid=1000`) on an ephemeral `127.0.0.1` port with runtime `APP_PASSWORD`, a 64-character hex `APP_SECRET`, `ORIGIN=http://127.0.0.1:3000`, and fast healthcheck overrides (`--health-interval=1s`, `--health-start-interval=250ms`, `--health-timeout=3s`, `--health-start-period=5s`, `--health-retries=5`).
2. Polls `docker inspect` until the container reaches `running:healthy`, failing fast if it exits or becomes `unhealthy`.
3. Verifies HTTP `200` on `GET /login` and `GET /service-worker.js`, HTTP `401` on unauthenticated `GET /api/feeds`, HTTP `200` + `feed-me-maybe-session` cookie issuance on `POST /api/login`, and HTTP `200` on authenticated `GET /api/feeds`.
4. Stops the container cleanly with `docker stop -t 5` and removes temporary resources (or dumps health state and `docker logs` to `stderr` and exits `1` on failure).

Tip: If `feed-me-maybe:ci` has not been built yet, `npm run test:container` builds it automatically. After local edits, run `BUILD_IMAGE=1 npm run test:container` (or `docker build -t feed-me-maybe:ci . && npm run test:container`) so you test the latest image.

## Targeted Checks

- Run a single Vitest file:
  ```bash
  APP_SECRET=ci-only-test-key-not-for-production npx vitest run reddit-proxy/index.test.ts
  ```
- Format modified files with Prettier:
  ```bash
  npm run format
  ```
- Clean untracked local build or migration scratch directories (`./dist`, `./.wrangler`, `./data`, `./drizzle`) before committing.

## Guardrails

- Preserve the `verify` and `docker` job names and `permissions: contents: read` in `.github/workflows/ci.yml` for branch protection.
- Do not use Drizzle CLI commands against the runtime SQLite database; runtime schema migrations live in `src/lib/server/db/migrate.ts` (executed at server startup), while `drizzle.config.ts` targets `./data/drizzle-scratch.db`.
- Preserve the `buildSW` service worker source (`src/sw.ts`) and output filename (`service-worker.js`) in `vite.config.ts`, as well as `static/offline.html` and `static/offline.js`.
- Keep `@typescript-eslint/no-explicit-any` set to `'off'` in `eslint.config.js`.
- Never bake `APP_PASSWORD` or `APP_SECRET` into `Dockerfile` layers; pass secrets via runtime environment variables.
