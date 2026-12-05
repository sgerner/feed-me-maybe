# Backup & Restore

Feed Me Maybe stores all data in a single SQLite database file. Backup and restore are straightforward file operations.

## Database Location

| Deployment            | Path                                              |
| --------------------- | ------------------------------------------------- |
| Local development     | `./data/feed-me-maybe.db`                         |
| Docker (named volume) | `/app/data/feed-me-maybe.db` inside the container |
| Docker (bind mount)   | The host path you specified                       |

## SQLite WAL Mode

The database runs in WAL (Write-Ahead Logging) mode, which creates two additional files alongside the main database:

- `feed-me-maybe.db` — the main database file
- `feed-me-maybe.db-wal` — the write-ahead log
- `feed-me-maybe.db-shm` — shared memory file

**Always back up all three files together**, or use the SQLite backup API to ensure consistency.

## Backup Methods

### Method 1: File Copy (Docker Named Volume)

These commands reuse the stopped container’s mounted volume, including a
Compose project volume. Keep the container in place during backup and restore.
Replace `feed-me-maybe` with the actual container name if it differs.

```bash
# Stop the container to ensure the database and WAL files form a consistent snapshot.
docker stop feed-me-maybe

# Copy the mounted volume contents without adding a nested source directory.
backup_dir="$(pwd)/backups/feed-me-maybe-$(date +%Y%m%d-%H%M%S)"
mkdir -p "$backup_dir"
docker run --rm \
  --volumes-from feed-me-maybe:ro \
  -v "$backup_dir:/backup" \
  alpine sh -ec 'test -s /app/data/feed-me-maybe.db; cp -a /app/data/. /backup/'

docker start feed-me-maybe
```

### Method 2: File Copy (Bind Mount)

```bash
# Stop the container first to ensure a consistent snapshot.
docker stop feed-me-maybe
backup_dir="/path/to/backups/feed-me-maybe-$(date +%Y%m%d-%H%M%S)"
mkdir -p "$backup_dir"
cp -a /path/on/host/data/. "$backup_dir/"
docker start feed-me-maybe
```

### Method 3: SQLite Online Backup (No Downtime)

Use the SQLite backup API through the app's installed `better-sqlite3` package
to perform an online backup without stopping the container. The runtime image
does not include the `sqlite3` command-line program. Each invocation uses its
own staging directory. The staged copy switches to `journal_mode = DELETE`
so the resulting standalone snapshot can be verified from a read-only mount.

Save the following as `backup-feed-me-maybe.sh` and run
`sh backup-feed-me-maybe.sh ./backups`. Set `CONTAINER` if your container has a
different name.

```sh
#!/bin/sh
set -eu

container=${CONTAINER:-feed-me-maybe}
backup_dir=${1:-.}
mkdir -p "$backup_dir"
destination="$backup_dir/feed-me-maybe-$(date +%Y%m%d-%H%M%S).db"
local_stage=$(mktemp "$backup_dir/.feed-me-maybe.XXXXXXXX")
remote_stage=''
cleanup() {
  rm -f -- "$local_stage"
  if [ -n "$remote_stage" ]; then
    docker exec "$container" rm -rf -- "$remote_stage"
  fi
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

remote_stage=$(docker exec "$container" mktemp -d /tmp/feed-me-maybe-backup.XXXXXXXX)
docker exec -i -e BACKUP_TARGET="$remote_stage/snapshot.db" "$container" \
  node --input-type=module <<'JS'
import Database from 'better-sqlite3';

const target = process.env.BACKUP_TARGET;
const source = new Database('/app/data/feed-me-maybe.db', { readonly: true });
try {
  await source.backup(target);
} finally {
  source.close();
}
const staged = new Database(target);
try {
  if (staged.pragma('journal_mode = DELETE', { simple: true }) !== 'delete') {
    throw new Error('Could not set rollback journal mode on the backup');
  }
} finally {
  staged.close();
}
JS
docker cp "$container:$remote_stage/snapshot.db" "$local_stage"
# Publish only a complete snapshot. A concurrent run keeps its own output.
if ! ln "$local_stage" "$destination"; then
  echo "Could not publish backup at $destination" >&2
  exit 1
fi
```

