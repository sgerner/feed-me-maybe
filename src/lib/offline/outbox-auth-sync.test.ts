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
      for (const record of updated as Array<{ id: string }>) {
        if (store.has(record.id)) {
          store.set(record.id, record);
        }
      }
    },
  };
});

vi.mock('./db', () => memory);

import {
  enqueueOfflineMutation,
  getOfflineMutations,
  getOfflineSyncStatus,
  replayOfflineMutations,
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
});
