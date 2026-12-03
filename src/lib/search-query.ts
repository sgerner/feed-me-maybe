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
export type SearchStateFilterValue = SearchStateFilter;
export type SearchFilterPillValue = SearchStateFilter;

export type SearchScope =
  'all' | 'title' | 'content' | 'author' | 'domain' | 'url';

export type SearchDatePresetValue =
  '' | '24h' | '7d' | '30d' | 'P1Y' | 'custom';

export type SavedSearchQueryTarget = {
  id: string;
  query: string;
  sort: SearchSort;
};

export type SearchFilters = {
  feed?: string;
  feeds?: string[];
  excludeFeeds?: string[];
  category?: string;
  categories?: string[];
  excludeCategories?: string[];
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
  rejected?: boolean;
  excludeHidden?: boolean;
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

export type CachedSearchableArticle = {
  id: string;
  url: string;
  title: string;
  author?: string | null;
  summary?: string | null;
  content?: string | null;
  categories?: string | null;
  feed_category?: string | null;
  published_at?: number | null;
  fetched_at?: number | null;
  read_at?: number | null;
  updatedAt?: number | null;
  feed_id?: string | null;
  feed_title?: string | null;
  feed_url?: string | null;
  feed_site_url?: string | null;
  feed_enabled?: boolean | number | null;
  cleared_at?: number | null;
  read?: boolean | number | null;
  saved?: boolean | number | null;
  hidden?: boolean | number | null;
  hide_on_open?: boolean | number | null;
  thumbs_up?: boolean | number | null;
  thumbs_down?: boolean | number | null;
  rejected?: boolean | number | null;
  heuristic_score?: number | null;
  ai_score?: number | null;
  combined_score?: number | null;
};

export type OfflineSearchableArticle = CachedSearchableArticle;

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
  historyOnly?: boolean;
  removeOnUnsave?: boolean;
  removeOnRestore?: boolean;
  keepHiddenCards?: boolean;
};

export const KNOWN_SEARCH_OPERATORS = new Set([
  'feed',
  'from',
  'category',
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

const SINGLE_STATE_TOKEN_PATTERN = /^is:(unread|saved|read|hidden|rejected)$/i;
const VALID_STATE_SET = new Set<string>(STATE_FILTER_VALUES);
const STRICT_ISO_DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const STRICT_ISO_DATETIME_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})$/i;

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

export function isQuotedSearchToken(token: string): boolean {
  return token.length >= 2 && token.startsWith('"') && token.endsWith('"');
}

