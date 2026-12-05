import type Database from 'better-sqlite3';
import { getDb } from '#lib/server/db/index.ts';

const STATE_REVISION_SETTING = 'state_revision';

function parseRevision(value: unknown): number {
  const parsed = Number(value ?? 0);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
}

export type StateSnapshot = {
  snapshotAt: number;
  revision: number;
  historyWatermark: number;
  interactionWatermark: number;
};

function readSnapshotRow(db: Database.Database): {
  revision: number;
  historyWatermark: number;
  interactionWatermark: number;
} {
  const row = db
    .prepare(
      `SELECT
         COALESCE((SELECT CAST(value AS INTEGER) FROM app_settings WHERE key = ?), 0) AS stored_rev,
         COALESCE((SELECT MAX(rowid) FROM article_state_history), 0) AS max_ash_rowid,
         COALESCE((SELECT MAX(rowid) FROM user_interactions), 0) AS max_ui_rowid`,
    )
    .get(STATE_REVISION_SETTING) as
    | {
        stored_rev: number | null;
        max_ash_rowid: number | null;
        max_ui_rowid: number | null;
      }
    | undefined;
  const historyWatermark = parseRevision(row?.max_ash_rowid);
  const interactionWatermark = parseRevision(row?.max_ui_rowid);
  const revision = Math.max(
    parseRevision(row?.stored_rev),
    historyWatermark + interactionWatermark,
  );
  return {
    revision,
    historyWatermark,
    interactionWatermark,
  };
}

/**
 * Captures a consistent server state snapshot (`snapshotAt`, monotonic
 * `state_revision`, and current `article_state_history` / `user_interactions`
 * rowid watermarks) so live, saved, and history cursors stay revision-bound.
 */
export function captureStateSnapshot(
  db: Database.Database = getDb(),
  snapshotAt = Date.now(),
): StateSnapshot {
  const state = readSnapshotRow(db);
  return {
    snapshotAt,
    ...state,
  };
}

/**
 * Returns the monotonic server-side article-state revision counter so client
 * bookmark/triage guards and server snapshots compare values in one domain.
 */
export function getServerStateRevision(
  db: Database.Database = getDb(),
): number {
  return readSnapshotRow(db).revision;
}

export function bumpServerStateRevision(
  db: Database.Database = getDb(),
  now = Date.now(),
): number {
  const nextRevision = readSnapshotRow(db).revision + 1;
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
