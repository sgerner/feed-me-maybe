import { tick } from 'svelte';
import { addToast } from '#lib/stores/toast.svelte.ts';
import { redirectToLoginOnUnauthorized } from '#lib/client/auth.ts';
import { fetchWithCsrf } from '#lib/client/csrf.ts';
import {
  createFocusGuard,
  isBodyOrMissingFocus,
  type FocusableElement,
  type FocusTargetResolver,
} from '#lib/utils/focus.ts';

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

export type OpmlImportResult = {
  imported: number;
  errors: string[];
};

export type OpmlImportOptions = {
  isBusy?: () => boolean;
  setBusy?: (busy: boolean) => void;
  onStart?: () => void;
  onSuccess?: (result: OpmlImportResult) => void | Promise<void>;
  onHttpError?: (message?: string) => void | Promise<void>;
  onNetworkError?: (error: unknown) => void | Promise<void>;
  trigger?: FocusTargetResolver;
  fallbackFocus?: FocusTargetResolver | ReadonlyArray<FocusTargetResolver>;
};

export type OpmlToastImportOptions = {
  isBusy?: () => boolean;
  setBusy?: (busy: boolean) => void;
  onImported?: (result: OpmlImportResult) => void | Promise<void>;
  trigger?: FocusTargetResolver;
  fallbackFocus?: FocusTargetResolver | ReadonlyArray<FocusTargetResolver>;
};

function resolveOpmlFocusOrigin(
  trigger?: FocusTargetResolver,
): FocusableElement | undefined {
  const candidate = typeof trigger === 'function' ? trigger() : trigger;
  if (candidate && typeof candidate === 'object') {
    return candidate;
  }
  const active: unknown = document.activeElement;
  if (
    !isBodyOrMissingFocus(active, document) &&
    active &&
    typeof active === 'object' &&
    typeof (active as FocusableElement).focus === 'function'
  ) {
    return active as FocusableElement;
  }
  return undefined;
}

export function openOpmlImportPicker(options: OpmlImportOptions = {}): void {
  if (typeof document === 'undefined' || options.isBusy?.()) return;

  const capturedOrigin = resolveOpmlFocusOrigin(options.trigger);
  const focusGuard = createFocusGuard(capturedOrigin);

  const input = document.createElement('input');
  input.type = 'file';
  input.accept = '.opml,.xml';

  let inFlight = false;
  input.onchange = async () => {
    const file = input.files?.[0];
    if (!file || inFlight || options.isBusy?.()) return;

    inFlight = true;
    let redirectedUnauthorized = false;
    options.setBusy?.(true);
    options.onStart?.();

    try {
      const text = await file.text();
      const response = await fetchWithCsrf('/api/opml/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ opml: text }),
      });

      if (response.status === 401) {
        redirectedUnauthorized = true;
        await redirectToLoginOnUnauthorized();
        return;
      }

      if (!response.ok) {
        const errorBody = (await response.json().catch(() => null)) as {
          error?: unknown;
        } | null;
        const errorMessage =
          typeof errorBody?.error === 'string' && errorBody.error
            ? errorBody.error
            : undefined;
        await options.onHttpError?.(errorMessage);
        return;
      }

      const raw = (await response.json()) as {
        imported?: unknown;
        errors?: unknown;
      } | null;
      if (!raw || typeof raw !== 'object') {
        throw new Error('Invalid OPML import response');
      }

      const imported =
        typeof raw.imported === 'number' &&
        Number.isInteger(raw.imported) &&
        raw.imported > 0
          ? raw.imported
          : 0;
      const errors = Array.isArray(raw.errors)
        ? raw.errors.filter(
            (message): message is string => typeof message === 'string',
          )
        : [];

      await options.onSuccess?.({ imported, errors });
    } catch (error) {
      await options.onNetworkError?.(error);
    } finally {
      inFlight = false;
      options.setBusy?.(false);
      if (!redirectedUnauthorized && focusGuard.shouldRestore()) {
        await tick();
        const fallbackTargets = Array.isArray(options.fallbackFocus)
          ? options.fallbackFocus
          : [options.fallbackFocus];
        focusGuard.restore([
          options.trigger ?? capturedOrigin,
          ...fallbackTargets,
        ]);
      }
    }
  };

  input.click();
}

