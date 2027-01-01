import { flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setupDomTestEnv, type DomTestEnv } from '#lib/test-utils/dom.ts';
import { createReactiveProps } from '#lib/test-utils/reactive-props.svelte.ts';
import { clearSessionExpired } from '#lib/client/auth.ts';
import {
  SHORTCUT_SHELL_CONTEXT_KEY,
  type ShortcutKeyEvent,
} from '#lib/utils/keyboard-shortcuts.ts';

const pageMock = vi.hoisted(() => ({
  url: new URL('http://localhost/articles/art-step-1'),
  data: {
    userId: 'admin',
    sessionId: 'test-session',
    globalSettings: { articleOpenMode: 'app', hideOnOpen: false },
  } as Record<string, unknown>,
}));

vi.mock('$app/state', () => ({
  page: pageMock,
}));

const gotoMock = vi.hoisted(() => vi.fn(async () => {}));

vi.mock('$app/navigation', () => ({
  beforeNavigate: () => {},
  goto: gotoMock,
  invalidate: async () => {},
  refreshAll: async () => {},
}));

import KeyboardShortcuts from '#lib/components/KeyboardShortcuts.svelte';
import Page from './+page.svelte';

type ShortcutShellRegistration = {
  onCloseMenu?: (menu: Element | null) => void;
  onEscape?: (event: ShortcutKeyEvent) => boolean;
  onShortcut?: (event: ShortcutKeyEvent) => boolean;
};

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.has(key) ? store.get(key)! : null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
  };
}

function makeRect(overrides: Partial<DOMRect> = {}): DOMRect {
  return {
    top: 120,
    bottom: 160,
    left: 100,
    right: 600,
    width: 500,
    height: 40,
    x: 100,
    y: 120,
    toJSON: () => ({}),
    ...overrides,
  } as DOMRect;
}

function makeKeyEvent(
  key: string,
  overrides: Partial<ShortcutKeyEvent & { code?: string }> = {},
): ShortcutKeyEvent & {
  code?: string;
  preventDefault: ReturnType<typeof vi.fn>;
} {
  let defaultPrevented = Boolean(overrides.defaultPrevented);
  const preventDefault = vi.fn(() => {
    defaultPrevented = true;
  });
  return {
    key,
    shiftKey: false,
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    isComposing: false,
    repeat: false,
    target: null,
    ...overrides,
    get defaultPrevented() {
      return defaultPrevented;
    },
    preventDefault,
  };
}

function makeHighlight(
  id: string,
  quoteText: string,
  note = '',
): Record<string, unknown> {
  return {
    id,
    articleId: 'art-step-1',
    quoteText,
    prefixText: '',
    suffixText: '',
    note,
    createdAt: 1_700_000_000,
    updatedAt: 1_700_000_000,
  };
}

function makeArticleData(
  options: {
    article?: Record<string, unknown>;
    highlights?: Array<Record<string, unknown>>;
  } = {},
) {
  return {
    article: {
      id: 'art-step-1',
      feed_id: 'feed-1',
      feed_title: 'Systems Journal',
      title: 'Longform Keyboard Navigation',
      author: 'Alex Reader',
      url: 'https://example.com/posts/keyboard-nav',
      content: [
        '<p>Introductory paragraph before any section headings.</p>',
        '<h2 id="sec-overview">Overview</h2>',
        '<p>First notable passage about keyboard ergonomics in web readers.</p>',
        '<details id="deep-dive-box"><summary>Deep dive</summary>',
        '<h2 id="sec-deep-dive">Deep Dive</h2>',
        '<p>Hidden insight inside a collapsible details section for testing.</p>',
        '</details>',
        '<h2 id="sec-wrap-up">Wrap Up</h2>',
        '<p>Closing conclusion passage worth highlighting for later review.</p>',
      ].join(''),
      summary: 'Summary text.',
      published_at: 1_700_000_000,
      read: false,
      saved: false,
      hidden: false,
      explicitly_hidden: false,
      thumbs_up: false,
      thumbs_down: false,
      body_origin: 'feed',
      ...options.article,
    },
    neighbors: { previous: null, next: null },
    highlights: options.highlights ?? [],
  };
}

