import type {
  OfflineArticle,
  OfflineHideReason,
  OfflineMutationType,
} from './types';

export type OfflineVisibilityFilter =
  'visible' | 'history' | 'searchable' | 'hidden' | 'rejected';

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
    | 'cleared_at'
    | 'saved'
    | 'read'
    | 'hide_on_open'
    | 'hide_reason'
  >,
  filter: OfflineVisibilityFilter = 'visible',
): boolean {
  if (article.cleared_at != null && article.saved !== true) return false;
  if (filter === 'hidden') return article.hidden === true;
  const isRejected = article.rejected === true || article.thumbs_down === true;
  const isPureHideOnOpen =
    article.hide_on_open === true || article.hide_reason === 'hide_on_open';
  if (filter === 'rejected') {
    return isRejected;
  }
  if (filter === 'history') {
    return (
      article.read === true &&
      !isRejected &&
      (article.hidden !== true || isPureHideOnOpen)
    );
  }
  if (article.feed_enabled === false || article.feed_enabled === 0)
    return false;
  if (filter === 'searchable') {
    return (
      !isRejected &&
      (article.hidden !== true || (article.read === true && isPureHideOnOpen))
    );
  }
  return article.hidden !== true && !isRejected;
}

export function mutationDedupeKey(
  articleId: string,
  type: OfflineMutationType,
): string {
  const group =
    type === 'read' || type === 'unread'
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

export function applyMutationToArticle(
  article: OfflineArticle,
  type: OfflineMutationType,
): OfflineArticle {
  switch (type) {
    case 'read':
      return {
        ...article,
        read: true,
        read_at: article.read_at ?? Date.now(),
        history_cached: true,
      };
    case 'unread':
      return {
        ...article,
        read: false,
        read_at: null,
        history_cached: false,
        ...((article.hide_on_open || article.hide_reason === 'hide_on_open') &&
        !article.thumbs_down &&
        !article.rejected
          ? {
              hidden: false,
              hide_on_open: false,
              ...(article.hide_reason !== undefined
                ? { hide_reason: null }
                : {}),
            }
          : {}),
      };
    case 'save':
      return { ...article, saved: true };
    case 'unsave':
      return { ...article, saved: false };
    case 'hide':
      return {
        ...article,
        hidden: true,
        hide_on_open: false,
        history_cached: false,
        hide_reason:
          article.thumbs_down || article.rejected ? 'rejected' : 'manual_hide',
      };
    case 'unhide':
      return {
        ...article,
        hidden: false,
        thumbs_down: false,
        ...(article.rejected !== undefined ? { rejected: false } : {}),
        ...(article.hide_on_open !== undefined ? { hide_on_open: false } : {}),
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
        ...(article.hide_on_open !== undefined ? { hide_on_open: false } : {}),
        ...(article.hide_reason !== undefined ? { hide_reason: null } : {}),
      };
    case 'thumbs_down':
      return {
        ...article,
        thumbs_down: true,
        rejected: true,
        thumbs_up: false,
        hidden: true,
        hide_on_open: false,
        history_cached: false,
        hide_reason: 'rejected',
      };
    case 'restore':
      return {
        ...article,
        thumbs_down: false,
        ...(article.rejected !== undefined ? { rejected: false } : {}),
        hidden: false,
        ...(article.hide_on_open !== undefined ? { hide_on_open: false } : {}),
        ...(article.hide_reason !== undefined ? { hide_reason: null } : {}),
      };
  }
}
