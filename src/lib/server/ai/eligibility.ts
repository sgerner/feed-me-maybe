import { getDb } from '#lib/server/db/index.ts';

const SAFE_INTERACTION_METADATA_SQL =
  "CASE WHEN json_valid(ui.metadata) THEN ui.metadata ELSE '{}' END";

export function buildExplicitHideCheckSql(articleAlias: string): string {
  return `COALESCE((
    SELECT ui.interaction_type
    FROM user_interactions ui
    WHERE ui.article_id = ${articleAlias}.id
      AND ui.interaction_type IN ('hide', 'unhide', 'restore', 'unreject', 'boost')
      AND (
        ui.interaction_type != 'hide'
        OR COALESCE(json_extract(${SAFE_INTERACTION_METADATA_SQL}, '$.auto'), 0) = 0
      )
      AND COALESCE(json_extract(${SAFE_INTERACTION_METADATA_SQL}, '$.undone_at'), 0) = 0
    ORDER BY ui.timestamp DESC, ui.rowid DESC
    LIMIT 1
  ), '') = 'hide'`;
}

export function buildPreferenceModelAutoHideCheckSql(
  articleAlias: string,
): string {
  return `COALESCE((
    SELECT CASE
      WHEN ui.interaction_type = 'hide'
        AND COALESCE(json_extract(${SAFE_INTERACTION_METADATA_SQL}, '$.auto'), 0) = 1
        AND json_extract(${SAFE_INTERACTION_METADATA_SQL}, '$.reason') = 'preference_model'
      THEN 1
      ELSE 0
    END
    FROM user_interactions ui
    WHERE ui.article_id = ${articleAlias}.id
      AND ui.interaction_type IN ('hide', 'unhide', 'restore', 'unreject', 'boost')
      AND COALESCE(json_extract(${SAFE_INTERACTION_METADATA_SQL}, '$.undone_at'), 0) = 0
    ORDER BY ui.timestamp DESC, ui.rowid DESC
    LIMIT 1
  ), 0) = 1`;
}

export function buildInteractiveReaderUpgradeExistsSql(
  articleAlias: string,
): string {
  return `EXISTS (
    SELECT 1 FROM jobs crawl
    WHERE crawl.type = 'article_crawl'
      AND crawl.status = 'completed'
      AND CASE WHEN json_valid(crawl.payload) = 1
               THEN json_extract(crawl.payload, '$.articleId') END = +${articleAlias}.id
      AND CASE WHEN json_valid(crawl.result) = 1
               THEN COALESCE(json_extract(crawl.result, '$.upgraded'), 0) END = 1
      AND CASE WHEN json_valid(crawl.result) = 1
               THEN json_extract(crawl.result, '$.source') END IN ('app_open', 'manual', 'archive')
  )`;
}

/**
 * SQL predicate expecting `articles a`, `feeds f`, and `LEFT JOIN article_ai_metadata am ON am.article_id = a.id`.
 *
 * - Visible active articles (`hidden = 0`) are always eligible for AI enrichment and re-enrichment.
 * - Hidden articles (`hidden = 1`) are eligible ONLY when:
 *   1. Their existing AI metadata is NOT `'ready'` (preserving hidden `hide_on_open` `'ready'` metadata & scores),
 *   2. They were NOT explicitly hidden by the user, AND
 *   3. They are saved, interactively upgraded in the reader (`app_open` / `manual` / `archive`),
 *      or read via non-preference-model auto-hide (`hide_on_open`).
 */
export const AI_ELIGIBLE_VISIBILITY_SQL = `(
  f.enabled = 1
  AND a.cleared_at IS NULL
  AND COALESCE(a.rejected, 0) = 0
  AND COALESCE(a.thumbs_down, 0) = 0
  AND (
    COALESCE(a.hidden, 0) = 0
    OR (
      (COALESCE(am.analysis_status, '') != 'ready' OR am.processed_at IS NULL)
      AND NOT (${buildExplicitHideCheckSql('a')})
      AND (
        COALESCE(a.saved, 0) = 1
        OR ${buildInteractiveReaderUpgradeExistsSql('a')}
        OR (
          COALESCE(a.read, 0) = 1
          AND NOT (${buildPreferenceModelAutoHideCheckSql('a')})
        )
      )
    )
  )
)`;

export function hasExplicitArticleHide(
  articleId: string,
  db = getDb(),
): boolean {
  if (!articleId) return false;
  const row = db
    .prepare(
      `SELECT CASE WHEN ${buildExplicitHideCheckSql('a')} THEN 1 ELSE 0 END AS explicitly_hidden
       FROM articles a
       WHERE a.id = ?`,
    )
    .get(articleId) as { explicitly_hidden: number } | undefined;
  return row?.explicitly_hidden === 1;
}

