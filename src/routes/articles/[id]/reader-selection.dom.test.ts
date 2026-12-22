import { flushSync, mount, unmount } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setupDomTestEnv, type DomTestEnv } from '#lib/test-utils/dom.ts';
import { getToasts, removeToast } from '#lib/stores/toast.svelte.ts';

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

    const instance = mount(Page, {
      target: dom.target,
      props: {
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
        } as any,
      },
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

    return dom;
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
});
