export const REDDIT_HOSTS = new Set([
  'reddit.com',
  'www.reddit.com',
  'old.reddit.com',
  'new.reddit.com',
  'm.reddit.com',
  'sh.reddit.com',
  'np.reddit.com',
]);

export function isRedditUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return REDDIT_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export function ensureHttpsWww(input: string): URL {
  const url = new URL(input);
  url.protocol = 'https:';
  url.hostname = 'www.reddit.com';
  url.port = '';
  url.hash = '';
  return url;
}

export const REDDIT_COMMENT_SORTS = [
  'confidence',
  'top',
  'new',
  'controversial',
  'old',
  'qa',
] as const;

export type RedditCommentSort = (typeof REDDIT_COMMENT_SORTS)[number];

const REDDIT_COMMENT_SORT_SET = new Set<string>(REDDIT_COMMENT_SORTS);

export interface RedditComment {
  id: string;
  author: string;
  body: string;
  score: number;
  createdAt: string;
  depth: number;
  isSubmitter?: boolean;
  permalink?: string;
  moreCount?: number;
  continueThread?: boolean;
  replies: RedditComment[];
}

export interface RedditCommentsPayload {
  comments: RedditComment[];
  moreCount: number;
  threadUrl?: string;
}

const REDDIT_HTML_ENTITIES: Record<string, string> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&apos;': "'",
  '&#39;': "'",
  '&#x27;': "'",
  '&#x2f;': '/',
  '&#47;': '/',
  '&nbsp;': ' ',
};

export function normalizeRedditCommentSort(
  value: unknown,
): RedditCommentSort | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toLowerCase();
  if (!normalized) return null;
  if (normalized === 'best') return 'confidence';
  return REDDIT_COMMENT_SORT_SET.has(normalized)
    ? (normalized as RedditCommentSort)
    : null;
}

export function decodeRedditCommentEntities(value: string): string {
  if (!value.includes('&')) return value;
  return value.replace(
    /&(?:amp|lt|gt|quot|apos|nbsp|#39|#x27|#x2F|#47|#(\d+)|#x([0-9a-fA-F]+));/gi,
    (match, dec, hex) => {
      if (dec !== undefined) {
        const code = Number.parseInt(dec, 10);
        return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
          ? String.fromCodePoint(code)
          : match;
      }
      if (hex !== undefined) {
        const code = Number.parseInt(hex, 16);
        return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
          ? String.fromCodePoint(code)
          : match;
      }
      return REDDIT_HTML_ENTITIES[match.toLowerCase()] ?? match;
    },
  );
}

function normalizeRedditWebUrl(rawUrl: string | undefined): string | undefined {
  const trimmed = (rawUrl ?? '').trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed, 'https://www.reddit.com');
    const host = parsed.hostname.toLowerCase();
    if (!REDDIT_HOSTS.has(host) && !host.endsWith('.reddit.com')) {
      return undefined;
    }
    const canonical = ensureHttpsWww(parsed.href);
    canonical.pathname = canonical.pathname.replace(/\.json$/i, '');
    return canonical.href;
  } catch {
    return undefined;
  }
}

function resolveCommentPermalink(
  data: Record<string, unknown>,
  threadUrl?: string,
): string | undefined {
  if (typeof data.permalink === 'string' && data.permalink.trim()) {
    return normalizeRedditWebUrl(data.permalink);
  }
  if (threadUrl && typeof data.id === 'string' && data.id.trim()) {
    const base = threadUrl.replace(/\/?$/, '/');
    return normalizeRedditWebUrl(`${base}${data.id}/`);
  }
  return undefined;
}

function extractMorePlaceholder(node: unknown): {
  moreCount: number;
  continueThread: boolean;
} {
  if (!node || typeof node !== 'object') {
    return { moreCount: 0, continueThread: false };
  }
  const record = node as { kind?: unknown; data?: Record<string, unknown> };
  if (record.kind !== 'more') {
    return { moreCount: 0, continueThread: false };
  }
  const data = record.data ?? {};
  const rawCount =
    typeof data.count === 'number' && Number.isFinite(data.count)
      ? Math.max(0, Math.floor(data.count))
      : 0;
  const childrenCount = Array.isArray(data.children) ? data.children.length : 0;
  const count = rawCount > 0 ? rawCount : childrenCount;
  const continueThread =
    count === 0 && (data.id === '_' || rawCount === 0) && childrenCount === 0;
  return { moreCount: count, continueThread };
}

