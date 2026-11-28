import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_CSRF_FETCH_TIMEOUT_MS,
  FEED_DISCOVERY_TIMEOUT_MS,
  fetchWithCsrf,
} from './csrf';

describe('fetchWithCsrf', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('attaches CSRF header and uses default 15s timeout when no signal or timeoutMs is passed', async () => {
    vi.stubGlobal('document', {
      cookie: 'other=1; feed-me-maybe-csrf=token%20123',
    });
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');
    const fetchMock = vi
      .fn()
      .mockResolvedValue(Response.json({ ok: true }, { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    await fetchWithCsrf('/api/settings', { method: 'POST' });

    expect(timeoutSpy).toHaveBeenCalledWith(DEFAULT_CSRF_FETCH_TIMEOUT_MS);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(new Headers(init.headers).get('x-csrf-token')).toBe('token 123');
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('combines caller AbortController signal with 30s discovery timeout and aborts when controller aborts', async () => {
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');
    let capturedSignal: AbortSignal | undefined;
    const fetchMock = vi.fn().mockImplementation((_url, init?: RequestInit) => {
      capturedSignal = init?.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) => {
        capturedSignal?.addEventListener('abort', () => {
          reject(new DOMException('Aborted', 'AbortError'));
        });
      });
    });
    vi.stubGlobal('fetch', fetchMock);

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
});
