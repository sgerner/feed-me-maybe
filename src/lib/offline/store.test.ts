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
  cacheSavedArticles,
  getCachedArticles,
  getCachedDigests,
  getCachedSavedArticles,
  reconcileCachedFeed,
  refreshOfflineArticleBodies,
} from './store';
import type { CachedArticle, OfflineMutation } from './types';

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
        aiEnabled: true,
        aiGenerated: true,
        headline: 'Synthesized AI Briefing',
        briefing: { headline: 'Synthesized AI Briefing' },
      },
    });

    for (let attempt = 1; attempt <= 8; attempt += 1) {
      await cacheDigest('reader', {
        id: `briefing-7-${1_700_000_000 + attempt * 1_000}`,
        generatedAt: 1_700_000_000 + attempt * 1_000,
        payload: {
          windowDays: 7,
          aiEnabled: true,
          aiGenerated: false,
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
});
