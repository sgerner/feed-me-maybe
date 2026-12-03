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
export type SearchStateFilterValue = SearchStateFilter;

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

export type CachedSearchableArticle = {
  id: string;
  url: string;
  title: string;
  author?: string | null;
  summary?: string | null;
  content?: string | null;
  categories?: string | null;
  published_at?: number | null;
  fetched_at?: number | null;
  feed_id?: string | null;
  feed_title?: string | null;
  feed_url?: string | null;
  feed_site_url?: string | null;
  feed_category?: string | null;
  feed_enabled?: boolean | number | null;
  cleared_at?: number | null;
  read?: boolean | number | null;
  saved?: boolean | number | null;
  hidden?: boolean | number | null;
  thumbs_up?: boolean | number | null;
  thumbs_down?: boolean | number | null;
  rejected?: boolean | number | null;
};

export type SearchFeedMetadata = {
  id: string;
  title?: string | null;
  category?: string | null;
  url?: string | null;
  site_url?: string | null;
  enabled?: boolean | number | null;
};

export type StreamRemovalOptions = {
  unreadOnly?: boolean;
  savedOnly?: boolean;
  removeOnUnsave?: boolean;
  removeOnRestore?: boolean;
  keepHiddenCards?: boolean;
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

const NAMED_HTML_ENTITIES: Record<string, string> = {
  amp: '&',
  apos: "'",
  gt: '>',
  hellip: '…',
  ldquo: '“',
  lsquo: '‘',
  lt: '<',
  mdash: '—',
  nbsp: ' ',
  ndash: '–',
  quot: '"',
  rdquo: '”',
  rsquo: '’',
};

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

function decodeHtmlEntities(value: string): string {
  return value.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (match, entity: string) => {
    const lower = entity.toLowerCase();
    if (lower in NAMED_HTML_ENTITIES) return NAMED_HTML_ENTITIES[lower];
    if (lower.startsWith('#x')) {
      const code = Number.parseInt(lower.slice(2), 16);
      return Number.isInteger(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : match;
    }
    if (lower.startsWith('#')) {
      const code = Number.parseInt(lower.slice(1), 10);
      return Number.isInteger(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : match;
    }
    return match;
  });
}

function stripSearchHtml(value: string | null | undefined): string {
  if (!value) return '';
  const withoutTags = decodeHtmlEntities(value)
    .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<\/?[a-z!][^>]*>/gi, ' ');
  return decodeHtmlEntities(withoutTags).replace(/\s+/g, ' ').trim();
}

export function tokenizeSearchQuery(value: string): string[] {
  return value.trim().match(/(?:[^\s"]+|"[^"]*")+/g) || [];
}

export function tokenizeSearchInput(raw: string): string[] {
  return tokenizeSearchQuery(raw);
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
  const ftsQuery = makeFtsQuery(tokenizeSearchQuery(query));
  if (!ftsQuery) {
    return { ftsQuery: '', standaloneNegation: null, emptyMatch: true };
  }
  return {
    ftsQuery,
    standaloneNegation: extractStandaloneNegation(ftsQuery),
    emptyMatch: false,
  };
}

type ExtractedSearchTokens = {
  filters: SearchFilters;
  tokens: string[];
  textTerms: string[];
};

function extractSearchTokens(rawQuery: string): ExtractedSearchTokens {
  const query = rawQuery.trim();
  if (query.length > MAX_SEARCH_LENGTH) {
    throw new SearchQueryError(
      `Search queries are limited to ${MAX_SEARCH_LENGTH} characters`,
    );
  }

  const filters: SearchFilters = {};
  const textTerms: string[] = [];
  const tokens = tokenizeSearchQuery(query);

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
        const states = value
          .toLowerCase()
          .split(',')
          .map((item) => item.trim())
          .filter(Boolean);
        if (states.length === 0) {
          throw new SearchQueryError('is requires a value');
        }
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

  return { filters, tokens, textTerms };
}

export function parseSearchQuery(rawQuery: string): ParsedSearchQuery {
  const query = rawQuery.trim();
  const { filters, tokens, textTerms } = extractSearchTokens(query);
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

function tokenizeNormalizedWords(raw: string): string[] {
  const normalized = raw
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase();
  const matches = normalized.match(/[\p{L}\p{N}_]+/gu);
  if (!matches) return [];
  return matches.filter((word) => /[\p{L}\p{N}]/u.test(word));
}

type ParsedTextClauses = {
  positiveGroups: string[][][];
  negatedPhrases: string[][];
};

function parseTextClauses(terms: string[]): ParsedTextClauses {
  const positiveGroups: string[][][] = [];
  let currentGroup: string[][] = [];
  const negatedPhrases: string[][] = [];
  let pendingOr = false;

  for (let i = 0; i < terms.length; i += 1) {
    const token = terms[i];
    if (token === 'NOT' && i + 1 < terms.length) {
      const next = terms[i + 1];
      if (next !== 'OR' && next !== 'NOT') {
        i += 1;
        const phrase = tokenizeNormalizedWords(
          stripSearchHtml(unquoteSearchValue(next)),
        );
        if (phrase.length > 0) negatedPhrases.push(phrase);
      }
      pendingOr = false;
      continue;
    }

    if (token.startsWith('-') && token.length > 1) {
      const phrase = tokenizeNormalizedWords(
        stripSearchHtml(unquoteSearchValue(token.slice(1))),
      );
      if (phrase.length > 0) negatedPhrases.push(phrase);
      pendingOr = false;
      continue;
    }

    if (token === 'OR') {
      if (currentGroup.length > 0) {
        pendingOr = true;
      }
      continue;
    }

    const phrase = tokenizeNormalizedWords(
      stripSearchHtml(unquoteSearchValue(token)),
    );
    if (phrase.length === 0) continue;
    if (pendingOr && currentGroup.length > 0) {
      positiveGroups.push(currentGroup);
      currentGroup = [phrase];
    } else {
      currentGroup.push(phrase);
    }
    pendingOr = false;
  }

  if (currentGroup.length > 0) {
    positiveGroups.push(currentGroup);
  }

  return { positiveGroups, negatedPhrases };
}

function countPhraseOccurrences(
  fieldTokens: readonly string[],
  phraseTokens: readonly string[],
): number {
  const phraseLen = phraseTokens.length;
  if (phraseLen === 0 || fieldTokens.length < phraseLen) return 0;
  let matches = 0;
  const limit = fieldTokens.length - phraseLen;
  for (let i = 0; i <= limit; i += 1) {
    let matched = true;
    for (let j = 0; j < phraseLen; j += 1) {
      if (fieldTokens[i + j] !== phraseTokens[j]) {
        matched = false;
        break;
      }
    }
    if (matched) matches += 1;
  }
  return matches;
}

export function matchesOfflineTextQuery(
  tokens: string[],
  rawHaystack: string | readonly (string | null | undefined)[],
): boolean {
  const terms = extractTextTermsFromTokens(tokens);
  if (terms.length === 0) return true;

  const { positiveGroups, negatedPhrases } = parseTextClauses(terms);
  if (positiveGroups.length === 0 && negatedPhrases.length === 0) {
    return true;
  }

  const rawFields =
    typeof rawHaystack === 'string' ? [rawHaystack] : rawHaystack;
  const tokenizedFields = rawFields
    .map((field) => tokenizeNormalizedWords(stripSearchHtml(field)))
    .filter((words) => words.length > 0);

  const phraseMatches = (phrase: readonly string[]): boolean =>
    tokenizedFields.some(
      (fieldTokens) => countPhraseOccurrences(fieldTokens, phrase) > 0,
    );

  if (negatedPhrases.some(phraseMatches)) {
    return false;
  }

  if (positiveGroups.length > 0) {
    return positiveGroups.some((group) => group.every(phraseMatches));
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

function hasPositiveSearchTermsFallback(rawQuery: string): boolean {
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

export function hasPositiveSearchTerms(
  queryOrParsed: string | Pick<ParsedSearchQuery, 'text'>,
): boolean {
  if (typeof queryOrParsed !== 'string') {
    return Boolean(
      queryOrParsed.text && !extractStandaloneNegation(queryOrParsed.text),
    );
  }
  try {
    const parsed = parseSearchQuery(queryOrParsed);
    return Boolean(parsed.text && !extractStandaloneNegation(parsed.text));
  } catch {
    return hasPositiveSearchTermsFallback(queryOrParsed);
  }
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
  if (!hasPositiveSearchTerms(parsed)) {
    return 'recent';
  }
  return requestedSort ?? 'relevance';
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
  options: StreamRemovalOptions = {},
): boolean {
  const effectiveRemoveOnUnsave = Boolean(
    options.savedOnly || options.removeOnUnsave,
  );
  const isRestoreAction = action === 'restore' || action === 'unhide';

  if (action === 'unsave' && effectiveRemoveOnUnsave) {
    return true;
  }
  if (options.removeOnRestore && (isRestoreAction || action === 'boost')) {
    return true;
  }
  if (action === 'read' && options.unreadOnly && !options.savedOnly) {
    return true;
  }
  if (options.savedOnly || options.keepHiddenCards) {
    return false;
  }
  return action === 'hide' || action === 'thumbs_down' || action === 'boost';
}

export function shouldRemoveOfflineUpdatedArticle(
  updated: {
    read?: boolean | null;
    saved?: boolean | null;
    hidden?: boolean | null;
    thumbs_down?: boolean | null;
    rejected?: boolean | null;
  },
  options: StreamRemovalOptions & {
    wasHiddenOrRejected?: boolean;
  } = {},
): boolean {
  const effectiveRemoveOnUnsave = Boolean(
    options.savedOnly || options.removeOnUnsave,
  );
  const isNowHiddenOrRejected = Boolean(
    updated.hidden || updated.thumbs_down || updated.rejected,
  );
  const becameRestored = Boolean(
    options.wasHiddenOrRejected && !isNowHiddenOrRejected,
  );

  return Boolean(
    (!options.savedOnly && !options.keepHiddenCards && isNowHiddenOrRejected) ||
    (effectiveRemoveOnUnsave && !updated.saved) ||
    (options.removeOnRestore && becameRestored) ||
    (options.unreadOnly && !options.savedOnly && updated.read),
  );
}

type TokenizedArticleFields = {
  title: string[];
  author: string[];
  summary: string[];
  content: string[];
  feedTitle: string[];
  category: string[];
};

const FIELD_WEIGHTS: ReadonlyArray<{
  key: keyof TokenizedArticleFields;
  weight: number;
}> = [
  { key: 'title', weight: 8 },
  { key: 'feedTitle', weight: 5 },
  { key: 'author', weight: 5 },
  { key: 'category', weight: 4 },
  { key: 'summary', weight: 3 },
  { key: 'content', weight: 1 },
];

function phraseMatchesAnyField(
  fields: TokenizedArticleFields,
  phrase: readonly string[],
): boolean {
  for (const { key } of FIELD_WEIGHTS) {
    if (countPhraseOccurrences(fields[key], phrase) > 0) {
      return true;
    }
  }
  return false;
}

function scoreArticleRelevance(
  fields: TokenizedArticleFields,
  positiveGroups: readonly (readonly (readonly string[])[])[],
): number {
  const seen = new Set<string>();
  const uniquePhrases: Array<readonly string[]> = [];
  for (const group of positiveGroups) {
    for (const phrase of group) {
      const signature = phrase.join(' ');
      if (!seen.has(signature)) {
        seen.add(signature);
        uniquePhrases.push(phrase);
      }
    }
  }

  let totalScore = 0;
  for (const phrase of uniquePhrases) {
    let phraseMatched = false;
    for (const { key, weight } of FIELD_WEIGHTS) {
      const count = countPhraseOccurrences(fields[key], phrase);
      if (count > 0) {
        phraseMatched = true;
        totalScore += (count / (count + 1.2)) * weight;
      }
    }
    if (phraseMatched) {
      totalScore += 10;
    }
  }
  return totalScore;
}

function effectiveTimestamp(
  article: Pick<CachedSearchableArticle, 'published_at' | 'fetched_at'>,
): number | null {
  if (
    typeof article.published_at === 'number' &&
    Number.isFinite(article.published_at)
  ) {
    return article.published_at;
  }
  if (
    typeof article.fetched_at === 'number' &&
    Number.isFinite(article.fetched_at)
  ) {
    return article.fetched_at;
  }
  return null;
}

export function searchCachedArticles<T extends CachedSearchableArticle>(
  articles: readonly T[],
  options: {
    query?: string;
    sort?: SearchSort;
    feeds?: readonly SearchFeedMetadata[];
    constrainToVisibleStream?: boolean;
  } = {},
): {
  parsed: ParsedSearchQuery;
  sort: SearchSort;
  articles: T[];
} {
  const rawQuery = options.query ?? '';
  const constrainToVisibleStream = options.constrainToVisibleStream !== false;
  const parsed = parseSearchQuery(rawQuery);
  const sort = resolveSearchSort(parsed, options.sort);
  const { textTerms } = extractSearchTokens(rawQuery);
  const { positiveGroups, negatedPhrases } = parseTextClauses(textTerms);
  const hasTextClauses = positiveGroups.length > 0 || negatedPhrases.length > 0;

  const feedMap = new Map<string, SearchFeedMetadata>();
  for (const feed of options.feeds ?? []) {
    if (feed?.id) {
      feedMap.set(feed.id, feed);
    }
  }

  const { filters } = parsed;
  const feedNeedle = filters.feed?.trim().toLowerCase() ?? '';
  const categoryNeedle = filters.category?.trim().toLowerCase() ?? '';

  const matched: Array<{ article: T; score: number; timestamp: number }> = [];

  for (const article of articles) {
    const fallbackFeed = article.feed_id
      ? feedMap.get(article.feed_id)
      : undefined;

    const isRead = Boolean(article.read);
    const isSaved = Boolean(article.saved);
    const isHidden = Boolean(article.hidden);
    const isRejected = Boolean(article.rejected || article.thumbs_down);

    const rawEnabled = article.feed_enabled ?? fallbackFeed?.enabled;
    const isFeedEnabled = rawEnabled !== false && rawEnabled !== 0;

    if (article.cleared_at != null && !isSaved) {
      continue;
    }

    if (constrainToVisibleStream) {
      if (
        !filters.feed &&
        !filters.saved &&
        !filters.hidden &&
        !filters.rejected &&
        !isFeedEnabled
      ) {
        continue;
      }

      if (
        !filters.hidden &&
        !filters.rejected &&
        !filters.saved &&
        (isHidden || isRejected)
      ) {
        continue;
      }
    }

    if (filters.unread && isRead) continue;
    if (filters.read && !isRead) continue;
    if (filters.saved && !isSaved) continue;
    if (filters.hidden && !isHidden) continue;
    if (filters.rejected && !isRejected) continue;

    const resolvedFeedTitle = (
      article.feed_title ??
      fallbackFeed?.title ??
      ''
    ).trim();
    const resolvedFeedCategory = (
      article.feed_category ??
      fallbackFeed?.category ??
      ''
    ).trim();

    if (feedNeedle) {
      const feedIdLower = (article.feed_id ?? '').trim().toLowerCase();
      const feedTitleLower = resolvedFeedTitle.toLowerCase();
      const feedUrlLower = (article.feed_url ?? fallbackFeed?.url ?? '')
        .trim()
        .toLowerCase();
      const feedSiteUrlLower = (
        article.feed_site_url ??
        fallbackFeed?.site_url ??
        ''
      )
        .trim()
        .toLowerCase();
      const feedMatches =
        feedIdLower === feedNeedle ||
        feedTitleLower === feedNeedle ||
        feedUrlLower === feedNeedle ||
        feedSiteUrlLower === feedNeedle ||
        feedTitleLower.includes(feedNeedle);
      if (!feedMatches) continue;
    }

    if (categoryNeedle) {
      const feedCategoryLower = resolvedFeedCategory.toLowerCase();
      const itemCategoriesLower = (article.categories ?? '').toLowerCase();
      const categoryMatches =
        feedCategoryLower === categoryNeedle ||
        itemCategoriesLower.includes(categoryNeedle);
      if (!categoryMatches) continue;
    }

    const timestamp = effectiveTimestamp(article);
    if (filters.before !== undefined) {
      if (timestamp === null || !(timestamp < filters.before)) continue;
    }
    if (filters.after !== undefined) {
      if (timestamp === null || !(timestamp >= filters.after)) continue;
    }

    let score = 0;
    if (hasTextClauses) {
      const fields: TokenizedArticleFields = {
        title: tokenizeNormalizedWords(stripSearchHtml(article.title)),
        author: tokenizeNormalizedWords(stripSearchHtml(article.author)),
        summary: tokenizeNormalizedWords(stripSearchHtml(article.summary)),
        content: tokenizeNormalizedWords(stripSearchHtml(article.content)),
        feedTitle: tokenizeNormalizedWords(stripSearchHtml(resolvedFeedTitle)),
        category: tokenizeNormalizedWords(
          stripSearchHtml(
            `${resolvedFeedCategory} ${article.categories ?? ''}`,
          ),
        ),
      };

      if (
        negatedPhrases.some((negated) => phraseMatchesAnyField(fields, negated))
      ) {
        continue;
      }

      if (positiveGroups.length > 0) {
        const matchesPositive = positiveGroups.some((group) =>
          group.every((phrase) => phraseMatchesAnyField(fields, phrase)),
        );
        if (!matchesPositive) continue;
      }

      if (sort === 'relevance' && positiveGroups.length > 0) {
        score = scoreArticleRelevance(fields, positiveGroups);
      }
    }

    matched.push({
      article,
      score,
      timestamp: timestamp ?? 0,
    });
  }

  matched.sort((left, right) => {
    if (sort === 'relevance' && right.score !== left.score) {
      return right.score - left.score;
    }
    if (right.timestamp !== left.timestamp) {
      return right.timestamp - left.timestamp;
    }
    return right.article.id.localeCompare(left.article.id);
  });

  return {
    parsed,
    sort,
    articles: matched.map((entry) => entry.article),
  };
}
