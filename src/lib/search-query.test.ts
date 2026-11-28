import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  canonicalizeSearchQuery,
  extractSearchStateFilters,
  hasPositiveSearchTerms,
  isReadOnlySearchQuery,
  parseSearchQuery,
  resolveEffectiveSearchSort,
  resolveSearchSort,
  SearchQueryError,
  splitSearchStateFilters,
  stripSearchStateFilters,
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
