import {
  deriveRedditThreadPermalink,
  ensureHttpsWww,
  isRedditUrl,
} from '#lib/reddit-comments.ts';
import {
  MAX_DIAGNOSTIC_ERROR_LENGTH,
  redactBoundedSecrets,
} from '#lib/server/ai/redact.ts';
import type { ArticleBodyOrigin } from '#lib/server/feed/body-origin.ts';
import * as feedFetcher from '#lib/server/feed/fetcher.ts';
import {
  areEquivalentRedditTargetUrls,
  buildCaughtFetchErrorResult,
  buildHttpErrorFetchResult,
  fetchFeed,
  populateRedditAtomLinks,
  readRetryAt,
  type FetchResult,
  type FetchedItem,
  type RawFetchedBodies,
} from '#lib/server/feed/fetcher.ts';
import {
  MAX_JSON_RESPONSE_BYTES,
  fetchSafe,
  readResponseText,
} from '#lib/server/network.ts';
import { readPrivateEnv } from '#lib/server/env.ts';
import {
  decodeHtmlEntities,
  stripHtml,
  truncateSummary,
} from '#lib/server/normalization.ts';
import { formatContent, sanitizeHtml } from '#lib/utils/format.ts';

export { isRedditUrl };

const DEFAULT_REDDIT_USER_AGENT = 'web:feed-me-maybe:v1.0 (by /u/sgerner)';

export function getRedditUserAgent(): string {
  return (
    readPrivateEnv('REDDIT_USER_AGENT')?.trim() || DEFAULT_REDDIT_USER_AGENT
  );
}

export type RedditKind =
  | 'subreddit'
  | 'subreddit_listing'
  | 'search'
  | 'user'
  | 'comments'
  | 'unknown';

export interface RedditNormalizedSource {
  originalUrl: string;
  normalizedUrl: string;
  redditKind: RedditKind;
  fetchUrl: string;
  title?: string;
  subreddit?: string;
  username?: string;
  query?: string;
}

const SUBREDDIT_LISTINGS = new Set([
  'new',
  'hot',
  'top',
  'rising',
  'controversial',
  'best',
]);

function stripRedditSuffix(path: string): string {
  return path
    .replace(/\/+$/, '')
    .replace(/\.(json|rss)$/i, '')
    .replace(/\/+$/, '');
}

function buildNormalizedRedditUrl(url: URL, canonicalPath: string): string {
  const normalized = new URL(url.href);
  normalized.pathname = canonicalPath || '/';
  return normalized.href;
}

function addLimitIfMissing(url: URL, defaultLimit = 25): void {
  if (!url.searchParams.has('limit')) {
    url.searchParams.set('limit', String(defaultLimit));
  }
}

export function normalizeRedditUrl(input: string): RedditNormalizedSource {
  const url = ensureHttpsWww(input);
  const path = stripRedditSuffix(url.pathname);
  const parts = path.split('/').filter(Boolean);

  let redditKind: RedditKind = 'unknown';
  let fetchUrl: string;
  let subreddit: string | undefined;
  let username: string | undefined;
  let query: string | undefined;

  const first = parts[0]?.toLowerCase();
  const second = parts[1];
  const third = parts[2]?.toLowerCase();

  // /r/subreddit/comments/xxx/... => comments/single post
  if (parts.length >= 4 && first === 'r' && third === 'comments') {
    redditKind = 'comments';
    subreddit = second;
    fetchUrl = `${url.origin}${path}.rss`;
    const canonicalPath = `/r/${subreddit.toLowerCase()}/comments/${parts.slice(3).join('/')}`;
    return {
      originalUrl: input,
      normalizedUrl: buildNormalizedRedditUrl(url, canonicalPath),
      redditKind,
      fetchUrl,
      subreddit,
    };
  }

  // /r/subreddit/search?q=...
  if (parts.length >= 3 && first === 'r' && third === 'search') {
    redditKind = 'search';
    subreddit = second;
    query = url.searchParams.get('q') || undefined;
    const searchUrl = new URL(url.href);
    searchUrl.pathname = `${path}.rss`;
    addLimitIfMissing(searchUrl);
    fetchUrl = searchUrl.href;
    const canonicalPath = `/r/${subreddit.toLowerCase()}/search`;
    return {
      originalUrl: input,
      normalizedUrl: buildNormalizedRedditUrl(url, canonicalPath),
      redditKind,
      fetchUrl,
      subreddit,
      query,
    };
  }

  // /search?q=...
  if (first === 'search') {
    redditKind = 'search';
    query = url.searchParams.get('q') || undefined;
    const searchUrl = new URL(url.href);
    searchUrl.pathname = `${path}.rss`;
    addLimitIfMissing(searchUrl);
    fetchUrl = searchUrl.href;
    const canonicalPath =
      parts.length > 1 ? `/search/${parts.slice(1).join('/')}` : '/search';
    return {
      originalUrl: input,
      normalizedUrl: buildNormalizedRedditUrl(url, canonicalPath),
      redditKind,
      fetchUrl,
      query,
    };
  }

  // /user/username/... or /u/username/... (including /m/multireddit)
  if ((first === 'user' || first === 'u') && parts.length >= 2) {
    redditKind = 'user';
    username = second;
    let userPath: string;
    if (parts.length >= 4 && third === 'm') {
      const multiListing = parts[4]?.toLowerCase();
      userPath =
        multiListing && SUBREDDIT_LISTINGS.has(multiListing)
          ? [...parts.slice(0, 4), multiListing].join('/')
          : parts.slice(0, 4).join('/');
    } else {
      userPath = parts.slice(0, 3).join('/');
    }
    const userUrl = new URL(url.href);
    userUrl.pathname = `/${userPath}.rss`;
    addLimitIfMissing(userUrl);
    fetchUrl = userUrl.href;
    const canonicalUserParts = userPath.split('/');
    canonicalUserParts[0] = first;
    if (canonicalUserParts[2]?.toLowerCase() === 'm') {
      canonicalUserParts[2] = 'm';
    }
    return {
      originalUrl: input,
      normalizedUrl: buildNormalizedRedditUrl(
        url,
        `/${canonicalUserParts.join('/')}`,
      ),
      redditKind,
      fetchUrl,
      username,
    };
  }

  // /r/subreddit/new, /hot, /top, /rising, /controversial, /best
  if (parts.length >= 2 && first === 'r') {
    subreddit = second;
    let canonicalPath: string;
    if (parts.length >= 3 && third && SUBREDDIT_LISTINGS.has(third)) {
      redditKind = 'subreddit_listing';
      const listingUrl = new URL(url.href);
      listingUrl.pathname = `/r/${subreddit}/${third}.rss`;
      addLimitIfMissing(listingUrl);
      fetchUrl = listingUrl.href;
      canonicalPath =
        third === 'new'
          ? `/r/${subreddit.toLowerCase()}`
          : `/r/${subreddit.toLowerCase()}/${third}`;
    } else {
      // Default bare subreddit URLs to /new for a chronological feed
      redditKind = 'subreddit';
      const subUrl = new URL(url.href);
      subUrl.pathname = `${path}/new.rss`;
      addLimitIfMissing(subUrl);
      fetchUrl = subUrl.href;
      canonicalPath =
        parts.length === 2
          ? `/r/${subreddit.toLowerCase()}`
          : `/r/${subreddit.toLowerCase()}/${parts.slice(2).join('/')}`;
    }
    return {
      originalUrl: input,
      normalizedUrl: buildNormalizedRedditUrl(url, canonicalPath),
      redditKind,
      fetchUrl,
      subreddit,
    };
  }

  // Fallback: append .rss to whatever path we have
  const fallbackUrl = new URL(url.href);
  fallbackUrl.pathname = `${path}.rss`;
  addLimitIfMissing(fallbackUrl);
  fetchUrl = fallbackUrl.href;
  return {
    originalUrl: input,
    normalizedUrl: buildNormalizedRedditUrl(url, path),
    redditKind,
    fetchUrl,
  };
}

