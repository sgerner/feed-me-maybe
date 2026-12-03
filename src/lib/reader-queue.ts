export const READER_QUEUE_STORAGE_KEY = 'feed-me-maybe:reader-queue';
export const DEFAULT_PREFETCH_THRESHOLD = 3;
export const MAX_OVERLAPPING_QUEUE_PAGES = 3;

const INTERNAL_ORIGIN = 'http://feed-me-maybe.local';
const PROTECTED_ARTICLES_QUEUE_PARAMS = new Set([
  'page',
  'offset',
  'limit',
  'cursor',
  'excludeIds',
  'excludeId',
  'feedId',
]);

export type ArticlesQueuePagination = {
  kind: 'articles';
  nextCursor?: string | null;
  hasMore?: boolean;
  page?: number;
  limit: number;
  removedCount?: number;
  initialPage?: number;
  overlapPages?: number;
  feedId?: string | null;
  params?: Record<string, string>;
};

export type SearchQueuePagination = {
  kind: 'search';
  nextCursor: string | null;
  query: string;
  sort?: 'relevance' | 'recent';
  overlapPages?: number;
};

export type RecoveryQueuePagination = {
  kind: 'recovery';
  nextCursor: string | null;
  limit?: number;
  feedId?: string | null;
  kindFilter?: 'all' | 'hidden' | 'rejected';
  reason?:
    | 'actionable'
    | 'all'
    | 'preference_model'
    | 'manual_hide'
    | 'rejected'
    | 'hide_on_open';
  query?: string;
  overlapPages?: number;
};

export type ReaderQueuePagination =
  ArticlesQueuePagination | SearchQueuePagination | RecoveryQueuePagination;

export type ReaderQueue = {
  ids: string[];
  source: string;
  scope?: string;
  dismissedIds?: string[];
  pagination?: ReaderQueuePagination | null;
};

export type ReaderQueueMutationAction =
  | 'read'
  | 'unread'
  | 'save'
  | 'unsave'
  | 'hide'
  | 'unhide'
  | 'restore'
  | 'thumbs_up'
  | 'unthumbs_up'
  | 'thumbs_down'
  | 'boost';

