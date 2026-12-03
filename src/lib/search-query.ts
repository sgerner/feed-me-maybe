import { normalizeCategory, normalizeCategoryKey } from '#lib/category.ts';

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

const SINGLE_STATE_TOKEN_PATTERN = /^is:(unread|saved|read|hidden|rejected)$/i;
const EXPLICIT_STATE_TOKEN_PATTERN =
  /^is:(?:unread|saved|read|hidden|rejected)(?:,(?:unread|saved|read|hidden|rejected))*$/i;
const SUPPORTED_FILTER_OPERATOR_PATTERN =
  /^(?:feed|from|category|before|after|is)\s*:(.*)$/i;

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