function installReaderDom(env: DomTestEnv) {
  const { window, document } = env;
  const localStorage = createMemoryStorage();
  const sessionStorage = createMemoryStorage();

  const matchMedia = vi.fn((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }));

  const computedStyleStub = () =>
    ({
      scrollMarginTop: '40px',
      opacity: '1',
      transform: 'none',
      getPropertyValue: () => '',
    }) as unknown as CSSStyleDeclaration;

  (
    window.Element.prototype as unknown as { scrollIntoView?: () => void }
  ).scrollIntoView = vi.fn();

  Object.defineProperty(window, 'localStorage', {
    value: localStorage,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(window, 'sessionStorage', {
    value: sessionStorage,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(window, 'matchMedia', {
    value: matchMedia,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(window, 'getComputedStyle', {
    value: computedStyleStub,
    configurable: true,
    writable: true,
  });

  vi.stubGlobal('navigator', {
    onLine: true,
    clipboard: { writeText: vi.fn(async () => {}) },
  });
  vi.stubGlobal('location', new URL('http://localhost/articles/art-step-1'));
  vi.stubGlobal('localStorage', localStorage);
  vi.stubGlobal('sessionStorage', sessionStorage);
  vi.stubGlobal('getComputedStyle', computedStyleStub);
  vi.stubGlobal('matchMedia', matchMedia);

  const main = document.createElement('main');
  main.id = 'main-content';
  const target = document.createElement('div');
  main.appendChild(target);
  env.container.appendChild(main);

  let mainScrollTop = 0;
  Object.defineProperty(main, 'scrollTop', {
    configurable: true,
    get: () => mainScrollTop,
    set: (val: number) => {
      mainScrollTop = val;
    },
  });
  Object.defineProperty(main, 'scrollHeight', {
    configurable: true,
    get: () => 2400,
  });
  Object.defineProperty(main, 'clientHeight', {
    configurable: true,
    get: () => 768,
  });
  main.getBoundingClientRect = () =>
    makeRect({
      top: 0,
      bottom: 768,
      left: 0,
      right: 1024,
      width: 1024,
      height: 768,
    });
  const scrollToSpy = vi.fn((arg: ScrollToOptions | number, y?: number) => {
    mainScrollTop = typeof arg === 'number' ? (y ?? 0) : (arg.top ?? 0);
  });
  main.scrollTo = scrollToSpy as unknown as HTMLElement['scrollTo'];

  let registeredHandler: ShortcutShellRegistration | null = null;
  const context = new Map<unknown, unknown>([
    [
      SHORTCUT_SHELL_CONTEXT_KEY,
      {
        registerViewHandler: (handler: ShortcutShellRegistration) => {
          registeredHandler = handler;
          return () => {
            if (registeredHandler === handler) registeredHandler = null;
          };
        },
        focusMainContent: vi.fn(),
        openShortcutsHelp: vi.fn(),
      },
    ],
  ]);

  return {
    window,
    document,
    main,
    target,
    context,
    scrollToSpy,
    getScrollTop: () => mainScrollTop,
    getHandler: () => registeredHandler,
  };
}

let domEnv: DomTestEnv | null = null;
let mounted: Record<string, unknown> | null = null;

afterEach(() => {
  if (mounted) {
    void unmount(mounted);
    mounted = null;
  }
  domEnv?.cleanup();
  domEnv = null;
  clearSessionExpired();
  gotoMock.mockReset();
  pageMock.url = new URL('http://localhost/articles/art-step-1');
  pageMock.data = {
    userId: 'admin',
    sessionId: 'test-session',
    globalSettings: { articleOpenMode: 'app', hideOnOpen: false },
  };
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('reader heading and highlight keyboard shortcuts', () => {
  it('steps forward and backward across headings with } and {, expanding closed details and respecting boundaries', async () => {
    domEnv = setupDomTestEnv();
    const { document, target, context, getHandler } = installReaderDom(domEnv);

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ success: true }, { status: 200 })),
    );

    mounted = mount(Page, {
      target,
      props: { data: makeArticleData() as never },
      context,
    });
    flushSync();
    await tick();

    const panel = document.getElementById('reader-article-panel')!;
    const headings = Array.from(panel.querySelectorAll<HTMLElement>('h2'));
    expect(headings).toHaveLength(3);
    const [h1, h2, h3] = headings as [HTMLElement, HTMLElement, HTMLElement];
    const detailsEl = panel.querySelector<HTMLDetailsElement>('details')!;
    expect(detailsEl).toBeTruthy();

    h1.getBoundingClientRect = () => makeRect({ top: 240, bottom: 280 });
    h2.getBoundingClientRect = () => makeRect({ top: 640, bottom: 680 });
    h3.getBoundingClientRect = () => makeRect({ top: 1080, bottom: 1120 });

    const handler = getHandler()!;

    // At top before first heading: '{' returns false without preventing default
    const prevAtStart = makeKeyEvent('{', { shiftKey: true });
    expect(handler.onShortcut?.(prevAtStart)).toBe(false);
    expect(prevAtStart.preventDefault).not.toHaveBeenCalled();

    // First '}' jumps to sec-overview
    const next1 = makeKeyEvent('}', { shiftKey: true });
    expect(handler.onShortcut?.(next1)).toBe(true);
    expect(next1.preventDefault).toHaveBeenCalledTimes(1);

    // Consecutive '}' (including key repeat) jumps to sec-deep-dive and opens <details>
    expect(detailsEl.hasAttribute('open')).toBe(false);
    const next2 = makeKeyEvent('}', { shiftKey: true, repeat: true });
    expect(handler.onShortcut?.(next2)).toBe(true);
    expect(detailsEl.hasAttribute('open')).toBe(true);
    expect(detailsEl.open).toBe(true);

    // Next '}' jumps to sec-wrap-up
    const next3 = makeKeyEvent('}', { shiftKey: true, repeat: true });
    expect(handler.onShortcut?.(next3)).toBe(true);

    // At end of headings: '}' returns false (does not wrap)
    const nextAtEnd = makeKeyEvent('}', { shiftKey: true, repeat: true });
    expect(handler.onShortcut?.(nextAtEnd)).toBe(false);
    expect(nextAtEnd.preventDefault).not.toHaveBeenCalled();

    // '{' steps back to sec-deep-dive
    const prev1 = makeKeyEvent('{', { shiftKey: true });
    expect(handler.onShortcut?.(prev1)).toBe(true);
    expect(prev1.preventDefault).toHaveBeenCalledTimes(1);
  });

  it('steps across anchored highlights with Shift+J and Shift+K, skips unanchored highlights, focuses marks, and opens popover on Enter/Space', async () => {
    domEnv = setupDomTestEnv();
    const { window, document, target, context, getHandler } =
      installReaderDom(domEnv);

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ success: true }, { status: 200 })),
    );

    const highlights = [
      makeHighlight(
        'hl-closing',
        'Closing conclusion passage worth highlighting',
        'Remember this',
      ),
      makeHighlight(
        'hl-unanchored',
        'This quote does not exist in the article body',
      ),
      makeHighlight(
        'hl-first',
        'First notable passage about keyboard ergonomics',
        'Key point',
      ),
      makeHighlight(
        'hl-details',
        'Hidden insight inside a collapsible details section',
      ),
    ];

    mounted = mount(Page, {
      target,
      props: { data: makeArticleData({ highlights }) as never },
      context,
    });
    flushSync();
    await tick();

    const panel = document.getElementById('reader-article-panel')!;
    const detailsEl = panel.querySelector<HTMLDetailsElement>('details')!;
    expect(detailsEl).toBeTruthy();
    const handler = getHandler()!;

    // Step 1: Shift+J moves to first highlight in document order (hl-first)
    const step1 = makeKeyEvent('J', { shiftKey: true });
    expect(handler.onShortcut?.(step1)).toBe(true);
    expect(step1.preventDefault).toHaveBeenCalledTimes(1);
    expect(
      (document.activeElement as HTMLElement | null)?.getAttribute(
        'data-highlight-id',
      ),
    ).toBe('hl-first');

    // Pressing Enter on the focused highlight mark opens the existing highlight popover
    const firstMark = document.activeElement as HTMLElement;
    const enterEvent = new window.KeyboardEvent('keydown', {
      key: 'Enter',
      bubbles: true,
      cancelable: true,
    });
    firstMark.dispatchEvent(enterEvent);
    flushSync();
    await tick();
    expect(enterEvent.defaultPrevented).toBe(true);
    expect(document.body.textContent ?? '').toContain('Key point');

    // Step 2: Shift+J moves to hl-details (inside closed <details>), expanding it
    expect(detailsEl.hasAttribute('open')).toBe(false);
    const step2 = makeKeyEvent('J', { shiftKey: true });
    expect(handler.onShortcut?.(step2)).toBe(true);
    expect(detailsEl.hasAttribute('open')).toBe(true);
    expect(detailsEl.open).toBe(true);
    expect(
      (document.activeElement as HTMLElement | null)?.getAttribute(
        'data-highlight-id',
      ),
    ).toBe('hl-details');

    // Step 3: Shift+J skips hl-unanchored and lands on hl-closing
    const step3 = makeKeyEvent('J', { shiftKey: true, repeat: true });
    expect(handler.onShortcut?.(step3)).toBe(true);
    expect(
      (document.activeElement as HTMLElement | null)?.getAttribute(
        'data-highlight-id',
      ),
    ).toBe('hl-closing');

    // Pressing Space on the focused highlight mark also opens the popover
    const closingMark = document.activeElement as HTMLElement;
    const spaceEvent = new window.KeyboardEvent('keydown', {
      key: ' ',
      bubbles: true,
      cancelable: true,
    });
    closingMark.dispatchEvent(spaceEvent);
    flushSync();
    await tick();
    expect(spaceEvent.defaultPrevented).toBe(true);
    expect(document.body.textContent ?? '').toContain('Remember this');

    // At end of highlights: Shift+J returns false
    const stepAtEnd = makeKeyEvent('J', { shiftKey: true });
    expect(handler.onShortcut?.(stepAtEnd)).toBe(false);

    // Shift+K steps backward to hl-details
    const stepBack = makeKeyEvent('K', { shiftKey: true });
    expect(handler.onShortcut?.(stepBack)).toBe(true);
    expect(
      (document.activeElement as HTMLElement | null)?.getAttribute(
        'data-highlight-id',
      ),
    ).toBe('hl-details');
  });

  it('steps from the viewport once the last stepped highlight was scrolled away', async () => {
    domEnv = setupDomTestEnv();
    const { document, target, context, getHandler } = installReaderDom(domEnv);

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ success: true }, { status: 200 })),
    );

    mounted = mount(Page, {
      target,
      props: {
        data: makeArticleData({
          highlights: [
            makeHighlight(
              'hl-first',
              'First notable passage about keyboard ergonomics',
            ),
            makeHighlight(
              'hl-details',
              'Hidden insight inside a collapsible details section',
            ),
            makeHighlight(
              'hl-closing',
              'Closing conclusion passage worth highlighting',
            ),
          ],
        }) as never,
      },
      context,
    });
    flushSync();
    await tick();

    const handler = getHandler()!;
    const focusedId = () =>
      document.activeElement?.getAttribute('data-highlight-id');
    handler.onShortcut?.(makeKeyEvent('J', { shiftKey: true }));
    expect(focusedId()).toBe('hl-first');

    // Reader scrolls by hand until only the last highlight is still ahead.
    document
      .querySelector('main')!
      .dispatchEvent(new domEnv.window.Event('wheel', { bubbles: true }));
    const tops: Record<string, number> = {
      'hl-first': -900,
      'hl-details': -400,
      'hl-closing': 300,
    };
    for (const mark of document.querySelectorAll<HTMLElement>(
      'mark[data-highlight-id]',
    )) {
      const top = tops[mark.getAttribute('data-highlight-id')!]!;
      mark.getBoundingClientRect = () => makeRect({ top, bottom: top + 20 });
    }

    handler.onShortcut?.(makeKeyEvent('J', { shiftKey: true }));
    expect(focusedId()).toBe('hl-closing');
  });

  it('resets active stepped highlight tracking when navigating to another article', async () => {
    domEnv = setupDomTestEnv();
    const { document, target, context, getHandler } = installReaderDom(domEnv);

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ success: true }, { status: 200 })),
    );

    const reactiveProps = createReactiveProps({
      data: makeArticleData({
        highlights: [
          makeHighlight(
            'hl-first',
            'First notable passage about keyboard ergonomics',
          ),
          makeHighlight(
            'hl-closing',
            'Closing conclusion passage worth highlighting',
          ),
        ],
      }) as never,
    });

    mounted = mount(Page, {
      target,
      props: reactiveProps as never,
      context,
    });
    flushSync();
    await tick();

    const handler = getHandler()!;
    expect(handler.onShortcut?.(makeKeyEvent('J', { shiftKey: true }))).toBe(
      true,
    );
    expect(handler.onShortcut?.(makeKeyEvent('J', { shiftKey: true }))).toBe(
      true,
    );
    expect(
      (document.activeElement as HTMLElement | null)?.getAttribute(
        'data-highlight-id',
      ),
    ).toBe('hl-closing');

    // Navigate to a second article with fresh highlights
    reactiveProps.data = makeArticleData({
      article: {
        id: 'art-step-2',
        title: 'Second Article',
        content:
          '<p>Alpha highlight text here.</p><p>Beta highlight text here.</p>',
      },
      highlights: [
        makeHighlight('hl-alpha', 'Alpha highlight text here.'),
        makeHighlight('hl-beta', 'Beta highlight text here.'),
      ],
    }) as never;
    flushSync();
    await tick();

    // First Shift+J in the new article starts fresh at hl-alpha
    expect(handler.onShortcut?.(makeKeyEvent('J', { shiftKey: true }))).toBe(
      true,
    );
    expect(
      (document.activeElement as HTMLElement | null)?.getAttribute(
        'data-highlight-id',
      ),
    ).toBe('hl-alpha');
  });

  it('ignores stepping shortcuts in embedded mode and inside editable inputs', async () => {
    domEnv = setupDomTestEnv();
    const { document, target, context, getHandler } = installReaderDom(domEnv);

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ success: true }, { status: 200 })),
    );

    pageMock.data = {
      userId: 'admin',
      sessionId: 'test-session',
      globalSettings: { articleOpenMode: 'iframe', hideOnOpen: false },
    };

    mounted = mount(Page, {
      target,
      props: {
        data: makeArticleData({
          highlights: [
            makeHighlight(
              'hl-first',
              'First notable passage about keyboard ergonomics',
            ),
          ],
        }) as never,
      },
      context,
    });
    flushSync();
    await tick();

    const handler = getHandler()!;
    expect(handler.onShortcut?.(makeKeyEvent('}', { shiftKey: true }))).toBe(
      false,
    );
    expect(handler.onShortcut?.(makeKeyEvent('{', { shiftKey: true }))).toBe(
      false,
    );
    expect(handler.onShortcut?.(makeKeyEvent('J', { shiftKey: true }))).toBe(
      false,
    );
    expect(handler.onShortcut?.(makeKeyEvent('K', { shiftKey: true }))).toBe(
      false,
    );

    // Editable input guard check
    const input = document.createElement('input');
    document.body.appendChild(input);
    expect(
      handler.onShortcut?.(
        makeKeyEvent('}', { shiftKey: true, target: input }),
      ),
    ).toBe(false);
  });

  it('documents heading and highlight shortcuts in KeyboardShortcuts.svelte for non-embedded reader mode only', async () => {
    domEnv = setupDomTestEnv();
    const { document, target } = installReaderDom(domEnv);

    mounted = mount(KeyboardShortcuts, {
      target,
      props: {
        open: true,
        reader: true,
        readerMode: 'app',
      },
    });
    flushSync();
    await tick();

    const appText = document.body.textContent ?? '';
    expect(appText).toContain('Article Reader');
    expect(appText).toContain('{ / }');
    expect(appText).toContain('Previous / next heading');
    expect(appText).toContain('Shift+J / Shift+K');
    expect(appText).toContain('Next / previous saved highlight');

    await unmount(mounted);
    mounted = null;

    mounted = mount(KeyboardShortcuts, {
      target,
      props: {
        open: true,
        reader: true,
        readerMode: 'iframe',
      },
    });
    flushSync();
    await tick();

    const iframeText = document.body.textContent ?? '';
    expect(iframeText).not.toContain('Previous / next heading');
    expect(iframeText).not.toContain('Next / previous saved highlight');
  });
});
