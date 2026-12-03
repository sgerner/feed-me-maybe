import { describe, expect, it } from 'vitest';
import {
  applyQueuePageResponse,
  buildQueueNextPageRequest,
  buildReaderArticleHref,
  canSkipServerNeighbors,
  extendReaderQueue,
  getPaginationAttemptKey,
  getQueueDismissalChange,
  isActiveArticleReaderPage,
  isArticleDismissedFromStream,
  isSavedStreamOrigin,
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

  it('differentiates getPaginationAttemptKey per article step and extends readerQueue across fallback neighbors', () => {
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
        params: { unread: '1' },
      },
    };

    const keyAt22 = getPaginationAttemptKey(queue, 'id-22');
    const keyAt23 = getPaginationAttemptKey(queue, 'id-23');
    expect(keyAt22).toBeTruthy();
    expect(keyAt23).toBeTruthy();
    expect(keyAt23).not.toBe(keyAt22);

    const raw = serializeReaderQueue(queue);
    // Stepping past item 25 onto fallback neighbor `id-26` in `/inbox` (even when `neighbors.previous` is null because id-1..25 are now read)
    const extendedFromStorage = parseStoredReaderQueue(raw, {
      articleId: 'id-26',
      rawFrom: '/inbox',
      neighbors: { previous: null, next: 'id-27' },
    });
    expect(extendedFromStorage).not.toBeNull();
    expect(extendedFromStorage?.ids).toHaveLength(26);
    expect(extendedFromStorage?.ids.slice(-2)).toEqual(['id-25', 'id-26']);
    expect(shouldPrefetchReaderQueue(extendedFromStorage, 'id-26')).toBe(true);

    const nextPageUrl = new URL(
      buildQueueNextPageRequest(extendedFromStorage!)!,
      'http://localhost',
    );
    expect(nextPageUrl.searchParams.get('offset')).toBe('26');
    expect(nextPageUrl.searchParams.get('excludeIds')?.split(',')).toContain(
      'id-26',
    );

    // Bare URL without explicit `from` still rejects unknown IDs even if referrer matches
    expect(
      parseStoredReaderQueue(raw, {
        articleId: 'id-26',
        rawFrom: null,
        referrer: 'http://localhost/inbox',
        currentOrigin: 'http://localhost',
      }),
    ).toBeNull();

    // Prepending fallback neighbor when stepping backward from initialPage > 1
    const page2Queue: ReaderQueue = {
      ids: ['id-26', 'id-27'],
      source: '/?page=2',
      pagination: {
        kind: 'articles',
        hasMore: false,
        page: 2,
        limit: 25,
        removedCount: 0,
        initialPage: 2,
      },
    };
    const prepended = extendReaderQueue(page2Queue, 'id-25', {
      neighbors: { previous: 'id-24', next: 'id-26' },
    });
    expect(prepended.ids).toEqual(['id-25', 'id-26', 'id-27']);
  });

  it('computes stream-aware dismissal and undo restoration for /saved, /recovery, and normal streams', () => {
    // /saved drops unsaved bookmarks and restores on undo
    expect(
      isArticleDismissedFromStream('/saved', {
        saved: false,
        hidden: false,
        explicitlyHidden: false,
        disliked: false,
      }),
    ).toBe(true);
    expect(
      isArticleDismissedFromStream('/saved', {
        saved: true,
        hidden: true,
        explicitlyHidden: true,
        disliked: false,
      }),
    ).toBe(false);

    // /recovery drops restored items and restores them on undo
    expect(
      isArticleDismissedFromStream('/recovery', {
        saved: false,
        hidden: false,
        explicitlyHidden: false,
        disliked: false,
      }),
    ).toBe(true);
    expect(
      isArticleDismissedFromStream('/recovery', {
        saved: false,
        hidden: true,
        explicitlyHidden: false,
        disliked: false,
      }),
    ).toBe(false);
    expect(
      isArticleDismissedFromStream('/recovery?reason=rejected', {
        saved: false,
        hidden: true,
        explicitlyHidden: true,
        disliked: false,
      }),
    ).toBe(true);
    expect(
      isArticleDismissedFromStream('/recovery?reason=rejected', {
        saved: false,
        hidden: true,
        explicitlyHidden: false,
        disliked: true,
      }),
    ).toBe(false);

    // Normal streams ignore passive hide_on_open (`hidden: true, explicitlyHidden: false`) while dismissing explicit hides/dislikes
    expect(
      isArticleDismissedFromStream('/inbox', {
        saved: true,
        hidden: true,
        explicitlyHidden: false,
        disliked: false,
      }),
    ).toBe(false);
    expect(
      isArticleDismissedFromStream('/inbox', {
        saved: false,
        hidden: true,
        explicitlyHidden: true,
        disliked: false,
      }),
    ).toBe(true);
  });

  it('persists dismissedIds durably, prunes them via readDismissedQueueIds, and enforces strict interior bounds in canSkipServerNeighbors', () => {
    const queue: ReaderQueue = {
      ids: ['q-1', 'q-2', 'q-3', 'q-4'],
      dismissedIds: ['q-2'],
      source: '/recovery?reason=preference_model',
      pagination: {
        kind: 'recovery',
        nextCursor: 'rec-cur-2',
        reason: 'preference_model',
      },
    };

    const raw = serializeReaderQueue(queue);
    expect(
      readDismissedQueueIds(raw, '/recovery?reason=preference_model'),
    ).toEqual(['q-2']);
    expect(readDismissedQueueIds(raw, '/recovery')).toEqual([]);

    // Reloading on dismissed anchor `q-2` retains queue membership & exit neighbors
    const parsedOnDismissed = parseStoredReaderQueue(raw, {
      articleId: 'q-2',
      rawFrom: '/recovery?reason=preference_model',
    });
    expect(parsedOnDismissed?.ids).toEqual(['q-1', 'q-2', 'q-3', 'q-4']);
    expect(parsedOnDismissed?.dismissedIds).toEqual(['q-2']);

    // Interior item `q-3` has non-dismissed previous (`q-1`) and next (`q-4`) -> safe to skip server neighbors
    expect(canSkipServerNeighbors(queue, 'q-3')).toBe(true);
    // First item `q-1` has no prior server pages -> safe to skip
    expect(canSkipServerNeighbors(queue, 'q-1')).toBe(true);
    // Last item `q-4` has `nextCursor` (`queueCanLoadMore === true`) -> NOT safe to skip!
    expect(canSkipServerNeighbors(queue, 'q-4')).toBe(false);
    // Dismissed item `q-2` -> NOT safe to skip!
    expect(canSkipServerNeighbors(queue, 'q-2')).toBe(false);

    // First item when `initialPage > 1` -> NOT safe to skip because prior server page exists
    const page2Queue: ReaderQueue = {
      ids: ['p2-1', 'p2-2'],
      source: '/?page=2',
      pagination: {
        kind: 'articles',
        nextCursor: null,
        initialPage: 2,
      },
    };
    expect(canSkipServerNeighbors(page2Queue, 'p2-1')).toBe(false);
    expect(canSkipServerNeighbors(page2Queue, 'p2-2')).toBe(true);

    // Action-specific dismissal rules across stream filters
    expect(
      getQueueDismissalChange('/recovery?reason=preference_model', 'hide'),
    ).toBe(true);
    expect(getQueueDismissalChange('/feeds/feed-1?showHidden=1', 'hide')).toBe(
      true,
    );
    expect(
      getQueueDismissalChange('/search?q=sqlite+is%3Asaved', 'unsave'),
    ).toBe(true);
    expect(getQueueDismissalChange('/search?q=sqlite+is%3Asaved', 'save')).toBe(
      false,
    );
    expect(
      getQueueDismissalChange('/search?q=sqlite+is%3Ahidden', 'restore'),
    ).toBe(true);
  });

  it('steps cleanly through a 225-item /inbox stream via snapshot nextCursor without gaps or duplicates even as items are opened', async () => {
    const { createTestDb } = await import('#lib/server/db/test-db.ts');
    const handle = createTestDb('feed-me-maybe-queue-225-');
    try {
      const { load: inboxLoad } = await import('../routes/inbox/+page.server');
      const { GET } = await import('../routes/api/articles/+server');
      const { recordInteraction } = await import('#lib/server/interactions.ts');
      const db = handle.db;
      const now = Date.now();

      db.prepare(
        'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
      ).run('f-a', 'https://a.example/rss', 'Feed A', now, now);
      db.prepare(
        'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
      ).run('f-b', 'https://b.example/rss', 'Feed B', now, now);

      const insertStmt = db.prepare(
        `INSERT INTO articles (id, feed_id, url, title, read, hidden, heuristic_score, published_at, fetched_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, 0, 0, ?, ?, ?, ?, ?)`,
      );
      const seedAll = db.transaction(() => {
        for (let i = 1; i <= 225; i += 1) {
          const ts = now - i * 1_000;
          insertStmt.run(
            `inb-${String(i).padStart(3, '0')}`,
            i % 2 === 0 ? 'f-b' : 'f-a',
            `https://example.com/inb/${i}`,
            `Inbox Story ${i}`,
            90 - (i % 40),
            ts,
            ts,
            now,
            now,
          );
        }
      });
      seedAll();

      const firstPage = (await inboxLoad({
        locals: { sessionId: 'sess' },
        url: new URL('http://localhost/inbox'),
      } as never)) as {
        articles: Array<{ id: string }>;
        nextCursor: string | null;
      };

      let queue: ReaderQueue = {
        ids: firstPage.articles.map((a) => a.id),
        source: '/inbox',
        pagination: {
          kind: 'articles',
          nextCursor: firstPage.nextCursor,
          limit: 25,
          params: { unread: '1', sort: 'ranked' },
        },
      };

      let index = 0;
      while (index < queue.ids.length) {
        const currentId = queue.ids[index]!;
        // Simulate opening items along the way (marking read in SQLite)
        if (index % 15 === 0) {
          recordInteraction(currentId, 'open');
        }
        if (shouldPrefetchReaderQueue(queue, currentId)) {
          const reqUrl = buildQueueNextPageRequest(queue);
          expect(reqUrl).toBeTruthy();
          const parsedUrl = new URL(reqUrl!, 'http://localhost');
          expect(parsedUrl.searchParams.has('cursor')).toBe(true);
          expect(parsedUrl.searchParams.has('excludeIds')).toBe(false);
          const res = await GET({
            locals: { sessionId: 'sess' },
            url: parsedUrl,
          } as never);
          expect(res.status).toBe(200);
          queue = applyQueuePageResponse(queue, await res.json());
        }
        index += 1;
      }

      expect(queue.ids).toHaveLength(225);
      expect(new Set(queue.ids).size).toBe(225);
      expect(queue.pagination).toMatchObject({
        kind: 'articles',
        nextCursor: null,
      });
    } finally {
      handle.cleanup();
    }
  });

  it('handles rank drops between cursor pages without duplicates and restores dismissed items on Undo', () => {
    const initialQueue: ReaderQueue = {
      ids: ['r-1', 'r-2', 'r-3', 'r-4'],
      source: '/inbox',
      pagination: {
        kind: 'articles',
        nextCursor: 'cursor-p2',
        limit: 4,
        params: { unread: '1', sort: 'ranked' },
      },
    };

    // Suppose `r-2` and `r-3` drop in score below `cursor-p2` before Page 2 is prefetched:
    // Page 2 returns `[r-2, r-3, r-5, r-6]` with `nextCursor: 'cursor-p3'`.
    const afterPage2 = applyQueuePageResponse(initialQueue, {
      articles: [{ id: 'r-2' }, { id: 'r-3' }, { id: 'r-5' }, { id: 'r-6' }],
      nextCursor: 'cursor-p3',
    });
    expect(afterPage2.ids).toEqual(['r-1', 'r-2', 'r-3', 'r-4', 'r-5', 'r-6']);
    expect(afterPage2.pagination).toMatchObject({
      kind: 'articles',
      nextCursor: 'cursor-p3',
    });

    // Dismissing `r-2` via explicit hide marks it dismissed so active queue skips `r-1` -> `r-3`
    expect(getQueueDismissalChange('/inbox', 'hide')).toBe(true);
    const dismissedQueue: ReaderQueue = {
      ...afterPage2,
      dismissedIds: ['r-2'],
    };
    const serializedDismissed = serializeReaderQueue(dismissedQueue);
    expect(readDismissedQueueIds(serializedDismissed, '/inbox')).toEqual([
      'r-2',
    ]);
    expect(canSkipServerNeighbors(dismissedQueue, 'r-2')).toBe(false);

    // Undo (`unhide` / `restore`) clears `r-2` from `dismissedIds`, restoring `r-1 <-> r-2 <-> r-3`
    expect(getQueueDismissalChange('/inbox', 'unhide')).toBe(false);
    expect(
      isArticleDismissedFromStream('/inbox', {
        saved: false,
        hidden: false,
        explicitlyHidden: false,
        disliked: false,
      }),
    ).toBe(false);
    const restoredQueue: ReaderQueue = {
      ...dismissedQueue,
      dismissedIds: [],
    };
    const serializedRestored = serializeReaderQueue(restoredQueue);
    expect(readDismissedQueueIds(serializedRestored, '/inbox')).toEqual([]);
    expect(
      parseStoredReaderQueue(serializedRestored, {
        articleId: 'r-2',
        rawFrom: '/inbox',
      })?.ids,
    ).toEqual(['r-1', 'r-2', 'r-3', 'r-4', 'r-5', 'r-6']);
    expect(canSkipServerNeighbors(restoredQueue, 'r-2')).toBe(true);
  });
});
