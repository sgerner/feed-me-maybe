import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  applyMatchCountDelta,
  applyOperatorSuggestionToQuery,
  buildPinnedSearchHref,
  buildPinnedSearchQuery,
  buildSearchQuery,
  buildUnreadSearchQuery,
  canonicalizeSearchQuery,
  deriveToolbarStateFromQuery,
  extractPositiveHighlightTerms,
  extractSearchStateFilters,
  findActiveSavedSearchId,
  formatCategorySearchToken,
  getSearchOperatorSuggestions,
  hasPositiveSearchTerms,
  hasSearchCriteriaInQuery,
  isReadOnlySearchQuery,
  isSavedSearchLoaded,
  isUnreadOnlyStream,
  matchesOfflineSearchArticle,
  MAX_SEARCH_LENGTH,
  parseSearchQuery,
  resolveClientSearchSort,
  resolveEffectiveSearchSort,
  resolveSearchSort,
  searchCachedArticles,
  SearchQueryError,
  setQueryCategoryFilter,
  setQueryDatePreset,
  setQueryFeedFilter,
  setQueryScope,
  setQueryStateFilter,
  shouldRemoveArticleFromStream,
  shouldRemoveOfflineUpdatedArticle,
  splitPrimaryStateFilter,
  splitSearchStateFilters,
  stripIncompleteTrailingOperators,
  stripSearchStateFilters,
  stripUnquotedStateOperators,
  toggleQueryFeedExclusion,
  type CachedSearchableArticle,
  type FeedPickerOption,
  type OfflineSearchableArticle,
  type SavedSearchQueryTarget,
} from './search-query';

const SAMPLE_FEEDS: FeedPickerOption[] = [
  { id: 'feed-ars', title: 'Ars Technica', category: 'Tech' },
  { id: 'feed-nature', title: 'Nature Briefing', category: 'Science' },
];

const SAMPLE_CATEGORIES = ['Science', 'Tech', 'World'];

