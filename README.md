# Feed Me Maybe

A self-hosted RSS reader with personalized ranking and optional AI, built with
SvelteKit and SQLite.

![Article stream in dark mode](docs/screenshots/stream-dark.jpg)

| Light mode                                                         | Reader                                              |
| ------------------------------------------------------------------ | --------------------------------------------------- |
| ![Article stream in light mode](docs/screenshots/stream-light.jpg) | ![Article reader](docs/screenshots/reader-dark.jpg) |

<p>
  <img src="docs/screenshots/mobile-dark.jpg" alt="Mobile stream in dark mode" width="280">
  <img src="docs/screenshots/mobile-light.jpg" alt="Mobile stream in light mode" width="280">
</p>

## Features

**Sources**

- RSS, Atom and JSON feeds, with feed discovery from sites including YouTube, Reddit, GitHub, Bluesky, Mastodon, Substack and Medium
- Web page scraping for sites without a feed, and support for private feeds
- OPML import, export and followed lists that add new feeds daily
- Background polling (every 15 minutes by default), per-feed settings and global filter rules

**Reading**

- Ranked, newest or oldest streams in card or compact layout, with swipe to dismiss on mobile
- Reader with full-text retrieval, read-aloud and a podcast player
- Save articles or any web page by URL, snooze, tag and highlight
- Search with saved searches, reading history and a briefing page
- Keyboard shortcuts, light, dark and system modes, and 24 themes

**Personalization and integrations**

- Ranking that learns from what you read, save, hide and rate
- Optional OpenAI-compatible AI provider for classification and summaries
- Webhooks for article events
- Token-protected RSS, Atom and JSON Feed output for other readers

**Hosting**

- One process and one SQLite database (WAL mode)
- Single-user password login
- Installable progressive web app with offline reading

## Offline reading

Open the app once while signed in to prepare the offline library on that device.
The app caches up to 150 recent articles, 100 saved articles, and eight digests.
The background snapshot includes complete bodies up to 30,000 characters.
Longer articles use their cached full text when available, with the summary as
a fallback. Signing out clears the private offline library.

The already-open app can queue read, save, hide, and restore actions for sync.
A fresh navigation while offline loads a read-only library. Feed refresh and
publisher full-text retrieval require a connection.

## Prerequisites

- **Node.js** 22.19.0 or later (CI and the Docker image use Node 26)
- **npm** (or any compatible package manager)
- **Git**

## Quick Start

```bash
# Clone the repository
git clone https://github.com/sgerner/feed-me-maybe.git
cd feed-me-maybe

# Install dependencies
npm ci

# Copy and configure environment variables
cp .env.example .env
# Edit .env: set APP_PASSWORD, and set APP_SECRET to the output of `openssl rand -hex 32`

# Start the development server
npm run dev
```

