import { describe, expect, it } from 'vitest';
import {
  canonicalizeSearchQuery,
  MAX_SEARCH_LENGTH,
  parseSearchQuery,
  resolveSearchSort,
  searchCachedArticles,
  SearchQueryError,
  splitPrimaryStateFilter,
  type CachedSearchableArticle,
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

describe('shared search-query parser and validator', () => {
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
    expect(resolveSearchSort(parsed, 'relevance')).toBe('relevance');
    expect(resolveSearchSort(parseSearchQuery('is:saved'), 'relevance')).toBe(
      'recent',
    );
  });

  it('throws identical SearchQueryError validation messages for malformed queries', () => {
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
    expect(() => parseSearchQuery('before:not-a-date')).toThrowError(
      new SearchQueryError('before must be an ISO date or YYYY-MM-DD'),
    );
    expect(() => parseSearchQuery('after:2026-99-99')).toThrowError(
      new SearchQueryError('after must be an ISO date or YYYY-MM-DD'),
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

  it('preserves multi-value is: tokens in textQuery while splitting single primary state filters', () => {
    expect(splitPrimaryStateFilter('svelte is:saved')).toEqual({
      textQuery: 'svelte',
      primaryFilter: 'saved',
    });
    expect(splitPrimaryStateFilter('svelte is:unread,saved')).toEqual({
      textQuery: 'svelte is:unread,saved',
      primaryFilter: 'all',
    });
    expect(canonicalizeSearchQuery('is:saved svelte')).toBe('svelte is:saved');
  });
});

describe('searchCachedArticles offline evaluator', () => {
  it('evaluates feed:, from:, category:, before:, after:, and layout feed fallbacks', () => {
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

  it('evaluates multi-value is: filters and isolates hidden/rejected stories appropriately', () => {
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
  });

  it('sorts Newest by published_at ?? fetched_at descending and Relevance by field-weighted matches', () => {
    // Both art-1 (title + content match) and art-2 (content-only match, newer date)
    // contain "distributed systems". Relevance ranks title match art-1 first;
    // Newest ranks newer art-2 first.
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

    // Empty/filter-only queries sort by Newest (art-3 uses fetched_at > art-2 > art-1)
    expect(
      searchCachedArticles(SAMPLE_ARTICLES, {
        query: '',
        sort: 'recent',
      }).articles.map((a) => a.id),
    ).toEqual(['art-3', 'art-2', 'art-1']);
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
