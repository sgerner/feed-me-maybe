import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createTestDb,
  insertTestArticle,
  insertTestFeed,
  type TestDbHandle,
} from '#lib/server/db/test-db.ts';
import {
  buildArticlesStreamUrl,
  fetchNextArticlesPage,
  restoreArticlesThroughPage,
} from './article-list-pagination';
import { mergeLiveArticles } from './live-articles';
import { clearSessionExpired, isSessionExpired } from './session-auth';

describe('ArticleList cursor pagination and scroll restoration', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-article-list-cursor-');
  });

  beforeEach(() => {
    clearSessionExpired();
    testDb.reset();
  });

  afterAll(() => {
    testDb.cleanup();
  });

  function createApiFetcher(
    GET: (event: never) => Response | Promise<Response>,
  ): typeof fetch {
    return (async (input: RequestInfo | URL) => {
      const url =
        typeof input === 'string'
          ? new URL(input)
          : input instanceof URL
            ? input
            : new URL(input.url);
      return GET({
        locals: { sessionId: 'sess' },
        url,
      } as never);
    }) as typeof fetch;
  }

  it('prepends 10 live items on /?page=2 and loads Page 3 via nextCursor with zero Page 1 duplicates', async () => {
    const { load: homeLoad } = await import('../../routes/+page.server');
    const { GET } = await import('../../routes/api/articles/+server');
    const { queryGlobalArticlePage } = await import('#lib/server/ranking.ts');
    const db = testDb.db;
    const baseNow = Date.now() - 20_000;

    const feeds = Array.from({ length: 15 }, (_, idx) =>
      insertTestFeed(db, {
        id: `feed-${idx + 1}`,
        title: `Feed ${idx + 1}`,
        now: baseNow,
      }),
    );

    // Seed 80 snapshot articles across feeds
    for (let i = 1; i <= 80; i += 1) {
      const ts = baseNow - i * 1000;
      insertTestArticle(db, {
        id: `snap-${String(i).padStart(3, '0')}`,
        feedId: feeds[(i - 1) % feeds.length]!,
        title: `Snapshot Article ${i}`,
        heuristicScore: 95 - Math.floor((i - 1) / 5),
        publishedAt: ts,
        fetchedAt: ts,
        now: baseNow,
      });
    }

    const page2Data = (await homeLoad({
      locals: { sessionId: 'sess' },
      url: new URL('http://localhost/?page=2'),
    } as never)) as {
      articles: Array<{ id: string; fetched_at?: number | null }>;
      page: number;
      initialHasMore: boolean;
      nextCursor: string | null;
      snapshotAt: number;
    };

    const fullSnapshot = queryGlobalArticlePage<{ id: string }>(db, {
      snapshotAt: page2Data.snapshotAt,
      limit: 80,
      offset: 0,
    }).articles.map((a) => a.id);
    const page1Ids = new Set(fullSnapshot.slice(0, 25));
    const expectedPage2Ids = fullSnapshot.slice(25, 50);
    const expectedPage3Ids = fullSnapshot.slice(50, 75);

    expect(page2Data.page).toBe(2);
    expect(page2Data.initialHasMore).toBe(true);
    expect(page2Data.nextCursor).toBeTruthy();
    expect(page2Data.articles.map((a) => a.id)).toEqual(expectedPage2Ids);

    // Insert 10 live items AFTER snapshotAt and prepend them via mergeLiveArticles (matching ArticleList.fetchLiveArticles)
    const liveIds: string[] = [];
    for (let i = 1; i <= 10; i += 1) {
      const liveId = `live-${String(i).padStart(2, '0')}`;
      const liveTs = page2Data.snapshotAt + i * 1000;
      insertTestArticle(db, {
        id: liveId,
        feedId: feeds[i % feeds.length]!,
        title: `Live Update ${i}`,
        heuristicScore: 99,
        publishedAt: liveTs,
        fetchedAt: liveTs,
        now: liveTs,
      });
      liveIds.push(liveId);
    }

    const fetcher = createApiFetcher(GET);
    const liveParams = new URLSearchParams({
      snapshotAt: String(page2Data.snapshotAt),
    });
    for (const id of liveIds) liveParams.append('id', id);
    const liveRes = await fetcher(
      `http://localhost/api/articles?${liveParams.toString()}`,
    );
    const livePayload = (await liveRes.json()) as {
      articles: Array<{ id: string; fetched_at?: number | null }>;
    };

    const merged = mergeLiveArticles({
      existingArticles: page2Data.articles,
      incomingArticles: livePayload.articles,
      snapshotAt: page2Data.snapshotAt,
      focusedIndex: 0,
      preserveFocusedArticle: false,
    });
    expect(merged.addedAfterSnapshot).toHaveLength(10);
    expect(merged.articles.slice(0, 10).map((a) => a.id)).toEqual(
      livePayload.articles.map((a) => a.id),
    );

    // Load more (Page 3) via cursor
    const nextPage = await fetchNextArticlesPage({
      articles: merged.articles,
      page: page2Data.page,
      nextCursor: page2Data.nextCursor,
      origin: 'http://localhost',
      searchParams: { snapshotAt: String(page2Data.snapshotAt) },
      fetcher,
    });

    expect(nextPage.ok).toBe(true);
    if (!nextPage.ok) throw new Error('Expected ok response');
    expect(nextPage.page).toBe(3);
    expect(nextPage.hasMore).toBe(true);
    expect(nextPage.nextCursor).toBeTruthy();

    // Live articles stay at top, Page 2 stays in middle, Page 3 appended at end, ZERO Page 1 duplicates
    expect(nextPage.articles.slice(0, 10).map((a) => a.id)).toEqual(
      livePayload.articles.map((a) => a.id),
    );
    expect(nextPage.appendedArticles.map((a) => a.id)).toEqual(
      expectedPage3Ids,
    );
    for (const item of nextPage.articles) {
      expect(page1Ids.has(item.id)).toBe(false);
    }
  });

  it('restores multi-page scroll positions via nextCursor without duplicate cards, offsets, exclusions, or diversity resets', async () => {
    const { load: homeLoad } = await import('../../routes/+page.server');
    const { GET } = await import('../../routes/api/articles/+server');
    const { queryGlobalArticlePage } = await import('#lib/server/ranking.ts');
    const db = testDb.db;
    const now = Date.now();

    const prolificFeed = insertTestFeed(db, {
      id: 'restore-prolific',
      title: 'Prolific Restore Feed',
      now,
    });
    const peerFeeds = Array.from({ length: 25 }, (_, idx) =>
      insertTestFeed(db, {
        id: `restore-peer-${idx + 1}`,
        title: `Peer ${idx + 1}`,
        now,
      }),
    );

    // 10 prolific articles (scores 100..91) + 75 peer articles (3 per peer feed, scores 88, 84, 80)
    for (let i = 1; i <= 10; i += 1) {
      const ts = now - i * 1000;
      insertTestArticle(db, {
        id: `rp-${i}`,
        feedId: prolificFeed,
        title: `Prolific ${i}`,
        heuristicScore: 101 - i,
        publishedAt: ts,
        fetchedAt: ts,
        now,
      });
    }
    for (let round = 0; round < 3; round += 1) {
      for (let p = 0; p < peerFeeds.length; p += 1) {
        const idx = round * peerFeeds.length + p + 1;
        const ts = now - (20 + idx) * 1000;
        insertTestArticle(db, {
          id: `peer-item-${idx}`,
          feedId: peerFeeds[p]!,
          title: `Peer Item ${idx}`,
          heuristicScore: 88 - round * 4,
          publishedAt: ts,
          fetchedAt: ts,
          now,
        });
      }
    }

    const requestedUrls: URL[] = [];
    const baseFetcher = createApiFetcher(GET);
    const trackingFetcher: typeof fetch = (async (input, init) => {
      const url = new URL(String(input));
      requestedUrls.push(url);
      return baseFetcher(url, init);
    }) as typeof fetch;

    const initialLoad = (await homeLoad({
      locals: { sessionId: 'sess' },
      url: new URL('http://localhost/'),
    } as never)) as {
      articles: Array<{ id: string }>;
      page: number;
      initialHasMore: boolean;
      nextCursor: string | null;
      snapshotAt: number;
    };

    const fullExpected = queryGlobalArticlePage<{ id: string }>(db, {
      snapshotAt: initialLoad.snapshotAt,
      limit: 100,
      offset: 0,
    }).articles.map((a) => a.id);
    expect(fullExpected).toHaveLength(85);

    // Restore from Page 1 through Page 3 (75 items) via nextCursor
    const restored = await restoreArticlesThroughPage({
      articles: initialLoad.articles,
      page: initialLoad.page,
      targetPage: 3,
      hasMore: initialLoad.initialHasMore,
      nextCursor: initialLoad.nextCursor,
      origin: 'http://localhost',
      searchParams: { snapshotAt: String(initialLoad.snapshotAt) },
      fetcher: trackingFetcher,
    });

    expect(requestedUrls).toHaveLength(1);
    expect(requestedUrls[0]!.searchParams.get('cursor')).toBe(
      initialLoad.nextCursor,
    );
    expect(requestedUrls[0]!.searchParams.get('limit')).toBe('50');
    expect(requestedUrls[0]!.searchParams.get('offset')).toBeNull();
    expect(requestedUrls[0]!.searchParams.get('excludeIds')).toBeNull();

    expect(restored.error).toBe(false);
    expect(restored.page).toBe(3);
    expect(restored.hasMore).toBe(true);
    expect(restored.nextCursor).toBeTruthy();
    expect(restored.articles.map((a) => a.id)).toEqual(
      fullExpected.slice(0, 75),
    );
    expect(new Set(restored.articles.map((a) => a.id)).size).toBe(75);

    // Subsequent infinite scroll after restoration continues cleanly to Page 4 (remaining 10 items)
    const page4 = await fetchNextArticlesPage({
      articles: restored.articles,
      page: restored.page,
      nextCursor: restored.nextCursor,
      origin: 'http://localhost',
      searchParams: { snapshotAt: String(initialLoad.snapshotAt) },
      fetcher: trackingFetcher,
    });
    expect(page4.ok).toBe(true);
    if (!page4.ok) throw new Error('Expected ok response');
    expect(page4.articles.map((a) => a.id)).toEqual(fullExpected);
    expect(page4.hasMore).toBe(false);
    expect(page4.nextCursor).toBeNull();
  });

  it('wires ArticleList.svelte strictly to cursor helpers without legacy excludeIds or offset parameters', () => {
    const built = buildArticlesStreamUrl({
      origin: 'http://localhost',
      cursor: 'opaque-token',
      limit: 25,
      feedId: 'feed-1',
      searchParams: {
        snapshotAt: '1700000000000',
        unread: '1',
        offset: '50',
        excludeIds: 'a,b',
        page: '3',
      },
    });
    expect(built.searchParams.get('cursor')).toBe('opaque-token');
    expect(built.searchParams.get('offset')).toBeNull();
    expect(built.searchParams.get('excludeIds')).toBeNull();
    expect(built.searchParams.get('page')).toBeNull();

    const componentSource = readFileSync(
      resolve(process.cwd(), 'src/lib/components/ArticleList.svelte'),
      'utf8',
    );
    expect(componentSource).toContain('initialNextCursor');
    expect(componentSource).toContain('fetchNextArticlesPage');
    expect(componentSource).toContain('restoreArticlesThroughPage');
    expect(componentSource).not.toContain('excludeIds');
    expect(componentSource).not.toContain('removedFromPage');
  });

  it('preserves exact query parameter order and deduplicates items in allowPageFallback mode', async () => {
    const streamUrl = buildArticlesStreamUrl({
      origin: 'http://localhost',
      cursor: 'opaque-cursor-1',
      limit: 15,
      feedId: 'feed-7',
      searchParams: {
        snapshotAt: '1700000000000',
        unread: '1',
        page: '99',
        offset: '50',
        limit: '500',
        excludeIds: 'x,y',
        excludeId: 'z',
        feedId: 'ignored-feed',
        cursor: 'ignored-cursor',
        category: 'systems',
      },
    });
    expect(Array.from(streamUrl.searchParams.entries())).toEqual([
      ['limit', '15'],
      ['feedId', 'feed-7'],
      ['snapshotAt', '1700000000000'],
      ['unread', '1'],
      ['category', 'systems'],
      ['cursor', 'opaque-cursor-1'],
    ]);

    let uncalledCount = 0;
    const disabledFallback = await fetchNextArticlesPage({
      articles: [{ id: 'a1' }],
      page: 1,
      nextCursor: null,
      origin: 'http://localhost',
      fetcher: (async () => {
        uncalledCount += 1;
        return new Response(JSON.stringify({ articles: [{ id: 'a2' }] }));
      }) as typeof fetch,
    });
    expect(uncalledCount).toBe(0);
    expect(disabledFallback).toEqual({
      ok: true,
      articles: [{ id: 'a1' }],
      appendedArticles: [],
      page: 1,
      nextCursor: null,
      hasMore: false,
      advanced: false,
    });

    const requestedUrls: URL[] = [];
    const fallbackResult = await fetchNextArticlesPage({
      articles: [{ id: 'a1' }, { id: 'a2' }],
      page: 2,
      nextCursor: null,
      allowPageFallback: true,
      origin: 'http://localhost',
      limit: 3,
      feedId: 'feed-42',
      searchParams: {
        snapshotAt: '1700000000000',
        unread: '1',
        page: '99',
        offset: '25',
        limit: '100',
        excludeIds: 'a1,a2',
        excludeId: 'a1',
        feedId: 'wrong-feed',
        cursor: 'wrong-cursor',
        category: 'ai',
      },
      fetcher: (async (input) => {
        requestedUrls.push(new URL(String(input)));
        return new Response(
          JSON.stringify({
            articles: [{ id: 'a2' }, { id: 'a3' }, { id: 'a3' }],
            nextCursor: '  next-cur-3  ',
          }),
          { status: 200 },
        );
      }) as typeof fetch,
    });

    expect(requestedUrls).toHaveLength(1);
    expect(Array.from(requestedUrls[0]!.searchParams.entries())).toEqual([
      ['page', '3'],
      ['limit', '3'],
      ['feedId', 'feed-42'],
      ['snapshotAt', '1700000000000'],
      ['unread', '1'],
      ['category', 'ai'],
    ]);
    expect(fallbackResult).toEqual({
      ok: true,
      articles: [{ id: 'a1' }, { id: 'a2' }, { id: 'a3' }],
      appendedArticles: [{ id: 'a3' }],
      page: 3,
      nextCursor: 'next-cur-3',
      hasMore: true,
      advanced: true,
    });

    const emptyFallback = await fetchNextArticlesPage({
      articles: [{ id: 'a1' }],
      page: 2,
      nextCursor: null,
      allowPageFallback: true,
      origin: 'http://localhost',
      fetcher: (async () =>
        new Response(JSON.stringify({ articles: [], nextCursor: 'ignored' }), {
          status: 200,
        })) as typeof fetch,
    });
    expect(emptyFallback).toEqual({
      ok: true,
      articles: [{ id: 'a1' }],
      appendedArticles: [],
      page: 2,
      nextCursor: null,
      hasMore: false,
      advanced: false,
    });
  });

  it('stops on self-referential cursors in fetchNextArticlesPage and restoreArticlesThroughPage', async () => {
    let overlappingCalls = 0;
    const overlappingSelfRef = await fetchNextArticlesPage({
      articles: [{ id: 'a1' }],
      page: 1,
      nextCursor: 'cur-self',
      origin: 'http://localhost',
      fetcher: (async () => {
        overlappingCalls += 1;
        return new Response(
          JSON.stringify({
            articles: [{ id: 'a1' }],
            nextCursor: '  cur-self  ',
          }),
          { status: 200 },
        );
      }) as typeof fetch,
    });
    expect(overlappingCalls).toBe(1);
    expect(overlappingSelfRef).toEqual({
      ok: true,
      articles: [{ id: 'a1' }],
      appendedArticles: [],
      page: 1,
      nextCursor: null,
      hasMore: false,
      advanced: false,
    });

    let advancingCalls = 0;
    const newItemsSelfRef = await fetchNextArticlesPage({
      articles: [{ id: 'a1' }],
      page: 1,
      nextCursor: 'cur-self-2',
      origin: 'http://localhost',
      fetcher: (async () => {
        advancingCalls += 1;
        return new Response(
          JSON.stringify({
            articles: [{ id: 'a1' }, { id: 'a2' }],
            nextCursor: 'cur-self-2',
          }),
          { status: 200 },
        );
      }) as typeof fetch,
    });
    expect(advancingCalls).toBe(1);
    expect(newItemsSelfRef).toEqual({
      ok: true,
      articles: [{ id: 'a1' }, { id: 'a2' }],
      appendedArticles: [{ id: 'a2' }],
      page: 2,
      nextCursor: null,
      hasMore: false,
      advanced: true,
    });

    let restoreCalls = 0;
    const restoredSelfRef = await restoreArticlesThroughPage({
      articles: [{ id: 'a1' }],
      page: 1,
      targetPage: 4,
      hasMore: true,
      nextCursor: 'restore-self',
      origin: 'http://localhost',
      pageSize: 2,
      fetcher: (async () => {
        restoreCalls += 1;
        return new Response(
          JSON.stringify({
            articles: [{ id: 'a1' }, { id: 'a2' }, { id: 'a2' }],
            nextCursor: 'restore-self',
          }),
          { status: 200 },
        );
      }) as typeof fetch,
    });
    expect(restoreCalls).toBe(1);
    expect(restoredSelfRef).toEqual({
      articles: [{ id: 'a1' }, { id: 'a2' }],
      page: 3,
      nextCursor: null,
      hasMore: false,
      error: false,
    });
  });

  it('handles non-OK responses and exits immediately on AbortError across pagination and restoration', async () => {
    const fallbackNonOk = await fetchNextArticlesPage({
      articles: [{ id: 'a1' }],
      page: 1,
      nextCursor: null,
      allowPageFallback: true,
      origin: 'http://localhost',
      fetcher: (async () =>
        new Response('Bad Gateway', { status: 502 })) as typeof fetch,
    });
    expect(fallbackNonOk).toEqual({ ok: false, status: 502 });

    let cursorNonOkCalls = 0;
    const cursorNonOk = await fetchNextArticlesPage({
      articles: [{ id: 'a1' }],
      page: 1,
      nextCursor: 'cur-1',
      origin: 'http://localhost',
      fetcher: (async () => {
        cursorNonOkCalls += 1;
        return new Response('Service Unavailable', { status: 503 });
      }) as typeof fetch,
    });
    expect(cursorNonOkCalls).toBe(1);
    expect(cursorNonOk).toEqual({ ok: false, status: 503 });

    let restoreNonOkCalls = 0;
    const restoreNonOk = await restoreArticlesThroughPage({
      articles: [{ id: 'a1' }],
      page: 1,
      targetPage: 3,
      hasMore: true,
      nextCursor: 'cur-1',
      origin: 'http://localhost',
      pageSize: 1,
      fetcher: (async (input) => {
        restoreNonOkCalls += 1;
        const url = new URL(String(input));
        if (url.searchParams.get('cursor') === 'cur-1') {
          return new Response(
            JSON.stringify({ articles: [{ id: 'a2' }], nextCursor: 'cur-2' }),
            { status: 200 },
          );
        }
        return new Response('Upstream error', { status: 502 });
      }) as typeof fetch,
    });
    expect(restoreNonOkCalls).toBe(2);
    expect(restoreNonOk).toEqual({
      articles: [{ id: 'a1' }, { id: 'a2' }],
      page: 2,
      nextCursor: 'cur-2',
      hasMore: true,
      error: true,
      status: 502,
    });

    const controller = new AbortController();
    controller.abort();
    const abortErr = new DOMException(
      'The operation was aborted.',
      'AbortError',
    );
    let receivedSignal: AbortSignal | undefined;
    let cursorAbortCalls = 0;

    await expect(
      fetchNextArticlesPage({
        articles: [{ id: 'a1' }],
        page: 1,
        nextCursor: 'cur-abort',
        origin: 'http://localhost',
        signal: controller.signal,
        fetcher: (async (_input, init) => {
          cursorAbortCalls += 1;
          receivedSignal = init?.signal ?? undefined;
          throw abortErr;
        }) as typeof fetch,
      }),
    ).rejects.toBe(abortErr);
    expect(cursorAbortCalls).toBe(1);
    expect(receivedSignal).toBe(controller.signal);

    let fallbackAbortCalls = 0;
    await expect(
      fetchNextArticlesPage({
        articles: [{ id: 'a1' }],
        page: 1,
        nextCursor: null,
        allowPageFallback: true,
        origin: 'http://localhost',
        signal: controller.signal,
        fetcher: (async () => {
          fallbackAbortCalls += 1;
          throw abortErr;
        }) as typeof fetch,
      }),
    ).rejects.toBe(abortErr);
    expect(fallbackAbortCalls).toBe(1);

    let restoreAbortCalls = 0;
    const restoreAborted = await restoreArticlesThroughPage({
      articles: [{ id: 'a1' }],
      page: 1,
      targetPage: 3,
      hasMore: true,
      nextCursor: 'cur-1',
      origin: 'http://localhost',
      pageSize: 1,
      createSignal: () => controller.signal,
      fetcher: (async (input) => {
        restoreAbortCalls += 1;
        const url = new URL(String(input));
        if (url.searchParams.get('cursor') === 'cur-1') {
          return new Response(
            JSON.stringify({ articles: [{ id: 'a2' }], nextCursor: 'cur-2' }),
            { status: 200 },
          );
        }
        throw abortErr;
      }) as typeof fetch,
    });
    expect(restoreAbortCalls).toBe(2);
    expect(restoreAborted).toEqual({
      articles: [{ id: 'a1' }, { id: 'a2' }],
      page: 2,
      nextCursor: 'cur-2',
      hasMore: true,
      error: true,
    });
  });

  it('advances across rank-dropped overlapping cursor batches and deduplicates rank changes between pages', async () => {
    const { load: homeLoad } = await import('../../routes/+page.server');
    const { GET } = await import('../../routes/api/articles/+server');
    const db = testDb.db;
    const baseNow = Date.now() - 30_000;

    const feeds = Array.from({ length: 60 }, (_, idx) =>
      insertTestFeed(db, {
        id: `rank-shift-feed-${idx + 1}`,
        title: `Rank Shift Feed ${idx + 1}`,
        now: baseNow,
      }),
    );

    // Seed 55 articles with distinct feeds (no diversity penalty noise): scores 100..46
    for (let i = 1; i <= 55; i += 1) {
      const ts = baseNow - i * 1000;
      const score = 101 - i;
      insertTestArticle(db, {
        id: `rs-${String(i).padStart(2, '0')}`,
        feedId: feeds[i - 1]!,
        title: `Rank Shift ${i}`,
        heuristicScore: score,
        publishedAt: ts,
        fetchedAt: ts,
        now: baseNow,
      });
      db.prepare('UPDATE articles SET combined_score = ? WHERE id = ?').run(
        score,
        `rs-${String(i).padStart(2, '0')}`,
      );
    }

    const page1 = (await homeLoad({
      locals: { sessionId: 'sess' },
      url: new URL('http://localhost/'),
    } as never)) as {
      articles: Array<{ id: string }>;
      page: number;
      initialHasMore: boolean;
      nextCursor: string | null;
      snapshotAt: number;
    };

    expect(page1.articles).toHaveLength(25);
    expect(page1.articles[0]?.id).toBe('rs-01');
    expect(page1.articles[24]?.id).toBe('rs-25');

    // Between Page 1 and Page 2:
    // 1. All 25 Page 1 items drop in rank (`combined_score = 75.5`, just below `rs-25`'s cursor score 76 but above `rs-26`'s score 75),
    //    creating a full 25-row overlapping cursor batch!
    // 2. `rs-40` gets boosted above the Page 1 cursor (`combined_score = 99`).
    for (let i = 1; i <= 25; i += 1) {
      const id = `rs-${String(i).padStart(2, '0')}`;
      db.prepare(
        'UPDATE articles SET combined_score = 75.5, heuristic_score = 75.5 WHERE id = ?',
      ).run(id);
    }
    db.prepare(
      'UPDATE articles SET combined_score = 99, heuristic_score = 99 WHERE id = ?',
    ).run('rs-40');

    const requestedCursors: string[] = [];
    const baseFetcher = createApiFetcher(GET);
    const trackingFetcher: typeof fetch = (async (input, init) => {
      const url = new URL(String(input));
      const cur = url.searchParams.get('cursor');
      if (cur) requestedCursors.push(cur);
      return baseFetcher(url, init);
    }) as typeof fetch;

    const page2 = await fetchNextArticlesPage({
      articles: page1.articles,
      page: page1.page,
      nextCursor: page1.nextCursor,
      origin: 'http://localhost',
      searchParams: { snapshotAt: String(page1.snapshotAt) },
      limit: 20,
      fetcher: trackingFetcher,
    });

    expect(page2.ok).toBe(true);
    if (!page2.ok) throw new Error('Expected ok response');
    // Auto-advanced past the overlapping rank-dropped batch in a single Load More call!
    expect(requestedCursors).toHaveLength(2);
    expect(page2.appendedArticles.length).toBeGreaterThan(0);
    expect(page2.appendedArticles[0]?.id).toBe('rs-26');
    expect(new Set(page2.articles.map((a) => a.id)).size).toBe(
      page2.articles.length,
    );
    expect(page2.hasMore).toBe(true);
    expect(page2.nextCursor).toBeTruthy();
  });

  it('paginates /history and /saved via revision-bound cursors without skipping items after Page 1 triage', async () => {
    const { load: historyLoad } =
      await import('../../routes/history/+page.server');
    const { load: savedLoad } = await import('../../routes/saved/+page.server');
    const { GET } = await import('../../routes/api/articles/+server');
    const { applyArticleState } = await import('#lib/server/article-state.ts');
    const db = testDb.db;
    const baseNow = Date.now() - 40_000;

    const feedId = insertTestFeed(db, {
      id: 'hist-saved-feed',
      title: 'History Saved Feed',
      now: baseNow,
    });

    for (let i = 1; i <= 35; i += 1) {
      const id = `hs-${String(i).padStart(2, '0')}`;
      const ts = baseNow + i * 1_000;
      insertTestArticle(db, {
        id,
        feedId,
        title: `History Saved ${i}`,
        read: 1,
        saved: 1,
        hidden: 0,
        publishedAt: ts,
        fetchedAt: ts,
        now: ts,
      });
      db.prepare(
        'UPDATE articles SET read_at = ?, saved_at = ? WHERE id = ?',
      ).run(ts, ts, id);
    }

    const fetcher = createApiFetcher(GET);

    // 1. /history SSR Page 1 -> mark two Page 1 items unread + read a new item -> Page 2 via cursor has zero skips or leaks
    const historyP1 = (await historyLoad({
      locals: { sessionId: 'sess' },
      url: new URL('http://localhost/history'),
    } as never)) as {
      articles: Array<{ id: string }>;
      page: number;
      initialHasMore: boolean;
      nextCursor: string | null;
      snapshotAt: number;
      snapshotRevision: number;
    };
    expect(historyP1.articles).toHaveLength(25);
    expect(historyP1.articles[0]?.id).toBe('hs-35');
    expect(historyP1.articles[24]?.id).toBe('hs-11');
    expect(historyP1.nextCursor).toBeTruthy();

    applyArticleState({ articleIds: ['hs-35', 'hs-20'], action: 'unread' });
    insertTestArticle(db, {
      id: 'hs-post-read',
      feedId,
      title: 'Post Snapshot Read',
      read: 0,
      hidden: 0,
      publishedAt: baseNow,
      fetchedAt: baseNow,
      now: baseNow,
    });
    applyArticleState({
      articleIds: ['hs-post-read'],
      action: 'read',
      queuedAt: baseNow + 5_000,
      idempotencyKey: 'post-hist-read',
    });

    const historyP2 = await fetchNextArticlesPage({
      articles: historyP1.articles.filter(
        (a) => a.id !== 'hs-35' && a.id !== 'hs-20',
      ),
      page: historyP1.page,
      nextCursor: historyP1.nextCursor,
      origin: 'http://localhost',
      searchParams: {
        history: '1',
        snapshotAt: String(historyP1.snapshotAt),
        snapshotRevision: String(historyP1.snapshotRevision),
      },
      fetcher,
    });
    expect(historyP2.ok).toBe(true);
    if (!historyP2.ok) throw new Error('Expected ok historyP2');
    expect(historyP2.appendedArticles.map((a) => a.id)).toEqual([
      'hs-10',
      'hs-09',
      'hs-08',
      'hs-07',
      'hs-06',
      'hs-05',
      'hs-04',
      'hs-03',
      'hs-02',
      'hs-01',
    ]);
    expect(historyP2.hasMore).toBe(false);

    // 2. /saved SSR Page 1 -> unsave two Page 1 items + backdated save -> Page 2 via cursor has zero skips or leaks
    const savedP1 = (await savedLoad({
      locals: { sessionId: 'sess' },
      url: new URL('http://localhost/saved'),
    } as never)) as {
      articles: Array<{ id: string }>;
      page: number;
      initialHasMore: boolean;
      nextCursor: string | null;
      snapshotAt: number;
      snapshotRevision: number;
    };
    expect(savedP1.articles).toHaveLength(25);
    expect(savedP1.nextCursor).toBeTruthy();

    applyArticleState({ articleIds: ['hs-34', 'hs-15'], action: 'unsave' });
    applyArticleState({
      articleIds: ['hs-post-read'],
      action: 'save',
      queuedAt: baseNow + 5_000,
      idempotencyKey: 'post-saved-bookmark',
    });

    const savedP2 = await fetchNextArticlesPage({
      articles: savedP1.articles.filter(
        (a) => a.id !== 'hs-34' && a.id !== 'hs-15',
      ),
      page: savedP1.page,
      nextCursor: savedP1.nextCursor,
      origin: 'http://localhost',
      searchParams: {
        saved: '1',
        snapshotAt: String(savedP1.snapshotAt),
        snapshotRevision: String(savedP1.snapshotRevision),
      },
      fetcher,
    });
    expect(savedP2.ok).toBe(true);
    if (!savedP2.ok) throw new Error('Expected ok savedP2');
    expect(savedP2.appendedArticles.map((a) => a.id)).toEqual([
      'hs-10',
      'hs-09',
      'hs-08',
      'hs-07',
      'hs-06',
      'hs-05',
      'hs-04',
      'hs-03',
      'hs-02',
      'hs-01',
    ]);
    expect(savedP2.hasMore).toBe(false);
  });

  it('returns error: true from restoreArticlesThroughPage when a cursor page returns !response.ok (e.g. HTTP 503) or throws', async () => {
    const page1 = Array.from({ length: 25 }, (_, i) => ({
      id: `p1-${i + 1}`,
      title: `Page 1 Story ${i + 1}`,
    }));
    const page2 = Array.from({ length: 25 }, (_, i) => ({
      id: `p2-${i + 1}`,
      title: `Page 2 Story ${i + 1}`,
    }));

    // 1. Immediate HTTP 503 on page 2 returns error: true and preserves page 1 + nextCursor
    const res503 = await restoreArticlesThroughPage({
      articles: page1,
      page: 1,
      targetPage: 3,
      hasMore: true,
      nextCursor: 'cursor-after-p1',
      origin: 'http://localhost',
      searchParams: { snapshotAt: '1700000000000' },
      fetcher: (async () =>
        new Response(JSON.stringify({ error: 'Service Unavailable' }), {
          status: 503,
        })) as typeof fetch,
    });
    expect(res503).toEqual({
      articles: page1,
      page: 1,
      nextCursor: 'cursor-after-p1',
      hasMore: true,
      error: true,
      status: 503,
    });

    // 1b. HTTP 401 propagates status: 401 and marks session expired
    const res401 = await restoreArticlesThroughPage({
      articles: page1,
      page: 1,
      targetPage: 3,
      hasMore: true,
      nextCursor: 'cursor-after-p1',
      origin: 'http://localhost',
      searchParams: { snapshotAt: '1700000000000' },
      fetcher: (async () =>
        new Response(JSON.stringify({ error: 'Unauthorized' }), {
          status: 401,
        })) as typeof fetch,
    });
    expect(res401).toEqual({
      articles: page1,
      page: 1,
      nextCursor: 'cursor-after-p1',
      hasMore: true,
      error: true,
      status: 401,
    });
    expect(isSessionExpired()).toBe(true);
    clearSessionExpired();

    // 2. Partial progress (page 2 succeeds, page 3 returns 503 when pageSize=25 & server caps batch to 25) returns error: true with page 2 preserved
    let callCount = 0;
    const partialRes = await restoreArticlesThroughPage({
      articles: page1,
      page: 1,
      targetPage: 3,
      hasMore: true,
      nextCursor: 'cursor-after-p1',
      origin: 'http://localhost',
      searchParams: { snapshotAt: '1700000000000' },
      fetcher: (async () => {
        callCount += 1;
        if (callCount === 1) {
          return Response.json({
            articles: page2,
            nextCursor: 'cursor-after-p2',
          });
        }
        return new Response('Bad Gateway', { status: 502 });
      }) as typeof fetch,
    });
    expect(partialRes.error).toBe(true);
    expect(partialRes.status).toBe(502);
    expect(partialRes.page).toBe(2);
    expect(partialRes.nextCursor).toBe('cursor-after-p2');
    expect(partialRes.hasMore).toBe(true);
    expect(partialRes.articles).toHaveLength(50);

    // 3. Network throw also returns error: true without an HTTP status
    const networkRes = await restoreArticlesThroughPage({
      articles: page1,
      page: 1,
      targetPage: 3,
      hasMore: true,
      nextCursor: 'cursor-after-p1',
      origin: 'http://localhost',
      searchParams: { snapshotAt: '1700000000000' },
      fetcher: (async () => {
        throw new TypeError('Failed to fetch');
      }) as typeof fetch,
    });
    expect(networkRes.error).toBe(true);
    expect(networkRes.status).toBeUndefined();
    expect(networkRes.page).toBe(1);
    expect(networkRes.nextCursor).toBe('cursor-after-p1');
  });
});
