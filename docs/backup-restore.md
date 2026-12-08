# Backup & Restore

Feed Me Maybe stores all data in a single SQLite database file. Backup and restore are straightforward file operations.

## Database Location

| Deployment              | Path                                                                                           |
| ----------------------- | ---------------------------------------------------------------------------------------------- |
| Local development       | `./data/feed-me-maybe.db`                                                                      |
| Docker (named volume)   | `/app/data/feed-me-maybe.db` inside the container                                              |
| Docker (bind mount)     | The host path you specified                                                                    |
| CapRover / Docker Swarm | `/app/data/feed-me-maybe.db` on the `srv-captain--feed` service's persistent `/app/data` mount |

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
Replace `feed-me-maybe` with the actual container name if it differs. On
CapRover / Docker Swarm (`srv-captain--feed`), do **not** run `docker stop`
because Swarm immediately respawns stopped task containers — use the
`docker service scale` workflow below instead (see
[Deployment Guide](deployment.md)).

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

### CapRover / Docker Swarm (Offline File Copy)

This offline workflow supports a **single-node CapRover Swarm only**. Do not
use it on a multi-node cluster: local `docker ps` sees only this manager's
containers and cannot prove cluster-wide quiescence. It creates a helper
container from the running task's captured mount, then verifies the helper's
`/app/data` mount matches before any file copy. For a service with a different
app name, replace `srv-captain--feed` below (see
[Deployment Guide](deployment.md)).

```bash
set -eu
service=srv-captain--feed
helper_id=''
scaled_down=0
initial_replicas=1
cleanup() {
  if [ -n "$helper_id" ]; then
    docker rm -f "$helper_id" >/dev/null 2>&1 || true
    helper_id=''
  fi
  if [ "$scaled_down" -eq 1 ]; then
    docker service scale "${service}=${initial_replicas}" >/dev/null 2>&1 || true
    scaled_down=0
  fi
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

# Prove this manager is the only ready, active node in the cluster.
swarm_node=$(docker info --format '{{.Swarm.NodeID}}')
test -n "$swarm_node"
test "$(docker node ls -q | wc -l | tr -d '[:space:]')" = 1
test "$(docker node inspect -f '{{.Status.State}} {{.Spec.Availability}} {{.ManagerStatus.Leader}}' "$swarm_node")" = 'ready active true'

# Record the initial replica count before scaling down.
initial_replicas=$(docker service inspect -f '{{if .Spec.Mode.Replicated}}{{.Spec.Mode.Replicated.Replicas}}{{end}}' "$service")
case "$initial_replicas" in
  ''|*[!0-9]*)
    echo "Could not determine replicated replica count for $service" >&2
    exit 1
    ;;
esac

# Capture the one running task and confirm it is on this node.
task_containers=$(docker ps --filter "label=com.docker.swarm.service.name=$service" --format '{{.ID}}')
test -n "$task_containers"
test "$(printf '%s\n' "$task_containers" | wc -l | tr -d '[:space:]')" = 1
task_container=$task_containers
task_node=$(docker inspect -f '{{index .Config.Labels "com.docker.swarm.node.id"}}' "$task_container")
test "$task_node" = "$swarm_node"

# Capture the actual mount and create a holder before the task exits.
task_data_mount=$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/app/data"}}{{printf "%s|%s|%s|%t" .Type .Name .Source .RW}}{{end}}{{end}}' "$task_container")
test -n "$task_data_mount"
backup_dir="$(pwd)/backups/feed-me-maybe-$(date +%Y%m%d-%H%M%S)"
mkdir -p "$backup_dir"
helper_name="feed-data-helper-$$"
helper_id=$(docker create --name "$helper_name" --volumes-from "$task_container" -v "$backup_dir:/backup" alpine sleep infinity)

scaled_down=1
docker service scale "${service}=0"
test "$(docker info --format '{{.Swarm.NodeID}}')" = "$swarm_node"
test "$(docker node ls -q | wc -l | tr -d '[:space:]')" = 1
test -z "$(docker ps -q --filter "label=com.docker.swarm.service.name=$service")"
docker start "$helper_id" >/dev/null
helper_data_mount=$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/app/data"}}{{printf "%s|%s|%s|%t" .Type .Name .Source .RW}}{{end}}{{end}}' "$helper_id")
test "$helper_data_mount" = "$task_data_mount"

docker exec "$helper_id" sh -ec 'test -s /app/data/feed-me-maybe.db; cp -a /app/data/. /backup/'
docker rm -f "$helper_id" >/dev/null
helper_id=''
docker service scale "${service}=${initial_replicas}"
scaled_down=0
```

