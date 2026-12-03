import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_CSRF_FETCH_TIMEOUT_MS,
  FEED_DISCOVERY_TIMEOUT_MS,
  fetchWithCsrf,
} from './csrf';

describe('fetchWithCsrf', () => {
  const fetchMock = vi.fn<typeof fetch>();

  beforeEach(() => {
    fetchMock.mockReset();
    fetchMock.mockResolvedValue(new Response(null, { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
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

  it('retries once on HTTP 403 only when the feed-me-maybe-csrf cookie rotated', async () => {
    const doc = { cookie: 'feed-me-maybe-csrf=stale-token' };
    vi.stubGlobal('document', doc);

    fetchMock
      .mockImplementationOnce(async () => {
        doc.cookie = 'feed-me-maybe-csrf=fresh-token';
        return new Response('CSRF mismatch', { status: 403 });
      })
      .mockResolvedValueOnce(new Response('ok', { status: 200 }));

    const res = await fetchWithCsrf('/api/article-state', { method: 'POST' });
    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(
      new Headers(fetchMock.mock.calls[0]?.[1]?.headers).get('x-csrf-token'),
    ).toBe('stale-token');
    expect(
      new Headers(fetchMock.mock.calls[1]?.[1]?.headers).get('x-csrf-token'),
    ).toBe('fresh-token');

    // Unchanged cookie on 403 does not retry
    fetchMock.mockReset();
    fetchMock.mockResolvedValue(new Response('Forbidden', { status: 403 }));
    const unchanged = await fetchWithCsrf('/api/article-state', {
      method: 'POST',
    });
    expect(unchanged.status).toBe(403);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Clones Request inputs so body and headers survive a single 403 retry
    fetchMock.mockReset();
    doc.cookie = 'feed-me-maybe-csrf=old-req-token';
    fetchMock
      .mockImplementationOnce(async (reqInput) => {
        if (reqInput instanceof Request) {
          await reqInput.text();
        }
        doc.cookie = 'feed-me-maybe-csrf=new-req-token';
        return new Response('CSRF mismatch', { status: 403 });
      })
      .mockImplementationOnce(async (reqInput, reqInit) => {
        const retriedBody =
          reqInput instanceof Request ? await reqInput.text() : '';
        expect(retriedBody).toBe('{"action":"save"}');
        const headers = new Headers(reqInit?.headers);
        expect(headers.get('x-custom')).toBe('keep-me');
        expect(headers.get('x-csrf-token')).toBe('new-req-token');
        return new Response('ok', { status: 200 });
      });

    const req = new Request('http://localhost/api/article-state', {
      method: 'POST',
      headers: { 'X-Custom': 'keep-me' },
      body: '{"action":"save"}',
    });
    const reqRes = await fetchWithCsrf(req);
    expect(reqRes.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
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
