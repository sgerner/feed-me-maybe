export const READER_QUEUE_STORAGE_KEY = 'feed-me-maybe:reader-queue';
export const DEFAULT_PREFETCH_THRESHOLD = 3;
export const MAX_OVERLAPPING_QUEUE_PAGES = 3;

const INTERNAL_ORIGIN = 'http://feed-me-maybe.local';
const PROTECTED_ARTICLES_QUEUE_PARAMS = new Set([
  'page',
  'offset',
  'limit',
  'excludeIds',
  'excludeId',
  'feedId',
  'cursor',
]);

export type ArticlesQueuePagination = {
  kind: 'articles';
  nextCursor?: string | null;
  hasMore?: boolean;
  page?: number;
  limit?: number;
  removedCount?: number;
  initialPage?: number;
  feedId?: string | null;
  params?: Record<string, string>;
  overlapPages?: number;
};

export type SearchQueuePagination = {
  kind: 'search';
  nextCursor: string | null;
  query: string;
  sort?: 'relevance' | 'recent';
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
};

export type ReaderQueuePagination =
  ArticlesQueuePagination | SearchQueuePagination | RecoveryQueuePagination;

export type ReaderQueue = {
  ids: string[];
  dismissedIds?: string[];
  source: string;
  pagination?: ReaderQueuePagination | null;
};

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
    const feedId =
      typeof record.feedId === 'string' && record.feedId.trim()
        ? record.feedId.trim()
        : null;
    const params = sanitizeStringRecord(record.params);

    if ('nextCursor' in record && record.nextCursor !== undefined) {
      const nextCursor =
        typeof record.nextCursor === 'string' && record.nextCursor.trim()
          ? record.nextCursor.trim()
          : null;
      const initialPage =
        typeof record.initialPage === 'number' &&
        Number.isFinite(record.initialPage) &&
        record.initialPage >= 1
          ? Math.floor(record.initialPage)
          : undefined;
      return {
        kind: 'articles',
        nextCursor,
        limit,
        ...(initialPage && initialPage > 1 ? { initialPage } : {}),
        feedId,
        params,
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
    const initialPage =
      typeof record.initialPage === 'number' &&
      Number.isFinite(record.initialPage)
        ? Math.max(1, Math.floor(record.initialPage))
        : 1;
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
      feedId,
      params,
      ...(overlapPages > 0 ? { overlapPages } : {}),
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
    return {
      kind: 'search',
      nextCursor,
      query: typeof record.query === 'string' ? record.query : '',
      ...(sort ? { sort } : {}),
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
    };
  }

  return null;
}

export function normalizeReaderQueue(queue: ReaderQueue): ReaderQueue | null {
  const validSource = validateStreamOrigin(queue.source);
  if (!validSource) return null;
  const ids = deduplicateArticleIds(queue.ids);
  const dismissedIds = deduplicateArticleIds(queue.dismissedIds ?? []);
  const pagination = normalizeQueuePagination(queue.pagination) ?? null;
  return {
    ids,
    ...(dismissedIds.length > 0 ? { dismissedIds } : {}),
    source: validSource,
    pagination,
  };
}

export function serializeReaderQueue(queue: ReaderQueue): string | null {
  const normalized = normalizeReaderQueue(queue);
  if (!normalized) return null;
  return JSON.stringify({
    ids: normalized.ids,
    ...(normalized.dismissedIds && normalized.dismissedIds.length > 0
      ? { dismissedIds: normalized.dismissedIds }
      : {}),
    source: normalized.source,
    pagination: normalized.pagination ?? null,
  });
}

export function extendReaderQueue(
  queue: ReaderQueue,
  articleId: string,
  options: {
    direction?: 'next' | 'previous' | null;
    neighbors?: {
      previous?: string | null;
      next?: string | null;
    } | null;
  } = {},
): ReaderQueue {
  const normalized = deduplicateArticleIds([articleId])[0];
  if (!normalized || queue.ids.includes(normalized)) {
    return queue;
  }

  const prevNeighbor = options.neighbors?.previous ?? null;
  const nextNeighbor = options.neighbors?.next ?? null;

  let nextIds: string[];
  if (prevNeighbor) {
    const prevIdx = queue.ids.indexOf(prevNeighbor);
    if (prevIdx >= 0) {
      nextIds = [
        ...queue.ids.slice(0, prevIdx + 1),
        normalized,
        ...queue.ids.slice(prevIdx + 1),
      ];
      return { ...queue, ids: nextIds };
    }
  }

  if (nextNeighbor) {
    const nextIdx = queue.ids.indexOf(nextNeighbor);
    if (nextIdx >= 0) {
      nextIds = [
        ...queue.ids.slice(0, nextIdx),
        normalized,
        ...queue.ids.slice(nextIdx),
      ];
      return { ...queue, ids: nextIds };
    }
  }

  if (options.direction === 'previous') {
    nextIds = [normalized, ...queue.ids];
  } else {
    nextIds = [...queue.ids, normalized];
  }

  return {
    ...queue,
    ids: nextIds,
  };
}

