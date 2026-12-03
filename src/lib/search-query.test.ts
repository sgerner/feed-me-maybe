import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  applyMatchCountDelta,
  buildPinnedSearchHref,
  buildPinnedSearchQuery,
  buildSearchQuery,
  buildUnreadSearchQuery,
  canonicalizeSearchQuery,
  extractCategorySearchFilter,
  findActiveSavedSearchId,
  findActiveTokenBounds,
  formatCategorySearchToken,
  getSearchOperatorSuggestions,
  isSavedSearchLoaded,
  isUnreadOnlyStream,
  parseSearchQuery,
  renameCategoryInSearchQuery,
  resolveSearchSort,
  searchCachedArticles,
  SearchQueryError,
  setQueryStateFilter,
  shouldRemoveArticleFromStream,
  shouldRemoveOfflineUpdatedArticle,
  splitPrimaryStateFilter,
  splitSearchStateFilters,
  streamIncludesHiddenOrRejectedSearch,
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

    expect(
      shouldRemoveOfflineUpdatedArticle(
        { read: true, saved: false, hidden: true, thumbs_down: false },
        { unreadOnly: false, savedOnly: false, allowHidden: true },
      ),
    ).toBe(false);
  });

  it('detects unquoted is:hidden and is:rejected search tokens while ignoring quoted phrases', () => {
    expect(streamIncludesHiddenOrRejectedSearch('rust is:hidden')).toBe(true);
    expect(streamIncludesHiddenOrRejectedSearch('rust is:REJECTED')).toBe(true);
    expect(streamIncludesHiddenOrRejectedSearch('rust is:unread,hidden')).toBe(
      true,
    );
    expect(streamIncludesHiddenOrRejectedSearch('rust "is:hidden"')).toBe(
      false,
    );
    expect(streamIncludesHiddenOrRejectedSearch('rust is:unread')).toBe(false);
  });
});