export function isActiveArticleReaderPage(
  pageState:
    | {
        route?: { id?: string | null } | null;
        error?: unknown;
      }
    | null
    | undefined,
): boolean {
  return pageState?.route?.id === '/articles/[id]' && !pageState.error;
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/**
 * Validates an in-app stream origin (`from` query param or `reader-queue.source`).
 * Rejects external URLs, protocol-relative paths, backslashes, `/articles/` self-loops,
 * `/login`, and `/api/` endpoints.
 */
export function validateStreamOrigin(value: unknown): string | null {
  if (
    typeof value !== 'string' ||
    !value.startsWith('/') ||
    value.startsWith('//') ||
    value.includes('\\') ||
    hasControlChars(value)
  ) {
    return null;
  }

  try {
    const target = new URL(value, INTERNAL_ORIGIN);
    if (
      target.origin !== INTERNAL_ORIGIN ||
      target.pathname.startsWith('//') ||
      target.pathname.includes('\\')
    ) {
      return null;
    }
    if (
      target.pathname === '/articles' ||
      target.pathname.startsWith('/articles/') ||
      target.pathname === '/login' ||
      target.pathname.startsWith('/login/') ||
      target.pathname === '/api' ||
      target.pathname.startsWith('/api/')
    ) {
      return null;
    }
    return `${target.pathname}${target.search}${target.hash}`;
  } catch {
    return null;
  }
}

export function isSavedStreamOrigin(value: string | null | undefined): boolean {
  const valid = validateStreamOrigin(value);
  if (!valid) return false;
  try {
    return new URL(valid, INTERNAL_ORIGIN).pathname === '/saved';
  } catch {
    return false;
  }
}

export function extractSameOriginReferrer(
  referrer: string | null | undefined,
  currentOrigin: string | null | undefined,
): string | null {
  if (!referrer || !currentOrigin) return null;
  try {
    const refUrl = new URL(referrer);
    if (refUrl.origin !== currentOrigin) return null;
    return validateStreamOrigin(`${refUrl.pathname}${refUrl.search}`);
  } catch {
    return null;
  }
}

export function resolveReaderReturnPath(options: {
  rawFrom: string | null | undefined;
  queueSource?: string | null;
  hasQueueMatch?: boolean;
  referrer?: string | null;
  currentOrigin?: string | null;
}): string {
  const { rawFrom } = options;
  if (rawFrom !== null && rawFrom !== undefined) {
    return validateStreamOrigin(rawFrom) ?? '/';
  }

  if (options.hasQueueMatch) {
    const validQueueSource = validateStreamOrigin(options.queueSource);
    if (validQueueSource) return validQueueSource;
  }

  const validReferrer = extractSameOriginReferrer(
    options.referrer,
    options.currentOrigin,
  );
  if (validReferrer) return validReferrer;

  return '/';
}

export function buildReaderArticleHref(
  articleId: string,
  options: {
    mode?: string | null;
    from?: string | null;
    queued?: boolean;
  } = {},
): string {
  const params = new URLSearchParams();
  if (options.mode) {
    params.set('mode', options.mode);
  }
  const validFrom = validateStreamOrigin(options.from);
  if (validFrom) {
    params.set('from', validFrom);
  }
  if (options.queued) {
    params.set('queued', '1');
  }
  const query = params.toString();
  return `/articles/${encodeURIComponent(articleId)}${query ? `?${query}` : ''}`;
}

export function deduplicateArticleIds(ids: Iterable<unknown>): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const id of ids) {
    if (typeof id !== 'string') continue;
    const trimmed = id.trim();
    if (!trimmed || trimmed.length > 128 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

function sanitizeStringRecord(
  value: unknown,
): Record<string, string> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  const clean: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (typeof entry === 'string') {
      clean[key] = entry;
    } else if (typeof entry === 'number' && Number.isFinite(entry)) {
      clean[key] = String(entry);
    }
  }
  return clean;
}

