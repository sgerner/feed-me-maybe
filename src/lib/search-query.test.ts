import { describe, expect, it } from 'vitest';
import {
  applyMatchCountDelta,
  buildPinnedSearchHref,
  buildPinnedSearchQuery,
  buildSearchQuery,
  buildUnreadSearchQuery,
  canonicalizeSearchQuery,
  findActiveSavedSearchId,
  formatCategorySearchToken,
  isSavedSearchLoaded,
  isUnreadOnlyStream,
  parseSearchQuery,
  resolveSearchSort,
  searchCachedArticles,
  SearchQueryError,
  shouldRemoveArticleFromStream,
  shouldRemoveOfflineUpdatedArticle,
  splitPrimaryStateFilter,
  type CachedSearchableArticle,
  type SavedSearchQueryTarget,
} from './search-query';

describe('unread removal rules across streams', () => {
  it('derives unread-only mode from unreadOnly prop, feed unread params, or /inbox while excluding mixed, saved, and boost views', () => {
    expect(isUnreadOnlyStream({ pathname: '/inbox' })).toBe(true);
    expect(
      isUnreadOnlyStream({
        pathname: '/feeds/feed-1',
        loadMoreSearchParams: { unread: '1' },
      }),
    ).toBe(true);
    expect(
      isUnreadOnlyStream({
        pathname: '/search',
        unreadOnly: true,
      }),
    ).toBe(true);

    // Mixed, saved, and boost-review views keep read cards mounted
    expect(isUnreadOnlyStream({ pathname: '/' })).toBe(false);
    expect(
      isUnreadOnlyStream({
        pathname: '/feeds/feed-1',
        loadMoreSearchParams: {},
      }),
    ).toBe(false);
    expect(
      isUnreadOnlyStream({
        pathname: '/saved',
        savedOnly: true,
        unreadOnly: true,
      }),
    ).toBe(false);
    expect(
      isUnreadOnlyStream({
        pathname: '/feeds/feed-1',
        unreadOnly: true,
        loadMoreSearchParams: { unread: '1' },
        feedbackMode: 'boost',
      }),
    ).toBe(false);
  });

  it('removes newly read cards in unread-only views and preserves read cards in mixed and saved streams', () => {
    expect(shouldRemoveArticleFromStream('read', { unreadOnly: true })).toBe(
      true,
    );
    expect(shouldRemoveArticleFromStream('unread', { unreadOnly: true })).toBe(
      false,
    );
    expect(shouldRemoveArticleFromStream('read', { unreadOnly: false })).toBe(
      false,
    );
    expect(
      shouldRemoveArticleFromStream('read', {
        unreadOnly: true,
        savedOnly: true,
      }),
    ).toBe(false);
    expect(shouldRemoveArticleFromStream('unsave', { savedOnly: true })).toBe(
      true,
    );
    expect(shouldRemoveArticleFromStream('hide', { unreadOnly: false })).toBe(
      true,
    );
    expect(
      shouldRemoveArticleFromStream('thumbs_down', { unreadOnly: false }),
    ).toBe(true);
  });

  it('handles offline article update removal across unread, mixed, and saved views', () => {
    expect(
      shouldRemoveOfflineUpdatedArticle(
        { read: true, saved: false, hidden: false, thumbs_down: false },
        { unreadOnly: true, savedOnly: false },
      ),
    ).toBe(true);

    expect(
      shouldRemoveOfflineUpdatedArticle(
        { read: true, saved: false, hidden: false, thumbs_down: false },
        { unreadOnly: false, savedOnly: false },
      ),
    ).toBe(false);

    expect(
      shouldRemoveOfflineUpdatedArticle(
        { read: true, saved: true, hidden: false, thumbs_down: false },
        { unreadOnly: false, savedOnly: true },
      ),
    ).toBe(false);

    expect(
      shouldRemoveOfflineUpdatedArticle(
        { read: true, saved: false, hidden: false, thumbs_down: false },
        { unreadOnly: false, savedOnly: true },
      ),
    ).toBe(true);
  });
});

