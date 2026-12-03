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
}): ArticleBodyOrigin {
  if (isArticleBodyOrigin(input.bodyOrigin)) {
    return input.bodyOrigin;
  }
  if (input.bodyOrigin === 'extracted') return 'crawled';
  if (input.bodyOrigin === 'feed' || input.bodyOrigin === 'feed_full') {
    return 'full';
  }
  if (
    input.bodyOrigin === 'feed_summary' ||
    input.bodyOrigin === 'feed_excerpt'
  ) {
    return 'summary';
  }
  return inferBodyOriginFromText(input.summary, input.content);
}

export function normalizePersistedBodyOrigin(
  origin: unknown,
  sanitizedSummary: string | null | undefined,
  sanitizedContent: string | null | undefined,
): ArticleBodyOrigin {
  if (origin === 'extracted' || origin === 'crawled') {
    return 'crawled';
  }
  const summaryText = sanitizedSummary ?? '';
  const contentText = sanitizedContent ?? '';
  const hasSummary = summaryText.trim().length > 0;
  const hasContent = contentText.trim().length > 0;
  if (!hasSummary && !hasContent) {
    return 'empty';
  }
  if (origin === 'full' || origin === 'feed' || origin === 'feed_full') {
    return 'full';
  }
  if (
    origin === 'summary' ||
    origin === 'feed_summary' ||
    origin === 'feed_excerpt'
  ) {
    return 'summary';
  }
  return inferBodyOriginFromText(summaryText, contentText);
}

export function shouldCrawlArticleBody(
  origin: ArticleBodyOrigin,
  cssSelector?: string | null,
): boolean;
export function shouldCrawlArticleBody(input: {
  bodyOrigin?: unknown;
  content?: unknown;
  summary?: unknown;
  cssSelector?: string | null;
  hasCustomSelector?: boolean;
}): boolean;
export function shouldCrawlArticleBody(
  originOrInput:
    | ArticleBodyOrigin
    | {
        bodyOrigin?: unknown;
        content?: unknown;
        summary?: unknown;
        cssSelector?: string | null;
        hasCustomSelector?: boolean;
      },
  cssSelector?: string | null,
): boolean {
  const origin =
    typeof originOrInput === 'string'
      ? originOrInput
      : resolveArticleBodyOrigin(originOrInput);
  const hasSelector =
    typeof originOrInput === 'string'
      ? Boolean(cssSelector?.trim())
      : Boolean(
          originOrInput.hasCustomSelector || originOrInput.cssSelector?.trim(),
        );
  if (origin === 'crawled') return false;
  if (origin === 'empty' || origin === 'summary') return true;
  if (origin === 'full') return hasSelector;
  return false;
}