function normalizeScope(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function scopesConflict(storedScope: unknown, expectedScope: unknown): boolean {
  const normalizedStored = normalizeScope(storedScope);
  const normalizedExpected = normalizeScope(expectedScope);
  return Boolean(
    normalizedStored &&
    normalizedExpected &&
    normalizedStored !== normalizedExpected,
  );
}

function normalizeQueuePagination(
  raw: unknown,
): ReaderQueuePagination | null | undefined {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;

  if (record.kind === 'articles') {
    const limit =
      typeof record.limit === 'number' && Number.isFinite(record.limit)
        ? Math.min(200, Math.max(1, Math.floor(record.limit)))
        : 25;
    const initialPage =
      typeof record.initialPage === 'number' &&
      Number.isFinite(record.initialPage)
        ? Math.max(1, Math.floor(record.initialPage))
        : 1;
    const feedId =
      typeof record.feedId === 'string' && record.feedId.trim()
        ? record.feedId.trim()
        : null;
    const params = sanitizeStringRecord(record.params);

    const hasCursorField = 'nextCursor' in record;
    const hasLegacyOffsetFields =
      'hasMore' in record ||
      'page' in record ||
      'removedCount' in record ||
      'overlapPages' in record;

    if (hasCursorField || !hasLegacyOffsetFields) {
      const nextCursor =
        typeof record.nextCursor === 'string' && record.nextCursor.trim()
          ? record.nextCursor.trim()
          : null;
      return {
        kind: 'articles',
        nextCursor,
        limit,
        initialPage,
        feedId,
        params,
        ...(typeof record.hasMore === 'boolean'
          ? { hasMore: record.hasMore }
          : {}),
        ...(typeof record.page === 'number' && Number.isFinite(record.page)
          ? { page: Math.max(1, Math.floor(record.page)) }
          : {}),
        ...(typeof record.removedCount === 'number' &&
        Number.isFinite(record.removedCount)
          ? { removedCount: Math.max(0, Math.floor(record.removedCount)) }
          : {}),
        ...(typeof record.overlapPages === 'number' &&
        Number.isFinite(record.overlapPages)
          ? { overlapPages: Math.max(0, Math.floor(record.overlapPages)) }
          : {}),
      };
    }

    const page =
      typeof record.page === 'number' && Number.isFinite(record.page)
        ? Math.max(1, Math.floor(record.page))
        : 1;
    const removedCount =
      typeof record.removedCount === 'number' &&
      Number.isFinite(record.removedCount)
        ? Math.max(0, Math.floor(record.removedCount))
        : 0;
    const overlapPages =
      typeof record.overlapPages === 'number' &&
      Number.isFinite(record.overlapPages)
        ? Math.max(0, Math.floor(record.overlapPages))
        : 0;
    return {
      kind: 'articles',
      hasMore: Boolean(record.hasMore),
      page,
      limit,
      removedCount,
      initialPage,
      ...(overlapPages > 0 ? { overlapPages } : {}),
      feedId,
      params,
    };
  }

  if (record.kind === 'search') {
    const nextCursor =
      typeof record.nextCursor === 'string' && record.nextCursor.trim()
        ? record.nextCursor.trim()
        : null;
    const sort =
      record.sort === 'recent' || record.sort === 'relevance'
        ? record.sort
        : undefined;
    const overlapPages =
      typeof record.overlapPages === 'number' &&
      Number.isFinite(record.overlapPages) &&
      record.overlapPages > 0
        ? Math.floor(record.overlapPages)
        : undefined;
    return {
      kind: 'search',
      nextCursor,
      query: typeof record.query === 'string' ? record.query : '',
      ...(sort ? { sort } : {}),
      ...(overlapPages ? { overlapPages } : {}),
    };
  }

  if (record.kind === 'recovery') {
    const nextCursor =
      typeof record.nextCursor === 'string' && record.nextCursor.trim()
        ? record.nextCursor.trim()
        : null;
    const limit =
      typeof record.limit === 'number' && Number.isFinite(record.limit)
        ? Math.min(100, Math.max(1, Math.floor(record.limit)))
        : 50;
    const kindFilter =
      record.kindFilter === 'hidden' ||
      record.kindFilter === 'rejected' ||
      record.kindFilter === 'all'
        ? record.kindFilter
        : undefined;
    const reason =
      record.reason === 'actionable' ||
      record.reason === 'all' ||
      record.reason === 'preference_model' ||
      record.reason === 'manual_hide' ||
      record.reason === 'rejected' ||
      record.reason === 'hide_on_open'
        ? record.reason
        : undefined;
    const overlapPages =
      typeof record.overlapPages === 'number' &&
      Number.isFinite(record.overlapPages) &&
      record.overlapPages > 0
        ? Math.floor(record.overlapPages)
        : undefined;
    return {
      kind: 'recovery',
      nextCursor,
      limit,
      feedId:
        typeof record.feedId === 'string' && record.feedId.trim()
          ? record.feedId.trim()
          : null,
      ...(kindFilter ? { kindFilter } : {}),
      ...(reason ? { reason } : {}),
      ...(typeof record.query === 'string' ? { query: record.query } : {}),
      ...(overlapPages ? { overlapPages } : {}),
    };
  }

  return null;
}

export function normalizeReaderQueue(queue: ReaderQueue): ReaderQueue | null {
  const validSource = validateStreamOrigin(queue.source);
  if (!validSource) return null;
  const ids = deduplicateArticleIds(queue.ids);
  const dismissedIds = deduplicateArticleIds(queue.dismissedIds ?? []);
  const pagination = normalizeQueuePagination(queue.pagination);
  const scope = normalizeScope(queue.scope);
  return {
    ids,
    dismissedIds,
    source: validSource,
    ...(scope ? { scope } : {}),
    pagination: pagination ?? null,
  };
}

export function serializeReaderQueue(queue: ReaderQueue): string | null {
  const normalized = normalizeReaderQueue(queue);
  if (!normalized) return null;
  return JSON.stringify({
    ids: normalized.ids,
    dismissedIds: normalized.dismissedIds ?? [],
    source: normalized.source,
    ...(normalized.scope ? { scope: normalized.scope } : {}),
    pagination: normalized.pagination ?? null,
  });
}

export function readDismissedQueueIds(
  raw: string | null | undefined,
  expectedOrigin: string | null | undefined,
  expectedScope?: string | null,
): string[] {
  const validExpected = validateStreamOrigin(expectedOrigin);
  if (!raw || !validExpected) return [];

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return [];
  }

  const record = parsed as Record<string, unknown>;
  if (scopesConflict(record.scope, expectedScope)) {
    return [];
  }
  if (validateStreamOrigin(record.source) !== validExpected) {
    return [];
  }
  return Array.isArray(record.dismissedIds)
    ? deduplicateArticleIds(record.dismissedIds)
    : [];
}

