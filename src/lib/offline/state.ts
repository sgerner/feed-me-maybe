import { normalizeCategoryKey } from '#lib/category.ts';
import type {
  OfflineArticle,
  OfflineHideReason,
  OfflineMutationType,
} from './types';

export type OfflineVisibilityFilter =
  'visible' | 'history' | 'searchable' | 'hidden' | 'rejected';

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

export function resolveOfflineHideReason(article: {
  hide_reason?: OfflineHideReason | string | null;
  hide_on_open?: boolean | number | null;
  thumbs_down?: boolean | number | null;
  rejected?: boolean | number | null;
  hidden?: boolean | number | null;
}): OfflineHideReason | null {
  if (!article.hidden && !article.thumbs_down && !article.rejected) {
    return null;
  }
  if (article.thumbs_down || article.rejected) {
    return 'rejected';
  }
  if (isValidOfflineHideReason(article.hide_reason)) {
    return article.hide_reason;
  }
  if (article.hide_on_open) {
    return 'hide_on_open';
  }
  return 'manual_hide';
}

export function matchesOfflineVisibility(
  article: {
    hidden?: boolean | number | null;
    rejected?: boolean | number | null;
    thumbs_down?: boolean | number | null;
    feed_enabled?: boolean | number | null;
    feed_category?: string | null;
    cleared_at?: number | null;
    saved?: boolean | number | null;
    read?: boolean | number | null;
    hide_on_open?: boolean | number | null;
    hide_reason?: OfflineHideReason | string | null;
  },
  filterOrOptions:
    OfflineVisibilityFilter | OfflineVisibilityOptions = 'visible',
): boolean {
  const filter =
    typeof filterOrOptions === 'string'
      ? filterOrOptions
      : (filterOrOptions.filter ?? 'visible');
  const categoryKey =
    typeof filterOrOptions === 'string'
      ? ''
      : normalizeCategoryKey(filterOrOptions.category);
  const isHidden = Boolean(article.hidden);
  const isRejected = Boolean(article.thumbs_down || article.rejected);
  const isRead = Boolean(article.read);
  if (article.cleared_at != null && !article.saved) return false;
  if (
    categoryKey &&
    article.feed_category !== undefined &&
    normalizeCategoryKey(article.feed_category) !== categoryKey
  ) {
    return false;
  }
  if (filter === 'hidden') return isHidden;
  if (filter === 'rejected') return isRejected;
  const isPureHideOnOpen =
    (Boolean(article.hide_on_open) || article.hide_reason === 'hide_on_open') &&
    article.hide_reason !== 'manual_hide' &&
    article.hide_reason !== 'preference_model' &&
    article.hide_reason !== 'rejected';
  if (filter === 'history') {
    return isRead && !isRejected && (!isHidden || isPureHideOnOpen);
  }
  if (article.feed_enabled === false || article.feed_enabled === 0)
    return false;
  if (filter === 'searchable') {
    return !isRejected && (!isHidden || (isRead && isPureHideOnOpen));
  }
  return !isHidden && !isRejected;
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

export function supersedesMutationType(
  incoming: OfflineMutationType,
  existing: OfflineMutationType,
): boolean {
  if (mutationDedupeKey('x', incoming) === mutationDedupeKey('x', existing)) {
    return true;
  }
  // Cross-group interactions where one action explicitly resets the other's flag:
  // boost/thumbs_up clears thumbs_down/rejected (and boost clears hidden);
  // thumbs_down clears thumbs_up.
  if (incoming === 'boost') {
    return (
      existing === 'hide' ||
      existing === 'unhide' ||
      existing === 'restore' ||
      existing === 'thumbs_down'
    );
  }
  if (incoming === 'thumbs_up') {
    return existing === 'thumbs_down';
  }
  if (incoming === 'thumbs_down') {
    return (
      existing === 'thumbs_up' ||
      existing === 'unthumbs_up' ||
      existing === 'boost'
    );
  }
  return false;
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
    case 'unread': {
      const wasPureHideOnOpen =
        (article.hide_on_open === true ||
          article.hide_reason === 'hide_on_open') &&
        !article.thumbs_down &&
        !article.rejected;
      return {
        ...article,
        read: false,
        read_at: null,
        history_cached: false,
        ...(wasPureHideOnOpen
          ? {
              hidden: false,
              hide_on_open: false,
              ...(article.hide_reason !== undefined
                ? { hide_reason: null }
                : {}),
            }
          : {}),
      };
    }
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
        rejected: false,
        hide_on_open: false,
        ...(article.hide_reason !== undefined ? { hide_reason: null } : {}),
      };
    case 'thumbs_up':
      return {
        ...article,
        thumbs_up: true,
        thumbs_down: false,
        rejected: false,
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
        rejected: false,
        hidden: false,
        hide_on_open: false,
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
        rejected: false,
        hidden: false,
        hide_on_open: false,
        ...(article.hide_reason !== undefined ? { hide_reason: null } : {}),
      };
  }
}
