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
 *   while read, saved, or upgraded interactively in the reader.
 */
export const AI_ELIGIBLE_VISIBILITY_SQL = `
  f.enabled = 1
  AND a.cleared_at IS NULL
  AND COALESCE(a.rejected, 0) = 0
  AND COALESCE(a.thumbs_down, 0) = 0
  AND (
    COALESCE(a.hidden, 0) = 0
    OR (
      (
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
          AND ui.interaction_type IN ('hide', 'unhide', 'restore', 'boost')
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
               f.enabled AS feed_enabled
        FROM articles a
        JOIN feeds f ON f.id = a.feed_id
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

/**
 * If an article is ineligible and has no active `ai_process` job, transition any
 * stranded `'pending'` metadata row to `'skipped'`.
 */
export function settlePendingAiMetadataIfIneligible(
  articleId: string,
  now = Date.now(),
): boolean {
  if (!shouldBlockAiEnrichmentForExistingArticle(articleId)) return false;
  const db = getDb();
  const hasActiveAiJob = db
    .prepare(
      `
        SELECT 1 FROM jobs
        WHERE type = 'ai_process'
          AND status IN ('queued', 'processing')
          AND CASE WHEN json_valid(payload) = 1
                   THEN json_extract(payload, '$.articleId') END = ?
        LIMIT 1
      `,
    )
    .get(articleId);
  if (hasActiveAiJob) return false;
  return settlePendingAiMetadataAsSkipped(articleId, now);
}

/**
 * Recover eligible articles with missing or incomplete AI metadata (`NULL`,
 * `'pending'`, `'failed'`, `'skipped'`) after positive/restore actions.
 */
export function recoverIncompleteAiEnrichmentForArticles(
  articleIds: readonly string[],
  now = Date.now(),
): number {
  if (!articleIds.length || !isAiProcessingConfigured()) return 0;
  const db = getDb();
  let queued = 0;

  for (const rawId of articleIds) {
    const articleId = rawId.trim();
    if (!articleId) continue;
    const row = readEligibilityRow(articleId);
    if (!row || !evaluateRowEligibility(articleId, row)) continue;
    if (!hasArticleAnalysisText(row.summary, row.content)) continue;

    const meta = db
      .prepare(
        'SELECT analysis_status FROM article_ai_metadata WHERE article_id = ?',
      )
      .get(articleId) as { analysis_status: string } | undefined;
    if (meta?.analysis_status === 'ready') continue;

    const job = enqueueAiProcess(articleId, { feedId: row.feed_id, now });
    if (!job) continue;

    if (
      meta &&
      (meta.analysis_status === 'failed' || meta.analysis_status === 'skipped')
    ) {
      db.prepare(
        `
          UPDATE article_ai_metadata
          SET analysis_status = 'pending',
              analysis_error = '',
              processed_at = NULL
          WHERE article_id = ?
            AND analysis_status IN ('failed', 'skipped')
        `,
      ).run(articleId);
    }
    queued += 1;
  }

  if (queued > 0) wakePoller();
  return queued;
}
