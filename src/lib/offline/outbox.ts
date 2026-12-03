import {
  getAllRecords,
  getMetaValue,
  normalizeOfflineScope,
  putMetaValue,
  putRecords,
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
  activateOfflineUser,
  applyMutationToCachedArticle,
  applyMutationsToCachedArticles,
  recordServerMutationWatermark,
  refreshOfflineArticleBodies,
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

export function isAuthBlockedMutation(mutation: OfflineMutation): boolean {
  return mutation.state === 'blocked' && mutation.blockedStatus === 401;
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

export function coalesceMutations(
  mutations: OfflineMutation[],
): OfflineMutation[] {
  const kept: OfflineMutation[] = [];
  for (const mutation of orderMutations(mutations)) {
    for (let index = kept.length - 1; index >= 0; index -= 1) {
      const prior = kept[index];
      if (
        prior.scope === mutation.scope &&
        prior.articleId === mutation.articleId &&
        (prior.dedupeKey === mutation.dedupeKey ||
          supersedesMutationType(mutation.type, prior.type))
      ) {
        kept.splice(index, 1);
      }
    }
    kept.push(mutation);
  }
  return kept;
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
    if (mutation.state === 'processing') {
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
export const OFFLINE_OUTBOX_CHANGED_EVENT = OFFLINE_OUTBOX_CHANGE_EVENT;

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
  const needsSignIn = mutations.some(isAuthBlockedMutation);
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

export async function notifyOfflineOutboxChanged(
  userScope: string,
): Promise<void> {
  const scope = normalizeOfflineScope(userScope);
  const mutations = await getOfflineMutations(scope);
  emitOutboxChange(scope, mutations);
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

export function requeueUnauthorizedMutations(
  mutations: OfflineMutation[],
  now = Date.now(),
): OfflineMutation[] {
  return mutations.map((mutation) =>
    isAuthBlockedMutation(mutation)
      ? {
          ...mutation,
          attempts: 0,
          nextAttemptAt: now,
          state: 'pending' as const,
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

export function isOfflineQueueDrained(result: OfflineReplayResult): boolean {
  return (
    result.state !== 'retrying' &&
    result.nextAttemptAt === null &&
    !result.needsSignIn
  );
}

export async function retryUnauthorizedMutations(
  userScope: string,
  now = Date.now(),
): Promise<OfflineMutation[]> {
  const scope = normalizeOfflineScope(userScope);
  const mutations = await getOfflineMutations(scope);
  const nextMutations = requeueUnauthorizedMutations(mutations, now);
  const requeued = nextMutations.filter(
    (mutation, index) => mutation !== mutations[index],
  );
  if (requeued.length === 0) return [];
  await putRecords('outbox', requeued);
  emitOutboxChange(scope, nextMutations);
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
): OfflineMutation {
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
    state: 'pending',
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
  }>,
): Promise<OfflineMutation[]> {
  if (inputs.length === 0) return [];
  return serializeEnqueue(async () => {
    const scope = await activateOfflineUser(userScope);
    const normalizedInputs = inputs.map((input) => {
      const articleId = input.articleId.trim();
      if (!articleId) throw new Error('An article id is required');
      return {
        articleId,
        type: input.type,
        queuedAt: input.queuedAt ?? Date.now(),
        visibleArticleIds: normalizeVisibleArticleIds(input.visibleArticleIds),
      };
    });

    const built = await withOutboxLock(scope, async () => {
      const existing = await getScopedMutations(scope);
      const existingById = new Map(existing.map((item) => [item.id, item]));
      let nextSequence = Math.max(
        Number((await getMetaValue(`outbox-sequence:${scope}`)) || 0),
        0,
        ...existing.map((mutation) => mutation.sequence),
      );
      const items: OfflineMutation[] = [];
      for (const item of normalizedInputs) {
        nextSequence += 1;
        items.push(
          buildMutation(
            scope,
            item.articleId,
            item.type,
            nextSequence,
            item.queuedAt,
            item.visibleArticleIds,
          ),
        );
      }
      const next = coalesceMutations([...existing, ...items]);
      const nextKeys = new Set(next.map((item) => item.id));
      const removed = existing
        .filter((item) => !nextKeys.has(item.id))
        .map((item) => item.id);
      const recordsToWrite = next.filter(
        (item) => existingById.get(item.id) !== item,
      );

      await replaceRecords('outbox', recordsToWrite, removed);
      await putMetaValue(`outbox-sequence:${scope}`, nextSequence);
      await applyMutationsToCachedArticles(
        scope,
        normalizedInputs.map(({ articleId, type }) => ({ articleId, type })),
      );
      emitOutboxChange(scope, next);
      return items;
    });
    void requestOfflineBackgroundSync(scope);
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
  const scope = normalizeOfflineScope(userScope);
  return serializeEnqueue(() =>
    withOutboxLock(scope, async () => {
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
    }),
  );
}

export async function resetPendingOfflineMutations(
  userScope: string,
  now = Date.now(),
): Promise<number> {
  const scope = normalizeOfflineScope(userScope);
  return serializeEnqueue(() =>
    withOutboxLock(scope, async () => {
      const existing = await getScopedMutations(scope);
      const reset = resetPendingMutations(existing, now).filter(
        (mutation, index) => mutation !== existing[index],
      );
      if (reset.length === 0) return 0;
      await putRecords('outbox', reset);
      return reset.length;
    }),
  );
}

export async function removeOfflineMutationsForArticles(
  userScope: string,
  articleIds: string[],
): Promise<number> {
  return serializeEnqueue(async () => {
    const scope = normalizeOfflineScope(userScope);
    const targetIds = new Set(
      articleIds
        .filter((id): id is string => typeof id === 'string')
        .map((id) => id.trim())
        .filter(Boolean),
    );
    if (targetIds.size === 0) return 0;
    return withOutboxLock(scope, async () => {
      const existing = await getScopedMutations(scope);
      const removedIds = existing
        .filter((mutation) => targetIds.has(mutation.articleId))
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
    retryUnauthorized?: boolean;
  },
): Promise<OfflineReplayResult> {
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
  const attempted404SaveIds = new Set<string>();

  if (options.retryUnauthorized) {
    await retryUnauthorizedMutations(scope, lastBatchTime);
  }

  while (remainingBudget > 0) {
    const all = await getOfflineMutations(scope);
    const currentTime = options.now ?? Date.now();
    lastBatchTime = currentTime;
    const result = await replayMutationBatch(
      all,
      async (mutation) => {
        try {
          const requestInit = buildInteractionRequest(mutation);
          const response = await fetchImpl('/api/interactions', {
            ...requestInit,
            signal: AbortSignal.timeout(15_000),
          });
          let parsedError: string | undefined;
          const rawText = await response.text().catch(() => '');
          if (rawText) {
            try {
              const parsed = JSON.parse(rawText) as {
                error?: unknown;
                previousServerStateAt?: unknown;
                serverStateAt?: unknown;
              };
              const prevWatermark =
                typeof parsed.previousServerStateAt === 'number'
                  ? parsed.previousServerStateAt
                  : undefined;
              const nextWatermark =
                typeof parsed.serverStateAt === 'number'
                  ? parsed.serverStateAt
                  : undefined;
              if (prevWatermark !== undefined || nextWatermark !== undefined) {
                const detected = await recordServerMutationWatermark(
                  scope,
                  prevWatermark,
                  nextWatermark,
                );
                if (detected) rollbackDetected = true;
              }
              if (!response.ok && typeof parsed.error === 'string') {
                parsedError = parsed.error;
              }
            } catch {
              // Non-JSON response body (e.g. plain-text 404 or gateway error).
            }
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
    for (const updated of result.updated) {
      if (updated.type === 'save' && updated.blockedStatus === 404) {
        attempted404SaveIds.add(updated.id);
        if (original.get(updated.id)?.blockedStatus !== 404) {
          newlyRetainedSaves += 1;
        }
      }
    }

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
    if (result.lastError) lastError = result.lastError;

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
      break;
    }
  }

  if (newlyRetainedSaves > 0) {
    rollbackDetected = true;
    await putMetaValue(`save-404-rollback:${scope}`, 1);
  }

  const remaining = await getOfflineMutations(scope);
  if (synced > 0) {
    await putMetaValue(`outbox-last-synced:${scope}`, lastBatchTime);
  }
  emitOutboxChange(scope, remaining);
  const needsSignIn = remaining.some(isAuthBlockedMutation);
  const activePending = remaining.filter(
    (mutation) =>
      (mutation.state === 'pending' && mutation.blockedStatus !== 404) ||
      mutation.state === 'processing',
  );
  const nextAttemptAt =
    activePending
      .filter((mutation) => mutation.state === 'pending')
      .map((mutation) => mutation.nextAttemptAt)
      .sort((a, b) => a - b)[0] ?? null;

  let state: OfflineSyncStatus['state'] = 'idle';
  if (retried > 0 || activePending.length > 0) state = 'retrying';
  else if (blocked > 0 || conflicts > 0 || needsSignIn) state = 'blocked';
  else if (synced > 0) state = 'idle';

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
  const scope = normalizeOfflineScope(userScope);
  const now = options.now ?? Date.now();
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
  const result = await replayOfflineMutations(scope, { ...options, now });
  if (result.synced > 0 || result.conflicts > 0 || result.rollbackDetected) {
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
  const scope = normalizeOfflineScope(userScope);
  const mutations = await getOfflineMutations(scope);
  const dismissableIds = mutations
    .filter(isDismissableBlockedMutation)
    .map((mutation) => mutation.id);
  if (dismissableIds.length > 0) {
    await replaceRecords('outbox', [], dismissableIds);
  }
  const remaining = await getOfflineMutations(scope);
  if (dismissableIds.length > 0) {
    emitOutboxChange(scope, remaining);
  }
  const refreshed =
    dismissableIds.length > 0
      ? await refreshCachedSnapshot(scope, {
          force: true,
          fetchImpl: options.fetchImpl,
        })
      : false;
  if (dismissableIds.length > 0) {
    for (const listener of outboxDismissedListeners) {
      listener({ scope, dismissed: dismissableIds.length, refreshed });
    }
  }
  return {
    dismissed: dismissableIds.length,
    remaining: remaining.length,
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
  const lastSyncedAt = await getMetaValue(
    `outbox-last-synced:${normalizeOfflineScope(userScope)}`,
  );
  return {
    state: blocked ? 'blocked' : 'idle',
    needsSignIn: mutations.some(isAuthBlockedMutation),
    pendingCount: pending.length,
    lastSyncedAt: typeof lastSyncedAt === 'number' ? lastSyncedAt : null,
    nextAttemptAt:
      pending
        .map((mutation) => mutation.nextAttemptAt)
        .sort((a, b) => a - b)[0] ?? null,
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
