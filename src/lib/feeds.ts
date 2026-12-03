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

export type FeedSyncOutcome =
  'completed' | 'skipped' | 'failed' | 'pending' | false;

type FeedRefreshJobResult = {
  skipped?: boolean;
  reason?: string;
  error?: string;
  status?: string;
};

type FeedRefreshJobPayload = {
  id?: string;
  status?: string;
  scheduledAt?: number | null;
  result?: FeedRefreshJobResult | null;
};

function formatSkippedFeedSyncMessage(
  result?: FeedRefreshJobResult | null,
): string {
  if (
    result?.reason === 'feed_disabled' ||
    result?.error === 'Feed is disabled'
  ) {
    return 'Feed sync skipped because this feed is paused';
  }
  if (typeof result?.error === 'string' && result.error.trim().length > 0) {
    return result.error.trim();
  }
  return 'Feed sync skipped';
}

export function getFeedSyncAnnouncement(
  outcome: FeedSyncOutcome | boolean | void,
): string {
  if (outcome === 'skipped') {
    return 'Feed sync skipped because this feed is paused.';
  }
  if (outcome === 'pending') {
    return 'Feed sync is queued.';
  }
  if (outcome === 'failed' || outcome === false) {
    return 'Feed sync failed.';
  }
  return 'Feed sync finished.';
}

export function buildFeedFirstPageHref(
  feedId: string,
  options: {
    unreadOnly?: boolean;
    sort?: string | null;
    showHiddenContent?: boolean;
    currentSearch?: string;
  } = {},
): string {
  const source = new URLSearchParams(options.currentSearch ?? '');
  const params = new URLSearchParams();
  const unread = options.unreadOnly ?? source.get('unread') === '1';
  const sort = options.sort ?? source.get('sort');
  const showHidden =
    options.showHiddenContent ?? source.get('showHidden') === '1';

  if (unread) params.set('unread', '1');
  if (sort && sort !== 'ranked') params.set('sort', sort);
  if (showHidden) params.set('showHidden', '1');

  const query = params.toString();
  const basePath = `/feeds/${encodeURIComponent(feedId)}`;
  return query ? `${basePath}?${query}` : basePath;
}

export function formatSavedBookmarkDeleteWarning(
  savedCount: number,
  feedCount = 1,
): string {
  const safeSaved = Math.max(0, Math.floor(Number(savedCount || 0)));
  if (safeSaved <= 0) return '';
  return `Warning: This will permanently delete ${safeSaved} saved ${safeSaved === 1 ? 'bookmark' : 'bookmarks'} stored in ${feedCount === 1 ? 'this feed' : 'these feeds'}.`;
}

export function formatClearFeedResultToast(result: {
  cleared?: unknown;
  preservedSaved?: unknown;
}): {
  message: string;
  type: 'success' | 'info';
} {
  const cleared =
    typeof result.cleared === 'number' &&
    Number.isFinite(result.cleared) &&
    result.cleared > 0
      ? Math.floor(result.cleared)
      : 0;
  const preservedSaved =
    typeof result.preservedSaved === 'number' &&
    Number.isFinite(result.preservedSaved) &&
    result.preservedSaved > 0
      ? Math.floor(result.preservedSaved)
      : 0;

  const preservedSuffix =
    preservedSaved > 0
      ? ` · ${preservedSaved} saved ${preservedSaved === 1 ? 'bookmark' : 'bookmarks'} preserved`
      : '';

  if (cleared === 0) {
    return {
      message: `No unsaved stories to clear${preservedSuffix}`,
      type: 'info',
    };
  }

  return {
    message: `Cleared ${cleared} ${cleared === 1 ? 'story' : 'stories'}${preservedSuffix}`,
    type: 'success',
  };
}

export function isErroredFeed(feed: {
  enabled?: boolean | number | null;
  health_status?: string | null;
  error_count?: number | null;
  last_fetch_status?: string | null;
}): boolean {
  if (!feed.enabled) return false;
  return (
    feed.health_status === 'error' ||
    Number(feed.error_count || 0) > 0 ||
    feed.last_fetch_status === 'error'
  );
}

export async function syncFeed(
  feedId: string,
  options: { silent?: boolean } = {},
): Promise<FeedSyncOutcome> {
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
      job?: FeedRefreshJobPayload | null;
      fetch?: { errorMessage?: string } | null;
    };
    const jobId = queued.job?.id;
    if (!jobId) throw new Error('Feed sync response did not include a job');

    const isDeferredSchedule = (scheduledAt?: number | null) =>
      typeof scheduledAt === 'number' &&
      Number.isFinite(scheduledAt) &&
      scheduledAt > Date.now() + 1_500;

    if (queued.job?.status === 'failed') {
      if (!silent) {
        addToast(queued.fetch?.errorMessage || 'Feed sync failed', 'error');
      }
      return 'failed';
    }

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
    let jobResult = queued.job?.result;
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
          job?: FeedRefreshJobPayload | null;
          fetch?: { errorMessage?: string } | null;
        };
        status = detail.job?.status;
        if (detail.job?.result !== undefined) {
          jobResult = detail.job.result;
        }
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
      if (jobResult?.skipped === true) {
        if (!silent) {
          addToast(formatSkippedFeedSyncMessage(jobResult), 'info');
        }
        return 'skipped';
      }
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
