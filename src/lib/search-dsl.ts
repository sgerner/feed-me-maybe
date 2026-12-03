import {
  extractPositiveHighlightTerms,
  extractPhraseWords,
  extractSearchStateFilters,
  extractStandaloneNegation,
  extractStandaloneNegationFromFts,
  foldSearchDiacritics,
  formatFtsColumnExpr,
  isQuotedSearchToken,
  KNOWN_SEARCH_OPERATORS,
  matchesOfflineSearchArticle,
  MAX_SEARCH_LENGTH,
  normalizeDomainFilter,
  normalizeFtsPhrase,
  normalizeFtsSearchQuery,
  parseDate,
  parseSearchQuery,
  quoteSearchTokenIfNeeded,
  SearchQueryError,
  stripSearchStateFilters,
  tokenizeSearchInput,
  unquoteSearchValue,
  type FtsClauseItem,
  type FtsFieldTarget,
  type FtsTokenEntry,
  type NormalizedFtsSearchQuery,
  type OfflineSearchableArticle,
  type ParsedSearchQuery,
  type SearchDatePresetValue,
  type SearchFilters,
  type SearchScope,
  type SearchStateFilterValue,
} from './search-query.ts';

export {
  extractPhraseWords,
  extractPositiveHighlightTerms,
  extractStandaloneNegation,
  extractStandaloneNegationFromFts,
  foldSearchDiacritics,
  formatFtsColumnExpr,
  matchesOfflineSearchArticle,
  MAX_SEARCH_LENGTH,
  normalizeDomainFilter,
  normalizeFtsPhrase,
  normalizeFtsSearchQuery,
  parseDate,
  parseSearchQuery,
  quoteSearchTokenIfNeeded,
  SearchQueryError,
  tokenizeSearchInput,
  unquoteSearchValue,
  type FtsClauseItem,
  type FtsFieldTarget,
  type FtsTokenEntry,
  type NormalizedFtsSearchQuery,
  type OfflineSearchableArticle,
  type ParsedSearchQuery,
  type SearchDatePresetValue,
  type SearchFilters,
  type SearchScope,
  type SearchStateFilterValue,
};

export type FeedPickerOption = {
  id: string;
  title: string;
  category?: string | null;
};

export type DerivedSearchToolbarState = {
  stateFilter: SearchStateFilterValue;
  scope: SearchScope;
  feedValue: string;
  categoryValue: string;
  datePreset: SearchDatePresetValue;
  activeFilterCount: number;
};

function isUnquotedOperatorToken(
  token: string,
): { negated: boolean; name: string; rawValue: string; value: string } | null {
  if (isQuotedSearchToken(token)) {
    return null;
  }
  let negated = false;
  let rest = token;
  if (rest.startsWith('-') && rest.length > 1) {
    negated = true;
    rest = rest.slice(1);
  }
  const match = rest.match(/^([a-z][a-z_]*)\s*:(.*)$/i);
  if (!match) return null;
  const name = match[1].toLowerCase();
  if (!KNOWN_SEARCH_OPERATORS.has(name)) return null;
  return {
    negated,
    name,
    rawValue: match[2],
    value: unquoteSearchValue(match[2]),
  };
}

function normalizeDatePresetToken(
  name: string,
  value: string,
): SearchDatePresetValue {
  const lower = value.trim().toLowerCase();
  if (!lower) return '';
  if (name === 'before') return 'custom';
  const stripped =
    name === 'date' && lower.endsWith('/') ? lower.slice(0, -1) : lower;
  if (name === 'date' && stripped.includes('/')) return 'custom';
  if (
    stripped === '24h' ||
    stripped === '1d' ||
    stripped === 'p1d' ||
    stripped === 'pt24h'
  ) {
    return '24h';
  }
  if (stripped === '7d' || stripped === '1w' || stripped === 'p1w') {
    return '7d';
  }
  if (stripped === '30d' || stripped === '1m' || stripped === 'p1m') {
    return '30d';
  }
  if (stripped === '365d' || stripped === '1y' || stripped === 'p1y') {
    return 'P1Y';
  }
  return 'custom';
}

function scopeFromOperatorName(name: string): SearchScope | null {
  if (name === 'title' || name === 'intitle') return 'title';
  if (name === 'content' || name === 'intext') return 'content';
  if (name === 'author') return 'author';
  if (name === 'domain') return 'domain';
  if (name === 'url' || name === 'inurl') return 'url';
  return null;
}

