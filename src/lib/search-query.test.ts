import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  applyMatchCountDelta,
  buildPinnedSearchHref,
  buildPinnedSearchQuery,
  buildSearchQuery,
  buildUnreadSearchQuery,
  canonicalizeSearchQuery,
  extractSearchStateFilters,
  findActiveSavedSearchId,
  formatCategorySearchToken,
  hasPositiveSearchTerms,
  isReadOnlySearchQuery,
  isSavedSearchLoaded,
  isUnreadOnlyStream,
  parseSearchQuery,
  resolveEffectiveSearchSort,
  resolveSearchSort,
  SearchQueryError,
  shouldRemoveArticleFromStream,
  shouldRemoveOfflineUpdatedArticle,
  splitPrimaryStateFilter,
  splitSearchStateFilters,
  stripSearchStateFilters,
  type SavedSearchQueryTarget,
} from './search-query';

describe('shared browser-safe search-query parser', () => {
  it('contains zero Node runtime imports so client routes can import it safely', () => {
    const source = fs.readFileSync(
      new URL('./search-query.ts', import.meta.url),
      'utf8',
    );
    expect(source).not.toMatch(/from\s+['"]node:/);
    expect(source).not.toMatch(/#lib\/server\//);
    expect(source).not.toMatch(/\bBuffer\b/);
  });

  it('parses comma-separated and multi-token state filters identically', () => {
    const commaSeparated = parseSearchQuery('quantum is:unread,saved');
    const multiToken = parseSearchQuery('quantum is:saved is:unread');

    expect(commaSeparated.filters).toEqual({
      unread: true,
      saved: true,
    });
    expect(multiToken.filters).toEqual(commaSeparated.filters);
    expect(commaSeparated.text).toBe('"quantum"');
    expect(multiToken.text).toBe('"quantum"');

    expect(extractSearchStateFilters('IS:SAVED,UNREAD')).toEqual([
      'unread',
      'saved',
    ]);
    expect(() => parseSearchQuery('is:unread,unknown')).toThrow(
      SearchQueryError,
    );
  });

  it('detects positive FTS terms and resolves effective sort modes consistently', () => {
    expect(hasPositiveSearchTerms('')).toBe(false);
    expect(hasPositiveSearchTerms('   ')).toBe(false);
    expect(hasPositiveSearchTerms('is:unread')).toBe(false);
    expect(hasPositiveSearchTerms('is:unread,saved category:science')).toBe(
      false,
    );
    expect(hasPositiveSearchTerms('-clickbait')).toBe(false);
    expect(hasPositiveSearchTerms('NOT spam')).toBe(false);
    expect(hasPositiveSearchTerms('before:')).toBe(false);

    expect(hasPositiveSearchTerms('quantum')).toBe(true);
    expect(hasPositiveSearchTerms('quantum is:unread,saved')).toBe(true);
    expect(hasPositiveSearchTerms('quantum -spam')).toBe(true);
    expect(hasPositiveSearchTerms('quantum before:')).toBe(true);

    expect(
      resolveSearchSort(
        parseSearchQuery('category:science is:unread'),
        'relevance',
      ),
    ).toBe('recent');
    expect(resolveSearchSort(parseSearchQuery('-clickbait'), 'relevance')).toBe(
      'recent',
    );
    expect(resolveSearchSort(parseSearchQuery('quantum'))).toBe('relevance');
    expect(resolveSearchSort(parseSearchQuery('quantum'), 'recent')).toBe(
      'recent',
    );

    expect(resolveEffectiveSearchSort('is:saved', 'relevance')).toBe('recent');
    expect(resolveEffectiveSearchSort('is:saved', null)).toBe('recent');
    expect(resolveEffectiveSearchSort('quantum', null)).toBe('relevance');
    expect(resolveEffectiveSearchSort('quantum', 'recent')).toBe('recent');
  });

  it('identifies read-only queries while excluding compound read+unread queries and quoted phrases', () => {
    expect(isReadOnlySearchQuery('is:read')).toBe(true);
    expect(isReadOnlySearchQuery('quantum is:read')).toBe(true);
    expect(isReadOnlySearchQuery('is:read,saved')).toBe(true);
    expect(isReadOnlySearchQuery('is:saved is:READ')).toBe(true);

    expect(isReadOnlySearchQuery('is:read,unread')).toBe(false);
    expect(isReadOnlySearchQuery('is:read is:unread')).toBe(false);
    expect(isReadOnlySearchQuery('is:saved')).toBe(false);
    expect(isReadOnlySearchQuery('quantum')).toBe(false);
    expect(isReadOnlySearchQuery('"is:read"')).toBe(false);
  });

  it('splits single and compound state filters and strips all prior is: tokens cleanly', () => {
    expect(splitSearchStateFilters('quantum')).toEqual({
      textQuery: 'quantum',
      activeFilter: 'all',
      stateFilters: [],
      valid: true,
    });

    expect(splitSearchStateFilters('quantum is:saved')).toEqual({
      textQuery: 'quantum',
      activeFilter: 'saved',
      stateFilters: ['saved'],
      valid: true,
    });

    expect(splitSearchStateFilters('quantum is:unread,saved')).toEqual({
      textQuery: 'quantum is:unread,saved',
      activeFilter: null,
      stateFilters: ['unread', 'saved'],
      valid: true,
    });

    expect(splitSearchStateFilters('quantum is:saved is:unread')).toEqual({
      textQuery: 'quantum is:saved is:unread',
      activeFilter: null,
      stateFilters: ['unread', 'saved'],
      valid: true,
    });

    expect(
      stripSearchStateFilters(
        'quantum is:unread,saved category:science is:hidden "is:read"',
      ),
    ).toBe('quantum category:science "is:read"');
    expect(stripSearchStateFilters('is:unread is:saved')).toBe('');
  });

  it('canonicalizes reordered and comma-separated is: tokens identically', () => {
    const baseline = canonicalizeSearchQuery('quantum is:unread,saved');
    expect(baseline).toBe('quantum is:unread is:saved');
    expect(canonicalizeSearchQuery('quantum is:saved is:unread')).toBe(
      baseline,
    );
    expect(canonicalizeSearchQuery('is:saved,unread quantum')).toBe(baseline);
    expect(canonicalizeSearchQuery('IS:UNREAD quantum IS:SAVED')).toBe(
      baseline,
    );
    expect(canonicalizeSearchQuery('is:unread category:science')).toBe(
      'category:science is:unread',
    );
  });
});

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

describe('is: state token composition and primary filter extraction', () => {
  it('replaces prior unquoted is: tokens when applying a single state filter while preserving quoted phrases and compound queries', () => {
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

    expect(buildSearchQuery('quantum is:saved is:read', 'unread')).toBe(
      'quantum is:unread',
    );
    expect(buildSearchQuery('quantum is:unread,saved', 'read')).toBe(
      'quantum is:read',
    );
    expect(buildSearchQuery('quantum is:unread,saved', null)).toBe(
      'quantum is:unread,saved',
    );
    expect(buildSearchQuery('quantum "is:saved"', 'unread')).toBe(
      'quantum "is:saved" is:unread',
    );
  });
});

describe('pinned saved search links and active search matching', () => {
  it('builds is:unread links for unscoped pinned searches, coerces filter-only sorts, and preserves explicit state operators', () => {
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
      buildPinnedSearchHref({ query: 'is:saved', sort: 'relevance' }),
    ).toBe('/search?q=is%3Asaved&sort=recent');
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

  it('matches unscoped saved searches on both Unread and Everything while giving precedence to exact canonical and compound matches', () => {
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
    const compoundSavedUnread: SavedSearchQueryTarget = {
      id: 'search-compound',
      query: 'quantum is:unread,saved',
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

    // Compound comma-separated and reordered multi-token queries match identically
    expect(
      findActiveSavedSearchId([unscoped, compoundSavedUnread], {
        query: 'quantum is:saved is:unread',
        sort: 'relevance',
      }),
    ).toBe('search-compound');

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

    // Filter-only saved searches resolve sort to recent even if URL omits sort or specifies relevance
    const categoryMonitor: SavedSearchQueryTarget = {
      id: 'cat-science',
      query: 'category:science',
      sort: 'recent',
    };
    const filterOnlySaved: SavedSearchQueryTarget = {
      id: 'saved-only',
      query: 'is:saved',
      sort: 'relevance',
    };
    expect(
      findActiveSavedSearchId([categoryMonitor], {
        query: 'category:science is:unread',
        sort: null,
      }),
    ).toBe('cat-science');
    expect(
      findActiveSavedSearchId([filterOnlySaved], {
        query: 'is:saved',
        sort: null,
      }),
    ).toBe('saved-only');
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