export function hasPreferenceModelAutoHide(
  articleId: string,
  db = getDb(),
): boolean {
  if (!articleId) return false;
  const row = db
    .prepare(
      `SELECT CASE WHEN ${buildPreferenceModelAutoHideCheckSql('a')} THEN 1 ELSE 0 END AS pref_auto_hidden
       FROM articles a
       WHERE a.id = ?`,
    )
    .get(articleId) as { pref_auto_hidden: number } | undefined;
  return row?.pref_auto_hidden === 1;
}

export function isArticleEligibleForAiEnrichment(
  articleId: string,
  options: {
    db?: ReturnType<typeof getDb>;
    allowMissingArticle?: boolean;
  } = {},
): boolean {
  if (!articleId) return false;
  const db = options.db ?? getDb();
  const row = db
    .prepare(
      `SELECT CASE WHEN ${AI_ELIGIBLE_VISIBILITY_SQL} THEN 1 ELSE 0 END AS eligible
       FROM articles a
       JOIN feeds f ON f.id = a.feed_id
       LEFT JOIN article_ai_metadata am ON am.article_id = a.id
       WHERE a.id = ?`,
    )
    .get(articleId) as { eligible: number } | undefined;

  if (!row) {
    return Boolean(options.allowMissingArticle);
  }
  return row.eligible === 1;
}

export function shouldBlockAiEnrichmentForExistingArticle(
  articleId: string,
  db = getDb(),
): boolean {
  return !isArticleEligibleForAiEnrichment(articleId, {
    db,
    allowMissingArticle: true,
  });
}

export function settlePendingAiMetadataAsSkipped(
  articleIds: string[],
  reason: string,
  options: { now?: number; db?: ReturnType<typeof getDb> } = {},
): number {
  const uniqueIds = [...new Set(articleIds)].filter(Boolean);
  if (uniqueIds.length === 0) return 0;

  const db = options.db ?? getDb();
  const now = options.now ?? Date.now();
  let updated = 0;

  for (let offset = 0; offset < uniqueIds.length; offset += 400) {
    const chunk = uniqueIds.slice(offset, offset + 400);
    const result = db
      .prepare(
        `UPDATE article_ai_metadata
         SET analysis_status = 'skipped',
             analysis_error = ?,
             processed_at = ?
         WHERE analysis_status = 'pending'
           AND article_id IN (${chunk.map(() => '?').join(', ')})`,
      )
      .run(reason, now, ...chunk);
    updated += result.changes;
  }

  return updated;
}

export function settlePendingAiMetadataIfIneligibleForArticles(
  articleIds: string[],
  reason: string,
  options: { now?: number; db?: ReturnType<typeof getDb> } = {},
): number {
  const uniqueIds = [...new Set(articleIds)].filter(Boolean);
  if (uniqueIds.length === 0) return 0;

  const db = options.db ?? getDb();
  const now = options.now ?? Date.now();
  const ineligibleIds: string[] = [];

  for (let offset = 0; offset < uniqueIds.length; offset += 400) {
    const chunk = uniqueIds.slice(offset, offset + 400);
    const rows = db
      .prepare(
        `SELECT a.id
         FROM articles a
         JOIN feeds f ON f.id = a.feed_id
         LEFT JOIN article_ai_metadata am ON am.article_id = a.id
         WHERE a.id IN (${chunk.map(() => '?').join(', ')})
           AND am.analysis_status = 'pending'
           AND NOT (${AI_ELIGIBLE_VISIBILITY_SQL})`,
      )
      .all(...chunk) as Array<{ id: string }>;
    for (const row of rows) {
      ineligibleIds.push(row.id);
    }
  }

  if (ineligibleIds.length === 0) return 0;

  const serializedIds = JSON.stringify(ineligibleIds);
  db.prepare(
    `DELETE FROM jobs
     WHERE type = 'ai_process'
       AND status = 'queued'
       AND CASE WHEN json_valid(payload) = 1
                THEN json_extract(payload, '$.articleId') END IN (
         SELECT value FROM json_each(?)
       )`,
  ).run(serializedIds);

  return settlePendingAiMetadataAsSkipped(ineligibleIds, reason, { now, db });
}

export function settlePendingAiMetadataIfIneligible(
  articleId: string,
  reason: string,
  options: { now?: number; db?: ReturnType<typeof getDb> } = {},
): number {
  return settlePendingAiMetadataIfIneligibleForArticles([articleId], reason, {
    now: options.now,
    db: options.db,
  });
}
