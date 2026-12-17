import { flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setupDomTestEnv, type DomTestEnv } from '#lib/test-utils/dom.ts';
import { createReactiveBox } from '#lib/test-utils/reactive-props.svelte.ts';
import { SHORTCUT_SHELL_CONTEXT_KEY } from '#lib/utils/keyboard-shortcuts.ts';
import {
  AI_SUMMARY_TIMEOUT_NOTICE,
  OFFLINE_AI_SUMMARY_NOTICE,
  READER_OFFLINE_ABORT_REASON,
  READER_SUMMARY_FETCH_TIMEOUT_MS,
} from '#lib/client/reader-crawl.ts';
import type { OfflineArticle } from '#lib/offline/types.ts';

const navMocks = vi.hoisted(() => ({
  beforeNavigate: vi.fn(),
  goto: vi.fn<(href: string, opts?: Record<string, unknown>) => Promise<void>>(
    async () => undefined,
  ),
  invalidate: vi.fn(async () => undefined),
  refreshAll: vi.fn(async () => undefined),
}));

const csrfMocks = vi.hoisted(() => ({
  fetchWithCsrf: vi.fn(),
}));

const offlineState = vi.hoisted(() => {
  const articles = new Map<string, OfflineArticle>();
  return {
    articles,
    reset() {
      articles.clear();
    },
  };
});

const offlineMocks = vi.hoisted(() => ({
  OFFLINE_ARTICLES_CHANGED_EVENT: 'feed-me-maybe:offline-articles-changed',
  getCachedArticles: vi.fn(async () => [...offlineState.articles.values()]),
  cacheArticles: vi.fn(async (_scope: string, items: OfflineArticle[]) => {
    for (const item of items) {
      const prev = offlineState.articles.get(item.id);
      offlineState.articles.set(item.id, {
        ...(prev ?? {}),
        ...item,
        ai_summary:
          typeof item.ai_summary === 'string' && item.ai_summary.trim()
            ? item.ai_summary
            : (prev?.ai_summary ?? item.ai_summary),
      });
    }
  }),
  enqueueOfflineMutation: vi.fn(async () => undefined),
  clearSupersededOfflineMutations: vi.fn(async () => []),
  applyMutationToCachedArticle: vi.fn(async () => undefined),
  advanceServerStateWatermark: vi.fn(async () => undefined),
}));

const pageState = vi.hoisted(() => ({
  page: {
    url: new URL('http://localhost/articles/art-1'),
    route: { id: '/articles/[id]' as string | null },
    data: {
      userId: 'admin',
      sessionId: 'sess-summarize',
      globalSettings: {
        articleOpenMode: 'app',
        hideOnOpen: false,
      },
    } as Record<string, unknown>,
  },
}));

vi.mock('$app/navigation', () => navMocks);
vi.mock('$app/state', () => pageState);
vi.mock('#lib/client/csrf.ts', () => ({
  fetchWithCsrf: csrfMocks.fetchWithCsrf,
}));
vi.mock('#lib/offline/index.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('#lib/offline/index.ts')>();
  return {
    ...actual,
    ...offlineMocks,
  };
});

import ReaderPage from './+page.svelte';

function makeArticle(overrides: Record<string, unknown> = {}) {
  return {
    id: 'art-1',
    url: 'https://example.com/art-1',
    title: 'Designing Resilient Local-First Sync Queues',
    author: 'Ada Lovelace',
    summary: 'Short feed teaser.',
    content: '<p>Full body paragraph about local-first sync queues.</p>',
    body_origin: 'crawled',
    feed_id: 'feed-1',
    feed_title: 'Systems Engineering Weekly',
    feed_category: 'Tech',
    read: false,
    saved: false,
    hidden: false,
    hide_reason: null,
    rejected: false,
    thumbs_up: false,
    boosted: false,
    thumbs_down: false,
    ai_summary: null,
    ...overrides,
  };
}

function createStorageMock(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.has(key) ? (map.get(key) ?? null) : null;
    },
    key(index: number) {
      return Array.from(map.keys())[index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, String(value));
    },
  };
}

function setOnline(online: boolean) {
  Object.defineProperty(globalThis.navigator, 'onLine', {
    configurable: true,
    value: online,
  });
}

