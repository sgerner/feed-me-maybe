import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  goto: vi.fn<() => Promise<void>>(async () => undefined),
  fetchWithCsrf: vi.fn(),
  addToast: vi.fn(),
}));

vi.mock('$app/navigation', () => ({ goto: mocks.goto }));
vi.mock('#lib/client/csrf.ts', () => ({ fetchWithCsrf: mocks.fetchWithCsrf }));
vi.mock('#lib/stores/toast.svelte.ts', () => ({ addToast: mocks.addToast }));

import { syncFeed, syncFeeds } from './feeds';

describe('syncFeed status reporting', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mocks.addToast.mockReset();
    mocks.fetchWithCsrf.mockReset();
    mocks.goto.mockReset();
    mocks.goto.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('reports first-attempt retry failures with an error toast and failed result', async () => {
    const now = Date.now();
    mocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json(
        {
          success: true,
          queued: true,
          job: {
            id: 'job-retry-1',
            status: 'queued',
            attempts: 0,
            errorMessage: '',
            scheduledAt: now,
            result: {},
          },
        },
        { status: 202 },
      ),
    );

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(
        Response.json({
          job: {
            id: 'job-retry-1',
            status: 'queued',
            attempts: 1,
            errorMessage: 'HTTP error 503',
            scheduledAt: now + 30_000,
            result: {},
          },
          fetch: { errorMessage: 'HTTP error 503' },
        }),
      ),
    );

    const promise = syncFeed('feed-1');
    await vi.advanceTimersByTimeAsync(750);
    const result = await promise;

    expect(result).toBe('failed');
    expect(mocks.addToast).toHaveBeenCalledWith('HTTP error 503', 'error');
  });

  it('keeps active Retry-After locks as pending info deferrals when no new attempt failed', async () => {
    const retryAt = Date.now() + 120_000;
    mocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json(
        {
          success: true,
          queued: true,
          job: {
            id: 'job-rate-locked',
            status: 'queued',
            attempts: 1,
            errorMessage: '',
            scheduledAt: retryAt,
            result: { retryAt },
          },
        },
        { status: 202 },
      ),
    );

    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const result = await syncFeed('feed-locked');
    expect(result).toBe('pending');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mocks.addToast).toHaveBeenCalledWith(
      'Feed sync is deferred by upstream rate limit',
      'info',
    );
  });

  it('never emits Feed sync finished on paused or skipped feeds', async () => {
    // 409 response from POST /api/feeds/[id]/refresh when paused
    mocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json(
        {
          error: 'Feed is paused. Enable it before refreshing.',
          queued: false,
          skipped: true,
          reason: 'feed_disabled',
          job: null,
        },
        { status: 409 },
      ),
    );

    const pausedResult = await syncFeed('feed-paused');
    expect(pausedResult).toBe(false);
    expect(mocks.addToast).toHaveBeenCalledWith(
      'Feed is paused. Enable it before refreshing.',
      'info',
    );

    // Mid-flight pause completing job with skipped: true
    mocks.addToast.mockReset();
    const now = Date.now();
    mocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json(
        {
          success: true,
          queued: true,
          job: {
            id: 'job-midpause',
            status: 'queued',
            attempts: 0,
            errorMessage: '',
            scheduledAt: now,
            result: {},
          },
        },
        { status: 202 },
      ),
    );
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(
        Response.json({
          job: {
            id: 'job-midpause',
            status: 'completed',
            attempts: 0,
            errorMessage: '',
            scheduledAt: null,
            result: { skipped: true, reason: 'feed_disabled' },
          },
        }),
      ),
    );

    const midPausePromise = syncFeed('feed-paused');
    await vi.advanceTimersByTimeAsync(750);
    expect(await midPausePromise).toBe(false);
    expect(mocks.addToast).not.toHaveBeenCalledWith(
      'Feed sync finished',
      'success',
    );
  });
});

describe('feed sync 401 redirect handling', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.goto.mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { onLine: true });
    vi.stubGlobal('window', {
      location: { pathname: '/inbox', search: '?category=Tech', hash: '' },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('toasts once and navigates to /login?returnTo=... on 401 from syncFeeds', async () => {
    mocks.fetchWithCsrf.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 }),
    );

    const ok = await syncFeeds();
    expect(ok).toBe(false);
    expect(mocks.addToast).toHaveBeenCalledTimes(1);
    expect(mocks.goto).toHaveBeenCalledWith(
      '/login?returnTo=%2Finbox%3Fcategory%3DTech',
      { replace: true },
    );
  });

  it('toasts once and navigates to /login?returnTo=... on 401 from syncFeed without generic error toast', async () => {
    mocks.fetchWithCsrf.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 }),
    );

    const result = await syncFeed('feed-1');
    expect(result).toBe(false);
    expect(mocks.addToast).toHaveBeenCalledTimes(1);
    expect(mocks.goto).toHaveBeenCalledWith(
      '/login?returnTo=%2Finbox%3Fcategory%3DTech',
      { replace: true },
    );
  });

  it('deduplicates concurrent 401 redirects across simultaneous actions', async () => {
    let resolveGoto!: () => void;
    mocks.goto.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveGoto = resolve;
        }),
    );
    mocks.fetchWithCsrf.mockResolvedValue(
      new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 }),
    );

    const pending = Promise.all([syncFeeds(), syncFeed('feed-2')]);
    await vi.waitFor(() => expect(mocks.goto).toHaveBeenCalledTimes(1));
    resolveGoto();
    await expect(pending).resolves.toEqual([false, false]);

    expect(mocks.addToast).toHaveBeenCalledTimes(1);
    expect(mocks.goto).toHaveBeenCalledTimes(1);
  });

  it('keeps silent background sync non-disruptive on 401', async () => {
    mocks.fetchWithCsrf.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 }),
    );

    const ok = await syncFeeds({ silent: true });
    expect(ok).toBe(false);
    expect(mocks.addToast).not.toHaveBeenCalled();
    expect(mocks.goto).not.toHaveBeenCalled();
  });
});
