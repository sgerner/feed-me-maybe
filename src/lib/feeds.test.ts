import { tick } from 'svelte';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from 'vitest';

const mocks = vi.hoisted(() => ({
  goto: vi.fn<() => Promise<void>>(async () => undefined),
  fetchWithCsrf: vi.fn(),
  addToast: vi.fn(),
  reconcileCachedFeed: vi.fn<() => Promise<void>>(async () => undefined),
  refreshOfflineArticleBodies: vi.fn<() => Promise<boolean>>(async () => true),
}));

vi.mock('$app/navigation', () => ({ goto: mocks.goto }));
vi.mock('#lib/client/csrf.ts', () => ({ fetchWithCsrf: mocks.fetchWithCsrf }));
vi.mock('#lib/stores/toast.svelte.ts', () => ({ addToast: mocks.addToast }));
vi.mock('#lib/offline/index.ts', () => ({
  reconcileCachedFeed: mocks.reconcileCachedFeed,
  refreshOfflineArticleBodies: mocks.refreshOfflineArticleBodies,
}));

import {
  buildFeedFirstPageHref,
  buildOpmlExportHref,
  cancelFeedSync,
  formatClearFeedResultToast,
  formatSavedBookmarkDeleteWarning,
  getFeedSyncAnnouncement,
  importOpmlUrl,
  importOpmlUrlWithToasts,
  importOpmlWithToasts,
  isErroredFeed,
  openOpmlImportPicker,
  reconcileOpmlOfflineCache,
  resolveFeedDisplayStatus,
  retryFailedCrawls,
  syncFeed,
  syncFeeds,
} from './feeds';
import { sanitizeExternalHttpUrl } from './redirect-banner';

type MockFileEntry = {
  text: () => Promise<string>;
  arrayBuffer?: () => Promise<ArrayBuffer>;
  type?: string;
};

