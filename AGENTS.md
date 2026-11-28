# Agent Guidelines (`AGENTS.md`)

## Overview

Feed Me Maybe is a single-process, self-hosted RSS reader built with SvelteKit 3 (Svelte 5 runes), SQLite (`better-sqlite3`), Drizzle ORM schema definitions, an optional Cloudflare Worker proxy (`reddit-proxy/`), and TypeScript/Python evaluation utilities (`scripts/`).

## Environment Setup

- **Node.js**: `>=22.12.0` (CI and Docker use Node 26). Install dependencies with `npm ci` (or `npm install`).
- **Python 3.12**: Used by evaluation scripts and unit tests in `scripts/`. Create a local virtual environment so `ruff` and `mypy` are on `PATH`:

```bash
python3 -m venv .venv
. .venv/bin/activate
python -m pip install -r requirements-dev.txt
```

`package.json` invokes `ruff` and `mypy` directly rather than `python3 -m ...` so standalone binaries, `.venv/bin`, and CI runners resolve tools consistently on `PATH`.

## Formatting & Local CI Parity

Format both JavaScript/TypeScript/Svelte/Markdown and Python code before committing:

```bash
npm run format         # Runs prettier --write . && npm run format:python
npm run format:python  # Runs ruff format scripts
```

Run the same verification steps executed by `.github/workflows/ci.yml` (`verify` job):

```bash
npm run lint                                # prettier --check . && eslint .
npm run lint:python                         # ruff format --check scripts && ruff check scripts
npm run check                               # svelte-kit sync && svelte-check --tsconfig ./tsconfig.json
npm run check:python                        # mypy (checks scripts/)
npm run db:generate && npm run db:migrate   # Drizzle schema generation + scratch SQLite migration
npm test                                    # Vitest (test:unit) + Python unittest (test:python)
npm run build                               # Production Vite/SvelteKit build
```

## Guardrails & Conventions

- **Python formatting and line length (`scripts/`)**: `pyproject.toml` enforces `line-length = 100` with Ruff formatter checks and rule `E501`. `ruff format` wraps Python expressions automatically, but long comments, docstrings, and SQL or provenance strings must be wrapped manually. Use parenthesized string concatenation when wrapping SQL clauses or provenance strings so whitespace and serialized cohort outputs stay identical.
- **Ignored local directories**: `.venv/`, `data/`, and `drizzle/` are untracked in `.gitignore` and globally ignored in `eslint.config.js` (alongside `build/`, `.svelte-kit/`, `dist/`, and `.opencode/`). Do not commit files from these directories.
- **Database migrations**: Runtime SQLite migrations live in `src/lib/server/db/migrate.ts`. `drizzle.config.ts` outputs generated files to `./drizzle` and targets `./data/drizzle-scratch.db`—never point Drizzle CLI commands at a live `DATABASE_URL`.
- **No pre-commit hooks**: Do not add local Git hook tooling; formatting, linting, type checks, and tests are enforced via `npm` scripts and `.github/workflows/ci.yml`.
