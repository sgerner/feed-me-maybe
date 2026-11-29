import { addToast } from '#lib/stores/toast.svelte.ts';
import { redirectToLoginOnUnauthorized } from '#lib/client/auth.ts';
import { fetchWithCsrf } from '#lib/client/csrf.ts';

let syncRequest: Promise<boolean> | null = null;
let lastSilentSyncAt = 0;
const SILENT_SYNC_COOLDOWN_MS = 30_000;

function isOffline() {
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}

function prefersReducedNetworkActivity() {
  if (typeof navigator === 'undefined') return false;
  const connection = (
    navigator as Navigator & {
      connection?: { saveData?: boolean };
    }
  ).connection;
  return connection?.saveData === true;
}

export async function syncFeeds(options: { silent?: boolean } = {}) {
  const { silent = false } = options;
  if (syncRequest) return syncRequest;
  if (isOffline()) return false;
  if (silent && prefersReducedNetworkActivity()) return true;
  if (silent && Date.now() - lastSilentSyncAt < SILENT_SYNC_COOLDOWN_MS) {
    return true;
  }

  if (silent) lastSilentSyncAt = Date.now();
  syncRequest = (async () => {
    try {
      const res = await fetchWithCsrf('/api/feeds/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ force: !silent }),
      });
      if (res.status === 401) {
        if (!silent) {
          await redirectToLoginOnUnauthorized();
        }
        return false;
      }
      if (res.ok && !silent) {
        addToast('Syncing feeds in background', 'success');
      }
      return res.ok;
    } catch {
      if (!silent) addToast('Sync failed', 'error');
      return false;
    } finally {
      syncRequest = null;
    }
  })();

  return syncRequest;
}

