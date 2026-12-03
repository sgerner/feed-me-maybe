import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  applyMatchCountDelta,
  buildPinnedSearchHref,
  buildPinnedSearchQuery,
  buildSearchQuery,
  buildUnreadSearchQuery,
  canonicalizeSearchQuery,
  deriveToolbarStateFromQuery,
  extractHighlightTerms,
  extractSearchStateFilters,
  findActiveSavedSearchId,
  formatCategorySearchToken,
  getOperatorSuggestions,
  hasPositiveSearchTerms,
  isReadOnlySearchQuery,
  isSavedSearchLoaded,
  isUnreadOnlyStream,
  parseSearchQuery,
  removeQueryFeedToken,
  resolveClientSearchSort,
  resolveSearchSort,
  searchCachedArticles,
  SearchQueryError,
  setQueryCategoryFilter,
  setQueryDatePreset,
  setQueryFeedFilter,
  setQueryScopeFilter,
  setQueryStateFilter,
  shouldRemoveArticleFromStream,
  shouldRemoveOfflineUpdatedArticle,
  splitPrimaryStateFilter,
  splitSearchStateFilters,
  stripIncompleteTrailingOperators,
  stripUnquotedStateOperators,
  toggleQueryFeedExclusion,
  type OfflineSearchArticle,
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

