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
  applyMutationsToCachedArticles,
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

  it('retains up to 100 recovery items alongside 150 unread and 100 saved slots without eviction', async () => {
    const unread = Array.from({ length: 150 }, (_, i) => ({
      id: `unread-${i}`,
      url: `https://example.com/u/${i}`,
      title: `Unread ${i}`,
      read: false,
      saved: false,
      hidden: false,
      offline_rank_score: 200 - i,
    }));
    const saved = Array.from({ length: 100 }, (_, i) => ({
      id: `saved-${i}`,
      url: `https://example.com/s/${i}`,
      title: `Saved ${i}`,
      read: false,
      saved: true,
      hidden: i === 0 ? 1 : 0,
      rejected: i === 1 ? 1 : 0,
      hide_reason: i === 0 ? 'preference_model' : i === 1 ? 'rejected' : null,
      state_changed_at: i < 2 ? 10_000 - i : null,
    }));
    const recovery = Array.from({ length: 110 }, (_, i) => ({
      id: `rec-${i.toString().padStart(3, '0')}`,
      url: `https://example.com/r/${i}`,
      title: `Recovery ${i}`,
      read: i % 4 === 3,
      saved: false,
      hidden: i % 4 !== 2 ? 1 : 0,
      rejected: i % 4 === 2 ? 1 : 0,
      hide_reason: (
        ['preference_model', 'manual_hide', 'rejected', 'hide_on_open'] as const
      )[i % 4],
      state_changed_at: 50_000 - i * 10,
    }));

    await refreshOfflineArticleBodies('reader', async () =>
      Response.json({
        articles: unread,
        savedArticles: saved,
        recoveryArticles: recovery,
      }),
    );

    const allCached = await getCachedArticles('reader');
    expect(allCached).toHaveLength(350);
    expect(allCached.filter((a) => a.saved)).toHaveLength(100);
    expect(
      allCached.filter((a) => !a.saved && !a.hidden && !a.rejected),
    ).toHaveLength(150);

    const nonSavedRecovery = allCached.filter(
      (a) => !a.saved && (a.hidden || a.rejected),
    );
    expect(nonSavedRecovery).toHaveLength(100);
    expect(nonSavedRecovery.some((a) => a.id === 'rec-000')).toBe(true);
    expect(nonSavedRecovery.some((a) => a.id === 'rec-099')).toBe(true);
    expect(nonSavedRecovery.some((a) => a.id === 'rec-100')).toBe(false);
    expect(nonSavedRecovery.find((a) => a.id === 'rec-000')?.hide_reason).toBe(
      'preference_model',
    );
    expect(nonSavedRecovery.find((a) => a.id === 'rec-003')?.hide_reason).toBe(
      'hide_on_open',
    );
    expect(allCached.find((a) => a.id === 'saved-0')).toMatchObject({
      saved: true,
      hidden: true,
      hide_reason: 'preference_model',
    });
    expect(allCached.find((a) => a.id === 'saved-1')).toMatchObject({
      saved: true,
      rejected: true,
      hide_reason: 'rejected',
    });

    // Caching 150 fresh feed items via cacheArticles must not evict cached recovery items
    await cacheArticles(
      'reader',
      Array.from({ length: 150 }, (_, i) => ({
        id: `fresh-unread-${i}`,
        url: `https://example.com/fu/${i}`,
        title: `Fresh Unread ${i}`,
        read: false,
        saved: false,
        hidden: false,
        offline_rank_score: 500 - i,
      })),
    );

    const afterFeedCache = await getCachedArticles('reader');
    expect(
      afterFeedCache.filter((a) => !a.saved && (a.hidden || a.rejected)),
    ).toHaveLength(100);
  });

  it('applies batch mutations to cached articles in a single putRecords call', async () => {
    const recovery = Array.from({ length: 50 }, (_, i) => ({
      id: `batch-${i}`,
      url: `https://example.com/b/${i}`,
      title: `Batch ${i}`,
      hidden: true,
      rejected: i % 2 === 0,
      thumbs_down: i % 2 === 0,
      hide_reason: (i % 2 === 0 ? 'rejected' : 'preference_model') as
        'rejected' | 'preference_model',
    }));
    await cacheArticles('reader', recovery);

    const putSpy = vi.spyOn(memory, 'putRecords');
    await applyMutationsToCachedArticles(
      'reader',
      recovery.map((item) => ({ articleId: item.id, type: 'restore' })),
    );

    expect(putSpy).toHaveBeenCalledTimes(1);
    expect(putSpy.mock.calls[0][0]).toBe('articles');
    expect(putSpy.mock.calls[0][1]).toHaveLength(50);
    putSpy.mockRestore();

    const restored = await getCachedArticles('reader');
    expect(
      restored.every(
        (a) =>
          !a.hidden && !a.rejected && !a.thumbs_down && a.hide_reason === null,
      ),
    ).toBe(true);
  });

  it('handles paging and restores beyond the 100-item cached recovery slice without evicting unread feed items or inserting bodyless stubs', async () => {
    const unreadFeed = Array.from({ length: 150 }, (_, i) => ({
      id: `feed-${String(i).padStart(3, '0')}`,
      url: `https://example.com/feed/${i}`,
      title: `Feed Article ${i}`,
      summary: `Summary ${i}`,
      content: `<p>Full body ${i}</p>`,
      read: false,
      saved: false,
      hidden: false,
      published_at: 50_000 - i,
      offline_rank_score: 200 - i,
    }));
    const cachedRecovery = Array.from({ length: 100 }, (_, i) => ({
      id: `rec-${String(i).padStart(3, '0')}`,
      url: `https://example.com/rec/${i}`,
      title: `Recovery ${i}`,
      summary: `Recovery summary ${i}`,
      content: `<p>Recovery body ${i}</p>`,
      read: false,
      saved: false,
      hidden: true,
      hide_reason: 'preference_model' as const,
      state_changed_at: 20_000 - i,
    }));

    await cacheOfflineSnapshot('reader', {
      articles: unreadFeed,
      savedArticles: [],
      recoveryArticles: cachedRecovery,
    });

    // Appending page 3 (items 100..149, older state_changed_at) keeps top 100 recovery + all 150 unread
    const page3MetadataOnly = Array.from({ length: 50 }, (_, idx) => {
      const i = 100 + idx;
      return {
        id: `rec-${String(i).padStart(3, '0')}`,
        url: `https://example.com/rec/${i}`,
        title: `Recovery ${i}`,
        read: false,
        saved: false,
        hidden: true,
        hide_reason: 'manual_hide' as const,
        state_changed_at: 20_000 - i,
      };
    });
    await cacheArticles('reader', page3MetadataOnly);

    const afterPage3 = await getCachedArticles('reader');
    expect(afterPage3).toHaveLength(250);
    expect(afterPage3.some((a) => a.id === 'rec-100')).toBe(false);

    // Restoring 1 cached item (rec-000) + 25 uncached page-3 items (rec-100..rec-124)
    const putSpy = vi.spyOn(memory, 'putRecords');
    await applyMutationsToCachedArticles('reader', [
      { articleId: 'rec-000', type: 'restore' },
      ...page3MetadataOnly
        .slice(0, 25)
        .map((item) => ({ articleId: item.id, type: 'restore' as const })),
    ]);

    expect(putSpy).toHaveBeenCalledTimes(1);
    expect(putSpy.mock.calls[0][1]).toHaveLength(1);
    putSpy.mockRestore();

    const afterRestore = await getCachedArticles('reader');
    // Uncached page-3 items are not inserted as bodyless stubs, and all 150 feed items remain intact
    expect(afterRestore.some((a) => a.id === 'rec-100')).toBe(false);
    expect(afterRestore.filter((a) => a.id.startsWith('feed-'))).toHaveLength(
      150,
    );
    expect(afterRestore.find((a) => a.id === 'rec-000')).toMatchObject({
      hidden: false,
      rejected: false,
      hide_reason: null,
      content: '<p>Recovery body 0</p>',
    });

    // Undoing restore of rec-000 + page-3 items restores rec-000's hide_reason and trims older page-3 items beyond 100
    await cacheArticles('reader', [
      {
        id: 'rec-000',
        url: 'https://example.com/rec/0',
        title: 'Recovery 0',
        read: false,
        saved: false,
        hidden: true,
        hide_reason: 'preference_model',
        state_changed_at: 20_000,
      },
      ...page3MetadataOnly.slice(0, 25),
    ]);

    const afterUndo = await getCachedArticles('reader');
    expect(afterUndo.find((a) => a.id === 'rec-000')).toMatchObject({
      hidden: true,
      hide_reason: 'preference_model',
      content: '<p>Recovery body 0</p>',
    });
    expect(
      afterUndo.filter((a) => !a.saved && (a.hidden || a.rejected)),
    ).toHaveLength(100);
    expect(afterUndo.some((a) => a.id === 'rec-099')).toBe(true);
    expect(afterUndo.some((a) => a.id === 'rec-100')).toBe(false);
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
