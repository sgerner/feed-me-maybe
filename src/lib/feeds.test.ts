import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  fetchWithCsrf: vi.fn(),
  addToast: vi.fn(),
}));

vi.mock('#lib/client/csrf.ts', () => ({ fetchWithCsrf: mocks.fetchWithCsrf }));
vi.mock('#lib/stores/toast.svelte.ts', () => ({ addToast: mocks.addToast }));

import { importOpmlWithToasts, openOpmlImportPicker } from './feeds';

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

  it('handles HTTP JSON errors, non-JSON HTTP errors, and network failures in toast mode', async () => {
    const { inputs } = setupMockDocument();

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
});
