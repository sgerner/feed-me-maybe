import {
  fetchFeed,
  getRawFetchedItemBodies,
  readRetryAt,
  type FetchResult,
  type FetchedItem,
} from '#lib/server/feed/fetcher.ts';
import {
  MAX_JSON_RESPONSE_BYTES,
  SafeFetchError,
  fetchSafe,
  readResponseText,
} from '#lib/server/network.ts';
import { readPrivateEnv } from '#lib/server/env.ts';
import { decodeHtmlEntities, stripHtml } from '#lib/server/normalization.ts';
import { sanitizeHtml } from '#lib/utils/format.ts';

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

const REDDIT_HOSTS = new Set([
  'reddit.com',
  'www.reddit.com',
  'old.reddit.com',
  'new.reddit.com',
  'm.reddit.com',
  'sh.reddit.com',
  'np.reddit.com',
]);

const SUBREDDIT_LISTINGS = new Set([
  'new',
  'hot',
  'top',
  'rising',
  'controversial',
  'best',
]);

export function isRedditUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return REDDIT_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function ensureHttpsWww(input: string): URL {
  const url = new URL(input);
  url.protocol = 'https:';
  url.hostname = 'www.reddit.com';
  url.port = '';
  url.hash = '';
  return url;
}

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

const SC_OFF_MARKER = '<!-- SC_OFF -->';
const SC_ON_MARKER = '<!-- SC_ON -->';
const MAX_ATOM_FOOTER_SCAN_CHARS = 16_384;

