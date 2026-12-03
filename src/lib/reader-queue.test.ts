import { describe, expect, it } from 'vitest';
import {
  applyQueuePageResponse,
  buildQueueNextPageRequest,
  buildReaderArticleHref,
  getQueueDismissalChange,
  isActiveArticleReaderPage,
  isSavedStreamOrigin,
  MAX_OVERLAPPING_QUEUE_PAGES,
  parseStoredReaderQueue,
  queueCanLoadMore,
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

  it('persists dismissedIds across reloads and accepts queues when context.articleId was dismissed', () => {
    // Case 1: Reader keeps `ids` intact while recording `dismissedIds`
    const anchoredRaw = serializeReaderQueue({
      ids: ['s-1', 's-2', 's-3'],
      dismissedIds: ['s-2'],
      source: '/saved',
      pagination: {
        kind: 'articles',
        hasMore: false,
        page: 1,
        limit: 25,
        removedCount: 0,
        params: { saved: '1' },
      },
    });
    const parsedAnchored = parseStoredReaderQueue(anchoredRaw, {
      articleId: 's-2',
      rawFrom: '/saved',
    });
    expect(parsedAnchored).toMatchObject({
      ids: ['s-1', 's-2', 's-3'],
      dismissedIds: ['s-2'],
      source: '/saved',
    });

    // Case 2: Queue where `articleId` only appears in `dismissedIds` is still accepted for same source
    const strippedRaw = serializeReaderQueue({
      ids: ['s-1', 's-3'],
      dismissedIds: ['s-2'],
      source: '/saved',
      pagination: null,
    });
    const parsedStripped = parseStoredReaderQueue(strippedRaw, {
      articleId: 's-2',
      rawFrom: '/saved',
    });
    expect(parsedStripped).toMatchObject({
      ids: ['s-1', 's-3'],
      dismissedIds: ['s-2'],
      source: '/saved',
    });

    // Mismatched origin or unknown article is still rejected
    expect(
      parseStoredReaderQueue(strippedRaw, {
        articleId: 's-2',
        rawFrom: '/inbox',
      }),
    ).toBeNull();
    expect(
      parseStoredReaderQueue(strippedRaw, {
        articleId: 's-999',
        rawFrom: '/saved',
      }),
    ).toBeNull();

    // readDismissedQueueIds only returns dismissed IDs when source matches
    expect(readDismissedQueueIds(anchoredRaw, '/saved')).toEqual(['s-2']);
    expect(readDismissedQueueIds(anchoredRaw, '/recovery')).toEqual([]);
  });

  it('computes stream-aware dismissal and restoration transitions for saved, recovery, search, and feeds', () => {
    // /saved: unsave dismisses, save restores, hide is neutral on saved shelf
    expect(getQueueDismissalChange('/saved', 'unsave')).toBe(true);
    expect(getQueueDismissalChange('/saved', 'save')).toBe(false);
    expect(getQueueDismissalChange('/saved', 'hide')).toBeNull();

    // /recovery: restore / unhide / boost dismisses; hide / thumbs_down restores on actionable/all
    expect(getQueueDismissalChange('/recovery', 'restore')).toBe(true);
    expect(getQueueDismissalChange('/recovery', 'unhide')).toBe(true);
    expect(getQueueDismissalChange('/recovery', 'boost')).toBe(true);
    expect(getQueueDismissalChange('/recovery', 'hide')).toBe(false);
    expect(
      getQueueDismissalChange('/recovery?reason=preference_model', 'hide'),
    ).toBe(true);

    // /search state filters
    expect(getQueueDismissalChange('/search?q=is%3Asaved', 'unsave')).toBe(
      true,
    );
    expect(getQueueDismissalChange('/search?q=is%3Asaved', 'save')).toBe(false);
    expect(getQueueDismissalChange('/search?q=is%3Ahidden', 'restore')).toBe(
      true,
    );
    expect(getQueueDismissalChange('/search?q=is%3Arejected', 'boost')).toBe(
      true,
    );
    expect(getQueueDismissalChange('/search?q=rust', 'hide')).toBe(true);
    expect(getQueueDismissalChange('/search?q=rust', 'thumbs_down')).toBe(true);

    // Standard streams (/inbox, /, /digest)
    expect(getQueueDismissalChange('/inbox', 'hide')).toBe(true);
    expect(getQueueDismissalChange('/inbox', 'thumbs_down')).toBe(true);
    expect(getQueueDismissalChange('/inbox', 'unhide')).toBe(false);
    expect(getQueueDismissalChange('/digest?days=14', 'save')).toBeNull();
  });

  it('continues across overlapping full /api/articles pages before exhausting the queue', () => {
    const firstPageIds = Array.from(
      { length: 25 },
      (_, idx) => `ov-${idx + 1}`,
    );
    let queue: ReaderQueue = {
      ids: firstPageIds,
      source: '/?sort=newest',
      pagination: {
        kind: 'articles',
        hasMore: true,
        page: 1,
        limit: 25,
        removedCount: 0,
        initialPage: 1,
      },
    };

    // Full overlapping page (25 rows all already in queue/dismissed -> 0 appended, >= limit)
    const overlappingPayload = {
      articles: firstPageIds.map((id) => ({ id })),
    };

    queue = applyQueuePageResponse(queue, overlappingPayload);
    expect(queueCanLoadMore(queue)).toBe(true);
    expect(queue.pagination).toMatchObject({
      kind: 'articles',
      page: 2,
      hasMore: true,
      overlapPages: 1,
    });

    // Next request advances offset past the overlapping page (25 + 1*25 = 50)
    const retryUrl = new URL(
      buildQueueNextPageRequest(queue)!,
      'http://localhost',
    );
    expect(retryUrl.searchParams.get('page')).toBe('3');
    expect(retryUrl.searchParams.get('offset')).toBe('50');

    // Once unseen items arrive, overlapPages resets to 0 and items append
    const unseenQueue = applyQueuePageResponse(queue, {
      articles: Array.from({ length: 25 }, (_, idx) => ({
        id: `ov-${idx + 26}`,
      })),
    });
    expect(unseenQueue.ids).toHaveLength(50);
    expect(unseenQueue.ids[25]).toBe('ov-26');
    expect(unseenQueue.pagination).toMatchObject({
      kind: 'articles',
      page: 3,
      hasMore: true,
    });
    expect(
      (unseenQueue.pagination as { overlapPages?: number }).overlapPages,
    ).toBeUndefined();

    // Exceeding MAX_OVERLAPPING_QUEUE_PAGES consecutive overlapping pages stops cleanly
    let loopingQueue = unseenQueue;
    const allFiftyOverlap = {
      articles: unseenQueue.ids.slice(0, 25).map((id) => ({ id })),
    };
    for (let step = 0; step < MAX_OVERLAPPING_QUEUE_PAGES; step += 1) {
      loopingQueue = applyQueuePageResponse(loopingQueue, allFiftyOverlap);
      expect(queueCanLoadMore(loopingQueue)).toBe(true);
    }
    loopingQueue = applyQueuePageResponse(loopingQueue, allFiftyOverlap);
    expect(queueCanLoadMore(loopingQueue)).toBe(false);
  });

  it('combines /saved?page=2 saved=1 pagination, unsave dismissal persistence, and overlapping page progression', () => {
    const pageTwoSavedIds = Array.from(
      { length: 25 },
      (_, idx) => `bm-${idx + 26}`,
    );
    expect(isSavedStreamOrigin('/saved?page=2')).toBe(true);
    expect(getQueueDismissalChange('/saved?page=2', 'unsave')).toBe(true);
    expect(getQueueDismissalChange('/saved?page=2', 'save')).toBe(false);
    expect(getQueueDismissalChange('/saved?page=2', 'hide')).toBeNull();

    // Unsaving `bm-30` on `/saved?page=2` persists `dismissedIds` across reload
    const serialized = serializeReaderQueue({
      ids: pageTwoSavedIds,
      dismissedIds: ['bm-30'],
      source: '/saved?page=2',
      pagination: {
        kind: 'articles',
        hasMore: true,
        page: 2,
        limit: 25,
        removedCount: 0,
        initialPage: 2,
        params: { saved: '0', snapshotAt: '1700000000900' },
      },
    });
    const hydrated = parseStoredReaderQueue(serialized, {
      articleId: 'bm-30',
      rawFrom: '/saved?page=2',
    });
    expect(hydrated).not.toBeNull();
    expect(hydrated?.dismissedIds).toEqual(['bm-30']);

    // Overlapping full page of already-known IDs advances overlapPages while keeping saved=1
    const afterOverlap = applyQueuePageResponse(hydrated!, {
      articles: pageTwoSavedIds.map((id) => ({ id })),
    });
    expect(queueCanLoadMore(afterOverlap)).toBe(true);
    expect(afterOverlap.pagination).toMatchObject({
      kind: 'articles',
      page: 3,
      hasMore: true,
      overlapPages: 1,
    });

    const nextSavedUrl = new URL(
      buildQueueNextPageRequest(afterOverlap)!,
      'http://localhost',
    );
    expect(nextSavedUrl.pathname).toBe('/api/articles');
    expect(nextSavedUrl.searchParams.get('saved')).toBe('1');
    expect(nextSavedUrl.searchParams.get('snapshotAt')).toBe('1700000000900');
    expect(nextSavedUrl.searchParams.get('page')).toBe('4');
    // initialOffset (25) + activeIds (24) + overlapOffset (25) = 74
    expect(nextSavedUrl.searchParams.get('offset')).toBe('74');
    expect(
      nextSavedUrl.searchParams.get('excludeIds')?.split(','),
    ).not.toContain('bm-30');
  });
});
