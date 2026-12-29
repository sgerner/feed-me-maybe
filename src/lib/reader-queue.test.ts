import { describe, expect, it } from 'vitest';
import {
  applyQueuePageResponse,
  buildQueueNextPageRequest,
  buildReaderArticleHref,
  clearReaderSessionState,
  getQueueDismissalChange,
  isActiveArticleReaderPage,
  isSavedStreamOrigin,
  MAX_OVERLAPPING_QUEUE_PAGES,
  parseStoredReaderQueue,
  queueCanLoadMore,
  readDismissedQueueIds,
  READER_QUEUE_STORAGE_KEY,
  resolveOfflineQueueNeighbors,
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
    expect(validateStreamOrigin('/inbox')).toBe('/');
    expect(validateStreamOrigin('/inbox?category=Tech&sort=newest#top')).toBe(
      '/?category=Tech&sort=newest#top',
    );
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
    ).toBe('/?sort=newest');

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
    ).toBe('/articles/art-1?mode=app&from=%2F%3Fcategory%3DAI%26sort%3Dnewest');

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
        nextCursor: 'inbox-cursor-1',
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
      source: '/',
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

    // Normalizes /search default sort=recent for filter-only queries across from and referrer URLs
    const searchFilterRecentRaw = serializeReaderQueue({
      ids: ['s1', 's2', 's3'],
      source: '/search?q=is%3Aunread&sort=recent',
      pagination: {
        kind: 'search',
        nextCursor: 'cursor-1',
        query: 'is:unread',
        sort: 'recent',
      },
    });
    expect(
      parseStoredReaderQueue(searchFilterRecentRaw, {
        articleId: 's2',
        rawFrom: '/search?q=is%3Aunread',
      }),
    ).not.toBeNull();
    expect(
      parseStoredReaderQueue(searchFilterRecentRaw, {
        articleId: 's2',
        rawFrom: null,
        referrer: 'http://localhost/search?q=is%3Aunread',
        currentOrigin: 'http://localhost',
      }),
    ).not.toBeNull();
    expect(
      parseStoredReaderQueue(searchFilterRecentRaw, {
        articleId: 's2',
        rawFrom: '/search?q=is%3Aunread&sort=relevance',
      }),
    ).toBeNull();
    expect(
      parseStoredReaderQueue(searchFilterRecentRaw, {
        articleId: 's2',
        rawFrom: null,
        referrer: 'http://localhost/search?q=is%3Aunread&sort=relevance',
        currentOrigin: 'http://localhost',
      }),
    ).toBeNull();

    // Normalizes /search default sort=relevance for keyword queries across from and referrer URLs
    const searchKeywordRelevanceRaw = serializeReaderQueue({
      ids: ['s1', 's2', 's3'],
      source: '/search?q=rust&sort=relevance',
      pagination: {
        kind: 'search',
        nextCursor: 'cursor-1',
        query: 'rust',
        sort: 'relevance',
      },
    });
    expect(
      parseStoredReaderQueue(searchKeywordRelevanceRaw, {
        articleId: 's2',
        rawFrom: '/search?q=rust',
      }),
    ).not.toBeNull();
    expect(
      parseStoredReaderQueue(searchKeywordRelevanceRaw, {
        articleId: 's2',
        rawFrom: null,
        referrer: 'http://localhost/search?q=rust',
        currentOrigin: 'http://localhost',
      }),
    ).not.toBeNull();
    expect(
      parseStoredReaderQueue(searchKeywordRelevanceRaw, {
        articleId: 's2',
        rawFrom: '/search?q=rust&sort=recent',
      }),
    ).toBeNull();
    expect(
      parseStoredReaderQueue(searchKeywordRelevanceRaw, {
        articleId: 's2',
        rawFrom: null,
        referrer: 'http://localhost/search?q=rust&sort=recent',
        currentOrigin: 'http://localhost',
      }),
    ).toBeNull();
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
        nextCursor: 'inbox-cursor-p1',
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
    expect(parsedUrl.searchParams.get('cursor')).toBe('inbox-cursor-p1');
    expect(parsedUrl.searchParams.get('page')).toBeNull();
    expect(parsedUrl.searchParams.get('offset')).toBeNull();
    expect(parsedUrl.searchParams.get('unread')).toBe('1');
    expect(parsedUrl.searchParams.get('snapshotAt')).toBe('1700000000000');
    expect(parsedUrl.searchParams.get('excludeIds')).toBeNull();

    // Response includes duplicate `id-25`, dismissed `id-3`, and 24 new items with nextCursor
    const secondPageArticles = [
      { id: 'id-25' },
      { id: 'id-3' },
      ...Array.from({ length: 24 }, (_, idx) => ({ id: `id-${idx + 26}` })),
    ];
    const updated = applyQueuePageResponse(
      queue,
      { articles: secondPageArticles, nextCursor: 'inbox-cursor-p2' },
      ['id-3'],
    );
    expect(updated.ids).toHaveLength(49);
    expect(updated.ids[24]).toBe('id-25');
    expect(updated.ids[25]).toBe('id-26');
    expect(updated.ids[48]).toBe('id-49');
    expect(updated.pagination).toMatchObject({
      kind: 'articles',
      nextCursor: 'inbox-cursor-p2',
    });

    // Final partial page sets nextCursor = null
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

  it('prefetches /saved queues with saved=1, filters dismissed bookmarks, and protects cursor pagination params', () => {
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
        feedId: null,
        params: {
          saved: '0',
          snapshotAt: '1700000000500',
          cursor: 'tampered-cursor',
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

    const dismissedUnsaved = ['saved-4', 'saved-10'];
    const requestUrl = buildQueueNextPageRequest(savedQueue, dismissedUnsaved);
    expect(requestUrl).toBeTruthy();

    const parsed = new URL(requestUrl!, 'http://localhost');
    expect(parsed.pathname).toBe('/api/articles');
    expect(parsed.searchParams.get('saved')).toBe('1');
    expect(parsed.searchParams.get('snapshotAt')).toBe('1700000000500');
    expect(parsed.searchParams.get('cursor')).toBe('saved-cursor-1');
    expect(parsed.searchParams.get('page')).toBeNull();
    expect(parsed.searchParams.get('offset')).toBeNull();
    expect(parsed.searchParams.get('limit')).toBe('25');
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
    expect(searchUrl.searchParams.get('sort')).toBe('relevance');

    const recentSearchQueue: ReaderQueue = {
      ...searchQueue,
      source: '/search?q=is%3Aunread&sort=recent',
      pagination: {
        kind: 'search',
        nextCursor: 'cursor-recent',
        query: 'is:unread',
        sort: 'recent',
      },
    };
    const recentSearchUrl = new URL(
      buildQueueNextPageRequest(recentSearchQueue)!,
      'http://localhost',
    );
    expect(recentSearchUrl.searchParams.get('sort')).toBe('recent');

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

    const hiddenRecoveryQueue: ReaderQueue = {
      ids: ['r-hidden-1'],
      source: '/recovery?kind=hidden',
      pagination: {
        kind: 'recovery',
        nextCursor: 'hidden-cursor-1',
        limit: 50,
        kindFilter: 'hidden',
      },
    };
    const hiddenRecoveryUrl = new URL(
      buildQueueNextPageRequest(hiddenRecoveryQueue)!,
      'http://localhost',
    );
    expect(hiddenRecoveryUrl.searchParams.get('kind')).toBe('hidden');
    expect(hiddenRecoveryUrl.searchParams.get('reason')).toBeNull();
  });

  it('persists dismissedIds across reloads and accepts queues when context.articleId was dismissed', () => {
    // Case 1: Reader keeps `ids` intact while recording `dismissedIds`
    const anchoredRaw = serializeReaderQueue({
      ids: ['s-1', 's-2', 's-3'],
      dismissedIds: ['s-2'],
      source: '/saved',
      pagination: {
        kind: 'articles',
        nextCursor: null,
        limit: 25,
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
    expect(getQueueDismissalChange('/search?q=is%3Aread', 'unread')).toBe(true);
    expect(getQueueDismissalChange('/search?q=is%3Aread', 'read')).toBe(false);
    expect(getQueueDismissalChange('/search?q=is%3Aread', 'hide')).toBe(true);
    expect(getQueueDismissalChange('/search?q=rust', 'hide')).toBe(true);
    expect(getQueueDismissalChange('/search?q=rust', 'thumbs_down')).toBe(true);

    // Standard streams (/inbox, /, /digest)
    expect(getQueueDismissalChange('/inbox', 'hide')).toBe(true);
    expect(getQueueDismissalChange('/inbox', 'thumbs_down')).toBe(true);
    expect(getQueueDismissalChange('/inbox', 'unhide')).toBe(false);
    expect(getQueueDismissalChange('/digest?days=14', 'save')).toBeNull();
  });

  it('continues across overlapping full /api/articles cursor pages before exhausting the queue', () => {
    const firstPageIds = Array.from(
      { length: 25 },
      (_, idx) => `ov-${idx + 1}`,
    );
    let queue: ReaderQueue = {
      ids: firstPageIds,
      source: '/?sort=newest',
      pagination: {
        kind: 'articles',
        nextCursor: 'cursor-1',
        limit: 25,
      },
    };

    // Overlapping cursor page (all rows already in queue, advancing nextCursor -> overlapPages increments)
    queue = applyQueuePageResponse(queue, {
      articles: firstPageIds.map((id) => ({ id })),
      nextCursor: 'cursor-2',
    });
    expect(queueCanLoadMore(queue)).toBe(true);
    expect(queue.pagination).toMatchObject({
      kind: 'articles',
      nextCursor: 'cursor-2',
      overlapPages: 1,
    });

    const retryUrl = new URL(
      buildQueueNextPageRequest(queue)!,
      'http://localhost',
    );
    expect(retryUrl.searchParams.get('cursor')).toBe('cursor-2');
    expect(retryUrl.searchParams.get('offset')).toBeNull();

    // Once unseen items arrive, overlapPages resets and items append
    const unseenQueue = applyQueuePageResponse(queue, {
      articles: Array.from({ length: 25 }, (_, idx) => ({
        id: `ov-${idx + 26}`,
      })),
      nextCursor: 'cursor-3',
    });
    expect(unseenQueue.ids).toHaveLength(50);
    expect(unseenQueue.ids[25]).toBe('ov-26');
    expect(unseenQueue.pagination).toMatchObject({
      kind: 'articles',
      nextCursor: 'cursor-3',
    });
    expect(
      (unseenQueue.pagination as { overlapPages?: number }).overlapPages,
    ).toBeUndefined();

    // Exceeding MAX_OVERLAPPING_QUEUE_PAGES consecutive overlapping cursor pages stops cleanly
    let loopingQueue = unseenQueue;
    for (let step = 0; step < MAX_OVERLAPPING_QUEUE_PAGES; step += 1) {
      loopingQueue = applyQueuePageResponse(loopingQueue, {
        articles: unseenQueue.ids.slice(0, 25).map((id) => ({ id })),
        nextCursor: `cursor-loop-${step + 1}`,
      });
      expect(queueCanLoadMore(loopingQueue)).toBe(true);
    }
    loopingQueue = applyQueuePageResponse(loopingQueue, {
      articles: unseenQueue.ids.slice(0, 25).map((id) => ({ id })),
      nextCursor: 'cursor-loop-overflow',
    });
    expect(queueCanLoadMore(loopingQueue)).toBe(false);
  });

  it('combines /saved?page=2 saved=1 cursor pagination, unsave dismissal persistence, and overlapping page progression', () => {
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
        nextCursor: 'saved-p2-cursor',
        limit: 25,
        params: { saved: '0', snapshotAt: '1700000000900' },
      },
    });
    const hydrated = parseStoredReaderQueue(serialized, {
      articleId: 'bm-30',
      rawFrom: '/saved?page=2',
    });
    expect(hydrated).not.toBeNull();
    expect(hydrated?.dismissedIds).toEqual(['bm-30']);

    // Overlapping cursor page of already-known IDs advances overlapPages while keeping saved=1
    const afterOverlap = applyQueuePageResponse(hydrated!, {
      articles: pageTwoSavedIds.map((id) => ({ id })),
      nextCursor: 'saved-p3-cursor',
    });
    expect(queueCanLoadMore(afterOverlap)).toBe(true);
    expect(afterOverlap.pagination).toMatchObject({
      kind: 'articles',
      nextCursor: 'saved-p3-cursor',
      overlapPages: 1,
    });

    const nextSavedUrl = new URL(
      buildQueueNextPageRequest(afterOverlap)!,
      'http://localhost',
    );
    expect(nextSavedUrl.pathname).toBe('/api/articles');
    expect(nextSavedUrl.searchParams.get('saved')).toBe('1');
    expect(nextSavedUrl.searchParams.get('snapshotAt')).toBe('1700000000900');
    expect(nextSavedUrl.searchParams.get('cursor')).toBe('saved-p3-cursor');
    expect(nextSavedUrl.searchParams.get('offset')).toBeNull();
    expect(nextSavedUrl.searchParams.get('excludeIds')).toBeNull();
  });

  it('isolates offline queue transitions across stream scopes and user scopes and clears reader session state on user switch', () => {
    const inboxUserA = serializeReaderQueue({
      ids: ['art-1', 'art-2', 'art-3', 'art-4', 'art-5'],
      dismissedIds: ['art-3'],
      source: '/inbox',
      scope: 'user-a',
      pagination: null,
    });

    // Cached set omits `art-4`, and `art-3` was dismissed: stepping from `art-2` in `/inbox` under `user-a` skips both
    const cachedIds = ['art-1', 'art-2', 'art-3', 'art-5'];
    expect(
      resolveOfflineQueueNeighbors(inboxUserA, {
        articleId: 'art-2',
        origin: '/inbox',
        scope: 'user-a',
        cachedArticleIds: cachedIds,
      }),
    ).toMatchObject({
      previous: 'art-1',
      next: 'art-5',
    });

    // Dismissed anchor `art-3` still steps to live cached neighbors within the matching `/inbox` + `user-a` scope
    expect(
      resolveOfflineQueueNeighbors(inboxUserA, {
        articleId: 'art-3',
        origin: '/inbox',
        scope: 'user-a',
        cachedArticleIds: cachedIds,
      }),
    ).toMatchObject({
      previous: 'art-2',
      next: 'art-5',
    });

    // Offline queue transition across stream scopes (`/inbox` -> `/saved`, `/?category=Tech`, `/recovery?kind=hidden`) must NOT leak
    for (const otherOrigin of [
      '/saved',
      '/?category=Tech',
      '/recovery?kind=hidden',
      null,
    ]) {
      expect(
        resolveOfflineQueueNeighbors(inboxUserA, {
          articleId: 'art-2',
          origin: otherOrigin,
          scope: 'user-a',
          cachedArticleIds: cachedIds,
        }),
      ).toEqual({
        queue: null,
        previous: null,
        next: null,
      });
    }

    // Offline queue transition across user scopes (`user-a` -> `user-b`) must NOT leak
    expect(
      resolveOfflineQueueNeighbors(inboxUserA, {
        articleId: 'art-2',
        origin: '/inbox',
        scope: 'user-b',
        cachedArticleIds: cachedIds,
      }),
    ).toEqual({
      queue: null,
      previous: null,
      next: null,
    });
    expect(
      parseStoredReaderQueue(inboxUserA, {
        articleId: 'art-2',
        rawFrom: '/inbox',
        scope: 'user-b',
      }),
    ).toBeNull();
    expect(readDismissedQueueIds(inboxUserA, '/inbox', 'user-b')).toEqual([]);
    expect(readDismissedQueueIds(inboxUserA, '/inbox', 'user-a')).toEqual([
      'art-3',
    ]);

    // Switching scope within the same browser session writes a fresh scoped queue that resolves only in the new scope
    const categoryQueue = serializeReaderQueue({
      ids: ['art-2', 'art-5'],
      source: '/?category=Tech',
      scope: 'user-a',
      pagination: null,
    });
    expect(
      resolveOfflineQueueNeighbors(categoryQueue, {
        articleId: 'art-2',
        origin: '/?category=Tech',
        scope: 'user-a',
        cachedArticleIds: cachedIds,
      }),
    ).toMatchObject({
      previous: null,
      next: 'art-5',
    });

    // clearReaderSessionState wipes reader queue and scroll/search/recovery snapshots while keeping unrelated keys
    const entries = new Map<string, string>([
      ['feed-me-maybe:reader-queue', inboxUserA!],
      ['feed-me-maybe:article-list-scroll:/inbox', '{"scrollTop":240}'],
      ['feed-me-maybe:search-snapshot:/search?q=rust', '{"articles":[]}'],
      ['feed-me-maybe:recovery-snapshot:/recovery?kind=hidden', '{"items":[]}'],
      ['unrelated:key', 'keep-me'],
    ]);
    const mockStorage = {
      get length() {
        return entries.size;
      },
      key(index: number) {
        return [...entries.keys()][index] ?? null;
      },
      removeItem(key: string) {
        entries.delete(key);
      },
    };
    clearReaderSessionState(mockStorage);
    expect([...entries.keys()]).toEqual(['unrelated:key']);
  });

  it('omits feed open_mode on stream links while preserving explicit requested mode across reader neighbor links', () => {
    // Stream list links omit `mode` so dynamic per-feed `open_mode` is evaluated per target article
    expect(
      buildReaderArticleHref('art-next', {
        from: '/feeds/feed-1?unread=1',
        queued: true,
      }),
    ).toBe('/articles/art-next?from=%2Ffeeds%2Ffeed-1%3Funread%3D1&queued=1');

    // Explicit `?mode=app` (e.g. from /digest) or `?mode=archive` is preserved across reader neighbor links
    expect(
      buildReaderArticleHref('art-next', {
        mode: 'app',
        from: '/digest?all=1',
        queued: true,
      }),
    ).toBe('/articles/art-next?mode=app&from=%2Fdigest%3Fall%3D1&queued=1');
    expect(
      buildReaderArticleHref('art-next', {
        mode: 'archive',
        from: '/saved',
      }),
    ).toBe('/articles/art-next?mode=archive&from=%2Fsaved');
  });

  it('supports /history cursor queues, unread dismissal/restoration, and #163 last-state-wins search queue transitions', () => {
    const historyQueue: ReaderQueue = {
      ids: Array.from({ length: 25 }, (_, i) => `hist-${i + 1}`),
      source: '/history',
      scope: 'user-a',
      pagination: {
        kind: 'articles',
        nextCursor: 'hist-cursor-1',
        limit: 25,
        feedId: null,
        params: {
          history: '1',
          snapshotAt: '1700000000500',
          snapshotRevision: '12',
          saved: '1',
          page: '4',
          offset: '75',
        },
      },
    };

    const historyNextUrl = new URL(
      buildQueueNextPageRequest(historyQueue, ['hist-3'])!,
      'http://localhost',
    );
    expect(historyNextUrl.pathname).toBe('/api/articles');
    expect(historyNextUrl.searchParams.get('history')).toBe('1');
    expect(historyNextUrl.searchParams.get('saved')).toBeNull();
    expect(historyNextUrl.searchParams.get('cursor')).toBe('hist-cursor-1');
    expect(historyNextUrl.searchParams.get('snapshotRevision')).toBe('12');
    expect(historyNextUrl.searchParams.get('page')).toBeNull();
    expect(historyNextUrl.searchParams.get('offset')).toBeNull();

    // /history queue dismissal and restoration
    expect(getQueueDismissalChange('/history', 'unread')).toBe(true);
    expect(getQueueDismissalChange('/history', 'read')).toBe(false);
    expect(getQueueDismissalChange('/history', 'hide')).toBe(true);
    expect(getQueueDismissalChange('/history', 'restore')).toBe(false);
    expect(getQueueDismissalChange('/history', 'unsave')).toBeNull();

    // #163 last-state-wins search state rules (`is:unread is:read` -> read-only, `-is:hidden` -> dismisses hide)
    expect(
      getQueueDismissalChange('/search?q=rust+is%3Aunread+is%3Aread', 'unread'),
    ).toBe(true);
    expect(
      getQueueDismissalChange('/search?q=rust+is%3Aunread+is%3Aread', 'read'),
    ).toBe(false);
    expect(
      getQueueDismissalChange('/search?q=rust+is%3Aread+is%3Aunread', 'read'),
    ).toBeNull();
    expect(getQueueDismissalChange('/search?q=rust+-is%3Ahidden', 'hide')).toBe(
      true,
    );
    expect(
      getQueueDismissalChange('/search?q=rust+-is%3Ahidden', 'restore'),
    ).toBe(false);

    // /saved vs /saved?unread=1 queue dismissal and restoration
    expect(getQueueDismissalChange('/saved', 'read')).toBeNull();
    expect(getQueueDismissalChange('/saved', 'unsave')).toBe(true);
    expect(getQueueDismissalChange('/saved?unread=1&sort=ranked', 'read')).toBe(
      true,
    );
    expect(getQueueDismissalChange('/saved?unread=1', 'open')).toBe(true);
    expect(getQueueDismissalChange('/saved?unread=1', 'unread')).toBe(false);
    expect(getQueueDismissalChange('/saved?unread=1', 'unsave')).toBe(true);
  });

  it('increments ArticlesQueuePagination.page when applyQueuePageResponse appends IDs and clears extended ScrollRestoreState on session reset', () => {
    const page1Ids = Array.from({ length: 25 }, (_, i) => `step-${i + 1}`);
    let queue: ReaderQueue = {
      ids: page1Ids,
      source: '/inbox',
      scope: 'admin',
      pagination: {
        kind: 'articles',
        nextCursor: 'cur-p1',
        limit: 25,
        page: 1,
        params: { snapshotAt: '1700000000000' },
      },
    };

    // Overlapping page with 0 new IDs does NOT increment page
    queue = applyQueuePageResponse(queue, {
      articles: page1Ids.map((id) => ({ id })),
      nextCursor: 'cur-p1-overlap',
    });
    expect(queue.pagination).toMatchObject({
      kind: 'articles',
      page: 1,
      overlapPages: 1,
      nextCursor: 'cur-p1-overlap',
    });

    // Appending page 2 (items 26..50) increments page to 2
    queue = applyQueuePageResponse(queue, {
      articles: Array.from({ length: 25 }, (_, i) => ({
        id: `step-${i + 26}`,
      })),
      nextCursor: 'cur-p2',
    });
    expect(queue.pagination).toMatchObject({
      kind: 'articles',
      page: 2,
      nextCursor: 'cur-p2',
    });

    // Appending page 3 (items 51..65) increments page to 3 and survives serialize/parse round-trip
    queue = applyQueuePageResponse(queue, {
      articles: Array.from({ length: 15 }, (_, i) => ({
        id: `step-${i + 51}`,
      })),
      nextCursor: null,
    });
    expect(queue.pagination).toMatchObject({
      kind: 'articles',
      page: 3,
      nextCursor: null,
    });

    const serialized = serializeReaderQueue(queue);
    expect(serialized).toBeTruthy();
    const parsed = parseStoredReaderQueue(serialized, {
      articleId: 'step-55',
      rawFrom: '/inbox',
      scope: 'admin',
    });
    expect(parsed?.pagination).toMatchObject({
      kind: 'articles',
      page: 3,
      nextCursor: null,
    });

    // clearReaderSessionState clears extended ScrollRestoreState payloads with targetArticleId
    const entries = new Map<string, string>([
      [READER_QUEUE_STORAGE_KEY, serialized!],
      [
        'feed-me-maybe:article-list-scroll:/inbox',
        JSON.stringify({
          scrollTop: 0,
          page: 3,
          targetArticleId: 'step-55',
        }),
      ],
      [
        'feed-me-maybe:article-list-scroll:/feeds/feed-1?unread=1',
        JSON.stringify({
          scrollTop: 920,
          page: 2,
          targetArticleId: 'step-40',
        }),
      ],
      ['theme', 'noir'],
    ]);
    clearReaderSessionState({
      get length() {
        return entries.size;
      },
      key(index: number) {
        return [...entries.keys()][index] ?? null;
      },
      removeItem(key: string) {
        entries.delete(key);
      },
    });
    expect([...entries.keys()]).toEqual(['theme']);
  });
});
