/**
 * Shared SQLite readiness and permanent-truncation predicates for full-text
 * extraction, AI enrichment waves, resume reconciliation and local ranking.
 *
 * Kept pure with zero runtime imports so worker, ranking, and resume modules
 * share a single SQL contract without circular dependencies or load side effects.
 */

/**
 * Options for `sqlArticleNeedsEligibleCrawl`.
 *
 * Note: When passing positional `?` placeholders, `transientFailureNowExpr`
 * appears before `authFingerprintExpr` in the generated SQL.
 */
export type CrawlEligibilitySqlOptions = {
  requireArticleUrl?: boolean;
  allowCrawledSelectorMismatch?: boolean;
  reextractCrawledWithSelector?: boolean;
  allowUnauthenticatedReextract?: boolean;
  legacyContentMaxChars?: number;
  authFingerprintExpr?: string;
  transientFailureNowExpr?: string;
  transientCooldownMs?: number;
};

function sqlHasRichMediaArticleTag(contentExpr: string): string {
  return `(
    lower(${contentExpr}) GLOB '*<img[ >\t\n\r/]*'
    OR lower(${contentExpr}) GLOB '*<picture[ >\t\n\r/]*'
    OR lower(${contentExpr}) GLOB '*<video[ >\t\n\r/]*'
    OR lower(${contentExpr}) GLOB '*<audio[ >\t\n\r/]*'
    OR lower(${contentExpr}) GLOB '*<svg[ >\t\n\r/]*'
    OR lower(${contentExpr}) GLOB '*<iframe[ >\t\n\r/]*'
  )`;
}

/**
 * Matches saved articles that already hold a non-empty full or crawled body
 * (or legacy unknown-origin body inferred as full via rich media or length),
 * keeping saved summary/empty items eligible for full-text crawl upgrades.
 */
export function sqlSavedArticleHasProtectedFullBody(
  articleAlias = 'a',
): string {
  const contentExpr = `COALESCE(${articleAlias}.content, '')`;
  const summaryExpr = `COALESCE(${articleAlias}.summary, '')`;
  const originExpr = `COALESCE(${articleAlias}.body_origin, '')`;
  const hasRichMedia = sqlHasRichMediaArticleTag(contentExpr);
  const hasNonEmptyContent = `(
    length(strip_html(${contentExpr})) > 0
    OR ${hasRichMedia}
  )`;
  const isFullOrCrawledOrigin = `(
    ${originExpr} IN ('full', 'crawled', 'extracted', 'feed', 'feed_full')
    OR (
      ${originExpr} NOT IN (
        'empty', 'summary', 'feed_summary', 'feed_excerpt',
        'full', 'crawled', 'extracted', 'feed', 'feed_full'
      )
      AND (
        ${hasRichMedia}
        OR length(strip_html(${contentExpr})) > length(strip_html(${summaryExpr}))
      )
    )
  )`;
  return `(
    COALESCE(${articleAlias}.saved, 0) = 1
    AND ${hasNonEmptyContent}
    AND ${isFullOrCrawledOrigin}
  )`;
}

