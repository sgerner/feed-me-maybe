import { flushSync, mount, unmount } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setupDomTestEnv, type DomTestEnv } from '#lib/test-utils/dom.ts';
import { createReactiveProps } from '#lib/test-utils/reactive-props.svelte.ts';
import { getToasts, removeToast } from '#lib/stores/toast.svelte.ts';
import {
  clearSessionExpired,
  isSessionExpired,
  markSessionExpired,
} from '#lib/client/auth.ts';
import { SHORTCUT_SHELL_CONTEXT_KEY } from '#lib/utils/keyboard-shortcuts.ts';

vi.mock('$app/state', () => ({
  page: {
    url: new URL('http://localhost/articles/art-sel-1'),
    data: {
      userId: 'admin',
      sessionId: 'test-session',
      globalSettings: { articleOpenMode: 'app', hideOnOpen: false },
    },
  },
}));

const gotoMock = vi.hoisted(() => vi.fn(async () => {}));

vi.mock('$app/navigation', () => ({
  beforeNavigate: () => {},
  goto: gotoMock,
  invalidate: async () => {},
  refreshAll: async () => {},
}));

import Page from './+page.svelte';

type FakeUtterance = {
  text: string;
  rate: number;
  lang: string;
  voice: SpeechSynthesisVoice | null;
  onstart: (() => void) | null;
  onpause: (() => void) | null;
  onresume: (() => void) | null;
  onend: (() => void) | null;
  onerror: ((event?: unknown) => void) | null;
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
    top: 220,
    bottom: 244,
    left: 260,
    right: 520,
    width: 260,
    height: 24,
    x: 260,
    y: 220,
    toJSON: () => ({}),
    ...overrides,
  } as DOMRect;
}

