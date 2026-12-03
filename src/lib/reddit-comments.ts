export const REDDIT_COMMENT_SORTS = [
  'confidence',
  'top',
  'new',
  'controversial',
  'old',
  'qa',
] as const;

export type RedditCommentSort = (typeof REDDIT_COMMENT_SORTS)[number];

const VALID_REDDIT_COMMENT_SORTS = new Set<string>(REDDIT_COMMENT_SORTS);

export function normalizeRedditCommentSort(
  value: unknown,
): RedditCommentSort | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toLowerCase();
  if (normalized === 'best') return 'confidence';
  return VALID_REDDIT_COMMENT_SORTS.has(normalized)
    ? (normalized as RedditCommentSort)
    : null;
}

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
  sort?: RedditCommentSort;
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

export function decodeRedditCommentEntities(value: string): string {
  if (!value || !value.includes('&')) return value;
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

function normalizeRedditWebUrl(
  value: unknown,
  fallbackThreadUrl?: string,
): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  try {
    const resolved = new URL(
      value.trim(),
      fallbackThreadUrl || 'https://www.reddit.com',
    );
    if (!['http:', 'https:'].includes(resolved.protocol)) return undefined;
    if (resolved.username || resolved.password) return undefined;
    if (!isRedditUrl(resolved.href)) return undefined;
    const normalized = ensureHttpsWww(resolved.href);
    normalized.pathname = normalized.pathname.replace(/\.json$/i, '');
    normalized.search = '';
    return normalized.href;
  } catch {
    return undefined;
  }
}

function extractMoreCount(node: any): number {
  const data = node?.data;
  if (typeof data?.count === 'number' && data.count > 0) {
    return data.count;
  }
  if (Array.isArray(data?.children) && data.children.length > 0) {
    return data.children.length;
  }
  return 0;
}

function isContinueThreadMoreNode(node: any): boolean {
  return node?.kind === 'more' && node?.data?.id === '_';
}

function parseCommentNode(
  node: any,
  depth = 0,
  threadUrl?: string,
): RedditComment | null {
  if (!node || node.kind === 'more') return null;
  const data = node.data;
  if (!data || data.body === undefined) return null;

  const replies: RedditComment[] = [];
  let moreCount = 0;
  let continueThread = false;
  if (data.replies?.data?.children) {
    for (const child of data.replies.data.children) {
      if (child?.kind === 'more') {
        if (isContinueThreadMoreNode(child)) {
          continueThread = true;
        }
        moreCount += extractMoreCount(child);
        continue;
      }
      const parsed = parseCommentNode(child, depth + 1, threadUrl);
      if (parsed) replies.push(parsed);
    }
  }

  const id = String(data.id || '');
  const permalink =
    normalizeRedditWebUrl(data.permalink, threadUrl) ||
    (threadUrl && id
      ? `${threadUrl.replace(/\/+$/, '')}/${encodeURIComponent(id)}/`
      : undefined);

  return {
    id,
    author: data.author || '[deleted]',
    body: decodeRedditCommentEntities(String(data.body || '')),
    score: data.score ?? 0,
    createdAt: data.created_utc
      ? new Date(data.created_utc * 1000).toISOString()
      : '',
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
  if (typeof sort === 'string' && sort.trim()) {
    const normalizedSort = normalizeRedditCommentSort(sort);
    if (!normalizedSort) {
      throw new Error('Invalid Reddit comment sort');
    }
    parsed.searchParams.set('sort', normalizedSort);
  }
  return parsed.href;
}

export function parseRedditCommentsPayload(
  data: unknown,
  fallbackThreadUrl?: string,
): RedditCommentsPayload {
  if (!Array.isArray(data) || data.length < 2) {
    return {
      comments: [],
      moreCount: 0,
      ...(normalizeRedditWebUrl(fallbackThreadUrl)
        ? { threadUrl: normalizeRedditWebUrl(fallbackThreadUrl) }
        : {}),
    };
  }

  const postData = data[0]?.data?.children?.[0]?.data;
  const threadUrl =
    normalizeRedditWebUrl(postData?.permalink, fallbackThreadUrl) ||
    normalizeRedditWebUrl(fallbackThreadUrl);
  const commentsListing = data[1];
  const children = commentsListing?.data?.children || [];
  const comments: RedditComment[] = [];
  let moreCount = 0;

  for (const child of children) {
    if (child?.kind === 'more') {
      moreCount += extractMoreCount(child);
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