export function readDismissedQueueIds(
  raw: string | null | undefined,
  expectedOrigin: string | null | undefined,
): string[] {
  const validExpected = validateStreamOrigin(expectedOrigin);
  if (!raw || !validExpected) return [];
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return [];
    }
    if (validateStreamOrigin(parsed.source) !== validExpected) {
      return [];
    }
    return Array.isArray(parsed.dismissedIds)
      ? deduplicateArticleIds(parsed.dismissedIds)
      : [];
  } catch {
    return [];
  }
}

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

function parseSearchStateTokens(rawQuery: string): Set<string> {
  const tokens = rawQuery.trim().match(/(?:[^\s"]+|"[^"]*")+/g) || [];
  const states = new Set<string>();
  for (const token of tokens) {
    if (token.startsWith('"') && token.endsWith('"')) continue;
    const match = token.match(/^is:([a-z_]+(?:,[a-z_]+)*)$/i);
    if (!match) continue;
    for (const part of match[1].toLowerCase().split(',')) {
      if (part) states.add(part);
    }
  }
  return states;
}

/**
 * Determines whether a reader triage mutation dismisses (`true`), restores (`false`),
 * or leaves unchanged (`null`) an article's membership in the active reading queue.
 */
export function getQueueDismissalChange(
  streamOrigin: string | null | undefined,
  action: ReaderQueueMutationAction,
): boolean | null {
  const validOrigin = validateStreamOrigin(streamOrigin) ?? '/';
  const url = new URL(validOrigin, INTERNAL_ORIGIN);
  const pathname = url.pathname;

  if (pathname === '/saved') {
    if (action === 'unsave') return true;
    if (action === 'save') return false;
    return null;
  }

  if (pathname === '/recovery') {
    const reason = (url.searchParams.get('reason') || '').trim().toLowerCase();
    const kind = (url.searchParams.get('kind') || '').trim().toLowerCase();
    if (action === 'restore' || action === 'unhide' || action === 'boost') {
      return true;
    }
    if (reason === 'preference_model' || reason === 'hide_on_open') {
      if (action === 'hide' || action === 'thumbs_down') return true;
      return null;
    }
    if (reason === 'rejected' || (!reason && kind === 'rejected')) {
      if (action === 'thumbs_down') return false;
      return null;
    }
    if (action === 'hide' || action === 'thumbs_down') {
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
      action === 'boost' ||
      action === 'hide' ||
      action === 'thumbs_down'
    ) {
      return true;
    }
    return null;
  }

  if (pathname === '/search') {
    const rawQuery =
      url.searchParams.get('q') || url.searchParams.get('query') || '';
    const states = parseSearchStateTokens(rawQuery);
    if (states.has('saved') && (action === 'unsave' || action === 'save')) {
      return action === 'unsave';
    }
    if (states.has('rejected')) {
      if (action === 'restore' || action === 'unhide' || action === 'boost') {
        return true;
      }
      if (action === 'thumbs_down') return false;
      return null;
    }
    if (states.has('hidden')) {
      if (action === 'restore' || action === 'unhide' || action === 'boost') {
        return true;
      }
      if (action === 'hide' || action === 'thumbs_down') return false;
      return null;
    }
    if (states.has('saved')) {
      return null;
    }
  }

  if (action === 'hide' || action === 'thumbs_down') return true;
  if (
    action === 'restore' ||
    action === 'unhide' ||
    action === 'boost' ||
    action === 'thumbs_up'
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
    explicitlyHidden?: boolean;
    disliked: boolean;
  },
): boolean {
  const validOrigin = validateStreamOrigin(streamOrigin);
  const anyHiddenOrDisliked = Boolean(
    state.hidden || state.explicitlyHidden || state.disliked,
  );
  const normalStreamDismissed =
    state.explicitlyHidden !== undefined
      ? Boolean(state.explicitlyHidden || state.disliked)
      : anyHiddenOrDisliked;
  if (!validOrigin) {
    return normalStreamDismissed;
  }

  const parsed = new URL(validOrigin, INTERNAL_ORIGIN);
  const { pathname, searchParams } = parsed;

  if (pathname === '/saved') {
    return !state.saved;
  }

  if (pathname === '/recovery') {
    const reason = searchParams.get('reason')?.trim().toLowerCase();
    const kind = searchParams.get('kind')?.trim().toLowerCase();
    if (reason === 'rejected' || (!reason && kind === 'rejected')) {
      return !state.disliked;
    }
    if (!reason && kind === 'hidden') {
      return !(state.hidden || state.explicitlyHidden);
    }
    return !anyHiddenOrDisliked;
  }

  if (
    /^\/feeds\/[^/]+$/.test(pathname) &&
    searchParams.get('showHidden') === '1'
  ) {
    return !(state.hidden || state.explicitlyHidden);
  }

  if (pathname === '/search') {
    const rawQuery = searchParams.get('q') || searchParams.get('query') || '';
    const states = parseSearchStateTokens(rawQuery);
    if (states.has('saved')) {
      return !state.saved;
    }
    if (states.has('rejected')) {
      return !state.disliked;
    }
    if (states.has('hidden')) {
      return !(state.hidden || state.explicitlyHidden);
    }
    return normalStreamDismissed;
  }

  return normalStreamDismissed;
}

/**
 * Parses and validates `feed-me-maybe:reader-queue` from `sessionStorage`.
 * Rejects malformed queues and stale queues whose `source` does not match the
 * active `from` stream origin. Extends the queue when stepping onto a
 * same-stream fallback neighbor so `Previous` history and pagination survive.
 */
export function parseStoredReaderQueue(
  raw: string | null | undefined,
  context: {
    articleId: string;
    rawFrom: string | null | undefined;
    referrer?: string | null;
    currentOrigin?: string | null;
    neighbors?: {
      previous?: string | null;
      next?: string | null;
    } | null;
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

  const pagination = normalizeQueuePagination(record.pagination);
  const baseQueue: ReaderQueue = {
    ids,
    ...(dismissedIds.length > 0 ? { dismissedIds } : {}),
    source,
    pagination,
  };

  if (
    !ids.includes(context.articleId) &&
    !dismissedIds.includes(context.articleId)
  ) {
    const hasPriorPages =
      pagination?.kind === 'articles' && (pagination.initialPage ?? 1) > 1;
    const connectedViaNeighbors = Boolean(
      (context.neighbors?.previous &&
        ids.includes(context.neighbors.previous)) ||
      (context.neighbors?.next && ids.includes(context.neighbors.next)),
    );
    const canExtendFallback =
      matchedExplicitFrom &&
      ids.length > 0 &&
      (connectedViaNeighbors || queueCanLoadMore(baseQueue) || hasPriorPages);
    if (!canExtendFallback) {
      return null;
    }
    return extendReaderQueue(baseQueue, context.articleId, {
      neighbors: context.neighbors,
    });
  }

  return baseQueue;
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
  dismissedIds: readonly string[] = [],
): boolean {
  if (!queue || !targetArticleId) return false;
  const index = queue.ids.indexOf(targetArticleId);
  if (index < 0) return false;

  const dismissed = new Set([...(queue.dismissedIds ?? []), ...dismissedIds]);
  if (dismissed.has(targetArticleId)) return false;

  let hasQueuedPrevious = false;
  for (let i = index - 1; i >= 0; i -= 1) {
    if (!dismissed.has(queue.ids[i])) {
      hasQueuedPrevious = true;
      break;
    }
  }
  const hasUncachedPriorPages =
    queue.pagination?.kind === 'articles' &&
    (queue.pagination.initialPage ?? 1) > 1;
  if (!hasQueuedPrevious && hasUncachedPriorPages) {
    return false;
  }

  let hasQueuedNext = false;
  for (let i = index + 1; i < queue.ids.length; i += 1) {
    if (!dismissed.has(queue.ids[i])) {
      hasQueuedNext = true;
      break;
    }
  }
  if (!hasQueuedNext && queueCanLoadMore(queue)) {
    return false;
  }

  return true;
}

export function countRemainingQueueItems(
  queue: ReaderQueue | null | undefined,
  currentArticleId: string,
  dismissedIds: readonly string[] = [],
): number {
  if (!queue) return 0;
  const index = queue.ids.indexOf(currentArticleId);
  if (index < 0) return 0;
  const dismissed = new Set([...(queue.dismissedIds ?? []), ...dismissedIds]);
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
  dismissedIds: readonly string[] = [],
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
  currentArticleId?: string | null,
): string | null {
  const pagination = queue?.pagination;
  if (!queue || !pagination || !queueCanLoadMore(queue)) return null;
  const articlePart = currentArticleId ? `|${currentArticleId}` : '';
  if (pagination.kind === 'articles') {
    if (pagination.nextCursor !== undefined) {
      return `${queue.source}|articles|${pagination.nextCursor ?? ''}${articlePart}`;
    }
    return `${queue.source}|articles|${pagination.page ?? 1}|${queue.ids.length}${articlePart}`;
  }
  return `${queue.source}|${pagination.kind}|${pagination.nextCursor ?? ''}${articlePart}`;
}

export function buildQueueNextPageRequest(
  queue: ReaderQueue,
  dismissedIds: readonly string[] = [],
): string | null {
  const pagination = queue.pagination;
  if (!pagination || !queueCanLoadMore(queue)) return null;

  if (pagination.kind === 'articles') {
    if (pagination.nextCursor !== undefined) {
      if (!pagination.nextCursor) return null;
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
      params.set('limit', String(pagination.limit ?? 25));
      if (pagination.feedId) {
        params.set('feedId', pagination.feedId);
      }
      params.set('cursor', pagination.nextCursor);
      return `/api/articles?${params.toString()}`;
    }

    const params = new URLSearchParams();
    const currentPage = pagination.page ?? 1;
    const limit = pagination.limit ?? 25;
    const nextPage = currentPage + 1;
    const dismissed = new Set([...(queue.dismissedIds ?? []), ...dismissedIds]);
    const activeIds = queue.ids.filter((id) => !dismissed.has(id));
    const excludeSlice = activeIds.slice(-200);
    const initialOffset = ((pagination.initialPage ?? 1) - 1) * limit;
    const overlapOffset = (pagination.overlapPages ?? 0) * limit;
    const computedOffset =
      activeIds.length <= 200
        ? initialOffset + excludeSlice.length + overlapOffset
        : Math.max(
            0,
            initialOffset +
              currentPage * limit -
              (pagination.removedCount ?? 0) -
              dismissed.size,
          );

    if (pagination.params) {
      for (const [key, value] of Object.entries(pagination.params)) {
        if (PROTECTED_ARTICLES_QUEUE_PARAMS.has(key)) continue;
        params.set(key, value);
      }
    }
    if (isSavedStreamOrigin(queue.source)) {
      params.set('saved', '1');
    }
    params.set('page', String(nextPage));
    params.set('offset', String(computedOffset));
    params.set('limit', String(limit));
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
    params.set('includeCounts', '0');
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
  dismissedIds: readonly string[] = [],
): ReaderQueue {
  const pagination = queue.pagination;
  if (!pagination) return queue;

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

  const mergedDismissed = deduplicateArticleIds([
    ...(queue.dismissedIds ?? []),
    ...dismissedIds,
  ]);
  const existingSet = new Set([...queue.ids, ...mergedDismissed]);
  const appendedIds = incomingIds.filter((id) => !existingSet.has(id));
  const mergedIds = [...queue.ids, ...appendedIds];

  if (
    pagination.kind === 'articles' &&
    pagination.nextCursor === undefined &&
    !('nextCursor' in record)
  ) {
    const limit = pagination.limit ?? 25;
    const currentPage = pagination.page ?? 1;
    const overlapPages =
      rawArticles.length >= limit && appendedIds.length === 0
        ? (pagination.overlapPages ?? 0) + 1
        : 0;
    const hasMore =
      rawArticles.length >= limit &&
      (appendedIds.length > 0 || overlapPages <= MAX_OVERLAPPING_QUEUE_PAGES);
    const { overlapPages: _prevOverlap, ...restPagination } = pagination;
    void _prevOverlap;
    return {
      ...queue,
      ids: mergedIds,
      ...(mergedDismissed.length > 0 ? { dismissedIds: mergedDismissed } : {}),
      pagination: {
        ...restPagination,
        page: rawArticles.length > 0 ? currentPage + 1 : currentPage,
        hasMore,
        ...(overlapPages > 0 ? { overlapPages } : {}),
      },
    };
  }

  const rawNextCursor =
    typeof record.nextCursor === 'string' && record.nextCursor.trim()
      ? record.nextCursor.trim()
      : null;
  const nextCursor =
    rawNextCursor &&
    rawNextCursor !== pagination.nextCursor &&
    rawArticles.length > 0
      ? rawNextCursor
      : null;

  return {
    ...queue,
    ids: mergedIds,
    ...(mergedDismissed.length > 0 ? { dismissedIds: mergedDismissed } : {}),
    pagination: {
      ...pagination,
      nextCursor,
      ...(pagination.kind === 'articles' && pagination.hasMore !== undefined
        ? { hasMore: Boolean(nextCursor) }
        : {}),
    },
  };
}
