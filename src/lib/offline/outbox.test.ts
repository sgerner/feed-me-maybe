import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const memoryDb = vi.hoisted(() => {
  const stores = new Map<string, Map<string, unknown>>();
  const meta = new Map<string, string | number>();
  const keyFor = (_store: string, record: unknown) => {
    const value = record as { key?: string; id?: string };
    return value.key ?? value.id ?? '';
  };

  for (const name of ['articles', 'digests', 'outbox']) {
    stores.set(name, new Map());
  }

  return {
    stores,
    outbox: stores.get('outbox')!,
    meta,
    reset() {
      for (const records of stores.values()) records.clear();
      meta.clear();
    },
    normalizeOfflineScope(scope: string) {
      const normalized = scope.trim();
      if (!normalized) throw new Error('An offline account scope is required');
      return normalized;
    },
    scopedKey: (scope: string, id: string) => `${scope}\u0000${id}`,
    async getAllRecords(name: string) {
      return [...(stores.get(name)?.values() ?? [])];
    },
    async getMetaValue(key: string) {
      return meta.get(key);
    },
    async putMetaValue(key: string, value: string | number) {
      meta.set(key, value);
    },
    async clearOfflineStores() {
      for (const records of stores.values()) records.clear();
      meta.clear();
    },
    async putRecords(name: string, records: unknown[]) {
      const store = stores.get(name)!;
      for (const record of records) store.set(keyFor(name, record), record);
    },
    async replaceRecords(
      name: string,
      records: unknown[],
      removed: string[] = [],
    ) {
      const store = stores.get(name)!;
      for (const key of removed) store.delete(key);
      for (const record of records) store.set(keyFor(name, record), record);
    },
    async settleOutboxReplay(updated: unknown[], removedIds: string[]) {
      const store = stores.get('outbox')!;
      for (const id of removedIds) store.delete(id);
      for (const record of updated) {
        const key = keyFor('outbox', record);
        if (store.has(key)) store.set(key, record);
      }
    },
  };
});

vi.mock('./db', () => memoryDb);

