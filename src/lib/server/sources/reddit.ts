import { ensureHttpsWww, isRedditUrl } from '#lib/reddit-comments.ts';
import {
  buildCaughtFetchErrorResult,
  buildHttpErrorFetchResult,
  fetchFeed,
  isSameRedditTargetUrl,
  populateRedditAtomLinks,
  readRetryAt,
  type FetchResult,
  type FetchedItem,
} from '#lib/server/feed/fetcher.ts';
import {
  MAX_JSON_RESPONSE_BYTES,
  fetchSafe,
  readResponseText,
} from '#lib/server/network.ts';
import { readPrivateEnv } from '#lib/server/env.ts';
import { decodeHtmlEntities, stripHtml } from '#lib/server/normalization.ts';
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
    return post.thumbnail;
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
  /<\/?(?:p|div|span|a|b|i|u|s|em|strong|del|ins|sub|sup|ul|ol|li|blockquote|h[1-6]|img|figure|figcaption|table|thead|tbody|tfoot|tr|td|th|caption|colgroup|col|details|summary|pre|code|br|hr|picture|source|section|article|header|footer|main|aside)\b/i;

function escapeTextForHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function isLikelyRawHtml(text: string): boolean {
  const withoutCodeSpans = text
    .replace(/```[\s\S]*?```/g, '')
    .replace(/`[^`\n]+`/g, '')
    .trim();
  if (!withoutCodeSpans) return false;
  return RAW_STRUCTURAL_HTML_RE.test(withoutCodeSpans);
}

function escapeProseGenericsSlice(slice: string): string {
  let current = slice;
  for (let pass = 0; pass < 6; pass++) {
    let changed = false;
    current = current.replace(
      /([A-Za-z0-9_])<([A-Za-z_][A-Za-z0-9_,\s[\]&;:'*?=.-]*)>/g,
      (full, prefix: string, inner: string) => {
        const tagMatch = /^([A-Za-z_][A-Za-z0-9:-]*)/.exec(inner);
        if (!tagMatch) return full;
        const rawTag = tagMatch[1];
        const lowerTag = rawTag.toLowerCase();
        if (NON_GENERIC_DANGEROUS_TAGS.has(lowerTag)) return full;
        if (lowerTag === 'object' && rawTag === lowerTag) return full;
        if (LOWERCASE_VOID_HTML_TAGS.has(lowerTag) && rawTag === lowerTag) {
          return full;
        }
        const closingRe = new RegExp(
          `<\\/\\s*${rawTag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*>`,
          'i',
        );
        if (closingRe.test(slice)) return full;
        changed = true;
        return `${prefix}&lt;${inner}&gt;`;
      },
    );
    if (!changed) break;
  }
  return current;
}

function findMatchingBacktickRun(
  source: string,
  startIndex: number,
  runLength: number,
): number {
  let idx = startIndex;
  while (idx < source.length) {
    const found = source.indexOf('`', idx);
    if (found === -1) return -1;
    let end = found;
    while (end < source.length && source.charCodeAt(end) === 0x60 /* ` */) {
      end += 1;
    }
    if (end - found === runLength) {
      return found;
    }
    idx = end;
  }
  return -1;
}

