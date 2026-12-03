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
  cacheOfflineSnapshot,
  cacheSavedArticles,
  clearOfflinePrivateData,
  getCachedArticles,
  getCachedDigests,
  getCachedSavedArticles,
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
});
