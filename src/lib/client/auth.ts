import { goto } from '$app/navigation';
import { fetchWithCsrf } from '#lib/client/csrf.ts';
import {
  clearOfflinePrivateData,
  getOfflineMutations,
  replayOfflineMutations,
} from '#lib/offline/index.ts';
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
  confirmUnsynced?: (unsyncedCount: number) => boolean;
  onBeforeLogoutRequest?: () => void;
  onAborted?: () => void;
}

function isBrowserOffline(): boolean {
  return typeof navigator !== 'undefined' && navigator.onLine === false;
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

  let remainingMutations = await getOfflineMutations(options.scope).catch(
    () => [],
  );
  if (
    remainingMutations.some(
      (mutation) =>
        mutation.state === 'pending' || mutation.state === 'processing',
    )
  ) {
    await replayOfflineMutations(options.scope).catch(() => undefined);
    remainingMutations = await getOfflineMutations(options.scope).catch(
      () => [],
    );
  }

  if (remainingMutations.length > 0) {
    const confirmUnsynced =
      options.confirmUnsynced ??
      ((unsyncedCount: number) =>
        typeof window !== 'undefined' && typeof window.confirm === 'function'
          ? window.confirm(
              `You have ${unsyncedCount} unsynced offline action${unsyncedCount === 1 ? '' : 's'} that will be lost if you log out now. Log out anyway?`,
            )
          : false);
    if (!confirmUnsynced(remainingMutations.length)) {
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

  await clearOfflinePrivateData();
  return true;
}
