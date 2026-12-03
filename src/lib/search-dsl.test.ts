import { describe, expect, it } from 'vitest';
import {
  applyOperatorSuggestionToQuery,
  deriveToolbarStateFromQuery,
  extractPositiveHighlightTerms,
  getSearchOperatorSuggestions,
  matchesOfflineSearchArticle,
  parseSearchQuery,
  setQueryCategoryFilter,
  setQueryDatePreset,
  setQueryFeedFilter,
  setQueryScope,
  setQueryStateFilter,
  stripIncompleteTrailingOperators,
  toggleQueryFeedExclusion,
  type FeedPickerOption,
  type OfflineSearchableArticle,
} from './search-dsl';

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
      feedValue: 'Nature Briefing',
      categoryValue: 'Science',
      datePreset: '7d',
      activeFilterCount: 6,
    });

    // Compound state queries do not falsely highlight a single state pill
    expect(
      deriveToolbarStateFromQuery('quantum is:unread,saved').stateFilter,
    ).toBe('all');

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

  it('evaluates field, source, category, URL, domain, state, and relative date filters in offline fallback', () => {
    const fixedNow = Date.UTC(2026, 6, 10, 12, 0, 0);
    const articles: OfflineSearchableArticle[] = [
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
    const feedCatMap = { 'feed-ars': 'Tech', 'feed-nature': 'Science' };

    const runOffline = (q: string) => {
      const parsed = parseSearchQuery(q, { now: fixedNow });
      return articles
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

  it('keeps toolbar state derivation aligned with last-wins repeated state and date operators', () => {
    expect(
      deriveToolbarStateFromQuery('quantum is:unread is:read'),
    ).toMatchObject({
      stateFilter: 'read',
    });
    expect(
      deriveToolbarStateFromQuery('quantum is:read is:unread'),
    ).toMatchObject({
      stateFilter: 'unread',
    });
    expect(
      deriveToolbarStateFromQuery('quantum is:hidden -is:hidden'),
    ).toMatchObject({
      stateFilter: 'all',
    });
    expect(
      deriveToolbarStateFromQuery('quantum date:2026-03-01 date:7d'),
    ).toMatchObject({
      datePreset: '7d',
    });
    expect(
      deriveToolbarStateFromQuery('quantum after:7d before:2026-03-10'),
    ).toMatchObject({
      datePreset: 'custom',
    });
  });
});