### Method 4: Automated Cron Backup

Save the script above at `/usr/local/bin/backup-feed-me-maybe.sh` or adjust the
path below. Add this line with `crontab -e` to back up daily at 2 AM and retain
30 days of backups.

```cron
0 2 * * * /bin/sh /usr/local/bin/backup-feed-me-maybe.sh /backups && find /backups -name 'feed-me-maybe-*.db' -mtime +30 -delete
```

## Restore Procedure

Stop every process using the destination database and keep it stopped until
the restore completes. Keep a separate copy of the current database and any
matching WAL file before replacing them. A WAL is part of its original
database snapshot and must never be reused with a standalone backup. The
restore commands set ownership on `/app/data` recursively to UID and GID 1000
for the standard image’s `node` user so fresh host bind mounts allow WAL and
SHM file creation on startup. Adjust those IDs if you run the container with a
custom user.

### From File Copy

```bash
# Stop the container
docker stop feed-me-maybe

# Copy the backup into the volume (use the -%H%M%S folder created during backup)
docker run --rm \
  --volumes-from feed-me-maybe \
  -v "$(pwd)/backups/feed-me-maybe-20250101-120000:/source:ro" \
  alpine sh -ec 'test -s /source/feed-me-maybe.db
    mkdir -p /app/data
    cp /source/feed-me-maybe.db /app/data/feed-me-maybe.db.restore
    rm -f /app/data/feed-me-maybe.db-wal /app/data/feed-me-maybe.db-shm
    mv /app/data/feed-me-maybe.db.restore /app/data/feed-me-maybe.db
    if [ -f /source/feed-me-maybe.db-wal ]; then
      cp /source/feed-me-maybe.db-wal /app/data/feed-me-maybe.db-wal
    fi
    chown -R 1000:1000 /app/data'

# Start the container
docker start feed-me-maybe
```

### From SQLite Backup File

```bash
# Stop the container
docker stop feed-me-maybe

# Restore using a helper container while the application stays stopped.
docker run --rm \
  --volumes-from feed-me-maybe \
  -v "$(pwd)/feed-me-maybe-20250101.db:/backup.db:ro" \
  alpine sh -ec 'test -s /backup.db
    mkdir -p /app/data
    cp /backup.db /app/data/feed-me-maybe.db.restore
    rm -f /app/data/feed-me-maybe.db-wal /app/data/feed-me-maybe.db-shm
    mv /app/data/feed-me-maybe.db.restore /app/data/feed-me-maybe.db
    chown -R 1000:1000 /app/data'

# Start the container
docker start feed-me-maybe
```

The database backup does not contain `APP_SECRET`. Back up `APP_SECRET`
separately in your secret store or password manager and restore the exact
`APP_SECRET` used when the database was backed up so encrypted feed (`feeds`),
webhook (`webhooks`), and AI provider (`provider_configs`) credentials remain
readable.

### From Local Development

```bash
# Stop the dev server (Ctrl+C)

# Point to either a file-copy backup's feed-me-maybe.db or a standalone .db backup
backup_db="/path/to/backups/feed-me-maybe-20250101-120000/feed-me-maybe.db"
test -s "$backup_db"
mkdir -p ./data

# Clear stale WAL/SHM sidecars first, then copy the database and any matching WAL
rm -f ./data/feed-me-maybe.db-wal ./data/feed-me-maybe.db-shm
cp "$backup_db" ./data/feed-me-maybe.db.restore
mv ./data/feed-me-maybe.db.restore ./data/feed-me-maybe.db
if [ -f "${backup_db}-wal" ]; then
  cp "${backup_db}-wal" ./data/feed-me-maybe.db-wal
fi

# Restart the dev server
npm run dev
```

## Post-Restore Client Reconciliation (IndexedDB)

Authenticated browsers cache a bounded private library (`feed-me-maybe-offline`, capped at `150` unread articles, `100` saved articles, and `8` digests per account) alongside an offline mutation outbox. When you restore an earlier SQLite snapshot and existing browser sessions reconnect, clients reconcile local IndexedDB state automatically using the server's monotonic `serverStateAt` watermark (`GET /api/offline/articles` and `/saved`):

