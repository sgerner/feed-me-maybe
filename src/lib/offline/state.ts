import type { OfflineArticle, OfflineMutationType } from './types';

export type OfflineVisibilityFilter = 'visible' | 'hidden' | 'rejected';

export type OfflineFallbackDataCandidate =
  | {
      offlineFallback?: unknown;
      sessionId?: unknown;
      snapshotAt?: unknown;
    }
  | Record<string, unknown>;

export function hasSyntheticOfflineFallback(
  ...sources: Array<OfflineFallbackDataCandidate | null | undefined>
): boolean {
  for (const source of sources) {
    if (!source || typeof source !== 'object') continue;
    if (source.offlineFallback === true) return true;
    if (source.sessionId === 'offline') return true;
    if (source.snapshotAt === 0) return true;
  }
  return false;
}

export function shouldIgnoreStaleOfflineFallback(options: {
  isFallback: boolean;
  viewChanged?: boolean;
  hasLiveSnapshot?: boolean;
  recoveredCount?: number;
}): boolean {
  if (!options.isFallback || options.viewChanged) return false;
  return Boolean(options.hasLiveSnapshot) || (options.recoveredCount ?? 0) > 0;
}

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

export function supersedesMutationType(
  incoming: OfflineMutationType,
  prior: OfflineMutationType,
): boolean {
  if (mutationDedupeKey('', incoming) === mutationDedupeKey('', prior)) {
    return true;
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
