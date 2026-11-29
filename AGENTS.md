# Agent Instructions

Instructions for contributors and coding agents working in `feed-me-maybe`.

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

## Local Verification

Set `APP_SECRET` to a random value of at least 32 characters when running tests locally (`vitest.config.ts` isolates `.env` loading to `src/`, so a root `.env` file is not loaded during Vitest runs):

```bash
export APP_SECRET=ci-only-test-key-not-for-production
```

Run the full verification suite locally in the same order as `.github/workflows/ci.yml`:

```bash
npm ci
npm run lint
npm run lint:python
npm run check
npm run check:python
npm run db:generate && npm run db:migrate
APP_SECRET=ci-only-test-key-not-for-production npm test
npm run build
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

## Database & Migration Guardrails

- Runtime SQLite schema migrations are ordered and applied by `src/lib/server/db/migrate.ts`.
- Drizzle CLI commands (`npm run db:generate` and `npm run db:migrate`) validate schema parity against a scratch database (`data/drizzle-scratch.db`) and must not be pointed at a live application database.
