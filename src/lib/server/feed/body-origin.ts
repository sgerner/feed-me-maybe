import type { getDb } from '#lib/server/db/index.ts';
import { stripHtml } from '#lib/server/normalization.ts';

export const ARTICLE_BODY_ORIGINS = [
  'empty',
  'summary',
  'full',
  'crawled',
] as const;

export type ArticleBodyOrigin = (typeof ARTICLE_BODY_ORIGINS)[number];

const RICH_MEDIA_TAG_RE = /<(?:img|picture|video|audio|svg|iframe)\b/i;
const BLOCK_ELEMENT_TAG_RE =
  /<(?:p|div|li|blockquote|pre|h[1-6]|table|figure|ul|ol)\b/gi;
const LINE_BREAK_TAG_RE = /<br\b/gi;
const TRUNCATED_TEASER_SUFFIX_RE = /(?:\.{3}|…|\[…\]|\[\.{3}\])\s*$/;
const MIN_SINGLE_BLOCK_FULL_TEXT_CHARS = 480;
const MAX_TRUNCATED_TEASER_CHARS = 1200;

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

export function hasStoredArticleBody(value: unknown): boolean {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw) return false;
  if (stripHtml(raw).length > 0) return true;
  return RICH_MEDIA_TAG_RE.test(raw);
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
  const hasMediaInSummary = Boolean(
    rawSummary && RICH_MEDIA_TAG_RE.test(rawSummary),
  );
  const hasMediaInContent = Boolean(
    rawContent && RICH_MEDIA_TAG_RE.test(rawContent),
  );

  if (
    !summaryPlainLen &&
    !contentPlainLen &&
    !hasMediaInSummary &&
    !hasMediaInContent
  ) {
    return 'empty';
  }

  if (!contentPlainLen) {
    if (hasMediaInContent && !hasMediaInSummary && !summaryPlainLen) {
      return 'full';
    }
    return 'summary';
  }

  if (contentPlainLen <= summaryPlainLen) {
    if (hasMediaInContent && !hasMediaInSummary) {
      return 'full';
    }
    return 'summary';
  }

  const blockCount = (rawContent.match(BLOCK_ELEMENT_TAG_RE) ?? []).length;
  const brCount = (rawContent.match(LINE_BREAK_TAG_RE) ?? []).length;
  const hasMultiParagraphPlainText = /\n\s*\n/.test(contentPlain);
  const isMultiBlock =
    blockCount >= 2 || brCount >= 2 || hasMultiParagraphPlainText;

  if (!summaryPlainLen) {
    if (isMultiBlock) {
      return 'full';
    }
    if (
      contentPlainLen < MAX_TRUNCATED_TEASER_CHARS &&
      TRUNCATED_TEASER_SUFFIX_RE.test(contentPlain)
    ) {
      return 'summary';
    }
    return contentPlainLen >= MIN_SINGLE_BLOCK_FULL_TEXT_CHARS
      ? 'full'
      : 'summary';
  }

  if (
    !hasMediaInContent &&
    !isMultiBlock &&
    summaryPlainLen >= MIN_SINGLE_BLOCK_FULL_TEXT_CHARS &&
    contentPlainLen <= MAX_TRUNCATED_TEASER_CHARS
  ) {
    const summaryPrefix = summaryPlain
      .replace(/(?:\.{3}|…|\[…\]|\[\.{3}\])\s*$/u, '')
      .trimEnd();
    if (
      summaryPrefix.length >= MIN_SINGLE_BLOCK_FULL_TEXT_CHARS - 10 &&
      contentPlain.startsWith(summaryPrefix)
    ) {
      return 'summary';
    }
  }

  return 'full';
}

export function normalizeLegacyBodyOrigin(
  rawOrigin: unknown,
  summaryOrContext?:
    | unknown
    | {
        summary?: unknown;
        content?: unknown;
      },
  content?: unknown,
): ArticleBodyOrigin | undefined {
  if (typeof rawOrigin !== 'string') return undefined;
  const normalized = rawOrigin.trim().toLowerCase();
  if (!normalized) return undefined;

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
  const isBothEmpty =
    hasTextArgs &&
    !hasStoredArticleBody(resolvedSummary) &&
    !hasStoredArticleBody(resolvedContent);

  if (normalized === 'extracted' || normalized === 'crawled') {
    return 'crawled';
  }
  if (normalized === 'empty') {
    return 'empty';
  }
  if (normalized === 'feed') {
    if (!hasTextArgs) return 'full';
    return inferBodyOriginFromText(resolvedSummary, resolvedContent);
  }
  if (normalized === 'feed_full' || normalized === 'full') {
    return isBothEmpty ? 'empty' : 'full';
  }
  if (
    normalized === 'summary' ||
    normalized === 'feed_summary' ||
    normalized === 'feed_excerpt'
  ) {
    return isBothEmpty ? 'empty' : 'summary';
  }
  return undefined;
}

export function resolveArticleBodyOrigin(input: {
  bodyOrigin?: unknown;
  contentSource?: unknown;
  summary?: unknown;
  content?: unknown;
}): ArticleBodyOrigin {
  const fromBodyOrigin = normalizeLegacyBodyOrigin(
    input.bodyOrigin,
    input.summary,
    input.content,
  );
  if (fromBodyOrigin) return fromBodyOrigin;

  const fromContentSource = normalizeLegacyBodyOrigin(
    input.contentSource,
    input.summary,
    input.content,
  );
  if (fromContentSource) return fromContentSource;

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
    const hasSummary = hasStoredArticleBody(sanitizedSummary ?? '');
    const hasContent = hasStoredArticleBody(sanitizedContent ?? '');
    if (!hasSummary && !hasContent) {
      return 'empty';
    }
  }
  const normalized = normalizeLegacyBodyOrigin(
    origin,
    sanitizedSummary,
    sanitizedContent,
  );
  if (normalized) {
    return normalized;
  }
  return hasTextArgs
    ? inferBodyOriginFromText(sanitizedSummary ?? '', sanitizedContent ?? '')
    : 'summary';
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

/**
 * Runtime check for `articles.body_origin` so upgraded reader bodies record
 * `'crawled'` provenance seamlessly once #188's schema migration is present,
 * without adding a conflicting migration on this branch.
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
