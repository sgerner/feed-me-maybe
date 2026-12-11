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
      const store = stores.get(name)!;
      for (const record of records) store.set(keyFor(name, record), record);
    },
    async replaceRecords(name: string, records: unknown[], removed: string[]) {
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
      const store = stores.get('outbox')!;
      for (const key of removed) store.delete(key);
      for (const record of records) store.set(keyFor('outbox', record), record);
      meta.set(sequenceKey, nextSequence);
    },
    async settleOutboxReplay(updated: unknown[], removedIds: string[]) {
      const store = stores.get('outbox')!;
      for (const id of removedIds) store.delete(id);
      for (const record of updated) store.set(keyFor('outbox', record), record);
    },
  };
});

vi.mock('./db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./db')>();
  return Object.assign(memory, {
    MAX_QUOTA_EVICTION_PASSES: actual.MAX_QUOTA_EVICTION_PASSES,
    isQuotaExceededError: actual.isQuotaExceededError,
    withQuotaRecovery: actual.withQuotaRecovery,
  });
});

import {
  enqueueOfflineMutation,
  getOfflineMutations,
  getOfflineSyncStatus,
  replayOfflineMutations,
  retryBlockedOfflineMutations,
  retryUnauthorizedMutations,
} from './outbox';
import { cacheArticles, getCachedArticles } from './store';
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

  it('defers snapshot refresh until retrying mutations drain and resets backoff on online event', async () => {
    await enqueueOfflineMutation('admin', {
      articleId: 'article-retry-save',
      type: 'save',
      queuedAt: 1_000,
    });

    let interactionAttempts = 0;
    let snapshotCalls = 0;
    const windowListeners = new Map<string, () => void>();
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).startsWith('/api/offline/articles')) {
        snapshotCalls += 1;
        return Response.json({ articles: [], savedArticles: [] });
      }
      interactionAttempts += 1;
      if (interactionAttempts === 1) {
        return new Response('Service Unavailable', { status: 503 });
      }
      return Response.json({ success: true });
    });

    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('window', {
      addEventListener: vi.fn((type: string, cb: () => void) => {
        windowListeners.set(type, cb);
      }),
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
        expect.objectContaining({ state: 'retrying', retried: 1 }),
      ),
    );
    expect(snapshotCalls).toBe(0);

    // Explicit online event resets backoff and replays immediately, then refreshes snapshot once drained
    windowListeners.get('online')?.();

    await vi.waitFor(() =>
      expect(onReplay).toHaveBeenCalledWith(
        expect.objectContaining({ state: 'idle', synced: 1, remaining: 0 }),
      ),
    );
    await vi.waitFor(() => expect(snapshotCalls).toBe(1));
    stop();
  });

  it('keeps needsSignIn false for HTTP 403 blocks and automatically resets and drains on online, focus, and visibilitychange triggers', async () => {
    for (const trigger of ['online', 'focus', 'visibilitychange'] as const) {
      memory.reset();
      await enqueueOfflineMutation('admin', {
        articleId: `article-403-${trigger}`,
        type: 'save',
        queuedAt: 1_000,
      });

      const blockedResult = await replayOfflineMutations('admin', {
        now: 2_000,
        fetchImpl: async () =>
          new Response('CSRF token mismatch', { status: 403 }),
      });
      expect(blockedResult).toMatchObject({
        state: 'blocked',
        blocked: 1,
        remaining: 1,
      });

      const syncStatus = await getOfflineSyncStatus('admin');
      expect(syncStatus).toMatchObject({
        state: 'blocked',
        pendingCount: 0,
        needsSignIn: false,
      });

      let allowDrain = false;
      const windowListeners = new Map<string, () => void>();
      const documentListeners = new Map<string, () => void>();
      const docStub = {
        visibilityState: 'visible' as 'visible' | 'hidden',
        cookie: 'feed-me-maybe-csrf=fresh-csrf',
        addEventListener: vi.fn((type: string, cb: () => void) => {
          documentListeners.set(type, cb);
        }),
        removeEventListener: vi.fn(),
      };
      vi.stubGlobal('window', {
        addEventListener: vi.fn((type: string, cb: () => void) => {
          windowListeners.set(type, cb);
        }),
        removeEventListener: vi.fn(),
      });
      vi.stubGlobal('document', docStub);
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: RequestInfo | URL) => {
          if (String(input).startsWith('/api/offline/articles')) {
            return Response.json({ articles: [], savedArticles: [] });
          }
          if (!allowDrain) {
            return new Response('CSRF token mismatch', { status: 403 });
          }
          return Response.json({ success: true });
        }),
      );

      const onReplay = vi.fn();
      const stop = installOfflineSync('admin', { onReplay });
      await vi.waitFor(() =>
        expect(onReplay).toHaveBeenCalledWith(
          expect.objectContaining({ state: 'blocked', blocked: 1 }),
        ),
      );
      expect((await getOfflineSyncStatus('admin')).needsSignIn).toBe(false);

      allowDrain = true;
      onReplay.mockClear();
      if (trigger === 'visibilitychange') {
        docStub.visibilityState = 'visible';
        documentListeners.get('visibilitychange')?.();
      } else {
        windowListeners.get(trigger)?.();
      }

      await vi.waitFor(() =>
        expect(onReplay).toHaveBeenCalledWith(
          expect.objectContaining({ state: 'idle', synced: 1, remaining: 0 }),
        ),
      );
      expect(await getOfflineMutations('admin')).toEqual([]);
      stop();
    }
  });

  it('mirrors mutation.checkpoint onto cached articles when retryBlockedOfflineMutations requeues a 401-blocked reading_checkpoint', async () => {
    await cacheArticles('admin', [
      {
        id: 'article-cp-retry',
        url: 'https://example.com/cp-retry',
        title: 'Checkpoint Retry Story',
        saved: true,
        reading_progress_ratio: 0.1,
        reading_checkpoint_heading_id: 'intro',
        reading_checkpoint_heading_text: 'Introduction',
        reading_checkpoint_updated_at: 1_000,
      },
    ]);

    await enqueueOfflineMutation('admin', {
      articleId: 'article-cp-retry',
      type: 'reading_checkpoint',
      queuedAt: 2_000,
      blockedStatus: 401,
      checkpoint: {
        ratio: 0.62,
        headingId: 'section-3',
        headingText: 'Section 3',
        updatedAt: 2_000,
      },
    });

    // Simulate the cached article losing the optimistic checkpoint before retry
    const rawKey = memory.scopedKey('admin', 'article-cp-retry');
    const existing = memory.stores.get('articles')!.get(rawKey) as Record<
      string,
      unknown
    >;
    memory.stores.get('articles')!.set(rawKey, {
      ...existing,
      reading_progress_ratio: 0.1,
      reading_checkpoint_heading_id: 'intro',
      reading_checkpoint_heading_text: 'Introduction',
      reading_checkpoint_updated_at: 1_000,
    });

    const postedBodies: Array<Record<string, unknown>> = [];
    const result = await retryBlockedOfflineMutations('admin', {
      now: 3_000,
      fetchImpl: async (input, init) => {
        const url = String(input);
        if (url === '/api/interactions') {
          postedBodies.push(JSON.parse(String(init?.body ?? '{}')));
          return new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        // Fail snapshot refresh so we directly inspect the cached article updated by applyMutationsToCachedArticles
        return new Response(JSON.stringify({ error: 'Offline' }), {
          status: 503,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    });

    expect(result.synced).toBe(1);
    expect(postedBodies).toEqual([
      expect.objectContaining({
        articleId: 'article-cp-retry',
        type: 'reading_checkpoint',
        ratio: 0.62,
        headingId: 'section-3',
        headingText: 'Section 3',
        updatedAt: 2_000,
      }),
    ]);

    const cached = await getCachedArticles('admin');
    expect(cached[0]).toMatchObject({
      id: 'article-cp-retry',
      reading_progress_ratio: 0.62,
      reading_checkpoint_heading_id: 'section-3',
      reading_checkpoint_heading_text: 'Section 3',
      reading_checkpoint_updated_at: 2_000,
    });
  });
});
