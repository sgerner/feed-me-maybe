# Agent Guidelines: Feed Me Maybe

## Overview

Self-hosted AI-powered RSS reader built with SvelteKit 3, Svelte 5 (runes), SQLite (`better-sqlite3`), Drizzle ORM schema definitions, Workbox PWA (`@vite-pwa/sveltekit`), an optional Cloudflare Worker proxy (`reddit-proxy/`), and TypeScript/Python evaluation utilities (`scripts/`).

This repository runs two required GitHub Actions jobs in [`.github/workflows/ci.yml`](.github/workflows/ci.yml): `verify` and `docker`. Run the matching `verify` checks locally before opening or updating a pull request. Local Docker verification is optional. The hosted `verify` and `docker` jobs must pass before merging.

## Runtime Isolation Boundaries

TypeScript type checking (`npm run check`, including scoped repository `.d.ts` declaration checks and two-way Cloudflare Worker export parity in `scripts/check-declarations.ts`) and ESLint (`npm run lint`) isolate globals (`no-restricted-globals` with `checkGlobalObject: true` across `globalThis`, `window`, `self`, and `global`), static and dynamic module imports (`no-restricted-imports`, `no-restricted-syntax` on `ImportExpression`, and `@typescript-eslint/no-import-type-side-effects`), and test/config files across five execution environments. Keep imports and global usage within each runtime's boundary:

- **SvelteKit App & Server (`tsconfig.json`)**: Covers `src/**` (excluding `src/sw.ts`) and `static/**/*.js` with `"erasableSyntaxOnly": true`.
  - **Browser modules** (`**/*.svelte`, `**/*.svelte.{ts,js}`, `static/**/*.js`, `src/lib/client/**`, `src/lib/components/**`, `src/lib/stores/**`, `src/lib/feeds.ts`, `src/lib/offline/sync.ts`, `src/lib/offline/index.ts`, `src/lib/utils/{article-card-ui,disclosure-menu,focus,focus-trap,keyboard-shortcuts,quick-jump,reader-tts,sidebar-state}.ts`, `+page.{ts,js}`, `+layout.{ts,js}`) may use DOM globals (`window`, `document`, `localStorage`) and must not reference Node globals (`Buffer`, `process`) or value-import Node built-ins, server packages, server modules, `src/sw.ts`, `reddit-proxy/**`, `src/test-setup.ts`, `src/lib/test-utils/**`, or root `*.config.*` (top-level `import type` is permitted for DTOs).
  - **Server modules** (`src/lib/server/**`, `src/hooks.server.{ts,js}`, `src/env.ts`, `src/app.d.ts`, `+server.{ts,js}`, `+page.server.{ts,js}`, `+layout.server.{ts,js}`) may use Node globals (`Buffer`, `process`) and server packages, and must not reference DOM or worker globals (`window`, `document`, `localStorage`, `indexedDB`, `caches`, `self`) or value-import browser, Svelte, offline runtime, `src/sw.ts`, `reddit-proxy/**`, `src/test-setup.ts`, `src/lib/test-utils/**`, or root `*.config.*` modules (top-level `import type` is permitted for DTOs).
  - **Shared modules** (`src/lib/**` outside `client/`, `server/`, `components/`, `stores/`, `offline/`, `src/lib/feeds.ts`, `src/lib/test-utils/**`, and the browser-scoped `src/lib/utils/*` modules above — including `src/lib/utils/format.ts` and `src/lib/utils/shortcut-targets.ts`) must remain runtime-neutral with no DOM, worker, or Node globals and no cross-runtime, test-harness, or root `*.config.*` imports.
