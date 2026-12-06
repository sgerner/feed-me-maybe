import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  applyMatchCountDelta,
  buildPinnedSearchHref,
  buildPinnedSearchQuery,
  buildSearchQuery,
  canonicalizeSearchQuery,
  deriveToolbarStateFromQuery,
  extractStandaloneNegation,
  findActiveSavedSearchId,
  findActiveTokenBounds,
  formatCategorySearchToken,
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
    expect(resolveEffectiveSearchSort('is:saved', null)).toBe('relevance');
    expect(resolveEffectiveSearchSort('is:saved', 'recent')).toBe('recent');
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
    expect(resolveSearchSort(filterOnly)).toBe('relevance');
    expect(resolveSearchSort(filterOnly, 'recent')).toBe('recent');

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
