# Contributor and Coding Agent Guide (`AGENTS.md`)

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

## Local CI Parity: `jobs.verify`

Set `APP_SECRET` to a random value of at least 32 characters when running tests locally (`vitest.config.ts` isolates `.env` loading to `src/`, so a root `.env` file is not loaded during Vitest runs):

```bash
export APP_SECRET=ci-only-test-key-not-for-production
```

Run every static check, database parity check, unit test suite, production build, and Cloudflare Worker dry-run bundle in the same order as `jobs.verify`:

```bash
npm audit --omit=dev --audit-level=moderate
npm run lint
npm run lint:python
npm run check
npm run check:python
npm run db:generate && npm run db:migrate
APP_SECRET=ci-only-test-key-not-for-production npm test
npm run build
npm run build:worker
```

### Command Reference (`jobs.verify`)

- `npm run lint` — Prettier formatting check (`prettier --check .`) and ESLint (`eslint .`). Use `npm run format` to auto-format Markdown, YAML, JSON, Svelte, and TypeScript files.
- `npm run lint:python` — Ruff lint checks on `scripts/`.
- `npm run check` — `svelte-kit sync` and `svelte-check` TypeScript/Svelte type checking.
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

## Repository Guardrails

- Preserve the `verify` and `docker` job names and `permissions: contents: read` in `.github/workflows/ci.yml` for branch protection.
- Runtime SQLite schema migrations live in `src/lib/server/db/migrate.ts` (executed at server startup). Do not use Drizzle CLI commands to mutate the production/runtime database.
- Never bake `APP_PASSWORD` or `APP_SECRET` into `Dockerfile` layers; pass secrets via runtime environment variables.
