import { goto } from '$app/navigation';
import { buildLoginHref, safeReturnTo } from '#lib/redirect.ts';
import { addToast } from '#lib/stores/toast.svelte.ts';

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
