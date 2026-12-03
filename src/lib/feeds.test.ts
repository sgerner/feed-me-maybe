import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  goto: vi.fn<() => Promise<void>>(async () => undefined),
  fetchWithCsrf: vi.fn(),
  addToast: vi.fn(),
}));

vi.mock('$app/navigation', () => ({ goto: mocks.goto }));
vi.mock('#lib/client/csrf.ts', () => ({ fetchWithCsrf: mocks.fetchWithCsrf }));
vi.mock('#lib/stores/toast.svelte.ts', () => ({ addToast: mocks.addToast }));

import {
  buildFeedFirstPageHref,
  cancelFeedSync,
  formatClearFeedResultToast,
  formatSavedBookmarkDeleteWarning,
  getFeedSyncAnnouncement,
  importOpmlWithToasts,
  isErroredFeed,
  openOpmlImportPicker,
  resolveFeedDisplayStatus,
  syncFeed,
  syncFeeds,
} from './feeds';

type MockFileInput = {
  type: string;
  accept: string;
  files: Array<{ text: () => Promise<string> }> | null;
  onchange: (() => Promise<void>) | null;
  click: ReturnType<typeof vi.fn>;
};

function setupMockDocument() {
  const inputs: MockFileInput[] = [];
  const createElement = vi.fn((tagName: string) => {
    expect(tagName).toBe('input');
    const input: MockFileInput = {
      type: '',
      accept: '',
      files: null,
      onchange: null,
      click: vi.fn(),
    };
    inputs.push(input);
    return input;
  });

  vi.stubGlobal('document', { createElement });
  return { inputs, createElement };
}

