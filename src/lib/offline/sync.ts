import { fetchWithCsrf } from '#lib/client/csrf.ts';
import { normalizeOfflineScope } from './db';
import {
  getOfflineSyncStatus,
  getSnapshotRefreshInFlight,
  isOfflineQueueDrained,
  onOutboxDismissed,
  refreshCachedSnapshot,
  replayOfflineMutations,
  requestOfflineBackgroundSync,
  resetPendingOfflineMutations,
} from './outbox';
import type { OfflineReplayResult } from './types';

export function installOfflineSync(
  userScope: string,
  options: {
    onReplay?: (result: OfflineReplayResult) => void;
    fetchImpl?: typeof fetch;
  } = {},
): () => void {
  if (typeof window === 'undefined') return () => undefined;

  const normalizedScope = normalizeOfflineScope(userScope);
  const replayFetch: typeof fetch = (input, init) =>
    fetchWithCsrf(input, init, options.fetchImpl);
  let replaying = false;
  let queuedReplay: {
    forceSnapshot: boolean;
    prerequisite?: Promise<unknown>;
  } | null = null;
  let pendingSnapshotForce = false;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let retryExpiredSession = true;
  let sawBlockedReplay = false;

  const refreshSnapshot = (force = false): Promise<boolean> =>
    refreshCachedSnapshot(normalizedScope, {
      force,
      fetchImpl: options.fetchImpl,
    });

  const clearRetryTimer = () => {
    if (retryTimer !== undefined) clearTimeout(retryTimer);
    retryTimer = undefined;
  };

  const scheduleRetry = (result: OfflineReplayResult) => {
    clearRetryTimer();
    if (
      !result.nextAttemptAt ||
      navigator.onLine === false ||
      document.visibilityState === 'hidden'
    ) {
      return;
    }
    retryTimer = setTimeout(
      () => replay(),
      Math.max(0, result.nextAttemptAt - Date.now()),
    );
  };

  const replay = (forceSnapshot = false, prerequisite?: Promise<unknown>) => {
    if (navigator.onLine === false || document.visibilityState === 'hidden') {
      return;
    }
    if (replaying) {
      const prevPrerequisite = queuedReplay?.prerequisite;
      queuedReplay = {
        forceSnapshot: Boolean(queuedReplay?.forceSnapshot || forceSnapshot),
        prerequisite:
          prevPrerequisite && prerequisite
            ? Promise.all([prevPrerequisite, prerequisite])
            : (prerequisite ?? prevPrerequisite),
      };
      return;
    }
    replaying = true;
    clearRetryTimer();
    void (async () => {
      try {
        await prerequisite;
        await getSnapshotRefreshInFlight(normalizedScope);
        if (forceSnapshot) {
          await refreshSnapshot(true);
        }
        if (
          queuedReplay &&
          !queuedReplay.forceSnapshot &&
          !queuedReplay.prerequisite
        ) {
          queuedReplay = null;
        }
        const shouldRetryUnauthorized = retryExpiredSession;
        retryExpiredSession = false;
        const result = await replayOfflineMutations(normalizedScope, {
          fetchImpl: options.fetchImpl ? replayFetch : replayFetch,
          retryUnauthorized: shouldRetryUnauthorized,
        });
        sawBlockedReplay = Boolean(result.blocked > 0 || result.needsSignIn);
        options.onReplay?.(result);
        scheduleRetry(result);
        const statusAfterReplay =
          result.blocked > 0
            ? await getOfflineSyncStatus(normalizedScope)
            : null;
        const hasNonAuthBlocked = Boolean(
          statusAfterReplay &&
          result.blocked > 0 &&
          !statusAfterReplay.needsSignIn,
        );
        if (
          result.synced > 0 ||
          result.conflicts > 0 ||
          result.rollbackDetected ||
          hasNonAuthBlocked
        ) {
          pendingSnapshotForce = true;
        }
        if (result.rollbackDetected && !result.needsSignIn) {
          pendingSnapshotForce = false;
          await refreshSnapshot(true);
        } else if (isOfflineQueueDrained(result)) {
          if (pendingSnapshotForce) {
            pendingSnapshotForce = false;
            void refreshSnapshot(true);
          } else if (!forceSnapshot) {
            void refreshSnapshot(false);
          }
        }
      } finally {
        replaying = false;
        if (
          queuedReplay &&
          navigator.onLine !== false &&
          document.visibilityState !== 'hidden'
        ) {
          const next = queuedReplay;
          queuedReplay = null;
          replay(next.forceSnapshot, next.prerequisite);
        } else {
          queuedReplay = null;
        }
      }
    })().catch(() => {
      replaying = false;
      queuedReplay = null;
    });
  };
  const handleOnline = () => {
    clearRetryTimer();
    if (sawBlockedReplay) {
      retryExpiredSession = true;
    }
    const resetPromise = resetPendingOfflineMutations(normalizedScope).catch(
      () => 0,
    );
    replay(true, resetPromise);
  };
  const handleReplayWake = () => {
    replay();
  };
  const handleVisibilityChange = () => {
    if (document.visibilityState === 'hidden') {
      clearRetryTimer();
      return;
    }
    if (sawBlockedReplay) {
      retryExpiredSession = true;
    }
    replay();
  };
  const unsubscribeDismissed = onOutboxDismissed((detail) => {
    if (!detail.refreshed && detail.scope === normalizedScope) {
      void refreshSnapshot(true);
    }
  });
  const handleWorkerMessage = (event: MessageEvent<unknown>) => {
    const message = event.data as {
      type?: string;
      scope?: string;
      result?: OfflineReplayResult;
    } | null;
    if (
      message?.type === 'FEED_ME_MAYBE_OUTBOX_RESULT' &&
      message.scope === normalizedScope &&
      message.result
    ) {
      sawBlockedReplay = Boolean(
        message.result.blocked > 0 || message.result.needsSignIn,
      );
      options.onReplay?.(message.result);
      scheduleRetry(message.result);
      if (
        message.result.synced > 0 ||
        message.result.conflicts > 0 ||
        message.result.rollbackDetected
      ) {
        void refreshSnapshot(true);
      }
      return;
    }
    if (
      message?.type === 'FEED_ME_MAYBE_REPLAY_OUTBOX' &&
      (!message.scope || message.scope === normalizedScope)
    ) {
      replay();
    }
  };

  window.addEventListener('online', handleOnline);
  window.addEventListener('feed-me-maybe:new-articles', handleReplayWake);
  window.addEventListener('feed-me-maybe:replay-outbox', handleReplayWake);
  document.addEventListener('visibilitychange', handleVisibilityChange);
  navigator.serviceWorker?.addEventListener('message', handleWorkerMessage);
  replay(true);
  void requestOfflineBackgroundSync(normalizedScope);

  return () => {
    window.removeEventListener('online', handleOnline);
    window.removeEventListener('feed-me-maybe:new-articles', handleReplayWake);
    window.removeEventListener('feed-me-maybe:replay-outbox', handleReplayWake);
    unsubscribeDismissed();
    document.removeEventListener('visibilitychange', handleVisibilityChange);
    clearRetryTimer();
    navigator.serviceWorker?.removeEventListener(
      'message',
      handleWorkerMessage,
    );
  };
}