### Method 3: SQLite Online Backup (No Downtime)

Use the SQLite backup API through the app's installed `better-sqlite3` package
to perform an online backup without stopping the container. The runtime image
does not include the `sqlite3` command-line program. Each invocation uses its
own staging directory. The staged copy switches to `journal_mode = DELETE`
so the resulting standalone snapshot can be verified from a read-only mount.

Save the following as `backup-feed-me-maybe.sh` and run
`sh backup-feed-me-maybe.sh ./backups`. Set `CONTAINER` if your container has a
different name (on CapRover Swarm, pass
`CONTAINER=$(docker ps -q --filter label=com.docker.swarm.service.name=srv-captain--feed | head -n 1)`).

```sh
#!/bin/sh
set -eu

container=${CONTAINER:-feed-me-maybe}
backup_dir=${1:-.}
mkdir -p "$backup_dir"
timestamp=$(date +%Y%m%d-%H%M%S)
local_stage=$(mktemp "$backup_dir/.feed-me-maybe.XXXXXXXX")
remote_stage=''
cleanup() {
  if [ -n "$local_stage" ]; then
    rm -f -- "$local_stage"
  fi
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
# Publish only a complete snapshot without clobbering existing backups.
# Select a unique suffix on same-second runs and fall back to a non-clobbering
# move when the target mount (e.g. SMB, FUSE, or exFAT) rejects hard links.
suffix=0
while :; do
  if [ "$suffix" -eq 0 ]; then
    destination="$backup_dir/feed-me-maybe-$timestamp.db"
  else
    destination="$backup_dir/feed-me-maybe-$timestamp-$suffix.db"
  fi
  if ln "$local_stage" "$destination" 2>/dev/null; then
    break
  fi
  if [ ! -e "$destination" ] && [ ! -L "$destination" ]; then
    if (set -C; : > "$destination") 2>/dev/null; then
      if mv -f -- "$local_stage" "$destination"; then
        local_stage=''
        break
      fi
      rm -f -- "$destination"
      echo "Could not publish backup at $destination" >&2
      exit 1
    fi
    if [ ! -e "$destination" ] && [ ! -L "$destination" ]; then
      echo "Could not publish backup at $destination" >&2
      exit 1
    fi
  fi
  suffix=$((suffix + 1))
done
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
the restore completes. The next two subsections target standalone Docker
containers. On CapRover, use only the single-node Swarm workflow below; do not
run `docker stop` on a task container because Swarm immediately respawns it.
Keep a separate copy of the current database and any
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

### CapRover / Docker Swarm

This offline restore supports a **single-node CapRover Swarm only**. Point
`restore_source` (or pass it as `$1`) to either an offline file-copy backup
directory (preserving any companion `feed-me-maybe.db-wal`) or a standalone
`.db` snapshot from Method 3. The preflight proves this manager is the sole
ready, active node, records the initial replica count, and resolves `/app/data`
from the running task, a stopped task container, or the service's mount spec so
recovery still works when the service is stopped or crash-looping. After scaling
the service to zero, the local running container check is therefore
cluster-wide, and restore proceeds only after the helper's `/app/data` mount
matches the resolved mount. An exit trap removes any helper container and
restores the prior replica count if a command fails mid-run. Do not use this
workflow on a multi-node cluster. Replace `srv-captain--feed` if the CapRover
app name differs from `feed`.

```bash
# Capture and check the sole manager and /app/data mount before scaling down.
set -eu
service=srv-captain--feed
restore_source=${1:-"$(pwd)/backups/feed-me-maybe-20250101-120000"}
helper_id=''
scaled_down=0
initial_replicas=1
cleanup() {
  if [ -n "$helper_id" ]; then
    docker rm -f "$helper_id" >/dev/null 2>&1 || true
    helper_id=''
  fi
  if [ "$scaled_down" -eq 1 ]; then
    docker service scale "${service}=${initial_replicas}" >/dev/null 2>&1 || true
    scaled_down=0
  fi
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

# Accept either a backup directory or a standalone .db file.
if [ -d "$restore_source" ]; then
  restore_source=$(cd "$restore_source" && pwd)
  test -s "$restore_source/feed-me-maybe.db"
  restore_mount="${restore_source}:/source:ro"
else
  test -f "$restore_source"
  test -s "$restore_source"
  restore_dir=$(cd "$(dirname "$restore_source")" && pwd)
  restore_source="${restore_dir}/$(basename "$restore_source")"
  restore_mount="${restore_source}:/backup.db:ro"
fi

# Prove this manager is the only ready, active node in the cluster.
swarm_node=$(docker info --format '{{.Swarm.NodeID}}')
test -n "$swarm_node"
test "$(docker node ls -q | wc -l | tr -d '[:space:]')" = 1
test "$(docker node inspect -f '{{.Status.State}} {{.Spec.Availability}} {{.ManagerStatus.Leader}}' "$swarm_node")" = 'ready active true'

# Record the initial replica count before scaling down.
initial_replicas=$(docker service inspect -f '{{if .Spec.Mode.Replicated}}{{.Spec.Mode.Replicated.Replicas}}{{end}}' "$service")
case "$initial_replicas" in
  ''|*[!0-9]*)
    echo "Could not determine replicated replica count for $service" >&2
    exit 1
    ;;
