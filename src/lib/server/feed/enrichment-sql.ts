/**
 * Shared SQLite readiness and permanent-truncation predicates for full-text
 * extraction, AI enrichment waves, resume reconciliation, and SystemOne ranking.
 *
 * Kept pure with zero runtime imports so worker, ranking, and resume modules
 * share a single SQL contract without circular dependencies or load side effects.
 */

export type CrawlEligibilitySqlOptions = {
  requireArticleUrl?: boolean;
  allowCrawledSelectorMismatch?: boolean;
  reextractCrawledWithSelector?: boolean;
  allowUnauthenticatedReextract?: boolean;
  legacyContentMaxChars?: number;
  authFingerprintExpr?: string;
  blockSkippedCompleted?: boolean;
  transientFailureNowExpr?: string;
  transientCooldownMs?: number;
};

export function sqlArticleNeedsEligibleCrawl(
  articleAlias = 'a',
  feedAlias = 'f',
  options?: CrawlEligibilitySqlOptions,
): string {
  if (!options) {
    return `(
    ${feedAlias}.fetch_full_text = 1
    AND (${articleAlias}.read = 0 OR ${articleAlias}.saved = 1)
    AND NOT (
      ${articleAlias}.saved = 1
      AND length(strip_html(COALESCE(${articleAlias}.content, ''))) > 0
    )
    AND TRIM(COALESCE(NULLIF(TRIM(${articleAlias}.external_url), ''), ${articleAlias}.url, '')) != ''
    AND (
      COALESCE(${articleAlias}.body_origin, '') IN ('empty', 'summary')
      OR (
        COALESCE(${articleAlias}.body_origin, '') = 'full'
        AND (
          TRIM(COALESCE(${feedAlias}.css_selector, '')) != ''
          OR TRIM(COALESCE(${feedAlias}.remove_selector, '')) != ''
        )
      )
      OR (
        COALESCE(${articleAlias}.body_origin, '') = 'crawled'
        AND EXISTS (
          SELECT 1 FROM jobs crawl_prev
          WHERE crawl_prev.type = 'article_crawl'
            AND crawl_prev.status = 'completed'
            AND CASE WHEN json_valid(crawl_prev.payload) = 1
                     THEN json_extract(crawl_prev.payload, '$.articleId') END = +${articleAlias}.id
            AND (
              (
                TRIM(COALESCE(${feedAlias}.css_selector, '')) != ''
                AND TRIM(COALESCE(
                  CASE WHEN json_valid(crawl_prev.payload) = 1
                       THEN json_extract(crawl_prev.payload, '$.cssSelector') END,
                  ''
                )) != TRIM(COALESCE(${feedAlias}.css_selector, ''))
              )
              OR TRIM(COALESCE(
                CASE WHEN json_valid(crawl_prev.payload) = 1
                     THEN json_extract(crawl_prev.payload, '$.removeSelector') END,
                ''
              )) != TRIM(COALESCE(${feedAlias}.remove_selector, ''))
            )
        )
      )
      OR (
        COALESCE(${articleAlias}.body_origin, '') NOT IN ('empty', 'summary', 'full', 'crawled')
        AND (
          TRIM(COALESCE(${feedAlias}.css_selector, '')) != ''
          OR TRIM(COALESCE(${feedAlias}.remove_selector, '')) != ''
          OR length(strip_html(COALESCE(${articleAlias}.content, ''))) <= length(strip_html(COALESCE(${articleAlias}.summary, '')))
          OR (
            length(strip_html(COALESCE(${articleAlias}.summary, ''))) = 0
            AND length(strip_html(COALESCE(${articleAlias}.content, ''))) < 400
          )
        )
      )
    )
    AND NOT EXISTS (
      SELECT 1 FROM jobs crawl_done
      WHERE crawl_done.rowid = (
        SELECT crawl_latest.rowid FROM jobs crawl_latest
        WHERE crawl_latest.type = 'article_crawl'
          AND crawl_latest.status IN ('completed', 'failed')
          AND CASE WHEN json_valid(crawl_latest.payload) = 1
                   THEN json_extract(crawl_latest.payload, '$.articleId') END = +${articleAlias}.id
        ORDER BY COALESCE(crawl_latest.completed_at, crawl_latest.created_at) DESC, crawl_latest.rowid DESC
        LIMIT 1
      )
        AND (
          crawl_done.status = 'failed'
          OR COALESCE(
            CASE WHEN json_valid(crawl_done.result) = 1
                 THEN json_extract(crawl_done.result, '$.status') END,
            ''
          ) != 'skipped'
        )
        AND TRIM(COALESCE(
          CASE WHEN json_valid(crawl_done.payload) = 1
               THEN json_extract(crawl_done.payload, '$.cssSelector') END,
          ''
        )) = TRIM(COALESCE(${feedAlias}.css_selector, ''))
        AND TRIM(COALESCE(
          CASE WHEN json_valid(crawl_done.payload) = 1
               THEN json_extract(crawl_done.payload, '$.removeSelector') END,
          ''
        )) = TRIM(COALESCE(${feedAlias}.remove_selector, ''))
        AND CASE
              WHEN json_valid(crawl_done.payload) = 1
               AND json_extract(crawl_done.payload, '$.useProxy') IN (1, true)
              THEN 1 ELSE 0
            END = CASE WHEN COALESCE(${feedAlias}.use_proxy, 0) != 0 THEN 1 ELSE 0 END
    )
  )`;
  }

  const requireArticleUrl = options.requireArticleUrl !== false;
  const legacyMaxChars = Math.max(
    0,
    Math.floor(options.legacyContentMaxChars ?? 400),
  );
  const transientCooldownMs = Math.max(
    0,
    Math.floor(options.transientCooldownMs ?? 5 * 60 * 1000),
  );
  const originClauses: string[] = [
    `COALESCE(${articleAlias}.body_origin, '') IN ('empty', 'summary', 'feed_summary', 'feed_excerpt')`,
    `(
        COALESCE(${articleAlias}.body_origin, '') IN ('full', 'feed', 'feed_full')
        AND (
          TRIM(COALESCE(${feedAlias}.css_selector, '')) != ''
          OR TRIM(COALESCE(${feedAlias}.remove_selector, '')) != ''
          OR (
            length(strip_html(COALESCE(${articleAlias}.summary, ''))) = 0
            AND length(strip_html(COALESCE(${articleAlias}.content, ''))) = 0
            AND COALESCE(${articleAlias}.body_origin, '') IN ('feed', 'feed_full')
          )
        )
      )`,
  ];

  if (options.reextractCrawledWithSelector) {
    originClauses.push(`(
        COALESCE(${articleAlias}.body_origin, '') IN ('crawled', 'extracted')
        AND (
          TRIM(COALESCE(${feedAlias}.css_selector, '')) != ''
          OR TRIM(COALESCE(${feedAlias}.remove_selector, '')) != ''
        )
      )`);
  } else if (options.allowCrawledSelectorMismatch !== false) {
    originClauses.push(`(
        COALESCE(${articleAlias}.body_origin, '') IN ('crawled', 'extracted')
        AND EXISTS (
          SELECT 1 FROM jobs crawl_prev
          WHERE crawl_prev.type = 'article_crawl'
            AND crawl_prev.status = 'completed'
            AND CASE WHEN json_valid(crawl_prev.payload) = 1
                     THEN json_extract(crawl_prev.payload, '$.articleId') END = +${articleAlias}.id
            AND (
              (
                TRIM(COALESCE(${feedAlias}.css_selector, '')) != ''
                AND TRIM(COALESCE(
                  CASE WHEN json_valid(crawl_prev.payload) = 1
                       THEN json_extract(crawl_prev.payload, '$.cssSelector') END,
                  ''
                )) != TRIM(COALESCE(${feedAlias}.css_selector, ''))
              )
              OR TRIM(COALESCE(
                CASE WHEN json_valid(crawl_prev.payload) = 1
                     THEN json_extract(crawl_prev.payload, '$.removeSelector') END,
                ''
              )) != TRIM(COALESCE(${feedAlias}.remove_selector, ''))
            )
        )
      )`);
  }

  if (options.allowUnauthenticatedReextract) {
    originClauses.push(`(
        COALESCE(${articleAlias}.body_origin, '') IN ('crawled', 'extracted')
        OR EXISTS (
          SELECT 1 FROM jobs crawl_unauth
          WHERE crawl_unauth.type = 'article_crawl'
            AND crawl_unauth.status IN ('completed', 'failed')
            AND CASE WHEN json_valid(crawl_unauth.payload) = 1
                     THEN json_extract(crawl_unauth.payload, '$.articleId') END = +${articleAlias}.id
        )
      )`);
  }

  originClauses.push(`(
        COALESCE(${articleAlias}.body_origin, '') NOT IN ('empty', 'summary', 'full', 'crawled', 'extracted', 'feed', 'feed_full', 'feed_summary', 'feed_excerpt')
        AND (
          TRIM(COALESCE(${feedAlias}.css_selector, '')) != ''
          OR TRIM(COALESCE(${feedAlias}.remove_selector, '')) != ''
          OR length(strip_html(COALESCE(${articleAlias}.content, ''))) <= length(strip_html(COALESCE(${articleAlias}.summary, '')))
          OR length(strip_html(COALESCE(${articleAlias}.content, ''))) <= ${legacyMaxChars}
        )
      )`);

  const completedBlocksClause = options.blockSkippedCompleted
    ? "crawl_done.status = 'completed'"
    : `(
          crawl_done.status = 'completed'
          AND COALESCE(
            CASE WHEN json_valid(crawl_done.result) = 1
                 THEN json_extract(crawl_done.result, '$.status') END,
            ''
          ) != 'skipped'
        )`;

  const failedBlocksClause = options.transientFailureNowExpr
    ? `(
          crawl_done.status = 'failed'
          AND NOT (
            json_valid(crawl_done.result) = 1
            AND json_extract(crawl_done.result, '$.retryable') IN (1, true)
            AND COALESCE(json_extract(crawl_done.result, '$.permanent'), 0) NOT IN (1, true)
            AND COALESCE(json_extract(crawl_done.result, '$.ssrfBlocked'), 0) NOT IN (1, true)
            AND CASE
                  WHEN COALESCE(CAST(json_extract(crawl_done.result, '$.cooldownUntil') AS INTEGER), 0) > 0
                  THEN CAST(json_extract(crawl_done.result, '$.cooldownUntil') AS INTEGER)
                  WHEN COALESCE(CAST(json_extract(crawl_done.result, '$.retryAt') AS INTEGER), 0) > 0
                  THEN CAST(json_extract(crawl_done.result, '$.retryAt') AS INTEGER)
                  WHEN COALESCE(crawl_done.completed_at, crawl_done.created_at) IS NOT NULL
                  THEN COALESCE(crawl_done.completed_at, crawl_done.created_at) + ${transientCooldownMs}
                  ELSE NULL
                END <= ${options.transientFailureNowExpr}
          )
        )`
    : "crawl_done.status = 'failed'";

  const authMatchClause = options.authFingerprintExpr
    ? `AND TRIM(COALESCE(
          CASE WHEN json_valid(crawl_done.payload) = 1
               THEN json_extract(crawl_done.payload, '$.authFingerprint') END,
          ''
        )) = ${options.authFingerprintExpr}`
    : '';

  return `(
    COALESCE(${feedAlias}.fetch_full_text, 0) = 1
    AND (COALESCE(${articleAlias}.read, 0) = 0 OR COALESCE(${articleAlias}.saved, 0) = 1)
    AND NOT (
      COALESCE(${articleAlias}.saved, 0) = 1
      AND length(strip_html(COALESCE(${articleAlias}.content, ''))) > 0
    )
    ${requireArticleUrl ? `AND TRIM(COALESCE(NULLIF(TRIM(${articleAlias}.external_url), ''), ${articleAlias}.url, '')) != ''` : ''}
    AND (
      ${originClauses.join('\n      OR ')}
    )
    AND NOT EXISTS (
      SELECT 1 FROM jobs crawl_done
      WHERE crawl_done.rowid = (
        SELECT crawl_latest.rowid FROM jobs crawl_latest
        WHERE crawl_latest.type = 'article_crawl'
          AND crawl_latest.status IN ('completed', 'failed')
          AND CASE WHEN json_valid(crawl_latest.payload) = 1
                   THEN json_extract(crawl_latest.payload, '$.articleId') END = +${articleAlias}.id
        ORDER BY COALESCE(crawl_latest.completed_at, crawl_latest.created_at) DESC, crawl_latest.rowid DESC
        LIMIT 1
      )
        AND (
          ${failedBlocksClause}
          OR ${completedBlocksClause}
        )
        ${authMatchClause}
        AND TRIM(COALESCE(
          CASE WHEN json_valid(crawl_done.payload) = 1
               THEN json_extract(crawl_done.payload, '$.cssSelector') END,
          ''
        )) = TRIM(COALESCE(${feedAlias}.css_selector, ''))
        AND TRIM(COALESCE(
          CASE WHEN json_valid(crawl_done.payload) = 1
               THEN json_extract(crawl_done.payload, '$.removeSelector') END,
          ''
        )) = TRIM(COALESCE(${feedAlias}.remove_selector, ''))
        AND CASE
              WHEN json_valid(crawl_done.payload) = 1
               AND json_extract(crawl_done.payload, '$.useProxy') IN (1, true)
              THEN 1 ELSE 0
            END = CASE WHEN COALESCE(${feedAlias}.use_proxy, 0) != 0 THEN 1 ELSE 0 END
    )
  )`;
}