- **Pre-backup articles saved after the backup**: When `serverStateAt` regresses below the browser's recorded watermark (or a queued `save` mutation receives HTTP `404`), the client re-queues `save` mutations for cached bookmarks missing from the restored server state. Because those pre-backup article rows still exist in SQLite, reconnecting replays `POST /api/interactions` and restores `saved = 1` on the server automatically.
- **Post-backup articles saved after the backup**: Bookmarks and cached full-text HTML bodies for articles ingested after the backup was taken are protected in IndexedDB instead of being evicted by the older server snapshot. They remain readable on `/saved` as local bookmarks while their `save` mutations stay queued in the outbox.
- **Automatic re-sync on feed polling**: Article IDs are derived deterministically from `feed_id` plus item GUID, link, or title (`generateArticleId`). When subsequent feed polls re-ingest post-backup items still present in upstream RSS/Atom feeds, the queued `save` mutations match the regenerated article IDs and sync `saved = 1` back to SQLite automatically.
- **Local-only retention for aged-out RSS items**: For security, the server never accepts client-uploaded article HTML. If a post-backup bookmarked item has already aged out of its upstream feed, its title, metadata, and cached full-text body remain available locally in that browser's IndexedDB cache (within the `100`-saved-article limit) until unsaved or until browser site data/sign-out clears private offline storage.
- **Normal forward sync**: When `serverStateAt` advances or stays equal during routine operation, server-side `unsave` updates remain authoritative and remove stale cached bookmarks as usual.

## Verifying a Backup

After restoring, run the verification command below to check SQLite integrity,
schema migration version, core and saved-article counts, encrypted credential
decryption (`feeds`, `webhooks`, and `provider_configs`) against the container's
`APP_SECRET`, and `article_search` FTS5 parity and query health against
`/app/data/feed-me-maybe.db` — never run destructive checks against a live
production database or rotate `APP_SECRET` during verification.

To audit a standalone rollback-mode snapshot without replacing the live
database, first make the snapshot file visible inside the container — either
copy it into `/tmp` (`docker cp ./feed-me-maybe-20250101.db feed-me-maybe:/tmp/verify.backup.db`,
and remove it afterward with `docker exec feed-me-maybe rm -f /tmp/verify.backup.db`)
or reference a backup directory mounted into the container (for example
`-v /backups:/backups:ro`, which works on read-only `0555` mounts because online
backups reset `journal_mode = DELETE`) — then set `BACKUP_DB` to that
container-visible path on a preceding line (for example
`BACKUP_DB=/tmp/verify.backup.db`) or edit `-e BACKUP_DB=...` directly so
`docker exec` forwards it into the container:

