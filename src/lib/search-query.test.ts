import fs from 'node:fs';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import {
  applyMatchCountDelta,
  buildPinnedSearchHref,
  buildPinnedSearchQuery,
  buildSearchQuery,
  buildUnreadSearchQuery,
  canonicalizeSearchQuery,
  extractSearchStateFilters,
  extractStandaloneNegation,
  findActiveSavedSearchId,
  formatCategorySearchToken,
  hasPositiveSearchTerms,
  isReadOnlySearchQuery,
  isSavedSearchLoaded,
  isUnreadOnlyStream,
  MAX_SEARCH_LENGTH,
  normalizeFtsSearchQuery,
  parseSearchQuery,
  resolveClientSearchSort,
  resolveEffectiveSearchSort,
  resolveSearchSort,
  searchCachedArticles,
  SearchQueryError,
  shouldRemoveArticleFromStream,
  shouldRemoveOfflineUpdatedArticle,
  splitPrimaryStateFilter,
  splitSearchStateFilters,
  stripSearchStateFilters,
  stripUnquotedStateOperators,
  type CachedSearchableArticle,
  type SavedSearchQueryTarget,
} from './search-query';

const SAMPLE_ARTICLES: CachedSearchableArticle[] = [
  {
    id: 'art-1',
    feed_id: 'feed-rust',
    feed_title: 'Rust Weekly',
    feed_url: 'https://rustweekly.example/rss.xml',
    feed_site_url: 'https://rustweekly.example',
    feed_category: 'Programming',
    feed_enabled: true,
    url: 'https://rustweekly.example/async-traits',
    title: 'Async traits in distributed systems',
    author: 'Alice Café',
    summary: '<p>Stabilizing <strong>async traits</strong> for services.</p>',
    content: '<p>Deep dive into distributed systems and Rust compilers.</p>',
    categories: '["rust","systems"]',
    published_at: Date.parse('2026-03-10T12:00:00.000Z'),
    fetched_at: Date.parse('2026-03-10T12:05:00.000Z'),
    read: false,
    saved: false,
    hidden: false,
    rejected: false,
  },
  {
    id: 'art-2',
    feed_id: 'feed-web',
    feed_title: 'Frontend Notes',
    feed_url: 'https://frontend.example/feed.xml',
    feed_site_url: 'https://frontend.example',
    feed_category: 'Web',
    feed_enabled: true,
    url: 'https://frontend.example/svelte-runes',
    title: 'Offline search with SvelteKit',
    author: 'Bob',
    summary: '<p>Building fast client-side search &amp; caching.</p>',
    content:
      '<p>Distributed systems patterns also inspire offline SvelteKit apps. SvelteKit SvelteKit.</p>',
    categories: '["svelte","pwa"]',
    published_at: Date.parse('2026-03-20T08:00:00.000Z'),
    fetched_at: Date.parse('2026-03-20T08:10:00.000Z'),
    read_at: Date.parse('2026-03-21T09:00:00.000Z'),
    read: true,
    saved: true,
    hidden: false,
    rejected: false,
  },
  {
    id: 'art-3',
    feed_id: 'feed-sec',
    feed_title: 'Security Dispatch',
    feed_url: 'https://sec.example/atom.xml',
    feed_site_url: 'https://sec.example',
    feed_category: null,
    feed_enabled: true,
    url: 'https://sec.example/supply-chain',
    title: 'Supply chain hardening guide',
    author: 'Carol',
    summary: 'Practical verification checks.',
    content: 'Audit dependencies and lockfiles.',
    categories: '["security","devops"]',
    published_at: null,
    fetched_at: Date.parse('2026-03-25T15:30:00.000Z'),
    read: false,
    saved: true,
    hidden: false,
    rejected: false,
  },
  {
    id: 'art-hidden',
    feed_id: 'feed-web',
    feed_title: 'Frontend Notes',
    feed_category: 'Web',
    feed_enabled: true,
    url: 'https://frontend.example/hidden-post',
    title: 'Hidden SvelteKit draft',
    summary: 'Temporarily hidden from main shelf.',
    published_at: Date.parse('2026-03-22T10:00:00.000Z'),
    read: false,
    saved: false,
    hidden: true,
    rejected: false,
  },
  {
    id: 'art-rejected',
    feed_id: 'feed-web',
    feed_title: 'Frontend Notes',
    feed_category: 'Web',
    feed_enabled: true,
    url: 'https://frontend.example/rejected-post',
    title: 'Rejected clickbait roundup',
    summary: 'Disliked story.',
    published_at: Date.parse('2026-03-23T10:00:00.000Z'),
    read: false,
    saved: false,
    hidden: true,
    thumbs_down: false,
    rejected: true,
  },
];

