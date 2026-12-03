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
    async settleOutboxReplay() {},
  };
});

vi.mock('./db', () => memory);

import {
  advanceServerStateWatermark,
  applyMutationToCachedArticle,
  cacheArticles,
  cacheDigest,
  cacheOfflineSnapshot,
  cacheSavedArticles,
  clearOfflinePrivateData,
  getCachedArticles,
  getCachedDigests,
  getCachedSavedArticles,
  getServerStateWatermark,
  reconcileArticlesWithOfflineState,
  reconcileCachedFeed,
  reconcileCachedFeeds,
  reconcileCachedFeedUpdates,
  refreshOfflineArticleBodies,
  syncOfflineFeedAction,
  syncOfflineFeedUpdates,
} from './store';
import { DEFAULT_OFFLINE_LIMITS } from './types';
import type {
  CachedArticle,
  OfflineArticle,
  OfflineJsonValue,
  OfflineMutation,
} from './types';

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

describe('offline article cache', () => {
  beforeEach(() => memory.reset());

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
    replaceSpy.mockRestore();
  });

  it('protects all 4 bookmark cases and cached HTML bodies on SQLite restore rollback while honoring forward unsave', async () => {
    const fullHtml = (label: string) =>
      `<article><h1>${label}</h1><p>${'Full text body content. '.repeat(150)}</p></article>`;

    // Seed pre-restore state at serverStateAt = 2_000:
    // 1. pre-synced (pre-backup SQLite row, saved online before restore)
    // 2. pre-queued (pre-backup SQLite row, saved offline in outbox before restore)
    // 3. post-synced (post-backup SQLite row, saved online before restore)
    // 4. post-queued (post-backup SQLite row, saved offline in outbox before restore)
    await cacheOfflineSnapshot('reader', {
      serverStateAt: 2_000,
      articles: [
        {
          id: 'pre-queued',
          url: 'https://example.com/pre-queued',
          title: 'Pre Queued',
          content: fullHtml('Pre Queued'),
          saved: false,
        },
        {
          id: 'post-queued',
          url: 'https://example.com/post-queued',
          title: 'Post Queued',
          content: fullHtml('Post Queued'),
          saved: false,
        },
      ],
      savedArticles: [
        {
          id: 'pre-synced',
          url: 'https://example.com/pre-synced',
          title: 'Pre Synced',
          content: fullHtml('Pre Synced'),
          saved: true,
        },
        {
          id: 'post-synced',
          url: 'https://example.com/post-synced',
          title: 'Post Synced',
          content: fullHtml('Post Synced'),
          saved: true,
        },
      ],
    });

    const outbox = memory.stores.get('outbox')!;
    outbox.set('mut-pre-q', {
      id: 'mut-pre-q',
      idempotencyKey: 'idem-pre-q',
      scope: 'reader',
      articleId: 'pre-queued',
      type: 'save',
      dedupeKey: 'pre-queued:save',
      sequence: 1,
      queuedAt: 2_100,
      attempts: 0,
      nextAttemptAt: 2_100,
      state: 'pending',
    } satisfies OfflineMutation);
    outbox.set('mut-post-q', {
      id: 'mut-post-q',
      idempotencyKey: 'idem-post-q',
      scope: 'reader',
      articleId: 'post-queued',
      type: 'save',
      dedupeKey: 'post-queued:save',
      sequence: 2,
      queuedAt: 2_200,
      attempts: 0,
      nextAttemptAt: 2_200,
      state: 'pending',
    } satisfies OfflineMutation);
    await applyMutationToCachedArticle('reader', 'pre-queued', 'save');
    await applyMutationToCachedArticle('reader', 'post-queued', 'save');

    // Simulate reconnect after SQLite restore to serverStateAt = 1_000:
    // pre-synced and pre-queued exist in restored SQLite with saved = 0 and null content;
    // post-synced and post-queued do not exist in restored SQLite at all.
    await cacheOfflineSnapshot('reader', {
      serverStateAt: 1_000,
      articles: [
        {
          id: 'pre-synced',
          url: 'https://example.com/pre-synced',
          title: 'Pre Synced',
          content: null,
          saved: false,
        },
        {
          id: 'pre-queued',
          url: 'https://example.com/pre-queued',
          title: 'Pre Queued',
          content: null,
          saved: false,
        },
      ],
      savedArticles: [],
    });

    const retainedAfterRollback = await getCachedSavedArticles('reader');
    expect(retainedAfterRollback.map((a) => a.id).sort()).toEqual([
      'post-queued',
      'post-synced',
      'pre-queued',
      'pre-synced',
    ]);
    for (const article of retainedAfterRollback) {
      expect(article.content?.length).toBeGreaterThan(3_000);
    }

    // Pre-synced and post-synced were automatically re-queued as save mutations in outbox
    const queuedSaves = [...outbox.values()] as OfflineMutation[];
    expect(queuedSaves.map((m) => m.articleId).sort()).toEqual([
      'post-queued',
      'post-synced',
      'pre-queued',
      'pre-synced',
    ]);

    // Simulate pre-backup saves syncing (removed from outbox, returned in savedArticles)
    // while post-backup saves received 404 (retained in outbox with blockedStatus: 404)
    for (const m of queuedSaves) {
      if (m.articleId.startsWith('pre-')) {
        outbox.delete(m.id);
      } else {
        outbox.set(m.id, { ...m, blockedStatus: 404, attempts: 1 });
      }
    }

    // Forward sync at serverStateAt = 2_500 keeps all 4 bookmarks, and waking regenerated post-synced clears blockedStatus
    await cacheOfflineSnapshot('reader', {
      serverStateAt: 2_500,
      articles: [
        {
          id: 'post-synced',
          url: 'https://example.com/post-synced',
          title: 'Post Synced',
          content: '<p>Short feed summary</p>',
          saved: false,
        },
      ],
      savedArticles: [
        {
          id: 'pre-synced',
          url: 'https://example.com/pre-synced',
          title: 'Pre Synced',
          saved: true,
        },
        {
          id: 'pre-queued',
          url: 'https://example.com/pre-queued',
          title: 'Pre Queued',
          saved: true,
        },
      ],
    });

    const afterRegeneration = await getCachedSavedArticles('reader');
    expect(afterRegeneration.map((a) => a.id).sort()).toEqual([
      'post-queued',
      'post-synced',
      'pre-queued',
      'pre-synced',
    ]);
    expect(afterRegeneration.find((a) => a.id === 'post-synced')?.content).toBe(
      fullHtml('Post Synced'),
    );
    const wokenPostSynced = ([...outbox.values()] as OfflineMutation[]).find(
      (m) => m.articleId === 'post-synced',
    );
    expect(wokenPostSynced?.blockedStatus).toBeUndefined();

    // Normal forward sync when serverStateAt advances (3_000 >= 2_500) honors server unsave on pre-synced
    await cacheSavedArticles(
      'reader',
      [
        {
          id: 'pre-queued',
          url: 'https://example.com/pre-queued',
          title: 'Pre Queued',
          saved: true,
        },
      ],
      {},
      { serverStateAt: 3_000 },
    );
    expect(
      (await getCachedSavedArticles('reader')).map((a) => a.id),
    ).not.toContain('pre-synced');

    // Unsaving local-only post-queued removes its pending save from outbox
    await applyMutationToCachedArticle('reader', 'post-queued', 'unsave');
    expect(
      ([...outbox.values()] as OfflineMutation[]).some(
        (m) => m.articleId === 'post-queued',
      ),
    ).toBe(false);
  });

  it('enforces DEFAULT_OFFLINE_LIMITS even when more than 100 saves are protected and reconciles batch feed actions + outbox', async () => {
    const outbox = memory.stores.get('outbox')!;
    const manySaved = Array.from({ length: 120 }, (_, index) => ({
      id: `saved-${index}`,
      feed_id: index % 2 === 0 ? 'batch-feed-a' : 'batch-feed-b',
      url: `https://example.com/saved-${index}`,
      title: `Saved ${index}`,
      saved: true,
      feed_enabled: true,
    }));
    for (let i = 0; i < 120; i += 1) {
      outbox.set(`m-${i}`, {
        id: `m-${i}`,
        idempotencyKey: `k-${i}`,
        scope: 'reader',
        articleId: `saved-${i}`,
        type: 'save',
        dedupeKey: `saved-${i}:save`,
        sequence: i + 1,
        queuedAt: i + 1,
        attempts: 0,
        nextAttemptAt: i + 1,
        state: 'pending',
      } satisfies OfflineMutation);
    }
    const manyUnread = Array.from({ length: 180 }, (_, index) => ({
      id: `unread-${index}`,
      feed_id: index % 2 === 0 ? 'batch-feed-a' : 'batch-feed-b',
      url: `https://example.com/unread-${index}`,
      title: `Unread ${index}`,
      read: false,
      saved: false,
      feed_enabled: true,
    }));

    await cacheOfflineSnapshot('reader', {
      articles: manyUnread,
      savedArticles: manySaved,
    });

    const allCached = await getCachedArticles('reader');
    const savedCached = await getCachedSavedArticles('reader');
    expect(savedCached).toHaveLength(DEFAULT_OFFLINE_LIMITS.savedArticles);
    expect(allCached.length - savedCached.length).toBe(
      DEFAULT_OFFLINE_LIMITS.articles,
    );

    // Batch disable on batch-feed-a drops unread items for batch-feed-a while keeping its saved bookmarks paused
    await reconcileCachedFeed('reader', 'batch-feed-a', {
      type: 'update',
      enabled: false,
    });
    const afterPause = await getCachedArticles('reader');
    expect(
      afterPause.some((a) => a.feed_id === 'batch-feed-a' && !a.saved),
    ).toBe(false);
    expect(
      afterPause.some(
        (a) =>
          a.feed_id === 'batch-feed-a' &&
          a.saved === true &&
          a.feed_enabled === false,
      ),
    ).toBe(true);

    // Batch enable on batch-feed-a flips feed_enabled back to true on cached bookmarks
    await reconcileCachedFeed('reader', 'batch-feed-a', {
      type: 'update',
      enabled: true,
    });
    expect(
      (await getCachedSavedArticles('reader'))
        .filter((a) => a.feed_id === 'batch-feed-a')
        .every((a) => a.feed_enabled === true),
    ).toBe(true);

    // Batch delete on batch-feed-a drops all cached articles AND queued outbox mutations for batch-feed-a
    const feedAIds = manySaved
      .filter((a) => a.feed_id === 'batch-feed-a')
      .map((a) => a.id);
    await reconcileCachedFeed('reader', 'batch-feed-a', {
      type: 'delete',
      articleIds: feedAIds,
    });
    expect(
      (await getCachedArticles('reader')).some(
        (a) => a.feed_id === 'batch-feed-a',
      ),
    ).toBe(false);
    expect(
      ([...outbox.values()] as OfflineMutation[]).some((m) =>
        feedAIds.includes(m.articleId),
      ),
    ).toBe(false);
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

  it('writes only the incoming digest record and deletes evicted keys beyond 8 briefings', async () => {
    vi.useFakeTimers();
    const replaceSpy = vi.spyOn(memory, 'replaceRecords');
    try {
      vi.setSystemTime(1_000);
      for (let i = 1; i <= 8; i += 1) {
        vi.setSystemTime(1_000 + i * 10);
        await cacheDigest('reader', {
          id: `briefing-7-${i}`,
          generatedAt: 1_000 + i * 10,
          payload: { windowDays: 7, headline: `Briefing ${i}` },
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
        id: 'briefing-30-9',
        generatedAt: 2_000,
        payload: { windowDays: 30, headline: 'Briefing 9' },
      });

      expect(replaceSpy).toHaveBeenCalledTimes(9);
      expect(replaceSpy.mock.calls[8][1]).toHaveLength(1);
      expect((replaceSpy.mock.calls[8][1][0] as { id: string }).id).toBe(
        'briefing-30-9',
      );
      expect(replaceSpy.mock.calls[8][2]).toEqual(['reader\u0000briefing-7-1']);

      const cached = await getCachedDigests('reader');
      expect(cached.map((item) => item.id)).toEqual([
        'briefing-30-9',
        'briefing-7-8',
        'briefing-7-7',
        'briefing-7-6',
        'briefing-7-5',
        'briefing-7-4',
        'briefing-7-3',
        'briefing-7-2',
      ]);

      // Updating an existing briefing preserves cachedAt, writes 1 record, and deletes 0
      const previousEighth = cached.find((item) => item.id === 'briefing-7-2')!;
      vi.setSystemTime(3_000);
      await cacheDigest('reader', {
        id: 'briefing-7-2',
        generatedAt: 3_000,
        payload: { windowDays: 7, headline: 'Briefing 2 refreshed' },
      });
      expect(replaceSpy).toHaveBeenCalledTimes(10);
      expect(replaceSpy.mock.calls[9][1]).toHaveLength(1);
      expect(replaceSpy.mock.calls[9][2]).toEqual([]);

      const afterRefresh = await getCachedDigests('reader');
      expect(afterRefresh[0]).toMatchObject({
        id: 'briefing-7-2',
        cachedAt: previousEighth.cachedAt,
        updatedAt: 3_000,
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

    // 60 top ranked (art-1..art-60) + 3 referenced outside top 60 (art-81, art-86, art-93) = 63
    expect(storedPayload.allArticles).toHaveLength(63);
    const storedIds = new Set(storedPayload.allArticles.map((item) => item.id));
    expect(storedIds.has('art-1')).toBe(true);
    expect(storedIds.has('art-60')).toBe(true);
    expect(storedIds.has('art-61')).toBe(false);
    expect(storedIds.has('art-90')).toBe(false); // unreferenced relatedArticleId stays excluded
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

  it('preserves saved items and pending local state across snapshot refresh even under full 150-unread snapshots and synthetic fallbacks', async () => {
    const outbox = memory.stores.get('outbox')!;

    await cacheOfflineSnapshot('reader', {
      serverStateAt: 1_000,
      savedArticles: [
        {
          id: 'saved-synced',
          feed_id: 'feed-1',
          feed_category: 'Systems',
          url: 'https://example.com/saved-synced',
          title: 'Saved Synced',
          content: '<p>Full synced saved HTML</p>',
          saved: true,
          read: false,
        },
        {
          id: 'saved-unsaving',
          feed_id: 'feed-1',
          url: 'https://example.com/saved-unsaving',
          title: 'Saved Unsaving',
          content: '<p>Unsaving HTML</p>',
          saved: true,
          read: false,
        },
      ],
      articles: [
        {
          id: 'saved-pending',
          feed_id: 'feed-1',
          feed_category: 'Systems',
          url: 'https://example.com/saved-pending',
          title: 'Saved Pending',
          content: '<p>Full pending saved HTML</p>',
          saved: false,
          read: false,
        },
        {
          id: 'unread-in-snap',
          feed_id: 'feed-1',
          url: 'https://example.com/unread-in-snap',
          title: 'Unread In Snap',
          saved: false,
          read: false,
        },
        {
          id: 'non-saved-pending-hide',
          feed_id: 'feed-1',
          url: 'https://example.com/non-saved-pending-hide',
          title: 'Pending Hide Outside Next Snapshot',
          saved: false,
          read: false,
        },
        {
          id: 'non-saved-pending-read',
          feed_id: 'feed-1',
          url: 'https://example.com/non-saved-pending-read',
          title: 'Pending Read Outside Next Snapshot',
          saved: false,
          read: false,
        },
      ],
    });

    // Synthetic offline fallback on /saved must never evict cached bookmarks or clobber server-state-at
    await cacheSavedArticles('reader', [], {
      offlineFallback: true,
      snapshotAt: 0,
      serverStateAt: 0,
    });
    expect(await getCachedSavedArticles('reader')).toHaveLength(2);
    expect(await getServerStateWatermark('reader')).toBe(1_000);
    await advanceServerStateWatermark('reader', 1_500);
    await advanceServerStateWatermark('reader', 1_200);
    expect(await getServerStateWatermark('reader')).toBe(1_500);

    // Queue pending local mutations across saved and non-saved articles
    const pendingMutations: OfflineMutation[] = [
      {
        id: 'mut-1',
        idempotencyKey: 'idem-1',
        scope: 'reader',
        articleId: 'saved-pending',
        type: 'save',
        dedupeKey: 'saved-pending:save',
        sequence: 1,
        queuedAt: 1_100,
        attempts: 0,
        nextAttemptAt: 1_100,
        state: 'pending',
      },
      {
        id: 'mut-2',
        idempotencyKey: 'idem-2',
        scope: 'reader',
        articleId: 'saved-pending',
        type: 'thumbs_up',
        dedupeKey: 'saved-pending:thumbs_up',
        sequence: 2,
        queuedAt: 1_101,
        attempts: 0,
        nextAttemptAt: 1_101,
        state: 'pending',
      },
      {
        id: 'mut-3',
        idempotencyKey: 'idem-3',
        scope: 'reader',
        articleId: 'saved-unsaving',
        type: 'unsave',
        dedupeKey: 'saved-unsaving:save',
        sequence: 3,
        queuedAt: 1_102,
        attempts: 0,
        nextAttemptAt: 1_102,
        state: 'pending',
      },
      {
        id: 'mut-4',
        idempotencyKey: 'idem-4',
        scope: 'reader',
        articleId: 'unread-in-snap',
        type: 'read',
        dedupeKey: 'unread-in-snap:read',
        sequence: 4,
        queuedAt: 1_103,
        attempts: 0,
        nextAttemptAt: 1_103,
        state: 'pending',
      },
      {
        id: 'mut-5',
        idempotencyKey: 'idem-5',
        scope: 'reader',
        articleId: 'unread-in-snap',
        type: 'thumbs_up',
        dedupeKey: 'unread-in-snap:thumbs_up',
        sequence: 5,
        queuedAt: 1_104,
        attempts: 0,
        nextAttemptAt: 1_104,
        state: 'pending',
      },
      {
        id: 'mut-6',
        idempotencyKey: 'idem-6',
        scope: 'reader',
        articleId: 'non-saved-pending-hide',
        type: 'hide',
        dedupeKey: 'non-saved-pending-hide:hide',
        sequence: 6,
        queuedAt: 1_105,
        attempts: 0,
        nextAttemptAt: 1_105,
        state: 'pending',
      },
      {
        id: 'mut-7',
        idempotencyKey: 'idem-7',
        scope: 'reader',
        articleId: 'non-saved-pending-read',
        type: 'read',
        dedupeKey: 'non-saved-pending-read:read',
        sequence: 7,
        queuedAt: 1_106,
        attempts: 0,
        nextAttemptAt: 1_106,
        state: 'pending',
      },
    ];
    for (const item of pendingMutations) {
      outbox.set(item.id, item);
      await applyMutationToCachedArticle('reader', item.articleId, item.type);
    }

    // Refresh snapshot with 150 fresh unread articles (plus unread-in-snap still unread on server)
    const freshUnread = [
      {
        id: 'unread-in-snap',
        feed_id: 'feed-1',
        url: 'https://example.com/unread-in-snap',
        title: 'Unread In Snap',
        saved: false,
        read: false,
        thumbs_up: false,
        offline_rank_score: 500,
      },
      ...Array.from({ length: 149 }, (_, index) => ({
        id: `fresh-unread-${index + 1}`,
        feed_id: 'feed-1',
        url: `https://example.com/fresh-${index + 1}`,
        title: `Fresh Unread ${index + 1}`,
        saved: false,
        read: false,
        offline_rank_score: 400 - index,
      })),
    ];

    await cacheOfflineSnapshot('reader', {
      serverStateAt: 2_000,
      articles: freshUnread,
      savedArticles: [
        {
          id: 'saved-synced',
          feed_id: 'feed-1',
          url: 'https://example.com/saved-synced',
          title: 'Saved Synced',
          content: null,
          saved: true,
          read: false,
        },
        {
          id: 'saved-unsaving',
          feed_id: 'feed-1',
          url: 'https://example.com/saved-unsaving',
          title: 'Saved Unsaving',
          content: null,
          saved: true,
          read: false,
        },
      ],
    });

    const savedAfter = await getCachedSavedArticles('reader');
    expect(savedAfter.map((item) => item.id).sort()).toEqual([
      'saved-pending',
      'saved-synced',
    ]);
    expect(savedAfter.find((item) => item.id === 'saved-synced')).toMatchObject(
      {
        content: '<p>Full synced saved HTML</p>',
        feed_category: 'Systems',
        local_only: false,
      },
    );
    expect(
      savedAfter.find((item) => item.id === 'saved-pending'),
    ).toMatchObject({
      content: '<p>Full pending saved HTML</p>',
      thumbs_up: true,
      local_only: true,
    });

    const allAfter = await getCachedArticles('reader');
    const visibleNonSavedAfter = allAfter.filter(
      (item) =>
        !item.saved && !item.hidden && !item.thumbs_down && !item.rejected,
    );
    expect(visibleNonSavedAfter).toHaveLength(DEFAULT_OFFLINE_LIMITS.articles);

    const unsavingAfter = allAfter.find((item) => item.id === 'saved-unsaving');
    expect(unsavingAfter).toMatchObject({
      saved: false,
      local_only: false,
    });
    expect(allAfter.find((item) => item.id === 'unread-in-snap')).toMatchObject(
      {
        read: true,
        thumbs_up: true,
        local_only: false,
      },
    );
    expect(
      allAfter.find((item) => item.id === 'non-saved-pending-hide'),
    ).toMatchObject({
      hidden: true,
      saved: false,
      local_only: false,
    });
    expect(
      allAfter.find((item) => item.id === 'non-saved-pending-read'),
    ).toMatchObject({
      read: true,
      saved: false,
      local_only: false,
    });
  });

  it('reconciles paginated /saved pages with pending local state, local-only saves, and partial payloads without duplicating page-2 bookmarks', async () => {
    const outbox = memory.stores.get('outbox')!;

    // Seed 30 server saved articles in IndexedDB (bm-30 newest .. bm-01 oldest) plus a rollback local_only bookmark
    const fullSavedSnapshot = Array.from({ length: 30 }, (_, index) => {
      const num = 30 - index;
      const id = `bm-${String(num).padStart(2, '0')}`;
      return {
        id,
        feed_id: 'feed-sys',
        feed_category: 'Systems',
        url: `https://example.com/${id}`,
        title: `Bookmark ${num}`,
        author: 'Alice',
        content: `<p>Full cached body ${num}</p>`,
        saved: true,
        read: false,
        published_at: 1_000 + num,
        offline_rank_score: num,
      };
    });

    await cacheOfflineSnapshot('reader', {
      serverStateAt: 5_000,
      savedArticles: fullSavedSnapshot,
      articles: [
        {
          id: 'bm-offline-save',
          feed_id: 'feed-sys',
          feed_category: 'Systems',
          url: 'https://example.com/bm-offline-save',
          title: 'Saved Offline On Paginated Shelf',
          content: '<p>Offline saved full body</p>',
          saved: false,
          read: false,
          published_at: 2_000,
        },
      ],
    });

    // Simulate a retained post-backup local_only bookmark already in IndexedDB
    const localRollback: CachedArticle = {
      id: 'bm-local-rollback',
      feed_id: 'feed-sys',
      feed_category: 'Systems',
      url: 'https://example.com/bm-local-rollback',
      title: 'Retained Post-Backup Bookmark',
      content: '<p>Retained post-backup HTML</p>',
      saved: true,
      read: false,
      local_only: true,
      cacheVersion: 'v1',
      scope: 'reader',
      key: 'reader\u0000bm-local-rollback',
      cachedAt: 5_100,
      updatedAt: 5_100,
    };
    memory.stores.get('articles')!.set(localRollback.key, localRollback);

    // Queue offline save on bm-offline-save, unsave on bm-29 (page 1) and bm-04 (page 2), and read+thumbs_up on bm-28
    const mutations: OfflineMutation[] = [
      {
        id: 'p-save',
        idempotencyKey: 'ik-save',
        scope: 'reader',
        articleId: 'bm-offline-save',
        type: 'save',
        dedupeKey: 'bm-offline-save:save',
        sequence: 1,
        queuedAt: 5_200,
        attempts: 0,
        nextAttemptAt: 5_200,
        state: 'pending',
      },
      {
        id: 'p-unsave-1',
        idempotencyKey: 'ik-unsave-1',
        scope: 'reader',
        articleId: 'bm-29',
        type: 'unsave',
        dedupeKey: 'bm-29:save',
        sequence: 2,
        queuedAt: 5_201,
        attempts: 0,
        nextAttemptAt: 5_201,
        state: 'pending',
      },
      {
        id: 'p-read',
        idempotencyKey: 'ik-read',
        scope: 'reader',
        articleId: 'bm-28',
        type: 'read',
        dedupeKey: 'bm-28:read',
        sequence: 3,
        queuedAt: 5_202,
        attempts: 0,
        nextAttemptAt: 5_202,
        state: 'pending',
      },
      {
        id: 'p-like',
        idempotencyKey: 'ik-like',
        scope: 'reader',
        articleId: 'bm-28',
        type: 'thumbs_up',
        dedupeKey: 'bm-28:thumbs_up',
        sequence: 4,
        queuedAt: 5_203,
        attempts: 0,
        nextAttemptAt: 5_203,
        state: 'pending',
      },
      {
        id: 'p-unsave-2',
        idempotencyKey: 'ik-unsave-2',
        scope: 'reader',
        articleId: 'bm-04',
        type: 'unsave',
        dedupeKey: 'bm-04:save',
        sequence: 5,
        queuedAt: 5_204,
        attempts: 0,
        nextAttemptAt: 5_204,
        state: 'pending',
      },
    ];
    for (const item of mutations) {
      outbox.set(item.id, item);
      await applyMutationToCachedArticle('reader', item.articleId, item.type);
    }

    // Partial /saved SSR page-1 payload (25 items bm-30..bm-06, omitting content/author/offline_rank_score)
    const partialPage1 = fullSavedSnapshot.slice(0, 25).map((item) => ({
      id: item.id,
      feed_id: item.feed_id,
      title: item.title,
      url: item.url,
      summary: 'Short summary',
      saved: true,
      read: false,
      thumbs_up: false,
    }));

    // Caching partial paginated items must preserve cached full HTML, author, feed_category, and offline_rank_score
    await cacheArticles('reader', partialPage1);
    const cachedBm30 = (await getCachedSavedArticles('reader')).find(
      (item) => item.id === 'bm-30',
    );
    expect(cachedBm30).toMatchObject({
      content: '<p>Full cached body 30</p>',
      author: 'Alice',
      feed_category: 'Systems',
      offline_rank_score: 30,
    });

    // Reconcile paginated page 1 (isFullSavedSnapshot: false)
    const reconciledPage1 = await reconcileArticlesWithOfflineState(
      'reader',
      partialPage1,
      {
        savedOnly: true,
        includeRetainedSaved: true,
        isFullSavedSnapshot: false,
      },
    );
    const page1Ids = reconciledPage1.map((item) => item.id);
    // bm-29 (pending unsave) is removed
    expect(page1Ids).not.toContain('bm-29');
    // Both local_only rollback AND pending offline save are retained on page 1
    expect(page1Ids).toContain('bm-local-rollback');
    expect(page1Ids).toContain('bm-offline-save');
    // Page-2 server bookmarks (bm-05..bm-01) are NOT duplicated onto page 1
    for (const page2Id of ['bm-05', 'bm-04', 'bm-03', 'bm-02', 'bm-01']) {
      expect(page1Ids).not.toContain(page2Id);
    }
    // Pending read + thumbs_up + cached full HTML are preserved on bm-28
    expect(reconciledPage1.find((item) => item.id === 'bm-28')).toMatchObject({
      read: true,
      thumbs_up: true,
      content: '<p>Full cached body 28</p>',
      local_only: false,
    });

    // Reconcile paginated page 2 loadMore response (bm-05..bm-01)
    const partialPage2 = fullSavedSnapshot.slice(25).map((item) => ({
      id: item.id,
      feed_id: item.feed_id,
      title: item.title,
      url: item.url,
      saved: true,
      read: false,
    }));
    const reconciledPage2 = await reconcileArticlesWithOfflineState(
      'reader',
      partialPage2,
      { savedOnly: true },
    );
    expect(reconciledPage2.map((item) => item.id)).toEqual([
      'bm-05',
      'bm-03',
      'bm-02',
      'bm-01',
    ]);

    // Category update via reconcileCachedFeed updates feed_category and supports category + sort queries
    await reconcileCachedFeed('reader', 'feed-sys', {
      type: 'update',
      category: 'Databases',
    });
    const oldestInCategory = await getCachedArticles('reader', {
      savedOnly: true,
      category: 'Databases',
      sort: 'oldest',
      limit: 2,
    });
    expect(oldestInCategory.map((item) => item.id)).toEqual(['bm-01', 'bm-02']);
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
    try {
      // Queue a 250-item bulk restore spanning cached (lg-rec-0001..0100) and beyond-slice (lg-rec-0101..0250) items
      const bulkRestoreBatch = recoveryItems.slice(0, 250).map((item) => ({
        articleId: item.id,
        type: 'restore' as const,
      }));
      const queued = await enqueueOfflineMutations('reader', bulkRestoreBatch);
      expect(queued).toHaveLength(250);

      const outboxWrites = replaceSpy.mock.calls.filter(
        (call) => call[0] === 'outbox',
      );
      expect(outboxWrites).toHaveLength(1);
      expect(outboxWrites[0][1]).toHaveLength(250);

      replaceSpy.mockClear();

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

      // 3. Bulk clear across ['feed-b', 'feed-c'] drops unsaved items on feed-c while keeping protected saved items on feed-b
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

      // 4. Bulk delete across ['feed-a', 'feed-b', 'feed-c'] purges all target feed items in 1 pass, leaving feed-untouched intact
      dispatchedEvents.length = 0;
      replaceSpy.mockClear();
      await syncOfflineFeedAction('reader', ['feed-a', 'feed-b', 'feed-c'], {
        type: 'delete',
      });
      expect(replaceSpy).toHaveBeenCalledTimes(1);
      expect(dispatchedEvents).toEqual([OFFLINE_ARTICLES_CHANGED_EVENT]);
      expect(
        (await getCachedArticles('reader')).map((item) => item.id),
      ).toEqual(['u-unsaved']);
    } finally {
      replaceSpy.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('reconciles backup rollback against queued offline bookmarks and a stale client snapshot without resurrecting pre-backup unsaved items or accepting out-of-order HTTP snapshots', async () => {
    const outbox = memory.stores.get('outbox')!;
    const articlesStore = memory.stores.get('articles')!;

    // 1. Hydrate a post-backup client snapshot (snapshotAt = 5_000, serverStateAt = 4_800)
    await cacheOfflineSnapshot('reader', {
      snapshotAt: 5_000,
      serverStateAt: 4_800,
      savedArticles: [
        {
          id: 'bm-pre-kept',
          feed_id: 'feed-1',
          url: 'https://example.com/bm-pre-kept',
          title: 'Pre-Backup Bookmark Later Unsaved Offline',
          content: '<p>Pre-backup kept HTML</p>',
          saved: true,
          saved_at: 1_200,
          read: false,
        },
        {
          id: 'bm-post-online',
          feed_id: 'feed-1',
          url: 'https://example.com/bm-post-online',
          title: 'Post-Backup Online Bookmark In Stale Snapshot',
          content: '<p>Post-backup online HTML</p>',
          saved: true,
          saved_at: 4_500,
          read: false,
        },
        {
          id: 'bm-post-ingested',
          feed_id: 'feed-1',
          url: 'https://example.com/bm-post-ingested',
          title: 'Post-Backup Ingested Bookmark In Stale Snapshot',
          content: '<p>Post-backup ingested HTML</p>',
          saved: true,
          saved_at: 4_800,
          read: false,
        },
      ],
      articles: [
        {
          id: 'art-pre-queued',
          feed_id: 'feed-1',
          url: 'https://example.com/art-pre-queued',
          title: 'Pre-Backup Article Saved Offline',
          content: '<p>Pre-backup queued HTML</p>',
          saved: false,
          read: false,
        },
        {
          id: 'art-post-queued',
          feed_id: 'feed-1',
          url: 'https://example.com/art-post-queued',
          title: 'Post-Backup Article Saved Offline',
          content: '<p>Post-backup queued HTML</p>',
          saved: false,
          read: false,
        },
      ],
    });

    // Seed a lingering pre-backup stale cached entry (saved at t=500, unsaved on another device before the t=1_500 backup)
    articlesStore.set('reader\u0000bm-pre-unsaved', {
      ...cachedArticle('bm-pre-unsaved', 800),
      scope: 'reader',
      key: 'reader\u0000bm-pre-unsaved',
      feed_id: 'feed-1',
      content: '<p>Stale pre-backup unsaved HTML</p>',
      saved: true,
      saved_at: 500,
      syncedServerStateAt: 800,
      local_only: false,
    });

    // 2. Out-of-order stale HTTP snapshot (snapshotAt < 5_000 with non-regressing serverStateAt) and synthetic fallback are ignored
    await cacheOfflineSnapshot('reader', {
      snapshotAt: 4_000,
      serverStateAt: 4_800,
      savedArticles: [],
      articles: [],
    });
    await cacheSavedArticles('reader', [], {
      snapshotAt: 4_200,
      serverStateAt: 4_800,
    });
    await cacheOfflineSnapshot('reader', {
      offlineFallback: true,
      snapshotAt: 0,
      savedArticles: [],
      articles: [],
    });
    expect(
      (await getCachedSavedArticles('reader')).map((item) => item.id).sort(),
    ).toEqual([
      'bm-post-ingested',
      'bm-post-online',
      'bm-pre-kept',
      'bm-pre-unsaved',
    ]);

    // 3. Queue offline bookmark mutations while disconnected
    const queuedMutations: OfflineMutation[] = [
      {
        id: 'q-save-pre',
        idempotencyKey: 'idem-q-save-pre',
        scope: 'reader',
        articleId: 'art-pre-queued',
        type: 'save',
        dedupeKey: 'art-pre-queued:save',
        sequence: 1,
        queuedAt: 5_100,
        attempts: 0,
        nextAttemptAt: 5_100,
        state: 'pending',
      },
      {
        id: 'q-save-post',
        idempotencyKey: 'idem-q-save-post',
        scope: 'reader',
        articleId: 'art-post-queued',
        type: 'save',
        dedupeKey: 'art-post-queued:save',
        sequence: 2,
        queuedAt: 5_200,
        attempts: 0,
        nextAttemptAt: 5_200,
        state: 'pending',
      },
      {
        id: 'q-unsave-pre',
        idempotencyKey: 'idem-q-unsave-pre',
        scope: 'reader',
        articleId: 'bm-pre-kept',
        type: 'unsave',
        dedupeKey: 'bm-pre-kept:save',
        sequence: 3,
        queuedAt: 5_300,
        attempts: 0,
        nextAttemptAt: 5_300,
        state: 'pending',
      },
    ];
    for (const item of queuedMutations) {
      outbox.set(item.id, item);
      await applyMutationToCachedArticle('reader', item.articleId, item.type);
    }

    // 4. Server restores backup from t = 1_500 (even with lower snapshotAt = 3_000 < 5_000)
    await cacheOfflineSnapshot('reader', {
      snapshotAt: 3_000,
      serverStateAt: 1_500,
      savedArticles: [
        {
          id: 'bm-pre-kept',
          feed_id: 'feed-1',
          url: 'https://example.com/bm-pre-kept',
          title: 'Pre-Backup Bookmark Later Unsaved Offline',
          content: null,
          saved: true,
          saved_at: 1_200,
          read: false,
        },
      ],
      articles: [
        {
          id: 'bm-pre-unsaved',
          feed_id: 'feed-1',
          url: 'https://example.com/bm-pre-unsaved',
          title: 'bm-pre-unsaved',
          saved: false,
          read: false,
        },
        {
          id: 'bm-post-online',
          feed_id: 'feed-1',
          url: 'https://example.com/bm-post-online',
          title: 'Post-Backup Online Bookmark In Stale Snapshot',
          saved: false,
          read: false,
        },
        {
          id: 'art-pre-queued',
          feed_id: 'feed-1',
          url: 'https://example.com/art-pre-queued',
          title: 'Pre-Backup Article Saved Offline',
          saved: false,
          read: false,
        },
      ],
    });

    const savedAfterRollback = await getCachedSavedArticles('reader');
    expect(savedAfterRollback.map((item) => item.id).sort()).toEqual([
      'art-post-queued',
      'art-pre-queued',
      'bm-post-ingested',
      'bm-post-online',
    ]);
    for (const item of savedAfterRollback) {
      expect(item.content).toContain('HTML');
    }

    // Pre-backup unsaved stale snapshot item and offline-unsaved item are NOT resurrected
    const allAfterRollback = await getCachedArticles('reader');
    expect(
      allAfterRollback.find((item) => item.id === 'bm-pre-unsaved')?.saved,
    ).toBe(false);
    expect(
      allAfterRollback.find((item) => item.id === 'bm-pre-kept')?.saved,
    ).toBe(false);

    // Outbox now contains original queued mutations PLUS re-queued saves for post-backup snapshot bookmarks
    const outboxMutations = [...outbox.values()] as OfflineMutation[];
    const pendingSaveIds = outboxMutations
      .filter((item) => item.type === 'save' && item.state === 'pending')
      .map((item) => item.articleId)
      .sort();
    expect(pendingSaveIds).toEqual([
      'art-post-queued',
      'art-pre-queued',
      'bm-post-ingested',
      'bm-post-online',
    ]);

    // Reconciling the restored /saved SSR load surfaces all 4 protected bookmarks with local_only preserved
    const reconciledSaved =
      await reconcileArticlesWithOfflineState<OfflineArticle>(
        'reader',
        [
          {
            id: 'bm-pre-kept',
            feed_id: 'feed-1',
            url: 'https://example.com/bm-pre-kept',
            title: 'Pre-Backup Bookmark Later Unsaved Offline',
            saved: true,
            saved_at: 1_200,
          },
        ],
        {
          savedOnly: true,
          includeRetainedSaved: true,
          isFullSavedSnapshot: true,
          snapshotAt: 3_000,
        },
      );
    expect(reconciledSaved.map((item) => item.id).sort()).toEqual([
      'art-post-queued',
      'art-pre-queued',
      'bm-post-ingested',
      'bm-post-online',
    ]);
    expect(reconciledSaved.every((item) => item.local_only === true)).toBe(
      true,
    );
  });
});
