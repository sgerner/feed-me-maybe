import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const idbMocks = vi.hoisted(() => {
  const stores = new Map<string, Map<string, unknown>>([
    ['articles', new Map()],
    ['digests', new Map()],
    ['outbox', new Map()],
  ]);
  const meta = new Map<string, string | number>();
  const keyFor = (record: unknown) => {
    const value = record as { key?: string; id?: string };
    return value.key ?? value.id ?? '';
  };
  return {
    stores,
    meta,
    reset() {
      for (const s of stores.values()) s.clear();
      meta.clear();
    },
    normalizeOfflineScope: (scope: string) => scope.trim(),
    scopedKey: (scope: string, id: string) => `${scope}\u0000${id}`,
    getAllRecords: vi.fn(async (name: string) => [
      ...(stores.get(name)?.values() ?? []),
    ]),
    getMetaValue: vi.fn(async (key: string) => meta.get(key)),
    putMetaValue: vi.fn(async (key: string, value: string | number) => {
      meta.set(key, value);
    }),
    clearOfflineStores: vi.fn(async () => {
      for (const s of stores.values()) s.clear();
      meta.clear();
    }),
    putRecords: vi.fn(async (name: string, records: unknown[]) => {
      const store = stores.get(name)!;
      for (const record of records) store.set(keyFor(record), record);
    }),
    replaceRecords: vi.fn(
      async (name: string, records: unknown[], removed: string[] = []) => {
        const store = stores.get(name)!;
        for (const key of removed) store.delete(key);
        for (const record of records) store.set(keyFor(record), record);
      },
    ),
    settleOutboxReplay: vi.fn(
      async (updated: OfflineMutation[], removedIds: string[]) => {
        const outbox = stores.get('outbox')!;
        for (const id of removedIds) outbox.delete(id);
        for (const item of updated) {
          if (outbox.has(item.id)) outbox.set(item.id, item);
        }
      },
    ),
  };
});

vi.mock('./db', () => idbMocks);

import {
  buildInteractionRequest,
  calculateRetryDelay,
  coalesceMutations,
  enqueueOfflineMutations,
  getOfflineMutations,
  replayOfflineMutations,
  requeueBlockedMutations,
  replayMutationBatch,
} from './outbox';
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
    idbMocks.reset();
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('attaches a 15s AbortSignal.timeout when replaying scoped outbox mutations', async () => {
    const queued = mutation(1, 'article-1', 'save');
    idbMocks.stores.get('outbox')!.set(queued.id, queued);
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

  it('queues 200 offline restores in one batched outbox and articles pass', async () => {
    const articles = Array.from({ length: 200 }, (_, i) => ({
      id: `rec-bulk-${i}`,
      url: `https://example.com/rb/${i}`,
      title: `Bulk ${i}`,
      hidden: true,
      rejected: i % 3 === 0,
      thumbs_down: i % 3 === 0,
      hide_reason: (i % 3 === 0 ? 'rejected' : 'preference_model') as
        'rejected' | 'preference_model',
    }));
    await cacheArticles('test-user', articles, { recoveryArticles: 200 });
    vi.clearAllMocks();

    const queued = await enqueueOfflineMutations(
      'test-user',
      articles.map((item) => ({ articleId: item.id, type: 'restore' })),
    );

    expect(queued).toHaveLength(200);
    const outboxWrites = idbMocks.replaceRecords.mock.calls.filter(
      ([store]) => store === 'outbox',
    );
    const articleWrites = idbMocks.putRecords.mock.calls.filter(
      ([store]) => store === 'articles',
    );
    expect(outboxWrites).toHaveLength(1);
    expect(outboxWrites[0][1]).toHaveLength(200);
    expect(articleWrites).toHaveLength(1);
    expect(articleWrites[0][1]).toHaveLength(200);

    const pending = await getOfflineMutations('test-user');
    expect(pending).toHaveLength(200);
    const cached = await getCachedArticles('test-user');
    expect(
      cached.every(
        (item) => !item.hidden && !item.rejected && !item.thumbs_down,
      ),
    ).toBe(true);
  });
});