export function resolveMatchedFeedOption(
  rawFeedTokenValue: string,
  feeds: readonly FeedPickerOption[],
): string {
  const needle = rawFeedTokenValue.trim().toLowerCase();
  if (!needle) return '';
  const exact = feeds.find(
    (feed) =>
      feed.id.trim().toLowerCase() === needle ||
      feed.title.trim().toLowerCase() === needle,
  );
  if (exact) return exact.title || exact.id;
  const partial = feeds.find((feed) =>
    feed.title.toLowerCase().includes(needle),
  );
  return partial ? partial.title || partial.id : rawFeedTokenValue.trim();
}

export function resolveMatchedCategoryOption(
  rawCategoryValue: string,
  categories: readonly string[],
): string {
  const needle = rawCategoryValue.trim().toLowerCase();
  if (!needle) return '';
  const exact = categories.find((cat) => cat.trim().toLowerCase() === needle);
  return exact ?? rawCategoryValue.trim();
}

export function deriveToolbarStateFromQuery(
  rawQuery: string,
  feeds: readonly FeedPickerOption[] = [],
  categories: readonly string[] = [],
): DerivedSearchToolbarState {
  const tokens = tokenizeSearchInput(rawQuery);
  const resolvedStates = extractSearchStateFilters(rawQuery);
  const sawMultipleStates = resolvedStates.length > 1;
  const stateFilter: SearchStateFilterValue =
    resolvedStates.length === 1 ? resolvedStates[0] : 'all';
  let feedValue = '';
  let categoryValue = '';
  let afterPreset: SearchDatePresetValue = '';
  let hasBefore = false;
  const positiveScopes = new Set<SearchScope>();
  let hasExclusions = false;

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === 'OR') continue;
    if (token === 'NOT') {
      if (i + 1 < tokens.length) {
        const nextOp = isUnquotedOperatorToken(tokens[i + 1]);
        if (nextOp && nextOp.name === 'is') {
          const lower = nextOp.value.toLowerCase();
          if (lower === 'unread' || lower === 'read') {
            i += 1;
            continue;
          }
        }
      }
      hasExclusions = true;
      i += 1;
      continue;
    }
    const op = isUnquotedOperatorToken(token);
    if (!op) {
      if (token.startsWith('-') && token.length > 1) {
        hasExclusions = true;
      } else {
        positiveScopes.add('all');
      }
      continue;
    }

    if (op.negated) {
      if (
        op.name === 'is' &&
        (op.value.toLowerCase() === 'unread' ||
          op.value.toLowerCase() === 'read')
      ) {
        continue;
      }
      hasExclusions = true;
      continue;
    }

    if (op.name === 'is') {
      continue;
    }

    if (op.name === 'feed' || op.name === 'from') {
      if (op.value) {
        feedValue = resolveMatchedFeedOption(op.value, feeds);
      }
      continue;
    }

    if (op.name === 'category') {
      if (op.value) {
        categoryValue = resolveMatchedCategoryOption(op.value, categories);
      }
      continue;
    }

    if (op.name === 'after') {
      const detected = normalizeDatePresetToken('after', op.value);
      if (detected) {
        afterPreset = detected;
      }
      continue;
    }

    if (op.name === 'before') {
      if (op.value.trim()) {
        hasBefore = true;
      }
      continue;
    }

    if (op.name === 'date') {
      const trimmedVal = op.value.trim();
      if (trimmedVal) {
        const slashIdx = trimmedVal.indexOf('/');
        if (slashIdx !== -1) {
          const startPart = trimmedVal.slice(0, slashIdx).trim();
          const endPart = trimmedVal.slice(slashIdx + 1).trim();
          if (startPart || endPart) {
            afterPreset = startPart
              ? normalizeDatePresetToken('after', startPart)
              : '';
            hasBefore = Boolean(endPart);
          }
        } else if (/^\d{4}-\d{2}-\d{2}$/.test(trimmedVal)) {
          afterPreset = 'custom';
          hasBefore = true;
        } else {
          afterPreset = normalizeDatePresetToken('date', trimmedVal);
          hasBefore = false;
        }
      }
      continue;
    }

    const opScope = scopeFromOperatorName(op.name);
    if (opScope) {
      positiveScopes.add(opScope);
    }
  }

  const datePreset: SearchDatePresetValue = hasBefore ? 'custom' : afterPreset;

  let scope: SearchScope = 'all';
  if (positiveScopes.size === 1) {
    const [only] = positiveScopes;
    scope = only;
  }

  let activeFilterCount = 0;
  if (stateFilter !== 'all' || sawMultipleStates) activeFilterCount += 1;
  if (scope !== 'all') activeFilterCount += 1;
  if (feedValue) activeFilterCount += 1;
  if (categoryValue) activeFilterCount += 1;
  if (datePreset) activeFilterCount += 1;
  if (hasExclusions) activeFilterCount += 1;

  return {
    stateFilter,
    scope,
    feedValue,
    categoryValue,
    datePreset,
    activeFilterCount,
  };
}

