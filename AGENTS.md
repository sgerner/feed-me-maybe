# Agent Guide

This guide documents local setup, targeted checks, and CI-parity verification commands matching `.github/workflows/ci.yml` and `README.md`.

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

| Command                | Description                                                     |
| ---------------------- | --------------------------------------------------------------- |
| `npm run dev`          | Start development server with hot reload                        |
| `npm run build`        | Build SvelteKit application for production                      |
| `npm run build:worker` | Dry-run bundle the Cloudflare Worker (`reddit-proxy`)           |
| `npm run preview`      | Preview the production build locally                            |
| `npm run check`        | Run TypeScript and Svelte type checking                         |
| `npm run check:python` | Run mypy checks for Python scripts                              |
| `npm run check:watch`  | TypeScript type checking in watch mode                          |
| `npm run lint`         | Run Prettier and ESLint                                         |
| `npm run lint:python`  | Run Ruff checks for Python scripts                              |
| `npm run format`       | Auto-format code with Prettier                                  |
| `npm run test`         | Run Vitest (including `reddit-proxy` in `workerd`) and unittest |
| `npm run test:unit`    | Run JavaScript and TypeScript tests with Vitest                 |
| `npm run test:python`  | Run Python unit tests                                           |
| `npm run test:watch`   | Run tests in watch mode                                         |
| `npm run db:generate`  | Generate Drizzle migration files                                |
| `npm run db:migrate`   | Apply generated migrations to the Drizzle scratch database      |

## Local Verification

Set `APP_SECRET` to a value of at least 32 characters when running crypto, webhook, and ingester tests locally (`vitest.config.ts` isolates `.env` loading to `src/`, so a root `.env` file is not loaded during Vitest runs):

```bash
export APP_SECRET=ci-only-test-key-not-for-production
```

Run the full verification pipeline matching `jobs.verify` and `jobs.docker` in `.github/workflows/ci.yml`:

```bash
npm ci --ignore-scripts --no-audit --no-fund
npm audit --omit=dev --audit-level=moderate
npm run lint
npm run lint:python
npm run check
npm run check:python
npm run db:generate && npm run db:migrate
APP_SECRET=ci-only-test-key-not-for-production npm test
npm run build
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
- The running app applies ordered SQLite migrations from `src/lib/server/db/migrate.ts`. Local Drizzle and Wrangler checks write scratch artifacts to `./drizzle`, `./data/drizzle-scratch.db`, `./dist`, and `./.wrangler`; clean untracked scratch directories (`rm -rf ./dist ./.wrangler ./data ./drizzle`) before committing unless intentionally committing generated files.