esac

# Resolve /app/data from a running task, a stopped task, or the service spec.
task_containers=$(docker ps --filter "label=com.docker.swarm.service.name=$service" --format '{{.ID}}')
task_container=''
if [ -n "$task_containers" ]; then
  test "$(printf '%s\n' "$task_containers" | wc -l | tr -d '[:space:]')" = 1
  task_container=$task_containers
else
  stopped_tasks=$(docker ps -a --filter "label=com.docker.swarm.service.name=$service" --format '{{.ID}}')
  task_container=$(printf '%s\n' "$stopped_tasks" | head -n 1)
fi

helper_name="feed-data-helper-$$"
if [ -n "$task_container" ]; then
  task_node=$(docker inspect -f '{{index .Config.Labels "com.docker.swarm.node.id"}}' "$task_container")
  test "$task_node" = "$swarm_node"
  task_data_mount=$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/app/data"}}{{printf "%s|%s|%s|%t" .Type .Name .Source .RW}}{{end}}{{end}}' "$task_container")
  test -n "$task_data_mount"
  helper_id=$(docker create --name "$helper_name" --volumes-from "$task_container" -v "$restore_mount" alpine sleep infinity)
else
  service_mount=$(docker service inspect -f '{{range .Spec.TaskTemplate.ContainerSpec.Mounts}}{{if eq .Target "/app/data"}}{{printf "%s|%s|%t" .Type .Source .ReadOnly}}{{end}}{{end}}' "$service")
  test -n "$service_mount"
  mount_type=${service_mount%%|*}
  mount_rest=${service_mount#*|}
  mount_source=${mount_rest%%|*}
  mount_ro=${mount_rest#*|}
  test -n "$mount_source"
  test "$mount_ro" = false
  case "$mount_type" in
    volume)
      volume_mountpoint=$(docker volume inspect -f '{{.Mountpoint}}' "$mount_source")
      test -n "$volume_mountpoint"
      task_data_mount="volume|${mount_source}|${volume_mountpoint}|true"
      ;;
    bind)
      task_data_mount="bind||${mount_source}|true"
      ;;
    *)
      echo "Unsupported /app/data mount type: $mount_type" >&2
      exit 1
      ;;
  esac
  helper_id=$(docker create --name "$helper_name" --mount "type=${mount_type},source=${mount_source},target=/app/data" -v "$restore_mount" alpine sleep infinity)
