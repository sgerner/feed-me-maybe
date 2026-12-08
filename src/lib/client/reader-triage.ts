import { isUnauthorizedError } from '#lib/client/auth.ts';
import {
  executeArticleTriage,
  OFFLINE_STORAGE_FULL_TOAST_MESSAGE,
  type ArticleStatePayload,
  type ReaderHideReason,
  type TriageAction,
} from '#lib/client/triage.ts';
import { isQuotaExceededError } from '#lib/offline/db.ts';
import {
  applyMutationToCachedArticle,
  cacheArticles,
  getCachedArticles,
  type OfflineArticle,
} from '#lib/offline/index.ts';
import { addToast } from '#lib/stores/toast.svelte.ts';
import { countUserContentIds, stripHtmlToText } from '#lib/utils/format.ts';

export const READER_TRIAGE_NAVIGATION_WAIT_MS = 120;

export type ReaderStateSnapshot = {
  read: boolean;
  saved: boolean;
  hidden: boolean;
  hideReason?: ReaderHideReason | null;
  thumbsUp: boolean;
  boosted?: boolean;
  thumbsDown: boolean;
  rejected?: boolean;
  readAt?: number | null;
  explicitlyHidden?: boolean;
};

const inFlightReaderTriagePromises = new Set<Promise<void>>();

export function trackInFlightReaderTriage(
  promise: Promise<void>,
): Promise<void> {
  inFlightReaderTriagePromises.add(promise);
  void promise.finally(() => {
    inFlightReaderTriagePromises.delete(promise);
  });
  return promise;
}

export function getInFlightReaderTriageCount(): number {
  return inFlightReaderTriagePromises.size;
}

export async function waitForInFlightReaderTriage(
  maxWaitMs = READER_TRIAGE_NAVIGATION_WAIT_MS,
): Promise<void> {
  if (inFlightReaderTriagePromises.size === 0) {
    return;
  }
  const pending = [...inFlightReaderTriagePromises];
  let timeoutId: ReturnType<typeof setTimeout> | null = null;
  const boundedTimeout = new Promise<void>((resolve) => {
    timeoutId = setTimeout(resolve, maxWaitMs);
  });
  await Promise.race([
    Promise.allSettled(pending).then(() => undefined),
    boundedTimeout,
  ]);
  if (timeoutId !== null) {
    clearTimeout(timeoutId);
  }
}

export async function persistReaderStateSnapshot(options: {
  scope: string;
  targetId: string;
  state: ReaderStateSnapshot;
  snapshot: OfflineArticle;
  hasLoadedFullText?: boolean;
}): Promise<void> {
  const {
    scope,
    targetId,
    state,
    snapshot: baseSnapshot,
    hasLoadedFullText = false,
  } = options;
  if (baseSnapshot.id !== targetId) return;
  try {
    const candidateContent = String(baseSnapshot.content || '');
    let bestContent = candidateContent;
    const existing = (await getCachedArticles(scope)).find(
      (item) => item.id === targetId,
    );
    if (existing?.content && !hasLoadedFullText) {
      const existingPlainLen = stripHtmlToText(existing.content).length;
      const candidatePlainLen = stripHtmlToText(candidateContent).length;
      const candidateHasMoreIds =
        countUserContentIds(candidateContent) >
        countUserContentIds(existing.content);
      if (
        existingPlainLen > candidatePlainLen ||
        (existing.content.length > candidateContent.length &&
          !candidateHasMoreIds)
      ) {
        bestContent = existing.content;
      }
    }
    const resolvedReadAt = state.read
      ? (state.readAt ??
        existing?.read_at ??
        baseSnapshot.read_at ??
        baseSnapshot.published_at ??
        baseSnapshot.fetched_at ??
        Date.now())
      : null;
    const resolvedHideReason =
      state.hidden && state.hideReason !== 'cleared'
        ? (state.hideReason ?? baseSnapshot.hide_reason ?? null)
        : null;
    const resolvedExplicitlyHidden = Boolean(
      state.explicitlyHidden ?? resolvedHideReason === 'manual_hide',
    );
    const resolvedRejected = Boolean(state.rejected ?? state.thumbsDown);
    const isPureHideOnOpen =
      state.hidden &&
      !resolvedExplicitlyHidden &&
      !resolvedRejected &&
      (resolvedHideReason === null || resolvedHideReason === 'hide_on_open');
    const isHistoryEligible =
      state.read &&
      !state.saved &&
      !resolvedRejected &&
      (!state.hidden || isPureHideOnOpen);
    await cacheArticles(scope, [
      {
        ...baseSnapshot,
        content: bestContent,
        read: state.read,
        read_at: resolvedReadAt,
        saved: state.saved,
        hidden: state.hidden,
        hide_reason: resolvedHideReason,
        rejected: resolvedRejected,
        thumbs_up: state.thumbsUp,
        boosted: state.boosted ?? baseSnapshot.boosted ?? false,
        thumbs_down: state.thumbsDown,
        hide_on_open: isPureHideOnOpen,
        history_cached: isHistoryEligible,
      },
    ]);
  } catch {
    // IndexedDB is a convenience cache; it must not fail an online action.
  }
}

