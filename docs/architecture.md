# Architecture

## System overview

Feed Me Maybe is a self-hosted, single-user RSS reader built on SvelteKit 3 and Svelte 5. One
Node.js process serves the pages and API and runs background work. All state lives in one SQLite
database, so there is no separate queue or database server. AI providers and the
Cloudflare proxy worker are optional external services.

```
Browser (Svelte app, service worker, IndexedDB)
      │  pages, /api/*, server-sent events
      ▼
SvelteKit server (hooks: database init, auth, poller start)
      │
      ├── routes ──► src/lib/server ──► SQLite (WAL)
      │                    ▲
      └── poller ──► job queue ──► feeds, publishers, AI providers, webhooks
```

## Directory structure

```
src/
├── lib/
│   ├── server/          # Server only
│   │   ├── ai/          # Provider clients, prompts, processing, credential encryption
│   │   ├── auth/        # Password, sessions, CSRF, rate limit, read tokens
│   │   ├── db/          # Connection, runtime migrations, Drizzle schema
│   │   ├── feed/        # Fetching, ingestion, full-text crawl, filters, job queue
│   │   └── sources/     # Platform discovery, Reddit, web page scraping
│   ├── client/          # Browser only
│   ├── components/      # Svelte components
│   ├── offline/         # Offline library and sync outbox
│   ├── stores/          # Theme, audio player and other UI state
│   └── *.ts, utils/     # Shared helpers (a few utils are browser only)
├── routes/              # Pages, /api endpoints and /syndication feeds
├── app.css              # Tailwind, Skeleton themes and design tokens
├── sw.ts                # Service worker
└── hooks.server.ts      # Startup, auth guard, shutdown
reddit-proxy/            # Cloudflare Worker proxy
```

The import and global rules for each runtime are in
[Runtime boundaries and verification](agent-verification.md).

## Background work

`poller.ts` runs a timer that queues due feeds and works through the `jobs` table. A job that fails
is retried, and jobs interrupted by a restart are reclaimed at startup. The same loop prunes old
history and syncs followed OPML lists.

| Job type          | Work                                        |
| ----------------- | ------------------------------------------- |
| `feed_fetch`      | Fetch a feed and ingest its articles        |
| `article_crawl`   | Retrieve full text from the publisher       |
| `ai_process`      | Analyze an article with the AI provider     |
| `webhook_deliver` | Send a webhook event and record the attempt |

The poll interval defaults to 15 minutes and can be set per feed.

## Ingestion

1. `feed/fetcher.ts` downloads and parses RSS, Atom and JSON Feed. Sources without a feed are
   scraped from the page.
2. `feed/ingester.ts` applies filter rules, deduplicates and stores articles in a transaction, and
   records the fetch.
3. Full-text, AI and ranking jobs are queued where they apply.
4. Open browsers are told about new and updated articles over `/api/events`.

An article ID is a SHA-256 hash, truncated to 32 characters, of the feed ID and the item's GUID.
Without a GUID it uses the normalized URL and title. Refreshing a feed therefore does not reset
read or saved state.

If a feed replaces an item with a copy at a new URL and GUID within 18 hours, keeping the title and
summary, the stored article takes the new URL, GUID and publication date instead of appearing twice.
Its ID and state are kept. This applies to feeds using the default dedup strategy, except Reddit and
webhook feeds.

## Ranking

Each article has a heuristic score from 0 to 100:

```
50 + 2 (read) + 10 (saved) + 25 (thumbs up)
   - 20 (thumbs down) - 10 (hidden)
   + adjustment learned from earlier reactions
```

Learned preferences decay with a 45-day half-life. Ranking runs locally. With article analysis enabled in **Settings > AI**, the combined score uses 60% local heuristics and 40% article analysis. Without analysis, the ranked view uses local heuristics alone. The ranked view also adjusts for freshness and source diversity.

## Offline

The service worker (`src/sw.ts`) caches the app shell. `src/lib/offline` keeps a bounded library in
IndexedDB and an outbox of actions that are replayed when the connection returns. Signing out clears
the library. See the [README](../README.md#offline-reading) for the limits.

## Authentication

- A single password comes from `APP_PASSWORD` and is compared in constant time. Failed logins are
  rate limited.
- A session is a random ID stored in the `sessions` table and sent as an `HttpOnly`,
  `SameSite=Lax` cookie. It lasts 30 days and is renewed while in use.
- State-changing requests need CSRF protection. See the
  [Deployment Guide](deployment.md#offline-replay-and-csrf).
- Read tokens give other feed readers read-only access to `/syndication/*` and a small set of API
  routes. Only `/syndication/*` accepts a token in the query string. Token secrets are stored hashed.
- Every other route needs a session, apart from login, logout and the PWA assets.

A new install is sent to `/onboarding` until it is marked complete or has a feed.

## Database

`db/migrate.ts` owns the runtime schema. `db/schema.ts` (Drizzle) does not describe all of it, and
Drizzle CLI commands must only target a scratch database.

| Area          | Tables                                                                          |
| ------------- | ------------------------------------------------------------------------------- |
| Content       | `feeds`, `articles`, `article_revisions`, `article_highlights`, `article_tags`  |
| Search        | `article_search` (FTS5), `article_search_map`, `saved_searches`                 |
| Ranking       | `article_ai_metadata`, `article_score_history`, `ranking_refresh_queue`         |
| Preferences   | `user_interactions`, `user_preference_memory`, `user_preference_memory_archive` |
| History       | `article_state_history`, `feed_fetch_logs`, `app_error_logs`                    |
| Integrations  | `webhooks`, `webhook_deliveries`, `read_tokens`, `opml_subscriptions`           |
| Configuration | `app_settings`, `provider_configs`, `sessions`, `jobs`, `schema_migrations`     |

Private feed credentials, webhook secrets and AI provider keys are encrypted with a key derived from
`APP_SECRET`.

SQLite in WAL mode fits a single-user, single-process app: nothing else to run, and
[backup](backup-restore.md) is a file copy taken while the app is stopped.
