# Agent Guidelines: Feed Me Maybe

## Overview

Self-hosted AI-powered RSS reader built with SvelteKit 3, Svelte 5 (runes), SQLite (`better-sqlite3`), Drizzle ORM schema definitions, Workbox PWA (`@vite-pwa/sveltekit`), an optional Cloudflare Worker proxy (`reddit-proxy/`), and TypeScript/Python evaluation utilities (`scripts/`).

## Runtime Isolation Boundaries

TypeScript type checking (`npm run check`) and ESLint (`npm run lint`) isolate globals across five execution environments. Keep imports and global usage within each runtime's boundary:

- **SvelteKit App & Server (`tsconfig.json`)**: Covers `src/**` (excluding `src/sw.ts`), `static/**/*.js`, `reddit-proxy/**/*.ts`, and root config files with `"erasableSyntaxOnly": true`.
  - **Browser modules** (`**/*.svelte`, `static/**/*.js`, `src/lib/client/**`, `src/lib/components/**`, `src/lib/stores/**`, `src/lib/offline/sync.ts`, `src/lib/offline/index.ts`, `src/lib/utils/{disclosure-menu,focus,focus-trap,keyboard-shortcuts}.ts`, `+page.ts`, `+layout.ts`) may use DOM globals (`window`, `document`, `localStorage`) and must not reference Node globals (`Buffer`, `process`).
  - **Server modules** (`src/lib/server/**`, `src/hooks.server.ts`, `src/env.ts`, `+server.ts`, `+page.server.ts`, `+layout.server.ts`) may use Node globals (`Buffer`, `process`) and must not reference DOM or worker globals (`window`, `document`, `localStorage`, `indexedDB`, `caches`, `self`).
  - **Shared modules** (`src/lib/**` outside `client/`, `server/`, `components/`, `stores/`, and `offline/`) must remain runtime-neutral.
- **Service Worker (`tsconfig.sw.json`)**: Extends `$app/tsconfig/service-worker` with `"types": []` and `"erasableSyntaxOnly": true` for `src/sw.ts` and its worker-safe `src/lib/offline/{db,outbox,state,store,types}.ts` dependencies. Keep `window`/`document` listeners in `src/lib/offline/sync.ts`, and do not reference DOM or Node globals in worker-imported modules.
- **CLI Evaluation Scripts (`tsconfig.scripts.json`)**: Covers `scripts/**` with `"types": ["node"]` and `"erasableSyntaxOnly": true` so scripts and imported server helpers run directly under `node --experimental-strip-types` (avoid `enum`, `namespace`, and constructor parameter properties).
- **Cloudflare Worker (`tsconfig.worker.json`)**: Covers `reddit-proxy/index.js` with `"lib": ["ES2023", "WebWorker"]` and `"types": []` (no DOM or Node globals).
- **Tests (`**/*.test.ts`)**: Vitest runs in Node and allows both `globals.node` and `globals.browser` so tests can read `process.env` and stub DOM/worker globals.

## Environment Setup

- **Node.js**: `>=22.19.0` (CI and the Docker image run on Node 26). Install dependencies using the same flags as CI:

```bash
npm ci --ignore-scripts --no-audit --no-fund
```

- **Python `3.12+`**: Used by evaluation scripts, linting, type checks, and unit tests in `scripts/`. Create a local virtual environment so `ruff` and `mypy` are on `PATH`:

```bash
python3 -m venv .venv
. .venv/bin/activate
python -m pip install -r requirements-dev.txt
```

`package.json` invokes `ruff` and `mypy` directly rather than `python3 -m ...` so standalone binaries, `.venv/bin`, and CI runners resolve tools consistently on `PATH`.

- **Test secret**: Set `APP_SECRET` to a random value of at least 32 characters when running tests locally (`vitest.config.ts` isolates `.env` loading to `src/`, so a root `.env` file is not loaded during Vitest runs):

```bash
export APP_SECRET=ci-only-test-key-not-for-production
```

- **Docker**: Required when verifying the production container build (`docker build .`).

## Development Commands

| Command                 | Description                                                                                      |
| ----------------------- | ------------------------------------------------------------------------------------------------ |
| `npm run dev`           | Start development server with hot reload                                                         |
| `npm run build`         | Build SvelteKit app for production                                                               |
| `npm run audit:prod`    | Audit externalized and Vite-bundled production packages                                          |
| `npm run build:worker`  | Dry-run bundle the Cloudflare Worker proxy                                                       |
| `npm run preview`       | Preview the production build locally                                                             |
| `npm run check`         | Type-check SvelteKit app, Service Worker, CLI scripts, and Cloudflare Worker (fails on warnings) |
| `npm run check:python`  | Run mypy checks for Python scripts                                                               |
| `npm run check:watch`   | SvelteKit type checking in watch mode                                                            |
| `npm run lint`          | Run Prettier and runtime-scoped ESLint (fails on warnings)                                       |
| `npm run lint:python`   | Run Ruff format and lint checks for Python scripts                                               |
| `npm run format`        | Auto-format code with Prettier and Ruff                                                          |
| `npm run format:python` | Auto-format Python scripts with Ruff                                                             |
| `npm run test`          | Run Vitest (including `reddit-proxy` in `workerd`) and unittest                                  |
| `npm run test:unit`     | Run JavaScript and TypeScript tests with Vitest                                                  |
| `npm run test:python`   | Run Python unit tests                                                                            |
| `npm run test:watch`    | Run tests in watch mode                                                                          |
| `npm run db:generate`   | Generate Drizzle migration files                                                                 |
| `npm run db:migrate`    | Apply generated migrations to the Drizzle scratch database                                       |

