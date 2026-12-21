import {
  commitOutboxBatch,
  getAllRecords,
  getMetaValue,
  normalizeOfflineScope,
  putMetaValue,
  putRecords,
  replaceRecords,
  scopedKey,
  settleOutboxReplay,
  withQuotaRecovery,
} from './db';
import {
  createOfflineId,
  mutationDedupeKey,
  supersedesMutationType,
} from './state';
import {
  isTransientHttpStatus,
  isTransientNetworkError,
  isTransientResponse,
} from './transient';
import {
  OFFLINE_CACHE_VERSION,
  OUTBOX_PROCESSING_LEASE_MS,
  OUTBOX_RETRY_BASE_MS,
  OUTBOX_RETRY_MAX_MS,
  type CachedArticle,
  type OfflineArticle,
  type OfflineMutation,
  type OfflineMutationState,
  type OfflineMutationType,
  type OfflineReadingCheckpoint,
  type OfflineReplayedAfterState,
  type OfflineReplayResult,
  type OfflineSyncStatus,
} from './types';
import {
  applyMutationsToCachedArticles,
  evictCachedDataForQuota,
  getClearGeneration,
  getOfflineGlobalSettings,
  getServerStateAnchor,
  reconcileDismissedArticlesFromServer,
  reconcileReplayedOfflineMutations,
  recordServerMutationWatermark,
  refreshOfflineArticleBodies,
  resolveWritableScope,
  revertLocalOnlyDismissedMutationsOnCachedArticles,
  runFencedScopeWrite,
} from './store';

export interface ReplayResponse {
  ok: boolean;
  status: number;
  error?: string;
}

export interface ReplayBatchOptions {
  now?: number;
  maxMutations?: number;
  processingLeaseMs?: number;
  skipMutationIds?: ReadonlySet<string>;
}

export interface ReplayBatchResult {
  updated: OfflineMutation[];
  removedIds: string[];
  synced: number;
  retried: number;
  blocked: number;
  conflicts: number;
  retainedSaves: number;
  stopped: boolean;
  lastError: string | null;
}

function compareMutationOrder(a: OfflineMutation, b: OfflineMutation): number {
  return (
    a.sequence - b.sequence ||
    a.queuedAt - b.queuedAt ||
    a.id.localeCompare(b.id)
  );
}

export function orderMutations(
  mutations: OfflineMutation[],
): OfflineMutation[] {
  return [...mutations].sort(compareMutationOrder);
}

export function calculateRetryDelay(attempt: number): number {
  const exponent = Math.max(0, Math.min(9, attempt - 1));
  return Math.min(OUTBOX_RETRY_BASE_MS * 2 ** exponent, OUTBOX_RETRY_MAX_MS);
}

export const OFFLINE_OUTBOX_CHANGED_EVENT = 'feed-me-maybe:outbox-changed';

export function notifyOfflineOutboxChanged(scope?: string): void {
  if (
    'importScripts' in globalThis ||
    typeof globalThis.dispatchEvent !== 'function' ||
    typeof CustomEvent !== 'function'
  ) {
    return;
  }
  globalThis.dispatchEvent(
    new CustomEvent(OFFLINE_OUTBOX_CHANGED_EVENT, {
      detail: scope ? { scope } : undefined,
    }),
  );
}

export function isAuthBlockedMutation(mutation: OfflineMutation): boolean {
  return (
    mutation.state === 'blocked' &&
    (mutation.blockedStatus === 401 || mutation.blockedStatus === 403)
  );
}

function rewriteMutationType(
  mutation: OfflineMutation,
  nextType: OfflineMutationType,
): OfflineMutation {
  const rewritten: OfflineMutation = {
    ...mutation,
    type: nextType,
    dedupeKey: mutationDedupeKey(mutation.articleId, nextType),
  };
  delete rewritten.hideOnOpen;
  delete rewritten.visibleArticleIds;
  delete rewritten.feedbackArticleIds;
  delete rewritten.clearedRejection;
  delete rewritten.cancelledOpen;
  return rewritten;
}

function withInheritedAuthBlock(
  target: OfflineMutation,
  source: OfflineMutation | undefined,
): OfflineMutation {
  if (
    source?.state === 'blocked' &&
    source.blockedStatus === 401 &&
    target.state === 'pending'
  ) {
    return {
      ...target,
      state: 'blocked',
      blockedStatus: 401,
      lastError: source.lastError ?? 'Unauthorized',
    };
  }
  return target;
}