export function unquoteSearchValue(value: string): string {
  const trimmed = value.trim();
  if (isQuotedSearchToken(trimmed)) {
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

export function tokenizeSearchQuery(value: string): string[] {
  return value.trim().match(/(?:[^\s"]+|"[^"]*")+/g) || [];
}

export function tokenizeSearchInput(raw: string): string[] {
  return tokenizeSearchQuery(raw);
}

export function extractPhraseWords(raw: string): string[] {
  return unquoteSearchValue(raw)
    .replace(/[^\p{L}\p{N}_-]+/gu, ' ')
    .trim()
    .split(/\s+/)
    .filter((word) => /[\p{L}\p{N}]/u.test(word));
}

export function normalizeFtsPhrase(raw: string): string {
  const words = extractPhraseWords(raw);
  return words.length ? `"${words.join(' ').replace(/"/g, '""')}"` : '';
}

export function formatFtsColumnExpr(
  target: FtsFieldTarget,
  phrase: string,
): string {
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
    if (unit === 'm') {
      return subtractCalendarDuration(nowMs, { months: amount });
    }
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

export function parseDate(
  value: string,
  operator: 'before' | 'after' | 'date' = 'after',
  now: number = Date.now(),
): number {
  const errorMessage = `${operator} must be an ISO date, YYYY-MM-DD, or relative window (e.g. 24h, 7d, P1W)`;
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

export function normalizeDomainFilter(raw: string): string {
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
 * Quote-aware standalone FTS negation extractor.
 * Never splits on `NOT ` inside double-quoted phrases (`NOT "do NOT merge"` -> `"do NOT merge"`),
 * and supports field-scoped negations (`NOT author : "Ada"` -> `author : "Ada"`).
 */
export function extractStandaloneNegation(ftsText: string): string | null {
  const trimmedFts = ftsText.trim();
  if (!trimmedFts.startsWith('NOT ')) return null;
  const parts: string[] = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < trimmedFts.length; i += 1) {
    const ch = trimmedFts[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
      current += ch;
      continue;
    }
    if (
      !inQuotes &&
      (i === 0 || /\s/.test(trimmedFts[i - 1])) &&
      trimmedFts.slice(i, i + 4) === 'NOT '
    ) {
      const segment = current.trim();
      if (segment) parts.push(segment);
      current = '';
      i += 3;
      continue;
    }
    current += ch;
  }

  const tail = current.trim();
  if (!tail || tail === 'NOT' || tail === 'OR') return null;
  parts.push(tail);
  return parts.length ? parts.join(' OR ') : null;
}

export const extractStandaloneNegationFromFts = extractStandaloneNegation;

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
        'date must be an ISO date, YYYY-MM-DD, or relative window (e.g. 24h, 7d, P1W)',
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

    const opMatch = isQuotedSearchToken(token)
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

    const operator = isQuotedSearchToken(candidate)
      ? null
      : candidate.match(/^([a-z][a-z_]*)\s*:(.*)$/i);

    if (!operator || !KNOWN_SEARCH_OPERATORS.has(operator[1].toLowerCase())) {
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
      case 'category':
        if (negated) {
          pushFilterValue(filters, 'excludeCategories', value);
        } else {
          filters.category = value;
        }
        break;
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
        for (const state of parseStateTokenValues(operator[2])) {
          if (state === 'unread') {
            if (negated) {
              filters.read = true;
              delete filters.unread;
            } else {
              filters.unread = true;
              delete filters.read;
            }
          } else if (state === 'read') {
            if (negated) {
              filters.unread = true;
              delete filters.read;
            } else {
              filters.read = true;
              delete filters.unread;
            }
          } else if (state === 'saved') {
            if (negated) {
              throw new SearchQueryError('Unsupported -is:saved filter');
            }
            filters.saved = true;
          } else if (state === 'hidden') {
            if (negated) {
              filters.excludeHidden = true;
              delete filters.hidden;
            } else {
              filters.hidden = true;
              delete filters.excludeHidden;
            }
          } else if (state === 'rejected') {
            if (negated) {
              throw new SearchQueryError('Unsupported -is:rejected filter');
            }
            filters.rejected = true;
          }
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
        else pushFilterValue(filters, 'domain', domain);
        break;
      }
    }
  }

  const compiled = compileFtsEntries(ftsEntries);
  const hasFilters = Object.values(filters).some((val) =>
    Array.isArray(val) ? val.length > 0 : val !== undefined,
  );
  if (query && !compiled.text && !hasFilters) {
    throw new SearchQueryError('Enter a search word or supported filter.');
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

export function hasSearchCriteria(parsed: ParsedSearchQuery): boolean {
  return (
    Boolean(parsed.text) ||
    Object.values(parsed.filters).some((val) =>
      Array.isArray(val) ? val.length > 0 : val !== undefined,
    )
  );
}

export function hasPositiveFts(
  parsed: Pick<ParsedSearchQuery, 'text'>,
): boolean {
  return Boolean(parsed.text && !extractStandaloneNegation(parsed.text));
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
        if (i + 1 < tokens.length) {
          const next = tokens[i + 1];
          if (next !== 'OR' && next !== 'NOT') {
            i += 1;
          }
        }
        continue;
      }
      if (token.startsWith('-') && token.length > 1) continue;
      const op = isQuotedSearchToken(token)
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
        } else if (!KNOWN_SEARCH_OPERATORS.has(name)) {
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
  queryOrParsed: string | Pick<ParsedSearchQuery, 'text'>,
): boolean {
  if (typeof queryOrParsed !== 'string') {
    return hasPositiveFts(queryOrParsed);
  }
  return extractPositiveHighlightTerms(queryOrParsed).length > 0;
}

/**
 * Unified sort resolver:
 * - Throws SearchQueryError if requestedSort is invalid.
 * - Coerces blank/empty queries to 'recent'.
 * - Preserves 'relevance' (and defaults omitted sort to 'relevance') for all valid
 *   positive-FTS, filter-only, and standalone-negation queries (#199).
 */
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
  if (!hasSearchCriteria(parsed)) {
    return 'recent';
  }
  return requestedSort ?? 'relevance';
}

export function resolveClientSearchSort(
  rawQuery: string,
  rawSort?: string | null,
): SearchSort {
  const trimmed = rawQuery.trim();
  if (!trimmed) {
    return 'recent';
  }
  try {
    const parsed = parseSearchQuery(trimmed);
    if (!hasSearchCriteria(parsed)) {
      return 'recent';
    }
    return rawSort === 'recent' ? 'recent' : 'relevance';
  } catch {
    return 'recent';
  }
}

export const resolveEffectiveSearchSort = resolveClientSearchSort;

export function canSortQueryByRelevance(rawQuery: string): boolean {
  return resolveClientSearchSort(rawQuery, 'relevance') === 'relevance';
}

export function operatorForStateFilter(value: string): string {
  return (
    SEARCH_STATE_FILTERS.find((filter) => filter.value === value)?.operator ||
    ''
  );
}

type StateTokenTransition =
  | { kind: 'set'; state: ExplicitSearchStateFilter }
  | { kind: 'clear'; state: ExplicitSearchStateFilter }
  | { kind: 'excludeHidden' };

function parseTokenStateEffects(token: string): {
  recognized: boolean;
  valid: boolean;
  transitions: StateTokenTransition[];
} {
  if (isQuotedSearchToken(token)) {
    return { recognized: false, valid: true, transitions: [] };
  }
  let negated = false;
  let candidate = token;
  if (candidate.startsWith('-') && candidate.length > 1) {
    negated = true;
    candidate = candidate.slice(1);
  }
  const match = candidate.match(/^([a-z][a-z_]*)\s*:(.*)$/i);
  if (!match || match[1].toLowerCase() !== 'is') {
    return { recognized: false, valid: true, transitions: [] };
  }
  try {
    const rawStates = parseStateTokenValues(match[2]);
    const transitions: StateTokenTransition[] = [];
    for (const state of rawStates) {
      if (!negated) {
        if (state === 'unread') {
          transitions.push({ kind: 'clear', state: 'read' });
        } else if (state === 'read') {
          transitions.push({ kind: 'clear', state: 'unread' });
        }
        transitions.push({ kind: 'set', state });
      } else if (state === 'unread') {
        transitions.push(
          { kind: 'clear', state: 'unread' },
          { kind: 'set', state: 'read' },
        );
      } else if (state === 'read') {
        transitions.push(
          { kind: 'clear', state: 'read' },
          { kind: 'set', state: 'unread' },
        );
      } else if (state === 'hidden') {
        transitions.push({ kind: 'excludeHidden' });
      } else {
        return { recognized: true, valid: false, transitions: [] };
      }
    }
    return { recognized: true, valid: true, transitions };
  } catch {
    return { recognized: true, valid: false, transitions: [] };
  }
}

function applyStateTransitions(
  stateSet: Set<ExplicitSearchStateFilter>,
  transitions: readonly StateTokenTransition[],
  options?: { setExcludeHidden?: (value: boolean) => void },
): void {
  for (const transition of transitions) {
    if (transition.kind === 'excludeHidden') {
      stateSet.delete('hidden');
      options?.setExcludeHidden?.(true);
    } else if (transition.kind === 'clear') {
      stateSet.delete(transition.state);
    } else {
      if (transition.state === 'hidden') {
        options?.setExcludeHidden?.(false);
      }
      stateSet.add(transition.state);
    }
  }
}

export function extractSearchStateFilters(
  rawQuery: string,
): ExplicitSearchStateFilter[] {
  const stateSet = new Set<ExplicitSearchStateFilter>();
  const tokens = tokenizeSearchInput(rawQuery);
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === 'NOT' && i + 1 < tokens.length) {
      const next = tokens[i + 1];
      if (next !== 'OR' && next !== 'NOT') {
        const negatedCandidate = next.startsWith('-') ? next : `-${next}`;
        const parsed = parseTokenStateEffects(negatedCandidate);
        if (parsed.recognized) {
          i += 1;
          if (parsed.valid) {
            applyStateTransitions(stateSet, parsed.transitions);
          }
          continue;
        }
      }
    }
    const parsed = parseTokenStateEffects(token);
    if (parsed.recognized && parsed.valid) {
      applyStateTransitions(stateSet, parsed.transitions);
    }
  }
  return STATE_FILTER_VALUES.filter((state) => stateSet.has(state));
}

export function hasExplicitStateFilter(rawQuery: string): boolean {
  const tokens = tokenizeSearchInput(rawQuery);
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === 'NOT' && i + 1 < tokens.length) {
      const next = tokens[i + 1];
      if (next !== 'OR' && next !== 'NOT') {
        const parsed = parseTokenStateEffects(
          next.startsWith('-') ? next : `-${next}`,
        );
        if (parsed.recognized && parsed.valid) return true;
      }
    }
    const parsed = parseTokenStateEffects(token);
    if (parsed.recognized && parsed.valid) return true;
  }
  return false;
}