export function extendReaderQueue(
  queue: ReaderQueue,
  articleId: string,
  neighbors?: { previous?: string | null; next?: string | null } | null,
): ReaderQueue {
  const trimmed = typeof articleId === 'string' ? articleId.trim() : '';
  if (!trimmed || trimmed.length > 128 || queue.ids.includes(trimmed)) {
    return queue;
  }

  const prevNeighbor = neighbors?.previous?.trim() || null;
  const nextNeighbor = neighbors?.next?.trim() || null;

  let nextIds: string[];
  if (prevNeighbor && queue.ids.includes(prevNeighbor)) {
    const prevIdx = queue.ids.indexOf(prevNeighbor);
    nextIds = [
      ...queue.ids.slice(0, prevIdx + 1),
      trimmed,
      ...queue.ids.slice(prevIdx + 1),
    ];
  } else if (nextNeighbor && queue.ids.includes(nextNeighbor)) {
    const nextIdx = queue.ids.indexOf(nextNeighbor);
    nextIds = [
      ...queue.ids.slice(0, nextIdx),
      trimmed,
      ...queue.ids.slice(nextIdx),
    ];
  } else {
    nextIds = [...queue.ids, trimmed];
  }

  return {
    ...queue,
    ids: deduplicateArticleIds(nextIds),
  };
}

/**
 * Parses and validates `feed-me-maybe:reader-queue` from `sessionStorage`.
 * Rejects malformed queues, queues from another user scope, queues that do not
 * match the active `from` stream origin, and queues disconnected from `articleId`.
 */
export function parseStoredReaderQueue(
  raw: string | null | undefined,
  context: {
    articleId: string;
    rawFrom: string | null | undefined;
    referrer?: string | null;
    currentOrigin?: string | null;
    scope?: string | null;
    neighbors?: { previous?: string | null; next?: string | null } | null;
  },
): ReaderQueue | null {
  if (!raw || !context.articleId) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null;
  }

  const record = parsed as Record<string, unknown>;
  if (scopesConflict(record.scope, context.scope)) {
    return null;
  }
  if (!Array.isArray(record.ids)) return null;
  const ids = deduplicateArticleIds(record.ids);
  const dismissedIds = Array.isArray(record.dismissedIds)
    ? deduplicateArticleIds(record.dismissedIds)
    : [];

  const source = validateStreamOrigin(record.source);
  if (!source) return null;

  let matchedExplicitFrom = false;
  if (context.rawFrom !== null && context.rawFrom !== undefined) {
    const validFrom = validateStreamOrigin(context.rawFrom);
    if (!validFrom || validFrom !== source) {
      return null;
    }
    matchedExplicitFrom = true;
  } else {
    const referrerOrigin = extractSameOriginReferrer(
      context.referrer,
      context.currentOrigin,
    );
    if (!referrerOrigin || referrerOrigin !== source) {
      return null;
    }
  }

  const pagination = normalizeQueuePagination(record.pagination) ?? null;
  const scope = normalizeScope(record.scope);
  const baseQueue: ReaderQueue = {
    ids,
    dismissedIds,
    source,
    ...(scope ? { scope } : {}),
    pagination,
  };

  if (ids.includes(context.articleId)) {
    return baseQueue;
  }

  if (dismissedIds.includes(context.articleId)) {
    return extendReaderQueue(baseQueue, context.articleId, context.neighbors);
  }

  if (matchedExplicitFrom && ids.length > 0) {
    const prevNeighbor = context.neighbors?.previous?.trim() || null;
    const nextNeighbor = context.neighbors?.next?.trim() || null;
    const hasPriorPages =
      pagination?.kind === 'articles' && (pagination.initialPage ?? 1) > 1;
    const connectedByNeighbors = Boolean(
      (prevNeighbor && ids.includes(prevNeighbor)) ||
      (nextNeighbor && ids.includes(nextNeighbor)),
    );
    if (connectedByNeighbors || queueCanLoadMore(baseQueue) || hasPriorPages) {
      return extendReaderQueue(baseQueue, context.articleId, context.neighbors);
    }
  }

  return null;
}