type MockFileInput = {
  type: string;
  accept: string;
  files: Array<MockFileEntry> | null;
  onchange: (() => Promise<void>) | null;
  click: Mock<(...args: any[]) => any>;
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

  it('emits a single structured summary toast with optional View errors action, reconciles offline cache, and refreshes only when feeds were added or updated', async () => {
    const { inputs } = setupMockDocument();
    const callOrder: string[] = [];
    mocks.reconcileCachedFeed.mockImplementation(async () => {
      callOrder.push('reconcileCachedFeed');
    });
    mocks.refreshOfflineArticleBodies.mockImplementation(async () => {
      callOrder.push('refreshOfflineArticleBodies');
      return true;
    });
    const onImported = vi.fn(async () => {
      callOrder.push('onImported');
    });
    const onResult = vi.fn();
    const onInspectErrors = vi.fn();

    const runScenario = async (payload: unknown) => {
      let busy = false;
      mocks.fetchWithCsrf.mockResolvedValueOnce(Response.json(payload));
      importOpmlWithToasts({
        userScope: 'admin',
        isBusy: () => busy,
        setBusy: (next) => {
          busy = next;
        },
        onResult,
        onInspectErrors,
        onImported,
      });
      const input = inputs.at(-1)!;
      input.files = [{ text: async () => '<opml version="1.0"/>' }];
      await input.onchange?.();
      expect(busy).toBe(false);
    };

    // Added + updated success -> reconciles updated feeds (including category & Unsorted reset) in IndexedDB, refreshes offline bodies, then calls onImported
    await runScenario({
      imported: 3,
      added: 1,
      updated: 2,
      unchanged: 4,
      errors: [],
      updatedFeeds: [
        {
          id: 'feed-updated-1',
          enabled: true,
          title: 'Updated Feed Title',
          category: 'Security',
          openMode: 'tab',
        },
        {
          id: 'feed-updated-unsorted',
          enabled: false,
          title: 'Paused Unsorted Feed',
          category: '',
          openMode: null,
        },
      ],
    });
    expect(mocks.fetchWithCsrf).toHaveBeenLastCalledWith('/api/opml/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ opml: '<opml version="1.0"/>' }),
    });
    expect(mocks.addToast).toHaveBeenLastCalledWith(
      'OPML imported: 1 added, 2 updated, 4 unchanged.',
      'success',
      3000,
      undefined,
    );
    expect(mocks.reconcileCachedFeed).toHaveBeenNthCalledWith(
      1,
      'admin',
      'feed-updated-1',
      {
        type: 'update',
        enabled: true,
        title: 'Updated Feed Title',
        category: 'Security',
        openMode: 'tab',
      },
    );
    expect(mocks.reconcileCachedFeed).toHaveBeenNthCalledWith(
      2,
      'admin',
      'feed-updated-unsorted',
      {
        type: 'update',
        enabled: false,
        title: 'Paused Unsorted Feed',
        category: '',
        openMode: null,
      },
    );
    expect(mocks.refreshOfflineArticleBodies).toHaveBeenCalledWith('admin');
    expect(callOrder).toEqual([
      'reconcileCachedFeed',
      'reconcileCachedFeed',
      'refreshOfflineArticleBodies',
      'onImported',
    ]);
    expect(onImported).toHaveBeenCalledTimes(1);

    // Partial success with multiple errors -> single warning toast + View errors ToastAction, full errors preserved in onResult
    mocks.addToast.mockClear();
    await runScenario({
      imported: 2,
      added: 2,
      updated: 0,
      unchanged: 1,
      errors: [
        'Error importing https://bad1.example/rss: Invalid URL',
        'Error importing https://bad2.example/rss: Blocked private IP',
      ],
    });
    expect(mocks.addToast).toHaveBeenCalledTimes(1);
    expect(mocks.addToast).toHaveBeenLastCalledWith(
      'OPML import partially succeeded: 2 added, 0 updated, 1 unchanged, 2 failed.',
      'warning',
      3000,
      { label: 'View errors', run: onInspectErrors },
    );
    expect(onResult).toHaveBeenLastCalledWith({
      imported: 2,
      added: 2,
      updated: 0,
      unchanged: 1,
      errors: [
        'Error importing https://bad1.example/rss: Invalid URL',
        'Error importing https://bad2.example/rss: Blocked private IP',
      ],
    });
    expect(onImported).toHaveBeenCalledTimes(2);

    // Zero added/updated, 3 unchanged, no errors -> info, no offline sync or refresh
    mocks.reconcileCachedFeed.mockClear();
    mocks.refreshOfflineArticleBodies.mockClear();
    await runScenario({
      imported: 0,
      added: 0,
      updated: 0,
      unchanged: 3,
      errors: [],
    });
    expect(mocks.addToast).toHaveBeenLastCalledWith(
      'No changes needed: 0 added, 0 updated, 3 unchanged.',
      'info',
      3000,
      undefined,
    );
    expect(mocks.reconcileCachedFeed).not.toHaveBeenCalled();
    expect(mocks.refreshOfflineArticleBodies).not.toHaveBeenCalled();
    expect(onImported).toHaveBeenCalledTimes(2);

    // Zero added/updated, with errors -> single error toast + View errors action, no refresh
    await runScenario({
      imported: 0,
      added: 0,
      updated: 0,
      unchanged: 0,
      errors: ['Error importing https://bad.example/rss: Blocked'],
    });
    expect(mocks.addToast).toHaveBeenLastCalledWith(
      'OPML import failed: 0 added, 0 updated, 0 unchanged, 1 failed.',
      'error',
      3000,
      { label: 'View errors', run: onInspectErrors },
    );
    expect(onImported).toHaveBeenCalledTimes(2);

    // Sequential re-enable -> re-disable OPML imports reconcile the same feed's enabled + category state in IndexedDB
    mocks.reconcileCachedFeed.mockClear();
    mocks.refreshOfflineArticleBodies.mockClear();
    await runScenario({
      imported: 1,
      added: 0,
      updated: 1,
      unchanged: 0,
      errors: [],
      updatedFeeds: [
        {
          id: 'feed-flip-client',
          enabled: true,
          title: 'Flip Client Feed',
          category: 'Security',
          openMode: 'tab',
        },
      ],
    });
    await runScenario({
      imported: 1,
      added: 0,
      updated: 1,
      unchanged: 0,
      errors: [],
      updatedFeeds: [
        {
          id: 'feed-flip-client',
          enabled: false,
          title: 'Flip Client Feed',
          category: '',
          openMode: 'tab',
        },
      ],
    });
    expect(mocks.reconcileCachedFeed).toHaveBeenNthCalledWith(
      1,
      'admin',
      'feed-flip-client',
      {
        type: 'update',
        enabled: true,
        title: 'Flip Client Feed',
        category: 'Security',
        openMode: 'tab',
      },
    );
    expect(mocks.reconcileCachedFeed).toHaveBeenNthCalledWith(
      2,
      'admin',
      'feed-flip-client',
      {
        type: 'update',
        enabled: false,
        title: 'Flip Client Feed',
        category: '',
        openMode: 'tab',
      },
    );
    expect(mocks.refreshOfflineArticleBodies).toHaveBeenCalledTimes(2);
    expect(onImported).toHaveBeenCalledTimes(4);
  });

  it('decodes ISO-8859-1, windows-1252, and UTF-16 OPML uploads via openOpmlImportPicker with zero U+FFFD replacement characters', async () => {
    const { inputs } = setupMockDocument();

    const makeByteFile = (bytes: Uint8Array, type = 'text/x-opml') => ({
      type,
      arrayBuffer: async () =>
        bytes.buffer.slice(
          bytes.byteOffset,
          bytes.byteOffset + bytes.byteLength,
        ) as ArrayBuffer,
      text: async () => new TextDecoder('utf-8').decode(bytes),
    });

    // 1. ISO-8859-1 OPML upload
    const isoXml =
      '<?xml version="1.0" encoding="ISO-8859-1"?><opml version="2.0"><body><outline text="Caf\xe9 M\xfcnchner \xdcbersicht" xmlUrl="https://iso.example/rss"/></body></opml>';
    const isoBytes = Uint8Array.from(isoXml, (c) => c.charCodeAt(0));
    mocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json({
        imported: 1,
        added: 1,
        updated: 0,
        unchanged: 0,
        errors: [],
      }),
    );
    openOpmlImportPicker();
    inputs[0]!.files = [makeByteFile(isoBytes)];
    await inputs[0]!.onchange?.();

    const isoSent = JSON.parse(
      String(mocks.fetchWithCsrf.mock.calls[0]?.[1]?.body),
    ) as { opml: string };
    expect(isoSent.opml).toContain('Café Münchner Übersicht');
    expect(isoSent.opml).not.toContain('\uFFFD');

    // 2. windows-1252 OPML upload (0x92 ’, 0x96 –, accented chars)
    const winPrefix =
      '<?xml version="1.0" encoding="windows-1252"?><opml version="2.0"><body><outline text="';
    const winSuffix = '" xmlUrl="https://cp1252.example/rss"/></body></opml>';
    const winBytes = new Uint8Array([
      ...Array.from(winPrefix, (c) => c.charCodeAt(0)),
      0x4c,
      0x92,
      0xc9,
      0x63,
      0x68,
      0x6f,
      0x20,
      0x96,
      0x20,
      0xc9,
      0x64,
      0x69,
      0x74,
      0x69,
      0x6f,
      0x6e,
      ...Array.from(winSuffix, (c) => c.charCodeAt(0)),
    ]);
    mocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json({
        imported: 1,
        added: 1,
        updated: 0,
        unchanged: 0,
        errors: [],
      }),
    );
    openOpmlImportPicker();
    inputs[1]!.files = [makeByteFile(winBytes)];
    await inputs[1]!.onchange?.();

    const winSent = JSON.parse(
      String(mocks.fetchWithCsrf.mock.calls[1]?.[1]?.body),
    ) as { opml: string };
    expect(winSent.opml).toContain('L’Écho – Édition');
    expect(winSent.opml).not.toContain('\uFFFD');

    // 3. Remote OPML URL import helper & export href builder
    mocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json({
        imported: 2,
        added: 2,
        updated: 0,
        unchanged: 0,
        errors: [],
        warnings: [
          'Ignored invalid fmmCssSelector on https://warn.example/rss',
        ],
      }),
    );
    const onResult = vi.fn();
    await importOpmlUrlWithToasts('  https://public.example/feeds.opml  ', {
      userScope: 'admin',
      onResult,
    });
    expect(mocks.fetchWithCsrf).toHaveBeenLastCalledWith('/api/opml/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://public.example/feeds.opml' }),
    });
    expect(onResult).toHaveBeenCalledWith(
      expect.objectContaining({
        added: 2,
        warnings: [
          'Ignored invalid fmmCssSelector on https://warn.example/rss',
        ],
      }),
    );

    // Blank URL is ignored without network call
    await importOpmlUrl('   ');
    expect(mocks.fetchWithCsrf).toHaveBeenCalledTimes(3);

    expect(buildOpmlExportHref()).toBe('/api/opml/export');
    expect(buildOpmlExportHref({ status: 'active' })).toBe(
      '/api/opml/export?status=active',
    );
    expect(
      buildOpmlExportHref({ status: 'active', category: 'Tech & Science' }),
    ).toBe('/api/opml/export?status=active&category=Tech+%26+Science');
    expect(
      buildOpmlExportHref({ status: 'active', feedIds: ['f1', 'f2'] }),
    ).toBe('/api/opml/export?status=active&id=f1&id=f2');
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

  it('prefers connected non-body document.activeElement over options.trigger and restores [capturedOrigin, trigger, ...fallbackFocus]', async () => {
    const body = { tagName: 'BODY' };
    let activeEl: unknown = body;
    const makeControl = (tagName: string) => {
      const control = {
        tagName,
        isConnected: true,
        disabled: false,
        focus: vi.fn(() => {
          if (control.isConnected && !control.disabled) {
            activeEl = control;
          }
        }),
      };
      return control;
    };

    const urlInput = makeControl('INPUT');
    const submitBtn = makeControl('BUTTON');
    const fallbackBtn = makeControl('BUTTON');

    vi.stubGlobal('document', {
      body,
      get activeElement() {
        return activeEl;
      },
    });

    // 1. Enter from focused URL input while options.trigger points to submitBtn:
    //    captures urlInput as origin and restores focus to urlInput after completion
    activeEl = urlInput;
    mocks.fetchWithCsrf.mockImplementationOnce(async () => {
      // Simulate focus dropping to body mid-request
      activeEl = body;
      return Response.json({
        imported: 1,
        added: 1,
        updated: 0,
        unchanged: 0,
        errors: [],
      });
    });

    await importOpmlUrl('https://example.com/feeds.opml', {
      trigger: () => submitBtn,
      fallbackFocus: [() => fallbackBtn],
    });

    expect(urlInput.focus).toHaveBeenCalledTimes(1);
    expect(submitBtn.focus).not.toHaveBeenCalled();
    expect(activeEl).toBe(urlInput);

    // 2. When capturedOrigin becomes disconnected, falls back to options.trigger
    urlInput.focus.mockClear();
    submitBtn.focus.mockClear();
    fallbackBtn.focus.mockClear();
    activeEl = urlInput;
    mocks.fetchWithCsrf.mockImplementationOnce(async () => {
      urlInput.isConnected = false;
      activeEl = body;
      return Response.json({
        imported: 1,
        added: 1,
        updated: 0,
        unchanged: 0,
        errors: [],
      });
    });

    await importOpmlUrl('https://example.com/feeds.opml', {
      trigger: () => submitBtn,
      fallbackFocus: [() => fallbackBtn],
    });

    expect(urlInput.focus).not.toHaveBeenCalled();
    expect(submitBtn.focus).toHaveBeenCalledTimes(1);
    expect(activeEl).toBe(submitBtn);

    // 3. When both capturedOrigin and options.trigger are unavailable, falls back to fallbackFocus
    urlInput.isConnected = true;
    urlInput.focus.mockClear();
    submitBtn.focus.mockClear();
    fallbackBtn.focus.mockClear();
    activeEl = submitBtn;
    mocks.fetchWithCsrf.mockImplementationOnce(async () => {
      submitBtn.isConnected = false;
      activeEl = body;
      return Response.json({
        imported: 1,
        added: 1,
        updated: 0,
        unchanged: 0,
        errors: [],
      });
    });

    await importOpmlUrl('https://example.com/feeds.opml', {
      trigger: () => submitBtn,
      fallbackFocus: [() => urlInput, () => fallbackBtn],
    });

    expect(submitBtn.focus).not.toHaveBeenCalled();
    expect(urlInput.focus).toHaveBeenCalledTimes(1);
    expect(activeEl).toBe(urlInput);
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
        added: 2,
        updated: 1,
        unchanged: 4,
        errors: ['Bad outline 1', 42, 'Bad outline 2'],
      }),
    );
    expect(onStart).toHaveBeenCalledTimes(1);
    expect(onSuccess).toHaveBeenCalledWith({
      imported: 3,
      added: 2,
      updated: 1,
      unchanged: 4,
      errors: ['Bad outline 1', 'Bad outline 2'],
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
      createElement: Mock<(...args: any[]) => any>;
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
    expect(pausedResult).toBe('skipped');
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
    expect(await midPausePromise).toBe('skipped');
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

  it('toasts once and navigates to /login?returnTo=... on 401 from retryFailedCrawls without generic error toast', async () => {
    mocks.fetchWithCsrf.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 }),
    );

    const globalResult = await retryFailedCrawls();
    expect(globalResult).toBe(false);
    expect(mocks.addToast).toHaveBeenCalledTimes(1);
    expect(mocks.goto).toHaveBeenCalledWith(
      '/login?returnTo=%2Finbox%3Fcategory%3DTech',
      { replace: true },
    );

    mocks.addToast.mockClear();
    mocks.goto.mockClear();
    mocks.fetchWithCsrf.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 }),
    );

    const scopedResult = await retryFailedCrawls('feed-1');
    expect(scopedResult).toBe(false);
    expect(mocks.addToast).toHaveBeenCalledTimes(1);
    expect(mocks.goto).toHaveBeenCalledWith(
      '/login?returnTo=%2Finbox%3Fcategory%3DTech',
      { replace: true },
    );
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

  it('aborts in-flight syncFeed when OPML import disables a feed and reconciles offline cache', async () => {
    vi.useFakeTimers();
    mocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json(
        {
          queued: true,
          job: { id: 'job-opml-disabled', status: 'queued' },
        },
        { status: 202 },
      ),
    );
    const inFlightDisabled = syncFeed('feed-disabled-by-opml');
    await vi.advanceTimersByTimeAsync(100);

    await reconcileOpmlOfflineCache('admin', {
      imported: 1,
      added: 0,
      updated: 1,
      unchanged: 0,
      errors: [],
      updatedFeeds: [
        {
          id: 'feed-disabled-by-opml',
          enabled: false,
          title: 'Disabled via OPML',
          openMode: 'reader',
        },
      ],
    });

    await expect(inFlightDisabled).resolves.toBe('canceled');
    expect(mocks.reconcileCachedFeed).toHaveBeenCalledWith(
      'admin',
      'feed-disabled-by-opml',
      {
        type: 'update',
        enabled: false,
        title: 'Disabled via OPML',
        openMode: 'reader',
      },
    );
    expect(mocks.refreshOfflineArticleBodies).toHaveBeenCalledWith('admin');
  });

  it('leaves in-flight syncFeed and offline cache untouched when OPML import rolls back with HTTP 500', async () => {
    vi.useFakeTimers();
    const inputs: Array<{
      files: Array<{ text: () => Promise<string> }> | null;
      onchange: (() => Promise<void> | void) | null;
      click: Mock<(...args: any[]) => any>;
    }> = [];
    vi.stubGlobal('document', {
      activeElement: null,
      body: {},
      createElement: vi.fn(() => {
        const input = {
          type: '',
          accept: '',
          files: null,
          onchange: null,
          click: vi.fn(),
        };
        inputs.push(input);
        return input;
      }),
    });

    // Start an in-flight syncFeed before triggering OPML import
    mocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json(
        {
          queued: true,
          job: { id: 'job-survives-opml-rollback', status: 'queued' },
        },
        { status: 202 },
      ),
    );
    const pollFetch = vi.fn().mockResolvedValueOnce(
      Response.json({
        job: { id: 'job-survives-opml-rollback', status: 'completed' },
      }),
    );
    vi.stubGlobal('fetch', pollFetch);
    const inFlightSync = syncFeed('feed-active-1');
    await vi.advanceTimersByTimeAsync(100);

    // Simulate atomic server rollback (500) on POST /api/opml/import
    mocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json({ error: 'Failed to import OPML' }, { status: 500 }),
    );
    const onError = vi.fn();
    const onImported = vi.fn();
    const onResult = vi.fn();

    importOpmlWithToasts({
      userScope: 'admin',
      onError,
      onImported,
      onResult,
    });
    const picker = inputs.at(-1)!;
    picker.files = [{ text: async () => '<opml version="2.0"><body/></opml>' }];
    await picker.onchange?.();

    expect(onError).toHaveBeenCalledWith('Failed to import OPML');
    expect(onResult).not.toHaveBeenCalled();
    expect(onImported).not.toHaveBeenCalled();
    expect(mocks.reconcileCachedFeed).not.toHaveBeenCalled();
    expect(mocks.refreshOfflineArticleBodies).not.toHaveBeenCalled();
    expect(mocks.addToast).toHaveBeenCalledWith(
      'Failed to import OPML',
      'error',
    );

    // In-flight syncFeed was NOT canceled by the rolled-back OPML import
    await vi.advanceTimersByTimeAsync(800);
    await expect(inFlightSync).resolves.toBe('completed');
  });

  it('excludes suspended feeds from isErroredFeed so Suspended and Errored triage tabs stay disjoint', () => {
    expect(
      isErroredFeed({
        enabled: 1,
        poll_suspended_reason: 'gone_410',
        error_count: 1,
        last_fetch_status: 'error',
      }),
    ).toBe(false);
    expect(
      isErroredFeed({
        enabled: 1,
        health_status: 'suspended',
        error_count: 10,
        last_fetch_status: 'error',
      }),
    ).toBe(false);
    expect(
      isErroredFeed({
        enabled: 1,
        poll_suspended_reason: null,
        error_count: 2,
        last_fetch_status: 'error',
      }),
    ).toBe(true);
  });

  it('resolves dormant feed display status and sanitizes external publisher URLs', () => {
    expect(
      resolveFeedDisplayStatus({ enabled: 1, health_status: 'dormant' }),
    ).toBe('dormant');
    expect(
      resolveFeedDisplayStatus({
        enabled: 1,
        is_dormant: true,
        last_fetch_status: 'success',
      }),
    ).toBe('dormant');
    expect(
      resolveFeedDisplayStatus({
        enabled: 0,
        health_status: 'dormant',
      }),
    ).toBe('paused');
    expect(
      resolveFeedDisplayStatus({
        enabled: 1,
        poll_suspended_reason: 'gone_410',
        is_dormant: true,
        last_fetch_status: 'success',
      }),
    ).toBe('healthy');

    expect(
      sanitizeExternalHttpUrl('https://alice:hunter2@publisher.example/blog'),
    ).toBe('https://publisher.example/blog');
    expect(sanitizeExternalHttpUrl('http://publisher.example/news')).toBe(
      'http://publisher.example/news',
    );
    expect(sanitizeExternalHttpUrl('javascript:alert(1)')).toBeNull();
    expect(
      sanitizeExternalHttpUrl('data:text/html,<script>alert(1)</script>'),
    ).toBeNull();
    expect(sanitizeExternalHttpUrl('file:///etc/passwd')).toBeNull();
    expect(sanitizeExternalHttpUrl('')).toBeNull();
  });

  it('shows a single warning toast and issues no network request when manual syncFeeds or syncFeed runs offline', async () => {
    vi.stubGlobal('navigator', { onLine: false });

    await expect(syncFeeds()).resolves.toBe(false);
    expect(mocks.fetchWithCsrf).not.toHaveBeenCalled();
    expect(mocks.addToast).toHaveBeenCalledTimes(1);
    expect(mocks.addToast).toHaveBeenLastCalledWith(
      'You are offline. Reconnect to sync feeds.',
      'warning',
    );

    mocks.addToast.mockClear();
    await expect(syncFeed('feed-offline')).resolves.toBe(false);
    expect(mocks.fetchWithCsrf).not.toHaveBeenCalled();
    expect(mocks.addToast).toHaveBeenCalledTimes(1);
    expect(mocks.addToast).toHaveBeenLastCalledWith(
      'You are offline. Reconnect to sync feeds.',
      'warning',
    );

    // Silent background calls remain silent while offline
    mocks.addToast.mockClear();
    await expect(syncFeeds({ silent: true })).resolves.toBe(false);
    await expect(syncFeed('feed-offline', { silent: true })).resolves.toBe(
      false,
    );
    expect(mocks.fetchWithCsrf).not.toHaveBeenCalled();
    expect(mocks.addToast).not.toHaveBeenCalled();
  });

  it('sends { force: true } and shows user feedback when manual syncFeeds runs during an active silent sync', async () => {
    const futureNow = Date.now() + 60_000;
    vi.useFakeTimers();
    vi.setSystemTime(futureNow);

    let resolveSilent!: (res: Response) => void;
    mocks.fetchWithCsrf
      .mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            resolveSilent = resolve;
          }),
      )
      .mockResolvedValueOnce(
        Response.json({
          success: true,
          queued: 2,
          alreadyActive: 0,
          jobs: [],
        }),
      );

    const silentPromise = syncFeeds({ silent: true });
    expect(mocks.fetchWithCsrf).toHaveBeenCalledTimes(1);
    expect(mocks.fetchWithCsrf).toHaveBeenNthCalledWith(
      1,
      '/api/feeds/refresh',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ force: false }),
      }),
    );

    // Manual sync while silent request is still pending must NOT reuse silent request
    const manualResult = await syncFeeds();
    expect(manualResult).toBe(true);
    expect(mocks.fetchWithCsrf).toHaveBeenCalledTimes(2);
    expect(mocks.fetchWithCsrf).toHaveBeenNthCalledWith(
      2,
      '/api/feeds/refresh',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ force: true }),
      }),
    );
    expect(mocks.addToast).toHaveBeenCalledTimes(1);
    expect(mocks.addToast).toHaveBeenCalledWith(
      'Syncing feeds in background',
      'success',
    );

    resolveSilent(
      Response.json({
        success: true,
        queued: 0,
        alreadyActive: 0,
        jobs: [],
      }),
    );
    await expect(silentPromise).resolves.toBe(true);
    expect(mocks.addToast).toHaveBeenCalledTimes(1);
  });

  it('toasts No active feeds to sync when queued and alreadyActive are both 0, and Syncing feeds in background when active feeds exist', async () => {
    mocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json({
        success: true,
        queued: 0,
        alreadyActive: 0,
        jobs: [],
      }),
    );

    await expect(syncFeeds()).resolves.toBe(true);
    expect(mocks.addToast).toHaveBeenCalledTimes(1);
    expect(mocks.addToast).toHaveBeenLastCalledWith(
      'No active feeds to sync',
      'info',
    );

    mocks.addToast.mockClear();
    mocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json({
        success: true,
        queued: 0,
        alreadyActive: 1,
        jobs: [],
      }),
    );

    await expect(syncFeeds()).resolves.toBe(true);
    expect(mocks.addToast).toHaveBeenCalledTimes(1);
    expect(mocks.addToast).toHaveBeenLastCalledWith(
      'Syncing feeds in background',
      'success',
    );
  });

  it('posts to /api/opml/preview when onPreview is provided and submits selectedFeedUrls on confirm', async () => {
    const previewPayload = {
      new: [
        {
          status: 'new',
          url: 'https://a.example/rss',
          displayUrl: 'https://a.example/rss',
          title: 'Feed A',
          category: 'Tech',
          duplicateCount: 0,
        },
        {
          status: 'new',
          url: 'https://b.example/rss',
          displayUrl: 'https://b.example/rss',
          title: 'Feed B',
          category: 'Tech',
          duplicateCount: 0,
        },
      ],
      existing: [],
      invalid: [],
      summary: {
        total: 2,
        newCount: 2,
        existingCount: 0,
        invalidCount: 0,
        duplicateCount: 0,
      },
    };
    mocks.fetchWithCsrf
      .mockResolvedValueOnce(Response.json(previewPayload))
      .mockResolvedValueOnce(
        Response.json({
          imported: 1,
          added: 1,
          updated: 0,
          unchanged: 0,
          errors: [],
        }),
      );

    let capturedConfirm:
      ((selectedFeedUrls: ReadonlyArray<string>) => Promise<void>) | undefined;
    const onSuccess = vi.fn();

    await importOpmlUrl('https://blogroll.example/feeds.opml', {
      onPreview: (preview, confirm, _cancel, source) => {
        expect(preview.summary.newCount).toBe(2);
        expect(source).toEqual({
          kind: 'url',
          label: 'https://blogroll.example/feeds.opml',
        });
        capturedConfirm = confirm;
      },
      onSuccess,
    });

    expect(mocks.fetchWithCsrf).toHaveBeenCalledTimes(1);
    expect(mocks.fetchWithCsrf).toHaveBeenCalledWith(
      '/api/opml/preview',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ url: 'https://blogroll.example/feeds.opml' }),
      }),
    );
    expect(onSuccess).not.toHaveBeenCalled();

    await capturedConfirm?.(['https://a.example/rss']);

    expect(mocks.fetchWithCsrf).toHaveBeenCalledTimes(2);
    expect(mocks.fetchWithCsrf).toHaveBeenNthCalledWith(
      2,
      '/api/opml/import',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          url: 'https://blogroll.example/feeds.opml',
          selectedFeedUrls: ['https://a.example/rss'],
        }),
      }),
    );
    expect(onSuccess).toHaveBeenCalledWith(
      expect.objectContaining({ imported: 1, added: 1 }),
    );
  });

  it('restores focus on preview cancel after modal unmounts on tick and preserves focus moved outside the modal', async () => {
    const body = { tagName: 'BODY', isConnected: true, focus: vi.fn() };
    let activeEl: unknown = body;
    const makeControl = (tagName: string) => {
      const control = {
        tagName,
        id: '',
        isConnected: true,
        disabled: false,
        focus: vi.fn(() => {
          if (control.isConnected && !control.disabled) {
            activeEl = control;
          }
        }),
      };
      return control;
    };

    vi.stubGlobal('document', {
      body,
      get activeElement() {
        return activeEl;
      },
    });

    const previewPayload = {
      new: [
        {
          status: 'new',
          url: 'https://a.example/rss',
          displayUrl: 'https://a.example/rss',
          title: 'Feed A',
          category: 'Tech',
          duplicateCount: 0,
        },
      ],
      existing: [],
      invalid: [],
      summary: {
        total: 1,
        newCount: 1,
        existingCount: 0,
        invalidCount: 0,
        duplicateCount: 0,
      },
    };

    const openPreviewAndCaptureCancel = async (
      trigger: ReturnType<typeof makeControl>,
      fallback: ReturnType<typeof makeControl>,
    ) => {
      mocks.fetchWithCsrf.mockResolvedValueOnce(Response.json(previewPayload));
      let capturedCancel: (() => void) | undefined;
      await importOpmlUrl('https://blogroll.example/feeds.opml', {
        trigger: () => trigger,
        fallbackFocus: [() => fallback],
        onPreview: (_preview, _confirm, cancel) => {
          capturedCancel = cancel;
        },
      });
      expect(capturedCancel).toBeTypeOf('function');
      return capturedCancel!;
    };

    // 1. Mounted modal element holds focus when cancel() runs synchronously and
    //    unmounts before tick() resolves -> focus returns to trigger after tick().
    const triggerBtn = makeControl('BUTTON');
    const fallbackBtn = makeControl('BUTTON');
    const modalCancelBtn = makeControl('BUTTON');
    activeEl = triggerBtn;

    const cancel1 = await openPreviewAndCaptureCancel(triggerBtn, fallbackBtn);

    // Modal mounts and holds focus while cancel() is invoked synchronously
    activeEl = modalCancelBtn;
    cancel1();
    // Simulate Svelte unmounting the modal before tick() resolves
    modalCancelBtn.isConnected = false;
    await tick();
    await Promise.resolve();

    expect(triggerBtn.focus).toHaveBeenCalledTimes(1);
    expect(activeEl).toBe(triggerBtn);

    // 2. If another connected element outside the modal holds focus when tick()
    //    resolves, focus is NOT stolen back to the trigger.
    triggerBtn.focus.mockClear();
    fallbackBtn.focus.mockClear();
    const otherControl = makeControl('INPUT');
    const modalCancelBtn2 = makeControl('BUTTON');
    activeEl = triggerBtn;

    const cancel2 = await openPreviewAndCaptureCancel(triggerBtn, fallbackBtn);

    activeEl = modalCancelBtn2;
    cancel2();
    modalCancelBtn2.isConnected = false;
    activeEl = otherControl;
    await tick();
    await Promise.resolve();

    expect(triggerBtn.focus).not.toHaveBeenCalled();
    expect(fallbackBtn.focus).not.toHaveBeenCalled();
    expect(activeEl).toBe(otherControl);

    // 3. If the trigger did not have focus when starting import (hadFocus === false),
    //    cancel() exits without stealing focus.
    triggerBtn.focus.mockClear();
    const modalCancelBtn3 = makeControl('BUTTON');
    activeEl = body;

    const cancel3 = await openPreviewAndCaptureCancel(triggerBtn, fallbackBtn);

    activeEl = modalCancelBtn3;
    cancel3();
    modalCancelBtn3.isConnected = false;
    activeEl = body;
    await tick();
    await Promise.resolve();

    expect(triggerBtn.focus).not.toHaveBeenCalled();
    expect(fallbackBtn.focus).not.toHaveBeenCalled();
    expect(activeEl).toBe(body);

    // 4. If capturedOrigin disconnects before cancel resolves, falls back to
    //    options.trigger and then options.fallbackFocus.
    triggerBtn.focus.mockClear();
    fallbackBtn.focus.mockClear();
    const originInput = makeControl('INPUT');
    const modalCancelBtn4 = makeControl('BUTTON');
    activeEl = originInput;

    const cancel4 = await openPreviewAndCaptureCancel(triggerBtn, fallbackBtn);

    activeEl = modalCancelBtn4;
    originInput.isConnected = false;
    cancel4();
    modalCancelBtn4.isConnected = false;
    activeEl = body;
    await tick();
    await Promise.resolve();

    expect(originInput.focus).not.toHaveBeenCalled();
    expect(triggerBtn.focus).toHaveBeenCalledTimes(1);
    expect(activeEl).toBe(triggerBtn);

    // 5. A browser may focus #main-content after removing the modal; in that
    //    case focus returns to the URL input supplied as the trigger.
    triggerBtn.focus.mockClear();
    fallbackBtn.focus.mockClear();
    const urlInput = makeControl('INPUT');
    const mainContent = makeControl('MAIN');
    mainContent.id = 'main-content';
    const modalCancelBtn5 = makeControl('BUTTON');
    activeEl = urlInput;

    const cancel5 = await openPreviewAndCaptureCancel(urlInput, fallbackBtn);

    activeEl = modalCancelBtn5;
    cancel5();
    modalCancelBtn5.isConnected = false;
    activeEl = mainContent;
    await tick();
    await Promise.resolve();

    expect(urlInput.focus).toHaveBeenCalledTimes(1);
    expect(fallbackBtn.focus).not.toHaveBeenCalled();
    expect(activeEl).toBe(urlInput);
  });

  it('does not reclaim main-content focus when an OPML preview request fails', async () => {
    const body = { tagName: 'BODY', isConnected: true, focus: vi.fn() };
    const urlInput = {
      tagName: 'INPUT',
      id: 'remote-url',
      isConnected: true,
      disabled: false,
      focus: vi.fn(),
    };
    const mainContent = {
      tagName: 'MAIN',
      id: 'main-content',
      isConnected: true,
      focus: vi.fn(),
    };
    let activeEl: unknown = urlInput;
    vi.stubGlobal('document', {
      body,
      get activeElement() {
        return activeEl;
      },
    });
    mocks.fetchWithCsrf.mockImplementationOnce(async () => {
      activeEl = mainContent;
      throw new TypeError('Failed to fetch');
    });
    const onNetworkError = vi.fn();

    await importOpmlUrl('https://blogroll.example/feeds.opml', {
      trigger: () => urlInput,
      onNetworkError,
      onPreview: vi.fn(),
    });

    expect(onNetworkError).toHaveBeenCalledOnce();
    expect(urlInput.focus).not.toHaveBeenCalled();
    expect(activeEl).toBe(mainContent);
  });

  it('falls back to /api/feeds/discover-batch when remote OPML preview rejects an HTML blogroll page', async () => {
    const { importOpmlUrl } = await import('./feeds.ts');

    mocks.fetchWithCsrf
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error:
              'This file is an HTML web page, not an OPML subscription list.',
          }),
          { status: 400, headers: { 'content-type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            new: [
              {
                status: 'new',
                url: 'https://friend.example/rss.xml',
                displayUrl: 'https://friend.example/rss.xml',
                title: 'Friend Blog',
                category: '',
                duplicateCount: 0,
              },
            ],
            existing: [],
            invalid: [],
            summary: {
              total: 1,
              newCount: 1,
              existingCount: 0,
              invalidCount: 0,
              duplicateCount: 0,
            },
            resolvedUrl: 'https://indie.example/blogroll',
            discoveredFromUrl: 'https://indie.example/blogroll',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            feeds: [{ id: 'feed-1', url: 'https://friend.example/rss.xml' }],
          }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        ),
      );

    let receivedSourceKind = '';
    let confirmFn:
      ((selectedFeedUrls: ReadonlyArray<string>) => Promise<void>) | null =
      null;
    const onSuccess = vi.fn();

    await importOpmlUrl('https://indie.example/blogroll', {
      onPreview: (_preview, confirm, _cancel, source) => {
        receivedSourceKind = source.kind;
        confirmFn = confirm;
      },
      onSuccess,
    });

    expect(receivedSourceKind).toBe('blogroll');
    expect(mocks.fetchWithCsrf).toHaveBeenNthCalledWith(
      2,
      '/api/feeds/discover-batch',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ url: 'https://indie.example/blogroll' }),
      }),
    );

    expect(confirmFn).toBeTruthy();
    await confirmFn!(['https://friend.example/rss.xml']);

    expect(mocks.fetchWithCsrf).toHaveBeenNthCalledWith(
      3,
      '/api/feeds',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          urls: ['https://friend.example/rss.xml'],
          discover: false,
        }),
      }),
    );
    expect(onSuccess).toHaveBeenCalledWith(
      expect.objectContaining({ added: 1, imported: 1, errors: [] }),
    );
  });

  it('previews a pasted URL list via /api/feeds/discover-batch and preserves truncatedCount', async () => {
    const { previewBatchFeedsWithToasts } = await import('./feeds.ts');

    mocks.fetchWithCsrf.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          new: [
            {
              status: 'new',
              url: 'https://one.example/feed.xml',
              displayUrl: 'https://one.example/feed.xml',
              title: 'One',
              category: '',
              duplicateCount: 0,
            },
          ],
          existing: [
            {
              status: 'existing',
              url: 'https://two.example/feed.xml',
              displayUrl: 'https://two.example/feed.xml',
              title: 'Two',
              category: '',
              duplicateCount: 0,
            },
          ],
          invalid: [],
          summary: {
            total: 2,
            newCount: 1,
            existingCount: 1,
            invalidCount: 0,
            duplicateCount: 0,
            truncatedCount: 5,
          },
          truncatedCount: 5,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );

    let capturedTruncated: number | undefined;
    await previewBatchFeedsWithToasts(
      { text: 'https://one.example/feed.xml\nhttps://two.example/feed.xml' },
      { kind: 'list', label: 'Pasted URL list' },
      {
        onPreview: (preview) => {
          capturedTruncated = preview.truncatedCount;
        },
      },
    );

    expect(capturedTruncated).toBe(5);
  });
});
