import { invalidate } from '$app/navigation';
import { redirectToLoginOnUnauthorized } from '#lib/client/auth.ts';
import { fetchWithCsrf } from '#lib/client/csrf.ts';
import { addToast } from '#lib/stores/toast.svelte.ts';
import * as offline from '#lib/offline/index.ts';
import {
  applyMutationToCachedArticle,
  cacheArticles,
  clearSupersededOfflineMutations,
  enqueueOfflineMutation,
  type OfflineArticle,
  type OfflineMutationType,
} from '#lib/offline/index.ts';

async function recordMutationWatermarkAndRefreshIfRolledBack(
  scope: string,
  previousServerStateAt?: number | null,
  nextServerStateAt?: number | null,
): Promise<void> {
  const registry = offline as Record<string, unknown>;
  const recordWatermark = registry['recordServerMutationWatermark'];
  if (typeof recordWatermark !== 'function') {
    return;
  }
  const rolledBack = await (
    recordWatermark as typeof offline.recordServerMutationWatermark
  )(scope, previousServerStateAt, nextServerStateAt).catch(() => false);
  const refreshBodies = registry['refreshOfflineArticleBodies'];
  if (rolledBack && typeof refreshBodies === 'function') {
    void (refreshBodies as typeof offline.refreshOfflineArticleBodies)(
      scope,
    ).catch(() => false);
  }
}

export type TriageAction =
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

export type ArticleStatePayload = {
  read: boolean;
  saved: boolean;
  hidden: boolean;
  thumbsUp: boolean;
  thumbsDown: boolean;
};

const ACTION_LABELS: Record<TriageAction, string> = {
  read: 'Marked as read',
  unread: 'Marked as unread',
  save: 'Saved',
  unsave: 'Removed from Saved',
  hide: 'Hidden',
  unhide: 'Restored',
  restore: 'Restored',
  thumbs_up: 'Liked',
  unthumbs_up: 'Like removed',
  thumbs_down: 'Disliked and hidden',
  boost: 'Boosted and restored',
};

export function toStateAction(action: TriageAction): string {
  return action === 'thumbs_down' ? 'reject' : action;
}

export function toOfflineMutationType(
  action: TriageAction,
): OfflineMutationType {
  return action;
}

export function triageActionLabel(action: TriageAction): string {
  return ACTION_LABELS[action];
}

export function invalidateReaderCounts(): void {
  void invalidate('app:reader-counts');
}

