import type Database from 'better-sqlite3';
import { getDb } from '#lib/server/db/index.ts';

const STATE_REVISION_SETTING = 'state_revision';

function parseRevision(value: unknown): number {
  const parsed = Number(value ?? 0);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
}

function computeFloorRevision(db: Database.Database): number {
  const row = db
    .prepare(
      `SELECT
         COALESCE((SELECT CAST(value AS INTEGER) FROM app_settings WHERE key = ?), 0) AS stored_rev,
         COALESCE((SELECT MAX(rowid) FROM article_state_history), 0) +
         COALESCE((SELECT MAX(rowid) FROM user_interactions), 0) AS table_floor`,
    )
    .get(STATE_REVISION_SETTING) as
    { stored_rev: number | null; table_floor: number | null } | undefined;
  return Math.max(
    parseRevision(row?.stored_rev),
    parseRevision(row?.table_floor),
  );
}

/**
 * Returns the monotonic server-side article-state revision counter so client
 * bookmark/triage guards and server snapshots compare values in one domain.
 */
export function getServerStateRevision(
  db: Database.Database = getDb(),
): number {
  return computeFloorRevision(db);
}

export function bumpServerStateRevision(
  db: Database.Database = getDb(),
  now = Date.now(),
): number {
  const nextRevision = computeFloorRevision(db) + 1;
  db.prepare(
    `INSERT INTO app_settings (key, value, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET
       value = CAST(
         MAX(
           CAST(COALESCE(app_settings.value, '0') AS INTEGER),
           CAST(excluded.value AS INTEGER)
         ) AS TEXT
       ),
       updated_at = excluded.updated_at`,
  ).run(STATE_REVISION_SETTING, String(nextRevision), now);
  return nextRevision;
}
