export type ArticleSort = 'ranked' | 'newest' | 'oldest';

export type FeedFilter = 'all' | 'unread';

export const ARTICLE_SORT_OPTIONS: ReadonlyArray<{
  value: ArticleSort;
  label: string;
}> = [
  { value: 'ranked', label: 'Ranked' },
  { value: 'newest', label: 'Newest' },
  { value: 'oldest', label: 'Oldest' },
];

export const FEED_FILTER_OPTIONS: ReadonlyArray<{
  value: FeedFilter;
  label: string;
}> = [
  { value: 'all', label: 'All' },
  { value: 'unread', label: 'Unread' },
];

export function isArticleSort(value: unknown): value is ArticleSort {
  return value === 'ranked' || value === 'newest' || value === 'oldest';
}

export function isFeedFilter(value: unknown): value is FeedFilter {
  return value === 'all' || value === 'unread';
}

export class ArticleCursorError extends Error {
  constructor(message = 'Invalid article cursor') {
    super(message);
    this.name = 'ArticleCursorError';
  }
}

export type ArticleCursorScope = 'live' | 'saved' | 'history' | 'hidden';

export type ArticleCursor = {
  sort: ArticleSort;
  snapshotAt: number;
  scope?: ArticleCursorScope;
  revision?: number;
  ashId?: number;
  uiId?: number;
  shId?: number;
  score?: number;
  timestamp: number;
  id: string;
};

export function parseArticleSort(
  value: string | null | undefined,
  fallback: ArticleSort = 'ranked',
): ArticleSort {
  if (value === 'ranked') return 'ranked';
  if (value === 'newest' || value === 'latest') return 'newest';
  if (value === 'oldest') return 'oldest';
  return fallback;
}

export function parseFeedFilter(
  value: string | null | undefined,
  fallback: FeedFilter = 'all',
): FeedFilter {
  if (value === 'all') return 'all';
  if (value === 'unread') return 'unread';
  return fallback;
}

export function resolveFeedUnreadOnly(
  rawUnread: string | null | undefined,
  defaultFeedFilter: FeedFilter = 'all',
): boolean {
  if (rawUnread === '1' || rawUnread === 'true') return true;
  if (rawUnread === '0' || rawUnread === 'false') return false;
  return defaultFeedFilter === 'unread';
}

export function parseStrictArticleSort(
  value: string | null | undefined,
): ArticleSort {
  if (
    value === null ||
    value === undefined ||
    value === '' ||
    value === 'ranked'
  ) {
    return 'ranked';
  }
  if (value === 'newest' || value === 'latest') return 'newest';
  if (value === 'oldest') return 'oldest';
  throw new ArticleCursorError('sort must be ranked, newest, or oldest');
}

export function parseSavedArticleSort(
  value: string | null | undefined,
): ArticleSort {
  if (value === 'ranked') return 'ranked';
  if (value === 'oldest') return 'oldest';
  return 'newest';
}

export function parseStrictSavedArticleSort(
  value: string | null | undefined,
): ArticleSort {
  if (
    value === null ||
    value === undefined ||
    value === '' ||
    value === 'newest' ||
    value === 'latest'
  ) {
    return 'newest';
  }
  if (value === 'oldest') return 'oldest';
  if (value === 'ranked') return 'ranked';
  throw new ArticleCursorError('sort must be ranked, newest, or oldest');
}