export function sqlArticleCrawlUnsettled(
  articleAlias = 'a',
  feedAlias = 'f',
  activeArticleIdExpr = `+${articleAlias}.id`,
): string {
  return `(
    EXISTS (
      SELECT 1 FROM jobs crawl_active
      WHERE crawl_active.type = 'article_crawl'
        AND crawl_active.status IN ('queued', 'processing')
        AND CASE WHEN json_valid(crawl_active.payload) = 1
                 THEN json_extract(crawl_active.payload, '$.articleId') END = ${activeArticleIdExpr}
    )
    OR ${sqlArticleNeedsEligibleCrawl(articleAlias, feedAlias)}
  )`;
}

function sqlArticleHasTerminalAiFailure(
  articleAlias = 'a',
  activeArticleIdExpr = `+${articleAlias}.id`,
): string {
  return `(
    NOT EXISTS (
      SELECT 1 FROM jobs ai_retry_active
      WHERE ai_retry_active.type = 'ai_process'
        AND ai_retry_active.status IN ('queued', 'processing')
        AND CASE WHEN json_valid(ai_retry_active.payload) = 1
                 THEN json_extract(ai_retry_active.payload, '$.articleId') END = ${activeArticleIdExpr}
    )
    AND (
      EXISTS (
        SELECT 1 FROM jobs ai_latest_settled
        WHERE ai_latest_settled.rowid = (
          SELECT ai_s.rowid FROM jobs ai_s
          WHERE ai_s.type = 'ai_process'
            AND ai_s.status IN ('completed', 'failed')
            AND CASE WHEN json_valid(ai_s.payload) = 1
                     THEN json_extract(ai_s.payload, '$.articleId') END = ${activeArticleIdExpr}
          ORDER BY COALESCE(ai_s.completed_at, ai_s.created_at) DESC, ai_s.rowid DESC
          LIMIT 1
        )
          AND ai_latest_settled.status = 'failed'
      )
      OR EXISTS (
        SELECT 1 FROM article_ai_metadata am_failed_ready
        WHERE am_failed_ready.article_id = ${articleAlias}.id
          AND am_failed_ready.analysis_status = 'ready'
          AND am_failed_ready.processed_at IS NULL
          AND COALESCE(am_failed_ready.analysis_error, '') != ''
      )
    )
  )`;
}