describe('single is: state token handling', () => {
  it('strips duplicate unquoted is: tokens while preserving quoted phrases', () => {
    expect(splitPrimaryStateFilter('quantum is:unread is:read')).toEqual({
      textQuery: 'quantum',
      primaryFilter: 'unread',
    });
    expect(splitPrimaryStateFilter('is:SAVED quantum is:unread')).toEqual({
      textQuery: 'quantum',
      primaryFilter: 'saved',
    });
    expect(splitPrimaryStateFilter('quantum "is:unread"')).toEqual({
      textQuery: 'quantum "is:unread"',
      primaryFilter: 'all',
    });

    expect(canonicalizeSearchQuery('is:UNREAD quantum is:saved')).toBe(
      'quantum is:unread',
    );
    expect(buildSearchQuery('quantum is:saved is:read', 'unread')).toBe(
      'quantum is:unread',
    );
    expect(buildSearchQuery('quantum is:unread is:read', 'all')).toBe(
      'quantum is:unread',
    );
    expect(buildSearchQuery('quantum "is:saved"', 'unread')).toBe(
      'quantum "is:saved" is:unread',
    );
  });
});

describe('pinned saved search links and active search matching', () => {
  it('builds is:unread links for unscoped pinned searches and preserves explicit state operators', () => {
    expect(buildPinnedSearchQuery('quantum')).toBe('quantum is:unread');
    expect(buildPinnedSearchHref({ query: 'quantum', sort: 'relevance' })).toBe(
      '/search?q=quantum+is%3Aunread&sort=relevance',
    );

    expect(
      buildPinnedSearchHref({ query: 'quantum is:unread', sort: 'recent' }),
    ).toBe('/search?q=quantum+is%3Aunread&sort=recent');
    expect(
      buildPinnedSearchHref({ query: 'quantum is:saved', sort: 'relevance' }),
    ).toBe('/search?q=quantum+is%3Asaved&sort=relevance');
    expect(
      buildPinnedSearchHref({ query: 'quantum is:read', sort: 'recent' }),
    ).toBe('/search?q=quantum+is%3Aread&sort=recent');
    expect(
      buildPinnedSearchHref({ query: 'quantum is:hidden', sort: 'relevance' }),
    ).toBe('/search?q=quantum+is%3Ahidden&sort=relevance');
    expect(
      buildPinnedSearchHref({
        query: 'quantum is:rejected',
        sort: 'relevance',
      }),
    ).toBe('/search?q=quantum+is%3Arejected&sort=relevance');
    expect(buildPinnedSearchQuery('quantum "is:saved"')).toBe(
      'quantum "is:saved" is:unread',
    );
    expect(buildPinnedSearchQuery('quantum is:unread,saved')).toBe(
      'quantum is:unread,saved',
    );
  });

  it('matches unscoped saved searches on both Unread and Everything while giving precedence to exact canonical matches', () => {
    const unscoped: SavedSearchQueryTarget = {
      id: 'search-all',
      query: 'quantum',
      sort: 'relevance',
    };
    const explicitUnread: SavedSearchQueryTarget = {
      id: 'search-unread',
      query: 'quantum is:unread',
      sort: 'relevance',
    };
    const explicitSaved: SavedSearchQueryTarget = {
      id: 'search-saved',
      query: 'quantum is:saved',
      sort: 'relevance',
    };

    // Single unscoped saved search stays active across both Unread and Everything, but not Saved/Read
    expect(
      findActiveSavedSearchId([unscoped], {
        query: 'quantum is:unread',
        sort: 'relevance',
      }),
    ).toBe('search-all');
    expect(
      findActiveSavedSearchId([unscoped], {
        query: 'quantum',
        sort: 'relevance',
      }),
    ).toBe('search-all');
    expect(
      findActiveSavedSearchId([unscoped], {
        query: 'quantum is:saved',
        sort: 'relevance',
      }),
    ).toBeNull();
    expect(
      isSavedSearchLoaded(unscoped, {
        query: 'quantum is:unread',
        sort: 'relevance',
      }),
    ).toBe(true);

    // When two saved searches share query text, exact canonical match wins regardless of order
    const orderedUnscopedFirst = [unscoped, explicitUnread, explicitSaved];
    const orderedExplicitFirst = [explicitUnread, unscoped, explicitSaved];

    expect(
      findActiveSavedSearchId(orderedUnscopedFirst, {
        query: 'quantum is:unread',
        sort: 'relevance',
      }),
    ).toBe('search-unread');
    expect(
      findActiveSavedSearchId(orderedExplicitFirst, {
        query: 'quantum',
        sort: 'relevance',
      }),
    ).toBe('search-all');
    expect(
      isSavedSearchLoaded(
        unscoped,
        { query: 'quantum is:unread', sort: 'relevance' },
        orderedUnscopedFirst,
      ),
    ).toBe(false);
    expect(
      isSavedSearchLoaded(
        explicitUnread,
        { query: 'quantum is:unread', sort: 'relevance' },
        orderedUnscopedFirst,
      ),
    ).toBe(true);

    // Filter-only unscoped saved search resolves sort to recent even if URL omits sort
    const categoryMonitor: SavedSearchQueryTarget = {
      id: 'cat-science',
      query: 'category:science',
      sort: 'recent',
    };
    expect(
      findActiveSavedSearchId([categoryMonitor], {
        query: 'category:science is:unread',
        sort: null,
      }),
    ).toBe('cat-science');
  });
});

