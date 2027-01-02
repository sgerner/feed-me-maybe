import { beforeEach, describe, expect, it, vi } from 'vitest';

const memory = vi.hoisted(() => {
  const stores = new Map<string, Map<string, unknown>>();
  const meta = new Map<string, string | number>();
  const keyFor = (store: string, record: unknown) => {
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
    async settleOutboxReplay() {},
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

import { matchesOfflineVisibility } from './state';
import {
  beginOnlineSave,
  clearOnlineSaves,
  clearSettledOnlineSave,
} from './online-saves';
import {
  abortActiveHeroImagePrefetches,
  activateOfflineUser,
  applyMutationToCachedArticle,
  cacheArticles,
  cacheDigest,
  reconcileDismissedArticlesFromServer,
  cacheLayoutFeedSummary,
  cacheHistoryArticles,
  cacheOfflineSnapshot,
  cacheSavedArticles,
  clearOfflineCache,
  clearOfflinePrivateData,
  clearReaderWebStorage,
  getCachedArticleById,
  getCachedArticles,
  getCachedDigests,
  getCachedLayoutFeedSummary,
  getCachedHistoryArticles,
  getCachedSavedArticles,
  getClearGeneration,
  getOfflineGlobalSettings,
  getOfflineStorageSummary,
  getScheduledHeroImagePrefetchPromise,
  getProtectedSavedState,
  OFFLINE_ARTICLES_CHANGED_EVENT,
  persistOfflineGlobalSettings,
  reconcileArticlesWithOfflineState,
  reconcileCachedFeed,
  reconcileCachedFeeds,
  reconcileCachedFeedUpdates,
  reconcileMutedArticlesInCache,
  refreshOfflineArticleBodies,
  syncOfflineFeedAction,
  syncOfflineFeedUpdates,
  updateCachedArticleSnoozedUntil,
} from './store';
import { ENCLOSURE_QUEUE_STORAGE_KEY } from '#lib/client/enclosure-playback.ts';
import type { CachedArticle, OfflineJsonValue, OfflineMutation } from './types';

function cachedArticle(id: string, updatedAt: number): CachedArticle {
  return {
    id,
    url: `https://example.com/${id}`,
    title: id,
    saved: true,
    cacheVersion: 'v1',
    scope: 'reader',
    key: `reader\u0000${id}`,
    cachedAt: updatedAt,
    updatedAt,
  };
}

async function flushMicrotasks(): Promise<void> {
  for (let index = 0; index < 100; index += 1) {
    await Promise.resolve();
  }
}

describe('offline article cache', () => {
  beforeEach(() => {
    memory.reset();
    clearOnlineSaves();
  });

  it('normalizes SQLite flags and preserves full cached bodies during snapshot refresh', async () => {
    const existing = cachedArticle('saved-body', 10);
    existing.content = '<p>Full cached article</p>';
    memory.stores.get('articles')!.set(existing.key, existing);

    await refreshOfflineArticleBodies('reader', async () =>
      Response.json({
        articles: [],
        savedArticles: [
          {
            id: existing.id,
            title: existing.title,
            url: existing.url,
            saved: 1,
            read: 0,
            hidden: 1,
            content: null,
          },
        ],
      }),
    );

    expect(await getCachedSavedArticles('reader')).toMatchObject([
      {
        id: existing.id,
        saved: true,
        read: false,
        hidden: true,
        content: existing.content,
      },
    ]);
  });

  it('keeps a queued save when a refreshed saved list omits it and the cache is full', async () => {
    const pendingArticle = cachedArticle('pending-save', 1);
    memory.stores.get('articles')!.set(pendingArticle.key, pendingArticle);
    const mutation: OfflineMutation = {
      id: 'mutation-save',
      idempotencyKey: 'idempotency-save',
      scope: 'reader',
      articleId: 'pending-save',
      type: 'save',
      dedupeKey: 'pending-save:save',
      sequence: 1,
      queuedAt: 1,
      attempts: 0,
      nextAttemptAt: 1,
      state: 'pending',
    };
    memory.stores.get('outbox')!.set(mutation.id, mutation);

    await cacheSavedArticles(
      'reader',
      [
        {
          id: 'server-save',
          url: 'https://example.com/server-save',
          title: 'Server save',
          saved: true,
        },
      ],
      { savedArticles: 1 },
    );

    const saved = await getCachedSavedArticles('reader');
    expect(saved.map((article) => article.id)).toContain('pending-save');
  });

  it('removes a stale saved cache entry when no pending save protects it', async () => {
    const stale = cachedArticle('stale-save', 1);
    memory.stores.get('articles')!.set(stale.key, stale);

    await cacheSavedArticles('reader', []);

    expect(await getCachedSavedArticles('reader')).toEqual([]);
  });

  it('refreshes private unread and saved bodies without cacheable requests', async () => {
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');
    try {
      const fetchImpl = vi.fn(
        async (_input: RequestInfo | URL, init?: RequestInit) => {
          expect(init).toMatchObject({
            credentials: 'include',
            cache: 'no-store',
          });
          expect(init?.signal).toBeInstanceOf(AbortSignal);
          return Response.json({
            articles: [
              {
                id: 'unread-body',
                url: 'https://example.com/unread-body',
                title: 'Unread body',
                content: 'Cached article text',
                read: false,
              },
            ],
            savedArticles: [
              {
                id: 'saved-body',
                url: 'https://example.com/saved-body',
                title: 'Saved body',
                content: 'Saved article text',
                saved: true,
              },
            ],
          });
        },
      );

      await expect(
        refreshOfflineArticleBodies('reader', fetchImpl),
      ).resolves.toBe(true);
      expect(timeoutSpy).toHaveBeenCalledWith(15_000);
      expect(fetchImpl).toHaveBeenCalledWith(
        '/api/offline/articles',
        expect.objectContaining({
          credentials: 'include',
          cache: 'no-store',
          signal: timeoutSpy.mock.results[0]?.value,
        }),
      );
      expect(await getCachedArticles('reader')).toMatchObject([
        { id: 'saved-body', content: 'Saved article text', saved: true },
        { id: 'unread-body', content: 'Cached article text', read: false },
      ]);
      expect(await getCachedSavedArticles('reader')).toMatchObject([
        { id: 'saved-body', content: 'Saved article text' },
      ]);
    } finally {
      timeoutSpy.mockRestore();
    }
  });

  it('keeps existing private bodies when the snapshot endpoint requires login', async () => {
    const existing = cachedArticle('offline-body', 10);
    existing.content = 'Previously cached text';
    memory.stores.get('articles')!.set(existing.key, existing);
    const fetchImpl = vi.fn(async () => new Response(null, { status: 401 }));

    await expect(
      refreshOfflineArticleBodies('reader', fetchImpl),
    ).resolves.toBe(false);
    expect(await getCachedArticles('reader')).toMatchObject([
      { id: 'offline-body', content: 'Previously cached text' },
    ]);
  });

  it('authoritatively removes ghost articles omitted from snapshot and prioritizes ranked unread articles', async () => {
    const ghost = cachedArticle('ghost-article', 5);
    ghost.saved = false;
    ghost.read = false;
    memory.stores.get('articles')!.set(ghost.key, ghost);

    await refreshOfflineArticleBodies('reader', async () =>
      Response.json({
        articles: [
          {
            id: 'low-rank-newer',
            url: 'https://example.com/low',
            title: 'Low rank',
            published_at: 200,
            read: false,
            offline_rank_score: 10,
          },
          {
            id: 'high-rank-older',
            url: 'https://example.com/high',
            title: 'High rank',
            published_at: 100,
            read: false,
            offline_rank_score: 95,
          },
        ],
        savedArticles: [],
      }),
    );

    const cached = await getCachedArticles('reader');
    expect(cached.map((item) => item.id)).toEqual([
      'high-rank-older',
      'low-rank-newer',
    ]);

    await cacheArticles(
      'reader',
      [
        {
          id: 'newer-read',
          url: 'https://example.com/read',
          title: 'Newer read',
          published_at: 500,
          read: true,
        },
      ],
      { articles: 2 },
    );

    const afterRead = await getCachedArticles('reader');
    expect(afterRead.map((item) => item.id)).toEqual([
      'high-rank-older',
      'low-rank-newer',
    ]);
  });

  it('purges or updates cached articles when a feed is paused, cleared, or deleted', async () => {
    await cacheArticles('reader', [
      {
        id: 'feed-unread',
        feed_id: 'feed-1',
        url: 'https://example.com/1',
        title: 'Unread 1',
        read: false,
        saved: false,
      },
      {
        id: 'feed-saved',
        feed_id: 'feed-1',
        url: 'https://example.com/2',
        title: 'Saved 2',
        read: false,
        saved: true,
      },
    ]);

    await reconcileCachedFeed('reader', 'feed-1', { type: 'clear' });
    expect((await getCachedArticles('reader')).map((a) => a.id)).toEqual([
      'feed-saved',
    ]);

    await reconcileCachedFeed('reader', 'feed-1', { type: 'delete' });
    expect(await getCachedArticles('reader')).toEqual([]);
  });

  it('reconciles feed_category across multiple feeds via syncOfflineFeedAction and reconcileCachedFeeds', async () => {
    await cacheArticles('reader', [
      {
        id: 'tech-unread',
        feed_id: 'feed-tech-1',
        feed_category: 'Tech',
        feed_enabled: true,
        url: 'https://example.com/tech-1',
        title: 'Tech 1',
        read: false,
        saved: false,
      },
      {
        id: 'tech-saved',
        feed_id: 'feed-tech-2',
        feed_category: 'Tech',
        feed_enabled: true,
        url: 'https://example.com/tech-2',
        title: 'Tech 2',
        read: true,
        saved: true,
      },
      {
        id: 'ai-unread',
        feed_id: 'feed-ai',
        feed_category: 'AI',
        feed_enabled: true,
        url: 'https://example.com/ai-1',
        title: 'AI 1',
        read: false,
        saved: false,
      },
    ]);

    await syncOfflineFeedAction('reader', ['feed-tech-1', 'feed-tech-2'], {
      type: 'update',
      category: 'Engineering',
    });

    const afterRename = await getCachedArticles('reader');
    expect(
      afterRename.map((article) => ({
        id: article.id,
        category: article.feed_category,
        enabled: article.feed_enabled,
      })),
    ).toEqual(
      expect.arrayContaining([
        { id: 'tech-unread', category: 'Engineering', enabled: true },
        { id: 'tech-saved', category: 'Engineering', enabled: true },
        { id: 'ai-unread', category: 'AI', enabled: true },
      ]),
    );

    await reconcileCachedFeeds('reader', ['feed-tech-1', 'feed-tech-2'], {
      type: 'update',
      enabled: false,
    });
    const afterPause = await getCachedArticles('reader');
    expect(afterPause.map((article) => article.id).sort()).toEqual([
      'ai-unread',
      'tech-saved',
    ]);
    expect(
      afterPause.find((article) => article.id === 'tech-saved')?.feed_category,
    ).toBe('Engineering');
  });

  it('skips rewriting unchanged cached articles on repeat snapshot sync', async () => {
    const replaceSpy = vi.spyOn(memory, 'replaceRecords');
    const article = {
      id: 'unchanged-1',
      url: 'https://example.com/unchanged',
      title: 'Unchanged',
      summary: 'Summary',
      content: '<p>Full body</p>',
      read: false,
      saved: false,
    };

    await cacheArticles('reader', [article]);
    expect(replaceSpy).toHaveBeenCalledTimes(1);
    expect(replaceSpy.mock.calls[0][1]).toHaveLength(1);

    await cacheArticles('reader', [article]);
    expect(replaceSpy).toHaveBeenCalledTimes(2);
    expect(replaceSpy.mock.calls[1][1]).toHaveLength(0);
    expect(replaceSpy.mock.calls[1][2]).toHaveLength(0);

    await cacheArticles('reader', [
      {
        ...article,
        categories: '["ai"]',
        feed_category: 'Research',
        rejected: true,
      },
    ]);
    expect(replaceSpy).toHaveBeenCalledTimes(3);
    expect(replaceSpy.mock.calls[2][1]).toHaveLength(1);
    expect(await getCachedArticles('reader')).toMatchObject([
      {
        id: 'unchanged-1',
        categories: '["ai"]',
        feed_category: 'Research',
        rejected: true,
      },
    ]);
    replaceSpy.mockRestore();
  });

  it('protects in-flight and post-snapshot online saves and their bodies from /saved eviction', async () => {
    // 1. User opens an article in reader, caching its full body, then presses `s` (online save in flight)
    await cacheArticles('reader', [
      {
        id: 'fresh-bookmark',
        url: 'https://example.com/fresh-bookmark',
        title: 'Fresh Bookmark',
        content: '<p>Full reader body that must survive /saved navigation</p>',
        read: true,
        saved: true,
      },
    ]);

    const finishSave = beginOnlineSave('reader', 'fresh-bookmark');

    // Stale `/saved` server payload arrives BEFORE the save POST settles on the server
    const staleSnapshotAt = Date.now() - 1_000;
    await cacheSavedArticles(
      'reader',
      [
        {
          id: 'older-bookmark',
          url: 'https://example.com/older-bookmark',
          title: 'Older Bookmark',
          saved: true,
        },
      ],
      { savedArticles: 1, snapshotAt: staleSnapshotAt },
    );

    const savedWhileInFlight = await getCachedSavedArticles('reader');
    expect(new Set(savedWhileInFlight.map((item) => item.id))).toEqual(
      new Set(['fresh-bookmark', 'older-bookmark']),
    );
    expect(
      savedWhileInFlight.find((item) => item.id === 'fresh-bookmark'),
    ).toMatchObject({
      id: 'fresh-bookmark',
      saved: true,
      content: '<p>Full reader body that must survive /saved navigation</p>',
    });

    // 2. Online save settles AFTER `staleSnapshotAt`, and interleaved newer + older snapshots run out of order
    finishSave({ committed: true });
    await cacheSavedArticles(
      'reader',
      [
        {
          id: 'fresh-bookmark',
          url: 'https://example.com/fresh-bookmark',
          title: 'Fresh Bookmark',
          content: null,
          saved: true,
        },
        {
          id: 'older-bookmark',
          url: 'https://example.com/older-bookmark',
          title: 'Older Bookmark',
          saved: true,
        },
      ],
      { snapshotAt: Date.now() + 1_000 },
    );
    await cacheSavedArticles(
      'reader',
      [
        {
          id: 'older-bookmark',
          url: 'https://example.com/older-bookmark',
          title: 'Older Bookmark',
          saved: true,
        },
      ],
      { snapshotAt: staleSnapshotAt },
    );

    const savedAfterStaleRender = await getCachedSavedArticles('reader');
    expect(new Set(savedAfterStaleRender.map((item) => item.id))).toEqual(
      new Set(['fresh-bookmark', 'older-bookmark']),
    );
    expect(
      savedAfterStaleRender.find((item) => item.id === 'fresh-bookmark')
        ?.content,
    ).toBe('<p>Full reader body that must survive /saved navigation</p>');

    // 3. Clearing the settled marker (e.g. unsave or undo) allows authoritative removal on a fresh snapshot
    clearSettledOnlineSave('reader', 'fresh-bookmark');
    await cacheSavedArticles('reader', [], {
      snapshotAt: Date.now() + 5_000,
    });
    expect(await getCachedSavedArticles('reader')).toEqual([]);
  });

  it('preserves in-flight and settled online saves when cacheOfflineSnapshot receives stale saved: 0 rows', async () => {
    const savedAt = 1_700_000_000_000;
    await cacheArticles('reader', [
      {
        id: 'snapshot-online-save',
        url: 'https://example.com/snapshot-online-save',
        title: 'Snapshot Online Save',
        content: '<p>Full cached body for snapshot online save</p>',
        saved: true,
        saved_at: savedAt,
      },
    ]);

    const finishSave = beginOnlineSave('reader', 'snapshot-online-save');

    // Stale snapshot with numeric saved: 0 arrives while online save is in flight
    await cacheOfflineSnapshot('reader', {
      articles: [
        {
          id: 'snapshot-online-save',
          url: 'https://example.com/snapshot-online-save',
          title: 'Snapshot Online Save',
          content: null,
          saved: 0 as unknown as boolean,
          saved_at: null,
        },
      ],
      savedArticles: [],
      savedArticleIds: [],
      serverRevision: 10,
      snapshotAt: Date.now() - 2_000,
    });

    expect(await getCachedSavedArticles('reader')).toMatchObject([
      {
        id: 'snapshot-online-save',
        saved: true,
        saved_at: savedAt,
        content: '<p>Full cached body for snapshot online save</p>',
      },
    ]);

    // Save settles at serverRevision 12; another stale snapshot at revision 11 arrives with saved: 0
    finishSave({ committed: true, serverRevision: 12 });
    await cacheOfflineSnapshot('reader', {
      articles: [
        {
          id: 'snapshot-online-save',
          url: 'https://example.com/snapshot-online-save',
          title: 'Snapshot Online Save',
          content: null,
          saved: 0 as unknown as boolean,
          saved_at: null,
        },
      ],
      savedArticles: [],
      savedArticleIds: [],
      serverRevision: 11,
      snapshotAt: Date.now() - 1_000,
    });

    expect(await getCachedSavedArticles('reader')).toMatchObject([
      {
        id: 'snapshot-online-save',
        saved: true,
        saved_at: savedAt,
        content: '<p>Full cached body for snapshot online save</p>',
      },
    ]);

    // Authoritative newer snapshot at serverRevision 12+ with saved: 0 clears the settled save
    await cacheOfflineSnapshot('reader', {
      articles: [
        {
          id: 'snapshot-online-save',
          url: 'https://example.com/snapshot-online-save',
          title: 'Snapshot Online Save',
          saved: 0 as unknown as boolean,
          saved_at: null,
        },
      ],
      savedArticles: [],
      savedArticleIds: [],
      serverRevision: 13,
      snapshotAt: Date.now() + 1_000,
    });

    expect(await getCachedSavedArticles('reader')).toEqual([]);
    const articlesAfterAuthoritativeUnsave = await getCachedArticles('reader');
    expect(
      articlesAfterAuthoritativeUnsave.find(
        (item) => item.id === 'snapshot-online-save',
      )?.saved,
    ).toBe(false);
  });

  it('preserves online saves in cacheArticles and prevents nonSaved eviction under tight article limits', async () => {
    const savedAt = 1_700_000_001_000;
    await cacheArticles('reader', [
      {
        id: 'cache-articles-online-save',
        url: 'https://example.com/cache-articles-online-save',
        title: 'Protected Online Save',
        content: '<p>Cached body that must survive article limit trimming</p>',
        published_at: 100,
        saved: true,
        saved_at: savedAt,
      },
    ]);

    const finishSave = beginOnlineSave('reader', 'cache-articles-online-save');

    // Stale feed payload returns saved: 0 along with a newer non-saved article under articles: 1 limit
    await cacheArticles(
      'reader',
      [
        {
          id: 'cache-articles-online-save',
          url: 'https://example.com/cache-articles-online-save',
          title: 'Protected Online Save',
          content: null,
          published_at: 100,
          saved: 0 as unknown as boolean,
          saved_at: null,
        },
        {
          id: 'newer-unsaved-article',
          url: 'https://example.com/newer-unsaved-article',
          title: 'Newer Unsaved Article',
          published_at: 500,
          saved: 0 as unknown as boolean,
        },
      ],
      { articles: 1, savedArticles: 1 },
    );

    const cachedSaved = await getCachedSavedArticles('reader');
    expect(cachedSaved).toMatchObject([
      {
        id: 'cache-articles-online-save',
        saved: true,
        saved_at: savedAt,
        content: '<p>Cached body that must survive article limit trimming</p>',
      },
    ]);
    const allCached = await getCachedArticles('reader');
    expect(new Set(allCached.map((item) => item.id))).toEqual(
      new Set(['cache-articles-online-save', 'newer-unsaved-article']),
    );

    finishSave({ committed: true, serverRevision: 20 });
  });

  it('keeps articles from snoozed, paused, and globally hidden feeds when reconciling a scoped stream', async () => {
    const make = (id: string, extra: Record<string, unknown> = {}) => ({
      id,
      feed_id: 'feed-scoped',
      feed_category: 'Tech',
      url: `https://example.com/${id}`,
      title: id,
      ...extra,
    });
    const later = Date.now() + 86_400_000;
    await cacheArticles('reader', [
      make('scoped-feed-snoozed', { feed_snoozed_until: later, saved: true }),
      make('scoped-feed-hidden', { feed_hide_globally: true, saved: true }),
      make('scoped-feed-paused', { feed_enabled: false, saved: true }),
      make('scoped-article-snoozed', { snoozed_until: later, saved: true }),
    ]);
    // Server stream rows do not carry the feed flags; the cached copies add them.
    const rows = [
      make('scoped-feed-snoozed'),
      make('scoped-feed-hidden'),
      make('scoped-feed-paused'),
      make('scoped-article-snoozed', { snoozed_until: later }),
    ];
    const reconcile = async (scope: { feedId?: string; category?: string }) =>
      (
        await reconcileArticlesWithOfflineState('reader', rows, {
          visibility: { filter: 'visible', ...scope },
        })
      ).map((article) => article.id);

    expect(await reconcile({ feedId: 'feed-scoped' })).toEqual([
      'scoped-feed-snoozed',
      'scoped-feed-hidden',
      'scoped-feed-paused',
    ]);
    expect(await reconcile({ category: 'Tech' })).toEqual([
      'scoped-feed-snoozed',
      'scoped-feed-hidden',
    ]);
    expect(await reconcile({})).toEqual([]);
  });

  it('preserves in-flight and settled online saves in reconcileArticlesWithOfflineState when incoming rows have saved: 0', async () => {
    const savedAt = 1_700_000_002_000;
    await cacheArticles('reader', [
      {
        id: 'reconcile-online-save',
        url: 'https://example.com/reconcile-online-save',
        title: 'Reconcile Online Save',
        saved: true,
        saved_at: savedAt,
      },
    ]);

    const finishSave = beginOnlineSave('reader', 'reconcile-online-save');

    // While in flight: incoming row with saved: 0 must stay saved: true
    const whileInFlight = await reconcileArticlesWithOfflineState(
      'reader',
      [
        {
          id: 'reconcile-online-save',
          url: 'https://example.com/reconcile-online-save',
          title: 'Reconcile Online Save',
          saved: 0 as unknown as boolean,
          saved_at: null,
        },
      ],
      { snapshotRevision: 4, snapshotAt: Date.now() - 2_000 },
    );
    expect(whileInFlight).toMatchObject([
      {
        id: 'reconcile-online-save',
        saved: true,
        saved_at: savedAt,
      },
    ]);

    // After settling at revision 6: stale incoming row at revision 5 with saved: 0 must NOT be treated as materialized saved
    finishSave({ committed: true, serverRevision: 6 });
    const whileSettledStale = await reconcileArticlesWithOfflineState(
      'reader',
      [
        {
          id: 'reconcile-online-save',
          url: 'https://example.com/reconcile-online-save',
          title: 'Reconcile Online Save',
          saved: 0 as unknown as boolean,
          saved_at: null,
        },
      ],
      { snapshotRevision: 5, snapshotAt: Date.now() - 1_000 },
    );
    expect(whileSettledStale).toMatchObject([
      {
        id: 'reconcile-online-save',
        saved: true,
        saved_at: savedAt,
      },
    ]);

    // After clearSettledOnlineSave, incoming saved: 0 is honored
    clearSettledOnlineSave('reader', 'reconcile-online-save');
    const afterClear = await reconcileArticlesWithOfflineState(
      'reader',
      [
        {
          id: 'reconcile-online-save',
          url: 'https://example.com/reconcile-online-save',
          title: 'Reconcile Online Save',
          saved: 0 as unknown as boolean,
          saved_at: null,
        },
      ],
      { snapshotRevision: 7, snapshotAt: Date.now() + 1_000 },
    );
    expect(afterClear).toMatchObject([
      {
        id: 'reconcile-online-save',
        saved: false,
      },
    ]);
  });

  it('keeps non-null body on protected recovery articles under tight articleBodyBytes limits', async () => {
    const recoveryBody = `<p>${'recovery-protected-content-'.repeat(20)}</p>`;
    const otherRecoveryBody = `<p>${'other-recovery-content-'.repeat(20)}</p>`;

    // Seed two recovery articles before the optimistic saved: true write finishes (restRecovery + protectedBodyKeys race)
    await cacheArticles('reader', [
      {
        id: 'recovery-online-save',
        url: 'https://example.com/recovery-online-save',
        title: 'Protected Recovery Article',
        content: recoveryBody,
        hidden: true,
        hide_reason: 'manual_hide',
        saved: false,
        state_changed_at: 100,
      },
      {
        id: 'recovery-unprotected',
        url: 'https://example.com/recovery-unprotected',
        title: 'Unprotected Recovery Article',
        content: otherRecoveryBody,
        hidden: true,
        hide_reason: 'manual_hide',
        saved: false,
        state_changed_at: 200,
      },
    ]);

    const finishSave = beginOnlineSave('reader', 'recovery-online-save');

    // Trigger trimArticles via an unrelated cacheArticles write with articleBodyBytes smaller than both bodies
    await cacheArticles(
      'reader',
      [
        {
          id: 'recent-unrelated',
          url: 'https://example.com/recent-unrelated',
          title: 'Recent Unrelated',
          content: '<p>small</p>',
          saved: false,
        },
      ],
      { articleBodyBytes: 64 },
    );

    const afterRestRecoveryTrim = await getCachedArticles('reader', {
      showHidden: true,
    });
    expect(
      afterRestRecoveryTrim.find((item) => item.id === 'recovery-online-save')
        ?.content,
    ).toBe(recoveryBody);
    expect(
      afterRestRecoveryTrim.find((item) => item.id === 'recovery-unprotected')
        ?.content,
    ).toBeNull();

    // Also verify stale snapshot recoveryArticles with saved: 0 keeps saved: true and non-null content under tight body budget
    await cacheOfflineSnapshot(
      'reader',
      {
        articles: [],
        recoveryArticles: [
          {
            id: 'recovery-online-save',
            url: 'https://example.com/recovery-online-save',
            title: 'Protected Recovery Article',
            content: null,
            hidden: true,
            hide_reason: 'manual_hide',
            saved: 0 as unknown as boolean,
          },
        ],
        savedArticles: [],
        savedArticleIds: [],
        serverRevision: 1,
        snapshotAt: Date.now() - 1_000,
      },
      { articleBodyBytes: 64 },
    );

    const savedRecovery = await getCachedSavedArticles('reader');
    expect(savedRecovery).toMatchObject([
      {
        id: 'recovery-online-save',
        saved: true,
        content: recoveryBody,
      },
    ]);

    finishSave({ committed: true, serverRevision: 2 });
  });

  it('lets an active offline unsave outbox mutation override an online save across all merge paths', async () => {
    const savedAt = 1_700_000_003_000;
    await cacheArticles('reader', [
      {
        id: 'online-then-offline-unsave',
        url: 'https://example.com/online-then-offline-unsave',
        title: 'Online Save Then Offline Unsave',
        saved: true,
        saved_at: savedAt,
      },
    ]);

    const finishSave = beginOnlineSave('reader', 'online-then-offline-unsave');
    finishSave({ committed: true, serverRevision: 10 });

    const unsaveMutation: OfflineMutation = {
      id: 'mut-offline-unsave',
      idempotencyKey: 'idem-offline-unsave',
      scope: 'reader',
      articleId: 'online-then-offline-unsave',
      type: 'unsave',
      dedupeKey: 'online-then-offline-unsave:save',
      sequence: 1,
      queuedAt: Date.now(),
      attempts: 0,
      nextAttemptAt: Date.now(),
      state: 'pending',
    };
    memory.stores.get('outbox')!.set(unsaveMutation.id, unsaveMutation);

    // 1. reconcileArticlesWithOfflineState
    const reconciled = await reconcileArticlesWithOfflineState(
      'reader',
      [
        {
          id: 'online-then-offline-unsave',
          url: 'https://example.com/online-then-offline-unsave',
          title: 'Online Save Then Offline Unsave',
          saved: 0 as unknown as boolean,
        },
      ],
      { snapshotRevision: 9, snapshotAt: Date.now() - 1_000 },
    );
    expect(reconciled).toMatchObject([
      {
        id: 'online-then-offline-unsave',
        saved: false,
      },
    ]);

    // 2. cacheArticles
    await cacheArticles('reader', [
      {
        id: 'online-then-offline-unsave',
        url: 'https://example.com/online-then-offline-unsave',
        title: 'Online Save Then Offline Unsave',
        saved: 0 as unknown as boolean,
      },
    ]);
    expect(await getCachedSavedArticles('reader')).toEqual([]);

    // 3. cacheOfflineSnapshot
    await cacheOfflineSnapshot('reader', {
      articles: [
        {
          id: 'online-then-offline-unsave',
          url: 'https://example.com/online-then-offline-unsave',
          title: 'Online Save Then Offline Unsave',
          saved: 0 as unknown as boolean,
        },
      ],
      savedArticles: [],
      savedArticleIds: [],
      serverRevision: 9,
      snapshotAt: Date.now() - 1_000,
    });
    expect(await getCachedSavedArticles('reader')).toEqual([]);
  });

  it('guards synced saved articles against synthetic fallback payloads and reconciles on real snapshots', async () => {
    await cacheSavedArticles(
      'reader',
      [
        {
          id: 'saved-1',
          url: 'https://example.com/saved-1',
          title: 'Saved One',
          published_at: 2_000,
          saved: true,
          saved_at: 2_000,
          feed_category: 'Tech',
        },
        {
          id: 'saved-2',
          url: 'https://example.com/saved-2',
          title: 'Saved Two',
          published_at: 1_000,
          saved: true,
          saved_at: 1_000,
          feed_category: 'Design',
        },
      ],
      { snapshotAt: 1_700_000_000_000 },
    );

    await cacheSavedArticles('reader', [], {
      snapshotAt: 0,
      offlineFallback: true,
    });
    await cacheSavedArticles('reader', [], { snapshotAt: 0 });
    expect((await getCachedSavedArticles('reader')).map((a) => a.id)).toEqual([
      'saved-1',
      'saved-2',
    ]);

    await cacheSavedArticles('reader', [], { snapshotAt: 1_700_000_005_000 });
    expect(await getCachedSavedArticles('reader')).toEqual([]);
  });

  it('chooses one eligible copy per visible story before limiting and retains every cached ID', async () => {
    const copy = {
      url: 'https://example.com/story',
      title: 'Story',
      feed_id: 'tech',
      feed_category: 'Tech',
      offline_story_key: 'shared',
      offline_rank_score: 80,
      offline_base_rank_score: 15,
      published_at: 30,
      saved: true,
    };
    await cacheArticles('reader', [
      { ...copy, id: 'new-a' },
      { ...copy, id: 'new-b' },
      {
        ...copy,
        id: 'strong',
        feed_id: 'news',
        feed_category: 'News',
        offline_base_rank_score: 90,
        published_at: 10,
      },
      {
        ...copy,
        id: 'hidden',
        hidden: true,
        offline_base_rank_score: 100,
        published_at: 40,
      },
      {
        ...copy,
        id: 'legacy',
        offline_story_key: undefined,
        offline_rank_score: 60,
        published_at: 20,
      },
      {
        ...copy,
        id: 'unkeyed',
        offline_story_key: null,
        offline_rank_score: 50,
        published_at: 21,
      },
    ]);
    const ids = async (options: Parameters<typeof getCachedArticles>[1] = {}) =>
      (
        await getCachedArticles('reader', { visibleOnly: true, ...options })
      ).map((a) => a.id);
    expect(await ids({ limit: 2 })).toEqual(['strong', 'legacy']);
    expect(await ids({ category: 'Tech' })).toEqual([
      'new-b',
      'legacy',
      'unkeyed',
    ]);
    expect(await ids({ sort: 'newest' })).toEqual([
      'new-b',
      'unkeyed',
      'legacy',
    ]);
    expect(await ids({ sort: 'oldest' })).toEqual([
      'legacy',
      'unkeyed',
      'new-b',
    ]);
    expect(await ids({ feedId: 'tech' })).toEqual([
      'legacy',
      'unkeyed',
      'new-a',
      'new-b',
    ]);
    expect(await getCachedSavedArticles('reader')).toHaveLength(6);
    expect(await getCachedArticles('reader')).toHaveLength(6);
    expect(await getCachedArticleById('reader', 'new-a')).toMatchObject({
      offline_story_key: 'shared',
    });
    await memory.putRecords('outbox', [
      {
        id: 'read',
        scope: 'reader',
        articleId: 'strong',
        type: 'read',
        state: 'pending',
        sequence: 1,
      },
      {
        id: 'hide',
        scope: 'reader',
        articleId: 'new-b',
        type: 'hide',
        state: 'pending',
        sequence: 2,
      },
    ]);
    expect(await ids()).toEqual(['new-a', 'legacy', 'unkeyed']);
    expect(await ids({ unreadOnly: true })).toEqual([
      'new-a',
      'legacy',
      'unkeyed',
    ]);
  });

  it('merges key-only changes and preserves the shared story rank on partial refresh', async () => {
    const item = {
      id: 'copy',
      url: 'https://example.com/story',
      title: 'Story',
    };
    await cacheArticles('reader', [
      { ...item, offline_rank_score: 80, offline_base_rank_score: 10 },
    ]);
    await cacheArticles('reader', [{ ...item, offline_story_key: 'key' }]);
    await cacheArticles('reader', [{ ...item, offline_rank_score: 10 }]);
    expect(await getCachedArticleById('reader', 'copy')).toMatchObject({
      offline_story_key: 'key',
      offline_rank_score: 80,
      offline_base_rank_score: 10,
    });
    await cacheArticles('reader', [{ ...item, offline_story_key: null }]);
    expect(
      (await getCachedArticleById('reader', 'copy'))?.offline_story_key,
    ).toBeNull();
  });

  it('invalidates stale scores after a partial rescore or change in story membership', async () => {
    const item = {
      id: 'copy',
      title: 'Copy',
      url: 'https://example.com/story',
    };
    const snapshot = {
      ...item,
      heuristic_score: 60,
      combined_score: null,
      offline_story_key: 'shared',
      offline_story_leader_id: 'leader',
      offline_rank_score: 96,
      offline_base_rank_score: 60,
    };
    const cached = () => getCachedArticleById('reader', item.id);
    await cacheArticles('reader', [snapshot]);
    await cacheArticles('reader', [
      { ...item, heuristic_score: 60, offline_rank_score: 60 },
    ]);
    expect(await cached()).toMatchObject(snapshot);
    await cacheArticles('reader', [
      {
        ...item,
        heuristic_score: 20,
        combined_score: 20,
        offline_rank_score: 20,
      },
    ]);
    expect(await cached()).toMatchObject({
      offline_rank_score: 20,
      offline_base_rank_score: null,
      offline_story_leader_id: null,
    });
    await cacheArticles('reader', [snapshot]);
    await cacheArticles('reader', [{ ...item, heuristic_score: 10 }]);
    expect(await cached()).toMatchObject({
      offline_rank_score: null,
      offline_base_rank_score: null,
    });
    await cacheArticles('reader', [snapshot]);
    await cacheArticles('reader', [
      { ...item, offline_story_key: null, offline_rank_score: 20 },
    ]);
    expect(await cached()).toMatchObject({
      offline_story_key: null,
      offline_story_leader_id: null,
      offline_rank_score: 20,
    });
    await cacheArticles('reader', [snapshot]);
    await cacheArticles('reader', [
      { ...snapshot, offline_story_leader_id: 'replacement' },
    ]);
    expect(await cached()).toMatchObject({
      offline_story_leader_id: 'replacement',
      offline_rank_score: 96,
    });
  });

  it('uses the global story score for an uncached leader and the copy score when the leader leaves the view', async () => {
    const copy = {
      id: 'copy',
      title: 'Copy',
      url: 'https://example.com/story',
      saved: true,
      feed_category: 'Tech',
      offline_story_key: 'shared',
      offline_story_leader_id: 'leader',
      offline_rank_score: 96,
      offline_base_rank_score: 60,
    };
    const leader = {
      ...copy,
      id: 'leader',
      feed_category: 'News',
      saved: false,
      offline_base_rank_score: 99,
    };
    const peer = {
      ...copy,
      id: 'peer',
      offline_story_key: 'peer',
      offline_story_leader_id: 'peer',
      offline_rank_score: 85,
      offline_base_rank_score: 100,
    };
    const ids = async (category?: string) =>
      (await getCachedArticles('reader', { visibleOnly: true, category })).map(
        (item) => item.id,
      );
    await cacheArticles('reader', [copy, peer]);
    expect(await ids()).toEqual(['copy', 'peer']);
    expect(await ids('Tech')).toEqual(['peer', 'copy']);
    await cacheArticles('reader', [leader]);
    expect(await ids()).toEqual(['leader', 'peer']);
    expect(await ids('Tech')).toEqual(['peer', 'copy']);
    for (const type of ['read', 'hide']) {
      await memory.putRecords('outbox', [
        {
          id: 'action',
          scope: 'reader',
          articleId: 'leader',
          type,
          state: 'pending',
          sequence: 1,
        },
      ]);
      expect(await ids()).toEqual(['peer', 'copy']);
    }
    memory.stores.get('outbox')!.delete('action');
    expect(await ids()).toEqual(['leader', 'peer']);
    expect(
      (await getCachedArticleById('reader', 'copy'))?.offline_rank_score,
    ).toBe(96);
  });

  it('uses feed and category visibility when prioritizing unread articles in a ranked view', async () => {
    const article = {
      title: 'Story',
      url: 'https://example.com/story',
      feed_id: 'wire',
      feed_category: 'Tech',
      feed_hide_globally: true,
      feed_snoozed_until: Date.now() + 3_600_000,
    };
    await cacheArticles('reader', [
      {
        ...article,
        id: 'read',
        read: true,
        offline_story_key: 'read',
        offline_base_rank_score: 90,
      },
      {
        ...article,
        id: 'unread',
        read: false,
        offline_story_key: 'unread',
        offline_base_rank_score: 40,
      },
      {
        ...article,
        id: 'legacy',
        read: false,
        offline_base_rank_score: 1,
        offline_rank_score: 50,
      },
    ]);
    for (const scope of [{ feedId: 'wire' }, { category: 'Tech' }]) {
      const items = await getCachedArticles('reader', {
        visibleOnly: true,
        ...scope,
      });
      expect(items.map((a) => a.id)).toEqual(['legacy', 'unread', 'read']);
    }
  });

  it('breaks copy ties in descending binary ID order', async () => {
    const article = {
      title: 'Story',
      url: 'https://example.com/story',
      offline_story_key: 'shared',
      published_at: 10,
      offline_base_rank_score: 40,
    };
    await cacheArticles('reader', [
      { ...article, id: 'Z' },
      { ...article, id: 'a' },
    ]);
    expect(
      await getCachedArticles('reader', { visibleOnly: true }),
    ).toMatchObject([{ id: 'a' }]);
  });

  it('keeps unique unread stories and their bodies ahead of extra copies under cache limits', async () => {
    const copy = {
      url: 'https://example.com/story',
      title: 'Story',
      content: 'body',
      offline_story_key: 'shared',
      offline_rank_score: 80,
      offline_base_rank_score: 10,
    };
    const rows = [
      { ...copy, id: 'copy', published_at: 20 },
      { ...copy, id: 'leader', published_at: 10, offline_base_rank_score: 90 },
      {
        ...copy,
        id: 'other',
        offline_story_key: 'other',
        offline_rank_score: 5,
      },
    ];
    await cacheArticles('reader', rows, { articles: 3, articleBodyBytes: 16 });
    expect((await getCachedArticleById('reader', 'copy'))?.content).toBeNull();
    expect((await getCachedArticleById('reader', 'other'))?.content).toBe(
      'body',
    );
    await cacheArticles('reader', rows, { articles: 2 });
    expect((await getCachedArticles('reader')).map((a) => a.id)).toEqual([
      'leader',
      'other',
    ]);
    await cacheArticles('reader', [...rows, { ...rows[1], saved: true }], {
      articles: 1,
    });
    expect((await getCachedArticles('reader')).map((a) => a.id)).toEqual([
      'leader',
      'other',
    ]);
  });

  it('filters cached shelves by category and sorts by ranked, newest, and oldest while preserving feed_category', async () => {
    await cacheArticles('reader', [
      {
        id: 'tech-old-high',
        feed_id: 'f-tech',
        feed_category: 'Tech',
        url: 'https://example.com/tech-1',
        title: 'Tech Old High Rank',
        published_at: 1_000,
        read: false,
        offline_rank_score: 95,
      },
      {
        id: 'tech-new-low',
        feed_id: 'f-tech',
        feed_category: 'Tech',
        url: 'https://example.com/tech-2',
        title: 'Tech New Low Rank',
        published_at: 5_000,
        read: false,
        offline_rank_score: 20,
      },
      {
        id: 'news-mid',
        feed_id: 'f-news',
        feed_category: 'News',
        url: 'https://example.com/news-1',
        title: 'News Mid',
        published_at: 3_000,
        read: false,
        offline_rank_score: 60,
      },
      {
        id: 'tech-hidden',
        feed_id: 'f-tech',
        feed_category: 'Tech',
        url: 'https://example.com/tech-hidden',
        title: 'Tech Hidden',
        published_at: 9_000,
        read: false,
        hidden: true,
        offline_rank_score: 99,
      },
    ]);

    // Partial update without feed_category preserves stored feed_category and rank score
    await cacheArticles('reader', [
      {
        id: 'tech-old-high',
        url: 'https://example.com/tech-1',
        title: 'Tech Old High Rank',
        read: false,
      },
    ]);

    const techRanked = await getCachedArticles('reader', {
      category: 'Tech',
      visibleOnly: true,
      unreadOnly: true,
      sort: 'ranked',
    });
    expect(techRanked.map((a) => a.id)).toEqual([
      'tech-old-high',
      'tech-new-low',
    ]);

    const techNewest = await getCachedArticles('reader', {
      category: 'Tech',
      visibleOnly: true,
      unreadOnly: true,
      sort: 'newest',
    });
    expect(techNewest.map((a) => a.id)).toEqual([
      'tech-new-low',
      'tech-old-high',
    ]);

    const techOldest = await getCachedArticles('reader', {
      category: 'Tech',
      visibleOnly: true,
      unreadOnly: true,
      sort: 'oldest',
    });
    expect(techOldest.map((a) => a.id)).toEqual([
      'tech-old-high',
      'tech-new-low',
    ]);

    await reconcileCachedFeed('reader', 'f-tech', {
      type: 'update',
      enabled: true,
      category: 'Systems',
    });
    const systems = await getCachedArticles('reader', {
      category: 'Systems',
      visibleOnly: true,
    });
    expect(systems.map((a) => a.id)).toEqual(['tech-old-high', 'tech-new-low']);
  });

  it('stores layout feed summaries in IndexedDB meta and wipes them on logout', async () => {
    await cacheLayoutFeedSummary('reader', {
      totalFeeds: 4,
      pausedFeeds: 1,
      feedCategories: ['Tech', 'News', 'Tech'],
      feeds: [
        {
          id: 'f-1',
          title: 'Example Feed',
          icon_url: null,
          category: 'Tech',
          unread_count: 3,
        },
      ],
      globalSettings: { articleOpenMode: 'app', hideOnOpen: true },
    });

    expect(await getCachedLayoutFeedSummary('reader')).toEqual({
      totalFeeds: 4,
      pausedFeeds: 1,
      feedCategories: ['News', 'Tech'],
      feeds: [
        {
          id: 'f-1',
          title: 'Example Feed',
          icon_url: null,
          category: 'Tech',
          unread_count: 3,
        },
      ],
      globalSettings: { articleOpenMode: 'app', hideOnOpen: true },
    });

    await clearOfflinePrivateData();
    expect(await getCachedLayoutFeedSummary('reader')).toBeNull();
  });

  it('persists defaultArticleSort, defaultFeedFilter, markReadOnScroll, and keywordSpotlights in offline global settings and layout summary', async () => {
    await activateOfflineUser('reader');
    expect(await getOfflineGlobalSettings('reader')).toEqual({
      articleOpenMode: 'app',
      hideOnOpen: true,
      markReadOnScroll: false,
      defaultArticleSort: 'ranked',
      defaultFeedFilter: 'all',
      keywordSpotlights: [],
    });

    await persistOfflineGlobalSettings('reader', {
      articleOpenMode: 'tab',
      hideOnOpen: false,
      markReadOnScroll: true,
      defaultArticleSort: 'newest',
      defaultFeedFilter: 'unread',
      keywordSpotlights: [' local-first ', 'SQLite', 'sqlite', 'a'],
    });

    expect(await getOfflineGlobalSettings('reader')).toEqual({
      articleOpenMode: 'tab',
      hideOnOpen: false,
      markReadOnScroll: true,
      defaultArticleSort: 'newest',
      defaultFeedFilter: 'unread',
      keywordSpotlights: ['local-first', 'SQLite'],
    });
    expect(memory.meta.get('keyword-spotlights:reader')).toBe(
      JSON.stringify(['local-first', 'SQLite']),
    );

    // Partial updates preserve existing keywordSpotlights; explicit [] clears them.
    await persistOfflineGlobalSettings('reader', { hideOnOpen: true });
    expect(
      (await getOfflineGlobalSettings('reader')).keywordSpotlights,
    ).toEqual(['local-first', 'SQLite']);

    await persistOfflineGlobalSettings('reader', { keywordSpotlights: [] });
    expect(
      (await getOfflineGlobalSettings('reader')).keywordSpotlights,
    ).toEqual([]);
    expect(memory.meta.get('keyword-spotlights:reader')).toBe('[]');

    // Malformed or non-array metadata values normalize safely to [].
    memory.meta.set('keyword-spotlights:reader', '{not-valid-json');
    expect(
      (await getOfflineGlobalSettings('reader')).keywordSpotlights,
    ).toEqual([]);
    memory.meta.set(
      'keyword-spotlights:reader',
      JSON.stringify({ term: 'SQLite' }),
    );
    expect(
      (await getOfflineGlobalSettings('reader')).keywordSpotlights,
    ).toEqual([]);

    await cacheLayoutFeedSummary('reader', {
      totalFeeds: 2,
      pausedFeeds: 0,
      feedCategories: ['Tech'],
      globalSettings: {
        articleOpenMode: 'tab',
        hideOnOpen: false,
        markReadOnScroll: true,
        defaultArticleSort: 'newest',
        defaultFeedFilter: 'unread',
        keywordSpotlights: ['SvelteKit', 'sveltekit', 'local-first'],
      },
    });

    expect(await getCachedLayoutFeedSummary('reader')).toEqual({
      totalFeeds: 2,
      pausedFeeds: 0,
      feedCategories: ['Tech'],
      globalSettings: {
        articleOpenMode: 'tab',
        hideOnOpen: false,
        markReadOnScroll: true,
        defaultArticleSort: 'newest',
        defaultFeedFilter: 'unread',
        keywordSpotlights: ['SvelteKit', 'local-first'],
      },
    });
  });

  it('returns all 150 unread stories plus read saved bookmarks when getCachedArticles is called without a limit', async () => {
    const unread = Array.from({ length: 150 }, (_, idx) => ({
      id: `u-${idx}`,
      url: `https://example.com/u-${idx}`,
      title: `Unread ${idx}`,
      read: false,
      saved: false,
      offline_rank_score: 200 - idx,
    }));
    const saved = Array.from({ length: 5 }, (_, idx) => ({
      id: `s-${idx}`,
      url: `https://example.com/s-${idx}`,
      title: `Saved ${idx}`,
      read: true,
      saved: true,
      offline_rank_score: 10,
    }));

    await refreshOfflineArticleBodies('reader', async () =>
      Response.json({
        articles: unread,
        savedArticles: saved,
      }),
    );

    const allCached = await getCachedArticles('reader');
    expect(allCached).toHaveLength(155);
    expect(allCached.filter((item) => item.saved)).toHaveLength(5);
  });

  it('caches bounded history snapshots ordered by read_at DESC without evicting ranked unread items and clears on sign-out', async () => {
    await refreshOfflineArticleBodies('reader', async () =>
      Response.json({
        articles: [
          {
            id: 'unread-top',
            url: 'https://example.com/unread-top',
            title: 'Top Unread',
            read: false,
            offline_rank_score: 90,
          },
        ],
        savedArticles: [],
        historyArticles: [
          {
            id: 'hist-older',
            url: 'https://example.com/hist-older',
            title: 'Older Read',
            read: 1,
            read_at: 1_000,
            hidden: 0,
          },
          {
            id: 'hist-auto-hidden',
            url: 'https://example.com/hist-auto',
            title: 'Newest Opened Auto Hidden',
            read: 1,
            read_at: 5_000,
            hidden: 1,
            hide_on_open: 1,
          },
        ],
      }),
    );

    const history = await getCachedHistoryArticles('reader');
    expect(history.map((item) => item.id)).toEqual([
      'hist-auto-hidden',
      'hist-older',
    ]);
    expect(history[0]).toMatchObject({
      read: true,
      hidden: true,
      hide_on_open: true,
    });
    // Default unread/all views still exclude hidden hide_on_open items via matchesOfflineVisibility
    expect(
      (await getCachedArticles('reader'))
        .filter((a) => matchesOfflineVisibility(a))
        .map((a) => a.id),
    ).toEqual(['unread-top', 'hist-older']);

    // Bounded history cap trims excess history entries while keeping unread items intact
    await cacheHistoryArticles(
      'reader',
      Array.from({ length: 5 }, (_, idx) => ({
        id: `bounded-${idx}`,
        url: `https://example.com/bounded-${idx}`,
        title: `Bounded ${idx}`,
        read: true,
        read_at: (idx + 10) * 1_000,
        hidden: true,
        hide_on_open: true,
      })),
      { historyArticles: 3 },
    );
    expect((await getCachedHistoryArticles('reader')).map((a) => a.id)).toEqual(
      ['bounded-4', 'bounded-3', 'bounded-2'],
    );
    expect((await getCachedArticles('reader')).map((a) => a.id)).toContain(
      'unread-top',
    );

    await clearOfflinePrivateData();
    expect(await getCachedHistoryArticles('reader')).toEqual([]);
  });

  it('strips transient search highlight markup when caching articles', async () => {
    await cacheArticles('reader', [
      {
        id: 'search-hit',
        url: 'https://example.com/search-hit',
        title: 'Quantum Computing',
        summary: 'Summary about quantum computing',
        read: true,
        read_at: 2_000,
        title_highlight: '<mark>Quantum</mark> Computing',
        summary_highlight: 'Summary about <mark>quantum</mark> computing',
        author_highlight: '<mark>Ada</mark>',
        category_highlight: '<mark>Physics</mark>',
      } as unknown as Parameters<typeof cacheArticles>[1][number],
    ]);

    const cached = await getCachedArticles('reader');
    expect(cached).toHaveLength(1);
    expect(cached[0]).not.toHaveProperty('title_highlight');
    expect(cached[0]).not.toHaveProperty('summary_highlight');
    expect(cached[0]).not.toHaveProperty('author_highlight');
    expect(cached[0]).not.toHaveProperty('category_highlight');
  });

  it('preserves hide_reason across recovery snapshots, partial updates, and cached mutations without bumping DB version', async () => {
    const { OFFLINE_DB_VERSION } = await import('./types');
    const { applyMutationToCachedArticle } = await import('./store');
    expect(OFFLINE_DB_VERSION).toBe(1);

    await refreshOfflineArticleBodies('reader', async () =>
      Response.json({
        articles: [
          {
            id: 'unread-1',
            url: 'https://example.com/u1',
            title: 'Unread 1',
            read: false,
            hidden: false,
            offline_rank_score: 90,
          },
        ],
        savedArticles: [],
        recoveryArticles: [
          {
            id: 'open-1',
            url: 'https://example.com/open-1',
            title: 'Opened 1',
            feed_id: 'feed-open',
            feed_title: 'Open Feed',
            read: true,
            hidden: 1,
            hide_reason: 'hide_on_open',
            fetched_at: 200,
          },
          {
            id: 'pref-1',
            url: 'https://example.com/pref-1',
            title: 'Auto Hidden 1',
            feed_id: 'feed-alpha',
            feed_title: 'Alpha',
            read: false,
            hidden: 1,
            hide_reason: 'preference_model',
            fetched_at: 100,
          },
        ],
      }),
    );

    // Partial reader cache update without hide_reason preserves preference_model
    await cacheArticles('reader', [
      {
        id: 'pref-1',
        url: 'https://example.com/pref-1',
        title: 'Auto Hidden 1',
        content: '<p>Upgraded reader body</p>',
        read: true,
        saved: false,
        hidden: true,
        thumbs_up: false,
        thumbs_down: false,
      },
    ]);

    await applyMutationToCachedArticle('reader', 'pref-1', 'save');

    const cached = await getCachedArticles('reader');
    const pref = cached.find((item) => item.id === 'pref-1');
    const opened = cached.find((item) => item.id === 'open-1');
    expect(pref).toMatchObject({
      id: 'pref-1',
      read: true,
      saved: true,
      hidden: true,
      hide_reason: 'preference_model',
      content: '<p>Upgraded reader body</p>',
    });
    expect(opened).toMatchObject({
      id: 'open-1',
      hidden: true,
      hide_reason: 'hide_on_open',
    });

    await applyMutationToCachedArticle('reader', 'pref-1', 'restore');
    const afterRestore = (await getCachedArticles('reader')).find(
      (item) => item.id === 'pref-1',
    );
    expect(afterRestore).toMatchObject({
      hidden: false,
      hide_reason: null,
    });
  });

  it('deduplicates briefings per window, writes only the incoming digest record, and deletes evicted keys beyond 8 distinct windows', async () => {
    vi.useFakeTimers();
    const replaceSpy = vi.spyOn(memory, 'replaceRecords');
    try {
      vi.setSystemTime(1_000);
      for (let i = 1; i <= 8; i += 1) {
        vi.setSystemTime(1_000 + i * 10);
        await cacheDigest('reader', {
          id: `briefing-${i}`,
          generatedAt: 1_000 + i * 10,
          payload: { windowDays: i, headline: `Briefing ${i}` },
        });
      }

      expect(replaceSpy).toHaveBeenCalledTimes(8);
      for (let callIndex = 0; callIndex < 8; callIndex += 1) {
        expect(replaceSpy.mock.calls[callIndex][0]).toBe('digests');
        expect(replaceSpy.mock.calls[callIndex][1]).toHaveLength(1);
        expect(replaceSpy.mock.calls[callIndex][2]).toEqual([]);
      }

      vi.setSystemTime(2_000);
      await cacheDigest('reader', {
        id: 'briefing-30',
        generatedAt: 2_000,
        payload: { windowDays: 30, headline: 'Briefing 30' },
      });

      expect(replaceSpy).toHaveBeenCalledTimes(9);
      expect(replaceSpy.mock.calls[8][1]).toHaveLength(1);
      expect((replaceSpy.mock.calls[8][1][0] as { id: string }).id).toBe(
        'briefing-30',
      );
      expect(replaceSpy.mock.calls[8][2]).toEqual(['reader\u0000briefing-1']);

      const cached = await getCachedDigests('reader');
      expect(cached.map((item) => item.id)).toEqual([
        'briefing-30',
        'briefing-8',
        'briefing-7',
        'briefing-6',
        'briefing-5',
        'briefing-4',
        'briefing-3',
        'briefing-2',
      ]);

      // Updating an existing briefing preserves cachedAt, writes 1 record, and deletes 0
      const previousEighth = cached.find((item) => item.id === 'briefing-2')!;
      vi.setSystemTime(3_000);
      await cacheDigest('reader', {
        id: 'briefing-2',
        generatedAt: 3_000,
        payload: { windowDays: 2, headline: 'Briefing 2 refreshed' },
      });
      expect(replaceSpy).toHaveBeenCalledTimes(10);
      expect(replaceSpy.mock.calls[9][1]).toHaveLength(1);
      expect(replaceSpy.mock.calls[9][2]).toEqual([]);

      const afterRefresh = await getCachedDigests('reader');
      expect(afterRefresh[0]).toMatchObject({
        id: 'briefing-2',
        cachedAt: previousEighth.cachedAt,
        updatedAt: 3_000,
      });

      // Refreshing the same window with a timestamped key replaces the window's slot without evicting other windows
      const previousSeventh = afterRefresh.find(
        (item) => item.id === 'briefing-7',
      )!;
      vi.setSystemTime(4_000);
      await cacheDigest('reader', {
        id: 'briefing-7-4000',
        generatedAt: 4_000,
        payload: { windowDays: 7, headline: 'Briefing 7 timestamped refresh' },
      });
      expect(replaceSpy).toHaveBeenCalledTimes(11);
      expect(replaceSpy.mock.calls[10][1]).toHaveLength(1);
      expect(replaceSpy.mock.calls[10][2]).toEqual(['reader\u0000briefing-7']);
      const afterTimestampedRefresh = await getCachedDigests('reader');
      expect(afterTimestampedRefresh).toHaveLength(8);
      expect(afterTimestampedRefresh[0]).toMatchObject({
        id: 'briefing-7-4000',
        cachedAt: previousSeventh.cachedAt,
        updatedAt: 4_000,
      });
    } finally {
      replaceSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('ignores empty digests and preserves cached aiGenerated briefings intact and first across 8+ fallback and empty loads', async () => {
    const makeArticle = (id: string) => ({
      id,
      url: `https://example.com/${id}`,
      title: `Title ${id}`,
      summary: `Summary ${id}`,
    });

    await cacheDigest('reader', {
      id: 'briefing-7-1000',
      generatedAt: 1000,
      payload: {
        headline: 'AI Weekly Briefing',
        summary: 'Grounded synthesis.',
        windowDays: 7,
        totalArticles: 12,
        aiEnabled: true,
        aiGenerated: true,
        synthesisStatus: 'ai',
        topStories: [
          {
            article: makeArticle('ai-lead'),
            reason: 'Important lead story.',
            status: 'new',
            sourceCount: 1,
            relatedArticleIds: ['ai-lead'],
          },
        ],
        allArticles: [makeArticle('ai-lead')],
      } as OfflineJsonValue,
    });

    // Attempt to cache 8 empty responses across windows
    for (let i = 1; i <= 8; i += 1) {
      await cacheDigest('reader', {
        id: `briefing-1-${2000 + i}`,
        generatedAt: 2000 + i,
        payload: {
          headline: 'A calm look at your reading',
          summary: 'No eligible articles arrived in the last 1 day.',
          windowDays: 1,
          totalArticles: 0,
          aiEnabled: true,
          aiGenerated: false,
          synthesisStatus: 'empty',
          topStories: [],
          allArticles: [],
        } as OfflineJsonValue,
      });
    }

    expect((await getCachedDigests('reader')).map((item) => item.id)).toEqual([
      'briefing-7-1000',
    ]);

    // Attempt to cache same-window fallback + 8 distinct-window fallback responses
    await cacheDigest('reader', {
      id: 'briefing-7-3000',
      generatedAt: 3000,
      payload: {
        headline: 'Fallback 7d',
        summary: 'Fallback summary',
        windowDays: 7,
        totalArticles: 5,
        aiEnabled: true,
        aiGenerated: false,
        synthesisStatus: 'fallback',
        topStories: [{ article: makeArticle('fb-7') }],
        allArticles: [makeArticle('fb-7')],
      } as OfflineJsonValue,
    });

    for (let i = 1; i <= 8; i += 1) {
      await cacheDigest('reader', {
        id: `briefing-${i + 10}-${4000 + i}`,
        generatedAt: 4000 + i,
        payload: {
          headline: `Fallback window ${i}`,
          summary: 'Rate-limited fallback',
          windowDays: i + 10,
          totalArticles: 4,
          aiEnabled: true,
          aiGenerated: false,
          synthesisStatus: 'fallback',
          topStories: [{ article: makeArticle(`fb-${i}`) }],
          allArticles: [makeArticle(`fb-${i}`)],
        } as OfflineJsonValue,
      });
    }

    const digests = await getCachedDigests('reader');
    expect(digests).toHaveLength(8);
    expect(digests[0]?.id).toBe('briefing-7-1000');
    expect((digests[0]?.payload as Record<string, unknown>).aiGenerated).toBe(
      true,
    );
    // Same-window fallback was not stored over the 7-day AI briefing
    expect(digests.map((item) => item.id)).not.toContain('briefing-7-3000');

    // Verify raw IndexedDB updatedAt order (used directly by static/offline.html) also places the AI briefing first
    const rawRecords = [
      ...(memory.stores.get('digests')!.values() as Iterable<{
        id: string;
        updatedAt: number;
      }>),
    ].sort((left, right) => right.updatedAt - left.updatedAt);
    expect(rawRecords).toHaveLength(8);
    expect(rawRecords[0]?.id).toBe('briefing-7-1000');

    // Sign-out clears all private cached digests
    await clearOfflinePrivateData();
    expect(await getCachedDigests('reader')).toEqual([]);
  });

  it('keys cached digests per window, folds legacy timestamped keys, and retains AI briefings across 8 fallback refreshes', async () => {
    const legacyKey = 'reader\u0000briefing-7-1700000000';
    memory.stores.get('digests')!.set(legacyKey, {
      id: 'briefing-7-1700000000',
      key: legacyKey,
      scope: 'reader',
      cacheVersion: 'v1',
      generatedAt: 1_700_000_000,
      cachedAt: 1_700_000_000,
      updatedAt: 1_700_000_000,
      payload: {
        windowDays: 7,
        aiEnabled: false,
        aiGenerated: false,
        headline: 'A calm look at your reading',
        briefing: { headline: 'A calm look at your reading' },
      },
    });

    await cacheDigest('reader', {
      id: 'briefing-7',
      generatedAt: 1_700_000_500,
      payload: {
        windowDays: 7,
        totalArticles: 4,
        aiEnabled: true,
        aiGenerated: true,
        synthesisStatus: 'ai',
        headline: 'Synthesized AI Briefing',
        briefing: { headline: 'Synthesized AI Briefing' },
      },
    });

    for (let attempt = 1; attempt <= 8; attempt += 1) {
      await cacheDigest('reader', {
        id: `briefing-7-${1_700_000_500 + attempt * 1_000}`,
        generatedAt: 1_700_000_500 + attempt * 1_000,
        payload: {
          windowDays: 7,
          totalArticles: 4,
          aiEnabled: true,
          aiGenerated: false,
          synthesisStatus: 'fallback',
          headline: 'A calm look at your reading',
          briefing: { headline: 'A calm look at your reading' },
        },
      });
    }

    const digests = await getCachedDigests('reader');
    expect(digests).toHaveLength(1);
    expect(digests[0]).toMatchObject({
      id: 'briefing-7',
      payload: {
        windowDays: 7,
        aiGenerated: true,
        headline: 'Synthesized AI Briefing',
      },
    });
  });

  it('hydrates IndexedDB digests from /api/offline/articles during refreshOfflineArticleBodies', async () => {
    await expect(
      refreshOfflineArticleBodies('reader', async () =>
        Response.json({
          articles: [],
          savedArticles: [],
          digests: [
            {
              id: 'briefing-7',
              generatedAt: 1_710_000_000,
              payload: {
                windowDays: 7,
                aiGenerated: true,
                headline: 'Restored Briefing Headline',
              },
            },
          ],
        }),
      ),
    ).resolves.toBe(true);

    expect(await getCachedDigests('reader')).toMatchObject([
      {
        id: 'briefing-7',
        generatedAt: 1_710_000_000,
        payload: {
          windowDays: 7,
          aiGenerated: true,
          headline: 'Restored Briefing Headline',
        },
      },
    ]);
  });

  it('reconciles cached digests when feeds are cleared, renamed, disabled, or deleted', async () => {
    const unsavedFeed1 = {
      id: 'art-f1-unsaved',
      feed_id: 'feed-1',
      feed_title: 'Feed One',
      feed_open_mode: 'app',
      url: 'https://example.com/f1-unsaved',
      title: 'Feed 1 Unsaved',
      read: 1,
      saved: 0,
      hidden: 0,
    };
    const savedFeed1 = {
      id: 'art-f1-saved',
      feed_id: 'feed-1',
      feed_title: 'Feed One',
      feed_open_mode: 'app',
      url: 'https://example.com/f1-saved',
      title: 'Feed 1 Saved',
      read: 0,
      saved: 1,
      hidden: 0,
    };
    const unsavedFeed2 = {
      id: 'art-f2-unsaved',
      feed_id: 'feed-2',
      feed_title: 'Feed Two',
      feed_open_mode: 'app',
      url: 'https://example.com/f2-unsaved',
      title: 'Feed 2 Unsaved',
      read: 0,
      saved: 0,
      hidden: 0,
    };

    await cacheArticles('reader', [
      { ...unsavedFeed2, read: false, saved: false, hidden: false },
    ]);
    await cacheSavedArticles('reader', [
      { ...savedFeed1, read: false, saved: true, hidden: false },
    ]);
    await cacheDigest('reader', {
      id: 'briefing-7',
      generatedAt: 1_720_000_000,
      payload: {
        windowDays: 7,
        totalArticles: 3,
        unreadArticles: 2,
        savedArticles: 1,
        totalFeeds: 2,
        deduplicatedArticles: 3,
        activeFeeds: [
          { feedId: 'feed-1', title: 'Feed One', count: 2 },
          { feedId: 'feed-2', title: 'Feed Two', count: 1 },
        ],
        allArticles: [unsavedFeed1, savedFeed1, unsavedFeed2],
        topStories: [
          {
            article: unsavedFeed1,
            reason: 'Top 1',
            relatedArticleIds: ['art-f1-unsaved'],
          },
          {
            article: savedFeed1,
            reason: 'Top saved',
            relatedArticleIds: ['art-f1-saved'],
          },
        ],
        missedStories: [
          {
            article: unsavedFeed2,
            reason: 'Missed 2',
            relatedArticleIds: ['art-f2-unsaved'],
          },
        ],
        themes: [
          {
            name: 'Mixed Theme',
            summary: 'Covers both feeds.',
            articles: [unsavedFeed1, unsavedFeed2],
          },
          {
            name: 'Feed One Only',
            summary: 'Unsaved only.',
            articles: [unsavedFeed1],
          },
        ],
        clusters: [
          {
            id: 'c1',
            representativeId: 'art-f1-unsaved',
            title: 'Cluster 1',
            articleIds: ['art-f1-unsaved', 'art-f1-saved'],
            feedIds: ['feed-1'],
            feedTitles: ['Feed One'],
          },
        ],
        briefing: {
          headline: 'Weekly Digest',
          summary: 'Summary',
          topSignal: [
            {
              article: unsavedFeed1,
              reason: 'Signal 1',
              relatedArticleIds: ['art-f1-unsaved'],
            },
          ],
          worthYourTime: [
            {
              article: savedFeed1,
              reason: 'Saved worth',
              relatedArticleIds: ['art-f1-saved'],
            },
          ],
          whatChanged: [
            {
              article: unsavedFeed2,
              reason: 'Changed 2',
              relatedArticleIds: ['art-f2-unsaved'],
            },
          ],
          uncertainty: [],
        },
        inclusionCounts: {
          windowArticles: 3,
          eligibleArticles: 3,
          excludedArticles: 0,
          excludedThumbsDown: 0,
          excludedRejected: 0,
          excludedHiddenUnread: 0,
          visibleUnread: 2,
          hiddenRead: 0,
          read: 1,
          unread: 2,
          saved: 1,
          duplicateArticles: 0,
          deduplicatedArticles: 3,
        },
      },
    });

    // 1. Clearing feed-1 drops unsaved feed-1 items while keeping saved feed-1 items
    await reconcileCachedFeed('reader', 'feed-1', { type: 'clear' });
    let digestPayload = (await getCachedDigests('reader'))[0]
      ?.payload as Record<string, unknown>;
    expect(
      (digestPayload.allArticles as Array<{ id: string }>).map((a) => a.id),
    ).toEqual(['art-f1-saved', 'art-f2-unsaved']);
    expect(digestPayload.activeFeeds).toEqual([
      { feedId: 'feed-1', title: 'Feed One', count: 1 },
      { feedId: 'feed-2', title: 'Feed Two', count: 1 },
    ]);
    expect(
      (digestPayload.themes as Array<{ name: string }>).map((t) => t.name),
    ).toEqual(['Mixed Theme']);

    // 2. Renaming feed-1 updates feed_title and activeFeeds
    await reconcileCachedFeed('reader', 'feed-1', {
      type: 'update',
      enabled: true,
      title: 'Feed One Renamed',
    });
    digestPayload = (await getCachedDigests('reader'))[0]?.payload as Record<
      string,
      unknown
    >;
    expect(digestPayload.activeFeeds).toContainEqual({
      feedId: 'feed-1',
      title: 'Feed One Renamed',
      count: 1,
    });

    // 3. Disabling feed-1 removes feed-1 from cached digests
    await reconcileCachedFeed('reader', 'feed-1', {
      type: 'update',
      enabled: false,
    });
    digestPayload = (await getCachedDigests('reader'))[0]?.payload as Record<
      string,
      unknown
    >;
    expect(
      (digestPayload.allArticles as Array<{ id: string }>).map((a) => a.id),
    ).toEqual(['art-f2-unsaved']);
    expect(digestPayload.activeFeeds).toEqual([
      { feedId: 'feed-2', title: 'Feed Two', count: 1 },
    ]);

    // 4. Deleting feed-2 removes the remaining article and prunes the empty digest
    await reconcileCachedFeed('reader', 'feed-2', { type: 'delete' });
    expect(await getCachedArticles('reader')).toMatchObject([
      { id: 'art-f1-saved', saved: true },
    ]);
    expect(await getCachedDigests('reader')).toEqual([]);
  });

  it('caps IndexedDB digest payload.allArticles to 60 ranked items plus story and theme IDs with clipped summaries without mutating online payload', async () => {
    const longSummary = 'Detailed paragraph content. '.repeat(40);
    const onlineArticles = Array.from({ length: 95 }, (_, index) => ({
      id: `art-${index + 1}`,
      url: `https://example.com/art-${index + 1}`,
      title: `Article ${index + 1}`,
      summary: longSummary,
      content: '<p>Large full body that should not bloat digest store</p>',
      rank_score: 100 - index,
      heuristic_score: 100 - index,
      combined_score: 100 - index,
    }));

    const onlinePayload = {
      headline: 'Bounded Offline Payload Briefing',
      summary: 'Concise summary.',
      windowDays: 7,
      totalArticles: 95,
      aiEnabled: true,
      aiGenerated: true,
      synthesisStatus: 'ai',
      topStories: [
        {
          article: onlineArticles[80], // art-81 (outside top 60)
          reason: 'Referenced in topStories.',
          status: 'new',
          sourceCount: 1,
          relatedArticleIds: ['art-81', 'art-90'],
        },
      ],
      missedStories: [],
      briefing: {
        headline: 'Bounded Offline Payload Briefing',
        summary: 'Concise summary.',
        topSignal: [
          {
            article: onlineArticles[80],
            reason: 'Referenced in topSignal.',
            status: 'new',
            sourceCount: 1,
            relatedArticleIds: ['art-81'],
          },
        ],
        worthYourTime: [
          {
            article: onlineArticles[85], // art-86 (outside top 60)
            reason: 'Referenced in worthYourTime.',
            status: 'ongoing',
            sourceCount: 1,
            relatedArticleIds: ['art-86'],
          },
        ],
        whatChanged: [],
        uncertainty: [],
      },
      themes: [
        {
          name: 'Deep Coverage',
          summary: 'Theme spanning tail article.',
          articles: [onlineArticles[0], onlineArticles[92]], // art-93 (outside top 60)
        },
      ],
      allArticles: onlineArticles,
    };

    await cacheDigest('reader', {
      id: 'briefing-7-bounded',
      generatedAt: 5000,
      payload: onlinePayload as unknown as OfflineJsonValue,
    });

    // Online object stays completely untouched
    expect(onlinePayload.allArticles).toHaveLength(95);
    expect(onlinePayload.allArticles[0]?.summary).toBe(longSummary);

    const [cached] = await getCachedDigests('reader');
    const storedPayload = cached.payload as {
      allArticles: Array<{
        id: string;
        summary: string | null;
        content?: string;
      }>;
      topStories: Array<{
        article: { summary: string | null; content?: string };
      }>;
      themes: Array<{
        articles: Array<{ summary: string | null; content?: string }>;
      }>;
    };

    // 60 top ranked (art-1..art-60) + 4 referenced story/cluster/theme items outside top 60 (art-81, art-86, art-90, art-93) = 64
    expect(storedPayload.allArticles).toHaveLength(64);
    const storedIds = new Set(storedPayload.allArticles.map((item) => item.id));
    expect(storedIds.has('art-1')).toBe(true);
    expect(storedIds.has('art-60')).toBe(true);
    expect(storedIds.has('art-61')).toBe(false);
    expect(storedIds.has('art-90')).toBe(true); // clustered sibling from topStories[0].relatedArticleIds is retained
    expect(storedIds.has('art-95')).toBe(false);
    expect(storedIds.has('art-81')).toBe(true);
    expect(storedIds.has('art-86')).toBe(true);
    expect(storedIds.has('art-93')).toBe(true);

    for (const item of storedPayload.allArticles) {
      expect((item.summary ?? '').length).toBeLessThanOrEqual(300);
      expect(item.content).toBeUndefined();
    }
    expect(
      (storedPayload.topStories[0]?.article.summary ?? '').length,
    ).toBeLessThanOrEqual(300);
    expect(storedPayload.topStories[0]?.article.content).toBeUndefined();
    expect(
      (storedPayload.themes[0]?.articles[1]?.summary ?? '').length,
    ).toBeLessThanOrEqual(300);
  });

  it('compares online saves and snapshots in the server revision domain and clears reader session state on user switch', async () => {
    await cacheArticles('reader', [
      {
        id: 'skewed-save',
        url: 'https://example.com/skewed-save',
        title: 'Skewed Save',
        content: '<p>Full body preserved across skewed clocks</p>',
        saved: true,
      },
    ]);

    const finishSave = beginOnlineSave('reader', 'skewed-save');
    // Commit at serverRevision 42 while client wall clock is behind server snapshotAt
    finishSave({ committed: true, serverRevision: 42 });

    // Stale server snapshot (snapshotRevision: 41) with a far-future wall clock must NOT evict `skewed-save`
    await cacheSavedArticles(
      'reader',
      [
        {
          id: 'existing-bm',
          url: 'https://example.com/existing-bm',
          title: 'Existing',
          saved: true,
        },
      ],
      { snapshotAt: Date.now() + 86_400_000, snapshotRevision: 41 },
    );

    const protectedSaved = await getCachedSavedArticles('reader');
    expect(new Set(protectedSaved.map((a) => a.id))).toEqual(
      new Set(['skewed-save', 'existing-bm']),
    );
    expect(protectedSaved.find((a) => a.id === 'skewed-save')?.content).toBe(
      '<p>Full body preserved across skewed clocks</p>',
    );

    // Authoritative offline sync at serverRevision 43 (>= 42) retires the settled save marker cleanly
    await refreshOfflineArticleBodies('reader', async () =>
      Response.json({
        serverRevision: 43,
        articles: [],
        savedArticles: [
          {
            id: 'existing-bm',
            url: 'https://example.com/existing-bm',
            title: 'Existing',
            saved: true,
          },
        ],
      }),
    );
    expect((await getCachedSavedArticles('reader')).map((a) => a.id)).toEqual([
      'existing-bm',
    ]);

    // Switching offline user scope clears reader queue and session snapshots
    const sessionEntries = new Map<string, string>([
      [
        'feed-me-maybe:reader-queue',
        '{"ids":["existing-bm"],"source":"/saved","scope":"reader"}',
      ],
      ['feed-me-maybe:recovery-snapshot:/recovery?kind=hidden', '{"items":[]}'],
      ['keep:other', '1'],
    ]);
    vi.stubGlobal('sessionStorage', {
      get length() {
        return sessionEntries.size;
      },
      key(index: number) {
        return [...sessionEntries.keys()][index] ?? null;
      },
      removeItem(key: string) {
        sessionEntries.delete(key);
      },
    });

    await activateOfflineUser('reader');
    expect(sessionEntries.has('feed-me-maybe:reader-queue')).toBe(true);

    await activateOfflineUser('other-reader');
    expect([...sessionEntries.keys()]).toEqual(['keep:other']);
    await clearOfflinePrivateData();
    vi.unstubAllGlobals();
  });

  it('ignores synthetic fallback snapshots and preserves saved bookmarks on partial or paginated refreshes', async () => {
    await cacheOfflineSnapshot('reader', {
      snapshotAt: 1_700_000_000_000,
      articles: [
        {
          id: 'inbox-1',
          url: 'https://example.com/inbox-1',
          title: 'Inbox 1',
          read: false,
        },
      ],
      savedArticles: [
        {
          id: 'saved-page-1',
          url: 'https://example.com/saved-1',
          title: 'Saved Page 1',
          saved: true,
          saved_at: 2_000,
        },
        {
          id: 'saved-page-2',
          url: 'https://example.com/saved-2',
          title: 'Saved Page 2',
          saved: true,
          saved_at: 1_000,
        },
      ],
    });

    // Synthetic fallback snapshots must never overwrite IndexedDB shelves
    await cacheOfflineSnapshot('reader', {
      offlineFallback: true,
      snapshotAt: 0,
      articles: [],
      savedArticles: [],
    });
    await cacheOfflineSnapshot('reader', {
      sessionId: 'offline',
      articles: [],
      savedArticles: [],
    });
    await expect(
      refreshOfflineArticleBodies('reader', async () =>
        Response.json({
          offlineFallback: true,
          snapshotAt: 0,
          articles: [],
          savedArticles: [],
        }),
      ),
    ).resolves.toBe(false);

    expect((await getCachedSavedArticles('reader')).map((a) => a.id)).toEqual([
      'saved-page-1',
      'saved-page-2',
    ]);

    // Partial snapshot omitting savedArticles preserves existing saved bookmarks
    await cacheOfflineSnapshot('reader', {
      snapshotAt: 1_700_000_010_000,
      articles: [
        {
          id: 'inbox-2',
          url: 'https://example.com/inbox-2',
          title: 'Inbox 2',
          read: false,
        },
      ],
    });
    expect((await getCachedSavedArticles('reader')).map((a) => a.id)).toEqual([
      'saved-page-1',
      'saved-page-2',
    ]);

    // Paginated /saved page 1 slice (hasMore: true / totalPages: 2) keeps bookmarks from page 2
    await cacheSavedArticles(
      'reader',
      [
        {
          id: 'saved-page-1',
          url: 'https://example.com/saved-1',
          title: 'Saved Page 1',
          saved: true,
        },
      ],
      {
        snapshotAt: 1_700_000_020_000,
        page: 1,
        totalPages: 2,
        hasMore: true,
      },
    );
    expect((await getCachedSavedArticles('reader')).map((a) => a.id)).toEqual([
      'saved-page-1',
      'saved-page-2',
    ]);
  });

  it('preserves pending-save and local_only bookmarks across snapshot replacements and caps without spilling evicted saves into recent', async () => {
    const localBookmark: CachedArticle = {
      ...cachedArticle('local-only-save', 100),
      published_at: 2_000,
      local_only: true,
    };
    const pendingBookmark: CachedArticle = {
      ...cachedArticle('queued-save', 90),
      published_at: 1_000,
    };
    memory.stores.get('articles')!.set(localBookmark.key, localBookmark);
    memory.stores.get('articles')!.set(pendingBookmark.key, pendingBookmark);

    const saveMutation: OfflineMutation = {
      id: 'mut-save',
      idempotencyKey: 'idem-save',
      scope: 'reader',
      articleId: 'queued-save',
      type: 'save',
      dedupeKey: 'queued-save:save',
      sequence: 1,
      queuedAt: 90,
      attempts: 0,
      nextAttemptAt: 90,
      state: 'pending',
    };
    const unsaveMutation: OfflineMutation = {
      id: 'mut-unsave',
      idempotencyKey: 'idem-unsave',
      scope: 'reader',
      articleId: 'server-unsaved-offline',
      type: 'unsave',
      dedupeKey: 'server-unsaved-offline:save',
      sequence: 2,
      queuedAt: 95,
      attempts: 0,
      nextAttemptAt: 95,
      state: 'pending',
    };
    memory.stores.get('outbox')!.set(saveMutation.id, saveMutation);
    memory.stores.get('outbox')!.set(unsaveMutation.id, unsaveMutation);

    // Full snapshot omits both protected saves and still lists server-unsaved-offline
    await cacheOfflineSnapshot(
      'reader',
      {
        snapshotAt: 1_700_000_050_000,
        articles: [],
        savedArticles: [
          {
            id: 'server-save-1',
            url: 'https://example.com/s1',
            title: 'Server Save 1',
            saved: true,
            published_at: 500,
          },
          {
            id: 'server-save-2',
            url: 'https://example.com/s2',
            title: 'Server Save 2',
            saved: true,
            published_at: 400,
          },
          {
            id: 'server-unsaved-offline',
            url: 'https://example.com/s3',
            title: 'Server Unsaved Offline',
            saved: true,
            published_at: 300,
          },
        ],
      },
      { savedArticles: 2, articles: 5 },
    );

    // Protected saves win the 2-slot saved cap; evicted server-save-1/2 and unsaved server-unsaved-offline do NOT leak into recent articles
    const allCached = await getCachedArticles('reader');
    expect(allCached.map((a) => a.id)).toEqual([
      'local-only-save',
      'queued-save',
    ]);

    const protectedState = await getProtectedSavedState('reader');
    expect(protectedState.protectedSavedArticles.map((a) => a.id)).toEqual([
      'local-only-save',
      'queued-save',
    ]);
    expect(protectedState.pendingUnsaveIds).toEqual(['server-unsaved-offline']);

    // Feed clear preserves protected saved bookmarks, while feed delete purges target feed items
    localBookmark.feed_id = 'feed-del';
    memory.stores.get('articles')!.set(localBookmark.key, localBookmark);
    await reconcileCachedFeed('reader', 'feed-del', { type: 'clear' });
    expect((await getCachedSavedArticles('reader')).map((a) => a.id)).toContain(
      'local-only-save',
    );
    await reconcileCachedFeed('reader', 'feed-del', { type: 'delete' });
    expect(
      (await getCachedSavedArticles('reader')).map((a) => a.id),
    ).not.toContain('local-only-save');
  });

  it('protects cached crawled bodies against feed teaser regressions while accepting shorter CSS-selector crawled replacements and coalescing debounced body refreshes', async () => {
    const {
      cancelScheduledOfflineArticleBodyRefresh,
      scheduleOfflineArticleBodyRefresh,
    } = await import('./store');
    vi.useFakeTimers();
    try {
      const crawledFullBody =
        '<article><p>Publisher crawled full text with complete paragraphs that must survive subsequent feed snapshots.</p></article>';
      await cacheArticles('reader', [
        {
          ...cachedArticle('art-crawled-guard', 1000),
          content: crawledFullBody,
          body_origin: 'crawled',
        },
      ]);

      // Routine feed snapshot carrying a shorter or even noisy non-crawled body must NOT overwrite cached crawled text
      await cacheArticles('reader', [
        {
          ...cachedArticle('art-crawled-guard', 2000),
          content: '<p>Short feed summary teaser on repoll.</p>',
          body_origin: 'summary',
        },
      ]);
      expect((await getCachedArticles('reader'))[0]).toMatchObject({
        id: 'art-crawled-guard',
        content: crawledFullBody,
      });

      // Authoritative shorter CSS-selector extraction (body_origin === 'crawled') DOES replace a longer noisy body (#170)
      const cleanSelectorBody =
        '<p>Clean CSS-selector extracted prose without boilerplate.</p>';
      await cacheSavedArticles('reader', [
        {
          ...cachedArticle('art-crawled-guard', 3000),
          saved: true,
          content: cleanSelectorBody,
          body_origin: 'crawled',
        },
      ]);
      expect((await getCachedSavedArticles('reader'))[0]).toMatchObject({
        id: 'art-crawled-guard',
        content: cleanSelectorBody,
        body_origin: 'crawled',
      });

      // Debounced scheduleOfflineArticleBodyRefresh coalesces rapid SSE bursts into a single fetch
      let resolveFirstFetch: ((res: Response) => void) | null = null;
      const fetchMock = vi
        .fn<typeof fetch>()
        .mockImplementationOnce(
          () =>
            new Promise<Response>((resolve) => {
              resolveFirstFetch = resolve;
            }),
        )
        .mockResolvedValueOnce(
          Response.json({
            articles: [
              {
                ...cachedArticle('art-crawled-guard', 4000),
                saved: true,
                content:
                  '<p>Refreshed full crawled article body after SSE reconnect.</p>',
                body_origin: 'crawled',
              },
            ],
            savedArticles: [
              {
                ...cachedArticle('art-crawled-guard', 4000),
                saved: true,
                content:
                  '<p>Refreshed full crawled article body after SSE reconnect.</p>',
                body_origin: 'crawled',
              },
            ],
          }),
        );

      scheduleOfflineArticleBodyRefresh('reader', {
        delayMs: 200,
        fetchImpl: fetchMock,
      });
      scheduleOfflineArticleBodyRefresh('reader', {
        delayMs: 200,
        fetchImpl: fetchMock,
      });
      await vi.advanceTimersByTimeAsync(200);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // Trigger another refresh while first fetch is still in flight -> schedules a single trailing refresh
      scheduleOfflineArticleBodyRefresh('reader', {
        delayMs: 200,
        fetchImpl: fetchMock,
      });
      resolveFirstFetch!(
        Response.json({
          articles: [],
          savedArticles: [],
        }),
      );
      await vi.advanceTimersByTimeAsync(250);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect((await getCachedSavedArticles('reader'))[0]?.content).toContain(
        'Refreshed full crawled article body after SSE reconnect.',
      );
    } finally {
      cancelScheduledOfflineArticleBodyRefresh();
      vi.useRealTimers();
    }
  });

  it('reconciles category renames and triggers background article body refresh when resuming paused feeds online', async () => {
    await cacheArticles('reader', [
      {
        id: 'art-tech-1',
        feed_id: 'feed-tech',
        feed_category: 'Tech',
        feed_enabled: true,
        url: 'https://example.com/tech-1',
        title: 'Tech Story',
        saved: false,
      },
      {
        id: 'art-tech-saved',
        feed_id: 'feed-tech',
        feed_category: 'Tech',
        feed_enabled: true,
        url: 'https://example.com/tech-saved',
        title: 'Saved Tech Story',
        saved: true,
      },
    ]);

    // Rename category in IndexedDB
    await syncOfflineFeedAction('reader', ['feed-tech'], {
      type: 'update',
      category: 'Engineering',
    });
    let cached = await getCachedArticles('reader');
    expect(cached.map((a) => [a.id, a.feed_category])).toEqual([
      ['art-tech-1', 'Engineering'],
      ['art-tech-saved', 'Engineering'],
    ]);

    // Pausing removes unsaved articles while keeping saved articles marked disabled
    await syncOfflineFeedAction('reader', 'feed-tech', {
      type: 'update',
      enabled: false,
    });
    cached = await getCachedArticles('reader');
    expect(cached).toHaveLength(1);
    expect(cached[0]).toMatchObject({
      id: 'art-tech-saved',
      feed_enabled: false,
      feed_category: 'Engineering',
    });

    // Resuming online refreshes offline article bodies in the background
    let resolveFetch!: () => void;
    const fetchedPromise = new Promise<void>((resolve) => {
      resolveFetch = resolve;
    });
    const fetchMock = vi.fn(async () => {
      resolveFetch();
      return Response.json({
        articles: [
          {
            id: 'art-resumed',
            feed_id: 'feed-tech',
            feed_category: 'Engineering',
            feed_enabled: true,
            url: 'https://example.com/resumed',
            title: 'Resumed Engineering Story',
          },
        ],
        savedArticles: [
          {
            id: 'art-tech-saved',
            feed_id: 'feed-tech',
            feed_category: 'Engineering',
            feed_enabled: true,
            url: 'https://example.com/tech-saved',
            title: 'Saved Tech Story',
            saved: true,
          },
        ],
      });
    });

    await syncOfflineFeedAction(
      'reader',
      'feed-tech',
      { type: 'update', enabled: true },
      { resumed: true, fetchImpl: fetchMock as unknown as typeof fetch },
    );
    await fetchedPromise;
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const refreshed = await getCachedArticles('reader');
    expect(refreshed.map((a) => a.id).sort()).toEqual([
      'art-resumed',
      'art-tech-saved',
    ]);
  });

  it('reconciles batch enable, disable, set_category, and delete across multiple feeds in a single replaceRecords pass', async () => {
    await cacheArticles('reader', [
      {
        id: 'f1-unread',
        feed_id: 'feed-1',
        feed_category: 'Old',
        feed_enabled: true,
        url: 'https://example.com/f1-unread',
        title: 'F1 Unread',
        read: false,
        saved: false,
      },
      {
        id: 'f1-saved',
        feed_id: 'feed-1',
        feed_category: 'Old',
        feed_enabled: true,
        url: 'https://example.com/f1-saved',
        title: 'F1 Saved',
        read: false,
        saved: true,
      },
      {
        id: 'f2-unread',
        feed_id: 'feed-2',
        feed_category: 'Old',
        feed_enabled: true,
        url: 'https://example.com/f2-unread',
        title: 'F2 Unread',
        read: false,
        saved: false,
      },
      {
        id: 'f3-untouched',
        feed_id: 'feed-3',
        feed_category: 'Keep',
        feed_enabled: true,
        url: 'https://example.com/f3',
        title: 'F3 Untouched',
        read: false,
        saved: false,
      },
    ]);

    const replaceSpy = vi.spyOn(memory, 'replaceRecords');
    try {
      // 1. Category-only update preserves feed_enabled and unsaved items in 1 pass
      replaceSpy.mockClear();
      await reconcileCachedFeeds('reader', ['feed-1', 'feed-2'], {
        type: 'update',
        category: 'Security',
      });
      expect(replaceSpy).toHaveBeenCalledTimes(1);
      const afterCategory = await getCachedArticles('reader');
      expect(afterCategory.map((a) => a.id).sort()).toEqual([
        'f1-saved',
        'f1-unread',
        'f2-unread',
        'f3-untouched',
      ]);
      expect(
        afterCategory.find((a) => a.id === 'f1-unread')?.feed_category,
      ).toBe('Security');
      expect(
        afterCategory.find((a) => a.id === 'f2-unread')?.feed_category,
      ).toBe('Security');
      expect(
        afterCategory.find((a) => a.id === 'f1-unread')?.feed_enabled,
      ).toBe(true);
      expect(
        afterCategory.find((a) => a.id === 'f3-untouched')?.feed_category,
      ).toBe('Keep');

      // 2. Batch disable drops unsaved items across target feeds while preserving saved items in 1 pass
      replaceSpy.mockClear();
      await reconcileCachedFeeds('reader', ['feed-1', 'feed-2'], {
        type: 'update',
        enabled: false,
      });
      expect(replaceSpy).toHaveBeenCalledTimes(1);
      const afterDisable = await getCachedArticles('reader');
      expect(afterDisable.map((a) => a.id).sort()).toEqual([
        'f1-saved',
        'f3-untouched',
      ]);
      expect(afterDisable.find((a) => a.id === 'f1-saved')?.feed_enabled).toBe(
        false,
      );

      // 3. Batch enable marks remaining target items enabled in 1 pass
      replaceSpy.mockClear();
      await reconcileCachedFeeds('reader', ['feed-1', 'feed-2'], {
        type: 'update',
        enabled: true,
      });
      expect(replaceSpy).toHaveBeenCalledTimes(1);
      expect(
        (await getCachedArticles('reader')).find((a) => a.id === 'f1-saved')
          ?.feed_enabled,
      ).toBe(true);

      // 4. Batch delete purges all target feed items (including saved) in 1 pass
      replaceSpy.mockClear();
      await reconcileCachedFeeds('reader', ['feed-1', 'feed-2'], {
        type: 'delete',
      });
      expect(replaceSpy).toHaveBeenCalledTimes(1);
      expect((await getCachedArticles('reader')).map((a) => a.id)).toEqual([
        'f3-untouched',
      ]);
    } finally {
      replaceSpy.mockRestore();
    }
  });

  it('triggers background refreshOfflineArticleBodies when resuming paused feeds online', async () => {
    vi.stubGlobal('navigator', { onLine: true });
    try {
      const fetchImpl = vi.fn(async () =>
        Response.json({
          articles: [
            {
              id: 'resumed-story',
              feed_id: 'feed-paused',
              feed_category: 'Tech',
              url: 'https://example.com/resumed',
              title: 'Resumed Story',
              read: false,
            },
          ],
          savedArticles: [],
        }),
      );

      await syncOfflineFeedAction(
        'reader',
        ['feed-paused'],
        { type: 'update', enabled: true },
        { resumed: true, fetchImpl },
      );

      await vi.waitFor(async () => {
        expect(fetchImpl).toHaveBeenCalledTimes(1);
        const cached = await getCachedArticles('reader');
        expect(cached.map((a) => a.id)).toContain('resumed-story');
      });

      // Does not trigger snapshot fetch when resumed is false or offline
      fetchImpl.mockClear();
      await syncOfflineFeedAction(
        'reader',
        ['feed-paused'],
        { type: 'update', enabled: true },
        { resumed: false, fetchImpl },
      );
      expect(fetchImpl).not.toHaveBeenCalled();

      vi.stubGlobal('navigator', { onLine: false });
      await syncOfflineFeedAction(
        'reader',
        ['feed-paused'],
        { type: 'update', enabled: true },
        { resumed: true, fetchImpl },
      );
      expect(fetchImpl).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('reconciles heterogeneous multi-feed updates (e.g. OPML import) in one IndexedDB pass via reconcileCachedFeedUpdates and syncOfflineFeedUpdates', async () => {
    vi.stubGlobal('navigator', { onLine: true });
    const replaceSpy = vi.spyOn(memory, 'replaceRecords');
    try {
      await cacheArticles('reader', [
        {
          id: 'opml-pause-unsaved',
          feed_id: 'feed-pause',
          feed_category: 'Old',
          feed_enabled: true,
          url: 'https://example.com/pause-1',
          title: 'Pause Unsaved',
          read: false,
          saved: false,
        },
        {
          id: 'opml-pause-saved',
          feed_id: 'feed-pause',
          feed_category: 'Old',
          feed_enabled: true,
          url: 'https://example.com/pause-2',
          title: 'Pause Saved',
          read: false,
          saved: true,
        },
        {
          id: 'opml-meta-story',
          feed_id: 'feed-meta',
          feed_title: 'Old Title',
          feed_category: 'Old',
          feed_open_mode: 'app',
          feed_enabled: true,
          url: 'https://example.com/meta-1',
          title: 'Meta Story',
          read: false,
          saved: false,
        },
      ]);

      replaceSpy.mockClear();
      await reconcileCachedFeedUpdates('reader', [
        { id: 'feed-pause', enabled: false, category: 'Archive' },
        {
          id: 'feed-meta',
          enabled: true,
          title: 'Imported Title',
          category: 'Security',
          openMode: 'tab',
        },
      ]);
      expect(replaceSpy).toHaveBeenCalledTimes(1);

      const afterUpdates = await getCachedArticles('reader');
      expect(afterUpdates.map((a) => a.id).sort()).toEqual([
        'opml-meta-story',
        'opml-pause-saved',
      ]);
      expect(
        afterUpdates.find((a) => a.id === 'opml-pause-saved'),
      ).toMatchObject({
        feed_enabled: false,
        feed_category: 'Archive',
      });
      expect(
        afterUpdates.find((a) => a.id === 'opml-meta-story'),
      ).toMatchObject({
        feed_enabled: true,
        feed_title: 'Imported Title',
        feed_category: 'Security',
        feed_open_mode: 'tab',
      });

      const fetchImpl = vi.fn(async () =>
        Response.json({ articles: [], savedArticles: [] }),
      );
      await syncOfflineFeedUpdates(
        'reader',
        [{ id: 'feed-meta', category: 'Infra' }],
        { refreshBodies: true, fetchImpl },
      );
      await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));
    } finally {
      replaceSpy.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('retains a bounded 100-item recovery slice ordered by actionable reason and state_changed_at and applies batched mutations in one write', async () => {
    const { DEFAULT_OFFLINE_LIMITS } = await import('./types');
    const { applyMutationsToCachedArticles } = await import('./store');
    expect(DEFAULT_OFFLINE_LIMITS.recoveryArticles).toBe(100);

    const recoveryInput = Array.from({ length: 120 }, (_, index) => ({
      id: `rec-${String(index + 1).padStart(3, '0')}`,
      url: `https://example.com/rec-${index + 1}`,
      title: `Recovery ${index + 1}`,
      hidden: true,
      hide_reason: (index < 15 ? 'hide_on_open' : 'preference_model') as
        'hide_on_open' | 'preference_model',
      state_changed_at: 10_000 + index,
      published_at: 1_000,
    }));

    await refreshOfflineArticleBodies('reader', async () =>
      Response.json({
        articles: [],
        savedArticles: [],
        recoveryArticles: recoveryInput,
      }),
    );

    const cached = await getCachedArticles('reader');
    expect(cached).toHaveLength(100);
    // All 105 actionable preference_model items take priority over hide_on_open, keeping the newest 100 (rec-021..rec-120)
    expect(cached.some((item) => item.hide_reason === 'hide_on_open')).toBe(
      false,
    );
    expect(cached.some((item) => item.id === 'rec-120')).toBe(true);
    expect(cached.some((item) => item.id === 'rec-021')).toBe(true);
    expect(cached.some((item) => item.id === 'rec-020')).toBe(false);

    const putSpy = vi.spyOn(memory, 'putRecords');
    try {
      await applyMutationsToCachedArticles('reader', [
        { articleId: 'rec-120', type: 'restore' },
        { articleId: 'rec-119', type: 'restore' },
      ]);
      expect(putSpy).toHaveBeenCalledTimes(1);
      expect(putSpy.mock.calls[0][1]).toHaveLength(2);
    } finally {
      putSpy.mockRestore();
    }

    const afterBatch = await getCachedArticles('reader');
    expect(afterBatch.find((item) => item.id === 'rec-120')).toMatchObject({
      hidden: false,
      hide_reason: null,
    });
    expect(afterBatch.find((item) => item.id === 'rec-119')).toMatchObject({
      hidden: false,
      hide_reason: null,
    });
  });

  it('handles restoring across the 100-item cached recovery boundary with online page refill, Undo hide_reason fidelity, and offline outbox intent', async () => {
    const { applyMutationsToCachedArticles, cacheOfflineSnapshot } =
      await import('./store');
    const { projectOfflineRecovery, toOfflineCacheArticle } =
      await import('#lib/client/recovery.ts');

    const reasonForIndex = (
      index: number,
    ): 'preference_model' | 'manual_hide' | 'rejected' => {
      if (index % 3 === 1) return 'preference_model';
      if (index % 3 === 2) return 'manual_hide';
      return 'rejected';
    };

    // Build a 130-item recovery corpus (ordered newest first: bnd-001 .. bnd-130)
    // Pages of 50: Page 1 = bnd-001..bnd-050, Page 2 = bnd-051..bnd-100 (cached boundary), Page 3 = bnd-101..bnd-130 (initially uncached!)
    const allRecoveryItems = Array.from({ length: 130 }, (_, idx) => {
      const n = idx + 1;
      const id = `bnd-${String(n).padStart(3, '0')}`;
      const reason = reasonForIndex(n);
      const isRejected = reason === 'rejected';
      return {
        id,
        url: `https://example.com/${id}`,
        title: `Boundary Item ${id}`,
        feed_id: n % 2 === 0 ? 'feed-a' : 'feed-b',
        feed_title: n % 2 === 0 ? 'Feed Alpha' : 'Feed Beta',
        feed_enabled: n % 2 === 0,
        read: false,
        saved: false,
        hidden: !isRejected,
        rejected: isRejected,
        thumbs_down: false, // standalone rejected=true with thumbs_down=false
        hide_reason: reason,
        state_changed_at: 500_000 - n * 100,
      };
    });

    const unreadFeedItems = Array.from({ length: 150 }, (_, idx) => ({
      id: `unread-${String(idx + 1).padStart(3, '0')}`,
      url: `https://example.com/u-${idx + 1}`,
      title: `Unread ${idx + 1}`,
      feed_id: 'feed-a',
      feed_title: 'Feed Alpha',
      feed_enabled: true,
      read: false,
      saved: false,
      hidden: false,
      rejected: false,
      thumbs_down: false,
      hide_reason: null,
      offline_rank_score: 1_000 - idx,
    }));

    // Initial background snapshot caches 150 unread + first 100 recovery items (bnd-001..bnd-100)
    await cacheOfflineSnapshot('reader', {
      articles: unreadFeedItems,
      savedArticles: [],
      recoveryArticles: allRecoveryItems.slice(0, 100),
    });

    const initialCached = await getCachedArticles('reader');
    expect(initialCached.some((item) => item.id === 'bnd-100')).toBe(true);
    expect(initialCached.some((item) => item.id === 'bnd-101')).toBe(false);

    // 1. Online cross-boundary restore: user pages across Page 2 & Page 3, selects bnd-076..bnd-115 (25 cached + 15 uncached),
    //    restores them online (await applyMutationsToCachedArticles), and auto-refill caches remaining Page 3 items (bnd-116..bnd-130).
    const crossBoundaryIds = allRecoveryItems
      .slice(75, 115)
      .map((item) => item.id);
    await applyMutationsToCachedArticles(
      'reader',
      crossBoundaryIds.map((articleId) => ({
        articleId,
        type: 'restore' as const,
      })),
    );
    await cacheArticles('reader', allRecoveryItems.slice(115, 130));

    const afterOnlineRestore = await getCachedArticles('reader');
    const projectedAfterRestore = projectOfflineRecovery(afterOnlineRestore, {
      reason: 'actionable',
      feedId: '',
      appliedQuery: '',
    });
    // Remaining recovery items in IndexedDB are bnd-001..bnd-075 (75 items) + refilled bnd-116..bnd-130 (15 items) = 90 items!
    expect(projectedAfterRestore.articles).toHaveLength(90);
    expect(
      projectedAfterRestore.articles.some((item) => item.id === 'bnd-076'),
    ).toBe(false);
    expect(
      projectedAfterRestore.articles.some((item) => item.id === 'bnd-100'),
    ).toBe(false);
    expect(
      projectedAfterRestore.articles.some((item) => item.id === 'bnd-116'),
    ).toBe(true);
    expect(
      projectedAfterRestore.articles.some((item) => item.id === 'bnd-130'),
    ).toBe(true);

    // Verify hide_reason fidelity on refilled items from Page 3 (including standalone rejected with thumbs_down=false)
    expect(
      projectedAfterRestore.articles.find((item) => item.id === 'bnd-118'),
    ).toMatchObject({
      hideReason: 'preference_model',
      stateChangedAt: 500_000 - 118 * 100,
    });
    expect(
      projectedAfterRestore.articles.find((item) => item.id === 'bnd-119'),
    ).toMatchObject({
      hideReason: 'manual_hide',
      stateChangedAt: 500_000 - 119 * 100,
    });
    expect(
      projectedAfterRestore.articles.find((item) => item.id === 'bnd-120'),
    ).toMatchObject({
      rejected: true,
      thumbsDown: false,
      hideReason: 'rejected',
      stateChangedAt: 500_000 - 120 * 100,
    });

    // 2. Undo of the cross-boundary restore re-caches snapshot items with exact original hide_reason and state_changed_at,
    //    and ensures undone items do NOT appear as visible unread feed items.
    const undoneSnapshot = allRecoveryItems.slice(75, 85).map((raw) =>
      toOfflineCacheArticle({
        id: raw.id,
        title: raw.title,
        url: raw.url,
        feedId: raw.feed_id,
        feedTitle: raw.feed_title,
        read: raw.read,
        saved: raw.saved,
        hidden: raw.hidden,
        rejected: raw.rejected,
        thumbsDown: raw.thumbs_down,
        hideReason: raw.hide_reason,
        stateChangedAt: raw.state_changed_at,
      }),
    );
    await cacheArticles('reader', undoneSnapshot);

    const afterUndo = await getCachedArticles('reader');
    const projectedAfterUndo = projectOfflineRecovery(afterUndo, {
      reason: 'actionable',
      feedId: '',
      appliedQuery: '',
    });
    expect(projectedAfterUndo.articles).toHaveLength(100);
    expect(
      projectedAfterUndo.articles.find((item) => item.id === 'bnd-076'),
    ).toMatchObject({
      hideReason: 'preference_model',
      stateChangedAt: 500_000 - 76 * 100,
    });
    expect(
      projectedAfterUndo.articles.find((item) => item.id === 'bnd-078'),
    ).toMatchObject({
      rejected: true,
      thumbsDown: false,
      hideReason: 'rejected',
      stateChangedAt: 500_000 - 78 * 100,
    });

    // Partial update (omitting hide_reason) preserves existing hide_reason and state_changed_at
    await cacheArticles('reader', [
      {
        id: 'bnd-076',
        url: 'https://example.com/bnd-076',
        title: 'Boundary Item bnd-076',
        read: true,
        saved: false,
        hidden: true,
      },
    ]);
    const afterPartial = await getCachedArticles('reader');
    expect(afterPartial.find((item) => item.id === 'bnd-076')).toMatchObject({
      read: true,
      hidden: true,
      hide_reason: 'preference_model',
      state_changed_at: 500_000 - 76 * 100,
    });

    // 3. Pending offline restore for a beyond-slice item (bnd-125) prevents a pre-replay snapshot from resurfacing it as hidden
    const outbox = memory.stores.get('outbox')!;
    const pendingBeyondRestore: OfflineMutation = {
      id: 'mut-beyond-restore-125',
      idempotencyKey: 'key-beyond-restore-125',
      scope: 'reader',
      articleId: 'bnd-125',
      type: 'restore',
      dedupeKey: 'bnd-125:hide',
      sequence: 99,
      queuedAt: Date.now(),
      attempts: 0,
      nextAttemptAt: Date.now(),
      state: 'pending',
    };
    outbox.set(pendingBeyondRestore.id, pendingBeyondRestore);

    await cacheOfflineSnapshot('reader', {
      articles: unreadFeedItems,
      savedArticles: [],
      recoveryArticles: [
        ...allRecoveryItems.slice(0, 75),
        ...allRecoveryItems.slice(115, 130),
      ],
    });
    const afterPreReplaySnapshot = await getCachedArticles('reader');
    const projectedWithPendingRestore = projectOfflineRecovery(
      afterPreReplaySnapshot,
      {
        reason: 'all',
        feedId: '',
        appliedQuery: '',
      },
    );
    expect(
      projectedWithPendingRestore.articles.some(
        (item) => item.id === 'bnd-125',
      ),
    ).toBe(false);
  });

  it('preserves authoritative server flags across cacheArticles, cacheSavedArticles, and cacheOfflineSnapshot when outbox entries are conflict or blocked', async () => {
    const outbox = memory.stores.get('outbox')!;
    const conflictSave: OfflineMutation = {
      id: 'mut-conflict-save',
      idempotencyKey: 'key-conflict-save',
      scope: 'reader',
      articleId: 'art-conflict',
      type: 'save',
      dedupeKey: 'art-conflict:save',
      sequence: 1,
      queuedAt: 10,
      attempts: 1,
      nextAttemptAt: 10,
      state: 'conflict',
      blockedStatus: 409,
    };
    const blockedHide: OfflineMutation = {
      id: 'mut-blocked-hide',
      idempotencyKey: 'key-blocked-hide',
      scope: 'reader',
      articleId: 'art-conflict',
      type: 'thumbs_down',
      dedupeKey: 'art-conflict:hide',
      sequence: 2,
      queuedAt: 20,
      attempts: 1,
      nextAttemptAt: 20,
      state: 'blocked',
      blockedStatus: 400,
    };
    const conflictUnsave: OfflineMutation = {
      id: 'mut-conflict-unsave',
      idempotencyKey: 'key-conflict-unsave',
      scope: 'reader',
      articleId: 'art-server-saved',
      type: 'unsave',
      dedupeKey: 'art-server-saved:save',
      sequence: 3,
      queuedAt: 30,
      attempts: 1,
      nextAttemptAt: 30,
      state: 'conflict',
      blockedStatus: 409,
    };
    const processingRead: OfflineMutation = {
      id: 'mut-processing-read',
      idempotencyKey: 'key-processing-read',
      scope: 'reader',
      articleId: 'art-server-saved',
      type: 'read',
      dedupeKey: 'art-server-saved:read',
      sequence: 4,
      queuedAt: 40,
      attempts: 0,
      nextAttemptAt: 40,
      state: 'processing',
      processingAt: 40,
    };
    outbox.set(conflictSave.id, conflictSave);
    outbox.set(blockedHide.id, blockedHide);
    outbox.set(conflictUnsave.id, conflictUnsave);
    outbox.set(processingRead.id, processingRead);

    // 1. cacheArticles preserves authoritative server flags despite conflict/blocked outbox entries
    await cacheArticles('reader', [
      {
        id: 'art-conflict',
        url: 'https://example.com/art-conflict',
        title: 'Authoritative Unsaved Visible',
        read: false,
        saved: false,
        hidden: false,
        thumbs_up: true,
        thumbs_down: false,
      },
    ]);
    expect(await getCachedArticles('reader')).toMatchObject([
      {
        id: 'art-conflict',
        read: false,
        saved: false,
        hidden: false,
        thumbs_up: true,
        thumbs_down: false,
      },
    ]);

    // 2. cacheSavedArticles drops stale optimistic save on conflict and keeps server-saved article despite conflicted unsave, while honoring processing read
    const staleOptimistic = cachedArticle('art-conflict', 50);
    memory.stores.get('articles')!.set(staleOptimistic.key, staleOptimistic);

    await cacheSavedArticles('reader', [
      {
        id: 'art-server-saved',
        url: 'https://example.com/art-server-saved',
        title: 'Server Saved',
        read: false,
        saved: true,
        hidden: false,
      },
    ]);
    expect(await getCachedSavedArticles('reader')).toMatchObject([
      {
        id: 'art-server-saved',
        saved: true,
        read: true,
        hidden: false,
      },
    ]);

    // 3. cacheOfflineSnapshot resets stale optimistic flags and omits ghost conflicted articles
    const ghostConflict: OfflineMutation = {
      id: 'mut-ghost-conflict',
      idempotencyKey: 'key-ghost-conflict',
      scope: 'reader',
      articleId: 'art-ghost',
      type: 'hide',
      dedupeKey: 'art-ghost:hide',
      sequence: 5,
      queuedAt: 50,
      attempts: 1,
      nextAttemptAt: 50,
      state: 'conflict',
      blockedStatus: 409,
    };
    outbox.set(ghostConflict.id, ghostConflict);
    const ghostCached = cachedArticle('art-ghost', 55);
    ghostCached.saved = false;
    ghostCached.hidden = true;
    memory.stores.get('articles')!.set(ghostCached.key, ghostCached);
    memory.stores.get('articles')!.set(staleOptimistic.key, staleOptimistic);

    let tickingClock = 10_000;
    const nowSpy = vi
      .spyOn(Date, 'now')
      .mockImplementation(() => ++tickingClock);
    try {
      await cacheOfflineSnapshot('reader', {
        articles: [
          {
            id: 'art-conflict',
            url: 'https://example.com/art-conflict',
            title: 'Snapshot Authoritative',
            read: false,
            hidden: false,
            thumbs_up: false,
            thumbs_down: false,
          },
        ],
        savedArticles: [],
      });
    } finally {
      nowSpy.mockRestore();
    }

    const afterSnapshot = await getCachedArticles('reader');
    expect(afterSnapshot).toMatchObject([
      {
        id: 'art-conflict',
        read: false,
        saved: false,
        hidden: false,
        thumbs_up: false,
        thumbs_down: false,
      },
      {
        id: 'art-server-saved',
        read: true,
        saved: false,
        hidden: false,
      },
    ]);
    expect(afterSnapshot[0]?.updatedAt).toBe(afterSnapshot[1]?.updatedAt);
    expect(afterSnapshot.map((item) => item.id)).not.toContain('art-ghost');
    expect(await getCachedSavedArticles('reader')).toEqual([]);
  });

  it('rejects out-of-order older snapshots and pre-logout in-flight article body refreshes', async () => {
    await cacheOfflineSnapshot('reader', {
      snapshotAt: 1_700_000_100_000,
      articles: [
        {
          id: 'newer-unread',
          url: 'https://example.com/newer-unread',
          title: 'Newer Unread',
          read: false,
        },
      ],
      savedArticles: [
        {
          id: 'newer-saved',
          url: 'https://example.com/newer-saved',
          title: 'Newer Saved',
          saved: true,
        },
      ],
    });

    // Older out-of-order snapshots must not overwrite newer IndexedDB state
    await cacheOfflineSnapshot('reader', {
      snapshotAt: 1_700_000_050_000,
      articles: [],
      savedArticles: [],
    });
    await cacheSavedArticles('reader', [], {
      snapshotAt: 1_700_000_050_000,
    });

    expect((await getCachedArticles('reader')).map((item) => item.id)).toEqual(
      expect.arrayContaining(['newer-unread', 'newer-saved']),
    );

    // Wait until the request is in flight before signing out.
    const requestStarted = Promise.withResolvers<void>();
    const pendingResponse = Promise.withResolvers<Response>();
    const delayedFetch = vi.fn<typeof fetch>(() => {
      requestStarted.resolve();
      return pendingResponse.promise;
    });

    const refreshPromise = refreshOfflineArticleBodies('reader', delayedFetch);
    await requestStarted.promise;
    await clearOfflinePrivateData();

    pendingResponse.resolve(
      Response.json({
        snapshotAt: 1_700_000_200_000,
        articles: [
          {
            id: 'stale-post-logout',
            url: 'https://example.com/stale',
            title: 'Stale Post Logout',
          },
        ],
        savedArticles: [],
      }),
    );

    expect(await refreshPromise).toBe(false);
    expect(await getCachedArticles('reader')).toEqual([]);
    expect(memory.meta.get('active-scope')).toBe('');
  });

  it('produces zero NaN sort comparisons on scoreless or scored payloads, accepts intentional heuristic updates, and preserves 1, 3, 7, 14, and 30-day windows', async () => {
    let nanComparisons = 0;
    const originalSort = Array.prototype.sort;
    const sortSpy = vi
      .spyOn(Array.prototype, 'sort')
      .mockImplementation(function <T>(
        this: T[],
        compareFn?: (a: T, b: T) => number,
      ): T[] {
        if (!compareFn) return originalSort.call(this);
        return originalSort.call(this, (a: T, b: T) => {
          const result = compareFn(a, b);
          if (Number.isNaN(result)) nanComparisons += 1;
          return result;
        });
      });

    try {
      const scorelessArticles = Array.from({ length: 68 }, (_, index) => ({
        id: `plain-${index + 1}`,
        url: `https://example.com/plain-${index + 1}`,
        title: `Plain ${index + 1}`,
        summary: `Summary ${index + 1}`,
      }));

      await cacheDigest('reader', {
        id: 'briefing-7',
        generatedAt: 1_000,
        payload: {
          headline: 'AI 7-day Briefing',
          summary: 'Grounded synthesis.',
          windowDays: 7,
          totalArticles: 68,
          aiEnabled: true,
          aiGenerated: true,
          synthesisStatus: 'ai',
          briefing: {
            headline: 'AI 7-day Briefing',
            summary: 'Grounded synthesis.',
            topSignal: [
              {
                article: scorelessArticles[0],
                reason: 'Lead clustered story.',
                status: 'ongoing',
                sourceCount: 2,
                relatedArticleIds: ['plain-1', 'plain-67'],
              },
            ],
            worthYourTime: [],
            whatChanged: [],
            uncertainty: [],
          },
          topStories: [],
          allArticles: scorelessArticles,
        } as OfflineJsonValue,
      });

      expect(nanComparisons).toBe(0);
      const initialSeven = (await getCachedDigests('reader'))[0]!;
      const initialSevenIds = new Set(
        (
          (initialSeven.payload as { allArticles: Array<{ id: string }> })
            .allArticles ?? []
        ).map((item) => item.id),
      );
      expect(initialSevenIds.has('plain-67')).toBe(true);

      for (const days of [1, 3, 14, 30]) {
        await cacheDigest('reader', {
          id: `briefing-${days}`,
          generatedAt: 1_000 + days,
          payload: {
            headline: `AI ${days}d`,
            summary: `Window ${days}`,
            windowDays: days,
            totalArticles: 5,
            aiEnabled: true,
            aiGenerated: true,
            synthesisStatus: 'ai',
            topStories: [{ article: scorelessArticles[0] }],
            allArticles: [scorelessArticles[0]],
          } as OfflineJsonValue,
        });
      }

      for (let refresh = 1; refresh <= 12; refresh += 1) {
        await cacheDigest('reader', {
          id: `briefing-7-${2_000 + refresh}`,
          generatedAt: 2_000 + refresh,
          payload: {
            headline: `AI 7d refresh ${refresh}`,
            summary: 'Updated 7d AI briefing.',
            windowDays: 7,
            totalArticles: 6,
            aiEnabled: true,
            aiGenerated: true,
            synthesisStatus: 'ai',
            topStories: [{ article: scorelessArticles[0] }],
            allArticles: [scorelessArticles[0]],
          } as OfflineJsonValue,
        });
      }

      await cacheDigest('reader', {
        id: 'briefing-7',
        generatedAt: 3_000,
        payload: {
          headline: 'Transient fallback 7d',
          summary: 'Provider rate limited.',
          windowDays: 7,
          totalArticles: 6,
          aiEnabled: true,
          aiGenerated: false,
          synthesisStatus: 'fallback',
          topStories: [{ article: scorelessArticles[0] }],
          allArticles: [scorelessArticles[0]],
        } as OfflineJsonValue,
      });

      const beforeHeuristic = await getCachedDigests('reader');
      expect(
        beforeHeuristic.find(
          (item) => (item.payload as { windowDays?: number }).windowDays === 7,
        )?.payload,
      ).toMatchObject({
        headline: 'AI 7d refresh 12',
        synthesisStatus: 'ai',
      });

      await cacheDigest('reader', {
        id: 'briefing-7',
        generatedAt: 4_000,
        payload: {
          headline: 'Intentional Heuristic 7d',
          summary: 'AI turned off intentionally.',
          windowDays: 7,
          totalArticles: 6,
          aiEnabled: false,
          aiGenerated: false,
          synthesisStatus: 'heuristic',
          topStories: [{ article: scorelessArticles[0] }],
          allArticles: [scorelessArticles[0]],
        } as OfflineJsonValue,
      });

      await cacheDigest('reader', {
        id: 'briefing-21',
        generatedAt: 5_000,
        payload: {
          headline: 'Transient Fallback 21d',
          summary: 'Rate limited 21d.',
          windowDays: 21,
          totalArticles: 4,
          aiEnabled: true,
          aiGenerated: false,
          synthesisStatus: 'fallback',
          topStories: [{ article: scorelessArticles[0] }],
          allArticles: [scorelessArticles[0]],
        } as OfflineJsonValue,
      });

      expect(nanComparisons).toBe(0);

      const finalCached = await getCachedDigests('reader');
      const windows = finalCached.map(
        (item) => (item.payload as { windowDays?: number }).windowDays,
      );
      expect(windows).toEqual(expect.arrayContaining([1, 3, 7, 14, 30, 21]));
      expect(finalCached).toHaveLength(6);
      expect(
        finalCached.find(
          (item) => (item.payload as { windowDays?: number }).windowDays === 7,
        )?.payload,
      ).toMatchObject({
        headline: 'Intentional Heuristic 7d',
        synthesisStatus: 'heuristic',
        aiEnabled: false,
      });

      const rawSorted = [
        ...(memory.stores.get('digests')!.values() as Iterable<{
          id: string;
          updatedAt: number;
          payload: { synthesisStatus?: string };
        }>),
      ].sort((left, right) => right.updatedAt - left.updatedAt);
      expect(rawSorted.at(-1)?.payload.synthesisStatus).toBe('fallback');
    } finally {
      sortSpy.mockRestore();
    }
  });

  it('sorts bounded stories by projected rank_score, retains all cluster siblings, and reconciles activeFeeds to retained counts', async () => {
    const onlineArticles = Array.from({ length: 75 }, (_, index) => {
      const rank = index + 1;
      const feedId =
        rank <= 10 ? 'feed-tail-only' : rank <= 45 ? 'feed-alpha' : 'feed-beta';
      return {
        id: `proj-${rank}`,
        feed_id: feedId,
        feed_title:
          feedId === 'feed-tail-only'
            ? 'Tail Only Feed'
            : feedId === 'feed-alpha'
              ? 'Alpha Feed'
              : 'Beta Feed',
        url: `https://example.com/proj-${rank}`,
        title: `Projected Article ${rank}`,
        published_at: 1_000 + rank,
        fetched_at: 1_000 + rank,
        read: 0,
        saved: 0,
        hidden: 0,
        rank_score: rank * 1.5,
      };
    });

    const onlinePayload = {
      headline: 'Projected Briefing',
      summary: 'Summary',
      windowDays: 7,
      totalArticles: 75,
      totalFeeds: 3,
      aiEnabled: true,
      aiGenerated: true,
      synthesisStatus: 'ai',
      activeFeeds: [
        { feedId: 'feed-alpha', title: 'Alpha Feed', count: 35 },
        { feedId: 'feed-beta', title: 'Beta Feed', count: 30 },
        { feedId: 'feed-tail-only', title: 'Tail Only Feed', count: 10 },
      ],
      topStories: [],
      missedStories: [],
      briefing: {
        headline: 'Projected Briefing',
        summary: 'Summary',
        topSignal: [
          {
            article: onlineArticles[74],
            reason: 'Clustered lead',
            status: 'ongoing',
            sourceCount: 2,
            relatedArticleIds: ['proj-75', 'proj-12'],
          },
        ],
        worthYourTime: [],
        whatChanged: [],
        uncertainty: [],
      },
      themes: [],
      allArticles: onlineArticles,
    };

    await cacheDigest('reader', {
      id: 'briefing-7-projected',
      generatedAt: 9_000,
      payload: onlinePayload as unknown as OfflineJsonValue,
    });

    expect(onlinePayload.activeFeeds).toHaveLength(3);
    expect(onlinePayload.allArticles).toHaveLength(75);

    const [cached] = await getCachedDigests('reader');
    const stored = cached.payload as {
      totalArticles: number;
      totalFeeds: number;
      activeFeeds: Array<{ feedId: string; title: string; count: number }>;
      allArticles: Array<{ id: string }>;
    };

    expect(stored.allArticles).toHaveLength(61);
    expect(stored.allArticles[0]?.id).toBe('proj-75');
    const ids = new Set(stored.allArticles.map((a) => a.id));
    expect(ids.has('proj-16')).toBe(true);
    expect(ids.has('proj-15')).toBe(false);
    expect(ids.has('proj-12')).toBe(true);
    expect(ids.has('proj-1')).toBe(false);

    expect(stored.totalArticles).toBe(75);
    expect(stored.totalFeeds).toBe(3);
    expect(stored.activeFeeds).toEqual([
      { feedId: 'feed-alpha', title: 'Alpha Feed', count: 31 },
      { feedId: 'feed-beta', title: 'Beta Feed', count: 30 },
    ]);
  });

  it('hydrates large offline snapshots (1,100+ items) with a 250-item queued bulk restore outbox in single IndexedDB transactions while enforcing bounded quotas', async () => {
    const { enqueueOfflineMutations } = await import('./outbox');
    const { projectOfflineRecovery } = await import('#lib/client/recovery.ts');

    const unreadItems = Array.from({ length: 500 }, (_, idx) => ({
      id: `lg-unread-${String(idx + 1).padStart(4, '0')}`,
      url: `https://example.com/u/${idx + 1}`,
      title: `Large Unread ${idx + 1}`,
      content: `<p>${'Paragraph '.repeat(40)}${idx + 1}</p>`,
      feed_id: 'feed-main',
      feed_title: 'Main Feed',
      feed_enabled: true,
      read: false,
      saved: false,
      hidden: false,
      offline_rank_score: 10_000 - idx,
    }));

    const savedItems = Array.from({ length: 180 }, (_, idx) => ({
      id: `lg-saved-${String(idx + 1).padStart(4, '0')}`,
      url: `https://example.com/s/${idx + 1}`,
      title: `Large Saved ${idx + 1}`,
      content: `<p>Saved body ${idx + 1}</p>`,
      feed_id: 'feed-main',
      feed_title: 'Main Feed',
      feed_enabled: true,
      read: idx % 2 === 0,
      saved: true,
      saved_at: 800_000 - idx * 10,
      hidden: false,
    }));

    const recoveryItems = Array.from({ length: 450 }, (_, idx) => {
      const n = idx + 1;
      const isOpenHide = n > 380;
      const isRejected = !isOpenHide && n % 4 === 0;
      return {
        id: `lg-rec-${String(n).padStart(4, '0')}`,
        url: `https://example.com/r/${n}`,
        title: `Large Recovery ${n}`,
        content: `<p>Recovery body ${n}</p>`,
        feed_id: 'feed-main',
        feed_title: 'Main Feed',
        feed_enabled: true,
        read: isOpenHide,
        saved: false,
        hidden: !isRejected,
        rejected: isRejected,
        thumbs_down: isRejected,
        hide_reason: isOpenHide
          ? ('hide_on_open' as const)
          : isRejected
            ? ('rejected' as const)
            : ('preference_model' as const),
        state_changed_at: 900_000 - n * 10,
      };
    });

    // Seed initial snapshot so cached entries exist before offline bulk restore
    await cacheOfflineSnapshot('reader', {
      articles: unreadItems.slice(0, 150),
      savedArticles: savedItems.slice(0, 100),
      recoveryArticles: recoveryItems.slice(0, 100),
    });

    const replaceSpy = vi.spyOn(memory, 'replaceRecords');
    const commitOutboxSpy = vi.spyOn(memory, 'commitOutboxBatch');
    try {
      // Queue a 250-item bulk restore spanning cached (lg-rec-0001..0100) and beyond-slice (lg-rec-0101..0250) items
      const bulkRestoreBatch = recoveryItems.slice(0, 250).map((item) => ({
        articleId: item.id,
        type: 'restore' as const,
      }));
      const queued = await enqueueOfflineMutations('reader', bulkRestoreBatch);
      expect(queued).toHaveLength(250);

      expect(commitOutboxSpy).toHaveBeenCalledTimes(1);
      expect(commitOutboxSpy.mock.calls[0][0]).toHaveLength(250);

      replaceSpy.mockClear();
      commitOutboxSpy.mockClear();

      // Hydrate a massive pre-replay server snapshot (1,130 incoming records while the 250 restores are still pending in outbox)
      await cacheOfflineSnapshot('reader', {
        articles: unreadItems,
        savedArticles: savedItems,
        recoveryArticles: recoveryItems,
      });

      const articleWrites = replaceSpy.mock.calls.filter(
        (call) => call[0] === 'articles',
      );
      expect(articleWrites).toHaveLength(1);

      const cached = await getCachedArticles('reader');
      // 150 top-ranked unread + 100 saved + 100 un-restored actionable recovery (lg-rec-0251..0350) = 350 bounded records
      // Note: any previously cached lg-rec-0001..0100 items now have pending restore -> unread & visible, competing by rank/recency within the 150-item unread slice without exceeding total bounded quotas!
      expect(cached.length).toBeLessThanOrEqual(350);

      const cachedSaved = await getCachedSavedArticles('reader');
      expect(cachedSaved).toHaveLength(100);

      // None of the 250 bulk-restored items resurface as hidden/rejected in offline recovery!
      const projected = projectOfflineRecovery(cached, {
        reason: 'all',
        feedId: '',
        appliedQuery: '',
      });
      expect(projected.articles).toHaveLength(100);
      expect(projected.articles[0]?.id).toBe('lg-rec-0251');
      expect(projected.articles.at(-1)?.id).toBe('lg-rec-0350');
      const restoredIdSet = new Set(bulkRestoreBatch.map((m) => m.articleId));
      expect(
        projected.articles.some((article) => restoredIdSet.has(article.id)),
      ).toBe(false);

      // Repeat identical large snapshot sync performs 0 redundant record rewrites
      replaceSpy.mockClear();
      await cacheOfflineSnapshot('reader', {
        articles: unreadItems,
        savedArticles: savedItems,
        recoveryArticles: recoveryItems,
      });
      expect(replaceSpy).toHaveBeenCalledTimes(1);
      expect(replaceSpy.mock.calls[0][1]).toHaveLength(0);
      expect(replaceSpy.mock.calls[0][2]).toHaveLength(0);
    } finally {
      replaceSpy.mockRestore();
    }
  });

  it('handles offline bulk updates across protected outbox/local-only bookmarks, recovery slice articles, category filtering, and change events', async () => {
    const { OFFLINE_ARTICLES_CHANGED_EVENT } = await import('./store');
    const dispatchedEvents: string[] = [];
    vi.stubGlobal('dispatchEvent', (event: Event) => {
      dispatchedEvents.push(event.type);
      return true;
    });
    const replaceSpy = vi.spyOn(memory, 'replaceRecords');

    try {
      const outbox = memory.stores.get('outbox')!;
      const pendingSave: OfflineMutation = {
        id: 'bulk-pending-save',
        idempotencyKey: 'key-bulk-pending-save',
        scope: 'reader',
        articleId: 'a-pending-save',
        type: 'save',
        dedupeKey: 'a-pending-save:save',
        sequence: 1,
        queuedAt: 100,
        attempts: 0,
        nextAttemptAt: 100,
        state: 'pending',
      };
      const authBlockedSave: OfflineMutation = {
        id: 'bulk-auth-blocked-save',
        idempotencyKey: 'key-bulk-auth-blocked-save',
        scope: 'reader',
        articleId: 'b-auth-blocked-save',
        type: 'save',
        dedupeKey: 'b-auth-blocked-save:save',
        sequence: 2,
        queuedAt: 110,
        attempts: 1,
        nextAttemptAt: 110,
        state: 'blocked',
        blockedStatus: 401,
      };
      const conflictSave: OfflineMutation = {
        id: 'bulk-conflict-save',
        idempotencyKey: 'key-bulk-conflict-save',
        scope: 'reader',
        articleId: 'a-conflict-save',
        type: 'save',
        dedupeKey: 'a-conflict-save:save',
        sequence: 3,
        queuedAt: 120,
        attempts: 1,
        nextAttemptAt: 120,
        state: 'conflict',
        blockedStatus: 409,
      };
      const permanentBlockedSave: OfflineMutation = {
        id: 'bulk-400-blocked-save',
        idempotencyKey: 'key-bulk-400-blocked-save',
        scope: 'reader',
        articleId: 'b-bad-blocked-save',
        type: 'save',
        dedupeKey: 'b-bad-blocked-save:save',
        sequence: 4,
        queuedAt: 130,
        attempts: 1,
        nextAttemptAt: 130,
        state: 'blocked',
        blockedStatus: 400,
      };
      outbox.set(pendingSave.id, pendingSave);
      outbox.set(authBlockedSave.id, authBlockedSave);
      outbox.set(conflictSave.id, conflictSave);
      outbox.set(permanentBlockedSave.id, permanentBlockedSave);

      await cacheOfflineSnapshot('reader', {
        articles: [
          {
            id: 'a-unsaved',
            feed_id: 'feed-a',
            feed_title: 'Feed A',
            feed_category: 'General',
            feed_enabled: true,
            url: 'https://example.com/a-unsaved',
            title: 'A Unsaved',
            read: false,
            saved: false,
          },
          {
            id: 'a-pending-save',
            feed_id: 'feed-a',
            feed_title: 'Feed A',
            feed_category: 'General',
            feed_enabled: true,
            url: 'https://example.com/a-pending-save',
            title: 'A Pending Save',
            read: false,
            saved: false,
          },
          {
            id: 'a-conflict-save',
            feed_id: 'feed-a',
            feed_title: 'Feed A',
            feed_category: 'General',
            feed_enabled: true,
            url: 'https://example.com/a-conflict-save',
            title: 'A Conflict Save',
            read: false,
            saved: false,
          },
          {
            id: 'b-unsaved',
            feed_id: 'feed-b',
            feed_title: 'Feed B',
            feed_category: 'General',
            feed_enabled: true,
            url: 'https://example.com/b-unsaved',
            title: 'B Unsaved',
            read: false,
            saved: false,
          },
          {
            id: 'b-auth-blocked-save',
            feed_id: 'feed-b',
            feed_title: 'Feed B',
            feed_category: 'General',
            feed_enabled: true,
            url: 'https://example.com/b-auth-blocked-save',
            title: 'B 401 Blocked Save',
            read: false,
            saved: false,
          },
          {
            id: 'b-bad-blocked-save',
            feed_id: 'feed-b',
            feed_title: 'Feed B',
            feed_category: 'General',
            feed_enabled: true,
            url: 'https://example.com/b-bad-blocked-save',
            title: 'B 400 Blocked Save',
            read: false,
            saved: false,
          },
          {
            id: 'c-unsaved',
            feed_id: 'feed-c',
            feed_title: 'Feed C',
            feed_category: 'General',
            feed_enabled: true,
            url: 'https://example.com/c-unsaved',
            title: 'C Unsaved',
            read: false,
            saved: false,
          },
          {
            id: 'u-unsaved',
            feed_id: 'feed-untouched',
            feed_title: 'Untouched Feed',
            feed_category: 'Keep',
            feed_enabled: true,
            url: 'https://example.com/u-unsaved',
            title: 'Untouched Story',
            read: false,
            saved: false,
          },
        ],
        savedArticles: [
          {
            id: 'a-server-saved',
            feed_id: 'feed-a',
            feed_title: 'Feed A',
            feed_category: 'General',
            feed_enabled: true,
            url: 'https://example.com/a-server-saved',
            title: 'A Server Saved',
            read: false,
            saved: true,
          },
        ],
        recoveryArticles: [
          {
            id: 'c-recovery-pref',
            feed_id: 'feed-c',
            feed_title: 'Feed C',
            feed_category: 'General',
            feed_enabled: true,
            url: 'https://example.com/c-recovery-pref',
            title: 'C Recovery Pref',
            hidden: true,
            hide_reason: 'preference_model',
            state_changed_at: 42_000,
          },
          {
            id: 'a-recovery-saved',
            feed_id: 'feed-a',
            feed_title: 'Feed A',
            feed_category: 'General',
            feed_enabled: true,
            url: 'https://example.com/a-recovery-saved',
            title: 'A Recovery Saved',
            saved: true,
            hidden: true,
            hide_reason: 'hide_on_open',
            state_changed_at: 43_000,
          },
        ],
      });

      // Also seed a local_only saved bookmark (#142) directly in the articles store
      const localOnlyRecord = {
        ...cachedArticle('b-local-only-saved', 500),
        feed_id: 'feed-b',
        feed_title: 'Feed B',
        feed_category: 'General',
        feed_enabled: true,
        saved: true,
        local_only: true,
      };
      memory.stores.get('articles')!.set(localOnlyRecord.key, localOnlyRecord);

      // 1. Bulk heterogeneous metadata update updates recovery + active articles in 1 pass and emits 1 change event
      dispatchedEvents.length = 0;
      replaceSpy.mockClear();
      await reconcileCachedFeedUpdates('reader', [
        {
          id: 'feed-a',
          title: 'Feed A Renamed',
          category: 'Security',
          openMode: 'reader',
        },
        {
          id: 'feed-b',
          title: 'Feed B Renamed',
          category: 'Security',
          openMode: 'tab',
        },
        {
          id: 'feed-c',
          title: 'Feed C Renamed',
          category: 'Sécurité',
          openMode: 'app',
        },
      ]);
      expect(replaceSpy).toHaveBeenCalledTimes(1);
      expect(dispatchedEvents).toEqual([OFFLINE_ARTICLES_CHANGED_EVENT]);

      // Repeating identical bulk metadata update is a no-op (zero writes, zero events)
      dispatchedEvents.length = 0;
      replaceSpy.mockClear();
      await reconcileCachedFeedUpdates('reader', [
        {
          id: 'feed-a',
          title: 'Feed A Renamed',
          category: 'Security',
          openMode: 'reader',
        },
      ]);
      expect(replaceSpy).toHaveBeenCalledWith('articles', [], []);
      expect(dispatchedEvents).toEqual([]);

      // Verify recovery slice metadata was preserved across bulk update and category filter works
      const securityFiltered = await getCachedArticles('reader', {
        unreadOnly: true,
        visibleOnly: true,
        category: '  SECURITY ',
      });
      expect(securityFiltered.map((item) => item.id)).toContain('a-unsaved');
      expect(securityFiltered.map((item) => item.id)).not.toContain(
        'u-unsaved',
      );
      const afterMeta = await getCachedArticles('reader');
      expect(
        afterMeta.find((item) => item.id === 'c-recovery-pref'),
      ).toMatchObject({
        feed_title: 'Feed C Renamed',
        feed_category: 'Sécurité',
        feed_open_mode: 'app',
        hidden: true,
        hide_reason: 'preference_model',
        state_changed_at: 42_000,
      });

      // 2. Bulk disable evicts unsaved + 409/400 non-active saves while preserving server-saved, pending save, 401-blocked save, and local_only saved items
      dispatchedEvents.length = 0;
      replaceSpy.mockClear();
      await syncOfflineFeedAction('reader', ['feed-a', 'feed-b'], {
        type: 'update',
        enabled: false,
      });
      expect(replaceSpy).toHaveBeenCalledTimes(1);
      expect(dispatchedEvents).toEqual([OFFLINE_ARTICLES_CHANGED_EVENT]);

      const afterBulkDisable = await getCachedArticles('reader');
      const idsAfterDisable = afterBulkDisable.map((item) => item.id).sort();
      expect(idsAfterDisable).toEqual([
        'a-pending-save',
        'a-recovery-saved',
        'a-server-saved',
        'b-auth-blocked-save',
        'b-local-only-saved',
        'c-recovery-pref',
        'c-unsaved',
        'u-unsaved',
      ]);
      for (const keptId of [
        'a-pending-save',
        'a-recovery-saved',
        'a-server-saved',
        'b-auth-blocked-save',
        'b-local-only-saved',
      ]) {
        expect(
          afterBulkDisable.find((item) => item.id === keptId),
        ).toMatchObject({
          saved: true,
          feed_enabled: false,
        });
      }
      expect(
        afterBulkDisable.find((item) => item.id === 'a-recovery-saved'),
      ).toMatchObject({
        hide_reason: 'hide_on_open',
        state_changed_at: 43_000,
      });

      // 2b. Pending outbox unsave on a paused feed's bookmark causes a subsequent metadata-only category rename (#213) to evict it while keeping still-protected bookmarks updated
      const pendingUnsaveOnPaused: OfflineMutation = {
        id: 'bulk-pending-unsave-paused',
        idempotencyKey: 'key-bulk-pending-unsave-paused',
        scope: 'reader',
        articleId: 'a-server-saved',
        type: 'unsave',
        dedupeKey: 'a-server-saved:save',
        sequence: 5,
        queuedAt: 140,
        attempts: 0,
        nextAttemptAt: 140,
        state: 'pending',
      };
      outbox.set(pendingUnsaveOnPaused.id, pendingUnsaveOnPaused);
      dispatchedEvents.length = 0;
      replaceSpy.mockClear();
      await syncOfflineFeedAction('reader', ['feed-a', 'feed-b'], {
        type: 'update',
        category: 'Archived Security',
      });
      expect(replaceSpy).toHaveBeenCalledTimes(1);
      expect(dispatchedEvents).toEqual([OFFLINE_ARTICLES_CHANGED_EVENT]);
      const afterPausedRename = await getCachedArticles('reader');
      expect(afterPausedRename.map((item) => item.id)).not.toContain(
        'a-server-saved',
      );
      expect(
        afterPausedRename.find((item) => item.id === 'a-pending-save'),
      ).toMatchObject({
        saved: true,
        feed_enabled: false,
        feed_category: 'Archived Security',
      });
      expect(
        afterPausedRename.find((item) => item.id === 'b-local-only-saved'),
      ).toMatchObject({
        saved: true,
        feed_enabled: false,
        feed_category: 'Archived Security',
      });

      // 3. Bulk clear across ['feed-b', 'feed-c'] drops unread unsaved items (including hidden/recovery items) on feed-c while keeping protected saved items on feed-b
      dispatchedEvents.length = 0;
      replaceSpy.mockClear();
      await syncOfflineFeedAction('reader', ['feed-b', 'feed-c'], {
        type: 'clear',
      });
      expect(replaceSpy).toHaveBeenCalledTimes(1);
      expect(dispatchedEvents).toEqual([OFFLINE_ARTICLES_CHANGED_EVENT]);
      expect(
        (await getCachedArticles('reader')).map((item) => item.id).sort(),
      ).toEqual([
        'a-pending-save',
        'a-recovery-saved',
        'b-auth-blocked-save',
        'b-local-only-saved',
        'u-unsaved',
      ]);

      // 4. Bulk delete across ['feed-a', 'feed-b', 'feed-c'] purges all target feed items in 1 pass and prunes outbox entries for cached articles on those feeds even when articleIds is omitted
      dispatchedEvents.length = 0;
      replaceSpy.mockClear();
      await syncOfflineFeedAction('reader', ['feed-a', 'feed-b', 'feed-c'], {
        type: 'delete',
      });
      expect(replaceSpy.mock.calls.map(([store]) => store)).toEqual([
        'outbox',
        'articles',
      ]);
      expect(outbox.has('bulk-pending-save')).toBe(false);
      expect(outbox.has('bulk-auth-blocked-save')).toBe(false);
      expect(outbox.size).toBe(3);
      expect(dispatchedEvents).toEqual([OFFLINE_ARTICLES_CHANGED_EVENT]);
      expect(
        (await getCachedArticles('reader')).map((item) => item.id),
      ).toEqual(['u-unsaved']);

      // Passing explicit deleted articleIds also prunes outbox entries for uncached articles that belonged to the deleted feeds
      await syncOfflineFeedAction('reader', ['feed-a', 'feed-b'], {
        type: 'delete',
        articleIds: ['a-conflict-save', 'b-bad-blocked-save', 'a-server-saved'],
      });
      expect(outbox.size).toBe(0);
    } finally {
      replaceSpy.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('prevents stale in-flight and delayed async writes across store and outbox from recreating an old user state after logout or account switch', async () => {
    const {
      activateOfflineUser,
      advanceServerStateWatermark,
      cacheDigest,
      cacheLayoutFeedSummary,
      getCachedDigests,
      getCachedLayoutFeedSummary,
      getServerStateWatermark,
      recordServerMutationWatermark,
    } = await import('./store');
    const {
      enqueueOfflineMutation,
      getOfflineMutations,
      replayOfflineMutations,
    } = await import('./outbox');

    await activateOfflineUser('alice');
    await cacheOfflineSnapshot('alice', {
      snapshotAt: 1_700_000_000_000,
      serverStateAt: 500,
      articles: [
        {
          id: 'alice-unread',
          url: 'https://example.com/alice-1',
          title: 'Alice Story',
          read: false,
        },
      ],
      savedArticles: [],
    });
    await enqueueOfflineMutation('alice', {
      articleId: 'alice-unread',
      type: 'save',
    });

    // 1. Start in-flight replay + body refresh for 'alice', then log out BEFORE network responses settle
    let resolveReplayFetch!: (value: Response) => void;
    const inFlightReplayPromise = replayOfflineMutations('alice', {
      fetchImpl: () =>
        new Promise<Response>((resolve) => {
          resolveReplayFetch = resolve;
        }),
    });
    let resolveRefreshFetch!: (value: Response) => void;
    const inFlightRefreshPromise = refreshOfflineArticleBodies(
      'alice',
      () =>
        new Promise<Response>((resolve) => {
          resolveRefreshFetch = resolve;
        }),
    );

    await vi.waitFor(() => {
      expect(resolveReplayFetch).toBeTypeOf('function');
      expect(resolveRefreshFetch).toBeTypeOf('function');
    });

    // Also queue concurrent store/outbox writes right before clearOfflinePrivateData()
    const preLogoutCachePromise = cacheArticles('alice', [
      {
        id: 'alice-concurrent',
        url: 'https://example.com/alice-concurrent',
        title: 'Alice Concurrent',
      },
    ]);
    const preLogoutEnqueuePromise = enqueueOfflineMutation('alice', {
      articleId: 'alice-unread',
      type: 'read',
    });

    await clearOfflinePrivateData();
    await Promise.all([preLogoutCachePromise, preLogoutEnqueuePromise]);

    resolveReplayFetch(
      Response.json({
        ok: true,
        previousServerStateAt: 400,
        serverStateAt: 600,
      }),
    );
    resolveRefreshFetch(
      Response.json({
        snapshotAt: 1_700_000_100_000,
        serverStateAt: 600,
        articles: [
          {
            id: 'alice-zombie-refresh',
            url: 'https://example.com/alice-zombie',
            title: 'Alice Zombie Refresh',
          },
        ],
        savedArticles: [],
      }),
    );

    const replayAfterLogout = await inFlightReplayPromise;
    expect(replayAfterLogout.synced).toBe(0);
    expect(await inFlightRefreshPromise).toBe(false);

    // 2. Delayed async callbacks invoked AFTER sign-out completes must not recreate 'alice' state
    await cacheArticles('alice', [
      {
        id: 'alice-delayed',
        url: 'https://example.com/alice-delayed',
        title: 'Alice Delayed',
      },
    ]);
    await cacheSavedArticles('alice', [
      {
        id: 'alice-delayed-saved',
        url: 'https://example.com/alice-delayed-saved',
        title: 'Alice Delayed Saved',
        saved: true,
      },
    ]);
    await cacheOfflineSnapshot('alice', {
      snapshotAt: 1_700_000_200_000,
      serverStateAt: 700,
      articles: [
        {
          id: 'alice-delayed-snap',
          url: 'https://example.com/alice-delayed-snap',
          title: 'Alice Delayed Snap',
        },
      ],
      savedArticles: [],
    });
    await cacheDigest('alice', {
      id: 'digest-alice',
      payload: {
        headline: 'Alice Digest',
        summary: 'Private summary',
        topStories: [{ article: { id: 'a1', title: 'Story' } }],
      },
    });
    await cacheLayoutFeedSummary('alice', {
      totalFeeds: 3,
      pausedFeeds: 1,
      feedCategories: ['Private'],
    });
    await advanceServerStateWatermark('alice', 900);
    await recordServerMutationWatermark('alice', 300, 950);
    await enqueueOfflineMutation('alice', {
      articleId: 'alice-delayed',
      type: 'save',
    });

    expect(memory.meta.get('active-scope')).toBe('');
    expect([...memory.meta.keys()]).toEqual(['active-scope']);
    expect(memory.stores.get('articles')!.size).toBe(0);
    expect(memory.stores.get('digests')!.size).toBe(0);
    expect(memory.stores.get('outbox')!.size).toBe(0);

    // 3. Switch account: activate 'alice', start an in-flight replay returning 404 save rollback, switch to 'bob' mid-flight
    await activateOfflineUser('alice');
    await enqueueOfflineMutation('alice', {
      articleId: 'alice-404-save',
      type: 'save',
    });
    let resolveAliceSwitchReplay!: (value: Response) => void;
    const aliceSwitchReplayPromise = replayOfflineMutations('alice', {
      fetchImpl: () =>
        new Promise<Response>((resolve) => {
          resolveAliceSwitchReplay = resolve;
        }),
    });
    await vi.waitFor(() => {
      expect(resolveAliceSwitchReplay).toBeTypeOf('function');
    });

    await activateOfflineUser('bob');
    await cacheArticles('bob', [
      {
        id: 'bob-story',
        url: 'https://example.com/bob-1',
        title: 'Bob Story',
        read: false,
      },
    ]);

    resolveAliceSwitchReplay(new Response('Not found', { status: 404 }));
    await aliceSwitchReplayPromise;

    // Delayed 'alice' writes after 'bob' is active must be rejected without touching 'bob'
    await cacheOfflineSnapshot('alice', {
      snapshotAt: 1_700_000_300_000,
      articles: [
        {
          id: 'alice-over-bob',
          url: 'https://example.com/alice-over-bob',
          title: 'Alice Over Bob',
        },
      ],
      savedArticles: [],
    });
    await enqueueOfflineMutation('alice', {
      articleId: 'alice-over-bob',
      type: 'save',
    });
    await cacheLayoutFeedSummary('alice', {
      totalFeeds: 9,
      pausedFeeds: 0,
      feedCategories: ['AliceOnly'],
    });

    expect(memory.meta.get('active-scope')).toBe('bob');
    expect(await getCachedArticles('alice')).toEqual([]);
    expect(await getCachedDigests('alice')).toEqual([]);
    expect(await getOfflineMutations('alice')).toEqual([]);
    expect(await getCachedLayoutFeedSummary('alice')).toBeNull();
    expect(await getServerStateWatermark('alice')).toBeNull();
    expect(memory.meta.has('save-404-rollback:alice')).toBe(false);
    expect(memory.meta.has('outbox-sequence:alice')).toBe(false);
    expect((await getCachedArticles('bob')).map((a) => a.id)).toEqual([
      'bob-story',
    ]);
  });
  it('persists hide_reason on cached articles and clears hide_on_open when marked unread offline', async () => {
    await cacheArticles('reader', [
      {
        id: 'open-hidden-cached',
        url: 'https://example.com/open-hidden',
        title: 'Open Hidden Cached',
        read: true,
        hidden: true,
        saved: true,
        hide_reason: 'hide_on_open',
      },
      {
        id: 'model-hidden-cached',
        url: 'https://example.com/model-hidden',
        title: 'Model Hidden Cached',
        read: true,
        hidden: true,
        saved: true,
        hide_reason: 'preference_model',
      },
    ]);

    await applyMutationToCachedArticle(
      'reader',
      'open-hidden-cached',
      'unread',
    );
    await applyMutationToCachedArticle(
      'reader',
      'model-hidden-cached',
      'unread',
    );

    const cached = await getCachedArticles('reader');
    const openItem = cached.find((item) => item.id === 'open-hidden-cached');
    const modelItem = cached.find((item) => item.id === 'model-hidden-cached');

    expect(openItem).toMatchObject({
      read: false,
      hidden: false,
      hide_reason: null,
    });
    expect(modelItem).toMatchObject({
      read: false,
      hidden: true,
      hide_reason: 'preference_model',
    });
  });

  it('normalizes and updates persisted boosted state across cacheArticles and mutations', async () => {
    await cacheArticles('reader', [
      {
        id: 'boost-cached-1',
        feed_id: 'feed-1',
        url: 'https://example.com/boost-cached-1',
        title: 'Boostable offline story',
        hidden: true,
        hide_reason: 'preference_model',
        thumbs_up: false,
        boosted: 0 as unknown as boolean,
        thumbs_down: false,
        rejected: 0 as unknown as boolean,
      },
    ]);

    const initial = (await getCachedArticles('reader')).find(
      (item) => item.id === 'boost-cached-1',
    );
    expect(initial).toMatchObject({
      hidden: true,
      hide_reason: 'preference_model',
      thumbs_up: false,
      boosted: false,
      rejected: false,
    });

    await applyMutationToCachedArticle('reader', 'boost-cached-1', 'boost');
    const afterBoost = (await getCachedArticles('reader')).find(
      (item) => item.id === 'boost-cached-1',
    );
    expect(afterBoost).toMatchObject({
      hidden: false,
      hide_reason: null,
      thumbs_up: true,
      boosted: true,
      rejected: false,
    });

    await applyMutationToCachedArticle(
      'reader',
      'boost-cached-1',
      'unthumbs_up',
    );
    const afterUnlike = (await getCachedArticles('reader')).find(
      (item) => item.id === 'boost-cached-1',
    );
    expect(afterUnlike).toMatchObject({
      hidden: false,
      thumbs_up: false,
      boosted: false,
    });
  });

  it('reconciles read cached stubs and >30KB crawled bodies via POST /api/offline/articles during snapshot refresh without mislabeling missing bodies', async () => {
    // Seed a cached article that was marked read (omitted from GET /api/offline/articles) with only a summary stub
    await cacheArticles('reader', [
      {
        id: 'read-while-offline',
        url: 'https://example.com/read-while-offline',
        title: 'Read While Offline',
        summary: 'Short stub',
        content: '<p>Short stub</p>',
        body_origin: 'summary',
        read: true,
        saved: false,
        published_at: 5_000,
      },
    ]);

    const largeCrawledHtml = `<p>${'Full crawled prose paragraph. '.repeat(1_200)}</p>`;
    const seenCalls: Array<{ method: string; body: unknown }> = [];

    // 1. If targeted POST fails transiently, GET's body_origin='crawled' with content=null must NOT stamp body_origin='crawled' onto an empty/summary body
    await refreshOfflineArticleBodies('reader', async (_input, init) => {
      const method = init?.method ?? 'GET';
      seenCalls.push({
        method,
        body: init?.body ? JSON.parse(String(init.body)) : null,
      });
      if (method === 'POST') {
        return new Response('Bad Gateway', { status: 502 });
      }
      return Response.json({
        articles: [
          {
            id: 'unread-large-crawled',
            url: 'https://example.com/large',
            title: 'Large Crawled Story',
            summary: 'Short summary',
            content: null,
            body_origin: 'crawled',
            read: false,
            saved: false,
            offline_rank_score: 80,
          },
        ],
        savedArticles: [],
      });
    });

    expect(seenCalls).toEqual([
      { method: 'GET', body: null },
      {
        method: 'POST',
        body: { ids: ['unread-large-crawled', 'read-while-offline'] },
      },
    ]);
    const afterFailedPost = await getCachedArticles('reader');
    expect(
      afterFailedPost.find((item) => item.id === 'unread-large-crawled'),
    ).toMatchObject({
      id: 'unread-large-crawled',
      content: null,
      body_origin: null,
    });

    // 2. Next snapshot refresh succeeds on targeted POST -> both >30KB unread article and read-offline article receive crawled bodies
    await cacheArticles('reader', [
      {
        id: 'read-while-offline',
        url: 'https://example.com/read-while-offline',
        title: 'Read While Offline',
        summary: 'Short stub',
        content: '<p>Short stub</p>',
        body_origin: 'summary',
        read: true,
        saved: false,
        published_at: 5_000,
      },
    ]);

    await refreshOfflineArticleBodies('reader', async (_input, init) => {
      if (init?.method === 'POST') {
        return Response.json({
          articles: [
            {
              id: 'unread-large-crawled',
              url: 'https://example.com/large',
              title: 'Large Crawled Story',
              summary: 'Short summary',
              content: largeCrawledHtml,
              body_origin: 'crawled',
              read: false,
              saved: false,
            },
            {
              id: 'read-while-offline',
              url: 'https://example.com/read-while-offline',
              title: 'Read While Offline',
              summary: 'Short stub',
              content:
                '<p>Crawled full body delivered after offline interval for read story.</p>',
              body_origin: 'crawled',
              read: true,
              saved: false,
              published_at: 5_000,
            },
          ],
        });
      }
      return Response.json({
        articles: [
          {
            id: 'unread-large-crawled',
            url: 'https://example.com/large',
            title: 'Large Crawled Story',
            summary: 'Short summary',
            content: null,
            body_origin: 'crawled',
            read: false,
            saved: false,
            offline_rank_score: 80,
          },
        ],
        savedArticles: [],
      });
    });

    const afterReconcile = await getCachedArticles('reader');
    expect(
      afterReconcile.find((item) => item.id === 'unread-large-crawled'),
    ).toMatchObject({
      id: 'unread-large-crawled',
      content: largeCrawledHtml,
      body_origin: 'crawled',
    });
    expect(
      afterReconcile.find((item) => item.id === 'read-while-offline'),
    ).toMatchObject({
      id: 'read-while-offline',
      content:
        '<p>Crawled full body delivered after offline interval for read story.</p>',
      body_origin: 'crawled',
      read: true,
    });

    // 3. Subsequent snapshot refresh retains the already-crawled read article without extra POST requests
    const followUpCalls: string[] = [];
    await refreshOfflineArticleBodies('reader', async (_input, init) => {
      followUpCalls.push(init?.method ?? 'GET');
      return Response.json({
        articles: [
          {
            id: 'unread-large-crawled',
            url: 'https://example.com/large',
            title: 'Large Crawled Story',
            summary: 'Short summary',
            content: '<p>Smaller body</p>',
            body_origin: 'full',
            read: false,
            saved: false,
            offline_rank_score: 80,
          },
        ],
        savedArticles: [],
      });
    });
    expect(followUpCalls).toEqual(['GET']);
    const afterFollowUp = await getCachedArticles('reader');
    expect(
      afterFollowUp.find((item) => item.id === 'read-while-offline')
        ?.body_origin,
    ).toBe('crawled');
    expect(
      afterFollowUp.find((item) => item.id === 'unread-large-crawled')?.content,
    ).toBe(largeCrawledHtml);
  });

  it('reconciles history pages with visibility="history" while retaining hide_on_open and paused-feed reads and filtering pending local dismissals', async () => {
    const { reconcileArticlesWithOfflineState } = await import('./store');
    const { enqueueOfflineMutation } = await import('./outbox');

    await activateOfflineUser('reader');
    // Seed stale manual_hide in cache to confirm server pure hide_on_open: true row is not clobbered
    await cacheArticles('reader', [
      {
        id: 'hist-auto-hidden',
        url: 'https://example.com/hist-auto',
        title: 'Auto Hidden Read',
        read: true,
        hidden: true,
        hide_reason: 'manual_hide',
      },
    ]);
    await enqueueOfflineMutation('reader', {
      articleId: 'hist-pending-unread',
      type: 'unread',
    });
    await enqueueOfflineMutation('reader', {
      articleId: 'hist-pending-hide',
      type: 'hide',
    });
    await enqueueOfflineMutation('reader', {
      articleId: 'hist-pending-reject',
      type: 'thumbs_down',
    });

    const pageTwoFromServer = [
      {
        id: 'hist-auto-hidden',
        url: 'https://example.com/hist-auto',
        title: 'Auto Hidden Read',
        read: true,
        read_at: 9_000,
        hidden: true,
        hide_on_open: true,
        feed_enabled: true,
      },
      {
        id: 'hist-paused-feed',
        url: 'https://example.com/hist-paused',
        title: 'Paused Feed Read',
        read: true,
        read_at: 8_500,
        hidden: false,
        feed_enabled: false,
      },
      {
        id: 'hist-pending-unread',
        url: 'https://example.com/hist-unread',
        title: 'Marked Unread Locally',
        read: true,
        read_at: 8_000,
        hidden: false,
        feed_enabled: true,
      },
      {
        id: 'hist-pending-hide',
        url: 'https://example.com/hist-hide',
        title: 'Manually Hidden Locally',
        read: true,
        read_at: 7_500,
        hidden: false,
        feed_enabled: true,
      },
      {
        id: 'hist-pending-reject',
        url: 'https://example.com/hist-reject',
        title: 'Thumbs Down Locally',
        read: true,
        read_at: 7_000,
        hidden: false,
        feed_enabled: true,
      },
    ];

    const reconciled = await reconcileArticlesWithOfflineState(
      'reader',
      pageTwoFromServer,
      {
        visibility: 'history',
      },
    );

    expect(reconciled.map((item) => item.id)).toEqual([
      'hist-auto-hidden',
      'hist-paused-feed',
    ]);
  });

  it('retains history and recovery stories across feed pause, category edits, and feed clear matching SQLite clearFeedArticles', async () => {
    await activateOfflineUser('reader');
    await cacheOfflineSnapshot('reader', {
      snapshotAt: 1_710_000_000_000,
      articles: [
        {
          id: 'f1-unread',
          feed_id: 'feed-1',
          feed_title: 'Feed 1',
          feed_category: 'Tech',
          feed_enabled: true,
          url: 'https://example.com/f1-unread',
          title: 'Unread Visible',
          read: false,
          saved: false,
          hidden: false,
        },
      ],
      savedArticles: [
        {
          id: 'f1-saved',
          feed_id: 'feed-1',
          feed_title: 'Feed 1',
          feed_category: 'Tech',
          feed_enabled: true,
          url: 'https://example.com/f1-saved',
          title: 'Saved Bookmark',
          read: false,
          saved: true,
          hidden: false,
        },
      ],
      historyArticles: [
        {
          id: 'f1-hist-open',
          feed_id: 'feed-1',
          feed_title: 'Feed 1',
          feed_category: 'Tech',
          feed_enabled: true,
          url: 'https://example.com/f1-hist-open',
          title: 'Auto Hidden History Story',
          read: true,
          read_at: 10_000,
          saved: false,
          hidden: true,
          hide_on_open: true,
          hide_reason: 'hide_on_open',
        },
        {
          id: 'f1-hist-plain',
          feed_id: 'feed-1',
          feed_title: 'Feed 1',
          feed_category: 'Tech',
          feed_enabled: true,
          url: 'https://example.com/f1-hist-plain',
          title: 'Visible Read History Story',
          read: true,
          read_at: 9_500,
          saved: false,
          hidden: false,
        },
      ],
      recoveryArticles: [
        {
          id: 'f1-rec-manual',
          feed_id: 'feed-1',
          feed_title: 'Feed 1',
          feed_category: 'Tech',
          feed_enabled: true,
          url: 'https://example.com/f1-rec-manual',
          title: 'Manual Hide Recovery Story',
          read: false,
          saved: false,
          hidden: true,
          hide_reason: 'manual_hide',
          state_changed_at: 9_000,
        },
        {
          id: 'f1-rec-rejected',
          feed_id: 'feed-1',
          feed_title: 'Feed 1',
          feed_category: 'Tech',
          feed_enabled: true,
          url: 'https://example.com/f1-rec-rejected',
          title: 'Rejected Recovery Story',
          read: false,
          saved: false,
          hidden: true,
          thumbs_down: true,
          rejected: true,
          hide_reason: 'rejected',
          state_changed_at: 8_500,
        },
      ],
    });

    // 1. Pausing feed-1 drops unread visible items while keeping saved, history, and recovery stories
    await reconcileCachedFeed('reader', 'feed-1', {
      type: 'update',
      enabled: false,
    });
    expect(
      (await getCachedArticles('reader')).map((item) => item.id).sort(),
    ).toEqual([
      'f1-hist-open',
      'f1-hist-plain',
      'f1-rec-manual',
      'f1-rec-rejected',
      'f1-saved',
    ]);
    expect((await getCachedHistoryArticles('reader')).map((a) => a.id)).toEqual(
      ['f1-hist-open', 'f1-hist-plain'],
    );

    // 2. Editing category while feed-1 is paused updates metadata without dropping history or recovery items
    await reconcileCachedFeed('reader', 'feed-1', {
      type: 'update',
      category: 'Engineering',
    });
    const afterCategoryRename = await getCachedArticles('reader');
    expect(afterCategoryRename.map((item) => item.id).sort()).toEqual([
      'f1-hist-open',
      'f1-hist-plain',
      'f1-rec-manual',
      'f1-rec-rejected',
      'f1-saved',
    ]);
    for (const item of afterCategoryRename) {
      expect(item.feed_category).toBe('Engineering');
      expect(item.feed_enabled).toBe(false);
    }

    // 3. Clearing feed-1 evicts unread unsaved visible, hidden, and recovery items
    // while keeping saved bookmarks and read history stories, matching SQLite clearFeedArticles.
    await reconcileCachedFeed('reader', 'feed-1', { type: 'clear' });
    expect(
      (await getCachedArticles('reader')).map((item) => item.id).sort(),
    ).toEqual(['f1-hist-open', 'f1-hist-plain', 'f1-saved']);
  });

  it('updates cached category briefings across active and paused feeds on rename and deletes cleared category briefings on ungroup', async () => {
    const { selectCachedBriefing } = await import('#lib/client/digest.ts');

    await activateOfflineUser('reader');
    await cacheArticles('reader', [
      {
        id: 'active-tech',
        feed_id: 'feed-active',
        feed_title: 'Active Tech Feed',
        feed_category: 'Tech',
        feed_enabled: true,
        url: 'https://example.com/active-tech',
        title: 'Active Tech Story',
        read: false,
      },
      {
        id: 'paused-tech-hist',
        feed_id: 'feed-paused',
        feed_title: 'Paused Tech Feed',
        feed_category: 'Tech',
        feed_enabled: false,
        url: 'https://example.com/paused-tech',
        title: 'Paused Tech Read Story',
        read: true,
        read_at: 5_000,
        history_cached: true,
      },
    ]);

    await cacheDigest('reader', {
      id: 'briefing-cat-tech-7',
      generatedAt: 1_725_000_000,
      payload: {
        windowDays: 7,
        category: 'Tech',
        feedId: null,
        aiGenerated: true,
        synthesisStatus: 'ai',
        headline: 'Tech Weekly Signal',
        allArticles: [
          {
            id: 'active-tech',
            feed_id: 'feed-active',
            feed_title: 'Active Tech Feed',
            feed_category: 'Tech',
            feed_enabled: true,
            url: 'https://example.com/active-tech',
            title: 'Active Tech Story',
          },
          {
            id: 'paused-tech-hist',
            feed_id: 'feed-paused',
            feed_title: 'Paused Tech Feed',
            feed_category: 'Tech',
            feed_enabled: false,
            url: 'https://example.com/paused-tech',
            title: 'Paused Tech Read Story',
          },
        ],
        topStories: [
          {
            article: {
              id: 'paused-tech-hist',
              feed_id: 'feed-paused',
              feed_title: 'Paused Tech Feed',
              feed_category: 'Tech',
              feed_enabled: false,
              url: 'https://example.com/paused-tech',
              title: 'Paused Tech Read Story',
            },
            reason: 'Key signal from now-paused feed',
            relatedArticleIds: ['paused-tech-hist'],
          },
        ],
      },
    });
    await cacheDigest('reader', {
      id: 'briefing-7',
      generatedAt: 1_725_000_000,
      payload: {
        windowDays: 7,
        category: null,
        feedId: null,
        aiGenerated: true,
        synthesisStatus: 'ai',
        headline: 'Global Weekly Signal',
        allArticles: [
          {
            id: 'active-tech',
            feed_id: 'feed-active',
            feed_title: 'Active Tech Feed',
            feed_category: 'Tech',
            feed_enabled: true,
            url: 'https://example.com/active-tech',
            title: 'Active Tech Story',
          },
        ],
      },
    });

    // 1. Renaming category Tech -> Engineering across active + paused feeds updates payload.category and preserves paused-feed digest stories
    await reconcileCachedFeeds('reader', ['feed-active', 'feed-paused'], {
      type: 'update',
      category: 'Engineering',
    });

    const digestsAfterRename = await getCachedDigests('reader');
    expect(
      selectCachedBriefing(digestsAfterRename, {
        days: 7,
        category: 'Tech',
        feedId: null,
      }),
    ).toBeUndefined();
    const renamedMatch = selectCachedBriefing(digestsAfterRename, {
      days: 7,
      category: 'Engineering',
      feedId: null,
    });
    expect(renamedMatch).not.toBeNull();
    const renamedPayload = renamedMatch!.payload as {
      category: string | null;
      allArticles: Array<{ id: string; feed_category: string | null }>;
    };
    expect(renamedPayload.category).toBe('Engineering');
    expect(renamedPayload.allArticles.map((a) => a.id)).toEqual([
      'active-tech',
      'paused-tech-hist',
    ]);
    expect(
      renamedPayload.allArticles.every(
        (a) => a.feed_category === 'Engineering',
      ),
    ).toBe(true);

    // 2. Deleting/ungrouping Engineering (category: '') removes the category briefing while keeping the global briefing updated
    await reconcileCachedFeeds('reader', ['feed-active', 'feed-paused'], {
      type: 'update',
      category: '',
    });
    const digestsAfterUngroup = await getCachedDigests('reader');
    expect(
      selectCachedBriefing(digestsAfterUngroup, {
        days: 7,
        category: 'Engineering',
        feedId: null,
      }),
    ).toBeUndefined();
    const globalMatch = selectCachedBriefing(digestsAfterUngroup, {
      days: 7,
      category: null,
      feedId: null,
    });
    expect(globalMatch).not.toBeNull();
    expect(
      (
        globalMatch!.payload as {
          allArticles: Array<{ feed_category: string | null }>;
        }
      ).allArticles[0]?.feed_category,
    ).toBeNull();
  });

  it('backfills >30 KB full-text bodies in 50-ID batches for historyArticles and stamps history_cached on unsave of read bookmarks', async () => {
    const { enqueueOfflineMutation } = await import('./outbox');
    await activateOfflineUser('reader');

    const longBody = `<article>${'<p>Full crawled history paragraph with rich detail.</p>'.repeat(700)}</article>`;
    expect(longBody.length).toBeGreaterThan(30_000);

    const fiftyFiveUnreadStubs = Array.from({ length: 55 }, (_, idx) => ({
      id: `unread-stub-${idx + 1}`,
      url: `https://example.com/u-${idx + 1}`,
      title: `Unread Stub ${idx + 1}`,
      content: null,
      body_origin: 'crawled' as const,
      read: false,
      saved: false,
      offline_rank_score: 200 - idx,
    }));
    const historyLargeStub = {
      id: 'history-large-crawled',
      url: 'https://example.com/history-large',
      title: 'Large Crawled History Story',
      content: null,
      body_origin: 'crawled' as const,
      read: true,
      read_at: 50_000,
      saved: false,
      hidden: true,
      hide_on_open: true,
    };

    const postBatches: string[][] = [];
    await refreshOfflineArticleBodies('reader', async (_input, init) => {
      if (init?.method === 'POST') {
        const parsed = JSON.parse(String(init.body)) as { ids: string[] };
        postBatches.push(parsed.ids);
        return Response.json({
          articles: parsed.ids.map((id) => ({
            id,
            url: `https://example.com/${id}`,
            title: `Backfilled ${id}`,
            content:
              id === 'history-large-crawled'
                ? longBody
                : '<p>Backfilled unread crawled body</p>',
            body_origin: 'crawled',
            read: id === 'history-large-crawled',
            read_at: id === 'history-large-crawled' ? 50_000 : null,
            saved: false,
          })),
        });
      }
      return Response.json({
        snapshotAt: 1_726_000_000_000,
        articles: fiftyFiveUnreadStubs,
        savedArticles: [
          {
            id: 'saved-read-story',
            url: 'https://example.com/saved-read',
            title: 'Read Bookmark To Unsave',
            content: '<p>Saved read article</p>',
            body_origin: 'crawled',
            read: true,
            read_at: 60_000,
            saved: true,
          },
        ],
        historyArticles: [historyLargeStub],
      });
    });

    expect(postBatches).toHaveLength(2);
    expect(postBatches[0]).toHaveLength(50);
    expect(postBatches[1]).toHaveLength(6);
    expect(postBatches[1]).toContain('history-large-crawled');

    const cachedHistory = await getCachedHistoryArticles('reader');
    const hydratedHistoryItem = cachedHistory.find(
      (item) => item.id === 'history-large-crawled',
    );
    expect(hydratedHistoryItem).toMatchObject({
      id: 'history-large-crawled',
      content: longBody,
      body_origin: 'crawled',
      history_cached: true,
    });

    // Unsaving a read bookmark stamps history_cached: true so subsequent trimArticles keeps it in the 50-item history pool
    await enqueueOfflineMutation('reader', {
      articleId: 'saved-read-story',
      type: 'unsave',
    });
    const afterUnsave = (await getCachedArticles('reader')).find(
      (item) => item.id === 'saved-read-story',
    );
    expect(afterUnsave).toMatchObject({
      id: 'saved-read-story',
      saved: false,
      read: true,
      history_cached: true,
    });

    // Even when a fresh snapshot has 0 unread/saved articles and omits historyArticles, saved-read-story stays retained via history_cached
    await cacheOfflineSnapshot('reader', {
      snapshotAt: 1_726_000_010_000,
      articles: [],
      savedArticles: [],
    });
    expect(
      (await getCachedHistoryArticles('reader')).map((item) => item.id),
    ).toContain('saved-read-story');
  });
  it('retains read history stories alongside saved bookmarks when clearing a feed in IndexedDB', async () => {
    const { searchCachedArticles } = await import('#lib/search-query.ts');
    await cacheArticles('reader', [
      {
        id: 'clear-cache-unread',
        feed_id: 'feed-noisy',
        feed_title: 'Noisy Feed',
        feed_enabled: true,
        url: 'https://example.com/clear-cache-unread',
        title: 'Unread Clutter',
        read: false,
        saved: false,
        hidden: false,
      },
      {
        id: 'clear-cache-saved',
        feed_id: 'feed-noisy',
        feed_title: 'Noisy Feed',
        feed_enabled: true,
        url: 'https://example.com/clear-cache-saved',
        title: 'Saved Bookmark',
        read: false,
        saved: true,
        hidden: false,
      },
      {
        id: 'clear-cache-read-unhidden',
        feed_id: 'feed-noisy',
        feed_title: 'Noisy Feed',
        feed_enabled: true,
        url: 'https://example.com/clear-cache-read-unhidden',
        title: 'Unhidden Read Story',
        read: true,
        read_at: 20_000,
        saved: false,
        hidden: false,
      },
      {
        id: 'clear-cache-read-open-hidden',
        feed_id: 'feed-noisy',
        feed_title: 'Noisy Feed',
        feed_enabled: true,
        url: 'https://example.com/clear-cache-read-open-hidden',
        title: 'Auto-Hidden Read Story',
        read: true,
        read_at: 30_000,
        saved: false,
        hidden: true,
        hide_on_open: true,
        hide_reason: 'hide_on_open',
      },
    ]);

    await syncOfflineFeedAction('reader', ['feed-noisy'], { type: 'clear' });

    const remainingIds = (await getCachedArticles('reader'))
      .map((item) => item.id)
      .sort();
    expect(remainingIds).toEqual([
      'clear-cache-read-open-hidden',
      'clear-cache-read-unhidden',
      'clear-cache-saved',
    ]);

    const historyIds = (await getCachedHistoryArticles('reader')).map(
      (item) => item.id,
    );
    expect(historyIds).toEqual([
      'clear-cache-read-open-hidden',
      'clear-cache-read-unhidden',
    ]);

    const offlineReadSearch = searchCachedArticles(
      await getCachedArticles('reader'),
      { query: 'is:read', sort: 'recent', now: 50_000 },
    );
    expect(offlineReadSearch.articles.map((item) => item.id)).toEqual([
      'clear-cache-read-open-hidden',
      'clear-cache-read-unhidden',
    ]);
  });

  it('preserves paused, suspended, redirect, error, and count fields in CachedLayoutFeedSummary and returns paused-feed archives when feedId is set', async () => {
    await cacheLayoutFeedSummary('reader', {
      feeds: [
        {
          id: 'feed-retired',
          url: 'https://retired.example/rss.xml',
          title: 'Retired Dispatch',
          icon_url: null,
          category: 'News',
          enabled: 0,
          poll_suspended_reason: 'http_410',
          last_http_status: 410,
          redirected_from_url: 'https://legacy.example/rss.xml',
          error_count: 5,
          last_fetch_status: 'error',
          last_fetch_at: 1_760_000_000_000,
          last_error: 'HTTP 410 Gone',
          unread_count: 2,
          saved_count: 1,
          visible_count: 3,
        },
      ],
      feedCategories: ['News'],
      totalFeeds: 1,
      pausedFeeds: 1,
    });

    const summary = await getCachedLayoutFeedSummary('reader');
    expect(summary?.feeds?.[0]).toMatchObject({
      id: 'feed-retired',
      url: 'https://retired.example/rss.xml',
      enabled: 0,
      poll_suspended_reason: 'http_410',
      last_http_status: 410,
      redirected_from_url: 'https://legacy.example/rss.xml',
      error_count: 5,
      last_fetch_status: 'error',
      last_fetch_at: 1_760_000_000_000,
      last_error: 'HTTP 410 Gone',
      unread_count: 2,
      saved_count: 1,
      visible_count: 3,
    });

    await cacheArticles('reader', [
      {
        id: 'paused-unread',
        feed_id: 'feed-retired',
        feed_enabled: false,
        url: 'https://retired.example/1',
        title: 'Paused Unread',
        read: false,
        saved: false,
        hidden: false,
      },
      {
        id: 'paused-read',
        feed_id: 'feed-retired',
        feed_enabled: false,
        url: 'https://retired.example/2',
        title: 'Paused Read',
        read: true,
        saved: false,
        hidden: false,
      },
      {
        id: 'paused-saved',
        feed_id: 'feed-retired',
        feed_enabled: false,
        url: 'https://retired.example/3',
        title: 'Paused Saved',
        read: true,
        saved: true,
        hidden: false,
      },
      {
        id: 'paused-hidden',
        feed_id: 'feed-retired',
        feed_enabled: false,
        url: 'https://retired.example/4',
        title: 'Paused Auto-Hidden',
        read: false,
        saved: false,
        hidden: true,
        hide_reason: 'preference_model',
      },
      {
        id: 'paused-manual-hidden',
        feed_id: 'feed-retired',
        feed_enabled: false,
        url: 'https://retired.example/4b',
        title: 'Paused Manual Hidden',
        read: false,
        saved: false,
        hidden: true,
        hide_reason: 'manual_hide',
      },
      {
        id: 'paused-hide-on-open',
        feed_id: 'feed-retired',
        feed_enabled: false,
        url: 'https://retired.example/4c',
        title: 'Paused Hide On Open',
        read: true,
        saved: false,
        hidden: true,
        hide_on_open: true,
        hide_reason: 'hide_on_open',
      },
      {
        id: 'paused-rejected',
        feed_id: 'feed-retired',
        feed_enabled: false,
        url: 'https://retired.example/5',
        title: 'Paused Rejected',
        read: false,
        saved: false,
        hidden: false,
        thumbs_down: true,
      },
    ]);

    expect(
      (await getCachedArticles('reader', { visibleOnly: true })).map(
        (item) => item.id,
      ),
    ).toEqual([]);

    expect(
      (
        await getCachedArticles('reader', {
          visibleOnly: true,
          feedId: 'feed-retired',
        })
      )
        .map((item) => item.id)
        .sort(),
    ).toEqual(['paused-read', 'paused-saved', 'paused-unread']);

    expect(
      (
        await getCachedArticles('reader', {
          visibleOnly: true,
          feedId: 'feed-retired',
          showHidden: true,
        })
      )
        .map((item) => item.id)
        .sort(),
    ).toEqual(['paused-hidden']);
  });

  it('migrates CachedDigest id, key, and payload.category on category rename and prunes ungrouped category digests', async () => {
    const { selectCachedBriefing } = await import('#lib/client/digest.ts');
    const { reconcileCachedFeeds, reconcileCachedDigestsWithOfflineState } =
      await import('./store');
    const { enqueueOfflineMutation } = await import('./outbox');

    await cacheDigest('reader', {
      id: 'briefing-cat-News-7',
      generatedAt: 1_760_000_000_000,
      payload: {
        generatedAt: 1_760_000_000_000,
        windowDays: 7,
        category: 'News',
        feedId: null,
        aiGenerated: true,
        synthesisStatus: 'ai',
        headline: 'News Folder Briefing',
        summary: 'Category briefing summary',
        totalArticles: 2,
        briefing: {
          headline: 'News Folder Briefing',
          summary: 'Category briefing summary',
          topSignal: [
            {
              article: {
                id: 'art-d1',
                feed_id: 'feed-news-1',
                feed_title: 'News Feed',
                feed_category: 'News',
                url: 'https://news.example/1',
                title: 'Story One',
                read: false,
                saved: false,
              },
              reason: 'Top signal',
              status: 'new',
              sourceCount: 1,
              relatedArticleIds: ['art-d1'],
            },
          ],
          worthYourTime: [
            {
              article: {
                id: 'art-d2',
                feed_id: 'feed-news-1',
                feed_title: 'News Feed',
                feed_category: 'News',
                url: 'https://news.example/2',
                title: 'Story Two',
                read: false,
                saved: false,
              },
              reason: 'Worth time',
              status: 'new',
              sourceCount: 1,
              relatedArticleIds: ['art-d2'],
            },
          ],
          whatChanged: [],
          uncertainty: [],
        },
        themes: [
          {
            name: 'Policy',
            summary: 'Theme summary',
            articles: [
              {
                id: 'art-d1',
                feed_id: 'feed-news-1',
                feed_category: 'News',
                url: 'https://news.example/1',
                title: 'Story One',
              },
              {
                id: 'art-d2',
                feed_id: 'feed-news-1',
                feed_category: 'News',
                url: 'https://news.example/2',
                title: 'Story Two',
              },
            ],
          },
        ],
        allArticles: [
          {
            id: 'art-d1',
            feed_id: 'feed-news-1',
            feed_category: 'News',
            url: 'https://news.example/1',
            title: 'Story One',
            read: false,
            saved: false,
          },
          {
            id: 'art-d2',
            feed_id: 'feed-news-1',
            feed_category: 'News',
            url: 'https://news.example/2',
            title: 'Story Two',
            read: false,
            saved: false,
          },
        ],
      },
    });

    await reconcileCachedFeeds('reader', ['feed-news-1'], {
      type: 'update',
      category: 'Tech',
    });

    const digestsAfterRename = await getCachedDigests('reader');
    expect(digestsAfterRename).toHaveLength(1);
    expect(digestsAfterRename[0]?.id).toBe('briefing-cat-Tech-7');
    expect(digestsAfterRename[0]?.key).toBe('reader\u0000briefing-cat-Tech-7');
    expect(
      (digestsAfterRename[0]?.payload as { category?: string }).category,
    ).toBe('Tech');

    const matched = selectCachedBriefing(digestsAfterRename, {
      days: 7,
      category: 'Tech',
      feedId: null,
      signature: null,
    });
    expect(matched?.id).toBe('briefing-cat-Tech-7');

    // Queue offline hide on art-d1 and save on art-d2 -> reconcileCachedDigestsWithOfflineState removes art-d1 and syncs saved on art-d2
    await enqueueOfflineMutation('reader', {
      articleId: 'art-d1',
      type: 'hide',
    });
    await enqueueOfflineMutation('reader', {
      articleId: 'art-d2',
      type: 'save',
    });
    const reconciled = await reconcileCachedDigestsWithOfflineState(
      'reader',
      digestsAfterRename,
    );
    const payload = reconciled[0]?.payload as {
      briefing: {
        topSignal: Array<{ article: { id: string } }>;
        worthYourTime: Array<{ article: { id: string; saved?: boolean } }>;
      };
      themes: Array<{ articles: Array<{ id: string; saved?: boolean }> }>;
      allArticles: Array<{ id: string; saved?: boolean }>;
    };
    expect(payload.briefing.topSignal).toEqual([]);
    expect(payload.briefing.worthYourTime[0]?.article).toMatchObject({
      id: 'art-d2',
      saved: true,
    });
    expect(payload.themes[0]?.articles.map((a) => a.id)).toEqual(['art-d2']);
    expect(payload.allArticles).toMatchObject([{ id: 'art-d2', saved: true }]);

    // Ungrouping category ('category: null') prunes the category-scoped digest
    await reconcileCachedFeeds('reader', ['feed-news-1'], {
      type: 'update',
      category: null,
    });
    expect(await getCachedDigests('reader')).toEqual([]);
  });

  it('uses timestamp-random fallback IDs when requeuing rollback saves without crypto.randomUUID', async () => {
    vi.stubGlobal('crypto', undefined);
    try {
      await cacheSavedArticles(
        'reader',
        [
          {
            id: 'post-backup-save',
            url: 'https://example.com/post-backup-save',
            title: 'Post-backup Bookmark',
            saved: true,
            saved_at: 2_000,
          },
        ],
        { serverStateAt: 2_000, snapshotAt: 2_000 },
      );

      await cacheSavedArticles('reader', [], {
        serverStateAt: 1_000,
        snapshotAt: 1_500,
      });

      const outbox = [
        ...(memory.stores.get('outbox')!.values() as Iterable<OfflineMutation>),
      ];
      expect(outbox).toHaveLength(1);
      expect(outbox[0]?.articleId).toBe('post-backup-save');
      expect(outbox[0]?.id).toMatch(/^offline-mutation-\d+-[a-z0-9]+$/);
      expect(outbox[0]?.idempotencyKey).toMatch(
        /^offline-idempotency-\d+-[a-z0-9]+$/,
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('drops stale cacheSavedArticles payloads while letting cacheOfflineSnapshot cache unread items without regressing last-saved-snapshot-at', async () => {
    await cacheSavedArticles(
      'reader',
      [
        {
          id: 'newer-saved',
          url: 'https://example.com/newer-saved',
          title: 'Newer Saved',
          saved: true,
        },
      ],
      { snapshotAt: 5_000 },
    );

    await cacheSavedArticles(
      'reader',
      [
        {
          id: 'older-saved',
          url: 'https://example.com/older-saved',
          title: 'Older Saved',
          saved: true,
        },
      ],
      { snapshotAt: 4_000 },
    );
    expect((await getCachedSavedArticles('reader')).map((a) => a.id)).toEqual([
      'newer-saved',
    ]);
    expect(memory.meta.get('last-saved-snapshot-at:reader')).toBe(5_000);

    await cacheOfflineSnapshot('reader', {
      snapshotAt: 4_500,
      articles: [
        {
          id: 'unread-from-snapshot',
          url: 'https://example.com/unread-from-snapshot',
          title: 'Unread From Snapshot',
          read: false,
          saved: false,
        },
      ],
      savedArticles: [
        {
          id: 'newer-saved',
          url: 'https://example.com/newer-saved',
          title: 'Newer Saved',
          saved: true,
        },
      ],
    });

    expect(memory.meta.get('last-snapshot-at:reader')).toBe(4_500);
    expect(memory.meta.get('last-saved-snapshot-at:reader')).toBe(5_000);
    expect(
      (await getCachedArticles('reader', { unreadOnly: true })).map(
        (a) => a.id,
      ),
    ).toContain('unread-from-snapshot');
  });

  it('aborts cacheArticles, cacheSavedArticles, and cacheOfflineSnapshot when clearOfflinePrivateData triggers mid-write', async () => {
    const outboxStore = memory.stores.get('outbox')!;
    const articlesStore = memory.stores.get('articles')!;

    const runWithMidFlightClear = async (writeOp: () => Promise<void>) => {
      await activateOfflineUser('reader');
      const originalValues = outboxStore.values.bind(outboxStore);
      let clearDone: Promise<void> | undefined;
      vi.spyOn(outboxStore, 'values').mockImplementationOnce(() => {
        const snapshot = [...originalValues()];
        clearDone = clearOfflinePrivateData();
        return snapshot.values();
      });
      await writeOp();
      await clearDone;
      vi.restoreAllMocks();
    };

    await runWithMidFlightClear(() =>
      cacheArticles('reader', [
        {
          id: 'fenced-feed-article',
          url: 'https://example.com/fenced-feed-article',
          title: 'Fenced Feed Article',
        },
      ]),
    );
    expect(articlesStore.size).toBe(0);

    await runWithMidFlightClear(() =>
      cacheSavedArticles(
        'reader',
        [
          {
            id: 'fenced-saved-article',
            url: 'https://example.com/fenced-saved-article',
            title: 'Fenced Saved Article',
            saved: true,
          },
        ],
        { snapshotAt: 1_000 },
      ),
    );
    expect(articlesStore.size).toBe(0);

    await runWithMidFlightClear(() =>
      cacheOfflineSnapshot('reader', {
        snapshotAt: 2_000,
        articles: [
          {
            id: 'fenced-snapshot-article',
            url: 'https://example.com/fenced-snapshot-article',
            title: 'Fenced Snapshot Article',
          },
        ],
        savedArticles: [],
        digests: [
          {
            id: 'briefing-7',
            generatedAt: 2_000,
            payload: {
              windowDays: 7,
              aiGenerated: true,
              synthesisStatus: 'ai',
              totalArticles: 1,
              allArticles: [{ id: 'fenced-snapshot-article', title: 'Story' }],
            },
          },
        ],
      }),
    );
    expect(articlesStore.size).toBe(0);
    expect(memory.stores.get('digests')!.size).toBe(0);
  });

  it('stores and restores preBoostState on CachedArticle and evicts server-hidden crawled items after replay reconciliation', async () => {
    const {
      applyMutationsToCachedArticles,
      cacheOfflineSnapshot,
      reconcileReplayedOfflineMutations,
    } = await import('./store');

    await cacheArticles('reader', [
      {
        id: 'store-preboost-open-hidden',
        feed_id: 'feed-1',
        feed_enabled: true,
        url: 'https://example.com/store-preboost-open-hidden',
        title: 'Open Hidden Before Boost',
        content: '<p>Crawled prose</p>',
        body_origin: 'crawled',
        read: true,
        read_at: 10_000,
        saved: false,
        hidden: true,
        hide_on_open: true,
        hide_reason: 'hide_on_open',
        thumbs_up: false,
        boosted: false,
        thumbs_down: false,
        rejected: false,
      },
    ]);

    // Repeated boosts preserve the initial pre-boost baseline
    await applyMutationsToCachedArticles('reader', [
      { articleId: 'store-preboost-open-hidden', type: 'boost' },
      { articleId: 'store-preboost-open-hidden', type: 'boost' },
    ]);

    const whileBoosted = (await getCachedArticles('reader')).find(
      (item) => item.id === 'store-preboost-open-hidden',
    );
    expect(whileBoosted).toMatchObject({
      hidden: false,
      hide_on_open: false,
      hide_reason: null,
      thumbs_up: true,
      boosted: true,
      preBoostState: {
        hidden: true,
        hide_on_open: true,
        hide_reason: 'hide_on_open',
        rejected: false,
        thumbs_down: false,
      },
    });

    // Restoring pre-boost visibility on superseded unthumbs_up brings back hide_on_open + hidden and clears preBoostState
    await applyMutationsToCachedArticles('reader', [
      {
        articleId: 'store-preboost-open-hidden',
        type: 'unthumbs_up',
        restorePreBoost: true,
      },
    ]);

    const afterRestore = (await getCachedArticles('reader')).find(
      (item) => item.id === 'store-preboost-open-hidden',
    );
    expect(afterRestore).toMatchObject({
      hidden: true,
      hide_on_open: true,
      hide_reason: 'hide_on_open',
      thumbs_up: false,
      boosted: false,
      thumbs_down: false,
      rejected: false,
    });
    expect(afterRestore?.preBoostState).toBeUndefined();

    // Reconciling server after-state with hidden=true, rejected=true prevents crawled read retention in cacheOfflineSnapshot
    await reconcileReplayedOfflineMutations('reader', [
      {
        articleId: 'store-preboost-open-hidden',
        type: 'unthumbs_up',
        after: {
          read: true,
          readAt: 10_000,
          saved: false,
          savedAt: null,
          hidden: true,
          thumbsUp: false,
          boosted: false,
          thumbsDown: true,
          rejected: true,
        },
      },
    ]);

    await cacheOfflineSnapshot('reader', {
      articles: [],
      savedArticles: [],
      historyArticles: [],
      recoveryArticles: [],
    });

    expect(await getCachedArticles('reader')).toEqual([]);
  });

  it('preserves existing outbox save records and prior saved state during failed online save rollback while reverting optimistic saved: false when no outbox save exists', async () => {
    const { enqueueOfflineMutation, getOfflineMutations } =
      await import('./outbox');
    const { recordSettledOnlineSave } = await import('./online-saves');

    await activateOfflineUser('reader');

    // 1. Pre-existing 'save' record in outbox: failed online save rollback must keep outbox 'save' and saved: true
    await enqueueOfflineMutation('reader', {
      articleId: 'art-queued-save',
      type: 'save',
      articleSnapshot: {
        id: 'art-queued-save',
        url: 'https://example.com/art-queued-save',
        title: 'Queued Offline Save',
        saved: true,
      },
    });
    expect(
      (await getOfflineMutations('reader')).map(
        (m) => `${m.articleId}:${m.type}`,
      ),
    ).toEqual(['art-queued-save:save']);

    await applyMutationToCachedArticle('reader', 'art-queued-save', 'unsave', {
      rollbackFailedSave: true,
      previousSaved: false,
    });

    expect(
      (await getOfflineMutations('reader')).map(
        (m) => `${m.articleId}:${m.type}`,
      ),
    ).toEqual(['art-queued-save:save']);
    expect(await getCachedSavedArticles('reader')).toMatchObject([
      {
        id: 'art-queued-save',
        saved: true,
      },
    ]);

    // 2. Prior settled online save without an outbox record: failed duplicate online save rollback preserves saved: true and settled tracking
    await cacheArticles('reader', [
      {
        id: 'art-settled-save',
        url: 'https://example.com/art-settled-save',
        title: 'Settled Online Save',
        saved: true,
      },
    ]);
    recordSettledOnlineSave('reader', 'art-settled-save');

    await applyMutationToCachedArticle('reader', 'art-settled-save', 'unsave', {
      rollbackFailedSave: true,
      previousSaved: true,
    });

    expect(
      (await getCachedSavedArticles('reader')).map((item) => item.id),
    ).toContain('art-settled-save');

    // 3. Optimistic online save with NO outbox 'save' record and NO prior saved state: reverts saved: false
    await cacheArticles('reader', [
      {
        id: 'art-fresh-failed-save',
        url: 'https://example.com/art-fresh-failed-save',
        title: 'Fresh Optimistic Failed Save',
        saved: true,
      },
    ]);

    await applyMutationToCachedArticle(
      'reader',
      'art-fresh-failed-save',
      'unsave',
      {
        rollbackFailedSave: true,
        previousSaved: false,
      },
    );

    const freshAfterRollback = (await getCachedArticles('reader')).find(
      (item) => item.id === 'art-fresh-failed-save',
    );
    expect(freshAfterRollback?.saved).toBe(false);
    expect(
      (await getCachedSavedArticles('reader')).map((item) => item.id),
    ).not.toContain('art-fresh-failed-save');

    // 4. Explicit user 'unsave' in store.ts updates cached article state with zero writes to the outbox store,
    //    leaving both pending and processing 'save' mutations untouched (outbox.ts owns locked outbox writes).
    const processingSave = {
      id: 'offline-mutation-processing-save',
      idempotencyKey: 'idem-processing-save',
      scope: 'reader',
      articleId: 'art-processing-save',
      type: 'save' as const,
      dedupeKey: 'art-processing-save:save',
      sequence: 2,
      queuedAt: Date.now(),
      attempts: 1,
      nextAttemptAt: Date.now(),
      state: 'processing' as const,
      processingAt: Date.now(),
    };
    await cacheArticles('reader', [
      {
        id: 'art-processing-save',
        url: 'https://example.com/art-processing-save',
        title: 'Processing Offline Save',
        saved: true,
      },
    ]);
    await memory.putRecords('outbox', [processingSave]);
    const replaceSpy = vi.spyOn(memory, 'replaceRecords');
    const putSpy = vi.spyOn(memory, 'putRecords');
    try {
      await applyMutationToCachedArticle('reader', 'art-queued-save', 'unsave');
      await applyMutationToCachedArticle(
        'reader',
        'art-processing-save',
        'unsave',
      );
      expect(
        replaceSpy.mock.calls.filter(([storeName]) => storeName === 'outbox'),
      ).toEqual([]);
      expect(
        putSpy.mock.calls.filter(([storeName]) => storeName === 'outbox'),
      ).toEqual([]);
    } finally {
      replaceSpy.mockRestore();
      putSpy.mockRestore();
    }
    expect(
      (await getOfflineMutations('reader')).map(
        (m) => `${m.articleId}:${m.type}:${m.state}`,
      ),
    ).toEqual([
      'art-queued-save:save:pending',
      'art-processing-save:save:processing',
    ]);
    expect(
      (await getCachedSavedArticles('reader')).map((item) => item.id),
    ).not.toContain('art-queued-save');
    expect(
      (await getCachedSavedArticles('reader')).map((item) => item.id),
    ).not.toContain('art-processing-save');
  });

  it('defaults saved queries to newest by saved_at/updated_at/fetched_at, ranks saved read+unread uniformly, and ranks saved unread in streams', async () => {
    await cacheArticles('reader', [
      {
        id: 'saved-read-high-rank-oldest-save',
        url: 'https://example.com/saved-read-high',
        title: 'Saved Read High Rank Oldest Save',
        read: true,
        saved: true,
        published_at: 5_000,
        fetched_at: 1_000,
        saved_at: 1_000,
        offline_rank_score: 95,
      },
      {
        id: 'saved-unread-mid-rank-newest-save',
        url: 'https://example.com/saved-unread-mid',
        title: 'Saved Unread Mid Rank Newest Save',
        read: false,
        saved: true,
        published_at: 1_000,
        fetched_at: 2_000,
        saved_at: 4_000,
        offline_rank_score: 75,
      },
      {
        id: 'saved-unread-low-rank-updated-fallback',
        url: 'https://example.com/saved-updated-fallback',
        title: 'Saved Unread Updated Fallback',
        read: false,
        saved: true,
        published_at: 9_000,
        fetched_at: 1_500,
        updated_at: 3_000,
        saved_at: null,
        offline_rank_score: 40,
      },
      {
        id: 'saved-read-mid-rank-fetched-fallback',
        url: 'https://example.com/saved-fetched-fallback',
        title: 'Saved Read Fetched Fallback',
        read: true,
        saved: true,
        published_at: 8_000,
        fetched_at: 2_000,
        updated_at: null,
        saved_at: null,
        offline_rank_score: 60,
      },
      {
        id: 'unsaved-unread-top',
        url: 'https://example.com/unsaved-top',
        title: 'Unsaved Unread Top',
        read: false,
        saved: false,
        published_at: 2_000,
        fetched_at: 2_000,
        offline_rank_score: 85,
      },
      {
        id: 'unsaved-unread-bottom',
        url: 'https://example.com/unsaved-bottom',
        title: 'Unsaved Unread Bottom',
        read: false,
        saved: false,
        published_at: 6_000,
        fetched_at: 6_000,
        offline_rank_score: 50,
      },
    ]);

    // Default getCachedSavedArticles and getCachedArticles({ savedOnly: true }) use newest by saved_at -> updated_at -> fetched_at
    const defaultSavedIds = [
      'saved-unread-mid-rank-newest-save',
      'saved-unread-low-rank-updated-fallback',
      'saved-read-mid-rank-fetched-fallback',
      'saved-read-high-rank-oldest-save',
    ];
    expect(
      (await getCachedSavedArticles('reader')).map((item) => item.id),
    ).toEqual(defaultSavedIds);
    expect(
      (await getCachedArticles('reader', { savedOnly: true })).map(
        (item) => item.id,
      ),
    ).toEqual(defaultSavedIds);
    expect(
      (
        await getCachedArticles('reader', { savedOnly: true, sort: 'newest' })
      ).map((item) => item.id),
    ).toEqual(defaultSavedIds);

    // oldest orders ascending by saved_at -> updated_at -> fetched_at
    expect(
      (
        await getCachedArticles('reader', { savedOnly: true, sort: 'oldest' })
      ).map((item) => item.id),
    ).toEqual([...defaultSavedIds].reverse());

    // ranked on savedOnly orders uniformly by offline_rank_score without unread-first grouping
    expect(
      (
        await getCachedArticles('reader', { savedOnly: true, sort: 'ranked' })
      ).map((item) => item.id),
    ).toEqual([
      'saved-read-high-rank-oldest-save',
      'saved-unread-mid-rank-newest-save',
      'saved-read-mid-rank-fetched-fallback',
      'saved-unread-low-rank-updated-fallback',
    ]);

    // Stream sorting (savedOnly: false, unreadOnly: true) ranks saved unread alongside unsaved unread by offline_rank_score
    expect(
      (
        await getCachedArticles('reader', {
          visibleOnly: true,
          unreadOnly: true,
          sort: 'ranked',
        })
      ).map((item) => item.id),
    ).toEqual([
      'unsaved-unread-top',
      'saved-unread-mid-rank-newest-save',
      'unsaved-unread-bottom',
      'saved-unread-low-rank-updated-fallback',
    ]);
  });

  it('preserves cached ai_summary across subsequent metadata merges and stays compatible with records omitting ai_summary', async () => {
    // 1. Legacy record without ai_summary remains readable without adding an unexpected field
    await cacheArticles('reader', [
      {
        id: 'art-legacy-no-summary',
        url: 'https://example.com/legacy',
        title: 'Legacy Cached Article',
      },
    ]);
    const legacy = (await getCachedArticles('reader')).find(
      (item) => item.id === 'art-legacy-no-summary',
    );
    expect(legacy).toBeDefined();
    expect(legacy?.ai_summary).toBeUndefined();

    // 2. Article cached with ai_summary retains it when later merged with an incoming record omitting or nulling ai_summary
    await cacheArticles('reader', [
      {
        id: 'art-with-summary',
        url: 'https://example.com/with-summary',
        title: 'Summarized Article',
        ai_summary: 'First cached AI summary.',
      },
    ]);

    await cacheArticles('reader', [
      {
        id: 'art-with-summary',
        url: 'https://example.com/with-summary',
        title: 'Summarized Article',
        read: true,
      },
    ]);
    let merged = (await getCachedArticles('reader')).find(
      (item) => item.id === 'art-with-summary',
    );
    expect(merged?.ai_summary).toBe('First cached AI summary.');
    expect(merged?.read).toBe(true);

    await cacheArticles('reader', [
      {
        id: 'art-with-summary',
        url: 'https://example.com/with-summary',
        title: 'Summarized Article',
        ai_summary: null,
      },
    ]);
    merged = (await getCachedArticles('reader')).find(
      (item) => item.id === 'art-with-summary',
    );
    expect(merged?.ai_summary).toBe('First cached AI summary.');

    // 3. New regenerated non-empty ai_summary replaces the previous summary
    await cacheArticles('reader', [
      {
        id: 'art-with-summary',
        url: 'https://example.com/with-summary',
        title: 'Summarized Article',
        ai_summary: 'Regenerated AI summary.',
      },
    ]);
    merged = (await getCachedArticles('reader')).find(
      (item) => item.id === 'art-with-summary',
    );
    expect(merged?.ai_summary).toBe('Regenerated AI summary.');
  });

  it('enforces articleBodyBytes in trimArticles by stripping content from lower-priority pools before dropping records', async () => {
    await activateOfflineUser('reader');
    const body = '<p>' + 'x'.repeat(200) + '</p>'; // ~414 bytes UTF-16

    await cacheArticles(
      'reader',
      [
        {
          id: 'saved-art',
          url: 'https://example.com/saved-art',
          title: 'Saved Article',
          saved: true,
          saved_at: 5000,
          content: body,
        },
        {
          id: 'unread-new',
          url: 'https://example.com/unread-new',
          title: 'Unread New',
          read: false,
          published_at: 4000,
          content: body,
        },
        {
          id: 'read-old',
          url: 'https://example.com/read-old',
          title: 'Read Old',
          read: true,
          read_at: 2000,
          published_at: 2000,
          content: body,
        },
        {
          id: 'history-old',
          url: 'https://example.com/history-old',
          title: 'History Old',
          read: true,
          read_at: 1000,
          history_cached: true,
          content: body,
        },
        {
          id: 'recovery-old',
          url: 'https://example.com/recovery-old',
          title: 'Recovery Old',
          hidden: true,
          hide_reason: 'manual_hide',
          state_changed_at: 1500,
          content: body,
        },
      ],
      {
        // Budget enough for 2 bodies (~900 bytes), forcing lower-priority bodies to be stripped
        articleBodyBytes: 900,
      },
    );

    const cached = await getCachedArticles('reader');
    // All 5 records remain (none dropped), only lower-priority bodies stripped
    expect(cached).toHaveLength(5);
    const byId = new Map(cached.map((a) => [a.id, a]));
    expect(byId.get('saved-art')?.content).toBe(body);
    expect(byId.get('unread-new')?.content).toBe(body);
    expect(byId.get('recovery-old')?.content).toBeNull();
    expect(byId.get('history-old')?.content).toBeNull();
    expect(byId.get('read-old')?.content).toBeNull();
  });

  it('evicts cached data in strict priority order during commitArticleChanges and cacheDigest quota recovery while preserving outbox and pending-save articles', async () => {
    await activateOfflineUser('reader');
    const { enqueueOfflineMutation, getOfflineMutations } =
      await import('./outbox');

    const body = '<p>' + 'b'.repeat(400) + '</p>';
    await cacheArticles('reader', [
      {
        id: 'pending-save-art',
        url: 'https://example.com/pending-save-art',
        title: 'Pending Save',
        saved: false,
        read: true,
        history_cached: true,
        read_at: 100,
        content: body,
      },
      {
        id: 'tier1-history',
        url: 'https://example.com/tier1-history',
        title: 'Tier 1 History',
        read: true,
        read_at: 200,
        history_cached: true,
        content: body,
      },
      {
        id: 'tier1-recovery',
        url: 'https://example.com/tier1-recovery',
        title: 'Tier 1 Recovery',
        hidden: true,
        hide_reason: 'manual_hide',
        state_changed_at: 250,
        content: body,
      },
      {
        id: 'tier2-read',
        url: 'https://example.com/tier2-read',
        title: 'Tier 2 Read',
        read: true,
        read_at: 300,
        content: body,
      },
      {
        id: 'tier4-unread',
        url: 'https://example.com/tier4-unread',
        title: 'Tier 4 Unread',
        read: false,
        published_at: 400,
        content: body,
      },
    ]);

    await enqueueOfflineMutation('reader', {
      articleId: 'pending-save-art',
      type: 'save',
    });

    await cacheDigest('reader', {
      id: 'tier3-digest-old',
      generatedAt: 500,
      payload: { items: [{ id: 'x', title: 'Old Digest' }] },
    });

    // Simulate quota failure on first 3 digest writes, succeeding on 4th (after 3 passes)
    const originalReplace = memory.replaceRecords;
    let digestWriteFailures = 3;
    const replaceSpy = vi
      .spyOn(memory, 'replaceRecords')
      .mockImplementation(async (name, records, removed) => {
        if (
          name === 'digests' &&
          records.length > 0 &&
          digestWriteFailures > 0
        ) {
          digestWriteFailures -= 1;
          throw new DOMException('Quota exceeded', 'QuotaExceededError');
        }
        return originalReplace(name, records, removed);
      });

    try {
      await cacheDigest('reader', {
        id: 'new-digest',
        generatedAt: 1000,
        payload: { items: [{ id: 'y', title: 'New Digest' }] },
      });

      // Pass 1 evicted Tier 1 (history + recovery), Pass 2 stripped Tier 2 (read),
      // Pass 3 swept Tier 3 (old digest) + Tier 4 (unread body).
      const remainingArticles = await getCachedArticles('reader');
      const byId = new Map(remainingArticles.map((a) => [a.id, a]));
      expect(byId.has('tier1-history')).toBe(false);
      expect(byId.has('tier1-recovery')).toBe(false);
      expect(byId.get('tier2-read')?.content).toBeNull();
      expect(byId.get('tier4-unread')?.content).toBeNull();

      // Pending-save article and outbox mutation must be preserved intact
      expect(byId.get('pending-save-art')?.content).toBe(body);
      expect(byId.get('pending-save-art')?.saved).toBe(true);
      const outbox = await getOfflineMutations('reader');
      expect(outbox).toHaveLength(1);
      expect(outbox[0]?.articleId).toBe('pending-save-art');

      // Old digest was evicted, new digest succeeded
      const digests = await getCachedDigests('reader');
      expect(digests.map((d) => d.id)).toEqual(['new-digest']);
    } finally {
      replaceSpy.mockRestore();
    }
  });

  it('filters cached saved articles by inProgressOnly and applies reading_checkpoint monotonically by updatedAt', async () => {
    await activateOfflineUser('reader');
    const { enqueueOfflineMutation } = await import('./outbox');
    await cacheArticles('reader', [
      {
        id: 'saved-unstarted',
        url: 'https://example.com/saved-unstarted',
        title: 'Unstarted',
        saved: true,
        saved_at: 1_000,
      },
      {
        id: 'saved-mid',
        url: 'https://example.com/saved-mid',
        title: 'Mid Progress',
        saved: true,
        saved_at: 2_000,
        reading_progress_ratio: 0.42,
        reading_checkpoint_heading_id: 'platform-dynamics',
        reading_checkpoint_heading_text: 'Platform dynamics',
        reading_checkpoint_updated_at: 5_000,
      },
      {
        id: 'saved-finished',
        url: 'https://example.com/saved-finished',
        title: 'Finished',
        saved: true,
        saved_at: 3_000,
        reading_progress_ratio: 0.96,
        reading_checkpoint_updated_at: 5_000,
      },
      {
        id: 'unsaved-mid',
        url: 'https://example.com/unsaved-mid',
        title: 'Unsaved Mid',
        saved: false,
        reading_progress_ratio: 0.5,
        reading_checkpoint_updated_at: 5_000,
      },
    ]);

    const inProgress = await getCachedArticles('reader', {
      savedOnly: true,
      inProgressOnly: true,
    });
    expect(inProgress.map((a) => a.id)).toEqual(['saved-mid']);

    // Stale checkpoint update (older updatedAt) is ignored
    await enqueueOfflineMutation('reader', {
      articleId: 'saved-mid',
      type: 'reading_checkpoint',
      checkpoint: {
        ratio: 0.15,
        headingId: 'old-heading',
        headingText: 'Old heading',
        updatedAt: 4_000,
      },
    });
    const afterStale = await getCachedArticles('reader', {
      savedOnly: true,
      inProgressOnly: true,
    });
    expect(afterStale[0]).toMatchObject({
      id: 'saved-mid',
      reading_progress_ratio: 0.42,
      reading_checkpoint_heading_text: 'Platform dynamics',
      reading_checkpoint_updated_at: 5_000,
    });

    // Newer checkpoint update (newer updatedAt) advances cached state
    await enqueueOfflineMutation('reader', {
      articleId: 'saved-mid',
      type: 'reading_checkpoint',
      checkpoint: {
        ratio: 0.71,
        headingId: 'new-heading',
        headingText: 'New heading',
        updatedAt: 6_000,
      },
    });
    const afterNewer = await getCachedArticles('reader', {
      savedOnly: true,
      inProgressOnly: true,
    });
    expect(afterNewer[0]).toMatchObject({
      id: 'saved-mid',
      reading_progress_ratio: 0.71,
      reading_checkpoint_heading_text: 'New heading',
      reading_checkpoint_updated_at: 6_000,
    });
  });

  it('retains cached saved articles with pending reading_checkpoint mutations in reconcileArticlesWithOfflineState when inProgressOnly is true without resurrecting unsaved items or duplicating server items', async () => {
    await activateOfflineUser('reader');
    const { enqueueOfflineMutation } = await import('./outbox');
    const { reconcileArticlesWithOfflineState } = await import('./store');

    await cacheArticles('reader', [
      {
        id: 'server-in-progress',
        url: 'https://example.com/server-in-progress',
        title: 'Server In Progress',
        saved: true,
        saved_at: 3_000,
        reading_progress_ratio: 0.42,
        reading_checkpoint_heading_id: 'sec-1',
        reading_checkpoint_heading_text: 'Section 1',
        reading_checkpoint_updated_at: 4_000,
      },
      {
        id: 'offline-checkpoint-saved',
        url: 'https://example.com/offline-checkpoint-saved',
        title: 'Offline Checkpointed Saved',
        saved: true,
        saved_at: 2_000,
      },
      {
        id: 'offline-checkpoint-finished',
        url: 'https://example.com/offline-checkpoint-finished',
        title: 'Offline Finished Saved',
        saved: true,
        saved_at: 1_500,
      },
      {
        id: 'offline-checkpoint-unsaved',
        url: 'https://example.com/offline-checkpoint-unsaved',
        title: 'Offline Checkpointed Unsaved',
        saved: false,
      },
      {
        id: 'offline-checkpoint-pending-unsave',
        url: 'https://example.com/offline-checkpoint-pending-unsave',
        title: 'Offline Checkpointed Pending Unsave',
        saved: true,
        saved_at: 1_000,
      },
    ]);

    await enqueueOfflineMutation('reader', {
      articleId: 'server-in-progress',
      type: 'reading_checkpoint',
      checkpoint: {
        ratio: 0.55,
        headingId: 'sec-2',
        headingText: 'Section 2',
        updatedAt: 5_000,
      },
    });
    await enqueueOfflineMutation('reader', {
      articleId: 'offline-checkpoint-saved',
      type: 'reading_checkpoint',
      checkpoint: {
        ratio: 0.28,
        headingId: 'queued-offline',
        headingText: 'Queued offline',
        updatedAt: 5_000,
      },
    });
    await enqueueOfflineMutation('reader', {
      articleId: 'offline-checkpoint-finished',
      type: 'reading_checkpoint',
      checkpoint: {
        ratio: 0.97,
        headingId: 'end',
        headingText: 'End',
        updatedAt: 5_000,
      },
    });
    await enqueueOfflineMutation('reader', {
      articleId: 'offline-checkpoint-unsaved',
      type: 'reading_checkpoint',
      checkpoint: {
        ratio: 0.35,
        headingId: 'unsaved-sec',
        headingText: 'Unsaved section',
        updatedAt: 5_000,
      },
    });
    await enqueueOfflineMutation('reader', {
      articleId: 'offline-checkpoint-pending-unsave',
      type: 'reading_checkpoint',
      checkpoint: {
        ratio: 0.4,
        headingId: 'unsave-sec',
        headingText: 'Unsave section',
        updatedAt: 5_000,
      },
    });
    await enqueueOfflineMutation('reader', {
      articleId: 'offline-checkpoint-pending-unsave',
      type: 'unsave',
    });

    const serverSnapshot = [
      {
        id: 'server-in-progress',
        url: 'https://example.com/server-in-progress',
        title: 'Server In Progress',
        saved: true,
        saved_at: 3_000,
        reading_progress_ratio: 0.42,
        reading_checkpoint_heading_id: 'sec-1',
        reading_checkpoint_heading_text: 'Section 1',
        reading_checkpoint_updated_at: 4_000,
      },
    ];

    const reconciled = await reconcileArticlesWithOfflineState(
      'reader',
      serverSnapshot,
      {
        savedOnly: true,
        inProgressOnly: true,
        includeRetainedSaved: true,
        isFullSavedSnapshot: false,
      },
    );

    expect(reconciled.map((article) => article.id)).toEqual([
      'server-in-progress',
      'offline-checkpoint-saved',
    ]);
    expect(reconciled[0]).toMatchObject({
      id: 'server-in-progress',
      local_only: false,
      reading_progress_ratio: 0.55,
      reading_checkpoint_heading_text: 'Section 2',
    });
    expect(reconciled[1]).toMatchObject({
      id: 'offline-checkpoint-saved',
      local_only: true,
      saved: true,
      reading_progress_ratio: 0.28,
      reading_checkpoint_heading_text: 'Queued offline',
    });
  });

  it('retains pending unread offline saves in reconcileArticlesWithOfflineState when unreadOnly and includeRetainedSaved are true while excluding read cached saves', async () => {
    await activateOfflineUser('reader');
    const { enqueueOfflineMutation } = await import('./outbox');
    const { reconcileArticlesWithOfflineState } = await import('./store');

    await cacheArticles('reader', [
      {
        id: 'server-unread-saved',
        url: 'https://example.com/server-unread-saved',
        title: 'Server Unread Saved',
        read: false,
        saved: true,
        saved_at: 4_000,
      },
      {
        id: 'server-read-pending',
        url: 'https://example.com/server-read-pending',
        title: 'Server Read Pending',
        read: false,
        saved: true,
        saved_at: 3_500,
      },
      {
        id: 'offline-pending-unread-save',
        url: 'https://example.com/offline-pending-unread-save',
        title: 'Offline Pending Unread Save',
        read: false,
        saved: false,
        saved_at: 3_000,
      },
      {
        id: 'offline-cached-read-save',
        url: 'https://example.com/offline-cached-read-save',
        title: 'Offline Cached Read Save',
        read: true,
        saved: true,
        saved_at: 2_500,
        local_only: true,
      },
      {
        id: 'offline-pending-save-then-read',
        url: 'https://example.com/offline-pending-save-then-read',
        title: 'Offline Pending Save Then Read',
        read: false,
        saved: false,
        saved_at: 2_000,
      },
    ]);

    await enqueueOfflineMutation('reader', {
      articleId: 'server-read-pending',
      type: 'read',
    });
    await enqueueOfflineMutation('reader', {
      articleId: 'offline-pending-unread-save',
      type: 'save',
    });
    await enqueueOfflineMutation('reader', {
      articleId: 'offline-pending-save-then-read',
      type: 'save',
    });
    await enqueueOfflineMutation('reader', {
      articleId: 'offline-pending-save-then-read',
      type: 'read',
    });

    const serverSnapshot = [
      {
        id: 'server-unread-saved',
        url: 'https://example.com/server-unread-saved',
        title: 'Server Unread Saved',
        read: false,
        saved: true,
        saved_at: 4_000,
      },
      {
        id: 'server-read-pending',
        url: 'https://example.com/server-read-pending',
        title: 'Server Read Pending',
        read: false,
        saved: true,
        saved_at: 3_500,
      },
    ];

    const reconciled = await reconcileArticlesWithOfflineState(
      'reader',
      serverSnapshot,
      {
        savedOnly: true,
        unreadOnly: true,
        includeRetainedSaved: true,
        isFullSavedSnapshot: false,
      },
    );

    expect(reconciled.map((article) => article.id)).toEqual([
      'server-unread-saved',
      'offline-pending-unread-save',
    ]);
    expect(reconciled[0]).toMatchObject({
      id: 'server-unread-saved',
      local_only: false,
      read: false,
      saved: true,
    });
    expect(reconciled[1]).toMatchObject({
      id: 'offline-pending-unread-save',
      local_only: true,
      read: false,
      saved: true,
    });
  });

  it('sorts saved articles by offline_base_rank_score, keeps stream diversity, and preserves diversified scores across un-diversified merges', async () => {
    await cacheArticles('reader', [
      {
        id: 'saved-unread-penalized',
        feed_id: 'prolific',
        url: 'https://example.com/saved-unread-penalized',
        title: 'Saved Unread Penalized',
        read: false,
        saved: true,
        saved_at: 2_000,
        published_at: 2_000,
        offline_base_rank_score: 90,
        offline_rank_score: 75,
      },
      {
        id: 'saved-read-lower-base',
        feed_id: 'other',
        url: 'https://example.com/saved-read-lower-base',
        title: 'Saved Read Lower Base',
        read: true,
        saved: true,
        saved_at: 3_000,
        published_at: 3_000,
        offline_base_rank_score: 82,
        offline_rank_score: 82,
      },
      {
        id: 'saved-legacy-no-base',
        feed_id: 'legacy',
        url: 'https://example.com/saved-legacy-no-base',
        title: 'Saved Legacy No Base',
        read: true,
        saved: true,
        saved_at: 1_000,
        published_at: 1_000,
        offline_rank_score: 85,
      },
      {
        id: 'unsaved-unread-mid',
        feed_id: 'other',
        url: 'https://example.com/unsaved-unread-mid',
        title: 'Unsaved Unread Mid',
        read: false,
        saved: false,
        published_at: 4_000,
        offline_base_rank_score: 80,
        offline_rank_score: 80,
      },
    ]);

    // Saved ranked view uses offline_base_rank_score (90 > 85 fallback > 82)
    const savedRanked = await getCachedArticles('reader', {
      savedOnly: true,
      sort: 'ranked',
    });
    expect(savedRanked.map((a) => a.id)).toEqual([
      'saved-unread-penalized',
      'saved-legacy-no-base',
      'saved-read-lower-base',
    ]);

    // Stream ranked view still uses diversified offline_rank_score (80 > 75)
    const streamRanked = await getCachedArticles('reader', {
      visibleOnly: true,
      unreadOnly: true,
      sort: 'ranked',
    });
    expect(streamRanked.map((a) => a.id)).toEqual([
      'unsaved-unread-mid',
      'saved-unread-penalized',
    ]);

    // Un-diversified targeted update (missing offline_base_rank_score) must not overwrite cached diversified offline_rank_score
    await cacheArticles('reader', [
      {
        id: 'saved-unread-penalized',
        feed_id: 'prolific',
        url: 'https://example.com/saved-unread-penalized',
        title: 'Saved Unread Penalized',
        read: false,
        saved: true,
        offline_rank_score: 90,
      },
    ]);
    const afterUndiversified = await getCachedArticles('reader', {
      visibleOnly: true,
      unreadOnly: true,
      sort: 'ranked',
    });
    expect(afterUndiversified.map((a) => a.id)).toEqual([
      'unsaved-unread-mid',
      'saved-unread-penalized',
    ]);
    const kept = afterUndiversified.find(
      (a) => a.id === 'saved-unread-penalized',
    )!;
    expect(kept.offline_rank_score).toBe(75);
    expect(kept.offline_base_rank_score).toBe(90);

    // Reconciling via POST with an un-diversified payload preserves diversified score, while a diversified payload updates it
    await reconcileDismissedArticlesFromServer(
      'reader',
      ['saved-unread-penalized'],
      {
        fetchImpl: async () =>
          Response.json({
            articles: [
              {
                id: 'saved-unread-penalized',
                feed_id: 'prolific',
                url: 'https://example.com/saved-unread-penalized',
                title: 'Saved Unread Penalized',
                read: false,
                saved: true,
                offline_rank_score: 90,
              },
            ],
          }),
      },
    );
    const afterUndivReconcile = (
      await getCachedArticles('reader', { savedOnly: true, sort: 'ranked' })
    ).find((a) => a.id === 'saved-unread-penalized')!;
    expect(afterUndivReconcile.offline_rank_score).toBe(75);
    expect(afterUndivReconcile.offline_base_rank_score).toBe(90);

    // Authoritative diversified update (with both offline_base_rank_score and offline_rank_score) updates both
    await reconcileDismissedArticlesFromServer(
      'reader',
      ['saved-unread-penalized'],
      {
        fetchImpl: async () =>
          Response.json({
            articles: [
              {
                id: 'saved-unread-penalized',
                feed_id: 'prolific',
                url: 'https://example.com/saved-unread-penalized',
                title: 'Saved Unread Penalized',
                read: false,
                saved: true,
                offline_base_rank_score: 91,
                offline_rank_score: 88.5,
              },
            ],
          }),
      },
    );
    const afterDivReconcile = (
      await getCachedArticles('reader', { savedOnly: true, sort: 'ranked' })
    ).find((a) => a.id === 'saved-unread-penalized')!;
    expect(afterDivReconcile.offline_base_rank_score).toBe(91);
    expect(afterDivReconcile.offline_rank_score).toBe(88.5);
  });

  it('preserves and sanitizes matched_features for preference_model rows and clears them when hide_reason changes', async () => {
    const validFeature = {
      id: 'pref-topic-1',
      type: 'topic',
      label: 'topic:crypto',
      contribution: -1.75,
      active: true,
    };

    await cacheArticles('reader', [
      {
        id: 'auto-hidden-1',
        url: 'https://example.com/auto-hidden-1',
        title: 'Auto Hidden Story',
        hidden: true,
        hide_reason: 'preference_model',
        matched_features: [
          validFeature,
          // Invalid entries should be dropped by sanitization
          {
            id: '',
            type: 'topic',
            label: 'bad',
            contribution: -1,
            active: true,
          },
          {
            id: 'pref-nan',
            type: 'topic',
            label: 'bad-num',
            contribution: Number.NaN,
            active: true,
          },
        ],
      },
      {
        id: 'manual-hidden-1',
        url: 'https://example.com/manual-hidden-1',
        title: 'Manual Hidden Story',
        hidden: true,
        hide_reason: 'manual_hide',
        matched_features: [validFeature],
      },
    ]);

    const findCached = async (id: string) =>
      (await getCachedArticles('reader')).find((item) => item.id === id);

    const initialAuto = await findCached('auto-hidden-1');
    expect(initialAuto?.matched_features).toEqual([validFeature]);

    const initialManual = await findCached('manual-hidden-1');
    expect(initialManual?.matched_features).toBeUndefined();

    // Partial incoming update omitting matched_features preserves existing valid features
    await cacheArticles('reader', [
      {
        id: 'auto-hidden-1',
        url: 'https://example.com/auto-hidden-1',
        title: 'Auto Hidden Story',
        hidden: true,
        hide_reason: 'preference_model',
        read: true,
      },
    ]);
    expect((await findCached('auto-hidden-1'))?.matched_features).toEqual([
      validFeature,
    ]);

    // Updating matched_features (e.g. active -> false) is detected and persisted
    const archivedFeature = { ...validFeature, active: false };
    await cacheArticles('reader', [
      {
        id: 'auto-hidden-1',
        url: 'https://example.com/auto-hidden-1',
        title: 'Auto Hidden Story',
        hidden: true,
        hide_reason: 'preference_model',
        matched_features: [archivedFeature],
      },
    ]);
    expect((await findCached('auto-hidden-1'))?.matched_features).toEqual([
      archivedFeature,
    ]);

    // Unhiding / restoring clears matched_features
    await cacheArticles('reader', [
      {
        id: 'auto-hidden-1',
        url: 'https://example.com/auto-hidden-1',
        title: 'Auto Hidden Story',
        hidden: false,
        hide_reason: null,
      },
    ]);
    expect(
      (await findCached('auto-hidden-1'))?.matched_features,
    ).toBeUndefined();

    // Rejecting an auto-hidden article also clears matched_features
    await cacheArticles('reader', [
      {
        id: 'auto-hidden-2',
        url: 'https://example.com/auto-hidden-2',
        title: 'Auto Hidden Then Rejected',
        hidden: true,
        hide_reason: 'preference_model',
        matched_features: [validFeature],
      },
    ]);
    expect((await findCached('auto-hidden-2'))?.matched_features).toEqual([
      validFeature,
    ]);

    await cacheArticles('reader', [
      {
        id: 'auto-hidden-2',
        url: 'https://example.com/auto-hidden-2',
        title: 'Auto Hidden Then Rejected',
        hidden: true,
        rejected: true,
        thumbs_down: true,
        hide_reason: 'rejected',
      },
    ]);
    expect(
      (await findCached('auto-hidden-2'))?.matched_features,
    ).toBeUndefined();
  });

  it('preserves, hydrates, and sanitizes filter_rule metadata for filter_rule rows and clears it when hide_reason changes', async () => {
    const findCached = async (id: string) =>
      (await getCachedArticles('reader')).find((item) => item.id === id);

    // Initial snapshot-cached row without filter_rule metadata, plus invalid/non-filter_rule rows
    await cacheArticles('reader', [
      {
        id: 'filter-hidden-1',
        url: 'https://example.com/filter-hidden-1',
        title: 'Filter Hidden Story',
        hidden: true,
        hide_reason: 'filter_rule',
      },
      {
        id: 'filter-hidden-invalid',
        url: 'https://example.com/filter-hidden-invalid',
        title: 'Filter Hidden Empty Match',
        hidden: true,
        hide_reason: 'filter_rule',
        filter_rule_match: '   ',
        filter_rule_type: 'block',
        filter_rule_scope: 'global',
      },
      {
        id: 'manual-hidden-filter',
        url: 'https://example.com/manual-hidden-filter',
        title: 'Manual Hidden With Stale Rule',
        hidden: true,
        hide_reason: 'manual_hide',
        filter_rule_match: 'stale-rule',
        filter_rule_type: 'block',
        filter_rule_scope: 'feed',
      },
    ]);

    const invalidRow = await findCached('filter-hidden-invalid');
    expect(invalidRow?.filter_rule_match).toBeUndefined();
    expect(invalidRow?.filter_rule_type).toBeUndefined();
    expect(invalidRow?.filter_rule_scope).toBeUndefined();

    const manualRow = await findCached('manual-hidden-filter');
    expect(manualRow?.filter_rule_match).toBeUndefined();
    expect(manualRow?.filter_rule_type).toBeUndefined();
    expect(manualRow?.filter_rule_scope).toBeUndefined();

    // Hydrating filter_rule metadata over an otherwise-identical cached row must be detected and persisted
    await cacheArticles('reader', [
      {
        id: 'filter-hidden-1',
        url: 'https://example.com/filter-hidden-1',
        title: 'Filter Hidden Story',
        hidden: true,
        hide_reason: 'filter_rule',
        filter_rule_match: '  sponsored  ',
        filter_rule_type: 'block',
        filter_rule_scope: 'feed',
      },
    ]);
    const hydrated = await findCached('filter-hidden-1');
    expect(hydrated?.filter_rule_match).toBe('sponsored');
    expect(hydrated?.filter_rule_type).toBe('block');
    expect(hydrated?.filter_rule_scope).toBe('feed');

    // Partial incoming update omitting filter_rule_* preserves existing metadata
    await cacheArticles('reader', [
      {
        id: 'filter-hidden-1',
        url: 'https://example.com/filter-hidden-1',
        title: 'Filter Hidden Story',
        hidden: true,
        hide_reason: 'filter_rule',
        read: true,
      },
    ]);
    const afterPartial = await findCached('filter-hidden-1');
    expect(afterPartial?.filter_rule_match).toBe('sponsored');
    expect(afterPartial?.filter_rule_type).toBe('block');
    expect(afterPartial?.filter_rule_scope).toBe('feed');

    // Updating only filter_rule_scope / filter_rule_type is detected and persisted
    await cacheArticles('reader', [
      {
        id: 'filter-hidden-1',
        url: 'https://example.com/filter-hidden-1',
        title: 'Filter Hidden Story',
        hidden: true,
        hide_reason: 'filter_rule',
        read: true,
        filter_rule_match: 'sponsored',
        filter_rule_type: 'keep',
        filter_rule_scope: 'global',
      },
    ]);
    const afterRuleUpdate = await findCached('filter-hidden-1');
    expect(afterRuleUpdate?.filter_rule_match).toBe('sponsored');
    expect(afterRuleUpdate?.filter_rule_type).toBe('keep');
    expect(afterRuleUpdate?.filter_rule_scope).toBe('global');

    // Unhiding / restoring clears all three filter-rule fields
    await cacheArticles('reader', [
      {
        id: 'filter-hidden-1',
        url: 'https://example.com/filter-hidden-1',
        title: 'Filter Hidden Story',
        hidden: false,
        hide_reason: null,
      },
    ]);
    const afterRestore = await findCached('filter-hidden-1');
    expect(afterRestore?.filter_rule_match).toBeUndefined();
    expect(afterRestore?.filter_rule_type).toBeUndefined();
    expect(afterRestore?.filter_rule_scope).toBeUndefined();

    // Rejecting a filter-hidden article also clears all three filter-rule fields
    await cacheArticles('reader', [
      {
        id: 'filter-hidden-2',
        url: 'https://example.com/filter-hidden-2',
        title: 'Filter Hidden Then Rejected',
        hidden: true,
        hide_reason: 'filter_rule',
        filter_rule_match: 'crypto',
        filter_rule_type: 'block',
        filter_rule_scope: 'global',
      },
    ]);
    expect((await findCached('filter-hidden-2'))?.filter_rule_match).toBe(
      'crypto',
    );

    await cacheArticles('reader', [
      {
        id: 'filter-hidden-2',
        url: 'https://example.com/filter-hidden-2',
        title: 'Filter Hidden Then Rejected',
        hidden: true,
        rejected: true,
        thumbs_down: true,
        hide_reason: 'rejected',
      },
    ]);
    const afterReject = await findCached('filter-hidden-2');
    expect(afterReject?.filter_rule_match).toBeUndefined();
    expect(afterReject?.filter_rule_type).toBeUndefined();
    expect(afterReject?.filter_rule_scope).toBeUndefined();
  });

  it('overlays pending, processing, 401-blocked, and retained 404 save outbox mutations in sequence order across all cached article readers without mutating stored rows', async () => {
    await activateOfflineUser('reader');
    await persistOfflineGlobalSettings('reader', { hideOnOpen: true });
    await cacheArticles('reader', [
      {
        id: 'art-seq',
        url: 'https://example.com/art-seq',
        title: 'Sequence Article',
        read: false,
        hidden: false,
        saved: false,
      },
      {
        id: 'art-processing-hide',
        url: 'https://example.com/art-processing-hide',
        title: 'Processing Hide',
        read: false,
        hidden: false,
        saved: false,
      },
      {
        id: 'art-401-read',
        url: 'https://example.com/art-401-read',
        title: '401 Blocked Read',
        read: false,
        hidden: false,
        saved: false,
      },
      {
        id: 'art-404-save',
        url: 'https://example.com/art-404-save',
        title: 'Retained 404 Save',
        read: false,
        hidden: false,
        saved: false,
      },
      {
        id: 'art-open-hide',
        url: 'https://example.com/art-open-hide',
        title: 'Open Auto-Hide',
        read: false,
        hidden: false,
        saved: false,
      },
      {
        id: 'art-ignored',
        url: 'https://example.com/art-ignored',
        title: 'Ignored Failed And Foreign Scope',
        read: false,
        hidden: false,
        saved: false,
      },
    ]);

    const rawBefore = memory.stores
      .get('articles')!
      .get('reader\u0000art-seq') as CachedArticle;
    expect(rawBefore.saved).toBe(false);
    expect(rawBefore.read).toBe(false);

    // Seed outbox directly (simulating a committed outbox batch whose article cache mirror failed or was interrupted)
    await memory.putRecords('outbox', [
      // Out-of-order insertion to verify sequence ordering: save (seq 1) then unsave (seq 2) then save (seq 3) + read (seq 4)
      {
        id: 'mut-seq-3',
        idempotencyKey: 'idem-seq-3',
        scope: 'reader',
        articleId: 'art-seq',
        type: 'save',
        dedupeKey: 'art-seq:save',
        sequence: 3,
        queuedAt: 3_000,
        attempts: 0,
        nextAttemptAt: 0,
        state: 'pending',
      },
      {
        id: 'mut-seq-1',
        idempotencyKey: 'idem-seq-1',
        scope: 'reader',
        articleId: 'art-seq',
        type: 'save',
        dedupeKey: 'art-seq:save:1',
        sequence: 1,
        queuedAt: 1_000,
        attempts: 0,
        nextAttemptAt: 0,
        state: 'pending',
      },
      {
        id: 'mut-seq-2',
        idempotencyKey: 'idem-seq-2',
        scope: 'reader',
        articleId: 'art-seq',
        type: 'unsave',
        dedupeKey: 'art-seq:unsave',
        sequence: 2,
        queuedAt: 2_000,
        attempts: 0,
        nextAttemptAt: 0,
        state: 'pending',
      },
      {
        id: 'mut-seq-4',
        idempotencyKey: 'idem-seq-4',
        scope: 'reader',
        articleId: 'art-seq',
        type: 'read',
        dedupeKey: 'art-seq:read',
        sequence: 4,
        queuedAt: 4_000,
        attempts: 0,
        nextAttemptAt: 0,
        state: 'pending',
      },
      {
        id: 'mut-processing-hide',
        idempotencyKey: 'idem-processing-hide',
        scope: 'reader',
        articleId: 'art-processing-hide',
        type: 'hide',
        dedupeKey: 'art-processing-hide:hide',
        sequence: 5,
        queuedAt: 5_000,
        attempts: 1,
        nextAttemptAt: 0,
        state: 'processing',
      },
      {
        id: 'mut-401-read',
        idempotencyKey: 'idem-401-read',
        scope: 'reader',
        articleId: 'art-401-read',
        type: 'read',
        dedupeKey: 'art-401-read:read',
        sequence: 6,
        queuedAt: 6_000,
        attempts: 1,
        nextAttemptAt: 0,
        state: 'blocked',
        blockedStatus: 401,
      },
      {
        id: 'mut-404-save',
        idempotencyKey: 'idem-404-save',
        scope: 'reader',
        articleId: 'art-404-save',
        type: 'save',
        dedupeKey: 'art-404-save:save',
        sequence: 7,
        queuedAt: 7_000,
        attempts: 1,
        nextAttemptAt: 0,
        state: 'blocked',
        blockedStatus: 404,
      },
      {
        id: 'mut-open-hide',
        idempotencyKey: 'idem-open-hide',
        scope: 'reader',
        articleId: 'art-open-hide',
        type: 'open',
        dedupeKey: 'art-open-hide:open',
        sequence: 8,
        queuedAt: 8_000,
        attempts: 0,
        nextAttemptAt: 0,
        state: 'pending',
      },
      // Conflict mutation, non-401/non-404-save blocked mutation, and foreign scope mutation must be ignored
      {
        id: 'mut-conflict-hide',
        idempotencyKey: 'idem-conflict-hide',
        scope: 'reader',
        articleId: 'art-ignored',
        type: 'hide',
        dedupeKey: 'art-ignored:hide:conflict',
        sequence: 9,
        queuedAt: 9_000,
        attempts: 3,
        nextAttemptAt: 0,
        state: 'conflict',
      },
      {
        id: 'mut-404-hide',
        idempotencyKey: 'idem-404-hide',
        scope: 'reader',
        articleId: 'art-ignored',
        type: 'hide',
        dedupeKey: 'art-ignored:hide:404',
        sequence: 10,
        queuedAt: 10_000,
        attempts: 1,
        nextAttemptAt: 0,
        state: 'blocked',
        blockedStatus: 404,
      },
      {
        id: 'mut-other-scope',
        idempotencyKey: 'idem-other-scope',
        scope: 'other-user',
        articleId: 'art-ignored',
        type: 'hide',
        dedupeKey: 'art-ignored:hide:other',
        sequence: 11,
        queuedAt: 11_000,
        attempts: 0,
        nextAttemptAt: 0,
        state: 'pending',
      },
    ] satisfies OfflineMutation[]);

    const visible = await getCachedArticles('reader', { visibleOnly: true });
    expect(visible.map((article) => article.id).sort()).toEqual([
      'art-401-read',
      'art-404-save',
      'art-ignored',
      'art-seq',
    ]);

    const saved = await getCachedSavedArticles('reader');
    expect(saved.map((article) => article.id).sort()).toEqual([
      'art-404-save',
      'art-seq',
    ]);

    const history = await getCachedHistoryArticles('reader');
    expect(history.map((article) => article.id)).toEqual([
      'art-open-hide',
      'art-401-read',
      'art-seq',
    ]);

    const openArticle = await getCachedArticleById('reader', 'art-open-hide');
    expect(openArticle).toMatchObject({
      id: 'art-open-hide',
      read: true,
      hidden: true,
      hide_on_open: true,
      hide_reason: 'hide_on_open',
    });

    const seqArticle = await getCachedArticleById('reader', 'art-seq');
    expect(seqArticle).toMatchObject({
      id: 'art-seq',
      saved: true,
      read: true,
      read_at: 4_000,
    });

    const ignoredArticle = await getCachedArticleById('reader', 'art-ignored');
    expect(ignoredArticle).toMatchObject({
      id: 'art-ignored',
      hidden: false,
      read: false,
      saved: false,
    });

    // Verify stored row was not mutated in place
    const rawAfter = memory.stores
      .get('articles')!
      .get('reader\u0000art-seq') as CachedArticle;
    expect(rawAfter.saved).toBe(false);
    expect(rawAfter.read).toBe(false);
  });

  it('reports cached counts, limits, last snapshot time, pending outbox, image count, and storage estimate in getOfflineStorageSummary', async () => {
    const { enqueueOfflineMutation } = await import('./outbox');
    await activateOfflineUser('reader');
    const snapshotAt = 1_750_000_000_000;
    await cacheOfflineSnapshot('reader', {
      snapshotAt,
      articles: [
        {
          id: 'unread-1',
          url: 'https://example.com/u1',
          title: 'Unread 1',
          read: false,
        },
        {
          id: 'read-1',
          url: 'https://example.com/r1',
          title: 'Read 1',
          read: true,
        },
      ],
      savedArticles: [
        {
          id: 'saved-1',
          url: 'https://example.com/s1',
          title: 'Saved 1',
          saved: true,
          read: true,
        },
      ],
      digests: [
        {
          id: 'digest-1',
          generatedAt: snapshotAt,
          payload: { ok: true },
        },
      ],
    });
    await enqueueOfflineMutation('reader', {
      articleId: 'unread-1',
      type: 'save',
    });

    const originalCaches = globalThis.caches;
    const originalNavigator = globalThis.navigator;
    try {
      Object.defineProperty(globalThis, 'caches', {
        configurable: true,
        value: {
          keys: vi.fn(async () => ['feed-me-maybe-article-images-v1']),
          open: vi.fn(async () => ({
            keys: vi.fn(async () => [
              new Request('https://cdn.example.net/a.jpg'),
              new Request('https://cdn.example.net/b.jpg'),
            ]),
          })),
        },
      });
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: {
          onLine: true,
          storage: {
            estimate: vi.fn(async () => ({
              usage: 9_850_000,
              quota: 500_000_000,
            })),
          },
        },
      });

      const summary = await getOfflineStorageSummary('reader');
      expect(summary).toEqual({
        articleCount: 3,
        unreadArticleCount: 1,
        savedArticleCount: 2,
        digestCount: 1,
        imageCount: 2,
        lastSnapshotAt: snapshotAt,
        pendingOutboxCount: 1,
        storageEstimate: {
          usageBytes: 9_850_000,
          quotaBytes: 500_000_000,
        },
        limits: {
          articles: 150,
          savedArticles: 100,
          digests: 8,
          images: 150,
          articleBodyBytes: 12 * 1024 * 1024,
        },
      });

      // Gracefully omits imageCount and storageEstimate when unsupported
      Object.defineProperty(globalThis, 'caches', {
        configurable: true,
        value: undefined,
      });
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: { onLine: true },
      });
      const restricted = await getOfflineStorageSummary('reader');
      expect(restricted.imageCount).toBeNull();
      expect(restricted.storageEstimate).toBeNull();
    } finally {
      Object.defineProperty(globalThis, 'caches', {
        configurable: true,
        value: originalCaches,
      });
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: originalNavigator,
      });
    }
  });

  it('clears scoped articles, digests, snapshot metadata, and image cache without signing out or deleting pending outbox mutations', async () => {
    const { enqueueOfflineMutation } = await import('./outbox');
    await activateOfflineUser('reader');
    const snapshotAt = 1_750_000_123_000;
    await cacheOfflineSnapshot('reader', {
      snapshotAt,
      articles: [
        {
          id: 'art-1',
          url: 'https://example.com/1',
          title: 'Article 1',
          read: false,
        },
      ],
      savedArticles: [
        {
          id: 'saved-1',
          url: 'https://example.com/s1',
          title: 'Saved 1',
          saved: true,
        },
      ],
      digests: [
        {
          id: 'digest-1',
          generatedAt: snapshotAt,
          payload: { summary: 'weekly' },
        },
      ],
    });
    await enqueueOfflineMutation('reader', {
      articleId: 'art-1',
      type: 'save',
    });

    const deletedCacheNames: string[] = [];
    const postMessage = vi.fn();
    const removeLocalItem = vi.fn();
    const originalCaches = globalThis.caches;
    const originalNavigator = globalThis.navigator;
    const originalLocalStorage = globalThis.localStorage;
    try {
      Object.defineProperty(globalThis, 'caches', {
        configurable: true,
        value: {
          keys: vi.fn(async () => ['feed-me-maybe-article-images-v1']),
          delete: vi.fn(async (name: string) => {
            deletedCacheNames.push(name);
            return true;
          }),
          open: vi.fn(async () => ({ keys: vi.fn(async () => []) })),
        },
      });
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: {
          onLine: true,
          serviceWorker: {
            controller: { postMessage },
          },
        },
      });
      Object.defineProperty(globalThis, 'localStorage', {
        configurable: true,
        value: {
          length: 1,
          key: () => 'feed-me-maybe:reading-progress',
          removeItem: removeLocalItem,
        },
      });

      await clearOfflineCache('reader');

      expect(memory.meta.get('active-scope')).toBe('reader');
      expect(await getCachedArticles('reader')).toHaveLength(0);
      expect(await getCachedDigests('reader')).toHaveLength(0);
      expect(deletedCacheNames).toEqual(['feed-me-maybe-article-images-v1']);
      expect(postMessage).toHaveBeenCalledWith({
        type: 'FEED_ME_MAYBE_CLEAR_PRIVATE_DATA',
      });
      expect(removeLocalItem).not.toHaveBeenCalled();

      const summary = await getOfflineStorageSummary('reader');
      expect(summary.articleCount).toBe(0);
      expect(summary.savedArticleCount).toBe(0);
      expect(summary.digestCount).toBe(0);
      expect(summary.lastSnapshotAt).toBeNull();
      expect(summary.pendingOutboxCount).toBe(1);
    } finally {
      Object.defineProperty(globalThis, 'caches', {
        configurable: true,
        value: originalCaches,
      });
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: originalNavigator,
      });
      Object.defineProperty(globalThis, 'localStorage', {
        configurable: true,
        value: originalLocalStorage,
      });
    }
  });

  it('prefetches hero images for saved articles before unread articles with concurrency 4, skipping cached URLs and handling no-cors fallback', async () => {
    await activateOfflineUser('reader');
    const cachedEntries = new Map<string, Response>([
      [
        'https://cdn.example.net/already-cached.jpg',
        new Response('cached', { status: 200 }),
      ],
    ]);
    const fetchOrder: string[] = [];
    let activeFetches = 0;
    let maxConcurrentFetches = 0;

    const originalCaches = globalThis.caches;
    const originalLocation = globalThis.location;
    try {
      Object.defineProperty(globalThis, 'location', {
        configurable: true,
        value: new URL('https://app.example.com/settings'),
      });
      Object.defineProperty(globalThis, 'caches', {
        configurable: true,
        value: {
          open: vi.fn(async () => ({
            keys: vi.fn(async () =>
              [...cachedEntries.keys()].map((url) => new Request(url)),
            ),
            match: vi.fn(async (url: string) => cachedEntries.get(url)),
            put: vi.fn(async (url: string, response: Response) => {
              cachedEntries.set(url, response);
            }),
          })),
        },
      });

      const fetchImpl: typeof fetch = vi.fn(async (input, init) => {
        const url = String(input);
        if (url === '/api/offline/articles') {
          return new Response(
            JSON.stringify({
              snapshotAt: 1_750_000_200_000,
              savedArticles: [
                {
                  id: 's1',
                  url: 'https://example.com/s1',
                  title: 'Saved 1',
                  saved: true,
                  image_url: 'https://cdn.example.net/saved-1.jpg',
                },
                {
                  id: 's2',
                  url: 'https://example.com/s2',
                  title: 'Saved 2',
                  saved: true,
                  image_url: 'https://cdn.example.net/already-cached.jpg',
                },
                {
                  id: 's3',
                  url: 'https://example.com/s3',
                  title: 'Saved 3 (CORS blocked)',
                  saved: true,
                  image_url: 'https://cdn.example.net/cors-only-opaque.jpg',
                },
                {
                  id: 's4',
                  url: 'https://example.com/s4',
                  title: 'Saved 4 (same origin ignored)',
                  saved: true,
                  image_url: 'https://app.example.com/local.png',
                },
              ],
              articles: [
                {
                  id: 'u1',
                  url: 'https://example.com/u1',
                  title: 'Unread 1',
                  image_url: 'https://cdn.example.net/unread-1.jpg',
                },
                {
                  id: 'u2',
                  url: 'https://example.com/u2',
                  title: 'Unread 2',
                  image_url: 'https://cdn.example.net/unread-2.jpg',
                },
                {
                  id: 'u3',
                  url: 'https://example.com/u3',
                  title: 'Unread 3',
                  image_url: 'https://cdn.example.net/unread-3.jpg',
                },
                {
                  id: 'u4',
                  url: 'https://example.com/u4',
                  title: 'Unread 4',
                  image_url: 'https://cdn.example.net/unread-4.jpg',
                },
              ],
              digests: [],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }

        if (
          url === 'https://cdn.example.net/cors-only-opaque.jpg' &&
          init?.mode === 'cors'
        ) {
          throw new TypeError('CORS blocked');
        }

        fetchOrder.push(`${url}:${init?.mode ?? 'default'}`);
        activeFetches += 1;
        maxConcurrentFetches = Math.max(maxConcurrentFetches, activeFetches);
        await new Promise((resolve) => setTimeout(resolve, 10));
        activeFetches -= 1;

        if (init?.mode === 'no-cors') {
          return {
            type: 'opaque',
            ok: false,
            status: 0,
          } as unknown as Response;
        }
        return new Response('img-bytes', { status: 200 });
      });

      const ok = await refreshOfflineArticleBodies('reader', fetchImpl);
      expect(ok).toBe(true);
      await vi.waitFor(() => {
        expect(cachedEntries.has('https://cdn.example.net/saved-1.jpg')).toBe(
          true,
        );
        expect(
          cachedEntries.has('https://cdn.example.net/cors-only-opaque.jpg'),
        ).toBe(true);
        expect(cachedEntries.has('https://cdn.example.net/unread-4.jpg')).toBe(
          true,
        );
      });
      expect(maxConcurrentFetches).toBeLessThanOrEqual(4);
      expect(fetchOrder[0]).toBe('https://cdn.example.net/saved-1.jpg:cors');
      expect(fetchOrder).toContain(
        'https://cdn.example.net/cors-only-opaque.jpg:no-cors',
      );
      expect(
        fetchOrder.some((entry) => entry.includes('already-cached.jpg')),
      ).toBe(false);
      expect(fetchOrder.some((entry) => entry.includes('local.png'))).toBe(
        false,
      );
    } finally {
      abortActiveHeroImagePrefetches();
      Object.defineProperty(globalThis, 'caches', {
        configurable: true,
        value: originalCaches,
      });
      Object.defineProperty(globalThis, 'location', {
        configurable: true,
        value: originalLocation,
      });
    }
  });

  it('resolves refreshOfflineArticleBodies immediately when hero image fetches hang and aborts in-flight fetches on clearOfflineCache', async () => {
    await activateOfflineUser('reader');
    const cachedEntries = new Map<string, Response>();
    let abortedSignal: AbortSignal | undefined;
    let resolveStarted!: () => void;
    const imageFetchStarted = new Promise<void>((resolve) => {
      resolveStarted = resolve;
    });

    const originalCaches = globalThis.caches;
    try {
      Object.defineProperty(globalThis, 'caches', {
        configurable: true,
        value: {
          keys: vi.fn(async () => ['feed-me-maybe-article-images-v1']),
          delete: vi.fn(async () => {
            cachedEntries.clear();
            return true;
          }),
          open: vi.fn(async () => ({
            keys: vi.fn(async () => []),
            put: vi.fn(async (url: string, response: Response) => {
              cachedEntries.set(url, response);
            }),
          })),
        },
      });

      const fetchImpl: typeof fetch = vi.fn(async (input, init) => {
        const url = String(input);
        if (url === '/api/offline/articles') {
          return new Response(
            JSON.stringify({
              snapshotAt: 1_750_000_300_000,
              savedArticles: [
                {
                  id: 's1',
                  url: 'https://example.com/s1',
                  title: 'Saved 1',
                  saved: true,
                  image_url: 'https://cdn.example.net/slow-hero.jpg',
                },
              ],
              articles: [],
              digests: [],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }

        abortedSignal = init?.signal ?? undefined;
        resolveStarted();
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'));
          });
        });
      });

      const ok = await refreshOfflineArticleBodies('reader', fetchImpl);
      expect(ok).toBe(true);
      await imageFetchStarted;
      await clearOfflineCache('reader');

      expect(abortedSignal?.aborted).toBe(true);
      expect(cachedEntries.size).toBe(0);
    } finally {
      abortActiveHeroImagePrefetches();
      Object.defineProperty(globalThis, 'caches', {
        configurable: true,
        value: originalCaches,
      });
    }
  });

  it('aborts in-flight hero image prefetches when clearOfflinePrivateData runs and prevents cache writes', async () => {
    await activateOfflineUser('reader');
    const cachedEntries = new Map<string, Response>();
    let abortedSignal: AbortSignal | undefined;
    let resolveStarted!: () => void;
    const imageFetchStarted = new Promise<void>((resolve) => {
      resolveStarted = resolve;
    });

    const originalCaches = globalThis.caches;
    try {
      Object.defineProperty(globalThis, 'caches', {
        configurable: true,
        value: {
          keys: vi.fn(async () => ['feed-me-maybe-article-images-v1']),
          delete: vi.fn(async () => {
            cachedEntries.clear();
            return true;
          }),
          open: vi.fn(async () => ({
            keys: vi.fn(async () => []),
            put: vi.fn(async (url: string, response: Response) => {
              cachedEntries.set(url, response);
            }),
          })),
        },
      });

      const fetchImpl: typeof fetch = vi.fn(async (input, init) => {
        const url = String(input);
        if (url === '/api/offline/articles') {
          return new Response(
            JSON.stringify({
              snapshotAt: 1_750_000_310_000,
              savedArticles: [
                {
                  id: 's1',
                  url: 'https://example.com/s1',
                  title: 'Saved 1',
                  saved: true,
                  image_url: 'https://cdn.example.net/private-hero.jpg',
                },
              ],
              articles: [],
              digests: [],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }

        abortedSignal = init?.signal ?? undefined;
        resolveStarted();
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'));
          });
        });
      });

      const ok = await refreshOfflineArticleBodies('reader', fetchImpl);
      expect(ok).toBe(true);
      await imageFetchStarted;
      await clearOfflinePrivateData();

      expect(abortedSignal?.aborted).toBe(true);
      expect(cachedEntries.size).toBe(0);
    } finally {
      abortActiveHeroImagePrefetches();
      Object.defineProperty(globalThis, 'caches', {
        configurable: true,
        value: originalCaches,
      });
    }
  });

  it('supersedes an in-flight hero image prefetch run when a newer snapshot commits so two worker pools never run concurrently', async () => {
    await activateOfflineUser('reader');
    const cachedEntries = new Map<string, Response>();
    let firstRunSignal: AbortSignal | undefined;
    let firstRunActive = false;
    let secondRunOverlappedFirst = false;
    let resolveFirstStarted!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      resolveFirstStarted = resolve;
    });

    const originalCaches = globalThis.caches;
    try {
      Object.defineProperty(globalThis, 'caches', {
        configurable: true,
        value: {
          open: vi.fn(async () => ({
            keys: vi.fn(async () => []),
            put: vi.fn(async (url: string, response: Response) => {
              cachedEntries.set(url, response);
            }),
          })),
        },
      });

      const firstFetch: typeof fetch = vi.fn(async (input, init) => {
        const url = String(input);
        if (url === '/api/offline/articles') {
          return new Response(
            JSON.stringify({
              snapshotAt: 1_750_000_400_000,
              savedArticles: [
                {
                  id: 'old-1',
                  url: 'https://example.com/old-1',
                  title: 'Old 1',
                  saved: true,
                  image_url: 'https://cdn.example.net/old-1.jpg',
                },
                {
                  id: 'old-2',
                  url: 'https://example.com/old-2',
                  title: 'Old 2',
                  saved: true,
                  image_url: 'https://cdn.example.net/old-2.jpg',
                },
              ],
              articles: [],
              digests: [],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        firstRunSignal = init?.signal ?? undefined;
        firstRunActive = true;
        resolveFirstStarted();
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            firstRunActive = false;
            reject(new DOMException('Aborted', 'AbortError'));
          });
        });
      });

      const secondFetch: typeof fetch = vi.fn(async (input) => {
        const url = String(input);
        if (url === '/api/offline/articles') {
          return new Response(
            JSON.stringify({
              snapshotAt: 1_750_000_405_000,
              savedArticles: [
                {
                  id: 'new-1',
                  url: 'https://example.com/new-1',
                  title: 'New 1',
                  saved: true,
                  image_url: 'https://cdn.example.net/new-1.jpg',
                },
              ],
              articles: [],
              digests: [],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (firstRunActive) {
          secondRunOverlappedFirst = true;
        }
        return new Response('new-img-bytes', { status: 200 });
      });

      expect(await refreshOfflineArticleBodies('reader', firstFetch)).toBe(
        true,
      );
      await firstStarted;

      expect(await refreshOfflineArticleBodies('reader', secondFetch)).toBe(
        true,
      );
      expect(firstRunSignal?.aborted).toBe(true);

      await vi.waitFor(() => {
        expect(cachedEntries.has('https://cdn.example.net/new-1.jpg')).toBe(
          true,
        );
      });
      expect(secondRunOverlappedFirst).toBe(false);
      expect(cachedEntries.has('https://cdn.example.net/old-1.jpg')).toBe(
        false,
      );
      expect(cachedEntries.has('https://cdn.example.net/old-2.jpg')).toBe(
        false,
      );
    } finally {
      abortActiveHeroImagePrefetches();
      Object.defineProperty(globalThis, 'caches', {
        configurable: true,
        value: originalCaches,
      });
    }
  });

  it('enforces the 30-second batch deadline on detached hero image prefetching and skips prefetch when prefetchHeroImages is false', async () => {
    await activateOfflineUser('reader');
    const cachedEntries = new Map<string, Response>();
    const requestedImages: string[] = [];

    const originalCaches = globalThis.caches;
    try {
      Object.defineProperty(globalThis, 'caches', {
        configurable: true,
        value: {
          open: vi.fn(async () => ({
            keys: vi.fn(async () => []),
            put: vi.fn(async (url: string, response: Response) => {
              cachedEntries.set(url, response);
            }),
          })),
        },
      });

      const disabledFetch: typeof fetch = vi.fn(async (input) => {
        const url = String(input);
        if (url === '/api/offline/articles') {
          return new Response(
            JSON.stringify({
              snapshotAt: 1_750_000_500_000,
              savedArticles: [
                {
                  id: 's-disabled',
                  url: 'https://example.com/s-disabled',
                  title: 'Disabled',
                  saved: true,
                  image_url: 'https://cdn.example.net/disabled.jpg',
                },
              ],
              articles: [],
              digests: [],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        requestedImages.push(url);
        return new Response('img', { status: 200 });
      });

      expect(
        await refreshOfflineArticleBodies('reader', disabledFetch, {
          prefetchHeroImages: false,
        }),
      ).toBe(true);
      await Promise.resolve();
      await Promise.resolve();
      expect(requestedImages).toEqual([]);
      expect(cachedEntries.size).toBe(0);

      vi.useFakeTimers();
      const deadlineUrls = Array.from(
        { length: 24 },
        (_, index) => `https://cdn.example.net/deadline-${index}.jpg`,
      );
      const batchRequested: string[] = [];
      const deadlineFetch: typeof fetch = vi.fn(async (input, init) => {
        const url = String(input);
        if (url === '/api/offline/articles') {
          return new Response(
            JSON.stringify({
              snapshotAt: 1_750_000_505_000,
              savedArticles: deadlineUrls.map((imageUrl, index) => ({
                id: `d-${index}`,
                url: `https://example.com/d-${index}`,
                title: `Deadline ${index}`,
                saved: true,
                image_url: imageUrl,
              })),
              articles: [],
              digests: [],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        batchRequested.push(url);
        return await new Promise<Response>((resolve, reject) => {
          const timer = setTimeout(() => {
            resolve(new Response('slow-img', { status: 200 }));
          }, 7_000);
          init?.signal?.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(new DOMException('Aborted', 'AbortError'));
          });
        });
      });

      expect(await refreshOfflineArticleBodies('reader', deadlineFetch)).toBe(
        true,
      );
      await vi.advanceTimersByTimeAsync(35_000);

      // 4 concurrent workers at 7s each can finish 4 waves (16 images) before the 30s batch deadline cuts off the 5th wave.
      expect(cachedEntries.size).toBe(16);
      expect(batchRequested.length).toBeLessThan(deadlineUrls.length);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      abortActiveHeroImagePrefetches();
      vi.useRealTimers();
      Object.defineProperty(globalThis, 'caches', {
        configurable: true,
        value: originalCaches,
      });
    }
  });

  it('schedules hero image prefetch on the 304 path for the cached snapshot, skipping already-cached images, and exposes its completion promise', async () => {
    await activateOfflineUser('reader');
    const cachedEntries = new Map<string, Response>([
      ['https://cdn.example.net/already.jpg', new Response('cached')],
    ]);
    const requestedImages: string[] = [];
    let hangingSignal: AbortSignal | undefined;
    let resolveHangingStarted!: () => void;
    const hangingStarted = new Promise<void>((resolve) => {
      resolveHangingStarted = resolve;
    });
    const sentIfNoneMatch: Array<string | null> = [];

    const originalCaches = globalThis.caches;
    try {
      Object.defineProperty(globalThis, 'caches', {
        configurable: true,
        value: {
          keys: vi.fn(async () => ['feed-me-maybe-article-images-v1']),
          delete: vi.fn(async () => {
            cachedEntries.clear();
            return true;
          }),
          open: vi.fn(async () => ({
            keys: vi.fn(async () =>
              [...cachedEntries.keys()].map((url) => ({ url })),
            ),
            put: vi.fn(async (url: string, response: Response) => {
              cachedEntries.set(url, response);
            }),
          })),
        },
      });

      const payload = JSON.stringify({
        snapshotAt: 1_750_000_700_000,
        savedArticles: [
          {
            id: 's-304',
            url: 'https://example.com/s-304',
            title: 'Saved 304',
            saved: true,
            image_url: 'https://cdn.example.net/already.jpg',
          },
        ],
        articles: [
          {
            id: 'u-304',
            url: 'https://example.com/u-304',
            title: 'Unread 304',
            image_url: 'https://cdn.example.net/warm-me.jpg',
          },
          {
            id: 'u-304-hanging',
            url: 'https://example.com/u-304-hanging',
            title: 'Unread Hanging',
            image_url: 'https://cdn.example.net/hanging-304.jpg',
          },
        ],
        digests: [],
      });
      const snapshotFetch: typeof fetch = vi.fn(
        async () =>
          new Response(payload, {
            status: 200,
            headers: { 'Content-Type': 'application/json', ETag: '"v-304"' },
          }),
      );

      // Background Sync commits snapshot + ETag with prefetch disabled.
      expect(
        await refreshOfflineArticleBodies('reader', snapshotFetch, {
          prefetchHeroImages: false,
        }),
      ).toBe(true);
      expect(getScheduledHeroImagePrefetchPromise()).toBeNull();
      expect(requestedImages).toEqual([]);

      const notModifiedFetch: typeof fetch = vi.fn(async (input, init) => {
        const url = String(input);
        if (url === '/api/offline/articles') {
          sentIfNoneMatch.push(new Headers(init?.headers).get('if-none-match'));
          return new Response(null, { status: 304 });
        }
        requestedImages.push(url);
        if (url.endsWith('hanging-304.jpg')) {
          hangingSignal = init?.signal ?? undefined;
          resolveHangingStarted();
          return await new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              reject(new DOMException('Aborted', 'AbortError'));
            });
          });
        }
        return new Response('img', { status: 200 });
      });

      expect(
        await refreshOfflineArticleBodies('reader', notModifiedFetch),
      ).toBe(true);
      expect(sentIfNoneMatch).toEqual(['"v-304"']);
      const warmPromise = getScheduledHeroImagePrefetchPromise();
      expect(warmPromise).not.toBeNull();

      await hangingStarted;
      await vi.waitFor(() => {
        expect(cachedEntries.has('https://cdn.example.net/warm-me.jpg')).toBe(
          true,
        );
      });
      // Already-cached hero is skipped on the 304 warm.
      expect(requestedImages).not.toContain(
        'https://cdn.example.net/already.jpg',
      );

      // Clearing aborts the in-flight 304 warm and unschedules its promise.
      await clearOfflineCache('reader');
      expect(hangingSignal?.aborted).toBe(true);
      expect(getScheduledHeroImagePrefetchPromise()).toBeNull();
      await warmPromise;
    } finally {
      abortActiveHeroImagePrefetches();
      Object.defineProperty(globalThis, 'caches', {
        configurable: true,
        value: originalCaches,
      });
    }
  });

  it('settles a hero image prefetch run hung in cache.put on abort and on the per-image timeout so later prefetches still cache', async () => {
    await activateOfflineUser('reader');
    const cachedEntries = new Map<string, Response>();
    const putStartedUrls: string[] = [];
    const makeFetch = (snapshotAt: number, imageUrl: string): typeof fetch =>
      vi.fn(async (input) => {
        const url = String(input);
        if (url === '/api/offline/articles') {
          return new Response(
            JSON.stringify({
              snapshotAt,
              savedArticles: [
                {
                  id: `s-${snapshotAt}`,
                  url: 'https://example.com/s',
                  title: 'Saved',
                  saved: true,
                  image_url: imageUrl,
                },
              ],
              articles: [],
              digests: [],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response('img-bytes', { status: 200 });
      });

    const originalCaches = globalThis.caches;
    try {
      Object.defineProperty(globalThis, 'caches', {
        configurable: true,
        value: {
          open: vi.fn(async () => ({
            keys: vi.fn(async () => []),
            put: vi.fn(async (url: string, response: Response) => {
              if (url.includes('hung-put')) {
                putStartedUrls.push(url);
                await new Promise<void>(() => {});
              }
              cachedEntries.set(url, response);
            }),
          })),
        },
      });

      vi.useFakeTimers();

      // Abort path: a cache.put that never resolves must not stall the run.
      expect(
        await refreshOfflineArticleBodies(
          'reader',
          makeFetch(
            1_750_001_000_000,
            'https://cdn.example.net/hung-put-1.jpg',
          ),
        ),
      ).toBe(true);
      const firstWarm = getScheduledHeroImagePrefetchPromise();
      expect(firstWarm).not.toBeNull();
      let firstSettled = false;
      void firstWarm?.then(() => {
        firstSettled = true;
      });
      await flushMicrotasks();
      expect(putStartedUrls).toContain(
        'https://cdn.example.net/hung-put-1.jpg',
      );
      expect(firstSettled).toBe(false);

      abortActiveHeroImagePrefetches();
      await flushMicrotasks();
      expect(firstSettled).toBe(true);
      await firstWarm;

      // Timeout path: the same hung put settles at the per-image timeout.
      expect(
        await refreshOfflineArticleBodies(
          'reader',
          makeFetch(
            1_750_001_005_000,
            'https://cdn.example.net/hung-put-2.jpg',
          ),
        ),
      ).toBe(true);
      const secondWarm = getScheduledHeroImagePrefetchPromise();
      expect(secondWarm).not.toBeNull();
      let secondSettled = false;
      void secondWarm?.then(() => {
        secondSettled = true;
      });
      await flushMicrotasks();
      expect(putStartedUrls).toContain(
        'https://cdn.example.net/hung-put-2.jpg',
      );
      expect(secondSettled).toBe(false);

      await vi.advanceTimersByTimeAsync(8_000);
      await flushMicrotasks();
      expect(secondSettled).toBe(true);
      await secondWarm;

      // A subsequently scheduled prefetch still runs and caches its image.
      expect(
        await refreshOfflineArticleBodies(
          'reader',
          makeFetch(1_750_001_010_000, 'https://cdn.example.net/later-put.jpg'),
        ),
      ).toBe(true);
      const thirdWarm = getScheduledHeroImagePrefetchPromise();
      expect(thirdWarm).not.toBeNull();
      await flushMicrotasks();
      expect(cachedEntries.has('https://cdn.example.net/later-put.jpg')).toBe(
        true,
      );
      await thirdWarm;
      expect(cachedEntries.has('https://cdn.example.net/hung-put-1.jpg')).toBe(
        false,
      );
      expect(cachedEntries.has('https://cdn.example.net/hung-put-2.jpg')).toBe(
        false,
      );
    } finally {
      abortActiveHeroImagePrefetches();
      vi.useRealTimers();
      Object.defineProperty(globalThis, 'caches', {
        configurable: true,
        value: originalCaches,
      });
    }
  });

  it('settles a hero image prefetch run whose fetch ignores the AbortSignal on abort and on the per-image timeout so later prefetches proceed', async () => {
    await activateOfflineUser('reader');
    const cachedEntries = new Map<string, Response>();
    const fetchedUrls: string[] = [];
    const makeIgnoringFetch = (
      snapshotAt: number,
      imageUrl: string,
    ): typeof fetch =>
      vi.fn(async (input) => {
        const url = String(input);
        if (url === '/api/offline/articles') {
          return new Response(
            JSON.stringify({
              snapshotAt,
              savedArticles: [
                {
                  id: `s-${snapshotAt}`,
                  url: 'https://example.com/s',
                  title: 'Saved',
                  saved: true,
                  image_url: imageUrl,
                },
              ],
              articles: [],
              digests: [],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        fetchedUrls.push(url);
        // Never resolves and never listens to the AbortSignal.
        return await new Promise<Response>(() => {});
      });
    const makeGoodFetch = (
      snapshotAt: number,
      imageUrl: string,
    ): typeof fetch =>
      vi.fn(async (input) => {
        const url = String(input);
        if (url === '/api/offline/articles') {
          return new Response(
            JSON.stringify({
              snapshotAt,
              savedArticles: [
                {
                  id: `s-${snapshotAt}`,
                  url: 'https://example.com/s',
                  title: 'Saved',
                  saved: true,
                  image_url: imageUrl,
                },
              ],
              articles: [],
              digests: [],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response('img-bytes', { status: 200 });
      });

    const originalCaches = globalThis.caches;
    try {
      Object.defineProperty(globalThis, 'caches', {
        configurable: true,
        value: {
          open: vi.fn(async () => ({
            keys: vi.fn(async () => []),
            put: vi.fn(async (url: string, response: Response) => {
              cachedEntries.set(url, response);
            }),
          })),
        },
      });

      vi.useFakeTimers();

      // Abort path: a fetch that ignores the signal settles on abort.
      expect(
        await refreshOfflineArticleBodies(
          'reader',
          makeIgnoringFetch(
            1_750_002_000_000,
            'https://cdn.example.net/hung-fetch-1.jpg',
          ),
        ),
      ).toBe(true);
      const firstWarm = getScheduledHeroImagePrefetchPromise();
      expect(firstWarm).not.toBeNull();
      let firstSettled = false;
      void firstWarm?.then(() => {
        firstSettled = true;
      });
      await flushMicrotasks();
      expect(fetchedUrls).toContain('https://cdn.example.net/hung-fetch-1.jpg');
      expect(firstSettled).toBe(false);

      abortActiveHeroImagePrefetches();
      await flushMicrotasks();
      expect(firstSettled).toBe(true);
      await firstWarm;

      // Timeout path: the same signal-ignoring fetch settles at the
      // per-image timeout.
      expect(
        await refreshOfflineArticleBodies(
          'reader',
          makeIgnoringFetch(
            1_750_002_005_000,
            'https://cdn.example.net/hung-fetch-2.jpg',
          ),
        ),
      ).toBe(true);
      const secondWarm = getScheduledHeroImagePrefetchPromise();
      expect(secondWarm).not.toBeNull();
      let secondSettled = false;
      void secondWarm?.then(() => {
        secondSettled = true;
      });
      await flushMicrotasks();
      expect(fetchedUrls).toContain('https://cdn.example.net/hung-fetch-2.jpg');
      expect(secondSettled).toBe(false);

      await vi.advanceTimersByTimeAsync(8_000);
      await flushMicrotasks();
      expect(secondSettled).toBe(true);
      await secondWarm;

      // Later prefetches proceed and cache their image.
      expect(
        await refreshOfflineArticleBodies(
          'reader',
          makeGoodFetch(
            1_750_002_010_000,
            'https://cdn.example.net/later-fetch.jpg',
          ),
        ),
      ).toBe(true);
      const thirdWarm = getScheduledHeroImagePrefetchPromise();
      expect(thirdWarm).not.toBeNull();
      await flushMicrotasks();
      expect(cachedEntries.has('https://cdn.example.net/later-fetch.jpg')).toBe(
        true,
      );
      await thirdWarm;
      expect(
        cachedEntries.has('https://cdn.example.net/hung-fetch-1.jpg'),
      ).toBe(false);
      expect(
        cachedEntries.has('https://cdn.example.net/hung-fetch-2.jpg'),
      ).toBe(false);
    } finally {
      abortActiveHeroImagePrefetches();
      vi.useRealTimers();
      Object.defineProperty(globalThis, 'caches', {
        configurable: true,
        value: originalCaches,
      });
    }
  });

  it('replaces local checkpoints with authoritative server values during reconcileDismissedArticlesFromServer while preserving normal monotonic merges', async () => {
    await activateOfflineUser('reader');
    await cacheArticles('reader', [
      {
        id: 'dismiss-older-server',
        url: 'https://example.com/dismiss-older-server',
        title: 'Dismiss Older Server',
        saved: true,
        reading_progress_ratio: 0.85,
        reading_checkpoint_heading_id: 'local-sec',
        reading_checkpoint_heading_text: 'Local Section',
        reading_checkpoint_updated_at: 9_000,
      },
      {
        id: 'dismiss-null-server',
        url: 'https://example.com/dismiss-null-server',
        title: 'Dismiss Null Server',
        saved: true,
        reading_progress_ratio: 0.72,
        reading_checkpoint_heading_id: 'local-null',
        reading_checkpoint_heading_text: 'Local Null',
        reading_checkpoint_updated_at: 8_000,
      },
      {
        id: 'dismiss-with-active-pending',
        url: 'https://example.com/dismiss-with-active-pending',
        title: 'Dismiss With Active Pending',
        saved: true,
        reading_progress_ratio: 0.9,
        reading_checkpoint_heading_id: 'dismissed-sec',
        reading_checkpoint_heading_text: 'Dismissed Section',
        reading_checkpoint_updated_at: 9_500,
      },
      {
        id: 'dismiss-missing-from-server',
        url: 'https://example.com/dismiss-missing-from-server',
        title: 'Dismiss Missing From Server',
        saved: false,
        reading_progress_ratio: 0.65,
        reading_checkpoint_heading_id: 'gone-sec',
        reading_checkpoint_heading_text: 'Gone Section',
        reading_checkpoint_updated_at: 7_000,
      },
    ]);

    // Normal cacheArticles merge must still preserve the newer local checkpoint monotonically
    await cacheArticles('reader', [
      {
        id: 'dismiss-older-server',
        url: 'https://example.com/dismiss-older-server',
        title: 'Dismiss Older Server',
        saved: true,
        reading_progress_ratio: 0.25,
        reading_checkpoint_heading_id: 'server-sec',
        reading_checkpoint_heading_text: 'Server Section',
        reading_checkpoint_updated_at: 2_000,
      },
    ]);
    expect(
      await getCachedArticleById('reader', 'dismiss-older-server'),
    ).toMatchObject({
      reading_progress_ratio: 0.85,
      reading_checkpoint_heading_id: 'local-sec',
      reading_checkpoint_heading_text: 'Local Section',
      reading_checkpoint_updated_at: 9_000,
    });

    // Queue an active (non-dismissed) reading_checkpoint mutation on dismiss-with-active-pending
    await memory.putRecords('outbox', [
      {
        id: 'mut-active-cp',
        scope: 'reader',
        articleId: 'dismiss-with-active-pending',
        type: 'reading_checkpoint',
        queuedAt: 6_000,
        sequence: 1,
        attempts: 0,
        nextAttemptAt: 6_000,
        state: 'pending',
        checkpoint: {
          ratio: 0.55,
          headingId: 'active-sec',
          headingText: 'Active Section',
          updatedAt: 6_000,
        },
      },
    ]);

    const applied = await reconcileDismissedArticlesFromServer(
      'reader',
      [
        'dismiss-older-server',
        'dismiss-null-server',
        'dismiss-with-active-pending',
        'dismiss-missing-from-server',
      ],
      {
        fetchImpl: async () =>
          Response.json({
            articles: [
              {
                id: 'dismiss-older-server',
                url: 'https://example.com/dismiss-older-server',
                title: 'Dismiss Older Server',
                saved: true,
                reading_progress_ratio: 0.25,
                reading_checkpoint_heading_id: 'server-sec',
                reading_checkpoint_heading_text: 'Server Section',
                reading_checkpoint_updated_at: 2_000,
              },
              {
                // Server omits checkpoint fields (or returns null) -> must reset to null
                id: 'dismiss-null-server',
                url: 'https://example.com/dismiss-null-server',
                title: 'Dismiss Null Server',
                saved: true,
              },
              {
                id: 'dismiss-with-active-pending',
                url: 'https://example.com/dismiss-with-active-pending',
                title: 'Dismiss With Active Pending',
                saved: true,
                reading_progress_ratio: 0.15,
                reading_checkpoint_heading_id: 'old-server',
                reading_checkpoint_heading_text: 'Old Server',
                reading_checkpoint_updated_at: 1_500,
              },
            ],
          }),
      },
    );
    expect(applied).toBe(true);

    expect(
      await getCachedArticleById('reader', 'dismiss-older-server'),
    ).toMatchObject({
      reading_progress_ratio: 0.25,
      reading_checkpoint_heading_id: 'server-sec',
      reading_checkpoint_heading_text: 'Server Section',
      reading_checkpoint_updated_at: 2_000,
    });
    expect(
      await getCachedArticleById('reader', 'dismiss-null-server'),
    ).toMatchObject({
      reading_progress_ratio: null,
      reading_checkpoint_heading_id: null,
      reading_checkpoint_heading_text: null,
      reading_checkpoint_updated_at: null,
    });
    expect(
      await getCachedArticleById('reader', 'dismiss-with-active-pending'),
    ).toMatchObject({
      reading_progress_ratio: 0.55,
      reading_checkpoint_heading_id: 'active-sec',
      reading_checkpoint_heading_text: 'Active Section',
      reading_checkpoint_updated_at: 6_000,
    });
    expect(
      await getCachedArticleById('reader', 'dismiss-missing-from-server'),
    ).toMatchObject({
      reading_progress_ratio: null,
      reading_checkpoint_heading_id: null,
      reading_checkpoint_heading_text: null,
      reading_checkpoint_updated_at: null,
    });
  });

  it('filters pending and 401-blocked superseded outbox mutations in cacheArticles without mutating the outbox store while preserving unrelated queued mutations', async () => {
    await activateOfflineUser('reader');
    const outboxRecords = [
      {
        id: 'mut-unsave-pending',
        idempotencyKey: 'idem-unsave-pending',
        scope: 'reader',
        articleId: 'art-save-pending',
        type: 'unsave',
        dedupeKey: 'art-save-pending:save',
        queuedAt: 1_000,
        sequence: 1,
        attempts: 0,
        nextAttemptAt: 1_000,
        state: 'pending',
      },
      {
        id: 'mut-read-unrelated',
        idempotencyKey: 'idem-read-unrelated',
        scope: 'reader',
        articleId: 'art-save-pending',
        type: 'read',
        dedupeKey: 'art-save-pending:read',
        queuedAt: 1_100,
        sequence: 2,
        attempts: 0,
        nextAttemptAt: 1_100,
        state: 'pending',
      },
      {
        id: 'mut-checkpoint-unrelated',
        idempotencyKey: 'idem-checkpoint-unrelated',
        scope: 'reader',
        articleId: 'art-save-pending',
        type: 'reading_checkpoint',
        dedupeKey: 'art-save-pending:reading_checkpoint',
        queuedAt: 1_200,
        sequence: 3,
        attempts: 0,
        nextAttemptAt: 1_200,
        state: 'pending',
        checkpoint: {
          ratio: 0.42,
          headingId: 'sec-2',
          headingText: 'Section 2',
          updatedAt: 1_200,
        },
      },
      {
        id: 'mut-unsave-401',
        idempotencyKey: 'idem-unsave-401',
        scope: 'reader',
        articleId: 'art-save-401',
        type: 'unsave',
        dedupeKey: 'art-save-401:save',
        queuedAt: 1_300,
        sequence: 4,
        attempts: 1,
        nextAttemptAt: 1_300,
        state: 'blocked',
        blockedStatus: 401,
      },
      {
        id: 'mut-hide-pending',
        idempotencyKey: 'idem-hide-pending',
        scope: 'reader',
        articleId: 'art-restore',
        type: 'hide',
        dedupeKey: 'art-restore:hide',
        queuedAt: 1_400,
        sequence: 5,
        attempts: 0,
        nextAttemptAt: 1_400,
        state: 'pending',
      },
      {
        id: 'mut-thumbs-down-401',
        idempotencyKey: 'idem-thumbs-down-401',
        scope: 'reader',
        articleId: 'art-like',
        type: 'thumbs_down',
        dedupeKey: 'art-like:hide',
        queuedAt: 1_500,
        sequence: 6,
        attempts: 1,
        nextAttemptAt: 1_500,
        state: 'blocked',
        blockedStatus: 401,
      },
      {
        id: 'mut-hide-boost',
        idempotencyKey: 'idem-hide-boost',
        scope: 'reader',
        articleId: 'art-boost',
        type: 'hide',
        dedupeKey: 'art-boost:hide',
        queuedAt: 1_600,
        sequence: 7,
        attempts: 0,
        nextAttemptAt: 1_600,
        state: 'pending',
      },
      {
        id: 'mut-other-article-unsave',
        idempotencyKey: 'idem-other-unsave',
        scope: 'reader',
        articleId: 'art-other',
        type: 'unsave',
        dedupeKey: 'art-other:save',
        queuedAt: 1_700,
        sequence: 8,
        attempts: 0,
        nextAttemptAt: 1_700,
        state: 'pending',
      },
    ];
    await memory.putRecords('outbox', outboxRecords);

    await cacheArticles(
      'reader',
      [
        {
          id: 'art-save-pending',
          url: 'https://example.com/save-pending',
          title: 'Save Pending',
          saved: true,
          read: false,
        },
        {
          id: 'art-save-401',
          url: 'https://example.com/save-401',
          title: 'Save 401',
          saved: true,
        },
        {
          id: 'art-restore',
          url: 'https://example.com/restore',
          title: 'Restore',
          hidden: false,
          thumbs_down: false,
          rejected: false,
        },
        {
          id: 'art-like',
          url: 'https://example.com/like',
          title: 'Like',
          thumbs_up: true,
          thumbs_down: false,
          rejected: false,
          hidden: false,
        },
        {
          id: 'art-boost',
          url: 'https://example.com/boost',
          title: 'Boost',
          thumbs_up: true,
          boosted: true,
          hidden: false,
          thumbs_down: false,
          rejected: false,
        },
        {
          id: 'art-other',
          url: 'https://example.com/other',
          title: 'Other',
          saved: true,
        },
      ],
      undefined,
      {
        supersededBy: [
          { articleId: 'art-save-pending', type: 'save' },
          { articleId: 'art-save-401', type: 'save' },
          { articleId: 'art-restore', type: 'restore' },
          { articleId: 'art-like', type: 'thumbs_up' },
          { articleId: 'art-boost', type: 'boost' },
        ],
      },
    );

    const storedArticle = (id: string) =>
      memory.stores.get('articles')?.get(memory.scopedKey('reader', id));

    expect(storedArticle('art-save-pending')).toMatchObject({
      saved: true,
      read: true,
      reading_progress_ratio: 0.42,
      reading_checkpoint_heading_id: 'sec-2',
      reading_checkpoint_heading_text: 'Section 2',
      reading_checkpoint_updated_at: 1_200,
    });
    expect(storedArticle('art-save-401')).toMatchObject({
      saved: true,
    });
    expect(storedArticle('art-restore')).toMatchObject({
      hidden: false,
      thumbs_down: false,
      rejected: false,
    });
    expect(storedArticle('art-like')).toMatchObject({
      thumbs_up: true,
      thumbs_down: false,
      hidden: false,
    });
    expect(storedArticle('art-boost')).toMatchObject({
      thumbs_up: true,
      boosted: true,
      hidden: false,
      thumbs_down: false,
    });
    // Non-targeted article still receives its active outbox unsave intent
    expect(storedArticle('art-other')).toMatchObject({
      saved: false,
    });
    // cacheArticles must not delete or mutate outbox records
    expect(memory.stores.get('outbox')?.size).toBe(outboxRecords.length);

    // Once superseded outbox records are removed, read-time queries retain the confirmed flags
    await memory.replaceRecords(
      'outbox',
      [],
      [
        'mut-unsave-pending',
        'mut-unsave-401',
        'mut-hide-pending',
        'mut-thumbs-down-401',
        'mut-hide-boost',
      ],
    );
    expect(
      await getCachedArticleById('reader', 'art-save-pending'),
    ).toMatchObject({
      saved: true,
      read: true,
      reading_progress_ratio: 0.42,
      reading_checkpoint_heading_id: 'sec-2',
    });
    expect(await getCachedArticleById('reader', 'art-save-401')).toMatchObject({
      saved: true,
    });
    expect(await getCachedArticleById('reader', 'art-restore')).toMatchObject({
      hidden: false,
      thumbs_down: false,
      rejected: false,
    });
    expect(await getCachedArticleById('reader', 'art-like')).toMatchObject({
      thumbs_up: true,
      thumbs_down: false,
      hidden: false,
    });
    expect(await getCachedArticleById('reader', 'art-boost')).toMatchObject({
      thumbs_up: true,
      boosted: true,
      hidden: false,
      thumbs_down: false,
    });
  });

  it('clears hideOnOpen in memory on queued open mutations for hide, unhide, and restore targets without mutating the outbox record', async () => {
    await activateOfflineUser('reader');
    await persistOfflineGlobalSettings('reader', {
      articleOpenMode: 'reader',
      hideOnOpen: true,
      defaultArticleSort: 'ranked',
      defaultFeedFilter: 'all',
    });

    const openExplicit = {
      id: 'mut-open-explicit',
      idempotencyKey: 'idem-open-explicit',
      scope: 'reader',
      articleId: 'art-unhide-open',
      type: 'open',
      hideOnOpen: true,
      dedupeKey: 'art-unhide-open:open',
      queuedAt: 2_000,
      sequence: 1,
      attempts: 0,
      nextAttemptAt: 2_000,
      state: 'pending',
    };
    const openDefault = {
      id: 'mut-open-default',
      idempotencyKey: 'idem-open-default',
      scope: 'reader',
      articleId: 'art-restore-open',
      type: 'open',
      dedupeKey: 'art-restore-open:open',
      queuedAt: 2_100,
      sequence: 2,
      attempts: 1,
      nextAttemptAt: 2_100,
      state: 'blocked',
      blockedStatus: 401,
    };
    await memory.putRecords('outbox', [openExplicit, openDefault]);

    await cacheArticles(
      'reader',
      [
        {
          id: 'art-unhide-open',
          url: 'https://example.com/unhide-open',
          title: 'Unhide Open',
          read: false,
          hidden: false,
          hide_on_open: false,
        },
        {
          id: 'art-restore-open',
          url: 'https://example.com/restore-open',
          title: 'Restore Open',
          read: false,
          hidden: false,
          hide_on_open: false,
        },
      ],
      undefined,
      {
        supersededBy: [
          { articleId: 'art-unhide-open', type: 'unhide' },
          { articleId: 'art-restore-open', type: 'restore' },
        ],
      },
    );

    expect(
      memory.stores
        .get('articles')
        ?.get(memory.scopedKey('reader', 'art-unhide-open')),
    ).toMatchObject({
      read: true,
      hidden: false,
      hide_on_open: false,
    });
    expect(
      memory.stores
        .get('articles')
        ?.get(memory.scopedKey('reader', 'art-restore-open')),
    ).toMatchObject({
      read: true,
      hidden: false,
      hide_on_open: false,
    });
    // Stored outbox records remain untouched for clearSupersededOfflineMutationsBatch
    expect(memory.stores.get('outbox')?.get('mut-open-explicit')).toMatchObject(
      { hideOnOpen: true },
    );
    expect(
      (
        memory.stores.get('outbox')?.get('mut-open-default') as {
          hideOnOpen?: boolean;
        }
      ).hideOnOpen,
    ).toBeUndefined();
  });

  it('excludes superseded save-group outbox entries from pendingSaveKeys and protectedSavedKeys during cacheArticles trimming', async () => {
    await activateOfflineUser('reader');
    const finishOnlineSave = beginOnlineSave('reader', 'art-online-saved');

    await cacheArticles('reader', [
      {
        id: 'art-online-saved',
        url: 'https://example.com/online-saved',
        title: 'Online Saved',
        saved: false,
        saved_at: 1_000,
      },
      {
        id: 'art-newer-saved',
        url: 'https://example.com/newer-saved',
        title: 'Newer Saved',
        saved: true,
        saved_at: 5_000,
      },
    ]);

    await memory.putRecords('outbox', [
      {
        id: 'mut-stale-unsave',
        idempotencyKey: 'idem-stale-unsave',
        scope: 'reader',
        articleId: 'art-online-saved',
        type: 'unsave',
        dedupeKey: 'art-online-saved:save',
        queuedAt: 2_000,
        sequence: 1,
        attempts: 0,
        nextAttemptAt: 2_000,
        state: 'pending',
      },
    ]);

    try {
      await cacheArticles(
        'reader',
        [
          {
            id: 'art-online-saved',
            url: 'https://example.com/online-saved',
            title: 'Online Saved',
            saved: true,
            saved_at: 1_000,
          },
        ],
        { articles: 1, savedArticles: 1 },
        {
          supersededBy: [{ articleId: 'art-online-saved', type: 'save' }],
        },
      );
    } finally {
      finishOnlineSave({ committed: true });
    }

    // Protected by onlineSaveKeys because the stale unsave was excluded from active intent
    expect(
      memory.stores
        .get('articles')
        ?.get(memory.scopedKey('reader', 'art-online-saved')),
    ).toMatchObject({
      saved: true,
    });
  });

  it('persists enclosure metadata and detects updates to any enclosure field in hasCachedArticleChanged', async () => {
    const baseArticle = {
      id: 'art-enclosure-sync',
      url: 'https://podcast.example/ep-1',
      title: 'Podcast Episode 1',
      enclosure_url: 'https://cdn.podcast.example/ep-1.mp3',
      enclosure_type: 'audio/mpeg',
      enclosure_kind: 'audio',
      enclosure_length: 12_345_678,
    };

    await cacheArticles('reader', [baseArticle]);
    const initial = await getCachedArticleById('reader', 'art-enclosure-sync');
    expect(initial).toMatchObject({
      enclosure_url: 'https://cdn.podcast.example/ep-1.mp3',
      enclosure_type: 'audio/mpeg',
      enclosure_kind: 'audio',
      enclosure_length: 12_345_678,
    });

    const initialUpdatedAt = initial!.updatedAt;
    vi.spyOn(Date, 'now').mockReturnValue(initialUpdatedAt + 1_000);
    await cacheArticles('reader', [{ ...baseArticle }]);
    const unchanged = await getCachedArticleById(
      'reader',
      'art-enclosure-sync',
    );
    expect(unchanged?.updatedAt).toBe(initialUpdatedAt);

    const mutations: Array<{
      label: string;
      patch: Partial<typeof baseArticle>;
      ts: number;
    }> = [
      {
        label: 'enclosure_url',
        patch: { enclosure_url: 'https://cdn.podcast.example/ep-1-hd.mp3' },
        ts: initialUpdatedAt + 2_000,
      },
      {
        label: 'enclosure_type',
        patch: { enclosure_type: 'audio/mp4' },
        ts: initialUpdatedAt + 3_000,
      },
      {
        label: 'enclosure_kind',
        patch: { enclosure_kind: 'video' },
        ts: initialUpdatedAt + 4_000,
      },
      {
        label: 'enclosure_length',
        patch: { enclosure_length: 24_000_000 },
        ts: initialUpdatedAt + 5_000,
      },
    ];

    let current = { ...baseArticle };
    for (const step of mutations) {
      current = { ...current, ...step.patch };
      vi.spyOn(Date, 'now').mockReturnValue(step.ts);
      await cacheArticles('reader', [current]);
      const stored = await getCachedArticleById('reader', 'art-enclosure-sync');
      expect(stored, `expected ${step.label} update to persist`).toMatchObject(
        step.patch,
      );
      expect(
        stored?.updatedAt,
        `expected ${step.label} change to advance updatedAt`,
      ).toBe(step.ts);
    }
    vi.restoreAllMocks();
  });

  it('normalizes feed_hide_globally, excludes globally hidden unread items from storage summary, reconciles feed/digest caches, and refreshes on unhide', async () => {
    vi.stubGlobal('navigator', { onLine: true });
    try {
      await activateOfflineUser('reader');
      await cacheArticles('reader', [
        {
          id: 'hg-unread',
          feed_id: 'feed-hg',
          feed_category: 'Systems',
          feed_enabled: 1,
          feed_hide_globally: 0,
          url: 'https://hg.example/unread',
          title: 'HG Unread',
          read: false,
          saved: false,
        },
        {
          id: 'hg-saved-unread',
          feed_id: 'feed-hg',
          feed_category: 'Systems',
          feed_enabled: 1,
          feed_hide_globally: 0,
          url: 'https://hg.example/saved',
          title: 'HG Saved Unread',
          read: false,
          saved: true,
        },
        {
          id: 'hg-history',
          feed_id: 'feed-hg',
          feed_category: 'Systems',
          feed_enabled: 1,
          feed_hide_globally: 0,
          url: 'https://hg.example/history',
          title: 'HG History',
          read: true,
          read_at: 10_000,
          saved: false,
        },
        {
          id: 'visible-unread',
          feed_id: 'feed-visible',
          feed_category: 'Systems',
          feed_enabled: 1,
          feed_hide_globally: 0,
          url: 'https://vis.example/unread',
          title: 'Visible Unread',
          read: false,
          saved: false,
        },
      ]);

      // Numeric 0/1 normalized to boolean
      expect(
        (await getCachedArticleById('reader', 'hg-unread'))?.feed_hide_globally,
      ).toBe(false);

      await cacheDigest('reader', {
        id: 'briefing-7',
        generatedAt: 10_000,
        payload: {
          days: 7,
          allArticles: [
            { id: 'hg-unread', feed_id: 'feed-hg', read: false, saved: false },
            {
              id: 'visible-unread',
              feed_id: 'feed-visible',
              read: false,
              saved: false,
            },
          ],
          activeFeeds: [
            { feedId: 'feed-hg', title: 'HG Feed', count: 1 },
            { feedId: 'feed-visible', title: 'Visible Feed', count: 1 },
          ],
        },
      });
      await cacheDigest('reader', {
        id: 'briefing-cat-Systems-7',
        generatedAt: 10_000,
        payload: {
          days: 7,
          category: 'Systems',
          allArticles: [
            { id: 'hg-unread', feed_id: 'feed-hg', read: false, saved: false },
            {
              id: 'visible-unread',
              feed_id: 'feed-visible',
              read: false,
              saved: false,
            },
          ],
        },
      });

      const beforeSummary = await getOfflineStorageSummary('reader');
      expect(beforeSummary.unreadArticleCount).toBe(3);
      expect(beforeSummary.savedArticleCount).toBe(1);

      // Enabling hideGlobally prunes non-protected unread articles, marks retained items,
      // and prunes the feed from unscoped digests while keeping category-scoped digests.
      await reconcileCachedFeed('reader', 'feed-hg', {
        type: 'update',
        enabled: true,
        hideGlobally: true,
      });

      expect(await getCachedArticleById('reader', 'hg-unread')).toBeNull();
      const retainedSaved = await getCachedArticleById(
        'reader',
        'hg-saved-unread',
      );
      const retainedHistory = await getCachedArticleById(
        'reader',
        'hg-history',
      );
      expect(retainedSaved?.feed_hide_globally).toBe(true);
      expect(retainedHistory?.feed_hide_globally).toBe(true);

      const afterHideSummary = await getOfflineStorageSummary('reader');
      expect(afterHideSummary.unreadArticleCount).toBe(1);
      expect(afterHideSummary.savedArticleCount).toBe(1);

      const digests = await getCachedDigests('reader');
      const unscopedDigest = digests.find((d) => d.id === 'briefing-7');
      const unscopedArticles = (
        unscopedDigest?.payload as { allArticles: Array<{ id: string }> }
      ).allArticles;
      expect(unscopedArticles.map((a) => a.id)).toEqual(['visible-unread']);

      const categoryDigest = digests.find(
        (d) => d.id === 'briefing-cat-Systems-7',
      );
      const categoryArticles = (
        categoryDigest?.payload as { allArticles: Array<{ id: string }> }
      ).allArticles;
      expect(categoryArticles.map((a) => a.id)).toEqual([
        'hg-unread',
        'visible-unread',
      ]);

      // Disabling hideGlobally on a disabled feed does NOT trigger online body refresh.
      const fetchImpl = vi.fn(async () =>
        Response.json({
          articles: [
            {
              id: 'hg-refreshed',
              feed_id: 'feed-hg',
              feed_category: 'Systems',
              feed_enabled: 1,
              feed_hide_globally: 0,
              url: 'https://hg.example/refreshed',
              title: 'HG Refreshed',
              content: '<p>Refreshed body</p>',
              read: false,
            },
          ],
          savedArticles: [
            {
              id: 'hg-saved-unread',
              feed_id: 'feed-hg',
              feed_category: 'Systems',
              feed_enabled: 1,
              feed_hide_globally: 0,
              url: 'https://hg.example/saved',
              title: 'HG Saved Unread',
              content: '<p>Saved body</p>',
              read: false,
              saved: true,
            },
          ],
        }),
      );
      await syncOfflineFeedAction(
        'reader',
        ['feed-hg'],
        { type: 'update', enabled: false, hideGlobally: false },
        { unhiddenGlobally: true, fetchImpl },
      );
      expect(fetchImpl).not.toHaveBeenCalled();

      // Re-hide then unhide on an enabled feed triggers online body refresh.
      await reconcileCachedFeed('reader', 'feed-hg', {
        type: 'update',
        enabled: true,
        hideGlobally: true,
      });
      await syncOfflineFeedAction(
        'reader',
        ['feed-hg'],
        { type: 'update', enabled: true, hideGlobally: false },
        { unhiddenGlobally: true, fetchImpl },
      );
      await vi.waitFor(async () => {
        expect(fetchImpl).toHaveBeenCalledWith(
          '/api/offline/articles',
          expect.anything(),
        );
        const refreshed = await getCachedArticleById('reader', 'hg-refreshed');
        expect(refreshed?.feed_hide_globally).toBe(false);
      });
      expect(
        (await getCachedArticleById('reader', 'hg-saved-unread'))
          ?.feed_hide_globally,
      ).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('normalizes feed_snoozed_until, excludes actively snoozed unread items from storage summary, reconciles feed/digest caches, and refreshes on unsnooze', async () => {
    vi.stubGlobal('navigator', { onLine: true });
    try {
      await activateOfflineUser('reader');
      const futureSnooze = Date.now() + 24 * 60 * 60 * 1000;
      const pastSnooze = Date.now() - 60_000;
      await cacheArticles('reader', [
        {
          id: 'snz-unread',
          feed_id: 'feed-snz',
          feed_category: 'Systems',
          feed_enabled: 1,
          feed_hide_globally: 0,
          feed_snoozed_until: Number.NaN,
          url: 'https://snz.example/unread',
          title: 'Snooze Unread',
          read: false,
          saved: false,
        },
        {
          id: 'snz-saved-unread',
          feed_id: 'feed-snz',
          feed_category: 'Systems',
          feed_enabled: 1,
          feed_hide_globally: 0,
          feed_snoozed_until: null,
          url: 'https://snz.example/saved',
          title: 'Snooze Saved Unread',
          read: false,
          saved: true,
        },
        {
          id: 'snz-history',
          feed_id: 'feed-snz',
          feed_category: 'Systems',
          feed_enabled: 1,
          feed_hide_globally: 0,
          feed_snoozed_until: null,
          url: 'https://snz.example/history',
          title: 'Snooze History',
          read: true,
          read_at: 10_000,
          saved: false,
        },
        {
          id: 'snz-recovery',
          feed_id: 'feed-snz',
          feed_category: 'Systems',
          feed_enabled: 1,
          feed_hide_globally: 0,
          feed_snoozed_until: null,
          url: 'https://snz.example/recovery',
          title: 'Snooze Recovery',
          read: false,
          hidden: true,
          hide_reason: 'manual_hide',
          saved: false,
        },
        {
          id: 'expired-snooze-unread',
          feed_id: 'feed-expired',
          feed_category: 'Systems',
          feed_enabled: 1,
          feed_hide_globally: 0,
          feed_snoozed_until: pastSnooze,
          url: 'https://exp.example/unread',
          title: 'Expired Snooze Unread',
          read: false,
          saved: false,
        },
      ]);

      // Non-finite feed_snoozed_until normalizes to null; finite timestamp is preserved.
      expect(
        (await getCachedArticleById('reader', 'snz-unread'))
          ?.feed_snoozed_until,
      ).toBeNull();
      expect(
        (await getCachedArticleById('reader', 'expired-snooze-unread'))
          ?.feed_snoozed_until,
      ).toBe(pastSnooze);

      await cacheDigest('reader', {
        id: 'briefing-7',
        generatedAt: 10_000,
        payload: {
          days: 7,
          allArticles: [
            {
              id: 'snz-unread',
              feed_id: 'feed-snz',
              read: false,
              saved: false,
            },
            {
              id: 'expired-snooze-unread',
              feed_id: 'feed-expired',
              read: false,
              saved: false,
            },
          ],
          activeFeeds: [
            { feedId: 'feed-snz', title: 'Snooze Feed', count: 1 },
            { feedId: 'feed-expired', title: 'Expired Feed', count: 1 },
          ],
        },
      });
      await cacheDigest('reader', {
        id: 'briefing-cat-Systems-7',
        generatedAt: 10_000,
        payload: {
          days: 7,
          category: 'Systems',
          allArticles: [
            {
              id: 'snz-unread',
              feed_id: 'feed-snz',
              read: false,
              saved: false,
            },
            {
              id: 'expired-snooze-unread',
              feed_id: 'feed-expired',
              read: false,
              saved: false,
            },
          ],
        },
      });

      const beforeSummary = await getOfflineStorageSummary('reader');
      expect(beforeSummary.unreadArticleCount).toBe(3);
      expect(beforeSummary.savedArticleCount).toBe(1);

      // Keep scoped rows while filtering the global summary and digest.
      await reconcileCachedFeed('reader', 'feed-snz', {
        type: 'update',
        enabled: true,
        snoozedUntil: futureSnooze,
      });

      expect(
        (await getCachedArticleById('reader', 'snz-unread'))
          ?.feed_snoozed_until,
      ).toBe(futureSnooze);
      const retainedSaved = await getCachedArticleById(
        'reader',
        'snz-saved-unread',
      );
      const retainedHistory = await getCachedArticleById(
        'reader',
        'snz-history',
      );
      const retainedRecovery = await getCachedArticleById(
        'reader',
        'snz-recovery',
      );
      expect(retainedSaved?.feed_snoozed_until).toBe(futureSnooze);
      expect(retainedHistory?.feed_snoozed_until).toBe(futureSnooze);
      expect(retainedRecovery?.feed_snoozed_until).toBe(futureSnooze);

      const afterSnoozeSummary = await getOfflineStorageSummary('reader');
      expect(afterSnoozeSummary.unreadArticleCount).toBe(1);
      expect(afterSnoozeSummary.savedArticleCount).toBe(1);

      const digests = await getCachedDigests('reader');
      const unscopedDigest = digests.find((d) => d.id === 'briefing-7');
      const unscopedArticles = (
        unscopedDigest?.payload as { allArticles: Array<{ id: string }> }
      ).allArticles;
      expect(unscopedArticles.map((a) => a.id)).toEqual([
        'expired-snooze-unread',
      ]);

      const categoryDigest = digests.find(
        (d) => d.id === 'briefing-cat-Systems-7',
      );
      const categoryArticles = (
        categoryDigest?.payload as { allArticles: Array<{ id: string }> }
      ).allArticles;
      expect(categoryArticles.map((a) => a.id)).toEqual([
        'snz-unread',
        'expired-snooze-unread',
      ]);

      // Unsnoozing a disabled feed does NOT trigger online body refresh.
      const fetchImpl = vi.fn(async () =>
        Response.json({
          articles: [
            {
              id: 'snz-refreshed',
              feed_id: 'feed-snz',
              feed_category: 'Systems',
              feed_enabled: 1,
              feed_hide_globally: 0,
              feed_snoozed_until: null,
              url: 'https://snz.example/refreshed',
              title: 'Snooze Refreshed',
              content: '<p>Refreshed body</p>',
              read: false,
            },
          ],
          savedArticles: [
            {
              id: 'snz-saved-unread',
              feed_id: 'feed-snz',
              feed_category: 'Systems',
              feed_enabled: 1,
              feed_hide_globally: 0,
              feed_snoozed_until: null,
              url: 'https://snz.example/saved',
              title: 'Snooze Saved Unread',
              content: '<p>Saved body</p>',
              read: false,
              saved: true,
            },
          ],
        }),
      );
      await syncOfflineFeedAction(
        'reader',
        ['feed-snz'],
        { type: 'update', enabled: false, snoozedUntil: null },
        { unsnoozed: true, fetchImpl },
      );
      expect(fetchImpl).not.toHaveBeenCalled();

      // Re-snooze then unsnooze on an enabled feed triggers online body refresh.
      await reconcileCachedFeed('reader', 'feed-snz', {
        type: 'update',
        enabled: true,
        snoozedUntil: futureSnooze,
      });
      await syncOfflineFeedAction(
        'reader',
        ['feed-snz'],
        { type: 'update', enabled: true, snoozedUntil: null },
        { fetchImpl },
      );
      await vi.waitFor(async () => {
        expect(fetchImpl).toHaveBeenCalledWith(
          '/api/offline/articles',
          expect.anything(),
        );
        const refreshed = await getCachedArticleById('reader', 'snz-refreshed');
        expect(refreshed?.feed_snoozed_until).toBeNull();
      });
      expect(
        (await getCachedArticleById('reader', 'snz-saved-unread'))
          ?.feed_snoozed_until,
      ).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('preserves preserveReadIds in getCachedArticles when unreadOnly is true while still filtering non-allowlisted read, hidden, and unsaved articles', async () => {
    await activateOfflineUser('reader');
    await cacheArticles('reader', [
      {
        id: 'unread-visible',
        url: 'https://example.com/unread-visible',
        title: 'Unread Visible',
        read: false,
        saved: true,
        hidden: false,
      },
      {
        id: 'scroll-read-kept',
        url: 'https://example.com/scroll-read-kept',
        title: 'Scroll Read Kept',
        read: true,
        saved: true,
        hidden: false,
      },
      {
        id: 'other-read-dropped',
        url: 'https://example.com/other-read-dropped',
        title: 'Other Read Dropped',
        read: true,
        saved: true,
        hidden: false,
      },
      {
        id: 'scroll-read-hidden',
        url: 'https://example.com/scroll-read-hidden',
        title: 'Scroll Read Hidden',
        read: true,
        saved: true,
        hidden: true,
      },
      {
        id: 'scroll-read-unsaved',
        url: 'https://example.com/scroll-read-unsaved',
        title: 'Scroll Read Unsaved',
        read: true,
        saved: false,
        hidden: false,
      },
    ]);

    const visibleUnread = await getCachedArticles('reader', {
      unreadOnly: true,
      visibleOnly: true,
      preserveReadIds: [
        'scroll-read-kept',
        'scroll-read-hidden',
        'scroll-read-unsaved',
      ],
    });
    expect(visibleUnread.map((article) => article.id).sort()).toEqual([
      'scroll-read-kept',
      'scroll-read-unsaved',
      'unread-visible',
    ]);

    const savedUnread = await getCachedArticles('reader', {
      savedOnly: true,
      unreadOnly: true,
      preserveReadIds: ['scroll-read-kept', 'scroll-read-unsaved'],
    });
    expect(savedUnread.map((article) => article.id).sort()).toEqual([
      'scroll-read-kept',
      'unread-visible',
    ]);
  });

  it('preserves preserveReadIds in reconcileArticlesWithOfflineState when unreadOnly is true while still removing hidden or unsaved items', async () => {
    await activateOfflineUser('reader');
    const { enqueueOfflineMutation } = await import('./outbox');
    const { reconcileArticlesWithOfflineState } = await import('./store');

    const snapshot = [
      {
        id: 'unread-card',
        url: 'https://example.com/unread-card',
        title: 'Unread Card',
        read: false,
        saved: true,
        hidden: false,
      },
      {
        id: 'scroll-read-card',
        url: 'https://example.com/scroll-read-card',
        title: 'Scroll Read Card',
        read: false,
        saved: true,
        hidden: false,
      },
      {
        id: 'other-read-card',
        url: 'https://example.com/other-read-card',
        title: 'Other Read Card',
        read: true,
        saved: true,
        hidden: false,
      },
      {
        id: 'scroll-read-then-hidden',
        url: 'https://example.com/scroll-read-then-hidden',
        title: 'Scroll Read Then Hidden',
        read: false,
        saved: true,
        hidden: false,
      },
      {
        id: 'scroll-read-then-unsaved',
        url: 'https://example.com/scroll-read-then-unsaved',
        title: 'Scroll Read Then Unsaved',
        read: false,
        saved: true,
        hidden: false,
      },
    ];

    await cacheArticles('reader', snapshot);
    await enqueueOfflineMutation('reader', {
      articleId: 'scroll-read-card',
      type: 'read',
    });
    await enqueueOfflineMutation('reader', {
      articleId: 'scroll-read-then-hidden',
      type: 'read',
    });
    await enqueueOfflineMutation('reader', {
      articleId: 'scroll-read-then-hidden',
      type: 'hide',
    });
    await enqueueOfflineMutation('reader', {
      articleId: 'scroll-read-then-unsaved',
      type: 'read',
    });
    await enqueueOfflineMutation('reader', {
      articleId: 'scroll-read-then-unsaved',
      type: 'unsave',
    });

    const visibleReconciled = await reconcileArticlesWithOfflineState(
      'reader',
      snapshot,
      {
        unreadOnly: true,
        visibleOnly: true,
        preserveReadIds: [
          'scroll-read-card',
          'scroll-read-then-hidden',
          'scroll-read-then-unsaved',
        ],
      },
    );
    expect(visibleReconciled.map((article) => article.id)).toEqual([
      'unread-card',
      'scroll-read-card',
      'scroll-read-then-unsaved',
    ]);
    expect(
      visibleReconciled.find((article) => article.id === 'scroll-read-card')
        ?.read,
    ).toBe(true);

    const savedReconciled = await reconcileArticlesWithOfflineState(
      'reader',
      snapshot,
      {
        savedOnly: true,
        unreadOnly: true,
        preserveReadIds: ['scroll-read-card', 'scroll-read-then-unsaved'],
      },
    );
    expect(savedReconciled.map((article) => article.id)).toEqual([
      'unread-card',
      'scroll-read-card',
    ]);
  });

  it('preserves cached cluster sibling metadata and triage flags on positional mark-read and undo while skipping uncached sibling IDs', async () => {
    const { applyMutationsToCachedArticles, getCachedArticleById } =
      await import('./store');
    const { enqueueOfflineMutations } = await import('./outbox');

    await cacheArticles('reader', [
      {
        id: 'cluster-lead-1',
        feed_id: 'feed-blog',
        feed_title: 'Source Blog',
        feed_enabled: true,
        url: 'https://blog.example.com/lead',
        title: 'Lead Article Title',
        summary: 'Lead summary',
        author: 'Lead Author',
        read: false,
        saved: false,
        thumbs_up: false,
        thumbs_down: false,
        hidden: false,
      },
      {
        id: 'cluster-sib-cached',
        feed_id: 'feed-hn',
        feed_title: 'Hacker News',
        feed_enabled: true,
        url: 'https://news.ycombinator.com/item?id=888',
        title: 'Cached Sibling Real Title',
        summary: 'Cached sibling real summary',
        author: 'Sibling Author',
        read: false,
        saved: true,
        thumbs_up: true,
        thumbs_down: false,
        hidden: false,
      },
    ]);

    // Positional mark-read offline queues lead with snapshot and siblings without fallback snapshots.
    await enqueueOfflineMutations('reader', [
      {
        articleId: 'cluster-lead-1',
        type: 'read',
        articleSnapshot: {
          id: 'cluster-lead-1',
          feed_id: 'feed-blog',
          url: 'https://blog.example.com/lead',
          title: 'Lead Article Title',
          read: false,
        },
      },
      {
        articleId: 'cluster-sib-cached',
        type: 'read',
      },
      {
        articleId: 'cluster-sib-uncached',
        type: 'read',
      },
    ]);

    const afterReadSibling = await getCachedArticleById(
      'reader',
      'cluster-sib-cached',
    );
    expect(afterReadSibling).toMatchObject({
      id: 'cluster-sib-cached',
      title: 'Cached Sibling Real Title',
      summary: 'Cached sibling real summary',
      author: 'Sibling Author',
      read: true,
      saved: true,
      thumbs_up: true,
    });
    expect(
      await getCachedArticleById('reader', 'cluster-sib-uncached'),
    ).toBeNull();

    // Undo caches only the top-level lead and restores siblings via applyMutationsToCachedArticles with no fallbackArticle.
    await cacheArticles('reader', [
      {
        id: 'cluster-lead-1',
        feed_id: 'feed-blog',
        feed_title: 'Source Blog',
        feed_enabled: true,
        url: 'https://blog.example.com/lead',
        title: 'Lead Article Title',
        summary: 'Lead summary',
        author: 'Lead Author',
        read: false,
        saved: false,
        thumbs_up: false,
        thumbs_down: false,
        hidden: false,
      },
    ]);
    await applyMutationsToCachedArticles('reader', [
      { articleId: 'cluster-sib-cached', type: 'unread' },
      { articleId: 'cluster-sib-uncached', type: 'unread' },
    ]);

    const afterUndoSibling = (await getCachedArticles('reader')).find(
      (item) => item.id === 'cluster-sib-cached',
    );
    expect(afterUndoSibling).toMatchObject({
      id: 'cluster-sib-cached',
      title: 'Cached Sibling Real Title',
      summary: 'Cached sibling real summary',
      author: 'Sibling Author',
      read: false,
      saved: true,
      thumbs_up: true,
    });
    expect(
      (await getCachedArticles('reader')).find(
        (item) => item.id === 'cluster-sib-uncached',
      ),
    ).toBeUndefined();
  });

  it('reconciles muted and undone articles in IndexedDB while preserving full body content and notifying listeners', async () => {
    await cacheArticles('reader', [
      {
        id: 'mute-cached-1',
        feed_id: 'feed-1',
        url: 'https://example.com/mute-1',
        title: 'Cached Muted Story',
        author: 'Jane Doe',
        content: '<p>Full crawled body that must survive mute and undo</p>',
        body_origin: 'crawled',
        read: false,
        saved: false,
        hidden: false,
        hide_on_open: true,
        history_cached: true,
        reading_progress_ratio: 0.45,
        reading_checkpoint_updated_at: 1_750_000_000_000,
      },
      {
        id: 'mute-visible-stay',
        feed_id: 'feed-1',
        url: 'https://example.com/stay',
        title: 'Unrelated Story',
        author: 'Other Author',
        read: false,
        saved: false,
        hidden: false,
      },
    ]);

    const dispatchedEvents: string[] = [];
    const originalWindow = globalThis.window;
    const originalCustomEvent = globalThis.CustomEvent;
    Object.defineProperty(globalThis, 'CustomEvent', {
      configurable: true,
      value: class TestCustomEvent {
        type: string;
        constructor(type: string) {
          this.type = type;
        }
      },
    });
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {
        dispatchEvent: (event: { type: string }) => {
          dispatchedEvents.push(event.type);
          return true;
        },
      },
    });

    try {
      await reconcileMutedArticlesInCache('reader', {
        articleIds: ['mute-cached-1', 'mute-fallback-2', 'mute-missing-3'],
        action: 'mute',
        rule: 'author:Jane Doe',
        fallbackArticles: [
          {
            id: 'mute-cached-1',
            feed_id: 'feed-1',
            url: 'https://example.com/mute-1',
            title: 'Cached Muted Story',
            author: 'Jane Doe',
            content: '',
            read: false,
            saved: false,
            hidden: false,
          },
          {
            id: 'mute-fallback-2',
            feed_id: 'feed-1',
            url: 'https://example.com/mute-2',
            title: 'Fallback Loaded Story',
            author: 'Jane Doe',
            read: false,
            saved: false,
            hidden: false,
          },
        ],
      });

      expect(dispatchedEvents).toEqual([OFFLINE_ARTICLES_CHANGED_EVENT]);

      const mutedCached = await getCachedArticleById('reader', 'mute-cached-1');
      expect(mutedCached).toMatchObject({
        id: 'mute-cached-1',
        hidden: true,
        hide_on_open: false,
        history_cached: false,
        hide_reason: 'filter_rule',
        filter_rule_match: 'author:Jane Doe',
        filter_rule_type: 'block',
        filter_rule_scope: 'feed',
        content: '<p>Full crawled body that must survive mute and undo</p>',
        body_origin: 'crawled',
        reading_progress_ratio: 0.45,
      });

      const mutedFallback = await getCachedArticleById(
        'reader',
        'mute-fallback-2',
      );
      expect(mutedFallback).toMatchObject({
        id: 'mute-fallback-2',
        hidden: true,
        hide_on_open: false,
        history_cached: false,
        hide_reason: 'filter_rule',
        filter_rule_match: 'author:Jane Doe',
        filter_rule_type: 'block',
        filter_rule_scope: 'feed',
      });
      expect(await getCachedArticleById('reader', 'mute-missing-3')).toBeNull();

      const visibleOffline = await getCachedArticles('reader', {
        visibleOnly: true,
      });
      expect(visibleOffline.map((item) => item.id)).toEqual([
        'mute-visible-stay',
      ]);

      const hiddenOffline = (await getCachedArticles('reader')).filter((item) =>
        matchesOfflineVisibility(item, 'hidden'),
      );
      expect(hiddenOffline.map((item) => item.id).sort()).toEqual([
        'mute-cached-1',
        'mute-fallback-2',
      ]);
      expect(
        hiddenOffline.every(
          (item) =>
            item.hide_reason === 'filter_rule' &&
            item.filter_rule_match === 'author:Jane Doe',
        ),
      ).toBe(true);

      await reconcileMutedArticlesInCache('reader', {
        articleIds: ['mute-cached-1', 'mute-fallback-2'],
        action: 'undo',
        rule: 'author:Jane Doe',
      });

      expect(dispatchedEvents).toEqual([
        OFFLINE_ARTICLES_CHANGED_EVENT,
        OFFLINE_ARTICLES_CHANGED_EVENT,
      ]);

      const restoredCached = await getCachedArticleById(
        'reader',
        'mute-cached-1',
      );
      expect(restoredCached).toMatchObject({
        id: 'mute-cached-1',
        hidden: false,
        hide_on_open: false,
        hide_reason: null,
        content: '<p>Full crawled body that must survive mute and undo</p>',
        body_origin: 'crawled',
      });
      expect(restoredCached?.filter_rule_match).toBeUndefined();
      expect(restoredCached?.filter_rule_type).toBeUndefined();
      expect(restoredCached?.filter_rule_scope).toBeUndefined();

      const visibleAfterUndo = await getCachedArticles('reader', {
        visibleOnly: true,
      });
      expect(visibleAfterUndo.map((item) => item.id).sort()).toEqual([
        'mute-cached-1',
        'mute-fallback-2',
        'mute-visible-stay',
      ]);

      const hiddenAfterUndo = (await getCachedArticles('reader')).filter(
        (item) => matchesOfflineVisibility(item, 'hidden'),
      );
      expect(hiddenAfterUndo).toEqual([]);
    } finally {
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        value: originalWindow,
      });
      Object.defineProperty(globalThis, 'CustomEvent', {
        configurable: true,
        value: originalCustomEvent,
      });
    }
  });

  it('fences reconcileMutedArticlesInCache writes against stale clearGeneration', async () => {
    await cacheArticles('reader', [
      {
        id: 'mute-fenced-1',
        feed_id: 'feed-1',
        url: 'https://example.com/fenced-1',
        title: 'Fenced Story',
        hidden: false,
      },
    ]);
    const staleGeneration = getClearGeneration() - 1;

    await reconcileMutedArticlesInCache('reader', {
      articleIds: ['mute-fenced-1'],
      action: 'mute',
      rule: 'author:Jane Doe',
      expectedGeneration: staleGeneration,
    });

    const cached = await getCachedArticleById('reader', 'mute-fenced-1');
    expect(cached?.hidden).toBe(false);
    expect(cached?.hide_reason ?? null).toBeNull();
  });

  it('detects user_tags additions, edits, reordering, and clearing in cacheArticles while preserving tags when omitted', async () => {
    const baseArticle = {
      id: 'art-tags-sync',
      url: 'https://example.com/tags-sync',
      title: 'Tagged Saved Article',
      saved: true,
    };

    vi.spyOn(Date, 'now').mockReturnValue(10_000);
    try {
      await cacheArticles('reader', [baseArticle]);
      const initial = await getCachedArticleById('reader', 'art-tags-sync');
      expect(initial?.updatedAt).toBe(10_000);

      // Adding tags to a previously untagged cached article writes the update.
      vi.spyOn(Date, 'now').mockReturnValue(11_000);
      await cacheArticles('reader', [
        { ...baseArticle, user_tags: ['rust', 'systems'] },
      ]);
      const afterAdd = await getCachedArticleById('reader', 'art-tags-sync');
      expect(afterAdd?.user_tags).toEqual(['rust', 'systems']);
      expect(afterAdd?.updatedAt).toBe(11_000);

      // Caching identical user_tags does not churn updatedAt.
      vi.spyOn(Date, 'now').mockReturnValue(12_000);
      await cacheArticles('reader', [
        { ...baseArticle, user_tags: ['rust', 'systems'] },
      ]);
      const unchanged = await getCachedArticleById('reader', 'art-tags-sync');
      expect(unchanged?.user_tags).toEqual(['rust', 'systems']);
      expect(unchanged?.updatedAt).toBe(11_000);

      // Omitting user_tags preserves existing cached tags via mergeArticleWithPrevious.
      vi.spyOn(Date, 'now').mockReturnValue(13_000);
      await cacheArticles('reader', [{ ...baseArticle }]);
      const afterOmit = await getCachedArticleById('reader', 'art-tags-sync');
      expect(afterOmit?.user_tags).toEqual(['rust', 'systems']);
      expect(afterOmit?.updatedAt).toBe(11_000);

      // Editing / reordering tags updates the stored record.
      vi.spyOn(Date, 'now').mockReturnValue(14_000);
      await cacheArticles('reader', [
        { ...baseArticle, user_tags: ['systems', 'rust'] },
      ]);
      const afterReorder = await getCachedArticleById(
        'reader',
        'art-tags-sync',
      );
      expect(afterReorder?.user_tags).toEqual(['systems', 'rust']);
      expect(afterReorder?.updatedAt).toBe(14_000);

      // Explicit empty array clears removed tags and updates the stored record.
      vi.spyOn(Date, 'now').mockReturnValue(15_000);
      await cacheArticles('reader', [{ ...baseArticle, user_tags: [] }]);
      const afterClear = await getCachedArticleById('reader', 'art-tags-sync');
      expect(afterClear?.user_tags).toEqual([]);
      expect(afterClear?.updatedAt).toBe(15_000);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('normalizes snoozed_until, detects diffs, excludes actively snoozed unread items from storage summary, and patches via updateCachedArticleSnoozedUntil', async () => {
    const baseNow = 1_750_000_000_000;
    const futureSnooze = baseNow + 3_600_000;
    const pastSnooze = baseNow - 60_000;
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(baseNow);

    try {
      await activateOfflineUser('reader');
      await cacheArticles('reader', [
        {
          id: 'art-snooze-active',
          url: 'https://example.com/snooze-active',
          title: 'Active Snooze',
          read: false,
          saved: false,
          hidden: false,
          feed_enabled: true,
          snoozed_until: futureSnooze,
        },
        {
          id: 'art-snooze-expired',
          url: 'https://example.com/snooze-expired',
          title: 'Expired Snooze',
          read: false,
          saved: false,
          hidden: false,
          feed_enabled: true,
          snoozed_until: pastSnooze,
        },
        {
          id: 'art-snooze-nan',
          url: 'https://example.com/snooze-nan',
          title: 'Invalid Snooze',
          read: false,
          saved: false,
          hidden: false,
          feed_enabled: true,
          snoozed_until: Number.NaN,
        },
      ]);

      expect(
        (await getCachedArticleById('reader', 'art-snooze-active'))
          ?.snoozed_until,
      ).toBe(futureSnooze);
      expect(
        (await getCachedArticleById('reader', 'art-snooze-nan'))?.snoozed_until,
      ).toBeNull();

      // Actively snoozed article is excluded from unread count; expired and null are counted.
      const summaryBefore = await getOfflineStorageSummary('reader');
      expect(summaryBefore.unreadArticleCount).toBe(2);

      // Patching snoozed_until to null immediately includes it in unread counts and updates updatedAt.
      nowSpy.mockReturnValue(baseNow + 1_000);
      await updateCachedArticleSnoozedUntil(
        'reader',
        ['art-snooze-active'],
        null,
      );
      const afterUnsnooze = await getCachedArticleById(
        'reader',
        'art-snooze-active',
      );
      expect(afterUnsnooze?.snoozed_until).toBeNull();
      expect(afterUnsnooze?.updatedAt).toBe(baseNow + 1_000);
      expect(
        (await getOfflineStorageSummary('reader')).unreadArticleCount,
      ).toBe(3);

      // Patching snoozed_until to a future timestamp immediately removes it from unread counts.
      nowSpy.mockReturnValue(baseNow + 2_000);
      await updateCachedArticleSnoozedUntil(
        'reader',
        ['art-snooze-active'],
        futureSnooze,
      );
      const afterResnooze = await getCachedArticleById(
        'reader',
        'art-snooze-active',
      );
      expect(afterResnooze?.snoozed_until).toBe(futureSnooze);
      expect(afterResnooze?.updatedAt).toBe(baseNow + 2_000);
      expect(
        (await getOfflineStorageSummary('reader')).unreadArticleCount,
      ).toBe(2);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('detects note-only and note_updated_at-only changes when caching articles', async () => {
    const baseNow = 1_750_000_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(baseNow);
    try {
      const baseArticle = {
        id: 'art-note-change',
        url: 'https://example.com/note-change',
        title: 'Article with mutable note',
        summary: 'Summary',
        content: '<p>Body</p>',
        read: false,
        saved: true,
        hidden: false,
      };

      // Legacy record without note fields.
      await cacheArticles('reader', [baseArticle]);
      const initial = await getCachedArticleById('reader', 'art-note-change');
      expect(initial?.note).toBeUndefined();
      expect(initial?.updatedAt).toBe(baseNow);

      // Adding a note updates the cached record and updatedAt.
      nowSpy.mockReturnValue(baseNow + 1_000);
      await cacheArticles('reader', [
        {
          ...baseArticle,
          note: 'First note',
          note_updated_at: '2026-05-10T10:00:00.000Z',
        },
      ]);
      const withNote = await getCachedArticleById('reader', 'art-note-change');
      expect(withNote?.note).toBe('First note');
      expect(withNote?.note_updated_at).toBe('2026-05-10T10:00:00.000Z');
      expect(withNote?.updatedAt).toBe(baseNow + 1_000);

      // Re-caching identical note fields does not rewrite updatedAt.
      nowSpy.mockReturnValue(baseNow + 2_000);
      await cacheArticles('reader', [
        {
          ...baseArticle,
          note: 'First note',
          note_updated_at: '2026-05-10T10:00:00.000Z',
        },
      ]);
      const unchanged = await getCachedArticleById('reader', 'art-note-change');
      expect(unchanged?.updatedAt).toBe(baseNow + 1_000);

      // Changing only note_updated_at marks the cached article as changed.
      nowSpy.mockReturnValue(baseNow + 3_000);
      await cacheArticles('reader', [
        {
          ...baseArticle,
          note: 'First note',
          note_updated_at: '2026-05-10T11:00:00.000Z',
        },
      ]);
      const timestampChanged = await getCachedArticleById(
        'reader',
        'art-note-change',
      );
      expect(timestampChanged?.note_updated_at).toBe(
        '2026-05-10T11:00:00.000Z',
      );
      expect(timestampChanged?.updatedAt).toBe(baseNow + 3_000);

      // Changing only note text marks the cached article as changed.
      nowSpy.mockReturnValue(baseNow + 4_000);
      await cacheArticles('reader', [
        {
          ...baseArticle,
          note: 'Edited note',
          note_updated_at: '2026-05-10T11:00:00.000Z',
        },
      ]);
      const textChanged = await getCachedArticleById(
        'reader',
        'art-note-change',
      );
      expect(textChanged?.note).toBe('Edited note');
      expect(textChanged?.updatedAt).toBe(baseNow + 4_000);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('normalizes feed_default_sort on cached articles and layout summaries and updates both on reconcileCachedFeed', async () => {
    const baseNow = 1_760_100_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(baseNow);
    try {
      await cacheLayoutFeedSummary('reader', {
        totalFeeds: 2,
        pausedFeeds: 0,
        feedCategories: ['Tech'],
        feeds: [
          {
            id: 'feed-sort-1',
            title: 'Chronological Blog',
            icon_url: null,
            category: 'Tech',
            unread_count: 1,
            default_sort: 'oldest',
          },
          {
            id: 'feed-sort-2',
            title: 'Invalid Sort Blog',
            icon_url: null,
            category: 'Tech',
            unread_count: 0,
            default_sort: 'bogus' as never,
          },
        ],
      });

      const initialSummary = await getCachedLayoutFeedSummary('reader');
      expect(
        initialSummary?.feeds?.find((f) => f.id === 'feed-sort-1')
          ?.default_sort,
      ).toBe('oldest');
      expect(
        initialSummary?.feeds?.find((f) => f.id === 'feed-sort-2')
          ?.default_sort,
      ).toBeNull();

      await cacheArticles('reader', [
        {
          id: 'art-feed-sort-1',
          feed_id: 'feed-sort-1',
          url: 'https://example.com/sort-1',
          title: 'Sort Article 1',
          feed_default_sort: 'bogus' as never,
        },
      ]);
      const normalizedInvalid = await getCachedArticleById(
        'reader',
        'art-feed-sort-1',
      );
      expect(normalizedInvalid?.feed_default_sort).toBeNull();
      expect(normalizedInvalid?.updatedAt).toBe(baseNow);

      // Updating feed_default_sort marks the cached article dirty.
      nowSpy.mockReturnValue(baseNow + 2_000);
      await cacheArticles('reader', [
        {
          id: 'art-feed-sort-1',
          feed_id: 'feed-sort-1',
          url: 'https://example.com/sort-1',
          title: 'Sort Article 1',
          feed_default_sort: 'oldest',
        },
      ]);
      const updatedSort = await getCachedArticleById(
        'reader',
        'art-feed-sort-1',
      );
      expect(updatedSort?.feed_default_sort).toBe('oldest');
      expect(updatedSort?.updatedAt).toBe(baseNow + 2_000);

      // reconcileCachedFeed updates both cached articles and layout-feed-summary immediately.
      nowSpy.mockReturnValue(baseNow + 5_000);
      await reconcileCachedFeed('reader', 'feed-sort-1', {
        type: 'update',
        defaultSort: 'newest',
      });
      expect(
        (await getCachedArticleById('reader', 'art-feed-sort-1'))
          ?.feed_default_sort,
      ).toBe('newest');
      expect(
        (await getCachedLayoutFeedSummary('reader'))?.feeds?.find(
          (f) => f.id === 'feed-sort-1',
        )?.default_sort,
      ).toBe('newest');

      // Clearing feed defaultSort back to null reconciles both stores to null.
      await reconcileCachedFeed('reader', 'feed-sort-1', {
        type: 'update',
        defaultSort: null,
      });
      expect(
        (await getCachedArticleById('reader', 'art-feed-sort-1'))
          ?.feed_default_sort,
      ).toBeNull();
      expect(
        (await getCachedLayoutFeedSummary('reader'))?.feeds?.find(
          (f) => f.id === 'feed-sort-1',
        )?.default_sort,
      ).toBeNull();
    } finally {
      vi.restoreAllMocks();
    }
  });
});

describe('cached feed audio preferences', () => {
  it('patches provided preferences, clears explicit nulls and keeps omitted ones', async () => {
    await cacheArticles('reader', [
      {
        id: 'art-audio-1',
        feed_id: 'feed-audio-1',
        url: 'https://example.com/audio-1',
        title: 'Episode',
        feed_audio_playback_rate: 1.25,
      },
    ]);
    const readPrefs = async () => {
      const article = await getCachedArticleById('reader', 'art-audio-1');
      return [
        article?.feed_audio_playback_rate,
        article?.feed_audio_skip_intro_secs,
        article?.feed_audio_skip_outro_secs,
      ];
    };

    await syncOfflineFeedAction('reader', 'feed-audio-1', {
      type: 'update',
      audioPlaybackRate: 1.5,
      audioSkipIntroSecs: 45,
      audioSkipOutroSecs: 30,
    });
    expect(await readPrefs()).toEqual([1.5, 45, 30]);

    await syncOfflineFeedAction('reader', 'feed-audio-1', {
      type: 'update',
      audioPlaybackRate: null,
      audioSkipOutroSecs: null,
    });
    expect(await readPrefs()).toEqual([null, 45, null]);
  });

  it('patches preferences on cached digest articles', async () => {
    await cacheDigest('reader', {
      id: 'audio-digest',
      generatedAt: 1_000,
      payload: {
        allArticles: [
          {
            id: 'art-audio-digest',
            feed_id: 'feed-audio-3',
            title: 'Episode',
            feed_audio_skip_intro_secs: 45,
          },
        ],
      },
    });

    await syncOfflineFeedAction('reader', 'feed-audio-3', {
      type: 'update',
      audioPlaybackRate: 1.75,
      audioSkipIntroSecs: null,
    });

    const [digest] = await getCachedDigests('reader');
    expect(
      (digest.payload as { allArticles: unknown[] }).allArticles[0],
    ).toMatchObject({
      feed_audio_playback_rate: 1.75,
      feed_audio_skip_intro_secs: null,
    });
  });

  it('stores a re-cached article whose only change is an audio preference', async () => {
    const article = {
      id: 'art-audio-2',
      feed_id: 'feed-audio-2',
      url: 'https://example.com/audio-2',
      title: 'Episode',
    };
    for (const [field, value] of [
      ['feed_audio_playback_rate', 2],
      ['feed_audio_skip_intro_secs', 15],
      ['feed_audio_skip_outro_secs', 20],
    ] as const) {
      await cacheArticles('reader', [article]);
      await cacheArticles('reader', [{ ...article, [field]: value }]);
      expect(
        (await getCachedArticleById('reader', 'art-audio-2'))?.[field],
      ).toBe(value);
    }
  });
});

describe('reconciling merged feeds', () => {
  beforeEach(async () => {
    memory.reset();
    await activateOfflineUser('reader');
  });

  it('re-parents moved articles with target feed metadata, preserves their outbox mutations, and prunes only deleted duplicates', async () => {
    await cacheArticles('reader', [
      {
        id: 'art-target-existing',
        feed_id: 'feed-target',
        feed_title: 'Target Dispatch',
        feed_url: 'https://target.example/feed.xml',
        feed_site_url: 'https://target.example',
        feed_category: 'Tech',
        feed_open_mode: 'reader',
        feed_default_sort: 'newest',
        feed_enabled: true,
        feed_audio_playback_rate: 1.5,
        url: 'https://target.example/posts/existing',
        title: 'Target Existing Article',
        read: false,
      },
      {
        id: 'art-moved-saved',
        feed_id: 'feed-source',
        feed_title: 'Old Source',
        feed_url: 'https://old.example/feed.xml',
        feed_category: 'Legacy',
        feed_enabled: false,
        url: 'https://old.example/posts/saved',
        title: 'Moved Saved Article',
        saved: true,
        read: false,
      },
      {
        id: 'art-moved-unread',
        feed_id: 'feed-source',
        feed_title: 'Old Source',
        feed_url: 'https://old.example/feed.xml',
        feed_category: 'Legacy',
        feed_enabled: false,
        url: 'https://old.example/posts/unread',
        title: 'Moved Unread Article',
        read: false,
      },
      {
        id: 'art-dup-deleted',
        feed_id: 'feed-source',
        feed_title: 'Old Source',
        feed_url: 'https://old.example/feed.xml',
        feed_category: 'Legacy',
        url: 'https://target.example/posts/existing',
        title: 'Colliding Duplicate',
        read: false,
      },
    ]);

    await memory.putRecords('outbox', [
      {
        id: 'mut-moved-saved',
        scope: 'reader',
        articleId: 'art-moved-saved',
        type: 'save',
        state: 'pending',
        createdAt: 1_000,
        sequence: 1,
      },
      {
        id: 'mut-dup-deleted',
        scope: 'reader',
        articleId: 'art-dup-deleted',
        type: 'read',
        state: 'pending',
        createdAt: 1_001,
        sequence: 2,
      },
    ]);

    await syncOfflineFeedAction('reader', ['feed-source'], {
      type: 'merge',
      targetFeedId: 'feed-target',
      targetFeedTitle: 'Fallback Title',
      targetFeedCategory: 'Fallback Cat',
      deletedArticleIds: ['art-dup-deleted'],
    });

    const movedSaved = await getCachedArticleById('reader', 'art-moved-saved');
    expect(movedSaved).toMatchObject({
      id: 'art-moved-saved',
      feed_id: 'feed-target',
      feed_title: 'Target Dispatch',
      feed_url: 'https://target.example/feed.xml',
      feed_site_url: 'https://target.example',
      feed_category: 'Tech',
      feed_open_mode: 'reader',
      feed_default_sort: 'newest',
      feed_enabled: true,
      feed_audio_playback_rate: 1.5,
      saved: true,
    });

    const movedUnread = await getCachedArticleById(
      'reader',
      'art-moved-unread',
    );
    expect(movedUnread).toMatchObject({
      id: 'art-moved-unread',
      feed_id: 'feed-target',
      feed_title: 'Target Dispatch',
      feed_category: 'Tech',
      feed_enabled: true,
    });

    expect(await getCachedArticleById('reader', 'art-dup-deleted')).toBeNull();
    expect(
      await getCachedArticleById('reader', 'art-target-existing'),
    ).not.toBeNull();

    const remainingOutbox = (await memory.getAllRecords('outbox')) as Array<{
      id: string;
      articleId: string;
    }>;
    expect(remainingOutbox.map((m) => m.id)).toEqual(['mut-moved-saved']);
  });

  it('falls back to cached layout summary and action metadata when target has no cached articles, and drops absorbed feed from layout summary', async () => {
    await cacheLayoutFeedSummary('reader', {
      totalFeeds: 2,
      pausedFeeds: 1,
      feedCategories: ['Legacy', 'Science'],
      feeds: [
        {
          id: 'feed-src-empty',
          title: 'Legacy Source',
          url: 'https://legacy.example/rss.xml',
          icon_url: null,
          category: 'Legacy',
          enabled: 0,
          unread_count: 2,
        },
        {
          id: 'feed-tgt-empty',
          title: 'Science Daily',
          url: 'https://science.example/rss.xml',
          site_url: 'https://science.example',
          icon_url: null,
          category: 'Science',
          enabled: 1,
          default_sort: 'oldest',
          unread_count: 0,
        },
      ],
    });
    await cacheArticles('reader', [
      {
        id: 'art-src-1',
        feed_id: 'feed-src-empty',
        feed_title: 'Legacy Source',
        feed_category: 'Legacy',
        feed_enabled: false,
        url: 'https://legacy.example/1',
        title: 'Source Article 1',
      },
    ]);

    await syncOfflineFeedAction('reader', ['feed-src-empty'], {
      type: 'merge',
      targetFeedId: 'feed-tgt-empty',
      targetFeedTitle: 'Action Title',
      targetFeedCategory: 'Action Cat',
    });

    const moved = await getCachedArticleById('reader', 'art-src-1');
    expect(moved).toMatchObject({
      feed_id: 'feed-tgt-empty',
      feed_title: 'Science Daily',
      feed_url: 'https://science.example/rss.xml',
      feed_site_url: 'https://science.example',
      feed_category: 'Science',
      feed_default_sort: 'oldest',
      feed_enabled: true,
    });

    const summary = await getCachedLayoutFeedSummary('reader');
    expect(summary).toMatchObject({
      totalFeeds: 1,
      pausedFeeds: 0,
      feedCategories: ['Science'],
    });
    expect(summary?.feeds?.map((f) => f.id)).toEqual(['feed-tgt-empty']);

    // When neither target articles nor layout summary exist, fall back to action fields and keep all outbox mutations when deletedArticleIds is omitted.
    await cacheArticles('reader', [
      {
        id: 'art-src-action-fallback',
        feed_id: 'feed-src-no-summary',
        feed_title: 'Old Title',
        feed_category: 'Old Cat',
        url: 'https://old.example/fallback',
        title: 'Fallback Article',
      },
    ]);
    await memory.putRecords('outbox', [
      {
        id: 'mut-keep-all',
        scope: 'reader',
        articleId: 'art-src-action-fallback',
        type: 'read',
        state: 'pending',
        createdAt: 2_000,
        sequence: 10,
      },
    ]);

    await syncOfflineFeedAction('reader', ['feed-src-no-summary'], {
      type: 'merge',
      targetFeedId: 'feed-tgt-no-summary',
      targetFeedTitle: 'Action Target Title',
      targetFeedCategory: 'Action Target Cat',
    });

    expect(
      await getCachedArticleById('reader', 'art-src-action-fallback'),
    ).toMatchObject({
      feed_id: 'feed-tgt-no-summary',
      feed_title: 'Action Target Title',
      feed_category: 'Action Target Cat',
      feed_enabled: true,
    });
    const outboxAfter = (await memory.getAllRecords('outbox')) as Array<{
      id: string;
    }>;
    expect(outboxAfter.map((m) => m.id)).toContain('mut-keep-all');
  });

  it('retains saved, history, and recovery articles when merging into a disabled or globally hidden target feed', async () => {
    await cacheArticles('reader', [
      {
        id: 'art-disabled-target',
        feed_id: 'feed-target-disabled',
        feed_title: 'Paused Target',
        feed_enabled: false,
        feed_hide_globally: true,
        url: 'https://paused.example/0',
        title: 'Paused Target Article',
        saved: true,
      },
      {
        id: 'art-move-ordinary',
        feed_id: 'feed-src-to-disabled',
        feed_title: 'Active Source',
        url: 'https://active.example/ordinary',
        title: 'Ordinary Unread',
        read: false,
      },
      {
        id: 'art-move-saved',
        feed_id: 'feed-src-to-disabled',
        feed_title: 'Active Source',
        url: 'https://active.example/saved',
        title: 'Saved Item',
        saved: true,
      },
      {
        id: 'art-move-history',
        feed_id: 'feed-src-to-disabled',
        feed_title: 'Active Source',
        url: 'https://active.example/history',
        title: 'Read History Item',
        read: true,
        read_at: 10_000,
      },
      {
        id: 'art-move-recovery',
        feed_id: 'feed-src-to-disabled',
        feed_title: 'Active Source',
        url: 'https://active.example/recovery',
        title: 'Hidden Recovery Item',
        hidden: true,
        hide_reason: 'manual_hide',
      },
    ]);

    await syncOfflineFeedAction('reader', ['feed-src-to-disabled'], {
      type: 'merge',
      targetFeedId: 'feed-target-disabled',
    });

    expect(
      await getCachedArticleById('reader', 'art-move-ordinary'),
    ).toBeNull();
    expect(
      await getCachedArticleById('reader', 'art-move-saved'),
    ).toMatchObject({
      feed_id: 'feed-target-disabled',
      feed_title: 'Paused Target',
      feed_enabled: false,
      feed_hide_globally: true,
    });
    expect(
      await getCachedArticleById('reader', 'art-move-history'),
    ).toMatchObject({
      feed_id: 'feed-target-disabled',
    });
    expect(
      await getCachedArticleById('reader', 'art-move-recovery'),
    ).toMatchObject({
      feed_id: 'feed-target-disabled',
    });
  });

  it('reconciles cached digests by dropping deleted duplicates, re-pointing surviving articles and clusters, and removing source-scoped digests', async () => {
    await cacheDigest('reader', {
      id: 'briefing-unscoped-7',
      generatedAt: 5_000,
      payload: {
        allArticles: [
          {
            id: 'art-digest-moved',
            feed_id: 'feed-merge-src',
            feed_title: 'Old Feed',
            feed_category: 'Old',
            title: 'Moved Story',
            read: false,
            saved: false,
          },
          {
            id: 'art-digest-dup',
            feed_id: 'feed-merge-src',
            feed_title: 'Old Feed',
            feed_category: 'Old',
            title: 'Duplicate Story',
            read: false,
            saved: false,
          },
          {
            id: 'art-digest-target',
            feed_id: 'feed-merge-tgt',
            feed_title: 'Target Feed',
            feed_category: 'Tech',
            title: 'Target Story',
            read: false,
            saved: false,
          },
        ],
        clusters: [
          {
            representativeId: 'art-digest-moved',
            articleIds: ['art-digest-moved', 'art-digest-dup'],
            feedIds: ['feed-merge-src'],
          },
          {
            representativeId: 'art-digest-target',
            articleIds: ['art-digest-target'],
            feedIds: ['feed-merge-tgt'],
          },
        ],
        activeFeeds: [
          { feedId: 'feed-merge-src', title: 'Old Feed', count: 2 },
          { feedId: 'feed-merge-tgt', title: 'Target Feed', count: 1 },
        ],
      },
    });
    await cacheDigest('reader', {
      id: 'briefing-feed-feed-merge-src-7',
      generatedAt: 5_000,
      payload: {
        feedId: 'feed-merge-src',
        allArticles: [
          {
            id: 'art-digest-moved',
            feed_id: 'feed-merge-src',
            feed_title: 'Old Feed',
            title: 'Moved Story',
          },
        ],
      },
    });

    await syncOfflineFeedAction('reader', ['feed-merge-src'], {
      type: 'merge',
      targetFeedId: 'feed-merge-tgt',
      targetFeedTitle: 'Target Feed',
      targetFeedCategory: 'Tech',
      deletedArticleIds: ['art-digest-dup'],
    });

    const digests = await getCachedDigests('reader');
    expect(digests.map((d) => d.id)).toEqual(['briefing-unscoped-7']);
    const payload = digests[0].payload as {
      allArticles: Array<Record<string, unknown>>;
      clusters: Array<{ articleIds: string[]; feedIds: string[] }>;
      activeFeeds: Array<{ feedId: string; title: string; count: number }>;
    };
    expect(payload.allArticles.map((a) => a.id)).toEqual([
      'art-digest-moved',
      'art-digest-target',
    ]);
    expect(payload.allArticles[0]).toMatchObject({
      id: 'art-digest-moved',
      feed_id: 'feed-merge-tgt',
      feed_title: 'Target Feed',
      feed_category: 'Tech',
    });
    expect(payload.clusters[0]).toMatchObject({
      articleIds: ['art-digest-moved'],
      feedIds: ['feed-merge-tgt'],
    });
    expect(payload.activeFeeds).toEqual([
      { feedId: 'feed-merge-tgt', title: 'Target Feed', count: 2 },
    ]);
  });

  it('removes merged articles from category digests when the target category differs and prunes their clusters', async () => {
    const movingArticle = {
      id: 'art-category-moving',
      url: 'https://example.com/moving',
      feed_id: 'feed-category-source',
      feed_title: 'Old Category Source',
      feed_category: 'Old',
      title: 'Moving Story',
    };
    const remainingArticle = {
      id: 'art-category-remaining',
      url: 'https://example.com/remaining',
      feed_id: 'feed-category-sibling',
      feed_title: 'Old Category Sibling',
      feed_category: 'Old',
      title: 'Remaining Story',
    };
    await cacheArticles('reader', [
      movingArticle,
      remainingArticle,
      {
        id: 'art-category-target',
        url: 'https://example.com/target',
        title: 'Target Story',
        feed_id: 'feed-category-target',
        feed_title: 'Tech Target',
        feed_category: 'Tech',
      },
    ]);
    await cacheDigest('reader', {
      id: 'briefing-cat-Old-7',
      generatedAt: 6_000,
      payload: {
        days: 7,
        category: 'Old',
        allArticles: [movingArticle, remainingArticle],
        topStories: [
          { article: movingArticle, relatedArticleIds: [movingArticle.id] },
          {
            article: remainingArticle,
            relatedArticleIds: [remainingArticle.id],
            sourceCount: 2,
          },
        ],
        clusters: [
          {
            representativeId: movingArticle.id,
            articleIds: [movingArticle.id, remainingArticle.id],
            feedIds: ['feed-category-source', 'feed-category-sibling'],
          },
        ],
        activeFeeds: [
          {
            feedId: 'feed-category-source',
            title: 'Old Category Source',
            count: 1,
          },
          {
            feedId: 'feed-category-sibling',
            title: 'Old Category Sibling',
            count: 1,
          },
        ],
      },
    });

    await syncOfflineFeedAction('reader', ['feed-category-source'], {
      type: 'merge',
      targetFeedId: 'feed-category-target',
      targetFeedTitle: 'Tech Target',
      targetFeedCategory: 'Tech',
    });

    const [digest] = await getCachedDigests('reader');
    expect(digest?.id).toBe('briefing-cat-Old-7');
    expect(digest?.payload).toMatchObject({
      allArticles: [
        { id: remainingArticle.id, feed_id: 'feed-category-sibling' },
      ],
      topStories: [
        {
          article: { id: remainingArticle.id },
          relatedArticleIds: [remainingArticle.id],
          sourceCount: 1,
        },
      ],
      clusters: [
        {
          representativeId: remainingArticle.id,
          articleIds: [remainingArticle.id],
          feedIds: ['feed-category-sibling'],
        },
      ],
      activeFeeds: [
        {
          feedId: 'feed-category-sibling',
          title: 'Old Category Sibling',
          count: 1,
        },
      ],
    });
  });
});

describe('reader web storage cleanup', () => {
  it('removes the Up Next queue, whose podcast URLs can hold private tokens', () => {
    const removeItem = vi.fn();
    vi.stubGlobal('localStorage', { removeItem });
    try {
      clearReaderWebStorage();
      expect(removeItem).toHaveBeenCalledWith(ENCLOSURE_QUEUE_STORAGE_KEY);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
