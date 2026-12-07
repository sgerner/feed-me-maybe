import { invalidate } from '$app/navigation';
import {
  clearSessionExpired,
  markSessionExpired,
  redirectToLoginOnUnauthorized,
} from '#lib/client/auth.ts';
import { fetchWithCsrf } from '#lib/client/csrf.ts';
import {
  extractMutationWatermarkMetadata,
  getStoredStateAnchorHeader,
  hasMutationWatermarkPayload,
  peekStoredStateAnchorHeader,
  recordMutationWatermarkAndRefreshIfRolledBack,
} from '#lib/client/watermark-sync.ts';
import { addToast } from '#lib/stores/toast.svelte.ts';
import * as offline from '#lib/offline/index.ts';
import {
  applyMutationToCachedArticle,
  cacheArticles,
  clearSupersededOfflineMutations,
  enqueueOfflineMutation,
  type OfflineArticle,
  type OfflineMutationType,
} from '#lib/offline/index.ts';
import {
  beginOnlineSave,
  clearSettledOnlineSave,
  recordSettledOnlineSave,
} from '#lib/offline/online-saves.ts';

export type TriageAction =
  | 'read'
  | 'unread'
  | 'save'
  | 'unsave'
  | 'hide'
  | 'unhide'
  | 'restore'
  | 'thumbs_up'
  | 'unthumbs_up'
  | 'thumbs_down'
  | 'boost';

export type ArticleStatePayload = {
  read: boolean;
  saved: boolean;
  hidden: boolean;
  thumbsUp: boolean;
  boosted?: boolean;
  thumbsDown: boolean;
};

export type ReaderHideReason =
  'preference_model' | 'manual_hide' | 'rejected' | 'hide_on_open' | 'cleared';

export type ReaderReactionState = {
  liked: boolean;
  disliked: boolean;
  saved: boolean;
  hidden: boolean;
  explicitlyHidden: boolean;
  hideReason: ReaderHideReason | null;
  read: boolean;
};

export function deriveInitialReaderHideReason(article: {
  hidden?: boolean | number | null;
  explicitly_hidden?: boolean | number | null;
  hide_on_open?: boolean | number | null;
  thumbs_down?: boolean | number | null;
  rejected?: boolean | number | null;
  hide_reason?: ReaderHideReason | null;
}): ReaderHideReason | null {
  if (article.thumbs_down || article.rejected) return 'rejected';
  if (article.explicitly_hidden) return 'manual_hide';
  if (!article.hidden) return null;
  if (article.hide_reason) return article.hide_reason;
  if (article.hide_on_open) return 'hide_on_open';
  return 'manual_hide';
}

export function isOpenHiddenReaderState(state: {
  hidden: boolean;
  explicitlyHidden: boolean;
  disliked: boolean;
  hideReason: ReaderHideReason | null;
}): boolean {
  return (
    state.hidden &&
    !state.explicitlyHidden &&
    !state.disliked &&
    state.hideReason === 'hide_on_open'
  );
}

export function canRestoreReaderArticle(state: {
  hidden: boolean;
  explicitlyHidden: boolean;
  disliked: boolean;
  hideReason: ReaderHideReason | null;
}): boolean {
  return (
    (state.hidden && !isOpenHiddenReaderState(state)) ||
    state.explicitlyHidden ||
    state.disliked
  );
}