fi

scaled_down=1
docker service scale "${service}=0"
test "$(docker info --format '{{.Swarm.NodeID}}')" = "$swarm_node"
test "$(docker node ls -q | wc -l | tr -d '[:space:]')" = 1
test -z "$(docker ps -q --filter "label=com.docker.swarm.service.name=$service")"
docker start "$helper_id" >/dev/null
helper_data_mount=$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/app/data"}}{{printf "%s|%s|%s|%t" .Type .Name .Source .RW}}{{end}}{{end}}' "$helper_id")
test "$helper_data_mount" = "$task_data_mount"

docker exec "$helper_id" sh -ec 'mkdir -p /app/data
    if [ -d /source ]; then
      test -s /source/feed-me-maybe.db
      cp /source/feed-me-maybe.db /app/data/feed-me-maybe.db.restore
      rm -f /app/data/feed-me-maybe.db-wal /app/data/feed-me-maybe.db-shm
      mv /app/data/feed-me-maybe.db.restore /app/data/feed-me-maybe.db
      if [ -f /source/feed-me-maybe.db-wal ]; then
        cp /source/feed-me-maybe.db-wal /app/data/feed-me-maybe.db-wal
      fi
    else
      test -s /backup.db
      cp /backup.db /app/data/feed-me-maybe.db.restore
      rm -f /app/data/feed-me-maybe.db-wal /app/data/feed-me-maybe.db-shm
      mv /app/data/feed-me-maybe.db.restore /app/data/feed-me-maybe.db
    fi
    chown -hR 1000:1000 /app/data'

docker rm -f "$helper_id" >/dev/null
helper_id=''
if [ "$initial_replicas" -gt 0 ]; then
  docker service scale "${service}=${initial_replicas}"
else
  docker service scale "${service}=1"
fi
scaled_down=0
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

Authenticated browsers cache a bounded private library (`feed-me-maybe-offline`, capped at `150` unread articles, `100` saved articles, `50` history articles, `100` recovery articles, and `8` digests per account) alongside an offline mutation outbox. When you restore an earlier SQLite snapshot and existing browser sessions reconnect, clients reconcile local IndexedDB state automatically using the server's clean `serverStateAt` watermark (which ignores background feed-poll and full-text crawl `updated_at` writes on saved articles), persistent `state_lineage_id` in `app_settings`, monotonic `serverRevision`, and verified `article_state_history` operation anchors (`X-Offline-State-Anchor` / `stateHistoryAnchor`) across `GET /api/offline/articles`, batched `POST /api/offline/articles` full-text backfills for `>30 KB` crawled bodies, `/saved` (including full `savedArticleIds` reconciliation on paginated Page 1 loads with `26+` bookmarks), Service Worker Background Sync, reader opens, triage/recovery undo, `/recovery` restores, and `static/offline.js` fallback replay:

