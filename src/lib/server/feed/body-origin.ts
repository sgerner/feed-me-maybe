import { stripHtml } from '#lib/server/normalization.ts';

export const ARTICLE_BODY_ORIGINS = [
  'empty',
  'summary',
  'full',
  'crawled',
] as const;

export type ArticleBodyOrigin = (typeof ARTICLE_BODY_ORIGINS)[number];

const RICH_MEDIA_RE = /<(?:img|picture|video|audio|svg|iframe)\b/i;
const BLOCK_STRUCTURE_TAG_RE =
  /<(?:h[1-6]|ul|ol|pre|blockquote|table|figure)\b/i;
const CLOSE_P_FOLLOWED_BY_OPEN_P_RE = /<\/p\s*>[\s\S]*?<p(?:\s|>|\/)/i;

function hasMultiBlockArticleHtml(raw: string): boolean {
  return (
    BLOCK_STRUCTURE_TAG_RE.test(raw) || CLOSE_P_FOLLOWED_BY_OPEN_P_RE.test(raw)
  );
}

export function isArticleBodyOrigin(
  value: unknown,
): value is ArticleBodyOrigin {
  return (
    value === 'empty' ||
    value === 'summary' ||
    value === 'full' ||
    value === 'crawled'
  );
}

/**
 * Normalize legacy or incompatible provenance strings (including reconciled
 * `content_source` values `'extracted'`, `'feed'`, `'feed_full'`,
 * `'feed_summary'`, and `'feed_excerpt'`) into `ArticleBodyOrigin`.
 */
export function normalizeLegacyBodyOrigin(
  origin: unknown,
  summary?: unknown,
  content?: unknown,
): ArticleBodyOrigin | null {
  if (isArticleBodyOrigin(origin)) {
    return origin;
  }
  if (origin === 'extracted') {
    return 'crawled';
  }
  if (origin === 'feed' || origin === 'feed_full') {
    return inferBodyOriginFromText(summary, content) === 'empty'
      ? 'empty'
      : 'full';
  }
  if (
    origin === 'summary' ||
    origin === 'feed_summary' ||
    origin === 'feed_excerpt'
  ) {
    return inferBodyOriginFromText(summary, content) === 'empty'
      ? 'empty'
      : 'summary';
  }
  return null;
}

export function hasStoredArticleBody(
  content: unknown,
  summary?: unknown,
): boolean {
  if (typeof content === 'string' && content.length > 0) {
    if (stripHtml(content).length > 0 || RICH_MEDIA_RE.test(content)) {
      return true;
    }
  }
  if (typeof summary === 'string' && summary.length > 0) {
    if (stripHtml(summary).length > 0) {
      return true;
    }
  }
  return false;
}

export function inferBodyOriginFromText(
  summary: unknown,
  content: unknown,
): 'empty' | 'summary' | 'full' {
  const rawSummary = typeof summary === 'string' ? summary.trim() : '';
  const rawContent = typeof content === 'string' ? content.trim() : '';
  const summaryPlain = rawSummary ? stripHtml(rawSummary) : '';
  const contentPlain = rawContent ? stripHtml(rawContent) : '';
  const summaryPlainLen = summaryPlain.length;
  const contentPlainLen = contentPlain.length;
  const hasMedia = rawContent.length > 0 && RICH_MEDIA_RE.test(rawContent);

  if (!summaryPlainLen && !contentPlainLen && !hasMedia && !rawSummary) {
    return 'empty';
  }
  if (
    contentPlainLen <= summaryPlainLen &&
    !hasMedia &&
    (contentPlainLen > 0 || summaryPlainLen > 0 || !rawContent)
  ) {
    return 'summary';
  }
  if (
    !hasMedia &&
    contentPlainLen >= 480 &&
    contentPlainLen > summaryPlainLen &&
    contentPlainLen <= 1200 &&
    !hasMultiBlockArticleHtml(rawContent)
  ) {
    if (contentPlainLen < 1200 && /(?:\.\.\.|…)+$/u.test(contentPlain)) {
      return 'summary';
    }
    const summaryPrefix = summaryPlain.replace(/(?:\.\.\.|…)+$/u, '').trimEnd();
    if (summaryPrefix.length >= 470 && contentPlain.startsWith(summaryPrefix)) {
      return 'summary';
    }
  }
  return 'full';
}

export function resolveArticleBodyOrigin(input: {
  bodyOrigin?: unknown;
  contentSource?: unknown;
  summary?: unknown;
  content?: unknown;
}): ArticleBodyOrigin {
  const normalized =
    normalizeLegacyBodyOrigin(input.bodyOrigin, input.summary, input.content) ??
    normalizeLegacyBodyOrigin(
      input.contentSource,
      input.summary,
      input.content,
    );
  if (normalized) {
    return normalized;
  }
  return inferBodyOriginFromText(input.summary, input.content);
}

export function normalizePersistedBodyOrigin(
  origin: unknown,
  sanitizedSummary: string,
  sanitizedContent: string,
): ArticleBodyOrigin {
  const hasSummary =
    stripHtml(sanitizedSummary).length > 0 ||
    RICH_MEDIA_RE.test(sanitizedSummary);
  const hasContent =
    stripHtml(sanitizedContent).length > 0 ||
    RICH_MEDIA_RE.test(sanitizedContent);
  if (!hasSummary && !hasContent) {
    return 'empty';
  }
  const normalized = normalizeLegacyBodyOrigin(
    origin,
    sanitizedSummary,
    sanitizedContent,
  );
  if (
    normalized === 'crawled' ||
    normalized === 'full' ||
    normalized === 'summary'
  ) {
    return normalized;
  }
  return inferBodyOriginFromText(sanitizedSummary, sanitizedContent);
}