## Local Verification (Matches CI)

Format both JavaScript/TypeScript/Svelte/Markdown and Python code before committing:

```bash
npm run format         # Runs prettier --write . && npm run format:python
npm run format:python  # Runs ruff format scripts
```

Run the same verification sequence as `.github/workflows/ci.yml` (`jobs.verify` and `jobs.docker`) before opening or updating a pull request:

```bash
npm ci --ignore-scripts --no-audit --no-fund

# Check formatting and runtime-scoped ESLint rules (fails on warnings)
npm run lint

# Run Ruff formatter and lint checks (including E501) on scripts/
npm run lint:python

# Run SvelteKit/TypeScript (app, SW, scripts, worker; fails on warnings) and Python static checks
npm run check
npm run check:python

# Verify Drizzle scratch schema and migrations
npm run db:generate && npm run db:migrate

# Run Vitest (including reddit-proxy in workerd) and Python unit tests
APP_SECRET=ci-only-test-key-not-for-production npm test

# Build the SvelteKit application, audit shipped/bundled production packages, dry-run bundle the Cloudflare Worker, and build the Docker image
APP_SECRET=ci-only-test-key-not-for-production npm run build
npm run audit:prod
npm run build:worker
docker build .
```

## Targeted Checks & Notes

- Run a single Vitest file:
  ```bash
  APP_SECRET=ci-only-test-key-not-for-production npx vitest run reddit-proxy/index.test.ts
  ```
- Format modified files with Prettier and Ruff:
  ```bash
  npm run format
  ```
- Clean untracked local build or migration scratch directories (`./dist`, `./.wrangler`, `./data`, `./drizzle`) before committing.

## Production Build & Dependency Auditing

- **Why framework packages stay in `devDependencies`**: Following SvelteKit's `@sveltejs/adapter-node` conventions, Vite bundles SvelteKit, Svelte, service worker (`@vite-pwa/workbox-swkit`), and stylesheet (`tailwindcss`, `@skeletonlabs/skeleton`) packages into `build/`, while externalizing runtime `dependencies` (`@mozilla/readability`, `better-sqlite3`, `linkedom`, `marked`, `rss-parser`, `undici`). Keeping bundled framework packages and CLI-only packages in `devDependencies` allows `npm ci --omit=dev` in `Dockerfile`'s `prod-deps` stage to keep the runtime `node_modules` directory small. Do not move bundled framework packages into `dependencies`.
- **Automatic bundle manifest**: Running `npm run build` writes `.svelte-kit/bundled-packages.json` with every `node_modules` package bundled into the server, client, service worker (`src/sw.ts`), and CSS (`src/app.css`) outputs without modifying `build/` or emitting public `.map` files.
- **Production vulnerability audit (`npm run audit:prod`)**: Always run `npm run build` before `npm run audit:prod`. `scripts/audit-prod.ts` reads `.svelte-kit/bundled-packages.json`, verifies every recorded package resolves in `package-lock.json`, combines those bundled packages with all non-development `package-lock.json` entries, and runs `npm audit --package-lock-only --omit=dev --audit-level=moderate` over the combined shipped set. It fails immediately if `.svelte-kit/bundled-packages.json` is missing or contains unresolved packages, fails on `moderate`, `high`, or `critical` advisories in any shipped or bundled package, and ignores advisories that affect only unbundled CLI tools (such as linters, test runners, `wrangler`, or `drizzle-kit`).

## Guardrails & Conventions

- **Python formatting and line length (`scripts/`)**: `pyproject.toml` enforces `line-length = 100` with Ruff formatter checks and rule `E501`. `ruff format` wraps Python expressions automatically, but long comments, docstrings, and SQL or provenance strings must be wrapped manually. Use parenthesized string concatenation when wrapping SQL clauses or provenance strings so whitespace and serialized cohort outputs stay identical.
- **Ignored local directories**: `.wrangler/`, `.venv/`, `data/`, and `drizzle/` are untracked in `.gitignore` and globally ignored in `eslint.config.js` (alongside `build/`, `.svelte-kit/`, `dist/`, and `.opencode/`). Do not commit files from these directories.
- **Database migrations**: Do not use Drizzle CLI commands against the runtime SQLite database; runtime schema migrations live in `src/lib/server/db/migrate.ts`, while `drizzle.config.ts` outputs generated files to `./drizzle` and targets `./data/drizzle-scratch.db`.
- **Service Worker & offline fallback**: Preserve the `buildSW` service worker source (`src/sw.ts`) and output filename (`service-worker.js`) in `vite.config.ts`, as well as `static/offline.html` and `static/offline.js`.
- **ESLint rules**: Keep `@typescript-eslint/no-explicit-any` set to `'off'` in `eslint.config.js`.
- **No pre-commit hooks**: Do not add local Git hook tooling; formatting, linting, type checks, and tests are enforced via `npm` scripts and `.github/workflows/ci.yml`.