describe('shared OPML import client helpers', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('opens an .opml,.xml file picker and skips opening when already busy', () => {
    const { inputs, createElement } = setupMockDocument();

    openOpmlImportPicker({ isBusy: () => true });
    expect(createElement).not.toHaveBeenCalled();

    openOpmlImportPicker({ isBusy: () => false });
    expect(createElement).toHaveBeenCalledOnce();
    expect(inputs[0]?.type).toBe('file');
    expect(inputs[0]?.accept).toBe('.opml,.xml');
    expect(inputs[0]?.click).toHaveBeenCalledOnce();
  });

  it('skips request without stuck busy flags when file selection is cancelled or triggered while busy', async () => {
    const { inputs } = setupMockDocument();
    let busy = false;
    const setBusy = vi.fn((next: boolean) => {
      busy = next;
    });

    let resolveUpload: ((res: Response) => void) | undefined;
    mocks.fetchWithCsrf.mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolveUpload = resolve;
        }),
    );

    openOpmlImportPicker({
      isBusy: () => busy,
      setBusy,
    });

    const input = inputs[0]!;
    // Cancelled picker: empty files list
    input.files = [];
    await input.onchange?.();
    expect(setBusy).not.toHaveBeenCalled();
    expect(mocks.fetchWithCsrf).not.toHaveBeenCalled();

    // Valid selection starts upload; duplicate change event while busy is ignored
    input.files = [{ text: async () => '<opml/>' }];
    const firstChange = input.onchange?.();
    await vi.waitFor(() => {
      expect(mocks.fetchWithCsrf).toHaveBeenCalledTimes(1);
    });
    expect(busy).toBe(true);

    await input.onchange?.();
    expect(mocks.fetchWithCsrf).toHaveBeenCalledTimes(1);

    resolveUpload?.(Response.json({ imported: 1, errors: [] }));
    await firstChange;

    expect(busy).toBe(false);
    expect(setBusy).toHaveBeenNthCalledWith(1, true);
    expect(setBusy).toHaveBeenNthCalledWith(2, false);
  });

  it('emits success, info, warning, and error toasts and refreshes only when feeds were imported', async () => {
    const { inputs } = setupMockDocument();
    const onImported = vi.fn(async () => undefined);

    const runScenario = async (payload: unknown) => {
      let busy = false;
      mocks.fetchWithCsrf.mockResolvedValueOnce(Response.json(payload));
      importOpmlWithToasts({
        isBusy: () => busy,
        setBusy: (next) => {
          busy = next;
        },
        onImported,
      });
      const input = inputs.at(-1)!;
      input.files = [{ text: async () => '<opml version="1.0"/>' }];
      await input.onchange?.();
      expect(busy).toBe(false);
    };

    // Singular success
    await runScenario({ imported: 1, errors: [] });
    expect(mocks.fetchWithCsrf).toHaveBeenLastCalledWith('/api/opml/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ opml: '<opml version="1.0"/>' }),
    });
    expect(mocks.addToast).toHaveBeenLastCalledWith(
      'Imported 1 feed.',
      'success',
    );
    expect(onImported).toHaveBeenCalledTimes(1);

    // Plural with partial error -> warning + refresh
    await runScenario({
      imported: 2,
      errors: ['Error importing https://bad.example/rss: Invalid URL'],
    });
    expect(mocks.addToast).toHaveBeenLastCalledWith(
      'Imported 2 feeds. Error importing https://bad.example/rss: Invalid URL',
      'warning',
    );
    expect(onImported).toHaveBeenCalledTimes(2);

    // Zero imported, no errors -> info, no refresh
    await runScenario({ imported: 0, errors: [] });
    expect(mocks.addToast).toHaveBeenLastCalledWith(
      'No new feeds were imported.',
      'info',
    );
    expect(onImported).toHaveBeenCalledTimes(2);

    // Zero imported, with errors -> error, no refresh
    await runScenario({
      imported: 0,
      errors: ['Error importing https://bad.example/rss: Blocked'],
    });
    expect(mocks.addToast).toHaveBeenLastCalledWith(
      'No new feeds were imported. Error importing https://bad.example/rss: Blocked',
      'error',
    );
    expect(onImported).toHaveBeenCalledTimes(2);
  });

  it('handles HTTP JSON errors, non-JSON HTTP errors, 401 redirects, and network failures in toast mode', async () => {
    const { inputs } = setupMockDocument();
    vi.stubGlobal('window', {
      location: { pathname: '/feeds', search: '', hash: '' },
    });

    const triggerWithResponse = async (
      responseFactory: () => Promise<Response>,
    ) => {
      let busy = false;
      mocks.fetchWithCsrf.mockImplementationOnce(responseFactory);
      importOpmlWithToasts({
        isBusy: () => busy,
        setBusy: (next) => {
          busy = next;
        },
      });
      const input = inputs.at(-1)!;
      input.files = [{ text: async () => '<opml/>' }];
      await input.onchange?.();
      expect(busy).toBe(false);
    };

    // JSON error body
    await triggerWithResponse(async () =>
      Response.json({ error: 'OPML content required' }, { status: 400 }),
    );
    expect(mocks.addToast).toHaveBeenLastCalledWith(
      'OPML content required',
      'error',
    );

    // Non-JSON 502 error body
    await triggerWithResponse(
      async () => new Response('<html>Bad Gateway</html>', { status: 502 }),
    );
    expect(mocks.addToast).toHaveBeenLastCalledWith(
      'Could not import OPML.',
      'error',
    );

    // 401 session expired -> redirects to login without generic OPML error toast
    mocks.addToast.mockClear();
    await triggerWithResponse(async () =>
      Response.json({ error: 'Unauthorized' }, { status: 401 }),
    );
    expect(mocks.addToast).toHaveBeenCalledTimes(1);
    expect(mocks.goto).toHaveBeenCalledWith('/login?returnTo=%2Ffeeds', {
      replace: true,
    });

    // Network failure
    await triggerWithResponse(async () => {
      throw new TypeError('Failed to fetch');
    });
    expect(mocks.addToast).toHaveBeenLastCalledWith(
      'Could not import OPML. Please try again.',
      'error',
    );
  });

  it('invokes inline callbacks for onboarding status, HTTP errors, non-JSON errors, and network failures', async () => {
    const { inputs } = setupMockDocument();
    const onStart = vi.fn();
    const onSuccess = vi.fn();
    const onHttpError = vi.fn();
    const onNetworkError = vi.fn();

    const runInline = async (responseFactory: () => Promise<Response>) => {
      let busy = false;
      mocks.fetchWithCsrf.mockImplementationOnce(responseFactory);
      openOpmlImportPicker({
        isBusy: () => busy,
        setBusy: (next) => {
          busy = next;
        },
        onStart,
        onSuccess,
        onHttpError,
        onNetworkError,
      });
      const input = inputs.at(-1)!;
      input.files = [{ text: async () => '<opml/>' }];
      await input.onchange?.();
      expect(busy).toBe(false);
    };

    await runInline(async () =>
      Response.json({
        imported: 3,
        errors: ['Bad outline', 42],
      }),
    );
    expect(onStart).toHaveBeenCalledTimes(1);
    expect(onSuccess).toHaveBeenCalledWith({
      imported: 3,
      errors: ['Bad outline'],
    });

    // Non-JSON HTTP 500 error triggers onHttpError(undefined)
    await runInline(
      async () => new Response('Internal Server Error', { status: 500 }),
    );
    expect(onHttpError).toHaveBeenCalledWith(undefined);

    // Malformed 200 non-JSON response triggers onNetworkError and resets busy state
    await runInline(async () => new Response('not-json', { status: 200 }));
    expect(onNetworkError).toHaveBeenCalledTimes(1);

    // Rejected fetch triggers onNetworkError
    await runInline(async () => {
      throw new Error('offline');
    });
    expect(onNetworkError).toHaveBeenCalledTimes(2);
    expect(mocks.addToast).not.toHaveBeenCalled();
  });

  it('restores focus to trigger after setBusy(false) and tick() across success, HTTP error, and network failure, or falls back when trigger unmounts', async () => {
    const inputs: MockFileInput[] = [];
    const body = { tagName: 'BODY', isConnected: true, focus: vi.fn() };
    const docState: {
      activeElement: unknown;
      body: typeof body;
      documentElement: { tagName: string; isConnected: boolean };
      createElement: ReturnType<typeof vi.fn>;
    } = {
      activeElement: body,
      body,
      documentElement: { tagName: 'HTML', isConnected: true },
      createElement: vi.fn((tagName: string) => {
        expect(tagName).toBe('input');
        const input: MockFileInput = {
          type: '',
          accept: '',
          files: null,
          onchange: null,
          click: vi.fn(),
        };
        inputs.push(input);
        return input;
      }),
    };
    vi.stubGlobal('document', docState);
    vi.stubGlobal('window', {
      location: { pathname: '/feeds', search: '', hash: '' },
    });

    const makeFocusable = (label: string) => {
      const el = {
        label,
        tagName: 'BUTTON',
        isConnected: true,
        disabled: false,
        focus: vi.fn(() => {
          if (el.isConnected && !el.disabled) {
            docState.activeElement = el;
          }
        }),
      };
      return el;
    };

    // 1. Success restores trigger only after setBusy(false) has re-enabled it
    const importButton = makeFocusable('import-opml');
    const fallbackInput = makeFocusable('search-feeds');
    let busy = false;
    const busyAtFocus: boolean[] = [];
    importButton.focus.mockImplementation(() => {
      busyAtFocus.push(busy);
      if (importButton.isConnected && !importButton.disabled) {
        docState.activeElement = importButton;
      }
    });

    importButton.focus();
    busyAtFocus.length = 0;

    mocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json({ imported: 2, errors: [] }),
    );
    importOpmlWithToasts({
      isBusy: () => busy,
      setBusy: (next) => {
        busy = next;
        importButton.disabled = next;
        if (next && docState.activeElement === importButton) {
          docState.activeElement = body;
        }
      },
      trigger: () => importButton,
      fallbackFocus: [() => fallbackInput],
      onImported: async () => undefined,
    });

    const firstInput = inputs.at(-1)!;
    firstInput.files = [{ text: async () => '<opml/>' }];
    await firstInput.onchange?.();

    expect(busy).toBe(false);
    expect(busyAtFocus).toEqual([false]);
    expect(docState.activeElement).toBe(importButton);

    // 2. HTTP 500 error restores trigger after picker dropped focus to BODY
    mocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json({ error: 'Import failed' }, { status: 500 }),
    );
    importOpmlWithToasts({
      isBusy: () => busy,
      setBusy: (next) => {
        busy = next;
      },
      trigger: importButton,
      fallbackFocus: fallbackInput,
    });
    docState.activeElement = body;
    const secondInput = inputs.at(-1)!;
    secondInput.files = [{ text: async () => '<opml/>' }];
    await secondInput.onchange?.();
    expect(docState.activeElement).toBe(importButton);

    // 3. Network error restores implicit activeElement when trigger is omitted
    mocks.fetchWithCsrf.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    openOpmlImportPicker({
      isBusy: () => busy,
      setBusy: (next) => {
        busy = next;
        if (next) docState.activeElement = body;
      },
    });
    const thirdInput = inputs.at(-1)!;
    thirdInput.files = [{ text: async () => '<opml/>' }];
    await thirdInput.onchange?.();
    expect(docState.activeElement).toBe(importButton);

    // 4. Disconnected trigger falls back to fallbackFocus
    mocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json({ imported: 1, errors: [] }),
    );
    importOpmlWithToasts({
      isBusy: () => busy,
      setBusy: (next) => {
        busy = next;
      },
      trigger: () => importButton,
      fallbackFocus: [() => fallbackInput],
      onImported: async () => {
        importButton.isConnected = false;
        docState.activeElement = body;
      },
    });
    const fourthInput = inputs.at(-1)!;
    fourthInput.files = [{ text: async () => '<opml/>' }];
    await fourthInput.onchange?.();
    expect(docState.activeElement).toBe(fallbackInput);

    // 5. Does not steal focus when user moves focus to another control during upload
    const unrelatedLink = makeFocusable('unrelated-link');
    importButton.isConnected = true;
    importButton.focus();

    let resolveSlowImport!: (res: Response) => void;
    mocks.fetchWithCsrf.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          resolveSlowImport = resolve;
        }),
    );
    importOpmlWithToasts({
      isBusy: () => busy,
      setBusy: (next) => {
        busy = next;
      },
      trigger: importButton,
      fallbackFocus: fallbackInput,
    });
    const fifthInput = inputs.at(-1)!;
    fifthInput.files = [{ text: async () => '<opml/>' }];
    const slowPromise = fifthInput.onchange?.();
    await vi.waitFor(() => expect(busy).toBe(true));

    unrelatedLink.focus();
    resolveSlowImport(Response.json({ imported: 0, errors: [] }));
    await slowPromise;
    expect(docState.activeElement).toBe(unrelatedLink);

    // 6. Skips focus restoration on 401 redirect
    importButton.focus();
    mocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json({ error: 'Unauthorized' }, { status: 401 }),
    );
    importOpmlWithToasts({
      isBusy: () => busy,
      setBusy: (next) => {
        busy = next;
        if (next) docState.activeElement = body;
      },
      trigger: importButton,
      fallbackFocus: fallbackInput,
    });
    const sixthInput = inputs.at(-1)!;
    sixthInput.files = [{ text: async () => '<opml/>' }];
    await sixthInput.onchange?.();
    expect(docState.activeElement).toBe(body);
  });
});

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
});

