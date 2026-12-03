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
  clearSupersededOfflineMutations,
  coalesceMutations,
  dismissBlockedOfflineMutations,
  enqueueOfflineMutation,
  getOfflineMutations,
  getOfflineSyncStatus,
  replayMutationBatch,
  replayOfflineMutations,
  requeueBlockedMutations,
  retryBlockedOfflineMutations,
  type OfflineOutboxChangeDetail,
} from './outbox';
import { mutationDedupeKey } from './state';
import {
  cacheArticles,
  cacheOfflineSnapshot,
  getCachedArticles,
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

  it('marks missing items visibly blocked on HTTP 404 without halting surviving items behind them', async () => {
    const missingItem = mutation(1, 'deleted-article', 'read');
    const survivingItem = mutation(2, 'surviving-article', 'save');
    const result = await replayMutationBatch(
      [missingItem, survivingItem],
      async (item) =>
        item.articleId === 'deleted-article'
          ? { ok: false, status: 404, error: 'Article not found' }
          : { ok: true, status: 200 },
      { now: 10 },
    );

    expect(result.blocked).toBe(1);
    expect(result.synced).toBe(1);
    expect(result.stopped).toBe(false);
    expect(result.removedIds).toEqual([survivingItem.id]);
    expect(result.updated).toEqual([
      expect.objectContaining({
        id: missingItem.id,
        articleId: 'deleted-article',
        state: 'blocked',
        blockedStatus: 404,
        lastError: 'Article not found',
      }),
    ]);
  });

  it('coalesces repeated open mutations while keeping later unread and restore overrides in sequence', () => {
    const coalesced = coalesceMutations([
      mutation(1, 'article-1', 'open', { hideOnOpen: true }),
      mutation(2, 'article-1', 'open', { hideOnOpen: true }),
      mutation(3, 'article-1', 'restore'),
      mutation(4, 'article-2', 'open', { hideOnOpen: false }),
      mutation(5, 'article-2', 'unread'),
    ]);

    expect(coalesced.map((item) => `${item.articleId}:${item.type}`)).toEqual([
      'article-1:open',
      'article-1:restore',
      'article-2:open',
      'article-2:unread',
    ]);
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

  it('clears superseded queued mutations when live triage succeeds without dropping active open intent', async () => {
    const queuedOpen = mutation(1, 'article-1', 'open', { hideOnOpen: true });
    const queuedRead = mutation(2, 'article-1', 'read');
    const queuedHide = mutation(3, 'article-1', 'hide');
    await memory.putRecords('outbox', [queuedOpen, queuedRead, queuedHide]);

    const removedByUnread = await clearSupersededOfflineMutations(
      'test-user',
      'article-1',
      'unread',
    );
    expect(removedByUnread).toEqual([queuedRead.id]);
    expect([...memory.stores.get('outbox')!.keys()]).toEqual([
      queuedOpen.id,
      queuedHide.id,
    ]);

    const removedByBoost = await clearSupersededOfflineMutations(
      'test-user',
      'article-1',
      'boost',
    );
    expect(removedByBoost).toEqual([queuedHide.id]);
    expect([...memory.stores.get('outbox')!.keys()]).toEqual([queuedOpen.id]);
  });

  it('advances queuedAt on conflict retries while preserving queuedAt and idempotencyKey on HTTP 401 and 404 blocked records', () => {
    const unauthorized = mutation(1, 'article-1', 'save', {
      state: 'blocked',
      blockedStatus: 401,
      queuedAt: 1_000,
      idempotencyKey: 'auth-key-1',
    });
    const missing = mutation(2, 'article-missing', 'open', {
      state: 'blocked',
      blockedStatus: 404,
      queuedAt: 1_100,
      idempotencyKey: 'missing-open-key',
      hideOnOpen: true,
    });
    const conflict = mutation(3, 'article-2', 'open', {
      state: 'conflict',
      blockedStatus: 409,
      queuedAt: 1_200,
      idempotencyKey: 'conflict-key-2',
      hideOnOpen: false,
    });

    const requeued = requeueBlockedMutations(
      [unauthorized, missing, conflict],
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
      id: missing.id,
      state: 'pending',
      queuedAt: 1_100,
      idempotencyKey: 'missing-open-key',
      hideOnOpen: true,
      nextAttemptAt: 2_500,
    });
    expect(requeued[2]).toMatchObject({
      id: conflict.id,
      state: 'pending',
      queuedAt: 2_500,
      hideOnOpen: false,
      nextAttemptAt: 2_500,
    });
    expect(requeued[2].idempotencyKey).not.toBe('conflict-key-2');

    // Monotonic guard under clock skew
    const skewed = requeueBlockedMutations([conflict], 1_100);
    expect(skewed[0].queuedAt).toBe(1_201);
    expect(skewed[0].hideOnOpen).toBe(false);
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

  it('surfaces visibly blocked missing items (HTTP 404) with explicit retry and discard while preserving cached save bodies until resolved', async () => {
    await cacheOfflineSnapshot('test-user', {
      articles: [
        {
          id: 'missing-open',
          url: 'https://example.com/missing-open',
          title: 'Missing Open Story',
          read: false,
          saved: false,
          hidden: false,
        },
        {
          id: 'missing-save',
          url: 'https://example.com/missing-save',
          title: 'Missing Saved Story',
          content: '<article><p>Offline full HTML body</p></article>',
          read: false,
          saved: false,
          hidden: false,
        },
        {
          id: 'healthy-item',
          url: 'https://example.com/healthy',
          title: 'Healthy Story',
          read: false,
          saved: false,
          hidden: false,
        },
      ],
      savedArticles: [],
    });

    const openQueued = await enqueueOfflineMutation('test-user', {
      articleId: 'missing-open',
      type: 'open',
      idempotencyKey: 'missing-open:idem-1',
      queuedAt: 1_100,
      hideOnOpen: true,
    });
    await enqueueOfflineMutation('test-user', {
      articleId: 'missing-save',
      type: 'save',
      idempotencyKey: 'missing-save:idem-1',
      queuedAt: 1_200,
    });
    await enqueueOfflineMutation('test-user', {
      articleId: 'healthy-item',
      type: 'read',
      queuedAt: 1_300,
    });

    let serverRestoredMissingOpen = false;
    const seenOpenPayloads: Array<Record<string, unknown>> = [];

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url !== '/api/interactions') {
        return Response.json({
          articles: [
            {
              id: 'healthy-item',
              url: 'https://example.com/healthy',
              title: 'Healthy Story',
              read: true,
              saved: false,
              hidden: false,
            },
            ...(serverRestoredMissingOpen
              ? [
                  {
                    id: 'missing-open',
                    url: 'https://example.com/missing-open',
                    title: 'Missing Open Story',
                    read: true,
                    saved: false,
                    hidden: true,
                  },
                ]
              : []),
          ],
          savedArticles: [],
        });
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<
        string,
        unknown
      >;
      if (body.articleId === 'missing-open') {
        seenOpenPayloads.push({
          ...body,
          idempotencyHeader: new Headers(init?.headers).get(
            'X-Offline-Idempotency-Key',
          ),
        });
        return serverRestoredMissingOpen
          ? Response.json({ ok: true }, { status: 200 })
          : new Response('Article not found', { status: 404 });
      }
      if (body.articleId === 'missing-save') {
        return new Response('Article not found', { status: 404 });
      }
      return Response.json({ ok: true }, { status: 200 });
    };

    const replayResult = await replayOfflineMutations('test-user', {
      fetchImpl,
      now: 2_000,
    });
    expect(replayResult).toMatchObject({
      state: 'blocked',
      synced: 1,
      blocked: 2,
      conflicts: 0,
      remaining: 2,
    });

    const syncStatus = await getOfflineSyncStatus('test-user');
    expect(syncStatus).toMatchObject({
      state: 'blocked',
      needsSignIn: false,
      pendingCount: 0,
      lastError: 'Article not found',
    });

    // Snapshot refresh while 404-blocked retains missing-save's full HTML body
    await cacheOfflineSnapshot('test-user', {
      articles: [
        {
          id: 'healthy-item',
          url: 'https://example.com/healthy',
          title: 'Healthy Story',
          read: true,
          saved: false,
          hidden: false,
        },
      ],
      savedArticles: [],
    });
    expect(await getCachedSavedArticles('test-user')).toMatchObject([
      {
        id: 'missing-save',
        saved: true,
        content: '<article><p>Offline full HTML body</p></article>',
      },
    ]);

    // Flip client hideOnOpen setting before explicit Retry to verify captured open intent stays preserved
    await persistOfflineGlobalSettings('test-user', { hideOnOpen: false });
    serverRestoredMissingOpen = true;

    const retryResult = await retryBlockedOfflineMutations('test-user', {
      fetchImpl,
      now: 3_000,
    });
    expect(retryResult).toMatchObject({
      state: 'blocked',
      synced: 1,
      blocked: 1,
      remaining: 1,
    });
    expect(seenOpenPayloads).toEqual([
      {
        articleId: 'missing-open',
        type: 'open',
        queuedAt: 1_100,
        hideOnOpen: true,
        idempotencyHeader: openQueued.idempotencyKey,
      },
      {
        articleId: 'missing-open',
        type: 'open',
        queuedAt: 1_100,
        hideOnOpen: true,
        idempotencyHeader: openQueued.idempotencyKey,
      },
    ]);

    // Explicit Dismiss discards the remaining permanently-missing 404 save and drops its cached shadow
    const dismissed = await dismissBlockedOfflineMutations('test-user', {
      fetchImpl,
    });
    expect(dismissed).toEqual({
      dismissed: 1,
      remaining: 0,
      refreshed: true,
    });
    expect(await getOfflineSyncStatus('test-user')).toMatchObject({
      state: 'idle',
      needsSignIn: false,
      pendingCount: 0,
    });
    expect(await getCachedSavedArticles('test-user')).toEqual([]);
  });

  it('preserves captured hideOnOpen intent across 503 backoff, 401 auth recovery, and 409 conflict retries', async () => {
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
    ]);

    await enqueueOfflineMutation('test-user', {
      articleId: 'open-retry-true',
      type: 'open',
      queuedAt: 1_000,
      hideOnOpen: true,
    });
    await enqueueOfflineMutation('test-user', {
      articleId: 'open-retry-false',
      type: 'open',
      queuedAt: 1_100,
      hideOnOpen: false,
    });

    // User flips global hideOnOpen setting in another tab/view before retries run
    await persistOfflineGlobalSettings('test-user', { hideOnOpen: false });

    const seenBodies: Array<Record<string, unknown>> = [];
    let phase: '503' | '401' | '409' | '200' = '503';
    const fetchImpl: typeof fetch = async (input, init) => {
      if (String(input) !== '/api/interactions') {
        return Response.json({ articles: [], savedArticles: [] });
      }
      const parsed = JSON.parse(String(init?.body ?? '{}')) as Record<
        string,
        unknown
      >;
      seenBodies.push(parsed);
      if (phase === '503') return new Response('Unavailable', { status: 503 });
      if (phase === '401') return new Response('Unauthorized', { status: 401 });
      if (phase === '409') return new Response('Conflict', { status: 409 });
      return Response.json({ ok: true }, { status: 200 });
    };

    // 1. Transient 503 retry preserves hideOnOpen
    const backoff = await replayOfflineMutations('test-user', {
      fetchImpl,
      now: 1_500,
    });
    expect(backoff.state).toBe('retrying');
    expect(seenBodies.at(-1)).toMatchObject({
      articleId: 'open-retry-true',
      hideOnOpen: true,
    });

    // 2. 401 auth block + re-authenticated replay preserves hideOnOpen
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
      conflicts: 2,
      remaining: 2,
    });

    // 3. Explicit conflict Retry advances queuedAt while preserving both captured hideOnOpen booleans
    await persistOfflineGlobalSettings('test-user', { hideOnOpen: true });
    seenBodies.length = 0;
    phase = '200';
    const resolved = await retryBlockedOfflineMutations('test-user', {
      fetchImpl,
      now: 5_000,
    });
    expect(resolved).toMatchObject({
      state: 'idle',
      synced: 2,
      conflicts: 0,
      remaining: 0,
    });
    expect(seenBodies).toEqual([
      {
        articleId: 'open-retry-true',
        type: 'open',
        queuedAt: 5_000,
        hideOnOpen: true,
      },
      {
        articleId: 'open-retry-false',
        type: 'open',
        queuedAt: 5_000,
        hideOnOpen: false,
      },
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

      expect(replayedQueuedAts).toEqual([4242, 5000]);
      expect(snapshotRefreshes).toBeGreaterThanOrEqual(1);
      expect(await getCachedArticles('sync-scope')).toMatchObject([
        { id: 'story-1', saved: false, hidden: false },
      ]);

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
