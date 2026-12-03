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
  MAX_SEARCH_LENGTH,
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
    offline_rank_score: 92,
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
    read_at: Date.parse('2026-03-26T09:00:00.000Z'),
    offline_rank_score: 70,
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
    offline_rank_score: 85,
    read: false,
    saved: true,
    hidden: false,
    rejected: false,
  },
  {
    id: 'art-auto-hidden-read',
    feed_id: 'feed-rust',
    feed_title: 'Rust Weekly',
    feed_category: 'Programming',
    feed_enabled: true,
    url: 'https://rustweekly.example/opened-history',
    title: 'Opened Rust borrow checker notes',
    author: 'Alice Café',
    summary: 'Opened with hide_on_open enabled.',
    content: 'Remains searchable in default keyword and is:read scopes.',
    published_at: Date.parse('2026-03-05T10:00:00.000Z'),
    fetched_at: Date.parse('2026-03-05T10:05:00.000Z'),
    read_at: Date.parse('2026-03-28T11:00:00.000Z'),
    offline_rank_score: 64,
    read: true,
    saved: false,
    hidden: true,
    hide_on_open: true,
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
    hide_on_open: false,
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
  it('contains zero Node or DOM globals in search-query.ts and search-dsl.ts', () => {
    for (const relPath of ['./search-query.ts', './search-dsl.ts']) {
      const source = fs.readFileSync(new URL(relPath, import.meta.url), 'utf8');
      expect(source).not.toMatch(/from\s+['"]node:/);
      expect(source).not.toMatch(/#lib\/server\//);
      expect(source).not.toMatch(/\bBuffer\b/);
      expect(source).not.toMatch(/\b(window|document)\./);
    }
  });

  it('parses operators, quotes, OR, negations, and repeated is: tokens with last-recognized-state-wins', () => {
    const parsed = parseSearchQuery(
      'from:"Rust Weekly" category:Programming after:2026-03-01 before:2026-04-01 is:unread is:saved "async traits" OR svelte -clickbait NOT draft',
    );

    expect(parsed.filters).toMatchObject({
      feed: 'Rust Weekly',
      feeds: ['Rust Weekly'],
      category: 'Programming',
      categories: ['Programming'],
      after: Date.parse('2026-03-01T00:00:00.000Z'),
      before: Date.parse('2026-04-01T00:00:00.000Z'),
      saved: true,
    });
    expect(parsed.filters.unread).toBeUndefined();
    expect(parsed.text).toBe(
      '("async traits" OR "svelte") NOT "clickbait" NOT "draft"',
    );

    // Repeated and comma-separated state tokens always keep only the last recognized state
    expect(parseSearchQuery('quantum is:saved is:unread').filters).toEqual({
      unread: true,
    });
    expect(parseSearchQuery('quantum is:unread,saved').filters).toEqual({
      saved: true,
    });
    expect(parseSearchQuery('quantum is:saved,unread').filters).toEqual({
      unread: true,
    });
    expect(parseSearchQuery('quantum -is:unread').filters).toEqual({
      read: true,
    });
    expect(parseSearchQuery('quantum NOT is:read').filters).toEqual({
      unread: true,
    });
    expect(parseSearchQuery('quantum is:unread is:read').filters).toEqual({
      read: true,
    });
    expect(parseSearchQuery('quantum is:hidden is:rejected').filters).toEqual({
      rejected: true,
    });
    expect(extractSearchStateFilters('is:SAVED quantum is:UNREAD')).toEqual([
      'unread',
    ]);
    expect(extractSearchStateFilters('IS:UNREAD,SAVED')).toEqual(['saved']);
  });

  it('detects positive FTS terms and preserves relevance sort on non-empty filter-only and negation-only queries', () => {
    expect(hasPositiveSearchTerms('')).toBe(false);
    expect(hasPositiveSearchTerms('   ')).toBe(false);
    expect(hasPositiveSearchTerms('is:unread')).toBe(false);
    expect(hasPositiveSearchTerms('is:saved category:science')).toBe(false);
    expect(hasPositiveSearchTerms('-clickbait')).toBe(false);
    expect(hasPositiveSearchTerms('NOT spam')).toBe(false);
    expect(hasPositiveSearchTerms('before:')).toBe(false);

    expect(hasPositiveSearchTerms('quantum')).toBe(true);
    expect(hasPositiveSearchTerms('title:quantum is:saved')).toBe(true);
    expect(hasPositiveSearchTerms('quantum -spam')).toBe(true);
    expect(hasPositiveSearchTerms('quantum before:')).toBe(true);

    expect(resolveSearchSort(parseSearchQuery('quantum'), 'relevance')).toBe(
      'relevance',
    );
    expect(resolveSearchSort(parseSearchQuery('is:saved'), 'relevance')).toBe(
      'relevance',
    );
    expect(resolveSearchSort(parseSearchQuery('-clickbait'), 'relevance')).toBe(
      'relevance',
    );
    expect(resolveSearchSort(parseSearchQuery('is:saved'), 'recent')).toBe(
      'recent',
    );
    expect(resolveSearchSort(parseSearchQuery(''), 'relevance')).toBe('recent');

    expect(resolveEffectiveSearchSort('is:saved', 'relevance')).toBe(
      'relevance',
    );
    expect(resolveEffectiveSearchSort('is:saved', null)).toBe('relevance');
    expect(resolveEffectiveSearchSort('is:saved', 'recent')).toBe('recent');
    expect(resolveEffectiveSearchSort('   ', 'relevance')).toBe('recent');
    expect(resolveClientSearchSort('   ', 'relevance')).toBe('recent');
    expect(resolveClientSearchSort('-clickbait', 'relevance')).toBe(
      'relevance',
    );
  });

  it('throws identical SearchQueryError validation messages for unsupported and malformed tokens', () => {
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
    expect(() => parseSearchQuery('is:unread,starred')).toThrowError(
      new SearchQueryError('Unsupported is:starred filter'),
    );
    expect(() => parseSearchQuery('-is:saved')).toThrowError(
      new SearchQueryError('Unsupported -is:saved filter'),
    );
    expect(() => parseSearchQuery('NOT is:rejected')).toThrowError(
      new SearchQueryError('Unsupported -is:rejected filter'),
    );
    expect(() => parseSearchQuery('before:not-a-date')).toThrowError(
      new SearchQueryError(
        'before must be an ISO date, YYYY-MM-DD, or relative window (e.g. 24h, 7d, P1W)',
      ),
    );
    expect(() => parseSearchQuery('after:2026-99-99')).toThrowError(
      new SearchQueryError(
        'after must be an ISO date, YYYY-MM-DD, or relative window (e.g. 24h, 7d, P1W)',
      ),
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

  it('identifies read-only queries using last recognized state and preserves unsupported is: tokens without dropping them', () => {
    expect(isReadOnlySearchQuery('is:read')).toBe(true);
    expect(isReadOnlySearchQuery('quantum is:read')).toBe(true);
    expect(isReadOnlySearchQuery('is:unread is:READ')).toBe(true);
    expect(isReadOnlySearchQuery('is:saved is:READ')).toBe(true);

    expect(isReadOnlySearchQuery('is:read is:unread')).toBe(false);
    expect(isReadOnlySearchQuery('is:read is:saved')).toBe(false);
    expect(isReadOnlySearchQuery('is:read is:starred')).toBe(false);
    expect(isReadOnlySearchQuery('is:read,saved')).toBe(false);
    expect(isReadOnlySearchQuery('is:saved')).toBe(false);
    expect(isReadOnlySearchQuery('quantum')).toBe(false);
    expect(isReadOnlySearchQuery('"is:read"')).toBe(false);

    expect(splitSearchStateFilters('quantum')).toEqual({
      textQuery: 'quantum',
      activeFilter: 'all',
      stateFilters: [],
      valid: true,
    });
    expect(splitSearchStateFilters('quantum is:unread is:saved')).toEqual({
      textQuery: 'quantum',
      activeFilter: 'saved',
      stateFilters: ['saved'],
      valid: true,
    });
    expect(splitSearchStateFilters('quantum is:unread,saved')).toEqual({
      textQuery: 'quantum',
      activeFilter: 'saved',
      stateFilters: ['saved'],
      valid: true,
    });
    expect(splitSearchStateFilters('quantum is:unread,starred')).toEqual({
      textQuery: 'quantum is:unread,starred',
      activeFilter: null,
      stateFilters: [],
      valid: false,
    });
    expect(splitSearchStateFilters('quantum is:starred')).toEqual({
      textQuery: 'quantum is:starred',
      activeFilter: null,
      stateFilters: [],
      valid: false,
    });

    // Supported is: tokens are stripped while unsupported/quoted tokens remain intact so validation still fires
    expect(
      stripSearchStateFilters(
        'quantum is:unread category:science is:hidden "is:read"',
      ),
    ).toBe('quantum category:science "is:read"');
    expect(stripSearchStateFilters('quantum is:unread is:starred')).toBe(
      'quantum is:starred',
    );
    expect(stripSearchStateFilters('quantum -is:saved')).toBe(
      'quantum -is:saved',
    );
    expect(
      stripUnquotedStateOperators('quantum is:unread is:saved "is:read"'),
    ).toBe('quantum "is:read"');
  });
});

describe('searchCachedArticles offline evaluator', () => {
  it('evaluates feed:, from:, category:, domain:, field scopes, before:, after:, and layout feed fallbacks', () => {
    expect(
      searchCachedArticles(SAMPLE_ARTICLES, {
        query: 'feed:"Rust Weekly" is:unread',
      }).articles.map((a) => a.id),
    ).toEqual(['art-1']);

    expect(
      searchCachedArticles(SAMPLE_ARTICLES, {
        query: 'from:https://frontend.example is:saved',
      }).articles.map((a) => a.id),
    ).toEqual(['art-2']);

    expect(
      searchCachedArticles(SAMPLE_ARTICLES, {
        query: 'domain:rustweekly.example title:borrow',
      }).articles.map((a) => a.id),
    ).toEqual(['art-auto-hidden-read']);

    // Matches item-level categories as well as layout feed category fallback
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
        sort: 'recent',
      }).articles.map((a) => a.id),
    ).toEqual(['art-3', 'art-1', 'art-auto-hidden-read']);

    expect(
      searchCachedArticles(SAMPLE_ARTICLES, {
        query: 'NOT sveltekit NOT hardening -borrow',
      }).articles.map((a) => a.id),
    ).toEqual(['art-1']);
  });

  it('evaluates repeated is: filters with last-recognized-state-wins, rejects unsupported tokens, and orders is:read by read_at DESC', () => {
    expect(
      searchCachedArticles(SAMPLE_ARTICLES, {
        query: 'is:unread is:saved',
        sort: 'recent',
      }).articles.map((a) => a.id),
    ).toEqual(['art-3', 'art-2']);

    expect(
      searchCachedArticles(SAMPLE_ARTICLES, {
        query: 'is:saved is:unread',
        sort: 'recent',
      }).articles.map((a) => a.id),
    ).toEqual(['art-3', 'art-1']);

    // is:read includes pure hide_on_open items and orders by read_at DESC
    expect(
      searchCachedArticles(SAMPLE_ARTICLES, {
        query: 'is:unread is:read',
        sort: 'recent',
      }).articles.map((a) => a.id),
    ).toEqual(['art-auto-hidden-read', 'art-2']);

    expect(
      searchCachedArticles(SAMPLE_ARTICLES, {
        query: 'is:hidden',
        sort: 'recent',
      }).articles.map((a) => a.id),
    ).toEqual(['art-rejected', 'art-hidden', 'art-auto-hidden-read']);

    expect(
      searchCachedArticles(SAMPLE_ARTICLES, {
        query: 'is:hidden is:rejected',
      }).articles.map((a) => a.id),
    ).toEqual(['art-rejected']);

    for (const invalid of [
      'is:starred',
      'is:unread,starred',
      '-is:saved',
      'NOT is:rejected',
      'before:not-a-date',
    ]) {
      expect(() =>
        searchCachedArticles(SAMPLE_ARTICLES, { query: invalid }),
      ).toThrow(SearchQueryError);
    }
  });

  it('sorts Newest by published_at ?? fetched_at descending and Relevance by field-weighted or personalized rank', () => {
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

    // Filter-only relevance ranks higher offline_rank_score ahead of newer lower-scored items
    expect(
      searchCachedArticles(SAMPLE_ARTICLES, {
        query: 'is:unread',
        sort: 'relevance',
      }).articles.map((a) => a.id),
    ).toEqual(['art-1', 'art-3']);

    expect(
      searchCachedArticles(SAMPLE_ARTICLES, {
        query: '',
        sort: 'recent',
      }).articles.map((a) => a.id),
    ).toEqual(['art-3', 'art-2', 'art-1', 'art-auto-hidden-read']);
  });

  it('retains all unread, saved, and history stories across a 150+100+50 offline snapshot', () => {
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
    const historyStories: CachedSearchableArticle[] = Array.from(
      { length: 50 },
      (_, idx) => ({
        id: `history-${idx}`,
        url: `https://example.com/history-${idx}`,
        title: `History read story ${idx}`,
        published_at: 1_680_000_000_000 + idx * 1000,
        read_at: 1_710_000_000_000 + idx * 1000,
        read: true,
        saved: false,
        hidden: true,
        hide_on_open: true,
      }),
    );

    const snapshot = [...unreadStories, ...savedBookmarks, ...historyStories];
    const savedRes = searchCachedArticles(snapshot, {
      query: 'is:saved',
      sort: 'recent',
    });
    expect(savedRes.articles).toHaveLength(100);
    expect(savedRes.articles[0]?.id).toBe('saved-99');

    const readRes = searchCachedArticles(snapshot, {
      query: 'is:read',
      sort: 'recent',
    });
    expect(readRes.articles).toHaveLength(100);
    expect(readRes.articles[0]?.id).toBe('history-49');
  });
});

describe('unread, saved, and history triage removal rules across streams', () => {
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

  it('removes newly read, unsaved, unread-from-history, and restored cards in matching scoped streams', () => {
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

describe('is: state token composition and primary filter extraction', () => {
  it('uses last recognized unquoted is: token while preserving quoted phrases and unsupported tokens', () => {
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
    expect(splitPrimaryStateFilter('quantum is:unread,saved')).toEqual({
      textQuery: 'quantum',
      primaryFilter: 'saved',
    });
    expect(splitPrimaryStateFilter('quantum is:unread,starred')).toEqual({
      textQuery: 'quantum is:unread,starred',
      primaryFilter: 'all',
    });
    expect(splitPrimaryStateFilter('quantum is:starred')).toEqual({
      textQuery: 'quantum is:starred',
      primaryFilter: 'all',
    });

    expect(canonicalizeSearchQuery('is:UNREAD quantum is:saved')).toBe(
      'quantum is:saved',
    );
    expect(canonicalizeSearchQuery('is:unread category:science')).toBe(
      'category:science is:unread',
    );
    expect(canonicalizeSearchQuery('quantum is:unread is:starred')).toBe(
      'quantum is:unread is:starred',
    );
    expect(buildSearchQuery('quantum is:saved is:read', 'unread')).toBe(
      'quantum is:unread',
    );
    expect(buildSearchQuery('quantum is:unread is:read', 'all')).toBe(
      'quantum',
    );
    expect(buildSearchQuery('quantum "is:saved"', 'unread')).toBe(
      'quantum "is:saved" is:unread',
    );
  });
});

describe('pinned saved search links and active search matching', () => {
  it('builds is:unread links for unscoped pinned searches and preserves explicit state and sort modes', () => {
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
      buildPinnedSearchHref({
        query: 'quantum is:unread is:saved',
        sort: 'relevance',
      }),
    ).toBe('/search?q=quantum+is%3Aunread+is%3Asaved&sort=relevance');
    expect(buildPinnedSearchQuery('quantum "is:saved"')).toBe(
      'quantum "is:saved" is:unread',
    );
    // Malformed / legacy unsupported tokens are preserved rather than silently rewritten
    expect(buildPinnedSearchQuery('quantum is:unread,starred')).toBe(
      'quantum is:unread,starred',
    );
    expect(buildPinnedSearchQuery('is:starred')).toBe('is:starred');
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

    // Repeated state tokens canonicalize to the last recognized state for active matching
    expect(
      findActiveSavedSearchId([unscoped, explicitSaved], {
        query: 'quantum is:unread is:saved',
        sort: 'relevance',
      }),
    ).toBe('search-saved');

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

  it('retains pure hide_on_open read stories in default and is:read search streams until manually hidden or disliked', () => {
    const pureHideOnOpenUpdate = {
      read: true,
      saved: true,
      hidden: true,
      hide_on_open: true,
      thumbs_down: false,
      rejected: false,
      cleared_at: null,
    };

    // Home feed (includeHideOnOpenRead: false) removes opened hide_on_open items
    expect(shouldRemoveOfflineUpdatedArticle(pureHideOnOpenUpdate, {})).toBe(
      true,
    );

    // Default / is:read search (includeHideOnOpenRead: true) retains pure hide_on_open items on save/like
    expect(
      shouldRemoveOfflineUpdatedArticle(pureHideOnOpenUpdate, {
        includeHideOnOpenRead: true,
      }),
    ).toBe(false);

    // Manual hide clears hide_on_open and removes the card from default / is:read search
    expect(
      shouldRemoveOfflineUpdatedArticle(
        { ...pureHideOnOpenUpdate, hide_on_open: false },
        { includeHideOnOpenRead: true },
      ),
    ).toBe(true);

    // Dislike / rejection removes the card from default / is:read search
    expect(
      shouldRemoveOfflineUpdatedArticle(
        { ...pureHideOnOpenUpdate, thumbs_down: true, rejected: true },
        { includeHideOnOpenRead: true },
      ),
    ).toBe(true);
  });
});