export type DetachedReaderTriageResult = Awaited<
  ReturnType<typeof executeArticleTriage>
>;

export function executeDetachedReaderTriage(options: {
  scope: string;
  targetId: string;
  action: TriageAction;
  visibleArticleIds?: string[];
  previousState: ReaderStateSnapshot;
  previousSnapshot: OfflineArticle;
  optimisticState: ReaderStateSnapshot;
  optimisticSnapshot: OfflineArticle;
  hasLoadedFullText?: boolean;
  silent?: boolean;
  errorToastMessage?: string | null;
  resolveOnlineState: (after?: ArticleStatePayload) => ReaderStateSnapshot;
  onUndo?: () => void | Promise<void>;
  onOnline?: (
    result: DetachedReaderTriageResult,
    resolvedState: ReaderStateSnapshot,
  ) => void | Promise<void>;
  onOffline?: () => void | Promise<void>;
  onCompleted?: (result: DetachedReaderTriageResult) => void | Promise<void>;
  onError?: (error: unknown) => void;
  onSettled?: () => void;
}): Promise<void> {
  const {
    scope,
    targetId,
    action,
    visibleArticleIds,
    previousState,
    previousSnapshot,
    optimisticState,
    optimisticSnapshot,
    hasLoadedFullText = false,
    silent = false,
    errorToastMessage,
    resolveOnlineState,
    onUndo,
    onOnline,
    onOffline,
    onCompleted,
    onError,
    onSettled,
  } = options;

  const task = (async () => {
    // Start optimistic reader snapshot persistence immediately in a detached
    // task while also dispatching executeArticleTriage without an artificial
    // pre-fetch microtask delay, so early back-navigation (120ms wait) retains
    // the user's triage state before slow network requests finish.
    const prePersistPromise = (async () => {
      if (action === 'boost') {
        await persistReaderStateSnapshot({
          scope,
          targetId,
          state: previousState,
          snapshot: previousSnapshot,
          hasLoadedFullText,
        });
        await applyMutationToCachedArticle(scope, targetId, 'boost', {
          fallbackArticle: previousSnapshot,
        }).catch(() => undefined);
      } else if (action === 'unthumbs_up' && previousState.boosted) {
        await applyMutationToCachedArticle(scope, targetId, 'unthumbs_up', {
          fallbackArticle: previousSnapshot,
          restorePreBoost: true,
        }).catch(() => undefined);
        await persistReaderStateSnapshot({
          scope,
          targetId,
          state: optimisticState,
          snapshot: optimisticSnapshot,
          hasLoadedFullText,
        });
      } else {
        await persistReaderStateSnapshot({
          scope,
          targetId,
          state: optimisticState,
          snapshot: optimisticSnapshot,
          hasLoadedFullText,
        });
      }
    })();

    try {
      const resultPromise = executeArticleTriage({
        articleId: targetId,
        action,
        scope,
        visibleArticleIds,
        cacheSnapshot: optimisticSnapshot,
        previousSnapshot,
        silent,
        ...(onUndo
          ? {
              onUndo: async () => {
                await persistReaderStateSnapshot({
                  scope,
                  targetId,
                  state: previousState,
                  snapshot: previousSnapshot,
                  hasLoadedFullText,
                });
                await onUndo();
              },
            }
          : {}),
      });
      // Prevent unhandled rejection warning while awaiting prePersistPromise first.
      void resultPromise.catch(() => undefined);
      await prePersistPromise;
      const result = await resultPromise;

      if (result.mode === 'online') {
        const resolvedState = resolveOnlineState(result.after);
        await persistReaderStateSnapshot({
          scope,
          targetId,
          state: resolvedState,
          snapshot: optimisticSnapshot,
          hasLoadedFullText,
        });
        await onOnline?.(result, resolvedState);
      } else if (result.mode === 'offline') {
        if (action !== 'boost') {
          await persistReaderStateSnapshot({
            scope,
            targetId,
            state: optimisticState,
            snapshot: optimisticSnapshot,
            hasLoadedFullText,
          });
        }
        await onOffline?.();
      }

      await onCompleted?.(result);
    } catch (err) {
      onError?.(err);
      await persistReaderStateSnapshot({
        scope,
        targetId,
        state: previousState,
        snapshot: previousSnapshot,
        hasLoadedFullText,
      }).catch(() => undefined);
      if (isQuotaExceededError(err)) {
        addToast(OFFLINE_STORAGE_FULL_TOAST_MESSAGE, 'error');
      } else if (errorToastMessage && !isUnauthorizedError(err)) {
        addToast(errorToastMessage, 'error');
      }
    } finally {
      onSettled?.();
    }
  })();

  return trackInFlightReaderTriage(task);
}
