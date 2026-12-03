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
    async settleOutboxReplay(updated: unknown[], removedIds: string[]) {
      const store = stores.get('outbox')!;
      for (const id of removedIds) store.delete(id);
      for (const record of updated) store.set(keyFor('outbox', record), record);
    },
  };
});

vi.mock('./db', () => memory);

import {
  enqueueOfflineMutation,
  getOfflineMutations,
  getOfflineSyncStatus,
  replayOfflineMutations,
  retryUnauthorizedMutations,
} from './outbox';
import { installOfflineSync } from './sync';

describe('offline outbox 401 re-authentication replay', () => {
  beforeEach(() => {
    memory.reset();
    vi.stubGlobal('navigator', { onLine: true });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('marks mutations blocked on 401 and replays them automatically after re-authentication', async () => {
    const queued = await enqueueOfflineMutation('admin', {
      articleId: 'article-auth-1',
      type: 'save',
      queuedAt: 1_000,
    });

    const firstAttempt = await replayOfflineMutations('admin', {
      now: 2_000,
      fetchImpl: async () =>
        new Response(JSON.stringify({ error: 'Unauthorized' }), {
          status: 401,
        }),
    });
    expect(firstAttempt).toMatchObject({
      state: 'blocked',
      blocked: 1,
      synced: 0,
      remaining: 1,
    });

    const blockedStatus = await getOfflineSyncStatus('admin');
    expect(blockedStatus).toMatchObject({
      state: 'blocked',
      needsSignIn: true,
    });

    const requeued = await retryUnauthorizedMutations('admin', 3_000);
    expect(requeued).toHaveLength(1);
    expect(requeued[0]).toMatchObject({
      id: queued.id,
      idempotencyKey: queued.idempotencyKey,
      state: 'pending',
      blockedStatus: undefined,
    });

    const secondAttempt = await replayOfflineMutations('admin', {
      now: 3_000,
      fetchImpl: async () => Response.json({ success: true }),
    });
    expect(secondAttempt).toMatchObject({
      state: 'idle',
      synced: 1,
      blocked: 0,
      remaining: 0,
    });
    expect(await getOfflineMutations('admin')).toEqual([]);
    expect((await getOfflineSyncStatus('admin')).needsSignIn).toBe(false);
  });

  it('requeues and replays 401-blocked mutations when installOfflineSync starts after login', async () => {
    await enqueueOfflineMutation('admin', {
      articleId: 'article-auth-2',
      type: 'read',
      queuedAt: 5_000,
    });
    await replayOfflineMutations('admin', {
      now: 6_000,
      fetchImpl: async () => new Response('Unauthorized', { status: 401 }),
    });

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).startsWith('/api/offline/articles')) {
        return Response.json({ articles: [], savedArticles: [] });
      }
      return Response.json({ success: true });
    });
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('window', {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
    vi.stubGlobal('document', {
      visibilityState: 'visible',
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });

    const onReplay = vi.fn();
    const stop = installOfflineSync('admin', { onReplay });
    await vi.waitFor(() =>
      expect(onReplay).toHaveBeenCalledWith(
        expect.objectContaining({ synced: 1, blocked: 0, remaining: 0 }),
      ),
    );
    stop();
  });

  it('halts behind a 401-blocked mutation without spinning retry timers and replays in strict FIFO order after login', async () => {
    await enqueueOfflineMutation('admin', {
      articleId: 'article-first',
      type: 'save',
      queuedAt: 1_000,
    });
    await replayOfflineMutations('admin', {
      now: 2_000,
      fetchImpl: async () => new Response('Unauthorized', { status: 401 }),
    });

    await enqueueOfflineMutation('admin', {
      articleId: 'article-second',
      type: 'read',
      queuedAt: 2_500,
    });

    const unauthStatus = await getOfflineSyncStatus('admin');
    expect(unauthStatus).toMatchObject({
      state: 'blocked',
      needsSignIn: true,
      pendingCount: 1,
      nextAttemptAt: null,
    });

    const prematureCalls: string[] = [];
    const whileBlocked = await replayOfflineMutations('admin', {
      now: 3_000,
      fetchImpl: async (_input, init) => {
        const body = JSON.parse(String(init?.body || '{}')) as {
          articleId: string;
        };
        prematureCalls.push(body.articleId);
        return Response.json({ success: true });
      },
    });
    expect(prematureCalls).toEqual([]);
    expect(whileBlocked).toMatchObject({
      state: 'blocked',
      synced: 0,
      remaining: 2,
      nextAttemptAt: null,
    });

    const postLoginOrder: string[] = [];
    const resumed = await replayOfflineMutations('admin', {
      now: 4_000,
      retryUnauthorized: true,
      fetchImpl: async (_input, init) => {
        const body = JSON.parse(String(init?.body || '{}')) as {
          articleId: string;
          type: string;
        };
        postLoginOrder.push(`${body.articleId}:${body.type}`);
        return Response.json({ success: true });
      },
    });
    expect(postLoginOrder).toEqual([
      'article-first:save',
      'article-second:read',
    ]);
    expect(resumed).toMatchObject({
      state: 'idle',
      synced: 2,
      remaining: 0,
    });
  });

  it('preserves shared idempotencyKey, queuedAt, and hideOnOpen on 401-blocked open mutations through FIFO re-auth replay', async () => {
    await enqueueOfflineMutation('admin', {
      articleId: 'article-open-auth',
      type: 'open',
      idempotencyKey: 'article-open-auth:shared-key-77',
      queuedAt: 1_500,
      hideOnOpen: true,
    });
    await enqueueOfflineMutation('admin', {
      articleId: 'article-open-auth',
      type: 'save',
      queuedAt: 2_000,
    });

    await replayOfflineMutations('admin', {
      now: 2_500,
      fetchImpl: async () => new Response('Unauthorized', { status: 401 }),
    });

    const seenReplays: Array<{
      idempotencyHeader: string | null;
      body: Record<string, unknown>;
    }> = [];
    const resumed = await replayOfflineMutations('admin', {
      now: 3_500,
      retryUnauthorized: true,
      fetchImpl: async (_input, init) => {
        const headers = new Headers(init?.headers);
        seenReplays.push({
          idempotencyHeader: headers.get('X-Offline-Idempotency-Key'),
          body: JSON.parse(String(init?.body || '{}')) as Record<
            string,
            unknown
          >,
        });
        return Response.json({ success: true });
      },
    });

    expect(resumed).toMatchObject({
      state: 'idle',
      synced: 2,
      remaining: 0,
    });
    expect(seenReplays).toEqual([
      {
        idempotencyHeader: 'article-open-auth:shared-key-77',
        body: {
          articleId: 'article-open-auth',
          type: 'open',
          queuedAt: 1_500,
          hideOnOpen: true,
        },
      },
      expect.objectContaining({
        body: {
          articleId: 'article-open-auth',
          type: 'save',
          queuedAt: 2_000,
        },
      }),
    ]);
  });
});