export function isReadOnlySearchQuery(rawQuery: string): boolean {
  const trimmed = rawQuery.trim();
  if (!trimmed) return false;
  try {
    const parsed = parseSearchQuery(trimmed);
    return Boolean(parsed.filters.read && !parsed.filters.unread);
  } catch {
    return false;
  }
}

export function stripUnquotedStateOperators(rawQuery: string): string {
  return stripSearchStateFilters(rawQuery);
}

export function stripSearchStateFilters(rawQuery: string): string {
  const tokens = tokenizeSearchInput(rawQuery);
  const remaining: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === 'NOT' && i + 1 < tokens.length) {
      const next = tokens[i + 1];
      if (next !== 'OR' && next !== 'NOT') {
        const parsed = parseTokenStateEffects(
          next.startsWith('-') ? next : `-${next}`,
        );
        if (parsed.recognized && parsed.valid) {
          i += 1;
          continue;
        }
      }
    }
    const parsed = parseTokenStateEffects(token);
    if (parsed.recognized && parsed.valid) {
      continue;
    }
    remaining.push(token);
  }
  return remaining.join(' ').trim();
}

export function splitPrimaryStateFilter(rawQuery: string): {
  textQuery: string;
  primaryFilter: SearchStateFilter;
} {
  const tokens = tokenizeSearchInput(rawQuery);
  const remaining: string[] = [];
  let primaryFilter: SearchStateFilter | null = null;

  for (const token of tokens) {
    if (isQuotedSearchToken(token)) {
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

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === 'NOT' && i + 1 < tokens.length) {
      const next = tokens[i + 1];
      if (next !== 'OR' && next !== 'NOT') {
        const parsed = parseTokenStateEffects(
          next.startsWith('-') ? next : `-${next}`,
        );
        if (parsed.recognized) {
          if (!parsed.valid) {
            return {
              textQuery: trimmed,
              activeFilter: 'all',
              stateFilters: [],
              valid: false,
            };
          }
          i += 1;
          applyStateTransitions(stateSet, parsed.transitions);
          continue;
        }
      }
    }
    const parsed = parseTokenStateEffects(token);
    if (!parsed.recognized) {
      nonStateTokens.push(token);
      continue;
    }
    if (!parsed.valid) {
      return {
        textQuery: trimmed,
        activeFilter: 'all',
        stateFilters: [],
        valid: false,
      };
    }
    applyStateTransitions(stateSet, parsed.transitions);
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
  let excludeHidden = false;
  const setExcludeHidden = (value: boolean) => {
    excludeHidden = value;
  };

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === 'NOT' && i + 1 < tokens.length) {
      const next = tokens[i + 1];
      if (next !== 'OR' && next !== 'NOT') {
        const parsed = parseTokenStateEffects(
          next.startsWith('-') ? next : `-${next}`,
        );
        if (parsed.recognized) {
          if (parsed.valid) {
            i += 1;
            applyStateTransitions(stateSet, parsed.transitions, {
              setExcludeHidden,
            });
            continue;
          }
        }
      }
    }
    const parsed = parseTokenStateEffects(token);
    if (!parsed.recognized || !parsed.valid) {
      remaining.push(token);
      continue;
    }
    applyStateTransitions(stateSet, parsed.transitions, { setExcludeHidden });
  }

  const canonicalStateTokens = STATE_FILTER_VALUES.filter((state) =>
    stateSet.has(state),
  ).map((state) => `is:${state}`);
  if (excludeHidden) {
    canonicalStateTokens.push('-is:hidden');
  }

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
  const stripped = stripSearchStateFilters(trimmed);
  return [stripped, operator].filter(Boolean).join(' ').trim();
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
  params.set('sort', resolveClientSearchSort(search.query, search.sort));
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
  if (options.historyOnly) {
    return action === 'unread' || action === 'hide' || action === 'thumbs_down';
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
    hide_on_open?: boolean | null;
    thumbs_down?: boolean | null;
    rejected?: boolean | null;
    cleared_at?: number | null;
  },
  options: StreamRemovalOptions & {
    wasHiddenOrRejected?: boolean;
  } = {},
): boolean {
  const effectiveRemoveOnUnsave = Boolean(
    options.savedOnly || options.removeOnUnsave,
  );

  if (options.savedOnly) {
    return !updated.saved;
  }

  if (options.historyOnly) {
    return Boolean(
      updated.cleared_at != null ||
      updated.read !== true ||
      updated.thumbs_down ||
      updated.rejected ||
      (updated.hidden && !updated.hide_on_open),
    );
  }

  const isNowHiddenOrRejected = Boolean(
    updated.hidden || updated.thumbs_down || updated.rejected,
  );
  const becameRestored = Boolean(
    options.wasHiddenOrRejected && !isNowHiddenOrRejected,
  );

  return Boolean(
    (!options.keepHiddenCards && isNowHiddenOrRejected) ||
    (effectiveRemoveOnUnsave && !updated.saved) ||
    (options.removeOnRestore && becameRestored) ||
    (options.unreadOnly && updated.read),
  );
}

