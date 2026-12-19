# Feed Me Maybe

Keep SvelteKit browser, server, service worker, scripts and Cloudflare Worker code isolated. Shared modules must be runtime-neutral. Read [runtime boundaries and verification](docs/agent-verification.md) for cross-runtime changes and run its full CI sequence before opening or updating a PR.

## Setup and checks

Use Node >=22.19 (CI and Docker use 26) and Python 3.12+. Keep Ruff and mypy on PATH.

```bash
npm ci --ignore-scripts --no-audit --no-fund
python3 -m venv .venv
. .venv/bin/activate
python -m pip install --require-hashes --only-binary :all: -r requirements-dev.txt
```

- Export a random test-only `APP_SECRET` of at least 32 characters. Vitest ignores root `.env`. Never bake it or `APP_PASSWORD` into images. Supply both at runtime.
- Iterate with `npx vitest run <file>`. Put `performance.now()` tests in `*.timing.{test,spec}.{js,ts}` or register non-DOM paths in `SERIAL_TIMING_TESTS` for serial execution after parallel suites. DOM suites (including timing DOM) cannot use it.
- Run `npm run format` before committing. Wrap Python comments, docstrings and SQL manually at 100 characters. Preserve whitespace and serialized output with parenthesized string concatenation.
- Build before `npm run audit:prod`. Run `npm run test:container` for Docker, dependency, auth or server startup changes with Docker Compose v2 and host curl.
- Remove your scratch artifacts before committing. Never commit `.wrangler/`, `dist/`, `.venv/`, `data/` or `drizzle/`.

## Guardrails

- Preserve CI jobs `verify` and `docker` and `permissions: contents: read`. Do not add Git hooks.
- Keep bundled frameworks in devDependencies and externalized packages in production dependencies. Align Dependabot groups with package.json and scripts/dependabot-config.test.ts.
- Keep `@typescript-eslint/no-explicit-any` off and type-aware `no-floating-promises` and `no-misused-promises` at error across all four TS projects.
- Never run Drizzle CLI against runtime SQLite. Use `./data/drizzle-scratch.db` for generation. Runtime migrations belong in `src/lib/server/db/migrate.ts`.
- Preserve `buildSW` in vite.config.ts, `src/sw.ts` → `service-worker.js`, and `static/offline.html` and `static/offline.js`.
