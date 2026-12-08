import {
  getAllRecords,
  getMetaValue,
  isOfflineDbBlockedTimeoutError,
  isQuotaExceededError,
  normalizeOfflineScope,
  putMetaValue,
  putRecords,
  replaceRecords,
  settleOutboxReplay,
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
  type OfflineReplayedAfterState,
  type OfflineReplayResult,
  type OfflineSyncStatus,
} from './types';
import {
  applyMutationsToCachedArticles,
  canUseOfflineFallbackScope,
  evictDisposableOfflineCache,
  getCachedOfflineGlobalSettings,
  getClearGeneration,
  getOfflineGlobalSettings,
  getServerStateAnchor,
  offlineOutboxFallbackStorageKey,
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
  } = {},
): OfflineMutation {
  const {
    hideOnOpen,
    idempotencyKey,
    blockedStatus,
    lastError,
    clearedRejection,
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
    ...(type === 'open' && typeof hideOnOpen === 'boolean'
      ? { hideOnOpen }
      : {}),
    ...(type === 'thumbs_up' && clearedRejection
      ? { clearedRejection: true }
      : {}),
    ...(visibleArticleIds?.length ? { visibleArticleIds } : {}),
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

async function getOrderedScopedMutations(
  scope: string,
): Promise<OfflineMutation[]> {
  return orderMutations(await getScopedMutations(scope));
}

export const OFFLINE_OUTBOX_FALLBACK_MAX_MUTATIONS = 200;
export const OFFLINE_OUTBOX_FALLBACK_MAX_BYTES = 128 * 1024;

const VALID_MUTATION_TYPES = new Set<OfflineMutationType>([
  'open',
  'read',
  'unread',
  'save',
  'unsave',
  'hide',
  'unhide',
  'thumbs_up',
  'unthumbs_up',
  'thumbs_down',
  'boost',
  'restore',
]);

const VALID_MUTATION_STATES = new Set<OfflineMutationState>([
  'pending',
  'processing',
  'blocked',
  'conflict',
]);

interface FallbackWebStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

interface FallbackStorageHost {
  localStorage?: FallbackWebStorageLike;
}

interface FallbackOutboxEnvelope {
  version: 1;
  scope: string;
  nextSequence: number;
  mutations: OfflineMutation[];
}

let lastKnownSequenceGeneration = getClearGeneration();
const lastKnownSequenceByScope = new Map<string, number>();

function syncSequenceCacheGeneration(): void {
  const currentGeneration = getClearGeneration();
  if (currentGeneration !== lastKnownSequenceGeneration) {
    lastKnownSequenceByScope.clear();
    lastKnownSequenceGeneration = currentGeneration;
  }
}

function recordLastKnownSequence(scope: string, sequence: number): void {
  if (!Number.isFinite(sequence) || sequence <= 0) return;
  syncSequenceCacheGeneration();
  const previous = lastKnownSequenceByScope.get(scope) ?? 0;
  if (sequence > previous) {
    lastKnownSequenceByScope.set(scope, sequence);
  }
}

function getLastKnownSequence(scope: string): number {
  syncSequenceCacheGeneration();
  return lastKnownSequenceByScope.get(scope) ?? 0;
}

function isFallbackEligibleStorageError(error: unknown): boolean {
  return isQuotaExceededError(error) || isOfflineDbBlockedTimeoutError(error);
}

function getFallbackLocalStorage(): FallbackWebStorageLike | null {
  try {
    const storage = (globalThis as unknown as FallbackStorageHost).localStorage;
    if (
      storage &&
      typeof storage.getItem === 'function' &&
      typeof storage.setItem === 'function' &&
      typeof storage.removeItem === 'function'
    ) {
      return storage;
    }
  } catch {
    // Restricted contexts or service workers without localStorage.
  }
  return null;
}

function compactFallbackMutation(
  mutation: OfflineMutation,
  stripOptional = false,
): OfflineMutation {
  const visibleArticleIds =
    !stripOptional && mutation.visibleArticleIds?.length
      ? normalizeVisibleArticleIds(mutation.visibleArticleIds)
      : undefined;
  const lastError =
    typeof mutation.lastError === 'string' && mutation.lastError.length > 0
      ? stripOptional
        ? mutation.lastError.slice(0, 160)
        : mutation.lastError.slice(0, 500)
      : undefined;
  return {
    id: mutation.id,
    idempotencyKey: mutation.idempotencyKey,
    scope: mutation.scope,
    articleId: mutation.articleId,
    type: mutation.type,
    ...(mutation.type === 'open' && typeof mutation.hideOnOpen === 'boolean'
      ? { hideOnOpen: mutation.hideOnOpen }
      : {}),
    ...(visibleArticleIds?.length ? { visibleArticleIds } : {}),
    ...(mutation.clearedRejection ? { clearedRejection: true } : {}),
    ...(mutation.cancelledOpen ? { cancelledOpen: true } : {}),
    dedupeKey: mutation.dedupeKey,
    sequence: mutation.sequence,
    queuedAt: mutation.queuedAt,
    attempts: mutation.attempts,
    nextAttemptAt: mutation.nextAttemptAt,
    state: mutation.state,
    ...(typeof mutation.blockedStatus === 'number'
      ? { blockedStatus: mutation.blockedStatus }
      : {}),
    ...(typeof mutation.processingAt === 'number'
      ? { processingAt: mutation.processingAt }
      : {}),
    ...(lastError !== undefined ? { lastError } : {}),
  };
}

function sanitizeFallbackMutation(
  raw: unknown,
  expectedScope: string,
): OfflineMutation | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (
    typeof record.id !== 'string' ||
    !record.id.trim() ||
    typeof record.idempotencyKey !== 'string' ||
    !record.idempotencyKey.trim() ||
    record.scope !== expectedScope ||
    typeof record.articleId !== 'string' ||
    !record.articleId.trim() ||
    typeof record.type !== 'string' ||
    !VALID_MUTATION_TYPES.has(record.type as OfflineMutationType) ||
    typeof record.dedupeKey !== 'string' ||
    !record.dedupeKey.trim() ||
    typeof record.sequence !== 'number' ||
    !Number.isFinite(record.sequence) ||
    typeof record.queuedAt !== 'number' ||
    !Number.isFinite(record.queuedAt) ||
    typeof record.attempts !== 'number' ||
    !Number.isFinite(record.attempts) ||
    typeof record.nextAttemptAt !== 'number' ||
    !Number.isFinite(record.nextAttemptAt) ||
    typeof record.state !== 'string' ||
    !VALID_MUTATION_STATES.has(record.state as OfflineMutationState)
  ) {
    return null;
  }

  return compactFallbackMutation({
    id: record.id,
    idempotencyKey: record.idempotencyKey,
    scope: expectedScope,
    articleId: record.articleId.trim(),
    type: record.type as OfflineMutationType,
    ...(typeof record.hideOnOpen === 'boolean'
      ? { hideOnOpen: record.hideOnOpen }
      : {}),
    ...(Array.isArray(record.visibleArticleIds)
      ? {
          visibleArticleIds: normalizeVisibleArticleIds(
            record.visibleArticleIds.filter(
              (entry): entry is string => typeof entry === 'string',
            ),
          ),
        }
      : {}),
    ...(record.clearedRejection === true ? { clearedRejection: true } : {}),
    ...(record.cancelledOpen === true ? { cancelledOpen: true } : {}),
    dedupeKey: record.dedupeKey,
    sequence: record.sequence,
    queuedAt: record.queuedAt,
    attempts: record.attempts,
    nextAttemptAt: record.nextAttemptAt,
    state: record.state as OfflineMutationState,
    ...(typeof record.blockedStatus === 'number' &&
    Number.isFinite(record.blockedStatus)
      ? { blockedStatus: record.blockedStatus }
      : {}),
    ...(typeof record.processingAt === 'number' &&
    Number.isFinite(record.processingAt)
      ? { processingAt: record.processingAt }
      : {}),
    ...(typeof record.lastError === 'string'
      ? { lastError: record.lastError }
      : {}),
  });
}

function hasFallbackOutboxEntries(scope: string): boolean {
  const storage = getFallbackLocalStorage();
  if (!storage) return false;
  try {
    return storage.getItem(offlineOutboxFallbackStorageKey(scope)) !== null;
  } catch {
    return false;
  }
}

function readFallbackEnvelope(scope: string): {
  nextSequence: number;
  mutations: OfflineMutation[];
} {
  const storage = getFallbackLocalStorage();
  if (!storage) return { nextSequence: 0, mutations: [] };
  let raw: string | null;
  try {
    raw = storage.getItem(offlineOutboxFallbackStorageKey(scope));
  } catch {
    return { nextSequence: 0, mutations: [] };
  }
  if (!raw) return { nextSequence: 0, mutations: [] };

  try {
    const parsed = JSON.parse(raw) as Partial<FallbackOutboxEnvelope>;
    if (
      !parsed ||
      parsed.version !== 1 ||
      parsed.scope !== scope ||
      !Array.isArray(parsed.mutations)
    ) {
      return { nextSequence: 0, mutations: [] };
    }
    const valid: OfflineMutation[] = [];
    for (const entry of parsed.mutations) {
      const sanitized = sanitizeFallbackMutation(entry, scope);
      if (sanitized) valid.push(sanitized);
    }
    const ordered = orderMutations(valid);
    const maxSeq = ordered.reduce(
      (max, item) => Math.max(max, item.sequence),
      0,
    );
    const nextSequence =
      typeof parsed.nextSequence === 'number' &&
      Number.isFinite(parsed.nextSequence)
        ? Math.max(parsed.nextSequence, maxSeq)
        : maxSeq;
    return { nextSequence, mutations: ordered };
  } catch {
    return { nextSequence: 0, mutations: [] };
  }
}

function serializeBoundedFallbackEnvelope(
  scope: string,
  mutations: OfflineMutation[],
  nextSequence: number,
): { serialized: string; mutations: OfflineMutation[] } {
  const coalesced = coalesceMutations(mutations);
  let bounded = coalesced
    .slice(-OFFLINE_OUTBOX_FALLBACK_MAX_MUTATIONS)
    .map((mutation) => compactFallbackMutation(mutation, false));

  const encode = (items: OfflineMutation[]): string =>
    JSON.stringify({
      version: 1,
      scope,
      nextSequence,
      mutations: items,
    } satisfies FallbackOutboxEnvelope);

  let serialized = encode(bounded);
  if (serialized.length * 2 > OFFLINE_OUTBOX_FALLBACK_MAX_BYTES) {
    bounded = bounded.map((mutation) =>
      compactFallbackMutation(mutation, true),
    );
    serialized = encode(bounded);
  }
  while (
    bounded.length > 1 &&
    serialized.length * 2 > OFFLINE_OUTBOX_FALLBACK_MAX_BYTES
  ) {
    const dropCount = Math.max(1, Math.floor(bounded.length / 4));
    bounded = bounded.slice(dropCount);
    serialized = encode(bounded);
  }
  return { serialized, mutations: bounded };
}

function writeFallbackEnvelope(
  scope: string,
  mutations: OfflineMutation[],
  nextSequence: number,
): { ok: boolean; mutations: OfflineMutation[] } {
  const storage = getFallbackLocalStorage();
  if (!storage) return { ok: false, mutations: [] };
  const key = offlineOutboxFallbackStorageKey(scope);

  if (mutations.length === 0) {
    try {
      storage.removeItem(key);
    } catch {
      // Ignore storage access errors in restricted contexts.
    }
    return { ok: true, mutations: [] };
  }

  let { serialized, mutations: bounded } = serializeBoundedFallbackEnvelope(
    scope,
    mutations,
    nextSequence,
  );

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      storage.setItem(key, serialized);
      return { ok: true, mutations: bounded };
    } catch (error) {
      if (attempt === 0 && isQuotaExceededError(error) && bounded.length > 1) {
        bounded = bounded
          .slice(Math.ceil(bounded.length / 2))
          .map((mutation) => compactFallbackMutation(mutation, true));
        serialized = JSON.stringify({
          version: 1,
          scope,
          nextSequence,
          mutations: bounded,
        } satisfies FallbackOutboxEnvelope);
        continue;
      }
      return { ok: false, mutations: [] };
    }
  }

  return { ok: false, mutations: [] };
}

