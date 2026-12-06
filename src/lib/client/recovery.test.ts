import { describe, expect, it } from 'vitest';
import {
  buildRecoveryUrlSearch,
  describeRecoveryEmptyState,
  effectiveHideReason,
  mapCachedToRecoveryArticle,
  matchesActiveRecoveryFilter,
  matchesOfflineRecoveryQuery,
  parseRecoveryUrlFilters,
  projectOfflineRecovery,
  toOfflineCacheArticle,
  type RecoveryArticle,
} from './recovery';
import { resolveOfflineHideReason } from '#lib/offline/index.ts';
import { searchCachedArticles } from '#lib/search-query.ts';
import type { OfflineArticle } from '#lib/offline/types.ts';

describe('recovery client helpers', () => {
  it('parses and resets URL filters cleanly when query parameters are absent', () => {
    expect(
      parseRecoveryUrlFilters(
        new URLSearchParams(
          'reason=preference_model&feedId=feed-1&q=feed:Alpha',
        ),
      ),
    ).toEqual({
      reason: 'preference_model',
      feedId: 'feed-1',
      searchInput: 'feed:Alpha',
      appliedQuery: 'feed:Alpha',
    });

    // Navigating to /recovery without query parameters resets all filters to defaults
    expect(parseRecoveryUrlFilters(new URLSearchParams(''))).toEqual({
      reason: 'actionable',
      feedId: '',
      searchInput: '',
      appliedQuery: '',
    });

    // Invalid reason falls back to actionable
    expect(
      parseRecoveryUrlFilters(new URLSearchParams('reason=unknown')),
    ).toEqual({
      reason: 'actionable',
      feedId: '',
      searchInput: '',
      appliedQuery: '',
    });

    expect(
      buildRecoveryUrlSearch({
        reason: 'actionable',
        feedId: '',
        appliedQuery: '',
      }),
    ).toBe('');
    expect(
      buildRecoveryUrlSearch({
        reason: 'preference_model',
        feedId: 'feed-alpha',
        appliedQuery: 'category:Tech',
      }),
    ).toBe('?reason=preference_model&feedId=feed-alpha&q=category%3ATech');
  });

  it('shares hide-reason classification between live RecoveryArticle items and offline cached items', () => {
    const cases: Array<{
      live: RecoveryArticle;
      offline: OfflineArticle;
      expected:
        'preference_model' | 'manual_hide' | 'rejected' | 'hide_on_open';
    }> = [
      {
        live: {
          id: 'r-pref',
          title: 'Auto Hidden',
          url: 'https://example.com/1',
          feedTitle: 'Alpha',
          read: false,
          saved: false,
          hidden: true,
          rejected: false,
          thumbsDown: false,
          hideReason: 'preference_model',
        },
        offline: {
          id: 'r-pref',
          title: 'Auto Hidden',
          url: 'https://example.com/1',
          hidden: true,
          hide_reason: 'preference_model',
        },
        expected: 'preference_model',
      },
      {
        live: {
          id: 'r-manual-fallback',
          title: 'Manual Fallback',
          url: 'https://example.com/2',
          feedTitle: 'Alpha',
          read: false,
          saved: false,
          hidden: true,
          rejected: false,
          thumbsDown: false,
        },
        offline: {
          id: 'r-manual-fallback',
          title: 'Manual Fallback',
          url: 'https://example.com/2',
          hidden: true,
        },
        expected: 'manual_hide',
      },
      {
        live: {
          id: 'r-standalone-rejected',
          title: 'Standalone Rejected',
          url: 'https://example.com/3',
          feedTitle: 'Alpha',
          read: false,
          saved: false,
          hidden: false,
          rejected: true,
          thumbsDown: false,
          hideReason: 'preference_model',
        },
        offline: {
          id: 'r-standalone-rejected',
          title: 'Standalone Rejected',
          url: 'https://example.com/3',
          hidden: false,
          rejected: true,
          thumbs_down: false,
          hide_reason: 'preference_model',
        },
        expected: 'rejected',
      },
      {
        live: {
          id: 'r-hide-on-open',
          title: 'Hidden On Open',
          url: 'https://example.com/4',
          feedTitle: 'Alpha',
          read: true,
          saved: false,
          hidden: true,
          rejected: false,
          thumbsDown: false,
          hideReason: 'hide_on_open',
        },
        offline: {
          id: 'r-hide-on-open',
          title: 'Hidden On Open',
          url: 'https://example.com/4',
          read: true,
          hidden: true,
          hide_reason: 'hide_on_open',
        },
        expected: 'hide_on_open',
      },
    ];

    for (const { live, offline, expected } of cases) {
      expect(effectiveHideReason(live)).toBe(expected);
      expect(resolveOfflineHideReason(offline)).toBe(expected);
      expect(resolveOfflineHideReason(toOfflineCacheArticle(live))).toBe(
        expected,
      );
    }
  });

  it('explains hidden-on-open-only feeds under Actionable and preserves Load more context on refill errors', () => {
    const hiddenOnOpenFeedState = describeRecoveryEmptyState({
      nextCursor: null,
      selectedReason: 'actionable',
      selectedFeedId: 'feed-open-only',
      appliedQuery: '',
      hideOnOpenCount: 4,
    });
    expect(hiddenOnOpenFeedState).toEqual({
      heading: 'No actionable hidden or rejected articles',
      subtitle: '4 articles were hidden automatically after opening.',
      showResetFilters: true,
      showHiddenOnOpen: true,
    });

    const refillFailedState = describeRecoveryEmptyState({
      nextCursor: 'cursor-page-2',
      selectedReason: 'preference_model',
      selectedFeedId: '',
      appliedQuery: '',
      hideOnOpenCount: 0,
    });
    expect(refillFailedState).toEqual({
      heading: 'More recovery articles available',
      subtitle:
        'Load the next page to continue reviewing hidden and rejected articles.',
      showResetFilters: true,
      showHiddenOnOpen: false,
    });
  });

  it('projects offline cached articles with preserved hide_reason, scoped feed counts, and search operators', () => {
    const cached: Array<OfflineArticle & { updatedAt: number }> = [
      {
        id: 'pref-1',
        url: 'https://alpha.example/1',
        title: 'Compiler optimization notes',
        feed_id: 'feed-alpha',
        feed_title: 'Alpha Engineering',
        feed_category: 'Tech',
        feed_enabled: true,
        published_at: Date.parse('2026-05-10T00:00:00Z'),
        read: false,
        saved: false,
        hidden: true,
        thumbs_down: false,
        hide_reason: 'preference_model',
        updatedAt: 4_000,
      },
      {
        id: 'open-1',
        url: 'https://open.example/1',
        title: 'Opened daily digest item',
        feed_id: 'feed-open',
        feed_title: 'Open Reader Feed',
        feed_category: 'Tech',
        feed_enabled: true,
        published_at: Date.parse('2026-05-09T00:00:00Z'),
        read: true,
        saved: false,
        hidden: true,
        thumbs_down: false,
        hide_reason: 'hide_on_open',
        updatedAt: 3_000,
      },
      {
        id: 'manual-saved',
        url: 'https://beta.example/1',
        title: 'Saved policy memo',
        feed_id: 'feed-beta',
        feed_title: 'Beta Policy',
        feed_category: 'Policy',
        feed_enabled: false,
        published_at: Date.parse('2026-04-01T00:00:00Z'),
        read: false,
        saved: true,
        hidden: true,
        thumbs_down: false,
        hide_reason: 'manual_hide',
        updatedAt: 2_000,
      },
      {
        id: 'visible-unread',
        url: 'https://alpha.example/visible',
        title: 'Visible unread story',
        feed_id: 'feed-alpha',
        feed_title: 'Alpha Engineering',
        feed_category: 'Tech',
        feed_enabled: true,
        read: false,
        saved: true,
        hidden: false,
        thumbs_down: false,
        updatedAt: 5_000,
      },
    ];

    const actionable = projectOfflineRecovery(cached, {
      reason: 'actionable',
      feedId: '',
      appliedQuery: '',
    });
    expect(
      actionable.articles.map((a) => [a.id, effectiveHideReason(a)]),
    ).toEqual([
      ['pref-1', 'preference_model'],
      ['manual-saved', 'manual_hide'],
    ]);
    expect(actionable.reasonCounts).toEqual({
      actionable: 2,
      all: 3,
      preference_model: 1,
      manual_hide: 1,
      rejected: 0,
      hide_on_open: 1,
    });
    expect(actionable.feeds).toEqual([
      {
        id: 'feed-alpha',
        title: 'Alpha Engineering',
        enabled: true,
        count: 1,
      },
      { id: 'feed-beta', title: 'Beta Policy', enabled: false, count: 1 },
      { id: 'feed-open', title: 'Open Reader Feed', enabled: true, count: 0 },
    ]);

    // Operator queries stay constrained to hidden/rejected items and update facets
    const techOnly = projectOfflineRecovery(cached, {
      reason: 'actionable',
      feedId: '',
      appliedQuery: 'category:Tech is:unread',
    });
    expect(techOnly.articles.map((a) => a.id)).toEqual(['pref-1']);
    expect(techOnly.feeds).toEqual([
      {
        id: 'feed-alpha',
        title: 'Alpha Engineering',
        enabled: true,
        count: 1,
      },
    ]);

    const savedOnly = projectOfflineRecovery(cached, {
      reason: 'all',
      feedId: '',
      appliedQuery: 'is:saved',
    });
    expect(savedOnly.articles.map((a) => a.id)).toEqual(['manual-saved']);

    expect(toOfflineCacheArticle(actionable.articles[0]).hide_reason).toBe(
      'preference_model',
    );
  });

  it('strips HTML, folds diacritics, orders by state_changed_at, and falls back to layout feedMetadata offline', () => {
    const cached: Array<OfflineArticle & { updatedAt: number }> = [
      {
        id: 'older-state-newer-cache',
        url: 'https://gamma.example/older',
        title: 'Plain systems note',
        feed_id: 'feed-gamma',
        summary: '<p>Café&nbsp;<strong>résumé</strong> analysis</p>',
        hidden: true,
        hide_reason: 'manual_hide',
        state_changed_at: 2_000,
        updatedAt: 9_000,
      },
      {
        id: 'newer-state-older-cache',
        url: 'https://gamma.example/newer',
        title: 'Naïve distributed queue',
        feed_id: 'feed-gamma',
        content: '<div>Deep dive into <em>latte</em> &amp; throughput</div>',
        hidden: true,
        hide_reason: 'preference_model',
        state_changed_at: 8_000,
        updatedAt: 3_000,
      },
    ];

    const feedMetadata = [
      {
        id: 'feed-gamma',
        title: 'Gamma Research',
        category: 'Systems',
        url: 'https://gamma.example/rss.xml',
        enabled: true,
      },
    ];

    // Orders by state_changed_at descending rather than cache updatedAt
    const ordered = projectOfflineRecovery(
      cached,
      { reason: 'actionable', feedId: '', appliedQuery: '' },
      [],
      feedMetadata,
    );
    expect(ordered.articles.map((a) => a.id)).toEqual([
      'newer-state-older-cache',
      'older-state-newer-cache',
    ]);
    expect(ordered.articles[0].feedTitle).toBe('Gamma Research');

    // Matches HTML-wrapped accented words and layout feed category/url fallback
    const matchedHtmlAndDiacritics = projectOfflineRecovery(
      cached,
      {
        reason: 'actionable',
        feedId: '',
        appliedQuery: 'category:Systems "cafe resume"',
      },
      [],
      feedMetadata,
    );
    expect(matchedHtmlAndDiacritics.articles.map((a) => a.id)).toEqual([
      'older-state-newer-cache',
    ]);

    const matchedAccentedQuery = projectOfflineRecovery(
      cached,
      {
        reason: 'actionable',
        feedId: '',
        appliedQuery: 'from:https://gamma.example/rss.xml naive',
      },
      [],
      feedMetadata,
    );
    expect(matchedAccentedQuery.articles.map((a) => a.id)).toEqual([
      'newer-state-older-cache',
    ]);

    // Whole-word matching prevents substring false positives/negatives, ignores <script>, and prevents cross-field phrases
    const edgeCases: Array<OfflineArticle & { updatedAt: number }> = [
      {
        id: 'edge-1',
        url: 'https://gamma.example/edge-1',
        title: 'Category theory overview',
        author: 'Ada Lovelace',
        feed_id: 'feed-gamma',
        summary:
          '<script>window.secretToken = "hiddenword";</script><p> latency&mdash;budget notes </p>',
        hidden: true,
        hide_reason: 'manual_hide',
        state_changed_at: 5_000,
        updatedAt: 5_000,
      },
    ];

    expect(
      projectOfflineRecovery(edgeCases, {
        reason: 'actionable',
        feedId: '',
        appliedQuery: 'cat',
      }).articles,
    ).toHaveLength(0);
    expect(
      projectOfflineRecovery(edgeCases, {
        reason: 'actionable',
        feedId: '',
        appliedQuery: '-cat category',
      }).articles.map((a) => a.id),
    ).toEqual(['edge-1']);
    expect(
      projectOfflineRecovery(edgeCases, {
        reason: 'actionable',
        feedId: '',
        appliedQuery: 'hiddenword',
      }).articles,
    ).toHaveLength(0);
    expect(
      projectOfflineRecovery(edgeCases, {
        reason: 'actionable',
        feedId: '',
        appliedQuery: '"latency budget"',
      }).articles.map((a) => a.id),
    ).toEqual(['edge-1']);
    expect(
      projectOfflineRecovery(edgeCases, {
        reason: 'actionable',
        feedId: '',
        appliedQuery: '"overview Ada"',
      }).articles,
    ).toHaveLength(0);
  });

  it('matches #211 searchCachedArticles on null timestamps, untitled feeds, standalone rejected items, and modal query updates', () => {
    const cached: Array<OfflineArticle & { updatedAt: number }> = [
      {
        id: 'untitled-null-date',
        url: 'https://untitled.example/1',
        title: 'Kernel scheduler notes',
        feed_id: 'feed-untitled',
        feed_title: '',
        published_at: null,
        fetched_at: null,
        read: false,
        saved: false,
        hidden: true,
        hide_reason: 'preference_model',
        state_changed_at: Date.parse('2026-01-10T00:00:00Z'),
        updatedAt: Date.parse('2026-01-10T00:00:00Z'),
      },
      {
        id: 'standalone-rejected-dated',
        url: 'https://alpha.example/2',
        title: 'Async io_uring benchmarks',
        feed_id: 'feed-alpha',
        feed_title: 'Alpha Kernel',
        published_at: Date.parse('2026-05-01T00:00:00Z'),
        fetched_at: Date.parse('2026-05-01T00:00:00Z'),
        read: false,
        saved: false,
        hidden: false,
        rejected: true,
        thumbs_down: false,
        hide_reason: 'rejected',
        state_changed_at: Date.parse('2026-05-02T00:00:00Z'),
        updatedAt: Date.parse('2026-05-02T00:00:00Z'),
      },
    ];
    const feeds = [
      {
        id: 'feed-untitled',
        title: '',
        category: 'Kernel',
        url: 'https://untitled.example/rss.xml',
        enabled: true,
      },
      {
        id: 'feed-alpha',
        title: 'Alpha Kernel',
        category: 'Kernel',
        url: 'https://alpha.example/rss.xml',
        enabled: true,
      },
    ];

    // Untitled feed renders 'Unknown source' in UI but NEVER falsely matches q=Unknown or feed:unknown
    const allProjected = projectOfflineRecovery(
      cached,
      { reason: 'all', feedId: '', appliedQuery: '' },
      [],
      feeds,
    );
    expect(
      allProjected.articles.find((item) => item.id === 'untitled-null-date')
        ?.feedTitle,
    ).toBe('Unknown source');
    expect(
      projectOfflineRecovery(
        cached,
        { reason: 'all', feedId: '', appliedQuery: 'Unknown' },
        [],
        feeds,
      ).articles,
    ).toEqual([]);
    expect(
      projectOfflineRecovery(
        cached,
        { reason: 'all', feedId: '', appliedQuery: 'feed:unknown' },
        [],
        feeds,
      ).articles,
    ).toEqual([]);

    // Null published_at/fetched_at never falsely matches before: even when state_changed_at is in the past
    for (const q of [
      'before:2026-06-01',
      'after:2026-04-01',
      'is:rejected',
      'is:hidden',
      'category:Kernel is:unread',
    ]) {
      const recoveryIds = projectOfflineRecovery(
        cached,
        { reason: 'all', feedId: '', appliedQuery: q },
        [],
        feeds,
      ).articles.map((item) => item.id);
      const searchIds = searchCachedArticles(cached, {
        query: q,
        sort: 'recent',
        feeds,
        constrainToVisibleStream: false,
      }).articles.map((item) => item.id);
      expect(new Set(recoveryIds), `parity for ${q}`).toEqual(
        new Set(searchIds),
      );
    }

    // Modal update helper uses the same #211 evaluator
    const mapped = mapCachedToRecoveryArticle(
      { ...cached[0], read: true },
      new Map(feeds.map((f) => [f.id, f])),
    );
    expect(
      matchesOfflineRecoveryQuery(
        mapped,
        { feedId: '', appliedQuery: 'category:Kernel is:unread' },
        feeds,
      ),
    ).toBe(false);
    expect(
      matchesOfflineRecoveryQuery(
        mapped,
        { feedId: 'feed-untitled', appliedQuery: 'category:Kernel is:read' },
        feeds,
      ),
    ).toBe(true);

    // #163 structured operators (domain:, -feed:, title:, last-state-wins is:, and unsupported is: error reporting)
    for (const q of [
      'domain:alpha.example',
      '-domain:alpha.example',
      '-feed:"Alpha Kernel"',
      'title:scheduler',
      'is:read,unread',
      '-is:unread',
    ]) {
      const recoveryIds = projectOfflineRecovery(
        cached,
        { reason: 'all', feedId: '', appliedQuery: q },
        [],
        feeds,
      ).articles.map((item) => item.id);
      const searchIds = searchCachedArticles(cached, {
        query: q,
        sort: 'recent',
        feeds,
        constrainToVisibleStream: false,
      }).articles.map((item) => item.id);
      expect(new Set(recoveryIds), `#163 parity for ${q}`).toEqual(
        new Set(searchIds),
      );
    }

    const unsupportedState = projectOfflineRecovery(
      cached,
      { reason: 'all', feedId: '', appliedQuery: 'is:starred' },
      [],
      feeds,
    );
    expect(unsupportedState.articles).toEqual([]);
    expect(unsupportedState.errorMessage).toBe('Unsupported is:starred filter');
  });

  it('maps summary, author, externalUrl, commentsUrl, and boosted in offline helpers and scopes kind=hidden projections and empty states', () => {
    const liveItem: RecoveryArticle = {
      id: 'rec-enriched',
      feedId: 'feed-alpha',
      feedTitle: 'Alpha Kernel',
      title: 'Enriched Recovery Item',
      url: 'https://news.ycombinator.com/item?id=42',
      externalUrl: 'https://publisher.example/story',
      commentsUrl: 'https://news.ycombinator.com/item?id=42',
      author: 'Ken Thompson',
      summary: 'Bounded plain-text summary.',
      read: false,
      saved: false,
      hidden: true,
      rejected: false,
      thumbsUp: true,
      thumbsDown: false,
      boosted: true,
      hideReason: 'preference_model',
      stateChangedAt: 12_345,
    };

    const cachedPayload = toOfflineCacheArticle(liveItem);
    expect(cachedPayload).toMatchObject({
      id: 'rec-enriched',
      external_url: 'https://publisher.example/story',
      comments_url: 'https://news.ycombinator.com/item?id=42',
      author: 'Ken Thompson',
      summary: 'Bounded plain-text summary.',
      boosted: true,
      thumbs_up: true,
      hide_reason: 'preference_model',
    });

    const longHtmlSummary = `<script>alert("xss")</script><p>${'Clean excerpt token '.repeat(25)}</p>`;
    const mapped = mapCachedToRecoveryArticle({
      ...cachedPayload,
      summary: longHtmlSummary,
    });
    expect(mapped.externalUrl).toBe('https://publisher.example/story');
    expect(mapped.commentsUrl).toBe('https://news.ycombinator.com/item?id=42');
    expect(mapped.author).toBe('Ken Thompson');
    expect(mapped.boosted).toBe(true);
    expect(mapped.summary).not.toContain('alert');
    expect(mapped.summary).not.toContain('<p>');
    expect(Array.from(mapped.summary ?? '').length).toBeLessThanOrEqual(280);
    expect(mapped.summary?.endsWith('…')).toBe(true);

    // kind=hidden excludes standalone rejected items from articles and feed counts
    const mixedCached: Array<OfflineArticle & { updatedAt: number }> = [
      {
        id: 'hidden-1',
        url: 'https://alpha.example/h1',
        title: 'Hidden Story',
        feed_id: 'feed-alpha',
        feed_title: 'Alpha Kernel',
        hidden: true,
        rejected: false,
        thumbs_down: false,
        hide_reason: 'preference_model',
        state_changed_at: 2_000,
        updatedAt: 2_000,
      },
      {
        id: 'unhidden-rejected-1',
        url: 'https://alpha.example/r1',
        title: 'Standalone Rejected Story',
        feed_id: 'feed-alpha',
        feed_title: 'Alpha Kernel',
        hidden: false,
        rejected: true,
        thumbs_down: false,
        hide_reason: 'rejected',
        state_changed_at: 3_000,
        updatedAt: 3_000,
      },
    ];

    const hiddenProjected = projectOfflineRecovery(mixedCached, {
      reason: 'all',
      kind: 'hidden',
      feedId: '',
      appliedQuery: '',
    });
    expect(hiddenProjected.articles.map((a) => a.id)).toEqual(['hidden-1']);
    expect(hiddenProjected.feeds).toEqual([
      { id: 'feed-alpha', title: 'Alpha Kernel', enabled: true, count: 1 },
    ]);

    expect(
      matchesActiveRecoveryFilter(mapCachedToRecoveryArticle(mixedCached[0]), {
        reason: 'all',
        kind: 'hidden',
      }),
    ).toBe(true);
    expect(
      matchesActiveRecoveryFilter(mapCachedToRecoveryArticle(mixedCached[1]), {
        reason: 'all',
        kind: 'hidden',
      }),
    ).toBe(false);

    const hiddenEmptyState = describeRecoveryEmptyState({
      nextCursor: null,
      selectedReason: 'all',
      selectedKind: 'hidden',
      selectedFeedId: '',
      appliedQuery: '',
      hideOnOpenCount: 0,
    });
    expect(hiddenEmptyState.showResetFilters).toBe(true);
    expect(hiddenEmptyState.heading).toBe('No matching recovery articles');
  });
});