export async function syncFeed(
  feedId: string,
  options: { silent?: boolean } = {},
): Promise<'completed' | 'failed' | 'pending' | false> {
  const { silent = false } = options;
  if (isOffline()) return false;
  try {
    const res = await fetchWithCsrf(`/api/feeds/${feedId}/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ force: !silent }),
    });
    if (res.status === 401) {
      if (!silent) {
        await redirectToLoginOnUnauthorized();
      }
      return false;
    }
    if (!res.ok) {
      const errBody = (await res.json().catch(() => null)) as {
        error?: string;
        skipped?: boolean;
        reason?: string;
      } | null;
      if (
        res.status === 409 ||
        errBody?.skipped === true ||
        errBody?.reason === 'feed_disabled'
      ) {
        if (!silent) {
          addToast(
            errBody?.error || 'Feed is paused. Enable it before refreshing.',
            'info',
          );
        }
        return false;
      }
      throw new Error(errBody?.error || 'Feed sync request failed');
    }
    if (silent) return 'pending';

    type SyncJobSnapshot = {
      id?: string;
      status?: string;
      attempts?: number;
      errorMessage?: string;
      scheduledAt?: number | null;
      result?: {
        retryAt?: number | null;
        skipped?: boolean;
        reason?: string;
        status?: string;
        error?: string;
      } | null;
    };

    const queued = (await res.json()) as {
      skipped?: boolean;
      reason?: string;
      error?: string;
      job?: SyncJobSnapshot | null;
      fetch?: { errorMessage?: string } | null;
      health?: { status?: string; enabled?: boolean } | null;
    };

    if (
      queued.skipped === true ||
      queued.reason === 'feed_disabled' ||
      queued.health?.enabled === false ||
      queued.health?.status === 'disabled'
    ) {
      if (!silent) {
        addToast(
          queued.error || 'Feed is paused. Enable it before refreshing.',
          'info',
        );
      }
      return false;
    }

    const jobId = queued.job?.id;
    if (!jobId) throw new Error('Feed sync response did not include a job');

    const isDeferredSchedule = (scheduledAt?: number | null) =>
      typeof scheduledAt === 'number' &&
      Number.isFinite(scheduledAt) &&
      scheduledAt > Date.now() + 1_500;

    const hasActiveRetryAtLock = (job?: SyncJobSnapshot | null) =>
      typeof job?.result?.retryAt === 'number' &&
      Number.isFinite(job.result.retryAt) &&
      job.result.retryAt > Date.now() + 1_500;

    const handleCompletedJob = (
      job?: SyncJobSnapshot | null,
    ): 'completed' | 'pending' | false => {
      if (job?.result?.skipped === true) {
        if (job.result.status === 'already_running') {
          if (!silent) addToast('Feed sync is already in progress', 'info');
          return 'pending';
        }
        if (!silent) {
          addToast(
            typeof job.result.error === 'string' && job.result.error
              ? job.result.error
              : 'Feed is paused. Enable it before refreshing.',
            'info',
          );
        }
        return false;
      }
      if (!silent) addToast('Feed sync finished', 'success');
      return 'completed';
    };

    const initialAttempts = Number(queued.job?.attempts ?? 0);

    if (queued.job?.status === 'failed') {
      if (!silent) {
        addToast(
          queued.job.errorMessage ||
            queued.fetch?.errorMessage ||
            'Feed sync failed',
          'error',
        );
      }
      return 'failed';
    }

    if (queued.job?.status === 'completed') {
      return handleCompletedJob(queued.job);
    }

    if (queued.job?.status === 'queued') {
      if (queued.job.errorMessage && !hasActiveRetryAtLock(queued.job)) {
        if (!silent) {
          addToast(queued.job.errorMessage, 'error');
        }
        return 'failed';
      }
      if (
        hasActiveRetryAtLock(queued.job) ||
        isDeferredSchedule(queued.job.scheduledAt)
      ) {
        if (!silent) {
          addToast('Feed sync is deferred by upstream rate limit', 'info');
        }
        return 'pending';
      }
    }

    const deadline = Date.now() + 30_000;
    let status = queued.job?.status;
    let latestJob: SyncJobSnapshot | null | undefined = queued.job;
    while (
      status !== 'completed' &&
      status !== 'failed' &&
      Date.now() < deadline
    ) {
      await new Promise((resolve) => setTimeout(resolve, 750));
      try {
        const poll = await fetch(
          `/api/feeds/${encodeURIComponent(feedId)}/refresh?jobId=${encodeURIComponent(jobId)}`,
          {
            cache: 'no-store',
            signal: AbortSignal.timeout(10_000),
          },
        );
        if (poll.status === 401) {
          if (!silent) {
            await redirectToLoginOnUnauthorized();
          }
          return false;
        }
        if (poll.status === 404) {
          if (!silent) addToast('Feed sync was cancelled', 'info');
          return false;
        }
        if (!poll.ok) break;
        const detail = (await poll.json()) as {
          job?: SyncJobSnapshot | null;
          fetch?: { errorMessage?: string } | null;
        };
        latestJob = detail.job;
        status = detail.job?.status;
        if (status === 'failed') {
          if (!silent) {
            addToast(
              detail.job?.errorMessage ||
                detail.fetch?.errorMessage ||
                'Feed sync failed',
              'error',
            );
          }
          return 'failed';
        }
        if (status === 'queued') {
          const attemptedAndRetried =
            Number(detail.job?.attempts ?? 0) > initialAttempts ||
            Boolean(detail.job?.errorMessage);
          if (attemptedAndRetried) {
            if (!silent) {
              addToast(
                detail.job?.errorMessage ||
                  detail.fetch?.errorMessage ||
                  'Feed sync failed',
                'error',
              );
            }
            return 'failed';
          }
          if (
            hasActiveRetryAtLock(detail.job) ||
            isDeferredSchedule(detail.job?.scheduledAt)
          ) {
            if (!silent) {
              addToast('Feed sync is deferred by upstream rate limit', 'info');
            }
            return 'pending';
          }
        }
      } catch {
        // Keep polling after a transient connection failure until the bounded wait ends.
      }
    }

    if (status === 'completed') {
      return handleCompletedJob(latestJob);
    }
    if (!silent) addToast('Feed sync is still queued or running', 'info');
    return 'pending';
  } catch {
    if (!silent) {
      addToast('Sync failed', 'error');
    }
    return false;
  }
}
