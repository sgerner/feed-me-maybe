import type {
  OfflineArticle,
  OfflineHideReason,
  OfflineMutationType,
  OfflineStateOptions,
} from './types';

export type OfflineVisibilityFilter = 'visible' | 'hidden' | 'rejected';

export type OfflineVisibilityOptions = {
  filter?: OfflineVisibilityFilter;
  category?: string | null;
};

export function isValidOfflineHideReason(
  value: unknown,
): value is OfflineHideReason {
  return (
    value === 'preference_model' ||
    value === 'manual_hide' ||
    value === 'rejected' ||
    value === 'hide_on_open'
  );
}

export function resolveOfflineHideReason(
  article: Pick<
    OfflineArticle,
    'hide_reason' | 'thumbs_down' | 'rejected' | 'hidden'
  >,
): OfflineHideReason | null {
  if (!article.hidden && !article.thumbs_down && !article.rejected) {
    return null;
  }
  if (article.thumbs_down || article.rejected) {
    return 'rejected';
  }
  if (isValidOfflineHideReason(article.hide_reason)) {
    return article.hide_reason;
  }
  return 'manual_hide';
}

export function matchesOfflineVisibility(
  article: Pick<
    OfflineArticle,
    | 'hidden'
    | 'rejected'
    | 'thumbs_down'
    | 'feed_enabled'
    | 'feed_category'
    | 'cleared_at'
    | 'saved'
  >,
  filterOrOptions:
    OfflineVisibilityFilter | OfflineVisibilityOptions = 'visible',
): boolean {
  const filter =
    typeof filterOrOptions === 'string'
      ? filterOrOptions
      : (filterOrOptions.filter ?? 'visible');
  const category =
    typeof filterOrOptions === 'string'
      ? ''
      : (filterOrOptions.category?.trim().toLowerCase() ?? '');

  if (article.cleared_at != null && article.saved !== true) return false;
  if (
    category &&
    article.feed_category !== undefined &&
    (article.feed_category?.trim().toLowerCase() ?? '') !== category
  ) {
    return false;
  }
  if (filter === 'hidden') return article.hidden === true;
  if (filter === 'rejected') {
    return article.thumbs_down === true || article.rejected === true;
  }
  if (article.feed_enabled === false || article.feed_enabled === 0)
    return false;
  return (
    article.hidden !== true &&
    article.thumbs_down !== true &&
    article.rejected !== true
  );
}

export function mutationDedupeKey(
  articleId: string,
  type: OfflineMutationType,
): string {
  const group =
    type === 'open'
      ? 'open'
      : type === 'read' || type === 'unread'
        ? 'read'
        : type === 'save' || type === 'unsave'
          ? 'save'
          : type === 'hide' ||
              type === 'unhide' ||
              type === 'restore' ||
              type === 'thumbs_down'
            ? 'hide'
            : 'thumbs_up';
  return `${articleId}:${group}`;
}

export function supersedesMutationType(
  incoming: OfflineMutationType,
  prior: OfflineMutationType,
): boolean {
  if (mutationDedupeKey('', incoming) === mutationDedupeKey('', prior)) {
    return true;
  }
  if (incoming === 'open') {
    return prior === 'read' || prior === 'unread';
  }
  if (incoming === 'boost') {
    return (
      prior === 'hide' ||
      prior === 'unhide' ||
      prior === 'restore' ||
      prior === 'thumbs_down'
    );
  }
  if (incoming === 'thumbs_down') {
    return (
      prior === 'thumbs_up' || prior === 'unthumbs_up' || prior === 'boost'
    );
  }
  if (incoming === 'thumbs_up') {
    return prior === 'thumbs_down';
  }
  return false;
}

export function applyMutationToArticle(
  article: OfflineArticle,
  type: OfflineMutationType,
  options?: OfflineStateOptions,
): OfflineArticle {
  switch (type) {
    case 'open':
      return {
        ...article,
        read: true,
        ...(options?.hideOnOpen && !article.saved && !article.hidden
          ? {
              hidden: true,
              hide_reason:
                article.thumbs_down || article.rejected
                  ? 'rejected'
                  : 'hide_on_open',
            }
          : {}),
      };
    case 'read':
      return { ...article, read: true };
    case 'unread':
      return { ...article, read: false };
    case 'save':
      return { ...article, saved: true };
    case 'unsave':
      return { ...article, saved: false };
    case 'hide':
      return {
        ...article,
        hidden: true,
        hide_reason:
          article.thumbs_down || article.rejected ? 'rejected' : 'manual_hide',
      };
    case 'unhide':
      return {
        ...article,
        hidden: false,
        thumbs_down: false,
        ...(article.rejected !== undefined ? { rejected: false } : {}),
        ...(article.hide_reason !== undefined ? { hide_reason: null } : {}),
      };
    case 'thumbs_up':
      return {
        ...article,
        thumbs_up: true,
        thumbs_down: false,
        ...(article.rejected !== undefined ? { rejected: false } : {}),
        ...(article.hide_reason === 'rejected'
          ? { hide_reason: article.hidden ? 'manual_hide' : null }
          : {}),
      };
    case 'unthumbs_up':
      return { ...article, thumbs_up: false };
    case 'boost':
      return {
        ...article,
        thumbs_up: true,
        thumbs_down: false,
        ...(article.rejected !== undefined ? { rejected: false } : {}),
        hidden: false,
        ...(article.hide_reason !== undefined ? { hide_reason: null } : {}),
      };
    case 'thumbs_down':
      return {
        ...article,
        thumbs_down: true,
        rejected: true,
        thumbs_up: false,
        hidden: true,
        hide_reason: 'rejected',
      };
    case 'restore':
      return {
        ...article,
        thumbs_down: false,
        ...(article.rejected !== undefined ? { rejected: false } : {}),
        hidden: false,
        ...(article.hide_reason !== undefined ? { hide_reason: null } : {}),
      };
  }
}
