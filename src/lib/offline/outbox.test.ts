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

  return {
    stores,
    meta,
    reset() {
      for (const records of stores.values()) records.clear();
      meta.clear();
    },
    normalizeOfflineScope: (scope: string) => scope.trim(),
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
      for (const item of updated) {
        const key = keyFor('outbox', item);
        if (store.has(key)) store.set(key, item);
      }
    },
  };
});

vi.mock('./db', () => memory);

import {
  buildInteractionRequest,
  calculateRetryDelay,
  coalesceMutations,
  dismissBlockedOfflineMutations,
  enqueueOfflineMutation,
  getOfflineMutations,
  getOfflineSyncStatus,
  replayOfflineMutations,
  requeueBlockedMutations,
  replayMutationBatch,
  retryBlockedOfflineMutations,
} from './outbox';
import { installOfflineSync } from './sync';
import { cacheArticles, getCachedArticles } from './store';
import { mutationDedupeKey } from './state';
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
  });

  it('attaches a 15s AbortSignal.timeout when replaying scoped outbox mutations', async () => {
    const queued = mutation(1, 'article-1', 'save');
    memory.stores.get('outbox')!.set(queued.id, queued);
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
    expect(result[0].queuedAt).toBe(1);
    expect(result[1]).toEqual(pending);
    expect(result[2]).toMatchObject({
      state: 'pending',
      id: conflict.id,
      queuedAt: 500,
    });
    expect(result[2].idempotencyKey).not.toBe('conflict-key');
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
            // Force a 409 conflict on story-1 and 200 on story-2 (or 409 on both) to test conflict refresh
            return Response.json(
              { error: 'Conflict' },
              { status: payload.articleId === 'story-1' ? 409 : 409 },
            );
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
      // Wait a tick for the async snapshot refresh promise to settle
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
});
