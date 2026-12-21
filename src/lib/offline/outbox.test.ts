import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const memory = vi.hoisted(() => {
  const stores = new Map<string, Map<string, unknown>>();
  const meta = new Map<string, string | number>();
  const keyFor = (_store: string, record: unknown) => {
    const value = record as { key?: string; id?: string };
    return value.key ?? value.id ?? '';
  };

  for (const name of ['articles', 'digests', 'outbox']) {
    stores.set(name, new Map());
  }

  const api = {
    stores,
    meta,
    outboxReads: 0,
    outboxWrites: 0,
    articleWrites: 0,
    reset() {
      for (const records of stores.values()) records.clear();
      meta.clear();
      api.outboxReads = 0;
      api.outboxWrites = 0;
      api.articleWrites = 0;
    },
    normalizeOfflineScope: (scope: string) => scope.trim(),
    scopedKey: (scope: string, id: string) => `${scope}\u0000${id}`,
    async getAllRecords(name: string) {
      if (name === 'outbox') api.outboxReads += 1;
      return [...(stores.get(name)?.values() ?? [])];
    },
    async getMetaValue(key: string) {
      return meta.get(key);
    },
    async getMetaValues(keys: readonly string[]) {
      return new Map(keys.map((key) => [key, meta.get(key)]));
    },
    async putMetaValue(key: string, value: string | number) {
      meta.set(key, value);
    },
    async putMetaValues(
      entries: ReadonlyArray<readonly [string, string | number]>,
    ) {
      for (const [key, value] of entries) meta.set(key, value);
    },
    async updateMetaValues<T>(
      readKeys: readonly string[],
      compute: (values: ReadonlyMap<string, string | number | undefined>) => {
        writes?: ReadonlyArray<readonly [string, string | number]>;
        result: T;
      },
    ) {
      const snapshot = new Map(readKeys.map((key) => [key, meta.get(key)]));
      const { writes, result } = compute(snapshot);
      if (writes) {
        for (const [key, value] of writes) meta.set(key, value);
      }
      return result;
    },
    async clearOfflineStores() {
      for (const records of stores.values()) records.clear();
      meta.clear();
    },
    async putRecords(name: string, records: unknown[]) {
      if (name === 'outbox') api.outboxWrites += 1;
      else if (name === 'articles') api.articleWrites += 1;
      const store = stores.get(name)!;
      for (const record of records) store.set(keyFor(name, record), record);
    },
    async replaceRecords(
      name: string,
      records: unknown[],
      removed: string[] = [],
    ) {
      if (name === 'outbox') api.outboxWrites += 1;
      else if (name === 'articles') api.articleWrites += 1;
      const store = stores.get(name)!;
      for (const key of removed) store.delete(key);
      for (const record of records) store.set(keyFor(name, record), record);
    },
    async commitOutboxBatch(
      records: unknown[],
      removed: string[],
      sequenceKey: string,
      nextSequence: number,
    ) {
      api.outboxWrites += 1;
      const store = stores.get('outbox')!;
      for (const key of removed) store.delete(key);
      for (const record of records) store.set(keyFor('outbox', record), record);
      meta.set(sequenceKey, nextSequence);
    },
    async settleOutboxReplay(
      updated: Array<{ id: string }>,
      removed: string[],
    ) {
      const store = stores.get('outbox')!;
      for (const id of removed) store.delete(id);
      for (const item of updated) {
        if (store.has(item.id)) store.set(item.id, item);
      }
    },
  };
  return api;
});

vi.mock('./db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./db')>();
  return Object.assign(memory, {
    MAX_QUOTA_EVICTION_PASSES: actual.MAX_QUOTA_EVICTION_PASSES,
    isQuotaExceededError: actual.isQuotaExceededError,
    withQuotaRecovery: actual.withQuotaRecovery,
  });
});

vi.mock('$app/navigation', () => ({
  invalidate: vi.fn(async () => undefined),
  goto: vi.fn(async () => undefined),
  refreshAll: vi.fn(async () => undefined),
}));

import { settleSupersededOfflineMutations } from '#lib/client/mutation-lifecycle.ts';
import {
  OFFLINE_OUTBOX_CHANGED_EVENT,
  OFFLINE_OUTBOX_CHANGE_EVENT,
  buildInteractionRequest,
  calculateRetryDelay,
  clearSupersededOfflineMutations,
  clearSupersededOfflineMutationsBatch,
  coalesceMutations,
  dismissBlockedOfflineMutations,
  enqueueOfflineMutation,
  enqueueOfflineMutations,
  getOfflineMutations,
  getOfflineSyncStatus,
  isOfflineQueueDrained,
  removeOfflineMutationsForArticles,
  replayMutationBatch,
  replayOfflineMutations,
  requeueBlockedMutations,
  requeueStrandedReadingCheckpoints,
  resetPendingOfflineMutations,
  retryBlockedOfflineMutations,
  type OfflineOutboxChangeDetail,
} from './outbox';
import { mutationDedupeKey } from './state';
import {
  activateOfflineUser,
  cacheArticles,
  clearOfflinePrivateData,
  getCachedArticleById,
  getCachedArticles,
  getCachedHistoryArticles,
  getCachedSavedArticles,
  persistOfflineGlobalSettings,
} from './store';
import { installOfflineSync } from './sync';
import type { OfflineMutation, OfflineMutationType } from './types';

function mutation(
  sequence: number,
  articleId: string,
  type: OfflineMutationType,
  overrides: Partial<OfflineMutation> = {},
): OfflineMutation {
  return {
    id: `mutation-${sequence}-${articleId}-${type}`,
    idempotencyKey: `idempotency-${sequence}`,
    scope: 'test-user',
    articleId,
    type,
    dedupeKey: mutationDedupeKey(articleId, type),
    sequence,
    queuedAt: sequence,
    attempts: 0,
    nextAttemptAt: 0,
    state: 'pending',
    ...overrides,
  };
}

