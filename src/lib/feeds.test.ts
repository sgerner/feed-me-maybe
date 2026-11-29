import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  goto: vi.fn<() => Promise<void>>(async () => undefined),
  fetchWithCsrf: vi.fn(),
  addToast: vi.fn(),
}));

vi.mock('$app/navigation', () => ({ goto: mocks.goto }));
vi.mock('#lib/client/csrf.ts', () => ({ fetchWithCsrf: mocks.fetchWithCsrf }));
vi.mock('#lib/stores/toast.svelte.ts', () => ({ addToast: mocks.addToast }));

import { retryFailedCrawls, syncFeed, syncFeeds } from './feeds';

describe('feed sync 401 redirect handling', () => {
  beforeEach(() => {
    vi.clearAllMocks();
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

  it('toasts once and navigates to /login?returnTo=... on 401 from retryFailedCrawls', async () => {
    mocks.fetchWithCsrf.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 }),
    );

    const result = await retryFailedCrawls();
    expect(result).toBe(false);
    expect(mocks.addToast).toHaveBeenCalledTimes(1);
    expect(mocks.goto).toHaveBeenCalledWith(
      '/login?returnTo=%2Finbox%3Fcategory%3DTech',
      { replace: true },
    );
  });
});
