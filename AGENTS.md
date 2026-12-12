# Agent Guidelines: Feed Me Maybe

## Overview

Self-hosted AI-powered RSS reader built with SvelteKit 3, Svelte 5 (runes), SQLite (`better-sqlite3`), Drizzle ORM schema definitions, Workbox PWA (`@vite-pwa/sveltekit`), an optional Cloudflare Worker proxy (`reddit-proxy/`), and TypeScript/Python evaluation utilities (`scripts/`).

This repository runs two required GitHub Actions jobs in [`.github/workflows/ci.yml`](.github/workflows/ci.yml): `verify` and `docker`. Run the matching checks locally before opening or updating a pull request.

## Runtime isolation

Keep browser, server, shared, service worker, scripts, and Cloudflare Worker code within their respective runtime boundaries. Shared code must be runtime-neutral. `npm run check` and `npm run lint` enforce these boundaries; consult [runtime boundaries and verification](docs/agent-verification.md) when working across them.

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

- **Docker** (including Docker Compose v2 via `docker compose`, and `curl` on the host): Required for `jobs.docker` container smoke verification (`npm run test:container`).
- **Test secret**: Set `APP_SECRET` to a random value of at least 32 characters when running tests locally (`vitest.config.ts` isolates `.env` loading to `src/`, so a root `.env` file is not loaded during Vitest runs):

```bash
export APP_SECRET=ci-only-test-key-not-for-production
```

## Verification

Run the checks in [runtime boundaries and verification](docs/agent-verification.md), matching `.github/workflows/ci.yml`, before opening or updating a PR. Use targeted tests while iterating. Run the container smoke check for Docker, dependency, authentication, or server-startup changes.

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

## Production dependencies

Keep bundled framework packages in `devDependencies`; production dependencies are externalized. Run `npm run build` before `npm run audit:prod`. Keep Dependabot grouping aligned with `package.json` and `scripts/dependabot-config.test.ts`.

## Guardrails & Conventions

- **CI workflow & branch protection**: Preserve the `verify` and `docker` job names and `permissions: contents: read` in `.github/workflows/ci.yml` for branch protection.
- **Python formatting and line length (`scripts/`)**: `pyproject.toml` enforces `line-length = 100` with Ruff formatter checks and rule `E501`. `ruff format` wraps Python expressions automatically, but long comments, docstrings, and SQL or provenance strings must be wrapped manually. Use parenthesized string concatenation when wrapping SQL clauses or provenance strings so whitespace and serialized cohort outputs stay identical.
- **Ignored local directories**: `.wrangler/`, `dist/`, `.venv/`, `data/`, and `drizzle/` are untracked in `.gitignore` and globally ignored in `eslint.config.js` via `**/.wrangler/` and `**/dist/` (alongside `build/`, `.svelte-kit/`, and `.opencode/`). Do not commit files from these directories.
- **Database migrations**: Do not use Drizzle CLI commands against the runtime SQLite database; runtime schema migrations live in `src/lib/server/db/migrate.ts` (executed at server startup), while `drizzle.config.ts` outputs generated files to `./drizzle` and targets `./data/drizzle-scratch.db`.
- **Service Worker & offline fallback**: Preserve the `buildSW` service worker source (`src/sw.ts`) and output filename (`service-worker.js`) in `vite.config.ts`, as well as `static/offline.html` and `static/offline.js`.
- **ESLint rules**: Keep `@typescript-eslint/no-explicit-any` set to `'off'` in `eslint.config.js`, and keep type-aware `@typescript-eslint/no-floating-promises` and `@typescript-eslint/no-misused-promises` set to `'error'` across all four `tsconfig` projects (`tsconfig.json`, `tsconfig.sw.json`, `tsconfig.scripts.json`, and `tsconfig.worker.json`).
- **Container secrets**: Never bake `APP_PASSWORD` or `APP_SECRET` into `Dockerfile` layers; pass secrets via runtime environment variables.
- **No pre-commit hooks**: Do not add local Git hook tooling; formatting, linting, type checks, and tests are enforced via `npm` scripts and `.github/workflows/ci.yml`.
