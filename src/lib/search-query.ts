export const MAX_SEARCH_LENGTH = 500;

export type SearchSort = 'relevance' | 'recent';

export type SearchScope =
  'all' | 'title' | 'content' | 'author' | 'domain' | 'url';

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
  combined_score?: number | null;
  offline_rank_score?: number | null;
  history_cached?: boolean | null;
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
  removeOnUnread?: boolean;
  keepHiddenCards?: boolean;
  includeHideOnOpenRead?: boolean;
};

const VALID_STATE_SET = new Set<string>(STATE_FILTER_VALUES);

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

export function foldSearchDiacritics(value: string): string {
  return value
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase();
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

function stripHtmlForSearch(value: string | null | undefined): string {
  if (!value) return '';
  const withoutTags = decodeHtmlEntities(value)
    .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<\/?[a-z!][^>]*>/gi, ' ');
  return decodeHtmlEntities(withoutTags).replace(/\s+/g, ' ').trim();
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
 * Extracts a standalone FTS negation expression (`NOT ...`) into an `OR`-joined
 * positive FTS expression suitable for `NOT IN (SELECT article_id ...)`.
 * Respects quoted uppercase `NOT` phrases (`NOT "do NOT merge"`) and column-scoped
 * negations (`NOT title : "rust"`, `NOT {summary content} : "ai"`), while rejecting
 * mixed positive/OR expressions (`NOT "alpha" "beta"` or `"quantum" NOT "spam"`).
 */
export function extractStandaloneNegation(ftsText: string): string | null {
  const tokens = ftsText.trim().match(/"(?:""|[^"])*"|\{[^}]+\}|:|\S+/g);
  if (!tokens || tokens.length < 2) return null;

  const clauses: string[] = [];
  let idx = 0;
  while (idx < tokens.length) {
    if (tokens[idx] !== 'NOT') return null;
    idx += 1;
    if (idx >= tokens.length) return null;

    const first = tokens[idx];
    if (!first || first === 'NOT' || first === 'OR' || first === ':') {
      return null;
    }

    if (
      idx + 2 < tokens.length &&
      tokens[idx + 1] === ':' &&
      !first.startsWith('"')
    ) {
      const phrase = tokens[idx + 2];
      if (!phrase || phrase === 'NOT' || phrase === 'OR' || phrase === ':') {
        return null;
      }
      clauses.push(`${first} : ${phrase}`);
      idx += 3;
      continue;
    }

    clauses.push(first);
    idx += 1;
  }

  return clauses.length > 0 ? clauses.join(' OR ') : null;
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

function setExclusiveStateFilter(
  filters: SearchFilters,
  nextState: ExplicitSearchStateFilter | null,
): void {
  delete filters.unread;
  delete filters.read;
  delete filters.saved;
  delete filters.hidden;
  delete filters.rejected;
  if (nextState !== null) {
    filters[nextState] = true;
  }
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
        if (token.startsWith('-') && token.length > 1) {
          token = token.slice(1);
        }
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
          pushFilterValue(filters, 'feeds', value);
          filters.feed = value;
        }
        break;
      case 'category':
        if (negated) {
          pushFilterValue(filters, 'excludeCategories', value);
        } else {
          pushFilterValue(filters, 'categories', value);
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
          if (!negated) {
            setExclusiveStateFilter(filters, state);
          } else if (state === 'unread') {
            setExclusiveStateFilter(filters, 'read');
          } else if (state === 'read') {
            setExclusiveStateFilter(filters, 'unread');
          } else if (state === 'hidden') {
            if (filters.hidden) {
              delete filters.hidden;
            }
          } else if (state === 'saved') {
            throw new SearchQueryError('Unsupported -is:saved filter');
          } else if (state === 'rejected') {
            throw new SearchQueryError('Unsupported -is:rejected filter');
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
      if (op && KNOWN_OPERATORS.has(op[1].toLowerCase())) {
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

export function hasPositiveFts(
  parsed: Pick<ParsedSearchQuery, 'text'>,
): boolean {
  return Boolean(parsed.text && !extractStandaloneNegation(parsed.text));
}

export function hasPositiveSearchTerms(
  queryOrParsed: string | Pick<ParsedSearchQuery, 'text'>,
): boolean {
  if (typeof queryOrParsed !== 'string') {
    return hasPositiveFts(queryOrParsed);
  }
  const trimmed = queryOrParsed.trim();
  if (!trimmed) return false;
  try {
    return hasPositiveFts(parseSearchQuery(trimmed));
  } catch {
    return extractPositiveHighlightTerms(trimmed).length > 0;
  }
}

export function hasSearchCriteria(parsed: ParsedSearchQuery): boolean {
  if (parsed.text) return true;
  return Object.values(parsed.filters).some((value) =>
    Array.isArray(value) ? value.length > 0 : value !== undefined,
  );
}

export function canUseRelevanceSort(rawQuery: string): boolean {
  const trimmed = rawQuery.trim();
  if (!trimmed) return false;
  try {
    return hasSearchCriteria(parseSearchQuery(trimmed));
  } catch {
    return false;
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
  if (!hasSearchCriteria(parsed)) {
    return 'recent';
  }
  return requestedSort ?? 'relevance';
}

export function resolveEffectiveSearchSort(
  rawQuery: string,
  requestedSort?: string | null,
): SearchSort {
  const trimmed = rawQuery.trim();
  if (!trimmed) return 'recent';
  try {
    const parsed = parseSearchQuery(trimmed);
    if (!hasSearchCriteria(parsed)) return 'recent';
    return requestedSort === 'recent' ? 'recent' : 'relevance';
  } catch {
    return 'recent';
  }
}

export const resolveClientSearchSort = resolveEffectiveSearchSort;

export function operatorForStateFilter(value: string): string {
  return (
    SEARCH_STATE_FILTERS.find((filter) => filter.value === value)?.operator ||
    ''
  );
}

type StateTokenAction =
  { kind: 'set'; state: ExplicitSearchStateFilter } | { kind: 'clear_hidden' };

function parseStateTokenEntry(
  tokens: readonly string[],
  index: number,
): {
  consumed: number;
  actions: StateTokenAction[];
  valid: boolean;
} | null {
  const rawToken = tokens[index];
  if (!rawToken || isQuotedToken(rawToken)) return null;

  let negated = false;
  let candidate = rawToken;
  let consumed = 1;

  if (rawToken === 'NOT' && index + 1 < tokens.length) {
    const next = tokens[index + 1];
    if (!next || isQuotedToken(next) || next === 'OR' || next === 'NOT') {
      return null;
    }
    negated = true;
    consumed = 2;
    candidate = next.startsWith('-') && next.length > 1 ? next.slice(1) : next;
  } else if (rawToken.startsWith('-') && rawToken.length > 1) {
    negated = true;
    candidate = rawToken.slice(1);
  }

  const match = candidate.match(/^([a-z][a-z_]*)\s*:(.*)$/i);
  if (!match || match[1].toLowerCase() !== 'is') return null;

  try {
    const parsedStates = parseStateTokenValues(match[2]);
    const actions: StateTokenAction[] = [];
    for (const state of parsedStates) {
      if (!negated) {
        actions.push({ kind: 'set', state });
      } else if (state === 'unread') {
        actions.push({ kind: 'set', state: 'read' });
      } else if (state === 'read') {
        actions.push({ kind: 'set', state: 'unread' });
      } else if (state === 'hidden') {
        actions.push({ kind: 'clear_hidden' });
      } else {
        return { consumed, actions: [], valid: false };
      }
    }
    return { consumed, actions, valid: true };
  } catch {
    return { consumed, actions: [], valid: false };
  }
}

function applyStateActions(
  current: ExplicitSearchStateFilter | null,
  actions: readonly StateTokenAction[],
): ExplicitSearchStateFilter | null {
  let next = current;
  for (const action of actions) {
    if (action.kind === 'set') {
      next = action.state;
    } else if (next === 'hidden') {
      next = null;
    }
  }
  return next;
}

export function extractSearchStateFilters(
  rawQuery: string,
): ExplicitSearchStateFilter[] {
  const tokens = tokenizeSearchInput(rawQuery);
  let activeState: ExplicitSearchStateFilter | null = null;

  for (let i = 0; i < tokens.length; i += 1) {
    const entry = parseStateTokenEntry(tokens, i);
    if (!entry) continue;
    if (!entry.valid) {
      return [];
    }
    activeState = applyStateActions(activeState, entry.actions);
    i += entry.consumed - 1;
  }

  return activeState ? [activeState] : [];
}

export function hasExplicitStateFilter(rawQuery: string): boolean {
  return extractSearchStateFilters(rawQuery).length > 0;
}

export function isReadOnlySearchQuery(rawQuery: string): boolean {
  const states = extractSearchStateFilters(rawQuery);
  return states.length === 1 && states[0] === 'read';
}

export function stripSearchStateFilters(rawQuery: string): string {
  const tokens = tokenizeSearchInput(rawQuery);
  const remaining: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const entry = parseStateTokenEntry(tokens, i);
    if (entry && entry.valid) {
      i += entry.consumed - 1;
      continue;
    }
    remaining.push(tokens[i]);
  }
  return remaining.join(' ').trim();
}

export const stripUnquotedStateOperators = stripSearchStateFilters;

export function splitPrimaryStateFilter(rawQuery: string): {
  textQuery: string;
  primaryFilter: SearchStateFilter;
} {
  const tokens = tokenizeSearchInput(rawQuery);
  const remaining: string[] = [];
  let activeState: ExplicitSearchStateFilter | null = null;

  for (let i = 0; i < tokens.length; i += 1) {
    const entry = parseStateTokenEntry(tokens, i);
    if (entry && entry.valid) {
      activeState = applyStateActions(activeState, entry.actions);
      i += entry.consumed - 1;
      continue;
    }
    remaining.push(tokens[i]);
  }

  return {
    textQuery: remaining.join(' ').trim(),
    primaryFilter: activeState ?? 'all',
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
  let activeState: ExplicitSearchStateFilter | null = null;

  for (let i = 0; i < tokens.length; i += 1) {
    const entry = parseStateTokenEntry(tokens, i);
    if (!entry) {
      nonStateTokens.push(tokens[i]);
      continue;
    }
    if (!entry.valid) {
      return {
        textQuery: trimmed,
        activeFilter: null,
        stateFilters: [],
        valid: false,
      };
    }
    activeState = applyStateActions(activeState, entry.actions);
    i += entry.consumed - 1;
  }

  const textQuery = nonStateTokens.join(' ').trim();
  if (activeState === null) {
    return {
      textQuery,
      activeFilter: 'all',
      stateFilters: [],
      valid: true,
    };
  }
  return {
    textQuery,
    activeFilter: activeState,
    stateFilters: [activeState],
    valid: true,
  };
}

export function canonicalizeSearchQuery(rawQuery: string): string {
  const trimmed = rawQuery.trim();
  if (!trimmed) return '';
  const tokens = tokenizeSearchInput(trimmed);
  const remaining: string[] = [];
  let activeState: ExplicitSearchStateFilter | null = null;

  for (let i = 0; i < tokens.length; i += 1) {
    const entry = parseStateTokenEntry(tokens, i);
    if (!entry) {
      remaining.push(tokens[i]);
      continue;
    }
    if (!entry.valid) {
      return tokens.join(' ').trim();
    }
    activeState = applyStateActions(activeState, entry.actions);
    i += entry.consumed - 1;
  }

  if (activeState !== null) {
    remaining.push(`is:${activeState}`);
  }
  return remaining.join(' ').trim();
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
  const stripped = stripSearchStateFilters(trimmed);
  return [stripped, operator].filter(Boolean).join(' ').trim();
}

function hasAnyUnquotedStateOperator(rawQuery: string): boolean {
  const tokens = tokenizeSearchInput(rawQuery);
  for (let i = 0; i < tokens.length; i += 1) {
    if (parseStateTokenEntry(tokens, i) !== null) {
      return true;
    }
  }
  return false;
}

export function buildPinnedSearchQuery(rawQuery: string): string {
  const trimmed = rawQuery.trim();
  if (!trimmed) return '';
  if (hasExplicitStateFilter(trimmed) || hasAnyUnquotedStateOperator(trimmed)) {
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
  let activeState: ExplicitSearchStateFilter | null = null;
  let feedValue = '';
  let categoryValue = '';
  let afterPreset: SearchDatePresetValue = '';
  let hasBeforeBound = false;
  const positiveScopes = new Set<SearchScope>();
  let hasExclusions = false;

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === 'OR') continue;

    const stateEntry = parseStateTokenEntry(tokens, i);
    if (stateEntry && stateEntry.valid) {
      activeState = applyStateActions(activeState, stateEntry.actions);
      i += stateEntry.consumed - 1;
      continue;
    }

    if (token === 'NOT') {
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

    if (op.name === 'before') {
      if (op.value) {
        hasBeforeBound = true;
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

    if (op.name === 'date') {
      const trimmedVal = op.value.trim();
      if (!trimmedVal) continue;
      const slashIdx = trimmedVal.indexOf('/');
      if (slashIdx !== -1) {
        const startPart = trimmedVal.slice(0, slashIdx).trim();
        const endPart = trimmedVal.slice(slashIdx + 1).trim();
        if (startPart && !endPart) {
          hasBeforeBound = false;
          afterPreset = normalizeDatePresetToken('date', trimmedVal);
        } else if (startPart || endPart) {
          hasBeforeBound = Boolean(endPart);
          afterPreset = startPart ? 'custom' : '';
        }
      } else if (STRICT_ISO_DATE_ONLY_RE.test(trimmedVal)) {
        hasBeforeBound = true;
        afterPreset = 'custom';
      } else {
        const detected = normalizeDatePresetToken('date', trimmedVal);
        if (detected) {
          hasBeforeBound = false;
          afterPreset = detected;
        }
      }
      continue;
    }

    const opScope = scopeFromOperatorName(op.name);
    if (opScope) {
      positiveScopes.add(opScope);
    }
  }

  const stateFilter: SearchStateFilterValue = activeState ?? 'all';
  const datePreset: SearchDatePresetValue = hasBeforeBound
    ? 'custom'
    : afterPreset;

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

/* =====================================================================
   STREAM REMOVAL RULES ACROSS INBOX, SAVED, HISTORY, AND SEARCH
   ===================================================================== */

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
  if (options.savedOnly) {
    return false;
  }
  if (options.historyOnly) {
    return action === 'unread' || action === 'hide' || action === 'thumbs_down';
  }
  if (action === 'unread' && options.removeOnUnread) {
    return true;
  }
  if (options.removeOnRestore && (isRestoreAction || action === 'boost')) {
    return true;
  }
  if (action === 'read' && options.unreadOnly) {
    return true;
  }
  if (options.keepHiddenCards) {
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
  if (effectiveRemoveOnUnsave && !updated.saved) {
    return true;
  }
  if (options.savedOnly) {
    return false;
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
  if (options.removeOnUnread && !updated.read) {
    return true;
  }

  const isPureHideOnOpenRead = Boolean(
    options.includeHideOnOpenRead &&
    updated.read === true &&
    updated.hidden &&
    updated.hide_on_open &&
    !updated.thumbs_down &&
    !updated.rejected &&
    updated.cleared_at == null,
  );
  const isNowHiddenOrRejected = Boolean(
    (updated.hidden && !isPureHideOnOpenRead) ||
    updated.thumbs_down ||
    updated.rejected,
  );
  const becameRestored = Boolean(
    options.wasHiddenOrRejected && !isNowHiddenOrRejected,
  );

  return Boolean(
    (!options.keepHiddenCards && isNowHiddenOrRejected) ||
    (options.removeOnRestore && becameRestored) ||
    (options.unreadOnly && updated.read),
  );
}

/* =====================================================================
   UNIFIED OFFLINE SEARCH EVALUATOR & HYBRID RELEVANCE RANKER
   ===================================================================== */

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

type TokenizedSearchFields = {
  title: string[];
  author: string[];
  summary: string[];
  content: string[];
  feedTitle: string[];
  category: string[];
};

function tokenizeFoldedWords(value: string): string[] {
  return extractPhraseWords(foldSearchDiacritics(value));
}

function countPhraseMatches(
  haystackWords: readonly string[],
  needleWords: readonly string[],
): number {
  const needleLen = needleWords.length;
  if (needleLen === 0 || haystackWords.length < needleLen) return 0;
  let count = 0;
  const limit = haystackWords.length - needleLen;
  for (let i = 0; i <= limit; i += 1) {
    let matched = true;
    for (let j = 0; j < needleLen; j += 1) {
      if (haystackWords[i + j] !== needleWords[j]) {
        matched = false;
        break;
      }
    }
    if (matched) count += 1;
  }
  return count;
}

const OFFLINE_FIELD_WEIGHTS: ReadonlyArray<{
  key: keyof TokenizedSearchFields;
  weight: number;
}> = [
  { key: 'title', weight: 8.0 },
  { key: 'summary', weight: 3.0 },
  { key: 'author', weight: 2.0 },
  { key: 'content', weight: 1.5 },
  { key: 'feedTitle', weight: 0.35 },
  { key: 'category', weight: 0.25 },
];

function clauseMatchesFields(
  fields: TokenizedSearchFields,
  item: FtsClauseItem,
): boolean {
  const needle = item.words.map((word) => foldSearchDiacritics(word));
  if (needle.length === 0) return true;
  if (item.target === 'title') {
    return countPhraseMatches(fields.title, needle) > 0;
  }
  if (item.target === 'author') {
    return countPhraseMatches(fields.author, needle) > 0;
  }
  if (item.target === 'content') {
    return (
      countPhraseMatches(fields.summary, needle) > 0 ||
      countPhraseMatches(fields.content, needle) > 0
    );
  }
  return OFFLINE_FIELD_WEIGHTS.some(
    ({ key }) => countPhraseMatches(fields[key], needle) > 0,
  );
}

function evaluateAndScoreOfflineFts(
  entries: readonly FtsTokenEntry[],
  fields: TokenizedSearchFields,
): { matched: boolean; lexicalScore: number } {
  if (entries.length === 0) {
    return { matched: true, lexicalScore: 0 };
  }

  for (const entry of entries) {
    if (
      entry.kind === 'term' &&
      entry.negated &&
      clauseMatchesFields(fields, entry)
    ) {
      return { matched: false, lexicalScore: 0 };
    }
  }

  const groups: FtsClauseItem[][] = [];
  let pendingOr = false;
  for (const entry of entries) {
    if (entry.kind === 'or') {
      if (groups.length > 0) pendingOr = true;
      continue;
    }
    if (entry.negated) {
      pendingOr = false;
      continue;
    }
    if (pendingOr && groups.length > 0) {
      groups[groups.length - 1].push(entry);
    } else {
      groups.push([entry]);
    }
    pendingOr = false;
  }

  for (const group of groups) {
    if (!group.some((item) => clauseMatchesFields(fields, item))) {
      return { matched: false, lexicalScore: 0 };
    }
  }

  let lexicalScore = 0;
  const seenKeys = new Set<string>();
  for (const group of groups) {
    for (const item of group) {
      const needle = item.words.map((w) => foldSearchDiacritics(w));
      const dedupeKey = `${item.target}:${needle.join(' ')}`;
      if (seenKeys.has(dedupeKey) || needle.length === 0) continue;
      seenKeys.add(dedupeKey);

      const candidateFields: ReadonlyArray<{
        key: keyof TokenizedSearchFields;
        weight: number;
      }> =
        item.target === 'title'
          ? [{ key: 'title', weight: 8.0 }]
          : item.target === 'author'
            ? [{ key: 'author', weight: 2.0 }]
            : item.target === 'content'
              ? [
                  { key: 'summary', weight: 3.0 },
                  { key: 'content', weight: 1.5 },
                ]
              : OFFLINE_FIELD_WEIGHTS;

      for (const { key, weight } of candidateFields) {
        const tf = countPhraseMatches(fields[key], needle);
        if (tf > 0) {
          lexicalScore += (tf / (tf + 1.2)) * weight * 18.0;
        }
      }
    }
  }

  return { matched: true, lexicalScore };
}

function publicationTimestamp(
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

function readOrderTimestamp(article: CachedSearchableArticle): number {
  if (typeof article.read_at === 'number' && Number.isFinite(article.read_at)) {
    return article.read_at;
  }
  if (
    typeof article.updatedAt === 'number' &&
    Number.isFinite(article.updatedAt)
  ) {
    return article.updatedAt;
  }
  if (
    typeof article.fetched_at === 'number' &&
    Number.isFinite(article.fetched_at)
  ) {
    return article.fetched_at;
  }
  if (
    typeof article.published_at === 'number' &&
    Number.isFinite(article.published_at)
  ) {
    return article.published_at;
  }
  return 0;
}

function computeOfflineRankingScore(
  article: CachedSearchableArticle,
  nowMs: number,
): number {
  if (
    typeof article.combined_score !== 'number' &&
    typeof article.heuristic_score !== 'number' &&
    typeof article.offline_rank_score === 'number' &&
    Number.isFinite(article.offline_rank_score)
  ) {
    return article.offline_rank_score;
  }

  const rawBase = article.combined_score ?? article.heuristic_score ?? 50;
  const baseScore = Math.min(100, Math.max(0, Number(rawBase)));
  const pubTs = publicationTimestamp(article);
  if (pubTs === null) {
    return baseScore;
  }
  const ageMs = nowMs - pubTs;
  const recentBoost = ageMs <= 86_400_000 ? 8 : ageMs <= 259_200_000 ? 4 : 0;
  const ageDays = Math.max(0, ageMs / 86_400_000);
  const agePenalty = Math.min(16, ageDays / 45);
  return baseScore + recentBoost - agePenalty;
}

function evaluateOfflineArticle(
  article: CachedSearchableArticle,
  parsed: ParsedSearchQuery,
  options: {
    fallbackFeed?: SearchFeedMetadata;
    feedCategoryById?: Readonly<Record<string, string>>;
  } = {},
): { matched: boolean; lexicalScore: number } {
  const { filters } = parsed;
  const { fallbackFeed, feedCategoryById } = options;

  const isRead = Boolean(article.read);
  const isSaved = Boolean(article.saved);
  const isHidden = Boolean(article.hidden);
  const isRejected = Boolean(article.rejected || article.thumbs_down);
  const isPureHideOnOpen = Boolean(
    isRead && isHidden && article.hide_on_open && !isRejected,
  );

  if (article.cleared_at != null && !isSaved) {
    return { matched: false, lexicalScore: 0 };
  }

  const rawEnabled = article.feed_enabled ?? fallbackFeed?.enabled;
  const isFeedEnabled = rawEnabled !== false && rawEnabled !== 0;

  const positiveFeeds =
    filters.feeds && filters.feeds.length > 0
      ? filters.feeds
      : filters.feed
        ? [filters.feed]
        : [];
  const positiveCategories =
    filters.categories && filters.categories.length > 0
      ? filters.categories
      : filters.category
        ? [filters.category]
        : [];

  if (
    positiveFeeds.length === 0 &&
    !filters.saved &&
    !filters.hidden &&
    !filters.rejected &&
    !isFeedEnabled
  ) {
    return { matched: false, lexicalScore: 0 };
  }

  if (!filters.hidden && !filters.rejected && !filters.saved) {
    if (isHidden && !isPureHideOnOpen) {
      return { matched: false, lexicalScore: 0 };
    }
  }

  if (filters.unread && isRead) return { matched: false, lexicalScore: 0 };
  if (filters.read && !isRead) return { matched: false, lexicalScore: 0 };
  if (filters.saved && !isSaved) return { matched: false, lexicalScore: 0 };
  if (filters.hidden && !isHidden) return { matched: false, lexicalScore: 0 };
  if (filters.rejected && !isRejected) {
    return { matched: false, lexicalScore: 0 };
  }

  if (
    positiveFeeds.length > 0 &&
    !positiveFeeds.some((f) => matchesFeedPredicate(article, f, fallbackFeed))
  ) {
    return { matched: false, lexicalScore: 0 };
  }
  if (
    filters.excludeFeeds?.some((f) =>
      matchesFeedPredicate(article, f, fallbackFeed),
    )
  ) {
    return { matched: false, lexicalScore: 0 };
  }

  const resolvedFeedTitle = (
    article.feed_title ??
    fallbackFeed?.title ??
    ''
  ).trim();
  const resolvedFeedCategory = (
    article.feed_category ??
    fallbackFeed?.category ??
    (article.feed_id ? feedCategoryById?.[article.feed_id] : '') ??
    ''
  ).trim();

  if (
    positiveCategories.length > 0 &&
    !positiveCategories.some((c) =>
      matchesCategoryPredicate(article, c, resolvedFeedCategory),
    )
  ) {
    return { matched: false, lexicalScore: 0 };
  }
  if (
    filters.excludeCategories?.some((c) =>
      matchesCategoryPredicate(article, c, resolvedFeedCategory),
    )
  ) {
    return { matched: false, lexicalScore: 0 };
  }

  const pubTs = publicationTimestamp(article);
  if (filters.before !== undefined) {
    if (pubTs === null || !(pubTs < filters.before)) {
      return { matched: false, lexicalScore: 0 };
    }
  }
  if (filters.after !== undefined) {
    if (pubTs === null || !(pubTs >= filters.after)) {
      return { matched: false, lexicalScore: 0 };
    }
  }

  const lowerUrl = (article.url || '').toLowerCase();
  if (
    filters.url?.some((sub) => !lowerUrl.includes(sub.trim().toLowerCase()))
  ) {
    return { matched: false, lexicalScore: 0 };
  }
  if (
    filters.excludeUrl?.some((sub) =>
      lowerUrl.includes(sub.trim().toLowerCase()),
    )
  ) {
    return { matched: false, lexicalScore: 0 };
  }

  if (
    filters.domain?.some((dom) => !matchesDomainHost(article.url || '', dom))
  ) {
    return { matched: false, lexicalScore: 0 };
  }
  if (
    filters.excludeDomain?.some((dom) =>
      matchesDomainHost(article.url || '', dom),
    )
  ) {
    return { matched: false, lexicalScore: 0 };
  }

  const entries = parsed.ftsEntries ?? [];
  if (entries.length === 0) {
    return { matched: true, lexicalScore: 0 };
  }

  const fields: TokenizedSearchFields = {
    title: tokenizeFoldedWords(article.title || ''),
    author: tokenizeFoldedWords(article.author || ''),
    summary: tokenizeFoldedWords(stripHtmlForSearch(article.summary)),
    content: tokenizeFoldedWords(stripHtmlForSearch(article.content)),
    feedTitle: tokenizeFoldedWords(resolvedFeedTitle),
    category: tokenizeFoldedWords(
      `${resolvedFeedCategory} ${article.categories ?? ''}`.trim(),
    ),
  };

  return evaluateAndScoreOfflineFts(entries, fields);
}

export function matchesOfflineSearchArticle(
  article: OfflineSearchableArticle,
  parsed: ParsedSearchQuery,
  feedCategoryById?: Readonly<Record<string, string>>,
): boolean {
  return evaluateOfflineArticle(article, parsed, { feedCategoryById }).matched;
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
  const usePositiveLexical = hasPositiveFts(parsed);
  const isReadOnly = Boolean(parsed.filters.read && !parsed.filters.unread);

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
    const evaluation = evaluateOfflineArticle(article, parsed, {
      fallbackFeed,
    });
    if (!evaluation.matched) continue;

    const timestamp = isReadOnly
      ? readOrderTimestamp(article)
      : (publicationTimestamp(article) ?? 0);

    let score = 0;
    if (sort === 'relevance') {
      const rankScore = computeOfflineRankingScore(article, nowMs);
      score = usePositiveLexical
        ? evaluation.lexicalScore + 0.35 * rankScore
        : rankScore;
    }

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
