import { fetchWithCsrf } from '#lib/client/csrf.ts';
import {
  clearOfflinePrivateData,
  getOfflineMutations,
  replayOfflineMutations,
} from '#lib/offline/index.ts';
import { addToast } from '#lib/stores/toast.svelte.ts';

const INTERNAL_ORIGIN = 'http://feed-me-maybe.local';

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/** Sanitize a client route into a safe same-origin post-login return path. */
export function sanitizeClientReturnTo(value: unknown): string {
  if (
    typeof value !== 'string' ||
    !value.startsWith('/') ||
    value.startsWith('//') ||
    value.includes('\\') ||
    hasControlChars(value)
  ) {
    return '/';
  }

  try {
    const target = new URL(value, INTERNAL_ORIGIN);
    if (
      target.origin !== INTERNAL_ORIGIN ||
      target.pathname.startsWith('//') ||
      target.pathname.includes('\\')
    ) {
      return '/';
    }
    if (
      target.pathname === '/login' ||
      target.pathname.startsWith('/login/') ||
      target.pathname === '/api' ||
      target.pathname.startsWith('/api/')
    ) {
      return '/';
    }
    return `${target.pathname}${target.search}${target.hash}`;
  } catch {
    return '/';
  }
}

export function buildSignInHref(pathname: string, search = ''): string {
  const returnTo = sanitizeClientReturnTo(`${pathname}${search}`);
  const params = new URLSearchParams();
  params.set('returnTo', returnTo);
  return `/login?${params.toString()}`;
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