- **Service Worker (`tsconfig.sw.json`)**: Extends `$app/tsconfig/service-worker` with `"types": []` and `"erasableSyntaxOnly": true` for `src/sw.ts` and its worker-safe `src/lib/offline/{db,outbox,state,store,types}.ts` (and `src/lib/offline/online-saves.ts`) dependencies. Keep `window`/`document` listeners in `src/lib/offline/sync.ts`, and do not reference DOM or Node globals or import Node, server, Svelte/`$app/*`, browser-only (`src/lib/offline/{sync,index}.ts`), `reddit-proxy/**`, `src/test-setup.ts`, `src/lib/test-utils/**`, or root `*.config.*` modules in worker-imported code.
- **CLI Scripts, Node Tests & Configs (`tsconfig.scripts.json`)**: Covers `scripts/**`, `reddit-proxy/**/*.ts` (excluding `reddit-proxy/**/*.d.ts`, resolving `./index.js` via `reddit-proxy/index.d.ts`), and root config files (`vite.config.ts`, `vitest.config.ts`, `drizzle.config.ts`, `eslint.config.js`) with `"types": ["node"]` and `"erasableSyntaxOnly": true` so scripts and imported server helpers run directly under `node --experimental-strip-types` (avoid `enum`, `namespace`, and constructor parameter properties). `scripts/**` enforce server import boundaries (including blocking `src/test-setup.ts`, `src/lib/test-utils/**`, and root `*.config.*` value imports), while root `*.config.*` files allow build/test/ORM config imports (still blocking test-harness value imports).
- **Cloudflare Worker (`tsconfig.worker.json`)**: Covers `reddit-proxy/index.js` with `"skipLibCheck": false` (validating `reddit-proxy/index.d.ts` and `{ default: worker, isSafeTargetUrl }` via JSDoc `@satisfies {typeof import('./index.d.ts')}`, alongside two-way export parity in `scripts/check-declarations.ts`), `"lib": ["ES2023", "WebWorker"]`, and `"types": []` (no DOM or Node globals, and no imports from Node, server, browser, Svelte/`$app/*`, offline, service worker, test-harness, or root `*.config.*` modules).
- **Tests (`src/test-setup.ts`, `src/lib/test-utils/**/*.{ts,js}`, `**/*.{test,spec}.{ts,js}` in `src/**`, `reddit-proxy/**`, and `scripts/**`)**: Vitest runs in Node and allows both `globals.node` and `globals.browser` (with `no-restricted-globals`, `no-restricted-imports`, and `no-restricted-syntax` disabled) so the shared setup harnesses, test utilities (including `.svelte.{ts,js}` rune helpers), and test suites can read `process.env`, stub DOM/worker globals, and statically or dynamically import modules under test across runtimes.

## Environment Setup

- **Node.js**: `>=22.19.0` (CI and the Docker image run on Node 26). Install dependencies using the same flags as CI:

```bash
npm ci --ignore-scripts --no-audit --no-fund
```

- **Python `3.12+`**: Used by evaluation scripts, linting, type checks, and unit tests in `scripts/`. Create a local virtual environment so `ruff` and `mypy` are on `PATH`:

```bash
python3 -m venv .venv
. .venv/bin/activate
python -m pip install --require-hashes --only-binary :all: -r requirements-dev.txt
```

`package.json` invokes `ruff` and `mypy` directly rather than `python3 -m ...` so standalone binaries, `.venv/bin`, and CI runners resolve tools consistently on `PATH`.

- **Docker** (including Docker Compose v2 via `docker compose`, and `curl` on the host): Optional for running the container smoke check locally (`npm run test:container`).
- **Test secret**: Set `APP_SECRET` to a random value of at least 32 characters when running tests locally (`vitest.config.ts` isolates `.env` loading to `src/`, so a root `.env` file is not loaded during Vitest runs):

```bash
export APP_SECRET=ci-only-test-key-not-for-production
```

## Development Commands