function escapeProseGenericTypes(markdown: string): string {
  if (!markdown.includes('<')) return markdown;

  const out: string[] = [];
  const unmatchedBacktickLengths = new Set<number>();
  let proseStart = 0;
  let i = 0;
  const len = markdown.length;

  const flushProse = (end: number) => {
    if (end > proseStart) {
      out.push(escapeProseGenericsSlice(markdown.slice(proseStart, end)));
    }
    proseStart = end;
  };

  while (i < len) {
    const atLineStart = i === 0 || markdown.charCodeAt(i - 1) === 0x0a; /* \n */
    if (atLineStart) {
      let indentEnd = i;
      let spaces = 0;
      while (
        indentEnd < len &&
        markdown.charCodeAt(indentEnd) === 0x20 &&
        spaces < 3
      ) {
        indentEnd += 1;
        spaces += 1;
      }
      const fenceCode = indentEnd < len ? markdown.charCodeAt(indentEnd) : 0;
      if (fenceCode === 0x60 /* ` */ || fenceCode === 0x7e /* ~ */) {
        let fenceEnd = indentEnd;
        while (fenceEnd < len && markdown.charCodeAt(fenceEnd) === fenceCode) {
          fenceEnd += 1;
        }
        const fenceLen = fenceEnd - indentEnd;
        const lineEnd = markdown.indexOf('\n', fenceEnd);
        const infoSlice =
          lineEnd === -1
            ? markdown.slice(fenceEnd)
            : markdown.slice(fenceEnd, lineEnd);
        if (fenceLen >= 3 && (fenceCode !== 0x60 || !infoSlice.includes('`'))) {
          flushProse(i);
          let scan = lineEnd === -1 ? len : lineEnd + 1;
          while (scan < len) {
            const nextNl = markdown.indexOf('\n', scan);
            const closeLineEnd = nextNl === -1 ? len : nextNl;
            let cIdx = scan;
            let cSpaces = 0;
            while (
              cIdx < closeLineEnd &&
              markdown.charCodeAt(cIdx) === 0x20 &&
              cSpaces < 3
            ) {
              cIdx += 1;
              cSpaces += 1;
            }
            let cFenceEnd = cIdx;
            while (
              cFenceEnd < closeLineEnd &&
              markdown.charCodeAt(cFenceEnd) === fenceCode
            ) {
              cFenceEnd += 1;
            }
            if (cFenceEnd - cIdx >= fenceLen) {
              let restBlank = true;
              for (let r = cFenceEnd; r < closeLineEnd; r += 1) {
                const rc = markdown.charCodeAt(r);
                if (rc !== 0x20 && rc !== 0x09 && rc !== 0x0d) {
                  restBlank = false;
                  break;
                }
              }
              if (restBlank) {
                scan = nextNl === -1 ? len : nextNl + 1;
                break;
              }
            }
            scan = nextNl === -1 ? len : nextNl + 1;
          }
          out.push(markdown.slice(i, scan));
          i = scan;
          proseStart = scan;
          continue;
        }
      }

      if (
        markdown.startsWith('    ', i) ||
        markdown.charCodeAt(i) === 0x09 /* \t */
      ) {
        flushProse(i);
        let scan = i;
        while (
          scan < len &&
          (markdown.startsWith('    ', scan) ||
            markdown.charCodeAt(scan) === 0x09)
        ) {
          const nextNl = markdown.indexOf('\n', scan);
          scan = nextNl === -1 ? len : nextNl + 1;
        }
        out.push(markdown.slice(i, scan));
        i = scan;
        proseStart = scan;
        continue;
      }
    }

    if (markdown.charCodeAt(i) === 0x60 /* ` */) {
      let runEnd = i;
      while (runEnd < len && markdown.charCodeAt(runEnd) === 0x60) {
        runEnd += 1;
      }
      const runLen = runEnd - i;
      if (!unmatchedBacktickLengths.has(runLen)) {
        const closeStart = findMatchingBacktickRun(markdown, runEnd, runLen);
        if (closeStart !== -1) {
          flushProse(i);
          const closeEnd = closeStart + runLen;
          out.push(markdown.slice(i, closeEnd));
          i = closeEnd;
          proseStart = closeEnd;
          continue;
        }
        unmatchedBacktickLengths.add(runLen);
      }
      i = runEnd;
      continue;
    }

    i += 1;
  }

  flushProse(len);
  return out.join('');
}

function renderRedditMarkdown(markdown: string, baseUrl: string): string {
  const prepared = isLikelyRawHtml(markdown)
    ? markdown
    : escapeProseGenericTypes(decodeHtmlEntities(markdown));
  return formatContent(prepared, baseUrl).trim();
}

function renderRedditBody(
  post: Record<string, unknown>,
  baseUrl: string,
): string | undefined {
  const rawHtml =
    (typeof post?.selftext_html === 'string' && post.selftext_html.trim()) ||
    (typeof post?.body_html === 'string' && post.body_html.trim()) ||
    '';
  if (rawHtml) {
    const decodedHtml = /<(?:!--|[/?]?[a-zA-Z])/.test(rawHtml)
      ? rawHtml
      : decodeHtmlEntities(rawHtml);
    const sanitized = sanitizeHtml(decodedHtml, baseUrl).trim();
    if (sanitized) return sanitized;
  }

  const rawMarkdown =
    (typeof post?.selftext === 'string' && post.selftext.trim()
      ? post.selftext
      : '') ||
    (typeof post?.body === 'string' && post.body.trim() ? post.body : '');
  if (rawMarkdown) {
    return renderRedditMarkdown(rawMarkdown, baseUrl) || undefined;
  }

  return undefined;
}