describe('single is: state token handling', () => {
  it('applies last-state-wins across duplicate or comma-separated unquoted is: tokens while preserving quoted phrases', () => {
    expect(splitPrimaryStateFilter('quantum is:unread is:read')).toEqual({
      textQuery: 'quantum',
      primaryFilter: 'read',
    });
    expect(splitPrimaryStateFilter('is:SAVED quantum is:unread')).toEqual({
      textQuery: 'quantum',
      primaryFilter: 'unread',
    });
    expect(splitPrimaryStateFilter('quantum "is:unread"')).toEqual({
      textQuery: 'quantum "is:unread"',
      primaryFilter: 'all',
    });

    expect(canonicalizeSearchQuery('is:UNREAD quantum is:saved')).toBe(
      'quantum is:saved',
    );
    expect(buildSearchQuery('quantum is:saved is:read', 'unread')).toBe(
      'quantum is:unread',
    );
    expect(buildSearchQuery('quantum is:unread is:read', 'all')).toBe(
      'quantum is:read',
    );
    expect(setQueryStateFilter('quantum is:unread is:read', 'all')).toBe(
      'quantum',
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
      'quantum is:saved',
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

  it('rewrites category tokens in saved searches while preserving terms and extracts offline category filters', () => {
    expect(
      renameCategoryInSearchQuery(
        'rust category:Tech is:unread',
        'Tech',
        'Engineering & Infra',
      ),
    ).toBe('rust category:"Engineering & Infra" is:unread');

    // Quoted literal phrase is NOT treated as an operator
    expect(
      renameCategoryInSearchQuery(
        '"category:Tech" category:tech',
        'Tech',
        'Platform',
      ),
    ).toBe('"category:Tech" category:Platform');

    expect(
      extractCategorySearchFilter('rust category:"Engineering & Infra"'),
    ).toEqual({
      category: 'Engineering & Infra',
      remainingQuery: 'rust',
    });
    expect(extractCategorySearchFilter('"category:Tech" wasm')).toEqual({
      category: null,
      remainingQuery: '"category:Tech" wasm',
    });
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

    // Standalone negation and last-state-wins is: operators (#163 parser parity)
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

  it('keeps search-query.ts runtime-neutral and supports #163 structured operators, domain boundaries, relative dates, and strict state validation', () => {
    const source = fs.readFileSync(
      new URL('./search-query.ts', import.meta.url),
      'utf8',
    );
    for (const forbidden of [
      'node:',
      '$app/',
      '$env/',
      'process.',
      'window.',
      'document.',
      'navigator.',
      'indexedDB',
      'caches',
      'self.',
    ]) {
      expect(source).not.toContain(forbidden);
    }

    const fixedNow = Date.UTC(2026, 5, 15, 12, 0, 0);
    const parsed = parseSearchQuery(
      'title:"Zero Copy" author:Hopper content:pipeline -feed:Consensus -category:Marketing domain:sub.example.com -domain:ads.example.com url:/articles/ -url:utm_ date:7d -is:read',
      { now: fixedNow },
    );
    expect(parsed.filters).toMatchObject({
      excludeFeeds: ['Consensus'],
      excludeCategories: ['Marketing'],
      domain: ['sub.example.com'],
      excludeDomain: ['ads.example.com'],
      url: ['/articles/'],
      excludeUrl: ['utm_'],
      unread: true,
    });
    expect(parsed.text).toContain('title : "Zero Copy"');
    expect(parsed.text).toContain('author : "Hopper"');
    expect(parsed.text).toContain('{summary content} : "pipeline"');

    // Last-state-wins and negated state validation
    expect(parseSearchQuery('is:hidden -is:hidden').filters).toEqual({
      excludeHidden: true,
    });
    for (const invalid of [
      'is:',
      'is:starred',
      '-is:saved',
      '-is:rejected',
      'domain:"not a domain"',
      'date:fortnight',
    ]) {
      expect(() => parseSearchQuery(invalid), invalid).toThrow(
        SearchQueryError,
      );
    }
    expect(splitSearchStateFilters('quantum is:starred')).toEqual({
      textQuery: 'quantum is:starred',
      activeFilter: null,
      stateFilters: [],
      valid: false,
    });

    // Autocomplete active token bounds and suggestions
    const activeBounds = findActiveTokenBounds('quantum cat', 11);
    expect(activeBounds).toEqual({ start: 8, end: 11, token: 'cat' });
    const suggestions = getSearchOperatorSuggestions(
      'quantum category:Te',
      19,
      [],
      ['Tech', 'Science'],
    );
    expect(suggestions[0]?.insertText).toBe('category:Tech');

    // Domain boundary + field-scoped evaluation in searchCachedArticles
    const domainCorpus: CachedSearchableArticle[] = [
      {
        id: 'exact-host',
        url: 'https://example.com/articles/zero-copy',
        title: 'Zero Copy Networking',
        author: 'Grace Hopper',
        content: '<p>Kernel pipeline details</p>',
        published_at: fixedNow - 2 * 86_400_000,
        read: false,
        saved: false,
        hidden: false,
      },
      {
        id: 'subdomain-host',
        url: 'https://blog.sub.example.com/articles/zero-copy',
        title: 'Zero Copy Networking',
        author: 'Grace Hopper',
        content: '<p>Kernel pipeline details</p>',
        published_at: fixedNow - 86_400_000,
        read: false,
        saved: false,
        hidden: false,
      },
      {
        id: 'lookalike-host',
        url: 'https://badexample.com/articles/zero-copy',
        title: 'Zero Copy Networking',
        author: 'Grace Hopper',
        content: '<p>Kernel pipeline details</p>',
        published_at: fixedNow - 86_400_000,
        read: false,
        saved: false,
        hidden: false,
      },
    ];
    expect(
      searchCachedArticles(domainCorpus, {
        query:
          'title:"Zero Copy" author:Hopper content:pipeline domain:example.com -domain:sub.example.com url:/articles/ date:7d -is:read',
        now: fixedNow,
      }).articles.map((a) => a.id),
    ).toEqual(['exact-host']);
  });
});
