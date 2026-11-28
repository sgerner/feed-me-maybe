import type { OfflineArticle, OfflineMutationType } from './types';

export type OfflineVisibilityFilter = 'visible' | 'hidden' | 'rejected';

export function matchesOfflineVisibility(
  article: Pick<
    OfflineArticle,
    | 'hidden'
    | 'rejected'
    | 'thumbs_down'
    | 'feed_enabled'
    | 'cleared_at'
    | 'saved'
  >,
  filter: OfflineVisibilityFilter = 'visible',
): boolean {
  if (article.cleared_at != null && article.saved !== true) return false;
  if (filter === 'hidden') return article.hidden === true;
  if (filter === 'rejected') {
    return article.rejected === true || article.thumbs_down === true;
  }
  if (article.feed_enabled === false || article.feed_enabled === 0)
    return false;
  return (
    article.hidden !== true &&
    article.rejected !== true &&
    article.thumbs_down !== true
  );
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
          article.rejected || article.thumbs_down ? 'rejected' : 'manual_hide',
      };
    case 'unhide':
      return {
        ...article,
        hidden: false,
        rejected: false,
        thumbs_down: false,
        hide_reason: null,
      };
    case 'thumbs_up':
      return {
        ...article,
        thumbs_up: true,
        rejected: false,
        thumbs_down: false,
        ...(article.hidden
          ? {
              hide_reason:
                article.hide_reason === 'rejected'
                  ? 'manual_hide'
                  : (article.hide_reason ?? 'manual_hide'),
            }
          : { hide_reason: null }),
      };
    case 'unthumbs_up':
      return { ...article, thumbs_up: false };
    case 'boost':
      return {
        ...article,
        thumbs_up: true,
        rejected: false,
        thumbs_down: false,
        hidden: false,
        hide_reason: null,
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
        rejected: false,
        hidden: false,
        hide_reason: null,
      };
  }
}
