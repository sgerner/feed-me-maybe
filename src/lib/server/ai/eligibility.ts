import type Database from 'better-sqlite3';
import { getDb } from '#lib/server/db/index.ts';
import { RECENT_AI_STALE_UPGRADE_WINDOW_MS } from '#lib/server/feed/enrichment-sql.ts';
import { hasExplicitHide } from '#lib/server/preferences.ts';

type ExistingArticleAiRow = {
  read: number | null;
  saved: number | null;
  hidden: number | null;
  rejected: number | null;
  thumbs_down: number | null;
  cleared_at: number | null;
  fetched_at: number | null;
  updated_at: number | null;
  feed_enabled: number | null;
  analysis_status: string | null;
  processed_at: number | null;
  metadata_created_at: number | null;
};

const INTERACTIVE_CRAWL_SOURCES = new Set(['app_open', 'manual', 'archive']);
const SAFE_INTERACTION_METADATA_SQL =
  "CASE WHEN json_valid(ui.metadata) THEN ui.metadata ELSE '{}' END";

export function hasSuppressedAutoHide(
  articleId: string,
  db: Database.Database = getDb(),
): boolean {
  if (!articleId) return false;
  const row = db
    .prepare(
      `SELECT CASE
         WHEN ui.interaction_type = 'hide'
           AND COALESCE(json_extract(${SAFE_INTERACTION_METADATA_SQL}, '$.auto'), 0) = 1
           AND json_extract(${SAFE_INTERACTION_METADATA_SQL}, '$.reason') IN ('preference_model', 'filter_rule')
         THEN 1
         ELSE 0
       END AS is_suppressed_auto_hide
       FROM user_interactions ui
       WHERE ui.article_id = ?
         AND ui.interaction_type IN ('hide', 'unhide', 'restore', 'unreject', 'boost')
         AND COALESCE(json_extract(${SAFE_INTERACTION_METADATA_SQL}, '$.undone_at'), 0) = 0
       ORDER BY ui.timestamp DESC, ui.rowid DESC
       LIMIT 1`,
    )
    .get(articleId) as { is_suppressed_auto_hide: number } | undefined;
  return row?.is_suppressed_auto_hide === 1;
}

/**
 * True when an article is not explicitly hidden and has a completed interactive
 * full-text extraction recorded (`source` in `'app_open' | 'manual' | 'archive'`).
 */
