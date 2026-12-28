import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_CSRF_FETCH_TIMEOUT_MS,
  FEED_DISCOVERY_TIMEOUT_MS,
  fetchWithCsrf,
} from './csrf';
import {
  clearSessionExpired,
  isSessionExpired,
  markSessionExpired,
  subscribeSessionAuth,
} from './session-auth';

describe('fetchWithCsrf', () => {
  const fetchMock = vi.fn<typeof fetch>();

  beforeEach(() => {
    clearSessionExpired();
    fetchMock.mockReset();
    fetchMock.mockResolvedValue(new Response(null, { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    clearSessionExpired();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('attaches a default 15s AbortSignal.timeout when init.signal is omitted or nullish', async () => {
    vi.stubGlobal('document', {
      cookie: 'other=1; feed-me-maybe-csrf=token%2B123',
    });
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');

    await fetchWithCsrf('/api/feeds/refresh', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    });

    expect(timeoutSpy).toHaveBeenCalledOnce();
    expect(timeoutSpy).toHaveBeenCalledWith(DEFAULT_CSRF_FETCH_TIMEOUT_MS);
    expect(fetchMock).toHaveBeenCalledOnce();

    const [input, init] = fetchMock.mock.calls[0]!;
    expect(input).toBe('/api/feeds/refresh');
    expect(init?.method).toBe('POST');
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    expect(init?.signal).toBe(timeoutSpy.mock.results[0]?.value);
    const headers = new Headers(init?.headers);
    expect(headers.get('content-type')).toBe('application/json');
    expect(headers.get('x-csrf-token')).toBe('token+123');

    await fetchWithCsrf('/api/feeds/refresh', { signal: null });
    expect(timeoutSpy).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1]?.[1]?.signal).toBe(
      timeoutSpy.mock.results[1]?.value,
    );
  });

  it('preserves caller-supplied init.signal without creating a default timeout signal', async () => {
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');
    const controller = new AbortController();

    await fetchWithCsrf('/api/article-state', {
      method: 'POST',
      signal: controller.signal,
    });

    expect(timeoutSpy).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0]?.[1]?.signal).toBe(controller.signal);
  });

  it('combines caller AbortController signal with 30s discovery timeout and aborts when controller aborts', async () => {
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');
    let capturedSignal: AbortSignal | undefined;
    fetchMock.mockImplementation((_url, init?: RequestInit) => {
      capturedSignal = init?.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) => {
        capturedSignal?.addEventListener('abort', () => {
          reject(new DOMException('Aborted', 'AbortError'));
        });
      });
    });

    const controller = new AbortController();
    const pending = fetchWithCsrf('/api/feeds', {
      method: 'POST',
      signal: controller.signal,
      timeoutMs: FEED_DISCOVERY_TIMEOUT_MS,
    });

    expect(timeoutSpy).toHaveBeenCalledWith(30_000);
    expect(capturedSignal).toBeInstanceOf(AbortSignal);
    expect(capturedSignal?.aborted).toBe(false);

    controller.abort();
    await expect(pending).rejects.toThrow();
    expect(capturedSignal?.aborted).toBe(true);
  });

  it('omits AbortSignal.timeout when timeoutMs is null so mutating POST/PATCH requests settle without client-side abort', async () => {
    vi.stubGlobal('document', {
      cookie: 'feed-me-maybe-csrf=mutation-token',
    });
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');

    await fetchWithCsrf('/api/feeds', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://example.com/rss.xml' }),
      timeoutMs: null,
    });

    expect(timeoutSpy).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledOnce();
    const [input, init] = fetchMock.mock.calls[0]!;
    expect(input).toBe('/api/feeds');
    expect(init?.signal).toBeUndefined();
    expect(new Headers(init?.headers).get('x-csrf-token')).toBe(
      'mutation-token',
    );
  });

  it('retries once on HTTP 403 when the CSRF cookie rotated and stops if token did not change', async () => {
    const cookieDoc = { cookie: 'feed-me-maybe-csrf=stale-token' };
    vi.stubGlobal('document', cookieDoc);

    fetchMock
      .mockImplementationOnce(async () => {
        cookieDoc.cookie = 'feed-me-maybe-csrf=rotated-token';
        return new Response('Forbidden', { status: 403 });
      })
      .mockResolvedValueOnce(new Response('OK', { status: 200 }));

    const retried = await fetchWithCsrf('/api/logout', { method: 'POST' });
    expect(retried.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(
      new Headers(fetchMock.mock.calls[0]?.[1]?.headers).get('x-csrf-token'),
    ).toBe('stale-token');
    expect(
      new Headers(fetchMock.mock.calls[1]?.[1]?.headers).get('x-csrf-token'),
    ).toBe('rotated-token');

    fetchMock.mockReset();
    fetchMock.mockResolvedValue(new Response('Forbidden', { status: 403 }));
    const unretried = await fetchWithCsrf('/api/logout', { method: 'POST' });
    expect(unretried.status).toBe(403);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('probes GET /login to refresh a missing CSRF cookie on HTTP 403 and retries once with the issued token', async () => {
    const cookieDoc = { cookie: '' };
    vi.stubGlobal('document', cookieDoc);

    fetchMock
      .mockResolvedValueOnce(new Response('Missing CSRF', { status: 403 }))
      .mockImplementationOnce(async (input, init) => {
        expect(input).toBe('/login');
        expect(init?.method).toBe('GET');
        expect(init?.credentials).toBe('include');
        expect(init?.cache).toBe('no-store');
        cookieDoc.cookie = 'feed-me-maybe-csrf=issued-from-login-probe';
        return new Response('<html>login</html>', { status: 200 });
      })
      .mockResolvedValueOnce(Response.json({ success: true }, { status: 200 }));

    const response = await fetchWithCsrf('/api/interactions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ articleId: 'art-csrf-probe', type: 'save' }),
    });

    expect(response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(
      new Headers(fetchMock.mock.calls[0]?.[1]?.headers).get('x-csrf-token'),
    ).toBeNull();
    expect(
      new Headers(fetchMock.mock.calls[2]?.[1]?.headers).get('x-csrf-token'),
    ).toBe('issued-from-login-probe');

    // If GET /login probe still leaves CSRF cookie absent, does not retry the POST
    cookieDoc.cookie = '';
    fetchMock.mockReset();
    fetchMock
      .mockResolvedValueOnce(new Response('Missing CSRF', { status: 403 }))
      .mockResolvedValueOnce(
        new Response('<html>login</html>', { status: 200 }),
      );

    const stillForbidden = await fetchWithCsrf('/api/interactions', {
      method: 'POST',
      body: JSON.stringify({ articleId: 'art-csrf-probe', type: 'save' }),
    });
    expect(stillForbidden.status).toBe(403);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('aborts a hanging GET /login CSRF refresh after DEFAULT_CSRF_FETCH_TIMEOUT_MS and respects timeoutMs: null and custom signal', async () => {
    const cookieDoc = { cookie: '' };
    vi.stubGlobal('document', cookieDoc);

    // 1. Default timeout applies to GET /login when signal and timeoutMs are omitted
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');
    const loginAbortController = new AbortController();
    let capturedLoginSignal: AbortSignal | undefined;

    timeoutSpy
      .mockReturnValueOnce(new AbortController().signal)
      .mockReturnValueOnce(loginAbortController.signal);

    fetchMock
      .mockResolvedValueOnce(new Response('Missing CSRF', { status: 403 }))
      .mockImplementationOnce((_input, init) => {
        capturedLoginSignal = init?.signal ?? undefined;
        return new Promise<Response>((_resolve, reject) => {
          capturedLoginSignal?.addEventListener('abort', () => {
            reject(new DOMException('Timed out', 'TimeoutError'));
          });
        });
      });

    const pending = fetchWithCsrf('/api/article-state', {
      method: 'POST',
      body: JSON.stringify({ articleId: 'art-1', action: 'save' }),
    });

    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });
    expect(timeoutSpy).toHaveBeenNthCalledWith(
      1,
      DEFAULT_CSRF_FETCH_TIMEOUT_MS,
    );
    expect(timeoutSpy).toHaveBeenNthCalledWith(
      2,
      DEFAULT_CSRF_FETCH_TIMEOUT_MS,
    );
    expect(capturedLoginSignal).toBe(loginAbortController.signal);

    loginAbortController.abort(new DOMException('Timed out', 'TimeoutError'));
    const timedOutResponse = await pending;
    expect(timedOutResponse.status).toBe(403);

    // 2. timeoutMs: null omits AbortSignal.timeout on GET /login
    timeoutSpy.mockReset();
    fetchMock.mockReset();
    fetchMock
      .mockResolvedValueOnce(new Response('Missing CSRF', { status: 403 }))
      .mockResolvedValueOnce(
        new Response('<html>login</html>', { status: 200 }),
      );

    const noTimeoutRes = await fetchWithCsrf('/api/article-state', {
      method: 'POST',
      timeoutMs: null,
    });
    expect(noTimeoutRes.status).toBe(403);
    expect(timeoutSpy).not.toHaveBeenCalled();
    expect(fetchMock.mock.calls[1]?.[1]?.signal).toBeUndefined();

    // 3. Custom signal without timeoutMs forwards caller signal without creating a default timeout
    fetchMock.mockReset();
    const callerController = new AbortController();
    fetchMock
      .mockResolvedValueOnce(new Response('Missing CSRF', { status: 403 }))
      .mockResolvedValueOnce(
        new Response('<html>login</html>', { status: 200 }),
      );

    const customSignalRes = await fetchWithCsrf('/api/article-state', {
      method: 'POST',
      signal: callerController.signal,
    });
    expect(customSignalRes.status).toBe(403);
    expect(timeoutSpy).not.toHaveBeenCalled();
    expect(fetchMock.mock.calls[1]?.[1]?.signal).toBe(callerController.signal);
  });

  it('marks session expired on HTTP 401 and clears it on a subsequent 2xx response', async () => {
    const events: boolean[] = [];
    const unsubscribe = subscribeSessionAuth((expired) => {
      events.push(expired);
    });

    try {
      fetchMock.mockResolvedValueOnce(
        Response.json({ error: 'Unauthorized' }, { status: 401 }),
      );
      const unauthorized = await fetchWithCsrf('/api/settings', {
        method: 'POST',
      });
      expect(unauthorized.status).toBe(401);
      expect(isSessionExpired()).toBe(true);
      expect(events).toEqual([true]);

      // Non-2xx, non-401 responses do not clear expiry state
      fetchMock.mockResolvedValueOnce(
        Response.json({ error: 'Server error' }, { status: 500 }),
      );
      const serverError = await fetchWithCsrf('/api/settings', {
        method: 'POST',
      });
      expect(serverError.status).toBe(500);
      expect(isSessionExpired()).toBe(true);
      expect(events).toEqual([true]);

      // Subsequent 2xx response clears expiry state
      fetchMock.mockResolvedValueOnce(
        Response.json({ success: true }, { status: 200 }),
      );
      const ok = await fetchWithCsrf('/api/settings', { method: 'POST' });
      expect(ok.status).toBe(200);
      expect(isSessionExpired()).toBe(false);
      expect(events).toEqual([true, false]);
    } finally {
      unsubscribe();
    }
  });

  it('suppresses session expiry hooks when skipSessionExpiryHook is true and strips the flag from fetch init', async () => {
    fetchMock.mockResolvedValueOnce(
      Response.json({ error: 'Invalid credentials' }, { status: 401 }),
    );
    const res = await fetchWithCsrf('/api/login', {
      method: 'POST',
      skipSessionExpiryHook: true,
    });
    expect(res.status).toBe(401);
    expect(isSessionExpired()).toBe(false);
    expect(fetchMock.mock.calls[0]?.[1]).not.toHaveProperty(
      'skipSessionExpiryHook',
    );

    // Also does not clear existing expiry state on 2xx when opted out
    markSessionExpired();
    fetchMock.mockResolvedValueOnce(
      Response.json({ ok: true }, { status: 200 }),
    );
    await fetchWithCsrf('/api/login', {
      method: 'POST',
      skipSessionExpiryHook: true,
    });
    expect(isSessionExpired()).toBe(true);
  });

  it('applies the session expiry hook to the retried response after a 403 CSRF refresh', async () => {
    const cookieDoc = { cookie: 'feed-me-maybe-csrf=stale-token' };
    vi.stubGlobal('document', cookieDoc);

    // 403 -> rotated cookie -> 401 marks session expired
    fetchMock
      .mockImplementationOnce(async () => {
        cookieDoc.cookie = 'feed-me-maybe-csrf=rotated-token';
        return new Response('Forbidden', { status: 403 });
      })
      .mockResolvedValueOnce(
        Response.json({ error: 'Unauthorized' }, { status: 401 }),
      );

    const retriedUnauthorized = await fetchWithCsrf('/api/settings', {
      method: 'POST',
    });
    expect(retriedUnauthorized.status).toBe(401);
    expect(isSessionExpired()).toBe(true);

    // 403 -> rotated cookie -> 200 clears session expired
    cookieDoc.cookie = 'feed-me-maybe-csrf=rotated-token';
    fetchMock
      .mockImplementationOnce(async () => {
        cookieDoc.cookie = 'feed-me-maybe-csrf=fresh-token';
        return new Response('Forbidden', { status: 403 });
      })
      .mockResolvedValueOnce(Response.json({ success: true }, { status: 200 }));

    const retriedOk = await fetchWithCsrf('/api/settings', { method: 'POST' });
    expect(retriedOk.status).toBe(200);
    expect(isSessionExpired()).toBe(false);
  });
});
