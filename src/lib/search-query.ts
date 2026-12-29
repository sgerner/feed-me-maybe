import {
  hasNormalizedArticleTag,
  normalizeArticleTagLabel,
} from '#lib/article-tags.ts';
import { normalizeCategory, normalizeCategoryKey } from '#lib/category.ts';

export const MAX_SEARCH_LENGTH = 500;
export const EMPTY_SEARCH_QUERY_MESSAGE =
  'Enter a search word or supported filter.';

export type SearchSort = 'relevance' | 'recent' | 'oldest';

export function isSearchSort(value: unknown): value is SearchSort {
  return value === 'relevance' || value === 'recent' || value === 'oldest';
}

export function parseSearchSort(value: unknown): SearchSort | undefined {
  return isSearchSort(value) ? value : undefined;
}

export type SearchScope =
  'all' | 'title' | 'content' | 'author' | 'domain' | 'url';

const STATE_FILTER_VALUES = [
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
export type SearchStateFilterValue = SearchStateFilter;
export type SearchFilterPillValue = SearchStateFilter;

export type SearchDatePresetValue =
  '' | '24h' | '7d' | '30d' | 'P1Y' | 'custom';

export type SavedSearchQueryTarget = {
  id: string;
  query: string;
  sort: SearchSort;
};

export const SEARCH_HAS_VALUES = [
  'audio',
  'video',
  'comments',
  'highlights',
  'notes',
] as const;

export type SearchHasFilter = (typeof SEARCH_HAS_VALUES)[number];

export type SearchMinutesConstraint =
  | { op: '<' | '<=' | '>' | '>=' | '='; value: number }
  | { op: '..'; min: number; max: number };

export type SearchFilters = {
  feed?: string;
  excludeFeeds?: string[];
  category?: string;
  excludeCategories?: string[];
  tags?: string[];
  excludeTags?: string[];
  has?: SearchHasFilter[];
  excludeHas?: SearchHasFilter[];
  minutes?: SearchMinutesConstraint[];
  title?: string[];
  excludeTitle?: string[];
  author?: string[];
  excludeAuthor?: string[];
  content?: string[];
  excludeContent?: string[];
  url?: string[];
  excludeUrl?: string[];
  domain?: string[];
  excludeDomain?: string[];
  before?: number;
  after?: number;
  unread?: boolean;
  read?: boolean;
  saved?: boolean;
  hidden?: boolean;
  excludeHidden?: boolean;
  rejected?: boolean;
};

export type FtsFieldTarget = 'all' | 'title' | 'author' | 'content';

export type FtsClauseItem = {
  kind: 'term';
  target: FtsFieldTarget;
  phrase: string;
  words: string[];
  negated: boolean;
};

export type FtsTokenEntry = FtsClauseItem | { kind: 'or' };

export type ParsedSearchQuery = {
  text: string;
  standaloneNegation?: string | null;
  positiveTerms?: string[];
  ftsEntries?: FtsTokenEntry[];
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

export type StreamRemovalOptions = {
  unreadOnly?: boolean;
  savedOnly?: boolean;
  historyOnly?: boolean;
  removeOnUnsave?: boolean;
  removeOnRestore?: boolean;
  keepHiddenCards?: boolean;
};

const KNOWN_OPERATORS = new Set([
  'feed',
  'from',
  'category',
  'tag',
  'has',
  'minutes',
  'before',
  'after',
  'date',
  'is',
  'title',
  'intitle',
  'author',
  'content',
  'intext',
  'url',
  'inurl',
  'domain',
]);

const VALID_STATE_SET = new Set<string>(STATE_FILTER_VALUES);
const VALID_HAS_SET = new Set<string>(SEARCH_HAS_VALUES);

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

function isExplicitSearchStateFilter(
  value: string,
): value is ExplicitSearchStateFilter {
  return VALID_STATE_SET.has(value);
}

function isSearchHasFilter(value: string): value is SearchHasFilter {
  return VALID_HAS_SET.has(value);
}

function parsePositiveMinutesInteger(raw: string): number {
  if (!/^\d+$/.test(raw)) {
    throw new SearchQueryError(
      'minutes must be a positive integer, comparison (<, <=, >, >=), or range (N..M)',
    );
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new SearchQueryError(
      'minutes must be a positive integer greater than 0',
    );
  }
  return parsed;
}

function parseMinutesConstraint(
  rawValue: string,
  negated: boolean,
): SearchMinutesConstraint {
  if (negated) {
    throw new SearchQueryError('minutes filter does not support negation');
  }
  const value = rawValue.trim();
  if (!value) {
    throw new SearchQueryError('minutes requires a value');
  }

  const rangeMatch = value.match(/^(\d+)\.\.(\d+)$/);
  if (rangeMatch) {
    const min = parsePositiveMinutesInteger(rangeMatch[1]);
    const max = parsePositiveMinutesInteger(rangeMatch[2]);
    if (min > max) {
      throw new SearchQueryError(
        `minutes range ${min}..${max} is inverted; minimum must be <= maximum`,
      );
    }
    return { op: '..', min, max };
  }

  const cmpMatch = value.match(/^(<=|>=|<|>)(\d+)$/);
  if (cmpMatch) {
    const op = cmpMatch[1] as '<' | '<=' | '>' | '>=';
    const num = parsePositiveMinutesInteger(cmpMatch[2]);
    return { op, value: num };
  }

  if (/^\d+$/.test(value)) {
    const num = parsePositiveMinutesInteger(value);
    return { op: '=', value: num };
  }

  throw new SearchQueryError(
    'minutes must be a positive integer, comparison (<, <=, >, >=), or range (N..M)',
  );
}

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

export function quoteSearchTokenIfNeeded(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return '';
  if (/[\s"]/u.test(trimmed)) {
    return `"${trimmed.replace(/"/g, '""')}"`;
  }
  return trimmed;
}

function tokenizeSearchQuery(value: string): string[] {
  return value.trim().match(/(?:[^\s"]+|"(?:""|[^"])*")+/g) || [];
}

export function tokenizeSearchInput(value: string): string[] {
  return tokenizeSearchQuery(value);
}

export function extractPhraseWords(raw: string): string[] {
  return unquoteSearchValue(raw)
    .replace(/[^\p{L}\p{N}_-]+/gu, ' ')
    .trim()
    .split(/\s+/)
    .filter((word) => /[\p{L}\p{N}]/u.test(word));
}

export function buildAuthorSearchQuery(
  author: string | null | undefined,
): string | null {
  if (typeof author !== 'string') return null;
  const trimmed = author.trim();
  if (!trimmed) return null;
  if (extractPhraseWords(trimmed).length === 0) return null;
  const escaped = trimmed.replace(/"/g, '""');
  const query = `author:"${escaped}"`;
  if (query.length > MAX_SEARCH_LENGTH) return null;
  return query;
}

function formatFtsColumnExpr(target: FtsFieldTarget, phrase: string): string {
  if (!phrase) return '';
  if (target === 'title') return `title : ${phrase}`;
  if (target === 'author') return `author : ${phrase}`;
  if (target === 'content') return `{summary content} : ${phrase}`;
  return phrase;
}

function daysInUtcMonth(year: number, monthZeroBased: number): number {
  return new Date(Date.UTC(year, monthZeroBased + 1, 0)).getUTCDate();
}

function subtractCalendarDuration(
  nowMs: number,
  parts: {
    years?: number;
    months?: number;
    weeks?: number;
    days?: number;
    hours?: number;
    minutes?: number;
    seconds?: number;
  },
): number {
  const years = parts.years ?? 0;
  const months = parts.months ?? 0;
  const weeks = parts.weeks ?? 0;
  const days = parts.days ?? 0;
  const hours = parts.hours ?? 0;
  const minutes = parts.minutes ?? 0;
  const seconds = parts.seconds ?? 0;

  if (years > 5000 || months > 60000 || weeks > 260000 || days > 2000000) {
    throw new RangeError('Duration out of range');
  }

  let ts = nowMs;
  if (years > 0 || months > 0) {
    const base = new Date(ts);
    const totalMonths =
      base.getUTCFullYear() * 12 + base.getUTCMonth() - (years * 12 + months);
    const targetYear = Math.floor(totalMonths / 12);
    const targetMonth = ((totalMonths % 12) + 12) % 12;
    const clampedDay = Math.min(
      base.getUTCDate(),
      daysInUtcMonth(targetYear, targetMonth),
    );
    ts = Date.UTC(
      targetYear,
      targetMonth,
      clampedDay,
      base.getUTCHours(),
      base.getUTCMinutes(),
      base.getUTCSeconds(),
      base.getUTCMilliseconds(),
    );
  }

  const fixedOffsetMs =
    (weeks * 7 + days) * 86_400_000 +
    hours * 3_600_000 +
    minutes * 60_000 +
    seconds * 1_000;
  const result = ts - fixedOffsetMs;
  if (!Number.isFinite(result)) {
    throw new RangeError('Duration out of range');
  }
  return result;
}

function tryParseRelativeDuration(raw: string, nowMs: number): number | null {
  const shorthand = raw.match(/^(\d+)([hdwmy])$/i);
  if (shorthand) {
    const amount = Number.parseInt(shorthand[1], 10);
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new RangeError('Zero duration');
    }
    const unit = shorthand[2].toLowerCase();
    if (unit === 'h') return subtractCalendarDuration(nowMs, { hours: amount });
    if (unit === 'd') return subtractCalendarDuration(nowMs, { days: amount });
    if (unit === 'w') return subtractCalendarDuration(nowMs, { weeks: amount });
    if (unit === 'm')
      return subtractCalendarDuration(nowMs, { months: amount });
    if (unit === 'y') return subtractCalendarDuration(nowMs, { years: amount });
  }

  if (/^P/i.test(raw)) {
    const hasTimeSeparator = /T/i.test(raw);
    const isoMatch = raw.match(
      /^P(?:(\d+)Y)?(?:(\d+)M)?(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/i,
    );
    if (!isoMatch) {
      throw new RangeError('Invalid ISO duration');
    }
    const [
      ,
      yearsRaw,
      monthsRaw,
      weeksRaw,
      daysRaw,
      hoursRaw,
      minutesRaw,
      secondsRaw,
    ] = isoMatch;
    if (
      hasTimeSeparator &&
      hoursRaw === undefined &&
      minutesRaw === undefined &&
      secondsRaw === undefined
    ) {
      throw new RangeError('Empty time component in ISO duration');
    }
    if (
      yearsRaw === undefined &&
      monthsRaw === undefined &&
      weeksRaw === undefined &&
      daysRaw === undefined &&
      hoursRaw === undefined &&
      minutesRaw === undefined &&
      secondsRaw === undefined
    ) {
      throw new RangeError('Empty ISO duration');
    }
    const years = yearsRaw ? Number.parseInt(yearsRaw, 10) : 0;
    const months = monthsRaw ? Number.parseInt(monthsRaw, 10) : 0;
    const weeks = weeksRaw ? Number.parseInt(weeksRaw, 10) : 0;
    const days = daysRaw ? Number.parseInt(daysRaw, 10) : 0;
    const hours = hoursRaw ? Number.parseInt(hoursRaw, 10) : 0;
    const minutes = minutesRaw ? Number.parseInt(minutesRaw, 10) : 0;
    const seconds = secondsRaw ? Number.parseInt(secondsRaw, 10) : 0;
    if (years + months + weeks + days + hours + minutes + seconds <= 0) {
      throw new RangeError('Zero ISO duration');
    }
    return subtractCalendarDuration(nowMs, {
      years,
      months,
      weeks,
      days,
      hours,
      minutes,
      seconds,
    });
  }

  return null;
}

const STRICT_ISO_DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const STRICT_ISO_DATETIME_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})$/i;

export function parseDate(
  value: string,
  operator: 'before' | 'after' | 'date' = 'after',
  now: number = Date.now(),
): number {
  const errorMessage = `${operator} must be an ISO date, YYYY-MM-DD, or relative span (e.g. 24h, 7d, P1W)`;
  let normalized = unquoteSearchValue(value);
  if (!normalized) {
    throw new SearchQueryError(errorMessage);
  }

  if (/^date:/i.test(normalized)) {
    normalized = unquoteSearchValue(normalized.slice(5));
  }
  if (operator !== 'before' && normalized.endsWith('/')) {
    normalized = normalized.slice(0, -1).trim();
  } else if (operator === 'before' && normalized.startsWith('/')) {
    normalized = normalized.slice(1).trim();
  }
  if (!normalized || normalized.includes('/')) {
    throw new SearchQueryError(errorMessage);
  }

  try {
    const relative = tryParseRelativeDuration(normalized, now);
    if (relative !== null) {
      return relative;
    }
  } catch {
    throw new SearchQueryError(errorMessage);
  }

  const dateOnlyMatch = normalized.match(STRICT_ISO_DATE_ONLY_RE);
  if (dateOnlyMatch) {
    const year = Number.parseInt(dateOnlyMatch[1], 10);
    const month = Number.parseInt(dateOnlyMatch[2], 10);
    const day = Number.parseInt(dateOnlyMatch[3], 10);
    if (
      month < 1 ||
      month > 12 ||
      day < 1 ||
      day > daysInUtcMonth(year, month - 1)
    ) {
      throw new SearchQueryError(errorMessage);
    }
    return Date.UTC(year, month - 1, day, 0, 0, 0, 0);
  }

  if (!STRICT_ISO_DATETIME_RE.test(normalized)) {
    throw new SearchQueryError(errorMessage);
  }

  const timestamp = Date.parse(normalized);
  if (!Number.isFinite(timestamp)) {
    throw new SearchQueryError(errorMessage);
  }
  return timestamp;
}

function normalizeDomainFilter(raw: string): string {
  let cleaned = unquoteSearchValue(raw).trim().toLowerCase();
  if (!cleaned) {
    throw new SearchQueryError('domain requires a value');
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(cleaned)) {
    try {
      cleaned = new URL(cleaned).hostname.toLowerCase();
    } catch {
      cleaned = cleaned.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
    }
  }
  cleaned = (cleaned.split(/[/?#]/)[0] ?? '').trim();
  const atIndex = cleaned.lastIndexOf('@');
  if (atIndex !== -1) {
    cleaned = cleaned.slice(atIndex + 1);
  }
  cleaned = cleaned.replace(/:\d+$/, '').replace(/^\.+|\.+$/g, '');
  if (!cleaned || /\s/.test(cleaned) || !/[\p{L}\p{N}]/u.test(cleaned)) {
    throw new SearchQueryError('domain must be a valid hostname');
  }
  return cleaned;
}

function compileFtsEntries(entries: FtsTokenEntry[]): {
  text: string;
  standaloneNegation: string | null;
  positiveTerms: string[];
} {
  const positiveParts: string[] = [];
  const negatedExprs: string[] = [];
  const positiveTerms: string[] = [];
  let pendingOr = false;

  for (const entry of entries) {
    if (entry.kind === 'or') {
      if (positiveParts.length > 0) {
        pendingOr = true;
      }
      continue;
    }

    const expr = formatFtsColumnExpr(entry.target, entry.phrase);
    if (!expr) continue;

    if (entry.negated) {
      negatedExprs.push(expr);
      pendingOr = false;
      continue;
    }

    const joinedWords = entry.words.join(' ');
    if (joinedWords && !positiveTerms.includes(joinedWords)) {
      positiveTerms.push(joinedWords);
    }
    if (pendingOr && positiveParts.length > 0) {
      positiveParts.push('OR', expr);
    } else {
      positiveParts.push(expr);
    }
    pendingOr = false;
  }

  const positiveExpr = positiveParts.join(' ');
  const negationExpr = negatedExprs.map((expr) => `NOT ${expr}`).join(' ');

  if (!positiveExpr) {
    return {
      text: negationExpr,
      standaloneNegation: negatedExprs.length
        ? negatedExprs.join(' OR ')
        : null,
      positiveTerms,
    };
  }
  if (!negationExpr) {
    return { text: positiveExpr, standaloneNegation: null, positiveTerms };
  }
  const wrappedPositive = positiveParts.includes('OR')
    ? `(${positiveExpr})`
    : positiveExpr;
  return {
    text: `${wrappedPositive} ${negationExpr}`,
    standaloneNegation: null,
    positiveTerms,
  };
}

/**
 * Extracts a quote-safe standalone FTS5 negation expression when `ftsText`
 * contains only `NOT ...` clauses, preserving literal `NOT` inside double quotes
 * (e.g. `NOT "do NOT merge"` -> `"do NOT merge"`).
 */
export function extractStandaloneNegation(ftsText: string): string | null {
  if (!ftsText.startsWith('NOT ')) return null;
  const parts: string[] = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < ftsText.length; i += 1) {
    const ch = ftsText[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
      current += ch;
      continue;
    }
    if (
      !inQuotes &&
      (i === 0 || /\s/.test(ftsText[i - 1])) &&
      ftsText.slice(i, i + 4) === 'NOT '
    ) {
      const trimmed = current.trim();
      if (trimmed) parts.push(trimmed);
      current = '';
      i += 3;
      continue;
    }
    current += ch;
  }
  const tail = current.trim();
  if (tail) parts.push(tail);
  return parts.length ? parts.join(' OR ') : null;
}

function pushFilterValue(
  filters: SearchFilters,
  key: keyof SearchFilters,
  value: string,
): void {
  const existing = filters[key] as string[] | undefined;
  if (existing) {
    existing.push(value);
  } else {
    (filters as Record<string, unknown>)[key] = [value];
  }
}

function applyDateOperator(
  filters: SearchFilters,
  rawValue: string,
  negated: boolean,
  now: number,
): void {
  if (negated) {
    throw new SearchQueryError('Date filters do not support negation');
  }
  const value = unquoteSearchValue(rawValue);
  if (!value) {
    throw new SearchQueryError('date requires a value');
  }
  const slashIndex = value.indexOf('/');
  if (slashIndex !== -1) {
    const startPart = value.slice(0, slashIndex).trim();
    const endPart = value.slice(slashIndex + 1).trim();
    if (!startPart && !endPart) {
      throw new SearchQueryError(
        'date must be an ISO date, YYYY-MM-DD, or relative span (e.g. 24h, 7d, P1W)',
      );
    }
    if (startPart) {
      filters.after = parseDate(startPart, 'date', now);
    } else {
      delete filters.after;
    }
    if (endPart) {
      filters.before = parseDate(endPart, 'date', now);
    } else {
      delete filters.before;
    }
    return;
  }

  const exactDayMatch = value.match(STRICT_ISO_DATE_ONLY_RE);
  if (exactDayMatch) {
    const startOfDay = parseDate(value, 'date', now);
    filters.after = startOfDay;
    filters.before = startOfDay + 86_400_000;
    return;
  }

  filters.after = parseDate(value, 'date', now);
  delete filters.before;
}

function parseStateTokenValues(rawValue: string): ExplicitSearchStateFilter[] {
  const unquoted = unquoteSearchValue(rawValue);
  if (!unquoted) {
    throw new SearchQueryError('is requires a value');
  }
  const rawParts = unquoted.toLowerCase().split(',');
  const states: ExplicitSearchStateFilter[] = [];
  for (const rawPart of rawParts) {
    const state = rawPart.trim();
    if (!state) {
      throw new SearchQueryError('is requires a value');
    }
    if (!isExplicitSearchStateFilter(state)) {
      throw new SearchQueryError(`Unsupported is:${state} filter`);
    }
    states.push(state);
  }
  return states;
}

function clearStateFilters(filters: SearchFilters): void {
  delete filters.unread;
  delete filters.read;
  delete filters.saved;
  delete filters.hidden;
  delete filters.excludeHidden;
  delete filters.rejected;
}

function applyRecognizedStateFilter(
  filters: SearchFilters,
  state: ExplicitSearchStateFilter,
  negated: boolean,
): void {
  if (negated) {
    if (state === 'unread') {
      clearStateFilters(filters);
      filters.read = true;
      return;
    }
    if (state === 'read') {
      clearStateFilters(filters);
      filters.unread = true;
      return;
    }
    if (state === 'hidden') {
      clearStateFilters(filters);
      filters.excludeHidden = true;
      return;
    }
    throw new SearchQueryError(`Unsupported -is:${state} filter`);
  }
  clearStateFilters(filters);
  filters[state] = true;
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

  const tokens = tokenizeSearchInput(query);
  const ftsEntries: FtsTokenEntry[] = [];

  for (let i = 0; i < tokens.length; i += 1) {
    let token = tokens[i];
    let negated = false;

    if (token === 'NOT' && i + 1 < tokens.length) {
      const next = tokens[i + 1];
      if (next !== 'OR' && next !== 'NOT') {
        negated = true;
        i += 1;
        token = next;
      } else {
        continue;
      }
    } else if (token.startsWith('-') && token.length > 1) {
      negated = true;
      token = token.slice(1);
    } else if (!negated && token === 'OR') {
      ftsEntries.push({ kind: 'or' });
      continue;
    }

    const opMatch = isQuotedToken(token)
      ? null
      : token.match(/^([a-z][a-z_]*)\s*:(.*)$/i);
    if (opMatch) {
      const opName = opMatch[1].toLowerCase();
      const opVal = unquoteSearchValue(opMatch[2]);
      if (
        opName === 'title' ||
        opName === 'intitle' ||
        opName === 'author' ||
        opName === 'content' ||
        opName === 'intext'
      ) {
        const words = extractPhraseWords(opVal);
        const phrase = words.length
          ? `"${words.join(' ').replace(/"/g, '""')}"`
          : '';
        if (phrase) {
          const target: FtsFieldTarget =
            opName === 'title' || opName === 'intitle'
              ? 'title'
              : opName === 'author'
                ? 'author'
                : 'content';
          ftsEntries.push({
            kind: 'term',
            target,
            phrase,
            words,
            negated,
          });
        }
        continue;
      }
    }

    const words = extractPhraseWords(token);
    const phrase = words.length
      ? `"${words.join(' ').replace(/"/g, '""')}"`
      : '';
    if (phrase) {
      ftsEntries.push({
        kind: 'term',
        target: 'all',
        phrase,
        words,
        negated,
      });
    }
  }

  const compiled = compileFtsEntries(ftsEntries);
  if (!compiled.text) {
    return { ftsQuery: '', standaloneNegation: null, emptyMatch: true };
  }
  return {
    ftsQuery: compiled.text,
    standaloneNegation: compiled.standaloneNegation,
    emptyMatch: false,
  };
}

export function parseSearchQuery(
  rawQuery: string,
  options: { now?: number } = {},
): ParsedSearchQuery {
  const query = rawQuery.trim();
  if (query.length > MAX_SEARCH_LENGTH) {
    throw new SearchQueryError(
      `Search queries are limited to ${MAX_SEARCH_LENGTH} characters`,
    );
  }

  const now = options.now ?? Date.now();
  const filters: SearchFilters = {};
  const ftsEntries: FtsTokenEntry[] = [];
  const tokens = tokenizeSearchInput(query);

  for (let i = 0; i < tokens.length; i += 1) {
    const rawToken = tokens[i];

    if (rawToken === 'OR') {
      ftsEntries.push({ kind: 'or' });
      continue;
    }

    let negated = false;
    let candidate = rawToken;

    if (rawToken === 'NOT') {
      if (i + 1 < tokens.length) {
        const next = tokens[i + 1];
        if (next !== 'OR' && next !== 'NOT') {
          negated = true;
          i += 1;
          candidate = next;
          if (candidate.startsWith('-') && candidate.length > 1) {
            candidate = candidate.slice(1);
          }
        } else {
          continue;
        }
      } else {
        continue;
      }
    } else if (rawToken.startsWith('-') && rawToken.length > 1) {
      negated = true;
      candidate = rawToken.slice(1);
    }

    const operator = isQuotedToken(candidate)
      ? null
      : candidate.match(/^([a-z][a-z_]*)\s*:(.*)$/i);

    if (!operator || !KNOWN_OPERATORS.has(operator[1].toLowerCase())) {
      const words = extractPhraseWords(candidate);
      const phrase = words.length
        ? `"${words.join(' ').replace(/"/g, '""')}"`
        : '';
      if (phrase) {
        ftsEntries.push({
          kind: 'term',
          target: 'all',
          phrase,
          words,
          negated,
        });
      }
      continue;
    }

    const name = operator[1].toLowerCase();
    const value = unquoteSearchValue(operator[2]);
    if (!value) {
      throw new SearchQueryError(`${name} requires a value`);
    }

    switch (name) {
      case 'feed':
      case 'from':
        if (negated) {
          pushFilterValue(filters, 'excludeFeeds', value);
        } else {
          filters.feed = value;
        }
        break;
      case 'category': {
        const normalizedCat = normalizeCategory(value);
        if (!normalizedCat) {
          throw new SearchQueryError('category requires a value');
        }
        if (negated) {
          pushFilterValue(filters, 'excludeCategories', normalizedCat);
        } else {
          filters.category = normalizedCat;
        }
        break;
      }
      case 'tag': {
        const normalizedTag = normalizeArticleTagLabel(value);
        if (!normalizedTag) {
          throw new SearchQueryError('tag requires a value');
        }
        if (negated) {
          pushFilterValue(filters, 'excludeTags', normalizedTag);
        } else {
          pushFilterValue(filters, 'tags', normalizedTag);
        }
        break;
      }
      case 'has': {
        const normalizedHas = value.trim().toLowerCase();
        if (!normalizedHas) {
          throw new SearchQueryError('has requires a value');
        }
        if (!isSearchHasFilter(normalizedHas)) {
          throw new SearchQueryError(
            `Unsupported ${negated ? '-has' : 'has'}:${normalizedHas} filter`,
          );
        }
        const targetKey = negated ? 'excludeHas' : 'has';
        const existing = filters[targetKey];
        if (existing) {
          if (!existing.includes(normalizedHas)) {
            existing.push(normalizedHas);
          }
        } else {
          filters[targetKey] = [normalizedHas];
        }
        break;
      }
      case 'minutes': {
        const constraint = parseMinutesConstraint(value, negated);
        if (filters.minutes) {
          filters.minutes.push(constraint);
        } else {
          filters.minutes = [constraint];
        }
        break;
      }
      case 'before':
        if (negated) {
          throw new SearchQueryError('before filter does not support negation');
        }
        filters.before = parseDate(value, 'before', now);
        break;
      case 'after':
        if (negated) {
          throw new SearchQueryError('after filter does not support negation');
        }
        filters.after = parseDate(value, 'after', now);
        break;
      case 'date':
        applyDateOperator(filters, value, negated, now);
        break;
      case 'is': {
        const states = parseStateTokenValues(operator[2]);
        for (const state of states) {
          applyRecognizedStateFilter(filters, state, negated);
        }
        break;
      }
      case 'title':
      case 'intitle': {
        const words = extractPhraseWords(value);
        const phrase = words.length
          ? `"${words.join(' ').replace(/"/g, '""')}"`
          : '';
        if (!phrase) {
          throw new SearchQueryError(`${name} requires a searchable word`);
        }
        if (negated) pushFilterValue(filters, 'excludeTitle', value);
        else pushFilterValue(filters, 'title', value);
        ftsEntries.push({
          kind: 'term',
          target: 'title',
          phrase,
          words,
          negated,
        });
        break;
      }
      case 'author': {
        const words = extractPhraseWords(value);
        const phrase = words.length
          ? `"${words.join(' ').replace(/"/g, '""')}"`
          : '';
        if (!phrase) {
          throw new SearchQueryError('author requires a searchable word');
        }
        if (negated) pushFilterValue(filters, 'excludeAuthor', value);
        else pushFilterValue(filters, 'author', value);
        ftsEntries.push({
          kind: 'term',
          target: 'author',
          phrase,
          words,
          negated,
        });
        break;
      }
      case 'content':
      case 'intext': {
        const words = extractPhraseWords(value);
        const phrase = words.length
          ? `"${words.join(' ').replace(/"/g, '""')}"`
          : '';
        if (!phrase) {
          throw new SearchQueryError(`${name} requires a searchable word`);
        }
        if (negated) pushFilterValue(filters, 'excludeContent', value);
        else pushFilterValue(filters, 'content', value);
        ftsEntries.push({
          kind: 'term',
          target: 'content',
          phrase,
          words,
          negated,
        });
        break;
      }
      case 'url':
      case 'inurl': {
        const cleaned = value.trim();
        if (!cleaned) {
          throw new SearchQueryError(`${name} requires a value`);
        }
        if (negated) pushFilterValue(filters, 'excludeUrl', cleaned);
        else pushFilterValue(filters, 'url', cleaned);
        break;
      }
      case 'domain': {
        const domain = normalizeDomainFilter(value);
        if (negated) pushFilterValue(filters, 'excludeDomain', domain);
        else filters.domain = [domain];
        break;
      }
    }
  }

  const compiled = compileFtsEntries(ftsEntries);
  const hasFilters = hasSearchFilters(filters);
  if (query && !compiled.text && !hasFilters) {
    throw new SearchQueryError(EMPTY_SEARCH_QUERY_MESSAGE);
  }

  return {
    text: compiled.text,
    standaloneNegation: compiled.standaloneNegation,
    positiveTerms: compiled.positiveTerms,
    ftsEntries,
    filters,
    tokens,
  };
}

function hasSearchFilters(filters: SearchFilters): boolean {
  return Object.values(filters).some((val) =>
    Array.isArray(val) ? val.length > 0 : val !== undefined,
  );
}

function hasPositiveFts(
  parsed: Pick<ParsedSearchQuery, 'text' | 'standaloneNegation'>,
): boolean {
  const standalone =
    parsed.standaloneNegation !== undefined
      ? parsed.standaloneNegation
      : parsed.text
        ? extractStandaloneNegation(parsed.text)
        : null;
  return Boolean(parsed.text && !standalone);
}

export function extractPositiveHighlightTerms(rawQuery: string): string[] {
  const trimmed = rawQuery.trim();
  if (!trimmed) return [];
  try {
    const parsed = parseSearchQuery(trimmed);
    return parsed.positiveTerms ?? [];
  } catch {
    const terms: string[] = [];
    const tokens = tokenizeSearchInput(trimmed);
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i];
      if (token === 'OR') continue;
      if (token === 'NOT') {
        i += 1;
        continue;
      }
      if (token.startsWith('-') && token.length > 1) continue;
      const op = isQuotedToken(token)
        ? null
        : token.match(/^([a-z][a-z_]*)\s*:(.*)$/i);
      if (op) {
        const name = op[1].toLowerCase();
        if (
          name === 'title' ||
          name === 'intitle' ||
          name === 'author' ||
          name === 'content' ||
          name === 'intext'
        ) {
          const words = extractPhraseWords(op[2]);
          if (words.length) terms.push(words.join(' '));
        } else if (!KNOWN_OPERATORS.has(name)) {
          const words = extractPhraseWords(token);
          if (words.length) terms.push(words.join(' '));
        }
        continue;
      }
      const words = extractPhraseWords(token);
      if (words.length) terms.push(words.join(' '));
    }
    return [...new Set(terms)];
  }
}

export function hasPositiveSearchTerms(
  queryOrParsed:
    string | Pick<ParsedSearchQuery, 'text' | 'standaloneNegation'>,
): boolean {
  if (typeof queryOrParsed !== 'string') {
    return hasPositiveFts(queryOrParsed);
  }
  return extractPositiveHighlightTerms(queryOrParsed).length > 0;
}

export function hasSearchCriteria(
  queryOrParsed: string | Pick<ParsedSearchQuery, 'text' | 'filters'>,
): boolean {
  if (typeof queryOrParsed !== 'string') {
    return Boolean(
      queryOrParsed.text || hasSearchFilters(queryOrParsed.filters),
    );
  }
  const trimmed = queryOrParsed.trim();
  if (!trimmed) return false;
  try {
    const parsed = parseSearchQuery(trimmed);
    return Boolean(parsed.text || hasSearchFilters(parsed.filters));
  } catch {
    return true;
  }
}

export function resolveSearchSort(
  parsed: Pick<ParsedSearchQuery, 'text' | 'filters'>,
  requestedSort?: SearchSort,
): SearchSort {
  if (requestedSort !== undefined && !isSearchSort(requestedSort)) {
    throw new SearchQueryError('sort must be recent, oldest, or relevance');
  }
  if (!hasSearchCriteria(parsed)) {
    return requestedSort === 'oldest' ? 'oldest' : 'recent';
  }
  if (requestedSort !== undefined) {
    return requestedSort;
  }
  return parsed.text ? 'relevance' : 'recent';
}

export function resolveEffectiveSearchSort(
  rawQuery: string,
  requestedSort?: string | null,
): SearchSort {
  if (!hasSearchCriteria(rawQuery)) {
    return requestedSort === 'oldest' ? 'oldest' : 'recent';
  }
  if (isSearchSort(requestedSort)) {
    return requestedSort;
  }
  const trimmed = rawQuery.trim();
  if (!trimmed) {
    return 'recent';
  }
  try {
    const parsed = parseSearchQuery(trimmed);
    return parsed.text ? 'relevance' : 'recent';
  } catch {
    return 'relevance';
  }
}

export const resolveClientSearchSort = resolveEffectiveSearchSort;

/* =====================================================================
   STATE FILTER CANONICALIZATION & PINNED SEARCH HELPERS
   ===================================================================== */

function operatorForStateFilter(value: string): string {
  return (
    SEARCH_STATE_FILTERS.find((filter) => filter.value === value)?.operator ||
    ''
  );
}

type AnalyzedQueryStateTokens = {
  nonStateTokens: string[];
  effectiveState: ExplicitSearchStateFilter | 'excludeHidden' | null;
  sawValidStateToken: boolean;
  hasInvalidStateToken: boolean;
};

function analyzeQueryStateTokens(rawQuery: string): AnalyzedQueryStateTokens {
  const tokens = tokenizeSearchInput(rawQuery);
  const nonStateTokens: string[] = [];
  let effectiveState: ExplicitSearchStateFilter | 'excludeHidden' | null = null;
  let sawValidStateToken = false;
  let hasInvalidStateToken = false;

  const applyStates = (
    states: readonly ExplicitSearchStateFilter[],
    negated: boolean,
  ): void => {
    for (const state of states) {
      if (negated) {
        if (state === 'unread') {
          effectiveState = 'read';
        } else if (state === 'read') {
          effectiveState = 'unread';
        } else if (state === 'hidden') {
          effectiveState = 'excludeHidden';
        } else {
          throw new SearchQueryError(`Unsupported -is:${state} filter`);
        }
      } else {
        effectiveState = state;
      }
    }
  };

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (isQuotedToken(token)) {
      nonStateTokens.push(token);
      continue;
    }

    if (token === 'NOT' && i + 1 < tokens.length) {
      const nextRaw = tokens[i + 1];
      if (nextRaw !== 'OR' && nextRaw !== 'NOT' && !isQuotedToken(nextRaw)) {
        const strippedNext =
          nextRaw.startsWith('-') && nextRaw.length > 1
            ? nextRaw.slice(1)
            : nextRaw;
        const nextMatch = strippedNext.match(/^([a-z][a-z_]*)\s*:(.*)$/i);
        if (nextMatch && nextMatch[1].toLowerCase() === 'is') {
          try {
            const states = parseStateTokenValues(nextMatch[2]);
            applyStates(states, true);
            sawValidStateToken = true;
            i += 1;
            continue;
          } catch {
            hasInvalidStateToken = true;
            nonStateTokens.push(token, nextRaw);
            i += 1;
            continue;
          }
        }
      }
    }

    const negatedPrefix = token.startsWith('-') && token.length > 1;
    const candidate = negatedPrefix ? token.slice(1) : token;
    const match = isQuotedToken(candidate)
      ? null
      : candidate.match(/^([a-z][a-z_]*)\s*:(.*)$/i);
    if (match && match[1].toLowerCase() === 'is') {
      try {
        const states = parseStateTokenValues(match[2]);
        applyStates(states, negatedPrefix);
        sawValidStateToken = true;
        continue;
      } catch {
        hasInvalidStateToken = true;
        nonStateTokens.push(token);
        continue;
      }
    }

    nonStateTokens.push(token);
  }

  return {
    nonStateTokens,
    effectiveState,
    sawValidStateToken,
    hasInvalidStateToken,
  };
}

function hasExplicitStateFilter(rawQuery: string): boolean {
  const analyzed = analyzeQueryStateTokens(rawQuery);
  return (
    !analyzed.hasInvalidStateToken &&
    Boolean(
      analyzed.effectiveState && analyzed.effectiveState !== 'excludeHidden',
    )
  );
}

export function streamIncludesHiddenOrRejectedSearch(
  rawQuery: string,
): boolean {
  try {
    const parsed = parseSearchQuery(rawQuery);
    return Boolean(parsed.filters.hidden || parsed.filters.rejected);
  } catch {
    const analyzed = analyzeQueryStateTokens(rawQuery);
    return (
      !analyzed.hasInvalidStateToken &&
      (analyzed.effectiveState === 'hidden' ||
        analyzed.effectiveState === 'rejected')
    );
  }
}

export function isReadOnlySearchQuery(rawQuery: string): boolean {
  try {
    const parsed = parseSearchQuery(rawQuery);
    return Boolean(parsed.filters.read && !parsed.filters.unread);
  } catch {
    const analyzed = analyzeQueryStateTokens(rawQuery);
    return !analyzed.hasInvalidStateToken && analyzed.effectiveState === 'read';
  }
}

export function stripSearchStateFilters(rawQuery: string): string {
  return analyzeQueryStateTokens(rawQuery).nonStateTokens.join(' ').trim();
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

  const analyzed = analyzeQueryStateTokens(trimmed);
  if (analyzed.hasInvalidStateToken) {
    return {
      textQuery: trimmed,
      activeFilter: null,
      stateFilters: [],
      valid: false,
    };
  }

  if (analyzed.effectiveState === 'excludeHidden') {
    return {
      textQuery: [...analyzed.nonStateTokens, '-is:hidden']
        .filter(Boolean)
        .join(' ')
        .trim(),
      activeFilter: 'all',
      stateFilters: [],
      valid: true,
    };
  }

  const activeState = analyzed.effectiveState;

  return {
    textQuery: analyzed.nonStateTokens.join(' ').trim(),
    activeFilter: activeState ?? 'all',
    stateFilters: activeState ? [activeState] : [],
    valid: true,
  };
}

export function canonicalizeSearchQuery(rawQuery: string): string {
  const trimmed = rawQuery.trim();
  if (!trimmed) return '';
  const analyzed = analyzeQueryStateTokens(trimmed);
  if (analyzed.hasInvalidStateToken) {
    return trimmed;
  }
  const stateToken =
    analyzed.effectiveState === 'excludeHidden'
      ? '-is:hidden'
      : analyzed.effectiveState
        ? `is:${analyzed.effectiveState}`
        : '';

  return [...analyzed.nonStateTokens, stateToken]
    .filter(Boolean)
    .join(' ')
    .trim();
}

export function buildSearchQuery(
  rawQuery: string,
  activeFilter: SearchFilterPillValue | null = 'all',
): string {
  const trimmed = rawQuery.trim();
  if (activeFilter === null) {
    return trimmed;
  }
  if (activeFilter === 'all') {
    return stripSearchStateFilters(trimmed);
  }
  const operator = operatorForStateFilter(activeFilter);
  if (!operator) {
    return trimmed;
  }
  const analyzed = analyzeQueryStateTokens(trimmed);
  return [...analyzed.nonStateTokens, operator]
    .filter(Boolean)
    .join(' ')
    .trim();
}

export function buildPinnedSearchQuery(rawQuery: string): string {
  const trimmed = rawQuery.trim();
  if (!trimmed) return '';
  const analyzed = analyzeQueryStateTokens(trimmed);
  if (analyzed.hasInvalidStateToken) {
    return trimmed;
  }
  if (analyzed.effectiveState && analyzed.effectiveState !== 'excludeHidden') {
    return canonicalizeSearchQuery(trimmed);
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
    const match = token.match(/^(-?)category\s*:(.*)$/i);
    if (!match) return token;
    const value = normalizeCategory(unquoteSearchValue(match[2]));
    if (!value) return token;
    const matches = caseInsensitive
      ? normalizeCategoryKey(value) === fromNormalized
      : value === fromTrimmed;
    if (!matches) return token;
    changed = true;
    return `${match[1]}${toToken}`;
  });

  return changed ? rewritten.join(' ').trim() : rawQuery;
}

export function removeCategoryFromSearchQuery(
  rawQuery: string,
  sourceCategory: string,
  options: { caseInsensitive?: boolean } = {},
): string {
  const fromTrimmed = normalizeCategory(sourceCategory);
  if (!fromTrimmed || !rawQuery.trim()) {
    return rawQuery;
  }
  const caseInsensitive = options.caseInsensitive !== false;
  const fromNormalized = caseInsensitive
    ? normalizeCategoryKey(fromTrimmed)
    : fromTrimmed;

  const isMatchingCategoryToken = (token: string): boolean => {
    if (isQuotedToken(token)) return false;
    const match = token.match(/^(-?)category\s*:(.*)$/i);
    if (!match) return false;
    const value = normalizeCategory(unquoteSearchValue(match[2]));
    if (!value) return false;
    return caseInsensitive
      ? normalizeCategoryKey(value) === fromNormalized
      : value === fromTrimmed;
  };

  const tokens = tokenizeSearchInput(rawQuery);
  let changed = false;
  const kept: string[] = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (
      token === 'NOT' &&
      i + 1 < tokens.length &&
      isMatchingCategoryToken(tokens[i + 1])
    ) {
      changed = true;
      i += 1;
      continue;
    }
    if (isMatchingCategoryToken(token)) {
      changed = true;
      continue;
    }
    kept.push(token);
  }

  if (!changed) {
    return rawQuery;
  }

  const cleaned: string[] = [];
  for (const token of kept) {
    if (token === 'OR') {
      const prev = cleaned.at(-1);
      if (!prev || prev === 'OR' || prev === 'NOT') {
        continue;
      }
    }
    cleaned.push(token);
  }
  while (
    cleaned.length > 0 &&
    (cleaned[cleaned.length - 1] === 'OR' ||
      cleaned[cleaned.length - 1] === 'NOT')
  ) {
    cleaned.pop();
  }

  return cleaned.join(' ').trim();
}
export function applyMatchCountDelta(
  currentTotal: number,
  delta: number,
): number {
  return Math.max(0, currentTotal + delta);
}

export function buildSearchOriginUrl(
  rawQuery: string,
  requestedSort?: string | null,
): string {
  const trimmed = rawQuery.trim();
  if (!trimmed) return '/search';
  const params = new URLSearchParams();
  params.set('q', trimmed);
  params.set('sort', resolveClientSearchSort(trimmed, requestedSort));
  return `/search?${params.toString()}`;
}

export function isHistoryStream(options: {
  historyOnly?: boolean;
  pathname?: string;
  loadMoreSearchParams?: Record<string, string>;
}): boolean {
  return Boolean(
    options.historyOnly ||
    options.loadMoreSearchParams?.history === '1' ||
    options.pathname === '/history',
  );
}

export function isUnreadOnlyStream(options: {
  unreadOnly?: boolean;
  savedOnly?: boolean;
  historyOnly?: boolean;
  feedbackMode?: 'standard' | 'boost';
  pathname?: string;
  loadMoreSearchParams?: Record<string, string>;
}): boolean {
  if (
    options.savedOnly ||
    options.historyOnly ||
    options.feedbackMode === 'boost'
  ) {
    return false;
  }
  return Boolean(
    options.unreadOnly || options.loadMoreSearchParams?.unread === '1',
  );
}

export function shouldRemoveArticleFromStream(
  action: string,
  options: StreamRemovalOptions & { snoozedOnly?: boolean } = {},
): boolean {
  const effectiveRemoveOnUnsave = Boolean(
    options.savedOnly || options.removeOnUnsave,
  );
  const isRestoreAction = action === 'restore' || action === 'unhide';

  if (options.snoozedOnly) {
    return action === 'unsnooze';
  }
  if (options.historyOnly) {
    return action === 'unread' || action === 'hide' || action === 'thumbs_down';
  }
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
  return (
    action === 'hide' ||
    action === 'thumbs_down' ||
    action === 'boost' ||
    action === 'snooze'
  );
}

export function shouldRemoveOfflineUpdatedArticle(
  updated: {
    read?: boolean | null;
    saved?: boolean | null;
    hidden?: boolean | null;
    hide_on_open?: boolean | null;
    hidden_by_open?: boolean | null;
    thumbs_down?: boolean | null;
    rejected?: boolean | null;
  },
  options: StreamRemovalOptions & {
    wasHiddenOrRejected?: boolean;
    feedbackMode?: 'standard' | 'boost';
    allowHidden?: boolean;
  } = {},
): boolean {
  if (options.historyOnly) {
    const isRejected = Boolean(updated.thumbs_down || updated.rejected);
    const isPureHideOnOpen = Boolean(
      updated.hide_on_open || updated.hidden_by_open,
    );
    return (
      !updated.read ||
      isRejected ||
      Boolean(updated.hidden && !isPureHideOnOpen)
    );
  }

  const effectiveRemoveOnUnsave = Boolean(
    options.savedOnly || options.removeOnUnsave,
  );
  const allowHidden =
    Boolean(options.savedOnly) ||
    Boolean(options.keepHiddenCards) ||
    Boolean(options.allowHidden) ||
    options.feedbackMode === 'boost';
  const isNowHiddenOrRejected = Boolean(
    updated.hidden || updated.thumbs_down || updated.rejected,
  );
  const becameRestored = Boolean(
    options.wasHiddenOrRejected && !isNowHiddenOrRejected,
  );

  return Boolean(
    (!allowHidden && isNowHiddenOrRejected) ||
    (effectiveRemoveOnUnsave && !updated.saved) ||
    (options.removeOnRestore && becameRestored) ||
    (options.unreadOnly && !options.savedOnly && updated.read),
  );
}

/* =====================================================================
   CLIENT TWO-WAY TOOLBAR SYNC & AUTOCOMPLETE HELPERS
   ===================================================================== */

export type FeedPickerOption = {
  id: string;
  title: string;
  category?: string | null;
  url?: string | null;
  site_url?: string | null;
};

export function formatFeedPickerLabel(
  feed: FeedPickerOption,
  allFeeds: readonly FeedPickerOption[],
): string {
  const title = feed.title.trim() || feed.id;
  const normalizedTitle = title.toLowerCase();
  let duplicateCount = 0;
  for (const candidate of allFeeds) {
    if (
      (candidate.title.trim() || candidate.id).toLowerCase() === normalizedTitle
    ) {
      duplicateCount += 1;
      if (duplicateCount > 1) break;
    }
  }
  if (duplicateCount <= 1) return title;
  const host = extractUrlHost(feed.site_url || feed.url || '');
  return host ? `${title} (${host})` : title;
}

export type DerivedSearchToolbarState = {
  stateFilter: SearchStateFilterValue;
  scope: SearchScope;
  feedValue: string;
  categoryValue: string;
  datePreset: SearchDatePresetValue;
  customDateFrom: string;
  customDateTo: string;
  activeFilterCount: number;
};

function extractIsoDateOnly(
  rawValue: string,
  operator: 'after' | 'before' | 'date' = 'date',
): string {
  let normalized = unquoteSearchValue(rawValue).trim();
  if (!normalized) return '';
  if (operator !== 'before' && normalized.endsWith('/')) {
    normalized = normalized.slice(0, -1).trim();
  } else if (operator === 'before' && normalized.startsWith('/')) {
    normalized = normalized.slice(1).trim();
  }
  const match = normalized.match(STRICT_ISO_DATE_ONLY_RE);
  if (!match) return '';
  const year = Number.parseInt(match[1], 10);
  const month = Number.parseInt(match[2], 10);
  const day = Number.parseInt(match[3], 10);
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > daysInUtcMonth(year, month - 1)
  ) {
    return '';
  }
  return `${match[1]}-${match[2]}-${match[3]}`;
}

function isUnquotedOperatorToken(
  token: string,
): { negated: boolean; name: string; rawValue: string; value: string } | null {
  if (isQuotedToken(token)) {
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
  if (!KNOWN_OPERATORS.has(name)) return null;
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

function resolveMatchedFeedOption(
  rawFeedTokenValue: string,
  feeds: readonly FeedPickerOption[],
): string {
  const needle = rawFeedTokenValue.trim().toLowerCase();
  if (!needle) return '';
  const exactId = feeds.find((feed) => feed.id.trim().toLowerCase() === needle);
  if (exactId) return exactId.id;
  const exactTitles = feeds.filter(
    (feed) => feed.title.trim().toLowerCase() === needle,
  );
  if (exactTitles.length === 1) return exactTitles[0].id;
  if (exactTitles.length > 1) return rawFeedTokenValue.trim();
  const partialMatches = feeds.filter((feed) =>
    feed.title.toLowerCase().includes(needle),
  );
  if (partialMatches.length === 1) return partialMatches[0].id;
  return rawFeedTokenValue.trim();
}

function resolveMatchedCategoryOption(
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
  const analyzedStates = analyzeQueryStateTokens(rawQuery);
  let feedValue = '';
  let categoryValue = '';
  let afterPreset: SearchDatePresetValue = '';
  let hasBeforeBound = false;
  let customDateFrom = '';
  let customDateTo = '';
  const positiveScopes = new Set<SearchScope>();
  let hasExclusions = false;

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === 'OR') continue;
    if (token === 'NOT') {
      if (i + 1 < tokens.length) {
        const nextOp = isUnquotedOperatorToken(tokens[i + 1]);
        if (nextOp && nextOp.name === 'is') {
          i += 1;
          continue;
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

    if (op.name === 'is') {
      if (op.negated && analyzedStates.effectiveState === 'excludeHidden') {
        hasExclusions = true;
      }
      continue;
    }

    if (op.negated) {
      hasExclusions = true;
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
        customDateFrom =
          detected === 'custom' ? extractIsoDateOnly(op.value, 'after') : '';
      }
      continue;
    }

    if (op.name === 'before') {
      if (op.value.trim()) {
        hasBeforeBound = true;
        customDateTo = extractIsoDateOnly(op.value, 'before');
      }
      continue;
    }

    if (op.name === 'date') {
      const trimmedVal = op.value.trim();
      if (!trimmedVal) continue;
      const slashIndex = trimmedVal.indexOf('/');
      if (slashIndex !== -1) {
        const startPart = trimmedVal.slice(0, slashIndex).trim();
        const endPart = trimmedVal.slice(slashIndex + 1).trim();
        if (!startPart && !endPart) {
          afterPreset = 'custom';
          customDateFrom = '';
          customDateTo = '';
        } else {
          afterPreset = startPart
            ? normalizeDatePresetToken('after', startPart)
            : '';
          customDateFrom = startPart
            ? extractIsoDateOnly(startPart, 'date')
            : '';
          hasBeforeBound = Boolean(endPart);
          customDateTo = endPart ? extractIsoDateOnly(endPart, 'date') : '';
        }
      } else if (STRICT_ISO_DATE_ONLY_RE.test(trimmedVal)) {
        afterPreset = 'custom';
        hasBeforeBound = true;
        const exactDay = extractIsoDateOnly(trimmedVal, 'date');
        customDateFrom = exactDay;
        customDateTo = exactDay;
      } else {
        afterPreset = normalizeDatePresetToken('after', trimmedVal);
        hasBeforeBound = false;
        customDateFrom =
          afterPreset === 'custom'
            ? extractIsoDateOnly(trimmedVal, 'date')
            : '';
        customDateTo = '';
      }
      continue;
    }

    const opScope = scopeFromOperatorName(op.name);
    if (opScope) {
      positiveScopes.add(opScope);
    }
  }

  const datePreset: SearchDatePresetValue = hasBeforeBound
    ? 'custom'
    : afterPreset;

  const stateFilter: SearchStateFilterValue =
    analyzedStates.effectiveState &&
    analyzedStates.effectiveState !== 'excludeHidden'
      ? analyzedStates.effectiveState
      : 'all';

  let scope: SearchScope = 'all';
  if (positiveScopes.size === 1) {
    const [only] = positiveScopes;
    scope = only;
  }

  let activeFilterCount = 0;
  if (stateFilter !== 'all') activeFilterCount += 1;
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
    customDateFrom: datePreset === 'custom' ? customDateFrom : '',
    customDateTo: datePreset === 'custom' ? customDateTo : '',
    activeFilterCount,
  };
}

export function setQueryStateFilter(
  rawQuery: string,
  nextState: SearchStateFilterValue,
): string {
  return buildSearchQuery(rawQuery, nextState);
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
  feedId: string,
  legacyFeedTitle?: string,
): string {
  const targetId = feedId.trim();
  const targetLower = targetId.toLowerCase();
  if (!targetLower) return rawQuery.trim();
  const legacyLower = legacyFeedTitle?.trim().toLowerCase() || '';
  const matchesTarget = (value: string): boolean => {
    const normalized = value.trim().toLowerCase();
    return (
      normalized === targetLower ||
      (Boolean(legacyLower) && normalized === legacyLower)
    );
  };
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
        matchesTarget(nextOp.value)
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
      matchesTarget(op.value)
    ) {
      if (op.negated) {
        removedExclusion = true;
      }
      continue;
    }
    kept.push(token);
  }

  if (!removedExclusion) {
    kept.push(`-feed:${quoteSearchTokenIfNeeded(targetId)}`);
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

export function setQueryCustomDateRange(
  rawQuery: string,
  fromDate: string,
  toDate: string,
): string {
  const validFrom = extractIsoDateOnly(fromDate, 'after');
  const validTo = extractIsoDateOnly(toDate, 'before');
  if (validFrom && validTo && validFrom > validTo) {
    return rawQuery.trim();
  }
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
  if (validFrom) {
    kept.push(`after:${validFrom}`);
  }
  if (validTo) {
    kept.push(`before:${validTo}`);
  }
  return kept.join(' ').trim();
}

export function clearQueryFilters(rawQuery: string): string {
  const tokens = tokenizeSearchInput(rawQuery);
  const kept: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === 'OR') {
      if (kept.length > 0 && kept[kept.length - 1] !== 'OR') {
        kept.push(token);
      }
      continue;
    }
    if (token === 'NOT') {
      if (i + 1 < tokens.length) {
        i += 1;
      }
      continue;
    }
    if (token.startsWith('-') && token.length > 1) {
      continue;
    }
    const op = isUnquotedOperatorToken(token);
    if (op) {
      const opScope = scopeFromOperatorName(op.name);
      if (opScope && op.value) {
        kept.push(quoteSearchTokenIfNeeded(op.value));
      }
      continue;
    }
    kept.push(token);
  }
  while (kept.length > 0 && kept[kept.length - 1] === 'OR') {
    kept.pop();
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
    description: 'Rolling ISO 1-week interval',
    complete: true,
  },
  { operator: 'is:unread', description: 'Only unread stories', complete: true },
  { operator: 'is:saved', description: 'Only saved stories', complete: true },
  { operator: 'is:read', description: 'Only read stories', complete: true },
  {
    operator: 'has:',
    description: 'Filter by audio, video, comments, highlights, or notes',
  },
  { operator: 'minutes:', description: 'Filter by estimated reading time' },
  { operator: '-author:', description: 'Exclude an author' },
  { operator: '-domain:', description: 'Exclude a domain' },
  { operator: '-feed:', description: 'Exclude a feed' },
  { operator: '-category:', description: 'Exclude a category' },
  {
    operator: '-has:',
    description: 'Exclude audio, video, comments, highlights, or notes',
  },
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

    if (opName === 'has') {
      const hasOptions: ReadonlyArray<{
        val: SearchHasFilter;
        posDesc: string;
        negDesc: string;
      }> = [
        {
          val: 'audio',
          posDesc: 'Stories with audio enclosures',
          negDesc: 'Exclude stories with audio enclosures',
        },
        {
          val: 'video',
          posDesc: 'Stories with video enclosures',
          negDesc: 'Exclude stories with video enclosures',
        },
        {
          val: 'comments',
          posDesc: 'Stories with discussion links',
          negDesc: 'Exclude stories with discussion links',
        },
        {
          val: 'highlights',
          posDesc: 'Stories with saved highlights',
          negDesc: 'Exclude stories with saved highlights',
        },
        {
          val: 'notes',
          posDesc: 'Stories with personal notes',
          negDesc: 'Exclude stories with personal notes',
        },
      ];
      return hasOptions
        .filter((item) => !partialVal || item.val.startsWith(partialVal))
        .slice(0, maxResults)
        .map((item) => {
          const insertText = `${negatedPrefix}has:${item.val}`;
          return {
            label: insertText,
            insertText,
            description: negatedPrefix ? item.negDesc : item.posDesc,
            complete: true,
          };
        });
    }

    if (!negatedPrefix && opName === 'minutes') {
      const presets = [
        { val: '<=5', desc: 'Quick reads (5 min or less)' },
        { val: '<=10', desc: 'Short reads (10 min or less)' },
        { val: '5..15', desc: 'Medium reads (5 to 15 min)' },
        { val: '>=15', desc: 'Longer reads (15 min or more)' },
        { val: '>30', desc: 'Deep reads (over 30 min)' },
      ];
      return presets
        .filter(
          (p) => !partialVal || p.val.toLowerCase().startsWith(partialVal),
        )
        .slice(0, maxResults)
        .map((p) => ({
          label: `minutes:${p.val}`,
          insertText: `minutes:${p.val}`,
          description: p.desc,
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

/* =====================================================================
   OFFLINE SEARCH EVALUATOR & MATCHER
   ===================================================================== */

export type CachedSearchableArticle = {
  id: string;
  scope?: string | null;
  url: string;
  comments_url?: string | null;
  title: string;
  author?: string | null;
  summary?: string | null;
  content?: string | null;
  enclosure_kind?: string | null;
  categories?: string | null;
  user_tags?: string[];
  note?: string | null;
  published_at?: number | null;
  fetched_at?: number | null;
  read_at?: number | null;
  updatedAt?: number | null;
  updated_at?: number | null;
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
  hide_on_open?: boolean | number | null;
  hidden_by_open?: boolean | number | null;
  hide_reason?: string | null;
  thumbs_up?: boolean | number | null;
  thumbs_down?: boolean | number | null;
  rejected?: boolean | number | null;
  heuristic_score?: number | null;
  combined_score?: number | null;
  offline_base_rank_score?: number | null;
  offline_rank_score?: number | null;
  rank_score?: number | null;
  reading_time_minutes?: number | null;
};

export type SearchFeedMetadata = {
  id: string;
  title?: string | null;
  category?: string | null;
  url?: string | null;
  site_url?: string | null;
  enabled?: boolean | number | null;
};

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

function findSearchTagEnd(source: string, start: number): number {
  let quote = 0;
  for (let i = start; i < source.length; i += 1) {
    const code = source.charCodeAt(i);
    if (quote !== 0) {
      if (code === quote) quote = 0;
    } else if (code === 0x22 || code === 0x27) {
      quote = code;
    } else if (code === 0x3e) {
      return i;
    }
  }
  return -1;
}

function isSearchSelfClosingOpenTag(
  source: string,
  attrStart: number,
  openEnd: number,
): boolean {
  let pos = openEnd - 1;
  while (pos >= attrStart) {
    const code = source.charCodeAt(pos);
    if (
      code !== 0x20 &&
      code !== 0x09 &&
      code !== 0x0a &&
      code !== 0x0c &&
      code !== 0x0d
    ) {
      break;
    }
    pos -= 1;
  }
  return pos >= attrStart && source.charCodeAt(pos) === 0x2f;
}

function findSearchRawTextCloseEnd(
  source: string,
  start: number,
  tagName: 'script' | 'style',
): number {
  const lower = source.toLowerCase();
  const needle = `</${tagName}`;
  let searchPos = start;
  while (searchPos < source.length) {
    const closeIdx = lower.indexOf(needle, searchPos);
    if (closeIdx === -1) return -1;
    const afterIdx = closeIdx + needle.length;
    if (afterIdx >= source.length) return -1;
    const afterCode = source.charCodeAt(afterIdx);
    const isCont =
      (afterCode >= 0x41 && afterCode <= 0x5a) ||
      (afterCode >= 0x61 && afterCode <= 0x7a) ||
      (afterCode >= 0x30 && afterCode <= 0x39) ||
      afterCode === 0x2d ||
      afterCode === 0x5f ||
      afterCode === 0x3a;
    if (!isCont) {
      const gtIdx = source.indexOf('>', afterIdx);
      return gtIdx === -1 ? -1 : gtIdx + 1;
    }
    searchPos = afterIdx;
  }
  return -1;
}

function unwrapSearchCdataLinear(value: string): string {
  let cdataStart = value.indexOf('<![CDATA[');
  if (cdataStart === -1) return value;

  const parts: string[] = [];
  let cursor = 0;
  while (cdataStart !== -1) {
    if (cdataStart > cursor) parts.push(value.slice(cursor, cdataStart));
    const contentStart = cdataStart + 9;
    const cdataEnd = value.indexOf(']]>', contentStart);
    if (cdataEnd === -1) {
      parts.push(value.slice(contentStart));
      cursor = value.length;
      break;
    }
    parts.push(value.slice(contentStart, cdataEnd));
    cursor = cdataEnd + 3;
    cdataStart = value.indexOf('<![CDATA[', cursor);
  }
  if (cursor < value.length) parts.push(value.slice(cursor));
  return parts.join('');
}

function stripRawSearchHtmlMarkup(rawValue: string): string {
  const source = unwrapSearchCdataLinear(rawValue);
  let firstLt = source.indexOf('<');
  if (firstLt === -1) return source;

  const chunks: string[] = [];
  let textStart = 0;
  let scanPos = firstLt;

  while (scanPos < source.length) {
    const lt = firstLt !== -1 ? firstLt : source.indexOf('<', scanPos);
    firstLt = -1;
    if (lt === -1 || lt + 1 >= source.length) break;

    if (source.startsWith('<!--', lt)) {
      if (lt > textStart) chunks.push(source.slice(textStart, lt));
      chunks.push(' ');
      if (source.charCodeAt(lt + 4) === 0x3e) {
        textStart = lt + 5;
        scanPos = textStart;
        continue;
      }
      if (
        source.charCodeAt(lt + 4) === 0x2d &&
        source.charCodeAt(lt + 5) === 0x3e
      ) {
        textStart = lt + 6;
        scanPos = textStart;
        continue;
      }
      const commentEnd = source.indexOf('-->', lt + 4);
      if (commentEnd === -1) {
        textStart = source.length;
        break;
      }
      textStart = commentEnd + 3;
      scanPos = textStart;
      continue;
    }

    if (source.charCodeAt(lt + 1) === 0x3f) {
      if (lt > textStart) chunks.push(source.slice(textStart, lt));
      chunks.push(' ');
      const piEnd = source.indexOf('?>', lt + 2);
      if (piEnd === -1) {
        textStart = source.length;
        break;
      }
      textStart = piEnd + 2;
      scanPos = textStart;
      continue;
    }

    const head = source.slice(lt + 1, lt + 8).toLowerCase();
    if (
      head.startsWith('script') &&
      (lt + 7 >= source.length || !/[a-z0-9_:-]/i.test(source.charAt(lt + 7)))
    ) {
      if (lt > textStart) chunks.push(source.slice(textStart, lt));
      chunks.push(' ');
      const openEnd = findSearchTagEnd(source, lt + 7);
      if (openEnd === -1) {
        textStart = source.length;
        break;
      }
      if (isSearchSelfClosingOpenTag(source, lt + 7, openEnd)) {
        textStart = openEnd + 1;
        scanPos = textStart;
        continue;
      }
      const closeEnd = findSearchRawTextCloseEnd(source, openEnd + 1, 'script');
      if (closeEnd === -1) {
        textStart = source.length;
        break;
      }
      textStart = closeEnd;
      scanPos = textStart;
      continue;
    }

    if (
      head.startsWith('style') &&
      (lt + 6 >= source.length || !/[a-z0-9_:-]/i.test(source.charAt(lt + 6)))
    ) {
      if (lt > textStart) chunks.push(source.slice(textStart, lt));
      chunks.push(' ');
      const openEnd = findSearchTagEnd(source, lt + 6);
      if (openEnd === -1) {
        textStart = source.length;
        break;
      }
      if (isSearchSelfClosingOpenTag(source, lt + 6, openEnd)) {
        textStart = openEnd + 1;
        scanPos = textStart;
        continue;
      }
      const closeEnd = findSearchRawTextCloseEnd(source, openEnd + 1, 'style');
      if (closeEnd === -1) {
        textStart = source.length;
        break;
      }
      textStart = closeEnd;
      scanPos = textStart;
      continue;
    }

    const c1 = source.charCodeAt(lt + 1);
    const isStartOrDecl =
      (c1 >= 0x41 && c1 <= 0x5a) || (c1 >= 0x61 && c1 <= 0x7a) || c1 === 0x21;
    const c2 = source.charCodeAt(lt + 2);
    const isCloseTag =
      c1 === 0x2f && ((c2 >= 0x41 && c2 <= 0x5a) || (c2 >= 0x61 && c2 <= 0x7a));
    if (isStartOrDecl || isCloseTag) {
      if (lt > textStart) chunks.push(source.slice(textStart, lt));
      chunks.push(' ');
      const tagEnd = findSearchTagEnd(source, isCloseTag ? lt + 3 : lt + 2);
      if (tagEnd === -1) {
        textStart = source.length;
        break;
      }
      textStart = tagEnd + 1;
      scanPos = textStart;
      continue;
    }

    scanPos = lt + 1;
  }

  if (textStart < source.length) {
    chunks.push(source.slice(textStart));
  }
  return chunks.length === 1 ? chunks[0] : chunks.join('');
}

export function stripSearchHtml(value: string | null | undefined): string {
  if (!value) return '';
  return decodeHtmlEntities(stripRawSearchHtmlMarkup(value))
    .replace(/\s+/g, ' ')
    .trim();
}

export function foldSearchDiacritics(value: string): string {
  return value
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase();
}

function tokenizeNormalizedWords(raw: string): string[] {
  return extractPhraseWords(foldSearchDiacritics(raw));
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

function extractUrlHost(rawUrl: string): string {
  const trimmed = rawUrl.trim().toLowerCase();
  if (!trimmed) return '';
  try {
    return new URL(trimmed).hostname.toLowerCase();
  } catch {
    let rest = trimmed.includes('://')
      ? trimmed.slice(trimmed.indexOf('://') + 3)
      : trimmed;
    rest = rest.split(/[/?#]/)[0] ?? '';
    const atIdx = rest.lastIndexOf('@');
    if (atIdx !== -1) rest = rest.slice(atIdx + 1);
    return rest.replace(/:\d+$/, '');
  }
}

function matchesDomainHost(articleUrl: string, domainFilter: string): boolean {
  const host = extractUrlHost(articleUrl);
  if (!host) return false;
  const target = domainFilter.trim().toLowerCase();
  return host === target || host.endsWith(`.${target}`);
}

type FeedPredicateMatchMode = 'id' | 'exact' | 'substring';

function trimFeedUrlSlash(value: string): string {
  return value.length > 1 ? value.replace(/\/+$/, '') : value;
}

function resolveFeedPredicateMatchMode(
  needleRaw: string,
  catalog: readonly {
    id: string;
    title: string;
    url: string;
    siteUrl: string;
  }[],
): FeedPredicateMatchMode {
  const needle = needleRaw.trim().toLowerCase();
  if (!needle) return 'substring';
  if (catalog.some((entry) => entry.id === needle)) {
    return 'id';
  }
  const normalizedNeedleUrl = trimFeedUrlSlash(needle);
  if (
    catalog.some(
      (entry) =>
        entry.title === needle ||
        entry.url === needle ||
        (Boolean(entry.url) &&
          trimFeedUrlSlash(entry.url) === normalizedNeedleUrl) ||
        entry.siteUrl === needle ||
        (Boolean(entry.siteUrl) &&
          trimFeedUrlSlash(entry.siteUrl) === normalizedNeedleUrl),
    )
  ) {
    return 'exact';
  }
  return 'substring';
}

function matchesFeedPredicate(
  article: CachedSearchableArticle,
  needleRaw: string,
  fallbackFeed?: SearchFeedMetadata,
  matchMode?: FeedPredicateMatchMode,
): boolean {
  const needle = needleRaw.trim().toLowerCase();
  if (!needle) return false;
  const feedId = (article.feed_id ?? '').trim().toLowerCase();
  if (matchMode === 'id') {
    return feedId === needle;
  }
  const normalizedNeedleUrl = trimFeedUrlSlash(needle);
  const feedTitle = (article.feed_title ?? fallbackFeed?.title ?? '')
    .trim()
    .toLowerCase();
  const feedUrl = (article.feed_url ?? fallbackFeed?.url ?? '')
    .trim()
    .toLowerCase();
  const feedSiteUrl = (article.feed_site_url ?? fallbackFeed?.site_url ?? '')
    .trim()
    .toLowerCase();
  const matchesExactMeta =
    feedTitle === needle ||
    feedUrl === needle ||
    (Boolean(feedUrl) && trimFeedUrlSlash(feedUrl) === normalizedNeedleUrl) ||
    feedSiteUrl === needle ||
    (Boolean(feedSiteUrl) &&
      trimFeedUrlSlash(feedSiteUrl) === normalizedNeedleUrl);
  if (matchMode === 'exact') {
    return matchesExactMeta;
  }
  if (matchMode === 'substring') {
    return feedTitle.includes(needle);
  }
  return feedId === needle || matchesExactMeta || feedTitle.includes(needle);
}

function matchesCategoryPredicate(
  article: CachedSearchableArticle,
  needleRaw: string,
  resolvedFeedCategory: string,
): boolean {
  const needle = normalizeCategoryKey(needleRaw);
  if (!needle) return false;
  const feedCatLower = normalizeCategoryKey(resolvedFeedCategory);
  const itemCatsLower = (article.categories ?? '').toLowerCase();
  return feedCatLower === needle || itemCatsLower.includes(needle);
}

type TokenizedArticleFields = {
  readonly title: readonly string[];
  readonly author: readonly string[];
  readonly summary: readonly string[];
  readonly content: readonly string[];
  readonly feedTitle: readonly string[];
  readonly category: readonly string[];
};

type TokenizedArticleFieldKey = keyof TokenizedArticleFields;

type FieldWeightEntry = {
  readonly key: TokenizedArticleFieldKey;
  readonly weight: number;
};

const FIELD_WEIGHTS: readonly FieldWeightEntry[] = [
  { key: 'title', weight: 8 },
  { key: 'author', weight: 5 },
  { key: 'summary', weight: 3 },
  { key: 'feedTitle', weight: 2 },
  { key: 'category', weight: 1.5 },
  { key: 'content', weight: 1 },
];

const TITLE_FIELD_WEIGHTS: readonly FieldWeightEntry[] = FIELD_WEIGHTS.filter(
  (w) => w.key === 'title',
);
const AUTHOR_FIELD_WEIGHTS: readonly FieldWeightEntry[] = FIELD_WEIGHTS.filter(
  (w) => w.key === 'author',
);
const CONTENT_FIELD_WEIGHTS: readonly FieldWeightEntry[] = FIELD_WEIGHTS.filter(
  (w) => w.key === 'summary' || w.key === 'content',
);

const OFFLINE_SEARCH_TOKEN_CACHE_LIMIT = 512;
const OFFLINE_PRIVATE_DATA_CLEARED_EVENT_NAME =
  'feed-me-maybe:private-data-cleared';
const EMPTY_SEARCH_TOKENS: readonly string[] = Object.freeze([]);

type FieldTokenCacheSlot = {
  length: number;
  hash: number;
  tokens: readonly string[];
};

type ArticleTokenCacheRecord = {
  title?: FieldTokenCacheSlot;
  author?: FieldTokenCacheSlot;
  summary?: FieldTokenCacheSlot;
  content?: FieldTokenCacheSlot;
  feedTitle?: FieldTokenCacheSlot;
  category?: FieldTokenCacheSlot;
};

type ClearEventRegistrar = (type: string, listener: () => void) => void;

type OfflineClearEventHost = {
  addEventListener?: ClearEventRegistrar;
};

let articleTokenCacheByObject = new WeakMap<object, ArticleTokenCacheRecord>();
const articleTokenCacheByKey = new Map<string, ArticleTokenCacheRecord>();
const registeredClearRegistrars = new WeakSet<ClearEventRegistrar>();

export function clearOfflineSearchTokenCache(): void {
  articleTokenCacheByKey.clear();
  articleTokenCacheByObject = new WeakMap<object, ArticleTokenCacheRecord>();
}

function ensureOfflineSearchTokenClearListener(): void {
  const host = globalThis as unknown as OfflineClearEventHost;
  const addListener = host.addEventListener;
  if (
    typeof addListener === 'function' &&
    !registeredClearRegistrars.has(addListener)
  ) {
    registeredClearRegistrars.add(addListener);
    host.addEventListener?.(
      OFFLINE_PRIVATE_DATA_CLEARED_EVENT_NAME,
      clearOfflineSearchTokenCache,
    );
  }
}

ensureOfflineSearchTokenClearListener();

function hashSearchText53(value: string): number {
  const len = value.length;
  let h1 = 0xdeadbeef ^ len;
  let h2 = 0x41c6ce57 ^ len;
  let i = 0;
  const limit = len - 3;
  for (; i < limit; i += 4) {
    const w1 = (value.charCodeAt(i) << 16) | value.charCodeAt(i + 1);
    const w2 = (value.charCodeAt(i + 2) << 16) | value.charCodeAt(i + 3);
    h1 = Math.imul(h1 ^ w1, 2654435761);
    h2 = Math.imul(h2 ^ w2, 1597334677);
  }
  for (; i < len; i += 1) {
    const ch = value.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 =
    Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^
    Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 =
    Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^
    Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return 4294967296 * (2097151 & h2) + (h1 >>> 0);
}

function getArticleTokenCacheKey(
  article: CachedSearchableArticle,
): string | null {
  if (typeof article.id !== 'string' || article.id.trim().length === 0) {
    return null;
  }
  const scope = typeof article.scope === 'string' ? article.scope : '';
  return `${scope.length}:${scope}\0${article.id}`;
}

function getLruTokenCacheRecord(
  key: string,
): ArticleTokenCacheRecord | undefined {
  const existing = articleTokenCacheByKey.get(key);
  if (existing === undefined) return undefined;
  articleTokenCacheByKey.delete(key);
  articleTokenCacheByKey.set(key, existing);
  return existing;
}

function setLruTokenCacheRecord(
  key: string,
  record: ArticleTokenCacheRecord,
): void {
  ensureOfflineSearchTokenClearListener();
  if (articleTokenCacheByKey.has(key)) {
    articleTokenCacheByKey.delete(key);
  } else if (articleTokenCacheByKey.size >= OFFLINE_SEARCH_TOKEN_CACHE_LIMIT) {
    const oldestKey = articleTokenCacheByKey.keys().next().value;
    if (oldestKey !== undefined) {
      articleTokenCacheByKey.delete(oldestKey);
    }
  }
  articleTokenCacheByKey.set(key, record);
}

function getOrCreateArticleTokenCacheRecord(
  article: CachedSearchableArticle,
): ArticleTokenCacheRecord {
  const cacheKey = getArticleTokenCacheKey(article);
  let record = articleTokenCacheByObject.get(article);

  if (cacheKey !== null) {
    const keyedRecord = getLruTokenCacheRecord(cacheKey);
    if (keyedRecord !== undefined) {
      if (record !== keyedRecord) {
        record = keyedRecord;
        articleTokenCacheByObject.set(article, record);
      }
      return record;
    }
    if (record === undefined) {
      record = {};
      articleTokenCacheByObject.set(article, record);
    }
    setLruTokenCacheRecord(cacheKey, record);
    return record;
  }

  if (record === undefined) {
    record = {};
    articleTokenCacheByObject.set(article, record);
  }
  return record;
}

function resolveCachedFieldTokens(
  record: ArticleTokenCacheRecord,
  field: TokenizedArticleFieldKey,
  rawValue: string | null | undefined,
): readonly string[] {
  if (typeof rawValue !== 'string' || rawValue.length === 0) {
    return EMPTY_SEARCH_TOKENS;
  }
  const length = rawValue.length;
  const hash = hashSearchText53(rawValue);
  const slot = record[field];
  if (slot !== undefined && slot.length === length && slot.hash === hash) {
    return slot.tokens;
  }
  const stripped = stripSearchHtml(rawValue);
  const tokens =
    stripped.length === 0
      ? EMPTY_SEARCH_TOKENS
      : tokenizeNormalizedWords(stripped);
  record[field] = { length, hash, tokens };
  return tokens;
}

function createLazyTokenizedArticleFields(
  article: CachedSearchableArticle,
  fallbackFeed: SearchFeedMetadata | undefined,
  getResolvedFeedCategory: () => string,
): TokenizedArticleFields {
  let record: ArticleTokenCacheRecord | undefined;
  let titleTokens: readonly string[] | undefined;
  let authorTokens: readonly string[] | undefined;
  let summaryTokens: readonly string[] | undefined;
  let contentTokens: readonly string[] | undefined;
  let feedTitleTokens: readonly string[] | undefined;
  let categoryTokens: readonly string[] | undefined;

  const ensureRecord = (): ArticleTokenCacheRecord => {
    if (record === undefined) {
      record = getOrCreateArticleTokenCacheRecord(article);
    }
    return record;
  };

  return {
    get title(): readonly string[] {
      if (titleTokens === undefined) {
        titleTokens = resolveCachedFieldTokens(
          ensureRecord(),
          'title',
          article.title,
        );
      }
      return titleTokens;
    },
    get author(): readonly string[] {
      if (authorTokens === undefined) {
        authorTokens = resolveCachedFieldTokens(
          ensureRecord(),
          'author',
          article.author,
        );
      }
      return authorTokens;
    },
    get summary(): readonly string[] {
      if (summaryTokens === undefined) {
        summaryTokens = resolveCachedFieldTokens(
          ensureRecord(),
          'summary',
          article.summary,
        );
      }
      return summaryTokens;
    },
    get content(): readonly string[] {
      if (contentTokens === undefined) {
        contentTokens = resolveCachedFieldTokens(
          ensureRecord(),
          'content',
          article.content,
        );
      }
      return contentTokens;
    },
    get feedTitle(): readonly string[] {
      if (feedTitleTokens === undefined) {
        const resolvedFeedTitle = (
          article.feed_title ??
          fallbackFeed?.title ??
          ''
        ).trim();
        feedTitleTokens = resolveCachedFieldTokens(
          ensureRecord(),
          'feedTitle',
          resolvedFeedTitle,
        );
      }
      return feedTitleTokens;
    },
    get category(): readonly string[] {
      if (categoryTokens === undefined) {
        const resolvedFeedCategory = getResolvedFeedCategory();
        const itemCategories = article.categories ?? '';
        const rawCategory =
          resolvedFeedCategory.length > 0 || itemCategories.length > 0
            ? `${resolvedFeedCategory} ${itemCategories}`
            : '';
        categoryTokens = resolveCachedFieldTokens(
          ensureRecord(),
          'category',
          rawCategory,
        );
      }
      return categoryTokens;
    },
  };
}

type CompiledFtsClause = {
  readonly target: FtsFieldTarget;
  readonly foldedPhrase: readonly string[];
  readonly negated: boolean;
  readonly candidateWeights: readonly FieldWeightEntry[];
};

type CompiledOfflineFtsPlan = {
  readonly negatedClauses: readonly CompiledFtsClause[];
  readonly orGroups: ReadonlyArray<readonly CompiledFtsClause[]>;
  readonly hasPositiveClauses: boolean;
  readonly uniquePositiveClauses: readonly CompiledFtsClause[];
};

const compiledFtsPlanCache = new WeakMap<
  readonly FtsTokenEntry[],
  CompiledOfflineFtsPlan
>();

function candidateWeightsForTarget(
  target: FtsFieldTarget,
): readonly FieldWeightEntry[] {
  if (target === 'title') return TITLE_FIELD_WEIGHTS;
  if (target === 'author') return AUTHOR_FIELD_WEIGHTS;
  if (target === 'content') return CONTENT_FIELD_WEIGHTS;
  return FIELD_WEIGHTS;
}

function compileFtsClause(item: FtsClauseItem): CompiledFtsClause {
  const foldedPhrase = item.words
    .map((word) => foldSearchDiacritics(word))
    .filter(Boolean);
  return {
    target: item.target,
    foldedPhrase,
    negated: item.negated,
    candidateWeights: candidateWeightsForTarget(item.target),
  };
}

function getCompiledOfflineFtsPlan(
  entries: readonly FtsTokenEntry[],
): CompiledOfflineFtsPlan {
  const cached = compiledFtsPlanCache.get(entries);
  if (cached !== undefined) return cached;

  const negatedClauses: CompiledFtsClause[] = [];
  const orGroups: CompiledFtsClause[][] = [];
  const positiveClauses: CompiledFtsClause[] = [];
  let pendingOr = false;

  for (const entry of entries) {
    if (entry.kind === 'or') {
      if (orGroups.length > 0) pendingOr = true;
      continue;
    }
    const compiled = compileFtsClause(entry);
    if (entry.negated) {
      negatedClauses.push(compiled);
      pendingOr = false;
      continue;
    }
    positiveClauses.push(compiled);
    if (pendingOr && orGroups.length > 0) {
      orGroups[orGroups.length - 1].push(compiled);
    } else {
      orGroups.push([compiled]);
    }
    pendingOr = false;
  }

  const seen = new Set<string>();
  const uniquePositiveClauses: CompiledFtsClause[] = [];
  for (const clause of positiveClauses) {
    if (clause.foldedPhrase.length === 0) continue;
    const signature = `${clause.target}:${clause.foldedPhrase.join(' ')}`;
    if (seen.has(signature)) continue;
    seen.add(signature);
    uniquePositiveClauses.push(clause);
  }

  const plan: CompiledOfflineFtsPlan = {
    negatedClauses,
    orGroups,
    hasPositiveClauses: positiveClauses.length > 0,
    uniquePositiveClauses,
  };
  compiledFtsPlanCache.set(entries, plan);
  return plan;
}

function clauseMatchesFields(
  clause: CompiledFtsClause,
  fields: TokenizedArticleFields,
): boolean {
  const phrase = clause.foldedPhrase;
  if (phrase.length === 0) return true;
  if (clause.target === 'title') {
    return countPhraseOccurrences(fields.title, phrase) > 0;
  }
  if (clause.target === 'author') {
    return countPhraseOccurrences(fields.author, phrase) > 0;
  }
  if (clause.target === 'content') {
    return (
      countPhraseOccurrences(fields.summary, phrase) > 0 ||
      countPhraseOccurrences(fields.content, phrase) > 0
    );
  }
  for (const { key } of FIELD_WEIGHTS) {
    if (countPhraseOccurrences(fields[key], phrase) > 0) {
      return true;
    }
  }
  return false;
}

function evaluateOfflineFtsClauses(
  plan: CompiledOfflineFtsPlan,
  fields: TokenizedArticleFields,
): boolean {
  for (const negated of plan.negatedClauses) {
    if (clauseMatchesFields(negated, fields)) {
      return false;
    }
  }

  for (const group of plan.orGroups) {
    if (!group.some((clause) => clauseMatchesFields(clause, fields))) {
      return false;
    }
  }

  return true;
}

function computeOfflinePersonalizedRankScore(
  article: CachedSearchableArticle,
  nowMs: number,
): number {
  if (
    typeof article.offline_rank_score === 'number' &&
    Number.isFinite(article.offline_rank_score)
  ) {
    return article.offline_rank_score;
  }
  if (
    typeof article.rank_score === 'number' &&
    Number.isFinite(article.rank_score)
  ) {
    return article.rank_score;
  }
  const baseScore =
    typeof article.combined_score === 'number' &&
    Number.isFinite(article.combined_score) &&
    article.combined_score !== 0
      ? article.combined_score
      : typeof article.heuristic_score === 'number' &&
          Number.isFinite(article.heuristic_score)
        ? article.heuristic_score
        : 0;
  const pubTs = effectivePublicationTimestamp(article);
  if (pubTs === null) {
    return baseScore;
  }
  const ageMs = nowMs - pubTs;
  const recentBoost =
    ageMs <= 86_400_000
      ? 8
      : ageMs <= 3 * 86_400_000
        ? 4
        : ageMs <= 7 * 86_400_000
          ? 2
          : 0;
  const ageDays = Math.max(0, ageMs / 86_400_000);
  const decay = Math.min(10, ageDays / 45);
  return baseScore + recentBoost - decay;
}

function scorePositiveFtsRelevance(
  fields: TokenizedArticleFields,
  uniquePositiveClauses: readonly CompiledFtsClause[],
  personalizedRank: number,
): number {
  let lexicalScore = 0;

  for (const clause of uniquePositiveClauses) {
    const phrase = clause.foldedPhrase;
    let matchedAny = false;
    for (const { key, weight } of clause.candidateWeights) {
      const count = countPhraseOccurrences(fields[key], phrase);
      if (count > 0) {
        matchedAny = true;
        lexicalScore += (count / (count + 1.2)) * weight;
      }
    }
    if (matchedAny) {
      lexicalScore += 10;
    }
  }

  const clampedRank = Math.max(-25, Math.min(120, personalizedRank));
  return lexicalScore + 0.05 * clampedRank;
}

function effectivePublicationTimestamp(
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

function effectiveReadTimestamp(
  article: CachedSearchableArticle,
): number | null {
  for (const candidate of [
    article.read_at,
    article.updated_at,
    article.fetched_at,
    article.updatedAt,
    article.published_at,
  ]) {
    if (typeof candidate === 'number' && Number.isFinite(candidate)) {
      return candidate;
    }
  }
  return null;
}

function evaluateSingleArticleMatch(
  article: CachedSearchableArticle,
  parsed: ParsedSearchQuery,
  options: {
    fallbackFeed?: SearchFeedMetadata;
    sort: SearchSort;
    nowMs: number;
    constrainToVisibleStream: boolean;
    ftsPlan?: CompiledOfflineFtsPlan;
    feedMatchModes?: ReadonlyMap<string, FeedPredicateMatchMode>;
  },
): { matched: boolean; score: number; sortTimestamp: number } {
  const { filters } = parsed;
  const { fallbackFeed, sort, nowMs, constrainToVisibleStream } = options;

  const isRead = Boolean(article.read);
  const isSaved = Boolean(article.saved);
  const isHidden = Boolean(article.hidden);
  const isRejected = Boolean(article.rejected || article.thumbs_down);
  const isPureHideOnOpenRead =
    isRead &&
    article.cleared_at == null &&
    (Boolean(article.hide_on_open || article.hidden_by_open) ||
      article.hide_reason === 'hide_on_open') &&
    article.hide_reason !== 'manual_hide' &&
    article.hide_reason !== 'preference_model' &&
    article.hide_reason !== 'filter_rule' &&
    article.hide_reason !== 'rejected' &&
    !isRejected;

  if (article.cleared_at != null && !isSaved) {
    return { matched: false, score: 0, sortTimestamp: 0 };
  }

  const rawEnabled = article.feed_enabled ?? fallbackFeed?.enabled;
  const isFeedEnabled = rawEnabled !== false && rawEnabled !== 0;

  if (constrainToVisibleStream) {
    if (
      !filters.feed &&
      !filters.saved &&
      !filters.hidden &&
      !filters.rejected &&
      !isFeedEnabled
    ) {
      return { matched: false, score: 0, sortTimestamp: 0 };
    }

    if (filters.excludeHidden) {
      if (isHidden || (!filters.rejected && !filters.saved && isRejected)) {
        return { matched: false, score: 0, sortTimestamp: 0 };
      }
    } else if (!filters.hidden && !filters.rejected && !filters.saved) {
      if ((isHidden && !isPureHideOnOpenRead) || isRejected) {
        return { matched: false, score: 0, sortTimestamp: 0 };
      }
    }
  } else if (filters.excludeHidden && isHidden) {
    return { matched: false, score: 0, sortTimestamp: 0 };
  }

  if (filters.unread && isRead) {
    return { matched: false, score: 0, sortTimestamp: 0 };
  }
  if (filters.read && !isRead) {
    return { matched: false, score: 0, sortTimestamp: 0 };
  }
  if (filters.saved && !isSaved) {
    return { matched: false, score: 0, sortTimestamp: 0 };
  }
  if (filters.hidden && !isHidden) {
    return { matched: false, score: 0, sortTimestamp: 0 };
  }
  if (filters.rejected && !isRejected) {
    return { matched: false, score: 0, sortTimestamp: 0 };
  }

  if (
    filters.feed &&
    !matchesFeedPredicate(
      article,
      filters.feed,
      fallbackFeed,
      options.feedMatchModes?.get(filters.feed.trim().toLowerCase()),
    )
  ) {
    return { matched: false, score: 0, sortTimestamp: 0 };
  }
  if (
    filters.excludeFeeds?.some((f) =>
      matchesFeedPredicate(
        article,
        f,
        fallbackFeed,
        options.feedMatchModes?.get(f.trim().toLowerCase()),
      ),
    )
  ) {
    return { matched: false, score: 0, sortTimestamp: 0 };
  }

  let cachedResolvedFeedCategory: string | undefined;
  const getResolvedFeedCategory = (): string => {
    if (cachedResolvedFeedCategory === undefined) {
      cachedResolvedFeedCategory = normalizeCategory(
        article.feed_category ?? fallbackFeed?.category ?? '',
      );
    }
    return cachedResolvedFeedCategory;
  };

  if (
    filters.category &&
    !matchesCategoryPredicate(
      article,
      filters.category,
      getResolvedFeedCategory(),
    )
  ) {
    return { matched: false, score: 0, sortTimestamp: 0 };
  }
  if (
    filters.excludeCategories?.some((c) =>
      matchesCategoryPredicate(article, c, getResolvedFeedCategory()),
    )
  ) {
    return { matched: false, score: 0, sortTimestamp: 0 };
  }

  if (
    filters.tags?.some((t) => !hasNormalizedArticleTag(article.user_tags, t))
  ) {
    return { matched: false, score: 0, sortTimestamp: 0 };
  }
  if (
    filters.excludeTags?.some((t) =>
      hasNormalizedArticleTag(article.user_tags, t),
    )
  ) {
    return { matched: false, score: 0, sortTimestamp: 0 };
  }

  if (filters.has?.length || filters.excludeHas?.length) {
    const matchesCachedHas = (value: SearchHasFilter): boolean => {
      switch (value) {
        case 'audio':
          return article.enclosure_kind === 'audio';
        case 'video':
          return article.enclosure_kind === 'video';
        case 'comments':
          return (
            typeof article.comments_url === 'string' &&
            article.comments_url.trim().length > 0
          );
        case 'notes':
          return (
            typeof article.note === 'string' && article.note.trim().length > 0
          );
        case 'highlights':
          // Highlight records are not cached on OfflineArticle; avoid false positives.
          return false;
      }
    };

    if (filters.has?.some((h) => !matchesCachedHas(h))) {
      return { matched: false, score: 0, sortTimestamp: 0 };
    }
    if (filters.excludeHas?.some((h) => matchesCachedHas(h))) {
      return { matched: false, score: 0, sortTimestamp: 0 };
    }
  }

  if (filters.minutes && filters.minutes.length > 0) {
    const readingMinutes = article.reading_time_minutes;
    if (
      typeof readingMinutes !== 'number' ||
      !Number.isInteger(readingMinutes) ||
      readingMinutes <= 0
    ) {
      return { matched: false, score: 0, sortTimestamp: 0 };
    }
    for (const constraint of filters.minutes) {
      if (constraint.op === '<' && !(readingMinutes < constraint.value)) {
        return { matched: false, score: 0, sortTimestamp: 0 };
      }
      if (constraint.op === '<=' && !(readingMinutes <= constraint.value)) {
        return { matched: false, score: 0, sortTimestamp: 0 };
      }
      if (constraint.op === '>' && !(readingMinutes > constraint.value)) {
        return { matched: false, score: 0, sortTimestamp: 0 };
      }
      if (constraint.op === '>=' && !(readingMinutes >= constraint.value)) {
        return { matched: false, score: 0, sortTimestamp: 0 };
      }
      if (constraint.op === '=' && readingMinutes !== constraint.value) {
        return { matched: false, score: 0, sortTimestamp: 0 };
      }
      if (
        constraint.op === '..' &&
        (readingMinutes < constraint.min || readingMinutes > constraint.max)
      ) {
        return { matched: false, score: 0, sortTimestamp: 0 };
      }
    }
  }

  const pubTimestamp = effectivePublicationTimestamp(article);
  if (filters.before !== undefined) {
    if (pubTimestamp === null || !(pubTimestamp < filters.before)) {
      return { matched: false, score: 0, sortTimestamp: 0 };
    }
  }
  if (filters.after !== undefined) {
    if (pubTimestamp === null || !(pubTimestamp >= filters.after)) {
      return { matched: false, score: 0, sortTimestamp: 0 };
    }
  }

  if (filters.url?.length || filters.excludeUrl?.length) {
    const lowerUrl = (article.url || '').toLowerCase();
    if (
      filters.url?.some((sub) => !lowerUrl.includes(sub.trim().toLowerCase()))
    ) {
      return { matched: false, score: 0, sortTimestamp: 0 };
    }
    if (
      filters.excludeUrl?.some((sub) =>
        lowerUrl.includes(sub.trim().toLowerCase()),
      )
    ) {
      return { matched: false, score: 0, sortTimestamp: 0 };
    }
  }

  if (
    filters.domain?.some((dom) => !matchesDomainHost(article.url || '', dom))
  ) {
    return { matched: false, score: 0, sortTimestamp: 0 };
  }
  if (
    filters.excludeDomain?.some((dom) =>
      matchesDomainHost(article.url || '', dom),
    )
  ) {
    return { matched: false, score: 0, sortTimestamp: 0 };
  }

  const entries = parsed.ftsEntries ?? [];
  const ftsPlan =
    options.ftsPlan ??
    (entries.length > 0 ? getCompiledOfflineFtsPlan(entries) : undefined);
  let score = 0;

  if (ftsPlan !== undefined) {
    const fields = createLazyTokenizedArticleFields(
      article,
      fallbackFeed,
      getResolvedFeedCategory,
    );
    if (!evaluateOfflineFtsClauses(ftsPlan, fields)) {
      return { matched: false, score: 0, sortTimestamp: 0 };
    }
    if (sort === 'relevance') {
      const personalized = computeOfflinePersonalizedRankScore(article, nowMs);
      score = ftsPlan.hasPositiveClauses
        ? scorePositiveFtsRelevance(
            fields,
            ftsPlan.uniquePositiveClauses,
            personalized,
          )
        : personalized;
    }
  } else if (sort === 'relevance') {
    score = computeOfflinePersonalizedRankScore(article, nowMs);
  }

  const isReadOrder = Boolean(filters.read && !filters.unread);
  const sortTimestamp = isReadOrder
    ? (effectiveReadTimestamp(article) ?? 0)
    : (pubTimestamp ?? 0);

  return { matched: true, score, sortTimestamp };
}

export type SearchCachedArticlesOptions = {
  query?: string;
  sort?: SearchSort;
  feeds?: readonly SearchFeedMetadata[];
  now?: number;
  constrainToVisibleStream?: boolean;
};

export type CachedSearchResult<T = CachedSearchableArticle> = {
  parsed: ParsedSearchQuery;
  sort: SearchSort;
  total: number;
  articles: T[];
};

export function searchCachedArticles<T extends CachedSearchableArticle>(
  articles: readonly T[],
  options: SearchCachedArticlesOptions = {},
): CachedSearchResult<T> {
  const nowMs = options.now ?? Date.now();
  const rawQuery = options.query ?? '';
  const constrainToVisibleStream = options.constrainToVisibleStream !== false;
  const parsed = parseSearchQuery(rawQuery, { now: nowMs });
  const sort = resolveSearchSort(parsed, options.sort);
  const entries = parsed.ftsEntries ?? [];
  const ftsPlan =
    entries.length > 0 ? getCompiledOfflineFtsPlan(entries) : undefined;

  const feedMap = new Map<string, SearchFeedMetadata>();
  for (const feed of options.feeds ?? []) {
    if (feed?.id) {
      feedMap.set(feed.id, feed);
    }
  }

  let feedMatchModes: Map<string, FeedPredicateMatchMode> | undefined;
  const feedNeedles: string[] = [];
  if (parsed.filters.feed) feedNeedles.push(parsed.filters.feed);
  if (parsed.filters.excludeFeeds?.length) {
    feedNeedles.push(...parsed.filters.excludeFeeds);
  }
  if (feedNeedles.length > 0) {
    const catalogByKey = new Map<
      string,
      { id: string; title: string; url: string; siteUrl: string }
    >();
    const addCatalogEntry = (entry: {
      id?: string | null;
      title?: string | null;
      url?: string | null;
      siteUrl?: string | null;
    }) => {
      const id = (entry.id ?? '').trim().toLowerCase();
      const title = (entry.title ?? '').trim().toLowerCase();
      const url = (entry.url ?? '').trim().toLowerCase();
      const siteUrl = (entry.siteUrl ?? '').trim().toLowerCase();
      if (!id && !title && !url && !siteUrl) return;
      const key = id || `meta:${title}|${url}|${siteUrl}`;
      const existing = catalogByKey.get(key);
      if (existing) {
        if (!existing.title && title) existing.title = title;
        if (!existing.url && url) existing.url = url;
        if (!existing.siteUrl && siteUrl) existing.siteUrl = siteUrl;
      } else {
        catalogByKey.set(key, { id, title, url, siteUrl });
      }
    };
    for (const feed of options.feeds ?? []) {
      addCatalogEntry({
        id: feed.id,
        title: feed.title,
        url: feed.url,
        siteUrl: feed.site_url,
      });
    }
    for (const article of articles) {
      const fallbackFeed = article.feed_id
        ? feedMap.get(article.feed_id)
        : undefined;
      addCatalogEntry({
        id: article.feed_id,
        title: article.feed_title ?? fallbackFeed?.title,
        url: article.feed_url ?? fallbackFeed?.url,
        siteUrl: article.feed_site_url ?? fallbackFeed?.site_url,
      });
    }
    const catalog = Array.from(catalogByKey.values());
    feedMatchModes = new Map<string, FeedPredicateMatchMode>();
    for (const needle of feedNeedles) {
      const key = needle.trim().toLowerCase();
      if (!key || feedMatchModes.has(key)) continue;
      feedMatchModes.set(key, resolveFeedPredicateMatchMode(needle, catalog));
    }
  }

  const matched: Array<{ article: T; score: number; timestamp: number }> = [];

  for (const article of articles) {
    const fallbackFeed = article.feed_id
      ? feedMap.get(article.feed_id)
      : undefined;
    const evaluation = evaluateSingleArticleMatch(article, parsed, {
      fallbackFeed,
      sort,
      nowMs,
      constrainToVisibleStream,
      ftsPlan,
      feedMatchModes,
    });
    if (!evaluation.matched) continue;
    matched.push({
      article,
      score: evaluation.score,
      timestamp: evaluation.sortTimestamp,
    });
  }

  matched.sort((left, right) => {
    if (sort === 'relevance' && right.score !== left.score) {
      return right.score - left.score;
    }
    if (sort === 'oldest') {
      if (left.timestamp !== right.timestamp) {
        return left.timestamp - right.timestamp;
      }
      return (left.article.id ?? '').localeCompare(right.article.id ?? '');
    }
    if (right.timestamp !== left.timestamp) {
      return right.timestamp - left.timestamp;
    }
    return (right.article.id ?? '').localeCompare(left.article.id ?? '');
  });

  return {
    parsed,
    sort,
    total: matched.length,
    articles: matched.map((entry) => entry.article),
  };
}
