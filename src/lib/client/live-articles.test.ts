import { describe, expect, it } from 'vitest';
import {
  advanceLiveWatermark,
  buildLiveDeltaArticlesUrl,
  extractLiveArticleIds,
  mergeLiveArticles,
  resolveInitialLiveWatermark,
} from './live-articles';

describe('live article event extraction', () => {
  it('filters valid IDs and skips broadcasts for unrelated feeds', () => {
    expect(
      extractLiveArticleIds({ ids: ['a-1', '', 42, 'a-2'] }, null),
    ).toEqual(['a-1', 'a-2']);

    expect(
      extractLiveArticleIds({ ids: ['a-1'], feedId: 'feed-2' }, 'feed-1'),
    ).toEqual([]);

    expect(
      extractLiveArticleIds({ ids: ['a-1'], feedId: 'feed-1' }, 'feed-1'),
    ).toEqual(['a-1']);

    // Events without feedId still pass through for server-side feedId filtering.
    expect(extractLiveArticleIds({ ids: ['a-1'] }, 'feed-1')).toEqual(['a-1']);
    expect(extractLiveArticleIds(null, 'feed-1')).toEqual([]);
  });

  it('rejects IDs exceeding 128 characters', () => {
    const overlong = 'x'.repeat(129);
    expect(extractLiveArticleIds({ ids: [overlong, 'ok'] })).toEqual(['ok']);
  });
});

describe('live article merging', () => {
  it('prepends deduplicated articles and tracks post-snapshot additions', () => {
    const existing = [
      { id: 'a-2', fetched_at: 1000 },
      { id: 'a-1', fetched_at: 900 },
    ];
    const incoming = [
      { id: 'a-4', fetched_at: 1200 },
      { id: 'a-3', fetched_at: 1100 },
      { id: 'a-2', fetched_at: 1000 },
      { id: 'a-4', fetched_at: 1200 },
    ];

    const result = mergeLiveArticles({
      existingArticles: existing,
      incomingArticles: incoming,
      snapshotAt: 1050,
      focusedIndex: 1,
      preserveFocusedArticle: true,
    });

    expect(result.articles.map((a) => a.id)).toEqual([
      'a-4',
      'a-3',
      'a-2',
      'a-1',
    ]);
    expect(result.newArticles.map((a) => a.id)).toEqual(['a-4', 'a-3']);
    expect(result.addedAfterSnapshot).toEqual(['a-4', 'a-3']);
    expect(result.focusedIndex).toBe(3);
  });

  it('keeps focusedIndex at 0 when list was empty or focus was not anchored', () => {
    const emptyResult = mergeLiveArticles({
      existingArticles: [],
      incomingArticles: [
        { id: 'a-2', fetched_at: 200 },
        { id: 'a-1', fetched_at: 150 },
      ],
      snapshotAt: 100,
      focusedIndex: 0,
      preserveFocusedArticle: true,
    });
    expect(emptyResult.focusedIndex).toBe(0);

    const unanchoredResult = mergeLiveArticles({
      existingArticles: [{ id: 'a-0', fetched_at: 50 }],
      incomingArticles: [{ id: 'a-1', fetched_at: 150 }],
      snapshotAt: 100,
      focusedIndex: 0,
      preserveFocusedArticle: false,
    });
    expect(unanchoredResult.focusedIndex).toBe(0);
  });

  it('returns existing array unchanged when all incoming articles are duplicates', () => {
    const existing = [{ id: 'a-1', fetched_at: 100 }];
    const result = mergeLiveArticles({
      existingArticles: existing,
      incomingArticles: [{ id: 'a-1', fetched_at: 100 }],
      snapshotAt: 50,
      focusedIndex: 0,
    });

    expect(result.articles).toBe(existing);
    expect(result.newArticles).toEqual([]);
    expect(result.addedAfterSnapshot).toEqual([]);
    expect(result.focusedIndex).toBe(0);
  });

  it('keeps unset focusedIndex (-1) unset until focused, then anchors index 0 when focused', () => {
    const unsetResult = mergeLiveArticles({
      existingArticles: [{ id: 'a-0', fetched_at: 50 }],
      incomingArticles: [{ id: 'a-1', fetched_at: 150 }],
      snapshotAt: 100,
      focusedIndex: -1,
      preserveFocusedArticle: false,
    });
    expect(unsetResult.focusedIndex).toBe(-1);

    const anchoredFirstCard = mergeLiveArticles({
      existingArticles: [{ id: 'a-0', fetched_at: 50 }],
      incomingArticles: [{ id: 'a-1', fetched_at: 150 }],
      snapshotAt: 100,
      focusedIndex: 0,
      preserveFocusedArticle: true,
    });
    expect(anchoredFirstCard.focusedIndex).toBe(1);
    expect(anchoredFirstCard.prepended).toBe(true);
  });

  it('appends new articles at the tail for ascending oldest-first streams without shifting focus', () => {
    const existing = [
      { id: 'a-1', fetched_at: 900 },
      { id: 'a-2', fetched_at: 1000 },
    ];
    const incoming = [
      { id: 'a-3', fetched_at: 1100 },
      { id: 'a-4', fetched_at: 1200 },
    ];

    const result = mergeLiveArticles({
      existingArticles: existing,
      incomingArticles: incoming,
      snapshotAt: 1000,
      focusedIndex: 1,
      preserveFocusedArticle: true,
      sort: 'oldest',
    });

    expect(result.articles.map((a) => a.id)).toEqual([
      'a-1',
      'a-2',
      'a-3',
      'a-4',
    ]);
    expect(result.newArticles.map((a) => a.id)).toEqual(['a-3', 'a-4']);
    expect(result.addedAfterSnapshot).toEqual(['a-3', 'a-4']);
    expect(result.focusedIndex).toBe(1);
    expect(result.prepended).toBe(false);
  });
});

