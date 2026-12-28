import { clearSessionExpired, markSessionExpired } from './session-auth.ts';

const CSRF_COOKIE_NAME = 'feed-me-maybe-csrf';
const CSRF_HEADER_NAME = 'x-csrf-token';

/**
 * Add the double-submit token to browser mutations. The server also accepts
 * same-origin Fetch Metadata, but the explicit token keeps native browsers
 * and installed PWAs consistent when Origin is omitted.
 */
function getCsrfToken(): string | null {
  if (typeof document === 'undefined' || typeof document.cookie !== 'string') {
    return null;
  }

  const prefix = `${CSRF_COOKIE_NAME}=`;
  const cookie = document.cookie
    .split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith(prefix));

  if (!cookie) return null;

  try {
    return decodeURIComponent(cookie.slice(prefix.length));
  } catch {
    return null;
  }
}

function csrfHeaders(headers?: HeadersInit): Headers {
  const next = new Headers(headers);
  const token = getCsrfToken();
  if (token) next.set(CSRF_HEADER_NAME, token);
  return next;
}

export const DEFAULT_CSRF_FETCH_TIMEOUT_MS = 15_000;
export const FEED_DISCOVERY_TIMEOUT_MS = 30_000;

export type CsrfRequestInit = RequestInit & {
  timeoutMs?: number | null;
  skipSessionExpiryHook?: boolean;
};

export async function fetchWithCsrf(
  input: RequestInfo | URL,
  init: CsrfRequestInit = {},
  fetchImpl?: typeof fetch,
): Promise<Response> {
  const effectiveFetch = fetchImpl ?? fetch;
  const { timeoutMs, skipSessionExpiryHook = false, ...requestInit } = init;
  const notifySessionAuth = (res: Response): Response => {
    if (!skipSessionExpiryHook) {
      if (res.status === 401) {
        markSessionExpired();
      } else if (res.ok) {
        clearSessionExpired();
      }
    }
    return res;
  };
  const canRetryBody = !(
    typeof ReadableStream !== 'undefined' &&
    requestInit.body instanceof ReadableStream
  );
  const retryInput =
    canRetryBody &&
    typeof Request !== 'undefined' &&
    input instanceof Request &&
    requestInit.body === undefined
      ? input.clone()
      : input;
  const baseHeaders =
    requestInit.headers ??
    (typeof Request !== 'undefined' && input instanceof Request
      ? input.headers
      : undefined);

  const createAttemptSignal = (): AbortSignal | undefined => {
    const effectiveTimeoutMs =
      timeoutMs === null
        ? undefined
        : (timeoutMs ??
          (requestInit.signal == null
            ? DEFAULT_CSRF_FETCH_TIMEOUT_MS
            : undefined));
    const timeoutSignal =
      effectiveTimeoutMs !== undefined && effectiveTimeoutMs > 0
        ? AbortSignal.timeout(effectiveTimeoutMs)
        : undefined;
    return requestInit.signal && timeoutSignal
      ? AbortSignal.any([requestInit.signal, timeoutSignal])
      : (requestInit.signal ?? timeoutSignal);
  };

  const createAttemptInit = (headers: Headers): RequestInit => {
    const signal = createAttemptSignal();
    return {
      ...requestInit,
      headers,
      ...(signal ? { signal } : {}),
    };
  };

  const firstHeaders = csrfHeaders(baseHeaders);
  const sentToken = firstHeaders.get(CSRF_HEADER_NAME);
  const response = await effectiveFetch(input, createAttemptInit(firstHeaders));
  if (response.status !== 403 || !canRetryBody || requestInit.signal?.aborted) {
    return notifySessionAuth(response);
  }

  let refreshedToken = getCsrfToken();
  if (!refreshedToken) {
    const refreshSignal = createAttemptSignal();
    await effectiveFetch('/login', {
      method: 'GET',
      credentials: 'include',
      cache: 'no-store',
      ...(refreshSignal ? { signal: refreshSignal } : {}),
    }).catch(() => null);
    if (requestInit.signal?.aborted) {
      return response;
    }
    refreshedToken = getCsrfToken();
  }
  if (!refreshedToken || refreshedToken === sentToken) {
    return response;
  }

  const retryResponse = await effectiveFetch(
    retryInput,
    createAttemptInit(csrfHeaders(baseHeaders)),
  );
  return notifySessionAuth(retryResponse);
}
