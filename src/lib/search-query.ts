export const MAX_SEARCH_LENGTH = 500;

export type SearchSort = 'relevance' | 'recent';

export const STATE_FILTER_VALUES = [
  'unread',
  'saved',
  'read',
  'hidden',
  'rejected',
] as const;

export type SearchStateFilter = (typeof STATE_FILTER_VALUES)[number];
export type SearchFilterPillValue = 'all' | SearchStateFilter;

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

function isSearchStateFilter(value: string): value is SearchStateFilter {
  return VALID_STATE_SET.has(value);
}

export function unquoteSearchValue(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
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

function parseStateTokenValues(rawValue: string): SearchStateFilter[] {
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
  const states: SearchStateFilter[] = [];
  for (const state of parts) {
    if (!isSearchStateFilter(state)) {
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
  const candidate: SearchSort =
    requestedSort === 'recent' ? 'recent' : 'relevance';
  if (!hasPositiveSearchTerms(rawQuery)) {
    return 'recent';
  }
  return candidate;
}

export type SplitSearchStateResult = {
  textQuery: string;
  activeFilter: SearchFilterPillValue | null;
  stateFilters: SearchStateFilter[];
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
  const stateSet = new Set<SearchStateFilter>();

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

export function extractSearchStateFilters(
  rawQuery: string,
): SearchStateFilter[] {
  const stateSet = new Set<SearchStateFilter>();
  for (const token of tokenizeSearchInput(rawQuery)) {
    const operator = token.match(/^([a-z][a-z_]*)\s*:(.*)$/i);
    if (!operator || operator[1].toLowerCase() !== 'is') continue;
    const unquoted = unquoteSearchValue(operator[2]);
    if (!unquoted) continue;
    for (const part of unquoted.toLowerCase().split(',')) {
      const state = part.trim();
      if (isSearchStateFilter(state)) {
        stateSet.add(state);
      }
    }
  }
  return STATE_FILTER_VALUES.filter((state) => stateSet.has(state));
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

export function canonicalizeSearchQuery(rawQuery: string): string {
  const trimmed = rawQuery.trim();
  if (!trimmed) return '';
  const tokens = tokenizeSearchInput(trimmed);
  const remaining: string[] = [];
  const stateSet = new Set<SearchStateFilter>();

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
