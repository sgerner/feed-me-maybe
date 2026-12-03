import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createTestDb,
  insertTestArticle,
  insertTestFeed,
  type TestDbHandle,
} from '#lib/server/db/test-db.ts';
import {
  applyQueuePageResponse,
  buildQueueNextPageRequest,
  buildReaderArticleHref,
  canSkipServerNeighbors,
  extendReaderQueue,
  getQueueDismissalChange,
  isActiveArticleReaderPage,
  isArticleDismissedFromStream,
  isSavedStreamOrigin,
  MAX_OVERLAPPING_QUEUE_PAGES,
  parseStoredReaderQueue,
  readDismissedQueueIds,
  resolveReaderReturnPath,
  serializeReaderQueue,
  shouldPrefetchReaderQueue,
  validateStreamOrigin,
  type ReaderQueue,
} from './reader-queue';

describe('isActiveArticleReaderPage', () => {
  it('returns true only when /articles/[id] renders without an error', () => {
    expect(
      isActiveArticleReaderPage({
        route: { id: '/articles/[id]' },
        error: null,
      }),
    ).toBe(true);
    expect(
      isActiveArticleReaderPage({
        route: { id: '/articles/[id]' },
      }),
    ).toBe(true);
  });

  it('returns false on /articles/* error pages and non-reader routes', () => {
    expect(
      isActiveArticleReaderPage({
        route: { id: '/articles/[id]' },
        error: { message: 'Article not found' },
      }),
    ).toBe(false);
    expect(
      isActiveArticleReaderPage({
        route: { id: null },
        error: { message: 'Not Found' },
      }),
    ).toBe(false);
    expect(
      isActiveArticleReaderPage({
        route: { id: '/' },
        error: null,
      }),
    ).toBe(false);
    expect(
      isActiveArticleReaderPage({
        route: { id: '/feeds/[id]' },
        error: null,
      }),
    ).toBe(false);
    expect(isActiveArticleReaderPage(null)).toBe(false);
    expect(isActiveArticleReaderPage(undefined)).toBe(false);
  });
});

