import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseHTML } from 'linkedom';
import { compile, preprocess } from 'svelte/compiler';
import { render } from 'svelte/server';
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
import {
  hasShortcutModifiers,
  isModalTargetOrOpen,
} from '#lib/utils/keyboard-shortcuts.ts';
import { isBrokenThumbnailElement } from '#lib/client/article-card.ts';
import { formatSavedBookmarkDeleteWarning, isErroredFeed } from '#lib/feeds.ts';
import FeedsPage from './+page.svelte';

type TestFeed = {
  id: string;
  url: string;
  title?: string | null;
  category?: string | null;
  icon_url?: string | null;
  enabled: boolean | number;
  error_count: number;
  last_fetch_status?: string | null;
  last_fetch_at?: number | null;
  last_error?: string | null;
  poll_interval_mins?: number | null;
  health_status?: string;
  health_stale?: boolean;
  unread_count: number;
  saved_count?: number;
  visible_count: number;
  article_count: number;
};

type FeedsPageMocks = {
  refreshAll: ReturnType<typeof vi.fn>;
  fetchWithCsrf: ReturnType<typeof vi.fn>;
  importOpmlWithToasts: ReturnType<typeof vi.fn>;
  syncOfflineFeedAction: ReturnType<typeof vi.fn>;
  addToast: ReturnType<typeof vi.fn>;
  openAddFeed: ReturnType<typeof vi.fn>;
  hasShortcutModifiers: typeof hasShortcutModifiers;
  isModalTargetOrOpen: typeof isModalTargetOrOpen;
  isBrokenThumbnailElement: typeof isBrokenThumbnailElement;
  formatSavedBookmarkDeleteWarning: typeof formatSavedBookmarkDeleteWarning;
  isErroredFeed: typeof isErroredFeed;
};

declare global {
  var __feedsPageTestMocks: FeedsPageMocks | undefined;
}

const repoRoot = process.cwd();
let tempDir = '';
let svelteClient: typeof import('svelte');
let FeedsPageComponent: Parameters<typeof import('svelte').mount>[0];
let FeedIconComponent: Parameters<typeof import('svelte').mount>[0];
let resetActiveElement: () => void = () => {};

function makeFeedsFixture() {
  const now = Date.now();
  return [
    {
      id: 'feed-healthy',
      url: 'https://healthy.example.com/rss.xml',
      title: 'Healthy Engineering Weekly',
      category: 'Distributed Systems & Infrastructure Architecture',
      icon_url: null,
      enabled: 1,
      error_count: 0,
      last_fetch_status: 'success',
      last_fetch_at: now - 5 * 60_000,
      last_error: null,
      health_status: 'healthy',
      health_stale: false,
      unread_count: 12,
      saved_count: 4,
      visible_count: 28,
    },
    {
      id: 'feed-never-synced',
      url: 'https://neversynced.example.com/atom.xml',
      title: 'Pending First Sync Feed',
      category: null,
      icon_url: null,
      enabled: 1,
      error_count: 0,
      last_fetch_status: null,
      last_fetch_at: null,
      last_error: null,
      health_status: 'never',
      health_stale: false,
      unread_count: 0,
      saved_count: 0,
      visible_count: 0,
    },
    {
      id: 'feed-errored',
      url: 'https://broken.example.com/feed.xml',
      title: 'Broken Upstream Feed',
      category: 'Operations',
      icon_url: null,
      enabled: 1,
      error_count: 3,
      last_fetch_status: 'error',
      last_fetch_at: now - 45 * 60_000,
      last_error:
        'Upstream HTTP 503 Service Unavailable while fetching XML feed payload from origin server',
      health_status: 'error',
      health_stale: false,
      unread_count: 2,
      saved_count: 1,
      visible_count: 9,
    },
  ];
}

