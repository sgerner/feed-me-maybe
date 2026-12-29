import fs from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import {
  clearOfflineSearchTokenCache as clearOfflineSearchTokenCacheFromIndex,
  clearReaderWebStorage,
  OFFLINE_PRIVATE_DATA_CLEARED_EVENT,
} from '#lib/offline/index.ts';
import {
  applyMatchCountDelta,
  buildPinnedSearchHref,
  buildPinnedSearchQuery,
  buildSearchQuery,
  canonicalizeSearchQuery,
  clearOfflineSearchTokenCache,
  clearQueryFilters,
  deriveToolbarStateFromQuery,
  extractPositiveHighlightTerms,
  extractStandaloneNegation,
  findActiveSavedSearchId,
  findActiveTokenBounds,
  formatCategorySearchToken,
  formatFeedPickerLabel,
  getSearchOperatorSuggestions,
  hasPositiveSearchTerms,
  hasSearchCriteria,
  isReadOnlySearchQuery,
  isSavedSearchLoaded,
  isUnreadOnlyStream,
  MAX_SEARCH_LENGTH,
  normalizeFtsSearchQuery,
  parseSearchQuery,
  removeCategoryFromSearchQuery,
  renameCategoryInSearchQuery,
  resolveClientSearchSort,
  resolveEffectiveSearchSort,
  resolveSearchSort,
  searchCachedArticles,
  SearchQueryError,
  setQueryCategoryFilter,
  setQueryCustomDateRange,
  setQueryStateFilter,
  shouldRemoveArticleFromStream,
  shouldRemoveOfflineUpdatedArticle,
  streamIncludesHiddenOrRejectedSearch,
  stripSearchStateFilters,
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
    rank_score: 0.92,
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
    read_at: Date.parse('2026-03-26T09:00:00.000Z'),
    read: true,
    saved: true,
    hidden: false,
    rejected: false,
    rank_score: 0.4,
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
    rank_score: 0.85,
  },
  {
    id: 'art-hide-on-open',
    feed_id: 'feed-web',
    feed_title: 'Frontend Notes',
    feed_category: 'Web',
    feed_enabled: true,
    url: 'https://frontend.example/auto-hidden-read',
    title: 'Auto-hidden read post',
    summary: 'Opened with hide_on_open enabled.',
    published_at: Date.parse('2026-03-18T10:00:00.000Z'),
    read_at: Date.parse('2026-03-27T11:00:00.000Z'),
    read: true,
    saved: false,
    hidden: true,
    hide_on_open: true,
    thumbs_down: false,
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

describe('shared runtime-neutral search-query parser and contract', () => {
  it('contains zero Node or browser-only runtime globals so server, client, and worker layers can import it safely', () => {
    for (const relPath of ['./search-query.ts', './search-dsl.ts']) {
      const source = fs.readFileSync(new URL(relPath, import.meta.url), 'utf8');
      expect(source).not.toMatch(/from\s+['"]node:/);
      expect(source).not.toMatch(/#lib\/server\//);
      expect(source).not.toMatch(/\bBuffer\b/);
      expect(source).not.toMatch(/\bprocess\b/);
      expect(source).not.toMatch(/\bwindow\b/);
      expect(source).not.toMatch(/\bdocument\b/);
    }
  });

  it('enforces last-recognized-state-wins on repeated and comma-separated is: filters and last-wins on positive scalar filters', () => {
    const parsed = parseSearchQuery(
      'from:"Rust Weekly" category:Programming after:2026-03-01 before:2026-04-01 is:unread,saved "async traits" OR svelte -clickbait NOT draft',
    );

    expect(parsed.filters).toEqual({
      feed: 'Rust Weekly',
      category: 'Programming',
      after: Date.parse('2026-03-01T00:00:00.000Z'),
      before: Date.parse('2026-04-01T00:00:00.000Z'),
      saved: true,
    });
    expect(parsed.text).toBe(
      '("async traits" OR "svelte") NOT "clickbait" NOT "draft"',
    );
    expect(resolveSearchSort(parsed, 'relevance')).toBe('relevance');

    // Last positive scalar filter wins while exclusions accumulate
    const repeatedScalars = parseSearchQuery(
      'feed:one feed:two category:sci category:tech domain:alpha.example domain:beta.example -feed:noise -feed:spam -category:ads -category:gossip -domain:evil.org -domain:track.net',
    );
    expect(repeatedScalars.filters).toEqual({
      feed: 'two',
      category: 'tech',
      domain: ['beta.example'],
      excludeFeeds: ['noise', 'spam'],
      excludeCategories: ['ads', 'gossip'],
      excludeDomain: ['evil.org', 'track.net'],
    });

    // Repeated and comma-separated is: state filters: last recognized state always wins
    expect(parseSearchQuery('quantum is:unread is:read').filters).toEqual({
      read: true,
    });
    expect(parseSearchQuery('quantum is:read is:unread').filters).toEqual({
      unread: true,
    });
    expect(parseSearchQuery('quantum is:unread,saved').filters).toEqual({
      saved: true,
    });
    expect(parseSearchQuery('quantum is:saved,unread').filters).toEqual({
      unread: true,
    });
    expect(parseSearchQuery('quantum is:saved is:unread').filters).toEqual({
      unread: true,
    });
    expect(parseSearchQuery('quantum is:hidden is:rejected').filters).toEqual({
      rejected: true,
    });
    expect(parseSearchQuery('quantum is:rejected is:hidden').filters).toEqual({
      hidden: true,
    });
    expect(parseSearchQuery('quantum is:hidden -is:hidden').filters).toEqual({
      excludeHidden: true,
    });
    expect(parseSearchQuery('quantum -is:hidden is:hidden').filters).toEqual({
      hidden: true,
    });
    expect(parseSearchQuery('quantum -is:unread').filters).toEqual({
      read: true,
    });
    expect(parseSearchQuery('quantum NOT is:unread').filters).toEqual({
      read: true,
    });
    expect(parseSearchQuery('quantum -is:read').filters).toEqual({
      unread: true,
    });
    expect(parseSearchQuery('quantum NOT is:read').filters).toEqual({
      unread: true,
    });
    expect(parseSearchQuery('quantum NOT is:hidden').filters).toEqual({
      excludeHidden: true,
    });

    expect(parseSearchQuery('IS:SAVED,UNREAD').filters).toEqual({
      unread: true,
    });
    expect(deriveToolbarStateFromQuery('IS:SAVED,UNREAD').stateFilter).toBe(
      'unread',
    );
    expect(deriveToolbarStateFromQuery('is:unread,saved').stateFilter).toBe(
      'saved',
    );
    expect(
      deriveToolbarStateFromQuery('is:hidden -is:hidden').stateFilter,
    ).toBe('all');
  });

  it('keeps extractStandaloneNegation quote-safe so quoted NOT inside negated phrases never corrupts FTS5 syntax', () => {
    const parsed = parseSearchQuery('-"do NOT click"');
    expect(parsed.text).toBe('NOT "do NOT click"');
    expect(parsed.standaloneNegation).toBe('"do NOT click"');

    const multi = parseSearchQuery('-"alpha NOT beta" NOT gamma');
    expect(multi.text).toBe('NOT "alpha NOT beta" NOT "gamma"');
    expect(multi.standaloneNegation).toBe('"alpha NOT beta" OR "gamma"');

    // Positive query paired with quoted NOT remains valid FTS
    expect(normalizeFtsSearchQuery('rust -"do NOT click"')).toEqual({
      ftsQuery: '"rust" NOT "do NOT click"',
      standaloneNegation: null,
      emptyMatch: false,
    });
    expect(extractStandaloneNegation('"foo" NOT "bar"')).toBeNull();
  });

  it('distinguishes empty queries from filter-only and standalone-negation queries when resolving sort', () => {
    expect(hasPositiveSearchTerms('')).toBe(false);
    expect(hasPositiveSearchTerms('is:saved category:science')).toBe(false);
    expect(hasPositiveSearchTerms('-clickbait')).toBe(false);
    expect(hasPositiveSearchTerms('quantum')).toBe(true);
    expect(hasPositiveSearchTerms('title:quantum')).toBe(true);

    // Empty queries coerce to recent; non-empty filter/negation queries preserve relevance or recent
    expect(hasSearchCriteria(parseSearchQuery('   '))).toBe(false);
    expect(resolveSearchSort(parseSearchQuery('   '), 'relevance')).toBe(
      'recent',
    );
    expect(resolveClientSearchSort('   ', 'relevance')).toBe('recent');

    expect(hasSearchCriteria(parseSearchQuery('is:saved'))).toBe(true);
    expect(resolveSearchSort(parseSearchQuery('is:saved'), 'relevance')).toBe(
      'relevance',
    );
    expect(resolveSearchSort(parseSearchQuery('is:saved'), 'recent')).toBe(
      'recent',
    );
    expect(resolveSearchSort(parseSearchQuery('-clickbait'), 'relevance')).toBe(
      'relevance',
    );
    expect(resolveEffectiveSearchSort('is:saved', null)).toBe('recent');
    expect(resolveEffectiveSearchSort('is:saved', 'relevance')).toBe(
      'relevance',
    );
    expect(resolveEffectiveSearchSort('is:saved', 'recent')).toBe('recent');
    expect(resolveEffectiveSearchSort('is:saved', 'oldest')).toBe('oldest');
    expect(resolveEffectiveSearchSort('quantum', null)).toBe('relevance');
  });

  it('rejects empty, unsupported, and negated unsupported is: tokens identically in parseSearchQuery and searchCachedArticles without ever dropping them', () => {
    const invalidIsQueries = [
      { query: 'is:', message: 'is requires a value' },
      { query: 'is:""', message: 'is requires a value' },
      { query: 'is:,', message: 'is requires a value' },
      { query: 'is:unread,', message: 'is requires a value' },
      { query: 'is:starred', message: 'Unsupported is:starred filter' },
      {
        query: 'quantum is:unread,starred',
        message: 'Unsupported is:starred filter',
      },
      {
        query: 'quantum is:unread is:starred',
        message: 'Unsupported is:starred filter',
      },
      { query: '-is:saved', message: 'Unsupported -is:saved filter' },
      { query: '-is:rejected', message: 'Unsupported -is:rejected filter' },
      { query: '-is:starred', message: 'Unsupported is:starred filter' },
      { query: 'NOT is:saved', message: 'Unsupported -is:saved filter' },
    ];

    for (const { query, message } of invalidIsQueries) {
      expect(() => parseSearchQuery(query), `parse "${query}"`).toThrowError(
        new SearchQueryError(message),
      );
      expect(
        () => searchCachedArticles(SAMPLE_ARTICLES, { query }),
        `offline "${query}"`,
      ).toThrowError(new SearchQueryError(message));
      // Normalization helpers never silently strip invalid is: tokens
      expect(() =>
        parseSearchQuery(stripSearchStateFilters(query)),
      ).toThrowError(new SearchQueryError(message));
      expect(() =>
        parseSearchQuery(canonicalizeSearchQuery(query)),
      ).toThrowError(new SearchQueryError(message));
    }

    expect(() => parseSearchQuery('feed:')).toThrowError(
      new SearchQueryError('feed requires a value'),
    );
    expect(() => parseSearchQuery('category:""')).toThrowError(
      new SearchQueryError('category requires a value'),
    );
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

  it('identifies read-only queries under last-recognized-state-wins while excluding quoted phrases and invalid queries', () => {
    expect(isReadOnlySearchQuery('is:read')).toBe(true);
    expect(isReadOnlySearchQuery('quantum is:read')).toBe(true);
    expect(isReadOnlySearchQuery('is:unread is:read')).toBe(true);
    expect(isReadOnlySearchQuery('is:saved,read')).toBe(true);
    expect(isReadOnlySearchQuery('is:saved is:READ')).toBe(true);
    expect(isReadOnlySearchQuery('quantum -is:unread')).toBe(true);
    expect(isReadOnlySearchQuery('quantum NOT is:unread')).toBe(true);

    expect(isReadOnlySearchQuery('is:read,saved')).toBe(false);
    expect(isReadOnlySearchQuery('is:read,unread')).toBe(false);
    expect(isReadOnlySearchQuery('is:read is:unread')).toBe(false);
    expect(isReadOnlySearchQuery('is:read -is:read')).toBe(false);
    expect(isReadOnlySearchQuery('is:read is:starred')).toBe(false);
    expect(isReadOnlySearchQuery('is:saved')).toBe(false);
    expect(isReadOnlySearchQuery('quantum')).toBe(false);
    expect(isReadOnlySearchQuery('"is:read"')).toBe(false);
  });

  it('derives toolbar state filters and canonicalizes repeated or comma-separated is: tokens to their effective last state', () => {
    expect(deriveToolbarStateFromQuery('quantum').stateFilter).toBe('all');
    expect(deriveToolbarStateFromQuery('quantum is:saved').stateFilter).toBe(
      'saved',
    );
    expect(
      deriveToolbarStateFromQuery('quantum is:unread,saved').stateFilter,
    ).toBe('saved');
    expect(
      deriveToolbarStateFromQuery('quantum is:saved is:unread').stateFilter,
    ).toBe('unread');
    expect(stripSearchStateFilters('quantum is:unread,starred')).toBe(
      'quantum is:unread,starred',
    );

    expect(
      stripSearchStateFilters(
        'quantum is:unread,saved category:science is:hidden "is:read"',
      ),
    ).toBe('quantum category:science "is:read"');
    expect(stripSearchStateFilters('quantum is:unread,saved "is:read"')).toBe(
      'quantum "is:read"',
    );

    expect(canonicalizeSearchQuery('quantum is:unread,saved')).toBe(
      'quantum is:saved',
    );
    expect(canonicalizeSearchQuery('quantum is:saved is:unread')).toBe(
      'quantum is:unread',
    );
    expect(canonicalizeSearchQuery('is:saved,unread quantum')).toBe(
      'quantum is:unread',
    );
    expect(canonicalizeSearchQuery('IS:UNREAD quantum IS:SAVED')).toBe(
      'quantum is:saved',
    );
    expect(canonicalizeSearchQuery('quantum -is:unread')).toBe(
      'quantum is:read',
    );
    expect(canonicalizeSearchQuery('quantum is:hidden -is:hidden')).toBe(
      'quantum -is:hidden',
    );

    // Toolbar derivation also reflects last-wins on state, feed, category, and date presets
    expect(
      deriveToolbarStateFromQuery(
        'quantum feed:"Rust Weekly" feed:"Frontend Notes" category:Programming category:Web is:saved is:read after:24h after:7d',
      ),
    ).toMatchObject({
      stateFilter: 'read',
      feedValue: 'Frontend Notes',
      categoryValue: 'Web',
      datePreset: '7d',
    });
    expect(
      deriveToolbarStateFromQuery('quantum after:7d before:2026-04-01'),
    ).toMatchObject({
      datePreset: 'custom',
    });
  });
});

describe('offline searchCachedArticles parity with server scopes, DSL, and ranking', () => {
  it('evaluates feed, category, DSL field/domain/url, quoted phrase, OR, negation, repeated filters, and date filters offline', () => {
    expect(
      searchCachedArticles(SAMPLE_ARTICLES, {
        query: 'category:security',
      }).articles.map((a) => a.id),
    ).toEqual(['art-3']);

    expect(
      searchCachedArticles(SAMPLE_ARTICLES, {
        query: setQueryStateFilter(
          setQueryCategoryFilter('', 'Deep "Tech" Briefs'),
          'unread',
        ),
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
    ).toEqual(['art-2', 'art-hide-on-open']);

    expect(
      searchCachedArticles(SAMPLE_ARTICLES, {
        query: '"distributed systems" -svelte',
      }).articles.map((a) => a.id),
    ).toEqual(['art-1']);

    expect(
      searchCachedArticles(SAMPLE_ARTICLES, {
        query: 'cafe OR hardening',
        sort: 'recent',
      }).articles.map((a) => a.id),
    ).toEqual(['art-3', 'art-1']);

    expect(
      searchCachedArticles(SAMPLE_ARTICLES, {
        query: 'domain:frontend.example domain:rustweekly.example title:async',
      }).articles.map((a) => a.id),
    ).toEqual(['art-1']);

    // Repeated feed/category filters use last-wins offline
    expect(
      searchCachedArticles(SAMPLE_ARTICLES, {
        query: 'feed:"Rust Weekly" feed:"Frontend Notes" is:read',
        sort: 'recent',
      }).articles.map((a) => a.id),
    ).toEqual(['art-hide-on-open', 'art-2']);
  });

  it('preserves pure hide_on_open read stories in default and is:read scopes, enforces last-state-wins on repeated is: tokens, and orders is:read by read_at', () => {
    expect(
      searchCachedArticles(SAMPLE_ARTICLES, {
        query: 'is:read',
        sort: 'recent',
      }).articles.map((a) => a.id),
    ).toEqual(['art-hide-on-open', 'art-2']);

    // Last recognized state wins: is:unread,saved -> saved (both art-3 and read art-2); is:saved,unread -> unread (art-3 and art-1)
    expect(
      searchCachedArticles(SAMPLE_ARTICLES, {
        query: 'is:unread,saved',
        sort: 'recent',
      }).articles.map((a) => a.id),
    ).toEqual(['art-3', 'art-2']);

    expect(
      searchCachedArticles(SAMPLE_ARTICLES, {
        query: 'is:saved,unread',
        sort: 'recent',
      }).articles.map((a) => a.id),
    ).toEqual(['art-3', 'art-1']);

    expect(
      searchCachedArticles(SAMPLE_ARTICLES, {
        query: 'is:unread is:read',
        sort: 'recent',
      }).articles.map((a) => a.id),
    ).toEqual(['art-hide-on-open', 'art-2']);

    expect(
      searchCachedArticles(SAMPLE_ARTICLES, {
        query: 'is:hidden',
        sort: 'recent',
      }).articles.map((a) => a.id),
    ).toEqual(['art-rejected', 'art-hidden', 'art-hide-on-open']);

    expect(
      searchCachedArticles(SAMPLE_ARTICLES, {
        query: 'is:hidden -is:hidden',
        sort: 'recent',
      }).articles.map((a) => a.id),
    ).toEqual(['art-3', 'art-2', 'art-1']);

    expect(
      searchCachedArticles(SAMPLE_ARTICLES, {
        query: 'is:hidden is:rejected',
      }).articles.map((a) => a.id),
    ).toEqual(['art-rejected']);
  });

  it('sorts Newest by published_at ?? fetched_at descending and Relevance by field-weighted + personalized ranking', () => {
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

    // Filter-only relevance ranks higher-scored art-3 above lower-scored art-2, while recent orders by timestamp
    expect(
      searchCachedArticles(SAMPLE_ARTICLES, {
        query: 'is:saved',
        sort: 'relevance',
      }).articles.map((a) => a.id),
    ).toEqual(['art-3', 'art-2']);
  });

  it('retains all read and unread saved bookmarks when 150 ranked unread stories precede them in cache', () => {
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
      { length: 8 },
      (_, idx) => ({
        id: `saved-${idx}`,
        url: `https://example.com/saved-${idx}`,
        title: `Saved bookmark ${idx}`,
        published_at: 1_690_000_000_000 + idx * 1000,
        read: idx % 2 === 0,
        saved: true,
      }),
    );

    const result = searchCachedArticles([...unreadStories, ...savedBookmarks], {
      query: 'is:saved',
      sort: 'recent',
    });
    expect(result.articles).toHaveLength(8);
    expect(result.articles[0].id).toBe('saved-7');
    expect(result.articles.at(-1)?.id).toBe('saved-0');
  });
});

describe('unread, history, and triage removal rules across streams', () => {
  it('derives unread-only mode from unreadOnly prop or feed unread params while excluding mixed, saved, and boost views', () => {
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
        pathname: '/feeds/feed-1',
        unreadOnly: true,
        loadMoreSearchParams: { unread: '1' },
        feedbackMode: 'boost',
      }),
    ).toBe(false);
  });

  it('removes newly read, unsaved, unread-in-history, and restored cards in matching scoped streams while preserving valid cards', () => {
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
    expect(shouldRemoveArticleFromStream('unread', { historyOnly: true })).toBe(
      true,
    );
    expect(shouldRemoveArticleFromStream('hide', { historyOnly: true })).toBe(
      true,
    );
    expect(shouldRemoveArticleFromStream('boost', { historyOnly: true })).toBe(
      false,
    );
    expect(shouldRemoveArticleFromStream('hide', { unreadOnly: false })).toBe(
      true,
    );
    expect(
      shouldRemoveArticleFromStream('thumbs_down', { unreadOnly: false }),
    ).toBe(true);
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

  it('preserves pure hide_on_open items in history offline updates while removing unread or manually hidden items', () => {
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
  });
});

describe('is: state token composition and toolbar state derivation', () => {
  it('derives the last recognized state filter and replaces prior unquoted is: tokens while preserving quoted phrases and invalid tokens', () => {
    expect(
      deriveToolbarStateFromQuery('quantum is:unread is:read').stateFilter,
    ).toBe('read');
    expect(stripSearchStateFilters('quantum is:unread is:read')).toBe(
      'quantum',
    );
    expect(
      deriveToolbarStateFromQuery('is:SAVED quantum is:unread').stateFilter,
    ).toBe('unread');
    expect(stripSearchStateFilters('is:SAVED quantum is:unread')).toBe(
      'quantum',
    );
    expect(
      deriveToolbarStateFromQuery('quantum is:unread,saved').stateFilter,
    ).toBe('saved');
    expect(stripSearchStateFilters('quantum is:unread,saved')).toBe('quantum');
    expect(deriveToolbarStateFromQuery('quantum -is:hidden').stateFilter).toBe(
      'all',
    );
    expect(canonicalizeSearchQuery('quantum -is:hidden')).toBe(
      'quantum -is:hidden',
    );
    expect(stripSearchStateFilters('quantum is:starred')).toBe(
      'quantum is:starred',
    );
    expect(canonicalizeSearchQuery('quantum is:starred')).toBe(
      'quantum is:starred',
    );
    expect(deriveToolbarStateFromQuery('quantum "is:unread"').stateFilter).toBe(
      'all',
    );
    expect(stripSearchStateFilters('quantum "is:unread"')).toBe(
      'quantum "is:unread"',
    );

    expect(canonicalizeSearchQuery('is:UNREAD quantum is:saved')).toBe(
      'quantum is:saved',
    );
    expect(buildSearchQuery('quantum is:saved is:read', 'unread')).toBe(
      'quantum is:unread',
    );
    expect(buildSearchQuery('quantum is:unread,saved', 'read')).toBe(
      'quantum is:read',
    );
    expect(buildSearchQuery('quantum is:unread,saved', null)).toBe(
      'quantum is:unread,saved',
    );
    expect(buildSearchQuery('quantum is:unread is:read', 'all')).toBe(
      'quantum',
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
  it('builds is:unread links for unscoped or -is:hidden pinned searches and preserves explicit state and sort operators', () => {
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
    // Repeated state tokens canonicalize to the last winning explicit state without appending is:unread,
    // while -is:hidden-only pinned searches still open in unread scope to match their unread badge.
    expect(buildPinnedSearchQuery('quantum is:unread,saved')).toBe(
      'quantum is:saved',
    );
    expect(buildPinnedSearchQuery('quantum is:hidden -is:hidden')).toBe(
      'quantum is:unread',
    );
  });

  it('matches unscoped saved searches on both Unread and Everything while giving precedence to exact canonical and sort matches', () => {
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
    const repeatedEndsSaved: SavedSearchQueryTarget = {
      id: 'search-ends-saved',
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

    // Under last-state-wins, `quantum is:unread,saved` canonicalizes to `quantum is:saved`
    expect(
      findActiveSavedSearchId([unscoped, repeatedEndsSaved], {
        query: 'quantum is:saved',
        sort: 'relevance',
      }),
    ).toBe('search-ends-saved');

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

    // Filter-only and DSL saved searches preserve relevance vs recent sort
    const categoryRelevance: SavedSearchQueryTarget = {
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
      findActiveSavedSearchId([categoryRelevance, categoryRecent], {
        query: 'category:science is:unread',
        sort: null,
      }),
    ).toBe('cat-science-recent');
    expect(
      findActiveSavedSearchId([categoryRelevance, categoryRecent], {
        query: 'category:science is:unread',
        sort: 'relevance',
      }),
    ).toBe('cat-science');
    expect(
      findActiveSavedSearchId([categoryRelevance, categoryRecent], {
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

    expect(setQueryStateFilter(setQueryCategoryFilter('', ''), 'unread')).toBe(
      'is:unread',
    );
    expect(
      setQueryStateFilter(setQueryCategoryFilter('', 'science'), 'unread'),
    ).toBe('category:science is:unread');
    expect(
      setQueryStateFilter(setQueryCategoryFilter('', 'Sci "Fi" Lab'), 'unread'),
    ).toBe('category:"Sci ""Fi"" Lab" is:unread');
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
      deriveToolbarStateFromQuery('rust category:"Engineering & Infra"')
        .categoryValue,
    ).toBe('Engineering & Infra');
    expect(
      parseSearchQuery('rust category:"Engineering & Infra"').filters.category,
    ).toBe('Engineering & Infra');
    expect(
      setQueryCategoryFilter('rust category:"Engineering & Infra"', ''),
    ).toBe('rust');
    expect(
      deriveToolbarStateFromQuery('"category:Tech" wasm').categoryValue,
    ).toBe('');
    expect(
      parseSearchQuery('"category:Tech" wasm').filters.category,
    ).toBeUndefined();
  });
});

describe('offline search evaluator and parser edge cases', () => {
  it('rejects empty comma state lists and resolves sort consistently', () => {
    expect(() => parseSearchQuery('is:,,,')).toThrow(SearchQueryError);

    const emptyParsed = parseSearchQuery('');
    expect(resolveSearchSort(emptyParsed)).toBe('recent');
    expect(resolveSearchSort(emptyParsed, 'relevance')).toBe('recent');

    const filterOnly = parseSearchQuery('is:unread');
    expect(resolveSearchSort(filterOnly)).toBe('recent');
    expect(resolveSearchSort(filterOnly, 'relevance')).toBe('relevance');
    expect(resolveSearchSort(filterOnly, 'recent')).toBe('recent');
    expect(resolveSearchSort(filterOnly, 'oldest')).toBe('oldest');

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
    expect(canonicalizeSearchQuery('quantum is:starred')).toBe(
      'quantum is:starred',
    );
    expect(stripSearchStateFilters('quantum is:starred')).toBe(
      'quantum is:starred',
    );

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

  it('strips matching category filters in removeCategoryFromSearchQuery while preserving remaining terms and quoted literals', () => {
    expect(removeCategoryFromSearchQuery('category:Tech', 'Tech')).toBe('');
    expect(
      removeCategoryFromSearchQuery(
        'category:"Systems & Engineering"',
        'systems & engineering',
      ),
    ).toBe('');
    expect(
      removeCategoryFromSearchQuery(
        'category:"Systems & Engineering" is:unread',
        'Systems & Engineering',
      ),
    ).toBe('is:unread');
    expect(
      removeCategoryFromSearchQuery(
        'rust category:"Engineering & Infra" -hype',
        'Engineering & Infra',
      ),
    ).toBe('rust -hype');
    expect(removeCategoryFromSearchQuery('-category:Tech rust', 'tech')).toBe(
      'rust',
    );
    expect(
      removeCategoryFromSearchQuery('NOT category:Tech rust', 'Tech'),
    ).toBe('rust');
    expect(removeCategoryFromSearchQuery('category:Tech OR rust', 'Tech')).toBe(
      'rust',
    );
    expect(removeCategoryFromSearchQuery('rust OR category:Tech', 'Tech')).toBe(
      'rust',
    );
    expect(
      removeCategoryFromSearchQuery('"category:Tech" category:Tech', 'Tech'),
    ).toBe('"category:Tech"');
    expect(
      removeCategoryFromSearchQuery('category:Tech is:unread', 'TECH', {
        caseInsensitive: false,
      }),
    ).toBe('category:Tech is:unread');
    expect(removeCategoryFromSearchQuery('category:AI is:unread', 'Tech')).toBe(
      'category:AI is:unread',
    );
  });
});

describe('lazy offline field tokenization and revision/hash token cache', () => {
  it('skips summary and content HTML bodies on title: and author: queries and pre-folds query words once', () => {
    clearOfflineSearchTokenCache();

    let summaryReads = 0;
    let contentReads = 0;
    let titleReads = 0;
    let authorReads = 0;

    const corpus: CachedSearchableArticle[] = Array.from(
      { length: 24 },
      (_, idx) => {
        const article: CachedSearchableArticle = {
          id: `lazy-${idx}`,
          scope: 'scope-lazy',
          url: `https://example.com/lazy-${idx}`,
          title: idx % 3 === 0 ? 'Café compiler architecture' : 'Weekly notes',
          author: idx % 4 === 0 ? 'Renée Hopper' : 'Bob Builder',
          published_at: 1_700_000_000_000 + idx * 1_000,
          read: false,
          saved: false,
          hidden: false,
        };
        Object.defineProperties(article, {
          title: {
            enumerable: true,
            get() {
              titleReads += 1;
              return idx % 3 === 0
                ? 'Café compiler architecture'
                : 'Weekly notes';
            },
          },
          author: {
            enumerable: true,
            get() {
              authorReads += 1;
              return idx % 4 === 0 ? 'Renée Hopper' : 'Bob Builder';
            },
          },
          summary: {
            enumerable: true,
            get() {
              summaryReads += 1;
              return `<p>${'summary markup '.repeat(120)}</p>`;
            },
          },
          content: {
            enumerable: true,
            get() {
              contentReads += 1;
              return `<article><p>${'deep html body '.repeat(600)}</p></article>`;
            },
          },
        });
        return article;
      },
    );

    const normalizeSpy = vi.spyOn(String.prototype, 'normalize');
    try {
      const titleHit = searchCachedArticles(corpus, {
        query: 'title:"Café compiler" -title:obsolete',
        sort: 'relevance',
      });
      expect(titleHit.articles.map((a) => a.id)).toEqual([
        'lazy-21',
        'lazy-18',
        'lazy-15',
        'lazy-12',
        'lazy-9',
        'lazy-6',
        'lazy-3',
        'lazy-0',
      ]);
      expect(summaryReads).toBe(0);
      expect(contentReads).toBe(0);
      expect(authorReads).toBe(0);
      expect(titleReads).toBe(24);
      // 3 query words ('Café', 'compiler', 'obsolete') folded once + 24 title strings folded once = 27 NFD calls
      expect(normalizeSpy).toHaveBeenCalledTimes(27);

      normalizeSpy.mockClear();
      const authorHit = searchCachedArticles(corpus, {
        query: 'author:Renée -author:Bot',
        sort: 'relevance',
      });
      expect(authorHit.articles.map((a) => a.id)).toEqual([
        'lazy-20',
        'lazy-16',
        'lazy-12',
        'lazy-8',
        'lazy-4',
        'lazy-0',
      ]);
      expect(summaryReads).toBe(0);
      expect(contentReads).toBe(0);
      expect(titleReads).toBe(24);
      expect(authorReads).toBe(24);
      // 2 query words ('Renée', 'Bot') folded once + 24 author strings folded once = 26 NFD calls
      expect(normalizeSpy).toHaveBeenCalledTimes(26);

      // Re-running title query over fresh clones with same (scope, id) only folds the query word once and reuses all 24 title token slots
      normalizeSpy.mockClear();
      const clonedForTitle: CachedSearchableArticle[] = corpus.map(
        (_, idx) => ({
          id: `lazy-${idx}`,
          scope: 'scope-lazy',
          url: `https://example.com/lazy-${idx}`,
          title: idx % 3 === 0 ? 'Café compiler architecture' : 'Weekly notes',
          author: idx % 4 === 0 ? 'Renée Hopper' : 'Bob Builder',
          summary: `<p>${'summary markup '.repeat(120)}</p>`,
          content: `<article><p>${'deep html body '.repeat(600)}</p></article>`,
          published_at: 1_700_000_000_000 + idx * 1_000,
        }),
      );
      const cachedTitleHit = searchCachedArticles(clonedForTitle, {
        query: 'title:architecture',
        sort: 'recent',
      });
      expect(cachedTitleHit.articles.map((a) => a.id)).toEqual(
        titleHit.articles.map((a) => a.id),
      );
      expect(normalizeSpy).toHaveBeenCalledTimes(1);
    } finally {
      normalizeSpy.mockRestore();
      clearOfflineSearchTokenCache();
    }
  });

  it('reuses cached tokens across cloned snapshots and sort toggles while invalidating updated bodies and feed/category metadata', () => {
    clearOfflineSearchTokenCache();

    const makeSnapshot = (overrides?: {
      content?: string;
      updatedAt?: number;
      scope?: string;
    }): CachedSearchableArticle[] => [
      {
        id: 'doc-1',
        scope: overrides?.scope ?? 'user-alpha',
        url: 'https://systems.example/doc-1',
        title: 'Kernel scheduling overview',
        author: 'Ada Lovelace',
        summary: '<p>Short <em>digest</em> preview.</p>',
        content:
          overrides?.content ??
          '<div><p>Initial RSS teaser with <strong>ebpf</strong> instrumentation &amp; tracing.</p></div>',
        categories: '["kernel"]',
        feed_id: 'feed-sys',
        published_at: 1_710_000_000_000,
        updatedAt: overrides?.updatedAt ?? 100,
      },
    ];

    const feedsV1 = [
      {
        id: 'feed-sys',
        title: 'Systems Journal',
        category: 'Infrastructure',
        enabled: true,
      },
    ];
    const feedsV2 = [
      {
        id: 'feed-sys',
        title: 'Observability Weekly',
        category: 'Telemetry',
        enabled: true,
      },
    ];

    const normalizeSpy = vi.spyOn(String.prototype, 'normalize');
    try {
      // Cold unscoped search populates all 6 field token slots
      const coldRelevance = searchCachedArticles(makeSnapshot(), {
        query: 'ebpf',
        sort: 'relevance',
        feeds: feedsV1,
      });
      expect(coldRelevance.articles.map((a) => a.id)).toEqual(['doc-1']);
      const coldCalls = normalizeSpy.mock.calls.length;
      expect(coldCalls).toBe(7); // 1 query word + 6 non-empty fields

      // Toggling sort to recent and running a new unscoped query on fresh clones reuses all 6 cached field token arrays
      normalizeSpy.mockClear();
      const warmRecent = searchCachedArticles(
        makeSnapshot({ updatedAt: 200 }),
        {
          query: 'ebpf',
          sort: 'recent',
          feeds: feedsV1,
        },
      );
      expect(warmRecent.articles.map((a) => a.id)).toEqual(['doc-1']);
      expect(normalizeSpy).toHaveBeenCalledTimes(1); // Only query word 'ebpf'

      // Updated feed metadata recomputes feedTitle and category while reusing cached content/title/author/summary tokens
      normalizeSpy.mockClear();
      const feedRenamed = searchCachedArticles(makeSnapshot(), {
        query: 'observability telemetry ebpf',
        sort: 'relevance',
        feeds: feedsV2,
      });
      expect(feedRenamed.articles.map((a) => a.id)).toEqual(['doc-1']);
      // 3 query words + 2 changed metadata fields (feedTitle + category) = 5 calls; content HTML was NOT re-tokenized
      expect(normalizeSpy).toHaveBeenCalledTimes(5);

      // Crawled body hydration (different length) invalidates content slot automatically
      normalizeSpy.mockClear();
      const hydrated = makeSnapshot({
        content:
          '<article><script>window.hidden="trap"</script><p>Full crawled article discussing <strong>quorum</strong> consensus &mdash; zero-copy IO.</p></article>',
        updatedAt: 300,
      });
      expect(
        searchCachedArticles(hydrated, {
          query: 'quorum -trap',
          feeds: feedsV2,
        }).articles.map((a) => a.id),
      ).toEqual(['doc-1']);
      expect(
        searchCachedArticles(hydrated, {
          query: 'ebpf',
          feeds: feedsV2,
        }).articles,
      ).toHaveLength(0);
      // Verify content slot was recomputed once and reused on the second query over hydrated body
      normalizeSpy.mockClear();
      expect(
        searchCachedArticles(
          makeSnapshot({
            content: hydrated[0]!.content ?? '',
            updatedAt: 300,
          }),
          {
            query: 'quorum',
            feeds: feedsV2,
          },
        ).articles.map((a) => a.id),
      ).toEqual(['doc-1']);
      expect(normalizeSpy).toHaveBeenCalledTimes(1);

      // Same-length body edit also invalidates via 53-bit text hash
      const sameLenA = '<p>alpha token</p>';
      const sameLenB = '<p>bravo token</p>';
      expect(sameLenA.length).toBe(sameLenB.length);
      expect(
        searchCachedArticles(makeSnapshot({ content: sameLenA }), {
          query: 'alpha',
          feeds: feedsV2,
        }).articles.map((a) => a.id),
      ).toEqual(['doc-1']);
      expect(
        searchCachedArticles(makeSnapshot({ content: sameLenB }), {
          query: 'bravo -alpha',
          feeds: feedsV2,
        }).articles.map((a) => a.id),
      ).toEqual(['doc-1']);
    } finally {
      normalizeSpy.mockRestore();
      clearOfflineSearchTokenCache();
    }
  });

  it('uses only WeakMap for articles without an id, bounds the keyed LRU Map at 512 entries, isolates scopes, and clears on private-data-cleared', () => {
    clearOfflineSearchTokenCache();
    expect(clearOfflineSearchTokenCacheFromIndex).toBe(
      clearOfflineSearchTokenCache,
    );

    const normalizeSpy = vi.spyOn(String.prototype, 'normalize');
    try {
      // 1. Articles without an id use WeakMap only (same reference hits cache; fresh clone misses Map and never collides)
      const idlessObj = {
        id: '',
        scope: 'user-alpha',
        url: 'https://example.com/no-id',
        title: 'Ephemeral draft',
        content: '<p>Unindexed <b>scratchpad</b> paragraph.</p>',
      } satisfies CachedSearchableArticle;

      expect(
        searchCachedArticles([idlessObj], { query: 'scratchpad' }).articles,
      ).toHaveLength(1);
      normalizeSpy.mockClear();
      // Same object reference hits WeakMap
      expect(
        searchCachedArticles([idlessObj], { query: 'scratchpad' }).articles,
      ).toHaveLength(1);
      expect(normalizeSpy).toHaveBeenCalledTimes(1); // Only query word

      // Fresh clone without an id does NOT hit Map
      normalizeSpy.mockClear();
      const idlessClone = { ...idlessObj };
      expect(
        searchCachedArticles([idlessClone], { query: 'scratchpad' }).articles,
      ).toHaveLength(1);
      expect(normalizeSpy.mock.calls.length).toBeGreaterThan(1);

      // 2. Scope isolation: user-b with same article id does not reuse user-a entry
      clearOfflineSearchTokenCache();
      const makeScoped = (scope: string): CachedSearchableArticle => ({
        id: 'shared-id',
        scope,
        url: 'https://example.com/shared',
        title: 'Scoped title',
        content: '<p>Scoped body needle</p>',
      });
      searchCachedArticles([makeScoped('user-a')], { query: 'needle' });
      normalizeSpy.mockClear();
      searchCachedArticles([makeScoped('user-b')], { query: 'needle' });
      expect(normalizeSpy).toHaveBeenCalledTimes(3); // query + title + content

      // 3. Bounded 512-entry LRU Map eviction
      clearOfflineSearchTokenCache();
      const makeEntry = (idx: number): CachedSearchableArticle => ({
        id: `lru-${idx}`,
        scope: 'user-lru',
        url: `https://example.com/lru-${idx}`,
        title: `Heading ${idx}`,
        content: `<p>Payload item ${idx} marker</p>`,
      });
      const initial512 = Array.from({ length: 512 }, (_, idx) =>
        makeEntry(idx),
      );
      searchCachedArticles(initial512, { query: 'nomatch' });

      // Touch lru-0 so it moves to MRU, leaving lru-1 as the oldest LRU entry
      normalizeSpy.mockClear();
      searchCachedArticles([makeEntry(0)], { query: 'nomatch' });
      expect(normalizeSpy).toHaveBeenCalledTimes(1); // Cache hit on lru-0

      // Insert lru-512 -> evicts oldest entry (lru-1), keeping lru-0 cached
      searchCachedArticles([makeEntry(512)], { query: 'nomatch' });

      normalizeSpy.mockClear();
      searchCachedArticles([makeEntry(0)], { query: 'nomatch' });
      expect(normalizeSpy).toHaveBeenCalledTimes(1); // lru-0 still cached!

      normalizeSpy.mockClear();
      searchCachedArticles([makeEntry(1)], { query: 'nomatch' });
      expect(normalizeSpy).toHaveBeenCalledTimes(3); // lru-1 was evicted and re-tokenized!

      // 4. Clearing via feed-me-maybe:private-data-cleared (and clearReaderWebStorage) clears the Map
      const eventBus = new EventTarget();
      vi.stubGlobal(
        'addEventListener',
        eventBus.addEventListener.bind(eventBus),
      );
      vi.stubGlobal('dispatchEvent', eventBus.dispatchEvent.bind(eventBus));

      clearOfflineSearchTokenCache();
      searchCachedArticles([makeEntry(42)], { query: 'marker' });
      normalizeSpy.mockClear();
      searchCachedArticles([makeEntry(42)], { query: 'marker' });
      expect(normalizeSpy).toHaveBeenCalledTimes(1); // Warm hit before clear

      clearReaderWebStorage();
      normalizeSpy.mockClear();
      searchCachedArticles([makeEntry(42)], { query: 'marker' });
      expect(normalizeSpy).toHaveBeenCalledTimes(3); // Re-tokenized after OFFLINE_PRIVATE_DATA_CLEARED_EVENT

      // Direct CustomEvent dispatch also clears cached entries
      normalizeSpy.mockClear();
      searchCachedArticles([makeEntry(42)], { query: 'marker' });
      expect(normalizeSpy).toHaveBeenCalledTimes(1);

      eventBus.dispatchEvent(
        new CustomEvent(OFFLINE_PRIVATE_DATA_CLEARED_EVENT),
      );
      normalizeSpy.mockClear();
      searchCachedArticles([makeEntry(42)], { query: 'marker' });
      expect(normalizeSpy).toHaveBeenCalledTimes(3);
    } finally {
      normalizeSpy.mockRestore();
      vi.unstubAllGlobals();
      clearOfflineSearchTokenCache();
    }
  });

  it('maintains 100% result, relevance-score, and tie-break parity between cold and warm cached evaluations', () => {
    const feeds = [
      {
        id: 'f-rust',
        title: 'Rust &amp; Wasm Weekly',
        category: 'Systems',
        enabled: true,
      },
      {
        id: 'f-ml',
        title: 'Café AI Digest',
        category: 'Research',
        enabled: true,
      },
    ];
    const buildCorpus = (): CachedSearchableArticle[] => [
      {
        id: 'p-1',
        scope: 'parity',
        feed_id: 'f-rust',
        url: 'https://rust.example/1',
        title: 'Naïve async traits &amp; compilers',
        author: '<b>Renée</b> Adams',
        summary: '<p> Résumé of <code>async traits</code> stabilization. </p>',
        content:
          '<script>const hidden = "async traits";</script><p>Async traits unlock ergonomic services.</p>',
        categories: '["compilers","rust"]',
        published_at: 1_710_000_005_000,
        offline_rank_score: 18,
      },
      {
        id: 'p-2',
        scope: 'parity',
        feed_id: 'f-ml',
        url: 'https://ml.example/2',
        title: 'Distributed inference engines',
        author: 'Carlos',
        summary:
          '<style>.secret{content:"naive"}</style><p>Throughput guide</p>',
        content:
          '<![CDATA[<p> Café latency &mdash; async traits comparison. </p>]]>',
        categories: '["inference"]',
        published_at: 1_710_000_010_000,
        offline_rank_score: 42,
      },
      {
        id: 'p-3',
        scope: 'parity',
        feed_id: 'f-ml',
        url: 'https://ml.example/3',
        title: 'Hidden inference draft',
        author: 'Renée Adams',
        content: '<p>Async traits in hidden items.</p>',
        published_at: 1_710_000_010_000,
        hidden: true,
        offline_rank_score: 90,
      },
    ];

    const queries = [
      '"async traits"',
      'naive OR cafe',
      'title:naive author:renee',
      'content:"ergonomic services" -secret',
      'wasm systems',
      'cafe -title:naive',
      'NOT compilers',
      'author:renee is:hidden',
    ];

    for (const query of queries) {
      for (const sort of ['relevance', 'recent'] as const) {
        clearOfflineSearchTokenCache();
        const cold = searchCachedArticles(buildCorpus(), {
          query,
          sort,
          feeds,
          now: 1_710_050_000_000,
        });
        // Warm run over fresh clones after priming with a different query
        const warm = searchCachedArticles(buildCorpus(), {
          query,
          sort,
          feeds,
          now: 1_710_050_000_000,
        });
        expect(
          warm.articles.map((a) => a.id),
          `warm vs cold parity for "${query}" (${sort})`,
        ).toEqual(cold.articles.map((a) => a.id));
        expect(warm.total).toBe(cold.total);
        expect(warm.sort).toBe(cold.sort);
      }
    }
    clearOfflineSearchTokenCache();
  });

  it('matches exact feed IDs strictly without bleeding into substring-matching titles, disambiguates duplicate labels, and sorts oldest-first', () => {
    const feeds = [
      {
        id: 'feed-go',
        title: 'Go',
        url: 'https://go.dev/blog/feed.atom',
        siteUrl: 'https://go.dev/',
        category: 'Engineering',
      },
      {
        id: 'feed-google',
        title: 'Google Cloud Blog',
        url: 'https://cloud.google.com/blog/rss',
        siteUrl: 'https://cloud.google.com/',
        category: 'Engineering',
      },
      {
        id: 'feed-eng-a',
        title: 'Engineering Blog',
        url: 'https://alpha.example.com/feed.xml',
        siteUrl: 'https://alpha.example.com/',
        category: 'Engineering',
      },
      {
        id: 'feed-eng-b',
        title: 'Engineering Blog',
        url: 'https://beta.example.com/rss.xml',
        siteUrl: 'https://beta.example.com/',
        category: 'Engineering',
      },
    ];

    // Duplicate title disambiguation appends host domain
    expect(formatFeedPickerLabel(feeds[0], feeds)).toBe('Go');
    expect(formatFeedPickerLabel(feeds[2], feeds)).toBe(
      'Engineering Blog (alpha.example.com)',
    );
    expect(formatFeedPickerLabel(feeds[3], feeds)).toBe(
      'Engineering Blog (beta.example.com)',
    );

    const articles: CachedSearchableArticle[] = [
      {
        id: 'go-old',
        feed_id: 'feed-go',
        feed_title: 'Go',
        feed_url: 'https://go.dev/blog/feed.atom',
        feed_site_url: 'https://go.dev/',
        feed_category: 'Engineering',
        feed_enabled: true,
        url: 'https://go.dev/blog/go1.21',
        title: 'Go 1.21 Release',
        author: null,
        summary: 'Go 1.21 summary',
        content: 'Go 1.21 content',
        categories: null,
        published_at: 1_700_000_000_000,
        fetched_at: 1_700_000_000_000,
        read: false,
        saved: false,
        hidden: false,
        thumbs_down: false,
        rejected: false,
      },
      {
        id: 'go-new',
        feed_id: 'feed-go',
        feed_title: 'Go',
        feed_url: 'https://go.dev/blog/feed.atom',
        feed_site_url: 'https://go.dev/',
        feed_category: 'Engineering',
        feed_enabled: true,
        url: 'https://go.dev/blog/go1.24',
        title: 'Go 1.24 Release',
        author: null,
        summary: 'Go 1.24 summary',
        content: 'Go 1.24 content',
        categories: null,
        published_at: 1_700_000_500_000,
        fetched_at: 1_700_000_500_000,
        read: false,
        saved: false,
        hidden: false,
        thumbs_down: false,
        rejected: false,
      },
      {
        id: 'google-1',
        feed_id: 'feed-google',
        feed_title: 'Google Cloud Blog',
        feed_url: 'https://cloud.google.com/blog/rss',
        feed_site_url: 'https://cloud.google.com/',
        feed_category: 'Engineering',
        feed_enabled: true,
        url: 'https://cloud.google.com/blog/next',
        title: 'Google Cloud Next',
        author: null,
        summary: 'Cloud summary',
        content: 'Cloud content',
        categories: null,
        published_at: 1_700_000_300_000,
        fetched_at: 1_700_000_300_000,
        read: false,
        saved: false,
        hidden: false,
        thumbs_down: false,
        rejected: false,
      },
      {
        id: 'eng-a-1',
        feed_id: 'feed-eng-a',
        feed_title: 'Engineering Blog',
        feed_url: 'https://alpha.example.com/feed.xml',
        feed_site_url: 'https://alpha.example.com/',
        feed_category: 'Engineering',
        feed_enabled: true,
        url: 'https://alpha.example.com/post-1',
        title: 'Alpha Post',
        author: null,
        summary: 'Alpha summary',
        content: 'Alpha content',
        categories: null,
        published_at: 1_700_000_100_000,
        fetched_at: 1_700_000_100_000,
        read: false,
        saved: false,
        hidden: false,
        thumbs_down: false,
        rejected: false,
      },
      {
        id: 'eng-b-1',
        feed_id: 'feed-eng-b',
        feed_title: 'Engineering Blog',
        feed_url: 'https://beta.example.com/rss.xml',
        feed_site_url: 'https://beta.example.com/',
        feed_category: 'Engineering',
        feed_enabled: true,
        url: 'https://beta.example.com/post-1',
        title: 'Beta Post',
        author: null,
        summary: 'Beta summary',
        content: 'Beta content',
        categories: null,
        published_at: 1_700_000_200_000,
        fetched_at: 1_700_000_200_000,
        read: false,
        saved: false,
        hidden: false,
        thumbs_down: false,
        rejected: false,
      },
    ];

    // Exact feed ID matches only feed-go, never Google Cloud Blog
    const exactIdResult = searchCachedArticles(articles, {
      query: 'feed:feed-go',
      feeds,
    });
    expect(exactIdResult.sort).toBe('recent');
    expect(exactIdResult.articles.map((a) => a.id)).toEqual([
      'go-new',
      'go-old',
    ]);

    // Oldest sort orders ascending by timestamp
    const oldestResult = searchCachedArticles(articles, {
      query: 'feed:feed-go',
      sort: 'oldest',
      feeds,
    });
    expect(oldestResult.sort).toBe('oldest');
    expect(oldestResult.articles.map((a) => a.id)).toEqual([
      'go-old',
      'go-new',
    ]);

    // Exact title "Go" matches only Go feed, not "Google Cloud Blog"
    const exactTitleResult = searchCachedArticles(articles, {
      query: 'feed:Go',
      feeds,
    });
    expect(exactTitleResult.articles.map((a) => a.id)).toEqual([
      'go-new',
      'go-old',
    ]);

    // Substring fallback still works when no exact ID/title/url matches
    const substringResult = searchCachedArticles(articles, {
      query: 'feed:Cloud',
      feeds,
    });
    expect(substringResult.articles.map((a) => a.id)).toEqual(['google-1']);

    // Exact feed ID isolates one of two feeds with identical titles
    const dupIdResult = searchCachedArticles(articles, {
      query: 'feed:feed-eng-a',
      feeds,
    });
    expect(dupIdResult.articles.map((a) => a.id)).toEqual(['eng-a-1']);
  });

  it('derives customDateFrom and customDateTo from after:, before:, and date: tokens', () => {
    expect(
      deriveToolbarStateFromQuery(
        'sveltekit after:2026-11-01 before:2026-12-01',
      ),
    ).toMatchObject({
      datePreset: 'custom',
      customDateFrom: '2026-11-01',
      customDateTo: '2026-12-01',
    });

    expect(
      deriveToolbarStateFromQuery('sveltekit date:2026-11-05/2026-11-20'),
    ).toMatchObject({
      datePreset: 'custom',
      customDateFrom: '2026-11-05',
      customDateTo: '2026-11-20',
    });

    expect(
      deriveToolbarStateFromQuery('sveltekit date:2026-11-15'),
    ).toMatchObject({
      datePreset: 'custom',
      customDateFrom: '2026-11-15',
      customDateTo: '2026-11-15',
    });

    expect(
      deriveToolbarStateFromQuery('sveltekit before:2026-12-01'),
    ).toMatchObject({
      datePreset: 'custom',
      customDateFrom: '',
      customDateTo: '2026-12-01',
    });

    // Rolling preset clears custom date inputs when no before: bound exists
    expect(
      deriveToolbarStateFromQuery('sveltekit after:2026-11-01 after:7d'),
    ).toMatchObject({
      datePreset: '7d',
      customDateFrom: '',
      customDateTo: '',
    });

    // Invalid calendar dates do not populate visual pickers
    expect(
      deriveToolbarStateFromQuery('sveltekit after:2026-02-30'),
    ).toMatchObject({
      datePreset: 'custom',
      customDateFrom: '',
      customDateTo: '',
    });
  });

  it('serializes custom date ranges with setQueryCustomDateRange and resets filters with clearQueryFilters', () => {
    expect(
      setQueryCustomDateRange(
        'sveltekit after:7d is:unread',
        '2026-11-01',
        '2026-12-01',
      ),
    ).toBe('sveltekit is:unread after:2026-11-01 before:2026-12-01');

    expect(
      setQueryCustomDateRange(
        'sveltekit after:2026-11-01 before:2026-12-01',
        '2026-11-10',
        '',
      ),
    ).toBe('sveltekit after:2026-11-10');

    expect(
      setQueryCustomDateRange(
        'sveltekit date:2026-11-01/2026-12-01',
        '',
        '2026-12-15',
      ),
    ).toBe('sveltekit before:2026-12-15');

    // Inverted range leaves query unchanged
    expect(
      setQueryCustomDateRange(
        'sveltekit is:unread',
        '2026-12-10',
        '2026-12-01',
      ),
    ).toBe('sveltekit is:unread');

    // clearQueryFilters removes filter operators and unwraps scopes while keeping plain terms
    const reset = clearQueryFilters(
      'sveltekit title:"remote functions" is:unread feed:f1 category:Tech after:2026-11-01 before:2026-12-01 -feed:f2 NOT spam',
    );
    expect(reset).toBe('sveltekit "remote functions"');
    expect(deriveToolbarStateFromQuery(reset).activeFilterCount).toBe(0);

    // Filter-only query resets to empty string
    expect(clearQueryFilters('is:saved after:7d category:Tech')).toBe('');

    // Preserves valid OR between plain terms and strips orphaned OR
    expect(clearQueryFilters('rust OR wasm is:unread')).toBe('rust OR wasm');
    expect(clearQueryFilters('is:unread OR rust OR after:7d')).toBe('rust');
  });

  it('matches server rankingScoreExpression 1-day/3-day/7-day boosts and 10.0 decay cap when server rank scores are absent', () => {
    const DAY_MS = 86_400_000;
    const now = 1_750_000_000_000;
    const corpus: CachedSearchableArticle[] = [
      {
        id: 'undated',
        url: 'https://example.com/undated',
        title: 'Freshness benchmark story',
        published_at: null,
        fetched_at: now,
        combined_score: 49,
      },
      {
        id: 'future',
        url: 'https://example.com/future',
        title: 'Freshness benchmark story',
        published_at: now + DAY_MS,
        fetched_at: now - 90 * DAY_MS,
        combined_score: 50,
      },
      {
        id: 'boost-1d',
        url: 'https://example.com/boost-1d',
        title: 'Freshness benchmark story',
        published_at: now - 0.5 * DAY_MS,
        // 50 + 8 - 0.5/45 = 57.989
        combined_score: 50,
      },
      {
        id: 'boost-3d',
        url: 'https://example.com/boost-3d',
        title: 'Freshness benchmark story',
        published_at: now - 2 * DAY_MS,
        // 52 + 4 - 2/45 = 55.956
        combined_score: 52,
      },
      {
        id: 'boost-7d',
        url: 'https://example.com/boost-7d',
        title: 'Freshness benchmark story',
        published_at: now - 6 * DAY_MS,
        // 50 + 2 - 6/45 = 51.867
        combined_score: 50,
      },
      {
        id: 'no-boost-10d',
        url: 'https://example.com/no-boost-10d',
        title: 'Freshness benchmark story',
        published_at: now - 10 * DAY_MS,
        // 51 + 0 - 10/45 = 50.778 (loses to boost-7d only with +2 7-day boost)
        combined_score: 51,
      },
      {
        id: 'capped-decay-900d',
        url: 'https://example.com/capped-decay-900d',
        title: 'Freshness benchmark story',
        published_at: now - 900 * DAY_MS,
        // 60 + 0 - min(10, 20) = 50.0 (would be 42.0 if capped at 18)
        combined_score: 60,
      },
      {
        id: 'below-capped-20d',
        url: 'https://example.com/below-capped-20d',
        title: 'Freshness benchmark story',
        published_at: now - 20 * DAY_MS,
        // 48 + 0 - 20/45 = 47.556 (loses to capped-decay-900d only with cap 10)
        combined_score: 48,
      },
    ];

    const result = searchCachedArticles(corpus, {
      query: 'freshness benchmark',
      sort: 'relevance',
      now,
    });
    expect(result.articles.map((a) => a.id)).toEqual([
      'boost-1d',
      'boost-3d',
      'boost-7d',
      'no-boost-10d',
      'capped-decay-900d',
      'undated',
      'future',
      'below-capped-20d',
    ]);
  });

  it('parses has:, -has:, NOT has:, and minutes: operators and rejects malformed inputs', () => {
    const parsedHas = parseSearchQuery(
      'HAS:Audio has:comments has:notes has:highlights -has:video NOT has:audio',
    );
    expect(parsedHas.filters.has).toEqual([
      'audio',
      'comments',
      'notes',
      'highlights',
    ]);
    expect(parsedHas.filters.excludeHas).toEqual(['video', 'audio']);

    // Deduplicates repeated has: values
    expect(parseSearchQuery('has:audio has:AUDIO').filters.has).toEqual([
      'audio',
    ]);

    // Supports all minutes: comparison forms and inclusive ranges
    expect(parseSearchQuery('minutes:<10').filters.minutes).toEqual([
      { op: '<', value: 10 },
    ]);
    expect(parseSearchQuery('minutes:<=10').filters.minutes).toEqual([
      { op: '<=', value: 10 },
    ]);
    expect(parseSearchQuery('minutes:>30').filters.minutes).toEqual([
      { op: '>', value: 30 },
    ]);
    expect(parseSearchQuery('minutes:>=30').filters.minutes).toEqual([
      { op: '>=', value: 30 },
    ]);
    expect(parseSearchQuery('minutes:10').filters.minutes).toEqual([
      { op: '=', value: 10 },
    ]);
    expect(parseSearchQuery('minutes:5..15').filters.minutes).toEqual([
      { op: '..', min: 5, max: 15 },
    ]);
    expect(parseSearchQuery('minutes:10..10').filters.minutes).toEqual([
      { op: '..', min: 10, max: 10 },
    ]);
    expect(
      parseSearchQuery('is:unread minutes:>=5 minutes:<=15').filters.minutes,
    ).toEqual([
      { op: '>=', value: 5 },
      { op: '<=', value: 15 },
    ]);

    // Invalid has: values
    for (const invalid of [
      'has:',
      'has:""',
      'has:podcast',
      '-has:youtube',
      'NOT has:unknown',
      'has:audio,video',
    ]) {
      expect(() => parseSearchQuery(invalid)).toThrow(SearchQueryError);
    }

    // Invalid minutes: values and negations
    for (const invalid of [
      'minutes:',
      'minutes:""',
      'minutes:0',
      'minutes:-5',
      'minutes:<=0',
      'minutes:<0',
      'minutes:>0',
      'minutes:>=0',
      'minutes:5.5',
      'minutes:20..5',
      'minutes:0..10',
      'minutes:5..',
      'minutes:..10',
      'minutes:=10',
      'minutes:abc',
      '-minutes:10',
      '-minutes:<=10',
      'NOT minutes:10',
      'NOT minutes:5..15',
    ]) {
      expect(() => parseSearchQuery(invalid)).toThrow(SearchQueryError);
    }

    // clearQueryFilters strips has:, -has:, NOT has:, and minutes:
    expect(
      clearQueryFilters(
        'rust has:audio -has:video NOT has:notes minutes:<=10 is:unread',
      ),
    ).toBe('rust');
    expect(clearQueryFilters('has:highlights minutes:5..15')).toBe('');

    // extractPositiveHighlightTerms ignores has: and minutes: operators
    expect(
      extractPositiveHighlightTerms('rust has:notes -has:video minutes:<=10'),
    ).toEqual(['rust']);
  });

  it('provides autocomplete suggestions for has:, -has:, and minutes:', () => {
    const hasOp = getSearchOperatorSuggestions('ha', 2);
    expect(hasOp.map((s) => s.insertText)).toContain('has:');

    const negHasOp = getSearchOperatorSuggestions('-ha', 3);
    expect(negHasOp.map((s) => s.insertText)).toContain('-has:');

    const minutesOp = getSearchOperatorSuggestions('min', 3);
    expect(minutesOp.map((s) => s.insertText)).toContain('minutes:');

    const hasValues = getSearchOperatorSuggestions('has:', 4);
    expect(hasValues.map((s) => s.insertText)).toEqual([
      'has:audio',
      'has:video',
      'has:comments',
      'has:highlights',
      'has:notes',
    ]);
    expect(hasValues.every((s) => s.complete)).toBe(true);

    const hasPartial = getSearchOperatorSuggestions('is:unread has:au', 16);
    expect(hasPartial.map((s) => s.insertText)).toEqual(['has:audio']);

    const negHasValues = getSearchOperatorSuggestions('-has:', 5);
    expect(negHasValues.map((s) => s.insertText)).toEqual([
      '-has:audio',
      '-has:video',
      '-has:comments',
      '-has:highlights',
      '-has:notes',
    ]);

    const negHasPartial = getSearchOperatorSuggestions('-has:v', 6);
    expect(negHasPartial.map((s) => s.insertText)).toEqual(['-has:video']);

    const minutesPresets = getSearchOperatorSuggestions('minutes:', 8);
    expect(minutesPresets.map((s) => s.insertText)).toEqual([
      'minutes:<=5',
      'minutes:<=10',
      'minutes:5..15',
      'minutes:>=15',
      'minutes:>30',
    ]);

    const minutesPartial = getSearchOperatorSuggestions('minutes:<=', 10);
    expect(minutesPartial.map((s) => s.insertText)).toEqual([
      'minutes:<=5',
      'minutes:<=10',
    ]);

    // Negated minutes: is unsupported and yields no suggestions
    expect(getSearchOperatorSuggestions('-minutes:', 9)).toEqual([]);
  });

  it('evaluates has:, -has:, and minutes: against cached offline articles', () => {
    const now = 1_750_000_000_000;
    const corpus: CachedSearchableArticle[] = [
      {
        id: 'pod-short',
        url: 'https://example.com/pod-short',
        title: 'Short podcast episode',
        enclosure_kind: 'audio',
        comments_url: 'https://news.ycombinator.com/item?id=1',
        note: 'Great guest interview',
        reading_time_minutes: 5,
        published_at: now - 1_000,
      },
      {
        id: 'vid-medium',
        url: 'https://example.com/vid-medium',
        title: 'Medium video talk',
        enclosure_kind: 'video',
        comments_url: '   ',
        note: '',
        reading_time_minutes: 10,
        published_at: now - 2_000,
      },
      {
        id: 'long-essay',
        url: 'https://example.com/long-essay',
        title: 'Deep dive essay',
        enclosure_kind: null,
        comments_url: null,
        note: '   ',
        reading_time_minutes: 35,
        published_at: now - 3_000,
      },
      {
        id: 'no-rt',
        url: 'https://example.com/no-rt',
        title: 'Link post without reading time',
        enclosure_kind: null,
        comments_url: 'https://example.com/discuss',
        note: null,
        reading_time_minutes: null,
        published_at: now - 4_000,
      },
    ];

    expect(
      searchCachedArticles(corpus, { query: 'has:audio', now }).articles.map(
        (a) => a.id,
      ),
    ).toEqual(['pod-short']);
    expect(
      searchCachedArticles(corpus, { query: 'has:video', now }).articles.map(
        (a) => a.id,
      ),
    ).toEqual(['vid-medium']);
    expect(
      searchCachedArticles(corpus, { query: '-has:video', now }).articles.map(
        (a) => a.id,
      ),
    ).toEqual(['pod-short', 'long-essay', 'no-rt']);
    expect(
      searchCachedArticles(corpus, {
        query: 'NOT has:audio',
        now,
      }).articles.map((a) => a.id),
    ).toEqual(['vid-medium', 'long-essay', 'no-rt']);
    expect(
      searchCachedArticles(corpus, { query: 'has:comments', now }).articles.map(
        (a) => a.id,
      ),
    ).toEqual(['pod-short', 'no-rt']);
    expect(
      searchCachedArticles(corpus, {
        query: '-has:comments',
        now,
      }).articles.map((a) => a.id),
    ).toEqual(['vid-medium', 'long-essay']);
    expect(
      searchCachedArticles(corpus, { query: 'has:notes', now }).articles.map(
        (a) => a.id,
      ),
    ).toEqual(['pod-short']);
    expect(
      searchCachedArticles(corpus, { query: '-has:notes', now }).articles.map(
        (a) => a.id,
      ),
    ).toEqual(['vid-medium', 'long-essay', 'no-rt']);

    // Uncached highlights: conservative (no false positives) and no runtime error
    expect(
      searchCachedArticles(corpus, {
        query: 'has:highlights',
        now,
      }).articles.map((a) => a.id),
    ).toEqual([]);
    expect(
      searchCachedArticles(corpus, {
        query: '-has:highlights',
        now,
      }).articles.map((a) => a.id),
    ).toEqual([]);
    expect(
      searchCachedArticles(corpus, {
        query: 'NOT has:highlights',
        now,
      }).articles.map((a) => a.id),
    ).toEqual([]);

    // minutes: comparisons exclude null reading_time_minutes
    expect(
      searchCachedArticles(corpus, { query: 'minutes:<10', now }).articles.map(
        (a) => a.id,
      ),
    ).toEqual(['pod-short']);
    expect(
      searchCachedArticles(corpus, { query: 'minutes:<=10', now }).articles.map(
        (a) => a.id,
      ),
    ).toEqual(['pod-short', 'vid-medium']);
    expect(
      searchCachedArticles(corpus, { query: 'minutes:10', now }).articles.map(
        (a) => a.id,
      ),
    ).toEqual(['vid-medium']);
    expect(
      searchCachedArticles(corpus, {
        query: 'minutes:5..15',
        now,
      }).articles.map((a) => a.id),
    ).toEqual(['pod-short', 'vid-medium']);
    expect(
      searchCachedArticles(corpus, { query: 'minutes:>10', now }).articles.map(
        (a) => a.id,
      ),
    ).toEqual(['long-essay']);
    expect(
      searchCachedArticles(corpus, { query: 'minutes:>=10', now }).articles.map(
        (a) => a.id,
      ),
    ).toEqual(['vid-medium', 'long-essay']);
  });
});