import {
  buildInteractionRequest,
  calculateRetryDelay,
  clearSupersededOfflineMutations,
  coalesceMutations,
  enqueueOfflineMutation,
  getOfflineMutations,
  isOfflineQueueDrained,
  replayOfflineMutations,
  requeueBlockedMutations,
  replayMutationBatch,
  resetPendingMutations,
} from './outbox';
import { mutationDedupeKey } from './state';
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
    memoryDb.reset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('attaches a 15s AbortSignal.timeout when replaying scoped outbox mutations', async () => {
    const queued = mutation(1, 'article-1', 'save');
    memoryDb.outbox.set(queued.id, queued);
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

  it('coalesces hide/restore/thumbs_down and thumbs_up/unthumbs_up/boost sequences cleanly', () => {
    const coalesced = coalesceMutations([
      mutation(1, 'article-1', 'hide'),
      mutation(2, 'article-1', 'restore'),
      mutation(3, 'article-2', 'thumbs_down'),
      mutation(4, 'article-2', 'restore'),
      mutation(5, 'article-3', 'thumbs_up'),
      mutation(6, 'article-3', 'unthumbs_up'),
      mutation(7, 'article-4', 'thumbs_up'),
      mutation(8, 'article-4', 'boost'),
    ]);

    expect(coalesced.map((item) => `${item.articleId}:${item.type}`)).toEqual([
      'article-1:restore',
      'article-2:restore',
      'article-3:unthumbs_up',
      'article-4:boost',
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

  it('halts batch replay at the first unready pending mutation so newer items never bypass older ones', async () => {
    const sent: string[] = [];
    const result = await replayMutationBatch(
      [
        mutation(1, 'article-1', 'hide', { nextAttemptAt: 5_000, attempts: 1 }),
        mutation(2, 'article-2', 'save', { nextAttemptAt: 100 }),
        mutation(3, 'article-3', 'read', { nextAttemptAt: 200 }),
      ],
      async (item) => {
        sent.push(item.articleId);
        return { ok: true, status: 200 };
      },
      { now: 1_000 },
    );

    expect(sent).toEqual([]);
    expect(result.stopped).toBe(true);
    expect(result.synced).toBe(0);
    expect(result.updated.map((item) => item.articleId)).toEqual([
      'article-1',
      'article-2',
      'article-3',
    ]);
  });

  it('coalesces opposite reactions across groups (thumbs_down <-> boost/thumbs_up)', () => {
    const coalesced = coalesceMutations([
      mutation(1, 'article-1', 'thumbs_down'),
      mutation(2, 'article-1', 'boost'),
      mutation(3, 'article-2', 'thumbs_up'),
      mutation(4, 'article-2', 'thumbs_down'),
      mutation(5, 'article-3', 'thumbs_down'),
      mutation(6, 'article-3', 'thumbs_up'),
      mutation(7, 'article-4', 'thumbs_up'),
      mutation(8, 'article-4', 'hide'),
    ]);

    expect(coalesced.map((item) => `${item.articleId}:${item.type}`)).toEqual([
      'article-1:boost',
      'article-2:thumbs_down',
      'article-3:thumbs_up',
      'article-4:thumbs_up',
      'article-4:hide',
    ]);
  });

  it('resets retry timers on backed-off pending mutations without touching blocked or ready items', () => {
    const backedOff = mutation(1, 'article-1', 'hide', {
      attempts: 2,
      nextAttemptAt: 60_000,
    });
    const ready = mutation(2, 'article-2', 'read', { nextAttemptAt: 500 });
    const conflict = mutation(3, 'article-3', 'save', {
      state: 'conflict',
      nextAttemptAt: 60_000,
    });

    const reset = resetPendingMutations([backedOff, ready, conflict], 1_000);
    expect(reset[0].nextAttemptAt).toBe(1_000);
    expect(reset[1]).toBe(ready);
    expect(reset[2]).toBe(conflict);
  });

  describe('browser connectivity guards and reconnect draining', () => {
    beforeEach(() => {
      memoryDb.reset();
    });

    afterEach(() => {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    });

    it('queues four actions offline without SyncManager with zero /api/interactions requests and attempts at 0', async () => {
      const fetchSpy = vi.fn();
      const postMessageSpy = vi.fn();
      vi.stubGlobal('fetch', fetchSpy);
      vi.stubGlobal('navigator', {
        onLine: false,
        serviceWorker: {
          ready: Promise.resolve({
            active: { postMessage: postMessageSpy },
          }),
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        },
      });

      await enqueueOfflineMutation('user-1', {
        articleId: 'article-1',
        type: 'read',
        queuedAt: 100,
      });
      await enqueueOfflineMutation('user-1', {
        articleId: 'article-2',
        type: 'save',
        queuedAt: 200,
      });
      await enqueueOfflineMutation('user-1', {
        articleId: 'article-3',
        type: 'hide',
        queuedAt: 300,
      });
      await enqueueOfflineMutation('user-1', {
        articleId: 'article-4',
        type: 'thumbs_down',
        queuedAt: 400,
      });
      await Promise.resolve();
      await Promise.resolve();

      const queued = await getOfflineMutations('user-1');
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(postMessageSpy).not.toHaveBeenCalled();
      expect(queued).toHaveLength(4);
      expect(queued.map((item) => item.attempts)).toEqual([0, 0, 0, 0]);
    });

    it('resets backed-off timers on reconnect and drains all pending mutations in sequence order before refreshAll', async () => {
      const events: string[] = [];
      const windowListeners = new Map<string, Set<() => void>>();
      let online = false;

      const addWindowListener = (event: string, listener: () => void) => {
        if (!windowListeners.has(event)) windowListeners.set(event, new Set());
        windowListeners.get(event)!.add(listener);
      };
      const removeWindowListener = (event: string, listener: () => void) => {
        windowListeners.get(event)?.delete(listener);
      };

      vi.stubGlobal('window', {
        addEventListener: addWindowListener,
        removeEventListener: removeWindowListener,
      });
      vi.stubGlobal('document', {
        visibilityState: 'visible',
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      });
      vi.stubGlobal('navigator', {
        get onLine() {
          return online;
        },
        serviceWorker: {
          ready: Promise.resolve({ active: { postMessage: vi.fn() } }),
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        },
      });
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input);
          if (url === '/api/interactions') {
            const body = JSON.parse(String(init?.body || '{}')) as {
              articleId: string;
              type: string;
            };
            events.push(`send:${body.articleId}:${body.type}`);
            return new Response(JSON.stringify({ success: true }), {
              status: 200,
            });
          }
          if (url === '/api/offline/articles') {
            return Response.json({ articles: [], savedArticles: [] });
          }
          return new Response(null, { status: 404 });
        }),
      );

      const m1 = await enqueueOfflineMutation('user-1', {
        articleId: 'article-1',
        type: 'hide',
        queuedAt: 100,
      });
      await enqueueOfflineMutation('user-1', {
        articleId: 'article-2',
        type: 'save',
        queuedAt: 200,
      });
      await enqueueOfflineMutation('user-1', {
        articleId: 'article-3',
        type: 'read',
        queuedAt: 300,
      });
      // Simulate a previously backed-off head-of-line mutation before reconnect.
      await memoryDb.putRecords('outbox', [
        { ...m1, attempts: 2, nextAttemptAt: Date.now() + 300_000 },
      ]);

      let pendingSyncedCount = 0;
      const refreshAll = vi.fn(() => {
        events.push('refreshAll');
      });
      const cleanup = installOfflineSync('user-1', {
        onReplay: (result) => {
          pendingSyncedCount += result.synced;
          if (pendingSyncedCount > 0 && isOfflineQueueDrained(result)) {
            pendingSyncedCount = 0;
            refreshAll();
          }
        },
      });

      expect(events).toEqual([]);

      online = true;
      for (const listener of windowListeners.get('online') ?? []) {
        listener();
      }
      await vi.waitFor(() => {
        expect(refreshAll).toHaveBeenCalledTimes(1);
      });

      expect(events).toEqual([
        'send:article-1:hide',
        'send:article-2:save',
        'send:article-3:read',
        'refreshAll',
      ]);
      expect(await getOfflineMutations('user-1')).toEqual([]);
      cleanup();
    });

    it('defers refreshAll across transient retry batches until the queue finishes draining', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(10_000);

      const events: string[] = [];
      let failSecondOnce = true;

      vi.stubGlobal('window', {
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      });
      vi.stubGlobal('document', {
        visibilityState: 'visible',
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      });
      vi.stubGlobal('navigator', {
        onLine: true,
        serviceWorker: {
          ready: Promise.resolve({ active: { postMessage: vi.fn() } }),
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        },
      });
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input);
          if (url === '/api/interactions') {
            const body = JSON.parse(String(init?.body || '{}')) as {
              articleId: string;
            };
            if (body.articleId === 'article-2' && failSecondOnce) {
              failSecondOnce = false;
              events.push('transient:article-2');
              return new Response('unavailable', { status: 503 });
            }
            events.push(`synced:${body.articleId}`);
            return Response.json({ success: true });
          }
          return Response.json({ articles: [], savedArticles: [] });
        }),
      );

      await enqueueOfflineMutation('user-1', {
        articleId: 'article-1',
        type: 'hide',
        queuedAt: 100,
      });
      await enqueueOfflineMutation('user-1', {
        articleId: 'article-2',
        type: 'hide',
        queuedAt: 200,
      });
      await enqueueOfflineMutation('user-1', {
        articleId: 'article-3',
        type: 'hide',
        queuedAt: 300,
      });

      let pendingSyncedCount = 0;
      const refreshAll = vi.fn(() => {
        events.push(`refreshAll:${pendingSyncedCount}`);
      });

      const cleanup = installOfflineSync('user-1', {
        onReplay: (result) => {
          pendingSyncedCount += result.synced;
          if (pendingSyncedCount > 0 && isOfflineQueueDrained(result)) {
            refreshAll();
            pendingSyncedCount = 0;
          }
        },
      });

      await vi.advanceTimersByTimeAsync(50);
      expect(refreshAll).not.toHaveBeenCalled();
      expect(events).toEqual(['synced:article-1', 'transient:article-2']);

      await vi.advanceTimersByTimeAsync(1_000);
      expect(refreshAll).toHaveBeenCalledTimes(1);
      expect(events).toEqual([
        'synced:article-1',
        'transient:article-2',
        'synced:article-2',
        'synced:article-3',
        'refreshAll:3',
      ]);
      cleanup();
    });

    it('syncs thumbs_down followed by boost offline on one article cleanly without HTTP 409 conflicts', async () => {
      vi.stubGlobal('navigator', { onLine: false });

      await enqueueOfflineMutation('user-1', {
        articleId: 'article-1',
        type: 'thumbs_down',
        queuedAt: 2_000,
      });
      await enqueueOfflineMutation('user-1', {
        articleId: 'article-1',
        type: 'boost',
        queuedAt: 1_900,
      });

      const queued = await getOfflineMutations('user-1');
      expect(queued).toHaveLength(1);
      expect(queued[0].type).toBe('boost');

      let latestServerTimestamp = 0;
      const appliedActions: string[] = [];
      const result = await replayOfflineMutations('user-1', {
        now: 3_000,
        fetchImpl: async (_input, init) => {
          const body = JSON.parse(String(init?.body || '{}')) as {
            type: string;
            queuedAt: number;
          };
          if (latestServerTimestamp > body.queuedAt) {
            return new Response('Conflict', { status: 409 });
          }
          latestServerTimestamp = body.queuedAt;
          appliedActions.push(body.type);
          return Response.json({ success: true });
        },
      });

      expect(result.conflicts).toBe(0);
      expect(result.synced).toBe(1);
      expect(result.remaining).toBe(0);
      expect(appliedActions).toEqual(['boost']);
    });

    it('serializes clearSupersededOfflineMutations through Web Locks and preserves unrelated actions', async () => {
      const lockOrder: string[] = [];
      vi.stubGlobal('navigator', {
        onLine: false,
        locks: {
          request: async <T>(name: string, callback: () => Promise<T>) => {
            lockOrder.push(name);
            return callback();
          },
        },
      });

      await enqueueOfflineMutation('user-1', {
        articleId: 'article-1',
        type: 'unsave',
        queuedAt: 100,
      });
      await enqueueOfflineMutation('user-1', {
        articleId: 'article-1',
        type: 'read',
        queuedAt: 200,
      });

      const removed = await clearSupersededOfflineMutations(
        'user-1',
        'article-1',
        'save',
      );
      expect(removed).toBe(1);
      expect(lockOrder).toContain('feed-me-maybe-outbox:user-1');

      const remaining = await getOfflineMutations('user-1');
      expect(remaining.map((item) => item.type)).toEqual(['read']);
    });

    it('clears stale queued open mutations on live online triage and advances queuedAt when retrying conflicts', async () => {
      vi.stubGlobal('navigator', { onLine: false });

      await enqueueOfflineMutation('user-1', {
        articleId: 'article-open',
        type: 'open',
        queuedAt: 100,
      });
      await enqueueOfflineMutation('user-1', {
        articleId: 'article-open',
        type: 'save',
        queuedAt: 150,
      });

      const cleared = await clearSupersededOfflineMutations(
        'user-1',
        'article-open',
        'unread',
      );
      expect(cleared).toBe(1);
      expect(
        (await getOfflineMutations('user-1')).map((item) => item.type),
      ).toEqual(['save']);

      const conflicted = mutation(4, 'article-conflict', 'hide', {
        state: 'conflict',
        queuedAt: 1_000,
        idempotencyKey: 'old-conflict-key',
      });
      const [retried] = requeueBlockedMutations([conflicted], 9_500);
      expect(retried).toMatchObject({
        state: 'pending',
        queuedAt: 9_500,
        nextAttemptAt: 9_500,
      });
      expect(retried.idempotencyKey).not.toBe('old-conflict-key');

      const [monotonicRetried] = requeueBlockedMutations([conflicted], 500);
      expect(monotonicRetried).toMatchObject({
        state: 'pending',
        queuedAt: 1_001,
        nextAttemptAt: 500,
      });

      const openCoalesced = coalesceMutations([
        mutation(1, 'article-seq', 'unread'),
        mutation(2, 'article-seq', 'open'),
      ]);
      expect(openCoalesced.map((item) => item.type)).toEqual(['open']);

      const openThenUnread = coalesceMutations([
        mutation(1, 'article-seq', 'open'),
        mutation(2, 'article-seq', 'unread'),
      ]);
      expect(openThenUnread.map((item) => item.type)).toEqual([
        'open',
        'unread',
      ]);
    });
  });
});