export function resolveReaderInteraction(
  prev: ReaderReactionState,
  requested: 'thumbs_up' | 'thumbs_down' | 'save' | 'hide',
): {
  action: TriageAction;
  optimistic: ReaderReactionState;
  queueDismissal: 'dismiss' | 'restore' | 'unchanged';
} {
  const openHidden = isOpenHiddenReaderState(prev);
  const restoring = requested === 'hide' && canRestoreReaderArticle(prev);
  const restoringRejection = restoring && prev.disliked;
  const shouldHide =
    (!restoring && requested === 'hide') || requested === 'thumbs_down';
  const shouldBoost =
    requested === 'thumbs_up' &&
    !prev.liked &&
    !openHidden &&
    (prev.hidden || prev.disliked);

  const next: ReaderReactionState = { ...prev };
  if (requested === 'thumbs_up') {
    next.liked = !prev.liked;
    if (next.liked) {
      next.disliked = false;
      if (shouldBoost) {
        next.hidden = false;
        next.explicitlyHidden = false;
        next.hideReason = null;
      }
    }
  } else if (requested === 'thumbs_down') {
    next.disliked = true;
    next.liked = false;
    next.hidden = true;
    next.hideReason = 'rejected';
  } else if (requested === 'save') {
    next.saved = !prev.saved;
  } else if (restoring) {
    next.hidden = false;
    next.explicitlyHidden = false;
    next.hideReason = null;
    if (restoringRejection) next.disliked = false;
  } else if (shouldHide) {
    next.hidden = true;
    if (requested === 'hide') {
      next.explicitlyHidden = true;
      next.hideReason = 'manual_hide';
    }
  }

  const action: TriageAction =
    requested === 'save' && prev.saved
      ? 'unsave'
      : requested === 'thumbs_up' && prev.liked
        ? 'unthumbs_up'
        : shouldBoost
          ? 'boost'
          : requested === 'hide' && restoring
            ? restoringRejection
              ? 'restore'
              : 'unhide'
            : requested;

  const queueDismissal: 'dismiss' | 'restore' | 'unchanged' = shouldHide
    ? 'dismiss'
    : restoring || shouldBoost
      ? 'restore'
      : 'unchanged';

  return { action, optimistic: next, queueDismissal };
}

export function resolveReaderToggleRead(prev: ReaderReactionState): {
  action: 'read' | 'unread';
  optimistic: ReaderReactionState;
} {
  const action = prev.read ? 'unread' : 'read';
  const clearOpenHide = action === 'unread' && isOpenHiddenReaderState(prev);
  return {
    action,
    optimistic: {
      ...prev,
      read: !prev.read,
      ...(clearOpenHide ? { hidden: false, hideReason: null } : {}),
    },
  };
}

export type TriageArticleFlags = {
  read?: boolean | number | null;
  read_at?: number | null;
  saved?: boolean | number | null;
  hidden?: boolean | number | null;
  hide_on_open?: boolean | number | null;
  hide_reason?: ReaderHideReason | null;
  thumbs_up?: boolean | number | null;
  boosted?: boolean | number | null;
  thumbs_down?: boolean | number | null;
  rejected?: boolean | number | null;
};

export function isPureOpenHiddenCard(
  article: Pick<
    TriageArticleFlags,
    'hidden' | 'thumbs_down' | 'rejected' | 'hide_on_open' | 'hide_reason'
  >,
): boolean {
  return Boolean(
    article.hidden &&
    !article.thumbs_down &&
    !article.rejected &&
    (article.hide_on_open || article.hide_reason === 'hide_on_open'),
  );
}

export type CardTriageContext = {
  savedOnly?: boolean;
  historyOnly?: boolean;
  feedbackMode?: 'standard' | 'boost';
  allowOpenHiddenHide?: boolean;
};

export type CardTriageActions = {
  canHide: boolean;
  canRestore: boolean;
  canDislike: boolean;
  canBoost: boolean;
  canLike: boolean;
  canSave: boolean;
};

export type SearchStateFilters = {
  unread?: boolean;
  read?: boolean;
  saved?: boolean;
  hidden?: boolean;
  rejected?: boolean;
};