function removeDrainedFallbackEntries(
  scope: string,
  drainedIds: ReadonlySet<string>,
): void {
  const storage = getFallbackLocalStorage();
  if (!storage) return;
  const current = readFallbackEnvelope(scope);
  const remaining = current.mutations.filter(
    (mutation) => !drainedIds.has(mutation.id),
  );
  if (remaining.length === 0) {
    try {
      storage.removeItem(offlineOutboxFallbackStorageKey(scope));
    } catch {
      // Ignore storage access errors in restricted contexts.
    }
    return;
  }
  writeFallbackEnvelope(scope, remaining, current.nextSequence);
}

async function drainFallbackMutationsUnlocked(
  scope: string,
  generation: number,
): Promise<boolean> {
  if (generation !== getClearGeneration()) return false;
  if (!hasFallbackOutboxEntries(scope)) return false;

  const envelope = readFallbackEnvelope(scope);
  if (envelope.mutations.length === 0) {
    removeDrainedFallbackEntries(scope, new Set());
    return false;
  }

  const existing = await getScopedMutations(scope);
  if (generation !== getClearGeneration()) return false;
  const existingById = new Map(existing.map((item) => [item.id, item]));
  const storedSeq = Number(
    (await getMetaValue(`outbox-sequence:${scope}`)) || 0,
  );
  if (generation !== getClearGeneration()) return false;

  let nextSequence = Math.max(
    storedSeq,
    0,
    ...existing.map((mutation) => mutation.sequence),
  );
  const resequenced = envelope.mutations.map((mutation) => {
    nextSequence = Math.max(nextSequence + 1, mutation.sequence);
    return mutation.sequence === nextSequence
      ? mutation
      : { ...mutation, sequence: nextSequence };
  });

  const coalesced = coalesceMutations([...existing, ...resequenced]);
  const nextKeys = new Set(coalesced.map((item) => item.id));
  const removed = existing
    .filter((item) => !nextKeys.has(item.id))
    .map((item) => item.id);
  const recordsToWrite = coalesced.filter(
    (item) => existingById.get(item.id) !== item,
  );

  if (generation !== getClearGeneration()) return false;
  await replaceRecords('outbox', recordsToWrite, removed);
  await putMetaValue(`outbox-sequence:${scope}`, nextSequence);
  recordLastKnownSequence(scope, nextSequence);

  if (generation !== getClearGeneration()) return false;
  removeDrainedFallbackEntries(
    scope,
    new Set(envelope.mutations.map((mutation) => mutation.id)),
  );
  return true;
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
      ...(mutation.type === 'open' && typeof mutation.hideOnOpen === 'boolean'
        ? { hideOnOpen: mutation.hideOnOpen }
        : {}),
      ...(mutation.visibleArticleIds?.length
        ? { visibleArticleIds: mutation.visibleArticleIds }
        : {}),
    }),
  };
}

