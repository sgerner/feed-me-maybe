import * as feedFetcher from '#lib/server/feed/fetcher.ts';
import {
  fetchFeed,
  readRetryAt,
  type FetchResult,
  type FetchedItem,
  type RawFetchedBodies,
} from '#lib/server/feed/fetcher.ts';
import {
  MAX_JSON_RESPONSE_BYTES,
  SafeFetchError,
  fetchSafe,
  readResponseText,
} from '#lib/server/network.ts';
import { readPrivateEnv } from '#lib/server/env.ts';
import { stripHtml } from '#lib/server/normalization.ts';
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

function decodeHtmlEntities(str: string): string {
  return str
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/&#x2F;/g, '/')
    .replace(/&#39;/g, "'")
    .replace(/&#47;/g, '/');
}

function stripHtmlOrDecode(html: string | null | undefined): string | null {
  if (!html) return null;
  // Reddit HTML entities are often escaped inside the JSON string.
  return stripHtml(html) || null;
}

function absolutizeRedditUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  try {
    const resolved = new URL(value.trim(), 'https://www.reddit.com');
    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') {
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
): FetchedItem {
  if (typeof feedFetcher.attachLazySanitizedBodies === 'function') {
    return feedFetcher.attachLazySanitizedBodies(item, bodies);
  }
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
          if (bodies.rawSummary) {
            const clean = sanitizeHtml(bodies.rawSummary, bodies.summaryBase);
            const bounded =
              clean.length > 500
                ? stripHtml(clean).slice(0, 500).trim()
                : clean;
            sanitizedSummary = bounded || undefined;
          }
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
          if (bodies.rawContent) {
            sanitizedContent =
              sanitizeHtml(bodies.rawContent, bodies.contentBase) || undefined;
          }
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
  return stripHtml(text).slice(0, 500).trim();
}

export function parseRedditPost(post: any, kind?: string): FetchedItem {
  const isComment =
    kind === 't1' ||
    (!post.title &&
      (typeof post.body === 'string' ||
        typeof post.body_html === 'string' ||
        Boolean(post.link_title)));

  const externalUrl = post.is_self ? undefined : absolutizeRedditUrl(post.url);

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

  const hasUsableBody = Boolean(
    rawBody &&
    (stripHtml(rawBody) ||
      /<(?:img|video|picture|figure|svg)\b/i.test(rawBody)),
  );
  const bodyBase = permalink || 'https://www.reddit.com';

  const title =
    post.title ||
    (isComment
      ? post.link_title
        ? `Comment on: ${post.link_title}`
        : post.subreddit
          ? `Comment in r/${post.subreddit}`
          : 'Reddit comment'
      : '(untitled Reddit post)');

  const rawContent = hasUsableBody ? rawBody! : '';
  const rawSummary = (hasUsableBody ? rawBody! : '') || title || '';

  const categories: string[] = [];
  if (post.subreddit) categories.push(`r/${post.subreddit}`);
  if (post.link_flair_text) categories.push(post.link_flair_text);

  return attachRedditLazyBodies(
    {
      guid: `reddit_${post.id}`,
      url: permalink,
      title,
      author: post.author ? `u/${post.author}` : undefined,
      imageUrl: extractBestRedditImage(post),
      externalUrl:
        externalUrl && externalUrl !== permalink ? externalUrl : undefined,
      categories,
      publishedAt: post.created_utc
        ? new Date(post.created_utc * 1000)
        : undefined,
    },
    {
      rawSummary,
      summaryBase: bodyBase,
      rawContent,
      contentBase: bodyBase,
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
    const post = postListing?.data?.children?.[0]?.data;
    if (post) {
      let item = parseRedditPost(post);
      const comments = extractCommentsPreview(commentsListing);
      if (comments) {
        // Store comments preview in a way that won't collide with existing fields
        // We can encode it into content or summary, but better to keep it minimal.
        // For now, append to summary as a lightweight preview.
        const commentsText = comments
          .map((c: any) => `u/${c.author}: ${c.body}`)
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
          item = attachRedditLazyBodies(
            {
              guid: item.guid,
              url: item.url,
              title: item.title,
              author: item.author,
              imageUrl: item.imageUrl,
              externalUrl: item.externalUrl,
              categories: item.categories,
              publishedAt: item.publishedAt,
            },
            {
              rawSummary: combinedRawSummary,
              summaryBase: baseUrl,
              rawContent: existingBodies?.rawContent || '',
              contentBase: existingBodies?.contentBase || baseUrl,
            },
          );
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
  const jsonUrl = source.fetchUrl.replace(/\.rss(\?|$)/, '.json$1');
  const userAgent =
    readPrivateEnv('REDDIT_USER_AGENT')?.trim() ||
    'web:feed-me-maybe:v1.0 (by /u/sgerner)';
  const headers: Record<string, string> = {
    'User-Agent': userAgent,
    Accept: 'application/json',
  };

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

    if (items.length === 0) {
      return {
        success: true,
        items: [],
        title: title || source.subreddit || source.username || 'Reddit',
      };
    }

    return {
      success: true,
      items,
      title: title || source.subreddit || source.username || 'Reddit',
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