export function getCardTriageActions(
  article: Pick<
    TriageArticleFlags,
    'hidden' | 'thumbs_down' | 'rejected' | 'hide_on_open' | 'hide_reason'
  >,
  context: CardTriageContext = {},
): CardTriageActions {
  const isBoostReview = context.feedbackMode === 'boost';
  if (isBoostReview) {
    return {
      canHide: false,
      canRestore: false,
      canDislike: false,
      canBoost: true,
      canLike: false,
      canSave: true,
    };
  }

  const isBookmarkOnly = Boolean(context.savedOnly);
  if (isBookmarkOnly) {
    return {
      canHide: false,
      canRestore: false,
      canDislike: false,
      canBoost: false,
      canLike: true,
      canSave: true,
    };
  }

  const isRejected = Boolean(article.thumbs_down || article.rejected);
  const pureOpenHidden =
    Boolean(context.historyOnly || context.allowOpenHiddenHide) &&
    isPureOpenHiddenCard(article);
  const isHiddenOrRejected =
    (Boolean(article.hidden) && !pureOpenHidden) || isRejected;
  return {
    canHide: !isHiddenOrRejected,
    canRestore: isHiddenOrRejected,
    canDislike: !isRejected,
    canBoost: false,
    canLike: true,
    canSave: true,
  };
}