function installSelectionDom(
  env: DomTestEnv,
  options: {
    viewportWidth?: number;
    viewportHeight?: number;
    speechSupported?: boolean;
  } = {},
) {
  const { window, document } = env;
  const localStorage = createMemoryStorage();
  const sessionStorage = createMemoryStorage();
  const writeText = vi.fn(async (_text: string) => {});
  const utterances: FakeUtterance[] = [];

  let activeSelection: {
    isCollapsed: boolean;
    rangeCount: number;
    anchorNode: Node | null;
    focusNode: Node | null;
    toString: () => string;
    getRangeAt: (index: number) => unknown;
    removeAllRanges: () => void;
  } | null = null;

  class MockSpeechSynthesisUtterance {
    text: string;
    rate = 1;
    lang = '';
    voice: SpeechSynthesisVoice | null = null;
    onstart: (() => void) | null = null;
    onpause: (() => void) | null = null;
    onresume: (() => void) | null = null;
    onend: (() => void) | null = null;
    onerror: ((event?: unknown) => void) | null = null;

    constructor(text: string) {
      this.text = text;
    }
  }

  const speechSynthesis = {
    speaking: false,
    paused: false,
    pending: false,
    getVoices: vi.fn(() => []),
    cancel: vi.fn(),
    speak: vi.fn((utterance: FakeUtterance) => {
      utterances.push(utterance);
      utterance.onstart?.();
    }),
    pause: vi.fn(),
    resume: vi.fn(),
  };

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
  ).scrollIntoView ??= () => {};

  const prevGetComputedStyle = window.getComputedStyle;
  const prevMatchMedia = window.matchMedia;
  const prevRaf = window.requestAnimationFrame;
  const prevCancelRaf = window.cancelAnimationFrame;
  const prevGetSelection = window.getSelection;
  const prevInnerWidth = window.innerWidth;
  const prevInnerHeight = window.innerHeight;
  const hadSpeechSynthesis = 'speechSynthesis' in window;
  const prevSpeechSynthesis = (window as unknown as Record<string, unknown>)
    .speechSynthesis;
  const prevUtterance = (window as unknown as Record<string, unknown>)
    .SpeechSynthesisUtterance;

  const timerRaf = (cb: FrameRequestCallback) =>
    setTimeout(() => cb(Date.now()), 0) as unknown as number;
  const timerCancelRaf = (id: number) =>
    clearTimeout(id as unknown as ReturnType<typeof setTimeout>);

  Object.defineProperty(window, 'innerWidth', {
    value: options.viewportWidth ?? 1024,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(window, 'innerHeight', {
    value: options.viewportHeight ?? 768,
    configurable: true,
    writable: true,
  });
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
  Object.defineProperty(window, 'location', {
    value: new URL('http://localhost/articles/art-sel-1'),
    configurable: true,
    writable: true,
  });
  Object.defineProperty(window, 'requestAnimationFrame', {
    value: timerRaf,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(window, 'cancelAnimationFrame', {
    value: timerCancelRaf,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(window, 'getSelection', {
    value: () => activeSelection,
    configurable: true,
    writable: true,
  });

  if (options.speechSupported !== false) {
    Object.defineProperty(window, 'speechSynthesis', {
      value: speechSynthesis,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(window, 'SpeechSynthesisUtterance', {
      value: MockSpeechSynthesisUtterance,
      configurable: true,
      writable: true,
    });
    vi.stubGlobal('speechSynthesis', speechSynthesis);
    vi.stubGlobal('SpeechSynthesisUtterance', MockSpeechSynthesisUtterance);
  } else {
    delete (window as unknown as Record<string, unknown>).speechSynthesis;
    delete (window as unknown as Record<string, unknown>)
      .SpeechSynthesisUtterance;
    vi.stubGlobal('SpeechSynthesisUtterance', undefined);
  }

  vi.stubGlobal('navigator', {
    onLine: true,
    clipboard: { writeText },
  });
  vi.stubGlobal('location', new URL('http://localhost/articles/art-sel-1'));
  vi.stubGlobal('localStorage', localStorage);
  vi.stubGlobal('sessionStorage', sessionStorage);
  vi.stubGlobal('getComputedStyle', computedStyleStub);
  vi.stubGlobal('matchMedia', matchMedia);
  vi.stubGlobal('requestAnimationFrame', timerRaf);
  vi.stubGlobal('cancelAnimationFrame', timerCancelRaf);

  const main = document.createElement('main');
  main.id = 'main-content';
  const target = document.createElement('div');
  main.appendChild(target);
  env.container.appendChild(main);

  let mainScrollTop = 0;
  const mainScrollHeight = 2400;
  const mainClientHeight = options.viewportHeight ?? 768;

  Object.defineProperty(main, 'scrollTop', {
    configurable: true,
    get: () => mainScrollTop,
    set: (val: number) => {
      mainScrollTop = val;
    },
  });
  Object.defineProperty(main, 'scrollHeight', {
    configurable: true,
    get: () => mainScrollHeight,
  });
  Object.defineProperty(main, 'clientHeight', {
    configurable: true,
    get: () => mainClientHeight,
  });
  main.getBoundingClientRect = () =>
    makeRect({
      top: 0,
      bottom: mainClientHeight,
      left: 0,
      right: options.viewportWidth ?? 1024,
      width: options.viewportWidth ?? 1024,
      height: mainClientHeight,
      x: 0,
      y: 0,
    });
  main.scrollTo = ((arg: ScrollToOptions | number, y?: number) => {
    mainScrollTop = typeof arg === 'number' ? (y ?? 0) : (arg.top ?? 0);
  }) as HTMLElement['scrollTo'];

  function setSelection(
    next: {
      text: string;
      anchorNode: Node;
      focusNode?: Node;
      rect?: DOMRect;
      isCollapsed?: boolean;
    } | null,
  ) {
    if (!next) {
      activeSelection = {
        isCollapsed: true,
        rangeCount: 0,
        anchorNode: null,
        focusNode: null,
        toString: () => '',
        getRangeAt: () => {
          throw new Error('No range');
        },
        removeAllRanges: () => {},
      };
    } else {
      const range = {
        startContainer: next.anchorNode,
        startOffset: 0,
        endContainer: next.focusNode ?? next.anchorNode,
        getBoundingClientRect: () => next.rect ?? makeRect(),
        getClientRects: () => [next.rect ?? makeRect()],
      };
      activeSelection = {
        isCollapsed: next.isCollapsed ?? false,
        rangeCount: 1,
        anchorNode: next.anchorNode,
        focusNode: next.focusNode ?? next.anchorNode,
        toString: () => next.text,
        getRangeAt: () => range,
        removeAllRanges: () => {
          if (activeSelection) {
            activeSelection.isCollapsed = true;
            activeSelection.rangeCount = 0;
            activeSelection.toString = () => '';
          }
        },
      };
    }
    document.dispatchEvent(new Event('selectionchange'));
  }

  return {
    window,
    document,
    main,
    target,
    writeText,
    utterances,
    speechSynthesis,
    setSelection,
    setScrollTop(val: number) {
      mainScrollTop = val;
    },
    restore() {
      Object.defineProperty(window, 'innerWidth', {
        value: prevInnerWidth,
        configurable: true,
        writable: true,
      });
      Object.defineProperty(window, 'innerHeight', {
        value: prevInnerHeight,
        configurable: true,
        writable: true,
      });
      Object.defineProperty(window, 'getComputedStyle', {
        value: prevGetComputedStyle,
        configurable: true,
        writable: true,
      });
      Object.defineProperty(window, 'matchMedia', {
        value: prevMatchMedia,
        configurable: true,
        writable: true,
      });
      Object.defineProperty(window, 'requestAnimationFrame', {
        value: prevRaf,
        configurable: true,
        writable: true,
      });
      Object.defineProperty(window, 'cancelAnimationFrame', {
        value: prevCancelRaf,
        configurable: true,
        writable: true,
      });
      Object.defineProperty(window, 'getSelection', {
        value: prevGetSelection,
        configurable: true,
        writable: true,
      });
      if (hadSpeechSynthesis) {
        Object.defineProperty(window, 'speechSynthesis', {
          value: prevSpeechSynthesis,
          configurable: true,
          writable: true,
        });
      } else {
        delete (window as unknown as Record<string, unknown>).speechSynthesis;
      }
      if (prevUtterance !== undefined) {
        Object.defineProperty(window, 'SpeechSynthesisUtterance', {
          value: prevUtterance,
          configurable: true,
          writable: true,
        });
      }
      env.cleanup();
    },
  };
}

async function flushUi() {
  flushSync();
  await new Promise((r) => setTimeout(r, 25));
  flushSync();
}

describe('Reader floating selection popover', () => {
  const cleanupFns: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    clearSessionExpired();
    for (const toast of [...getToasts()]) {
      removeToast(toast.id);
    }
    gotoMock.mockClear();
    while (cleanupFns.length > 0) {
      const fn = cleanupFns.pop();
      await fn?.();
    }
    vi.unstubAllGlobals();
  });

  async function mountReader(
    options: {
      viewportWidth?: number;
      viewportHeight?: number;
      speechSupported?: boolean;
      contentHtml?: string;
      highlights?: unknown[];
    } = {},
  ) {
    const env = setupDomTestEnv();
    const dom = installSelectionDom(env, options);
    cleanupFns.push(() => dom.restore());

    const content =
      options.contentHtml ??
      `<p id="p1">First paragraph with calm prose for quoting.</p>
       <p id="p2">Second paragraph with selectable passage for listening.</p>
       <figure><figcaption id="cap" data-tts-ignore>Caption ignored by speech.</figcaption></figure>`;

    const focusMainContent = vi.fn(() => dom.main.focus());
    const shortcutShell = {
      focusMainContent,
      registerViewHandler: vi.fn(() => () => {}),
    };

    const props = createReactiveProps<{ data: any }>({
      data: {
        article: {
          id: 'art-sel-1',
          url: 'https://example.com/essays/selection?utm_source=rss&id=7',
          title: 'Selection Popover Essay',
          content,
          saved: false,
          read: false,
          thumbs_up: false,
          thumbs_down: false,
          hidden: false,
          explicitly_hidden: false,
        },
        neighbors: { previous: null, next: null },
        ...(options.highlights ? { highlights: options.highlights } : {}),
      },
    });

    const instance = mount(Page, {
      target: dom.target,
      props,
      context: new Map([[SHORTCUT_SHELL_CONTEXT_KEY, shortcutShell]]),
    });
    cleanupFns.push(() => unmount(instance));
    await flushUi();

    const actionBar = dom.target.querySelector(
      '.reader-action-bar',
    ) as HTMLElement | null;
    if (actionBar) {
      const vh = options.viewportHeight ?? 768;
      actionBar.getBoundingClientRect = () =>
        makeRect({
          top: vh - 68,
          bottom: vh - 12,
          left: 16,
          right: (options.viewportWidth ?? 1024) - 16,
          width: (options.viewportWidth ?? 1024) - 32,
          height: 56,
          x: 16,
          y: vh - 68,
        });
    }

    return {
      ...dom,
      props,
      focusMainContent,
    };
  }

  it('displays popover for prose selection, copies Markdown quote with toast, and calls preventDefault on pointerdown', async () => {
    const dom = await mountReader();
    const paragraphs = dom.target.querySelectorAll('#reader-article-panel p');
    const p1Text = paragraphs[0]!.firstChild!;
    const titleText = dom.target.querySelector('article h1')!.firstChild!;

    // Selection outside #reader-article-panel is ignored
    dom.setSelection({
      text: 'Selection Popover Essay',
      anchorNode: titleText,
    });
    await flushUi();
    expect(dom.target.querySelector('[data-selection-popover]')).toBeNull();

    // Valid selection inside #reader-article-panel opens popover
    dom.setSelection({
      text: 'calm prose for quoting',
      anchorNode: p1Text,
      rect: makeRect({ top: 240, bottom: 264, left: 300, right: 500 }),
    });
    await flushUi();

    const popover = dom.target.querySelector(
      '[data-selection-popover]',
    ) as HTMLElement;
    expect(popover).not.toBeNull();
    expect(popover.hasAttribute('data-no-reader-swipe')).toBe(true);
    expect(popover.hasAttribute('data-tts-ignore')).toBe(true);
    expect(popover.getAttribute('role')).toBe('toolbar');

    const copyBtn = popover.querySelector(
      '[data-selection-copy-quote]',
    ) as HTMLButtonElement;
    const listenBtn = popover.querySelector(
      '[data-selection-listen]',
    ) as HTMLButtonElement;
    expect(copyBtn).not.toBeNull();
    expect(listenBtn).not.toBeNull();

    // Pointer down on button prevents default so selection is not cleared
    const pointerDownEv = new Event('pointerdown', {
      bubbles: true,
      cancelable: true,
    });
    copyBtn.dispatchEvent(pointerDownEv);
    expect(pointerDownEv.defaultPrevented).toBe(true);

    // Clicking Copy quote writes formatted Markdown with clean URL and shows toast
    copyBtn.click();
    await flushUi();

    expect(dom.writeText).toHaveBeenCalledTimes(1);
    expect(dom.writeText).toHaveBeenCalledWith(
      '> calm prose for quoting\n\n— [Selection Popover Essay](https://example.com/essays/selection?id=7)',
    );
    expect(
      getToasts().some((t) => t.message === 'Quote copied to clipboard'),
    ).toBe(true);
    expect(dom.target.querySelector('[data-selection-popover]')).toBeNull();
  });

  it('starts speech from the selected paragraph when clicking Listen from here', async () => {
    const dom = await mountReader();
    const paragraphs = dom.target.querySelectorAll('#reader-article-panel p');
    const p2Text = paragraphs[1]!.firstChild!;

    dom.setSelection({
      text: 'selectable passage for listening',
      anchorNode: p2Text,
    });
    await flushUi();

    const listenBtn = dom.target.querySelector(
      '[data-selection-listen]',
    ) as HTMLButtonElement;
    expect(listenBtn).not.toBeNull();
    listenBtn.click();
    await flushUi();

    expect(dom.speechSynthesis.speak).toHaveBeenCalledTimes(1);
    expect(dom.utterances[0]?.text).toContain(
      'Second paragraph with selectable passage for listening.',
    );
    expect(dom.target.querySelector('[data-selection-popover]')).toBeNull();
  });

  it('docks above .reader-action-bar on narrow viewports (< 640px)', async () => {
    const dom = await mountReader({ viewportWidth: 390, viewportHeight: 844 });
    const p1Text = dom.target.querySelector(
      '#reader-article-panel p',
    )!.firstChild!;

    dom.setSelection({
      text: 'calm prose',
      anchorNode: p1Text,
      rect: makeRect({ top: 180, bottom: 204, left: 24, right: 200 }),
    });
    await flushUi();

    const popover = dom.target.querySelector(
      '[data-selection-popover]',
    ) as HTMLElement;
    expect(popover).not.toBeNull();
    expect(popover.classList.contains('reader-selection-popover-docked')).toBe(
      true,
    );
    expect(popover.getAttribute('data-selection-placement')).toBe('bottom');
    expect(popover.getAttribute('style')).toContain('bottom:');
  });

  it('dismisses on selection collapse, Escape, outside click, and scroll past 120px', async () => {
    const dom = await mountReader();
    const p1Text = dom.target.querySelector(
      '#reader-article-panel p',
    )!.firstChild!;

    // 1. Collapse dismisses
    dom.setSelection({ text: 'calm prose', anchorNode: p1Text });
    await flushUi();
    expect(dom.target.querySelector('[data-selection-popover]')).not.toBeNull();

    dom.setSelection(null);
    await flushUi();
    expect(dom.target.querySelector('[data-selection-popover]')).toBeNull();

    // 2. Escape dismisses without navigating away
    dom.setSelection({ text: 'calm prose', anchorNode: p1Text });
    await flushUi();
    expect(dom.target.querySelector('[data-selection-popover]')).not.toBeNull();

    const escEvent = Object.assign(
      new Event('keydown', { bubbles: true, cancelable: true }),
      { key: 'Escape' },
    );
    dom.document.dispatchEvent(escEvent);
    await flushUi();
    expect(dom.target.querySelector('[data-selection-popover]')).toBeNull();
    expect(gotoMock).not.toHaveBeenCalled();

    // 3. Outside click dismisses
    dom.setSelection({ text: 'calm prose', anchorNode: p1Text });
    await flushUi();
    expect(dom.target.querySelector('[data-selection-popover]')).not.toBeNull();

    const outsideEl = dom.target.querySelector('article h1') as HTMLElement;
    outsideEl.dispatchEvent(
      new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }),
    );
    await flushUi();
    expect(dom.target.querySelector('[data-selection-popover]')).toBeNull();

    // 4. Small scroll (< 120px) keeps popover open; >= 120px dismisses it
    dom.setScrollTop(100);
    dom.setSelection({ text: 'calm prose', anchorNode: p1Text });
    await flushUi();
    expect(dom.target.querySelector('[data-selection-popover]')).not.toBeNull();

    dom.setScrollTop(180);
    dom.main.dispatchEvent(new Event('scroll'));
    await flushUi();
    expect(dom.target.querySelector('[data-selection-popover]')).not.toBeNull();

    dom.setScrollTop(230);
    dom.main.dispatchEvent(new Event('scroll'));
    await flushUi();
    expect(dom.target.querySelector('[data-selection-popover]')).toBeNull();
  });

  it('hides Listen from here inside data-tts-ignore blocks or when speechSynthesis is unsupported while keeping Copy quote available', async () => {
    // 1. Inside data-tts-ignore
    const dom = await mountReader({ speechSupported: true });
    const capEl = dom.target.querySelector(
      '#reader-article-panel figcaption',
    ) as HTMLElement;
    capEl.setAttribute('data-tts-ignore', '');
    const capText = capEl.firstChild!;

    dom.setSelection({
      text: 'Caption ignored by speech.',
      anchorNode: capText,
    });
    await flushUi();

    expect(
      dom.target.querySelector('[data-selection-copy-quote]'),
    ).not.toBeNull();
    expect(dom.target.querySelector('[data-selection-listen]')).toBeNull();

    // 2. When speechSynthesis is unsupported
    const domNoSpeech = await mountReader({ speechSupported: false });
    const p1Text = domNoSpeech.target.querySelector(
      '#reader-article-panel p',
    )!.firstChild!;

    domNoSpeech.setSelection({
      text: 'First paragraph',
      anchorNode: p1Text,
    });
    await flushUi();

    expect(
      domNoSpeech.target.querySelector('[data-selection-copy-quote]'),
    ).not.toBeNull();
    expect(
      domNoSpeech.target.querySelector('[data-selection-listen]'),
    ).toBeNull();
  });

  it('supports Tab entry across collapsed selectionchange, preserves internal focus moves, dismisses on outside focusout, and restores focus on Escape', async () => {
    const dom = await mountReader();
    const p1Text = dom.target.querySelector(
      '#reader-article-panel p',
    )!.firstChild!;

    dom.setSelection({
      text: 'calm prose for quoting',
      anchorNode: p1Text,
    });
    await flushUi();

    const popover = dom.target.querySelector(
      '[data-selection-popover]',
    ) as HTMLElement;
    const copyBtn = popover.querySelector(
      '[data-selection-copy-quote]',
    ) as HTMLButtonElement;
    const listenBtn = popover.querySelector(
      '[data-selection-listen]',
    ) as HTMLButtonElement;
    expect(popover).not.toBeNull();

    // Unmodified Tab focuses the first button in selectionPopoverEl
    const tabEvent = Object.assign(
      new Event('keydown', { bubbles: true, cancelable: true }),
      {
        key: 'Tab',
        shiftKey: false,
        ctrlKey: false,
        metaKey: false,
        altKey: false,
      },
    );
    dom.document.dispatchEvent(tabEvent);
    await flushUi();

    expect(tabEvent.defaultPrevented).toBe(true);
    expect(dom.document.activeElement).toBe(copyBtn);

    // Collapsing selection while focus is inside selectionPopoverEl keeps the toolbar open
    dom.setSelection(null);
    await flushUi();
    expect(dom.target.querySelector('[data-selection-popover]')).not.toBeNull();

    // Moving focus between Copy quote and Listen from here keeps the toolbar open
    listenBtn.focus();
    const internalFocusOut = Object.assign(
      new Event('focusout', { bubbles: true }),
      { relatedTarget: listenBtn },
    );
    copyBtn.dispatchEvent(internalFocusOut);
    await flushUi();
    expect(dom.target.querySelector('[data-selection-popover]')).not.toBeNull();

    // Pressing Escape while focused inside closes the toolbar and restores focus to main content
    const escEvent = Object.assign(
      new Event('keydown', { bubbles: true, cancelable: true }),
      { key: 'Escape' },
    );
    dom.document.dispatchEvent(escEvent);
    await flushUi();
    expect(dom.target.querySelector('[data-selection-popover]')).toBeNull();
    expect(dom.focusMainContent).toHaveBeenCalledTimes(1);

    // Re-open, Tab into toolbar, collapse selection, then focusout to an outside element dismisses it
    dom.setSelection({
      text: 'calm prose for quoting',
      anchorNode: p1Text,
    });
    await flushUi();

    const reopenedCopyBtn = dom.target.querySelector(
      '[data-selection-copy-quote]',
    ) as HTMLButtonElement;
    dom.document.dispatchEvent(
      Object.assign(new Event('keydown', { bubbles: true, cancelable: true }), {
        key: 'Tab',
        shiftKey: false,
        ctrlKey: false,
        metaKey: false,
        altKey: false,
      }),
    );
    await flushUi();
    expect(dom.document.activeElement).toBe(reopenedCopyBtn);

    dom.setSelection(null);
    await flushUi();
    expect(dom.target.querySelector('[data-selection-popover]')).not.toBeNull();

    const outsideButton = dom.target.querySelector(
      '.reader-action-bar button',
    ) as HTMLElement;
    outsideButton.focus();
    const outsideFocusOut = Object.assign(
      new Event('focusout', { bubbles: true }),
      { relatedTarget: outsideButton },
    );
    reopenedCopyBtn.dispatchEvent(outsideFocusOut);
    await flushUi();
    expect(dom.target.querySelector('[data-selection-popover]')).toBeNull();
  });

  it('keeps a saved article saved when text is selected afterwards', async () => {
    const dom = await mountReader();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ ok: true })),
    );
    const save = dom.target.querySelector(
      'button[aria-label="Save article"]',
    ) as HTMLElement;
    save.dispatchEvent(
      Object.assign(new Event('click', { bubbles: true, cancelable: true }), {
        button: 0,
      }),
    );
    await flushUi();
    expect(save.getAttribute('aria-pressed')).toBe('true');

    dom.setSelection({
      text: 'calm prose for quoting',
      anchorNode: dom.target.querySelector('#reader-article-panel p')!
        .firstChild!,
    });
    await flushUi();
    expect(dom.target.querySelector('[data-selection-popover]')).not.toBeNull();
    expect(save.getAttribute('aria-pressed')).toBe('true');
  });

  function pressTab(document: Document): Event {
    const event = Object.assign(
      new Event('keydown', { bubbles: true, cancelable: true }),
      { key: 'Tab' },
    );
    document.dispatchEvent(event);
    return event;
  }

  it('only pulls Tab into the popover from the reading area', async () => {
    const dom = await mountReader();
    const panel = dom.target.querySelector(
      '#reader-article-panel',
    ) as HTMLElement;
    dom.setSelection({
      text: 'calm prose for quoting',
      anchorNode: panel.querySelector('p')!.firstChild!,
    });
    await flushUi();
    const copyBtn = dom.target.querySelector(
      '[data-selection-copy-quote]',
    ) as HTMLElement;

    const outside = dom.target.querySelector(
      '.reader-action-bar button',
    ) as HTMLElement;
    outside.focus();
    expect(pressTab(dom.document).defaultPrevented).toBe(false);
    expect(dom.document.activeElement).toBe(outside);

    for (const origin of [dom.main, panel]) {
      origin.focus();
      expect(pressTab(dom.document).defaultPrevented).toBe(true);
      expect(dom.document.activeElement).toBe(copyBtn);
    }
  });

  it('restores main focus after a popover action only when focus was inside', async () => {
    const dom = await mountReader();
    const p1Text = dom.target.querySelector(
      '#reader-article-panel p',
    )!.firstChild!;

    for (const action of ['copy-quote', 'listen']) {
      for (const keyboard of [false, true]) {
        dom.focusMainContent.mockClear();
        dom.setSelection({
          text: 'calm prose for quoting',
          anchorNode: p1Text,
        });
        await flushUi();
        const button = dom.target.querySelector(
          action === 'listen'
            ? '[data-selection-listen]'
            : '[data-selection-copy-quote]',
        ) as HTMLButtonElement;
        if (keyboard) button.focus();
        else dom.main.focus();
        button.click();
        await flushUi();
        expect(dom.focusMainContent).toHaveBeenCalledTimes(keyboard ? 1 : 0);
      }
    }
  });

  it('closes stale selection popover on article switch even without selectionchange', async () => {
    const dom = await mountReader();
    const p1Text = dom.target.querySelector(
      '#reader-article-panel p',
    )!.firstChild!;

    dom.setSelection({
      text: 'calm prose for quoting',
      anchorNode: p1Text,
    });
    await flushUi();
    expect(dom.target.querySelector('[data-selection-popover]')).not.toBeNull();

    // Switch to a different article without dispatching selectionchange
    dom.props.data = {
      article: {
        id: 'art-sel-2',
        url: 'https://example.com/essays/second-article',
        title: 'Second Article Title',
        content: '<p id="p-next">Brand new article content.</p>',
        saved: false,
        read: false,
        thumbs_up: false,
        thumbs_down: false,
        hidden: false,
        explicitly_hidden: false,
      },
      neighbors: { previous: null, next: null },
    };
    await flushUi();

    expect(dom.target.querySelector('[data-selection-popover]')).toBeNull();
    expect(dom.window.getSelection()?.rangeCount).toBe(0);
  });

  it('clears visible .mobile-status-strip on narrow viewports and ignores hidden/zero-height strips', async () => {
    const dom = await mountReader({ viewportWidth: 390, viewportHeight: 844 });
    const p1Text = dom.target.querySelector(
      '#reader-article-panel p',
    )!.firstChild!;

    const statusStrip = dom.document.createElement('div');
    statusStrip.className = 'mobile-status-strip';
    dom.document.body.appendChild(statusStrip);

    // 1. Visible mobile status strip above the action bar increases bottom clearance
    statusStrip.getBoundingClientRect = () =>
      makeRect({
        top: 680,
        bottom: 720,
        left: 0,
        right: 390,
        width: 390,
        height: 40,
        x: 0,
        y: 680,
      });

    dom.setSelection({
      text: 'calm prose',
      anchorNode: p1Text,
      rect: makeRect({ top: 180, bottom: 204, left: 24, right: 200 }),
    });
    await flushUi();

    let popover = dom.target.querySelector(
      '[data-selection-popover]',
    ) as HTMLElement;
    expect(popover).not.toBeNull();
    // viewportHeight (844) - statusStrip.top (680) + 12 = 176px
    expect(popover.getAttribute('style')).toMatch(/bottom:\s*176px/);

    // 2. Visible [data-reader-return-pill] higher than .mobile-status-strip wins bottom clearance
    const returnPill = dom.document.createElement('div');
    returnPill.setAttribute('data-reader-return-pill', '');
    dom.document.body.appendChild(returnPill);
    returnPill.getBoundingClientRect = () =>
      makeRect({
        top: 620,
        bottom: 660,
        left: 24,
        right: 260,
        width: 236,
        height: 40,
        x: 24,
        y: 620,
      });

    dom.window.dispatchEvent(new Event('resize'));
    await flushUi();

    popover = dom.target.querySelector(
      '[data-selection-popover]',
    ) as HTMLElement;
    // viewportHeight (844) - returnPill.top (620) + 12 = 236px
    expect(popover.getAttribute('style')).toMatch(/bottom:\s*236px/);
    returnPill.remove();

    // 3. Zero-height (hidden) mobile status strip falls back to .reader-action-bar / 84px
    statusStrip.getBoundingClientRect = () =>
      makeRect({
        top: 0,
        bottom: 0,
        left: 0,
        right: 0,
        width: 0,
        height: 0,
        x: 0,
        y: 0,
      });

    dom.window.dispatchEvent(new Event('resize'));
    await flushUi();

    popover = dom.target.querySelector(
      '[data-selection-popover]',
    ) as HTMLElement;
    expect(popover.getAttribute('style')).toMatch(/bottom:\s*84px/);
    statusStrip.remove();
  });

  it.each(['[data-reader-more]', '[data-reader-snooze]'])(
    'closes selection popover when %s or the footnote popover opens',
    async (selector) => {
      const dom = await mountReader({
        contentHtml: `<p id="p1">First paragraph with calm prose <sup><a href="#fn-1" id="fnref-1" role="doc-noteref">1</a></sup> for quoting.</p>
        <ol><li id="fn-1"><p>Footnote details here. <a href="#fnref-1" role="doc-backlink">↩</a></p></li></ol>`,
      });
      const p1Text = dom.target.querySelector(
        '#reader-article-panel p',
      )!.firstChild!;

      // Opening a toolbar disclosure closes the selection popover.
      dom.setSelection({
        text: 'calm prose',
        anchorNode: p1Text,
      });
      await flushUi();
      expect(
        dom.target.querySelector('[data-selection-popover]'),
      ).not.toBeNull();

      const moreDetails =
        dom.target.querySelector<HTMLDetailsElement>(selector)!;
      expect(moreDetails).not.toBeNull();
      moreDetails.open = true;
      moreDetails.dispatchEvent(new Event('toggle'));
      await flushUi();
      expect(dom.target.querySelector('[data-selection-popover]')).toBeNull();

      // Close the toolbar disclosure again.
      moreDetails.open = false;
      moreDetails.dispatchEvent(new Event('toggle'));
      await flushUi();

      // 2. Opening .reader-footnote-popover closes selection popover
      dom.setSelection({
        text: 'calm prose',
        anchorNode: p1Text,
      });
      await flushUi();
      expect(
        dom.target.querySelector('[data-selection-popover]'),
      ).not.toBeNull();

      const footnoteLink = dom.target.querySelector(
        '#reader-article-panel a[href$="fn-1"]',
      ) as HTMLAnchorElement;
      const footnoteTarget = dom.target.querySelector(
        '#user-content-fn-1',
      ) as HTMLElement;
      expect(footnoteLink).not.toBeNull();
      expect(footnoteTarget).not.toBeNull();
      footnoteLink.getBoundingClientRect = () =>
        makeRect({
          top: 240,
          bottom: 260,
          left: 300,
          right: 314,
          width: 14,
          height: 20,
        });
      footnoteTarget.getBoundingClientRect = () =>
        makeRect({
          top: 960,
          bottom: 1000,
          left: 40,
          right: 500,
          width: 460,
          height: 40,
        });
      footnoteLink.dispatchEvent(
        Object.assign(new Event('click', { bubbles: true, cancelable: true }), {
          button: 0,
          metaKey: false,
          ctrlKey: false,
          shiftKey: false,
          altKey: false,
        }),
      );
      await flushUi();

      expect(
        dom.target.querySelector('.reader-footnote-popover'),
      ).not.toBeNull();
      expect(dom.target.querySelector('[data-selection-popover]')).toBeNull();
    },
  );

  it('creates a highlight from the selection popover, edits its note via PATCH, and deletes it via DELETE', async () => {
    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        if (
          url.endsWith('/api/articles/art-sel-1/highlights') &&
          method === 'POST'
        ) {
          const body = JSON.parse(String(init?.body ?? '{}')) as Record<
            string,
            string
          >;
          return new Response(
            JSON.stringify({
              highlight: {
                id: 'hl-created-1',
                articleId: 'art-sel-1',
                quoteText: body.quoteText,
                prefixText: body.prefixText ?? '',
                suffixText: body.suffixText ?? '',
                note: '',
                bodyOrigin: body.bodyOrigin ?? 'feed',
                createdAt: 1000,
                updatedAt: 1000,
              },
            }),
            { status: 201, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (
          url.endsWith('/api/articles/art-sel-1/highlights/hl-created-1') &&
          method === 'PATCH'
        ) {
          const body = JSON.parse(String(init?.body ?? '{}')) as {
            note: string;
          };
          return new Response(
            JSON.stringify({
              highlight: {
                id: 'hl-created-1',
                articleId: 'art-sel-1',
                quoteText: 'calm prose',
                prefixText: 'First paragraph of ',
                suffixText: ' for reading.',
                note: body.note.trim(),
                bodyOrigin: 'feed',
                createdAt: 1000,
                updatedAt: 2000,
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (
          url.endsWith('/api/articles/art-sel-1/highlights/hl-created-1') &&
          method === 'DELETE'
        ) {
          return new Response(
            JSON.stringify({ deleted: true, id: 'hl-created-1' }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    );
    vi.stubGlobal('fetch', fetchMock);

    const dom = await mountReader({
      contentHtml: '<p>First paragraph of calm prose for reading.</p>',
    });
    const p1Text = dom.target.querySelector(
      '#reader-article-panel p',
    )!.firstChild!;

    dom.setSelection({
      text: 'calm prose',
      anchorNode: p1Text,
    });
    await flushUi();

    const highlightBtn = dom.target.querySelector<HTMLButtonElement>(
      '[data-selection-highlight]',
    );
    expect(highlightBtn).not.toBeNull();
    highlightBtn!.click();
    await flushUi();
    await flushUi();

    // Mark should be rendered immediately and inline note editor should open
    const mark = dom.target.querySelector<HTMLElement>(
      'mark[data-highlight-id="hl-created-1"]',
    );
    expect(mark).not.toBeNull();
    expect(mark!.textContent).toBe('calm prose');

    const noteInput = dom.target.querySelector<HTMLTextAreaElement>(
      '[data-highlight-note-input]',
    );
    expect(noteInput).not.toBeNull();
    noteInput!.value = 'Remember <script>alert(1)</script>';
    noteInput!.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();

    const saveNoteBtn = dom.target.querySelector<HTMLButtonElement>(
      '[data-highlight-save-note]',
    );
    expect(saveNoteBtn).not.toBeNull();
    saveNoteBtn!.click();
    await flushUi();
    await flushUi();

    // Popover closes after saving note; mark shows has-note=true
    expect(dom.target.querySelector('[data-selection-popover]')).toBeNull();
    const updatedMark = dom.target.querySelector<HTMLElement>(
      'mark[data-highlight-id="hl-created-1"]',
    );
    expect(updatedMark?.getAttribute('data-highlight-has-note')).toBe('true');

    // Clicking the mark reopens compact popover with plain-text note (no injected script)
    updatedMark!.getBoundingClientRect = () => makeRect();
    updatedMark!.dispatchEvent(new Event('click', { bubbles: true }));
    await flushUi();

    const noteTextEl = dom.target.querySelector('[data-highlight-note-text]');
    expect(noteTextEl?.textContent).toBe('Remember <script>alert(1)</script>');
    expect(noteTextEl?.querySelector('script')).toBeNull();

    // Deleting removes mark from DOM and closes popover
    const deleteBtn = dom.target.querySelector<HTMLButtonElement>(
      '[data-highlight-delete]',
    );
    expect(deleteBtn).not.toBeNull();
    deleteBtn!.click();
    await flushUi();
    await flushUi();

    expect(
      dom.target.querySelector('mark[data-highlight-id="hl-created-1"]'),
    ).toBeNull();
    expect(dom.target.querySelector('[data-selection-popover]')).toBeNull();
  });

  it('displays unanchored highlights in the fallback list when their text is absent from the active DOM', async () => {
    const dom = await mountReader({
      contentHtml: '<p>Crawled full-text version with different wording.</p>',
      highlights: [
        {
          id: 'hl-unanchored-1',
          articleId: 'art-sel-1',
          quoteText: 'Original feed snippet no longer in DOM',
          prefixText: '',
          suffixText: '',
          note: 'Saved from feed view',
          bodyOrigin: 'feed',
          createdAt: 1000,
          updatedAt: 1000,
        },
      ],
    });
    await flushUi();

    const fallback = dom.target.querySelector('[data-unanchored-highlights]');
    expect(fallback).not.toBeNull();
    expect(fallback!.textContent).toContain(
      'Original feed snippet no longer in DOM',
    );
    expect(fallback!.textContent).toContain('Saved from feed view');
  });

  it('sends x-csrf-token and AbortSignal and clears session expiry on POST, PATCH, and DELETE highlight mutations', async () => {
    const capturedRequests: Array<{
      url: string;
      method: string;
      csrfToken: string | null;
      hasAbortSignal: boolean;
    }> = [];

    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        const headers = new Headers(init?.headers);
        if (url.includes('/highlights')) {
          capturedRequests.push({
            url,
            method,
            csrfToken: headers.get('x-csrf-token'),
            hasAbortSignal: init?.signal instanceof AbortSignal,
          });
        }
        if (
          url.endsWith('/api/articles/art-sel-1/highlights') &&
          method === 'POST'
        ) {
          return new Response(
            JSON.stringify({
              highlight: {
                id: 'hl-csrf-1',
                articleId: 'art-sel-1',
                quoteText: 'calm prose',
                prefixText: 'First paragraph of ',
                suffixText: ' for reading.',
                note: '',
                bodyOrigin: 'feed',
                createdAt: 1000,
                updatedAt: 1000,
              },
            }),
            { status: 201, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (
          url.endsWith('/api/articles/art-sel-1/highlights/hl-csrf-1') &&
          method === 'PATCH'
        ) {
          return new Response(
            JSON.stringify({
              highlight: {
                id: 'hl-csrf-1',
                articleId: 'art-sel-1',
                quoteText: 'calm prose',
                prefixText: 'First paragraph of ',
                suffixText: ' for reading.',
                note: 'Updated note',
                bodyOrigin: 'feed',
                createdAt: 1000,
                updatedAt: 2000,
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (
          url.endsWith('/api/articles/art-sel-1/highlights/hl-csrf-1') &&
          method === 'DELETE'
        ) {
          return new Response(
            JSON.stringify({ deleted: true, id: 'hl-csrf-1' }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    );
    vi.stubGlobal('fetch', fetchMock);

    const dom = await mountReader({
      contentHtml: '<p>First paragraph of calm prose for reading.</p>',
    });
    Object.defineProperty(dom.document, 'cookie', {
      value: 'feed-me-maybe-csrf=highlight-csrf-token',
      configurable: true,
      writable: true,
    });

    const p1Text = dom.target.querySelector(
      '#reader-article-panel p',
    )!.firstChild!;
    dom.setSelection({ text: 'calm prose', anchorNode: p1Text });
    await flushUi();

    markSessionExpired();
    expect(isSessionExpired()).toBe(true);
    dom.target
      .querySelector<HTMLButtonElement>('[data-selection-highlight]')!
      .click();
    await flushUi();
    await flushUi();
    expect(isSessionExpired()).toBe(false);

    const noteInput = dom.target.querySelector<HTMLTextAreaElement>(
      '[data-highlight-note-input]',
    )!;
    noteInput.value = 'Updated note';
    noteInput.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();

    markSessionExpired();
    dom.target
      .querySelector<HTMLButtonElement>('[data-highlight-save-note]')!
      .click();
    await flushUi();
    await flushUi();
    expect(isSessionExpired()).toBe(false);

    const mark = dom.target.querySelector<HTMLElement>(
      'mark[data-highlight-id="hl-csrf-1"]',
    )!;
    mark.getBoundingClientRect = () => makeRect();
    mark.dispatchEvent(new Event('click', { bubbles: true }));
    await flushUi();

    markSessionExpired();
    dom.target
      .querySelector<HTMLButtonElement>('[data-highlight-delete]')!
      .click();
    await flushUi();
    await flushUi();
    expect(isSessionExpired()).toBe(false);

    expect(capturedRequests).toEqual([
      {
        url: '/api/articles/art-sel-1/highlights',
        method: 'POST',
        csrfToken: 'highlight-csrf-token',
        hasAbortSignal: true,
      },
      {
        url: '/api/articles/art-sel-1/highlights/hl-csrf-1',
        method: 'PATCH',
        csrfToken: 'highlight-csrf-token',
        hasAbortSignal: true,
      },
      {
        url: '/api/articles/art-sel-1/highlights/hl-csrf-1',
        method: 'DELETE',
        csrfToken: 'highlight-csrf-token',
        hasAbortSignal: true,
      },
    ]);
  });

  it('marks session expired on HTTP 401 for POST, PATCH, and DELETE highlight mutations', async () => {
    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        if (url.includes('/highlights') && method !== 'GET') {
          return new Response(JSON.stringify({ error: 'Unauthorized' }), {
            status: 401,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    );
    vi.stubGlobal('fetch', fetchMock);

    const dom = await mountReader({
      contentHtml:
        '<p>First paragraph of calm prose and second phrase for reading.</p>',
      highlights: [
        {
          id: 'hl-existing-401',
          articleId: 'art-sel-1',
          quoteText: 'second phrase',
          prefixText: 'and ',
          suffixText: ' for reading.',
          note: 'Initial note',
          bodyOrigin: 'feed',
          createdAt: 1000,
          updatedAt: 1000,
        },
      ],
    });
    await flushUi();

    // 1. POST 401
    const p1Text = dom.target.querySelector(
      '#reader-article-panel p',
    )!.firstChild!;
    dom.setSelection({ text: 'calm prose', anchorNode: p1Text });
    await flushUi();

    clearSessionExpired();
    dom.target
      .querySelector<HTMLButtonElement>('[data-selection-highlight]')!
      .click();
    await flushUi();
    await flushUi();
    expect(isSessionExpired()).toBe(true);

    // 2. PATCH 401
    dom.setSelection(null);
    await flushUi();
    const mark = dom.target.querySelector<HTMLElement>(
      'mark[data-highlight-id="hl-existing-401"]',
    )!;
    mark.getBoundingClientRect = () => makeRect();
    mark.dispatchEvent(new Event('click', { bubbles: true }));
    await flushUi();
    dom.target
      .querySelector<HTMLButtonElement>('[data-highlight-edit-note]')!
      .click();
    await flushUi();

    clearSessionExpired();
    dom.target
      .querySelector<HTMLButtonElement>('[data-highlight-save-note]')!
      .click();
    await flushUi();
    await flushUi();
    expect(isSessionExpired()).toBe(true);

    // 3. DELETE 401
    clearSessionExpired();
    dom.target
      .querySelector<HTMLButtonElement>('[data-highlight-delete]')!
      .click();
    await flushUi();
    await flushUi();
    expect(isSessionExpired()).toBe(true);
  });

  it('disables highlight mutations and blocks clicks and keyboard saves offline while keeping dismiss usable', async () => {
    const fetchMock = vi.fn(
      async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const dom = await mountReader({
      contentHtml: '<p>First paragraph of calm prose for reading.</p>',
      highlights: [
        {
          id: 'hl-anchored-offline',
          articleId: 'art-sel-1',
          quoteText: 'calm prose',
          prefixText: 'First paragraph of ',
          suffixText: ' for reading.',
          note: 'Anchored note',
          bodyOrigin: 'feed',
          createdAt: 1000,
          updatedAt: 1000,
        },
        {
          id: 'hl-unanchored-offline',
          articleId: 'art-sel-1',
          quoteText: 'Missing snippet',
          prefixText: '',
          suffixText: '',
          note: 'Unanchored note',
          bodyOrigin: 'feed',
          createdAt: 1000,
          updatedAt: 1000,
        },
      ],
    });
    await flushUi();

    // Open unanchored note editor first, then open popover note editor while online
    dom.target
      .querySelector<HTMLButtonElement>('[data-unanchored-edit-note]')!
      .click();
    await flushUi();

    const mark = dom.target.querySelector<HTMLElement>(
      'mark[data-highlight-id="hl-anchored-offline"]',
    )!;
    mark.getBoundingClientRect = () => makeRect();
    mark.dispatchEvent(new Event('click', { bubbles: true }));
    await flushUi();
    dom.target
      .querySelector<HTMLButtonElement>('[data-highlight-edit-note]')!
      .click();
    await flushUi();

    // Transition offline
    Object.defineProperty(navigator, 'onLine', {
      value: false,
      configurable: true,
      writable: true,
    });
    dom.window.dispatchEvent(new Event('offline'));
    await flushUi();

    fetchMock.mockClear();

    // Popover editor buttons: save & delete disabled, skip/cancel still enabled
    const saveNoteBtn = dom.target.querySelector<HTMLButtonElement>(
      '[data-highlight-save-note]',
    )!;
    const skipNoteBtn = dom.target.querySelector<HTMLButtonElement>(
      '[data-highlight-skip-note]',
    )!;
    const deleteInEditorBtn = dom.target.querySelector<HTMLButtonElement>(
      '[data-highlight-delete]',
    )!;
    expect(saveNoteBtn.disabled).toBe(true);
    expect(deleteInEditorBtn.disabled).toBe(true);
    expect(skipNoteBtn.disabled).toBe(false);

    // Keyboard Cmd/Ctrl+Enter save is blocked offline
    const noteInput = dom.target.querySelector<HTMLTextAreaElement>(
      '[data-highlight-note-input]',
    )!;
    noteInput.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Enter',
        metaKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    await flushUi();
    expect(fetchMock).not.toHaveBeenCalled();

    // Dismiss button remains usable offline
    skipNoteBtn.click();
    await flushUi();
    expect(dom.target.querySelector('[data-selection-popover]')).toBeNull();

    // Reopen existing highlight popover offline: edit & delete are disabled
    mark.dispatchEvent(new Event('click', { bubbles: true }));
    await flushUi();
    const editBtn = dom.target.querySelector<HTMLButtonElement>(
      '[data-highlight-edit-note]',
    )!;
    const deleteBtn = dom.target.querySelector<HTMLButtonElement>(
      '[data-highlight-delete]',
    )!;
    expect(editBtn.disabled).toBe(true);
    expect(deleteBtn.disabled).toBe(true);
    editBtn.click();
    deleteBtn.click();
    await flushUi();
    expect(dom.target.querySelector('[data-highlight-note-editor]')).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();

    // Unanchored editor: save disabled, Cancel still usable; after cancel, edit & delete disabled
    const unanchoredSaveBtn = dom.target.querySelector<HTMLButtonElement>(
      '[data-unanchored-save-note]',
    )!;
    expect(unanchoredSaveBtn.disabled).toBe(true);
    const unanchoredCancelBtn = Array.from(
      dom.target.querySelectorAll<HTMLButtonElement>(
        '[data-unanchored-highlights] button',
      ),
    ).find((btn) => btn.textContent?.trim() === 'Cancel')!;
    expect(unanchoredCancelBtn.disabled).toBe(false);
    unanchoredCancelBtn.click();
    await flushUi();

    const unanchoredEditBtn = dom.target.querySelector<HTMLButtonElement>(
      '[data-unanchored-edit-note]',
    )!;
    const unanchoredDeleteBtn = dom.target.querySelector<HTMLButtonElement>(
      '[data-unanchored-delete]',
    )!;
    expect(unanchoredEditBtn.disabled).toBe(true);
    expect(unanchoredDeleteBtn.disabled).toBe(true);
    unanchoredEditBtn.click();
    unanchoredDeleteBtn.click();
    await flushUi();
    expect(dom.target.querySelector('[data-unanchored-note-input]')).toBeNull();

    // Selection popover highlight button is disabled offline
    const p1Text = dom.target.querySelector(
      '#reader-article-panel p',
    )!.firstChild!;
    dom.setSelection({ text: 'First paragraph', anchorNode: p1Text });
    await flushUi();
    const selectionHighlightBtn = dom.target.querySelector<HTMLButtonElement>(
      '[data-selection-highlight]',
    )!;
    expect(selectionHighlightBtn.disabled).toBe(true);
    selectionHighlightBtn.click();
    await flushUi();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('ignores stale highlight responses after switching articles and does not lock or prematurely unlock the new article', async () => {
    let resolveArticle1Post: ((response: Response) => void) | null = null;
    let resolveArticle2Post: ((response: Response) => void) | null = null;

    const fetchMock = vi.fn(
      (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        if (
          url.endsWith('/api/articles/art-sel-1/highlights') &&
          method === 'POST'
        ) {
          return new Promise<Response>((resolve) => {
            resolveArticle1Post = resolve;
          });
        }
        if (
          url.endsWith('/api/articles/art-sel-2/highlights') &&
          method === 'POST'
        ) {
          return new Promise<Response>((resolve) => {
            resolveArticle2Post = resolve;
          });
        }
        return Promise.resolve(
          new Response(JSON.stringify({ ok: true }), { status: 200 }),
        );
      },
    );
    vi.stubGlobal('fetch', fetchMock);

    const dom = await mountReader({
      contentHtml: '<p>Article one calm prose.</p>',
    });
    const p1Text = dom.target.querySelector(
      '#reader-article-panel p',
    )!.firstChild!;
    dom.setSelection({ text: 'calm prose', anchorNode: p1Text });
    await flushUi();

    // Start slow POST on article 1
    dom.target
      .querySelector<HTMLButtonElement>('[data-selection-highlight]')!
      .click();
    await flushUi();
    expect(resolveArticle1Post).not.toBeNull();

    // Switch to article 2 while article 1 POST is still in flight
    dom.props.data = {
      article: {
        id: 'art-sel-2',
        url: 'https://example.com/essays/second',
        title: 'Second Essay',
        content: '<p>Article two bright prose.</p>',
        saved: false,
        read: false,
        thumbs_up: false,
        thumbs_down: false,
        hidden: false,
        explicitly_hidden: false,
      },
      neighbors: { previous: null, next: null },
      highlights: [],
    };
    await flushUi();

    // Select text on article 2: button must NOT be locked by article 1's slow request
    const p2Text = dom.target.querySelector(
      '#reader-article-panel p',
    )!.firstChild!;
    dom.setSelection({ text: 'bright prose', anchorNode: p2Text });
    await flushUi();

    const article2HighlightBtn = dom.target.querySelector<HTMLButtonElement>(
      '[data-selection-highlight]',
    )!;
    expect(article2HighlightBtn.disabled).toBe(false);

    // Start POST on article 2
    article2HighlightBtn.click();
    await flushUi();
    expect(resolveArticle2Post).not.toBeNull();
    expect(article2HighlightBtn.disabled).toBe(true);

    // Now resolve article 1's stale POST response
    resolveArticle1Post!(
      new Response(
        JSON.stringify({
          highlight: {
            id: 'hl-stale-1',
            articleId: 'art-sel-1',
            quoteText: 'calm prose',
            prefixText: '',
            suffixText: '',
            note: '',
            bodyOrigin: 'feed',
            createdAt: 1000,
            updatedAt: 1000,
          },
        }),
        { status: 201, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    await flushUi();
    await flushUi();

    // Stale response must NOT add mark/unanchored item, show toast, or prematurely unlock article 2's saving state
    expect(
      dom.target.querySelector('mark[data-highlight-id="hl-stale-1"]'),
    ).toBeNull();
    expect(dom.target.querySelector('[data-unanchored-highlights]')).toBeNull();
    expect(getToasts().some((t) => t.message === 'Passage highlighted')).toBe(
      false,
    );
    expect(article2HighlightBtn.disabled).toBe(true);

    // Now resolve article 2's POST response
    resolveArticle2Post!(
      new Response(
        JSON.stringify({
          highlight: {
            id: 'hl-fresh-2',
            articleId: 'art-sel-2',
            quoteText: 'bright prose',
            prefixText: 'Article two ',
            suffixText: '.',
            note: '',
            bodyOrigin: 'feed',
            createdAt: 2000,
            updatedAt: 2000,
          },
        }),
        { status: 201, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    await flushUi();
    await flushUi();

    expect(
      dom.target.querySelector('mark[data-highlight-id="hl-fresh-2"]'),
    ).not.toBeNull();
    expect(getToasts().some((t) => t.message === 'Passage highlighted')).toBe(
      true,
    );
  });
});