export function coalesceMutations(
  mutations: OfflineMutation[],
): OfflineMutation[] {
  const ordered = orderMutations(mutations);
  const kept: OfflineMutation[] = [];
  for (const mutation of ordered) {
    if (mutation.type === 'reading_checkpoint') {
      const incomingTs = mutation.checkpoint?.updatedAt ?? mutation.queuedAt;
      let existingIndex = -1;
      for (let index = kept.length - 1; index >= 0; index -= 1) {
        const candidate = kept[index];
        if (
          candidate.scope === mutation.scope &&
          candidate.articleId === mutation.articleId &&
          candidate.type === 'reading_checkpoint'
        ) {
          existingIndex = index;
          break;
        }
      }
      if (existingIndex >= 0) {
        const existing = kept[existingIndex];
        const existingTs = existing.checkpoint?.updatedAt ?? existing.queuedAt;
        if (existingTs > incomingTs) {
          kept[existingIndex] = withInheritedAuthBlock(existing, mutation);
          continue;
        }
        kept.splice(existingIndex, 1);
        kept.push(withInheritedAuthBlock(mutation, existing));
        continue;
      }
      kept.push(mutation);
      continue;
    }

    let absorbedIntoIndex = -1;
    for (let index = 0; index < kept.length; index += 1) {
      const candidate = kept[index];
      if (
        candidate.scope !== mutation.scope ||
        candidate.articleId !== mutation.articleId
      ) {
        continue;
      }
      if (
        (mutation.type === 'read' && candidate.type === 'open') ||
        (mutation.type === 'thumbs_up' && candidate.type === 'boost') ||
        (mutation.type === 'hide' && candidate.type === 'thumbs_down') ||
        ((mutation.type === 'restore' || mutation.type === 'unhide') &&
          candidate.type === 'boost')
      ) {
        absorbedIntoIndex = index;
        break;
      }
    }

    if (absorbedIntoIndex >= 0) {
      let inheritedAuthSource: OfflineMutation | undefined =
        mutation.state === 'blocked' && mutation.blockedStatus === 401
          ? mutation
          : undefined;
      for (let index = kept.length - 1; index >= 0; index -= 1) {
        if (index === absorbedIntoIndex) continue;
        const candidate = kept[index];
        if (
          candidate.scope !== mutation.scope ||
          candidate.articleId !== mutation.articleId
        ) {
          continue;
        }
        if (
          (mutation.type === 'restore' || mutation.type === 'unhide') &&
          candidate.type === 'open'
        ) {
          if (
            !inheritedAuthSource &&
            candidate.state === 'blocked' &&
            candidate.blockedStatus === 401
          ) {
            inheritedAuthSource = candidate;
          }
          if (candidate.hideOnOpen !== false) {
            kept[index] = {
              ...candidate,
              hideOnOpen: false,
            };
          }
          continue;
        }
        if (
          candidate.dedupeKey === mutation.dedupeKey ||
          supersedesMutationType(mutation.type, candidate.type)
        ) {
          if (
            !inheritedAuthSource &&
            candidate.state === 'blocked' &&
            candidate.blockedStatus === 401
          ) {
            inheritedAuthSource = candidate;
          }
          kept.splice(index, 1);
          if (index < absorbedIntoIndex) {
            absorbedIntoIndex -= 1;
          }
        }
      }
      kept[absorbedIntoIndex] = withInheritedAuthBlock(
        kept[absorbedIntoIndex],
        inheritedAuthSource,
      );
      continue;
    }

    const hideGroupKey = mutationDedupeKey(mutation.articleId, 'hide');
    const thumbsUpGroupKey = mutationDedupeKey(mutation.articleId, 'thumbs_up');
    let previousAuthBlocked: OfflineMutation | undefined;
    let hasNewerHideGroup = false;
    let hasNewerThumbsUpGroup = false;
    let clearedRejection = Boolean(mutation.clearedRejection);
    let cancelledOpen = Boolean(mutation.cancelledOpen);
    const rewrittenIndices: number[] = [];

    const spliceKeptAt = (removeIndex: number) => {
      kept.splice(removeIndex, 1);
      for (let idx = 0; idx < rewrittenIndices.length; idx += 1) {
        if (rewrittenIndices[idx] > removeIndex) {
          rewrittenIndices[idx] -= 1;
        }
      }
    };

    for (let index = kept.length - 1; index >= 0; index -= 1) {
      const candidate = kept[index];
      if (
        candidate.scope !== mutation.scope ||
        candidate.articleId !== mutation.articleId
      ) {
        continue;
      }
      const candidateIsHideGroup = candidate.dedupeKey === hideGroupKey;
      const candidateIsThumbsUpGroup = candidate.dedupeKey === thumbsUpGroupKey;

      if (
        mutation.type === 'read' &&
        candidate.type === 'unread' &&
        !candidate.cancelledOpen
      ) {
        continue;
      }
      if (
        mutation.type === 'unthumbs_up' &&
        candidate.type === 'thumbs_up' &&
        !candidate.clearedRejection
      ) {
        if (
          !previousAuthBlocked &&
          candidate.state === 'blocked' &&
          candidate.blockedStatus === 401
        ) {
          previousAuthBlocked = candidate;
        }
        hasNewerThumbsUpGroup = true;
        continue;
      }
      if (
        mutation.type === 'unthumbs_up' &&
        (candidate.type === 'boost' ||
          (candidate.type === 'thumbs_up' && candidate.clearedRejection))
      ) {
        if (
          !previousAuthBlocked &&
          candidate.state === 'blocked' &&
          candidate.blockedStatus === 401
        ) {
          previousAuthBlocked = candidate;
        }
        if (!hasNewerHideGroup) {
          kept[index] = rewriteMutationType(candidate, 'restore');
          rewrittenIndices.push(index);
          hasNewerHideGroup = true;
        } else {
          spliceKeptAt(index);
        }
        continue;
      }
      if (
        (mutation.type === 'restore' || mutation.type === 'unhide') &&
        candidate.type === 'thumbs_down'
      ) {
        if (
          !previousAuthBlocked &&
          candidate.state === 'blocked' &&
          candidate.blockedStatus === 401
        ) {
          previousAuthBlocked = candidate;
        }
        if (!hasNewerThumbsUpGroup) {
          kept[index] = rewriteMutationType(candidate, 'unthumbs_up');
          rewrittenIndices.push(index);
          hasNewerThumbsUpGroup = true;
        } else {
          spliceKeptAt(index);
        }
        continue;
      }
      if (
        (mutation.type === 'hide' ||
          mutation.type === 'unhide' ||
          mutation.type === 'restore') &&
        candidate.type === 'open'
      ) {
        if (
          !previousAuthBlocked &&
          candidate.state === 'blocked' &&
          candidate.blockedStatus === 401
        ) {
          previousAuthBlocked = candidate;
        }
        if (candidate.hideOnOpen !== false) {
          kept[index] = {
            ...candidate,
            hideOnOpen: false,
          };
        }
        continue;
      }
      if (
        mutation.type === 'hide' &&
        (candidate.type === 'boost' ||
          candidate.type === 'restore' ||
          candidate.type === 'unhide')
      ) {
        if (candidateIsHideGroup) hasNewerHideGroup = true;
        if (candidateIsThumbsUpGroup) hasNewerThumbsUpGroup = true;
        continue;
      }
      if (
        candidate.dedupeKey === mutation.dedupeKey ||
        supersedesMutationType(mutation.type, candidate.type)
      ) {
        if (
          !previousAuthBlocked &&
          candidate.state === 'blocked' &&
          candidate.blockedStatus === 401
        ) {
          previousAuthBlocked = candidate;
        }
        if (mutation.type === 'thumbs_up' && candidate.type === 'thumbs_down') {
          clearedRejection = true;
        }
        if (mutation.type === 'unread' && candidate.type === 'open') {
          cancelledOpen = true;
        }
        spliceKeptAt(index);
        continue;
      }
      if (candidateIsHideGroup) hasNewerHideGroup = true;
      if (candidateIsThumbsUpGroup) hasNewerThumbsUpGroup = true;
    }

    const effectiveAuthSource =
      mutation.state === 'blocked' && mutation.blockedStatus === 401
        ? mutation
        : previousAuthBlocked;
    for (const rwIndex of rewrittenIndices) {
      kept[rwIndex] = withInheritedAuthBlock(
        kept[rwIndex],
        effectiveAuthSource,
      );
    }

    let nextMutation = withInheritedAuthBlock(mutation, previousAuthBlocked);
    if (
      mutation.type === 'thumbs_up' &&
      clearedRejection &&
      !nextMutation.clearedRejection
    ) {
      nextMutation = { ...nextMutation, clearedRejection: true };
    }
    if (
      mutation.type === 'unread' &&
      cancelledOpen &&
      !nextMutation.cancelledOpen
    ) {
      nextMutation = { ...nextMutation, cancelledOpen: true };
    }
    kept.push(nextMutation);
  }
  return orderMutations(kept);
}

export { isTransientHttpStatus, isTransientNetworkError, isTransientResponse };

function recoverLeasedMutation(
  mutation: OfflineMutation,
  now: number,
  leaseMs: number,
): OfflineMutation {
  if (
    mutation.state === 'processing' &&
    (mutation.processingAt ?? 0) + leaseMs <= now
  ) {
    return {
      ...mutation,
      state: 'pending',
      processingAt: undefined,
      nextAttemptAt: now,
      lastError: 'Recovered after an interrupted sync attempt',
    };
  }
  return mutation;
}

function withFailure(
  mutation: OfflineMutation,
  state: OfflineMutationState,
  error: string,
  status: number,
): OfflineMutation {
  return {
    ...mutation,
    state,
    processingAt: undefined,
    lastError: error,
    blockedStatus: status,
  };
}

export async function replayMutationBatch(
  mutations: OfflineMutation[],
  send: (mutation: OfflineMutation) => Promise<ReplayResponse>,
  options: ReplayBatchOptions = {},
): Promise<ReplayBatchResult> {
  const currentTime = options.now ?? Date.now();
  const leaseMs = options.processingLeaseMs ?? OUTBOX_PROCESSING_LEASE_MS;
  const recovered = orderMutations(
    mutations.map((mutation) =>
      recoverLeasedMutation(mutation, currentTime, leaseMs),
    ),
  );
  const byId = new Map(recovered.map((mutation) => [mutation.id, mutation]));
  const existingAuthBlock = recovered.find(isAuthBlockedMutation);
  if (existingAuthBlock) {
    return {
      updated: recovered,
      removedIds: [],
      synced: 0,
      retried: 0,
      blocked: recovered.filter((mutation) => mutation.state === 'blocked')
        .length,
      conflicts: recovered.filter((mutation) => mutation.state === 'conflict')
        .length,
      retainedSaves: 0,
      stopped: true,
      lastError: existingAuthBlock.lastError ?? 'Unauthorized',
    };
  }
  const maxMutations = options.maxMutations ?? Number.POSITIVE_INFINITY;
  const skipIds = options.skipMutationIds;
  const ready: OfflineMutation[] = [];

  const removedIds: string[] = [];
  let synced = 0;
  let retried = 0;
  let blocked = 0;
  let conflicts = 0;
  let retainedSaves = 0;
  let stopped = false;
  let lastError: string | null = null;

  for (const mutation of recovered) {
    if (ready.length >= maxMutations) break;
    if (skipIds?.has(mutation.id)) {
      continue;
    }
    if (mutation.state === 'processing' || isAuthBlockedMutation(mutation)) {
      stopped = true;
      break;
    }
    if (mutation.state !== 'pending') {
      continue;
    }
    if (
      mutation.nextAttemptAt > currentTime &&
      mutation.blockedStatus !== 404
    ) {
      stopped = true;
      break;
    }
    ready.push(mutation);
  }

  for (const mutation of ready) {
    byId.set(mutation.id, {
      ...mutation,
      state: 'processing',
      processingAt: currentTime,
    });

    let response: ReplayResponse;
    try {
      response = await send(mutation);
    } catch (error) {
      response = {
        ok: false,
        status: 0,
        error:
          error instanceof Error ? error.message : 'Network request failed',
      };
    }

    if (response.ok || (response.status >= 200 && response.status < 300)) {
      removedIds.push(mutation.id);
      synced += 1;
      continue;
    }

    if (response.status === 404) {
      if (mutation.type === 'save') {
        const attempts = mutation.attempts + 1;
        byId.set(mutation.id, {
          ...mutation,
          attempts,
          state: 'pending',
          processingAt: undefined,
          blockedStatus: 404,
          nextAttemptAt: currentTime + calculateRetryDelay(attempts),
          lastError: undefined,
        });
        retainedSaves += 1;
      } else {
        removedIds.push(mutation.id);
      }
      continue;
    }

    const error = response.error || `Sync failed with HTTP ${response.status}`;
    lastError = error;

    if (response.status === 409 || response.status === 412) {
      byId.set(
        mutation.id,
        withFailure(mutation, 'conflict', error, response.status),
      );
      conflicts += 1;
      continue;
    }

    if (isTransientResponse(response)) {
      const attempts = mutation.attempts + 1;
      byId.set(mutation.id, {
        ...mutation,
        attempts,
        state: 'pending',
        processingAt: undefined,
        nextAttemptAt: currentTime + calculateRetryDelay(attempts),
        lastError: error,
      });
      retried += 1;
      stopped = true;
      break;
    }

    byId.set(
      mutation.id,
      withFailure(mutation, 'blocked', error, response.status),
    );
    blocked += 1;

    // Authentication failures affect the whole queue. Do not send more
    // article identifiers until the caller has re-authenticated.
    if (response.status === 401 || response.status === 403) {
      stopped = true;
      break;
    }
  }

  const removedSet = new Set(removedIds);
  return {
    updated: orderMutations(
      [...byId.values()].filter((mutation) => !removedSet.has(mutation.id)),
    ),
    removedIds,
    synced,
    retried,
    blocked,
    conflicts,
    retainedSaves,
    stopped,
    lastError,
  };
}