describe('compound and single is: state token handling (#164)', () => {
  it('preserves compound is: states in canonicalizeSearchQuery while stripping recognized states in splitPrimaryStateFilter and buildSearchQuery', () => {
    expect(splitPrimaryStateFilter('quantum is:unread is:read')).toEqual({
      textQuery: 'quantum',
      primaryFilter: 'unread',
    });
    expect(splitPrimaryStateFilter('is:SAVED quantum is:unread')).toEqual({
      textQuery: 'quantum',
      primaryFilter: 'saved',
    });
    expect(splitPrimaryStateFilter('quantum is:unread,saved')).toEqual({
      textQuery: 'quantum',
      primaryFilter: 'unread',
    });
    expect(splitPrimaryStateFilter('quantum "is:unread"')).toEqual({
      textQuery: 'quantum "is:unread"',
      primaryFilter: 'all',
    });
    expect(splitPrimaryStateFilter('quantum is:starred')).toEqual({
      textQuery: 'quantum is:starred',
      primaryFilter: 'all',
    });
    expect(splitPrimaryStateFilter('quantum is:unread is:starred')).toEqual({
      textQuery: 'quantum is:starred',
      primaryFilter: 'unread',
    });

    expect(canonicalizeSearchQuery('is:UNREAD quantum is:saved')).toBe(
      'quantum is:unread is:saved',
    );
    expect(canonicalizeSearchQuery('is:SAVED quantum is:unread')).toBe(
      'quantum is:unread is:saved',
    );
    expect(buildSearchQuery('quantum is:saved is:read', 'unread')).toBe(
      'quantum is:unread',
    );
    expect(buildSearchQuery('quantum is:unread is:read', 'all')).toBe(
      'quantum is:unread is:read',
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

    // Filter-only and negation-only saved searches preserve relevance vs recent sort
    const categoryMonitor: SavedSearchQueryTarget = {
      id: 'cat-science',
      query: 'category:science',
      sort: 'relevance',
    };
    const categoryRecent: SavedSearchQueryTarget = {
      id: 'cat-science-recent',
      query: 'category:science',
      sort: 'recent',
    };
    expect(
      findActiveSavedSearchId([categoryMonitor, categoryRecent], {
        query: 'category:science is:unread',
        sort: null,
      }),
    ).toBe('cat-science');
    expect(
      findActiveSavedSearchId([categoryMonitor, categoryRecent], {
        query: 'category:science is:unread',
        sort: 'recent',
      }),
    ).toBe('cat-science-recent');
    expect(resolveClientSearchSort('   ', 'relevance')).toBe('recent');
    expect(resolveClientSearchSort('-clickbait', 'relevance')).toBe(
      'relevance',
    );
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

describe('unified search DSL, toolbar sync, highlights, and offline evaluator', () => {
  it('keeps search-query.ts runtime-neutral with zero Node or DOM globals', () => {
    const source = fs.readFileSync(
      new URL('./search-query.ts', import.meta.url),
      'utf8',
    );
    expect(source).not.toMatch(/from\s+['"]node:/);
    expect(source).not.toMatch(/#lib\/server\//);
    expect(source).not.toMatch(/\bBuffer\b/);
    expect(source).not.toMatch(/\bdocument\b/);
    expect(source).not.toMatch(/\bwindow\b/);
  });

  it('parses scoped operators, negations, relative/ISO dates, and compound state filters', () => {
    const fixedNow = Date.UTC(2026, 5, 15, 12, 0, 0);
    const parsed = parseSearchQuery(
      'title:rust author:"Niko Matsakis" content:async url:blog -feed:"Promo Daily" -category:ads domain:rust-lang.org after:7d is:unread,saved',
      { now: fixedNow },
    );

    expect(parsed.text).toBe(
      'title : "rust" author : "Niko Matsakis" {summary content} : "async"',
    );
    expect(parsed.filters).toEqual({
      title: ['rust'],
      author: ['Niko Matsakis'],
      content: ['async'],
      url: ['blog'],
      excludeFeeds: ['Promo Daily'],
      excludeCategories: ['ads'],
      domain: ['rust-lang.org'],
      after: fixedNow - 7 * 86_400_000,
      unread: true,
      saved: true,
    });

    const isoRange = parseSearchQuery('date:2026-06-01/2026-06-10 -is:read', {
      now: fixedNow,
    });
    expect(isoRange.filters).toEqual({
      after: Date.UTC(2026, 5, 1, 0, 0, 0),
      before: Date.UTC(2026, 5, 11, 0, 0, 0),
      unread: true,
    });

    expect(extractSearchStateFilters('IS:SAVED,UNREAD')).toEqual([
      'unread',
      'saved',
    ]);
    expect(canonicalizeSearchQuery('is:saved,unread quantum')).toBe(
      'quantum is:unread is:saved',
    );
    expect(splitSearchStateFilters('quantum is:unread,saved')).toEqual({
      textQuery: 'quantum is:unread,saved',
      activeFilter: null,
      stateFilters: ['unread', 'saved'],
      valid: true,
    });
    expect(
      stripUnquotedStateOperators('quantum is:unread,saved "is:read"'),
    ).toBe('quantum "is:read"');
    expect(isReadOnlySearchQuery('quantum is:read,saved')).toBe(true);
    expect(isReadOnlySearchQuery('quantum is:read,unread')).toBe(false);
    expect(hasPositiveSearchTerms('title:rust')).toBe(true);
    expect(hasPositiveSearchTerms('-title:hype category:systems')).toBe(false);
    expect(resolveSearchSort(parseSearchQuery('   '))).toBe('recent');
    expect(resolveSearchSort(parseSearchQuery('is:saved'))).toBe('relevance');
    expect(() => parseSearchQuery('???')).toThrow(SearchQueryError);
  });

  it('synchronizes toolbar controls, operator autocomplete, and scoped highlight terms', () => {
    let q = 'rust async';
    q = setQueryStateFilter(q, 'unread');
    expect(q).toBe('rust async is:unread');
    q = setQueryScopeFilter(q, 'title');
    expect(q).toBe('title:rust title:async is:unread');
    q = setQueryFeedFilter(q, 'Systems Weekly');
    q = toggleQueryFeedExclusion(q, 'Systems Weekly');
    expect(q).toContain('-feed:"Systems Weekly"');
    q = setQueryCategoryFilter(q, 'engineering');
    q = setQueryDatePreset(q, '7d');
    expect(deriveToolbarStateFromQuery(q)).toMatchObject({
      stateFilter: 'unread',
      scopeFilter: 'title',
      excludeFeeds: ['Systems Weekly'],
      category: 'engineering',
      datePreset: '7d',
    });
    q = removeQueryFeedToken(q, 'Systems Weekly', true);
    expect(q).not.toContain('Systems Weekly');
    expect(stripIncompleteTrailingOperators('rust feed: title:')).toBe('rust');

    const suggestions = getOperatorSuggestions('rust is:un', 10, {
      feeds: [{ id: 'f1', title: 'Systems Weekly' }],
      categories: ['engineering'],
    });
    expect(suggestions.map((item) => item.insertText)).toContain('is:unread ');

    expect(
      extractHighlightTerms(
        'title:"async traits" author:Matsakis content:diagnostics -hype',
      ),
    ).toEqual({
      all: ['async traits', 'diagnostics', 'Matsakis'],
      title: ['async traits'],
      author: ['Matsakis'],
      body: ['diagnostics'],
    });
  });

  it('handles history, unsave, and restore stream removal rules online and offline', () => {
    expect(shouldRemoveArticleFromStream('unread', { historyOnly: true })).toBe(
      true,
    );
    expect(
      shouldRemoveArticleFromStream('unsave', { removeOnUnsave: true }),
    ).toBe(true);
    expect(
      shouldRemoveArticleFromStream('restore', { removeOnRestore: true }),
    ).toBe(true);
    expect(
      shouldRemoveArticleFromStream('hide', { keepHiddenCards: true }),
    ).toBe(false);

    expect(
      shouldRemoveOfflineUpdatedArticle(
        { read: true, hidden: true, hide_on_open: true },
        { historyOnly: true },
      ),
    ).toBe(false);
    expect(
      shouldRemoveOfflineUpdatedArticle(
        { read: true, hidden: true, hide_on_open: false },
        { historyOnly: true },
      ),
    ).toBe(true);
    expect(
      shouldRemoveOfflineUpdatedArticle(
        { hidden: false, rejected: false, thumbs_down: false },
        { removeOnRestore: true, wasHiddenOrRejected: true },
      ),
    ).toBe(true);
  });

  it('evaluates searchCachedArticles with parity across old rows, scopes, paused feeds, highlights, and ranking', () => {
    const now = Date.UTC(2026, 5, 15, 12, 0, 0);
    const snapshot: OfflineSearchArticle[] = [
      {
        id: 'unread-active',
        feed_id: 'f-sys',
        feed_title: 'Systems Engineering',
        feed_category: 'systems',
        feed_enabled: true,
        url: 'https://systems.example.com/rust-traits',
        title: 'Rust async traits in kernel drivers',
        author: 'Niko Matsakis',
        summary: 'Deep dive on async trait bounds.',
        content: '<p>Kernel drivers use Rust async traits safely.</p>',
        categories: '["kernel","rust"]',
        published_at: now - 3_600_000,
        fetched_at: now - 3_600_000,
        read: false,
        saved: true,
        hidden: false,
        rejected: false,
        combined_score: 92,
      },
      {
        id: 'read-legacy-null-read-at',
        feed_id: 'f-sys',
        feed_title: 'Systems Engineering',
        feed_category: 'systems',
        feed_enabled: true,
        url: 'https://systems.example.com/legacy-rust',
        title: 'Legacy Rust borrow checker notes',
        author: 'Graydon Hoare',
        summary: 'Historical Rust ownership writeup.',
        content: 'Legacy row with read=true and read_at=null.',
        published_at: now - 10 * 86_400_000,
        fetched_at: now - 2 * 3_600_000,
        updated_at: now - 1_800_000,
        read: true,
        read_at: null,
        saved: false,
        hidden: false,
        rejected: false,
        combined_score: 70,
      },
      {
        id: 'read-hide-on-open',
        feed_id: 'f-sys',
        feed_title: 'Systems Engineering',
        feed_category: 'systems',
        feed_enabled: true,
        url: 'https://systems.example.com/auto-hidden-read',
        title: 'Rust Pin projections explained',
        author: 'Boats',
        summary: 'Opened in reader with hide_on_open enabled.',
        content: 'Detailed Pin projection invariants in Rust.',
        published_at: now - 5 * 86_400_000,
        fetched_at: now - 5 * 86_400_000,
        read: true,
        read_at: now - 600_000,
        saved: false,
        hidden: true,
        hide_on_open: true,
        rejected: false,
        combined_score: 80,
      },
      {
        id: 'read-manual-hidden',
        feed_id: 'f-sys',
        feed_title: 'Systems Engineering',
        feed_category: 'systems',
        feed_enabled: true,
        url: 'https://systems.example.com/manual-hidden',
        title: 'Manually hidden Rust rumor',
        summary: 'Hidden explicitly by reader.',
        content: 'Should only appear under is:hidden.',
        published_at: now - 4 * 86_400_000,
        fetched_at: now - 4 * 86_400_000,
        read: true,
        read_at: now - 300_000,
        saved: false,
        hidden: true,
        hide_on_open: false,
        rejected: false,
        combined_score: 40,
      },
      {
        id: 'paused-saved-bookmark',
        feed_id: 'f-paused',
        feed_title: 'Paused Archive',
        feed_category: 'systems',
        feed_enabled: false,
        url: 'https://paused.example.com/rust-saved',
        title: 'Saved Rust note on paused feed',
        summary: 'Bookmarked before pausing feed.',
        content: 'Remains searchable under is:saved and explicit feed filter.',
        published_at: now - 86_400_000,
        fetched_at: now - 86_400_000,
        read: false,
        saved: true,
        hidden: false,
        rejected: false,
        combined_score: 75,
      },
      {
        id: 'rejected-saved-bookmark',
        feed_id: 'f-sys',
        feed_title: 'Systems Engineering',
        feed_category: 'systems',
        feed_enabled: true,
        url: 'https://systems.example.com/rust-rejected-saved',
        title: 'Rejected Rust hot take',
        summary: 'Downvoted but bookmarked for reference.',
        content: 'Visible in is:saved and is:rejected.',
        published_at: now - 7_200_000,
        fetched_at: now - 7_200_000,
        read: false,
        saved: true,
        hidden: true,
        rejected: true,
        thumbs_down: true,
        combined_score: 15,
      },
    ];

    // Default keyword search includes unread + legacy read + pure hide_on_open read, excludes paused/manual-hidden/rejected
    const defaultRes = searchCachedArticles(snapshot, {
      query: 'rust',
      sort: 'relevance',
      now,
    });
    expect(defaultRes.articles.map((a) => a.id)).toEqual([
      'unread-active',
      'read-hide-on-open',
      'read-legacy-null-read-at',
    ]);
    expect(
      searchCachedArticles(snapshot, {
        query:
          'title:"async traits" author:Matsakis category:kernel domain:systems.example.com',
        now,
      }).articles.map((a) => a.id),
    ).toEqual(['unread-active']);

    // is:read recent orders by COALESCE(read_at, updated_at, fetched_at) DESC including legacy read_at=null row
    const readRes = searchCachedArticles(snapshot, {
      query: 'is:read',
      sort: 'recent',
      now,
    });
    expect(readRes.articles.map((a) => a.id)).toEqual([
      'read-hide-on-open',
      'read-legacy-null-read-at',
    ]);

    // is:saved includes paused and rejected saved bookmarks
    const savedRes = searchCachedArticles(snapshot, {
      query: 'is:saved',
      sort: 'relevance',
      now,
    });
    expect(savedRes.articles.map((a) => a.id)).toEqual([
      'unread-active',
      'paused-saved-bookmark',
      'rejected-saved-bookmark',
    ]);

    // is:hidden surfaces hidden items; is:rejected surfaces rejected items
    expect(
      searchCachedArticles(snapshot, { query: 'is:hidden', now }).articles.map(
        (a) => a.id,
      ),
    ).toEqual(
      expect.arrayContaining([
        'read-hide-on-open',
        'read-manual-hidden',
        'rejected-saved-bookmark',
      ]),
    );
    expect(
      searchCachedArticles(snapshot, {
        query: 'is:rejected',
        now,
      }).articles.map((a) => a.id),
    ).toEqual(['rejected-saved-bookmark']);
  });
});
