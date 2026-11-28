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
does not include the `sqlite3` command-line program.

```bash
# Perform the online backup inside the running container
docker exec feed-me-maybe node --input-type=module -e "import Database from 'better-sqlite3'; const db = new Database('/app/data/feed-me-maybe.db', { readonly: true }); await db.backup('/tmp/feed-me-maybe.backup.db'); db.close();"

# Copy the backup out of the container
docker cp feed-me-maybe:/tmp/feed-me-maybe.backup.db ./feed-me-maybe-$(date +%Y%m%d).db
docker exec feed-me-maybe rm -f /tmp/feed-me-maybe.backup.db
```

### Method 4: Automated Cron Backup

Add a cron job to back up the database daily:

```bash
# Edit crontab
crontab -e

# Add this line (daily backup at 2 AM)
0 2 * * * docker exec feed-me-maybe node --input-type=module -e "import Database from 'better-sqlite3'; const db = new Database('/app/data/feed-me-maybe.db', { readonly: true }); await db.backup('/tmp/feed-me-maybe.backup.db'); db.close();" && docker cp feed-me-maybe:/tmp/feed-me-maybe.backup.db /backups/feed-me-maybe-$(date +\%Y\%m\%d).db && docker exec feed-me-maybe rm -f /tmp/feed-me-maybe.backup.db && find /backups -name "feed-me-maybe-*.db" -mtime +30 -delete
```

This keeps 30 days of backups and removes older ones automatically.

## Restore Procedure

Stop every process using the destination database and keep it stopped until
the restore completes. Keep a separate copy of the current database and any
matching WAL file before replacing them. A WAL is part of its original
database snapshot and must never be reused with a standalone backup. The
restore commands set ownership to UID and GID 1000 for the standard image’s
`node` user. Adjust those IDs if you run the container with a custom user.

### From File Copy

```bash
# Stop the container
docker stop feed-me-maybe

# Copy the backup into the volume
docker run --rm \
  --volumes-from feed-me-maybe \
  -v "$(pwd)/backups/feed-me-maybe-20250101:/source:ro" \
  alpine sh -ec 'test -s /source/feed-me-maybe.db
    cp /source/feed-me-maybe.db /app/data/feed-me-maybe.db.restore
    rm -f /app/data/feed-me-maybe.db-wal /app/data/feed-me-maybe.db-shm
    mv /app/data/feed-me-maybe.db.restore /app/data/feed-me-maybe.db
    if [ -f /source/feed-me-maybe.db-wal ]; then
      cp /source/feed-me-maybe.db-wal /app/data/feed-me-maybe.db-wal
    fi
    chown 1000:1000 /app/data/feed-me-maybe.db*'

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
    cp /backup.db /app/data/feed-me-maybe.db.restore
    rm -f /app/data/feed-me-maybe.db-wal /app/data/feed-me-maybe.db-shm
    mv /app/data/feed-me-maybe.db.restore /app/data/feed-me-maybe.db
    chown 1000:1000 /app/data/feed-me-maybe.db'

# Start the container
docker start feed-me-maybe
```

The database backup does not contain `APP_SECRET`. Restore the same `APP_SECRET`
used when the database was backed up so encrypted AI provider and webhook
credentials remain readable.

### From Local Development

```bash
# Stop the dev server (Ctrl+C)

# Restore from backup
cp /path/to/backup/feed-me-maybe-20250101.db ./data/feed-me-maybe.db

# Remove stale WAL/SHM files
rm -f ./data/feed-me-maybe.db-wal ./data/feed-me-maybe.db-shm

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

Test backup files against a disposable copy in `/tmp` before or after a restore—never run destructive checks against a live production database or rotate `APP_SECRET` during verification:

```bash
# Copy the backup to a disposable path first (inside the container or locally)
docker cp ./feed-me-maybe-20250101.db feed-me-maybe:/tmp/verify-restore.db

# Check SQLite integrity, schema version, and core counts on the disposable copy
docker exec feed-me-maybe node --input-type=module -e "
import Database from 'better-sqlite3';
const db = new Database('/tmp/verify-restore.db', { readonly: true });
console.log('integrity:', db.pragma('integrity_check'));
console.log('migrations:', db.prepare('SELECT MAX(version) AS version FROM schema_migrations').get());
for (const table of ['feeds', 'articles', 'sessions']) {
  console.log(table + ':', db.prepare('SELECT COUNT(*) AS count FROM ' + table).get().count);
}
console.log('saved_articles:', db.prepare('SELECT COUNT(*) AS count FROM articles WHERE saved = 1').get().count);
db.close();
"
# Expected integrity result: [{ integrity_check: 'ok' }]

# Clean up the disposable verification copy
docker exec feed-me-maybe rm -f /tmp/verify-restore.db
```

After starting the restored container, you can also run the same read-only integrity check against `/app/data/feed-me-maybe.db` and open `/saved` in a reconnecting browser session to confirm pre-backup saves re-sync and any post-backup bookmarks remain accessible locally.

## Backup Best Practices

1. **Back up all three files** (`.db`, `.db-wal`, `.db-shm`) or use the SQLite `.backup` command
2. **Test restores periodically** — a backup you haven't tested is not a backup
3. **Store backups off-host** — copy to a separate machine or cloud storage
4. **Encrypt backups** — the database contains your feed URLs and reading history
5. **Keep multiple generations** — retain at least 7 days of daily backups

The poller retains 30 days of app errors, finished feed fetch logs, and
finished feed and article-enrichment jobs. Each feed keeps its latest
fetch log and latest successful fetch for diagnostics. Reader history,
active jobs, and ranking jobs are excluded from this cleanup.