export function extractBestRedditImage(post: any): string | undefined {
  if (!post || typeof post !== 'object') return undefined;

  // Prefer preview images
  const preview = post.preview;
  if (preview?.images?.length) {
    const img = preview.images[0];
    if (img?.source?.url) {
      return decodeHtmlEntities(img.source.url);
    }
    if (img?.resolutions?.length) {
      const best = img.resolutions[img.resolutions.length - 1];
      if (best?.url) return decodeHtmlEntities(best.url);
    }
  }

  // thumbnail (skip default reddit icons)
  if (
    post.thumbnail &&
    typeof post.thumbnail === 'string' &&
    post.thumbnail.startsWith('http')
  ) {
    return decodeHtmlEntities(post.thumbnail);
  }

  // media metadata (galleries)
  const mediaMeta = post.media_metadata;
  if (mediaMeta) {
    const firstKey = Object.keys(mediaMeta)[0];
    if (firstKey) {
      const first = mediaMeta[firstKey];
      if (first?.s?.u) return decodeHtmlEntities(first.s.u);
      if (first?.s?.gif) return decodeHtmlEntities(first.s.gif);
    }
  }

  return undefined;
}

function absolutizeRedditUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  try {
    const decoded = decodeHtmlEntities(value.trim());
    const resolved = new URL(decoded, 'https://www.reddit.com');
    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') {
      return undefined;
    }
    if (resolved.username || resolved.password) {
      return undefined;
    }
    return resolved.href;
  } catch {
    return undefined;
  }
}

const RAW_FETCHED_BODIES = Symbol.for('feed-me-maybe.raw-fetched-bodies');

function getRedditRawBodies(item: FetchedItem): RawFetchedBodies | undefined {
  if (typeof feedFetcher.getRawFetchedItemBodies === 'function') {
    return feedFetcher.getRawFetchedItemBodies(item);
  }
  return (item as FetchedItem & { [RAW_FETCHED_BODIES]?: RawFetchedBodies })[
    RAW_FETCHED_BODIES
  ];
}

function attachRedditLazyBodies(
  item: Omit<FetchedItem, 'summary' | 'content'>,
  bodies: RawFetchedBodies,
  renderers: {
    renderSummary: () => string | undefined;
    renderContent: () => string | undefined;
  },
): FetchedItem {
  let sanitizedSummary: string | undefined;
  let summaryComputed = false;
  let sanitizedContent: string | undefined;
  let contentComputed = false;
  const target = { ...item } as FetchedItem & {
    [RAW_FETCHED_BODIES]?: RawFetchedBodies;
  };
  Object.defineProperty(target, RAW_FETCHED_BODIES, {
    value: bodies,
    enumerable: false,
    configurable: true,
  });
  Object.defineProperties(target, {
    summary: {
      enumerable: true,
      configurable: true,
      get() {
        if (!summaryComputed) {
          summaryComputed = true;
          sanitizedSummary = renderers.renderSummary();
        }
        return sanitizedSummary;
      },
      set(value: string | undefined) {
        summaryComputed = true;
        sanitizedSummary = value;
      },
    },
    content: {
      enumerable: true,
      configurable: true,
      get() {
        if (!contentComputed) {
          contentComputed = true;
          sanitizedContent = renderers.renderContent();
        }
        return sanitizedContent;
      },
      set(value: string | undefined) {
        contentComputed = true;
        sanitizedContent = value;
      },
    },
  });
  return target;
}

function capSummary(text: string): string {
  if (text.length <= 500) return text;
  return truncateSummary(text);
}

const NON_GENERIC_DANGEROUS_TAGS = new Set<string>([
  'script',
  'style',
  'textarea',
  'noscript',
  'template',
  'iframe',
  'embed',
  'svg',
  'math',
]);

const LOWERCASE_VOID_HTML_TAGS = new Set<string>([
  'br',
  'col',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'source',
  'wbr',
]);

const RAW_STRUCTURAL_HTML_RE =
  /<(?:!--|\/?(?:p|div|span|a|b|i|u|s|em|strong|del|ins|sub|sup|ul|ol|li|blockquote|h[1-6]|img|figure|figcaption|table|thead|tbody|tfoot|tr|td|th|caption|colgroup|col|details|summary|pre|code|br|hr|picture|source|section|article|header|footer|main|aside|script)\b)/i;

function escapeTextForHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function isLikelyRawHtml(text: string): boolean {
  const withoutCodeSpans = text
    .replace(/```[\s\S]*?```/g, '')
    .replace(/~~~[\s\S]*?~~~/g, '')
    .replace(/`[^`\n]+`/g, '')
    .trim();
  if (!withoutCodeSpans) return false;
  return RAW_STRUCTURAL_HTML_RE.test(withoutCodeSpans);
}

const CLOSING_TAG_RE = /<\/\s*([A-Za-z_][A-Za-z0-9_:-]*)\s*>/g;
const AUTOLINK_AT_OFFSET_RE = /<(?:https?:\/\/|mailto:|tel:)[^\s<>]+>/iy;

function indexClosingTags(text: string): Map<string, number> {
  const lastClosingTagIndex = new Map<string, number>();
  CLOSING_TAG_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = CLOSING_TAG_RE.exec(text)) !== null) {
    lastClosingTagIndex.set(match[1].toLowerCase(), match.index);
  }
  return lastClosingTagIndex;
}

function escapeProseGenericsSlice(slice: string): string {
  if (!slice.includes('<')) return slice;
  let lastClosingTagIndex = indexClosingTags(slice);
  let current = slice;
  for (let pass = 0; pass < 6; pass++) {
    let changed = false;
    current = current.replace(
      /([A-Za-z0-9_:])<([A-Za-z_][A-Za-z0-9_,\s[\]&;:'*?=.-]*)>/g,
      (full, prefix: string, inner: string) => {
        const tagMatch = /^([A-Za-z_][A-Za-z0-9_:-]*)/.exec(inner);
        if (!tagMatch) return full;
        const rawTag = tagMatch[1];
        const lowerTag = rawTag.toLowerCase();
        if (NON_GENERIC_DANGEROUS_TAGS.has(lowerTag)) return full;
        if (lowerTag === 'object' && rawTag === lowerTag) return full;
        if (LOWERCASE_VOID_HTML_TAGS.has(lowerTag) && rawTag === lowerTag) {
          return full;
        }
        if (lastClosingTagIndex.has(lowerTag)) return full;
        changed = true;
        return `${prefix}&lt;${inner}&gt;`;
      },
    );
    if (!changed) break;
  }
  if (current !== slice && lastClosingTagIndex.size > 0) {
    lastClosingTagIndex = indexClosingTags(current);
  }
  return current.replace(
    /<(?=[A-Za-z_])([A-Za-z_][A-Za-z0-9_:-]*)/g,
    (match, rawName: string, offset: number, source: string) => {
      AUTOLINK_AT_OFFSET_RE.lastIndex = offset;
      if (AUTOLINK_AT_OFFSET_RE.test(source)) {
        return match;
      }
      const lowerName = rawName.toLowerCase();
      if (
        NON_GENERIC_DANGEROUS_TAGS.has(lowerName) ||
        LOWERCASE_VOID_HTML_TAGS.has(lowerName) ||
        RAW_STRUCTURAL_HTML_RE.test(`<${lowerName}>`)
      ) {
        return match;
      }
      if ((lastClosingTagIndex.get(lowerName) ?? -1) > offset) return match;
      return `&lt;${rawName}`;
    },
  );
}

function parseFenceOpener(
  markdown: string,
  lineStart: number,
  lineContentEnd: number,
): { fenceChar: number; fenceLen: number } | null {
  let pos = lineStart;
  while (
    pos < lineContentEnd &&
    pos - lineStart < 3 &&
    markdown.charCodeAt(pos) === 32
  ) {
    pos++;
  }
  if (pos >= lineContentEnd) return null;
  const fenceChar = markdown.charCodeAt(pos);
  if (fenceChar !== 96 && fenceChar !== 126) return null;
  let runEnd = pos + 1;
  while (runEnd < lineContentEnd && markdown.charCodeAt(runEnd) === fenceChar) {
    runEnd++;
  }
  const fenceLen = runEnd - pos;
  if (fenceLen < 3) return null;
  if (fenceChar === 96) {
    for (let i = runEnd; i < lineContentEnd; i++) {
      if (markdown.charCodeAt(i) === 96) return null;
    }
  }
  return { fenceChar, fenceLen };
}

function isFenceCloser(
  markdown: string,
  lineStart: number,
  lineContentEnd: number,
  fenceChar: number,
  fenceLen: number,
): boolean {
  let pos = lineStart;
  while (
    pos < lineContentEnd &&
    pos - lineStart < 3 &&
    markdown.charCodeAt(pos) === 32
  ) {
    pos++;
  }
  let runEnd = pos;
  while (runEnd < lineContentEnd && markdown.charCodeAt(runEnd) === fenceChar) {
    runEnd++;
  }
  if (runEnd - pos < fenceLen) return false;
  for (let i = runEnd; i < lineContentEnd; i++) {
    const ch = markdown.charCodeAt(i);
    if (ch !== 32 && ch !== 9) return false;
  }
  return true;
}

function escapeInlineCodeAndProse(segment: string): string {
  if (!segment.includes('`')) {
    return escapeProseGenericsSlice(segment);
  }

  const runs: Array<{ start: number; len: number }> = [];
  const runsByLength = new Map<number, number[]>();
  let idx = 0;
  while (idx < segment.length) {
    if (segment.charCodeAt(idx) !== 96) {
      idx++;
      continue;
    }
    const start = idx;
    idx++;
    while (idx < segment.length && segment.charCodeAt(idx) === 96) {
      idx++;
    }
    const len = idx - start;
    runs.push({ start, len });
    let list = runsByLength.get(len);
    if (!list) {
      list = [];
      runsByLength.set(len, list);
    }
    list.push(start);
  }

  const cursorByLength = new Map<number, number>();
  let out = '';
  let proseStart = 0;

  for (const run of runs) {
    if (run.start < proseStart) continue;
    const starts = runsByLength.get(run.len)!;
    let cursor = cursorByLength.get(run.len) ?? 0;
    while (cursor < starts.length && starts[cursor] <= run.start) {
      cursor++;
    }
    if (cursor < starts.length) {
      const closeStart = starts[cursor];
      cursorByLength.set(run.len, cursor + 1);
      if (run.start > proseStart) {
        out += escapeProseGenericsSlice(segment.slice(proseStart, run.start));
      }
      out += segment
        .slice(run.start, closeStart + run.len)
        .replace(/\r\n?|\n/g, ' ');
      proseStart = closeStart + run.len;
    } else {
      cursorByLength.set(run.len, cursor);
    }
  }

  if (proseStart < segment.length) {
    out += escapeProseGenericsSlice(segment.slice(proseStart));
  }
  return out;
}

function isBlankLine(
  markdown: string,
  lineStart: number,
  lineContentEnd: number,
): boolean {
  for (let i = lineStart; i < lineContentEnd; i++) {
    const ch = markdown.charCodeAt(i);
    if (ch !== 32 && ch !== 9) return false;
  }
  return true;
}

function toggleInlineBacktickRuns(
  markdown: string,
  start: number,
  end: number,
  unmatchedRunLengths: Set<number>,
): void {
  let pos = start;
  while (pos < end) {
    if (markdown.charCodeAt(pos) !== 96) {
      pos++;
      continue;
    }
    const runStart = pos;
    pos++;
    while (pos < end && markdown.charCodeAt(pos) === 96) {
      pos++;
    }
    const runLength = pos - runStart;
    if (unmatchedRunLengths.has(runLength)) {
      unmatchedRunLengths.delete(runLength);
    } else {
      unmatchedRunLengths.add(runLength);
    }
  }
}

