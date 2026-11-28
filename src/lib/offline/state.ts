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

export type OfflineMutationGroup = 'read' | 'save' | 'hide' | 'thumbs_up';

export function offlineMutationGroup(
  type: OfflineMutationType,
): OfflineMutationGroup {
  if (type === 'read' || type === 'unread') return 'read';
  if (type === 'save' || type === 'unsave') return 'save';
  if (
    type === 'hide' ||
    type === 'unhide' ||
    type === 'restore' ||
    type === 'thumbs_down'
  ) {
    return 'hide';
  }
  return 'thumbs_up';
}

export function mutationDedupeKey(
  articleId: string,
  type: OfflineMutationType,
): string {
  return `${articleId}:${offlineMutationGroup(type)}`;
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
      return { ...article, hidden: true };
    case 'unhide':
      return { ...article, hidden: false, thumbs_down: false };
    case 'thumbs_up':
      return { ...article, thumbs_up: true, thumbs_down: false };
    case 'unthumbs_up':
      return { ...article, thumbs_up: false };
    case 'boost':
      return {
        ...article,
        thumbs_up: true,
        thumbs_down: false,
        hidden: false,
      };
    case 'thumbs_down':
      return {
        ...article,
        thumbs_down: true,
        thumbs_up: false,
        hidden: true,
      };
    case 'restore':
      return { ...article, thumbs_down: false, hidden: false };
  }
}
