import { markSessionExpired } from '#lib/client/auth.ts';
import { fetchWithCsrf } from '#lib/client/csrf.ts';
import {
  reconcileMutedArticlesInCache,
  type OfflineArticle,
} from '#lib/offline/index.ts';
import { addToast } from '#lib/stores/toast.svelte.ts';
import {
  sanitizeMuteRuleValue,
  type MuteRuleField,
} from '#lib/utils/article-tags.ts';

export type MuteFeedRuleSuccess = {
  status: 'muted';
  rule: string;
  added: boolean;
  hiddenArticleIds: string[];
};

export type MuteFeedRuleResult =
  | MuteFeedRuleSuccess
  | { status: 'offline' | 'unauthorized' | 'error'; message?: string };

export type UndoMuteFeedRuleResult = {
  rule: string;
  removed: boolean;
  restoredArticleIds: string[];
  restoredCount: number;
};

type MuteFeedRuleOptions = {
  feedId: string;
  field: MuteRuleField;
  value: string;
  offline?: boolean;
  offlineScope?: string;
  fallbackArticles?: ReadonlyArray<OfflineArticle>;
  onMuted?: (result: MuteFeedRuleSuccess) => void | Promise<void>;
  onUndone?: (result: UndoMuteFeedRuleResult) => void | Promise<void>;
  onUnauthorized?: () => void;
};

async function readErrorMessage(
  response: Response,
  fallback: string,
): Promise<string> {
  const payload = (await response.json().catch(() => null)) as {
    error?: unknown;
  } | null;
  return typeof payload?.error === 'string' && payload.error.trim()
    ? payload.error.trim()
    : fallback;
}

function formatMutedToastMessage(
  field: MuteRuleField,
  value: string,
  added: boolean,
  hiddenCount: number,
): string {
  const targetLabel = `${field === 'author' ? 'author' : 'tag'} "${value}"`;
  if (!added && hiddenCount === 0) {
    return `Already muting ${targetLabel}`;
  }
  if (hiddenCount > 0) {
    const noun = hiddenCount === 1 ? 'article' : 'articles';
    return `Muted ${targetLabel} (${hiddenCount} ${noun} hidden)`;
  }
  return `Muted ${targetLabel}`;
}

export async function muteFeedRule({
  feedId,
  field,
  value,
  offline = false,
  offlineScope,
  fallbackArticles,
  onMuted,
  onUndone,
  onUnauthorized,
}: MuteFeedRuleOptions): Promise<MuteFeedRuleResult> {
  const sanitizedValue = sanitizeMuteRuleValue(value);
  if (!feedId || !sanitizedValue) {
    return { status: 'error', message: 'Invalid mute target' };
  }

  if (
    offline ||
    (typeof navigator !== 'undefined' && navigator.onLine === false)
  ) {
    const message = 'Muting requires an internet connection';
    addToast(message, 'warning');
    return { status: 'offline', message };
  }

  const endpoint = `/api/feeds/${encodeURIComponent(feedId)}/mute-rule`;

  try {
    const response = await fetchWithCsrf(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ field, value: sanitizedValue }),
    });

    if (response.status === 401) {
      markSessionExpired();
      onUnauthorized?.();
      return { status: 'unauthorized' };
    }

    if (!response.ok) {
      const message = await readErrorMessage(
        response,
        `Could not mute ${field}`,
      );
      throw new Error(message);
    }

    const payload = (await response.json().catch(() => ({}))) as {
      rule?: unknown;
      added?: unknown;
      hiddenArticleIds?: unknown;
    };
    const rule =
      typeof payload.rule === 'string' && payload.rule.trim()
        ? payload.rule.trim()
        : `${field}:${sanitizedValue}`;
    const added = payload.added === true;
    const hiddenArticleIds = Array.isArray(payload.hiddenArticleIds)
      ? payload.hiddenArticleIds.filter(
          (id): id is string => typeof id === 'string' && id.length > 0,
        )
      : [];

    const result: MuteFeedRuleSuccess = {
      status: 'muted',
      rule,
      added,
      hiddenArticleIds,
    };

    if (offlineScope && hiddenArticleIds.length > 0) {
      await reconcileMutedArticlesInCache(offlineScope, {
        articleIds: hiddenArticleIds,
        action: 'mute',
        rule,
        fallbackArticles,
      }).catch(() => undefined);
    }

    await onMuted?.(result);

    const toastMessage = formatMutedToastMessage(
      field,
      sanitizedValue,
      added,
      hiddenArticleIds.length,
    );

    if (added || hiddenArticleIds.length > 0) {
      addToast(toastMessage, 'success', 5000, {
        label: 'Undo',
        run: async () => {
          if (typeof navigator !== 'undefined' && navigator.onLine === false) {
            addToast('Undoing mute requires an internet connection', 'warning');
            return;
          }

          try {
            const undoResponse = await fetchWithCsrf(endpoint, {
              method: 'DELETE',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                field,
                value: sanitizedValue,
                added,
                hiddenArticleIds,
              }),
            });

            if (undoResponse.status === 401) {
              markSessionExpired();
              onUnauthorized?.();
              return;
            }

            if (!undoResponse.ok) {
              const message = await readErrorMessage(
                undoResponse,
                'Could not undo mute rule',
              );
              throw new Error(message);
            }

            const undoPayload = (await undoResponse
              .json()
              .catch(() => ({}))) as {
              rule?: unknown;
              removed?: unknown;
              restoredArticleIds?: unknown;
              restoredCount?: unknown;
            };
            const undoneRule =
              typeof undoPayload.rule === 'string' && undoPayload.rule.trim()
                ? undoPayload.rule.trim()
                : rule;
            const restoredArticleIds = Array.isArray(
              undoPayload.restoredArticleIds,
            )
              ? undoPayload.restoredArticleIds.filter(
                  (id): id is string => typeof id === 'string' && id.length > 0,
                )
              : [];
            const restoredCount =
              typeof undoPayload.restoredCount === 'number' &&
              Number.isFinite(undoPayload.restoredCount)
                ? Math.max(0, Math.floor(undoPayload.restoredCount))
                : restoredArticleIds.length;

            if (offlineScope && restoredArticleIds.length > 0) {
              await reconcileMutedArticlesInCache(offlineScope, {
                articleIds: restoredArticleIds,
                action: 'undo',
                rule: undoneRule,
                fallbackArticles,
              }).catch(() => undefined);
            }

            await onUndone?.({
              rule: undoneRule,
              removed: undoPayload.removed === true,
              restoredArticleIds,
              restoredCount,
            });
            addToast(`Unmuted ${field} "${sanitizedValue}"`, 'info');
          } catch (error) {
            const message =
              error instanceof Error
                ? error.message
                : 'Could not undo mute rule';
            addToast(message, 'error');
          }
        },
      });
    } else {
      addToast(toastMessage, 'info');
    }

    return result;
  } catch (error) {
    const message =
      error instanceof Error ? error.message : `Could not mute ${field}`;
    addToast(message, 'error');
    return { status: 'error', message };
  }
}