| Command                  | Description                                                                                                                                        |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npm run dev`            | Start development server with hot reload                                                                                                           |
| `npm run build`          | Build SvelteKit app for production                                                                                                                 |
| `npm run audit:prod`     | Audit externalized and Vite-bundled production packages                                                                                            |
| `npm run build:worker`   | Dry-run bundle the Cloudflare Worker proxy                                                                                                         |
| `npm run preview`        | Preview the production build locally                                                                                                               |
| `npm run check`          | Check repository `.d.ts` declarations, worker export parity, SvelteKit app, Service Worker, CLI scripts, and Cloudflare Worker (fails on warnings) |
| `npm run check:python`   | Run mypy checks for Python scripts                                                                                                                 |
| `npm run check:watch`    | Check repository `.d.ts` declarations, worker export parity, SvelteKit app, Service Worker, CLI scripts, and Cloudflare Worker in watch mode       |
| `npm run lint`           | Run Prettier and runtime-scoped ESLint (fails on warnings)                                                                                         |
| `npm run lint:python`    | Run Ruff format and lint checks for Python scripts                                                                                                 |
| `npm run format`         | Auto-format code with Prettier and Ruff                                                                                                            |
| `npm run format:python`  | Auto-format Python scripts with Ruff                                                                                                               |
| `npm run test`           | Run Vitest (including `reddit-proxy` in `workerd`) and unittest                                                                                    |
| `npm run test:container` | Build (if needed) and smoke-check the Docker container image                                                                                       |
| `npm run test:unit`      | Run JavaScript and TypeScript tests with Vitest                                                                                                    |
| `npm run test:python`    | Run Python unit tests                                                                                                                              |
| `npm run test:watch`     | Run tests in watch mode                                                                                                                            |
| `npm run db:generate`    | Generate Drizzle migration files                                                                                                                   |
| `npm run db:migrate`     | Apply generated migrations to the Drizzle scratch database                                                                                         |

## Local Verification (Matches CI)

Format both JavaScript/TypeScript/Svelte/Markdown and Python code before committing:

```bash
npm run format         # Runs prettier --write . && npm run format:python
npm run format:python  # Runs ruff format scripts
```

Run the same verification sequence as `.github/workflows/ci.yml` (`jobs.verify`) before opening or updating a pull request:

```bash
npm ci --ignore-scripts --no-audit --no-fund

# Check formatting and runtime-scoped ESLint rules (fails on warnings)
npm run lint

# Run Ruff formatter and lint checks (including E501) on scripts/
npm run lint:python

# Run declaration/worker-parity checks, SvelteKit/TypeScript (app, SW, scripts, worker; fails on warnings), and Python static checks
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
```

### Container Smoke Check (`jobs.docker`)

`vite build` sets `$app/env` `building = true`, which skips runtime startup hooks in `src/hooks.server.ts`, `docker-entrypoint.sh`, SQLite initialization in `/app/data`, and externalized `node_modules` resolution. The hosted Docker job runs the build and smoke check on pull requests and must pass before merging. For faster feedback, you can run the smoke check locally when touching `Dockerfile`, `docker-entrypoint.sh`, `package.json` dependencies, authentication, or server startup code:

```bash
bash scripts/smoke-container.sh --manifests-only
docker build -t feed-me-maybe:ci .
npm run test:container
```

`npm run test:container` runs [`scripts/smoke-container.sh`](scripts/smoke-container.sh) (which also accepts `--manifests-only` in `jobs.docker` to pre-validate deployment manifests and emit the resolved `dockerfile` output before building), which:

1. Validates [`captain-definition`](captain-definition) (`schemaVersion` `2` and an existing in-repo `dockerfilePath`), [`Dockerfile`](Dockerfile) base-image pins (requiring every external `FROM` stage to use the same literal `node:<major>.<minor>.<patch>-slim@sha256:<64-hex>` digest without `ARG` interpolation), and [`docker-compose.yml`](docker-compose.yml) (confirming unset or empty `APP_PASSWORD` fails, checking `docker compose --env-file /dev/null config` service, port, environment, and `feed-me-maybe-data` volume settings, and verifying `ORIGIN` defaults to `http://localhost:3000`, tracks custom `PORT`, and honors explicit `ORIGIN` overrides).
2. Verifies the built image keeps `ORIGIN`, `APP_PASSWORD`, and `APP_SECRET` unset while preserving `PROTOCOL_HEADER=x-forwarded-proto`, `HOST_HEADER=x-forwarded-host`, and `PORT_HEADER=x-forwarded-port`, and confirms `docker-entrypoint.sh` unsets empty or whitespace-only `ORIGIN` values before launching Node.
3. Starts two `feed-me-maybe:ci` containers detached as `USER node` (`uid=1000`) on ephemeral `127.0.0.1` ports with runtime `APP_PASSWORD`, a 64-character hex `APP_SECRET`, offline DNS and `models.dev` isolation (`--dns 127.0.0.1` and `--add-host models.dev:127.0.0.1`), and fast healthcheck overrides (`--health-interval=1s`, `--health-start-interval=250ms`, `--health-timeout=3s`, `--health-start-period=5s`, `--health-retries=5`) — one plain-HTTP container using the resolved Compose `ORIGIN` (`http://localhost:3000`) and one reverse-proxy container with `ORIGIN` unset — and polls `docker inspect` until both reach `running:healthy`.
4. Uses direct loopback requests (`curl --noproxy '*'`) to verify:
   - **Plain-HTTP Compose-origin container**: HTTP `200` + non-`Secure` CSRF cookie on `GET /login`, HTTP `200` on `GET /service-worker.js`, HTTP `401` on unauthenticated `GET /api/feeds`, HTML form `POST /login` (`Accept: text/html`) cross-origin HTTP `403` rejection and same-origin HTTP `303` redirect with non-`Secure` `feed-me-maybe-session` and `feed-me-maybe-csrf` cookies, JSON `POST /api/login` (`200` + non-`Secure` session cookie), authenticated `GET /api/feeds` (`200`), `POST /api/settings` CSRF enforcement (`403` without `Origin`, `200` with `Origin`), and `APP_SECRET` encryption/decryption round-tripping via loopback `customBaseUrl` (`http://127.0.0.1:11434/v1`) on `POST /api/ai/config` and `GET /api/ai/config`.
   - **Reverse-proxy `ORIGIN`-unset container**: fail-closed HTTP `403` on plain-HTTP form `POST /login` without `X-Forwarded-Proto`, HTTP `200` / `303` + `Secure` session and CSRF cookies with `X-Forwarded-Proto: https` and `X-Forwarded-Host` (including cross-origin `403`, non-standard `X-Forwarded-Port: 8443` `303`, and port-mismatch `403`), and HTTP `303` + non-`Secure` cookies with `X-Forwarded-Proto: http` and `X-Forwarded-Host`.
