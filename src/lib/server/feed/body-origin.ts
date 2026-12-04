import type { getDb } from '#lib/server/db/index.ts';
import { stripHtml } from '#lib/server/normalization.ts';

export const ARTICLE_BODY_ORIGINS = [
  'empty',
  'summary',
  'full',
  'crawled',
] as const;

export type ArticleBodyOrigin = (typeof ARTICLE_BODY_ORIGINS)[number];

const RICH_MEDIA_RE = /<(?:img|picture|video|audio|svg|iframe)\b/i;
const MULTI_BLOCK_ARTICLE_HTML_RE =
  /<(?:h[1-6]|ul|ol|pre|blockquote|table|figure)\b|<p\b[\s\S]*?<\/p>[\s\S]*?<p\b/i;

const bodyOriginColumnCache = new WeakMap<object, boolean>();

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
    if (stripHtml(summary).length > 0 || RICH_MEDIA_RE.test(summary)) {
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
  const hasMediaInSummary =
    rawSummary.length > 0 && RICH_MEDIA_RE.test(rawSummary);
  const hasMedia = rawContent.length > 0 && RICH_MEDIA_RE.test(rawContent);

  if (!summaryPlainLen && !contentPlainLen && !hasMedia && !hasMediaInSummary) {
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
    !MULTI_BLOCK_ARTICLE_HTML_RE.test(rawContent) &&
    summaryPlainLen >= 480 &&
    contentPlainLen > summaryPlainLen &&
    contentPlainLen <= 1200
  ) {
    const summaryPrefix = summaryPlain
      .replace(/(?:\.\.\.|…|\[…\]|\[\.\.\.\])+\s*$/u, '')
      .trimEnd();
    if (summaryPrefix.length >= 470 && contentPlain.startsWith(summaryPrefix)) {
      return 'summary';
    }
  }
  return 'full';
}

/**
 * Normalize legacy or incompatible provenance strings (including reconciled
 * `content_source` values `'extracted'`, `'feed'`, `'feed_full'`,
 * `'feed_summary'`, and `'feed_excerpt'`) into `ArticleBodyOrigin`.
 */
export function normalizeLegacyBodyOrigin(
  origin: unknown,
  summaryOrContext?:
    | unknown
    | {
        summary?: unknown;
        content?: unknown;
      },
  content?: unknown,
): ArticleBodyOrigin | null {
  if (typeof origin !== 'string') {
    return null;
  }
  const normalized = origin.trim().toLowerCase();
  if (!normalized) {
    return null;
  }

  const hasContextObject =
    Boolean(summaryOrContext) &&
    typeof summaryOrContext === 'object' &&
    !Array.isArray(summaryOrContext) &&
    content === undefined &&
    ('summary' in (summaryOrContext as Record<string, unknown>) ||
      'content' in (summaryOrContext as Record<string, unknown>));
  const resolvedSummary = hasContextObject
    ? (summaryOrContext as { summary?: unknown }).summary
    : summaryOrContext;
  const resolvedContent = hasContextObject
    ? (summaryOrContext as { content?: unknown }).content
    : content;
  const hasTextArgs =
    resolvedSummary !== undefined || resolvedContent !== undefined;

  if (normalized === 'extracted' || normalized === 'crawled') {
    return 'crawled';
  }
  if (normalized === 'empty') {
    return 'empty';
  }
  if (
    normalized === 'full' ||
    normalized === 'feed' ||
    normalized === 'feed_full'
  ) {
    if (!hasTextArgs) {
      return 'full';
    }
    return inferBodyOriginFromText(resolvedSummary, resolvedContent) === 'empty'
      ? 'empty'
      : 'full';
  }
  if (
    normalized === 'summary' ||
    normalized === 'feed_summary' ||
    normalized === 'feed_excerpt'
  ) {
    if (!hasTextArgs) {
      return 'summary';
    }
    return inferBodyOriginFromText(resolvedSummary, resolvedContent) === 'empty'
      ? 'empty'
      : 'summary';
  }
  return null;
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
  sanitizedSummary?: string,
  sanitizedContent?: string,
): ArticleBodyOrigin {
  const hasTextArgs =
    sanitizedSummary !== undefined || sanitizedContent !== undefined;
  if (hasTextArgs) {
    const summaryText = sanitizedSummary ?? '';
    const contentText = sanitizedContent ?? '';
    const hasSummary =
      stripHtml(summaryText).length > 0 || RICH_MEDIA_RE.test(summaryText);
    const hasContent =
      stripHtml(contentText).length > 0 || RICH_MEDIA_RE.test(contentText);
    if (!hasSummary && !hasContent) {
      return 'empty';
    }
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
  if (normalized === 'empty') {
    return 'empty';
  }
  return hasTextArgs
    ? inferBodyOriginFromText(sanitizedSummary ?? '', sanitizedContent ?? '')
    : 'summary';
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

/**
 * Runtime check for `articles.body_origin` with per-connection caching.
 */
export function hasArticleBodyOriginColumn(
  db: ReturnType<typeof getDb>,
): boolean {
  if (db && typeof db === 'object' && bodyOriginColumnCache.get(db) === true) {
    return true;
  }
  const columns = db.prepare('PRAGMA table_info(articles)').all() as Array<{
    name: string;
  }>;
  const found = columns.some((column) => column.name === 'body_origin');
  if (found && db && typeof db === 'object') {
    bodyOriginColumnCache.set(db, true);
  }
  return found;
}