```bash
# Check database integrity, schema version, table/saved counts, APP_SECRET credential decryption, and article_search FTS5 parity.
# Defaults to /app/data/feed-me-maybe.db; set BACKUP_DB beforehand (for example
# BACKUP_DB=/tmp/verify.backup.db) or edit -e BACKUP_DB=... to check a snapshot.
docker exec -e BACKUP_DB="${BACKUP_DB:-/app/data/feed-me-maybe.db}" feed-me-maybe node --input-type=module -e "
  import crypto from 'node:crypto';
  import Database from 'better-sqlite3';
  const dbPath = process.env.BACKUP_DB;
  if (!dbPath) {
    throw new Error('BACKUP_DB must be passed into the container (e.g. docker exec -e BACKUP_DB=/app/data/feed-me-maybe.db)');
  }
  const appSecret = process.env.APP_SECRET ?? '';
  if (appSecret.length < 32) {
    throw new Error('APP_SECRET must be set to at least 32 characters in the container environment to verify encrypted credentials');
  }
  const secretKey = crypto.createHash('sha256').update(appSecret).digest();
  const decryptAesGcm = (encryptedHex, nonceHex, label) => {
    try {
      if (!encryptedHex || !nonceHex || nonceHex.length !== 24 || encryptedHex.length <= 32 || encryptedHex.length % 2 !== 0) {
        throw new Error('malformed ciphertext');
      }
      const nonce = Buffer.from(nonceHex, 'hex');
      const authTag = Buffer.from(encryptedHex.slice(-32), 'hex');
      const ciphertext = encryptedHex.slice(0, -32);
      const decipher = crypto.createDecipheriv('aes-256-gcm', secretKey, nonce);
      decipher.setAuthTag(authTag);
      const plaintext = decipher.update(ciphertext, 'hex', 'utf8') + decipher.final('utf8');
      if (!plaintext) {
        throw new Error('empty plaintext');
      }
      return plaintext;
    } catch {
      throw new Error('Credential decryption failed for ' + label + ' (verify APP_SECRET matches this backup)');
    }
  };
  const verifyPrefixedSecret = (stored, label, expectJsonObject = false) => {
    const raw = String(stored ?? '');
    if (!raw) return 0;
    if (!raw.startsWith('v1:')) return 0;
    const sep = raw.indexOf(':', 3);
    if (sep <= 3) {
      throw new Error('Malformed encrypted credential for ' + label);
    }
    const plaintext = decryptAesGcm(raw.slice(sep + 1), raw.slice(3, sep), label);
    if (expectJsonObject) {
      let parsed;
      try {
        parsed = JSON.parse(plaintext);
      } catch {
        throw new Error('Decrypted JSON credential is invalid for ' + label);
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Decrypted JSON credential is invalid for ' + label);
      }
    }
    return 1;
  };
  const plain = (value) =>
    String(value ?? '')
      .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/gi, '\$1')
      .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<\?[\s\S]*?\?>/g, ' ')
      .replace(/<\/?[a-z!][^>]*>/gi, ' ')
      .replace(/&(amp|apos|gt|lt|nbsp|quot|#39|#160|#xa0|#60|#x3c|#62|#x3e);/gi, (m) => {
        const lower = m.toLowerCase();
        if (lower === '&amp;') return '&';
        if (lower === '&lt;' || lower === '&#60;' || lower === '&#x3c;') return '<';
        if (lower === '&gt;' || lower === '&#62;' || lower === '&#x3e;') return '>';
        if (lower === '&quot;') return '\"';
        if (lower === '&apos;' || lower === '&#39;') return \"'\";
        return ' ';
      })
      .replace(/\s+/g, ' ')
      .trim();
  const db = new Database(dbPath, { readonly: true });
  try {
    const integrity = db.pragma('integrity_check', { simple: true });
    if (integrity !== 'ok') {
      throw new Error('SQLite integrity_check failed: ' + JSON.stringify(integrity));
    }
    const schemaVersion =
      db.prepare('SELECT MAX(version) AS version FROM schema_migrations').get()
        ?.version ?? null;
    const counts = Object.fromEntries(
      ['feeds', 'articles', 'sessions', 'article_search_map', 'article_search'].map((table) => [
        table,
        db.prepare('SELECT COUNT(*) AS count FROM ' + table).get().count,
      ]),
    );
    const savedArticles = db
      .prepare('SELECT COUNT(*) AS count FROM articles WHERE saved = 1')
      .get().count;
    const missingSearch = db
      .prepare(
        'SELECT COUNT(*) AS count FROM articles a JOIN feeds f ON f.id = a.feed_id LEFT JOIN article_search_map m ON m.article_id = a.id LEFT JOIN article_search s ON s.rowid = m.fts_rowid WHERE m.fts_rowid IS NULL OR s.rowid IS NULL OR s.article_id != a.id',
      )
      .get().count;
    const orphanSearch = db
      .prepare(
        'SELECT COUNT(*) AS count FROM article_search s LEFT JOIN article_search_map m ON m.fts_rowid = s.rowid LEFT JOIN articles a ON a.id = m.article_id LEFT JOIN feeds f ON f.id = a.feed_id WHERE m.fts_rowid IS NULL OR a.id IS NULL OR f.id IS NULL OR s.article_id != a.id',
      )
      .get().count;
    const orphanMap = db
      .prepare(
        'SELECT COUNT(*) AS count FROM article_search_map m LEFT JOIN articles a ON a.id = m.article_id LEFT JOIN feeds f ON f.id = a.feed_id LEFT JOIN article_search s ON s.rowid = m.fts_rowid WHERE a.id IS NULL OR f.id IS NULL OR s.rowid IS NULL',
      )
      .get().count;
    if (missingSearch > 0 || orphanSearch > 0 || orphanMap > 0 || counts.articles !== counts.article_search || counts.articles !== counts.article_search_map) {
      throw new Error(
        'article_search row parity mismatch: ' +
          JSON.stringify({ articles: counts.articles, article_search_map: counts.article_search_map, article_search: counts.article_search, missingSearch, orphanSearch, orphanMap }),
      );
    }
    const suspectRows = db
      .prepare(
        \"SELECT a.id, a.title, a.author, a.summary, a.content, s.title AS s_title, s.author AS s_author, s.summary AS s_summary, s.content AS s_content FROM articles a JOIN feeds f ON f.id = a.feed_id JOIN article_search_map m ON m.article_id = a.id JOIN article_search s ON s.rowid = m.fts_rowid WHERE (TRIM(COALESCE(a.title, '')) != '' AND TRIM(COALESCE(s.title, '')) = '') OR (TRIM(COALESCE(a.author, '')) != '' AND TRIM(COALESCE(s.author, '')) = '') OR (TRIM(COALESCE(a.summary, '')) != '' AND TRIM(COALESCE(s.summary, '')) = '') OR (TRIM(COALESCE(a.content, '')) != '' AND TRIM(COALESCE(s.content, '')) = '')\",
      )
      .all();
    const blankSearch = suspectRows.filter(
      (row) =>
        (String(row.title ?? '').trim() && !String(row.s_title ?? '').trim()) ||
        (String(row.author ?? '').trim() && !String(row.s_author ?? '').trim()) ||
        (plain(row.summary) && !String(row.s_summary ?? '').trim()) ||
        (plain(row.content) && !String(row.s_content ?? '').trim()),
    );
    if (blankSearch.length > 0) {
      throw new Error('article_search contains blank text for non-empty articles: ' + blankSearch.length);
    }
    const sampleRows = db
      .prepare(
        \"SELECT a.title, a.author, a.summary, a.content FROM articles a JOIN feeds f ON f.id = a.feed_id WHERE TRIM(COALESCE(a.title, '') || COALESCE(a.author, '') || COALESCE(a.summary, '') || COALESCE(a.content, '')) != '' LIMIT 25\",
      )
      .all();
    let sampleToken = null;
    for (const row of sampleRows) {
      const text = [row.title, row.author, plain(row.summary), plain(row.content)].join(' ');
      const match = text.match(/[\p{L}\p{N}]+/u);
      if (match) {
        sampleToken = match[0];
        break;
      }
    }
    const matchQuery = db.prepare(
      'SELECT COUNT(*) AS count FROM article_search JOIN article_search_map m ON m.fts_rowid = article_search.rowid JOIN articles a ON a.id = m.article_id JOIN feeds f ON f.id = a.feed_id WHERE article_search MATCH ?',
    );
    const matchCount = matchQuery.get('\"' + (sampleToken ?? 'healthcheck') + '\"').count;
    if (sampleToken && matchCount < 1) {
      throw new Error('article_search MATCH returned 0 rows for token: ' + sampleToken);
    }
    const tableSet = new Set(
      db.prepare(\"SELECT name FROM sqlite_master WHERE type = 'table'\").pluck().all(),
    );
    const verifiedSecrets = { feeds: 0, webhooks: 0, aiProviders: 0 };
    if (tableSet.has('feeds')) {
      const feedCols = new Set(db.pragma('table_info(feeds)').map((c) => c.name));
      if (feedCols.has('auth_password') || feedCols.has('cookie_header')) {
        const selectFeedCols = ['id'];
        if (feedCols.has('auth_password')) selectFeedCols.push('auth_password');
        if (feedCols.has('cookie_header')) selectFeedCols.push('cookie_header');
        const feedSecretRows = db
          .prepare('SELECT ' + selectFeedCols.join(', ') + ' FROM feeds')
          .all();
        for (const row of feedSecretRows) {
          verifiedSecrets.feeds += verifyPrefixedSecret(row.auth_password, 'feed:' + row.id + ':auth_password');
          verifiedSecrets.feeds += verifyPrefixedSecret(row.cookie_header, 'feed:' + row.id + ':cookie_header');
        }
      }
    }
    if (tableSet.has('webhooks')) {
      const hookCols = new Set(db.pragma('table_info(webhooks)').map((c) => c.name));
      if (hookCols.has('secret') || hookCols.has('headers')) {
        const selectHookCols = ['id'];
        if (hookCols.has('secret')) selectHookCols.push('secret');
        if (hookCols.has('headers')) selectHookCols.push('headers');
        const webhookSecretRows = db
          .prepare('SELECT ' + selectHookCols.join(', ') + ' FROM webhooks')
          .all();
        for (const row of webhookSecretRows) {
          verifiedSecrets.webhooks += verifyPrefixedSecret(row.secret, 'webhook:' + row.id + ':secret');
          verifiedSecrets.webhooks += verifyPrefixedSecret(row.headers, 'webhook:' + row.id + ':headers', true);
        }
      }
    }
    if (tableSet.has('provider_configs')) {
      const providerRows = db
        .prepare(
          \"SELECT id, provider_id, api_key_encrypted, api_key_nonce FROM provider_configs WHERE COALESCE(api_key_encrypted, '') != '' OR COALESCE(api_key_nonce, '') != ''\",
        )
        .all();
      for (const row of providerRows) {
        decryptAesGcm(
          String(row.api_key_encrypted ?? ''),
          String(row.api_key_nonce ?? ''),
          'provider_config:' + row.id + ':' + (row.provider_id ?? 'ai'),
        );
        verifiedSecrets.aiProviders += 1;
      }
    }
    console.log({ dbPath, integrity, schemaVersion, ...counts, savedArticles, verifiedSecrets, matchToken: sampleToken, matchCount });
  } finally {
    db.close();
  }
"
```

