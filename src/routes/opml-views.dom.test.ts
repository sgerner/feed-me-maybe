import { flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OpmlImportResult } from '#lib/feeds.ts';
import { setupDomTestEnv, type DomTestEnv } from '#lib/test-utils/dom.ts';

const mocks = vi.hoisted(() => ({
  refreshAll: vi.fn<(...args: any[]) => any>(),
  goto: vi.fn<(...args: any[]) => any>(),
  fetchWithCsrf: vi.fn<(...args: any[]) => any>(),
  importOpmlWithToasts: vi.fn<(...args: any[]) => any>(),
  importOpmlUrlWithToasts: vi.fn<(...args: any[]) => any>(),
  openOpmlImportPicker: vi.fn<(...args: any[]) => any>(),
  importOpmlUrl: vi.fn<(...args: any[]) => any>(),
  reconcileOpmlOfflineCache: vi.fn<(...args: any[]) => any>(),
  pageData: { feedCategories: ['Tech'], userId: 'admin' } as Record<
    string,
    unknown
  >,
}));

vi.mock('$app/navigation', () => ({
  refreshAll: (...args: any[]) => mocks.refreshAll(...args),
  goto: (...args: any[]) => mocks.goto(...args),
}));

vi.mock('$app/forms', () => ({
  enhance: () => ({ destroy() {} }),
}));

vi.mock('$app/state', () => ({
  page: {
    get data() {
      return mocks.pageData;
    },
  },
}));

vi.mock('#lib/client/csrf.ts', () => ({
  FEED_DISCOVERY_TIMEOUT_MS: 30000,
  fetchWithCsrf: (...args: any[]) => mocks.fetchWithCsrf(...args),
}));

vi.mock('#lib/stores/toast.svelte.ts', () => ({
  addToast: () => {},
}));

vi.mock('#lib/stores/theme.svelte.ts', () => ({
  COLOR_MODES: ['system', 'light', 'dark'],
  THEMES: [
    {
      name: 'cerberus',
      label: 'Cerberus',
      lightThemeColor: '#f8f8fa',
      themeColor: '#121212',
    },
    {
      name: 'modern',
      label: 'Modern',
      lightThemeColor: '#f4f5fc',
      themeColor: '#1a1d3b',
    },
    {
      name: 'catppuccin',
      label: 'Catppuccin',
      lightThemeColor: '#eff1f5',
      themeColor: '#1e1e2e',
    },
    {
      name: 'rose',
      label: 'Rose',
      lightThemeColor: '#faf5f7',
      themeColor: '#1f191d',
    },
    {
      name: 'pine',
      label: 'Pine',
      lightThemeColor: '#f4f7f2',
      themeColor: '#151a13',
    },
    {
      name: 'seafoam',
      label: 'Seafoam',
      lightThemeColor: '#f2f9f8',
      themeColor: '#13262e',
    },
  ],
  themeStore: {
    current: 'cerberus',
    mode: 'system',
    resolvedMode: 'dark',
    set() {},
    setMode() {},
    toggleMode() {},
  },
}));

vi.mock('#lib/feeds.ts', () => ({
  importOpmlWithToasts: (...args: any[]) => mocks.importOpmlWithToasts(...args),
  importOpmlUrlWithToasts: (...args: any[]) =>
    mocks.importOpmlUrlWithToasts(...args),
  openOpmlImportPicker: (...args: any[]) => mocks.openOpmlImportPicker(...args),
  importOpmlUrl: (...args: any[]) => mocks.importOpmlUrl(...args),
  reconcileOpmlOfflineCache: (...args: any[]) =>
    mocks.reconcileOpmlOfflineCache(...args),
}));

vi.mock('#lib/components/ThemeChooser.svelte', () => ({
  default: () => {},
}));

import OnboardingPage from './onboarding/+page.svelte';
import SettingsPage from './settings/+page.svelte';

function installOpmlDom(env: DomTestEnv) {
  const selectProto = Object.getPrototypeOf(
    env.document.createElement('select'),
  ) as object;
  if (!Object.getOwnPropertyDescriptor(selectProto, 'value')?.set) {
    Object.defineProperty(selectProto, 'value', {
      configurable: true,
      get(this: HTMLSelectElement) {
        return this.getAttribute('value') ?? '';
      },
      set(this: HTMLSelectElement, next: string) {
        this.setAttribute('value', String(next ?? ''));
      },
    });
  }

  (
    env.window.Element.prototype as unknown as { scrollIntoView?: () => void }
  ).scrollIntoView ??= () => {};

  const storage = new Map<string, string>();
  const localStorageStub = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => {
      storage.set(key, String(value));
    },
    removeItem: (key: string) => {
      storage.delete(key);
    },
  };
  vi.stubGlobal('localStorage', localStorageStub);
  Object.defineProperty(env.window, 'localStorage', {
    configurable: true,
    writable: true,
    value: localStorageStub,
  });

  const timerRaf = (cb: FrameRequestCallback) =>
    setTimeout(() => cb(Date.now()), 0) as unknown as number;
  const timerCancelRaf = (id: number) =>
    clearTimeout(id as unknown as ReturnType<typeof setTimeout>);
  vi.stubGlobal('requestAnimationFrame', timerRaf);
  vi.stubGlobal('cancelAnimationFrame', timerCancelRaf);
  const prevRaf = env.window.requestAnimationFrame;
  const prevCancelRaf = env.window.cancelAnimationFrame;
  Object.defineProperty(env.window, 'requestAnimationFrame', {
    configurable: true,
    writable: true,
    value: timerRaf,
  });
  Object.defineProperty(env.window, 'cancelAnimationFrame', {
    configurable: true,
    writable: true,
    value: timerCancelRaf,
  });

  return {
    document: env.document,
    target: env.container,
    restore() {
      Object.defineProperty(env.window, 'requestAnimationFrame', {
        configurable: true,
        writable: true,
        value: prevRaf,
      });
      Object.defineProperty(env.window, 'cancelAnimationFrame', {
        configurable: true,
        writable: true,
        value: prevCancelRaf,
      });
      env.cleanup();
    },
  };
}