export function applyTriageActionToArticle<T extends TriageArticleFlags>(
  article: T,
  action: TriageAction,
): T {
  const hasRejectedField = 'rejected' in article;
  const hasBoostedField = 'boosted' in article;
  const hasHideOnOpenField = 'hide_on_open' in article;
  const hasHideReasonField = 'hide_reason' in article;
  const hasReadAtField = 'read_at' in article;
  const pureOpenHidden = isPureOpenHiddenCard(article);

  switch (action) {
    case 'read':
      return {
        ...article,
        read: true,
        ...(hasReadAtField ? { read_at: article.read_at ?? Date.now() } : {}),
      };
    case 'unread':
      return {
        ...article,
        read: false,
        ...(hasReadAtField ? { read_at: null } : {}),
        ...(pureOpenHidden
          ? {
              hidden: false,
              ...(hasHideOnOpenField ? { hide_on_open: false } : {}),
              ...(hasHideReasonField ? { hide_reason: null } : {}),
            }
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
        ...(hasHideOnOpenField ? { hide_on_open: false } : {}),
        ...(hasHideReasonField ? { hide_reason: 'manual_hide' } : {}),
      };
    case 'unhide':
      return {
        ...article,
        hidden: false,
        ...(hasHideOnOpenField ? { hide_on_open: false } : {}),
        ...(hasHideReasonField ? { hide_reason: null } : {}),
      };
    case 'restore':
      return {
        ...article,
        hidden: false,
        thumbs_down: false,
        ...(hasRejectedField ? { rejected: false } : {}),
        ...(hasHideOnOpenField ? { hide_on_open: false } : {}),
        ...(hasHideReasonField ? { hide_reason: null } : {}),
      };
    case 'thumbs_up':
      return {
        ...article,
        thumbs_up: true,
        ...(hasBoostedField && (article.thumbs_down || article.rejected)
          ? { boosted: false }
          : {}),
        thumbs_down: false,
        hidden:
          article.thumbs_down || article.rejected ? false : article.hidden,
        ...(hasRejectedField ? { rejected: false } : {}),
        ...(article.thumbs_down || article.rejected
          ? {
              ...(hasHideOnOpenField ? { hide_on_open: false } : {}),
              ...(hasHideReasonField ? { hide_reason: null } : {}),
            }
          : {}),
      };
    case 'unthumbs_up':
      return {
        ...article,
        thumbs_up: false,
        ...(hasBoostedField ? { boosted: false } : {}),
      };
    case 'thumbs_down':
      return {
        ...article,
        thumbs_up: false,
        ...(hasBoostedField ? { boosted: false } : {}),
        thumbs_down: true,
        hidden: true,
        ...(hasRejectedField ? { rejected: true } : {}),
        ...(hasHideOnOpenField ? { hide_on_open: false } : {}),
        ...(hasHideReasonField ? { hide_reason: 'rejected' } : {}),
      };
    case 'boost':
      return {
        ...article,
        thumbs_up: true,
        ...(hasBoostedField ? { boosted: true } : {}),
        thumbs_down: false,
        hidden: false,
        ...(hasRejectedField ? { rejected: false } : {}),
        ...(hasHideOnOpenField ? { hide_on_open: false } : {}),
        ...(hasHideReasonField ? { hide_reason: null } : {}),
      };
  }
}

export function parseSearchStateFilters(rawQuery: string): SearchStateFilters {
  const filters: SearchStateFilters = {};
  const tokens = rawQuery.trim().match(/(?:[^\s"]+|"[^"]*")+/g) || [];
  for (const token of tokens) {
    const match = token.match(/^is\s*:(.*)$/i);
    if (!match) continue;
    const rawValue = match[1].trim();
    const unquoted =
      rawValue.length >= 2 && rawValue.startsWith('"') && rawValue.endsWith('"')
        ? rawValue.slice(1, -1).replace(/""/g, '"')
        : rawValue;
    const states = unquoted
      .toLowerCase()
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean);
    for (const state of states) {
      if (state === 'unread') filters.unread = true;
      else if (state === 'read') filters.read = true;
      else if (state === 'saved') filters.saved = true;
      else if (state === 'hidden') filters.hidden = true;
      else if (state === 'rejected') filters.rejected = true;
    }
  }
  return filters;
}

export function matchesSearchStateFilters(
  article: Pick<
    TriageArticleFlags,
    | 'read'
    | 'saved'
    | 'hidden'
    | 'thumbs_down'
    | 'rejected'
    | 'hide_on_open'
    | 'hide_reason'
  >,
  filters: SearchStateFilters,
): boolean {
  const isRead = Boolean(article.read);
  const isSaved = Boolean(article.saved);
  const isHidden = Boolean(article.hidden);
  const isRejected = Boolean(article.rejected || article.thumbs_down);
  const pureOpenHidden = isPureOpenHiddenCard(article);

  if (filters.unread && isRead) return false;
  if (filters.read && !isRead) return false;
  if (filters.saved && !isSaved) return false;
  if (
    !filters.hidden &&
    !filters.rejected &&
    !filters.saved &&
    isHidden &&
    !pureOpenHidden
  ) {
    return false;
  }
  if (filters.hidden && !isHidden) return false;
  if (filters.rejected && !isRejected) return false;

  return true;
}

const ACTION_LABELS: Record<TriageAction, string> = {
  read: 'Marked as read',
  unread: 'Marked as unread',
  save: 'Saved',
  unsave: 'Removed from Saved',
  hide: 'Hidden',
  unhide: 'Restored',
  restore: 'Restored',
  thumbs_up: 'Liked',
  unthumbs_up: 'Like removed',
  thumbs_down: 'Disliked and hidden',
  boost: 'Boosted and restored',
};

export function toStateAction(action: TriageAction): string {
  return action === 'thumbs_down' ? 'reject' : action;
}

export function toOfflineMutationType(
  action: TriageAction,
): OfflineMutationType {
  return action;
}

export function triageActionLabel(action: TriageAction): string {
  return ACTION_LABELS[action];
}

export const OFFLINE_SYNC_RECONCILED_EVENT =
  'feed-me-maybe:offline-sync-reconciled';

export function invalidateReaderCounts(): void {
  void invalidate('app:reader-counts');
}

export function dispatchOfflineSyncReconciled(scope: string): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(
    new CustomEvent<{ scope: string }>(OFFLINE_SYNC_RECONCILED_EVENT, {
      detail: { scope },
    }),
  );
}

export async function executeArticleTriage(options: {
  articleId: string;
  action: TriageAction;
  scope: string;
  visibleArticleIds?: string[];
  cacheSnapshot?: OfflineArticle;
  previousSnapshot?: OfflineArticle;
  onUndo?: () => void | Promise<void>;
  silent?: boolean;
}): Promise<{
  mode: 'offline' | 'online';
  operationId?: string;
  changed?: boolean;
  after?: ArticleStatePayload;
}> {
  const {
    articleId,
    action,
    scope,
    visibleArticleIds,
    cacheSnapshot,
    previousSnapshot,
    onUndo,
    silent = false,
  } = options;
  const offlineType = toOfflineMutationType(action);
  const sendVisibility =
    visibleArticleIds?.length &&
    (action === 'thumbs_down' || action === 'thumbs_up' || action === 'boost');

  const snapshotPersistedViaCacheArticles =
    Boolean(cacheSnapshot) && (action === 'save' || action === 'thumbs_up');
  const offlineFallbackSnapshot =
    action === 'boost'
      ? previousSnapshot
      : action === 'unthumbs_up'
        ? (previousSnapshot ?? cacheSnapshot)
        : cacheSnapshot && !snapshotPersistedViaCacheArticles
          ? cacheSnapshot
          : undefined;

  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    if (cacheSnapshot && snapshotPersistedViaCacheArticles) {
      await cacheArticles(scope, [cacheSnapshot]).catch(() => undefined);
    }
    await enqueueOfflineMutation(scope, {
      articleId,
      type: offlineType,
      ...(offlineFallbackSnapshot
        ? { articleSnapshot: offlineFallbackSnapshot }
        : {}),
      ...(sendVisibility ? { visibleArticleIds } : {}),
    });
    if (!silent) {
      addToast('Action queued — will sync when you’re online', 'info');
    }
    return { mode: 'offline' };
  }

  if (action === 'unsave') {
    clearSettledOnlineSave(scope, articleId);
  }
  const finishOnlineSave =
    action === 'save' ? beginOnlineSave(scope, articleId) : null;
  if (action === 'save') {
    if (cacheSnapshot) {
      void cacheArticles(scope, [{ ...cacheSnapshot, saved: true }]).catch(
        () => undefined,
      );
    } else {
      void applyMutationToCachedArticle(scope, articleId, 'save').catch(
        () => undefined,
      );
    }
  }

  let res: Response;
  try {
    const anchorHeaders = peekStoredStateAnchorHeader(scope);
    res = await fetchWithCsrf('/api/article-state', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...anchorHeaders,
      },
      body: JSON.stringify({
        articleId,
        action: toStateAction(action),
        ...(visibleArticleIds?.length ? { visibleArticleIds } : {}),
      }),
    });
  } catch (error) {
    const isNetworkFailure =
      error instanceof TypeError ||
      (typeof DOMException !== 'undefined' &&
        error instanceof DOMException &&
        error.name === 'TimeoutError');
    if (isNetworkFailure) {
      if (finishOnlineSave) {
        finishOnlineSave({ committed: false });
      }
      if (cacheSnapshot && snapshotPersistedViaCacheArticles) {
        await cacheArticles(scope, [cacheSnapshot]).catch(() => undefined);
      }
      await enqueueOfflineMutation(scope, {
        articleId,
        type: offlineType,
        ...(offlineFallbackSnapshot
          ? { articleSnapshot: offlineFallbackSnapshot }
          : {}),
        ...(sendVisibility ? { visibleArticleIds } : {}),
      });
      if (!silent) {
        addToast('Action queued — will sync when you’re online', 'info');
      }
      return { mode: 'offline' };
    }
    if (finishOnlineSave) {
      finishOnlineSave({ committed: false });
      void applyMutationToCachedArticle(scope, articleId, 'unsave').catch(
        () => undefined,
      );
    }
    throw error;
  }

  if (res.status === 401) {
    markSessionExpired();
    if (finishOnlineSave) {
      finishOnlineSave({ committed: false });
    }
    if (cacheSnapshot && snapshotPersistedViaCacheArticles) {
      await cacheArticles(scope, [cacheSnapshot]).catch(() => undefined);
    }
    await enqueueOfflineMutation(scope, {
      articleId,
      type: offlineType,
      blockedStatus: 401,
      ...(offlineFallbackSnapshot
        ? { articleSnapshot: offlineFallbackSnapshot }
        : {}),
      ...(sendVisibility ? { visibleArticleIds } : {}),
    });
    if (
      typeof window !== 'undefined' &&
      typeof window.dispatchEvent === 'function'
    ) {
      window.dispatchEvent(
        new CustomEvent('feed-me-maybe:outbox-changed', {
          detail: { scope },
        }),
      );
    }
    addToast('Session expired — action saved. Sign in to sync.', 'warning');
    return { mode: 'offline' };
  }

  if (!res.ok) {
    if (finishOnlineSave) {
      finishOnlineSave({ committed: false });
      void applyMutationToCachedArticle(scope, articleId, 'unsave').catch(
        () => undefined,
      );
    }
    const errPayload = (await res.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;
    if (hasMutationWatermarkPayload(errPayload)) {
      await recordMutationWatermarkAndRefreshIfRolledBack(
        scope,
        typeof errPayload?.previousServerStateAt === 'number'
          ? errPayload.previousServerStateAt
          : undefined,
        typeof errPayload?.serverStateAt === 'number'
          ? errPayload.serverStateAt
          : undefined,
        extractMutationWatermarkMetadata(errPayload),
      );
    }
    if (res.status === 404 && action === 'unsave') {
      await clearSupersededOfflineMutations(
        scope,
        articleId,
        offlineType,
      ).catch(() => []);
      await applyMutationToCachedArticle(scope, articleId, offlineType).catch(
        () => undefined,
      );
      invalidateReaderCounts();
      addToast(triageActionLabel(action), 'success');
      return {
        mode: 'online',
        changed: true,
      };
    }
    throw new Error('Request failed');
  }

  let result: {
    operationId: string;
    previousServerRevision?: number;
    serverRevision?: number;
    previousServerStateAt?: number;
    serverStateAt?: number;
    stateLineageId?: string | null;
    previousStateHistoryAnchor?: string | null;
    stateHistoryAnchor?: string | null;
    stateAnchorPresent?: boolean;
    warning?: string;
    changes: Array<{
      changed: boolean;
      createdAt?: number;
      after?: ArticleStatePayload;
    }>;
  };
  try {
    result = (await res.json()) as typeof result;
  } catch (error) {
    if (finishOnlineSave) {
      finishOnlineSave({ committed: false });
    }
    throw error;
  }

  const changes = Array.isArray(result?.changes) ? result.changes : [];
  clearSessionExpired();
  const change = changes[0];
  const after = change?.after;
  const changed = changes.some((item) => item.changed);
  const effectiveWatermark =
    typeof result.serverStateAt === 'number' &&
    Number.isFinite(result.serverStateAt)
      ? Math.floor(result.serverStateAt)
      : typeof change?.createdAt === 'number' &&
          Number.isFinite(change.createdAt)
        ? Math.floor(change.createdAt)
        : undefined;

  await clearSupersededOfflineMutations(scope, articleId, offlineType).catch(
    () => [],
  );
  if (
    cacheSnapshot &&
    (action === 'save' ||
      action === 'thumbs_up' ||
      action === 'boost' ||
      action === 'restore' ||
      action === 'unhide')
  ) {
    const enrichedSnapshot = {
      ...cacheSnapshot,
      ...(action === 'save' ? { saved: after?.saved ?? true } : {}),
      ...(action === 'save' && typeof change?.createdAt === 'number'
        ? { saved_at: change.createdAt }
        : {}),
      ...(action === 'save' && effectiveWatermark !== undefined
        ? { syncedServerStateAt: effectiveWatermark }
        : {}),
    } as OfflineArticle;
    const writePromise = cacheArticles(scope, [enrichedSnapshot]).catch(
      () => undefined,
    );
    if (action === 'save') {
      await writePromise;
    } else {
      void writePromise;
    }
  } else {
    const updatePromise = applyMutationToCachedArticle(
      scope,
      articleId,
      offlineType,
    ).catch(() => undefined);
    if (action === 'save') {
      await updatePromise;
    } else {
      void updatePromise;
    }
  }
  if (
    hasMutationWatermarkPayload(result as unknown as Record<string, unknown>)
  ) {
    await recordMutationWatermarkAndRefreshIfRolledBack(
      scope,
      result.previousServerStateAt,
      effectiveWatermark,
      extractMutationWatermarkMetadata(
        result as unknown as Record<string, unknown>,
      ),
    );
  } else if (effectiveWatermark !== undefined) {
    const advanceWatermark = (offline as Record<string, unknown>)[
      'advanceServerStateWatermark'
    ];
    if (typeof advanceWatermark === 'function') {
      await (advanceWatermark as typeof offline.advanceServerStateWatermark)(
        scope,
        effectiveWatermark,
      ).catch(() => undefined);
    }
  }

  finishOnlineSave?.({
    committed: after ? after.saved : true,
    serverRevision: result.serverRevision,
  });

  invalidateReaderCounts();

  const label = triageActionLabel(action);
  if (silent) {
    // Caller owns user feedback.
  } else if (changed && onUndo) {
    addToast(label, 'success', 3000, {
      label: 'Undo',
      run: async () => {
        try {
          const anchorHeaders = await getStoredStateAnchorHeader(scope);
          const undoRes = await fetchWithCsrf('/api/article-state/undo', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...anchorHeaders,
            },
            body: JSON.stringify({ operationId: result.operationId }),
          });
          if (undoRes.status === 401) {
            await redirectToLoginOnUnauthorized();
            return;
          }
          if (!undoRes.ok) {
            const errPayload = (await undoRes
              .json()
              .catch(() => null)) as Record<string, unknown> | null;
            if (hasMutationWatermarkPayload(errPayload)) {
              await recordMutationWatermarkAndRefreshIfRolledBack(
                scope,
                typeof errPayload?.previousServerStateAt === 'number'
                  ? errPayload.previousServerStateAt
                  : undefined,
                typeof errPayload?.serverStateAt === 'number'
                  ? errPayload.serverStateAt
                  : undefined,
                extractMutationWatermarkMetadata(errPayload),
              );
            }
            throw new Error('Undo failed');
          }
          const outcome = (await undoRes.json()) as {
            restoredArticleIds: string[];
            conflicts?: string[];
            previousServerStateAt?: number;
            serverStateAt?: number;
            previousServerRevision?: number;
            serverRevision?: number;
            stateLineageId?: string | null;
            previousStateHistoryAnchor?: string | null;
            stateHistoryAnchor?: string | null;
            stateAnchorPresent?: boolean;
          };
          if (
            hasMutationWatermarkPayload(
              outcome as unknown as Record<string, unknown>,
            )
          ) {
            await recordMutationWatermarkAndRefreshIfRolledBack(
              scope,
              outcome.previousServerStateAt,
              outcome.serverStateAt,
              extractMutationWatermarkMetadata(
                outcome as unknown as Record<string, unknown>,
              ),
            );
          }
          if (
            outcome.conflicts?.length ||
            !outcome.restoredArticleIds.includes(articleId)
          ) {
            addToast('Article changed since this action', 'warning');
            return;
          }
          if (action === 'save') {
            clearSettledOnlineSave(scope, articleId);
            await applyMutationToCachedArticle(
              scope,
              articleId,
              'unsave',
            ).catch(() => undefined);
          } else if (action === 'unsave') {
            recordSettledOnlineSave(scope, articleId, outcome.serverRevision);
            if (cacheSnapshot) {
              await cacheArticles(scope, [
                { ...cacheSnapshot, saved: true },
              ]).catch(() => undefined);
            } else {
              await applyMutationToCachedArticle(
                scope,
                articleId,
                'save',
              ).catch(() => undefined);
            }
          } else {
            const inverseMutation: OfflineMutationType | null =
              action === 'read'
                ? 'unread'
                : action === 'unread'
                  ? 'read'
                  : action === 'hide' || action === 'thumbs_down'
                    ? 'restore'
                    : action === 'restore' || action === 'unhide'
                      ? 'hide'
                      : action === 'thumbs_up' || action === 'boost'
                        ? 'unthumbs_up'
                        : action === 'unthumbs_up'
                          ? 'thumbs_up'
                          : null;
            if (inverseMutation) {
              void applyMutationToCachedArticle(
                scope,
                articleId,
                inverseMutation,
              ).catch(() => undefined);
            }
          }
          await onUndo();
          invalidateReaderCounts();
          addToast('Action undone', 'success');
        } catch {
          addToast('Could not undo this action', 'error');
        }
      },
    });
  } else {
    addToast(label, 'success');
  }

  if (
    (action === 'save' || action === 'thumbs_up' || action === 'boost') &&
    typeof result.warning === 'string' &&
    result.warning.trim()
  ) {
    addToast(result.warning.trim(), 'warning');
  }

  return {
    mode: 'online',
    operationId: result.operationId,
    changed,
    after,
  };
}