export const OFFLINE_OUTBOX_CHANGE_EVENT = 'feed-me-maybe:outbox-change';

export interface OfflineOutboxChangeDetail {
  scope: string;
  pendingCount: number;
  blocked: boolean;
  needsSignIn: boolean;
}

function emitOutboxChange(scope: string, mutations: OfflineMutation[]): void {
  if (
    'ServiceWorkerGlobalScope' in globalThis ||
    typeof globalThis.dispatchEvent !== 'function' ||
    typeof CustomEvent === 'undefined'
  ) {
    return;
  }
  const pendingCount = mutations.filter(
    (mutation) =>
      mutation.state === 'pending' || mutation.state === 'processing',
  ).length;
  const blocked = mutations.some(
    (mutation) => mutation.state === 'blocked' || mutation.state === 'conflict',
  );
  const needsSignIn = mutations.some(
    (mutation) =>
      mutation.state === 'blocked' && mutation.blockedStatus === 401,
  );
  globalThis.dispatchEvent(
    new CustomEvent<OfflineOutboxChangeDetail>(OFFLINE_OUTBOX_CHANGE_EVENT, {
      detail: {
        scope,
        pendingCount,
        blocked,
        needsSignIn,
      },
    }),
  );
}

export function requeueBlockedMutations(
  mutations: OfflineMutation[],
  now = Date.now(),
): OfflineMutation[] {
  const conflictQueuedAt = Math.max(
    now,
    ...mutations
      .filter((mutation) => mutation.state === 'conflict')
      .map((mutation) => mutation.queuedAt + 1),
  );
  return mutations.map((mutation) =>
    mutation.state === 'blocked' || mutation.state === 'conflict'
      ? {
          ...mutation,
          ...(mutation.state === 'conflict'
            ? {
                ...(mutation.type !== 'open'
                  ? { idempotencyKey: createOfflineId('offline-idempotency') }
                  : {}),
                queuedAt: conflictQueuedAt,
              }
            : {}),
          attempts: 0,
          nextAttemptAt: now,
          state: 'pending',
          processingAt: undefined,
          lastError: undefined,
          blockedStatus: undefined,
        }
      : mutation,
  );
}

export function resetPendingMutations(
  mutations: OfflineMutation[],
  now = Date.now(),
): OfflineMutation[] {
  return mutations.map((mutation) =>
    mutation.state === 'pending' && mutation.nextAttemptAt > now
      ? {
          ...mutation,
          nextAttemptAt: now,
        }
      : mutation,
  );
}

export function isRecoverableStrandedReadingCheckpoint(
  mutation: OfflineMutation,
): boolean {
  return (
    mutation.type === 'reading_checkpoint' &&
    mutation.state === 'blocked' &&
    mutation.blockedStatus === 400 &&
    !mutation.recoveredCheckpoint400 &&
    Boolean(mutation.checkpoint) &&
    typeof mutation.checkpoint?.ratio === 'number' &&
    Number.isFinite(mutation.checkpoint.ratio) &&
    mutation.checkpoint.ratio >= 0 &&
    mutation.checkpoint.ratio <= 1
  );
}

export function requeueStrandedReadingCheckpoints(
  mutations: OfflineMutation[],
  now = Date.now(),
): OfflineMutation[] {
  return mutations.map((mutation) =>
    isRecoverableStrandedReadingCheckpoint(mutation)
      ? {
          ...mutation,
          attempts: 0,
          nextAttemptAt: now,
          state: 'pending',
          processingAt: undefined,
          lastError: undefined,
          blockedStatus: undefined,
          recoveredCheckpoint400: true,
        }
      : mutation,
  );
}

export function requeueUnauthorizedMutations(
  mutations: OfflineMutation[],
  now = Date.now(),
): OfflineMutation[] {
  return mutations.map((mutation) =>
    mutation.state === 'blocked' &&
    (mutation.blockedStatus === 401 || mutation.blockedStatus === 403)
      ? {
          ...mutation,
          attempts: 0,
          nextAttemptAt: now,
          state: 'pending',
          processingAt: undefined,
          lastError: undefined,
          blockedStatus: undefined,
        }
      : mutation,
  );
}

export function isOfflineQueueDrained(result: OfflineReplayResult): boolean {
  if (result.state === 'retrying' || result.nextAttemptAt !== null) {
    return false;
  }
  if (result.needsSignIn !== undefined) {
    return !result.needsSignIn;
  }
  if (result.state === 'blocked' && result.conflicts === 0) {
    return false;
  }
  return true;
}

export async function retryUnauthorizedMutations(
  userScope: string,
  now = Date.now(),
): Promise<OfflineMutation[]> {
  const generation = getClearGeneration();
  const scope = await resolveWritableScope(userScope, generation);
  if (!scope || generation !== getClearGeneration()) return [];
  const mutations = await getOfflineMutations(scope);
  const unauthorized = mutations.filter(
    (mutation) =>
      mutation.state === 'blocked' &&
      (mutation.blockedStatus === 401 || mutation.blockedStatus === 403),
  );
  if (unauthorized.length === 0) return [];
  const nextMutations = requeueUnauthorizedMutations(mutations, now);
  const requeued = nextMutations.filter(
    (mutation, index) => mutation !== mutations[index],
  );
  if (generation !== getClearGeneration()) return [];
  await putRecords('outbox', requeued);
  emitOutboxChange(scope, nextMutations);
  notifyOfflineOutboxChanged(scope);
  return requeued;
}

function normalizeVisibleArticleIds(value: string[] | undefined): string[] {
  if (!value) return [];
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const candidate of value.slice(0, 60)) {
    if (typeof candidate !== 'string') continue;
    const articleId = candidate.trim();
    if (!articleId || articleId.length > 200 || seen.has(articleId)) continue;
    seen.add(articleId);
    ids.push(articleId);
    if (ids.length === 30) break;
  }
  return ids;
}

function normalizeFeedbackArticleIds(value?: string[]): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const candidate of value) {
    if (typeof candidate !== 'string') continue;
    const articleId = candidate.trim();
    if (!articleId || articleId.length > 200 || seen.has(articleId)) continue;
    seen.add(articleId);
    ids.push(articleId);
  }
  return ids;
}

function buildMutation(
  scope: string,
  articleId: string,
  type: OfflineMutationType,
  sequence: number,
  queuedAt: number,
  visibleArticleIds?: string[],
  options: {
    hideOnOpen?: boolean;
    idempotencyKey?: string;
    blockedStatus?: number;
    lastError?: string;
    clearedRejection?: boolean;
    checkpoint?: OfflineReadingCheckpoint;
    feedbackArticleIds?: string[];
  } = {},
): OfflineMutation {
  const {
    hideOnOpen,
    idempotencyKey,
    blockedStatus,
    lastError,
    clearedRejection,
    checkpoint,
    feedbackArticleIds,
  } = options;
  const normalizedKey =
    typeof idempotencyKey === 'string' &&
    idempotencyKey.trim().length > 0 &&
    idempotencyKey.trim().length <= 180
      ? idempotencyKey.trim()
      : createOfflineId('offline-idempotency');
  const isBlocked = blockedStatus !== undefined;
  return {
    id: createOfflineId('offline-mutation'),
    idempotencyKey: normalizedKey,
    scope,
    articleId,
    type,
    ...(type === 'reading_checkpoint' && checkpoint ? { checkpoint } : {}),
    ...(type === 'open' && typeof hideOnOpen === 'boolean'
      ? { hideOnOpen }
      : {}),
    ...(type === 'thumbs_up' && clearedRejection
      ? { clearedRejection: true }
      : {}),
    ...(visibleArticleIds?.length ? { visibleArticleIds } : {}),
    ...(feedbackArticleIds !== undefined ? { feedbackArticleIds } : {}),
    dedupeKey: mutationDedupeKey(articleId, type),
    sequence,
    queuedAt,
    attempts: 0,
    nextAttemptAt: queuedAt,
    state: isBlocked ? 'blocked' : 'pending',
    ...(isBlocked
      ? {
          blockedStatus,
          lastError:
            lastError ??
            (blockedStatus === 401
              ? 'Unauthorized'
              : `Sync failed with HTTP ${blockedStatus}`),
        }
      : {}),
  };
}