export interface OfflineMutationInput {
  articleId: string;
  type: OfflineMutationType;
  idempotencyKey?: string;
  queuedAt?: number;
  visibleArticleIds?: string[];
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
  const normalizedScope = normalizeOfflineScope(userScope);
  const needsDefaultHideOnOpen = inputs.some(
    (input) => input.type === 'open' && input.hideOnOpen === undefined,
  );
  const normalizeInputsWithDefault = (defaultHideOnOpen: boolean | undefined) =>
    inputs.map((input) => {
      const articleId = input.articleId.trim();
      if (!articleId) throw new Error('An article id is required');
      const effectiveHideOnOpen =
        input.type === 'open'
          ? (input.hideOnOpen ?? defaultHideOnOpen)
          : input.hideOnOpen;
      return {
        articleId,
        type: input.type,
        idempotencyKey: input.idempotencyKey,
        queuedAt: input.queuedAt,
        visibleArticleIds: normalizeVisibleArticleIds(input.visibleArticleIds),
        hideOnOpen: effectiveHideOnOpen,
        articleSnapshot: input.articleSnapshot,
        blockedStatus: input.blockedStatus,
        lastError: input.lastError,
      };
    });

  // Validate inputs synchronously before touching storage.
  for (const input of inputs) {
    if (!input.articleId.trim()) {
      throw new Error('An article id is required');
    }
  }

