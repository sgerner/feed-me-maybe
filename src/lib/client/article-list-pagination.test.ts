import { describe, expect, it, vi } from 'vitest';
import {
  buildArticlesStreamUrl,
  fetchNextArticlesPage,
  restoreArticlesThroughPage,
} from './article-list-pagination.ts';

describe('article-list-pagination cursor helpers', () => {
  it('builds /api/articles URLs with cursor while stripping legacy offset and exclusion params', () => {
    const url = buildArticlesStreamUrl({
      origin: 'http://localhost:5173',
      cursor: 'cursor-token-1',
      limit: 25,
      feedId: 'feed-42',
      searchParams: {
        unread: '1',
        category: 'Tech',
        sort: 'ranked',
        page: '3',
        offset: '50',
        excludeIds: 'a-1,a-2',
        excludeId: 'a-1',
        cursor: 'stale-cursor',
        feedId: 'ignored-feed',
      },
    });

    expect(url.pathname).toBe('/api/articles');
    expect(url.searchParams.get('cursor')).toBe('cursor-token-1');
    expect(url.searchParams.get('limit')).toBe('25');
    expect(url.searchParams.get('feedId')).toBe('feed-42');
    expect(url.searchParams.get('unread')).toBe('1');
    expect(url.searchParams.get('category')).toBe('Tech');
    expect(url.searchParams.get('sort')).toBe('ranked');
    expect(url.searchParams.has('page')).toBe(false);
    expect(url.searchParams.has('offset')).toBe(false);
    expect(url.searchParams.has('excludeIds')).toBe(false);
    expect(url.searchParams.has('excludeId')).toBe(false);
  });

  it('advances pages via fetchNextArticlesPage, deduplicating overlap and halting on repeated or null cursors', async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({
          articles: [{ id: 'a-2' }, { id: 'a-3' }, { id: 'a-4' }],
          nextCursor: 'cursor-2',
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          articles: [{ id: 'a-5' }],
          nextCursor: 'cursor-2',
        }),
      );

    const first = await fetchNextArticlesPage({
      articles: [{ id: 'a-1' }, { id: 'a-2' }],
      page: 1,
      nextCursor: 'cursor-1',
      origin: 'http://localhost',
      limit: 25,
      searchParams: { unread: '1' },
      fetcher,
    });

    expect(first).toEqual({
      ok: true,
      articles: [{ id: 'a-1' }, { id: 'a-2' }, { id: 'a-3' }, { id: 'a-4' }],
      appendedArticles: [{ id: 'a-3' }, { id: 'a-4' }],
      page: 2,
      nextCursor: 'cursor-2',
      hasMore: true,
      advanced: true,
    });

    // Repeated cursor from backend halts further pagination cleanly
    const second = await fetchNextArticlesPage({
      articles: first.ok ? first.articles : [],
      page: first.ok ? first.page : 1,
      nextCursor: first.ok ? first.nextCursor : null,
      origin: 'http://localhost',
      fetcher,
    });

    expect(second).toEqual({
      ok: true,
      articles: [
        { id: 'a-1' },
        { id: 'a-2' },
        { id: 'a-3' },
        { id: 'a-4' },
        { id: 'a-5' },
      ],
      appendedArticles: [{ id: 'a-5' }],
      page: 3,
      nextCursor: null,
      hasMore: false,
      advanced: true,
    });
  });

  it('returns status on non-OK response and no-ops when nextCursor is null', async () => {
    const noop = await fetchNextArticlesPage({
      articles: [{ id: 'a-1' }],
      page: 1,
      nextCursor: null,
      origin: 'http://localhost',
    });
    expect(noop).toEqual({
      ok: true,
      articles: [{ id: 'a-1' }],
      appendedArticles: [],
      page: 1,
      nextCursor: null,
      hasMore: false,
      advanced: false,
    });

    const failingFetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('Bad cursor', { status: 400 }));
    const failed = await fetchNextArticlesPage({
      articles: [{ id: 'a-1' }],
      page: 1,
      nextCursor: 'bad-cursor',
      origin: 'http://localhost',
      fetcher: failingFetcher,
    });
    expect(failed).toEqual({ ok: false, status: 400 });
  });

  it('restores multi-page lists via restoreArticlesThroughPage and preserves partial progress on network error', async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({
          articles: [
            { id: 'a-3' },
            { id: 'a-4' },
            { id: 'a-5' },
            { id: 'a-6' },
          ],
          nextCursor: 'cursor-after-3',
        }),
      )
      .mockRejectedValueOnce(new Error('offline'));

    const restored = await restoreArticlesThroughPage({
      articles: [{ id: 'a-1' }, { id: 'a-2' }],
      page: 1,
      targetPage: 4,
      hasMore: true,
      nextCursor: 'cursor-after-1',
      origin: 'http://localhost',
      pageSize: 2,
      searchParams: { sort: 'newest' },
      fetcher,
    });

    expect(fetcher).toHaveBeenCalledTimes(2);
    const firstCallUrl = new URL(String(fetcher.mock.calls[0]?.[0]));
    expect(firstCallUrl.searchParams.get('limit')).toBe('6');
    expect(firstCallUrl.searchParams.get('cursor')).toBe('cursor-after-1');
    expect(restored).toEqual({
      articles: [
        { id: 'a-1' },
        { id: 'a-2' },
        { id: 'a-3' },
        { id: 'a-4' },
        { id: 'a-5' },
        { id: 'a-6' },
      ],
      page: 3,
      nextCursor: 'cursor-after-3',
      hasMore: true,
      error: true,
    });
  });
});
