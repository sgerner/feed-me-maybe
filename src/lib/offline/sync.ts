import {
  isOfflineQueueDrained,
  replayOfflineMutations,
  requestOfflineBackgroundSync,
} from './outbox';
import { refreshOfflineArticleBodies } from './store';
import type { OfflineReplayResult } from './types';

export function installOfflineSync(
  userScope: string,
  options: { onReplay?: (result: OfflineReplayResult) => void } = {},
): () => void {
  if (typeof window === 'undefined') return () => undefined;

  let disposed = false;
  let replaying = false;
  let queuedReplay: { forceSnapshot: boolean; resumeAuth: boolean } | undefined;
  let pendingSnapshotForce = false;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let lastSnapshotRefreshAt = 0;
  let snapshotRefresh: Promise<boolean> | undefined;

  const refreshSnapshot = (force = false) => {
    if (disposed || navigator.onLine === false || snapshotRefresh) return;
    const now = Date.now();
    if (!force && now - lastSnapshotRefreshAt < 5 * 60 * 1_000) return;
    lastSnapshotRefreshAt = now;
    snapshotRefresh = refreshOfflineArticleBodies(userScope).catch(() => false);
    void snapshotRefresh.finally(() => {
      snapshotRefresh = undefined;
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
        await snapshotRefresh;
        const result = await replayOfflineMutations(userScope, {
          resumeUnauthorized: resumeAuth,
        });
        if (disposed) return;
        options.onReplay?.(result);
        scheduleRetry(result);
        if (isOfflineQueueDrained(result)) {
          const forceRefresh =
            pendingSnapshotForce || result.synced > 0 || result.conflicts > 0;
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
      (!message.scope || message.scope === userScope)
    ) {
      replay({ resumeAuth: false });
    }
  };

  window.addEventListener('online', handleOnline);
  document.addEventListener('visibilitychange', handleVisibilityChange);
  navigator.serviceWorker?.addEventListener('message', handleWorkerMessage);
  replay({ forceSnapshot: true, resumeAuth: true });
  void requestOfflineBackgroundSync(userScope);

  return () => {
    disposed = true;
    queuedReplay = undefined;
    window.removeEventListener('online', handleOnline);
    document.removeEventListener('visibilitychange', handleVisibilityChange);
    clearRetryTimer();
    navigator.serviceWorker?.removeEventListener(
      'message',
      handleWorkerMessage,
    );
  };
}
