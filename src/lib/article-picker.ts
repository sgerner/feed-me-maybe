import { normalizeArticleTagKey } from '#lib/article-tags.ts';

export type ArticlePickerScope = 'saved' | 'unread';

export interface ArticlePickerQueryOptions {
  scope?: ArticlePickerScope;
  maxMinutes?: number;
  excludeId?: string;
  tag?: string;
  unread?: boolean;
  inProgress?: boolean;
}

export function buildRandomArticleApiUrl(
  options: ArticlePickerQueryOptions = {},
): string {
  const params = new URLSearchParams();
  const scope: ArticlePickerScope =
    options.scope === 'unread' ? 'unread' : 'saved';
  params.set('scope', scope);

  if (
    typeof options.maxMinutes === 'number' &&
    Number.isInteger(options.maxMinutes) &&
    options.maxMinutes > 0
  ) {
    params.set('maxMinutes', String(options.maxMinutes));
  }

  const excludeId = options.excludeId?.trim();
  if (excludeId) {
    params.set('excludeId', excludeId);
  }

  const tagKey = normalizeArticleTagKey(options.tag ?? '');
  if (tagKey) {
    params.set('tag', tagKey);
  }

  if (options.unread) {
    params.set('unread', '1');
  }

  if (options.inProgress) {
    params.set('inProgress', '1');
  }

  return `/api/articles/random?${params.toString()}`;
}

export function formatEmptyPickMessage(
  options: ArticlePickerQueryOptions = {},
): string {
  const scopeLabel = options.scope === 'unread' ? 'unread' : 'saved';
  const hasFilters = Boolean(
    options.tag?.trim() || options.unread || options.inProgress,
  );
  if (
    typeof options.maxMinutes === 'number' &&
    Number.isInteger(options.maxMinutes) &&
    options.maxMinutes > 0
  ) {
    return hasFilters
      ? `No ${scopeLabel} articles of ${options.maxMinutes} min or less match the active filters.`
      : `No ${scopeLabel} articles of ${options.maxMinutes} min or less found.`;
  }
  return hasFilters
    ? `No ${scopeLabel} articles match the active filters.`
    : `No matching ${scopeLabel} articles found.`;
}
