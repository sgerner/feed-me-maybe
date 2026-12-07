import { fetchWithCsrf } from '#lib/client/csrf.ts';
import {
  extractMutationWatermarkMetadata,
  hasMutationWatermarkPayload,
  peekStoredStateAnchorHeader,
  recordMutationWatermarkAndRefreshIfRolledBack,
} from '#lib/client/watermark-sync.ts';
import {
  clearSessionExpired,
  markSessionExpired,
} from '#lib/client/session-auth.ts';
import {
  applyMutationToCachedArticle,
  enqueueOfflineMutation,
  type OfflineArticle,
} from '#lib/offline/index.ts';
import { streamIncludesHiddenOrRejectedSearch } from '#lib/search-query.ts';

export type OpenCardArticle = {
  id: string;
  url: string;
  read?: boolean | null;
  saved?: boolean | null;
  hidden?: boolean | null;
  rejected?: boolean | null;
  thumbs_down?: boolean | null;
};

type SearchParamsLike =
  | URLSearchParams
  | { get: (name: string) => string | null }
  | Record<string, string | undefined>;

function readParam(
  params: SearchParamsLike | undefined,
  key: string,
): string | null {
  if (!params) return null;
  if (typeof (params as { get?: unknown }).get === 'function') {
    return (params as { get: (name: string) => string | null }).get(key);
  }
  const value = (params as Record<string, string | undefined>)[key];
  return typeof value === 'string' ? value : null;
}

/**
 * Returns `true` when the active stream intentionally includes hidden or
 * auto-hidden items (`/saved`, `/history`, `/feeds/[id]?showHidden=1`,
 * `feedbackMode: 'boost'`, or `/search` with an unquoted `is:hidden` /
 * `is:rejected` state filter), aligned with #225 and #163 stream visibility guards.
 */
export function streamAllowsHiddenArticles(options: {
  pathname?: string;
  searchParams?: SearchParamsLike;
  savedOnly?: boolean;
  historyOnly?: boolean;
  feedbackMode?: 'standard' | 'boost';
}): boolean {
  if (
    options.savedOnly ||
    options.historyOnly ||
    options.feedbackMode === 'boost'
  ) {
    return true;
  }
  const pathname = options.pathname || '';
  if (pathname === '/history') {
    return true;
  }
  if (
    pathname.startsWith('/feeds/') &&
    readParam(options.searchParams, 'showHidden') === '1'
  ) {
    return true;
  }
  if (pathname === '/search') {
    const rawSearch =
      readParam(options.searchParams, 'q') ||
      readParam(options.searchParams, 'query') ||
      '';
    return streamIncludesHiddenOrRejectedSearch(rawSearch);
  }
  return false;
}

/**
 * Returns `true` when opening an article should record an `'open'` state
 * transition. Disliked or rejected items are excluded so inspecting a rejected
 * item never marks or rewards it before explicit recovery.
 */
export function shouldRecordArticleOpen(
  article: Pick<OpenCardArticle, 'rejected' | 'thumbs_down'>,
): boolean {
  return !article.rejected && !article.thumbs_down;
}

/**
 * Determines whether opening an article card in an active list should remove
 * the card (and advance pagination offsets when online) or keep it visible and
 * marked as read.
 */
export function resolveOpenCardTransition<T extends OpenCardArticle>(options: {
  article: T;
  hideOnOpen: boolean;
  savedOnly?: boolean;
  historyOnly?: boolean;
  feedbackMode?: 'standard' | 'boost';
  unreadOnly?: boolean;
  allowHidden?: boolean;
}): {
  shouldRemove: boolean;
  willAutoHide: boolean;
  nextArticle: T;
} {
  const {
    article,
    hideOnOpen,
    savedOnly = false,
    historyOnly = false,
    feedbackMode = 'standard',
    unreadOnly = false,
  } = options;

  const allowHidden =
    Boolean(options.allowHidden) ||
    savedOnly ||
    historyOnly ||
    feedbackMode === 'boost';
  const isSaved = Boolean(article.saved) || savedOnly;
  const isAlreadyRead = Boolean(article.read);
  const isAlreadyHidden = Boolean(article.hidden);
  const willAutoHide =
    !isSaved &&
    !allowHidden &&
    !isAlreadyRead &&
    hideOnOpen &&
    !isAlreadyHidden;
  const shouldRemove =
    !savedOnly && !historyOnly && !allowHidden && (unreadOnly || willAutoHide);

  const nextArticle: T = {
    ...article,
    read: true,
    ...(willAutoHide ? { hidden: true } : {}),
  };

  return {
    shouldRemove,
    willAutoHide,
    nextArticle,
  };
}