describe('/feeds +page.svelte category button target sizing and spacing', () => {
  it('renders Edit category with .btn and 24x24px minimum target utilities across healthy, Never synced, and last_error cards', () => {
    const feeds = makeFeedsFixture();
    const { body } = render(FeedsPage, {
      props: {
        data: {
          feeds,
        },
      },
      context: new Map([['openAddFeed', () => undefined]]),
    });

    const { document } = parseHTML(
      `<!doctype html><html><body>${body}</body></html>`,
    );

    expect(document.body.textContent).toContain('Healthy');
    expect(document.body.textContent).toContain('Never synced');
    expect(document.body.textContent).toContain(
      'Upstream HTTP 503 Service Unavailable',
    );

    const editButtons = Array.from(document.querySelectorAll('button')).filter(
      (btn) => btn.textContent?.trim() === 'Edit category',
    );
    expect(editButtons).toHaveLength(3);

    for (const button of editButtons) {
      expect(button.getAttribute('type')).toBe('button');
      const classes = new Set(
        (button.getAttribute('class') ?? '').split(/\s+/).filter(Boolean),
      );
      for (const expectedClass of [
        'btn',
        'preset-tonal',
        'inline-flex',
        'min-h-6',
        'min-w-6',
        'shrink-0',
        'items-center',
        'justify-center',
        'px-2.5',
        'py-1',
        'text-xs',
      ]) {
        expect(classes.has(expectedClass)).toBe(true);
      }
      expect(classes.has('hover:underline')).toBe(false);

      const row = button.parentElement;
      expect(row).not.toBeNull();
      const rowClasses = new Set(
        (row?.getAttribute('class') ?? '').split(/\s+/).filter(Boolean),
      );
      expect(rowClasses.has('flex')).toBe(true);
      expect(rowClasses.has('items-center')).toBe(true);
      expect(rowClasses.has('justify-between')).toBe(true);
      expect(rowClasses.has('gap-2')).toBe(true);

      const labelSpan = row?.querySelector('span');
      expect(labelSpan).not.toBeNull();
      const labelClasses = new Set(
        (labelSpan?.getAttribute('class') ?? '').split(/\s+/).filter(Boolean),
      );
      expect(labelClasses.has('min-w-0')).toBe(true);
      expect(labelClasses.has('truncate')).toBe(true);

      const wrapper = row?.parentElement;
      expect(wrapper).not.toBeNull();
      const wrapperClasses = new Set(
        (wrapper?.getAttribute('class') ?? '').split(/\s+/).filter(Boolean),
      );
      expect(wrapperClasses.has('my-3')).toBe(true);
      expect(wrapperClasses.has('mt-3')).toBe(false);

      const card = wrapper?.parentElement;
      expect(card).not.toBeNull();
      const cardClasses = new Set(
        (card?.getAttribute('class') ?? '').split(/\s+/).filter(Boolean),
      );
      expect(cardClasses.has('min-w-0')).toBe(true);

      const statsLink = wrapper?.nextElementSibling;
      expect(statsLink?.tagName.toLowerCase()).toBe('a');
      expect(statsLink?.getAttribute('href')).toMatch(/^\/feeds\/feed-/);
      const statsClasses = new Set(
        (statsLink?.getAttribute('class') ?? '').split(/\s+/).filter(Boolean),
      );
      expect(statsClasses.has('mt-auto')).toBe(true);
    }
  });

  it('keeps min-h-6 and min-w-6 on inline category Save and Cancel buttons', () => {
    const template = fs.readFileSync(
      path.join(repoRoot, 'src/routes/feeds/+page.svelte'),
      'utf8',
    );
    const saveMatch = template.match(
      /<button\s+type="submit"\s+class="([^"]+)"\s+disabled=\{savingCategory\}\s*>\s*Save\s*<\/button>/,
    );
    const cancelMatch = template.match(
      /<button\s+type="button"\s+class="([^"]+)"\s+onclick=\{cancelCategoryEdit\}\s+disabled=\{savingCategory\}\s*>\s*Cancel\s*<\/button>/,
    );

    expect(saveMatch).not.toBeNull();
    expect(cancelMatch).not.toBeNull();

    const saveClasses = new Set(saveMatch![1].split(/\s+/).filter(Boolean));
    expect(saveClasses.has('btn')).toBe(true);
    expect(saveClasses.has('min-h-6')).toBe(true);
    expect(saveClasses.has('min-w-6')).toBe(true);

    const cancelClasses = new Set(cancelMatch![1].split(/\s+/).filter(Boolean));
    expect(cancelClasses.has('btn')).toBe(true);
    expect(cancelClasses.has('min-h-6')).toBe(true);
    expect(cancelClasses.has('min-w-6')).toBe(true);
  });
});

