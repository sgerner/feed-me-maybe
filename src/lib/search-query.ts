export const MAX_SEARCH_LENGTH = 500;

export type SearchSort = 'relevance' | 'recent';

export const STATE_FILTER_VALUES = [
  'unread',
  'saved',
  'read',
  'hidden',
  'rejected',
] as const;

export type ExplicitSearchStateFilter = (typeof STATE_FILTER_VALUES)[number];

export const SEARCH_STATE_FILTERS = [
  { value: 'all', label: 'Everything', operator: '' },
  { value: 'unread', label: 'Unread', operator: 'is:unread' },
  { value: 'saved', label: 'Saved', operator: 'is:saved' },
  { value: 'read', label: 'Read', operator: 'is:read' },
  { value: 'hidden', label: 'Hidden', operator: 'is:hidden' },
  { value: 'rejected', label: 'Rejected', operator: 'is:rejected' },
] as const;

export type SearchStateFilter = (typeof SEARCH_STATE_FILTERS)[number]['value'];
export type SearchFilterPillValue = SearchStateFilter;

export type SavedSearchQueryTarget = {
  id: string;
  query: string;
  sort: SearchSort;
};

export type SearchFilters = {
  feed?: string;
  category?: string;
  before?: number;
  after?: number;
  unread?: boolean;
  read?: boolean;
  saved?: boolean;
  hidden?: boolean;
  rejected?: boolean;
};

export type ParsedSearchQuery = {
  text: string;
  filters: SearchFilters;
  tokens: string[];
};

export type NormalizedFtsSearchQuery = {
  ftsQuery: string;
  standaloneNegation: string | null;
  emptyMatch: boolean;
};

export class SearchQueryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SearchQueryError';
  }
}

const KNOWN_OPERATORS = new Set([
  'feed',
  'from',
  'category',
  'before',
  'after',
  'is',
]);

const VALID_STATE_SET = new Set<string>(STATE_FILTER_VALUES);

function isExplicitSearchStateFilter(
  value: string,
): value is ExplicitSearchStateFilter {
  return VALID_STATE_SET.has(value);
}

function isQuotedToken(token: string): boolean {
  return token.length >= 2 && token.startsWith('"') && token.endsWith('"');
}

export function unquoteSearchValue(value: string): string {
  const trimmed = value.trim();
  if (isQuotedToken(trimmed)) {
    return trimmed.slice(1, -1).replace(/""/g, '"');
  }
  return trimmed;
}

function parseDate(value: string, operator: 'before' | 'after'): number {
  const normalized = unquoteSearchValue(value);
  const isoDate = /^\d{4}-\d{2}-\d{2}$/.test(normalized)
    ? `${normalized}T00:00:00.000Z`
    : normalized;
  const timestamp = Date.parse(isoDate);
  if (!normalized || !Number.isFinite(timestamp)) {
    throw new SearchQueryError(`${operator} must be an ISO date or YYYY-MM-DD`);
  }
  return timestamp;
}

