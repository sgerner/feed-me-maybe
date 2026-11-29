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
  };
});

vi.mock('./db', () => memory);

import {
  applyMutationToCachedArticle,
  cacheArticles,
  cacheDigest,
  cacheOfflineSnapshot,
  cacheSavedArticles,
  clearOfflinePrivateData,
  getCachedArticles,
  getCachedDigests,
  getCachedSavedArticles,
  reconcileCachedFeed,
  refreshOfflineArticleBodies,
} from './store';
import { DEFAULT_OFFLINE_LIMITS } from './types';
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
});