let enqueueQueue: Promise<void> = Promise.resolve();

function serializeEnqueue<T>(operation: () => Promise<T>): Promise<T> {
  const result = enqueueQueue.then(operation, operation);
  enqueueQueue = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

const outboxQueues = new Map<string, Promise<void>>();

function serializeOutboxScope<T>(
  scope: string,
  operation: () => Promise<T>,
): Promise<T> {
  const previous = outboxQueues.get(scope) ?? Promise.resolve();
  const result = previous.then(operation, operation);
  const tail = result.then(
    () => undefined,
    () => undefined,
  );
  outboxQueues.set(scope, tail);
  void tail.finally(() => {
    if (outboxQueues.get(scope) === tail) {
      outboxQueues.delete(scope);
    }
  });
  return result;
}

function withOutboxLock<T>(
  scope: string,
  operation: () => Promise<T>,
): Promise<T> {
  return serializeOutboxScope(scope, () => {
    if (typeof navigator !== 'undefined' && navigator.locks) {
      return navigator.locks.request(
        `feed-me-maybe-outbox:${scope}`,
        operation,
      );
    }
    return operation();
  });
}

async function getScopedMutations(scope: string): Promise<OfflineMutation[]> {
  const records = await getAllRecords<OfflineMutation>('outbox');
  return records.filter((mutation) => mutation.scope === scope);
}

export function buildInteractionRequest(
  mutation: OfflineMutation,
  stateHistoryAnchor?: string | null,
): RequestInit & { credentials: 'include' } {
  const trimmedAnchor =
    typeof stateHistoryAnchor === 'string' && stateHistoryAnchor.trim()
      ? stateHistoryAnchor.trim()
      : null;
  return {
    method: 'POST',
    credentials: 'include',
    headers: {
      'Content-Type': 'application/json',
      'X-Offline-Mutation-Id': mutation.id,
      'X-Offline-Idempotency-Key': mutation.idempotencyKey,
      'X-Offline-Protocol': OFFLINE_CACHE_VERSION,
      'X-Offline-Queued-At': String(mutation.queuedAt),
      ...(trimmedAnchor ? { 'X-Offline-State-Anchor': trimmedAnchor } : {}),
    },
    body: JSON.stringify({
      articleId: mutation.articleId,
      type: mutation.type,
      queuedAt: mutation.queuedAt,
      ...(mutation.type === 'reading_checkpoint' && mutation.checkpoint
        ? {
            ratio: mutation.checkpoint.ratio,
            headingId: mutation.checkpoint.headingId,
            headingText: mutation.checkpoint.headingText,
            updatedAt: mutation.checkpoint.updatedAt,
          }
        : {}),
      ...(mutation.type === 'open' && typeof mutation.hideOnOpen === 'boolean'
        ? { hideOnOpen: mutation.hideOnOpen }
        : {}),
      ...(mutation.visibleArticleIds?.length
        ? { visibleArticleIds: mutation.visibleArticleIds }
        : {}),
      ...(Array.isArray(mutation.feedbackArticleIds)
        ? { feedbackArticleIds: mutation.feedbackArticleIds }
        : {}),
    }),
  };
}

export interface OfflineMutationInput {
  articleId: string;
  type: OfflineMutationType;
  checkpoint?: OfflineReadingCheckpoint;
  idempotencyKey?: string;
  queuedAt?: number;
  visibleArticleIds?: string[];
  feedbackArticleIds?: string[];
  hideOnOpen?: boolean;
  articleSnapshot?: OfflineArticle;
  blockedStatus?: number;
  lastError?: string;
}

export async function enqueueOfflineMutations(
  userScope: string,
  inputs: ReadonlyArray<OfflineMutationInput>,
): Promise<OfflineMutation[]> {
  if (inputs.length === 0) return [];
  const generation = getClearGeneration();
  return serializeEnqueue(async () => {
    const scope = await resolveWritableScope(userScope, generation);
    const needsDefaultHideOnOpen = inputs.some(
      (input) => input.type === 'open' && input.hideOnOpen === undefined,
    );
    const defaultHideOnOpen =
      scope && needsDefaultHideOnOpen
        ? (await getOfflineGlobalSettings(scope)).hideOnOpen
        : undefined;

    const normalizedInputs = inputs.map((input) => {
      const articleId = input.articleId.trim();
      if (!articleId) throw new Error('An article id is required');
      const effectiveHideOnOpen =
        input.type === 'open'
          ? (input.hideOnOpen ?? defaultHideOnOpen)
          : input.hideOnOpen;
      return {
        articleId,
        type: input.type,
        checkpoint: input.checkpoint,
        idempotencyKey: input.idempotencyKey,
        queuedAt: input.queuedAt,
        visibleArticleIds: normalizeVisibleArticleIds(input.visibleArticleIds),
        feedbackArticleIds: normalizeFeedbackArticleIds(
          input.feedbackArticleIds,
        ),
        hideOnOpen: effectiveHideOnOpen,
        articleSnapshot: input.articleSnapshot,
        blockedStatus: input.blockedStatus,
        lastError: input.lastError,
      };
    });

    const buildInertBatch = () => {
      const inertScope = normalizeOfflineScope(userScope);
      return normalizedInputs.map((item, index) =>
        buildMutation(
          inertScope,
          item.articleId,
          item.type,
          index + 1,
          item.queuedAt ?? Date.now(),
          item.visibleArticleIds,
          {
            hideOnOpen: item.hideOnOpen,
            idempotencyKey: item.idempotencyKey,
            blockedStatus: item.blockedStatus,
            lastError: item.lastError,
            checkpoint: item.checkpoint,
            feedbackArticleIds: item.feedbackArticleIds,
          },
        ),
      );
    };

    if (!scope || generation !== getClearGeneration()) {
      return buildInertBatch();
    }

    const lockedResult = await withOutboxLock(scope, async () => {
      const fenced = await runFencedScopeWrite(
        scope,
        generation,
        async (writableScope) => {
          const existing = await getScopedMutations(writableScope);
          const existingById = new Map(existing.map((item) => [item.id, item]));
          let nextSequence = Math.max(
            Number(
              (await getMetaValue(`outbox-sequence:${writableScope}`)) || 0,
            ),
            0,
            ...existing.map((mutation) => mutation.sequence),
          );
          if (generation !== getClearGeneration()) {
            return null;
          }
          const rejectedByArticleId = new Map<string, boolean>();
          if (normalizedInputs.some((item) => item.type === 'thumbs_up')) {
            const cachedRecords =
              await getAllRecords<CachedArticle>('articles');
            if (generation !== getClearGeneration()) {
              return null;
            }
            for (const record of cachedRecords) {
              if (
                record.scope === writableScope &&
                record.cacheVersion === OFFLINE_CACHE_VERSION
              ) {
                rejectedByArticleId.set(
                  record.id,
                  Boolean(record.thumbs_down || record.rejected),
                );
              }
            }
            for (const item of normalizedInputs) {
              if (
                !rejectedByArticleId.has(item.articleId) &&
                item.articleSnapshot
              ) {
                rejectedByArticleId.set(
                  item.articleId,
                  Boolean(
                    item.articleSnapshot.thumbs_down ||
                    item.articleSnapshot.rejected,
                  ),
                );
              }
            }
            for (const prior of orderMutations(existing)) {
              if (prior.type === 'thumbs_down') {
                rejectedByArticleId.set(prior.articleId, true);
              } else if (
                prior.type === 'thumbs_up' ||
                prior.type === 'boost' ||
                prior.type === 'restore' ||
                prior.type === 'unhide'
              ) {
                rejectedByArticleId.set(prior.articleId, false);
              }
            }
          }
          const latestQueuedAtByArticle = new Map<string, number>();
          for (const item of existing) {
            latestQueuedAtByArticle.set(
              item.articleId,
              Math.max(
                latestQueuedAtByArticle.get(item.articleId) ?? 0,
                item.queuedAt,
              ),
            );
          }
          const batchBuilt: OfflineMutation[] = [];
          for (const item of normalizedInputs) {
            nextSequence += 1;
            const latestArticleQueuedAt =
              latestQueuedAtByArticle.get(item.articleId) ?? 0;
            const queuedAt =
              item.queuedAt ?? Math.max(Date.now(), latestArticleQueuedAt);
            latestQueuedAtByArticle.set(
              item.articleId,
              Math.max(latestArticleQueuedAt, queuedAt),
            );
            const clearedRejection =
              item.type === 'thumbs_up' &&
              rejectedByArticleId.get(item.articleId) === true;
            if (item.type === 'thumbs_down') {
              rejectedByArticleId.set(item.articleId, true);
            } else if (
              item.type === 'thumbs_up' ||
              item.type === 'boost' ||
              item.type === 'restore' ||
              item.type === 'unhide'
            ) {
              rejectedByArticleId.set(item.articleId, false);
            }
            batchBuilt.push(
              buildMutation(
                writableScope,
                item.articleId,
                item.type,
                nextSequence,
                queuedAt,
                item.visibleArticleIds,
                {
                  hideOnOpen: item.hideOnOpen,
                  idempotencyKey: item.idempotencyKey,
                  blockedStatus: item.blockedStatus,
                  lastError: item.lastError,
                  clearedRejection,
                  checkpoint: item.checkpoint,
                  feedbackArticleIds: item.feedbackArticleIds,
                },
              ),
            );
          }
          const activeBoostArticleIds = new Set<string>();
          for (const prior of orderMutations(existing)) {
            if (prior.type === 'boost') {
              activeBoostArticleIds.add(prior.articleId);
            } else if (
              prior.dedupeKey === mutationDedupeKey(prior.articleId, 'boost') ||
              supersedesMutationType(prior.type, 'boost')
            ) {
              activeBoostArticleIds.delete(prior.articleId);
            }
          }
          const cachedArticleMutations = normalizedInputs.map(
            (
              { articleId, type, hideOnOpen, articleSnapshot, checkpoint },
              index,
            ) => {
              const outboxSequence = batchBuilt[index]?.sequence;
              if (type === 'boost') {
                activeBoostArticleIds.add(articleId);
                return {
                  articleId,
                  type,
                  hideOnOpen,
                  fallbackArticle: articleSnapshot,
                  ...(outboxSequence !== undefined ? { outboxSequence } : {}),
                };
              }
              const supersededBoost =
                type === 'unthumbs_up'
                  ? activeBoostArticleIds.delete(articleId)
                  : false;
              if (
                type !== 'unthumbs_up' &&
                (mutationDedupeKey(articleId, type) ===
                  mutationDedupeKey(articleId, 'boost') ||
                  supersedesMutationType(type, 'boost'))
              ) {
                activeBoostArticleIds.delete(articleId);
              }
              return {
                articleId,
                type,
                hideOnOpen,
                checkpoint,
                fallbackArticle: articleSnapshot,
                ...(supersededBoost ? { restorePreBoost: true } : {}),
                ...(outboxSequence !== undefined ? { outboxSequence } : {}),
              };
            },
          );
          const coalesced = coalesceMutations([...existing, ...batchBuilt]);
          const nextKeys = new Set(coalesced.map((item) => item.id));
          const removed = existing
            .filter((item) => !nextKeys.has(item.id))
            .map((item) => item.id);
          const recordsToWrite = coalesced.filter(
            (item) => existingById.get(item.id) !== item,
          );

          if (generation !== getClearGeneration()) {
            return null;
          }
          const protectedArticleKeys = new Set(
            batchBuilt.map((item) => scopedKey(writableScope, item.articleId)),
          );
          await withQuotaRecovery(
            () =>
              commitOutboxBatch(
                recordsToWrite,
                removed,
                `outbox-sequence:${writableScope}`,
                nextSequence,
              ),
            (pass) =>
              evictCachedDataForQuota(writableScope, pass, {
                expectedGeneration: generation,
                protectedArticleKeys,
              }),
          );
          return {
            built: batchBuilt,
            next: coalesced,
            hasAuthBlock: coalesced.some(isAuthBlockedMutation),
            cachedArticleMutations,
          };
        },
      );
      if (!fenced.ok || !fenced.value) {
        return null;
      }
      try {
        await applyMutationsToCachedArticles(
          scope,
          fenced.value.cachedArticleMutations,
          generation,
        );
      } catch {
        // Cache mirroring is non-fatal after the outbox commit succeeds.
      }
      return fenced.value;
    });

    if (!lockedResult || generation !== getClearGeneration()) {
      return buildInertBatch();
    }

    emitOutboxChange(scope, lockedResult.next);
    notifyOfflineOutboxChanged(scope);
    if (!lockedResult.hasAuthBlock) {
      void requestOfflineBackgroundSync(scope);
    }
    return lockedResult.built;
  });
}

export async function enqueueOfflineMutation(
  userScope: string,
  input: OfflineMutationInput,
): Promise<OfflineMutation> {
  const [mutation] = await enqueueOfflineMutations(userScope, [input]);
  return mutation;
}

async function mutateScopedOutbox<T>(
  userScope: string,
  fallback: T,
  mutate: (
    existing: OfflineMutation[],
    generation: number,
    writableScope: string,
  ) => Promise<{
    value: T;
    nextMutations: OfflineMutation[];
    afterFence?: () => Promise<void>;
  } | null>,
): Promise<T> {
  const generation = getClearGeneration();
  return serializeEnqueue(async () => {
    const scope = await resolveWritableScope(userScope, generation);
    if (!scope || generation !== getClearGeneration()) return fallback;
    const lockedResult = await withOutboxLock(scope, async () => {
      const fenced = await runFencedScopeWrite(
        scope,
        generation,
        async (writableScope) => {
          const existing = await getScopedMutations(writableScope);
          if (generation !== getClearGeneration()) return null;
          return mutate(existing, generation, writableScope);
        },
      );
      if (!fenced.ok || !fenced.value) return null;
      if (fenced.value.afterFence) {
        if (generation !== getClearGeneration()) return null;
        await fenced.value.afterFence();
        if (generation !== getClearGeneration()) return null;
      }
      return fenced.value;
    });
    if (!lockedResult || generation !== getClearGeneration()) return fallback;
    emitOutboxChange(scope, lockedResult.nextMutations);
    notifyOfflineOutboxChanged(scope);
    return lockedResult.value;
  });
}

async function removeScopedOutboxMutations(
  userScope: string,
  shouldRemove: (mutation: OfflineMutation) => boolean,
): Promise<string[]> {
  return mutateScopedOutbox(userScope, [], async (existing, generation) => {
    const removedIds = existing
      .filter(shouldRemove)
      .map((mutation) => mutation.id);
    if (removedIds.length === 0 || generation !== getClearGeneration()) {
      return null;
    }
    const removedSet = new Set(removedIds);
    await replaceRecords('outbox', [], removedIds);
    return {
      value: removedIds,
      nextMutations: existing.filter(
        (mutation) => !removedSet.has(mutation.id),
      ),
    };
  });
}

export async function clearSupersededOfflineMutationsBatch(
  userScope: string,
  targets: ReadonlyArray<{
    articleId: string;
    type: OfflineMutationType;
  }>,
): Promise<string[]> {
  if (targets.length === 0) return [];
  const targetsByArticle = new Map<
    string,
    Array<{
      type: OfflineMutationType;
      dedupeKey: string;
      preservesOpenOnVisibility: boolean;
    }>
  >();
  for (const target of targets) {
    const normalizedArticleId = target.articleId.trim();
    if (!normalizedArticleId) continue;
    const normalizedTarget = {
      type: target.type,
      dedupeKey: mutationDedupeKey(normalizedArticleId, target.type),
      preservesOpenOnVisibility:
        target.type === 'hide' ||
        target.type === 'unhide' ||
        target.type === 'restore',
    };
    const articleTargets = targetsByArticle.get(normalizedArticleId);
    if (articleTargets) {
      articleTargets.push(normalizedTarget);
    } else {
      targetsByArticle.set(normalizedArticleId, [normalizedTarget]);
    }
  }
  if (targetsByArticle.size === 0) return [];

  return mutateScopedOutbox(
    userScope,
    [],
    async (existing, generation, writableScope) => {
      const removedIds: string[] = [];
      const rewrittenById = new Map<string, OfflineMutation>();
      const restorePreBoostArticleIds = new Set<string>();

      for (const mutation of existing) {
        if (mutation.state === 'processing') continue;
        const articleTargets = targetsByArticle.get(mutation.articleId);
        if (!articleTargets) continue;

        let current = mutation;
        let wasRewritten = false;
        let wasRemoved = false;

        for (const target of articleTargets) {
          if (target.preservesOpenOnVisibility && current.type === 'open') {
            if (current.hideOnOpen !== false) {
              current = {
                ...current,
                hideOnOpen: false,
              };
              wasRewritten = true;
            }
            continue;
          }
          if (
            current.dedupeKey === target.dedupeKey ||
            supersedesMutationType(target.type, current.type)
          ) {
            wasRemoved = true;
            removedIds.push(mutation.id);
            if (target.type === 'unthumbs_up' && current.type === 'boost') {
              restorePreBoostArticleIds.add(mutation.articleId);
            }
            break;
          }
        }

        if (!wasRemoved && wasRewritten) {
          rewrittenById.set(mutation.id, current);
        }
      }

      const rewrittenMutations = [...rewrittenById.values()];
      if (
        (removedIds.length === 0 && rewrittenMutations.length === 0) ||
        generation !== getClearGeneration()
      ) {
        return null;
      }
      const removedSet = new Set(removedIds);
      await replaceRecords('outbox', rewrittenMutations, removedIds);
      const restorePreBoostMutations =
        restorePreBoostArticleIds.size > 0
          ? [...restorePreBoostArticleIds].map((articleId) => ({
              articleId,
              type: 'unthumbs_up' as const,
              restorePreBoost: true,
            }))
          : [];
      return {
        value: removedIds,
        nextMutations: existing
          .filter((mutation) => !removedSet.has(mutation.id))
          .map((mutation) => rewrittenById.get(mutation.id) ?? mutation),
        ...(restorePreBoostMutations.length > 0
          ? {
              afterFence: async () => {
                try {
                  await applyMutationsToCachedArticles(
                    writableScope,
                    restorePreBoostMutations,
                    generation,
                  );
                } catch {
                  // Cache mirroring is non-fatal after the outbox commit succeeds.
                }
              },
            }
          : {}),
      };
    },
  );
}

export async function clearSupersededOfflineMutations(
  userScope: string,
  articleId: string,
  incomingType: OfflineMutationType,
): Promise<string[]> {
  return clearSupersededOfflineMutationsBatch(userScope, [
    { articleId, type: incomingType },
  ]);
}

export async function resetPendingOfflineMutations(
  userScope: string,
  now = Date.now(),
): Promise<number> {
  return mutateScopedOutbox(userScope, 0, async (existing, generation) => {
    const nextMutations = resetPendingMutations(existing, now);
    const reset = nextMutations.filter(
      (mutation, index) => mutation !== existing[index],
    );
    if (reset.length === 0 || generation !== getClearGeneration()) {
      return null;
    }
    await putRecords('outbox', reset);
    return { value: reset.length, nextMutations };
  });
}

export async function removeOfflineMutationsForArticles(
  userScope: string,
  articleIds: string[],
): Promise<number> {
  const targetIds = new Set(
    articleIds
      .filter((id): id is string => typeof id === 'string')
      .map((id) => id.trim())
      .filter(Boolean),
  );
  if (targetIds.size === 0) return 0;
  const removedIds = await removeScopedOutboxMutations(userScope, (mutation) =>
    targetIds.has(mutation.articleId),
  );
  return removedIds.length;
}

export async function getOfflineMutations(
  userScope: string,
): Promise<OfflineMutation[]> {
  const scope = normalizeOfflineScope(userScope);
  return orderMutations(await getScopedMutations(scope));
}

export async function replayOfflineMutations(
  userScope: string,
  options: {
    fetchImpl?: typeof fetch;
    now?: number;
    maxMutations?: number;
    resumeUnauthorized?: boolean;
    retryUnauthorized?: boolean;
    skipMutationIds?: Iterable<string>;
  } = {},
): Promise<OfflineReplayResult> {
  const generation = getClearGeneration();
  const scope = normalizeOfflineScope(userScope);
  return replayScopedMutations(scope, options, generation);
}

function parseReplayedAfterState(
  raw: unknown,
): OfflineReplayedAfterState | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return undefined;
  }
  const record = raw as Record<string, unknown>;
  if (
    typeof record.read !== 'boolean' ||
    typeof record.saved !== 'boolean' ||
    typeof record.hidden !== 'boolean' ||
    typeof record.thumbsUp !== 'boolean' ||
    typeof record.thumbsDown !== 'boolean'
  ) {
    return undefined;
  }
  return {
    read: record.read,
    ...(record.readAt === null || typeof record.readAt === 'number'
      ? { readAt: record.readAt }
      : {}),
    saved: record.saved,
    ...(record.savedAt === null || typeof record.savedAt === 'number'
      ? { savedAt: record.savedAt }
      : {}),
    hidden: record.hidden,
    thumbsUp: record.thumbsUp,
    ...(typeof record.boosted === 'boolean' ? { boosted: record.boosted } : {}),
    thumbsDown: record.thumbsDown,
    ...(typeof record.rejected === 'boolean'
      ? { rejected: record.rejected }
      : {}),
  };
}