function escapeProseGenericTypes(markdown: string): string {
  if (!markdown) return markdown;

  let out = '';
  let inlineStart = -1;
  const unmatchedInlineRunLengths = new Set<number>();
  let codeStart = -1;
  let activeFence: { fenceChar: number; fenceLen: number } | null = null;
  let lineStart = 0;

  while (lineStart < markdown.length) {
    const newlineIdx = markdown.indexOf('\n', lineStart);
    const rawLineEnd = newlineIdx === -1 ? markdown.length : newlineIdx;
    const lineContentEnd =
      rawLineEnd > lineStart && markdown.charCodeAt(rawLineEnd - 1) === 13
        ? rawLineEnd - 1
        : rawLineEnd;
    const nextLineStart = newlineIdx === -1 ? markdown.length : newlineIdx + 1;

    if (activeFence !== null) {
      if (
        isFenceCloser(
          markdown,
          lineStart,
          lineContentEnd,
          activeFence.fenceChar,
          activeFence.fenceLen,
        )
      ) {
        out += markdown.slice(codeStart, nextLineStart);
        codeStart = -1;
        activeFence = null;
      }
      lineStart = nextLineStart;
      continue;
    }

    if (isBlankLine(markdown, lineStart, lineContentEnd)) {
      if (inlineStart !== -1 && unmatchedInlineRunLengths.size === 0) {
        out += escapeInlineCodeAndProse(markdown.slice(inlineStart, lineStart));
        inlineStart = -1;
      }
      if (inlineStart === -1 && codeStart === -1) {
        codeStart = lineStart;
      }
      lineStart = nextLineStart;
      continue;
    }

    const fenceOpener = parseFenceOpener(markdown, lineStart, lineContentEnd);
    const isIndentedCode =
      fenceOpener === null &&
      (markdown.charCodeAt(lineStart) === 9 ||
        (lineContentEnd - lineStart >= 4 &&
          markdown.startsWith('    ', lineStart)));

    if (fenceOpener !== null) {
      if (inlineStart !== -1) {
        out += escapeInlineCodeAndProse(markdown.slice(inlineStart, lineStart));
        inlineStart = -1;
        unmatchedInlineRunLengths.clear();
      }
      if (codeStart === -1) {
        codeStart = lineStart;
      }
      activeFence = fenceOpener;
    } else if (isIndentedCode) {
      if (inlineStart !== -1) {
        out += escapeInlineCodeAndProse(markdown.slice(inlineStart, lineStart));
        inlineStart = -1;
        unmatchedInlineRunLengths.clear();
      }
      if (codeStart === -1) {
        codeStart = lineStart;
      }
    } else {
      if (codeStart !== -1) {
        out += markdown.slice(codeStart, lineStart);
        codeStart = -1;
      }
      if (inlineStart === -1) {
        inlineStart = lineStart;
      }
      toggleInlineBacktickRuns(
        markdown,
        lineStart,
        lineContentEnd,
        unmatchedInlineRunLengths,
      );
    }

    lineStart = nextLineStart;
  }

  if (codeStart !== -1) {
    out += markdown.slice(codeStart);
  } else if (inlineStart !== -1) {
    out += escapeInlineCodeAndProse(markdown.slice(inlineStart));
  }

  return out;
}

function renderRedditMarkdown(markdown: string, baseUrl: string): string {
  if (isLikelyRawHtml(markdown)) {
    return sanitizeHtml(markdown, baseUrl).trim();
  }
  const prepared = escapeProseGenericTypes(decodeHtmlEntities(markdown));
  return formatContent(prepared, baseUrl).trim();
}

function renderRedditBody(post: any, baseUrl: string): string | undefined {
  const rawHtmlCandidate =
    (typeof post?.selftext_html === 'string' && post.selftext_html.trim()) ||
    (typeof post?.body_html === 'string' && post.body_html.trim()) ||
    '';
  if (rawHtmlCandidate) {
    const unescapedHtml = /<(?:!--|[/?]?[a-zA-Z])/.test(rawHtmlCandidate)
      ? rawHtmlCandidate
      : decodeHtmlEntities(rawHtmlCandidate);
    const cleaned = sanitizeHtml(unescapedHtml, baseUrl).trim();
    if (cleaned) return cleaned;
  }

  const rawMarkdown =
    (typeof post?.selftext === 'string' && post.selftext.trim()
      ? post.selftext
      : '') ||
    (typeof post?.body === 'string' && post.body.trim() ? post.body : '');
  if (!rawMarkdown) return undefined;

  return renderRedditMarkdown(rawMarkdown, baseUrl) || undefined;
}

function resolveRedditFullname(
  post: any,
  normalizedKind: string,
  isComment: boolean,
): string | undefined {
  const rawName = typeof post?.name === 'string' ? post.name.trim() : '';
  if (/^t[13]_[a-z0-9_-]+$/i.test(rawName)) {
    return `${rawName.slice(0, 2).toLowerCase()}_${rawName.slice(3)}`;
  }

  if (typeof post?.id === 'string' || typeof post?.id === 'number') {
    const trimmedId = String(post.id).trim();
    if (/^t[13]_[a-z0-9_-]+$/i.test(trimmedId)) {
      return `${trimmedId.slice(0, 2).toLowerCase()}_${trimmedId.slice(3)}`;
    }
    const bareId = trimmedId.replace(/^reddit_/i, '');
    if (bareId) {
      const resolvedKind =
        normalizedKind === 't1' || (normalizedKind !== 't3' && isComment)
          ? 't1'
          : 't3';
      return `${resolvedKind}_${bareId}`;
    }
  }
  return undefined;
}

export function buildRedditJsonFallbackUrl(fetchUrl: string): string {
  const replaced = fetchUrl.replace(/\.rss(?=\?|$)/i, '.json');
  try {
    const parsed = new URL(replaced);
    if (!parsed.searchParams.has('raw_json')) {
      parsed.searchParams.set('raw_json', '1');
    }
    return parsed.href;
  } catch {
    return replaced.includes('?')
      ? `${replaced}&raw_json=1`
      : `${replaced}?raw_json=1`;
  }
}

