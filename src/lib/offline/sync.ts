import { normalizeOfflineScope } from './db';
import {
  getOfflineSyncStatus,
  getSnapshotRefreshInFlight,
  isOfflineQueueDrained,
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

  let disposed = false;
  const normalizedScope = normalizeOfflineScope(userScope);
  let replaying = false;
  let queuedReplay: { forceSnapshot: boolean; resumeAuth: boolean } | undefined;
  let pendingSnapshotForce = false;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;

  const refreshSnapshot = (force = false) => {
    if (disposed || navigator.onLine === false) return;
    void refreshCachedSnapshot(normalizedScope, {
      force,
      fetchImpl: options.fetchImpl,
    });
  };

  const clearRetryTimer = () => {
    if (retryTimer !== undefined) clearTimeout(retryTimer);
    retryTimer = undefined;
  };

  const scheduleRetry = (result: OfflineReplayResult) => {
    clearRetryTimer();
    if (
      disposed ||
      !result.nextAttemptAt ||
      navigator.onLine === false ||
      document.visibilityState === 'hidden'
    ) {
      return;
    }
    retryTimer = setTimeout(
      () => replay({ resumeAuth: false }),
      Math.max(0, result.nextAttemptAt - Date.now()),
    );
  };

  const replay = (
    replayOptions: { forceSnapshot?: boolean; resumeAuth?: boolean } = {},
  ) => {
    const { forceSnapshot = false, resumeAuth = false } = replayOptions;
    if (
      disposed ||
      navigator.onLine === false ||
      document.visibilityState === 'hidden'
    ) {
      return;
    }
    if (replaying) {
      queuedReplay = {
        forceSnapshot: Boolean(queuedReplay?.forceSnapshot || forceSnapshot),
        resumeAuth: Boolean(queuedReplay?.resumeAuth || resumeAuth),
      };
      return;
    }
    replaying = true;
    pendingSnapshotForce = pendingSnapshotForce || forceSnapshot;
    clearRetryTimer();
    void (async () => {
      try {
        await getSnapshotRefreshInFlight(normalizedScope);
        const result = await replayOfflineMutations(normalizedScope, {
          fetchImpl: options.fetchImpl,
          resumeUnauthorized: resumeAuth,
        });
        if (disposed) return;
        options.onReplay?.(result);
        scheduleRetry(result);
        if (isOfflineQueueDrained(result)) {
          const statusAfterReplay =
            result.blocked > 0 && result.needsSignIn === undefined
              ? await getOfflineSyncStatus(normalizedScope)
              : null;
          const hasNonAuthBlocked =
            result.blocked > 0 &&
            !(result.needsSignIn ?? statusAfterReplay?.needsSignIn ?? false);
          const forceRefresh =
            pendingSnapshotForce ||
            result.synced > 0 ||
            result.conflicts > 0 ||
            hasNonAuthBlocked;
          pendingSnapshotForce = false;
          refreshSnapshot(forceRefresh);
        }
      } finally {
        replaying = false;
        if (!disposed && queuedReplay) {
          const nextReplay = queuedReplay;
          queuedReplay = undefined;
          replay(nextReplay);
        }
      }
    })().catch(() => {
      replaying = false;
    });
  };
  const handleOnline = () => {
    clearRetryTimer();
    replay({ forceSnapshot: true, resumeAuth: true });
  };
  const handleVisibilityChange = () => {
    if (document.visibilityState === 'hidden') {
      clearRetryTimer();
      return;
    }
    replay({ resumeAuth: true });
  };
  const unsubscribeDismissed = onOutboxDismissed((detail) => {
    if (!detail.refreshed && detail.scope === normalizedScope) {
      refreshSnapshot(true);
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
      (message.scope === normalizedScope || message.scope === userScope) &&
      message.result
    ) {
      options.onReplay?.(message.result);
      scheduleRetry(message.result);
      if (
        isOfflineQueueDrained(message.result) &&
        (message.result.synced > 0 || message.result.conflicts > 0)
      ) {
        refreshSnapshot(true);
      }
      return;
    }
    if (
      message?.type === 'FEED_ME_MAYBE_REPLAY_OUTBOX' &&
      (!message.scope ||
        message.scope === normalizedScope ||
        message.scope === userScope)
    ) {
      replay({ resumeAuth: false });
    }
  };

  window.addEventListener('online', handleOnline);
  document.addEventListener('visibilitychange', handleVisibilityChange);
  navigator.serviceWorker?.addEventListener('message', handleWorkerMessage);
  replay({ forceSnapshot: true, resumeAuth: true });
  void requestOfflineBackgroundSync(normalizedScope);

  return () => {
    disposed = true;
    queuedReplay = undefined;
    window.removeEventListener('online', handleOnline);
    unsubscribeDismissed();
    document.removeEventListener('visibilitychange', handleVisibilityChange);
    clearRetryTimer();
    navigator.serviceWorker?.removeEventListener(
      'message',
      handleWorkerMessage,
    );
  };
}
