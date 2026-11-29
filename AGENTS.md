# Agent Instructions

## Overview

Feed Me Maybe is a single-process, self-hosted RSS reader built with SvelteKit 3 (Svelte 5 runes), SQLite (`better-sqlite3`), Drizzle ORM schema definitions, an optional Cloudflare Worker proxy (`reddit-proxy/`), and TypeScript/Python evaluation utilities (`scripts/`).

## Environment Setup

- **Node.js**: `>=22.19.0` (CI and Docker use Node 26). Install dependencies with `npm ci` (or `npm install`).
- **Python 3.12**: Used by evaluation scripts and unit tests in `scripts/`. Create a local virtual environment so `ruff` and `mypy` are on `PATH`:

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

## Local Verification

Format both JavaScript/TypeScript/Svelte/Markdown and Python code before committing:

```bash
npm run format         # Runs prettier --write . && npm run format:python
npm run format:python  # Runs ruff format scripts
```

Run the standard repository checks matching `.github/workflows/ci.yml` (`verify` job) before pushing changes:

```bash
# Check formatting and ESLint rules
npm run lint

# Run Ruff formatter and lint checks (including E501) on scripts/
npm run lint:python

# Run SvelteKit/TypeScript and Python static checks
npm run check
npm run check:python

# Generate Drizzle migrations and apply them to the scratch SQLite database
npm run db:generate && npm run db:migrate

# Run Vitest (including reddit-proxy in workerd) and Python unit tests
APP_SECRET=ci-only-test-key-not-for-production npm test

# Build the SvelteKit application and dry-run bundle the Cloudflare Worker
npm run build
npm run build:worker
```

## Targeted Checks

- Run a single Vitest file:
  ```bash
  APP_SECRET=ci-only-test-key-not-for-production npx vitest run reddit-proxy/index.test.ts
  ```
- Format modified files with Prettier and Ruff:
  ```bash
  npm run format
  ```
- Clean untracked local build or migration scratch directories (`./dist`, `./.wrangler`, `./data`, `./drizzle`) before committing.

## Guardrails & Conventions

- **Python formatting and line length (`scripts/`)**: `pyproject.toml` enforces `line-length = 100` with Ruff formatter checks and rule `E501`. `ruff format` wraps Python expressions automatically, but long comments, docstrings, and SQL or provenance strings must be wrapped manually. Use parenthesized string concatenation when wrapping SQL clauses or provenance strings so whitespace and serialized cohort outputs stay identical.
- **Ignored local directories**: `.wrangler/`, `.venv/`, `data/`, and `drizzle/` are untracked in `.gitignore` and globally ignored in `eslint.config.js` (alongside `build/`, `.svelte-kit/`, `dist/`, and `.opencode/`). Do not commit files from these directories.
- **Database migrations**: Runtime SQLite migrations live in `src/lib/server/db/migrate.ts`. `drizzle.config.ts` outputs generated files to `./drizzle` and targets `./data/drizzle-scratch.db`—never point Drizzle CLI commands at a live `DATABASE_URL`.
- **No pre-commit hooks**: Do not add local Git hook tooling; formatting, linting, type checks, and tests are enforced via `npm` scripts and `.github/workflows/ci.yml`.