/* =====================================================================
   RUNTIME-NEUTRAL OFFLINE SEARCH EVALUATOR & RANKER
   ===================================================================== */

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

export function foldSearchDiacritics(value: string): string {
  return value
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase();
}

function tokenizeSearchWords(raw: string): string[] {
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
  { key: 'title', weight: 8.0 },
  { key: 'summary', weight: 3.0 },
  { key: 'author', weight: 2.0 },
  { key: 'content', weight: 1.5 },
  { key: 'feedTitle', weight: 0.35 },
  { key: 'category', weight: 0.25 },
];

function clauseOccurrencesInFields(
  fields: TokenizedArticleFields,
  target: FtsFieldTarget,
  words: readonly string[],
): number {
  if (target === 'title') {
    return countPhraseOccurrences(fields.title, words);
  }
  if (target === 'author') {
    return countPhraseOccurrences(fields.author, words);
  }
  if (target === 'content') {
    return (
      countPhraseOccurrences(fields.summary, words) +
      countPhraseOccurrences(fields.content, words)
    );
  }
  let total = 0;
  for (const { key } of FIELD_WEIGHTS) {
    total += countPhraseOccurrences(fields[key], words);
  }
  return total;
}

function evaluateTokenizedFtsEntries(
  entries: readonly FtsTokenEntry[],
  fields: TokenizedArticleFields,
): { matched: boolean; positiveGroups: FtsClauseItem[][] } {
  if (!entries.length) {
    return { matched: true, positiveGroups: [] };
  }

  const checkClause = (item: FtsClauseItem): boolean => {
    const normalizedWords = item.words.map((w) => foldSearchDiacritics(w));
    return clauseOccurrencesInFields(fields, item.target, normalizedWords) > 0;
  };

  for (const entry of entries) {
    if (entry.kind === 'term' && entry.negated && checkClause(entry)) {
      return { matched: false, positiveGroups: [] };
    }
  }

  const positiveGroups: FtsClauseItem[][] = [];
  let pendingOr = false;
  for (const entry of entries) {
    if (entry.kind === 'or') {
      if (positiveGroups.length > 0) pendingOr = true;
      continue;
    }
    if (entry.negated) {
      pendingOr = false;
      continue;
    }
    if (pendingOr && positiveGroups.length > 0) {
      positiveGroups[positiveGroups.length - 1].push(entry);
    } else {
      positiveGroups.push([entry]);
    }
    pendingOr = false;
  }

  for (const orGroup of positiveGroups) {
    if (!orGroup.some(checkClause)) {
      return { matched: false, positiveGroups: [] };
    }
  }

  return { matched: true, positiveGroups };
}

