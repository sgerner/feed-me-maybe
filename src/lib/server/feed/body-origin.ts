import { stripHtml } from '#lib/server/normalization.ts';

export type ArticleBodyOrigin = 'empty' | 'summary' | 'full' | 'crawled';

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

export function inferBodyOriginFromText(
  summary: unknown,
  content: unknown,
): 'empty' | 'summary' | 'full' {
  const rawSummary = typeof summary === 'string' ? summary.trim() : '';
  const rawContent = typeof content === 'string' ? content.trim() : '';
  const summaryPlainLen = rawSummary ? stripHtml(rawSummary).length : 0;
  const contentPlainLen = rawContent ? stripHtml(rawContent).length : 0;

  if (!summaryPlainLen && !contentPlainLen && !rawSummary && !rawContent) {
    return 'empty';
  }
  if (
    contentPlainLen <= summaryPlainLen &&
    (contentPlainLen > 0 || summaryPlainLen > 0 || !rawContent)
  ) {
    return 'summary';
  }
  return 'full';
}

export function resolveArticleBodyOrigin(input: {
  bodyOrigin?: unknown;
  summary?: unknown;
  content?: unknown;
  hasUpgradedCrawlJob?: boolean;
}): ArticleBodyOrigin {
  if (isArticleBodyOrigin(input.bodyOrigin)) {
    return input.bodyOrigin;
  }
  if (input.hasUpgradedCrawlJob) {
    return 'crawled';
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
