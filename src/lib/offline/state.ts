import type {
  OfflineArticle,
  OfflineGlobalSettings,
  OfflineHideReason,
  OfflineMutationType,
} from './types';

export type OfflineVisibilityFilter = 'visible' | 'hidden' | 'rejected';

export const DEFAULT_OFFLINE_GLOBAL_SETTINGS: OfflineGlobalSettings = {
  articleOpenMode: 'app',
  hideOnOpen: true,
};

export function parseStoredHideOnOpen(
  value: string | number | boolean | null | undefined,
): boolean {
  if (value === undefined || value === null) {
    return DEFAULT_OFFLINE_GLOBAL_SETTINGS.hideOnOpen;
  }
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  return value === 'true' || value === '1';
}

export function buildOfflineDataEnvelope(
  url: URL,
  options: {
    userId?: string;
    articleOpenMode?: string;
    hideOnOpen?: boolean;
  } = {},
): {
  type: 'data';
  nodes: [Record<string, unknown> | null, Record<string, unknown>];
} | null {
  const routePath = url.pathname.replace(/\/__data\.json$/, '') || '/';
  if (routePath !== '/' && routePath !== '/inbox' && routePath !== '/saved') {
    return null;
  }
  const category = url.searchParams.get('category')?.trim() || '';
  const rawSort = url.searchParams.get('sort');
  const sort =
    rawSort === 'newest' || rawSort === 'oldest' ? rawSort : 'ranked';
  const invalidated = url.searchParams.get('x-sveltekit-invalidated') || '';
  const userId = options.userId || 'admin';
  const articleOpenMode =
    options.articleOpenMode || DEFAULT_OFFLINE_GLOBAL_SETTINGS.articleOpenMode;
  const hideOnOpen =
    options.hideOnOpen ?? DEFAULT_OFFLINE_GLOBAL_SETTINGS.hideOnOpen;

  const layoutNode = invalidated.startsWith('1')
    ? {
        type: 'data',
        data: [
          {
            feeds: 1,
            pinnedSearches: 1,
            sessionId: 2,
            userId: 3,
            globalSettings: 4,
          },
          [],
          'offline',
          userId,
          { articleOpenMode: 5, hideOnOpen: 6 },
          articleOpenMode,
          Boolean(hideOnOpen),
        ],
        uses: { dependencies: ['app:reader-counts'] },
      }
    : null;
  const pageNode = {
    type: 'data',
    data: [
      {
        category: 1,
        sort: 2,
        articles: 3,
        page: 4,
        totalPages: 4,
        totalArticles: 5,
        initialHasMore: 6,
        snapshotAt: 5,
      },
      category,
      sort,
      [],
      1,
      0,
      false,
    ],
    uses: { url: 1 },
  };
  return {
    type: 'data',
    nodes: [layoutNode, pageNode],
  };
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
  >,
  filter: OfflineVisibilityFilter = 'visible',
): boolean {
  if (article.cleared_at != null && article.saved !== true) return false;
  if (filter === 'hidden') return article.hidden === true;
  if (filter === 'rejected') {
    return article.thumbs_down === true || article.rejected === true;
  }
  if (article.feed_enabled === false || article.feed_enabled === 0)
    return false;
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
    type === 'open'
      ? 'open'
      : type === 'read' || type === 'unread'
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
  if (mutationDedupeKey('a', incoming) === mutationDedupeKey('a', prior)) {
    return true;
  }
  if (incoming === 'open') {
    return prior === 'read' || prior === 'unread';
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
  options: { hideOnOpen?: boolean } = {},
): OfflineArticle {
  switch (type) {
    case 'open': {
      const hideOnOpen =
        options.hideOnOpen ?? DEFAULT_OFFLINE_GLOBAL_SETTINGS.hideOnOpen;
      const willAutoHide = Boolean(hideOnOpen && !article.saved);
      return {
        ...article,
        read: true,
        ...(willAutoHide
          ? {
              hidden: true,
              hide_reason:
                article.thumbs_down || article.rejected
                  ? 'rejected'
                  : article.hidden &&
                      isValidOfflineHideReason(article.hide_reason)
                    ? article.hide_reason
                    : 'hide_on_open',
            }
          : {}),
      };
    }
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
