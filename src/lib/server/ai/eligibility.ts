import { getDb } from '#lib/server/db/index.ts';
import { hasArticleAnalysisText } from '#lib/server/ai/prompts.ts';
import { isAiProcessingConfigured } from '#lib/server/ai/runtime.ts';
import { enqueueAiProcess } from '#lib/server/feed/job-queue.ts';
import { wakePoller } from '#lib/server/poller.ts';
import { hasExplicitHide } from '#lib/server/preferences.ts';

/**
 * SQL predicate evaluating whether an article row `a` (joined to feed `f`) is
 * eligible for AI enrichment. Matches `isArticleEligibleForAiEnrichment`:
 * - Feed must be enabled, article not cleared, not rejected, not thumbs-downed.
 * - Article is either visible (`hidden = 0`), or auto-hidden (`!hasExplicitHide`)
 *   while read, saved, or upgraded interactively in the reader and lacking
 *   `'ready'` AI metadata.
 */
export const AI_ELIGIBLE_VISIBILITY_SQL = `
  f.enabled = 1
  AND a.cleared_at IS NULL
  AND COALESCE(a.rejected, 0) = 0
  AND COALESCE(a.thumbs_down, 0) = 0
  AND (
    COALESCE(a.hidden, 0) = 0
    OR (
      NOT EXISTS (
        SELECT 1 FROM article_ai_metadata am_ready
        WHERE am_ready.article_id = a.id
          AND am_ready.analysis_status = 'ready'
      )
      AND (
        COALESCE(a.read, 0) = 1
        OR COALESCE(a.saved, 0) = 1
        OR EXISTS (
          SELECT 1 FROM jobs c
          WHERE c.type = 'article_crawl'
            AND c.status = 'completed'
            AND CASE WHEN json_valid(c.payload) = 1
                     THEN json_extract(c.payload, '$.articleId') END = +a.id
            AND CASE WHEN json_valid(c.result) = 1
                     THEN json_extract(c.result, '$.upgraded') END = 1
            AND CASE WHEN json_valid(c.result) = 1
                     THEN json_extract(c.result, '$.source') END IN ('app_open', 'manual', 'archive')
        )
      )
      AND COALESCE((
        SELECT ui.interaction_type
        FROM user_interactions ui
        WHERE ui.article_id = a.id
          AND ui.interaction_type IN ('hide', 'unhide', 'restore', 'unreject', 'boost')
          AND (ui.interaction_type != 'hide' OR COALESCE(json_extract(
            CASE WHEN json_valid(ui.metadata) THEN ui.metadata ELSE '{}' END,
            '$.auto'
          ), 0) = 0)
          AND COALESCE(json_extract(
            CASE WHEN json_valid(ui.metadata) THEN ui.metadata ELSE '{}' END,
            '$.undone_at'
          ), 0) = 0
        ORDER BY ui.timestamp DESC, ui.rowid DESC
        LIMIT 1
      ), '') != 'hide'
    )
  )
`;

type EligibilityRow = {
  feed_id: string;
  summary: string | null;
  content: string | null;
  read: number | null;
  saved: number | null;
  hidden: number | null;
  rejected: number | null;
  thumbs_down: number | null;
  cleared_at: number | null;
  feed_enabled: number | null;
  analysis_status: string | null;
};

export function hasInteractiveReaderUpgrade(articleId: string): boolean {
  const db = getDb();
  const row = db
    .prepare(
      `
        SELECT 1
        FROM jobs
        WHERE type = 'article_crawl'
          AND status = 'completed'
          AND CASE WHEN json_valid(payload) = 1
                   THEN json_extract(payload, '$.articleId') END = ?
          AND CASE WHEN json_valid(result) = 1
                   THEN json_extract(result, '$.upgraded') END = 1
          AND CASE WHEN json_valid(result) = 1
                   THEN json_extract(result, '$.source') END IN ('app_open', 'manual', 'archive')
        LIMIT 1
      `,
    )
    .get(articleId);
  return Boolean(row);
}

function readEligibilityRow(articleId: string): EligibilityRow | undefined {
  return getDb()
    .prepare(
      `
        SELECT a.feed_id, a.summary, a.content, a.read, a.saved,
               a.hidden, a.rejected, a.thumbs_down, a.cleared_at,
               f.enabled AS feed_enabled,
               am.analysis_status
        FROM articles a
        JOIN feeds f ON f.id = a.feed_id
        LEFT JOIN article_ai_metadata am ON am.article_id = a.id
        WHERE a.id = ?
      `,
    )
    .get(articleId) as EligibilityRow | undefined;
}

function evaluateRowEligibility(
  articleId: string,
  row: EligibilityRow,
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

  if (row.analysis_status === 'ready') {
    return false;
  }

  if (hasExplicitHide(articleId)) {
    return false;
  }

  return (
    Boolean(row.read) ||
    Boolean(row.saved) ||
    hasInteractiveReaderUpgrade(articleId)
  );
}

export function isArticleEligibleForAiEnrichment(articleId: string): boolean {
  const row = readEligibilityRow(articleId);
  if (!row) return false;
  return evaluateRowEligibility(articleId, row);
}

/**
 * Returns true only when the article exists in `articles` and is ineligible for
 * AI enrichment (allowing synthetic unit-test job IDs without an `articles` row
 * to pass through the queue layer).
 */
export function shouldBlockAiEnrichmentForExistingArticle(
  articleId: string,
): boolean {
  const row = readEligibilityRow(articleId);
  if (!row) return false;
  return !evaluateRowEligibility(articleId, row);
}

