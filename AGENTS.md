# Agent Guidelines: Feed Me Maybe

## Overview

Self-hosted AI-powered RSS reader built with SvelteKit 3, Svelte 5 (runes), SQLite (`better-sqlite3`), Workbox PWA (`@vite-pwa/sveltekit`), and an optional Cloudflare Worker proxy (`reddit-proxy/`).

## Prerequisites

- **Node.js** `>=22.19.0` (CI and the Docker image run on Node 26)
- **Python** `3.12+` for script linting, type checks, and unit tests

Set up the Python developer tools in a local virtual environment:

```bash
python3 -m venv .venv
. .venv/bin/activate
python -m pip install -r requirements-dev.txt
```

Install Node dependencies using the same flags as CI:

```bash
npm ci --ignore-scripts --no-audit --no-fund
```

## Development Commands

| Command                | Description                                                                                      |
| ---------------------- | ------------------------------------------------------------------------------------------------ |
| `npm run dev`          | Start development server with hot reload                                                         |
| `npm run build`        | Build SvelteKit app for production                                                               |
| `npm run build:worker` | Dry-run bundle the Cloudflare Worker proxy                                                       |
| `npm run preview`      | Preview the production build locally                                                             |
| `npm run check`        | Type-check SvelteKit app, Service Worker, CLI scripts, and Cloudflare Worker (fails on warnings) |
| `npm run check:python` | Run mypy checks for Python scripts                                                               |
| `npm run check:watch`  | SvelteKit type checking in watch mode                                                            |
| `npm run lint`         | Run Prettier and runtime-scoped ESLint (fails on warnings)                                       |
| `npm run lint:python`  | Run Ruff checks for Python scripts                                                               |
| `npm run format`       | Auto-format code with Prettier                                                                   |
| `npm run test`         | Run Vitest (including `reddit-proxy` in `workerd`) and unittest                                  |
| `npm run test:unit`    | Run JavaScript and TypeScript tests with Vitest                                                  |
| `npm run test:python`  | Run Python unit tests                                                                            |
| `npm run test:watch`   | Run tests in watch mode                                                                          |
| `npm run db:generate`  | Generate Drizzle migration files                                                                 |
| `npm run db:migrate`   | Apply generated migrations to the Drizzle scratch database                                       |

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

## Local Verification (Matches CI)

Set `APP_SECRET` to a random value of at least 32 characters when running tests locally (`vitest.config.ts` isolates `.env` loading to `src/`, so a root `.env` file is not loaded during Vitest runs):

```bash
export APP_SECRET=ci-only-test-key-not-for-production
```

Run the same verification sequence as `.github/workflows/ci.yml` (`jobs.verify` and `jobs.docker`) before opening or updating a pull request:

```bash
npm ci --ignore-scripts --no-audit --no-fund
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

# Build the SvelteKit application, dry-run bundle the Cloudflare Worker, and build the Docker image
APP_SECRET=ci-only-test-key-not-for-production npm run build
npm run build:worker
docker build .
```

## Targeted Checks & Notes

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

- Do not use Drizzle CLI commands against the runtime SQLite database; runtime schema migrations live in `src/lib/server/db/migrate.ts`, while `drizzle.config.ts` targets `./data/drizzle-scratch.db`.
- Preserve the `buildSW` service worker source (`src/sw.ts`) and output filename (`service-worker.js`) in `vite.config.ts`, as well as `static/offline.html` and `static/offline.js`.
- Keep `@typescript-eslint/no-explicit-any` set to `'off'` in `eslint.config.js`.