- **Pre-backup articles saved after the backup**: When `serverStateAt` or `serverRevision` regresses within a lineage, `state_lineage_id` changes, the browser's last confirmed `article_state_history` anchor is missing on the server (including after startup polls or writes from another browser session), a mutation route observes a pre-write rollback before advancing SQLite state, or a queued `save` mutation receives HTTP `404` (including during Background Sync when no reader tab is open), the client latches rollback state, refreshes the full server bookmark set (`savedArticleIds`), and re-queues `save` mutations for cached bookmarks missing from the restored server state. Because those pre-backup article rows still exist in SQLite, replaying `POST /api/interactions` restores `saved = 1` on the server automatically.
- **Post-backup articles saved after the backup**: Bookmarks and cached full-text HTML bodies for articles ingested after the backup was taken are protected in IndexedDB instead of being evicted by the older server snapshot or dropped after the `60`-second online-save retention window on paginated `/saved` views. They remain readable on `/saved` as local bookmarks while their `save` mutations stay queued in the outbox.
- **Automatic re-sync on feed polling**: Article IDs are derived deterministically from `feed_id` plus item GUID, link, or title (`generateArticleId`). When subsequent feed polls re-ingest post-backup items still present in upstream RSS/Atom feeds, the queued `save` mutations match the regenerated article IDs and sync `saved = 1` back to SQLite automatically.
- **Local-only retention for aged-out RSS items**: For security, the server never accepts client-uploaded article HTML. If a post-backup bookmarked item has already aged out of its upstream feed, its title, metadata, and cached full-text body remain available locally in that browser's IndexedDB cache (within the `100`-saved-article limit) until unsaved or until browser site data/sign-out clears private offline storage.
- **Normal forward sync**: When `serverStateAt` advances or stays equal within the same `state_lineage_id` and the client's confirmed history anchor remains valid, server-side `unsave` updates remain authoritative and remove stale cached bookmarks as usual.

## Verifying a Backup

