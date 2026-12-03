import {
  getAllRecords,
  getMetaValue,
  normalizeOfflineScope,
  putRecords,
  putMetaValue,
  replaceRecords,
  settleOutboxReplay,
} from './db';
import { mutationDedupeKey, supersedesMutationType } from './state';
import {
  OFFLINE_CACHE_VERSION,
  OUTBOX_PROCESSING_LEASE_MS,
  OUTBOX_RETRY_BASE_MS,
  OUTBOX_RETRY_MAX_MS,
  type OfflineMutation,
  type OfflineMutationState,
  type OfflineMutationType,
  type OfflineReplayResult,
  type OfflineSyncStatus,
} from './types';
import {
  applyMutationToCachedArticle,
  applyMutationsToCachedArticles,
  refreshOfflineArticleBodies,
  resolveWritableScope,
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
}

export interface ReplayBatchResult {
  updated: OfflineMutation[];
  removedIds: string[];
  synced: number;
  retried: number;
  blocked: number;
  conflicts: number;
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

export function coalesceMutations(
  mutations: OfflineMutation[],
): OfflineMutation[] {
  const ordered = orderMutations(mutations);
  const kept: OfflineMutation[] = [];
  for (const mutation of ordered) {
    let previousSameGroup: OfflineMutation | undefined;
    for (let index = kept.length - 1; index >= 0; index -= 1) {
      const candidate = kept[index];
      if (candidate.articleId !== mutation.articleId) continue;
      if (!previousSameGroup && candidate.dedupeKey === mutation.dedupeKey) {
        previousSameGroup = candidate;
      }
      if (supersedesMutationType(mutation.type, candidate.type)) {
        kept.splice(index, 1);
      }
    }
    const merged =
      previousSameGroup?.state === 'blocked' &&
      previousSameGroup.blockedStatus === 401 &&
      mutation.state === 'pending'
        ? {
            ...mutation,
            state: 'blocked' as const,
            blockedStatus: 401,
            lastError: previousSameGroup.lastError ?? 'Unauthorized',
          }
        : mutation;
    kept.push(merged);
  }
  return orderMutations(kept);
}

function isTransientResponse(response: ReplayResponse): boolean {
  return (
    response.status === 408 ||
    response.status === 425 ||
    response.status === 429 ||
    response.status >= 500 ||
    response.status === 0
  );
}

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
      stopped: true,
      lastError: existingAuthBlock.lastError ?? 'Unauthorized',
    };
  }
  const maxMutations = options.maxMutations ?? Number.POSITIVE_INFINITY;
  const ready: OfflineMutation[] = [];

  const removedIds: string[] = [];
  let synced = 0;
  let retried = 0;
  let blocked = 0;
  let conflicts = 0;
  let stopped = false;
  let lastError: string | null = null;

  for (const mutation of recovered) {
    if (ready.length >= maxMutations) break;
    if (mutation.state === 'processing') {
      stopped = true;
      break;
    }
    if (mutation.state !== 'pending') {
      continue;
    }
    if (mutation.nextAttemptAt > currentTime) {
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

    if (
      response.ok ||
      (response.status >= 200 && response.status < 300) ||
      response.status === 404
    ) {
      removedIds.push(mutation.id);
      if (response.status !== 404) {
        synced += 1;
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

function createId(prefix: string): string {
  const uuid = globalThis.crypto?.randomUUID?.();
  return `${prefix}-${uuid || `${Date.now()}-${Math.random().toString(36).slice(2)}`}`;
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
                idempotencyKey: createId('offline-idempotency'),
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
    mutation.state === 'blocked' && mutation.blockedStatus === 401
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
  const scope = await resolveWritableScope(userScope);
  if (!scope) return [];
  const mutations = await getOfflineMutations(scope);
  const unauthorized = mutations.filter(
    (mutation) =>
      mutation.state === 'blocked' && mutation.blockedStatus === 401,
  );
  if (unauthorized.length === 0) return [];
  const nextMutations = requeueUnauthorizedMutations(mutations, now);
  const requeued = nextMutations.filter(
    (mutation, index) => mutation !== mutations[index],
  );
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
  blockedStatus?: number,
  lastError?: string,
): OfflineMutation {
  const isBlocked = blockedStatus !== undefined;
  return {
    id: createId('offline-mutation'),
    idempotencyKey: createId('offline-idempotency'),
    scope,
    articleId,
    type,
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

function withOutboxLock<T>(
  scope: string,
  operation: () => Promise<T>,
): Promise<T> {
  if (typeof navigator !== 'undefined' && navigator.locks) {
    return navigator.locks.request(`feed-me-maybe-outbox:${scope}`, operation);
  }
  return operation();
}

async function getScopedMutations(scope: string): Promise<OfflineMutation[]> {
  const records = await getAllRecords<OfflineMutation>('outbox');
  return records.filter((mutation) => mutation.scope === scope);
}

export function buildInteractionRequest(
  mutation: OfflineMutation,
): RequestInit & { credentials: 'include' } {
  return {
    method: 'POST',
    credentials: 'include',
    headers: {
      'Content-Type': 'application/json',
      'X-Offline-Mutation-Id': mutation.id,
      'X-Offline-Idempotency-Key': mutation.idempotencyKey,
      'X-Offline-Protocol': OFFLINE_CACHE_VERSION,
      'X-Offline-Queued-At': String(mutation.queuedAt),
    },
    body: JSON.stringify({
      articleId: mutation.articleId,
      type: mutation.type,
      queuedAt: mutation.queuedAt,
      ...(mutation.visibleArticleIds?.length
        ? { visibleArticleIds: mutation.visibleArticleIds }
        : {}),
    }),
  };
}

export async function enqueueOfflineMutations(
  userScope: string,
  inputs: ReadonlyArray<{
    articleId: string;
    type: OfflineMutationType;
    queuedAt?: number;
    visibleArticleIds?: string[];
    blockedStatus?: number;
    lastError?: string;
  }>,
): Promise<OfflineMutation[]> {
  if (inputs.length === 0) return [];
  return serializeEnqueue(async () => {
    const normalizedInputs = inputs.map((input) => {
      const articleId = input.articleId.trim();
      if (!articleId) throw new Error('An article id is required');
      return {
        articleId,
        type: input.type,
        queuedAt: input.queuedAt,
        visibleArticleIds: normalizeVisibleArticleIds(input.visibleArticleIds),
        blockedStatus: input.blockedStatus,
        lastError: input.lastError,
      };
    });

    const scope = await resolveWritableScope(userScope);
    if (!scope) {
      const inertScope = normalizeOfflineScope(userScope);
      return normalizedInputs.map((item, index) =>
        buildMutation(
          inertScope,
          item.articleId,
          item.type,
          index + 1,
          item.queuedAt ?? Date.now(),
          item.visibleArticleIds,
          item.blockedStatus,
          item.lastError,
        ),
      );
    }

    const { built, next, hasAuthBlock } = await withOutboxLock(
      scope,
      async () => {
        const existing = await getScopedMutations(scope);
        const existingById = new Map(existing.map((item) => [item.id, item]));
        let nextSequence = Math.max(
          Number((await getMetaValue(`outbox-sequence:${scope}`)) || 0),
          0,
          ...existing.map((mutation) => mutation.sequence),
        );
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
          batchBuilt.push(
            buildMutation(
              scope,
              item.articleId,
              item.type,
              nextSequence,
              queuedAt,
              item.visibleArticleIds,
              item.blockedStatus,
              item.lastError,
            ),
          );
        }
        const coalesced = coalesceMutations([...existing, ...batchBuilt]);
        const nextKeys = new Set(coalesced.map((item) => item.id));
        const removed = existing
          .filter((item) => !nextKeys.has(item.id))
          .map((item) => item.id);
        const recordsToWrite = coalesced.filter(
          (item) => existingById.get(item.id) !== item,
        );

        await replaceRecords('outbox', recordsToWrite, removed);
        await putMetaValue(`outbox-sequence:${scope}`, nextSequence);
        await applyMutationsToCachedArticles(
          scope,
          normalizedInputs.map(({ articleId, type }) => ({ articleId, type })),
        );
        return {
          built: batchBuilt,
          next: coalesced,
          hasAuthBlock: coalesced.some(isAuthBlockedMutation),
        };
      },
    );
    emitOutboxChange(scope, next);
    notifyOfflineOutboxChanged(scope);
    if (!hasAuthBlock) {
      void requestOfflineBackgroundSync(scope);
    }
    return built;
  });
}

export async function enqueueOfflineMutation(
  userScope: string,
  input: {
    articleId: string;
    type: OfflineMutationType;
    queuedAt?: number;
    visibleArticleIds?: string[];
    blockedStatus?: number;
    lastError?: string;
  },
): Promise<OfflineMutation> {
  const [mutation] = await enqueueOfflineMutations(userScope, [input]);
  return mutation;
}

export async function clearSupersededOfflineMutations(
  userScope: string,
  articleId: string,
  type: OfflineMutationType,
): Promise<number> {
  const normalizedArticleId = articleId.trim();
  if (!normalizedArticleId) return 0;
  return serializeEnqueue(async () => {
    const scope = await resolveWritableScope(userScope);
    if (!scope) return 0;
    return withOutboxLock(scope, async () => {
      const existing = await getScopedMutations(scope);
      const removedIds = existing
        .filter(
          (mutation) =>
            mutation.articleId === normalizedArticleId &&
            supersedesMutationType(type, mutation.type),
        )
        .map((mutation) => mutation.id);
      if (removedIds.length === 0) return 0;
      const removedSet = new Set(removedIds);
      await replaceRecords('outbox', [], removedIds);
      emitOutboxChange(
        scope,
        existing.filter((mutation) => !removedSet.has(mutation.id)),
      );
      return removedIds.length;
    });
  });
}

export async function resetPendingOfflineMutations(
  userScope: string,
  now = Date.now(),
): Promise<number> {
  return serializeEnqueue(async () => {
    const scope = await resolveWritableScope(userScope);
    if (!scope) return 0;
    return withOutboxLock(scope, async () => {
      const existing = await getScopedMutations(scope);
      const nextMutations = resetPendingMutations(existing, now);
      const reset = nextMutations.filter(
        (mutation, index) => mutation !== existing[index],
      );
      if (reset.length === 0) return 0;
      await putRecords('outbox', reset);
      emitOutboxChange(scope, nextMutations);
      return reset.length;
    });
  });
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
  } = {},
): Promise<OfflineReplayResult> {
  const scope = normalizeOfflineScope(userScope);
  return withOutboxLock(scope, () => replayScopedMutations(scope, options));
}

async function replayScopedMutations(
  scope: string,
  options: {
    fetchImpl?: typeof fetch;
    now?: number;
    maxMutations?: number;
    resumeUnauthorized?: boolean;
    retryUnauthorized?: boolean;
  },
): Promise<OfflineReplayResult> {
  const writableScope = await resolveWritableScope(scope);
  if (!writableScope) {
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
  const fetchImpl = options.fetchImpl ?? fetch;
  let remainingBudget = options.maxMutations ?? Number.POSITIVE_INFINITY;
  let synced = 0;
  let retried = 0;
  let blocked = 0;
  let conflicts = 0;
  let lastError: string | null = null;
  let lastBatchTime = options.now ?? Date.now();
  const shouldResumeUnauthorized = Boolean(
    options.resumeUnauthorized || options.retryUnauthorized,
  );
  let pendingAuthResume = shouldResumeUnauthorized;

  while (remainingBudget > 0) {
    const all = await getOfflineMutations(scope);
    const currentTime = options.now ?? Date.now();
    lastBatchTime = currentTime;
    const candidates = pendingAuthResume
      ? requeueUnauthorizedMutations(all, currentTime)
      : all;
    pendingAuthResume = false;
    const result = await replayMutationBatch(
      candidates,
      async (mutation) => {
        try {
          const requestInit = buildInteractionRequest(mutation);
          const response = await fetchImpl('/api/interactions', {
            ...requestInit,
            signal: AbortSignal.timeout(15_000),
          });
          return {
            ok: response.ok,
            status: response.status,
            error: response.ok
              ? undefined
              : await response.text().catch(() => undefined),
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
      { now: currentTime, maxMutations: remainingBudget },
    );

    const original = new Map(all.map((mutation) => [mutation.id, mutation]));
    await settleOutboxReplay(
      result.updated.filter(
        (mutation) => original.get(mutation.id) !== mutation,
      ),
      result.removedIds,
    );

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
      result.conflicts;
    if (result.stopped || attempted === 0) {
      break;
    }
    remainingBudget -= attempted;
  }

  const remaining = await getOfflineMutations(scope);
  if (synced > 0) {
    await putMetaValue(`outbox-last-synced:${scope}`, lastBatchTime);
  }
  const hasAuthBlock = remaining.some(isAuthBlockedMutation);
  const hasBlockedOrConflict = remaining.some(
    (mutation) => mutation.state === 'blocked' || mutation.state === 'conflict',
  );
  const hasPending = remaining.some(
    (mutation) =>
      mutation.state === 'pending' || mutation.state === 'processing',
  );
  const nextAttemptAt = hasAuthBlock
    ? null
    : (remaining
        .filter((mutation) => mutation.state === 'pending')
        .map((mutation) => mutation.nextAttemptAt)
        .sort((a, b) => a - b)[0] ?? null);

  let state: OfflineSyncStatus['state'] = 'idle';
  if (hasAuthBlock || hasBlockedOrConflict || blocked > 0 || conflicts > 0) {
    state = 'blocked';
  } else if (retried > 0 || hasPending) {
    state = 'retrying';
  } else if (synced > 0) {
    state = 'idle';
  }

  emitOutboxChange(scope, remaining);
  notifyOfflineOutboxChanged(scope);
  return {
    state,
    needsSignIn: hasAuthBlock,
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
    entry.lastRefreshedAt = Date.now();
    return refreshOfflineArticleBodies(scope, options.fetchImpl).catch(
      () => false,
    );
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
  const scope = await resolveWritableScope(userScope);
  if (!scope) {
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
  const now = options.now ?? Date.now();
  await withOutboxLock(scope, async () => {
    const mutations = await getOfflineMutations(scope);
    const nextMutations = requeueBlockedMutations(mutations, now);
    const requeued = nextMutations.filter(
      (mutation, index) => mutation !== mutations[index],
    );
    await putRecords('outbox', requeued);
    for (const mutation of requeued) {
      await applyMutationToCachedArticle(
        scope,
        mutation.articleId,
        mutation.type,
      );
    }
    if (requeued.length > 0) {
      emitOutboxChange(scope, nextMutations);
    }
  });
  const result = await replayOfflineMutations(scope, { ...options, now });
  if (result.synced > 0 || result.conflicts > 0) {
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
  const scope = await resolveWritableScope(userScope);
  if (!scope) {
    return { dismissed: 0, remaining: 0, refreshed: false };
  }
  const { dismissed, remaining } = await withOutboxLock(scope, async () => {
    const mutations = await getOfflineMutations(scope);
    const dismissableIds = mutations
      .filter(isDismissableBlockedMutation)
      .map((mutation) => mutation.id);
    if (dismissableIds.length > 0) {
      await replaceRecords('outbox', [], dismissableIds);
    }
    const nextRemaining = await getOfflineMutations(scope);
    if (dismissableIds.length > 0) {
      emitOutboxChange(scope, nextRemaining);
    }
    return {
      dismissed: dismissableIds.length,
      remaining: nextRemaining.length,
    };
  });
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
      : (pending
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