async function flushAsync(turns = 6) {
  for (let i = 0; i < turns; i += 1) {
    await tick();
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

describe('reader manual summarization UX, error recovery, focus, and offline cache', () => {
  let dom: DomTestEnv;
  let host: HTMLDivElement;
  let mounted: ReturnType<typeof mount> | null = null;

  beforeEach(() => {
    dom = setupDomTestEnv();
    const localStorageMock = createStorageMock();
    const sessionStorageMock = createStorageMock();
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      writable: true,
      value: localStorageMock,
    });
    Object.defineProperty(globalThis, 'sessionStorage', {
      configurable: true,
      writable: true,
      value: sessionStorageMock,
    });
    Object.defineProperty(dom.window, 'localStorage', {
      configurable: true,
      writable: true,
      value: localStorageMock,
    });
    Object.defineProperty(dom.window, 'sessionStorage', {
      configurable: true,
      writable: true,
      value: sessionStorageMock,
    });
    Object.defineProperty(dom.window, 'scrollTo', {
      configurable: true,
      value: vi.fn(),
    });
    Object.defineProperty(globalThis, 'scrollTo', {
      configurable: true,
      value: vi.fn(),
    });
    Object.defineProperty(dom.window, 'matchMedia', {
      configurable: true,
      value: vi.fn(() => ({
        matches: false,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    });

    offlineState.reset();
    navMocks.beforeNavigate.mockReset();
    navMocks.goto.mockReset().mockResolvedValue(undefined);
    navMocks.invalidate.mockReset().mockResolvedValue(undefined);
    navMocks.refreshAll.mockReset().mockResolvedValue(undefined);
    csrfMocks.fetchWithCsrf.mockReset();
    offlineMocks.getCachedArticles.mockClear();
    offlineMocks.cacheArticles.mockClear();
    pageState.page.url = new URL('http://localhost/articles/art-1');
    pageState.page.data = {
      userId: 'admin',
      sessionId: 'sess-summarize',
      globalSettings: {
        articleOpenMode: 'app',
        hideOnOpen: false,
      },
    };
    setOnline(true);

    host = dom.document.createElement('div');
    dom.document.body.appendChild(host);
  });

  afterEach(async () => {
    if (mounted) {
      await unmount(mounted);
      mounted = null;
    }
    dom.cleanup();
  });

  function mountReader(initialData: Record<string, unknown>) {
    const dataBox = createReactiveBox(initialData);
    const context = new Map<unknown, unknown>([
      [
        SHORTCUT_SHELL_CONTEXT_KEY,
        {
          registerViewHandler: vi.fn(() => () => undefined),
        },
      ],
    ]);
    mounted = mount(ReaderPage, {
      target: host,
      props: {
        get data() {
          return dataBox.current;
        },
      } as never,
      context,
    });
    flushSync();
    return {
      setData(next: Record<string, unknown>) {
        dataBox.current = next;
        flushSync();
      },
    };
  }

  it('places the d shortcut badge directly after full-text controls and relabels the single toolbar button to Regenerate when a summary exists', async () => {
    csrfMocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json({ ai_summary: 'Generated summary bullet.' }),
    );

    mountReader({
      article: makeArticle(),
      canSummarize: true,
      effectiveMode: 'app',
    });

    const dBadge = host.querySelector('kbd[title="Shortcut: d"]');
    const summarizeBtn = host.querySelector<HTMLButtonElement>(
      '[data-summarize-article]',
    );
    expect(dBadge).not.toBeNull();
    expect(summarizeBtn).not.toBeNull();

    // The `d` keycap sits inside the toolbar action group immediately before the summarize button
    expect(dBadge!.parentElement).toBe(summarizeBtn!.parentElement);
    expect(dBadge!.nextElementSibling).toBe(summarizeBtn);
    expect(dBadge!.previousElementSibling?.textContent).toContain(
      'Refresh full text',
    );

    // Before summary exists, toolbar button reads "Summarize" + Shift+G
    expect(summarizeBtn!.textContent).toContain('Summarize');
    expect(summarizeBtn!.textContent).toContain('Shift+G');
    expect(host.querySelector('[data-ai-summary-card]')).toBeNull();

    // Trigger summarize
    summarizeBtn!.click();
    await flushAsync();

    // Summary card renders clean read-only prose without a duplicate header Regenerate button
    const summaryCard = host.querySelector('[data-ai-summary-card]');
    expect(summaryCard).not.toBeNull();
    expect(summaryCard!.textContent).toContain('Generated summary bullet.');
    expect(summaryCard!.querySelector('[data-regenerate-summary]')).toBeNull();

    // Only one summarize/regenerate trigger exists on the page, anchored in the toolbar and relabeled to Regenerate
    expect(host.querySelectorAll('[data-summarize-article]').length).toBe(1);
    expect(host.querySelectorAll('[data-regenerate-summary]').length).toBe(0);
    expect(summarizeBtn!.textContent).toContain('Regenerate');
    expect(summarizeBtn!.textContent).toContain('Shift+G');
  });

  it('renders consolidated error recovery controls for 401, 409, 422, and 429 with static cooldown timestamp', async () => {
    const futureRetryAt = Date.now() + 10 * 60_000;
    const expectedTime = new Intl.DateTimeFormat(undefined, {
      hour: 'numeric',
      minute: '2-digit',
    }).format(new Date(futureRetryAt));

    csrfMocks.fetchWithCsrf
      // 1) 401 Unauthorized
      .mockResolvedValueOnce(
        Response.json({ error: 'Unauthorized' }, { status: 401 }),
      )
      // 2) 409 AI provider not configured
      .mockResolvedValueOnce(
        Response.json(
          { error: 'Configure an AI provider before summarizing.' },
          { status: 409 },
        ),
      )
      // 3) 422 non-retryable
      .mockResolvedValueOnce(
        Response.json(
          {
            error: 'Article does not contain readable text to summarize.',
            retryable: false,
          },
          { status: 422 },
        ),
      )
      // 4) 429 provider cooldown with retryAt
      .mockResolvedValueOnce(
        Response.json(
          {
            error: 'AI provider is temporarily cooling down.',
            retryable: true,
            retryAt: futureRetryAt,
          },
          { status: 429 },
        ),
      );

    mountReader({
      article: makeArticle({ ai_summary: 'Existing summary prose.' }),
      canSummarize: true,
      effectiveMode: 'app',
    });

    const summarizeBtn = host.querySelector<HTMLButtonElement>(
      '[data-summarize-article]',
    )!;

    // 1. 401 -> Sign in link, no Retry, single alert banner outside summary card
    summarizeBtn.click();
    await flushAsync();
    let alerts = host.querySelectorAll('[data-summarize-error]');
    expect(alerts.length).toBe(1);
    expect(
      host
        .querySelector('[data-ai-summary-card]')
        ?.querySelector('[data-summarize-error]'),
    ).toBeNull();
    expect(alerts[0]!.textContent).toContain('Session expired');
    expect(alerts[0]!.querySelector('a')?.textContent?.trim()).toBe('Sign in');
    expect(alerts[0]!.querySelector('[data-retry-summarize]')).toBeNull();

    // 2. 409 -> Open AI settings link pointing to /settings/ai
    summarizeBtn.click();
    await flushAsync();
    alerts = host.querySelectorAll('[data-summarize-error]');
    expect(alerts.length).toBe(1);
    const settingsLink = alerts[0]!.querySelector<HTMLAnchorElement>(
      'a[href="/settings/ai"]',
    );
    expect(settingsLink).not.toBeNull();
    expect(settingsLink!.textContent?.trim()).toBe('Open AI settings');

    // 3. 422 -> omits Retry button
    summarizeBtn.click();
    await flushAsync();
    alerts = host.querySelectorAll('[data-summarize-error]');
    expect(alerts.length).toBe(1);
    expect(alerts[0]!.textContent).toContain(
      'Article does not contain readable text to summarize.',
    );
    expect(alerts[0]!.querySelector('[data-retry-summarize]')).toBeNull();
    expect(alerts[0]!.querySelector('a[href="/settings/ai"]')).toBeNull();

    // 4. 429 -> displays formatted static cooldown time and Retry button
    summarizeBtn.click();
    await flushAsync();
    alerts = host.querySelectorAll('[data-summarize-error]');
    expect(alerts.length).toBe(1);
    expect(alerts[0]!.textContent).toContain(
      `AI provider is temporarily cooling down. Try again after ${expectedTime}.`,
    );
    expect(alerts[0]!.querySelector('[data-retry-summarize]')).not.toBeNull();
  });

  it('restores keyboard focus to the persistent toolbar summarize button when Retry or stale-summary Regenerate unmounts', async () => {
    // First attempt fails with 429 -> Retry button mounts. Clicking Retry succeeds -> focus restores to toolbar button.
    csrfMocks.fetchWithCsrf
      .mockResolvedValueOnce(
        Response.json(
          {
            error: 'Temporary provider outage.',
            retryable: true,
          },
          { status: 502 },
        ),
      )
      .mockResolvedValueOnce(
        Response.json({ ai_summary: 'Recovered summary after retry.' }),
      );

    mountReader({
      article: makeArticle(),
      canSummarize: true,
      effectiveMode: 'app',
    });

    const summarizeBtn = host.querySelector<HTMLButtonElement>(
      '[data-summarize-article]',
    )!;
    summarizeBtn.click();
    await flushAsync();

    const retryBtn = host.querySelector<HTMLButtonElement>(
      '[data-retry-summarize]',
    )!;
    expect(retryBtn).not.toBeNull();
    retryBtn.focus();
    expect(dom.document.activeElement).toBe(retryBtn);

    retryBtn.click();
    await flushAsync();

    expect(dom.document.activeElement).toBe(summarizeBtn);
    expect(host.querySelector('[data-ai-summary-card]')?.textContent).toContain(
      'Recovered summary after retry.',
    );
  });

  it('restores keyboard focus to the persistent toolbar button after stale-summary Regenerate unmounts', async () => {
    csrfMocks.fetchWithCsrf
      // Full-text fetch upgrades body so stale-summary banner appears
      .mockResolvedValueOnce(
        Response.json({
          content:
            '<p>Expanded full text body that differs from initial teaser.</p>',
        }),
      )
      // Stale-summary Regenerate fails with 422 (no Retry button) -> focus still restores to toolbar button
      .mockResolvedValueOnce(
        Response.json(
          {
            error: 'Skipped article.',
            retryable: false,
          },
          { status: 422 },
        ),
      );

    mountReader({
      article: makeArticle({
        body_origin: 'feed',
        content: '<p>Initial short feed body.</p>',
        ai_summary: 'Old teaser summary.',
      }),
      canSummarize: true,
      effectiveMode: 'app',
    });

    const fetchBtn = host.querySelector<HTMLButtonElement>(
      'button[title="Fetch full text (d)"]',
    )!;
    fetchBtn.click();
    await flushAsync();

    const staleBanner = host.querySelector('[data-ai-summary-stale]');
    expect(staleBanner).not.toBeNull();
    const staleRegenerateBtn = staleBanner!.querySelector<HTMLButtonElement>(
      '[data-regenerate-summary]',
    )!;
    staleRegenerateBtn.focus();
    expect(dom.document.activeElement).toBe(staleRegenerateBtn);

    staleRegenerateBtn.click();
    await flushAsync();

    const summarizeBtn = host.querySelector<HTMLButtonElement>(
      '[data-summarize-article]',
    )!;
    expect(dom.document.activeElement).toBe(summarizeBtn);
  });

  it('persists generated ai_summary to IndexedDB and hydrates it offline while blocking live summarize requests when isOfflineReader is true', async () => {
    csrfMocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json({
        ai_summary: 'Cached offline AI summary prose.',
      }),
    );

    // 1. Online: generate summary and confirm it is persisted to IndexedDB
    mountReader({
      article: makeArticle(),
      canSummarize: true,
      effectiveMode: 'app',
    });

    const summarizeBtn = host.querySelector<HTMLButtonElement>(
      '[data-summarize-article]',
    )!;
    summarizeBtn.click();
    await flushAsync();

    expect(offlineMocks.cacheArticles).toHaveBeenCalled();
    expect(offlineState.articles.get('art-1')?.ai_summary).toBe(
      'Cached offline AI summary prose.',
    );

    await unmount(mounted!);
    mounted = null;
    csrfMocks.fetchWithCsrf.mockReset();

    // 2. Reopen offline (synthetic fallback hydrates from IndexedDB): cached ai_summary displays and live summarize is blocked
    setOnline(false);
    mountReader({
      article: {
        id: 'art-1',
        url: '',
        title: '',
        summary: null,
        content: null,
        ai_summary: null,
        read: false,
        saved: false,
        hidden: false,
        thumbs_up: false,
        boosted: false,
        thumbs_down: false,
      },
      offlineFallback: true,
      canSummarize: true,
      effectiveMode: 'app',
    });
    await flushAsync();

    expect(host.querySelector('[data-ai-summary-card]')?.textContent).toContain(
      'Cached offline AI summary prose.',
    );

    // Even if navigator.onLine flips back to true while still in offline-hydrated mode (isOfflineReader === true),
    // manual summarize must still block without sending a network request.
    setOnline(true);
    const offlineRegenerateBtn = host.querySelector<HTMLButtonElement>(
      '[data-summarize-article]',
    )!;
    expect(offlineRegenerateBtn.textContent).toContain('Regenerate');
    offlineRegenerateBtn.click();
    await flushAsync();

    expect(csrfMocks.fetchWithCsrf).not.toHaveBeenCalled();
    expect(host.querySelector('[data-summarize-error]')?.textContent).toContain(
      'You are offline. Reconnect to generate an AI summary.',
    );
  });

  it('hides the Retry button when a 502 summarize error returns retryable: false (e.g. truncation, refusal, or safe-fetch block)', async () => {
    csrfMocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json(
        {
          error: 'AI provider returned truncated JSON at output token limit',
          retryable: false,
        },
        { status: 502 },
      ),
    );

    mountReader({
      article: makeArticle(),
      canSummarize: true,
      effectiveMode: 'app',
    });

    const summarizeBtn = host.querySelector<HTMLButtonElement>(
      '[data-summarize-article]',
    )!;
    summarizeBtn.click();
    await flushAsync();

    const alert = host.querySelector('[data-summarize-error]');
    expect(alert).not.toBeNull();
    expect(alert!.textContent).toContain(
      'AI provider returned truncated JSON at output token limit',
    );
    expect(alert!.querySelector('[data-retry-summarize]')).toBeNull();
  });

  it('passes timeoutMs to summarize requests, surfaces retryable TimeoutError notices, and aborts in-flight summaries on offline transitions', async () => {
    mountReader({
      article: makeArticle(),
      canSummarize: true,
      effectiveMode: 'app',
    });

    const summarizeBtn = host.querySelector<HTMLButtonElement>(
      '[data-summarize-article]',
    )!;
    expect(summarizeBtn).not.toBeNull();

    // 1. TimeoutError resets summarizing, unlocks the button, and shows a retryable timeout notice
    csrfMocks.fetchWithCsrf.mockRejectedValueOnce(
      new DOMException('The operation timed out.', 'TimeoutError'),
    );

    summarizeBtn.click();
    await flushAsync();

    expect(csrfMocks.fetchWithCsrf).toHaveBeenCalledWith(
      '/api/articles/art-1/summarize',
      expect.objectContaining({
        method: 'POST',
        signal: expect.any(AbortSignal),
        timeoutMs: READER_SUMMARY_FETCH_TIMEOUT_MS,
      }),
    );
    expect(summarizeBtn.getAttribute('aria-busy')).toBe('false');
    expect(summarizeBtn.getAttribute('aria-disabled')).toBe('false');

    const timeoutAlert = host.querySelector('[data-summarize-error]');
    expect(timeoutAlert).not.toBeNull();
    expect(timeoutAlert!.textContent).toContain(AI_SUMMARY_TIMEOUT_NOTICE);
    const retryBtn = timeoutAlert!.querySelector<HTMLButtonElement>(
      '[data-retry-summarize]',
    );
    expect(retryBtn).not.toBeNull();

    // 2. Going offline while summarizing aborts the controller, unlocks the button, and shows the offline notice
    let capturedSignal: AbortSignal | undefined;
    csrfMocks.fetchWithCsrf.mockImplementationOnce(
      (_url: string, init?: { signal?: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          capturedSignal = init?.signal;
          init?.signal?.addEventListener('abort', () => {
            reject(
              init.signal?.reason ?? new DOMException('Aborted', 'AbortError'),
            );
          });
        }),
    );

    retryBtn!.click();
    flushSync();
    expect(summarizeBtn.getAttribute('aria-busy')).toBe('true');
    expect(summarizeBtn.getAttribute('aria-disabled')).toBe('true');
    expect(capturedSignal?.aborted).toBe(false);

    setOnline(false);
    dom.window.dispatchEvent(new dom.window.Event('offline'));
    await flushAsync();

    expect(capturedSignal?.aborted).toBe(true);
    expect(capturedSignal?.reason).toBe(READER_OFFLINE_ABORT_REASON);
    expect(summarizeBtn.getAttribute('aria-busy')).toBe('false');
    expect(summarizeBtn.getAttribute('aria-disabled')).toBe('false');

    const offlineAlert = host.querySelector('[data-summarize-error]');
    expect(offlineAlert).not.toBeNull();
    expect(offlineAlert!.textContent).toContain(OFFLINE_AI_SUMMARY_NOTICE);
    const offlineRetryBtn = offlineAlert!.querySelector<HTMLButtonElement>(
      '[data-retry-summarize]',
    );
    expect(offlineRetryBtn).not.toBeNull();

    // 3. Reconnecting allows retrying immediately
    setOnline(true);
    dom.window.dispatchEvent(new dom.window.Event('online'));
    csrfMocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json({ ai_summary: 'Summary generated after reconnect.' }),
    );

    offlineRetryBtn!.click();
    await flushAsync();

    expect(host.querySelector('[data-ai-summary-card]')?.textContent).toContain(
      'Summary generated after reconnect.',
    );
    expect(host.querySelector('[data-summarize-error]')).toBeNull();
  });
});