function safeRedditHttpUrl(
  value: unknown,
  baseUrl = 'https://www.reddit.com',
): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  try {
    const resolved = new URL(decodeHtmlEntities(value.trim()), baseUrl);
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

function absolutizeRedditUrl(value: unknown): string | undefined {
  return safeRedditHttpUrl(value, 'https://www.reddit.com');
}

function resolveRedditFullname(
  post: Record<string, unknown>,
  normalizedKind: string,
  isComment: boolean,
): string | undefined {
  const rawName = typeof post?.name === 'string' ? post.name.trim() : '';
  if (/^t[13]_[a-z0-9_-]+$/i.test(rawName)) {
    return `${rawName.slice(0, 2).toLowerCase()}_${rawName.slice(3)}`;
  }

  const rawId =
    typeof post?.id === 'string'
      ? post.id.trim()
      : typeof post?.id === 'number'
        ? String(post.id)
        : '';
  if (!rawId) return undefined;
  if (/^t[13]_[a-z0-9_-]+$/i.test(rawId)) {
    return `${rawId.slice(0, 2).toLowerCase()}_${rawId.slice(3)}`;
  }

  const strippedId = rawId.replace(/^reddit_/i, '');
  if (!strippedId) return undefined;

  const prefix =
    normalizedKind === 't1' || (normalizedKind !== 't3' && isComment)
      ? 't1'
      : 't3';
  return `${prefix}_${strippedId}`;
}

function buildRedditJsonFallbackUrl(fetchUrl: string): string {
  const swapped = fetchUrl.replace(/\.rss(?=\?|$)/i, '.json');
  try {
    const parsed = new URL(swapped);
    parsed.searchParams.set('raw_json', '1');
    return parsed.href;
  } catch {
    const separator = swapped.includes('?') ? '&' : '?';
    return `${swapped}${separator}raw_json=1`;
  }
}

function capSummary(text: string): string {
  if (text.length <= 500) return text;
  return stripHtml(text).slice(0, 500).trim();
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

  const externalUrl =
    isComment || post.is_self ? undefined : absolutizeRedditUrl(post.url);

  const threadPermalink =
    absolutizeRedditUrl(post.permalink) ||
    absolutizeRedditUrl(post.link_permalink);

  const permalink = threadPermalink || externalUrl || '';
  const commentsUrl =
    threadPermalink ||
    (isRedditUrl(permalink) && permalink.includes('/comments/')
      ? permalink
      : undefined);
  const baseUrl = permalink || 'https://www.reddit.com';

  const cleanContent = renderRedditBody(post, baseUrl);

  const decodedTitle =
    typeof post.title === 'string' && post.title
      ? decodeHtmlEntities(post.title).trim()
      : '';
  const decodedLinkTitle =
    typeof post.link_title === 'string' && post.link_title
      ? decodeHtmlEntities(post.link_title).trim()
      : '';
  const decodedAuthor =
    typeof post.author === 'string'
      ? decodeHtmlEntities(post.author).trim()
      : '';
  const cleanAuthor = decodedAuthor.replace(/^\/?u\//i, '');
  const decodedSubreddit =
    typeof post.subreddit === 'string' && post.subreddit
      ? decodeHtmlEntities(post.subreddit)
          .trim()
          .replace(/^\/?r\//i, '')
      : '';

  const title =
    decodedTitle ||
    (isComment
      ? decodedLinkTitle
        ? cleanAuthor
          ? `/u/${cleanAuthor} on ${decodedLinkTitle}`
          : `Comment on: ${decodedLinkTitle}`
        : decodedSubreddit
          ? `Comment in r/${decodedSubreddit}`
          : 'Reddit comment'
      : '(untitled Reddit post)');

  const cleanSummary = cleanContent
    ? cleanContent
    : title
      ? sanitizeHtml(escapeTextForHtml(title), baseUrl)
      : '';
  const summary = cleanSummary ? capSummary(cleanSummary) : undefined;

  const categories: string[] = [];
  if (decodedSubreddit) categories.push(`r/${decodedSubreddit}`);
  if (typeof post.link_flair_text === 'string' && post.link_flair_text) {
    const decodedFlair = decodeHtmlEntities(post.link_flair_text).trim();
    if (decodedFlair) categories.push(decodedFlair);
  }

  return {
    guid: resolveRedditFullname(post, normalizedKind, isComment),
    url: permalink,
    title,
    author: cleanAuthor ? `u/${cleanAuthor}` : undefined,
    summary,
    content: cleanContent,
    imageUrl: extractBestRedditImage(post),
    externalUrl:
      externalUrl && !isSameRedditTargetUrl(externalUrl, permalink)
        ? externalUrl
        : undefined,
    commentsUrl,
    categories,
    publishedAt: post.created_utc
      ? new Date(post.created_utc * 1000)
      : undefined,
  };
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
      const item = parseRedditPost(post, postChild?.kind);
      const comments = extractCommentsPreview(commentsListing);
      if (comments) {
        // Store comments preview in a way that won't collide with existing fields
        // We can encode it into content or summary, but better to keep it minimal.
        // For now, append to summary as a lightweight preview.
        const commentsText = comments
          .map((c: any) => `u/${c.author}: ${c.body}`)
          .join('\n---\n');
        if (commentsText) {
          const combined = [
            item.summary,
            'Top comments:',
            renderRedditMarkdown(
              commentsText,
              item.url || 'https://www.reddit.com',
            ),
          ]
            .filter(Boolean)
            .join('\n\n');
          item.summary = capSummary(combined);
        }
      }
      items.push(item);
    }
    return {
      items,
      title: post?.subreddit
        ? `r/${decodeHtmlEntities(String(post.subreddit)).trim()}`
        : undefined,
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

export async function fetchRedditSource(
  source: RedditNormalizedSource,
  options: {
    proxyBaseUrl?: string;
    etag?: string;
    lastModified?: string;
    deadline?: AbortSignal;
  } = {},
): Promise<FetchResult> {
  const deadline = options.deadline ?? AbortSignal.timeout(15000);
  // Try RSS first as it is more reliable (less likely to be 403'd)
  const rssResult = await fetchFeed(source.fetchUrl, {
    ...options,
    deadline,
  });
  if (rssResult.success && rssResult.items.length > 0) {
    populateRedditAtomLinks(rssResult.items, { forceReddit: true });
  }
  if (
    rssResult.notModified ||
    (rssResult.success && rssResult.items.length > 0) ||
    rssResult.httpStatus === 429 ||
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

  if (deadline.aborted) {
    return {
      success: false,
      items: [],
      error: rssResult.error || 'Reddit fetch timed out',
    };
  }

  // If RSS failed or returned nothing, try the JSON API as a fallback
  const jsonUrl = buildRedditJsonFallbackUrl(source.fetchUrl);
  const userAgent = getRedditUserAgent();
  const headers: Record<string, string> = {
    'User-Agent': userAgent,
    Accept: 'application/json',
  };
  if (options.etag) {
    headers['If-None-Match'] = options.etag;
  }
  if (options.lastModified) {
    headers['If-Modified-Since'] = options.lastModified;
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

    const resolvedEtag = response.headers.get('etag')?.trim() || options.etag;
    const resolvedLastModified =
      response.headers.get('last-modified')?.trim() || options.lastModified;

    if (response.status === 304) {
      await response.body?.cancel();
      return {
        success: true,
        items: [],
        notModified: true,
        httpStatus: 304,
        ...(resolvedEtag ? { etag: resolvedEtag } : {}),
        ...(resolvedLastModified ? { lastModified: resolvedLastModified } : {}),
      };
    }

    if (response.status === 429) {
      await response.body?.cancel();
      return {
        success: false,
        items: [],
        error:
          'Reddit is rate limiting requests right now. Try again later or reduce refresh frequency for this source.',
        httpStatus: 429,
        retryAt: readRetryAt(response.headers.get('retry-after')),
      };
    }

    if (response.status === 403) {
      await response.body?.cancel();
      return {
        success: false,
        items: [],
        error: 'Reddit blocked this request (403).',
        httpStatus: 403,
      };
    }

    if (response.status === 404) {
      await response.body?.cancel();
      return {
        success: false,
        items: [],
        error: 'Subreddit, user, or post not found (404).',
        httpStatus: 404,
      };
    }

    if (!response.ok) {
      return buildHttpErrorFetchResult(response);
    }

    const contentType = response.headers.get('content-type') || '';
    const text = await readResponseText(response, MAX_JSON_RESPONSE_BYTES);

    if (
      !contentType.includes('application/json') &&
      text.trim().startsWith('<')
    ) {
      return {
        success: false,
        items: [],
        error:
          'This looks like a Reddit URL, but Reddit did not return a readable JSON feed. Check that the subreddit, user, or search URL exists.',
      };
    }

    let json: any;
    try {
      json = JSON.parse(text);
    } catch {
      return {
        success: false,
        items: [],
        error:
          'This looks like a Reddit URL, but Reddit did not return a readable JSON feed. Check that the subreddit, user, or search URL exists.',
      };
    }

    // Reddit sometimes returns error objects instead of listings
    if (json && (json.error || json.reason || json.message)) {
      const errorDetail = json.message || json.reason || String(json.error);
      return {
        success: false,
        items: [],
        error: `Reddit API error: ${errorDetail}`,
      };
    }

    const { items, title } = parseRedditJson(json);

    return {
      success: true,
      items,
      title: title || source.subreddit || source.username || 'Reddit',
      ...(resolvedEtag ? { etag: resolvedEtag } : {}),
      ...(resolvedLastModified ? { lastModified: resolvedLastModified } : {}),
    };
  } catch (err: unknown) {
    return buildCaughtFetchErrorResult(err, 'Unknown Reddit fetch error');
  }
}
