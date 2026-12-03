import { normalizeCategory, normalizeCategoryKey } from '#lib/category.ts';

export const MAX_SEARCH_LENGTH = 500;
export const EMPTY_SEARCH_QUERY_MESSAGE =
  'Enter a search word or supported filter.';

export type SearchSort = 'relevance' | 'recent';

export const SEARCH_STATE_FILTERS = [
  { value: 'all', label: 'Everything', operator: '' },
  { value: 'unread', label: 'Unread', operator: 'is:unread' },
  { value: 'saved', label: 'Saved', operator: 'is:saved' },
  { value: 'read', label: 'Read', operator: 'is:read' },
  { value: 'hidden', label: 'Hidden', operator: 'is:hidden' },
  { value: 'rejected', label: 'Rejected', operator: 'is:rejected' },
] as const;

export type SearchStateFilter = (typeof SEARCH_STATE_FILTERS)[number]['value'];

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

export type SearchFeedMetadata = {
  id: string;
  title?: string | null;
  category?: string | null;
  url?: string | null;
  site_url?: string | null;
  enabled?: boolean | number | null;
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

const SINGLE_STATE_TOKEN_PATTERN = /^is:(unread|saved|read|hidden|rejected)$/i;
const EXPLICIT_STATE_TOKEN_PATTERN =
  /^is:(?:unread|saved|read|hidden|rejected)(?:,(?:unread|saved|read|hidden|rejected))*$/i;
const SUPPORTED_FILTER_OPERATOR_PATTERN =
  /^(?:feed|from|category|before|after|is)\s*:(.*)$/i;
const KNOWN_OPERATORS = new Set([
  'feed',
  'from',
  'category',
  'before',
  'after',
  'is',
]);

function isQuotedToken(token: string): boolean {
  return token.length >= 2 && token.startsWith('"') && token.endsWith('"');
}

function unquoteSearchValue(value: string): string {
  const trimmed = value.trim();
  if (isQuotedToken(trimmed)) {
    return trimmed.slice(1, -1).replace(/""/g, '"');
  }
  return trimmed;
}

export function tokenizeSearchInput(raw: string): string[] {
  return raw.trim().match(/(?:[^\s"]+|"[^"]*")+/g) || [];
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

function normalizePhraseWords(raw: string): string[] {
  return unquoteSearchValue(raw)
    .replace(/[^\p{L}\p{N}_-]+/gu, ' ')
    .trim()
    .split(/\s+/)
    .filter((word) => /[\p{L}\p{N}]/u.test(word));
}

function normalizeFtsPhrase(raw: string): string {
  const words = normalizePhraseWords(raw);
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
      case 'category': {
        const normalizedCat = normalizeCategory(value);
        if (!normalizedCat) {
          throw new SearchQueryError('category requires a value');
        }
        filters.category = normalizedCat;
        break;
      }
      case 'before':
        filters.before = parseDate(value, 'before');
        break;
      case 'after':
        filters.after = parseDate(value, 'after');
        break;
      case 'is': {
        const states = value
          .toLowerCase()
          .split(',')
          .map((item) => item.trim())
          .filter(Boolean);
        for (const state of states) {
          if (state === 'unread') filters.unread = true;
          else if (state === 'read') filters.read = true;
          else if (state === 'saved') filters.saved = true;
          else if (state === 'hidden') filters.hidden = true;
          else if (state === 'rejected') filters.rejected = true;
          else throw new SearchQueryError(`Unsupported is:${state} filter`);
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
    throw new SearchQueryError(EMPTY_SEARCH_QUERY_MESSAGE);
  }

  return { text, filters, tokens };
}

export function extractTextTermsFromTokens(tokens: string[]): string[] {
  const terms: string[] = [];
  for (const token of tokens) {
    const operator = token.match(/^([a-z][a-z_]*)\s*:(.*)$/i);
    if (operator && KNOWN_OPERATORS.has(operator[1].toLowerCase())) {
      continue;
    }
    terms.push(token);
  }
  return terms;
}

function decodeBasicHtmlEntities(value: string): string {
  return value
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_match, dec) => {
      const code = Number(dec);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : ' ';
    })
    .replace(/&#x([0-9a-f]+);/gi, (_match, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : ' ';
    });
}

function stripHtmlAndFoldOfflineText(value: string): string {
  return decodeBasicHtmlEntities(value.replace(/<[^>]*>/g, ' '))
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

export function matchesOfflineTextQuery(
  tokens: string[],
  rawHaystack: string,
): boolean {
  const terms = extractTextTermsFromTokens(tokens);
  if (terms.length === 0) return true;

  const normalizedHaystack = stripHtmlAndFoldOfflineText(rawHaystack)
    .replace(/[^\p{L}\p{N}_-]+/gu, ' ')
    .toLowerCase()
    .trim()
    .replace(/\s+/g, ' ');
  const haystackPadded = ` ${normalizedHaystack} `;

  const offlinePhraseWords = (raw: string): string[] =>
    normalizePhraseWords(stripHtmlAndFoldOfflineText(unquoteSearchValue(raw)));

  const phraseMatches = (raw: string): boolean => {
    const words = offlinePhraseWords(raw).map((w) => w.toLowerCase());
    if (words.length === 0) return false;
    const target = words.join(' ');
    return (
      haystackPadded.includes(` ${target} `) ||
      normalizedHaystack.includes(target)
    );
  };

  const positiveGroups: string[][] = [];
  const negatedPhrases: string[] = [];
  let pendingOr = false;

  for (let i = 0; i < terms.length; i += 1) {
    const token = terms[i];
    if (token === 'NOT' && i + 1 < terms.length) {
      const next = terms[i + 1];
      if (next !== 'OR' && next !== 'NOT') {
        i += 1;
        if (offlinePhraseWords(next).length > 0) negatedPhrases.push(next);
      }
      pendingOr = false;
      continue;
    }
    if (token.startsWith('-') && token.length > 1) {
      const stripped = token.slice(1);
      if (offlinePhraseWords(stripped).length > 0) {
        negatedPhrases.push(stripped);
      }
      pendingOr = false;
      continue;
    }
    if (token === 'OR') {
      if (positiveGroups.length > 0) pendingOr = true;
      continue;
    }
    if (offlinePhraseWords(token).length === 0) continue;
    if (pendingOr && positiveGroups.length > 0) {
      positiveGroups[positiveGroups.length - 1].push(token);
    } else {
      positiveGroups.push([token]);
    }
    pendingOr = false;
  }

  for (const neg of negatedPhrases) {
    if (phraseMatches(neg)) return false;
  }
  for (const group of positiveGroups) {
    if (!group.some(phraseMatches)) return false;
  }
  return true;
}

export function operatorForStateFilter(value: string): string {
  return (
    SEARCH_STATE_FILTERS.find((filter) => filter.value === value)?.operator ||
    ''
  );
}

export function hasExplicitStateFilter(rawQuery: string): boolean {
  const tokens = tokenizeSearchInput(rawQuery);
  return tokens.some(
    (token) =>
      !isQuotedToken(token) && EXPLICIT_STATE_TOKEN_PATTERN.test(token),
  );
}

export function splitPrimaryStateFilter(rawQuery: string): {
  textQuery: string;
  primaryFilter: SearchStateFilter;
} {
  const tokens = tokenizeSearchInput(rawQuery);
  const remaining: string[] = [];
  let primaryFilter: SearchStateFilter | null = null;

  for (const token of tokens) {
    if (isQuotedToken(token)) {
      remaining.push(token);
      continue;
    }
    const match = token.match(SINGLE_STATE_TOKEN_PATTERN);
    if (match) {
      if (primaryFilter === null) {
        primaryFilter = match[1].toLowerCase() as SearchStateFilter;
      }
      continue;
    }
    remaining.push(token);
  }

  return {
    textQuery: remaining.join(' ').trim(),
    primaryFilter: primaryFilter ?? 'all',
  };
}

export function canonicalizeSearchQuery(rawQuery: string): string {
  const parsed = splitPrimaryStateFilter(rawQuery);
  const operator = operatorForStateFilter(parsed.primaryFilter);
  return [parsed.textQuery, operator].filter(Boolean).join(' ').trim();
}

export function buildSearchQuery(
  rawQuery: string,
  activeFilter: SearchStateFilter = 'all',
): string {
  const operator = operatorForStateFilter(activeFilter);
  if (!operator) {
    return canonicalizeSearchQuery(rawQuery);
  }
  const { textQuery } = splitPrimaryStateFilter(rawQuery);
  return [textQuery, operator].filter(Boolean).join(' ').trim();
}

export function buildPinnedSearchQuery(rawQuery: string): string {
  if (!rawQuery.trim()) return '';
  if (hasExplicitStateFilter(rawQuery)) {
    return canonicalizeSearchQuery(rawQuery);
  }
  return buildSearchQuery(rawQuery, 'unread');
}

export function buildPinnedSearchHref(search: {
  query: string;
  sort: SearchSort;
}): string {
  const params = new URLSearchParams();
  params.set('q', buildPinnedSearchQuery(search.query));
  params.set('sort', search.sort);
  return `/search?${params.toString()}`;
}

export function hasPositiveSearchTerms(rawQuery: string): boolean {
  const tokens = tokenizeSearchInput(rawQuery);
  const textTerms: string[] = [];

  for (const token of tokens) {
    if (!isQuotedToken(token)) {
      const operatorMatch = token.match(SUPPORTED_FILTER_OPERATOR_PATTERN);
      if (operatorMatch && unquoteSearchValue(operatorMatch[1])) {
        continue;
      }
    }
    textTerms.push(token);
  }

  for (let i = 0; i < textTerms.length; i += 1) {
    const token = textTerms[i];
    if (token === 'NOT' && i + 1 < textTerms.length) {
      const next = textTerms[i + 1];
      if (next !== 'OR' && next !== 'NOT') {
        i += 1;
      }
      continue;
    }
    if (token.startsWith('-') && token.length > 1) {
      continue;
    }
    if (token === 'OR') {
      continue;
    }
    if (/[\p{L}\p{N}]/u.test(unquoteSearchValue(token))) {
      return true;
    }
  }

  return false;
}

export function resolveClientSearchSort(
  rawQuery: string,
  rawSort?: string | null,
): SearchSort {
  if (!hasPositiveSearchTerms(rawQuery)) {
    return 'recent';
  }
  return rawSort === 'recent' ? 'recent' : 'relevance';
}

export function findActiveSavedSearchId(
  searches: readonly SavedSearchQueryTarget[],
  current: { query: string; sort?: string | null },
): string | null {
  const rawQuery = current.query.trim();
  if (!rawQuery) return null;

  const currentCanonical = canonicalizeSearchQuery(rawQuery);
  if (!currentCanonical) return null;

  const currentSort = resolveClientSearchSort(rawQuery, current.sort);

  const exactMatch = searches.find(
    (search) =>
      resolveClientSearchSort(search.query, search.sort) === currentSort &&
      canonicalizeSearchQuery(search.query) === currentCanonical,
  );
  if (exactMatch) {
    return exactMatch.id;
  }

  const unscopedFallbackMatch = searches.find((search) => {
    if (hasExplicitStateFilter(search.query)) return false;
    if (resolveClientSearchSort(search.query, search.sort) !== currentSort) {
      return false;
    }
    const storedCanonical = canonicalizeSearchQuery(search.query);
    const unreadCanonical = buildPinnedSearchQuery(search.query);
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
  const trimmed = normalizeCategory(category);
  if (!trimmed) return '';
  if (/[\s"]/.test(trimmed)) {
    return `category:"${trimmed.replace(/"/g, '""')}"`;
  }
  return `category:${trimmed}`;
}

export function renameCategoryInSearchQuery(
  rawQuery: string,
  sourceCategory: string,
  targetCategory: string,
  options: { caseInsensitive?: boolean } = {},
): string {
  const fromTrimmed = normalizeCategory(sourceCategory);
  const toToken = formatCategorySearchToken(targetCategory);
  if (!fromTrimmed || !toToken || !rawQuery.trim()) {
    return rawQuery;
  }
  const caseInsensitive = options.caseInsensitive !== false;
  const fromNormalized = caseInsensitive
    ? normalizeCategoryKey(fromTrimmed)
    : fromTrimmed;

  const tokens = tokenizeSearchInput(rawQuery);
  let changed = false;
  const rewritten = tokens.map((token) => {
    if (isQuotedToken(token)) return token;
    const match = token.match(/^category\s*:(.*)$/i);
    if (!match) return token;
    const value = normalizeCategory(unquoteSearchValue(match[1]));
    if (!value) return token;
    const matches = caseInsensitive
      ? normalizeCategoryKey(value) === fromNormalized
      : value === fromTrimmed;
    if (!matches) return token;
    changed = true;
    return toToken;
  });

  return changed ? rewritten.join(' ').trim() : rawQuery;
}

export function extractCategorySearchFilter(rawQuery: string): {
  category: string | null;
  remainingQuery: string;
} {
  const tokens = tokenizeSearchInput(rawQuery);
  const remaining: string[] = [];
  let category: string | null = null;

  for (const token of tokens) {
    if (!isQuotedToken(token)) {
      const match = token.match(/^category\s*:(.*)$/i);
      if (match) {
        const value = normalizeCategory(unquoteSearchValue(match[1]));
        if (value) {
          category = value;
          continue;
        }
      }
    }
    remaining.push(token);
  }

  return {
    category,
    remainingQuery: remaining.join(' ').trim(),
  };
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
