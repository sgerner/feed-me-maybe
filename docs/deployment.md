# Deployment Guide

The repository's `captain-definition` points CapRover at the existing Dockerfile.
The production `feed` app's GitHub push hook deploys `master` to the Docker
Swarm service `srv-captain--feed` with persistent SQLite storage mounted at
`/app/data`. Ordinary in-place CapRover updates preserve its Swarm secret
attachments and persistent data volume. Keep Jev and SubQ credentials as
separate secrets; attaching a SubQ secret does not change the selected ranking
provider. The offline file-copy backup and restore workflow in
[Backup & Restore](backup-restore.md) supports single-node CapRover Swarm only.
It verifies that the local manager is the cluster's only ready, active node,
captures the running task's node ID and `/app/data` mount, scales the service
to `0`, and verifies that a helper container uses the captured mount before
copying or replacing files. Do not use this workflow on a multi-node cluster:
a manager-local `docker ps` cannot prove cluster-wide quiescence, and a local
volume with the same name may be a different volume on another node.

## Docker

### Building the Image

The project uses a three-stage Dockerfile to isolate cached dependency layers and minimize the final image size. All three stages pin the same literal `node:26.x.y-slim@sha256:<digest>` multi-architecture manifest-list reference (updated together via Dependabot's weekly grouped `docker` PRs after the 7-day cooldown) so CI and CapRover builds stay identical:

```dockerfile
Stage 1 (prod-deps): node:26.x.y-slim@sha256:<digest> → npm ci --omit=dev --ignore-scripts --no-audit --no-fund + better-sqlite3 prebuild check
Stage 2 (builder):   node:26.x.y-slim@sha256:<digest> → npm ci --ignore-scripts --no-audit --no-fund + npm run build
Stage 3 (runner):    node:26.x.y-slim@sha256:<digest> → copy production node_modules from prod-deps and build output from builder
```

None of the stages install a compiler toolchain (`better-sqlite3` loads its bundled Linux prebuild), and the final image runs the app as the unprivileged `node` user. Docker reports the container healthy after the public login page returns successfully.

The named `feed-me-maybe-data` volume is created from `/app/data`, which is
owned by `node`. If an older or bind-mounted data directory is still owned by
root and startup reports a SQLite permission error, stop the app and repair it
once:

```bash
docker compose stop rss-reader
docker compose run --rm --user root --entrypoint sh rss-reader -c 'chown -R node:node /app/data'
docker compose up -d rss-reader
```

Build the image:

```bash
docker build -t feed-me-maybe .
```

### Running with Docker

```bash
docker run -d \
  --name feed-me-maybe \
  -p 3000:3000 \
  -e APP_PASSWORD=your-strong-password \
  -e ORIGIN=http://localhost:3000 \
  -v feed-me-maybe-data:/app/data \
  --restart unless-stopped \
  feed-me-maybe
```

Because the Docker image keeps `ORIGIN` unset for reverse proxies and
`@sveltejs/adapter-node` assumes `https:` when neither `ORIGIN` nor
`X-Forwarded-Proto` is set, plain-HTTP `docker run` setups must set `ORIGIN` to
the exact URL opened in the browser (for example `http://localhost:3000` or
`http://192.168.1.50:3000`).

### Docker Compose

Create a `.env` file in the project root:

```env
APP_PASSWORD=your-strong-password
PORT=3000
```

Then start the service:

```bash
docker compose up -d
```

The `docker-compose.yml` defines:

- A named volume `feed-me-maybe-data` mounted at `/app/data` inside the container
- Port mapping from `${PORT:-3000}` on the host to `3000` in the container
- Default `ORIGIN=${ORIGIN:-http://localhost:${PORT:-3000}}` for local plain-HTTP browser sign-in (set `ORIGIN` in `.env` when accessing via a LAN IP/hostname or reverse proxy)
- `restart: unless-stopped` for automatic recovery

## Environment Variables Reference

| Variable                | Required                                   | Default                                                                   | Description                                                                                                                                                                                                                                                                                 |
| ----------------------- | ------------------------------------------ | ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `APP_PASSWORD`          | **Yes**                                    | —                                                                         | Password for application access. Must be set or login will fail.                                                                                                                                                                                                                            |
| `TTS_BASE_URL`          | No                                         | —                                                                         | Trusted OpenAI-compatible speech server, such as `http://kokoro:8880/v1`. May be a private address. Makes the server voice the default.                                                                                                                                                     |
| `ORIGIN`                | Recommended                                | — (`http://localhost:${PORT:-3000}` in Docker Compose)                    | Browser-facing URL of the app (e.g. `http://localhost:3000` or `https://feed.example.com`). Required for plain-HTTP `docker run` and LAN access; when unset in Docker, `X-Forwarded-*` headers determine the origin.                                                                        |
| `DATABASE_URL`          | No                                         | `./data/feed-me-maybe.db` (local) / `/app/data/feed-me-maybe.db` (Docker) | Path to the SQLite database file. Already set in the Docker image; only override if you need a different location.                                                                                                                                                                          |
| `HOST`                  | No                                         | `0.0.0.0`                                                                 | Network interface to bind the server to.                                                                                                                                                                                                                                                    |
| `PORT`                  | No                                         | `3000`                                                                    | HTTP port to listen on.                                                                                                                                                                                                                                                                     |
| `APP_SECRET`            | Required for feed, AI, and webhook secrets | —                                                                         | Random encryption key (at least 32 characters) for private feed passwords and cookies (`feeds`), webhook secrets and custom headers (`webhooks`), and AI provider keys (`provider_configs`). Generate with `openssl rand -hex 32` and keep stable across deploys; there is no fallback key. |
| `PROXY_BASE_URL`        | No                                         | `https://feed-me-maybe-proxy.your-name.workers.dev`                       | Generic proxy worker URL used for feed fetching, Reddit comments, and other blocked requests. `REDDIT_BASE_URL` is still accepted as a legacy alias.                                                                                                                                        |
| `TYPESAFE_API_KEY`      | No                                         | —                                                                         | Jev ranking key; `JEV_API_KEY` is also accepted. In Docker Swarm, mount a secret at `/run/secrets/typesafe_api_key`.                                                                                                                                                                        |
| `TYPESAFE_API_KEY_FILE` | No                                         | —                                                                         | Path to a file containing the Jev ranking key.                                                                                                                                                                                                                                              |
| `SUBQ_API_KEY`          | No                                         | —                                                                         | SubQ Snap ranking key.                                                                                                                                                                                                                                                                      |
| `SUBQ_API_KEY_FILE`     | No                                         | —                                                                         | Path to a file containing the SubQ key; `/run/secrets/subq_api_key` is checked by default.                                                                                                                                                                                                  |

Choose Jev or SubQ Snap in **Settings → General → Article ranking provider**.
The setting defaults to Jev. The page reports key availability without
showing secret values; provider keys are supplied through the server
environment or mounted secret files, not entered in the browser.

### Generating a Secure APP_SECRET

```bash
openssl rand -hex 32
```

### Offline replay and CSRF

Authenticated JSON mutations normally require a same-origin `Origin`/`Referer`
or the double-submit `x-csrf-token` header. The service worker cannot read the
HttpOnly session cookie or the CSRF cookie, so its outbox replay uses the
versioned `x-offline-protocol: v1` header. The server accepts only that exact
header value for this narrow path; ordinary browser JSON requests remain CSRF
protected.

## Generic Proxy Worker

When feeds or article/comments pages need to bypass IP-based blocking, deploy the Cloudflare worker in `reddit-proxy/` and set `PROXY_BASE_URL` to the resulting URL. The worker accepts the target URL through `?url=...` and also keeps legacy Reddit path behavior for older deployments.

## Read-aloud voices

Each device picks a voice in **Settings → Read aloud**:

- **Device voice**: built into the phone or browser. Always available.
- **Server voice**: generated by an OpenAI-compatible speech API and cached in
  `speech-cache` beside the database (up to 256 MB, safe to delete).
- **Downloaded voice**: Kokoro running in the browser, English only. It needs
  WebGPU to keep up; Settings measures the speed after downloading.

If a generated voice fails, playback continues with the device voice.

For a paid service, enter its `https://` address and API key in Settings. For a
self-hosted Kokoro server on a private network, set `TTS_BASE_URL`. With Docker
Compose:

```bash
echo 'TTS_BASE_URL=http://kokoro:8880/v1' >> .env
docker compose --profile voice up -d
```

Kokoro must generate speech faster than it is played. A GPU is not required, but
a small VPS is too slow: 2 vCPUs of a Xeon E5-2680 v2 took about 1.8 seconds per
second of speech. **Save and test** in Settings reports the speed of your server.

## Reverse Proxy Configuration

The Docker image sets `PROTOCOL_HEADER=x-forwarded-proto`,
`HOST_HEADER=x-forwarded-host`, and `PORT_HEADER=x-forwarded-port` while leaving
`ORIGIN` unset (and unsetting blank `ORIGIN=""` values in `docker-entrypoint.sh`).
Standalone containers behind CapRover, Caddy, or Nginx derive HTTPS origins and
`Secure` cookies from forwarded headers automatically. If you deploy via
`docker-compose.yml` behind a reverse proxy, set `ORIGIN=https://rss.example.com`
in `.env` so Compose's `http://localhost:${PORT:-3000}` default does not override
the public origin.

### Caddy

```caddy
rss.example.com {
    reverse_proxy localhost:3000
}
```

Caddy automatically provisions TLS certificates via Let's Encrypt.

### Nginx

```nginx
server {
    listen 80;
    server_name rss.example.com;

    location / {
        proxy_pass http://localhost:3000;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

For HTTPS with Let's Encrypt, add Certbot or use a managed certificate.

### Nginx with HTTPS

```nginx
server {
    listen 443 ssl http2;
    server_name rss.example.com;

    ssl_certificate /etc/letsencrypt/live/rss.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/rss.example.com/privkey.pem;

    location / {
        proxy_pass http://localhost:3000;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

## Data Volume Management

### Docker Named Volume

The SQLite database is stored in a Docker named volume:

```bash
# Inspect the running or stopped container's actual mount, including Compose's project prefix.
docker inspect -f '{{range .Mounts}}{{if eq .Destination "/app/data"}}{{println .Name .Source}}{{end}}{{end}}' feed-me-maybe
```

### Bind Mount (Alternative)

Instead of a named volume, you can bind-mount a host directory:

```bash
docker run -d \
  --name feed-me-maybe \
  -p 3000:3000 \
  -e APP_PASSWORD=your-strong-password \
  -e ORIGIN=http://localhost:3000 \
  -v /path/on/host/data:/app/data \
  feed-me-maybe
```

This makes the database file directly accessible on the host filesystem for easier backup and inspection.

### Database File Location

| Deployment            | Database Path                                 |
| --------------------- | --------------------------------------------- |
| Local dev             | `./data/feed-me-maybe.db`                     |
| Docker (named volume) | `/app/data/feed-me-maybe.db` inside container |
| Docker (bind mount)   | `/path/on/host/data/feed-me-maybe.db`         |

## Health Check

The image checks the public login page using Node. Docker Compose inherits the
image's health check. Review its status with:

```bash
docker compose ps rss-reader
```

The probe confirms that the HTTP server responds. To verify login, sign in with
the deployment's `APP_PASSWORD`.

## Production Checklist

- [ ] Set a strong `APP_PASSWORD` (not the default)
- [ ] Generate and set `APP_SECRET` with `openssl rand -hex 32`
- [ ] Configure a reverse proxy with TLS
- [ ] Set up regular database backups (see [Backup & Restore](backup-restore.md))
- [ ] Monitor disk space for the SQLite database and WAL files
- [ ] Consider setting up log rotation for container logs