const SAMPLE_CACHED_ARTICLES: CachedSearchableArticle[] = [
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
    combined_score: 80,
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
    read: true,
    read_at: Date.parse('2026-03-21T09:00:00.000Z'),
    saved: true,
    hidden: false,
    rejected: false,
    combined_score: 72,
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
    combined_score: 90,
  },
  {
    id: 'art-hide-on-open',
    feed_id: 'feed-rust',
    feed_title: 'Rust Weekly',
    feed_category: 'Programming',
    feed_enabled: true,
    url: 'https://rustweekly.example/memory-model',
    title: 'Memory ordering notes opened earlier',
    author: 'Alice',
    summary: 'Opened with hide_on_open enabled.',
    content: 'Acquire and release fences in distributed systems.',
    published_at: Date.parse('2026-03-05T10:00:00.000Z'),
    fetched_at: Date.parse('2026-03-05T10:05:00.000Z'),
    read: true,
    read_at: Date.parse('2026-03-26T18:00:00.000Z'),
    saved: false,
    hidden: true,
    hide_on_open: true,
    rejected: false,
    combined_score: 65,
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

describe('shared browser-safe search-query parser', () => {
  it('contains zero Node runtime imports so client and worker modules can import it safely', () => {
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

  it('parses operators, multi-value is: states, quotes, OR, and negations identically to server expectations', () => {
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

    const multiFeedCat = parseSearchQuery(
      'feed:Ars feed:Nature category:Science category:Tech',
    );
    expect(multiFeedCat.filters).toMatchObject({
      feeds: ['Ars', 'Nature'],
      categories: ['Science', 'Tech'],
    });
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

  it('detects positive FTS terms, search criteria, and resolves effective sort modes consistently', () => {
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

    expect(hasSearchCriteriaInQuery('')).toBe(false);
    expect(hasSearchCriteriaInQuery('   ')).toBe(false);
    expect(hasSearchCriteriaInQuery('is:saved')).toBe(true);
    expect(hasSearchCriteriaInQuery('-clickbait')).toBe(true);

    // Empty queries coerce to recent even when relevance is requested
    expect(resolveSearchSort(parseSearchQuery(''), 'relevance')).toBe('recent');
    expect(resolveSearchSort(parseSearchQuery('   '), 'relevance')).toBe(
      'recent',
    );
    expect(resolveEffectiveSearchSort('', 'relevance')).toBe('recent');
    expect(resolveClientSearchSort('   ', 'relevance')).toBe('recent');

    // Non-empty filter-only, negation-only, and text queries preserve relevance vs recent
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
    expect(resolveSearchSort(parseSearchQuery('quantum'))).toBe('relevance');
    expect(resolveSearchSort(parseSearchQuery('quantum'), 'recent')).toBe(
      'recent',
    );

    expect(resolveEffectiveSearchSort('is:saved', 'relevance')).toBe(
      'relevance',
    );
    expect(resolveEffectiveSearchSort('is:saved', 'recent')).toBe('recent');
    expect(resolveEffectiveSearchSort('is:saved', null)).toBe('relevance');
    expect(resolveEffectiveSearchSort('quantum', null)).toBe('relevance');
    expect(resolveEffectiveSearchSort('quantum', 'recent')).toBe('recent');
    expect(resolveClientSearchSort('-clickbait', 'relevance')).toBe(
      'relevance',
    );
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
    expect(
      stripUnquotedStateOperators('quantum is:unread,saved "is:read"'),
    ).toBe('quantum "is:read"');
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
    expect(canonicalizeSearchQuery('is:saved svelte')).toBe('svelte is:saved');
  });
});

describe('two-way toolbar sync, operator suggestions, and highlight term extraction', () => {
  it('derives toolbar controls from raw query strings and round-trips control mutations cleanly', () => {
    const initial = deriveToolbarStateFromQuery(
      'title:"quantum chip" feed:"Nature Briefing" category:Science after:7d is:unread -author:Bot',
      SAMPLE_FEEDS,
      SAMPLE_CATEGORIES,
    );
    expect(initial).toEqual({
      stateFilter: 'unread',
      scope: 'title',
      feedValue: 'Nature Briefing',
      categoryValue: 'Science',
      datePreset: '7d',
      activeFilterCount: 6,
    });

    const toContent = setQueryScope(
      'title:"quantum chip" feed:"Nature Briefing" after:7d is:unread',
      'content',
    );
    expect(toContent).toEqual({
      query: 'content:"quantum chip" feed:"Nature Briefing" after:7d is:unread',
      hasCompleteSearchTerm: true,
    });

    const toDomain = setQueryScope(toContent.query, 'domain');
    expect(toDomain.query).toBe(
      'domain:"quantum chip" feed:"Nature Briefing" after:7d is:unread',
    );

    const toAll = setQueryScope(toDomain.query, 'all');
    expect(toAll.query).toBe(
      '"quantum chip" feed:"Nature Briefing" after:7d is:unread',
    );

    const bareScope = setQueryScope('is:saved', 'author');
    expect(bareScope).toEqual({
      query: 'is:saved author:',
      hasCompleteSearchTerm: false,
    });
    expect(stripIncompleteTrailingOperators(bareScope.query)).toBe('is:saved');

    let q = 'quantum';
    q = setQueryStateFilter(q, 'saved');
    expect(q).toBe('quantum is:saved');
    q = setQueryFeedFilter(q, 'Ars Technica');
    expect(q).toBe('quantum is:saved feed:"Ars Technica"');
    q = setQueryCategoryFilter(q, 'Tech');
    expect(q).toBe('quantum is:saved feed:"Ars Technica" category:Tech');
    q = setQueryDatePreset(q, 'P1Y');
    expect(q).toBe(
      'quantum is:saved feed:"Ars Technica" category:Tech after:P1Y',
    );

    q = toggleQueryFeedExclusion(q, 'Ars Technica');
    expect(q).toBe(
      'quantum is:saved category:Tech after:P1Y -feed:"Ars Technica"',
    );
    q = toggleQueryFeedExclusion(q, 'Ars Technica');
    expect(q).toBe('quantum is:saved category:Tech after:P1Y');
  });

  it('provides inline operator and value suggestions at the active cursor position', () => {
    const emptySuggestions = getSearchOperatorSuggestions(
      '',
      0,
      SAMPLE_FEEDS,
      SAMPLE_CATEGORIES,
    );
    expect(emptySuggestions.map((s) => s.label)).toContain('title:');
    expect(emptySuggestions.map((s) => s.label)).toContain('domain:');

    const prefixSuggestions = getSearchOperatorSuggestions(
      'quantum au',
      'quantum au'.length,
      SAMPLE_FEEDS,
      SAMPLE_CATEGORIES,
    );
    expect(prefixSuggestions[0]?.insertText).toBe('author:');

    const appliedIncomplete = applyOperatorSuggestionToQuery(
      'quantum au',
      'quantum au'.length,
      prefixSuggestions[0]!,
    );
    expect(appliedIncomplete).toEqual({
      query: 'quantum author:',
      nextCursor: 'quantum author:'.length,
    });

    const feedSuggestions = getSearchOperatorSuggestions(
      'quantum -feed:ars',
      'quantum -feed:ars'.length,
      SAMPLE_FEEDS,
      SAMPLE_CATEGORIES,
    );
    expect(feedSuggestions).toHaveLength(1);
    expect(feedSuggestions[0]?.insertText).toBe('-feed:"Ars Technica"');
    expect(feedSuggestions[0]?.complete).toBe(true);

    const appliedFeed = applyOperatorSuggestionToQuery(
      'quantum -feed:ars is:unread',
      'quantum -feed:ars'.length,
      feedSuggestions[0]!,
    );
    expect(appliedFeed.query).toBe('quantum -feed:"Ars Technica" is:unread');

    const dateSuggestions = getSearchOperatorSuggestions(
      'date:p1',
      'date:p1'.length,
      SAMPLE_FEEDS,
      SAMPLE_CATEGORIES,
    );
    expect(dateSuggestions.map((s) => s.insertText)).toContain('date:P1W/');
  });

  it('extracts positive highlight terms while ignoring negations and non-text filters', () => {
    expect(
      extractPositiveHighlightTerms(
        'title:"quantum computing" author:Lovelace -clickbait NOT author:Bot domain:example.com after:7d is:unread',
      ),
    ).toEqual(['quantum computing', 'Lovelace']);
  });
});

describe('unread, history, read-only, and triage removal rules across streams', () => {
  it('derives unread-only mode from unreadOnly prop, feed unread params, or /inbox while excluding mixed, saved, history, read-only, and boost views', () => {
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
        pathname: '/search',
        readOnly: true,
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

  it('removes newly read, unread, unsaved, and restored cards in matching scoped streams while preserving valid cards', () => {
    expect(shouldRemoveArticleFromStream('read', { unreadOnly: true })).toBe(
      true,
    );
    expect(shouldRemoveArticleFromStream('unread', { unreadOnly: true })).toBe(
      false,
    );
    expect(shouldRemoveArticleFromStream('unread', { readOnly: true })).toBe(
      true,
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

  it('handles offline article update removal across unread, mixed, saved, history, read-only, and hidden/rejected views', () => {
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

    // Pure hide_on_open read stories remain mounted when saved/liked on default search, is:read, or /history
    expect(
      shouldRemoveOfflineUpdatedArticle(
        {
          read: true,
          saved: true,
          hidden: true,
          hide_on_open: true,
          thumbs_down: false,
        },
        { unreadOnly: false, readOnly: false },
      ),
    ).toBe(false);
    expect(
      shouldRemoveOfflineUpdatedArticle(
        {
          read: true,
          saved: true,
          hidden: true,
          hide_on_open: true,
          thumbs_down: false,
        },
        { readOnly: true },
      ),
    ).toBe(false);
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
          read: false,
          saved: false,
          hidden: false,
          hide_on_open: false,
          thumbs_down: false,
        },
        { readOnly: true },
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
  });
});

describe('pinned saved search links and active search matching', () => {
  it('builds is:unread links for unscoped pinned searches and preserves explicit sort and state operators', () => {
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
  });

  it('matches unscoped saved searches on both Unread and Everything while giving precedence to exact canonical, compound, and sort matches', () => {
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

    expect(
      findActiveSavedSearchId([unscoped, compoundSavedUnread], {
        query: 'quantum is:saved is:unread',
        sort: 'relevance',
      }),
    ).toBe('search-compound');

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

    // Filter-only and extended DSL saved searches distinguish relevance vs recent sort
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
});

describe('searchCachedArticles and matchesOfflineSearchArticle offline parity', () => {
  it('evaluates feed:, from:, category:, before:, after:, and layout feed fallbacks', () => {
    expect(
      searchCachedArticles(SAMPLE_CACHED_ARTICLES, {
        query: 'feed:"Rust Weekly"',
        sort: 'recent',
      }).articles.map((a) => a.id),
    ).toEqual(['art-1', 'art-hide-on-open']);

    expect(
      searchCachedArticles(SAMPLE_CACHED_ARTICLES, {
        query: 'from:https://frontend.example is:saved',
      }).articles.map((a) => a.id),
    ).toEqual(['art-2']);

    expect(
      searchCachedArticles(SAMPLE_CACHED_ARTICLES, {
        query: 'category:security',
      }).articles.map((a) => a.id),
    ).toEqual(['art-3']);

    expect(
      searchCachedArticles(SAMPLE_CACHED_ARTICLES, {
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
      searchCachedArticles(SAMPLE_CACHED_ARTICLES, {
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
      searchCachedArticles(SAMPLE_CACHED_ARTICLES, {
        query: 'after:2026-03-15 before:2026-03-24',
      }).articles.map((a) => a.id),
    ).toEqual(['art-2']);
  });

  it('evaluates field scopes, domain/url predicates, relative dates, quotes, OR, negations, HTML stripping, and diacritics', () => {
    expect(
      searchCachedArticles(SAMPLE_CACHED_ARTICLES, {
        query: '"distributed systems" -svelte',
        sort: 'recent',
      }).articles.map((a) => a.id),
    ).toEqual(['art-1', 'art-hide-on-open']);

    expect(
      searchCachedArticles(SAMPLE_CACHED_ARTICLES, {
        query: 'cafe OR hardening',
        sort: 'recent',
      }).articles.map((a) => a.id),
    ).toEqual(['art-3', 'art-1']);

    expect(
      searchCachedArticles(SAMPLE_CACHED_ARTICLES, {
        query: 'NOT sveltekit NOT hardening',
        sort: 'recent',
      }).articles.map((a) => a.id),
    ).toEqual(['art-1', 'art-hide-on-open']);

    const fixedNow = Date.UTC(2026, 6, 10, 12, 0, 0);
    const dslArticles: OfflineSearchableArticle[] = [
      {
        id: 'off-1',
        url: 'https://sub.arstechnica.com/gadgets/2026/07/risc-v-laptop/',
        title: 'RISC-V laptop review',
        author: 'Andrew Cunningham',
        summary: '<p>Hands-on benchmark of a mainline Linux laptop.</p>',
        content: '<p>Battery life and compiler throughput tested.</p>',
        feed_id: 'feed-ars',
        feed_title: 'Ars Technica',
        published_at: fixedNow - 2 * 86_400_000,
        read: false,
        saved: true,
        hidden: false,
      },
      {
        id: 'off-2',
        url: 'https://nature.com/articles/quantum-sensor-2026',
        title: 'Quantum sensor array',
        author: 'Ada Lovelace',
        summary: '<p>Precision magnetometry with diamond defects.</p>',
        content: '<p>Published over two weeks ago.</p>',
        feed_id: 'feed-nature',
        feed_title: 'Nature Briefing',
        published_at: fixedNow - 20 * 86_400_000,
        read: true,
        saved: false,
        hidden: false,
      },
      {
        id: 'off-trap',
        url: 'https://notarstechnica.com/post?ref=https://arstechnica.com',
        title: 'RISC-V rumor mill',
        author: 'Spam Writer',
        summary: 'Short note',
        content: 'Short body',
        feed_id: 'feed-other',
        feed_title: 'Other Blog',
        published_at: fixedNow - 1_000,
        read: false,
        saved: false,
        hidden: false,
      },
    ];
    const feedCatMap = { 'feed-ars': 'Tech', 'feed-nature': 'Science' };
    const runOffline = (q: string) => {
      const parsed = parseSearchQuery(q, { now: fixedNow });
      return dslArticles
        .filter((a) => matchesOfflineSearchArticle(a, parsed, feedCatMap))
        .map((a) => a.id);
    };

    expect(runOffline('domain:arstechnica.com title:risc-v after:7d')).toEqual([
      'off-1',
    ]);
    expect(runOffline('content:magnetometry category:Science')).toEqual([
      'off-2',
    ]);
    expect(runOffline('risc-v -author:"Spam Writer"')).toEqual(['off-1']);
    expect(runOffline('after:7d -feed:"Other Blog"')).toEqual(['off-1']);
    expect(runOffline('inurl:/gadgets/ is:saved')).toEqual(['off-1']);
  });

  it('evaluates multi-value is: filters, orders is:read by read_at DESC, and isolates hidden/rejected stories', () => {
    expect(
      searchCachedArticles(SAMPLE_CACHED_ARTICLES, {
        query: 'is:unread,saved',
      }).articles.map((a) => a.id),
    ).toEqual(['art-3']);

    // is:read includes pure hide_on_open read stories and orders by read_at DESC
    expect(
      searchCachedArticles(SAMPLE_CACHED_ARTICLES, {
        query: 'is:read',
        sort: 'recent',
      }).articles.map((a) => a.id),
    ).toEqual(['art-hide-on-open', 'art-2']);

    expect(
      searchCachedArticles(SAMPLE_CACHED_ARTICLES, {
        query: 'is:hidden',
        sort: 'recent',
      }).articles.map((a) => a.id),
    ).toEqual(['art-rejected', 'art-hidden', 'art-hide-on-open']);

    expect(
      searchCachedArticles(SAMPLE_CACHED_ARTICLES, {
        query: 'is:rejected',
      }).articles.map((a) => a.id),
    ).toEqual(['art-rejected']);
  });

  it('sorts Newest by published_at ?? fetched_at descending and Relevance by field-weighted + quality scores', () => {
    expect(
      searchCachedArticles(SAMPLE_CACHED_ARTICLES, {
        query: '"distributed systems"',
        sort: 'relevance',
      }).articles.map((a) => a.id),
    ).toEqual(['art-1', 'art-2', 'art-hide-on-open']);

    expect(
      searchCachedArticles(SAMPLE_CACHED_ARTICLES, {
        query: '"distributed systems"',
        sort: 'recent',
      }).articles.map((a) => a.id),
    ).toEqual(['art-2', 'art-1', 'art-hide-on-open']);

    expect(
      searchCachedArticles(SAMPLE_CACHED_ARTICLES, {
        query: '',
        sort: 'recent',
      }).articles.map((a) => a.id),
    ).toEqual(['art-3', 'art-2', 'art-1', 'art-hide-on-open']);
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
    expect(result.articles[0]?.id).toBe('saved-7');
    expect(result.articles.at(-1)?.id).toBe('saved-0');
  });
});