function effectiveQualityScore(article: CachedSearchableArticle): number {
  if (
    typeof article.combined_score === 'number' &&
    Number.isFinite(article.combined_score) &&
    article.combined_score !== 0
  ) {
    return article.combined_score;
  }
  if (
    typeof article.heuristic_score === 'number' &&
    Number.isFinite(article.heuristic_score)
  ) {
    return article.heuristic_score;
  }
  return 0;
}

function computeOfflineFilterRankingScore(
  article: CachedSearchableArticle,
  nowMs: number,
): number {
  const effective = effectiveQualityScore(article);
  const pubTs =
    typeof article.published_at === 'number' &&
    Number.isFinite(article.published_at)
      ? article.published_at
      : null;
  const baseTs =
    pubTs ??
    (typeof article.fetched_at === 'number' &&
    Number.isFinite(article.fetched_at)
      ? article.fetched_at
      : 0);
  const ageDays = Math.max(0, (nowMs - baseTs) / 86_400_000);
  const recentBoost =
    pubTs === null
      ? 0
      : pubTs >= nowMs - 86_400_000
        ? 8
        : pubTs >= nowMs - 259_200_000
          ? 4
          : pubTs >= nowMs - 604_800_000
            ? 2
            : 0;
  const agePenalty = Math.min(ageDays / 45.0, 10.0);
  return effective + recentBoost - agePenalty;
}