function emptyIdleReplayResult(): OfflineReplayResult {
  return {
    state: 'idle',
    needsSignIn: false,
    synced: 0,
    retried: 0,
    blocked: 0,
    conflicts: 0,
    remaining: 0,
    nextAttemptAt: null,
    lastError: null,
  };
}

async function replayScopedMutations(
  scope: string,
  options: {
    fetchImpl?: typeof fetch;
    now?: number;
    maxMutations?: number;
    resumeUnauthorized?: boolean;
    retryUnauthorized?: boolean;
    skipMutationIds?: Iterable<string>;
  },
  generation: number,
): Promise<OfflineReplayResult> {
  const writableScope = await resolveWritableScope(scope, generation);
  if (!writableScope || generation !== getClearGeneration()) {
    return emptyIdleReplayResult();
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  let remainingBudget = options.maxMutations ?? Number.POSITIVE_INFINITY;
  let synced = 0;
  let retried = 0;
  let blocked = 0;
  let conflicts = 0;
  let newlyRetainedSaves = 0;
  let rollbackDetected = false;
  let lastError: string | null = null;
  const attempted404SaveIds = new Set<string>(options.skipMutationIds);
  const shouldResumeUnauthorized = Boolean(
    options.resumeUnauthorized || options.retryUnauthorized,
  );
  let pendingAuthResume = shouldResumeUnauthorized;
  let pendingCheckpoint400Recovery = true;

  while (remainingBudget > 0) {
    if (generation !== getClearGeneration()) {
      return emptyIdleReplayResult();
    }
    const iterationOutcome = await withOutboxLock(scope, async () => {
      if (generation !== getClearGeneration()) {
        return { kind: 'aborted' as const };
      }
      const all = await getOfflineMutations(scope);
      const currentTime = options.now ?? Date.now();
      let candidates = pendingAuthResume
        ? requeueUnauthorizedMutations(all, currentTime)
        : all;
      pendingAuthResume = false;
      if (pendingCheckpoint400Recovery) {
        candidates = requeueStrandedReadingCheckpoints(candidates, currentTime);
        pendingCheckpoint400Recovery = false;
      }
      const replayedByMutationId = new Map<
        string,
        {
          articleId: string;
          type: OfflineMutationType;
          after?: OfflineReplayedAfterState;
        }
      >();
      const result = await replayMutationBatch(
        candidates,
        async (mutation) => {
          try {
            const storedAnchor = await getServerStateAnchor(scope);
            const requestInit = buildInteractionRequest(mutation, storedAnchor);
            const response = await fetchImpl('/api/interactions', {
              ...requestInit,
              signal: AbortSignal.timeout(15_000),
            });
            let parsedError: string | undefined;
            let parsedAfter: OfflineReplayedAfterState | undefined;
            const rawText = await response.text().catch(() => '');
            if (rawText) {
              try {
                const parsed = JSON.parse(rawText) as {
                  error?: unknown;
                  previousServerStateAt?: unknown;
                  serverStateAt?: unknown;
                  previousServerRevision?: unknown;
                  serverRevision?: unknown;
                  stateLineageId?: unknown;
                  previousStateHistoryAnchor?: unknown;
                  stateHistoryAnchor?: unknown;
                  stateAnchorPresent?: unknown;
                  changes?: unknown;
                };
                const prevWatermark =
                  typeof parsed.previousServerStateAt === 'number'
                    ? parsed.previousServerStateAt
                    : undefined;
                const nextWatermark =
                  typeof parsed.serverStateAt === 'number'
                    ? parsed.serverStateAt
                    : undefined;
                const hasStateMeta =
                  prevWatermark !== undefined ||
                  nextWatermark !== undefined ||
                  typeof parsed.serverRevision === 'number' ||
                  typeof parsed.stateAnchorPresent === 'boolean' ||
                  typeof parsed.stateLineageId === 'string';
                if (hasStateMeta && generation === getClearGeneration()) {
                  const detected = await recordServerMutationWatermark(
                    scope,
                    prevWatermark,
                    nextWatermark,
                    generation,
                    {
                      ...(typeof parsed.previousServerRevision === 'number'
                        ? {
                            previousServerRevision:
                              parsed.previousServerRevision,
                          }
                        : {}),
                      ...(typeof parsed.serverRevision === 'number'
                        ? { serverRevision: parsed.serverRevision }
                        : {}),
                      ...(typeof parsed.stateLineageId === 'string' ||
                      parsed.stateLineageId === null
                        ? { stateLineageId: parsed.stateLineageId }
                        : {}),
                      ...('previousStateHistoryAnchor' in parsed &&
                      (typeof parsed.previousStateHistoryAnchor === 'string' ||
                        parsed.previousStateHistoryAnchor === null)
                        ? {
                            previousStateHistoryAnchor:
                              parsed.previousStateHistoryAnchor,
                          }
                        : {}),
                      ...('stateHistoryAnchor' in parsed &&
                      (typeof parsed.stateHistoryAnchor === 'string' ||
                        parsed.stateHistoryAnchor === null)
                        ? { stateHistoryAnchor: parsed.stateHistoryAnchor }
                        : {}),
                      ...(typeof parsed.stateAnchorPresent === 'boolean'
                        ? { stateAnchorPresent: parsed.stateAnchorPresent }
                        : {}),
                    },
                  );
                  if (detected) rollbackDetected = true;
                }
                if (response.ok && Array.isArray(parsed.changes)) {
                  const matchingChange =
                    parsed.changes.find(
                      (
                        entry,
                      ): entry is { articleId?: unknown; after?: unknown } =>
                        Boolean(
                          entry &&
                          typeof entry === 'object' &&
                          (entry as { articleId?: unknown }).articleId ===
                            mutation.articleId,
                        ),
                    ) ??
                    (parsed.changes[0] as
                      { articleId?: unknown; after?: unknown } | undefined);
                  parsedAfter = parseReplayedAfterState(matchingChange?.after);
                }
                if (!response.ok && typeof parsed.error === 'string') {
                  parsedError = parsed.error;
                }
              } catch {
                // Non-JSON response body (e.g. plain-text 404 or gateway error).
              }
            }
            if (
              response.ok ||
              (response.status >= 200 && response.status < 300)
            ) {
              replayedByMutationId.set(mutation.id, {
                articleId: mutation.articleId,
                type: mutation.type,
                ...(parsedAfter ? { after: parsedAfter } : {}),
              });
            }
            return {
              ok: response.ok,
              status: response.status,
              error: response.ok
                ? undefined
                : (parsedError ?? (rawText || undefined)),
            };
          } catch (error) {
            return {
              ok: false,
              status: 0,
              error:
                error instanceof Error
                  ? error.message
                  : 'Network request failed',
            };
          }
        },
        {
          now: currentTime,
          maxMutations: 1,
          skipMutationIds: attempted404SaveIds,
        },
      );

      const original = new Map(all.map((mutation) => [mutation.id, mutation]));
      const updatedToSettle = result.updated.filter(
        (mutation) => original.get(mutation.id) !== mutation,
      );
      let iterationNewlyRetainedSaves = 0;
      for (const updated of result.updated) {
        if (updated.type === 'save' && updated.blockedStatus === 404) {
          attempted404SaveIds.add(updated.id);
          if (original.get(updated.id)?.blockedStatus !== 404) {
            iterationNewlyRetainedSaves += 1;
          }
        }
      }
      const settled = await runFencedScopeWrite(
        scope,
        generation,
        async (writableScope) => {
          await settleOutboxReplay(updatedToSettle, result.removedIds);
          if (
            iterationNewlyRetainedSaves > 0 &&
            generation === getClearGeneration()
          ) {
            await putMetaValue(`save-404-rollback:${writableScope}`, 1);
          }
          if (result.synced > 0 && generation === getClearGeneration()) {
            await putMetaValue(
              `outbox-last-synced:${writableScope}`,
              currentTime,
            );
          }
        },
      );
      if (!settled.ok) {
        return { kind: 'aborted' as const };
      }

      const settledReplayed: Array<{
        articleId: string;
        type: OfflineMutationType;
        after?: OfflineReplayedAfterState;
      }> = [];
      for (const removedId of result.removedIds) {
        const replayed = replayedByMutationId.get(removedId);
        if (replayed) {
          settledReplayed.push(replayed);
          continue;
        }
        const removedMutation = original.get(removedId);
        if (removedMutation?.type === 'boost') {
          settledReplayed.push({
            articleId: removedMutation.articleId,
            type: removedMutation.type,
          });
        }
      }
      if (settledReplayed.length > 0) {
        await reconcileReplayedOfflineMutations(
          scope,
          settledReplayed,
          generation,
        );
        if (generation !== getClearGeneration()) {
          return { kind: 'aborted' as const };
        }
      }

      newlyRetainedSaves += iterationNewlyRetainedSaves;
      synced += result.synced;
      retried += result.retried;
      blocked += result.blocked;
      conflicts += result.conflicts;
      if (result.lastError) {
        lastError = result.lastError;
      }

      const attempted =
        result.removedIds.length +
        result.retried +
        result.blocked +
        result.conflicts +
        result.retainedSaves;
      if (options.maxMutations !== undefined) {
        remainingBudget -= attempted;
      }
      if (result.stopped || attempted === 0 || remainingBudget <= 0) {
        return { kind: 'done' as const };
      }

      const afterBatch = await getOfflineMutations(scope);
      const checkTime = options.now ?? Date.now();
      const firstPending = afterBatch.find(
        (mutation) =>
          !attempted404SaveIds.has(mutation.id) &&
          (mutation.state === 'pending' || mutation.state === 'processing'),
      );
      if (
        !firstPending ||
        firstPending.state !== 'pending' ||
        (firstPending.nextAttemptAt > checkTime &&
          firstPending.blockedStatus !== 404)
      ) {
        return { kind: 'done' as const };
      }
      return { kind: 'continue' as const };
    });

    if (iterationOutcome.kind === 'aborted') {
      return emptyIdleReplayResult();
    }
    if (iterationOutcome.kind === 'done') {
      break;
    }
  }

  const finalized = await withOutboxLock(scope, () =>
    runFencedScopeWrite(scope, generation, async (writableScope) =>
      getOfflineMutations(writableScope),
    ),
  );
  if (!finalized.ok) {
    return emptyIdleReplayResult();
  }
  if (newlyRetainedSaves > 0) {
    rollbackDetected = true;
  }
  const remaining = finalized.value;
  const hasAuthBlock = remaining.some(isAuthBlockedMutation);
  const needsSignIn = remaining.some(
    (mutation) =>
      mutation.state === 'blocked' && mutation.blockedStatus === 401,
  );
  const hasBlockedOrConflict = remaining.some(
    (mutation) => mutation.state === 'blocked' || mutation.state === 'conflict',
  );
  const activePending = remaining.filter(
    (mutation) =>
      (mutation.state === 'pending' && mutation.blockedStatus !== 404) ||
      mutation.state === 'processing',
  );
  const nextAttemptAt = hasAuthBlock
    ? null
    : (activePending
        .filter((mutation) => mutation.state === 'pending')
        .map((mutation) => mutation.nextAttemptAt)
        .sort((a, b) => a - b)[0] ?? null);

  let state: OfflineSyncStatus['state'] = 'idle';
  if (hasAuthBlock) {
    state = 'blocked';
  } else if (retried > 0 || activePending.length > 0) {
    state = 'retrying';
  } else if (hasBlockedOrConflict || blocked > 0 || conflicts > 0) {
    state = 'blocked';
  } else if (synced > 0) {
    state = 'idle';
  }

  emitOutboxChange(scope, remaining);
  notifyOfflineOutboxChanged(scope);
  return {
    state,
    needsSignIn,
    ...(rollbackDetected ? { rollbackDetected: true } : {}),
    synced,
    retried,
    blocked,
    conflicts,
    remaining: remaining.length,
    nextAttemptAt,
    lastError,
  };
}

function isDismissableBlockedMutation(mutation: OfflineMutation): boolean {
  return (
    mutation.state === 'conflict' ||
    (mutation.state === 'blocked' && mutation.blockedStatus !== 401)
  );
}

const SNAPSHOT_REFRESH_THROTTLE_MS = 5 * 60 * 1_000;
const snapshotRefreshState = new Map<
  string,
  { lastRefreshedAt: number; inFlight?: Promise<boolean> }
>();

export interface OutboxDismissedDetail {
  scope: string;
  dismissed: number;
  refreshed: boolean;
}

const outboxDismissedListeners = new Set<
  (detail: OutboxDismissedDetail) => void
>();

export function onOutboxDismissed(
  listener: (detail: OutboxDismissedDetail) => void,
): () => void {
  outboxDismissedListeners.add(listener);
  return () => {
    outboxDismissedListeners.delete(listener);
  };
}

export function getSnapshotRefreshInFlight(
  userScope: string,
): Promise<boolean> | undefined {
  return snapshotRefreshState.get(normalizeOfflineScope(userScope))?.inFlight;
}

export function refreshCachedSnapshot(
  userScope: string,
  options: { force?: boolean; fetchImpl?: typeof fetch } = {},
): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return Promise.resolve(false);
  }
  const scope = normalizeOfflineScope(userScope);
  const entry = snapshotRefreshState.get(scope) ?? { lastRefreshedAt: 0 };
  snapshotRefreshState.set(scope, entry);
  const now = Date.now();

  if (
    !options.force &&
    (entry.inFlight ||
      now - entry.lastRefreshedAt < SNAPSHOT_REFRESH_THROTTLE_MS)
  ) {
    return entry.inFlight ?? Promise.resolve(false);
  }

  const run = async (): Promise<boolean> => {
    const ok = await refreshOfflineArticleBodies(
      scope,
      options.fetchImpl,
    ).catch(() => false);
    if (ok) {
      entry.lastRefreshedAt = Date.now();
    }
    return ok;
  };

  const next = entry.inFlight ? entry.inFlight.then(run, run) : run();
  const tracked = next.finally(() => {
    if (entry.inFlight === tracked) {
      entry.inFlight = undefined;
    }
  });
  entry.inFlight = tracked;
  return tracked;
}