describe('reader stream origin validation and returnPath routing', () => {
  it('accepts valid in-app stream paths and preserves query strings', () => {
    expect(validateStreamOrigin('/')).toBe('/');
    expect(validateStreamOrigin('/inbox')).toBe('/inbox');
    expect(validateStreamOrigin('/?category=Tech&sort=newest')).toBe(
      '/?category=Tech&sort=newest',
    );
    expect(validateStreamOrigin('/feeds/feed-1?unread=1&sort=oldest')).toBe(
      '/feeds/feed-1?unread=1&sort=oldest',
    );
    expect(validateStreamOrigin('/saved')).toBe('/saved');
    expect(isSavedStreamOrigin('/saved')).toBe(true);
    expect(isSavedStreamOrigin('/saved?page=2')).toBe(true);
    expect(isSavedStreamOrigin('/inbox')).toBe(false);
    expect(isSavedStreamOrigin('/search?q=is%3Asaved')).toBe(false);
    expect(isSavedStreamOrigin('//evil.example/saved')).toBe(false);
    expect(validateStreamOrigin('/digest')).toBe('/digest');
    expect(validateStreamOrigin('/recovery?kind=hidden')).toBe(
      '/recovery?kind=hidden',
    );
    expect(validateStreamOrigin('/search?q=rust+is%3Aunread&sort=recent')).toBe(
      '/search?q=rust+is%3Aunread&sort=recent',
    );
  });

  it('rejects external, protocol-relative, backslash, /articles/, /login, and /api/ values', () => {
    expect(validateStreamOrigin('https://evil.example/steal')).toBeNull();
    expect(validateStreamOrigin('http://localhost:5173/inbox')).toBeNull();
    expect(validateStreamOrigin('//evil.example/path')).toBeNull();
    expect(validateStreamOrigin('/\\evil.example')).toBeNull();
    expect(validateStreamOrigin('\\evil.example')).toBeNull();
    expect(validateStreamOrigin('/inbox\\..\\evil')).toBeNull();
    expect(validateStreamOrigin('/articles')).toBeNull();
    expect(validateStreamOrigin('/articles/art-1')).toBeNull();
    expect(validateStreamOrigin('/articles/art-1?mode=app')).toBeNull();
    expect(validateStreamOrigin('/login')).toBeNull();
    expect(validateStreamOrigin('/login?returnTo=/inbox')).toBeNull();
    expect(validateStreamOrigin('/api/articles')).toBeNull();
    expect(validateStreamOrigin('javascript:alert(1)')).toBeNull();
    expect(validateStreamOrigin('/inbox\u0000')).toBeNull();
    expect(validateStreamOrigin('')).toBeNull();
    expect(validateStreamOrigin(null)).toBeNull();
  });

  it('resolves returnPath to active stream even without sessionStorage and blocks unsafe from values', () => {
    expect(
      resolveReaderReturnPath({
        rawFrom: '/digest',
        hasQueueMatch: false,
      }),
    ).toBe('/digest');

    expect(
      resolveReaderReturnPath({
        rawFrom: '/inbox?sort=newest',
        hasQueueMatch: false,
      }),
    ).toBe('/inbox?sort=newest');

    // Explicit invalid `from` never falls back to stale storage or open redirects
    for (const unsafe of [
      'https://evil.example',
      '//evil.example',
      '/\\evil.example',
      '/articles/other-story',
    ]) {
      expect(
        resolveReaderReturnPath({
          rawFrom: unsafe,
          queueSource: '/inbox',
          hasQueueMatch: true,
          referrer: 'http://localhost/saved',
          currentOrigin: 'http://localhost',
        }),
      ).toBe('/');
    }

    // Bare `/articles/[id]` uses same-origin referrer when valid, else `/`
    expect(
      resolveReaderReturnPath({
        rawFrom: null,
        hasQueueMatch: false,
        referrer: 'http://localhost/feeds/feed-1?unread=1',
        currentOrigin: 'http://localhost',
      }),
    ).toBe('/feeds/feed-1?unread=1');

    expect(
      resolveReaderReturnPath({
        rawFrom: null,
        hasQueueMatch: false,
        referrer: 'http://localhost/articles/prev-id',
        currentOrigin: 'http://localhost',
      }),
    ).toBe('/');
  });

  it('preserves mode and validated URL-encoded from in buildReaderArticleHref', () => {
    expect(
      buildReaderArticleHref('art-1', {
        mode: 'app',
        from: '/inbox?category=AI&sort=newest',
      }),
    ).toBe(
      '/articles/art-1?mode=app&from=%2Finbox%3Fcategory%3DAI%26sort%3Dnewest',
    );

    expect(
      buildReaderArticleHref('art-1', {
        mode: 'app',
        from: '//evil.example',
      }),
    ).toBe('/articles/art-1?mode=app');

    expect(
      buildReaderArticleHref('art-1', {
        from: '/recovery',
      }),
    ).toBe('/articles/art-1?from=%2Frecovery');
  });
});

