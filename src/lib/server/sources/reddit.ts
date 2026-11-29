import {
  fetchFeed,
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
import { stripHtml } from '#lib/server/normalization.ts';
import {
  decodeHtmlEntities,
  formatContent,
  sanitizeHtml,
} from '#lib/utils/format.ts';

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

function escapeProseGenericTypes(markdown: string): string {
  const codeBlockOrSpanRe =
    /(?:^|\n)(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n\1[ \t]*(?=\n|$)|$)|(?:^|\n)(?:(?: {4}|\t)[^\n]*(?:\n|$))+|(`+)(?:(?!\2)[\s\S])+?\2/g;
  let out = '';
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = codeBlockOrSpanRe.exec(markdown)) !== null) {
    if (match.index > lastIndex) {
      out += escapeProseGenericsSlice(markdown.slice(lastIndex, match.index));
    }
    out += match[0];
    lastIndex = match.index + match[0].length;
  }
  if (lastIndex < markdown.length) {
    out += escapeProseGenericsSlice(markdown.slice(lastIndex));
  }
  return out;
}

function renderRedditMarkdown(markdown: string, baseUrl: string): string {
  const prepared = isLikelyRawHtml(markdown)
    ? markdown
    : escapeProseGenericTypes(decodeHtmlEntities(markdown));
  return formatContent(prepared, baseUrl).trim();
}

function renderRedditBody(post: any, baseUrl: string): string | undefined {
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

function capSummary(text: string): string {
  if (text.length <= 500) return text;
  return stripHtml(text).slice(0, 500).trim();
}

export function parseRedditPost(post: any, kind?: string): FetchedItem {
  const normalizedKind =
    typeof kind === 'string' && kind.trim()
      ? kind.trim().toLowerCase()
      : typeof post?.name === 'string' && /^t[13]_/i.test(post.name.trim())
        ? post.name.trim().slice(0, 2).toLowerCase()
        : undefined;

  const isComment =
    normalizedKind === 't1' ||
    (normalizedKind !== 't3' &&
      !post.title &&
      (typeof post.body === 'string' ||
        typeof post.body_html === 'string' ||
        Boolean(post.link_title)));

  const externalUrl = post.is_self ? undefined : absolutizeRedditUrl(post.url);

  const permalink =
    absolutizeRedditUrl(post.permalink) ||
    absolutizeRedditUrl(post.link_permalink) ||
    externalUrl ||
    '';
  const baseUrl = permalink || 'https://www.reddit.com';

  const cleanContent = renderRedditBody(post, baseUrl);

  const decodedTitle =
    typeof post.title === 'string' ? decodeHtmlEntities(post.title).trim() : '';
  const decodedLinkTitle =
    typeof post.link_title === 'string'
      ? decodeHtmlEntities(post.link_title).trim()
      : '';
  const decodedAuthor =
    typeof post.author === 'string'
      ? decodeHtmlEntities(post.author).trim()
      : '';
  const bareAuthor = decodedAuthor.replace(/^\/?u\//i, '');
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
        ? bareAuthor
          ? `/u/${bareAuthor} on ${decodedLinkTitle}`
          : `Comment on: ${decodedLinkTitle}`
        : decodedSubreddit
          ? bareAuthor
            ? `/u/${bareAuthor} in r/${decodedSubreddit}`
            : `Comment in r/${decodedSubreddit}`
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
  const decodedFlair =
    typeof post.link_flair_text === 'string'
      ? decodeHtmlEntities(post.link_flair_text).trim()
      : '';
  if (decodedFlair) categories.push(decodedFlair);

  const rawId =
    typeof post.id === 'string'
      ? post.id.trim().replace(/^(?:t[13]|reddit)_/i, '')
      : post.id != null
        ? String(post.id).trim()
        : typeof post.name === 'string'
          ? post.name.trim().replace(/^t[13]_/i, '')
          : '';

  return {
    guid: rawId ? `${isComment ? 't1' : 't3'}_${rawId}` : undefined,
    url: permalink,
    title,
    author: bareAuthor ? `u/${bareAuthor}` : undefined,
    summary,
    content: cleanContent,
    imageUrl: extractBestRedditImage(post),
    externalUrl:
      externalUrl && externalUrl !== permalink ? externalUrl : undefined,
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
    const post = postListing?.data?.children?.[0]?.data;
    if (post) {
      const item = parseRedditPost(post);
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
