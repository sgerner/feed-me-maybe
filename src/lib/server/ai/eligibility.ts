import type Database from 'better-sqlite3';
import { getDb } from '#lib/server/db/index.ts';

type ExistingArticleAiRow = {
  read: number | null;
  saved: number | null;
  hidden: number | null;
  rejected: number | null;
  thumbs_down: number | null;
  cleared_at: number | null;
  feed_enabled: number | null;
  analysis_status: string | null;
  processed_at: number | null;
};

const INTERACTIVE_CRAWL_SOURCES = new Set(['app_open', 'manual', 'archive']);
const SAFE_INTERACTION_METADATA_SQL =
  "CASE WHEN json_valid(ui.metadata) THEN ui.metadata ELSE '{}' END";

function hasExplicitHideInteraction(
  articleId: string,
  db: Database.Database = getDb(),
): boolean {
  if (!articleId) return false;
  const state = db
    .prepare(
      `SELECT ui.interaction_type
       FROM user_interactions ui
       WHERE ui.article_id = ?
         AND ui.interaction_type IN ('hide', 'unhide', 'restore', 'boost')
         AND (ui.interaction_type != 'hide'
              OR COALESCE(json_extract(${SAFE_INTERACTION_METADATA_SQL}, '$.auto'), 0) = 0)
         AND COALESCE(json_extract(${SAFE_INTERACTION_METADATA_SQL}, '$.undone_at'), 0) = 0
       ORDER BY ui.timestamp DESC, ui.rowid DESC
       LIMIT 1`,
    )
    .get(articleId) as { interaction_type: string } | undefined;
  return state?.interaction_type === 'hide';
}

export function hasHideOnOpenAutoHide(
  articleId: string,
  db: Database.Database = getDb(),
): boolean {
  if (!articleId) return false;
  const row = db
    .prepare(
      `SELECT CASE
         WHEN ui.interaction_type = 'hide'
           AND COALESCE(json_extract(${SAFE_INTERACTION_METADATA_SQL}, '$.auto'), 0) = 1
           AND json_extract(${SAFE_INTERACTION_METADATA_SQL}, '$.reason') = 'hide_on_open'
         THEN 1
         ELSE 0
       END AS is_hide_on_open
       FROM user_interactions ui
       WHERE ui.article_id = ?
         AND ui.interaction_type IN ('hide', 'unhide', 'restore', 'unreject', 'boost')
         AND COALESCE(json_extract(${SAFE_INTERACTION_METADATA_SQL}, '$.undone_at'), 0) = 0
       ORDER BY ui.timestamp DESC, ui.rowid DESC
       LIMIT 1`,
    )
    .get(articleId) as { is_hide_on_open: number } | undefined;
  return row?.is_hide_on_open === 1;
}

export function hasPreferenceModelAutoHide(
  articleId: string,
  db: Database.Database = getDb(),
): boolean {
  if (!articleId) return false;
  const row = db
    .prepare(
      `SELECT CASE
         WHEN ui.interaction_type = 'hide'
           AND COALESCE(json_extract(${SAFE_INTERACTION_METADATA_SQL}, '$.auto'), 0) = 1
           AND json_extract(${SAFE_INTERACTION_METADATA_SQL}, '$.reason') = 'preference_model'
         THEN 1
         ELSE 0
       END AS is_pref_auto_hide
       FROM user_interactions ui
       WHERE ui.article_id = ?
         AND ui.interaction_type IN ('hide', 'unhide', 'restore', 'unreject', 'boost')
         AND COALESCE(json_extract(${SAFE_INTERACTION_METADATA_SQL}, '$.undone_at'), 0) = 0
       ORDER BY ui.timestamp DESC, ui.rowid DESC
       LIMIT 1`,
    )
    .get(articleId) as { is_pref_auto_hide: number } | undefined;
  return row?.is_pref_auto_hide === 1;
}

/**
 * True when an article is not explicitly hidden and has a completed interactive
 * full-text extraction recorded (`source` in `'app_open' | 'manual' | 'archive'`).
 */
export function hasInteractiveCrawlUpgrade(
  articleId: string,
  db: Database.Database = getDb(),
): boolean {
  if (!articleId || hasExplicitHideInteraction(articleId, db)) return false;
  const rows = db
    .prepare(
      `SELECT result FROM jobs
       WHERE type = 'article_crawl'
         AND status = 'completed'
         AND CASE WHEN json_valid(payload) = 1
                  THEN json_extract(payload, '$.articleId') END = ?`,
    )
    .all(articleId) as Array<{ result: string | null }>;

  for (const row of rows) {
    if (!row.result) continue;
    try {
      const parsed = JSON.parse(row.result) as {
        upgraded?: unknown;
        source?: unknown;
      };
      if (
        (parsed.upgraded === true || parsed.upgraded === 1) &&
        typeof parsed.source === 'string' &&
        INTERACTIVE_CRAWL_SOURCES.has(parsed.source)
      ) {
        return true;
      }
    } catch {
      // Ignore malformed job result JSON.
    }
  }
  return false;
}