describe('stale-queue rejection and cross-page reader queues', () => {
  it('accepts matching queues and rejects stale queues from other routes or bare URLs', () => {
    const raw = serializeReaderQueue({
      ids: ['a1', 'a2', 'a3'],
      source: '/inbox',
      pagination: {
        kind: 'articles',
        nextCursor: 'cursor-inbox-1',
        limit: 25,
        params: { unread: '1' },
      },
    });

    expect(
      parseStoredReaderQueue(raw, {
        articleId: 'a2',
        rawFrom: '/inbox',
      }),
    ).toMatchObject({
      ids: ['a1', 'a2', 'a3'],
      source: '/inbox',
    });

    // Stale queue when navigating from /saved or /digest
    expect(
      parseStoredReaderQueue(raw, {
        articleId: 'a2',
        rawFrom: '/saved',
      }),
    ).toBeNull();

    expect(
      parseStoredReaderQueue(raw, {
        articleId: 'a2',
        rawFrom: '/digest',
      }),
    ).toBeNull();

    // Stale queue rejected on bare /articles/a2 without matching referrer
    expect(
      parseStoredReaderQueue(raw, {
        articleId: 'a2',
        rawFrom: null,
      }),
    ).toBeNull();

    expect(
      parseStoredReaderQueue(raw, {
        articleId: 'a2',
        rawFrom: null,
        referrer: 'http://localhost/settings/status',
        currentOrigin: 'http://localhost',
      }),
    ).toBeNull();

    // Accepted on bare URL only if same-origin referrer matches stored source
    expect(
      parseStoredReaderQueue(raw, {
        articleId: 'a2',
        rawFrom: null,
        referrer: 'http://localhost/inbox',
        currentOrigin: 'http://localhost',
      }),
    ).not.toBeNull();
  });

  it('prefetches and appends cross-page /api/articles queues with nextCursor while deduplicating IDs', () => {
    const firstPageIds = Array.from(
      { length: 25 },
      (_, idx) => `id-${idx + 1}`,
    );
    const queue: ReaderQueue = {
      ids: firstPageIds,
      source: '/inbox',
      pagination: {
        kind: 'articles',
        nextCursor: 'articles-cursor-1',
        limit: 25,
        feedId: null,
        params: { unread: '1', snapshotAt: '1700000000000' },
      },
    };

    expect(shouldPrefetchReaderQueue(queue, 'id-20')).toBe(false);
    expect(shouldPrefetchReaderQueue(queue, 'id-22')).toBe(true);
    expect(shouldPrefetchReaderQueue(queue, 'id-25')).toBe(true);

    const requestUrl = buildQueueNextPageRequest(queue, ['id-3']);
    expect(requestUrl).toBeTruthy();
    const parsedUrl = new URL(requestUrl!, 'http://localhost');
    expect(parsedUrl.pathname).toBe('/api/articles');
    expect(parsedUrl.searchParams.get('cursor')).toBe('articles-cursor-1');
    expect(parsedUrl.searchParams.get('limit')).toBe('25');
    expect(parsedUrl.searchParams.get('unread')).toBe('1');
    expect(parsedUrl.searchParams.get('snapshotAt')).toBe('1700000000000');
    expect(parsedUrl.searchParams.get('page')).toBeNull();
    expect(parsedUrl.searchParams.get('offset')).toBeNull();
    expect(parsedUrl.searchParams.get('excludeIds')).toBeNull();

    // Response includes duplicate `id-25`, dismissed `id-3`, and 24 new items plus a fresh cursor
    const secondPageArticles = [
      { id: 'id-25' },
      { id: 'id-3' },
      ...Array.from({ length: 24 }, (_, idx) => ({ id: `id-${idx + 26}` })),
    ];
    const updated = applyQueuePageResponse(
      queue,
      { articles: secondPageArticles, nextCursor: 'articles-cursor-2' },
      ['id-3'],
    );
    expect(updated.ids).toHaveLength(49);
    expect(updated.ids[24]).toBe('id-25');
    expect(updated.ids[25]).toBe('id-26');
    expect(updated.ids[48]).toBe('id-49');
    expect(updated.pagination).toMatchObject({
      kind: 'articles',
      nextCursor: 'articles-cursor-2',
    });

    // Final partial page returns nextCursor = null
    const finalQueue = applyQueuePageResponse(updated, {
      articles: [{ id: 'id-50' }, { id: 'id-51' }],
      nextCursor: null,
    });
    expect(finalQueue.ids.slice(-2)).toEqual(['id-50', 'id-51']);
    expect(finalQueue.pagination).toMatchObject({
      kind: 'articles',
      nextCursor: null,
    });
    expect(shouldPrefetchReaderQueue(finalQueue, 'id-51')).toBe(false);
  });

  it('prefetches /saved queues with saved=1, adjusts for unsaved dismissals, and protects pagination params', () => {
    const savedPageIds = Array.from(
      { length: 25 },
      (_, idx) => `saved-${idx + 1}`,
    );
    const savedQueue: ReaderQueue = {
      ids: savedPageIds,
      source: '/saved',
      pagination: {
        kind: 'articles',
        nextCursor: 'saved-cursor-1',
        limit: 25,
        initialPage: 1,
        feedId: null,
        params: {
          saved: '0',
          snapshotAt: '1700000000500',
          page: '99',
          offset: '999',
          limit: '5',
          excludeIds: 'tampered-id',
          excludeId: 'tampered-id-2',
          feedId: 'tampered-feed',
          cursor: 'tampered-cursor',
        },
      },
    };

    expect(shouldPrefetchReaderQueue(savedQueue, 'saved-21')).toBe(false);
    expect(shouldPrefetchReaderQueue(savedQueue, 'saved-22')).toBe(true);

    // Unsaving `saved-23` and `saved-24` marks them dismissed so prefetch triggers earlier at `saved-20`
    const dismissedUnsaved = ['saved-4', 'saved-10', 'saved-23', 'saved-24'];
    expect(
      shouldPrefetchReaderQueue(savedQueue, 'saved-20', dismissedUnsaved),
    ).toBe(true);
    const requestUrl = buildQueueNextPageRequest(savedQueue, dismissedUnsaved);
    expect(requestUrl).toBeTruthy();

    const parsed = new URL(requestUrl!, 'http://localhost');
    expect(parsed.pathname).toBe('/api/articles');
    expect(parsed.searchParams.get('saved')).toBe('1');
    expect(parsed.searchParams.get('snapshotAt')).toBe('1700000000500');
    expect(parsed.searchParams.get('cursor')).toBe('saved-cursor-1');
    expect(parsed.searchParams.get('limit')).toBe('25');
    expect(parsed.searchParams.get('page')).toBeNull();
    expect(parsed.searchParams.get('offset')).toBeNull();
    expect(parsed.searchParams.get('feedId')).toBeNull();
    expect(parsed.searchParams.get('excludeIds')).toBeNull();
    expect(parsed.searchParams.get('excludeId')).toBeNull();

    const appended = applyQueuePageResponse(
      savedQueue,
      {
        articles: [
          { id: 'saved-25' },
          { id: 'saved-4' },
          { id: 'saved-26' },
          { id: 'saved-27' },
        ],
        nextCursor: null,
      },
      dismissedUnsaved,
    );
    expect(appended.ids.slice(-3)).toEqual([
      'saved-25',
      'saved-26',
      'saved-27',
    ]);
    expect(appended.pagination).toMatchObject({
      kind: 'articles',
      nextCursor: null,
    });
  });

  it('paginates cursor queues for /api/search and /api/article-state/recovery', () => {
    const searchQueue: ReaderQueue = {
      ids: ['s-1', 's-2'],
      source: '/search?q=is%3Aunread',
      pagination: {
        kind: 'search',
        nextCursor: 'cursor-1',
        query: 'is:unread',
        sort: 'relevance',
      },
    };

    expect(shouldPrefetchReaderQueue(searchQueue, 's-1')).toBe(true);
    const searchUrl = new URL(
      buildQueueNextPageRequest(searchQueue)!,
      'http://localhost',
    );
    expect(searchUrl.pathname).toBe('/api/search');
    expect(searchUrl.searchParams.get('q')).toBe('is:unread');
    expect(searchUrl.searchParams.get('cursor')).toBe('cursor-1');
    // Relevance is omitted so filter-only queries let the server choose recent
    expect(searchUrl.searchParams.get('sort')).toBeNull();

    const updatedSearch = applyQueuePageResponse(searchQueue, {
      articles: [{ id: 's-2' }, { id: 's-3' }, { id: 's-4' }],
      nextCursor: 'cursor-2',
    });
    expect(updatedSearch.ids).toEqual(['s-1', 's-2', 's-3', 's-4']);
    expect(updatedSearch.pagination).toMatchObject({
      kind: 'search',
      nextCursor: 'cursor-2',
    });

    const recoveryQueue: ReaderQueue = {
      ids: ['r-1', 'r-2'],
      source: '/recovery?kind=rejected',
      pagination: {
        kind: 'recovery',
        nextCursor: 'rec-cursor-1',
        limit: 50,
        kindFilter: 'rejected',
      },
    };
    const recoveryUrl = new URL(
      buildQueueNextPageRequest(recoveryQueue)!,
      'http://localhost',
    );
    expect(recoveryUrl.pathname).toBe('/api/article-state/recovery');
    expect(recoveryUrl.searchParams.get('cursor')).toBe('rec-cursor-1');
    expect(recoveryUrl.searchParams.get('kind')).toBe('rejected');
    expect(recoveryUrl.searchParams.get('limit')).toBe('50');
    expect(recoveryUrl.searchParams.get('includeCounts')).toBe('0');

    const exhaustedRecovery = applyQueuePageResponse(recoveryQueue, {
      articles: [{ id: 'r-3' }],
      nextCursor: null,
    });
    expect(exhaustedRecovery.ids).toEqual(['r-1', 'r-2', 'r-3']);
    expect(exhaustedRecovery.pagination).toMatchObject({
      kind: 'recovery',
      nextCursor: null,
    });
    expect(shouldPrefetchReaderQueue(exhaustedRecovery, 'r-3')).toBe(false);

    const filteredRecoveryQueue: ReaderQueue = {
      ids: ['r-filtered-1'],
      source: '/recovery?reason=hide_on_open&feedId=feed-1&q=paywall',
      pagination: {
        kind: 'recovery',
        nextCursor: 'filtered-cursor',
        limit: 50,
        feedId: 'feed-1',
        reason: 'hide_on_open',
        query: 'paywall',
      },
    };
    const filteredRecoveryUrl = new URL(
      buildQueueNextPageRequest(filteredRecoveryQueue)!,
      'http://localhost',
    );
    expect(filteredRecoveryUrl.searchParams.get('reason')).toBe('hide_on_open');
    expect(filteredRecoveryUrl.searchParams.get('feedId')).toBe('feed-1');
    expect(filteredRecoveryUrl.searchParams.get('q')).toBe('paywall');
    expect(filteredRecoveryUrl.searchParams.get('includeCounts')).toBe('0');
  });

  describe('250-item /inbox cursor pagination', () => {
    let testDb: TestDbHandle;
    let inboxLoad: typeof import('../routes/inbox/+page.server').load;
    let articleLoad: typeof import('../routes/articles/[id]/+page.server').load;
    let articlesGet: typeof import('../routes/api/articles/+server').GET;
    let queryGlobalArticlePage: typeof import('#lib/server/ranking.ts').queryGlobalArticlePage;

    beforeAll(async () => {
      testDb = createTestDb('feed-me-maybe-reader-queue-250-');
      ({ load: inboxLoad } = await import('../routes/inbox/+page.server'));
      ({ load: articleLoad } =
        await import('../routes/articles/[id]/+page.server'));
      ({ GET: articlesGet } = await import('../routes/api/articles/+server'));
      ({ queryGlobalArticlePage } = await import('#lib/server/ranking.ts'));
    });

    afterAll(() => {
      testDb.cleanup();
    });

    it('steps past 225 /inbox items after articles/[id]/+page.server.ts marks opened stories read and returns items 226..250 without skips', async () => {
      testDb.reset();
      const db = testDb.db;
      const now = Date.now();

      db.transaction(() => {
        db.prepare(
          'INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)',
        ).run('hide_on_open', 'false', now);

        const feedIds = Array.from({ length: 10 }, (_, idx) =>
          insertTestFeed(db, {
            id: `inbox-feed-${idx + 1}`,
            title: `Inbox Feed ${idx + 1}`,
            now,
          }),
        );

        for (let i = 1; i <= 250; i += 1) {
          const feedId = feedIds[(i - 1) % feedIds.length]!;
          const ts = now - i * 1000;
          insertTestArticle(db, {
            id: `inbox-story-${String(i).padStart(3, '0')}`,
            feedId,
            title: `Inbox Story ${i}`,
            heuristicScore: 100 - Math.floor((i - 1) / 10),
            publishedAt: ts,
            fetchedAt: ts,
            read: 0,
            now,
          });
        }
      })();

      const inboxData = (await inboxLoad({
        locals: { sessionId: 'sess' },
        url: new URL('http://localhost/inbox'),
      } as never)) as {
        articles: Array<{ id: string }>;
        nextCursor: string | null;
        snapshotAt: number;
      };

      const expectedFullOrder = [
        ...queryGlobalArticlePage<{ id: string }>(db, {
          unreadOnly: true,
          snapshotAt: inboxData.snapshotAt,
          limit: 200,
          offset: 0,
        }).articles.map((a) => a.id),
        ...queryGlobalArticlePage<{ id: string }>(db, {
          unreadOnly: true,
          snapshotAt: inboxData.snapshotAt,
          limit: 200,
          offset: 200,
        }).articles.map((a) => a.id),
      ];
      expect(expectedFullOrder).toHaveLength(250);

      let queue: ReaderQueue = {
        ids: inboxData.articles.map((a) => a.id),
        source: '/inbox',
        pagination: {
          kind: 'articles',
          nextCursor: inboxData.nextCursor,
          limit: 25,
          feedId: null,
          params: {
            unread: '1',
            snapshotAt: String(inboxData.snapshotAt),
          },
        },
      };

      const markOpenedRead = db.prepare(
        'UPDATE articles SET read = 1, read_at = COALESCE(read_at, ?), state_version = state_version + 1, updated_at = ? WHERE id = ? AND read = 0',
      );

      // Step continuously through items 1..250; opened stories are marked read on the
      // server while dismissedIds stays empty (matching articles/[id]/+page.svelte).
      // Exercise full articles/[id]/+page.server.ts load (neighbors + recordInteraction)
      // at every page start, every prefetch trigger, and across the >200-item boundary.
      const dismissedIds: string[] = [];
      for (let index = 0; index < 250; index += 1) {
        const currentId = queue.ids[index];
        expect(currentId).toBe(expectedFullOrder[index]);

        const shouldPrefetch = shouldPrefetchReaderQueue(
          queue,
          currentId!,
          dismissedIds,
        );
        if (
          index % 25 === 0 ||
          shouldPrefetch ||
          (index >= 220 && index < 226) ||
          index === 249
        ) {
          const loaded = (await articleLoad({
            params: { id: currentId! },
            locals: { sessionId: 'sess' },
            url: new URL(
              `http://localhost/articles/${encodeURIComponent(currentId!)}?mode=app&from=%2Finbox`,
            ),
          } as never)) as { article: { read: number } };
          expect(loaded.article.read).toBe(1);
        } else {
          const openTs = Date.now();
          markOpenedRead.run(openTs, openTs, currentId!);
        }

        if (shouldPrefetch) {
          const nextUrl = buildQueueNextPageRequest(queue, dismissedIds);
          expect(nextUrl).toBeTruthy();
          const parsedNext = new URL(nextUrl!, 'http://localhost');
          expect(parsedNext.searchParams.get('cursor')).toBeTruthy();
          expect(parsedNext.searchParams.get('excludeIds')).toBeNull();
          expect(parsedNext.searchParams.get('offset')).toBeNull();

          const res = await articlesGet({
            locals: { sessionId: 'sess' },
            url: parsedNext,
          } as never);
          expect(res.status).toBe(200);
          const payload = await res.json();
          queue = applyQueuePageResponse(queue, payload, dismissedIds);
        }
      }

      expect(queue.ids).toHaveLength(250);
      expect(queue.ids.slice(225, 250)).toEqual(
        expectedFullOrder.slice(225, 250),
      );
      expect(queue.pagination).toMatchObject({
        kind: 'articles',
        nextCursor: null,
      });
    });
  });

  it('isolates stored queues and dismissed IDs across user scopes and supports Undo slot restoration', () => {
    const rawUserA = serializeReaderQueue({
      ids: ['q-1', 'q-2', 'q-3'],
      dismissedIds: ['q-2'],
      source: '/saved',
      scope: 'user-a',
      pagination: {
        kind: 'articles',
        nextCursor: 'saved-cur-1',
        initialPage: 2,
        limit: 25,
      },
    });
    expect(rawUserA).toBeTruthy();

    // Matching scope preserves ids, dismissedIds, scope, and initialPage
    const parsedSameScope = parseStoredReaderQueue(rawUserA, {
      articleId: 'q-2',
      rawFrom: '/saved',
      scope: 'user-a',
    });
    expect(parsedSameScope).toMatchObject({
      ids: ['q-1', 'q-2', 'q-3'],
      dismissedIds: ['q-2'],
      source: '/saved',
      scope: 'user-a',
      pagination: {
        kind: 'articles',
        nextCursor: 'saved-cur-1',
        initialPage: 2,
      },
    });
    expect(readDismissedQueueIds(rawUserA, '/saved', 'user-a')).toEqual([
      'q-2',
    ]);

    // Switching user/offline scope rejects the previous user's queue and dismissed IDs
    expect(
      parseStoredReaderQueue(rawUserA, {
        articleId: 'q-1',
        rawFrom: '/saved',
        scope: 'user-b',
      }),
    ).toBeNull();
    expect(readDismissedQueueIds(rawUserA, '/saved', 'user-b')).toEqual([]);

    // Boundary rules for skipping server neighbors (`queued=1`)
    expect(canSkipServerNeighbors(parsedSameScope, 'q-1', ['q-2'])).toBe(false); // initialPage=2 has uncached prior page
    expect(canSkipServerNeighbors(parsedSameScope, 'q-2', ['q-2'])).toBe(false); // dismissed item cannot skip
    expect(canSkipServerNeighbors(parsedSameScope, 'q-3', ['q-2'])).toBe(false); // end of queue with nextCursor cannot skip

    const pageOneQueue: ReaderQueue = {
      ids: ['q-1', 'q-2', 'q-3'],
      source: '/inbox',
      scope: 'user-a',
      pagination: {
        kind: 'articles',
        nextCursor: 'inbox-cur-1',
        limit: 25,
      },
    };
    expect(canSkipServerNeighbors(pageOneQueue, 'q-1')).toBe(true); // Page 1 start has known null previous and queued q-2 next
    expect(canSkipServerNeighbors(pageOneQueue, 'q-2')).toBe(true); // Interior item has both neighbors in queue
    expect(canSkipServerNeighbors(pageOneQueue, 'q-3')).toBe(false); // Tail needs nextCursor prefetch
    expect(
      buildReaderArticleHref('q-2', {
        mode: null,
        from: '/inbox',
        queued: true,
      }),
    ).toBe('/articles/q-2?from=%2Finbox&queued=1');

    //Fallback neighbor extension splices into the exact relative neighbor slot
    const extendedBefore = extendReaderQueue(pageOneQueue, 'q-0', {
      neighbors: { next: 'q-1' },
    });
    expect(extendedBefore.ids).toEqual(['q-0', 'q-1', 'q-2', 'q-3']);

    // Dismissal and Undo transitions across streams keep ids intact while toggling dismissed state
    expect(getQueueDismissalChange('/saved', 'unsave')).toBe(true);
    expect(getQueueDismissalChange('/saved', 'save')).toBe(false); // Undo unsave restores slot!
    expect(getQueueDismissalChange('/saved', 'hide')).toBeNull();

    expect(getQueueDismissalChange('/recovery', 'restore')).toBe(true);
    expect(getQueueDismissalChange('/recovery', 'hide')).toBe(false); // Undo restore!
    expect(
      getQueueDismissalChange('/recovery?reason=hide_on_open', 'hide'),
    ).toBe(true);
    expect(getQueueDismissalChange('/feeds/f-1?showHidden=1', 'restore')).toBe(
      true,
    );
    expect(getQueueDismissalChange('/feeds/f-1?showHidden=1', 'hide')).toBe(
      true,
    );

    expect(getQueueDismissalChange('/search?q=is%3Asaved', 'unsave')).toBe(
      true,
    );
    expect(getQueueDismissalChange('/search?q=is%3Asaved', 'save')).toBe(false);
    expect(getQueueDismissalChange('/search?q=is%3Ahidden', 'restore')).toBe(
      true,
    );
    expect(getQueueDismissalChange('/search?q=is%3Ahidden', 'hide')).toBe(
      false,
    );
    expect(getQueueDismissalChange('/inbox', 'hide')).toBe(true);
    expect(getQueueDismissalChange('/inbox', 'restore')).toBe(false);

    expect(
      isArticleDismissedFromStream('/inbox', {
        saved: false,
        hidden: true,
        explicitlyHidden: false,
        disliked: false,
      }),
    ).toBe(false); // hide_on_open does NOT count as explicit dismissal on normal streams
    expect(
      isArticleDismissedFromStream('/inbox', {
        saved: false,
        hidden: true,
        explicitlyHidden: true,
        disliked: false,
      }),
    ).toBe(true);
  });

  it('caps consecutive zero-append overlapping cursor pages at MAX_OVERLAPPING_QUEUE_PAGES', () => {
    let queue: ReaderQueue = {
      ids: ['q-1', 'q-2'],
      source: '/inbox',
      pagination: {
        kind: 'articles',
        nextCursor: 'cur-0',
        limit: 25,
      },
    };

    for (let step = 1; step <= MAX_OVERLAPPING_QUEUE_PAGES; step += 1) {
      queue = applyQueuePageResponse(queue, {
        articles: [{ id: 'q-1' }, { id: 'q-2' }],
        nextCursor: `cur-${step}`,
      });
      expect(queue.pagination?.nextCursor).toBe(`cur-${step}`);
      expect(queue.pagination?.overlapPages).toBe(step);
    }

    // Exceeding MAX_OVERLAPPING_QUEUE_PAGES terminates pagination cleanly
    queue = applyQueuePageResponse(queue, {
      articles: [{ id: 'q-1' }],
      nextCursor: 'cur-overflow',
    });
    expect(queue.pagination?.nextCursor).toBeNull();
    expect(queue.pagination?.overlapPages).toBeUndefined();
  });
});