Open [http://localhost:5373](http://localhost:5373) in your browser. You'll be prompted to log in with the password you set in `.env`.

## Webhooks

Feed-Me-Maybe supports outbound webhooks to integrate with your favorite tools.

### Available Events

- `article.saved`: You save an article.
- `article.manual_save`: You choose "Send to External Service" on an article.
- `article.ingested`: A feed fetch discovers a new, visible article.
- `article.thumbs_up`: You like an article.
- `article.read`: An article is opened or marked as read.

### Configuration

Webhooks can be managed in the **Settings > Webhooks** tab. Each webhook requires:

- **Name**: A label for your reference.
- **URL**: The destination URL (must accept `POST` requests).
- **Preset**: Generic JSON, Linkding, Karakeep, Wallabag or Readwise.
- **Secret (Optional)**: If provided, Feed-Me-Maybe will sign the request using HMAC-SHA256.

### Payload Schema

```json
{
  "type": "article.saved",
  "timestamp": 1714732800000,
  "payload": {
    "article": {
      "id": "uuid",
      "title": "Example Article",
      "url": "https://example.com",
      "author": "Jane Doe",
      "content": "...",
      "summary": "...",
      "publishedAt": 1714732800000,
      "feedId": "feed-uuid"
    }
  }
}
```

### Security

If a secret is configured, the `X-Feed-Me-Maybe-Signature` header will contain the signature in the format `sha256=HEX_DIGEST`.

## Docker Deployment

### Build and Run

```bash
# Build the image
docker build -t feed-me-maybe .

# Run over plain HTTP with a named volume for persistent data
docker run -d \
  --name feed-me-maybe \
  -p 3000:3000 \
  -e APP_PASSWORD=your-strong-password \
  -e APP_SECRET=your-random-secret \
  -e ORIGIN=http://localhost:3000 \
  -v feed-me-maybe-data:/app/data \
  feed-me-maybe
```

Plain-HTTP `docker run` deployments must set `ORIGIN` to the exact URL opened in
the browser (for example `http://localhost:3000` locally or
`http://192.168.1.50:3000` on a LAN), because the image leaves `ORIGIN` unset so
reverse proxies can supply `X-Forwarded-*` headers.

### Docker Compose

Create a `.env` file with your configuration:

```env
APP_PASSWORD=your-strong-password
APP_SECRET=your-random-secret
PORT=3000
```

Then run:

```bash
docker compose up -d
```

The application will be available at `http://localhost:3000`. `docker-compose.yml`
automatically defaults `ORIGIN` to `http://localhost:${PORT:-3000}`; set `ORIGIN`
in `.env` if you open the app via a LAN address or behind a reverse proxy (for
example `ORIGIN=http://192.168.1.50:3000` or `ORIGIN=https://feed.example.com`).

### Persistent Storage

**In Docker, you must mount `/app/data` to a persistent volume.** The Dockerfile
already sets `DATABASE_URL=/app/data/feed-me-maybe.db`. That directory holds
the SQLite database and its WAL files. Mount it to retain your data when you
replace the container.

```bash
# Named volume (recommended)
-v feed-me-maybe-data:/app/data

# Or bind mount
-v /path/on/host/data:/app/data
```

**Do not override `DATABASE_URL`** unless you are intentionally moving the database
to a different location. Overriding it to a path outside the persistent volume
(e.g. `/data/feed-me-maybe.db`) will cause data loss on every redeploy.

If you change `APP_SECRET` after storing private feed passwords or cookies (`feeds`),
webhook secrets or custom headers (`webhooks`), or AI provider credentials
(`provider_configs`), previously saved encrypted values may no longer be readable.

### CapRover

For a standard CapRover install, set the following as runtime environment variables, not build args:

- `APP_PASSWORD`
- `APP_SECRET`

Create a persistent directory mapping for `/app/data`.

Example:

- App env vars: `APP_PASSWORD`, `APP_SECRET`
- Persistent directory: `/app/data`
- Database path inside container: `/app/data/feed-me-maybe.db`

CapRover may show a warning if you enter these values as build args. That warning
is harmless only if the values are also set as runtime environment variables.
The Docker image reads them at startup, not at build time.

The Docker image already ships with the reverse-proxy header defaults
(`PROTOCOL_HEADER=x-forwarded-proto`, `HOST_HEADER=x-forwarded-host`, and
`PORT_HEADER=x-forwarded-port`) needed by SvelteKit behind CapRover while
keeping `ORIGIN` unset (blank `ORIGIN=""` values are cleared at startup).
`DATABASE_URL` also defaults to `/app/data/feed-me-maybe.db` in the image. You
do not need to set these manually unless you want a different database location
or want to pin a canonical `ORIGIN` (e.g. `https://feed.example.com`).

CapRover runs each app as a Docker Swarm service (`srv-captain--feed` for an app
named `feed`). The offline file-copy backup and restore workflow in
[Backup & Restore](docs/backup-restore.md) supports a single-node Swarm only:
the workflow verifies that the one manager node is local, captures the running
task's `/app/data` mount, scales the service to zero, and verifies the helper
container uses that same mount before copying files. Do not use that workflow
on a multi-node cluster, where a manager-local `docker ps` cannot establish
cluster-wide quiescence. See the [Deployment Guide](docs/deployment.md) for
the same prerequisite.

## Environment Variables

| Variable            | Required                                   | Default                                                                   | Description                                                                                                                                                                                                                                                             |
| ------------------- | ------------------------------------------ | ------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `APP_PASSWORD`      | Yes                                        | -                                                                         | Password for application access                                                                                                                                                                                                                                         |
| `APP_SECRET`        | Required for feed, AI, and webhook secrets | -                                                                         | Random secret (at least 32 characters) used to encrypt private feed passwords and cookies (`feeds`), webhook secrets and custom headers (`webhooks`), and AI provider credentials (`provider_configs`); generate with `openssl rand -hex 32`. There is no fallback key. |
| `ORIGIN`            | Recommended                                | `-` (`http://localhost:${PORT:-3000}` in Docker Compose)                  | Browser-facing URL (e.g. `http://localhost:3000`, `http://192.168.1.50:3000`, or `https://feed.example.com`). Required for plain-HTTP `docker run` and non-`localhost` access; unset in the image to use `X-Forwarded-*`                                                |
| `COOKIE_SECURE`     | No                                         | Request protocol (`true` on `https:`, `false` on `http:`)                 | Explicit `true` or `false` override for the `Secure` attribute on session and CSRF cookies                                                                                                                                                                              |
| `DATABASE_URL`      | No                                         | `./data/feed-me-maybe.db` locally, `/app/data/feed-me-maybe.db` in Docker | Path to the SQLite database file. Already set in the Docker image; do not override unless you need a different location                                                                                                                                                 |
| `HOST`              | No                                         | `0.0.0.0`                                                                 | Server bind address                                                                                                                                                                                                                                                     |
| `PORT`              | No                                         | `3000`                                                                    | Server port                                                                                                                                                                                                                                                             |
| `REDDIT_USER_AGENT` | No                                         | `web:feed-me-maybe:v1.0 (by /u/sgerner)`                                  | Custom User-Agent for Reddit requests; use this to bypass 403 Forbidden blocks                                                                                                                                                                                          |
| `PROXY_BASE_URL`    | No                                         | -                                                                         | Proxy worker used for per-feed proxying, Reddit comments, and other blocked fetches. `REDDIT_BASE_URL` is still accepted as a legacy alias.                                                                                                                             |
| `TYPESAFE_API_KEY`  | No                                         | -                                                                         | Jev ranking key (`JEV_API_KEY` also works). See [Article ranking](#article-ranking).                                                                                                                                                                                    |
| `SUBQ_API_KEY`      | No                                         | -                                                                         | SubQ Snap ranking key. See [Article ranking](#article-ranking).                                                                                                                                                                                                         |

AI providers are configured in **Settings > AI** and stored in SQLite (`provider_configs`).

### Docker Notes

- Use a persistent mount for `/app/data`.
- Keep `APP_PASSWORD` and `APP_SECRET` stable across restarts.
- Set these as runtime environment variables. Do not rely on build args for them.
- Set `ORIGIN` to the browser-facing URL for plain-HTTP `docker run` or LAN access, or to your public `https://` URL when running Docker Compose behind a reverse proxy.

## Article ranking

Settings lets you choose Local, Jev (the default), or SubQ Snap. Local keeps
ranking on the server without contacting either ranking provider. AI enrichment
has a separate switch. Turning it off leaves the selected ranking provider active.

Open **Ranking signals** on an article to inspect the factors behind its score.
In **Settings → Memory & Preferences**, search or remove learned preferences,
stop future automatic hides, or turn off the recent reading bonus. By default
that bonus uses reading activity from the past 90 days. You can opt in to
counting a highlight after opening an article as deeper reading. Ranking ignores
highlight text and notes. Clearing History keeps learned preferences. Reset All
Training archives learned preferences and stops past activity from training
recommendations. Reading status, saved articles and reactions stay intact.

In the online reader, expand **Related reading** to find up to three unread
stories near the article’s date. Suggestions use your subscriptions and run
locally with any ranking provider. The panel can be empty when matches are weak.
See the [ranking replays](docs/ranking-evaluation.md) and
[related reading evaluation](docs/related-reading-evaluation.md).

### External ranking providers

Configure `TYPESAFE_API_KEY` (or `JEV_API_KEY`) for Jev, or `SUBQ_API_KEY` for
SubQ. File-based secrets are supported through `JEV_API_KEY_FILE` and
`SUBQ_API_KEY_FILE`, with `/run/secrets/typesafe_api_key` and
`/run/secrets/subq_api_key` checked by default. Provider keys stay on the server.

Each worker cycle discovers up to four articles without a ranking score, with
at most four active ranking jobs before discovery adds more. Each cycle executes
at most four ranking jobs and gives feed ingestion and AI processing priority.
Backfill uses the persistent job queue, exponential retry delays, and lease
recovery after restarts. Changing providers clears cached ranking scores and
switches to local scores. A revision guard rejects responses that began under
an earlier selection. External scoring requires the selected provider's key.

Settings → System Status shows provider key availability, score coverage, queue
states, recent attempts, retry schedules, and failures. Exhausted jobs remain
visible for diagnosis.

## Generic Proxy Worker

Some publishers, including Reddit, block data center IP ranges (AWS, DigitalOcean, etc.) with a 403 Forbidden error. If you experience this, you can deploy a private proxy using Cloudflare Workers and point `PROXY_BASE_URL` at it.

### Deploying with Wrangler

1.  Navigate to the `reddit-proxy` directory:
    ```bash
    cd reddit-proxy
    ```
2.  Login to Cloudflare:
    ```bash
    npx wrangler login
    ```
3.  Deploy the worker:
    ```bash
    npx wrangler deploy
    ```
4.  Copy the resulting URL and set it in your `.env`:
    ```env
    PROXY_BASE_URL="https://feed-me-maybe-proxy.your-name.workers.dev"
    ```

The worker accepts a target URL through `?url=...` and forwards requests with a browser-like user agent. It also keeps the older path-based Reddit proxy behavior for backward compatibility.

Use the per-feed "Fetch through proxy" toggle on a feed's settings page to route that feed through the worker. If the proxy worker is not configured, the toggle is disabled.

Recent server and fetch failures are stored in the SQLite database and shown on the Settings > System page so you can inspect failures after the fact.

## Project Structure

```
feed-me-maybe/
├── src/
│   ├── lib/
│   │   ├── server/       # Database, feeds, ranking, AI, search, webhooks
│   │   ├── client/       # Browser-only helpers
│   │   ├── components/   # Svelte components
│   │   ├── offline/      # Offline library and sync queue
│   │   └── stores/       # Theme, audio and other UI state
│   ├── routes/           # Pages and the /api endpoints
│   ├── app.css           # Design tokens and styles
│   └── sw.ts             # Service worker
├── reddit-proxy/         # Cloudflare Worker proxy
├── scripts/              # Build, audit and maintenance scripts
├── static/               # Icons, manifest and offline page
└── docs/                 # Deployment, backup, architecture and design notes
```

See [Architecture](docs/architecture.md), [Design language](docs/design-language.md)
and [Runtime boundaries and verification](docs/agent-verification.md).

## Development Commands

| Command                  | Description                                                                                   |
| ------------------------ | --------------------------------------------------------------------------------------------- |
| `npm run dev`            | Start development server with hot reload                                                      |
| `npm run build`          | Build SvelteKit app for production                                                            |
| `npm run audit:prod`     | Audit externalized and Vite-bundled production packages                                       |
| `npm run build:worker`   | Dry-run bundle the Cloudflare Worker proxy                                                    |
| `npm run preview`        | Preview the production build locally                                                          |
| `npm run check`          | Check declarations and type-check app, Service Worker, scripts and Worker (fails on warnings) |
| `npm run check:python`   | Run mypy checks for Python scripts                                                            |
| `npm run check:watch`    | The same checks in watch mode                                                                 |
| `npm run lint`           | Run Prettier and runtime-scoped ESLint (fails on warnings)                                    |
| `npm run lint:python`    | Run Ruff format and lint checks for Python scripts                                            |
| `npm run format`         | Auto-format code with Prettier and Ruff                                                       |
| `npm run format:python`  | Auto-format Python scripts with Ruff                                                          |
| `npm run test`           | Run Vitest and Python unit tests                                                              |
| `npm run test:container` | Build (if needed) and smoke-check the Docker container image                                  |
| `npm run test:unit`      | Run JavaScript and TypeScript tests with Vitest                                               |
| `npm run test:python`    | Run Python unit tests                                                                         |
| `npm run test:watch`     | Run tests in watch mode                                                                       |
| `npm run db:generate`    | Generate Drizzle migration files                                                              |
| `npm run db:migrate`     | Apply generated migrations to the Drizzle scratch database                                    |

Install the Python check tools in a virtual environment (so `ruff` and `mypy` resolve on `PATH`):

```bash
python3 -m venv .venv
. .venv/bin/activate
python -m pip install --require-hashes --only-binary :all: -r requirements-dev.txt
```

Run the full local verification suite matching `.github/workflows/ci.yml`:

```bash
npm run lint
npm run lint:python
npm run check
npm run check:python
npm run db:generate && npm run db:migrate
APP_SECRET=ci-only-test-key-not-for-production npm test
APP_SECRET=ci-only-test-key-not-for-production npm run build
npm run audit:prod
npm run build:worker
docker build -t feed-me-maybe:ci . && npm run test:container
```

The running app uses its own ordered migrations in `src/lib/server/db/migrate.ts`.
The Drizzle schema is not a complete representation of the runtime database;
Drizzle CLI commands target `data/drizzle-scratch.db` and must not be used to
push schema changes into the app database.

## Tech Stack

| Layer        | Technology                                   |
| ------------ | -------------------------------------------- |
| Framework    | SvelteKit 3 with Svelte 5 (runes)            |
| Styling      | Tailwind CSS v4 + Skeleton UI v5 (24 themes) |
| Database     | SQLite via better-sqlite3                    |
| ORM          | Drizzle ORM                                  |
| Feed Parsing | rss-parser, linkedom                         |
| Validation   | Zod                                          |
| Testing      | Vitest + Python unittest                     |
| PWA          | @vite-pwa/sveltekit                          |
| Deployment   | @sveltejs/adapter-node                       |
| Linting      | ESLint 10 + Prettier 3 + Ruff                |

## License

This project is licensed under the MIT License. See the [LICENSE](LICENSE) file for details.