export async function shareArticleLink(
  article: { title: string; url: string },
  copiedMessage = 'Article link copied',
): Promise<void> {
  try {
    if (navigator.share) {
      await navigator.share({ title: article.title, url: article.url });
    } else {
      await navigator.clipboard.writeText(article.url);
      addToast(copiedMessage, 'success');
    }
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') return;
    addToast('Could not share this article', 'error');
  }
}

export async function sendArticleToExternalService(article: {
  id: string;
  title?: string;
}): Promise<{ ok: boolean; queued: number }> {
  try {
    const res = await fetchWithCsrf(
      `/api/articles/${encodeURIComponent(article.id)}/save`,
      { method: 'POST' },
    );
    if (res.status === 401) {
      await redirectToLoginOnUnauthorized();
      return { ok: false, queued: 0 };
    }
    const payload = (await res.json().catch(() => ({}))) as {
      success?: boolean;
      queued?: number;
      delivered?: number;
      retrying?: number;
      failed?: number;
      status?: number;
      warning?: string;
      error?: string;
    };

    if (!res.ok) {
      addToast(payload.error || 'Could not send to external service', 'error');
      return { ok: false, queued: 0 };
    }

    const queued = typeof payload.queued === 'number' ? payload.queued : 0;
    const failed = typeof payload.failed === 'number' ? payload.failed : 0;
    const retrying =
      typeof payload.retrying === 'number' ? payload.retrying : 0;
    const delivered =
      typeof payload.delivered === 'number'
        ? payload.delivered
        : failed === 0 && retrying === 0
          ? queued
          : 0;
    const statusSuffix =
      typeof payload.status === 'number' ? ` (HTTP ${payload.status})` : '';

    if (queued === 0 && delivered === 0 && retrying === 0 && failed === 0) {
      addToast(
        'No active external save webhooks configured — add one in Settings → Webhooks',
        'info',
      );
      return { ok: true, queued: 0 };
    }

    if (failed > 0 && delivered === 0 && retrying === 0) {
      addToast(
        payload.error ||
          payload.warning ||
          `External save failed${statusSuffix}`,
        'error',
      );
      return { ok: false, queued };
    }

    if (retrying > 0 && failed === 0) {
      addToast(
        payload.warning || `External save queued for retry${statusSuffix}`,
        'warning',
      );
      return { ok: true, queued };
    }

    if (failed > 0 || payload.warning) {
      addToast(
        payload.warning ||
          payload.error ||
          `External save partially failed${statusSuffix}`,
        'warning',
      );
      return { ok: delivered > 0 || retrying > 0, queued };
    }

    addToast(
      delivered === 1
        ? 'Sent to external service'
        : `Sent to ${delivered} external services`,
      'success',
    );
    return { ok: true, queued };
  } catch {
    addToast('Could not send to external service', 'error');
    return { ok: false, queued: 0 };
  }
}