describe('category unread search scoping and match count deltas', () => {
  it('formats category operators and escapes inner double quotes as ""', () => {
    expect(formatCategorySearchToken('')).toBe('');
    expect(formatCategorySearchToken('science')).toBe('category:science');
    expect(formatCategorySearchToken('Machine Learning')).toBe(
      'category:"Machine Learning"',
    );
    expect(formatCategorySearchToken('Sci "Fi" Lab')).toBe(
      'category:"Sci ""Fi"" Lab"',
    );

    expect(buildUnreadSearchQuery('')).toBe('is:unread');
    expect(buildUnreadSearchQuery('science')).toBe(
      'category:science is:unread',
    );
    expect(buildUnreadSearchQuery('Sci "Fi" Lab')).toBe(
      'category:"Sci ""Fi"" Lab" is:unread',
    );
  });

  it('applies triage and undo count deltas without dropping below zero', () => {
    let total = 3;
    total = applyMatchCountDelta(total, -1);
    expect(total).toBe(2);

    // Undo restores count
    total = applyMatchCountDelta(total, 1);
    expect(total).toBe(3);

    // Clamps at 0
    expect(applyMatchCountDelta(0, -1)).toBe(0);
    expect(applyMatchCountDelta(1, -5)).toBe(0);
  });
});