export function sqlArticlePendingAiEnrichment(articleAlias = 'a'): string {
  return `(
    (COALESCE(${articleAlias}.read, 0) = 0 OR COALESCE(${articleAlias}.saved, 0) = 1)
    AND NOT EXISTS (
      SELECT 1 FROM article_ai_metadata am_done
      WHERE am_done.article_id = ${articleAlias}.id
        AND (
          (am_done.analysis_status = 'ready' AND am_done.processed_at IS NOT NULL)
          OR am_done.analysis_status IN ('failed', 'skipped')
        )
    )
    AND NOT ${sqlArticleHasTerminalAiFailure(articleAlias)}
    AND (
      length(strip_html(COALESCE(${articleAlias}.summary, ''))) > 0
      OR length(strip_html(COALESCE(${articleAlias}.content, ''))) > 0
    )
    AND (
      EXISTS (
        SELECT 1 FROM article_ai_metadata am_pending
        WHERE am_pending.article_id = ${articleAlias}.id
          AND (
            am_pending.analysis_status = 'pending'
            OR (
              am_pending.analysis_status = 'ready'
              AND am_pending.processed_at IS NULL
            )
          )
      )
      OR NOT EXISTS (
        SELECT 1 FROM jobs ai_done
        WHERE ai_done.type = 'ai_process'
          AND CASE WHEN json_valid(ai_done.payload) = 1
                   THEN json_extract(ai_done.payload, '$.articleId') END = +${articleAlias}.id
          AND (
            ai_done.status = 'failed'
            OR (
              ai_done.status = 'completed'
              AND COALESCE(
                CASE WHEN json_valid(ai_done.result) = 1
                     THEN json_extract(ai_done.result, '$.skipped') END,
                0
              ) != 1
            )
          )
      )
    )
  )`;
}

