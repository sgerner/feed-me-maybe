export const MAX_SEARCH_LENGTH = 500;
export const MAX_SEARCH_QUERY_LENGTH = MAX_SEARCH_LENGTH;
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
export type ExplicitSearchStateFilter = Exclude<SearchStateFilter, 'all'>;

const CANONICAL_STATE_ORDER: readonly ExplicitSearchStateFilter[] = [
  'unread',
  'saved',
  'read',
  'hidden',
  'rejected',
];

export const SEARCH_SCOPE_FILTERS = [
  { value: 'all', label: 'All fields' },
  { value: 'title', label: 'Title only' },
  { value: 'author', label: 'Author only' },
  { value: 'content', label: 'Body & summary' },
] as const;

export type SearchScopeFilter = (typeof SEARCH_SCOPE_FILTERS)[number]['value'];

export const SEARCH_DATE_PRESETS = [
  { value: '', label: 'Any time' },
  { value: '24h', label: 'Past 24 hours' },
  { value: '7d', label: 'Past 7 days' },
  { value: '30d', label: 'Past 30 days' },
] as const;

export type SearchDatePreset = (typeof SEARCH_DATE_PRESETS)[number]['value'];

export type SavedSearchQueryTarget = {
  id: string;
  query: string;
  sort: SearchSort;
};

export type SearchDslOperator =
  | 'feed'
  | 'from'
  | 'category'
  | 'before'
  | 'after'
  | 'date'
  | 'is'
  | 'title'
  | 'intitle'
  | 'author'
  | 'content'
  | 'intext'
  | 'url'
  | 'inurl'
  | 'domain';

export const KNOWN_SEARCH_OPERATORS = new Set<SearchDslOperator>([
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

export type SearchDslToken = {
  raw: string;
  start: number;
  end: number;
  negated: boolean;
  operator: SearchDslOperator | null;
  value: string;
  quoted: boolean;
};

export type FtsTokenEntry = {
  expr: string;
  term: string;
  column: 'title' | 'author' | '{summary content}' | null;
  negated: boolean;
  phrase: boolean;
  orBefore?: boolean;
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
  standaloneNegation: string | null;
  filters: SearchFilters;
  tokens: string[];
  ftsEntries: FtsTokenEntry[];
};

export type ParseSearchQueryOptions = {
  now?: number;
};

export type NormalizedFtsSearchQuery = {
  ftsQuery: string;
  standaloneNegation: string | null;
  emptyMatch: boolean;
};

export type ToolbarDerivedState = {
  stateFilter: SearchStateFilter | null;
  stateFilters: ExplicitSearchStateFilter[];
  scopeFilter: SearchScopeFilter;
  feed: string;
  feeds: string[];
  excludeFeeds: string[];
  category: string;
  datePreset: SearchDatePreset;
  activeFilterCount: number;
};

export type OperatorSuggestion = {
  label: string;
  insertText: string;
  description: string;
  replaceStart: number;
  replaceEnd: number;
};

export const OPERATOR_REFERENCE: ReadonlyArray<{
  syntax: string;
  description: string;
  example: string;
}> = [
  {
    syntax: 'title: / intitle:',
    description: 'Match words or phrases in the article title',
    example: 'title:"quantum error"',
  },
  {
    syntax: 'author:',
    description: 'Match the article byline / author',
    example: 'author:"Ada Lovelace"',
  },
  {
    syntax: 'content: / intext:',
    description: 'Match summary and full-text body',
    example: 'content:benchmark',
  },
  {
    syntax: 'feed: / from:',
    description: 'Filter by feed title, URL, or ID (supports -feed:)',
    example: 'feed:"Ars Technica"',
  },
  {
    syntax: 'domain: / url:',
    description: 'Match article or publisher domain / URL substring',
    example: 'domain:arxiv.org',
  },
  {
    syntax: 'category:',
    description: 'Match feed folder or article tags (supports -category:)',
    example: 'category:Research',
  },
  {
    syntax: 'date: / after: / before:',
    description:
      'Filter by relative duration (24h, 7d, 30d, P1W) or YYYY-MM-DD',
    example: 'after:7d',
  },
  {
    syntax: 'is:',
    description: 'Filter state: unread, read, saved, hidden, rejected',
    example: 'is:unread',
  },
  {
    syntax: '-term / NOT / OR / "..."',
    description: 'Exclude terms/operators, boolean OR, or exact phrases',
    example: '"open weights" OR mistral -hype',
  },
];

export class SearchQueryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SearchQueryError';
  }
}

const VALID_SINGLE_STATES = new Set<ExplicitSearchStateFilter>(
  CANONICAL_STATE_ORDER,
);
const EXPLICIT_STATE_VALUE_PATTERN =
  /^(?:unread|saved|read|hidden|rejected)(?:,(?:unread|saved|read|hidden|rejected))*$/i;

const MS_PER_HOUR = 60 * 60 * 1000;
const MS_PER_DAY = 24 * MS_PER_HOUR;

function isKnownOperator(name: string): name is SearchDslOperator {
  return KNOWN_SEARCH_OPERATORS.has(name.toLowerCase() as SearchDslOperator);
}

function isQuotedToken(token: string): boolean {
  return token.length >= 2 && token.startsWith('"') && token.endsWith('"');
}

function unquoteSearchValue(value: string): string {
  const trimmed = value.trim();
  if (isQuotedToken(trimmed)) {
    return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/""/g, '"');
  }
  return trimmed;
}

