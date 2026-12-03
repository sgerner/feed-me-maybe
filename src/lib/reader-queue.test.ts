import { describe, expect, it } from 'vitest';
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
        hasMore: true,
        page: 1,
        limit: 25,
        removedCount: 0,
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

  it('prefetches and appends cross-page /api/articles queues past item 25 while deduplicating IDs', () => {
    const firstPageIds = Array.from(
      { length: 25 },
      (_, idx) => `id-${idx + 1}`,
    );
    const queue: ReaderQueue = {
      ids: firstPageIds,
      source: '/inbox',
      pagination: {
        kind: 'articles',
        hasMore: true,
        page: 1,
        limit: 25,
        removedCount: 0,
        initialPage: 1,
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
    expect(parsedUrl.searchParams.get('page')).toBe('2');
    expect(parsedUrl.searchParams.get('offset')).toBe('24');
    expect(parsedUrl.searchParams.get('unread')).toBe('1');
    expect(parsedUrl.searchParams.get('snapshotAt')).toBe('1700000000000');
    expect(parsedUrl.searchParams.get('excludeIds')?.split(',')).not.toContain(
      'id-3',
    );

    // Response includes duplicate `id-25`, dismissed `id-3`, and 24 new items (25 total rows -> hasMore stays true)
    const secondPageArticles = [
      { id: 'id-25' },
      ...Array.from({ length: 24 }, (_, idx) => ({ id: `id-${idx + 26}` })),
    ];
    const updated = applyQueuePageResponse(
      queue,
      { articles: secondPageArticles },
      ['id-3'],
    );
    expect(updated.ids).toHaveLength(49);
    expect(updated.ids[24]).toBe('id-25');
    expect(updated.ids[25]).toBe('id-26');
    expect(updated.ids[48]).toBe('id-49');
    expect(updated.pagination).toMatchObject({
      kind: 'articles',
      page: 2,
      hasMore: true,
    });

    // Final partial page marks hasMore = false
    const finalQueue = applyQueuePageResponse(updated, {
      articles: [{ id: 'id-50' }, { id: 'id-51' }],
    });
    expect(finalQueue.ids.slice(-2)).toEqual(['id-50', 'id-51']);
    expect(finalQueue.pagination).toMatchObject({
      kind: 'articles',
      page: 3,
      hasMore: false,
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
        hasMore: true,
        page: 1,
        limit: 25,
        removedCount: 0,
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
        },
      },
    };

    expect(shouldPrefetchReaderQueue(savedQueue, 'saved-21')).toBe(false);
    expect(shouldPrefetchReaderQueue(savedQueue, 'saved-22')).toBe(true);

    // Unsaving `saved-4` and `saved-10` marks them dismissed and reduces offset to 23
    const dismissedUnsaved = ['saved-4', 'saved-10'];
    const requestUrl = buildQueueNextPageRequest(savedQueue, dismissedUnsaved);
    expect(requestUrl).toBeTruthy();

    const parsed = new URL(requestUrl!, 'http://localhost');
    expect(parsed.pathname).toBe('/api/articles');
    expect(parsed.searchParams.get('saved')).toBe('1');
    expect(parsed.searchParams.get('snapshotAt')).toBe('1700000000500');
    expect(parsed.searchParams.get('page')).toBe('2');
    expect(parsed.searchParams.get('offset')).toBe('23');
    expect(parsed.searchParams.get('limit')).toBe('25');
    expect(parsed.searchParams.get('feedId')).toBeNull();
    expect(parsed.searchParams.get('excludeId')).toBeNull();

    const excluded = parsed.searchParams.get('excludeIds')?.split(',') ?? [];
    expect(excluded).toHaveLength(23);
    expect(excluded).not.toContain('saved-4');
    expect(excluded).not.toContain('saved-10');
    expect(excluded).not.toContain('tampered-id');

    const appended = applyQueuePageResponse(
      savedQueue,
      {
        articles: [
          { id: 'saved-25' },
          { id: 'saved-4' },
          { id: 'saved-26' },
          { id: 'saved-27' },
        ],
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
      page: 2,
      hasMore: false,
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
  });

  it('persists dismissedIds separately so reloading a hidden/dismissed article retains queue membership, pagination, and exclusions', () => {
    const ids = ['q-1', 'q-2', 'q-3', 'q-4', 'q-5'];
    const pagination = {
      kind: 'articles' as const,
      hasMore: true,
      page: 1,
      limit: 5,
      removedCount: 0,
      initialPage: 1,
      feedId: null,
      params: { unread: '1', snapshotAt: '1700000000000' },
    };

    // Simulate pressing `h` or `x` on `q-2` (and previously dismissing `q-1`), then reloading `/articles/q-2?from=%2Finbox`
    const serialized = serializeReaderQueue({
      ids,
      dismissedIds: ['q-1', 'q-2'],
      source: '/inbox',
      pagination,
    });
    expect(serialized).toBeTruthy();

    const restored = parseStoredReaderQueue(serialized, {
      articleId: 'q-2',
      rawFrom: '/inbox',
    });
    expect(restored).not.toBeNull();
    expect(restored!.ids).toEqual(ids);
    expect(restored!.dismissedIds).toEqual(['q-1', 'q-2']);
    expect(restored!.pagination).toEqual(pagination);

    // Remaining items after `q-2` are `q-3`, `q-4`, `q-5` (3 <= threshold 3), so prefetch triggers
    expect(shouldPrefetchReaderQueue(restored, 'q-2')).toBe(true);

    // Offset accounts for the 2 dismissed items (5 - 2 = 3) without double-counting when passed explicitly too
    const nextReqWithDefault = new URL(
      buildQueueNextPageRequest(restored!)!,
      'http://localhost',
    );
    const nextReqWithExplicit = new URL(
      buildQueueNextPageRequest(restored!, restored!.dismissedIds)!,
      'http://localhost',
    );
    expect(nextReqWithDefault.searchParams.get('offset')).toBe('3');
    expect(nextReqWithExplicit.searchParams.get('offset')).toBe('3');
    expect(
      nextReqWithExplicit.searchParams.get('excludeIds')?.split(','),
    ).toEqual(['q-3', 'q-4', 'q-5']);

    // Appending next page preserves `dismissedIds` and skips any dismissed items echoed in payload
    const appended = applyQueuePageResponse(restored!, {
      articles: [{ id: 'q-2' }, { id: 'q-5' }, { id: 'q-6' }],
    });
    expect(appended.ids).toEqual(['q-1', 'q-2', 'q-3', 'q-4', 'q-5', 'q-6']);
    expect(appended.dismissedIds).toEqual(['q-1', 'q-2']);
  });

  it('retains /saved queue membership, dismissedIds, and snapshotAt pagination after unsaving and reloading', () => {
    const savedIds = Array.from({ length: 25 }, (_, idx) => `bm-${idx + 1}`);
    const serialized = serializeReaderQueue({
      ids: savedIds,
      dismissedIds: ['bm-2', 'bm-10'],
      source: '/saved',
      pagination: {
        kind: 'articles',
        hasMore: true,
        page: 1,
        limit: 25,
        removedCount: 0,
        initialPage: 1,
        feedId: null,
        params: { saved: '1', snapshotAt: '1700000000900' },
      },
    });
    expect(serialized).toBeTruthy();

    const restored = parseStoredReaderQueue(serialized, {
      articleId: 'bm-2',
      rawFrom: '/saved',
    });
    expect(restored).not.toBeNull();
    expect(restored!.ids).toEqual(savedIds);
    expect(restored!.dismissedIds).toEqual(['bm-2', 'bm-10']);

    const nextReq = new URL(
      buildQueueNextPageRequest(restored!)!,
      'http://localhost',
    );
    expect(nextReq.pathname).toBe('/api/articles');
    expect(nextReq.searchParams.get('saved')).toBe('1');
    expect(nextReq.searchParams.get('snapshotAt')).toBe('1700000000900');
    expect(nextReq.searchParams.get('page')).toBe('2');
    expect(nextReq.searchParams.get('offset')).toBe('23');
    const excluded = nextReq.searchParams.get('excludeIds')?.split(',') ?? [];
    expect(excluded).toHaveLength(23);
    expect(excluded).not.toContain('bm-2');
    expect(excluded).not.toContain('bm-10');
  });

  it('uses snapshot nextCursor for ArticlesQueuePagination without offset/excludeIds and caps legacy overlap pages', () => {
    const cursorQueue: ReaderQueue = {
      ids: ['c-1', 'c-2', 'c-3'],
      dismissedIds: ['c-1'],
      source: '/inbox?category=Tech&sort=ranked',
      pagination: {
        kind: 'articles',
        hasMore: true,
        nextCursor: 'snap-cursor-1',
        limit: 25,
        feedId: null,
        params: { unread: '1', category: 'Tech', sort: 'ranked' },
      },
    };

    const reqUrl = new URL(
      buildQueueNextPageRequest(cursorQueue)!,
      'http://localhost',
    );
    expect(reqUrl.pathname).toBe('/api/articles');
    expect(reqUrl.searchParams.get('cursor')).toBe('snap-cursor-1');
    expect(reqUrl.searchParams.get('unread')).toBe('1');
    expect(reqUrl.searchParams.get('category')).toBe('Tech');
    expect(reqUrl.searchParams.get('sort')).toBe('ranked');
    expect(reqUrl.searchParams.has('page')).toBe(false);
    expect(reqUrl.searchParams.has('offset')).toBe(false);
    expect(reqUrl.searchParams.has('excludeIds')).toBe(false);

    const advanced = applyQueuePageResponse(cursorQueue, {
      articles: [{ id: 'c-1' }, { id: 'c-3' }, { id: 'c-4' }],
      nextCursor: 'snap-cursor-2',
    });
    expect(advanced.ids).toEqual(['c-1', 'c-2', 'c-3', 'c-4']);
    expect(advanced.pagination).toMatchObject({
      kind: 'articles',
      hasMore: true,
      nextCursor: 'snap-cursor-2',
    });

    const exhausted = applyQueuePageResponse(advanced, {
      articles: [{ id: 'c-5' }],
      nextCursor: null,
    });
    expect(exhausted.pagination).toMatchObject({
      kind: 'articles',
      hasMore: false,
      nextCursor: null,
    });
    expect(buildQueueNextPageRequest(exhausted)).toBeNull();

    // Legacy offset fallback halts after MAX_OVERLAPPING_QUEUE_PAGES consecutive empty/duplicate responses
    let legacyQueue: ReaderQueue = {
      ids: ['l-1', 'l-2'],
      source: '/inbox',
      pagination: {
        kind: 'articles',
        hasMore: true,
        page: 1,
        limit: 2,
        removedCount: 0,
        initialPage: 1,
        feedId: null,
        params: { unread: '1' },
      },
    };
    for (let step = 0; step < MAX_OVERLAPPING_QUEUE_PAGES; step += 1) {
      legacyQueue = applyQueuePageResponse(legacyQueue, {
        articles: [{ id: 'l-1' }, { id: 'l-2' }],
      });
    }
    expect(legacyQueue.pagination).toMatchObject({
      kind: 'articles',
      hasMore: false,
    });
  });

  it('computes canSkipServerNeighbors at interior vs boundary positions and preserves explicit mode in buildReaderArticleHref', () => {
    const queue: ReaderQueue = {
      ids: ['a-1', 'a-2', 'a-3', 'a-4'],
      dismissedIds: ['a-3'],
      source: '/inbox',
      pagination: {
        kind: 'articles',
        initialPage: 2,
        limit: 25,
        nextCursor: 'more-after-a4',
      },
    };

    // Active non-dismissed order is ['a-1', 'a-2', 'a-4'] with prior server pages (initialPage: 2) and more pages (nextCursor):
    // 'a-1' is at leading boundary -> cannot skip; 'a-2' has buffered prev ('a-1') and next ('a-4') -> can skip; 'a-4' is at trailing boundary -> cannot skip
    expect(canSkipServerNeighbors(queue, 'a-1')).toBe(false);
    expect(canSkipServerNeighbors(queue, 'a-2')).toBe(true);
    expect(canSkipServerNeighbors(queue, 'a-4')).toBe(false);
    expect(canSkipServerNeighbors(queue, 'a-3')).toBe(false);

    // Exhausted page-1 queue can skip even at boundaries because no server pages exist before or after
    expect(
      canSkipServerNeighbors({ ids: ['a-1', 'a-2'], source: '/inbox' }, 'a-1'),
    ).toBe(true);

    expect(
      buildReaderArticleHref('a-2', {
        mode: 'archive',
        from: '/inbox',
        queued: true,
      }),
    ).toBe('/articles/a-2?mode=archive&from=%2Finbox&queued=1');
    expect(
      buildReaderArticleHref('a-2', {
        mode: null,
        from: '/inbox',
        queued: false,
      }),
    ).toBe('/articles/a-2?from=%2Finbox');
  });

  it('tracks stream dismissal + Undo restoration and isolates stored queues across user scopes during offline/online transitions', () => {
    // Dismissal & Undo restoration across stream origins
    expect(getQueueDismissalChange('/saved', 'save')).toBe(false);
    expect(getQueueDismissalChange('/saved', 'unsave')).toBe(true);
    expect(getQueueDismissalChange('/inbox', 'unsave')).toBeNull();
    expect(getQueueDismissalChange('/inbox', 'hide')).toBe(true);
    expect(getQueueDismissalChange('/inbox', 'restore')).toBe(false);
    expect(getQueueDismissalChange('/', 'read')).toBeNull();
    expect(getQueueDismissalChange('/', 'hide')).toBe(true);
    expect(getQueueDismissalChange('/search?q=is%3Asaved', 'unsave')).toBe(
      true,
    );
    expect(getQueueDismissalChange('/search?q=is%3Asaved', 'save')).toBe(false);
    expect(getQueueDismissalChange('/recovery', 'restore')).toBe(true);
    expect(getQueueDismissalChange('/recovery', 'hide')).toBe(false);

    expect(
      isArticleDismissedFromStream('/inbox', {
        saved: true,
        hidden: true,
        thumbsDown: false,
      }),
    ).toBe(true);
    expect(
      isArticleDismissedFromStream('/saved', {
        saved: false,
        hidden: false,
        thumbsDown: false,
      }),
    ).toBe(true);

    // Undo restores a dismissed item into active queue navigation
    const dismissedQueue: ReaderQueue = {
      ids: ['u-1', 'u-2', 'u-3'],
      dismissedIds: ['u-2'],
      source: '/saved',
      scope: 'user-a',
    };
    const afterUndoDismissedIds = (dismissedQueue.dismissedIds ?? []).filter(
      (id) => id !== 'u-2',
    );
    const restoredAfterUndo = parseStoredReaderQueue(
      serializeReaderQueue({
        ...dismissedQueue,
        dismissedIds: afterUndoDismissedIds,
      }),
      { articleId: 'u-2', rawFrom: '/saved', scope: 'user-a' },
    );
    expect(restoredAfterUndo?.dismissedIds).toEqual([]);
    expect(canSkipServerNeighbors(restoredAfterUndo, 'u-2')).toBe(true);

    // Offline/online transition across user scopes: a queue stored while offline under user-a
    // must NOT be consumed or leak dismissed IDs when transitioning to user-b
    const scopedRaw = serializeReaderQueue({
      ids: ['off-1', 'off-2', 'off-3'],
      dismissedIds: ['off-1'],
      source: '/inbox',
      scope: 'user-a',
    });
    expect(
      parseStoredReaderQueue(scopedRaw, {
        articleId: 'off-2',
        rawFrom: '/inbox',
        scope: 'user-a',
      })?.ids,
    ).toEqual(['off-1', 'off-2', 'off-3']);
    expect(
      parseStoredReaderQueue(scopedRaw, {
        articleId: 'off-2',
        rawFrom: '/inbox',
        scope: 'user-b',
      }),
    ).toBeNull();

    expect(readDismissedQueueIds(scopedRaw, '/inbox', 'user-a')).toEqual([
      'off-1',
    ]);
    expect(readDismissedQueueIds(scopedRaw, '/inbox', 'user-b')).toEqual([]);

    // extendReaderQueue inserts adjacent neighbor in order while preserving scope
    const extended = extendReaderQueue(
      { ids: ['off-1', 'off-3'], source: '/inbox', scope: 'user-a' },
      'off-2',
      { previous: 'off-1', next: 'off-3' },
    );
    expect(extended).toEqual({
      ids: ['off-1', 'off-2', 'off-3'],
      source: '/inbox',
      scope: 'user-a',
    });
  });
});
