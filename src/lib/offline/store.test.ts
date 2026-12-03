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
  cacheArticles,
  cacheDigest,
  cacheLayoutFeedSummary,
  cacheOfflineSnapshot,
  cacheSavedArticles,
  clearOfflinePrivateData,
  getCachedArticles,
  getCachedDigests,
  getCachedLayoutFeedSummary,
  getCachedSavedArticles,
  getProtectedSavedState,
  reconcileCachedFeed,
  refreshOfflineArticleBodies,
} from './store';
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
          feed_category: 'Tech',
        },
        {
          id: 'saved-2',
          url: 'https://example.com/saved-2',
          title: 'Saved Two',
          published_at: 1_000,
          saved: true,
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
        },
        {
          id: 'saved-page-2',
          url: 'https://example.com/saved-2',
          title: 'Saved Page 2',
          saved: true,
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

    // Feed clear/delete also preserves protected saved bookmarks
    localBookmark.feed_id = 'feed-del';
    memory.stores.get('articles')!.set(localBookmark.key, localBookmark);
    await reconcileCachedFeed('reader', 'feed-del', { type: 'delete' });
    expect((await getCachedSavedArticles('reader')).map((a) => a.id)).toContain(
      'local-only-save',
    );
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

    // Start an in-flight /api/offline/articles refresh before logout, then clear private data before it settles
    let resolveResponse!: (value: Response) => void;
    const delayedFetch = vi.fn<typeof fetch>(
      () =>
        new Promise<Response>((resolve) => {
          resolveResponse = resolve;
        }),
    );

    const refreshPromise = refreshOfflineArticleBodies('reader', delayedFetch);
    await clearOfflinePrivateData();

    resolveResponse(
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
    expect(memory.meta.get('active-scope')).toBeUndefined();
  });
});
