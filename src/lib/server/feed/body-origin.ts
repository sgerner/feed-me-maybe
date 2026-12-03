import type { getDb } from '#lib/server/db/index.ts';
import { decodeHtmlEntities, stripHtml } from '#lib/server/normalization.ts';

export const ARTICLE_BODY_ORIGINS = [
  'empty',
  'summary',
  'full',
  'crawled',
] as const;

export type ArticleBodyOrigin = (typeof ARTICLE_BODY_ORIGINS)[number];

const RICH_MEDIA_TAG_RE = /<(?:img|picture|video|audio|svg|iframe)\b/i;
const STRUCTURED_FULL_HTML_TAG_RE =
  /<(?:h[1-6]|ul|ol|pre|blockquote|table|figure)\b/i;
const BLOCK_ELEMENT_TAG_RE =
  /<(?:p|div|li|blockquote|pre|h[1-6]|table|figure|ul|ol)\b/gi;
const LINE_BREAK_TAG_RE = /<br\b/gi;
const TRUNCATED_TEASER_SUFFIX_RE = /(?:\.{3}|…|\[…\]|\[\.{3}\])\s*$/;
const MIN_SINGLE_BLOCK_FULL_TEXT_CHARS = 480;
const MAX_TRUNCATED_TEASER_CHARS = 1200;

const bodyOriginColumnCache = new WeakMap<object, boolean>();

function isTagStartCode(code: number): boolean {
  return (
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x61 && code <= 0x7a) ||
    code === 0x21
  );
}

function extractBodyPlainText(raw: string, maxPlainChars = 16_384): string {
  if (!raw || maxPlainChars <= 0) return '';
  let firstLt = raw.indexOf('<');
  if (firstLt === -1) {
    const slice =
      raw.length > maxPlainChars * 8 ? raw.slice(0, maxPlainChars * 8) : raw;
    return stripHtml(slice).slice(0, maxPlainChars);
  }

  const rawLimit = maxPlainChars * 8;
  const chunks: string[] = [];
  let collectedRawChars = 0;
  let textStart = 0;
  let scanPos = firstLt;
  const lower =
    raw.includes('<script') ||
    raw.includes('<SCRIPT') ||
    raw.includes('<style') ||
    raw.includes('<STYLE') ||
    raw.includes('<Script') ||
    raw.includes('<Style')
      ? raw.toLowerCase()
      : null;

  const pushTextSlice = (end: number): boolean => {
    if (end <= textStart) return false;
    const remaining = rawLimit - collectedRawChars;
    const chunk =
      end - textStart > remaining
        ? raw.slice(textStart, textStart + remaining)
        : raw.slice(textStart, end);
    chunks.push(chunk);
    collectedRawChars += chunk.length;
    return collectedRawChars >= rawLimit;
  };

  while (scanPos < raw.length) {
    const lt = firstLt !== -1 ? firstLt : raw.indexOf('<', scanPos);
    firstLt = -1;
    if (lt === -1 || lt + 1 >= raw.length) break;

    if (raw.startsWith('<!--', lt)) {
      if (pushTextSlice(lt)) {
        textStart = raw.length;
        break;
      }
      chunks.push(' ');
      const commentEnd = raw.indexOf('-->', lt + 4);
      if (commentEnd === -1) {
        textStart = raw.length;
        break;
      }
      textStart = commentEnd + 3;
      scanPos = textStart;
      continue;
    }

    if (lower) {
      if (lower.startsWith('<script', lt)) {
        const nextChar = lower.charCodeAt(lt + 7);
        if (
          Number.isNaN(nextChar) ||
          nextChar === 0x3e ||
          nextChar <= 0x20 ||
          nextChar === 0x2f
        ) {
          if (pushTextSlice(lt)) {
            textStart = raw.length;
            break;
          }
          chunks.push(' ');
          const closeIdx = lower.indexOf('</script>', lt + 7);
          if (closeIdx === -1) {
            textStart = raw.length;
            break;
          }
          textStart = closeIdx + 9;
          scanPos = textStart;
          continue;
        }
      }
      if (lower.startsWith('<style', lt)) {
        const nextChar = lower.charCodeAt(lt + 6);
        if (
          Number.isNaN(nextChar) ||
          nextChar === 0x3e ||
          nextChar <= 0x20 ||
          nextChar === 0x2f
        ) {
          if (pushTextSlice(lt)) {
            textStart = raw.length;
            break;
          }
          chunks.push(' ');
          const closeIdx = lower.indexOf('</style>', lt + 6);
          if (closeIdx === -1) {
            textStart = raw.length;
            break;
          }
          textStart = closeIdx + 8;
          scanPos = textStart;
          continue;
        }
      }
    }

    const c1 = raw.charCodeAt(lt + 1);
    const tagChar = c1 === 0x2f ? raw.charCodeAt(lt + 2) : c1;
    if (isTagStartCode(tagChar)) {
      const tagEnd = raw.indexOf('>', c1 === 0x2f ? lt + 3 : lt + 2);
      if (tagEnd === -1) {
        break;
      }
      if (pushTextSlice(lt)) {
        textStart = raw.length;
        break;
      }
      chunks.push(' ');
      textStart = tagEnd + 1;
      scanPos = textStart;
      continue;
    }

    scanPos = lt + 1;
  }

  if (textStart < raw.length && collectedRawChars < rawLimit) {
    pushTextSlice(raw.length);
  }
  const withoutTags = chunks.length === 1 ? chunks[0] : chunks.join('');
  return decodeHtmlEntities(withoutTags)
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxPlainChars);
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

function hasAtLeastTwoMatches(pattern: RegExp, value: string): boolean {
  pattern.lastIndex = 0;
  if (!pattern.exec(value)) return false;
  return Boolean(pattern.exec(value));
}

function hasReadableOrMediaMarkup(value: unknown): boolean {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw) return false;
  if (extractBodyPlainText(raw, 512).length > 0) return true;
  return RICH_MEDIA_TAG_RE.test(raw);
}

export function hasStoredArticleBody(
  content: unknown,
  summary?: unknown,
): boolean {
  if (hasReadableOrMediaMarkup(content)) return true;
  if (summary !== undefined && hasReadableOrMediaMarkup(summary)) return true;
  return false;
}

export function inferBodyOriginFromText(
  summary: unknown,
  content: unknown,
): 'empty' | 'summary' | 'full' {
  const rawSummary = typeof summary === 'string' ? summary.trim() : '';
  const rawContent = typeof content === 'string' ? content.trim() : '';
  const summaryPlain = rawSummary
    ? extractBodyPlainText(rawSummary, 8_192)
    : '';
  const contentMaxChars = Math.max(
    summaryPlain.length + 128,
    MAX_TRUNCATED_TEASER_CHARS + 128,
  );
  const contentPlain = rawContent
    ? extractBodyPlainText(rawContent, contentMaxChars)
    : '';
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
    if (hasMediaInContent && !hasMediaInSummary) {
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

  const hasMultiParagraphPlainText = /\n\s*\n/.test(contentPlain);
  const hasStructuredFullHtml = STRUCTURED_FULL_HTML_TAG_RE.test(rawContent);
  const isMultiBlock =
    hasMultiParagraphPlainText ||
    hasAtLeastTwoMatches(BLOCK_ELEMENT_TAG_RE, rawContent) ||
    hasAtLeastTwoMatches(LINE_BREAK_TAG_RE, rawContent);

  if (!summaryPlainLen) {
    if (isMultiBlock || hasMediaInContent || hasStructuredFullHtml) {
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
    !hasStructuredFullHtml &&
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