describe('live delta URL and watermark helpers', () => {
  it('builds /api/articles delta URL with since while omitting snapshot and pagination tokens', () => {
    const url = buildLiveDeltaArticlesUrl({
      origin: 'http://localhost',
      since: 1_700_000_500_000.9,
      limit: 50,
      feedId: 'feed-42',
      unreadOnly: true,
      searchParams: {
        sort: 'oldest',
        category: 'Tech',
        snapshotAt: '1700000000000',
        snapshotRevision: '3',
        cursor: 'opaque-cursor',
        page: '3',
        offset: '50',
        excludeIds: 'a-1,a-2',
        excludeId: 'a-1',
        limit: '25',
        feedId: 'ignored-feed',
        since: '1',
      },
    });

    expect(url.pathname).toBe('/api/articles');
    expect(url.searchParams.get('since')).toBe('1700000500000');
    expect(url.searchParams.get('limit')).toBe('50');
    expect(url.searchParams.get('feedId')).toBe('feed-42');
    expect(url.searchParams.get('unread')).toBe('1');
    expect(url.searchParams.get('sort')).toBe('oldest');
    expect(url.searchParams.get('category')).toBe('Tech');
    expect(url.searchParams.has('snapshotAt')).toBe(false);
    expect(url.searchParams.has('snapshotRevision')).toBe(false);
    expect(url.searchParams.has('cursor')).toBe(false);
    expect(url.searchParams.has('page')).toBe(false);
    expect(url.searchParams.has('offset')).toBe(false);
    expect(url.searchParams.has('excludeIds')).toBe(false);
    expect(url.searchParams.has('excludeId')).toBe(false);
  });

  it('resolves and advances the live watermark monotonically', () => {
    expect(
      resolveInitialLiveWatermark({
        snapshotAt: 1000,
        articles: [
          { id: 'a-1', fetched_at: 950 },
          { id: 'a-2', fetched_at: 1200 },
        ],
      }),
    ).toBe(1200);

    expect(
      resolveInitialLiveWatermark({
        snapshotAt: 1500,
        articles: [{ id: 'a-1', fetched_at: 950 }],
      }),
    ).toBe(1500);

    expect(
      resolveInitialLiveWatermark({
        snapshotAt: null,
        articles: [],
        fallbackNow: 2000,
      }),
    ).toBe(2000);

    expect(
      advanceLiveWatermark(1500, [
        { id: 'a-1', fetched_at: 1400 },
        { id: 'a-2', fetched_at: 1800 },
      ]),
    ).toBe(1800);

    expect(advanceLiveWatermark(1800, [{ id: 'a-1', fetched_at: 1400 }])).toBe(
      1800,
    );
    expect(advanceLiveWatermark(1800, [])).toBe(1800);
  });
});
