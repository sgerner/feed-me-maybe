export type ArticleSort = 'ranked' | 'newest' | 'oldest';

export const ARTICLE_SORT_OPTIONS: ReadonlyArray<{
  value: ArticleSort;
  label: string;
}> = [
  { value: 'ranked', label: 'Ranked' },
  { value: 'newest', label: 'Newest' },
  { value: 'oldest', label: 'Oldest' },
];

export function parseArticleSort(
  value: string | null | undefined,
): ArticleSort {
  if (value === 'newest' || value === 'latest') return 'newest';
  if (value === 'oldest') return 'oldest';
  return 'ranked';
}