export function queueCanLoadMore(
  queue: ReaderQueue | null | undefined,
): boolean {
  const pagination = queue?.pagination;
  if (!pagination) return false;
  if (pagination.kind === 'articles') {
    if (pagination.nextCursor !== undefined) {
      return Boolean(pagination.nextCursor);
    }
    return Boolean(pagination.hasMore);
  }
  return Boolean(pagination.nextCursor);
}

export function canSkipServerNeighbors(
  queue: ReaderQueue | null | undefined,
  targetArticleId: string,
  dismissedIds?: readonly string[],
): boolean {
  if (!queue || !targetArticleId) return false;
  const targetIndex = queue.ids.indexOf(targetArticleId);
  if (targetIndex < 0) return false;

  const dismissed = new Set([
    ...(queue.dismissedIds ?? []),
    ...(dismissedIds ?? []),
  ]);
  if (dismissed.has(targetArticleId)) return false;

  let hasBufferedPrev = false;
  for (let i = targetIndex - 1; i >= 0; i -= 1) {
    if (!dismissed.has(queue.ids[i])) {
      hasBufferedPrev = true;
      break;
    }
  }
  const hasPriorServerPages =
    queue.pagination?.kind === 'articles' &&
    (queue.pagination.initialPage ?? 1) > 1;
  if (!hasBufferedPrev && hasPriorServerPages) {
    return false;
  }

  let hasBufferedNext = false;
  for (let i = targetIndex + 1; i < queue.ids.length; i += 1) {
    if (!dismissed.has(queue.ids[i])) {
      hasBufferedNext = true;
      break;
    }
  }
  if (!hasBufferedNext && queueCanLoadMore(queue)) {
    return false;
  }

  return true;
}

function stripQuotedSearchTerms(query: string): string {
  return query.replace(/"[^"]*"/g, ' ');
}

function parseSearchStateTokens(query: string): Set<string> {
  const tokens = new Set<string>();
  const unquoted = stripQuotedSearchTerms(query);
  for (const match of unquoted.matchAll(
    /(?:^|\s)is:([a-z_]+(?:\s*,\s*[a-z_]+)*)/gi,
  )) {
    for (const part of match[1].toLowerCase().split(',')) {
      const trimmed = part.trim();
      if (trimmed) tokens.add(trimmed);
    }
  }
  return tokens;
}

