import { invalidate } from '$app/navigation';
import { formatArticleSnoozedUntil } from '#lib/article-snooze.ts';
import {
  clearSessionExpired,
  markSessionExpired,
  redirectToLoginOnUnauthorized,
} from '#lib/client/auth.ts';
import { fetchWithCsrf } from '#lib/client/csrf.ts';
import {
  createMutationIntentMetadata,
  notifyOutboxChangedEvent,
  settleSupersededOfflineMutations,
} from '#lib/client/mutation-lifecycle.ts';
import {
  extractMutationWatermarkMetadata,
  getStoredStateAnchorHeader,
  hasMutationWatermarkPayload,
  peekStoredStateAnchorHeader,
  recordMutationWatermarkAndRefreshIfRolledBack,
} from '#lib/client/watermark-sync.ts';
import { addToast } from '#lib/stores/toast.svelte.ts';
import { stripTrackingParamsFromUrl } from '#lib/utils/tracking-url.ts';
import * as offline from '#lib/offline/index.ts';
import {
  applyMutationToCachedArticle,
  cacheArticles,
  enqueueOfflineMutation,
  type OfflineArticle,
  type OfflineMutationType,
} from '#lib/offline/index.ts';

async function applyTriageCacheMutations(
  scope: string,
  entries: Array<{ articleId: string; type: OfflineMutationType }>,
): Promise<void> {
  if (entries.length === 0) return;
  if (
    entries.length > 1 &&
    'applyMutationsToCachedArticles' in offline &&
    typeof offline.applyMutationsToCachedArticles === 'function'
  ) {
    await offline.applyMutationsToCachedArticles(scope, entries);
    return;
  }
  await Promise.all(
    entries.map((entry) =>
      applyMutationToCachedArticle(scope, entry.articleId, entry.type),
    ),
  );
}
import {
  beginOnlineSave,
  clearSettledOnlineSave,
  recordSettledOnlineSave,
} from '#lib/offline/online-saves.ts';
import { isQuotaExceededError } from '#lib/offline/db.ts';
import {
  isTransientHttpStatus,
  isTransientNetworkError,
} from '#lib/offline/transient.ts';

export const OFFLINE_STORAGE_FULL_TOAST_MESSAGE =
  'Device storage is full — action was not saved. Free up browser storage and try again.';

export const SESSION_EXPIRED_RETRY_TOAST_MESSAGE =
  'Session expired — sign in and retry.';

export const ONLINE_ONLY_CONNECTION_REQUIRED_TOAST_MESSAGE =
  'This action requires a connection';

function createTriageToastError(message: string): Error {
  const error = new Error(message) as Error & { triageToastMessage?: string };
  error.triageToastMessage = message;
  return error;
}

export function resolveTriageErrorToastMessage(
  error: unknown,
  fallbackMessage: string,
): string {
  if (isQuotaExceededError(error)) {
    return OFFLINE_STORAGE_FULL_TOAST_MESSAGE;
  }
  if (
    error &&
    typeof error === 'object' &&
    'triageToastMessage' in error &&
    typeof (error as { triageToastMessage?: unknown }).triageToastMessage ===
      'string' &&
    (error as { triageToastMessage: string }).triageToastMessage.trim()
  ) {
    return (error as { triageToastMessage: string }).triageToastMessage;
  }
  return fallbackMessage;
}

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
  | 'boost'
  | 'snooze'
  | 'unsnooze';

export type ArticleStatePayload = {
  read: boolean;
  saved: boolean;
  hidden: boolean;
  snoozedUntil?: number | null;
  thumbsUp: boolean;
  boosted?: boolean;
  thumbsDown: boolean;
};

export type ReaderHideReason =
  | 'preference_model'
  | 'filter_rule'
  | 'manual_hide'
  | 'rejected'
  | 'hide_on_open'
  | 'cleared';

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
  snoozed_until?: number | null;
  hide_on_open?: boolean | number | null;
  hide_reason?: ReaderHideReason | null;
  thumbs_up?: boolean | number | null;
  boosted?: boolean | number | null;
  thumbs_down?: boolean | number | null;
  rejected?: boolean | number | null;
};

function isPureOpenHiddenCard(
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
  options: { snoozedUntil?: number | null } = {},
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
    case 'snooze':
      return {
        ...article,
        snoozed_until: options.snoozedUntil ?? null,
      };
    case 'unsnooze':
      return {
        ...article,
        snoozed_until: null,
      };
  }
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
  snooze: 'Snoozed',
  unsnooze: 'Unsnoozed',
};

export function toStateAction(action: TriageAction): string {
  return action === 'thumbs_down' ? 'reject' : action;
}