type RawRedditListingNode = {
  kind?: unknown;
  data?: {
    id?: unknown;
    author?: unknown;
    body?: unknown;
    score?: unknown;
    created_utc?: unknown;
    is_submitter?: unknown;
    permalink?: unknown;
    replies?: {
      data?: {
        children?: unknown[];
      };
    };
  };
};

function parseCommentNode(
  node: unknown,
  depth = 0,
  threadUrl?: string,
): RedditComment | null {
  if (!node || typeof node !== 'object') return null;
  const typed = node as RawRedditListingNode;
  if (typed.kind === 'more') return null;
  const data = typed.data;
  if (!data || data.body === undefined) return null;

  const replies: RedditComment[] = [];
  let moreCount = 0;
  let continueThread = false;
  const replyChildren =
    data.replies && typeof data.replies === 'object'
      ? data.replies.data?.children
      : undefined;
  if (Array.isArray(replyChildren)) {
    for (const child of replyChildren) {
      if (
        child &&
        typeof child === 'object' &&
        (child as { kind?: unknown }).kind === 'more'
      ) {
        const more = extractMorePlaceholder(child);
        moreCount += more.moreCount;
        if (more.continueThread) {
          continueThread = true;
        }
        continue;
      }
      const parsed = parseCommentNode(child, depth + 1, threadUrl);
      if (parsed) replies.push(parsed);
    }
  }

  const permalink = resolveCommentPermalink(
    data as Record<string, unknown>,
    threadUrl,
  );
  const createdUtc =
    typeof data.created_utc === 'number' && Number.isFinite(data.created_utc)
      ? data.created_utc
      : 0;

  return {
    id: typeof data.id === 'string' ? data.id : String(data.id ?? ''),
    author:
      typeof data.author === 'string' && data.author
        ? data.author
        : '[deleted]',
    body: decodeRedditCommentEntities(String(data.body || '')),
    score:
      typeof data.score === 'number' && Number.isFinite(data.score)
        ? data.score
        : 0,
    createdAt: createdUtc ? new Date(createdUtc * 1000).toISOString() : '',
    depth,
    isSubmitter: Boolean(data.is_submitter),
    ...(permalink ? { permalink } : {}),
    ...(moreCount > 0 ? { moreCount } : {}),
    ...(continueThread ? { continueThread: true } : {}),
    replies,
  };
}

export function normalizeRedditCommentsUrl(
  url: string,
  sort?: string | null,
): string {
  const parsed = ensureHttpsWww(url);
  const path = parsed.pathname.replace(/\/$/, '');
  if (!path.endsWith('.json')) {
    parsed.pathname = `${path}.json`;
  }
  if (sort !== undefined && sort !== null && sort !== '') {
    const normalizedSort = normalizeRedditCommentSort(sort);
    if (!normalizedSort) {
      throw new Error(`Invalid Reddit comment sort: ${sort}`);
    }
    parsed.searchParams.set('sort', normalizedSort);
  }
  return parsed.href;
}

export function parseRedditCommentsPayload(
  data: unknown,
  fallbackThreadUrl?: string,
): RedditCommentsPayload {
  const normalizedFallback = normalizeRedditWebUrl(fallbackThreadUrl);
  if (!Array.isArray(data) || data.length < 2) {
    return {
      comments: [],
      moreCount: 0,
      ...(normalizedFallback ? { threadUrl: normalizedFallback } : {}),
    };
  }

  const firstListing = data[0] as
    | { data?: { children?: Array<{ data?: { permalink?: unknown } }> } }
    | undefined;
  const postData = firstListing?.data?.children?.[0]?.data;
  const threadUrl =
    normalizeRedditWebUrl(
      typeof postData?.permalink === 'string' ? postData.permalink : undefined,
    ) ?? normalizedFallback;

  const commentsListing = data[1] as
    { data?: { children?: unknown[] } } | undefined;
  const children = Array.isArray(commentsListing?.data?.children)
    ? commentsListing.data.children
    : [];
  const comments: RedditComment[] = [];
  let moreCount = 0;

  for (const child of children) {
    if (
      child &&
      typeof child === 'object' &&
      (child as { kind?: unknown }).kind === 'more'
    ) {
      moreCount += extractMorePlaceholder(child).moreCount;
      continue;
    }
    const parsed = parseCommentNode(child, 0, threadUrl);
    if (parsed) comments.push(parsed);
  }

  return {
    comments,
    moreCount,
    ...(threadUrl ? { threadUrl } : {}),
  };
}

export function parseRedditCommentsResponse(data: unknown): RedditComment[] {
  return parseRedditCommentsPayload(data).comments;
}