function computeOfflineHybridRelevance(
  article: CachedSearchableArticle,
  fields: TokenizedArticleFields,
  positiveGroups: readonly (readonly FtsClauseItem[])[],
): number {
  let rawLexical = 0;
  const seen = new Set<string>();

  for (const group of positiveGroups) {
    for (const clause of group) {
      const normalizedWords = clause.words.map((w) => foldSearchDiacritics(w));
      const signature = `${clause.target}:${normalizedWords.join(' ')}`;
      if (seen.has(signature)) continue;
      seen.add(signature);

      if (clause.target === 'all') {
        for (const { key, weight } of FIELD_WEIGHTS) {
          const count = countPhraseOccurrences(fields[key], normalizedWords);
          if (count > 0) {
            rawLexical += (count / (count + 1.2)) * weight;
          }
        }
      } else if (clause.target === 'title') {
        const count = countPhraseOccurrences(fields.title, normalizedWords);
        if (count > 0) rawLexical += (count / (count + 1.2)) * 8.0;
      } else if (clause.target === 'author') {
        const count = countPhraseOccurrences(fields.author, normalizedWords);
        if (count > 0) rawLexical += (count / (count + 1.2)) * 2.0;
      } else if (clause.target === 'content') {
        const sumCount = countPhraseOccurrences(
          fields.summary,
          normalizedWords,
        );
        const bodyCount = countPhraseOccurrences(
          fields.content,
          normalizedWords,
        );
        if (sumCount > 0) rawLexical += (sumCount / (sumCount + 1.2)) * 3.0;
        if (bodyCount > 0) rawLexical += (bodyCount / (bodyCount + 1.2)) * 1.5;
      }
    }
  }

  const normalizedLexical = rawLexical / (rawLexical + 1.5);
  const boundedEffective = Math.min(
    100,
    Math.max(0, effectiveQualityScore(article)),
  );
  return 60 * normalizedLexical + 0.4 * boundedEffective;
}

