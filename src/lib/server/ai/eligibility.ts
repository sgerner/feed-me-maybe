import { getDb } from '#lib/server/db/index.ts';
import { hasArticleAnalysisText } from '#lib/server/ai/prompts.ts';
import { isAiProcessingConfigured } from '#lib/server/ai/runtime.ts';
import { enqueueAiProcess } from '#lib/server/feed/job-queue.ts';
import { wakePoller } from '#lib/server/poller.ts';

const SAFE_INTERACTION_META_EXPR =
  "CASE WHEN json_valid(ui.metadata) THEN ui.metadata ELSE '{}' END";

export function buildNotExplicitlyHiddenWhereClause(alias = 'a'): string {
  return `
    COALESCE((
      SELECT ui.interaction_type
      FROM user_interactions ui
      WHERE ui.article_id = ${alias}.id
        AND ui.interaction_type IN ('hide', 'unhide', 'restore', 'unreject', 'boost')
        AND (
          ui.interaction_type != 'hide'
          OR COALESCE(json_extract(${SAFE_INTERACTION_META_EXPR}, '$.auto'), 0) = 0
        )
        AND COALESCE(json_extract(${SAFE_INTERACTION_META_EXPR}, '$.undone_at'), 0) = 0
      ORDER BY ui.timestamp DESC, ui.rowid DESC
      LIMIT 1
    ), '') != 'hide'
  `;
}

export function buildHideOnOpenWhereClause(alias = 'a'): string {
  return `
    ${alias}.hidden = 1
    AND COALESCE(${alias}.rejected, 0) = 0
    AND COALESCE(${alias}.thumbs_down, 0) = 0
    AND (${buildNotExplicitlyHiddenWhereClause(alias)})
    AND COALESCE((
      SELECT CASE
        WHEN ui.interaction_type = 'hide'
          AND COALESCE(json_extract(${SAFE_INTERACTION_META_EXPR}, '$.auto'), 0) = 1
          AND json_extract(${SAFE_INTERACTION_META_EXPR}, '$.reason') = 'hide_on_open'
        THEN 1
        ELSE 0
      END
      FROM user_interactions ui
      WHERE ui.article_id = ${alias}.id
        AND ui.interaction_type IN ('hide', 'unhide', 'restore', 'unreject', 'boost')
        AND COALESCE(json_extract(${SAFE_INTERACTION_META_EXPR}, '$.undone_at'), 0) = 0
      ORDER BY ui.timestamp DESC, ui.rowid DESC
      LIMIT 1
    ), 0) = 1
  `;
}

/**
 * SQL predicate evaluating whether an article row (`a`) joined to feed (`f`)
 * and left-joined to `article_ai_metadata` (`am`) may run `ai_process`:
 * - Feed enabled, article not cleared, not rejected, not thumbs-downed.
 * - Visible (`hidden = 0`) articles are eligible for initial and upgrade enrichment.
 * - Hidden (`hidden = 1`) articles are eligible only when not explicitly hidden,
 *   lacking `'ready'` AI metadata, and either hidden by `hide_on_open` or saved.
 */
export function buildAiEligibleWhereClause(
  articleAlias = 'a',
  feedAlias = 'f',
  metadataAlias = 'am',
): string {
  return `
    ${feedAlias}.enabled = 1
    AND ${articleAlias}.cleared_at IS NULL
    AND COALESCE(${articleAlias}.rejected, 0) = 0
    AND COALESCE(${articleAlias}.thumbs_down, 0) = 0
    AND (
      COALESCE(${articleAlias}.hidden, 0) = 0
      OR (
        (${metadataAlias}.article_id IS NULL OR ${metadataAlias}.analysis_status != 'ready')
        AND (${buildNotExplicitlyHiddenWhereClause(articleAlias)})
        AND (
          COALESCE(${articleAlias}.saved, 0) = 1
          OR (${buildHideOnOpenWhereClause(articleAlias)})
        )
      )
    )
  `;
}

export const AI_ELIGIBLE_VISIBILITY_SQL = buildAiEligibleWhereClause(
  'a',
  'f',
  'am',
);

function readArticleAiEligibility(articleId: string): boolean | null {
  const row = getDb()
    .prepare(
      `
        SELECT CASE WHEN (${AI_ELIGIBLE_VISIBILITY_SQL}) THEN 1 ELSE 0 END AS eligible
        FROM articles a
        JOIN feeds f ON f.id = a.feed_id
        LEFT JOIN article_ai_metadata am ON am.article_id = a.id
        WHERE a.id = ?
      `,
    )
    .get(articleId) as { eligible: number } | undefined;
  if (!row) return null;
  return Boolean(row.eligible);
}

export function isArticleEligibleForAiEnrichment(articleId: string): boolean {
  return readArticleAiEligibility(articleId) === true;
}

/**
 * Determine whether an article may enqueue or execute `ai_process`.
 * Missing rows return `true` so isolated queue unit tests without seeded
 * `articles` rows continue to work.
 */
export function canProcessAiForExistingArticle(articleId: string): boolean {
  const eligible = readArticleAiEligibility(articleId);
  return eligible === null ? true : eligible;
}

export function shouldBlockAiEnrichmentForExistingArticle(
  articleId: string,
): boolean {
  return !canProcessAiForExistingArticle(articleId);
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
 * to `'skipped'` when the article is ineligible and has no in-flight `processing`
 * `ai_process` job.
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
              LEFT JOIN article_ai_metadata am ON am.article_id = a.id
              WHERE a.id = article_ai_metadata.article_id
                AND NOT (${AI_ELIGIBLE_VISIBILITY_SQL})
            )
            AND NOT EXISTS (
              SELECT 1 FROM jobs active_ai
              WHERE active_ai.type = 'ai_process'
                AND active_ai.status = 'processing'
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
