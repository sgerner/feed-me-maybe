import { flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ARTICLE_SNOOZE_PRESETS } from '#lib/article-snooze.ts';
import { getToasts, removeToast } from '#lib/stores/toast.svelte.ts';
import { setupDomTestEnv, type DomTestEnv } from '#lib/test-utils/dom.ts';
import { createReactiveProps } from '#lib/test-utils/reactive-props.svelte.ts';
import {
  SHORTCUT_SHELL_CONTEXT_KEY,
  type ShortcutKeyEvent,
  type ShortcutShellContext,
  type ShortcutViewRegistration,
} from '#lib/utils/keyboard-shortcuts.ts';

const navMocks = vi.hoisted(() => ({
  goto: vi.fn(async () => undefined),
  invalidate: vi.fn(async () => undefined),
  refreshAll: vi.fn(async () => undefined),
}));

const csrfMocks = vi.hoisted(() => ({
  fetchWithCsrf: vi.fn(),
}));

const offlineMocks = vi.hoisted(() => ({
  applyMutationsToCachedArticles: vi.fn(async () => undefined),
  applyMutationToCachedArticle: vi.fn(async () => undefined),
  cacheArticles: vi.fn(async () => undefined),
  clearSupersededOfflineMutations: vi.fn(async () => undefined),
  enqueueOfflineMutation: vi.fn(async () => ({})),
  getCachedArticleById: vi.fn(async () => null),
  getCachedArticles: vi.fn(async () => []),
  getCachedHistoryArticles: vi.fn(async () => []),
  getCachedOfflineGlobalSettings: vi.fn(() => undefined),
  hasSyntheticOfflineFallback: vi.fn(() => false),
  matchesOfflineVisibility: vi.fn(() => true),
  OFFLINE_PRIVATE_DATA_CLEARED_EVENT: 'feed-me-maybe:private-data-cleared',
  reconcileArticlesWithOfflineState: vi.fn(
    async (_scope: string, items: unknown[]) => items,
  ),
  reconcileMutedArticlesInCache: vi.fn(async () => undefined),
  updateCachedArticleSnoozedUntil: vi.fn(async () => undefined),
}));

