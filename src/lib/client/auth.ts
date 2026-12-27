import { goto } from '$app/navigation';
import { fetchWithCsrf } from '#lib/client/csrf.ts';
import {
  clearSessionExpired,
  isSessionExpired,
  markSessionExpired,
  subscribeSessionAuth,
} from '#lib/client/session-auth.ts';
import type { OfflineMutation } from '#lib/offline/index.ts';
import { buildLoginHref, safeReturnTo } from '#lib/redirect.ts';
import { addToast } from '#lib/stores/toast.svelte.ts';

export {
  clearSessionExpired,
  isSessionExpired,
  markSessionExpired,
  subscribeSessionAuth,
};

/** Sanitize a client route into a safe same-origin post-login return path. */
export function sanitizeClientReturnTo(value: unknown): string {
  return safeReturnTo(value);
}

export function buildSignInHref(
  pathname: string,
  search = '',
  hash = '',
): string {
  return buildLoginHref(`${pathname}${search}${hash}`);
}

export function isSignedInShellActive(
  sessionId: string | null | undefined,
  pathname = '',
  setupComplete: boolean | null | undefined = true,
  isOfflineFallback = false,
): boolean {
  return (
    (Boolean(sessionId) || isOfflineFallback) &&
    setupComplete !== false &&
    pathname !== '/login' &&
    !pathname.startsWith('/login/') &&
    pathname !== '/onboarding' &&
    !pathname.startsWith('/onboarding/')
  );
}

export class UnauthorizedError extends Error {
  readonly status = 401;

  constructor(message = 'Session expired') {
    super(message);
    this.name = 'UnauthorizedError';
  }
}

export function isUnauthorizedError(
  error: unknown,
): error is UnauthorizedError {
  return (
    error instanceof UnauthorizedError ||
    (error instanceof Error && error.name === 'UnauthorizedError')
  );
}

function currentReturnToPath(): string {
  const loc =
    (typeof window !== 'undefined' ? window.location : undefined) ??
    (typeof location !== 'undefined' ? location : undefined);
  if (loc && typeof loc.pathname === 'string') {
    return safeReturnTo(`${loc.pathname}${loc.search ?? ''}${loc.hash ?? ''}`);
  }
  return '/';
}

let activeUnauthorizedRedirect: Promise<void> | null = null;

export function redirectToLoginOnUnauthorized(
  returnTo?: unknown,
): Promise<void> {
  markSessionExpired();
  if (activeUnauthorizedRedirect) {
    return activeUnauthorizedRedirect;
  }

  const resolvedReturnTo =
    returnTo !== undefined ? safeReturnTo(returnTo) : currentReturnToPath();
  const target = buildLoginHref(resolvedReturnTo);

  activeUnauthorizedRedirect = (async () => {
    try {
      addToast('Session expired — please sign in again', 'warning');
      await goto(target, { replace: true });
    } finally {
      activeUnauthorizedRedirect = null;
    }
  })();

  return activeUnauthorizedRedirect;
}

export interface PerformLogoutOptions {
  scope: string;
  confirmUnsynced?: (unsyncedCount: number | null) => boolean;
  onBeforeLogoutRequest?: () => void;
  onServerLoggedOut?: () => void;
  onAborted?: () => void;
  exitShell?: () => void | Promise<void>;
  fetchImpl?: typeof fetch;
}

function isBrowserOffline(): boolean {
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}

function defaultConfirmUnsynced(unsyncedCount: number | null): boolean {
  if (typeof window === 'undefined' || typeof window.confirm !== 'function') {
    return false;
  }
  const message =
    unsyncedCount === null
      ? 'Could not read your offline sync queue. Unsynced offline actions may be lost if you log out now. Log out anyway?'
      : `You have ${unsyncedCount} unsynced offline action${unsyncedCount === 1 ? '' : 's'} that will be lost if you log out now. Log out anyway?`;
  return window.confirm(message);
}

async function exitAuthenticatedShell(): Promise<void> {
  if (
    typeof window !== 'undefined' &&
    typeof window.location?.assign === 'function'
  ) {
    try {
      window.location.assign('/login');
      return;
    } catch {
      // Fall through to SvelteKit navigation when location.assign fails.
    }
  }
  await goto('/login', { replace: true }).catch(() => undefined);
}

const FALLBACK_PRIVATE_CACHE_NAMES = ['feed-me-maybe-article-images-v1'];
const FALLBACK_READING_PROGRESS_KEY = 'feed-me-maybe:reading-progress';
const FALLBACK_SIDEBAR_OPEN_CATEGORIES_KEY =
  'feed-me-maybe:sidebar-open-categories';
const FALLBACK_READER_QUEUE_KEY = 'feed-me-maybe:reader-queue';
const FALLBACK_SESSION_FEED_TOKEN_KEY = 'feed-me-maybe:session-feed-token';
const FALLBACK_ENCLOSURE_QUEUE_KEY = 'fmm:enclosure-queue:v1';
const FALLBACK_SCROLL_PREFIX = 'feed-me-maybe:article-list-scroll:';

