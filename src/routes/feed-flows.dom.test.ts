import {
  createRawSnippet,
  flushSync,
  getContext,
  mount,
  tick,
  unmount,
} from 'svelte';
import { SvelteMap } from 'svelte/reactivity';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from 'vitest';
import type { FeedPreviewCandidate } from '#lib/feed-preview.ts';
import {
  setInputValue,
  setupDomTestEnv,
  type DomTestEnv,
} from '#lib/test-utils/dom.ts';
import { getToasts, removeToast } from '#lib/stores/toast.svelte.ts';

const navMocks = vi.hoisted(() => ({
  afterNavigate: vi.fn(),
  goto: vi.fn(async () => undefined),
  invalidate: vi.fn(async () => undefined),
  refreshAll: vi.fn(async () => undefined),
}));

const csrfMocks = vi.hoisted(() => ({
  fetchWithCsrf: vi.fn(),
}));

const offlineMocks = vi.hoisted(() => ({
  activateOfflineUser: vi.fn(async () => undefined),
  applyMutationToArticle: vi.fn<
    (article: Record<string, unknown>, type?: string) => Record<string, unknown>
  >((a) => a),
  cacheLayoutFeedSummary: vi.fn(async () => undefined),
  OFFLINE_ARTICLES_CHANGED_EVENT: 'offline-articles-changed',
  OFFLINE_OUTBOX_CHANGE_EVENT: 'offline-outbox-change',
  dismissBlockedOfflineMutations: vi.fn(async () => ({
    dismissed: 0,
    remaining: 0,
  })),
  clearOfflinePrivateData: vi.fn(async () => undefined),
  enqueueOfflineMutation: vi.fn(async () => undefined),
  getOfflineSyncStatus: vi.fn(async () => ({
    pendingCount: 0,
    state: 'online',
    needsSignIn: false,
  })),
  getCachedArticles: vi.fn<() => Promise<Array<Record<string, unknown>>>>(
    async () => [],
  ),
  getCachedLayoutFeedSummary: vi.fn(async () => null),
  installOfflineSync: vi.fn(() => () => undefined),
  isOfflineQueueDrained: vi.fn(() => true),
  persistOfflineGlobalSettings: vi.fn(async () => undefined),
  retryBlockedOfflineMutations: vi.fn(async () => ({
    remaining: 0,
    blocked: 0,
    conflicts: 0,
    synced: 0,
  })),
  reconcileCachedFeed: vi.fn(async () => undefined),
  syncOfflineFeedAction: vi.fn(async () => undefined),
}));

const pageState = vi.hoisted(() => {
  let reactiveMap: Map<string, unknown> = new Map<string, unknown>([
    ['url', new URL('http://localhost/')],
    ['route', { id: '/' as string | null }],
    ['error', null as unknown],
    [
      'data',
      {
        userId: 'admin',
        feedCategories: ['Tech'],
      } as Record<string, unknown>,
    ],
  ]);
  return {
    initReactiveMap(map: Map<string, unknown>) {
      for (const [k, v] of reactiveMap.entries()) {
        map.set(k, v);
      }
      reactiveMap = map;
    },
    page: {
      get url() {
        return reactiveMap.get('url') as URL;
      },
      set url(next: URL) {
        reactiveMap.set('url', next);
      },
      get route() {
        return reactiveMap.get('route') as { id: string | null };
      },
      set route(next: { id: string | null }) {
        reactiveMap.set('route', next);
      },
      get error() {
        return reactiveMap.get('error');
      },
      set error(next: unknown) {
        reactiveMap.set('error', next);
      },
      get data() {
        return reactiveMap.get('data') as Record<string, unknown>;
      },
      set data(next: Record<string, unknown>) {
        reactiveMap.set('data', next);
      },
    },
    navigating: { to: null },
  };
});

vi.mock('$app/navigation', () => navMocks);
vi.mock('$app/state', () => pageState);
vi.mock('#lib/client/csrf.ts', () => ({
  FEED_DISCOVERY_TIMEOUT_MS: 30_000,
  DEFAULT_CSRF_FETCH_TIMEOUT_MS: 15_000,
  fetchWithCsrf: csrfMocks.fetchWithCsrf,
}));
vi.mock('#lib/feeds.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('#lib/feeds.ts')>();
  return {
    ...actual,
    cancelFeedSync: vi.fn(),
    importOpmlWithToasts: vi.fn(),
    importOpmlUrlWithToasts: vi.fn(async () => undefined),
    reconcileOpmlOfflineCache: vi.fn(async () => undefined),
    openOpmlImportPicker: vi.fn(),
    importOpmlUrl: vi.fn(async () => undefined),
    syncFeeds: vi.fn(async () => undefined),
    syncFeed: vi.fn(async () => 'completed'),
    retryFailedCrawls: vi.fn(async () => ({ queuedCount: 0 })),
  };
});
vi.mock('#lib/offline/index.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('#lib/offline/index.ts')>();
  return {
    ...actual,
    ...offlineMocks,
  };
});
vi.mock('#lib/components/PWABanner.svelte', () => ({
  default: () => {},
}));
vi.mock('#lib/components/KeyboardShortcuts.svelte', () => ({
  default: () => {},
}));
vi.mock('#lib/components/ArticleList.svelte', () => ({
  default: () => {},
}));

import { importOpmlUrlWithToasts } from '#lib/feeds.ts';
import Layout from './+layout.svelte';
import OnboardingPage from './onboarding/+page.svelte';
import FeedDetailPage from './feeds/[id]/+page.svelte';

function makePreviewCandidate(
  overrides: Partial<FeedPreviewCandidate> & { url: string; title: string },
): FeedPreviewCandidate {
  const format = overrides.format ?? overrides.type ?? 'rss';
  return {
    description: '',
    siteUrl: 'https://example.com',
    format,
    type: format,
    alreadySubscribed: false,
    totalItems: 2,
    latestPostAt: Date.now() - 86_400_000,
    recentPostCount30d: 2,
    postsPerWeek: 0.5,
    hasPublishDates: true,
    isDormant: false,
    sampleItems: [],
    ...overrides,
  };
}

