import { describe, expect, it } from 'vitest';
import {
  applyOperatorSuggestionToQuery,
  deriveToolbarStateFromQuery,
  extractStructuredFeedFilters,
  formatSearchQueryForDisplay,
  getSearchOperatorSuggestions,
  parseSearchQuery,
  removeActiveTokenFromQuery,
  serializeStructuredFeedQuery,
  setQueryCategoryFilter,
  setQueryDatePreset,
  setQueryFeedFilter,
  setQueryScope,
  setQueryStateFilter,
  stripIncompleteTrailingOperators,
  toggleQueryFeedExclusion,
  type FeedPickerOption,
} from './search-dsl';
import {
  extractPositiveHighlightTerms,
  searchCachedArticles,
  type CachedSearchableArticle,
} from './search-query';

const SAMPLE_FEEDS: FeedPickerOption[] = [
  { id: 'feed-ars', title: 'Ars Technica', category: 'Tech' },
  { id: 'feed-nature', title: 'Nature Briefing', category: 'Science' },
];

const SAMPLE_CATEGORIES = ['Science', 'Tech', 'World'];

describe('search-dsl two-way toolbar sync, suggestions, and offline matcher', () => {
  it('derives toolbar controls from raw query strings and round-trips control mutations cleanly', () => {
    const initial = deriveToolbarStateFromQuery(
      'title:"quantum chip" feed:"Nature Briefing" category:Science after:7d is:unread -author:Bot',
      SAMPLE_FEEDS,
      SAMPLE_CATEGORIES,
    );
    expect(initial).toEqual({
      stateFilter: 'unread',
      scope: 'title',
      feedValue: 'feed-nature',
      categoryValue: 'Science',
      datePreset: '7d',
      activeFilterCount: 6,
    });

    // Mutate scope from title -> content -> domain -> all while preserving other filters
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

    // Selecting a scope when there is no term yet inserts a bare prefix without executing incomplete operator
    const bareScope = setQueryScope('is:saved', 'author');
    expect(bareScope).toEqual({
      query: 'is:saved author:',
      hasCompleteSearchTerm: false,
    });
    expect(stripIncompleteTrailingOperators(bareScope.query)).toBe('is:saved');

    // Feed, category, state, date, and source exclusion mutators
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

    // Toggling feed exclusion replaces positive feed filter with -feed: and toggles off on second click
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

  it('evaluates field, source, category, URL, domain, state, and relative date filters in offline fallback', () => {
    const fixedNow = Date.UTC(2026, 6, 10, 12, 0, 0);
    const articles: CachedSearchableArticle[] = [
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
        read: 0,
        saved: 1,
        hidden: 0,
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
        read: 1,
        saved: 0,
        hidden: 0,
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
        read: 0,
        saved: 0,
        hidden: 0,
      },
    ];
    const runOffline = (q: string) => {
      const parsed = parseSearchQuery(q, { now: fixedNow });
      const result = searchCachedArticles(articles, {
        query: q,
        feeds: SAMPLE_FEEDS,
        now: fixedNow,
        sort: 'recent',
      });
      expect(result.parsed).toEqual(parsed);
      return result.articles.map((a) => a.id);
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

  it('extracts and serializes structured feed filters while preserving partial, unknown, duplicate-title, and OR tokens', () => {
    const feeds: FeedPickerOption[] = [
      {
        id: '11111111-1111-4111-8111-111111111111',
        title: 'The Verge',
        url: 'https://www.theverge.com/rss/index.xml',
      },
      {
        id: '22222222-2222-4222-8222-222222222222',
        title: 'Hacker News',
        url: 'https://news.ycombinator.com/rss',
      },
      {
        id: '33333333-3333-4333-8333-333333333333',
        title: 'Releases',
        site_url: 'https://alpha.example',
      },
      {
        id: '44444444-4444-4444-8444-444444444444',
        title: 'Releases',
        site_url: 'https://beta.example',
      },
    ];

    // Extracts exact UUIDs and unique exact titles, including -feed: and NOT feed:
    expect(
      extractStructuredFeedFilters(
        'browser engines feed:11111111-1111-4111-8111-111111111111 -feed:22222222-2222-4222-8222-222222222222 is:unread',
        feeds,
      ),
    ).toEqual({
      textQuery: 'browser engines is:unread',
      includedFeedIds: ['11111111-1111-4111-8111-111111111111'],
      excludedFeedIds: ['22222222-2222-4222-8222-222222222222'],
    });

    expect(
      extractStructuredFeedFilters(
        'NOT feed:"Hacker News" from:"The Verge" webgpu',
        feeds,
      ),
    ).toEqual({
      textQuery: 'webgpu',
      includedFeedIds: ['11111111-1111-4111-8111-111111111111'],
      excludedFeedIds: ['22222222-2222-4222-8222-222222222222'],
    });

    // Keeps partial free-text feed:, ambiguous duplicate titles, deleted UUIDs, and OR expressions in textQuery
    expect(
      extractStructuredFeedFilters(
        'feed:news feed:"Releases" feed:99999999-9999-4999-8999-999999999999',
        feeds,
      ),
    ).toEqual({
      textQuery:
        'feed:news feed:"Releases" feed:99999999-9999-4999-8999-999999999999',
      includedFeedIds: [],
      excludedFeedIds: [],
    });

    expect(
      extractStructuredFeedFilters(
        'feed:11111111-1111-4111-8111-111111111111 OR feed:22222222-2222-4222-8222-222222222222',
        feeds,
      ),
    ).toEqual({
      textQuery:
        'feed:11111111-1111-4111-8111-111111111111 OR feed:22222222-2222-4222-8222-222222222222',
      includedFeedIds: [],
      excludedFeedIds: [],
    });

    // Round-trip serialization with exact IDs and optional incomplete-operator stripping
    expect(
      serializeStructuredFeedQuery(
        'browser engines title:',
        ['33333333-3333-4333-8333-333333333333'],
        ['22222222-2222-4222-8222-222222222222'],
        { stripIncomplete: true },
      ),
    ).toBe(
      'browser engines feed:33333333-3333-4333-8333-333333333333 -feed:22222222-2222-4222-8222-222222222222',
    );
  });

  it('formats saved search queries with readable feed titles, disambiguates duplicate titles, and falls back on deleted feeds', () => {
    const feeds: FeedPickerOption[] = [
      {
        id: '11111111-1111-4111-8111-111111111111',
        title: 'The Verge',
        site_url: 'https://www.theverge.com',
      },
      {
        id: '22222222-2222-4222-8222-222222222222',
        title: 'Hacker News',
        site_url: 'https://news.ycombinator.com',
      },
      {
        id: '33333333-3333-4333-8333-333333333333',
        title: 'Releases',
        site_url: 'https://alpha.example',
      },
      {
        id: '44444444-4444-4444-8444-444444444444',
        title: 'Releases',
        site_url: 'https://beta.example',
      },
    ];

    expect(
      formatSearchQueryForDisplay(
        'browser engines feed:11111111-1111-4111-8111-111111111111 -feed:22222222-2222-4222-8222-222222222222',
        feeds,
      ),
    ).toBe('browser engines feed:"The Verge" -feed:"Hacker News"');

    expect(
      formatSearchQueryForDisplay(
        'feed:33333333-3333-4333-8333-333333333333 NOT feed:44444444-4444-4444-8444-444444444444',
        feeds,
      ),
    ).toBe(
      'feed:"Releases (alpha.example)" NOT feed:"Releases (beta.example)"',
    );

    // Unknown/deleted feed IDs fall back gracefully to the raw token
    expect(
      formatSearchQueryForDisplay('ai feed:deleted-uuid-9999 after:7d', feeds),
    ).toBe('ai feed:deleted-uuid-9999 after:7d');

    // Feed autocomplete suggestions carry exact feedFilter metadata and disambiguated labels
    const dupSuggestions = getSearchOperatorSuggestions(
      '-feed:rel',
      '-feed:rel'.length,
      feeds,
      [],
    );
    expect(dupSuggestions).toHaveLength(2);
    expect(dupSuggestions[0]).toMatchObject({
      label: '-feed:"Releases (alpha.example)"',
      complete: true,
      feedFilter: {
        feedId: '33333333-3333-4333-8333-333333333333',
        negated: true,
      },
    });

    // removeActiveTokenFromQuery removes partial tokens and preceding NOT cleanly
    expect(
      removeActiveTokenFromQuery('browser -feed:hac is:unread', 17),
    ).toEqual({
      query: 'browser is:unread',
      nextCursor: 8,
      precededByNot: false,
    });
    expect(removeActiveTokenFromQuery('browser NOT feed:ver', 20)).toEqual({
      query: 'browser',
      nextCursor: 7,
      precededByNot: true,
    });
  });
});
