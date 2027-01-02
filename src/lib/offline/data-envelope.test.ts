import { describe, expect, it } from 'vitest';
import * as devalue from 'devalue';
import {
  buildOfflineArticlePayload,
  buildOfflineDataEnvelope,
  flattenDevalueData,
  validateOfflineReturnPath,
} from './data-envelope';
import type { OfflineArticle } from './types';

function makeCachedArticle(
  overrides: Partial<OfflineArticle> = {},
): OfflineArticle {
  return {
    id: 'art-1',
    feed_id: 'feed-1',
    url: 'https://example.com/posts/1',
    title: 'Offline Ready Article',
    author: 'Ada',
    summary: 'Short summary',
    content: '<p>Full body</p>',
    body_origin: 'rss',
    published_at: 1_700_000_000,
    fetched_at: 1_700_000_100,
    feed_title: 'Systems Weekly',
    feed_url: 'https://example.com/feed.xml',
    feed_site_url: 'https://example.com',
    feed_category: 'Systems',
    feed_enabled: true,
    feed_open_mode: 'app',
    read: false,
    read_at: null,
    thumbs_up: false,
    boosted: false,
    thumbs_down: false,
    saved: false,
    hidden: false,
    hide_reason: null,
    rejected: false,
    ...overrides,
  };
}

