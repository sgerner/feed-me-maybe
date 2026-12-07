import { decodeHtmlEntities } from '#lib/utils/format.ts';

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

export function decodeRedditCommentEntities(value: string): string {
  if (!value) return value;
  return decodeHtmlEntities(value);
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

export function deriveRedditThreadPermalink(
  value: string | null | undefined,
  options: { isComment?: boolean; commentId?: string } = {},
): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(value.trim());
  } catch {
    return undefined;
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) return undefined;
  if (parsed.username || parsed.password) return undefined;
  if (!isRedditUrl(parsed.href)) return undefined;

  const trimmedPath = parsed.pathname.replace(/\/+$/, '');
  const withoutExt = trimmedPath
    .replace(/\.(?:json|rss)$/i, '')
    .replace(/\/+$/, '');
  const hadFeedExt = withoutExt.length !== trimmedPath.length;
  const parts = withoutExt.split('/').filter(Boolean);

  const first = parts[0]?.toLowerCase();
  const third = parts[2]?.toLowerCase();
  let commentsIdx = -1;
  if (first === 'comments') {
    commentsIdx = 0;
  } else if (
    (first === 'r' || first === 'user' || first === 'u') &&
    third === 'comments'
  ) {
    commentsIdx = 2;
  }
  if (commentsIdx === -1) return undefined;

  const tail = parts.slice(commentsIdx + 1);
  if (tail.length === 0) return undefined;

  const normalizedCommentId = options.commentId?.trim().toLowerCase() || '';
  let keepTailCount = Math.min(tail.length, 2);
  let truncated = tail.length > 2 || hadFeedExt;

  if (tail.length >= 3 && tail[1]?.toLowerCase() === 'comment') {
    keepTailCount = 1;
    truncated = true;
  } else if (
    tail.length === 2 &&
    options.isComment &&
    normalizedCommentId &&
    tail[1]?.toLowerCase() === normalizedCommentId &&
    tail[0]?.toLowerCase() !== normalizedCommentId
  ) {
    keepTailCount = 1;
    truncated = true;
  }

  if (!truncated) {
    return parsed.href;
  }

  const threadParts = parts.slice(0, commentsIdx + 1 + keepTailCount);
  const resolved = new URL(parsed.origin);
  resolved.pathname = `/${threadParts.join('/')}/`;
  return resolved.href;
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