describe('modal focus & dismissal, multi-feed onboarding, and feed settings discovery', () => {
  let env: DomTestEnv;
  let mounted: Record<string, unknown> | null = null;

  beforeEach(() => {
    csrfMocks.fetchWithCsrf.mockReset();
    navMocks.goto.mockClear();
    navMocks.refreshAll.mockReset();
    navMocks.refreshAll.mockResolvedValue(undefined);
    offlineMocks.getOfflineSyncStatus.mockReset();
    offlineMocks.getOfflineSyncStatus.mockResolvedValue({
      pendingCount: 0,
      state: 'online',
      needsSignIn: false,
    });
    offlineMocks.retryBlockedOfflineMutations.mockReset();
    offlineMocks.retryBlockedOfflineMutations.mockResolvedValue({
      remaining: 0,
      blocked: 0,
      conflicts: 0,
      synced: 0,
    });
    offlineMocks.dismissBlockedOfflineMutations.mockReset();
    offlineMocks.dismissBlockedOfflineMutations.mockResolvedValue({
      dismissed: 0,
      remaining: 0,
    });
    offlineMocks.getCachedArticles.mockReset();
    offlineMocks.getCachedArticles.mockResolvedValue([]);
    for (const toast of [...getToasts()]) {
      removeToast(toast.id);
    }
    pageState.initReactiveMap(new SvelteMap<string, unknown>());
    pageState.page.url = new URL('http://localhost/');
    pageState.page.route = { id: '/' };
    pageState.page.error = null;
    pageState.page.data = { userId: 'admin', feedCategories: ['Tech'] };
    env = setupDomTestEnv();
  });

  afterEach(async () => {
    if (mounted) {
      await unmount(mounted);
      mounted = null;
    }
    for (const toast of [...getToasts()]) {
      removeToast(toast.id);
    }
    env.cleanup();
  });

  it('focuses #modal-feed-url on modal open, falls back to dialog focus when input is absent, and blocks Escape/backdrop/Close while busy', async () => {
    let openAddFeed: (() => void) | undefined;
    const children = createRawSnippet(() => ({
      render: () => '<button id="page-trigger" type="button">Trigger</button>',
      setup: () => {
        openAddFeed = getContext<() => void>('openAddFeed');
      },
    }));

    let resolveSubmit: ((res: Response) => void) | undefined;
    csrfMocks.fetchWithCsrf.mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolveSubmit = resolve;
        }),
    );

    mounted = mount(Layout, {
      target: env.container,
      props: {
        children,
        data: {
          sessionId: 'sess-1',
          userId: 'admin',
          feeds: [],
          pinnedSearches: [],
          totalFeeds: 0,
          pausedFeeds: 0,
          feedCategories: ['Tech'],
          globalSettings: {
            articleOpenMode: 'app',
            hideOnOpen: false,
          },
        },
      },
    });
    flushSync();

    expect(openAddFeed).toBeTypeOf('function');
    openAddFeed!();
    flushSync();
    env.flushRaf();

    const modalInput = env.document.getElementById(
      'modal-feed-url',
    ) as HTMLInputElement;
    const dialog = env.container.querySelector(
      '[role="dialog"]',
    ) as HTMLDivElement;
    expect(modalInput).toBeTruthy();
    expect(env.document.activeElement).toBe(modalInput);

    // Fallback check when #modal-feed-url is absent
    const closeBtn = dialog.querySelector(
      'button[aria-label="Close"]',
    ) as HTMLButtonElement;
    closeBtn.click();
    flushSync();
    await tick();
    expect(env.container.querySelector('[role="dialog"]')).toBeNull();

    openAddFeed!();
    flushSync();
    const reopenedDialog = env.container.querySelector(
      '[role="dialog"]',
    ) as HTMLDivElement;
    const reopenedInput = env.document.getElementById(
      'modal-feed-url',
    ) as HTMLInputElement;
    reopenedInput.remove();
    env.flushRaf();
    expect(env.document.activeElement).toBe(reopenedDialog);

    // Re-open cleanly to test busy guards
    (
      reopenedDialog.querySelector(
        'button[aria-label="Close"]',
      ) as HTMLButtonElement
    ).click();
    flushSync();
    await tick();
    openAddFeed!();
    flushSync();
    env.flushRaf();

    const activeInput = env.document.getElementById(
      'modal-feed-url',
    ) as HTMLInputElement;
    setInputValue(activeInput, 'example.com');
    flushSync();

    const busyDialog = env.container.querySelector(
      '[role="dialog"]',
    ) as HTMLDivElement;
    const form = busyDialog.querySelector('form') as HTMLFormElement;
    form.dispatchEvent(
      new Event('submit', { bubbles: true, cancelable: true }),
    );
    flushSync();

    const busyCloseBtn = busyDialog.querySelector(
      'button[aria-label="Close"]',
    ) as HTMLButtonElement;
    const cancelBtn = Array.from(
      busyDialog.querySelectorAll<HTMLButtonElement>('button'),
    ).find((btn) => btn.textContent?.trim() === 'Cancel')!;
    const backdrop = busyDialog.parentElement as HTMLDivElement;

    expect(busyCloseBtn.hasAttribute('disabled')).toBe(false);
    expect(busyCloseBtn.getAttribute('aria-disabled')).toBe('true');
    expect(cancelBtn.hasAttribute('disabled')).toBe(false);
    expect(cancelBtn.getAttribute('aria-disabled')).toBe('true');

    // Escape key blocked while busy
    env.document.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      }),
    );
    flushSync();
    expect(env.container.querySelector('[role="dialog"]')).toBeTruthy();

    // Backdrop click blocked while busy
    backdrop.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    flushSync();
    expect(env.container.querySelector('[role="dialog"]')).toBeTruthy();

    // Close and Cancel button clicks blocked while busy
    busyCloseBtn.click();
    cancelBtn.click();
    flushSync();
    expect(env.container.querySelector('[role="dialog"]')).toBeTruthy();

    // Once request completes with an error, busy clears and Escape closes the modal
    resolveSubmit!(
      Response.json(
        { error: 'Unable to fetch', field: 'url' },
        { status: 422 },
      ),
    );
    await vi.waitFor(() => {
      flushSync();
      expect(busyCloseBtn.getAttribute('aria-disabled')).not.toBe('true');
    });

    env.document.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      }),
    );
    flushSync();
    await tick();
    expect(env.container.querySelector('[role="dialog"]')).toBeNull();
  });

  it('keeps Onboarding Step 1 open across multiple feeds, switches secondary button to Continue, and supports Back in Step 2', async () => {
    pageState.page.url = new URL('http://localhost/onboarding');
    csrfMocks.fetchWithCsrf
      .mockResolvedValueOnce(
        Response.json({
          requestedUrl: 'https://one.example.com/rss.xml',
          sourceType: 'rss',
          candidates: [
            makePreviewCandidate({
              url: 'https://one.example.com/rss.xml',
              title: 'First Feed',
            }),
          ],
        }),
      )
      .mockResolvedValueOnce(
        Response.json(
          {
            feed: {
              id: 'f-1',
              url: 'https://one.example.com/rss.xml',
              title: 'First Feed',
              category: 'News',
            },
          },
          { status: 201 },
        ),
      )
      .mockResolvedValueOnce(
        Response.json({
          requestedUrl: 'https://two.example.com/atom.xml',
          sourceType: 'rss',
          candidates: [
            makePreviewCandidate({
              url: 'https://two.example.com/atom.xml',
              title: 'Second Feed',
              format: 'atom',
              type: 'atom',
            }),
          ],
        }),
      )
      .mockResolvedValueOnce(
        Response.json(
          {
            feed: {
              id: 'f-2',
              url: 'https://two.example.com/atom.xml',
              title: 'Second Feed',
              category: 'Tech',
            },
          },
          { status: 201 },
        ),
      );

    mounted = mount(OnboardingPage, {
      target: env.container,
    });
    flushSync();

    expect(env.container.textContent).toContain('Step 1 of 2');
    expect(env.container.textContent).toContain("I'll add feeds later");

    const form = env.container.querySelector('form') as HTMLFormElement;
    const urlInput = env.document.getElementById(
      'onboarding-feed-url',
    ) as HTMLInputElement;
    setInputValue(urlInput, 'one.example.com');
    flushSync();
    // Preview first feed
    form.dispatchEvent(
      new Event('submit', { bubbles: true, cancelable: true }),
    );
    await vi.waitFor(() => {
      flushSync();
      expect(env.container.textContent).toContain('Feed preview');
    });
    await tick();
    flushSync();

    // Confirm first feed
    form.dispatchEvent(
      new Event('submit', { bubbles: true, cancelable: true }),
    );
    await vi.waitFor(() => {
      flushSync();
      expect(env.container.textContent).toContain('Added feeds (1)');
    });
    await tick();
    flushSync();

    // Still on Step 1! Secondary button switched to Continue
    expect(env.container.textContent).toContain('Step 1 of 2');
    expect(env.container.textContent).toContain('First Feed');
    expect(env.container.textContent).not.toContain("I'll add feeds later");
    expect(env.container.textContent).toContain('Continue (1)');

    // Add a second feed without leaving Step 1
    const nextUrlInput = env.document.getElementById(
      'onboarding-feed-url',
    ) as HTMLInputElement;
    setInputValue(nextUrlInput, 'two.example.com');
    flushSync();
    form.dispatchEvent(
      new Event('submit', { bubbles: true, cancelable: true }),
    );
    await vi.waitFor(() => {
      flushSync();
      expect(env.container.textContent).toContain('Feed preview');
    });
    await tick();
    flushSync();

    form.dispatchEvent(
      new Event('submit', { bubbles: true, cancelable: true }),
    );
    await vi.waitFor(() => {
      flushSync();
      expect(env.container.textContent).toContain('Added feeds (2)');
    });
    expect(env.container.textContent).toContain('Second Feed');

    // Click Continue -> advances to Step 2
    const continueBtn = Array.from(
      env.container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((btn) => btn.textContent?.trim().startsWith('Continue'))!;
    continueBtn.click();
    flushSync();

    expect(env.container.textContent).toContain('Step 2 of 2');
    expect(env.container.textContent).toContain("You're ready to read");

    // Click Back -> returns to Step 1 with both feeds still listed
    const backBtn = Array.from(
      env.container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((btn) => btn.textContent?.trim() === 'Back')!;
    expect(backBtn).toBeTruthy();
    backBtn.click();
    flushSync();

    expect(env.container.textContent).toContain('Step 1 of 2');
    expect(env.container.textContent).toContain('First Feed');
    expect(env.container.textContent).toContain('Second Feed');
    expect(env.container.textContent).toContain('Continue (2)');
    const addedSection = env.container.querySelector(
      'section[aria-labelledby="onboarding-added-feeds-heading"]',
    );
    const addedHeading = addedSection?.querySelector(
      'h2#onboarding-added-feeds-heading',
    );
    const addedList = addedSection?.querySelector('ul');
    expect(addedHeading?.textContent?.trim()).toBe('Added feeds (2)');
    expect(addedList?.getAttribute('tabindex')).toBe('0');
    expect(addedList?.getAttribute('aria-labelledby')).toBe(
      'onboarding-added-feeds-heading',
    );
  });

  it('renders candidate selection in feeds/[id]/+page.svelte when PATCH returns multiple feeds and resubmits the confirmed stream', async () => {
    pageState.page.url = new URL('http://localhost/feeds/feed-1');
    csrfMocks.fetchWithCsrf
      .mockResolvedValueOnce(
        Response.json({
          candidates: [
            {
              url: 'https://site.example.com/taken.xml',
              title: 'Taken Stream',
              type: 'rss',
              format: 'rss',
              description: 'Already subscribed stream',
              alreadySubscribed: true,
            },
            {
              url: 'https://site.example.com/engineering.atom',
              title: 'Engineering Stream',
              type: 'atom',
              format: 'atom',
              description: 'Engineering posts',
              alreadySubscribed: false,
            },
          ],
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          feed: {
            id: 'feed-1',
            url: 'https://site.example.com/engineering.atom',
            title: 'Engineering Stream',
            category: 'Tech',
            enabled: 1,
            error_count: 0,
            use_proxy: 0,
            fetch_full_text: 0,
            css_selector: '',
          },
        }),
      );

    mounted = mount(FeedDetailPage, {
      target: env.container,
      props: {
        data: {
          articles: [],
          feed: {
            id: 'feed-1',
            url: 'https://old.example.com/rss.xml',
            title: 'Old Stream',
            category: 'Tech',
            enabled: true,
            error_count: 0,
            use_proxy: 0,
            fetch_full_text: 0,
            css_selector: '',
          },
          feedId: 'feed-1',
          page: 1,
          totalPages: 1,
          proxyAvailable: true,
        },
      },
    });
    flushSync();

    // Open settings panel
    const settingsBtn = env.container.querySelector(
      'button[aria-label="Settings"]',
    ) as HTMLButtonElement;
    settingsBtn.click();
    flushSync();

    const inputs = Array.from(
      env.container.querySelectorAll<HTMLInputElement>('input[type="text"]'),
    );
    const feedUrlInput = inputs.find(
      (el) => el.getAttribute('inputmode') === 'url',
    )!;
    expect(feedUrlInput).toBeTruthy();
    expect(feedUrlInput.getAttribute('type')).toBe('text');

    setInputValue(feedUrlInput, 'site.example.com');
    flushSync();

    const saveBtn = Array.from(
      env.container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((btn) => btn.textContent?.includes('Save Changes'))!;
    saveBtn.click();

    await vi.waitFor(() => {
      flushSync();
      expect(
        env.container.querySelectorAll('input[type="radio"]'),
      ).toHaveLength(2);
    });
    await tick();
    flushSync();

    const radios = Array.from(
      env.container.querySelectorAll<HTMLInputElement>('input[type="radio"]'),
    );
    expect(radios[0].disabled).toBe(true);
    expect(radios[1].disabled).toBe(false);
    expect(radios[1].checked).toBe(true);
    expect(env.container.textContent).toContain('Engineering posts');

    const confirmBtn = Array.from(
      env.container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((btn) => btn.textContent?.includes('Confirm & Save Changes'))!;
    expect(confirmBtn.disabled).toBe(false);
    confirmBtn.click();

    await vi.waitFor(() => {
      expect(csrfMocks.fetchWithCsrf).toHaveBeenCalledTimes(2);
    });

    const [, firstInit] = csrfMocks.fetchWithCsrf.mock.calls[0] as [
      string,
      RequestInit & { timeoutMs?: number | null },
    ];
    expect(firstInit.timeoutMs).toBeNull();
    expect(firstInit.signal).toBeUndefined();

    const [, secondInit] = csrfMocks.fetchWithCsrf.mock.calls[1] as [
      string,
      RequestInit & { timeoutMs?: number | null },
    ];
    expect(secondInit.timeoutMs).toBeNull();
    expect(secondInit.signal).toBeUndefined();
    expect(JSON.parse(String(secondInit.body))).toMatchObject({
      url: 'https://site.example.com/engineering.atom',
      discover: false,
      candidateTitle: 'Engineering Stream',
    });
  });

  it('lets PATCH /api/feeds/[id] settle past 30s without client abort, false timeout error, or duplicate retry state', async () => {
    vi.useFakeTimers();
    try {
      pageState.page.url = new URL('http://localhost/feeds/feed-1');
      let resolvePatch!: (res: Response) => void;
      let capturedInit:
        | { signal?: AbortSignal; timeoutMs?: number | null; body?: string }
        | undefined;

      csrfMocks.fetchWithCsrf.mockImplementationOnce(
        (
          _url: string,
          init?: {
            signal?: AbortSignal;
            timeoutMs?: number | null;
            body?: string;
          },
        ) => {
          capturedInit = init;
          return new Promise<Response>((resolve) => {
            resolvePatch = resolve;
          });
        },
      );

      mounted = mount(FeedDetailPage, {
        target: env.container,
        props: {
          data: {
            articles: [],
            feed: {
              id: 'feed-1',
              url: 'https://old.example.com/rss.xml',
              title: 'Old Stream',
              category: 'Tech',
              enabled: true,
              error_count: 0,
              use_proxy: 0,
              fetch_full_text: 0,
              css_selector: '',
            },
            feedId: 'feed-1',
            page: 1,
            totalPages: 1,
            proxyAvailable: true,
          },
        },
      });
      flushSync();

      const settingsBtn = env.container.querySelector(
        'button[aria-label="Settings"]',
      ) as HTMLButtonElement;
      settingsBtn.click();
      flushSync();

      const feedUrlInput = Array.from(
        env.container.querySelectorAll<HTMLInputElement>('input[type="text"]'),
      ).find((el) => el.getAttribute('inputmode') === 'url')!;
      setInputValue(feedUrlInput, 'slow-commit.example.com/feed.xml');
      flushSync();

      const saveBtn = Array.from(
        env.container.querySelectorAll<HTMLButtonElement>('button'),
      ).find((btn) => btn.textContent?.includes('Save Changes'))!;
      saveBtn.click();
      flushSync();

      expect(capturedInit?.timeoutMs).toBeNull();
      expect(capturedInit?.signal).toBeUndefined();

      // Advance past 35s (> 30s lookup timeout): PATCH must remain in flight with zero false timeout error
      await vi.advanceTimersByTimeAsync(35_000);
      flushSync();
      expect(env.container.textContent).not.toContain('timed out');
      expect(env.container.textContent).not.toContain('Failed to save');

      // Server commits and responds 200
      resolvePatch(
        Response.json({
          feed: {
            id: 'feed-1',
            url: 'https://slow-commit.example.com/feed.xml',
            title: 'Committed Stream',
            category: 'Tech',
            enabled: 1,
            error_count: 0,
            use_proxy: 0,
            fetch_full_text: 0,
            css_selector: '',
          },
        }),
      );

      await vi.waitFor(() => {
        flushSync();
        expect(env.container.textContent).toContain('Settings saved');
      });
      expect(csrfMocks.fetchWithCsrf).toHaveBeenCalledTimes(1);
      expect(feedUrlInput.value).toBe(
        'https://slow-commit.example.com/feed.xml',
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the saved feed as a success and reports refresh failure independently when refreshAll rejects in Add Feed modal', async () => {
    let openAddFeed: (() => void) | undefined;
    const children = createRawSnippet(() => ({
      render: () => '<button id="page-trigger" type="button">Trigger</button>',
      setup: () => {
        openAddFeed = getContext<() => void>('openAddFeed');
      },
    }));

    csrfMocks.fetchWithCsrf
      .mockResolvedValueOnce(
        Response.json({
          requestedUrl: 'https://example.com/rss.xml',
          sourceType: 'rss',
          candidates: [
            makePreviewCandidate({
              url: 'https://example.com/rss.xml',
              title: 'Example Feed',
            }),
          ],
        }),
      )
      .mockResolvedValueOnce(
        Response.json(
          {
            feed: {
              id: 'f-99',
              url: 'https://example.com/rss.xml',
              title: 'Example Feed',
              category: 'Tech',
            },
          },
          { status: 201 },
        ),
      );
    navMocks.refreshAll.mockRejectedValueOnce(new Error('Refresh failed'));

    mounted = mount(Layout, {
      target: env.container,
      props: {
        children,
        data: {
          sessionId: 'sess-1',
          userId: 'admin',
          feeds: [],
          pinnedSearches: [],
          totalFeeds: 0,
          pausedFeeds: 0,
          feedCategories: ['Tech'],
          globalSettings: {
            articleOpenMode: 'app',
            hideOnOpen: false,
          },
        },
      },
    });
    flushSync();

    openAddFeed!();
    flushSync();
    env.flushRaf();

    const activeInput = env.document.getElementById(
      'modal-feed-url',
    ) as HTMLInputElement;
    setInputValue(activeInput, 'example.com');
    flushSync();

    const dialog = env.container.querySelector(
      '[role="dialog"]',
    ) as HTMLDivElement;
    const form = dialog.querySelector('form') as HTMLFormElement;
    // Preview step
    form.dispatchEvent(
      new Event('submit', { bubbles: true, cancelable: true }),
    );
    await vi.waitFor(() => {
      flushSync();
      expect(dialog.textContent).toContain('Feed preview');
    });
    await tick();
    flushSync();

    // Confirm step
    form.dispatchEvent(
      new Event('submit', { bubbles: true, cancelable: true }),
    );

    await vi.waitFor(() => {
      flushSync();
      expect(navMocks.refreshAll).toHaveBeenCalledTimes(1);
      expect(getToasts()).toHaveLength(2);
    });
    await tick();
    flushSync();

    expect(csrfMocks.fetchWithCsrf).toHaveBeenCalledTimes(2);
    expect(env.container.querySelector('[role="dialog"]')).toBeNull();
    expect(env.container.textContent).not.toContain('Failed to add feed');
    expect(
      getToasts().map((t) => ({ message: t.message, type: t.type })),
    ).toEqual([
      { message: 'Feed added successfully', type: 'success' },
      {
        message: 'Feed added, but failed to refresh the view.',
        type: 'warning',
      },
    ]);
  });

  it('displays masked secret badges on /feeds/[id] without exposing secret values and sends null only when explicitly cleared', async () => {
    pageState.page.url = new URL('http://localhost/feeds/feed-auth');
    csrfMocks.fetchWithCsrf
      .mockResolvedValueOnce(
        Response.json({
          feed: {
            id: 'feed-auth',
            url: 'https://members.example.com/rss.xml',
            title: 'Members Only',
            category: 'Tech',
            enabled: 1,
            error_count: 0,
            use_proxy: 0,
            fetch_full_text: 0,
            css_selector: '',
            auth_username: 'alice',
            has_auth_password: true,
            has_cookie_header: true,
            user_agent: 'CustomAgent/1.0',
          },
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          feed: {
            id: 'feed-auth',
            url: 'https://members.example.com/rss.xml',
            title: 'Members Only',
            category: 'Tech',
            enabled: 1,
            error_count: 0,
            use_proxy: 0,
            fetch_full_text: 0,
            css_selector: '',
            auth_username: 'alice',
            has_auth_password: false,
            has_cookie_header: true,
            user_agent: 'CustomAgent/1.0',
          },
        }),
      );

    mounted = mount(FeedDetailPage, {
      target: env.container,
      props: {
        data: {
          articles: [],
          feed: {
            id: 'feed-auth',
            url: 'https://members.example.com/rss.xml',
            title: 'Members Only',
            category: 'Tech',
            enabled: true,
            error_count: 0,
            use_proxy: 0,
            fetch_full_text: 0,
            css_selector: '',
            auth_username: 'alice',
            has_auth_password: true,
            has_cookie_header: true,
            user_agent: 'CustomAgent/1.0',
          },
          feedId: 'feed-auth',
          page: 1,
          totalPages: 1,
          proxyAvailable: true,
        },
      },
    });
    flushSync();

    const settingsBtn = env.container.querySelector(
      'button[aria-label="Settings"]',
    ) as HTMLButtonElement;
    settingsBtn.click();
    flushSync();

    // Masked badges rendered; password and cookie inputs remain empty
    expect(env.container.textContent).toContain('Saved ••••••••');
    const passwordInputs = Array.from(
      env.container.querySelectorAll<HTMLInputElement>(
        'input[type="password"]',
      ),
    );
    expect(passwordInputs).toHaveLength(2);
    expect(passwordInputs[0].value).toBe('');
    expect(passwordInputs[1].value).toBe('');

    // Saving without touching password/cookie preserves existing secrets (omits auth_password & cookie_header)
    const saveBtn = Array.from(
      env.container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((btn) => btn.textContent?.includes('Save Changes'))!;
    saveBtn.click();

    await vi.waitFor(() => {
      expect(csrfMocks.fetchWithCsrf).toHaveBeenCalledTimes(1);
    });
    const [, keepInit] = csrfMocks.fetchWithCsrf.mock.calls[0] as [
      string,
      RequestInit,
    ];
    const keepBody = JSON.parse(String(keepInit.body)) as Record<
      string,
      unknown
    >;
    expect(keepBody).toEqual({});
    expect(keepBody).not.toHaveProperty('auth_password');
    expect(keepBody).not.toHaveProperty('cookie_header');
    expect(keepBody).not.toHaveProperty('url');
    expect(keepBody).not.toHaveProperty('enabled');

    // Settings panel stays open after save; clear password independently while keeping cookie saved
    await vi.waitFor(() => {
      flushSync();
      expect(env.container.textContent).toContain('Settings saved');
    });

    const clearPasswordBtn = Array.from(
      env.container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((btn) => btn.textContent?.includes('Clear password'))!;
    expect(clearPasswordBtn).toBeTruthy();
    clearPasswordBtn.click();
    flushSync();

    const saveAfterClearBtn = Array.from(
      env.container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((btn) => btn.textContent?.includes('Save Changes'))!;
    saveAfterClearBtn.click();

    await vi.waitFor(() => {
      expect(csrfMocks.fetchWithCsrf).toHaveBeenCalledTimes(2);
    });
    const [, clearInit] = csrfMocks.fetchWithCsrf.mock.calls[1] as [
      string,
      RequestInit,
    ];
    const clearBody = JSON.parse(String(clearInit.body)) as Record<
      string,
      unknown
    >;
    expect(clearBody.auth_password).toBeNull();
    expect(clearBody).not.toHaveProperty('cookie_header');
  });

  it('positions reader offline status strip and toasts, handles Retry/Dismiss transitions, and scrolls cached-reader anchors via shared helpers', async () => {
    pageState.page.url = new URL('http://localhost/articles/art-42');
    pageState.page.route = { id: '/articles/[id]' };
    offlineMocks.getOfflineSyncStatus.mockResolvedValueOnce({
      pendingCount: 2,
      state: 'blocked',
      needsSignIn: false,
    });

    let openCachedArticle:
      ((article: Record<string, unknown>) => Promise<void>) | undefined;
    const children = createRawSnippet(() => ({
      render: () => '<article id="reader-slot">Reader content</article>',
      setup: () => {
        openCachedArticle = getContext('openCachedArticle');
      },
    }));

    mounted = mount(Layout, {
      target: env.container,
      props: {
        children,
        data: {
          sessionId: 'sess-1',
          userId: 'admin',
          feeds: [],
          pinnedSearches: [],
          totalFeeds: 0,
          pausedFeeds: 0,
          feedCategories: ['Tech'],
          globalSettings: {
            articleOpenMode: 'app',
            hideOnOpen: false,
          },
        },
      },
    });
    flushSync();

    await vi.waitFor(() => {
      flushSync();
      expect(
        env.container.querySelector('.mobile-status-strip')?.textContent,
      ).toContain('Sync needs attention');
    });

    const statusStrip = env.container.querySelector(
      '.mobile-status-strip',
    ) as HTMLElement;
    expect(statusStrip.className).toContain('--fmm-reader-bar-height');
    const toastContainer = env.container.querySelector(
      '.app-toasts',
    ) as HTMLElement;
    expect(toastContainer.classList.contains('app-toasts-reader')).toBe(true);
    expect(toastContainer.className).toContain('--fmm-mobile-status-height');

    // Retry keeps blocked state when a mutation remains blocked, then Dismiss clears status strip
    offlineMocks.retryBlockedOfflineMutations.mockResolvedValueOnce({
      remaining: 1,
      blocked: 1,
      conflicts: 0,
      synced: 1,
    });
    offlineMocks.getOfflineSyncStatus.mockResolvedValueOnce({
      pendingCount: 1,
      state: 'blocked',
      needsSignIn: false,
    });

    const retryBtn = Array.from(
      statusStrip.querySelectorAll<HTMLButtonElement>('button'),
    ).find((b) => b.textContent?.trim() === 'Retry')!;
    retryBtn.focus();
    retryBtn.click();
    await vi.waitFor(() => {
      flushSync();
      expect(offlineMocks.retryBlockedOfflineMutations).toHaveBeenCalledWith(
        'admin',
        { fetchImpl: expect.any(Function) },
      );
      expect(
        env.container.querySelector('.mobile-status-strip')?.textContent,
      ).toContain('Sync needs attention');
    });

    offlineMocks.dismissBlockedOfflineMutations.mockResolvedValueOnce({
      dismissed: 1,
      remaining: 0,
    });
    offlineMocks.getOfflineSyncStatus.mockResolvedValueOnce({
      pendingCount: 0,
      state: 'online',
      needsSignIn: false,
    });

    const dismissBtn = Array.from(
      env.container.querySelectorAll<HTMLButtonElement>(
        '.mobile-status-strip button',
      ),
    ).find((b) => b.textContent?.trim() === 'Dismiss')!;
    dismissBtn.focus();
    dismissBtn.click();
    await vi.waitFor(() => {
      flushSync();
      expect(env.container.querySelector('.mobile-status-strip')).toBeNull();
    });

    // Cached-reader modal anchor navigation expands closed <details> and scrolls via scrollElementIntoContainer
    const dialog = env.container.querySelector('dialog') as HTMLDialogElement;
    dialog.showModal = vi.fn(() => {
      dialog.setAttribute('open', '');
    });
    dialog.close = vi.fn(() => {
      dialog.removeAttribute('open');
    });
    const dialogScrollTo = vi.fn();
    dialog.scrollTo = dialogScrollTo;
    dialog.scrollTop = 40;
    dialog.getBoundingClientRect = () =>
      ({ top: 20, bottom: 620, height: 600 }) as DOMRect;

    const stickyForm = dialog.querySelector('form') as HTMLElement;
    Object.defineProperty(stickyForm, 'offsetHeight', {
      configurable: true,
      value: 52,
    });

    expect(openCachedArticle).toBeTypeOf('function');
    await openCachedArticle!({
      id: 'cached-1',
      title: 'Cached Deep Dive',
      url: 'https://example.com/post',
      content:
        '<p><a id="toc-link" href="#deep-section">Jump to deep section</a></p>' +
        '<p><a id="fig-link" href="#fig-note">Jump to figure note</a></p>' +
        '<details id="closed-wrap"><summary>Expandable</summary>' +
        '<h2 id="deep-section">Deep Section</h2><p>Body</p></details>' +
        '<details id="closed-fig"><summary>Figures</summary>' +
        '<p><a name="fig-note">Figure 2 annotation</a></p></details>',
      summary: '',
      read: true,
      saved: false,
      hidden: false,
      thumbs_down: false,
    });
    flushSync();

    const closedDetails = dialog.querySelector(
      '#user-content-closed-wrap',
    ) as HTMLDetailsElement;
    const headingTarget = dialog.querySelector(
      '#user-content-deep-section',
    ) as HTMLElement;
    const tocLink = dialog.querySelector(
      '#user-content-toc-link',
    ) as HTMLAnchorElement;
    const figLink = dialog.querySelector(
      '#user-content-fig-link',
    ) as HTMLAnchorElement;
    const closedFigDetails = dialog.querySelector(
      '#user-content-closed-fig',
    ) as HTMLDetailsElement;
    const namedFigAnchor = dialog.querySelector(
      '#user-content-fig-note',
    ) as HTMLElement;
    expect(closedDetails.hasAttribute('open')).toBe(false);
    expect(closedFigDetails.hasAttribute('open')).toBe(false);
    expect(namedFigAnchor.hasAttribute('href')).toBe(false);

    // Clicking a linkless <a name> target inside cachedReader is ignored via a[href]
    namedFigAnchor.dispatchEvent(
      Object.assign(
        new MouseEvent('click', { bubbles: true, cancelable: true }),
        { button: 0 },
      ),
    );
    flushSync();
    expect(dialogScrollTo).not.toHaveBeenCalled();

    headingTarget.getBoundingClientRect = () =>
      ({ top: 380, bottom: 420, height: 40 }) as DOMRect;

    const clickEvent = Object.assign(
      new MouseEvent('click', { bubbles: true, cancelable: true }),
      { button: 0 },
    );
    tocLink.dispatchEvent(clickEvent);
    flushSync();

    expect(closedDetails.hasAttribute('open')).toBe(true);
    // nextTop = 40 + (380 - 20) - (52 + 12) = 336
    expect(dialogScrollTo).toHaveBeenCalledWith({
      top: 336,
      behavior: 'smooth',
    });
    expect(env.document.activeElement).toBe(headingTarget);

    // Jumping to a linkless <a name> target under prefers-reduced-motion: reduce expands <details>, sets tabindex="-1", scrolls with 'auto', and syncs scrollTop
    dialogScrollTo.mockClear();
    dialog.scrollTop = 100;
    const prevMatchMedia = env.window.matchMedia;
    env.window.matchMedia = vi.fn().mockReturnValue({
      matches: true,
      media: '(prefers-reduced-motion: reduce)',
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
    namedFigAnchor.getBoundingClientRect = () =>
      ({ top: 520, bottom: 550, height: 30 }) as DOMRect;

    figLink.dispatchEvent(
      Object.assign(
        new MouseEvent('click', { bubbles: true, cancelable: true }),
        { button: 0 },
      ),
    );
    flushSync();
    env.window.matchMedia = prevMatchMedia;

    expect(closedFigDetails.hasAttribute('open')).toBe(true);
    expect(namedFigAnchor.getAttribute('tabindex')).toBe('-1');
    // nextTop = 100 + (520 - 20) - (52 + 12) = 536
    expect(dialogScrollTo).toHaveBeenCalledWith({
      top: 536,
      behavior: 'auto',
    });
    expect(dialog.scrollTop).toBe(536);
    expect(env.document.activeElement).toBe(namedFigAnchor);
  });

  it('renders deduplicated hero images in cachedReader, hides broken heroes, and previews linked images in place with fallbackSrc and Escape isolation', async () => {
    let openCachedArticle:
      ((article: Record<string, unknown>) => Promise<void>) | undefined;
    const children = createRawSnippet(() => ({
      render: () => '<div id="feed-slot">Feed list</div>',
      setup: () => {
        openCachedArticle = getContext('openCachedArticle');
      },
    }));

    mounted = mount(Layout, {
      target: env.container,
      props: {
        children,
        data: {
          sessionId: 'sess-1',
          userId: 'admin',
          feeds: [],
          pinnedSearches: [],
          totalFeeds: 0,
          pausedFeeds: 0,
          feedCategories: ['Tech'],
          globalSettings: {
            articleOpenMode: 'app',
            hideOnOpen: false,
          },
        },
      },
    });
    flushSync();

    const dialog = env.container.querySelector('dialog') as HTMLDialogElement;
    dialog.showModal = vi.fn(() => {
      dialog.setAttribute('open', '');
      Object.defineProperty(dialog, 'open', {
        configurable: true,
        writable: true,
        value: true,
      });
    });
    dialog.close = vi.fn(() => {
      dialog.removeAttribute('open');
      Object.defineProperty(dialog, 'open', {
        configurable: true,
        writable: true,
        value: false,
      });
    });

    const mockSynth = {
      speaking: false,
      paused: false,
      speak: vi.fn(() => {
        mockSynth.speaking = true;
        mockSynth.paused = false;
      }),
      pause: vi.fn(() => {
        mockSynth.paused = true;
      }),
      resume: vi.fn(() => {
        mockSynth.paused = false;
      }),
      cancel: vi.fn(() => {
        mockSynth.speaking = false;
        mockSynth.paused = false;
      }),
      getVoices: vi.fn(() => []),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
    class MockUtterance {
      text: string;
      rate = 1;
      lang = '';
      voice: unknown = null;
      onend: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor(text = '') {
        this.text = text;
      }
    }
    vi.stubGlobal('speechSynthesis', mockSynth);
    vi.stubGlobal('SpeechSynthesisUtterance', MockUtterance);
    Object.defineProperty(env.window, 'speechSynthesis', {
      configurable: true,
      value: mockSynth,
    });
    Object.defineProperty(env.window, 'SpeechSynthesisUtterance', {
      configurable: true,
      value: MockUtterance,
    });

    await openCachedArticle!({
      id: 'cached-img-1',
      title: 'Offline Systems Architecture',
      url: 'https://example.com/posts/offline-systems',
      image_url: 'https://cdn.example.com/hero-banner.jpg?w=1200',
      content: [
        '<h2>Cluster Topology</h2>',
        '<figure><a id="diagram-link" href="https://cdn.example.com/diagram-full.png"><img src="https://cdn.example.com/diagram-cached.png" alt="Cluster diagram"></a><figcaption>Cluster topology caption</figcaption></figure>',
        '<h2>Live Metrics</h2>',
        '<p><a id="dashboard-link" href="https://example.com/interactive-metrics"><img src="https://cdn.example.com/metrics-thumb.png" alt="Interactive metrics"></a></p>',
        '<p><a id="docs-link" href="https://example.com/docs">Read documentation</a></p>',
      ].join(''),
      summary: '',
      read: true,
      saved: true,
      hidden: false,
      thumbs_down: false,
    });
    flushSync();

    // 1. Hero image renders when distinct from body images and hides cleanly on onerror
    const heroImg = dialog.querySelector(
      'img[alt="Illustration for Offline Systems Architecture"]',
    ) as HTMLImageElement;
    expect(heroImg).not.toBeNull();
    expect(heroImg.getAttribute('src')).toBe(
      'https://cdn.example.com/hero-banner.jpg?w=1200',
    );
    heroImg.dispatchEvent(new Event('error'));
    flushSync();
    expect(
      dialog.querySelector(
        'img[alt="Illustration for Offline Systems Architecture"]',
      ),
    ).toBeNull();

    const diagramLink = dialog.querySelector(
      '#user-content-diagram-link',
    ) as HTMLAnchorElement;
    const dashboardLink = dialog.querySelector(
      '#user-content-dashboard-link',
    ) as HTMLAnchorElement;
    const docsLink = dialog.querySelector(
      '#user-content-docs-link',
    ) as HTMLAnchorElement;
    expect(diagramLink.getAttribute('data-image-link')).toBe('true');
    expect(dashboardLink.getAttribute('data-image-link')).toBe('true');
    expect(docsLink.getAttribute('data-image-link')).toBeNull();

    // 2. Modified clicks on data-image-link and primary clicks on standard links are preserved
    const ctrlClick = Object.assign(
      new MouseEvent('click', {
        bubbles: true,
        cancelable: true,
      }),
      {
        button: 0,
        ctrlKey: true,
        metaKey: false,
        shiftKey: false,
        altKey: false,
      },
    );
    diagramLink.dispatchEvent(ctrlClick);
    flushSync();
    expect(ctrlClick.defaultPrevented).toBe(false);
    expect(
      dialog.querySelector('[aria-label="Article image viewer"]'),
    ).toBeNull();

    const normalLinkClick = Object.assign(
      new MouseEvent('click', { bubbles: true, cancelable: true }),
      { button: 0 },
    );
    docsLink.dispatchEvent(normalLinkClick);
    flushSync();
    expect(normalLinkClick.defaultPrevented).toBe(false);
    expect(
      dialog.querySelector('[aria-label="Article image viewer"]'),
    ).toBeNull();

    // 3. Unmodified primary click on a[data-image-link="true"] opens in-place preview with fallbackSrc and retry guard
    diagramLink.focus();
    const previewClick = Object.assign(
      new MouseEvent('click', { bubbles: true, cancelable: true }),
      { button: 0 },
    );
    diagramLink.dispatchEvent(previewClick);
    flushSync();

    expect(previewClick.defaultPrevented).toBe(true);
    const previewModal = dialog.querySelector(
      '[aria-label="Article image viewer"]',
    ) as HTMLElement;
    expect(previewModal).not.toBeNull();
    expect(previewModal.textContent).toContain('Cluster topology caption');

    const isInert = (el: HTMLElement) =>
      Boolean((el as HTMLElement & { inert?: boolean }).inert) ||
      el.hasAttribute('inert');
    const headerForm = dialog.querySelector(
      'form[method="dialog"]',
    ) as HTMLElement;
    const articleWrapper = dialog.querySelector('#offline-article-title')
      ?.parentElement as HTMLElement;
    expect(isInert(headerForm)).toBe(true);
    expect(isInert(articleWrapper)).toBe(true);
    expect(isInert(previewModal)).toBe(false);

    await tick();
    const previewCloseBtn = previewModal.querySelector(
      'button[aria-label="Close image viewer"]',
    ) as HTMLButtonElement;
    expect(env.document.activeElement).toBe(previewCloseBtn);

    // Single-control Tab and Shift+Tab wrap strictly on Close image viewer
    const singleTab = new KeyboardEvent('keydown', {
      key: 'Tab',
      bubbles: true,
      cancelable: true,
    });
    env.document.dispatchEvent(singleTab);
    expect(singleTab.defaultPrevented).toBe(true);
    expect(env.document.activeElement).toBe(previewCloseBtn);

    const singleShiftTab = new KeyboardEvent('keydown', {
      key: 'Tab',
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    env.document.dispatchEvent(singleShiftTab);
    expect(singleShiftTab.defaultPrevented).toBe(true);
    expect(env.document.activeElement).toBe(previewCloseBtn);

    // Background speech and `[` outline shortcuts are suppressed while preview is open
    for (const shortcut of [
      { key: '[', shiftKey: false },
      { key: 'p', shiftKey: false },
      { key: 'P', shiftKey: true },
      { key: ',', shiftKey: false },
      { key: '.', shiftKey: false },
      { key: 'ArrowLeft', shiftKey: false },
      { key: 'ArrowRight', shiftKey: false },
    ]) {
      const ev = new KeyboardEvent('keydown', {
        ...shortcut,
        bubbles: true,
        cancelable: true,
      });
      dialog.dispatchEvent(ev);
      flushSync();
      expect(ev.defaultPrevented).toBe(false);
    }
    expect(dialog.querySelector('#cached-reader-outline-list')).toBeNull();
    expect(mockSynth.speak).not.toHaveBeenCalled();
    expect(env.document.activeElement).toBe(previewCloseBtn);

    const previewImg = previewModal.querySelector('img') as HTMLImageElement;
    expect(previewImg.getAttribute('src')).toBe(
      'https://cdn.example.com/diagram-full.png',
    );

    // First error falls back to inline cached image; second error does not retry-loop
    previewImg.dispatchEvent(new Event('error'));
    flushSync();
    expect(previewImg.getAttribute('src')).toBe(
      'https://cdn.example.com/diagram-cached.png',
    );
    previewImg.dispatchEvent(new Event('error'));
    flushSync();
    expect(previewImg.getAttribute('src')).toBe(
      'https://cdn.example.com/diagram-cached.png',
    );

    // 4. Escape dismisses only the image preview, removes inert, keeps cachedReader open, and restores focus to opener anchor
    const cancelEv = new Event('cancel', { cancelable: true });
    dialog.dispatchEvent(cancelEv);
    flushSync();

    expect(cancelEv.defaultPrevented).toBe(true);
    expect(
      dialog.querySelector('[aria-label="Article image viewer"]'),
    ).toBeNull();
    expect(isInert(headerForm)).toBe(false);
    expect(isInert(articleWrapper)).toBe(false);
    expect(dialog.close).not.toHaveBeenCalled();
    expect(dialog.hasAttribute('open')).toBe(true);
    expect(env.document.activeElement).toBe(diagramLink);

    // 5. Standalone image linking to a non-image page previews inline image, offers Open link action, and traps Tab/Shift+Tab between Close and Open link
    dashboardLink.focus();
    dashboardLink.dispatchEvent(
      Object.assign(
        new MouseEvent('click', { bubbles: true, cancelable: true }),
        { button: 0 },
      ),
    );
    flushSync();
    await tick();
    const nonImageModal = dialog.querySelector(
      '[aria-label="Article image viewer"]',
    ) as HTMLElement;
    expect(nonImageModal).not.toBeNull();
    expect(isInert(headerForm)).toBe(true);
    expect(isInert(articleWrapper)).toBe(true);
    expect(nonImageModal.querySelector('img')?.getAttribute('src')).toBe(
      'https://cdn.example.com/metrics-thumb.png',
    );
    const openExternalAnchor = Array.from(
      nonImageModal.querySelectorAll('a'),
    ).find((a) => a.textContent?.includes('Open link')) as HTMLAnchorElement;
    expect(openExternalAnchor?.getAttribute('href')).toBe(
      'https://example.com/interactive-metrics',
    );
    const nonImageCloseBtn = nonImageModal.querySelector(
      'button[aria-label="Close image viewer"]',
    ) as HTMLButtonElement;
    expect(env.document.activeElement).toBe(nonImageCloseBtn);

    const wrapBackEv = new KeyboardEvent('keydown', {
      key: 'Tab',
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    env.document.dispatchEvent(wrapBackEv);
    expect(wrapBackEv.defaultPrevented).toBe(true);
    expect(env.document.activeElement).toBe(openExternalAnchor);

    const wrapForwardEv = new KeyboardEvent('keydown', {
      key: 'Tab',
      bubbles: true,
      cancelable: true,
    });
    env.document.dispatchEvent(wrapForwardEv);
    expect(wrapForwardEv.defaultPrevented).toBe(true);
    expect(env.document.activeElement).toBe(nonImageCloseBtn);

    // Dismiss via Escape keydown inside preview dialog
    nonImageModal.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      }),
    );
    flushSync();
    expect(
      dialog.querySelector('[aria-label="Article image viewer"]'),
    ).toBeNull();
    expect(isInert(headerForm)).toBe(false);
    expect(isInert(articleWrapper)).toBe(false);
    expect(dialog.hasAttribute('open')).toBe(true);
    expect(env.document.activeElement).toBe(dashboardLink);

    // Outline shortcut resumes working once image preview closes
    const outlineAfterCloseEv = new KeyboardEvent('keydown', {
      key: '[',
      bubbles: true,
      cancelable: true,
    });
    dialog.dispatchEvent(outlineAfterCloseEv);
    flushSync();
    expect(outlineAfterCloseEv.defaultPrevented).toBe(true);
    expect(dialog.querySelector('#cached-reader-outline-list')).not.toBeNull();

    // 6. Canonical hero deduplication suppresses duplicate hero banner when image_url matches first body image
    await openCachedArticle!({
      id: 'cached-img-dup',
      title: 'Deduplicated Cached Hero',
      url: 'https://example.com/posts/deduped',
      image_url: 'https://cdn.example.com/lead.jpg?w=600&fit=crop',
      content:
        '<p><img src="https://cdn.example.com/lead.jpg?w=1600" alt="Lead inline"></p>',
      summary: '',
      read: true,
      saved: true,
      hidden: false,
      thumbs_down: false,
    });
    flushSync();

    expect(
      dialog.querySelector(
        'img[alt="Illustration for Deduplicated Cached Hero"]',
      ),
    ).toBeNull();
    expect(dialog.querySelector('img[alt="Lead inline"]')).not.toBeNull();
  });

  it('extracts embedded URL credentials during /feeds/[id] multi-stream discovery, forwards origin_url and fallback credentials on confirmation, and clears them on Change URL', async () => {
    pageState.page.url = new URL('http://localhost/feeds/feed-embed');
    const embeddedUser = 'editor-user';
    const embeddedPass = ['editor', 'secret'].join('-');
    const embeddedCreds = [embeddedUser, embeddedPass].join(':');

    csrfMocks.fetchWithCsrf
      // 1st discovery with embedded URL credentials -> returns 2 candidates
      .mockResolvedValueOnce(
        Response.json({
          candidates: [
            makePreviewCandidate({
              url: 'https://private-hub.example.com/members.xml',
              title: 'Members Stream',
            }),
            makePreviewCandidate({
              url: 'https://cdn-public.example.com/public.atom',
              title: 'Public Mirror',
            }),
          ],
        }),
      )
      // After Change URL -> 2nd discovery without embedded credentials
      .mockResolvedValueOnce(
        Response.json({
          candidates: [
            makePreviewCandidate({
              url: 'https://open-hub.example.com/news.xml',
              title: 'Open News',
            }),
            makePreviewCandidate({
              url: 'https://open-hub.example.com/dev.atom',
              title: 'Open Dev',
            }),
          ],
        }),
      )
      // Confirming candidate from 2nd discovery (must NOT leak 1st discovery's fallback credentials)
      .mockResolvedValueOnce(
        Response.json({
          feed: {
            id: 'feed-embed',
            url: 'https://open-hub.example.com/news.xml',
            title: 'Open News',
            category: 'Tech',
            enabled: 1,
            error_count: 0,
            use_proxy: 0,
            fetch_full_text: 0,
            css_selector: '',
          },
        }),
      )
      // Re-open settings -> 3rd discovery with embedded credentials and immediate confirmation
      .mockResolvedValueOnce(
        Response.json({
          candidates: [
            makePreviewCandidate({
              url: 'https://private-hub.example.com/members.xml',
              title: 'Members Stream',
            }),
            makePreviewCandidate({
              url: 'https://cdn-public.example.com/public.atom',
              title: 'Public Mirror',
            }),
          ],
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          feed: {
            id: 'feed-embed',
            url: 'https://private-hub.example.com/members.xml',
            title: 'Members Stream',
            category: 'Tech',
            enabled: 1,
            error_count: 0,
            use_proxy: 0,
            fetch_full_text: 0,
            css_selector: '',
            auth_username: embeddedUser,
            has_auth_password: true,
          },
        }),
      );

    mounted = mount(FeedDetailPage, {
      target: env.container,
      props: {
        data: {
          articles: [],
          feed: {
            id: 'feed-embed',
            url: 'https://initial.example.com/rss.xml',
            title: 'Initial Feed',
            category: 'Tech',
            enabled: true,
            error_count: 0,
            use_proxy: 0,
            fetch_full_text: 0,
            css_selector: '',
          },
          feedId: 'feed-embed',
          page: 1,
          totalPages: 1,
          proxyAvailable: true,
        },
      },
    });
    flushSync();

    const settingsBtn = env.container.querySelector(
      'button[aria-label="Settings"]',
    ) as HTMLButtonElement;
    settingsBtn.click();
    flushSync();

    const getUrlInput = () =>
      Array.from(
        env.container.querySelectorAll<HTMLInputElement>('input[type="text"]'),
      ).find((el) => el.getAttribute('inputmode') === 'url')!;

    setInputValue(
      getUrlInput(),
      `https://${embeddedCreds}@private-hub.example.com/directory`,
    );
    flushSync();

    const clickButtonWithText = (label: string) => {
      const btn = Array.from(
        env.container.querySelectorAll<HTMLButtonElement>('button'),
      ).find((el) => el.textContent?.includes(label))!;
      expect(btn).toBeTruthy();
      btn.click();
    };

    clickButtonWithText('Save Changes');

    await vi.waitFor(() => {
      flushSync();
      expect(
        env.container.querySelectorAll('input[type="radio"]'),
      ).toHaveLength(2);
    });
    await tick();
    flushSync();

    // Picker header displays redacted submittedDiscoveryUrl without leaking embedded user/password
    expect(env.container.textContent).toContain(
      'Choose a stream from https://private-hub.example.com/directory',
    );
    expect(env.container.textContent).not.toContain(embeddedUser);
    expect(env.container.textContent).not.toContain(embeddedPass);

    // Clicking Change URL resets candidate selection, submittedDiscoveryUrl, and fallback credentials
    clickButtonWithText('Change URL');
    await tick();
    flushSync();
    expect(env.container.querySelectorAll('input[type="radio"]')).toHaveLength(
      0,
    );

    setInputValue(getUrlInput(), 'https://open-hub.example.com/');
    flushSync();
    clickButtonWithText('Save Changes');

    await vi.waitFor(() => {
      flushSync();
      expect(
        env.container.querySelectorAll('input[type="radio"]'),
      ).toHaveLength(2);
    });
    await tick();
    flushSync();

    clickButtonWithText('Confirm & Save Changes');
    await vi.waitFor(() => {
      flushSync();
      expect(csrfMocks.fetchWithCsrf).toHaveBeenCalledTimes(3);
      expect(getUrlInput()).toBeTruthy();
    });
    await tick();
    flushSync();

    const [, cleanConfirmInit] = csrfMocks.fetchWithCsrf.mock.calls[2] as [
      string,
      RequestInit,
    ];
    const cleanConfirmPayload = JSON.parse(
      String(cleanConfirmInit.body),
    ) as Record<string, unknown>;
    expect(cleanConfirmPayload).toMatchObject({
      url: 'https://open-hub.example.com/news.xml',
      discover: false,
      origin_url: 'https://open-hub.example.com/',
    });
    expect(cleanConfirmPayload.auth_username).toBeUndefined();
    expect(cleanConfirmPayload.auth_password).toBeUndefined();

    // Discover with embedded URL credentials and confirm: forwards clean origin_url + fallback credentials
    setInputValue(
      getUrlInput(),
      `https://${embeddedCreds}@private-hub.example.com/directory`,
    );
    flushSync();
    clickButtonWithText('Save Changes');

    await vi.waitFor(() => {
      flushSync();
      expect(
        env.container.querySelectorAll('input[type="radio"]'),
      ).toHaveLength(2);
    });
    await tick();
    flushSync();

    clickButtonWithText('Confirm & Save Changes');
    await vi.waitFor(() => {
      expect(csrfMocks.fetchWithCsrf).toHaveBeenCalledTimes(5);
    });

    const [, authConfirmInit] = csrfMocks.fetchWithCsrf.mock.calls[4] as [
      string,
      RequestInit,
    ];
    expect(JSON.parse(String(authConfirmInit.body))).toMatchObject({
      url: 'https://private-hub.example.com/members.xml',
      discover: false,
      origin_url: 'https://private-hub.example.com',
      auth_username: embeddedUser,
      auth_password: embeddedPass,
      candidateTitle: 'Members Stream',
    });
  });

  it('resets cachedReader scrollTop across neighbors and close, advances or closes on Hide, restores origin from /articles, and stacks toasts above >=44px footer controls', async () => {
    let openCachedArticle:
      | ((
          article: Record<string, unknown>,
          options?: { origin?: string | null },
        ) => Promise<void>)
      | undefined;

    const children = createRawSnippet(() => ({
      render: () => '<div id="cached-list-probe">List</div>',
      setup: () => {
        openCachedArticle = getContext('openCachedArticle');
      },
    }));

    const cachedOne = {
      id: 'c-1',
      title: 'Cached First Story',
      url: 'https://example.com/c-1',
      content: '<p>First cached body</p>',
      summary: 'First summary',
      read: false,
      saved: false,
      hidden: false,
      thumbs_down: false,
    };
    const cachedTwo = {
      id: 'c-2',
      title: 'Cached Second Story',
      url: 'https://example.com/c-2',
      content: '<p>Second cached body</p>',
      summary: 'Second summary',
      read: false,
      saved: false,
      hidden: false,
      thumbs_down: false,
    };

    const cachedStore = [cachedOne, cachedTwo];
    offlineMocks.getCachedArticles.mockImplementation(async () =>
      cachedStore.map((entry) => ({ ...entry })),
    );
    offlineMocks.applyMutationToArticle.mockImplementation(
      (article: Record<string, unknown>, type?: string) => {
        if (type === 'open') {
          return { ...article, read: true };
        }
        if (type === 'hide') {
          return { ...article, hidden: true, hide_reason: 'manual_hide' };
        }
        return { ...article };
      },
    );

    const storageMap = new Map<string, string>();
    const sessionStorageMock = {
      getItem: (key: string) => storageMap.get(key) ?? null,
      setItem: (key: string, val: string) => {
        storageMap.set(key, String(val));
      },
      removeItem: (key: string) => {
        storageMap.delete(key);
      },
      clear: () => storageMap.clear(),
    };
    Object.defineProperty(globalThis, 'sessionStorage', {
      configurable: true,
      writable: true,
      value: sessionStorageMock,
    });
    Object.defineProperty(env.window, 'sessionStorage', {
      configurable: true,
      writable: true,
      value: sessionStorageMock,
    });
    sessionStorageMock.setItem(
      'feed-me-maybe:reader-queue',
      JSON.stringify({
        ids: ['c-1', 'c-2'],
        source: '/inbox',
        scope: 'admin',
        updatedAt: Date.now(),
      }),
    );

    pageState.page.url = new URL('http://localhost/inbox');
    pageState.page.route = { id: '/inbox' };
    const layoutData = {
      sessionId: 'sess-1',
      userId: 'admin',
      feeds: [],
      pinnedSearches: [],
      totalFeeds: 1,
      pausedFeeds: 0,
      feedCategories: ['Tech'],
      globalSettings: { articleOpenMode: 'app' as const, hideOnOpen: false },
    };
    pageState.page.data = layoutData;

    mounted = mount(Layout, {
      target: env.container,
      props: {
        children,
        data: layoutData,
      },
    });
    flushSync();

    const dialog = env.container.querySelector('dialog') as HTMLDialogElement;
    Object.defineProperty(dialog, 'open', {
      configurable: true,
      get: () => dialog.hasAttribute('open'),
    });
    dialog.showModal = vi.fn(() => {
      dialog.setAttribute('open', '');
    });
    dialog.close = vi.fn(() => {
      dialog.removeAttribute('open');
      dialog.dispatchEvent(new Event('close'));
    });

    await openCachedArticle!(cachedOne, { origin: '/inbox' });
    await tick();
    flushSync();

    expect(dialog.querySelector('#offline-article-title')?.textContent).toBe(
      'Cached First Story',
    );

    // Every header and footer interactive control inside cachedReader has min-h-11 (>=44px)
    const controls = Array.from(
      dialog.querySelectorAll<HTMLElement>(
        'form button, [aria-label="Offline article actions"] button, [aria-label="Offline article actions"] a',
      ),
    );
    expect(controls.length).toBeGreaterThanOrEqual(7);
    for (const control of controls) {
      expect(control.className).toContain('min-h-11');
    }

    // Scroll down to 450px, then step Next -> resets scrollTop to 0 and records open on c-2
    dialog.scrollTop = 450;
    const nextBtn = Array.from(
      dialog.querySelectorAll<HTMLButtonElement>('form button'),
    ).find((btn) => btn.textContent?.includes('Next'))!;
    nextBtn.click();
    await vi.waitFor(() => {
      flushSync();
      expect(dialog.querySelector('#offline-article-title')?.textContent).toBe(
        'Cached Second Story',
      );
    });
    expect(dialog.scrollTop).toBe(0);
    expect(offlineMocks.enqueueOfflineMutation).toHaveBeenCalledWith(
      'admin',
      expect.objectContaining({ articleId: 'c-2', type: 'open' }),
    );

    // Step back to c-1, scroll to 320px, and click Hide -> advances to c-2 at scrollTop 0 and stacks toast above footer actions
    const prevBtn = Array.from(
      dialog.querySelectorAll<HTMLButtonElement>('form button'),
    ).find((btn) => btn.textContent?.includes('Previous'))!;
    prevBtn.click();
    await vi.waitFor(() => {
      flushSync();
      expect(dialog.querySelector('#offline-article-title')?.textContent).toBe(
        'Cached First Story',
      );
    });

    dialog.scrollTop = 320;
    const hideBtn = Array.from(
      dialog.querySelectorAll<HTMLButtonElement>(
        '[aria-label="Offline article actions"] button',
      ),
    ).find((btn) => btn.textContent?.trim() === 'Hide')!;
    hideBtn.click();

    await vi.waitFor(() => {
      flushSync();
      expect(dialog.querySelector('#offline-article-title')?.textContent).toBe(
        'Cached Second Story',
      );
    });
    expect(dialog.scrollTop).toBe(0);

    const dialogToastStack = dialog.querySelector(
      '.app-toasts',
    ) as HTMLElement | null;
    const footerActions = dialog.querySelector(
      '[aria-label="Offline article actions"]',
    ) as HTMLElement | null;
    expect(dialogToastStack).not.toBeNull();
    expect(footerActions).not.toBeNull();
    expect(dialogToastStack?.parentElement).toBe(footerActions?.parentElement);
    expect(dialogToastStack?.nextElementSibling).toBe(footerActions);

    // Hiding the final remaining item while on an /articles/[id] route closes cachedReader, resets scrollTop, and navigates to origin
    pageState.page.url = new URL('http://localhost/articles/c-1?from=%2Finbox');
    pageState.page.route = { id: '/articles/[id]' };
    dialog.scrollTop = 280;

    const finalHideBtn = Array.from(
      dialog.querySelectorAll<HTMLButtonElement>(
        '[aria-label="Offline article actions"] button',
      ),
    ).find((btn) => btn.textContent?.trim() === 'Hide')!;
    finalHideBtn.click();

    await vi.waitFor(() => {
      flushSync();
      expect(dialog.open).toBe(false);
    });
    expect(dialog.scrollTop).toBe(0);
    expect(navMocks.goto).toHaveBeenCalledWith('/inbox', { replace: true });
  });

  it('keeps keyboard focus on cachedReader queue aria-disabled boundaries, SpinnerButton footer actions during cachedActionPending, and valid fallback controls when Hide advances or closes', async () => {
    let openCachedArticle:
      | ((
          article: Record<string, unknown>,
          options?: { origin?: string | null },
        ) => Promise<void>)
      | undefined;

    const children = createRawSnippet(() => ({
      render: () =>
        '<div id="cached-list-probe"><button id="cached-opener-btn" type="button">Open story</button></div>',
      setup: () => {
        openCachedArticle = getContext('openCachedArticle');
      },
    }));

    const cachedOne = {
      id: 'q-1',
      title: 'Queue First Story',
      url: 'https://example.com/q-1',
      content: '<p>First queue body</p>',
      summary: 'First summary',
      read: false,
      saved: false,
      hidden: false,
      thumbs_down: false,
    };
    const cachedTwo = {
      id: 'q-2',
      title: 'Queue Second Story',
      url: 'https://example.com/q-2',
      content: '<p>Second queue body</p>',
      summary: 'Second summary',
      read: false,
      saved: false,
      hidden: false,
      thumbs_down: false,
    };

    offlineMocks.getCachedArticles.mockImplementation(async () => [
      { ...cachedOne },
      { ...cachedTwo },
    ]);
    offlineMocks.applyMutationToArticle.mockImplementation(
      (article: Record<string, unknown>, type?: string) => {
        if (type === 'open' || type === 'read') {
          return { ...article, read: true };
        }
        if (type === 'save') {
          return { ...article, saved: true };
        }
        if (type === 'hide') {
          return { ...article, hidden: true, hide_reason: 'manual_hide' };
        }
        return { ...article };
      },
    );

    const storageMap = new Map<string, string>();
    const sessionStorageMock = {
      getItem: (key: string) => storageMap.get(key) ?? null,
      setItem: (key: string, val: string) => {
        storageMap.set(key, String(val));
      },
      removeItem: (key: string) => {
        storageMap.delete(key);
      },
      clear: () => storageMap.clear(),
    };
    Object.defineProperty(globalThis, 'sessionStorage', {
      configurable: true,
      writable: true,
      value: sessionStorageMock,
    });
    Object.defineProperty(env.window, 'sessionStorage', {
      configurable: true,
      writable: true,
      value: sessionStorageMock,
    });
    sessionStorageMock.setItem(
      'feed-me-maybe:reader-queue',
      JSON.stringify({
        ids: ['q-1', 'q-2'],
        source: '/saved',
        scope: 'admin',
        updatedAt: Date.now(),
      }),
    );

    pageState.page.url = new URL('http://localhost/saved');
    pageState.page.route = { id: '/saved' };
    const layoutData = {
      sessionId: 'sess-1',
      userId: 'admin',
      feeds: [],
      pinnedSearches: [],
      totalFeeds: 1,
      pausedFeeds: 0,
      feedCategories: ['Tech'],
      globalSettings: { articleOpenMode: 'app' as const, hideOnOpen: false },
    };
    pageState.page.data = layoutData;

    mounted = mount(Layout, {
      target: env.container,
      props: {
        children,
        data: layoutData,
      },
    });
    flushSync();

    const openerBtn =
      env.container.querySelector<HTMLButtonElement>('#cached-opener-btn')!;
    openerBtn.focus();

    const dialog = env.container.querySelector('dialog') as HTMLDialogElement;
    Object.defineProperty(dialog, 'open', {
      configurable: true,
      get: () => dialog.hasAttribute('open'),
    });
    dialog.showModal = vi.fn(() => {
      dialog.setAttribute('open', '');
    });
    dialog.close = vi.fn(() => {
      dialog.removeAttribute('open');
      dialog.dispatchEvent(new Event('close'));
    });

    await openCachedArticle!(cachedOne, { origin: '/saved' });
    await tick();
    flushSync();

    // 1. Queue Previous is aria-disabled="true" at first item, blocks click/Enter/Space, retains focus
    const getHeaderButton = (label: string) =>
      Array.from(
        dialog.querySelectorAll<HTMLButtonElement>('form button'),
      ).find((btn) => btn.textContent?.trim() === label);

    const prevBtn = getHeaderButton('Previous')!;
    const nextBtn = getHeaderButton('Next')!;
    const closeBtn = getHeaderButton('Close')!;

    expect(prevBtn.disabled).toBe(false);
    expect(prevBtn.getAttribute('aria-disabled')).toBe('true');
    expect(nextBtn.disabled).toBe(false);
    expect(nextBtn.getAttribute('aria-disabled')).toBe('false');

    prevBtn.focus();
    const prevClickEv = new MouseEvent('click', {
      bubbles: true,
      cancelable: true,
    });
    prevBtn.dispatchEvent(prevClickEv);
    expect(prevClickEv.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(prevBtn);

    const prevEnterEv = new KeyboardEvent('keydown', {
      key: 'Enter',
      bubbles: true,
      cancelable: true,
    });
    prevBtn.dispatchEvent(prevEnterEv);
    expect(prevEnterEv.defaultPrevented).toBe(true);

    // 2. Step Next to final item -> Next becomes aria-disabled="true" and retains focus
    nextBtn.focus();
    nextBtn.click();
    await vi.waitFor(() => {
      flushSync();
      expect(dialog.querySelector('#offline-article-title')?.textContent).toBe(
        'Queue Second Story',
      );
    });
    await tick();
    flushSync();

    expect(nextBtn.disabled).toBe(false);
    expect(nextBtn.getAttribute('aria-disabled')).toBe('true');
    expect(document.activeElement).toBe(nextBtn);

    // 3. Activate Save SpinnerButton while enqueueOfflineMutation is still pending (e.g. replay holds outbox lock)
    // -> shows busy state without mutating UI or showing confirmation toast until persistence resolves, and retains focus
    const step3OfflineUpdates: Array<Record<string, unknown>> = [];
    const onStep3OfflineUpdate = (event: Event) => {
      step3OfflineUpdates.push(
        (event as CustomEvent<Record<string, unknown>>).detail,
      );
    };
    env.window.addEventListener(
      'feed-me-maybe:offline-article-updated',
      onStep3OfflineUpdate,
    );

    let resolveMutation!: () => void;
    offlineMocks.enqueueOfflineMutation.mockImplementationOnce(
      () =>
        new Promise<undefined>((resolve) => {
          resolveMutation = () => resolve(undefined);
        }),
    );

    const saveBtn = Array.from(
      dialog.querySelectorAll<HTMLButtonElement>(
        '[aria-label="Offline article actions"] button',
      ),
    ).find((btn) => btn.textContent?.trim() === 'Save')!;

    saveBtn.focus();
    saveBtn.click();
    flushSync();

    expect(saveBtn.disabled).toBe(false);
    expect(saveBtn.getAttribute('aria-busy')).toBe('true');
    expect(saveBtn.getAttribute('aria-disabled')).toBe('true');
    expect(saveBtn.textContent?.trim()).toBe('Save');
    expect(dialog.textContent).not.toContain('Action queued for sync');
    expect(step3OfflineUpdates).toHaveLength(0);
    expect(document.activeElement).toBe(saveBtn);

    // Subsequent action clicks are ignored while the pending write holds cachedActionPending
    const readToggleBtn = Array.from(
      dialog.querySelectorAll<HTMLButtonElement>(
        '[aria-label="Offline article actions"] button',
      ),
    ).find((btn) => btn.textContent?.trim().startsWith('Mark'))!;
    const callsBeforeBlockedClick =
      offlineMocks.enqueueOfflineMutation.mock.calls.length;
    readToggleBtn.click();
    flushSync();
    expect(offlineMocks.enqueueOfflineMutation).toHaveBeenCalledTimes(
      callsBeforeBlockedClick,
    );

    resolveMutation();
    await vi.waitFor(() => {
      flushSync();
      expect(saveBtn.getAttribute('aria-busy')).toBe('false');
      expect(saveBtn.getAttribute('aria-disabled')).toBe('false');
      expect(saveBtn.textContent?.trim()).toBe('Unsave');
      expect(dialog.textContent).toContain('Action queued for sync');
    });
    expect(step3OfflineUpdates).toHaveLength(1);
    expect(step3OfflineUpdates[0]).toMatchObject({ id: 'q-2', saved: true });
    await tick();
    expect(document.activeElement).toBe(saveBtn);
    env.window.removeEventListener(
      'feed-me-maybe:offline-article-updated',
      onStep3OfflineUpdate,
    );

    // 4. Step back to first item, then Hide -> advances to second item and keeps focus inside dialog
    prevBtn.focus();
    prevBtn.click();
    await vi.waitFor(() => {
      flushSync();
      expect(dialog.querySelector('#offline-article-title')?.textContent).toBe(
        'Queue First Story',
      );
    });
    await tick();

    const hideBtn = Array.from(
      dialog.querySelectorAll<HTMLButtonElement>(
        '[aria-label="Offline article actions"] button',
      ),
    ).find((btn) => btn.textContent?.trim() === 'Hide')!;
    hideBtn.focus();
    hideBtn.click();
    await vi.waitFor(() => {
      flushSync();
      expect(dialog.querySelector('#offline-article-title')?.textContent).toBe(
        'Queue Second Story',
      );
    });
    await tick();
    expect(dialog.contains(document.activeElement)).toBe(true);
    expect(document.activeElement).not.toBe(document.body);

    // 5. Hide the final item -> dialog closes and restores focus to opener (never BODY)
    hideBtn.focus();
    hideBtn.click();
    await vi.waitFor(() => {
      flushSync();
      expect(dialog.open).toBe(false);
    });
    await tick();
    expect(document.activeElement).toBe(openerBtn);
    expect(document.activeElement).not.toBe(document.body);

    // 6. Queue navigation that empties the queue bar restores focus to Close
    sessionStorageMock.setItem(
      'feed-me-maybe:reader-queue',
      JSON.stringify({
        ids: ['q-1', 'q-2'],
        source: '/saved',
        scope: 'admin',
        updatedAt: Date.now(),
      }),
    );
    await openCachedArticle!(cachedOne, { origin: '/saved' });
    await tick();
    flushSync();

    const freshNextBtn = getHeaderButton('Next')!;
    freshNextBtn.focus();
    // Simulate queue clearing while navigating to q-2 so the queue bar unmounts on arrival
    sessionStorageMock.removeItem('feed-me-maybe:reader-queue');
    freshNextBtn.click();
    await vi.waitFor(() => {
      flushSync();
      expect(dialog.querySelector('#offline-article-title')?.textContent).toBe(
        'Queue Second Story',
      );
    });
    await tick();
    expect(getHeaderButton('Next')).toBeUndefined();
    expect(document.activeElement).toBe(closeBtn);
  });

  it('preserves active sort on Browse sources feed links, g a, and brand link', async () => {
    const Layout = (await import('./+layout.svelte')).default;
    const children = createRawSnippet(() => ({
      render: () => '<div data-testid="child">Stream</div>',
    }));

    pageState.page.url = new URL('http://localhost/?sort=newest');
    pageState.page.route = { id: '/' };
    pageState.page.data = {
      userId: 'admin',
      feedCategories: ['Tech'],
    };

    mounted = mount(Layout, {
      target: env.container,
      props: {
        children,
        data: {
          sessionId: 'sess-1',
          userId: 'admin',
          feeds: [
            {
              id: 'feed-tech',
              title: 'Tech Dispatch',
              icon_url: null,
              category: '',
              unread_count: 4,
              url: 'https://example.com/feed-tech.xml',
              enabled: 1,
              poll_suspended_reason: null,
              last_http_status: null,
              redirected_from_url: null,
              error_count: 0,
              last_fetch_status: null,
              last_fetch_at: null,
              last_error: null,
              saved_count: 0,
              visible_count: 4,
            },
          ],
          pinnedSearches: [],
          totalFeeds: 1,
          pausedFeeds: 0,
          feedCategories: ['Tech'],
          globalSettings: {
            articleOpenMode: 'app',
            hideOnOpen: true,
            defaultArticleSort: 'ranked',
            defaultFeedFilter: 'all',
          },
        },
      },
    });
    flushSync();

    const feedAnchor = Array.from(
      env.container.querySelectorAll<HTMLAnchorElement>('a'),
    ).find((a) => a.textContent?.includes('Tech Dispatch'));
    expect(feedAnchor).toBeTruthy();
    expect(feedAnchor?.getAttribute('href')).toBe(
      '/feeds/feed-tech?sort=newest',
    );

    const brandAnchor = Array.from(
      env.container.querySelectorAll<HTMLAnchorElement>('aside a'),
    ).find((a) =>
      a.textContent?.replace(/\s+/g, ' ').includes('Feed Me Maybe'),
    );
    expect(brandAnchor?.getAttribute('href')).toBe('/?sort=newest');

    // Switch to non-stream /saved route and verify g -> a preserves active session sort
    pageState.page.url = new URL('http://localhost/saved');
    pageState.page.route = { id: '/saved' };

    env.document.body.dispatchEvent(
      new env.window.KeyboardEvent('keydown', { key: 'g', bubbles: true }),
    );
    env.document.body.dispatchEvent(
      new env.window.KeyboardEvent('keydown', { key: 'a', bubbles: true }),
    );
    expect(navMocks.goto).toHaveBeenLastCalledWith('/?sort=newest');
  });

  it('keeps /onboarding chromeless across both setup steps even after setupComplete flips true and reconciles addedFeeds reactively', async () => {
    pageState.page.url = new URL('http://localhost/onboarding');
    pageState.page.route = { id: '/onboarding' };
    pageState.page.data = {
      sessionId: 'sess-1',
      setupComplete: false,
      userId: 'admin',
      feeds: [],
      feedCategories: [],
    };
    offlineMocks.installOfflineSync.mockClear();

    const eventSourceUrls: string[] = [];
    class FakeEventSource {
      url: string;
      close = vi.fn();
      addEventListener = vi.fn();
      constructor(url: string) {
        this.url = url;
        eventSourceUrls.push(url);
      }
    }
    vi.stubGlobal('EventSource', FakeEventSource);

    let childInstance: Record<string, unknown> | null = null;
    const children = createRawSnippet(() => ({
      render: () => '<div id="onboarding-slot"></div>',
      setup: (target) => {
        childInstance = mount(OnboardingPage, { target });
        return () => {
          if (childInstance) {
            void unmount(childInstance);
            childInstance = null;
          }
        };
      },
    }));

    const layoutProps = new SvelteMap<string, unknown>([
      [
        'data',
        {
          sessionId: 'sess-1',
          setupComplete: false,
          userId: 'admin',
          feeds: [],
          pinnedSearches: [],
          totalFeeds: 0,
          pausedFeeds: 0,
          feedCategories: [],
          globalSettings: { articleOpenMode: 'app', hideOnOpen: false },
        },
      ],
    ]);

    mounted = mount(Layout, {
      target: env.container,
      props: {
        children,
        get data() {
          return layoutProps.get('data') as never;
        },
      },
    });
    flushSync();
    await tick();

    expect(env.document.getElementById('app-sidebar')).toBeNull();
    expect(env.container.querySelector('.mobile-core-nav')).toBeNull();
    expect(env.document.getElementById('add-feed-title')).toBeNull();
    expect(eventSourceUrls).toHaveLength(0);
    expect(offlineMocks.installOfflineSync).not.toHaveBeenCalled();

    // Global shell shortcuts remain inert on /onboarding
    env.document.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'k',
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    flushSync();
    expect(env.container.querySelector('[role="dialog"]')).toBeNull();

    // Server load updates page.data.feeds and flips setupComplete to true while still on /onboarding
    pageState.page.data = {
      sessionId: 'sess-1',
      setupComplete: true,
      userId: 'admin',
      feeds: [
        {
          id: 'f-synced-1',
          title: 'Server Synced Feed',
          url: 'https://synced.example.com/rss.xml',
          category: 'Systems',
        },
      ],
      feedCategories: ['Systems'],
    };
    layoutProps.set('data', {
      sessionId: 'sess-1',
      setupComplete: true,
      userId: 'admin',
      feeds: [
        {
          id: 'f-synced-1',
          title: 'Server Synced Feed',
          icon_url: null,
          category: 'Systems',
          unread_count: 3,
        },
      ],
      pinnedSearches: [],
      totalFeeds: 1,
      pausedFeeds: 0,
      feedCategories: ['Systems'],
      globalSettings: { articleOpenMode: 'app', hideOnOpen: false },
    });
    flushSync();
    await tick();
    flushSync();

    // Reactive addedFeeds reconciliation updates Step 1 pills while keeping /onboarding chromeless
    expect(env.container.textContent).toContain('Added feeds (1)');
    expect(env.container.textContent).toContain('Server Synced Feed');
    expect(env.document.getElementById('app-sidebar')).toBeNull();
    expect(env.container.querySelector('.mobile-core-nav')).toBeNull();
    expect(eventSourceUrls).toHaveLength(0);

    // Advance to Step 2 and verify shell remains unmounted
    const continueBtn = Array.from(
      env.container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((btn) => btn.textContent?.trim().startsWith('Continue'))!;
    continueBtn.click();
    await tick();
    flushSync();

    expect(env.container.textContent).toContain('Step 2 of 2');
    expect(env.document.getElementById('app-sidebar')).toBeNull();
    expect(env.container.querySelector('.mobile-core-nav')).toBeNull();
    expect(eventSourceUrls).toHaveLength(0);
  });

  it('stops probeAuthOrReconnect without scheduling SSE reconnects or session-expired toasts on HTTP 409', async () => {
    vi.useFakeTimers();
    try {
      const instances: Array<{
        url: string;
        close: Mock<(...args: any[]) => any>;
        onerror: (() => void) | null;
      }> = [];
      class FakeEventSource {
        url: string;
        close = vi.fn();
        onopen: (() => void) | null = null;
        onerror: (() => void) | null = null;
        addEventListener = vi.fn();
        constructor(url: string) {
          this.url = url;
          instances.push(this);
        }
      }
      Object.defineProperty(env.document, 'visibilityState', {
        configurable: true,
        value: 'visible',
      });
      vi.stubGlobal('EventSource', FakeEventSource);
      const fetchSpy = vi.fn(
        async () =>
          new Response(JSON.stringify({ error: 'Onboarding setup required' }), {
            status: 409,
            headers: {
              'Content-Type': 'application/json',
              'Cache-Control': 'no-store',
            },
          }),
      );
      vi.stubGlobal('fetch', fetchSpy);

      const children = createRawSnippet(() => ({
        render: () => '<div>Reader</div>',
      }));

      mounted = mount(Layout, {
        target: env.container,
        props: {
          children,
          data: {
            sessionId: 'sess-1',
            setupComplete: true,
            userId: 'admin',
            feeds: [],
            pinnedSearches: [],
            totalFeeds: 0,
            pausedFeeds: 0,
            feedCategories: [],
            globalSettings: { articleOpenMode: 'app', hideOnOpen: false },
          },
        },
      });
      flushSync();

      expect(instances).toHaveLength(1);
      instances[0]!.onerror?.();
      await vi.waitFor(() => {
        expect(fetchSpy).toHaveBeenCalledWith(
          '/api/events',
          expect.objectContaining({ method: 'HEAD' }),
        );
      });
      await Promise.resolve();
      await Promise.resolve();

      // Advance well past exponential backoff window: no second EventSource is opened and no expiry toast is shown
      await vi.advanceTimersByTimeAsync(65_000);
      expect(instances).toHaveLength(1);
      expect(getToasts()).toHaveLength(0);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it('shows plain proxy-unavailable copy in feed settings and mounts compact FeedSubscriptionForm in onboarding and Add New Feed modal', async () => {
    // 1. Feed settings page with proxyAvailable: false shows plain copy without PROXY_BASE_URL
    pageState.page.url = new URL('http://localhost/feeds/feed-1');
    mounted = mount(FeedDetailPage, {
      target: env.container,
      props: {
        data: {
          articles: [],
          feed: {
            id: 'feed-1',
            url: 'https://example.com/rss.xml',
            title: 'Example Stream',
            category: 'Tech',
            enabled: true,
            error_count: 0,
            use_proxy: 0,
            fetch_full_text: 0,
            css_selector: '',
          },
          feedId: 'feed-1',
          page: 1,
          totalPages: 1,
          proxyAvailable: false,
        },
      },
    });
    flushSync();

    const settingsBtn = env.container.querySelector(
      'button[aria-label="Settings"]',
    ) as HTMLButtonElement;
    settingsBtn.click();
    flushSync();

    expect(env.container.textContent).toContain(
      'Proxy fetching is not enabled on this server.',
    );
    expect(env.container.textContent).not.toContain('PROXY_BASE_URL');

    await unmount(mounted);
    mounted = null;

    // 2. Onboarding Step 1 mounts compact FeedSubscriptionForm with collapsed Advanced options and collapsed Import from URL
    pageState.page.url = new URL('http://localhost/onboarding');
    pageState.page.data = {
      userId: 'admin',
      feedCategories: ['Tech'],
      proxyAvailable: false,
    };
    mounted = mount(OnboardingPage, {
      target: env.container,
    });
    flushSync();

    const onboardingAdvancedToggle = env.document.getElementById(
      'onboarding-feed-advanced-toggle',
    ) as HTMLButtonElement;
    expect(onboardingAdvancedToggle).toBeTruthy();
    expect(onboardingAdvancedToggle.getAttribute('aria-expanded')).toBe(
      'false',
    );
    expect(env.document.getElementById('onboarding-feed-title')).toBeNull();
    expect(
      env.document.getElementById('onboarding-remote-opml-url'),
    ).toBeNull();
    expect(env.container.textContent).not.toContain('PROXY_BASE_URL');

    await unmount(mounted);
    mounted = null;

    // 3. Add New Feed modal mounts compact FeedSubscriptionForm with collapsed Advanced options
    const originalEventSource = globalThis.EventSource;
    if (typeof globalThis.EventSource === 'undefined') {
      (globalThis as unknown as Record<string, unknown>).EventSource = class {
        addEventListener() {}
        removeEventListener() {}
        close() {}
      };
    }
    try {
      let openAddFeed: (() => void) | undefined;
      const children = createRawSnippet(() => ({
        render: () => '<div>Reader</div>',
        setup: () => {
          openAddFeed = getContext<() => void>('openAddFeed');
        },
      }));

      pageState.page.url = new URL('http://localhost/');
      mounted = mount(Layout, {
        target: env.container,
        props: {
          children,
          data: {
            sessionId: 'sess-1',
            userId: 'admin',
            feeds: [],
            pinnedSearches: [],
            totalFeeds: 0,
            pausedFeeds: 0,
            feedCategories: ['Tech'],
            proxyAvailable: false,
            globalSettings: {
              articleOpenMode: 'app',
              hideOnOpen: false,
            },
          },
        },
      });
      flushSync();

      openAddFeed!();
      flushSync();
      env.flushRaf();

      const modalAdvancedToggle = env.document.getElementById(
        'modal-feed-advanced-toggle',
      ) as HTMLButtonElement;
      expect(modalAdvancedToggle).toBeTruthy();
      expect(modalAdvancedToggle.getAttribute('aria-expanded')).toBe('false');
      expect(env.document.getElementById('modal-feed-title')).toBeNull();
      expect(env.container.textContent).not.toContain('PROXY_BASE_URL');
    } finally {
      if (originalEventSource === undefined) {
        delete (globalThis as unknown as Record<string, unknown>).EventSource;
      } else {
        globalThis.EventSource = originalEventSource;
      }
    }
  });

  it('restores cachedReader scroll progress and checkpoints, tracks passive scroll with debounced checkpoints and 95% saved auto-read, and flushes on close, neighbor, pagehide, and visibilitychange', async () => {
    const originalEventSource = globalThis.EventSource;
    globalThis.EventSource = class {
      addEventListener() {}
      removeEventListener() {}
      close() {}
    } as unknown as typeof EventSource;

    let openCachedArticle:
      | ((
          article: Record<string, unknown>,
          options?: { origin?: string | null },
        ) => Promise<void>)
      | undefined;

    const children = createRawSnippet(() => ({
      render: () => '<div id="cached-progress-probe">List</div>',
      setup: () => {
        openCachedArticle = getContext('openCachedArticle');
      },
    }));

    const longStoryOne = {
      id: 'prog-1',
      title: 'Long Saved Story',
      url: 'https://example.com/prog-1',
      content:
        '<h2 id="part-1">Part 1</h2><p>Opening paragraph</p>' +
        '<h2 id="part-2">Part 2</h2><p>Middle paragraph</p>',
      summary: 'Long saved summary',
      read: false,
      saved: true,
      hidden: false,
      thumbs_down: false,
    };
    const ratioFallbackStory = {
      id: 'prog-2',
      title: 'Ratio Fallback Story',
      url: 'https://example.com/prog-2',
      content: '<p>Ratio fallback body</p>',
      summary: 'Ratio fallback summary',
      read: false,
      saved: true,
      hidden: false,
      thumbs_down: false,
      reading_progress_ratio: 0.4,
      reading_checkpoint_heading_id: null,
      reading_checkpoint_heading_text: null,
      reading_checkpoint_updated_at: 1_700_000_000_000,
    };
    const headingFallbackStory = {
      id: 'prog-3',
      title: 'Heading Fallback Story',
      url: 'https://example.com/prog-3',
      content:
        '<h2 id="intro">Intro</h2><p>First</p>' +
        '<h2 id="deep-dive">Deep Dive</h2><p>Second</p>',
      summary: 'Heading fallback summary',
      read: true,
      saved: true,
      hidden: false,
      thumbs_down: false,
      reading_progress_ratio: 0.5,
      reading_checkpoint_heading_id: 'deep-dive',
      reading_checkpoint_heading_text: 'Deep Dive',
      reading_checkpoint_updated_at: 1_700_000_100_000,
    };

    const cachedStore = [
      longStoryOne,
      ratioFallbackStory,
      headingFallbackStory,
    ];
    offlineMocks.getCachedArticles.mockImplementation(async () =>
      cachedStore.map((entry) => ({ ...entry })),
    );
    offlineMocks.applyMutationToArticle.mockImplementation(
      (
        article: Record<string, unknown>,
        type?: string,
        options?: { checkpoint?: Record<string, unknown> },
      ) => {
        if (type === 'open' || type === 'read') {
          return { ...article, read: true };
        }
        if (type === 'reading_checkpoint' && options?.checkpoint) {
          return {
            ...article,
            reading_progress_ratio: options.checkpoint.ratio,
            reading_checkpoint_heading_id: options.checkpoint.headingId,
            reading_checkpoint_heading_text: options.checkpoint.headingText,
            reading_checkpoint_updated_at: options.checkpoint.updatedAt,
          };
        }
        return { ...article };
      },
    );

    const localMap = new Map<string, string>();
    const localStorageMock = {
      getItem: (key: string) => localMap.get(key) ?? null,
      setItem: (key: string, val: string) => {
        localMap.set(key, String(val));
      },
      removeItem: (key: string) => {
        localMap.delete(key);
      },
      clear: () => localMap.clear(),
    };
    const sessionMap = new Map<string, string>();
    const sessionStorageMock = {
      getItem: (key: string) => sessionMap.get(key) ?? null,
      setItem: (key: string, val: string) => {
        sessionMap.set(key, String(val));
      },
      removeItem: (key: string) => {
        sessionMap.delete(key);
      },
      clear: () => sessionMap.clear(),
    };
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      writable: true,
      value: localStorageMock,
    });
    Object.defineProperty(env.window, 'localStorage', {
      configurable: true,
      writable: true,
      value: localStorageMock,
    });
    Object.defineProperty(globalThis, 'sessionStorage', {
      configurable: true,
      writable: true,
      value: sessionStorageMock,
    });
    Object.defineProperty(env.window, 'sessionStorage', {
      configurable: true,
      writable: true,
      value: sessionStorageMock,
    });
    sessionStorageMock.setItem(
      'feed-me-maybe:reader-queue',
      JSON.stringify({
        ids: ['prog-1', 'prog-2', 'prog-3'],
        source: '/saved',
        scope: 'admin',
        updatedAt: Date.now(),
      }),
    );

    pageState.page.url = new URL('http://localhost/saved');
    pageState.page.route = { id: '/saved' };
    const layoutData = {
      sessionId: 'sess-1',
      userId: 'admin',
      feeds: [],
      pinnedSearches: [],
      totalFeeds: 1,
      pausedFeeds: 0,
      feedCategories: ['Tech'],
      globalSettings: { articleOpenMode: 'app' as const, hideOnOpen: false },
    };
    pageState.page.data = layoutData;

    mounted = mount(Layout, {
      target: env.container,
      props: {
        children,
        data: layoutData,
      },
    });
    flushSync();

    const dialog = env.container.querySelector('dialog') as HTMLDialogElement;
    dialog.scrollTop = 0;
    Object.defineProperty(dialog, 'open', {
      configurable: true,
      get: () => dialog.hasAttribute('open'),
    });
    Object.defineProperty(dialog, 'scrollHeight', {
      configurable: true,
      get: () => 2000,
    });
    Object.defineProperty(dialog, 'clientHeight', {
      configurable: true,
      get: () => 1000,
    });
    dialog.showModal = vi.fn(() => {
      dialog.setAttribute('open', '');
    });
    dialog.close = vi.fn(() => {
      dialog.removeAttribute('open');
      dialog.dispatchEvent(new Event('close'));
    });

    const offlineUpdatedEvents: Array<Record<string, unknown>> = [];
    const onOfflineUpdated = (event: Event) => {
      offlineUpdatedEvents.push(
        (event as CustomEvent<Record<string, unknown>>).detail,
      );
    };
    env.window.addEventListener(
      'feed-me-maybe:offline-article-updated',
      onOfflineUpdated,
    );

    try {
      // 1. Open prog-1, scroll to 50%, verify visibilitychange hidden flushes local progress + reading_checkpoint + offline-article-updated
      await openCachedArticle!(longStoryOne, { origin: '/saved' });
      await tick();
      flushSync();
      expect(dialog.scrollTop).toBe(0);

      dialog.scrollTop = 500;
      dialog.dispatchEvent(new Event('scroll'));
      env.flushRaf();

      Object.defineProperty(env.document, 'visibilityState', {
        configurable: true,
        get: () => 'hidden',
      });
      env.document.dispatchEvent(new Event('visibilitychange'));

      const storedAfterVis = JSON.parse(
        localStorageMock.getItem('feed-me-maybe:reading-progress') ?? '{}',
      ) as Record<string, { ratio: number; scrollTop: number }>;
      expect(storedAfterVis['prog-1']).toEqual(
        expect.objectContaining({ ratio: 0.5, scrollTop: 500 }),
      );
      expect(offlineMocks.enqueueOfflineMutation).toHaveBeenCalledWith(
        'admin',
        expect.objectContaining({
          articleId: 'prog-1',
          type: 'reading_checkpoint',
          checkpoint: expect.objectContaining({ ratio: 0.5 }),
        }),
      );
      expect(
        offlineUpdatedEvents.some(
          (detail) =>
            detail.id === 'prog-1' && detail.reading_progress_ratio === 0.5,
        ),
      ).toBe(true);

      // 2. Scroll to 96% and 98% on unread saved article -> queues 'read' exactly once
      dialog.scrollTop = 960;
      dialog.dispatchEvent(new Event('scroll'));
      env.flushRaf();
      await tick();

      dialog.scrollTop = 980;
      dialog.dispatchEvent(new Event('scroll'));
      env.flushRaf();
      await tick();

      const readCalls = (
        offlineMocks.enqueueOfflineMutation.mock.calls as unknown[][]
      ).filter((call) => {
        const payload = call[1] as { articleId?: string; type?: string } | null;
        return payload?.articleId === 'prog-1' && payload?.type === 'read';
      });
      expect(readCalls).toHaveLength(1);

      // 3. Step Next to prog-2 -> flushes pending 98% checkpoint for prog-1 and restores prog-2 from cached reading_progress_ratio (0.4 * 1000 = 400)
      const nextBtn = Array.from(
        dialog.querySelectorAll<HTMLButtonElement>('form button'),
      ).find((btn) => btn.textContent?.includes('Next'))!;
      nextBtn.click();
      await vi.waitFor(() => {
        flushSync();
        expect(
          dialog.querySelector('#offline-article-title')?.textContent,
        ).toBe('Ratio Fallback Story');
      });
      expect(dialog.scrollTop).toBe(400);
      expect(offlineMocks.enqueueOfflineMutation).toHaveBeenCalledWith(
        'admin',
        expect.objectContaining({
          articleId: 'prog-1',
          type: 'reading_checkpoint',
          checkpoint: expect.objectContaining({ ratio: 0.98 }),
        }),
      );

      // 4. Scroll prog-2 to 65% and trigger pagehide -> flushes prog-2 local progress & checkpoint
      dialog.scrollTop = 650;
      dialog.dispatchEvent(new Event('scroll'));
      env.flushRaf();
      env.window.dispatchEvent(new Event('pagehide'));

      const storedAfterPageHide = JSON.parse(
        localStorageMock.getItem('feed-me-maybe:reading-progress') ?? '{}',
      ) as Record<string, { ratio: number; scrollTop: number }>;
      expect(storedAfterPageHide['prog-2']).toEqual(
        expect.objectContaining({ ratio: 0.65, scrollTop: 650 }),
      );
      expect(offlineMocks.enqueueOfflineMutation).toHaveBeenCalledWith(
        'admin',
        expect.objectContaining({
          articleId: 'prog-2',
          type: 'reading_checkpoint',
          checkpoint: expect.objectContaining({ ratio: 0.65 }),
        }),
      );

      // 5. Close modal and reopen prog-2 -> restores saved scrollTop (650) from feed-me-maybe:reading-progress
      dialog.close();
      await tick();
      flushSync();
      expect(dialog.scrollTop).toBe(0);

      await openCachedArticle!(ratioFallbackStory, { origin: '/saved' });
      await tick();
      flushSync();
      expect(dialog.scrollTop).toBe(650);

      // 6. Open prog-3 with reading_checkpoint_heading_id -> restores heading target position
      dialog.scrollTo = vi.fn(({ top }: { top?: number }) => {
        if (typeof top === 'number') {
          dialog.scrollTop = top;
        }
      }) as unknown as typeof dialog.scrollTo;
      dialog.getBoundingClientRect = () =>
        ({ top: 0, bottom: 1000, height: 1000 }) as DOMRect;
      await openCachedArticle!(headingFallbackStory, { origin: '/saved' });
      await tick();
      flushSync();
      expect(dialog.scrollTo).toHaveBeenCalled();
    } finally {
      env.window.removeEventListener(
        'feed-me-maybe:offline-article-updated',
        onOfflineUpdated,
      );
      if (originalEventSource === undefined) {
        delete (globalThis as unknown as Record<string, unknown>).EventSource;
      } else {
        globalThis.EventSource = originalEventSource;
      }
    }
  });

  it('leaves cached reader UI, queue, and stream state unchanged when enqueueOfflineMutation rejects and defers neighbor open broadcasts until persistence resolves', async () => {
    const Layout = (await import('./+layout.svelte')).default;
    let openCachedArticle:
      | ((
          article: Record<string, unknown>,
          options?: { origin?: string },
        ) => Promise<void>)
      | undefined;

    const children = createRawSnippet(() => ({
      render: () =>
        '<button type="button" id="cached-opener-btn">Open Cached</button>',
      setup: () => {
        openCachedArticle =
          getContext<typeof openCachedArticle>('openCachedArticle');
      },
    }));

    const cachedOne = {
      id: 'rej-1',
      title: 'Rejection First Story',
      url: 'https://example.com/rej-1',
      content: '<p>First body</p>',
      summary: 'First summary',
      read: false,
      saved: false,
      hidden: false,
      thumbs_down: false,
    };
    const cachedTwo = {
      id: 'rej-2',
      title: 'Rejection Second Story',
      url: 'https://example.com/rej-2',
      content: '<p>Second body</p>',
      summary: 'Second summary',
      read: false,
      saved: false,
      hidden: false,
      thumbs_down: false,
    };

    offlineMocks.getCachedArticles.mockImplementation(async () => [
      { ...cachedOne },
      { ...cachedTwo },
    ]);
    offlineMocks.applyMutationToArticle.mockImplementation(
      (article: Record<string, unknown>, type?: string) => {
        if (type === 'open' || type === 'read') {
          return { ...article, read: true };
        }
        if (type === 'save') {
          return { ...article, saved: true };
        }
        if (type === 'hide') {
          return { ...article, hidden: true, hide_reason: 'manual_hide' };
        }
        return { ...article };
      },
    );

    const storageMap = new Map<string, string>();
    const sessionStorageMock = {
      getItem: (key: string) => storageMap.get(key) ?? null,
      setItem: (key: string, val: string) => {
        storageMap.set(key, String(val));
      },
      removeItem: (key: string) => {
        storageMap.delete(key);
      },
      clear: () => storageMap.clear(),
    };
    Object.defineProperty(globalThis, 'sessionStorage', {
      configurable: true,
      writable: true,
      value: sessionStorageMock,
    });
    Object.defineProperty(env.window, 'sessionStorage', {
      configurable: true,
      writable: true,
      value: sessionStorageMock,
    });
    const initialQueuePayload = JSON.stringify({
      ids: ['rej-1', 'rej-2'],
      source: '/saved',
      scope: 'admin',
      updatedAt: Date.now(),
    });
    sessionStorageMock.setItem(
      'feed-me-maybe:reader-queue',
      initialQueuePayload,
    );

    pageState.page.url = new URL('http://localhost/saved');
    pageState.page.route = { id: '/saved' };
    const layoutData = {
      sessionId: 'sess-1',
      userId: 'admin',
      feeds: [],
      pinnedSearches: [],
      totalFeeds: 1,
      pausedFeeds: 0,
      feedCategories: ['Tech'],
      globalSettings: { articleOpenMode: 'app' as const, hideOnOpen: false },
    };
    pageState.page.data = layoutData;

    const offlineUpdates: Array<Record<string, unknown>> = [];
    const onOfflineUpdated = (event: Event) => {
      offlineUpdates.push(
        (event as CustomEvent<Record<string, unknown>>).detail,
      );
    };
    env.window.addEventListener(
      'feed-me-maybe:offline-article-updated',
      onOfflineUpdated,
    );

    try {
      mounted = mount(Layout, {
        target: env.container,
        props: {
          children,
          data: layoutData,
        },
      });
      flushSync();

      const dialog = env.container.querySelector('dialog') as HTMLDialogElement;
      Object.defineProperty(dialog, 'open', {
        configurable: true,
        get: () => dialog.hasAttribute('open'),
      });
      dialog.showModal = vi.fn(() => {
        dialog.setAttribute('open', '');
      });
      dialog.close = vi.fn(() => {
        dialog.removeAttribute('open');
        dialog.dispatchEvent(new Event('close'));
      });

      await openCachedArticle!(cachedOne, { origin: '/saved' });
      await tick();
      flushSync();

      const getActionButton = (label: string) =>
        Array.from(
          dialog.querySelectorAll<HTMLButtonElement>(
            '[aria-label="Offline article actions"] button',
          ),
        ).find((btn) => btn.textContent?.trim() === label)!;
      const getHeaderButton = (label: string) =>
        Array.from(
          dialog.querySelectorAll<HTMLButtonElement>('form button'),
        ).find((btn) => btn.textContent?.trim() === label)!;

      // 1. Rejected Save leaves button label, modal, queue, and stream listeners untouched
      let rejectSave!: (reason?: unknown) => void;
      offlineMocks.enqueueOfflineMutation.mockImplementationOnce(
        () =>
          new Promise<undefined>((_resolve, reject) => {
            rejectSave = reject;
          }),
      );
      const saveBtn = getActionButton('Save');
      saveBtn.focus();
      saveBtn.click();
      flushSync();

      expect(saveBtn.getAttribute('aria-busy')).toBe('true');
      expect(saveBtn.textContent?.trim()).toBe('Save');

      rejectSave(new Error('QuotaExceededError'));
      await vi.waitFor(() => {
        flushSync();
        expect(saveBtn.getAttribute('aria-busy')).toBe('false');
        expect(dialog.textContent).toContain(
          'Could not queue the article action',
        );
      });
      expect(dialog.textContent).not.toContain('Action queued for sync');
      expect(saveBtn.textContent?.trim()).toBe('Save');
      expect(dialog.open).toBe(true);
      expect(dialog.querySelector('#offline-article-title')?.textContent).toBe(
        'Rejection First Story',
      );
      expect(sessionStorageMock.getItem('feed-me-maybe:reader-queue')).toBe(
        initialQueuePayload,
      );
      expect(offlineUpdates).toHaveLength(0);

      // 2. Rejected Hide does not advance, close, dismiss queue, or emit stream updates
      let rejectHide!: (reason?: unknown) => void;
      offlineMocks.enqueueOfflineMutation.mockImplementationOnce(
        () =>
          new Promise<undefined>((_resolve, reject) => {
            rejectHide = reject;
          }),
      );
      const hideBtn = getActionButton('Hide');
      hideBtn.focus();
      hideBtn.click();
      flushSync();

      expect(hideBtn.getAttribute('aria-busy')).toBe('true');
      rejectHide(new Error('IndexedDB transaction aborted'));
      await vi.waitFor(() => {
        flushSync();
        expect(hideBtn.getAttribute('aria-busy')).toBe('false');
      });
      expect(dialog.textContent).toContain(
        'Could not queue the article action',
      );
      expect(dialog.textContent).not.toContain('Action queued for sync');
      expect(hideBtn.textContent?.trim()).toBe('Hide');
      expect(dialog.open).toBe(true);
      expect(dialog.querySelector('#offline-article-title')?.textContent).toBe(
        'Rejection First Story',
      );
      expect(sessionStorageMock.getItem('feed-me-maybe:reader-queue')).toBe(
        initialQueuePayload,
      );
      expect(offlineUpdates).toHaveLength(0);

      // 3. Rejected 'open' write in openCachedQueueNeighbor still shows neighbor immediately but emits no stream update
      let rejectOpenNext!: (reason?: unknown) => void;
      offlineMocks.enqueueOfflineMutation.mockImplementationOnce(
        () =>
          new Promise<undefined>((_resolve, reject) => {
            rejectOpenNext = reject;
          }),
      );
      const nextBtn = getHeaderButton('Next');
      nextBtn.click();
      await vi.waitFor(() => {
        flushSync();
        expect(
          dialog.querySelector('#offline-article-title')?.textContent,
        ).toBe('Rejection Second Story');
      });
      expect(offlineUpdates).toHaveLength(0);

      rejectOpenNext(new Error('IndexedDB open write failed'));
      await tick();
      await Promise.resolve();
      flushSync();
      expect(offlineUpdates).toHaveLength(0);
      expect(dialog.textContent).not.toContain('Action queued for sync');

      // 4. Resolved 'open' write in openCachedQueueNeighbor dispatches stream update only after persistence resolves
      let resolveOpenPrev!: () => void;
      offlineMocks.enqueueOfflineMutation.mockImplementationOnce(
        () =>
          new Promise<undefined>((resolve) => {
            resolveOpenPrev = () => resolve(undefined);
          }),
      );
      const prevBtn = getHeaderButton('Previous');
      prevBtn.click();
      await vi.waitFor(() => {
        flushSync();
        expect(
          dialog.querySelector('#offline-article-title')?.textContent,
        ).toBe('Rejection First Story');
      });
      expect(offlineUpdates).toHaveLength(0);

      resolveOpenPrev();
      await vi.waitFor(() => {
        expect(offlineUpdates).toHaveLength(1);
      });
      expect(offlineUpdates[0]).toMatchObject({ id: 'rej-1', read: true });
    } finally {
      env.window.removeEventListener(
        'feed-me-maybe:offline-article-updated',
        onOfflineUpdated,
      );
    }
  });

  it('suppresses async restore scroll events in cachedReader without queuing reading_checkpoint or auto-read while keeping genuine user scroll tracking', async () => {
    const originalEventSource = globalThis.EventSource;
    globalThis.EventSource = class {
      addEventListener() {}
      removeEventListener() {}
      close() {}
    } as unknown as typeof EventSource;

    let openCachedArticle:
      | ((
          article: Record<string, unknown>,
          options?: { origin?: string | null },
        ) => Promise<void>)
      | undefined;

    const children = createRawSnippet(() => ({
      render: () => '<div id="cached-suppress-probe">List</div>',
      setup: () => {
        openCachedArticle = getContext('openCachedArticle');
      },
    }));

    const ratioHighStory = {
      id: 'suppress-ratio-96',
      title: 'High Ratio Saved Story',
      url: 'https://example.com/suppress-ratio-96',
      content: '<p>Long saved body</p>',
      summary: 'High ratio summary',
      read: false,
      saved: true,
      hidden: false,
      thumbs_down: false,
      reading_progress_ratio: 0.96,
      reading_checkpoint_heading_id: null,
      reading_checkpoint_heading_text: null,
      reading_checkpoint_updated_at: 1_700_000_000_000,
    };
    const savedProgressStory = {
      id: 'suppress-saved-40',
      title: 'Saved Progress Story',
      url: 'https://example.com/suppress-saved-40',
      content: '<p>Saved progress body</p>',
      summary: 'Saved progress summary',
      read: false,
      saved: true,
      hidden: false,
      thumbs_down: false,
      reading_progress_ratio: 0.4,
      reading_checkpoint_heading_id: null,
      reading_checkpoint_heading_text: null,
      reading_checkpoint_updated_at: 1_700_000_000_000,
    };
    const headingStory = {
      id: 'suppress-heading',
      title: 'Heading Restore Story',
      url: 'https://example.com/suppress-heading',
      content:
        '<h2 id="intro">Intro</h2><p>First</p>' +
        '<h2 id="deep-dive">Deep Dive</h2><p>Second</p>',
      summary: 'Heading restore summary',
      read: false,
      saved: true,
      hidden: false,
      thumbs_down: false,
      reading_progress_ratio: 0.5,
      reading_checkpoint_heading_id: 'deep-dive',
      reading_checkpoint_heading_text: 'Deep Dive',
      reading_checkpoint_updated_at: 1_700_000_100_000,
    };

    const cachedStore = [ratioHighStory, savedProgressStory, headingStory];
    offlineMocks.getCachedArticles.mockImplementation(async () =>
      cachedStore.map((entry) => ({ ...entry })),
    );
    offlineMocks.applyMutationToArticle.mockImplementation(
      (
        article: Record<string, unknown>,
        type?: string,
        options?: { checkpoint?: Record<string, unknown> },
      ) => {
        if (type === 'open' || type === 'read') {
          return { ...article, read: true };
        }
        if (type === 'reading_checkpoint' && options?.checkpoint) {
          return {
            ...article,
            reading_progress_ratio: options.checkpoint.ratio,
            reading_checkpoint_heading_id: options.checkpoint.headingId,
            reading_checkpoint_heading_text: options.checkpoint.headingText,
            reading_checkpoint_updated_at: options.checkpoint.updatedAt,
          };
        }
        return { ...article };
      },
    );

    const localMap = new Map<string, string>([
      [
        'feed-me-maybe:reading-progress',
        JSON.stringify({
          'suppress-saved-40': {
            ratio: 0.4,
            scrollTop: 400,
            updatedAt: 1_700_000_000_000,
          },
        }),
      ],
    ]);
    const localStorageMock = {
      getItem: (key: string) => localMap.get(key) ?? null,
      setItem: (key: string, val: string) => {
        localMap.set(key, String(val));
      },
      removeItem: (key: string) => {
        localMap.delete(key);
      },
      clear: () => localMap.clear(),
    };
    const sessionMap = new Map<string, string>();
    const sessionStorageMock = {
      getItem: (key: string) => sessionMap.get(key) ?? null,
      setItem: (key: string, val: string) => {
        sessionMap.set(key, String(val));
      },
      removeItem: (key: string) => {
        sessionMap.delete(key);
      },
      clear: () => sessionMap.clear(),
    };
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      writable: true,
      value: localStorageMock,
    });
    Object.defineProperty(env.window, 'localStorage', {
      configurable: true,
      writable: true,
      value: localStorageMock,
    });
    Object.defineProperty(globalThis, 'sessionStorage', {
      configurable: true,
      writable: true,
      value: sessionStorageMock,
    });
    Object.defineProperty(env.window, 'sessionStorage', {
      configurable: true,
      writable: true,
      value: sessionStorageMock,
    });

    pageState.page.url = new URL('http://localhost/saved');
    pageState.page.route = { id: '/saved' };
    const layoutData = {
      sessionId: 'sess-1',
      userId: 'admin',
      feeds: [],
      pinnedSearches: [],
      totalFeeds: 1,
      pausedFeeds: 0,
      feedCategories: ['Tech'],
      globalSettings: { articleOpenMode: 'app' as const, hideOnOpen: false },
    };
    pageState.page.data = layoutData;

    mounted = mount(Layout, {
      target: env.container,
      props: {
        children,
        data: layoutData,
      },
    });
    flushSync();

    const dialog = env.container.querySelector('dialog') as HTMLDialogElement;
    dialog.scrollTop = 0;
    Object.defineProperty(dialog, 'open', {
      configurable: true,
      get: () => dialog.hasAttribute('open'),
    });
    Object.defineProperty(dialog, 'scrollHeight', {
      configurable: true,
      get: () => 2000,
    });
    Object.defineProperty(dialog, 'clientHeight', {
      configurable: true,
      get: () => 1000,
    });
    dialog.showModal = vi.fn(() => {
      dialog.setAttribute('open', '');
    });
    dialog.close = vi.fn(() => {
      dialog.removeAttribute('open');
      dialog.dispatchEvent(new Event('close'));
    });

    const getQueuedMutations = (articleId: string, type?: string) =>
      (offlineMocks.enqueueOfflineMutation.mock.calls as unknown[][])
        .map(
          (call) =>
            call[1] as {
              articleId?: string;
              type?: string;
              checkpoint?: { ratio: number };
            },
        )
        .filter(
          (payload) =>
            payload?.articleId === articleId &&
            (type === undefined || payload?.type === type),
        );

    const flushVisibilityHidden = () => {
      Object.defineProperty(env.document, 'visibilityState', {
        configurable: true,
        get: () => 'hidden',
      });
      env.document.dispatchEvent(new Event('visibilitychange'));
      Object.defineProperty(env.document, 'visibilityState', {
        configurable: true,
        get: () => 'visible',
      });
    };

    try {
      // 1. Ratio restore past 95% on unread saved article -> async scroll at restored position is suppressed
      await openCachedArticle!(ratioHighStory, { origin: '/saved' });
      await tick();
      flushSync();
      expect(dialog.scrollTop).toBe(960);

      dialog.dispatchEvent(new Event('scroll'));
      env.flushRaf();
      flushVisibilityHidden();
      await tick();

      expect(
        getQueuedMutations('suppress-ratio-96', 'reading_checkpoint'),
      ).toHaveLength(0);
      expect(getQueuedMutations('suppress-ratio-96', 'read')).toHaveLength(0);
      const progressAfterRestore = JSON.parse(
        localStorageMock.getItem('feed-me-maybe:reading-progress') ?? '{}',
      ) as Record<
        string,
        { ratio: number; scrollTop: number; updatedAt: number }
      >;
      expect(progressAfterRestore['suppress-ratio-96']).toBeUndefined();

      // Genuine user scroll after restore queues reading_checkpoint
      dialog.scrollTop = 700;
      dialog.dispatchEvent(new Event('scroll'));
      env.flushRaf();
      flushVisibilityHidden();
      await tick();

      expect(
        getQueuedMutations('suppress-ratio-96', 'reading_checkpoint'),
      ).toEqual([
        expect.objectContaining({
          articleId: 'suppress-ratio-96',
          type: 'reading_checkpoint',
          checkpoint: expect.objectContaining({ ratio: 0.7 }),
        }),
      ]);

      // 2. Saved local progress restore -> async scroll at restored position is suppressed,
      //    while immediate user deviation > 2px within 80ms clears suppression and records scroll
      await openCachedArticle!(savedProgressStory, { origin: '/saved' });
      await tick();
      flushSync();
      expect(dialog.scrollTop).toBe(400);

      dialog.dispatchEvent(new Event('scroll'));
      env.flushRaf();
      flushVisibilityHidden();
      await tick();

      expect(
        getQueuedMutations('suppress-saved-40', 'reading_checkpoint'),
      ).toHaveLength(0);
      const progressUnchanged = JSON.parse(
        localStorageMock.getItem('feed-me-maybe:reading-progress') ?? '{}',
      ) as Record<string, { updatedAt: number }>;
      expect(progressUnchanged['suppress-saved-40']?.updatedAt).toBe(
        1_700_000_000_000,
      );

      dialog.close();
      await tick();
      flushSync();

      await openCachedArticle!(savedProgressStory, { origin: '/saved' });
      await tick();
      flushSync();
      expect(dialog.scrollTop).toBe(400);

      dialog.scrollTop = 520;
      dialog.dispatchEvent(new Event('scroll'));
      env.flushRaf();
      flushVisibilityHidden();
      await tick();

      expect(
        getQueuedMutations('suppress-saved-40', 'reading_checkpoint'),
      ).toEqual([
        expect.objectContaining({
          articleId: 'suppress-saved-40',
          type: 'reading_checkpoint',
          checkpoint: expect.objectContaining({ ratio: 0.52 }),
        }),
      ]);

      // 3. Heading restore via scrollElementIntoContainer -> async scroll is suppressed, later user scroll queues checkpoint
      dialog.scrollTo = vi.fn(({ top }: { top?: number }) => {
        if (typeof top === 'number') {
          dialog.scrollTop = top;
        }
      }) as unknown as typeof dialog.scrollTo;
      dialog.getBoundingClientRect = () =>
        ({ top: 0, bottom: 1000, height: 1000 }) as DOMRect;
      await openCachedArticle!(headingStory, { origin: '/saved' });
      await tick();
      flushSync();
      expect(dialog.scrollTo).toHaveBeenCalled();

      dialog.dispatchEvent(new Event('scroll'));
      env.flushRaf();
      flushVisibilityHidden();
      await tick();

      expect(
        getQueuedMutations('suppress-heading', 'reading_checkpoint'),
      ).toHaveLength(0);

      dialog.scrollTop = 600;
      dialog.dispatchEvent(new Event('scroll'));
      env.flushRaf();
      flushVisibilityHidden();
      await tick();

      expect(
        getQueuedMutations('suppress-heading', 'reading_checkpoint'),
      ).toEqual([
        expect.objectContaining({
          articleId: 'suppress-heading',
          type: 'reading_checkpoint',
          checkpoint: expect.objectContaining({ ratio: 0.6 }),
        }),
      ]);
    } finally {
      if (originalEventSource === undefined) {
        delete (globalThis as unknown as Record<string, unknown>).EventSource;
      } else {
        globalThis.EventSource = originalEventSource;
      }
    }
  });

  it('prefills #modal-feed-url when openAddFeed receives an initial URL and clears it after the modal closes', async () => {
    const originalEventSource = globalThis.EventSource;
    globalThis.EventSource = class {
      addEventListener() {}
      close() {}
    } as unknown as typeof EventSource;

    try {
      let openAddFeed: ((initialUrl?: string) => void) | undefined;
      const children = createRawSnippet(() => ({
        render: () =>
          '<button id="page-trigger" type="button">Trigger</button>',
        setup: () => {
          openAddFeed =
            getContext<(initialUrl?: string) => void>('openAddFeed');
        },
      }));

      mounted = mount(Layout, {
        target: env.container,
        props: {
          children,
          data: {
            sessionId: 'sess-1',
            userId: 'admin',
            feeds: [],
            pinnedSearches: [],
            totalFeeds: 0,
            pausedFeeds: 0,
            feedCategories: ['Tech'],
            globalSettings: {
              articleOpenMode: 'app',
              hideOnOpen: false,
            },
          },
        },
      });
      flushSync();

      expect(openAddFeed).toBeTypeOf('function');
      openAddFeed!('https://example.com/feed.xml');
      flushSync();
      env.flushRaf();

      const prefilledInput = env.document.getElementById(
        'modal-feed-url',
      ) as HTMLInputElement;
      expect(prefilledInput).toBeTruthy();
      expect(prefilledInput.value).toBe('https://example.com/feed.xml');

      // Initial enter / post-login afterNavigate on /feeds?subscribe=... and share target params keeps the handoff modal open
      const registeredAfterNavigate = navMocks.afterNavigate.mock.calls.at(
        -1,
      )?.[0] as ((nav: { to: { url: URL } | null }) => void) | undefined;
      expect(registeredAfterNavigate).toBeTypeOf('function');
      for (const handoffUrl of [
        'http://localhost/feeds?subscribe=https%3A%2F%2Fexample.com%2Ffeed.xml',
        'http://localhost/feeds?share_url=https%3A%2F%2Fexample.com%2Ffeed.xml',
        'http://localhost/feeds?share_text=Read%20https%3A%2F%2Fexample.com%2Ffeed.xml',
        'http://localhost/feeds?share_title=https%3A%2F%2Fexample.com%2Ffeed.xml',
      ]) {
        registeredAfterNavigate!({
          to: {
            url: new URL(handoffUrl),
          },
        });
        flushSync();
        expect(env.container.querySelector('[role="dialog"]')).toBeTruthy();
        expect(
          (env.document.getElementById('modal-feed-url') as HTMLInputElement)
            ?.value,
        ).toBe('https://example.com/feed.xml');
      }

      // Navigating away to another route closes the modal and clears the initial URL
      registeredAfterNavigate!({
        to: {
          url: new URL('http://localhost/saved'),
        },
      });
      flushSync();
      await tick();
      expect(env.container.querySelector('[role="dialog"]')).toBeNull();

      // Re-open with prefilled URL, then close via Close button
      openAddFeed!('https://example.com/feed.xml');
      flushSync();
      env.flushRaf();

      const dialog = env.container.querySelector(
        '[role="dialog"]',
      ) as HTMLDivElement;
      (
        dialog.querySelector('button[aria-label="Close"]') as HTMLButtonElement
      ).click();
      flushSync();
      await tick();
      expect(env.container.querySelector('[role="dialog"]')).toBeNull();

      // Subsequent manual open starts with an empty input
      openAddFeed!();
      flushSync();
      env.flushRaf();

      const reopenedInput = env.document.getElementById(
        'modal-feed-url',
      ) as HTMLInputElement;
      expect(reopenedInput).toBeTruthy();
      expect(reopenedInput.value).toBe('');
    } finally {
      if (originalEventSource === undefined) {
        delete (globalThis as unknown as Record<string, unknown>).EventSource;
      } else {
        globalThis.EventSource = originalEventSource;
      }
    }
  });

  it('auto-previews on mount only when openAddFeed opts in via { autoPreview: true } and resets after modal close', async () => {
    const originalEventSource = globalThis.EventSource;
    globalThis.EventSource = class {
      addEventListener() {}
      close() {}
    } as unknown as typeof EventSource;

    csrfMocks.fetchWithCsrf.mockImplementation(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === '/api/feeds/preview' && init?.method === 'POST') {
          return Response.json({
            candidates: [
              {
                url: 'https://indie.example/feed.xml',
                title: 'Indie Example',
                siteUrl: 'https://indie.example/',
                format: 'rss',
                alreadySubscribed: false,
              },
            ],
            siteUrl: 'https://indie.example/posts/intro',
          });
        }
        return Response.json({ ok: true });
      },
    );

    try {
      let openAddFeed:
        | ((initialUrl?: string, options?: { autoPreview?: boolean }) => void)
        | undefined;
      const children = createRawSnippet(() => ({
        render: () =>
          '<button id="page-trigger" type="button">Trigger</button>',
        setup: () => {
          openAddFeed =
            getContext<
              (initialUrl?: string, options?: { autoPreview?: boolean }) => void
            >('openAddFeed');
        },
      }));

      mounted = mount(Layout, {
        target: env.container,
        props: {
          children,
          data: {
            sessionId: 'sess-1',
            userId: 'admin',
            feeds: [],
            pinnedSearches: [],
            totalFeeds: 0,
            pausedFeeds: 0,
            feedCategories: ['Tech'],
            globalSettings: {
              articleOpenMode: 'app',
              hideOnOpen: false,
            },
          },
        },
      });
      flushSync();

      openAddFeed!('https://indie.example/posts/intro', { autoPreview: true });
      flushSync();
      await tick();
      await new Promise((resolve) => setTimeout(resolve, 0));
      flushSync();
      await tick();

      const previewCalls = csrfMocks.fetchWithCsrf.mock.calls.filter(
        ([url, init]) =>
          String(url) === '/api/feeds/preview' && init?.method === 'POST',
      );
      expect(previewCalls).toHaveLength(1);
      expect(
        JSON.parse(String((previewCalls[0]?.[1] as RequestInit)?.body)),
      ).toEqual({
        url: 'https://indie.example/posts/intro',
      });
      expect(env.container.textContent).toContain('Indie Example');

      // Close modal and re-open with prefill-only (no autoPreview): must not issue another preview request
      const dialog = env.container.querySelector(
        '[role="dialog"]',
      ) as HTMLDivElement;
      (
        dialog.querySelector('button[aria-label="Close"]') as HTMLButtonElement
      ).click();
      flushSync();
      await tick();
      expect(env.container.querySelector('[role="dialog"]')).toBeNull();

      openAddFeed!('https://other.example/feed.xml');
      flushSync();
      await tick();
      await new Promise((resolve) => setTimeout(resolve, 0));
      flushSync();

      const previewCallsAfterPrefill =
        csrfMocks.fetchWithCsrf.mock.calls.filter(
          ([url, init]) =>
            String(url) === '/api/feeds/preview' && init?.method === 'POST',
        );
      expect(previewCallsAfterPrefill).toHaveLength(1);
      expect(
        (env.document.getElementById('modal-feed-url') as HTMLInputElement)
          ?.value,
      ).toBe('https://other.example/feed.xml');
    } finally {
      if (originalEventSource === undefined) {
        delete (globalThis as unknown as Record<string, unknown>).EventSource;
      } else {
        globalThis.EventSource = originalEventSource;
      }
    }
  });

  it('displays an offline attached-media notice in cachedReader for enclosure-only audio and video items and rejects unsafe URLs', async () => {
    const originalEventSource = globalThis.EventSource;
    globalThis.EventSource = class {
      addEventListener() {}
      close() {}
    } as unknown as typeof EventSource;

    try {
      let openCachedArticle:
        | ((
            article: Record<string, unknown>,
            options?: { origin?: string | null },
          ) => Promise<void>)
        | undefined;

      const children = createRawSnippet(() => ({
        render: () => '<div id="cached-enclosure-probe">List</div>',
        setup: () => {
          openCachedArticle = getContext('openCachedArticle');
        },
      }));

      const audioOnly = {
        id: 'enc-audio-only',
        title: 'Podcast Episode 42',
        url: 'https://podcast.example/ep42',
        content: '',
        summary: '',
        enclosure_url: 'https://cdn.podcast.example/ep42.mp3',
        enclosure_type: 'audio/mpeg',
        enclosure_kind: 'audio',
        enclosure_length: 15 * 1024 * 1024,
        read: false,
        saved: false,
        hidden: false,
        thumbs_down: false,
      };
      const unsafeOnly = {
        id: 'enc-unsafe-only',
        title: 'Unsafe Enclosure Item',
        url: 'https://example.com/unsafe',
        content: '',
        summary: '',
        enclosure_url: 'javascript:alert(1)',
        enclosure_type: 'video/mp4',
        enclosure_kind: 'video',
        read: false,
        saved: false,
        hidden: false,
        thumbs_down: false,
      };
      offlineMocks.getCachedArticles.mockResolvedValue([audioOnly, unsafeOnly]);
      offlineMocks.applyMutationToArticle.mockImplementation(
        (article: Record<string, unknown>) => ({ ...article }),
      );

      pageState.page.url = new URL('http://localhost/inbox');
      pageState.page.route = { id: '/inbox' };
      const layoutData = {
        sessionId: 'sess-enc',
        userId: 'admin',
        feeds: [],
        pinnedSearches: [],
        totalFeeds: 1,
        pausedFeeds: 0,
        feedCategories: ['Podcasts'],
        globalSettings: { articleOpenMode: 'app' as const, hideOnOpen: false },
      };
      pageState.page.data = layoutData;

      mounted = mount(Layout, {
        target: env.container,
        props: {
          children,
          data: layoutData,
        },
      });
      flushSync();

      const dialog = env.container.querySelector('dialog') as HTMLDialogElement;
      Object.defineProperty(dialog, 'open', {
        configurable: true,
        get: () => dialog.hasAttribute('open'),
      });
      dialog.showModal = vi.fn(() => {
        dialog.setAttribute('open', '');
      });
      dialog.close = vi.fn(() => {
        dialog.removeAttribute('open');
        dialog.dispatchEvent(new Event('close'));
      });

      await openCachedArticle!(audioOnly, { origin: '/inbox' });
      await tick();
      flushSync();

      const notice = dialog.querySelector('#offline-enclosure-notice');
      expect(notice).not.toBeNull();
      expect(notice?.getAttribute('aria-label')).toBe('Attached audio');
      expect(notice?.textContent).toContain('Attached audio (15 MB)');
      expect(notice?.textContent).toContain(
        'Streaming audio requires a connection',
      );
      expect(notice?.querySelector('a')?.getAttribute('href')).toBe(
        'https://cdn.podcast.example/ep42.mp3',
      );
      expect(dialog.textContent).not.toContain(
        'This article’s text is unavailable offline.',
      );

      await openCachedArticle!(unsafeOnly, { origin: '/inbox' });
      await tick();
      flushSync();

      expect(dialog.querySelector('#offline-enclosure-notice')).toBeNull();
      expect(dialog.textContent).toContain(
        'This article’s text is unavailable offline.',
      );
    } finally {
      if (originalEventSource === undefined) {
        delete (globalThis as unknown as Record<string, unknown>).EventSource;
      } else {
        globalThis.EventSource = originalEventSource;
      }
    }
  });

  it('renders a read-only article note in cachedReader, escapes HTML, preserves caller fallback on hydration, and omits empty notes', async () => {
    const originalEventSource = globalThis.EventSource;
    globalThis.EventSource = class {
      addEventListener() {}
      close() {}
    } as unknown as typeof EventSource;

    try {
      let openCachedArticle:
        | ((
            article: Record<string, unknown>,
            options?: { origin?: string | null },
          ) => Promise<void>)
        | undefined;

      const children = createRawSnippet(() => ({
        render: () => '<div id="cached-note-probe">List</div>',
        setup: () => {
          openCachedArticle = getContext('openCachedArticle');
        },
      }));

      const withNote = {
        id: 'cached-note-multiline',
        title: 'Offline Note Story',
        url: 'https://example.com/offline-note',
        content: '<p>Cached article body.</p>',
        summary: '',
        note: '  Line 1\n<img src=x onerror=alert(1)>  ',
        note_updated_at: '2026-05-10T12:00:00.000Z',
        read: false,
        saved: true,
        hidden: false,
        thumbs_down: false,
      };
      const emptyBodyWithNote = {
        id: 'cached-note-empty-body',
        title: 'Note Without Body',
        url: 'https://example.com/note-without-body',
        content: '',
        summary: '',
        note: 'Remember to read when back online.',
        read: false,
        saved: true,
        hidden: false,
        thumbs_down: false,
      };
      const legacyMatchedWithoutNoteField = {
        id: 'cached-note-legacy-fallback',
        title: 'Legacy Cached Record',
        url: 'https://example.com/legacy',
        content: '<p>Legacy cached body.</p>',
        summary: '',
        read: false,
        saved: true,
        hidden: false,
        thumbs_down: false,
      };
      const clearedMatchedNote = {
        id: 'cached-note-cleared',
        title: 'Cleared Cached Note',
        url: 'https://example.com/cleared',
        content: '<p>Cleared body.</p>',
        summary: '',
        note: null,
        read: false,
        saved: false,
        hidden: false,
        thumbs_down: false,
      };
      const emptyStringNote = {
        id: 'cached-note-empty',
        title: 'Empty Note Story',
        url: 'https://example.com/empty-note',
        content: '<p>Body.</p>',
        summary: '',
        note: '',
        read: false,
        saved: false,
        hidden: false,
        thumbs_down: false,
      };
      const whitespaceOnlyNote = {
        id: 'cached-note-whitespace',
        title: 'Whitespace Note Story',
        url: 'https://example.com/whitespace-note',
        content: '<p>Body.</p>',
        summary: '',
        note: '   \n\t  ',
        read: false,
        saved: false,
        hidden: false,
        thumbs_down: false,
      };
      const nullNote = {
        id: 'cached-note-null',
        title: 'Null Note Story',
        url: 'https://example.com/null-note',
        content: '<p>Body.</p>',
        summary: '',
        note: null,
        read: false,
        saved: false,
        hidden: false,
        thumbs_down: false,
      };

      offlineMocks.getCachedArticles.mockResolvedValue([
        withNote,
        emptyBodyWithNote,
        legacyMatchedWithoutNoteField,
        clearedMatchedNote,
        emptyStringNote,
        whitespaceOnlyNote,
        nullNote,
      ]);
      offlineMocks.applyMutationToArticle.mockImplementation(
        (article: Record<string, unknown>) => ({ ...article }),
      );

      pageState.page.url = new URL('http://localhost/inbox');
      pageState.page.route = { id: '/inbox' };
      const layoutData = {
        sessionId: 'sess-note',
        userId: 'admin',
        feeds: [],
        pinnedSearches: [],
        totalFeeds: 1,
        pausedFeeds: 0,
        feedCategories: ['Tech'],
        globalSettings: { articleOpenMode: 'app' as const, hideOnOpen: false },
      };
      pageState.page.data = layoutData;

      mounted = mount(Layout, {
        target: env.container,
        props: {
          children,
          data: layoutData,
        },
      });
      flushSync();

      const dialog = env.container.querySelector('dialog') as HTMLDialogElement;
      Object.defineProperty(dialog, 'open', {
        configurable: true,
        get: () => dialog.hasAttribute('open'),
      });
      dialog.showModal = vi.fn(() => {
        dialog.setAttribute('open', '');
      });
      dialog.close = vi.fn(() => {
        dialog.removeAttribute('open');
        dialog.dispatchEvent(new Event('close'));
      });

      await openCachedArticle!(withNote, { origin: '/inbox' });
      await tick();
      flushSync();

      const noteSection = dialog.querySelector<HTMLElement>(
        '[data-offline-article-note="true"]',
      );
      expect(noteSection).not.toBeNull();
      expect(noteSection?.getAttribute('aria-label')).toBe('Article note');
      expect(noteSection?.hasAttribute('data-tts-ignore')).toBe(true);
      expect(noteSection?.textContent).toContain('Article note');
      expect(noteSection?.querySelector('img')).toBeNull();
      const noteParagraph = noteSection?.querySelector('p');
      expect(noteParagraph?.classList.contains('whitespace-pre-wrap')).toBe(
        true,
      );
      expect(noteParagraph?.classList.contains('break-words')).toBe(true);
      expect(noteParagraph?.textContent).toBe(
        'Line 1\n<img src=x onerror=alert(1)>',
      );

      // Keep note visible even when offlineBody is empty.
      await openCachedArticle!(emptyBodyWithNote, { origin: '/inbox' });
      await tick();
      flushSync();

      const emptyBodyNoteSection = dialog.querySelector<HTMLElement>(
        '[data-offline-article-note="true"]',
      );
      expect(emptyBodyNoteSection).not.toBeNull();
      expect(emptyBodyNoteSection?.querySelector('p')?.textContent).toBe(
        'Remember to read when back online.',
      );
      expect(dialog.textContent).toContain(
        'This article’s text is unavailable offline.',
      );

      // Preserve caller note fallback when hydrated record has note === undefined.
      await openCachedArticle!(
        {
          ...legacyMatchedWithoutNoteField,
          note: 'Caller fallback note',
        },
        { origin: '/inbox' },
      );
      await tick();
      flushSync();

      expect(
        dialog.querySelector('[data-offline-article-note="true"] p')
          ?.textContent,
      ).toBe('Caller fallback note');

      // Switching to a cleared (null) hydrated note omits the section.
      await openCachedArticle!(
        {
          ...clearedMatchedNote,
          note: 'Stale caller note that was cleared in IndexedDB',
        },
        { origin: '/inbox' },
      );
      await tick();
      flushSync();
      expect(
        dialog.querySelector('[data-offline-article-note="true"]'),
      ).toBeNull();

      // Re-open an article with a note, then switch to empty, whitespace, and null notes.
      for (const emptyCase of [emptyStringNote, whitespaceOnlyNote, nullNote]) {
        await openCachedArticle!(withNote, { origin: '/inbox' });
        await tick();
        flushSync();
        expect(
          dialog.querySelector('[data-offline-article-note="true"]'),
        ).not.toBeNull();

        await openCachedArticle!(emptyCase, { origin: '/inbox' });
        await tick();
        flushSync();
        expect(
          dialog.querySelector('[data-offline-article-note="true"]'),
        ).toBeNull();
      }
    } finally {
      if (originalEventSource === undefined) {
        delete (globalThis as unknown as Record<string, unknown>).EventSource;
      } else {
        globalThis.EventSource = originalEventSource;
      }
    }
  });

  it('hoists the OPML blogroll preview outside Add New Feed, isolates inert/aria-modal state, forwards non-admin userId on confirm, and supports two-step Escape', async () => {
    const actualFeeds =
      await vi.importActual<typeof import('#lib/feeds.ts')>('#lib/feeds.ts');
    const mockedImportOpmlUrlWithToasts = vi.mocked(importOpmlUrlWithToasts);
    const previousImpl = mockedImportOpmlUrlWithToasts.getMockImplementation();
    mockedImportOpmlUrlWithToasts.mockImplementation((...args) =>
      actualFeeds.importOpmlUrlWithToasts(...args),
    );

    const originalEventSource = globalThis.EventSource;
    if (typeof globalThis.EventSource === 'undefined') {
      (globalThis as unknown as Record<string, unknown>).EventSource = class {
        addEventListener() {}
        removeEventListener() {}
        close() {}
      };
    }

    const isInert = (el: Element | null): boolean =>
      Boolean(
        el &&
        (Boolean((el as HTMLElement & { inert?: boolean }).inert) ||
          el.hasAttribute('inert')),
      );

    csrfMocks.fetchWithCsrf.mockImplementation(async (url: string) => {
      if (url === '/api/feeds/preview') {
        return Response.json({
          requestedUrl: 'https://blog.example/',
          blogrollUrl: 'https://blog.example/blogroll.opml',
          candidates: [
            makePreviewCandidate({
              url: 'https://blog.example/rss.xml',
              title: 'Example Blog',
              siteUrl: 'https://blog.example/',
              blogrollUrl: 'https://blog.example/blogroll.opml',
            }),
          ],
        });
      }
      if (url === '/api/opml/preview') {
        return Response.json({
          resolvedUrl: 'https://blog.example/blogroll.opml',
          discoveredFromUrl: 'https://blog.example/',
          new: [
            {
              status: 'new',
              url: 'https://friend.example/feed.xml',
              displayUrl: 'https://friend.example/feed.xml',
              title: 'Friend Blog',
              category: 'Blogs',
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
        });
      }
      if (url === '/api/opml/import') {
        return Response.json({
          imported: 1,
          added: 0,
          updated: 1,
          skipped: 0,
          errors: [],
          updatedFeeds: [
            {
              id: 'feed-friend-1',
              enabled: true,
              title: 'Friend Blog',
              category: 'Blogs',
              openMode: 'app',
            },
          ],
        });
      }
      return Response.json({ success: true });
    });

    try {
      let openAddFeed: (() => void) | undefined;
      const children = createRawSnippet(() => ({
        render: () =>
          '<div><button id="test-open-add-feed" type="button">Open Add Feed</button></div>',
        setup: () => {
          openAddFeed = getContext<() => void>('openAddFeed');
        },
      }));

      pageState.page.url = new URL('http://localhost/');
      const layoutData = {
        sessionId: 'sess-blogroll-esc',
        userId: 'user-42',
        feeds: [],
        pinnedSearches: [],
        totalFeeds: 0,
        pausedFeeds: 0,
        feedCategories: ['Tech'],
        proxyAvailable: false,
        globalSettings: {
          articleOpenMode: 'app' as const,
          hideOnOpen: false,
        },
      };
      pageState.page.data = layoutData;

      mounted = mount(Layout, {
        target: env.container,
        props: {
          children,
          data: layoutData,
        },
      });
      flushSync();

      const openerBtn = env.document.getElementById(
        'test-open-add-feed',
      ) as HTMLButtonElement;
      expect(openerBtn).not.toBeNull();
      openerBtn.focus();
      expect(env.document.activeElement).toBe(openerBtn);

      openAddFeed!();
      flushSync();
      env.flushRaf();
      await tick();

      const addFeedDialog = env.container.querySelector(
        '[role="dialog"][aria-labelledby="add-feed-title"]',
      ) as HTMLElement | null;
      expect(addFeedDialog).not.toBeNull();
      const addFeedBackdrop = addFeedDialog!.parentElement;
      expect(addFeedBackdrop).not.toBeNull();
      expect(isInert(addFeedBackdrop)).toBe(false);
      expect(addFeedDialog!.getAttribute('aria-modal')).toBe('true');

      const urlInput = env.document.getElementById(
        'modal-feed-url',
      ) as HTMLInputElement;
      expect(urlInput).not.toBeNull();
      setInputValue(urlInput, 'https://blog.example/');
      const form = urlInput.closest('form') as HTMLFormElement;
      form.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      );
      for (let i = 0; i < 4; i++) {
        await tick();
        await Promise.resolve();
      }
      flushSync();

      const viewBlogrollBtn = env.document.getElementById(
        'modal-feed-view-blogroll',
      ) as HTMLButtonElement | null;
      expect(viewBlogrollBtn).not.toBeNull();

      viewBlogrollBtn!.focus();
      expect(env.document.activeElement).toBe(viewBlogrollBtn);
      viewBlogrollBtn!.click();
      for (let i = 0; i < 4; i++) {
        await tick();
        await Promise.resolve();
      }
      flushSync();

      const opmlDialog = env.container.querySelector(
        '[role="dialog"][aria-labelledby="opml-preview-title"]',
      ) as HTMLElement | null;
      expect(opmlDialog).not.toBeNull();
      // Mounted as a sibling outside addFeedDialogEl (not clipped by .glass-card)
      expect(addFeedDialog!.contains(opmlDialog)).toBe(false);
      expect(addFeedBackdrop!.contains(opmlDialog)).toBe(false);
      // Add New Feed is isolated with inert and without aria-modal while preview is open
      expect(isInert(addFeedBackdrop)).toBe(true);
      expect(addFeedDialog!.getAttribute('aria-modal')).toBeNull();
      expect(opmlDialog!.getAttribute('aria-modal')).toBe('true');
      expect(
        env.container.querySelectorAll('[role="dialog"][aria-modal="true"]')
          .length,
      ).toBe(1);
      expect(opmlDialog!.contains(env.document.activeElement)).toBe(true);

      // Clicking Add New Feed backdrop while preview is open cannot dismiss Add New Feed
      addFeedBackdrop!.dispatchEvent(
        new env.window.MouseEvent('click', { bubbles: true }),
      );
      flushSync();
      expect(
        env.container.querySelector(
          '[role="dialog"][aria-labelledby="add-feed-title"]',
        ),
      ).not.toBeNull();

      // First Escape: dismisses OPML preview, removes inert, restores aria-modal and focus to View blogroll
      env.document.dispatchEvent(
        new env.window.KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        }),
      );
      for (let i = 0; i < 4; i++) {
        await tick();
        await Promise.resolve();
      }
      flushSync();

      expect(
        env.container.querySelector(
          '[role="dialog"][aria-labelledby="opml-preview-title"]',
        ),
      ).toBeNull();
      expect(
        env.container.querySelector(
          '[role="dialog"][aria-labelledby="add-feed-title"]',
        ),
      ).not.toBeNull();
      expect(isInert(addFeedBackdrop)).toBe(false);
      expect(addFeedDialog!.getAttribute('aria-modal')).toBe('true');
      expect(env.document.activeElement).toBe(viewBlogrollBtn);

      // Re-open blogroll preview and confirm import: non-admin userId is forwarded to offline cache reconciliation
      offlineMocks.reconcileCachedFeed.mockClear();
      viewBlogrollBtn!.click();
      for (let i = 0; i < 4; i++) {
        await tick();
        await Promise.resolve();
      }
      flushSync();

      const confirmOpmlDialog = env.container.querySelector(
        '[role="dialog"][aria-labelledby="opml-preview-title"]',
      ) as HTMLElement | null;
      expect(confirmOpmlDialog).not.toBeNull();
      const confirmBtn = Array.from(
        confirmOpmlDialog!.querySelectorAll<HTMLButtonElement>('button'),
      ).find((button) => /import\s+1\s+feed/i.test(button.textContent ?? ''));
      expect(confirmBtn).toBeDefined();
      confirmBtn!.click();
      await vi.waitFor(async () => {
        await tick();
        flushSync();
        expect(env.document.activeElement).toBe(viewBlogrollBtn);
      });

      expect(
        env.container.querySelector(
          '[role="dialog"][aria-labelledby="opml-preview-title"]',
        ),
      ).toBeNull();
      expect(isInert(addFeedBackdrop)).toBe(false);
      expect(addFeedDialog!.getAttribute('aria-modal')).toBe('true');
      expect(offlineMocks.reconcileCachedFeed).toHaveBeenCalledWith(
        'user-42',
        'feed-friend-1',
        expect.objectContaining({
          type: 'update',
          enabled: true,
          title: 'Friend Blog',
        }),
      );

      // Second Escape: dismisses Add New Feed and restores focus to its opener
      env.document.dispatchEvent(
        new env.window.KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        }),
      );
      for (let i = 0; i < 4; i++) {
        await tick();
        await Promise.resolve();
      }
      flushSync();

      expect(
        env.container.querySelector(
          '[role="dialog"][aria-labelledby="add-feed-title"]',
        ),
      ).toBeNull();
      expect(env.document.activeElement).toBe(openerBtn);
    } finally {
      if (previousImpl) {
        mockedImportOpmlUrlWithToasts.mockImplementation(previousImpl);
      } else {
        mockedImportOpmlUrlWithToasts.mockImplementation(async () => undefined);
      }
      if (originalEventSource === undefined) {
        delete (globalThis as unknown as Record<string, unknown>).EventSource;
      } else {
        globalThis.EventSource = originalEventSource;
      }
    }
  });
});