function publicationTimestamp(article: CachedSearchableArticle): number | null {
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

function readSortTimestamp(article: CachedSearchableArticle): number {
  if (typeof article.read_at === 'number' && Number.isFinite(article.read_at)) {
    return article.read_at;
  }
  if (
    typeof article.updatedAt === 'number' &&
    Number.isFinite(article.updatedAt)
  ) {
    return article.updatedAt;
  }
  return publicationTimestamp(article) ?? 0;
}

function evaluateSingleOfflineArticle(
  article: CachedSearchableArticle,
  parsed: ParsedSearchQuery,
  fallbackFeed?: SearchFeedMetadata,
  feedCategoryById?: Readonly<Record<string, string>>,
): {
  matched: boolean;
  fields: TokenizedArticleFields | null;
  positiveGroups: FtsClauseItem[][];
} {
  const { filters } = parsed;
  const isRead = Boolean(article.read);
  const isSaved = Boolean(article.saved);
  const isHidden = Boolean(article.hidden);
  const isRejected = Boolean(article.rejected || article.thumbs_down);
  const isPureHideOnOpenRead =
    isRead && Boolean(article.hide_on_open) && !isRejected;

  if (article.cleared_at != null && !isSaved) {
    return { matched: false, fields: null, positiveGroups: [] };
  }

  const rawEnabled = article.feed_enabled ?? fallbackFeed?.enabled;
  const isFeedEnabled = rawEnabled !== false && rawEnabled !== 0;

  if (
    !filters.feed &&
    !filters.saved &&
    !filters.hidden &&
    !filters.rejected &&
    !isFeedEnabled
  ) {
    return { matched: false, fields: null, positiveGroups: [] };
  }

  // Default & read scopes exclude manually hidden and rejected stories while
  // keeping read pure hide_on_open stories discoverable (#193).
  if (!filters.hidden && !filters.rejected && !filters.saved) {
    if (isRejected) {
      return { matched: false, fields: null, positiveGroups: [] };
    }
    if (isHidden && !isPureHideOnOpenRead) {
      return { matched: false, fields: null, positiveGroups: [] };
    }
  }
  if (filters.excludeHidden && isHidden) {
    return { matched: false, fields: null, positiveGroups: [] };
  }

  if (filters.unread && isRead) {
    return { matched: false, fields: null, positiveGroups: [] };
  }
  if (filters.read && !isRead) {
    return { matched: false, fields: null, positiveGroups: [] };
  }
  if (filters.saved && !isSaved) {
    return { matched: false, fields: null, positiveGroups: [] };
  }
  if (filters.hidden && !isHidden) {
    return { matched: false, fields: null, positiveGroups: [] };
  }
  if (filters.rejected && !isRejected) {
    return { matched: false, fields: null, positiveGroups: [] };
  }

  const resolvedFeedTitle = (
    article.feed_title ??
    fallbackFeed?.title ??
    ''
  ).trim();
  const resolvedFeedUrl = (article.feed_url ?? fallbackFeed?.url ?? '').trim();
  const resolvedFeedSiteUrl = (
    article.feed_site_url ??
    fallbackFeed?.site_url ??
    ''
  ).trim();
  const resolvedFeedCategory = (
    article.feed_category ??
    fallbackFeed?.category ??
    (article.feed_id ? feedCategoryById?.[article.feed_id] : '') ??
    ''
  ).trim();

  const matchesFeedNeedle = (needleRaw: string): boolean => {
    const needle = needleRaw.trim().toLowerCase();
    if (!needle) return false;
    const feedIdLower = (article.feed_id ?? '').trim().toLowerCase();
    const feedTitleLower = resolvedFeedTitle.toLowerCase();
    const feedUrlLower = resolvedFeedUrl.toLowerCase();
    const feedSiteUrlLower = resolvedFeedSiteUrl.toLowerCase();
    return (
      feedIdLower === needle ||
      feedTitleLower === needle ||
      feedUrlLower === needle ||
      feedSiteUrlLower === needle ||
      feedTitleLower.includes(needle)
    );
  };

  if (filters.feed && !matchesFeedNeedle(filters.feed)) {
    return { matched: false, fields: null, positiveGroups: [] };
  }
  if (filters.excludeFeeds?.some(matchesFeedNeedle)) {
    return { matched: false, fields: null, positiveGroups: [] };
  }

  const matchesCategoryNeedle = (needleRaw: string): boolean => {
    const needle = needleRaw.trim().toLowerCase();
    if (!needle) return false;
    const feedCategoryLower = resolvedFeedCategory.toLowerCase();
    const itemCategoriesLower = (article.categories ?? '').toLowerCase();
    return feedCategoryLower === needle || itemCategoriesLower.includes(needle);
  };

  if (filters.category && !matchesCategoryNeedle(filters.category)) {
    return { matched: false, fields: null, positiveGroups: [] };
  }
  if (filters.excludeCategories?.some(matchesCategoryNeedle)) {
    return { matched: false, fields: null, positiveGroups: [] };
  }

  const pubTs = publicationTimestamp(article);
  if (filters.before !== undefined) {
    if (pubTs === null || !(pubTs < filters.before)) {
      return { matched: false, fields: null, positiveGroups: [] };
    }
  }
  if (filters.after !== undefined) {
    if (pubTs === null || !(pubTs >= filters.after)) {
      return { matched: false, fields: null, positiveGroups: [] };
    }
  }

  const lowerUrl = (article.url || '').toLowerCase();
  if (
    filters.url?.some((sub) => !lowerUrl.includes(sub.trim().toLowerCase()))
  ) {
    return { matched: false, fields: null, positiveGroups: [] };
  }
  if (
    filters.excludeUrl?.some((sub) =>
      lowerUrl.includes(sub.trim().toLowerCase()),
    )
  ) {
    return { matched: false, fields: null, positiveGroups: [] };
  }

  if (
    filters.domain?.some((dom) => !matchesDomainHost(article.url || '', dom))
  ) {
    return { matched: false, fields: null, positiveGroups: [] };
  }
  if (
    filters.excludeDomain?.some((dom) =>
      matchesDomainHost(article.url || '', dom),
    )
  ) {
    return { matched: false, fields: null, positiveGroups: [] };
  }

  const ftsEntries = parsed.ftsEntries ?? [];
  if (ftsEntries.length === 0) {
    return { matched: true, fields: null, positiveGroups: [] };
  }

  const fields: TokenizedArticleFields = {
    title: tokenizeSearchWords(article.title || ''),
    author: tokenizeSearchWords(article.author || ''),
    summary: tokenizeSearchWords(stripSearchHtml(article.summary)),
    content: tokenizeSearchWords(stripSearchHtml(article.content)),
    feedTitle: tokenizeSearchWords(resolvedFeedTitle),
    category: tokenizeSearchWords(
      `${resolvedFeedCategory} ${article.categories ?? ''}`.trim(),
    ),
  };

  const ftsResult = evaluateTokenizedFtsEntries(ftsEntries, fields);
  if (!ftsResult.matched) {
    return { matched: false, fields: null, positiveGroups: [] };
  }
  return {
    matched: true,
    fields,
    positiveGroups: ftsResult.positiveGroups,
  };
}

export function matchesOfflineSearchArticle(
  article: OfflineSearchableArticle,
  parsed: ParsedSearchQuery,
  feedCategoryById?: Readonly<Record<string, string>>,
): boolean {
  return evaluateSingleOfflineArticle(
    article,
    parsed,
    undefined,
    feedCategoryById,
  ).matched;
}

export function searchCachedArticles<T extends CachedSearchableArticle>(
  articles: readonly T[],
  options: {
    query?: string;
    sort?: SearchSort;
    feeds?: readonly SearchFeedMetadata[];
    now?: number;
  } = {},
): {
  parsed: ParsedSearchQuery;
  sort: SearchSort;
  articles: T[];
} {
  const nowMs = options.now ?? Date.now();
  const rawQuery = options.query ?? '';
  const parsed = parseSearchQuery(rawQuery, { now: nowMs });
  const sort = resolveSearchSort(parsed, options.sort);
  const isReadOnly = Boolean(parsed.filters.read && !parsed.filters.unread);
  const queryHasPositiveFts = hasPositiveFts(parsed);

  const feedMap = new Map<string, SearchFeedMetadata>();
  for (const feed of options.feeds ?? []) {
    if (feed?.id) {
      feedMap.set(feed.id, feed);
    }
  }

  const matched: Array<{ article: T; score: number; timestamp: number }> = [];

  for (const article of articles) {
    const fallbackFeed = article.feed_id
      ? feedMap.get(article.feed_id)
      : undefined;
    const evaluation = evaluateSingleOfflineArticle(
      article,
      parsed,
      fallbackFeed,
    );
    if (!evaluation.matched) continue;

    let score = 0;
    if (sort === 'relevance') {
      if (queryHasPositiveFts && evaluation.fields) {
        score = computeOfflineHybridRelevance(
          article,
          evaluation.fields,
          evaluation.positiveGroups,
        );
      } else {
        score = computeOfflineFilterRankingScore(article, nowMs);
      }
    }

    const timestamp = isReadOnly
      ? readSortTimestamp(article)
      : (publicationTimestamp(article) ?? 0);

    matched.push({
      article,
      score,
      timestamp,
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
