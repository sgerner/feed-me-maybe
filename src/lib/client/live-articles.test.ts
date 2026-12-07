import { describe, expect, it } from 'vitest';
import {
  buildLiveArticlesRequestUrl,
  extractLiveArticleIds,
  mergeLiveArticles,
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
  });

  it('syncs triage flags in place without reordering existing cards while prepending post-watermark articles', () => {
    const existing = [
      {
        id: 'a-3',
        fetched_at: 1000,
        read: 0,
        read_at: null as number | null,
        saved: 0,
        hidden: 0,
        hide_on_open: 0,
        hide_reason: null as string | null,
        thumbs_up: 0,
        boosted: 0,
        thumbs_down: 0,
        rejected: 0,
      },
      {
        id: 'a-2',
        fetched_at: 900,
        read: false,
        saved: false,
        hidden: false,
        thumbs_up: false,
        thumbs_down: false,
      },
      {
        id: 'a-1',
        fetched_at: 800,
        read: 0,
        saved: 1,
        hidden: 0,
        thumbs_up: 0,
        thumbs_down: 0,
      },
    ];

    const result = mergeLiveArticles({
      existingArticles: existing,
      incomingArticles: [
        {
          id: 'a-4',
          fetched_at: 1200,
          read: 0,
          saved: 0,
          hidden: 0,
          thumbs_up: 0,
          thumbs_down: 0,
        },
      ],
      stateUpdates: [
        {
          id: 'a-3',
          read: 1,
          read_at: 1500,
          saved: 1,
          hidden: 0,
          thumbs_up: 1,
          boosted: 1,
          thumbs_down: 0,
          rejected: 0,
        },
        {
          id: 'a-2',
          read: 1,
          saved: 0,
          hidden: 1,
          hide_on_open: 1,
          hide_reason: 'hide_on_open',
          thumbs_up: 0,
          thumbs_down: 0,
        },
        {
          id: 'a-1',
          read: 0,
          saved: 1,
          hidden: 0,
          thumbs_up: 0,
          thumbs_down: 0,
        },
      ],
      snapshotAt: 1000,
      focusedIndex: 1,
      preserveFocusedArticle: true,
    });

    expect(result.articles.map((item) => item.id)).toEqual([
      'a-4',
      'a-3',
      'a-2',
      'a-1',
    ]);
    expect(result.updatedIds).toEqual(['a-3', 'a-2']);
    expect(result.focusedIndex).toBe(2);
    expect(result.articles[1]).toMatchObject({
      id: 'a-3',
      read: 1,
      read_at: 1500,
      saved: 1,
      thumbs_up: 1,
      boosted: 1,
    });
    expect(result.articles[2]).toMatchObject({
      id: 'a-2',
      read: true,
      saved: false,
      hidden: true,
      hide_on_open: 1,
      hide_reason: 'hide_on_open',
    });
    // Unchanged existing card keeps its exact object reference
    expect(result.articles[3]).toBe(existing[2]);
  });

  it('preserves existing array reference when stateUpdates match current triage flags', () => {
    const existing = [
      { id: 'a-1', fetched_at: 100, read: false, saved: true },
      { id: 'a-2', fetched_at: 90 },
    ];
    const result = mergeLiveArticles({
      existingArticles: existing,
      incomingArticles: [],
      stateUpdates: [
        {
          id: 'a-1',
          read: 0,
          read_at: null,
          saved: 1,
          hidden: 0,
          hide_reason: null,
          thumbs_up: 0,
          thumbs_down: 0,
          rejected: 0,
        },
        {
          id: 'a-2',
          read: 0,
          read_at: null,
          saved: 0,
          hidden: 0,
          hide_reason: null,
        },
      ],
      snapshotAt: 100,
      focusedIndex: 0,
    });

    expect(result.articles).toBe(existing);
    expect(result.updatedIds).toEqual([]);
  });

  it('builds delta reconciliation URLs stripping snapshot ceiling params while forwarding afterSnapshotAt, excludeIds, and stateIds', () => {
    const url = buildLiveArticlesRequestUrl({
      origin: 'http://localhost:4173',
      feedId: 'feed-1',
      searchParams: {
        sort: 'ranked',
        unread: '1',
        snapshotAt: '1500000',
        snapshotRevision: '7',
      },
      isDeltaRequest: true,
      deltaWatermark: 1_500_000,
      liveOnlyIds: ['live-1', 'live-2'],
      renderedStateIds: ['live-1', 'a-1', 'a-2'],
      requestedIds: ['sse-1'],
    });
    expect(url.pathname).toBe('/api/articles');
    expect(url.searchParams.get('feedId')).toBe('feed-1');
    expect(url.searchParams.get('sort')).toBe('ranked');
    expect(url.searchParams.get('unread')).toBe('1');
    expect(url.searchParams.get('snapshotAt')).toBeNull();
    expect(url.searchParams.get('snapshotRevision')).toBeNull();
    expect(url.searchParams.get('afterSnapshotAt')).toBe('1500000');
    expect(url.searchParams.get('excludeIds')).toBe('live-1,live-2');
    expect(url.searchParams.get('stateIds')).toBe('live-1,a-1,a-2');
    expect(url.searchParams.getAll('id')).toEqual(['sse-1']);

    const stateOnlyUrl = buildLiveArticlesRequestUrl({
      origin: 'http://localhost:4173',
      isDeltaRequest: true,
      deltaWatermark: null,
      renderedStateIds: ['a-1'],
    });
    expect(stateOnlyUrl.searchParams.get('stateOnly')).toBe('1');
  });
});
