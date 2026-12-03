import { tick } from 'svelte';
import { addToast, type ToastAction } from '#lib/stores/toast.svelte.ts';
import { redirectToLoginOnUnauthorized } from '#lib/client/auth.ts';
import { fetchWithCsrf } from '#lib/client/csrf.ts';
import {
  reconcileCachedFeed,
  refreshOfflineArticleBodies,
} from '#lib/offline/index.ts';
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

export type UpdatedOpmlFeed = {
  id: string;
  enabled: boolean;
  title: string | null;
  category?: string;
  openMode: string | null;
};

export type OpmlImportResult = {
  imported: number;
  added: number;
  updated: number;
  unchanged: number;
  errors: string[];
  updatedFeeds?: UpdatedOpmlFeed[];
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
  userScope?: string;
  isBusy?: () => boolean;
  setBusy?: (busy: boolean) => void;
  onStart?: () => void;
  onResult?: (result: OpmlImportResult) => void | Promise<void>;
  onError?: (message: string) => void | Promise<void>;
  onInspectErrors?: () => void | Promise<void>;
  onImported?: (result: OpmlImportResult) => void | Promise<void>;
  trigger?: FocusTargetResolver;
  fallbackFocus?: FocusTargetResolver | ReadonlyArray<FocusTargetResolver>;
};

function toNonNegativeInt(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0
    ? value
    : 0;
}

function parseUpdatedFeeds(raw: unknown): UpdatedOpmlFeed[] {
  if (!Array.isArray(raw)) return [];
  const parsed: UpdatedOpmlFeed[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const candidate = entry as {
      id?: unknown;
      enabled?: unknown;
      title?: unknown;
      category?: unknown;
      openMode?: unknown;
    };
    if (typeof candidate.id !== 'string' || !candidate.id) continue;
    parsed.push({
      id: candidate.id,
      enabled: Boolean(candidate.enabled),
      title: typeof candidate.title === 'string' ? candidate.title : null,
      ...(typeof candidate.category === 'string'
        ? { category: candidate.category }
        : {}),
      openMode:
        typeof candidate.openMode === 'string' ? candidate.openMode : null,
    });
  }
  return parsed;
}

export function formatOpmlImportSummary(result: OpmlImportResult): {
  message: string;
  tone: 'success' | 'warning' | 'error' | 'info';
} {
  const failedCount = result.errors.length;
  const changedCount = result.added + result.updated;
  const countsParts = [
    `${result.added} added`,
    `${result.updated} updated`,
    `${result.unchanged} unchanged`,
    ...(failedCount > 0 ? [`${failedCount} failed`] : []),
  ];
  const countsSummary = countsParts.join(', ');

  if (failedCount > 0 && changedCount > 0) {
    return {
      message: `OPML import partially succeeded: ${countsSummary}.`,
      tone: 'warning',
    };
  }
  if (failedCount > 0) {
    return {
      message: `OPML import failed: ${countsSummary}.`,
      tone: 'error',
    };
  }
  if (changedCount > 0) {
    return {
      message: `OPML imported: ${countsSummary}.`,
      tone: 'success',
    };
  }
  return {
    message: `No changes needed: ${countsSummary}.`,
    tone: 'info',
  };
}

export async function reconcileOpmlOfflineCache(
  userScope: string | undefined,
  result: OpmlImportResult,
): Promise<void> {
  if (result.added + result.updated <= 0 && result.imported <= 0) return;
  const scope = userScope?.trim() || 'admin';
  for (const feed of result.updatedFeeds ?? []) {
    await reconcileCachedFeed(scope, feed.id, {
      type: 'update',
      enabled: feed.enabled,
      title: feed.title,
      ...(feed.category !== undefined ? { category: feed.category } : {}),
      openMode: feed.openMode,
    }).catch(() => undefined);
  }
  await refreshOfflineArticleBodies(scope).catch(() => false);
}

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
        added?: unknown;
        updated?: unknown;
        unchanged?: unknown;
        errors?: unknown;
        updatedFeeds?: unknown;
      } | null;
      if (!raw || typeof raw !== 'object') {
        throw new Error('Invalid OPML import response');
      }

      const hasStructuredCounts =
        raw.added !== undefined ||
        raw.updated !== undefined ||
        raw.unchanged !== undefined;
      const rawImported = toNonNegativeInt(raw.imported);
      const added = hasStructuredCounts
        ? toNonNegativeInt(raw.added)
        : rawImported;
      const updated = toNonNegativeInt(raw.updated);
      const unchanged = toNonNegativeInt(raw.unchanged);
      const imported =
        raw.imported !== undefined ? rawImported : added + updated;
      const errors = Array.isArray(raw.errors)
        ? raw.errors.filter(
            (message): message is string => typeof message === 'string',
          )
        : [];
      const updatedFeeds = parseUpdatedFeeds(raw.updatedFeeds);

      await options.onSuccess?.({
        imported,
        added,
        updated,
        unchanged,
        errors,
        ...(updatedFeeds.length > 0 ? { updatedFeeds } : {}),
      });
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
    onStart: options.onStart,
    trigger: options.trigger,
    fallbackFocus: options.fallbackFocus,
    onHttpError: async (message) => {
      const resolved = message || 'Could not import OPML.';
      await options.onError?.(resolved);
      addToast(resolved, 'error');
    },
    onNetworkError: async () => {
      const resolved = 'Could not import OPML. Please try again.';
      await options.onError?.(resolved);
      addToast(resolved, 'error');
    },
    onSuccess: async (result) => {
      await options.onResult?.(result);

      const summary = formatOpmlImportSummary(result);
      const action: ToastAction | undefined =
        result.errors.length > 0 && options.onInspectErrors
          ? {
              label: 'View errors',
              run: options.onInspectErrors,
            }
          : undefined;
      addToast(summary.message, summary.tone, 3000, action);

      if (result.added + result.updated > 0 || result.imported > 0) {
        await reconcileOpmlOfflineCache(options.userScope, result);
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
