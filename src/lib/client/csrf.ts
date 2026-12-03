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

function buildRequestSignal(
  requestSignal: AbortSignal | null | undefined,
  timeoutMs: number | null | undefined,
): AbortSignal | undefined {
  const effectiveTimeoutMs =
    timeoutMs === null
      ? undefined
      : (timeoutMs ??
        (requestSignal == null ? DEFAULT_CSRF_FETCH_TIMEOUT_MS : undefined));
  const timeoutSignal =
    effectiveTimeoutMs !== undefined && effectiveTimeoutMs > 0
      ? AbortSignal.timeout(effectiveTimeoutMs)
      : undefined;
  return requestSignal && timeoutSignal
    ? AbortSignal.any([requestSignal, timeoutSignal])
    : (requestSignal ?? timeoutSignal);
}

export async function fetchWithCsrf(
  input: RequestInfo | URL,
  init: CsrfRequestInit = {},
  fetchImpl: typeof fetch = fetch,
): Promise<Response> {
  const { timeoutMs, ...requestInit } = init;
  const initialToken = getCsrfToken();
  const initialSignal = buildRequestSignal(requestInit.signal, timeoutMs);
  const response = await fetchImpl(input, {
    ...requestInit,
    headers: csrfHeaders(requestInit.headers),
    ...(initialSignal ? { signal: initialSignal } : {}),
  });

  if (response.status === 403 && !(input instanceof Request)) {
    const rotatedToken = getCsrfToken();
    if (rotatedToken && rotatedToken !== initialToken) {
      const retrySignal = buildRequestSignal(requestInit.signal, timeoutMs);
      return fetchImpl(input, {
        ...requestInit,
        headers: csrfHeaders(requestInit.headers),
        ...(retrySignal ? { signal: retrySignal } : {}),
      });
    }
  }

  return response;
}