function runFallbackWebStorageCleanup(): void {
  if (
    typeof window !== 'undefined' &&
    typeof window.dispatchEvent === 'function'
  ) {
    try {
      window.dispatchEvent(
        new CustomEvent('feed-me-maybe:private-data-cleared'),
      );
    } catch {
      // Ignore event dispatch errors in restricted environments.
    }
  }
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(FALLBACK_READING_PROGRESS_KEY);
      localStorage.removeItem(FALLBACK_SIDEBAR_OPEN_CATEGORIES_KEY);
      localStorage.removeItem(FALLBACK_ENCLOSURE_QUEUE_KEY);
    }
  } catch {
    // Ignore Web Storage access errors after server logout.
  }
  try {
    if (typeof sessionStorage !== 'undefined') {
      sessionStorage.removeItem(FALLBACK_READER_QUEUE_KEY);
      sessionStorage.removeItem(FALLBACK_SESSION_FEED_TOKEN_KEY);
      const scrollKeys: string[] = [];
      for (let index = 0; index < sessionStorage.length; index += 1) {
        const key = sessionStorage.key(index);
        if (key?.startsWith(FALLBACK_SCROLL_PREFIX)) {
          scrollKeys.push(key);
        }
      }
      for (const key of scrollKeys) {
        sessionStorage.removeItem(key);
      }
    }
  } catch {
    // Ignore Web Storage access errors after server logout.
  }
}

async function runFallbackPrivateCacheCleanup(): Promise<void> {
  if (typeof caches === 'undefined') return;
  await Promise.allSettled(
    FALLBACK_PRIVATE_CACHE_NAMES.map((name) => caches.delete(name)),
  );
}

export async function performLogout(
  options: PerformLogoutOptions,
): Promise<boolean> {
  if (isBrowserOffline()) {
    addToast(
      'Cannot log out while offline. Reconnect to sign out safely.',
      'error',
    );
    options.onAborted?.();
    return false;
  }

  let offline: Partial<typeof import('#lib/offline/index.ts')> = {};
  let outboxReadFailed = false;
  try {
    offline = await import('#lib/offline/index.ts');
  } catch {
    outboxReadFailed = true;
  }

  let remainingMutations: OfflineMutation[] = [];
  if (!outboxReadFailed) {
    try {
      if (typeof offline.getOfflineMutations !== 'function') {
        throw new Error('Offline outbox unavailable');
      }
      remainingMutations = await offline.getOfflineMutations(options.scope);
    } catch {
      outboxReadFailed = true;
    }
  }

  if (
    !outboxReadFailed &&
    remainingMutations.some(
      (mutation) =>
        mutation.state === 'pending' || mutation.state === 'processing',
    )
  ) {
    if (typeof offline.replayOfflineMutations === 'function') {
      const replayPromise = options.fetchImpl
        ? offline.replayOfflineMutations(options.scope, {
            fetchImpl: (input, init) =>
              fetchWithCsrf(input, init, options.fetchImpl),
          })
        : offline.replayOfflineMutations(options.scope);
      await replayPromise.catch(() => undefined);
    }
    try {
      if (typeof offline.getOfflineMutations !== 'function') {
        throw new Error('Offline outbox unavailable');
      }
      remainingMutations = await offline.getOfflineMutations(options.scope);
    } catch {
      outboxReadFailed = true;
    }
  }

  if (outboxReadFailed || remainingMutations.length > 0) {
    const unsyncedCount = outboxReadFailed ? null : remainingMutations.length;
    const confirmUnsynced = options.confirmUnsynced ?? defaultConfirmUnsynced;
    let confirmed: boolean;
    try {
      confirmed = confirmUnsynced(unsyncedCount);
    } catch {
      confirmed = false;
    }
    if (!confirmed) {
      options.onAborted?.();
      return false;
    }
  }

  if (isBrowserOffline()) {
    addToast(
      'Cannot log out while offline. Reconnect to sign out safely.',
      'error',
    );
    options.onAborted?.();
    return false;
  }

  options.onBeforeLogoutRequest?.();

  let response: Response;
  try {
    response = options.fetchImpl
      ? await fetchWithCsrf(
          '/api/logout',
          { method: 'POST', credentials: 'include' },
          options.fetchImpl,
        )
      : await fetchWithCsrf('/api/logout', { method: 'POST' });
  } catch {
    addToast(
      'Could not log out. Check your connection and try again.',
      'error',
    );
    options.onAborted?.();
    return false;
  }

  if (!response.ok) {
    addToast('Could not log out. Please try again.', 'error');
    options.onAborted?.();
    return false;
  }

  clearSessionExpired();

  try {
    options.onServerLoggedOut?.();
  } catch {
    // Never abort shell exit after the server accepted logout.
  }

  try {
    if (typeof offline.clearOfflinePrivateData !== 'function') {
      throw new Error('Offline private cleanup unavailable');
    }
    await offline.clearOfflinePrivateData();
  } catch {
    try {
      if (typeof offline.clearReaderWebStorage === 'function') {
        offline.clearReaderWebStorage();
      } else {
        runFallbackWebStorageCleanup();
      }
    } catch {
      runFallbackWebStorageCleanup();
    }
    if (typeof offline.clearPrivateCacheStorage === 'function') {
      await offline
        .clearPrivateCacheStorage()
        .catch(() => runFallbackPrivateCacheCleanup());
    } else {
      await runFallbackPrivateCacheCleanup();
    }
    if (
      typeof navigator !== 'undefined' &&
      navigator.serviceWorker?.controller
    ) {
      try {
        navigator.serviceWorker.controller.postMessage({
          type: 'FEED_ME_MAYBE_CLEAR_PRIVATE_DATA',
        });
      } catch {
        // Ignore worker postMessage errors after server logout.
      }
    }
    addToast(
      'Signed out, though some local offline data could not be cleared.',
      'warning',
    );
  }

  const exit = options.exitShell ?? exitAuthenticatedShell;
  try {
    await exit();
  } catch {
    await exitAuthenticatedShell();
  }

  return true;
}