export function getQueueDismissalChange(
  streamOrigin: string | null | undefined,
  action: string,
): boolean | null {
  const valid = validateStreamOrigin(streamOrigin) ?? '/';
  const url = new URL(valid, INTERNAL_ORIGIN);
  const pathname = url.pathname;

  if (pathname === '/saved') {
    if (action === 'unsave') return true;
    if (action === 'save') return false;
    return null;
  }

  if (pathname === '/recovery') {
    if (
      action === 'restore' ||
      action === 'unhide' ||
      action === 'unreject' ||
      action === 'boost'
    ) {
      return true;
    }
    if (action === 'hide' || action === 'reject' || action === 'thumbs_down') {
      return false;
    }
    return null;
  }

  if (
    pathname.startsWith('/feeds/') &&
    url.searchParams.get('showHidden') === '1'
  ) {
    if (
      action === 'restore' ||
      action === 'unhide' ||
      action === 'unreject' ||
      action === 'boost' ||
      action === 'hide' ||
      action === 'reject' ||
      action === 'thumbs_down'
    ) {
      return true;
    }
    return null;
  }

  if (pathname === '/search') {
    const rawQuery =
      url.searchParams.get('q') || url.searchParams.get('query') || '';
    const stateTokens = parseSearchStateTokens(rawQuery);
    if (stateTokens.has('saved')) {
      if (action === 'unsave') return true;
      if (action === 'save') return false;
      return null;
    }
    if (stateTokens.has('hidden')) {
      if (action === 'restore' || action === 'unhide' || action === 'boost') {
        return true;
      }
      if (
        action === 'hide' ||
        action === 'reject' ||
        action === 'thumbs_down'
      ) {
        return false;
      }
      return null;
    }
    if (stateTokens.has('rejected')) {
      if (
        action === 'restore' ||
        action === 'unreject' ||
        action === 'boost' ||
        action === 'thumbs_up'
      ) {
        return true;
      }
      if (action === 'reject' || action === 'thumbs_down') {
        return false;
      }
      return null;
    }
    if (stateTokens.has('read') && !stateTokens.has('unread')) {
      if (action === 'unread') return true;
      if (action === 'read') return false;
    }
  }

  if (action === 'hide' || action === 'reject' || action === 'thumbs_down') {
    return true;
  }
  if (
    action === 'restore' ||
    action === 'unhide' ||
    action === 'unreject' ||
    action === 'boost'
  ) {
    return false;
  }
  return null;
}

export function isArticleDismissedFromStream(
  streamOrigin: string | null | undefined,
  state: {
    saved: boolean;
    hidden: boolean;
    thumbsDown: boolean;
    rejected?: boolean;
    explicitlyHidden?: boolean;
  },
): boolean {
  const valid = validateStreamOrigin(streamOrigin) ?? '/';
  const url = new URL(valid, INTERNAL_ORIGIN);
  const pathname = url.pathname;
  const isRejected = Boolean(state.thumbsDown || state.rejected);

  if (pathname === '/saved') {
    return !state.saved;
  }

  if (pathname === '/recovery') {
    return !state.hidden && !isRejected;
  }

  if (
    pathname.startsWith('/feeds/') &&
    url.searchParams.get('showHidden') === '1'
  ) {
    return !state.hidden || Boolean(state.explicitlyHidden) || isRejected;
  }

  if (pathname === '/search') {
    const rawQuery =
      url.searchParams.get('q') || url.searchParams.get('query') || '';
    const stateTokens = parseSearchStateTokens(rawQuery);
    if (stateTokens.has('saved')) return !state.saved;
    if (stateTokens.has('hidden')) return !state.hidden;
    if (stateTokens.has('rejected')) return !isRejected;
  }

  return state.hidden || isRejected;
}

export function countRemainingQueueItems(
  queue: ReaderQueue | null | undefined,
  currentArticleId: string,
  dismissedIds?: readonly string[],
): number {
  if (!queue) return 0;
  const index = queue.ids.indexOf(currentArticleId);
  if (index < 0) return 0;
  const dismissed = new Set(dismissedIds ?? queue.dismissedIds ?? []);
  let remaining = 0;
  for (let i = index + 1; i < queue.ids.length; i += 1) {
    if (!dismissed.has(queue.ids[i])) {
      remaining += 1;
    }
  }
  return remaining;
}

