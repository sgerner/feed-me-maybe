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

function hasBodyMediaMarkup(value: string | null | undefined): boolean {
  return Boolean(
    value && /<(?:img|picture|video|audio|iframe|svg|figure)\b/i.test(value),
  );
}

export function inferBodyOriginFromText(
  content: string | null | undefined,
  summary: string | null | undefined,
): Exclude<ArticleBodyOrigin, 'crawled'> {
  const contentLen = stripHtml(content || '').length;
  const summaryLen = stripHtml(summary || '').length;
  if (contentLen === 0 && summaryLen === 0) {
    const hasContentMedia = hasBodyMediaMarkup(content);
    const hasSummaryMedia = hasBodyMediaMarkup(summary);
    if (!hasContentMedia && !hasSummaryMedia) {
      return 'empty';
    }
    if (
      hasContentMedia &&
      !hasSummaryMedia &&
      (content || '').trim() !== (summary || '').trim()
    ) {
      return 'full';
    }
    return 'summary';
  }
  if (contentLen <= summaryLen) {
    return 'summary';
  }
  return 'full';
}

export function normalizePersistedBodyOrigin(options: {
  preferredOrigin?: ArticleBodyOrigin | string | null;
  content: string | null | undefined;
  summary: string | null | undefined;
}): ArticleBodyOrigin {
  const hasContent =
    stripHtml(options.content || '').length > 0 ||
    hasBodyMediaMarkup(options.content);
  const inferred = inferBodyOriginFromText(options.content, options.summary);
  if (inferred === 'empty') {
    return 'empty';
  }
  if (options.preferredOrigin === 'crawled') {
    return hasContent ? 'crawled' : inferred;
  }
  if (options.preferredOrigin === 'summary') {
    return 'summary';
  }
  if (options.preferredOrigin === 'full') {
    return hasContent ? 'full' : inferred;
  }
  return inferred;
}

export function resolveArticleBodyOrigin(options: {
  bodyOrigin?: string | null;
  content: string | null | undefined;
  summary: string | null | undefined;
  hasUpgradedCrawlJob?: boolean;
}): ArticleBodyOrigin {
  const hasContent =
    stripHtml(options.content || '').length > 0 ||
    hasBodyMediaMarkup(options.content);
  if (isArticleBodyOrigin(options.bodyOrigin)) {
    if (options.bodyOrigin === 'crawled' && !hasContent) {
      return inferBodyOriginFromText(options.content, options.summary);
    }
    return options.bodyOrigin;
  }
  if (options.hasUpgradedCrawlJob && hasContent) {
    return 'crawled';
  }
  return inferBodyOriginFromText(options.content, options.summary);
}

export function shouldCrawlArticleBody(
  origin: ArticleBodyOrigin,
  cssSelector?: string | null,
): boolean {
  if (origin === 'crawled') {
    return false;
  }
  if (origin === 'empty' || origin === 'summary') {
    return true;
  }
  return Boolean(cssSelector?.trim());
}