export async function retryBlockedOfflineMutations(
  userScope: string,
  options: { fetchImpl?: typeof fetch; now?: number } = {},
): Promise<OfflineReplayResult> {
  const generation = getClearGeneration();
  const scope = await resolveWritableScope(userScope, generation);
  if (!scope || generation !== getClearGeneration()) {
    return emptyIdleReplayResult();
  }
  const now = options.now ?? Date.now();
  const canProceed = await withOutboxLock(scope, async () => {
    const fenced = await runFencedScopeWrite(
      scope,
      generation,
      async (writableScope) => {
        const mutations = await getOfflineMutations(writableScope);
        const nextMutations = requeueBlockedMutations(mutations, now);
        const requeued = nextMutations.filter(
          (mutation, index) => mutation !== mutations[index],
        );
        if (generation !== getClearGeneration()) return null;
        if (requeued.length > 0) {
          await putRecords('outbox', requeued);
        }
        return { requeued, nextMutations };
      },
    );
    if (!fenced.ok || !fenced.value) return false;
    if (fenced.value.requeued.length > 0) {
      await applyMutationsToCachedArticles(
        scope,
        fenced.value.requeued.map((mutation) => ({
          articleId: mutation.articleId,
          type: mutation.type,
          ...(typeof mutation.hideOnOpen === 'boolean'
            ? { hideOnOpen: mutation.hideOnOpen }
            : {}),
          ...(mutation.checkpoint ? { checkpoint: mutation.checkpoint } : {}),
        })),
        generation,
      );
      if (generation !== getClearGeneration()) return false;
      emitOutboxChange(scope, fenced.value.nextMutations);
    }
    return true;
  });
  if (!canProceed || generation !== getClearGeneration()) {
    return emptyIdleReplayResult();
  }
  const result = await replayScopedMutations(
    scope,
    { ...options, now },
    generation,
  );
  if (
    generation === getClearGeneration() &&
    (result.synced > 0 || result.conflicts > 0 || result.rollbackDetected)
  ) {
    await refreshCachedSnapshot(scope, {
      force: true,
      fetchImpl: options.fetchImpl,
    });
  }
  return result;
}