export function tokenizeSearchInput(value: string): string[] {
  return value.trim().match(/(?:[^\s"]+|"[^"]*")+/g) || [];
}

function normalizeFtsPhrase(raw: string): string {
  const words = unquoteSearchValue(raw)
    .replace(/[^\p{L}\p{N}_-]+/gu, ' ')
    .trim()
    .split(/\s+/)
    .filter((word) => /[\p{L}\p{N}]/u.test(word));
  return words.length ? `"${words.join(' ').replace(/"/g, '""')}"` : '';
}

function makeFtsQuery(terms: string[]): string {
  const positiveParts: string[] = [];
  const negatedPhrases: string[] = [];
  let pendingOr = false;

  for (let i = 0; i < terms.length; i += 1) {
    const token = terms[i];
    if (token === 'NOT' && i + 1 < terms.length) {
      const next = terms[i + 1];
      if (next !== 'OR' && next !== 'NOT') {
        i += 1;
        const phrase = normalizeFtsPhrase(next);
        if (phrase) negatedPhrases.push(phrase);
      }
      pendingOr = false;
      continue;
    }

    if (token.startsWith('-') && token.length > 1) {
      const phrase = normalizeFtsPhrase(token.slice(1));
      if (phrase) negatedPhrases.push(phrase);
      pendingOr = false;
      continue;
    }

    if (token === 'OR') {
      if (positiveParts.length > 0) {
        pendingOr = true;
      }
      continue;
    }

    const phrase = normalizeFtsPhrase(token);
    if (!phrase) continue;
    if (pendingOr && positiveParts.length > 0) {
      positiveParts.push('OR', phrase);
    } else {
      positiveParts.push(phrase);
    }
    pendingOr = false;
  }

  const positiveExpr = positiveParts.join(' ');
  const negationExpr = negatedPhrases
    .map((phrase) => `NOT ${phrase}`)
    .join(' ');
  if (!positiveExpr) return negationExpr;
  if (!negationExpr) return positiveExpr;
  const wrappedPositive = positiveParts.includes('OR')
    ? `(${positiveExpr})`
    : positiveExpr;
  return `${wrappedPositive} ${negationExpr}`;
}

export function extractStandaloneNegation(ftsText: string): string | null {
  if (!ftsText.startsWith('NOT ')) return null;
  const phrases = ftsText
    .split(/\bNOT\s+/)
    .map((part) => part.trim())
    .filter(Boolean);
  return phrases.length ? phrases.join(' OR ') : null;
}

export function normalizeFtsSearchQuery(
  rawQuery: string,
): NormalizedFtsSearchQuery | null {
  const query = rawQuery.trim();
  if (!query) return null;
  if (query.length > MAX_SEARCH_LENGTH) {
    throw new SearchQueryError(
      `Search queries are limited to ${MAX_SEARCH_LENGTH} characters`,
    );
  }
  const ftsQuery = makeFtsQuery(tokenizeSearchInput(query));
  if (!ftsQuery) {
    return { ftsQuery: '', standaloneNegation: null, emptyMatch: true };
  }
  return {
    ftsQuery,
    standaloneNegation: extractStandaloneNegation(ftsQuery),
    emptyMatch: false,
  };
}

function parseStateTokenValues(rawValue: string): ExplicitSearchStateFilter[] {
  const unquoted = unquoteSearchValue(rawValue);
  if (!unquoted) {
    throw new SearchQueryError('is requires a value');
  }
  const parts = unquoted
    .toLowerCase()
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  if (parts.length === 0) {
    throw new SearchQueryError('is requires a value');
  }
  const states: ExplicitSearchStateFilter[] = [];
  for (const state of parts) {
    if (!isExplicitSearchStateFilter(state)) {
      throw new SearchQueryError(`Unsupported is:${state} filter`);
    }
    states.push(state);
  }
  return states;
}

export function parseSearchQuery(rawQuery: string): ParsedSearchQuery {
  const query = rawQuery.trim();
  if (query.length > MAX_SEARCH_LENGTH) {
    throw new SearchQueryError(
      `Search queries are limited to ${MAX_SEARCH_LENGTH} characters`,
    );
  }

  const filters: SearchFilters = {};
  const textTerms: string[] = [];
  const tokens = tokenizeSearchInput(query);

  for (const token of tokens) {
    const operator = token.match(/^([a-z][a-z_]*)\s*:(.*)$/i);
    if (!operator) {
      textTerms.push(token);
      continue;
    }

    const name = operator[1].toLowerCase();
    const value = unquoteSearchValue(operator[2]);
    if (!value) throw new SearchQueryError(`${name} requires a value`);

    switch (name) {
      case 'feed':
      case 'from':
        filters.feed = value;
        break;
      case 'category':
        filters.category = value;
        break;
      case 'before':
        filters.before = parseDate(value, 'before');
        break;
      case 'after':
        filters.after = parseDate(value, 'after');
        break;
      case 'is': {
        for (const state of parseStateTokenValues(operator[2])) {
          filters[state] = true;
        }
        break;
      }
      default:
        // Unknown field syntax is searched as ordinary text rather than
        // interpolated into SQL or FTS syntax.
        textTerms.push(token);
    }
  }

  const text = makeFtsQuery(textTerms);
  const hasFilters = Object.values(filters).some(
    (value) => value !== undefined,
  );
  if (query && !text && !hasFilters) {
    throw new SearchQueryError('Enter a search word or supported filter.');
  }

  return { text, filters, tokens };
}

export function hasPositiveFts(parsed: ParsedSearchQuery): boolean {
  return Boolean(parsed.text && !extractStandaloneNegation(parsed.text));
}

export function resolveSearchSort(
  parsed: ParsedSearchQuery,
  requestedSort?: SearchSort,
): SearchSort {
  if (
    requestedSort !== undefined &&
    requestedSort !== 'recent' &&
    requestedSort !== 'relevance'
  ) {
    throw new SearchQueryError('sort must be recent or relevance');
  }
  if (!hasPositiveFts(parsed)) {
    return 'recent';
  }
  return requestedSort ?? 'relevance';
}

export function hasPositiveSearchTerms(rawQuery: string): boolean {
  const trimmed = rawQuery.trim();
  if (!trimmed) return false;
  try {
    return hasPositiveFts(parseSearchQuery(trimmed));
  } catch {
    const textTerms: string[] = [];
    for (const token of tokenizeSearchInput(trimmed)) {
      const operator = token.match(/^([a-z][a-z_]*)\s*:(.*)$/i);
      if (operator && KNOWN_OPERATORS.has(operator[1].toLowerCase())) {
        continue;
      }
      textTerms.push(token);
    }
    const ftsText = makeFtsQuery(textTerms);
    return Boolean(ftsText && !extractStandaloneNegation(ftsText));
  }
}

export function resolveEffectiveSearchSort(
  rawQuery: string,
  requestedSort?: string | null,
): SearchSort {
  if (!hasPositiveSearchTerms(rawQuery)) {
    return 'recent';
  }
  return requestedSort === 'recent' ? 'recent' : 'relevance';
}

export const resolveClientSearchSort = resolveEffectiveSearchSort;

export function operatorForStateFilter(value: string): string {
  return (
    SEARCH_STATE_FILTERS.find((filter) => filter.value === value)?.operator ||
    ''
  );
}

export function extractSearchStateFilters(
  rawQuery: string,
): ExplicitSearchStateFilter[] {
  const stateSet = new Set<ExplicitSearchStateFilter>();
  for (const token of tokenizeSearchInput(rawQuery)) {
    const operator = token.match(/^([a-z][a-z_]*)\s*:(.*)$/i);
    if (!operator || operator[1].toLowerCase() !== 'is') continue;
    const unquoted = unquoteSearchValue(operator[2]);
    if (!unquoted) continue;
    for (const part of unquoted.toLowerCase().split(',')) {
      const state = part.trim();
      if (isExplicitSearchStateFilter(state)) {
        stateSet.add(state);
      }
    }
  }
  return STATE_FILTER_VALUES.filter((state) => stateSet.has(state));
}

export function hasExplicitStateFilter(rawQuery: string): boolean {
  return extractSearchStateFilters(rawQuery).length > 0;
}

export function isReadOnlySearchQuery(rawQuery: string): boolean {
  const states = extractSearchStateFilters(rawQuery);
  return states.includes('read') && !states.includes('unread');
}

export function stripSearchStateFilters(rawQuery: string): string {
  const remaining = tokenizeSearchInput(rawQuery).filter((token) => {
    const operator = token.match(/^([a-z][a-z_]*)\s*:(.*)$/i);
    return !operator || operator[1].toLowerCase() !== 'is';
  });
  return remaining.join(' ').trim();
}

export function splitPrimaryStateFilter(rawQuery: string): {
  textQuery: string;
  primaryFilter: SearchStateFilter;
} {
  const tokens = tokenizeSearchInput(rawQuery);
  const remaining: string[] = [];
  let primaryFilter: ExplicitSearchStateFilter | null = null;

  for (const token of tokens) {
    const operator = token.match(/^([a-z][a-z_]*)\s*:(.*)$/i);
    if (operator && operator[1].toLowerCase() === 'is') {
      try {
        const states = parseStateTokenValues(operator[2]);
        if (primaryFilter === null && states.length > 0) {
          primaryFilter = states[0];
        }
        continue;
      } catch {
        remaining.push(token);
        continue;
      }
    }
    remaining.push(token);
  }

  return {
    textQuery: remaining.join(' ').trim(),
    primaryFilter: primaryFilter ?? 'all',
  };
}

export type SplitSearchStateResult = {
  textQuery: string;
  activeFilter: SearchFilterPillValue | null;
  stateFilters: ExplicitSearchStateFilter[];
  valid: boolean;
};

export function splitSearchStateFilters(
  rawQuery: string,
): SplitSearchStateResult {
  const trimmed = rawQuery.trim();
  if (!trimmed) {
    return {
      textQuery: '',
      activeFilter: 'all',
      stateFilters: [],
      valid: true,
    };
  }

  const tokens = tokenizeSearchInput(trimmed);
  const nonStateTokens: string[] = [];
  const stateSet = new Set<ExplicitSearchStateFilter>();

  for (const token of tokens) {
    const operator = token.match(/^([a-z][a-z_]*)\s*:(.*)$/i);
    if (!operator || operator[1].toLowerCase() !== 'is') {
      nonStateTokens.push(token);
      continue;
    }

    try {
      for (const state of parseStateTokenValues(operator[2])) {
        stateSet.add(state);
      }
    } catch {
      return {
        textQuery: trimmed,
        activeFilter: 'all',
        stateFilters: [],
        valid: false,
      };
    }
  }

  const stateFilters = STATE_FILTER_VALUES.filter((state) =>
    stateSet.has(state),
  );
  if (stateFilters.length === 0) {
    return {
      textQuery: nonStateTokens.join(' ').trim(),
      activeFilter: 'all',
      stateFilters: [],
      valid: true,
    };
  }
  if (stateFilters.length === 1) {
    return {
      textQuery: nonStateTokens.join(' ').trim(),
      activeFilter: stateFilters[0],
      stateFilters,
      valid: true,
    };
  }
  return {
    textQuery: trimmed,
    activeFilter: null,
    stateFilters,
    valid: true,
  };
}

export function canonicalizeSearchQuery(rawQuery: string): string {
  const trimmed = rawQuery.trim();
  if (!trimmed) return '';
  const tokens = tokenizeSearchInput(trimmed);
  const remaining: string[] = [];
  const stateSet = new Set<ExplicitSearchStateFilter>();

  for (const token of tokens) {
    const operator = token.match(/^([a-z][a-z_]*)\s*:(.*)$/i);
    if (!operator || operator[1].toLowerCase() !== 'is') {
      remaining.push(token);
      continue;
    }

    try {
      for (const state of parseStateTokenValues(operator[2])) {
        stateSet.add(state);
      }
    } catch {
      remaining.push(token);
    }
  }

  const canonicalStateTokens = STATE_FILTER_VALUES.filter((state) =>
    stateSet.has(state),
  ).map((state) => `is:${state}`);

  return [...remaining, ...canonicalStateTokens].join(' ').trim();
}

export function buildSearchQuery(
  rawQuery: string,
  activeFilter: SearchFilterPillValue | null = 'all',
): string {
  const trimmed = rawQuery.trim();
  if (!activeFilter || activeFilter === 'all') {
    return trimmed;
  }
  const operator = operatorForStateFilter(activeFilter);
  if (!operator) {
    return trimmed;
  }
  const remaining = tokenizeSearchInput(trimmed).filter((token) => {
    const match = token.match(/^([a-z][a-z_]*)\s*:(.*)$/i);
    if (!match || match[1].toLowerCase() !== 'is') return true;
    try {
      parseStateTokenValues(match[2]);
      return false;
    } catch {
      return true;
    }
  });
  return [...remaining, operator].filter(Boolean).join(' ').trim();
}

export function buildPinnedSearchQuery(rawQuery: string): string {
  const trimmed = rawQuery.trim();
  if (!trimmed) return '';
  if (hasExplicitStateFilter(trimmed)) {
    return trimmed;
  }
  return buildSearchQuery(trimmed, 'unread');
}

export function buildPinnedSearchHref(search: {
  query: string;
  sort: SearchSort;
}): string {
  const params = new URLSearchParams();
  params.set('q', buildPinnedSearchQuery(search.query));
  params.set('sort', resolveEffectiveSearchSort(search.query, search.sort));
  return `/search?${params.toString()}`;
}

export function findActiveSavedSearchId(
  searches: readonly SavedSearchQueryTarget[],
  current: { query: string; sort?: string | null },
): string | null {
  const rawQuery = current.query.trim();
  if (!rawQuery) return null;

  const currentCanonical = canonicalizeSearchQuery(rawQuery);
  if (!currentCanonical) return null;

  const currentSort = resolveEffectiveSearchSort(rawQuery, current.sort);

  const exactMatch = searches.find(
    (search) =>
      resolveEffectiveSearchSort(search.query, search.sort) === currentSort &&
      canonicalizeSearchQuery(search.query) === currentCanonical,
  );
  if (exactMatch) {
    return exactMatch.id;
  }

  const unscopedFallbackMatch = searches.find((search) => {
    if (hasExplicitStateFilter(search.query)) return false;
    if (resolveEffectiveSearchSort(search.query, search.sort) !== currentSort) {
      return false;
    }
    const storedCanonical = canonicalizeSearchQuery(search.query);
    const unreadCanonical = canonicalizeSearchQuery(
      buildPinnedSearchQuery(search.query),
    );
    return (
      currentCanonical === unreadCanonical ||
      currentCanonical === storedCanonical
    );
  });

  return unscopedFallbackMatch?.id ?? null;
}

export function isSavedSearchLoaded(
  candidate: SavedSearchQueryTarget,
  current: { query: string; sort?: string | null },
  allSearches: readonly SavedSearchQueryTarget[] = [candidate],
): boolean {
  const candidates = allSearches.some((item) => item.id === candidate.id)
    ? allSearches
    : [candidate, ...allSearches];
  return findActiveSavedSearchId(candidates, current) === candidate.id;
}

export function formatCategorySearchToken(
  category: string | null | undefined,
): string {
  const trimmed = category?.trim() || '';
  if (!trimmed) return '';
  if (/[\s"]/.test(trimmed)) {
    return `category:"${trimmed.replace(/"/g, '""')}"`;
  }
  return `category:${trimmed}`;
}

export function buildUnreadSearchQuery(category?: string | null): string {
  const categoryToken = formatCategorySearchToken(category);
  return buildSearchQuery(categoryToken, 'unread');
}

export function applyMatchCountDelta(
  currentTotal: number,
  delta: number,
): number {
  return Math.max(0, currentTotal + delta);
}

export function isUnreadOnlyStream(options: {
  unreadOnly?: boolean;
  savedOnly?: boolean;
  feedbackMode?: 'standard' | 'boost';
  pathname?: string;
  loadMoreSearchParams?: Record<string, string>;
}): boolean {
  if (options.savedOnly || options.feedbackMode === 'boost') {
    return false;
  }
  return Boolean(
    options.unreadOnly ||
    options.loadMoreSearchParams?.unread === '1' ||
    options.pathname === '/inbox',
  );
}

export function shouldRemoveArticleFromStream(
  action: string,
  options: { unreadOnly?: boolean; savedOnly?: boolean },
): boolean {
  if (options.savedOnly) {
    return action === 'unsave';
  }
  return (
    action === 'hide' ||
    action === 'thumbs_down' ||
    action === 'boost' ||
    (action === 'read' && Boolean(options.unreadOnly))
  );
}

export function shouldRemoveOfflineUpdatedArticle(
  updated: {
    read?: boolean | null;
    saved?: boolean | null;
    hidden?: boolean | null;
    thumbs_down?: boolean | null;
  },
  options: { unreadOnly?: boolean; savedOnly?: boolean },
): boolean {
  return Boolean(
    (!options.savedOnly && (updated.hidden || updated.thumbs_down)) ||
    (options.savedOnly && !updated.saved) ||
    (options.unreadOnly && !options.savedOnly && updated.read),
  );
}