describe('offline search evaluator and parser edge cases', () => {
  it('rejects empty comma state lists and resolves sort consistently', () => {
    expect(() => parseSearchQuery('is:,,,')).toThrow(SearchQueryError);

    const filterOnly = parseSearchQuery('is:unread');
    expect(resolveSearchSort(filterOnly)).toBe('recent');
    expect(resolveSearchSort(filterOnly, 'relevance')).toBe('recent');

    const withTerms = parseSearchQuery('quantum is:unread');
    expect(resolveSearchSort(withTerms)).toBe('relevance');
    expect(resolveSearchSort(withTerms, 'recent')).toBe('recent');
  });

  it('evaluates searchCachedArticles with field weights, visibility rules, and feed metadata fallback', () => {
    const articles: CachedSearchableArticle[] = [
      {
        id: 'title-hit',
        url: 'https://example.com/1',
        title: 'Quantum compiler design',
        summary: '<p>Overview</p>',
        feed_id: 'f1',
        published_at: 1_000,
        read: false,
        saved: false,
        hidden: false,
      },
      {
        id: 'content-hit',
        url: 'https://example.com/2',
        title: 'Weekly digest',
        content: '<p>Includes quantum notes &mdash; brief mention.</p>',
        feed_id: 'f1',
        published_at: 5_000,
        read: false,
        saved: false,
        hidden: false,
      },
      {
        id: 'hidden-hit',
        url: 'https://example.com/3',
        title: 'Quantum hidden item',
        feed_id: 'f1',
        published_at: 9_000,
        read: false,
        saved: false,
        hidden: true,
      },
    ];
    const feeds = [
      { id: 'f1', title: 'Systems Lab', category: 'Research', enabled: true },
    ];

    const relevanceResult = searchCachedArticles(articles, {
      query: 'quantum category:Research',
      sort: 'relevance',
      feeds,
    });
    expect(relevanceResult.sort).toBe('relevance');
    expect(relevanceResult.articles.map((a) => a.id)).toEqual([
      'title-hit',
      'content-hit',
    ]);

    const hiddenResult = searchCachedArticles(articles, {
      query: 'quantum is:hidden',
      feeds,
    });
    expect(hiddenResult.articles.map((a) => a.id)).toEqual(['hidden-hit']);
  });

  it('enforces #211 parity for null-timestamp date filters, constrainToVisibleStream, standalone/combined negations, OR groups, HTML entities, and paused feeds', () => {
    const articles: CachedSearchableArticle[] = [
      {
        id: 'null-dates-hidden',
        url: 'https://example.com/null-dates',
        title: 'Café &amp; compiler telemetry',
        author: '<b>Grace</b> Hopper',
        summary: '<script>evil("secret")</script><p>Zero-copy pipeline</p>',
        categories: '["Compilers","Telemetry"]',
        feed_id: 'feed-paused',
        published_at: null,
        fetched_at: null,
        read: false,
        saved: false,
        hidden: true,
      },
      {
        id: 'dated-rejected',
        url: 'https://example.com/dated-rejected',
        title: 'Distributed consensus notes',
        summary: '<style>.x{content:"secret"}</style><p>Raft &mdash; Paxos</p>',
        feed_id: 'feed-active',
        published_at: Date.parse('2026-05-15T00:00:00Z'),
        fetched_at: Date.parse('2026-05-15T01:00:00Z'),
        read: true,
        saved: false,
        hidden: false,
        rejected: true,
        thumbs_down: false,
      },
      {
        id: 'dated-saved-hidden',
        url: 'https://example.com/dated-saved',
        title: 'Saved kernel trace',
        feed_id: 'feed-paused',
        published_at: null,
        fetched_at: Date.parse('2026-04-10T00:00:00Z'),
        read: false,
        saved: true,
        hidden: true,
      },
    ];
    const feeds = [
      {
        id: 'feed-active',
        title: 'Consensus Weekly',
        category: 'Distributed Systems',
        url: 'https://consensus.example/rss.xml',
        site_url: 'https://consensus.example',
        enabled: true,
      },
      {
        id: 'feed-paused',
        title: 'Paused Kernel Lab',
        category: 'Kernel',
        url: 'https://kernel.example/rss.xml',
        site_url: 'https://kernel.example',
        enabled: false,
      },
    ];

    // Null published_at + fetched_at NEVER falsely matches before: or after:
    expect(
      searchCachedArticles(articles, {
        query: 'before:2026-06-01',
        feeds,
        constrainToVisibleStream: false,
      }).articles.map((a) => a.id),
    ).toEqual(['dated-rejected', 'dated-saved-hidden']);

    expect(
      searchCachedArticles(articles, {
        query: 'after:2026-05-01',
        feeds,
        constrainToVisibleStream: false,
      }).articles.map((a) => a.id),
    ).toEqual(['dated-rejected']);

    // Visible stream (/search default) hides paused/hidden/rejected items unless scoped, whereas recovery (constrainToVisibleStream: false) includes them
    expect(
      searchCachedArticles(articles, {
        query: 'cafe OR raft',
        feeds,
      }).articles,
    ).toEqual([]);
    expect(
      searchCachedArticles(articles, {
        query: '(cafe OR "raft paxos") -secret',
        sort: 'recent',
        feeds,
        constrainToVisibleStream: false,
      }).articles.map((a) => a.id),
    ).toEqual(['dated-rejected', 'null-dates-hidden']);

    // Standalone negation and multi-value is: operators (AND semantics across comma-separated states)
    expect(
      searchCachedArticles(articles, {
        query: 'NOT consensus is:unread,saved',
        feeds,
        constrainToVisibleStream: false,
      }).articles.map((a) => a.id),
    ).toEqual(['dated-saved-hidden']);

    expect(
      searchCachedArticles(articles, {
        query: 'NOT consensus is:unread',
        sort: 'recent',
        feeds,
        constrainToVisibleStream: false,
      }).articles.map((a) => a.id),
    ).toEqual(['dated-saved-hidden', 'null-dates-hidden']);

    expect(
      searchCachedArticles(articles, {
        query: 'is:rejected',
        feeds,
      }).articles.map((a) => a.id),
    ).toEqual(['dated-rejected']);
  });
});
