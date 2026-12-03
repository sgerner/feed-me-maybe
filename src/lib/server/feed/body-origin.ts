import { stripHtml } from '#lib/server/normalization.ts';

export type ArticleBodyOrigin = 'empty' | 'summary' | 'full' | 'crawled';

const RICH_MEDIA_TAG_RE = /<(?:img|video|audio|iframe|figure|svg)\b/i;
const SUMMARY_TRUNCATION_RAW_THRESHOLD = 480;
const SUMMARY_TRUNCATION_PLAIN_THRESHOLD = 450;
const SUMMARY_PREFIX_MATCH_LENGTH = 400;
const LEGACY_LONG_TEASER_MAX_PLAIN_LENGTH = 1600;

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

export function hasRichMediaHtml(html: unknown): boolean {
  return typeof html === 'string' && RICH_MEDIA_TAG_RE.test(html);
}

export function inferBodyOriginFromText(
  summary: unknown,
  content: unknown,
): 'empty' | 'summary' | 'full' {
  const rawSummary = typeof summary === 'string' ? summary.trim() : '';
  const rawContent = typeof content === 'string' ? content.trim() : '';
  const summaryPlain = rawSummary ? stripHtml(rawSummary).trim() : '';
  const contentPlain = rawContent ? stripHtml(rawContent).trim() : '';

  if (!summaryPlain.length && !contentPlain.length) {
    if (hasRichMediaHtml(rawContent)) return 'full';
    if (rawSummary) return 'summary';
    return 'empty';
  }

  if (contentPlain.length <= summaryPlain.length) {
    return 'summary';
  }

  if (
    !summaryPlain.length &&
    contentPlain.length <= 500 &&
    !hasRichMediaHtml(rawContent)
  ) {
    return 'summary';
  }

  // Legacy/untagged >500-char teasers had `summary` truncated at 500 chars while
  // `content` kept the full <description>/<summary> snippet. Keep moderate-length
  // teasers crawlable without reclassifying multi-thousand-character full articles.
  const summaryLikelyTruncated =
    rawSummary.length >= SUMMARY_TRUNCATION_RAW_THRESHOLD ||
    summaryPlain.length >= SUMMARY_TRUNCATION_PLAIN_THRESHOLD;
  if (
    summaryLikelyTruncated &&
    contentPlain.length < LEGACY_LONG_TEASER_MAX_PLAIN_LENGTH &&
    summaryPlain.length >= SUMMARY_PREFIX_MATCH_LENGTH &&
    contentPlain.startsWith(summaryPlain.slice(0, SUMMARY_PREFIX_MATCH_LENGTH))
  ) {
    return 'summary';
  }

  return 'full';
}

function normalizeLegacyBodyOrigin(value: unknown): ArticleBodyOrigin | null {
  if (isArticleBodyOrigin(value)) {
    return value;
  }
  if (value === 'extracted') {
    return 'crawled';
  }
  if (value === 'feed' || value === 'feed_full') {
    return 'full';
  }
  if (value === 'feed_summary' || value === 'feed_excerpt') {
    return 'summary';
  }
  return null;
}

export function resolveArticleBodyOrigin(input: {
  bodyOrigin?: unknown;
  contentSource?: unknown;
  summary?: unknown;
  content?: unknown;
}): ArticleBodyOrigin {
  const fromBodyOrigin = normalizeLegacyBodyOrigin(input.bodyOrigin);
  if (fromBodyOrigin) {
    return fromBodyOrigin;
  }
  const fromContentSource = normalizeLegacyBodyOrigin(input.contentSource);
  if (fromContentSource) {
    return fromContentSource;
  }
  return inferBodyOriginFromText(input.summary, input.content);
}

export function normalizePersistedBodyOrigin(
  origin: ArticleBodyOrigin | undefined,
  sanitizedSummary: string,
  sanitizedContent: string,
): ArticleBodyOrigin {
  const summaryPlain = stripHtml(sanitizedSummary || '').trim();
  const contentPlain = stripHtml(sanitizedContent || '').trim();
  if (
    !summaryPlain.length &&
    !contentPlain.length &&
    !hasRichMediaHtml(sanitizedContent)
  ) {
    return 'empty';
  }
  if (origin === 'crawled' || origin === 'full' || origin === 'summary') {
    return origin;
  }
  return inferBodyOriginFromText(sanitizedSummary, sanitizedContent);
}

export function shouldCrawlArticleBody(
  origin: ArticleBodyOrigin,
  cssSelector?: string | null,
): boolean {
  if (origin === 'crawled') return false;
  if (origin === 'empty' || origin === 'summary') return true;
  if (origin === 'full') return Boolean(cssSelector?.trim());
  return false;
}