5. Stops both containers cleanly with `docker stop -t 5`, inspects `.State.Status`, `.State.ExitCode`, and `.State.OOMKilled` to require `exited:0:false` on each, and removes temporary resources (or dumps health state and `docker logs` to `stderr` and exits `1` on failure).

Tip: If `feed-me-maybe:ci` has not been built yet, `npm run test:container` builds it automatically. After local edits, run `BUILD_IMAGE=1 npm run test:container` (or `docker build -t feed-me-maybe:ci . && npm run test:container`) so you test the latest image.

## Targeted Checks & Notes

- Vitest projects (`vitest.config.ts`):
  - `node` and `dom` run non-timing suites in parallel (`sequence.groupOrder: 0`).
  - `node-serial` runs wall-clock timing suites serially (`fileParallelism: false`, `sequence.groupOrder: 1`) after `node` and `dom` finish so CPU contention does not skew latency or scaling-ratio gates.
  - Name test files that call `performance.now()` as `*.timing.{test,spec}.{js,ts}` (matched automatically by `SERIAL_TIMING_TESTS`), or register non-DOM suite paths in `SERIAL_TIMING_TESTS` in `vitest.config.ts`.
  - `src/**/*.dom.{test,spec}.{js,ts}` and `*.timing.dom.{test,spec}.{js,ts}` suites always run in `dom` for client compilation of Svelte and cannot call `performance.now()`.
- Run a single Vitest file:
  ```bash
  APP_SECRET=ci-only-test-key-not-for-production npx vitest run reddit-proxy/index.test.ts
  ```
- Format modified files with Prettier and Ruff:
  ```bash
  npm run format
  ```
- Clean untracked local build or migration scratch directories (`./dist`, `./.wrangler`, `reddit-proxy/dist`, `reddit-proxy/.wrangler`, `./data`, `./drizzle`) before committing.

## Production Build & Dependency Auditing

