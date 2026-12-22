import { fetchWithCsrf } from '#lib/client/csrf.ts';
import {
  createMutationIntentMetadata,
  notifyOutboxChangedEvent,
  settleSupersededOfflineMutations,
} from '#lib/client/mutation-lifecycle.ts';
import {
  extractMutationWatermarkMetadata,
  peekStoredStateAnchorHeader,
  recordMutationWatermarkAndRefreshIfRolledBack,
} from '#lib/client/watermark-sync.ts';
import {
  clearSessionExpired,
  markSessionExpired,
} from '#lib/client/session-auth.ts';
import {
  applyMutationToCachedArticle,
  clearSupersededOfflineMutations,
  enqueueOfflineMutation,
  type OfflineArticle,
  type ServerMutationWatermarkMetadata,
} from '#lib/offline/index.ts';
import { isTransientHttpStatus } from '#lib/offline/transient.ts';
import { streamIncludesHiddenOrRejectedSearch } from '#lib/search-query.ts';
import { addToast } from '#lib/stores/toast.svelte.ts';

async function recordOpenMutationWatermark(
  scope: string,
  previousServerStateAt?: number | null,
  nextServerStateAt?: number | null,
  meta?: ServerMutationWatermarkMetadata,
): Promise<void> {
  await recordMutationWatermarkAndRefreshIfRolledBack(
    scope,
    previousServerStateAt,
    nextServerStateAt,
    meta,
  );
}

