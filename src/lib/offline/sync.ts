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
  const baseFetch: typeof fetch = options.fetchImpl ?? fetch;
  const fetchImpl: typeof fetch = (input, init) => {
    const method = init?.method?.toUpperCase() ?? 'GET';
    if (method === 'GET' || method === 'HEAD') {
      return baseFetch(input, init);
    }
    return fetchWithCsrf(input, { ...init, timeoutMs: null }, baseFetch);
  };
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
      fetchImpl,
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
          fetchImpl,
          retryUnauthorized: shouldRetryUnauthorized,
        });
        sawBlockedReplay = result.blocked > 0 || result.state === 'blocked';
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
        if (isOfflineQueueDrained(result)) {
          const shouldForce = pendingSnapshotForce;
          pendingSnapshotForce = false;
          refreshSnapshot(shouldForce);
        } else if (result.conflicts > 0 || hasNonAuthBlocked) {
          refreshSnapshot(true);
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
  const handleWindowFocus = () => {
    if (!sawBlockedReplay) return;
    retryExpiredSession = true;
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
      sawBlockedReplay =
        message.result.blocked > 0 || message.result.state === 'blocked';
      options.onReplay?.(message.result);
      scheduleRetry(message.result);
      if (
        (message.result.synced > 0 && isOfflineQueueDrained(message.result)) ||
        message.result.conflicts > 0
      ) {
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
  window.addEventListener('focus', handleWindowFocus);
  document.addEventListener('visibilitychange', handleVisibilityChange);
  navigator.serviceWorker?.addEventListener('message', handleWorkerMessage);
  replay(true);
  void requestOfflineBackgroundSync(userScope);

  return () => {
    window.removeEventListener('online', handleOnline);
    window.removeEventListener('focus', handleWindowFocus);
    unsubscribeDismissed();
    document.removeEventListener('visibilitychange', handleVisibilityChange);
    clearRetryTimer();
    navigator.serviceWorker?.removeEventListener(
      'message',
      handleWorkerMessage,
    );
  };
}
