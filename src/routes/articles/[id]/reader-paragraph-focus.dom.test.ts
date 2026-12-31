import { flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setupDomTestEnv, type DomTestEnv } from '#lib/test-utils/dom.ts';
import { createReactiveProps } from '#lib/test-utils/reactive-props.svelte.ts';
import { getToasts, removeToast } from '#lib/stores/toast.svelte.ts';
import { clearSessionExpired } from '#lib/client/auth.ts';
import {
  READER_TYPOGRAPHY_STORAGE_KEY,
  readReaderTypography,
} from '#lib/reader-typography.ts';
import {
  SHORTCUT_SHELL_CONTEXT_KEY,
  type ShortcutKeyEvent,
} from '#lib/utils/keyboard-shortcuts.ts';

const pageMock = vi.hoisted(() => ({
  url: new URL('http://localhost/articles/art-pf-1'),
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

function makeArticleData(overrides: Record<string, unknown> = {}) {
  return {
    article: {
      id: 'art-pf-1',
      feed_id: 'feed-1',
      feed_title: 'Systems Journal',
      title: 'Keyboard-First Reading',
      author: 'Alex Reader',
      url: 'https://example.com/posts/keyboard-reading?utm_source=rss',
      content: [
        '<p id="p1">First paragraph introduces keyboard-first reading workflows.</p>',
        '<p id="p2">Second paragraph has <em>highlighted</em> insights worth saving.</p>',
        '<p id="p-hidden" hidden>Hidden paragraph should be skipped.</p>',
        '<p id="p-ignored" data-tts-ignore>Ignored paragraph should be skipped.</p>',
        '<p id="p3">Third paragraph closes the essay with a memorable quote.</p>',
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
      ...overrides,
    },
    neighbors: { previous: null, next: null },
    highlights: [],
  };
}

function installReaderDom(env: DomTestEnv, options: { onLine?: boolean } = {}) {
  const { window, document } = env;
  const localStorage = createMemoryStorage();
  const sessionStorage = createMemoryStorage();
  const writeText = vi.fn(async (_text: string) => {});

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
    onLine: options.onLine ?? true,
    clipboard: { writeText },
  });
  vi.stubGlobal('location', new URL('http://localhost/articles/art-pf-1'));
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
  main.scrollTo = ((arg: ScrollToOptions | number, y?: number) => {
    mainScrollTop = typeof arg === 'number' ? (y ?? 0) : (arg.top ?? 0);
  }) as HTMLElement['scrollTo'];

  let registeredHandler: ShortcutShellRegistration | null = null;
  const context = new Map<unknown, unknown>([
    [
      SHORTCUT_SHELL_CONTEXT_KEY,
      {
        registerViewHandler: (handler: ShortcutShellRegistration) => {
          registeredHandler = handler;
          return () => {
            registeredHandler = null;
          };
        },
        focusMainContent: vi.fn(),
        focusSidebar: vi.fn(),
      },
    ],
  ]);

  return {
    window,
    document,
    main,
    target,
    localStorage,
    writeText,
    context,
    getHandler: () => registeredHandler,
  };
}

describe('Reader paragraph focus guide and keyboard highlight/copy (DOM)', () => {
  let domEnv: DomTestEnv | null = null;
  let mounted: Record<string, unknown> | null = null;

  afterEach(async () => {
    if (mounted) {
      await unmount(mounted);
      mounted = null;
    }
    for (const toast of [...getToasts()]) {
      removeToast(toast.id);
    }
    clearSessionExpired();
    gotoMock.mockReset();
    domEnv?.cleanup();
    domEnv = null;
    vi.restoreAllMocks();
  });

  it('toggles paragraph focus via f and display menu, steps with ArrowDown/ArrowUp only when active, and supports Alt+j/Alt+k and Esc', async () => {
    domEnv = setupDomTestEnv();
    const { document, target, localStorage, context, getHandler } =
      installReaderDom(domEnv);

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
    const paragraphs = Array.from(panel.querySelectorAll<HTMLElement>('p'));
    const p1 = paragraphs[0]!;
    const p2 = paragraphs[1]!;
    const pHidden = paragraphs[2]!;
    const pIgnored = paragraphs[3]!;
    const p3 = paragraphs[4]!;
    pHidden.setAttribute('hidden', '');
    pIgnored.setAttribute('data-tts-ignore', '');
    p1.getBoundingClientRect = () => makeRect({ top: 100, bottom: 140 });
    p2.getBoundingClientRect = () => makeRect({ top: 160, bottom: 200 });
    p3.getBoundingClientRect = () => makeRect({ top: 220, bottom: 260 });

    const handler = getHandler()!;
    expect(handler).not.toBeNull();

    // Paragraph focus is off by default: ArrowDown leaves native scrolling intact
    const nativeDown = makeKeyEvent('ArrowDown');
    expect(handler.onShortcut?.(nativeDown)).toBe(false);
    expect(nativeDown.preventDefault).not.toHaveBeenCalled();
    expect(document.querySelector('[data-paragraph-focus="true"]')).toBeNull();

    // Pressing `f` enables paragraph focus, persists it, and focuses first visible paragraph
    const toggleOnEvent = makeKeyEvent('f');
    expect(handler.onShortcut?.(toggleOnEvent)).toBe(true);
    expect(toggleOnEvent.preventDefault).toHaveBeenCalledTimes(1);
    flushSync();

    expect(p1.getAttribute('data-paragraph-focus')).toBe('true');
    expect(readReaderTypography(localStorage).paragraphFocus).toBe(true);
    const toggleBtn = document.querySelector<HTMLButtonElement>(
      '[data-reader-paragraph-focus-toggle]',
    );
    expect(toggleBtn?.getAttribute('aria-pressed')).toBe('true');

    // ArrowDown steps to p2, skipping hidden & data-tts-ignore blocks on the next step to p3
    const arrowDown1 = makeKeyEvent('ArrowDown');
    expect(handler.onShortcut?.(arrowDown1)).toBe(true);
    expect(arrowDown1.preventDefault).toHaveBeenCalledTimes(1);
    expect(p1.getAttribute('data-paragraph-focus')).toBeNull();
    expect(p2.getAttribute('data-paragraph-focus')).toBe('true');

    const arrowDown2 = makeKeyEvent('ArrowDown');
    expect(handler.onShortcut?.(arrowDown2)).toBe(true);
    expect(p3.getAttribute('data-paragraph-focus')).toBe('true');
    expect(pHidden.getAttribute('data-paragraph-focus')).toBeNull();
    expect(pIgnored.getAttribute('data-paragraph-focus')).toBeNull();

    // ArrowUp steps back to p2
    const arrowUp = makeKeyEvent('ArrowUp');
    expect(handler.onShortcut?.(arrowUp)).toBe(true);
    expect(p2.getAttribute('data-paragraph-focus')).toBe('true');

    // ArrowDown does NOT hijack when an interactive button is focused
    const interactiveBtn = document.createElement('button');
    document.body.appendChild(interactiveBtn);
    const arrowOnBtn = makeKeyEvent('ArrowDown', { target: interactiveBtn });
    expect(handler.onShortcut?.(arrowOnBtn)).toBe(false);
    expect(arrowOnBtn.preventDefault).not.toHaveBeenCalled();

    // Esc clears active paragraph focus before returning to the article list
    const escClear = makeKeyEvent('Escape');
    expect(handler.onEscape?.(escClear)).toBe(true);
    expect(escClear.preventDefault).toHaveBeenCalledTimes(1);
    expect(p2.getAttribute('data-paragraph-focus')).toBeNull();
    expect(gotoMock).not.toHaveBeenCalled();

    // Clicking the display toggle turns paragraph focus off and persists false
    toggleBtn?.click();
    flushSync();
    expect(toggleBtn?.getAttribute('aria-pressed')).toBe('false');
    expect(
      JSON.parse(localStorage.getItem(READER_TYPOGRAPHY_STORAGE_KEY) ?? '{}')
        .paragraphFocus,
    ).toBe(false);

    // Alt+j activates focus on the nearest visible paragraph even when toggle is off, then steps
    const altJ1 = makeKeyEvent('j', { altKey: true, code: 'KeyJ' });
    expect(handler.onShortcut?.(altJ1)).toBe(true);
    expect(p1.getAttribute('data-paragraph-focus')).toBe('true');

    const altJ2 = makeKeyEvent('j', { altKey: true, code: 'KeyJ' });
    expect(handler.onShortcut?.(altJ2)).toBe(true);
    expect(p2.getAttribute('data-paragraph-focus')).toBe('true');

    const altK = makeKeyEvent('k', { altKey: true, code: 'KeyK' });
    expect(handler.onShortcut?.(altK)).toBe(true);
    expect(p1.getAttribute('data-paragraph-focus')).toBe('true');
  });

  it('saves a persistent highlight with Shift+H, copies a Markdown quote with y, and preserves plain h for hiding the article', async () => {
    domEnv = setupDomTestEnv();
    const { document, target, writeText, context, getHandler } =
      installReaderDom(domEnv);

    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('/highlights') && init?.method === 'POST') {
          const body = JSON.parse(String(init.body ?? '{}')) as {
            quoteText: string;
            prefixText: string;
            suffixText: string;
          };
          return Response.json(
            {
              highlight: {
                id: 'hl-kbd-1',
                articleId: 'art-pf-1',
                quoteText: body.quoteText,
                prefixText: body.prefixText,
                suffixText: body.suffixText,
                note: '',
                bodyOrigin: 'feed',
                createdAt: 1_700_000_100,
                updatedAt: 1_700_000_100,
              },
            },
            { status: 201 },
          );
        }
        return Response.json({ success: true, hidden: true }, { status: 200 });
      },
    );
    vi.stubGlobal('fetch', fetchMock);

    mounted = mount(Page, {
      target,
      props: { data: makeArticleData() as never },
      context,
    });
    flushSync();
    await tick();

    const panel = document.getElementById('reader-article-panel')!;
    const paragraphs = Array.from(panel.querySelectorAll<HTMLElement>('p'));
    const p1 = paragraphs[0]!;
    const p2 = paragraphs[1]!;
    paragraphs[2]!.setAttribute('hidden', '');
    paragraphs[3]!.setAttribute('data-tts-ignore', '');
    p1.getBoundingClientRect = () => makeRect({ top: 100, bottom: 140 });
    p2.getBoundingClientRect = () => makeRect({ top: 160, bottom: 200 });

    const handler = getHandler()!;

    // Enable paragraph focus and step to p2
    handler.onShortcut?.(makeKeyEvent('f'));
    handler.onShortcut?.(makeKeyEvent('ArrowDown'));
    expect(p2.getAttribute('data-paragraph-focus')).toBe('true');

    // Shift+H saves highlight without any DOM text selection
    const shiftH = makeKeyEvent('H', { shiftKey: true });
    expect(handler.onShortcut?.(shiftH)).toBe(true);
    expect(shiftH.preventDefault).toHaveBeenCalledTimes(1);
    await tick();
    await new Promise((resolve) => setTimeout(resolve, 10));
    flushSync();

    const highlightCall = fetchMock.mock.calls.find(
      ([url, init]) =>
        String(url).includes('/api/articles/art-pf-1/highlights') &&
        init?.method === 'POST',
    );
    expect(highlightCall).toBeDefined();
    const postedBody = JSON.parse(String(highlightCall![1]?.body ?? '{}')) as {
      quoteText: string;
      prefixText: string;
      suffixText: string;
    };
    expect(postedBody.quoteText).toBe(
      'Second paragraph has highlighted insights worth saving.',
    );
    expect(postedBody.prefixText).toContain('First paragraph introduces');
    expect(postedBody.suffixText).toContain('Third paragraph closes');
    expect(
      p2.querySelectorAll('mark.reader-highlight[data-highlight-id="hl-kbd-1"]')
        .length,
    ).toBeGreaterThan(0);
    expect(getToasts().some((t) => t.message === 'Passage highlighted')).toBe(
      true,
    );

    // y copies focused paragraph as Markdown quote
    const copyEvent = makeKeyEvent('y');
    expect(handler.onShortcut?.(copyEvent)).toBe(true);
    expect(copyEvent.preventDefault).toHaveBeenCalledTimes(1);
    await tick();
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(writeText).toHaveBeenCalledTimes(1);
    const copiedText = writeText.mock.calls[0]?.[0] ?? '';
    expect(copiedText).toContain(
      '> Second paragraph has highlighted insights worth saving.',
    );
    expect(copiedText).toContain(
      '[Keyboard-First Reading](https://example.com/posts/keyboard-reading)',
    );
    expect(
      getToasts().some((t) => t.message === 'Quote copied to clipboard'),
    ).toBe(true);

    // Plain `h` still hides the article
    const plainH = makeKeyEvent('h');
    expect(handler.onShortcut?.(plainH)).toBe(true);
    expect(plainH.preventDefault).toHaveBeenCalledTimes(1);
    await tick();
    await new Promise((resolve) => setTimeout(resolve, 10));

    const hideCall = fetchMock.mock.calls.find(([url, init]) => {
      if (!String(url).includes('/api/article-state') || !init?.body) {
        return false;
      }
      const payload = JSON.parse(String(init.body)) as {
        action?: string;
      };
      return payload.action === 'hide';
    });
    expect(hideCall).toBeDefined();
  });

  it('shows an informative toast instead of posting when Shift+H is pressed offline or while viewing a translation', async () => {
    domEnv = setupDomTestEnv();
    const { document, target, context, getHandler } = installReaderDom(domEnv, {
      onLine: false,
    });

    const fetchMock = vi.fn(async (_input: RequestInfo | URL) =>
      Response.json({ success: true }, { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);

    mounted = mount(Page, {
      target,
      props: { data: makeArticleData() as never },
      context,
    });
    flushSync();
    await tick();

    const panel = document.getElementById('reader-article-panel')!;
    const p1 = panel.querySelector<HTMLElement>('p')!;
    p1.getBoundingClientRect = () => makeRect({ top: 100, bottom: 140 });

    const handler = getHandler()!;
    handler.onShortcut?.(makeKeyEvent('f'));
    expect(p1.getAttribute('data-paragraph-focus')).toBe('true');

    // Offline guard
    const shiftHOffline = makeKeyEvent('H', { shiftKey: true });
    expect(handler.onShortcut?.(shiftHOffline)).toBe(true);
    await tick();

    expect(
      fetchMock.mock.calls.some(([url]) => String(url).includes('/highlights')),
    ).toBe(false);
    expect(
      getToasts().some((t) =>
        t.message.toLowerCase().includes('unavailable while offline'),
      ),
    ).toBe(true);

    // Unmount and test translation guard online
    await unmount(mounted);
    mounted = null;
    for (const toast of [...getToasts()]) {
      removeToast(toast.id);
    }
    vi.stubGlobal('navigator', {
      onLine: true,
      clipboard: { writeText: vi.fn(async () => {}) },
    });

    const translateFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/translate')) {
        return Response.json(
          {
            translation: {
              article_id: 'art-pf-1',
              target_lang: 'es',
              translated_title: 'Lectura con teclado',
              translated_html:
                '<p id="p-es-1">Primer párrafo traducido al español.</p>',
              content_hash: 'hash-1',
              created_at: 1_700_000_200,
              updated_at: 1_700_000_200,
            },
          },
          { status: 200 },
        );
      }
      return Response.json({ success: true }, { status: 200 });
    });
    vi.stubGlobal('fetch', translateFetch);

    pageMock.data = {
      ...pageMock.data,
      globalSettings: {
        articleOpenMode: 'app',
        hideOnOpen: false,
        aiProvider: 'openai',
        aiTranslateTargetLang: 'es',
      },
    };

    const reactiveProps = createReactiveProps({
      data: makeArticleData({
        translations: [
          {
            article_id: 'art-pf-1',
            target_lang: 'es',
            translated_title: 'Lectura con teclado',
            translated_html:
              '<p id="p-es-1">Primer párrafo traducido al español.</p>',
            content_hash: 'hash-1',
            created_at: 1_700_000_200,
            updated_at: 1_700_000_200,
          },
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

    const onlineHandler = getHandler()!;
    // Toggle translation on via Q
    onlineHandler.onShortcut?.(makeKeyEvent('q'));
    await tick();
    await new Promise((resolve) => setTimeout(resolve, 20));
    flushSync();

    // Activate paragraph focus on translated paragraph
    onlineHandler.onShortcut?.(
      makeKeyEvent('j', { altKey: true, code: 'KeyJ' }),
    );
    const translatedP = document
      .getElementById('reader-article-panel')
      ?.querySelector<HTMLElement>('p');
    expect(translatedP?.getAttribute('data-paragraph-focus')).toBe('true');

    // Shift+H while viewing translation shows informative toast and does not post
    const shiftHTranslated = makeKeyEvent('H', { shiftKey: true });
    expect(onlineHandler.onShortcut?.(shiftHTranslated)).toBe(true);
    await tick();

    expect(
      translateFetch.mock.calls.some(([url]) =>
        String(url).includes('/highlights'),
      ),
    ).toBe(false);
    expect(
      getToasts().some((t) =>
        t.message.toLowerCase().includes('show the original to highlight'),
      ),
    ).toBe(true);
  });

  it('closes a footnote popover on Escape before clearing paragraph focus', async () => {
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
          content:
            '<p>A claim.<sup><a id="fnref-1" href="#fn-1">1</a></sup></p>' +
            '<ol><li id="fn-1"><p>The footnote. <a href="#fnref-1">↩</a></p></li></ol>',
        }) as never,
      },
      context,
    });
    flushSync();
    await tick();

    const handler = getHandler()!;
    handler.onShortcut?.(makeKeyEvent('f'));
    const footnoteLink = document.querySelector<HTMLAnchorElement>(
      '#reader-article-panel sup a',
    )!;
    footnoteLink.dispatchEvent(
      Object.assign(
        new domEnv.window.Event('click', { bubbles: true, cancelable: true }),
        {
          button: 0,
          metaKey: false,
          ctrlKey: false,
          shiftKey: false,
          altKey: false,
        },
      ),
    );
    flushSync();
    await tick();
    expect(document.querySelector('[data-footnote-popover]')).not.toBeNull();

    handler.onEscape?.(makeKeyEvent('Escape'));
    flushSync();
    expect(document.querySelector('[data-footnote-popover]')).toBeNull();
    expect(
      document.querySelector('[data-paragraph-focus="true"]'),
    ).not.toBeNull();

    handler.onEscape?.(makeKeyEvent('Escape'));
    expect(document.querySelector('[data-paragraph-focus="true"]')).toBeNull();
  });

  it('does not post a highlight that is already saved or taken from the changes view', async () => {
    domEnv = setupDomTestEnv();
    const { document, target, context, getHandler } = installReaderDom(domEnv);
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, init?: RequestInit) =>
        Response.json({
          highlight: {
            id: 'hl-once',
            articleId: 'art-pf-1',
            note: '',
            ...(JSON.parse(String(init?.body ?? '{}')) as object),
          },
        }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const highlightPosts = () =>
      fetchMock.mock.calls.filter(([url]) =>
        String(url).includes('/highlights'),
      );
    const pressShiftH = async () => {
      getHandler()!.onShortcut?.(makeKeyEvent('H', { shiftKey: true }));
      await new Promise((resolve) => setTimeout(resolve, 10));
      flushSync();
    };

    mounted = mount(Page, {
      target,
      props: {
        data: makeArticleData({
          revision_count: 1,
          latest_revision: {
            title: 'Keyboard-First Reading',
            content: '<p>Earlier wording.</p>',
            summary: '',
            captured_at: 1_700_000_000,
          },
        }) as never,
      },
      context,
    });
    flushSync();
    await tick();

    getHandler()!.onShortcut?.(makeKeyEvent('f'));
    await pressShiftH();
    await pressShiftH();
    expect(highlightPosts()).toHaveLength(1);
    expect(getToasts().map((t) => t.message)).toContain(
      'Passage already highlighted',
    );

    document
      .querySelector<HTMLButtonElement>('[data-toggle-article-changes]')!
      .click();
    flushSync();
    await tick();
    getHandler()!.onShortcut?.(makeKeyEvent('j', { altKey: true }));
    await pressShiftH();
    expect(highlightPosts()).toHaveLength(1);
    expect(getToasts().map((t) => t.message)).toContain(
      'Hide changes to highlight',
    );
  });

  it('resets focused paragraph state when navigating to another article', async () => {
    domEnv = setupDomTestEnv();
    const { document, target, context, getHandler } = installReaderDom(domEnv);

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ success: true }, { status: 200 })),
    );

    const reactiveProps = createReactiveProps({
      data: makeArticleData() as never,
    });

    mounted = mount(Page, {
      target,
      props: reactiveProps as never,
      context,
    });
    flushSync();
    await tick();

    const handler = getHandler()!;
    handler.onShortcut?.(makeKeyEvent('f'));
    const firstP = document
      .getElementById('reader-article-panel')
      ?.querySelector<HTMLElement>('p');
    expect(firstP?.getAttribute('data-paragraph-focus')).toBe('true');

    // Navigate to a different article
    reactiveProps.data = makeArticleData({
      id: 'art-pf-2',
      title: 'Second Article',
      content: '<p>Fresh paragraph in second article.</p>',
    }) as never;
    flushSync();
    await tick();

    expect(document.querySelector('[data-paragraph-focus="true"]')).toBeNull();
  });

  it('documents the new paragraph focus, highlight, and copy shortcuts in KeyboardShortcuts.svelte', async () => {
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

    const text = document.body.textContent ?? '';
    expect(text).toContain('Article Reader');
    expect(text).toContain('Toggle paragraph focus guide');
    expect(text).toContain('Alt+j / Alt+k');
    expect(text).toContain('Shift+H');
    expect(text).toContain('Highlight focused paragraph');
    expect(text).toContain('Copy focused paragraph as quote');
  });
});