describe('offline mutation outbox', () => {
  beforeEach(() => {
    memory.reset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('attaches a 15s AbortSignal.timeout when replaying scoped outbox mutations', async () => {
    const queued = mutation(1, 'article-1', 'save');
    await memory.putRecords('outbox', [queued]);
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');
    const fetchImpl = vi.fn<typeof fetch>(async (_input, init) => {
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      return new Response(null, { status: 200 });
    });

    const result = await replayOfflineMutations('test-user', {
      fetchImpl,
      now: 10,
    });

    expect(result).toMatchObject({
      state: 'idle',
      synced: 1,
      remaining: 0,
    });
    expect(timeoutSpy).toHaveBeenCalledOnce();
    expect(timeoutSpy).toHaveBeenCalledWith(15_000);
    expect(fetchImpl).toHaveBeenCalledWith(
      '/api/interactions',
      expect.objectContaining({
        method: 'POST',
        credentials: 'include',
        signal: timeoutSpy.mock.results[0]?.value,
      }),
    );
  });

  it('preserves FIFO order across articles', async () => {
    const sent: string[] = [];
    const result = await replayMutationBatch(
      [
        mutation(3, 'third', 'hide'),
        mutation(1, 'first', 'read'),
        mutation(2, 'second', 'save'),
      ],
      async (item) => {
        sent.push(item.articleId);
        return { ok: true, status: 200 };
      },
      { now: 10 },
    );

    expect(sent).toEqual(['first', 'second', 'third']);
    expect(result.synced).toBe(3);
    expect(result.updated).toEqual([]);
  });

  it('coalesces only the latest state change for each article action group', () => {
    const result = coalesceMutations([
      mutation(1, 'article-1', 'read'),
      mutation(2, 'article-1', 'unread'),
      mutation(3, 'article-1', 'save'),
      mutation(4, 'article-1', 'unsave'),
      mutation(5, 'article-2', 'hide'),
    ]);

    expect(result.map((item) => `${item.articleId}:${item.type}`)).toEqual([
      'article-1:unread',
      'article-1:unsave',
      'article-2:hide',
    ]);
  });

  it('reuses the same mutation record for retries and backs off deterministically', async () => {
    const item = mutation(1, 'article-1', 'save');
    const result = await replayMutationBatch(
      [item],
      async () => ({
        ok: false,
        status: 503,
        error: 'temporarily unavailable',
      }),
      { now: 1_000 },
    );

    expect(result.retried).toBe(1);
    expect(result.stopped).toBe(true);
    expect(result.updated[0]).toMatchObject({
      id: item.id,
      idempotencyKey: item.idempotencyKey,
      attempts: 1,
      state: 'pending',
      nextAttemptAt: 2_000,
    });
    expect(calculateRetryDelay(10)).toBe(300_000);
  });

  it('retains conflicts for explicit resolution instead of dropping user intent', async () => {
    const result = await replayMutationBatch(
      [mutation(1, 'article-1', 'hide')],
      async () => ({ ok: false, status: 409, error: 'server state changed' }),
      { now: 10 },
    );

    expect(result.conflicts).toBe(1);
    expect(result.removedIds).toEqual([]);
    expect(result.updated[0]).toMatchObject({
      state: 'conflict',
      lastError: 'server state changed',
    });
  });

  it('requeues blocked actions with a fresh idempotency key for explicit retry', () => {
    const blocked = mutation(1, 'article-1', 'save', {
      state: 'blocked',
      lastError: 'Unauthorized',
      idempotencyKey: 'stale-key',
    });
    const pending = mutation(2, 'article-2', 'read');
    const conflict = mutation(3, 'article-3', 'hide', {
      state: 'conflict',
      lastError: 'idempotency conflict',
      idempotencyKey: 'conflict-key',
    });
    const result = requeueBlockedMutations([blocked, pending, conflict], 500);

    expect(result[0]).toMatchObject({
      id: blocked.id,
      articleId: 'article-1',
      type: 'save',
      state: 'pending',
      attempts: 0,
      nextAttemptAt: 500,
      lastError: undefined,
    });
    expect(result[0].idempotencyKey).toBe('stale-key');
    expect(result[1]).toEqual(pending);
    expect(result[2]).toMatchObject({ state: 'pending', id: conflict.id });
    expect(result[2].idempotencyKey).not.toBe('conflict-key');
    expect(result[2].idempotencyKey).toMatch(
      /^offline-idempotency-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  });

  it('queues mutations with distinct UUID-formatted mutation and idempotency IDs', async () => {
    const queued = await enqueueOfflineMutation('test-user', {
      articleId: 'article-uuid-1',
      type: 'save',
      queuedAt: 4_200,
    });

    expect(queued.id).toMatch(
      /^offline-mutation-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(queued.idempotencyKey).toMatch(
      /^offline-idempotency-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(queued.id.slice('offline-mutation-'.length)).not.toBe(
      queued.idempotencyKey.slice('offline-idempotency-'.length),
    );
  });

  it('falls back to timestamp-random IDs when crypto.randomUUID is unavailable in insecure contexts', async () => {
    const insecureCrypto = {
      getRandomValues: globalThis.crypto.getRandomValues.bind(
        globalThis.crypto,
      ),
    };
    vi.stubGlobal('crypto', insecureCrypto);

    const queued = await enqueueOfflineMutation('test-user', {
      articleId: 'article-lan-1',
      type: 'save',
      queuedAt: 4_300,
    });

    expect(queued.id).toMatch(/^offline-mutation-\d+-[a-z0-9]+$/);
    expect(queued.idempotencyKey).toMatch(
      /^offline-idempotency-\d+-[a-z0-9]+$/,
    );
    expect(queued.id.slice('offline-mutation-'.length)).not.toBe(
      queued.idempotencyKey.slice('offline-idempotency-'.length),
    );

    vi.stubGlobal('crypto', undefined);
    const conflict = mutation(4, 'article-lan-2', 'hide', {
      state: 'conflict',
      lastError: 'idempotency conflict',
      idempotencyKey: 'conflict-key',
    });
    const [requeued] = requeueBlockedMutations([conflict], 600);
    expect(requeued).toMatchObject({
      id: conflict.id,
      state: 'pending',
      nextAttemptAt: 600,
    });
    expect(requeued.idempotencyKey).not.toBe('conflict-key');
    expect(requeued.idempotencyKey).toMatch(
      /^offline-idempotency-\d+-[a-z0-9]+$/,
    );
  });

  it('resets future pending mutation backoff timers and emits outbox-change only when mutations change', async () => {
    const futurePending = mutation(1, 'article-reset-1', 'save', {
      nextAttemptAt: 10_000,
    });
    const readyPending = mutation(2, 'article-reset-2', 'read', {
      nextAttemptAt: 500,
    });
    const blockedItem = mutation(3, 'article-reset-3', 'hide', {
      state: 'blocked',
      blockedStatus: 500,
      nextAttemptAt: 10_000,
    });
    await memory.putRecords('outbox', [
      futurePending,
      readyPending,
      blockedItem,
    ]);
    memory.outboxWrites = 0;

    const events: OfflineOutboxChangeDetail[] = [];
    vi.stubGlobal('dispatchEvent', (event: Event) => {
      if (event.type === OFFLINE_OUTBOX_CHANGE_EVENT) {
        events.push((event as CustomEvent<OfflineOutboxChangeDetail>).detail);
      }
      return true;
    });

    const resetCount = await resetPendingOfflineMutations('test-user', 1_000);
    expect(resetCount).toBe(1);
    expect(memory.outboxWrites).toBe(1);
    expect(events).toEqual([
      {
        scope: 'test-user',
        pendingCount: 2,
        blocked: true,
        needsSignIn: false,
      },
    ]);
    const stored = await getOfflineMutations('test-user');
    expect(stored.map((item) => item.nextAttemptAt)).toEqual([
      1_000, 500, 10_000,
    ]);

    const noopCount = await resetPendingOfflineMutations('test-user', 1_000);
    expect(noopCount).toBe(0);
    expect(memory.outboxWrites).toBe(1);
    expect(events).toHaveLength(1);
  });

  it('removes scoped mutations for trimmed target article IDs without touching other scopes or empty inputs', async () => {
    const targetOne = mutation(1, 'article-drop-1', 'save');
    const targetTwo = mutation(2, 'article-drop-2', 'hide', {
      state: 'processing',
      processingAt: 100,
    });
    const keepSameScope = mutation(3, 'article-keep', 'read');
    const otherScope = mutation(4, 'article-drop-1', 'save', {
      id: 'other-scope-mutation',
      scope: 'other-user',
    });
    await memory.putRecords('outbox', [
      targetOne,
      targetTwo,
      keepSameScope,
      otherScope,
    ]);
    memory.outboxWrites = 0;

    const events: OfflineOutboxChangeDetail[] = [];
    vi.stubGlobal('dispatchEvent', (event: Event) => {
      if (event.type === OFFLINE_OUTBOX_CHANGE_EVENT) {
        events.push((event as CustomEvent<OfflineOutboxChangeDetail>).detail);
      }
      return true;
    });

    expect(
      await removeOfflineMutationsForArticles('test-user', ['   ', '']),
    ).toBe(0);
    expect(memory.outboxWrites).toBe(0);

    const removed = await removeOfflineMutationsForArticles('test-user', [
      '  article-drop-1  ',
      'article-drop-2',
      'article-drop-1',
    ]);
    expect(removed).toBe(2);
    expect(memory.outboxWrites).toBe(1);
    expect(events).toEqual([
      {
        scope: 'test-user',
        pendingCount: 1,
        blocked: false,
        needsSignIn: false,
      },
    ]);
    expect(
      (await getOfflineMutations('test-user')).map((item) => item.id),
    ).toEqual([keepSameScope.id]);
    expect(
      (await getOfflineMutations('other-user')).map((item) => item.id),
    ).toEqual([otherScope.id]);
  });

  it('aborts fenced outbox mutators when clearOfflinePrivateData increments the generation fence mid-flight', async () => {
    const outboxStore = memory.stores.get('outbox')!;
    const events: OfflineOutboxChangeDetail[] = [];
    vi.stubGlobal('dispatchEvent', (event: Event) => {
      if (event.type === OFFLINE_OUTBOX_CHANGE_EVENT) {
        events.push((event as CustomEvent<OfflineOutboxChangeDetail>).detail);
      }
      return true;
    });

    const runMidFlightClear = async <T>(
      seed: OfflineMutation,
      operation: () => Promise<T>,
    ): Promise<T> => {
      await activateOfflineUser('test-user');
      outboxStore.set(seed.id, seed);
      memory.outboxWrites = 0;
      const originalValues = outboxStore.values.bind(outboxStore);
      let clearDone: Promise<void> | undefined;
      vi.spyOn(outboxStore, 'values').mockImplementationOnce(() => {
        const snapshot = [...originalValues()];
        clearDone = clearOfflinePrivateData();
        return snapshot.values();
      });
      const result = await operation();
      await clearDone;
      vi.restoreAllMocks();
      return result;
    };

    expect(
      await runMidFlightClear(
        mutation(1, 'fenced-reset', 'save', { nextAttemptAt: 9_000 }),
        () => resetPendingOfflineMutations('test-user', 1_000),
      ),
    ).toBe(0);
    expect(memory.outboxWrites).toBe(0);
    expect(outboxStore.size).toBe(0);

    expect(
      await runMidFlightClear(mutation(2, 'fenced-remove', 'hide'), () =>
        removeOfflineMutationsForArticles('test-user', ['fenced-remove']),
      ),
    ).toBe(0);
    expect(memory.outboxWrites).toBe(0);
    expect(outboxStore.size).toBe(0);

    expect(
      await runMidFlightClear(mutation(3, 'fenced-supersede', 'read'), () =>
        clearSupersededOfflineMutations(
          'test-user',
          'fenced-supersede',
          'unread',
        ),
      ),
    ).toEqual([]);
    expect(memory.outboxWrites).toBe(0);
    expect(outboxStore.size).toBe(0);
    expect(events).toEqual([]);

    // Mid-flight clear during post-fence pre-boost restore aborts without writing cached articles or emitting stale events
    await activateOfflineUser('test-user');
    await cacheArticles('test-user', [
      {
        id: 'fenced-post-boost',
        url: 'https://example.com/fenced-post-boost',
        title: 'Fenced Post-Boost Article',
        hidden: true,
        hide_on_open: false,
        hide_reason: 'rejected',
        thumbs_up: false,
        boosted: false,
        thumbs_down: true,
        rejected: true,
      },
    ]);
    await enqueueOfflineMutation('test-user', {
      articleId: 'fenced-post-boost',
      type: 'boost',
      queuedAt: 1_000,
    });
    events.length = 0;
    memory.articleWrites = 0;
    const articlesStore = memory.stores.get('articles')!;
    const originalArticleValues = articlesStore.values.bind(articlesStore);
    let postFenceClearDone: Promise<void> | undefined;
    vi.spyOn(articlesStore, 'values').mockImplementationOnce(() => {
      const snapshot = [...originalArticleValues()];
      postFenceClearDone = clearOfflinePrivateData();
      return snapshot.values();
    });
    expect(
      await clearSupersededOfflineMutations(
        'test-user',
        'fenced-post-boost',
        'unthumbs_up',
      ),
    ).toEqual([]);
    await postFenceClearDone;
    vi.restoreAllMocks();
    expect(memory.articleWrites).toBe(0);
    expect(outboxStore.size).toBe(0);
    expect(articlesStore.size).toBe(0);
    expect(events).toEqual([]);
  });

  it('builds a replay request with a stable idempotency identity', () => {
    const item = mutation(1, 'article-1', 'thumbs_down', {
      id: 'mutation-stable',
      idempotencyKey: 'idempotency-stable',
      queuedAt: 12345,
      visibleArticleIds: ['article-1', 'article-2'],
    });
    const request = buildInteractionRequest(item);

    expect(request).toMatchObject({
      method: 'POST',
      credentials: 'include',
      headers: {
        'X-Offline-Mutation-Id': 'mutation-stable',
        'X-Offline-Idempotency-Key': 'idempotency-stable',
        'X-Offline-Queued-At': '12345',
      },
    });
    expect(request.body).toBe(
      JSON.stringify({
        articleId: 'article-1',
        type: 'thumbs_down',
        queuedAt: 12345,
        visibleArticleIds: ['article-1', 'article-2'],
      }),
    );
  });

  it('replays a reader restore through the versioned interaction contract', () => {
    const request = buildInteractionRequest(
      mutation(1, 'article-1', 'restore', { queuedAt: 67890 }),
    );

    expect(request.body).toBe(
      JSON.stringify({
        articleId: 'article-1',
        type: 'restore',
        queuedAt: 67890,
      }),
    );
    expect(request.headers).toMatchObject({
      'X-Offline-Protocol': 'v1',
      'X-Offline-Idempotency-Key': 'idempotency-1',
      'X-Offline-Queued-At': '67890',
    });
  });

  it('coalesces hide/restore/thumbs_down and thumbs_up/unthumbs_up/boost sequences while preserving cross-domain transitions', () => {
    const coalesced = coalesceMutations([
      mutation(1, 'article-1', 'hide'),
      mutation(2, 'article-1', 'restore'),
      mutation(3, 'article-2', 'thumbs_down'),
      mutation(4, 'article-2', 'restore'),
      mutation(5, 'article-3', 'thumbs_up'),
      mutation(6, 'article-3', 'unthumbs_up'),
      mutation(7, 'article-4', 'thumbs_up'),
      mutation(8, 'article-4', 'boost'),
      mutation(9, 'article-5', 'boost'),
      mutation(10, 'article-5', 'unthumbs_up'),
      mutation(11, 'article-6', 'boost'),
      mutation(12, 'article-6', 'thumbs_up'),
      mutation(13, 'article-7', 'thumbs_down'),
      mutation(14, 'article-7', 'hide'),
      mutation(15, 'article-8', 'unread'),
      mutation(16, 'article-8', 'read'),
      mutation(17, 'article-9', 'thumbs_down'),
      mutation(18, 'article-9', 'unhide'),
      mutation(19, 'article-10', 'boost'),
      mutation(20, 'article-10', 'hide'),
    ]);

    expect(coalesced.map((item) => `${item.articleId}:${item.type}`)).toEqual([
      'article-1:restore',
      'article-2:unthumbs_up',
      'article-2:restore',
      'article-3:thumbs_up',
      'article-3:unthumbs_up',
      'article-4:boost',
      'article-5:restore',
      'article-5:unthumbs_up',
      'article-6:boost',
      'article-7:thumbs_down',
      'article-8:unread',
      'article-8:read',
      'article-9:unthumbs_up',
      'article-9:unhide',
      'article-10:boost',
      'article-10:hide',
    ]);
  });

  it('retains the HTTP status for blocked and conflict actions', async () => {
    const unauthorized = await replayMutationBatch(
      [mutation(1, 'article-1', 'read')],
      async () => ({ ok: false, status: 401, error: 'Unauthorized' }),
      { now: 10 },
    );
    const conflict = await replayMutationBatch(
      [mutation(2, 'article-2', 'hide')],
      async () => ({ ok: false, status: 409, error: 'Conflict' }),
      { now: 10 },
    );

    expect(unauthorized.updated[0]).toMatchObject({
      state: 'blocked',
      blockedStatus: 401,
    });
    expect(conflict.updated[0]).toMatchObject({
      state: 'conflict',
      blockedStatus: 409,
    });
  });

  it('recovers a worker-interrupted processing lease on the next replay', async () => {
    const result = await replayMutationBatch(
      [
        mutation(1, 'article-1', 'read', {
          state: 'processing',
          processingAt: 1,
        }),
      ],
      async () => ({ ok: true, status: 204 }),
      { now: 2 * 60 * 1_000 + 1 },
    );

    expect(result.synced).toBe(1);
    expect(result.updated).toEqual([]);
  });

  it('drops mutations for deleted articles on HTTP 404 without blocking the outbox', async () => {
    const result = await replayMutationBatch(
      [
        mutation(1, 'deleted-article', 'read'),
        mutation(2, 'surviving-article', 'save'),
      ],
      async (item) =>
        item.articleId === 'deleted-article'
          ? { ok: false, status: 404, error: 'Article not found' }
          : { ok: true, status: 200 },
      { now: 10 },
    );

    expect(result.blocked).toBe(0);
    expect(result.synced).toBe(1);
    expect(result.removedIds).toHaveLength(2);
    expect(result.updated).toEqual([]);
  });

  it('coalesces open sequences by collapsing open+unread/thumbs_down, keeping open+read as open, and rewriting open before hide/unhide/restore to hideOnOpen=false', () => {
    const coalesced = coalesceMutations([
      mutation(1, 'article-1', 'open', { hideOnOpen: true }),
      mutation(2, 'article-1', 'open', { hideOnOpen: true }),
      mutation(3, 'article-1', 'restore'),
      mutation(4, 'article-2', 'open', { hideOnOpen: false }),
      mutation(5, 'article-2', 'unread'),
      mutation(6, 'article-3', 'open', { hideOnOpen: true }),
      mutation(7, 'article-3', 'thumbs_down'),
      mutation(8, 'article-4', 'open', { hideOnOpen: true }),
      mutation(9, 'article-4', 'read'),
      mutation(10, 'article-5', 'open', { hideOnOpen: true }),
      mutation(11, 'article-5', 'hide'),
      mutation(12, 'article-6', 'open', { hideOnOpen: true }),
      mutation(13, 'article-6', 'unhide'),
    ]);

    expect(coalesced.map((item) => `${item.articleId}:${item.type}`)).toEqual([
      'article-1:open',
      'article-1:restore',
      'article-2:unread',
      'article-3:thumbs_down',
      'article-4:open',
      'article-5:open',
      'article-5:hide',
      'article-6:open',
      'article-6:unhide',
    ]);
    expect(
      coalesced.find((item) => item.articleId === 'article-1')?.hideOnOpen,
    ).toBe(false);
    expect(
      coalesced.find((item) => item.articleId === 'article-4')?.hideOnOpen,
    ).toBe(true);
    expect(
      coalesced.find((item) => item.articleId === 'article-5')?.hideOnOpen,
    ).toBe(false);
    expect(
      coalesced.find((item) => item.articleId === 'article-6')?.hideOnOpen,
    ).toBe(false);
  });

  it('replays offline and failed-tab open mutations with versioned protocol headers', () => {
    const request = buildInteractionRequest(
      mutation(1, 'article-tab', 'open', {
        id: 'mutation-open-1',
        idempotencyKey: 'open-key-1',
        queuedAt: 54321,
        hideOnOpen: true,
      }),
    );

    expect(request.headers).toMatchObject({
      'X-Offline-Protocol': 'v1',
      'X-Offline-Mutation-Id': 'mutation-open-1',
      'X-Offline-Idempotency-Key': 'open-key-1',
      'X-Offline-Queued-At': '54321',
    });
    expect(request.body).toBe(
      JSON.stringify({
        articleId: 'article-tab',
        type: 'open',
        queuedAt: 54321,
        hideOnOpen: true,
      }),
    );
  });

  it('coalesces prior read/unread when re-opened while halting FIFO replay behind backed-off open mutations', async () => {
    const reopened = coalesceMutations([
      mutation(1, 'article-1', 'open', { hideOnOpen: true }),
      mutation(2, 'article-1', 'unread'),
      mutation(3, 'article-1', 'open', { hideOnOpen: false }),
      mutation(4, 'article-2', 'read'),
      mutation(5, 'article-2', 'open', { hideOnOpen: true }),
    ]);
    expect(reopened.map((item) => `${item.articleId}:${item.type}`)).toEqual([
      'article-1:open',
      'article-2:open',
    ]);
    expect(reopened[0]?.hideOnOpen).toBe(false);

    const sent: string[] = [];
    const halted = await replayMutationBatch(
      [
        mutation(1, 'article-1', 'open', {
          nextAttemptAt: 5_000,
          hideOnOpen: true,
        }),
        mutation(2, 'article-1', 'unread', { nextAttemptAt: 0 }),
        mutation(3, 'article-1', 'restore', { nextAttemptAt: 0 }),
      ],
      async (item) => {
        sent.push(`${item.articleId}:${item.type}`);
        return { ok: true, status: 200 };
      },
      { now: 1_000 },
    );
    expect(sent).toEqual([]);
    expect(halted.stopped).toBe(true);
    expect(halted.updated.map((item) => item.type)).toEqual([
      'open',
      'unread',
      'restore',
    ]);
  });

  it('clears superseded queued open and boost mutations symmetrically when live triage succeeds while preserving unrelated intents', async () => {
    const queuedOpen = mutation(1, 'article-1', 'open', { hideOnOpen: true });
    const queuedRead = mutation(2, 'article-1', 'read');
    const queuedHide = mutation(3, 'article-1', 'hide');
    const queuedSave = mutation(4, 'article-1', 'save');
    await memory.putRecords('outbox', [
      queuedOpen,
      queuedRead,
      queuedHide,
      queuedSave,
    ]);

    // Non-overlapping thumbs_up leaves open, read, hide, and save intact
    expect(
      await clearSupersededOfflineMutations(
        'test-user',
        'article-1',
        'thumbs_up',
      ),
    ).toEqual([]);

    // Live unread supersedes both open and read while leaving hide and save intact
    const removedByUnread = await clearSupersededOfflineMutations(
      'test-user',
      'article-1',
      'unread',
    );
    expect(removedByUnread).toEqual([queuedOpen.id, queuedRead.id]);
    expect([...memory.stores.get('outbox')!.keys()]).toEqual([
      queuedHide.id,
      queuedSave.id,
    ]);

    // Live boost supersedes hide while leaving save intact
    const removedByBoost = await clearSupersededOfflineMutations(
      'test-user',
      'article-1',
      'boost',
    );
    expect(removedByBoost).toEqual([queuedHide.id]);
    expect([...memory.stores.get('outbox')!.keys()]).toEqual([queuedSave.id]);

    // Verify read/unread/thumbs_down clear queued open, while hide/unhide/restore preserve open with hideOnOpen: false
    for (const postOpen of ['unread', 'read', 'thumbs_down'] as const) {
      const entry = mutation(10, `open-${postOpen}`, 'open', {
        hideOnOpen: true,
      });
      await memory.putRecords('outbox', [entry]);
      expect(
        await clearSupersededOfflineMutations(
          'test-user',
          `open-${postOpen}`,
          postOpen,
        ),
      ).toEqual([entry.id]);
      expect(memory.stores.get('outbox')!.has(entry.id)).toBe(false);
    }
    for (const visibilityAction of ['hide', 'unhide', 'restore'] as const) {
      const entry = mutation(15, `open-${visibilityAction}`, 'open', {
        hideOnOpen: true,
      });
      await memory.putRecords('outbox', [entry]);
      const target = new EventTarget();
      vi.stubGlobal('dispatchEvent', target.dispatchEvent.bind(target));
      const receivedChangeEvents: OfflineOutboxChangeDetail[] = [];
      const receivedChangedEvents: Array<{ scope?: string } | undefined> = [];
      target.addEventListener(OFFLINE_OUTBOX_CHANGE_EVENT, (event) => {
        receivedChangeEvents.push(
          (event as CustomEvent<OfflineOutboxChangeDetail>).detail,
        );
      });
      target.addEventListener(OFFLINE_OUTBOX_CHANGED_EVENT, (event) => {
        receivedChangedEvents.push(
          (event as CustomEvent<{ scope?: string } | undefined>).detail,
        );
      });
      try {
        expect(
          await clearSupersededOfflineMutations(
            'test-user',
            `open-${visibilityAction}`,
            visibilityAction,
          ),
        ).toEqual([]);
      } finally {
        vi.unstubAllGlobals();
      }
      expect(memory.stores.get('outbox')!.get(entry.id)).toMatchObject({
        id: entry.id,
        type: 'open',
        hideOnOpen: false,
      });
      expect(receivedChangeEvents).toHaveLength(1);
      expect(receivedChangeEvents[0]?.scope).toBe('test-user');
      expect(receivedChangedEvents).toEqual([{ scope: 'test-user' }]);
    }
    for (const postBoost of [
      'hide',
      'unhide',
      'restore',
      'thumbs_down',
    ] as const) {
      const entry = mutation(20, `boost-${postBoost}`, 'boost');
      await memory.putRecords('outbox', [entry]);
      expect(
        await clearSupersededOfflineMutations(
          'test-user',
          `boost-${postBoost}`,
          postBoost,
        ),
      ).toEqual([entry.id]);
    }
  });

  it('restores pre-boost cached article state on unthumbs_up without deadlocking subsequent offline storage operations', async () => {
    await activateOfflineUser('test-user');
    await cacheArticles('test-user', [
      {
        id: 'boosted-then-unliked',
        url: 'https://example.com/boosted-then-unliked',
        title: 'Boosted Then Unliked Story',
        hidden: true,
        hide_on_open: false,
        hide_reason: 'rejected',
        thumbs_up: false,
        boosted: false,
        thumbs_down: true,
        rejected: true,
      },
    ]);

    const queuedBoost = await enqueueOfflineMutation('test-user', {
      articleId: 'boosted-then-unliked',
      type: 'boost',
      queuedAt: 1_000,
    });

    const boostedBefore = (await getCachedArticles('test-user')).find(
      (item) => item.id === 'boosted-then-unliked',
    );
    expect(boostedBefore).toMatchObject({
      hidden: false,
      thumbs_up: true,
      boosted: true,
      thumbs_down: false,
      rejected: false,
    });
    expect(boostedBefore?.preBoostState).toBeDefined();

    const removed = await clearSupersededOfflineMutations(
      'test-user',
      'boosted-then-unliked',
      'unthumbs_up',
    );
    expect(removed).toEqual([queuedBoost.id]);
    expect(await getOfflineMutations('test-user')).toEqual([]);

    const restored = (await getCachedArticles('test-user')).find(
      (item) => item.id === 'boosted-then-unliked',
    );
    expect(restored).toMatchObject({
      hidden: true,
      hide_on_open: false,
      hide_reason: 'rejected',
      thumbs_up: false,
      boosted: false,
      thumbs_down: true,
      rejected: true,
    });
    expect(restored?.preBoostState).toBeUndefined();

    // Subsequent serialized store operations must resolve without hanging
    await cacheArticles('test-user', [
      {
        id: 'after-unlike-cache',
        url: 'https://example.com/after-unlike-cache',
        title: 'After Unlike Cache Story',
        hidden: false,
      },
    ]);
    const followUpMutation = await enqueueOfflineMutation('test-user', {
      articleId: 'after-unlike-cache',
      type: 'save',
      queuedAt: 2_000,
    });
    expect(followUpMutation.articleId).toBe('after-unlike-cache');
    expect(
      (await getCachedArticles('test-user')).find(
        (item) => item.id === 'after-unlike-cache',
      ),
    ).toMatchObject({
      id: 'after-unlike-cache',
      saved: true,
    });

    // A failure during post-fence cache mirroring is non-fatal and still emits outbox change events
    await cacheArticles('test-user', [
      {
        id: 'boosted-mirror-failure',
        url: 'https://example.com/boosted-mirror-failure',
        title: 'Boosted Mirror Failure Story',
        hidden: true,
        hide_on_open: false,
        hide_reason: 'rejected',
        thumbs_up: false,
        boosted: false,
        thumbs_down: true,
        rejected: true,
      },
    ]);
    const queuedBoostForError = await enqueueOfflineMutation('test-user', {
      articleId: 'boosted-mirror-failure',
      type: 'boost',
      queuedAt: 3_000,
    });
    const events: OfflineOutboxChangeDetail[] = [];
    vi.stubGlobal('dispatchEvent', (event: Event) => {
      if (event.type === OFFLINE_OUTBOX_CHANGE_EVENT) {
        events.push((event as CustomEvent<OfflineOutboxChangeDetail>).detail);
      }
      return true;
    });
    const origReplaceRecords = memory.replaceRecords.bind(memory);
    vi.spyOn(memory, 'replaceRecords').mockImplementation(
      async (name, records, removed) => {
        if (name === 'articles') {
          throw new Error('simulated cache mirror failure');
        }
        return origReplaceRecords(name, records, removed);
      },
    );
    expect(
      await clearSupersededOfflineMutations(
        'test-user',
        'boosted-mirror-failure',
        'unthumbs_up',
      ),
    ).toEqual([queuedBoostForError.id]);
    expect(events).toHaveLength(1);
    expect(events[0]?.scope).toBe('test-user');
  });

  it('preserves captured hideOnOpen intent and idempotencyKey when hideOnOpen changes while offline across 503 backoff, 401 auth recovery, and 409 conflict retries', async () => {
    await persistOfflineGlobalSettings('test-user', { hideOnOpen: true });
    await cacheArticles('test-user', [
      {
        id: 'open-retry-true',
        url: 'https://example.com/open-retry-true',
        title: 'Captured Hide True',
        read: false,
        saved: false,
        hidden: false,
      },
      {
        id: 'open-retry-false',
        url: 'https://example.com/open-retry-false',
        title: 'Captured Hide False',
        read: false,
        saved: false,
        hidden: false,
      },
      {
        id: 'open-coalesced',
        url: 'https://example.com/open-coalesced',
        title: 'Coalesced Open',
        read: false,
        saved: false,
        hidden: false,
      },
    ]);

    // Enqueue first open while hideOnOpen is true (captured from live offline settings)
    const firstQueued = await enqueueOfflineMutation('test-user', {
      articleId: 'open-retry-true',
      type: 'open',
      queuedAt: 1_000,
    });
    expect(firstQueued.hideOnOpen).toBe(true);

    // User flips hideOnOpen to false while still offline
    await persistOfflineGlobalSettings('test-user', { hideOnOpen: false });
    const secondQueued = await enqueueOfflineMutation('test-user', {
      articleId: 'open-retry-false',
      type: 'open',
      queuedAt: 1_100,
    });
    expect(secondQueued.hideOnOpen).toBe(false);

    await enqueueOfflineMutation('test-user', {
      articleId: 'open-coalesced',
      type: 'open',
      queuedAt: 1_150,
    });

    // User flips hideOnOpen back to true while still offline and re-opens open-coalesced
    await persistOfflineGlobalSettings('test-user', { hideOnOpen: true });
    const coalescedQueued = await enqueueOfflineMutation('test-user', {
      articleId: 'open-coalesced',
      type: 'open',
      queuedAt: 1_200,
    });
    expect(coalescedQueued.hideOnOpen).toBe(true);

    expect(await getCachedArticles('test-user')).toMatchObject([
      { id: 'open-coalesced', read: true, hidden: true },
      { id: 'open-retry-false', read: true, hidden: false },
      { id: 'open-retry-true', read: true, hidden: true },
    ]);

    // User flips global hideOnOpen setting again before retries run
    await persistOfflineGlobalSettings('test-user', { hideOnOpen: false });

    const seenRequests: Array<{
      body: Record<string, unknown>;
      idempotencyKey: string | null;
    }> = [];
    let phase: '503' | '401' | '409' | '200' = '503';
    const fetchImpl: typeof fetch = async (input, init) => {
      if (String(input) !== '/api/interactions') {
        return Response.json({ articles: [], savedArticles: [] });
      }
      const headers = new Headers(init?.headers);
      const parsed = JSON.parse(String(init?.body ?? '{}')) as Record<
        string,
        unknown
      >;
      seenRequests.push({
        body: parsed,
        idempotencyKey: headers.get('X-Offline-Idempotency-Key'),
      });
      if (phase === '503') return new Response('Unavailable', { status: 503 });
      if (phase === '401') return new Response('Unauthorized', { status: 401 });
      if (phase === '409') return new Response('Conflict', { status: 409 });
      return Response.json({ ok: true }, { status: 200 });
    };

    // 1. Transient 503 retry preserves hideOnOpen and idempotencyKey
    const backoff = await replayOfflineMutations('test-user', {
      fetchImpl,
      now: 1_500,
    });
    expect(backoff.state).toBe('retrying');
    expect(seenRequests.at(-1)).toEqual({
      body: {
        articleId: 'open-retry-true',
        type: 'open',
        queuedAt: 1_000,
        hideOnOpen: true,
      },
      idempotencyKey: firstQueued.idempotencyKey,
    });

    // 2. 401 auth block + re-authenticated replay preserves hideOnOpen and idempotencyKey
    phase = '401';
    const authBlocked = await replayOfflineMutations('test-user', {
      fetchImpl,
      now: 3_000,
    });
    expect(authBlocked.state).toBe('blocked');

    phase = '409';
    const conflicted = await replayOfflineMutations('test-user', {
      fetchImpl,
      retryUnauthorized: true,
      now: 4_000,
    });
    expect(conflicted).toMatchObject({
      state: 'blocked',
      conflicts: 3,
      remaining: 3,
    });

    // 3. Explicit conflict Retry advances queuedAt while preserving captured hideOnOpen AND original idempotencyKey
    await persistOfflineGlobalSettings('test-user', { hideOnOpen: true });
    seenRequests.length = 0;
    phase = '200';
    const resolved = await retryBlockedOfflineMutations('test-user', {
      fetchImpl,
      now: 5_000,
    });
    expect(resolved).toMatchObject({
      state: 'idle',
      synced: 3,
      conflicts: 0,
      remaining: 0,
    });
    expect(seenRequests).toEqual([
      {
        body: {
          articleId: 'open-retry-true',
          type: 'open',
          queuedAt: 5_000,
          hideOnOpen: true,
        },
        idempotencyKey: firstQueued.idempotencyKey,
      },
      {
        body: {
          articleId: 'open-retry-false',
          type: 'open',
          queuedAt: 5_000,
          hideOnOpen: false,
        },
        idempotencyKey: secondQueued.idempotencyKey,
      },
      {
        body: {
          articleId: 'open-coalesced',
          type: 'open',
          queuedAt: 5_000,
          hideOnOpen: true,
        },
        idempotencyKey: coalescedQueued.idempotencyKey,
      },
    ]);
  });

  it('replays offline opens queued across changing offline hideOnOpen settings against POST /api/interactions while preserving idempotent open evidence across conflict retries', async () => {
    const { createTestDb } = await import('#lib/server/db/test-db.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const { applyArticleState, getArticleState } =
      await import('#lib/server/article-state.ts');
    const { POST: postInteractions } =
      await import('../../routes/api/interactions/+server');

    const testDb = createTestDb('feed-me-maybe-outbox-open-settings-');
    try {
      const db = getDb();
      const baseTime = Date.now();
      db.prepare(
        'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
      ).run(
        'feed-offline-open',
        'https://example.com/feed.xml',
        'Offline Open Feed',
        baseTime - 30_000,
        baseTime - 30_000,
      );
      const insertArticle = db.prepare(
        `INSERT INTO articles
          (id, feed_id, url, title, author, categories, fetched_at, created_at, updated_at)
         VALUES (?, 'feed-offline-open', ?, ?, ?, '["offline"]', ?, ?, ?)`,
      );
      insertArticle.run(
        'offline-setting-true',
        'https://example.com/offline-setting-true',
        'Opened While Hide True',
        'Offline Setting Author A',
        baseTime - 20_000,
        baseTime - 20_000,
        baseTime - 20_000,
      );
      insertArticle.run(
        'offline-setting-false',
        'https://example.com/offline-setting-false',
        'Opened While Hide False',
        'Offline Setting Author B',
        baseTime - 20_000,
        baseTime - 20_000,
        baseTime - 20_000,
      );

      // While offline: user opens first article with hideOnOpen=true, then toggles hideOnOpen=false and opens second article
      await persistOfflineGlobalSettings('test-user', { hideOnOpen: true });
      const firstOpen = await enqueueOfflineMutation('test-user', {
        articleId: 'offline-setting-true',
        type: 'open',
        queuedAt: baseTime - 10_000,
      });
      await persistOfflineGlobalSettings('test-user', { hideOnOpen: false });
      const secondOpen = await enqueueOfflineMutation('test-user', {
        articleId: 'offline-setting-false',
        type: 'open',
        queuedAt: baseTime - 9_000,
      });

      // Meanwhile on server: hide_on_open flips to true and an explicit read/unread edit creates a 409 conflict on offline-setting-true
      db.prepare(
        "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('hide_on_open', 'true', ?)",
      ).run(baseTime - 5_000);
      applyArticleState({
        articleIds: ['offline-setting-true'],
        action: 'read',
      });
      applyArticleState({
        articleIds: ['offline-setting-true'],
        action: 'unread',
      });

      const fetchImpl: typeof fetch = async (input, init) => {
        if (String(input) === '/api/interactions') {
          return postInteractions({
            request: new Request('http://localhost/api/interactions', init),
            locals: { sessionId: 'sess-offline-open' },
          } as never);
        }
        return Response.json({ articles: [], savedArticles: [] });
      };

      const initialReplay = await replayOfflineMutations('test-user', {
        fetchImpl,
        now: baseTime,
      });
      expect(initialReplay).toMatchObject({
        state: 'blocked',
        synced: 1,
        conflicts: 1,
        remaining: 1,
      });

      // Second article replayed cleanly using its captured hideOnOpen=false despite server hide_on_open='true'
      expect(getArticleState('offline-setting-false')).toMatchObject({
        read: true,
        hidden: false,
      });

      // Server flips hide_on_open to 'false' before user clicks Retry on conflicted first open
      db.prepare(
        "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('hide_on_open', 'false', ?)",
      ).run(baseTime + 1_000);

      const retried = await retryBlockedOfflineMutations('test-user', {
        fetchImpl,
        now: baseTime + 5_000,
      });
      expect(retried).toMatchObject({
        state: 'idle',
        synced: 1,
        conflicts: 0,
        remaining: 0,
      });

      // First article honored its captured hideOnOpen=true despite server hide_on_open='false'
      expect(getArticleState('offline-setting-true')).toMatchObject({
        read: true,
        hidden: true,
      });

      // Re-sending the retried open with its preserved idempotencyKey hits existingMutation (idempotent: true) and keeps evidence_count at 1
      const duplicateRes = await postInteractions({
        request: new Request(
          'http://localhost/api/interactions',
          buildInteractionRequest({
            ...firstOpen,
            queuedAt: baseTime + 5_000,
          }),
        ),
        locals: { sessionId: 'sess-offline-open' },
      } as never);
      expect(duplicateRes.status).toBe(200);
      expect(await duplicateRes.json()).toMatchObject({ idempotent: true });
      expect(
        db
          .prepare(
            "SELECT polarity, evidence_count FROM user_preference_memory WHERE label = 'author:offline_setting_author_a'",
          )
          .all(),
      ).toEqual([{ polarity: 'positive', evidence_count: 1 }]);
      expect(
        db
          .prepare(
            "SELECT polarity, evidence_count FROM user_preference_memory WHERE label = 'author:offline_setting_author_b'",
          )
          .all(),
      ).toEqual([{ polarity: 'positive', evidence_count: 1 }]);
      expect(secondOpen.hideOnOpen).toBe(false);
    } finally {
      testDb.cleanup();
    }
  });

  it('replays submitArticleOpenIntent fallback opens through a 409 conflict while preserving hide_on_open retry provenance across server recovery and offline cache', async () => {
    const { submitArticleOpenIntent } =
      await import('#lib/client/open-article.ts');
    const { createTestDb } = await import('#lib/server/db/test-db.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const { applyArticleState, getArticleState, listRecoveryArticles } =
      await import('#lib/server/article-state.ts');
    const { POST: postInteractions } =
      await import('../../routes/api/interactions/+server');
    const { GET: getOfflineBootstrap } =
      await import('../../routes/api/offline/articles/+server');

    const testDb = createTestDb('feed-me-maybe-outbox-open-conflict-prov-');
    try {
      const db = getDb();
      const baseTime = Date.now();
      db.prepare(
        'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
      ).run(
        'feed-conflict-open',
        'https://example.com/conflict-feed.xml',
        'Conflict Open Feed',
        baseTime - 30_000,
        baseTime - 30_000,
      );
      db.prepare(
        `INSERT INTO articles
          (id, feed_id, url, title, author, categories, fetched_at, created_at, updated_at)
         VALUES ('conflict-open-1', 'feed-conflict-open', 'https://example.com/conflict-open-1', 'Conflict Open Story', 'Conflict Provenance Author', '["systems"]', ?, ?, ?)`,
      ).run(baseTime - 20_000, baseTime - 20_000, baseTime - 20_000);

      // Online external-tab open drops mid-flight (502) and falls back to offline outbox with captured hideOnOpen=true
      const fallbackOutcome = await submitArticleOpenIntent({
        scope: 'test-user',
        article: {
          id: 'conflict-open-1',
          url: 'https://example.com/conflict-open-1',
          title: 'Conflict Open Story',
          feed_id: 'feed-conflict-open',
          feed_title: 'Conflict Open Feed',
          read: false,
          saved: false,
          hidden: false,
        },
        hideOnOpen: true,
        queuedAt: baseTime - 10_000,
        isOnline: true,
        fetchImpl: async () => new Response('Bad gateway', { status: 502 }),
      });
      expect(fallbackOutcome.mode).toBe('queued');

      // Server receives an intervening read -> unread edit (creating a 409 conflict) and flips hide_on_open to 'false'
      applyArticleState({
        articleIds: ['conflict-open-1'],
        action: 'read',
      });
      applyArticleState({
        articleIds: ['conflict-open-1'],
        action: 'unread',
      });
      db.prepare(
        "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('hide_on_open', 'false', ?)",
      ).run(baseTime - 2_000);

      const fetchImpl: typeof fetch = async (input, init) => {
        const urlStr = String(input);
        if (urlStr === '/api/interactions') {
          return postInteractions({
            request: new Request('http://localhost/api/interactions', init),
            locals: { sessionId: 'sess-conflict-open', userId: 'test-user' },
          } as never);
        }
        if (urlStr.startsWith('/api/offline/articles')) {
          return getOfflineBootstrap({
            url: new URL(urlStr, 'http://localhost'),
            locals: { sessionId: 'sess-conflict-open', userId: 'test-user' },
          } as never);
        }
        return Response.json({ articles: [], savedArticles: [] });
      };

      const firstReplay = await replayOfflineMutations('test-user', {
        fetchImpl,
        now: baseTime,
      });
      expect(firstReplay).toMatchObject({
        state: 'blocked',
        synced: 0,
        conflicts: 1,
        remaining: 1,
      });
      const [conflictedMutation] = await getOfflineMutations('test-user');
      expect(conflictedMutation).toMatchObject({
        articleId: 'conflict-open-1',
        type: 'open',
        state: 'conflict',
        blockedStatus: 409,
        hideOnOpen: true,
        idempotencyKey: fallbackOutcome.idempotencyKey,
      });

      const retried = await retryBlockedOfflineMutations('test-user', {
        fetchImpl,
        now: baseTime + 5_000,
      });
      expect(retried).toMatchObject({
        state: 'idle',
        synced: 1,
        conflicts: 0,
        remaining: 0,
      });

      expect(getArticleState('conflict-open-1')).toMatchObject({
        read: true,
        hidden: true,
      });

      // Server preserves hide_on_open auto-hide provenance (excluded from actionable default recovery, included under reason='hide_on_open')
      expect(
        listRecoveryArticles({ reason: 'actionable' }).articles.map(
          (a) => a.id,
        ),
      ).not.toContain('conflict-open-1');
      const openHiddenRecovery = listRecoveryArticles({
        reason: 'hide_on_open',
      });
      expect(
        openHiddenRecovery.articles.find((a) => a.id === 'conflict-open-1'),
      ).toMatchObject({
        id: 'conflict-open-1',
        hideReason: 'hide_on_open',
      });

      // Refreshed IndexedDB snapshot also preserves hide_reason: 'hide_on_open'
      const cachedRecovery = await getCachedArticles('test-user');
      expect(
        cachedRecovery.find((a) => a.id === 'conflict-open-1'),
      ).toMatchObject({
        id: 'conflict-open-1',
        read: true,
        hidden: true,
        hide_reason: 'hide_on_open',
      });

      // Cross-channel online retry with the original idempotencyKey hits existingMutation (idempotent: true) and keeps evidence_count at 1
      const crossChannelDuplicate = await postInteractions({
        request: new Request('http://localhost/api/interactions', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Idempotency-Key': fallbackOutcome.idempotencyKey,
          },
          body: JSON.stringify({
            articleId: 'conflict-open-1',
            type: 'open',
            idempotencyKey: fallbackOutcome.idempotencyKey,
            hideOnOpen: true,
          }),
        }),
        locals: { sessionId: 'sess-conflict-open', userId: 'test-user' },
      } as never);
      expect(crossChannelDuplicate.status).toBe(200);
      expect(await crossChannelDuplicate.json()).toMatchObject({
        idempotent: true,
      });
      expect(
        db
          .prepare(
            "SELECT polarity, evidence_count FROM user_preference_memory WHERE label = 'author:conflict_provenance_author'",
          )
          .all(),
      ).toEqual([{ polarity: 'positive', evidence_count: 1 }]);
    } finally {
      testDb.cleanup();
    }
  });

  it('coalesces conflicting cross-group reactions and clears superseded queued mutations', async () => {
    const coalesced = coalesceMutations([
      mutation(1, 'article-1', 'thumbs_up'),
      mutation(2, 'article-1', 'thumbs_down'),
      mutation(3, 'article-2', 'hide'),
      mutation(4, 'article-2', 'boost'),
    ]);
    expect(coalesced.map((item) => `${item.articleId}:${item.type}`)).toEqual([
      'article-1:thumbs_down',
      'article-2:boost',
    ]);

    const staleSave = mutation(1, 'article-3', 'save');
    const unrelatedRead = mutation(2, 'article-3', 'read');
    const outboxStore = memory.stores.get('outbox')!;
    outboxStore.set(staleSave.id, staleSave);
    outboxStore.set(unrelatedRead.id, unrelatedRead);

    await clearSupersededOfflineMutations('test-user', 'article-3', 'unsave');
    expect(
      [...outboxStore.values()].map((m) => (m as OfflineMutation).type),
    ).toEqual(['read']);
  });

  it('halts strict FIFO replay when head item is backing off and reports retrying until queue drains', async () => {
    const sent: string[] = [];
    const batchResult = await replayMutationBatch(
      [
        mutation(1, 'first-backoff', 'save', { nextAttemptAt: 5_000 }),
        mutation(2, 'second-ready', 'read', { nextAttemptAt: 0 }),
      ],
      async (item) => {
        sent.push(item.articleId);
        return { ok: true, status: 200 };
      },
      { now: 1_000 },
    );
    expect(sent).toEqual([]);
    expect(batchResult.stopped).toBe(true);

    const backingOff = mutation(1, 'article-backoff', 'save', {
      nextAttemptAt: 5_000,
    });
    memory.stores.get('outbox')!.set(backingOff.id, backingOff);
    const replayResult = await replayOfflineMutations('test-user', {
      fetchImpl: vi.fn<typeof fetch>(),
      now: 1_000,
    });
    expect(replayResult.state).toBe('retrying');
    expect(isOfflineQueueDrained(replayResult)).toBe(false);
  });

  it('batches 200 offline restores across cached and uncached page-boundary IDs in 1 outbox write and 1 articles write', async () => {
    const articlesStore = memory.stores.get('articles')!;
    const outboxStore = memory.stores.get('outbox')!;
    // Seed 100 cached recovery items (rec-001..rec-100); rec-101..rec-200 represent uncached page-boundary items
    for (let i = 1; i <= 100; i += 1) {
      const id = `rec-${String(i).padStart(3, '0')}`;
      articlesStore.set(`test-user\u0000${id}`, {
        key: `test-user\u0000${id}`,
        scope: 'test-user',
        cacheVersion: 'v1',
        id,
        url: `https://example.com/${id}`,
        title: `Recovery ${id}`,
        read: false,
        saved: false,
        hidden: i % 2 === 1,
        rejected: i % 2 === 0,
        thumbs_down: false,
        hide_reason: i % 2 === 1 ? 'preference_model' : 'rejected',
        cachedAt: 1_000,
        updatedAt: 1_000,
      });
    }
    // Pre-seed a superseded 'hide' mutation on rec-050 to verify dedupe replacement in the same single outbox pass
    const prior = mutation(1, 'rec-050', 'hide');
    outboxStore.set(prior.id, prior);

    const target = new EventTarget();
    vi.stubGlobal('dispatchEvent', target.dispatchEvent.bind(target));
    const emittedDetails: OfflineOutboxChangeDetail[] = [];
    target.addEventListener(OFFLINE_OUTBOX_CHANGE_EVENT, (event) => {
      emittedDetails.push(
        (event as CustomEvent<OfflineOutboxChangeDetail>).detail,
      );
    });

    const inputs = Array.from({ length: 200 }, (_, index) => ({
      articleId: `rec-${String(index + 1).padStart(3, '0')}`,
      type: 'restore' as const,
      queuedAt: 5_000 + index,
    }));

    const queued = await enqueueOfflineMutations('test-user', inputs);

    expect(queued).toHaveLength(200);
    expect(memory.outboxWrites).toBe(1);
    expect(memory.articleWrites).toBe(1);
    expect(outboxStore.size).toBe(200);
    expect(outboxStore.has(prior.id)).toBe(false);
    expect(emittedDetails).toEqual([
      {
        scope: 'test-user',
        pendingCount: 200,
        blocked: false,
        needsSignIn: false,
      },
    ]);

    // Cached items (1..100) have hidden/rejected/hide_reason cleared, while uncached IDs (101..200) did not create stub cache entries
    expect(articlesStore.size).toBe(100);
    expect(articlesStore.get('test-user\u0000rec-001')).toMatchObject({
      hidden: false,
      rejected: false,
      thumbs_down: false,
      hide_reason: null,
    });
    expect(articlesStore.get('test-user\u0000rec-002')).toMatchObject({
      hidden: false,
      rejected: false,
      thumbs_down: false,
      hide_reason: null,
    });
  });

  it('advances queuedAt on conflict retries (rotating non-open keys while keeping open keys stable) and preserves queuedAt on HTTP 401 and 404 blocked records', () => {
    const unauthorized = mutation(1, 'article-1', 'save', {
      state: 'blocked',
      blockedStatus: 401,
      queuedAt: 1_000,
      idempotencyKey: 'auth-key-1',
    });
    const missingOpen = mutation(2, 'article-missing', 'open', {
      state: 'blocked',
      blockedStatus: 404,
      queuedAt: 1_100,
      idempotencyKey: 'missing-open-key',
      hideOnOpen: true,
    });
    const conflictHide = mutation(3, 'article-2', 'hide', {
      state: 'conflict',
      blockedStatus: 409,
      queuedAt: 1_200,
      idempotencyKey: 'conflict-key-2',
    });
    const conflictOpen = mutation(4, 'article-3', 'open', {
      state: 'conflict',
      blockedStatus: 409,
      queuedAt: 1_300,
      idempotencyKey: 'conflict-open-key-3',
      hideOnOpen: false,
    });

    const requeued = requeueBlockedMutations(
      [unauthorized, missingOpen, conflictHide, conflictOpen],
      2_500,
    );

    expect(requeued[0]).toMatchObject({
      id: unauthorized.id,
      state: 'pending',
      queuedAt: 1_000,
      idempotencyKey: 'auth-key-1',
      nextAttemptAt: 2_500,
    });
    expect(requeued[1]).toMatchObject({
      id: missingOpen.id,
      state: 'pending',
      queuedAt: 1_100,
      idempotencyKey: 'missing-open-key',
      hideOnOpen: true,
      nextAttemptAt: 2_500,
    });
    expect(requeued[2]).toMatchObject({
      id: conflictHide.id,
      state: 'pending',
      queuedAt: 2_500,
      nextAttemptAt: 2_500,
    });
    expect(requeued[2].idempotencyKey).not.toBe('conflict-key-2');
    expect(requeued[3]).toMatchObject({
      id: conflictOpen.id,
      state: 'pending',
      queuedAt: 2_500,
      idempotencyKey: 'conflict-open-key-3',
      hideOnOpen: false,
      nextAttemptAt: 2_500,
    });

    // Monotonic guard under clock skew
    const skewed = requeueBlockedMutations([conflictHide, conflictOpen], 1_100);
    expect(skewed[0].queuedAt).toBe(1_301);
    expect(skewed[1]).toMatchObject({
      queuedAt: 1_301,
      idempotencyKey: 'conflict-open-key-3',
      hideOnOpen: false,
    });
  });

  it('clears a 409 conflict on POST /api/interactions via retryBlockedOfflineMutations while preserving 401 queuedAt', async () => {
    const enqueued = await enqueueOfflineMutation('test-user', {
      articleId: 'article-conflict',
      type: 'save',
      queuedAt: 1_000,
    });
    const serverExplicitEditAt = 2_000;
    const seenRequests: Array<{
      queuedAt: number;
      idempotencyKey: string | null;
      queuedHeader: string | null;
    }> = [];

    const fetchImpl: typeof fetch = async (input, init) => {
      if (String(input) !== '/api/interactions') {
        return Response.json({ articles: [], savedArticles: [] });
      }
      const headers = new Headers(init?.headers);
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        queuedAt: number;
      };
      seenRequests.push({
        queuedAt: body.queuedAt,
        idempotencyKey: headers.get('X-Offline-Idempotency-Key'),
        queuedHeader: headers.get('X-Offline-Queued-At'),
      });
      if (body.queuedAt < serverExplicitEditAt) {
        return new Response('Article state changed on the server', {
          status: 409,
        });
      }
      return Response.json({ ok: true }, { status: 200 });
    };

    const initialReplay = await replayOfflineMutations('test-user', {
      fetchImpl,
      now: 1_500,
    });
    expect(initialReplay).toMatchObject({
      state: 'blocked',
      conflicts: 1,
      synced: 0,
      remaining: 1,
    });

    const retried = await retryBlockedOfflineMutations('test-user', {
      fetchImpl,
      now: 2_500,
    });
    expect(retried).toMatchObject({
      state: 'idle',
      synced: 1,
      conflicts: 0,
      blocked: 0,
      remaining: 0,
    });
    expect(seenRequests).toHaveLength(2);
    expect(seenRequests[0]).toEqual({
      queuedAt: 1_000,
      idempotencyKey: enqueued.idempotencyKey,
      queuedHeader: '1000',
    });
    expect(seenRequests[1].queuedAt).toBe(2_500);
    expect(seenRequests[1].queuedHeader).toBe('2500');
    expect(seenRequests[1].idempotencyKey).not.toBe(enqueued.idempotencyKey);
    expect(await getOfflineMutations('test-user')).toEqual([]);

    // Verify 401 blocked record keeps original queuedAt across retry so server still detects newer edits
    const authEnqueued = await enqueueOfflineMutation('test-user', {
      articleId: 'article-401',
      type: 'hide',
      queuedAt: 1_000,
    });
    await replayOfflineMutations('test-user', {
      fetchImpl: async () => new Response('Unauthorized', { status: 401 }),
      now: 1_500,
    });

    let retriedAuthBodyQueuedAt = 0;
    let retriedAuthKey: string | null = null;
    await retryBlockedOfflineMutations('test-user', {
      fetchImpl: async (input, init) => {
        if (String(input) !== '/api/interactions') {
          return Response.json({ articles: [], savedArticles: [] });
        }
        const headers = new Headers(init?.headers);
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          queuedAt: number;
        };
        retriedAuthBodyQueuedAt = body.queuedAt;
        retriedAuthKey = headers.get('X-Offline-Idempotency-Key');
        return Response.json({ ok: true }, { status: 200 });
      },
      now: 3_000,
    });
    expect(retriedAuthBodyQueuedAt).toBe(1_000);
    expect(retriedAuthKey).toBe(authEnqueued.idempotencyKey);
  });

  it('emits outbox change events immediately on enqueue, replay, retry, and dismiss', async () => {
    const target = new EventTarget();
    vi.stubGlobal('dispatchEvent', target.dispatchEvent.bind(target));
    const events: OfflineOutboxChangeDetail[] = [];
    target.addEventListener(OFFLINE_OUTBOX_CHANGE_EVENT, (event) => {
      events.push((event as CustomEvent<OfflineOutboxChangeDetail>).detail);
    });

    await enqueueOfflineMutation('test-user', {
      articleId: 'article-1',
      type: 'save',
      queuedAt: 100,
    });
    expect(events.at(-1)).toEqual({
      scope: 'test-user',
      pendingCount: 1,
      blocked: false,
      needsSignIn: false,
    });

    await enqueueOfflineMutation('test-user', {
      articleId: 'article-2',
      type: 'restore',
      queuedAt: 200,
    });
    expect(events.at(-1)).toEqual({
      scope: 'test-user',
      pendingCount: 2,
      blocked: false,
      needsSignIn: false,
    });

    await replayOfflineMutations('test-user', {
      fetchImpl: async (_input, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          articleId: string;
        };
        return body.articleId === 'article-1'
          ? Response.json({ ok: true }, { status: 200 })
          : new Response('Conflict', { status: 409 });
      },
      now: 300,
    });
    expect(events.at(-1)).toEqual({
      scope: 'test-user',
      pendingCount: 0,
      blocked: true,
      needsSignIn: false,
    });

    await retryBlockedOfflineMutations('test-user', {
      fetchImpl: async (input) =>
        String(input) === '/api/interactions'
          ? Response.json({ ok: true }, { status: 200 })
          : Response.json({ articles: [], savedArticles: [] }),
      now: 400,
    });
    expect(events.at(-1)).toEqual({
      scope: 'test-user',
      pendingCount: 0,
      blocked: false,
      needsSignIn: false,
    });

    await enqueueOfflineMutation('test-user', {
      articleId: 'article-3',
      type: 'hide',
      queuedAt: 500,
    });
    await replayOfflineMutations('test-user', {
      fetchImpl: async () => new Response('Conflict', { status: 409 }),
      now: 600,
    });
    expect(events.at(-1)?.blocked).toBe(true);

    await dismissBlockedOfflineMutations('test-user', {
      fetchImpl: async () => Response.json({ articles: [], savedArticles: [] }),
    });
    expect(events.at(-1)).toEqual({
      scope: 'test-user',
      pendingCount: 0,
      blocked: false,
      needsSignIn: false,
    });
  });

  it('retries conflict mutations with a fresh queuedAt and idempotencyKey and clears blocked status', async () => {
    await cacheArticles('test-user', [
      {
        id: 'article-retry',
        url: 'https://example.com/retry',
        title: 'Retry Story',
        saved: false,
      },
    ]);
    const staleConflict = mutation(1, 'article-retry', 'save', {
      queuedAt: 100,
      idempotencyKey: 'old-conflict-key',
      state: 'conflict',
      blockedStatus: 409,
      lastError: 'Article state changed more recently on the server',
    });
    memory.stores.get('outbox')!.set(staleConflict.id, staleConflict);

    const seenInteractionRequests: Array<{
      queuedAtHeader: string | null;
      idempotencyHeader: string | null;
      body: Record<string, unknown>;
    }> = [];

    const result = await retryBlockedOfflineMutations('test-user', {
      now: 9_500,
      fetchImpl: async (input, init) => {
        const url = String(input);
        if (url === '/api/interactions') {
          const headers = new Headers(init?.headers);
          seenInteractionRequests.push({
            queuedAtHeader: headers.get('x-offline-queued-at'),
            idempotencyHeader: headers.get('x-offline-idempotency-key'),
            body: JSON.parse(String(init?.body || '{}')) as Record<
              string,
              unknown
            >,
          });
          return Response.json({ success: true }, { status: 200 });
        }
        return Response.json({
          articles: [],
          savedArticles: [
            {
              id: 'article-retry',
              url: 'https://example.com/retry',
              title: 'Retry Story',
              saved: true,
            },
          ],
        });
      },
    });

    expect(result).toMatchObject({
      state: 'idle',
      synced: 1,
      conflicts: 0,
      blocked: 0,
      remaining: 0,
    });
    expect(seenInteractionRequests).toHaveLength(1);
    expect(seenInteractionRequests[0].queuedAtHeader).toBe('9500');
    expect(seenInteractionRequests[0].body.queuedAt).toBe(9_500);
    expect(seenInteractionRequests[0].idempotencyHeader).not.toBe(
      'old-conflict-key',
    );
    expect(await getOfflineSyncStatus('test-user')).toMatchObject({
      state: 'idle',
      pendingCount: 0,
    });
    expect(await getCachedArticles('test-user')).toMatchObject([
      { id: 'article-retry', saved: true },
    ]);

    // Conflicted open retries advance queuedAt without rotating idempotencyKey and preserve captured hideOnOpen
    const conflictedOpen = mutation(2, 'article-retry', 'open', {
      queuedAt: 200,
      idempotencyKey: 'stable-open-key',
      hideOnOpen: true,
      state: 'conflict',
      blockedStatus: 409,
      lastError: 'Article state changed more recently on the server',
    });
    const requeuedOpen = requeueBlockedMutations([conflictedOpen], 12_000);
    expect(requeuedOpen).toMatchObject([
      {
        id: conflictedOpen.id,
        type: 'open',
        idempotencyKey: 'stable-open-key',
        hideOnOpen: true,
        queuedAt: 12_000,
        state: 'pending',
      },
    ]);
  });

  it('dismisses conflict and non-auth blocked entries, preserves 401 entries when present, and refreshes cached articles', async () => {
    await cacheArticles('test-user', [
      {
        id: 'article-conflict',
        url: 'https://example.com/conflict',
        title: 'Conflict Story',
        saved: true,
        hidden: true,
      },
    ]);
    const conflictEntry = mutation(1, 'article-conflict', 'save', {
      state: 'conflict',
      blockedStatus: 409,
      lastError: 'Conflict',
    });
    const nonAuthBlocked = mutation(2, 'article-conflict', 'hide', {
      state: 'blocked',
      blockedStatus: 400,
      lastError: 'Invalid request',
    });
    memory.stores.get('outbox')!.set(conflictEntry.id, conflictEntry);
    memory.stores.get('outbox')!.set(nonAuthBlocked.id, nonAuthBlocked);

    const dismissed = await dismissBlockedOfflineMutations('test-user', {
      fetchImpl: async () =>
        Response.json({
          articles: [
            {
              id: 'article-conflict',
              url: 'https://example.com/conflict',
              title: 'Conflict Story',
              saved: false,
              hidden: false,
            },
          ],
          savedArticles: [],
        }),
    });

    expect(dismissed).toEqual({
      dismissed: 2,
      remaining: 0,
      refreshed: true,
    });
    expect(await getOfflineSyncStatus('test-user')).toMatchObject({
      state: 'idle',
      needsSignIn: false,
      pendingCount: 0,
    });
    expect(await getCachedArticles('test-user')).toMatchObject([
      { id: 'article-conflict', saved: false, hidden: false },
    ]);

    // 401 auth-blocked entries remain queued with original queuedAt preserved
    const authBlocked = mutation(3, 'article-auth', 'save', {
      queuedAt: 777,
      state: 'blocked',
      blockedStatus: 401,
      lastError: 'Unauthorized',
    });
    memory.stores.get('outbox')!.set(authBlocked.id, authBlocked);

    const authResult = await dismissBlockedOfflineMutations('test-user', {
      fetchImpl: async () => Response.json({ articles: [], savedArticles: [] }),
    });
    expect(authResult.dismissed).toBe(0);
    expect(await getOfflineMutations('test-user')).toMatchObject([
      { id: authBlocked.id, queuedAt: 777, blockedStatus: 401 },
    ]);
  });

  it('refreshes cached snapshots when installOfflineSync records conflicts and preserves queuedAt on 401 recovery', async () => {
    const listeners = new Map<string, Set<EventListener>>();
    const addListener = (type: string, cb: EventListener) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(cb);
    };
    const removeListener = (type: string, cb: EventListener) => {
      listeners.get(type)?.delete(cb);
    };

    vi.stubGlobal('window', {
      addEventListener: addListener,
      removeEventListener: removeListener,
      dispatchEvent: (event: Event) => {
        for (const cb of listeners.get(event.type) ?? []) cb(event);
        return true;
      },
    });
    vi.stubGlobal('document', {
      visibilityState: 'visible',
      addEventListener: addListener,
      removeEventListener: removeListener,
    });
    vi.stubGlobal('navigator', { onLine: true });

    try {
      await cacheArticles('sync-scope', [
        {
          id: 'story-1',
          url: 'https://example.com/story-1',
          title: 'Story 1',
          saved: false,
        },
      ]);
      const expired = mutation(1, 'story-1', 'save', {
        scope: 'sync-scope',
        queuedAt: 4242,
        state: 'blocked',
        blockedStatus: 401,
        lastError: 'Unauthorized',
      });
      memory.stores.get('outbox')!.set(expired.id, expired);
      await enqueueOfflineMutation('sync-scope', {
        articleId: 'story-2',
        type: 'hide',
        queuedAt: 5000,
      });

      const replayedQueuedAts: number[] = [];
      let snapshotRefreshes = 0;
      let resolveReplayDone!: () => void;
      const replayDone = new Promise<void>((resolve) => {
        resolveReplayDone = resolve;
      });

      const cleanup = installOfflineSync('sync-scope', {
        onReplay: () => resolveReplayDone(),
        fetchImpl: async (input, init) => {
          const url = String(input);
          if (url === '/api/interactions') {
            const payload = JSON.parse(String(init?.body || '{}')) as {
              articleId: string;
              queuedAt: number;
            };
            replayedQueuedAts.push(payload.queuedAt);
            return Response.json({ error: 'Conflict' }, { status: 409 });
          }
          snapshotRefreshes += 1;
          return Response.json({
            articles: [
              {
                id: 'story-1',
                url: 'https://example.com/story-1',
                title: 'Story 1',
                saved: false,
                hidden: false,
              },
            ],
            savedArticles: [],
          });
        },
      });

      await replayDone;
      await new Promise((resolve) => setTimeout(resolve, 25));

      // 401 expiration kept its original queuedAt (4242) and replayed in sequence order before 5000
      expect(replayedQueuedAts).toEqual([4242, 5000]);
      expect(snapshotRefreshes).toBeGreaterThanOrEqual(1);
      expect(await getCachedArticles('sync-scope')).toMatchObject([
        { id: 'story-1', saved: false, hidden: false },
      ]);

      // Triggering visibilitychange within 5 minutes still forces a refresh when another conflict occurs
      const nextConflict = mutation(3, 'story-1', 'thumbs_down', {
        scope: 'sync-scope',
        queuedAt: 6000,
        state: 'pending',
      });
      memory.stores.get('outbox')!.set(nextConflict.id, nextConflict);
      const refreshesBeforeSecondConflict = snapshotRefreshes;

      for (const cb of listeners.get('visibilitychange') ?? []) {
        cb(new Event('visibilitychange'));
      }
      await new Promise((resolve) => setTimeout(resolve, 25));

      expect(snapshotRefreshes).toBeGreaterThan(refreshesBeforeSecondConflict);
      cleanup();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('receives crawled bodies in IndexedDB after an offline interval (including hidden-tab reconnect and offline-read items) with online normalization parity (#160)', async () => {
    const { renderContent } = await import('#lib/utils/format.ts');
    const { resolveArticlePrimaryExternalUrl } =
      await import('#lib/utils/article-links.ts');

    const listeners = new Map<string, Set<EventListener>>();
    const addListener = (type: string, cb: EventListener) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(cb);
    };
    const removeListener = (type: string, cb: EventListener) => {
      listeners.get(type)?.delete(cb);
    };
    const docState = { visibilityState: 'visible' as DocumentVisibilityState };
    const navState = { onLine: true };

    vi.stubGlobal('window', {
      addEventListener: addListener,
      removeEventListener: removeListener,
      dispatchEvent: (event: Event) => {
        for (const cb of listeners.get(event.type) ?? []) cb(event);
        return true;
      },
    });
    vi.stubGlobal('document', {
      get visibilityState() {
        return docState.visibilityState;
      },
      addEventListener: addListener,
      removeEventListener: removeListener,
    });
    vi.stubGlobal('navigator', {
      get onLine() {
        return navState.onLine;
      },
    });

    try {
      // 1. Initial online snapshot caches two summary-only articles before going offline
      const serverArticles = new Map([
        [
          'art-unread-crawled',
          {
            id: 'art-unread-crawled',
            url: 'https://news.ycombinator.com/item?id=101',
            external_url: 'https://systems.example/posts/zero-copy/',
            title: 'Zero Copy Guide',
            summary: 'Initial RSS summary',
            content: '<p>Initial RSS summary</p>',
            body_origin: 'summary',
            read: false,
            saved: false,
            offline_rank_score: 92,
          },
        ],
        [
          'art-read-offline-crawled',
          {
            id: 'art-read-offline-crawled',
            url: 'https://systems.example/posts/raft-notes/',
            external_url: null,
            title: 'Raft Notes',
            summary: 'Initial Raft summary',
            content: '<p>Initial Raft summary</p>',
            body_origin: 'summary',
            read: false,
            saved: false,
            offline_rank_score: 88,
          },
        ],
      ]);

      let failNextSnapshotOnce = false;
      const cleanup = installOfflineSync('offline-interval-user', {
        fetchImpl: async (input, init) => {
          const url = String(input);
          const method = init?.method ?? 'GET';
          if (url === '/api/interactions') {
            const body = JSON.parse(String(init?.body ?? '{}')) as {
              articleId: string;
              type: string;
            };
            const target = serverArticles.get(body.articleId);
            if (target && body.type === 'read') {
              target.read = true;
            }
            return new Response(null, { status: 200 });
          }
          if (failNextSnapshotOnce) {
            failNextSnapshotOnce = false;
            return new Response('Gateway Timeout', { status: 504 });
          }
          if (url === '/api/offline/articles' && method === 'POST') {
            const body = JSON.parse(String(init?.body ?? '{}')) as {
              ids: string[];
            };
            return Response.json({
              articles: body.ids
                .map((id) => serverArticles.get(id))
                .filter(Boolean),
            });
          }
          return Response.json({
            articles: [...serverArticles.values()].filter((a) => !a.read),
            savedArticles: [...serverArticles.values()].filter((a) => a.saved),
          });
        },
      });

      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(
        (await getCachedArticles('offline-interval-user')).map(
          (a) => a.body_origin,
        ),
      ).toEqual(['summary', 'summary']);

      // 2. Device goes offline; user reads one article offline while server crawls full text for both
      navState.onLine = false;
      for (const cb of listeners.get('offline') ?? []) {
        cb(new Event('offline'));
      }
      await enqueueOfflineMutation('offline-interval-user', {
        articleId: 'art-read-offline-crawled',
        type: 'read',
        queuedAt: Date.now(),
      });

      const crawledUnreadHtml =
        '<section><h2 id="overview">Overview</h2><p>Full crawled prose with <code>Slice&lt;u8&gt;</code>, <a href="./benchmarks">benchmarks</a>, and <a href="https://www.systems.example/posts/zero-copy/#fn1">[1]</a>.</p><ol><li id="fn1">Footnote text</li></ol></section>';
      const crawledReadHtml =
        '<p>Full crawled Raft body with <code>Term&lt;u64&gt;</code> completed while client was offline.</p>';
      serverArticles.get('art-unread-crawled')!.content = crawledUnreadHtml;
      serverArticles.get('art-unread-crawled')!.body_origin = 'crawled';
      serverArticles.get('art-read-offline-crawled')!.content = crawledReadHtml;
      serverArticles.get('art-read-offline-crawled')!.body_origin = 'crawled';

      // 3. Network returns while tab is hidden (within 5-minute snapshot throttle window), and first snapshot attempt fails transiently
      docState.visibilityState = 'hidden';
      navState.onLine = true;
      failNextSnapshotOnce = true;
      for (const cb of listeners.get('online') ?? []) {
        cb(new Event('online'));
      }
      await new Promise((resolve) => setTimeout(resolve, 20));

      // Tab becomes visible -> replays read mutation; first snapshot 504 preserves pendingForcedSnapshot and does not poison lastRefreshedAt
      docState.visibilityState = 'visible';
      for (const cb of listeners.get('visibilitychange') ?? []) {
        cb(new Event('visibilitychange'));
      }
      await new Promise((resolve) => setTimeout(resolve, 30));

      // Next visibility/online wake retries forced snapshot immediately (without waiting 5 minutes) and populates crawled bodies
      for (const cb of listeners.get('visibilitychange') ?? []) {
        cb(new Event('visibilitychange'));
      }
      await new Promise((resolve) => setTimeout(resolve, 30));

      const cached = await getCachedArticles('offline-interval-user');
      const unreadCached = cached.find((a) => a.id === 'art-unread-crawled')!;
      const readCached = cached.find(
        (a) => a.id === 'art-read-offline-crawled',
      )!;

      expect(unreadCached).toMatchObject({
        body_origin: 'crawled',
        content: crawledUnreadHtml,
        read: false,
      });
      expect(readCached).toMatchObject({
        body_origin: 'crawled',
        content: crawledReadHtml,
        read: true,
      });

      // Verify online and offline routes produce identical normalized HTML output
      const serverUnread = serverArticles.get('art-unread-crawled')!;
      const onlineHtml = renderContent(
        serverUnread.content,
        resolveArticlePrimaryExternalUrl(serverUnread) || serverUnread.url,
      );
      const cachedHtml = renderContent(
        unreadCached.content,
        resolveArticlePrimaryExternalUrl(unreadCached) || unreadCached.url,
      );
      expect(cachedHtml).toBe(onlineHtml);
      expect(cachedHtml).toContain('Slice&lt;u8&gt;');
      expect(cachedHtml).toContain(
        'href="https://systems.example/posts/zero-copy/benchmarks"',
      );
      expect(cachedHtml).toContain('href="#user-content-fn1"');

      cleanup();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('replays all 6 multi-domain offline sequences plus open and boost transitions to identical IndexedDB and SQLite flags', async () => {
    const { createTestDb } = await import('#lib/server/db/test-db.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const { applyArticleState, getArticleState } =
      await import('#lib/server/article-state.ts');
    const { POST: postInteractions } =
      await import('../../routes/api/interactions/+server');

    const testDb = createTestDb('feed-me-maybe-outbox-multidomain-');
    try {
      const db = getDb();
      const baseTime = Date.now();
      db.prepare(
        'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
      ).run(
        'feed-multidomain',
        'https://example.com/multidomain.xml',
        'Multi-Domain Feed',
        baseTime - 60_000,
        baseTime - 60_000,
      );

      type Scenario = {
        id: string;
        seedActions: Array<{
          action: import('#lib/server/article-state.ts').ArticleStateAction;
          hideOnOpen?: boolean;
        }>;
        offlineSteps: Array<{
          type: OfflineMutationType;
          hideOnOpen?: boolean;
        }>;
        expectedCompacted: OfflineMutationType[];
      };

      const scenarios: Scenario[] = [
        // 1. [boost, unthumbs_up] -> [restore, unthumbs_up] on rejected article
        {
          id: 'seq-1-boost-unthumbs-up',
          seedActions: [{ action: 'reject' }],
          offlineSteps: [{ type: 'boost' }, { type: 'unthumbs_up' }],
          expectedCompacted: ['restore', 'unthumbs_up'],
        },
        // 2a. [thumbs_up, unthumbs_up] -> [restore, unthumbs_up] on rejected article (unrejects + unhides without keeping positive vote)
        {
          id: 'seq-2a-thumbs-up-unthumbs-up-rejected',
          seedActions: [{ action: 'reject' }],
          offlineSteps: [{ type: 'thumbs_up' }, { type: 'unthumbs_up' }],
          expectedCompacted: ['restore', 'unthumbs_up'],
        },
        // 2b. [thumbs_up, unthumbs_up] on manually hidden article (preserves manual hide)
        {
          id: 'seq-2b-thumbs-up-unthumbs-up-hidden',
          seedActions: [{ action: 'hide' }],
          offlineSteps: [{ type: 'thumbs_up' }, { type: 'unthumbs_up' }],
          expectedCompacted: ['thumbs_up', 'unthumbs_up'],
        },
        // 3. [boost, thumbs_up] -> [boost] on manually hidden article
        {
          id: 'seq-3-boost-thumbs-up',
          seedActions: [{ action: 'hide' }],
          offlineSteps: [{ type: 'boost' }, { type: 'thumbs_up' }],
          expectedCompacted: ['boost'],
        },
        // 4. [thumbs_down, hide] -> [thumbs_down] on boosted article
        {
          id: 'seq-4-thumbs-down-hide',
          seedActions: [{ action: 'boost' }],
          offlineSteps: [{ type: 'thumbs_down' }, { type: 'hide' }],
          expectedCompacted: ['thumbs_down'],
        },
        // 5. [unread, read] on open-hidden article
        {
          id: 'seq-5-unread-read',
          seedActions: [{ action: 'open', hideOnOpen: true }],
          offlineSteps: [{ type: 'unread' }, { type: 'read' }],
          expectedCompacted: ['unread', 'read'],
        },
        // 6a. [thumbs_down, restore] -> [unthumbs_up, restore] on liked article
        {
          id: 'seq-6a-thumbs-down-restore',
          seedActions: [{ action: 'thumbs_up' }],
          offlineSteps: [{ type: 'thumbs_down' }, { type: 'restore' }],
          expectedCompacted: ['unthumbs_up', 'restore'],
        },
        // 6b. [thumbs_down, unhide] -> [unthumbs_up, unhide] on boosted article
        {
          id: 'seq-6b-thumbs-down-unhide',
          seedActions: [{ action: 'boost' }],
          offlineSteps: [{ type: 'thumbs_down' }, { type: 'unhide' }],
          expectedCompacted: ['unthumbs_up', 'unhide'],
        },
        // Additional open & boost sequences from Requirement 1
        {
          id: 'seq-open-unread',
          seedActions: [],
          offlineSteps: [
            { type: 'open', hideOnOpen: true },
            { type: 'unread' },
          ],
          expectedCompacted: ['unread'],
        },
        {
          id: 'seq-open-unread-read',
          seedActions: [],
          offlineSteps: [
            { type: 'open', hideOnOpen: true },
            { type: 'unread' },
            { type: 'read' },
          ],
          expectedCompacted: ['read'],
        },
        {
          id: 'seq-open-thumbs-down',
          seedActions: [],
          offlineSteps: [
            { type: 'open', hideOnOpen: true },
            { type: 'thumbs_down' },
          ],
          expectedCompacted: ['thumbs_down'],
        },
        {
          id: 'seq-open-read',
          seedActions: [],
          offlineSteps: [{ type: 'open', hideOnOpen: true }, { type: 'read' }],
          expectedCompacted: ['open'],
        },
        {
          id: 'seq-open-restore',
          seedActions: [],
          offlineSteps: [
            { type: 'open', hideOnOpen: true },
            { type: 'restore' },
          ],
          expectedCompacted: ['open', 'restore'],
        },
        {
          id: 'seq-boost-hide',
          seedActions: [{ action: 'reject' }],
          offlineSteps: [{ type: 'boost' }, { type: 'hide' }],
          expectedCompacted: ['boost', 'hide'],
        },
      ];

      const insertArticle = db.prepare(
        `INSERT INTO articles
          (id, feed_id, url, title, author, categories, fetched_at, created_at, updated_at)
         VALUES (?, 'feed-multidomain', ?, ?, ?, '["tech"]', ?, ?, ?)`,
      );

      const initialCached = [];
      let tick = baseTime - 40_000;
      for (const scenario of scenarios) {
        insertArticle.run(
          scenario.id,
          `https://example.com/${scenario.id}`,
          `Title ${scenario.id}`,
          `Author ${scenario.id}`,
          tick,
          tick,
          tick,
        );
        for (const seed of scenario.seedActions) {
          tick += 10;
          applyArticleState({
            articleIds: [scenario.id],
            action: seed.action,
            queuedAt: tick,
            hideOnOpen: seed.hideOnOpen,
          });
        }
        const seeded = getArticleState(scenario.id)!;
        const isHideOnOpen =
          scenario.seedActions.some(
            (seed) => seed.action === 'open' && seed.hideOnOpen === true,
          ) &&
          seeded.hidden &&
          !seeded.rejected;
        initialCached.push({
          id: scenario.id,
          url: `https://example.com/${scenario.id}`,
          title: `Title ${scenario.id}`,
          read: seeded.read,
          saved: seeded.saved,
          hidden: seeded.hidden,
          hide_on_open: isHideOnOpen,
          hide_reason: isHideOnOpen
            ? ('hide_on_open' as const)
            : seeded.rejected
              ? ('rejected' as const)
              : seeded.hidden
                ? ('manual_hide' as const)
                : null,
          rejected: seeded.rejected,
          thumbs_up: seeded.thumbsUp,
          boosted: seeded.boosted,
          thumbs_down: seeded.thumbsDown,
        });
      }

      // Clear seed user_interactions for clean webhook/preference verification on rewritten sequences
      db.prepare(
        `DELETE FROM user_interactions WHERE article_id IN ('seq-1-boost-unthumbs-up', 'seq-2a-thumbs-up-unthumbs-up-rejected', 'seq-6a-thumbs-down-restore', 'seq-6b-thumbs-down-unhide')`,
      ).run();

      await cacheArticles('test-user', initialCached);
      await persistOfflineGlobalSettings('test-user', { hideOnOpen: true });

      let queueTick = Date.now() + 10;
      for (const scenario of scenarios) {
        for (const step of scenario.offlineSteps) {
          queueTick += 10;
          await enqueueOfflineMutation('test-user', {
            articleId: scenario.id,
            type: step.type,
            hideOnOpen: step.hideOnOpen,
            queuedAt: queueTick,
          });
        }
      }

      const compacted = await getOfflineMutations('test-user');
      for (const scenario of scenarios) {
        const typesForArticle = compacted
          .filter((item) => item.articleId === scenario.id)
          .map((item) => item.type);
        expect(typesForArticle, `compacted outbox for ${scenario.id}`).toEqual(
          scenario.expectedCompacted,
        );
      }

      const fetchImpl: typeof fetch = async (input, init) => {
        if (String(input) !== '/api/interactions') {
          return Response.json({ articles: [], savedArticles: [] });
        }
        const request = new Request('http://localhost/api/interactions', init);
        return postInteractions({
          request,
          locals: { sessionId: 'sess-multidomain' },
          url: new URL(request.url),
        } as never);
      };

      const replayStatus = await replayOfflineMutations('test-user', {
        fetchImpl,
        now: queueTick + 1_000,
      });
      expect(replayStatus).toMatchObject({
        state: 'idle',
        remaining: 0,
        conflicts: 0,
        blocked: 0,
      });

      const cachedAfter = new Map(
        (await getCachedArticles('test-user')).map((item) => [item.id, item]),
      );

      for (const scenario of scenarios) {
        const local = cachedAfter.get(scenario.id)!;
        const sql = getArticleState(scenario.id)!;
        if (scenario.id === 'seq-open-thumbs-down') {
          // [open, thumbs_down] -> [thumbs_down] intentionally drops the implicit open on the server
          expect(
            {
              hidden: Boolean(local.hidden),
              rejected: Boolean(local.rejected ?? local.thumbs_down),
              thumbsUp: Boolean(local.thumbs_up),
              boosted: Boolean(local.boosted),
              thumbsDown: Boolean(local.thumbs_down),
            },
            `IndexedDB vs SQLite visibility/reaction parity for ${scenario.id}`,
          ).toEqual({
            hidden: sql.hidden,
            rejected: sql.rejected,
            thumbsUp: sql.thumbsUp,
            boosted: sql.boosted,
            thumbsDown: sql.thumbsDown,
          });
          expect(sql.read).toBe(false);
          const openInteractions = db
            .prepare(
              `SELECT interaction_type FROM user_interactions WHERE article_id = 'seq-open-thumbs-down' AND interaction_type = 'open'`,
            )
            .all();
          expect(openInteractions).toEqual([]);
          continue;
        }
        expect(
          {
            read: Boolean(local.read),
            hidden: Boolean(local.hidden),
            rejected: Boolean(local.rejected ?? local.thumbs_down),
            thumbsUp: Boolean(local.thumbs_up),
            boosted: Boolean(local.boosted),
            thumbsDown: Boolean(local.thumbs_down),
          },
          `IndexedDB vs SQLite parity for ${scenario.id}`,
        ).toEqual({
          read: sql.read,
          hidden: sql.hidden,
          rejected: sql.rejected,
          thumbsUp: sql.thumbsUp,
          boosted: sql.boosted,
          thumbsDown: sql.thumbsDown,
        });
      }

      // Verify [boost|thumbs_up, unthumbs_up] -> [restore, unthumbs_up] on rejected stories emitted zero positive vote interactions
      const boostUnthumbsInteractions = db
        .prepare(
          `SELECT interaction_type FROM user_interactions WHERE article_id IN ('seq-1-boost-unthumbs-up', 'seq-2a-thumbs-up-unthumbs-up-rejected')`,
        )
        .all() as Array<{ interaction_type: string }>;
      expect(
        boostUnthumbsInteractions.filter(
          (row) =>
            row.interaction_type === 'boost' ||
            row.interaction_type === 'thumbs_up',
        ),
      ).toEqual([]);

      // Verify [open(hideOnOpen: true), unread, read] -> [read] leaves read = 1 and hidden = 0
      expect(getArticleState('seq-open-unread-read')).toMatchObject({
        read: true,
        hidden: false,
        rejected: false,
      });

      // Verify [thumbs_down, restore|unhide] -> [unthumbs_up, restore|unhide] emitted zero negative vote interactions
      const thumbsDownRestoreInteractions = db
        .prepare(
          `SELECT interaction_type FROM user_interactions WHERE article_id IN ('seq-6a-thumbs-down-restore', 'seq-6b-thumbs-down-unhide')`,
        )
        .all() as Array<{ interaction_type: string }>;
      expect(
        thumbsDownRestoreInteractions.filter(
          (row) =>
            row.interaction_type === 'thumbs_down' ||
            row.interaction_type === 'reject',
        ),
      ).toEqual([]);
    } finally {
      testDb.cleanup();
    }
  });

  it('clears superseded open and boost entries during live triage with zero local reversion and zero HTTP 409 conflicts', async () => {
    const { createTestDb } = await import('#lib/server/db/test-db.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const { getArticleState } = await import('#lib/server/article-state.ts');
    const { executeArticleTriage } = await import('#lib/client/triage.ts');
    const { POST: postArticleState } =
      await import('../../routes/api/article-state/+server');
    const { POST: postInteractions } =
      await import('../../routes/api/interactions/+server');

    const testDb = createTestDb('feed-me-maybe-live-supersede-');
    try {
      const db = getDb();
      const baseTime = Date.now();
      db.prepare(
        'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
      ).run(
        'feed-supersede',
        'https://example.com/supersede.xml',
        'Supersede Feed',
        baseTime - 60_000,
        baseTime - 60_000,
      );

      const postOpenActions = [
        'unread',
        'read',
        'hide',
        'unhide',
        'restore',
        'thumbs_down',
      ] as const;
      const postBoostActions = [
        'hide',
        'unhide',
        'restore',
        'thumbs_down',
      ] as const;

      const insertArticle = db.prepare(
        `INSERT INTO articles
          (id, feed_id, url, title, author, categories, fetched_at, created_at, updated_at)
         VALUES (?, 'feed-supersede', ?, ?, 'Author', '["tech"]', ?, ?, ?)`,
      );

      const articlesToCache = [];
      for (const action of postOpenActions) {
        const id = `live-after-open-${action}`;
        insertArticle.run(
          id,
          `https://example.com/${id}`,
          `Open -> ${action}`,
          baseTime - 30_000,
          baseTime - 30_000,
          baseTime - 30_000,
        );
        articlesToCache.push({
          id,
          url: `https://example.com/${id}`,
          title: `Open -> ${action}`,
          read: false,
          saved: false,
          hidden: false,
        });
      }
      for (const action of postBoostActions) {
        const id = `live-after-boost-${action}`;
        insertArticle.run(
          id,
          `https://example.com/${id}`,
          `Boost -> ${action}`,
          baseTime - 30_000,
          baseTime - 30_000,
          baseTime - 30_000,
        );
        articlesToCache.push({
          id,
          url: `https://example.com/${id}`,
          title: `Boost -> ${action}`,
          read: false,
          saved: false,
          hidden: false,
        });
      }

      await cacheArticles('test-user', articlesToCache);

      // Queue offline open / boost mutations before connectivity returns
      for (const action of postOpenActions) {
        await enqueueOfflineMutation('test-user', {
          articleId: `live-after-open-${action}`,
          type: 'open',
          hideOnOpen: true,
          queuedAt: baseTime - 10_000,
        });
      }
      for (const action of postBoostActions) {
        await enqueueOfflineMutation('test-user', {
          articleId: `live-after-boost-${action}`,
          type: 'boost',
          queuedAt: baseTime - 9_000,
        });
      }
      expect(await getOfflineMutations('test-user')).toHaveLength(10);

      let seen409Count = 0;
      const fetchImpl: typeof fetch = async (input, init) => {
        const pathUrl = String(input);
        if (pathUrl.endsWith('/api/article-state')) {
          const request = new Request(
            'http://localhost/api/article-state',
            init,
          );
          return postArticleState({
            request,
            locals: { sessionId: 'sess-supersede' },
            url: new URL(request.url),
          } as never);
        }
        if (pathUrl.endsWith('/api/interactions')) {
          const request = new Request(
            'http://localhost/api/interactions',
            init,
          );
          const res = await postInteractions({
            request,
            locals: { sessionId: 'sess-supersede' },
            url: new URL(request.url),
          } as never);
          if (res.status === 409) seen409Count += 1;
          return res;
        }
        return Response.json({ articles: [], savedArticles: [] });
      };
      vi.stubGlobal('fetch', fetchImpl);
      vi.stubGlobal('navigator', { onLine: true });

      // Reconnect and perform live triage updates before outbox drains
      for (const action of postOpenActions) {
        const id = `live-after-open-${action}`;
        const outcome = await executeArticleTriage({
          scope: 'test-user',
          articleId: id,
          action,
        });
        expect(outcome.mode).toBe('online');
      }
      for (const action of postBoostActions) {
        const id = `live-after-boost-${action}`;
        const outcome = await executeArticleTriage({
          scope: 'test-user',
          articleId: id,
          action,
        });
        expect(outcome.mode).toBe('online');
      }

      // Stale unread/read/thumbs_down open and all boost entries are cleared in the background;
      // hide/unhide/restore preserved queued open with hideOnOpen: false so reading history survives replay.
      await vi.waitFor(async () => {
        const remainingBeforeReplay = await getOfflineMutations('test-user');
        expect(
          remainingBeforeReplay.map((entry) => ({
            articleId: entry.articleId,
            type: entry.type,
            hideOnOpen: entry.hideOnOpen,
          })),
        ).toEqual([
          {
            articleId: 'live-after-open-hide',
            type: 'open',
            hideOnOpen: false,
          },
          {
            articleId: 'live-after-open-unhide',
            type: 'open',
            hideOnOpen: false,
          },
          {
            articleId: 'live-after-open-restore',
            type: 'open',
            hideOnOpen: false,
          },
        ]);
      });

      // Subsequent outbox replay drains the 3 rewritten open mutations with zero conflicts
      const replayStatus = await replayOfflineMutations('test-user', {
        fetchImpl,
        now: baseTime + 5_000,
      });
      expect(replayStatus).toMatchObject({
        state: 'idle',
        synced: 3,
        remaining: 0,
        conflicts: 0,
      });
      expect(seen409Count).toBe(0);
      for (const visibilityAction of ['hide', 'unhide', 'restore'] as const) {
        const sql = getArticleState(`live-after-open-${visibilityAction}`)!;
        expect(sql.read).toBe(visibilityAction !== 'hide');
        expect(sql.hidden).toBe(visibilityAction === 'hide');
      }

      // Live snapshot hydration / cacheArticles never reverts any article via applyPendingIntentFromIndex
      const liveServerSnapshot = [
        ...postOpenActions.map((a) => `live-after-open-${a}`),
        ...postBoostActions.map((a) => `live-after-boost-${a}`),
      ].map((id) => {
        const sql = getArticleState(id)!;
        return {
          id,
          url: `https://example.com/${id}`,
          title: id,
          read: sql.read,
          saved: sql.saved,
          hidden: sql.hidden,
          rejected: sql.rejected,
          thumbs_up: sql.thumbsUp,
          boosted: sql.boosted,
          thumbs_down: sql.thumbsDown,
        };
      });
      await cacheArticles('test-user', liveServerSnapshot);
      const cachedMap = new Map(
        (await getCachedArticles('test-user')).map((item) => [item.id, item]),
      );
      for (const action of postOpenActions) {
        const id = `live-after-open-${action}`;
        const local = cachedMap.get(id)!;
        const sql = getArticleState(id)!;
        expect(Boolean(local.read)).toBe(sql.read);
        expect(Boolean(local.hidden)).toBe(sql.hidden);
        expect(Boolean(local.thumbs_down)).toBe(sql.thumbsDown);
      }
      for (const action of postBoostActions) {
        const id = `live-after-boost-${action}`;
        const local = cachedMap.get(id)!;
        const sql = getArticleState(id)!;
        expect(Boolean(local.hidden)).toBe(sql.hidden);
        expect(Boolean(local.thumbs_up)).toBe(sql.thumbsUp);
        expect(Boolean(local.boosted)).toBe(sql.boosted);
        expect(Boolean(local.thumbs_down)).toBe(sql.thumbsDown);
      }
    } finally {
      vi.unstubAllGlobals();
      testDb.cleanup();
    }
  });

  it('restores pre-boost visibility across repeated offline boosts on unthumbs_up cancellation and clears baseline after boost syncs', async () => {
    await cacheArticles('test-user', [
      {
        id: 'cached-rejected',
        feed_id: 'feed-1',
        url: 'https://example.com/cached-rejected',
        title: 'Cached Rejected Story',
        hidden: true,
        hide_on_open: false,
        hide_reason: 'rejected',
        thumbs_up: false,
        boosted: false,
        thumbs_down: true,
        rejected: true,
      },
      {
        id: 'cached-liked-hidden',
        feed_id: 'feed-1',
        url: 'https://example.com/cached-liked-hidden',
        title: 'Previously Liked Auto-Hidden Story',
        hidden: true,
        hide_on_open: false,
        hide_reason: 'preference_model',
        thumbs_up: true,
        boosted: false,
        thumbs_down: false,
        rejected: false,
      },
    ]);

    // 1. Repeated offline boost calls preserve initial pre-boost baseline before unthumbs_up cancellation
    await enqueueOfflineMutation('test-user', {
      articleId: 'cached-rejected',
      type: 'boost',
      queuedAt: 1_000,
    });
    await enqueueOfflineMutation('test-user', {
      articleId: 'cached-rejected',
      type: 'boost',
      queuedAt: 1_050,
    });

    // Uncached model-hidden item boosted offline via articleSnapshot
    await enqueueOfflineMutation('test-user', {
      articleId: 'uncached-model-hidden',
      type: 'boost',
      queuedAt: 1_100,
      articleSnapshot: {
        id: 'uncached-model-hidden',
        feed_id: 'feed-1',
        url: 'https://example.com/uncached-model-hidden',
        title: 'Uncached Model Hidden Story',
        hidden: true,
        hide_on_open: false,
        hide_reason: 'preference_model',
        thumbs_up: false,
        boosted: false,
        thumbs_down: false,
        rejected: false,
      },
    });

    expect(
      (await getCachedArticles('test-user', { visibleOnly: true }))
        .map((item) => item.id)
        .sort(),
    ).toEqual(['cached-rejected', 'uncached-model-hidden']);

    // Cancel both queued boosts offline via unthumbs_up
    await enqueueOfflineMutation('test-user', {
      articleId: 'cached-rejected',
      type: 'unthumbs_up',
      queuedAt: 1_200,
    });
    await enqueueOfflineMutation('test-user', {
      articleId: 'uncached-model-hidden',
      type: 'unthumbs_up',
      queuedAt: 1_250,
    });

    // Unliking a previously liked auto-hidden item without a queued boost clears thumbs_up while keeping hidden=true
    await enqueueOfflineMutation('test-user', {
      articleId: 'cached-liked-hidden',
      type: 'unthumbs_up',
      queuedAt: 1_300,
    });

    expect(await getCachedArticles('test-user', { visibleOnly: true })).toEqual(
      [],
    );

    const afterCancel = await getCachedArticles('test-user');
    const cancelledRejected = afterCancel.find(
      (item) => item.id === 'cached-rejected',
    );
    const cancelledModelHidden = afterCancel.find(
      (item) => item.id === 'uncached-model-hidden',
    );
    const unlikedAutoHidden = afterCancel.find(
      (item) => item.id === 'cached-liked-hidden',
    );

    expect(cancelledRejected).toMatchObject({
      hidden: true,
      hide_on_open: false,
      hide_reason: 'rejected',
      thumbs_up: false,
      boosted: false,
      thumbs_down: true,
      rejected: true,
    });
    expect(cancelledRejected?.preBoostState).toBeUndefined();

    expect(cancelledModelHidden).toMatchObject({
      hidden: true,
      hide_on_open: false,
      hide_reason: 'preference_model',
      thumbs_up: false,
      boosted: false,
      thumbs_down: false,
      rejected: false,
    });
    expect(cancelledModelHidden?.preBoostState).toBeUndefined();

    expect(unlikedAutoHidden).toMatchObject({
      hidden: true,
      hide_reason: 'preference_model',
      thumbs_up: false,
      boosted: false,
    });

    // 2. Once an offline boost syncs, preBoostState is cleared so a subsequent offline unthumbs_up keeps hidden=false
    await enqueueOfflineMutation('test-user', {
      articleId: 'uncached-model-hidden',
      type: 'boost',
      queuedAt: 2_000,
    });

    await replayOfflineMutations('test-user', {
      now: 2_500,
      fetchImpl: async (_input, init) => {
        const body = JSON.parse(String(init?.body)) as {
          articleId: string;
          type: string;
        };
        if (
          body.articleId === 'uncached-model-hidden' &&
          body.type === 'boost'
        ) {
          return Response.json({
            success: true,
            changes: [
              {
                articleId: body.articleId,
                changed: true,
                after: {
                  read: false,
                  saved: false,
                  hidden: false,
                  thumbsUp: true,
                  boosted: true,
                  thumbsDown: false,
                  rejected: false,
                },
              },
            ],
          });
        }
        return Response.json({
          success: true,
          changes: [
            {
              articleId: body.articleId,
              changed: true,
              after: {
                read: false,
                saved: false,
                hidden: true,
                thumbsUp: false,
                boosted: false,
                thumbsDown: body.articleId === 'cached-rejected',
                rejected: body.articleId === 'cached-rejected',
              },
            },
          ],
        });
      },
    });

    const syncedBoostItem = (await getCachedArticles('test-user')).find(
      (item) => item.id === 'uncached-model-hidden',
    );
    expect(syncedBoostItem).toMatchObject({
      hidden: false,
      thumbs_up: true,
      boosted: true,
    });
    expect(syncedBoostItem?.preBoostState).toBeUndefined();

    // Subsequent offline unthumbs_up on the synced item keeps hidden=false
    await enqueueOfflineMutation('test-user', {
      articleId: 'uncached-model-hidden',
      type: 'unthumbs_up',
      queuedAt: 3_000,
    });
    expect(
      (await getCachedArticles('test-user')).find(
        (item) => item.id === 'uncached-model-hidden',
      ),
    ).toMatchObject({
      hidden: false,
      thumbs_up: false,
      boosted: false,
    });
  });

  it('reconciles changes[0].after during replayScopedMutations so server-hidden crawled items are not retained as visible read articles', async () => {
    const { refreshOfflineArticleBodies } = await import('./store');

    await cacheArticles('test-user', [
      {
        id: 'crawled-server-hidden',
        feed_id: 'feed-1',
        feed_enabled: true,
        url: 'https://example.com/crawled-server-hidden',
        title: 'Crawled Story Hidden On Server',
        content: '<p>Full crawled article body.</p>',
        body_origin: 'crawled',
        read: true,
        read_at: 1_500,
        saved: false,
        hidden: false,
        thumbs_up: true,
        boosted: false,
        thumbs_down: false,
        rejected: false,
      },
    ]);

    await enqueueOfflineMutation('test-user', {
      articleId: 'crawled-server-hidden',
      type: 'unthumbs_up',
      queuedAt: 2_000,
    });

    const replayResult = await replayOfflineMutations('test-user', {
      now: 2_100,
      fetchImpl: async () =>
        Response.json({
          success: true,
          changes: [
            {
              articleId: 'crawled-server-hidden',
              changed: true,
              after: {
                read: true,
                readAt: 1_500,
                saved: false,
                savedAt: null,
                hidden: true,
                thumbsUp: false,
                boosted: false,
                thumbsDown: true,
                rejected: true,
              },
            },
          ],
        }),
    });

    expect(replayResult).toMatchObject({
      state: 'idle',
      synced: 1,
      remaining: 0,
    });

    const reconciledCached = (await getCachedArticles('test-user')).find(
      (item) => item.id === 'crawled-server-hidden',
    );
    expect(reconciledCached).toMatchObject({
      hidden: true,
      hide_reason: 'rejected',
      thumbs_up: false,
      thumbs_down: true,
      rejected: true,
    });

    // Snapshot refresh omits the hidden/rejected crawled article and must evict it rather than retaining it as a visible read crawled item
    await refreshOfflineArticleBodies('test-user', async () =>
      Response.json({
        articles: [],
        savedArticles: [],
        historyArticles: [],
        recoveryArticles: [],
      }),
    );

    expect(await getCachedArticles('test-user')).toEqual([]);
  });

  it('suppresses companion restore when a newer hide or thumbs_down exists and collapses queued thumbs_down -> thumbs_up -> unthumbs_up to restore + unthumbs_up', () => {
    const compacted = coalesceMutations([
      mutation(1, 'art-boost-hide', 'boost'),
      mutation(2, 'art-boost-hide', 'hide'),
      mutation(3, 'art-boost-hide', 'unthumbs_up'),
      mutation(4, 'art-td-tu-un', 'thumbs_down'),
      mutation(5, 'art-td-tu-un', 'thumbs_up'),
      mutation(6, 'art-td-tu-un', 'unthumbs_up'),
      mutation(7, 'art-td-tu-hide-un', 'thumbs_down'),
      mutation(8, 'art-td-tu-hide-un', 'thumbs_up'),
      mutation(9, 'art-td-tu-hide-un', 'hide'),
      mutation(10, 'art-td-tu-hide-un', 'unthumbs_up'),
      mutation(11, 'art-open-unread-read', 'open', { hideOnOpen: true }),
      mutation(12, 'art-open-unread-read', 'unread'),
      mutation(13, 'art-open-unread-read', 'read'),
    ]);

    expect(compacted.map((item) => `${item.articleId}:${item.type}`)).toEqual([
      'art-boost-hide:hide',
      'art-boost-hide:unthumbs_up',
      'art-td-tu-un:restore',
      'art-td-tu-un:unthumbs_up',
      'art-td-tu-hide-un:hide',
      'art-td-tu-hide-un:unthumbs_up',
      'art-open-unread-read:read',
    ]);
  });

  it('inherits blockedStatus: 401 across dedupe groups and onto companion replacements while preserving needsSignIn: true', async () => {
    const crossGroupPairs: Array<{
      id: string;
      initial: OfflineMutationType;
      replacement: OfflineMutationType;
      expectedTypes: OfflineMutationType[];
    }> = [
      {
        id: 'auth-td-to-tu',
        initial: 'thumbs_down',
        replacement: 'thumbs_up',
        expectedTypes: ['thumbs_up'],
      },
      {
        id: 'auth-hide-to-boost',
        initial: 'hide',
        replacement: 'boost',
        expectedTypes: ['boost'],
      },
      {
        id: 'auth-tu-to-td',
        initial: 'thumbs_up',
        replacement: 'thumbs_down',
        expectedTypes: ['thumbs_down'],
      },
      {
        id: 'auth-read-to-open',
        initial: 'read',
        replacement: 'open',
        expectedTypes: ['open'],
      },
      {
        id: 'auth-boost-to-unthumbs',
        initial: 'boost',
        replacement: 'unthumbs_up',
        expectedTypes: ['restore', 'unthumbs_up'],
      },
      {
        id: 'auth-td-to-restore',
        initial: 'thumbs_down',
        replacement: 'restore',
        expectedTypes: ['unthumbs_up', 'restore'],
      },
    ];

    for (const pair of crossGroupPairs) {
      memory.reset();
      await enqueueOfflineMutation('test-user', {
        articleId: pair.id,
        type: pair.initial,
        queuedAt: 1_000,
        blockedStatus: 401,
        lastError: 'Session expired',
      });
      expect((await getOfflineSyncStatus('test-user')).needsSignIn).toBe(true);

      await enqueueOfflineMutation('test-user', {
        articleId: pair.id,
        type: pair.replacement,
        ...(pair.replacement === 'open' ? { hideOnOpen: true } : {}),
        queuedAt: 2_000,
      });

      const stored = await getOfflineMutations('test-user');
      expect(stored.map((item) => item.type)).toEqual(pair.expectedTypes);
      for (const item of stored) {
        expect(item).toMatchObject({
          state: 'blocked',
          blockedStatus: 401,
          lastError: 'Session expired',
        });
      }
      expect(await getOfflineSyncStatus('test-user')).toMatchObject({
        state: 'blocked',
        needsSignIn: true,
        pendingCount: 0,
      });
    }
  });

  it('reconciles dismissed conflicted save and unsave mutations online against SQLite (including bookmarks beyond SAVED_ARTICLE_LIMIT = 100) and retains confirmed server bookmarks on programmatic offline dismissal', async () => {
    const { createTestDb } = await import('#lib/server/db/test-db.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const { applyArticleState } = await import('#lib/server/article-state.ts');
    const { POST: postInteractions } =
      await import('../../routes/api/interactions/+server');
    const { GET: getOfflineArticles, POST: postOfflineArticles } =
      await import('../../routes/api/offline/articles/+server');
    const { cacheArticles, cacheOfflineSnapshot, getCachedSavedArticles } =
      await import('./store');
    const { clearOnlineSaves } = await import('./online-saves');

    clearOnlineSaves();
    const testDb = createTestDb('feed-me-maybe-outbox-dismiss-reconcile-');
    try {
      const db = getDb();
      const baseTime = Date.now() - 200_000;
      db.prepare(
        'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
      ).run(
        'feed-dismiss-105',
        'https://example.com/dismiss-105.xml',
        'Dismiss 105 Feed',
        baseTime,
        baseTime,
      );
      const insertArt = db.prepare(
        `INSERT INTO articles
          (id, feed_id, url, title, saved, saved_at, fetched_at, created_at, updated_at)
         VALUES (?, 'feed-dismiss-105', ?, ?, ?, ?, ?, ?, ?)`,
      );

      // Seed 105 saved bookmarks on the server (exceeding SAVED_ARTICLE_LIMIT = 100).
      // 'bm-105-oldest' has the oldest saved_at so GET /api/offline/articles omits it from savedArticles (top 100) while including it in savedArticleIds.
      insertArt.run(
        'bm-105-oldest',
        'https://example.com/bm-105-oldest',
        'Oldest Server Bookmark #105',
        1,
        baseTime + 1_000,
        baseTime + 1_000,
        baseTime + 1_000,
        baseTime + 1_000,
      );
      for (let i = 1; i <= 104; i += 1) {
        insertArt.run(
          `bm-${i}`,
          `https://example.com/bm-${i}`,
          `Bookmark ${i}`,
          1,
          baseTime + 10_000 + i * 100,
          baseTime + 10_000 + i * 100,
          baseTime + 10_000 + i * 100,
          baseTime + 10_000 + i * 100,
        );
      }
      // Also seed an unsaved article whose offline save will conflict with a newer server unsave
      insertArt.run(
        'art-server-unsaved',
        'https://example.com/art-server-unsaved',
        'Server Unsaved Story',
        0,
        null,
        baseTime + 2_000,
        baseTime + 2_000,
        baseTime + 2_000,
      );

      const fetchImpl: typeof fetch = async (input, init) => {
        const url = String(input);
        if (url === '/api/interactions') {
          return postInteractions({
            request: new Request('http://localhost/api/interactions', init),
            locals: { sessionId: 'sess-dismiss' },
          } as never);
        }
        if (url.startsWith('/api/offline/articles')) {
          if ((init?.method ?? 'GET').toUpperCase() === 'POST') {
            return postOfflineArticles({
              request: new Request(
                'http://localhost/api/offline/articles',
                init,
              ),
              locals: { sessionId: 'sess-dismiss' },
            } as never);
          }
          return getOfflineArticles({
            request: new Request('http://localhost/api/offline/articles', init),
            url: new URL('http://localhost/api/offline/articles'),
            locals: { sessionId: 'sess-dismiss' },
          } as never);
        }
        throw new Error(`Unexpected fetch URL: ${url}`);
      };

      // Hydrate initial offline cache + seed 'bm-105-oldest' as a confirmed server bookmark in IndexedDB
      const initialSnap = await (
        await fetchImpl('/api/offline/articles')
      ).json();
      await cacheOfflineSnapshot('test-user', initialSnap);
      await cacheArticles(
        'test-user',
        [
          {
            id: 'bm-105-oldest',
            feed_id: 'feed-dismiss-105',
            url: 'https://example.com/bm-105-oldest',
            title: 'Oldest Server Bookmark #105',
            saved: true,
            saved_at: baseTime + 1_000,
            local_only: false,
            syncedServerStateAt: baseTime + 50_000,
          },
        ],
        { savedArticles: 200 },
      );

      // 1. Programmatic offline dismissal: retains confirmed server bookmark while reverting local_only save with syncedServerStateAt == null
      await cacheArticles(
        'test-user',
        [
          {
            id: 'local-only-draft-save',
            feed_id: 'feed-dismiss-105',
            url: 'https://example.com/local-only',
            title: 'Local Only Unconfirmed Save',
            saved: true,
            local_only: true,
            syncedServerStateAt: null,
          },
        ],
        { savedArticles: 200 },
      );
      const now = Date.now();
      memory.stores.get('outbox')!.set('blocked-confirmed-save', {
        id: 'blocked-confirmed-save',
        idempotencyKey: 'offline:blocked-confirmed-save',
        scope: 'test-user',
        articleId: 'bm-105-oldest',
        type: 'save',
        dedupeKey: 'bm-105-oldest:save',
        sequence: 1,
        queuedAt: now - 30_000,
        attempts: 1,
        nextAttemptAt: now,
        state: 'conflict',
        blockedStatus: 409,
      });
      memory.stores.get('outbox')!.set('blocked-local-only-save', {
        id: 'blocked-local-only-save',
        idempotencyKey: 'offline:blocked-local-only-save',
        scope: 'test-user',
        articleId: 'local-only-draft-save',
        type: 'save',
        dedupeKey: 'local-only-draft-save:save',
        sequence: 2,
        queuedAt: now - 29_000,
        attempts: 1,
        nextAttemptAt: now,
        state: 'conflict',
        blockedStatus: 409,
      });

      vi.stubGlobal('navigator', { onLine: false });
      try {
        const offlineDismiss = await dismissBlockedOfflineMutations(
          'test-user',
          { fetchImpl },
        );
        expect(offlineDismiss).toEqual({
          dismissed: 2,
          remaining: 0,
          refreshed: false,
        });
        const savedAfterOfflineDismiss = new Set(
          (await getCachedSavedArticles('test-user')).map((a) => a.id),
        );
        expect(savedAfterOfflineDismiss.has('bm-105-oldest')).toBe(true);
        expect(savedAfterOfflineDismiss.has('local-only-draft-save')).toBe(
          false,
        );
      } finally {
        vi.unstubAllGlobals();
      }

      // 2. Online conflict dismissal:
      // - User queued offline `unsave` on 'bm-105-oldest' AND offline `save` on 'art-server-unsaved' at staleQueuedAt
      // - Server later re-saved 'bm-105-oldest' (keeping its old saved_at below top 100) and explicitly unsaved 'art-server-unsaved'
      const staleQueuedAt = Date.now() - 20_000;
      await enqueueOfflineMutation('test-user', {
        articleId: 'bm-105-oldest',
        type: 'unsave',
        queuedAt: staleQueuedAt,
      });
      await enqueueOfflineMutation('test-user', {
        articleId: 'art-server-unsaved',
        type: 'save',
        queuedAt: staleQueuedAt,
      });

      applyArticleState({ articleIds: ['bm-105-oldest'], action: 'unsave' });
      applyArticleState({ articleIds: ['bm-105-oldest'], action: 'save' });
      // Backdate saved_at on bm-105-oldest so it remains rank #105 (outside top-100 GET savedArticles) while keeping its newer interaction timestamp
      db.prepare('UPDATE articles SET saved_at = ? WHERE id = ?').run(
        baseTime + 1_000,
        'bm-105-oldest',
      );
      applyArticleState({
        articleIds: ['art-server-unsaved'],
        action: 'save',
      });
      applyArticleState({
        articleIds: ['art-server-unsaved'],
        action: 'unsave',
      });

      const replay = await replayOfflineMutations('test-user', {
        fetchImpl: async (input, init) => {
          if (String(input).startsWith('/api/offline/articles')) {
            return new Response(null, { status: 503 });
          }
          return fetchImpl(input, init);
        },
      });
      expect(replay).toMatchObject({
        state: 'blocked',
        conflicts: 2,
        remaining: 2,
      });

      // Before dismissal, optimistic local unsave had flipped bm-105-oldest to saved=false and optimistic save had art-server-unsaved as saved=true
      const savedBeforeDismiss = new Set(
        (await getCachedSavedArticles('test-user')).map((a) => a.id),
      );
      expect(savedBeforeDismiss.has('bm-105-oldest')).toBe(false);
      expect(savedBeforeDismiss.has('art-server-unsaved')).toBe(true);

      const onlineDismiss = await dismissBlockedOfflineMutations('test-user', {
        fetchImpl,
      });
      expect(onlineDismiss).toEqual({
        dismissed: 2,
        remaining: 0,
        refreshed: true,
      });

      const savedAfterOnlineDismiss = new Set(
        (await getCachedSavedArticles('test-user')).map((a) => a.id),
      );
      expect(savedAfterOnlineDismiss.has('bm-105-oldest')).toBe(true);
      expect(savedAfterOnlineDismiss.has('art-server-unsaved')).toBe(false);
    } finally {
      clearOnlineSaves();
      testDb.cleanup();
    }
  });

  it('prunes queued outbox mutations on DELETE /api/feeds/[id], leaves save-404-rollback unset on replay, and avoids false performLogout prompts', async () => {
    const { createTestDb } = await import('#lib/server/db/test-db.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const { DELETE: deleteFeed } =
      await import('../../routes/api/feeds/[id]/+server');
    const { POST: postInteractions } =
      await import('../../routes/api/interactions/+server');
    const { cacheArticles, syncOfflineFeedAction } = await import('./store');
    const { performLogout } = await import('#lib/client/auth.ts');

    const testDb = createTestDb('feed-me-maybe-single-feed-delete-outbox-');
    try {
      const db = getDb();
      const now = Date.now();
      db.prepare(
        'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
      ).run(
        'feed-to-delete',
        'https://example.com/delete-me.xml',
        'Delete Me',
        now,
        now,
      );
      db.prepare(
        'INSERT INTO articles (id, feed_id, url, title, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ).run(
        'art-on-deleted-feed',
        'feed-to-delete',
        'https://example.com/art-del',
        'Queued Save On Deleted Feed',
        now,
        now,
        now,
      );

      await cacheArticles('test-user', [
        {
          id: 'art-on-deleted-feed',
          feed_id: 'feed-to-delete',
          url: 'https://example.com/art-del',
          title: 'Queued Save On Deleted Feed',
          saved: false,
        },
        {
          id: 'art-cached-only-on-deleted-feed',
          feed_id: 'feed-to-delete',
          url: 'https://example.com/art-cached-only',
          title: 'Cached Only On Deleted Feed',
          saved: false,
        },
      ]);

      await enqueueOfflineMutation('test-user', {
        articleId: 'art-on-deleted-feed',
        type: 'save',
      });
      await enqueueOfflineMutation('test-user', {
        articleId: 'art-cached-only-on-deleted-feed',
        type: 'save',
      });
      expect(await getOfflineMutations('test-user')).toHaveLength(2);

      const delRes = await deleteFeed({
        params: { id: 'feed-to-delete' },
        locals: { sessionId: 'sess-del' },
      } as never);
      expect(delRes.status).toBe(200);
      const delPayload = (await delRes.json()) as {
        success: boolean;
        deletedArticleIds: string[];
      };
      expect(delPayload).toEqual({
        success: true,
        deletedArticleIds: ['art-on-deleted-feed'],
      });

      // syncOfflineFeedAction unions server deletedArticleIds with cached articles for feed-to-delete
      await syncOfflineFeedAction('test-user', ['feed-to-delete'], {
        type: 'delete',
        articleIds: delPayload.deletedArticleIds,
      });

      expect(await getOfflineMutations('test-user')).toEqual([]);

      const replay = await replayOfflineMutations('test-user', {
        fetchImpl: async (_input, init) =>
          postInteractions({
            request: new Request('http://localhost/api/interactions', init),
            locals: { sessionId: 'sess-del' },
          } as never),
      });
      expect(replay).toMatchObject({
        state: 'idle',
        synced: 0,
        remaining: 0,
      });
      expect(memory.meta.has('save-404-rollback:test-user')).toBe(false);

      // performLogout completes without prompting window.confirm about unsynced changes
      const confirmSpy = vi.fn(() => false);
      vi.stubGlobal('window', {
        confirm: confirmSpy,
        location: { assign: vi.fn() },
      });
      try {
        const logoutOutcome = await performLogout({
          scope: 'test-user',
          fetchImpl: async () => new Response(null, { status: 200 }),
        });
        expect(logoutOutcome).toBe(true);
        expect(confirmSpy).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllGlobals();
      }
    } finally {
      testDb.cleanup();
    }
  });

  it('commits outbox and emits sync notifications even when applyMutationsToCachedArticles hits QuotaExceededError', async () => {
    await activateOfflineUser('test-user');
    await cacheArticles('test-user', [
      {
        id: 'art-mirror-quota',
        url: 'https://example.com/art-mirror-quota',
        title: 'Mirror Quota Article',
        read: false,
      },
    ]);

    const dispatchedEvents: string[] = [];
    const dispatchSpy = vi.fn((event: Event) => {
      dispatchedEvents.push(event.type);
      return true;
    });
    const syncRegister = vi.fn(async () => undefined);
    const originalNav = Object.getOwnPropertyDescriptor(
      globalThis,
      'navigator',
    );
    const originalDispatch = Object.getOwnPropertyDescriptor(
      globalThis,
      'dispatchEvent',
    );
    Object.defineProperty(globalThis, 'dispatchEvent', {
      configurable: true,
      value: dispatchSpy,
    });
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        onLine: true,
        serviceWorker: {
          ready: Promise.resolve({
            sync: { register: syncRegister },
          }),
        },
      },
    });

    const putSpy = vi
      .spyOn(memory, 'putRecords')
      .mockImplementation(async (name, records) => {
        if (name === 'articles') {
          throw new DOMException('Storage full', 'QuotaExceededError');
        }
        const store = memory.stores.get(name)!;
        for (const record of records) {
          const val = record as { key?: string; id?: string };
          store.set(val.key ?? val.id ?? '', record);
        }
      });

    try {
      const queued = await enqueueOfflineMutation('test-user', {
        articleId: 'art-mirror-quota',
        type: 'read',
      });

      expect(queued.articleId).toBe('art-mirror-quota');
      expect(queued.type).toBe('read');

      const mutations = await getOfflineMutations('test-user');
      expect(mutations).toHaveLength(1);
      expect(mutations[0]?.articleId).toBe('art-mirror-quota');
      expect(memory.meta.get('outbox-sequence:test-user')).toBe(1);
      expect(dispatchedEvents).toContain(OFFLINE_OUTBOX_CHANGE_EVENT);
      expect(dispatchedEvents).toContain(OFFLINE_OUTBOX_CHANGED_EVENT);
      await vi.waitFor(() => {
        expect(syncRegister).toHaveBeenCalledTimes(1);
      });

      const byId = await getCachedArticleById('test-user', 'art-mirror-quota');
      expect(byId?.read).toBe(true);
      const unread = await getCachedArticles('test-user', { unreadOnly: true });
      expect(unread.map((article) => article.id)).not.toContain(
        'art-mirror-quota',
      );
      const history = await getCachedHistoryArticles('test-user');
      expect(history.map((article) => article.id)).toContain(
        'art-mirror-quota',
      );
    } finally {
      putSpy.mockRestore();
      if (originalDispatch) {
        Object.defineProperty(globalThis, 'dispatchEvent', originalDispatch);
      } else {
        delete (globalThis as Record<string, unknown>).dispatchEvent;
      }
      if (originalNav) {
        Object.defineProperty(globalThis, 'navigator', originalNav);
      } else {
        delete (globalThis as Record<string, unknown>).navigator;
      }
    }
  });

  it('overlays hidden, downvoted, saved, and read outbox mutations across all cached article readers when mirroring hits QuotaExceededError', async () => {
    await activateOfflineUser('test-user');
    await cacheArticles('test-user', [
      {
        id: 'art-quota-hide',
        url: 'https://example.com/art-quota-hide',
        title: 'Hide Under Quota',
        read: false,
        hidden: false,
        saved: false,
      },
      {
        id: 'art-quota-downvote',
        url: 'https://example.com/art-quota-downvote',
        title: 'Downvote Under Quota',
        read: false,
        hidden: false,
        thumbs_down: false,
        saved: false,
      },
      {
        id: 'art-quota-save',
        url: 'https://example.com/art-quota-save',
        title: 'Save Under Quota',
        read: false,
        hidden: false,
        saved: false,
      },
      {
        id: 'art-quota-read',
        url: 'https://example.com/art-quota-read',
        title: 'Read Under Quota',
        read: false,
        hidden: false,
        saved: false,
      },
    ]);

    const putSpy = vi
      .spyOn(memory, 'putRecords')
      .mockImplementation(async (name, records) => {
        if (name === 'articles') {
          throw new DOMException('Storage full', 'QuotaExceededError');
        }
        const store = memory.stores.get(name)!;
        for (const record of records) {
          const val = record as { key?: string; id?: string };
          store.set(val.key ?? val.id ?? '', record);
        }
      });

    try {
      await enqueueOfflineMutations('test-user', [
        { articleId: 'art-quota-hide', type: 'hide' },
        { articleId: 'art-quota-downvote', type: 'thumbs_down' },
        { articleId: 'art-quota-save', type: 'save' },
        { articleId: 'art-quota-read', type: 'read' },
      ]);

      const visible = await getCachedArticles('test-user', {
        visibleOnly: true,
      });
      expect(visible.map((article) => article.id).sort()).toEqual([
        'art-quota-read',
        'art-quota-save',
      ]);

      const saved = await getCachedSavedArticles('test-user');
      expect(saved.map((article) => article.id)).toEqual(['art-quota-save']);
      expect(saved[0]?.saved).toBe(true);

      const history = await getCachedHistoryArticles('test-user');
      expect(history.map((article) => article.id)).toEqual(['art-quota-read']);

      const hiddenById = await getCachedArticleById(
        'test-user',
        'art-quota-hide',
      );
      expect(hiddenById).toMatchObject({
        id: 'art-quota-hide',
        hidden: true,
        hide_reason: 'manual_hide',
      });

      const downvotedById = await getCachedArticleById(
        'test-user',
        'art-quota-downvote',
      );
      expect(downvotedById).toMatchObject({
        id: 'art-quota-downvote',
        thumbs_down: true,
        rejected: true,
        hidden: true,
        hide_reason: 'rejected',
      });

      const savedById = await getCachedArticleById(
        'test-user',
        'art-quota-save',
      );
      expect(savedById?.saved).toBe(true);

      const readById = await getCachedArticleById(
        'test-user',
        'art-quota-read',
      );
      expect(readById?.read).toBe(true);
    } finally {
      putSpy.mockRestore();
    }
  });

  it('preserves an earlier unmirrored save mutation when a subsequent mutation mirror succeeds', async () => {
    await activateOfflineUser('test-user');
    await cacheArticles('test-user', [
      {
        id: 'art-partial-mirror',
        url: 'https://example.com/art-partial-mirror',
        title: 'Partial Mirror Recovery',
        read: false,
        hidden: false,
        saved: false,
      },
    ]);

    let failArticleMirror = true;
    const putSpy = vi
      .spyOn(memory, 'putRecords')
      .mockImplementation(async (name, records) => {
        if (name === 'articles' && failArticleMirror) {
          throw new DOMException('Storage full', 'QuotaExceededError');
        }
        const store = memory.stores.get(name)!;
        for (const record of records) {
          const val = record as { key?: string; id?: string };
          store.set(val.key ?? val.id ?? '', record);
        }
      });

    try {
      await enqueueOfflineMutations('test-user', [
        { articleId: 'art-partial-mirror', type: 'save' },
      ]);
      expect(
        (await getCachedSavedArticles('test-user')).map((a) => a.id),
      ).toEqual(['art-partial-mirror']);

      failArticleMirror = false;
      await enqueueOfflineMutations('test-user', [
        { articleId: 'art-partial-mirror', type: 'read' },
      ]);

      const byId = await getCachedArticleById(
        'test-user',
        'art-partial-mirror',
      );
      expect(byId).toMatchObject({
        id: 'art-partial-mirror',
        saved: true,
        read: true,
      });
      expect(
        (await getCachedSavedArticles('test-user')).map((a) => a.id),
      ).toEqual(['art-partial-mirror']);
      expect(
        (await getCachedHistoryArticles('test-user')).map((a) => a.id),
      ).toEqual(['art-partial-mirror']);
    } finally {
      putSpy.mockRestore();
    }
  });

  it('triggers tiered eviction and retries outbox commit on QuotaExceededError, and rejects cleanly after bounded passes when unrecoverable', async () => {
    await activateOfflineUser('test-user');
    await cacheArticles('test-user', [
      {
        id: 'old-history',
        url: 'https://example.com/old-history',
        title: 'Old History',
        read: true,
        read_at: 1000,
        history_cached: true,
        content: '<p>' + 'h'.repeat(500) + '</p>',
      },
      {
        id: 'saved-keep',
        url: 'https://example.com/saved-keep',
        title: 'Saved Keep',
        saved: true,
        content: '<p>' + 's'.repeat(500) + '</p>',
      },
    ]);

    const originalCommit = memory.commitOutboxBatch;
    let failFirstCommit = true;
    const commitSpy = vi
      .spyOn(memory, 'commitOutboxBatch')
      .mockImplementation(async (records, removed, seqKey, nextSeq) => {
        if (failFirstCommit) {
          failFirstCommit = false;
          throw new DOMException('Quota exceeded', 'QuotaExceededError');
        }
        return originalCommit(records, removed, seqKey, nextSeq);
      });

    try {
      const queued = await enqueueOfflineMutation('test-user', {
        articleId: 'saved-keep',
        type: 'read',
      });
      expect(queued.articleId).toBe('saved-keep');
      expect(commitSpy).toHaveBeenCalledTimes(2);
      expect(await getOfflineMutations('test-user')).toHaveLength(1);
      // History article evicted; saved article preserved with content
      expect(
        memory.stores.get('articles')?.has('test-user\u0000old-history'),
      ).toBe(false);
      const saved = memory.stores
        .get('articles')
        ?.get('test-user\u0000saved-keep') as { content?: string | null };
      expect(saved?.content).toContain('sss');

      // Now simulate unrecoverable zero-quota: no evictable data left
      commitSpy.mockClear();
      commitSpy.mockImplementation(async () => {
        throw new DOMException('Zero quota', 'QuotaExceededError');
      });

      await expect(
        enqueueOfflineMutation('test-user', {
          articleId: 'unrecoverable-art',
          type: 'hide',
        }),
      ).rejects.toMatchObject({ name: 'QuotaExceededError' });

      // No hidden outbox record left behind for unrecoverable-art
      const mutationsAfterFail = await getOfflineMutations('test-user');
      expect(
        mutationsAfterFail.some((m) => m.articleId === 'unrecoverable-art'),
      ).toBe(false);
    } finally {
      commitSpy.mockRestore();
    }
  });

  it('acquires withOutboxLock on online unsave via executeArticleTriage (200 and 404), skips processing saves, removes pending saves, and dispatches outbox events', async () => {
    const { executeArticleTriage } = await import('#lib/client/triage.ts');
    const lockNames: string[] = [];
    const changeEvents: OfflineOutboxChangeDetail[] = [];
    const changedEvents: Array<{ scope?: string } | undefined> = [];
    const onChange = (event: Event) => {
      changeEvents.push(
        (event as CustomEvent<OfflineOutboxChangeDetail>).detail,
      );
    };
    const onChanged = (event: Event) => {
      changedEvents.push(
        (event as CustomEvent<{ scope?: string } | undefined>).detail,
      );
    };

    const pendingSave200 = mutation(1, 'art-unsave-200', 'save', {
      state: 'pending',
    });
    const processingSave200 = mutation(2, 'art-unsave-processing', 'save', {
      state: 'processing',
      processingAt: Date.now(),
    });
    const pendingSave404 = mutation(3, 'art-unsave-404', 'save', {
      state: 'pending',
    });
    const processingSave404 = mutation(4, 'art-unsave-404-processing', 'save', {
      state: 'processing',
      processingAt: Date.now(),
    });

    await cacheArticles('test-user', [
      {
        id: 'art-unsave-200',
        url: 'https://example.com/art-unsave-200',
        title: 'Unsave 200',
        saved: true,
      },
      {
        id: 'art-unsave-processing',
        url: 'https://example.com/art-unsave-processing',
        title: 'Unsave Processing',
        saved: true,
      },
      {
        id: 'art-unsave-404',
        url: 'https://example.com/art-unsave-404',
        title: 'Unsave 404',
        saved: true,
      },
      {
        id: 'art-unsave-404-processing',
        url: 'https://example.com/art-unsave-404-processing',
        title: 'Unsave 404 Processing',
        saved: true,
      },
    ]);
    await memory.putRecords('outbox', [
      pendingSave200,
      processingSave200,
      pendingSave404,
      processingSave404,
    ]);

    vi.stubGlobal('navigator', {
      onLine: true,
      locks: {
        request: async <T>(name: string, callback: () => Promise<T>) => {
          lockNames.push(name);
          return callback();
        },
      },
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          articleId?: string;
        };
        if (body.articleId?.includes('404')) {
          return new Response(JSON.stringify({ error: 'Not found' }), {
            status: 404,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return Response.json({
          operationId: 'op-unsave',
          changes: [{ changed: true, after: { saved: false } }],
        });
      }),
    );
    const target = new EventTarget();
    vi.stubGlobal('dispatchEvent', target.dispatchEvent.bind(target));
    target.addEventListener(OFFLINE_OUTBOX_CHANGE_EVENT, onChange);
    target.addEventListener(OFFLINE_OUTBOX_CHANGED_EVENT, onChanged);
    try {
      await executeArticleTriage({
        scope: 'test-user',
        articleId: 'art-unsave-200',
        action: 'unsave',
      });
      await executeArticleTriage({
        scope: 'test-user',
        articleId: 'art-unsave-processing',
        action: 'unsave',
      });
      await executeArticleTriage({
        scope: 'test-user',
        articleId: 'art-unsave-404',
        action: 'unsave',
      });
      await executeArticleTriage({
        scope: 'test-user',
        articleId: 'art-unsave-404-processing',
        action: 'unsave',
      });
    } finally {
      vi.unstubAllGlobals();
    }

    expect(lockNames).toEqual([
      'feed-me-maybe-outbox:test-user',
      'feed-me-maybe-outbox:test-user',
      'feed-me-maybe-outbox:test-user',
      'feed-me-maybe-outbox:test-user',
    ]);
    // Both non-processing saves were removed; both processing saves remain untouched
    expect(
      (await getOfflineMutations('test-user')).map((item) => item.id),
    ).toEqual([processingSave200.id, processingSave404.id]);
    // Outbox change notifications fired for the two removals (200 and 404)
    expect(changeEvents).toHaveLength(2);
    expect(changedEvents).toEqual([
      { scope: 'test-user' },
      { scope: 'test-user' },
    ]);
  });

  it('coalesces multiple reading_checkpoint mutations per article to the newest updatedAt and serializes checkpoint replay payloads', () => {
    const coalesced = coalesceMutations([
      mutation(1, 'article-cp', 'save'),
      mutation(2, 'article-cp', 'reading_checkpoint', {
        checkpoint: {
          ratio: 0.25,
          headingId: 'sec-1',
          headingText: 'Section 1',
          updatedAt: 1_000,
        },
      }),
      mutation(3, 'article-cp', 'reading_checkpoint', {
        checkpoint: {
          ratio: 0.62,
          headingId: 'sec-3',
          headingText: 'Section 3',
          updatedAt: 3_000,
        },
      }),
      mutation(4, 'article-cp', 'reading_checkpoint', {
        checkpoint: {
          ratio: 0.4,
          headingId: 'sec-2',
          headingText: 'Section 2',
          updatedAt: 2_000,
        },
      }),
    ]);

    expect(coalesced.map((item) => item.type)).toEqual([
      'save',
      'reading_checkpoint',
    ]);
    const cpMutation = coalesced[1];
    expect(cpMutation?.checkpoint).toEqual({
      ratio: 0.62,
      headingId: 'sec-3',
      headingText: 'Section 3',
      updatedAt: 3_000,
    });

    const request = buildInteractionRequest(cpMutation!);
    expect(request.headers).toMatchObject({
      'X-Offline-Protocol': 'v1',
    });
    expect(JSON.parse(String(request.body))).toEqual({
      articleId: 'article-cp',
      type: 'reading_checkpoint',
      queuedAt: cpMutation!.queuedAt,
      ratio: 0.62,
      headingId: 'sec-3',
      headingText: 'Section 3',
      updatedAt: 3_000,
    });
  });

  it('recovers previously stranded HTTP 400 reading_checkpoint mutations once during replay while leaving invalid checkpoints blocked', async () => {
    await activateOfflineUser('alice');
    const strandedValid = mutation(
      1,
      'article-stranded',
      'reading_checkpoint',
      {
        scope: 'alice',
        state: 'blocked',
        blockedStatus: 400,
        lastError: 'ratio must be a number between 0 and 1',
        checkpoint: {
          ratio: 0.65,
          headingId: 'sec-2',
          headingText: 'Section 2',
          updatedAt: 2_500,
        },
      },
    );
    const strandedRepeat400 = mutation(
      2,
      'article-repeat-400',
      'reading_checkpoint',
      {
        scope: 'alice',
        state: 'blocked',
        blockedStatus: 400,
        lastError: 'ratio must be a number between 0 and 1',
        checkpoint: {
          ratio: 0.4,
          headingId: null,
          headingText: null,
          updatedAt: 2_600,
        },
      },
    );
    const invalidRatio = mutation(3, 'article-invalid', 'reading_checkpoint', {
      scope: 'alice',
      state: 'blocked',
      blockedStatus: 400,
      lastError: 'ratio must be a number between 0 and 1',
      checkpoint: {
        ratio: Number.NaN,
        headingId: null,
        headingText: null,
        updatedAt: 2_700,
      },
    });
    const nonCheckpoint400 = mutation(4, 'article-save-400', 'save', {
      scope: 'alice',
      state: 'blocked',
      blockedStatus: 400,
      lastError: 'Invalid request',
    });

    const requeued = requeueStrandedReadingCheckpoints(
      [strandedValid, strandedRepeat400, invalidRatio, nonCheckpoint400],
      5_000,
    );
    expect(requeued[0]).toMatchObject({
      state: 'pending',
      blockedStatus: undefined,
      recoveredCheckpoint400: true,
      nextAttemptAt: 5_000,
    });
    expect(requeued[1]).toMatchObject({
      state: 'pending',
      blockedStatus: undefined,
      recoveredCheckpoint400: true,
    });
    expect(requeued[2]).toBe(invalidRatio);
    expect(requeued[3]).toBe(nonCheckpoint400);

    await memory.putRecords('outbox', [
      strandedValid,
      strandedRepeat400,
      invalidRatio,
      nonCheckpoint400,
    ]);

    const sentIds: string[] = [];
    const fetchImpl = vi.fn<typeof fetch>(async (_input, init) => {
      const payload = JSON.parse(String(init?.body ?? '{}')) as {
        articleId: string;
        ratio?: number;
      };
      sentIds.push(payload.articleId);
      if (payload.articleId === 'article-repeat-400') {
        return Response.json({ error: 'Still invalid' }, { status: 400 });
      }
      expect(payload.ratio).toBe(0.65);
      return Response.json({ ok: true });
    });

    const firstResult = await replayOfflineMutations('alice', {
      fetchImpl,
      now: 10_000,
    });
    expect(firstResult.synced).toBe(1);
    expect(sentIds).toEqual(['article-stranded', 'article-repeat-400']);

    const remainingAfterFirst = await getOfflineMutations('alice');
    expect(remainingAfterFirst.map((item) => item.articleId)).toEqual([
      'article-repeat-400',
      'article-invalid',
      'article-save-400',
    ]);
    expect(remainingAfterFirst[0]).toMatchObject({
      state: 'blocked',
      blockedStatus: 400,
      recoveredCheckpoint400: true,
    });

    // Second replay must not retry article-repeat-400 again
    await replayOfflineMutations('alice', { fetchImpl, now: 20_000 });
    expect(sentIds).toEqual(['article-stranded', 'article-repeat-400']);
  });

  it('batches superseded outbox clearing across multiple articles, open rewrites, processing entries, and per-article target sequences', async () => {
    const openRewritten = mutation(1, 'article-rewrite', 'open', {
      hideOnOpen: true,
    });
    const openRewrittenThenRemoved = mutation(
      2,
      'article-rewrite-then-remove',
      'open',
      { hideOnOpen: true },
    );
    const processingHide = mutation(3, 'article-processing', 'hide', {
      state: 'processing',
    });
    const queuedHide = mutation(4, 'article-remove', 'hide');
    const unrelatedSave = mutation(5, 'article-remove', 'save');
    const untouchedRead = mutation(6, 'article-other', 'read');
    await memory.putRecords('outbox', [
      openRewritten,
      openRewrittenThenRemoved,
      processingHide,
      queuedHide,
      unrelatedSave,
      untouchedRead,
    ]);

    const removed = await clearSupersededOfflineMutationsBatch('test-user', [
      { articleId: '   ', type: 'restore' },
      { articleId: 'article-rewrite', type: 'restore' },
      { articleId: 'article-rewrite-then-remove', type: 'hide' },
      { articleId: 'article-rewrite-then-remove', type: 'unread' },
      { articleId: 'article-processing', type: 'restore' },
      { articleId: 'article-remove', type: 'restore' },
    ]);

    expect(removed).toEqual([openRewrittenThenRemoved.id, queuedHide.id]);
    const remaining = [...memory.stores.get('outbox')!.values()] as Array<
      Pick<OfflineMutation, 'id' | 'type' | 'hideOnOpen' | 'state'>
    >;
    expect(remaining.map((item) => item.id)).toEqual([
      openRewritten.id,
      processingHide.id,
      unrelatedSave.id,
      untouchedRead.id,
    ]);
    expect(memory.stores.get('outbox')!.get(openRewritten.id)).toMatchObject({
      id: openRewritten.id,
      type: 'open',
      hideOnOpen: false,
    });
    expect(memory.stores.get('outbox')!.has(openRewrittenThenRemoved.id)).toBe(
      false,
    );
    expect(memory.stores.get('outbox')!.get(processingHide.id)).toMatchObject({
      id: processingHide.id,
      state: 'processing',
    });
  });

  it('preserves per-article target order for boost restorePreBoost cache updates in batched superseded clearing', async () => {
    await cacheArticles('test-user', [
      {
        id: 'boost-unthumbs-first',
        feed_id: 'feed-1',
        url: 'https://example.com/boost-unthumbs-first',
        title: 'Unthumbs Then Hide',
        hidden: true,
        hide_on_open: false,
        hide_reason: 'rejected',
        thumbs_up: false,
        boosted: false,
        thumbs_down: true,
        rejected: true,
      },
      {
        id: 'boost-hide-first',
        feed_id: 'feed-1',
        url: 'https://example.com/boost-hide-first',
        title: 'Hide Then Unthumbs',
        hidden: true,
        hide_on_open: false,
        hide_reason: 'rejected',
        thumbs_up: false,
        boosted: false,
        thumbs_down: true,
        rejected: true,
      },
    ]);

    const boostUnthumbsFirst = await enqueueOfflineMutation('test-user', {
      articleId: 'boost-unthumbs-first',
      type: 'boost',
      queuedAt: 1_000,
    });
    const boostHideFirst = await enqueueOfflineMutation('test-user', {
      articleId: 'boost-hide-first',
      type: 'boost',
      queuedAt: 1_050,
    });

    memory.articleWrites = 0;
    const removed = await clearSupersededOfflineMutationsBatch('test-user', [
      // unthumbs_up runs first -> removes boost and triggers restorePreBoost
      { articleId: 'boost-unthumbs-first', type: 'unthumbs_up' },
      { articleId: 'boost-unthumbs-first', type: 'hide' },
      // hide runs first -> removes boost without triggering restorePreBoost
      { articleId: 'boost-hide-first', type: 'hide' },
      { articleId: 'boost-hide-first', type: 'unthumbs_up' },
    ]);

    expect(removed).toEqual([boostUnthumbsFirst.id, boostHideFirst.id]);
    expect(memory.articleWrites).toBe(1);

    const cached = await getCachedArticles('test-user');
    const byId = new Map(cached.map((article) => [article.id, article]));
    expect(byId.get('boost-unthumbs-first')).toMatchObject({
      hidden: true,
      hide_reason: 'rejected',
      thumbs_up: false,
      boosted: false,
      thumbs_down: true,
      rejected: true,
    });
    expect(byId.get('boost-hide-first')).toMatchObject({
      hidden: false,
      thumbs_up: true,
      boosted: true,
      thumbs_down: false,
      rejected: false,
    });
  });

  it('acquires the outbox lock once and reads/writes outbox once when settling a multi-article batch', async () => {
    const queued = Array.from({ length: 25 }, (_, index) =>
      mutation(index + 1, `batch-article-${index}`, 'hide'),
    );
    await memory.putRecords('outbox', queued);

    let lockAcquisitions = 0;
    const lockRequest = vi.fn(
      async (_name: string, callback: () => Promise<unknown>) => {
        lockAcquisitions += 1;
        return callback();
      },
    );
    vi.stubGlobal('navigator', {
      locks: { request: lockRequest },
    });

    memory.outboxReads = 0;
    memory.outboxWrites = 0;
    try {
      const removed = await settleSupersededOfflineMutations(
        'test-user',
        queued.map((item) => ({ articleId: item.articleId, type: 'restore' })),
      );
      expect(removed).toEqual(queued.map((item) => item.id));
    } finally {
      vi.unstubAllGlobals();
    }

    expect(lockAcquisitions).toBe(1);
    expect(memory.outboxReads).toBe(1);
    expect(memory.outboxWrites).toBe(1);
    expect(memory.stores.get('outbox')!.size).toBe(0);
  });

  it('routes settleSupersededOfflineMutations overrides and fallbacks safely and swallows rejections', async () => {
    const clearSingle = vi.fn(async () => ['single-1']);
    const clearBatch = vi.fn(async () => ['batch-1', 'batch-1', 'batch-2']);

    // Single target uses per-target clear even when batch override is passed
    expect(
      await settleSupersededOfflineMutations(
        'test-user',
        [{ articleId: 'a1', type: 'restore' }],
        {
          clearSupersededMutations: clearSingle,
          clearSupersededMutationsBatch: clearBatch,
        },
      ),
    ).toEqual(['single-1']);
    expect(clearSingle).toHaveBeenCalledTimes(1);
    expect(clearBatch).not.toHaveBeenCalled();

    // Multi-target with explicit clearSupersededMutations falls back to per-target loop
    clearSingle.mockClear();
    expect(
      await settleSupersededOfflineMutations(
        'test-user',
        [
          { articleId: 'a1', type: 'restore' },
          { articleId: 'a2', type: 'restore' },
        ],
        {
          clearSupersededMutations: clearSingle,
          clearSupersededMutationsBatch: clearBatch,
        },
      ),
    ).toEqual(['single-1']);
    expect(clearSingle).toHaveBeenCalledTimes(2);
    expect(clearBatch).not.toHaveBeenCalled();

    // Multi-target without clearSupersededMutations calls batch override once and deduplicates IDs
    expect(
      await settleSupersededOfflineMutations(
        'test-user',
        [
          { articleId: 'a1', type: 'restore' },
          { articleId: 'a2', type: 'restore' },
        ],
        {
          clearSupersededMutationsBatch: clearBatch,
        },
      ),
    ).toEqual(['batch-1', 'batch-2']);
    expect(clearBatch).toHaveBeenCalledTimes(1);

    // Rejected batch promise is swallowed and returns []
    const rejectingBatch = vi.fn(async () => {
      throw new Error('idb failure');
    });
    expect(
      await settleSupersededOfflineMutations(
        'test-user',
        [
          { articleId: 'a1', type: 'restore' },
          { articleId: 'a2', type: 'restore' },
        ],
        {
          clearSupersededMutationsBatch: rejectingBatch,
        },
      ),
    ).toEqual([]);
  });

  it('resets cached reading checkpoints to server state when dismissing blocked reading_checkpoint mutations and keeps them cleared after snapshot refresh', async () => {
    await activateOfflineUser('test-user');
    await cacheArticles('test-user', [
      {
        id: 'cp-older-server',
        url: 'https://example.com/cp-older-server',
        title: 'Checkpoint Older Server',
        saved: true,
        reading_progress_ratio: 0.88,
        reading_checkpoint_heading_id: 'local-blocked',
        reading_checkpoint_heading_text: 'Local Blocked',
        reading_checkpoint_updated_at: 9_000,
      },
      {
        id: 'cp-null-server',
        url: 'https://example.com/cp-null-server',
        title: 'Checkpoint Null Server',
        saved: true,
        reading_progress_ratio: 0.64,
        reading_checkpoint_heading_id: 'local-null-blocked',
        reading_checkpoint_heading_text: 'Local Null Blocked',
        reading_checkpoint_updated_at: 8_500,
      },
    ]);

    await memory.putRecords('outbox', [
      mutation(1, 'cp-older-server', 'reading_checkpoint', {
        scope: 'test-user',
        state: 'blocked',
        blockedStatus: 400,
        lastError: 'Invalid checkpoint',
        checkpoint: {
          ratio: 0.88,
          headingId: 'local-blocked',
          headingText: 'Local Blocked',
          updatedAt: 9_000,
        },
      }),
      mutation(2, 'cp-null-server', 'reading_checkpoint', {
        scope: 'test-user',
        state: 'blocked',
        blockedStatus: 400,
        lastError: 'Invalid checkpoint',
        checkpoint: {
          ratio: 0.64,
          headingId: 'local-null-blocked',
          headingText: 'Local Null Blocked',
          updatedAt: 8_500,
        },
      }),
    ]);

    const serverOlderArticle = {
      id: 'cp-older-server',
      url: 'https://example.com/cp-older-server',
      title: 'Checkpoint Older Server',
      saved: true,
      reading_progress_ratio: 0.3,
      reading_checkpoint_heading_id: 'server-sec',
      reading_checkpoint_heading_text: 'Server Section',
      reading_checkpoint_updated_at: 3_000,
    };
    const serverNullArticle = {
      id: 'cp-null-server',
      url: 'https://example.com/cp-null-server',
      title: 'Checkpoint Null Server',
      saved: true,
      reading_progress_ratio: null,
      reading_checkpoint_heading_id: null,
      reading_checkpoint_heading_text: null,
      reading_checkpoint_updated_at: null,
    };

    const methods: string[] = [];
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      methods.push(`${method} ${url}`);
      if (url === '/api/offline/articles' && method === 'POST') {
        return Response.json({
          articles: [serverOlderArticle, serverNullArticle],
        });
      }
      if (url === '/api/offline/articles' && method === 'GET') {
        return Response.json({
          snapshotAt: 10_000,
          savedArticles: [serverOlderArticle, serverNullArticle],
          articles: [],
          digests: [],
        });
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    });

    const result = await dismissBlockedOfflineMutations('test-user', {
      fetchImpl,
    });
    expect(result).toEqual({
      dismissed: 2,
      remaining: 0,
      refreshed: true,
    });
    expect(methods).toEqual([
      'POST /api/offline/articles',
      'GET /api/offline/articles',
    ]);
    expect(await getOfflineMutations('test-user')).toEqual([]);

    expect(
      await getCachedArticleById('test-user', 'cp-older-server'),
    ).toMatchObject({
      reading_progress_ratio: 0.3,
      reading_checkpoint_heading_id: 'server-sec',
      reading_checkpoint_heading_text: 'Server Section',
      reading_checkpoint_updated_at: 3_000,
    });
    expect(
      await getCachedArticleById('test-user', 'cp-null-server'),
    ).toMatchObject({
      reading_progress_ratio: null,
      reading_checkpoint_heading_id: null,
      reading_checkpoint_heading_text: null,
      reading_checkpoint_updated_at: null,
    });
  });

  it('yields withOutboxLock and settles, reconciles, and records outbox-last-synced after each mutation so waiting writes interleave between requests', async () => {
    const baseTime = 1_700_000_000_000;
    const replayNow = baseTime + 5_000;
    await cacheArticles('test-user', [
      {
        id: 'yield-a1',
        url: 'https://example.com/yield-a1',
        title: 'Yield A1',
        read: false,
        saved: false,
        hidden: false,
      },
      {
        id: 'yield-a2',
        url: 'https://example.com/yield-a2',
        title: 'Yield A2',
        read: false,
        saved: false,
        hidden: false,
      },
      {
        id: 'yield-a3',
        url: 'https://example.com/yield-a3',
        title: 'Yield A3',
        read: false,
        saved: false,
        hidden: false,
      },
    ]);
    await enqueueOfflineMutation('test-user', {
      articleId: 'yield-a1',
      type: 'read',
      queuedAt: baseTime,
    });
    await enqueueOfflineMutation('test-user', {
      articleId: 'yield-a2',
      type: 'save',
      queuedAt: baseTime + 1,
    });

    const events: string[] = [];
    let releaseFirstFetch!: () => void;
    let firstFetchStarted!: () => void;
    const firstFetchStartedPromise = new Promise<void>((resolve) => {
      firstFetchStarted = resolve;
    });
    let pendingStateBeforeSecondFetch: string[] = [];
    let syncedAtBeforeSecondFetch: string | number | undefined;
    let reconciledA1BeforeSecondFetch: boolean | null | undefined;

    const fetchImpl = vi.fn<typeof fetch>(async (_input, init) => {
      const payload = JSON.parse(String(init?.body ?? '{}')) as {
        articleId: string;
        type: string;
      };
      events.push(`fetch-start:${payload.articleId}:${payload.type}`);
      if (payload.articleId === 'yield-a1') {
        firstFetchStarted();
        await new Promise<void>((resolve) => {
          releaseFirstFetch = resolve;
        });
        events.push(`fetch-end:${payload.articleId}:${payload.type}`);
        return Response.json({
          changes: [
            {
              articleId: 'yield-a1',
              after: {
                read: true,
                readAt: replayNow,
                saved: false,
                hidden: true,
                thumbsUp: false,
                thumbsDown: false,
              },
            },
          ],
        });
      }
      if (payload.articleId === 'yield-a2') {
        pendingStateBeforeSecondFetch = (
          await getOfflineMutations('test-user')
        ).map((m) => `${m.articleId}:${m.type}`);
        syncedAtBeforeSecondFetch = memory.meta.get(
          'outbox-last-synced:test-user',
        );
        reconciledA1BeforeSecondFetch = (
          await getCachedArticleById('test-user', 'yield-a1')
        )?.hidden;
      }
      events.push(`fetch-end:${payload.articleId}:${payload.type}`);
      return Response.json({ ok: true });
    });

    const replayPromise = replayOfflineMutations('test-user', {
      fetchImpl,
      now: replayNow,
    });
    await firstFetchStartedPromise;

    // Queue a new local write while mutation 1's fetch holds withOutboxLock.
    const interleavedWritePromise = enqueueOfflineMutation('test-user', {
      articleId: 'yield-a3',
      type: 'hide',
      queuedAt: baseTime + 2,
    }).then(() => {
      events.push('enqueue-committed:yield-a3:hide');
    });

    // Release mutation 1 so iteration 1 settles and yields the lock.
    releaseFirstFetch();

    await interleavedWritePromise;
    const result = await replayPromise;

    // The waiting write must commit between mutation 1 and mutation 2.
    expect(events).toEqual([
      'fetch-start:yield-a1:read',
      'fetch-end:yield-a1:read',
      'enqueue-committed:yield-a3:hide',
      'fetch-start:yield-a2:save',
      'fetch-end:yield-a2:save',
      'fetch-start:yield-a3:hide',
      'fetch-end:yield-a3:hide',
    ]);
    // Mutation 1 was already settled, reconciled, and outbox-last-synced persisted before mutation 2 started.
    expect(pendingStateBeforeSecondFetch).toEqual([
      'yield-a2:save',
      'yield-a3:hide',
    ]);
    expect(syncedAtBeforeSecondFetch).toBe(replayNow);
    expect(reconciledA1BeforeSecondFetch).toBe(true);
    expect(result).toMatchObject({
      state: 'idle',
      synced: 3,
      remaining: 0,
    });
  });

  it('respects maxMutations budgets across per-mutation lock iterations', async () => {
    const baseTime = 1_700_000_000_000;
    await enqueueOfflineMutation('test-user', {
      articleId: 'budget-1',
      type: 'read',
      queuedAt: baseTime,
    });
    await enqueueOfflineMutation('test-user', {
      articleId: 'budget-2',
      type: 'save',
      queuedAt: baseTime + 1,
    });
    await enqueueOfflineMutation('test-user', {
      articleId: 'budget-3',
      type: 'hide',
      queuedAt: baseTime + 2,
    });

    const sent: string[] = [];
    const fetchImpl = vi.fn<typeof fetch>(async (_input, init) => {
      const payload = JSON.parse(String(init?.body ?? '{}')) as {
        articleId: string;
      };
      sent.push(payload.articleId);
      return Response.json({ ok: true });
    });

    const result = await replayOfflineMutations('test-user', {
      fetchImpl,
      now: baseTime + 5_000,
      maxMutations: 2,
    });

    expect(sent).toEqual(['budget-1', 'budget-2']);
    expect(result).toMatchObject({
      state: 'retrying',
      synced: 2,
      remaining: 1,
    });
    expect(
      (await getOfflineMutations('test-user')).map((m) => m.articleId),
    ).toEqual(['budget-3']);
  });

  it('replays clustered offline mutations with feedbackArticleIds: [] on duplicates so only the primary article records preference feedback', async () => {
    const { createTestDb } = await import('#lib/server/db/test-db.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const { POST: postInteraction } =
      await import('../../routes/api/interactions/+server');

    const testDb = createTestDb('outbox-cluster-feedback-');
    try {
      const db = getDb();
      const now = 1_700_000_000_000;

      for (let i = 1; i <= 3; i += 1) {
        db.prepare(
          `INSERT INTO feeds (id, url, title, enabled, created_at, updated_at)
           VALUES (?, ?, ?, 1, ?, ?)`,
        ).run(
          `off-feed-${i}`,
          `https://off-feed-${i}.example/rss`,
          `Offline Feed ${i}`,
          now,
          now,
        );
        db.prepare(
          `INSERT INTO articles (
             id, feed_id, guid, url, title, content, summary, categories,
             published_at, fetched_at, heuristic_score, jev_score, combined_score,
             read, saved, hidden, thumbs_up, thumbs_down, rejected, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, '', '', '[]', ?, ?, 50, 0.8, 0.78, 0, 0, 0, 0, 0, 0, ?, ?)`,
        ).run(
          `off-cl-${i}`,
          `off-feed-${i}`,
          `guid-off-cl-${i}`,
          `https://off-feed-${i}.example/story`,
          'Offline Cluster Story',
          now,
          now,
          now,
          now,
        );
        db.prepare(
          `INSERT INTO article_ai_metadata (
             id, article_id, summary, topics, entities, analysis_status, processed_at, created_at
           ) VALUES (?, ?, '', '["AI Hardware"]', '["Acme Chips"]', 'ready', ?, ?)`,
        ).run(`meta-off-cl-${i}`, `off-cl-${i}`, now, now);
      }

      await enqueueOfflineMutations('test-user', [
        {
          articleId: 'off-cl-1',
          type: 'thumbs_down',
          idempotencyKey: 'off-cl-key',
          queuedAt: now + 10,
        },
        {
          articleId: 'off-cl-2',
          type: 'thumbs_down',
          idempotencyKey: 'off-cl-key:off-cl-2',
          queuedAt: now + 10,
          feedbackArticleIds: [],
        },
        {
          articleId: 'off-cl-3',
          type: 'thumbs_down',
          idempotencyKey: 'off-cl-key:off-cl-3',
          queuedAt: now + 10,
          feedbackArticleIds: [],
        },
      ]);

      const queued = await getOfflineMutations('test-user');
      expect(queued[0]?.feedbackArticleIds).toBeUndefined();
      expect(queued[1]?.feedbackArticleIds).toEqual([]);
      expect(queued[2]?.feedbackArticleIds).toEqual([]);

      const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
        expect(String(input)).toBe('/api/interactions');
        return postInteraction({
          request: new Request('http://localhost/api/interactions', init),
          locals: { sessionId: 'sess-offline' },
        } as never);
      });

      const replay = await replayOfflineMutations('test-user', {
        fetchImpl,
        now: now + 5_000,
      });
      expect(replay).toMatchObject({ state: 'idle', synced: 3, remaining: 0 });

      const states = db
        .prepare(
          `SELECT id, rejected, hidden FROM articles
           WHERE id IN ('off-cl-1', 'off-cl-2', 'off-cl-3')
           ORDER BY id ASC`,
        )
        .all() as Array<{ id: string; rejected: number; hidden: number }>;
      expect(states).toEqual([
        { id: 'off-cl-1', rejected: 1, hidden: 1 },
        { id: 'off-cl-2', rejected: 1, hidden: 1 },
        { id: 'off-cl-3', rejected: 1, hidden: 1 },
      ]);

      const interactions = db
        .prepare(
          `SELECT article_id, interaction_type FROM user_interactions
           WHERE article_id IN ('off-cl-1', 'off-cl-2', 'off-cl-3')`,
        )
        .all() as Array<{ article_id: string; interaction_type: string }>;
      expect(interactions).toEqual([
        { article_id: 'off-cl-1', interaction_type: 'thumbs_down' },
      ]);

      const pref = db
        .prepare(
          `SELECT evidence_count FROM user_preference_memory
           WHERE label = 'topic:ai_hardware'`,
        )
        .get() as { evidence_count: number };
      expect(pref.evidence_count).toBe(1);
    } finally {
      testDb.cleanup();
    }
  });
});