export function createOpenIdempotencyKey(articleId: string): string {
  const uuid =
    globalThis.crypto?.randomUUID?.() ||
    `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return `${articleId.trim().slice(0, 64)}:${uuid}`;
}

/**
 * Shared idempotent `'open'` intent dispatcher for external/new-tab opens
 * (`mode === 'tab'`, `forceTab`, modified primary clicks, middle-button
 * `auxclick`, and background-tab shortcuts) and offline modal opens. Always
 * records `'open'` (never degrading external or offline opens into implicit
 * `'read'` events) across online API, IndexedDB cache, and offline outbox fallback.
 */
export async function submitArticleOpenIntent(options: {
  scope: string;
  article: OfflineArticle;
  hideOnOpen: boolean;
  idempotencyKey?: string;
  queuedAt?: number;
  isOnline?: boolean;
  fetchImpl?: (
    input: RequestInfo | URL,
    init?: RequestInit,
  ) => Promise<Response>;
  applyCachedMutation?: typeof applyMutationToCachedArticle;
  enqueueMutation?: typeof enqueueOfflineMutation;
  onSynced?: () => void;
}): Promise<{
  mode: 'online' | 'queued';
  idempotencyKey: string;
}> {
  const {
    scope,
    article,
    hideOnOpen,
    fetchImpl = fetchWithCsrf,
    applyCachedMutation = applyMutationToCachedArticle,
    enqueueMutation = enqueueOfflineMutation,
    onSynced,
  } = options;
  const idempotencyKey =
    options.idempotencyKey || createOpenIdempotencyKey(article.id);
  const capturedAt = options.queuedAt ?? Date.now();
  const online =
    options.isOnline ??
    (typeof navigator === 'undefined' || navigator.onLine !== false);

  if (!online) {
    await enqueueMutation(scope, {
      articleId: article.id,
      type: 'open',
      idempotencyKey,
      queuedAt: capturedAt,
      hideOnOpen,
      articleSnapshot: article,
    });
    return { mode: 'queued', idempotencyKey };
  }

  try {
    const anchorHeaders = peekStoredStateAnchorHeader(scope);
    const res = await fetchImpl('/api/interactions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': idempotencyKey,
        ...anchorHeaders,
      },
      body: JSON.stringify({
        articleId: article.id,
        type: 'open',
        idempotencyKey,
        hideOnOpen,
      }),
      keepalive: true,
    });
    if (res.status === 401) {
      markSessionExpired();
      await enqueueMutation(scope, {
        articleId: article.id,
        type: 'open',
        idempotencyKey,
        queuedAt: capturedAt,
        hideOnOpen,
        articleSnapshot: article,
        blockedStatus: 401,
      }).catch(() => undefined);
      return { mode: 'queued', idempotencyKey };
    }
    if (!res.ok) {
      const errPayload = (await res
        .clone()
        .json()
        .catch(() => null)) as Record<string, unknown> | null;
      if (hasMutationWatermarkPayload(errPayload)) {
        await recordMutationWatermarkAndRefreshIfRolledBack(
          scope,
          typeof errPayload?.previousServerStateAt === 'number'
            ? errPayload.previousServerStateAt
            : undefined,
          typeof errPayload?.serverStateAt === 'number'
            ? errPayload.serverStateAt
            : undefined,
          extractMutationWatermarkMetadata(errPayload),
        );
      }
      throw new Error(`HTTP ${res.status}`);
    }
    clearSessionExpired();
    const payload = (await res
      .clone()
      .json()
      .catch(() => null)) as Record<string, unknown> | null;
    const syncedHideOnOpen =
      typeof payload?.hidden === 'boolean' ? payload.hidden : hideOnOpen;
    await applyCachedMutation(scope, article.id, 'open', {
      hideOnOpen: syncedHideOnOpen,
      fallbackArticle: article,
    }).catch(() => undefined);
    if (hasMutationWatermarkPayload(payload)) {
      await recordMutationWatermarkAndRefreshIfRolledBack(
        scope,
        typeof payload?.previousServerStateAt === 'number'
          ? payload.previousServerStateAt
          : undefined,
        typeof payload?.serverStateAt === 'number'
          ? payload.serverStateAt
          : undefined,
        extractMutationWatermarkMetadata(payload),
      );
    }
    onSynced?.();
    return { mode: 'online', idempotencyKey };
  } catch {
    await enqueueMutation(scope, {
      articleId: article.id,
      type: 'open',
      idempotencyKey,
      queuedAt: capturedAt,
      hideOnOpen,
      articleSnapshot: article,
    }).catch(() => undefined);
    return { mode: 'queued', idempotencyKey };
  }
}

/**
 * Validates an external publisher URL for safe rendering in an anchor tag.
 * Only absolute `http:` and `https:` URLs without embedded credentials are allowed.
 */
export function safeExternalArticleUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    if (parsed.username || parsed.password) {
      return null;
    }
    return parsed.href;
  } catch {
    return null;
  }
}
