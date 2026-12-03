import { normalizeCategoryKey } from '#lib/category.ts';
import type {
  OfflineArticle,
  OfflineHideReason,
  OfflineMutationType,
} from './types';

export type OfflineVisibilityFilter = 'visible' | 'hidden' | 'rejected';

export type OfflineVisibilityOptions = {
  filter?: OfflineVisibilityFilter;
  category?: string | null;
};

export interface OfflineFallbackDataCandidate {
  offlineFallback?: unknown;
  sessionId?: unknown;
  snapshotAt?: unknown;
  [key: string]: unknown;
}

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

export function shouldIgnoreStaleOfflineFallback(
  isFallback: boolean,
  hasLiveSnapshot: boolean,
): boolean {
  return (
    Boolean(isFallback) &&
    Boolean(hasLiveSnapshot) &&
    (typeof navigator === 'undefined' || navigator.onLine !== false)
  );
}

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
  if (article.feed_enabled === false || article.feed_enabled === 0)
    return false;
  return !isHidden && !isRejected;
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

export function supersedesMutationType(
  incoming: OfflineMutationType,
  prior: OfflineMutationType,
): boolean {
  if (offlineMutationGroup(incoming) === offlineMutationGroup(prior)) {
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
