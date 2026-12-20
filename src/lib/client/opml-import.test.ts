import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { OpmlImportResult, OpmlToastImportOptions } from '#lib/feeds.ts';

const navMocks = vi.hoisted(() => ({
  refreshAll: vi.fn(async () => undefined),
}));

const feedsMocks = vi.hoisted(() => ({
  importOpmlWithToasts: vi.fn((_opts?: OpmlToastImportOptions) => undefined),
  importOpmlUrlWithToasts: vi.fn(
    async (_url?: string, _opts?: OpmlToastImportOptions) => undefined,
  ),
}));

const focusMocks = vi.hoisted(() => ({
  restore: vi.fn(),
}));

vi.mock('svelte', () => ({
  tick: vi.fn(async () => undefined),
}));

vi.mock('$app/navigation', () => navMocks);

vi.mock('#lib/feeds.ts', () => feedsMocks);

vi.mock('#lib/utils/focus.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('#lib/utils/focus.ts')>();
  return {
    ...actual,
    createFocusGuard: vi.fn(() => ({
      restore: focusMocks.restore,
      retain: vi.fn(),
    })),
  };
});

import { createOpmlImportController } from './opml-import.ts';

function createMockElement(tagName = 'button', ariaDisabled = 'false') {
  return {
    tagName: tagName.toUpperCase(),
    focus: vi.fn(),
    getAttribute: (name: string) =>
      name === 'aria-disabled' ? ariaDisabled : null,
  } as unknown as HTMLElement;
}