  return serializeEnqueue(async () => {
    let defaultHideOnOpen: boolean | undefined = needsDefaultHideOnOpen
      ? getCachedOfflineGlobalSettings(normalizedScope)?.hideOnOpen
      : undefined;

    const buildInertBatch = (
      normalizedInputs: ReturnType<typeof normalizeInputsWithDefault>,
    ) =>
      normalizedInputs.map((item, index) =>
        buildMutation(
          normalizedScope,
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
          },
        ),
      );

    try {
      const scope = await resolveWritableScope(normalizedScope, generation);
      if (scope && needsDefaultHideOnOpen) {
        try {
          defaultHideOnOpen = (await getOfflineGlobalSettings(scope))
            .hideOnOpen;
        } catch (settingsError) {
          if (!isFallbackEligibleStorageError(settingsError)) {
            throw settingsError;
          }
        }
      }

      const normalizedInputs = normalizeInputsWithDefault(defaultHideOnOpen);

      if (!scope || generation !== getClearGeneration()) {
        return buildInertBatch(normalizedInputs);
      }

      const lockedResult = await withOutboxLock(scope, async () => {
        const fenced = await runFencedScopeWrite(
          scope,
          generation,
          async (writableScope) => {
            await drainFallbackMutationsUnlocked(writableScope, generation);
            if (generation !== getClearGeneration()) {
              return null;
            }
            const existing = await getScopedMutations(writableScope);
            const existingById = new Map(
              existing.map((item) => [item.id, item]),
            );
            let nextSequence = Math.max(
              Number(
                (await getMetaValue(`outbox-sequence:${writableScope}`)) || 0,
              ),
              0,
              ...existing.map((mutation) => mutation.sequence),
            );
            recordLastKnownSequence(writableScope, nextSequence);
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
                  },
                ),
              );
            }
            const activeBoostArticleIds = new Set<string>();
            for (const prior of orderMutations(existing)) {
              if (prior.type === 'boost') {
                activeBoostArticleIds.add(prior.articleId);
              } else if (
                prior.dedupeKey ===
                  mutationDedupeKey(prior.articleId, 'boost') ||
                supersedesMutationType(prior.type, 'boost')
              ) {
                activeBoostArticleIds.delete(prior.articleId);
              }
            }
            const cachedArticleMutations = normalizedInputs.map(
              ({ articleId, type, hideOnOpen, articleSnapshot }) => {
                if (type === 'boost') {
                  activeBoostArticleIds.add(articleId);
                  return {
                    articleId,
                    type,
                    hideOnOpen,
                    fallbackArticle: articleSnapshot,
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
                  fallbackArticle: articleSnapshot,
                  ...(supersededBoost ? { restorePreBoost: true } : {}),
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
            await replaceRecords('outbox', recordsToWrite, removed);
            await putMetaValue(
              `outbox-sequence:${writableScope}`,
              nextSequence,
            );
            recordLastKnownSequence(writableScope, nextSequence);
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
        } catch (cacheError) {
          if (isFallbackEligibleStorageError(cacheError)) {
            void evictDisposableOfflineCache(scope, generation).catch(
              () => undefined,
            );
          } else {
            throw cacheError;
          }
        }
        return fenced.value;
      });

      if (!lockedResult || generation !== getClearGeneration()) {
        return buildInertBatch(normalizedInputs);
      }

      emitOutboxChange(scope, lockedResult.next);
      notifyOfflineOutboxChanged(scope);
      if (!lockedResult.hasAuthBlock) {
        void requestOfflineBackgroundSync(scope);
      }
      return lockedResult.built;
    } catch (error) {
      if (!isFallbackEligibleStorageError(error)) {
        throw error;
      }

      const normalizedInputs = normalizeInputsWithDefault(defaultHideOnOpen);
      const fallbackScope = canUseOfflineFallbackScope(
        normalizedScope,
        generation,
      );
      if (!fallbackScope || generation !== getClearGeneration()) {
        return buildInertBatch(normalizedInputs);
      }

      if (isQuotaExceededError(error)) {
        void evictDisposableOfflineCache(fallbackScope, generation).catch(
          () => undefined,
        );
      }

      const existingEnvelope = readFallbackEnvelope(fallbackScope);
      let nextSequence = Math.max(
        existingEnvelope.nextSequence,
        getLastKnownSequence(fallbackScope),
        0,
        ...existingEnvelope.mutations.map((mutation) => mutation.sequence),
      );
      const rejectedByArticleId = new Map<string, boolean>();
      for (const item of normalizedInputs) {
        if (item.articleSnapshot) {
          rejectedByArticleId.set(
            item.articleId,
            Boolean(
              item.articleSnapshot.thumbs_down || item.articleSnapshot.rejected,
            ),
          );
        }
      }
      for (const prior of existingEnvelope.mutations) {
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

      const latestQueuedAtByArticle = new Map<string, number>();
      for (const item of existingEnvelope.mutations) {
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
          compactFallbackMutation(
            buildMutation(
              fallbackScope,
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
              },
            ),
          ),
        );
      }

      if (generation !== getClearGeneration()) {
        return buildInertBatch(normalizedInputs);
      }

      const merged = coalesceMutations([
        ...existingEnvelope.mutations,
        ...batchBuilt,
      ]);
      const writeResult = writeFallbackEnvelope(
        fallbackScope,
        merged,
        nextSequence,
      );
      if (!writeResult.ok) {
        throw error;
      }

      recordLastKnownSequence(fallbackScope, nextSequence);
      emitOutboxChange(fallbackScope, writeResult.mutations);
      notifyOfflineOutboxChanged(fallbackScope);
      if (!writeResult.mutations.some(isAuthBlockedMutation)) {
        void requestOfflineBackgroundSync(fallbackScope);
      }
      return batchBuilt;
    }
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
  ) => Promise<{ value: T; nextMutations: OfflineMutation[] } | null>,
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
          await drainFallbackMutationsUnlocked(writableScope, generation);
          if (generation !== getClearGeneration()) return null;
          const existing = await getScopedMutations(writableScope);
          if (generation !== getClearGeneration()) return null;
          return mutate(existing, generation, writableScope);
        },
      );
      if (!fenced.ok || !fenced.value) return null;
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