export function toOfflineMutationType(
  action: TriageAction,
): OfflineMutationType | null {
  if (action === 'snooze' || action === 'unsnooze') {
    return null;
  }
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

function resolveCompensatingTriageUndoMutations(
  action: TriageAction,
  before?: (ArticleStatePayload & { rejected?: boolean }) | null,
  previousSnapshot?: OfflineArticle,
): OfflineMutationType[] {
  const wasRejected = Boolean(
    before
      ? (before.rejected ?? before.thumbsDown)
      : (previousSnapshot?.rejected ?? previousSnapshot?.thumbs_down),
  );
  const wasHidden = Boolean(
    before ? before.hidden : (previousSnapshot?.hidden ?? wasRejected),
  );
  const wasThumbsUp = Boolean(
    before ? before.thumbsUp : previousSnapshot?.thumbs_up,
  );
  const wasBoosted = Boolean(
    before ? before.boosted : previousSnapshot?.boosted,
  );

  switch (action) {
    case 'save':
      return ['unsave'];
    case 'unsave':
      return ['save'];
    case 'read':
      return ['unread'];
    case 'unread':
      return ['read'];
    case 'hide':
      return ['unhide'];
    case 'unhide':
    case 'restore':
      return wasRejected ? ['thumbs_down'] : ['hide'];
    case 'unthumbs_up':
      return wasBoosted ? ['boost'] : ['thumbs_up'];
    case 'thumbs_up':
      if (wasRejected) return ['thumbs_down'];
      if (wasHidden) return ['unthumbs_up', 'hide'];
      return ['unthumbs_up'];
    case 'boost': {
      if (wasRejected) return ['thumbs_down'];
      const mutations: OfflineMutationType[] = [];
      if (!wasThumbsUp) mutations.push('unthumbs_up');
      if (wasHidden) mutations.push('hide');
      return mutations.length > 0 ? mutations : ['unthumbs_up'];
    }
    case 'thumbs_down':
      if (wasBoosted) return ['boost'];
      if (wasThumbsUp) {
        return wasHidden ? ['thumbs_up', 'hide'] : ['thumbs_up'];
      }
      return ['restore'];
    case 'snooze':
    case 'unsnooze':
      return [];
  }
}

export type MutationWatermarkFields = {
  previousServerRevision?: number;
  serverRevision?: number;
  previousServerStateAt?: number;
  serverStateAt?: number;
  stateLineageId?: string | null;
  previousStateHistoryAnchor?: string | null;
  stateHistoryAnchor?: string | null;
  stateAnchorPresent?: boolean;
};

export type ArticleStateChange = {
  articleId?: string;
  changed: boolean;
  createdAt?: number;
  before?: ArticleStatePayload & { rejected?: boolean };
  after?: ArticleStatePayload;
};

export type ArticleStateMutationResponse = MutationWatermarkFields & {
  operationId: string;
  warning?: string;
  changes: ArticleStateChange[];
};

export type ArticleStateUndoResponse = MutationWatermarkFields & {
  restoredArticleIds: string[];
  conflicts?: string[];
};

export type TriageTransportResult<TData> =
  | { kind: 'ok'; data: TData; effectiveWatermark?: number }
  | { kind: 'unauthorized' }
  | {
      kind: 'transient';
      reason: 'offline' | 'network' | 'http';
      status?: number;
      error?: unknown;
    }
  | {
      kind: 'http_error';
      status: number;
      payload: Record<string, unknown> | null;
      message?: string;
    };

export type TriageOutboxMutationInput = Parameters<
  typeof offline.enqueueOfflineMutation
>[1];

function resolveEffectiveWatermark(
  payload: Record<string, unknown> | null | undefined,
  fallbackWatermark?: number,
): number | undefined {
  if (
    typeof payload?.serverStateAt === 'number' &&
    Number.isFinite(payload.serverStateAt)
  ) {
    return Math.floor(payload.serverStateAt);
  }
  if (
    typeof fallbackWatermark === 'number' &&
    Number.isFinite(fallbackWatermark)
  ) {
    return Math.floor(fallbackWatermark);
  }
  return undefined;
}

function extractLatestChangeCreatedAt(
  data: ArticleStateMutationResponse,
): number | undefined {
  if (!Array.isArray(data.changes)) return undefined;
  let latest: number | undefined;
  for (const change of data.changes) {
    if (
      typeof change?.createdAt === 'number' &&
      Number.isFinite(change.createdAt)
    ) {
      const floored = Math.floor(change.createdAt);
      if (latest === undefined || floored > latest) {
        latest = floored;
      }
    }
  }
  return latest;
}

function getOfflineExport(key: string): unknown {
  try {
    return (offline as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

export async function syncMutationWatermark(
  scope: string,
  payload: Record<string, unknown> | null | undefined,
  fallbackWatermark?: number,
): Promise<number | undefined> {
  const effectiveWatermark = resolveEffectiveWatermark(
    payload,
    fallbackWatermark,
  );
  if (hasMutationWatermarkPayload(payload)) {
    await recordMutationWatermarkAndRefreshIfRolledBack(
      scope,
      typeof payload?.previousServerStateAt === 'number'
        ? payload.previousServerStateAt
        : undefined,
      effectiveWatermark,
      extractMutationWatermarkMetadata(payload),
    );
  } else if (effectiveWatermark !== undefined) {
    const advanceWatermark = getOfflineExport('advanceServerStateWatermark');
    if (typeof advanceWatermark === 'function') {
      await (advanceWatermark as typeof offline.advanceServerStateWatermark)(
        scope,
        effectiveWatermark,
      ).catch(() => undefined);
    }
  }
  return effectiveWatermark;
}

export async function enqueueTriageMutations(
  scope: string,
  mutations: ReadonlyArray<TriageOutboxMutationInput>,
): Promise<void> {
  if (mutations.length === 0) return;
  if (mutations.length === 1) {
    await enqueueOfflineMutation(scope, mutations[0]);
  } else {
    const enqueueBatch = getOfflineExport('enqueueOfflineMutations');
    if (typeof enqueueBatch === 'function') {
      await (enqueueBatch as typeof offline.enqueueOfflineMutations)(
        scope,
        mutations,
      );
    } else {
      for (const mutation of mutations) {
        await enqueueOfflineMutation(scope, mutation);
      }
    }
  }
  notifyOutboxChangedEvent(scope);
}

async function postTriageRequest<
  TData extends Record<string, unknown>,
>(options: {
  url:
    | '/api/article-state'
    | '/api/article-state/undo'
    | '/api/articles/mark-read';
  scope: string;
  body: Record<string, unknown>;
  idempotencyKey?: string;
  anchorResolution?: 'peek' | 'async';
  syncWatermark?: boolean;
  extractFallbackWatermark?: (data: TData) => number | undefined;
}): Promise<TriageTransportResult<TData>> {
  const {
    url,
    scope,
    body,
    idempotencyKey,
    anchorResolution = 'async',
    syncWatermark = true,
    extractFallbackWatermark,
  } = options;

  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return { kind: 'transient', reason: 'offline' };
  }

  let res: Response;
  try {
    const anchorHeaders =
      anchorResolution === 'peek'
        ? peekStoredStateAnchorHeader(scope)
        : await getStoredStateAnchorHeader(scope);
    res = await fetchWithCsrf(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
        ...anchorHeaders,
      },
      body: JSON.stringify(body),
    });
  } catch (error) {
    if (isTransientNetworkError(error)) {
      return { kind: 'transient', reason: 'network', error };
    }
    throw error;
  }

  if (res.status === 401) {
    return { kind: 'unauthorized' };
  }

  if (!res.ok) {
    if (isTransientHttpStatus(res.status)) {
      return { kind: 'transient', reason: 'http', status: res.status };
    }
    const errPayload = (await res.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;
    await syncMutationWatermark(scope, errPayload);
    const message =
      typeof errPayload?.error === 'string' && errPayload.error.trim()
        ? errPayload.error
        : undefined;
    return {
      kind: 'http_error',
      status: res.status,
      payload: errPayload,
      ...(message ? { message } : {}),
    };
  }

  const data = (await res.json()) as TData;
  const fallbackWatermark = extractFallbackWatermark?.(data);
  const effectiveWatermark = syncWatermark
    ? await syncMutationWatermark(scope, data, fallbackWatermark)
    : resolveEffectiveWatermark(data, fallbackWatermark);

  return {
    kind: 'ok',
    data,
    ...(effectiveWatermark !== undefined ? { effectiveWatermark } : {}),
  };
}

export async function submitArticleStateMutation(
  options: {
    scope: string;
    action: TriageAction;
    idempotencyKey: string;
    queuedAt: number;
    snoozedUntil?: number | null;
    visibleArticleIds?: string[];
    feedbackArticleIds?: string[];
    skipFeedback?: boolean;
    anchorResolution?: 'peek' | 'async';
    syncWatermark?: boolean;
  } & (
    | { articleId: string; articleIds?: never }
    | { articleIds: string[]; articleId?: never }
  ),
): Promise<TriageTransportResult<ArticleStateMutationResponse>> {
  const {
    scope,
    action,
    idempotencyKey,
    queuedAt,
    snoozedUntil,
    visibleArticleIds,
    feedbackArticleIds,
    skipFeedback,
    anchorResolution,
    syncWatermark,
  } = options;
  const targetPayload =
    'articleIds' in options && Array.isArray(options.articleIds)
      ? { articleIds: options.articleIds }
      : { articleId: options.articleId };
  return postTriageRequest<ArticleStateMutationResponse>({
    url: '/api/article-state',
    scope,
    idempotencyKey,
    anchorResolution,
    syncWatermark,
    body: {
      ...targetPayload,
      action: toStateAction(action),
      idempotencyKey,
      queuedAt,
      ...(action === 'snooze' && snoozedUntil !== undefined
        ? { snoozed_until: snoozedUntil }
        : {}),
      ...(visibleArticleIds?.length ? { visibleArticleIds } : {}),
      ...(feedbackArticleIds !== undefined ? { feedbackArticleIds } : {}),
      ...(skipFeedback === true ? { skipFeedback: true } : {}),
    },
    extractFallbackWatermark: extractLatestChangeCreatedAt,
  });
}

export async function submitArticleStateUndo(options: {
  scope: string;
  operationId: string;
}): Promise<TriageTransportResult<ArticleStateUndoResponse>> {
  return postTriageRequest<ArticleStateUndoResponse>({
    url: '/api/article-state/undo',
    scope: options.scope,
    body: { operationId: options.operationId },
  });
}

export async function executeArticleTriage(options: {
  articleId: string;
  articleIds?: string[];
  action: TriageAction;
  snoozedUntil?: number | null;
  toastMessage?: string;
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
    articleIds,
    action,
    snoozedUntil,
    toastMessage,
    scope,
    visibleArticleIds,
    cacheSnapshot,
    previousSnapshot,
    onUndo,
    silent = false,
  } = options;
  const targetArticleIds = Array.from(
    new Set([
      articleId,
      ...(Array.isArray(articleIds)
        ? articleIds.filter(
            (id): id is string => typeof id === 'string' && id.length > 0,
          )
        : []),
    ]),
  );
  const isMultiTarget = targetArticleIds.length > 1;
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
  const previousSaved =
    previousSnapshot !== undefined
      ? Boolean(previousSnapshot.saved)
      : undefined;

  const intent = createMutationIntentMetadata(articleId);

  const enqueueOfflineAction = async (
    blockedStatus?: number,
  ): Promise<void> => {
    if (!offlineType) {
      throw createTriageToastError(
        ONLINE_ONLY_CONNECTION_REQUIRED_TOAST_MESSAGE,
      );
    }
    if (cacheSnapshot && snapshotPersistedViaCacheArticles) {
      await cacheArticles(scope, [cacheSnapshot]).catch(() => undefined);
    }
    await enqueueTriageMutations(
      scope,
      targetArticleIds.map((targetId, idx) => ({
        articleId: targetId,
        type: offlineType,
        idempotencyKey:
          idx === 0
            ? intent.idempotencyKey
            : `${intent.idempotencyKey}:${targetId}`,
        queuedAt: intent.queuedAt,
        ...(blockedStatus !== undefined ? { blockedStatus } : {}),
        ...(idx === 0 && offlineFallbackSnapshot
          ? { articleSnapshot: offlineFallbackSnapshot }
          : {}),
        ...(idx === 0 && sendVisibility ? { visibleArticleIds } : {}),
        ...(idx > 0 ? { feedbackArticleIds: [] } : {}),
      })),
    );
  };

  const enqueueTransientFallback = async (): Promise<{ mode: 'offline' }> => {
    await enqueueOfflineAction();
    if (!silent) {
      addToast('Action queued — will sync when you’re online', 'info');
    }
    return { mode: 'offline' };
  };

  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return enqueueTransientFallback();
  }

  if (action === 'unsave') {
    clearSettledOnlineSave(scope, articleId);
  }
  const finishOnlineSave =
    action === 'save' ? beginOnlineSave(scope, articleId) : null;
  const rollbackOptimisticFailedSave = (): void => {
    if (!finishOnlineSave) return;
    finishOnlineSave({ committed: false });
    void applyMutationToCachedArticle(scope, articleId, 'unsave', {
      rollbackFailedSave: true,
      ...(previousSaved !== undefined ? { previousSaved } : {}),
    }).catch(() => undefined);
  };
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

  let transport: TriageTransportResult<ArticleStateMutationResponse>;
  try {
    transport = await submitArticleStateMutation({
      scope,
      ...(isMultiTarget
        ? {
            articleIds: targetArticleIds,
            feedbackArticleIds: [articleId],
          }
        : { articleId }),
      action,
      ...(action === 'snooze' && snoozedUntil !== undefined
        ? { snoozedUntil }
        : {}),
      idempotencyKey: intent.idempotencyKey,
      queuedAt: intent.queuedAt,
      anchorResolution: 'peek',
      syncWatermark: false,
      ...(visibleArticleIds?.length ? { visibleArticleIds } : {}),
    });
  } catch (error) {
    rollbackOptimisticFailedSave();
    throw error;
  }

  if (transport.kind === 'unauthorized') {
    markSessionExpired();
    finishOnlineSave?.({ committed: false });
    if (!offlineType) {
      addToast(SESSION_EXPIRED_RETRY_TOAST_MESSAGE, 'warning');
      throw createTriageToastError(SESSION_EXPIRED_RETRY_TOAST_MESSAGE);
    }
    await enqueueOfflineAction(401);
    addToast('Session expired — action saved. Sign in to sync.', 'warning');
    return { mode: 'offline' };
  }

  if (transport.kind === 'transient') {
    finishOnlineSave?.({ committed: false });
    return enqueueTransientFallback();
  }

  if (transport.kind === 'http_error') {
    rollbackOptimisticFailedSave();
    if (transport.status === 404 && action === 'unsave' && offlineType) {
      await settleSupersededOfflineMutations(scope, [
        { articleId, type: offlineType },
      ]);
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

  const result = transport.data;
  const effectiveWatermark = transport.effectiveWatermark;
  const changes = Array.isArray(result?.changes) ? result.changes : [];
  clearSessionExpired();
  const change =
    changes.find((item) => item.articleId === articleId) ?? changes[0];
  const after = change?.after;
  const changed = changes.some((item) => item.changed);

  if (offlineType) {
    void settleSupersededOfflineMutations(
      scope,
      targetArticleIds.map((targetId) => ({
        articleId: targetId,
        type: offlineType,
      })),
    ).catch(() => undefined);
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
      const writePromise = cacheArticles(scope, [enrichedSnapshot], undefined, {
        supersededBy: [{ articleId, type: offlineType }],
      }).catch(() => undefined);
      if (action === 'save') {
        await writePromise;
      } else {
        void writePromise;
      }
    } else {
      const updatePromise = applyTriageCacheMutations(
        scope,
        targetArticleIds.map((targetId) => ({
          articleId: targetId,
          type: offlineType,
        })),
      ).catch(() => undefined);
      if (action === 'save') {
        await updatePromise;
      } else {
        void updatePromise;
      }
    }
  } else if (action === 'snooze' || action === 'unsnooze') {
    const nextSnoozedUntil =
      action === 'snooze'
        ? typeof after?.snoozedUntil === 'number' &&
          Number.isFinite(after.snoozedUntil)
          ? after.snoozedUntil
          : typeof snoozedUntil === 'number' && Number.isFinite(snoozedUntil)
            ? snoozedUntil
            : null
        : null;
    if (
      'updateCachedArticleSnoozedUntil' in offline &&
      typeof offline.updateCachedArticleSnoozedUntil === 'function'
    ) {
      void offline
        .updateCachedArticleSnoozedUntil(
          scope,
          targetArticleIds,
          nextSnoozedUntil,
        )
        .catch(() => undefined);
    }
  }
  await syncMutationWatermark(scope, result, effectiveWatermark);

  finishOnlineSave?.({
    committed: after ? after.saved : true,
    serverRevision: result.serverRevision,
  });

  invalidateReaderCounts();

  const label = toastMessage ?? triageActionLabel(action);
  if (silent) {
    // Caller owns user feedback.
  } else if (changed && onUndo) {
    const beforeState = change?.before;
    const compensatingMutations = resolveCompensatingTriageUndoMutations(
      action,
      beforeState,
      previousSnapshot,
    );
    const undoFallbackSnapshot = previousSnapshot ?? cacheSnapshot;
    const enqueueCompensatingUndo = async (options?: {
      blockedStatus?: number;
    }): Promise<void> => {
      if (action === 'save') {
        clearSettledOnlineSave(scope, articleId);
      }
      if (action === 'unsave' && undoFallbackSnapshot) {
        await cacheArticles(scope, [
          { ...undoFallbackSnapshot, saved: true },
        ]).catch(() => undefined);
      }
      await enqueueTriageMutations(
        scope,
        targetArticleIds.flatMap((targetId, idx) =>
          compensatingMutations.map((mutationType) => ({
            articleId: targetId,
            type: mutationType,
            ...(options?.blockedStatus !== undefined
              ? { blockedStatus: options.blockedStatus }
              : {}),
            ...(idx === 0 && undoFallbackSnapshot && mutationType !== 'save'
              ? { articleSnapshot: undoFallbackSnapshot }
              : idx === 0 && mutationType === 'save' && undoFallbackSnapshot
                ? {
                    articleSnapshot: { ...undoFallbackSnapshot, saved: true },
                  }
                : {}),
          })),
        ),
      );
    };

    const completeQueuedTransientUndo = async (): Promise<void> => {
      if (compensatingMutations.length === 0) {
        addToast('Undoing this action requires a connection', 'error');
        return;
      }
      await enqueueCompensatingUndo();
      await onUndo();
      invalidateReaderCounts();
      addToast('Action queued — will sync when you’re online', 'info');
    };

    addToast(label, 'success', 3000, {
      label: 'Undo',
      run: async () => {
        try {
          const undoTransport = await submitArticleStateUndo({
            scope,
            operationId: result.operationId,
          });
          if (undoTransport.kind === 'unauthorized') {
            if (compensatingMutations.length > 0) {
              await enqueueCompensatingUndo({ blockedStatus: 401 }).catch(
                () => undefined,
              );
            }
            await redirectToLoginOnUnauthorized();
            return;
          }
          if (undoTransport.kind === 'transient') {
            await completeQueuedTransientUndo();
            return;
          }
          if (undoTransport.kind === 'http_error') {
            throw new Error('Undo failed');
          }
          const outcome = undoTransport.data;
          if (
            outcome.conflicts?.length ||
            !outcome.restoredArticleIds.includes(articleId)
          ) {
            addToast('Article changed since this action', 'warning');
            return;
          }
          await settleSupersededOfflineMutations(
            scope,
            targetArticleIds.flatMap((targetId) =>
              compensatingMutations.map((type) => ({
                articleId: targetId,
                type,
              })),
            ),
          );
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
          } else if (action === 'snooze' || action === 'unsnooze') {
            const restoredSnoozedUntil =
              beforeState?.snoozedUntil !== undefined
                ? beforeState.snoozedUntil
                : action === 'unsnooze'
                  ? (previousSnapshot?.snoozed_until ?? null)
                  : null;
            if (
              'updateCachedArticleSnoozedUntil' in offline &&
              typeof offline.updateCachedArticleSnoozedUntil === 'function'
            ) {
              void offline
                .updateCachedArticleSnoozedUntil(
                  scope,
                  targetArticleIds,
                  restoredSnoozedUntil,
                )
                .catch(() => undefined);
            }
          } else {
            void applyTriageCacheMutations(
              scope,
              targetArticleIds.flatMap((targetId) =>
                compensatingMutations.map((mutationType) => ({
                  articleId: targetId,
                  type: mutationType,
                })),
              ),
            ).catch(() => undefined);
          }
          await onUndo();
          invalidateReaderCounts();
          addToast('Action undone', 'success');
        } catch (error) {
          addToast(
            resolveTriageErrorToastMessage(error, 'Could not undo this action'),
            'error',
          );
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

export const MAX_ARTICLE_STATE_BATCH_SIZE = 500;

export type PositionalDirection = 'above' | 'below';

export function chunkArticleIds(
  articleIds: ReadonlyArray<string>,
  chunkSize = MAX_ARTICLE_STATE_BATCH_SIZE,
): string[][] {
  const effectiveSize = Math.max(1, Math.floor(chunkSize));
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const rawId of articleIds) {
    const id = rawId.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    unique.push(id);
  }
  const chunks: string[][] = [];
  for (let i = 0; i < unique.length; i += effectiveSize) {
    chunks.push(unique.slice(i, i + effectiveSize));
  }
  return chunks;
}

export function selectPositionalUnreadArticleIds<
  T extends {
    id: string;
    read?: boolean | number | null;
    local_only?: boolean | null;
    clusterMembers?: ReadonlyArray<{
      id: string;
      read?: boolean | number | null;
    }> | null;
  },
>(
  articles: ReadonlyArray<T>,
  anchorArticleId: string,
  direction: PositionalDirection,
  pendingArticleIds?: Readonly<Record<string, boolean>>,
): string[] {
  const anchorIndex = articles.findIndex((item) => item.id === anchorArticleId);
  if (anchorIndex < 0) return [];

  const start = direction === 'above' ? 0 : anchorIndex + 1;
  const end = direction === 'above' ? anchorIndex : articles.length;
  const targetIds: string[] = [];
  const seen = new Set<string>();
  for (let i = start; i < end; i += 1) {
    const item = articles[i];
    if (
      !item ||
      item.local_only ||
      pendingArticleIds?.[item.id] ||
      seen.has(item.id)
    ) {
      continue;
    }
    if (!item.read) {
      seen.add(item.id);
      targetIds.push(item.id);
    }
    if (item.clusterMembers?.length) {
      for (const member of item.clusterMembers) {
        if (
          !member?.id ||
          member.id === item.id ||
          member.read ||
          pendingArticleIds?.[member.id] ||
          seen.has(member.id)
        ) {
          continue;
        }
        seen.add(member.id);
        targetIds.push(member.id);
      }
    }
  }
  return targetIds;
}

export type BatchTriageAction =
  'read' | 'unread' | 'save' | 'unsave' | 'snooze' | 'hide';

export type BatchTriageErrorDetails = {
  committedArticleIds?: string[];
  operationIds?: string[];
  changedArticleIds?: string[];
  afterByArticleId?: Record<string, ArticleStatePayload>;
  failedCount?: number;
  toastShown?: boolean;
  cause?: unknown;
};

export type BatchReadTriageErrorDetails = BatchTriageErrorDetails;

export class BatchTriageError extends Error {
  committedArticleIds: string[];
  operationIds: string[];
  changedArticleIds: string[];
  afterByArticleId: Record<string, ArticleStatePayload>;
  failedCount: number;
  toastShown: boolean;

  constructor(message: string, details: BatchTriageErrorDetails = {}) {
    super(
      message,
      details.cause !== undefined ? { cause: details.cause } : undefined,
    );
    this.name = 'BatchTriageError';
    this.committedArticleIds = [...(details.committedArticleIds ?? [])];
    this.operationIds = [...(details.operationIds ?? [])];
    this.changedArticleIds = [...(details.changedArticleIds ?? [])];
    this.afterByArticleId = { ...(details.afterByArticleId ?? {}) };
    this.failedCount = details.failedCount ?? 0;
    this.toastShown = Boolean(details.toastShown);
  }
}

export type BatchReadTriageError = BatchTriageError;
export const BatchReadTriageError = BatchTriageError;

function formatBatchTriageToastLabel(
  action: BatchTriageAction,
  count: number,
  snoozedUntil?: number | null,
): string {
  const noun = count === 1 ? 'article' : 'articles';
  switch (action) {
    case 'read':
      return `Marked ${count} ${noun} as read`;
    case 'unread':
      return `Marked ${count} ${noun} as unread`;
    case 'save':
      return `Saved ${count} ${noun}`;
    case 'unsave':
      return `Removed ${count} ${noun} from Saved`;
    case 'hide':
      return `Hid ${count} ${noun}`;
    case 'snooze':
      return typeof snoozedUntil === 'number' && Number.isFinite(snoozedUntil)
        ? `Snoozed ${count} ${noun} until ${formatArticleSnoozedUntil(snoozedUntil)}`
        : `Snoozed ${count} ${noun}`;
  }
}

function getBatchUndoOfflineMutationType(
  action: BatchTriageAction,
): OfflineMutationType | null {
  switch (action) {
    case 'read':
      return 'unread';
    case 'unread':
      return 'read';
    case 'save':
      return 'unsave';
    case 'unsave':
      return 'save';
    case 'hide':
      return 'unhide';
    case 'snooze':
      return null;
  }
}

export async function executeBatchTriage(options: {
  articleIds: ReadonlyArray<string>;
  action: BatchTriageAction;
  snoozedUntil?: number | null;
  scope: string;
  previousSnapshots?: ReadonlyMap<string, OfflineArticle>;
  onUndo?: (restoredArticleIds?: string[]) => void | Promise<void>;
  silent?: boolean;
}): Promise<{
  mode: 'offline' | 'online';
  operationIds: string[];
  changedArticleIds: string[];
  afterByArticleId: Record<string, ArticleStatePayload>;
}> {
  const {
    articleIds,
    action,
    snoozedUntil,
    scope,
    previousSnapshots,
    onUndo,
    silent = false,
  } = options;
  const chunks = chunkArticleIds(articleIds, MAX_ARTICLE_STATE_BATCH_SIZE);
  const uniqueIds = chunks.flat();
  if (uniqueIds.length === 0) {
    return {
      mode: 'online',
      operationIds: [],
      changedArticleIds: [],
      afterByArticleId: {},
    };
  }

  const offlineType = toOfflineMutationType(action);
  const undoOfflineType = getBatchUndoOfflineMutationType(action);
  const operationIds: string[] = [];
  const committedArticleIds: string[] = [];
  const changedArticleIds: string[] = [];
  const afterByArticleId: Record<string, ArticleStatePayload> = {};
  const operationArticleIds = new Map<string, string[]>();

  const enqueueOfflineBatch = async (
    ids: ReadonlyArray<string>,
    blockedStatus?: number,
  ): Promise<void> => {
    if (ids.length === 0) return;
    if (!offlineType) {
      throw createTriageToastError(
        ONLINE_ONLY_CONNECTION_REQUIRED_TOAST_MESSAGE,
      );
    }
    if (action === 'save' && previousSnapshots) {
      const snapshotsToCache: OfflineArticle[] = [];
      for (const id of ids) {
        const snapshot = previousSnapshots.get(id);
        if (snapshot) {
          snapshotsToCache.push({ ...snapshot, saved: true });
        }
      }
      if (snapshotsToCache.length > 0) {
        await cacheArticles(scope, snapshotsToCache).catch(() => undefined);
      }
    }
    await enqueueTriageMutations(
      scope,
      ids.map((articleId) => {
        const intent = createMutationIntentMetadata(articleId);
        const snapshot = previousSnapshots?.get(articleId);
        return {
          articleId,
          type: offlineType,
          ...(action === 'read' ? { feedbackArticleIds: [] } : {}),
          idempotencyKey: intent.idempotencyKey,
          queuedAt: intent.queuedAt,
          ...(blockedStatus !== undefined ? { blockedStatus } : {}),
          ...(snapshot ? { articleSnapshot: snapshot } : {}),
        };
      }),
    );
  };

  const enqueueCompensatingUndo = async (
    idsToRestore: ReadonlyArray<string>,
    undoOptions?: { blockedStatus?: number },
  ): Promise<void> => {
    if (idsToRestore.length === 0 || !undoOfflineType) return;
    if (action === 'save') {
      for (const id of idsToRestore) {
        clearSettledOnlineSave(scope, id);
      }
    }
    if (action === 'unsave' && previousSnapshots) {
      const snapshotsToCache: OfflineArticle[] = [];
      for (const id of idsToRestore) {
        const snapshot = previousSnapshots.get(id);
        if (snapshot) {
          snapshotsToCache.push({ ...snapshot, saved: true });
        }
      }
      if (snapshotsToCache.length > 0) {
        await cacheArticles(scope, snapshotsToCache).catch(() => undefined);
      }
    }
    await enqueueTriageMutations(
      scope,
      idsToRestore.map((articleId) => {
        const intent = createMutationIntentMetadata(articleId);
        const snapshot = previousSnapshots?.get(articleId);
        return {
          articleId,
          type: undoOfflineType,
          idempotencyKey: intent.idempotencyKey,
          queuedAt: intent.queuedAt,
          ...(undoOptions?.blockedStatus !== undefined
            ? { blockedStatus: undoOptions.blockedStatus }
            : {}),
          ...(snapshot
            ? {
                articleSnapshot:
                  undoOfflineType === 'save'
                    ? { ...snapshot, saved: true }
                    : snapshot,
              }
            : {}),
        };
      }),
    );
  };

  const createUndoAction = ():
    { label: string; run: () => Promise<void> } | undefined => {
    const undoableOperationIds = operationIds.filter(
      (id) => (operationArticleIds.get(id)?.length ?? 0) > 0,
    );
    if (
      changedArticleIds.length === 0 ||
      !onUndo ||
      undoableOperationIds.length === 0
    ) {
      return undefined;
    }

    const reversedOpIds = [...undoableOperationIds].reverse();
    return {
      label: 'Undo',
      run: async () => {
        const restoredIds: string[] = [];
        const conflictIds: string[] = [];
        // The server also reports rows the batch left as they were (e.g. an
        // already-read cluster sibling). Inverting those would corrupt them.
        const changedIdSet = new Set(changedArticleIds);
        const onlyChanged = (ids: string[]): string[] =>
          ids.filter((id) => changedIdSet.has(id));

        try {
          for (let opIdx = 0; opIdx < reversedOpIds.length; opIdx += 1) {
            const operationId = reversedOpIds[opIdx];
            const remainingUndoIds = reversedOpIds
              .slice(opIdx)
              .flatMap((id) => operationArticleIds.get(id) ?? []);

            const undoTransport = await submitArticleStateUndo({
              scope,
              operationId,
            });
            if (undoTransport.kind === 'unauthorized') {
              if (undoOfflineType) {
                await enqueueCompensatingUndo(remainingUndoIds, {
                  blockedStatus: 401,
                }).catch(() => undefined);
              }
              await redirectToLoginOnUnauthorized();
              return;
            }
            if (undoTransport.kind === 'transient') {
              if (!undoOfflineType) {
                addToast('Undoing this action requires a connection', 'error');
                return;
              }
              await enqueueCompensatingUndo(remainingUndoIds);
              const allToRestore = [...restoredIds, ...remainingUndoIds];
              if (allToRestore.length > 0) {
                await onUndo(allToRestore);
              }
              invalidateReaderCounts();
              addToast('Action queued — will sync when you’re online', 'info');
              return;
            }
            if (undoTransport.kind === 'http_error') {
              throw new Error(undoTransport.message || 'Undo failed');
            }

            const outcome = undoTransport.data;
            if (Array.isArray(outcome.restoredArticleIds)) {
              restoredIds.push(...onlyChanged(outcome.restoredArticleIds));
            }
            if (Array.isArray(outcome.conflicts)) {
              conflictIds.push(...onlyChanged(outcome.conflicts));
            }
          }

          if (restoredIds.length === 0) {
            addToast('Articles changed since this action', 'warning');
            return;
          }

          if (undoOfflineType) {
            await settleSupersededOfflineMutations(
              scope,
              restoredIds.map((articleId) => ({
                articleId,
                type: undoOfflineType,
              })),
            );
            if (action === 'save') {
              for (const articleId of restoredIds) {
                clearSettledOnlineSave(scope, articleId);
              }
            }
            if (action === 'unsave' && previousSnapshots) {
              const snapshotsToRestore: OfflineArticle[] = [];
              const fallbackIds: string[] = [];
              for (const articleId of restoredIds) {
                const snapshot = previousSnapshots.get(articleId);
                if (snapshot) {
                  snapshotsToRestore.push({ ...snapshot, saved: true });
                } else {
                  fallbackIds.push(articleId);
                }
              }
              if (snapshotsToRestore.length > 0) {
                void cacheArticles(scope, snapshotsToRestore).catch(
                  () => undefined,
                );
              }
              if (fallbackIds.length > 0) {
                void applyTriageCacheMutations(
                  scope,
                  fallbackIds.map((articleId) => ({
                    articleId,
                    type: 'save' as const,
                  })),
                ).catch(() => undefined);
              }
            } else {
              for (const articleId of restoredIds) {
                void applyMutationToCachedArticle(
                  scope,
                  articleId,
                  undoOfflineType,
                ).catch(() => undefined);
              }
            }
          } else if (action === 'snooze') {
            if (
              'updateCachedArticleSnoozedUntil' in offline &&
              typeof offline.updateCachedArticleSnoozedUntil === 'function'
            ) {
              const groupedBySnoozedUntil = new Map<number | null, string[]>();
              for (const articleId of restoredIds) {
                const previousSnoozed =
                  previousSnapshots?.get(articleId)?.snoozed_until ?? null;
                const bucket = groupedBySnoozedUntil.get(previousSnoozed) ?? [];
                bucket.push(articleId);
                groupedBySnoozedUntil.set(previousSnoozed, bucket);
              }
              for (const [restoredUntil, ids] of groupedBySnoozedUntil) {
                void offline
                  .updateCachedArticleSnoozedUntil(scope, ids, restoredUntil)
                  .catch(() => undefined);
              }
            }
          }

          await onUndo(restoredIds);
          invalidateReaderCounts();
          if (conflictIds.length > 0) {
            addToast(
              `Restored ${restoredIds.length} articles (${conflictIds.length} changed since this action)`,
              'warning',
            );
          } else {
            addToast('Action undone', 'success');
          }
        } catch (error) {
          addToast(
            resolveTriageErrorToastMessage(error, 'Could not undo this action'),
            'error',
          );
        }
      },
    };
  };

  function throwPartialOrFailure(
    message: string,
    remainingCount: number,
    failureOptions?: { cause?: unknown; reason?: 'failed' | 'enqueue_failed' },
  ): never {
    let toastShown = false;
    if (committedArticleIds.length > 0) {
      invalidateReaderCounts();
      if (!silent) {
        const committedCount =
          changedArticleIds.length > 0
            ? changedArticleIds.length
            : committedArticleIds.length;
        const suffix =
          failureOptions?.reason === 'enqueue_failed'
            ? `${remainingCount} could not be queued`
            : `${remainingCount} failed`;
        const partialLabel = `${formatBatchTriageToastLabel(action, committedCount, snoozedUntil)}; ${suffix}`;
        const undoAction = createUndoAction();
        if (undoAction) {
          addToast(partialLabel, 'warning', 3000, undoAction);
        } else {
          addToast(partialLabel, 'warning');
        }
        toastShown = true;
      }
    }
    throw new BatchTriageError(message, {
      committedArticleIds,
      operationIds,
      changedArticleIds,
      afterByArticleId,
      failedCount: remainingCount,
      toastShown,
      cause: failureOptions?.cause,
    });
  }

  const enqueueOfflineBatchWithBoundary = async (
    ids: ReadonlyArray<string>,
    blockedStatus?: number,
  ): Promise<void> => {
    try {
      await enqueueOfflineBatch(ids, blockedStatus);
    } catch (enqueueError) {
      if (committedArticleIds.length > 0) {
        throwPartialOrFailure(
          resolveTriageErrorToastMessage(
            enqueueError,
            'Could not queue remaining articles',
          ),
          ids.length,
          { cause: enqueueError, reason: 'enqueue_failed' },
        );
      }
      throw enqueueError;
    }
  };

  const enqueueTransientFallback = async (
    remainingIds: ReadonlyArray<string>,
  ): Promise<{
    mode: 'offline';
    operationIds: string[];
    changedArticleIds: string[];
    afterByArticleId: Record<string, ArticleStatePayload>;
  }> => {
    await enqueueOfflineBatchWithBoundary(remainingIds);
    if (committedArticleIds.length > 0) {
      invalidateReaderCounts();
    }
    if (!silent) {
      addToast(
        remainingIds.length === 1
          ? 'Action queued — will sync when you’re online'
          : `${remainingIds.length} articles queued — will sync when you’re online`,
        'info',
      );
    }
    return {
      mode: 'offline',
      operationIds,
      changedArticleIds,
      afterByArticleId,
    };
  };

  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return enqueueTransientFallback(uniqueIds);
  }

  for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex += 1) {
    const chunk = chunks[chunkIndex];
    const remainingIds = chunks.slice(chunkIndex).flat();
    const intent = createMutationIntentMetadata(chunk[0]);

    const transport = await submitArticleStateMutation({
      scope,
      articleIds: chunk,
      action,
      ...(action === 'read' ? { skipFeedback: true } : {}),
      ...(action === 'snooze' && snoozedUntil !== undefined
        ? { snoozedUntil }
        : {}),
      idempotencyKey: intent.idempotencyKey,
      queuedAt: intent.queuedAt,
      anchorResolution: 'peek',
      syncWatermark: false,
    });

    if (transport.kind === 'unauthorized') {
      markSessionExpired();
      if (!offlineType) {
        if (committedArticleIds.length > 0) {
          throwPartialOrFailure(
            SESSION_EXPIRED_RETRY_TOAST_MESSAGE,
            remainingIds.length,
          );
        }
        if (!silent) {
          addToast(SESSION_EXPIRED_RETRY_TOAST_MESSAGE, 'warning');
        }
        throw createTriageToastError(SESSION_EXPIRED_RETRY_TOAST_MESSAGE);
      }
      await enqueueOfflineBatchWithBoundary(remainingIds, 401);
      if (committedArticleIds.length > 0) {
        invalidateReaderCounts();
      }
      if (!silent) {
        addToast('Session expired — action saved. Sign in to sync.', 'warning');
      }
      return {
        mode: 'offline',
        operationIds,
        changedArticleIds,
        afterByArticleId,
      };
    }

    if (transport.kind === 'transient') {
      return enqueueTransientFallback(remainingIds);
    }

    if (transport.kind === 'http_error') {
      throwPartialOrFailure(
        transport.message || 'Request failed',
        remainingIds.length,
      );
    }

    const result = transport.data;
    const effectiveWatermark = transport.effectiveWatermark;
    const changes = Array.isArray(result?.changes) ? result.changes : [];
    clearSessionExpired();

    const chunkChangedIds: string[] = [];
    for (const change of changes) {
      if (change.articleId && change.after) {
        afterByArticleId[change.articleId] = change.after;
      }
      if (change.changed && change.articleId) {
        changedArticleIds.push(change.articleId);
        chunkChangedIds.push(change.articleId);
      }
    }

    if (result.operationId) {
      operationIds.push(result.operationId);
      operationArticleIds.set(result.operationId, chunkChangedIds);
    }
    committedArticleIds.push(...chunk);

    if (offlineType) {
      void settleSupersededOfflineMutations(
        scope,
        chunk.map((articleId) => ({ articleId, type: offlineType })),
      ).catch(() => undefined);
      if (action === 'unsave') {
        for (const articleId of chunk) {
          clearSettledOnlineSave(scope, articleId);
        }
      }
      if (action === 'save' && previousSnapshots) {
        const snapshotsToCache: OfflineArticle[] = [];
        const fallbackIds: string[] = [];
        for (const articleId of chunk) {
          recordSettledOnlineSave(scope, articleId, result.serverRevision);
          const snapshot = previousSnapshots.get(articleId);
          if (snapshot) {
            snapshotsToCache.push({
              ...snapshot,
              saved: afterByArticleId[articleId]?.saved ?? true,
              ...(effectiveWatermark !== undefined
                ? { syncedServerStateAt: effectiveWatermark }
                : {}),
            });
          } else {
            fallbackIds.push(articleId);
          }
        }
        if (snapshotsToCache.length > 0) {
          void cacheArticles(scope, snapshotsToCache).catch(() => undefined);
        }
        if (fallbackIds.length > 0) {
          void applyTriageCacheMutations(
            scope,
            fallbackIds.map((articleId) => ({
              articleId,
              type: 'save' as const,
            })),
          ).catch(() => undefined);
        }
      } else {
        for (const articleId of chunk) {
          void applyMutationToCachedArticle(
            scope,
            articleId,
            offlineType,
          ).catch(() => undefined);
        }
      }
    } else if (action === 'snooze') {
      if (
        'updateCachedArticleSnoozedUntil' in offline &&
        typeof offline.updateCachedArticleSnoozedUntil === 'function'
      ) {
        const effectiveSnoozedUntil =
          typeof snoozedUntil === 'number' && Number.isFinite(snoozedUntil)
            ? snoozedUntil
            : null;
        void offline
          .updateCachedArticleSnoozedUntil(scope, chunk, effectiveSnoozedUntil)
          .catch(() => undefined);
      }
    }
    await syncMutationWatermark(scope, result, effectiveWatermark);
  }

  invalidateReaderCounts();

  const updatedCount =
    changedArticleIds.length > 0 ? changedArticleIds.length : uniqueIds.length;
  const label = formatBatchTriageToastLabel(action, updatedCount, snoozedUntil);

  if (!silent) {
    const undoAction = createUndoAction();
    if (undoAction) {
      addToast(label, 'success', 3000, undoAction);
    } else {
      addToast(label, 'success');
    }
  }

  return {
    mode: 'online',
    operationIds,
    changedArticleIds,
    afterByArticleId,
  };
}

export async function executeBatchReadTriage(options: {
  articleIds: ReadonlyArray<string>;
  scope: string;
  previousSnapshots?: ReadonlyMap<string, OfflineArticle>;
  onUndo?: (restoredArticleIds?: string[]) => void | Promise<void>;
  silent?: boolean;
}): Promise<{
  mode: 'offline' | 'online';
  operationIds: string[];
  changedArticleIds: string[];
  afterByArticleId: Record<string, ArticleStatePayload>;
}> {
  return executeBatchTriage({ ...options, action: 'read' });
}

export async function shareArticleLink(
  article: { title: string; url: string },
  copiedMessage = 'Article link copied',
): Promise<void> {
  const cleanUrl = stripTrackingParamsFromUrl(article.url);
  try {
    if (navigator.share) {
      await navigator.share({ title: article.title, url: cleanUrl });
    } else {
      await navigator.clipboard.writeText(cleanUrl);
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

export type ScopedMarkReadOlderThanDays = 1 | 7 | 30;

export const SCOPED_MARK_READ_CONFIRM_THRESHOLD = 100;
export const SCOPED_MARK_READ_OFFLINE_MESSAGE =
  'Mark all as read requires a server connection';

export type ScopedMarkReadResponse = MutationWatermarkFields & {
  operationId: string | null;
  idempotencyKey: string | null;
  idempotent: boolean;
  dryRun: boolean;
  matchingCount: number;
  markedCount: number;
  affectedArticleIds: string[];
  affectedArticleIdsTruncated?: boolean;
  loadedAffectedArticleIds?: string[];
};

export function shouldConfirmScopedMarkRead(options: {
  matchingCount: number;
  feedId?: string | null;
  category?: string | null;
  olderThanDays?: ScopedMarkReadOlderThanDays;
}): boolean {
  if (options.matchingCount > SCOPED_MARK_READ_CONFIRM_THRESHOLD) {
    return true;
  }
  const hasFeedOrCategory = Boolean(
    options.feedId?.trim() || options.category?.trim(),
  );
  return !hasFeedOrCategory && options.olderThanDays === undefined;
}

export function formatScopedMarkReadEmptyMessage(
  olderThanDays?: ScopedMarkReadOlderThanDays,
): string {
  if (olderThanDays === 1) {
    return 'No unread articles older than 1 day';
  }
  if (olderThanDays !== undefined) {
    return `No unread articles older than ${olderThanDays} days`;
  }
  return 'No unread articles to mark as read';
}

function formatScopedMarkReadToastLabel(
  count: number,
  olderThanDays?: ScopedMarkReadOlderThanDays,
): string {
  const base =
    count === 1
      ? 'Marked 1 article as read'
      : `Marked ${count} articles as read`;
  if (olderThanDays === 1) return `${base} (older than 1 day)`;
  if (olderThanDays !== undefined) {
    return `${base} (older than ${olderThanDays} days)`;
  }
  return base;
}

export async function submitScopedMarkRead(options: {
  scope: string;
  feedId?: string | null;
  category?: string | null;
  olderThanDays?: ScopedMarkReadOlderThanDays;
  snapshotAt?: number;
  dryRun?: boolean;
  idempotencyKey?: string;
  loadedArticleIds?: ReadonlyArray<string>;
}): Promise<TriageTransportResult<ScopedMarkReadResponse>> {
  const body: Record<string, unknown> = {};
  if (options.feedId?.trim()) body.feedId = options.feedId.trim();
  if (options.category?.trim()) body.category = options.category.trim();
  if (options.olderThanDays !== undefined) {
    body.olderThanDays = options.olderThanDays;
  }
  if (
    typeof options.snapshotAt === 'number' &&
    Number.isSafeInteger(options.snapshotAt) &&
    options.snapshotAt >= 0
  ) {
    body.snapshotAt = options.snapshotAt;
  }
  if (options.dryRun) {
    body.dryRun = true;
  }
  if (options.idempotencyKey) {
    body.idempotencyKey = options.idempotencyKey;
  }
  if (options.loadedArticleIds && options.loadedArticleIds.length > 0) {
    body.loadedArticleIds = [...options.loadedArticleIds];
  }

  return postTriageRequest<ScopedMarkReadResponse>({
    url: '/api/articles/mark-read',
    scope: options.scope,
    body,
    idempotencyKey: options.idempotencyKey,
    syncWatermark: !options.dryRun,
  });
}

export type ScopedMarkReadOutcome =
  | { status: 'offline' }
  | { status: 'unauthorized' }
  | { status: 'error'; message: string }
  | { status: 'empty'; data: ScopedMarkReadResponse }
  | { status: 'ok'; data: ScopedMarkReadResponse };

async function applyCachedArticleMutationsBatch(
  scope: string,
  mutations: ReadonlyArray<{
    articleId: string;
    type: OfflineMutationType;
  }>,
): Promise<void> {
  if (mutations.length === 0) return;
  const applyBatch = getOfflineExport('applyMutationsToCachedArticles');
  if (typeof applyBatch === 'function') {
    try {
      await (applyBatch as typeof offline.applyMutationsToCachedArticles)(
        scope,
        mutations,
      );
    } catch {
      // Cache failures should not block UI callbacks or toasts
    }
    return;
  }
  for (const mutation of mutations) {
    try {
      await applyMutationToCachedArticle(
        scope,
        mutation.articleId,
        mutation.type,
      );
    } catch {
      // Cache failures should not block UI callbacks or toasts
    }
  }
}

function triggerBackgroundSnapshotRefresh(scope: string): void {
  const refreshSnapshot = getOfflineExport('refreshCachedSnapshot');
  if (typeof refreshSnapshot !== 'function') {
    return;
  }
  try {
    void Promise.resolve(
      (refreshSnapshot as typeof offline.refreshCachedSnapshot)(scope, {
        force: true,
      }),
    ).catch(() => undefined);
  } catch {
    // Background snapshot refresh failures should not block UI callbacks or toasts
  }
}

export async function executeScopedMarkRead(options: {
  scope: string;
  feedId?: string | null;
  category?: string | null;
  olderThanDays?: ScopedMarkReadOlderThanDays;
  snapshotAt?: number;
  loadedArticleIds?: ReadonlyArray<string>;
  onApplied?: (data: ScopedMarkReadResponse) => void | Promise<void>;
  onUndo?: (restoredArticleIds: string[]) => void | Promise<void>;
  silent?: boolean;
}): Promise<ScopedMarkReadOutcome> {
  const {
    scope,
    feedId,
    category,
    olderThanDays,
    snapshotAt,
    loadedArticleIds,
    onApplied,
    onUndo,
    silent = false,
  } = options;

  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    if (!silent) {
      addToast(SCOPED_MARK_READ_OFFLINE_MESSAGE, 'info');
    }
    return { status: 'offline' };
  }

  const intent = createMutationIntentMetadata('scoped-mark-read');
  const transport = await submitScopedMarkRead({
    scope,
    feedId,
    category,
    olderThanDays,
    snapshotAt,
    dryRun: false,
    idempotencyKey: intent.idempotencyKey,
    loadedArticleIds,
  });

  if (transport.kind === 'unauthorized') {
    await redirectToLoginOnUnauthorized();
    return { status: 'unauthorized' };
  }
  if (transport.kind === 'transient') {
    if (!silent) {
      addToast(SCOPED_MARK_READ_OFFLINE_MESSAGE, 'info');
    }
    return { status: 'offline' };
  }
  if (transport.kind === 'http_error') {
    const message = transport.message || 'Could not mark articles as read';
    if (!silent) {
      addToast(message, 'error');
    }
    return { status: 'error', message };
  }

  const data = transport.data;
  if (data.markedCount === 0 || !data.operationId) {
    if (!silent) {
      addToast(formatScopedMarkReadEmptyMessage(olderThanDays), 'info');
    }
    return { status: 'empty', data };
  }

  const idsForCache = Array.from(
    new Set([
      ...(Array.isArray(data.affectedArticleIds)
        ? data.affectedArticleIds
        : []),
      ...(Array.isArray(data.loadedAffectedArticleIds)
        ? data.loadedAffectedArticleIds
        : []),
    ]),
  );
  if (idsForCache.length > 0) {
    const readMutations = idsForCache.map((articleId) => ({
      articleId,
      type: 'read' as const,
    }));
    await settleSupersededOfflineMutations(scope, readMutations);
    await applyCachedArticleMutationsBatch(scope, readMutations);
  }

  const wasTruncated = data.affectedArticleIdsTruncated === true;
  if (wasTruncated) {
    triggerBackgroundSnapshotRefresh(scope);
  }

  await onApplied?.(data);
  invalidateReaderCounts();

  if (!silent) {
    const operationId = data.operationId;
    const undoAction = {
      label: 'Undo',
      run: async () => {
        if (typeof navigator !== 'undefined' && navigator.onLine === false) {
          addToast('Undo requires a server connection', 'info');
          return;
        }
        try {
          const undoTransport = await submitArticleStateUndo({
            scope,
            operationId,
          });
          if (undoTransport.kind === 'unauthorized') {
            await redirectToLoginOnUnauthorized();
            return;
          }
          if (undoTransport.kind === 'transient') {
            addToast(
              'Could not reach server to undo — please try again when online',
              'info',
            );
            return;
          }
          if (undoTransport.kind === 'http_error') {
            throw new Error(undoTransport.message || 'Undo failed');
          }

          const outcome = undoTransport.data;
          const restoredIds = Array.isArray(outcome.restoredArticleIds)
            ? outcome.restoredArticleIds
            : [];
          const conflictIds = Array.isArray(outcome.conflicts)
            ? outcome.conflicts
            : [];

          if (restoredIds.length === 0) {
            addToast('Articles changed since this action', 'warning');
            return;
          }

          const cacheRestoreIds = Array.from(new Set(restoredIds));
          if (cacheRestoreIds.length > 0) {
            const unreadMutations = cacheRestoreIds.map((articleId) => ({
              articleId,
              type: 'unread' as const,
            }));
            await settleSupersededOfflineMutations(scope, unreadMutations);
            await applyCachedArticleMutationsBatch(scope, unreadMutations);
          }

          if (wasTruncated) {
            triggerBackgroundSnapshotRefresh(scope);
          }

          await onUndo?.(restoredIds);
          invalidateReaderCounts();

          if (conflictIds.length > 0) {
            addToast(
              `Restored ${restoredIds.length} articles (${conflictIds.length} changed since this action)`,
              'warning',
            );
          } else {
            addToast('Action undone', 'success');
          }
        } catch (error) {
          addToast(
            resolveTriageErrorToastMessage(error, 'Could not undo this action'),
            'error',
          );
        }
      },
    };
    addToast(
      formatScopedMarkReadToastLabel(data.markedCount, olderThanDays),
      'success',
      6000,
      undoAction,
    );
  }

  return { status: 'ok', data };
}