export function formatSearchTokenValue(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return '';
  if (/[\s"]/.test(trimmed)) {
    return `"${trimmed.replace(/"/g, '""')}"`;
  }
  return trimmed;
}

export function tokenizeSearchInput(raw: string): string[] {
  return raw.trim().match(/(?:[^\s"]+|"[^"]*")+/g) || [];
}

/**
 * Quote-aware tokenizer for the unified search DSL.
 * Handles `operator:"quoted phrase"`, `-"excluded phrase"`, `NOT operator:value`,
 * `""` or `\"` escaped quotes inside phrases, and preserves exact character offsets.
 */
export function tokenizeSearchQuery(rawQuery: string): SearchDslToken[] {
  const rawTokens: Array<{ text: string; start: number; end: number }> = [];
  let i = 0;
  const len = rawQuery.length;

  while (i < len) {
    while (i < len && /\s/.test(rawQuery[i])) i += 1;
    if (i >= len) break;

    const start = i;
    let inQuotes = false;
    while (i < len) {
      const ch = rawQuery[i];
      if (ch === '"') {
        if (inQuotes && i + 1 < len && rawQuery[i + 1] === '"') {
          i += 2;
          continue;
        }
        inQuotes = !inQuotes;
        i += 1;
        continue;
      }
      if (ch === '\\' && inQuotes && i + 1 < len && rawQuery[i + 1] === '"') {
        i += 2;
        continue;
      }
      if (!inQuotes && /\s/.test(ch)) {
        break;
      }
      i += 1;
    }

    rawTokens.push({
      text: rawQuery.slice(start, i),
      start,
      end: i,
    });
  }

  const tokens: SearchDslToken[] = [];
  for (let idx = 0; idx < rawTokens.length; idx += 1) {
    const current = rawTokens[idx];
    if (
      current.text === 'NOT' &&
      idx + 1 < rawTokens.length &&
      rawTokens[idx + 1].text !== 'OR' &&
      rawTokens[idx + 1].text !== 'NOT'
    ) {
      const next = rawTokens[idx + 1];
      idx += 1;
      tokens.push(
        parseSingleRawToken(
          `${current.text} ${next.text}`,
          next.text,
          current.start,
          next.end,
          true,
        ),
      );
      continue;
    }

    tokens.push(
      parseSingleRawToken(
        current.text,
        current.text,
        current.start,
        current.end,
        false,
      ),
    );
  }

  return tokens;
}

function parseSingleRawToken(
  fullRaw: string,
  bodyRaw: string,
  start: number,
  end: number,
  explicitNot: boolean,
): SearchDslToken {
  let working = bodyRaw;
  let negated = explicitNot;

  if (
    !negated &&
    working.startsWith('-') &&
    working.length > 1 &&
    !/^-\d/.test(working)
  ) {
    negated = true;
    working = working.slice(1);
  }

  if (isQuotedToken(working)) {
    return {
      raw: fullRaw,
      start,
      end,
      negated,
      operator: null,
      value: unquoteSearchValue(working),
      quoted: true,
    };
  }

  const colonIdx = working.indexOf(':');
  if (colonIdx > 0) {
    const candidateOp = working.slice(0, colonIdx).toLowerCase();
    if (isKnownOperator(candidateOp)) {
      const rawVal = working.slice(colonIdx + 1);
      const quoted = isQuotedToken(rawVal);
      return {
        raw: fullRaw,
        start,
        end,
        negated,
        operator: candidateOp,
        value: unquoteSearchValue(rawVal),
        quoted,
      };
    }
  }

  return {
    raw: fullRaw,
    start,
    end,
    negated,
    operator: null,
    value: unquoteSearchValue(working),
    quoted: false,
  };
}

function parseRelativeDurationMs(value: string): number | null {
  const shortMatch = value
    .trim()
    .match(/^(\d{1,4})\s*(h|hr|hrs|d|day|days|w|wk|wks|m|mo|mos|y|yr|yrs)$/i);
  if (shortMatch) {
    const count = Number(shortMatch[1]);
    if (!Number.isFinite(count) || count <= 0) return null;
    const unit = shortMatch[2].toLowerCase();
    if (unit.startsWith('h')) return count * MS_PER_HOUR;
    if (unit.startsWith('d')) return count * MS_PER_DAY;
    if (unit.startsWith('w')) return count * 7 * MS_PER_DAY;
    if (unit.startsWith('m')) return count * 30 * MS_PER_DAY;
    if (unit.startsWith('y')) return count * 365 * MS_PER_DAY;
  }

  const isoDurationMatch = value
    .trim()
    .match(
      /^P(?:(\d{1,4})Y)?(?:(\d{1,4})M)?(?:(\d{1,4})W)?(?:(\d{1,4})D)?(?:T(?:(\d{1,4})H)?(?:(\d{1,4})M)?)?$/i,
    );
  if (isoDurationMatch) {
    const [, years, months, weeks, days, hours, minutes] = isoDurationMatch;
    if (!years && !months && !weeks && !days && !hours && !minutes) {
      return null;
    }
    let total = 0;
    if (years) total += Number(years) * 365 * MS_PER_DAY;
    if (months) total += Number(months) * 30 * MS_PER_DAY;
    if (weeks) total += Number(weeks) * 7 * MS_PER_DAY;
    if (days) total += Number(days) * MS_PER_DAY;
    if (hours) total += Number(hours) * MS_PER_HOUR;
    if (minutes) total += Number(minutes) * 60 * 1000;
    return total > 0 ? total : null;
  }

  return null;
}

function parseCalendarDayUtc(
  value: string,
): { startMs: number; endExclusiveMs: number } | null {
  const match = value.trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const startMs = Date.UTC(year, month - 1, day, 0, 0, 0, 0);
  const check = new Date(startMs);
  if (
    !Number.isFinite(startMs) ||
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return null;
  }
  return { startMs, endExclusiveMs: startMs + MS_PER_DAY };
}

function parseAbsoluteTimestamp(value: string): number | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const calendar = parseCalendarDayUtc(trimmed);
  if (calendar) return calendar.startMs;
  if (!/^\d{4}-\d{2}-\d{2}T/.test(trimmed)) return null;
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

export function parseDateFilterValue(
  rawValue: string,
  operator: 'before' | 'after' | 'date',
  now = Date.now(),
): { after?: number; before?: number } {
  const normalized = unquoteSearchValue(rawValue).trim();
  if (!normalized) {
    throw new SearchQueryError(`${operator} requires a value`);
  }

  const lower = normalized.toLowerCase();
  if (lower === 'today') {
    const d = new Date(now);
    const startOfTodayUtc = Date.UTC(
      d.getUTCFullYear(),
      d.getUTCMonth(),
      d.getUTCDate(),
    );
    if (operator === 'before') return { before: startOfTodayUtc };
    return { after: startOfTodayUtc };
  }
  if (lower === 'yesterday') {
    const d = new Date(now);
    const startOfTodayUtc = Date.UTC(
      d.getUTCFullYear(),
      d.getUTCMonth(),
      d.getUTCDate(),
    );
    const startOfYesterdayUtc = startOfTodayUtc - MS_PER_DAY;
    if (operator === 'before') return { before: startOfYesterdayUtc };
    if (operator === 'after') return { after: startOfYesterdayUtc };
    return { after: startOfYesterdayUtc, before: startOfTodayUtc };
  }

  if (operator === 'date' && normalized.includes('/')) {
    const [rawStart, rawEnd] = normalized.split('/', 2);
    const result: { after?: number; before?: number } = {};
    if (rawStart.trim()) {
      const rel = parseRelativeDurationMs(rawStart.trim());
      if (rel !== null) {
        result.after = now - rel;
      } else {
        const ts = parseAbsoluteTimestamp(rawStart.trim());
        if (ts === null) {
          throw new SearchQueryError(
            'date range start must be YYYY-MM-DD, ISO datetime, or duration (e.g. P1W/)',
          );
        }
        result.after = ts;
      }
    }
    if (rawEnd !== undefined && rawEnd.trim()) {
      const endCalendar = parseCalendarDayUtc(rawEnd.trim());
      if (endCalendar) {
        result.before = endCalendar.endExclusiveMs;
      } else {
        const rel = parseRelativeDurationMs(rawEnd.trim());
        if (rel !== null) {
          result.before = now - rel;
        } else {
          const ts = parseAbsoluteTimestamp(rawEnd.trim());
          if (ts === null) {
            throw new SearchQueryError(
              'date range end must be YYYY-MM-DD, ISO datetime, or duration',
            );
          }
          result.before = ts;
        }
      }
    }
    if (result.after === undefined && result.before === undefined) {
      throw new SearchQueryError('date range requires at least one bound');
    }
    return result;
  }

  const relativeMs = parseRelativeDurationMs(normalized);
  if (relativeMs !== null) {
    const threshold = now - relativeMs;
    if (operator === 'before') return { before: threshold };
    return { after: threshold };
  }

  const calendar = parseCalendarDayUtc(normalized);
  if (calendar) {
    if (operator === 'before') return { before: calendar.startMs };
    if (operator === 'after') return { after: calendar.startMs };
    return { after: calendar.startMs, before: calendar.endExclusiveMs };
  }

  const timestamp = parseAbsoluteTimestamp(normalized);
  if (timestamp !== null) {
    if (operator === 'before') return { before: timestamp };
    return { after: timestamp };
  }

  throw new SearchQueryError(
    `${operator} must be YYYY-MM-DD, ISO datetime, or relative duration (e.g. 24h, 7d, 30d, P1W)`,
  );
}

export function parseDate(
  value: string,
  operator: 'before' | 'after' | 'date' = 'after',
  now = Date.now(),
): number {
  const parsed = parseDateFilterValue(value, operator, now);
  if (operator === 'before') {
    if (parsed.before !== undefined) return parsed.before;
    if (parsed.after !== undefined) return parsed.after;
  } else {
    if (parsed.after !== undefined) return parsed.after;
    if (parsed.before !== undefined) return parsed.before;
  }
  throw new SearchQueryError(
    `${operator} must be YYYY-MM-DD, ISO datetime, or relative duration (e.g. 24h, 7d, 30d, P1W)`,
  );
}

export function normalizeDomainFilter(raw: string): string {
  let cleaned = unquoteSearchValue(raw).trim().toLowerCase();
  cleaned = cleaned.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
  cleaned = cleaned.replace(/^www\./, '');
  const slashIdx = cleaned.indexOf('/');
  if (slashIdx >= 0) cleaned = cleaned.slice(0, slashIdx);
  const portIdx = cleaned.indexOf(':');
  if (portIdx >= 0) cleaned = cleaned.slice(0, portIdx);
  return cleaned.replace(/^\.+|\.+$/g, '');
}

function normalizePhraseWords(raw: string): string[] {
  return unquoteSearchValue(raw)
    .replace(/[^\p{L}\p{N}_-]+/gu, ' ')
    .trim()
    .split(/\s+/)
    .filter((word) => /[\p{L}\p{N}]/u.test(word));
}

function normalizeFtsPhrase(
  raw: string,
): { expr: string; term: string } | null {
  const words = normalizePhraseWords(raw);
  if (words.length === 0) return null;
  const term = words.join(' ');
  return {
    expr: `"${term.replace(/"/g, '""')}"`,
    term,
  };
}

function buildFtsColumnExpr(
  column: 'title' | 'author' | '{summary content}' | null,
  rawValue: string,
  quoted: boolean,
): { expr: string; term: string; phrase: boolean } | null {
  const normalized = normalizeFtsPhrase(rawValue);
  if (!normalized) return null;
  const phrase = quoted || /\s/.test(normalized.term);
  return {
    expr: column ? `${column} : ${normalized.expr}` : normalized.expr,
    term: normalized.term,
    phrase,
  };
}

function pushUniqueValue(
  target: string[] | undefined,
  value: string,
): string[] {
  const list = target ?? [];
  if (!list.includes(value)) list.push(value);
  return list;
}

function compileFtsEntries(entries: readonly FtsTokenEntry[]): string {
  const positiveParts: string[] = [];
  const negatedExprs: string[] = [];

  for (const entry of entries) {
    if (entry.negated) {
      negatedExprs.push(entry.expr);
      continue;
    }
    if (entry.orBefore && positiveParts.length > 0) {
      positiveParts.push('OR', entry.expr);
    } else {
      positiveParts.push(entry.expr);
    }
  }

  const positiveExpr = positiveParts.join(' ');
  const negationExpr = negatedExprs.map((expr) => `NOT ${expr}`).join(' ');
  if (!positiveExpr) return negationExpr;
  if (!negationExpr) return positiveExpr;
  const wrappedPositive = positiveParts.includes('OR')
    ? `(${positiveExpr})`
    : positiveExpr;
  return `${wrappedPositive} ${negationExpr}`;
}

/**
 * Quote-aware extraction of standalone FTS5 negations (`NOT ...` with no positive terms).
 * Preserves literal `NOT` words inside quoted phrases such as `NOT "do NOT merge"`.
 */
export function extractStandaloneNegationFromFts(
  ftsText: string,
): string | null {
  const trimmed = ftsText.trim();
  if (!trimmed.startsWith('NOT ')) return null;

  const remainder = trimmed.slice(4);
  const clauses: string[] = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < remainder.length; i += 1) {
    const ch = remainder[i];
    if (ch === '"') {
      if (inQuotes && remainder[i + 1] === '"') {
        current += '""';
        i += 1;
        continue;
      }
      inQuotes = !inQuotes;
      current += ch;
      continue;
    }
    if (!inQuotes && remainder.slice(i, i + 5) === ' NOT ') {
      if (current.trim()) clauses.push(current.trim());
      current = '';
      i += 4;
      continue;
    }
    current += ch;
  }
  if (current.trim()) clauses.push(current.trim());
  if (clauses.length === 0) return null;
  if (clauses.length === 1) {
    const single = clauses[0];
    return single.includes(' : ') ? `(${single})` : single;
  }
  return clauses.map((clause) => `(${clause})`).join(' OR ');
}

export const extractStandaloneNegation = extractStandaloneNegationFromFts;

export function normalizeFtsSearchQuery(
  rawQuery: string,
): NormalizedFtsSearchQuery | null {
  const query = rawQuery.trim();
  if (!query) return null;
  if (query.length > MAX_SEARCH_QUERY_LENGTH) {
    throw new SearchQueryError(
      `Search queries are limited to ${MAX_SEARCH_QUERY_LENGTH} characters`,
    );
  }

  const rawTokens = tokenizeSearchQuery(query);
  const entries: FtsTokenEntry[] = [];
  let pendingOr = false;

  for (const token of rawTokens) {
    if (
      !token.quoted &&
      !token.operator &&
      !token.negated &&
      token.raw.toUpperCase() === 'OR'
    ) {
      if (entries.some((entry) => !entry.negated)) {
        pendingOr = true;
      }
      continue;
    }

    const sourceText = token.operator
      ? `${token.operator} ${token.value}`
      : token.value;
    const built = buildFtsColumnExpr(null, sourceText, token.quoted);
    if (!built) {
      pendingOr = false;
      continue;
    }
    entries.push({
      expr: built.expr,
      term: built.term,
      column: null,
      negated: token.negated,
      phrase: built.phrase,
      orBefore: !token.negated && pendingOr,
    });
    pendingOr = false;
  }

  const ftsQuery = compileFtsEntries(entries);
  if (!ftsQuery) {
    return { ftsQuery: '', standaloneNegation: null, emptyMatch: true };
  }
  return {
    ftsQuery,
    standaloneNegation: extractStandaloneNegationFromFts(ftsQuery),
    emptyMatch: false,
  };
}

export function parseSearchQuery(
  rawQuery: string,
  options: ParseSearchQueryOptions = {},
): ParsedSearchQuery {
  const query = rawQuery.trim();
  if (query.length > MAX_SEARCH_QUERY_LENGTH) {
    throw new SearchQueryError(
      `Search queries are limited to ${MAX_SEARCH_QUERY_LENGTH} characters`,
    );
  }

  const now = options.now ?? Date.now();
  const filters: SearchFilters = {};
  const dslTokens = tokenizeSearchQuery(query);
  const ftsEntries: FtsTokenEntry[] = [];
  let positiveFeeds: string[] = [];
  let positiveCategories: string[] = [];
  let sawExplicitNoopFilter = false;
  let pendingOr = false;

  for (const token of dslTokens) {
    if (!token.operator) {
      if (!token.quoted && !token.negated && token.raw.toUpperCase() === 'OR') {
        if (ftsEntries.some((entry) => !entry.negated)) {
          pendingOr = true;
        }
        continue;
      }

      const built = buildFtsColumnExpr(null, token.value, token.quoted);
      if (built) {
        ftsEntries.push({
          expr: built.expr,
          term: built.term,
          column: null,
          negated: token.negated,
          phrase: built.phrase,
          orBefore: !token.negated && pendingOr,
        });
      }
      pendingOr = false;
      continue;
    }

    const name = token.operator;
    const value = token.value.trim();
    if (!value) {
      throw new SearchQueryError(`${name} requires a value`);
    }

    switch (name) {
      case 'feed':
      case 'from':
        if (token.negated) {
          filters.excludeFeeds = pushUniqueValue(filters.excludeFeeds, value);
        } else {
          filters.feed = value;
          positiveFeeds = pushUniqueValue(positiveFeeds, value);
          if (positiveFeeds.length > 1) {
            filters.feeds = positiveFeeds;
          }
        }
        pendingOr = false;
        break;

      case 'category':
        if (token.negated) {
          filters.excludeCategories = pushUniqueValue(
            filters.excludeCategories,
            value,
          );
        } else {
          filters.category = value;
          positiveCategories = pushUniqueValue(positiveCategories, value);
          if (positiveCategories.length > 1) {
            filters.categories = positiveCategories;
          }
        }
        pendingOr = false;
        break;

      case 'title':
      case 'intitle': {
        const built = buildFtsColumnExpr('title', value, token.quoted);
        if (!built) {
          throw new SearchQueryError(`${name} requires a searchable term`);
        }
        if (token.negated) {
          filters.excludeTitle = pushUniqueValue(
            filters.excludeTitle,
            built.term,
          );
        } else {
          filters.title = pushUniqueValue(filters.title, built.term);
        }
        ftsEntries.push({
          expr: built.expr,
          term: built.term,
          column: 'title',
          negated: token.negated,
          phrase: built.phrase,
          orBefore: !token.negated && pendingOr,
        });
        pendingOr = false;
        break;
      }

      case 'author': {
        const built = buildFtsColumnExpr('author', value, token.quoted);
        if (!built) {
          throw new SearchQueryError('author requires a searchable term');
        }
        if (token.negated) {
          filters.excludeAuthor = pushUniqueValue(
            filters.excludeAuthor,
            built.term,
          );
        } else {
          filters.author = pushUniqueValue(filters.author, built.term);
        }
        ftsEntries.push({
          expr: built.expr,
          term: built.term,
          column: 'author',
          negated: token.negated,
          phrase: built.phrase,
          orBefore: !token.negated && pendingOr,
        });
        pendingOr = false;
        break;
      }

      case 'content':
      case 'intext': {
        const built = buildFtsColumnExpr(
          '{summary content}',
          value,
          token.quoted,
        );
        if (!built) {
          throw new SearchQueryError(`${name} requires a searchable term`);
        }
        if (token.negated) {
          filters.excludeContent = pushUniqueValue(
            filters.excludeContent,
            built.term,
          );
        } else {
          filters.content = pushUniqueValue(filters.content, built.term);
        }
        ftsEntries.push({
          expr: built.expr,
          term: built.term,
          column: '{summary content}',
          negated: token.negated,
          phrase: built.phrase,
          orBefore: !token.negated && pendingOr,
        });
        pendingOr = false;
        break;
      }

      case 'url':
      case 'inurl':
        if (token.negated) {
          filters.excludeUrl = pushUniqueValue(
            filters.excludeUrl,
            value.toLowerCase(),
          );
        } else {
          filters.url = pushUniqueValue(filters.url, value.toLowerCase());
        }
        pendingOr = false;
        break;

      case 'domain': {
        const domain = normalizeDomainFilter(value);
        if (!domain) {
          throw new SearchQueryError('domain requires a hostname');
        }
        if (token.negated) {
          filters.excludeDomain = pushUniqueValue(
            filters.excludeDomain,
            domain,
          );
        } else {
          filters.domain = pushUniqueValue(filters.domain, domain);
        }
        pendingOr = false;
        break;
      }

      case 'before':
      case 'after':
      case 'date': {
        if (token.negated) {
          throw new SearchQueryError(
            `Negated date filters (-${name}:) are not supported`,
          );
        }
        const parsedRange = parseDateFilterValue(value, name, now);
        if (parsedRange.after !== undefined) {
          filters.after =
            filters.after !== undefined
              ? Math.max(filters.after, parsedRange.after)
              : parsedRange.after;
        }
        if (parsedRange.before !== undefined) {
          filters.before =
            filters.before !== undefined
              ? Math.min(filters.before, parsedRange.before)
              : parsedRange.before;
        }
        pendingOr = false;
        break;
      }

      case 'is': {
        const rawParts = value
          .toLowerCase()
          .split(',')
          .map((item) => item.trim());
        const states = rawParts.filter(Boolean);
        if (states.length === 0 || states.length !== rawParts.length) {
          throw new SearchQueryError('is requires a value');
        }
        for (const state of states) {
          if (!VALID_SINGLE_STATES.has(state as ExplicitSearchStateFilter)) {
            throw new SearchQueryError(`Unsupported is:${state} filter`);
          }
          if (token.negated) {
            if (state === 'read') {
              filters.unread = true;
              delete filters.read;
            } else if (state === 'unread') {
              filters.read = true;
              delete filters.unread;
            } else if (state === 'hidden') {
              // Default visibility already excludes hidden items unless is:hidden is passed.
              delete filters.hidden;
              sawExplicitNoopFilter = true;
            } else {
              throw new SearchQueryError(
                `Negated state filter -is:${state} is not supported`,
              );
            }
          } else {
            filters[state as ExplicitSearchStateFilter] = true;
          }
        }
        pendingOr = false;
        break;
      }
    }
  }

  const compiledText = compileFtsEntries(ftsEntries);
  if (
    query &&
    !compiledText &&
    !hasAnyFilter(filters) &&
    !sawExplicitNoopFilter
  ) {
    throw new SearchQueryError('Enter a search word or supported filter.');
  }
  return {
    text: compiledText,
    standaloneNegation: extractStandaloneNegationFromFts(compiledText),
    filters,
    tokens: dslTokens.map((token) => token.raw),
    ftsEntries,
  };
}

export function hasAnyFilter(filters: SearchFilters): boolean {
  return Boolean(
    filters.feed ||
    filters.feeds?.length ||
    filters.excludeFeeds?.length ||
    filters.category ||
    filters.categories?.length ||
    filters.excludeCategories?.length ||
    filters.title?.length ||
    filters.excludeTitle?.length ||
    filters.author?.length ||
    filters.excludeAuthor?.length ||
    filters.content?.length ||
    filters.excludeContent?.length ||
    filters.url?.length ||
    filters.excludeUrl?.length ||
    filters.domain?.length ||
    filters.excludeDomain?.length ||
    filters.before !== undefined ||
    filters.after !== undefined ||
    filters.unread !== undefined ||
    filters.read !== undefined ||
    filters.saved !== undefined ||
    filters.hidden !== undefined ||
    filters.rejected !== undefined,
  );
}

export function hasSearchCriteria(parsed: ParsedSearchQuery): boolean {
  return Boolean(parsed.text) || hasAnyFilter(parsed.filters);
}

export function hasSearchCriteriaInQuery(
  rawQuery: string,
  now?: number,
): boolean {
  const trimmed = rawQuery.trim();
  if (!trimmed) return false;
  try {
    return hasSearchCriteria(parseSearchQuery(trimmed, { now }));
  } catch {
    return false;
  }
}

export function hasPositiveSearchTerms(
  rawQueryOrParsed: string | ParsedSearchQuery,
): boolean {
  if (typeof rawQueryOrParsed !== 'string') {
    return rawQueryOrParsed.ftsEntries.some((entry) => !entry.negated);
  }
  const trimmed = rawQueryOrParsed.trim();
  if (!trimmed) return false;
  try {
    return parseSearchQuery(trimmed).ftsEntries.some((entry) => !entry.negated);
  } catch {
    const tokens = tokenizeSearchQuery(trimmed);
    return tokens.some((token) => {
      if (token.negated) return false;
      if (!token.operator) {
        if (!token.quoted && token.raw.toUpperCase() === 'OR') return false;
        return /[\p{L}\p{N}]/u.test(token.value);
      }
      if (
        token.operator === 'title' ||
        token.operator === 'intitle' ||
        token.operator === 'author' ||
        token.operator === 'content' ||
        token.operator === 'intext'
      ) {
        return /[\p{L}\p{N}]/u.test(token.value);
      }
      return false;
    });
  }
}

export function resolveSearchSort(
  parsed: ParsedSearchQuery,
  requestedSort?: string | null,
): SearchSort {
  if (
    requestedSort !== undefined &&
    requestedSort !== null &&
    requestedSort !== 'relevance' &&
    requestedSort !== 'recent'
  ) {
    throw new SearchQueryError('sort must be recent or relevance');
  }
  if (!hasSearchCriteria(parsed)) {
    return 'recent';
  }
  return requestedSort === 'recent' ? 'recent' : 'relevance';
}

export function resolveClientSearchSort(
  rawQuery: string,
  rawSort?: string | null,
): SearchSort {
  if (!hasSearchCriteriaInQuery(rawQuery)) {
    return 'recent';
  }
  return rawSort === 'recent' ? 'recent' : 'relevance';
}

export const resolveEffectiveSearchSort = resolveClientSearchSort;

const NON_TEXT_FILTER_OPERATORS = new Set([
  'feed',
  'from',
  'category',
  'before',
  'after',
  'date',
  'is',
  'url',
  'inurl',
  'domain',
]);

export function extractTextTermsFromTokens(tokens: string[]): string[] {
  const terms: string[] = [];
  for (const token of tokens) {
    const isNotPrefix = token.startsWith('NOT ') && token.length > 4;
    const body = isNotPrefix
      ? token.slice(4).trim()
      : token.startsWith('-') && token.length > 1
        ? token.slice(1)
        : token;
    const negPrefix =
      isNotPrefix || (token.startsWith('-') && token.length > 1) ? '-' : '';
    const colonIdx = body.indexOf(':');
    if (colonIdx > 0) {
      const op = body.slice(0, colonIdx).toLowerCase();
      if (NON_TEXT_FILTER_OPERATORS.has(op)) {
        continue;
      }
      if (isKnownOperator(op)) {
        const val = body.slice(colonIdx + 1).trim();
        if (val) terms.push(`${negPrefix}${val}`);
        continue;
      }
    }
    terms.push(token);
  }
  return terms;
}

export function matchesOfflineTextQuery(
  tokens: string[],
  rawHaystack: string,
): boolean {
  const terms = extractTextTermsFromTokens(tokens);
  if (terms.length === 0) return true;

  const normalizedHaystack = stripOfflineHtmlAndFold(rawHaystack)
    .replace(/[^\p{L}\p{N}_-]+/gu, ' ')
    .toLowerCase()
    .trim()
    .replace(/\s+/g, ' ');
  const haystackPadded = ` ${normalizedHaystack} `;

  const offlinePhraseWords = (raw: string): string[] =>
    normalizePhraseWords(stripOfflineHtmlAndFold(unquoteSearchValue(raw)));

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
    if (token.startsWith('NOT ') && token.length > 4) {
      const stripped = token.slice(4).trim();
      if (offlinePhraseWords(stripped).length > 0) {
        negatedPhrases.push(stripped);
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

export function extractSearchStateFilters(
  rawQuery: string,
): ExplicitSearchStateFilter[] {
  const tokens = tokenizeSearchQuery(rawQuery);
  const found = new Set<ExplicitSearchStateFilter>();

  for (const token of tokens) {
    if (token.operator !== 'is' || token.negated) continue;
    const rawVal = token.value.trim();
    if (!EXPLICIT_STATE_VALUE_PATTERN.test(rawVal)) continue;
    for (const part of rawVal.toLowerCase().split(',')) {
      const state = part.trim() as ExplicitSearchStateFilter;
      if (VALID_SINGLE_STATES.has(state)) {
        found.add(state);
      }
    }
  }

  return CANONICAL_STATE_ORDER.filter((state) => found.has(state));
}

export function hasExplicitStateFilter(rawQuery: string): boolean {
  return extractSearchStateFilters(rawQuery).length > 0;
}

export function isReadOnlySearchQuery(rawQuery: string): boolean {
  const trimmed = rawQuery.trim();
  if (!trimmed) return false;
  try {
    const parsed = parseSearchQuery(trimmed);
    return parsed.filters.read === true && !parsed.filters.unread;
  } catch {
    const states = extractSearchStateFilters(trimmed);
    return states.includes('read') && !states.includes('unread');
  }
}

export function stripSearchStateFilters(rawQuery: string): string {
  const tokens = tokenizeSearchQuery(rawQuery);
  return tokens
    .filter(
      (token) =>
        !(
          token.operator === 'is' &&
          !token.negated &&
          EXPLICIT_STATE_VALUE_PATTERN.test(token.value.trim())
        ),
    )
    .map((token) => token.raw)
    .join(' ')
    .trim();
}

export const stripStateFilterTokens = stripSearchStateFilters;

export function stripUnquotedStateOperators(rawQuery: string): string {
  return tokenizeSearchQuery(rawQuery)
    .filter((token) => !(token.operator === 'is' && !token.negated))
    .map((token) => token.raw)
    .join(' ')
    .trim();
}

export function splitSearchStateFilters(rawQuery: string): {
  textQuery: string;
  activeFilter: SearchStateFilter | null;
  stateFilters: ExplicitSearchStateFilter[];
  valid: boolean;
} {
  const trimmed = rawQuery.trim();
  if (!trimmed) {
    return {
      textQuery: '',
      activeFilter: 'all',
      stateFilters: [],
      valid: true,
    };
  }

  const tokens = tokenizeSearchQuery(trimmed);
  for (const token of tokens) {
    if (token.operator !== 'is') continue;
    const rawVal = token.value.trim();
    if (!rawVal || !EXPLICIT_STATE_VALUE_PATTERN.test(rawVal)) {
      return {
        textQuery: trimmed,
        activeFilter: 'all',
        stateFilters: [],
        valid: false,
      };
    }
  }

  const stateFilters = extractSearchStateFilters(trimmed);
  if (stateFilters.length === 0) {
    return {
      textQuery: trimmed,
      activeFilter: 'all',
      stateFilters: [],
      valid: true,
    };
  }
  if (stateFilters.length === 1) {
    return {
      textQuery: stripSearchStateFilters(trimmed),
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

export function splitPrimaryStateFilter(rawQuery: string): {
  textQuery: string;
  primaryFilter: SearchStateFilter;
} {
  const tokens = tokenizeSearchQuery(rawQuery);
  const remaining: string[] = [];
  let primaryFilter: SearchStateFilter | null = null;

  for (const token of tokens) {
    if (token.operator === 'is' && !token.negated) {
      const rawVal = token.value.trim();
      if (EXPLICIT_STATE_VALUE_PATTERN.test(rawVal)) {
        if (primaryFilter === null) {
          const firstState = rawVal
            .toLowerCase()
            .split(',')
            .map((part) => part.trim())
            .find((part) =>
              VALID_SINGLE_STATES.has(part as ExplicitSearchStateFilter),
            ) as SearchStateFilter | undefined;
          if (firstState) {
            primaryFilter = firstState;
          }
        }
        continue;
      }
    }
    remaining.push(token.raw);
  }

  return {
    textQuery: remaining.join(' ').trim(),
    primaryFilter: primaryFilter ?? 'all',
  };
}

export function canonicalizeSearchQuery(rawQuery: string): string {
  const stateFilters = extractSearchStateFilters(rawQuery);
  const stripped = stripSearchStateFilters(rawQuery);
  const stateOperators = stateFilters.map((state) => `is:${state}`);
  return [stripped, ...stateOperators].filter(Boolean).join(' ').trim();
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
  const stripped = stripSearchStateFilters(trimmed);
  return [stripped, operator].filter(Boolean).join(' ').trim();
}

export function buildPinnedSearchQuery(rawQuery: string): string {
  const trimmed = rawQuery.trim();
  if (!trimmed) return '';
  if (
    hasExplicitStateFilter(trimmed) ||
    tokenizeSearchQuery(trimmed).some((token) => token.operator === 'is')
  ) {
    return trimmed;
  }
  return buildSearchQuery(trimmed, 'unread');
}

export function buildPinnedSearchHref(search: {
  query: string;
  sort: SearchSort;
}): string {
  const params = new URLSearchParams();
  const pinnedQuery = buildPinnedSearchQuery(search.query);
  params.set('q', pinnedQuery);
  params.set('sort', resolveClientSearchSort(pinnedQuery, search.sort));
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
  return `category:${formatSearchTokenValue(trimmed)}`;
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
  options: {
    unreadOnly?: boolean;
    savedOnly?: boolean;
    historyOnly?: boolean;
    removeOnUnsave?: boolean;
    removeOnRestore?: boolean;
    keepHiddenCards?: boolean;
  },
): boolean {
  if (action === 'unsave' && options.removeOnUnsave) {
    return true;
  }
  if (
    (action === 'restore' || action === 'unhide' || action === 'boost') &&
    options.removeOnRestore
  ) {
    return true;
  }
  if (options.savedOnly) {
    return action === 'unsave';
  }
  if (options.historyOnly && action === 'unread') {
    return true;
  }
  if (action === 'hide' || action === 'thumbs_down') {
    return !options.keepHiddenCards;
  }
  return Boolean(options.unreadOnly && action === 'read');
}

export function shouldRemoveOfflineUpdatedArticle(
  updated: {
    read?: boolean | null;
    saved?: boolean | null;
    hidden?: boolean | null;
    hide_on_open?: boolean | null;
    hide_reason?: string | null;
    thumbs_down?: boolean | null;
    rejected?: boolean | null;
    cleared_at?: number | null;
  },
  options: {
    unreadOnly?: boolean;
    savedOnly?: boolean;
    historyOnly?: boolean;
    removeOnUnsave?: boolean;
    removeOnRestore?: boolean;
    keepHiddenCards?: boolean;
    wasHiddenOrRejected?: boolean;
  },
): boolean {
  if (options.removeOnUnsave && updated.saved === false) {
    return true;
  }
  if (
    options.removeOnRestore &&
    options.wasHiddenOrRejected !== false &&
    updated.hidden !== true &&
    updated.thumbs_down !== true &&
    updated.rejected !== true
  ) {
    return true;
  }
  if (options.savedOnly) {
    return updated.saved === false;
  }
  if (options.historyOnly) {
    if (updated.read !== true || Boolean(updated.cleared_at)) {
      return true;
    }
    if (updated.thumbs_down || updated.rejected) {
      return true;
    }
    if (
      updated.hidden &&
      !updated.hide_on_open &&
      updated.hide_reason !== 'hide_on_open'
    ) {
      return true;
    }
    return false;
  }
  if (
    !options.keepHiddenCards &&
    (updated.hidden || updated.thumbs_down || updated.rejected)
  ) {
    return true;
  }
  return Boolean(options.unreadOnly && updated.read);
}

export function deriveToolbarStateFromQuery(
  rawQuery: string,
): ToolbarDerivedState {
  const tokens = tokenizeSearchQuery(rawQuery);
  const stateFilters = extractSearchStateFilters(rawQuery);
  const stateFilter: SearchStateFilter | null =
    stateFilters.length === 0
      ? 'all'
      : stateFilters.length === 1
        ? stateFilters[0]
        : null;

  const feeds: string[] = [];
  const excludeFeeds: string[] = [];
  let category = '';
  let datePreset: SearchDatePreset = '';
  let hasDateFilter = false;
  let hasUrlOrDomainFilter = false;
  let hasNegatedFilter = false;

  const positiveScopes = new Set<'title' | 'author' | 'content' | 'unscoped'>();

  for (const token of tokens) {
    if (!token.operator) {
      if (!token.negated && token.raw.toUpperCase() !== 'OR') {
        positiveScopes.add('unscoped');
      }
      if (token.negated) hasNegatedFilter = true;
      continue;
    }

    const op = token.operator;
    const val = token.value.trim();
    if (!val) continue;

    if (op === 'feed' || op === 'from') {
      if (token.negated) {
        if (!excludeFeeds.includes(val)) excludeFeeds.push(val);
        hasNegatedFilter = true;
      } else if (!feeds.includes(val)) {
        feeds.push(val);
      }
    } else if (op === 'category' && !token.negated) {
      category = val;
    } else if (op === 'category' && token.negated) {
      hasNegatedFilter = true;
    } else if ((op === 'after' || op === 'date') && !token.negated) {
      hasDateFilter = true;
      const lower = val.toLowerCase();
      if (
        lower === '24h' ||
        lower === '1d' ||
        lower === 'pt24h' ||
        lower === 'p1d'
      ) {
        datePreset = '24h';
      } else if (
        lower === '7d' ||
        lower === '1w' ||
        lower === 'p7d' ||
        lower === 'p1w'
      ) {
        datePreset = '7d';
      } else if (
        lower === '30d' ||
        lower === '1m' ||
        lower === 'p30d' ||
        lower === 'p1m'
      ) {
        datePreset = '30d';
      } else {
        datePreset = '';
      }
    } else if (op === 'before') {
      hasDateFilter = true;
      datePreset = '';
    } else if (op === 'url' || op === 'inurl' || op === 'domain') {
      hasUrlOrDomainFilter = true;
      if (token.negated) hasNegatedFilter = true;
    } else if ((op === 'title' || op === 'intitle') && !token.negated) {
      positiveScopes.add('title');
    } else if (op === 'author' && !token.negated) {
      positiveScopes.add('author');
    } else if ((op === 'content' || op === 'intext') && !token.negated) {
      positiveScopes.add('content');
    } else if (token.negated) {
      hasNegatedFilter = true;
    }
  }

  let scopeFilter: SearchScopeFilter = 'all';
  if (positiveScopes.size === 1 && !positiveScopes.has('unscoped')) {
    const [only] = [...positiveScopes];
    if (only === 'title' || only === 'author' || only === 'content') {
      scopeFilter = only;
    }
  }

  let activeFilterCount = 0;
  if (stateFilters.length > 0) activeFilterCount += 1;
  if (scopeFilter !== 'all') activeFilterCount += 1;
  activeFilterCount += feeds.length + excludeFeeds.length;
  if (category) activeFilterCount += 1;
  if (hasDateFilter) activeFilterCount += 1;
  if (hasUrlOrDomainFilter) activeFilterCount += 1;
  if (hasNegatedFilter && excludeFeeds.length === 0) activeFilterCount += 1;

  return {
    stateFilter,
    stateFilters,
    scopeFilter,
    feed: feeds.length === 1 ? feeds[0] : '',
    feeds,
    excludeFeeds,
    category,
    datePreset,
    activeFilterCount,
  };
}

export function setQueryStateFilter(
  rawQuery: string,
  state: SearchStateFilter,
): string {
  const stripped = stripSearchStateFilters(rawQuery);
  const operator = operatorForStateFilter(state);
  return [stripped, operator].filter(Boolean).join(' ').trim();
}

export function setQueryScopeFilter(
  rawQuery: string,
  scope: SearchScopeFilter,
): string {
  const tokens = tokenizeSearchQuery(rawQuery);
  if (tokens.length === 0) {
    return scope === 'all' ? '' : `${scope}:`;
  }

  const rebuilt = tokens.map((token) => {
    if (token.negated) return token.raw;
    if (!token.operator && (token.quoted || token.raw.toUpperCase() !== 'OR')) {
      if (scope === 'all') return token.raw;
      return `${scope}:${formatSearchTokenValue(token.value)}`;
    }
    if (
      token.operator === 'title' ||
      token.operator === 'intitle' ||
      token.operator === 'author' ||
      token.operator === 'content' ||
      token.operator === 'intext'
    ) {
      if (scope === 'all') return formatSearchTokenValue(token.value);
      return `${scope}:${formatSearchTokenValue(token.value)}`;
    }
    return token.raw;
  });

  return rebuilt.join(' ').trim();
}

export function setQueryFeedFilter(
  rawQuery: string,
  feedValue: string,
): string {
  const tokens = tokenizeSearchQuery(rawQuery);
  const kept = tokens
    .filter(
      (token) =>
        !(
          (token.operator === 'feed' || token.operator === 'from') &&
          !token.negated
        ),
    )
    .map((token) => token.raw);
  const formatted = formatSearchTokenValue(feedValue);
  if (formatted) kept.push(`feed:${formatted}`);
  return kept.join(' ').trim();
}

export function removeQueryFeedToken(
  rawQuery: string,
  feedValue: string,
  negated: boolean,
): string {
  const target = feedValue.trim().toLowerCase();
  return tokenizeSearchQuery(rawQuery)
    .filter((token) => {
      if (token.operator !== 'feed' && token.operator !== 'from') return true;
      if (token.negated !== negated) return true;
      return token.value.trim().toLowerCase() !== target;
    })
    .map((token) => token.raw)
    .join(' ')
    .trim();
}

export function setQueryCategoryFilter(
  rawQuery: string,
  categoryValue: string,
): string {
  const tokens = tokenizeSearchQuery(rawQuery);
  const kept = tokens
    .filter((token) => !(token.operator === 'category' && !token.negated))
    .map((token) => token.raw);
  const formatted = formatSearchTokenValue(categoryValue);
  if (formatted) kept.push(`category:${formatted}`);
  return kept.join(' ').trim();
}

export function setQueryDatePreset(
  rawQuery: string,
  preset: SearchDatePreset,
): string {
  const tokens = tokenizeSearchQuery(rawQuery);
  const kept = tokens
    .filter(
      (token) =>
        !(
          (token.operator === 'after' ||
            token.operator === 'before' ||
            token.operator === 'date') &&
          !token.negated
        ),
    )
    .map((token) => token.raw);
  if (preset) kept.push(`after:${preset}`);
  return kept.join(' ').trim();
}

export function toggleQueryFeedExclusion(
  rawQuery: string,
  feedValue: string,
): string {
  const target = feedValue.trim().toLowerCase();
  if (!target) return rawQuery.trim();
  const tokens = tokenizeSearchQuery(rawQuery);
  const alreadyExcluded = tokens.some(
    (token) =>
      (token.operator === 'feed' || token.operator === 'from') &&
      token.negated &&
      token.value.trim().toLowerCase() === target,
  );
  const filtered = tokens
    .filter((token) => {
      if (token.operator !== 'feed' && token.operator !== 'from') return true;
      return token.value.trim().toLowerCase() !== target;
    })
    .map((token) => token.raw);
  if (!alreadyExcluded) {
    const formatted = formatSearchTokenValue(feedValue);
    if (formatted) filtered.push(`-feed:${formatted}`);
  }
  return filtered.join(' ').trim();
}

export function stripIncompleteTrailingOperators(rawQuery: string): string {
  const tokens = tokenizeSearchQuery(rawQuery);
  return tokens
    .filter((token) => !(token.operator !== null && !token.value.trim()))
    .map((token) => token.raw)
    .join(' ')
    .trim();
}

export function extractHighlightTerms(rawQuery: string): {
  all: string[];
  title: string[];
  author: string[];
  body: string[];
} {
  const trimmed = rawQuery.trim();
  if (!trimmed) return { all: [], title: [], author: [], body: [] };

  let entries: FtsTokenEntry[] = [];
  try {
    entries = parseSearchQuery(trimmed).ftsEntries;
  } catch {
    const tokens = tokenizeSearchQuery(trimmed);
    for (const token of tokens) {
      if (token.negated || token.operator) continue;
      if (!token.quoted && token.raw.toUpperCase() === 'OR') continue;
      const cleaned = token.value.trim();
      if (cleaned) {
        entries.push({
          expr: cleaned,
          term: cleaned,
          column: null,
          negated: false,
          phrase: token.quoted,
        });
      }
    }
  }

  const all: string[] = [];
  const title: string[] = [];
  const author: string[] = [];
  const body: string[] = [];

  for (const entry of entries) {
    if (entry.negated) continue;
    const term = entry.term.trim();
    if (!term || term.length < 2) continue;
    if (!all.includes(term)) all.push(term);
    if (entry.column === null || entry.column === 'title') {
      if (!title.includes(term)) title.push(term);
    }
    if (entry.column === null || entry.column === 'author') {
      if (!author.includes(term)) author.push(term);
    }
    if (entry.column === null || entry.column === '{summary content}') {
      if (!body.includes(term)) body.push(term);
    }
  }

  const byLengthDesc = (a: string, b: string) => b.length - a.length;
  return {
    all: [...all].sort(byLengthDesc),
    title: [...title].sort(byLengthDesc),
    author: [...author].sort(byLengthDesc),
    body: [...body].sort(byLengthDesc),
  };
}

export function getOperatorSuggestions(
  rawQuery: string,
  cursorIndex: number,
  options: {
    feeds?: Array<{ id?: string; title?: string | null }>;
    categories?: string[];
  } = {},
): OperatorSuggestion[] {
  const clampedCursor = Math.max(0, Math.min(cursorIndex, rawQuery.length));
  let start = clampedCursor;
  while (start > 0 && !/\s/.test(rawQuery[start - 1])) {
    start -= 1;
  }
  let end = clampedCursor;
  while (end < rawQuery.length && !/\s/.test(rawQuery[end])) {
    end += 1;
  }

  const fragment = rawQuery.slice(start, clampedCursor);
  if (!fragment || fragment.startsWith('"')) return [];

  const negPrefix = fragment.startsWith('-') ? '-' : '';
  const body = negPrefix ? fragment.slice(1) : fragment;
  if (!body) return [];

  const colonIdx = body.indexOf(':');
  if (colonIdx < 0) {
    const lower = body.toLowerCase();
    const baseCandidates: Array<{ op: string; desc: string }> = [
      { op: 'title:', desc: 'Match article title' },
      { op: 'author:', desc: 'Match article author' },
      { op: 'content:', desc: 'Match summary & body text' },
      { op: 'feed:', desc: 'Filter by feed source' },
      { op: 'domain:', desc: 'Filter by publisher domain' },
      { op: 'url:', desc: 'Match URL substring' },
      { op: 'category:', desc: 'Filter by category or tag' },
      { op: 'after:', desc: 'Published after (24h, 7d, YYYY-MM-DD)' },
      { op: 'before:', desc: 'Published before YYYY-MM-DD' },
      { op: 'is:', desc: 'Filter state (unread, saved, read, hidden)' },
    ];
    return baseCandidates
      .filter(
        (item) =>
          item.op.startsWith(lower) &&
          item.op !== lower &&
          !(negPrefix && (item.op === 'after:' || item.op === 'before:')),
      )
      .slice(0, 6)
      .map((item) => ({
        label: `${negPrefix}${item.op}`,
        insertText: `${negPrefix}${item.op}`,
        description: item.desc,
        replaceStart: start,
        replaceEnd: end,
      }));
  }

  const opName = body.slice(0, colonIdx).toLowerCase();
  const valPrefix = unquoteSearchValue(body.slice(colonIdx + 1)).toLowerCase();

  if (opName === 'is' && !negPrefix) {
    return (['unread', 'saved', 'read', 'hidden', 'rejected'] as const)
      .filter((state) => state.startsWith(valPrefix) && state !== valPrefix)
      .map((state) => ({
        label: `is:${state}`,
        insertText: `is:${state} `,
        description: `Only ${state} articles`,
        replaceStart: start,
        replaceEnd: end,
      }));
  }

  if ((opName === 'after' || opName === 'date') && !negPrefix) {
    return [
      { value: '24h', desc: 'Past 24 hours' },
      { value: '7d', desc: 'Past 7 days' },
      { value: '30d', desc: 'Past 30 days' },
      { value: 'today', desc: 'Since 00:00 UTC today' },
    ]
      .filter(
        (item) => item.value.startsWith(valPrefix) && item.value !== valPrefix,
      )
      .map((item) => ({
        label: `${opName}:${item.value}`,
        insertText: `${opName}:${item.value} `,
        description: item.desc,
        replaceStart: start,
        replaceEnd: end,
      }));
  }

  if (opName === 'feed' || opName === 'from') {
    const feeds = options.feeds ?? [];
    return feeds
      .map((feed) => (feed.title || '').trim())
      .filter(Boolean)
      .filter(
        (title) =>
          title.toLowerCase().includes(valPrefix) &&
          title.toLowerCase() !== valPrefix,
      )
      .slice(0, 6)
      .map((title) => {
        const formatted = formatSearchTokenValue(title);
        return {
          label: `${negPrefix}${opName}:${formatted}`,
          insertText: `${negPrefix}${opName}:${formatted} `,
          description: negPrefix ? 'Exclude source' : 'Filter source',
          replaceStart: start,
          replaceEnd: end,
        };
      });
  }

  if (opName === 'category') {
    const categories = options.categories ?? [];
    return categories
      .filter(
        (cat) =>
          cat.toLowerCase().includes(valPrefix) &&
          cat.toLowerCase() !== valPrefix,
      )
      .slice(0, 6)
      .map((cat) => {
        const formatted = formatSearchTokenValue(cat);
        return {
          label: `${negPrefix}category:${formatted}`,
          insertText: `${negPrefix}category:${formatted} `,
          description: negPrefix ? 'Exclude category' : 'Filter category',
          replaceStart: start,
          replaceEnd: end,
        };
      });
  }

  return [];
}

// ── Offline Search Engine (Parity with SQLite FTS5 + Hybrid Ranking + Scopes) ──

export type SearchFeedOption = {
  id?: string | null;
  title?: string | null;
  url?: string | null;
  site_url?: string | null;
  category?: string | null;
  enabled?: boolean | number | null;
};

export type OfflineSearchArticle = {
  id: string;
  url: string;
  title: string;
  author?: string | null;
  summary?: string | null;
  content?: string | null;
  categories?: string | null;
  published_at?: number | null;
  fetched_at?: number | null;
  updatedAt?: number | null;
  updated_at?: number | null;
  read_at?: number | null;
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
  hide_reason?: string | null;
  rejected?: boolean | number | null;
  thumbs_up?: boolean | number | null;
  thumbs_down?: boolean | number | null;
  heuristic_score?: number | null;
  combined_score?: number | null;
  offline_rank_score?: number | null;
};

export type OfflineSearchResult<T extends OfflineSearchArticle> = {
  query: string;
  parsed: ParsedSearchQuery;
  sort: SearchSort;
  total: number;
  articles: T[];
};

const NAMED_HTML_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  hellip: '…',
};

function stripOfflineHtmlAndFold(raw: string | null | undefined): string {
  if (!raw) return '';
  const plain = String(raw)
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : ' ';
    })
    .replace(/&#(\d+);/g, (_, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : ' ';
    })
    .replace(/&([a-z]+);/gi, (full, name: string) => {
      const mapped = NAMED_HTML_ENTITIES[name.toLowerCase()];
      return mapped !== undefined ? mapped : full;
    });

  return plain
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase();
}

function tokenizeNormalizedWords(foldedText: string): string[] {
  return foldedText
    .replace(/[^\p{L}\p{N}_]+/gu, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

function parseArticleCategoryList(raw: string | null | undefined): string[] {
  if (!raw) return [];
  const trimmed = raw.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return parsed
          .filter((item): item is string => typeof item === 'string')
          .map((item) => item.trim())
          .filter(Boolean);
      }
    } catch {
      // Fall back to comma/whitespace splitting for non-JSON strings.
    }
  }
  return trimmed
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

type IndexedOfflineDoc = {
  titleTokens: string[];
  authorTokens: string[];
  summaryTokens: string[];
  contentTokens: string[];
  feedTitleTokens: string[];
  categoryTokens: string[];
  allFields: Array<{ tokens: string[]; weight: number }>;
};

function buildIndexedOfflineDoc(
  article: OfflineSearchArticle,
  feedMeta: SearchFeedOption | undefined,
): IndexedOfflineDoc {
  const titleTokens = tokenizeNormalizedWords(
    stripOfflineHtmlAndFold(article.title),
  );
  const authorTokens = tokenizeNormalizedWords(
    stripOfflineHtmlAndFold(article.author),
  );
  const summaryTokens = tokenizeNormalizedWords(
    stripOfflineHtmlAndFold(article.summary),
  );
  const contentTokens = tokenizeNormalizedWords(
    stripOfflineHtmlAndFold(article.content),
  );
  const feedTitleTokens = tokenizeNormalizedWords(
    stripOfflineHtmlAndFold(article.feed_title ?? feedMeta?.title),
  );
  const combinedCategoryText = [
    article.feed_category ?? feedMeta?.category ?? '',
    article.categories ?? '',
  ].join(' ');
  const categoryTokens = tokenizeNormalizedWords(
    stripOfflineHtmlAndFold(combinedCategoryText),
  );

  return {
    titleTokens,
    authorTokens,
    summaryTokens,
    contentTokens,
    feedTitleTokens,
    categoryTokens,
    allFields: [
      { tokens: titleTokens, weight: 8.0 },
      { tokens: authorTokens, weight: 2.0 },
      { tokens: summaryTokens, weight: 3.0 },
      { tokens: contentTokens, weight: 1.5 },
      { tokens: feedTitleTokens, weight: 0.35 },
      { tokens: categoryTokens, weight: 0.25 },
    ],
  };
}

function countPhraseOccurrencesInTokens(
  docTokens: readonly string[],
  phraseWords: readonly string[],
): number {
  if (phraseWords.length === 0 || docTokens.length < phraseWords.length) {
    return 0;
  }
  let hits = 0;
  const limit = docTokens.length - phraseWords.length;
  for (let i = 0; i <= limit; i += 1) {
    let matched = true;
    for (let j = 0; j < phraseWords.length; j += 1) {
      if (docTokens[i + j] !== phraseWords[j]) {
        matched = false;
        break;
      }
    }
    if (matched) hits += 1;
  }
  return hits;
}

function scoreEntryAgainstDoc(
  entry: FtsTokenEntry,
  doc: IndexedOfflineDoc,
): number {
  const phraseWords = tokenizeNormalizedWords(
    stripOfflineHtmlAndFold(entry.term),
  );
  if (phraseWords.length === 0) return 0;

  let fields: Array<{ tokens: string[]; weight: number }>;
  if (entry.column === 'title') {
    fields = [{ tokens: doc.titleTokens, weight: 8.0 }];
  } else if (entry.column === 'author') {
    fields = [{ tokens: doc.authorTokens, weight: 2.0 }];
  } else if (entry.column === '{summary content}') {
    fields = [
      { tokens: doc.summaryTokens, weight: 3.0 },
      { tokens: doc.contentTokens, weight: 1.5 },
    ];
  } else {
    fields = doc.allFields;
  }

  let weightedScore = 0;
  for (const field of fields) {
    const tf = countPhraseOccurrencesInTokens(field.tokens, phraseWords);
    if (tf > 0) {
      // BM25-like saturating term frequency with field length normalization
      const dlNorm = 0.5 + 0.5 * (field.tokens.length / 40);
      const saturatedTf = (tf * 2.2) / (tf + 1.2 * dlNorm);
      weightedScore += field.weight * saturatedTf;
    }
  }
  return weightedScore;
}

function evaluateOfflineFtsEntries(
  entries: readonly FtsTokenEntry[],
  doc: IndexedOfflineDoc,
): { matched: boolean; lexicalScore: number } {
  if (entries.length === 0) {
    return { matched: true, lexicalScore: 0 };
  }

  // Negated entries always exclude matching documents
  for (const entry of entries) {
    if (entry.negated && scoreEntryAgainstDoc(entry, doc) > 0) {
      return { matched: false, lexicalScore: 0 };
    }
  }

  const positiveEntries = entries.filter((entry) => !entry.negated);
  if (positiveEntries.length === 0) {
    return { matched: true, lexicalScore: 0 };
  }

  // Group positive entries mirroring FTS5 precedence: implicit AND binds tighter than OR,
  // or evaluate OR-connected alternatives cleanly. Specifically in FTS5:
  // `A B OR C` parses as `A AND (B OR C)` in FTS5? Wait: in SQLite FTS5, AND has HIGHER
  // precedence than OR (`A B OR C` = `(A AND B) OR C`)!
  const orGroups: FtsTokenEntry[][] = [];
  for (const entry of positiveEntries) {
    if (entry.orBefore && orGroups.length > 0) {
      orGroups.push([entry]);
    } else if (orGroups.length === 0) {
      orGroups.push([entry]);
    } else {
      orGroups[orGroups.length - 1].push(entry);
    }
  }

  let anyGroupMatched = false;
  let totalLexicalScore = 0;

  for (const group of orGroups) {
    let groupMatched = true;
    let groupScore = 0;
    for (const entry of group) {
      const entryScore = scoreEntryAgainstDoc(entry, doc);
      if (entryScore <= 0) {
        groupMatched = false;
        break;
      }
      groupScore += entryScore;
    }
    if (groupMatched) {
      anyGroupMatched = true;
      totalLexicalScore += groupScore;
    }
  }

  return { matched: anyGroupMatched, lexicalScore: totalLexicalScore };
}

function matchesFeedValue(
  article: OfflineSearchArticle,
  feedMeta: SearchFeedOption | undefined,
  needleRaw: string,
): boolean {
  const needle = needleRaw.trim().toLowerCase();
  if (!needle) return false;
  const feedId = String(article.feed_id ?? feedMeta?.id ?? '').toLowerCase();
  if (feedId && feedId === needle) return true;
  const feedTitle = String(
    article.feed_title ?? feedMeta?.title ?? '',
  ).toLowerCase();
  if (feedTitle && feedTitle.includes(needle)) return true;
  const feedUrl = String(article.feed_url ?? feedMeta?.url ?? '').toLowerCase();
  if (feedUrl && feedUrl.includes(needle)) return true;
  return false;
}

function matchesCategoryValue(
  article: OfflineSearchArticle,
  feedMeta: SearchFeedOption | undefined,
  needleRaw: string,
): boolean {
  const needle = needleRaw.trim().toLowerCase();
  if (!needle) return false;
  const feedCategory = String(article.feed_category ?? feedMeta?.category ?? '')
    .trim()
    .toLowerCase();
  if (feedCategory && feedCategory === needle) return true;
  const articleCategories = parseArticleCategoryList(article.categories);
  return articleCategories.some((cat) => cat.toLowerCase() === needle);
}

function matchesDomainValue(
  article: OfflineSearchArticle,
  domain: string,
): boolean {
  if (!article.url) return false;
  const host = normalizeDomainFilter(article.url);
  return Boolean(host && (host === domain || host.endsWith(`.${domain}`)));
}

function computeOfflineEffectiveScore(article: OfflineSearchArticle): number {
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

function computeOfflineRankingScore(
  article: OfflineSearchArticle,
  nowMs: number,
): number {
  if (
    typeof article.offline_rank_score === 'number' &&
    Number.isFinite(article.offline_rank_score)
  ) {
    return article.offline_rank_score;
  }
  const effective = computeOfflineEffectiveScore(article);
  const pubOrFetched = article.published_at ?? article.fetched_at ?? nowMs;
  const ageDays = Math.max(0, (nowMs - pubOrFetched) / MS_PER_DAY);
  let recentBoost = 0;
  if (article.published_at != null) {
    if (article.published_at >= nowMs - MS_PER_DAY) {
      recentBoost = 8;
    } else if (article.published_at >= nowMs - 3 * MS_PER_DAY) {
      recentBoost = 4;
    } else if (article.published_at >= nowMs - 7 * MS_PER_DAY) {
      recentBoost = 2;
    }
  }
  const agePenalty = Math.min(ageDays / 45.0, 10.0);
  return effective + recentBoost - agePenalty;
}

export function searchCachedArticles<T extends OfflineSearchArticle>(
  articles: readonly T[],
  options: {
    query?: string;
    sort?: string | null;
    feeds?: readonly SearchFeedOption[];
    now?: number;
  } = {},
): OfflineSearchResult<T> {
  const rawQuery = (options.query ?? '').trim();
  const nowMs = options.now ?? Date.now();
  const parsed = parseSearchQuery(rawQuery, { now: nowMs });
  const sort = resolveSearchSort(parsed, options.sort);
  const { filters } = parsed;

  const feedById = new Map<string, SearchFeedOption>();
  for (const feed of options.feeds ?? []) {
    if (feed.id) feedById.set(feed.id, feed);
  }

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

  const isReadOnlyRecent =
    sort === 'recent' && filters.read === true && !filters.unread;
  const hasPositiveFts = hasPositiveSearchTerms(parsed);

  const scored: Array<{
    article: T;
    relevance: number;
    sortDate: number;
  }> = [];

  for (const article of articles) {
    const isSaved = Boolean(article.saved);
    const isRead = Boolean(article.read);
    const isHidden = Boolean(article.hidden);
    const isRejected = Boolean(article.rejected || article.thumbs_down);
    const isPureHideOnOpen =
      (Boolean(article.hide_on_open) ||
        article.hide_reason === 'hide_on_open') &&
      !isRejected;

    // 1. Cleared non-saved rows are never searchable
    if (article.cleared_at != null && !isSaved) continue;

    const feedMeta = article.feed_id
      ? feedById.get(article.feed_id)
      : undefined;
    const rawEnabled =
      article.feed_enabled !== undefined && article.feed_enabled !== null
        ? article.feed_enabled
        : feedMeta?.enabled;
    const isFeedPaused = rawEnabled === false || rawEnabled === 0;

    // 2. Paused feeds excluded unless explicit feed/saved/hidden/rejected filter
    if (
      isFeedPaused &&
      positiveFeeds.length === 0 &&
      !filters.saved &&
      !filters.hidden &&
      !filters.rejected
    ) {
      continue;
    }

    // 3. Explicit state filters
    if (filters.unread && filters.read) {
      // contradictory state: matches nothing
      continue;
    }
    if (filters.unread && isRead) continue;
    if (filters.read && !isRead) continue;
    if (filters.saved && !isSaved) continue;
    if (filters.hidden && !isHidden) continue;
    if (filters.rejected && !isRejected) continue;

    // 4. Default visibility rules (matching server search.ts + PR #193 pure hide_on_open)
    if (!filters.hidden && !filters.rejected && !filters.saved) {
      if (isHidden && !(isRead && isPureHideOnOpen)) continue;
    }

    // 5. Feed / Category / URL / Domain / Date metadata filters
    if (
      positiveFeeds.length > 0 &&
      !positiveFeeds.some((val) => matchesFeedValue(article, feedMeta, val))
    ) {
      continue;
    }
    if (
      filters.excludeFeeds?.some((val) =>
        matchesFeedValue(article, feedMeta, val),
      )
    ) {
      continue;
    }

    if (
      positiveCategories.length > 0 &&
      !positiveCategories.some((val) =>
        matchesCategoryValue(article, feedMeta, val),
      )
    ) {
      continue;
    }
    if (
      filters.excludeCategories?.some((val) =>
        matchesCategoryValue(article, feedMeta, val),
      )
    ) {
      continue;
    }

    const lowerUrl = String(article.url || '').toLowerCase();
    if (
      filters.url &&
      filters.url.length > 0 &&
      !filters.url.some((sub) => lowerUrl.includes(sub))
    ) {
      continue;
    }
    if (filters.excludeUrl?.some((sub) => lowerUrl.includes(sub))) {
      continue;
    }

    if (
      filters.domain &&
      filters.domain.length > 0 &&
      !filters.domain.some((dom) => matchesDomainValue(article, dom))
    ) {
      continue;
    }
    if (
      filters.excludeDomain?.some((dom) => matchesDomainValue(article, dom))
    ) {
      continue;
    }

    const effectivePubAt = article.published_at ?? article.fetched_at ?? 0;
    if (filters.after !== undefined && effectivePubAt < filters.after) {
      continue;
    }
    if (filters.before !== undefined && effectivePubAt >= filters.before) {
      continue;
    }

    // 6. FTS lexical evaluation
    let lexicalScore = 0;
    if (parsed.ftsEntries.length > 0) {
      const doc = buildIndexedOfflineDoc(article, feedMeta);
      const evalResult = evaluateOfflineFtsEntries(parsed.ftsEntries, doc);
      if (!evalResult.matched) continue;
      lexicalScore = evalResult.lexicalScore;
    }

    const sortDate = isReadOnlyRecent
      ? (article.read_at ??
        article.updated_at ??
        article.updatedAt ??
        article.fetched_at ??
        0)
      : effectivePubAt;

    const relevance =
      sort === 'relevance'
        ? hasPositiveFts
          ? 60 * (lexicalScore / (lexicalScore + 6)) +
            0.4 *
              Math.min(100, Math.max(0, computeOfflineEffectiveScore(article)))
          : computeOfflineRankingScore(article, nowMs)
        : 0;

    scored.push({ article, relevance, sortDate });
  }

  scored.sort((left, right) => {
    if (sort === 'relevance') {
      const relDiff = right.relevance - left.relevance;
      if (Math.abs(relDiff) > 1e-9) return relDiff;
    }
    const dateDiff = right.sortDate - left.sortDate;
    if (dateDiff !== 0) return dateDiff;
    return right.article.id.localeCompare(left.article.id);
  });

  return {
    query: rawQuery,
    parsed,
    sort,
    total: scored.length,
    articles: scored.map((entry) => entry.article),
  };
}