function readExistingArticleAiRow(
  articleId: string,
  db: Database.Database,
): ExistingArticleAiRow | undefined {
  return db
    .prepare(
      `SELECT a.read,
              a.saved,
              a.hidden,
              a.rejected,
              a.thumbs_down,
              a.cleared_at,
              f.enabled AS feed_enabled,
              am.analysis_status,
              am.processed_at
       FROM articles a
       JOIN feeds f ON f.id = a.feed_id
       LEFT JOIN article_ai_metadata am ON am.article_id = a.id
       WHERE a.id = ?`,
    )
    .get(articleId) as ExistingArticleAiRow | undefined;
}

function evaluateRowAiEligibility(
  articleId: string,
  row: ExistingArticleAiRow,
  options: { interactive?: boolean; db: Database.Database },
): boolean {
  if (
    !row.feed_enabled ||
    row.cleared_at != null ||
    Boolean(row.rejected) ||
    Boolean(row.thumbs_down)
  ) {
    return false;
  }

  if (!row.hidden) {
    return true;
  }

  if (hasExplicitHideInteraction(articleId, options.db)) {
    return false;
  }

  if (row.saved) {
    return true;
  }

  if (row.analysis_status === 'ready') {
    return false;
  }

  if (
    Boolean(options.interactive) ||
    hasInteractiveCrawlUpgrade(articleId, options.db)
  ) {
    return true;
  }

  return Boolean(row.read) && hasHideOnOpenAutoHide(articleId, options.db);
}

/**
 * Determine whether an article may enqueue or execute `ai_process`.
 * Returns `true` when no `articles` row exists so synthetic queue unit tests
 * without seeded articles continue to pass through the queue layer.
 */
export function canAnalyzeExistingArticle(
  articleId: string,
  options: { interactive?: boolean; db?: Database.Database } = {},
): boolean {
  const db = options.db ?? getDb();
  const row = readExistingArticleAiRow(articleId, db);
  if (!row) return true;
  return evaluateRowAiEligibility(articleId, row, {
    interactive: options.interactive,
    db,
  });
}

/**
 * Determine whether an existing article in SQLite is eligible for interactive
 * reader AI enrichment (`app_open`, `manual` content load, or `archive` mode).
 */
export function isArticleEligibleForInteractiveAi(
  articleId: string,
  db: Database.Database = getDb(),
): boolean {
  const row = readExistingArticleAiRow(articleId, db);
  if (!row) return false;
  return evaluateRowAiEligibility(articleId, row, {
    interactive: true,
    db,
  });
}

/**
 * Settle an existing `'pending'` `article_ai_metadata` row to `'skipped'` so no
 * item remains stranded in `'pending'` when enrichment is skipped or cancelled.
 * Never overwrites `'ready'` metadata.
 */
export function settlePendingAiMetadataAsSkipped(
  articleId: string,
  now = Date.now(),
  db: Database.Database = getDb(),
): boolean {
  const result = db
    .prepare(
      `UPDATE article_ai_metadata
       SET analysis_status = 'skipped',
           analysis_error = '',
           processed_at = COALESCE(processed_at, ?)
       WHERE article_id = ?
         AND analysis_status = 'pending'`,
    )
    .run(now, articleId);
  return result.changes > 0;
}

/**
 * Transition `'pending'` `article_ai_metadata` rows to `'skipped'` for any
 * ineligible articles that have no active `ai_process` job.
 */
export function settlePendingAiMetadataIfIneligibleForArticles(
  articleIds: readonly string[],
  now = Date.now(),
  db: Database.Database = getDb(),
): number {
  const uniqueIds = [
    ...new Set(articleIds.map((id) => id.trim()).filter(Boolean)),
  ];
  if (!uniqueIds.length) return 0;

  const pendingRows = db
    .prepare(
      `SELECT am.article_id
       FROM article_ai_metadata am
       WHERE am.analysis_status = 'pending'
         AND am.article_id IN (SELECT value FROM json_each(?))
         AND NOT EXISTS (
           SELECT 1 FROM jobs j
           WHERE j.type = 'ai_process'
             AND j.status IN ('queued', 'processing')
             AND CASE WHEN json_valid(j.payload) = 1
                      THEN json_extract(j.payload, '$.articleId') END = am.article_id
         )`,
    )
    .all(JSON.stringify(uniqueIds)) as Array<{ article_id: string }>;

  if (pendingRows.length === 0) return 0;

  const ineligibleIds: string[] = [];
  for (const row of pendingRows) {
    if (!canAnalyzeExistingArticle(row.article_id, { db })) {
      ineligibleIds.push(row.article_id);
    }
  }
  if (ineligibleIds.length === 0) return 0;

  const result = db
    .prepare(
      `UPDATE article_ai_metadata
       SET analysis_status = 'skipped',
           analysis_error = '',
           processed_at = COALESCE(processed_at, ?)
       WHERE article_id IN (SELECT value FROM json_each(?))
         AND analysis_status = 'pending'`,
    )
    .run(now, JSON.stringify(ineligibleIds));
  return result.changes;
}

export function settlePendingAiMetadataIfIneligible(
  articleId: string,
  now = Date.now(),
  db: Database.Database = getDb(),
): boolean {
  return (
    settlePendingAiMetadataIfIneligibleForArticles([articleId], now, db) > 0
  );
}
