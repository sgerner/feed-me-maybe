import { ensureHttpsWww, isRedditUrl } from '#lib/reddit-comments.ts';
import * as feedFetcher from '#lib/server/feed/fetcher.ts';
import {
  areEquivalentRedditTargetUrls,
  buildCaughtFetchErrorResult,
  buildHttpErrorFetchResult,
  fetchFeed,
  populateRedditAtomLinks,
  readRetryAt,
  type ArticleBodyOrigin,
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
import { stripHtml, truncateSummary } from '#lib/server/normalization.ts';
import {
  decodeHtmlEntities,
  formatContent,
  sanitizeHtml,
} from '#lib/utils/format.ts';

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
  item: Omit<FetchedItem, 'summary' | 'content' | 'bodyOrigin'>,
  bodies: RawFetchedBodies,
  renderers: {
    renderSummary: () => string | undefined;
    renderContent: () => string | undefined;
    renderBodyOrigin: () => ArticleBodyOrigin;
  },
): FetchedItem {
  let sanitizedSummary: string | undefined;
  let summaryComputed = false;
  let sanitizedContent: string | undefined;
  let contentComputed = false;
  let resolvedBodyOrigin: ArticleBodyOrigin | undefined;
  let bodyOriginComputed = false;
  const target = { ...item } as FetchedItem & {
    [RAW_FETCHED_BODIES]?: RawFetchedBodies;
  };
  Object.defineProperty(target, RAW_FETCHED_BODIES, {
    value: bodies,
    enumerable: false,
    configurable: true,
  });
  Object.defineProperties(target, {
    bodyOrigin: {
      enumerable: true,
      configurable: true,
      get() {
        if (!bodyOriginComputed) {
          bodyOriginComputed = true;
          resolvedBodyOrigin = renderers.renderBodyOrigin();
        }
        return resolvedBodyOrigin;
      },
      set(value: ArticleBodyOrigin | undefined) {
        bodyOriginComputed = true;
        resolvedBodyOrigin = value;
      },
    },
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

function escapeProseGenericsSlice(slice: string): string {
  let current = slice;
  for (let pass = 0; pass < 6; pass++) {
    let changed = false;
    current = current.replace(
      /([A-Za-z0-9_:])<([A-Za-z_][A-Za-z0-9_,\s[\]&;:'*?=.-]*)>/g,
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
  return current.replace(
    /<(?=[A-Za-z_])([A-Za-z_][A-Za-z0-9_:-]*)/g,
    (match, rawName: string, offset: number, source: string) => {
      const rest = source.slice(offset);
      if (/^<(?:https?:\/\/|mailto:|tel:)[^\s<>]+>/i.test(rest)) {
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
      const closingRe = new RegExp(
        `<\\/\\s*${rawName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*>`,
        'i',
      );
      if (closingRe.test(rest)) return match;
      return `&lt;${rawName}`;
    },
  );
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

  const linkPermalink = absolutizeRedditUrl(post.link_permalink);
  const commentsUrl = isComment
    ? linkPermalink ||
      (permalink.toLowerCase().includes('/comments/') ? permalink : undefined)
    : permalink.toLowerCase().includes('/comments/')
      ? permalink
      : undefined;

  const resolvedExternalUrl =
    candidateExternalUrl &&
    !areEquivalentRedditTargetUrls(candidateExternalUrl, permalink)
      ? candidateExternalUrl
      : undefined;

  const getBodyOrigin = (): ArticleBodyOrigin => {
    const hasRenderableBody = renderedBodyComputed
      ? Boolean(renderedBody)
      : Boolean(
          rawContent &&
          (stripHtml(rawContent) ||
            /<(?:img|picture|video|audio|iframe|svg)\b/i.test(rawContent)),
        );
    if (hasRenderableBody && !resolvedExternalUrl) {
      return 'full';
    }
    return hasRenderableBody || rawSummary ? 'summary' : 'empty';
  };

  return attachRedditLazyBodies(
    {
      guid: resolveRedditFullname(post, normalizedKind, isComment),
      url: permalink,
      title,
      author: hasValidAuthor ? `u/${rawAuthor}` : undefined,
      imageUrl: extractBestRedditImage(post),
      externalUrl: resolvedExternalUrl,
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
      renderBodyOrigin: getBodyOrigin,
    },
  );
}

function stripHtmlOrDecode(html: string | null | undefined): string | null {
  if (!html) return null;
  const trimmed = html.trim();
  if (!trimmed) return null;
  // Reddit JSON feeds entity-encode selftext_html and body_html once unless raw_json=1 is used.
  const decoded = /<(?:!--|\/?[a-zA-Z!])/.test(trimmed)
    ? trimmed
    : decodeHtmlEntities(trimmed).trim();
  return decoded || null;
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
        body:
          (typeof c.body === 'string' && c.body) ||
          stripHtml(stripHtmlOrDecode(c.body_html) || '') ||
          '',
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
              renderBodyOrigin: () =>
                postItem.bodyOrigin === 'full'
                  ? 'full'
                  : combinedRawSummary
                    ? 'summary'
                    : (postItem.bodyOrigin ?? 'empty'),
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
    populateRedditAtomLinks(rssResult.items);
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
  const headers: Record<string, string> = {
    'User-Agent': getRedditUserAgent(),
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
