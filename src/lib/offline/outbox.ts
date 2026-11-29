import {
  getAllRecords,
  getMetaValue,
  normalizeOfflineScope,
  putRecords,
  putMetaValue,
  replaceRecords,
  settleOutboxReplay,
} from './db';
import { mutationDedupeKey } from './state';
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
    typeof window === 'undefined' ||
    typeof window.dispatchEvent !== 'function'
  ) {
    return;
  }
  window.dispatchEvent(
    new CustomEvent(OFFLINE_OUTBOX_CHANGED_EVENT, {
      detail: scope ? { scope } : undefined,
    }),
  );
}

function isAuthBlockedMutation(mutation: OfflineMutation): boolean {
  return (
    mutation.state === 'blocked' &&
    (mutation.blockedStatus === 401 || mutation.blockedStatus === 403)
  );
}

export function coalesceMutations(
  mutations: OfflineMutation[],
): OfflineMutation[] {
  const latestByKey = new Map<string, OfflineMutation>();
  for (const mutation of orderMutations(mutations)) {
    const previous = latestByKey.get(mutation.dedupeKey);
    const merged =
      previous?.state === 'blocked' &&
      previous.blockedStatus === 401 &&
      mutation.state === 'pending'
        ? {
            ...mutation,
            state: 'blocked' as const,
            blockedStatus: 401,
            lastError: previous.lastError ?? 'Unauthorized',
          }
        : mutation;
    latestByKey.set(mutation.dedupeKey, merged);
  }
  return orderMutations([...latestByKey.values()]);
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
  const ready = recovered
    .filter(
      (mutation) =>
        mutation.state === 'pending' && mutation.nextAttemptAt <= currentTime,
    )
    .slice(0, options.maxMutations ?? Number.POSITIVE_INFINITY);

  const removedIds: string[] = [];
  let synced = 0;
  let retried = 0;
  let blocked = 0;
  let conflicts = 0;
  let stopped = false;
  let lastError: string | null = null;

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

function createId(prefix: string): string {
  const uuid = globalThis.crypto?.randomUUID?.();
  return `${prefix}-${uuid || `${Date.now()}-${Math.random().toString(36).slice(2)}`}`;
}

export function requeueBlockedMutations(
  mutations: OfflineMutation[],
  now = Date.now(),
): OfflineMutation[] {
  return mutations.map((mutation) =>
    mutation.state === 'blocked' || mutation.state === 'conflict'
      ? {
          ...mutation,
          ...(mutation.state === 'conflict'
            ? { idempotencyKey: createId('offline-idempotency') }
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

export async function retryUnauthorizedMutations(
  userScope: string,
  now = Date.now(),
): Promise<OfflineMutation[]> {
  const scope = normalizeOfflineScope(userScope);
  const mutations = await getOfflineMutations(scope);
  const unauthorized = mutations.filter(
    (mutation) =>
      mutation.state === 'blocked' && mutation.blockedStatus === 401,
  );
  if (unauthorized.length === 0) return [];
  const requeued = requeueUnauthorizedMutations(unauthorized, now);
  await putRecords('outbox', requeued);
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
  return serializeEnqueue(async () => {
    const scope = await activateOfflineUser(userScope);
    const articleId = input.articleId.trim();
    if (!articleId) throw new Error('An article id is required');

    const existing = await getScopedMutations(scope);
    const nextSequence =
      Math.max(
        Number((await getMetaValue(`outbox-sequence:${scope}`)) || 0),
        ...existing.map((mutation) => mutation.sequence),
      ) + 1;
    const latestArticleQueuedAt = existing
      .filter((mutation) => mutation.articleId === articleId)
      .reduce((max, mutation) => Math.max(max, mutation.queuedAt), 0);
    const queuedAt =
      input.queuedAt ?? Math.max(Date.now(), latestArticleQueuedAt);
    const mutation = buildMutation(
      scope,
      articleId,
      input.type,
      nextSequence,
      queuedAt,
      normalizeVisibleArticleIds(input.visibleArticleIds),
      input.blockedStatus,
      input.lastError,
    );
    const next = coalesceMutations([...existing, mutation]);
    const nextKeys = new Set(next.map((item) => item.id));
    const removed = existing
      .filter((item) => !nextKeys.has(item.id))
      .map((item) => item.id);

    await replaceRecords('outbox', next, removed);
    await putMetaValue(`outbox-sequence:${scope}`, nextSequence);
    await applyMutationToCachedArticle(scope, articleId, input.type);
    notifyOfflineOutboxChanged(scope);
    if (!next.some(isAuthBlockedMutation)) {
      void requestOfflineBackgroundSync(scope);
    }
    return mutation;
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
  const replay = () => replayScopedMutations(scope, options);
  if (typeof navigator !== 'undefined' && navigator.locks) {
    return navigator.locks.request(`feed-me-maybe-outbox:${scope}`, replay);
  }
  return replay();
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
  const fetchImpl = options.fetchImpl ?? fetch;
  const currentTime = options.now ?? Date.now();
  const all = await getOfflineMutations(scope);
  const shouldResumeUnauthorized = Boolean(
    options.resumeUnauthorized || options.retryUnauthorized,
  );
  const candidates = shouldResumeUnauthorized
    ? requeueUnauthorizedMutations(all, currentTime)
    : all;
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
    { now: currentTime, maxMutations: options.maxMutations },
  );

  const original = new Map(all.map((mutation) => [mutation.id, mutation]));
  await settleOutboxReplay(
    result.updated.filter((mutation) => original.get(mutation.id) !== mutation),
    result.removedIds,
  );
  const remaining = await getOfflineMutations(scope);
  if (result.synced > 0) {
    await putMetaValue(`outbox-last-synced:${scope}`, currentTime);
  }
  const hasAuthBlock = remaining.some(isAuthBlockedMutation);
  const nextAttemptAt = hasAuthBlock
    ? null
    : (remaining
        .filter((mutation) => mutation.state === 'pending')
        .map((mutation) => mutation.nextAttemptAt)
        .sort((a, b) => a - b)[0] ?? null);

  let state: OfflineSyncStatus['state'] = 'idle';
  if (hasAuthBlock || result.blocked > 0 || result.conflicts > 0) {
    state = 'blocked';
  } else if (result.retried > 0) {
    state = 'retrying';
  } else if (result.synced > 0) {
    state = 'idle';
  }

  notifyOfflineOutboxChanged(scope);
  return {
    state,
    synced: result.synced,
    retried: result.retried,
    blocked: result.blocked,
    conflicts: result.conflicts,
    remaining: remaining.length,
    nextAttemptAt,
    lastError: result.lastError,
  };
}

export async function retryBlockedOfflineMutations(
  userScope: string,
  options: { fetchImpl?: typeof fetch; now?: number } = {},
): Promise<OfflineReplayResult> {
  const scope = normalizeOfflineScope(userScope);
  const now = options.now ?? Date.now();
  const mutations = await getOfflineMutations(scope);
  const blocked = mutations.filter(
    (mutation) => mutation.state === 'blocked' || mutation.state === 'conflict',
  );
  const requeued = requeueBlockedMutations(blocked, now);
  await putRecords('outbox', requeued);
  return replayOfflineMutations(scope, { ...options, now });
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
  );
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
    syncRegistration.active?.postMessage({
      type: 'FEED_ME_MAYBE_REPLAY_OUTBOX',
      scope: userScope,
    });
  } catch {
    return false;
  }
  return false;
}

export function installOfflineSync(
  userScope: string,
  options: { onReplay?: (result: OfflineReplayResult) => void } = {},
): () => void {
  if (typeof window === 'undefined') return () => undefined;

  let replaying = false;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let lastSnapshotRefreshAt = 0;
  let snapshotRefresh: Promise<boolean> | undefined;

  const refreshSnapshot = (force = false) => {
    if (navigator.onLine === false || snapshotRefresh) return;
    const now = Date.now();
    if (!force && now - lastSnapshotRefreshAt < 5 * 60 * 1_000) return;
    lastSnapshotRefreshAt = now;
    snapshotRefresh = refreshOfflineArticleBodies(userScope).catch(() => false);
    void snapshotRefresh.finally(() => {
      snapshotRefresh = undefined;
    });
  };

  const clearRetryTimer = () => {
    if (retryTimer !== undefined) clearTimeout(retryTimer);
    retryTimer = undefined;
  };

  const scheduleRetry = (result: OfflineReplayResult) => {
    clearRetryTimer();
    if (
      !result.nextAttemptAt ||
      navigator.onLine === false ||
      document.visibilityState === 'hidden'
    ) {
      return;
    }
    retryTimer = setTimeout(
      () => replay({ resumeAuth: false }),
      Math.max(0, result.nextAttemptAt - Date.now()),
    );
  };

  const replay = (
    replayOptions: { forceSnapshot?: boolean; resumeAuth?: boolean } = {},
  ) => {
    const { forceSnapshot = false, resumeAuth = false } = replayOptions;
    if (
      replaying ||
      navigator.onLine === false ||
      document.visibilityState === 'hidden'
    ) {
      return;
    }
    replaying = true;
    clearRetryTimer();
    void (async () => {
      try {
        await snapshotRefresh;
        const result = await replayOfflineMutations(userScope, {
          resumeUnauthorized: resumeAuth,
        });
        options.onReplay?.(result);
        scheduleRetry(result);
        if (result.state !== 'blocked') {
          refreshSnapshot(forceSnapshot || result.synced > 0);
        }
      } finally {
        replaying = false;
      }
    })().catch(() => {
      replaying = false;
    });
  };
  const handleOnline = () => {
    clearRetryTimer();
    replay({ forceSnapshot: true, resumeAuth: true });
  };
  const handleVisibilityChange = () => {
    if (document.visibilityState === 'hidden') {
      clearRetryTimer();
      return;
    }
    replay({ resumeAuth: true });
  };
  const handleWorkerMessage = (event: MessageEvent<unknown>) => {
    const message = event.data as {
      type?: string;
      scope?: string;
      result?: OfflineReplayResult;
    } | null;
    if (
      message?.type === 'FEED_ME_MAYBE_OUTBOX_RESULT' &&
      message.scope === userScope &&
      message.result
    ) {
      options.onReplay?.(message.result);
      return;
    }
    if (
      message?.type === 'FEED_ME_MAYBE_REPLAY_OUTBOX' &&
      (!message.scope || message.scope === userScope)
    ) {
      replay({ resumeAuth: false });
    }
  };

  window.addEventListener('online', handleOnline);
  document.addEventListener('visibilitychange', handleVisibilityChange);
  navigator.serviceWorker?.addEventListener('message', handleWorkerMessage);
  replay({ forceSnapshot: true, resumeAuth: true });
  void requestOfflineBackgroundSync(userScope);

  return () => {
    window.removeEventListener('online', handleOnline);
    document.removeEventListener('visibilitychange', handleVisibilityChange);
    clearRetryTimer();
    navigator.serviceWorker?.removeEventListener(
      'message',
      handleWorkerMessage,
    );
  };
}
