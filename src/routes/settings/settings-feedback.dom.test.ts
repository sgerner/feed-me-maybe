import { flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearSessionExpired,
  isSessionExpired,
  markSessionExpired,
} from '#lib/client/session-auth.ts';
import {
  setInputValue,
  setupDomTestEnv,
  type DomTestEnv,
} from '#lib/test-utils/dom.ts';
import { hasExactVisibleLabelPrefix } from '#lib/utils/toggle-button.ts';

type EnhanceCallbackResult = (args: {
  result: { type: 'success' | 'failure' | 'error' };
  update: (opts?: { reset?: boolean }) => Promise<void>;
}) => Promise<void>;

type EnhanceSubmitFn = (input?: {
  formData: FormData;
  cancel: () => void;
}) => EnhanceCallbackResult | void;

const formEnhancers = vi.hoisted(() => new Map<string, EnhanceSubmitFn>());

const navMocks = vi.hoisted(() => ({
  afterNavigate: vi.fn(),
  beforeNavigate: vi.fn(),
  goto: vi.fn(async () => undefined),
  invalidate: vi.fn(async () => undefined),
  invalidateAll: vi.fn(async () => undefined),
  refreshAll: vi.fn(async () => undefined),
}));

const csrfMocks = vi.hoisted(() => ({
  fetchWithCsrf: vi.fn(),
}));

const feedsMocks = vi.hoisted(() => ({
  importOpmlUrlWithToasts: vi.fn(
    async (
      _url?: string,
      _opts?: { setBusy?: (busy: boolean) => void; trigger?: () => unknown },
    ) => undefined,
  ),
  importOpmlWithToasts: vi.fn(),
  retryFailedCrawls: vi.fn(async () => undefined),
  syncFeed: vi.fn(async () => undefined),
}));

const offlineMocks = vi.hoisted(() => ({
  clearOfflineCache: vi.fn(async () => undefined),
  getOfflineStorageSummary: vi.fn(async () => ({
    articleCount: 0,
    unreadArticleCount: 0,
    savedArticleCount: 0,
    digestCount: 0,
    imageCount: null as number | null,
    lastSnapshotAt: null as number | null,
    pendingOutboxCount: 0,
    storageEstimate: null as {
      usageBytes: number | null;
      quotaBytes: number | null;
    } | null,
    limits: {
      articles: 150,
      savedArticles: 100,
      digests: 8,
      images: 150,
      articleBodyBytes: 12 * 1024 * 1024,
    },
  })),
  refreshCachedSnapshot: vi.fn(async () => true),
  persistOfflineGlobalSettings: vi.fn(async () => undefined),
  getScheduledHeroImagePrefetchPromise: vi.fn<() => Promise<void> | null>(
    () => null,
  ),
}));

vi.mock('$app/env', () => ({
  browser: true,
  building: false,
  dev: false,
}));

vi.mock('$app/navigation', () => navMocks);

vi.mock('$app/forms', () => ({
  enhance: (formEl: HTMLFormElement, submit?: EnhanceSubmitFn) => {
    const action = formEl.getAttribute('action') ?? '';
    if (submit) {
      formEnhancers.set(action, submit);
    }
    return {
      destroy() {
        formEnhancers.delete(action);
      },
    };
  },
}));

vi.mock('#lib/client/csrf.ts', () => ({
  fetchWithCsrf: csrfMocks.fetchWithCsrf,
}));

vi.mock('#lib/feeds.ts', () => feedsMocks);

vi.mock('#lib/offline/index.ts', () => ({
  OFFLINE_ARTICLES_CHANGED_EVENT: 'feed-me-maybe:offline-articles-changed',
  OFFLINE_OUTBOX_CHANGED_EVENT: 'feed-me-maybe:offline-outbox-changed',
  clearOfflineCache: offlineMocks.clearOfflineCache,
  getOfflineStorageSummary: offlineMocks.getOfflineStorageSummary,
  getScheduledHeroImagePrefetchPromise:
    offlineMocks.getScheduledHeroImagePrefetchPromise,
  persistOfflineGlobalSettings: offlineMocks.persistOfflineGlobalSettings,
  refreshCachedSnapshot: offlineMocks.refreshCachedSnapshot,
}));

import { createReactiveProps } from '#lib/test-utils/reactive-props.svelte.ts';
import SettingsGeneralPage from './+page.svelte';
import SettingsMemoryPage from './memory/+page.svelte';

const selectValueDesc = Object.getOwnPropertyDescriptor(
  HTMLSelectElement.prototype,
  'value',
);
if (selectValueDesc && !selectValueDesc.set) {
  Object.defineProperty(HTMLSelectElement.prototype, 'value', {
    configurable: true,
    get() {
      return selectValueDesc.get?.call(this) ?? '';
    },
    set(next: string) {
      const target = String(next);
      const options = Array.from(
        (this as HTMLSelectElement).querySelectorAll('option'),
      );
      for (const opt of options) {
        if (opt.getAttribute('value') === target || opt.value === target) {
          opt.selected = true;
        } else {
          opt.selected = false;
        }
      }
    },
  });
}

