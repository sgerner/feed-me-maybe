import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const toastMocks = vi.hoisted(() => ({
  addToast: vi.fn(),
}));
const csrfMocks = vi.hoisted(() => ({
  fetchWithCsrf: vi.fn(),
}));

vi.mock('#lib/stores/toast.svelte.ts', () => toastMocks);
vi.mock('#lib/client/csrf.ts', () => csrfMocks);

import { syncFeed } from './feeds';

describe('syncFeed status reporting', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    toastMocks.addToast.mockReset();
    csrfMocks.fetchWithCsrf.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('reports first-attempt retry failures with an error toast and failed result', async () => {
    const now = Date.now();
    csrfMocks.fetchWithCsrf.mockResolvedValueOnce(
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
    expect(toastMocks.addToast).toHaveBeenCalledWith('HTTP error 503', 'error');
  });

  it('keeps active Retry-After locks as pending info deferrals when no new attempt failed', async () => {
    const retryAt = Date.now() + 120_000;
    csrfMocks.fetchWithCsrf.mockResolvedValueOnce(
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
    expect(toastMocks.addToast).toHaveBeenCalledWith(
      'Feed sync is deferred by upstream rate limit',
      'info',
    );
  });

  it('never emits Feed sync finished on paused or skipped feeds', async () => {
    // 409 response from POST /api/feeds/[id]/refresh when paused
    csrfMocks.fetchWithCsrf.mockResolvedValueOnce(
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
    expect(toastMocks.addToast).toHaveBeenCalledWith(
      'Feed is paused. Enable it before refreshing.',
      'info',
    );

    // Mid-flight pause completing job with skipped: true
    toastMocks.addToast.mockReset();
    const now = Date.now();
    csrfMocks.fetchWithCsrf.mockResolvedValueOnce(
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
    expect(toastMocks.addToast).not.toHaveBeenCalledWith(
      'Feed sync finished',
      'success',
    );
  });
});
