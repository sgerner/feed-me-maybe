import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseHTML } from 'linkedom';
import { compile, preprocess } from 'svelte/compiler';
import { vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { ARTICLE_SORT_OPTIONS } from '#lib/constants/article-sort.ts';
import {
  buildFeedFirstPageHref,
  formatClearFeedResultToast,
  formatSavedBookmarkDeleteWarning,
  getFeedSyncAnnouncement,
} from '#lib/feeds.ts';
import {
  hasShortcutModifiers,
  isEditableTarget,
  isModalTargetOrOpen,
} from '#lib/utils/keyboard-shortcuts.ts';
import {
  completeFeedStateMutation,
  emitFeedStateMutation,
  SHELL_FEED_STATE_CONTEXT_KEY,
} from '#lib/utils/sidebar-state.ts';
import {
  createToggleLabelInvariant,
  resolveToggleButtonContract,
} from '#lib/utils/toggle-button.ts';

type FeedDetailMocks = {
  goto: ReturnType<typeof vi.fn>;
  refreshAll: ReturnType<typeof vi.fn>;
  fetchWithCsrf: ReturnType<typeof vi.fn>;
  syncFeed: ReturnType<typeof vi.fn>;
  cancelFeedSync: ReturnType<typeof vi.fn>;
  getCachedArticles: ReturnType<typeof vi.fn>;
  syncOfflineFeedAction: ReturnType<typeof vi.fn>;
  addToast: ReturnType<typeof vi.fn>;
  pageStore: {
    url: URL;
    data: Record<string, unknown>;
  };
  buildFeedFirstPageHref: typeof buildFeedFirstPageHref;
  formatClearFeedResultToast: typeof formatClearFeedResultToast;
  formatSavedBookmarkDeleteWarning: typeof formatSavedBookmarkDeleteWarning;
  getFeedSyncAnnouncement: typeof getFeedSyncAnnouncement;
  hasShortcutModifiers: typeof hasShortcutModifiers;
  isEditableTarget: typeof isEditableTarget;
  isModalTargetOrOpen: typeof isModalTargetOrOpen;
  completeFeedStateMutation: typeof completeFeedStateMutation;
  emitFeedStateMutation: typeof emitFeedStateMutation;
  createToggleLabelInvariant: typeof createToggleLabelInvariant;
  resolveToggleButtonContract: typeof resolveToggleButtonContract;
};

declare global {
  var __feedDetailTestMocks: FeedDetailMocks | undefined;
}

const repoRoot = process.cwd();
let tempDir = '';
let svelteClient: typeof import('svelte');
let FeedDetailComponent: Parameters<typeof import('svelte').mount>[0];
let resetActiveElement: () => void = () => {};

function createDomEnvironment() {
  const dom = parseHTML(
    '<!doctype html><html><head></head><body><main><div id="app"></div></main></body></html>',
  );
  let activeEl: Element | null = dom.document.body;

  const setActiveElement = (el: Element | null) => {
    activeEl = el;
  };

  resetActiveElement = () => {
    setActiveElement(dom.document.body);
  };

  const nodeProto = dom.Node.prototype;
  for (const prop of ['firstChild', 'nextSibling'] as const) {
    const getterCache = new Map<object, (() => Node | null) | null>();
    const resolveSubclassGetter = (
      proto: object | null,
    ): (() => Node | null) | null => {
      let current = proto;
      while (current && current !== nodeProto) {
        const desc = Object.getOwnPropertyDescriptor(current, prop);
        if (desc?.get) return desc.get;
        current = Object.getPrototypeOf(current);
      }
      return null;
    };

    Object.defineProperty(nodeProto, prop, {
      get(this: Node) {
        const proto = Object.getPrototypeOf(this) as object | null;
        if (!proto) return null;
        let getter = getterCache.get(proto);
        if (getter === undefined) {
          getter = resolveSubclassGetter(proto);
          getterCache.set(proto, getter);
        }
        return getter ? getter.call(this) : null;
      },
      configurable: true,
    });
  }

  Object.defineProperty(dom.document, 'activeElement', {
    get() {
      return activeEl;
    },
    configurable: true,
  });

  dom.HTMLElement.prototype.focus = function (this: HTMLElement) {
    const isDisabled =
      (this as unknown as { disabled?: boolean }).disabled === true ||
      this.hasAttribute('disabled');
    if (isDisabled || !this.isConnected) return;
    setActiveElement(this);
  };

  dom.HTMLElement.prototype.blur = function (this: HTMLElement) {
    if (activeEl === this) {
      setActiveElement(dom.document.body);
    }
  };

  const eventTargetProto = Object.getPrototypeOf(dom.Node.prototype) as {
    addEventListener: typeof EventTarget.prototype.addEventListener;
    removeEventListener: typeof EventTarget.prototype.removeEventListener;
  };
  const origAdd = eventTargetProto.addEventListener;
  const origRemove = eventTargetProto.removeEventListener;
  const boundListeners = new WeakMap<
    object,
    Map<string, WeakMap<EventListener, EventListener>>
  >();

  eventTargetProto.addEventListener = function (
    this: EventTarget,
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions,
  ) {
    if (typeof listener !== 'function') {
      return origAdd.call(this, type, listener, options);
    }
    let byType = boundListeners.get(this);
    if (!byType) {
      byType = new Map();
      boundListeners.set(this, byType);
    }
    let byFn = byType.get(type);
    if (!byFn) {
      byFn = new WeakMap();
      byType.set(type, byFn);
    }
    let bound = byFn.get(listener);
    if (!bound) {
      bound = listener.bind(this);
      byFn.set(listener, bound);
    }
    return origAdd.call(this, type, bound, options);
  };

  eventTargetProto.removeEventListener = function (
    this: EventTarget,
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | EventListenerOptions,
  ) {
    if (typeof listener !== 'function') {
      return origRemove.call(this, type, listener, options);
    }
    const bound =
      boundListeners.get(this)?.get(type)?.get(listener) ?? listener;
    return origRemove.call(this, type, bound, options);
  };

  if (
    typeof (dom.Element.prototype as unknown as { animate?: unknown })
      .animate !== 'function'
  ) {
    (dom.Element.prototype as unknown as { animate: unknown }).animate = () => {
      const anim = {
        onfinish: null as null | (() => void),
        cancel() {},
        finish() {
          anim.onfinish?.();
        },
      };
      queueMicrotask(() => anim.onfinish?.());
      return anim;
    };
  }

  return dom;
}

function stubDomGlobals(dom: ReturnType<typeof parseHTML>) {
  class StubMediaElement {}
  const globalsToStub: Record<string, unknown> = {
    window: dom.window,
    document: dom.document,
    navigator: dom.window.navigator ?? { userAgent: 'node' },
    HTMLElement: dom.HTMLElement,
    HTMLButtonElement: dom.HTMLButtonElement ?? dom.HTMLElement,
    HTMLHeadingElement: dom.HTMLHeadingElement ?? dom.HTMLElement,
    HTMLInputElement: dom.HTMLInputElement ?? dom.HTMLElement,
    HTMLMediaElement:
      (dom as unknown as { HTMLMediaElement?: unknown }).HTMLMediaElement ??
      StubMediaElement,
    Element: dom.Element,
    Node: dom.Node,
    Text: dom.Text,
    Comment: dom.Comment,
    DocumentFragment: dom.DocumentFragment,
    Event: dom.Event,
    CustomEvent: dom.CustomEvent,
    KeyboardEvent: dom.KeyboardEvent ?? dom.Event,
    MouseEvent: dom.MouseEvent ?? dom.Event,
    MutationObserver: dom.MutationObserver,
    requestAnimationFrame: (cb: FrameRequestCallback) =>
      setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) =>
      clearTimeout(id),
  };

  for (const [key, value] of Object.entries(globalsToStub)) {
    vi.stubGlobal(key, value);
  }
}

function findButtonByText(root: ParentNode, label: string): HTMLButtonElement {
  const buttons = Array.from(root.querySelectorAll('button'));
  const match = buttons.find(
    (btn) => btn.textContent?.replace(/\s+/g, ' ').trim() === label,
  );
  if (!match) {
    throw new Error(`Button with text "${label}" not found`);
  }
  return match as HTMLButtonElement;
}

function dispatchEscape(
  target: EventTarget = document.activeElement ?? document.body,
) {
  const event = new Event('keydown', {
    bubbles: true,
    cancelable: true,
  }) as KeyboardEvent;
  Object.assign(event, {
    key: 'Escape',
    shiftKey: false,
    ctrlKey: false,
    altKey: false,
    metaKey: false,
    isComposing: false,
    repeat: false,
  });
  target.dispatchEvent(event);
  return event;
}

