import { normalizeCategory } from '#lib/category.ts';
import { ArticleCursorError } from '#lib/constants/article-sort.ts';

export type HistorySort = 'newest' | 'oldest';

export type HistoryDateRange = 'all' | 'today' | '7d' | '30d' | 'custom';

export const HISTORY_SORT_OPTIONS: ReadonlyArray<{
  value: HistorySort;
  label: string;
}> = [
  { value: 'newest', label: 'Newest' },
  { value: 'oldest', label: 'Oldest' },
];

export const HISTORY_DATE_RANGE_OPTIONS: ReadonlyArray<{
  value: HistoryDateRange;
  label: string;
}> = [
  { value: 'all', label: 'All time' },
  { value: 'today', label: 'Today' },
  { value: '7d', label: '7 days' },
  { value: '30d', label: '30 days' },
  { value: 'custom', label: 'Custom' },
];

const DAY_MS = 86_400_000;
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export function parseHistorySort(
  value: string | null | undefined,
): HistorySort {
  if (value === 'oldest') return 'oldest';
  return 'newest';
}

export function parseStrictHistorySort(
  value: string | null | undefined,
): HistorySort {
  if (
    value === null ||
    value === undefined ||
    value === '' ||
    value === 'newest' ||
    value === 'latest'
  ) {
    return 'newest';
  }
  if (value === 'oldest') return 'oldest';
  throw new ArticleCursorError(
    'History articles cursor only supports newest or oldest sort',
  );
}

export function parseHistoryDateRange(
  value: string | null | undefined,
): HistoryDateRange {
  if (
    value === 'today' ||
    value === '7d' ||
    value === '30d' ||
    value === 'custom'
  ) {
    return value;
  }
  return 'all';
}

export function sanitizeHistoryDateInput(
  value: string | null | undefined,
): string {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  const match = ISO_DATE_RE.exec(trimmed);
  if (!match) return '';
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    return '';
  }
  return trimmed;
}

export function parseHistoryDateInputMs(
  value: string | null | undefined,
  endOfDay = false,
): number | undefined {
  const clean = sanitizeHistoryDateInput(value);
  if (!clean) return undefined;
  const match = ISO_DATE_RE.exec(clean);
  if (!match) return undefined;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  return endOfDay
    ? Date.UTC(year, month - 1, day, 23, 59, 59, 999)
    : Date.UTC(year, month - 1, day, 0, 0, 0, 0);
}

export function resolveHistoryDateBounds(options: {
  range: HistoryDateRange;
  from?: string;
  to?: string;
  now?: number;
}): {
  readAfter?: number;
  readBefore?: number;
  invalidCustomRange: boolean;
  incompleteCustomRange: boolean;
} {
  const now = options.now ?? Date.now();
  if (options.range === 'all') {
    return { invalidCustomRange: false, incompleteCustomRange: false };
  }
  if (options.range === 'today') {
    const date = new Date(now);
    const startOfToday = Date.UTC(
      date.getUTCFullYear(),
      date.getUTCMonth(),
      date.getUTCDate(),
      0,
      0,
      0,
      0,
    );
    return {
      readAfter: startOfToday,
      invalidCustomRange: false,
      incompleteCustomRange: false,
    };
  }
  if (options.range === '7d') {
    return {
      readAfter: Math.max(0, now - 7 * DAY_MS),
      invalidCustomRange: false,
      incompleteCustomRange: false,
    };
  }
  if (options.range === '30d') {
    return {
      readAfter: Math.max(0, now - 30 * DAY_MS),
      invalidCustomRange: false,
      incompleteCustomRange: false,
    };
  }

  const readAfter = parseHistoryDateInputMs(options.from, false);
  const readBefore = parseHistoryDateInputMs(options.to, true);
  if (
    readAfter !== undefined &&
    readBefore !== undefined &&
    readAfter > readBefore
  ) {
    return { invalidCustomRange: true, incompleteCustomRange: false };
  }
  const incompleteCustomRange =
    readAfter === undefined && readBefore === undefined;
  return {
    ...(readAfter !== undefined ? { readAfter } : {}),
    ...(readBefore !== undefined ? { readBefore } : {}),
    invalidCustomRange: false,
    incompleteCustomRange,
  };
}

export function buildHistoryPageUrl(options: {
  feedId?: string;
  category?: string;
  range?: HistoryDateRange;
  from?: string;
  to?: string;
  sort?: HistorySort;
}): string {
  const params = new URLSearchParams();
  const feedId =
    typeof options.feedId === 'string' ? options.feedId.trim() : '';
  const category = normalizeCategory(options.category);
  const range = options.range ?? 'all';
  const sort = options.sort ?? 'newest';

  if (feedId) params.set('feedId', feedId);
  if (category) params.set('category', category);
  if (range !== 'all') {
    params.set('range', range);
    if (range === 'custom') {
      const from = sanitizeHistoryDateInput(options.from);
      const to = sanitizeHistoryDateInput(options.to);
      if (from) params.set('from', from);
      if (to) params.set('to', to);
    }
  }
  if (sort === 'oldest') {
    params.set('sort', 'oldest');
  }

  const query = params.toString();
  return query ? `/history?${query}` : '/history';
}