- **Why framework packages stay in `devDependencies`**: Following SvelteKit's `@sveltejs/adapter-node` conventions, Vite bundles SvelteKit, Svelte, service worker (`@vite-pwa/workbox-swkit`), and stylesheet (`tailwindcss`, `@skeletonlabs/skeleton`) packages into `build/`, while externalizing runtime `dependencies` (`@mozilla/readability`, `better-sqlite3`, `linkedom`, `marked`, `rss-parser`, `undici`). Keeping bundled framework packages and CLI-only packages in `devDependencies` allows `npm ci --omit=dev` in `Dockerfile`'s `prod-deps` stage to keep the runtime `node_modules` directory small. Do not move bundled framework packages into `dependencies`.
- **Dependabot `npm` group boundaries (`.github/dependabot.yml`)**: Minor and patch updates are partitioned into disjoint `npm-production` (`dependencies`), `npm-framework` (Vite-bundled framework and build `devDependencies`: `@skeletonlabs/skeleton`, `@sveltejs/*`, `@tailwindcss/*`, `@vite-pwa/*`, `svelte`, `tailwindcss*`, `vite`), and `npm-development` (remaining `devDependencies` via `exclude-patterns`), while leaving `prettier`, `prettier-plugin-svelte`, `eslint-plugin-svelte`, and `svelte-check` ungrouped so formatter or static-check breakages stay isolated and ignorable. Peer-coupled `devDependencies` major upgrades are grouped under `sveltekit-major`, `eslint-major`, `tailwind-major`, and `drizzle-major`. Keep group rules in sync with `package.json` and verified by `scripts/dependabot-config.test.ts`.
- **Automatic bundle manifest**: Running `npm run build` writes `.svelte-kit/bundled-packages.json` with every `node_modules` package bundled into the server, client, service worker (`src/sw.ts`), and CSS (`src/app.css`) outputs without modifying `build/` or emitting public `.map` files.
- **Production vulnerability audit (`npm run audit:prod`)**: Always run `npm run build` before `npm run audit:prod`. `scripts/audit-prod.ts` reads `.svelte-kit/bundled-packages.json`, verifies every recorded package resolves in `package-lock.json`, combines those bundled packages with all non-development `package-lock.json` entries, transitively expands pre-inlined (`inlinedDependencies`) and bundled (`bundleDependencies`/`bundledDependencies`, `inBundle`) sub-dependencies of shipped packages, and runs `npm audit --package-lock-only --omit=dev --audit-level=moderate` over the combined shipped set. It fails immediately if `.svelte-kit/bundled-packages.json` is missing or contains unresolved packages, fails on `moderate`, `high`, or `critical` advisories in any shipped or bundled package, and ignores advisories that affect only unbundled CLI tools (such as linters, test runners, `wrangler`, or `drizzle-kit`).

## Guardrails & Conventions

- **CI workflow & branch protection**: Preserve the `verify` and `docker` job names and `permissions: contents: read` in `.github/workflows/ci.yml` for branch protection.
- **Python formatting and line length (`scripts/`)**: `pyproject.toml` enforces `line-length = 100` with Ruff formatter checks and rule `E501`. `ruff format` wraps Python expressions automatically, but long comments, docstrings, and SQL or provenance strings must be wrapped manually. Use parenthesized string concatenation when wrapping SQL clauses or provenance strings so whitespace and serialized cohort outputs stay identical.
- **Ignored local directories**: `.wrangler/`, `dist/`, `.venv/`, `data/`, and `drizzle/` are untracked in `.gitignore` and globally ignored in `eslint.config.js` via `**/.wrangler/` and `**/dist/` (alongside `build/`, `.svelte-kit/`, and `.opencode/`). Do not commit files from these directories.
- **Database migrations**: Do not use Drizzle CLI commands against the runtime SQLite database; runtime schema migrations live in `src/lib/server/db/migrate.ts` (executed at server startup), while `drizzle.config.ts` outputs generated files to `./drizzle` and targets `./data/drizzle-scratch.db`.
- **Service Worker & offline fallback**: Preserve the `buildSW` service worker source (`src/sw.ts`) and output filename (`service-worker.js`) in `vite.config.ts`, as well as `static/offline.html` and `static/offline.js`.
- **ESLint rules**: Keep `@typescript-eslint/no-explicit-any` set to `'off'` in `eslint.config.js`, and keep type-aware `@typescript-eslint/no-floating-promises` and `@typescript-eslint/no-misused-promises` set to `'error'` across all four `tsconfig` projects (`tsconfig.json`, `tsconfig.sw.json`, `tsconfig.scripts.json`, and `tsconfig.worker.json`).
- **Container secrets**: Never bake `APP_PASSWORD` or `APP_SECRET` into `Dockerfile` layers; pass secrets via runtime environment variables.
- **No pre-commit hooks**: Do not add local Git hook tooling; formatting, linting, type checks, and tests are enforced via `npm` scripts and `.github/workflows/ci.yml`.