describe('/feeds/[id] unified sync, confirm dialogs, and settings controls', () => {
  let dom: ReturnType<typeof parseHTML>;
  let mountedInstance: Record<string, unknown> | null = null;
  let mocks: FeedDetailMocks;

  beforeAll(async () => {
    dom = createDomEnvironment();
    stubDomGlobals(dom);

    const svelteClientUrl = pathToFileURL(
      path.join(repoRoot, 'node_modules/svelte/src/index-client.js'),
    ).href;
    const svelteInternalClientUrl = pathToFileURL(
      path.join(repoRoot, 'node_modules/svelte/src/internal/client/index.js'),
    ).href;
    const svelteInitOpsUrl = pathToFileURL(
      path.join(
        repoRoot,
        'node_modules/svelte/src/internal/init-operations.js',
      ),
    ).href;
    const svelteDiscloseUrl = pathToFileURL(
      path.join(
        repoRoot,
        'node_modules/svelte/src/internal/disclose-version.js',
      ),
    ).href;
    const svelteReactivityUrl = pathToFileURL(
      path.join(repoRoot, 'node_modules/svelte/src/reactivity/index-client.js'),
    ).href;
    const categoryModuleUrl = pathToFileURL(
      path.join(repoRoot, 'src/lib/category.ts'),
    ).href;
    const redirectBannerModuleUrl = pathToFileURL(
      path.join(repoRoot, 'src/lib/redirect-banner.ts'),
    ).href;
    const focusModuleUrl = pathToFileURL(
      path.join(repoRoot, 'src/lib/utils/focus.ts'),
    ).href;
    const focusTrapModuleUrl = pathToFileURL(
      path.join(repoRoot, 'src/lib/utils/focus-trap.ts'),
    ).href;

    svelteClient = (await import(svelteClientUrl)) as typeof import('svelte');
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'feed-detail-test-'));

    const stubsPath = path.join(tempDir, 'stubs.mjs');
    fs.writeFileSync(
      stubsPath,
      [
        'export const fade = () => ({ duration: 0 });',
        'export const fly = () => ({ duration: 0 });',
        'export const ARTICLE_OPEN_MODES = [{ value: "reader", label: "Reader" }, { value: "tab", label: "Original Tab" }];',
        `export const ARTICLE_SORT_OPTIONS = ${JSON.stringify(ARTICLE_SORT_OPTIONS)};`,
        'export const goto = (...args) => globalThis.__feedDetailTestMocks.goto(...args);',
        'export const refreshAll = (...args) => globalThis.__feedDetailTestMocks.refreshAll(...args);',
        'export const page = { get url() { return globalThis.__feedDetailTestMocks.pageStore.url; }, get data() { return globalThis.__feedDetailTestMocks.pageStore.data; } };',
        'export const fetchWithCsrf = (...args) => globalThis.__feedDetailTestMocks.fetchWithCsrf(...args);',
        'export const syncFeed = (...args) => globalThis.__feedDetailTestMocks.syncFeed(...args);',
        'export const cancelFeedSync = (...args) => globalThis.__feedDetailTestMocks.cancelFeedSync(...args);',
        'export const getCachedArticles = (...args) => globalThis.__feedDetailTestMocks.getCachedArticles(...args);',
        'export const syncOfflineFeedAction = (...args) => globalThis.__feedDetailTestMocks.syncOfflineFeedAction(...args);',
        'export const addToast = (...args) => globalThis.__feedDetailTestMocks.addToast(...args);',
        'export const buildFeedFirstPageHref = (...args) => globalThis.__feedDetailTestMocks.buildFeedFirstPageHref(...args);',
        'export const formatClearFeedResultToast = (...args) => globalThis.__feedDetailTestMocks.formatClearFeedResultToast(...args);',
        'export const formatSavedBookmarkDeleteWarning = (...args) => globalThis.__feedDetailTestMocks.formatSavedBookmarkDeleteWarning(...args);',
        'export const getFeedSyncAnnouncement = (...args) => globalThis.__feedDetailTestMocks.getFeedSyncAnnouncement(...args);',
        'export const hasShortcutModifiers = (...args) => globalThis.__feedDetailTestMocks.hasShortcutModifiers(...args);',
        'export const isEditableTarget = (...args) => globalThis.__feedDetailTestMocks.isEditableTarget(...args);',
        'export const isModalTargetOrOpen = (...args) => globalThis.__feedDetailTestMocks.isModalTargetOrOpen(...args);',
        `export const SHELL_FEED_STATE_CONTEXT_KEY = ${JSON.stringify(SHELL_FEED_STATE_CONTEXT_KEY)};`,
        'export const completeFeedStateMutation = (...args) => globalThis.__feedDetailTestMocks.completeFeedStateMutation(...args);',
        'export const emitFeedStateMutation = (...args) => globalThis.__feedDetailTestMocks.emitFeedStateMutation(...args);',
        'export const createToggleLabelInvariant = (...args) => globalThis.__feedDetailTestMocks.createToggleLabelInvariant(...args);',
        'export const resolveToggleButtonContract = (...args) => globalThis.__feedDetailTestMocks.resolveToggleButtonContract(...args);',
      ].join('\n'),
      'utf8',
    );
    const stubsUrl = pathToFileURL(stubsPath).href;

    const compileSourceToMjs = async (
      rawSource: string,
      filename: string,
      outFile: string,
      extraRewrites: Record<string, string> = {},
    ) => {
      const preprocessed = await preprocess(rawSource, vitePreprocess(), {
        filename,
      });
      const compiled = compile(preprocessed.code, {
        filename,
        generate: 'client',
      });

      let rewrittenCode = compiled.js.code
        .replace(
          /from\s+['"]svelte\/internal\/init-operations['"]/g,
          `from ${JSON.stringify(svelteInitOpsUrl)}`,
        )
        .replace(
          /import\s+['"]svelte\/internal\/init-operations['"]/g,
          `import ${JSON.stringify(svelteInitOpsUrl)}`,
        )
        .replace(
          /import\s+['"]svelte\/internal\/disclose-version['"]/g,
          `import ${JSON.stringify(svelteDiscloseUrl)}`,
        )
        .replace(
          /from\s+['"]svelte\/internal\/client['"]/g,
          `from ${JSON.stringify(svelteInternalClientUrl)}`,
        )
        .replace(
          /from\s+['"]svelte['"]/g,
          `from ${JSON.stringify(svelteClientUrl)}`,
        )
        .replace(
          /from\s+['"]svelte\/reactivity['"]/g,
          `from ${JSON.stringify(svelteReactivityUrl)}`,
        )
        .replace(
          /from\s+['"]svelte\/transition['"]/g,
          `from ${JSON.stringify(stubsUrl)}`,
        )
        .replace(
          /from\s+['"]\$app\/navigation['"]/g,
          `from ${JSON.stringify(stubsUrl)}`,
        )
        .replace(
          /from\s+['"]\$app\/state['"]/g,
          `from ${JSON.stringify(stubsUrl)}`,
        )
        .replace(
          /from\s+['"]#lib\/category\.ts['"]/g,
          `from ${JSON.stringify(categoryModuleUrl)}`,
        )
        .replace(
          /from\s+['"]#lib\/redirect-banner\.ts['"]/g,
          `from ${JSON.stringify(redirectBannerModuleUrl)}`,
        )
        .replace(
          /from\s+['"]#lib\/constants\/article-open-modes\.ts['"]/g,
          `from ${JSON.stringify(stubsUrl)}`,
        )
        .replace(
          /from\s+['"]#lib\/constants\/article-sort\.ts['"]/g,
          `from ${JSON.stringify(stubsUrl)}`,
        )
        .replace(
          /from\s+['"]#lib\/client\/csrf\.ts['"]/g,
          `from ${JSON.stringify(stubsUrl)}`,
        )
        .replace(
          /from\s+['"]#lib\/feeds\.ts['"]/g,
          `from ${JSON.stringify(stubsUrl)}`,
        )
        .replace(
          /from\s+['"]#lib\/offline\/index\.ts['"]/g,
          `from ${JSON.stringify(stubsUrl)}`,
        )
        .replace(
          /from\s+['"]#lib\/stores\/toast\.svelte\.ts['"]/g,
          `from ${JSON.stringify(stubsUrl)}`,
        )
        .replace(
          /from\s+['"]#lib\/utils\/focus\.ts['"]/g,
          `from ${JSON.stringify(focusModuleUrl)}`,
        )
        .replace(
          /from\s+['"]#lib\/utils\/focus-trap\.ts['"]/g,
          `from ${JSON.stringify(focusTrapModuleUrl)}`,
        )
        .replace(
          /from\s+['"]#lib\/utils\/keyboard-shortcuts\.ts['"]/g,
          `from ${JSON.stringify(stubsUrl)}`,
        )
        .replace(
          /from\s+['"]#lib\/utils\/sidebar-state\.ts['"]/g,
          `from ${JSON.stringify(stubsUrl)}`,
        )
        .replace(
          /from\s+['"]#lib\/utils\/toggle-button\.ts['"]/g,
          `from ${JSON.stringify(stubsUrl)}`,
        );

      for (const [specifier, targetUrl] of Object.entries(extraRewrites)) {
        const escaped = specifier.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        rewrittenCode = rewrittenCode.replace(
          new RegExp(`from\\s+['"]${escaped}['"]`, 'g'),
          `from ${JSON.stringify(targetUrl)}`,
        );
      }

      const compiledPath = path.join(tempDir, outFile);
      fs.writeFileSync(compiledPath, rewrittenCode, 'utf8');
      return pathToFileURL(compiledPath).href;
    };

    const compileFile = (
      relPath: string,
      outFile: string,
      extraRewrites: Record<string, string> = {},
    ) => {
      const fullPath = path.join(repoRoot, relPath);
      return compileSourceToMjs(
        fs.readFileSync(fullPath, 'utf8'),
        fullPath,
        outFile,
        extraRewrites,
      );
    };

    const pullToRefreshUrl = await compileFile(
      'src/lib/components/PullToRefresh.svelte',
      'PullToRefresh.mjs',
    );
    const articleSortPillsUrl = await compileFile(
      'src/lib/components/ArticleSortPills.svelte',
      'ArticleSortPills.mjs',
    );
    const feedConfirmDialogUrl = await compileFile(
      'src/lib/components/FeedConfirmDialog.svelte',
      'FeedConfirmDialog.mjs',
    );
    const spinnerButtonUrl = await compileFile(
      'src/lib/components/SpinnerButton.svelte',
      'SpinnerButton.mjs',
    );
    const streamHeaderUrl = await compileFile(
      'src/lib/components/StreamHeader.svelte',
      'StreamHeader.mjs',
    );
    const feedToolbarUrl = await compileFile(
      'src/lib/components/FeedToolbar.svelte',
      'FeedToolbar.mjs',
    );
    const toggleButtonUrl = await compileFile(
      'src/lib/components/ToggleButton.svelte',
      'ToggleButton.mjs',
    );
    const stubArticleListUrl = await compileSourceToMjs(
      `<script lang="ts">let { articles = $bindable([]) } = $props();</script><div data-testid="article-list-stub">{articles.length}</div>`,
      path.join(tempDir, 'ArticleListStub.svelte'),
      'ArticleListStub.mjs',
    );

    const feedDetailUrl = await compileFile(
      'src/routes/feeds/[id]/+page.svelte',
      'FeedDetailPage.mjs',
      {
        '#lib/components/PullToRefresh.svelte': pullToRefreshUrl,
        '#lib/components/ArticleList.svelte': stubArticleListUrl,
        '#lib/components/ArticleSortPills.svelte': articleSortPillsUrl,
        '#lib/components/FeedConfirmDialog.svelte': feedConfirmDialogUrl,
        '#lib/components/SpinnerButton.svelte': spinnerButtonUrl,
        '#lib/components/StreamHeader.svelte': streamHeaderUrl,
        '#lib/components/FeedToolbar.svelte': feedToolbarUrl,
        '#lib/components/ToggleButton.svelte': toggleButtonUrl,
      },
    );

    const mod = (await import(feedDetailUrl)) as {
      default: Parameters<typeof import('svelte').mount>[0];
    };
    FeedDetailComponent = mod.default;
  });

  afterAll(() => {
    if (tempDir) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
    globalThis.__feedDetailTestMocks = undefined;
    vi.unstubAllGlobals();
  });

  beforeEach(() => {
    stubDomGlobals(dom);
    dom.document.head.innerHTML = '';
    dom.document.body.innerHTML = '<main><div id="app"></div></main>';
    resetActiveElement();
    mocks = {
      goto: vi.fn().mockResolvedValue(undefined),
      refreshAll: vi.fn().mockResolvedValue(undefined),
      fetchWithCsrf: vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({}),
      }),
      syncFeed: vi.fn().mockResolvedValue('completed'),
      cancelFeedSync: vi.fn(),
      getCachedArticles: vi.fn().mockResolvedValue([]),
      syncOfflineFeedAction: vi.fn().mockResolvedValue(undefined),
      addToast: vi.fn(),
      pageStore: {
        url: new URL('http://localhost/feeds/feed-1'),
        data: {
          feedCategories: ['Engineering', 'Security'],
          userId: 'reader',
        },
      },
      buildFeedFirstPageHref,
      formatClearFeedResultToast,
      formatSavedBookmarkDeleteWarning,
      getFeedSyncAnnouncement,
      hasShortcutModifiers,
      isEditableTarget,
      isModalTargetOrOpen,
      completeFeedStateMutation,
      emitFeedStateMutation,
      createToggleLabelInvariant,
      resolveToggleButtonContract,
    };
    globalThis.__feedDetailTestMocks = mocks;
  });

  afterEach(async () => {
    if (mountedInstance) {
      await svelteClient.unmount(mountedInstance);
      mountedInstance = null;
    }
    vi.unstubAllGlobals();
  });

  function mountFeedDetail(overrides: Record<string, unknown> = {}) {
    const target = document.getElementById('app') as HTMLElement;
    const defaultFeed = {
      id: 'feed-1',
      url: 'https://alpha.example.com/rss.xml',
      title: 'Alpha Feed',
      category: 'Engineering',
      enabled: 1,
      error_count: 0,
      saved_count: 2,
    };
    mountedInstance = svelteClient.mount(FeedDetailComponent, {
      target,
      props: {
        data: {
          articles: [],
          feedId: 'feed-1',
          page: 1,
          totalPages: 1,
          unreadOnly: false,
          sort: 'ranked',
          showHiddenContent: false,
          proxyAvailable: true,
          feedCategories: ['Engineering', 'Security'],
          userId: 'reader',
          ...overrides,
          feed: {
            ...defaultFeed,
            ...((overrides.feed as Record<string, unknown> | undefined) ?? {}),
          },
        },
      },
    });
    svelteClient.flushSync();
    return target;
  }

  async function flushUi() {
    svelteClient.flushSync();
    for (let i = 0; i < 6; i++) {
      await svelteClient.tick();
      await Promise.resolve();
    }
    svelteClient.flushSync();
  }

  it('disables Refresh feed and PullToRefresh when paused, refreshes UI on failed sync, and preserves filters when resetting page > 1', async () => {
    // 1. Paused feed disables manual sync button and blocks pull-to-refresh gesture
    const target = mountFeedDetail({
      feed: { enabled: 0 },
    });

    const refreshBtn = findButtonByText(target, 'Refresh feed');
    expect(refreshBtn.hasAttribute('disabled')).toBe(false);
    expect(refreshBtn.getAttribute('aria-disabled')).toBe('true');
    expect(refreshBtn.getAttribute('title')).toBe(
      'Feed is paused. Enable it in Settings to refresh.',
    );
    refreshBtn.click();
    await flushUi();
    expect(mocks.syncFeed).not.toHaveBeenCalled();

    const presentation = target.querySelector(
      '[role="presentation"]',
    ) as HTMLElement;
    const touchStart = new Event('touchstart', { bubbles: true }) as TouchEvent;
    Object.assign(touchStart, { changedTouches: [{ screenY: 10 }] });
    presentation.dispatchEvent(touchStart);

    const touchMove = new Event('touchmove', {
      bubbles: true,
      cancelable: true,
    }) as TouchEvent;
    Object.assign(touchMove, { changedTouches: [{ screenY: 220 }] });
    presentation.dispatchEvent(touchMove);
    presentation.dispatchEvent(new Event('touchend', { bubbles: true }));
    await flushUi();

    expect(mocks.syncFeed).not.toHaveBeenCalled();

    // 2. Enabled feed: failed sync calls refreshAll() and announces failure
    await svelteClient.unmount(mountedInstance!);
    mountedInstance = null;
    target.innerHTML = '';

    mocks.syncFeed.mockResolvedValueOnce('failed');
    mocks.pageStore.url = new URL(
      'http://localhost/feeds/feed-1?page=3&unread=1&sort=newest&showHidden=1',
    );
    mountFeedDetail({
      page: 3,
      totalPages: 4,
      unreadOnly: true,
      sort: 'newest',
      showHiddenContent: true,
      feed: { enabled: 1 },
    });

    const enabledRefreshBtn = findButtonByText(target, 'Refresh feed');
    expect(enabledRefreshBtn.getAttribute('aria-disabled')).toBe('false');
    enabledRefreshBtn.click();
    await flushUi();

    expect(mocks.syncFeed).toHaveBeenCalledWith('feed-1');
    expect(mocks.refreshAll).toHaveBeenCalledTimes(1);
    expect(mocks.goto).not.toHaveBeenCalled();
    const liveStatus = target.querySelector('[role="status"]');
    expect(liveStatus?.textContent?.trim()).toBe('Feed sync failed.');

    // 3. Completed sync on page > 1 navigates to page 1 while keeping ?unread=1, ?sort=newest, and ?showHidden=1
    mocks.syncFeed.mockResolvedValueOnce('completed');
    enabledRefreshBtn.click();
    await flushUi();

    expect(mocks.goto).toHaveBeenCalledWith(
      '/feeds/feed-1?unread=1&sort=newest&showHidden=1',
      { replace: false },
    );
    expect(liveStatus?.textContent?.trim()).toBe('Feed sync finished.');
  });

  it('opens accessible alertdialogs for Delete Feed and Clear Items, warns on saved bookmarks, formats clear counts, and isolates refreshAll errors', async () => {
    const target = mountFeedDetail({
      feed: { saved_count: 2, enabled: 1 },
    });

    const settingsBtn = target.querySelector(
      'button[aria-label="Settings"]',
    ) as HTMLButtonElement;
    settingsBtn.click();
    await flushUi();

    // Delete Feed opens FeedConfirmDialog focusing Cancel, showing saved_count warning, and dismissing on Escape
    const deleteBtn = findButtonByText(target, 'Delete Feed');
    deleteBtn.click();
    await flushUi();

    const deleteDialog = target.querySelector(
      '[role="alertdialog"]',
    ) as HTMLElement;
    expect(deleteDialog).not.toBeNull();
    expect(deleteDialog.getAttribute('aria-labelledby')).toBe(
      'confirm-feed-delete-heading',
    );
    expect(deleteDialog.getAttribute('aria-describedby')).toBe(
      'confirm-feed-delete-description confirm-feed-delete-warning',
    );
    expect(
      document.getElementById('confirm-feed-delete-warning')?.textContent,
    ).toContain(
      'Warning: This will permanently delete 2 saved bookmarks stored in this feed.',
    );

    const cancelDeleteBtn = findButtonByText(deleteDialog, 'Cancel');
    expect(document.activeElement).toBe(cancelDeleteBtn);

    const esc = dispatchEscape();
    await flushUi();
    expect(esc.defaultPrevented).toBe(true);
    expect(target.querySelector('[role="alertdialog"]')).toBeNull();
    expect(document.activeElement).toBe(deleteBtn);

    // Clear Items opens FeedConfirmDialog and formats { cleared: 0, preservedSaved: 2 } with an info toast
    const clearBtn = findButtonByText(target, 'Clear Items');
    clearBtn.click();
    await flushUi();

    const clearDialog = target.querySelector(
      '[role="alertdialog"]',
    ) as HTMLElement;
    expect(clearDialog).not.toBeNull();
    expect(document.activeElement).toBe(
      findButtonByText(clearDialog, 'Cancel'),
    );

    mocks.fetchWithCsrf.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ cleared: 0, preservedSaved: 2 }),
    });
    mocks.refreshAll.mockRejectedValueOnce(new Error('refresh glitch'));

    findButtonByText(clearDialog, 'Confirm clear').click();
    await flushUi();

    expect(mocks.fetchWithCsrf).toHaveBeenCalledWith(
      '/api/feeds/feed-1/clear',
      {
        method: 'POST',
      },
    );
    expect(mocks.syncOfflineFeedAction).toHaveBeenCalledWith(
      'reader',
      ['feed-1'],
      { type: 'clear' },
    );
    expect(mocks.addToast).toHaveBeenCalledWith(
      'No unsaved stories to clear · 2 saved bookmarks preserved',
      'info',
    );
    expect(mocks.addToast).not.toHaveBeenCalledWith(
      'Failed to clear feed items',
      'error',
    );
    expect(document.activeElement).toBe(clearBtn);

    // Preserves user focus navigation if user moves focus to Title input during in-flight Clear Items
    clearBtn.click();
    await flushUi();
    const secondClearDialog = target.querySelector(
      '[role="alertdialog"]',
    ) as HTMLElement;
    let resolveClear!: (value: unknown) => void;
    mocks.fetchWithCsrf.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveClear = resolve;
        }),
    );
    findButtonByText(secondClearDialog, 'Confirm clear').click();
    await flushUi();

    const titleInput = target.querySelector(
      'input[type="text"]',
    ) as HTMLInputElement;
    titleInput.focus();
    expect(document.activeElement).toBe(titleInput);

    resolveClear({
      ok: true,
      json: async () => ({ cleared: 3, preservedSaved: 2 }),
    });
    await flushUi();
    expect(document.activeElement).toBe(titleInput);
  });

  it('mounts role="alert" only when saveError is non-empty, populates Category datalist, and triggers resumed offline sync when re-enabling a paused feed', async () => {
    const target = mountFeedDetail({
      feed: { enabled: 0, category: 'Engineering' },
      feedCategories: ['Engineering', 'Security', 'Design'],
    });

    const settingsBtn = target.querySelector(
      'button[aria-label="Settings"]',
    ) as HTMLButtonElement;
    settingsBtn.click();
    await flushUi();

    // No empty role="alert" before an error occurs
    expect(target.querySelector('[role="alert"]')).toBeNull();

    // Category input connects to datalist populated with feedCategories
    const categoryInput = target.querySelector(
      'input[list="feed-detail-categories"]',
    ) as HTMLInputElement;
    expect(categoryInput).not.toBeNull();
    const datalistOptions = Array.from(
      target.querySelectorAll('#feed-detail-categories option'),
    ).map((opt) => opt.getAttribute('value'));
    expect(datalistOptions).toEqual(['Design', 'Engineering', 'Security']);

    // Validation failure mounts role="alert" with error text
    const pollInput = target.querySelector(
      'input[type="number"]',
    ) as HTMLInputElement;
    pollInput.value = '0';
    pollInput.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();

    findButtonByText(target, 'Save Changes').click();
    await flushUi();

    const alertEl = target.querySelector('[role="alert"]');
    expect(alertEl).not.toBeNull();
    expect(alertEl?.textContent?.trim()).toBe(
      'Poll interval must be a whole number from 1 to 1440 minutes.',
    );

    // Fix interval, enable paused feed, and save -> clears role="alert", reconciles offline with resumed: true, and isolates refreshAll error
    pollInput.value = '30';
    pollInput.dispatchEvent(new Event('input', { bubbles: true }));
    const checkboxes = Array.from(
      target.querySelectorAll('input[type="checkbox"]'),
    ) as HTMLInputElement[];
    const enabledCheckbox = checkboxes[0];
    enabledCheckbox.checked = true;
    enabledCheckbox.dispatchEvent(new Event('change', { bubbles: true }));
    await flushUi();

    mocks.fetchWithCsrf.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        feed: {
          id: 'feed-1',
          title: 'Alpha Feed',
          url: 'https://alpha.example.com/rss.xml',
          category: 'Engineering',
          enabled: 1,
          poll_interval_mins: 30,
          error_count: 0,
        },
      }),
    });
    mocks.refreshAll.mockRejectedValueOnce(new Error('transient refresh'));

    findButtonByText(target, 'Save Changes').click();
    await flushUi();

    expect(target.querySelector('[role="alert"]')).toBeNull();
    expect(mocks.syncOfflineFeedAction).toHaveBeenCalledWith(
      'reader',
      ['feed-1'],
      expect.objectContaining({
        type: 'update',
        enabled: true,
        category: 'Engineering',
      }),
      { resumed: true },
    );
  });

  it('prevents a canceled manual sync that settles after a newer sync starts from clearing syncing or overwriting status', async () => {
    let resolveRun1!: (outcome: string | boolean) => void;
    let resolveRun2!: (outcome: string | boolean) => void;

    mocks.syncFeed
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveRun1 = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveRun2 = resolve;
          }),
      );

    const target = mountFeedDetail({
      feed: { enabled: 1, category: 'Tech' },
    });

    const refreshBtn = findButtonByText(target, 'Refresh feed');
    const statusRegion = target.querySelector('[role="status"]') as HTMLElement;

    // 1. Start manual sync 1
    refreshBtn.click();
    await flushUi();
    expect(mocks.syncFeed).toHaveBeenCalledTimes(1);
    expect(refreshBtn.getAttribute('aria-disabled')).toBe('true');
    expect(refreshBtn.getAttribute('aria-busy')).toBe('true');
    expect(statusRegion.textContent?.trim()).toBe('Syncing feed.');

    // 2. Open Settings and pause the feed -> cancels feed sync and clears syncing
    const settingsBtn = target.querySelector(
      'button[aria-label="Settings"]',
    ) as HTMLButtonElement;
    settingsBtn.click();
    await flushUi();

    const enabledCheckbox = (
      Array.from(
        target.querySelectorAll('input[type="checkbox"]'),
      ) as HTMLInputElement[]
    )[0];
    enabledCheckbox.checked = false;
    enabledCheckbox.dispatchEvent(new Event('change', { bubbles: true }));
    await flushUi();

    mocks.fetchWithCsrf.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        feed: {
          id: 'feed-1',
          title: 'Alpha Feed',
          url: 'https://alpha.example.com/rss.xml',
          category: 'Tech',
          enabled: 0,
          error_count: 0,
        },
      }),
    });
    findButtonByText(target, 'Save Changes').click();
    await flushUi();

    expect(mocks.cancelFeedSync).toHaveBeenCalledWith('feed-1');
    expect(statusRegion.textContent?.trim()).toBe(
      'Feed is paused. Enable it to sync.',
    );

    // 3. Re-enable the feed and start manual sync 2 BEFORE run 1 settles
    enabledCheckbox.checked = true;
    enabledCheckbox.dispatchEvent(new Event('change', { bubbles: true }));
    await flushUi();

    mocks.fetchWithCsrf.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        feed: {
          id: 'feed-1',
          title: 'Alpha Feed',
          url: 'https://alpha.example.com/rss.xml',
          category: 'Tech',
          enabled: 1,
          error_count: 0,
        },
      }),
    });
    findButtonByText(target, 'Save Changes').click();
    await flushUi();

    mocks.refreshAll.mockClear();
    refreshBtn.click();
    await flushUi();
    expect(mocks.syncFeed).toHaveBeenCalledTimes(2);
    expect(refreshBtn.getAttribute('aria-disabled')).toBe('true');
    expect(refreshBtn.getAttribute('aria-busy')).toBe('true');
    expect(statusRegion.textContent?.trim()).toBe('Syncing feed.');

    // 4. Settle canceled run 1 (even with 'failed') -> must NOT clear syncing or overwrite run 2's status
    resolveRun1('failed');
    await flushUi();
    expect(refreshBtn.getAttribute('aria-disabled')).toBe('true');
    expect(refreshBtn.getAttribute('aria-busy')).toBe('true');
    expect(statusRegion.textContent?.trim()).toBe('Syncing feed.');
    expect(mocks.refreshAll).not.toHaveBeenCalled();

    // 5. Settle run 2 -> updates status to finished and releases syncing
    resolveRun2('completed');
    await flushUi();
    expect(refreshBtn.getAttribute('aria-disabled')).toBe('false');
    expect(refreshBtn.getAttribute('aria-busy')).toBe('false');
    expect(statusRegion.textContent?.trim()).toBe('Feed sync finished.');
    expect(mocks.refreshAll).toHaveBeenCalledTimes(1);
  });

  it('hydrates cached feed articles and shell metadata when offline and emits normalized feed-state mutations on settings save', async () => {
    const emitSpy = vi.fn().mockReturnValue(42);
    const completeSpy = vi.fn();
    mocks.emitFeedStateMutation = emitSpy;
    mocks.completeFeedStateMutation = completeSpy;

    // 1. Offline navigation to /feeds/[id] hydrates cached articles and shell title/category
    vi.stubGlobal('navigator', { userAgent: 'node', onLine: false });
    mocks.getCachedArticles.mockResolvedValueOnce([
      {
        id: 'offline-art-1',
        url: 'https://alpha.example.com/1',
        title: 'Cached Alpha Story',
        feed_title: 'Alpha Offline Title',
        feed_category: 'Systems',
      },
    ]);

    const target = document.getElementById('app') as HTMLElement;
    mountedInstance = svelteClient.mount(FeedDetailComponent, {
      target,
      props: {
        data: {
          articles: [],
          feed: { id: 'feed-1', error_count: 0, enabled: true, saved_count: 0 },
          feedId: 'feed-1',
          page: 1,
          totalPages: 1,
          unreadOnly: true,
          sort: 'newest',
          showHiddenContent: false,
          proxyAvailable: false,
        },
      },
      context: new Map([
        [
          SHELL_FEED_STATE_CONTEXT_KEY,
          {
            getFeeds: () => [
              {
                id: 'feed-1',
                title: 'Shell Feed Title',
                category: 'Systems',
                unread_count: 1,
              },
            ],
            getFeedCategories: () => ['\u00a0Systems\u3000', 'Security'],
            getSavedSearches: () => [],
            getUserId: () => 'offline-user',
            getTotalFeeds: () => 1,
            getPausedFeeds: () => 0,
          },
        ],
      ]),
    });
    svelteClient.flushSync();
    await flushUi();

    expect(mocks.getCachedArticles).toHaveBeenCalledWith('offline-user', {
      visibleOnly: true,
      feedId: 'feed-1',
      unreadOnly: true,
      sort: 'newest',
      limit: 150,
    });
    expect(target.querySelector('h1')?.textContent?.trim()).toBe(
      'Shell Feed Title',
    );
    expect(
      target.querySelector('[data-testid="article-list-stub"]')?.textContent,
    ).toBe('1');

    // 2. Reconnect and save settings with non-ASCII category whitespace -> normalizes category and emits feed-state mutation
    vi.stubGlobal('navigator', { userAgent: 'node', onLine: true });
    findButtonByText(target, 'Settings').click();
    await flushUi();

    const urlInput = target.querySelector(
      'input[inputmode="url"]',
    ) as HTMLInputElement;
    urlInput.value = 'https://alpha.example.com/rss.xml';
    urlInput.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();

    mocks.fetchWithCsrf.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        feed: {
          id: 'feed-1',
          title: 'Shell Feed Title',
          url: 'https://alpha.example.com/rss.xml',
          category: '\u00a0Platform\u3000',
          enabled: 1,
          error_count: 0,
        },
      }),
    });
    findButtonByText(target, 'Save Changes').click();
    await flushUi();

    expect(emitSpy).toHaveBeenCalledWith({
      type: 'update_feed',
      feedId: 'feed-1',
      title: 'Shell Feed Title',
      category: 'Platform',
      enabled: true,
    });
    expect(mocks.syncOfflineFeedAction).toHaveBeenCalledWith(
      'offline-user',
      ['feed-1'],
      {
        type: 'update',
        enabled: true,
        title: 'Shell Feed Title',
        category: 'Platform',
        openMode: null,
      },
      { resumed: false },
    );
    expect(completeSpy).toHaveBeenCalledWith(42, { refreshSucceeded: true });
  });
  it('handles redirect loops and interrupted migrations through the normal Feed Settings edit path while keeping suspension distinct from disabled feeds', async () => {
    const target = mountFeedDetail({
      feed: {
        id: 'feed-1',
        url: 'https://private.example.com/rss.xml',
        title: 'Private Feed',
        category: 'Security',
        enabled: 1,
        poll_suspended_reason: 'auth_redirect',
        error_count: 1,
        last_error:
          'Cross-origin permanent redirect to https://moved.example.com/rss.xml paused to protect stored credentials.',
      },
    });

    // Suspended feed stays enabled (Refresh feed active), displays Reauth needed badge rather than Disabled, and mounts inline redirect banner
    expect(target.textContent).toContain('Reauth needed');
    expect(target.textContent).not.toContain('Disabled');
    const bannerSection = target.querySelector(
      'section[aria-labelledby="feed-redirect-banner-heading"]',
    );
    expect(bannerSection).not.toBeNull();
    expect(bannerSection?.textContent).toContain(
      'Cross-origin redirect requires confirmation',
    );
    expect(bannerSection?.textContent).toContain('private.example.com');
    expect(bannerSection?.textContent).toContain('moved.example.com');
    expect(findButtonByText(target, 'Authorize redirect')).toBeDefined();
    expect(findButtonByText(target, 'Update credentials')).toBeDefined();
    expect(findButtonByText(target, 'Pause feed')).toBeDefined();
    const refreshBtn = findButtonByText(target, 'Refresh feed');
    expect(refreshBtn.getAttribute('aria-disabled')).toBe('false');

    const settingsBtn = target.querySelector(
      'button[aria-label="Settings"]',
    ) as HTMLButtonElement;
    settingsBtn.click();
    await flushUi();

    const urlInput = target.querySelector(
      'input[inputmode="url"]',
    ) as HTMLInputElement;
    expect(urlInput.value).toBe('https://private.example.com/rss.xml');

    // 1. Entering a 301/308 redirect-loop URL sends only { url } and surfaces Redirect loop detected
    urlInput.value = 'https://loop-a.example.com/rss.xml';
    urlInput.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();

    mocks.fetchWithCsrf.mockResolvedValueOnce({
      ok: false,
      status: 422,
      json: async () => ({ error: 'Redirect loop detected' }),
    });

    findButtonByText(target, 'Save Changes').click();
    await flushUi();

    expect(mocks.fetchWithCsrf).toHaveBeenLastCalledWith(
      '/api/feeds/feed-1',
      expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({ url: 'https://loop-a.example.com/rss.xml' }),
      }),
    );

    const alertEl = target.querySelector('[role="alert"]');
    expect(alertEl?.textContent?.trim()).toBe('Redirect loop detected');
    expect(urlInput.getAttribute('aria-invalid')).toBe('true');
    expect(urlInput.getAttribute('aria-describedby')).toBe(
      'feed-settings-error',
    );
    expect(mocks.syncOfflineFeedAction).not.toHaveBeenCalled();

    // 2. Saving a routine metadata edit with unchanged URL sends only the modified field without url or enabled
    urlInput.value = 'https://private.example.com/rss.xml';
    urlInput.dispatchEvent(new Event('input', { bubbles: true }));
    const categoryInput = target.querySelector(
      'input[list="feed-detail-categories"]',
    ) as HTMLInputElement;
    categoryInput.value = 'SecOps';
    categoryInput.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();
    expect(urlInput.getAttribute('aria-invalid')).toBeNull();

    mocks.fetchWithCsrf.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        feed: {
          id: 'feed-1',
          url: 'https://private.example.com/rss.xml',
          title: 'Private Feed',
          category: 'SecOps',
          enabled: 1,
          poll_suspended_reason: 'auth_redirect',
          error_count: 1,
          last_error:
            'Cross-origin permanent redirect to https://moved.example.com/rss.xml paused to protect stored credentials.',
        },
      }),
    });

    findButtonByText(target, 'Save Changes').click();
    await flushUi();

    expect(mocks.fetchWithCsrf).toHaveBeenLastCalledWith(
      '/api/feeds/feed-1',
      expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({ category: 'SecOps' }),
      }),
    );

    // 3. Clicking Authorize redirect in the inline banner sends { confirm_redirect: true }, updates to canonical URL, swaps badge to Migrated from, and sets resumed: false
    mocks.fetchWithCsrf.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        feed: {
          id: 'feed-1',
          url: 'https://moved.example.com/rss.xml',
          redirected_from_url: 'https://private.example.com/rss.xml',
          title: 'Moved Feed',
          category: 'SecOps',
          enabled: 1,
          poll_suspended_reason: null,
          error_count: 0,
          last_error: null,
        },
      }),
    });

    findButtonByText(target, 'Authorize redirect').click();
    await flushUi();

    expect(mocks.fetchWithCsrf).toHaveBeenLastCalledWith(
      '/api/feeds/feed-1',
      expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({ confirm_redirect: true }),
      }),
    );
    expect(urlInput.value).toBe('https://moved.example.com/rss.xml');
    expect(target.textContent).not.toContain('Reauth needed');
    expect(
      target.querySelector(
        'section[aria-labelledby="feed-redirect-banner-heading"]',
      ),
    ).toBeNull();
    expect(target.textContent).toContain(
      'Migrated from https://private.example.com/rss.xml',
    );
    expect(mocks.syncOfflineFeedAction).toHaveBeenLastCalledWith(
      'reader',
      ['feed-1'],
      expect.objectContaining({
        type: 'update',
        enabled: true,
        title: 'Moved Feed',
        category: 'SecOps',
      }),
      { resumed: false },
    );
  });

  it('supports Update credentials one-step redirect confirmation and Pause feed from the inline recovery banner without modals', async () => {
    const target = mountFeedDetail({
      feed: {
        id: 'feed-1',
        title: 'Subscriber Dispatch',
        url: 'https://old.publisher.example/feed.xml',
        category: 'News',
        enabled: 1,
        has_auth_password: true,
        error_count: 1,
        poll_suspended_reason: 'auth_redirect',
        last_error:
          'Cross-origin permanent redirect to https://cdn.publisher-new.example/feed.xml paused to protect stored credentials.',
      },
    });

    expect(target.querySelector('[role="alertdialog"]')).toBeNull();
    expect(target.querySelector('[role="dialog"]')).toBeNull();

    // 1. Update credentials opens settings, focuses password input, and includes confirm_redirect: true on save
    findButtonByText(target, 'Update credentials').click();
    await flushUi();

    const passwordInput = target.querySelector(
      '#feed-settings-auth-password',
    ) as HTMLInputElement;
    expect(passwordInput).not.toBeNull();
    expect(document.activeElement).toBe(passwordInput);

    passwordInput.value = 'rotated-secret-2026';
    passwordInput.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();

    mocks.fetchWithCsrf.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        feed: {
          id: 'feed-1',
          url: 'https://cdn.publisher-new.example/feed.xml',
          redirected_from_url: 'https://old.publisher.example/feed.xml',
          title: 'Subscriber Dispatch',
          category: 'News',
          enabled: 1,
          has_auth_password: true,
          poll_suspended_reason: 'duplicate_redirect',
          error_count: 1,
          last_error:
            'Permanent redirect target https://merged.publisher.example/feed.xml is already subscribed.',
        },
      }),
    });

    findButtonByText(target, 'Save Changes').click();
    await flushUi();

    expect(mocks.fetchWithCsrf).toHaveBeenLastCalledWith(
      '/api/feeds/feed-1',
      expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({
          auth_password: 'rotated-secret-2026',
          confirm_redirect: true,
        }),
      }),
    );

    // 2. duplicate_redirect banner renders all recovery actions and lets the reader Pause feed inline
    const dupBanner = target.querySelector(
      'section[aria-labelledby="feed-redirect-banner-heading"]',
    );
    expect(dupBanner?.textContent).toContain(
      'Redirect target matches an existing subscription',
    );
    expect(
      Array.from(dupBanner?.querySelectorAll('button') ?? []).map((btn) =>
        btn.textContent?.trim(),
      ),
    ).toEqual(['Authorize redirect', 'Update credentials', 'Pause feed']);

    mocks.fetchWithCsrf.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        feed: {
          id: 'feed-1',
          url: 'https://cdn.publisher-new.example/feed.xml',
          title: 'Subscriber Dispatch',
          category: 'News',
          enabled: 0,
          poll_suspended_reason: 'duplicate_redirect',
          error_count: 1,
        },
      }),
    });

    findButtonByText(target, 'Pause feed').click();
    await flushUi();

    expect(mocks.fetchWithCsrf).toHaveBeenLastCalledWith(
      '/api/feeds/feed-1',
      expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({ enabled: false }),
      }),
    );
    expect(
      target.querySelector(
        'section[aria-labelledby="feed-redirect-banner-heading"]',
      ),
    ).toBeNull();
  });

  it('replaces Saved badges with Password unreadable and Cookie unreadable badges on /feeds/[id] while keeping Clear controls and non-URL saves functional', async () => {
    const target = mountFeedDetail({
      feed: {
        id: 'feed-1',
        url: 'https://private.example.com/rss.xml',
        title: 'Private Dispatch',
        category: 'Security',
        enabled: 1,
        poll_suspended_reason: 'credentials_unreadable',
        error_count: 0,
        auth_username: 'member',
        has_auth_password: false,
        auth_password_unreadable: true,
        has_cookie_header: false,
        cookie_header_unreadable: true,
      },
    });

    // Header badges show unreadable warnings and never Saved
    expect(target.textContent).toContain('Credentials unreadable');
    expect(target.textContent).toContain('Password unreadable');
    expect(target.textContent).toContain('Cookie unreadable');
    expect(target.textContent).not.toContain('Saved ••••••••');

    const settingsBtn = target.querySelector(
      'button[aria-label="Settings"]',
    ) as HTMLButtonElement;
    settingsBtn.click();
    await flushUi();

    expect(target.textContent).not.toContain('Saved ••••••••');
    const pwInput = target.querySelector(
      '#feed-settings-auth-password',
    ) as HTMLInputElement;
    expect(pwInput.getAttribute('placeholder')).toBe(
      'Enter a new password to replace unreadable password',
    );
    const clearPasswordBtn = findButtonByText(target, 'Clear password');
    const clearCookieBtn = findButtonByText(target, 'Clear cookie');
    expect(clearPasswordBtn).not.toBeNull();
    expect(clearCookieBtn).not.toBeNull();

    // 1. Non-URL metadata save omits auth_password and cookie_header so ciphertext stays untouched
    mocks.fetchWithCsrf.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        feed: {
          id: 'feed-1',
          url: 'https://private.example.com/rss.xml',
          title: 'Private Dispatch',
          category: 'Engineering',
          enabled: 1,
          poll_suspended_reason: 'credentials_unreadable',
          error_count: 0,
          auth_username: 'member',
          has_auth_password: false,
          auth_password_unreadable: true,
          has_cookie_header: false,
          cookie_header_unreadable: true,
        },
      }),
    });

    const categoryInput = target.querySelector(
      'input[list="feed-detail-categories"]',
    ) as HTMLInputElement;
    categoryInput.value = 'Engineering';
    categoryInput.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();

    findButtonByText(target, 'Save Changes').click();
    await flushUi();

    const firstPatchBody = JSON.parse(
      (mocks.fetchWithCsrf.mock.calls.at(-1)?.[1] as { body: string }).body,
    ) as Record<string, unknown>;
    expect(firstPatchBody.category).toBe('Engineering');
    expect('auth_password' in firstPatchBody).toBe(false);
    expect('cookie_header' in firstPatchBody).toBe(false);

    // 2. Settings stays open after save; click Clear password and Clear cookie, and verify Save Changes clears both secrets and removes unreadable badges
    findButtonByText(target, 'Clear password').click();
    findButtonByText(target, 'Clear cookie').click();
    await flushUi();

    mocks.fetchWithCsrf.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        feed: {
          id: 'feed-1',
          url: 'https://private.example.com/rss.xml',
          title: 'Private Dispatch',
          category: 'Engineering',
          enabled: 1,
          poll_suspended_reason: null,
          error_count: 0,
          auth_username: 'member',
          has_auth_password: false,
          auth_password_unreadable: false,
          has_cookie_header: false,
          cookie_header_unreadable: false,
        },
      }),
    });

    findButtonByText(target, 'Save Changes').click();
    await flushUi();

    const clearPatchBody = JSON.parse(
      (mocks.fetchWithCsrf.mock.calls.at(-1)?.[1] as { body: string }).body,
    ) as Record<string, unknown>;
    expect(clearPatchBody.auth_password).toBeNull();
    expect(clearPatchBody.cookie_header).toBeNull();
    expect(target.textContent).not.toContain('Password unreadable');
    expect(target.textContent).not.toContain('Cookie unreadable');
    expect(target.textContent).not.toContain('Credentials unreadable');
  });

  it('preserves focus and constant labels on Clear password and Clear cookie ToggleButtons across toggles and secret input', async () => {
    const target = mountFeedDetail({
      feed: {
        id: 'feed-1',
        url: 'https://private.example.com/rss.xml',
        title: 'Subscriber Feed',
        category: 'Security',
        enabled: 1,
        error_count: 0,
        has_auth_password: true,
        has_cookie_header: true,
      },
    });

    const settingsBtn = target.querySelector(
      'button[aria-label="Settings"]',
    ) as HTMLButtonElement;
    settingsBtn.click();
    await flushUi();

    const clearPasswordBtn = findButtonByText(target, 'Clear password');
    const clearCookieBtn = findButtonByText(target, 'Clear cookie');
    const pwInput = target.querySelector(
      '#feed-settings-auth-password',
    ) as HTMLInputElement;
    const cookieInput = target.querySelector(
      '#feed-settings-cookie-header',
    ) as HTMLInputElement;

    expect(clearPasswordBtn.getAttribute('aria-pressed')).toBe('false');
    expect(clearPasswordBtn.getAttribute('aria-label')).toBe('Clear password');
    expect(clearCookieBtn.getAttribute('aria-pressed')).toBe('false');
    expect(clearCookieBtn.getAttribute('aria-label')).toBe('Clear cookie');

    // Toggle Clear password on and off -> same DOM button stays mounted and retains focus
    clearPasswordBtn.focus();
    expect(document.activeElement).toBe(clearPasswordBtn);
    clearPasswordBtn.click();
    await flushUi();

    expect(clearPasswordBtn.isConnected).toBe(true);
    expect(document.activeElement).toBe(clearPasswordBtn);
    expect(clearPasswordBtn.getAttribute('aria-pressed')).toBe('true');
    expect(clearPasswordBtn.getAttribute('aria-label')).toBe('Clear password');
    expect(clearPasswordBtn.textContent?.trim()).toBe('Clear password');
    expect(target.textContent).toContain('Will clear on save');
    expect(target.textContent).not.toContain('Keep saved');

    clearPasswordBtn.click();
    await flushUi();
    expect(document.activeElement).toBe(clearPasswordBtn);
    expect(clearPasswordBtn.getAttribute('aria-pressed')).toBe('false');
    expect(clearPasswordBtn.textContent?.trim()).toBe('Clear password');

    // Toggle Clear password on, then type a new secret -> resets aria-pressed to false while keeping constant label
    clearPasswordBtn.click();
    await flushUi();
    expect(clearPasswordBtn.getAttribute('aria-pressed')).toBe('true');
    pwInput.value = 'fresh-secret';
    pwInput.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();
    expect(clearPasswordBtn.getAttribute('aria-pressed')).toBe('false');
    expect(clearPasswordBtn.textContent?.trim()).toBe('Clear password');

    // Toggle Clear cookie on -> same DOM button stays mounted and retains focus; typing resets aria-pressed
    clearCookieBtn.focus();
    clearCookieBtn.click();
    await flushUi();
    expect(clearCookieBtn.isConnected).toBe(true);
    expect(document.activeElement).toBe(clearCookieBtn);
    expect(clearCookieBtn.getAttribute('aria-pressed')).toBe('true');
    expect(clearCookieBtn.getAttribute('aria-label')).toBe('Clear cookie');
    expect(clearCookieBtn.textContent?.trim()).toBe('Clear cookie');

    cookieInput.value = 'session=rotated';
    cookieInput.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();
    expect(clearCookieBtn.getAttribute('aria-pressed')).toBe('false');
    expect(clearCookieBtn.textContent?.trim()).toBe('Clear cookie');
  });

  it('keeps Sanitized HTML ToggleButton mounted across preview failures, surfaces modal validation alerts without duplicates, and hands off focus on candidate discovery', async () => {
    const samplePreview = {
      article: {
        id: 'art-1',
        title: 'Sample Article',
        url: 'https://alpha.example.com/1',
      },
      title: 'Sample Article',
      content:
        '<p>Extracted body with <a id="preview-inline-link" href="https://alpha.example.com/ref">inline reference</a>.</p>',
      plainTextLength: 42,
      selectorMatches: 1,
      removedMatches: 0,
      matchCounts: { selector: 1, removed: 0 },
      mode: 'selector' as const,
      usedFallback: false,
      finalUrl: 'https://alpha.example.com/1',
    };

    const target = mountFeedDetail({
      articles: [
        {
          id: 'art-1',
          url: 'https://alpha.example.com/1',
          title: 'Sample Article',
        },
      ],
      feed: {
        id: 'feed-1',
        url: 'https://alpha.example.com/rss.xml',
        title: 'Alpha Feed',
        category: 'Engineering',
        enabled: 1,
        error_count: 0,
      },
    });

    findButtonByText(target, 'Settings').click();
    await flushUi();

    // 1. Open Live Selector Preview -> Sanitized HTML ToggleButton is mounted before/after preview loads
    mocks.fetchWithCsrf.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => samplePreview,
    });

    const previewTriggerBtn = findButtonByText(target, 'Preview Selectors');
    previewTriggerBtn.focus();
    previewTriggerBtn.click();
    await flushUi();

    const drawer = document.querySelector('[role="dialog"]') as HTMLElement;
    expect(drawer).not.toBeNull();

    const modeToggleBtn = findButtonByText(drawer, 'Sanitized HTML');
    expect(modeToggleBtn.getAttribute('aria-pressed')).toBe('false');
    expect(modeToggleBtn.getAttribute('aria-disabled')).toBe('false');
    expect(modeToggleBtn.getAttribute('aria-label')).toBe('Sanitized HTML');

    // Toggle to Sanitized HTML mode -> label stays constant, aria-pressed becomes true
    modeToggleBtn.focus();
    modeToggleBtn.click();
    await flushUi();
    expect(document.activeElement).toBe(modeToggleBtn);
    expect(modeToggleBtn.getAttribute('aria-pressed')).toBe('true');
    expect(modeToggleBtn.textContent?.trim()).toBe('Sanitized HTML');
    expect(drawer.querySelector('pre')?.textContent).toContain(
      'Extracted body',
    );

    // Failed preview refresh sets previewResult = null -> Sanitized HTML button stays mounted with aria-disabled="true" and retains focus
    let rejectPreview!: (value: unknown) => void;
    mocks.fetchWithCsrf.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          rejectPreview = resolve;
        }),
    );
    findButtonByText(drawer, 'Test Preview').click();
    await flushUi();
    modeToggleBtn.focus();
    expect(modeToggleBtn.getAttribute('aria-disabled')).toBe('true');
    expect(document.activeElement).toBe(modeToggleBtn);

    rejectPreview({
      ok: false,
      status: 502,
      json: async () => ({ error: 'Upstream publisher timed out.' }),
    });
    await flushUi();

    expect(modeToggleBtn.isConnected).toBe(true);
    expect(modeToggleBtn.getAttribute('aria-disabled')).toBe('true');
    expect(document.activeElement).toBe(modeToggleBtn);
    expect(document.activeElement).not.toBe(document.body);

    // Recover preview, focus an inline link inside rendered preview content, and fail refresh -> createFocusGuard retains focus inside drawer
    modeToggleBtn.click(); // guarded while aria-disabled="true"
    expect(modeToggleBtn.getAttribute('aria-pressed')).toBe('true');

    mocks.fetchWithCsrf.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => samplePreview,
    });
    findButtonByText(drawer, 'Test Preview').click();
    await flushUi();
    expect(modeToggleBtn.getAttribute('aria-disabled')).toBe('false');

    modeToggleBtn.click(); // switch back to rendered view
    await flushUi();
    const inlineLink = drawer.querySelector(
      '#preview-inline-link',
    ) as HTMLAnchorElement;
    expect(inlineLink).not.toBeNull();

    let resolveFailingRefresh!: (value: unknown) => void;
    mocks.fetchWithCsrf.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveFailingRefresh = resolve;
        }),
    );
    const articleSelect = drawer.querySelector('select') as HTMLSelectElement;
    inlineLink.focus();
    expect(document.activeElement).toBe(inlineLink);
    articleSelect.dispatchEvent(new Event('change', { bubbles: true }));
    await flushUi();

    resolveFailingRefresh({
      ok: false,
      status: 500,
      json: async () => ({ error: 'Preview failed' }),
    });
    await flushUi();

    expect(inlineLink.isConnected).toBe(false);
    expect(drawer.contains(document.activeElement)).toBe(true);
    expect(document.activeElement).toBe(
      findButtonByText(drawer, 'Test Preview'),
    );

    // 2. Modal selector validation errors render #selector-preview-save-error inside drawer, hide #feed-settings-error, and wire aria-invalid / aria-describedby
    const modalInputs = Array.from(
      drawer.querySelectorAll('input[type="text"]'),
    ) as HTMLInputElement[];
    const [modalCssInput, modalRemoveInput] = modalInputs;
    modalCssInput.value = 'article[[';
    modalCssInput.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();

    mocks.fetchWithCsrf.mockResolvedValueOnce({
      ok: false,
      status: 400,
      json: async () => ({
        error: 'Invalid CSS selector syntax',
        field: 'css_selector',
      }),
    });

    const saveRulesBtn = findButtonByText(drawer, 'Save Rules');
    saveRulesBtn.click();
    await flushUi();

    const modalAlert = drawer.querySelector('#selector-preview-save-error');
    expect(modalAlert).not.toBeNull();
    expect(modalAlert?.getAttribute('role')).toBe('alert');
    expect(modalAlert?.textContent?.trim()).toBe('Invalid CSS selector syntax');
    expect(document.getElementById('feed-settings-error')).toBeNull();
    expect(modalCssInput.getAttribute('aria-invalid')).toBe('true');
    expect(modalCssInput.getAttribute('aria-describedby')).toBe(
      'selector-preview-save-error',
    );
    expect(modalRemoveInput.getAttribute('aria-invalid')).toBeNull();

    // Typing into modal CSS selector clears error and aria-invalid
    modalCssInput.value = 'article .post-body';
    modalCssInput.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();
    expect(drawer.querySelector('#selector-preview-save-error')).toBeNull();
    expect(modalCssInput.getAttribute('aria-invalid')).toBeNull();

    // Remove Elements Selector validation error also wires aria-invalid and aria-describedby inside modal
    modalRemoveInput.value = '.ads[[';
    modalRemoveInput.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();

    mocks.fetchWithCsrf.mockResolvedValueOnce({
      ok: false,
      status: 400,
      json: async () => ({
        error: 'Invalid remove selector syntax',
        field: 'remove_selector',
      }),
    });

    saveRulesBtn.click();
    await flushUi();
    expect(
      drawer.querySelector('#selector-preview-save-error')?.textContent?.trim(),
    ).toBe('Invalid remove selector syntax');
    expect(modalRemoveInput.getAttribute('aria-invalid')).toBe('true');
    expect(modalRemoveInput.getAttribute('aria-describedby')).toBe(
      'selector-preview-save-error',
    );
    expect(modalCssInput.getAttribute('aria-invalid')).toBeNull();

    modalRemoveInput.value = '.ads';
    modalRemoveInput.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();
    expect(drawer.querySelector('#selector-preview-save-error')).toBeNull();
    expect(modalRemoveInput.getAttribute('aria-invalid')).toBeNull();

    // Main-panel error (poll_interval_mins) triggered from Save Rules surfaces in modal while open, then reappears in #feed-settings-error on close
    const pollInput = target.querySelector(
      'input[type="number"]',
    ) as HTMLInputElement;
    pollInput.value = '0';
    pollInput.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();

    saveRulesBtn.click();
    await flushUi();
    expect(
      drawer.querySelector('#selector-preview-save-error')?.textContent?.trim(),
    ).toBe('Poll interval must be a whole number from 1 to 1440 minutes.');
    expect(document.getElementById('feed-settings-error')).toBeNull();

    findButtonByText(drawer, 'Close').click();
    await flushUi();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(previewTriggerBtn);
    const mainAlert = document.getElementById('feed-settings-error');
    expect(mainAlert?.getAttribute('role')).toBe('alert');
    expect(mainAlert?.textContent?.trim()).toBe(
      'Poll interval must be a whole number from 1 to 1440 minutes.',
    );

    // Fix poll interval, set discovery URL, reopen Live Selector Preview, and click Save Rules -> candidate radio receives focus without trap restoration overwriting it
    pollInput.value = '';
    pollInput.dispatchEvent(new Event('input', { bubbles: true }));
    const urlInput = target.querySelector(
      'input[inputmode="url"]',
    ) as HTMLInputElement;
    urlInput.value = 'https://blog.example.com';
    urlInput.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();

    mocks.fetchWithCsrf.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => samplePreview,
    });
    previewTriggerBtn.click();
    await flushUi();

    const reopenedDrawer = document.querySelector(
      '[role="dialog"]',
    ) as HTMLElement;
    mocks.fetchWithCsrf.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        candidates: [
          {
            url: 'https://blog.example.com/rss.xml',
            title: 'Engineering Blog RSS',
            format: 'rss',
            alreadySubscribed: false,
          },
          {
            url: 'https://blog.example.com/atom.xml',
            title: 'Engineering Blog Atom',
            format: 'atom',
            alreadySubscribed: false,
          },
        ],
      }),
    });

    findButtonByText(reopenedDrawer, 'Save Rules').click();
    await flushUi();

    expect(document.querySelector('[role="dialog"]')).toBeNull();
    const candidateRadios = Array.from(
      target.querySelectorAll<HTMLInputElement>(
        'input[name="feed-settings-candidate"]',
      ),
    );
    expect(candidateRadios).toHaveLength(2);
    expect(document.activeElement).toBe(candidateRadios[0]);
    expect(document.activeElement).not.toBe(previewTriggerBtn);

    // Edge case: when all discovered candidates are already subscribed, Save Rules closes drawer and focuses Change URL
    findButtonByText(target, 'Change URL').click();
    await flushUi();

    mocks.fetchWithCsrf.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => samplePreview,
    });
    previewTriggerBtn.click();
    await flushUi();

    const thirdDrawer = document.querySelector(
      '[role="dialog"]',
    ) as HTMLElement;
    mocks.fetchWithCsrf.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        candidates: [
          {
            url: 'https://blog.example.com/rss.xml',
            title: 'Engineering Blog RSS',
            format: 'rss',
            alreadySubscribed: true,
          },
          {
            url: 'https://blog.example.com/atom.xml',
            title: 'Engineering Blog Atom',
            format: 'atom',
            alreadySubscribed: true,
          },
        ],
      }),
    });

    findButtonByText(thirdDrawer, 'Save Rules').click();
    await flushUi();

    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(findButtonByText(target, 'Change URL'));
  });
});
