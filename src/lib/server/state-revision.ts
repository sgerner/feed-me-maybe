import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import { getDb } from '#lib/server/db/index.ts';

const STATE_REVISION_SETTING = 'state_revision';
const STATE_LINEAGE_SETTING = 'state_lineage_id';
const STATE_UNDO_ANCHOR_SETTING = 'state_undo_anchor';
const UNDO_ANCHOR_PATTERN = /^(.+):u:(\d+)$/;

function parseRevision(value: unknown): number {
  const parsed = Number(value ?? 0);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
}

function normalizeAnchor(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= 200 ? trimmed : null;
}

export function ensureStateLineageId(
  db: Database.Database = getDb(),
  now = Date.now(),
): string {
  const existing = db
    .prepare('SELECT value FROM app_settings WHERE key = ?')
    .get(STATE_LINEAGE_SETTING) as { value: string | null } | undefined;
  const normalizedExisting = normalizeAnchor(existing?.value);
  if (normalizedExisting) return normalizedExisting;

  const candidate = crypto.randomUUID();
  if (db.readonly) return candidate;

  db.prepare(
    `INSERT INTO app_settings (key, value, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET
       value = CASE
         WHEN TRIM(COALESCE(app_settings.value, '')) != '' THEN app_settings.value
         ELSE excluded.value
       END,
       updated_at = CASE
         WHEN TRIM(COALESCE(app_settings.value, '')) != '' THEN app_settings.updated_at
         ELSE excluded.updated_at
       END`,
  ).run(STATE_LINEAGE_SETTING, candidate, now);

  const resolved = db
    .prepare('SELECT value FROM app_settings WHERE key = ?')
    .get(STATE_LINEAGE_SETTING) as { value: string | null } | undefined;
  return normalizeAnchor(resolved?.value) ?? candidate;
}

export type StateSnapshot = {
  snapshotAt: number;
  revision: number;
  stateLineageId: string;
  historyWatermark: number;
  historyAnchor: string | null;
  interactionWatermark: number;
  scoreWatermark: number;
};

const SCORE_WATERMARK_EXPR = `MAX(
  COALESCE((SELECT seq FROM sqlite_sequence WHERE name = 'article_score_history'), 0),
  COALESCE((SELECT MAX(id) FROM article_score_history), 0)
)`;

function readSnapshotRow(
  db: Database.Database,
  now = Date.now(),
): {
  revision: number;
  stateLineageId: string;
  historyWatermark: number;
  historyAnchor: string | null;
  interactionWatermark: number;
  scoreWatermark: number;
} {
  const row = db
    .prepare(
      `SELECT
         COALESCE((SELECT CAST(value AS INTEGER) FROM app_settings WHERE key = ?), 0) AS stored_rev,
         (SELECT value FROM app_settings WHERE key = ?) AS stored_lineage,
         (SELECT value FROM app_settings WHERE key = ?) AS stored_undo_anchor,
         COALESCE((SELECT MAX(rowid) FROM article_state_history), 0) AS max_ash_rowid,
         (SELECT CASE
            WHEN undone_at IS NOT NULL THEN operation_id || ':u:' || CAST(undone_at AS TEXT)
            ELSE operation_id
          END FROM article_state_history ORDER BY rowid DESC LIMIT 1) AS latest_ash_op_id,
         (SELECT COALESCE(MAX(COALESCE(created_at, 0), COALESCE(undone_at, 0)), 0)
          FROM article_state_history ORDER BY rowid DESC LIMIT 1) AS latest_ash_ts,
         COALESCE((SELECT MAX(rowid) FROM user_interactions), 0) AS max_ui_rowid,
         ${SCORE_WATERMARK_EXPR} AS max_sh_id`,
    )
    .get(
      STATE_REVISION_SETTING,
      STATE_LINEAGE_SETTING,
      STATE_UNDO_ANCHOR_SETTING,
    ) as
    | {
        stored_rev: number | null;
        stored_lineage: string | null;
        stored_undo_anchor: string | null;
        max_ash_rowid: number | null;
        latest_ash_op_id: string | null;
        latest_ash_ts: number | null;
        max_ui_rowid: number | null;
        max_sh_id: number | null;
      }
    | undefined;
  const historyWatermark = parseRevision(row?.max_ash_rowid);
  const latestAshAnchor = normalizeAnchor(row?.latest_ash_op_id);
  const latestAshTs = parseRevision(row?.latest_ash_ts);
  const storedUndoAnchor = normalizeAnchor(row?.stored_undo_anchor);
  let historyAnchor = latestAshAnchor;
  if (storedUndoAnchor && storedUndoAnchor !== latestAshAnchor) {
    const undoMatch = UNDO_ANCHOR_PATTERN.exec(storedUndoAnchor);
    if (undoMatch) {
      const undoneAt = parseRevision(undoMatch[2]);
      if (
        undoneAt >= latestAshTs &&
        hasStateHistoryAnchor(storedUndoAnchor, db)
      ) {
        historyAnchor = storedUndoAnchor;
      }
    }
  }
  const interactionWatermark = parseRevision(row?.max_ui_rowid);
  const scoreWatermark = parseRevision(row?.max_sh_id);
  const stateLineageId =
    normalizeAnchor(row?.stored_lineage) ?? ensureStateLineageId(db, now);
  const revision = Math.max(
    parseRevision(row?.stored_rev),
    historyWatermark + interactionWatermark,
  );
  return {
    revision,
    stateLineageId,
    historyWatermark,
    historyAnchor,
    interactionWatermark,
    scoreWatermark,
  };
}