describe('OPML structured summary and full error disclosure across /settings and /onboarding', () => {
  const cleanupFns: Array<() => Promise<void> | void> = [];

  beforeEach(() => {
    mocks.refreshAll.mockReset().mockResolvedValue(undefined);
    mocks.goto.mockReset().mockResolvedValue(undefined);
    mocks.fetchWithCsrf.mockReset().mockResolvedValue({
      ok: true,
      json: async () => ({ success: true }),
    });
    mocks.importOpmlWithToasts.mockReset();
    mocks.importOpmlUrlWithToasts.mockReset().mockResolvedValue(undefined);
    mocks.openOpmlImportPicker.mockReset();
    mocks.importOpmlUrl.mockReset().mockResolvedValue(undefined);
    mocks.reconcileOpmlOfflineCache.mockReset().mockResolvedValue(undefined);
    mocks.pageData = { feedCategories: ['Tech'], userId: 'admin' };
  });

  afterEach(async () => {
    while (cleanupFns.length > 0) {
      const fn = cleanupFns.pop();
      await fn?.();
    }
    vi.unstubAllGlobals();
  });

  async function flushUi() {
    flushSync();
    for (let i = 0; i < 4; i++) {
      await tick();
      await Promise.resolve();
    }
    flushSync();
  }

  it('shows structured counts, untruncated error disclosure, and offline refresh wiring on /settings', async () => {
    const dom = installOpmlDom(setupDomTestEnv());
    cleanupFns.push(() => dom.restore());

    const instance = mount(SettingsPage, {
      target: dom.target,
      props: {
        data: {
          userId: 'admin',
          pollInterval: 30,
          articleOpenMode: 'app',
          hideOnOpen: false,
          rankingProvider: 'jev',
          rankingProviderConfigured: { jev: true, subq: false },
        } as any,
        form: null,
      },
    });
    cleanupFns.push(() => unmount(instance));
    await flushUi();

    const importBtn = Array.from(dom.target.querySelectorAll('button')).find(
      (btn) => btn.textContent?.replace(/\s+/g, ' ').trim() === 'Import OPML',
    );
    expect(importBtn).toBeDefined();
    importBtn!.click();
    await flushUi();

    expect(mocks.importOpmlWithToasts).toHaveBeenCalledTimes(1);
    const opts = mocks.importOpmlWithToasts.mock.calls[0]?.[0] as {
      userScope?: string;
      onStart?: () => void;
      onResult?: (res: OpmlImportResult) => void;
      onError?: (msg: string) => void;
      onInspectErrors?: () => Promise<void>;
      onImported?: (res: OpmlImportResult) => Promise<void>;
    };
    expect(opts.userScope).toBe('admin');

    const errors = [
      'Error importing https://err-1.example/rss: Feed URL must use http or https',
      'Error importing http://10.0.0.1/rss: Blocked private IP',
      'Error importing https://err-3.example/rss: Malformed URL',
    ];
    const summaryResult: OpmlImportResult = {
      imported: 4,
      added: 3,
      updated: 1,
      unchanged: 2,
      errors,
    };
    opts.onStart?.();
    opts.onResult?.(summaryResult);
    await opts.onImported?.(summaryResult);
    expect(mocks.refreshAll).toHaveBeenCalledTimes(1);
    await flushUi();

    expect(dom.target.textContent).toContain('3 added');
    expect(dom.target.textContent).toContain('1 updated');
    expect(dom.target.textContent).toContain('2 unchanged');
    expect(dom.target.textContent).toContain('3 failed');

    const opmlSection = dom.target.querySelector(
      'section[aria-labelledby="opml-heading"]',
    );
    const errorDetails = opmlSection?.querySelector(
      'details',
    ) as HTMLDetailsElement | null;
    expect(errorDetails).not.toBeNull();
    expect(errorDetails?.textContent).toContain(
      '3 failed subscriptions — view error details',
    );
    expect(
      Array.from(errorDetails!.querySelectorAll('li')).map((el) =>
        el.textContent?.trim(),
      ),
    ).toEqual(errors);

    await opts.onInspectErrors?.();
    await flushUi();
    expect(
      Boolean(errorDetails?.open || errorDetails?.hasAttribute('open')),
    ).toBe(true);
    expect(dom.document.activeElement).toBe(
      errorDetails?.querySelector('summary'),
    );

    // Refresh failure does not reject or clear the OPML summary card on /settings
    mocks.refreshAll.mockRejectedValueOnce(new Error('Refresh failed'));
    await expect(opts.onImported?.(summaryResult)).resolves.toBeUndefined();
    await flushUi();
    expect(dom.target.textContent).toContain('3 added');

    // Dismissing the OPML summary card restores focus to Import OPML on /settings
    const dismissBtn = Array.from(opmlSection!.querySelectorAll('button')).find(
      (btn) => btn.textContent?.replace(/\s+/g, ' ').trim() === 'Dismiss',
    ) as HTMLButtonElement | undefined;
    expect(dismissBtn).toBeDefined();
    dismissBtn!.focus();
    dismissBtn!.click();
    await flushUi();
    expect(opmlSection?.querySelector('details')).toBeNull();
    expect(dom.document.activeElement).toBe(importBtn);
  });

  it('shows validation errors, partial import structured counts, untruncated error disclosure, and offline cache sync on /onboarding', async () => {
    const dom = installOpmlDom(setupDomTestEnv());
    cleanupFns.push(() => dom.restore());

    const instance = mount(OnboardingPage, {
      target: dom.target,
    });
    cleanupFns.push(() => unmount(instance));
    await flushUi();

    const findImportButton = () =>
      Array.from(dom.target.querySelectorAll('button')).find(
        (btn) => btn.textContent?.replace(/\s+/g, ' ').trim() === 'Import OPML',
      );

    // 1. Invalid upload surfaces actionable HTTP 400 error on Step 1 instead of empty info state
    findImportButton()!.click();
    await flushUi();
    const firstCall = mocks.openOpmlImportPicker.mock.calls[0]?.[0] as {
      onStart?: () => void;
      onHttpError?: (msg?: string) => void;
      onSuccess?: (res: OpmlImportResult) => Promise<void>;
    };
    firstCall.onStart?.();
    firstCall.onHttpError?.(
      'This file is an HTML web page, not an OPML subscription list. Export an .opml file from your feed reader, or paste the site URL into Add feed.',
    );
    await flushUi();
    expect(dom.target.textContent).toContain('Step 1 of 2');
    expect(
      dom.target.querySelector('#opml-error')?.textContent?.trim(),
    ).toContain('HTML web page, not an OPML subscription list');

    // 2. Partial import with added + updated + unchanged + multiple errors reconciles offline cache, advances to Step 2, and renders every error in a disclosure panel
    findImportButton()!.click();
    await flushUi();
    const secondCall = mocks.openOpmlImportPicker.mock.calls[1]?.[0] as {
      onStart?: () => void;
      onSuccess?: (res: OpmlImportResult) => Promise<void>;
    };
    const partialResult: OpmlImportResult = {
      imported: 3,
      added: 2,
      updated: 1,
      unchanged: 5,
      errors: [
        'Error importing ftp://legacy.example/feed: Feed URL must use http or https',
        'Error importing http://192.168.1.10/rss: Blocked private address',
      ],
      updatedFeeds: [
        {
          id: 'updated-1',
          enabled: true,
          title: 'Updated Feed',
          openMode: 'app',
        },
      ],
    };
    secondCall.onStart?.();
    await secondCall.onSuccess?.(partialResult);
    await flushUi();

    expect(mocks.reconcileOpmlOfflineCache).toHaveBeenCalledWith(
      'admin',
      partialResult,
    );
    expect(dom.target.textContent).toContain('Step 2 of 2');
    expect(dom.target.textContent).toContain('2 added');
    expect(dom.target.textContent).toContain('1 updated');
    expect(dom.target.textContent).toContain('5 unchanged');
    expect(dom.target.textContent).toContain('2 failed');

    const detailsEl = dom.target.querySelector('details');
    expect(detailsEl).not.toBeNull();
    expect(detailsEl?.textContent).toContain(
      '2 failed subscriptions — view error details',
    );
    expect(
      Array.from(detailsEl!.querySelectorAll('li')).map((li) =>
        li.textContent?.trim(),
      ),
    ).toEqual(partialResult.errors);
  });

  it('reconciles multi-feed onboarding subscriptions with a full-backup OPML import across Step 1 and Step 2', async () => {
    const dom = installOpmlDom(setupDomTestEnv());
    cleanupFns.push(() => dom.restore());

    // Seed two feeds added during multi-feed onboarding (or server load) before OPML backup import
    mocks.pageData = {
      userId: 'admin',
      feedCategories: ['Engineering', 'News'],
      feeds: [
        {
          id: 'feed-alpha',
          title: 'Alpha Engineering',
          url: 'https://alpha.example/rss',
          category: 'Engineering',
        },
        {
          id: 'feed-beta',
          title: 'Beta Daily',
          url: 'https://beta.example/atom.xml',
          category: 'News',
        },
      ],
    };

    // Stub GET /api/feeds to return post-backup server state:
    // - feed-alpha was top-level in full FMM backup -> category cleared to '' (Unsorted) & title updated
    // - feed-beta stayed in News (unchanged)
    // - feed-gamma was added in Ops
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        feeds: [
          {
            id: 'feed-alpha',
            title: 'Alpha Restored Top-Level',
            url: 'https://alpha.example/rss',
            category: '',
          },
          {
            id: 'feed-beta',
            title: 'Beta Daily',
            url: 'https://beta.example/atom.xml',
            category: 'News',
          },
          {
            id: 'feed-gamma',
            title: 'Gamma Ops',
            url: 'https://gamma.example/feed.xml',
            category: 'Ops',
          },
        ],
      }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const instance = mount(OnboardingPage, {
      target: dom.target,
    });
    cleanupFns.push(() => unmount(instance));
    await flushUi();

    // Step 1 initially shows the 2 multi-feed onboarding subscriptions and Continue (2)
    expect(dom.target.textContent).toContain('Added feeds (2)');
    expect(dom.target.textContent).toContain('Alpha Engineering');
    expect(dom.target.textContent).toContain('Engineering');
    expect(dom.target.textContent).toContain('Continue (2)');

    const importBtn = Array.from(dom.target.querySelectorAll('button')).find(
      (btn) => btn.textContent?.replace(/\s+/g, ' ').trim() === 'Import OPML',
    );
    expect(importBtn).toBeDefined();
    importBtn!.click();
    await flushUi();

    const pickerOpts = mocks.openOpmlImportPicker.mock.calls[0]?.[0] as {
      onStart?: () => void;
      onSuccess?: (res: OpmlImportResult) => Promise<void>;
    };
    const backupResult: OpmlImportResult = {
      imported: 2,
      added: 1,
      updated: 1,
      unchanged: 1,
      errors: [],
      updatedFeeds: [
        {
          id: 'feed-alpha',
          enabled: true,
          title: 'Alpha Restored Top-Level',
          openMode: null,
        },
      ],
    };

    pickerOpts.onStart?.();
    await pickerOpts.onSuccess?.(backupResult);
    await flushUi();

    expect(mocks.reconcileOpmlOfflineCache).toHaveBeenCalledWith(
      'admin',
      backupResult,
    );
    expect(fetchMock).toHaveBeenCalledWith('/api/feeds');

    // Step 2 shows total 3 feeds + structured OPML summary
    const normalizedStep2Text =
      dom.target.textContent?.replace(/\s+/g, ' ') ?? '';
    expect(normalizedStep2Text).toContain('Step 2 of 2');
    expect(normalizedStep2Text).toContain('3 feeds added so far.');
    expect(normalizedStep2Text).toContain('1 added');
    expect(normalizedStep2Text).toContain('1 updated');
    expect(normalizedStep2Text).toContain('1 unchanged');
    expect(normalizedStep2Text).toContain('0 failed');

    // Navigating Back to Step 1 reflects merged list with Alpha's cleared category removed and Gamma added
    const backBtn = Array.from(dom.target.querySelectorAll('button')).find(
      (btn) => btn.textContent?.replace(/\s+/g, ' ').trim() === 'Back',
    );
    expect(backBtn).toBeDefined();
    backBtn!.click();
    await flushUi();

    expect(dom.target.textContent).toContain('Step 1 of 2');
    expect(dom.target.textContent).toContain('Added feeds (3)');
    expect(dom.target.textContent).toContain('Continue (3)');
    const addedSection = dom.target.querySelector(
      'section[aria-labelledby="onboarding-added-feeds-heading"]',
    );
    const addedHeading = addedSection?.querySelector(
      'h2#onboarding-added-feeds-heading',
    );
    const addedList = addedSection?.querySelector('ul');
    expect(addedHeading?.textContent?.trim()).toBe('Added feeds (3)');
    expect(addedList?.getAttribute('tabindex')).toBe('0');
    expect(addedList?.getAttribute('aria-labelledby')).toBe(
      'onboarding-added-feeds-heading',
    );
    expect(addedSection?.textContent).toContain('Alpha Restored Top-Level');
    expect(addedSection?.textContent).not.toContain('Engineering');
    expect(addedSection?.textContent).toContain('Beta Daily');
    expect(addedSection?.textContent).toContain('News');
    expect(addedSection?.textContent).toContain('Gamma Ops');
    expect(addedSection?.textContent).toContain('Ops');

    // Verify refresh failure resilience: if GET /api/feeds rejects on a subsequent partial OPML import, existing addedFeeds remain intact while summary + error disclosure update
    fetchMock.mockRejectedValueOnce(new Error('Network offline'));
    const importBtnAgain = Array.from(
      dom.target.querySelectorAll('button'),
    ).find(
      (btn) => btn.textContent?.replace(/\s+/g, ' ').trim() === 'Import OPML',
    );
    importBtnAgain!.click();
    await flushUi();

    const secondPickerOpts = mocks.openOpmlImportPicker.mock.calls[1]?.[0] as {
      onStart?: () => void;
      onSuccess?: (res: OpmlImportResult) => Promise<void>;
    };
    const partialOnOfflineRefresh: OpmlImportResult = {
      imported: 1,
      added: 1,
      updated: 0,
      unchanged: 3,
      errors: [
        'Error importing https://example.com/private.xml: URLs with embedded credentials are not supported',
      ],
    };
    secondPickerOpts.onStart?.();
    await secondPickerOpts.onSuccess?.(partialOnOfflineRefresh);
    await flushUi();

    const step2AfterRefreshError =
      dom.target.textContent?.replace(/\s+/g, ' ') ?? '';
    expect(step2AfterRefreshError).toContain('Step 2 of 2');
    expect(step2AfterRefreshError).toContain('3 feeds added so far.');
    expect(step2AfterRefreshError).toContain('1 added');
    expect(step2AfterRefreshError).toContain('3 unchanged');
    expect(step2AfterRefreshError).toContain('1 failed');
    expect(dom.target.querySelector('details')?.textContent).toContain(
      'URLs with embedded credentials are not supported',
    );

    // Navigating Back and running a no-op (unchanged > 0) OPML import refreshes server feeds on Step 1 without auto-advancing
    const backBtnAgain = Array.from(dom.target.querySelectorAll('button')).find(
      (btn) => btn.textContent?.replace(/\s+/g, ' ').trim() === 'Back',
    );
    backBtnAgain!.click();
    await flushUi();

    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        feeds: [
          {
            id: 'feed-alpha',
            title: 'Alpha Restored Top-Level',
            url: 'https://alpha.example/rss',
            category: '',
          },
          {
            id: 'feed-beta',
            title: 'Beta Daily',
            url: 'https://beta.example/atom.xml',
            category: 'News',
          },
          {
            id: 'feed-gamma',
            title: 'Gamma Ops',
            url: 'https://gamma.example/feed.xml',
            category: 'Ops',
          },
          {
            id: 'feed-delta',
            title: 'Delta Synced',
            url: 'https://delta.example/rss',
            category: 'Infra',
          },
        ],
      }),
    });

    const importBtnThird = Array.from(
      dom.target.querySelectorAll('button'),
    ).find(
      (btn) => btn.textContent?.replace(/\s+/g, ' ').trim() === 'Import OPML',
    );
    importBtnThird!.click();
    await flushUi();
    const thirdPickerOpts = mocks.openOpmlImportPicker.mock.calls[2]?.[0] as {
      onStart?: () => void;
      onSuccess?: (res: OpmlImportResult) => Promise<void>;
    };
    thirdPickerOpts.onStart?.();
    await thirdPickerOpts.onSuccess?.({
      imported: 0,
      added: 0,
      updated: 0,
      unchanged: 4,
      errors: [],
    });
    await flushUi();
    expect(dom.target.textContent).toContain('Step 1 of 2');
    expect(dom.target.textContent).toContain('Added feeds (4)');
    expect(dom.target.textContent).toContain('Continue (4)');

    // Remote OPML URL form is collapsed behind Import from URL on /onboarding and moves focus to input when expanded
    expect(
      dom.document.getElementById('onboarding-remote-opml-url'),
    ).toBeNull();
    const importFromUrlBtn = Array.from(
      dom.target.querySelectorAll<HTMLButtonElement>('button'),
    ).find(
      (btn) =>
        btn.textContent?.replace(/\s+/g, ' ').trim() === 'Import from URL',
    );
    expect(importFromUrlBtn).toBeDefined();
    expect(importFromUrlBtn!.getAttribute('aria-expanded')).toBe('false');
    importFromUrlBtn!.click();
    await flushUi();
    expect(importFromUrlBtn!.getAttribute('aria-expanded')).toBe('true');

    const onboardingUrlInput = dom.document.getElementById(
      'onboarding-remote-opml-url',
    ) as HTMLInputElement | null;
    expect(onboardingUrlInput).not.toBeNull();
    expect(dom.document.activeElement).toBe(onboardingUrlInput);
    onboardingUrlInput!.value = 'https://remote.example/onboarding.opml';
    onboardingUrlInput!.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();

    const onboardingForm = onboardingUrlInput!.closest('form');
    expect(onboardingForm).not.toBeNull();
    onboardingForm!.dispatchEvent(
      new Event('submit', {
        bubbles: true,
        cancelable: true,
      }),
    );
    await flushUi();
    expect(mocks.importOpmlUrl).toHaveBeenCalledWith(
      'https://remote.example/onboarding.opml',
      expect.any(Object),
    );
  });

  it('submits inline remote OPML URLs from /settings Data and privacy section', async () => {
    const dom = installOpmlDom(setupDomTestEnv());
    cleanupFns.push(() => dom.restore());

    const instance = mount(SettingsPage, {
      target: dom.target,
      props: {
        data: {
          userId: 'admin',
          pollInterval: 30,
          articleOpenMode: 'inline',
          hideOnOpen: false,
          rankingProvider: 'jev',
          rankingProviderConfigured: { jev: true, subq: false },
        } as any,
        form: null,
      },
    });
    cleanupFns.push(() => unmount(instance));
    await tick();
    flushSync();

    const settingsUrlInput = dom.document.getElementById(
      'settings-remote-opml-url',
    ) as HTMLInputElement | null;
    expect(settingsUrlInput).not.toBeNull();
    settingsUrlInput!.value = 'https://remote.example/settings-feeds.opml';
    settingsUrlInput!.dispatchEvent(new Event('input', { bubbles: true }));
    await tick();
    flushSync();

    const settingsForm = settingsUrlInput!.closest('form');
    expect(settingsForm).not.toBeNull();
    settingsForm!.dispatchEvent(
      new Event('submit', {
        bubbles: true,
        cancelable: true,
      }),
    );
    await tick();
    flushSync();

    expect(mocks.importOpmlUrlWithToasts).toHaveBeenCalledWith(
      'https://remote.example/settings-feeds.opml',
      expect.objectContaining({ userScope: 'admin' }),
    );
  });

  it('opens OpmlImportPreviewModal on /settings with default selections, Select All/Deselect All, Escape focus restore, and selective confirm', async () => {
    const dom = installOpmlDom(setupDomTestEnv());
    cleanupFns.push(() => dom.restore());

    const instance = mount(SettingsPage, {
      target: dom.target,
      props: {
        data: {
          userId: 'admin',
          pollInterval: 30,
          articleOpenMode: 'app',
          hideOnOpen: false,
          rankingProvider: 'jev',
          rankingProviderConfigured: { jev: true, subq: false },
        } as any,
        form: null,
      },
    });
    cleanupFns.push(() => unmount(instance));
    await flushUi();

    const importBtn = Array.from(dom.target.querySelectorAll('button')).find(
      (btn) => btn.textContent?.replace(/\s+/g, ' ').trim() === 'Import OPML',
    ) as HTMLButtonElement | undefined;
    expect(importBtn).toBeDefined();
    importBtn!.focus();
    importBtn!.click();
    await flushUi();

    const opts = mocks.importOpmlWithToasts.mock.calls[0]?.[0] as {
      onPreview?: (
        preview: import('#lib/feeds.ts').OpmlPreviewResult,
        confirm: (urls: ReadonlyArray<string>) => Promise<void>,
        cancel: () => void,
        source: { kind: 'file' | 'url'; label: string },
      ) => void;
    };
    expect(opts.onPreview).toBeTypeOf('function');

    const previewData: import('#lib/feeds.ts').OpmlPreviewResult = {
      new: [
        {
          status: 'new',
          url: 'https://alpha.example/rss',
          displayUrl: 'https://alpha.example/rss',
          title: 'Alpha Engineering',
          category: 'Engineering',
          duplicateCount: 1,
        },
        {
          status: 'new',
          url: 'https://beta.example/rss',
          displayUrl: 'https://beta.example/rss',
          title: 'Beta Design',
          category: 'Design',
          duplicateCount: 0,
        },
      ],
      existing: [
        {
          status: 'existing',
          url: 'https://existing.example/rss',
          displayUrl: 'https://existing.example/rss',
          title: 'Existing Daily',
          category: 'News',
          duplicateCount: 0,
          existingFeedId: 'feed-1',
          existingTitle: 'Existing Daily',
        },
      ],
      invalid: [
        {
          status: 'invalid',
          displayUrl: 'ftp://broken.example/rss',
          title: 'Broken Feed',
          category: 'Legacy',
          reason: 'Feed URL must use http or https',
        },
      ],
      summary: {
        total: 4,
        newCount: 2,
        existingCount: 1,
        invalidCount: 1,
        duplicateCount: 1,
      },
    };

    const confirmSpy = vi.fn(async (_urls: ReadonlyArray<string>) => undefined);
    const cancelSpy = vi.fn(() => {
      importBtn!.focus();
    });

    opts.onPreview?.(previewData, confirmSpy, cancelSpy, {
      kind: 'file',
      label: 'blogroll.opml',
    });
    await flushUi();

    const dialog = dom.target.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.getAttribute('aria-modal')).toBe('true');
    const dialogText = dialog?.textContent?.replace(/\s+/g, ' ') ?? '';
    expect(dialogText).toContain('2 new');
    expect(dialogText).toContain('1 already subscribed');
    expect(dialogText).toContain('1 invalid');
    expect(dialogText).toContain('1 duplicate collapsed');
    expect(dialogText).toContain('Duplicate in OPML (+1)');
    expect(dialogText).toContain('Engineering');
    expect(dialogText).toContain('Feed URL must use http or https');

    const checkboxes = Array.from(
      dialog!.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'),
    );
    expect(checkboxes).toHaveLength(4);
    // New feeds start checked, existing starts unchecked, invalid is disabled
    expect(checkboxes[0]?.checked).toBe(true);
    expect(checkboxes[1]?.checked).toBe(true);
    expect(checkboxes[2]?.checked).toBe(false);
    expect(checkboxes[3]?.disabled).toBe(true);
    expect(checkboxes[3]?.checked).toBe(false);

    const findModalBtn = (label: string) =>
      Array.from(dialog!.querySelectorAll<HTMLButtonElement>('button')).find(
        (btn) => btn.textContent?.replace(/\s+/g, ' ').trim() === label,
      );

    expect(findModalBtn('Import 2 feeds')).toBeDefined();

    // Select all checks existing feed too
    findModalBtn('Select all')!.click();
    await flushUi();
    expect(findModalBtn('Import 3 feeds')).toBeDefined();

    // Deselect all clears selection and disables confirm
    findModalBtn('Deselect all')!.click();
    await flushUi();
    const zeroConfirmBtn = findModalBtn('Import 0 feeds');
    expect(zeroConfirmBtn).toBeDefined();
    expect(zeroConfirmBtn?.getAttribute('aria-disabled')).toBe('true');

    // Escape closes modal without confirming and restores focus to trigger
    dom.document.dispatchEvent(
      new dom.target.ownerDocument.defaultView!.KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      }),
    );
    await flushUi();
    expect(dom.target.querySelector('[role="dialog"]')).toBeNull();
    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(dom.document.activeElement).toBe(importBtn);

    // Re-open, uncheck one new feed, and confirm selective import
    opts.onPreview?.(previewData, confirmSpy, cancelSpy, {
      kind: 'file',
      label: 'blogroll.opml',
    });
    await flushUi();
    const reopenedDialog = dom.target.querySelector('[role="dialog"]');
    const reopenedCheckboxes = Array.from(
      reopenedDialog!.querySelectorAll<HTMLInputElement>(
        'input[type="checkbox"]',
      ),
    );
    reopenedCheckboxes[1]!.checked = false;
    reopenedCheckboxes[1]!.dispatchEvent(
      new Event('change', { bubbles: true }),
    );
    await flushUi();

    const confirmOneBtn = Array.from(
      reopenedDialog!.querySelectorAll<HTMLButtonElement>('button'),
    ).find(
      (btn) => btn.textContent?.replace(/\s+/g, ' ').trim() === 'Import 1 feed',
    );
    expect(confirmOneBtn).toBeDefined();
    confirmOneBtn!.click();
    await flushUi();

    expect(confirmSpy).toHaveBeenCalledWith(['https://alpha.example/rss']);
    expect(dom.target.querySelector('[role="dialog"]')).toBeNull();
  });

  it('keeps /onboarding on Step 1 during preview and cancel, advancing only after confirmed import adds or updates feeds', async () => {
    const dom = installOpmlDom(setupDomTestEnv());
    cleanupFns.push(() => dom.restore());

    const instance = mount(OnboardingPage, {
      target: dom.target,
    });
    cleanupFns.push(() => unmount(instance));
    await flushUi();

    const importBtn = Array.from(dom.target.querySelectorAll('button')).find(
      (btn) => btn.textContent?.replace(/\s+/g, ' ').trim() === 'Import OPML',
    ) as HTMLButtonElement | undefined;
    expect(importBtn).toBeDefined();
    importBtn!.focus();
    importBtn!.click();
    await flushUi();

    const pickerOpts = mocks.openOpmlImportPicker.mock.calls[0]?.[0] as {
      onPreview?: (
        preview: import('#lib/feeds.ts').OpmlPreviewResult,
        confirm: (urls: ReadonlyArray<string>) => Promise<void>,
        cancel: () => void,
        source: { kind: 'file' | 'url'; label: string },
      ) => void;
      onSuccess?: (res: OpmlImportResult) => Promise<void>;
    };
    expect(pickerOpts.onPreview).toBeTypeOf('function');

    const previewData: import('#lib/feeds.ts').OpmlPreviewResult = {
      new: [
        {
          status: 'new',
          url: 'https://starter.example/rss',
          displayUrl: 'https://starter.example/rss',
          title: 'Starter Feed',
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

    const cancelSpy = vi.fn(() => {
      importBtn!.focus();
    });
    const confirmSpy = vi.fn(async (_urls: ReadonlyArray<string>) => {
      await pickerOpts.onSuccess?.({
        imported: 1,
        added: 1,
        updated: 0,
        unchanged: 0,
        errors: [],
      });
    });

    // Opening preview stays on Step 1
    pickerOpts.onPreview?.(previewData, confirmSpy, cancelSpy, {
      kind: 'file',
      label: 'starter.opml',
    });
    await flushUi();
    expect(dom.target.textContent).toContain('Step 1 of 2');
    expect(dom.target.querySelector('[role="dialog"]')).not.toBeNull();

    // Canceling closes modal, stays on Step 1, restores focus, and writes nothing
    const cancelBtn = Array.from(
      dom.target
        .querySelector('[role="dialog"]')!
        .querySelectorAll<HTMLButtonElement>('button'),
    ).find((btn) => btn.textContent?.replace(/\s+/g, ' ').trim() === 'Cancel');
    cancelBtn!.click();
    await flushUi();
    expect(dom.target.querySelector('[role="dialog"]')).toBeNull();
    expect(dom.target.textContent).toContain('Step 1 of 2');
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(dom.document.activeElement).toBe(importBtn);

    // Re-opening and confirming advances to Step 2
    pickerOpts.onPreview?.(previewData, confirmSpy, cancelSpy, {
      kind: 'file',
      label: 'starter.opml',
    });
    await flushUi();
    const confirmBtn = Array.from(
      dom.target
        .querySelector('[role="dialog"]')!
        .querySelectorAll<HTMLButtonElement>('button'),
    ).find(
      (btn) => btn.textContent?.replace(/\s+/g, ' ').trim() === 'Import 1 feed',
    );
    confirmBtn!.click();
    await flushUi();

    expect(confirmSpy).toHaveBeenCalledWith(['https://starter.example/rss']);
    expect(dom.target.querySelector('[role="dialog"]')).toBeNull();
    expect(dom.target.textContent).toContain('Step 2 of 2');
  });

  it('restores focus via real restoreOpmlImportFocus when dismissing OpmlImportPreviewModal via Escape, Cancel, Close, and backdrop click', async () => {
    const actualFeeds =
      await vi.importActual<typeof import('#lib/feeds.ts')>('#lib/feeds.ts');
    mocks.importOpmlUrlWithToasts.mockImplementation((...args) =>
      actualFeeds.importOpmlUrlWithToasts(
        ...(args as Parameters<typeof actualFeeds.importOpmlUrlWithToasts>),
      ),
    );
    mocks.importOpmlUrl.mockImplementation((...args) =>
      actualFeeds.importOpmlUrl(
        ...(args as Parameters<typeof actualFeeds.importOpmlUrl>),
      ),
    );

    const previewPayload = {
      new: [
        {
          status: 'new',
          url: 'https://alpha.example/rss',
          displayUrl: 'https://alpha.example/rss',
          title: 'Alpha Engineering',
          category: 'Engineering',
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
    mocks.fetchWithCsrf.mockImplementation(async () =>
      Response.json(previewPayload),
    );

    // 1. /settings: test all four dismiss paths with real restoreOpmlImportFocus
    const dom = installOpmlDom(setupDomTestEnv());
    cleanupFns.push(() => dom.restore());

    const settingsInstance = mount(SettingsPage, {
      target: dom.target,
      props: {
        data: {
          userId: 'admin',
          pollInterval: 30,
          articleOpenMode: 'app',
          hideOnOpen: false,
          rankingProvider: 'jev',
          rankingProviderConfigured: { jev: true, subq: false },
        } as any,
        form: null,
      },
    });
    cleanupFns.push(() => unmount(settingsInstance));
    await flushUi();

    const settingsUrlInput = dom.document.getElementById(
      'settings-remote-opml-url',
    ) as HTMLInputElement | null;
    expect(settingsUrlInput).not.toBeNull();
    settingsUrlInput!.value = 'https://remote.example/blogroll.opml';
    settingsUrlInput!.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();

    const settingsForm = settingsUrlInput!.closest('form');
    expect(settingsForm).not.toBeNull();

    const openSettingsPreview = async () => {
      settingsUrlInput!.focus();
      expect(dom.document.activeElement).toBe(settingsUrlInput);
      settingsForm!.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      );
      await flushUi();
      const dialog = dom.target.querySelector('[role="dialog"]');
      expect(dialog).not.toBeNull();
      expect(dialog!.contains(dom.document.activeElement)).toBe(true);
      return dialog!;
    };

    // 1a. Escape key
    await openSettingsPreview();
    dom.document.dispatchEvent(
      new dom.target.ownerDocument.defaultView!.KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      }),
    );
    await flushUi();
    expect(dom.target.querySelector('[role="dialog"]')).toBeNull();
    expect(dom.document.activeElement).toBe(settingsUrlInput);

    // 1b. Cancel button
    const cancelDialog = await openSettingsPreview();
    const cancelBtn = Array.from(
      cancelDialog.querySelectorAll<HTMLButtonElement>('button'),
    ).find((btn) => btn.textContent?.replace(/\s+/g, ' ').trim() === 'Cancel');
    expect(cancelBtn).toBeDefined();
    cancelBtn!.focus();
    cancelBtn!.click();
    await flushUi();
    expect(dom.target.querySelector('[role="dialog"]')).toBeNull();
    expect(dom.document.activeElement).toBe(settingsUrlInput);

    // 1c. Close button
    const closeDialog = await openSettingsPreview();
    const closeBtn = closeDialog.querySelector<HTMLButtonElement>(
      'button[aria-label="Close"]',
    );
    expect(closeBtn).not.toBeNull();
    closeBtn!.focus();
    closeBtn!.click();
    await flushUi();
    expect(dom.target.querySelector('[role="dialog"]')).toBeNull();
    expect(dom.document.activeElement).toBe(settingsUrlInput);

    // 1d. Backdrop click
    const backdropDialog = await openSettingsPreview();
    const backdrop = backdropDialog.parentElement as HTMLElement | null;
    expect(backdrop?.getAttribute('role')).toBe('presentation');
    backdrop!.click();
    await flushUi();
    expect(dom.target.querySelector('[role="dialog"]')).toBeNull();
    expect(dom.document.activeElement).toBe(settingsUrlInput);

    // 2. /onboarding: cancel with real restoreOpmlImportFocus stays on Step 1
    //    and restores focus to the triggering remote URL input
    const onboardingTarget = dom.document.createElement('div');
    dom.document.body.appendChild(onboardingTarget);
    const onboardingInstance = mount(OnboardingPage, {
      target: onboardingTarget,
    });
    cleanupFns.push(async () => {
      await unmount(onboardingInstance);
      onboardingTarget.remove();
    });
    await flushUi();

    const importFromUrlBtn = Array.from(
      onboardingTarget.querySelectorAll<HTMLButtonElement>('button'),
    ).find(
      (btn) =>
        btn.textContent?.replace(/\s+/g, ' ').trim() === 'Import from URL',
    );
    expect(importFromUrlBtn).toBeDefined();
    importFromUrlBtn!.click();
    await flushUi();

    const onboardingUrlInput = onboardingTarget.querySelector<HTMLInputElement>(
      '#onboarding-remote-opml-url',
    );
    expect(onboardingUrlInput).not.toBeNull();
    onboardingUrlInput!.focus();
    onboardingUrlInput!.value = 'https://remote.example/starter.opml';
    onboardingUrlInput!.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();

    const onboardingForm = onboardingUrlInput!.closest('form');
    expect(onboardingForm).not.toBeNull();
    onboardingForm!.dispatchEvent(
      new Event('submit', { bubbles: true, cancelable: true }),
    );
    await flushUi();

    const onboardingDialog = onboardingTarget.querySelector('[role="dialog"]');
    expect(onboardingDialog).not.toBeNull();
    expect(onboardingDialog!.contains(dom.document.activeElement)).toBe(true);

    const onboardingCancelBtn = Array.from(
      onboardingDialog!.querySelectorAll<HTMLButtonElement>('button'),
    ).find((btn) => btn.textContent?.replace(/\s+/g, ' ').trim() === 'Cancel');
    expect(onboardingCancelBtn).toBeDefined();
    onboardingCancelBtn!.focus();
    onboardingCancelBtn!.click();
    await flushUi();

    expect(onboardingTarget.querySelector('[role="dialog"]')).toBeNull();
    expect(onboardingTarget.textContent).toContain('Step 1 of 2');
    expect(dom.document.activeElement).toBe(onboardingUrlInput);
  });
});