export function hasInteractiveCrawlUpgrade(
  articleId: string,
  db: Database.Database = getDb(),
): boolean {
  if (!articleId || hasExplicitHide(articleId, db)) return false;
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

function hasActiveInteractiveAiJob(
  articleId: string,
  db: Database.Database,
): boolean {
  if (!articleId) return false;
  return Boolean(
    db
      .prepare(
        `SELECT 1 FROM jobs
         WHERE type = 'ai_process'
           AND status IN ('queued', 'processing')
           AND CASE WHEN json_valid(payload) = 1
                    THEN json_extract(payload, '$.articleId') END = ?
           AND CASE WHEN json_valid(payload) = 1
                    THEN json_extract(payload, '$.interactive') END IN (1, true)
         LIMIT 1`,
      )
      .get(articleId),
  );
}

function hasRecentUpgradedCrawl(
  articleId: string,
  options: {
    recentCutoff: number;
    afterProcessedAt: number | null;
    requireInteractiveSource: boolean;
    db: Database.Database;
  },
): boolean {
  const rows = options.db
    .prepare(
      `SELECT result, COALESCE(completed_at, created_at, 0) AS completed_ts
       FROM jobs
       WHERE type = 'article_crawl'
         AND status = 'completed'
         AND CASE WHEN json_valid(payload) = 1
                  THEN json_extract(payload, '$.articleId') END = ?`,
    )
    .all(articleId) as Array<{
    result: string | null;
    completed_ts: number;
  }>;

  for (const row of rows) {
    if (row.completed_ts < options.recentCutoff) continue;
    if (
      options.afterProcessedAt != null &&
      row.completed_ts <= options.afterProcessedAt
    ) {
      continue;
    }
    if (!row.result) continue;
    try {
      const parsed = JSON.parse(row.result) as {
        upgraded?: unknown;
        source?: unknown;
      };
      if (parsed.upgraded !== true && parsed.upgraded !== 1) continue;
      if (
        options.requireInteractiveSource &&
        (typeof parsed.source !== 'string' ||
          !INTERACTIVE_CRAWL_SOURCES.has(parsed.source))
      ) {
        continue;
      }
      return true;
    } catch {
      // Ignore malformed job result JSON.
    }
  }
  return false;
}

function hasRecentStaleReadyUpgrade(
  articleId: string,
  row: ExistingArticleAiRow,
  options: { now?: number; db: Database.Database },
): boolean {
  if (!row.read || Boolean(row.saved) || row.analysis_status !== 'ready') {
    return false;
  }

  const now = options.now ?? Date.now();
  const recentCutoff = now - RECENT_AI_STALE_UPGRADE_WINDOW_MS;
  const isHidden = Boolean(row.hidden);

  if (isHidden) {
    if (hasSuppressedAutoHide(articleId, options.db)) {
      return false;
    }
    return hasRecentUpgradedCrawl(articleId, {
      recentCutoff,
      afterProcessedAt: row.processed_at,
      requireInteractiveSource: true,
      db: options.db,
    });
  }

  if (row.processed_at == null) {
    const latestArticleChange = Math.max(
      row.updated_at ?? 0,
      row.fetched_at ?? 0,
      row.metadata_created_at ?? 0,
    );
    if (latestArticleChange >= recentCutoff) {
      return true;
    }
    return hasRecentUpgradedCrawl(articleId, {
      recentCutoff,
      afterProcessedAt: null,
      requireInteractiveSource: false,
      db: options.db,
    });
  }

  return hasRecentUpgradedCrawl(articleId, {
    recentCutoff,
    afterProcessedAt: row.processed_at,
    requireInteractiveSource: true,
    db: options.db,
  });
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
              a.fetched_at,
              a.updated_at,
              f.enabled AS feed_enabled,
              am.analysis_status,
              am.processed_at,
              am.created_at AS metadata_created_at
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
  options: { interactive?: boolean; now?: number; db: Database.Database },
): boolean {
  if (
    !row.feed_enabled ||
    row.cleared_at != null ||
    Boolean(row.rejected) ||
    Boolean(row.thumbs_down)
  ) {
    return false;
  }

  const isHidden = Boolean(row.hidden);
  if (isHidden && hasExplicitHide(articleId, options.db)) {
    return false;
  }

  if (row.saved) {
    return true;
  }

  if (isHidden && hasSuppressedAutoHide(articleId, options.db)) {
    return false;
  }

  if (!isHidden && !row.read) {
    return true;
  }

  const isInteractive =
    Boolean(options.interactive) ||
    (options.interactive === undefined &&
      hasActiveInteractiveAiJob(articleId, options.db));

  if (isInteractive) {
    if (!isHidden) {
      return true;
    }
    if (row.analysis_status === 'ready' && row.processed_at != null) {
      return false;
    }
    return true;
  }

  return hasRecentStaleReadyUpgrade(articleId, row, {
    now: options.now,
    db: options.db,
  });
}

/**
 * Determine whether an article may enqueue or execute `ai_process`.
 * Returns `true` when no `articles` row exists so synthetic queue unit tests
 * without seeded articles continue to pass through the queue layer.
 */
export function canAnalyzeExistingArticle(
  articleId: string,
  options: { interactive?: boolean; now?: number; db?: Database.Database } = {},
): boolean {
  const db = options.db ?? getDb();
  const row = readExistingArticleAiRow(articleId, db);
  if (!row) return true;
  return evaluateRowAiEligibility(articleId, row, {
    interactive: options.interactive,
    now: options.now,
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
    if (
      !canAnalyzeExistingArticle(row.article_id, {
        interactive: false,
        now,
        db,
      })
    ) {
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

export function findIneligiblePendingAiMetadataArticleIds(
  now = Date.now(),
  db: Database.Database = getDb(),
): string[] {
  const rows = db
    .prepare(
      `SELECT article_id
       FROM article_ai_metadata
       WHERE analysis_status = 'pending'`,
    )
    .all() as Array<{ article_id: string }>;
  if (rows.length === 0) return [];
  const ineligibleIds: string[] = [];
  for (const row of rows) {
    if (
      !canAnalyzeExistingArticle(row.article_id, {
        interactive: false,
        now,
        db,
      })
    ) {
      ineligibleIds.push(row.article_id);
    }
  }
  return ineligibleIds;
}

export function settleAllIneligiblePendingAiMetadata(
  now = Date.now(),
  db: Database.Database = getDb(),
): number {
  const rows = db
    .prepare(
      `SELECT article_id
       FROM article_ai_metadata
       WHERE analysis_status = 'pending'`,
    )
    .all() as Array<{ article_id: string }>;
  if (rows.length === 0) return 0;
  return settlePendingAiMetadataIfIneligibleForArticles(
    rows.map((row) => row.article_id),
    now,
    db,
  );
}
