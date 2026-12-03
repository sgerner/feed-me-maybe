const CSRF_COOKIE_NAME = 'feed-me-maybe-csrf';
const CSRF_HEADER_NAME = 'x-csrf-token';

/**
 * Add the double-submit token to browser mutations. The server also accepts
 * same-origin Fetch Metadata, but the explicit token keeps native browsers
 * and installed PWAs consistent when Origin is omitted.
 */
export function getCsrfToken(): string | null {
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

export function csrfHeaders(headers?: HeadersInit): Headers {
  const next = new Headers(headers);
  const token = getCsrfToken();
  if (token) next.set(CSRF_HEADER_NAME, token);
  return next;
}

export const DEFAULT_CSRF_FETCH_TIMEOUT_MS = 15_000;
export const FEED_DISCOVERY_TIMEOUT_MS = 30_000;

export type CsrfRequestInit = RequestInit & {
  timeoutMs?: number | null;
};

export async function fetchWithCsrf(
  input: RequestInfo | URL,
  init: CsrfRequestInit = {},
  fetchImpl: typeof fetch = fetch,
): Promise<Response> {
  const { timeoutMs, ...requestInit } = init;
  const effectiveTimeoutMs =
    timeoutMs === null
      ? undefined
      : (timeoutMs ??
        (requestInit.signal == null
          ? DEFAULT_CSRF_FETCH_TIMEOUT_MS
          : undefined));
  const buildSignal = (): AbortSignal | undefined => {
    const timeoutSignal =
      effectiveTimeoutMs !== undefined && effectiveTimeoutMs > 0
        ? AbortSignal.timeout(effectiveTimeoutMs)
        : undefined;
    return requestInit.signal && timeoutSignal
      ? AbortSignal.any([requestInit.signal, timeoutSignal])
      : (requestInit.signal ?? timeoutSignal);
  };
  const baseHeaders =
    requestInit.headers ??
    (typeof Request !== 'undefined' && input instanceof Request
      ? input.headers
      : undefined);
  const firstHeaders = csrfHeaders(baseHeaders);
  const sentToken = firstHeaders.get(CSRF_HEADER_NAME);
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
  const firstSignal = buildSignal();
  const response = await fetchImpl(input, {
    ...requestInit,
    headers: firstHeaders,
    ...(firstSignal ? { signal: firstSignal } : {}),
  });
  if (response.status === 403 && canRetryBody) {
    const latestToken = getCsrfToken();
    if (latestToken && latestToken !== sentToken) {
      const retrySignal = buildSignal();
      return fetchImpl(retryInput, {
        ...requestInit,
        headers: csrfHeaders(baseHeaders),
        ...(retrySignal ? { signal: retrySignal } : {}),
      });
    }
  }
  return response;
}