export function importOpmlWithToasts(
  options: OpmlToastImportOptions = {},
): void {
  openOpmlImportPicker({
    isBusy: options.isBusy,
    setBusy: options.setBusy,
    trigger: options.trigger,
    fallbackFocus: options.fallbackFocus,
    onHttpError: (message) => {
      addToast(message || 'Could not import OPML.', 'error');
    },
    onNetworkError: () => {
      addToast('Could not import OPML. Please try again.', 'error');
    },
    onSuccess: async (result) => {
      const importedMessage =
        result.imported > 0
          ? `Imported ${result.imported} feed${result.imported === 1 ? '' : 's'}.`
          : 'No new feeds were imported.';

      if (result.errors.length > 0) {
        addToast(
          `${importedMessage} ${result.errors[0]}`,
          result.imported > 0 ? 'warning' : 'error',
        );
      } else {
        addToast(importedMessage, result.imported > 0 ? 'success' : 'info');
      }

      if (result.imported > 0) {
        await options.onImported?.(result);
      }
    },
  });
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
    if (!res.ok) throw new Error('Feed sync request failed');
    if (silent) return 'pending';
    const queued = (await res.json()) as {
      job?: {
        id?: string;
        status?: string;
        scheduledAt?: number | null;
      };
    };
    const jobId = queued.job?.id;
    if (!jobId) throw new Error('Feed sync response did not include a job');

    const isDeferredSchedule = (scheduledAt?: number | null) =>
      typeof scheduledAt === 'number' &&
      Number.isFinite(scheduledAt) &&
      scheduledAt > Date.now() + 1_500;

    if (
      queued.job?.status === 'queued' &&
      isDeferredSchedule(queued.job?.scheduledAt)
    ) {
      if (!silent) {
        addToast('Feed sync is deferred by upstream rate limit', 'info');
      }
      return 'pending';
    }

    const deadline = Date.now() + 30_000;
    let status = queued.job?.status;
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
        if (!poll.ok) break;
        const detail = (await poll.json()) as {
          job?: { status?: string; scheduledAt?: number | null } | null;
          fetch?: { errorMessage?: string } | null;
        };
        status = detail.job?.status;
        if (status === 'failed') {
          if (!silent) {
            addToast(detail.fetch?.errorMessage || 'Feed sync failed', 'error');
          }
          return 'failed';
        }
        if (
          status === 'queued' &&
          isDeferredSchedule(detail.job?.scheduledAt)
        ) {
          if (!silent) {
            addToast(
              detail.fetch?.errorMessage ||
                'Feed sync is deferred by upstream rate limit',
              'info',
            );
          }
          return 'pending';
        }
      } catch {
        // Keep polling after a transient connection failure until the bounded wait ends.
      }
    }

    if (status === 'completed') {
      if (!silent) addToast('Feed sync finished', 'success');
      return 'completed';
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

export async function retryFeedCrawls(
  feedId: string,
): Promise<{ crawlsRetried: number } | false> {
  if (isOffline()) {
    addToast('Retrying crawls requires an internet connection', 'error');
    return false;
  }
  try {
    const res = await fetchWithCsrf(
      `/api/feeds/${encodeURIComponent(feedId)}/refresh`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ retryCrawls: true }),
      },
    );
    if (res.status === 401) {
      await redirectToLoginOnUnauthorized();
      return false;
    }
    const payload = (await res.json().catch(() => null)) as {
      crawlsRetried?: number;
      error?: string;
    } | null;
    if (!res.ok) {
      addToast(payload?.error || 'Could not retry failed crawls', 'error');
      return false;
    }
    const crawlsRetried = Math.max(0, Number(payload?.crawlsRetried || 0));
    addToast(
      crawlsRetried > 0
        ? `Queued ${crawlsRetried} failed ${crawlsRetried === 1 ? 'crawl' : 'crawls'} for retry`
        : 'No failed crawls to retry',
      crawlsRetried > 0 ? 'success' : 'info',
    );
    return { crawlsRetried };
  } catch {
    addToast('Could not retry failed crawls', 'error');
    return false;
  }
}

export async function retryFailedCrawls(
  options: { limit?: number } = {},
): Promise<{ queued: number; limit: number } | false> {
  if (isOffline()) {
    addToast('Retrying crawls requires an internet connection', 'error');
    return false;
  }
  try {
    const res = await fetchWithCsrf('/api/feeds/crawl-retry', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(
        options.limit !== undefined ? { limit: options.limit } : {},
      ),
    });
    if (res.status === 401) {
      await redirectToLoginOnUnauthorized();
      return false;
    }
    const payload = (await res.json().catch(() => null)) as {
      queued?: number;
      limit?: number;
      error?: string;
    } | null;
    if (!res.ok) {
      addToast(payload?.error || 'Could not retry failed crawls', 'error');
      return false;
    }
    const queued = Math.max(0, Number(payload?.queued || 0));
    const limit = Math.max(1, Number(payload?.limit || 25));
    addToast(
      queued > 0
        ? `Queued ${queued} failed ${queued === 1 ? 'crawl' : 'crawls'} for retry`
        : 'No failed crawls to retry',
      queued > 0 ? 'success' : 'info',
    );
    return { queued, limit };
  } catch {
    addToast('Could not retry failed crawls', 'error');
    return false;
  }
}