describe('Settings inline feedback, memory archive controls, and status retry in DOM', () => {
  let domEnv: DomTestEnv;
  let mounted: Record<string, unknown> | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
    formEnhancers.clear();
    domEnv = setupDomTestEnv();
    domEnv.document.head.innerHTML =
      '<meta name="theme-color" content="#121212" />';
  });

  afterEach(async () => {
    if (mounted) {
      await unmount(mounted);
      mounted = null;
    }
    domEnv.cleanup();
  });

  it('renders 24 themes, rotates open-aware disclosure chevrons, and shows busy + polite saved confirmations on /settings', async () => {
    mounted = mount(SettingsGeneralPage, {
      target: domEnv.container,
      props: {
        data: {
          userId: 'admin',
          pollInterval: 15,
          articleOpenMode: 'app',
          hideOnOpen: false,
        } as never,
        form: null,
      },
    });
    flushSync();
    await tick();

    // 1. Appearance shows all 24 Skeleton v5 themes
    const appearanceSection = domEnv.container.querySelector(
      'section[aria-labelledby="appearance-heading"]',
    );
    expect(appearanceSection?.textContent).toContain('24 themes');
    expect(appearanceSection?.textContent).not.toContain('22 themes');

    // 2. Both <details> summaries replace static "+" with open-aware rotating chevron SVGs
    const detailsBlocks = Array.from(
      domEnv.container.querySelectorAll<HTMLDetailsElement>('details'),
    );
    expect(detailsBlocks).toHaveLength(2);
    for (const details of detailsBlocks) {
      const summary = details.querySelector('summary');
      expect(summary).not.toBeNull();
      expect(summary?.textContent).not.toContain('+');
      const chevron = summary?.querySelector('svg');
      expect(chevron).not.toBeNull();
      expect(chevron?.getAttribute('class')).toContain('group-open:rotate-180');
      expect(chevron?.getAttribute('class')).not.toContain(' rotate-180');
    }

    // Opening disclosures updates open-aware chevron class
    detailsBlocks[0]!.open = true;
    detailsBlocks[0]!.dispatchEvent(new Event('toggle'));
    detailsBlocks[1]!.open = true;
    detailsBlocks[1]!.dispatchEvent(new Event('toggle'));
    flushSync();
    await tick();
    expect(
      detailsBlocks[0]!.querySelector('summary svg')?.getAttribute('class'),
    ).toContain('rotate-180');
    expect(
      detailsBlocks[1]!.querySelector('summary svg')?.getAttribute('class'),
    ).toContain('rotate-180');

    // 3. Reading form use:enhance marks submit aria-disabled while busy, retains focus, and announces polite saved confirmation
    const readingForm = domEnv.container.querySelector<HTMLFormElement>(
      'form[action="?/updateArticleSettings"]',
    );
    const readingSubmit = readingForm?.querySelector<HTMLButtonElement>(
      'button[type="submit"]',
    );
    const articleEnhancer = formEnhancers.get('?/updateArticleSettings');
    expect(articleEnhancer).toBeDefined();

    readingSubmit?.focus();
    expect(domEnv.document.activeElement).toBe(readingSubmit);

    const articleCancel = vi.fn();
    const finishArticleSubmit = articleEnhancer!({
      formData: new FormData(),
      cancel: articleCancel,
    });
    expect(finishArticleSubmit).toBeTypeOf('function');
    flushSync();
    expect(readingSubmit?.disabled).toBe(false);
    expect(readingSubmit?.getAttribute('aria-disabled')).toBe('true');
    expect(readingSubmit?.getAttribute('aria-busy')).toBe('true');
    expect(readingSubmit?.textContent).toContain('Saving…');
    expect(domEnv.document.activeElement).toBe(readingSubmit);

    // Duplicate submission while busy is canceled
    const duplicateArticleSubmit = articleEnhancer!({
      formData: new FormData(),
      cancel: articleCancel,
    });
    expect(articleCancel).toHaveBeenCalledTimes(1);
    expect(duplicateArticleSubmit).toBeUndefined();

    await finishArticleSubmit!({
      result: { type: 'success' },
      update: async () => undefined,
    });
    flushSync();
    await tick();

    expect(readingSubmit?.disabled).toBe(false);
    expect(readingSubmit?.getAttribute('aria-disabled')).toBe('false');
    expect(readingSubmit?.getAttribute('aria-busy')).toBe('false');
    expect(domEnv.document.activeElement).toBe(readingSubmit);
    const readingStatus = domEnv.container.querySelector(
      '#article-settings-status',
    );
    expect(readingStatus?.getAttribute('role')).toBe('status');
    expect(readingStatus?.getAttribute('aria-live')).toBe('polite');
    expect(readingStatus?.textContent?.trim()).toBe('Reading settings saved.');

    // 4. Polling form use:enhance marks submit aria-disabled while busy, retains focus, and announces polite saved confirmation
    const pollingForm = domEnv.container.querySelector<HTMLFormElement>(
      'form[action="?/updatePolling"]',
    );
    const pollingSubmit = pollingForm?.querySelector<HTMLButtonElement>(
      'button[type="submit"]',
    );
    const pollingEnhancer = formEnhancers.get('?/updatePolling');
    expect(pollingEnhancer).toBeDefined();

    pollingSubmit?.focus();
    expect(domEnv.document.activeElement).toBe(pollingSubmit);

    const pollingCancel = vi.fn();
    const finishPollingSubmit = pollingEnhancer!({
      formData: new FormData(),
      cancel: pollingCancel,
    });
    expect(finishPollingSubmit).toBeTypeOf('function');
    flushSync();
    expect(pollingSubmit?.disabled).toBe(false);
    expect(pollingSubmit?.getAttribute('aria-disabled')).toBe('true');
    expect(pollingSubmit?.getAttribute('aria-busy')).toBe('true');
    expect(pollingSubmit?.textContent).toContain('Saving…');
    expect(domEnv.document.activeElement).toBe(pollingSubmit);

    // Duplicate submission while busy is canceled
    const duplicatePollingSubmit = pollingEnhancer!({
      formData: new FormData(),
      cancel: pollingCancel,
    });
    expect(pollingCancel).toHaveBeenCalledTimes(1);
    expect(duplicatePollingSubmit).toBeUndefined();

    await finishPollingSubmit!({
      result: { type: 'success' },
      update: async () => undefined,
    });
    flushSync();
    await tick();

    expect(pollingSubmit?.disabled).toBe(false);
    expect(pollingSubmit?.getAttribute('aria-disabled')).toBe('false');
    expect(pollingSubmit?.getAttribute('aria-busy')).toBe('false');
    expect(domEnv.document.activeElement).toBe(pollingSubmit);
    const pollingStatus = domEnv.container.querySelector(
      '#poll-interval-status',
    );
    expect(pollingStatus?.getAttribute('role')).toBe('status');
    expect(pollingStatus?.getAttribute('aria-live')).toBe('polite');
    expect(pollingStatus?.textContent?.trim()).toBe('Poll interval saved.');

    // Tabbing away while saving should not steal focus back on completion
    const pollIntervalInput =
      domEnv.container.querySelector<HTMLInputElement>('#poll-interval');
    pollingSubmit?.focus();
    const finishPollingTabAway = pollingEnhancer!({
      formData: new FormData(),
      cancel: vi.fn(),
    });
    flushSync();
    pollIntervalInput?.focus();
    expect(domEnv.document.activeElement).toBe(pollIntervalInput);
    await finishPollingTabAway!({
      result: { type: 'success' },
      update: async () => undefined,
    });
    flushSync();
    await tick();
    expect(domEnv.document.activeElement).toBe(pollIntervalInput);
  });

  it('handles error alert tokens, empty polarity filter card, disabled Reset All Training, and archive search/delete/clear on /settings/memory', async () => {
    mounted = mount(SettingsMemoryPage, {
      target: domEnv.container,
      props: {
        data: {
          hasTrainingHistory: false,
          preferences: [],
          archivedPreferences: [
            {
              id: 'arch-rust',
              polarity: 'positive',
              type: 'topic',
              label: 'topic:rust',
              displayLabel: 'Rust',
              displayType: 'Topic',
              strength: 0.82,
              evidence_count: 3,
              archive_reason: 'user_deleted',
            },
            {
              id: 'arch-ads',
              polarity: 'negative',
              type: 'signal',
              label: 'signal:sponsored',
              displayLabel: 'Sponsored',
              displayType: 'Quality Signal',
              strength: 0.65,
              evidence_count: 2,
              archive_reason: 'reset_training',
            },
          ],
        } as never,
      },
    });
    flushSync();
    await tick();

    // 1. Reset All Training is disabled when zero learned rules and zero un-reset interactions exist
    const resetTrigger = domEnv.container.querySelector<HTMLButtonElement>(
      '#reset-training-trigger',
    );
    expect(resetTrigger).not.toBeNull();
    expect(resetTrigger?.disabled).toBe(true);

    // 2. Archive remove buttons satisfy visible-label-prefix accessibility
    const removeRustBtn = domEnv.container.querySelector<HTMLButtonElement>(
      '#delete-archived-pref-arch-rust',
    );
    expect(removeRustBtn).not.toBeNull();
    expect(
      hasExactVisibleLabelPrefix(
        removeRustBtn?.getAttribute('aria-label') ?? '',
        removeRustBtn?.textContent?.trim() ?? '',
      ),
    ).toBe(true);

    // 3. Client-side archive search filters archived items and supports "Clear search"
    const searchInput = domEnv.container.querySelector<HTMLInputElement>(
      '#archived-preferences-search',
    );
    expect(searchInput).not.toBeNull();
    setInputValue(searchInput!, 'sponsored');
    flushSync();
    await tick();
    expect(
      domEnv.container.querySelector('#delete-archived-pref-arch-rust'),
    ).toBeNull();
    expect(
      domEnv.container.querySelector('#delete-archived-pref-arch-ads'),
    ).not.toBeNull();

    setInputValue(searchInput!, 'nonexistent-query');
    flushSync();
    await tick();
    expect(domEnv.container.textContent).toContain(
      'No archived preferences match',
    );
    const clearSearchBtn = Array.from(
      domEnv.container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((btn) => btn.textContent?.trim() === 'Clear search');
    expect(clearSearchBtn).toBeDefined();
    clearSearchBtn!.focus();
    expect(domEnv.document.activeElement).toBe(clearSearchBtn);
    clearSearchBtn!.click();
    flushSync();
    await tick();
    expect(
      domEnv.container.querySelector('#delete-archived-pref-arch-rust'),
    ).not.toBeNull();
    expect(domEnv.document.activeElement).toBe(searchInput);

    // 4. Failed mutation applies --color-error-500 background and border styles on the alert banner
    csrfMocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json({ error: 'Server error' }, { status: 500 }),
    );
    domEnv.container
      .querySelector<HTMLButtonElement>('#delete-archived-pref-arch-rust')!
      .click();
    await vi.waitFor(() =>
      expect(domEnv.container.querySelector('[role="alert"]')).not.toBeNull(),
    );
    flushSync();
    const errorBanner =
      domEnv.container.querySelector<HTMLElement>('[role="alert"]');
    expect(errorBanner?.textContent).toContain(
      'Could not remove archived preference.',
    );
    expect(errorBanner?.getAttribute('style')).toMatch(
      /background:\s*color-mix\(in oklch,\s*var\(--color-error-500\)\s*10%,\s*transparent\)/,
    );
    expect(errorBanner?.getAttribute('style')).toMatch(
      /border:\s*1px solid color-mix\(in oklch,\s*var\(--color-error-500\)\s*20%,\s*transparent\)/,
    );

    // 5. Permanent single-item archive deletion calls delete_archived_pref_{id}
    csrfMocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json({ success: true }, { status: 200 }),
    );
    domEnv.container
      .querySelector<HTMLButtonElement>('#delete-archived-pref-arch-rust')!
      .click();
    await vi.waitFor(() =>
      expect(csrfMocks.fetchWithCsrf).toHaveBeenCalledTimes(2),
    );
    flushSync();
    await tick();
    expect(csrfMocks.fetchWithCsrf).toHaveBeenLastCalledWith(
      '/api/settings',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          key: 'delete_archived_pref_arch-rust',
          value: 'true',
        }),
      }),
    );
    expect(
      domEnv.container.querySelector('#delete-archived-pref-arch-rust'),
    ).toBeNull();
    const statusBanner =
      domEnv.container.querySelector<HTMLElement>('[role="status"]');
    expect(statusBanner?.textContent).toContain('Archived preference removed.');
    expect(statusBanner?.getAttribute('style')).toContain(
      'var(--color-success-500)',
    );

    // 6. Confirming bulk clear supports Escape dismissal, guards Cancel via aria-disabled while pending, and calls clear_archived_training
    const clearArchivedTrigger =
      domEnv.container.querySelector<HTMLButtonElement>(
        '#clear-archived-prefs-trigger',
      );
    expect(clearArchivedTrigger).not.toBeNull();
    clearArchivedTrigger!.click();
    flushSync();
    await tick();
    let confirmClearGroup = domEnv.container.querySelector<HTMLElement>(
      '[aria-labelledby="confirm-clear-archived-heading"]',
    );
    let confirmClearBtn = domEnv.container.querySelector<HTMLButtonElement>(
      '#confirm-clear-archived-prefs',
    );
    expect(confirmClearGroup).not.toBeNull();
    expect(confirmClearBtn).not.toBeNull();
    expect(domEnv.document.activeElement).toBe(confirmClearBtn);

    // Escape dismisses confirmation and restores focus to #clear-archived-prefs-trigger
    confirmClearBtn!.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      }),
    );
    flushSync();
    await tick();
    expect(
      domEnv.container.querySelector(
        '[aria-labelledby="confirm-clear-archived-heading"]',
      ),
    ).toBeNull();
    expect(domEnv.document.activeElement).toBe(clearArchivedTrigger);

    // Reopen confirmation and verify Escape + Cancel are blocked while clear_archived_training is pending
    let resolveClearArchived!: (value: Response) => void;
    csrfMocks.fetchWithCsrf.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          resolveClearArchived = resolve;
        }),
    );
    clearArchivedTrigger!.click();
    flushSync();
    await tick();
    confirmClearGroup = domEnv.container.querySelector<HTMLElement>(
      '[aria-labelledby="confirm-clear-archived-heading"]',
    );
    confirmClearBtn = domEnv.container.querySelector<HTMLButtonElement>(
      '#confirm-clear-archived-prefs',
    );
    const cancelClearBtn = Array.from(
      confirmClearGroup?.querySelectorAll<HTMLButtonElement>('button') ?? [],
    ).find((btn) => btn.textContent?.trim() === 'Cancel');
    expect(confirmClearBtn).not.toBeNull();
    expect(cancelClearBtn).toBeDefined();

    confirmClearBtn!.click();
    flushSync();
    await tick();

    expect(cancelClearBtn!.disabled).toBe(false);
    expect(cancelClearBtn!.getAttribute('aria-disabled')).toBe('true');

    // Escape is ignored while pending
    const pendingEsc = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    });
    cancelClearBtn!.dispatchEvent(pendingEsc);
    flushSync();
    await tick();
    expect(
      domEnv.container.querySelector(
        '[aria-labelledby="confirm-clear-archived-heading"]',
      ),
    ).not.toBeNull();

    // Pointer click and Enter/Space on Cancel are blocked while pending
    const blockedCancelClick = new MouseEvent('click', {
      bubbles: true,
      cancelable: true,
    });
    cancelClearBtn!.dispatchEvent(blockedCancelClick);
    expect(blockedCancelClick.defaultPrevented).toBe(true);
    const blockedCancelEnter = new KeyboardEvent('keydown', {
      key: 'Enter',
      bubbles: true,
      cancelable: true,
    });
    cancelClearBtn!.dispatchEvent(blockedCancelEnter);
    expect(blockedCancelEnter.defaultPrevented).toBe(true);
    expect(
      domEnv.container.querySelector(
        '[aria-labelledby="confirm-clear-archived-heading"]',
      ),
    ).not.toBeNull();

    resolveClearArchived(Response.json({ success: true }, { status: 200 }));
    await vi.waitFor(() =>
      expect(csrfMocks.fetchWithCsrf).toHaveBeenCalledTimes(3),
    );
    await vi.waitFor(() =>
      expect(
        domEnv.container.querySelector(
          'section[aria-labelledby="archived-preferences-heading"]',
        ),
      ).toBeNull(),
    );
    flushSync();
    await tick();
    expect(csrfMocks.fetchWithCsrf).toHaveBeenLastCalledWith(
      '/api/settings',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          key: 'clear_archived_training',
          value: 'true',
        }),
      }),
    );

    // 7. Remount with positive-only active preferences to verify empty polarity filter card + "Show all preferences"
    await unmount(mounted);
    mounted = mount(SettingsMemoryPage, {
      target: domEnv.container,
      props: {
        data: {
          hasTrainingHistory: true,
          preferences: [
            {
              id: 'pref-pos-only',
              polarity: 'positive',
              type: 'topic',
              label: 'topic:sqlite',
              displayLabel: 'SQLite',
              displayType: 'Topic',
              strength: 0.9,
              evidence_count: 4,
            },
          ],
          archivedPreferences: [],
        } as never,
      },
    });
    flushSync();
    await tick();

    expect(
      domEnv.container.querySelector<HTMLButtonElement>(
        '#reset-training-trigger',
      )?.disabled,
    ).toBe(false);

    const avoidedFilterBtn = Array.from(
      domEnv.container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((btn) => btn.textContent?.includes('Avoided (0)'));
    expect(avoidedFilterBtn).toBeDefined();
    avoidedFilterBtn!.click();
    flushSync();
    await tick();

    expect((domEnv.container.textContent ?? '').replace(/\s+/g, ' ')).toContain(
      'No avoided preferences match this filter.',
    );
    const showAllBtn = Array.from(
      domEnv.container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((btn) => btn.textContent?.trim() === 'Show all preferences');
    expect(showAllBtn).toBeDefined();
    showAllBtn!.focus();
    expect(domEnv.document.activeElement).toBe(showAllBtn);
    showAllBtn!.click();
    flushSync();
    await tick();
    expect(domEnv.container.textContent).toContain('SQLite');
    expect(domEnv.document.activeElement).toBe(
      domEnv.container.querySelector('#polarity-filter-all'),
    );
  });

  it('keeps Import URL button focusable with aria-disabled and aria-busy on /settings', async () => {
    let finishImport!: () => void;
    feedsMocks.importOpmlUrlWithToasts.mockImplementationOnce(
      async (_url, opts) => {
        opts?.setBusy?.(true);
        await new Promise<void>((resolve) => {
          finishImport = resolve;
        });
        opts?.setBusy?.(false);
      },
    );

    mounted = mount(SettingsGeneralPage, {
      target: domEnv.container,
      props: {
        data: {
          userId: 'admin',
          pollInterval: 30,
          articleOpenMode: 'inline',
          hideOnOpen: false,
        } as never,
        form: null,
      },
    });
    flushSync();
    await tick();

    const urlInput = domEnv.container.querySelector<HTMLInputElement>(
      '#settings-remote-opml-url',
    );
    expect(urlInput).not.toBeNull();
    const importUrlBtn = Array.from(
      domEnv.container.querySelectorAll('button'),
    ).find((btn) => btn.textContent?.trim() === 'Import URL');
    expect(importUrlBtn).toBeDefined();

    // Empty URL: aria-disabled="true", no native disabled, remains focusable
    expect(importUrlBtn!.hasAttribute('disabled')).toBe(false);
    expect(importUrlBtn!.getAttribute('aria-disabled')).toBe('true');
    importUrlBtn!.focus();
    expect(document.activeElement).toBe(importUrlBtn);

    // Clicking while empty is guarded and does not submit
    importUrlBtn!.click();
    flushSync();
    await tick();
    expect(feedsMocks.importOpmlUrlWithToasts).not.toHaveBeenCalled();

    // Entering a URL clears aria-disabled
    setInputValue(urlInput!, 'https://remote.example/focus-check.opml');
    flushSync();
    await tick();
    expect(importUrlBtn!.getAttribute('aria-disabled')).toBe('false');

    // Submitting keeps focus on Import URL with aria-disabled="true" and aria-busy="true"
    importUrlBtn!.focus();
    urlInput!
      .closest('form')!
      .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    flushSync();
    await tick();

    expect(feedsMocks.importOpmlUrlWithToasts).toHaveBeenCalledTimes(1);
    expect(importUrlBtn!.hasAttribute('disabled')).toBe(false);
    expect(importUrlBtn!.getAttribute('aria-disabled')).toBe('true');
    expect(importUrlBtn!.getAttribute('aria-busy')).toBe('true');
    expect(document.activeElement).toBe(importUrlBtn);

    finishImport();
    flushSync();
    await tick();
    expect(importUrlBtn!.getAttribute('aria-disabled')).toBe('false');
    expect(importUrlBtn!.getAttribute('aria-busy')).toBe('false');
  });

  it('renders offline readiness summary, handles manual sync, offline disablement, and Escape-dismissible cache clear confirmation', async () => {
    const initialSummary = {
      articleCount: 145,
      unreadArticleCount: 142,
      savedArticleCount: 64,
      digestCount: 4,
      imageCount: 118,
      lastSnapshotAt: Date.now() - 2 * 60 * 1000,
      pendingOutboxCount: 2,
      storageEstimate: {
        usageBytes: 9.4 * 1024 * 1024,
        quotaBytes: 512 * 1024 * 1024,
      },
      limits: {
        articles: 150,
        savedArticles: 100,
        digests: 8,
        images: 150,
        articleBodyBytes: 12 * 1024 * 1024,
      },
    };
    const syncedSummary = {
      ...initialSummary,
      unreadArticleCount: 148,
      imageCount: 132,
      lastSnapshotAt: Date.now(),
    };
    const clearedSummary = {
      ...initialSummary,
      articleCount: 0,
      unreadArticleCount: 0,
      savedArticleCount: 0,
      digestCount: 0,
      imageCount: 0,
      lastSnapshotAt: null,
      pendingOutboxCount: 2,
      storageEstimate: {
        usageBytes: 512 * 1024,
        quotaBytes: 512 * 1024 * 1024,
      },
    };

    offlineMocks.getOfflineStorageSummary.mockResolvedValueOnce(initialSummary);

    let finishSync!: (ok: boolean) => void;
    offlineMocks.refreshCachedSnapshot.mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          finishSync = resolve;
        }),
    );

    mounted = mount(SettingsGeneralPage, {
      target: domEnv.container,
      props: {
        data: {
          userId: 'admin',
          pollInterval: 15,
          articleOpenMode: 'app',
          hideOnOpen: false,
        } as never,
        form: null,
      },
    });
    flushSync();
    await tick();
    await Promise.resolve();
    flushSync();
    await tick();

    const offlineSection = domEnv.container.querySelector(
      'section[aria-labelledby="offline-storage-heading"]',
    );
    expect(offlineSection).not.toBeNull();
    expect(offlineSection?.textContent).toContain('Offline storage and sync');
    expect(offlineSection?.textContent).toContain('Online');
    expect(offlineSection?.textContent).toContain('142 / 150');
    expect(offlineSection?.textContent).toContain('64 / 100');
    expect(offlineSection?.textContent).toContain('4 / 8');
    expect(offlineSection?.textContent).toContain('118 / 150');
    expect(offlineSection?.textContent).toContain('9.4 MB used');
    expect(offlineSection?.textContent).toContain('2 queued');

    // Trigger manual sync while online
    const syncBtn = domEnv.container.querySelector<HTMLButtonElement>(
      '#sync-offline-snapshot-trigger',
    );
    const statusLine = domEnv.container.querySelector<HTMLElement>(
      '#offline-storage-status',
    );
    expect(syncBtn).not.toBeNull();
    expect(statusLine?.getAttribute('aria-live')).toBe('polite');

    offlineMocks.getOfflineStorageSummary.mockResolvedValueOnce(syncedSummary);
    // A warm was scheduled but has not finished within this test.
    offlineMocks.getScheduledHeroImagePrefetchPromise.mockReturnValueOnce(
      new Promise<void>(() => {}),
    );
    syncBtn!.click();
    flushSync();
    await tick();

    expect(offlineMocks.refreshCachedSnapshot).toHaveBeenCalledWith('admin', {
      force: true,
    });
    expect(syncBtn!.getAttribute('aria-busy')).toBe('true');
    expect(syncBtn!.getAttribute('aria-disabled')).toBe('true');
    expect(statusLine?.textContent).toContain('Downloading latest articles');

    finishSync(true);
    await Promise.resolve();
    await Promise.resolve();
    flushSync();
    await tick();

    expect(syncBtn!.getAttribute('aria-busy')).toBe('false');
    expect(offlineSection?.textContent).toContain('148 / 150');
    expect(offlineSection?.textContent).toContain('132 / 150');
    expect(statusLine?.textContent).toContain('Snapshot up to date');
    expect(statusLine?.textContent).toContain('warming in the background');

    // Clear offline cache inline confirmation + Escape dismissal
    const clearBtn = domEnv.container.querySelector<HTMLButtonElement>(
      '#clear-offline-cache-trigger',
    );
    expect(clearBtn).not.toBeNull();
    clearBtn!.click();
    flushSync();
    await tick();

    const confirmGroup = domEnv.container.querySelector<HTMLElement>(
      'div[aria-label="Confirm clearing offline cache"]',
    );
    expect(confirmGroup).not.toBeNull();
    expect(confirmGroup?.textContent).toContain(
      '2 pending offline changes will stay queued',
    );

    // Pressing Escape dismisses confirmation without clearing
    confirmGroup!.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
    );
    flushSync();
    await tick();
    expect(
      domEnv.container.querySelector(
        'div[aria-label="Confirm clearing offline cache"]',
      ),
    ).toBeNull();
    expect(offlineMocks.clearOfflineCache).not.toHaveBeenCalled();

    // Open again and confirm clear
    offlineMocks.getOfflineStorageSummary.mockResolvedValueOnce(clearedSummary);
    clearBtn!.click();
    flushSync();
    await tick();
    const confirmClearBtn = domEnv.container.querySelector<HTMLButtonElement>(
      '#confirm-clear-offline-cache',
    );
    expect(confirmClearBtn).not.toBeNull();
    confirmClearBtn!.click();
    await Promise.resolve();
    await Promise.resolve();
    flushSync();
    await tick();

    expect(offlineMocks.clearOfflineCache).toHaveBeenCalledWith('admin');
    expect(offlineSection?.textContent).toContain('0 / 150');
    expect(offlineSection?.textContent).toContain('0 / 100');
    expect(offlineSection?.textContent).toContain('2 queued');
    expect(statusLine?.textContent).toContain('Offline cache cleared');

    // Going offline disables manual sync and explains requirement
    window.dispatchEvent(new Event('offline'));
    flushSync();
    await tick();
    expect(syncBtn!.getAttribute('aria-disabled')).toBe('true');
    syncBtn!.click();
    flushSync();
    expect(offlineMocks.refreshCachedSnapshot).toHaveBeenCalledTimes(1);

    // Auto-refreshes when offline events fire
    offlineMocks.getOfflineStorageSummary.mockResolvedValueOnce(initialSummary);
    window.dispatchEvent(
      new CustomEvent('feed-me-maybe:offline-articles-changed'),
    );
    await Promise.resolve();
    flushSync();
    await tick();
    expect(offlineMocks.getOfflineStorageSummary).toHaveBeenCalledTimes(4);
  });

  it('gracefully omits hero image and storage estimate rows when unsupported', async () => {
    offlineMocks.getOfflineStorageSummary.mockResolvedValueOnce({
      articleCount: 10,
      unreadArticleCount: 8,
      savedArticleCount: 2,
      digestCount: 1,
      imageCount: null,
      lastSnapshotAt: null,
      pendingOutboxCount: 0,
      storageEstimate: null,
      limits: {
        articles: 150,
        savedArticles: 100,
        digests: 8,
        images: 150,
        articleBodyBytes: 12 * 1024 * 1024,
      },
    });

    mounted = mount(SettingsGeneralPage, {
      target: domEnv.container,
      props: {
        data: {
          userId: 'admin',
          pollInterval: 15,
          articleOpenMode: 'app',
          hideOnOpen: false,
        } as never,
        form: null,
      },
    });
    flushSync();
    await tick();
    await Promise.resolve();
    flushSync();
    await tick();

    const offlineSection = domEnv.container.querySelector(
      'section[aria-labelledby="offline-storage-heading"]',
    );
    expect(offlineSection?.textContent).toContain('8 / 150');
    expect(offlineSection?.textContent).not.toContain('Hero images cached');
    expect(offlineSection?.textContent).not.toContain('Estimated storage');
  });

  const settingsProps = {
    data: {
      userId: 'admin',
      pollInterval: 15,
      articleOpenMode: 'app',
      hideOnOpen: false,
    } as never,
    form: null,
  };

  function offlineSummaryWith(imageCount: number) {
    return {
      articleCount: 120,
      unreadArticleCount: 100,
      savedArticleCount: 20,
      digestCount: 4,
      imageCount,
      lastSnapshotAt: Date.now(),
      pendingOutboxCount: 0,
      storageEstimate: null,
      limits: {
        articles: 150,
        savedArticles: 100,
        digests: 8,
        images: 150,
        articleBodyBytes: 12 * 1024 * 1024,
      },
    };
  }

  it('re-runs the offline summary when the scheduled hero image warm finishes after Sync now', async () => {
    offlineMocks.getOfflineStorageSummary.mockResolvedValueOnce(
      offlineSummaryWith(10),
    );
    let finishWarm!: () => void;
    const warmPromise = new Promise<void>((resolve) => {
      finishWarm = resolve;
    });
    offlineMocks.getScheduledHeroImagePrefetchPromise.mockReturnValueOnce(
      warmPromise,
    );

    mounted = mount(SettingsGeneralPage, {
      target: domEnv.container,
      props: settingsProps,
    });
    flushSync();
    await tick();
    await Promise.resolve();
    flushSync();
    await tick();

    const offlineSection = domEnv.container.querySelector(
      'section[aria-labelledby="offline-storage-heading"]',
    );
    const statusLine = domEnv.container.querySelector<HTMLElement>(
      '#offline-storage-status',
    );
    expect(offlineSection?.textContent).toContain('10 / 150');

    // Post-sync summary is still pre-warm; the warm has not finished yet.
    offlineMocks.getOfflineStorageSummary.mockResolvedValueOnce(
      offlineSummaryWith(10),
    );
    domEnv.container
      .querySelector<HTMLButtonElement>('#sync-offline-snapshot-trigger')!
      .click();
    await vi.waitFor(() => {
      expect(statusLine?.textContent).toContain('warming in the background');
    });
    expect(offlineMocks.getOfflineStorageSummary).toHaveBeenCalledTimes(2);

    // When the warm finishes, the summary re-runs and picks up new heroes.
    offlineMocks.getOfflineStorageSummary.mockResolvedValueOnce(
      offlineSummaryWith(42),
    );
    finishWarm();
    await vi.waitFor(() => {
      expect(offlineSection?.textContent).toContain('42 / 150');
      expect(statusLine?.textContent).toContain(
        'Article text is ready offline.',
      );
    });
    expect(offlineMocks.getOfflineStorageSummary).toHaveBeenCalledTimes(3);
    expect(statusLine?.textContent).not.toContain('warming in the background');
  });

  it('does not claim hero images are warming when Sync now scheduled no warm', async () => {
    offlineMocks.getOfflineStorageSummary.mockResolvedValueOnce(
      offlineSummaryWith(10),
    );
    offlineMocks.getScheduledHeroImagePrefetchPromise.mockReturnValueOnce(null);

    mounted = mount(SettingsGeneralPage, {
      target: domEnv.container,
      props: settingsProps,
    });
    flushSync();
    await tick();
    await Promise.resolve();
    flushSync();
    await tick();

    const statusLine = domEnv.container.querySelector<HTMLElement>(
      '#offline-storage-status',
    );

    offlineMocks.getOfflineStorageSummary.mockResolvedValueOnce(
      offlineSummaryWith(10),
    );
    domEnv.container
      .querySelector<HTMLButtonElement>('#sync-offline-snapshot-trigger')!
      .click();
    await vi.waitFor(() => {
      expect(statusLine?.textContent).toContain(
        'Article text is ready offline.',
      );
      expect(offlineMocks.getOfflineStorageSummary).toHaveBeenCalledTimes(2);
    });
    flushSync();
    await tick();

    expect(statusLine?.textContent).toContain('Article text is ready offline.');
    expect(statusLine?.textContent).not.toContain('warming in the background');
    // Only the mount and post-sync summary reads ran; no completion re-run.
    expect(offlineMocks.getOfflineStorageSummary).toHaveBeenCalledTimes(2);
  });

  it('renders markReadOnScroll checkbox in Reading settings and dispatches markReadOnScroll on save', async () => {
    mounted = mount(SettingsGeneralPage, {
      target: domEnv.container,
      props: {
        data: {
          userId: 'admin',
          pollInterval: 15,
          articleOpenMode: 'app',
          hideOnOpen: false,
          markReadOnScroll: false,
          defaultArticleSort: 'ranked',
          defaultFeedFilter: 'all',
        } as never,
        form: null,
      },
    });
    flushSync();
    await tick();

    const checkbox =
      domEnv.container.querySelector<HTMLInputElement>('#markReadOnScroll');
    expect(checkbox).not.toBeNull();
    expect(checkbox?.checked).toBe(false);

    const savedEvents: Array<Record<string, unknown>> = [];
    const listener = (event: Event) => {
      savedEvents.push(
        (event as CustomEvent<Record<string, unknown>>).detail ?? {},
      );
    };
    domEnv.window.addEventListener(
      'feed-me-maybe:stream-defaults-saved',
      listener,
    );

    const enhanceFn = formEnhancers.get('?/updateArticleSettings');
    expect(enhanceFn).toBeDefined();
    const formData = new FormData();
    formData.set('openMode', 'app');
    formData.set('defaultArticleSort', 'ranked');
    formData.set('defaultFeedFilter', 'all');
    formData.set('markReadOnScroll', 'on');

    const callback = enhanceFn?.({ formData, cancel: vi.fn() });
    await callback?.({
      result: { type: 'success' },
      update: async () => undefined,
    });

    domEnv.window.removeEventListener(
      'feed-me-maybe:stream-defaults-saved',
      listener,
    );
    expect(savedEvents).toEqual([
      { sort: 'ranked', feedFilter: 'all', markReadOnScroll: true },
    ]);
  });

  it('displays saved global filter rules, saves normalized edits via CSRF fetch, and renders inline error feedback', async () => {
    const setTextareaValue = (el: HTMLTextAreaElement, value: string) => {
      el.value = value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
    };

    mounted = mount(SettingsGeneralPage, {
      target: domEnv.container,
      props: {
        data: {
          userId: 'admin',
          pollInterval: 15,
          articleOpenMode: 'app',
          hideOnOpen: false,
          globalBlockRules: 'Sponsored',
          globalKeepRules: 'SQLite',
          globalMarkReadRules: 'title:patch notes',
          globalAutoSaveRules: 'tag:security',
        } as never,
        form: null,
      },
    });
    flushSync();
    await tick();

    const blockTextarea = domEnv.container.querySelector<HTMLTextAreaElement>(
      '#global-block-rules',
    )!;
    const keepTextarea =
      domEnv.container.querySelector<HTMLTextAreaElement>(
        '#global-keep-rules',
      )!;
    const markReadTextarea =
      domEnv.container.querySelector<HTMLTextAreaElement>(
        '#global-mark-read-rules',
      )!;
    const autoSaveTextarea =
      domEnv.container.querySelector<HTMLTextAreaElement>(
        '#global-auto-save-rules',
      )!;
    const saveButton = domEnv.container.querySelector<HTMLButtonElement>(
      '#save-global-filter-rules-trigger',
    )!;

    expect(blockTextarea.value).toBe('Sponsored');
    expect(keepTextarea.value).toBe('SQLite');
    expect(markReadTextarea.value).toBe('title:patch notes');
    expect(autoSaveTextarea.value).toBe('tag:security');
    expect(saveButton.getAttribute('aria-disabled')).toBe('true');

    // Edit and save successfully
    setTextareaValue(blockTextarea, '  Sponsored  \n\n  title:Podcast  ');
    setTextareaValue(markReadTextarea, 'title:patch notes\ntag:changelog');
    setTextareaValue(autoSaveTextarea, 'tag:security\nauthor:Alice');
    flushSync();
    await tick();
    expect(saveButton.getAttribute('aria-disabled')).toBe('false');

    csrfMocks.fetchWithCsrf.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          success: true,
          globalBlockRules: 'Sponsored\ntitle:Podcast',
          globalKeepRules: 'SQLite',
          globalMarkReadRules: 'title:patch notes\ntag:changelog',
          globalAutoSaveRules: 'tag:security\nauthor:Alice',
          message: 'Global filter rules saved.',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    saveButton.click();
    await vi.waitFor(() => {
      const status = domEnv.container.querySelector<HTMLElement>(
        '#global-filter-rules-status',
      );
      expect(status?.textContent).toContain('Global filter rules saved.');
    });

    expect(blockTextarea.value).toBe('Sponsored\ntitle:Podcast');
    expect(markReadTextarea.value).toBe('title:patch notes\ntag:changelog');
    expect(autoSaveTextarea.value).toBe('tag:security\nauthor:Alice');
    expect(saveButton.getAttribute('aria-disabled')).toBe('true');
    expect(csrfMocks.fetchWithCsrf).toHaveBeenCalledWith(
      '/api/settings',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          key: 'global_filter_rules',
          value: JSON.stringify({
            global_block_rules: '  Sponsored  \n\n  title:Podcast  ',
            global_keep_rules: 'SQLite',
            global_mark_read_rules: 'title:patch notes\ntag:changelog',
            global_auto_save_rules: 'tag:security\nauthor:Alice',
            global_auto_tag_rules: '',
          }),
        }),
      }),
    );

    // Inline error feedback on 400 validation error
    setTextareaValue(autoSaveTextarea, 'x'.repeat(50));
    flushSync();
    await tick();

    csrfMocks.fetchWithCsrf.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          success: false,
          field: 'global_auto_save_rules',
          message: 'Combined filter rules must be 4000 characters or fewer.',
        }),
        { status: 400, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    saveButton.click();
    await vi.waitFor(() => {
      const errorEl = domEnv.container.querySelector<HTMLElement>(
        '#global-filter-rules-error',
      );
      expect(errorEl?.textContent).toContain('4000 characters or fewer');
    });
    expect(autoSaveTextarea.getAttribute('aria-invalid')).toBe('true');
  });

  it('previews draft global filter rules, marks preview stale on edit, and surfaces field validation errors', async () => {
    const SettingsPage = (await import('./+page.svelte')).default;
    mounted = mount(SettingsPage, {
      target: domEnv.container,
      props: {
        data: {
          pollInterval: 15,
          articleOpenMode: 'app',
          hideOnOpen: false,
          globalBlockRules: '',
          globalKeepRules: '',
          globalMarkReadRules: '',
          globalAutoSaveRules: '',
        } as never,
        form: null,
      },
    });
    flushSync();
    await tick();

    const blockTextarea = domEnv.container.querySelector<HTMLTextAreaElement>(
      '#global-block-rules',
    )!;
    const testButton = domEnv.container.querySelector<HTMLButtonElement>(
      '#test-global-filter-rules-trigger',
    )!;
    expect(testButton).not.toBeNull();
    expect(testButton.getAttribute('aria-expanded')).toBe('false');

    blockTextarea.value = 'title:Sponsored';
    blockTextarea.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    await tick();

    csrfMocks.fetchWithCsrf.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          evaluatedCount: 12,
          articleLimit: 200,
          sampleLimit: 20,
          totalMatched: 2,
          counts: {
            hiddenByBlock: 1,
            hiddenByKeep: 0,
            autoSaved: 1,
            markedRead: 0,
            unchanged: 10,
          },
          samples: [
            {
              articleId: 'art-1',
              title: 'Sponsored gadget roundup',
              feedId: 'feed-1',
              feedTitle: 'Tech Daily',
              outcome: 'hidden_by_block',
              ruleScope: 'global',
              matchedRule: 'title:Sponsored',
            },
            {
              articleId: 'art-2',
              title: 'Security bulletin',
              feedId: 'feed-2',
              feedTitle: 'Sec News',
              outcome: 'auto_saved',
              ruleScope: 'feed',
              matchedRule: 'tag:security',
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    testButton.click();
    await vi.waitFor(() => {
      const panel = domEnv.container.querySelector<HTMLElement>(
        '#global-filter-rules-preview-panel',
      );
      expect(panel?.textContent).toContain('Sponsored gadget roundup');
    });

    const panel = domEnv.container.querySelector<HTMLElement>(
      '#global-filter-rules-preview-panel',
    )!;
    expect(testButton.getAttribute('aria-expanded')).toBe('true');
    expect(panel.textContent).toContain('Tech Daily');
    expect(panel.textContent).toContain('Global rule');
    expect(panel.textContent).toContain('Feed rule');
    expect(panel.textContent).toContain('title:Sponsored');
    expect(panel.textContent).not.toContain('Preview is outdated');
    expect(csrfMocks.fetchWithCsrf).toHaveBeenCalledWith(
      '/api/settings/preview-rules',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          global_block_rules: 'title:Sponsored',
          global_keep_rules: '',
          global_mark_read_rules: '',
          global_auto_save_rules: '',
          global_auto_tag_rules: '',
        }),
      }),
    );

    // Editing a rule marks preview as stale
    blockTextarea.value = 'title:Sponsored\ntitle:Promo';
    blockTextarea.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    await tick();
    expect(panel.textContent).toContain('Preview is outdated');

    // Validation 400 surfaces field-level aria-invalid
    csrfMocks.fetchWithCsrf.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          error: 'Combined filter rules must be 4000 characters or fewer.',
          field: 'global_block_rules',
        }),
        { status: 400, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    testButton.click();
    await vi.waitFor(() => {
      expect(blockTextarea.getAttribute('aria-invalid')).toBe('true');
      expect(panel.textContent).toContain('4000 characters or fewer');
    });
  });

  it('edits, previews Auto-tagged badges, and saves global_auto_tag_rules in DOM', async () => {
    const SettingsPage = (await import('./+page.svelte')).default;
    mounted = mount(SettingsPage, {
      target: domEnv.container,
      props: {
        data: {
          pollInterval: 15,
          articleOpenMode: 'app',
          hideOnOpen: false,
          globalBlockRules: '',
          globalKeepRules: '',
          globalMarkReadRules: '',
          globalAutoSaveRules: '',
          globalAutoTagRules: '',
        } as never,
        form: null,
      },
    });
    flushSync();
    await tick();

    const autoTagTextarea = domEnv.container.querySelector<HTMLTextAreaElement>(
      '#global-auto-tag-rules',
    )!;
    const testButton = domEnv.container.querySelector<HTMLButtonElement>(
      '#test-global-filter-rules-trigger',
    )!;
    const saveButton = domEnv.container.querySelector<HTMLButtonElement>(
      '#save-global-filter-rules-trigger',
    )!;

    autoTagTextarea.value = 'must-read <= author:Jane Doe';
    autoTagTextarea.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    await tick();

    csrfMocks.fetchWithCsrf.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          evaluatedCount: 3,
          articleLimit: 200,
          sampleLimit: 20,
          totalMatched: 1,
          counts: {
            hiddenByBlock: 0,
            hiddenByKeep: 0,
            autoSaved: 0,
            markedRead: 0,
            autoTagged: 1,
            unchanged: 2,
          },
          samples: [
            {
              articleId: 'g-1',
              title: 'Deep dive by Jane Doe',
              feedId: 'feed-1',
              feedTitle: 'Tech Daily',
              outcome: 'auto_tagged',
              ruleScope: 'global',
              matchedRule: 'must-read <= author:Jane Doe',
              matchedTags: ['must-read'],
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    testButton.click();
    await vi.waitFor(() => {
      const panel = domEnv.container.querySelector<HTMLElement>(
        '#global-filter-rules-preview-panel',
      );
      expect(panel?.textContent).toContain('Deep dive by Jane Doe');
      expect(panel?.textContent).toContain('#must-read');
    });

    csrfMocks.fetchWithCsrf.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          success: true,
          globalBlockRules: '',
          globalKeepRules: '',
          globalMarkReadRules: '',
          globalAutoSaveRules: '',
          globalAutoTagRules: 'must-read <= author:Jane Doe',
          message: 'Global filter rules saved.',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    saveButton.click();
    await vi.waitFor(() => {
      expect(saveButton.getAttribute('aria-disabled')).toBe('true');
    });
  });

  it('marks session expired with actionable messages on HTTP 401 and safely handles non-JSON errors in global filter rules', async () => {
    clearSessionExpired();
    mounted = mount(SettingsGeneralPage, {
      target: domEnv.container,
      props: {
        data: {
          userId: 'admin',
          pollInterval: 15,
          articleOpenMode: 'app',
          hideOnOpen: false,
          globalBlockRules: '',
          globalKeepRules: '',
          globalMarkReadRules: '',
          globalAutoSaveRules: '',
          globalAutoTagRules: '',
        } as never,
        form: null,
      },
    });
    flushSync();
    await tick();

    // 1. runGlobalFilterRulesPreview 401
    const autoTagTextarea = domEnv.container.querySelector<HTMLTextAreaElement>(
      '#global-auto-tag-rules',
    )!;
    autoTagTextarea.value = 'must-read <= author:Jane Doe';
    autoTagTextarea.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();

    const previewBtn = domEnv.container.querySelector<HTMLButtonElement>(
      '#test-global-filter-rules-trigger',
    )!;
    const saveRulesBtn = domEnv.container.querySelector<HTMLButtonElement>(
      '#save-global-filter-rules-trigger',
    )!;

    csrfMocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json({ error: 'Unauthorized' }, { status: 401 }),
    );
    previewBtn.click();
    await vi.waitFor(() => {
      flushSync();
      expect(isSessionExpired()).toBe(true);
    });
    expect(domEnv.container.textContent).toContain(
      'Session expired — sign in to preview global filter rules.',
    );

    // 2. saveGlobalFilterRules 401
    clearSessionExpired();
    csrfMocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json({ error: 'Unauthorized' }, { status: 401 }),
    );
    saveRulesBtn.click();
    await vi.waitFor(() => {
      flushSync();
      expect(isSessionExpired()).toBe(true);
    });
    expect(domEnv.container.textContent).toContain(
      'Session expired — sign in to save global filter rules.',
    );

    // 3. saveGlobalFilterRules non-JSON 502 error handled cleanly
    clearSessionExpired();
    csrfMocks.fetchWithCsrf.mockResolvedValueOnce(
      new Response('<html>Bad Gateway</html>', {
        status: 502,
        headers: { 'Content-Type': 'text/html' },
      }),
    );
    saveRulesBtn.click();
    await vi.waitFor(() => {
      flushSync();
      expect(domEnv.container.textContent).toContain(
        'Could not save global filter rules.',
      );
    });

    clearSessionExpired();
  });

  it('displays 30-day global rule hit counts, enforces save-before-apply guard, confirms retroactive apply, and supports inline Undo', async () => {
    const lastMatchedTs = Date.UTC(2026, 11, 20, 12, 0, 0);
    const SettingsPage = (await import('./+page.svelte')).default;
    mounted = mount(SettingsPage, {
      target: domEnv.container,
      props: {
        data: {
          pollInterval: 15,
          articleOpenMode: 'app',
          hideOnOpen: false,
          globalBlockRules: 'title:Sponsored',
          globalKeepRules: '',
          globalMarkReadRules: '',
          globalAutoSaveRules: '',
          globalAutoTagRules: 'security <= tag:cve',
          globalFilterRuleStats: {
            windowDays: 30,
            block: [
              {
                rule: 'title:Sponsored',
                hits: 4,
                lastMatchedAt: lastMatchedTs,
              },
            ],
            keep: [],
            markRead: [],
            autoSave: [],
            autoTag: [
              {
                rule: 'security <= tag:cve',
                hits: 0,
                lastMatchedAt: null,
              },
            ],
          },
        } as never,
        form: null,
      },
    });
    flushSync();
    await tick();

    // 1. Inline 30-day hit counts and last-matched text render for saved rules
    const blockStat = domEnv.container.querySelector(
      '[data-rule-stat-item="title:Sponsored"]',
    );
    expect(blockStat?.textContent).toContain('4 hits');
    expect(blockStat?.textContent).toContain('Last matched');
    const autoTagStat = domEnv.container.querySelector(
      '[data-rule-stat-item="security <= tag:cve"]',
    );
    expect(autoTagStat?.textContent).toContain('0 hits');
    expect(autoTagStat?.textContent).toContain('No matches in 30d');

    // 2. Run preview with unreadPreview counts
    const testButton = domEnv.container.querySelector<HTMLButtonElement>(
      '#test-global-filter-rules-trigger',
    )!;
    csrfMocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json({
        evaluatedCount: 10,
        articleLimit: 200,
        sampleLimit: 20,
        totalMatched: 2,
        counts: {
          hiddenByBlock: 1,
          hiddenByKeep: 0,
          autoSaved: 0,
          markedRead: 0,
          autoTagged: 1,
          unchanged: 8,
        },
        samples: [],
        unreadPreview: {
          evaluatedCount: 8,
          articleLimit: 1000,
          matchedCount: 2,
          counts: {
            hiddenByBlock: 1,
            hiddenByKeep: 0,
            autoSaved: 0,
            markedRead: 0,
            autoTagged: 1,
            unchanged: 6,
          },
        },
      }),
    );

    testButton.click();
    await vi.waitFor(() => {
      flushSync();
      expect(
        domEnv.container.querySelector('[data-apply-filter-rules-trigger]'),
      ).not.toBeNull();
    });

    const applyBtn = domEnv.container.querySelector<HTMLButtonElement>(
      '[data-apply-filter-rules-trigger]',
    )!;
    expect(applyBtn.disabled).toBe(false);

    // 3. Editing a rule makes it unsaved/dirty -> Apply button is disabled
    const blockTextarea = domEnv.container.querySelector<HTMLTextAreaElement>(
      '#global-block-rules',
    )!;
    blockTextarea.value = 'title:Sponsored\ntitle:Ad';
    blockTextarea.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    await tick();
    expect(applyBtn.disabled).toBe(true);
    expect(domEnv.container.textContent).toContain(
      'Save your rule changes first',
    );

    // Restore original text so rules match saved state and preview snapshot
    blockTextarea.value = 'title:Sponsored';
    blockTextarea.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    await tick();
    expect(applyBtn.disabled).toBe(false);

    // 4. Clicking Apply opens explicit confirmation showing scope and capped unread count, and moves focus
    applyBtn.focus();
    applyBtn.click();
    flushSync();
    await tick();
    const confirmBox = domEnv.container.querySelector(
      '[data-apply-confirm-box]',
    );
    expect(confirmBox?.textContent).toContain('2');
    expect(confirmBox?.textContent).toContain('all active feeds (global)');
    expect(confirmBox?.textContent).toContain('1,000');
    expect(csrfMocks.fetchWithCsrf).toHaveBeenCalledTimes(1); // Only preview called so far
    expect(document.activeElement).toBe(
      domEnv.container.querySelector('[data-confirm-apply-filter-rules]'),
    );

    // 4b. Clicking Cancel closes confirmation and restores focus to Apply trigger
    domEnv.container
      .querySelector<HTMLButtonElement>('[data-cancel-apply-filter-rules]')!
      .click();
    flushSync();
    await tick();
    expect(
      domEnv.container.querySelector('[data-apply-confirm-box]'),
    ).toBeNull();
    expect(document.activeElement).toBe(
      domEnv.container.querySelector('[data-apply-filter-rules-trigger]'),
    );

    // Re-open confirmation before confirming
    domEnv.container
      .querySelector<HTMLButtonElement>('[data-apply-filter-rules-trigger]')!
      .click();
    flushSync();
    await tick();
    expect(document.activeElement).toBe(
      domEnv.container.querySelector('[data-confirm-apply-filter-rules]'),
    );

    // 5. Confirming executes POST /api/settings/apply-rules, clears session expired, syncs offline cache, and focuses Undo
    markSessionExpired();
    expect(isSessionExpired()).toBe(true);
    csrfMocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json({
        runId: 'run-global-1',
        scope: 'global',
        evaluatedCount: 8,
        articleLimit: 1000,
        affectedCount: 2,
        counts: {
          hiddenByBlock: 1,
          hiddenByKeep: 0,
          autoSaved: 0,
          markedRead: 0,
          autoTagged: 1,
          unchanged: 6,
        },
        affectedArticleIds: ['a1', 'a2'],
        stats: {
          windowDays: 30,
          block: [
            {
              rule: 'title:Sponsored',
              hits: 5,
              lastMatchedAt: lastMatchedTs + 5000,
            },
          ],
          keep: [],
          markRead: [],
          autoSave: [],
          autoTag: [
            {
              rule: 'security <= tag:cve',
              hits: 1,
              lastMatchedAt: lastMatchedTs + 5000,
            },
          ],
        },
      }),
    );

    const confirmBtn = domEnv.container.querySelector<HTMLButtonElement>(
      '[data-confirm-apply-filter-rules]',
    )!;
    confirmBtn.click();
    await vi.waitFor(() => {
      flushSync();
      expect(
        domEnv.container.querySelector('[data-apply-result-banner]'),
      ).not.toBeNull();
      expect(offlineMocks.refreshCachedSnapshot).toHaveBeenCalledTimes(1);
    });
    flushSync();
    await tick();

    expect(csrfMocks.fetchWithCsrf).toHaveBeenCalledWith(
      '/api/settings/apply-rules',
      expect.objectContaining({ method: 'POST' }),
    );
    expect(isSessionExpired()).toBe(false);
    expect(offlineMocks.refreshCachedSnapshot).toHaveBeenCalledWith('admin', {
      force: true,
    });
    expect(document.activeElement).toBe(
      domEnv.container.querySelector('[data-undo-apply-filter-rules]'),
    );
    expect(
      domEnv.container.querySelector('[data-rule-stat-item="title:Sponsored"]')
        ?.textContent,
    ).toContain('5 hits');
    expect(
      domEnv.container.querySelector(
        '[data-rule-stat-item="security <= tag:cve"]',
      )?.textContent,
    ).toContain('1 hit');

    // 6. Clicking Undo executes DELETE /api/settings/apply-rules, clears session expired, syncs offline cache, and focuses undo banner
    markSessionExpired();
    expect(isSessionExpired()).toBe(true);
    csrfMocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json({
        runId: 'run-global-1',
        revertedCount: 2,
        skippedCount: 0,
        reverted: { unhidden: 1, unsaved: 0, unread: 0, untagged: 1 },
        stats: {
          windowDays: 30,
          block: [
            {
              rule: 'title:Sponsored',
              hits: 4,
              lastMatchedAt: lastMatchedTs,
            },
          ],
          keep: [],
          markRead: [],
          autoSave: [],
          autoTag: [
            {
              rule: 'security <= tag:cve',
              hits: 0,
              lastMatchedAt: null,
            },
          ],
        },
      }),
    );

    const undoBtn = domEnv.container.querySelector<HTMLButtonElement>(
      '[data-undo-apply-filter-rules]',
    )!;
    undoBtn.click();
    await vi.waitFor(() => {
      flushSync();
      expect(
        domEnv.container.querySelector('[data-undo-result-banner]'),
      ).not.toBeNull();
      expect(offlineMocks.refreshCachedSnapshot).toHaveBeenCalledTimes(2);
    });
    flushSync();
    await tick();

    expect(csrfMocks.fetchWithCsrf).toHaveBeenCalledWith(
      '/api/settings/apply-rules',
      expect.objectContaining({
        method: 'DELETE',
        body: JSON.stringify({ runId: 'run-global-1' }),
      }),
    );
    expect(isSessionExpired()).toBe(false);
    expect(offlineMocks.refreshCachedSnapshot).toHaveBeenLastCalledWith(
      'admin',
      { force: true },
    );
    expect(document.activeElement).toBe(
      domEnv.container.querySelector('[data-undo-result-banner]'),
    );
    expect(
      domEnv.container.querySelector('[data-rule-stat-item="title:Sponsored"]')
        ?.textContent,
    ).toContain('4 hits');
    expect(
      domEnv.container.querySelector(
        '[data-rule-stat-item="security <= tag:cve"]',
      )?.textContent,
    ).toContain('0 hits');
  });

  it('skips offline refresh when zero global articles are affected, focuses result banner fallback, and isolates offline refresh failures', async () => {
    const SettingsPage = (await import('./+page.svelte')).default;
    mounted = mount(SettingsPage, {
      target: domEnv.container,
      props: {
        data: {
          userId: 'user-42',
          pollInterval: 15,
          articleOpenMode: 'app',
          hideOnOpen: false,
          globalBlockRules: 'title:Sponsored',
          globalKeepRules: '',
          globalMarkReadRules: '',
          globalAutoSaveRules: '',
          globalAutoTagRules: '',
        } as never,
        form: null,
      },
    });
    flushSync();
    await tick();

    csrfMocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json({
        evaluatedCount: 5,
        articleLimit: 200,
        sampleLimit: 20,
        totalMatched: 1,
        counts: {
          hiddenByBlock: 1,
          hiddenByKeep: 0,
          autoSaved: 0,
          markedRead: 0,
          autoTagged: 0,
          unchanged: 4,
        },
        samples: [],
        unreadPreview: {
          evaluatedCount: 5,
          articleLimit: 1000,
          matchedCount: 1,
          counts: {
            hiddenByBlock: 1,
            hiddenByKeep: 0,
            autoSaved: 0,
            markedRead: 0,
            autoTagged: 0,
            unchanged: 4,
          },
        },
      }),
    );

    domEnv.container
      .querySelector<HTMLButtonElement>('#test-global-filter-rules-trigger')!
      .click();
    await vi.waitFor(() => {
      flushSync();
      expect(
        domEnv.container.querySelector('[data-apply-filter-rules-trigger]'),
      ).not.toBeNull();
    });

    // 1. affectedCount === 0: clears session expired, skips offline refresh, focuses apply result banner
    markSessionExpired();
    domEnv.container
      .querySelector<HTMLButtonElement>('[data-apply-filter-rules-trigger]')!
      .click();
    flushSync();
    await tick();

    csrfMocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json({
        runId: 'run-global-zero',
        scope: 'global',
        evaluatedCount: 5,
        articleLimit: 1000,
        affectedCount: 0,
        counts: {
          hiddenByBlock: 0,
          hiddenByKeep: 0,
          autoSaved: 0,
          markedRead: 0,
          autoTagged: 0,
          unchanged: 5,
        },
        affectedArticleIds: [],
      }),
    );

    domEnv.container
      .querySelector<HTMLButtonElement>('[data-confirm-apply-filter-rules]')!
      .click();
    await vi.waitFor(() => {
      flushSync();
      expect(
        domEnv.container.querySelector('[data-apply-result-banner]'),
      ).not.toBeNull();
    });
    flushSync();
    await tick();

    expect(isSessionExpired()).toBe(false);
    expect(offlineMocks.refreshCachedSnapshot).not.toHaveBeenCalled();
    expect(
      domEnv.container.querySelector('[data-undo-apply-filter-rules]'),
    ).toBeNull();
    const zeroBanner = domEnv.container.querySelector(
      '[data-apply-result-banner]',
    );
    expect(zeroBanner?.getAttribute('tabindex')).toBe('-1');
    expect(document.activeElement).toBe(zeroBanner);

    // 2. Offline refresh rejection is isolated on both apply and undo
    offlineMocks.refreshCachedSnapshot.mockRejectedValue(
      new Error('indexeddb unavailable'),
    );

    domEnv.container
      .querySelector<HTMLButtonElement>('[data-apply-filter-rules-trigger]')!
      .click();
    flushSync();
    await tick();

    csrfMocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json({
        runId: 'run-global-fail-offline',
        scope: 'global',
        evaluatedCount: 5,
        articleLimit: 1000,
        affectedCount: 1,
        counts: {
          hiddenByBlock: 1,
          hiddenByKeep: 0,
          autoSaved: 0,
          markedRead: 0,
          autoTagged: 0,
          unchanged: 4,
        },
        affectedArticleIds: ['a1'],
      }),
    );

    domEnv.container
      .querySelector<HTMLButtonElement>('[data-confirm-apply-filter-rules]')!
      .click();
    await vi.waitFor(() => {
      flushSync();
      expect(offlineMocks.refreshCachedSnapshot).toHaveBeenCalledTimes(1);
    });
    flushSync();
    await tick();

    expect(offlineMocks.refreshCachedSnapshot).toHaveBeenCalledWith('user-42', {
      force: true,
    });
    expect(
      domEnv.container.querySelector('[data-apply-result-banner]'),
    ).not.toBeNull();
    expect(
      domEnv.container.querySelector(
        '#global-filter-rules-preview-panel [role="alert"]',
      ),
    ).toBeNull();
    expect(document.activeElement).toBe(
      domEnv.container.querySelector('[data-undo-apply-filter-rules]'),
    );

    csrfMocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json({
        runId: 'run-global-fail-offline',
        revertedCount: 1,
        skippedCount: 0,
        reverted: { unhidden: 1, unsaved: 0, unread: 0, untagged: 0 },
      }),
    );

    domEnv.container
      .querySelector<HTMLButtonElement>('[data-undo-apply-filter-rules]')!
      .click();
    await vi.waitFor(() => {
      flushSync();
      expect(offlineMocks.refreshCachedSnapshot).toHaveBeenCalledTimes(2);
    });
    flushSync();
    await tick();

    expect(offlineMocks.refreshCachedSnapshot).toHaveBeenLastCalledWith(
      'user-42',
      { force: true },
    );
    expect(
      domEnv.container.querySelector('[data-undo-result-banner]'),
    ).not.toBeNull();
    expect(
      domEnv.container.querySelector(
        '#global-filter-rules-preview-panel [role="alert"]',
      ),
    ).toBeNull();
    expect(document.activeElement).toBe(
      domEnv.container.querySelector('[data-undo-result-banner]'),
    );

    clearSessionExpired();
  });

  it('saves keyword spotlights via /api/settings, shows inline validation errors on 400, and calls invalidateAll on success', async () => {
    mounted = mount(SettingsGeneralPage, {
      target: domEnv.container,
      props: {
        data: {
          pollInterval: 15,
          articleOpenMode: 'app',
          hideOnOpen: false,
          keywordSpotlights: 'SQLite',
          globalBlockRules: '',
          globalKeepRules: '',
          globalMarkReadRules: '',
          globalAutoSaveRules: '',
          globalAutoTagRules: '',
        } as never,
        form: null,
      },
    });
    flushSync();
    await tick();

    const textarea = domEnv.container.querySelector<HTMLTextAreaElement>(
      '#keyword-spotlights',
    )!;
    const saveBtn = domEnv.container.querySelector<HTMLButtonElement>(
      '#save-keyword-spotlights-trigger',
    )!;
    expect(textarea.value).toBe('SQLite');
    expect(saveBtn.getAttribute('aria-disabled')).toBe('true');

    // Invalid input shows inline error and keeps button enabled
    textarea.value = 'a';
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    expect(saveBtn.getAttribute('aria-disabled')).toBe('false');

    csrfMocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json(
        {
          success: false,
          message: 'Spotlight terms must be at least 2 characters.',
        },
        { status: 400 },
      ),
    );

    saveBtn.click();
    await vi.waitFor(() => {
      flushSync();
      expect(
        domEnv.container.querySelector('#keyword-spotlights-error')
          ?.textContent,
      ).toContain('at least 2 characters');
    });
    expect(textarea.getAttribute('aria-invalid')).toBe('true');
    expect(navMocks.invalidateAll).not.toHaveBeenCalled();

    // Valid input saves normalized text and invalidates layout data
    textarea.value = '  local-first  \nSQLite\nsqlite\nSvelteKit';
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    expect(
      domEnv.container.querySelector('#keyword-spotlights-error'),
    ).toBeNull();

    csrfMocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json({
        success: true,
        keywordSpotlights: 'local-first\nSQLite\nSvelteKit',
        keywordSpotlightTerms: ['local-first', 'SQLite', 'SvelteKit'],
        message: 'Keyword spotlights saved.',
      }),
    );

    saveBtn.click();
    await vi.waitFor(() => {
      flushSync();
      expect(
        domEnv.container.querySelector('#keyword-spotlights-status')
          ?.textContent,
      ).toContain('Keyword spotlights saved.');
    });

    expect(textarea.value).toBe('local-first\nSQLite\nSvelteKit');
    expect(saveBtn.getAttribute('aria-disabled')).toBe('true');
    expect(offlineMocks.persistOfflineGlobalSettings).toHaveBeenCalledWith(
      'admin',
      {
        keywordSpotlights: ['local-first', 'SQLite', 'SvelteKit'],
      },
    );
    expect(navMocks.invalidateAll).toHaveBeenCalledTimes(1);
  });

  it('still reports a saved keyword spotlight and reloads when the offline write fails', async () => {
    mounted = mount(SettingsGeneralPage, {
      target: domEnv.container,
      props: { data: { keywordSpotlights: 'SQLite' } as never, form: null },
    });
    flushSync();
    await tick();

    offlineMocks.persistOfflineGlobalSettings.mockRejectedValueOnce(
      new Error('QuotaExceededError'),
    );
    csrfMocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json({ success: true, keywordSpotlights: '' }),
    );
    const textarea = domEnv.container.querySelector<HTMLTextAreaElement>(
      '#keyword-spotlights',
    )!;
    textarea.value = '';
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    domEnv.container
      .querySelector<HTMLButtonElement>('#save-keyword-spotlights-trigger')!
      .click();

    await vi.waitFor(() =>
      expect(navMocks.invalidateAll).toHaveBeenCalledTimes(1),
    );
    flushSync();
    expect(offlineMocks.persistOfflineGlobalSettings).toHaveBeenCalledWith(
      'admin',
      { keywordSpotlights: [] },
    );
    expect(
      domEnv.container.querySelector('#keyword-spotlights-status')?.textContent,
    ).toContain('Keyword spotlights saved.');
    expect(
      domEnv.container.querySelector('#keyword-spotlights-error'),
    ).toBeNull();
  });

  it('keeps unsaved drafts when saving another section reloads page data', async () => {
    const data = {
      pollInterval: 15,
      articleOpenMode: 'app',
      hideOnOpen: false,
      keywordSpotlights: 'SQLite',
      globalBlockRules: 'Sponsored',
    };
    const props = createReactiveProps({ data: data as never, form: null });
    mounted = mount(SettingsGeneralPage, {
      target: domEnv.container,
      props,
    });
    flushSync();
    await tick();

    const block = domEnv.container.querySelector<HTMLTextAreaElement>(
      '#global-block-rules',
    )!;
    const spotlights = domEnv.container.querySelector<HTMLTextAreaElement>(
      '#keyword-spotlights',
    )!;
    const type = (el: HTMLTextAreaElement, value: string) => {
      el.value = value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      flushSync();
    };

    // Reload after saving spotlights must not wipe a rule draft.
    type(block, 'Sponsored\ntitle:Draft');
    props.data = { ...data, keywordSpotlights: 'Svelte' } as never;
    flushSync();
    expect(spotlights.value).toBe('Svelte');
    expect(block.value).toBe('Sponsored\ntitle:Draft');

    // And reload after saving rules must not wipe a spotlight draft.
    type(spotlights, 'Svelte\nDraft');
    props.data = {
      ...data,
      keywordSpotlights: 'Svelte',
      globalBlockRules: 'Ads',
    } as never;
    flushSync();
    expect(block.value).toBe('Ads');
    expect(spotlights.value).toBe('Svelte\nDraft');
  });
});