export async function executeArticleTriage(options: {
  articleId: string;
  action: TriageAction;
  scope: string;
  visibleArticleIds?: string[];
  cacheSnapshot?: OfflineArticle;
  onUndo?: () => void | Promise<void>;
}): Promise<{
  mode: 'offline' | 'online';
  operationId?: string;
  changed?: boolean;
  after?: ArticleStatePayload;
}> {
  const { articleId, action, scope, visibleArticleIds, cacheSnapshot, onUndo } =
    options;
  const offlineType = toOfflineMutationType(action);
  const sendVisibility =
    visibleArticleIds?.length &&
    (action === 'thumbs_down' || action === 'thumbs_up' || action === 'boost');

  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    if (
      cacheSnapshot &&
      (action === 'save' || action === 'thumbs_up' || action === 'boost')
    ) {
      await cacheArticles(scope, [cacheSnapshot]).catch(() => undefined);
    }
    await enqueueOfflineMutation(scope, {
      articleId,
      type: offlineType,
      ...(sendVisibility ? { visibleArticleIds } : {}),
    });
    addToast('Action queued — will sync when you’re online', 'info');
    return { mode: 'offline' };
  }

  const res = await fetchWithCsrf('/api/article-state', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      articleId,
      action: toStateAction(action),
      ...(visibleArticleIds?.length ? { visibleArticleIds } : {}),
    }),
  });
  if (res.status === 401) {
    if (
      cacheSnapshot &&
      (action === 'save' || action === 'thumbs_up' || action === 'boost')
    ) {
      await cacheArticles(scope, [cacheSnapshot]).catch(() => undefined);
    }
    await enqueueOfflineMutation(scope, {
      articleId,
      type: offlineType,
      blockedStatus: 401,
      ...(sendVisibility ? { visibleArticleIds } : {}),
    });
    if (
      typeof window !== 'undefined' &&
      typeof window.dispatchEvent === 'function'
    ) {
      window.dispatchEvent(
        new CustomEvent('feed-me-maybe:outbox-changed', {
          detail: { scope },
        }),
      );
    }
    addToast('Session expired — action saved. Sign in to sync.', 'warning');
    return { mode: 'offline' };
  }
  if (!res.ok) {
    const errPayload = (await res.json().catch(() => null)) as {
      serverStateAt?: number;
    } | null;
    if (typeof errPayload?.serverStateAt === 'number') {
      await recordMutationWatermarkAndRefreshIfRolledBack(
        scope,
        undefined,
        errPayload.serverStateAt,
      );
    }
    if (res.status === 404 && action === 'unsave') {
      await clearSupersededOfflineMutations(
        scope,
        articleId,
        offlineType,
      ).catch(() => 0);
      await applyMutationToCachedArticle(scope, articleId, offlineType).catch(
        () => undefined,
      );
      invalidateReaderCounts();
      addToast(triageActionLabel(action), 'success');
      return {
        mode: 'online',
        changed: true,
      };
    }
    throw new Error('Request failed');
  }

  const result = (await res.json()) as {
    operationId: string;
    previousServerStateAt?: number;
    serverStateAt?: number;
    changes: Array<{
      changed: boolean;
      createdAt?: number;
      after?: ArticleStatePayload;
    }>;
  };
  const change = result.changes[0];
  const after = change?.after;
  const changed = result.changes.some((item) => item.changed);
  const effectiveWatermark =
    typeof result.serverStateAt === 'number' &&
    Number.isFinite(result.serverStateAt)
      ? Math.floor(result.serverStateAt)
      : typeof change?.createdAt === 'number' &&
          Number.isFinite(change.createdAt)
        ? Math.floor(change.createdAt)
        : undefined;

  await clearSupersededOfflineMutations(scope, articleId, offlineType).catch(
    () => 0,
  );
  if (
    cacheSnapshot &&
    (action === 'save' ||
      action === 'thumbs_up' ||
      action === 'boost' ||
      action === 'restore' ||
      action === 'unhide')
  ) {
    const enrichedSnapshot = {
      ...cacheSnapshot,
      ...(action === 'save' && typeof change?.createdAt === 'number'
        ? { saved_at: change.createdAt }
        : {}),
      ...(action === 'save' && effectiveWatermark !== undefined
        ? { syncedServerStateAt: effectiveWatermark }
        : {}),
    } as OfflineArticle;
    await cacheArticles(scope, [enrichedSnapshot]).catch(() => undefined);
  } else {
    await applyMutationToCachedArticle(scope, articleId, offlineType).catch(
      () => undefined,
    );
  }
  if (
    typeof result.previousServerStateAt === 'number' ||
    typeof result.serverStateAt === 'number'
  ) {
    await recordMutationWatermarkAndRefreshIfRolledBack(
      scope,
      result.previousServerStateAt,
      effectiveWatermark,
    );
  } else if (effectiveWatermark !== undefined) {
    const advanceWatermark = (offline as Record<string, unknown>)[
      'advanceServerStateWatermark'
    ];
    if (typeof advanceWatermark === 'function') {
      await (advanceWatermark as typeof offline.advanceServerStateWatermark)(
        scope,
        effectiveWatermark,
      ).catch(() => undefined);
    }
  }

  invalidateReaderCounts();

  const label = triageActionLabel(action);
  if (changed && onUndo) {
    addToast(label, 'success', 3000, {
      label: 'Undo',
      run: async () => {
        try {
          const undoRes = await fetchWithCsrf('/api/article-state/undo', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ operationId: result.operationId }),
          });
          if (undoRes.status === 401) {
            await redirectToLoginOnUnauthorized();
            return;
          }
          if (!undoRes.ok) throw new Error('Undo failed');
          const outcome = (await undoRes.json()) as {
            restoredArticleIds: string[];
            conflicts?: string[];
          };
          if (
            outcome.conflicts?.length ||
            !outcome.restoredArticleIds.includes(articleId)
          ) {
            addToast('Article changed since this action', 'warning');
            return;
          }
          await onUndo();
          invalidateReaderCounts();
          addToast('Action undone', 'success');
        } catch {
          addToast('Could not undo this action', 'error');
        }
      },
    });
  } else {
    addToast(label, 'success');
  }

  return {
    mode: 'online',
    operationId: result.operationId,
    changed,
    after,
  };
}

export async function shareArticleLink(
  article: { title: string; url: string },
  copiedMessage = 'Article link copied',
): Promise<void> {
  try {
    if (navigator.share) {
      await navigator.share({ title: article.title, url: article.url });
    } else {
      await navigator.clipboard.writeText(article.url);
      addToast(copiedMessage, 'success');
    }
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') return;
    addToast('Could not share this article', 'error');
  }
}

export async function sendArticleToExternalService(article: {
  id: string;
  title?: string;
}): Promise<{ ok: boolean; queued: number }> {
  try {
    const res = await fetchWithCsrf(
      `/api/articles/${encodeURIComponent(article.id)}/save`,
      { method: 'POST' },
    );
    if (res.status === 401) {
      await redirectToLoginOnUnauthorized();
      return { ok: false, queued: 0 };
    }
    const payload = (await res.json().catch(() => ({}))) as {
      success?: boolean;
      queued?: number;
      failed?: number;
      warning?: string;
      error?: string;
    };

    if (!res.ok) {
      addToast(payload.error || 'Could not send to external service', 'error');
      return { ok: false, queued: 0 };
    }

    const queued = typeof payload.queued === 'number' ? payload.queued : 0;
    if (queued === 0) {
      addToast(
        'No active external save webhooks configured — add one in Settings → Webhooks',
        'info',
      );
      return { ok: true, queued: 0 };
    }

    if (payload.warning) {
      addToast(payload.warning, 'warning');
    } else {
      addToast(
        queued === 1
          ? 'Sent to external service'
          : `Sent to ${queued} external services`,
        'success',
      );
    }
    return { ok: true, queued };
  } catch {
    addToast('Could not send to external service', 'error');
    return { ok: false, queued: 0 };
  }
}
