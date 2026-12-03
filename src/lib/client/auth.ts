import { goto } from '$app/navigation';
import { fetchWithCsrf } from '#lib/client/csrf.ts';
import type { OfflineMutation } from '#lib/offline/index.ts';
import { buildLoginHref, safeReturnTo } from '#lib/redirect.ts';
import { addToast } from '#lib/stores/toast.svelte.ts';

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
  pathname: string,
): boolean {
  return (
    Boolean(sessionId) &&
    pathname !== '/login' &&
    !pathname.startsWith('/login/')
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

export function currentReturnToPath(): string {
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

export async function exitAuthenticatedShell(): Promise<void> {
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

  const offline: Partial<typeof import('#lib/offline/index.ts')> =
    await import('#lib/offline/index.ts');

  let remainingMutations: OfflineMutation[] = [];
  let outboxReadFailed = false;
  try {
    if (typeof offline.getOfflineMutations !== 'function') {
      throw new Error('Offline outbox unavailable');
    }
    remainingMutations = await offline.getOfflineMutations(options.scope);
  } catch {
    outboxReadFailed = true;
  }

  if (
    !outboxReadFailed &&
    remainingMutations.some(
      (mutation) =>
        mutation.state === 'pending' || mutation.state === 'processing',
    )
  ) {
    if (typeof offline.replayOfflineMutations === 'function') {
      await offline
        .replayOfflineMutations(options.scope)
        .catch(() => undefined);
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
    response = await fetchWithCsrf('/api/logout', { method: 'POST' });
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
      offline.clearReaderWebStorage?.();
    } catch {
      // Ignore Web Storage fallback errors after server logout.
    }
    if (typeof offline.clearPrivateCacheStorage === 'function') {
      await offline.clearPrivateCacheStorage().catch(() => undefined);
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