describe('createOpmlImportController', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function setupController(
    overrides: {
      onRevealSummary?: () => void;
      fallbackFocus?: Array<() => HTMLElement | null>;
    } = {},
  ) {
    let busy = false;
    let result: OpmlImportResult | null = null;
    let error = '';
    let errorsOpen = false;
    let remoteUrl = '  https://example.com/feeds.opml  ';
    const fileTriggerEl = createMockElement('button');
    const remoteInputEl = createMockElement('input');
    const remoteSubmitEl = createMockElement('button');
    const summaryEl = createMockElement('summary');
    const detailsEl = {
      scrollIntoView: vi.fn(),
      querySelector: vi.fn((selector: string) =>
        selector === 'summary' ? summaryEl : null,
      ),
    } as unknown as HTMLDetailsElement;

    const controller = createOpmlImportController({
      getUserScope: () => 'reader-1',
      isBusy: () => busy,
      setBusy: (next) => {
        busy = next;
      },
      setResult: (next) => {
        result = next;
      },
      setError: (next) => {
        error = next;
      },
      setErrorsOpen: (next) => {
        errorsOpen = next;
      },
      getErrorsDetailsEl: () => detailsEl,
      getRemoteUrl: () => remoteUrl,
      setRemoteUrl: (next) => {
        remoteUrl = next;
      },
      getFileTriggerEl: () => fileTriggerEl,
      getRemoteInputEl: () => remoteInputEl,
      getRemoteSubmitEl: () => remoteSubmitEl,
      fallbackFocus: overrides.fallbackFocus,
      onRevealSummary: overrides.onRevealSummary,
    });

    return {
      controller,
      getState: () => ({ busy, result, error, errorsOpen, remoteUrl }),
      setBusyState: (next: boolean) => {
        busy = next;
      },
      setRemoteUrlState: (next: string) => {
        remoteUrl = next;
      },
      fileTriggerEl,
      remoteInputEl,
      remoteSubmitEl,
      summaryEl,
      detailsEl,
    };
  }

  it('guards aria-disabled and busy file imports before invoking importOpmlWithToasts', () => {
    const { controller, setBusyState, fileTriggerEl } = setupController();

    const disabledBtn = createMockElement('button', 'true');
    const preventDefault = vi.fn();
    const stopPropagation = vi.fn();
    expect(
      controller.importFile({
        currentTarget: disabledBtn,
        preventDefault,
        stopPropagation,
      }),
    ).toBe(false);
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(stopPropagation).toHaveBeenCalledTimes(1);
    expect(feedsMocks.importOpmlWithToasts).not.toHaveBeenCalled();

    setBusyState(true);
    expect(controller.importFile()).toBe(false);
    expect(feedsMocks.importOpmlWithToasts).not.toHaveBeenCalled();

    setBusyState(false);
    expect(
      controller.importFile({
        currentTarget: fileTriggerEl,
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      }),
    ).toBe(true);
    expect(feedsMocks.importOpmlWithToasts).toHaveBeenCalledTimes(1);
    expect(controller.getDismissRestoreTarget()).toBe('file');
    const options = feedsMocks.importOpmlWithToasts.mock
      .calls[0]?.[0] as OpmlToastImportOptions;
    expect(options.userScope).toBe('reader-1');
    expect(
      typeof options.trigger === 'function' ? options.trigger() : null,
    ).toBe(fileTriggerEl);
  });

  it('trims remote URL, clears on clean success, and preserves URL when errors occur', async () => {
    const fallbackEl = createMockElement('input');
    const {
      controller,
      getState,
      setRemoteUrlState,
      fileTriggerEl,
      remoteSubmitEl,
    } = setupController({ fallbackFocus: [() => fallbackEl] });

    const submitEvent = { preventDefault: vi.fn() } as unknown as SubmitEvent;
    expect(await controller.importRemoteUrl(submitEvent)).toBe(true);
    expect(submitEvent.preventDefault).toHaveBeenCalledTimes(1);
    expect(controller.getDismissRestoreTarget()).toBe('url');
    expect(feedsMocks.importOpmlUrlWithToasts).toHaveBeenCalledTimes(1);
    expect(feedsMocks.importOpmlUrlWithToasts.mock.calls[0]?.[0]).toBe(
      'https://example.com/feeds.opml',
    );

    const options = feedsMocks.importOpmlUrlWithToasts.mock
      .calls[0]?.[1] as OpmlToastImportOptions;
    expect(
      typeof options.trigger === 'function' ? options.trigger() : null,
    ).toBe(remoteSubmitEl);
    const fallbacks = options.fallbackFocus as Array<() => HTMLElement | null>;
    expect(fallbacks.map((fn) => fn())).toEqual([fileTriggerEl, fallbackEl]);

    // Partial error preserves URL and opens errors when added+updated === 0
    await options.onResult?.({
      imported: 0,
      added: 0,
      updated: 0,
      unchanged: 0,
      errors: ['https://bad.example: Invalid XML'],
    });
    expect(getState().errorsOpen).toBe(true);
    expect(getState().remoteUrl).toBe('  https://example.com/feeds.opml  ');

    // Clean success clears remote URL
    await options.onResult?.({
      imported: 2,
      added: 2,
      updated: 0,
      unchanged: 0,
      errors: [],
    });
    expect(getState().errorsOpen).toBe(false);
    expect(getState().remoteUrl).toBe('');

    // Empty URL does not submit
    setRemoteUrlState('   ');
    expect(
      await controller.importRemoteUrl({
        preventDefault: vi.fn(),
      } as unknown as SubmitEvent),
    ).toBe(false);
    expect(feedsMocks.importOpmlUrlWithToasts).toHaveBeenCalledTimes(1);
  });

  it('expands disclosure on error/result/inspect, scrolls and focuses summary, and isolates refresh errors', async () => {
    const reveal = vi.fn();
    const { controller, getState, detailsEl, summaryEl } = setupController({
      onRevealSummary: reveal,
    });

    controller.importFile();
    const options = feedsMocks.importOpmlWithToasts.mock
      .calls[0]?.[0] as OpmlToastImportOptions;

    await options.onError?.('Network failure');
    expect(reveal).toHaveBeenCalledTimes(1);
    expect(getState().error).toBe('Network failure');

    await options.onInspectErrors?.();
    expect(reveal).toHaveBeenCalledTimes(2);
    expect(getState().errorsOpen).toBe(true);
    expect(detailsEl.scrollIntoView).toHaveBeenCalledWith({
      behavior: 'smooth',
      block: 'nearest',
    });
    expect(summaryEl.focus).toHaveBeenCalledTimes(1);

    navMocks.refreshAll.mockRejectedValueOnce(new Error('offline'));
    await expect(
      options.onImported?.({
        imported: 1,
        added: 1,
        updated: 0,
        unchanged: 0,
        errors: [],
      }),
    ).resolves.toBeUndefined();
    expect(navMocks.refreshAll).toHaveBeenCalledTimes(1);
  });

  it('restores focus through deterministic fallback chains when dismissing summary', async () => {
    const searchEl = createMockElement('input');
    const headingEl = createMockElement('h1');
    const { controller, getState, fileTriggerEl, remoteInputEl } =
      setupController({
        fallbackFocus: [() => searchEl, () => headingEl],
      });

    // File import dismiss restores to file trigger then fallbacks
    controller.importFile();
    await controller.dismissSummary();
    expect(getState().result).toBeNull();
    expect(getState().error).toBe('');
    expect(getState().errorsOpen).toBe(false);

    const fileRestoreTargets = focusMocks.restore.mock.calls[0]?.[0] as Array<
      () => HTMLElement | null
    >;
    expect(fileRestoreTargets.map((fn) => fn())).toEqual([
      fileTriggerEl,
      fileTriggerEl,
      searchEl,
      headingEl,
    ]);

    // URL import dismiss restores to remote input then file trigger then fallbacks
    await controller.importRemoteUrl({
      preventDefault: vi.fn(),
    } as unknown as SubmitEvent);
    await controller.dismissSummary();
    const urlRestoreTargets = focusMocks.restore.mock.calls[1]?.[0] as Array<
      () => HTMLElement | null
    >;
    expect(urlRestoreTargets.map((fn) => fn())).toEqual([
      remoteInputEl,
      fileTriggerEl,
      searchEl,
      headingEl,
    ]);
  });

  it('wires preview state for confirm and cancel when setPreview is configured', async () => {
    let previewState: import('./opml-import.ts').OpmlImportPreviewState | null =
      null;
    let previewBusy = false;
    let busy = false;
    let result: OpmlImportResult | null = null;
    let error = '';
    let errorsOpen = false;
    let remoteUrl = 'https://blogroll.example/feeds.opml';

    const controller = createOpmlImportController({
      getUserScope: () => 'reader-1',
      isBusy: () => busy,
      setBusy: (next) => {
        busy = next;
      },
      setResult: (next) => {
        result = next;
      },
      setError: (next) => {
        error = next;
      },
      setErrorsOpen: (next) => {
        errorsOpen = next;
      },
      getErrorsDetailsEl: () => null,
      getRemoteUrl: () => remoteUrl,
      setRemoteUrl: (next) => {
        remoteUrl = next;
      },
      getFileTriggerEl: () => createMockElement('button'),
      getRemoteInputEl: () => createMockElement('input'),
      getRemoteSubmitEl: () => createMockElement('button'),
      setPreview: (next) => {
        previewState = next;
      },
      setPreviewBusy: (next) => {
        previewBusy = next;
      },
    });

    await controller.importRemoteUrl({
      preventDefault: vi.fn(),
    } as unknown as SubmitEvent);

    const options = feedsMocks.importOpmlUrlWithToasts.mock
      .calls[0]?.[1] as OpmlToastImportOptions;
    expect(options.onPreview).toBeTypeOf('function');

    const samplePreview = {
      new: [
        {
          status: 'new' as const,
          url: 'https://one.example/rss',
          displayUrl: 'https://one.example/rss',
          title: 'One',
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

    const confirmSpy = vi.fn(async (_urls: ReadonlyArray<string>) => {
      expect(previewBusy).toBe(true);
    });
    const cancelSpy = vi.fn();

    await options.onPreview?.(samplePreview, confirmSpy, cancelSpy, {
      kind: 'url',
      label: 'https://blogroll.example/feeds.opml',
    });
    expect(previewState).not.toBeNull();
    expect(previewState!.sourceLabel).toBe(
      'https://blogroll.example/feeds.opml',
    );

    // Cancel clears preview and delegates to cancelSpy without committing
    previewState!.cancel();
    expect(previewState).toBeNull();
    expect(previewBusy).toBe(false);
    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(confirmSpy).not.toHaveBeenCalled();

    // Confirm sets busy while committing and clears preview when finished
    await options.onPreview?.(samplePreview, confirmSpy, cancelSpy, {
      kind: 'url',
      label: 'https://blogroll.example/feeds.opml',
    });
    await previewState!.confirm(['https://one.example/rss']);
    expect(confirmSpy).toHaveBeenCalledWith(['https://one.example/rss']);
    expect(previewState).toBeNull();
    expect(previewBusy).toBe(false);
    expect(result).toBeNull();
    expect(error).toBe('');
    expect(errorsOpen).toBe(false);
  });

  it('launches remote blogroll preview via previewRemoteUrl with custom trigger and guards empty/busy calls', async () => {
    const { controller, setBusyState } = setupController();
    const blogrollTrigger = createMockElement('button');

    expect(
      await controller.previewRemoteUrl('   ', {
        trigger: () => blogrollTrigger,
      }),
    ).toBe(false);
    expect(feedsMocks.importOpmlUrlWithToasts).not.toHaveBeenCalled();

    setBusyState(true);
    expect(
      await controller.previewRemoteUrl(
        'https://author.example/blogroll.opml',
        { trigger: () => blogrollTrigger },
      ),
    ).toBe(false);
    expect(feedsMocks.importOpmlUrlWithToasts).not.toHaveBeenCalled();

    setBusyState(false);
    expect(
      await controller.previewRemoteUrl(
        '  https://author.example/blogroll.opml  ',
        { trigger: () => blogrollTrigger },
      ),
    ).toBe(true);
    expect(feedsMocks.importOpmlUrlWithToasts).toHaveBeenCalledTimes(1);
    expect(feedsMocks.importOpmlUrlWithToasts.mock.calls[0]?.[0]).toBe(
      'https://author.example/blogroll.opml',
    );
    const opts = feedsMocks.importOpmlUrlWithToasts.mock
      .calls[0]?.[1] as OpmlToastImportOptions;
    expect(typeof opts.trigger === 'function' ? opts.trigger() : null).toBe(
      blogrollTrigger,
    );
  });
});
