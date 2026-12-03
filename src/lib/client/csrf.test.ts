import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_CSRF_FETCH_TIMEOUT_MS,
  FEED_DISCOVERY_TIMEOUT_MS,
  fetchWithCsrf,
  getCsrfToken,
} from './csrf';

describe('fetchWithCsrf', () => {
  let cookieHeader = '';
  let fetchMock = vi.fn<typeof fetch>();

  beforeEach(() => {
    cookieHeader = '';
    fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(null, { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('document', {
      get cookie() {
        return cookieHeader;
      },
      set cookie(value: string) {
        cookieHeader = value;
      },
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('attaches a default 15s AbortSignal.timeout when init.signal is omitted or nullish', async () => {
    cookieHeader = 'other=1; feed-me-maybe-csrf=token%2B123';
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(null, { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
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
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(null, { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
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

  it('retries 403 once when document.cookie exposes a refreshed feed-me-maybe-csrf token', async () => {
    cookieHeader = 'other=1';
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockImplementationOnce(async (_input, init) => {
        const headers = new Headers(init?.headers);
        expect(headers.get('x-csrf-token')).toBeNull();
        cookieHeader = 'other=1; feed-me-maybe-csrf=fresh-token-123';
        return new Response(
          JSON.stringify({ error: 'CSRF validation failed' }),
          { status: 403 },
        );
      })
      .mockImplementationOnce(async (_input, init) => {
        const headers = new Headers(init?.headers);
        expect(headers.get('x-csrf-token')).toBe('fresh-token-123');
        return Response.json({ ok: true });
      });
    vi.stubGlobal('fetch', fetchMock);

    expect(getCsrfToken()).toBeNull();
    const res = await fetchWithCsrf('/api/article-state', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ articleId: 'a-1', action: 'save' }),
    });

    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does not retry 403 when feed-me-maybe-csrf token did not change', async () => {
    cookieHeader = 'feed-me-maybe-csrf=unchanged-token';
    const fetchMock = vi.fn<typeof fetch>(
      async () =>
        new Response(JSON.stringify({ error: 'CSRF validation failed' }), {
          status: 403,
        }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const res = await fetchWithCsrf('/api/logout', { method: 'POST' });

    expect(res.status).toBe(403);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('retries at most once even if a second 403 mutates the cookie again', async () => {
    cookieHeader = 'feed-me-maybe-csrf=token-1';
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockImplementationOnce(async () => {
        cookieHeader = 'feed-me-maybe-csrf=token-2';
        return new Response('Forbidden 1', { status: 403 });
      })
      .mockImplementationOnce(async () => {
        cookieHeader = 'feed-me-maybe-csrf=token-3';
        return new Response('Forbidden 2', { status: 403 });
      });
    vi.stubGlobal('fetch', fetchMock);

    const res = await fetchWithCsrf('/api/logout', { method: 'POST' });

    expect(res.status).toBe(403);
    expect(await res.text()).toBe('Forbidden 2');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('clones Request inputs with body and headers for a single stale-cookie recovery retry', async () => {
    cookieHeader = 'feed-me-maybe-csrf=stale-token';
    const seenAttempts: Array<{
      contentType: string | null;
      csrf: string | null;
      body: string;
    }> = [];
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockImplementationOnce(async (input, init) => {
        const merged = new Request(input, init);
        seenAttempts.push({
          contentType: merged.headers.get('content-type'),
          csrf: merged.headers.get('x-csrf-token'),
          body: await merged.text(),
        });
        cookieHeader = 'feed-me-maybe-csrf=rotated-token';
        return new Response(
          JSON.stringify({ error: 'CSRF validation failed' }),
          { status: 403 },
        );
      })
      .mockImplementationOnce(async (input, init) => {
        const merged = new Request(input, init);
        seenAttempts.push({
          contentType: merged.headers.get('content-type'),
          csrf: merged.headers.get('x-csrf-token'),
          body: await merged.text(),
        });
        return Response.json({ ok: true }, { status: 200 });
      });
    vi.stubGlobal('fetch', fetchMock);

    const request = new Request('http://localhost/api/feeds/preview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://example.com/rss.xml' }),
    });

    const response = await fetchWithCsrf(request);

    expect(response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(seenAttempts).toEqual([
      {
        contentType: 'application/json',
        csrf: 'stale-token',
        body: '{"url":"https://example.com/rss.xml"}',
      },
      {
        contentType: 'application/json',
        csrf: 'rotated-token',
        body: '{"url":"https://example.com/rss.xml"}',
      },
    ]);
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
});