export function sqlArticleAiUnsettled(
  articleAlias = 'a',
  activeArticleIdExpr = `+${articleAlias}.id`,
): string {
  return `(
    EXISTS (
      SELECT 1 FROM jobs ai_active
      WHERE ai_active.type = 'ai_process'
        AND ai_active.status IN ('queued', 'processing')
        AND CASE WHEN json_valid(ai_active.payload) = 1
                 THEN json_extract(ai_active.payload, '$.articleId') END = ${activeArticleIdExpr}
    )
    OR ${sqlArticlePendingAiEnrichment(articleAlias)}
  )`;
}

export function sqlArticleAiWaveHeld(
  articleAlias = 'a',
  activeArticleIdExpr = `+${articleAlias}.id`,
): string {
  return `(
    EXISTS (
      SELECT 1 FROM jobs ai_active
      WHERE ai_active.type = 'ai_process'
        AND ai_active.status IN ('queued', 'processing')
        AND CASE WHEN json_valid(ai_active.payload) = 1
                 THEN json_extract(ai_active.payload, '$.articleId') END = ${activeArticleIdExpr}
    )
    OR (
      (COALESCE(${articleAlias}.read, 0) = 0 OR COALESCE(${articleAlias}.saved, 0) = 1)
      AND (
        length(strip_html(COALESCE(${articleAlias}.summary, ''))) > 0
        OR length(strip_html(COALESCE(${articleAlias}.content, ''))) > 0
      )
      AND NOT EXISTS (
        SELECT 1 FROM article_ai_metadata am_done
        WHERE am_done.article_id = ${articleAlias}.id
          AND (
            (am_done.analysis_status = 'ready' AND am_done.processed_at IS NOT NULL)
            OR am_done.analysis_status IN ('failed', 'skipped')
          )
      )
      AND NOT ${sqlArticleHasTerminalAiFailure(articleAlias, activeArticleIdExpr)}
      AND (
        EXISTS (
          SELECT 1 FROM article_ai_metadata am_pending
          WHERE am_pending.article_id = ${articleAlias}.id
            AND (
              am_pending.analysis_status = 'pending'
              OR (
                am_pending.analysis_status = 'ready'
                AND am_pending.processed_at IS NULL
              )
            )
        )
        OR (
          EXISTS (
            SELECT 1 FROM jobs ai_wave
            WHERE ai_wave.type = 'ai_process'
              AND ai_wave.status IN ('queued', 'processing')
          )
          AND NOT EXISTS (
            SELECT 1 FROM jobs ai_done
            WHERE ai_done.type = 'ai_process'
              AND CASE WHEN json_valid(ai_done.payload) = 1
                       THEN json_extract(ai_done.payload, '$.articleId') END = +${articleAlias}.id
              AND (
                ai_done.status = 'failed'
                OR (
                  ai_done.status = 'completed'
                  AND COALESCE(
                    CASE WHEN json_valid(ai_done.result) = 1
                         THEN json_extract(ai_done.result, '$.skipped') END,
                    0
                  ) != 1
                )
              )
          )
        )
      )
    )
  )`;
}