export function shouldCrawlArticleBody(
  origin: ArticleBodyOrigin,
  cssSelector?: string | null,
  removeSelector?: string | null,
): boolean {
  if (origin === 'crawled') return false;
  if (origin === 'empty' || origin === 'summary') return true;
  if (origin === 'full') {
    return Boolean(cssSelector?.trim() || removeSelector?.trim());
  }
  return false;
}

export function hasProtectedSavedArticleBody(row: {
  saved?: number | boolean | null;
  body_origin?: string | null;
  summary?: string | null;
  content?: string | null;
}): boolean {
  if (!row.saved) return false;
  const rawContent = typeof row.content === 'string' ? row.content : '';
  const contentLen = stripHtml(rawContent).length;
  const hasRichMedia = rawContent.length > 0 && RICH_MEDIA_RE.test(rawContent);
  if (row.body_origin === 'crawled' || row.body_origin === 'full') {
    return contentLen > 0 || hasRichMedia;
  }
  if (hasRichMedia) {
    return true;
  }
  const summaryLen = stripHtml(row.summary || '').length;
  return contentLen > 0 && contentLen > summaryLen;
}

export function sqlArticleNeedsEligibleCrawl(
  articleAlias = 'a',
  feedAlias = 'f',
): string {
  return `(
    COALESCE(${feedAlias}.fetch_full_text, 0) = 1
    AND TRIM(COALESCE(NULLIF(TRIM(${articleAlias}.external_url), ''), ${articleAlias}.url, '')) != ''
    AND (COALESCE(${articleAlias}.read, 0) = 0 OR COALESCE(${articleAlias}.saved, 0) = 1)
    AND NOT (
      COALESCE(${articleAlias}.saved, 0) = 1
      AND length(strip_html(COALESCE(${articleAlias}.content, ''))) > 0
      AND (
        COALESCE(${articleAlias}.body_origin, '') IN ('full', 'crawled')
        OR length(strip_html(COALESCE(${articleAlias}.content, ''))) > length(strip_html(COALESCE(${articleAlias}.summary, '')))
      )
    )
    AND (
      COALESCE(${articleAlias}.body_origin, '') IN ('empty', 'summary')
      OR (
        COALESCE(${articleAlias}.body_origin, '') = 'full'
        AND TRIM(COALESCE(${feedAlias}.css_selector, '')) != ''
      )
      OR (
        COALESCE(${articleAlias}.body_origin, '') = 'crawled'
        AND TRIM(COALESCE(${feedAlias}.css_selector, '')) != ''
        AND EXISTS (
          SELECT 1 FROM jobs prev
          WHERE prev.type = 'article_crawl'
            AND prev.status = 'completed'
            AND CASE WHEN json_valid(prev.payload) = 1
                     THEN json_extract(prev.payload, '$.articleId') END = +${articleAlias}.id
            AND NOT (
              json_valid(prev.payload) = 1
              AND json_extract(prev.payload, '$.forceOverwrite') IN (1, true)
              AND json_type(prev.payload, '$.cssSelector') IS NULL
            )
            AND TRIM(COALESCE(
                  CASE WHEN json_valid(prev.payload) = 1
                       THEN json_extract(prev.payload, '$.cssSelector') END,
                  ''
                )) != TRIM(COALESCE(${feedAlias}.css_selector, ''))
        )
      )
      OR (
        COALESCE(${articleAlias}.body_origin, '') NOT IN ('empty', 'summary', 'full', 'crawled')
        AND (
          TRIM(COALESCE(${feedAlias}.css_selector, '')) != ''
          OR length(strip_html(COALESCE(${articleAlias}.content, ''))) <= length(strip_html(COALESCE(${articleAlias}.summary, '')))
        )
      )
    )
    AND NOT EXISTS (
      SELECT 1 FROM jobs latest
      WHERE latest.rowid = (
        SELECT j2.rowid FROM jobs j2
        WHERE j2.type = 'article_crawl'
          AND j2.status IN ('completed', 'failed')
          AND CASE WHEN json_valid(j2.payload) = 1
                   THEN json_extract(j2.payload, '$.articleId') END = +${articleAlias}.id
        ORDER BY COALESCE(j2.completed_at, j2.created_at) DESC, j2.rowid DESC
        LIMIT 1
      )
        AND (
          latest.status = 'failed'
          OR COALESCE(
            CASE WHEN json_valid(latest.result) = 1
                 THEN json_extract(latest.result, '$.status') END,
            ''
          ) != 'skipped'
          OR COALESCE(
            CASE WHEN json_valid(latest.result) = 1
                 THEN json_extract(latest.result, '$.reason') END,
            ''
          ) = 'article_saved'
        )
        AND (
          (
            json_valid(latest.payload) = 1
            AND json_extract(latest.payload, '$.forceOverwrite') IN (1, true)
            AND json_type(latest.payload, '$.cssSelector') IS NULL
            AND json_type(latest.payload, '$.useProxy') IS NULL
          )
          OR (
            TRIM(COALESCE(
                  CASE WHEN json_valid(latest.payload) = 1
                       THEN json_extract(latest.payload, '$.cssSelector') END,
                  ''
                )) = TRIM(COALESCE(${feedAlias}.css_selector, ''))
            AND CASE
                  WHEN json_valid(latest.payload) = 1
                   AND json_extract(latest.payload, '$.useProxy') IN (1, true)
                  THEN 1 ELSE 0
                END = CASE WHEN COALESCE(${feedAlias}.use_proxy, 0) != 0 THEN 1 ELSE 0 END
          )
        )
    )
  )`;
}