export function shouldPrefetchReaderQueue(
  queue: ReaderQueue | null | undefined,
  currentArticleId: string,
  dismissedIds?: readonly string[],
  threshold = DEFAULT_PREFETCH_THRESHOLD,
): boolean {
  if (!queue || !queueCanLoadMore(queue)) return false;
  if (!queue.ids.includes(currentArticleId)) return false;
  return (
    countRemainingQueueItems(queue, currentArticleId, dismissedIds) <= threshold
  );
}

export function getPaginationAttemptKey(
  queue: ReaderQueue | null | undefined,
  currentArticleId = '',
): string | null {
  const pagination = queue?.pagination;
  if (!queue || !pagination || !queueCanLoadMore(queue)) return null;
  const suffix = currentArticleId ? `|${currentArticleId}` : '';
  if (pagination.kind === 'articles') {
    if (pagination.nextCursor !== undefined) {
      return `${queue.source}|articles|${pagination.nextCursor ?? ''}${suffix}`;
    }
    return `${queue.source}|articles|${pagination.page ?? 1}|${pagination.overlapPages ?? 0}|${queue.ids.length}${suffix}`;
  }
  return `${queue.source}|${pagination.kind}|${pagination.nextCursor ?? ''}${suffix}`;
}

export function buildQueueNextPageRequest(
  queue: ReaderQueue,
  dismissedIds?: readonly string[],
): string | null {
  const pagination = queue.pagination;
  if (!pagination || !queueCanLoadMore(queue)) return null;

  if (pagination.kind === 'articles') {
    const params = new URLSearchParams();
    if (pagination.params) {
      for (const [key, value] of Object.entries(pagination.params)) {
        if (PROTECTED_ARTICLES_QUEUE_PARAMS.has(key)) continue;
        params.set(key, value);
      }
    }
    if (isSavedStreamOrigin(queue.source)) {
      params.set('saved', '1');
    }

    if (pagination.nextCursor !== undefined) {
      if (!pagination.nextCursor) return null;
      params.set('limit', String(pagination.limit));
      params.set('cursor', pagination.nextCursor);
      if (pagination.feedId) {
        params.set('feedId', pagination.feedId);
      }
      return `/api/articles?${params.toString()}`;
    }

    const currentPage = pagination.page ?? 1;
    const removedCount = pagination.removedCount ?? 0;
    const overlapPages = pagination.overlapPages ?? 0;
    const nextPage = currentPage + 1;
    const dismissed = new Set(dismissedIds ?? queue.dismissedIds ?? []);
    const activeIds = queue.ids.filter((id) => !dismissed.has(id));
    const excludeSlice = activeIds.slice(-200);
    const initialOffset =
      ((pagination.initialPage ?? 1) - 1) * pagination.limit;
    const baseOffset =
      activeIds.length <= 200
        ? initialOffset + excludeSlice.length
        : Math.max(
            0,
            initialOffset +
              currentPage * pagination.limit -
              removedCount -
              dismissed.size,
          );
    const computedOffset = baseOffset + overlapPages * pagination.limit;

    params.set('page', String(nextPage));
    params.set('offset', String(computedOffset));
    params.set('limit', String(pagination.limit));
    if (pagination.feedId) {
      params.set('feedId', pagination.feedId);
    }
    if (excludeSlice.length > 0) {
      params.set('excludeIds', excludeSlice.join(','));
    }
    return `/api/articles?${params.toString()}`;
  }

  if (pagination.kind === 'search') {
    if (!pagination.nextCursor) return null;
    const params = new URLSearchParams();
    if (pagination.query) {
      params.set('q', pagination.query);
    }
    params.set('cursor', pagination.nextCursor);
    if (pagination.sort === 'recent') {
      params.set('sort', 'recent');
    }
    return `/api/search?${params.toString()}`;
  }

  if (pagination.kind === 'recovery') {
    if (!pagination.nextCursor) return null;
    const params = new URLSearchParams();
    params.set('limit', String(pagination.limit ?? 50));
    params.set('cursor', pagination.nextCursor);
    if (pagination.feedId) {
      params.set('feedId', pagination.feedId);
    }
    if (pagination.reason) {
      params.set('reason', pagination.reason);
    } else if (pagination.kindFilter && pagination.kindFilter !== 'all') {
      params.set('kind', pagination.kindFilter);
    }
    if (pagination.query) {
      params.set('q', pagination.query);
    }
    return `/api/article-state/recovery?${params.toString()}`;
  }

  return null;
}

