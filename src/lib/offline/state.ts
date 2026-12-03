import type { OfflineArticle, OfflineMutationType } from './types';

export type OfflineVisibilityFilter = 'visible' | 'hidden' | 'rejected';

export function matchesOfflineVisibility(
  article: Pick<
    OfflineArticle,
    'hidden' | 'thumbs_down' | 'feed_enabled' | 'cleared_at' | 'saved'
  >,
  filter: OfflineVisibilityFilter = 'visible',
): boolean {
  if (article.cleared_at != null && article.saved !== true) return false;
  if (filter === 'hidden') return article.hidden === true;
  if (filter === 'rejected') return article.thumbs_down === true;
  if (article.feed_enabled === false || article.feed_enabled === 0)
    return false;
  return article.hidden !== true && article.thumbs_down !== true;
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
      const wasRejected = Boolean(article.thumbs_down || article.rejected);
      const hasNonRejectedHide =
        article.hide_reason !== undefined &&
        article.hide_reason !== null &&
        article.hide_reason !== 'rejected';
      const clearRejectedHide = wasRejected && !hasNonRejectedHide;
      return {
        ...article,
        thumbs_up: true,
        thumbs_down: false,
        ...(wasRejected && article.boosted !== undefined
          ? { boosted: false }
          : {}),
        ...(article.rejected !== undefined ? { rejected: false } : {}),
        hidden: clearRejectedHide ? false : article.hidden,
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
        thumbs_down: false,
        ...(article.boosted !== undefined ? { boosted: true } : {}),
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