export function setQueryStateFilter(
  rawQuery: string,
  nextState: SearchStateFilterValue,
): string {
  const stripped = stripSearchStateFilters(rawQuery);
  if (nextState === 'all') {
    return stripped;
  }
  return stripped ? `${stripped} is:${nextState}` : `is:${nextState}`;
}

export function setQueryFeedFilter(rawQuery: string, nextFeed: string): string {
  const tokens = tokenizeSearchInput(rawQuery);
  const kept: string[] = [];
  for (const token of tokens) {
    const op = isUnquotedOperatorToken(token);
    if (op && !op.negated && (op.name === 'feed' || op.name === 'from')) {
      continue;
    }
    kept.push(token);
  }
  const trimmed = nextFeed.trim();
  if (trimmed) {
    kept.push(`feed:${quoteSearchTokenIfNeeded(trimmed)}`);
  }
  return kept.join(' ').trim();
}

export function toggleQueryFeedExclusion(
  rawQuery: string,
  feedLabel: string,
): string {
  const targetLower = feedLabel.trim().toLowerCase();
  if (!targetLower) return rawQuery.trim();
  const tokens = tokenizeSearchInput(rawQuery);
  const kept: string[] = [];
  let removedExclusion = false;

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === 'NOT' && i + 1 < tokens.length) {
      const nextOp = isUnquotedOperatorToken(tokens[i + 1]);
      if (
        nextOp &&
        (nextOp.name === 'feed' || nextOp.name === 'from') &&
        nextOp.value.trim().toLowerCase() === targetLower
      ) {
        removedExclusion = true;
        i += 1;
        continue;
      }
    }
    const op = isUnquotedOperatorToken(token);
    if (
      op &&
      (op.name === 'feed' || op.name === 'from') &&
      op.value.trim().toLowerCase() === targetLower
    ) {
      if (op.negated) {
        removedExclusion = true;
      }
      continue;
    }
    kept.push(token);
  }

  if (!removedExclusion) {
    kept.push(`-feed:${quoteSearchTokenIfNeeded(feedLabel.trim())}`);
  }
  return kept.join(' ').trim();
}

export function setQueryCategoryFilter(
  rawQuery: string,
  nextCategory: string,
): string {
  const tokens = tokenizeSearchInput(rawQuery);
  const kept: string[] = [];
  for (const token of tokens) {
    const op = isUnquotedOperatorToken(token);
    if (op && !op.negated && op.name === 'category') {
      continue;
    }
    kept.push(token);
  }
  const trimmed = nextCategory.trim();
  if (trimmed) {
    kept.push(`category:${quoteSearchTokenIfNeeded(trimmed)}`);
  }
  return kept.join(' ').trim();
}

export function setQueryDatePreset(
  rawQuery: string,
  preset: Exclude<SearchDatePresetValue, 'custom'>,
): string {
  const tokens = tokenizeSearchInput(rawQuery);
  const kept: string[] = [];
  for (const token of tokens) {
    const op = isUnquotedOperatorToken(token);
    if (
      op &&
      !op.negated &&
      (op.name === 'after' || op.name === 'before' || op.name === 'date')
    ) {
      continue;
    }
    kept.push(token);
  }
  if (preset) {
    kept.push(`after:${preset}`);
  }
  return kept.join(' ').trim();
}

