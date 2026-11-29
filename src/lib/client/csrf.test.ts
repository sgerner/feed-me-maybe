import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchWithCsrf } from './csrf';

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
    expect(timeoutSpy).toHaveBeenCalledWith(15_000);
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
});
