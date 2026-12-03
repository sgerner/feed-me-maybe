import type { OfflineArticle, OfflineMutationType } from './types';

export type OfflineVisibilityFilter = 'visible' | 'hidden' | 'rejected';

export function matchesOfflineVisibility(
  article: Pick<
    OfflineArticle,
    | 'hidden'
    | 'thumbs_down'
    | 'rejected'
    | 'feed_enabled'
    | 'cleared_at'
    | 'saved'
  >,
  filter: OfflineVisibilityFilter = 'visible',
): boolean {
  const isRejected = article.thumbs_down === true || article.rejected === true;
  if (article.cleared_at != null && article.saved !== true) return false;
  if (filter === 'hidden') return article.hidden === true;
  if (filter === 'rejected') return isRejected;
  if (article.feed_enabled === false || article.feed_enabled === 0)
    return false;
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
      return { ...article, read: true };
    case 'unread': {
      const clearOpenHide =
        Boolean(article.hidden) &&
        !article.thumbs_down &&
        !article.rejected &&
        article.cleared_at == null &&
        article.hide_reason === 'hide_on_open';
      return {
        ...article,
        read: false,
        ...(clearOpenHide ? { hidden: false, hide_reason: null } : {}),
      };
    }
    case 'save':
      return { ...article, saved: true };
    case 'unsave':
      return { ...article, saved: false };
    case 'hide':
      return { ...article, hidden: true, hide_reason: 'manual_hide' };
    case 'unhide':
      return {
        ...article,
        hidden: false,
        thumbs_down: false,
        ...(article.rejected !== undefined ? { rejected: false } : {}),
        ...(article.hide_reason !== undefined ? { hide_reason: null } : {}),
      };
    case 'thumbs_up': {
      const clearRejectedHide = Boolean(
        article.thumbs_down || article.rejected,
      );
      const nextHidden = clearRejectedHide ? false : article.hidden;
      return {
        ...article,
        thumbs_up: true,
        ...(article.boosted !== undefined
          ? {
              boosted: Boolean(
                article.boosted &&
                !article.hidden &&
                !article.thumbs_down &&
                !article.rejected,
              ),
            }
          : {}),
        thumbs_down: false,
        ...(article.rejected !== undefined ? { rejected: false } : {}),
        hidden: nextHidden,
        ...(clearRejectedHide && article.hide_reason !== undefined
          ? { hide_reason: null }
          : {}),
      };
    }
    case 'unthumbs_up':
      return {
        ...article,
        thumbs_up: false,
        ...(article.boosted !== undefined ? { boosted: false } : {}),
      };
    case 'boost':
      return {
        ...article,
        thumbs_up: true,
        boosted: true,
        thumbs_down: false,
        ...(article.rejected !== undefined ? { rejected: false } : {}),
        hidden: false,
        ...(article.hide_reason !== undefined ? { hide_reason: null } : {}),
      };
    case 'thumbs_down':
      return {
        ...article,
        thumbs_down: true,
        thumbs_up: false,
        ...(article.boosted !== undefined ? { boosted: false } : {}),
        ...(article.rejected !== undefined ? { rejected: true } : {}),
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
