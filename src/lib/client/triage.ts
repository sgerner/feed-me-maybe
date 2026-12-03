import { invalidate } from '$app/navigation';
import {
  redirectToLoginOnUnauthorized,
  UnauthorizedError,
} from '#lib/client/auth.ts';
import { fetchWithCsrf } from '#lib/client/csrf.ts';
import { addToast } from '#lib/stores/toast.svelte.ts';
import {
  applyMutationToCachedArticle,
  cacheArticles,
  enqueueOfflineMutation,
  type OfflineArticle,
  type OfflineMutationType,
} from '#lib/offline/index.ts';

import {
  applyMutationToArticle,
  canRecordArticleOpen,
  isHiddenOrRejectedOfflineArticle,
  isRejectedOfflineArticle,
  type ArticleVisibilityFlags,
} from '#lib/offline/state.ts';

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
  rejected?: boolean;
};

export type TriageableArticleFlags = ArticleVisibilityFlags;

export type TriageArticleFlags = {
  read?: boolean | number | null;
  saved?: boolean | number | null;
  hidden?: boolean | number | null;
  thumbs_up?: boolean | number | null;
  boosted?: boolean | number | null;
  thumbs_down?: boolean | number | null;
  rejected?: boolean | number | null;
};

export type CardTriageContext = {
  savedOnly?: boolean;
  feedbackMode?: 'standard' | 'boost';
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

export const isRejectedArticleState = isRejectedOfflineArticle;
export const isHiddenOrRejectedArticleState = isHiddenOrRejectedOfflineArticle;
export const canRecordArticleOpenState = canRecordArticleOpen;

export function deriveInitialReaderHideReason(article: {
  hidden?: boolean | number | null;
  explicitly_hidden?: boolean | number | null;
  thumbs_down?: boolean | number | null;
  rejected?: boolean | number | null;
  hide_reason?: ReaderHideReason | null;
}): ReaderHideReason | null {
  if (article.thumbs_down || article.rejected) return 'rejected';
  if (article.explicitly_hidden) return 'manual_hide';
  if (!article.hidden) return null;
  return article.hide_reason ?? 'manual_hide';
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

export function getCardTriageActions(
  article: Pick<TriageArticleFlags, 'hidden' | 'thumbs_down' | 'rejected'>,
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
  const isHiddenOrRejected = Boolean(article.hidden) || isRejected;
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
  switch (action) {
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
    case 'restore':
      return {
        ...article,
        hidden: false,
        thumbs_down: false,
        ...(hasRejectedField ? { rejected: false } : {}),
      };
    case 'thumbs_up':
      return {
        ...article,
        thumbs_up: true,
        thumbs_down: false,
        hidden:
          article.thumbs_down || article.rejected ? false : article.hidden,
        ...(hasRejectedField ? { rejected: false } : {}),
      };
    case 'unthumbs_up':
      return {
        ...article,
        thumbs_up: false,
        ...('boosted' in article ? { boosted: false } : {}),
      };
    case 'thumbs_down':
      return {
        ...article,
        thumbs_up: false,
        ...('boosted' in article ? { boosted: false } : {}),
        thumbs_down: true,
        hidden: true,
        ...(hasRejectedField ? { rejected: true } : {}),
      };
    case 'boost':
      return {
        ...article,
        thumbs_up: true,
        ...('boosted' in article ? { boosted: true } : {}),
        thumbs_down: false,
        hidden: false,
        ...(hasRejectedField ? { rejected: false } : {}),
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
    'read' | 'saved' | 'hidden' | 'thumbs_down' | 'rejected'
  >,
  filters: SearchStateFilters,
): boolean {
  const isRead = Boolean(article.read);
  const isSaved = Boolean(article.saved);
  const isHidden = Boolean(article.hidden);
  const isRejected = Boolean(article.rejected || article.thumbs_down);

  if (filters.unread && isRead) return false;
  if (filters.read && !isRead) return false;
  if (filters.saved && !isSaved) return false;
  if (!filters.hidden && !filters.rejected && !filters.saved && isHidden) {
    return false;
  }
  if (filters.hidden && !isHidden) return false;
  if (filters.rejected && !isRejected) return false;

  return true;
}

export function resolveCardPrimaryHideAction(
  article: Pick<
    TriageableArticleFlags,
    'hidden' | 'rejected' | 'thumbs_down' | 'hide_reason'
  >,
): 'hide' | 'restore' {
  return isHiddenOrRejectedArticleState(article) ? 'restore' : 'hide';
}

export function applyOptimisticTriageToArticle<
  T extends TriageableArticleFlags,
>(article: T, action: TriageAction): T {
  return applyMutationToArticle(article, toOfflineMutationType(action));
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

export function invalidateReaderCounts(): void {
  void invalidate('app:reader-counts');
}

export async function executeArticleTriage(options: {
  articleId: string;
  action: TriageAction;
  scope: string;
  visibleArticleIds?: string[];
  cacheSnapshot?: OfflineArticle;
  onUndo?: () => void | Promise<void>;
}): Promise<{
  mode: 'offline' | 'online';
  operationId?: string;
  changed?: boolean;
  after?: ArticleStatePayload;
}> {
  const { articleId, action, scope, visibleArticleIds, cacheSnapshot, onUndo } =
    options;
  const offlineType = toOfflineMutationType(action);

  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    await enqueueOfflineMutation(scope, {
      articleId,
      type: offlineType,
      ...(visibleArticleIds?.length ? { visibleArticleIds } : {}),
    });
    addToast('Action queued — will sync when you’re online', 'info');
    return { mode: 'offline' };
  }

  const res = await fetchWithCsrf('/api/article-state', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      articleId,
      action: toStateAction(action),
      ...(visibleArticleIds?.length ? { visibleArticleIds } : {}),
    }),
  });
  if (res.status === 401) {
    await redirectToLoginOnUnauthorized();
    throw new UnauthorizedError();
  }
  if (!res.ok) {
    throw new Error('Request failed');
  }

  const result = (await res.json()) as {
    operationId: string;
    changes: Array<{
      changed: boolean;
      after?: ArticleStatePayload;
    }>;
  };
  const change = result.changes[0];
  const after = change?.after;
  const changed = result.changes.some((item) => item.changed);

  if (
    cacheSnapshot &&
    (action === 'save' ||
      action === 'thumbs_up' ||
      action === 'boost' ||
      action === 'restore')
  ) {
    void cacheArticles(scope, [cacheSnapshot]).catch(() => undefined);
  } else {
    void applyMutationToCachedArticle(scope, articleId, offlineType).catch(
      () => undefined,
    );
  }

  invalidateReaderCounts();

  const label = triageActionLabel(action);
  if (changed && onUndo) {
    addToast(label, 'success', 3000, {
      label: 'Undo',
      run: async () => {
        try {
          const undoRes = await fetchWithCsrf('/api/article-state/undo', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              operationId: result.operationId,
              ...(visibleArticleIds?.length ? { visibleArticleIds } : {}),
            }),
          });
          if (undoRes.status === 401) {
            await redirectToLoginOnUnauthorized();
            return;
          }
          if (!undoRes.ok) throw new Error('Undo failed');
          const outcome = (await undoRes.json()) as {
            restoredArticleIds: string[];
            conflicts?: string[];
          };
          if (
            outcome.conflicts?.length ||
            !outcome.restoredArticleIds.includes(articleId)
          ) {
            addToast('Article changed since this action', 'warning');
            return;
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
