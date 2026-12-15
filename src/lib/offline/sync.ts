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
import { abortActiveHeroImagePrefetches } from './store';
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
  const baseFetch: typeof fetch = options.fetchImpl ?? fetch;
  const replayFetch: typeof fetch = (input, init) => {
    const method = init?.method?.toUpperCase() ?? 'GET';
    if (method === 'GET' || method === 'HEAD') {
      return baseFetch(input, init);
    }
    return fetchWithCsrf(input, { ...init, timeoutMs: null }, baseFetch);
  };
  const snapshotFetch: typeof fetch = (input, init) => {
    const method = init?.method?.toUpperCase() ?? 'GET';
    if (method === 'GET' || method === 'HEAD') {
      return baseFetch(input, init);
    }
    return fetchWithCsrf(input, { ...init, timeoutMs: 15_000 }, baseFetch);
  };
  let replaying = false;
  let queuedReplay:
    | {
        forceSnapshot: boolean;
        resumeAuth: boolean;
        prerequisite?: Promise<unknown>;
      }
    | undefined;
  let pendingSnapshotForce = false;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;

  const refreshSnapshot = (force = false): Promise<boolean> => {
    if (disposed || navigator.onLine === false) {
      return Promise.resolve(false);
    }
    return refreshCachedSnapshot(normalizedScope, {
      force,
      fetchImpl: snapshotFetch,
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
    replayOptions: {
      forceSnapshot?: boolean;
      resumeAuth?: boolean;
      prerequisite?: Promise<unknown>;
    } = {},
  ) => {
    const {
      forceSnapshot = false,
      resumeAuth = false,
      prerequisite,
    } = replayOptions;
    if (
      disposed ||
      navigator.onLine === false ||
      document.visibilityState === 'hidden'
    ) {
      return;
    }
    if (replaying) {
      const prevPrerequisite = queuedReplay?.prerequisite;
      queuedReplay = {
        forceSnapshot: Boolean(queuedReplay?.forceSnapshot || forceSnapshot),
        resumeAuth: Boolean(queuedReplay?.resumeAuth || resumeAuth),
        prerequisite:
          prevPrerequisite && prerequisite
            ? Promise.all([prevPrerequisite, prerequisite])
            : (prerequisite ?? prevPrerequisite),
      };
      return;
    }
    replaying = true;
    pendingSnapshotForce = pendingSnapshotForce || forceSnapshot;
    clearRetryTimer();
    void (async () => {
      try {
        await prerequisite;
        await getSnapshotRefreshInFlight(normalizedScope);
        const result = await replayOfflineMutations(normalizedScope, {
          fetchImpl: replayFetch,
          resumeUnauthorized: resumeAuth,
        });
        if (disposed) return;
        options.onReplay?.(result);
        scheduleRetry(result);
        const statusAfterReplay =
          result.blocked > 0 && result.needsSignIn === undefined
            ? await getOfflineSyncStatus(normalizedScope)
            : null;
        const hasNonAuthBlocked =
          result.blocked > 0 &&
          !(result.needsSignIn ?? statusAfterReplay?.needsSignIn ?? false);
        if (result.rollbackDetected && !result.needsSignIn) {
          pendingSnapshotForce = false;
          if (!(await refreshSnapshot(true))) pendingSnapshotForce = true;
        } else if (isOfflineQueueDrained(result) || hasNonAuthBlocked) {
          const forceRefresh =
            pendingSnapshotForce ||
            result.synced > 0 ||
            result.conflicts > 0 ||
            hasNonAuthBlocked;
          pendingSnapshotForce = false;
          if (forceRefresh) {
            if (!(await refreshSnapshot(true))) pendingSnapshotForce = true;
          } else {
            void refreshSnapshot(false);
          }
        }
      } finally {
        replaying = false;
        if (
          !disposed &&
          queuedReplay &&
          navigator.onLine !== false &&
          document.visibilityState !== 'hidden'
        ) {
          const nextReplay = queuedReplay;
          queuedReplay = undefined;
          replay(nextReplay);
        } else if (disposed) {
          queuedReplay = undefined;
        }
      }
    })();
  };
  const handleOnline = () => {
    clearRetryTimer();
    const resetPromise = resetPendingOfflineMutations(normalizedScope).catch(
      () => 0,
    );
    replay({
      forceSnapshot: true,
      resumeAuth: true,
      prerequisite: resetPromise,
    });
  };
  const handleReplayWake = (event?: Event) => {
    if (event?.type === 'feed-me-maybe:replay-outbox') {
      const detail = (
        event as CustomEvent<{ resumeAuth?: boolean; scope?: string } | null>
      ).detail;
      if (typeof detail?.scope === 'string' && detail.scope.trim().length > 0) {
        let targetScope: string;
        try {
          targetScope = normalizeOfflineScope(detail.scope);
        } catch {
          return;
        }
        if (targetScope !== normalizedScope) {
          return;
        }
      }
      replay({ resumeAuth: Boolean(detail?.resumeAuth) });
      return;
    }
    replay({ resumeAuth: false });
  };
  const handleOffline = () => {
    pendingSnapshotForce = true;
    clearRetryTimer();
    abortActiveHeroImagePrefetches();
  };
  const handleVisibilityChange = () => {
    if (document.visibilityState === 'hidden') {
      clearRetryTimer();
      return;
    }
    replay({ resumeAuth: true });
  };
  const handleFocus = () => {
    if (document.visibilityState === 'hidden') return;
    replay({ resumeAuth: true });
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
      (message.scope === normalizedScope ||
        message.scope === userScope ||
        (typeof message.scope === 'string' &&
          normalizeOfflineScope(message.scope) === normalizedScope)) &&
      message.result
    ) {
      options.onReplay?.(message.result);
      scheduleRetry(message.result);
      if (
        (isOfflineQueueDrained(message.result) &&
          (message.result.synced > 0 || message.result.conflicts > 0)) ||
        message.result.rollbackDetected
      ) {
        void refreshSnapshot(true);
      }
      return;
    }
    if (
      message?.type === 'FEED_ME_MAYBE_REPLAY_OUTBOX' &&
      (!message.scope ||
        message.scope === normalizedScope ||
        message.scope === userScope ||
        normalizeOfflineScope(message.scope) === normalizedScope)
    ) {
      replay({ resumeAuth: false });
    }
  };

  window.addEventListener('online', handleOnline);
  window.addEventListener('focus', handleFocus);
  window.addEventListener('feed-me-maybe:new-articles', handleReplayWake);
  window.addEventListener('feed-me-maybe:replay-outbox', handleReplayWake);
  window.addEventListener('offline', handleOffline);
  document.addEventListener('visibilitychange', handleVisibilityChange);
  navigator.serviceWorker?.addEventListener('message', handleWorkerMessage);
  replay({ forceSnapshot: true, resumeAuth: true });
  void requestOfflineBackgroundSync(normalizedScope);

  return () => {
    disposed = true;
    queuedReplay = undefined;
    window.removeEventListener('online', handleOnline);
    window.removeEventListener('focus', handleFocus);
    window.removeEventListener('feed-me-maybe:new-articles', handleReplayWake);
    window.removeEventListener('feed-me-maybe:replay-outbox', handleReplayWake);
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