After starting the restored container, open `/saved` in a reconnecting browser
session to confirm pre-backup saves re-sync to SQLite and any post-backup
bookmarks remain accessible locally.
To inspect cached briefing windows and history snapshots in `app_settings` as well:

```bash
docker exec -e BACKUP_DB="${BACKUP_DB:-/app/data/feed-me-maybe.db}" feed-me-maybe node --input-type=module -e "import Database from 'better-sqlite3'; const db = new Database(process.env.BACKUP_DB, { readonly: true }); const rows = db.prepare(\"SELECT key, json_valid(value) AS valid_json, updated_at FROM app_settings WHERE key = 'calm_daily_briefing_history' OR key = 'weekly_digest_cache' OR key LIKE 'weekly_digest_cache:%' ORDER BY key\").all(); console.log(rows); db.close();"
```

After restarting the container, sign in from a browser and allow background sync (`GET /api/offline/articles`) to run—or open `/digest` directly—to confirm that IndexedDB `articles`, `savedArticles`, and cached `digests` repopulate from the restored SQLite caches without triggering new AI requests.

> **Warning: External writes require `strip_html`.** Do not `INSERT`, `UPDATE`, or
> `DELETE` rows in `articles` or `feeds` from standalone `sqlite3` CLI sessions,
> Python scripts, or ad-hoc `better-sqlite3` connections unless you register a
> deterministic `strip_html` SQL function first. The FTS5 sync triggers
> (`articles_search_after_insert`, `articles_search_after_update`,
> `articles_search_after_delete`, and `feeds_search_after_update` in
> `src/lib/server/db/migrate.ts`) call `strip_html(...)`, which the server
> registers on startup via `registerDbFunctions()` in `src/lib/server/db/index.ts`.
> External writes without `strip_html` fail with `no such function: strip_html`,
> and registering an empty stub corrupts `article_search` with blank text.

## Backup Best Practices

1. **Back up all three files** (`.db`, `.db-wal`, `.db-shm`) or use the SQLite `.backup` command
2. **Test restores periodically** — a backup you haven't tested is not a backup
3. **Store backups off-host** — copy to a separate machine or cloud storage
4. **Encrypt backups and preserve `APP_SECRET` separately** — the database contains your feed URLs, reading history, and `APP_SECRET`-encrypted feed, webhook, and AI credentials
5. **Keep multiple generations** — retain at least 7 days of daily backups

The poller retains 30 days of app errors, finished feed fetch logs, and
finished feed and article-enrichment jobs. Each feed keeps its latest
fetch log and latest successful fetch for diagnostics. Reader history,
active jobs, and ranking jobs are excluded from this cleanup.