export function setQueryScope(
  rawQuery: string,
  nextScope: SearchScope,
): { query: string; hasCompleteSearchTerm: boolean } {
  const tokens = tokenizeSearchInput(rawQuery);
  const updated: string[] = [];
  let rewroteAnyTerm = false;

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === 'OR') {
      updated.push(token);
      continue;
    }
    if (token === 'NOT') {
      updated.push(token);
      if (i + 1 < tokens.length) {
        i += 1;
        updated.push(tokens[i]);
      }
      continue;
    }
    if (token.startsWith('-') && token.length > 1) {
      updated.push(token);
      continue;
    }

    const op = isUnquotedOperatorToken(token);
    if (op) {
      const opScope = scopeFromOperatorName(op.name);
      if (opScope) {
        if (!op.value) {
          continue;
        }
        rewroteAnyTerm = true;
        const formattedVal = quoteSearchTokenIfNeeded(op.value);
        updated.push(
          nextScope === 'all' ? formattedVal : `${nextScope}:${formattedVal}`,
        );
        continue;
      }
      updated.push(token);
      continue;
    }

    rewroteAnyTerm = true;
    if (nextScope === 'all') {
      updated.push(token);
    } else {
      const cleanVal = unquoteSearchValue(token);
      updated.push(`${nextScope}:${quoteSearchTokenIfNeeded(cleanVal)}`);
    }
  }

  if (!rewroteAnyTerm && nextScope !== 'all') {
    updated.push(`${nextScope}:`);
    return {
      query: updated.join(' ').trim(),
      hasCompleteSearchTerm: false,
    };
  }

  return {
    query: updated.join(' ').trim(),
    hasCompleteSearchTerm: true,
  };
}

export function stripIncompleteTrailingOperators(rawQuery: string): string {
  const tokens = tokenizeSearchInput(rawQuery);
  const kept = tokens.filter((token) => {
    if (token === 'NOT') return false;
    const op = isUnquotedOperatorToken(token);
    if (op && !op.value) return false;
    return true;
  });
  return kept.join(' ').trim();
}

export type SearchOperatorSuggestion = {
  label: string;
  insertText: string;
  description: string;
  complete: boolean;
};

const BASE_OPERATOR_SUGGESTIONS: ReadonlyArray<{
  operator: string;
  description: string;
  complete?: boolean;
}> = [
  { operator: 'title:', description: 'Match words in article title' },
  { operator: 'author:', description: 'Match article author' },
  { operator: 'content:', description: 'Match article summary or body text' },
  { operator: 'domain:', description: 'Match publisher domain' },
  { operator: 'url:', description: 'Match URL substring' },
  { operator: 'feed:', description: 'Filter by feed name or URL' },
  { operator: 'category:', description: 'Filter by feed or article category' },
  {
    operator: 'after:7d',
    description: 'Published in the last 7 days',
    complete: true,
  },
  {
    operator: 'after:24h',
    description: 'Published in the last 24 hours',
    complete: true,
  },
  {
    operator: 'after:30d',
    description: 'Published in the last 30 days',
    complete: true,
  },
  {
    operator: 'date:P1W/',
    description: 'Rolling ISO 1-week window',
    complete: true,
  },
  { operator: 'is:unread', description: 'Only unread stories', complete: true },
  { operator: 'is:saved', description: 'Only saved stories', complete: true },
  { operator: 'is:read', description: 'Only read stories', complete: true },
  { operator: '-author:', description: 'Exclude an author' },
  { operator: '-domain:', description: 'Exclude a domain' },
  { operator: '-feed:', description: 'Exclude a feed' },
  { operator: '-category:', description: 'Exclude a category' },
];

