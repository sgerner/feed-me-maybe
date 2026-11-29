import { replayOfflineMutations, requestOfflineBackgroundSync } from './outbox';
import { refreshOfflineArticleBodies } from './store';
import type { OfflineReplayResult } from './types';

export function installOfflineSync(
  userScope: string,
  options: { onReplay?: (result: OfflineReplayResult) => void } = {},
): () => void {
  if (typeof window === 'undefined') return () => undefined;

  let replaying = false;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let lastSnapshotRefreshAt = 0;
  let snapshotRefresh: Promise<boolean> | undefined;
  let retryExpiredSession = true;
  let sawBlockedReplay = false;

  const refreshSnapshot = (force = false): Promise<boolean> => {
    if (navigator.onLine === false) return Promise.resolve(false);
    if (snapshotRefresh) return snapshotRefresh;
    const now = Date.now();
    if (!force && now - lastSnapshotRefreshAt < 5 * 60 * 1_000) {
      return Promise.resolve(false);
    }
    lastSnapshotRefreshAt = now;
    snapshotRefresh = refreshOfflineArticleBodies(userScope).catch(() => false);
    void snapshotRefresh.finally(() => {
      snapshotRefresh = undefined;
    });
    return snapshotRefresh;
  };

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
      try {
        await snapshotRefresh;
        if (forceSnapshot) {
          await refreshSnapshot(true);
        }
        const shouldRetryUnauthorized = retryExpiredSession;
        retryExpiredSession = false;
        const result = await replayOfflineMutations(userScope, {
          retryUnauthorized: shouldRetryUnauthorized,
        });
        sawBlockedReplay = result.blocked > 0;
        options.onReplay?.(result);
        scheduleRetry(result);
        if (result.synced > 0) {
          void refreshSnapshot(true);
        } else if (!forceSnapshot) {
          void refreshSnapshot(false);
        }
      } finally {
        replaying = false;
      }
    })().catch(() => {
      replaying = false;
    });
  };
  const handleOnline = () => {
    clearRetryTimer();
    if (sawBlockedReplay) {
      retryExpiredSession = true;
    }
    replay(true);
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
  window.addEventListener('feed-me-maybe:new-articles', handleReplayWake);
  window.addEventListener('feed-me-maybe:replay-outbox', handleReplayWake);
  document.addEventListener('visibilitychange', handleVisibilityChange);
  navigator.serviceWorker?.addEventListener('message', handleWorkerMessage);
  replay(true);
  void requestOfflineBackgroundSync(userScope);

  return () => {
    window.removeEventListener('online', handleOnline);
    window.removeEventListener('feed-me-maybe:new-articles', handleReplayWake);
    window.removeEventListener('feed-me-maybe:replay-outbox', handleReplayWake);
    document.removeEventListener('visibilitychange', handleVisibilityChange);
    clearRetryTimer();
    navigator.serviceWorker?.removeEventListener(
      'message',
      handleWorkerMessage,
    );
  };
}
