import { buildPureHideOnOpenWhereClause } from '#lib/server/history.ts';
import {
  resolveArticleBodyOrigin,
  type ArticleBodyOrigin,
} from '#lib/server/feed/body-origin.ts';
import { stripHtml } from '#lib/server/normalization.ts';
import type {
  ArticleCrawlJobPayload,
  CrawlExtractionSettings,
} from '#lib/server/feed/job-queue.ts';

const RICH_MEDIA_BODY_TAG_RE = /<(?:img|picture|video|audio|svg|iframe)\b/i;

function hasStoredArticleBody(content: unknown): boolean {
  const raw = typeof content === 'string' ? content : '';
  return stripHtml(raw).length > 0 || RICH_MEDIA_BODY_TAG_RE.test(raw);
}

export type CrawlPayloadFlags = {
  forceOverwrite: boolean;
  force: boolean;
  interactive: boolean;
};

function parseJsonRecord(
  raw: string | Record<string, unknown> | null | undefined,
): Record<string, unknown> {
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function hasCrawlPayloadFlag(value: unknown): boolean {
  return value === true || value === 1;
}

export function extractCrawlPayloadFlags(
  payloadRaw: string | Record<string, unknown> | null | undefined,
): CrawlPayloadFlags {
  const payload = parseJsonRecord(payloadRaw);
  return {
    forceOverwrite: hasCrawlPayloadFlag(payload.forceOverwrite),
    force: hasCrawlPayloadFlag(payload.force),
    interactive: hasCrawlPayloadFlag(payload.interactive),
  };
}

export function isCrawlResultBlockedFromRetry(
  resultRaw: string | Record<string, unknown> | null | undefined,
  options: { includePermanent?: boolean } = {},
): boolean {
  const result = parseJsonRecord(resultRaw);
  if (hasCrawlPayloadFlag(result.ssrfBlocked)) {
    return true;
  }
  if (
    !options.includePermanent &&
    (hasCrawlPayloadFlag(result.permanent) ||
      result.retryable === false ||
      result.retryable === 0)
  ) {
    return true;
  }
  return false;
}

export function isSavedArticleBlockedFromCrawlRetry(
  article: {
    saved?: unknown;
    bodyOrigin?: unknown;
    summary?: unknown;
    content?: unknown;
  },
  flags: Pick<CrawlPayloadFlags, 'force' | 'forceOverwrite'>,
): boolean {
  if (!article.saved || flags.force) {
    return false;
  }
  if (flags.forceOverwrite) {
    return true;
  }
  if (!hasStoredArticleBody(article.content)) {
    return false;
  }
  const origin = resolveArticleBodyOrigin({
    bodyOrigin: article.bodyOrigin,
    summary: article.summary,
    content: article.content,
  });
  return origin === 'full' || origin === 'crawled';
}

export function buildRetryArticleCrawlPayload(input: {
  articleId: string;
  feedId: string;
  settings: CrawlExtractionSettings;
  existingPayload: string | Record<string, unknown> | null | undefined;
  saved: boolean;
  origin: ArticleBodyOrigin;
}): ArticleCrawlJobPayload {
  const flags = extractCrawlPayloadFlags(input.existingPayload);
  const preserveForceOverwrite =
    flags.forceOverwrite && (!input.saved || flags.force);
  const shouldForce =
    flags.force ||
    (!preserveForceOverwrite &&
      !input.saved &&
      Boolean(
        (input.settings.cssSelector || input.settings.removeSelector) &&
        input.origin === 'full',
      ));
  const shouldInteractive = flags.interactive || input.saved;

  return {
    articleId: input.articleId,
    feedId: input.feedId,
    cssSelector: input.settings.cssSelector,
    removeSelector: input.settings.removeSelector,
    urlRewriteRules: input.settings.urlRewriteRules,
    useProxy: input.settings.useProxy,
    ...(input.settings.authFingerprint
      ? { authFingerprint: input.settings.authFingerprint }
      : {}),
    ...(preserveForceOverwrite ? { forceOverwrite: true } : {}),
    ...(shouldForce ? { force: true } : {}),
    ...(shouldInteractive ? { interactive: true } : {}),
  };
}

/**
 * Matches the expression AST of `idx_jobs_article_lookup` and
 * `idx_jobs_active_article_lookup` so SQLite seeks directly by article ID.
 */
export function sqlCrawlJobArticleIdExpr(jobAlias = 'j'): string {
  return `CASE WHEN json_valid(${jobAlias}.payload) = 1 THEN json_extract(${jobAlias}.payload, '$.articleId') END`;
}

/**
 * Ranks active crawl jobs (`processing`, `queued`) ahead of settled jobs
 * (`completed`, `failed`), then picks the most recent crawl job per article.
 */
export function sqlCrawlJobPriorityOrderBy(jobAlias = 'j'): string {
  return `CASE ${jobAlias}.status
    WHEN 'processing' THEN 0
    WHEN 'queued' THEN 1
    ELSE 2
  END ASC,
  COALESCE(${jobAlias}.completed_at, ${jobAlias}.started_at, ${jobAlias}.created_at) DESC,
  ${jobAlias}.created_at DESC,
  ${jobAlias}.rowid DESC`;
}

/**
 * Ensures only the latest crawl job per article is considered and hides any
 * failed crawl whenever a `queued` or `processing` crawl job exists.
 */
export function sqlIsLatestArticleCrawlJob(
  jobAlias = 'j',
  articleAlias = 'a',
): string {
  return `(
    ${jobAlias}.rowid = (
      SELECT crawl_latest.rowid
      FROM jobs crawl_latest
      WHERE crawl_latest.type = 'article_crawl'
        AND ${sqlCrawlJobArticleIdExpr('crawl_latest')} = +${articleAlias}.id
      ORDER BY ${sqlCrawlJobPriorityOrderBy('crawl_latest')}
      LIMIT 1
    )
    AND NOT EXISTS (
      SELECT 1
      FROM jobs crawl_active
      WHERE crawl_active.type = 'article_crawl'
        AND crawl_active.status IN ('queued', 'processing')
        AND ${sqlCrawlJobArticleIdExpr('crawl_active')} = +${articleAlias}.id
    )
  )`;
}

/**
 * Allows crawl counts and retries on enabled `fetch_full_text = 1` feeds, and
 * on enabled `fetch_full_text = 0` feeds only when the job payload sets
 * `forceOverwrite`, `force`, or `interactive`.
 */
function sqlFeedAllowsCrawlJob(feedAlias = 'f', jobAlias = 'j'): string {
  return `(
    COALESCE(${feedAlias}.enabled, 0) = 1
    AND (
      COALESCE(${feedAlias}.fetch_full_text, 0) = 1
      OR CASE
        WHEN json_valid(${jobAlias}.payload) = 1
          AND (
            json_extract(${jobAlias}.payload, '$.forceOverwrite') IN (1, true)
            OR json_extract(${jobAlias}.payload, '$.force') IN (1, true)
            OR json_extract(${jobAlias}.payload, '$.interactive') IN (1, true)
          )
        THEN 1
        ELSE 0
      END = 1
    )
  )`;
}

/**
 * Includes unread, read, saved hidden teasers, and pure `hide_on_open` opens,
 * while excluding cleared, rejected, thumbs-down, manually hidden, bare
 * `hidden = 1`, and `preference_model` auto-hidden articles.
 */
function sqlArticleCrawlVisibilityEligible(articleAlias = 'a'): string {
  return `(
    ${articleAlias}.cleared_at IS NULL
    AND COALESCE(${articleAlias}.rejected, 0) = 0
    AND COALESCE(${articleAlias}.thumbs_down, 0) = 0
    AND (
      COALESCE(${articleAlias}.hidden, 0) = 0
      OR COALESCE(${articleAlias}.saved, 0) = 1
      OR (
        COALESCE(${articleAlias}.read, 0) = 1
        AND ${buildPureHideOnOpenWhereClause(articleAlias)}
      )
    )
  )`;
}

function sqlHasRichMediaArticleTag(contentExpr: string): string {
  return `(
    lower(${contentExpr}) GLOB '*<img[ >	
/]*'
    OR lower(${contentExpr}) GLOB '*<picture[ >	
/]*'
    OR lower(${contentExpr}) GLOB '*<video[ >	
/]*'
    OR lower(${contentExpr}) GLOB '*<audio[ >	
/]*'
    OR lower(${contentExpr}) GLOB '*<svg[ >	
/]*'
    OR lower(${contentExpr}) GLOB '*<iframe[ >	
/]*'
  )`;
}

/**
 * Protects saved articles from `forceOverwrite` backfills and excludes saved
 * articles that already hold non-empty `full` or `crawled` content unless the
 * crawl payload explicitly sets `force`.
 */
function sqlSavedArticleAllowsCrawlJob(
  articleAlias = 'a',
  jobAlias = 'j',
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
    COALESCE(${articleAlias}.saved, 0) = 0
    OR CASE
      WHEN json_valid(${jobAlias}.payload) = 1
        AND json_extract(${jobAlias}.payload, '$.force') IN (1, true)
      THEN 1
      ELSE 0
    END = 1
    OR (
      CASE
        WHEN json_valid(${jobAlias}.payload) = 1
          AND json_extract(${jobAlias}.payload, '$.forceOverwrite') IN (1, true)
        THEN 1
        ELSE 0
      END = 0
      AND NOT (${hasNonEmptyContent} AND ${isFullOrCrawledOrigin})
    )
  )`;
}

/**
 * Excludes `ssrfBlocked` crawl results unconditionally and optionally excludes
 * permanent HTTP failures (`permanent = true` or `retryable = false`).
 */
function sqlCrawlResultAllowsRetry(
  jobAlias = 'j',
  options: { includePermanent?: boolean } = {},
): string {
  const permanentGuard = options.includePermanent
    ? ''
    : `
    AND CASE
      WHEN json_valid(${jobAlias}.result) = 1
        AND (
          json_extract(${jobAlias}.result, '$.permanent') IN (1, true)
          OR json_type(${jobAlias}.result, '$.retryable') = 'false'
          OR (
            json_type(${jobAlias}.result, '$.retryable') = 'integer'
            AND json_extract(${jobAlias}.result, '$.retryable') = 0
          )
        )
      THEN 1
      ELSE 0
    END = 0`;

  return `(
    CASE
      WHEN json_valid(${jobAlias}.result) = 1
        AND json_extract(${jobAlias}.result, '$.ssrfBlocked') IN (1, true)
      THEN 1
      ELSE 0
    END = 0${permanentGuard}
  )`;
}

/**
 * Unified eligibility predicate for the latest crawl job per article across
 * feed health (`queued`, `processing`, `failed`) and manual/programmatic
 * crawl retries (`failed`).
 */
export function sqlEligibleCrawlJobPredicate(
  options: {
    jobAlias?: string;
    articleAlias?: string;
    feedAlias?: string;
    includePermanent?: boolean;
  } = {},
): string {
  const jobAlias = options.jobAlias ?? 'j';
  const articleAlias = options.articleAlias ?? 'a';
  const feedAlias = options.feedAlias ?? 'f';
  const includePermanent = options.includePermanent ?? true;

  return `(
    ${sqlFeedAllowsCrawlJob(feedAlias, jobAlias)}
    AND ${sqlArticleCrawlVisibilityEligible(articleAlias)}
    AND ${sqlSavedArticleAllowsCrawlJob(articleAlias, jobAlias)}
    AND (
      ${jobAlias}.status != 'failed'
      OR (
        ${sqlCrawlResultAllowsRetry(jobAlias, { includePermanent })}
        AND ${sqlFailedCrawlNeedsRetryBody(articleAlias, feedAlias, jobAlias)}
      )
    )
  )`;
}

/**
 * Excludes failed crawls that a retry could not change: non-forced crawls on
 * already `crawled` (or legacy `extracted`) bodies, and non-forced crawls on
 * non-empty `full` (or legacy `feed`/`feed_full`) bodies when the feed has no
 * CSS or remove selector.
 */
export function sqlFailedCrawlNeedsRetryBody(
  articleAlias = 'a',
  feedAlias = 'f',
  jobAlias = 'j',
): string {
  const origin = `COALESCE(${articleAlias}.body_origin, '')`;
  const contentExpr = `COALESCE(${articleAlias}.content, '')`;
  const hasNonEmptyContent = `(
    length(strip_html(${contentExpr})) > 0
    OR ${sqlHasRichMediaArticleTag(contentExpr)}
  )`;
  const hasForcedPayload = `CASE
    WHEN json_valid(${jobAlias}.payload) = 1
      AND (
        json_extract(${jobAlias}.payload, '$.forceOverwrite') IN (1, true)
        OR json_extract(${jobAlias}.payload, '$.force') IN (1, true)
      )
    THEN 1
    ELSE 0
  END = 1`;

  return `(
    ${hasForcedPayload}
    OR (
      ${origin} NOT IN ('crawled', 'extracted')
      AND (
        ${origin} IN ('', 'empty', 'summary', 'feed_summary', 'feed_excerpt')
        OR (
          ${origin} IN ('full', 'feed', 'feed_full')
          AND NOT ${hasNonEmptyContent}
        )
        OR COALESCE(TRIM(${feedAlias}.css_selector), '') != ''
        OR COALESCE(TRIM(${feedAlias}.remove_selector), '') != ''
      )
    )
  )`;
}

/**
 * Unified `WHERE` clause for counting and selecting retryable failed
 * `article_crawl` jobs (expects the first SQL parameter to bind `j.type = ?`).
 */
export function sqlRetryableFailedCrawlWhereClause(
  options: {
    jobAlias?: string;
    articleAlias?: string;
    feedAlias?: string;
    includePermanent?: boolean;
    filterFeedParam?: boolean;
    excludeFeedCount?: number;
  } = {},
): string {
  const jobAlias = options.jobAlias ?? 'j';
  const articleAlias = options.articleAlias ?? 'a';
  const feedAlias = options.feedAlias ?? 'f';
  const includePermanent = options.includePermanent ?? false;
  const feedFilterClause = options.filterFeedParam
    ? `\n    AND (? IS NULL OR ${articleAlias}.feed_id = ?)`
    : '';
  const excludeFeedsClause =
    options.excludeFeedCount && options.excludeFeedCount > 0
      ? `\n    AND ${articleAlias}.feed_id NOT IN (${Array.from(
          { length: options.excludeFeedCount },
          () => '?',
        ).join(', ')})`
      : '';

  return `${jobAlias}.type = ?
    AND ${jobAlias}.status = 'failed'${feedFilterClause}${excludeFeedsClause}
    AND ${sqlEligibleCrawlJobPredicate({
      jobAlias,
      articleAlias,
      feedAlias,
      includePermanent,
    })}
    AND ${sqlIsLatestArticleCrawlJob(jobAlias, articleAlias)}`;
}
