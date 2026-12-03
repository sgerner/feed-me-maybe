import { invalidate } from '$app/navigation';
import {
  redirectToLoginOnUnauthorized,
  UnauthorizedError,
} from '#lib/client/auth.ts';
import { fetchWithCsrf } from '#lib/client/csrf.ts';
import { addToast } from '#lib/stores/toast.svelte.ts';
import {
  applyMutationToCachedArticle,
  cacheArticles,
  enqueueOfflineMutation,
  type OfflineArticle,
  type OfflineMutationType,
} from '#lib/offline/index.ts';
import {
  beginOnlineSave,
  clearSettledOnlineSave,
  recordSettledOnlineSave,
} from '#lib/offline/online-saves.ts';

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
    await enqueueOfflineMutation(scope, {
      articleId,
      type: offlineType,
      ...(sendVisibility ? { visibleArticleIds } : {}),
    });
    addToast('Action queued — will sync when you’re online', 'info');
    return { mode: 'offline' };
  }

  if (action === 'unsave') {
    clearSettledOnlineSave(scope, articleId);
  }
  const finishOnlineSave =
    action === 'save' ? beginOnlineSave(scope, articleId) : null;
  if (action === 'save') {
    if (cacheSnapshot) {
      void cacheArticles(scope, [{ ...cacheSnapshot, saved: true }]).catch(
        () => undefined,
      );
    } else {
      void applyMutationToCachedArticle(scope, articleId, 'save').catch(
        () => undefined,
      );
    }
  }

  let res: Response;
  try {
    res = await fetchWithCsrf('/api/article-state', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        articleId,
        action: toStateAction(action),
        ...(visibleArticleIds?.length ? { visibleArticleIds } : {}),
      }),
    });
    if (res.status === 401) {
      if (finishOnlineSave) {
        finishOnlineSave({ committed: false });
        void applyMutationToCachedArticle(scope, articleId, 'unsave').catch(
          () => undefined,
        );
      }
      await redirectToLoginOnUnauthorized();
      throw new UnauthorizedError();
    }
    if (!res.ok) {
      throw new Error('Request failed');
    }
  } catch (error) {
    if (finishOnlineSave) {
      finishOnlineSave({ committed: false });
      void applyMutationToCachedArticle(scope, articleId, 'unsave').catch(
        () => undefined,
      );
    }
    throw error;
  }

  let result: {
    operationId: string;
    serverRevision?: number;
    changes: Array<{
      changed: boolean;
      after?: ArticleStatePayload;
    }>;
  };
  try {
    result = (await res.json()) as {
      operationId: string;
      serverRevision?: number;
      changes: Array<{
        changed: boolean;
        after?: ArticleStatePayload;
      }>;
    };
  } catch (error) {
    if (finishOnlineSave) {
      finishOnlineSave({ committed: false });
    }
    throw error;
  }

  const change = result.changes[0];
  const after = change?.after;
  const changed = result.changes.some((item) => item.changed);

  if (
    cacheSnapshot &&
    (action === 'save' || action === 'thumbs_up' || action === 'boost')
  ) {
    const nextSnapshot =
      action === 'save'
        ? { ...cacheSnapshot, saved: after?.saved ?? true }
        : cacheSnapshot;
    const writePromise = cacheArticles(scope, [nextSnapshot]).catch(
      () => undefined,
    );
    if (action === 'save') {
      await writePromise;
    } else {
      void writePromise;
    }
  } else {
    const updatePromise = applyMutationToCachedArticle(
      scope,
      articleId,
      offlineType,
    ).catch(() => undefined);
    if (action === 'save') {
      await updatePromise;
    } else {
      void updatePromise;
    }
  }

  finishOnlineSave?.({
    committed: after ? after.saved : true,
    serverRevision: result.serverRevision,
  });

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
            serverRevision?: number;
          };
          if (
            outcome.conflicts?.length ||
            !outcome.restoredArticleIds.includes(articleId)
          ) {
            addToast('Article changed since this action', 'warning');
            return;
          }
          if (action === 'save') {
            clearSettledOnlineSave(scope, articleId);
            await applyMutationToCachedArticle(
              scope,
              articleId,
              'unsave',
            ).catch(() => undefined);
          } else if (action === 'unsave') {
            recordSettledOnlineSave(scope, articleId, outcome.serverRevision);
            if (cacheSnapshot) {
              await cacheArticles(scope, [
                { ...cacheSnapshot, saved: true },
              ]).catch(() => undefined);
            } else {
              await applyMutationToCachedArticle(
                scope,
                articleId,
                'save',
              ).catch(() => undefined);
            }
          } else {
            const inverseMutation: OfflineMutationType | null =
              action === 'read'
                ? 'unread'
                : action === 'unread'
                  ? 'read'
                  : action === 'hide' || action === 'thumbs_down'
                    ? 'restore'
                    : action === 'restore' || action === 'unhide'
                      ? 'hide'
                      : action === 'thumbs_up' || action === 'boost'
                        ? 'unthumbs_up'
                        : action === 'unthumbs_up'
                          ? 'thumbs_up'
                          : null;
            if (inverseMutation) {
              void applyMutationToCachedArticle(
                scope,
                articleId,
                inverseMutation,
              ).catch(() => undefined);
            }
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
