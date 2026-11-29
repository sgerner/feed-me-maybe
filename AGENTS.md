# Agent Guidelines: Feed Me Maybe

## Overview

Self-hosted AI-powered RSS reader built with SvelteKit 3, Svelte 5 (runes), SQLite (`better-sqlite3`), Workbox PWA (`@vite-pwa/sveltekit`), and an optional Cloudflare Worker proxy (`reddit-proxy/`).

## Prerequisites

- **Node.js** `>=22.19.0` (CI and the Docker image run Node 26)
- **npm**
- **Python 3.12+** with development check tools installed:
  ```bash
  python3 -m venv .venv
  . .venv/bin/activate
  python -m pip install -r requirements-dev.txt
  ```
- **Docker** (for container build verification)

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

Run the same verification sequence as `.github/workflows/ci.yml` before opening or updating a pull request:

```bash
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

# Build the SvelteKit application, audit shipped/bundled production packages, and dry-run bundle the Cloudflare Worker
APP_SECRET=ci-only-test-key-not-for-production npm run build
npm run audit:prod
npm run build:worker
docker build .
```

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

## Production Build & Dependency Auditing

- **Why framework packages stay in `devDependencies`**: Following SvelteKit's `@sveltejs/adapter-node` conventions, Vite bundles SvelteKit, Svelte, service worker (`@vite-pwa/workbox-swkit`), and stylesheet (`tailwindcss`, `@skeletonlabs/skeleton`) packages into `build/`, while externalizing runtime `dependencies` (`@mozilla/readability`, `better-sqlite3`, `linkedom`, `marked`, `rss-parser`, `undici`). Keeping bundled framework packages and CLI-only packages in `devDependencies` allows `npm prune --omit=dev` in `Dockerfile` to keep the runtime `node_modules` directory small. Do not move bundled framework packages into `dependencies`.
- **Automatic bundle manifest**: Running `npm run build` writes `.svelte-kit/bundled-packages.json` with every `node_modules` package bundled into the server, client, service worker (`src/sw.ts`), and CSS (`src/app.css`) outputs without modifying `build/` or emitting public `.map` files.
- **Production vulnerability audit (`npm run audit:prod`)**: Always run `npm run build` before `npm run audit:prod`. `scripts/audit-prod.ts` reads `.svelte-kit/bundled-packages.json`, verifies every recorded package resolves in `package-lock.json`, combines those bundled packages with all non-development `package-lock.json` entries, and runs `npm audit --package-lock-only --omit=dev --audit-level=moderate` over the combined shipped set. It fails immediately if `.svelte-kit/bundled-packages.json` is missing or contains unresolved packages, fails on `moderate`, `high`, or `critical` advisories in any shipped or bundled package, and ignores advisories that affect only unbundled CLI tools (such as linters, test runners, `wrangler`, or `drizzle-kit`).

## Guardrails

- Do not use Drizzle CLI commands against the runtime SQLite database; runtime schema migrations live in `src/lib/server/db/migrate.ts`, while `drizzle.config.ts` targets `./data/drizzle-scratch.db`.
- Preserve the `buildSW` service worker source (`src/sw.ts`) and output filename (`service-worker.js`) in `vite.config.ts`, as well as `static/offline.html` and `static/offline.js`.
- Keep `@typescript-eslint/no-explicit-any` set to `'off'` in `eslint.config.js`.
