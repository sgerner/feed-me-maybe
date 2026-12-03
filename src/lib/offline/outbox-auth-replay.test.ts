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
  isOfflineQueueDrained,
  replayOfflineMutations,
  retryUnauthorizedMutations,
} from './outbox';
import {
  applyMutationToCachedArticle,
  cacheOfflineSnapshot,
  getCachedArticles,
  getCachedSavedArticles,
} from './store';
import { installOfflineSync } from './sync';
import type { OfflineReplayResult } from './types';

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

  it('preserves saved items and pending local state across pre-replay snapshot refresh and FIFO reconnect sync', async () => {
    await cacheOfflineSnapshot('admin', {
      serverStateAt: 1_000,
      savedArticles: [
        {
          id: 'saved-keep',
          url: 'https://example.com/saved-keep',
          title: 'Saved Keep',
          content: '<p>Saved keep full body</p>',
          saved: true,
          read: false,
          thumbs_up: false,
        },
        {
          id: 'saved-drop',
          url: 'https://example.com/saved-drop',
          title: 'Saved Drop',
          content: '<p>Saved drop body</p>',
          saved: true,
          read: false,
        },
      ],
      articles: [
        {
          id: 'offline-saved-new',
          url: 'https://example.com/offline-saved-new',
          title: 'Offline Saved New',
          content: '<p>Offline saved full body</p>',
          saved: false,
          read: false,
        },
        {
          id: 'offline-read-pending',
          url: 'https://example.com/offline-read-pending',
          title: 'Offline Read Pending',
          saved: false,
          read: false,
        },
      ],
    });

    // Go offline and queue local mutations
    const onlineState = { value: false };
    vi.stubGlobal('navigator', {
      get onLine() {
        return onlineState.value;
      },
    });

    await enqueueOfflineMutation('admin', {
      articleId: 'offline-saved-new',
      type: 'save',
      queuedAt: 1_100,
    });
    await enqueueOfflineMutation('admin', {
      articleId: 'saved-drop',
      type: 'unsave',
      queuedAt: 1_101,
    });
    await enqueueOfflineMutation('admin', {
      articleId: 'offline-read-pending',
      type: 'read',
      queuedAt: 1_102,
    });
    await enqueueOfflineMutation('admin', {
      articleId: 'saved-keep',
      type: 'thumbs_up',
      queuedAt: 1_103,
    });

    const listeners = new Map<string, Set<EventListener>>();
    vi.stubGlobal('window', {
      addEventListener: (type: string, listener: EventListener) => {
        const set = listeners.get(type) ?? new Set();
        set.add(listener);
        listeners.set(type, set);
      },
      removeEventListener: (type: string, listener: EventListener) => {
        listeners.get(type)?.delete(listener);
      },
      dispatchEvent: (event: Event) => {
        for (const listener of listeners.get(event.type) ?? []) {
          listener(event);
        }
        return true;
      },
    });
    vi.stubGlobal('document', {
      visibilityState: 'visible',
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });

    const serverSaved = new Set(['saved-keep', 'saved-drop']);
    const serverRead = new Set<string>();
    const serverLiked = new Set<string>();
    let serverStateAt = 1_000;
    const callOrder: string[] = [];
    let midRefreshSavedIds: string[] = [];
    let midRefreshPendingRead: boolean | null | undefined = null;

    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.startsWith('/api/offline/articles')) {
          callOrder.push('snapshot');
          return Response.json({
            serverStateAt,
            articles: [
              ...Array.from({ length: 150 }, (_, index) => ({
                id: `server-unread-${index + 1}`,
                url: `https://example.com/u-${index + 1}`,
                title: `Unread ${index + 1}`,
                saved: false,
                read: false,
              })),
            ],
            savedArticles: [...serverSaved].map((id) => ({
              id,
              url: `https://example.com/${id}`,
              title: id,
              content: null,
              saved: true,
              read: serverRead.has(id),
              thumbs_up: serverLiked.has(id),
            })),
          });
        }

        const body = JSON.parse(String(init?.body)) as {
          articleId: string;
          type: string;
        };
        if (
          callOrder.filter((entry) => entry.startsWith('mut:')).length === 0
        ) {
          // Verify pre-replay snapshot refresh preserved saved items & pending local state!
          midRefreshSavedIds = (await getCachedSavedArticles('admin'))
            .map((item) => item.id)
            .sort();
          midRefreshPendingRead = (await getCachedArticles('admin')).find(
            (item) => item.id === 'offline-read-pending',
          )?.read;
        }
        callOrder.push(`mut:${body.articleId}:${body.type}`);
        serverStateAt += 100;
        if (body.type === 'save') serverSaved.add(body.articleId);
        if (body.type === 'unsave') serverSaved.delete(body.articleId);
        if (body.type === 'read') serverRead.add(body.articleId);
        if (body.type === 'thumbs_up') serverLiked.add(body.articleId);
        return Response.json({ success: true });
      },
    );
    vi.stubGlobal('fetch', fetchMock);

    const onReplay = vi.fn();
    const stop = installOfflineSync('admin', { onReplay });

    // Reconnect!
    onlineState.value = true;
    window.dispatchEvent(new CustomEvent('online'));

    await vi.waitFor(() =>
      expect(onReplay).toHaveBeenCalledWith(
        expect.objectContaining({ synced: 4, remaining: 0 }),
      ),
    );
    // Wait for post-drain snapshot refresh to settle
    await vi.waitFor(() =>
      expect(callOrder.filter((item) => item === 'snapshot')).toHaveLength(2),
    );

    expect(callOrder).toEqual([
      'snapshot',
      'mut:offline-saved-new:save',
      'mut:saved-drop:unsave',
      'mut:offline-read-pending:read',
      'mut:saved-keep:thumbs_up',
      'snapshot',
    ]);
    expect(midRefreshSavedIds).toEqual(['offline-saved-new', 'saved-keep']);
    expect(midRefreshPendingRead).toBe(true);

    const finalSaved = await getCachedSavedArticles('admin');
    expect(finalSaved.map((item) => item.id).sort()).toEqual([
      'offline-saved-new',
      'saved-keep',
    ]);
    expect(finalSaved.find((item) => item.id === 'saved-keep')).toMatchObject({
      content: '<p>Saved keep full body</p>',
      thumbs_up: true,
      local_only: false,
    });
    expect(
      finalSaved.find((item) => item.id === 'offline-saved-new'),
    ).toMatchObject({
      content: '<p>Offline saved full body</p>',
      local_only: false,
    });
    stop();
  });

  it('recovers pre-backup and post-backup bookmarks on reconnect after a SQLite backup restore', async () => {
    await cacheOfflineSnapshot('admin', {
      serverStateAt: 5_000,
      savedArticles: [
        {
          id: 'pre-backup-bm',
          url: 'https://example.com/pre-backup-bm',
          title: 'Pre Backup Bookmark',
          content: '<p>Pre-backup full HTML</p>',
          saved: true,
        },
        {
          id: 'post-backup-bm',
          url: 'https://example.com/post-backup-bm',
          title: 'Post Backup Bookmark',
          content: '<p>Post-backup full HTML</p>',
          saved: true,
        },
      ],
      articles: [
        {
          id: 'pre-backup-unread',
          url: 'https://example.com/pre-backup-unread',
          title: 'Pre Backup Unread',
          saved: false,
          read: false,
        },
      ],
    });

    const onlineState = { value: false };
    vi.stubGlobal('navigator', {
      get onLine() {
        return onlineState.value;
      },
    });

    // User marks an article read while offline before reconnecting to a restored DB
    await enqueueOfflineMutation('admin', {
      articleId: 'pre-backup-unread',
      type: 'read',
      queuedAt: 5_100,
    });

    const listeners = new Map<string, Set<EventListener>>();
    vi.stubGlobal('window', {
      addEventListener: (type: string, listener: EventListener) => {
        const set = listeners.get(type) ?? new Set();
        set.add(listener);
        listeners.set(type, set);
      },
      removeEventListener: (type: string, listener: EventListener) => {
        listeners.get(type)?.delete(listener);
      },
      dispatchEvent: (event: Event) => {
        for (const listener of listeners.get(event.type) ?? []) {
          listener(event);
        }
        return true;
      },
    });
    vi.stubGlobal('document', {
      visibilityState: 'visible',
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });

    // Server was restored to T=2_000 where pre-backup-bm had saved=0 and post-backup-bm did not exist yet!
    const serverKnownArticles = new Set(['pre-backup-bm', 'pre-backup-unread']);
    const serverSaved = new Set<string>();
    let serverStateAt = 2_000;

    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.startsWith('/api/offline/articles')) {
          return Response.json({
            serverStateAt,
            articles: [
              {
                id: 'pre-backup-bm',
                url: 'https://example.com/pre-backup-bm',
                title: 'Pre Backup Bookmark',
                saved: false,
                read: false,
              },
              {
                id: 'pre-backup-unread',
                url: 'https://example.com/pre-backup-unread',
                title: 'Pre Backup Unread',
                saved: false,
                read: false,
              },
            ],
            savedArticles: [...serverSaved].map((id) => ({
              id,
              url: `https://example.com/${id}`,
              title: id,
              saved: true,
            })),
          });
        }

        const body = JSON.parse(String(init?.body)) as {
          articleId: string;
          type: string;
        };
        if (!serverKnownArticles.has(body.articleId)) {
          return new Response(JSON.stringify({ error: 'Article not found' }), {
            status: 404,
          });
        }
        serverStateAt = 6_000;
        if (body.type === 'save') serverSaved.add(body.articleId);
        return Response.json({ success: true });
      },
    );
    vi.stubGlobal('fetch', fetchMock);

    const replayResults: OfflineReplayResult[] = [];
    const stop = installOfflineSync('admin', {
      onReplay: (res) => replayResults.push(res),
    });

    onlineState.value = true;
    window.dispatchEvent(new CustomEvent('online'));

    await vi.waitFor(() => expect(serverSaved.has('pre-backup-bm')).toBe(true));
    await vi.waitFor(() =>
      expect(
        replayResults.some(
          (res) => res.synced >= 2 && isOfflineQueueDrained(res),
        ),
      ).toBe(true),
    );

    // Both bookmarks + HTML bodies remain intact locally; post-backup-bm is retained as local_only
    const savedAfterRestore = await getCachedSavedArticles('admin');
    expect(savedAfterRestore.map((item) => item.id).sort()).toEqual([
      'post-backup-bm',
      'pre-backup-bm',
    ]);
    expect(
      savedAfterRestore.find((item) => item.id === 'post-backup-bm'),
    ).toMatchObject({
      content: '<p>Post-backup full HTML</p>',
      local_only: true,
    });

    // Feed polling later re-ingests post-backup-bm with the same deterministic SHA-256 ID
    serverKnownArticles.add('post-backup-bm');
    window.dispatchEvent(
      new CustomEvent('feed-me-maybe:new-articles', {
        detail: { ids: ['post-backup-bm'] },
      }),
    );

    await vi.waitFor(() =>
      expect(serverSaved.has('post-backup-bm')).toBe(true),
    );
    await vi.waitFor(async () =>
      expect(await getOfflineMutations('admin')).toEqual([]),
    );
    stop();
  });

  it('reconciles replay-before-refresh rollback when queued offline bookmarks advance the restored server watermark before snapshot refresh', async () => {
    // 1. Seed a stale post-backup client snapshot (snapshotAt = 5_000, serverStateAt = 4_800)
    await cacheOfflineSnapshot('admin', {
      snapshotAt: 5_000,
      serverStateAt: 4_800,
      savedArticles: [
        {
          id: 'bm-pre-kept',
          url: 'https://example.com/bm-pre-kept',
          title: 'Pre-Backup Kept',
          content: '<p>Pre-backup kept HTML</p>',
          saved: true,
          saved_at: 1_200,
        },
        {
          id: 'bm-post-online',
          url: 'https://example.com/bm-post-online',
          title: 'Post-Backup Online',
          content: '<p>Post-backup online HTML</p>',
          saved: true,
          saved_at: 4_500,
        },
        {
          id: 'bm-post-ingested',
          url: 'https://example.com/bm-post-ingested',
          title: 'Post-Backup Ingested',
          content: '<p>Post-backup ingested HTML</p>',
          saved: true,
          saved_at: 4_800,
        },
      ],
      articles: [
        {
          id: 'art-pre-queued',
          url: 'https://example.com/art-pre-queued',
          title: 'Pre-Backup Queued',
          content: '<p>Pre-backup queued HTML</p>',
          saved: false,
          read: false,
        },
        {
          id: 'art-post-queued',
          url: 'https://example.com/art-post-queued',
          title: 'Post-Backup Queued',
          content: '<p>Post-backup queued HTML</p>',
          saved: false,
          read: false,
        },
      ],
    });

    // Also plant a pre-backup stale cached bookmark (saved at t=500, unsaved before t=1_500 backup)
    memory.stores.get('articles')!.set('admin\u0000bm-pre-unsaved', {
      cacheVersion: 'v2',
      scope: 'admin',
      key: 'admin\u0000bm-pre-unsaved',
      id: 'bm-pre-unsaved',
      url: 'https://example.com/bm-pre-unsaved',
      title: 'Pre-Backup Already Unsaved',
      content: '<p>Pre-backup unsaved HTML</p>',
      saved: true,
      saved_at: 500,
      syncedServerStateAt: 800,
      local_only: false,
      cachedAt: 800,
      updatedAt: 800,
    });

    const onlineState = { value: false };
    vi.stubGlobal('navigator', {
      get onLine() {
        return onlineState.value;
      },
    });
    const listeners = new Map<string, Set<EventListener>>();
    vi.stubGlobal('window', {
      addEventListener: (type: string, listener: EventListener) => {
        const set = listeners.get(type) ?? new Set();
        set.add(listener);
        listeners.set(type, set);
      },
      removeEventListener: (type: string, listener: EventListener) => {
        listeners.get(type)?.delete(listener);
      },
      dispatchEvent: (event: Event) => {
        for (const listener of listeners.get(event.type) ?? []) {
          listener(event);
        }
        return true;
      },
    });
    vi.stubGlobal('document', {
      visibilityState: 'visible',
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });

    // Install sync while offline so initial replay(true) is a no-op
    const stop = installOfflineSync('admin');

    // Queue offline bookmark mutations while offline
    for (const input of [
      { articleId: 'art-pre-queued', type: 'save' as const, queuedAt: 5_100 },
      { articleId: 'art-post-queued', type: 'save' as const, queuedAt: 5_200 },
      { articleId: 'bm-pre-kept', type: 'unsave' as const, queuedAt: 5_300 },
    ]) {
      await enqueueOfflineMutation('admin', input);
      await applyMutationToCachedArticle('admin', input.articleId, input.type);
    }

    // Server was restored to backup at t = 1_500
    const serverKnownArticles = new Set([
      'bm-pre-kept',
      'bm-pre-unsaved',
      'bm-post-online',
      'art-pre-queued',
    ]);
    const serverSaved = new Set<string>(['bm-pre-kept']);
    let serverStateAt = 1_500;
    let writeClock = 6_000;
    const callOrder: string[] = [];

    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.startsWith('/api/offline/articles')) {
          callOrder.push(`snapshot:${serverStateAt}`);
          return Response.json({
            snapshotAt: writeClock,
            serverStateAt,
            articles: [...serverKnownArticles]
              .filter((id) => !serverSaved.has(id))
              .map((id) => ({
                id,
                url: `https://example.com/${id}`,
                title: id,
                saved: false,
                read: false,
              })),
            savedArticles: [...serverSaved].map((id) => ({
              id,
              url: `https://example.com/${id}`,
              title: id,
              saved: true,
              saved_at: id === 'bm-pre-kept' ? 1_200 : writeClock,
            })),
          });
        }

        const body = JSON.parse(String(init?.body)) as {
          articleId: string;
          type: string;
        };
        callOrder.push(`mut:${body.articleId}:${body.type}`);
        if (!serverKnownArticles.has(body.articleId)) {
          return Response.json(
            { error: 'Article not found', serverStateAt },
            { status: 404 },
          );
        }
        const previousServerStateAt = serverStateAt;
        writeClock += 10;
        serverStateAt = writeClock;
        if (body.type === 'save') serverSaved.add(body.articleId);
        if (body.type === 'unsave') serverSaved.delete(body.articleId);
        return Response.json({
          success: true,
          previousServerStateAt,
          serverStateAt,
        });
      },
    );
    vi.stubGlobal('fetch', fetchMock);

    // Flip online and trigger replay-outbox BEFORE any 'online' forceSnapshot event!
    onlineState.value = true;
    window.dispatchEvent(new CustomEvent('feed-me-maybe:replay-outbox'));

    // Both art-pre-queued (queued offline) AND bm-post-online (stale client snapshot!) must sync to serverSaved
    await vi.waitFor(() => {
      expect([...serverSaved].sort()).toEqual([
        'art-pre-queued',
        'bm-post-online',
      ]);
    });

    // Verify replay ran BEFORE the first snapshot refresh and still detected the rollback via previousServerStateAt (1_500 < 4_800)
    expect(callOrder[0]).toBe('mut:art-pre-queued:save');
    expect(callOrder.some((entry) => entry.startsWith('snapshot:'))).toBe(true);

    // Pre-backup unsaved item and offline-unsaved item were NOT resurrected
    expect(serverSaved.has('bm-pre-unsaved')).toBe(false);
    expect(serverSaved.has('bm-pre-kept')).toBe(false);

    // Both missing post-backup bookmarks remain protected in IndexedDB as local_only with 404-deferred saves
    const savedBeforeReingest = await getCachedSavedArticles('admin');
    expect(savedBeforeReingest.map((item) => item.id).sort()).toEqual([
      'art-post-queued',
      'art-pre-queued',
      'bm-post-ingested',
      'bm-post-online',
    ]);
    expect(
      savedBeforeReingest.find((item) => item.id === 'art-post-queued'),
    ).toMatchObject({
      local_only: true,
      content: '<p>Post-backup queued HTML</p>',
    });
    expect(
      savedBeforeReingest.find((item) => item.id === 'bm-post-ingested'),
    ).toMatchObject({
      local_only: true,
      content: '<p>Post-backup ingested HTML</p>',
    });

    // Feed polling later re-ingests both missing post-backup articles
    serverKnownArticles.add('art-post-queued');
    serverKnownArticles.add('bm-post-ingested');
    window.dispatchEvent(
      new CustomEvent('feed-me-maybe:new-articles', {
        detail: { ids: ['art-post-queued', 'bm-post-ingested'] },
      }),
    );

    await vi.waitFor(() => {
      expect([...serverSaved].sort()).toEqual([
        'art-post-queued',
        'art-pre-queued',
        'bm-post-ingested',
        'bm-post-online',
      ]);
    });
    await vi.waitFor(async () =>
      expect(await getOfflineMutations('admin')).toEqual([]),
    );
    stop();
  });
});