/**
 * Returns the monotonic `article_score_history` watermark so ranked continuation
 * queries can bypass history subqueries whenever no score writes occurred after
 * the cursor token was issued.
 */
export function getScoreHistoryWatermark(
  db: Database.Database = getDb(),
): number {
  const row = db
    .prepare(`SELECT ${SCORE_WATERMARK_EXPR} AS max_sh_id`)
    .get() as { max_sh_id: number | null } | undefined;
  return parseRevision(row?.max_sh_id);
}

/**
 * Captures a consistent server state snapshot (`snapshotAt`, monotonic
 * `state_revision`, persistent `state_lineage_id`, and current
 * `article_state_history` / `user_interactions` watermarks + anchor) so live,
 * saved, and history cursors and rollback guards stay lineage-bound.
 */
export function captureStateSnapshot(
  db: Database.Database = getDb(),
  snapshotAt = Date.now(),
): StateSnapshot {
  const state = readSnapshotRow(db, snapshotAt);
  return {
    snapshotAt,
    ...state,
  };
}

export function getServerStateLineageId(
  db: Database.Database = getDb(),
): string {
  return ensureStateLineageId(db);
}

export function getLatestStateHistoryAnchor(
  db: Database.Database = getDb(),
): string | null {
  return readSnapshotRow(db).historyAnchor;
}

export function hasStateHistoryAnchor(
  anchor: string | null | undefined,
  db: Database.Database = getDb(),
): boolean {
  const normalized = normalizeAnchor(anchor);
  if (!normalized) return false;
  const undoMatch = UNDO_ANCHOR_PATTERN.exec(normalized);
  if (undoMatch) {
    const opId = normalizeAnchor(undoMatch[1]);
    const undoneAt = parseRevision(undoMatch[2]);
    if (!opId || undoneAt <= 0) return false;
    const found = db
      .prepare(
        'SELECT 1 AS ok FROM article_state_history WHERE (operation_id = ? OR id = ?) AND undone_at = ? LIMIT 1',
      )
      .get(opId, opId, undoneAt);
    return Boolean(found);
  }
  const found = db
    .prepare(
      'SELECT 1 AS ok FROM article_state_history WHERE operation_id = ? OR id = ? LIMIT 1',
    )
    .get(normalized, normalized);
  return Boolean(found);
}

export function verifyClientStateAnchor(
  anchor: string | null | undefined,
  db: Database.Database = getDb(),
): boolean | undefined {
  const normalized = normalizeAnchor(anchor);
  if (!normalized) return undefined;
  return hasStateHistoryAnchor(normalized, db);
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
  undoOperationId?: string | null,
): number {
  const nextRevision = readSnapshotRow(db, now).revision + 1;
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
  const normalizedUndoOp = normalizeAnchor(undoOperationId);
  if (normalizedUndoOp) {
    db.prepare(
      `INSERT INTO app_settings (key, value, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET
         value = excluded.value,
         updated_at = excluded.updated_at`,
    ).run(STATE_UNDO_ANCHOR_SETTING, `${normalizedUndoOp}:u:${now}`, now);
  }
  return nextRevision;
}