export function sqlArticleNeedsEligibleCrawl(
  articleAlias = 'a',
  feedAlias = 'f',
  options?: CrawlEligibilitySqlOptions,
): string {
  if (!options) {
    return `(
    ${feedAlias}.fetch_full_text = 1
    AND (${articleAlias}.read = 0 OR ${articleAlias}.saved = 1)
    AND NOT ${sqlSavedArticleHasProtectedFullBody(articleAlias)}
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
              OR TRIM(COALESCE(
                CASE WHEN json_valid(crawl_prev.payload) = 1
                     THEN json_extract(crawl_prev.payload, '$.urlRewriteRules') END,
                ''
              )) != TRIM(COALESCE(${feedAlias}.url_rewrite_rules, ''))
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
          AND (
            crawl_latest.status = 'failed'
            OR COALESCE(
              CASE WHEN json_valid(crawl_latest.result) = 1
                   THEN json_extract(crawl_latest.result, '$.status') END,
              ''
            ) != 'skipped'
          )
        ORDER BY COALESCE(crawl_latest.completed_at, crawl_latest.created_at) DESC, crawl_latest.rowid DESC
        LIMIT 1
      )
        AND (
          TRIM(COALESCE(
            CASE WHEN json_valid(crawl_done.payload) = 1
                 THEN json_extract(crawl_done.payload, '$.articleUrl') END,
            ''
          )) = ''
          OR TRIM(COALESCE(
            CASE WHEN json_valid(crawl_done.payload) = 1
                 THEN json_extract(crawl_done.payload, '$.articleUrl') END,
            ''
          )) = TRIM(COALESCE(NULLIF(TRIM(${articleAlias}.external_url), ''), ${articleAlias}.url, ''))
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
        AND TRIM(COALESCE(
          CASE WHEN json_valid(crawl_done.payload) = 1
               THEN json_extract(crawl_done.payload, '$.urlRewriteRules') END,
          ''
        )) = TRIM(COALESCE(${feedAlias}.url_rewrite_rules, ''))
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
              OR TRIM(COALESCE(
                CASE WHEN json_valid(crawl_prev.payload) = 1
                     THEN json_extract(crawl_prev.payload, '$.urlRewriteRules') END,
                ''
              )) != TRIM(COALESCE(${feedAlias}.url_rewrite_rules, ''))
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
    AND NOT ${sqlSavedArticleHasProtectedFullBody(articleAlias)}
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
          AND (
            crawl_latest.status = 'failed'
            OR COALESCE(
              CASE WHEN json_valid(crawl_latest.result) = 1
                   THEN json_extract(crawl_latest.result, '$.status') END,
              ''
            ) != 'skipped'
          )
        ORDER BY COALESCE(crawl_latest.completed_at, crawl_latest.created_at) DESC, crawl_latest.rowid DESC
        LIMIT 1
      )
        AND (
          ${failedBlocksClause}
          OR crawl_done.status = 'completed'
        )
        ${authMatchClause}
        AND (
          TRIM(COALESCE(
            CASE WHEN json_valid(crawl_done.payload) = 1
                 THEN json_extract(crawl_done.payload, '$.articleUrl') END,
            ''
          )) = ''
          OR TRIM(COALESCE(NULLIF(TRIM(${articleAlias}.external_url), ''), ${articleAlias}.url, '')) = ''
          OR TRIM(COALESCE(
            CASE WHEN json_valid(crawl_done.payload) = 1
                 THEN json_extract(crawl_done.payload, '$.articleUrl') END,
            ''
          )) = TRIM(COALESCE(NULLIF(TRIM(${articleAlias}.external_url), ''), ${articleAlias}.url, ''))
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
        AND TRIM(COALESCE(
          CASE WHEN json_valid(crawl_done.payload) = 1
               THEN json_extract(crawl_done.payload, '$.urlRewriteRules') END,
          ''
        )) = TRIM(COALESCE(${feedAlias}.url_rewrite_rules, ''))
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

export const RECENT_AI_STALE_UPGRADE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

function resolveRecentAiStaleCutoffSql(recentCutoffExpr?: string): string {
  const trimmed = recentCutoffExpr?.trim();
  if (trimmed) return trimmed;
  return `(CAST(unixepoch('subsec') * 1000 AS INTEGER) - ${RECENT_AI_STALE_UPGRADE_WINDOW_MS})`;
}

export function sqlArticleHasReadableText(articleAlias = 'a'): string {
  return `(
    length(strip_html(COALESCE(${articleAlias}.summary, ''))) > 0
    OR length(strip_html(COALESCE(${articleAlias}.content, ''))) > 0
  )`;
}

export function sqlActiveAiModelScope(): string {
  return `COALESCE(
    (
      SELECT CASE
        WHEN TRIM(COALESCE(pc.provider_id, '')) = ''
         AND TRIM(COALESCE(pc.model_id, '')) = ''
         AND RTRIM(TRIM(COALESCE(pc.custom_base_url, '')), '/') = ''
        THEN ''
        ELSE TRIM(COALESCE(pc.provider_id, ''))
          || char(10)
          || TRIM(COALESCE(pc.model_id, ''))
          || char(10)
          || RTRIM(TRIM(COALESCE(pc.custom_base_url, '')), '/')
      END
      FROM provider_configs pc
      WHERE pc.enabled = 1
        AND COALESCE(
          (SELECT s.value FROM app_settings s WHERE s.key = 'ai_enabled'),
          'true'
        ) != 'false'
      ORDER BY pc.updated_at DESC, pc.id DESC
      LIMIT 1
    ),
    ''
  )`;
}

function sqlMetadataModelScope(metaAlias: string): string {
  return `(
    CASE
      WHEN TRIM(COALESCE(${metaAlias}.provider_id, '')) = ''
       AND TRIM(COALESCE(${metaAlias}.model_id, '')) = ''
       AND RTRIM(TRIM(COALESCE(${metaAlias}.custom_base_url, '')), '/') = ''
      THEN ''
      ELSE TRIM(COALESCE(${metaAlias}.provider_id, ''))
        || char(10)
        || TRIM(COALESCE(${metaAlias}.model_id, ''))
        || char(10)
        || RTRIM(TRIM(COALESCE(${metaAlias}.custom_base_url, '')), '/')
    END
  )`;
}

export function sqlAiFailedJobMatchesCurrentRefresh(
  jobAlias: string,
  articleAlias = 'a',
  activeArticleIdExpr = `+${articleAlias}.id`,
  activeScopeSql = sqlActiveAiModelScope(),
): string {
  return `(
    COALESCE(
      CASE WHEN json_valid(${jobAlias}.result) = 1
           THEN json_extract(${jobAlias}.result, '$.identityUnavailable') END,
      0
    ) NOT IN (1, true)
    AND NOT EXISTS (
      SELECT 1 FROM jobs c_after_fail
      WHERE c_after_fail.type = 'article_crawl'
        AND c_after_fail.status = 'completed'
        AND CASE WHEN json_valid(c_after_fail.payload) = 1
                 THEN json_extract(c_after_fail.payload, '$.articleId') END = ${activeArticleIdExpr}
        AND CASE WHEN json_valid(c_after_fail.result) = 1
                 THEN json_extract(c_after_fail.result, '$.upgraded') END = 1
        AND COALESCE(
          CASE WHEN json_valid(c_after_fail.result) = 1
               THEN json_extract(c_after_fail.result, '$.promptUnchanged') END,
          0
        ) != 1
        AND COALESCE(c_after_fail.completed_at, c_after_fail.created_at, 0) >
            COALESCE(${jobAlias}.completed_at, ${jobAlias}.created_at, 0)
    )
    AND CASE
      WHEN json_valid(${jobAlias}.result) = 1
       AND (
         COALESCE(json_extract(${jobAlias}.result, '$.requestIdentity'), 0) IN (1, true)
         OR COALESCE(json_extract(${jobAlias}.result, '$.promptHash'), '') != ''
       )
      THEN COALESCE(json_extract(${jobAlias}.result, '$.promptHash'), '') = (
        SELECT article_prompt_hash(
          a_ph.title,
          a_ph.author,
          a_ph.categories,
          a_ph.summary,
          a_ph.content
        )
        FROM articles a_ph
        WHERE a_ph.id = ${articleAlias}.id
      )
      ELSE (
        SELECT COALESCE(a_ts.updated_at, 0) <= MAX(
          COALESCE(a_ts.created_at, 0),
          COALESCE(${jobAlias}.completed_at, ${jobAlias}.created_at, 0),
          COALESCE(a_ts.saved_at, 0),
          COALESCE(a_ts.read_at, 0)
        )
        FROM articles a_ts
        WHERE a_ts.id = ${articleAlias}.id
      )
    END
    AND CASE
      WHEN json_valid(${jobAlias}.result) = 1
       AND COALESCE(json_extract(${jobAlias}.result, '$.requestIdentity'), 0) IN (1, true)
      THEN (
        ${activeScopeSql} = ''
        OR COALESCE(json_extract(${jobAlias}.result, '$.modelScope'), '') = ${activeScopeSql}
      )
      ELSE (
        COALESCE(
          CASE WHEN json_valid(${jobAlias}.result) = 1
               THEN json_extract(${jobAlias}.result, '$.modelScope') END,
          ''
        ) = ''
        OR ${activeScopeSql} = ''
        OR CASE WHEN json_valid(${jobAlias}.result) = 1
                THEN json_extract(${jobAlias}.result, '$.modelScope') END = ${activeScopeSql}
      )
    END
  )`;
}

export function sqlAiIdentityUnavailableFailureActive(
  jobAlias: string,
  articleAlias = 'a',
  activeArticleIdExpr = `+${articleAlias}.id`,
): string {
  const attemptBaselineExpr = `COALESCE(
    CASE WHEN json_valid(${jobAlias}.result) = 1
         THEN json_extract(${jobAlias}.result, '$.attemptStartedAt') END,
    ${jobAlias}.created_at,
    0
  )`;
  return `(
    json_valid(${jobAlias}.result) = 1
    AND COALESCE(json_extract(${jobAlias}.result, '$.identityUnavailable'), 0) IN (1, true)
    AND NOT EXISTS (
      SELECT 1 FROM jobs ai_newer
      WHERE ai_newer.type = 'ai_process'
        AND ai_newer.status IN ('completed', 'failed')
        AND CASE WHEN json_valid(ai_newer.payload) = 1
                 THEN json_extract(ai_newer.payload, '$.articleId') END = ${activeArticleIdExpr}
        AND (
          COALESCE(ai_newer.completed_at, ai_newer.created_at, 0) >
            COALESCE(${jobAlias}.completed_at, ${jobAlias}.created_at, 0)
          OR (
            COALESCE(ai_newer.completed_at, ai_newer.created_at, 0) =
              COALESCE(${jobAlias}.completed_at, ${jobAlias}.created_at, 0)
            AND ai_newer.rowid > ${jobAlias}.rowid
          )
        )
    )
    AND NOT EXISTS (
      SELECT 1 FROM jobs c_after_fail
      WHERE c_after_fail.type = 'article_crawl'
        AND c_after_fail.status = 'completed'
        AND CASE WHEN json_valid(c_after_fail.payload) = 1
                 THEN json_extract(c_after_fail.payload, '$.articleId') END = ${activeArticleIdExpr}
        AND CASE WHEN json_valid(c_after_fail.result) = 1
                 THEN json_extract(c_after_fail.result, '$.upgraded') END = 1
        AND COALESCE(
          CASE WHEN json_valid(c_after_fail.result) = 1
               THEN json_extract(c_after_fail.result, '$.promptUnchanged') END,
          0
        ) != 1
        AND COALESCE(c_after_fail.completed_at, c_after_fail.created_at, 0) >
            ${attemptBaselineExpr}
    )
    AND (
      SELECT COALESCE(a_ts.updated_at, 0) <= MAX(
        COALESCE(a_ts.created_at, 0),
        ${attemptBaselineExpr},
        COALESCE(a_ts.saved_at, 0),
        COALESCE(a_ts.read_at, 0)
      )
      FROM articles a_ts
      WHERE a_ts.id = ${articleAlias}.id
    )
  )`;
}

export function sqlArticleReadyRefreshTerminallyFailed(
  articleAlias = 'a',
  metaAlias = 'am',
  activeArticleIdExpr = `+${articleAlias}.id`,
  activeScopeSql = sqlActiveAiModelScope(),
): string {
  const metaScopeSql = sqlMetadataModelScope(metaAlias);
  return `(
    ${metaAlias}.analysis_status = 'ready'
    AND ${metaAlias}.processed_at IS NULL
    AND COALESCE(${metaAlias}.analysis_error, '') != ''
    AND NOT EXISTS (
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
          AND (
            (
              ${sqlAiFailedJobMatchesCurrentRefresh(
                'ai_latest_settled',
                articleAlias,
                activeArticleIdExpr,
                activeScopeSql,
              )}
              AND (
                COALESCE(
                  CASE WHEN json_valid(ai_latest_settled.result) = 1
                       THEN json_extract(ai_latest_settled.result, '$.requestIdentity') END,
                  0
                ) IN (1, true)
                OR COALESCE(
                  CASE WHEN json_valid(ai_latest_settled.result) = 1
                       THEN json_extract(ai_latest_settled.result, '$.modelScope') END,
                  ''
                ) != ''
                OR ${metaScopeSql} = ''
                OR ${activeScopeSql} = ''
                OR ${metaScopeSql} = ${activeScopeSql}
              )
            )
            OR ${sqlAiIdentityUnavailableFailureActive(
              'ai_latest_settled',
              articleAlias,
              activeArticleIdExpr,
            )}
          )
      )
      OR (
        NOT EXISTS (
          SELECT 1 FROM jobs ai_any_settled
          WHERE ai_any_settled.type = 'ai_process'
            AND ai_any_settled.status IN ('completed', 'failed')
            AND CASE WHEN json_valid(ai_any_settled.payload) = 1
                     THEN json_extract(ai_any_settled.payload, '$.articleId') END = ${activeArticleIdExpr}
        )
        AND (
          ${metaScopeSql} = ''
          OR ${activeScopeSql} = ''
          OR ${metaScopeSql} = ${activeScopeSql}
        )
      )
    )
  )`;
}

export function sqlArticleHasRecentStaleAiUpgrade(
  articleAlias = 'a',
  metaAlias = 'am',
  recentCutoffExpr?: string,
  options?: { requireNullProcessedAt?: boolean },
): string {
  const cutoffSql = resolveRecentAiStaleCutoffSql(recentCutoffExpr);
  const requireNullProcessedAt = options?.requireNullProcessedAt === true;

  const visibleStaleClause = requireNullProcessedAt
    ? `(
        ${metaAlias}.processed_at IS NULL
        AND (
          MAX(
            COALESCE(${articleAlias}.updated_at, 0),
            COALESCE(${articleAlias}.fetched_at, 0),
            COALESCE(${metaAlias}.created_at, 0)
          ) >= ${cutoffSql}
          OR EXISTS (
            SELECT 1 FROM jobs c_recent
            WHERE c_recent.type = 'article_crawl'
              AND c_recent.status = 'completed'
              AND CASE WHEN json_valid(c_recent.payload) = 1
                       THEN json_extract(c_recent.payload, '$.articleId') END = +${articleAlias}.id
              AND CASE WHEN json_valid(c_recent.result) = 1
                       THEN json_extract(c_recent.result, '$.upgraded') END = 1
              AND COALESCE(c_recent.completed_at, c_recent.created_at) >= ${cutoffSql}
          )
        )
      )`
    : `(
        (
          ${metaAlias}.processed_at IS NULL
          AND (
            MAX(
              COALESCE(${articleAlias}.updated_at, 0),
              COALESCE(${articleAlias}.fetched_at, 0),
              COALESCE(${metaAlias}.created_at, 0)
            ) >= ${cutoffSql}
            OR EXISTS (
              SELECT 1 FROM jobs c_recent
              WHERE c_recent.type = 'article_crawl'
                AND c_recent.status = 'completed'
                AND CASE WHEN json_valid(c_recent.payload) = 1
                         THEN json_extract(c_recent.payload, '$.articleId') END = +${articleAlias}.id
                AND CASE WHEN json_valid(c_recent.result) = 1
                         THEN json_extract(c_recent.result, '$.upgraded') END = 1
                AND COALESCE(c_recent.completed_at, c_recent.created_at) >= ${cutoffSql}
            )
          )
        )
        OR (
          ${metaAlias}.processed_at IS NOT NULL
          AND EXISTS (
            SELECT 1 FROM jobs c_recent
            WHERE c_recent.type = 'article_crawl'
              AND c_recent.status = 'completed'
              AND CASE WHEN json_valid(c_recent.payload) = 1
                       THEN json_extract(c_recent.payload, '$.articleId') END = +${articleAlias}.id
              AND CASE WHEN json_valid(c_recent.result) = 1
                       THEN json_extract(c_recent.result, '$.upgraded') END = 1
              AND CASE WHEN json_valid(c_recent.result) = 1
                       THEN json_extract(c_recent.result, '$.source') END IN ('app_open', 'manual', 'archive')
              AND COALESCE(c_recent.completed_at, c_recent.created_at) > ${metaAlias}.processed_at
              AND COALESCE(c_recent.completed_at, c_recent.created_at) >= ${cutoffSql}
          )
        )
      )`;

  const hiddenStaleClause = requireNullProcessedAt
    ? `(
        ${metaAlias}.processed_at IS NULL
        AND EXISTS (
          SELECT 1 FROM jobs ic_recent
          WHERE ic_recent.type = 'article_crawl'
            AND ic_recent.status = 'completed'
            AND CASE WHEN json_valid(ic_recent.payload) = 1
                     THEN json_extract(ic_recent.payload, '$.articleId') END = +${articleAlias}.id
            AND CASE WHEN json_valid(ic_recent.result) = 1
                     THEN json_extract(ic_recent.result, '$.upgraded') END = 1
            AND CASE WHEN json_valid(ic_recent.result) = 1
                     THEN json_extract(ic_recent.result, '$.source') END IN ('app_open', 'manual', 'archive')
            AND COALESCE(ic_recent.completed_at, ic_recent.created_at) >= ${cutoffSql}
        )
      )`
    : `EXISTS (
        SELECT 1 FROM jobs ic_recent
        WHERE ic_recent.type = 'article_crawl'
          AND ic_recent.status = 'completed'
          AND CASE WHEN json_valid(ic_recent.payload) = 1
                   THEN json_extract(ic_recent.payload, '$.articleId') END = +${articleAlias}.id
          AND CASE WHEN json_valid(ic_recent.result) = 1
                   THEN json_extract(ic_recent.result, '$.upgraded') END = 1
          AND CASE WHEN json_valid(ic_recent.result) = 1
                   THEN json_extract(ic_recent.result, '$.source') END IN ('app_open', 'manual', 'archive')
          AND COALESCE(ic_recent.completed_at, ic_recent.created_at) >= ${cutoffSql}
          AND (
            ${metaAlias}.processed_at IS NULL
            OR COALESCE(ic_recent.completed_at, ic_recent.created_at) > ${metaAlias}.processed_at
          )
      )`;

  return `(
    COALESCE(${articleAlias}.read, 0) = 1
    AND COALESCE(${articleAlias}.saved, 0) = 0
    AND ${metaAlias}.analysis_status = 'ready'
    AND (
      (
        COALESCE(${articleAlias}.hidden, 0) = 0
        AND ${visibleStaleClause}
      )
      OR (
        COALESCE(${articleAlias}.hidden, 0) = 1
        AND ${hiddenStaleClause}
      )
    )
  )`;
}

export function sqlArticleEligibleForBackgroundAi(
  articleAlias = 'a',
  metaAlias = 'am',
  recentCutoffExpr?: string,
): string {
  return `(
    (COALESCE(${articleAlias}.hidden, 0) = 0 AND COALESCE(${articleAlias}.read, 0) = 0)
    OR COALESCE(${articleAlias}.saved, 0) = 1
    OR ${sqlArticleHasRecentStaleAiUpgrade(articleAlias, metaAlias, recentCutoffExpr)}
  )`;
}

function sqlArticleEligibleForPendingAiState(
  articleAlias: string,
  recentCutoffExpr?: string,
): string {
  return `(
    (COALESCE(${articleAlias}.hidden, 0) = 0 AND COALESCE(${articleAlias}.read, 0) = 0)
    OR COALESCE(${articleAlias}.saved, 0) = 1
    OR EXISTS (
      SELECT 1 FROM article_ai_metadata am_stale
      WHERE am_stale.article_id = ${articleAlias}.id
        AND ${sqlArticleHasRecentStaleAiUpgrade(
          articleAlias,
          'am_stale',
          recentCutoffExpr,
          { requireNullProcessedAt: true },
        )}
    )
  )`;
}

export function sqlArticlePendingAiEnrichment(
  articleAlias = 'a',
  recentCutoffExpr?: string,
): string {
  const stateEligibleSql = sqlArticleEligibleForPendingAiState(
    articleAlias,
    recentCutoffExpr,
  );
  return `(
    ${stateEligibleSql}
    AND NOT EXISTS (
      SELECT 1 FROM article_ai_metadata am_done
      WHERE am_done.article_id = ${articleAlias}.id
        AND (
          (am_done.analysis_status = 'ready' AND am_done.processed_at IS NOT NULL)
          OR am_done.analysis_status IN ('failed', 'skipped')
        )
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
              AND NOT ${sqlArticleReadyRefreshTerminallyFailed(
                articleAlias,
                'am_pending',
                `+${articleAlias}.id`,
              )}
            )
          )
      )
      OR (
        NOT EXISTS (
          SELECT 1 FROM article_ai_metadata am_any
          WHERE am_any.article_id = ${articleAlias}.id
        )
        AND NOT EXISTS (
          SELECT 1 FROM jobs ai_done
          WHERE ai_done.type = 'ai_process'
            AND CASE WHEN json_valid(ai_done.payload) = 1
                     THEN json_extract(ai_done.payload, '$.articleId') END = +${articleAlias}.id
            AND (
              (
                ai_done.status = 'failed'
                AND (
                  ${sqlAiFailedJobMatchesCurrentRefresh(
                    'ai_done',
                    articleAlias,
                    `+${articleAlias}.id`,
                  )}
                  OR ${sqlAiIdentityUnavailableFailureActive(
                    'ai_done',
                    articleAlias,
                    `+${articleAlias}.id`,
                  )}
                )
              )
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
    AND CASE
          WHEN ${stateEligibleSql}
          THEN ${sqlArticleHasReadableText(articleAlias)}
          ELSE 0
        END = 1
  )`;
}

export function sqlArticleAiUnsettled(
  articleAlias = 'a',
  activeArticleIdExpr = `+${articleAlias}.id`,
  recentCutoffExpr?: string,
): string {
  return `(
    EXISTS (
      SELECT 1 FROM jobs ai_active
      WHERE ai_active.type = 'ai_process'
        AND ai_active.status IN ('queued', 'processing')
        AND CASE WHEN json_valid(ai_active.payload) = 1
                 THEN json_extract(ai_active.payload, '$.articleId') END = ${activeArticleIdExpr}
    )
    OR ${sqlArticlePendingAiEnrichment(articleAlias, recentCutoffExpr)}
  )`;
}

export function sqlArticleAiWaveHeld(
  articleAlias = 'a',
  activeArticleIdExpr = `+${articleAlias}.id`,
  recentCutoffExpr?: string,
): string {
  const stateEligibleSql = sqlArticleEligibleForPendingAiState(
    articleAlias,
    recentCutoffExpr,
  );
  return `(
    EXISTS (
      SELECT 1 FROM jobs ai_active
      WHERE ai_active.type = 'ai_process'
        AND ai_active.status IN ('queued', 'processing')
        AND CASE WHEN json_valid(ai_active.payload) = 1
                 THEN json_extract(ai_active.payload, '$.articleId') END = ${activeArticleIdExpr}
    )
    OR (
      ${stateEligibleSql}
      AND NOT EXISTS (
        SELECT 1 FROM article_ai_metadata am_done
        WHERE am_done.article_id = ${articleAlias}.id
          AND (
            (am_done.analysis_status = 'ready' AND am_done.processed_at IS NOT NULL)
            OR am_done.analysis_status IN ('failed', 'skipped')
          )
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
                AND NOT ${sqlArticleReadyRefreshTerminallyFailed(
                  articleAlias,
                  'am_pending',
                  activeArticleIdExpr,
                )}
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
            SELECT 1 FROM article_ai_metadata am_any
            WHERE am_any.article_id = ${articleAlias}.id
          )
          AND NOT EXISTS (
            SELECT 1 FROM jobs ai_done
            WHERE ai_done.type = 'ai_process'
              AND CASE WHEN json_valid(ai_done.payload) = 1
                       THEN json_extract(ai_done.payload, '$.articleId') END = +${articleAlias}.id
              AND (
                (
                  ai_done.status = 'failed'
                  AND (
                    ${sqlAiFailedJobMatchesCurrentRefresh(
                      'ai_done',
                      articleAlias,
                      activeArticleIdExpr,
                    )}
                    OR ${sqlAiIdentityUnavailableFailureActive(
                      'ai_done',
                      articleAlias,
                      activeArticleIdExpr,
                    )}
                  )
                )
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
      AND CASE
            WHEN ${stateEligibleSql}
            THEN ${sqlArticleHasReadableText(articleAlias)}
            ELSE 0
          END = 1
    )
  )`;
}

export function sqlHasPermanentTruncationFailure(
  articleAlias = 'a',
  metaAlias = 'am',
  activeScopeSql = sqlActiveAiModelScope(),
): string {
  return `(
    (
      (
        ${metaAlias}.analysis_status = 'failed'
        OR ${sqlArticleReadyRefreshTerminallyFailed(
          articleAlias,
          metaAlias,
          `+${articleAlias}.id`,
          activeScopeSql,
        )}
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
          trunc.type != 'ai_process'
          OR ${sqlAiFailedJobMatchesCurrentRefresh(
            'trunc',
            articleAlias,
            `+${articleAlias}.id`,
            activeScopeSql,
          )}
        )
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