export async function dismissBlockedOfflineMutations(
  userScope: string,
  options: { fetchImpl?: typeof fetch } = {},
): Promise<{ dismissed: number; remaining: number; refreshed: boolean }> {
  const generation = getClearGeneration();
  const scope = await resolveWritableScope(userScope, generation);
  if (!scope || generation !== getClearGeneration()) {
    return { dismissed: 0, remaining: 0, refreshed: false };
  }
  const locked = await withOutboxLock(scope, async () => {
    const fenced = await runFencedScopeWrite(
      scope,
      generation,
      async (writableScope) => {
        const mutations = await getOfflineMutations(writableScope);
        const dismissable = mutations.filter(isDismissableBlockedMutation);
        const dismissableIds = dismissable.map((mutation) => mutation.id);
        if (dismissableIds.length > 0) {
          if (generation !== getClearGeneration()) return null;
          await replaceRecords('outbox', [], dismissableIds);
        }
        const nextRemaining = await getOfflineMutations(writableScope);
        const dismissedArticleIds = [
          ...new Set(dismissable.map((mutation) => mutation.articleId)),
        ];
        const remainingSaveIds = new Set(
          nextRemaining
            .filter((mutation) => mutation.type === 'save')
            .map((mutation) => mutation.articleId),
        );
        const dismissedSaveArticleIds = [
          ...new Set(
            dismissable
              .filter(
                (mutation) =>
                  mutation.type === 'save' &&
                  !remainingSaveIds.has(mutation.articleId),
              )
              .map((mutation) => mutation.articleId),
          ),
        ];
        const remainingBoostIds = new Set(
          nextRemaining
            .filter((mutation) => mutation.type === 'boost')
            .map((mutation) => mutation.articleId),
        );
        const dismissedBoostArticleIds = [
          ...new Set(
            dismissable
              .filter(
                (mutation) =>
                  mutation.type === 'boost' &&
                  !remainingBoostIds.has(mutation.articleId),
              )
              .map((mutation) => mutation.articleId),
          ),
        ];
        return {
          dismissed: dismissableIds.length,
          remaining: nextRemaining.length,
          nextRemaining,
          dismissedArticleIds,
          dismissedSaveArticleIds,
          dismissedBoostArticleIds,
        };
      },
    );
    if (!fenced.ok || !fenced.value) return null;
    if (
      fenced.value.dismissedSaveArticleIds.length > 0 ||
      fenced.value.dismissedBoostArticleIds.length > 0
    ) {
      await revertLocalOnlyDismissedMutationsOnCachedArticles(
        scope,
        {
          dismissedSaveArticleIds: fenced.value.dismissedSaveArticleIds,
          dismissedBoostArticleIds: fenced.value.dismissedBoostArticleIds,
        },
        generation,
      );
      if (generation !== getClearGeneration()) return null;
    }
    if (
      fenced.value.dismissedArticleIds.length > 0 &&
      (typeof navigator === 'undefined' || navigator.onLine !== false)
    ) {
      await reconcileDismissedArticlesFromServer(
        scope,
        fenced.value.dismissedArticleIds,
        {
          fetchImpl: options.fetchImpl,
          expectedGeneration: generation,
        },
      );
      if (generation !== getClearGeneration()) return null;
    }
    if (fenced.value.dismissed > 0) {
      emitOutboxChange(scope, fenced.value.nextRemaining);
    }
    return {
      dismissed: fenced.value.dismissed,
      remaining: fenced.value.remaining,
    };
  });
  if (!locked || generation !== getClearGeneration()) {
    return { dismissed: 0, remaining: 0, refreshed: false };
  }
  const { dismissed, remaining } = locked;
  const refreshed =
    dismissed > 0
      ? await refreshCachedSnapshot(scope, {
          force: true,
          fetchImpl: options.fetchImpl,
        })
      : false;
  if (dismissed > 0) {
    for (const listener of outboxDismissedListeners) {
      listener({ scope, dismissed, refreshed });
    }
  }
  return {
    dismissed,
    remaining,
    refreshed,
  };
}

