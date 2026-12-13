import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { createTestDb, type TestDbHandle } from '#lib/server/db/test-db.ts';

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
      for (const record of updated as Array<{ id: string }>) {
        if (store.has(record.id)) {
          store.set(record.id, record);
        }
      }
    },
  };
});

const navigationMocks = vi.hoisted(() => ({
  goto: vi.fn(async () => undefined),
}));

vi.mock('$app/navigation', () => ({ goto: navigationMocks.goto }));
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
  isOfflineQueueDrained,
  replayMutationBatch,
  replayOfflineMutations,
  requestOfflineBackgroundSync,
} from './outbox';
import { installOfflineSync } from './sync';
import { POST as postInteraction } from '../../routes/api/interactions/+server';

describe('outbox mid-session 401 FIFO pause and auth resume', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-outbox-auth-sync-');
  });

  beforeEach(async () => {
    testDb.reset();
    memory.reset();
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = 1_000;
    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run('feed-1', 'https://example.com/feed.xml', 'Feed 1', now, now);
    for (const id of ['article-1', 'article-2']) {
      db.prepare(
        'INSERT INTO articles (id, feed_id, url, title, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ).run(
        id,
        'feed-1',
        `https://example.com/${id}`,
        `Title ${id}`,
        now,
        now,
        now,
      );
    }
  });

  afterAll(() => {
    testDb.cleanup();
  });

  it('returns nextAttemptAt: null on mid-session 401 and replays blocked mutations before newer pending ones without 409 conflicts', async () => {
    const first = await enqueueOfflineMutation('admin', {
      articleId: 'article-1',
      type: 'save',
      queuedAt: 2_000,
    });
    const second = await enqueueOfflineMutation('admin', {
      articleId: 'article-2',
      type: 'read',
      queuedAt: 2_100,
    });

    let sessionActive = false;
    const sentSequence: string[] = [];

    const serverFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/offline/articles') {
        return sessionActive
          ? Response.json({ articles: [], savedArticles: [] })
          : new Response(JSON.stringify({ error: 'Unauthorized' }), {
              status: 401,
            });
      }
      const parsed = JSON.parse(String(init?.body || '{}')) as {
        articleId: string;
        type: string;
      };
      sentSequence.push(
        `${parsed.articleId}:${parsed.type}:${new Headers(init?.headers).get('X-Offline-Idempotency-Key')}`,
      );
      const request = new Request(`http://localhost${url}`, init);
      return postInteraction({
        request,
        locals: sessionActive ? { sessionId: 'sess-active' } : {},
      } as unknown as Parameters<typeof postInteraction>[0]);
    };

    const blockedResult = await replayOfflineMutations('admin', {
      fetchImpl: serverFetch,
      now: 2_200,
    });

    expect(blockedResult.state).toBe('blocked');
    expect(blockedResult.blocked).toBe(1);
    expect(blockedResult.nextAttemptAt).toBeNull();
    expect(sentSequence).toEqual([`article-1:save:${first.idempotencyKey}`]);

    // Queue a newer pending action on the SAME article while session is still expired.
    const third = await enqueueOfflineMutation('admin', {
      articleId: 'article-1',
      type: 'read',
      queuedAt: 2_500,
    });

    const statusWhileBlocked = await getOfflineSyncStatus('admin');
    expect(statusWhileBlocked.needsSignIn).toBe(true);
    expect(statusWhileBlocked.state).toBe('blocked');
    expect(statusWhileBlocked.nextAttemptAt).toBeNull();

    // Even if a background replay runs before auth resume, newer pending items must wait.
    sessionActive = true;
    const pausedResult = await replayOfflineMutations('admin', {
      fetchImpl: serverFetch,
      now: 2_600,
    });
    expect(pausedResult.state).toBe('blocked');
    expect(pausedResult.synced).toBe(0);
    expect(pausedResult.nextAttemptAt).toBeNull();
    expect(sentSequence).toHaveLength(1);

    // Resuming after sign-in / tab focus replays first (seq 1) -> second (seq 2) -> third (seq 3) with original idempotency keys and zero 409 conflicts.
    const resumedResult = await replayOfflineMutations('admin', {
      fetchImpl: serverFetch,
      now: 2_700,
      resumeUnauthorized: true,
    });

    expect(resumedResult).toMatchObject({
      state: 'idle',
      synced: 3,
      blocked: 0,
      conflicts: 0,
      remaining: 0,
      nextAttemptAt: null,
    });
    expect(sentSequence.slice(1)).toEqual([
      `article-1:save:${first.idempotencyKey}`,
      `article-2:read:${second.idempotencyKey}`,
      `article-1:read:${third.idempotencyKey}`,
    ]);
    expect(await getOfflineMutations('admin')).toEqual([]);
  });

  it('resumes mid-session 401 mutations on visibilitychange after initial mount in installOfflineSync', async () => {
    let sessionActive = true;
    let visibilityState: DocumentVisibilityState = 'visible';
    const docListeners = new Map<string, Set<EventListener>>();
    const winListeners = new Map<string, Set<EventListener>>();

    vi.stubGlobal('navigator', { onLine: true });
    vi.stubGlobal('document', {
      get visibilityState() {
        return visibilityState;
      },
      addEventListener(type: string, listener: EventListener) {
        if (!docListeners.has(type)) docListeners.set(type, new Set());
        docListeners.get(type)!.add(listener);
      },
      removeEventListener(type: string, listener: EventListener) {
        docListeners.get(type)?.delete(listener);
      },
    });
    vi.stubGlobal('window', {
      addEventListener(type: string, listener: EventListener) {
        if (!winListeners.has(type)) winListeners.set(type, new Set());
        winListeners.get(type)!.add(listener);
      },
      removeEventListener(type: string, listener: EventListener) {
        winListeners.get(type)?.delete(listener);
      },
      dispatchEvent: vi.fn(),
    });

    const replayedResults: Array<{ synced: number; conflicts: number }> = [];
    vi.stubGlobal(
      'fetch',
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url === '/api/offline/articles') {
          return sessionActive
            ? Response.json({ articles: [], savedArticles: [] })
            : new Response('Unauthorized', { status: 401 });
        }
        const request = new Request(`http://localhost${url}`, init);
        return postInteraction({
          request,
          locals: sessionActive ? { sessionId: 'sess-active' } : {},
        } as unknown as Parameters<typeof postInteraction>[0]);
      },
    );

    try {
      // Mount while session is initially valid (previously consumed retryExpiredSession!).
      const dispose = installOfflineSync('admin', {
        onReplay: (result) =>
          replayedResults.push({
            synced: result.synced,
            conflicts: result.conflicts,
          }),
      });
      await vi.waitFor(() => expect(replayedResults.length).toBeGreaterThan(0));

      // Session expires mid-session, online triage queues 401 item, then offline queues newer item.
      sessionActive = false;
      await enqueueOfflineMutation('admin', {
        articleId: 'article-1',
        type: 'save',
        queuedAt: 3_000,
        blockedStatus: 401,
      });
      await enqueueOfflineMutation('admin', {
        articleId: 'article-1',
        type: 'read',
        queuedAt: 3_500,
      });

      // Reader signs back in in another tab and restores focus here.
      sessionActive = true;
      visibilityState = 'hidden';
      for (const fn of docListeners.get('visibilitychange') ?? []) {
        fn(new Event('visibilitychange'));
      }
      visibilityState = 'visible';
      for (const fn of docListeners.get('visibilitychange') ?? []) {
        fn(new Event('visibilitychange'));
      }

      await vi.waitFor(async () => {
        expect(await getOfflineMutations('admin')).toEqual([]);
      });
      expect(replayedResults.at(-1)).toEqual({ synced: 2, conflicts: 0 });
      dispose();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('halts mid-batch when auth is lost after syncing an earlier item, cancels worker retry timers, and resumes remaining items in FIFO order', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = 1_000;
    db.prepare(
      'INSERT INTO articles (id, feed_id, url, title, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'article-3',
      'feed-1',
      'https://example.com/article-3',
      'Title article-3',
      now,
      now,
      now,
    );

    const m1 = await enqueueOfflineMutation('admin', {
      articleId: 'article-1',
      type: 'read',
      queuedAt: 4_000,
    });
    const m2 = await enqueueOfflineMutation('admin', {
      articleId: 'article-2',
      type: 'save',
      queuedAt: 4_100,
    });
    const m3 = await enqueueOfflineMutation('admin', {
      articleId: 'article-3',
      type: 'hide',
      queuedAt: 4_200,
    });

    // Session is valid for m1, then expires right before m2!
    let sessionActive = true;
    let interactionCalls = 0;
    const seenKeys: string[] = [];

    const midLossFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      interactionCalls += 1;
      if (interactionCalls === 2) {
        sessionActive = false;
      }
      seenKeys.push(
        `${JSON.parse(String(init?.body || '{}')).articleId}:${new Headers(init?.headers).get('X-Offline-Idempotency-Key')}`,
      );
      const request = new Request(`http://localhost${url}`, init);
      return postInteraction({
        request,
        locals: sessionActive ? { sessionId: 'sess-active' } : {},
      } as unknown as Parameters<typeof postInteraction>[0]);
    };

    const midLossResult = await replayOfflineMutations('admin', {
      fetchImpl: midLossFetch,
      now: 4_500,
    });

    expect(midLossResult).toMatchObject({
      state: 'blocked',
      synced: 1,
      blocked: 1,
      conflicts: 0,
      remaining: 2,
      nextAttemptAt: null,
    });
    expect(isOfflineQueueDrained(midLossResult)).toBe(false);
    // m3 was never sent after m2 hit 401
    expect(seenKeys).toEqual([
      `article-1:${m1.idempotencyKey}`,
      `article-2:${m2.idempotencyKey}`,
    ]);

    const afterMidLoss = await getOfflineMutations('admin');
    expect(afterMidLoss.map((m) => [m.id, m.state, m.attempts])).toEqual([
      [m2.id, 'blocked', 0],
      [m3.id, 'pending', 0],
    ]);

    // Verify worker FEED_ME_MAYBE_OUTBOX_RESULT clears any scheduled window retry timer when auth loss occurs
    const swListeners = new Set<EventListener>();
    vi.useFakeTimers();
    vi.stubGlobal('navigator', {
      onLine: true,
      serviceWorker: {
        ready: new Promise(() => {}),
        addEventListener(type: string, listener: EventListener) {
          if (type === 'message') swListeners.add(listener);
        },
        removeEventListener(type: string, listener: EventListener) {
          if (type === 'message') swListeners.delete(listener);
        },
      },
    });
    vi.stubGlobal('document', {
      visibilityState: 'visible',
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
    vi.stubGlobal('window', {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    });
    const fetchSpy = vi.fn<typeof fetch>(
      async () =>
        new Response(JSON.stringify({ error: 'Unauthorized' }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        }),
    );
    vi.stubGlobal('fetch', fetchSpy);

    try {
      const workerResults: unknown[] = [];
      const dispose = installOfflineSync('admin', {
        onReplay: (res) => workerResults.push(res),
      });
      await vi.advanceTimersByTimeAsync(0);
      fetchSpy.mockClear();
      workerResults.length = 0;

      // Seed a scheduled retry timer via a transient worker result, then cancel it via an auth-blocked worker result
      for (const listener of swListeners) {
        listener(
          new MessageEvent('message', {
            data: {
              type: 'FEED_ME_MAYBE_OUTBOX_RESULT',
              scope: 'admin',
              result: {
                state: 'retrying',
                synced: 0,
                retried: 1,
                blocked: 0,
                conflicts: 0,
                remaining: 2,
                nextAttemptAt: Date.now() + 2_000,
                lastError: 'Temporary failure',
              },
            },
          }),
        );
        listener(
          new MessageEvent('message', {
            data: {
              type: 'FEED_ME_MAYBE_OUTBOX_RESULT',
              scope: 'admin',
              result: midLossResult,
            },
          }),
        );
      }

      await vi.advanceTimersByTimeAsync(10_000);
      // Auth-blocked result cleared the retry timer so no background /api/interactions calls fired
      expect(
        fetchSpy.mock.calls.filter(([url]) => url === '/api/interactions'),
      ).toHaveLength(0);
      expect(workerResults).toHaveLength(2);
      dispose();
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }

    // Re-authenticate and resume: m2 then m3 replay in FIFO order without resending m1
    sessionActive = true;
    const resumed = await replayOfflineMutations('admin', {
      fetchImpl: midLossFetch,
      now: 5_000,
      resumeUnauthorized: true,
    });
    expect(resumed).toMatchObject({
      state: 'idle',
      synced: 2,
      blocked: 0,
      conflicts: 0,
      remaining: 0,
      nextAttemptAt: null,
    });
    expect(isOfflineQueueDrained(resumed)).toBe(true);
    expect(seenKeys.slice(2)).toEqual([
      `article-2:${m2.idempotencyKey}`,
      `article-3:${m3.idempotencyKey}`,
    ]);
  });

  it('enforces head-of-line FIFO halting on backed-off mutations and skips worker postMessage while offline', async () => {
    const firstBackedOff = await enqueueOfflineMutation('admin', {
      articleId: 'article-1',
      type: 'save',
      queuedAt: 10_000,
    });
    const secondReady = await enqueueOfflineMutation('admin', {
      articleId: 'article-2',
      type: 'read',
      queuedAt: 2_000,
    });

    const sent: string[] = [];
    const batch = await replayMutationBatch(
      [
        { ...firstBackedOff, nextAttemptAt: 10_000 },
        { ...secondReady, nextAttemptAt: 2_000 },
      ],
      async (m) => {
        sent.push(m.id);
        return { ok: true, status: 200 };
      },
      { now: 5_000 },
    );

    expect(sent).toEqual([]);
    expect(batch.stopped).toBe(true);

    const postMessage = vi.fn();
    vi.stubGlobal('navigator', {
      onLine: false,
      serviceWorker: {
        ready: Promise.resolve({ active: { postMessage } }),
      },
    });
    try {
      await expect(requestOfflineBackgroundSync('admin')).resolves.toBe(false);
      expect(postMessage).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('queues an auth-resuming follow-up replay when visibilitychange fires during an in-flight non-resuming worker replay', async () => {
    await enqueueOfflineMutation('admin', {
      articleId: 'article-1',
      type: 'save',
      queuedAt: 6_000,
      blockedStatus: 401,
    });
    await enqueueOfflineMutation('admin', {
      articleId: 'article-2',
      type: 'read',
      queuedAt: 6_100,
    });

    const swListeners = new Set<EventListener>();
    const docListeners = new Map<string, Set<EventListener>>();
    let visibilityState: DocumentVisibilityState = 'visible';

    vi.stubGlobal('navigator', {
      onLine: true,
      serviceWorker: {
        ready: new Promise(() => {}),
        addEventListener(type: string, listener: EventListener) {
          if (type === 'message') swListeners.add(listener);
        },
        removeEventListener(type: string, listener: EventListener) {
          if (type === 'message') swListeners.delete(listener);
        },
      },
    });
    vi.stubGlobal('document', {
      get visibilityState() {
        return visibilityState;
      },
      addEventListener(type: string, listener: EventListener) {
        if (!docListeners.has(type)) docListeners.set(type, new Set());
        docListeners.get(type)!.add(listener);
      },
      removeEventListener(type: string, listener: EventListener) {
        docListeners.get(type)?.delete(listener);
      },
    });
    vi.stubGlobal('window', {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    });

    let sessionActive = false;
    const snapshotCalls: number[] = [];

    vi.stubGlobal(
      'fetch',
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url === '/api/offline/articles') {
          snapshotCalls.push(Date.now());
          return Response.json({ articles: [], savedArticles: [] });
        }
        const request = new Request(`http://localhost${url}`, init);
        return postInteraction({
          request,
          locals: sessionActive ? { sessionId: 'sess-active' } : {},
        } as unknown as Parameters<typeof postInteraction>[0]);
      },
    );

    try {
      const results: Array<{
        state: string;
        synced: number;
        remaining: number;
      }> = [];
      const dispose = installOfflineSync('admin', {
        onReplay: (res) =>
          results.push({
            state: res.state,
            synced: res.synced,
            remaining: res.remaining,
          }),
      });

      // Initial mount attempts auth-resume while sessionActive === false -> blocked, 0 snapshot refreshes!
      await vi.waitFor(() => expect(results).toHaveLength(1));
      expect(results[0]).toEqual({ state: 'blocked', synced: 0, remaining: 2 });
      expect(snapshotCalls).toHaveLength(0);

      // Seed a pending item + 401-blocked item and fire visibilitychange while a non-resuming worker replay is in-flight.
      memory.stores.get('outbox')!.clear();
      await enqueueOfflineMutation('admin', {
        articleId: 'article-1',
        type: 'read',
        queuedAt: 7_000,
      });
      await enqueueOfflineMutation('admin', {
        articleId: 'article-2',
        type: 'save',
        queuedAt: 7_100,
        blockedStatus: 401,
      });

      sessionActive = true;
      for (const listener of swListeners) {
        listener(
          new MessageEvent('message', {
            data: { type: 'FEED_ME_MAYBE_REPLAY_OUTBOX', scope: 'admin' },
          }),
        );
      }
      visibilityState = 'visible';
      for (const fn of docListeners.get('visibilitychange') ?? []) {
        fn(new Event('visibilitychange'));
      }

      await vi.waitFor(async () => {
        expect(await getOfflineMutations('admin')).toEqual([]);
      });
      expect(results.at(-1)).toEqual({
        state: 'idle',
        synced: 2,
        remaining: 0,
      });
      expect(snapshotCalls.length).toBeGreaterThanOrEqual(1);
      dispose();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('coordinates #149 FIFO outbox replay, failed IndexedDB outbox reads, and post-logout cleanup failures alongside #249 cache isolation', async () => {
    const { performLogout, isSignedInShellActive } =
      await import('#lib/client/auth.ts');
    const { cacheArticles } = await import('./store');
    const { handle } = await import('../../hooks.server');
    const { POST: apiLogout } = await import('../../routes/api/logout/+server');
    const { createSession, getSessionCookieName } =
      await import('#lib/server/auth/session.ts');

    const session = createSession();
    let activeSessionId: string | undefined = session.id;
    let signedOutSessionId: string | null = null;
    const effectiveShellActive = (pathname: string) =>
      isSignedInShellActive(
        activeSessionId && activeSessionId === signedOutSessionId
          ? undefined
          : activeSessionId,
        pathname,
      );

    await cacheArticles('admin', [
      {
        id: 'article-1',
        url: 'https://example.com/1',
        title: 'Cached Article 1',
        saved: true,
      },
    ]);
    const m1 = await enqueueOfflineMutation('admin', {
      articleId: 'article-1',
      type: 'read',
      queuedAt: 8_000,
    });
    const m2 = await enqueueOfflineMutation('admin', {
      articleId: 'article-2',
      type: 'save',
      queuedAt: 8_100,
    });

    const localMap = new Map<string, string>([
      ['feed-me-maybe:reading-progress', '{"article-1":{"ratio":0.6}}'],
      ['theme', 'mint'],
    ]);
    const sessionMap = new Map<string, string>([
      ['feed-me-maybe:reader-queue', '{"ids":["article-1"]}'],
    ]);
    const makeStorage = (backing: Map<string, string>): Storage =>
      ({
        get length() {
          return backing.size;
        },
        key(index: number) {
          return [...backing.keys()][index] ?? null;
        },
        getItem(key: string) {
          return backing.get(key) ?? null;
        },
        setItem(key: string, value: string) {
          backing.set(key, value);
        },
        removeItem(key: string) {
          backing.delete(key);
        },
        clear() {
          backing.clear();
        },
      }) as Storage;

    const cacheSet = new Set<string>([
      'feed-me-maybe-article-images-v1',
      'feed-me-maybe-precache-v2-http://localhost/',
      'feed-me-maybe-immutable-chunks-v1',
    ]);
    const mockCaches = {
      keys: vi.fn(async () => [...cacheSet]),
      delete: vi.fn(async (name: string) => cacheSet.delete(name)),
    };
    const windowConfirm = vi.fn<(message?: string) => boolean>(() => false);
    const assign = vi.fn();
    let csrfCookie = 'logout-integration-csrf';

    vi.stubGlobal('navigator', { onLine: true });
    vi.stubGlobal('document', {
      get cookie() {
        return csrfCookie ? `feed-me-maybe-csrf=${csrfCookie}` : '';
      },
    });
    vi.stubGlobal('window', {
      confirm: windowConfirm,
      dispatchEvent: vi.fn(),
      location: { assign, pathname: '/saved', search: '', hash: '' },
    });
    vi.stubGlobal('localStorage', makeStorage(localMap));
    vi.stubGlobal('sessionStorage', makeStorage(sessionMap));
    vi.stubGlobal('caches', mockCaches);

    const syncedSequence: string[] = [];
    vi.stubGlobal(
      'fetch',
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const urlStr = typeof input === 'string' ? input : input.toString();
        const url = new URL(urlStr, 'http://localhost');
        const request = new Request(url, init);
        if (url.pathname === '/api/interactions') {
          const clone = request.clone();
          const body = (await clone.json()) as {
            articleId: string;
          };
          syncedSequence.push(
            `${body.articleId}:${request.headers.get('X-Offline-Idempotency-Key')}`,
          );
          return postInteraction({
            request,
            locals: activeSessionId ? { sessionId: activeSessionId } : {},
          } as unknown as Parameters<typeof postInteraction>[0]);
        }
        if (url.pathname === '/api/logout') {
          const jar = new Map<string, string>([
            ...(activeSessionId
              ? ([[getSessionCookieName(), activeSessionId]] as const)
              : []),
            ...(csrfCookie
              ? ([['feed-me-maybe-csrf', csrfCookie]] as const)
              : []),
          ]);
          const cookies = {
            get: (name: string) => jar.get(name),
            set: (name: string, val: string) => {
              jar.set(name, val);
            },
            delete: (name: string) => {
              jar.delete(name);
            },
            serialize: (name: string, val: string) => `${name}=${val}; Path=/`,
          };
          const res = await handle({
            event: {
              cookies,
              locals: {},
              request,
              url,
            } as unknown as Parameters<typeof handle>[0]['event'],
            resolve: async (ev) =>
              apiLogout(ev as unknown as Parameters<typeof apiLogout>[0]),
          });
          if (res.ok) {
            activeSessionId = undefined;
            csrfCookie = '';
          }
          return res;
        }
        return new Response('Not found', { status: 404 });
      },
    );

    try {
      // 1. Failed IndexedDB outbox read warns via window.confirm and aborts when cancelled, keeping queued actions and caches intact
      const readSpy = vi
        .spyOn(memory, 'getAllRecords')
        .mockImplementationOnce(async (storeName: string) => {
          if (storeName === 'outbox') {
            throw new Error('IDB outbox read failure');
          }
          return [...(memory.stores.get(storeName)?.values() ?? [])];
        });

      const abortedOnReadFailure = await performLogout({
        scope: 'admin',
        onServerLoggedOut: () => {
          signedOutSessionId = session.id;
        },
      });
      readSpy.mockRestore();

      expect(abortedOnReadFailure).toBe(false);
      expect(windowConfirm).toHaveBeenCalledOnce();
      expect(windowConfirm.mock.calls[0]?.[0]).toContain(
        'Unsynced offline actions may be lost',
      );
      expect(syncedSequence).toEqual([]);
      expect((await getOfflineMutations('admin')).map((m) => m.id)).toEqual([
        m1.id,
        m2.id,
      ]);
      expect(cacheSet.has('feed-me-maybe-article-images-v1')).toBe(true);
      expect(effectiveShellActive('/saved')).toBe(true);

      // 2. Restore IndexedDB read, replay #149 FIFO queue, then fail IndexedDB clearOfflineStores after 200 /api/logout:
      //    shell deactivates immediately, #249 private image cache & reader Web Storage clear while public shell caches survive, and /login navigation runs.
      const clearSpy = vi
        .spyOn(memory, 'clearOfflineStores')
        .mockRejectedValueOnce(
          new Error('IDB clear failure after server logout'),
        );

      const completedDespiteCleanupFailure = await performLogout({
        scope: 'admin',
        onServerLoggedOut: () => {
          signedOutSessionId = session.id;
        },
      });
      clearSpy.mockRestore();

      expect(completedDespiteCleanupFailure).toBe(true);
      expect(syncedSequence).toEqual([
        `article-1:${m1.idempotencyKey}`,
        `article-2:${m2.idempotencyKey}`,
      ]);
      expect(await getOfflineMutations('admin')).toEqual([]);
      expect(effectiveShellActive('/saved')).toBe(false);
      expect(assign).toHaveBeenCalledWith('/login');
      expect(memory.meta.get('active-scope')).toBe('');
      expect(cacheSet.has('feed-me-maybe-article-images-v1')).toBe(false);
      expect(cacheSet.has('feed-me-maybe-precache-v2-http://localhost/')).toBe(
        true,
      );
      expect(cacheSet.has('feed-me-maybe-immutable-chunks-v1')).toBe(true);
      expect(localMap.has('feed-me-maybe:reading-progress')).toBe(false);
      expect(sessionMap.has('feed-me-maybe:reader-queue')).toBe(false);
      expect(localMap.get('theme')).toBe('mint');

      // Re-activating even the same account after active-scope='' purges any leftover IndexedDB records
      const { activateOfflineUser, getCachedArticles } =
        await import('./store');
      await activateOfflineUser('admin');
      expect(await getCachedArticles('admin')).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('verifies sign-in navigation returnTo continuity and fences stale outbox writes/replays across an alice -> bob user switch', async () => {
    const previousPassword = process.env.APP_PASSWORD;
    process.env.APP_PASSWORD = 'user-switch-e2e-pass';
    try {
      const { buildSignInHref, sanitizeClientReturnTo } =
        await import('#lib/client/auth.ts');
      const { handle } = await import('../../hooks.server');
      const { POST: apiLogin } = await import('../../routes/api/login/+server');
      const { createSession } = await import('#lib/server/auth/session.ts');
      const { activateOfflineUser, cacheArticles, getCachedArticles } =
        await import('./store');
      const { dismissBlockedOfflineMutations, retryBlockedOfflineMutations } =
        await import('./outbox');

      // 1. Alice has an active reading view at /saved?sort=newest when her session expires mid-triage
      await activateOfflineUser('alice');
      await cacheArticles('alice', [
        {
          id: 'article-1',
          url: 'https://example.com/article-1',
          title: 'Article 1',
          saved: false,
          read: false,
        },
      ]);
      const blockedSave = await enqueueOfflineMutation('alice', {
        articleId: 'article-1',
        type: 'save',
        queuedAt: 1_000,
        blockedStatus: 401,
      });
      const pendingRead = await enqueueOfflineMutation('alice', {
        articleId: 'article-1',
        type: 'read',
        queuedAt: 1_100,
      });
      expect(blockedSave.state).toBe('blocked');
      expect(pendingRead.state).toBe('pending');

      const signInHref = buildSignInHref('/saved', '?sort=newest');
      expect(signInHref).toBe('/login?returnTo=%2Fsaved%3Fsort%3Dnewest');

      // Sign-in via POST /api/login?returnTo=... returns sanitized /saved?sort=newest and allows FIFO replay
      const loginUrl = new URL(
        `http://localhost/api/login?${signInHref.split('?')[1]}`,
      );
      const loginCookies = {
        get: () => undefined,
        set: () => undefined,
        delete: () => undefined,
        serialize: (name: string, value: string) => `${name}=${value}`,
      };
      const loginEvent = {
        cookies: loginCookies,
        locals: {},
        request: new Request(loginUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ password: 'user-switch-e2e-pass' }),
        }),
        url: loginUrl,
        getClientAddress: () => '127.0.0.1',
      };
      const loginRes = await handle({
        event: loginEvent as unknown as Parameters<typeof handle>[0]['event'],
        resolve: async () =>
          apiLogin(loginEvent as unknown as Parameters<typeof apiLogin>[0]),
      });
      const loginPayload = (await loginRes.json()) as {
        success: boolean;
        returnTo: string;
      };
      expect(loginPayload).toEqual({
        success: true,
        returnTo: '/saved?sort=newest',
      });
      expect(sanitizeClientReturnTo(loginPayload.returnTo)).toBe(
        '/saved?sort=newest',
      );

      const aliceSession = createSession(Date.now(), 'alice');
      const replayedOrder: string[] = [];
      const aliceReplay = await replayOfflineMutations('alice', {
        resumeUnauthorized: true,
        fetchImpl: async (_input, init) => {
          const parsed = JSON.parse(String(init?.body ?? '{}')) as {
            type: string;
          };
          replayedOrder.push(parsed.type);
          const req = new Request('http://localhost/api/interactions', init);
          return postInteraction({
            request: req,
            locals: { sessionId: aliceSession.id, userId: 'alice' },
          } as unknown as Parameters<typeof postInteraction>[0]);
        },
      });
      expect(aliceReplay.synced).toBe(2);
      expect(replayedOrder).toEqual(['save', 'read']);
      expect(await getOfflineMutations('alice')).toEqual([]);

      // 2. Seed another pending item for alice, then switch active offline user to bob
      await enqueueOfflineMutation('alice', {
        articleId: 'article-2',
        type: 'hide',
        queuedAt: 2_000,
      });
      await activateOfflineUser('bob');
      await cacheArticles('bob', [
        {
          id: 'article-2',
          url: 'https://example.com/article-2',
          title: 'Bob Article 2',
          hidden: false,
          saved: false,
        },
      ]);
      const bobQueued = await enqueueOfflineMutation('bob', {
        articleId: 'article-2',
        type: 'save',
        queuedAt: 2_500,
      });

      // Stale async outbox operations for alice are fenced and never wipe bob or send network traffic
      let staleNetworkCalls = 0;
      await enqueueOfflineMutation('alice', {
        articleId: 'article-2',
        type: 'thumbs_down',
        queuedAt: 2_600,
      });
      const staleReplay = await replayOfflineMutations('alice', {
        fetchImpl: async () => {
          staleNetworkCalls += 1;
          return Response.json({ ok: true });
        },
      });
      const staleRetry = await retryBlockedOfflineMutations('alice', {
        fetchImpl: async () => {
          staleNetworkCalls += 1;
          return Response.json({ ok: true });
        },
      });
      const staleDismiss = await dismissBlockedOfflineMutations('alice', {
        fetchImpl: async () => {
          staleNetworkCalls += 1;
          return Response.json({ articles: [], savedArticles: [] });
        },
      });

      expect(staleNetworkCalls).toBe(0);
      expect(staleReplay).toMatchObject({ state: 'idle', synced: 0 });
      expect(staleRetry).toMatchObject({ state: 'idle', synced: 0 });
      expect(staleDismiss).toEqual({
        dismissed: 0,
        remaining: 0,
        refreshed: false,
      });
      expect(await getOfflineMutations('alice')).toEqual([]);
      expect((await getOfflineMutations('bob')).map((m) => m.id)).toEqual([
        bobQueued.id,
      ]);
      expect(await getCachedArticles('bob')).toMatchObject([
        { id: 'article-2', saved: true, hidden: false },
      ]);
    } finally {
      if (previousPassword === undefined) delete process.env.APP_PASSWORD;
      else process.env.APP_PASSWORD = previousPassword;
    }
  });

  it('resumes 401 and 403 blocked mutations on scoped replay-outbox wake without touching 409 conflicts or non-auth blocked items and ignores other scopes', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = 1_000;
    for (const id of ['article-3', 'article-4']) {
      db.prepare(
        'INSERT INTO articles (id, feed_id, url, title, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ).run(
        id,
        'feed-1',
        `https://example.com/${id}`,
        `Title ${id}`,
        now,
        now,
        now,
      );
    }

    // Create newer server state on article-3 so an older offline mutation hits a real HTTP 409 conflict.
    const newerServerRes = await postInteraction({
      request: new Request('http://localhost/api/interactions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          articleId: 'article-3',
          type: 'save',
          queuedAt: 9_000,
        }),
      }),
      locals: { sessionId: 'sess-other-device' },
    } as unknown as Parameters<typeof postInteraction>[0]);
    expect(newerServerRes.status).toBe(200);

    const conflictSeed = await enqueueOfflineMutation('admin', {
      articleId: 'article-3',
      type: 'unsave',
      queuedAt: 5_000,
    });
    const firstReplay = await replayOfflineMutations('admin', {
      fetchImpl: async (input, init) => {
        const url = typeof input === 'string' ? input : input.toString();
        return postInteraction({
          request: new Request(`http://localhost${url}`, init),
          locals: { sessionId: 'sess-active' },
        } as unknown as Parameters<typeof postInteraction>[0]);
      },
      now: 9_100,
    });
    expect(firstReplay.conflicts).toBe(1);

    const beforeRecoveryConflict = (await getOfflineMutations('admin')).find(
      (m) => m.id === conflictSeed.id,
    );
    expect(beforeRecoveryConflict).toMatchObject({
      id: conflictSeed.id,
      state: 'conflict',
      queuedAt: 5_000,
      idempotencyKey: conflictSeed.idempotencyKey,
    });

    // Queue 401-blocked, 403-blocked, and non-auth 422-blocked mutations alongside the 409 conflict.
    const auth401 = await enqueueOfflineMutation('admin', {
      articleId: 'article-1',
      type: 'save',
      queuedAt: 9_200,
      blockedStatus: 401,
    });
    const auth403 = await enqueueOfflineMutation('admin', {
      articleId: 'article-2',
      type: 'read',
      queuedAt: 9_300,
      blockedStatus: 403,
    });
    const nonAuth422 = await enqueueOfflineMutation('admin', {
      articleId: 'article-4',
      type: 'hide',
      queuedAt: 9_400,
      blockedStatus: 422,
    });

    const winListeners = new Map<string, Set<EventListener>>();
    vi.stubGlobal('navigator', { onLine: true });
    vi.stubGlobal('document', {
      visibilityState: 'visible',
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
    vi.stubGlobal('window', {
      addEventListener(type: string, listener: EventListener) {
        if (!winListeners.has(type)) winListeners.set(type, new Set());
        winListeners.get(type)!.add(listener);
      },
      removeEventListener(type: string, listener: EventListener) {
        winListeners.get(type)?.delete(listener);
      },
      dispatchEvent: vi.fn(),
    });

    let sessionActive = false;
    const sentArticleIds: string[] = [];
    const replayResults: Array<{
      state: string;
      synced: number;
      blocked: number;
      conflicts: number;
      remaining: number;
    }> = [];

    vi.stubGlobal(
      'fetch',
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url === '/api/offline/articles') {
          return sessionActive
            ? Response.json({ articles: [], savedArticles: [] })
            : new Response('Unauthorized', { status: 401 });
        }
        const parsed = JSON.parse(String(init?.body || '{}')) as {
          articleId: string;
        };
        sentArticleIds.push(parsed.articleId);
        return postInteraction({
          request: new Request(`http://localhost${url}`, init),
          locals: sessionActive ? { sessionId: 'sess-active' } : {},
        } as unknown as Parameters<typeof postInteraction>[0]);
      },
    );

    const dispatchReplayOutbox = (event: Event) => {
      for (const listener of winListeners.get('feed-me-maybe:replay-outbox') ??
        []) {
        listener(event);
      }
    };

    try {
      const dispose = installOfflineSync('admin', {
        onReplay: (result) =>
          replayResults.push({
            state: result.state,
            synced: result.synced,
            blocked: result.blocked,
            conflicts: result.conflicts,
            remaining: result.remaining,
          }),
      });

      // Initial mount attempts replay while sessionActive === false -> 401 stays blocked.
      await vi.waitFor(() => expect(replayResults).toHaveLength(1));
      sentArticleIds.length = 0;

      // Session is now restored.
      sessionActive = true;

      // 1. Mismatched scope is ignored completely.
      dispatchReplayOutbox(
        new CustomEvent('feed-me-maybe:replay-outbox', {
          detail: { resumeAuth: true, scope: 'other-user' },
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(replayResults).toHaveLength(1);
      expect(sentArticleIds).toEqual([]);

      // 2. Unscoped default wake (resumeAuth omitted) does NOT resume 401/403 blocked items.
      dispatchReplayOutbox(new CustomEvent('feed-me-maybe:replay-outbox'));
      await vi.waitFor(() => expect(replayResults).toHaveLength(2));
      expect(sentArticleIds).toEqual([]);

      // 3. Matching scope with resumeAuth: true resumes ONLY 401 and 403 items, preserving 409 conflict and 422 blocked item.
      dispatchReplayOutbox(
        new CustomEvent('feed-me-maybe:replay-outbox', {
          detail: { resumeAuth: true, scope: ' admin ' },
        }),
      );
      await vi.waitFor(() => expect(replayResults).toHaveLength(3));
      expect(replayResults[2]).toMatchObject({
        state: 'blocked',
        synced: 2,
        blocked: 0,
        conflicts: 0,
        remaining: 2,
      });
      expect(sentArticleIds).toEqual(['article-1', 'article-2']);

      const remaining = await getOfflineMutations('admin');
      expect(remaining.map((m) => m.id)).toEqual([
        conflictSeed.id,
        nonAuth422.id,
      ]);
      expect(remaining.find((m) => m.id === auth401.id)).toBeUndefined();
      expect(remaining.find((m) => m.id === auth403.id)).toBeUndefined();

      // 409 conflict keeps its exact original queuedAt and idempotencyKey.
      expect(remaining.find((m) => m.id === conflictSeed.id)).toMatchObject({
        id: conflictSeed.id,
        state: 'conflict',
        queuedAt: 5_000,
        idempotencyKey: conflictSeed.idempotencyKey,
      });
      // Non-auth 422 blocked item remains untouched.
      expect(remaining.find((m) => m.id === nonAuth422.id)).toMatchObject({
        id: nonAuth422.id,
        state: 'blocked',
        blockedStatus: 422,
      });

      // Server state for article-3 still reflects the newer cross-device save (saved = 1).
      const article3State = db
        .prepare('SELECT saved FROM articles WHERE id = ?')
        .get('article-3') as { saved: number } | undefined;
      expect(article3State?.saved).toBe(1);

      dispose();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('coalesces concurrent auth-recovery replay-outbox wake with focus and visibilitychange without duplicate snapshot refreshes', async () => {
    await enqueueOfflineMutation('admin', {
      articleId: 'article-1',
      type: 'save',
      queuedAt: 10_000,
      blockedStatus: 401,
    });

    const winListeners = new Map<string, Set<EventListener>>();
    const docListeners = new Map<string, Set<EventListener>>();
    vi.stubGlobal('navigator', { onLine: true });
    vi.stubGlobal('document', {
      visibilityState: 'visible',
      addEventListener(type: string, listener: EventListener) {
        if (!docListeners.has(type)) docListeners.set(type, new Set());
        docListeners.get(type)!.add(listener);
      },
      removeEventListener(type: string, listener: EventListener) {
        docListeners.get(type)?.delete(listener);
      },
    });
    vi.stubGlobal('window', {
      addEventListener(type: string, listener: EventListener) {
        if (!winListeners.has(type)) winListeners.set(type, new Set());
        winListeners.get(type)!.add(listener);
      },
      removeEventListener(type: string, listener: EventListener) {
        winListeners.get(type)?.delete(listener);
      },
      dispatchEvent: vi.fn(),
    });

    let sessionActive = false;
    let snapshotRefreshCalls = 0;
    let interactionCalls = 0;
    const replaySyncedCounts: number[] = [];

    vi.stubGlobal(
      'fetch',
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url === '/api/offline/articles') {
          snapshotRefreshCalls += 1;
          return Response.json({ articles: [], savedArticles: [] });
        }
        interactionCalls += 1;
        return postInteraction({
          request: new Request(`http://localhost${url}`, init),
          locals: sessionActive ? { sessionId: 'sess-active' } : {},
        } as unknown as Parameters<typeof postInteraction>[0]);
      },
    );

    try {
      const dispose = installOfflineSync('admin', {
        onReplay: (result) => replaySyncedCounts.push(result.synced),
      });
      await vi.waitFor(() => expect(replaySyncedCounts).toHaveLength(1));
      expect(snapshotRefreshCalls).toBe(0);
      interactionCalls = 0;

      // Restore session and fire replay-outbox, focus, and visibilitychange concurrently.
      sessionActive = true;
      for (const listener of winListeners.get('feed-me-maybe:replay-outbox') ??
        []) {
        listener(
          new CustomEvent('feed-me-maybe:replay-outbox', {
            detail: { resumeAuth: true, scope: 'admin' },
          }),
        );
      }
      for (const listener of winListeners.get('focus') ?? []) {
        listener(new Event('focus'));
      }
      for (const listener of docListeners.get('visibilitychange') ?? []) {
        listener(new Event('visibilitychange'));
      }

      await vi.waitFor(async () => {
        expect(await getOfflineMutations('admin')).toEqual([]);
      });
      await new Promise((resolve) => setTimeout(resolve, 25));

      expect(interactionCalls).toBe(1);
      expect(snapshotRefreshCalls).toBe(1);
      expect(replaySyncedCounts.reduce((sum, n) => sum + n, 0)).toBe(1);
      dispose();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