describe('offline data-envelope synthesis', () => {
  it('validates offline return paths and rejects unsafe or disallowed destinations', () => {
    expect(validateOfflineReturnPath(null)).toBe('/');
    expect(validateOfflineReturnPath('/?sort=newest')).toBe('/?sort=newest');
    expect(validateOfflineReturnPath('/inbox?sort=newest')).toBe('/');
    expect(validateOfflineReturnPath('/feeds/feed%20alpha?unread=1')).toBe(
      '/feeds/feed%20alpha?unread=1',
    );
    expect(validateOfflineReturnPath('/highlights?q=focus&tag=Reading')).toBe(
      '/highlights?q=focus&tag=Reading',
    );
    expect(validateOfflineReturnPath('https://evil.example/inbox')).toBe('/');
    expect(validateOfflineReturnPath('//evil.example/inbox')).toBe('/');
    expect(validateOfflineReturnPath('/settings')).toBe('/');
    expect(validateOfflineReturnPath('/feeds/a/b')).toBe('/');
  });

  it('flattens nested objects, arrays, and edge primitives into devalue-compatible payloads', () => {
    const flattened = flattenDevalueData({
      title: 'Hello',
      repeat: 'Hello',
      count: 3,
      negZero: -0,
      notANumber: Number.NaN,
      omitted: undefined,
      items: [1, undefined, { flag: true }],
      empty: null,
    });
    expect(devalue.unflatten(flattened)).toEqual({
      title: 'Hello',
      repeat: 'Hello',
      count: 3,
      negZero: null,
      notANumber: null,
      items: [1, null, { flag: true }],
      empty: null,
    });
  });

  it('carries feed audio preferences into offline article payloads', () => {
    const preferences = {
      feed_audio_playback_rate: 1.5,
      feed_audio_skip_intro_secs: 45,
      feed_audio_skip_outro_secs: 30,
    };
    expect(
      buildOfflineArticlePayload(makeCachedArticle(preferences)),
    ).toMatchObject(preferences);
  });

  it('builds normalized offline article payloads with explicit hide and rejection flags', () => {
    const manualHidden = buildOfflineArticlePayload(
      makeCachedArticle({ hidden: true, hide_reason: 'manual_hide' }),
    );
    expect(manualHidden.explicitly_hidden).toBe(true);
    expect(manualHidden.rejected).toBe(false);

    const openHidden = buildOfflineArticlePayload(
      makeCachedArticle({
        hidden: true,
        hide_on_open: true,
        hide_reason: 'hide_on_open',
      }),
    );
    expect(openHidden.explicitly_hidden).toBe(false);

    const filterRuleHidden = buildOfflineArticlePayload(
      makeCachedArticle({
        hidden: true,
        hide_reason: 'filter_rule',
      }),
    );
    expect(filterRuleHidden.explicitly_hidden).toBe(false);
    expect(filterRuleHidden.hidden).toBe(true);
    expect(filterRuleHidden.hide_reason).toBe('filter_rule');

    const rejected = buildOfflineArticlePayload(
      makeCachedArticle({ hidden: true, thumbs_down: true }),
    );
    expect(rejected.explicitly_hidden).toBe(false);
    expect(rejected.rejected).toBe(true);
  });

  it('propagates finite feed_snoozed_until on offline article payloads and defaults missing values to null', () => {
    const snoozeUntil = 1_750_000_000_000;
    const snoozed = buildOfflineArticlePayload(
      makeCachedArticle({ feed_snoozed_until: snoozeUntil }),
    );
    expect(snoozed.feed_snoozed_until).toBe(snoozeUntil);

    const unsnoozed = buildOfflineArticlePayload(
      makeCachedArticle({ feed_snoozed_until: null }),
    );
    expect(unsnoozed.feed_snoozed_until).toBeNull();

    const legacy = buildOfflineArticlePayload(makeCachedArticle());
    expect(legacy.feed_snoozed_until).toBeNull();

    const nonFinite = buildOfflineArticlePayload(
      makeCachedArticle({ feed_snoozed_until: Number.NaN }),
    );
    expect(nonFinite.feed_snoozed_until).toBeNull();
  });

  it('propagates all five enclosure_* fields through offline article payloads and envelopes', () => {
    const withEnclosure = buildOfflineArticlePayload(
      makeCachedArticle({
        enclosure_url: 'https://cdn.example.com/episodes/ep-42.mp3',
        enclosure_type: 'audio/mpeg',
        enclosure_kind: 'audio',
        enclosure_length: 24_576_000,
        enclosure_duration_seconds: 1845,
      }),
    );
    expect(withEnclosure).toMatchObject({
      enclosure_url: 'https://cdn.example.com/episodes/ep-42.mp3',
      enclosure_type: 'audio/mpeg',
      enclosure_kind: 'audio',
      enclosure_length: 24_576_000,
      enclosure_duration_seconds: 1845,
    });

    const withoutEnclosure = buildOfflineArticlePayload(makeCachedArticle());
    expect(withoutEnclosure).toMatchObject({
      enclosure_url: null,
      enclosure_type: null,
      enclosure_kind: null,
      enclosure_length: null,
      enclosure_duration_seconds: null,
    });

    const envelope = buildOfflineDataEnvelope(
      new URL('https://reader.example.com/articles/art-enc/__data.json'),
      {
        cachedArticle: makeCachedArticle({
          id: 'art-enc',
          enclosure_url: 'https://cdn.example.com/videos/demo.mp4',
          enclosure_type: 'video/mp4',
          enclosure_kind: 'video',
          enclosure_length: 10_485_760,
          enclosure_duration_seconds: 612,
        }),
      },
    );
    expect(envelope).not.toBeNull();
    expect(
      devalue.unflatten(envelope!.nodes[1]!.data as unknown[]),
    ).toMatchObject({
      article: {
        id: 'art-enc',
        enclosure_url: 'https://cdn.example.com/videos/demo.mp4',
        enclosure_type: 'video/mp4',
        enclosure_kind: 'video',
        enclosure_length: 10_485_760,
        enclosure_duration_seconds: 612,
      },
    });
  });

  it('synthesizes authoritative offline envelopes for all supported routes and rejects unsupported ones', () => {
    const digestEnvelope = buildOfflineDataEnvelope(
      new URL(
        'https://reader.example.com/digest/__data.json?days=3&feedId=feed-eng&x-sveltekit-invalidated=11',
      ),
      {
        userId: 'reader',
        articleOpenMode: 'reader',
        layoutSummary: {
          totalFeeds: 7,
          pausedFeeds: 2,
          feedCategories: ['Systems', 'Tech'],
        },
      },
    );
    expect(digestEnvelope).not.toBeNull();
    const digestLayout = devalue.unflatten(
      digestEnvelope!.nodes[0]!.data as unknown[],
    ) as Record<string, unknown>;
    expect(digestLayout).toEqual({
      feeds: [],
      totalFeeds: 7,
      pausedFeeds: 2,
      feedCategories: ['Systems', 'Tech'],
      pinnedSearches: [],
      savedSearches: [],
      userId: 'reader',
      globalSettings: { articleOpenMode: 'reader', hideOnOpen: false },
      offlineFallback: true,
    });
    expect('sessionId' in digestLayout).toBe(false);

    const streamDefaultsEnvelope = buildOfflineDataEnvelope(
      new URL(
        'https://reader.example.com/__data.json?x-sveltekit-invalidated=11',
      ),
      {
        userId: 'reader',
        articleOpenMode: 'reader',
        hideOnOpen: true,
        defaultArticleSort: 'newest',
        defaultFeedFilter: 'unread',
        layoutSummary: {
          totalFeeds: 4,
          pausedFeeds: 1,
          feedCategories: ['Engineering', 'News'],
        },
      },
    );
    const streamDefaultsLayout = devalue.unflatten(
      streamDefaultsEnvelope!.nodes[0]!.data as unknown[],
    ) as Record<string, unknown>;
    expect(streamDefaultsLayout).toEqual({
      feeds: [],
      totalFeeds: 4,
      pausedFeeds: 1,
      feedCategories: ['Engineering', 'News'],
      pinnedSearches: [],
      savedSearches: [],
      userId: 'reader',
      globalSettings: {
        articleOpenMode: 'reader',
        hideOnOpen: true,
        defaultArticleSort: 'newest',
        defaultFeedFilter: 'unread',
      },
      offlineFallback: true,
    });
    expect('sessionId' in streamDefaultsLayout).toBe(false);
    expect(
      devalue.unflatten(digestEnvelope!.nodes[1]!.data as unknown[]),
    ).toEqual({
      windowDays: 3,
      category: null,
      feedId: 'feed-eng',
      offlineFallback: true,
    });

    const recoveryEnvelope = buildOfflineDataEnvelope(
      new URL(
        'https://reader.example.com/recovery/__data.json?x-sveltekit-invalidated=11',
      ),
      { userId: 'reader' },
    );
    expect(recoveryEnvelope).not.toBeNull();
    expect(recoveryEnvelope!.nodes[0]).not.toBeNull();
    expect(recoveryEnvelope!.nodes[1]).toBeNull();

    const recoverySkipped = buildOfflineDataEnvelope(
      new URL(
        'https://reader.example.com/recovery/__data.json?x-sveltekit-invalidated=10',
      ),
      { userId: 'reader' },
    );
    expect(recoverySkipped!.nodes[1]).toEqual({ type: 'skip' });

    const savedEnvelope = buildOfflineDataEnvelope(
      new URL('https://reader.example.com/saved/__data.json'),
      { defaultArticleSort: 'oldest' },
    );
    const savedData = devalue.unflatten(
      savedEnvelope!.nodes[1]!.data as unknown[],
    ) as Record<string, unknown>;
    expect(savedData).toEqual({
      category: '',
      sort: 'newest',
      articles: [],
      page: 1,
      totalPages: 1,
      totalArticles: 0,
      initialHasMore: false,
      snapshotAt: 0,
      offlineFallback: true,
    });
    expect('snapshotRevision' in savedData).toBe(false);

    const searchEnvelope = buildOfflineDataEnvelope(
      new URL('https://reader.example.com/search/__data.json'),
      { userId: 'reader' },
    );
    expect(
      devalue.unflatten(searchEnvelope!.nodes[1]!.data as unknown[]),
    ).toEqual({
      savedSearches: [],
      offlineFallback: true,
    });

    const feedsEnvelope = buildOfflineDataEnvelope(
      new URL('https://reader.example.com/feeds/__data.json'),
      { scope: 'reader-scope' },
    );
    expect(
      devalue.unflatten(feedsEnvelope!.nodes[1]!.data as unknown[]),
    ).toEqual({
      feeds: [],
      userId: 'reader-scope',
      initialSubscribeUrl: '',
      offlineFallback: true,
    });

    const highlightsEnvelope = buildOfflineDataEnvelope(
      new URL(
        'https://reader.example.com/highlights/__data.json?q=%20focus%20&feedId=feed-1&tag=Deep%20%20Work',
      ),
      { scope: 'reader-scope' },
    );
    expect(highlightsEnvelope).not.toBeNull();
    expect(
      devalue.unflatten(highlightsEnvelope!.nodes[1]!.data as unknown[]),
    ).toEqual({
      highlights: [],
      total: 0,
      hasMore: false,
      nextCursor: null,
      filters: { q: 'focus', feedId: 'feed-1', tag: 'Deep Work' },
      feeds: [],
      tags: [],
      offlineFallback: true,
    });

    const feedDetailDefaultEnvelope = buildOfflineDataEnvelope(
      new URL('https://reader.example.com/feeds/feed-1/__data.json'),
      {
        defaultArticleSort: 'oldest',
        defaultFeedFilter: 'unread',
      },
    );
    expect(
      devalue.unflatten(feedDetailDefaultEnvelope!.nodes[1]!.data as unknown[]),
    ).toMatchObject({
      feedId: 'feed-1',
      unreadOnly: true,
      sort: 'oldest',
      snapshotAt: 0,
      offlineFallback: true,
    });

    const feedDetailFalseEnvelope = buildOfflineDataEnvelope(
      new URL(
        'https://reader.example.com/feeds/feed-1/__data.json?unread=false',
      ),
      { defaultFeedFilter: 'unread' },
    );
    expect(
      devalue.unflatten(feedDetailFalseEnvelope!.nodes[1]!.data as unknown[]),
    ).toMatchObject({
      unreadOnly: false,
    });

    const feedDetailTrueEnvelope = buildOfflineDataEnvelope(
      new URL(
        'https://reader.example.com/feeds/feed-1/__data.json?unread=true',
      ),
      { defaultFeedFilter: 'all' },
    );
    expect(
      devalue.unflatten(feedDetailTrueEnvelope!.nodes[1]!.data as unknown[]),
    ).toMatchObject({
      unreadOnly: true,
    });

    const articleEnvelope = buildOfflineDataEnvelope(
      new URL(
        'https://reader.example.com/articles/art-1/__data.json?from=%2F%3Fsort%3Dnewest&mode=archive',
      ),
      { cachedArticle: makeCachedArticle({ id: 'art-1' }) },
    );
    expect(articleEnvelope).not.toBeNull();
    expect(
      devalue.unflatten(articleEnvelope!.nodes[1]!.data as unknown[]),
    ).toMatchObject({
      effectiveMode: 'app',
      neighbors: { previous: null, next: null },
      returnPath: '/?sort=newest',
      archiveFailed: true,
      markedReadOnOpen: false,
      crawlStatus: 'idle',
      offlineFallback: true,
      article: {
        id: 'art-1',
        title: 'Offline Ready Article',
      },
    });

    expect(
      buildOfflineDataEnvelope(
        new URL('https://reader.example.com/settings/__data.json'),
      ),
    ).toBeNull();
    expect(
      buildOfflineDataEnvelope(
        new URL('https://reader.example.com/articles/art-1/__data.json'),
      ),
    ).toBeNull();
    expect(
      buildOfflineDataEnvelope(
        new URL('https://reader.example.com/articles/art-1/__data.json'),
        { cachedArticle: makeCachedArticle({ id: 'art-2' }) },
      ),
    ).toBeNull();
  });

  it('forwards user_tags in buildOfflineArticlePayload and offline article envelopes, defaulting to [] when absent', () => {
    const withTags = buildOfflineArticlePayload(
      makeCachedArticle({ user_tags: ['rust', 'deep-dive'] }),
    );
    expect(withTags.user_tags).toEqual(['rust', 'deep-dive']);

    const withoutTags = buildOfflineArticlePayload(makeCachedArticle());
    expect(withoutTags.user_tags).toEqual([]);

    const envelope = buildOfflineDataEnvelope(
      new URL('https://reader.example.com/articles/art-tagged/__data.json'),
      {
        cachedArticle: makeCachedArticle({
          id: 'art-tagged',
          user_tags: ['systems', 'offline'],
        }),
      },
    );
    expect(envelope).not.toBeNull();
    expect(
      devalue.unflatten(envelope!.nodes[1]!.data as unknown[]),
    ).toMatchObject({
      article: {
        id: 'art-tagged',
        user_tags: ['systems', 'offline'],
      },
    });
  });

  it('propagates finite snoozed_until, allows /snoozed return paths, and synthesizes /snoozed offline fallback envelopes', () => {
    const snoozeUntil = 1_750_000_000_000;
    expect(
      buildOfflineArticlePayload(
        makeCachedArticle({ snoozed_until: snoozeUntil }),
      ).snoozed_until,
    ).toBe(snoozeUntil);
    expect(
      buildOfflineArticlePayload(makeCachedArticle({ snoozed_until: null }))
        .snoozed_until,
    ).toBeNull();
    expect(
      buildOfflineArticlePayload(makeCachedArticle()).snoozed_until,
    ).toBeNull();
    expect(
      buildOfflineArticlePayload(
        makeCachedArticle({ snoozed_until: Number.NaN }),
      ).snoozed_until,
    ).toBeNull();

    expect(validateOfflineReturnPath('/snoozed')).toBe('/snoozed');

    const snoozedEnvelope = buildOfflineDataEnvelope(
      new URL('https://reader.example.com/snoozed/__data.json'),
      { userId: 'reader' },
    );
    expect(snoozedEnvelope).not.toBeNull();
    expect(
      devalue.unflatten(snoozedEnvelope!.nodes[1]!.data as unknown[]),
    ).toMatchObject({
      articles: [],
      total: 0,
      offlineFallback: true,
    });
  });

  it('maps note and note_updated_at in buildOfflineArticlePayload and omits them when undefined', () => {
    const withNote = buildOfflineArticlePayload(
      makeCachedArticle({
        note: 'Offline takeaway',
        note_updated_at: '2026-05-10T12:00:00.000Z',
      }),
    );
    expect(withNote.note).toBe('Offline takeaway');
    expect(withNote.note_updated_at).toBe('2026-05-10T12:00:00.000Z');

    const withClearedNote = buildOfflineArticlePayload(
      makeCachedArticle({
        note: '',
        note_updated_at: null,
      }),
    );
    expect(withClearedNote.note).toBe('');
    expect(withClearedNote.note_updated_at).toBeNull();

    const legacyWithoutNote = buildOfflineArticlePayload(makeCachedArticle());
    expect('note' in legacyWithoutNote).toBe(false);
    expect('note_updated_at' in legacyWithoutNote).toBe(false);
  });

  it('resolves per-feed default_sort on /feeds/[id] synthetic envelopes and honors explicit ?sort= overrides', () => {
    const layoutSummary = {
      totalFeeds: 3,
      pausedFeeds: 0,
      feedCategories: ['Tech'],
      feeds: [
        {
          id: 'feed-oldest',
          title: 'Chronological Feed',
          icon_url: null,
          category: 'Tech',
          unread_count: 2,
          default_sort: 'oldest' as const,
        },
        {
          id: 'feed-null',
          title: 'Global Default Feed',
          icon_url: null,
          category: 'Tech',
          unread_count: 1,
          default_sort: null,
        },
        {
          id: 'feed-invalid',
          title: 'Invalid Sort Feed',
          icon_url: null,
          category: 'Tech',
          unread_count: 0,
          default_sort: 'unknown' as never,
        },
      ],
    };

    // Uses per-feed default_sort even when layoutNode is omitted (x-sveltekit-invalidated=01).
    const feedOldestEnvelope = buildOfflineDataEnvelope(
      new URL(
        'https://reader.example.com/feeds/feed-oldest/__data.json?x-sveltekit-invalidated=01',
      ),
      {
        defaultArticleSort: 'newest',
        layoutSummary,
      },
    );
    expect(feedOldestEnvelope!.nodes[0]).toBeNull();
    expect(
      devalue.unflatten(feedOldestEnvelope!.nodes[1]!.data as unknown[]),
    ).toMatchObject({
      sort: 'oldest',
      feed: {
        id: 'feed-oldest',
        default_sort: 'oldest',
      },
    });

    // Explicit ?sort= overrides per-feed default_sort while preserving feed.default_sort.
    const explicitOverrideEnvelope = buildOfflineDataEnvelope(
      new URL(
        'https://reader.example.com/feeds/feed-oldest/__data.json?sort=ranked',
      ),
      {
        defaultArticleSort: 'newest',
        layoutSummary,
      },
    );
    expect(
      devalue.unflatten(explicitOverrideEnvelope!.nodes[1]!.data as unknown[]),
    ).toMatchObject({
      sort: 'ranked',
      feed: {
        id: 'feed-oldest',
        default_sort: 'oldest',
      },
    });

    // Null or invalid per-feed default_sort falls back to global defaultArticleSort.
    const feedNullEnvelope = buildOfflineDataEnvelope(
      new URL('https://reader.example.com/feeds/feed-null/__data.json'),
      {
        defaultArticleSort: 'newest',
        layoutSummary,
      },
    );
    expect(
      devalue.unflatten(feedNullEnvelope!.nodes[1]!.data as unknown[]),
    ).toMatchObject({
      sort: 'newest',
      feed: {
        id: 'feed-null',
        default_sort: null,
      },
    });

    const feedInvalidEnvelope = buildOfflineDataEnvelope(
      new URL('https://reader.example.com/feeds/feed-invalid/__data.json'),
      {
        defaultArticleSort: 'newest',
        layoutSummary,
      },
    );
    expect(
      devalue.unflatten(feedInvalidEnvelope!.nodes[1]!.data as unknown[]),
    ).toMatchObject({
      sort: 'newest',
      feed: {
        id: 'feed-invalid',
        default_sort: null,
      },
    });
  });

  it('encodes normalized keywordSpotlights in synthetic layout globalSettings from options or layoutSummary and preserves explicit empty arrays', () => {
    const withOptions = buildOfflineDataEnvelope(
      new URL(
        'https://reader.example.com/__data.json?x-sveltekit-invalidated=11',
      ),
      {
        userId: 'reader',
        articleOpenMode: 'reader',
        hideOnOpen: true,
        defaultArticleSort: 'newest',
        defaultFeedFilter: 'unread',
        keywordSpotlights: [' local-first ', 'SQLite', 'sqlite', 'x'],
        layoutSummary: {
          totalFeeds: 4,
          pausedFeeds: 1,
          feedCategories: ['Engineering', 'News'],
          globalSettings: {
            articleOpenMode: 'reader',
            hideOnOpen: true,
            keywordSpotlights: ['IgnoredFallback'],
          },
        },
      },
    );
    expect(devalue.unflatten(withOptions!.nodes[0]!.data as unknown[])).toEqual(
      {
        feeds: [],
        totalFeeds: 4,
        pausedFeeds: 1,
        feedCategories: ['Engineering', 'News'],
        pinnedSearches: [],
        savedSearches: [],
        userId: 'reader',
        globalSettings: {
          articleOpenMode: 'reader',
          hideOnOpen: true,
          defaultArticleSort: 'newest',
          defaultFeedFilter: 'unread',
          keywordSpotlights: ['local-first', 'SQLite'],
        },
        offlineFallback: true,
      },
    );

    const clearedExplicitly = buildOfflineDataEnvelope(
      new URL(
        'https://reader.example.com/__data.json?x-sveltekit-invalidated=11',
      ),
      {
        userId: 'reader',
        articleOpenMode: 'app',
        hideOnOpen: false,
        keywordSpotlights: [],
        layoutSummary: {
          totalFeeds: 2,
          pausedFeeds: 0,
          feedCategories: ['Tech'],
          globalSettings: {
            articleOpenMode: 'app',
            hideOnOpen: false,
            keywordSpotlights: ['StaleTerm'],
          },
        },
      },
    );
    expect(
      devalue.unflatten(clearedExplicitly!.nodes[0]!.data as unknown[]),
    ).toEqual({
      feeds: [],
      totalFeeds: 2,
      pausedFeeds: 0,
      feedCategories: ['Tech'],
      pinnedSearches: [],
      savedSearches: [],
      userId: 'reader',
      globalSettings: {
        articleOpenMode: 'app',
        hideOnOpen: false,
        keywordSpotlights: [],
      },
      offlineFallback: true,
    });

    const fromSummary = buildOfflineDataEnvelope(
      new URL(
        'https://reader.example.com/saved/__data.json?x-sveltekit-invalidated=11',
      ),
      {
        userId: 'reader',
        layoutSummary: {
          totalFeeds: 1,
          pausedFeeds: 0,
          feedCategories: ['AI'],
          globalSettings: {
            articleOpenMode: 'app',
            hideOnOpen: false,
            keywordSpotlights: ['SvelteKit', 'sveltekit'],
          },
        },
      },
    );
    expect(
      devalue.unflatten(fromSummary!.nodes[0]!.data as unknown[]),
    ).toMatchObject({
      feedCategories: ['AI'],
      globalSettings: {
        articleOpenMode: 'app',
        hideOnOpen: false,
        keywordSpotlights: ['SvelteKit'],
      },
      offlineFallback: true,
    });
  });
});
