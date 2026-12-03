import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const dbMemory = vi.hoisted(() => {
  const outbox = new Map<string, OfflineMutation>();
  const meta = new Map<string, string | number>();
  return {
    outbox,
    meta,
    reset() {
      outbox.clear();
      meta.clear();
    },
  };
});

vi.mock('./db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./db')>();
  return {
    ...actual,
    async getAllRecords(name: string) {
      if (name === 'outbox') return [...dbMemory.outbox.values()];
      return [];
    },
    async putRecords(name: string, values: OfflineMutation[]) {
      if (name !== 'outbox') return;
      for (const item of values) {
        dbMemory.outbox.set(item.id, item);
      }
    },
    async getMetaValue(key: string) {
      return dbMemory.meta.get(key);
    },
    async putMetaValue(key: string, value: string | number) {
      dbMemory.meta.set(key, value);
    },
    async replaceRecords(
      name: string,
      records: OfflineMutation[],
      removedIds: string[] = [],
    ) {
      if (name !== 'outbox') return;
      for (const id of removedIds) dbMemory.outbox.delete(id);
      for (const item of records) dbMemory.outbox.set(item.id, item);
    },
    async settleOutboxReplay(updated: OfflineMutation[], removedIds: string[]) {
      for (const id of removedIds) dbMemory.outbox.delete(id);
      for (const item of updated) {
        if (dbMemory.outbox.has(item.id)) dbMemory.outbox.set(item.id, item);
      }
    },
  };
});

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
    dbMemory.reset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('attaches a 15s AbortSignal.timeout when replaying scoped outbox mutations', async () => {
    const queued = mutation(1, 'article-1', 'save');
    dbMemory.outbox.set(queued.id, queued);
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
    expect(result[2].idempotencyKey).toMatch(
      /^offline-idempotency-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    const retryRequest = buildInteractionRequest(result[2]);
    expect(retryRequest.headers).toMatchObject({
      'X-Offline-Queued-At': '500',
    });
    expect(JSON.parse(String(retryRequest.body))).toMatchObject({
      articleId: 'article-3',
      type: 'hide',
      queuedAt: 500,
    });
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
      queuedAt: 600,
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

  it('retains save mutations on HTTP 404 with exponential backoff without blocking subsequent mutations', async () => {
    const result = await replayMutationBatch(
      [
        mutation(1, 'post-backup-article', 'save'),
        mutation(2, 'pre-backup-article', 'save'),
      ],
      async (item) =>
        item.articleId === 'post-backup-article'
          ? { ok: false, status: 404, error: 'Article not found' }
          : { ok: true, status: 200 },
      { now: 1_000 },
    );

    expect(result.stopped).toBe(false);
    expect(result.blocked).toBe(0);
    expect(result.conflicts).toBe(0);
    expect(result.synced).toBe(1);
    expect(result.retainedSaves).toBe(1);
    expect(result.removedIds).toEqual(['mutation-2-pre-backup-article-save']);
    expect(result.updated).toEqual([
      expect.objectContaining({
        id: 'mutation-1-post-backup-article-save',
        articleId: 'post-backup-article',
        type: 'save',
        state: 'pending',
        attempts: 1,
        blockedStatus: 404,
        nextAttemptAt: 2_000,
        lastError: undefined,
      }),
    ]);

    // Immediate explicit replay after feed polling regenerates the article ID succeeds without waiting for backoff timer
    const resynced = await replayMutationBatch(
      result.updated,
      async () => ({ ok: true, status: 200 }),
      { now: 1_050 },
    );
    expect(resynced.synced).toBe(1);
    expect(resynced.updated).toEqual([]);
  });

  it('halts strict FIFO replay at backed-off transient failures while keeping 404-deferred saves non-blocking and drained', async () => {
    const sent: string[] = [];
    const halted = await replayMutationBatch(
      [
        mutation(1, 'first', 'read'),
        mutation(2, 'backed-off', 'hide', {
          attempts: 1,
          nextAttemptAt: 5_000,
        }),
        mutation(3, 'after-backoff', 'save'),
      ],
      async (item) => {
        sent.push(item.articleId);
        return { ok: true, status: 200 };
      },
      { now: 1_000 },
    );

    expect(sent).toEqual(['first']);
    expect(halted.stopped).toBe(true);
    expect(halted.synced).toBe(1);
    expect(halted.updated.map((item) => item.articleId)).toEqual([
      'backed-off',
      'after-backoff',
    ]);

    // resetPendingMutations wakes backed-off pending mutations immediately on reconnect
    const woken = resetPendingMutations(halted.updated, 1_500);
    expect(woken.every((item) => item.nextAttemptAt <= 1_500)).toBe(true);

    // Cross-group coalescing: boost supersedes hide/thumbs_down; thumbs_down supersedes thumbs_up
    const coalesced = coalesceMutations([
      mutation(1, 'art-1', 'hide'),
      mutation(2, 'art-1', 'boost'),
      mutation(3, 'art-2', 'thumbs_up'),
      mutation(4, 'art-2', 'thumbs_down'),
    ]);
    expect(coalesced.map((item) => `${item.articleId}:${item.type}`)).toEqual([
      'art-1:boost',
      'art-2:thumbs_down',
    ]);

    // Scoped replay with a 404 save + normal mutation marks queue drained once normal items complete
    const postSave = mutation(10, 'post-restore-bm', 'save');
    const normalRead = mutation(11, 'normal-bm', 'read');
    dbMemory.outbox.set(postSave.id, postSave);
    dbMemory.outbox.set(normalRead.id, normalRead);

    const replayResult = await replayOfflineMutations('test-user', {
      now: 2_000,
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as { articleId: string };
        return body.articleId === 'post-restore-bm'
          ? new Response('Not found', { status: 404 })
          : Response.json({ success: true });
      },
    });
    expect(replayResult.synced).toBe(1);
    expect(replayResult.remaining).toBe(1);
    expect(isOfflineQueueDrained(replayResult)).toBe(true);
    expect(dbMemory.meta.get('save-404-rollback:test-user')).toBe(1);

    // clearSupersededOfflineMutations removes superseded outbox items
    await clearSupersededOfflineMutations(
      'test-user',
      'post-restore-bm',
      'unsave',
    );
    expect(await getOfflineMutations('test-user')).toEqual([]);
  });
});