/**
 * Settle an existing `'pending'` `article_ai_metadata` row to `'skipped'` so no
 * item remains stranded in `'pending'` when enrichment is skipped or cancelled.
 */
export function settlePendingAiMetadataAsSkipped(
  articleId: string,
  now = Date.now(),
): boolean {
  const result = getDb()
    .prepare(
      `
        UPDATE article_ai_metadata
        SET analysis_status = 'skipped',
            analysis_error = '',
            processed_at = COALESCE(processed_at, ?)
        WHERE article_id = ?
          AND analysis_status = 'pending'
      `,
    )
    .run(now, articleId);
  return result.changes > 0;
}

const BATCH_CHUNK_SIZE = 400;

/**
 * For a batch of articles, transition any `'pending'` `article_ai_metadata` row
 * to `'skipped'` when the article is ineligible and has no active `ai_process` job.
 */
export function settlePendingAiMetadataIfIneligibleForArticles(
  articleIds: readonly string[],
  now = Date.now(),
): number {
  const uniqueIds = [
    ...new Set(articleIds.map((id) => id.trim()).filter(Boolean)),
  ];
  if (!uniqueIds.length) return 0;

  const db = getDb();
  let settled = 0;
  for (let offset = 0; offset < uniqueIds.length; offset += BATCH_CHUNK_SIZE) {
    const chunk = uniqueIds.slice(offset, offset + BATCH_CHUNK_SIZE);
    const placeholders = chunk.map(() => '?').join(', ');
    const result = db
      .prepare(
        `
          UPDATE article_ai_metadata
          SET analysis_status = 'skipped',
              analysis_error = '',
              processed_at = COALESCE(processed_at, ?)
          WHERE analysis_status = 'pending'
            AND article_id IN (${placeholders})
            AND EXISTS (
              SELECT 1
              FROM articles a
              JOIN feeds f ON f.id = a.feed_id
              WHERE a.id = article_ai_metadata.article_id
                AND NOT (${AI_ELIGIBLE_VISIBILITY_SQL})
            )
            AND NOT EXISTS (
              SELECT 1 FROM jobs active_ai
              WHERE active_ai.type = 'ai_process'
                AND active_ai.status IN ('queued', 'processing')
                AND CASE WHEN json_valid(active_ai.payload) = 1
                         THEN json_extract(active_ai.payload, '$.articleId') END = article_ai_metadata.article_id
            )
        `,
      )
      .run(now, ...chunk);
    settled += result.changes;
  }
  return settled;
}

/**
 * If an article is ineligible and has no active `ai_process` job, transition any
 * stranded `'pending'` metadata row to `'skipped'`.
 */
export function settlePendingAiMetadataIfIneligible(
  articleId: string,
  now = Date.now(),
): boolean {
  return settlePendingAiMetadataIfIneligibleForArticles([articleId], now) > 0;
}

/**
 * Recover eligible articles with missing or incomplete AI metadata (`NULL`,
 * `'pending'`, `'failed'`, `'skipped'`) after positive/restore actions.
 */
export function recoverIncompleteAiEnrichmentForArticles(
  articleIds: readonly string[],
  now = Date.now(),
): number {
  const uniqueIds = [
    ...new Set(articleIds.map((id) => id.trim()).filter(Boolean)),
  ];
  if (!uniqueIds.length || !isAiProcessingConfigured()) return 0;

  const db = getDb();
  let queued = 0;
  const resetToPendingIds: string[] = [];

  for (let offset = 0; offset < uniqueIds.length; offset += BATCH_CHUNK_SIZE) {
    const chunk = uniqueIds.slice(offset, offset + BATCH_CHUNK_SIZE);
    const placeholders = chunk.map(() => '?').join(', ');
    const candidates = db
      .prepare(
        `
          SELECT a.id, a.feed_id, a.summary, a.content, am.analysis_status
          FROM articles a
          JOIN feeds f ON f.id = a.feed_id
          LEFT JOIN article_ai_metadata am ON am.article_id = a.id
          WHERE a.id IN (${placeholders})
            AND ${AI_ELIGIBLE_VISIBILITY_SQL}
            AND (am.article_id IS NULL OR am.analysis_status != 'ready')
        `,
      )
      .all(...chunk) as Array<{
      id: string;
      feed_id: string;
      summary: string | null;
      content: string | null;
      analysis_status: string | null;
    }>;

    for (const row of candidates) {
      if (!hasArticleAnalysisText(row.summary, row.content)) continue;
      const job = enqueueAiProcess(row.id, { feedId: row.feed_id, now });
      if (!job) continue;
      if (
        row.analysis_status === 'failed' ||
        row.analysis_status === 'skipped'
      ) {
        resetToPendingIds.push(row.id);
      }
      queued += 1;
    }
  }

  for (
    let offset = 0;
    offset < resetToPendingIds.length;
    offset += BATCH_CHUNK_SIZE
  ) {
    const chunk = resetToPendingIds.slice(offset, offset + BATCH_CHUNK_SIZE);
    const placeholders = chunk.map(() => '?').join(', ');
    db.prepare(
      `
        UPDATE article_ai_metadata
        SET analysis_status = 'pending',
            analysis_error = '',
            processed_at = NULL
        WHERE article_id IN (${placeholders})
          AND analysis_status IN ('failed', 'skipped')
      `,
    ).run(...chunk);
  }

  if (queued > 0) wakePoller();
  return queued;
}
