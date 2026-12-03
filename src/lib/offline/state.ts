import type { OfflineArticle, OfflineMutationType } from './types';

export type OfflineVisibilityFilter =
  | 'visible'
  | 'history'
  | 'searchable'
  | 'hidden'
  | 'rejected';

export function matchesOfflineVisibility(
  article: Pick<
    OfflineArticle,
    | 'hidden'
    | 'thumbs_down'
    | 'rejected'
    | 'feed_enabled'
    | 'cleared_at'
    | 'saved'
    | 'read'
    | 'hide_on_open'
  >,
  filter: OfflineVisibilityFilter = 'visible',
): boolean {
  if (article.cleared_at != null && article.saved !== true) return false;
  if (filter === 'hidden') return article.hidden === true;
  if (filter === 'rejected') {
    return article.rejected === true || article.thumbs_down === true;
  }
  if (filter === 'history') {
    return (
      article.read === true &&
      article.thumbs_down !== true &&
      article.rejected !== true &&
      (article.hidden !== true || article.hide_on_open === true)
    );
  }
  if (article.feed_enabled === false || article.feed_enabled === 0)
    return false;
  if (filter === 'searchable') {
    return (
      article.thumbs_down !== true &&
      article.rejected !== true &&
      (article.hidden !== true ||
        (article.read === true && article.hide_on_open === true))
    );
  }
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
        ...(article.hide_on_open && !article.thumbs_down && !article.rejected
          ? { hidden: false, hide_on_open: false }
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
      };
    case 'unhide':
      return {
        ...article,
        hidden: false,
        thumbs_down: false,
        rejected: false,
        hide_on_open: false,
      };
    case 'thumbs_up':
      return {
        ...article,
        thumbs_up: true,
        thumbs_down: false,
        rejected: false,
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
      };
    case 'restore':
      return {
        ...article,
        thumbs_down: false,
        rejected: false,
        hidden: false,
        hide_on_open: false,
      };
  }
}
