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
  cacheOfflineSnapshot,
  cacheSavedArticles,
  getCachedArticles,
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
});