const pageState = vi.hoisted(() => ({
  page: {
    url: new URL('http://localhost/inbox'),
    data: {
      sessionId: 'sess-1',
      userId: 'admin',
      feeds: [],
      totalFeeds: 1,
      pausedFeeds: 0,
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
vi.mock('#lib/offline/index.ts', () => offlineMocks);

import ArticleList from './ArticleList.svelte';

function makeArticle(
  id: string,
  index: number,
  overrides: Record<string, unknown> = {},
) {
  return {
    id,
    url: `https://example.com/${id}`,
    title: `Article ${index}`,
    feed_id: 'feed-1',
    feed_title: 'Example Feed',
    published_at: Date.now() - index * 60_000,
    read: false,
    saved: false,
    hidden: false,
    snoozed_until: null,
    thumbs_up: false,
    thumbs_down: false,
    ...overrides,
  };
}

function makeShortcutEvent(
  key: string,
  overrides: Partial<ShortcutKeyEvent> = {},
): ShortcutKeyEvent {
  return {
    key,
    shiftKey: false,
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    isComposing: false,
    repeat: false,
    defaultPrevented: false,
    target: document.body,
    preventDefault: vi.fn(),
    ...overrides,
  };
}

function createShortcutShellMock() {
  let registered: ShortcutViewRegistration | null = null;
  const context: ShortcutShellContext = {
    registerViewHandler: (handler) => {
      registered = handler;
      return () => {
        if (registered === handler) registered = null;
      };
    },
    focusMainContent: vi.fn(),
  };
  return {
    context,
    getHandler: () => registered,
  };
}

function mockArticleStateSuccess(
  articleIds: string[],
  afterPatch: Record<string, unknown>,
  operationId = 'op-batch-1',
) {
  return Response.json({
    operationId,
    changes: articleIds.map((articleId) => ({
      articleId,
      changed: true,
      after: {
        read: false,
        saved: false,
        hidden: false,
        snoozedUntil: null,
        thumbsUp: false,
        thumbsDown: false,
        ...afterPatch,
      },
    })),
  });
}

function dispatchClick(
  el: HTMLElement | null,
  options: { shiftKey?: boolean } = {},
): void {
  if (!el) throw new Error('Expected element to click');
  const event = new MouseEvent('click', {
    bubbles: true,
    cancelable: true,
    shiftKey: Boolean(options.shiftKey),
  });
  if (options.shiftKey && !event.shiftKey) {
    Object.defineProperty(event, 'shiftKey', { value: true });
  }
  el.dispatchEvent(event);
}

async function flushAsync(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
  flushSync();
  await tick();
}

describe('ArticleList multi-select mode and sticky batch triage bar', () => {
  let domEnv: DomTestEnv;
  let mounted: Record<string, unknown> | null = null;

  beforeEach(() => {
    domEnv = setupDomTestEnv();
    vi.clearAllMocks();
    pageState.page.url = new URL('http://localhost/inbox');
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        observe = vi.fn();
        unobserve = vi.fn();
        disconnect = vi.fn();
      },
    );
    if (!domEnv.window.HTMLElement.prototype.scrollIntoView) {
      domEnv.window.HTMLElement.prototype.scrollIntoView = vi.fn();
    }
    for (const toast of [...getToasts()]) {
      removeToast(toast.id);
    }
  });

  afterEach(async () => {
    if (mounted) {
      await unmount(mounted);
      mounted = null;
    }
    for (const toast of [...getToasts()]) {
      removeToast(toast.id);
    }
    vi.unstubAllGlobals();
    domEnv.cleanup();
  });

  it('renders checkboxes and sticky batch bar only when selectMode is active, supporting single clicks and Shift+Click range select', async () => {
    const props = createReactiveProps({
      articles: [
        makeArticle('a1', 1),
        makeArticle('a2', 2),
        makeArticle('a3', 3),
        makeArticle('a4', 4),
        makeArticle('a5', 5),
      ],
      selectMode: false,
      showInfiniteScroll: false,
    });

    mounted = mount(ArticleList, {
      target: domEnv.container,
      props,
    });
    await tick();

    expect(
      domEnv.container.querySelector('[data-batch-triage-bar]'),
    ).toBeNull();
    expect(
      domEnv.container.querySelectorAll('[data-article-select-checkbox]')
        .length,
    ).toBe(0);

    props.selectMode = true;
    flushSync();
    await tick();

    const bar = domEnv.container.querySelector('[data-batch-triage-bar]');
    expect(bar).not.toBeNull();
    expect(
      bar?.querySelector('[data-batch-selected-count]')?.textContent?.trim(),
    ).toBe('0 selected');

    // Action buttons disabled at 0 selected
    const readBtn = bar?.querySelector(
      '[data-batch-action="read"]',
    ) as HTMLButtonElement;
    const unreadBtn = bar?.querySelector(
      '[data-batch-action="unread"]',
    ) as HTMLButtonElement;
    const saveBtn = bar?.querySelector(
      '[data-batch-action="save"]',
    ) as HTMLButtonElement;
    const snoozeBtn = bar?.querySelector(
      '[data-batch-snooze-trigger]',
    ) as HTMLButtonElement;
    const hideBtn = bar?.querySelector(
      '[data-batch-action="hide"]',
    ) as HTMLButtonElement;
    expect(readBtn.disabled).toBe(true);
    expect(unreadBtn.disabled).toBe(true);
    expect(saveBtn.disabled).toBe(true);
    expect(snoozeBtn.disabled).toBe(true);
    expect(hideBtn.disabled).toBe(true);

    const checkboxes = Array.from(
      domEnv.container.querySelectorAll<HTMLInputElement>(
        '[data-article-select-checkbox]',
      ),
    );
    expect(checkboxes.length).toBe(5);
    expect(checkboxes[0].getAttribute('aria-label')).toBe('Select Article 1');

    // Click first card checkbox
    dispatchClick(checkboxes[0]);
    flushSync();
    await tick();

    expect(
      bar?.querySelector('[data-batch-selected-count]')?.textContent?.trim(),
    ).toBe('1 selected');
    expect(checkboxes[0].checked).toBe(true);
    expect(readBtn.disabled).toBe(false);

    // Shift+Click fourth card checkbox to select a1..a4
    dispatchClick(checkboxes[3], { shiftKey: true });
    flushSync();
    await tick();

    expect(
      bar?.querySelector('[data-batch-selected-count]')?.textContent?.trim(),
    ).toBe('4 selected');
    expect(checkboxes.map((cb) => cb.checked)).toEqual([
      true,
      true,
      true,
      true,
      false,
    ]);

    // Toggle off second item individually
    dispatchClick(checkboxes[1]);
    flushSync();
    await tick();

    expect(
      bar?.querySelector('[data-batch-selected-count]')?.textContent?.trim(),
    ).toBe('3 selected');
    expect(checkboxes[1].checked).toBe(false);

    // Select all loaded
    const selectAllBtn = bar?.querySelector(
      '[data-batch-select-all]',
    ) as HTMLButtonElement;
    selectAllBtn.click();
    flushSync();
    await tick();

    expect(
      bar?.querySelector('[data-batch-selected-count]')?.textContent?.trim(),
    ).toBe('5 selected');
    expect(checkboxes.every((cb) => cb.checked)).toBe(true);
  });

  it('toggles focused selection with x and exits select mode with Esc while preserving x as dislike-and-hide when select mode is off', async () => {
    const shell = createShortcutShellMock();
    const props = createReactiveProps({
      articles: [makeArticle('a1', 1), makeArticle('a2', 2)],
      selectMode: true,
      showInfiniteScroll: false,
    });

    mounted = mount(ArticleList, {
      target: domEnv.container,
      props,
      context: new Map([[SHORTCUT_SHELL_CONTEXT_KEY, shell.context]]),
    });
    await tick();

    const handler = shell.getHandler();
    expect(handler).not.toBeNull();

    // Navigate with j to focus first article, then press x to select it
    expect(handler?.onShortcut?.(makeShortcutEvent('j'))).toBe(true);
    flushSync();
    expect(handler?.onShortcut?.(makeShortcutEvent('x'))).toBe(true);
    flushSync();
    await tick();

    expect(
      domEnv.container
        .querySelector('[data-batch-selected-count]')
        ?.textContent?.trim(),
    ).toBe('1 selected');
    expect(csrfMocks.fetchWithCsrf).not.toHaveBeenCalled();

    // Pressing x again unselects it
    expect(handler?.onShortcut?.(makeShortcutEvent('x'))).toBe(true);
    flushSync();
    await tick();
    expect(
      domEnv.container
        .querySelector('[data-batch-selected-count]')
        ?.textContent?.trim(),
    ).toBe('0 selected');

    // Select again, then press Esc via shortcut shell -> clears selection and exits select mode
    expect(handler?.onShortcut?.(makeShortcutEvent('x'))).toBe(true);
    flushSync();
    await tick();
    expect(handler?.onEscape?.(makeShortcutEvent('Escape'))).toBe(true);
    flushSync();
    await tick();

    expect(props.selectMode).toBe(false);
    expect(
      domEnv.container.querySelector('[data-batch-triage-bar]'),
    ).toBeNull();

    // With selectMode off, x triggers dislike-and-hide (reject)
    csrfMocks.fetchWithCsrf.mockResolvedValueOnce(
      mockArticleStateSuccess(['a1'], { hidden: true, thumbsDown: true }),
    );
    expect(handler?.onShortcut?.(makeShortcutEvent('x'))).toBe(true);
    await tick();

    expect(csrfMocks.fetchWithCsrf).toHaveBeenCalledTimes(1);
    const [, init] = csrfMocks.fetchWithCsrf.mock.calls[0] as [
      string,
      RequestInit,
    ];
    expect(JSON.parse(String(init.body))).toMatchObject({
      articleId: 'a1',
      action: 'reject',
    });

    // Also verify Escape directly on a focused checkbox exits select mode
    props.selectMode = true;
    flushSync();
    await tick();
    const cb = domEnv.container.querySelector<HTMLInputElement>(
      '[data-article-select-checkbox]',
    );
    expect(cb).not.toBeNull();
    cb?.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      }),
    );
    flushSync();
    await tick();
    expect(props.selectMode).toBe(false);
  });

  it('executes Hide, Snooze (with ARTICLE_SNOOZE_PRESETS), Save/Unsave, Mark read, and Mark unread with undo support', async () => {
    pageState.page.url = new URL('http://localhost/');
    const props = createReactiveProps({
      articles: [
        makeArticle('a1', 1, { saved: false, read: false }),
        makeArticle('a2', 2, { saved: false, read: false }),
        makeArticle('a3', 3, { saved: false, read: false }),
      ],
      selectMode: true,
      unreadOnly: false,
      showInfiniteScroll: false,
    });

    mounted = mount(ArticleList, {
      target: domEnv.container,
      props,
    });
    await tick();

    // 1. Select a1 and a2, click Save
    const selectIds = (ids: string[]) => {
      for (const id of ids) {
        const cb = domEnv.container.querySelector<HTMLInputElement>(
          `[data-article-select-checkbox="${id}"]`,
        );
        dispatchClick(cb);
      }
      flushSync();
    };

    selectIds(['a1', 'a2']);
    await tick();

    csrfMocks.fetchWithCsrf.mockResolvedValueOnce(
      mockArticleStateSuccess(['a1', 'a2'], { saved: true }, 'op-save-1'),
    );
    (
      domEnv.container.querySelector(
        '[data-batch-action="save"]',
      ) as HTMLButtonElement
    ).click();
    await flushAsync();

    expect(csrfMocks.fetchWithCsrf).toHaveBeenCalledTimes(1);
    expect(
      JSON.parse(
        String(
          (csrfMocks.fetchWithCsrf.mock.calls[0]?.[1] as RequestInit).body,
        ),
      ),
    ).toMatchObject({
      articleIds: ['a1', 'a2'],
      action: 'save',
    });
    expect(props.articles[0].saved).toBe(true);
    expect(props.articles[1].saved).toBe(true);

    // 2. Selecting already-saved a1 & a2 switches Save button to Unsave
    selectIds(['a1', 'a2']);
    await tick();
    const unsaveBtn = domEnv.container.querySelector(
      '[data-batch-action="unsave"]',
    ) as HTMLButtonElement;
    expect(unsaveBtn).not.toBeNull();
    expect(unsaveBtn.textContent?.trim()).toBe('Unsave');

    csrfMocks.fetchWithCsrf.mockResolvedValueOnce(
      mockArticleStateSuccess(['a1', 'a2'], { saved: false }, 'op-unsave-1'),
    );
    unsaveBtn.click();
    await flushAsync();
    expect(props.articles[0].saved).toBe(false);
    expect(props.articles[1].saved).toBe(false);

    // 3. Open Snooze menu and verify all ARTICLE_SNOOZE_PRESETS render, then snooze a1 & a2
    selectIds(['a1', 'a2']);
    await tick();
    (
      domEnv.container.querySelector(
        '[data-batch-snooze-trigger]',
      ) as HTMLButtonElement
    ).click();
    flushSync();
    await tick();

    const presetButtons = Array.from(
      domEnv.container.querySelectorAll<HTMLButtonElement>(
        '[data-batch-snooze-preset]',
      ),
    );
    expect(presetButtons.map((b) => b.dataset.batchSnoozePreset)).toEqual(
      ARTICLE_SNOOZE_PRESETS.map((p) => p.id),
    );

    const snoozeTs = ARTICLE_SNOOZE_PRESETS[1].resolveTimestamp();
    csrfMocks.fetchWithCsrf.mockResolvedValueOnce(
      mockArticleStateSuccess(
        ['a1', 'a2'],
        { snoozedUntil: snoozeTs },
        'op-snooze-1',
      ),
    );
    presetButtons[1].click();
    await flushAsync();

    // Snoozed articles are removed from standard stream
    expect(props.articles.map((a) => a.id)).toEqual(['a3']);
    const snoozeReqBody = JSON.parse(
      String((csrfMocks.fetchWithCsrf.mock.calls[2]?.[1] as RequestInit).body),
    ) as { articleIds: string[]; action: string; snoozed_until: number };
    expect(snoozeReqBody.articleIds).toEqual(['a1', 'a2']);
    expect(snoozeReqBody.action).toBe('snooze');
    expect(typeof snoozeReqBody.snoozed_until).toBe('number');
    expect(snoozeReqBody.snoozed_until).toBeGreaterThan(Date.now());

    // Trigger Undo from the toast and confirm articles are restored
    const snoozeToast = getToasts().at(-1);
    expect(snoozeToast?.action?.label).toBe('Undo');
    csrfMocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json({
        operationId: 'op-snooze-1',
        restoredArticleIds: ['a1', 'a2'],
        conflicts: [],
      }),
    );
    await snoozeToast?.action?.run();
    await flushAsync();
    expect(props.articles.map((a) => a.id)).toEqual(['a1', 'a2', 'a3']);

    // 4. Mark read & Mark unread
    selectIds(['a3']);
    await tick();
    csrfMocks.fetchWithCsrf.mockResolvedValueOnce(
      mockArticleStateSuccess(['a3'], { read: true }, 'op-read-1'),
    );
    (
      domEnv.container.querySelector(
        '[data-batch-action="read"]',
      ) as HTMLButtonElement
    ).click();
    await flushAsync();
    expect(props.articles.find((a) => a.id === 'a3')?.read).toBe(true);

    selectIds(['a3']);
    await tick();
    csrfMocks.fetchWithCsrf.mockResolvedValueOnce(
      mockArticleStateSuccess(['a3'], { read: false }, 'op-unread-1'),
    );
    (
      domEnv.container.querySelector(
        '[data-batch-action="unread"]',
      ) as HTMLButtonElement
    ).click();
    await flushAsync();
    expect(props.articles.find((a) => a.id === 'a3')?.read).toBe(false);

    // 5. Hide removes items and rolls back on non-transient HTTP failure
    selectIds(['a1', 'a2']);
    await tick();
    csrfMocks.fetchWithCsrf.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'Invalid request' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    (
      domEnv.container.querySelector(
        '[data-batch-action="hide"]',
      ) as HTMLButtonElement
    ).click();
    await flushAsync();

    // Rolled back on error
    expect(props.articles.map((a) => a.id)).toEqual(['a1', 'a2', 'a3']);
  });

  it('clears selection and exits selectMode when stream scope/filter props change', async () => {
    const props = createReactiveProps({
      articles: [makeArticle('a1', 1), makeArticle('a2', 2)],
      selectMode: true,
      feedId: 'feed-1' as string | null,
      showInfiniteScroll: false,
    });

    mounted = mount(ArticleList, {
      target: domEnv.container,
      props,
    });
    await tick();

    const cb = domEnv.container.querySelector<HTMLInputElement>(
      '[data-article-select-checkbox="a1"]',
    );
    cb?.dispatchEvent(
      new MouseEvent('click', { bubbles: true, cancelable: true }),
    );
    flushSync();
    await tick();

    expect(
      domEnv.container
        .querySelector('[data-batch-selected-count]')
        ?.textContent?.trim(),
    ).toBe('1 selected');

    props.feedId = 'feed-2';
    flushSync();
    await tick();

    expect(props.selectMode).toBe(false);
    expect(
      domEnv.container.querySelector('[data-batch-triage-bar]'),
    ).toBeNull();
  });

  it('omits batch Hide on the Saved view', async () => {
    mounted = mount(ArticleList, {
      target: domEnv.container,
      props: {
        articles: [makeArticle('a1', 1, { saved: true })],
        selectMode: true,
        savedOnly: true,
        showInfiniteScroll: false,
      },
    });
    await tick();

    expect(
      domEnv.container.querySelector('[data-batch-action="unsave"]'),
    ).not.toBeNull();
    expect(
      domEnv.container.querySelector('[data-batch-action="hide"]'),
    ).toBeNull();
  });

  it('moves focus to the card link after a pointer click on its checkbox only', async () => {
    mounted = mount(ArticleList, {
      target: domEnv.container,
      props: {
        articles: [makeArticle('a1', 1)],
        selectMode: true,
        showInfiniteScroll: false,
      },
    });
    await tick();
    const cb = domEnv.container.querySelector<HTMLInputElement>(
      '[data-article-select-checkbox="a1"]',
    )!;

    // linkedom drops MouseEvent.detail, so set it explicitly.
    const click = (detail: number) => {
      const event = new MouseEvent('click', {
        bubbles: true,
        cancelable: true,
      });
      Object.defineProperty(event, 'detail', { value: detail });
      cb.dispatchEvent(event);
    };

    // Keyboard activation reports detail 0 and keeps focus where it is.
    cb.focus();
    click(0);
    expect(document.activeElement).toBe(cb);

    click(1);
    expect(document.activeElement).toBe(
      domEnv.container.querySelector('#article-a1 a.article-card-link'),
    );
  });

  it('toggles selection with Space on a focused card instead of opening it', async () => {
    const shell = createShortcutShellMock();
    mounted = mount(ArticleList, {
      target: domEnv.container,
      props: {
        articles: [makeArticle('a1', 1)],
        selectMode: true,
        showInfiniteScroll: false,
      },
      context: new Map([[SHORTCUT_SHELL_CONTEXT_KEY, shell.context]]),
    });
    await tick();
    const link = domEnv.container.querySelector<HTMLElement>(
      '#article-a1 a.article-card-link',
    )!;
    const pressSpace = async () => {
      expect(
        shell
          .getHandler()
          ?.onShortcut?.(makeShortcutEvent(' ', { target: link })),
      ).toBe(true);
      flushSync();
      await tick();
      return domEnv.container
        .querySelector('[data-batch-selected-count]')
        ?.textContent?.trim();
    };

    expect(await pressSpace()).toBe('1 selected');
    expect(await pressSpace()).toBe('0 selected');
    expect(navMocks.goto).not.toHaveBeenCalled();
  });

  it('returns a removed but unchanged card when a batch Mark read is undone', async () => {
    pageState.page.url = new URL('http://localhost/');
    const props = createReactiveProps({
      articles: [makeArticle('a1', 1, { read: true }), makeArticle('a2', 2)],
      selectMode: true,
      unreadOnly: true,
      showInfiniteScroll: false,
    });
    mounted = mount(ArticleList, { target: domEnv.container, props });
    await tick();

    domEnv.container
      .querySelector<HTMLButtonElement>('[data-batch-select-all]')!
      .click();
    flushSync();
    const response = await mockArticleStateSuccess(
      ['a1', 'a2'],
      { read: true },
      'op-mixed',
    ).json();
    response.changes[0].changed = false;
    csrfMocks.fetchWithCsrf
      .mockResolvedValueOnce(Response.json(response))
      .mockResolvedValueOnce(
        Response.json({ restoredArticleIds: ['a1', 'a2'], conflicts: [] }),
      );
    domEnv.container
      .querySelector<HTMLButtonElement>('[data-batch-action="read"]')!
      .click();
    await flushAsync();
    expect(props.articles).toEqual([]);

    await getToasts().at(-1)?.action?.run();
    await flushAsync();
    expect(props.articles.map((a) => [a.id, a.read])).toEqual([
      ['a1', true],
      ['a2', false],
    ]);
  });
});
