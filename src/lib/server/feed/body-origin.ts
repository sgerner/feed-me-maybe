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