export function parseRedditPost(post: any, kind?: string): FetchedItem {
  const normalizedKind =
    typeof kind === 'string' ? kind.trim().toLowerCase() : '';
  const rawName = typeof post?.name === 'string' ? post.name.trim() : '';
  const isComment =
    normalizedKind === 't1' ||
    /^t1_/i.test(rawName) ||
    (normalizedKind !== 't3' &&
      !/^t3_/i.test(rawName) &&
      !post.title &&
      (typeof post.body === 'string' ||
        typeof post.body_html === 'string' ||
        Boolean(post.link_title)));

  const candidateExternalUrl =
    isComment || post.is_self ? undefined : absolutizeRedditUrl(post.url);

  const permalink =
    absolutizeRedditUrl(post.permalink) ||
    absolutizeRedditUrl(post.link_permalink) ||
    candidateExternalUrl ||
    '';

  const baseUrl = permalink || 'https://www.reddit.com';
  const rawHtmlCandidate =
    (typeof post?.selftext_html === 'string' && post.selftext_html.trim()) ||
    (typeof post?.body_html === 'string' && post.body_html.trim()) ||
    '';
  const rawMarkdown =
    (typeof post?.selftext === 'string' && post.selftext.trim()
      ? post.selftext
      : '') ||
    (typeof post?.body === 'string' && post.body.trim() ? post.body : '');
  const rawBodySource = rawHtmlCandidate || rawMarkdown;
  const hasUsableBody = Boolean(
    rawBodySource &&
    (stripHtml(rawBodySource) ||
      /<(?:img|video|picture|figure|svg)\b/i.test(rawBodySource)),
  );

  const rawAuthor =
    typeof post.author === 'string'
      ? decodeHtmlEntities(post.author)
          .trim()
          .replace(/^\/?u\//i, '')
      : '';
  const hasValidAuthor = Boolean(
    rawAuthor &&
    rawAuthor.toLowerCase() !== '[deleted]' &&
    rawAuthor.toLowerCase() !== '[removed]',
  );

  const decodedTitle =
    typeof post.title === 'string' ? decodeHtmlEntities(post.title).trim() : '';
  const decodedLinkTitle =
    typeof post.link_title === 'string'
      ? decodeHtmlEntities(post.link_title).trim()
      : '';
  const decodedSubreddit =
    typeof post.subreddit === 'string'
      ? decodeHtmlEntities(post.subreddit)
          .trim()
          .replace(/^\/?r\//i, '')
      : '';

  const title =
    decodedTitle ||
    (isComment
      ? decodedLinkTitle
        ? hasValidAuthor
          ? `/u/${rawAuthor} on ${decodedLinkTitle}`
          : `Comment on: ${decodedLinkTitle}`
        : decodedSubreddit
          ? hasValidAuthor
            ? `/u/${rawAuthor} in r/${decodedSubreddit}`
            : `Comment in r/${decodedSubreddit}`
          : hasValidAuthor
            ? `Comment by u/${rawAuthor}`
            : 'Reddit comment'
      : '(untitled Reddit post)');

  const rawContent = hasUsableBody ? rawBodySource : '';
  const rawSummary = rawContent || title || '';

  let renderedBodyComputed = false;
  let renderedBody: string | undefined;
  const getRenderedContent = (): string | undefined => {
    if (!renderedBodyComputed) {
      renderedBodyComputed = true;
      renderedBody = renderRedditBody(post, baseUrl);
    }
    return renderedBody;
  };
  const getRenderedSummary = (): string | undefined => {
    const cleanContent = getRenderedContent();
    const cleanSummary = cleanContent
      ? cleanContent
      : title
        ? sanitizeHtml(escapeTextForHtml(title), baseUrl)
        : '';
    return cleanSummary ? capSummary(cleanSummary) : undefined;
  };

  const categories: string[] = [];
  if (decodedSubreddit) categories.push(`r/${decodedSubreddit}`);
  if (typeof post.link_flair_text === 'string' && post.link_flair_text.trim()) {
    const decodedFlair = decodeHtmlEntities(post.link_flair_text).trim();
    if (decodedFlair) categories.push(decodedFlair);
  }

  const resolvedGuid = resolveRedditFullname(post, normalizedKind, isComment);
  const commentId =
    isComment && resolvedGuid?.startsWith('t1_')
      ? resolvedGuid.slice(3)
      : undefined;
  const linkPermalink = absolutizeRedditUrl(post.link_permalink);
  const fallbackCommentThreadUrl = (() => {
    if (!isComment || !decodedSubreddit) return undefined;
    const rawLinkId =
      typeof post.link_id === 'string' ? post.link_id.trim() : '';
    const bareLinkId = rawLinkId.replace(/^t3_/i, '');
    if (!/^[a-z0-9_-]+$/i.test(bareLinkId)) return undefined;
    return `https://www.reddit.com/r/${encodeURIComponent(decodedSubreddit)}/comments/${encodeURIComponent(bareLinkId)}/`;
  })();
  const commentsUrl = isComment
    ? deriveRedditThreadPermalink(linkPermalink, {
        isComment: true,
        commentId,
      }) ||
      deriveRedditThreadPermalink(permalink, {
        isComment: true,
        commentId,
      }) ||
      fallbackCommentThreadUrl
    : deriveRedditThreadPermalink(permalink);

  const externalUrl =
    candidateExternalUrl &&
    !areEquivalentRedditTargetUrls(candidateExternalUrl, permalink)
      ? candidateExternalUrl
      : undefined;

  const bodyOrigin: ArticleBodyOrigin =
    hasUsableBody && !externalUrl
      ? 'full'
      : hasUsableBody || Boolean(title)
        ? 'summary'
        : 'empty';

  return attachRedditLazyBodies(
    {
      guid: resolvedGuid,
      url: permalink,
      title,
      author: hasValidAuthor ? `u/${rawAuthor}` : undefined,
      bodyOrigin,
      imageUrl: extractBestRedditImage(post),
      externalUrl,
      commentsUrl,
      categories,
      publishedAt: post.created_utc
        ? new Date(post.created_utc * 1000)
        : undefined,
    },
    {
      rawSummary,
      summaryBase: baseUrl,
      rawContent,
      contentBase: baseUrl,
    },
    {
      renderSummary: getRenderedSummary,
      renderContent: getRenderedContent,
    },
  );
}

function extractCommentsPreview(commentsListing: any): any[] | undefined {
  if (!commentsListing?.data?.children) return undefined;
  return commentsListing.data.children
    .slice(0, 5)
    .map((child: any) => {
      const c = child.data;
      if (!c) return null;
      return {
        id: c.id,
        author: c.author,
        body: c.body,
        score: c.score,
        createdAt: c.created_utc
          ? new Date(c.created_utc * 1000).toISOString()
          : null,
      };
    })
    .filter(Boolean);
}

function parseRedditJson(json: any): { items: FetchedItem[]; title?: string } {
  const items: FetchedItem[] = [];

  // Comments endpoint returns an array
  if (Array.isArray(json)) {
    const postListing = json[0];
    const commentsListing = json[1];
    const postChild = postListing?.data?.children?.[0];
    const post = postChild?.data;
    if (post) {
      let item = parseRedditPost(post, postChild?.kind);
      const comments = extractCommentsPreview(commentsListing);
      if (comments) {
        const commentsText = comments
          .map((c: any) => {
            const author =
              typeof c.author === 'string'
                ? decodeHtmlEntities(c.author).trim()
                : '';
            const body =
              typeof c.body === 'string' ? decodeHtmlEntities(c.body) : '';
            const prefix =
              author && author !== '[deleted]' ? `u/${author}: ` : '';
            return `${prefix}${body}`;
          })
          .filter(Boolean)
          .join('\n---\n');
        if (commentsText) {
          const existingBodies = getRedditRawBodies(item);
          const baseUrl =
            existingBodies?.summaryBase || item.url || 'https://www.reddit.com';
          const baseSummary = existingBodies?.rawSummary
            ? capSummary(existingBodies.rawSummary)
            : '';
          const combinedRawSummary = [
            baseSummary,
            'Top comments:',
            commentsText,
          ]
            .filter(Boolean)
            .join('\n\n');
          const postItem = item;
          item = attachRedditLazyBodies(
            {
              guid: postItem.guid,
              url: postItem.url,
              title: postItem.title,
              author: postItem.author,
              bodyOrigin: postItem.bodyOrigin,
              imageUrl: postItem.imageUrl,
              externalUrl: postItem.externalUrl,
              commentsUrl: postItem.commentsUrl,
              categories: postItem.categories,
              publishedAt: postItem.publishedAt,
            },
            {
              rawSummary: combinedRawSummary,
              summaryBase: baseUrl,
              rawContent: existingBodies?.rawContent || '',
              contentBase: existingBodies?.contentBase || baseUrl,
            },
            {
              renderContent: () => postItem.content,
              renderSummary: () => {
                const renderedPostSummary = postItem.summary || '';
                const renderedComments = renderRedditMarkdown(
                  commentsText,
                  baseUrl,
                );
                const combined = [
                  renderedPostSummary,
                  'Top comments:',
                  renderedComments,
                ]
                  .filter(Boolean)
                  .join('\n\n');
                return combined ? capSummary(combined) : undefined;
              },
            },
          );
        }
      }
      items.push(item);
    }
    const decodedSubreddit =
      typeof post?.subreddit === 'string'
        ? decodeHtmlEntities(post.subreddit)
            .trim()
            .replace(/^\/?r\//i, '')
        : '';
    return {
      items,
      title: decodedSubreddit ? `r/${decodedSubreddit}` : undefined,
    };
  }

  // Listing endpoint
  const children = json?.data?.children;
  if (!Array.isArray(children)) {
    return { items };
  }

  for (const child of children) {
    const post = child?.data;
    if (!post) continue;
    items.push(parseRedditPost(post, child?.kind));
  }

  // Try to infer a title from the first post's subreddit or from URL params
  let title: string | undefined;
  if (items.length > 0 && items[0].categories?.length) {
    const sub = items[0].categories.find((c) => c.startsWith('r/'));
    if (sub) title = sub;
  }

  return { items, title };
}

const REDDIT_ATOM_COMMENT_GUID_RE = /^(?:tag:[^:]+,\d+:)?t1_[a-z0-9_-]+$/i;
const REDDIT_ATOM_POST_GUID_RE = /^(?:tag:[^:]+,\d+:)?t3_([a-z0-9_-]+)$/i;

function isRedditAtomCommentItem(item: FetchedItem): boolean {
  const guid = (item.guid || '').trim();
  if (REDDIT_ATOM_COMMENT_GUID_RE.test(guid)) return true;
  if (REDDIT_ATOM_POST_GUID_RE.test(guid)) return false;
  if (!item.url) return false;
  const threadUrl = deriveRedditThreadPermalink(item.url);
  if (!threadUrl) return false;
  return !areEquivalentRedditTargetUrls(threadUrl, item.url);
}

function normalizeRedditAtomPostGuid(
  guid: string | undefined,
): string | undefined {
  if (!guid) return undefined;
  const trimmed = guid.trim();
  const match = REDDIT_ATOM_POST_GUID_RE.exec(trimmed);
  if (match) {
    return `t3_${match[1]}`;
  }
  return trimmed || undefined;
}

function extractRedditAtomCommentBodyHtml(rawHtml: string): string {
  if (!rawHtml) return '';
  const scOffMarker = '<!-- SC_OFF -->';
  const scOnMarker = '<!-- SC_ON -->';
  const lastScOff = rawHtml.lastIndexOf(scOffMarker);
  const lastScOn = rawHtml.lastIndexOf(scOnMarker);
  if (lastScOn !== -1 && lastScOn > lastScOff) {
    const start = lastScOff !== -1 ? lastScOff + scOffMarker.length : 0;
    return rawHtml.slice(start, lastScOn).trim();
  }
  return rawHtml.trim();
}

function prependRenderedAuthorPrefix(
  renderedHtml: string,
  authorPrefix: string,
): string {
  if (!authorPrefix) return renderedHtml;
  const escapedPrefix = escapeTextForHtml(authorPrefix);
  if (!renderedHtml) return escapedPrefix.trim();
  const paragraphOpenMatch = /^(?:<div(?:\s[^>]*)?>\s*)*<p(?:\s[^>]*)?>/i.exec(
    renderedHtml,
  );
  if (paragraphOpenMatch) {
    const openTags = paragraphOpenMatch[0];
    return `${openTags}${escapedPrefix}${renderedHtml.slice(openTags.length)}`;
  }
  return `${escapedPrefix}${renderedHtml}`;
}

function collapseRedditAtomThreadItems(items: FetchedItem[]): FetchedItem[] {
  const postItem = items.find((item) => !isRedditAtomCommentItem(item));
  if (!postItem) {
    return [];
  }

  const normalizedGuid = normalizeRedditAtomPostGuid(postItem.guid);
  const existingPostBodies = getRedditRawBodies(postItem);
  const commentItems = items
    .filter((item) => item !== postItem && isRedditAtomCommentItem(item))
    .slice(0, 5);

  const commentPreviews = commentItems
    .map((commentItem) => {
      const commentBodies = getRedditRawBodies(commentItem);
      const rawSource = commentBodies
        ? commentBodies.rawContent || commentBodies.rawSummary
        : commentItem.content || commentItem.summary || '';
      const bodyHtml = extractRedditAtomCommentBodyHtml(rawSource);
      const hasUsableBody = Boolean(
        bodyHtml &&
        (stripHtml(bodyHtml) ||
          /<(?:img|video|picture|figure|svg)\b/i.test(bodyHtml)),
      );
      if (!hasUsableBody) return null;

      const rawAuthor =
        typeof commentItem.author === 'string'
          ? decodeHtmlEntities(commentItem.author)
              .trim()
              .replace(/^\/?u\//i, '')
          : '';
      const hasValidAuthor = Boolean(
        rawAuthor &&
        rawAuthor.toLowerCase() !== '[deleted]' &&
        rawAuthor.toLowerCase() !== '[removed]',
      );
      const authorPrefix = hasValidAuthor ? `u/${rawAuthor}: ` : '';
      const commentBaseUrl =
        (commentBodies
          ? commentBodies.rawContent
            ? commentBodies.contentBase
            : commentBodies.summaryBase
          : undefined) ||
        commentItem.url ||
        postItem.url ||
        'https://www.reddit.com';
      return {
        authorPrefix,
        bodyHtml,
        baseUrl: commentBaseUrl,
      };
    })
    .filter(
      (
        entry,
      ): entry is {
        authorPrefix: string;
        bodyHtml: string;
        baseUrl: string;
      } => entry !== null,
    );

  if (commentPreviews.length === 0) {
    if (normalizedGuid === postItem.guid) {
      return [postItem];
    }
    if (existingPostBodies) {
      return [
        attachRedditLazyBodies(
          {
            guid: normalizedGuid,
            url: postItem.url,
            title: postItem.title,
            author: postItem.author,
            bodyOrigin: postItem.bodyOrigin,
            imageUrl: postItem.imageUrl,
            externalUrl: postItem.externalUrl,
            commentsUrl: postItem.commentsUrl,
            categories: postItem.categories,
            publishedAt: postItem.publishedAt,
          },
          existingPostBodies,
          {
            renderSummary: () => postItem.summary,
            renderContent: () => postItem.content,
          },
        ),
      ];
    }
    return [{ ...postItem, guid: normalizedGuid }];
  }

  const baseUrl =
    existingPostBodies?.summaryBase || postItem.url || 'https://www.reddit.com';
  const rawPostSource = existingPostBodies
    ? existingPostBodies.rawSummary || existingPostBodies.rawContent
    : '';
  const rawPostCandidate = existingPostBodies
    ? extractRedditAtomCommentBodyHtml(rawPostSource)
    : '';
  const hasCleanPostBody = Boolean(
    rawPostCandidate &&
    !(
      !rawPostSource.includes('<!-- SC_OFF -->') &&
      rawPostSource.includes('[comments]')
    ) &&
    (stripHtml(rawPostCandidate) ||
      /<(?:img|video|picture|figure|svg)\b/i.test(rawPostCandidate)),
  );
  const rawPostSummary = existingPostBodies
    ? hasCleanPostBody
      ? rawPostCandidate
      : postItem.title || ''
    : postItem.summary || postItem.title || '';
  const baseSummary = rawPostSummary ? capSummary(rawPostSummary) : '';
  const rawCommentsText = commentPreviews
    .map((c) => `${c.authorPrefix}${c.bodyHtml}`)
    .join('\n---\n');
  const combinedRawSummary = [baseSummary, 'Top comments:', rawCommentsText]
    .filter(Boolean)
    .join('\n\n');

  return [
    attachRedditLazyBodies(
      {
        guid: normalizedGuid,
        url: postItem.url,
        title: postItem.title,
        author: postItem.author,
        bodyOrigin: postItem.bodyOrigin,
        imageUrl: postItem.imageUrl,
        externalUrl: postItem.externalUrl,
        commentsUrl: postItem.commentsUrl,
        categories: postItem.categories,
        publishedAt: postItem.publishedAt,
      },
      {
        rawSummary: combinedRawSummary,
        summaryBase: baseUrl,
        rawContent: existingPostBodies
          ? existingPostBodies.rawContent
          : postItem.content || '',
        contentBase: existingPostBodies?.contentBase || baseUrl,
      },
      {
        renderContent: () => postItem.content,
        renderSummary: () => {
          const renderedPostSummary = existingPostBodies
            ? hasCleanPostBody
              ? capSummary(sanitizeHtml(rawPostCandidate, baseUrl).trim())
              : postItem.title
                ? sanitizeHtml(escapeTextForHtml(postItem.title), baseUrl)
                : ''
            : postItem.summary ||
              (postItem.title
                ? sanitizeHtml(escapeTextForHtml(postItem.title), baseUrl)
                : '');
          const renderedComments = commentPreviews
            .map((c) => {
              const sanitizedBody = isLikelyRawHtml(c.bodyHtml)
                ? sanitizeHtml(c.bodyHtml, c.baseUrl).trim()
                : renderRedditMarkdown(c.bodyHtml, c.baseUrl);
              if (!sanitizedBody) return '';
              return prependRenderedAuthorPrefix(sanitizedBody, c.authorPrefix);
            })
            .filter(Boolean)
            .join('\n<hr />\n');
          const combined = [
            renderedPostSummary,
            'Top comments:',
            renderedComments,
          ]
            .filter(Boolean)
            .join('\n\n');
          return combined ? capSummary(combined) : undefined;
        },
      },
    ),
  ];
}

export async function fetchRedditSource(
  source: RedditNormalizedSource,
  options: {
    proxyBaseUrl?: string;
    etag?: string;
    lastModified?: string;
    deadline?: AbortSignal;
    authorization?: string;
    cookie?: string;
    userAgent?: string;
  } = {},
): Promise<FetchResult> {
  const deadline = options.deadline ?? AbortSignal.timeout(15000);
  const userAgent = options.userAgent?.trim() || getRedditUserAgent();
  // Try RSS first as it is more reliable (less likely to be 403'd)
  const rssResult = await fetchFeed(source.fetchUrl, {
    ...options,
    userAgent,
    deadline,
  });
  if (rssResult.notModified) {
    const preservedEtag =
      rssResult.etag?.trim() || options.etag?.trim() || undefined;
    const preservedLastModified =
      rssResult.lastModified?.trim() ||
      options.lastModified?.trim() ||
      undefined;
    return {
      ...rssResult,
      ...(preservedEtag ? { etag: preservedEtag } : {}),
      ...(preservedLastModified ? { lastModified: preservedLastModified } : {}),
    };
  }
  if (rssResult.success && rssResult.items.length > 0) {
    populateRedditAtomLinks(rssResult.items);
    if (source.redditKind === 'comments') {
      rssResult.items = collapseRedditAtomThreadItems(rssResult.items);
    }
  }
  if (
    (rssResult.success && rssResult.items.length > 0) ||
    rssResult.httpStatus === 410 ||
    (rssResult.errorCode &&
      [
        'invalid_url',
        'private_network',
        'unsafe_redirect',
        'too_many_redirects',
      ].includes(rssResult.errorCode))
  ) {
    return rssResult;
  }

  const hasEmptyRssFallback = rssResult.success;
  const emptyRssFallbackResult: FetchResult | null = hasEmptyRssFallback
    ? (() => {
        const result: FetchResult = { ...rssResult };
        delete result.etag;
        delete result.lastModified;
        return result;
      })()
    : null;
  const fallbackRetryAt = !rssResult.success ? rssResult.retryAt : undefined;

  if (deadline.aborted) {
    if (emptyRssFallbackResult) {
      return emptyRssFallbackResult;
    }
    return {
      success: false,
      items: [],
      error: rssResult.error || 'Reddit fetch timed out',
      ...(fallbackRetryAt !== undefined ? { retryAt: fallbackRetryAt } : {}),
    };
  }

  // If RSS failed or returned nothing, try the JSON API as a fallback
  const jsonUrl = buildRedditJsonFallbackUrl(source.fetchUrl);
  const headers: Record<string, string> = {
    'User-Agent': userAgent,
    Accept: 'application/json',
    ...(options.authorization ? { Authorization: options.authorization } : {}),
    ...(options.cookie ? { Cookie: options.cookie } : {}),
  };
  if (!hasEmptyRssFallback) {
    if (options.etag) {
      headers['If-None-Match'] = options.etag;
    }
    if (options.lastModified) {
      headers['If-Modified-Since'] = options.lastModified;
    }
  }

  try {
    const { response } = await fetchSafe(
      jsonUrl,
      {
        headers,
        signal: deadline,
      },
      {
        proxyBaseUrl: options.proxyBaseUrl,
        maxBytes: MAX_JSON_RESPONSE_BYTES,
        // Reddit and its edge providers sometimes return an HTML block
        // page. Allow that known error shape so the parser below can keep
        // its actionable user-facing message; all other types remain
        // rejected by fetchSafe.
        allowedContentTypes: [
          'application/json',
          'application/ld+json',
          'text/html',
        ],
      },
    );

    const jsonEtag = response.headers.get('etag')?.trim() || undefined;
    const jsonLastModified =
      response.headers.get('last-modified')?.trim() || undefined;
    const resolvedEtag = hasEmptyRssFallback
      ? jsonEtag
      : jsonEtag || options.etag?.trim() || undefined;
    const resolvedLastModified = hasEmptyRssFallback
      ? jsonLastModified
      : jsonLastModified || options.lastModified?.trim() || undefined;

    if (response.status === 304) {
      await response.body?.cancel();
      if (emptyRssFallbackResult) {
        return emptyRssFallbackResult;
      }
      return {
        success: true,
        items: [],
        notModified: true,
        httpStatus: 304,
        ...(resolvedEtag ? { etag: resolvedEtag } : {}),
        ...(resolvedLastModified ? { lastModified: resolvedLastModified } : {}),
      };
    }

    if (emptyRssFallbackResult && !response.ok) {
      await response.body?.cancel();
      return emptyRssFallbackResult;
    }

    const resolvedRetryAt =
      readRetryAt(response.headers.get('retry-after')) ?? fallbackRetryAt;

    if (response.status === 429) {
      await response.body?.cancel();
      return {
        success: false,
        items: [],
        error:
          'Reddit is rate limiting requests right now. Try again later or reduce refresh frequency for this source.',
        httpStatus: 429,
        retryAt: resolvedRetryAt,
      };
    }

    if (response.status === 403) {
      await response.body?.cancel();
      return {
        success: false,
        items: [],
        error: 'Reddit blocked this request (403).',
        httpStatus: 403,
        ...(resolvedRetryAt !== undefined ? { retryAt: resolvedRetryAt } : {}),
      };
    }

    if (response.status === 404) {
      await response.body?.cancel();
      return {
        success: false,
        items: [],
        error: 'Subreddit, user, or post not found (404).',
        httpStatus: 404,
        ...(resolvedRetryAt !== undefined ? { retryAt: resolvedRetryAt } : {}),
      };
    }

    if (!response.ok) {
      const httpErrorResult = await buildHttpErrorFetchResult(response);
      if (
        httpErrorResult.retryAt === undefined &&
        !httpErrorResult.permanentFailure &&
        fallbackRetryAt !== undefined
      ) {
        return { ...httpErrorResult, retryAt: fallbackRetryAt };
      }
      return httpErrorResult;
    }

    const contentType = response.headers.get('content-type') || '';
    const text = await readResponseText(response, MAX_JSON_RESPONSE_BYTES);

    if (
      !contentType.includes('application/json') &&
      text.trim().startsWith('<')
    ) {
      if (emptyRssFallbackResult) {
        return emptyRssFallbackResult;
      }
      return {
        success: false,
        items: [],
        error:
          'This looks like a Reddit URL, but Reddit did not return a readable JSON feed. Check that the subreddit, user, or search URL exists.',
        ...(fallbackRetryAt !== undefined ? { retryAt: fallbackRetryAt } : {}),
      };
    }

    let json: any;
    try {
      json = JSON.parse(text);
    } catch {
      if (emptyRssFallbackResult) {
        return emptyRssFallbackResult;
      }
      return {
        success: false,
        items: [],
        error:
          'This looks like a Reddit URL, but Reddit did not return a readable JSON feed. Check that the subreddit, user, or search URL exists.',
        ...(fallbackRetryAt !== undefined ? { retryAt: fallbackRetryAt } : {}),
      };
    }

    // Reddit sometimes returns error objects instead of listings
    if (json && (json.error || json.reason || json.message)) {
      if (emptyRssFallbackResult) {
        return emptyRssFallbackResult;
      }
      const rawErrorDetail = String(json.message || json.reason || json.error);
      const errorDetail = redactBoundedSecrets(
        rawErrorDetail,
        MAX_DIAGNOSTIC_ERROR_LENGTH,
      );
      return {
        success: false,
        items: [],
        error: `Reddit API error: ${errorDetail}`,
        ...(fallbackRetryAt !== undefined ? { retryAt: fallbackRetryAt } : {}),
      };
    }

    const { items, title } = parseRedditJson(json);

    if (hasEmptyRssFallback && items.length === 0) {
      return rssResult;
    }

    const rssMetadata = hasEmptyRssFallback
      ? {
          ...(rssResult.description
            ? { description: rssResult.description }
            : {}),
          ...(rssResult.link ? { link: rssResult.link } : {}),
          ...(rssResult.imageUrl ? { imageUrl: rssResult.imageUrl } : {}),
        }
      : {};

    return {
      success: true,
      httpStatus: response.status,
      items,
      title:
        title ||
        (hasEmptyRssFallback ? rssResult.title?.trim() : undefined) ||
        source.subreddit ||
        source.username ||
        'Reddit',
      ...rssMetadata,
      ...(resolvedEtag ? { etag: resolvedEtag } : {}),
      ...(resolvedLastModified ? { lastModified: resolvedLastModified } : {}),
    };
  } catch (err: unknown) {
    if (emptyRssFallbackResult) {
      return emptyRssFallbackResult;
    }
    const caughtResult = buildCaughtFetchErrorResult(
      err,
      'Unknown Reddit fetch error',
    );
    if (
      caughtResult.retryAt === undefined &&
      !caughtResult.permanentFailure &&
      fallbackRetryAt !== undefined
    ) {
      return { ...caughtResult, retryAt: fallbackRetryAt };
    }
    return caughtResult;
  }
}
