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
    async replaceRecords(name: string, records: unknown[], removed: string[]) {
      const store = stores.get(name)!;
      for (const key of removed) store.delete(key);
      for (const record of records) store.set(keyFor(name, record), record);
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
});

vi.mock('./db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./db')>();
  return {
    ...actual,
    ...memory,
  };
});

import {
  OFFLINE_OUTBOX_CHANGE_EVENT,
  buildInteractionRequest,
  calculateRetryDelay,
  coalesceMutations,
  enqueueOfflineMutation,
  getOfflineMutations,
  replayMutationBatch,
  replayOfflineMutations,
  requeueBlockedMutations,
  retryBlockedOfflineMutations,
  type OfflineOutboxChangeDetail,
} from './outbox';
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

  it('advances queuedAt on conflict retries while preserving queuedAt on HTTP 401 blocked records', () => {
    const unauthorized = mutation(1, 'article-1', 'save', {
      state: 'blocked',
      blockedStatus: 401,
      queuedAt: 1_000,
      idempotencyKey: 'auth-key-1',
    });
    const conflict = mutation(2, 'article-2', 'hide', {
      state: 'conflict',
      blockedStatus: 409,
      queuedAt: 1_200,
      idempotencyKey: 'conflict-key-2',
    });

    const requeued = requeueBlockedMutations([unauthorized, conflict], 2_500);

    expect(requeued[0]).toMatchObject({
      id: unauthorized.id,
      state: 'pending',
      queuedAt: 1_000,
      idempotencyKey: 'auth-key-1',
      nextAttemptAt: 2_500,
    });
    expect(requeued[1]).toMatchObject({
      id: conflict.id,
      state: 'pending',
      queuedAt: 2_500,
      nextAttemptAt: 2_500,
    });
    expect(requeued[1].idempotencyKey).not.toBe('conflict-key-2');

    // Monotonic guard under clock skew
    const skewed = requeueBlockedMutations([conflict], 1_100);
    expect(skewed[0].queuedAt).toBe(1_201);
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

    const fetchImpl: typeof fetch = async (_input, init) => {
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
      fetchImpl: async (_input, init) => {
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

  it('emits outbox change events immediately on enqueue, replay, and retry', async () => {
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
      fetchImpl: async () => Response.json({ ok: true }, { status: 200 }),
      now: 400,
    });
    expect(events.at(-1)).toEqual({
      scope: 'test-user',
      pendingCount: 0,
      blocked: false,
      needsSignIn: false,
    });
  });
});
