export type ArticleSort = 'ranked' | 'newest' | 'oldest';

export const ARTICLE_SORT_OPTIONS: ReadonlyArray<{
  value: ArticleSort;
  label: string;
}> = [
  { value: 'ranked', label: 'Ranked' },
  { value: 'newest', label: 'Newest' },
  { value: 'oldest', label: 'Oldest' },
];

export class ArticleCursorError extends Error {
  constructor(message = 'Invalid article cursor') {
    super(message);
    this.name = 'ArticleCursorError';
  }
}

export type ArticleCursorScope = 'live' | 'saved' | 'history';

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
): ArticleSort {
  if (value === 'newest' || value === 'latest') return 'newest';
  if (value === 'oldest') return 'oldest';
  return 'ranked';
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
