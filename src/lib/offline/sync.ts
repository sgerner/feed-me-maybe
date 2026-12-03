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
    fetchWithCsrf(input, init, options.fetchImpl ?? fetch);
  let replaying = false;
  let queuedReplay: {
    forceSnapshot: boolean;
    prerequisite?: Promise<unknown>;
  } | null = null;
  let pendingSnapshotForce = false;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let retryExpiredSession = true;
  let sawBlockedReplay = false;

  const refreshSnapshot = (force = false) => {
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
      result.state === 'blocked' ||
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
      queuedReplay = {
        forceSnapshot: Boolean(queuedReplay?.forceSnapshot || forceSnapshot),
        prerequisite: prerequisite ?? queuedReplay?.prerequisite,
      };
      return;
    }
    replaying = true;
    clearRetryTimer();
    void (async () => {
      try {
        await prerequisite;
        await getSnapshotRefreshInFlight(normalizedScope);
        const shouldRetryUnauthorized = retryExpiredSession;
        retryExpiredSession = false;
        const result = await replayOfflineMutations(normalizedScope, {
          fetchImpl: replayFetch,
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
        pendingSnapshotForce =
          pendingSnapshotForce ||
          forceSnapshot ||
          result.synced > 0 ||
          result.conflicts > 0 ||
          hasNonAuthBlocked;
        if (isOfflineQueueDrained(result) || hasNonAuthBlocked) {
          const shouldForce = pendingSnapshotForce;
          pendingSnapshotForce = false;
          refreshSnapshot(shouldForce);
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
    const resetPromise = resetPendingOfflineMutations(userScope).catch(() => 0);
    replay(true, resetPromise);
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
      message.scope === userScope &&
      message.result
    ) {
      sawBlockedReplay = message.result.blocked > 0;
      pendingSnapshotForce =
        pendingSnapshotForce ||
        message.result.synced > 0 ||
        message.result.conflicts > 0;
      options.onReplay?.(message.result);
      scheduleRetry(message.result);
      if (isOfflineQueueDrained(message.result) && pendingSnapshotForce) {
        pendingSnapshotForce = false;
        refreshSnapshot(true);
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
  document.addEventListener('visibilitychange', handleVisibilityChange);
  navigator.serviceWorker?.addEventListener('message', handleWorkerMessage);
  replay(true);
  void requestOfflineBackgroundSync(userScope);

  return () => {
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
