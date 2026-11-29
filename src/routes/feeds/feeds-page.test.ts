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
import { createTestDb, type TestDbHandle } from '#lib/server/db/test-db.ts';
import {
  hasShortcutModifiers,
  isModalTargetOrOpen,
} from '#lib/utils/keyboard-shortcuts.ts';
import { load } from './+page.server';
import FeedsPage from './+page.svelte';

describe('/feeds +page.server load', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-feeds-page-');
  });

  beforeEach(() => {
    testDb.reset();
  });

  afterAll(() => {
    testDb.cleanup();
  });

  it('exposes lifecycle columns, suspended health_status, and MAX(a.published_at) as last_published_at while preserving unread counts on suspended feeds', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();
    const olderPostAt = now - 90 * 86_400_000;
    const latestPostAt = now - 2 * 86_400_000;

    db.prepare(
      `INSERT INTO feeds (
        id, url, title, category, enabled, error_count,
        poll_suspended_reason, last_http_status, redirected_from_url,
        last_fetch_status, last_fetch_at, last_error, created_at, updated_at
      ) VALUES
        ('f-active', 'https://canonical.example/rss', 'Active Migrated', 'Tech', 1, 0, NULL, 200, 'https://old.example/rss', 'success', ?, '', ?, ?),
        ('f-410', 'https://retired.example/rss', 'Retired Blog', 'Essays', 1, 1, 'gone_410', 410, NULL, 'error', ?, 'HTTP error 410 (Gone)', ?, ?),
        ('f-paused', 'https://paused.example/rss', 'User Paused', 'Archive', 0, 0, NULL, NULL, NULL, 'never', NULL, '', ?, ?)`,
    ).run(now, now, now, now, now, now, now, now);

    db.prepare(
      `INSERT INTO articles (
        id, feed_id, guid, url, title, published_at, read, hidden, rejected, thumbs_down, fetched_at, created_at, updated_at
      ) VALUES
        ('a-1', 'f-active', 'g1', 'https://canonical.example/1', 'Old Post', ?, 1, 0, 0, 0, ?, ?, ?),
        ('a-2', 'f-active', 'g2', 'https://canonical.example/2', 'Recent Post', ?, 0, 0, 0, 0, ?, ?, ?),
        ('a-3', 'f-410', 'g3', 'https://retired.example/farewell', 'Farewell Unread', ?, 0, 0, 0, 0, ?, ?, ?),
        ('a-4', 'f-paused', 'g4', 'https://paused.example/1', 'Paused Unread', ?, 0, 0, 0, 0, ?, ?, ?)`,
    ).run(
      olderPostAt,
      now,
      now,
      now,
      latestPostAt,
      now,
      now,
      now,
      olderPostAt,
      now,
      now,
      now,
      olderPostAt,
      now,
      now,
      now,
    );

    const data = (await load({
      locals: { sessionId: 'sess-1' },
    } as Parameters<typeof load>[0])) as {
      feeds: Array<{
        id: string;
        enabled: number;
        poll_suspended_reason: string | null;
        last_http_status: number | null;
        redirected_from_url: string | null;
        last_published_at: number | null;
        unread_count: number;
        health_status: string;
      }>;
    };

    const active = data.feeds.find((f) => f.id === 'f-active')!;
    expect(active).toMatchObject({
      enabled: 1,
      poll_suspended_reason: null,
      last_http_status: 200,
      redirected_from_url: 'https://old.example/rss',
      last_published_at: latestPostAt,
      unread_count: 1,
      health_status: 'healthy',
    });

    const retired = data.feeds.find((f) => f.id === 'f-410')!;
    expect(retired).toMatchObject({
      enabled: 1,
      poll_suspended_reason: 'gone_410',
      last_http_status: 410,
      redirected_from_url: null,
      last_published_at: olderPostAt,
      unread_count: 1,
      health_status: 'suspended',
    });

    // Suspended feed retains enabled=1 so its unread story counts toward totalUnread, while user-paused (enabled=0) does not
    const totalUnread = data.feeds.reduce(
      (sum, feed) =>
        feed.enabled ? sum + Number(feed.unread_count || 0) : sum,
      0,
    );
    expect(totalUnread).toBe(2);
  });
});

type TestFeed = {
  id: string;
  url: string;
  title?: string | null;
  category?: string | null;
  icon_url?: string | null;
  enabled: boolean | number;
  error_count: number;
  poll_suspended_reason?: string | null;
  last_http_status?: number | null;
  redirected_from_url?: string | null;
  last_fetch_status?: string | null;
  last_fetch_at?: number | null;
  last_error?: string | null;
  health_status?: string;
  health_stale?: boolean;
  unread_count: number;
  saved_count?: number;
  visible_count: number;
  last_published_at?: number | null;
};

type FeedsPageMocks = {
  refreshAll: ReturnType<typeof vi.fn>;
  fetchWithCsrf: ReturnType<typeof vi.fn>;
  importOpmlWithToasts: ReturnType<typeof vi.fn>;
  addToast: ReturnType<typeof vi.fn>;
  openAddFeed: ReturnType<typeof vi.fn>;
  hasShortcutModifiers: typeof hasShortcutModifiers;
  isModalTargetOrOpen: typeof isModalTargetOrOpen;
};

declare global {
  var __feedsPageTestMocks: FeedsPageMocks | undefined;
}

const repoRoot = process.cwd();
let tempDir = '';
let svelteClient: typeof import('svelte');
let FeedsPageComponent: Parameters<typeof import('svelte').mount>[0];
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
    },
  ];

  if (overrides.length === 0) return defaults;
  return overrides.map((item, idx) => ({
    id: item.id,
    url: item.url,
    title: item.title ?? `Feed ${idx + 1}`,
    category: item.category ?? 'Tech',
    enabled: item.enabled ?? 1,
    error_count: item.error_count ?? 0,
    health_status: item.health_status ?? 'healthy',
    unread_count: item.unread_count ?? 1,
    saved_count: item.saved_count ?? 0,
    visible_count: item.visible_count ?? 5,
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
        'export const addToast = (...args) => globalThis.__feedsPageTestMocks.addToast(...args);',
        'export const hasShortcutModifiers = (...args) => globalThis.__feedsPageTestMocks.hasShortcutModifiers(...args);',
        'export const isModalTargetOrOpen = (...args) => globalThis.__feedsPageTestMocks.isModalTargetOrOpen(...args);',
      ].join('\n'),
      'utf8',
    );
    const stubsUrl = pathToFileURL(stubsPath).href;

    const componentPath = path.join(repoRoot, 'src/routes/feeds/+page.svelte');
    const rawSource = fs.readFileSync(componentPath, 'utf8');
    const preprocessed = await preprocess(rawSource, vitePreprocess(), {
      filename: componentPath,
    });
    const compiled = compile(preprocessed.code, {
      filename: componentPath,
      generate: 'client',
    });

    const rewrittenCode = compiled.js.code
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
        /from\s+['"]#lib\/feeds\.ts['"]/g,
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

    const compiledPath = path.join(tempDir, 'FeedsPage.mjs');
    fs.writeFileSync(compiledPath, rewrittenCode, 'utf8');
    const mod = (await import(pathToFileURL(compiledPath).href)) as {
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
      addToast: vi.fn(),
      openAddFeed: vi.fn(),
      hasShortcutModifiers,
      isModalTargetOrOpen,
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
      props: { data: { feeds } },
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
});