function createDomEnvironment() {
  const dom = parseHTML(
    '<!doctype html><html><head></head><body><div id="app"></div></body></html>',
  );
  let activeEl: Element | null = dom.document.body;

  resetActiveElement = () => {
    activeEl = dom.document.body;
  };

  // Svelte 5 caches firstChild/nextSibling getters from Node.prototype, while
  // linkedom defines them on ParentNode/ChildNode subclasses.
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

  const setActiveElement = (el: Element | null) => {
    activeEl = el;
  };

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

  // linkedom invokes bubbling listeners with `this` set to event.target rather
  // than the registered EventTarget, whereas Svelte 5's delegated listener
  // reads `this` as the delegation root.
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

function sampleFeeds(
  overrides: Array<Partial<TestFeed> & Pick<TestFeed, 'id' | 'url'>> = [],
): TestFeed[] {
  const defaults: TestFeed[] = [
    {
      id: 'feed-1',
      url: 'https://alpha.example.com/rss.xml',
      title: 'Alpha News',
      category: 'Tech',
      enabled: 1,
      error_count: 0,
      health_status: 'healthy',
      unread_count: 4,
      saved_count: 0,
      visible_count: 10,
      article_count: 10,
    },
    {
      id: 'feed-2',
      url: 'https://beta.example.com/feed.xml',
      title: 'Beta Dispatch',
      category: 'Tech',
      enabled: 1,
      error_count: 0,
      health_status: 'healthy',
      unread_count: 2,
      saved_count: 3,
      visible_count: 8,
      article_count: 8,
    },
  ];

  if (overrides.length === 0) return defaults;
  return overrides.map((item, idx) => ({
    id: item.id,
    url: item.url,
    title: item.title ?? `Feed ${idx + 1}`,
    category: item.category === undefined ? 'Tech' : item.category,
    icon_url: item.icon_url ?? null,
    enabled: item.enabled ?? 1,
    error_count: item.error_count ?? 0,
    last_fetch_status: item.last_fetch_status ?? null,
    last_fetch_at: item.last_fetch_at ?? null,
    last_error: item.last_error ?? null,
    health_status: item.health_status ?? 'healthy',
    unread_count: item.unread_count ?? 1,
    saved_count: item.saved_count ?? 0,
    visible_count: item.visible_count ?? 5,
    article_count: item.article_count ?? 5,
  }));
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

function toggleCheckbox(input: HTMLInputElement, checked: boolean) {
  input.checked = checked;
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

function dispatchEscape(
  target: EventTarget = document.activeElement ?? document.body,
  extra: Partial<{
    ctrlKey: boolean;
    altKey: boolean;
    metaKey: boolean;
    shiftKey: boolean;
  }> = {},
) {
  const event = new Event('keydown', {
    bubbles: true,
    cancelable: true,
  }) as KeyboardEvent;
  Object.assign(event, {
    key: 'Escape',
    shiftKey: extra.shiftKey ?? false,
    ctrlKey: extra.ctrlKey ?? false,
    altKey: extra.altKey ?? false,
    metaKey: extra.metaKey ?? false,
    isComposing: false,
    repeat: false,
  });
  target.dispatchEvent(event);
  return event;
}

describe('feeds page batch delete alertdialog accessibility', () => {
  let dom: ReturnType<typeof parseHTML>;
  let mountedInstance: Record<string, unknown> | null = null;
  let mocks: FeedsPageMocks;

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

    svelteClient = (await import(svelteClientUrl)) as typeof import('svelte');

    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'feeds-page-test-'));
    const stubsPath = path.join(tempDir, 'stubs.mjs');
    fs.writeFileSync(
      stubsPath,
      [
        'export const fade = () => ({ duration: 0 });',
        'export const fly = () => ({ duration: 0 });',
        'export const refreshAll = (...args) => globalThis.__feedsPageTestMocks.refreshAll(...args);',
        'export const fetchWithCsrf = (...args) => globalThis.__feedsPageTestMocks.fetchWithCsrf(...args);',
        'export const importOpmlWithToasts = (...args) => globalThis.__feedsPageTestMocks.importOpmlWithToasts(...args);',
        'export const syncOfflineFeedAction = (...args) => globalThis.__feedsPageTestMocks.syncOfflineFeedAction(...args);',
        'export const addToast = (...args) => globalThis.__feedsPageTestMocks.addToast(...args);',
        'export const hasShortcutModifiers = (...args) => globalThis.__feedsPageTestMocks.hasShortcutModifiers(...args);',
        'export const isModalTargetOrOpen = (...args) => globalThis.__feedsPageTestMocks.isModalTargetOrOpen(...args);',
        'export const isBrokenThumbnailElement = (...args) => globalThis.__feedsPageTestMocks.isBrokenThumbnailElement(...args);',
        'export const formatSavedBookmarkDeleteWarning = (...args) => globalThis.__feedsPageTestMocks.formatSavedBookmarkDeleteWarning(...args);',
        'export const isErroredFeed = (...args) => globalThis.__feedsPageTestMocks.isErroredFeed(...args);',
      ].join('\n'),
      'utf8',
    );
    const stubsUrl = pathToFileURL(stubsPath).href;

    const compileSvelteToMjs = async (
      relPath: string,
      outFile: string,
      extraRewrites: Record<string, string> = {},
    ) => {
      const fullPath = path.join(repoRoot, relPath);
      const rawSource = fs.readFileSync(fullPath, 'utf8');
      const preprocessed = await preprocess(rawSource, vitePreprocess(), {
        filename: fullPath,
      });
      const compiled = compile(preprocessed.code, {
        filename: fullPath,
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
          /from\s+['"]#lib\/client\/csrf\.ts['"]/g,
          `from ${JSON.stringify(stubsUrl)}`,
        )
        .replace(
          /from\s+['"]#lib\/client\/article-card\.ts['"]/g,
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
          /from\s+['"]#lib\/utils\/keyboard-shortcuts\.ts['"]/g,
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

    const feedConfirmDialogUrl = await compileSvelteToMjs(
      'src/lib/components/FeedConfirmDialog.svelte',
      'FeedConfirmDialog.mjs',
    );
    const feedIconUrl = await compileSvelteToMjs(
      'src/lib/components/FeedIcon.svelte',
      'FeedIcon.mjs',
    );
    const feedsPageUrl = await compileSvelteToMjs(
      'src/routes/feeds/+page.svelte',
      'FeedsPage.mjs',
      {
        '#lib/components/FeedConfirmDialog.svelte': feedConfirmDialogUrl,
        '#lib/components/FeedIcon.svelte': feedIconUrl,
      },
    );

    const iconMod = (await import(feedIconUrl)) as {
      default: Parameters<typeof import('svelte').mount>[0];
    };
    FeedIconComponent = iconMod.default;

    const mod = (await import(feedsPageUrl)) as {
      default: Parameters<typeof import('svelte').mount>[0];
    };
    FeedsPageComponent = mod.default;
  });

  afterAll(() => {
    if (tempDir) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
    globalThis.__feedsPageTestMocks = undefined;
    vi.unstubAllGlobals();
  });

  beforeEach(() => {
    stubDomGlobals(dom);
    dom.document.head.innerHTML = '';
    dom.document.body.innerHTML = '<div id="app"></div>';
    resetActiveElement();
    mocks = {
      refreshAll: vi.fn().mockResolvedValue(undefined),
      fetchWithCsrf: vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ updated: 1 }),
      }),
      importOpmlWithToasts: vi.fn(),
      syncOfflineFeedAction: vi.fn().mockResolvedValue(undefined),
      addToast: vi.fn(),
      openAddFeed: vi.fn(),
      hasShortcutModifiers,
      isModalTargetOrOpen,
      isBrokenThumbnailElement,
      formatSavedBookmarkDeleteWarning,
      isErroredFeed,
    };
    globalThis.__feedsPageTestMocks = mocks;
  });

  afterEach(async () => {
    if (mountedInstance) {
      await svelteClient.unmount(mountedInstance);
      mountedInstance = null;
    }
    vi.unstubAllGlobals();
  });

  function mountFeedsPage(feeds: TestFeed[] = sampleFeeds()) {
    const target = document.getElementById('app') as HTMLElement;
    mountedInstance = svelteClient.mount(FeedsPageComponent, {
      target,
      props: { data: { feeds, totalUnread: 6 } },
      context: new Map([['openAddFeed', mocks.openAddFeed]]),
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

  it('focuses Cancel on open and wires aria-labelledby and aria-describedby without bookmark warning when saved_count is 0', async () => {
    const target = mountFeedsPage();

    const alphaCheckbox = target.querySelector(
      'input[aria-label="Select Alpha News"]',
    ) as HTMLInputElement;
    toggleCheckbox(alphaCheckbox, true);
    await flushUi();

    const deleteButton = findButtonByText(target, 'Delete');
    deleteButton.focus();
    expect(document.activeElement).toBe(deleteButton);

    deleteButton.click();
    await flushUi();

    const alertdialog = target.querySelector(
      '[role="alertdialog"]',
    ) as HTMLElement | null;
    expect(alertdialog).not.toBeNull();
    expect(alertdialog?.hasAttribute('aria-label')).toBe(false);

    const labelledBy = alertdialog?.getAttribute('aria-labelledby') ?? '';
    expect(labelledBy).toBe('confirm-batch-delete-heading');
    const headingEl = document.getElementById(labelledBy);
    expect(headingEl?.tagName.toUpperCase()).toBe('H2');
    expect(headingEl?.textContent?.trim()).toBe('Confirm feed deletion');

    const describedByIds = (alertdialog?.getAttribute('aria-describedby') ?? '')
      .split(/\s+/)
      .filter(Boolean);
    expect(describedByIds).toEqual(['confirm-batch-delete-description']);
    expect(describedByIds).not.toContain(labelledBy);

    const descriptionEl = document.getElementById(describedByIds[0]);
    expect(descriptionEl?.textContent?.replace(/\s+/g, ' ').trim()).toContain(
      'Delete 1 selected feed? All of their articles will be removed.',
    );
    expect(document.getElementById('confirm-batch-delete-warning')).toBeNull();

    const cancelButton = findButtonByText(alertdialog!, 'Cancel');
    expect(document.activeElement).toBe(cancelButton);
  });

  it('includes the saved-bookmark warning ID in aria-describedby when selectedSavedCount > 0', async () => {
    const target = mountFeedsPage();

    const selectShownButton = findButtonByText(target, 'Select shown');
    selectShownButton.click();
    await flushUi();

    const deleteButton = findButtonByText(target, 'Delete');
    deleteButton.click();
    await flushUi();

    const alertdialog = target.querySelector(
      '[role="alertdialog"]',
    ) as HTMLElement;
    const describedByIds = (alertdialog.getAttribute('aria-describedby') ?? '')
      .split(/\s+/)
      .filter(Boolean);

    expect(describedByIds).toEqual([
      'confirm-batch-delete-description',
      'confirm-batch-delete-warning',
    ]);

    for (const id of describedByIds) {
      const node = document.getElementById(id);
      expect(node).not.toBeNull();
      expect(node?.textContent?.trim().length).toBeGreaterThan(0);
    }

    expect(
      document
        .getElementById('confirm-batch-delete-warning')
        ?.textContent?.replace(/\s+/g, ' ')
        .trim(),
    ).toContain(
      'Warning: This will permanently delete 3 saved bookmarks stored in these feeds.',
    );
  });

  it('restores focus to Delete when clicking Cancel or pressing Escape', async () => {
    const target = mountFeedsPage();

    const alphaCheckbox = target.querySelector(
      'input[aria-label="Select Alpha News"]',
    ) as HTMLInputElement;
    toggleCheckbox(alphaCheckbox, true);
    await flushUi();

    const deleteButton = findButtonByText(target, 'Delete');
    deleteButton.click();
    await flushUi();

    const cancelButton = findButtonByText(target, 'Cancel');
    expect(document.activeElement).toBe(cancelButton);

    // Dismiss via Cancel button
    cancelButton.click();
    await flushUi();

    expect(target.querySelector('[role="alertdialog"]')).toBeNull();
    expect(document.activeElement).toBe(deleteButton);

    // Reopen and dismiss via Escape key
    deleteButton.click();
    await flushUi();
    expect(target.querySelector('[role="alertdialog"]')).not.toBeNull();

    const escapeEvent = dispatchEscape();
    await flushUi();

    expect(escapeEvent.defaultPrevented).toBe(true);
    expect(target.querySelector('[role="alertdialog"]')).toBeNull();
    expect(document.activeElement).toBe(deleteButton);
  });

  it('ignores Escape when an aria-modal or open dialog overlay is active or while batchPending is true', async () => {
    const target = mountFeedsPage();

    const alphaCheckbox = target.querySelector(
      'input[aria-label="Select Alpha News"]',
    ) as HTMLInputElement;
    toggleCheckbox(alphaCheckbox, true);
    await flushUi();

    const deleteButton = findButtonByText(target, 'Delete');
    deleteButton.click();
    await flushUi();

    // 1. Active aria-modal="true" overlay (e.g., Add Feed or KeyboardShortcuts)
    const modalOverlay = document.createElement('div');
    modalOverlay.setAttribute('role', 'dialog');
    modalOverlay.setAttribute('aria-modal', 'true');
    document.body.appendChild(modalOverlay);

    const modalEscape = dispatchEscape(modalOverlay);
    await flushUi();
    expect(modalEscape.defaultPrevented).toBe(false);
    expect(target.querySelector('[role="alertdialog"]')).not.toBeNull();
    modalOverlay.remove();

    // 2. Open native <dialog open> overlay (e.g., Offline article reader)
    const nativeDialog = document.createElement('dialog');
    nativeDialog.setAttribute('open', '');
    document.body.appendChild(nativeDialog);

    const dialogEscape = dispatchEscape(document.body);
    await flushUi();
    expect(dialogEscape.defaultPrevented).toBe(false);
    expect(target.querySelector('[role="alertdialog"]')).not.toBeNull();
    nativeDialog.remove();

    // 3. While batchPending is true (e.g., an in-flight batch mutation)
    let resolveFetch!: (value: unknown) => void;
    mocks.fetchWithCsrf.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveFetch = resolve;
        }),
    );

    const enableButton = findButtonByText(target, 'Enable');
    enableButton.click();
    await flushUi();

    // Even if Escape is pressed while batchPending is true, nothing throws or steals focus
    const pendingEscape = dispatchEscape(document.body);
    expect(pendingEscape.defaultPrevented).toBe(false);

    resolveFetch({ ok: true, json: async () => ({ updated: 1 }) });
    await flushUi();
  });

  it('moves focus to the Feeds heading when Confirm delete clears selectedIds and unmounts the bulk toolbar', async () => {
    const target = mountFeedsPage();

    const alphaCheckbox = target.querySelector(
      'input[aria-label="Select Alpha News"]',
    ) as HTMLInputElement;
    toggleCheckbox(alphaCheckbox, true);
    await flushUi();

    const deleteButton = findButtonByText(target, 'Delete');
    deleteButton.click();
    await flushUi();

    const confirmDeleteButton = findButtonByText(target, 'Confirm delete');
    confirmDeleteButton.click();
    await flushUi();

    expect(mocks.fetchWithCsrf).toHaveBeenCalledWith(
      '/api/feeds/batch',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ feedIds: ['feed-1'], action: 'delete' }),
      }),
    );
    expect(target.querySelector('[role="alertdialog"]')).toBeNull();
    expect(
      target.querySelector('[role="region"][aria-label="Bulk feed actions"]'),
    ).toBeNull();

    const feedsHeading = document.getElementById('feeds-heading');
    expect(feedsHeading).not.toBeNull();
    expect(document.activeElement).toBe(feedsHeading);
  });

  it('restores focus to Delete when a batch delete request fails and keeps selection intact', async () => {
    mocks.fetchWithCsrf.mockResolvedValueOnce({
      ok: false,
      json: async () => ({ error: 'Server busy' }),
    });

    const target = mountFeedsPage();

    const alphaCheckbox = target.querySelector(
      'input[aria-label="Select Alpha News"]',
    ) as HTMLInputElement;
    toggleCheckbox(alphaCheckbox, true);
    await flushUi();

    const deleteButton = findButtonByText(target, 'Delete');
    deleteButton.click();
    await flushUi();

    const confirmDeleteButton = findButtonByText(target, 'Confirm delete');
    confirmDeleteButton.click();
    await flushUi();

    expect(mocks.addToast).toHaveBeenCalledWith('Server busy', 'error');
    expect(target.querySelector('[role="alertdialog"]')).toBeNull();
    expect(deleteButton.disabled).toBe(false);
    expect(document.activeElement).toBe(deleteButton);
  });

  it('reconciles offline cache in one batch pass across enable, disable, set_category, and delete and isolates refreshAll rejections', async () => {
    const target = mountFeedsPage(
      sampleFeeds([
        { id: 'feed-paused', url: 'https://p.example/rss', enabled: 0 },
        { id: 'feed-active', url: 'https://a.example/rss', enabled: 1 },
      ]),
    );

    const selectShown = findButtonByText(target, 'Select shown');
    selectShown.click();
    await flushUi();

    // 1. Batch enable (one selected feed was paused -> resumed: true)
    mocks.refreshAll.mockRejectedValueOnce(
      new Error('transient refresh error'),
    );
    findButtonByText(target, 'Enable').click();
    await flushUi();

    expect(mocks.syncOfflineFeedAction).toHaveBeenCalledTimes(1);
    expect(mocks.syncOfflineFeedAction).toHaveBeenLastCalledWith(
      'admin',
      ['feed-paused', 'feed-active'],
      { type: 'update', enabled: true },
      { resumed: true },
    );
    expect(mocks.addToast).toHaveBeenLastCalledWith(
      'Enabled 1 feed',
      'success',
    );
    expect(mocks.addToast).not.toHaveBeenCalledWith(expect.anything(), 'error');

    // 2. Batch disable
    findButtonByText(target, 'Select shown').click();
    await flushUi();
    findButtonByText(target, 'Pause').click();
    await flushUi();

    expect(mocks.syncOfflineFeedAction).toHaveBeenCalledTimes(2);
    expect(mocks.syncOfflineFeedAction).toHaveBeenLastCalledWith(
      'admin',
      ['feed-paused', 'feed-active'],
      { type: 'update', enabled: false },
      { resumed: false },
    );

    // 3. Batch set_category
    findButtonByText(target, 'Select shown').click();
    await flushUi();
    const batchCategoryInput = target.querySelector(
      'input[aria-label="Category for selected feeds"]',
    ) as HTMLInputElement;
    batchCategoryInput.value = 'Security';
    batchCategoryInput.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();

    const batchForm = batchCategoryInput.closest('form') as HTMLFormElement;
    batchForm.dispatchEvent(
      new Event('submit', { bubbles: true, cancelable: true }),
    );
    await flushUi();

    expect(mocks.syncOfflineFeedAction).toHaveBeenCalledTimes(3);
    expect(mocks.syncOfflineFeedAction).toHaveBeenLastCalledWith(
      'admin',
      ['feed-paused', 'feed-active'],
      { type: 'update', category: 'Security' },
      { resumed: false },
    );

    // 4. Batch delete
    findButtonByText(target, 'Select shown').click();
    await flushUi();
    findButtonByText(target, 'Delete').click();
    await flushUi();
    findButtonByText(target, 'Confirm delete').click();
    await flushUi();

    expect(mocks.syncOfflineFeedAction).toHaveBeenCalledTimes(4);
    expect(mocks.syncOfflineFeedAction).toHaveBeenLastCalledWith(
      'admin',
      ['feed-paused', 'feed-active'],
      { type: 'delete' },
      { resumed: false },
    );
  });

  it('requires Boolean(feed.enabled) for Errored filter counts and card last_error display', async () => {
    const target = mountFeedsPage(
      sampleFeeds([
        {
          id: 'paused-err',
          url: 'https://paused.example/rss',
          title: 'Paused Stale Error Feed',
          enabled: 0,
          error_count: 4,
          health_status: 'error',
          last_fetch_status: 'error',
          last_error: 'Stale paused upstream 502 error',
        },
        {
          id: 'active-err',
          url: 'https://active.example/rss',
          title: 'Active Errored Feed',
          enabled: 1,
          error_count: 2,
          health_status: 'error',
          last_fetch_status: 'error',
          last_error: 'Live upstream 500 error',
        },
      ]),
    );

    expect(target.textContent).not.toContain('Stale paused upstream 502 error');
    expect(target.textContent).toContain('Live upstream 500 error');

    const erroredTab = Array.from(target.querySelectorAll('button')).find(
      (btn) => btn.textContent?.replace(/\s+/g, ' ').includes('Errored'),
    ) as HTMLButtonElement;
    expect(erroredTab.textContent?.replace(/\s+/g, ' ').trim()).toBe(
      'Errored (1)',
    );

    erroredTab.click();
    await flushUi();

    expect(target.textContent).toContain('Active Errored Feed');
    expect(target.textContent).not.toContain('Paused Stale Error Feed');
  });

  it('focuses inline category input on open, cancels on Escape, and restores focus to Edit category after cancel or save', async () => {
    const target = mountFeedsPage();

    const editBtn = document.getElementById(
      'edit-category-feed-1',
    ) as HTMLButtonElement;
    expect(editBtn).not.toBeNull();

    editBtn.click();
    await flushUi();

    const categoryInput = target.querySelector(
      'input[aria-label="Category for Alpha News"]',
    ) as HTMLInputElement;
    expect(categoryInput).not.toBeNull();
    expect(document.activeElement).toBe(categoryInput);

    // Press Escape inside inline category input -> cancels and restores focus to Edit category
    const esc = dispatchEscape(categoryInput);
    await flushUi();

    expect(esc.defaultPrevented).toBe(true);
    expect(
      target.querySelector('input[aria-label="Category for Alpha News"]'),
    ).toBeNull();
    const restoredBtnAfterCancel = document.getElementById(
      'edit-category-feed-1',
    ) as HTMLButtonElement;
    expect(document.activeElement).toBe(restoredBtnAfterCancel);

    // Reopen and save -> reconciles offline cache, isolates refreshAll error, and restores focus to Edit category
    restoredBtnAfterCancel.click();
    await flushUi();

    const reopenedInput = target.querySelector(
      'input[aria-label="Category for Alpha News"]',
    ) as HTMLInputElement;
    expect(document.activeElement).toBe(reopenedInput);
    reopenedInput.value = 'Infrastructure';
    reopenedInput.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();

    mocks.fetchWithCsrf.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        feed: { id: 'feed-1', category: 'Infrastructure' },
      }),
    });
    mocks.refreshAll.mockRejectedValueOnce(new Error('refresh failure'));

    const form = reopenedInput.closest('form') as HTMLFormElement;
    form.dispatchEvent(
      new Event('submit', { bubbles: true, cancelable: true }),
    );
    await flushUi();

    expect(mocks.syncOfflineFeedAction).toHaveBeenCalledWith(
      'admin',
      ['feed-1'],
      { type: 'update', category: 'Infrastructure' },
    );
    expect(mocks.addToast).toHaveBeenCalledWith('Category updated', 'success');
    const restoredBtnAfterSave = document.getElementById(
      'edit-category-feed-1',
    ) as HTMLButtonElement;
    expect(document.activeElement).toBe(restoredBtnAfterSave);
  });

  it('replaces broken or zero-width feed icons with fallback glyph in cards and RSS icon in sidebar', async () => {
    const target = mountFeedsPage(
      sampleFeeds([
        {
          id: 'icon-err',
          url: 'https://icon-err.example/rss',
          title: 'Broken Icon Feed',
          icon_url: 'https://icon-err.example/favicon.ico',
        },
        {
          id: 'icon-zero',
          url: 'https://icon-zero.example/rss',
          title: 'Zero Width Icon Feed',
          icon_url: 'https://icon-zero.example/empty.png',
        },
      ]),
    );

    const imgs = Array.from(target.querySelectorAll('img'));
    expect(imgs).toHaveLength(2);

    // Trigger onerror on first feed icon
    imgs[0].dispatchEvent(new Event('error'));
    // Trigger onload with naturalWidth === 0 on second feed icon
    Object.defineProperty(imgs[1], 'naturalWidth', {
      value: 0,
      configurable: true,
    });
    imgs[1].dispatchEvent(new Event('load'));
    await flushUi();

    expect(target.querySelectorAll('img')).toHaveLength(0);
    expect(
      Array.from(target.querySelectorAll('span[aria-hidden="true"]')).filter(
        (el) => el.textContent === '✦',
      ),
    ).toHaveLength(2);

    // Also verify sidebar variant renders RSS SVG on zero-width/broken icon
    await svelteClient.unmount(mountedInstance!);
    mountedInstance = null;
    target.innerHTML = '';

    mountedInstance = svelteClient.mount(FeedIconComponent, {
      target,
      props: {
        src: 'https://sidebar.example/broken.ico',
        variant: 'sidebar',
      },
    });
    svelteClient.flushSync();

    const sidebarImg = target.querySelector('img') as HTMLImageElement;
    expect(sidebarImg).not.toBeNull();
    sidebarImg.dispatchEvent(new Event('error'));
    await flushUi();

    expect(target.querySelector('img')).toBeNull();
    expect(target.querySelector('svg')).not.toBeNull();
  });
});
