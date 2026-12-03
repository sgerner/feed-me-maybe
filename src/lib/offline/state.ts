import type { OfflineArticle, OfflineMutationType } from './types';

export type OfflineVisibilityFilter = 'visible' | 'hidden' | 'rejected';

export type ArticleVisibilityFlags = {
  read?: boolean | number | null;
  saved?: boolean | number | null;
  hidden?: boolean | number | null;
  explicitly_hidden?: boolean | number | null;
  cleared_at?: number | null;
  thumbs_up?: boolean | number | null;
  boosted?: boolean | number | null;
  thumbs_down?: boolean | number | null;
  rejected?: boolean | number | null;
  hide_reason?: OfflineArticle['hide_reason'];
};

export function isRejectedOfflineArticle(
  article: Pick<
    ArticleVisibilityFlags,
    'rejected' | 'thumbs_down' | 'hide_reason'
  >,
): boolean {
  return Boolean(
    article.rejected ||
    article.thumbs_down ||
    article.hide_reason === 'rejected',
  );
}

export function isHiddenOrRejectedOfflineArticle(
  article: Pick<
    ArticleVisibilityFlags,
    'hidden' | 'rejected' | 'thumbs_down' | 'hide_reason'
  >,
): boolean {
  return Boolean(article.hidden || isRejectedOfflineArticle(article));
}

export function canRecordArticleOpen(
  article: Pick<
    ArticleVisibilityFlags,
    'hidden' | 'rejected' | 'thumbs_down' | 'hide_reason'
  >,
): boolean {
  return !isHiddenOrRejectedOfflineArticle(article);
}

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
  if (article.cleared_at != null && article.saved !== true) return false;
  const rejected = article.rejected === true || article.thumbs_down === true;
  if (filter === 'hidden') return article.hidden === true;
  if (filter === 'rejected') return rejected;
  if (article.feed_enabled === false || article.feed_enabled === 0)
    return false;
  return article.hidden !== true && !rejected;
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

export function applyMutationToArticle<T extends ArticleVisibilityFlags>(
  article: T,
  type: OfflineMutationType,
): T {
  const wasRejected = isRejectedOfflineArticle(article);
  switch (type) {
    case 'read':
      return { ...article, read: true };
    case 'unread':
      if (
        Boolean(article.hidden) &&
        !wasRejected &&
        article.cleared_at == null &&
        article.hide_reason === 'hide_on_open'
      ) {
        return {
          ...article,
          read: false,
          hidden: false,
          hide_reason: null,
        };
      }
      return { ...article, read: false };
    case 'save':
      return { ...article, saved: true };
    case 'unsave':
      return { ...article, saved: false };
    case 'hide':
      if (wasRejected) {
        return {
          ...article,
          hidden: true,
          rejected: true,
          thumbs_down: true,
          hide_reason: 'rejected',
        };
      }
      return {
        ...article,
        hidden: true,
        explicitly_hidden: true,
        hide_reason: 'manual_hide',
      };
    case 'unhide':
      if (wasRejected) {
        return article;
      }
      return {
        ...article,
        hidden: false,
        explicitly_hidden: false,
        thumbs_down: false,
        rejected: false,
        hide_reason: null,
      };
    case 'thumbs_up': {
      const shouldUnhide =
        wasRejected || article.hide_reason === 'preference_model';
      return {
        ...article,
        thumbs_up: true,
        boosted: Boolean(article.boosted),
        thumbs_down: false,
        rejected: false,
        ...(shouldUnhide
          ? { hidden: false, explicitly_hidden: false, hide_reason: null }
          : {}),
      };
    }
    case 'unthumbs_up':
      return { ...article, thumbs_up: false, boosted: false };
    case 'boost':
      return {
        ...article,
        thumbs_up: true,
        boosted: true,
        thumbs_down: false,
        rejected: false,
        hidden: false,
        explicitly_hidden: false,
        hide_reason: null,
      };
    case 'thumbs_down':
      return {
        ...article,
        thumbs_down: true,
        rejected: true,
        thumbs_up: false,
        boosted: false,
        hidden: true,
        explicitly_hidden: false,
        hide_reason: 'rejected',
      };
    case 'restore':
      return {
        ...article,
        thumbs_down: false,
        rejected: false,
        hidden: false,
        explicitly_hidden: false,
        hide_reason: null,
      };
  }
}
