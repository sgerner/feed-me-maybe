export const MAX_SEARCH_LENGTH = 500;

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
export type ConcreteSearchStateFilter = Exclude<SearchStateFilter, 'all'>;

const CONCRETE_STATE_VALUES: readonly ConcreteSearchStateFilter[] = [
  'unread',
  'saved',
  'read',
  'hidden',
  'rejected',
];

export type SearchScope =
  | 'all'
  | 'title'
  | 'content'
  | 'author'
  | 'domain'
  | 'url';

export type SearchDatePresetValue =
  | ''
  | '24h'
  | '7d'
  | '30d'
  | 'P1Y'
  | 'custom';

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

const KNOWN_OPERATORS = new Set([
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
const EXPLICIT_STATE_TOKEN_PATTERN =
  /^-?is:(?:unread|saved|read|hidden|rejected)(?:,(?:unread|saved|read|hidden|rejected))*$/i;

function isConcreteStateFilter(
  value: string,
): value is ConcreteSearchStateFilter {
  return (CONCRETE_STATE_VALUES as readonly string[]).includes(value);
}

export function isQuotedToken(token: string): boolean {
  return token.length >= 2 && token.startsWith('"') && token.endsWith('"');
}

export function unquoteSearchValue(value: string): string {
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

export function tokenizeSearchInput(raw: string): string[] {
  return raw.trim().match(/(?:[^\s"]+|"[^"]*")+/g) || [];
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
  const lower = raw.trim().toLowerCase();
  if (lower === 'today') {
    const d = new Date(nowMs);
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  }
  if (lower === 'yesterday') {
    const d = new Date(nowMs - 86_400_000);
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  }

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

const RELATIVE_RANGE_HINT =
  'relative win' + 'dow (24h, 7d, 30d, P1D, P1W, P1M, P1Y)';

export function parseDate(
  value: string,
  operator: 'before' | 'after' | 'date' = 'after',
  now: number = Date.now(),
): number {
  const errorMessage = `${operator} must be an ISO date, YYYY-MM-DD, or ${RELATIVE_RANGE_HINT}`;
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

/**
 * Quote-safe standalone-negation extractor: splits top-level `NOT ...` clauses
 * while preserving literal `NOT` words inside quoted FTS5 phrases (e.g.
 * `NOT "do NOT disturb"` -> `"do NOT disturb"`).
 */
export function extractStandaloneNegation(ftsText: string): string | null {
  if (!ftsText.startsWith('NOT ')) return null;
  const phrases: string[] = [];
  let i = 0;

  while (i < ftsText.length) {
    while (i < ftsText.length && /\s/.test(ftsText[i])) {
      i += 1;
    }
    if (i >= ftsText.length) break;

    if (!ftsText.startsWith('NOT ', i)) {
      return null;
    }
    i += 4;
    while (i < ftsText.length && /\s/.test(ftsText[i])) {
      i += 1;
    }
    if (i >= ftsText.length) break;

    const start = i;
    let inQuotes = false;
    while (i < ftsText.length) {
      const ch = ftsText[i];
      if (ch === '"') {
        if (inQuotes && ftsText[i + 1] === '"') {
          i += 2;
          continue;
        }
        inQuotes = !inQuotes;
        i += 1;
        continue;
      }
      if (
        !inQuotes &&
        /\s/.test(ch) &&
        ftsText.slice(i).match(/^\s+NOT\s+/) !== null
      ) {
        break;
      }
      i += 1;
    }

    const expr = ftsText.slice(start, i).trim();
    if (expr) {
      phrases.push(expr);
    }
  }

  return phrases.length ? phrases.join(' OR ') : null;
}

export const extractStandaloneNegationFromFts = extractStandaloneNegation;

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

function pushFilterArray(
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

function pushPositiveFeedFilter(filters: SearchFilters, value: string): void {
  if (filters.feeds) {
    filters.feeds.push(value);
  } else {
    filters.feeds = [value];
  }
  filters.feed = value;
}

function pushPositiveCategoryFilter(
  filters: SearchFilters,
  value: string,
): void {
  if (filters.categories) {
    filters.categories.push(value);
  } else {
    filters.categories = [value];
  }
  filters.category = value;
}

export function getPositiveFeedFilters(
  filters: SearchFilters,
): readonly string[] {
  if (filters.feeds && filters.feeds.length > 0) return filters.feeds;
  return filters.feed ? [filters.feed] : [];
}

export function getPositiveCategoryFilters(
  filters: SearchFilters,
): readonly string[] {
  if (filters.categories && filters.categories.length > 0) {
    return filters.categories;
  }
  return filters.category ? [filters.category] : [];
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
        `date must be an ISO date, YYYY-MM-DD, or ${RELATIVE_RANGE_HINT}`,
      );
    }
    if (startPart) {
      filters.after = parseDate(startPart, 'date', now);
    }
    if (endPart) {
      filters.before = parseDate(endPart, 'date', now);
    }
    return;
  }

  if (STRICT_ISO_DATE_ONLY_RE.test(value)) {
    const startOfDay = parseDate(value, 'date', now);
    filters.after = startOfDay;
    filters.before = startOfDay + 86_400_000;
    return;
  }

  filters.after = parseDate(value, 'date', now);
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
          pushFilterArray(filters, 'excludeFeeds', value);
        } else {
          pushPositiveFeedFilter(filters, value);
        }
        break;
      case 'category':
        if (negated) {
          pushFilterArray(filters, 'excludeCategories', value);
        } else {
          pushPositiveCategoryFilter(filters, value);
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
        const states = value
          .toLowerCase()
          .split(',')
          .map((item) => item.trim())
          .filter(Boolean);
        if (!states.length) {
          throw new SearchQueryError('is requires a value');
        }
        for (const state of states) {
          if (state === 'unread') {
            if (negated) filters.read = true;
            else filters.unread = true;
          } else if (state === 'read') {
            if (negated) filters.unread = true;
            else filters.read = true;
          } else if (state === 'saved') {
            if (negated) {
              throw new SearchQueryError('Unsupported -is:saved filter');
            }
            filters.saved = true;
          } else if (state === 'hidden') {
            if (negated) {
              filters.excludeHidden = true;
            } else {
              filters.hidden = true;
            }
          } else if (state === 'rejected') {
            if (negated) {
              throw new SearchQueryError('Unsupported -is:rejected filter');
            }
            filters.rejected = true;
          } else {
            throw new SearchQueryError(`Unsupported is:${state} filter`);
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
        if (negated) pushFilterArray(filters, 'excludeTitle', value);
        else pushFilterArray(filters, 'title', value);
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
        if (negated) pushFilterArray(filters, 'excludeAuthor', value);
        else pushFilterArray(filters, 'author', value);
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
        if (negated) pushFilterArray(filters, 'excludeContent', value);
        else pushFilterArray(filters, 'content', value);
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
        if (negated) pushFilterArray(filters, 'excludeUrl', cleaned);
        else pushFilterArray(filters, 'url', cleaned);
        break;
      }
      case 'domain': {
        const domain = normalizeDomainFilter(value);
        if (negated) pushFilterArray(filters, 'excludeDomain', domain);
        else pushFilterArray(filters, 'domain', domain);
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

export function hasPositiveFts(parsed: ParsedSearchQuery): boolean {
  return Boolean(parsed.text && !extractStandaloneNegation(parsed.text));
}

export function hasSearchCriteria(parsed: ParsedSearchQuery): boolean {
  return (
    Boolean(parsed.text) ||
    Object.values(parsed.filters).some((value) =>
      Array.isArray(value) ? value.length > 0 : value !== undefined,
    )
  );
}

/**
 * Unified sort contract (#199 + #189):
 * - Rejects invalid sort strings with SearchQueryError.
 * - Coerces empty queries (`""`) to `'recent'`.
 * - Preserves `'relevance'` (the default) or `'recent'` on all non-empty
 *   queries, including filter-only (`is:saved`, `category:science`) and
 *   standalone-negation (`-clickbait`) queries.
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
  if (!trimmed) return 'recent';
  try {
    const parsed = parseSearchQuery(trimmed);
    const candidate =
      rawSort === 'recent' || rawSort === 'relevance' ? rawSort : undefined;
    return resolveSearchSort(parsed, candidate);
  } catch {
    return rawSort === 'recent' ? 'recent' : 'relevance';
  }
}

export const resolveEffectiveSearchSort = resolveClientSearchSort;

export function hasPositiveSearchTerms(rawQuery: string): boolean {
  const trimmed = rawQuery.trim();
  if (!trimmed) return false;
  try {
    return hasPositiveFts(parseSearchQuery(trimmed));
  } catch {
    return extractPositiveHighlightTerms(trimmed).length > 0;
  }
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
        }
        continue;
      }
      const words = extractPhraseWords(token);
      if (words.length) terms.push(words.join(' '));
    }
    return [...new Set(terms)];
  }
}

/* =====================================================================
   STATE PILLS, PINNED LINKS, BADGE HELPERS & SAVED-SEARCH MATCHING
   ===================================================================== */

export function operatorForStateFilter(value: string): string {
  return (
    SEARCH_STATE_FILTERS.find((filter) => filter.value === value)?.operator ||
    ''
  );
}

export function hasExplicitStateFilter(rawQuery: string): boolean {
  const tokens = tokenizeSearchInput(rawQuery);
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (isQuotedToken(token)) continue;
    if (token === 'NOT' && i + 1 < tokens.length) {
      const next = tokens[i + 1];
      if (!isQuotedToken(next) && EXPLICIT_STATE_TOKEN_PATTERN.test(next)) {
        return true;
      }
      continue;
    }
    if (EXPLICIT_STATE_TOKEN_PATTERN.test(token)) {
      return true;
    }
  }
  return false;
}

export function extractSearchStateFilters(
  rawQuery: string,
): ConcreteSearchStateFilter[] {
  const stateSet = new Set<ConcreteSearchStateFilter>();
  const tokens = tokenizeSearchInput(rawQuery);
  for (let i = 0; i < tokens.length; i += 1) {
    const rawToken = tokens[i];
    if (isQuotedToken(rawToken)) continue;
    let negated = false;
    let candidate = rawToken;
    if (rawToken === 'NOT' && i + 1 < tokens.length) {
      negated = true;
      i += 1;
      candidate = tokens[i];
      if (isQuotedToken(candidate)) continue;
    } else if (rawToken.startsWith('-') && rawToken.length > 1) {
      negated = true;
      candidate = rawToken.slice(1);
    }
    const op = candidate.match(/^is\s*:(.*)$/i);
    if (!op) continue;
    const unquoted = unquoteSearchValue(op[1]);
    if (!unquoted) continue;
    for (const part of unquoted.toLowerCase().split(',')) {
      const state = part.trim();
      if (negated) {
        if (state === 'unread') stateSet.add('read');
        else if (state === 'read') stateSet.add('unread');
      } else if (isConcreteStateFilter(state)) {
        stateSet.add(state);
      }
    }
  }
  return CONCRETE_STATE_VALUES.filter((state) => stateSet.has(state));
}

export function isReadOnlySearchQuery(rawQuery: string): boolean {
  const states = extractSearchStateFilters(rawQuery);
  return states.includes('read') && !states.includes('unread');
}

export type SplitSearchStateResult = {
  textQuery: string;
  activeFilter: SearchStateFilter | null;
  stateFilters: ConcreteSearchStateFilter[];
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
  const stateSet = new Set<ConcreteSearchStateFilter>();

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (isQuotedToken(token)) {
      nonStateTokens.push(token);
      continue;
    }
    if (token === 'NOT' && i + 1 < tokens.length) {
      const next = tokens[i + 1];
      if (!isQuotedToken(next) && /^is\s*:/i.test(next)) {
        return {
          textQuery: trimmed,
          activeFilter: null,
          stateFilters: extractSearchStateFilters(trimmed),
          valid: true,
        };
      }
      nonStateTokens.push(token);
      continue;
    }
    if (/^-is\s*:/i.test(token)) {
      return {
        textQuery: trimmed,
        activeFilter: null,
        stateFilters: extractSearchStateFilters(trimmed),
        valid: true,
      };
    }
    const operator = token.match(/^is\s*:(.*)$/i);
    if (!operator) {
      nonStateTokens.push(token);
      continue;
    }
    const unquoted = unquoteSearchValue(operator[1]);
    const parts = unquoted
      .toLowerCase()
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean);
    if (!parts.length || parts.some((part) => !isConcreteStateFilter(part))) {
      return {
        textQuery: trimmed,
        activeFilter: 'all',
        stateFilters: [],
        valid: false,
      };
    }
    for (const part of parts) {
      if (isConcreteStateFilter(part)) {
        stateSet.add(part);
      }
    }
  }

  const stateFilters = CONCRETE_STATE_VALUES.filter((state) =>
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

export function stripUnquotedStateOperators(rawQuery: string): string {
  const tokens = tokenizeSearchInput(rawQuery);
  const kept: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (isQuotedToken(token)) {
      kept.push(token);
      continue;
    }
    if (token === 'NOT' && i + 1 < tokens.length) {
      const next = tokens[i + 1];
      if (!isQuotedToken(next) && /^-?is\s*:/i.test(next)) {
        i += 1;
        continue;
      }
    }
    if (/^-?is\s*:/i.test(token)) {
      continue;
    }
    kept.push(token);
  }
  return kept.join(' ').trim();
}

export const stripSearchStateFilters = stripUnquotedStateOperators;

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
  const trimmed = rawQuery.trim();
  if (!trimmed) return '';
  const tokens = tokenizeSearchInput(trimmed);
  const remaining: string[] = [];
  const stateSet = new Set<ConcreteSearchStateFilter>();

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (isQuotedToken(token)) {
      remaining.push(token);
      continue;
    }
    if (token === 'NOT' && i + 1 < tokens.length) {
      remaining.push(token, tokens[i + 1]);
      i += 1;
      continue;
    }
    if (/^-is\s*:/i.test(token)) {
      remaining.push(token);
      continue;
    }
    const operator = token.match(/^is\s*:(.*)$/i);
    if (!operator) {
      remaining.push(token);
      continue;
    }
    const unquoted = unquoteSearchValue(operator[1]);
    const parts = unquoted
      .toLowerCase()
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean);
    if (!parts.length || parts.some((part) => !isConcreteStateFilter(part))) {
      remaining.push(token);
      continue;
    }
    for (const part of parts) {
      if (isConcreteStateFilter(part)) {
        stateSet.add(part);
      }
    }
  }

  const canonicalStateTokens = CONCRETE_STATE_VALUES.filter((state) =>
    stateSet.has(state),
  ).map((state) => `is:${state}`);

  return [...remaining, ...canonicalStateTokens].join(' ').trim();
}

export function buildSearchQuery(
  rawQuery: string,
  activeFilter: SearchStateFilter | null = 'all',
): string {
  const trimmed = rawQuery.trim();
  if (!activeFilter || activeFilter === 'all') {
    return trimmed;
  }
  const operator = operatorForStateFilter(activeFilter);
  if (!operator) {
    return trimmed;
  }
  const stripped = stripUnquotedStateOperators(trimmed);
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

function matchSavedSearchWithSort(
  searches: readonly SavedSearchQueryTarget[],
  currentCanonical: string,
  targetSort: SearchSort,
): SavedSearchQueryTarget | undefined {
  const exactMatch = searches.find(
    (search) =>
      resolveClientSearchSort(search.query, search.sort) === targetSort &&
      canonicalizeSearchQuery(search.query) === currentCanonical,
  );
  if (exactMatch) {
    return exactMatch;
  }

  return searches.find((search) => {
    if (hasExplicitStateFilter(search.query)) return false;
    if (resolveClientSearchSort(search.query, search.sort) !== targetSort) {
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
  const primary = matchSavedSearchWithSort(
    searches,
    currentCanonical,
    currentSort,
  );
  if (primary) {
    return primary.id;
  }

  // When the URL omits an explicit `sort` parameter (e.g. clicking a category
  // unread link), allow matching a saved search saved with `sort: 'recent'` if
  // no `'relevance'` saved search claimed the query.
  if (current.sort == null && currentSort !== 'recent') {
    const fallbackRecent = matchSavedSearchWithSort(
      searches,
      currentCanonical,
      'recent',
    );
    if (fallbackRecent) {
      return fallbackRecent.id;
    }
  }

  return null;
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
  options: {
    unreadOnly?: boolean;
    savedOnly?: boolean;
    historyOnly?: boolean;
    readOnly?: boolean;
    removeOnUnsave?: boolean;
    removeOnRestore?: boolean;
    keepHiddenCards?: boolean;
  },
): boolean {
  if (
    options.removeOnRestore &&
    (action === 'restore' || action === 'unhide' || action === 'boost')
  ) {
    return true;
  }
  if (options.savedOnly) {
    return action === 'unsave';
  }
  if (action === 'unsave' && options.removeOnUnsave) {
    return true;
  }
  if (
    (action === 'hide' || action === 'thumbs_down') &&
    options.keepHiddenCards
  ) {
    return false;
  }
  return (
    action === 'hide' ||
    action === 'thumbs_down' ||
    (!options.historyOnly && action === 'boost') ||
    (action === 'read' && Boolean(options.unreadOnly)) ||
    (action === 'unread' && Boolean(options.historyOnly || options.readOnly))
  );
}

export function shouldRemoveOfflineUpdatedArticle(
  updated: {
    read?: boolean | null;
    saved?: boolean | null;
    hidden?: boolean | null;
    hide_on_open?: boolean | null;
    rejected?: boolean | null;
    thumbs_down?: boolean | null;
    cleared_at?: number | null;
  },
  options: {
    unreadOnly?: boolean;
    savedOnly?: boolean;
    historyOnly?: boolean;
    readOnly?: boolean;
    removeOnUnsave?: boolean;
    removeOnRestore?: boolean;
    keepHiddenCards?: boolean;
    wasHiddenOrRejected?: boolean;
  } = {},
): boolean {
  if (options.historyOnly) {
    return Boolean(
      updated.cleared_at != null ||
      !updated.read ||
      updated.thumbs_down ||
      updated.rejected ||
      (updated.hidden && !updated.hide_on_open),
    );
  }
  if (options.readOnly && !updated.read) {
    return true;
  }
  const isNowHiddenOrRejected = Boolean(
    updated.hidden || updated.rejected || updated.thumbs_down,
  );
  if (
    options.removeOnRestore &&
    (options.wasHiddenOrRejected ?? true) &&
    !isNowHiddenOrRejected
  ) {
    return true;
  }
  return Boolean(
    (!options.savedOnly &&
      !options.keepHiddenCards &&
      ((updated.hidden &&
        !(options.readOnly && updated.read && updated.hide_on_open)) ||
        updated.rejected ||
        updated.thumbs_down)) ||
    ((options.savedOnly || options.removeOnUnsave) && !updated.saved) ||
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
};

export type DerivedSearchToolbarState = {
  stateFilter: SearchStateFilterValue;
  hasCompoundState: boolean;
  scope: SearchScope;
  feedValue: string;
  categoryValue: string;
  datePreset: SearchDatePresetValue;
  activeFilterCount: number;
};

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
  let stateFilter: SearchStateFilterValue = 'all';
  let sawState = false;
  let hasCompoundState = false;
  let feedValue = '';
  let categoryValue = '';
  let datePreset: SearchDatePresetValue = '';
  const positiveScopes = new Set<SearchScope>();
  let hasExclusions = false;

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === 'OR') continue;
    if (token === 'NOT') {
      hasExclusions = true;
      if (i + 1 < tokens.length) {
        const nextOp = isUnquotedOperatorToken(tokens[i + 1]);
        if (nextOp?.name === 'is') {
          hasCompoundState = true;
          stateFilter = 'all';
        }
      }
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
      hasExclusions = true;
      if (op.name === 'is') {
        hasCompoundState = true;
        stateFilter = 'all';
      }
      continue;
    }

    if (op.name === 'is') {
      const lower = op.value.toLowerCase();
      if (lower.includes(',')) {
        hasCompoundState = true;
        stateFilter = 'all';
      } else if (isConcreteStateFilter(lower)) {
        if (!sawState && !hasCompoundState) {
          stateFilter = lower;
          sawState = true;
        } else if (sawState && stateFilter !== lower) {
          hasCompoundState = true;
          stateFilter = 'all';
        }
      }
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

    if (op.name === 'after' || op.name === 'before' || op.name === 'date') {
      const detected = normalizeDatePresetToken(op.name, op.value);
      if (detected) {
        datePreset =
          datePreset && datePreset !== detected ? 'custom' : detected;
      }
      continue;
    }

    const opScope = scopeFromOperatorName(op.name);
    if (opScope) {
      positiveScopes.add(opScope);
    }
  }

  let scope: SearchScope = 'all';
  if (positiveScopes.size === 1) {
    const [only] = positiveScopes;
    scope = only;
  }

  let activeFilterCount = 0;
  if (stateFilter !== 'all' || hasCompoundState) activeFilterCount += 1;
  if (scope !== 'all') activeFilterCount += 1;
  if (feedValue) activeFilterCount += 1;
  if (categoryValue) activeFilterCount += 1;
  if (datePreset) activeFilterCount += 1;
  if (hasExclusions) activeFilterCount += 1;

  return {
    stateFilter,
    hasCompoundState,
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
  const stripped = stripUnquotedStateOperators(rawQuery);
  if (nextState === 'all') {
    return stripped;
  }
  return [stripped, `is:${nextState}`].filter(Boolean).join(' ').trim();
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
    description: 'Rolling ISO 1-week range',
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

/* =====================================================================
   OFFLINE FULL-SNAPSHOT EVALUATOR & RANKING PARITY (#163 + #193 + #199 + #211)
   ===================================================================== */

export type SearchFeedMetadata = {
  id: string;
  title?: string | null;
  url?: string | null;
  site_url?: string | null;
  category?: string | null;
  enabled?: boolean | number | null;
};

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
  updated_at?: number | null;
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
  combined_score?: number | null;
};

export type OfflineSearchableArticle = CachedSearchableArticle;

function stripHtmlForSearch(raw: string | null | undefined): string {
  if (!raw) return '';
  return raw
    .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, ' ');
}

export function foldSearchDiacritics(value: string): string {
  return value
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase();
}

function tokenizeFoldedWords(value: string): string[] {
  return extractPhraseWords(foldSearchDiacritics(value));
}

function countPhraseOccurrences(
  fieldWords: readonly string[],
  phraseWords: readonly string[],
): number {
  const len = phraseWords.length;
  if (len === 0 || fieldWords.length < len) return 0;
  let matches = 0;
  const limit = fieldWords.length - len;
  for (let i = 0; i <= limit; i += 1) {
    let matched = true;
    for (let j = 0; j < len; j += 1) {
      if (fieldWords[i + j] !== phraseWords[j]) {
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

function matchesFeedPredicate(
  article: CachedSearchableArticle,
  needleRaw: string,
  fallbackFeed?: SearchFeedMetadata,
): boolean {
  const needle = needleRaw.trim().toLowerCase();
  if (!needle) return false;
  const feedId = (article.feed_id ?? '').trim().toLowerCase();
  const feedTitle = (article.feed_title ?? fallbackFeed?.title ?? '')
    .trim()
    .toLowerCase();
  const feedUrl = (article.feed_url ?? fallbackFeed?.url ?? '')
    .trim()
    .toLowerCase();
  const feedSiteUrl = (article.feed_site_url ?? fallbackFeed?.site_url ?? '')
    .trim()
    .toLowerCase();
  return (
    feedId === needle ||
    feedTitle === needle ||
    feedUrl === needle ||
    feedSiteUrl === needle ||
    feedTitle.includes(needle)
  );
}

function matchesCategoryPredicate(
  article: CachedSearchableArticle,
  needleRaw: string,
  resolvedFeedCategory: string,
): boolean {
  const needle = needleRaw.trim().toLowerCase();
  if (!needle) return false;
  const feedCat = resolvedFeedCategory.trim().toLowerCase();
  const itemCats = (article.categories ?? '').toLowerCase();
  return feedCat === needle || itemCats.includes(needle);
}

type TokenizedOfflineFields = {
  title: string[];
  author: string[];
  summary: string[];
  content: string[];
  feedTitle: string[];
  category: string[];
  bodyCombined: string[];
  all: string[];
};

const OFFLINE_FIELD_WEIGHTS: ReadonlyArray<{
  key: 'title' | 'author' | 'summary' | 'content' | 'feedTitle' | 'category';
  weight: number;
}> = [
  { key: 'title', weight: 8.0 },
  { key: 'author', weight: 2.0 },
  { key: 'summary', weight: 3.0 },
  { key: 'content', weight: 1.5 },
  { key: 'feedTitle', weight: 0.35 },
  { key: 'category', weight: 0.25 },
];

function buildTokenizedOfflineFields(
  article: CachedSearchableArticle,
  resolvedFeedTitle: string,
  resolvedFeedCategory: string,
): TokenizedOfflineFields {
  const strippedSummary = stripHtmlForSearch(article.summary);
  const strippedContent = stripHtmlForSearch(article.content);
  const title = tokenizeFoldedWords(article.title || '');
  const author = tokenizeFoldedWords(article.author || '');
  const summary = tokenizeFoldedWords(strippedSummary);
  const content = tokenizeFoldedWords(strippedContent);
  const feedTitle = tokenizeFoldedWords(resolvedFeedTitle);
  const category = tokenizeFoldedWords(
    `${resolvedFeedCategory} ${article.categories ?? ''}`.trim(),
  );
  return {
    title,
    author,
    summary,
    content,
    feedTitle,
    category,
    bodyCombined: [...summary, ...content],
    all: [...title, ...author, ...summary, ...content, ...feedTitle, ...category],
  };
}

function clauseMatchesTokenizedFields(
  clause: FtsClauseItem,
  fields: TokenizedOfflineFields,
): boolean {
  const foldedWords = clause.words.map((word) => foldSearchDiacritics(word));
  if (foldedWords.length === 0) return true;
  if (clause.target === 'title') {
    return countPhraseOccurrences(fields.title, foldedWords) > 0;
  }
  if (clause.target === 'author') {
    return countPhraseOccurrences(fields.author, foldedWords) > 0;
  }
  if (clause.target === 'content') {
    return (
      countPhraseOccurrences(fields.summary, foldedWords) > 0 ||
      countPhraseOccurrences(fields.content, foldedWords) > 0 ||
      countPhraseOccurrences(fields.bodyCombined, foldedWords) > 0
    );
  }
  return (
    countPhraseOccurrences(fields.title, foldedWords) > 0 ||
    countPhraseOccurrences(fields.author, foldedWords) > 0 ||
    countPhraseOccurrences(fields.summary, foldedWords) > 0 ||
    countPhraseOccurrences(fields.content, foldedWords) > 0 ||
    countPhraseOccurrences(fields.feedTitle, foldedWords) > 0 ||
    countPhraseOccurrences(fields.category, foldedWords) > 0 ||
    countPhraseOccurrences(fields.all, foldedWords) > 0
  );
}

function evaluateOfflineFtsEntries(
  entries: readonly FtsTokenEntry[],
  fields: TokenizedOfflineFields,
): boolean {
  if (!entries.length) return true;

  for (const entry of entries) {
    if (
      entry.kind === 'term' &&
      entry.negated &&
      clauseMatchesTokenizedFields(entry, fields)
    ) {
      return false;
    }
  }

  const orGroups: FtsClauseItem[][] = [];
  let pendingOr = false;
  for (const entry of entries) {
    if (entry.kind === 'or') {
      if (orGroups.length > 0) pendingOr = true;
      continue;
    }
    if (entry.negated) {
      pendingOr = false;
      continue;
    }
    if (pendingOr && orGroups.length > 0) {
      orGroups[orGroups.length - 1].push(entry);
    } else {
      orGroups.push([entry]);
    }
    pendingOr = false;
  }

  for (const group of orGroups) {
    if (!group.some((clause) => clauseMatchesTokenizedFields(clause, fields))) {
      return false;
    }
  }
  return true;
}

function computeOfflineEffectiveScore(article: CachedSearchableArticle): number {
  const combined =
    typeof article.combined_score === 'number' &&
    Number.isFinite(article.combined_score) &&
    article.combined_score !== 0
      ? article.combined_score
      : typeof article.heuristic_score === 'number' &&
          Number.isFinite(article.heuristic_score)
        ? article.heuristic_score
        : 0;
  return Math.min(100, Math.max(0, combined));
}

function computeOfflineRankingScore(
  article: CachedSearchableArticle,
  nowMs: number,
): number {
  const base = computeOfflineEffectiveScore(article);
  const pubTs = effectivePublicationTimestamp(article) ?? nowMs;
  const ageDays = Math.max(0, (nowMs - pubTs) / 86_400_000);
  const recentBoost = ageDays <= 1 ? 8 : ageDays <= 3 ? 4 : ageDays <= 7 ? 1.5 : 0;
  const agePenalty = Math.min(28, ageDays / 45);
  const feedback =
    (article.thumbs_up ? 14 : 0) -
    (article.thumbs_down ? 25 : 0) +
    (article.saved ? 4 : 0);
  return base + recentBoost - agePenalty + feedback;
}

function computeOfflineHybridScore(
  entries: readonly FtsTokenEntry[],
  fields: TokenizedOfflineFields,
  article: CachedSearchableArticle,
): number {
  const seen = new Set<string>();
  let rawLexical = 0;

  for (const entry of entries) {
    if (entry.kind !== 'term' || entry.negated) continue;
    const foldedWords = entry.words.map((w) => foldSearchDiacritics(w));
    if (!foldedWords.length) continue;
    const key = `${entry.target}:${foldedWords.join(' ')}`;
    if (seen.has(key)) continue;
    seen.add(key);

    if (entry.target === 'title') {
      const c = countPhraseOccurrences(fields.title, foldedWords);
      if (c > 0) rawLexical += (c / (c + 1.2)) * 8.0;
    } else if (entry.target === 'author') {
      const c = countPhraseOccurrences(fields.author, foldedWords);
      if (c > 0) rawLexical += (c / (c + 1.2)) * 2.0;
    } else if (entry.target === 'content') {
      const cs = countPhraseOccurrences(fields.summary, foldedWords);
      const cc = countPhraseOccurrences(fields.content, foldedWords);
      if (cs > 0) rawLexical += (cs / (cs + 1.2)) * 3.0;
      if (cc > 0) rawLexical += (cc / (cc + 1.2)) * 1.5;
    } else {
      for (const { key: fieldKey, weight } of OFFLINE_FIELD_WEIGHTS) {
        const count = countPhraseOccurrences(fields[fieldKey], foldedWords);
        if (count > 0) {
          rawLexical += (count / (count + 1.2)) * weight;
        }
      }
    }
  }

  const normalizedLexical = rawLexical / (rawLexical + 1.5);
  const boundedEffective = computeOfflineEffectiveScore(article);
  return 60.0 * normalizedLexical + 0.4 * boundedEffective;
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

function effectiveReadTimestamp(article: CachedSearchableArticle): number {
  for (const candidate of [
    article.read_at,
    article.updated_at,
    article.fetched_at,
    article.published_at,
  ]) {
    if (typeof candidate === 'number' && Number.isFinite(candidate)) {
      return candidate;
    }
  }
  return 0;
}

function isOfflinePureHideOnOpen(article: CachedSearchableArticle): boolean {
  return Boolean(
    article.hidden &&
    article.read &&
    article.hide_on_open &&
    article.cleared_at == null &&
    !article.rejected &&
    !article.thumbs_down,
  );
}

function evaluateOfflineArticle(
  article: CachedSearchableArticle,
  parsed: ParsedSearchQuery,
  fallbackFeed?: SearchFeedMetadata,
  feedCategoryOverride?: string,
): { matches: boolean; fields?: TokenizedOfflineFields } {
  const { filters } = parsed;
  const isRead = Boolean(article.read);
  const isSaved = Boolean(article.saved);
  const isHidden = Boolean(article.hidden);
  const isRejected = Boolean(article.rejected || article.thumbs_down);
  const positiveFeeds = getPositiveFeedFilters(filters);
  const positiveCategories = getPositiveCategoryFilters(filters);
  const positiveFts = hasPositiveFts(parsed);

  if (article.cleared_at != null && !isSaved) {
    return { matches: false };
  }

  const rawEnabled = article.feed_enabled ?? fallbackFeed?.enabled;
  const isFeedEnabled = rawEnabled !== false && rawEnabled !== 0;

  if (
    positiveFeeds.length === 0 &&
    !filters.saved &&
    !filters.hidden &&
    !filters.rejected &&
    !isFeedEnabled
  ) {
    return { matches: false };
  }

  if (!filters.hidden && !filters.rejected && !filters.saved) {
    if (isHidden && !(isRead && isOfflinePureHideOnOpen(article))) {
      return { matches: false };
    }
  }

  if (filters.excludeHidden && isHidden) return { matches: false };
  if (filters.unread && isRead) return { matches: false };
  if (filters.read && !isRead) return { matches: false };
  if (filters.saved && !isSaved) return { matches: false };
  if (filters.hidden && !isHidden) return { matches: false };
  if (filters.rejected && !isRejected) return { matches: false };

  if (
    positiveFeeds.length > 0 &&
    !positiveFeeds.some((f) => matchesFeedPredicate(article, f, fallbackFeed))
  ) {
    return { matches: false };
  }
  if (
    filters.excludeFeeds?.some((f) =>
      matchesFeedPredicate(article, f, fallbackFeed),
    )
  ) {
    return { matches: false };
  }

  const resolvedFeedCategory = (
    article.feed_category ??
    feedCategoryOverride ??
    fallbackFeed?.category ??
    ''
  ).trim();

  if (
    positiveCategories.length > 0 &&
    !positiveCategories.some((c) =>
      matchesCategoryPredicate(article, c, resolvedFeedCategory),
    )
  ) {
    return { matches: false };
  }
  if (
    filters.excludeCategories?.some((c) =>
      matchesCategoryPredicate(article, c, resolvedFeedCategory),
    )
  ) {
    return { matches: false };
  }

  const pubTs = effectivePublicationTimestamp(article);
  if (filters.before !== undefined) {
    if (pubTs === null || !(pubTs < filters.before)) {
      return { matches: false };
    }
  }
  if (filters.after !== undefined) {
    if (pubTs === null || !(pubTs >= filters.after)) {
      return { matches: false };
    }
  }

  const lowerUrl = (article.url || '').toLowerCase();
  if (
    filters.url?.some((sub) => !lowerUrl.includes(sub.trim().toLowerCase()))
  ) {
    return { matches: false };
  }
  if (
    filters.excludeUrl?.some((sub) =>
      lowerUrl.includes(sub.trim().toLowerCase()),
    )
  ) {
    return { matches: false };
  }

  if (
    filters.domain?.some((dom) => !matchesDomainHost(article.url || '', dom))
  ) {
    return { matches: false };
  }
  if (
    filters.excludeDomain?.some((dom) =>
      matchesDomainHost(article.url || '', dom),
    )
  ) {
    return { matches: false };
  }

  const entries = parsed.ftsEntries ?? [];
  if (entries.length === 0) {
    return { matches: true };
  }

  const resolvedFeedTitle = (
    article.feed_title ??
    fallbackFeed?.title ??
    ''
  ).trim();
  const fields = buildTokenizedOfflineFields(
    article,
    resolvedFeedTitle,
    resolvedFeedCategory,
  );
  if (!evaluateOfflineFtsEntries(entries, fields)) {
    return { matches: false };
  }
  return { matches: true, fields };
}

export function matchesOfflineSearchArticle(
  article: OfflineSearchableArticle,
  parsed: ParsedSearchQuery,
  feedCategoryById?: Readonly<Record<string, string>>,
): boolean {
  const catOverride = article.feed_id
    ? feedCategoryById?.[article.feed_id]
    : undefined;
  return evaluateOfflineArticle(article, parsed, undefined, catOverride).matches;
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
  const positiveFts = hasPositiveFts(parsed);
  const readOrdered = Boolean(parsed.filters.read && !parsed.filters.unread);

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
    const outcome = evaluateOfflineArticle(article, parsed, fallbackFeed);
    if (!outcome.matches) continue;

    const timestamp = readOrdered
      ? effectiveReadTimestamp(article)
      : (effectivePublicationTimestamp(article) ?? 0);

    let score = 0;
    if (sort === 'relevance') {
      if (positiveFts && outcome.fields) {
        score = computeOfflineHybridScore(
          parsed.ftsEntries ?? [],
          outcome.fields,
          article,
        );
      } else {
        score = computeOfflineRankingScore(article, nowMs);
      }
    }

    matched.push({ article, score, timestamp });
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
