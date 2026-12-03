import { normalizeOfflineScope } from './db';
import {
  getOfflineSyncStatus,
  getSnapshotRefreshInFlight,
  onOutboxDismissed,
  refreshCachedSnapshot,
  replayOfflineMutations,
  requestOfflineBackgroundSync,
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
  let replaying = false;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let retryExpiredSession = true;
  let sawBlockedReplay = false;
  let pendingForcedSnapshot = false;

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
      replay,
      Math.max(0, result.nextAttemptAt - Date.now()),
    );
  };

  const replay = (forceSnapshot = false) => {
    if (forceSnapshot) {
      pendingForcedSnapshot = true;
    }
    if (
      replaying ||
      navigator.onLine === false ||
      document.visibilityState === 'hidden'
    ) {
      return;
    }
    replaying = true;
    clearRetryTimer();
    void (async () => {
      const consumedForcedSnapshot = pendingForcedSnapshot;
      pendingForcedSnapshot = false;
      try {
        await getSnapshotRefreshInFlight(normalizedScope);
        const shouldRetryUnauthorized = retryExpiredSession;
        retryExpiredSession = false;
        const result = await replayOfflineMutations(normalizedScope, {
          fetchImpl: options.fetchImpl,
          retryUnauthorized: shouldRetryUnauthorized,
        });
        sawBlockedReplay = result.blocked > 0;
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
        const shouldForceSnapshot =
          consumedForcedSnapshot ||
          result.synced > 0 ||
          result.conflicts > 0 ||
          hasNonAuthBlocked;
        if (shouldForceSnapshot) {
          const refreshed = await refreshSnapshot(true);
          if (!refreshed) {
            pendingForcedSnapshot = true;
          }
        } else {
          void refreshSnapshot(false);
        }
      } catch {
        if (consumedForcedSnapshot) {
          pendingForcedSnapshot = true;
        }
      } finally {
        replaying = false;
      }
    })();
  };
  const handleOnline = () => {
    clearRetryTimer();
    if (sawBlockedReplay) {
      retryExpiredSession = true;
    }
    replay(true);
  };
  const handleOffline = () => {
    pendingForcedSnapshot = true;
    clearRetryTimer();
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
      message.scope === userScope &&
      message.result
    ) {
      options.onReplay?.(message.result);
      if (message.result.synced > 0 || message.result.conflicts > 0) {
        void refreshSnapshot(true);
      }
      return;
    }
    if (
      message?.type === 'FEED_ME_MAYBE_REPLAY_OUTBOX' &&
      (!message.scope || message.scope === userScope)
    ) {
      replay();
    }
  };

  window.addEventListener('online', handleOnline);
  window.addEventListener('offline', handleOffline);
  document.addEventListener('visibilitychange', handleVisibilityChange);
  navigator.serviceWorker?.addEventListener('message', handleWorkerMessage);
  replay(true);
  void requestOfflineBackgroundSync(userScope);

  return () => {
    window.removeEventListener('online', handleOnline);
    window.removeEventListener('offline', handleOffline);
    unsubscribeDismissed();
    document.removeEventListener('visibilitychange', handleVisibilityChange);
    clearRetryTimer();
    navigator.serviceWorker?.removeEventListener(
      'message',
      handleWorkerMessage,
    );
  };
}