function stripHtmlOrDecode(html: string | null | undefined): string | null {
  if (!html) return null;
  // Reddit HTML entities are often escaped inside the JSON string.
  return stripHtml(html) || null;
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

function isSameRedditTargetUrl(candidateUrl: string, itemUrl: string): boolean {
  if (!itemUrl) return false;
  if (candidateUrl === itemUrl) return true;
  if (isRedditUrl(candidateUrl) && isRedditUrl(itemUrl)) {
    return (
      normalizeRedditUrl(candidateUrl).normalizedUrl ===
      normalizeRedditUrl(itemUrl).normalizedUrl
    );
  }
  return false;
}

function isAsciiWhitespace(code: number): boolean {
  return (
    code === 0x20 ||
    code === 0x09 ||
    code === 0x0a ||
    code === 0x0c ||
    code === 0x0d
  );
}

function findHtmlTagEnd(html: string, startIndex: number): number {
  let quote = 0;
  for (let i = startIndex; i < html.length; i += 1) {
    const code = html.charCodeAt(i);
    if (quote !== 0) {
      if (code === quote) quote = 0;
    } else if (code === 0x22 /* " */ || code === 0x27 /* ' */) {
      quote = code;
    } else if (code === 0x3e /* > */) {
      return i;
    }
  }
  return -1;
}

function findAnchorCloseTagEnd(html: string, closeStart: number): number {
  if (
    closeStart + 3 >= html.length ||
    html.charCodeAt(closeStart) !== 0x3c /* < */ ||
    html.charCodeAt(closeStart + 1) !== 0x2f /* / */ ||
    (html.charCodeAt(closeStart + 2) | 32) !== 0x61 /* a */
  ) {
    return -1;
  }
  let i = closeStart + 3;
  while (i < html.length && isAsciiWhitespace(html.charCodeAt(i))) {
    i += 1;
  }
  return i < html.length && html.charCodeAt(i) === 0x3e /* > */ ? i : -1;
}

function readHrefAttribute(attrSlice: string): string | undefined {
  const len = attrSlice.length;
  let i = 0;
  while (i < len) {
    while (
      i < len &&
      (isAsciiWhitespace(attrSlice.charCodeAt(i)) ||
        attrSlice.charCodeAt(i) === 0x2f) /* / */
    ) {
      i += 1;
    }
    if (i >= len) break;
    const nameStart = i;
    while (
      i < len &&
      !isAsciiWhitespace(attrSlice.charCodeAt(i)) &&
      attrSlice.charCodeAt(i) !== 0x3d /* = */ &&
      attrSlice.charCodeAt(i) !== 0x2f /* / */
    ) {
      i += 1;
    }
    const name = attrSlice.slice(nameStart, i).toLowerCase();
    while (i < len && isAsciiWhitespace(attrSlice.charCodeAt(i))) {
      i += 1;
    }
    let rawValue = '';
    if (i < len && attrSlice.charCodeAt(i) === 0x3d /* = */) {
      i += 1;
      while (i < len && isAsciiWhitespace(attrSlice.charCodeAt(i))) {
        i += 1;
      }
      if (i < len) {
        const quote = attrSlice.charCodeAt(i);
        if (quote === 0x22 /* " */ || quote === 0x27 /* ' */) {
          const quoteChar = quote === 0x22 ? '"' : "'";
          const valueStart = i + 1;
          const valueEnd = attrSlice.indexOf(quoteChar, valueStart);
          if (valueEnd === -1) {
            rawValue = attrSlice.slice(valueStart);
            i = len;
          } else {
            rawValue = attrSlice.slice(valueStart, valueEnd);
            i = valueEnd + 1;
          }
        } else {
          const valueStart = i;
          while (i < len && !isAsciiWhitespace(attrSlice.charCodeAt(i))) {
            i += 1;
          }
          rawValue = attrSlice.slice(valueStart, i);
        }
      }
    }
    if (name === 'href') {
      return decodeHtmlEntities(rawValue);
    }
  }
  return undefined;
}

function extractRedditAtomFooterLinkHref(rawHtml: string): string | undefined {
  if (!rawHtml) return undefined;

  const scOnIndex = rawHtml.lastIndexOf(SC_ON_MARKER);
  let footer: string;
  if (scOnIndex !== -1) {
    const start = scOnIndex + SC_ON_MARKER.length;
    footer = rawHtml.slice(start, start + MAX_ATOM_FOOTER_SCAN_CHARS);
  } else {
    if (rawHtml.includes(SC_OFF_MARKER)) return undefined;
    footer =
      rawHtml.length > MAX_ATOM_FOOTER_SCAN_CHARS
        ? rawHtml.slice(-MAX_ATOM_FOOTER_SCAN_CHARS)
        : rawHtml;
  }

  let cursor = 0;
  while (cursor < footer.length) {
    const lt = footer.indexOf('<', cursor);
    if (lt === -1) break;
    if (
      lt + 2 >= footer.length ||
      (footer.charCodeAt(lt + 1) | 32) !== 0x61 /* a */ ||
      !isAsciiWhitespace(footer.charCodeAt(lt + 2))
    ) {
      cursor = lt + 1;
      continue;
    }

    const gt = findHtmlTagEnd(footer, lt + 2);
    if (gt === -1) break;
    cursor = gt + 1;
    if (footer.charCodeAt(gt - 1) === 0x2f /* / */) {
      continue;
    }

    const closeLt = footer.indexOf('<', gt + 1);
    if (closeLt === -1) break;
    const closeGt = findAnchorCloseTagEnd(footer, closeLt);
    if (closeGt === -1) {
      cursor = closeLt;
      continue;
    }

    const label = decodeHtmlEntities(footer.slice(gt + 1, closeLt)).trim();
    cursor = closeGt + 1;
    if (label.toLowerCase() !== '[link]') {
      continue;
    }

    return readHrefAttribute(footer.slice(lt + 2, gt));
  }

  return undefined;
}

function populateRedditAtomExternalUrls(items: FetchedItem[]): void {
  for (const item of items) {
    if (item.externalUrl) continue;
    if (item.guid && /^t1_/i.test(item.guid.trim())) continue;

    const rawBodies = getRawFetchedItemBodies(item);
    if (!rawBodies) continue;

    const rawHtml = rawBodies.rawContent || rawBodies.rawSummary;
    if (!rawHtml) continue;

    const baseUrl =
      (rawBodies.rawContent ? rawBodies.contentBase : rawBodies.summaryBase) ||
      item.url ||
      'https://www.reddit.com';
    const rawHref = extractRedditAtomFooterLinkHref(rawHtml);
    const resolved = safeRedditHttpUrl(rawHref, baseUrl);
    if (resolved && !isSameRedditTargetUrl(resolved, item.url)) {
      item.externalUrl = resolved;
    }
  }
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

  const prefix =
    normalizedKind === 't1' || (normalizedKind !== 't3' && isComment)
      ? 't1'
      : 't3';
  return `${prefix}_${rawId}`;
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

  const permalink =
    absolutizeRedditUrl(post.permalink) ||
    absolutizeRedditUrl(post.link_permalink) ||
    externalUrl ||
    '';

  const rawBody =
    (typeof post.selftext === 'string' && post.selftext) ||
    (typeof post.body === 'string' && post.body) ||
    stripHtmlOrDecode(post.selftext_html) ||
    stripHtmlOrDecode(post.body_html) ||
    null;

  const cleanContent = rawBody
    ? sanitizeHtml(rawBody, permalink || 'https://www.reddit.com') || undefined
    : undefined;

  const decodedTitle =
    typeof post.title === 'string' && post.title
      ? decodeHtmlEntities(post.title)
      : '';
  const decodedLinkTitle =
    typeof post.link_title === 'string' && post.link_title
      ? decodeHtmlEntities(post.link_title)
      : '';
  const rawAuthor = typeof post.author === 'string' ? post.author.trim() : '';
  const cleanAuthor = rawAuthor.replace(/^\/?u\//i, '');
  const decodedSubreddit =
    typeof post.subreddit === 'string' && post.subreddit
      ? decodeHtmlEntities(post.subreddit)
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

  const rawSummary = cleanContent || title || '';
  const cleanSummary = rawSummary
    ? sanitizeHtml(rawSummary, permalink || 'https://www.reddit.com')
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
            sanitizeHtml(commentsText, item.url || 'https://www.reddit.com'),
          ]
            .filter(Boolean)
            .join('\n\n');
          item.summary = capSummary(combined);
        }
      }
      items.push(item);
    }
    return { items, title: post ? `r/${post.subreddit}` : undefined };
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
    populateRedditAtomExternalUrls(rssResult.items);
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
  const userAgent =
    readPrivateEnv('REDDIT_USER_AGENT')?.trim() ||
    'web:feed-me-maybe:v1.0 (by /u/sgerner)';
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
      await response.body?.cancel();
      return {
        success: false,
        items: [],
        error: `HTTP error ${response.status}`,
        httpStatus: response.status,
        retryAt: readRetryAt(response.headers.get('retry-after')),
        ...(response.status === 410 ? { permanentFailure: true } : {}),
      };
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
    const errorMessage =
      err instanceof Error ? err.message : 'Unknown Reddit fetch error';
    const isPermanentSafeFetch =
      err instanceof SafeFetchError && err.code !== 'dns_failure';
    return {
      success: false,
      items: [],
      error: errorMessage,
      ...(err instanceof SafeFetchError ? { errorCode: err.code } : {}),
      ...(isPermanentSafeFetch ? { permanentFailure: true } : {}),
    };
  }
}