function isTransientOpenStatus(status: number): boolean {
  return isTransientHttpStatus(status);
}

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
  articleIds?: ReadonlyArray<string>;
  hideOnOpen: boolean;
  idempotencyKey?: string;
  queuedAt?: number;
  isOnline?: boolean;
  fetchImpl?: (
    input: RequestInfo | URL,
    init?: RequestInit,
  ) => Promise<Response>;
  applyCachedMutation?: typeof applyMutationToCachedArticle;
  clearSupersededMutations?: typeof clearSupersededOfflineMutations;
  enqueueMutation?: typeof enqueueOfflineMutation;
  recordWatermark?: (
    scope: string,
    previousServerStateAt?: number | null,
    nextServerStateAt?: number | null,
    meta?: ServerMutationWatermarkMetadata,
  ) => Promise<void>;
  notifyToast?: typeof addToast;
  onSynced?: () => void;
}): Promise<{
  mode: 'online' | 'queued' | 'not_found';
  idempotencyKey: string;
}> {
  const {
    scope,
    article,
    articleIds,
    hideOnOpen,
    fetchImpl = fetchWithCsrf,
    applyCachedMutation = applyMutationToCachedArticle,
    clearSupersededMutations = clearSupersededOfflineMutations,
    enqueueMutation = enqueueOfflineMutation,
    recordWatermark = recordOpenMutationWatermark,
    notifyToast = addToast,
    onSynced,
  } = options;
  const targetArticleIds = Array.from(
    new Set([
      article.id,
      ...(Array.isArray(articleIds)
        ? articleIds
            .map((id) => (typeof id === 'string' ? id.trim() : ''))
            .filter((id) => id.length > 0)
        : []),
    ]),
  );
  const isMultiTarget = targetArticleIds.length > 1;
  const { idempotencyKey, queuedAt: capturedAt } = createMutationIntentMetadata(
    article.id,
    {
      idempotencyKey: options.idempotencyKey,
      queuedAt: options.queuedAt,
    },
  );
  const enqueueOpenMutations = async (extra?: {
    blockedStatus?: number;
    lastError?: string;
  }): Promise<void> => {
    for (const [idx, targetId] of targetArticleIds.entries()) {
      await enqueueMutation(scope, {
        articleId: targetId,
        type: 'open',
        idempotencyKey:
          idx === 0 ? idempotencyKey : `${idempotencyKey}:${targetId}`,
        queuedAt: capturedAt,
        hideOnOpen,
        ...(idx === 0
          ? { articleSnapshot: article }
          : { feedbackArticleIds: [] }),
        ...(extra?.blockedStatus !== undefined
          ? { blockedStatus: extra.blockedStatus }
          : {}),
        ...(extra?.lastError !== undefined
          ? { lastError: extra.lastError }
          : {}),
      });
    }
  };
  const online =
    options.isOnline ??
    (typeof navigator === 'undefined' || navigator.onLine !== false);

  if (!online) {
    await enqueueOpenMutations();
    return { mode: 'queued', idempotencyKey };
  }

  let res: Response;
  try {
    const anchorHeaders = peekStoredStateAnchorHeader(scope);
    res = await fetchImpl('/api/interactions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': idempotencyKey,
        ...anchorHeaders,
      },
      body: JSON.stringify({
        articleId: article.id,
        ...(isMultiTarget
          ? {
              articleIds: targetArticleIds,
              feedbackArticleIds: [article.id],
            }
          : {}),
        type: 'open',
        idempotencyKey,
        hideOnOpen,
      }),
      keepalive: true,
    });
  } catch {
    await enqueueOpenMutations();
    return { mode: 'queued', idempotencyKey };
  }

  if (res.status === 401) {
    markSessionExpired();
    await enqueueOpenMutations({
      blockedStatus: 401,
      lastError: 'Unauthorized',
    });
    notifyOutboxChangedEvent(scope);
    notifyToast('Session expired — action saved. Sign in to sync.', 'warning');
    return { mode: 'queued', idempotencyKey };
  }

  if (res.status === 404) {
    const errPayload = (await res
      .clone()
      .json()
      .catch(() => null)) as {
      previousServerStateAt?: unknown;
      serverStateAt?: unknown;
    } | null;
    const prevWatermark =
      typeof errPayload?.previousServerStateAt === 'number'
        ? errPayload.previousServerStateAt
        : undefined;
    const nextWatermark =
      typeof errPayload?.serverStateAt === 'number'
        ? errPayload.serverStateAt
        : undefined;
    if (prevWatermark !== undefined || nextWatermark !== undefined) {
      await recordWatermark(
        scope,
        prevWatermark,
        nextWatermark,
        extractMutationWatermarkMetadata(
          errPayload as Record<string, unknown> | null,
        ),
      ).catch(() => undefined);
    }
    await settleSupersededOfflineMutations(
      scope,
      targetArticleIds.map((targetId) => ({
        articleId: targetId,
        type: 'open' as const,
      })),
      { clearSupersededMutations },
    );
    return { mode: 'not_found', idempotencyKey };
  }

  if (!res.ok) {
    if (isTransientOpenStatus(res.status)) {
      await enqueueOpenMutations();
      return { mode: 'queued', idempotencyKey };
    }
    const errPayload = (await res
      .clone()
      .json()
      .catch(() => null)) as {
      error?: unknown;
      previousServerStateAt?: unknown;
      serverStateAt?: unknown;
    } | null;
    const prevWatermark =
      typeof errPayload?.previousServerStateAt === 'number'
        ? errPayload.previousServerStateAt
        : undefined;
    const nextWatermark =
      typeof errPayload?.serverStateAt === 'number'
        ? errPayload.serverStateAt
        : undefined;
    if (prevWatermark !== undefined || nextWatermark !== undefined) {
      await recordWatermark(
        scope,
        prevWatermark,
        nextWatermark,
        extractMutationWatermarkMetadata(
          errPayload as Record<string, unknown> | null,
        ),
      ).catch(() => undefined);
    }
    const errMessage =
      typeof errPayload?.error === 'string' && errPayload.error
        ? errPayload.error
        : `HTTP ${res.status}`;
    throw new Error(errMessage);
  }

  clearSessionExpired();
  const payload = (await res
    .clone()
    .json()
    .catch(() => null)) as {
    hidden?: unknown;
    previousServerStateAt?: unknown;
    serverStateAt?: unknown;
  } | null;
  const prevWatermark =
    typeof payload?.previousServerStateAt === 'number'
      ? payload.previousServerStateAt
      : undefined;
  const nextWatermark =
    typeof payload?.serverStateAt === 'number'
      ? payload.serverStateAt
      : undefined;
  if (prevWatermark !== undefined || nextWatermark !== undefined) {
    await recordWatermark(
      scope,
      prevWatermark,
      nextWatermark,
      extractMutationWatermarkMetadata(
        payload as Record<string, unknown> | null,
      ),
    ).catch(() => undefined);
  }
  const syncedHideOnOpen =
    typeof payload?.hidden === 'boolean' ? payload.hidden : hideOnOpen;
  await settleSupersededOfflineMutations(
    scope,
    targetArticleIds.map((targetId) => ({
      articleId: targetId,
      type: 'open' as const,
    })),
    { clearSupersededMutations },
  );
  await Promise.all(
    targetArticleIds.map((targetId, idx) =>
      applyCachedMutation(scope, targetId, 'open', {
        hideOnOpen: syncedHideOnOpen,
        ...(idx === 0 ? { fallbackArticle: article } : {}),
      }).catch(() => undefined),
    ),
  );
  onSynced?.();
  return { mode: 'online', idempotencyKey };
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