export async function clearSupersededOfflineMutations(
  userScope: string,
  articleId: string,
  incomingType: OfflineMutationType,
): Promise<string[]> {
  const normalizedArticleId = articleId.trim();
  if (!normalizedArticleId) return [];
  const incomingDedupeKey = mutationDedupeKey(
    normalizedArticleId,
    incomingType,
  );
  const preservesOpenOnVisibility =
    incomingType === 'hide' ||
    incomingType === 'unhide' ||
    incomingType === 'restore';
  return mutateScopedOutbox(
    userScope,
    [],
    async (existing, generation, writableScope) => {
      const removedMutations: OfflineMutation[] = [];
      const rewrittenById = new Map<string, OfflineMutation>();
      for (const mutation of existing) {
        if (
          mutation.articleId !== normalizedArticleId ||
          mutation.state === 'processing'
        ) {
          continue;
        }
        if (preservesOpenOnVisibility && mutation.type === 'open') {
          if (mutation.hideOnOpen !== false) {
            rewrittenById.set(mutation.id, {
              ...mutation,
              hideOnOpen: false,
            });
          }
          continue;
        }
        if (
          mutation.dedupeKey === incomingDedupeKey ||
          supersedesMutationType(incomingType, mutation.type)
        ) {
          removedMutations.push(mutation);
        }
      }
      const removedIds = removedMutations.map((mutation) => mutation.id);
      const rewrittenMutations = [...rewrittenById.values()];
      if (
        (removedIds.length === 0 && rewrittenMutations.length === 0) ||
        generation !== getClearGeneration()
      ) {
        return null;
      }
      const removedSet = new Set(removedIds);
      await replaceRecords('outbox', rewrittenMutations, removedIds);
      if (
        incomingType === 'unthumbs_up' &&
        removedMutations.some((mutation) => mutation.type === 'boost')
      ) {
        await applyMutationsToCachedArticles(
          writableScope,
          [
            {
              articleId: normalizedArticleId,
              type: 'unthumbs_up',
              restorePreBoost: true,
            },
          ],
          generation,
        );
      }
      return {
        value: removedIds,
        nextMutations: existing
          .filter((mutation) => !removedSet.has(mutation.id))
          .map((mutation) => rewrittenById.get(mutation.id) ?? mutation),
      };
    },
  );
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
  const generation = getClearGeneration();
  if (hasFallbackOutboxEntries(scope)) {
    try {
      const drained = await withOutboxLock(scope, () =>
        runFencedScopeWrite(scope, generation, (writableScope) =>
          drainFallbackMutationsUnlocked(writableScope, generation),
        ),
      );
      if (!drained.ok || generation !== getClearGeneration()) {
        return getOrderedScopedMutations(scope);
      }
    } catch (error) {
      if (
        isFallbackEligibleStorageError(error) &&
        canUseOfflineFallbackScope(scope, generation) !== null &&
        generation === getClearGeneration()
      ) {
        const fallbackMutations = readFallbackEnvelope(scope).mutations;
        const idbMutations = await getScopedMutations(scope).catch(
          () => [] as OfflineMutation[],
        );
        return coalesceMutations([...idbMutations, ...fallbackMutations]);
      }
      throw error;
    }
  }
  return getOrderedScopedMutations(scope);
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
  return withOutboxLock(scope, () =>
    replayScopedMutations(scope, options, generation),
  );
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
  if (hasFallbackOutboxEntries(writableScope)) {
    const drained = await runFencedScopeWrite(
      writableScope,
      generation,
      (fencedScope) => drainFallbackMutationsUnlocked(fencedScope, generation),
    );
    if (!drained.ok || generation !== getClearGeneration()) {
      return emptyIdleReplayResult();
    }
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
  let lastBatchTime = options.now ?? Date.now();
  const attempted404SaveIds = new Set<string>(options.skipMutationIds);
  const shouldResumeUnauthorized = Boolean(
    options.resumeUnauthorized || options.retryUnauthorized,
  );
  let pendingAuthResume = shouldResumeUnauthorized;

  while (remainingBudget > 0) {
    if (generation !== getClearGeneration()) {
      return emptyIdleReplayResult();
    }
    const all = await getOrderedScopedMutations(scope);
    const currentTime = options.now ?? Date.now();
    lastBatchTime = currentTime;
    const candidates = pendingAuthResume
      ? requeueUnauthorizedMutations(all, currentTime)
      : all;
    pendingAuthResume = false;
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
                          previousServerRevision: parsed.previousServerRevision,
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
              error instanceof Error ? error.message : 'Network request failed',
          };
        }
      },
      {
        now: currentTime,
        maxMutations: remainingBudget,
        skipMutationIds: attempted404SaveIds,
      },
    );

    const original = new Map(all.map((mutation) => [mutation.id, mutation]));
    const updatedToSettle = result.updated.filter(
      (mutation) => original.get(mutation.id) !== mutation,
    );
    const settled = await runFencedScopeWrite(scope, generation, async () => {
      await settleOutboxReplay(updatedToSettle, result.removedIds);
    });
    if (!settled.ok) {
      return emptyIdleReplayResult();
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
        return emptyIdleReplayResult();
      }
    }

    for (const updated of result.updated) {
      if (updated.type === 'save' && updated.blockedStatus === 404) {
        attempted404SaveIds.add(updated.id);
        if (original.get(updated.id)?.blockedStatus !== 404) {
          newlyRetainedSaves += 1;
        }
      }
    }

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
    if (
      result.stopped ||
      attempted === 0 ||
      options.maxMutations !== undefined
    ) {
      break;
    }

    const afterBatch = await getOrderedScopedMutations(scope);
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
      break;
    }
  }

  const finalized = await runFencedScopeWrite(
    scope,
    generation,
    async (writableScope) => {
      if (newlyRetainedSaves > 0) {
        await putMetaValue(`save-404-rollback:${writableScope}`, 1);
      }
      const nextRemaining = await getOrderedScopedMutations(writableScope);
      if (synced > 0 && generation === getClearGeneration()) {
        await putMetaValue(
          `outbox-last-synced:${writableScope}`,
          lastBatchTime,
        );
      }
      return nextRemaining;
    },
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
        await drainFallbackMutationsUnlocked(writableScope, generation);
        if (generation !== getClearGeneration()) return null;
        const mutations = await getOrderedScopedMutations(writableScope);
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
  const result = await withOutboxLock(scope, () =>
    replayScopedMutations(scope, { ...options, now }, generation),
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
        await drainFallbackMutationsUnlocked(writableScope, generation);
        if (generation !== getClearGeneration()) return null;
        const mutations = await getOrderedScopedMutations(writableScope);
        const dismissable = mutations.filter(isDismissableBlockedMutation);
        const dismissableIds = dismissable.map((mutation) => mutation.id);
        if (dismissableIds.length > 0) {
          if (generation !== getClearGeneration()) return null;
          await replaceRecords('outbox', [], dismissableIds);
        }
        const nextRemaining = await getOrderedScopedMutations(writableScope);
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
