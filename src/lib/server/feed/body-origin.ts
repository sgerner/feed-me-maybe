import { stripHtml } from '#lib/server/normalization.ts';

export type ArticleBodyOrigin = 'empty' | 'summary' | 'full' | 'crawled';

const TRUNCATED_SUMMARY_MIN_PLAIN_CHARS = 450;
const LEGACY_TEASER_MAX_PLAIN_CHARS = 1200;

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

function isTruncatedPreviewTeaser(
  summaryPlain: string,
  contentPlain: string,
): boolean {
  if (
    summaryPlain.length < TRUNCATED_SUMMARY_MIN_PLAIN_CHARS ||
    contentPlain.length <= summaryPlain.length ||
    contentPlain.length >= LEGACY_TEASER_MAX_PLAIN_CHARS
  ) {
    return false;
  }
  const normalizedPrefix = summaryPlain
    .replace(/(?:\.\.\.|…)+\s*$/u, '')
    .trim();
  if (normalizedPrefix.length < 400) {
    return false;
  }
  return contentPlain.startsWith(normalizedPrefix);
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

  if (!summaryPlainLen && !contentPlainLen && !rawSummary && !rawContent) {
    return 'empty';
  }
  if (
    contentPlainLen <= summaryPlainLen &&
    (contentPlainLen > 0 || summaryPlainLen > 0 || !rawContent)
  ) {
    return 'summary';
  }
  if (isTruncatedPreviewTeaser(summaryPlain, contentPlain)) {
    return 'summary';
  }
  return 'full';
}

export function resolveArticleBodyOrigin(input: {
  bodyOrigin?: unknown;
  summary?: unknown;
  content?: unknown;
}): ArticleBodyOrigin {
  if (isArticleBodyOrigin(input.bodyOrigin)) {
    return input.bodyOrigin;
  }
  return inferBodyOriginFromText(input.summary, input.content);
}

export function normalizePersistedBodyOrigin(
  origin: ArticleBodyOrigin | undefined,
  sanitizedSummary: string,
  sanitizedContent: string,
): ArticleBodyOrigin {
  const hasSummary = sanitizedSummary.trim().length > 0;
  const hasContent = sanitizedContent.trim().length > 0;
  if (!hasSummary && !hasContent) {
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