export function sqlHasPermanentTruncationFailure(
  articleAlias = 'a',
  metaAlias = 'am',
): string {
  return `(
    (
      (
        ${metaAlias}.analysis_status = 'failed'
        OR (
          ${metaAlias}.analysis_status = 'ready'
          AND ${metaAlias}.processed_at IS NULL
        )
      )
      AND (
        lower(COALESCE(${metaAlias}.analysis_error, '')) LIKE '%truncat%'
        OR lower(COALESCE(${metaAlias}.analysis_error, '')) LIKE '%output limit%'
        OR lower(COALESCE(${metaAlias}.analysis_error, '')) LIKE '%token limit%'
      )
    )
    OR EXISTS (
      SELECT 1 FROM jobs trunc
      WHERE trunc.type IN ('article_crawl', 'ai_process')
        AND CASE WHEN json_valid(trunc.payload) = 1
                 THEN json_extract(trunc.payload, '$.articleId') END = +${articleAlias}.id
        AND (
          COALESCE(
            CASE WHEN json_valid(trunc.result) = 1
                 THEN json_extract(trunc.result, '$.truncation') END,
            0
          ) = 1
          OR COALESCE(
            CASE WHEN json_valid(trunc.result) = 1
                 THEN json_extract(trunc.result, '$.permanentTruncation') END,
            0
          ) = 1
          OR (
            trunc.type = 'ai_process'
            AND trunc.status = 'failed'
            AND (
              lower(COALESCE(trunc.error_message, '')) LIKE '%truncat%'
              OR lower(COALESCE(trunc.error_message, '')) LIKE '%output limit%'
              OR lower(COALESCE(trunc.error_message, '')) LIKE '%token limit%'
            )
          )
        )
    )
  )`;
}
