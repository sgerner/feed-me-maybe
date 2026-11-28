# Agent Guide

This guide documents local setup and verification commands matching `.github/workflows/ci.yml` and `README.md`.

## Prerequisites

- **Node.js** `>=22.12.0` (CI and the Docker image run on Node 26)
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

| Command                | Description                                                |
| ---------------------- | ---------------------------------------------------------- |
| `npm run dev`          | Start development server with hot reload                   |
| `npm run build`        | Build for production                                       |
| `npm run preview`      | Preview the production build locally                       |
| `npm run check`        | Run TypeScript and Svelte type checking                    |
| `npm run check:python` | Run mypy checks for Python scripts                         |
| `npm run check:watch`  | TypeScript type checking in watch mode                     |
| `npm run lint`         | Run Prettier and ESLint                                    |
| `npm run lint:python`  | Run Ruff checks for Python scripts                         |
| `npm run format`       | Auto-format code with Prettier                             |
| `npm run test`         | Run Vitest and Python unit tests                           |
| `npm run test:unit`    | Run JavaScript and TypeScript tests with Vitest            |
| `npm run test:python`  | Run Python unit tests                                      |
| `npm run test:watch`   | Run tests in watch mode                                    |
| `npm run db:generate`  | Generate Drizzle migration files                           |
| `npm run db:migrate`   | Apply generated migrations to the Drizzle scratch database |

## Local CI Verification

Run the full verification pipeline matching `jobs.verify` and `jobs.docker` in `.github/workflows/ci.yml`:

```bash
export APP_SECRET=ci-only-test-key-not-for-production

npm ci --ignore-scripts --no-audit --no-fund
npm audit --omit=dev --audit-level=moderate
npm run lint
npm run lint:python
npm run check
npm run check:python
npm run db:generate && npm run db:migrate
npm test
npm run build
docker build .
```

## Notes

- `APP_SECRET` must be at least 32 characters when running crypto, webhook, and ingester unit tests (`ci-only-test-key-not-for-production` matches CI).
- The running app applies ordered SQLite migrations from `src/lib/server/db/migrate.ts`. `npm run db:generate` and `npm run db:migrate` write scratch artifacts to `./drizzle` and `./data/drizzle-scratch.db`; remove untracked `./drizzle` and `./data` artifacts (`rm -rf ./drizzle ./data`) before committing unless intentionally committing generated files.
