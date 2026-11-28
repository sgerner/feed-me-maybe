import { putRecords } from './db';
import {
  getOfflineMutations,
  replayOfflineMutations,
  requestOfflineBackgroundSync,
} from './outbox';
import { refreshOfflineArticleBodies } from './store';
import type { OfflineReplayResult } from './types';

async function retryUnauthorizedMutations(userScope: string): Promise<void> {
  const mutations = await getOfflineMutations(userScope);
  const unauthorized = mutations.filter(
    (mutation) =>
      mutation.state === 'blocked' && mutation.blockedStatus === 401,
  );
  if (unauthorized.length === 0) return;
  await putRecords(
    'outbox',
    unauthorized.map((mutation) => ({
      ...mutation,
      attempts: 0,
      nextAttemptAt: Date.now(),
      state: 'pending',
      processingAt: undefined,
      lastError: undefined,
      blockedStatus: undefined,
    })),
  );
}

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

  const refreshSnapshot = (force = false) => {
    if (navigator.onLine === false || snapshotRefresh) return;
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
        if (retryExpiredSession) {
          retryExpiredSession = false;
          await retryUnauthorizedMutations(userScope);
        }
        const result = await replayOfflineMutations(userScope);
        options.onReplay?.(result);
        scheduleRetry(result);
        refreshSnapshot(forceSnapshot || result.synced > 0);
      } finally {
        replaying = false;
      }
    })().catch(() => {
      replaying = false;
    });
  };
  const handleOnline = () => {
    clearRetryTimer();
    replay(true);
  };
  const handleVisibilityChange = () => {
    if (document.visibilityState === 'hidden') {
      clearRetryTimer();
      return;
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
  document.addEventListener('visibilitychange', handleVisibilityChange);
  navigator.serviceWorker?.addEventListener('message', handleWorkerMessage);
  replay(true);
  void requestOfflineBackgroundSync(userScope);

  return () => {
    window.removeEventListener('online', handleOnline);
    document.removeEventListener('visibilitychange', handleVisibilityChange);
    clearRetryTimer();
    navigator.serviceWorker?.removeEventListener(
      'message',
      handleWorkerMessage,
    );
  };
}