export function applyQueuePageResponse(
  queue: ReaderQueue,
  payload: unknown,
  dismissedIds?: readonly string[],
): ReaderQueue {
  const pagination = queue.pagination;
  if (!pagination) return queue;

  const effectiveDismissed = deduplicateArticleIds(
    dismissedIds ?? queue.dismissedIds ?? [],
  );
  const record =
    payload && typeof payload === 'object' && !Array.isArray(payload)
      ? (payload as Record<string, unknown>)
      : {};
  const rawArticles = Array.isArray(record.articles) ? record.articles : [];
  const rawIds = rawArticles.map((item) =>
    item && typeof item === 'object'
      ? ((item as Record<string, unknown>).id as unknown)
      : undefined,
  );
  const incomingIds = deduplicateArticleIds(rawIds);

  const existingSet = new Set([...queue.ids, ...effectiveDismissed]);
  const appendedIds = incomingIds.filter((id) => !existingSet.has(id));
  const mergedIds = [...queue.ids, ...appendedIds];

  if (pagination.kind === 'articles' && pagination.nextCursor === undefined) {
    const currentPage = pagination.page ?? 1;
    const prevOverlap = pagination.overlapPages ?? 0;
    if (rawArticles.length === 0) {
      return {
        ...queue,
        ids: mergedIds,
        dismissedIds: effectiveDismissed,
        pagination: {
          ...pagination,
          hasMore: false,
          overlapPages: 0,
        },
      };
    }

    if (appendedIds.length === 0) {
      const nextOverlap = prevOverlap + 1;
      const canRetryOverlap =
        rawArticles.length >= pagination.limit &&
        nextOverlap < MAX_OVERLAPPING_QUEUE_PAGES;
      return {
        ...queue,
        ids: mergedIds,
        dismissedIds: effectiveDismissed,
        pagination: {
          ...pagination,
          hasMore: canRetryOverlap,
          overlapPages: canRetryOverlap ? nextOverlap : 0,
        },
      };
    }

    const hasMore = rawArticles.length >= pagination.limit;
    return {
      ...queue,
      ids: mergedIds,
      dismissedIds: effectiveDismissed,
      pagination: {
        ...pagination,
        page: currentPage + 1 + prevOverlap,
        hasMore,
        overlapPages: 0,
      },
    };
  }

  const rawNextCursor =
    typeof record.nextCursor === 'string' && record.nextCursor.trim()
      ? record.nextCursor.trim()
      : null;
  const candidateCursor =
    rawNextCursor &&
    rawNextCursor !== pagination.nextCursor &&
    rawArticles.length > 0
      ? rawNextCursor
      : null;

  let nextCursor = candidateCursor;
  let overlapPages: number | undefined;
  if (candidateCursor && appendedIds.length === 0) {
    const nextOverlap = (pagination.overlapPages ?? 0) + 1;
    if (nextOverlap > MAX_OVERLAPPING_QUEUE_PAGES) {
      nextCursor = null;
    } else {
      overlapPages = nextOverlap;
    }
  }

  const { overlapPages: _prevOverlap, ...basePagination } = pagination;
  void _prevOverlap;

  return {
    ...queue,
    ids: mergedIds,
    dismissedIds: effectiveDismissed,
    pagination: {
      ...basePagination,
      nextCursor,
      ...(overlapPages ? { overlapPages } : {}),
      ...(basePagination.kind === 'articles' &&
      basePagination.hasMore !== undefined
        ? { hasMore: Boolean(nextCursor) }
        : {}),
    },
  };
}