After restoring, run the verification command below to check SQLite integrity,
schema migration version, core and saved-article counts, encrypted credential
decryption (`feeds`, `webhooks`, and `provider_configs`, requiring a
32+-character `APP_SECRET` in the container environment only when stored
ciphertexts exist), and `article_search` FTS5 parity and query health inside a
single `BEGIN DEFERRED` read transaction against `/app/data/feed-me-maybe.db`
(on CapRover Swarm, replace `feed-me-maybe` with
`"$(docker ps -q --filter label=com.docker.swarm.service.name=srv-captain--feed | head -n 1)"`)
— never run destructive checks against a live production database or rotate
`APP_SECRET` during verification.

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
  const NAMED_HTML_ENTITIES = {
    amp: '&',
    apos: \"'\",
    gt: '>',
    hellip: '\u2026',
    ldquo: '\u201c',
    lsquo: '\u2018',
    lt: '<',
    mdash: '\u2014',
    nbsp: ' ',
    ndash: '\u2013',
    quot: '\"',
    rdquo: '\u201d',
    rsquo: '\u2019',
  };
  const decodeHtmlEntities = (value) => {
    if (!value.includes('&')) return value;
    return value.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (match, entity) => {
      const lower = entity.toLowerCase();
      if (lower in NAMED_HTML_ENTITIES) return NAMED_HTML_ENTITIES[lower];
      if (lower.startsWith('#x')) {
        const code = Number.parseInt(lower.slice(2), 16);
        return Number.isInteger(code) && code > 0 && code <= 0x10ffff
          ? String.fromCodePoint(code)
          : match;
      }
      if (lower.startsWith('#')) {
        const code = Number.parseInt(lower.slice(1), 10);
        return Number.isInteger(code) && code > 0 && code <= 0x10ffff
          ? String.fromCodePoint(code)
          : match;
      }
      return match;
    });
  };
  const isAsciiAlpha = (c) => (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a);
  const isTagNameCont = (c) => isAsciiAlpha(c) || (c >= 0x30 && c <= 0x39) || c === 0x2d || c === 0x5f || c === 0x3a;
  const isAsciiWs = (c) => c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0c || c === 0x0d;
  const matchesAsciiWord = (src, off, word) => {
    if (off + word.length > src.length) return false;
    for (let i = 0; i < word.length; i++) {
      if ((src.charCodeAt(off + i) | 32) !== word.charCodeAt(i)) return false;
    }
    return true;
  };
  const findRawTagEnd = (src, from) => {
    let quote = 0;
    for (let i = from; i < src.length; i++) {
      const ch = src.charCodeAt(i);
      if (quote !== 0) {
        if (ch === quote) quote = 0;
        continue;
      }
      if (ch === 0x3e) return i;
      if (ch === 0x22 || ch === 0x27) quote = ch;
    }
    return -1;
  };
  const isSelfClosingTagEnd = (src, attrStart, tagEnd) => {
    let pos = tagEnd - 1;
    while (pos >= attrStart && isAsciiWs(src.charCodeAt(pos))) pos--;
    return pos >= attrStart && src.charCodeAt(pos) === 0x2f;
  };
  const findRawTextCloseEnd = (src, from, tag) => {
    let pos = from;
    while (pos < src.length) {
      const closeIdx = src.indexOf('</', pos);
      if (closeIdx === -1) return -1;
      const nameStart = closeIdx + 2;
      if (!matchesAsciiWord(src, nameStart, tag)) {
        pos = nameStart;
        continue;
      }
      let after = nameStart + tag.length;
      while (after < src.length && isAsciiWs(src.charCodeAt(after))) after++;
      if (after >= src.length) return -1;
      if (src.charCodeAt(after) === 0x3e) return after + 1;
      pos = after;
    }
    return -1;
  };
  const stripHtml = (raw) => {
    const value = String(raw ?? '');
    let firstLt = value.indexOf('<');
    if (firstLt === -1) return decodeHtmlEntities(value).replace(/\s+/g, ' ').trim();
    const chunks = [];
    let textStart = 0;
    let scanPos = firstLt;
    while (scanPos < value.length) {
      const lt = firstLt !== -1 ? firstLt : value.indexOf('<', scanPos);
      firstLt = -1;
      if (lt === -1 || lt + 1 >= value.length) break;
      if (value.startsWith('<!--', lt)) {
        if (lt > textStart) chunks.push(value.slice(textStart, lt));
        chunks.push(' ');
        if (value.charCodeAt(lt + 4) === 0x3e) {
          textStart = lt + 5;
          scanPos = textStart;
          continue;
        }
        if (value.charCodeAt(lt + 4) === 0x2d && value.charCodeAt(lt + 5) === 0x3e) {
          textStart = lt + 6;
          scanPos = textStart;
          continue;
        }
        const commentEnd = value.indexOf('-->', lt + 4);
        if (commentEnd === -1) {
          textStart = value.length;
          break;
        }
        textStart = commentEnd + 3;
        scanPos = textStart;
        continue;
      }
      if (matchesAsciiWord(value, lt + 1, 'script') && !isTagNameCont(value.charCodeAt(lt + 7))) {
        if (lt > textStart) chunks.push(value.slice(textStart, lt));
        chunks.push(' ');
        const tagEnd = findRawTagEnd(value, lt + 7);
        if (tagEnd === -1) {
          textStart = value.length;
          break;
        }
        if (isSelfClosingTagEnd(value, lt + 7, tagEnd)) {
          textStart = tagEnd + 1;
          scanPos = textStart;
          continue;
        }
        const closeEnd = findRawTextCloseEnd(value, tagEnd + 1, 'script');
        if (closeEnd === -1) {
          textStart = value.length;
          break;
        }
        textStart = closeEnd;
        scanPos = textStart;
        continue;
      }
      if (matchesAsciiWord(value, lt + 1, 'style') && !isTagNameCont(value.charCodeAt(lt + 6))) {
        if (lt > textStart) chunks.push(value.slice(textStart, lt));
        chunks.push(' ');
        const tagEnd = findRawTagEnd(value, lt + 6);
        if (tagEnd === -1) {
          textStart = value.length;
          break;
        }
        if (isSelfClosingTagEnd(value, lt + 6, tagEnd)) {
          textStart = tagEnd + 1;
          scanPos = textStart;
          continue;
        }
        const closeEnd = findRawTextCloseEnd(value, tagEnd + 1, 'style');
        if (closeEnd === -1) {
          textStart = value.length;
          break;
        }
        textStart = closeEnd;
        scanPos = textStart;
        continue;
      }
      const c1 = value.charCodeAt(lt + 1);
      const tagNameChar = c1 === 0x2f ? value.charCodeAt(lt + 2) : c1;
      if (isAsciiAlpha(tagNameChar) || tagNameChar === 0x21) {
        if (lt > textStart) chunks.push(value.slice(textStart, lt));
        chunks.push(' ');
        const tagEnd = findRawTagEnd(value, c1 === 0x2f ? lt + 3 : lt + 2);
        if (tagEnd === -1) {
          textStart = value.length;
          break;
        }
        textStart = tagEnd + 1;
        scanPos = textStart;
        continue;
      }
      scanPos = lt + 1;
    }
    if (textStart < value.length) chunks.push(value.slice(textStart));
    const withoutTags = chunks.length === 1 ? chunks[0] : chunks.join('');
    return decodeHtmlEntities(withoutTags).replace(/\s+/g, ' ').trim();
  };
  const db = new Database(dbPath, { readonly: true });
  db.function('strip_html', { deterministic: true }, (value) =>
    typeof value === 'string' ? stripHtml(value) : '',
  );
  try {
    db.exec('BEGIN DEFERRED');
    const integrity = db.pragma('integrity_check', { simple: true });
    if (integrity !== 'ok') {
      throw new Error('SQLite integrity_check failed: ' + JSON.stringify(integrity));
    }
    const expectedMigrationVersions = [
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20,
      21, 22, 23, 24, 156, 162, 172, 222, 223, 224, 225, 226, 227, 228,
    ];
    const schemaMigrationCount = db
      .prepare('SELECT COUNT(*) AS count FROM schema_migrations')
      .get().count;
    const appliedMigrationVersions = db
      .prepare('SELECT version FROM schema_migrations ORDER BY version')
      .pluck()
      .all();
    const schemaVersion = appliedMigrationVersions.at(-1) ?? null;
    const appliedVersionSet = new Set(appliedMigrationVersions);
    const missingMigrations =
      schemaVersion === null
        ? expectedMigrationVersions
        : expectedMigrationVersions.filter(
            (version) => version <= schemaVersion && !appliedVersionSet.has(version),
          );
    if (
      schemaMigrationCount === 0 ||
      schemaMigrationCount !== appliedMigrationVersions.length ||
      missingMigrations.length > 0
    ) {
      throw new Error(
        'schema_migrations verification failed: ' +
          JSON.stringify({ schemaVersion, schemaMigrationCount, missingMigrations }),
      );
    }
    const counts = Object.fromEntries(
      ['feeds', 'articles', 'sessions', 'article_search_map', 'article_search'].map((table) => [
        table,
        db.prepare('SELECT COUNT(*) AS count FROM ' + table).get().count,
      ]),
    );
    const activeArticles = db
      .prepare('SELECT COUNT(*) AS count FROM articles a JOIN feeds f ON f.id = a.feed_id')
      .get().count;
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
    if (missingSearch > 0 || orphanSearch > 0 || orphanMap > 0 || activeArticles !== counts.article_search || activeArticles !== counts.article_search_map) {
      throw new Error(
        'article_search row parity mismatch: ' +
          JSON.stringify({ articles: counts.articles, activeArticles, article_search_map: counts.article_search_map, article_search: counts.article_search, missingSearch, orphanSearch, orphanMap }),
      );
    }
    const blankSearch = db
      .prepare(
        \"SELECT COUNT(*) AS count FROM articles a JOIN feeds f ON f.id = a.feed_id JOIN article_search_map m ON m.article_id = a.id JOIN article_search s ON s.rowid = m.fts_rowid WHERE (strip_html(COALESCE(a.title, '')) != '' AND TRIM(COALESCE(s.title, '')) = '') OR (TRIM(COALESCE(a.author, '')) != '' AND TRIM(COALESCE(s.author, '')) = '') OR (strip_html(COALESCE(a.summary, '')) != '' AND TRIM(COALESCE(s.summary, '')) = '') OR (strip_html(COALESCE(a.content, '')) != '' AND TRIM(COALESCE(s.content, '')) = '')\",
      )
      .get().count;
    if (blankSearch > 0) {
      throw new Error('article_search contains blank text for non-empty articles: ' + blankSearch);
    }
    const strippedMismatch = db
      .prepare(
        \"SELECT COUNT(*) AS count FROM articles a JOIN feeds f ON f.id = a.feed_id JOIN article_search_map m ON m.article_id = a.id JOIN article_search s ON s.rowid = m.fts_rowid WHERE COALESCE(s.title, '') != strip_html(COALESCE(a.title, '')) OR COALESCE(s.author, '') != COALESCE(a.author, '') OR COALESCE(s.summary, '') != strip_html(COALESCE(a.summary, '')) OR COALESCE(s.content, '') != strip_html(COALESCE(a.content, ''))\",
      )
      .get().count;
    if (strippedMismatch > 0) {
      throw new Error('article_search stripped text mismatch: ' + strippedMismatch);
    }
    const sampleRows = db
      .prepare(
        \"SELECT a.title, a.author, a.summary, a.content FROM articles a JOIN feeds f ON f.id = a.feed_id WHERE TRIM(strip_html(COALESCE(a.title, '')) || COALESCE(a.author, '') || strip_html(COALESCE(a.summary, '')) || strip_html(COALESCE(a.content, ''))) != '' LIMIT 25\",
      )
      .all();
    let sampleToken = null;
    for (const row of sampleRows) {
      const text = [stripHtml(row.title), row.author, stripHtml(row.summary), stripHtml(row.content)].join(' ');
      const match = text.match(/[\p{L}\p{N}][\p{L}\p{N}\p{M}]*/u);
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
    const appSecret = process.env.APP_SECRET ?? '';
    let secretKey = null;
    const requireSecretKey = () => {
      if (!secretKey) {
        if (appSecret.length < 32) {
          throw new Error('APP_SECRET must be set to at least 32 characters in the container environment to verify encrypted credentials');
        }
        secretKey = crypto.createHash('sha256').update(appSecret).digest();
      }
      return secretKey;
    };
    const decryptAesGcm = (encryptedHex, nonceHex, label) => {
      const key = requireSecretKey();
      try {
        if (!encryptedHex || !nonceHex || nonceHex.length !== 24 || encryptedHex.length <= 32 || encryptedHex.length % 2 !== 0) {
          throw new Error('malformed ciphertext');
        }
        const nonce = Buffer.from(nonceHex, 'hex');
        const authTag = Buffer.from(encryptedHex.slice(-32), 'hex');
        const ciphertext = encryptedHex.slice(0, -32);
        const decipher = crypto.createDecipheriv('aes-256-gcm', key, nonce);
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
      requireSecretKey();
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
    db.exec('COMMIT');
    console.log({ dbPath, integrity, schemaVersion, schemaMigrationCount, ...counts, activeArticles, savedArticles, verifiedSecrets, matchToken: sampleToken, matchCount });
  } catch (error) {
    if (db.inTransaction) {
      db.exec('ROLLBACK');
    }
    throw error;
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

After restarting the container, sign in from a browser and allow background sync (`GET /api/offline/articles`, plus batched `POST /api/offline/articles` full-text body backfills for `>30 KB` crawled articles) to run—or open `/digest` directly—to confirm that IndexedDB `articles`, `savedArticles`, `historyArticles`, `recoveryArticles`, and cached `digests` repopulate from the restored SQLite caches without triggering new AI requests.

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

The poller retains 30 days of app errors, finished feed fetch logs,
finished webhook deliveries, and finished `feed_fetch`, `article_crawl`,
`ai_process`, `webhook_deliver`, and `jev_process` jobs. Each feed keeps its
latest fetch log and latest successful fetch, and each webhook keeps its
latest terminal delivery and latest delivered event for diagnostics. Across
the 30-day job cleanup window, `jobs` preserves at most one newest non-skipped
`article_crawl` tombstone (plus any verified archive snapshot) and one newest
`ai_process` tombstone (for truncation or `aiBackfillRecovery` failures, or
articles without `article_ai_metadata`) per active unread or saved article,
along with `jev_process` backfill and backfill-recovery tombstones while an
article remains unscored. Reader history and active (`queued` or `processing`)
jobs are excluded from this cleanup.