export function findActiveTokenBounds(
  rawQuery: string,
  cursorIndex: number,
): { start: number; end: number; token: string } {
  const clamped = Math.max(0, Math.min(cursorIndex, rawQuery.length));
  let inQuotes = false;
  let start = 0;
  for (let i = 0; i < clamped; i += 1) {
    const ch = rawQuery[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (!inQuotes && /\s/.test(ch)) {
      start = i + 1;
    }
  }

  let end = clamped;
  while (end < rawQuery.length) {
    const ch = rawQuery[end];
    if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (!inQuotes && /\s/.test(ch)) {
      break;
    }
    end += 1;
  }

  return {
    start,
    end,
    token: rawQuery.slice(start, end),
  };
}

export function getSearchOperatorSuggestions(
  rawQuery: string,
  cursorIndex: number,
  feeds: readonly FeedPickerOption[] = [],
  categories: readonly string[] = [],
  maxResults = 8,
): SearchOperatorSuggestion[] {
  const { token } = findActiveTokenBounds(rawQuery, cursorIndex);
  const lower = token.toLowerCase();
  const negatedPrefix = lower.startsWith('-') ? '-' : '';
  const bareLower = negatedPrefix ? lower.slice(1) : lower;

  const opMatch = bareLower.match(/^([a-z_]+):(.*)$/);
  if (opMatch) {
    const opName = opMatch[1];
    const partialVal = unquoteSearchValue(
      (negatedPrefix ? token.slice(1) : token).slice(opName.length + 1),
    ).toLowerCase();

    if (opName === 'feed' || opName === 'from') {
      return feeds
        .filter(
          (f) =>
            f.title.trim() &&
            (!partialVal || f.title.toLowerCase().includes(partialVal)),
        )
        .slice(0, maxResults)
        .map((f) => {
          const insertText = `${negatedPrefix}${opName}:${quoteSearchTokenIfNeeded(f.title.trim())}`;
          return {
            label: insertText,
            insertText,
            description: negatedPrefix
              ? `Exclude ${f.title}`
              : `Filter to ${f.title}`,
            complete: true,
          };
        });
    }

    if (opName === 'category') {
      return categories
        .filter((cat) => !partialVal || cat.toLowerCase().includes(partialVal))
        .slice(0, maxResults)
        .map((cat) => {
          const insertText = `${negatedPrefix}category:${quoteSearchTokenIfNeeded(cat)}`;
          return {
            label: insertText,
            insertText,
            description: negatedPrefix
              ? `Exclude ${cat} category`
              : `Filter to ${cat} category`,
            complete: true,
          };
        });
    }

    if (!negatedPrefix && opName === 'is') {
      const states = [
        { val: 'unread', desc: 'Unread stories' },
        { val: 'saved', desc: 'Saved bookmarks' },
        { val: 'read', desc: 'Read stories' },
        { val: 'hidden', desc: 'Hidden stories' },
        { val: 'rejected', desc: 'Disliked / rejected stories' },
      ];
      return states
        .filter((s) => !partialVal || s.val.startsWith(partialVal))
        .slice(0, maxResults)
        .map((s) => ({
          label: `is:${s.val}`,
          insertText: `is:${s.val}`,
          description: s.desc,
          complete: true,
        }));
    }

    if (!negatedPrefix && (opName === 'after' || opName === 'date')) {
      const presets =
        opName === 'date'
          ? [
              { val: 'P1D/', desc: 'Last 24 hours (ISO interval)' },
              { val: 'P1W/', desc: 'Last 7 days (ISO interval)' },
              { val: 'P1M/', desc: 'Last month (ISO interval)' },
              { val: 'P1Y/', desc: 'Last year (ISO interval)' },
            ]
          : [
              { val: '24h', desc: 'Last 24 hours' },
              { val: '7d', desc: 'Last 7 days' },
              { val: '30d', desc: 'Last 30 days' },
              { val: 'P1W', desc: 'Past 1 week (ISO)' },
              { val: 'P1M', desc: 'Past 1 month (ISO)' },
              { val: 'P1Y', desc: 'Past 1 year (ISO)' },
            ];
      return presets
        .filter(
          (p) => !partialVal || p.val.toLowerCase().startsWith(partialVal),
        )
        .slice(0, maxResults)
        .map((p) => ({
          label: `${opName}:${p.val}`,
          insertText: `${opName}:${p.val}`,
          description: p.desc,
          complete: true,
        }));
    }
  }

  if (!token) {
    return BASE_OPERATOR_SUGGESTIONS.slice(0, maxResults).map((entry) => ({
      label: entry.operator,
      insertText: entry.operator,
      description: entry.description,
      complete: Boolean(entry.complete),
    }));
  }

  return BASE_OPERATOR_SUGGESTIONS.filter(
    (entry) =>
      entry.operator.toLowerCase().startsWith(lower) &&
      entry.operator.toLowerCase() !== lower,
  )
    .slice(0, maxResults)
    .map((entry) => ({
      label: entry.operator,
      insertText: entry.operator,
      description: entry.description,
      complete: Boolean(entry.complete),
    }));
}

export function applyOperatorSuggestionToQuery(
  rawQuery: string,
  cursorIndex: number,
  suggestion: SearchOperatorSuggestion,
): { query: string; nextCursor: number } {
  const { start, end } = findActiveTokenBounds(rawQuery, cursorIndex);
  const before = rawQuery.slice(0, start);
  const after = rawQuery.slice(end);
  const suffix = suggestion.complete ? (after.startsWith(' ') ? '' : ' ') : '';
  const inserted = `${suggestion.insertText}${suffix}`;
  const nextQuery = `${before}${inserted}${after}`;
  return {
    query: nextQuery,
    nextCursor: before.length + inserted.length,
  };
}