describe('shared runtime-neutral search-query parser and validator', () => {
  it('contains zero Node or DOM runtime globals so server and client can share one parser', () => {
    for (const relPath of ['./search-query.ts', './search-dsl.ts']) {
      const source = fs.readFileSync(new URL(relPath, import.meta.url), 'utf8');
      expect(source).not.toMatch(/from\s+['"]node:/);
      expect(source).not.toMatch(/#lib\/server\//);
      const sf = ts.createSourceFile(
        relPath,
        source,
        ts.ScriptTarget.Latest,
        true,
      );
      const identifiers = new Set<string>();
      const visit = (node: ts.Node) => {
        if (ts.isIdentifier(node)) {
          identifiers.add(node.text);
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
      for (const forbidden of [
        'Buffer',
        'process',
        'window',
        'document',
        'localStorage',
      ]) {
        expect(identifiers.has(forbidden)).toBe(false);
      }
    }
  });

  it('parses operators, multi-value and negated is: states, quotes, OR, and negations consistently', () => {
    const parsed = parseSearchQuery(
      'from:"Rust Weekly" category:Programming after:2026-03-01 before:2026-04-01 is:unread,saved "async traits" OR svelte -clickbait NOT draft',
    );

    expect(parsed.filters).toEqual({
      feed: 'Rust Weekly',
      category: 'Programming',
      after: Date.parse('2026-03-01T00:00:00.000Z'),
      before: Date.parse('2026-04-01T00:00:00.000Z'),
      unread: true,
      saved: true,
    });
    expect(parsed.text).toBe(
      '("async traits" OR "svelte") NOT "clickbait" NOT "draft"',
    );

    const commaSeparated = parseSearchQuery('quantum is:unread,saved');
    const multiToken = parseSearchQuery('quantum is:saved is:unread');
    expect(multiToken.filters).toEqual(commaSeparated.filters);
    expect(extractSearchStateFilters('IS:SAVED,UNREAD')).toEqual([
      'unread',
      'saved',
    ]);
    expect(parseSearchQuery('-is:unread').filters).toEqual({ read: true });
    expect(parseSearchQuery('-is:read').filters).toEqual({ unread: true });
    expect(parseSearchQuery('-is:hidden').filters).toEqual({
      excludeHidden: true,
    });
  });

  it('preserves quoted NOT phrases in normalizeFtsSearchQuery and extractStandaloneNegation', () => {
    expect(normalizeFtsSearchQuery('NOT "do NOT merge"')).toEqual({
      ftsQuery: 'NOT "do NOT merge"',
      standaloneNegation: '"do NOT merge"',
      emptyMatch: false,
    });
    expect(normalizeFtsSearchQuery('-"do NOT merge" -"NOT urgent"')).toEqual({
      ftsQuery: 'NOT "do NOT merge" NOT "NOT urgent"',
      standaloneNegation: '"do NOT merge" OR "NOT urgent"',
      emptyMatch: false,
    });
    expect(extractStandaloneNegation('"do NOT merge"')).toBeNull();
  });

  it('throws SearchQueryError validation messages for malformed queries', () => {
    expect(() => parseSearchQuery('feed:')).toThrowError(
      new SearchQueryError('feed requires a value'),
    );
    expect(() => parseSearchQuery('category:""')).toThrowError(
      new SearchQueryError('category requires a value'),
    );
    expect(() => parseSearchQuery('is:')).toThrowError(
      new SearchQueryError('is requires a value'),
    );
    expect(() => parseSearchQuery('is:starred')).toThrowError(
      new SearchQueryError('Unsupported is:starred filter'),
    );
    expect(() => parseSearchQuery('is:unread,unknown')).toThrow(
      SearchQueryError,
    );
    expect(() => parseSearchQuery('-is:saved')).toThrow(SearchQueryError);
    expect(() => parseSearchQuery('-is:rejected')).toThrow(SearchQueryError);
    expect(() => parseSearchQuery('-after:7d')).toThrow(SearchQueryError);
    expect(() => parseSearchQuery('before:not-a-date')).toThrow(
      SearchQueryError,
    );
    expect(() => parseSearchQuery('after:2026-99-99')).toThrow(
      SearchQueryError,
    );
    expect(() => parseSearchQuery('...')).toThrowError(
      new SearchQueryError('Enter a search word or supported filter.'),
    );
    expect(() =>
      parseSearchQuery('x'.repeat(MAX_SEARCH_LENGTH + 1)),
    ).toThrowError(
      new SearchQueryError(
        `Search queries are limited to ${MAX_SEARCH_LENGTH} characters`,
      ),
    );
  });

  it('detects positive FTS terms and resolves sort modes across positive, filter, negation, blank, and invalid queries', () => {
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
    expect(hasPositiveSearchTerms('title:quantum')).toBe(true);
    expect(hasPositiveSearchTerms('quantum is:unread,saved')).toBe(true);
    expect(hasPositiveSearchTerms('quantum -spam')).toBe(true);
    expect(hasPositiveSearchTerms('quantum before:')).toBe(true);

    // Blank and invalid queries coerce to recent
    expect(resolveSearchSort(parseSearchQuery(''), 'relevance')).toBe('recent');
    expect(resolveClientSearchSort('   ', 'relevance')).toBe('recent');
    expect(resolveEffectiveSearchSort('is:starred', 'relevance')).toBe(
      'recent',
    );
    expect(
      resolveEffectiveSearchSort('quantum before:not-a-date', 'relevance'),
    ).toBe('recent');

    // Positive, filter-only, and standalone-negation queries support both relevance and recent (#199)
    expect(resolveSearchSort(parseSearchQuery('quantum'))).toBe('relevance');
    expect(resolveSearchSort(parseSearchQuery('quantum'), 'recent')).toBe(
      'recent',
    );
    expect(
      resolveSearchSort(
        parseSearchQuery('category:science is:unread'),
        'relevance',
      ),
    ).toBe('relevance');
    expect(
      resolveSearchSort(
        parseSearchQuery('category:science is:unread'),
        'recent',
      ),
    ).toBe('recent');
    expect(resolveSearchSort(parseSearchQuery('-clickbait'), 'relevance')).toBe(
      'relevance',
    );
    expect(resolveClientSearchSort('-clickbait', 'relevance')).toBe(
      'relevance',
    );
    expect(resolveEffectiveSearchSort('is:saved', 'relevance')).toBe(
      'relevance',
    );
    expect(resolveEffectiveSearchSort('is:saved', 'recent')).toBe('recent');
  });

  it('identifies read-only queries while excluding compound read+unread queries and quoted phrases', () => {
    expect(isReadOnlySearchQuery('is:read')).toBe(true);
    expect(isReadOnlySearchQuery('quantum is:read')).toBe(true);
    expect(isReadOnlySearchQuery('is:read,saved')).toBe(true);
    expect(isReadOnlySearchQuery('is:saved is:READ')).toBe(true);
    expect(isReadOnlySearchQuery('-is:unread quantum')).toBe(true);

    expect(isReadOnlySearchQuery('is:read,unread')).toBe(false);
    expect(isReadOnlySearchQuery('is:read is:unread')).toBe(false);
    expect(isReadOnlySearchQuery('is:saved')).toBe(false);
    expect(isReadOnlySearchQuery('quantum')).toBe(false);
    expect(isReadOnlySearchQuery('"is:read"')).toBe(false);
  });

  it('splits single and compound state filters and canonicalizes reordered is: tokens identically', () => {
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

    const baseline = canonicalizeSearchQuery('quantum is:unread,saved');
    expect(baseline).toBe('quantum is:unread is:saved');
    expect(canonicalizeSearchQuery('quantum is:saved is:unread')).toBe(
      baseline,
    );
    expect(canonicalizeSearchQuery('is:saved,unread quantum')).toBe(baseline);
    expect(canonicalizeSearchQuery('IS:UNREAD quantum IS:SAVED')).toBe(
      baseline,
    );
    expect(canonicalizeSearchQuery('is:saved svelte')).toBe('svelte is:saved');
    expect(canonicalizeSearchQuery('is:unread category:science')).toBe(
      'category:science is:unread',
    );
  });
});

describe('unread and triage removal rules across streams', () => {
  it('derives unread-only mode from unreadOnly prop, feed unread params, or /inbox while excluding mixed, saved, history, and boost views', () => {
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
        pathname: '/history',
        historyOnly: true,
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

  it('removes newly read, unsaved, restored, and history-invalidated cards in matching scoped streams', () => {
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
    expect(
      shouldRemoveArticleFromStream('unsave', { removeOnUnsave: true }),
    ).toBe(true);
    expect(
      shouldRemoveArticleFromStream('restore', { removeOnRestore: true }),
    ).toBe(true);
    expect(
      shouldRemoveArticleFromStream('unhide', { removeOnRestore: true }),
    ).toBe(true);
    expect(
      shouldRemoveArticleFromStream('hide', { keepHiddenCards: true }),
    ).toBe(false);
    expect(shouldRemoveArticleFromStream('hide', { unreadOnly: false })).toBe(
      true,
    );
    expect(
      shouldRemoveArticleFromStream('thumbs_down', { unreadOnly: false }),
    ).toBe(true);

    expect(shouldRemoveArticleFromStream('unread', { historyOnly: true })).toBe(
      true,
    );
    expect(shouldRemoveArticleFromStream('hide', { historyOnly: true })).toBe(
      true,
    );
    expect(
      shouldRemoveArticleFromStream('thumbs_down', { historyOnly: true }),
    ).toBe(true);
    expect(shouldRemoveArticleFromStream('boost', { historyOnly: true })).toBe(
      false,
    );
  });

  it('handles offline article update removal across unread, mixed, saved, history, and hidden/rejected views', () => {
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
        {
          read: false,
          saved: false,
          hidden: false,
          thumbs_down: false,
          rejected: false,
        },
        {
          removeOnRestore: true,
          keepHiddenCards: true,
          wasHiddenOrRejected: true,
        },
      ),
    ).toBe(true);

    // History view keeps read + pure hide_on_open stories and removes unread/manual-hidden/rejected updates
    expect(
      shouldRemoveOfflineUpdatedArticle(
        {
          read: true,
          saved: false,
          hidden: true,
          hide_on_open: true,
          thumbs_down: false,
        },
        { historyOnly: true },
      ),
    ).toBe(false);
    expect(
      shouldRemoveOfflineUpdatedArticle(
        {
          read: false,
          saved: false,
          hidden: false,
          hide_on_open: false,
          thumbs_down: false,
        },
        { historyOnly: true },
      ),
    ).toBe(true);
    expect(
      shouldRemoveOfflineUpdatedArticle(
        {
          read: true,
          saved: false,
          hidden: true,
          hide_on_open: false,
          thumbs_down: false,
        },
        { historyOnly: true },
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
    expect(splitPrimaryStateFilter('svelte is:unread,saved')).toEqual({
      textQuery: 'svelte is:unread,saved',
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
    expect(
      stripUnquotedStateOperators('quantum is:unread,saved "is:read"'),
    ).toBe('quantum "is:read"');
  });
});

describe('pinned saved search links and active search matching', () => {
  it('builds is:unread links for unscoped pinned searches and preserves explicit state operators and valid sorts', () => {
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
    ).toBe('/search?q=is%3Asaved&sort=relevance');
    expect(buildPinnedSearchHref({ query: 'is:saved', sort: 'recent' })).toBe(
      '/search?q=is%3Asaved&sort=recent',
    );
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
    expect(buildPinnedSearchQuery('quantum -is:unread')).toBe(
      'quantum -is:unread',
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

    // Exact canonical match wins regardless of order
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

    // Filter-only and extended DSL saved searches preserve relevance vs recent sort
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

    const domainMonitor: SavedSearchQueryTarget = {
      id: 'dom-arxiv',
      query: 'domain:arxiv.org date:P1W/ -feed:"Spam Blog"',
      sort: 'recent',
    };
    expect(
      findActiveSavedSearchId([domainMonitor], {
        query: 'domain:arxiv.org date:P1W/ -feed:"Spam Blog" is:unread',
        sort: 'recent',
      }),
    ).toBe('dom-arxiv');

    const titleMonitor: SavedSearchQueryTarget = {
      id: 'title-quantum',
      query: 'title:quantum',
      sort: 'relevance',
    };
    expect(
      findActiveSavedSearchId([titleMonitor], {
        query: 'title:quantum is:unread',
        sort: 'relevance',
      }),
    ).toBe('title-quantum');
  });
});

describe('searchCachedArticles unified offline evaluator', () => {
  it('evaluates feed:, from:, category:, domain:, inurl:, before:, after:, date:, and layout feed fallbacks', () => {
    expect(
      searchCachedArticles(SAMPLE_ARTICLES, {
        query: 'feed:"Rust Weekly"',
      }).articles.map((a) => a.id),
    ).toEqual(['art-1']);

    expect(
      searchCachedArticles(SAMPLE_ARTICLES, {
        query: 'from:https://frontend.example is:saved',
      }).articles.map((a) => a.id),
    ).toEqual(['art-2']);

    expect(
      searchCachedArticles(SAMPLE_ARTICLES, {
        query: 'domain:sec.example inurl:/supply-chain',
      }).articles.map((a) => a.id),
    ).toEqual(['art-3']);

    expect(
      searchCachedArticles(SAMPLE_ARTICLES, {
        query: 'category:security',
      }).articles.map((a) => a.id),
    ).toEqual(['art-3']);

    expect(
      searchCachedArticles(SAMPLE_ARTICLES, {
        query: 'category:Compliance',
        feeds: [
          {
            id: 'feed-sec',
            title: 'Security Dispatch',
            category: 'Compliance',
          },
        ],
      }).articles.map((a) => a.id),
    ).toEqual(['art-3']);

    expect(
      searchCachedArticles(SAMPLE_ARTICLES, {
        query: buildUnreadSearchQuery('Deep "Tech" Briefs'),
        feeds: [
          {
            id: 'feed-sec',
            title: 'Security Dispatch',
            category: 'Deep "Tech" Briefs',
          },
        ],
      }).articles.map((a) => a.id),
    ).toEqual(['art-3']);

    expect(
      searchCachedArticles(SAMPLE_ARTICLES, {
        query: 'after:2026-03-15 before:2026-03-24',
      }).articles.map((a) => a.id),
    ).toEqual(['art-2']);
  });

  it('evaluates quoted phrases, OR groups, -term/NOT negations, HTML stripping, and diacritics', () => {
    expect(
      searchCachedArticles(SAMPLE_ARTICLES, {
        query: '"distributed systems" -svelte',
      }).articles.map((a) => a.id),
    ).toEqual(['art-1']);

    expect(
      searchCachedArticles(SAMPLE_ARTICLES, {
        query: 'cafe OR hardening',
      }).articles.map((a) => a.id),
    ).toEqual(['art-3', 'art-1']);

    expect(
      searchCachedArticles(SAMPLE_ARTICLES, {
        query: 'NOT sveltekit NOT hardening',
      }).articles.map((a) => a.id),
    ).toEqual(['art-1']);
  });

  it('evaluates multi-value is: filters, pure hide_on_open read visibility, and read-time ordering', () => {
    expect(
      searchCachedArticles(SAMPLE_ARTICLES, {
        query: 'is:unread,saved',
      }).articles.map((a) => a.id),
    ).toEqual(['art-3']);

    expect(
      searchCachedArticles(SAMPLE_ARTICLES, {
        query: 'is:hidden',
      }).articles.map((a) => a.id),
    ).toEqual(['art-rejected', 'art-hidden']);

    expect(
      searchCachedArticles(SAMPLE_ARTICLES, {
        query: 'is:rejected',
      }).articles.map((a) => a.id),
    ).toEqual(['art-rejected']);

    // Read pure hide_on_open stories remain discoverable in default and is:read search and sort by read_at
    const withHistory: CachedSearchableArticle[] = [
      ...SAMPLE_ARTICLES,
      {
        id: 'art-hide-on-open',
        feed_id: 'feed-rust',
        feed_title: 'Rust Weekly',
        feed_enabled: true,
        url: 'https://rustweekly.example/auto-archived',
        title: 'Auto-archived Rust post',
        summary: 'Opened in external tab with hide_on_open.',
        published_at: Date.parse('2026-03-01T00:00:00.000Z'),
        read_at: Date.parse('2026-03-29T12:00:00.000Z'),
        read: true,
        saved: false,
        hidden: true,
        hide_on_open: true,
        rejected: false,
      },
    ];

    expect(
      searchCachedArticles(withHistory, {
        query: 'Auto-archived',
      }).articles.map((a) => a.id),
    ).toEqual(['art-hide-on-open']);

    expect(
      searchCachedArticles(withHistory, {
        query: 'is:read',
        sort: 'recent',
      }).articles.map((a) => a.id),
    ).toEqual(['art-hide-on-open', 'art-2']);
  });

  it('sorts Newest by published_at ?? fetched_at and Relevance by hybrid lexical + quality or filter quality ranking', () => {
    expect(
      searchCachedArticles(SAMPLE_ARTICLES, {
        query: '"distributed systems"',
        sort: 'relevance',
      }).articles.map((a) => a.id),
    ).toEqual(['art-1', 'art-2']);

    expect(
      searchCachedArticles(SAMPLE_ARTICLES, {
        query: '"distributed systems"',
        sort: 'recent',
      }).articles.map((a) => a.id),
    ).toEqual(['art-2', 'art-1']);

    expect(
      searchCachedArticles(SAMPLE_ARTICLES, {
        query: '',
        sort: 'recent',
      }).articles.map((a) => a.id),
    ).toEqual(['art-3', 'art-2', 'art-1']);

    // Filter-only relevance honors combined_score / heuristic_score over older/newer publication dates
    const scoredArticles: CachedSearchableArticle[] = [
      {
        id: 'low-newer',
        url: 'https://example.com/1',
        title: 'Routine release note',
        published_at: Date.parse('2026-03-20T00:00:00.000Z'),
        combined_score: 20,
        read: false,
        saved: true,
      },
      {
        id: 'high-older',
        url: 'https://example.com/2',
        title: 'Landmark architecture paper',
        published_at: Date.parse('2026-03-19T00:00:00.000Z'),
        combined_score: 92,
        read: false,
        saved: true,
      },
    ];
    expect(
      searchCachedArticles(scoredArticles, {
        query: 'is:saved',
        sort: 'relevance',
        now: Date.parse('2026-03-21T00:00:00.000Z'),
      }).articles.map((a) => a.id),
    ).toEqual(['high-older', 'low-newer']);
  });

  it('retains all read, saved, and history items across a 300-item full offline snapshot', () => {
    const unreadStories: CachedSearchableArticle[] = Array.from(
      { length: 150 },
      (_, idx) => ({
        id: `unread-${idx}`,
        url: `https://example.com/unread-${idx}`,
        title: `Unread story ${idx}`,
        published_at: 1_700_000_000_000 + idx * 1000,
        read: false,
        saved: false,
      }),
    );
    const savedBookmarks: CachedSearchableArticle[] = Array.from(
      { length: 100 },
      (_, idx) => ({
        id: `saved-${idx}`,
        url: `https://example.com/saved-${idx}`,
        title: `Saved bookmark ${idx}`,
        published_at: 1_690_000_000_000 + idx * 1000,
        read: idx % 2 === 0,
        saved: true,
      }),
    );
    const historyItems: CachedSearchableArticle[] = Array.from(
      { length: 50 },
      (_, idx) => ({
        id: `history-${idx}`,
        url: `https://example.com/history-${idx}`,
        title: `Read history ${idx}`,
        published_at: 1_680_000_000_000 + idx * 1000,
        read_at: 1_710_000_000_000 + idx * 1000,
        read: true,
        saved: false,
        hidden: idx % 3 === 0,
        hide_on_open: idx % 3 === 0,
      }),
    );

    const snapshot = [...unreadStories, ...savedBookmarks, ...historyItems];
    const savedRes = searchCachedArticles(snapshot, {
      query: 'is:saved',
      sort: 'recent',
    });
    expect(savedRes.articles).toHaveLength(100);
    expect(savedRes.articles[0]?.id).toBe('saved-99');

    const historyRes = searchCachedArticles(snapshot, {
      query: '"Read history" is:read',
      sort: 'recent',
    });
    expect(historyRes.articles).toHaveLength(50);
    expect(historyRes.articles[0]?.id).toBe('history-49');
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

    total = applyMatchCountDelta(total, 1);
    expect(total).toBe(3);

    expect(applyMatchCountDelta(0, -1)).toBe(0);
    expect(applyMatchCountDelta(1, -5)).toBe(0);
  });

  it('applies last-wins semantics for repeated mutually exclusive filters and rejects unsupported tokens offline', () => {
    const fixedNow = Date.UTC(2026, 2, 26, 12, 0, 0);

    // Mutually exclusive unread/read tokens: last recognized state wins
    expect(parseSearchQuery('is:unread is:read').filters).toEqual({
      read: true,
    });
    expect(parseSearchQuery('is:read is:unread').filters).toEqual({
      unread: true,
    });
    expect(parseSearchQuery('is:unread,read').filters).toEqual({
      read: true,
    });
    expect(parseSearchQuery('is:read,unread').filters).toEqual({
      unread: true,
    });
    expect(parseSearchQuery('-is:read -is:unread').filters).toEqual({
      read: true,
    });

    // Orthogonal states continue to compose while hidden/-is:hidden toggle cleanly
    expect(parseSearchQuery('is:unread is:saved').filters).toEqual({
      unread: true,
      saved: true,
    });
    expect(parseSearchQuery('is:hidden -is:hidden').filters).toEqual({
      excludeHidden: true,
    });
    expect(parseSearchQuery('-is:hidden is:hidden').filters).toEqual({
      hidden: true,
    });

    // Repeated feed:, category:, and date:/after:/before: operators obey last-wins
    const repeatedMeta = parseSearchQuery(
      'feed:Alpha feed:"Frontend Notes" category:Programming category:Web date:2026-03-01 date:7d',
      { now: fixedNow },
    );
    expect(repeatedMeta.filters).toEqual({
      feed: 'Frontend Notes',
      category: 'Web',
      after: fixedNow - 7 * 86_400_000,
    });
    expect(repeatedMeta.filters.before).toBeUndefined();

    // Pinned-badge and canonicalization helpers agree with the parser
    expect(isReadOnlySearchQuery('quantum is:unread is:read')).toBe(true);
    expect(isReadOnlySearchQuery('quantum is:read is:unread')).toBe(false);
    expect(isReadOnlySearchQuery('quantum is:starred')).toBe(false);
    expect(canonicalizeSearchQuery('quantum is:unread is:read')).toBe(
      'quantum is:read',
    );
    expect(canonicalizeSearchQuery('quantum is:read is:unread')).toBe(
      'quantum is:unread',
    );
    expect(buildPinnedSearchQuery('quantum is:unread is:read')).toBe(
      'quantum is:unread is:read',
    );
    expect(buildPinnedSearchQuery('quantum')).toBe('quantum is:unread');
    expect(
      buildPinnedSearchHref({
        query: 'quantum is:unread is:read',
        sort: 'recent',
      }),
    ).toBe('/search?q=quantum+is%3Aunread+is%3Aread&sort=recent');
    expect(canonicalizeSearchQuery('SvelteKit is:hidden -is:hidden')).toBe(
      'SvelteKit -is:hidden',
    );

    // Offline searchCachedArticles enforces last-wins and throws SearchQueryError on unsupported tokens
    expect(
      searchCachedArticles(SAMPLE_ARTICLES, {
        query: 'SvelteKit is:unread is:read',
        sort: 'recent',
      }).articles.map((a) => a.id),
    ).toEqual(['art-2']);
    expect(
      searchCachedArticles(SAMPLE_ARTICLES, {
        query: 'SvelteKit is:hidden -is:hidden',
        sort: 'recent',
      }).articles.map((a) => a.id),
    ).toEqual(['art-2']);
    expect(() =>
      searchCachedArticles(SAMPLE_ARTICLES, {
        query: 'SvelteKit is:starred',
      }),
    ).toThrow(SearchQueryError);
    expect(() =>
      searchCachedArticles(SAMPLE_ARTICLES, {
        query: 'SvelteKit is:unread,unknown',
      }),
    ).toThrow(SearchQueryError);
    expect(() =>
      searchCachedArticles(SAMPLE_ARTICLES, {
        query: 'SvelteKit -is:saved',
      }),
    ).toThrow(SearchQueryError);
  });
});