export async function getOfflineSyncStatus(
  userScope: string,
): Promise<OfflineSyncStatus> {
  const mutations = await getOfflineMutations(userScope);
  const pending = mutations.filter(
    (mutation) =>
      mutation.state === 'pending' || mutation.state === 'processing',
  );
  const activePending = pending.filter(
    (mutation) =>
      mutation.state !== 'pending' || mutation.blockedStatus !== 404,
  );
  const blocked = mutations.some(
    (mutation) => mutation.state === 'blocked' || mutation.state === 'conflict',
  );
  const hasAuthBlock = mutations.some(isAuthBlockedMutation);
  const lastSyncedAt = await getMetaValue(
    `outbox-last-synced:${normalizeOfflineScope(userScope)}`,
  ).catch(() => undefined);
  return {
    state: blocked ? 'blocked' : 'idle',
    needsSignIn: mutations.some(
      (mutation) =>
        mutation.state === 'blocked' && mutation.blockedStatus === 401,
    ),
    pendingCount: pending.length,
    lastSyncedAt: typeof lastSyncedAt === 'number' ? lastSyncedAt : null,
    nextAttemptAt: hasAuthBlock
      ? null
      : (activePending
          .map((mutation) => mutation.nextAttemptAt)
          .sort((a, b) => a - b)[0] ?? null),
    lastError:
      mutations.find((mutation) => mutation.lastError)?.lastError ?? null,
  };
}

export async function requestOfflineBackgroundSync(
  userScope?: string,
): Promise<boolean> {
  if (typeof navigator === 'undefined' || !navigator.serviceWorker)
    return false;
  try {
    const registration = await navigator.serviceWorker.ready;
    const syncRegistration = registration as ServiceWorkerRegistration & {
      sync?: { register: (tag: string) => Promise<void> };
    };
    if (syncRegistration.sync) {
      await syncRegistration.sync.register('feed-me-maybe-outbox-v1');
      return true;
    }
    if (navigator.onLine === false) {
      return false;
    }
    syncRegistration.active?.postMessage({
      type: 'FEED_ME_MAYBE_REPLAY_OUTBOX',
      scope: userScope,
    });
  } catch {
    return false;
  }
  return false;
}