describe('unified feed sync, URL, dialog, and health helpers', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('navigator', { onLine: true });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('returns skipped with an info toast when POST /api/feeds/[id]/refresh returns a completed skipped job', async () => {
    mocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json(
        {
          queued: true,
          job: {
            id: 'job-skipped-1',
            status: 'completed',
            result: {
              skipped: true,
              reason: 'feed_disabled',
              error: 'Feed is disabled',
            },
          },
        },
        { status: 202 },
      ),
    );

    const outcome = await syncFeed('feed-paused');
    expect(outcome).toBe('skipped');
    expect(mocks.addToast).toHaveBeenCalledTimes(1);
    expect(mocks.addToast).toHaveBeenCalledWith(
      'Feed sync skipped because this feed is paused',
      'info',
    );
  });

  it('returns skipped with an info toast when polling resolves a queued job with skipped: true', async () => {
    vi.useFakeTimers();
    mocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json(
        {
          queued: true,
          job: {
            id: 'job-skipped-poll',
            status: 'queued',
          },
        },
        { status: 202 },
      ),
    );
    const pollFetch = vi.fn().mockResolvedValueOnce(
      Response.json({
        job: {
          id: 'job-skipped-poll',
          status: 'completed',
          result: {
            skipped: true,
            reason: 'feed_disabled',
          },
        },
      }),
    );
    vi.stubGlobal('fetch', pollFetch);

    const pending = syncFeed('feed-paused');
    await vi.advanceTimersByTimeAsync(800);
    const outcome = await pending;

    expect(outcome).toBe('skipped');
    expect(pollFetch).toHaveBeenCalledTimes(1);
    expect(mocks.addToast).toHaveBeenCalledTimes(1);
    expect(mocks.addToast).toHaveBeenCalledWith(
      'Feed sync skipped because this feed is paused',
      'info',
    );
  });

  it('builds first-page feed href preserving unread, non-default sort, and showHidden while dropping page', () => {
    expect(
      buildFeedFirstPageHref('feed-1', {
        unreadOnly: true,
        sort: 'newest',
        showHiddenContent: true,
        currentSearch: '?page=3&unread=1&sort=newest&showHidden=1',
      }),
    ).toBe('/feeds/feed-1?unread=1&sort=newest&showHidden=1');

    expect(
      buildFeedFirstPageHref('feed-1', {
        unreadOnly: false,
        sort: 'ranked',
        showHiddenContent: false,
        currentSearch: '?page=4',
      }),
    ).toBe('/feeds/feed-1');

    expect(
      buildFeedFirstPageHref('feed-1', {
        currentSearch: '?page=2&unread=1&sort=oldest&showHidden=1',
      }),
    ).toBe('/feeds/feed-1?unread=1&sort=oldest&showHidden=1');
  });

  it('formats saved bookmark delete warnings, clear item toasts, sync announcements, and active-only errored feeds', () => {
    expect(formatSavedBookmarkDeleteWarning(0, 1)).toBe('');
    expect(formatSavedBookmarkDeleteWarning(1, 1)).toBe(
      'Warning: This will permanently delete 1 saved bookmark stored in this feed.',
    );
    expect(formatSavedBookmarkDeleteWarning(3, 2)).toBe(
      'Warning: This will permanently delete 3 saved bookmarks stored in these feeds.',
    );

    expect(
      formatClearFeedResultToast({ cleared: 0, preservedSaved: 0 }),
    ).toEqual({
      message: 'No unsaved stories to clear',
      type: 'info',
    });
    expect(
      formatClearFeedResultToast({ cleared: 0, preservedSaved: 2 }),
    ).toEqual({
      message: 'No unsaved stories to clear · 2 saved bookmarks preserved',
      type: 'info',
    });
    expect(
      formatClearFeedResultToast({ cleared: 1, preservedSaved: 1 }),
    ).toEqual({
      message: 'Cleared 1 story · 1 saved bookmark preserved',
      type: 'success',
    });
    expect(
      formatClearFeedResultToast({ cleared: 5, preservedSaved: 0 }),
    ).toEqual({
      message: 'Cleared 5 stories',
      type: 'success',
    });

    expect(getFeedSyncAnnouncement('completed')).toBe('Feed sync finished.');
    expect(getFeedSyncAnnouncement('skipped')).toBe(
      'Feed sync skipped because this feed is paused.',
    );
    expect(getFeedSyncAnnouncement('pending')).toBe('Feed sync is queued.');
    expect(getFeedSyncAnnouncement('failed')).toBe('Feed sync failed.');
    expect(getFeedSyncAnnouncement(false)).toBe('Feed sync failed.');

    expect(
      isErroredFeed({
        enabled: 1,
        error_count: 2,
        health_status: 'error',
      }),
    ).toBe(true);
    expect(
      isErroredFeed({
        enabled: 0,
        error_count: 5,
        health_status: 'error',
        last_fetch_status: 'error',
      }),
    ).toBe(false);

    expect(getFeedSyncAnnouncement('canceled')).toBe('Feed sync canceled.');

    expect(
      resolveFeedDisplayStatus({ enabled: 0, health_status: 'error' }),
    ).toBe('paused');
    expect(
      resolveFeedDisplayStatus({ enabled: 1, health_status: 'fetching' }),
    ).toBe('fetching');
    expect(
      resolveFeedDisplayStatus({ enabled: 1, health_status: 'queued' }),
    ).toBe('queued');
    expect(
      resolveFeedDisplayStatus({ enabled: 1, health_status: 'stale' }),
    ).toBe('stale');
    expect(
      resolveFeedDisplayStatus({
        enabled: 1,
        error_count: 1,
        last_fetch_status: 'success',
      }),
    ).toBe('error');
    expect(
      resolveFeedDisplayStatus({
        enabled: 1,
        error_count: 0,
        last_fetch_status: 'success',
      }),
    ).toBe('healthy');
    expect(
      resolveFeedDisplayStatus({
        enabled: 1,
        error_count: 0,
        last_fetch_status: 'never',
      }),
    ).toBe('never');
  });

  it('aborts syncFeed cleanly without stale toasts when signal aborts and reports fetch_canceled server outcomes', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    mocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json(
        {
          queued: true,
          job: { id: 'job-abort-1', status: 'queued' },
        },
        { status: 202 },
      ),
    );

    const abortedSync = syncFeed('feed-abort', { signal: controller.signal });
    await vi.advanceTimersByTimeAsync(100);
    controller.abort();
    await expect(abortedSync).resolves.toBe('canceled');
    expect(mocks.addToast).not.toHaveBeenCalled();

    // Centralized cancelFeedSync aborts any in-flight syncFeed for that feed without needing an external signal
    mocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json(
        {
          queued: true,
          job: { id: 'job-cancel-helper', status: 'queued' },
        },
        { status: 202 },
      ),
    );
    const canceledViaHelper = syncFeed('feed-cancel-helper');
    await vi.advanceTimersByTimeAsync(100);
    cancelFeedSync('feed-cancel-helper');
    await expect(canceledViaHelper).resolves.toBe('canceled');
    expect(mocks.addToast).not.toHaveBeenCalled();

    // Server-side fetch_canceled outcome emits info toast and returns 'canceled'
    mocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json(
        {
          queued: true,
          job: {
            id: 'job-server-canceled',
            status: 'completed',
            result: { skipped: true, reason: 'fetch_canceled' },
          },
        },
        { status: 202 },
      ),
    );
    await expect(syncFeed('feed-changed')).resolves.toBe('canceled');
    expect(mocks.addToast).toHaveBeenCalledWith(
      'Feed sync canceled because this feed changed',
      'info',
    );
  });
});
