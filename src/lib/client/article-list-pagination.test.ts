import { describe, expect, it, vi } from 'vitest';
import {
  buildArticlesStreamUrl,
  fetchNextArticlesPage,
  restoreArticlesThroughPage,
} from './article-list-pagination';

describe('article-list snapshot cursor pagination helpers', () => {
  it('builds /api/articles cursor URLs while stripping legacy offset and exclusion params', () => {
    const url = buildArticlesStreamUrl({
      origin: 'http://localhost:5173',
      cursor: 'cursor-token-1',
      limit: 25,
      feedId: 'feed-42',
      searchParams: {
        sort: 'ranked',
        unread: '1',
        category: 'tech',
        page: '3',
        offset: '50',
        excludeIds: 'a,b,c',
        excludeId: 'a',
        cursor: 'stale-cursor',
      },
    });

    expect(url.pathname).toBe('/api/articles');
    expect(url.searchParams.get('cursor')).toBe('cursor-token-1');
    expect(url.searchParams.get('limit')).toBe('25');
    expect(url.searchParams.get('feedId')).toBe('feed-42');
    expect(url.searchParams.get('sort')).toBe('ranked');
    expect(url.searchParams.get('unread')).toBe('1');
    expect(url.searchParams.get('category')).toBe('tech');
    expect(url.searchParams.has('page')).toBe(false);
    expect(url.searchParams.has('offset')).toBe(false);
    expect(url.searchParams.has('excludeIds')).toBe(false);
    expect(url.searchParams.has('excludeId')).toBe(false);
  });

  it('fetches next page via cursor and deduplicates live-prepended items without dropping snapshot items', async () => {
    const fetcher = vi.fn(async () =>
      Response.json({
        articles: [{ id: 'live-1' }, { id: 'a-3' }, { id: 'a-4' }],
        nextCursor: 'cursor-page-3',
      }),
    );

    const result = await fetchNextArticlesPage({
      articles: [{ id: 'live-1' }, { id: 'a-1' }, { id: 'a-2' }],
      page: 1,
      nextCursor: 'cursor-page-2',
      origin: 'http://localhost',
      searchParams: { unread: '1' },
      limit: 25,
      fetcher: fetcher as unknown as typeof fetch,
    });

    expect(fetcher).toHaveBeenCalledOnce();
    expect(result).toEqual({
      ok: true,
      articles: [
        { id: 'live-1' },
        { id: 'a-1' },
        { id: 'a-2' },
        { id: 'a-3' },
        { id: 'a-4' },
      ],
      appendedArticles: [{ id: 'a-3' }, { id: 'a-4' }],
      page: 2,
      nextCursor: 'cursor-page-3',
      hasMore: true,
      advanced: true,
    });
  });

  it('halts cleanly when cursor repeats, response is empty, or HTTP fails', async () => {
    const repeatCursorFetcher = vi.fn(async () =>
      Response.json({
        articles: [{ id: 'a-2' }],
        nextCursor: 'same-cursor',
      }),
    );
    const repeated = await fetchNextArticlesPage({
      articles: [{ id: 'a-1' }],
      page: 1,
      nextCursor: 'same-cursor',
      origin: 'http://localhost',
      fetcher: repeatCursorFetcher as unknown as typeof fetch,
    });
    expect(repeated).toMatchObject({
      ok: true,
      nextCursor: null,
      hasMore: false,
      advanced: true,
    });

    const failFetcher = vi.fn(
      async () => new Response('Bad Request', { status: 400 }),
    );
    const failed = await fetchNextArticlesPage({
      articles: [{ id: 'a-1' }],
      page: 1,
      nextCursor: 'bad-cursor',
      origin: 'http://localhost',
      fetcher: failFetcher as unknown as typeof fetch,
    });
    expect(failed).toEqual({ ok: false, status: 400 });
  });

  it('restores multi-page scroll depth sequentially through snapshot cursors', async () => {
    const requestedUrls: string[] = [];
    const fetcher = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      requestedUrls.push(`${url.pathname}${url.search}`);
      const cursor = url.searchParams.get('cursor');
      if (cursor === 'c-1') {
        return Response.json({
          articles: [
            { id: 'a-3' },
            { id: 'a-4' },
            { id: 'a-5' },
            { id: 'a-6' },
          ],
          nextCursor: 'c-3',
        });
      }
      return Response.json({ articles: [], nextCursor: null });
    });

    const restored = await restoreArticlesThroughPage({
      articles: [{ id: 'a-1' }, { id: 'a-2' }],
      page: 1,
      targetPage: 3,
      hasMore: true,
      nextCursor: 'c-1',
      origin: 'http://localhost',
      pageSize: 2,
      searchParams: { sort: 'newest' },
      fetcher: fetcher as unknown as typeof fetch,
    });

    expect(requestedUrls).toEqual([
      '/api/articles?limit=4&sort=newest&cursor=c-1',
    ]);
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
      nextCursor: 'c-3',
      hasMore: true,
      error: false,
    });
  });

  it('deduplicates Page 1 items whose rank drops between pages while advancing nextCursor to uncover later items', async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({
          // `a-1` and `a-2` dropped below Page 1's cursor score and fill Page 2's window
          articles: [{ id: 'a-1' }, { id: 'a-2' }],
          nextCursor: 'cursor-after-rank-drop',
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          articles: [{ id: 'a-3' }, { id: 'a-4' }],
          nextCursor: null,
        }),
      );

    const afterRankDropPage = await fetchNextArticlesPage({
      articles: [{ id: 'a-1' }, { id: 'a-2' }],
      page: 1,
      nextCursor: 'cursor-page-2',
      origin: 'http://localhost',
      searchParams: { sort: 'ranked', unread: '1' },
      limit: 2,
      fetcher: fetcher as unknown as typeof fetch,
    });

    expect(afterRankDropPage).toEqual({
      ok: true,
      articles: [{ id: 'a-1' }, { id: 'a-2' }],
      appendedArticles: [],
      page: 2,
      nextCursor: 'cursor-after-rank-drop',
      hasMore: true,
      advanced: false,
    });

    const thirdPage = await fetchNextArticlesPage({
      articles: afterRankDropPage.ok ? afterRankDropPage.articles : [],
      page: afterRankDropPage.ok ? afterRankDropPage.page : 1,
      nextCursor: afterRankDropPage.ok ? afterRankDropPage.nextCursor : null,
      origin: 'http://localhost',
      searchParams: { sort: 'ranked', unread: '1' },
      limit: 2,
      fetcher: fetcher as unknown as typeof fetch,
    });

    expect(thirdPage).toEqual({
      ok: true,
      articles: [{ id: 'a-1' }, { id: 'a-2' }, { id: 'a-3' }, { id: 'a-4' }],
      appendedArticles: [{ id: 'a-3' }, { id: 'a-4' }],
      page: 3,
      nextCursor: null,
      hasMore: false,
      advanced: true,
    });
  });
});
