import { parseHTML } from 'linkedom';
import { flushSync, mount, tick, unmount } from 'svelte';
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from 'vitest';
import {
  clearSessionExpired,
  isSessionExpired,
} from '#lib/client/session-auth.ts';
import { waitForInFlightReaderTriage } from '#lib/client/reader-triage.ts';
import { READER_QUEUE_STORAGE_KEY } from '#lib/reader-queue.ts';
import { getToasts, removeToast } from '#lib/stores/toast.svelte.ts';
import { createReactiveBox } from '#lib/test-utils/reactive-props.svelte.ts';
import { SHORTCUT_SHELL_CONTEXT_KEY } from '#lib/utils/keyboard-shortcuts.ts';
import {
  SHELL_FEED_STATE_CONTEXT_KEY,
  type ShellFeedStateContext,
} from '#lib/utils/sidebar-state.ts';
import {
  READER_SPEECH_DESCRIPTION_ID,
  SPEECH_RATE_STORAGE_KEY,
  extractReaderSpeechBlocks,
} from '#lib/utils/reader-tts.ts';
import { hasExactVisibleLabelPrefix } from '#lib/utils/toggle-button.ts';
import Page from './+page.svelte';

type ReaderPageTestMocks = {
  beforeNavigate: Mock<(...args: any[]) => any>;
  goto: Mock<(...args: any[]) => any>;
  invalidate: Mock<(...args: any[]) => any>;
  refreshAll: Mock<(...args: any[]) => any>;
  page: {
    url: URL;
    data: Record<string, unknown>;
  };
};

declare global {
  var __readerPageTestMocks: ReaderPageTestMocks | undefined;
}

vi.mock('$app/navigation', () => ({
  beforeNavigate: (...args: unknown[]) =>
    globalThis.__readerPageTestMocks?.beforeNavigate(...args),
  goto: (...args: unknown[]) => globalThis.__readerPageTestMocks?.goto(...args),
  invalidate: (...args: unknown[]) =>
    globalThis.__readerPageTestMocks?.invalidate(...args),
  refreshAll: (...args: unknown[]) =>
    globalThis.__readerPageTestMocks?.refreshAll(...args),
}));

vi.mock('$app/state', () => ({
  page: {
    get url() {
      return globalThis.__readerPageTestMocks!.page.url;
    },
    get data() {
      return globalThis.__readerPageTestMocks!.page.data;
    },
  },
}));

function createReactivePageProps(initialData: Record<string, unknown>) {
  const dataBox = createReactiveBox(initialData);
  return {
    props: {
      get data() {
        return dataBox.current;
      },
    },
    setData(nextData: Record<string, unknown>) {
      dataBox.current = nextData;
    },
  };
}

class MockSpeechSynthesisUtterance {
  text: string;
  rate = 1;
  lang = '';
  onstart: (() => void) | null = null;
  onpause: (() => void) | null = null;
  onresume: (() => void) | null = null;
  onend: (() => void) | null = null;
  onerror: ((event: { error?: string }) => void) | null = null;

  constructor(text: string) {
    this.text = text;
  }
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

function createSpeechSynthesisController() {
  const utterances: MockSpeechSynthesisUtterance[] = [];
  const synth = {
    speaking: false,
    paused: false,
    pending: false,
    utterances,
    speak: vi.fn((utterance: MockSpeechSynthesisUtterance) => {
      utterances.push(utterance);
      synth.speaking = true;
      synth.paused = false;
      utterance.onstart?.();
    }),
    cancel: vi.fn(() => {
      synth.speaking = false;
      synth.paused = false;
      synth.pending = false;
    }),
    pause: vi.fn(() => {
      if (synth.speaking) {
        synth.paused = true;
      }
    }),
    resume: vi.fn(() => {
      if (synth.paused) {
        synth.paused = false;
        synth.speaking = true;
        utterances[utterances.length - 1]?.onresume?.();
      }
    }),
  };
  return synth;
}

const GLOBAL_DOM_KEYS = [
  'window',
  'document',
  'location',
  'navigator',
  'localStorage',
  'sessionStorage',
  'Element',
  'HTMLElement',
  'HTMLDetailsElement',
  'HTMLButtonElement',
  'HTMLHeadingElement',
  'HTMLInputElement',
  'HTMLMediaElement',
  'SVGElement',
  'Node',
  'Text',
  'Comment',
  'DocumentFragment',
  'Event',
  'CustomEvent',
  'KeyboardEvent',
  'MouseEvent',
  'MutationObserver',
  'SpeechSynthesisUtterance',
  'CSS',
  'getComputedStyle',
  'requestAnimationFrame',
  'cancelAnimationFrame',
] as const;

function attachRect(
  el: { getBoundingClientRect: () => DOMRect },
  rect: {
    top: number;
    bottom?: number;
    height?: number;
    width?: number;
  },
  onMeasure?: () => void,
) {
  const height =
    rect.height ?? (rect.bottom !== undefined ? rect.bottom - rect.top : 40);
  const bottom = rect.bottom ?? rect.top + height;
  const width = rect.width ?? 680;
  el.getBoundingClientRect = () => {
    onMeasure?.();
    return {
      top: rect.top,
      bottom,
      left: 0,
      right: width,
      width,
      height,
      x: 0,
      y: rect.top,
      toJSON: () => ({}),
    } as DOMRect;
  };
}

function assertAllVisibleLabelsMatchAccessibleNames(root: ParentNode) {
  for (const el of root.querySelectorAll('button, a, summary')) {
    const ariaLabel = el.getAttribute('aria-label');
    if (!ariaLabel) continue;
    const clone = el.cloneNode(true) as HTMLElement;
    for (const hidden of clone.querySelectorAll('[aria-hidden="true"]')) {
      hidden.remove();
    }
    const visibleText = (clone.textContent ?? '').replace(/\s+/g, ' ').trim();
    if (!visibleText) continue;
    expect(
      hasExactVisibleLabelPrefix(ariaLabel, visibleText),
      `Expected aria-label "${ariaLabel}" to start with exact visible text "${visibleText}"`,
    ).toBe(true);
  }
}

function createSuiteReaderDom() {
  let reducedMotion = false;

  const savedDescriptors = new Map<string, PropertyDescriptor | undefined>();
  for (const key of GLOBAL_DOM_KEYS) {
    savedDescriptors.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  }

  const parsed = parseHTML(
    '<!doctype html><html><head></head><body><main id="main-content"><div id="app"></div></main></body></html>',
  );
  const { window, document, Event, CustomEvent } = parsed;

  let activeEl: Element | null = document.body;
  let focusCalls: Array<{ target: HTMLElement; options?: FocusOptions }> = [];
  let scrollIntoViewCalls: Array<{
    target: Element;
    options?: ScrollIntoViewOptions | boolean;
  }> = [];
  let scrollMargins = new WeakMap<Element, string>();

  Object.defineProperty(document, 'activeElement', {
    configurable: true,
    get() {
      return activeEl;
    },
  });
  Object.defineProperty(document, 'cookie', {
    configurable: true,
    writable: true,
    value: '',
  });

  // Svelte 5 reads firstChild/nextSibling getters from Node.prototype.
  Object.defineProperty(window.Node.prototype, 'firstChild', {
    configurable: true,
    get(this: { childNodes?: unknown[] } | null) {
      return this?.childNodes?.[0] ?? null;
    },
  });
  Object.defineProperty(window.Node.prototype, 'nextSibling', {
    configurable: true,
    get(this: { parentNode?: { childNodes: unknown[] } | null } | null) {
      const parent = this?.parentNode;
      if (!parent) return null;
      const siblings = parent.childNodes;
      const index = siblings.indexOf(this);
      return index >= 0 ? (siblings[index + 1] ?? null) : null;
    },
  });

  // Reflect boolean `open` content attribute on HTMLElement (for <details> and <dialog>)
  // and align HTMLDetailsElement instanceof checks in LinkeDOM.
  Object.defineProperty(window.HTMLElement.prototype, 'open', {
    configurable: true,
    get(this: HTMLElement) {
      return this.hasAttribute('open');
    },
    set(this: HTMLElement, value: boolean) {
      if (value) {
        this.setAttribute('open', '');
      } else {
        this.removeAttribute('open');
      }
    },
  });

  class LinkedomDetailsElement extends window.HTMLElement {
    static [Symbol.hasInstance](instance: unknown): boolean {
      return Boolean(
        instance &&
        typeof instance === 'object' &&
        (instance as { tagName?: unknown }).tagName === 'DETAILS',
      );
    }
  }

  const setActiveElement = (el: Element | null) => {
    activeEl = el;
  };

  window.HTMLElement.prototype.focus = function (
    this: HTMLElement,
    focusOptions?: FocusOptions,
  ) {
    const isDisabled =
      (this as unknown as { disabled?: boolean }).disabled === true ||
      this.hasAttribute('disabled');
    if (isDisabled || !this.isConnected) return;
    const previousActive = activeEl;
    focusCalls.push({ target: this, options: focusOptions });
    setActiveElement(this);
    if (
      previousActive &&
      previousActive !== this &&
      previousActive !== document.body
    ) {
      previousActive.dispatchEvent(new Event('blur'));
    }
  };

  window.HTMLElement.prototype.blur = function (this: HTMLElement) {
    if (activeEl === this) {
      setActiveElement(document.body);
      this.dispatchEvent(new Event('blur'));
    }
  };

  // Preserve EventTarget `this` binding for Svelte 5 delegated event listeners.
  const eventTargetProto = Object.getPrototypeOf(window.Node.prototype) as {
    addEventListener: (
      type: string,
      listener: EventListenerOrEventListenerObject | null,
      options?: boolean | AddEventListenerOptions,
    ) => void;
    removeEventListener: (
      type: string,
      listener: EventListenerOrEventListenerObject | null,
      options?: boolean | EventListenerOptions,
    ) => void;
  };
  const origAdd = eventTargetProto.addEventListener;
  const origRemove = eventTargetProto.removeEventListener;
  const listenerMap = new WeakMap<
    EventListener,
    WeakMap<object, EventListener>
  >();

  eventTargetProto.addEventListener = function (
    this: object,
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions,
  ) {
    if (typeof listener !== 'function') {
      return origAdd.call(this, type, listener, options);
    }
    let byTarget = listenerMap.get(listener);
    if (!byTarget) {
      byTarget = new WeakMap();
      listenerMap.set(listener, byTarget);
    }
    let wrapped = byTarget.get(this);
    if (!wrapped) {
      wrapped = listener.bind(this);
      byTarget.set(this, wrapped);
    }
    const capture =
      typeof options === 'object' ? Boolean(options?.capture) : options;
    return origAdd.call(this, type, wrapped, capture);
  };

  eventTargetProto.removeEventListener = function (
    this: object,
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | EventListenerOptions,
  ) {
    const wrapped =
      typeof listener === 'function'
        ? (listenerMap.get(listener)?.get(this) ?? listener)
        : listener;
    const capture =
      typeof options === 'object' ? Boolean(options?.capture) : options;
    return origRemove.call(this, type, wrapped, capture);
  };

  const computedStyleStub = (el: Element) => ({
    getPropertyValue: () => '',
    opacity: '1',
    transform: 'none',
    scrollMarginTop: scrollMargins.get(el) ?? '',
  });

  const matchMedia = vi.fn((query: string) => ({
    matches:
      query === '(prefers-reduced-motion: reduce)' ? reducedMotion : false,
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }));

  (
    window.Element.prototype as unknown as {
      animate?: () => {
        cancel: () => void;
        finish: () => void;
        onfinish: null | (() => void);
        finished: Promise<void>;
      };
      scrollIntoView?: (arg?: ScrollIntoViewOptions | boolean) => void;
    }
  ).animate = () => {
    const anim = {
      onfinish: null as null | (() => void),
      finished: Promise.resolve(),
      cancel() {},
      finish() {
        anim.onfinish?.();
      },
    };
    queueMicrotask(() => anim.onfinish?.());
    return anim;
  };

  (
    window.Element.prototype as unknown as {
      scrollIntoView: (arg?: ScrollIntoViewOptions | boolean) => void;
    }
  ).scrollIntoView = vi.fn(function (
    this: Element,
    arg?: ScrollIntoViewOptions | boolean,
  ) {
    scrollIntoViewCalls.push({ target: this, options: arg });
  });

  const cssPolyfill = {
    escape(value: string): string {
      return String(value)
        .replace(/([^a-zA-Z0-9_-])/gu, '\\$1')
        .replace(/^(-?\d)/u, '\\$1');
    },
  };

  type MockMainElement = Omit<
    HTMLElement,
    'scrollHeight' | 'clientHeight' | 'scrollTo'
  > & {
    scrollHeight: number;
    clientHeight: number;
    scrollTo: Mock<(...args: any[]) => any>;
  };

  function prepareMount(options?: {
    withMain?: boolean;
    prefersReducedMotion?: boolean;
    online?: boolean;
  }) {
    const withMain = options?.withMain !== false;
    reducedMotion = Boolean(options?.prefersReducedMotion);
    focusCalls = [];
    scrollIntoViewCalls = [];
    scrollMargins = new WeakMap<Element, string>();
    document.cookie = '';
    document.body.innerHTML = withMain
      ? '<main id="main-content"><div id="app"></div></main>'
      : '<div id="app"></div>';
    activeEl = document.body;

    const localStorageMock = createStorageMock();
    const sessionStorageMock = createStorageMock();
    const speechSynthesis = createSpeechSynthesisController();
    const locationUrl = new URL('http://localhost/articles/art-1');

    Object.assign(window, {
      localStorage: localStorageMock,
      sessionStorage: sessionStorageMock,
      matchMedia,
      getComputedStyle: computedStyleStub,
      speechSynthesis,
      SpeechSynthesisUtterance: MockSpeechSynthesisUtterance,
      CSS: cssPolyfill,
      location: locationUrl,
    });

    const mainEl = document.getElementById(
      'main-content',
    ) as MockMainElement | null;
    if (mainEl) {
      let currentScrollTop = 0;
      let currentScrollHeight = 2400;
      let currentClientHeight = 800;
      Object.defineProperties(mainEl, {
        scrollTop: {
          configurable: true,
          get: () => currentScrollTop,
          set: (val: number) => {
            currentScrollTop = val;
          },
        },
        scrollLeft: {
          configurable: true,
          writable: true,
          value: 0,
        },
        scrollHeight: {
          configurable: true,
          get: () => currentScrollHeight,
          set: (val: number) => {
            currentScrollHeight = val;
          },
        },
        clientHeight: {
          configurable: true,
          get: () => currentClientHeight,
          set: (val: number) => {
            currentClientHeight = val;
          },
        },
      });
      attachRect(mainEl, { top: 0, height: 800, bottom: 800 });
      mainEl.scrollTo = vi.fn((opts?: ScrollToOptions | number, y?: number) => {
        if (typeof opts === 'number') {
          currentScrollTop = y ?? 0;
        } else if (opts && typeof opts.top === 'number') {
          currentScrollTop = opts.top;
        }
      });
    }

    const domGlobals: Record<string, unknown> = {
      window,
      document,
      location: locationUrl,
      navigator: { onLine: options?.online !== false, userAgent: 'node' },
      localStorage: localStorageMock,
      sessionStorage: sessionStorageMock,
      Element: window.Element,
      HTMLElement: window.HTMLElement,
      HTMLDetailsElement: LinkedomDetailsElement,
      HTMLButtonElement: window.HTMLButtonElement ?? window.HTMLElement,
      HTMLHeadingElement: window.HTMLHeadingElement ?? window.HTMLElement,
      HTMLInputElement: window.HTMLInputElement ?? window.HTMLElement,
      HTMLMediaElement:
        (window as unknown as { HTMLMediaElement?: unknown })
          .HTMLMediaElement ?? class HTMLMediaElement {},
      SVGElement: window.SVGElement,
      Node: window.Node,
      Text: window.Text,
      Comment: window.Comment,
      DocumentFragment: window.DocumentFragment,
      Event,
      CustomEvent,
      KeyboardEvent: window.KeyboardEvent ?? Event,
      MouseEvent: window.MouseEvent ?? Event,
      MutationObserver: window.MutationObserver,
      SpeechSynthesisUtterance: MockSpeechSynthesisUtterance,
      CSS: cssPolyfill,
      getComputedStyle: computedStyleStub,
      requestAnimationFrame: (cb: FrameRequestCallback) =>
        setTimeout(() => cb(Date.now()), 0),
      cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) =>
        clearTimeout(id),
    };
    for (const [key, value] of Object.entries(domGlobals)) {
      Object.defineProperty(globalThis, key, {
        configurable: true,
        writable: true,
        value,
      });
    }

    const target = document.getElementById('app') as unknown as HTMLElement;

    return {
      window,
      document: document as unknown as Document,
      Event: Event as unknown as typeof globalThis.Event,
      MouseEvent: (window.MouseEvent ??
        Event) as unknown as typeof globalThis.MouseEvent,
      target,
      mainEl,
      localStorage: localStorageMock,
      speechSynthesis,
      focusCalls,
      scrollIntoViewCalls,
      setReducedMotion(next: boolean) {
        reducedMotion = next;
      },
      setScrollMarginTop(el: Element, value: string) {
        scrollMargins.set(el, value);
      },
      restore() {
        document.body.innerHTML = '';
        activeEl = document.body;
      },
    };
  }

  prepareMount();

  return {
    prepareMount,
    restoreAll() {
      for (const key of GLOBAL_DOM_KEYS) {
        const desc = savedDescriptors.get(key);
        if (desc) {
          Object.defineProperty(globalThis, key, desc);
        } else {
          Reflect.deleteProperty(globalThis, key);
        }
      }
    },
  };
}

describe('Reader +page.svelte deduplicated TTS controls and scroll helper parity', () => {
  let suiteDom: ReturnType<typeof createSuiteReaderDom>;
  const cleanupFns: Array<() => Promise<void> | void> = [];

  beforeAll(() => {
    suiteDom = createSuiteReaderDom();
  });

  afterEach(async () => {
    while (cleanupFns.length > 0) {
      const fn = cleanupFns.pop();
      await fn?.();
    }
    globalThis.__readerPageTestMocks = undefined;
  });

  afterAll(() => {
    suiteDom?.restoreAll();
    vi.unstubAllGlobals();
  });

  async function mountReaderPage(options?: {
    content?: string;
    summary?: string | null;
    title?: string;
    pageUrl?: string;
    pageDataOverrides?: Record<string, unknown>;
    articleOverrides?: Record<string, unknown>;
    withMain?: boolean;
    prefersReducedMotion?: boolean;
    storedReaderQueue?: string;
    online?: boolean;
    storedSpeechRate?: string;
    storedReadingProgress?: Record<
      string,
      { ratio: number; scrollTop: number; updatedAt: number }
    >;
    fetchImpl?: (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => Promise<Response>;
    openAddFeed?: (
      initialUrl?: string,
      options?: { autoPreview?: boolean },
    ) => void;
    shellFeeds?: ReturnType<ShellFeedStateContext['getFeeds']>;
  }) {
    const dom = suiteDom.prepareMount({
      withMain: options?.withMain,
      prefersReducedMotion: options?.prefersReducedMotion,
      online: options?.online,
    });
    cleanupFns.push(() => dom.restore());

    if (options?.storedReaderQueue) {
      sessionStorage.setItem(
        READER_QUEUE_STORAGE_KEY,
        options.storedReaderQueue,
      );
    }
    if (options?.storedSpeechRate !== undefined) {
      dom.localStorage.setItem(
        SPEECH_RATE_STORAGE_KEY,
        options.storedSpeechRate,
      );
    }
    if (options?.storedReadingProgress !== undefined) {
      dom.localStorage.setItem(
        'feed-me-maybe:reading-progress',
        JSON.stringify(options.storedReadingProgress),
      );
    }

    const pageUrl = createReactiveBox(
      new URL(options?.pageUrl ?? 'http://localhost/articles/art-1'),
    );
    globalThis.__readerPageTestMocks = {
      beforeNavigate: vi.fn(),
      goto: vi.fn().mockResolvedValue(undefined),
      invalidate: vi.fn().mockResolvedValue(undefined),
      refreshAll: vi.fn().mockResolvedValue(undefined),
      page: {
        get url() {
          return pageUrl.current;
        },
        data: {
          userId: 'admin',
          sessionId: 'test-session',
        },
      },
    };

    const fetchMock = vi.fn(
      options?.fetchImpl ?? (async () => Response.json({ ok: true })),
    );
    vi.stubGlobal('fetch', fetchMock);

    for (const existing of [...getToasts()]) {
      removeToast(existing.id);
    }

    let registeredViewHandler: {
      onShortcut?: (event: unknown) => boolean;
      onCloseMenu?: (menu: Element) => void;
      onEscape?: (event: KeyboardEvent) => boolean;
    } | null = null;
    const focusMainContent = vi.fn(() => {
      dom.mainEl?.focus();
    });

    const articleContent =
      options?.content !== undefined
        ? options.content
        : [
            '<h2 id="intro">Introduction</h2>',
            '<p>First spoken paragraph in the reader body.</p>',
            '<h2 id="deep-dive">Deep Dive</h2>',
            '<p>Second spoken paragraph with additional detail.</p>',
          ].join('');

    const reactiveState = createReactivePageProps({
      article: {
        id: 'art-1',
        url: 'https://example.com/posts/art-1',
        title: options?.title ?? 'Deduplicating Reader Controls',
        summary: options?.summary ?? null,
        content: articleContent,
        saved: false,
        read: false,
        thumbs_up: false,
        thumbs_down: false,
        hidden: false,
        explicitly_hidden: false,
        ...(options?.articleOverrides ?? {}),
      },
      neighbors: {
        previous: 'art-0',
        next: 'art-2',
      },
      ...(options?.pageDataOverrides ?? {}),
    });

    const context = new Map<unknown, unknown>([
      [
        SHORTCUT_SHELL_CONTEXT_KEY,
        {
          registerViewHandler(handler: typeof registeredViewHandler) {
            registeredViewHandler = handler;
            return () => {
              if (registeredViewHandler === handler) {
                registeredViewHandler = null;
              }
            };
          },
          focusMainContent,
        },
      ],
    ]);
    if (options?.openAddFeed) {
      context.set('openAddFeed', options.openAddFeed);
    }
    if (options?.shellFeeds) {
      context.set(SHELL_FEED_STATE_CONTEXT_KEY, {
        getFeeds: () => options.shellFeeds ?? [],
        getFeedCategories: () => [],
        getSavedSearches: () => [],
        getUserId: () => 'admin',
        getTotalFeeds: () => options.shellFeeds?.length ?? 0,
        getPausedFeeds: () => 0,
      } satisfies ShellFeedStateContext);
    }

    let unmounted = false;
    const instance = mount(Page, {
      target: dom.target,
      props: reactiveState.props as any,
      context,
    });
    const unmountPage = async () => {
      if (unmounted) return;
      unmounted = true;
      await unmount(instance);
    };
    cleanupFns.push(unmountPage);

    async function flushUi() {
      flushSync();
      for (let i = 0; i < 4; i++) {
        await tick();
        await Promise.resolve();
      }
      flushSync();
    }

    function dispatchPrimaryClick(el: Element) {
      const clickEvent = Object.assign(
        new dom.Event('click', { bubbles: true, cancelable: true }),
        {
          button: 0,
          metaKey: false,
          ctrlKey: false,
          shiftKey: false,
          altKey: false,
        },
      );
      el.dispatchEvent(clickEvent);
      return clickEvent;
    }

    function triggerShortcut(
      key: string,
      overrides: Partial<{ shiftKey: boolean; target: unknown }> = {},
    ) {
      const event = {
        key,
        shiftKey: false,
        altKey: false,
        ctrlKey: false,
        metaKey: false,
        isComposing: false,
        repeat: false,
        defaultPrevented: false,
        target: dom.document.activeElement ?? dom.document.body,
        preventDefault: vi.fn(),
        ...overrides,
      };
      const handled = registeredViewHandler?.onShortcut?.(event) ?? false;
      return { event, handled };
    }

    await flushUi();

    return {
      ...dom,
      fetchMock,
      flushUi,
      dispatchPrimaryClick,
      triggerShortcut,
      triggerEscape: (event: KeyboardEvent) =>
        registeredViewHandler?.onEscape?.(event) ?? false,
      setPageUrl(href: string) {
        const url = new URL(href, pageUrl.current);
        for (const [beforeNavigate] of globalThis.__readerPageTestMocks!
          .beforeNavigate.mock.calls) {
          beforeNavigate({ to: { url } });
        }
        pageUrl.current = url;
      },
      setPageData: reactiveState.setData,
      unmountPage,
      getToasts,
      focusMainContent,
    };
  }

  it('preserves exact idle and active TTS DOM, classes, SVGs, ARIA contracts, and handlers across floating and overflow toolbars', async () => {
    const { target, localStorage, speechSynthesis, flushUi } =
      await mountReaderPage();

    assertAllVisibleLabelsMatchAccessibleNames(target);

    const actionBar = target.querySelector('.reader-action-bar') as HTMLElement;
    expect(actionBar).not.toBeNull();
    expect(actionBar.classList.contains('reader-action-bar-tts')).toBe(false);
    expect(target.querySelector('.reader-tts-controls')).toBeNull();

    // Idle floating speaker trigger
    const idleReadAloudBtn = target.querySelector(
      '.reader-bar-primary button[aria-label="Read article aloud"]',
    ) as HTMLButtonElement | null;
    expect(idleReadAloudBtn).not.toBeNull();
    expect(idleReadAloudBtn?.classList.contains('reader-bar-btn')).toBe(true);
    expect(idleReadAloudBtn?.classList.contains('reader-bar-btn-active')).toBe(
      false,
    );
    expect(idleReadAloudBtn?.getAttribute('title')).toBe(
      'Listen to article (p)',
    );
    expect(idleReadAloudBtn?.hasAttribute('aria-pressed')).toBe(false);
    expect(idleReadAloudBtn?.hasAttribute('aria-disabled')).toBe(false);
    const idleSpeakerSvg = idleReadAloudBtn?.querySelector('svg');
    expect(idleSpeakerSvg?.getAttribute('width')).toBe('18');
    expect(idleSpeakerSvg?.getAttribute('height')).toBe('18');
    expect(idleSpeakerSvg?.getAttribute('fill')).toBe('none');
    expect(idleSpeakerSvg?.getAttribute('stroke-width')).toBe('2');
    expect(idleSpeakerSvg?.getAttribute('aria-hidden')).toBe('true');

    // Idle overflow #reader-more-actions Read aloud group
    const moreDetails = target.querySelector(
      'details.reader-bar-more[data-reader-more]',
    ) as HTMLDetailsElement;
    const moreSummary = moreDetails.querySelector('summary') as HTMLElement;
    const overflowGroup = target.querySelector(
      '#reader-more-actions [role="group"][aria-label="Read aloud controls"]',
    ) as HTMLElement;
    expect(overflowGroup).not.toBeNull();

    const overflowListenBtn = overflowGroup.querySelector(
      'button[aria-label="Listen to article"]',
    ) as HTMLButtonElement;
    expect(overflowListenBtn.hasAttribute('aria-pressed')).toBe(false);
    expect(overflowListenBtn.hasAttribute('disabled')).toBe(false);
    expect(overflowListenBtn.hasAttribute('aria-disabled')).toBe(false);
    expect(overflowListenBtn.getAttribute('title')).toBe(
      'Listen to article (p)',
    );
    expect(overflowListenBtn.querySelector('span.ml-1\\.5')?.textContent).toBe(
      'Listen',
    );
    const overflowIdleSvg = overflowListenBtn.querySelector('svg');
    expect(overflowIdleSvg?.getAttribute('width')).toBe('16');
    expect(overflowIdleSvg?.getAttribute('height')).toBe('16');
    expect(overflowIdleSvg?.getAttribute('fill')).toBe('none');

    // Pause/Resume, Stop, and skip row are hidden while idle; rate controls remain available
    expect(
      overflowGroup.querySelector('button[aria-label="Pause reading aloud"]'),
    ).toBeNull();
    expect(
      overflowGroup.querySelector('button[aria-label="Stop reading aloud"]'),
    ).toBeNull();
    expect(
      overflowGroup.querySelector('button[aria-label="Previous spoken block"]'),
    ).toBeNull();

    const slowerBtn = overflowGroup.querySelector(
      'button[aria-label="Slower speech speed"]',
    ) as HTMLButtonElement;
    const fasterBtn = overflowGroup.querySelector(
      'button[aria-label="Faster speech speed"]',
    ) as HTMLButtonElement;
    const overflowStatus = overflowGroup.querySelector(
      '[role="status"][aria-live="polite"]',
    ) as HTMLElement;
    expect(slowerBtn.hasAttribute('aria-pressed')).toBe(false);
    expect(slowerBtn.getAttribute('aria-disabled')).toBe('false');
    expect(slowerBtn.querySelector('svg')?.getAttribute('width')).toBe('14');
    expect(slowerBtn.querySelector('svg')?.getAttribute('stroke-width')).toBe(
      '2',
    );
    expect(slowerBtn.querySelector('span.ml-1')?.textContent).toBe('Slower');
    expect(fasterBtn.hasAttribute('aria-pressed')).toBe(false);
    expect(fasterBtn.getAttribute('aria-disabled')).toBe('false');
    expect(fasterBtn.querySelector('svg')?.getAttribute('stroke-width')).toBe(
      '2',
    );
    expect(fasterBtn.querySelector('span.ml-1')?.textContent).toBe('Faster');
    expect(overflowStatus.hasAttribute('title')).toBe(false);
    expect(overflowStatus.querySelector('.sr-only')?.textContent?.trim()).toBe(
      'Speech speed',
    );
    expect(overflowStatus.textContent?.trim()).toMatch(/^Speech speed\s*1x$/);

    // Open overflow menu and start speech via plain Listen button -> closes menu via closeReaderMore
    moreDetails.open = true;
    moreDetails.dispatchEvent(new Event('toggle'));
    await flushUi();
    expect(moreDetails.open).toBe(true);
    expect(moreSummary.getAttribute('aria-expanded')).toBe('true');

    overflowListenBtn.click();
    await flushUi();

    expect(moreDetails.open).toBe(false);
    expect(moreSummary.getAttribute('aria-expanded')).toBe('false');
    expect(speechSynthesis.speak).toHaveBeenCalledTimes(1);
    expect(speechSynthesis.utterances[0]?.text).toBe(
      'Deduplicating Reader Controls',
    );

    // Active speaking state across both toolbars (5 speech blocks: title + 2 headings + 2 paragraphs)
    expect(actionBar.classList.contains('reader-action-bar-tts')).toBe(true);
    expect(
      target.querySelector(
        '.reader-bar-primary button[aria-label="Read article aloud"]',
      ),
    ).toBeNull();

    const floatingTts = target.querySelector(
      '.reader-tts-controls[role="group"][aria-label="Speech playback controls"]',
    ) as HTMLElement;
    expect(floatingTts).not.toBeNull();
    expect(
      floatingTts.querySelector('.reader-bar-divider[aria-hidden="true"]'),
    ).not.toBeNull();

    const floatingButtons = Array.from(floatingTts.querySelectorAll('button'));
    expect(floatingButtons.map((b) => b.getAttribute('aria-label'))).toEqual([
      'Previous spoken block',
      'Pause reading aloud',
      'Next spoken block',
      'Stop reading aloud',
      'Jump to spoken block (1 of 5)',
      'Decrease speech speed',
      'Increase speech speed',
    ]);
    for (const btn of floatingButtons) {
      expect(btn.hasAttribute('aria-pressed')).toBe(false);
      expect(btn.hasAttribute('disabled')).toBe(false);
    }

    const [
      floatPrev,
      floatPlayPause,
      floatNext,
      floatStop,
      floatJump,
      floatRateDown,
      floatRateUp,
    ] = floatingButtons as HTMLButtonElement[];
    expect(floatPrev.getAttribute('aria-disabled')).toBe('true');
    expect(floatNext.getAttribute('aria-disabled')).toBe('false');
    expect(floatPlayPause.hasAttribute('aria-disabled')).toBe(false);
    expect(floatStop.hasAttribute('aria-disabled')).toBe(false);
    expect(floatJump.hasAttribute('aria-disabled')).toBe(false);
    expect(floatPlayPause.classList.contains('reader-bar-btn')).toBe(true);
    expect(floatPlayPause.classList.contains('reader-bar-btn-active')).toBe(
      true,
    );
    expect(floatPlayPause.querySelector('svg')?.getAttribute('width')).toBe(
      '16',
    );
    expect(floatPlayPause.querySelectorAll('rect')).toHaveLength(2);
    expect(floatPlayPause.querySelector('svg')?.hasAttribute('stroke')).toBe(
      false,
    );
    expect(floatStop.querySelector('svg')?.getAttribute('width')).toBe('15');
    expect(floatStop.querySelector('svg')?.hasAttribute('stroke')).toBe(false);
    expect(floatJump.querySelector('svg')?.getAttribute('width')).toBe('16');
    expect(
      floatRateDown.querySelector('svg')?.getAttribute('stroke-width'),
    ).toBe('2.5');
    expect(floatRateUp.querySelector('svg')?.getAttribute('stroke-width')).toBe(
      '2.5',
    );

    const floatStatus = floatingTts.querySelector(
      'span.reader-tts-rate[role="status"][aria-live="polite"]',
    ) as HTMLElement;
    expect(floatStatus.getAttribute('title')).toBe('Speech speed: 1x');
    expect(floatStatus.querySelector('.sr-only')?.textContent?.trim()).toBe(
      'Speech speed',
    );
    expect(floatStatus.textContent?.trim()).toMatch(/^Speech speed\s*1x$/);

    // Overflow active controls parity: Listen unmounts; Pause/Resume + Stop render as plain action buttons
    expect(
      overflowGroup.querySelector('button[aria-label="Listen to article"]'),
    ).toBeNull();

    const overflowPlayPause = overflowGroup.querySelector(
      'button[aria-label="Pause reading aloud"]',
    ) as HTMLButtonElement;
    const overflowStop = overflowGroup.querySelector(
      'button[aria-label="Stop reading aloud"]',
    ) as HTMLButtonElement;
    expect(overflowPlayPause).not.toBeNull();
    expect(overflowPlayPause.hasAttribute('aria-pressed')).toBe(false);
    expect(overflowPlayPause.hasAttribute('aria-disabled')).toBe(false);
    expect(overflowPlayPause.classList.contains('action-btn')).toBe(true);
    expect(overflowPlayPause.className).not.toContain('!text-primary-300');
    expect(overflowPlayPause.querySelector('svg')?.getAttribute('width')).toBe(
      '15',
    );
    expect(overflowPlayPause.querySelector('span.ml-1\\.5')?.textContent).toBe(
      'Pause',
    );
    expect(overflowStop).not.toBeNull();
    expect(overflowStop.hasAttribute('aria-pressed')).toBe(false);
    expect(overflowStop.hasAttribute('aria-disabled')).toBe(false);
    expect(overflowStop.getAttribute('title')).toBe(
      'Stop reading aloud (Shift+P)',
    );
    expect(overflowStop.querySelector('span.ml-1\\.5')?.textContent).toBe(
      'Stop',
    );

    const overflowPrev = overflowGroup.querySelector(
      'button[aria-label="Previous spoken block"]',
    ) as HTMLButtonElement;
    const overflowNext = overflowGroup.querySelector(
      'button[aria-label="Next spoken block"]',
    ) as HTMLButtonElement;
    const overflowJump = overflowGroup.querySelector(
      'button[aria-label="Jump (1/5) to spoken block"]',
    ) as HTMLButtonElement;
    expect(overflowPrev.hasAttribute('disabled')).toBe(false);
    expect(overflowPrev.getAttribute('aria-disabled')).toBe('true');
    expect(overflowPrev.querySelector('svg')).toBeNull();
    expect(overflowPrev.querySelector('span')?.textContent).toBe('Previous');
    expect(overflowNext.hasAttribute('disabled')).toBe(false);
    expect(overflowNext.getAttribute('aria-disabled')).toBe('false');
    expect(overflowNext.querySelector('svg')).toBeNull();
    expect(overflowNext.querySelector('span')?.textContent).toBe('Next');
    expect(overflowJump.hasAttribute('aria-disabled')).toBe(false);
    expect(overflowJump.querySelector('svg')).toBeNull();
    expect(overflowJump.querySelector('span')?.textContent).toBe('Jump (1/5)');

    assertAllVisibleLabelsMatchAccessibleNames(target);

    // Pause and Resume transitions sync both toolbars
    floatPlayPause.click();
    await flushUi();
    expect(speechSynthesis.pause).toHaveBeenCalledTimes(1);
    expect(floatPlayPause.getAttribute('aria-label')).toBe(
      'Resume reading aloud',
    );
    expect(floatPlayPause.querySelector('polygon')).not.toBeNull();
    expect(overflowPlayPause.getAttribute('aria-label')).toBe(
      'Resume reading aloud',
    );
    expect(overflowPlayPause.querySelector('span.ml-1\\.5')?.textContent).toBe(
      'Resume',
    );
    assertAllVisibleLabelsMatchAccessibleNames(target);

    overflowPlayPause.click();
    await flushUi();
    expect(floatPlayPause.getAttribute('aria-label')).toBe(
      'Pause reading aloud',
    );
    expect(overflowPlayPause.querySelector('span.ml-1\\.5')?.textContent).toBe(
      'Pause',
    );

    // Skip bounds across blocks 1..5
    for (let step = 0; step < 4; step++) {
      floatNext.click();
      await flushUi();
    }
    expect(floatPrev.getAttribute('aria-disabled')).toBe('false');
    expect(overflowPrev.getAttribute('aria-disabled')).toBe('false');
    expect(floatNext.getAttribute('aria-disabled')).toBe('true');
    expect(overflowNext.getAttribute('aria-disabled')).toBe('true');
    expect(floatJump.getAttribute('aria-label')).toBe(
      'Jump to spoken block (5 of 5)',
    );
    expect(
      overflowGroup
        .querySelector('button[aria-label="Jump (5/5) to spoken block"]')
        ?.textContent?.trim(),
    ).toBe('Jump (5/5)');

    // Overflow Jump closes #reader-more-actions
    moreDetails.open = true;
    moreDetails.dispatchEvent(new Event('toggle'));
    await flushUi();
    const jump5Btn = overflowGroup.querySelector(
      'button[aria-label="Jump (5/5) to spoken block"]',
    ) as HTMLButtonElement;
    jump5Btn.click();
    await flushUi();
    expect(moreDetails.open).toBe(false);

    // Rate bounds: step down to 0.75x and up to 2x
    slowerBtn.click();
    await flushUi();
    expect(floatRateDown.getAttribute('aria-disabled')).toBe('true');
    expect(slowerBtn.getAttribute('aria-disabled')).toBe('true');
    expect(floatStatus.getAttribute('title')).toBe('Speech speed: 0.75x');
    expect(overflowStatus.textContent?.trim()).toMatch(
      /^Speech speed\s*0\.75x$/,
    );
    expect(localStorage.getItem(SPEECH_RATE_STORAGE_KEY)).toBe('0.75');

    for (let i = 0; i < 5; i++) {
      floatRateUp.click();
      await flushUi();
    }
    expect(floatRateUp.getAttribute('aria-disabled')).toBe('true');
    expect(fasterBtn.getAttribute('aria-disabled')).toBe('true');
    expect(floatStatus.getAttribute('title')).toBe('Speech speed: 2x');
    expect(overflowStatus.textContent?.trim()).toMatch(/^Speech speed\s*2x$/);
    expect(localStorage.getItem(SPEECH_RATE_STORAGE_KEY)).toBe('2');

    // Stop speech returns both toolbars to idle
    floatStop.click();
    await flushUi();
    expect(actionBar.classList.contains('reader-action-bar-tts')).toBe(false);
    expect(target.querySelector('.reader-tts-controls')).toBeNull();
    expect(
      overflowGroup.querySelector('button[aria-label="Listen to article"]'),
    ).not.toBeNull();
    expect(
      overflowGroup.querySelector('button[aria-label="Stop reading aloud"]'),
    ).toBeNull();
    expect(
      target.querySelector(
        '.reader-bar-primary button[aria-label="Read article aloud"]',
      ),
    ).not.toBeNull();
  });

  it('expands closed <details>, checks comfort bands, clamps to maxScroll, and honors reduced motion when scrolling spoken blocks', async () => {
    const { target, mainEl, setReducedMotion, flushUi } = await mountReaderPage(
      {
        content: [
          '<p id="p-comfort">Paragraph already inside comfort band.</p>',
          '<details id="speech-details"><summary>Hidden transcript</summary><p id="p-hidden">Paragraph nested inside closed details near bottom.</p></details>',
        ].join(''),
      },
    );

    expect(mainEl).not.toBeNull();
    mainEl!.scrollTop = 200;
    mainEl!.scrollHeight = 1500;
    mainEl!.clientHeight = 800; // maxScroll = 700
    attachRect(mainEl!, { top: 0, height: 800, bottom: 800 });

    const titleEl = target.querySelector('h1') as HTMLElement;
    const comfortP = target.querySelector(
      '#user-content-p-comfort',
    ) as HTMLElement;
    const speechDetails = target.querySelector(
      '#user-content-speech-details',
    ) as HTMLDetailsElement;
    const hiddenP = target.querySelector(
      '#user-content-p-hidden',
    ) as HTMLElement;
    const moreDetails = target.querySelector(
      'details.reader-bar-more[data-reader-more]',
    ) as HTMLDetailsElement;

    // Start near top so index 0 (title) is selected; place title inside comfort band [72, 684]
    mainEl!.scrollTop = 0;
    attachRect(titleEl, { top: 120, bottom: 170 });
    attachRect(comfortP, { top: 240, bottom: 320 });

    let detailsWasOpenBeforeMeasure = false;
    attachRect(hiddenP, { top: 960, bottom: 1020 }, () => {
      detailsWasOpenBeforeMeasure = speechDetails.open;
    });

    expect(speechDetails.open).toBe(false);
    mainEl!.scrollTo.mockClear();

    const startBtn = target.querySelector(
      'button[aria-label="Read article aloud"]',
    ) as HTMLButtonElement;
    startBtn.click();
    await flushUi();

    // Title is within [72, 684], so normal highlight skips scrolling
    expect(mainEl!.scrollTo).not.toHaveBeenCalled();

    // Clicking Jump to spoken block sets force=true and scrolls even inside comfort band:
    // targetOffset = Math.max(72, Math.min(160, Math.round(800 * 0.28))) = 160 -> clamped at 0
    const jumpBtn = target.querySelector(
      '.reader-tts-controls button[aria-label^="Jump to spoken block"]',
    ) as HTMLButtonElement;
    jumpBtn.click();
    await flushUi();
    expect(mainEl!.scrollTo).toHaveBeenLastCalledWith({
      top: 0,
      behavior: 'smooth',
    });

    // Advance to block 1 (comfortP, within comfort band) -> no scroll
    mainEl!.scrollTo.mockClear();
    const nextBtn = target.querySelector(
      '.reader-tts-controls button[aria-label="Next spoken block"]',
    ) as HTMLButtonElement;
    nextBtn.click();
    await flushUi();
    expect(mainEl!.scrollTo).not.toHaveBeenCalled();

    // Advance past summary ("Hidden transcript") to hiddenP inside closed <details> with reduced motion:
    // main.scrollTop = 300; targetRect.top = 960; offset = 160 -> unclamped 1100 -> clamped to maxScroll = 700
    mainEl!.scrollTop = 300;
    setReducedMotion(true);
    nextBtn.click(); // summary block inside <details>
    await flushUi();
    nextBtn.click(); // hiddenP inside <details>
    await flushUi();

    expect(speechDetails.open).toBe(true);
    expect(detailsWasOpenBeforeMeasure).toBe(true);
    expect(moreDetails.open).toBe(false);
    expect(mainEl!.scrollTo).toHaveBeenLastCalledWith({
      top: 700,
      behavior: 'auto',
    });
  });

  it('expands closed <details>, applies scrollMarginTop, records return pill, updates activeHeadingId, and focuses targets on anchor clicks', async () => {
    const {
      target,
      mainEl,
      focusCalls,
      setReducedMotion,
      setScrollMarginTop,
      flushUi,
      dispatchPrimaryClick,
    } = await mountReaderPage({
      content: [
        '<h2 id="overview">Overview</h2>',
        '<p>Jump to <a id="inline-anchor-link" href="#deep-section">Deep Section</a>.</p>',
        '<details id="anchor-details"><summary>Expand section</summary><h2 id="deep-section">Deep Section</h2></details>',
      ].join(''),
    });

    expect(mainEl).not.toBeNull();
    mainEl!.scrollTop = 100;
    mainEl!.scrollHeight = 800;
    mainEl!.clientHeight = 800; // maxScroll = 0 -> clampToMax: 'when-positive' leaves nextTop unclamped
    attachRect(mainEl!, { top: 0, height: 800, bottom: 800 });

    const anchorDetails = target.querySelector(
      '#user-content-anchor-details',
    ) as HTMLDetailsElement;
    const deepHeading = target.querySelector(
      '#user-content-deep-section',
    ) as HTMLElement;
    setScrollMarginTop(deepHeading, '64px');

    let detailsOpenWhenMeasured = false;
    attachRect(deepHeading, { top: 620, bottom: 660 }, () => {
      detailsOpenWhenMeasured = anchorDetails.open;
    });

    mainEl!.scrollTo.mockClear();
    focusCalls.length = 0;

    const inlineLink = target.querySelector(
      '#user-content-inline-anchor-link',
    ) as HTMLAnchorElement;
    dispatchPrimaryClick(inlineLink);
    await flushUi();

    // 100 + (620 - 0) - 64 = 656, and return pill appears
    expect(anchorDetails.open).toBe(true);
    expect(detailsOpenWhenMeasured).toBe(true);
    expect(mainEl!.scrollTo).toHaveBeenCalledWith({
      top: 656,
      behavior: 'smooth',
    });
    expect(target.querySelector('[data-reader-return-pill]')).not.toBeNull();
    expect(deepHeading.getAttribute('tabindex')).toBe('-1');
    expect(focusCalls[focusCalls.length - 1]).toEqual({
      target: deepHeading,
      options: { preventScroll: true },
    });

    // Expand inline Table of contents (collapsed by default) to inspect active heading link
    const outlineToggleBtn = target.querySelector(
      'nav[aria-label="Table of contents"] button[aria-controls="reader-outline-list"]',
    ) as HTMLButtonElement;
    expect(outlineToggleBtn).not.toBeNull();
    outlineToggleBtn.click();
    await flushUi();

    const activeTocLink = target.querySelector(
      'nav[aria-label="Table of contents"] a[href="#user-content-deep-section"]',
    );
    expect(activeTocLink?.getAttribute('aria-current')).toBe('location');

    // Outline link click with positive maxScroll (1200 - 800 = 400), default 40px scrollMarginTop, and reduced motion
    const overviewHeading = target.querySelector(
      '#user-content-overview',
    ) as HTMLElement;
    overviewHeading.setAttribute('tabindex', '0');
    attachRect(overviewHeading, { top: 180, bottom: 220 });
    mainEl!.scrollHeight = 1200;
    mainEl!.scrollTop = 50;
    setReducedMotion(true);
    mainEl!.scrollTo.mockClear();

    const overviewTocLink = target.querySelector(
      'nav[aria-label="Table of contents"] a[href="#user-content-overview"]',
    ) as HTMLAnchorElement;
    dispatchPrimaryClick(overviewTocLink);
    await flushUi();

    // 50 + (180 - 0) - 40 = 190, preserving existing tabindex="0"
    expect(mainEl!.scrollTo).toHaveBeenCalledWith({
      top: 190,
      behavior: 'auto',
    });
    expect(overviewHeading.getAttribute('tabindex')).toBe('0');
    expect(overviewTocLink.getAttribute('aria-current')).toBe('location');
  });

  it('falls back to scrollIntoView with center/start block alignment when #main-content is absent', async () => {
    const {
      target,
      scrollIntoViewCalls,
      setReducedMotion,
      flushUi,
      dispatchPrimaryClick,
    } = await mountReaderPage({
      withMain: false,
      prefersReducedMotion: true,
      content: [
        '<h2 id="fallback-sec">Fallback Section</h2>',
        '<p>Paragraph with <a id="fallback-link" href="#fallback-sec">section link</a>.</p>',
      ].join(''),
    });

    scrollIntoViewCalls.length = 0;

    // Speech start without #main-content -> scrollIntoView({ behavior: 'auto', block: 'center' })
    const startBtn = target.querySelector(
      'button[aria-label="Read article aloud"]',
    ) as HTMLButtonElement;
    startBtn.click();
    await flushUi();

    const titleEl = target.querySelector('h1') as HTMLElement;
    expect(scrollIntoViewCalls).toContainEqual({
      target: titleEl,
      options: { behavior: 'auto', block: 'center' },
    });

    // Anchor click without #main-content and standard motion -> scrollIntoView({ behavior: 'smooth', block: 'start' })
    setReducedMotion(false);
    scrollIntoViewCalls.length = 0;
    const fallbackHeading = target.querySelector(
      '#user-content-fallback-sec',
    ) as HTMLElement;
    const fallbackLink = target.querySelector(
      '#user-content-fallback-link',
    ) as HTMLAnchorElement;
    dispatchPrimaryClick(fallbackLink);
    await flushUi();

    expect(scrollIntoViewCalls).toContainEqual({
      target: fallbackHeading,
      options: { behavior: 'smooth', block: 'start' },
    });
  });

  it('resolves empty <a name> anchors to visible heading targets while honoring target scrollMarginTop fallback and native link focusability', async () => {
    const {
      target,
      mainEl,
      focusCalls,
      setScrollMarginTop,
      flushUi,
      dispatchPrimaryClick,
    } = await mountReaderPage({
      content: [
        '<h2 id="intro">Introduction</h2>',
        '<p><a id="fnref-1" href="#legacy-anchor">[1]</a></p>',
        '<details id="legacy-details"><summary>Archived Notes</summary><a name="legacy-anchor"></a><h2 id="legacy-heading">Legacy Heading</h2><p><a href="#fnref-1">Back to ref</a></p></details>',
      ].join(''),
    });

    expect(mainEl).not.toBeNull();
    mainEl!.scrollTop = 80;
    attachRect(mainEl!, { top: 0, height: 800, bottom: 800 });

    const legacyDetails = target.querySelector(
      '#user-content-legacy-details',
    ) as HTMLDetailsElement;
    const legacyAnchor = target.querySelector(
      '#user-content-legacy-anchor',
    ) as HTMLElement;
    const legacyHeading = target.querySelector(
      '#user-content-legacy-heading',
    ) as HTMLElement;
    const fnRefLink = target.querySelector(
      '#user-content-fnref-1',
    ) as HTMLAnchorElement;
    const backLink = legacyDetails.querySelector(
      'a[href="#user-content-fnref-1"]',
    ) as HTMLAnchorElement;

    // Set scrollMarginTop only on the raw anchor target to verify fallback when focusEl !== targetEl
    setScrollMarginTop(legacyAnchor, '52px');
    attachRect(legacyHeading, { top: 500, bottom: 540 });
    attachRect(fnRefLink, { top: 160, bottom: 184 });

    mainEl!.scrollTo.mockClear();
    focusCalls.length = 0;

    dispatchPrimaryClick(fnRefLink);
    await flushUi();

    // 80 + (500 - 0) - 52 = 528; activeHeadingId syncs to resolved focusEl.id
    expect(legacyDetails.open).toBe(true);
    expect(mainEl!.scrollTo).toHaveBeenCalledWith({
      top: 528,
      behavior: 'smooth',
    });
    expect(legacyHeading.getAttribute('tabindex')).toBe('-1');
    expect(focusCalls[focusCalls.length - 1]).toEqual({
      target: legacyHeading,
      options: { preventScroll: true },
    });

    const outlineToggleBtn = target.querySelector(
      'nav[aria-label="Table of contents"] button[aria-controls="reader-outline-list"]',
    ) as HTMLButtonElement;
    outlineToggleBtn.click();
    await flushUi();

    const legacyTocLink = target.querySelector(
      'nav[aria-label="Table of contents"] a[href="#user-content-legacy-heading"]',
    );
    expect(legacyTocLink?.getAttribute('aria-current')).toBe('location');

    // Clicking back to natively focusable <a href> preserves native focus without adding tabindex="-1"
    mainEl!.scrollTo.mockClear();
    focusCalls.length = 0;
    dispatchPrimaryClick(backLink);
    await flushUi();

    expect(fnRefLink.hasAttribute('tabindex')).toBe(false);
    expect(focusCalls[focusCalls.length - 1]).toEqual({
      target: fnRefLink,
      options: { preventScroll: true },
    });
  });

  it('hands off focus across speech start, stop, natural end, error, open overflow menu, shortcuts, and article transitions without stealing unrelated focus', async () => {
    const {
      target,
      document,
      mainEl,
      speechSynthesis,
      flushUi,
      triggerShortcut,
      setPageData,
      unmountPage,
    } = await mountReaderPage({
      content: '<p id="only-p">Single spoken paragraph.</p>',
    });

    // 1. Activating floating Read article aloud hands focus to Pause reading aloud
    const readAloudBtn = target.querySelector(
      '.reader-bar-primary button[aria-label="Read article aloud"]',
    ) as HTMLButtonElement;
    readAloudBtn.focus();
    expect(document.activeElement).toBe(readAloudBtn);

    readAloudBtn.click();
    await flushUi();

    const floatPauseBtn = target.querySelector(
      '.reader-tts-controls button[aria-label="Pause reading aloud"]',
    ) as HTMLButtonElement;
    expect(floatPauseBtn).not.toBeNull();
    expect(document.activeElement).toBe(floatPauseBtn);

    // 2. Activating floating Stop reading aloud restores focus to Read article aloud
    const floatStopBtn = target.querySelector(
      '.reader-tts-controls button[aria-label="Stop reading aloud"]',
    ) as HTMLButtonElement;
    floatStopBtn.focus();
    floatStopBtn.click();
    await flushUi();

    const restoredReadAloud = target.querySelector(
      '.reader-bar-primary button[aria-label="Read article aloud"]',
    ) as HTMLButtonElement;
    expect(document.activeElement).toBe(restoredReadAloud);

    // 3. Natural utterance completion while Pause holds focus restores focus to Read article aloud
    restoredReadAloud.focus();
    restoredReadAloud.click();
    await flushUi();
    // Advance from block 0 (title) to block 1 (paragraph) and let it finish naturally
    const firstUtterance =
      speechSynthesis.utterances[speechSynthesis.utterances.length - 1]!;
    firstUtterance.onend?.();
    await flushUi();
    const finalUtterance =
      speechSynthesis.utterances[speechSynthesis.utterances.length - 1]!;
    const activePause = target.querySelector(
      '.reader-tts-controls button[aria-label="Pause reading aloud"]',
    ) as HTMLButtonElement;
    activePause.focus();
    finalUtterance.onend?.();
    await flushUi();

    const afterEndReadAloud = target.querySelector(
      '.reader-bar-primary button[aria-label="Read article aloud"]',
    ) as HTMLButtonElement;
    expect(document.activeElement).toBe(afterEndReadAloud);

    // 4. Open overflow menu: starting via Listen or stopping via Stop closes menu and focuses <summary>;
    //    if playback ends while #reader-more-actions remains open, focus lands on overflow Listen
    const moreDetails = target.querySelector(
      'details.reader-bar-more[data-reader-more]',
    ) as HTMLDetailsElement;
    const moreSummary = moreDetails.querySelector(
      'summary[aria-label="More reader actions"]',
    ) as HTMLElement;
    moreDetails.open = true;
    moreDetails.dispatchEvent(new Event('toggle'));
    await flushUi();

    const moreListenBtn = target.querySelector(
      '#reader-more-actions button[aria-label="Listen to article"]',
    ) as HTMLButtonElement;
    moreListenBtn.focus();
    moreListenBtn.click();
    await flushUi();

    expect(moreDetails.open).toBe(false);
    expect(document.activeElement).toBe(moreSummary);

    // Reopen overflow menu while speaking: clicking Stop closes menu and focuses <summary>
    moreDetails.open = true;
    moreDetails.dispatchEvent(new Event('toggle'));
    await flushUi();

    const moreStopBtn = target.querySelector(
      '#reader-more-actions button[aria-label="Stop reading aloud"]',
    ) as HTMLButtonElement;
    moreStopBtn.focus();
    moreStopBtn.click();
    await flushUi();

    expect(moreDetails.open).toBe(false);
    expect(document.activeElement).toBe(moreSummary);

    // Restart speech, reopen overflow menu, focus Stop, and end playback while menu stays open -> focus lands on overflow Listen
    const restartFromToolbar = target.querySelector(
      '.reader-bar-primary button[aria-label="Read article aloud"]',
    ) as HTMLButtonElement;
    restartFromToolbar.click();
    await flushUi();

    moreDetails.open = true;
    moreDetails.dispatchEvent(new Event('toggle'));
    await flushUi();

    const openMenuStopBtn = target.querySelector(
      '#reader-more-actions button[aria-label="Stop reading aloud"]',
    ) as HTMLButtonElement;
    openMenuStopBtn.focus();
    speechSynthesis.utterances[
      speechSynthesis.utterances.length - 1
    ]?.onerror?.({ error: 'synthesis-failed' });
    await flushUi();

    expect(moreDetails.open).toBe(true);
    const restoredMoreListen = target.querySelector(
      '#reader-more-actions button[aria-label="Listen to article"]',
    ) as HTMLButtonElement;
    expect(document.activeElement).toBe(restoredMoreListen);

    // Close menu and verify keyboard shortcuts (p / Shift+P) from #main-content leave focus untouched
    moreDetails.open = false;
    moreDetails.dispatchEvent(new Event('toggle'));
    await flushUi();

    mainEl!.setAttribute('tabindex', '-1');
    mainEl!.focus();
    expect(document.activeElement).toBe(mainEl);

    expect(triggerShortcut('p').handled).toBe(true);
    await flushUi();
    expect(document.activeElement).toBe(mainEl);

    expect(triggerShortcut('P', { shiftKey: true }).handled).toBe(true);
    await flushUi();
    expect(document.activeElement).toBe(mainEl);

    // 5. Async utterance.onerror while focus is on Pause restores focus to Read article aloud,
    //    whereas immediate synchronous onerror inside speak() keeps focus on originating trigger
    const triggerForError = target.querySelector(
      '.reader-bar-primary button[aria-label="Read article aloud"]',
    ) as HTMLButtonElement;
    triggerForError.focus();
    triggerForError.click();
    await flushUi();
    const pauseBeforeAsyncErr = target.querySelector(
      '.reader-tts-controls button[aria-label="Pause reading aloud"]',
    ) as HTMLButtonElement;
    expect(document.activeElement).toBe(pauseBeforeAsyncErr);

    const errUtterance =
      speechSynthesis.utterances[speechSynthesis.utterances.length - 1]!;
    errUtterance.onerror?.({ error: 'synthesis-failed' });
    await flushUi();

    const afterAsyncErrBtn = target.querySelector(
      '.reader-bar-primary button[aria-label="Read article aloud"]',
    ) as HTMLButtonElement;
    expect(document.activeElement).toBe(afterAsyncErrBtn);

    // Immediate synchronous onerror during speak()
    speechSynthesis.speak.mockImplementationOnce(
      (utterance: MockSpeechSynthesisUtterance) => {
        speechSynthesis.utterances.push(utterance);
        utterance.onerror?.({ error: 'audio-busy' });
      },
    );
    afterAsyncErrBtn.focus();
    afterAsyncErrBtn.click();
    await flushUi();
    const keptTriggerBtn = target.querySelector(
      '.reader-bar-primary button[aria-label="Read article aloud"]',
    ) as HTMLButtonElement;
    expect(document.activeElement).toBe(keptTriggerBtn);

    // 6. Navigating to another article or unmounting cancels speech with restoreFocus: false (does not steal focus from Save button)
    keptTriggerBtn.click();
    await flushUi();
    const saveBtn = target.querySelector(
      'button[aria-label="Save article"]',
    ) as HTMLButtonElement;
    saveBtn.focus();
    expect(document.activeElement).toBe(saveBtn);

    setPageData({
      article: {
        id: 'art-2',
        url: 'https://example.com/posts/art-2',
        title: 'Second Reader Story',
        content: '<p>Updated body paragraph.</p>',
        saved: false,
        read: false,
        thumbs_up: false,
        thumbs_down: false,
        hidden: false,
        explicitly_hidden: false,
      },
      neighbors: { previous: 'art-1', next: null },
    });
    await flushUi();

    expect(target.querySelector('.reader-tts-controls')).toBeNull();
    expect(document.activeElement).toBe(saveBtn);

    await unmountPage();
  });

  it('maintains aria-current="step", token-safe aria-describedby, paused live status, and temporary tabindex="-1" on Jump across layouts', async () => {
    const { target, document, flushUi } = await mountReaderPage({
      content: [
        '<p id="p-annotated" aria-describedby="author-note">Annotated first paragraph with important context.</p>',
        '<p id="p-second">Second paragraph for skip verification.</p>',
      ].join(''),
    });

    const titleEl = target.querySelector('h1') as HTMLElement;
    const annotatedP = target.querySelector(
      '#user-content-p-annotated',
    ) as HTMLElement;
    annotatedP.setAttribute('aria-describedby', 'author-note');

    const descEl = target.querySelector(
      `#${READER_SPEECH_DESCRIPTION_ID}`,
    ) as HTMLElement;
    const statusEl = target.querySelector('#reader-tts-status') as HTMLElement;
    expect(descEl.textContent).toBe('');
    expect(statusEl.textContent).toBe('');

    // Start speech at block 0 (title, total 3 blocks)
    const startBtn = target.querySelector(
      '.reader-bar-primary button[aria-label="Read article aloud"]',
    ) as HTMLButtonElement;
    startBtn.click();
    await flushUi();

    expect(titleEl.getAttribute('data-tts-active')).toBe('true');
    expect(titleEl.getAttribute('aria-current')).toBe('step');
    expect(titleEl.getAttribute('aria-describedby')).toBe(
      READER_SPEECH_DESCRIPTION_ID,
    );
    expect(descEl.textContent).toBe('Currently reading aloud, block 1 of 3');
    // Silent while actively speaking to avoid competing with speechSynthesis audio
    expect(statusEl.textContent).toBe('');

    // Advance to block 1 (annotatedP) -> clears title ARIA state and preserves author-note token on annotatedP
    const nextBtn = target.querySelector(
      '.reader-tts-controls button[aria-label="Next spoken block"]',
    ) as HTMLButtonElement;
    nextBtn.click();
    await flushUi();

    expect(titleEl.hasAttribute('data-tts-active')).toBe(false);
    expect(titleEl.hasAttribute('aria-current')).toBe(false);
    expect(titleEl.hasAttribute('aria-describedby')).toBe(false);

    expect(annotatedP.getAttribute('data-tts-active')).toBe('true');
    expect(annotatedP.getAttribute('aria-current')).toBe('step');
    expect(annotatedP.getAttribute('aria-describedby')).toBe(
      `author-note ${READER_SPEECH_DESCRIPTION_ID}`,
    );
    expect(descEl.textContent).toBe('Currently reading aloud, block 2 of 3');

    // Pausing populates #reader-tts-status with paused position + preview; resuming clears it
    const pauseBtn = target.querySelector(
      '.reader-tts-controls button[aria-label="Pause reading aloud"]',
    ) as HTMLButtonElement;
    pauseBtn.click();
    await flushUi();

    expect(descEl.textContent).toBe('Paused reading aloud, block 2 of 3');
    expect(statusEl.textContent).toBe(
      'Paused reading aloud, block 2 of 3: Annotated first paragraph with important context.',
    );

    // Opening and closing #reader-more-actions preserves active spoken block state and paused status
    const moreDetails = target.querySelector(
      'details.reader-bar-more[data-reader-more]',
    ) as HTMLDetailsElement;
    moreDetails.open = true;
    moreDetails.dispatchEvent(new Event('toggle'));
    await flushUi();
    expect(annotatedP.getAttribute('aria-current')).toBe('step');

    // Clicking overflow Jump (2/3) closes #reader-more-actions and focuses annotatedP with temporary tabindex="-1"
    const moreJumpBtn = target.querySelector(
      '#reader-more-actions button[aria-label="Jump (2/3) to spoken block"]',
    ) as HTMLButtonElement;
    moreJumpBtn.click();
    await flushUi();

    expect(moreDetails.open).toBe(false);
    expect(document.activeElement).toBe(annotatedP);
    expect(annotatedP.getAttribute('tabindex')).toBe('-1');

    // Stopping speech while focus rests on the spoken prose block keeps focus on annotatedP (never steals to toolbar)
    // and strips temporary ARIA tokens while preserving author-note
    const stopBtn = target.querySelector(
      '.reader-tts-controls button[aria-label="Stop reading aloud"]',
    ) as HTMLButtonElement;
    stopBtn.click();
    await flushUi();

    expect(document.activeElement).toBe(annotatedP);
    expect(annotatedP.hasAttribute('data-tts-active')).toBe(false);
    expect(annotatedP.hasAttribute('aria-current')).toBe(false);
    expect(annotatedP.getAttribute('aria-describedby')).toBe('author-note');
    expect(descEl.textContent).toBe('');
    expect(statusEl.textContent).toBe('');

    // Blurring the prose block removes temporary tabindex="-1"
    annotatedP.blur();
    expect(annotatedP.hasAttribute('tabindex')).toBe(false);
  });

  it('restarts playback from block 0 and scrolls #main-content to top when at 100% progress or after natural completion, and shrinks comfort band above .reader-action-bar', async () => {
    const { target, mainEl, speechSynthesis, flushUi } = await mountReaderPage({
      content: [
        '<p id="p-top">Opening paragraph at top of article.</p>',
        '<p id="p-bottom">Closing paragraph at bottom of article.</p>',
      ].join(''),
      storedReadingProgress: {
        'art-1': {
          ratio: 1,
          scrollTop: 1600,
          updatedAt: Date.now(),
        },
      },
    });

    expect(mainEl).not.toBeNull();
    expect(mainEl!.scrollTop).toBe(1600);

    const titleEl = target.querySelector('h1') as HTMLElement;
    const topP = target.querySelector('#user-content-p-top') as HTMLElement;
    const bottomP = target.querySelector(
      '#user-content-p-bottom',
    ) as HTMLElement;
    const actionBar = target.querySelector('.reader-action-bar') as HTMLElement;

    // Simulate viewport at bottom (scrollTop = 1600): title is far above viewport (-1480), bottomP is visible (420)
    attachRect(titleEl, { top: -1480, bottom: -1430 });
    attachRect(topP, { top: -1380, bottom: -1300 });
    attachRect(bottomP, { top: 420, bottom: 500 });
    mainEl!.scrollTo.mockClear();

    const startBtn = target.querySelector(
      '.reader-bar-primary button[aria-label="Read article aloud"]',
    ) as HTMLButtonElement;
    startBtn.click();
    await flushUi();

    // Restarts from index 0 (title) and forces scroll back toward top (1600 + (-1480) - 160 = -40 -> clamped to 0)
    expect(speechSynthesis.utterances[0]?.text).toBe(
      'Deduplicating Reader Controls',
    );
    expect(mainEl!.scrollTo).toHaveBeenCalledWith({
      top: 0,
      behavior: 'smooth',
    });

    // Verify stacked .reader-action-bar height shrinks bottom comfort band:
    // Place topP at top=620..670. Default comfortBottom is 800-116=684 (would NOT scroll),
    // but with a 112px stacked .reader-action-bar at top=660..772, comfortBottom becomes min(684, 660-16)=644,
    // so topP.bottom (670) > 644 triggers scrolling!
    mainEl!.scrollTop = 200;
    attachRect(actionBar, { top: 660, bottom: 772, height: 112 });
    attachRect(topP, { top: 620, bottom: 670 });
    mainEl!.scrollTo.mockClear();

    const nextBtn = target.querySelector(
      '.reader-tts-controls button[aria-label="Next spoken block"]',
    ) as HTMLButtonElement;
    nextBtn.click();
    await flushUi();

    expect(mainEl!.scrollTo).toHaveBeenCalledWith({
      top: 660, // 200 + (620 - 0) - 160 = 660
      behavior: 'smooth',
    });

    // Verify a visible .mobile-status-strip stacked above .reader-action-bar shrinks comfortBottom further:
    // Place bottomP at top=580..625 (inside actionBar's 644 limit, so hidden strip height=0 skips scroll,
    // while visible 28px strip at top=628..656 lowers comfortBottom to 612 and scrolls).
    const statusStrip = target.ownerDocument.createElement('div');
    statusStrip.className = 'mobile-status-strip';
    target.appendChild(statusStrip);
    attachRect(statusStrip, { top: 0, bottom: 0, height: 0 });
    attachRect(bottomP, { top: 580, bottom: 625 });
    mainEl!.scrollTo.mockClear();

    nextBtn.click(); // advance to bottomP (index 2): hidden strip -> stays inside 644 comfort band
    await flushUi();
    expect(mainEl!.scrollTo).not.toHaveBeenCalled();

    const prevBtn = target.querySelector(
      '.reader-tts-controls button[aria-label="Previous spoken block"]',
    ) as HTMLButtonElement;
    attachRect(topP, { top: 200, bottom: 250 });
    prevBtn.click(); // step back to topP (comfortably inside band)
    await flushUi();

    attachRect(statusStrip, { top: 628, bottom: 656, height: 28 });
    mainEl!.scrollTo.mockClear();
    nextBtn.click(); // advance to bottomP again with visible status strip -> 625 > 612 triggers scroll!
    await flushUi();
    expect(mainEl!.scrollTo).toHaveBeenCalledWith({
      top: 1080, // 660 + (580 - 0) - 160 = 1080
      behavior: 'smooth',
    });
    statusStrip.remove();

    // Natural utterance completion at mid-scroll followed by immediate replay also restarts from block 0
    mainEl!.scrollTop = 900;
    attachRect(titleEl, { top: -780, bottom: -730 });
    const lastUtterance =
      speechSynthesis.utterances[speechSynthesis.utterances.length - 1]!;
    lastUtterance.onend?.();
    await flushUi();

    mainEl!.scrollTo.mockClear();
    const replayBtn = target.querySelector(
      '.reader-bar-primary button[aria-label="Read article aloud"]',
    ) as HTMLButtonElement;
    replayBtn.click();
    await flushUi();

    expect(
      speechSynthesis.utterances[speechSynthesis.utterances.length - 1]?.text,
    ).toBe('Deduplicating Reader Controls');
    expect(mainEl!.scrollTo).toHaveBeenCalledWith({
      top: 0,
      behavior: 'smooth',
    });
  });

  it('guards aria-disabled boundary TTS controls, locked reactions, and Fetch full text across 200/422/500 responses while preserving focus', async () => {
    let resolveFetch!: (res: Response) => void;
    const { target, document, speechSynthesis, fetchMock, flushUi, getToasts } =
      await mountReaderPage({
        summary: '<p>Short feed summary.</p>',
        content: '<p>Short feed summary.</p>',
        articleOverrides: {
          hidden: true,
          explicitly_hidden: true,
        },
        fetchImpl: async (input) => {
          const url = String(input);
          if (url.endsWith('/content')) {
            return new Promise<Response>((resolve) => {
              resolveFetch = resolve;
            });
          }
          return Response.json({ ok: true });
        },
      });

    // 1. Locked Like & Dislike controls expose aria-disabled="true" without native disabled, retain focus, and block clicks
    const likeBtn = target.querySelector(
      'button[aria-label="Like article"]',
    ) as HTMLButtonElement;
    const dislikeBtn = target.querySelector(
      'button[aria-label="Dislike and hide article"]',
    ) as HTMLButtonElement;
    expect(likeBtn.hasAttribute('disabled')).toBe(false);
    expect(likeBtn.getAttribute('aria-disabled')).toBe('true');
    expect(dislikeBtn.hasAttribute('disabled')).toBe(false);
    expect(dislikeBtn.getAttribute('aria-disabled')).toBe('true');

    likeBtn.focus();
    expect(document.activeElement).toBe(likeBtn);
    fetchMock.mockClear();
    likeBtn.click();
    dislikeBtn.click();
    await flushUi();
    expect(fetchMock).not.toHaveBeenCalled();

    // 2. Boundary TTS controls (Previous at block 0) retain focus and block duplicate clicks
    const startBtn = target.querySelector(
      '.reader-bar-primary button[aria-label="Read article aloud"]',
    ) as HTMLButtonElement;
    startBtn.click();
    await flushUi();

    const floatPrev = target.querySelector(
      '.reader-tts-controls button[aria-label="Previous spoken block"]',
    ) as HTMLButtonElement;
    expect(floatPrev.getAttribute('aria-disabled')).toBe('true');
    floatPrev.focus();
    expect(document.activeElement).toBe(floatPrev);
    const speakCountBeforeBoundaryClick =
      speechSynthesis.speak.mock.calls.length;
    floatPrev.click();
    await flushUi();
    expect(speechSynthesis.speak.mock.calls.length).toBe(
      speakCountBeforeBoundaryClick,
    );

    // 3. Fetch full text: sets aria-busy="true" & aria-disabled="true" in flight, preserves focus on 500 error,
    //    stops active speech without stealing focus on 200 full-text replacement, and keeps focus on 422 alreadyFullText
    const fetchBtn = target.querySelector(
      'button.btn.preset-tonal',
    ) as HTMLButtonElement;
    expect(fetchBtn).not.toBeNull();
    expect(fetchBtn.hasAttribute('disabled')).toBe(false);
    expect(fetchBtn.getAttribute('aria-disabled')).toBe('false');
    expect(fetchBtn.getAttribute('aria-busy')).toBe('false');

    fetchBtn.focus();
    fetchBtn.click();
    await flushUi();

    expect(fetchBtn.getAttribute('aria-busy')).toBe('true');
    expect(fetchBtn.getAttribute('aria-disabled')).toBe('true');
    // Duplicate click while busy is blocked
    const contentCallsInFlight = fetchMock.mock.calls.filter(([u]) =>
      String(u).endsWith('/content'),
    ).length;
    fetchBtn.click();
    expect(
      fetchMock.mock.calls.filter(([u]) => String(u).endsWith('/content'))
        .length,
    ).toBe(contentCallsInFlight);

    // Resolve with 500 error -> retains focus on Fetch full text and re-enables button
    resolveFetch(
      new Response(JSON.stringify({ error: 'Upstream timeout' }), {
        status: 500,
        headers: { 'content-type': 'application/json' },
      }),
    );
    await flushUi();

    expect(fetchBtn.getAttribute('aria-busy')).toBe('false');
    expect(fetchBtn.getAttribute('aria-disabled')).toBe('false');
    expect(document.activeElement).toBe(fetchBtn);

    // Retry and resolve with 200 new full-text content while speech is active ->
    // speech stops cleanly (restoreFocus: false) and focus stays on Fetch full text (now aria-disabled="true")
    fetchBtn.click();
    await flushUi();
    resolveFetch(
      Response.json({
        content:
          '<p>Complete extracted article body with multiple rich sentences.</p>',
      }),
    );
    await flushUi();

    expect(target.querySelector('.reader-tts-controls')).toBeNull();
    expect(fetchBtn.getAttribute('aria-busy')).toBe('false');
    expect(fetchBtn.getAttribute('aria-disabled')).toBe('true');
    expect(document.activeElement).toBe(fetchBtn);

    // Subsequent click when aria-disabled="true" is blocked by guarded button click
    const toastsBeforeBlockedClick = getToasts().length;
    fetchBtn.click();
    await flushUi();
    expect(getToasts().length).toBe(toastsBeforeBlockedClick);
  });

  it('preserves user tab-away during in-flight Fetch full text and handles 422 alreadyFullText cleanly', async () => {
    let resolveFetch!: (res: Response) => void;
    const { target, document, flushUi, getToasts } = await mountReaderPage({
      summary: '<p>Summary text.</p>',
      content: '<p>Summary text.</p>',
      fetchImpl: async (input) => {
        if (String(input).endsWith('/content')) {
          return new Promise<Response>((resolve) => {
            resolveFetch = resolve;
          });
        }
        return Response.json({ ok: true });
      },
    });

    const fetchBtn = target.querySelector(
      'button.btn.preset-tonal',
    ) as HTMLButtonElement;
    const saveBtn = target.querySelector(
      'button[aria-label="Save article"]',
    ) as HTMLButtonElement;

    fetchBtn.focus();
    fetchBtn.click();
    await flushUi();

    // User tabs away to Save before response arrives
    saveBtn.focus();
    expect(document.activeElement).toBe(saveBtn);

    resolveFetch(
      new Response(JSON.stringify({ alreadyFullText: true }), {
        status: 422,
        headers: { 'content-type': 'application/json' },
      }),
    );
    await flushUi();

    expect(fetchBtn.getAttribute('aria-disabled')).toBe('true');
    expect(document.activeElement).toBe(saveBtn);
    expect(
      getToasts().some((t) =>
        t.message.includes('Full article text is already loaded'),
      ),
    ).toBe(true);
  });

  it('preserves fragment return pill, lightbox focus restore across <a name> zoom buttons and linked images, active TTS comfort band, and aria-disabled keydown guards on the combined head', async () => {
    const {
      target,
      document,
      Event,
      MouseEvent,
      mainEl,
      dispatchPrimaryClick,
      triggerEscape,
      flushUi,
    } = await mountReaderPage({
      content: [
        '<h2 id="overview">Overview</h2>',
        '<p>Lead paragraph with <a href="#fig-1">Jump to Figure 1</a> inline anchor.</p>',
        '<details id="fig-details"><summary>Figure Appendix</summary>',
        '<p><a name="fig-1"><picture><source srcset="/img/fig-1-1280.webp 1280w" type="image/webp"><img src="/img/fig-1.png" alt="Figure 1"></picture></a></p>',
        '<p>Spoken appendix commentary beneath Figure 1.</p>',
        '</details>',
        '<p><a href="https://example.com/interactive"><img src="/img/dashboard.png" alt="Interactive Dashboard"></a></p>',
      ].join(''),
    });

    const jumpLink = target.querySelector(
      'a[href="#user-content-fig-1"]',
    ) as HTMLAnchorElement;
    const figDetails = target.querySelector(
      '#user-content-fig-details',
    ) as HTMLDetailsElement;
    const namedAnchor = target.querySelector(
      '#user-content-fig-1',
    ) as HTMLElement;
    const linkedImageAnchor = target.querySelector(
      'a[data-image-link="true"]',
    ) as HTMLAnchorElement;

    expect(jumpLink).not.toBeNull();
    expect(figDetails.open).toBe(false);
    expect(namedAnchor.hasAttribute('href')).toBe(false);
    expect(namedAnchor.hasAttribute('data-image-link')).toBe(false);

    const zoomButton = namedAnchor.querySelector(
      'button[aria-label="Enlarge image: Figure 1"]',
    ) as HTMLButtonElement;
    expect(zoomButton).not.toBeNull();

    // Position reader at scrollTop = 260, with #user-content-fig-1 further down
    const proseEl = target.querySelector('.prose') as HTMLElement;
    mainEl!.scrollTop = 260;
    attachRect(mainEl!, { top: 0, height: 800, bottom: 800 });
    proseEl.getBoundingClientRect = () =>
      ({
        top: 120 - mainEl!.scrollTop,
        bottom: 1920 - mainEl!.scrollTop,
        left: 0,
        right: 680,
        width: 680,
        height: 1800,
        x: 0,
        y: 120 - mainEl!.scrollTop,
        toJSON: () => ({}),
      }) as DOMRect;
    attachRect(namedAnchor, { top: 640, height: 180, bottom: 820 });

    // 1. Click #fragment link -> opens closed <details>, scrolls via shared helper, focuses linkless <a id="user-content-fig-1">, and shows Back to reading pill
    jumpLink.focus();
    dispatchPrimaryClick(jumpLink);
    await flushUi();

    expect(figDetails.open).toBe(true);
    expect(namedAnchor.getAttribute('tabindex')).toBe('-1');
    expect(document.activeElement).toBe(namedAnchor);
    // 260 + (640 - 0) - 40 = 860
    expect(mainEl!.scrollTo).toHaveBeenCalledWith({
      top: 860,
      behavior: 'smooth',
    });

    const returnPill = target.querySelector(
      '[data-reader-return-pill]',
    ) as HTMLElement;
    expect(returnPill).not.toBeNull();
    expect(returnPill.textContent).toContain('Back to reading');

    // 2. Start TTS while mobile status strip + action bar are visible -> comfort band clears stacked strip, and Enter/Space on aria-disabled boundary button are guarded
    const statusStrip = document.createElement('div');
    statusStrip.className = 'mobile-status-strip';
    attachRect(statusStrip, { top: 650, height: 44, bottom: 694 });
    document.body.appendChild(statusStrip);

    const actionBar = target.querySelector('.reader-action-bar') as HTMLElement;
    attachRect(actionBar, { top: 702, height: 86, bottom: 788 });

    const commentaryBlock = Array.from(target.querySelectorAll('p')).find((p) =>
      p.textContent?.includes('Spoken appendix commentary'),
    ) as HTMLElement;
    // Bottom 645 > statusStrip.top - 16 (634) -> must scroll to clear mobile-status-strip
    attachRect(commentaryBlock, { top: 580, height: 65, bottom: 645 });

    mainEl!.scrollTo.mockClear();
    const readAloudBtn = target.querySelector(
      '.reader-bar-primary button[aria-label="Read article aloud"]',
    ) as HTMLButtonElement;
    readAloudBtn.click();
    await flushUi();

    const nextSpeechBtn = target.querySelector(
      '.reader-tts-controls button[aria-label="Next spoken block"]',
    ) as HTMLButtonElement;
    while (commentaryBlock.getAttribute('data-tts-active') !== 'true') {
      nextSpeechBtn.click();
      await flushUi();
    }
    expect(mainEl!.scrollTo).toHaveBeenCalled();

    // At the final spoken block, Next spoken block is aria-disabled="true" and blocks Enter/Space keydown
    expect(nextSpeechBtn.getAttribute('aria-disabled')).toBe('true');
    const enterKeyEv = Object.assign(
      new Event('keydown', {
        bubbles: true,
        cancelable: true,
      }),
      { key: 'Enter' },
    ) as unknown as KeyboardEvent;
    nextSpeechBtn.dispatchEvent(enterKeyEv);
    expect(enterKeyEv.defaultPrevented).toBe(true);

    // 3. Open lightbox from zoom button inside <a name="fig-1"> -> preserves return pill & active speech, traps Escape, and restores focus to zoomButton
    zoomButton.focus();
    zoomButton.click();
    await flushUi();
    await new Promise((r) => setTimeout(r, 10));

    expect(
      target.querySelector('[aria-label="Article image viewer"]'),
    ).not.toBeNull();
    // Return pill hides while modal lightbox is open, then reappears once lightbox closes
    expect(target.querySelector('[data-reader-return-pill]')).toBeNull();
    expect(commentaryBlock.getAttribute('data-tts-active')).toBe('true');

    // View-level Escape returns false while lightbox is open, and document Escape closes lightbox + restores focus to zoomButton
    const escapeEv = Object.assign(
      new Event('keydown', {
        bubbles: true,
        cancelable: true,
      }),
      { key: 'Escape' },
    ) as unknown as KeyboardEvent;
    expect(triggerEscape(escapeEv)).toBe(false);
    document.dispatchEvent(escapeEv);
    await flushUi();

    expect(
      target.querySelector('[aria-label="Article image viewer"]'),
    ).toBeNull();
    expect(target.querySelector('[data-reader-return-pill]')).not.toBeNull();
    expect(document.activeElement).toBe(zoomButton);

    // Reopen zoomButton and dismiss via backdrop click -> restores focus to zoomButton
    zoomButton.click();
    await flushUi();
    const backdrop = target.querySelector(
      '[aria-label="Article image viewer"]',
    ) as HTMLElement;
    backdrop.dispatchEvent(
      new MouseEvent('click', { bubbles: true, cancelable: true }),
    );
    await flushUi();
    expect(
      target.querySelector('[aria-label="Article image viewer"]'),
    ).toBeNull();
    expect(document.activeElement).toBe(zoomButton);

    // Open lightbox from standalone linked image <a data-image-link="true"> and close via Close button -> restores focus to linkedImageAnchor
    linkedImageAnchor.focus();
    dispatchPrimaryClick(linkedImageAnchor);
    await flushUi();
    const closeViewerBtn = target.querySelector(
      'button[aria-label="Close image viewer"]',
    ) as HTMLButtonElement;
    expect(closeViewerBtn).not.toBeNull();
    closeViewerBtn.focus();
    closeViewerBtn.click();
    await flushUi();
    expect(
      target.querySelector('[aria-label="Article image viewer"]'),
    ).toBeNull();
    expect(document.activeElement).toBe(linkedImageAnchor);

    // 4. Return pill remained intact throughout lightbox interactions; clicking Back to reading restores origin scrollTop via scrollElementTo('auto') and focuses jumpLink
    const backToReadingBtn = Array.from(
      target.querySelectorAll<HTMLButtonElement>(
        '[data-reader-return-pill] button',
      ),
    ).find((b) => b.textContent?.includes('Back to reading'))!;
    expect(backToReadingBtn).toBeDefined();

    mainEl!.scrollTo.mockClear();
    backToReadingBtn.focus();
    backToReadingBtn.click();
    await flushUi();

    expect(mainEl!.scrollTo).toHaveBeenCalledWith({
      top: 260,
      behavior: 'auto',
    });
    expect(mainEl!.scrollTop).toBe(260);
    expect(target.querySelector('[data-reader-return-pill]')).toBeNull();
    expect(document.activeElement).toBe(jumpLink);

    statusStrip.remove();
  });

  it('posts mode: "archive" on Fetch archived text / Refresh archived snapshot and dismisses Blocked frame recovery in proxy mode', async () => {
    const contentRequests: Array<{ url: string; body: unknown }> = [];
    let callIndex = 0;

    const archiveMount = await mountReaderPage({
      pageUrl: 'http://localhost/articles/art-1?mode=archive',
      pageDataOverrides: {
        effectiveMode: 'archive',
        archiveFailed: true,
      },
      summary: 'Multi-block teaser summary.',
      content:
        '<p>Multi-block teaser summary.</p><p>Subscribe to read the complete story on our site.</p>',
      fetchImpl: async (input, init) => {
        const url = String(input);
        if (url.endsWith('/api/articles/art-1/content')) {
          callIndex += 1;
          contentRequests.push({
            url,
            body: init?.body ? JSON.parse(String(init.body)) : null,
          });
          if (callIndex === 1) {
            return Response.json({
              content:
                '<p>Complete archived snapshot text retrieved on demand from archive mirror.</p>',
              archiveUrl:
                'https://archive.is/20260801/https://example.com/posts/art-1',
            });
          }
          return Response.json({
            content:
              '<p>Refreshed archived snapshot text retrieved on force refresh.</p>',
            archiveUrl:
              'https://web.archive.org/web/20260802/https://example.com/posts/art-1',
          });
        }
        return Response.json({ ok: true });
      },
    });

    expect(
      (archiveMount.target.textContent ?? '').replace(/\s+/g, ' '),
    ).toContain(
      'Archived snapshot was unavailable or shorter than stored text; showing saved feed content instead.',
    );

    const fetchArchiveBtn = Array.from(
      archiveMount.target.querySelectorAll<HTMLButtonElement>('article button'),
    ).find((b) => b.textContent?.trim() === 'Fetch archived text')!;
    expect(fetchArchiveBtn).toBeDefined();

    fetchArchiveBtn.click();
    await archiveMount.flushUi();

    expect(contentRequests).toEqual([
      {
        url: '/api/articles/art-1/content',
        body: { mode: 'archive', force: true },
      },
    ]);
    expect(archiveMount.target.textContent).toContain(
      'Complete archived snapshot text retrieved on demand from archive mirror.',
    );
    expect(
      (archiveMount.target.textContent ?? '').replace(/\s+/g, ' '),
    ).not.toContain(
      'Archived snapshot was unavailable or shorter than stored text',
    );
    expect(fetchArchiveBtn.textContent?.trim()).toBe('Archived text loaded');
    expect(fetchArchiveBtn.getAttribute('aria-disabled')).toBe('true');

    const originalLink = archiveMount.target.querySelector(
      '#reader-more-actions a[aria-label="Source (archived)"]',
    );
    expect(originalLink?.getAttribute('href')).toBe(
      'https://archive.is/20260801/https://example.com/posts/art-1',
    );

    const refreshArchiveBtn = Array.from(
      archiveMount.target.querySelectorAll<HTMLButtonElement>('article button'),
    ).find((b) => b.textContent?.trim() === 'Refresh archived snapshot')!;
    expect(refreshArchiveBtn).toBeDefined();

    refreshArchiveBtn.click();
    await archiveMount.flushUi();

    expect(contentRequests).toEqual([
      {
        url: '/api/articles/art-1/content',
        body: { mode: 'archive', force: true },
      },
      {
        url: '/api/articles/art-1/content',
        body: { force: true, mode: 'archive' },
      },
    ]);
    expect(archiveMount.target.textContent).toContain(
      'Refreshed archived snapshot text retrieved on force refresh.',
    );
    expect(originalLink?.getAttribute('href')).toBe(
      'https://web.archive.org/web/20260802/https://example.com/posts/art-1',
    );

    // Shortcut 'd' also triggers forced archive snapshot refresh
    const { handled } = archiveMount.triggerShortcut('d');
    expect(handled).toBe(true);
    await archiveMount.flushUi();
    expect(contentRequests).toHaveLength(3);
    expect(contentRequests[2]).toEqual({
      url: '/api/articles/art-1/content',
      body: { force: true, mode: 'archive' },
    });
  });

  it('renders and dismisses Blocked frame recovery in proxy mode', async () => {
    const proxyMount = await mountReaderPage({
      pageUrl: 'http://localhost/articles/art-1?mode=proxy',
      pageDataOverrides: {
        effectiveMode: 'proxy',
      },
    });

    const proxyRecovery = proxyMount.target.querySelector(
      '[role="region"][aria-label="Blocked frame recovery"]',
    );
    expect(proxyRecovery).not.toBeNull();
    const dismissBtn = proxyRecovery?.querySelector(
      'button[aria-label="Dismiss frame notice"]',
    ) as HTMLButtonElement;
    expect(dismissBtn).not.toBeNull();
    dismissBtn.click();
    await proxyMount.flushUi();
    expect(
      proxyMount.target.querySelector(
        '[role="region"][aria-label="Blocked frame recovery"]',
      ),
    ).toBeNull();
  });

  it('renders dismissible Resume reading banner when server checkpoint exceeds local progress, scrolls without preference mutations, persists checkpoints, and auto-marks saved bookmarks read at 95% scroll', async () => {
    const fetchCalls: Array<{ url: string; body: unknown }> = [];
    const mounted = await mountReaderPage({
      prefersReducedMotion: true,
      articleOverrides: {
        id: 'art-saved-cp',
        saved: true,
        read: false,
      },
      storedReadingProgress: {
        'art-saved-cp': {
          ratio: 0.1,
          scrollTop: 80,
          updatedAt: 1_700_000_000_000,
        },
      },
      pageDataOverrides: {
        markedReadOnOpen: false,
        readingCheckpoint: {
          ratio: 0.55,
          headingId: 'deep-dive',
          headingText: 'Deep Dive',
          updatedAt: 1_700_000_050_000,
        },
      },
      fetchImpl: async (input, init) => {
        const url = typeof input === 'string' ? input : String(input);
        const body =
          typeof init?.body === 'string' ? JSON.parse(init.body) : null;
        fetchCalls.push({ url, body });
        if (url === '/api/article-state') {
          return Response.json({
            updatedCount: 1,
            after: {
              read: true,
              saved: true,
              hidden: false,
              thumbsUp: false,
              boosted: false,
              thumbsDown: false,
            },
          });
        }
        return Response.json({ success: true });
      },
    });

    const { target, mainEl, Event, flushUi, getToasts } = mounted;
    expect(mainEl).not.toBeNull();
    mainEl!.scrollHeight = 1400;
    mainEl!.clientHeight = 400; // maxScroll = 1000
    await flushUi();
    await new Promise((r) => setTimeout(r, 15));
    await flushUi();

    assertAllVisibleLabelsMatchAccessibleNames(target);

    // 1. Saved bookmark starts unread and renders inline Resume reading banner
    const readToggleBtn = target.querySelector(
      'button[aria-label="Read article"]',
    ) as HTMLButtonElement;
    expect(readToggleBtn?.getAttribute('aria-pressed')).toBe('false');

    const banner = target.querySelector('[data-reading-checkpoint-banner]');
    expect(banner).not.toBeNull();
    expect(banner?.textContent).toContain('Resume reading');
    expect(banner?.textContent).toContain('Deep Dive');
    expect(banner?.textContent).toContain('55%');

    const deepDiveHeading = target.querySelector(
      '#user-content-deep-dive',
    ) as HTMLElement;
    expect(deepDiveHeading).not.toBeNull();
    attachRect(mainEl!, { top: 0, height: 400 });
    attachRect(deepDiveHeading, {
      top: 590 - mainEl!.scrollTop,
      height: 32,
    });

    // 2. Clicking Resume scrolls to #user-content-deep-dive, updates local progress, clears banner, and issues zero preference mutations
    const resumeBtn = target.querySelector(
      'button[data-resume-reading]',
    ) as HTMLButtonElement;
    expect(resumeBtn).not.toBeNull();
    resumeBtn.click();
    await flushUi();

    expect(target.querySelector('[data-reading-checkpoint-banner]')).toBeNull();
    expect(mainEl!.scrollTop).toBeGreaterThan(400);
    expect(fetchCalls).toHaveLength(0);

    // 3. Scrolling past 95% debounces reading_checkpoint persistence and silently marks saved bookmark as read
    await new Promise((r) => setTimeout(r, 90)); // let auto programmatic scroll flag expire
    mainEl!.scrollTop = 960; // 96% of maxScroll (1000)
    mainEl!.dispatchEvent(new Event('scroll'));
    await new Promise((r) => setTimeout(r, 30));
    await flushUi();

    const stateCall = fetchCalls.find((c) => c.url === '/api/article-state');
    expect(stateCall).toBeDefined();
    expect(stateCall?.body).toMatchObject({
      articleId: 'art-saved-cp',
      action: 'read',
    });
    expect(readToggleBtn?.getAttribute('aria-pressed')).toBe('true');
    expect(getToasts()).toHaveLength(0);

    // Wait for 1s checkpoint debounce to flush POST /api/interactions
    await new Promise((r) => setTimeout(r, 1_050));
    const checkpointCall = fetchCalls.find(
      (c) =>
        c.url === '/api/interactions' &&
        (c.body as { type?: string } | null)?.type === 'reading_checkpoint',
    );
    expect(checkpointCall).toBeDefined();
    expect(checkpointCall?.body).toMatchObject({
      articleId: 'art-saved-cp',
      type: 'reading_checkpoint',
      ratio: 0.96,
    });
  });

  it('defers checkpoint writes while resumeCheckpoint banner is open, preserves pending checkpoints on like/unlike after dismissal, and cancels banner and pending checkpoints on unsave', async () => {
    const unsavedFetchCalls: Array<{ url: string; body: unknown }> = [];
    const unsavedMounted = await mountReaderPage({
      prefersReducedMotion: true,
      articleOverrides: {
        id: 'art-unsaved-like-cp',
        saved: false,
        read: false,
        thumbs_up: false,
      },
      storedReadingProgress: {
        'art-unsaved-like-cp': {
          ratio: 0.1,
          scrollTop: 80,
          updatedAt: 1_700_000_000_000,
        },
      },
      pageDataOverrides: {
        markedReadOnOpen: false,
        readingCheckpoint: {
          ratio: 0.75,
          headingId: 'deep-dive',
          headingText: 'Deep Dive',
          updatedAt: 1_700_000_050_000,
        },
      },
      fetchImpl: async (input, init) => {
        const url = typeof input === 'string' ? input : String(input);
        const body =
          typeof init?.body === 'string' ? JSON.parse(init.body) : null;
        unsavedFetchCalls.push({ url, body });
        if (url === '/api/article-state') {
          const action = (body as { action?: string } | null)?.action;
          return Response.json({
            updatedCount: 1,
            after: {
              read: false,
              saved: false,
              hidden: false,
              thumbsUp: action === 'thumbs_up',
              boosted: false,
              thumbsDown: false,
            },
          });
        }
        return Response.json({ success: true });
      },
    });

    const {
      target: unsavedTarget,
      mainEl: unsavedMainEl,
      Event: UnsavedEvent,
      flushUi: flushUnsavedUi,
    } = unsavedMounted;
    expect(unsavedMainEl).not.toBeNull();
    unsavedMainEl!.scrollHeight = 1400;
    unsavedMainEl!.clientHeight = 400; // maxScroll = 1000
    await flushUnsavedUi();
    await new Promise((r) => setTimeout(r, 15));
    await flushUnsavedUi();

    expect(
      unsavedTarget.querySelector('[data-reading-checkpoint-banner]'),
    ).not.toBeNull();

    // Scroll below the banner auto-dismiss threshold while the 75% banner stays open
    await new Promise((r) => setTimeout(r, 90));
    unsavedMainEl!.scrollTop = 250; // 25% of maxScroll (1000)
    unsavedMainEl!.dispatchEvent(new UnsavedEvent('scroll'));
    await new Promise((r) => setTimeout(r, 30));
    await flushUnsavedUi();

    // Like and then unlike the unsaved article while the banner stays open
    const likeBtn = unsavedTarget.querySelector(
      'button[aria-label="Like article"]',
    ) as HTMLButtonElement;
    expect(likeBtn).not.toBeNull();
    likeBtn.click();
    await new Promise((r) => setTimeout(r, 20));
    await flushUnsavedUi();

    expect(likeBtn.getAttribute('aria-pressed')).toBe('true');
    expect(
      unsavedTarget.querySelector('[data-reading-checkpoint-banner]'),
    ).not.toBeNull();

    likeBtn.click();
    await new Promise((r) => setTimeout(r, 20));
    await flushUnsavedUi();

    expect(likeBtn.getAttribute('aria-pressed')).toBe('false');
    expect(
      unsavedTarget.querySelector('[data-reading-checkpoint-banner]'),
    ).not.toBeNull();
    expect(
      unsavedFetchCalls
        .filter((c) => c.url === '/api/article-state')
        .map((c) => (c.body as { action?: string } | null)?.action),
    ).toEqual(['thumbs_up', 'unthumbs_up']);

    // Wait past the 1s debounce: no reading_checkpoint POST should fire while the banner stays open
    await new Promise((r) => setTimeout(r, 1_050));
    expect(
      unsavedFetchCalls.filter(
        (c) =>
          c.url === '/api/interactions' &&
          (c.body as { type?: string } | null)?.type === 'reading_checkpoint',
      ),
    ).toHaveLength(0);

    // Dismiss the banner, scroll to schedule a debounced checkpoint, and verify like/unlike preserves it
    const dismissBtn = unsavedTarget.querySelector(
      'button[data-dismiss-reading-checkpoint]',
    ) as HTMLButtonElement;
    expect(dismissBtn).not.toBeNull();
    dismissBtn.click();
    await flushUnsavedUi();
    expect(
      unsavedTarget.querySelector('[data-reading-checkpoint-banner]'),
    ).toBeNull();

    unsavedMainEl!.scrollTop = 250; // 25% of maxScroll (1000)
    unsavedMainEl!.dispatchEvent(new UnsavedEvent('scroll'));
    await new Promise((r) => setTimeout(r, 30));
    await flushUnsavedUi();

    likeBtn.click();
    await new Promise((r) => setTimeout(r, 20));
    await flushUnsavedUi();
    expect(likeBtn.getAttribute('aria-pressed')).toBe('true');

    likeBtn.click();
    await new Promise((r) => setTimeout(r, 20));
    await flushUnsavedUi();
    expect(likeBtn.getAttribute('aria-pressed')).toBe('false');

    await new Promise((r) => setTimeout(r, 1_050));
    const unsavedCheckpointCall = unsavedFetchCalls.find(
      (c) =>
        c.url === '/api/interactions' &&
        (c.body as { type?: string } | null)?.type === 'reading_checkpoint',
    );
    expect(unsavedCheckpointCall).toBeDefined();
    expect(unsavedCheckpointCall?.body).toMatchObject({
      articleId: 'art-unsaved-like-cp',
      type: 'reading_checkpoint',
      ratio: 0.25,
    });

    // Now verify unsaving a saved article cancels the active banner
    const savedFetchCalls: Array<{ url: string; body: unknown }> = [];
    const savedMounted = await mountReaderPage({
      prefersReducedMotion: true,
      articleOverrides: {
        id: 'art-saved-unsave-cp',
        saved: true,
        read: false,
      },
      storedReadingProgress: {
        'art-saved-unsave-cp': {
          ratio: 0.1,
          scrollTop: 80,
          updatedAt: 1_700_000_000_000,
        },
      },
      pageDataOverrides: {
        markedReadOnOpen: false,
        readingCheckpoint: {
          ratio: 0.75,
          headingId: 'deep-dive',
          headingText: 'Deep Dive',
          updatedAt: 1_700_000_050_000,
        },
      },
      fetchImpl: async (input, init) => {
        const url = typeof input === 'string' ? input : String(input);
        const body =
          typeof init?.body === 'string' ? JSON.parse(init.body) : null;
        savedFetchCalls.push({ url, body });
        if (url === '/api/article-state') {
          return Response.json({
            updatedCount: 1,
            after: {
              read: false,
              saved: false,
              hidden: false,
              thumbsUp: false,
              boosted: false,
              thumbsDown: false,
            },
          });
        }
        return Response.json({ success: true });
      },
    });

    const {
      target: savedTarget,
      mainEl: savedMainEl,
      flushUi: flushSavedUi,
    } = savedMounted;
    expect(savedMainEl).not.toBeNull();
    savedMainEl!.scrollHeight = 1400;
    savedMainEl!.clientHeight = 400; // maxScroll = 1000
    await flushSavedUi();
    await new Promise((r) => setTimeout(r, 15));
    await flushSavedUi();

    expect(
      savedTarget.querySelector('[data-reading-checkpoint-banner]'),
    ).not.toBeNull();

    const saveBtn = savedTarget.querySelector(
      'button[aria-label="Save article"]',
    ) as HTMLButtonElement;
    expect(saveBtn).not.toBeNull();
    saveBtn.click();
    await flushSavedUi();

    expect(saveBtn.getAttribute('aria-pressed')).toBe('false');
    expect(
      savedTarget.querySelector('[data-reading-checkpoint-banner]'),
    ).toBeNull();

    await new Promise((r) => setTimeout(r, 1_050));
    expect(
      savedFetchCalls.find(
        (c) =>
          c.url === '/api/interactions' &&
          (c.body as { type?: string } | null)?.type === 'reading_checkpoint',
      ),
    ).toBeUndefined();

    // And verify unsaving a saved article without an active banner cancels a pending debounced checkpoint
    const pendingUnsaveFetchCalls: Array<{ url: string; body: unknown }> = [];
    const pendingUnsaveMounted = await mountReaderPage({
      prefersReducedMotion: true,
      articleOverrides: {
        id: 'art-saved-unsave-pending-cp',
        saved: true,
        read: false,
      },
      pageDataOverrides: {
        markedReadOnOpen: false,
      },
      fetchImpl: async (input, init) => {
        const url = typeof input === 'string' ? input : String(input);
        const body =
          typeof init?.body === 'string' ? JSON.parse(init.body) : null;
        pendingUnsaveFetchCalls.push({ url, body });
        if (url === '/api/article-state') {
          return Response.json({
            updatedCount: 1,
            after: {
              read: false,
              saved: false,
              hidden: false,
              thumbsUp: false,
              boosted: false,
              thumbsDown: false,
            },
          });
        }
        return Response.json({ success: true });
      },
    });

    const {
      target: pendingTarget,
      mainEl: pendingMainEl,
      Event: PendingEvent,
      flushUi: flushPendingUi,
    } = pendingUnsaveMounted;
    expect(pendingMainEl).not.toBeNull();
    pendingMainEl!.scrollHeight = 1400;
    pendingMainEl!.clientHeight = 400; // maxScroll = 1000
    await flushPendingUi();
    await new Promise((r) => setTimeout(r, 15));
    await flushPendingUi();

    expect(
      pendingTarget.querySelector('[data-reading-checkpoint-banner]'),
    ).toBeNull();

    await new Promise((r) => setTimeout(r, 90));
    pendingMainEl!.scrollTop = 250; // 25% of maxScroll (1000)
    pendingMainEl!.dispatchEvent(new PendingEvent('scroll'));
    await new Promise((r) => setTimeout(r, 30));
    await flushPendingUi();

    const pendingSaveBtn = pendingTarget.querySelector(
      'button[aria-label="Save article"]',
    ) as HTMLButtonElement;
    expect(pendingSaveBtn).not.toBeNull();
    pendingSaveBtn.click();
    await flushPendingUi();
    expect(pendingSaveBtn.getAttribute('aria-pressed')).toBe('false');

    await new Promise((r) => setTimeout(r, 1_050));
    expect(
      pendingUnsaveFetchCalls.find(
        (c) =>
          c.url === '/api/interactions' &&
          (c.body as { type?: string } | null)?.type === 'reading_checkpoint',
      ),
    ).toBeUndefined();
  });

  it('does not overwrite server reading_checkpoint on small scroll before clicking Resume', async () => {
    const fetchCalls: Array<{ url: string; body: unknown }> = [];
    const { target, mainEl, Event, flushUi } = await mountReaderPage({
      prefersReducedMotion: true,
      articleOverrides: {
        id: 'art-small-scroll-resume',
        saved: true,
        read: false,
      },
      pageDataOverrides: {
        markedReadOnOpen: false,
        readingCheckpoint: {
          ratio: 0.75,
          headingId: null,
          headingText: null,
          updatedAt: 1_700_000_050_000,
        },
      },
      fetchImpl: async (input, init) => {
        const url = typeof input === 'string' ? input : String(input);
        const body =
          typeof init?.body === 'string' ? JSON.parse(init.body) : null;
        fetchCalls.push({ url, body });
        return Response.json({ success: true });
      },
    });

    expect(mainEl).not.toBeNull();
    mainEl!.scrollHeight = 1400;
    mainEl!.clientHeight = 400; // maxScroll = 1000
    await flushUi();
    await new Promise((r) => setTimeout(r, 15));
    await flushUi();

    expect(
      target.querySelector('[data-reading-checkpoint-banner]'),
    ).not.toBeNull();

    // Simulate mobile user scrolling slightly past the hero image to reach the Resume button
    await new Promise((r) => setTimeout(r, 90));
    mainEl!.scrollTop = 180; // 18% of maxScroll (1000)
    mainEl!.dispatchEvent(new Event('scroll'));
    await new Promise((r) => setTimeout(r, 30));
    await flushUi();

    const resumeBtn = target.querySelector(
      'button[data-resume-reading]',
    ) as HTMLButtonElement;
    expect(resumeBtn).not.toBeNull();
    resumeBtn.click();
    await flushUi();

    expect(target.querySelector('[data-reading-checkpoint-banner]')).toBeNull();
    expect(mainEl!.scrollTop).toBe(750);

    // Wait past the 1s debounce window: no checkpoint POST should have overwritten 0.75 with 0.18
    await new Promise((r) => setTimeout(r, 1_050));
    expect(
      fetchCalls.filter(
        (c) =>
          c.url === '/api/interactions' &&
          (c.body as { type?: string } | null)?.type === 'reading_checkpoint',
      ),
    ).toHaveLength(0);
  });

  it('does not flush reading_checkpoint on pagehide or visibilitychange hidden after small scroll before Resume', async () => {
    const fetchCalls: Array<{
      url: string;
      init?: RequestInit;
      body: unknown;
    }> = [];
    const { target, mainEl, Event, flushUi } = await mountReaderPage({
      prefersReducedMotion: true,
      articleOverrides: {
        id: 'art-hide-before-resume',
        saved: true,
        read: false,
      },
      pageDataOverrides: {
        markedReadOnOpen: false,
        readingCheckpoint: {
          ratio: 0.75,
          headingId: null,
          headingText: null,
          updatedAt: 1_700_000_050_000,
        },
      },
      fetchImpl: async (input, init) => {
        const url = typeof input === 'string' ? input : String(input);
        const body =
          typeof init?.body === 'string' ? JSON.parse(init.body) : null;
        fetchCalls.push({ url, init, body });
        return Response.json({ success: true });
      },
    });

    expect(mainEl).not.toBeNull();
    mainEl!.scrollHeight = 1400;
    mainEl!.clientHeight = 400; // maxScroll = 1000
    await flushUi();
    await new Promise((r) => setTimeout(r, 15));
    await flushUi();

    expect(
      target.querySelector('[data-reading-checkpoint-banner]'),
    ).not.toBeNull();

    await new Promise((r) => setTimeout(r, 90));
    mainEl!.scrollTop = 150; // 15% of maxScroll (1000)
    mainEl!.dispatchEvent(new Event('scroll'));
    await new Promise((r) => setTimeout(r, 30));
    await flushUi();

    window.dispatchEvent(new Event('pagehide'));
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => 'hidden',
    });
    document.dispatchEvent(new Event('visibilitychange'));
    await flushUi();

    expect(
      fetchCalls.filter(
        (c) =>
          c.url === '/api/interactions' &&
          (c.body as { type?: string } | null)?.type === 'reading_checkpoint',
      ),
    ).toHaveLength(0);
  });

  it('auto-dismisses Resume banner and schedules reading_checkpoint when scrolling past resumeCheckpoint.ratio - 0.02', async () => {
    const fetchCalls: Array<{ url: string; body: unknown }> = [];
    const { target, mainEl, Event, flushUi } = await mountReaderPage({
      prefersReducedMotion: true,
      articleOverrides: {
        id: 'art-scroll-past-threshold',
        saved: true,
        read: false,
      },
      pageDataOverrides: {
        markedReadOnOpen: false,
        readingCheckpoint: {
          ratio: 0.75,
          headingId: null,
          headingText: null,
          updatedAt: 1_700_000_050_000,
        },
      },
      fetchImpl: async (input, init) => {
        const url = typeof input === 'string' ? input : String(input);
        const body =
          typeof init?.body === 'string' ? JSON.parse(init.body) : null;
        fetchCalls.push({ url, body });
        return Response.json({ success: true });
      },
    });

    expect(mainEl).not.toBeNull();
    mainEl!.scrollHeight = 1400;
    mainEl!.clientHeight = 400; // maxScroll = 1000
    await flushUi();
    await new Promise((r) => setTimeout(r, 15));
    await flushUi();

    expect(
      target.querySelector('[data-reading-checkpoint-banner]'),
    ).not.toBeNull();

    // Scroll to 74% (>= 0.75 - 0.02) without clicking Resume
    await new Promise((r) => setTimeout(r, 90));
    mainEl!.scrollTop = 740;
    mainEl!.dispatchEvent(new Event('scroll'));
    await new Promise((r) => setTimeout(r, 30));
    await flushUi();

    expect(target.querySelector('[data-reading-checkpoint-banner]')).toBeNull();

    await new Promise((r) => setTimeout(r, 1_050));
    const checkpointCall = fetchCalls.find(
      (c) =>
        c.url === '/api/interactions' &&
        (c.body as { type?: string } | null)?.type === 'reading_checkpoint',
    );
    expect(checkpointCall).toBeDefined();
    expect(checkpointCall?.body).toMatchObject({
      articleId: 'art-scroll-past-threshold',
      type: 'reading_checkpoint',
      ratio: 0.74,
    });
  });

  it('schedules reading_checkpoint on manual scroll after clicking Dismiss', async () => {
    const fetchCalls: Array<{ url: string; body: unknown }> = [];
    const { target, mainEl, Event, flushUi } = await mountReaderPage({
      prefersReducedMotion: true,
      articleOverrides: {
        id: 'art-scroll-after-dismiss',
        saved: true,
        read: false,
      },
      pageDataOverrides: {
        markedReadOnOpen: false,
        readingCheckpoint: {
          ratio: 0.75,
          headingId: null,
          headingText: null,
          updatedAt: 1_700_000_050_000,
        },
      },
      fetchImpl: async (input, init) => {
        const url = typeof input === 'string' ? input : String(input);
        const body =
          typeof init?.body === 'string' ? JSON.parse(init.body) : null;
        fetchCalls.push({ url, body });
        return Response.json({ success: true });
      },
    });

    expect(mainEl).not.toBeNull();
    mainEl!.scrollHeight = 1400;
    mainEl!.clientHeight = 400; // maxScroll = 1000
    await flushUi();
    await new Promise((r) => setTimeout(r, 15));
    await flushUi();

    const dismissBtn = target.querySelector(
      'button[data-dismiss-reading-checkpoint]',
    ) as HTMLButtonElement;
    expect(dismissBtn).not.toBeNull();
    dismissBtn.click();
    await flushUi();
    expect(target.querySelector('[data-reading-checkpoint-banner]')).toBeNull();

    await new Promise((r) => setTimeout(r, 90));
    mainEl!.scrollTop = 250; // 25% of maxScroll (1000)
    mainEl!.dispatchEvent(new Event('scroll'));
    await new Promise((r) => setTimeout(r, 30));
    await flushUi();

    await new Promise((r) => setTimeout(r, 1_050));
    const checkpointCall = fetchCalls.find(
      (c) =>
        c.url === '/api/interactions' &&
        (c.body as { type?: string } | null)?.type === 'reading_checkpoint',
    );
    expect(checkpointCall).toBeDefined();
    expect(checkpointCall?.body).toMatchObject({
      articleId: 'art-scroll-after-dismiss',
      type: 'reading_checkpoint',
      ratio: 0.25,
    });
  });

  it('syncs loaded DOM image.currentSrc to fallbackSrc and falls back on lightbox stage and thumbnail onerror without retry loops', async () => {
    const { target, Event, dispatchPrimaryClick, flushUi } =
      await mountReaderPage({
        content: [
          '<figure>',
          '<picture>',
          '<source srcset="https://cdn.example.com/arch-2400.webp 2400w" type="image/webp">',
          '<img src="https://cdn.example.com/arch-640.jpg" srcset="https://cdn.example.com/arch-800.jpg 800w, https://cdn.example.com/arch-1600.jpg 1600w" alt="Architecture diagram">',
          '</picture>',
          '<figcaption>Offline architecture diagram</figcaption>',
          '</figure>',
          '<figure>',
          '<a href="https://cdn.example.com/flow-full.png"><img src="https://cdn.example.com/flow-inline.png" alt="Request flow"></a>',
          '<figcaption>Request flow caption</figcaption>',
          '</figure>',
        ].join(''),
      });

    const zoomBtn = target.querySelector(
      'button[aria-label="Enlarge image: Architecture diagram"]',
    ) as HTMLButtonElement;
    const inlineArchImg = zoomBtn.querySelector('img') as HTMLImageElement;
    expect(zoomBtn).not.toBeNull();
    expect(inlineArchImg).not.toBeNull();

    // Simulate browser selecting and caching the 800w responsive candidate in inline DOM
    Object.defineProperty(inlineArchImg, 'currentSrc', {
      configurable: true,
      get: () => 'https://cdn.example.com/arch-800.jpg',
    });
    inlineArchImg.dispatchEvent(new Event('load'));
    await flushUi();

    zoomBtn.click();
    await flushUi();

    const viewer = target.querySelector(
      '[aria-label="Article image viewer"]',
    ) as HTMLElement;
    expect(viewer).not.toBeNull();

    const stageImg = viewer.querySelector(
      'img[alt="Architecture diagram"]',
    ) as HTMLImageElement;
    const thumbButtons = Array.from(
      viewer.querySelectorAll<HTMLButtonElement>(
        'button[aria-label^="Show image "]',
      ),
    );
    expect(thumbButtons).toHaveLength(2);
    const thumb0Img = thumbButtons[0].querySelector('img') as HTMLImageElement;
    const thumb1Img = thumbButtons[1].querySelector('img') as HTMLImageElement;

    // Online-first: lightbox initially attempts upgraded high-res URLs
    expect(stageImg.getAttribute('src')).toBe(
      'https://cdn.example.com/arch-2400.webp',
    );
    expect(thumb0Img.getAttribute('src')).toBe(
      'https://cdn.example.com/arch-2400.webp',
    );
    expect(thumb1Img.getAttribute('src')).toBe(
      'https://cdn.example.com/flow-full.png',
    );

    // Offline failure on stage high-res URL switches both stage and thumbnail 0 to synced currentSrc
    stageImg.dispatchEvent(new Event('error'));
    await flushUi();

    expect(stageImg.getAttribute('src')).toBe(
      'https://cdn.example.com/arch-800.jpg',
    );
    expect(thumb0Img.getAttribute('src')).toBe(
      'https://cdn.example.com/arch-800.jpg',
    );

    // Guard against retry loop if fallbackSrc also fails offline
    const setAttrSpy = vi.spyOn(stageImg, 'setAttribute');
    stageImg.dispatchEvent(new Event('error'));
    await flushUi();
    expect(stageImg.getAttribute('src')).toBe(
      'https://cdn.example.com/arch-800.jpg',
    );
    expect(setAttrSpy).not.toHaveBeenCalledWith(
      'src',
      'https://cdn.example.com/arch-2400.webp',
    );
    setAttrSpy.mockRestore();

    // Thumbnail onerror independently falls back to inline src and carries over when selected
    thumb1Img.dispatchEvent(new Event('error'));
    await flushUi();
    expect(thumb1Img.getAttribute('src')).toBe(
      'https://cdn.example.com/flow-inline.png',
    );

    dispatchPrimaryClick(thumbButtons[1]);
    await flushUi();

    const secondStageImg = viewer.querySelector(
      'img[alt="Request flow"]',
    ) as HTMLImageElement;
    expect(secondStageImg.getAttribute('src')).toBe(
      'https://cdn.example.com/flow-inline.png',
    );

    // Subsequent error on already-fallen-back stage image does not loop
    secondStageImg.dispatchEvent(new Event('error'));
    await flushUi();
    expect(secondStageImg.getAttribute('src')).toBe(
      'https://cdn.example.com/flow-inline.png',
    );
  });

  it('allows pan-x pan-y pinch-zoom on the lightbox stage, suppresses swipe slide changes when visualViewport.scale > 1.02, and cancels swipe tracking on secondary pointers', async () => {
    const { target, window, Event, flushUi } = await mountReaderPage({
      content: [
        '<p><img src="https://cdn.example.com/slide-1.png" alt="Slide One"></p>',
        '<p><img src="https://cdn.example.com/slide-2.png" alt="Slide Two"></p>',
      ].join(''),
    });

    let viewportScale = 1;
    Object.defineProperty(window, 'visualViewport', {
      configurable: true,
      get: () => ({ scale: viewportScale }),
    });

    const firstZoomBtn = target.querySelector(
      'button[aria-label="Enlarge image: Slide One"]',
    ) as HTMLButtonElement;
    firstZoomBtn.click();
    await flushUi();

    const viewer = target.querySelector(
      '[aria-label="Article image viewer"]',
    ) as HTMLElement;
    const stageImg = () =>
      viewer.querySelector(
        '[aria-label="Image stage"] img',
      ) as HTMLImageElement;
    const stageEl = viewer.querySelector(
      '[aria-label="Image stage"]',
    ) as HTMLElement;

    expect(
      stageEl.style?.touchAction || stageEl.getAttribute('style') || '',
    ).toContain('pan-x pan-y pinch-zoom');
    expect(viewer.textContent).toContain('1 / 2');

    const dispatchPointer = (
      type: 'pointerdown' | 'pointerup' | 'pointercancel',
      props: {
        pointerId: number;
        isPrimary: boolean;
        clientX: number;
        clientY: number;
        pointerType?: string;
        button?: number;
      },
    ) => {
      const ev = Object.assign(
        new Event(type, { bubbles: true, cancelable: true }),
        {
          pointerType: 'touch',
          button: 0,
          ...props,
        },
      );
      stageEl.dispatchEvent(ev);
    };

    // 1. Unzoomed (scale = 1): single-finger swipe left advances from 1 / 2 to 2 / 2
    dispatchPointer('pointerdown', {
      pointerId: 1,
      isPrimary: true,
      clientX: 280,
      clientY: 220,
    });
    dispatchPointer('pointerup', {
      pointerId: 1,
      isPrimary: true,
      clientX: 140,
      clientY: 224,
    });
    await flushUi();
    expect(viewer.textContent).toContain('2 / 2');
    expect(stageImg().getAttribute('alt')).toBe('Slide Two');

    // 2. Pinch-zoomed in (scale = 1.85 > 1.02): horizontal pan must NOT trigger slide change
    viewportScale = 1.85;
    dispatchPointer('pointerdown', {
      pointerId: 2,
      isPrimary: true,
      clientX: 120,
      clientY: 220,
    });
    dispatchPointer('pointerup', {
      pointerId: 2,
      isPrimary: true,
      clientX: 290,
      clientY: 222,
    });
    await flushUi();
    expect(viewer.textContent).toContain('2 / 2');
    expect(stageImg().getAttribute('alt')).toBe('Slide Two');

    // 3. Multi-touch pinch (!event.isPrimary): secondary finger cancels swipe tracking until all pointers lift
    viewportScale = 1;
    dispatchPointer('pointerdown', {
      pointerId: 10,
      isPrimary: true,
      clientX: 120,
      clientY: 220,
    });
    dispatchPointer('pointerdown', {
      pointerId: 11,
      isPrimary: false,
      clientX: 240,
      clientY: 230,
    });
    dispatchPointer('pointerup', {
      pointerId: 11,
      isPrimary: false,
      clientX: 260,
      clientY: 232,
    });
    dispatchPointer('pointerup', {
      pointerId: 10,
      isPrimary: true,
      clientX: 280,
      clientY: 222,
    });
    await flushUi();
    expect(viewer.textContent).toContain('2 / 2');
    expect(stageImg().getAttribute('alt')).toBe('Slide Two');

    // 4. Clean single-finger swipe right after lifting all fingers navigates back to 1 / 2
    dispatchPointer('pointerdown', {
      pointerId: 12,
      isPrimary: true,
      clientX: 120,
      clientY: 220,
    });
    dispatchPointer('pointerup', {
      pointerId: 12,
      isPrimary: true,
      clientX: 270,
      clientY: 224,
    });
    await flushUi();
    expect(viewer.textContent).toContain('1 / 2');
    expect(stageImg().getAttribute('alt')).toBe('Slide One');
  });

  it('preserves saved progress on pure programmatic jumps, resumes saving on manual detour scrolls, and persists restored positions on return', async () => {
    const {
      target,
      Event,
      mainEl,
      localStorage,
      dispatchPrimaryClick,
      flushUi,
    } = await mountReaderPage({
      content: [
        '<h2 id="intro">Introduction</h2>',
        '<p>Lead copy with <a id="jump-deep" href="#deep-dive">Jump to Deep Dive</a>.</p>',
        '<h2 id="deep-dive">Deep Dive</h2>',
        '<p>Extended section body below the jump target.</p>',
      ].join(''),
    });

    const beforeNavCallbacks = globalThis.__readerPageTestMocks!.beforeNavigate
      .mock.calls as Array<[() => void]>;
    const flushViaBeforeNavigate = () => {
      for (const [cb] of beforeNavCallbacks) {
        cb();
      }
    };
    const readPersistedScrollTop = () => {
      const raw = localStorage.getItem('feed-me-maybe:reading-progress');
      if (!raw) return undefined;
      const parsed = JSON.parse(raw) as Record<
        string,
        { scrollTop: number; ratio: number }
      >;
      return parsed['art-1']?.scrollTop;
    };

    const dispatchScrollFrame = async (nextScrollTop: number) => {
      mainEl!.scrollTop = nextScrollTop;
      mainEl!.dispatchEvent(new Event('scroll'));
      await new Promise((r) => setTimeout(r, 5));
      await flushUi();
    };

    mainEl!.scrollHeight = 3200;
    mainEl!.clientHeight = 800; // maxScroll = 2400
    attachRect(mainEl!, { top: 0, height: 800, bottom: 800 });

    const proseEl = target.querySelector('.prose') as HTMLElement;
    proseEl.getBoundingClientRect = () =>
      ({
        top: 160 - mainEl!.scrollTop,
        bottom: 2960 - mainEl!.scrollTop,
        left: 0,
        right: 680,
        width: 680,
        height: 2800,
        x: 0,
        y: 160 - mainEl!.scrollTop,
        toJSON: () => ({}),
      }) as DOMRect;

    // 1. Reader manually scrolls to 650px -> saved progress records 650
    await dispatchScrollFrame(650);
    flushViaBeforeNavigate();
    expect(readPersistedScrollTop()).toBe(650);

    // 2. Reader clicks #deep-dive -> jumps programmatically to 1800px (650 + 1190 - 40 = 1800).
    //    Settling at the 1800px landing spot without manual follow-up scrolling preserves 650px!
    const deepHeading = target.querySelector(
      '#user-content-deep-dive',
    ) as HTMLElement;
    attachRect(deepHeading, { top: 1190, height: 40, bottom: 1230 });
    const jumpLink = target.querySelector(
      '#user-content-jump-deep',
    ) as HTMLAnchorElement;

    dispatchPrimaryClick(jumpLink);
    await flushUi();
    expect(mainEl!.scrollTop).toBe(1800);
    expect(target.querySelector('[data-reader-return-pill]')).not.toBeNull();

    await dispatchScrollFrame(1800);
    flushViaBeforeNavigate();
    expect(readPersistedScrollTop()).toBe(650);

    // 3. Reader manually scrolls further down to 2050px while return pill stays available ->
    //    saved progress resumes updating to 2050px (and stays resumed even if scrolling back through 1800px).
    await dispatchScrollFrame(2050);
    flushViaBeforeNavigate();
    expect(target.querySelector('[data-reader-return-pill]')).not.toBeNull();
    expect(readPersistedScrollTop()).toBe(2050);

    await dispatchScrollFrame(1800);
    flushViaBeforeNavigate();
    expect(readPersistedScrollTop()).toBe(1800);

    // 4. Clicking Back to reading restores 650px and persists the restored 650px position
    const backBtn = target.querySelector(
      '[data-reader-return-pill] .reader-return-pill-action',
    ) as HTMLButtonElement;
    backBtn.click();
    await flushUi();
    flushViaBeforeNavigate();

    expect(mainEl!.scrollTop).toBe(650);
    expect(target.querySelector('[data-reader-return-pill]')).toBeNull();
    expect(readPersistedScrollTop()).toBe(650);
  });

  it('makes [ outline shortcut symmetric for focus and detour return, collapses detour-opened outline on return, and clears [data-reader-return-pill] during TTS', async () => {
    const {
      target,
      document,
      Event,
      mainEl,
      focusCalls,
      focusMainContent,
      dispatchPrimaryClick,
      triggerShortcut,
      flushUi,
    } = await mountReaderPage({
      content: [
        '<h2 id="intro">Introduction</h2>',
        '<p>Opening paragraph with <a id="inline-ref" href="#architecture">inline link</a>.</p>',
        '<h2 id="architecture">Architecture</h2>',
        '<p id="spoken-near-pill">Paragraph spoken near the floating return pill.</p>',
        '<h2 id="benchmarks">Benchmarks</h2>',
        '<p>Closing benchmark paragraph.</p>',
      ].join(''),
    });

    mainEl!.scrollHeight = 3600;
    mainEl!.clientHeight = 800;
    attachRect(mainEl!, { top: 0, height: 800, bottom: 800 });

    const outlineNav = target.querySelector(
      'nav[aria-label="Table of contents"]',
    ) as HTMLElement;
    const outlineToggleBtn = outlineNav.querySelector(
      'button[aria-controls="reader-outline-list"]',
    ) as HTMLButtonElement;
    const proseEl = target.querySelector('.prose') as HTMLElement;
    const introHeading = target.querySelector(
      '#user-content-intro',
    ) as HTMLElement;
    const archHeading = target.querySelector(
      '#user-content-architecture',
    ) as HTMLElement;
    const benchHeading = target.querySelector(
      '#user-content-benchmarks',
    ) as HTMLElement;
    const inlineRef = target.querySelector(
      '#user-content-inline-ref',
    ) as HTMLAnchorElement;

    const getOutlineHeight = () =>
      target.querySelector('#reader-outline-list') ? 240 : 42;

    outlineNav.getBoundingClientRect = () => {
      const top = 374 - mainEl!.scrollTop;
      const height = getOutlineHeight();
      return {
        top,
        bottom: top + height,
        left: 0,
        right: 680,
        width: 680,
        height,
        x: 0,
        y: top,
        toJSON: () => ({}),
      } as DOMRect;
    };
    proseEl.getBoundingClientRect = () => {
      const proseDocTop = 374 + getOutlineHeight() + 24;
      const top = proseDocTop - mainEl!.scrollTop;
      return {
        top,
        bottom: top + 2800,
        left: 0,
        right: 680,
        width: 680,
        height: 2800,
        x: 0,
        y: top,
        toJSON: () => ({}),
      } as DOMRect;
    };
    introHeading.getBoundingClientRect = () => {
      const top = 460 + (getOutlineHeight() - 42) - mainEl!.scrollTop;
      return {
        top,
        bottom: top + 36,
        left: 0,
        right: 680,
        width: 680,
        height: 36,
        x: 0,
        y: top,
        toJSON: () => ({}),
      } as DOMRect;
    };
    archHeading.getBoundingClientRect = () => {
      const top = 1480 + (getOutlineHeight() - 42) - mainEl!.scrollTop;
      return {
        top,
        bottom: top + 36,
        left: 0,
        right: 680,
        width: 680,
        height: 36,
        x: 0,
        y: top,
        toJSON: () => ({}),
      } as DOMRect;
    };
    benchHeading.getBoundingClientRect = () => {
      const top = 2500 + (getOutlineHeight() - 42) - mainEl!.scrollTop;
      return {
        top,
        bottom: top + 36,
        left: 0,
        right: 680,
        width: 680,
        height: 36,
        x: 0,
        y: top,
        toJSON: () => ({}),
      } as DOMRect;
    };

    // 1. On-screen '[' near top: opens outline and focuses first/active anchor; second '[' collapses and focuses toggle button
    mainEl!.scrollTop = 0;
    mainEl!.dispatchEvent(new Event('scroll'));
    await new Promise((r) => setTimeout(r, 5));
    await flushUi();
    expect(triggerShortcut('[').handled).toBe(true);
    await flushUi();

    const firstTocLink = target.querySelector(
      '#reader-outline-list a[href="#user-content-intro"]',
    ) as HTMLAnchorElement;
    expect(firstTocLink).not.toBeNull();
    expect(document.activeElement).toBe(firstTocLink);
    expect(target.querySelector('[data-reader-return-pill]')).toBeNull();

    expect(triggerShortcut('[').handled).toBe(true);
    await flushUi();
    expect(target.querySelector('#reader-outline-list')).toBeNull();
    expect(document.activeElement).toBe(outlineToggleBtn);

    // 2. Scrolled deep at 1500px (outline off-screen above, #architecture active):
    //    '[' opens outline, scrolls to 350px (374 - 24), shows return pill, and focuses active #architecture link!
    mainEl!.scrollTop = 1500;
    mainEl!.dispatchEvent(new Event('scroll'));
    await new Promise((r) => setTimeout(r, 5));
    await flushUi();

    inlineRef.focus();
    focusCalls.length = 0;
    expect(triggerShortcut('[').handled).toBe(true);
    await flushUi();

    expect(mainEl!.scrollTop).toBe(350);
    expect(target.querySelector('[data-reader-return-pill]')).not.toBeNull();
    const activeArchLink = target.querySelector(
      '#reader-outline-list a[href="#user-content-architecture"]',
    ) as HTMLAnchorElement;
    expect(activeArchLink?.getAttribute('aria-current')).toBe('location');
    expect(document.activeElement).toBe(activeArchLink);

    // Pressing '[' again closes the outline detour symmetrically: collapses outlineOpen, clears return pill,
    // restores exact 1500px scrollTop (not shifted by +198px!), and restores focus to inlineRef!
    expect(triggerShortcut('[').handled).toBe(true);
    await flushUi();

    expect(target.querySelector('#reader-outline-list')).toBeNull();
    expect(outlineToggleBtn.getAttribute('aria-expanded')).toBe('false');
    expect(target.querySelector('[data-reader-return-pill]')).toBeNull();
    expect(mainEl!.scrollTop).toBe(1500);
    expect(document.activeElement).toBe(inlineRef);

    // 3. When '[' opens an outline detour without a prior focused element (document.body),
    //    closing via '[' restores 1500px and routes focus to main content via shortcutShell.focusMainContent()
    inlineRef.blur();
    expect(document.activeElement).toBe(document.body);
    focusMainContent.mockClear();

    expect(triggerShortcut('[').handled).toBe(true);
    await flushUi();
    expect(target.querySelector('#reader-outline-list')).not.toBeNull();

    expect(triggerShortcut('[').handled).toBe(true);
    await flushUi();
    expect(target.querySelector('#reader-outline-list')).toBeNull();
    expect(mainEl!.scrollTop).toBe(1500);
    expect(focusMainContent).toHaveBeenCalledTimes(1);

    // 4. Opening outline via '[', jumping to #benchmarks, and clicking Back to reading ALSO collapses outlineOpen
    //    and while return pill is visible during active TTS, spoken comfort band clears [data-reader-return-pill]
    expect(triggerShortcut('[').handled).toBe(true);
    await flushUi();
    const benchTocLink = target.querySelector(
      '#reader-outline-list a[href="#user-content-benchmarks"]',
    ) as HTMLAnchorElement;
    dispatchPrimaryClick(benchTocLink);
    await flushUi();

    const returnPill = target.querySelector(
      '[data-reader-return-pill]',
    ) as HTMLElement;
    expect(returnPill).not.toBeNull();
    expect(target.querySelector('#reader-outline-list')).not.toBeNull();

    // Verify active TTS comfort band clears visible [data-reader-return-pill] (top=600 -> limit=584)
    const actionBar = target.querySelector('.reader-action-bar') as HTMLElement;
    attachRect(actionBar, { top: 680, height: 104, bottom: 784 });
    attachRect(returnPill, { top: 600, height: 40, bottom: 640 });
    const spokenNearPill = target.querySelector(
      '#user-content-spoken-near-pill',
    ) as HTMLElement;
    // Bottom 595 is above actionBar-16 (664) but overlaps returnPill comfort margin (600-16 = 584) -> must scroll!
    attachRect(spokenNearPill, { top: 545, height: 50, bottom: 595 });

    mainEl!.scrollTo.mockClear();
    const readAloudBtn = target.querySelector(
      '.reader-bar-primary button[aria-label="Read article aloud"]',
    ) as HTMLButtonElement;
    readAloudBtn.click();
    await flushUi();

    const nextSpeechBtn = target.querySelector(
      '.reader-tts-controls button[aria-label="Next spoken block"]',
    ) as HTMLButtonElement;
    while (spokenNearPill.getAttribute('data-tts-active') !== 'true') {
      mainEl!.scrollTo.mockClear();
      nextSpeechBtn.click();
      await flushUi();
    }
    expect(mainEl!.scrollTo).toHaveBeenCalled();

    // Clicking Back to reading collapses outlineOpen and restores 1500px
    const backBtn = returnPill.querySelector(
      '.reader-return-pill-action',
    ) as HTMLButtonElement;
    backBtn.click();
    await flushUi();

    expect(target.querySelector('#reader-outline-list')).toBeNull();
    expect(target.querySelector('[data-reader-return-pill]')).toBeNull();
    expect(mainEl!.scrollTop).toBe(1500);
  });

  it('switches between Feed HTML, Full text, and Archive tabs with sanitized HTML and archive_title, navigates to /feeds/[id] on F, and shows Edit CSS selectors on extraction error', async () => {
    const longFeedHtml = `<p>Original <strong>sanitized feed HTML</strong> ${'with extra feed paragraphs exceeding five hundred plain text characters '.repeat(10)}</p>`;
    const { target, flushUi, triggerShortcut } = await mountReaderPage({
      pageUrl: 'http://localhost/articles/art-1?mode=app',
      title: 'Original Feed Headline',
      summary: 'Short 500-char plain text summary only.',
      content: '<p>Extracted publisher full-text body.</p>',
      pageDataOverrides: {
        effectiveMode: 'app',
        archiveFailed: false,
      },
      articleOverrides: {
        feed_id: 'feed-77',
        feed_title: 'Deep Tech Weekly',
        feed_content: longFeedHtml,
        archive_content: '<p>Archived mirror snapshot HTML body.</p>',
        archive_title: 'Archived Snapshot Headline',
        archive_url: 'https://archive.ph/snap-77',
        body_origin: 'crawled',
      },
      fetchImpl: async (input) => {
        if (String(input) === '/api/articles/art-1/content') {
          return Response.json(
            {
              error: 'CSS selector did not match any content on page',
              alreadyFullText: false,
            },
            { status: 422 },
          );
        }
        return Response.json({ ok: true });
      },
    });

    const getTab = (label: string) =>
      Array.from(
        target.querySelectorAll<HTMLButtonElement>(
          '[role="tablist"][aria-label="Article content source"] [role="tab"]',
        ),
      ).find((b) => b.textContent?.trim() === label)!;

    // Initial state: Full text active
    expect(getTab('Full text').getAttribute('aria-selected')).toBe('true');
    expect(target.querySelector('h1')?.textContent?.trim()).toBe(
      'Original Feed Headline',
    );
    expect(target.textContent).toContain('Extracted publisher full-text body.');

    // Switch to Feed HTML -> renders full sanitized HTML (not 500-char plain summary)
    getTab('Feed HTML').click();
    await flushUi();
    expect(getTab('Feed HTML').getAttribute('aria-selected')).toBe('true');
    expect(target.querySelector('article strong')?.textContent).toBe(
      'sanitized feed HTML',
    );
    expect(target.textContent).not.toContain(
      'Short 500-char plain text summary only.',
    );

    // Switch to Archive -> renders archive_content and archive_title in h1
    getTab('Archive').click();
    await flushUi();
    expect(getTab('Archive').getAttribute('aria-selected')).toBe('true');
    expect(target.querySelector('h1')?.textContent?.trim()).toBe(
      'Archived Snapshot Headline',
    );
    expect(target.textContent).toContain('Archived mirror snapshot HTML body.');

    // Trigger Refresh full text -> 422 error alert renders Edit CSS selectors link
    getTab('Full text').click();
    await flushUi();
    const refreshBtn = Array.from(
      target.querySelectorAll<HTMLButtonElement>('article button'),
    ).find((b) => b.textContent?.trim() === 'Refresh full text')!;
    refreshBtn.click();
    await flushUi();

    const editSelectorLink = target.querySelector<HTMLAnchorElement>(
      'a[href="/feeds/feed-77?settings=1#feed-css-selector-help"]',
    );
    expect(editSelectorLink).not.toBeNull();
    expect(editSelectorLink?.textContent?.trim()).toBe('Edit CSS selectors');

    // Shift+F navigates directly to parent feed
    const gotoMock = globalThis.__readerPageTestMocks!.goto;
    gotoMock.mockClear();
    const { handled } = triggerShortcut('F', { shiftKey: true });
    expect(handled).toBe(true);
    await flushUi();
    expect(gotoMock).toHaveBeenCalledWith('/feeds/feed-77');
  });

  it('shows Archive tab in app mode when has_archive_content is true and loads stored archive on first click with force omitted', async () => {
    const contentRequests: Array<{ url: string; body: unknown }> = [];
    const { target, flushUi } = await mountReaderPage({
      pageUrl: 'http://localhost/articles/art-lazy-arch?mode=app',
      title: 'Original App Headline',
      summary: 'Feed summary text.',
      content: '<p>Original feed body in app mode.</p>',
      pageDataOverrides: {
        effectiveMode: 'app',
        archiveFailed: false,
      },
      articleOverrides: {
        id: 'art-lazy-arch',
        body_origin: 'full',
        archive_content: undefined,
        has_archive_content: true,
        archive_title: 'Stored Archive Headline',
        archive_url: 'https://archive.ph/lazy-1',
      },
      fetchImpl: async (input, init) => {
        const url = String(input);
        if (url === '/api/articles/art-lazy-arch/content') {
          const parsedBody =
            typeof init?.body === 'string' ? JSON.parse(init.body) : null;
          contentRequests.push({ url, body: parsedBody });
          return Response.json({
            content: '<p>Lazy-loaded stored archive HTML body.</p>',
            archiveContent: '<p>Lazy-loaded stored archive HTML body.</p>',
            archiveTitle: 'Stored Archive Headline',
            archiveUrl: 'https://archive.ph/lazy-1',
            ai_summary: null,
          });
        }
        return Response.json({ ok: true });
      },
    });

    const getTab = (label: string) =>
      Array.from(
        target.querySelectorAll<HTMLButtonElement>(
          '[role="tablist"][aria-label="Article content source"] [role="tab"]',
        ),
      ).find((b) => b.textContent?.trim() === label);

    const archiveTab = getTab('Archive');
    expect(archiveTab).toBeDefined();
    expect(archiveTab?.getAttribute('aria-selected')).toBe('false');

    // First click fetches stored archive without force: true
    archiveTab!.click();
    await flushUi();
    expect(contentRequests).toEqual([
      {
        url: '/api/articles/art-lazy-arch/content',
        body: { mode: 'archive' },
      },
    ]);
    expect(getTab('Archive')?.getAttribute('aria-selected')).toBe('true');
    expect(target.querySelector('h1')?.textContent?.trim()).toBe(
      'Stored Archive Headline',
    );
    expect(target.textContent).toContain(
      'Lazy-loaded stored archive HTML body.',
    );

    // Switching away and back reuses loaded archive without re-fetching
    getTab('Feed HTML')!.click();
    await flushUi();
    getTab('Archive')!.click();
    await flushUi();
    expect(contentRequests).toHaveLength(1);
  });

  it('exposes complete source tablist/tabpanel ARIA semantics, roving tabindex, manual keyboard navigation, and conditional overflow Outline aria-controls', async () => {
    const fetchMock = vi.fn(async () => Response.json({ ok: true }));
    const { target, flushUi, triggerShortcut } = await mountReaderPage({
      pageUrl: 'http://localhost/articles/art-1?mode=app',
      title: 'Accessible Reader Article',
      summary: 'Summary text.',
      content:
        '<h2>First Section</h2><p>Paragraph one for reading.</p><h2>Second Section</h2><p>Paragraph two for reading.</p>',
      pageDataOverrides: {
        effectiveMode: 'app',
        archiveFailed: false,
      },
      articleOverrides: {
        feed_content:
          '<h2>Feed Intro</h2><p>Original feed body.</p><h2>Feed Details</h2><p>More feed text.</p>',
        archive_content: null,
        body_origin: 'crawled',
      },
      fetchImpl: fetchMock,
    });

    const tablist = target.querySelector<HTMLElement>(
      '[role="tablist"][aria-label="Article content source"]',
    )!;
    const feedTab = target.querySelector<HTMLButtonElement>(
      '#reader-source-tab-feed',
    )!;
    const fullTab = target.querySelector<HTMLButtonElement>(
      '#reader-source-tab-full',
    )!;
    const archiveTab = target.querySelector<HTMLButtonElement>(
      '#reader-source-tab-archive',
    )!;
    const panel = target.querySelector<HTMLElement>('#reader-article-panel')!;

    expect(tablist).not.toBeNull();
    expect(feedTab).not.toBeNull();
    expect(fullTab).not.toBeNull();
    expect(archiveTab).not.toBeNull();
    expect(panel).not.toBeNull();

    // Initial active source is 'full'
    expect(feedTab.getAttribute('aria-controls')).toBe('reader-article-panel');
    expect(fullTab.getAttribute('aria-controls')).toBe('reader-article-panel');
    expect(archiveTab.getAttribute('aria-controls')).toBe(
      'reader-article-panel',
    );
    expect(feedTab.getAttribute('tabindex')).toBe('-1');
    expect(fullTab.getAttribute('tabindex')).toBe('0');
    expect(archiveTab.getAttribute('tabindex')).toBe('-1');
    expect(panel.getAttribute('role')).toBe('tabpanel');
    expect(panel.getAttribute('aria-labelledby')).toBe(
      'reader-source-tab-full',
    );

    // Keyboard navigation moves focus with wrap-around and keeps manual activation (no fetch)
    fetchMock.mockClear();
    fullTab.focus();
    expect(document.activeElement).toBe(fullTab);

    const rightEvent = new KeyboardEvent('keydown', {
      key: 'ArrowRight',
      bubbles: true,
      cancelable: true,
    });
    fullTab.dispatchEvent(rightEvent);
    expect(rightEvent.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(archiveTab);
    expect(fullTab.getAttribute('aria-selected')).toBe('true');
    expect(archiveTab.getAttribute('aria-selected')).toBe('false');
    expect(fetchMock).not.toHaveBeenCalled();

    // Wrap from Archive -> Feed HTML
    const wrapRightEvent = new KeyboardEvent('keydown', {
      key: 'ArrowRight',
      bubbles: true,
      cancelable: true,
    });
    archiveTab.dispatchEvent(wrapRightEvent);
    expect(wrapRightEvent.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(feedTab);

    // Wrap from Feed HTML -> Archive via ArrowLeft
    const wrapLeftEvent = new KeyboardEvent('keydown', {
      key: 'ArrowLeft',
      bubbles: true,
      cancelable: true,
    });
    feedTab.dispatchEvent(wrapLeftEvent);
    expect(wrapLeftEvent.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(archiveTab);

    // Home -> Feed HTML, End -> Archive
    const homeEvent = new KeyboardEvent('keydown', {
      key: 'Home',
      bubbles: true,
      cancelable: true,
    });
    archiveTab.dispatchEvent(homeEvent);
    expect(homeEvent.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(feedTab);

    const endEvent = new KeyboardEvent('keydown', {
      key: 'End',
      bubbles: true,
      cancelable: true,
    });
    feedTab.dispatchEvent(endEvent);
    expect(endEvent.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(archiveTab);
    expect(fetchMock).not.toHaveBeenCalled();

    // Clicking Feed HTML updates roving tabindex and panel aria-labelledby
    feedTab.click();
    await flushUi();
    expect(feedTab.getAttribute('tabindex')).toBe('0');
    expect(fullTab.getAttribute('tabindex')).toBe('-1');
    expect(archiveTab.getAttribute('tabindex')).toBe('-1');
    expect(panel.getAttribute('aria-labelledby')).toBe(
      'reader-source-tab-feed',
    );

    // Overflow menu Outline button omits aria-controls while #reader-outline-list is unmounted
    const overflowOutlineBtn = target.querySelector<HTMLButtonElement>(
      '#reader-more-actions button[title="Jump to table of contents"]',
    )!;
    expect(overflowOutlineBtn).not.toBeNull();
    expect(target.querySelector('#reader-outline-list')).toBeNull();
    expect(overflowOutlineBtn.hasAttribute('aria-controls')).toBe(false);

    // Opening the inline table of contents mounts #reader-outline-list and links aria-controls
    const inlineOutlineToggle = target.querySelector<HTMLButtonElement>(
      'nav[aria-label="Table of contents"] > button',
    )!;
    inlineOutlineToggle.click();
    await flushUi();
    expect(target.querySelector('#reader-outline-list')).not.toBeNull();
    expect(overflowOutlineBtn.getAttribute('aria-controls')).toBe(
      'reader-outline-list',
    );

    // During active Read Aloud, ArrowLeft/ArrowRight shortcuts do not intercept focused source tabs
    const readAloudBtn = target.querySelector<HTMLButtonElement>(
      '.reader-bar-primary button[aria-label="Read article aloud"]',
    )!;
    readAloudBtn.click();
    await flushUi();
    feedTab.focus();
    expect(triggerShortcut('ArrowRight', { target: feedTab }).handled).toBe(
      false,
    );
    expect(triggerShortcut('ArrowLeft', { target: feedTab }).handled).toBe(
      false,
    );
  });

  it('omits role="tabpanel" and aria-labelledby on #reader-article-panel when the source switcher is hidden', async () => {
    const { target } = await mountReaderPage({
      pageUrl: 'http://localhost/articles/art-1?mode=app',
      title: 'Single Source Article',
      summary: null,
      content: '<p>Feed-only body content.</p>',
      pageDataOverrides: {
        effectiveMode: 'app',
        archiveFailed: false,
      },
      articleOverrides: {
        feed_content: '<p>Feed-only body content.</p>',
        archive_content: null,
        body_origin: 'feed',
      },
    });

    expect(
      target.querySelector(
        '[role="tablist"][aria-label="Article content source"]',
      ),
    ).toBeNull();
    const panel = target.querySelector<HTMLElement>('#reader-article-panel')!;
    expect(panel).not.toBeNull();
    expect(panel.hasAttribute('role')).toBe(false);
    expect(panel.hasAttribute('aria-labelledby')).toBe(false);
  });

  it('surfaces non-duplicate img[title] captions below inline images and in the lightbox without duplicating figcaption', async () => {
    const comicContent = [
      '<p><img src="https://imgs.xkcd.com/comics/standards.png" alt="Standards" title="Fortunately, the charging one has been solved."></p>',
      '<figure><img src="https://example.com/dup.png" alt="Dup" title="Same caption"><figcaption>Same caption</figcaption></figure>',
      '<figure><img src="https://example.com/diff.png" alt="Diff" title="Extra punchline"><figcaption>Figure 2</figcaption></figure>',
    ].join('');

    const { target, flushUi } = await mountReaderPage({
      pageUrl: 'http://localhost/articles/art-1?mode=app',
      title: 'Standards',
      summary: null,
      content: '<p>Full text without images.</p>',
      pageDataOverrides: {
        effectiveMode: 'app',
        archiveFailed: false,
      },
      articleOverrides: {
        feed_content: comicContent,
        archive_content: null,
        body_origin: 'crawled',
      },
    });

    // Switch to Feed HTML tab where the comic images live
    const feedTab = target.querySelector<HTMLButtonElement>(
      '#reader-source-tab-feed',
    )!;
    const fullTab = target.querySelector<HTMLButtonElement>(
      '#reader-source-tab-full',
    )!;
    expect(feedTab).not.toBeNull();
    feedTab.click();
    await flushUi();

    const captions = Array.from(
      target.querySelectorAll<HTMLElement>('[data-image-title-caption="true"]'),
    );
    expect(captions.map((el) => el.textContent)).toEqual([
      'Fortunately, the charging one has been solved.',
      'Extra punchline',
    ]);
    for (const captionEl of captions) {
      expect(captionEl.hasAttribute('data-tts-ignore')).toBe(true);
    }

    // Open lightbox on the first image and verify title caption + title attribute
    const zoomBtn = target.querySelector<HTMLButtonElement>(
      'button[aria-label="Enlarge image: Standards"]',
    )!;
    expect(zoomBtn).not.toBeNull();
    zoomBtn.click();
    await flushUi();

    const lightboxImg = target.querySelector<HTMLImageElement>(
      '[role="dialog"][aria-label="Article image viewer"] img',
    )!;
    expect(lightboxImg).not.toBeNull();
    expect(lightboxImg.getAttribute('title')).toBe(
      'Fortunately, the charging one has been solved.',
    );
    expect(
      target.querySelector('[data-lightbox-keep-open] p')?.textContent?.trim(),
    ).toBe('Fortunately, the charging one has been solved.');

    // Close lightbox and switch back to Full text tab; injected captions must be cleaned up
    const closeBtn = target.querySelector<HTMLButtonElement>(
      '[role="dialog"][aria-label="Article image viewer"] button[aria-label="Close image viewer"]',
    );
    closeBtn?.click();
    fullTab.click();
    await flushUi();
    expect(
      target.querySelectorAll('[data-image-title-caption="true"]'),
    ).toHaveLength(0);
  });

  it('flushes pending local progress and reading_checkpoint with keepalive on document visibilitychange hidden and cleans up on unmount', async () => {
    const fetchCalls: Array<{
      url: string;
      init?: RequestInit;
      body: unknown;
    }> = [];
    const { mainEl, Event, flushUi, unmountPage } = await mountReaderPage({
      articleOverrides: {
        id: 'art-vis-flush',
        saved: true,
        read: false,
      },
      content: '<h2 id="sec-a">Section A</h2><p>Body content</p>',
      fetchImpl: async (input, init) => {
        const url = typeof input === 'string' ? input : input.toString();
        const body =
          typeof init?.body === 'string' ? JSON.parse(init.body) : null;
        fetchCalls.push({ url, init, body });
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    });

    Object.defineProperty(mainEl!, 'scrollHeight', {
      configurable: true,
      get: () => 2000,
    });
    Object.defineProperty(mainEl!, 'clientHeight', {
      configurable: true,
      get: () => 1000,
    });

    // Wait briefly for initial restore to settle, then scroll within the 1s debounce window
    await new Promise((r) => setTimeout(r, 90));
    mainEl!.scrollTop = 420;
    mainEl!.dispatchEvent(new Event('scroll'));
    await new Promise((r) => setTimeout(r, 30));
    await flushUi();

    // Visible transition should NOT flush yet
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => 'visible',
    });
    document.dispatchEvent(new Event('visibilitychange'));
    await flushUi();
    expect(
      fetchCalls.filter(
        (c) =>
          (c.body as { type?: string } | null)?.type === 'reading_checkpoint',
      ),
    ).toHaveLength(0);

    // Hidden transition flushes local progress and sends reading_checkpoint with keepalive: true immediately
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => 'hidden',
    });
    document.dispatchEvent(new Event('visibilitychange'));
    await flushUi();

    const stored = JSON.parse(
      localStorage.getItem('feed-me-maybe:reading-progress') ?? '{}',
    ) as Record<string, { ratio: number; scrollTop: number }>;
    expect(stored['art-vis-flush']).toEqual(
      expect.objectContaining({ ratio: 0.42, scrollTop: 420 }),
    );

    const checkpointCalls = fetchCalls.filter(
      (c) =>
        c.url === '/api/interactions' &&
        (c.body as { type?: string } | null)?.type === 'reading_checkpoint',
    );
    expect(checkpointCalls).toHaveLength(1);
    expect(checkpointCalls[0]?.init?.keepalive).toBe(true);
    expect(checkpointCalls[0]?.body).toEqual(
      expect.objectContaining({
        articleId: 'art-vis-flush',
        type: 'reading_checkpoint',
        ratio: 0.42,
      }),
    );

    // Unmount cleans up visibilitychange listener without errors
    await unmountPage();
    document.dispatchEvent(new Event('visibilitychange'));
  });

  it('renders native audio and video enclosure players with preload="none" and download links, and hides them when absent or unsafe', async () => {
    const audioMounted = await mountReaderPage({
      articleOverrides: {
        id: 'art-audio-enc',
        enclosure_url: 'https://cdn.example.com/episodes/ep1.mp3',
        enclosure_type: 'audio/mpeg',
        enclosure_length: 15 * 1024 * 1024,
      },
      content: '<p>Episode show notes</p>',
    });

    const audioSection = audioMounted.target.querySelector(
      '#reader-enclosure-player',
    );
    expect(audioSection).not.toBeNull();
    expect(audioSection?.querySelector('audio')).toBeNull();
    const audioBar = audioSection?.querySelector('#reader-enclosure-audio-bar');
    expect(audioBar).not.toBeNull();
    expect(audioBar?.getAttribute('data-enclosure-url')).toBe(
      'https://cdn.example.com/episodes/ep1.mp3',
    );
    expect(
      audioSection?.querySelector('#reader-enclosure-play-toggle'),
    ).not.toBeNull();
    expect(audioSection?.querySelector('video')).toBeNull();

    const audioDownload = audioSection?.querySelector<HTMLAnchorElement>('a');
    expect(audioDownload?.getAttribute('href')).toBe(
      'https://cdn.example.com/episodes/ep1.mp3',
    );
    expect(audioDownload?.getAttribute('rel')).toBe('noopener noreferrer');
    expect(audioDownload?.textContent).toContain('Download (15 MB)');
    await audioMounted.unmountPage();

    const videoMounted = await mountReaderPage({
      articleOverrides: {
        id: 'art-video-enc',
        enclosure_url: 'https://cdn.example.com/videos/demo.mp4',
        enclosure_type: 'video/mp4',
        enclosure_length: null,
      },
      content: '<p>Video notes</p>',
    });

    const videoSection = videoMounted.target.querySelector(
      '#reader-enclosure-player',
    );
    expect(videoSection).not.toBeNull();
    const videoEl = videoSection?.querySelector('video');
    expect(videoEl).not.toBeNull();
    expect(videoEl?.hasAttribute('controls')).toBe(true);
    expect(videoEl?.getAttribute('preload')).toBe('none');
    expect(videoEl?.getAttribute('src')).toBe(
      'https://cdn.example.com/videos/demo.mp4',
    );
    expect(videoSection?.querySelector('audio')).toBeNull();

    const videoDownload = videoSection?.querySelector<HTMLAnchorElement>('a');
    expect(videoDownload?.getAttribute('href')).toBe(
      'https://cdn.example.com/videos/demo.mp4',
    );
    expect(videoDownload?.getAttribute('rel')).toBe('noopener noreferrer');
    expect(videoDownload?.textContent?.trim()).toBe('Download');
    await videoMounted.unmountPage();

    const textOnlyMounted = await mountReaderPage({
      articleOverrides: {
        id: 'art-no-enc',
        enclosure_url: null,
        enclosure_type: null,
        enclosure_length: null,
      },
      content: '<p>Regular text article</p>',
    });
    expect(
      textOnlyMounted.target.querySelector('#reader-enclosure-player'),
    ).toBeNull();
    expect(textOnlyMounted.target.querySelector('audio')).toBeNull();
    expect(textOnlyMounted.target.querySelector('video')).toBeNull();
    await textOnlyMounted.unmountPage();

    const unsafeMounted = await mountReaderPage({
      articleOverrides: {
        id: 'art-unsafe-enc',
        enclosure_url: 'javascript:alert(1)',
        enclosure_type: 'audio/mpeg',
        enclosure_length: 1024,
      },
      content: '<p>Unsafe enclosure article</p>',
    });
    expect(
      unsafeMounted.target.querySelector('#reader-enclosure-player'),
    ).toBeNull();
    expect(unsafeMounted.target.querySelector('audio')).toBeNull();
    await unsafeMounted.unmountPage();

    const kindOnlyMounted = await mountReaderPage({
      articleOverrides: {
        id: 'art-kind-only-enc',
        enclosure_url: 'https://example.org/stream/42',
        enclosure_type: null,
        enclosure_kind: 'audio',
        enclosure_length: null,
      },
      content: '<p>Extensionless audio stream</p>',
    });
    const kindOnlyAudioBar = kindOnlyMounted.target.querySelector(
      '#reader-enclosure-audio-bar',
    );
    expect(kindOnlyAudioBar).not.toBeNull();
    expect(kindOnlyAudioBar?.getAttribute('data-enclosure-url')).toBe(
      'https://example.org/stream/42',
    );
    expect(
      kindOnlyMounted.target.querySelector('#reader-enclosure-player audio'),
    ).toBeNull();
    await kindOnlyMounted.unmountPage();

    const genericMimeMounted = await mountReaderPage({
      articleOverrides: {
        id: 'art-generic-mime-enc',
        enclosure_url: 'https://example.org/watch/99',
        enclosure_type: 'application/octet-stream',
        enclosure_kind: 'video',
        enclosure_length: 4 * 1024 * 1024,
      },
      content: '<p>Extensionless video stream</p>',
    });
    const genericMimeVideo = genericMimeMounted.target.querySelector(
      '#reader-enclosure-player video',
    );
    expect(genericMimeVideo).not.toBeNull();
    expect(genericMimeVideo?.getAttribute('src')).toBe(
      'https://example.org/watch/99',
    );
    await genericMimeMounted.unmountPage();
  });

  it('opens an anchored footnote popover without scrolling, supports Jump to footnote with Back to reading pill, and restores focus on Escape without returning to stream', async () => {
    const {
      target,
      mainEl,
      triggerEscape,
      dispatchPrimaryClick,
      flushUi,
      unmountPage,
    } = await mountReaderPage({
      articleOverrides: {
        id: 'art-footnotes',
        url: 'https://example.com/posts/footnotes',
      },
      content: [
        '<p>Main article paragraph with a semantic note<sup><a id="fnref-1" href="#fn-1" role="doc-noteref">1</a></sup> and a legacy note<sup><a id="fnref-2" href="#fn-2">2</a></sup>.</p>',
        '<p>See also <a href="#appendix">the appendix</a>.</p>',
        '<h2 id="appendix">Appendix</h2>',
        '<ol>',
        '<li id="fn-1"><p>First footnote explanation with <a href="https://example.org/cite">citation</a>. <a href="#fnref-1" role="doc-backlink">↩</a></p></li>',
        '<li id="fn-2"><p>Second footnote from legacy markup. <a href="#fnref-2">↩</a></p></li>',
        '</ol>',
      ].join(''),
    });

    const gotoMock = globalThis.__readerPageTestMocks!.goto;
    gotoMock.mockClear();

    mainEl!.scrollTop = 180;
    mainEl!.scrollTo.mockClear();

    const fn1Link = target.querySelector(
      'a[href="#user-content-fn-1"]',
    ) as HTMLAnchorElement;
    const fn2Link = target.querySelector(
      'a[href="#user-content-fn-2"]',
    ) as HTMLAnchorElement;
    const fn1Target = target.querySelector('#user-content-fn-1') as HTMLElement;
    const appendixLink = target.querySelector(
      'a[href="#user-content-appendix"]',
    ) as HTMLAnchorElement;
    const appendixHeading = target.querySelector(
      '#user-content-appendix',
    ) as HTMLElement;

    expect(fn1Link.getAttribute('data-footnote-ref')).toBe('true');
    attachRect(fn1Link, { top: 240, bottom: 260, height: 20, width: 14 });
    attachRect(fn2Link, { top: 240, bottom: 260, height: 20, width: 14 });
    attachRect(fn1Target, { top: 960, bottom: 1000, height: 40 });
    attachRect(appendixHeading, { top: 720, bottom: 760, height: 40 });

    // 1. Click semantic footnote link -> opens inline popover without scrolling mainEl
    fn1Link.focus();
    dispatchPrimaryClick(fn1Link);
    await flushUi();

    const popover = target.querySelector(
      '[data-footnote-popover]',
    ) as HTMLElement;
    expect(popover).not.toBeNull();
    expect(document.activeElement).toBe(
      popover.querySelector('.reader-footnote-popover-close'),
    );
    expect(popover.hasAttribute('data-no-reader-swipe')).toBe(true);
    expect(popover.textContent).toContain('Footnote 1');
    expect(popover.textContent).toContain('First footnote explanation');
    expect(popover.textContent).not.toContain('↩');
    expect(
      popover.querySelector('a[href="https://example.org/cite"]'),
    ).not.toBeNull();
    expect(mainEl!.scrollTo).not.toHaveBeenCalled();
    expect(mainEl!.scrollTop).toBe(180);

    // 2. Press Escape -> closes popover, restores focus to fn1Link, does NOT call returnToStream/goto
    const escapeEv = Object.assign(
      new Event('keydown', { bubbles: true, cancelable: true }),
      { key: 'Escape' },
    ) as unknown as KeyboardEvent;
    expect(triggerEscape(escapeEv)).toBe(true);
    await flushUi();

    expect(target.querySelector('[data-footnote-popover]')).toBeNull();
    expect(document.activeElement).toBe(fn1Link);
    expect(gotoMock).not.toHaveBeenCalled();

    // 3. Click legacy footnote link -> opens popover via fallback heuristic, then click outside to dismiss
    dispatchPrimaryClick(fn2Link);
    await flushUi();
    expect(
      target.querySelector('[data-footnote-popover]')?.textContent,
    ).toContain('Second footnote from legacy markup.');

    const proseParagraph = target.querySelector('article p') as HTMLElement;
    proseParagraph.dispatchEvent(
      new MouseEvent('click', { bubbles: true, cancelable: true }),
    );
    await flushUi();
    expect(target.querySelector('[data-footnote-popover]')).toBeNull();

    // 4. Reopen fn1 popover and click "Jump to footnote" -> closes popover, scrolls to target, shows Back to reading pill
    dispatchPrimaryClick(fn1Link);
    await flushUi();
    const jumpBtn = target.querySelector(
      '[data-footnote-jump]',
    ) as HTMLButtonElement;
    expect(jumpBtn).not.toBeNull();
    jumpBtn.click();
    await flushUi();

    expect(target.querySelector('[data-footnote-popover]')).toBeNull();
    expect(mainEl!.scrollTo).toHaveBeenCalled();
    expect(target.querySelector('[data-reader-return-pill]')).not.toBeNull();

    // 5. Clicking a non-footnote heading link still skips the popover and scrolls directly
    mainEl!.scrollTo.mockClear();
    dispatchPrimaryClick(appendixLink);
    await flushUi();
    expect(target.querySelector('[data-footnote-popover]')).toBeNull();
    expect(mainEl!.scrollTo).toHaveBeenCalled();

    await unmountPage();
  });

  it('switches directly between footnote popovers, toggles closed on same trigger, and routes internal fragment links inside popover bodies', async () => {
    const { target, mainEl, dispatchPrimaryClick, flushUi, unmountPage } =
      await mountReaderPage({
        articleOverrides: {
          id: 'art-footnotes-switching',
          url: 'https://example.com/posts/footnotes',
        },
        content: [
          '<p>Main article paragraph with a semantic note<sup><a id="fnref-1" href="#fn-1" role="doc-noteref">1</a></sup> and a second note<sup><a id="fnref-2" href="#fn-2" role="doc-noteref">2</a></sup>.</p>',
          '<h2 id="appendix">Appendix</h2>',
          '<ol>',
          '<li id="fn-1"><p>First footnote explanation with <a href="https://example.org/cite">citation</a> and <a href="#appendix">the appendix</a>. <a href="#fnref-1" role="doc-backlink">↩</a></p></li>',
          '<li id="fn-2"><p>Second footnote explanation. <a href="#fnref-2" role="doc-backlink">↩</a></p></li>',
          '</ol>',
        ].join(''),
      });

    mainEl!.scrollTop = 180;
    mainEl!.scrollTo.mockClear();

    const fn1Link = target.querySelector(
      'a[href="#user-content-fn-1"]',
    ) as HTMLAnchorElement;
    const fn2Link = target.querySelector(
      'a[href="#user-content-fn-2"]',
    ) as HTMLAnchorElement;
    const appendixHeading = target.querySelector(
      '#user-content-appendix',
    ) as HTMLElement;

    attachRect(fn1Link, { top: 240, bottom: 260, height: 20, width: 14 });
    attachRect(fn2Link, { top: 240, bottom: 260, height: 20, width: 14 });
    attachRect(appendixHeading, { top: 720, bottom: 760, height: 40 });

    // 1. Open fn1 popover, then click fn2Link directly without pressing Escape -> switches popover
    dispatchPrimaryClick(fn1Link);
    await flushUi();
    expect(
      target.querySelector('[data-footnote-popover]')?.textContent,
    ).toContain('First footnote explanation');

    dispatchPrimaryClick(fn2Link);
    await flushUi();
    const switchedPopover = target.querySelector(
      '[data-footnote-popover]',
    ) as HTMLElement;
    expect(switchedPopover).not.toBeNull();
    expect(switchedPopover.textContent).toContain('Footnote 2');
    expect(switchedPopover.textContent).toContain(
      'Second footnote explanation',
    );
    expect(switchedPopover.textContent).not.toContain(
      'First footnote explanation',
    );
    expect(mainEl!.scrollTo).not.toHaveBeenCalled();

    // 2. Clicking the active trigger (fn2Link) again toggles popover closed and restores focus
    dispatchPrimaryClick(fn2Link);
    await flushUi();
    expect(target.querySelector('[data-footnote-popover]')).toBeNull();
    expect(document.activeElement).toBe(fn2Link);

    // 3. Reopen fn1 popover -> external link and modifier-clicked internal link remain unhandled
    dispatchPrimaryClick(fn1Link);
    await flushUi();
    const popoverBody = target.querySelector(
      '.reader-footnote-popover-body',
    ) as HTMLElement;
    expect(popoverBody).not.toBeNull();

    const externalLink = popoverBody.querySelector(
      'a[href="https://example.org/cite"]',
    ) as HTMLAnchorElement;
    const popoverAppendixLink = popoverBody.querySelector(
      'a[href="#user-content-appendix"]',
    ) as HTMLAnchorElement;
    expect(externalLink).not.toBeNull();
    expect(popoverAppendixLink).not.toBeNull();

    const externalClick = dispatchPrimaryClick(externalLink);
    await flushUi();
    expect(externalClick.defaultPrevented).toBe(false);
    expect(target.querySelector('[data-footnote-popover]')).not.toBeNull();
    expect(mainEl!.scrollTo).not.toHaveBeenCalled();

    const modifiedClick = Object.assign(
      new Event('click', { bubbles: true, cancelable: true }),
      {
        button: 0,
        metaKey: true,
        ctrlKey: false,
        shiftKey: false,
        altKey: false,
      },
    );
    popoverAppendixLink.dispatchEvent(modifiedClick);
    await flushUi();
    expect(modifiedClick.defaultPrevented).toBe(false);
    expect(target.querySelector('[data-footnote-popover]')).not.toBeNull();
    expect(mainEl!.scrollTo).not.toHaveBeenCalled();

    // 4. Empty '#' fragment prevents default and keeps popover open without scrolling
    const emptyHashLink = document.createElement('a');
    emptyHashLink.setAttribute('href', '#');
    emptyHashLink.textContent = 'empty hash';
    popoverBody.appendChild(emptyHashLink);
    const emptyHashClick = dispatchPrimaryClick(emptyHashLink);
    await flushUi();
    expect(emptyHashClick.defaultPrevented).toBe(true);
    expect(target.querySelector('[data-footnote-popover]')).not.toBeNull();
    expect(mainEl!.scrollTo).not.toHaveBeenCalled();

    // 5. Unmodified primary click on same-document '#appendix' link closes popover, scrolls, and shows return pill
    const appendixClick = dispatchPrimaryClick(popoverAppendixLink);
    await flushUi();
    expect(appendixClick.defaultPrevented).toBe(true);
    expect(target.querySelector('[data-footnote-popover]')).toBeNull();
    expect(mainEl!.scrollTo).toHaveBeenCalled();
    const returnPill = target.querySelector(
      '[data-reader-return-pill]',
    ) as HTMLElement;
    expect(returnPill).not.toBeNull();

    // Returning from the pill restores focus to the original footnote trigger (fn1Link)
    const returnBtn = returnPill.querySelector('button') as HTMLButtonElement;
    returnBtn.click();
    await flushUi();
    expect(document.activeElement).toBe(fn1Link);

    await unmountPage();
  });

  it('excludes enclosure media players and inline audio/video elements from horizontal reader touch swipes', async () => {
    const dispatchTouchPointer = (
      el: Element,
      type: 'pointerdown' | 'pointermove' | 'pointerup',
      clientX: number,
      clientY = 200,
    ) => {
      const event = Object.assign(
        new Event(type, { bubbles: true, cancelable: true }),
        {
          pointerType: 'touch',
          isPrimary: true,
          clientX,
          clientY,
        },
      );
      el.dispatchEvent(event);
    };

    const getTriageActions = (fetchMock: ReturnType<typeof vi.fn>) =>
      fetchMock.mock.calls
        .filter(([url]) => String(url) === '/api/article-state')
        .map(([, init]) => {
          const body =
            typeof (init as RequestInit | undefined)?.body === 'string'
              ? (JSON.parse((init as RequestInit).body as string) as {
                  action?: string;
                })
              : null;
          return body?.action ?? null;
        })
        .filter(
          (action): action is string =>
            action === 'save' || action === 'hide' || action === 'reject',
        );

    const assertNoSwipeHint = (target: Element) => {
      expect(target.textContent).not.toContain('Release to Save');
      expect(target.textContent).not.toContain('Release to Hide');
      expect(target.textContent).not.toContain('Release to Dislike & Hide');
    };

    const audioMounted = await mountReaderPage({
      articleOverrides: {
        id: 'art-swipe-media',
        enclosure_url: 'https://cdn.example.com/episodes/ep-swipe.mp3',
        enclosure_type: 'audio/mpeg',
        enclosure_length: 8 * 1024 * 1024,
      },
      content: '<p>Regular article prose paragraph.</p>',
    });

    const enclosureSection = audioMounted.target.querySelector(
      '#reader-enclosure-player',
    );
    expect(enclosureSection).not.toBeNull();
    expect(enclosureSection?.hasAttribute('data-no-reader-swipe')).toBe(true);

    const articlePanel = audioMounted.target.querySelector(
      '#reader-article-panel',
    );
    expect(articlePanel).not.toBeNull();

    const inlineAudio = audioMounted.document.createElement('audio');
    inlineAudio.setAttribute('controls', '');
    inlineAudio.setAttribute('src', 'https://cdn.example.com/inline.mp3');
    const inlineVideo = audioMounted.document.createElement('video');
    inlineVideo.setAttribute('controls', '');
    inlineVideo.setAttribute('src', 'https://cdn.example.com/inline.mp4');
    articlePanel!.appendChild(inlineAudio);
    articlePanel!.appendChild(inlineVideo);

    const enclosureAudioBar = enclosureSection?.querySelector(
      '#reader-enclosure-audio-bar',
    );
    const proseParagraph = articlePanel?.querySelector('p');
    expect(enclosureAudioBar).not.toBeNull();
    expect(proseParagraph).not.toBeNull();

    const excludedTargets = [
      enclosureAudioBar!,
      enclosureSection!,
      inlineAudio,
      inlineVideo,
    ];

    for (const el of excludedTargets) {
      for (const deltaX of [120, -120, -200]) {
        dispatchTouchPointer(el, 'pointerdown', 240);
        dispatchTouchPointer(el, 'pointermove', 240 + deltaX);
        await audioMounted.flushUi();
        assertNoSwipeHint(audioMounted.target);
        dispatchTouchPointer(el, 'pointerup', 240 + deltaX);
        await audioMounted.flushUi();
      }
    }

    // Starting on prose and releasing on an excluded media element or enclosure must not fire triage
    for (const endTarget of [enclosureSection!, inlineAudio, inlineVideo]) {
      dispatchTouchPointer(proseParagraph!, 'pointerdown', 240);
      dispatchTouchPointer(proseParagraph!, 'pointermove', 360);
      await audioMounted.flushUi();
      dispatchTouchPointer(endTarget, 'pointerup', 360);
      await audioMounted.flushUi();
    }

    expect(getTriageActions(audioMounted.fetchMock)).toEqual([]);
    await audioMounted.unmountPage();

    const videoMounted = await mountReaderPage({
      articleOverrides: {
        id: 'art-swipe-video-enc',
        enclosure_url: 'https://cdn.example.com/videos/demo-swipe.mp4',
        enclosure_type: 'video/mp4',
        enclosure_length: null,
      },
      content: '<p>Video show notes.</p>',
    });

    const videoSection = videoMounted.target.querySelector(
      '#reader-enclosure-player',
    );
    const enclosureVideo = videoSection?.querySelector('video');
    expect(videoSection?.hasAttribute('data-no-reader-swipe')).toBe(true);
    expect(enclosureVideo).not.toBeNull();

    for (const deltaX of [120, -120, -200]) {
      dispatchTouchPointer(enclosureVideo!, 'pointerdown', 240);
      dispatchTouchPointer(enclosureVideo!, 'pointermove', 240 + deltaX);
      await videoMounted.flushUi();
      assertNoSwipeHint(videoMounted.target);
      dispatchTouchPointer(enclosureVideo!, 'pointerup', 240 + deltaX);
      await videoMounted.flushUi();
    }

    expect(getTriageActions(videoMounted.fetchMock)).toEqual([]);
    await videoMounted.unmountPage();
  });

  it('preserves horizontal touch swipe triage on regular article prose', async () => {
    const dispatchTouchPointer = (
      el: Element,
      type: 'pointerdown' | 'pointermove' | 'pointerup',
      clientX: number,
      clientY = 200,
    ) => {
      const event = Object.assign(
        new Event(type, { bubbles: true, cancelable: true }),
        {
          pointerType: 'touch',
          isPrimary: true,
          clientX,
          clientY,
        },
      );
      el.dispatchEvent(event);
    };

    const getTriageActions = (fetchMock: ReturnType<typeof vi.fn>) =>
      fetchMock.mock.calls
        .filter(([url]) => String(url) === '/api/article-state')
        .map(([, init]) => {
          const body =
            typeof (init as RequestInit | undefined)?.body === 'string'
              ? (JSON.parse((init as RequestInit).body as string) as {
                  action?: string;
                })
              : null;
          return body?.action ?? null;
        })
        .filter(
          (action): action is string =>
            action === 'save' || action === 'hide' || action === 'reject',
        );

    const saveMounted = await mountReaderPage({
      articleOverrides: {
        id: 'art-swipe-prose-save',
        enclosure_url: 'https://cdn.example.com/episodes/ep-prose.mp3',
        enclosure_type: 'audio/mpeg',
      },
      content: '<p>Swipeable article paragraph.</p>',
    });

    const saveProse = saveMounted.target.querySelector(
      '#reader-article-panel p',
    );
    expect(saveProse).not.toBeNull();

    // Right swipe -> Save
    dispatchTouchPointer(saveProse!, 'pointerdown', 100);
    dispatchTouchPointer(saveProse!, 'pointermove', 220);
    await saveMounted.flushUi();
    expect(saveMounted.target.textContent).toContain('Release to Save');
    dispatchTouchPointer(saveProse!, 'pointerup', 220);
    await saveMounted.flushUi();
    expect(getTriageActions(saveMounted.fetchMock)).toEqual(['save']);
    await saveMounted.unmountPage();

    // Left swipe -> Hide
    const hideMounted = await mountReaderPage({
      articleOverrides: {
        id: 'art-swipe-prose-hide',
      },
      content: '<p>Swipeable paragraph for hide.</p>',
    });

    const hideProse = hideMounted.target.querySelector(
      '#reader-article-panel p',
    );
    expect(hideProse).not.toBeNull();

    dispatchTouchPointer(hideProse!, 'pointerdown', 260);
    dispatchTouchPointer(hideProse!, 'pointermove', 140);
    await hideMounted.flushUi();
    expect(hideMounted.target.textContent).toContain('Release to Hide');
    dispatchTouchPointer(hideProse!, 'pointerup', 140);
    await hideMounted.flushUi();
    expect(getTriageActions(hideMounted.fetchMock)).toEqual(['hide']);
    await hideMounted.unmountPage();

    // Long left swipe -> Dislike & Hide
    const dislikeMounted = await mountReaderPage({
      articleOverrides: {
        id: 'art-swipe-prose-dislike',
      },
      content: '<p>Another swipeable paragraph.</p>',
    });

    const dislikeProse = dislikeMounted.target.querySelector(
      '#reader-article-panel p',
    );
    expect(dislikeProse).not.toBeNull();

    dispatchTouchPointer(dislikeProse!, 'pointerdown', 280);
    dispatchTouchPointer(dislikeProse!, 'pointermove', 80);
    await dislikeMounted.flushUi();
    expect(dislikeMounted.target.textContent).toContain(
      'Release to Dislike & Hide',
    );
    dispatchTouchPointer(dislikeProse!, 'pointerup', 80);
    await dislikeMounted.flushUi();

    expect(getTriageActions(dislikeMounted.fetchMock)).toEqual(['reject']);
    await dislikeMounted.unmountPage();
  });

  it('displays an accessible playback error on audio/video error events and clears it on canplay', async () => {
    const audioStore = await import('#lib/stores/audio-player.svelte.ts');
    audioStore.resetAudioPlayerForTests();
    audioStore.configureAudioPlayerForTests({
      mediaSession: null,
      offline: false,
    });

    const mounted = await mountReaderPage({
      articleOverrides: {
        id: 'art-audio-err',
        enclosure_url: 'https://cdn.example.com/episodes/fail.mp3',
        enclosure_type: 'audio/mpeg',
        enclosure_length: 2 * 1024 * 1024,
      },
      content: '<p>Show notes</p>',
    });

    expect(
      mounted.target.querySelector('#reader-enclosure-offline-hint'),
    ).toBeNull();
    expect(
      mounted.target.querySelector('#reader-enclosure-playback-error'),
    ).toBeNull();

    const playBtn = mounted.target.querySelector<HTMLButtonElement>(
      '#reader-enclosure-play-toggle',
    )!;
    playBtn.click();
    await mounted.flushUi();

    audioStore.handleAudioErrorEvent();
    flushSync();

    const errEl = mounted.target.querySelector(
      '#reader-enclosure-playback-error',
    );
    expect(errEl).not.toBeNull();
    expect(errEl?.getAttribute('role')).toBe('alert');
    expect(errEl?.textContent).toContain('Unable to load this audio');

    audioStore.handleAudioCanPlayEvent();
    flushSync();
    expect(
      mounted.target.querySelector('#reader-enclosure-playback-error'),
    ).toBeNull();
    audioStore.resetAudioPlayerForTests();
    await mounted.unmountPage();
  });

  it('supports playback speed switching, -15s/+30s seek clamping, loadedmetadata duration fallback, and localStorage resume with near-end cleanup', async () => {
    const {
      ENCLOSURE_RESUME_STORAGE_KEY,
      readEnclosureResumePosition,
      writeEnclosureResumePosition,
    } = await import('#lib/client/enclosure-playback.ts');
    const audioStore = await import('#lib/stores/audio-player.svelte.ts');
    audioStore.resetAudioPlayerForTests();
    audioStore.configureAudioPlayerForTests({
      mediaSession: null,
      offline: false,
    });

    const mounted = await mountReaderPage({
      articleOverrides: {
        id: 'art-pod-controls',
        enclosure_url: 'https://cdn.example.com/episodes/controls.mp3',
        enclosure_type: 'audio/mpeg',
        enclosure_kind: 'audio',
        enclosure_length: 12 * 1024 * 1024,
        enclosure_duration_seconds: null,
      },
      content: '<p>Show notes</p>',
    });
    localStorage.removeItem(ENCLOSURE_RESUME_STORAGE_KEY);
    writeEnclosureResumePosition('art-pod-controls', 120, 1800, localStorage);

    // Duration omitted in feed metadata: initially absent until loadedmetadata fires.
    expect(
      mounted.target.querySelector('#reader-enclosure-duration'),
    ).toBeNull();

    // Attach a synthetic root <audio> element to verify delegation end-to-end.
    const rootAudioEl = mounted.document.createElement('audio');
    let simulatedCurrentTime = 0;
    let simulatedPlaybackRate = 1;
    Object.defineProperty(rootAudioEl, 'duration', {
      configurable: true,
      get: () => 1800,
    });
    Object.defineProperty(rootAudioEl, 'currentTime', {
      configurable: true,
      get: () => simulatedCurrentTime,
      set: (value: number) => {
        simulatedCurrentTime = value;
      },
    });
    Object.defineProperty(rootAudioEl, 'playbackRate', {
      configurable: true,
      get: () => simulatedPlaybackRate,
      set: (value: number) => {
        simulatedPlaybackRate = value;
      },
    });
    Object.defineProperty(rootAudioEl, 'play', {
      configurable: true,
      value: vi.fn(() => Promise.resolve()),
    });
    Object.defineProperty(rootAudioEl, 'pause', {
      configurable: true,
      value: vi.fn(),
    });
    Object.defineProperty(rootAudioEl, 'load', {
      configurable: true,
      value: vi.fn(),
    });
    audioStore.attachAudioElement(rootAudioEl);

    const playBtn = mounted.target.querySelector<HTMLButtonElement>(
      '#reader-enclosure-play-toggle',
    )!;
    playBtn.click();
    await mounted.flushUi();

    audioStore.handleAudioLoadedMetadata();
    flushSync();

    // Restores saved resume position and falls back to loadedmetadata duration.
    expect(simulatedCurrentTime).toBe(120);
    expect(
      mounted.target
        .querySelector('#reader-enclosure-duration')
        ?.textContent?.trim(),
    ).toBe('30m');

    // Speed selector updates playbackRate across supported options.
    const speedSelect = mounted.target.querySelector<HTMLSelectElement>(
      '#reader-enclosure-speed',
    )!;
    const speedOptions = Array.from(speedSelect.querySelectorAll('option'));
    expect(speedOptions.map((o) => o.textContent?.trim())).toEqual([
      '1x',
      '1.25x',
      '1.5x',
      '1.75x',
      '2x',
    ]);
    for (const option of speedOptions) {
      if (option.value === '1.5') {
        option.setAttribute('selected', '');
      } else {
        option.removeAttribute('selected');
      }
    }
    speedSelect.dispatchEvent(new Event('change', { bubbles: true }));
    flushSync();
    expect(simulatedPlaybackRate).toBe(1.5);

    // -15s and +30s skip buttons seek and clamp cleanly at 0 and duration.
    const skipBackBtn = mounted.target.querySelector<HTMLButtonElement>(
      '#reader-enclosure-skip-back',
    )!;
    const skipForwardBtn = mounted.target.querySelector<HTMLButtonElement>(
      '#reader-enclosure-skip-forward',
    )!;

    skipBackBtn.click();
    flushSync();
    expect(simulatedCurrentTime).toBe(105);
    expect(readEnclosureResumePosition('art-pod-controls', localStorage)).toBe(
      105,
    );

    simulatedCurrentTime = 8;
    skipBackBtn.click();
    flushSync();
    expect(simulatedCurrentTime).toBe(0);

    simulatedCurrentTime = 1785;
    skipForwardBtn.click();
    flushSync();
    expect(simulatedCurrentTime).toBe(1800);
    // Seeking to near-end automatically clears stored resume position.
    expect(
      readEnclosureResumePosition('art-pod-controls', localStorage),
    ).toBeNull();

    // Pause persists mid-episode position, and ended clears it.
    simulatedCurrentTime = 420;
    audioStore.handleAudioPauseEvent();
    flushSync();
    expect(readEnclosureResumePosition('art-pod-controls', localStorage)).toBe(
      420,
    );

    audioStore.handleAudioEndedEvent();
    flushSync();
    expect(
      readEnclosureResumePosition('art-pod-controls', localStorage),
    ).toBeNull();

    audioStore.resetAudioPlayerForTests();
    await mounted.unmountPage();
    localStorage.removeItem(ENCLOSURE_RESUME_STORAGE_KEY);
  });

  it('keeps root audio playing across article switches until new episode starts, pauses root audio when inline video plays, and propagates enclosure metadata in snapshots', async () => {
    const {
      ENCLOSURE_RESUME_STORAGE_KEY,
      readEnclosureResumePosition,
      writeEnclosureResumePosition,
    } = await import('#lib/client/enclosure-playback.ts');
    const audioStore = await import('#lib/stores/audio-player.svelte.ts');
    const readerTriage = await import('#lib/client/reader-triage.ts');
    const persistSnapshotSpy = vi
      .spyOn(readerTriage, 'persistReaderStateSnapshot')
      .mockResolvedValue(undefined);

    audioStore.resetAudioPlayerForTests();
    audioStore.configureAudioPlayerForTests({
      mediaSession: null,
      offline: false,
    });

    const bindMediaProps = (
      el: HTMLMediaElement,
      initialTime: number,
      duration: number,
    ) => {
      let currentTime = initialTime;
      let playbackRate = 1;
      const playMock = vi.fn(() => Promise.resolve());
      const pauseMock = vi.fn();
      const loadMock = vi.fn();
      Object.defineProperty(el, 'duration', {
        configurable: true,
        get: () => duration,
      });
      Object.defineProperty(el, 'currentTime', {
        configurable: true,
        get: () => currentTime,
        set: (value: number) => {
          currentTime = value;
        },
      });
      Object.defineProperty(el, 'playbackRate', {
        configurable: true,
        get: () => playbackRate,
        set: (value: number) => {
          playbackRate = value;
        },
      });
      Object.defineProperty(el, 'play', {
        configurable: true,
        value: playMock,
      });
      Object.defineProperty(el, 'pause', {
        configurable: true,
        value: pauseMock,
      });
      Object.defineProperty(el, 'load', {
        configurable: true,
        value: loadMock,
      });
      return {
        playMock,
        pauseMock,
        getTime: () => currentTime,
        setTime: (value: number) => {
          currentTime = value;
        },
      };
    };

    const mounted = await mountReaderPage({
      articleOverrides: {
        id: 'art-pod-guard-1',
        enclosure_url: 'https://cdn.example.com/episodes/guard-1.mp3',
        enclosure_type: 'audio/mpeg',
        enclosure_kind: 'audio',
        enclosure_length: 14 * 1024 * 1024,
        enclosure_duration_seconds: 1800,
      },
      content: '<p>Episode 1 notes</p>',
    });
    localStorage.removeItem(ENCLOSURE_RESUME_STORAGE_KEY);
    writeEnclosureResumePosition('art-pod-guard-1', 240, 1800, localStorage);
    writeEnclosureResumePosition('art-pod-guard-2', 515, 2400, localStorage);

    const rootAudioEl = mounted.document.createElement('audio');
    const rootMedia = bindMediaProps(rootAudioEl, 0, 1800);
    audioStore.attachAudioElement(rootAudioEl);

    try {
      const skipBackBtn = mounted.target.querySelector<HTMLButtonElement>(
        '#reader-enclosure-skip-back',
      )!;
      const skipForwardBtn = mounted.target.querySelector<HTMLButtonElement>(
        '#reader-enclosure-skip-forward',
      )!;
      const speedSelect = mounted.target.querySelector<HTMLSelectElement>(
        '#reader-enclosure-speed',
      )!;

      // Coarse-pointer touch target class is applied to all three controls.
      expect(skipBackBtn.classList.contains('reader-enclosure-control')).toBe(
        true,
      );
      expect(
        skipForwardBtn.classList.contains('reader-enclosure-control'),
      ).toBe(true);
      expect(speedSelect.classList.contains('reader-enclosure-control')).toBe(
        true,
      );

      // Before playback / loadedmetadata, skip buttons are disabled and saved resume stays intact.
      expect(skipBackBtn.disabled).toBe(true);
      expect(skipForwardBtn.disabled).toBe(true);
      expect(readEnclosureResumePosition('art-pod-guard-1', localStorage)).toBe(
        240,
      );

      // Saving the online article propagates all five enclosure_* fields into captureArticleSnapshot.
      const saveBtn = mounted.target.querySelector<HTMLButtonElement>(
        'button[aria-label="Save article"]',
      )!;
      mounted.dispatchPrimaryClick(saveBtn);
      await mounted.flushUi();
      expect(persistSnapshotSpy).toHaveBeenCalled();
      const capturedSnapshot =
        persistSnapshotSpy.mock.calls.at(-1)?.[0]?.snapshot;
      expect(capturedSnapshot).toMatchObject({
        id: 'art-pod-guard-1',
        enclosure_url: 'https://cdn.example.com/episodes/guard-1.mp3',
        enclosure_type: 'audio/mpeg',
        enclosure_kind: 'audio',
        enclosure_length: 14 * 1024 * 1024,
        enclosure_duration_seconds: 1800,
      });

      // Start episode 1 via delegated play button and fire loadedmetadata.
      const playBtn = mounted.target.querySelector<HTMLButtonElement>(
        '#reader-enclosure-play-toggle',
      )!;
      playBtn.click();
      await mounted.flushUi();
      audioStore.handleAudioLoadedMetadata();
      flushSync();

      expect(skipBackBtn.disabled).toBe(false);
      expect(skipForwardBtn.disabled).toBe(false);
      expect(rootMedia.getTime()).toBe(240);
      expect(audioStore.getAudioPlayerState().isPlaying).toBe(true);

      // Switching to a second audio article does NOT stop episode 1 until Play is pressed.
      rootMedia.setTime(272);
      mounted.setPageData({
        article: {
          id: 'art-pod-guard-2',
          feed_id: 'feed-1',
          url: 'https://example.com/articles/art-pod-guard-2',
          external_url: null,
          comments_url: null,
          title: 'Guard Episode 2',
          author: 'Host',
          categories: null,
          summary: 'Episode 2 summary',
          content: '<p>Episode 2 notes</p>',
          body_origin: 'rss',
          image_url: null,
          enclosure_url: 'https://cdn.example.com/episodes/guard-2.mp3',
          enclosure_type: 'audio/mpeg',
          enclosure_kind: 'audio',
          enclosure_length: 18 * 1024 * 1024,
          enclosure_duration_seconds: 2400,
          published_at: 1700000000000,
          fetched_at: 1700000001000,
          feed_title: 'Test Feed',
          feed_url: 'https://example.com/feed.xml',
          feed_site_url: 'https://example.com',
          feed_category: 'Podcasts',
          feed_open_mode: 'app',
          read: false,
          read_at: null,
          saved: false,
          hidden: false,
          hide_reason: null,
          explicitly_hidden: false,
          rejected: false,
          thumbs_up: false,
          boosted: false,
          thumbs_down: false,
          ai_summary: null,
        },
        neighbors: { previous: null, next: null },
        returnPath: '/',
        effectiveMode: 'app',
        archiveFailed: false,
        markedReadOnOpen: false,
        crawlStatus: 'idle',
      });
      await mounted.flushUi();

      expect(audioStore.getAudioPlayerState().track?.articleId).toBe(
        'art-pod-guard-1',
      );
      expect(audioStore.getAudioPlayerState().isPlaying).toBe(true);
      expect(skipBackBtn.disabled).toBe(true);
      expect(skipForwardBtn.disabled).toBe(true);

      // Pressing play on episode 2 flushes episode 1 resume and switches active track.
      Object.defineProperty(rootAudioEl, 'duration', {
        configurable: true,
        get: () => 2400,
      });
      mounted.target
        .querySelector<HTMLButtonElement>('#reader-enclosure-play-toggle')!
        .click();
      await mounted.flushUi();
      expect(readEnclosureResumePosition('art-pod-guard-1', localStorage)).toBe(
        272,
      );
      expect(audioStore.getAudioPlayerState().track?.articleId).toBe(
        'art-pod-guard-2',
      );
      audioStore.handleAudioLoadedMetadata();
      flushSync();
      expect(rootMedia.getTime()).toBe(515);

      // Opening an article with an inline <video> keeps root audio playing until video plays.
      mounted.setPageData({
        article: {
          id: 'art-vid-pause',
          feed_id: 'feed-1',
          url: 'https://example.com/articles/art-vid-pause',
          external_url: null,
          comments_url: null,
          title: 'Inline Video Story',
          author: 'Host',
          categories: null,
          summary: 'Video summary',
          content: '<p>Video notes</p>',
          body_origin: 'rss',
          image_url: null,
          enclosure_url: 'https://cdn.example.com/videos/clip.mp4',
          enclosure_type: 'video/mp4',
          enclosure_kind: 'video',
          enclosure_length: 8 * 1024 * 1024,
          enclosure_duration_seconds: 300,
          published_at: 1700000000000,
          fetched_at: 1700000001000,
          feed_title: 'Test Feed',
          feed_url: 'https://example.com/feed.xml',
          feed_site_url: 'https://example.com',
          feed_category: 'Videos',
          feed_open_mode: 'app',
          read: false,
          read_at: null,
          saved: false,
          hidden: false,
          hide_reason: null,
          explicitly_hidden: false,
          rejected: false,
          thumbs_up: false,
          boosted: false,
          thumbs_down: false,
          ai_summary: null,
        },
        neighbors: { previous: null, next: null },
        returnPath: '/',
        effectiveMode: 'app',
        archiveFailed: false,
        markedReadOnOpen: false,
        crawlStatus: 'idle',
      });
      await mounted.flushUi();

      expect(audioStore.getAudioPlayerState().isPlaying).toBe(true);
      const videoEl = mounted.target.querySelector<HTMLVideoElement>(
        '#reader-enclosure-player video',
      )!;
      expect(videoEl).not.toBeNull();
      videoEl.dispatchEvent(new Event('play'));
      flushSync();
      expect(audioStore.getAudioPlayerState().isPlaying).toBe(false);
      expect(rootMedia.pauseMock).toHaveBeenCalled();

      await mounted.unmountPage();
    } finally {
      persistSnapshotSpy.mockRestore();
      audioStore.resetAudioPlayerForTests();
      localStorage.removeItem(ENCLOSURE_RESUME_STORAGE_KEY);
    }
  });

  it('remounts the inline video enclosure player when the next article shares its URL', async () => {
    const enclosure = {
      enclosure_url: 'https://cdn.example.com/videos/shared.mp4',
      enclosure_type: 'video/mp4',
      enclosure_kind: 'video',
    };
    const mounted = await mountReaderPage({
      articleOverrides: { id: 'art-shared-1', ...enclosure },
    });
    const player = () =>
      mounted.target.querySelector<HTMLVideoElement>(
        '#reader-enclosure-player video',
      )!;
    const skipBack = () =>
      mounted.target.querySelector<HTMLButtonElement>(
        '#reader-enclosure-skip-back',
      )!;
    const first = player();
    first.dispatchEvent(new Event('loadedmetadata'));
    flushSync();
    expect(skipBack().disabled).toBe(false);

    mounted.setPageData({
      article: {
        id: 'art-shared-2',
        url: 'https://example.com/posts/art-shared-2',
        title: 'Second article',
        content: '<p>Same video.</p>',
        ...enclosure,
      },
      neighbors: { previous: null, next: null },
    });
    await mounted.flushUi();

    expect(player()).not.toBe(first);
    player().dispatchEvent(new Event('loadedmetadata'));
    flushSync();
    expect(skipBack().disabled).toBe(false);
    await mounted.unmountPage();
  });

  it('wraps non-empty reader code blocks with data-tts-ignore language headers and copy controls across body and summary, handles clipboard errors, and cleans up on re-render', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const mounted = await mountReaderPage({
      content: [
        '<p>Intro paragraph.</p>',
        '<pre><code class="language-typescript">const x = 1;\nconsole.log(x);</code></pre>',
        '<pre class="lang-python"><code>print("hi")</code></pre>',
        '<pre><code>plain</code> snippet</pre>',
        '<pre><code>   \n  </code></pre>',
        '<p>Outro paragraph.</p>',
      ].join(''),
    });

    const originalClipboardDescriptor = Object.getOwnPropertyDescriptor(
      globalThis.navigator,
      'clipboard',
    );
    Object.defineProperty(globalThis.navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    try {
      const panel = mounted.target.querySelector('#reader-article-panel')!;
      const wrappers = panel.querySelectorAll('.reader-code-block');
      expect(wrappers.length).toBe(3);

      // Empty <pre> is left unwrapped
      const allPres = panel.querySelectorAll('pre');
      expect(allPres.length).toBe(4);
      expect(allPres[3].closest('.reader-code-block')).toBeNull();
      expect(allPres[0].getAttribute('tabindex')).toBe('0');

      // Block 1: language from code[data-language]
      const firstHeader = wrappers[0].querySelector('.reader-code-header');
      expect(firstHeader?.hasAttribute('data-tts-ignore')).toBe(true);
      expect(
        firstHeader?.querySelector('.reader-code-language')?.textContent,
      ).toBe('typescript');
      const firstCopyBtn = firstHeader?.querySelector<HTMLButtonElement>(
        '.reader-code-copy-btn',
      );
      expect(firstCopyBtn?.textContent).toBe('Copy');
      expect(firstCopyBtn?.getAttribute('aria-label')).toBe(
        'Copy typescript code',
      );

      // Block 2: language from pre[data-language]
      expect(
        wrappers[1].querySelector('.reader-code-language')?.textContent,
      ).toBe('python');

      // Block 3: no language badge, Copy button still rendered
      expect(wrappers[2].querySelector('.reader-code-language')).toBeNull();
      const plainCopyBtn = wrappers[2].querySelector<HTMLButtonElement>(
        '.reader-code-copy-btn',
      );
      expect(plainCopyBtn?.textContent).toBe('Copy');
      expect(plainCopyBtn?.getAttribute('aria-label')).toBe('Copy code');
      plainCopyBtn?.click();
      await Promise.resolve();
      expect(writeText).toHaveBeenCalledWith('plain snippet');
      writeText.mockClear();

      // TTS extraction ignores code headers and code blocks
      const ttsBlocks = extractReaderSpeechBlocks(panel);
      expect(ttsBlocks.map((b) => b.text)).toEqual([
        'Intro paragraph.',
        'Outro paragraph.',
      ]);

      // Clicking Copy copies only the code text and shows temporary Copied feedback
      vi.useFakeTimers();
      try {
        mounted.dispatchPrimaryClick(firstCopyBtn!);
        await Promise.resolve();
        await Promise.resolve();
        expect(writeText).toHaveBeenCalledTimes(1);
        expect(writeText).toHaveBeenCalledWith('const x = 1;\nconsole.log(x);');
        expect(firstCopyBtn?.textContent).toBe('Copied');
        expect(firstCopyBtn?.getAttribute('data-copied')).toBe('true');

        vi.advanceTimersByTime(2000);
        expect(firstCopyBtn?.textContent).toBe('Copy');
        expect(firstCopyBtn?.hasAttribute('data-copied')).toBe(false);

        // Re-render cleans up previous wrappers/timers and re-enhances new content
        mounted.dispatchPrimaryClick(firstCopyBtn!);
        await Promise.resolve();
        await Promise.resolve();
        expect(firstCopyBtn?.textContent).toBe('Copied');

        mounted.setPageData({
          article: {
            id: 'art-2',
            title: 'Summary fallback article',
            url: 'https://example.com/articles/2',
            author: 'Ada',
            content: '',
            summary: '```bash\necho "from summary"\n```',
            published_at: 1700000000000,
            feed_id: 'feed-1',
            feed_title: 'Test Feed',
            is_read: 0,
            is_saved: 0,
            is_liked: 0,
            is_disliked: 0,
            is_hidden: 0,
          },
          feed: {
            id: 'feed-1',
            title: 'Test Feed',
            url: 'https://example.com',
          },
          adjacent: { prev: null, next: null },
          highlights: [],
          readingCheckpoint: null,
        });
        await mounted.flushUi();

        const summaryWrappers = panel.querySelectorAll('.reader-code-block');
        expect(summaryWrappers.length).toBe(1);
        expect(
          summaryWrappers[0].querySelector('.reader-code-language')
            ?.textContent,
        ).toBe('bash');

        // Rejected clipboard write does not throw or flip label to Copied
        writeText.mockRejectedValueOnce(new Error('Permission denied'));
        const summaryCopyBtn =
          summaryWrappers[0].querySelector<HTMLButtonElement>(
            '.reader-code-copy-btn',
          )!;
        mounted.dispatchPrimaryClick(summaryCopyBtn);
        await Promise.resolve();
        await Promise.resolve();
        expect(summaryCopyBtn.textContent).toBe('Copy');

        // Missing clipboard API does not throw
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: undefined,
        });
        mounted.dispatchPrimaryClick(summaryCopyBtn);
        await Promise.resolve();
        expect(summaryCopyBtn.textContent).toBe('Copy');

        // Advancing timers after cleanup does not throw
        vi.advanceTimersByTime(3000);
      } finally {
        vi.useRealTimers();
      }

      await mounted.unmountPage();
    } finally {
      if (originalClipboardDescriptor) {
        Object.defineProperty(
          navigator,
          'clipboard',
          originalClipboardDescriptor,
        );
      } else {
        delete (navigator as { clipboard?: unknown }).clipboard;
      }
    }
  });

  it('announces code-block copies via aria-label and polite status region and refreshes on consecutive copies', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const mounted = await mountReaderPage({
      content: [
        '<pre><code class="language-typescript">const answer = 42;</code></pre>',
        '<pre><code>plain text</code></pre>',
      ].join(''),
    });

    const originalClipboardDescriptor = Object.getOwnPropertyDescriptor(
      globalThis.navigator,
      'clipboard',
    );
    Object.defineProperty(globalThis.navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    try {
      const panel = mounted.target.querySelector('#reader-article-panel')!;
      const liveRegion = mounted.target.querySelector(
        '[data-code-copy-status]',
      );
      expect(liveRegion).not.toBeNull();
      expect(liveRegion?.getAttribute('role')).toBe('status');
      expect(liveRegion?.getAttribute('aria-live')).toBe('polite');
      expect(liveRegion?.textContent?.trim()).toBe('');

      const buttons = panel.querySelectorAll<HTMLButtonElement>(
        '.reader-code-copy-btn',
      );
      expect(buttons.length).toBe(2);
      const tsCopyBtn = buttons[0]!;
      const plainCopyBtn = buttons[1]!;

      vi.useFakeTimers();
      try {
        mounted.dispatchPrimaryClick(tsCopyBtn);
        await mounted.flushUi();

        expect(tsCopyBtn.textContent).toBe('Copied');
        expect(tsCopyBtn.getAttribute('aria-label')).toBe(
          'Copied typescript code',
        );
        expect(tsCopyBtn.getAttribute('data-copied')).toBe('true');
        expect(liveRegion?.textContent?.trim()).toBe(
          'Copied typescript code to clipboard.',
        );

        // Consecutive copy of the same block refreshes the live region
        mounted.dispatchPrimaryClick(tsCopyBtn);
        await Promise.resolve();
        await Promise.resolve();
        await mounted.flushUi();
        expect(liveRegion?.textContent?.trim()).toBe(
          'Copied typescript code to clipboard.',
        );

        // Timer restores aria-label and clears live region
        vi.advanceTimersByTime(2000);
        await mounted.flushUi();
        expect(tsCopyBtn.textContent).toBe('Copy');
        expect(tsCopyBtn.getAttribute('aria-label')).toBe(
          'Copy typescript code',
        );
        expect(tsCopyBtn.hasAttribute('data-copied')).toBe(false);
        expect(liveRegion?.textContent?.trim()).toBe('');

        // Untagged code block uses generic labels and announcement
        mounted.dispatchPrimaryClick(plainCopyBtn);
        await mounted.flushUi();
        expect(plainCopyBtn.getAttribute('aria-label')).toBe('Copied code');
        expect(liveRegion?.textContent?.trim()).toBe(
          'Copied code to clipboard.',
        );

        vi.advanceTimersByTime(2000);
        await mounted.flushUi();
        expect(plainCopyBtn.getAttribute('aria-label')).toBe('Copy code');
        expect(liveRegion?.textContent?.trim()).toBe('');
      } finally {
        vi.useRealTimers();
      }

      await mounted.unmountPage();
    } finally {
      if (originalClipboardDescriptor) {
        Object.defineProperty(
          globalThis.navigator,
          'clipboard',
          originalClipboardDescriptor,
        );
      } else {
        delete (navigator as { clipboard?: unknown }).clipboard;
      }
    }
  });

  it('falls back to readonly textarea copy, restores focus, cleans up on failure, and emits error toasts when both copy paths fail', async () => {
    const mounted = await mountReaderPage({
      content:
        '<pre><code class="language-rust">fn main() { println!("hi"); }</code></pre>',
    });

    const originalClipboardDescriptor = Object.getOwnPropertyDescriptor(
      globalThis.navigator,
      'clipboard',
    );
    const originalExecCommandDescriptor = Object.getOwnPropertyDescriptor(
      mounted.document,
      'execCommand',
    );
    const originalActiveElementDescriptor = Object.getOwnPropertyDescriptor(
      mounted.document,
      'activeElement',
    );
    const originalTextareaSelectDescriptor = Object.getOwnPropertyDescriptor(
      mounted.window.HTMLTextAreaElement.prototype,
      'select',
    );

    const clearToasts = () => {
      for (const existing of [...mounted.getToasts()]) {
        removeToast(existing.id);
      }
    };

    let activeEl: Element | null = null;
    const focusSpy = vi.fn();
    let capturedTextareaValue = '';
    let capturedTextareaReadonly: string | null = null;
    let selectCalled = false;

    Object.defineProperty(mounted.document, 'activeElement', {
      configurable: true,
      get: () => activeEl,
    });
    Object.defineProperty(
      mounted.window.HTMLTextAreaElement.prototype,
      'select',
      {
        configurable: true,
        value: () => {
          selectCalled = true;
          activeEl = mounted.document.body.querySelector('textarea');
        },
      },
    );

    const execCommand = vi.fn((command: string) => {
      expect(command).toBe('copy');
      const textarea = mounted.document.body.querySelector('textarea');
      expect(textarea).not.toBeNull();
      capturedTextareaValue = textarea?.value ?? '';
      capturedTextareaReadonly = textarea?.getAttribute('readonly') ?? null;
      return true;
    });
    Object.defineProperty(mounted.document, 'execCommand', {
      configurable: true,
      value: execCommand,
    });

    try {
      const panel = mounted.target.querySelector('#reader-article-panel')!;
      const copyBtn = panel.querySelector<HTMLButtonElement>(
        '.reader-code-copy-btn',
      )!;
      const liveRegion = mounted.target.querySelector(
        '[data-code-copy-status]',
      )!;
      Object.defineProperty(copyBtn, 'focus', {
        configurable: true,
        value: focusSpy,
      });

      // 1. Missing navigator.clipboard falls back to textarea + execCommand('copy')
      Object.defineProperty(globalThis.navigator, 'clipboard', {
        configurable: true,
        value: undefined,
      });
      activeEl = copyBtn;
      clearToasts();

      mounted.dispatchPrimaryClick(copyBtn);
      await mounted.flushUi();

      expect(selectCalled).toBe(true);
      expect(execCommand).toHaveBeenCalledTimes(1);
      expect(capturedTextareaValue).toBe('fn main() { println!("hi"); }');
      expect(capturedTextareaReadonly).toBe('true');
      expect(mounted.document.body.querySelector('textarea')).toBeNull();
      expect(focusSpy).toHaveBeenCalledTimes(1);
      expect(copyBtn.textContent).toBe('Copied');
      expect(copyBtn.getAttribute('aria-label')).toBe('Copied rust code');
      expect(copyBtn.getAttribute('data-copied')).toBe('true');
      expect(liveRegion.textContent?.trim()).toBe(
        'Copied rust code to clipboard.',
      );
      expect(mounted.getToasts()).toHaveLength(0);

      // 2. Rejected navigator.clipboard.writeText falls back to textarea + execCommand('copy')
      const writeText = vi.fn().mockRejectedValue(new Error('NotAllowedError'));
      Object.defineProperty(globalThis.navigator, 'clipboard', {
        configurable: true,
        value: { writeText },
      });
      execCommand.mockClear();
      focusSpy.mockClear();
      activeEl = copyBtn;

      mounted.dispatchPrimaryClick(copyBtn);
      await mounted.flushUi();

      expect(writeText).toHaveBeenCalledTimes(1);
      expect(execCommand).toHaveBeenCalledTimes(1);
      expect(mounted.document.body.querySelector('textarea')).toBeNull();
      expect(focusSpy).toHaveBeenCalledTimes(1);
      expect(mounted.getToasts()).toHaveLength(0);

      // 3. Both clipboard API and execCommand('copy') returning false emit an error toast
      execCommand.mockReturnValueOnce(false);
      clearToasts();

      // Re-mount clean button state by advancing or checking toast directly
      mounted.dispatchPrimaryClick(copyBtn);
      await mounted.flushUi();

      expect(mounted.document.body.querySelector('textarea')).toBeNull();
      const falseToasts = mounted.getToasts();
      expect(falseToasts).toHaveLength(1);
      expect(falseToasts[0]?.type).toBe('error');
      expect(falseToasts[0]?.message).toContain('clipboard');

      // 4. Missing clipboard API and throwing execCommand removes textarea and emits error toast
      Object.defineProperty(globalThis.navigator, 'clipboard', {
        configurable: true,
        value: undefined,
      });
      execCommand.mockImplementationOnce(() => {
        throw new Error('execCommand blocked');
      });
      clearToasts();

      mounted.dispatchPrimaryClick(copyBtn);
      await mounted.flushUi();

      expect(mounted.document.body.querySelector('textarea')).toBeNull();
      const throwToasts = mounted.getToasts();
      expect(throwToasts).toHaveLength(1);
      expect(throwToasts[0]?.type).toBe('error');

      // 5. Async copy settling after unmount/re-render does not mutate state or emit toasts
      let rejectDeferred!: (reason?: unknown) => void;
      const deferredWrite = new Promise<void>((_, reject) => {
        rejectDeferred = reject;
      });
      Object.defineProperty(globalThis.navigator, 'clipboard', {
        configurable: true,
        value: { writeText: vi.fn().mockReturnValue(deferredWrite) },
      });
      execCommand.mockReturnValue(false);
      clearToasts();

      mounted.dispatchPrimaryClick(copyBtn);
      await mounted.unmountPage();
      rejectDeferred(new Error('Late failure'));
      await Promise.resolve();
      await Promise.resolve();

      expect(mounted.getToasts()).toHaveLength(0);
    } finally {
      clearToasts();
      if (originalClipboardDescriptor) {
        Object.defineProperty(
          globalThis.navigator,
          'clipboard',
          originalClipboardDescriptor,
        );
      } else {
        delete (globalThis.navigator as { clipboard?: unknown }).clipboard;
      }
      if (originalExecCommandDescriptor) {
        Object.defineProperty(
          mounted.document,
          'execCommand',
          originalExecCommandDescriptor,
        );
      } else {
        delete (mounted.document as { execCommand?: unknown }).execCommand;
      }
      if (originalActiveElementDescriptor) {
        Object.defineProperty(
          mounted.document,
          'activeElement',
          originalActiveElementDescriptor,
        );
      } else {
        delete (mounted.document as { activeElement?: unknown }).activeElement;
      }
      if (originalTextareaSelectDescriptor) {
        Object.defineProperty(
          mounted.window.HTMLTextAreaElement.prototype,
          'select',
          originalTextareaSelectDescriptor,
        );
      } else {
        delete (
          mounted.window.HTMLTextAreaElement.prototype as {
            select?: unknown;
          }
        ).select;
      }
    }
  });

  it('blocks horizontal reader touch swipes on code-block wrappers, headers, and language badges', async () => {
    const dispatchTouchPointer = (
      el: Element,
      type: 'pointerdown' | 'pointermove' | 'pointerup',
      clientX: number,
      clientY = 200,
    ) => {
      const event = Object.assign(
        new Event(type, { bubbles: true, cancelable: true }),
        {
          pointerType: 'touch',
          isPrimary: true,
          clientX,
          clientY,
        },
      );
      el.dispatchEvent(event);
    };

    const getTriageActions = (fetchMock: ReturnType<typeof vi.fn>) =>
      fetchMock.mock.calls
        .filter(([url]) => String(url) === '/api/article-state')
        .map(([, init]) => {
          const body =
            typeof (init as RequestInit | undefined)?.body === 'string'
              ? (JSON.parse((init as RequestInit).body as string) as {
                  action?: string;
                })
              : null;
          return body?.action ?? null;
        })
        .filter(
          (action): action is string =>
            action === 'save' || action === 'hide' || action === 'reject',
        );

    const assertNoSwipeHint = (target: Element) => {
      expect(target.textContent).not.toContain('Release to Save');
      expect(target.textContent).not.toContain('Release to Hide');
      expect(target.textContent).not.toContain('Release to Dislike & Hide');
    };

    const mounted = await mountReaderPage({
      content: [
        '<p>Regular article prose paragraph.</p>',
        '<pre><code class="language-go">fmt.Println("hello")</code></pre>',
      ].join(''),
    });

    const panel = mounted.target.querySelector('#reader-article-panel')!;
    const wrapper = panel.querySelector('.reader-code-block');
    const header = wrapper?.querySelector('.reader-code-header');
    const languageBadge = header?.querySelector('.reader-code-language');
    const proseParagraph = panel.querySelector('p');

    expect(wrapper).not.toBeNull();
    expect(wrapper?.hasAttribute('data-no-reader-swipe')).toBe(true);
    expect(header).not.toBeNull();
    expect(languageBadge).not.toBeNull();
    expect(proseParagraph).not.toBeNull();

    for (const el of [wrapper!, header!, languageBadge!]) {
      for (const deltaX of [120, -120, -200]) {
        dispatchTouchPointer(el, 'pointerdown', 240);
        dispatchTouchPointer(el, 'pointermove', 240 + deltaX);
        await mounted.flushUi();
        assertNoSwipeHint(mounted.target);
        dispatchTouchPointer(el, 'pointerup', 240 + deltaX);
        await mounted.flushUi();
      }
    }

    // Starting on prose and releasing on code header or language badge must not fire triage
    for (const endTarget of [header!, languageBadge!]) {
      dispatchTouchPointer(proseParagraph!, 'pointerdown', 240);
      dispatchTouchPointer(proseParagraph!, 'pointermove', 360);
      await mounted.flushUi();
      dispatchTouchPointer(endTarget, 'pointerup', 360);
      await mounted.flushUi();
    }

    expect(getTriageActions(mounted.fetchMock)).toEqual([]);
    await mounted.unmountPage();
  });

  it('renders [data-reading-time-cue] in the reader metadata header when present and omits it when null', async () => {
    const withReadingTime = await mountReaderPage({
      articleOverrides: {
        id: 'art-rt-present',
        reading_time_minutes: 7,
      },
      content: '<p>Full article content.</p>',
    });
    const presentCue = withReadingTime.target.querySelector(
      '[data-reading-time-cue]',
    );
    expect(presentCue).not.toBeNull();
    expect(presentCue?.textContent?.trim()).toBe('7 min read');
    await withReadingTime.unmountPage();

    const withoutReadingTime = await mountReaderPage({
      articleOverrides: {
        id: 'art-rt-null',
        reading_time_minutes: null,
      },
      content: '<p>Short stub.</p>',
    });
    expect(
      withoutReadingTime.target.querySelector('[data-reading-time-cue]'),
    ).toBeNull();
    await withoutReadingTime.unmountPage();
  });

  it('shows Find feed for unsubscribed external sites online, opens add-feed with autoPreview, closes More menu without refocusing summary, and hides offline or when subscribed', async () => {
    const openAddFeed = vi.fn();
    const mounted = await mountReaderPage({
      openAddFeed,
      shellFeeds: [
        {
          id: 'feed-hn',
          url: 'https://news.ycombinator.com/rss',
          site_url: 'https://news.ycombinator.com/',
          title: 'Hacker News',
        },
      ],
      articleOverrides: {
        url: 'https://news.ycombinator.com/item?id=999',
        external_url: 'https://www.indieblog.example/posts/hello-world',
        feed_url: 'https://news.ycombinator.com/rss',
        feed_site_url: 'https://news.ycombinator.com/',
        feed_title: 'Hacker News',
      },
    });

    const getDiscoverButtons = () =>
      Array.from(mounted.target.querySelectorAll('button')).filter((btn) =>
        btn.textContent?.includes('Find feed for indieblog.example'),
      );

    // Visible in both the header metadata bar and the More menu when online
    const buttons = getDiscoverButtons();
    expect(buttons).toHaveLength(2);

    const moreMenu =
      mounted.target.querySelector<HTMLDetailsElement>('[data-reader-more]')!;
    const moreSummary = moreMenu.querySelector<HTMLElement>('summary')!;
    const moreDiscoverButton = buttons.find((btn) => moreMenu.contains(btn))!;
    const headerDiscoverButton = buttons.find(
      (btn) => !moreMenu.contains(btn),
    )!;

    expect(headerDiscoverButton).toBeTruthy();
    expect(moreDiscoverButton).toBeTruthy();

    // Clicking header button triggers openAddFeed with full URL and autoPreview: true
    headerDiscoverButton.click();
    await mounted.flushUi();
    expect(openAddFeed).toHaveBeenCalledTimes(1);
    expect(openAddFeed).toHaveBeenLastCalledWith(
      'https://www.indieblog.example/posts/hello-world',
      { autoPreview: true },
    );

    // Clicking More menu button closes the menu without focusing summary, then calls openAddFeed
    moreMenu.open = true;
    const summaryFocusSpy = vi.spyOn(moreSummary, 'focus');
    moreDiscoverButton.click();
    await mounted.flushUi();
    expect(moreMenu.open).toBe(false);
    expect(summaryFocusSpy).not.toHaveBeenCalled();
    expect(openAddFeed).toHaveBeenCalledTimes(2);
    expect(openAddFeed).toHaveBeenLastCalledWith(
      'https://www.indieblog.example/posts/hello-world',
      { autoPreview: true },
    );

    // Going offline hides both buttons
    globalThis.window.dispatchEvent(new Event('offline'));
    await mounted.flushUi();
    expect(getDiscoverButtons()).toHaveLength(0);

    // Coming back online restores them
    globalThis.window.dispatchEvent(new Event('online'));
    await mounted.flushUi();
    expect(getDiscoverButtons()).toHaveLength(2);

    await mounted.unmountPage();

    // Already subscribed via feed site_url hides the action
    const subscribedMounted = await mountReaderPage({
      openAddFeed,
      shellFeeds: [
        {
          id: 'feed-hn',
          url: 'https://news.ycombinator.com/rss',
          site_url: 'https://news.ycombinator.com/',
          title: 'Hacker News',
        },
        {
          id: 'feed-indie',
          url: 'https://feeds.feedburner.com/indieblog',
          site_url: 'https://indieblog.example/',
          title: 'Indie Blog',
        },
      ],
      articleOverrides: {
        url: 'https://news.ycombinator.com/item?id=999',
        external_url: 'https://www.indieblog.example/posts/hello-world',
        feed_url: 'https://news.ycombinator.com/rss',
        feed_site_url: 'https://news.ycombinator.com/',
        feed_title: 'Hacker News',
      },
    });
    const subscribedButtons = Array.from(
      subscribedMounted.target.querySelectorAll('button'),
    ).filter((btn) => btn.textContent?.includes('Find feed for'));
    expect(subscribedButtons).toHaveLength(0);
    await subscribedMounted.unmountPage();
  });

  it('routes standalone saved page badge and F shortcut to /saved and hides feed selector links', async () => {
    const mounted = await mountReaderPage({
      articleOverrides: {
        feed_id: 'saved-pages-virtual-id',
        feed_title: 'Saved Pages',
        feed_url: 'internal://saved-pages',
        saved: true,
        url: 'https://example.com/standalone-article',
      },
    });

    const badgeLink = mounted.target.querySelector<HTMLAnchorElement>(
      'a[title="Open Saved Pages (F)"]',
    );
    expect(badgeLink).toBeTruthy();
    expect(badgeLink?.getAttribute('href')).toBe('/saved');

    // Feed CSS selector settings links should not point to /feeds/[id]
    const selectorLinks = Array.from(
      mounted.target.querySelectorAll<HTMLAnchorElement>('a[href*="/feeds/"]'),
    );
    expect(selectorLinks).toHaveLength(0);

    // Pressing F navigates to /saved instead of /feeds/[id]
    expect(mounted.triggerShortcut('F').handled).toBe(true);
    await mounted.flushUi();
    expect(globalThis.__readerPageTestMocks?.goto).toHaveBeenCalledWith(
      '/saved',
    );

    await mounted.unmountPage();
  });

  it('preserves podcast Media Session across article navigation, pauses mutually with reader TTS, restores audio controls on TTS stop, and keeps saved resume position reactive on dismiss', async () => {
    const { ENCLOSURE_RESUME_STORAGE_KEY } =
      await import('#lib/client/enclosure-playback.ts');
    const audioStore = await import('#lib/stores/audio-player.svelte.ts');
    const { getMediaSessionOwner } =
      await import('#lib/utils/media-session.ts');

    const mediaActions = new Map<string, MediaSessionActionHandler | null>();
    const mediaSession = {
      metadata: null as MediaMetadata | null,
      playbackState: 'none' as MediaSessionPlaybackState,
      setActionHandler: vi.fn(
        (
          action: MediaSessionAction,
          handler: MediaSessionActionHandler | null,
        ) => {
          mediaActions.set(action, handler);
        },
      ),
      setPositionState: vi.fn(),
    } as unknown as MediaSession;

    const prevMediaMetadata = Object.getOwnPropertyDescriptor(
      globalThis,
      'MediaMetadata',
    );

    class FakeMediaMetadata {
      title: string;
      artist: string;
      album: string;
      artwork: MediaImage[];
      constructor(init: MediaMetadataInit) {
        this.title = init.title ?? '';
        this.artist = init.artist ?? '';
        this.album = init.album ?? '';
        this.artwork = [...(init.artwork ?? [])];
      }
    }

    audioStore.resetAudioPlayerForTests();
    localStorage.removeItem(ENCLOSURE_RESUME_STORAGE_KEY);

    const mounted = await mountReaderPage({
      articleOverrides: {
        id: 'art-pod-ms-1',
        title: 'Podcast Episode One',
        feed_title: 'Systems Podcast',
        enclosure_url: 'https://cdn.example.com/episodes/ms-1.mp3',
        enclosure_type: 'audio/mpeg',
        enclosure_kind: 'audio',
        enclosure_length: 10 * 1024 * 1024,
        enclosure_duration_seconds: 1200,
      },
      content: '<p>Episode one show notes paragraph.</p>',
    });

    const prevMediaSessionDesc = Object.getOwnPropertyDescriptor(
      globalThis.navigator,
      'mediaSession',
    );
    Object.defineProperty(globalThis.navigator, 'mediaSession', {
      configurable: true,
      writable: true,
      value: mediaSession,
    });
    Object.defineProperty(globalThis, 'MediaMetadata', {
      configurable: true,
      writable: true,
      value: FakeMediaMetadata,
    });
    audioStore.configureAudioPlayerForTests({
      mediaSession,
      offline: false,
    });

    const rootAudioEl = mounted.document.createElement('audio');
    let currentTime = 0;
    Object.defineProperty(rootAudioEl, 'duration', {
      configurable: true,
      get: () => 1200,
    });
    Object.defineProperty(rootAudioEl, 'currentTime', {
      configurable: true,
      get: () => currentTime,
      set: (value: number) => {
        currentTime = value;
      },
    });
    Object.defineProperty(rootAudioEl, 'play', {
      configurable: true,
      value: vi.fn(() => Promise.resolve()),
    });
    Object.defineProperty(rootAudioEl, 'pause', {
      configurable: true,
      value: vi.fn(),
    });
    Object.defineProperty(rootAudioEl, 'load', {
      configurable: true,
      value: vi.fn(),
    });
    audioStore.attachAudioElement(rootAudioEl);

    try {
      // 1. Start podcast playback on Article 1 -> audio owns Media Session.
      const playBtn = mounted.target.querySelector<HTMLButtonElement>(
        '#reader-enclosure-play-toggle',
      )!;
      playBtn.click();
      await mounted.flushUi();
      audioStore.handleAudioLoadedMetadata();
      audioStore.handleAudioPlayEvent();
      flushSync();

      expect(audioStore.getAudioPlayerState().isPlaying).toBe(true);
      expect(getMediaSessionOwner(mediaSession)).toBe('audio');
      expect(mediaSession.playbackState).toBe('playing');
      expect(mediaSession.metadata?.title).toBe('Podcast Episode One');
      expect(mediaActions.get('seekto')).toBeTypeOf('function');

      // 2. Navigate to Article 2 while podcast plays -> idle TTS must NOT clear podcast controls.
      currentTime = 185;
      audioStore.handleAudioTimeUpdateEvent();
      mounted.setPageData({
        article: {
          id: 'art-prose-ms-2',
          feed_id: 'feed-2',
          url: 'https://example.com/articles/art-prose-ms-2',
          external_url: null,
          comments_url: null,
          title: 'Longform Reading Article',
          author: 'Ada Lovelace',
          categories: null,
          summary: 'Summary of reading article',
          content: '<p>First readable paragraph of the second article.</p>',
          body_origin: 'rss',
          image_url: null,
          enclosure_url: null,
          enclosure_type: null,
          enclosure_length: null,
          enclosure_duration_seconds: null,
          enclosure_kind: null,
          published_at: Date.now(),
          fetched_at: Date.now(),
          read: false,
          saved: false,
          thumbs_up: false,
          thumbs_down: false,
          hidden: false,
          ai_summary: null,
          ai_tldr: null,
          ai_score: null,
          ai_reason: null,
          ai_status: null,
          ai_processed_at: null,
          feed_title: 'Engineering Essay Feed',
          feed_url: 'https://example.com/feed-2.xml',
          feed_site_url: 'https://example.com',
        },
      });
      await mounted.flushUi();

      expect(audioStore.getAudioPlayerState().isPlaying).toBe(true);
      expect(getMediaSessionOwner(mediaSession)).toBe('audio');
      expect(mediaSession.playbackState).toBe('playing');
      expect(mediaSession.metadata?.title).toBe('Podcast Episode One');
      expect(mediaActions.get('play')).toBeTypeOf('function');
      expect(mediaActions.get('pause')).toBeTypeOf('function');

      // 3. Start TTS on Article 2 -> pauses root audio and switches Media Session to TTS.
      const listenBtn = mounted.target.querySelector<HTMLButtonElement>(
        '#reader-more-actions button[aria-label="Listen to article"], button[aria-label="Listen to article"]',
      )!;
      expect(listenBtn).not.toBeNull();
      listenBtn.click();
      await mounted.flushUi();

      expect(audioStore.getAudioPlayerState().isPlaying).toBe(false);
      expect(mounted.speechSynthesis.utterances.length).toBeGreaterThan(0);
      expect(getMediaSessionOwner(mediaSession)).toBe('tts');
      expect(mediaSession.playbackState).toBe('playing');
      expect(mediaSession.metadata?.title).toBe('Longform Reading Article');
      expect(mediaActions.get('seekto')).toBeNull();
      expect(mediaActions.get('stop')).toBeTypeOf('function');

      // 4. Resume root audio while TTS is active -> pauses TTS and switches Media Session back to audio.
      await audioStore.playAudio();
      await mounted.flushUi();

      expect(mounted.speechSynthesis.pause).toHaveBeenCalled();
      expect(audioStore.getAudioPlayerState().isPlaying).toBe(true);
      expect(getMediaSessionOwner(mediaSession)).toBe('audio');
      expect(mediaSession.playbackState).toBe('playing');
      expect(mediaSession.metadata?.title).toBe('Podcast Episode One');
      expect(mediaActions.get('stop')).toBeNull();

      // 5. Resume TTS -> pauses audio again; then Stop TTS -> restores podcast Media Session controls.
      const resumeTtsBtn = mounted.target.querySelector<HTMLButtonElement>(
        'button[aria-label="Resume reading aloud"]',
      )!;
      expect(resumeTtsBtn).not.toBeNull();
      resumeTtsBtn.click();
      await mounted.flushUi();

      expect(audioStore.getAudioPlayerState().isPlaying).toBe(false);
      expect(getMediaSessionOwner(mediaSession)).toBe('tts');
      expect(mediaSession.metadata?.title).toBe('Longform Reading Article');

      const stopTtsBtn = mounted.target.querySelector<HTMLButtonElement>(
        'button[aria-label="Stop reading aloud"]',
      )!;
      expect(stopTtsBtn).not.toBeNull();
      stopTtsBtn.click();
      await mounted.flushUi();

      expect(getMediaSessionOwner(mediaSession)).toBe('audio');
      expect(mediaSession.playbackState).toBe('paused');
      expect(mediaSession.metadata?.title).toBe('Podcast Episode One');
      expect(mediaActions.get('play')).toBeTypeOf('function');
      expect(mediaActions.get('seekto')).toBeTypeOf('function');

      // Invoking restored Media Session play handler resumes podcast playback.
      mediaActions.get('play')?.({ action: 'play' });
      await mounted.flushUi();
      expect(audioStore.getAudioPlayerState().isPlaying).toBe(true);
      expect(mediaSession.playbackState).toBe('playing');

      // 6. Navigate back to Article 1 and dismiss audio -> displayed time keeps saved timestamp reactively.
      mounted.setPageData({
        article: {
          id: 'art-pod-ms-1',
          feed_id: 'feed-1',
          url: 'https://example.com/articles/art-pod-ms-1',
          external_url: null,
          comments_url: null,
          title: 'Podcast Episode One',
          author: 'Host',
          categories: null,
          summary: 'Episode 1 summary',
          content: '<p>Episode one show notes paragraph.</p>',
          body_origin: 'rss',
          image_url: null,
          enclosure_url: 'https://cdn.example.com/episodes/ms-1.mp3',
          enclosure_type: 'audio/mpeg',
          enclosure_length: 10 * 1024 * 1024,
          enclosure_duration_seconds: 1200,
          enclosure_kind: 'audio',
          published_at: Date.now(),
          fetched_at: Date.now(),
          read: false,
          saved: false,
          thumbs_up: false,
          thumbs_down: false,
          hidden: false,
          ai_summary: null,
          ai_tldr: null,
          ai_score: null,
          ai_reason: null,
          ai_status: null,
          ai_processed_at: null,
          feed_title: 'Systems Podcast',
          feed_url: 'https://example.com/feed-1.xml',
          feed_site_url: 'https://example.com',
        },
      });
      await mounted.flushUi();

      currentTime = 185;
      audioStore.stopAndDismissAudio();
      await mounted.flushUi();

      const timeDisplay = mounted.target.querySelector(
        '#reader-enclosure-player',
      )?.textContent;
      expect(timeDisplay).toContain('3:05');
    } finally {
      audioStore.resetAudioPlayerForTests();
      await mounted.unmountPage();
      localStorage.removeItem(ENCLOSURE_RESUME_STORAGE_KEY);
      if (prevMediaSessionDesc) {
        Object.defineProperty(
          globalThis.navigator,
          'mediaSession',
          prevMediaSessionDesc,
        );
      } else {
        Reflect.deleteProperty(globalThis.navigator, 'mediaSession');
      }
      if (prevMediaMetadata) {
        Object.defineProperty(globalThis, 'MediaMetadata', prevMediaMetadata);
      } else {
        Reflect.deleteProperty(globalThis, 'MediaMetadata');
      }
    }
  });

  it('sends current article to external service from #reader-more-actions with per-article pending guards and toast feedback', async () => {
    let resolveArt1Save!: (response: Response) => void;
    let resolveArt2Save!: (response: Response) => void;
    const pendingArt1Save = new Promise<Response>((resolve) => {
      resolveArt1Save = resolve;
    });
    const pendingArt2Save = new Promise<Response>((resolve) => {
      resolveArt2Save = resolve;
    });

    const mounted = await mountReaderPage({
      fetchImpl: async (input, init) => {
        const url = typeof input === 'string' ? input : String(input);
        if (url === '/api/articles/art-1/save' && init?.method === 'POST') {
          return pendingArt1Save;
        }
        if (url === '/api/articles/art-2/save' && init?.method === 'POST') {
          return pendingArt2Save;
        }
        return Response.json({ ok: true });
      },
    });

    const moreMenu =
      mounted.target.querySelector<HTMLDetailsElement>('[data-reader-more]')!;
    const sendBtn = moreMenu.querySelector<HTMLButtonElement>(
      'button[data-reader-send-external]',
    )!;
    expect(sendBtn).not.toBeNull();
    expect(sendBtn.textContent?.trim()).toBe('Send to external service');
    expect(sendBtn.getAttribute('title')).toBe(
      'Send to external service (Shift+S)',
    );
    expect(sendBtn.getAttribute('aria-disabled')).toBe('false');
    expect(sendBtn.getAttribute('aria-busy')).toBe('false');

    const countSaveCalls = (articleId: string) =>
      mounted.fetchMock.mock.calls.filter(
        ([url, init]) =>
          url === `/api/articles/${articleId}/save` && init?.method === 'POST',
      ).length;

    moreMenu.open = true;
    sendBtn.click();
    await mounted.flushUi();

    expect(moreMenu.open).toBe(false);
    expect(sendBtn.getAttribute('aria-disabled')).toBe('true');
    expect(sendBtn.getAttribute('aria-busy')).toBe('true');
    expect(countSaveCalls('art-1')).toBe(1);

    // Duplicate click and Enter while art-1 is pending are ignored.
    sendBtn.click();
    const enterEvent = Object.assign(
      new mounted.Event('keydown', { bubbles: true, cancelable: true }),
      { key: 'Enter' },
    );
    sendBtn.dispatchEvent(enterEvent);
    await mounted.flushUi();
    expect(enterEvent.defaultPrevented).toBe(true);
    expect(countSaveCalls('art-1')).toBe(1);

    // A distinct article can start a send while art-1 remains pending.
    mounted.setPageData({
      article: {
        id: 'art-2',
        url: 'https://example.com/posts/art-2',
        title: 'Next Article',
        summary: null,
        content: '<p>Second article body.</p>',
        saved: false,
        read: false,
        thumbs_up: false,
        thumbs_down: false,
        hidden: false,
        explicitly_hidden: false,
      },
      neighbors: { previous: 'art-1', next: 'art-3' },
    });
    await mounted.flushUi();
    expect(sendBtn.getAttribute('aria-disabled')).toBe('false');
    expect(sendBtn.getAttribute('aria-busy')).toBe('false');

    sendBtn.click();
    await mounted.flushUi();
    expect(sendBtn.getAttribute('aria-disabled')).toBe('true');
    expect(sendBtn.getAttribute('aria-busy')).toBe('true');
    expect(countSaveCalls('art-2')).toBe(1);

    // Completing art-2 must leave art-1 marked busy.
    resolveArt2Save(
      Response.json({
        success: true,
        queued: 1,
        delivered: 1,
        retrying: 0,
        failed: 0,
      }),
    );
    await mounted.flushUi();
    expect(sendBtn.getAttribute('aria-disabled')).toBe('false');
    expect(sendBtn.getAttribute('aria-busy')).toBe('false');

    mounted.setPageData({
      article: {
        id: 'art-1',
        url: 'https://example.com/posts/art-1',
        title: 'Deduplicating Reader Controls',
        summary: null,
        content: '<p>First article body.</p>',
        saved: false,
        read: false,
        thumbs_up: false,
        thumbs_down: false,
        hidden: false,
        explicitly_hidden: false,
      },
      neighbors: { previous: 'art-0', next: 'art-2' },
    });
    await mounted.flushUi();
    expect(sendBtn.getAttribute('aria-disabled')).toBe('true');
    expect(sendBtn.getAttribute('aria-busy')).toBe('true');

    // Resolving art-2 first must not make the still-pending art-1 request repeatable.
    sendBtn.click();
    const duplicateEnterEvent = Object.assign(
      new mounted.Event('keydown', { bubbles: true, cancelable: true }),
      { key: 'Enter' },
    );
    sendBtn.dispatchEvent(duplicateEnterEvent);
    await mounted.flushUi();
    expect(duplicateEnterEvent.defaultPrevented).toBe(true);
    expect(countSaveCalls('art-1')).toBe(1);

    resolveArt1Save(
      Response.json({
        success: true,
        queued: 1,
        delivered: 1,
        retrying: 0,
        failed: 0,
      }),
    );
    await mounted.flushUi();

    expect(sendBtn.getAttribute('aria-disabled')).toBe('false');
    expect(sendBtn.getAttribute('aria-busy')).toBe('false');
    expect(
      mounted
        .getToasts()
        .some((toast) => toast.message === 'Sent to external service'),
    ).toBe(true);

    await mounted.unmountPage();
  });

  it('triggers external service send on Shift+S, ignores Shift+S while lightbox is open, and preserves lowercase s local save', async () => {
    const mounted = await mountReaderPage({
      content:
        '<p>Body text</p><figure><img src="https://example.com/photo.jpg" alt="Sample photo" /></figure>',
      fetchImpl: async (input, init) => {
        const url = typeof input === 'string' ? input : String(input);
        if (url === '/api/articles/art-1/save' && init?.method === 'POST') {
          return Response.json({
            success: true,
            queued: 1,
            delivered: 1,
            retrying: 0,
            failed: 0,
          });
        }
        return Response.json({ ok: true });
      },
    });

    const countSaveWebhookCalls = () =>
      mounted.fetchMock.mock.calls.filter(
        ([url, init]) =>
          url === '/api/articles/art-1/save' && init?.method === 'POST',
      ).length;

    // Active reader: Shift+S posts to /api/articles/art-1/save and shows toast
    const shiftS = mounted.triggerShortcut('S', { shiftKey: true });
    expect(shiftS.handled).toBe(true);
    expect(shiftS.event.preventDefault).toHaveBeenCalledTimes(1);
    await mounted.flushUi();
    expect(countSaveWebhookCalls()).toBe(1);
    expect(
      mounted
        .getToasts()
        .some((toast) => toast.message === 'Sent to external service'),
    ).toBe(true);

    // Open image lightbox: Shift+S must be ignored
    const zoomBtn = mounted.target.querySelector<HTMLButtonElement>(
      'button[aria-label="Enlarge image: Sample photo"]',
    )!;
    expect(zoomBtn).not.toBeNull();
    zoomBtn.click();
    await mounted.flushUi();
    expect(
      mounted.target.querySelector(
        '[role="dialog"][aria-label="Article image viewer"]',
      ),
    ).not.toBeNull();

    const shiftSInLightbox = mounted.triggerShortcut('S', { shiftKey: true });
    expect(shiftSInLightbox.handled).toBe(false);
    expect(shiftSInLightbox.event.preventDefault).not.toHaveBeenCalled();
    await mounted.flushUi();
    expect(countSaveWebhookCalls()).toBe(1);

    // Close lightbox and verify lowercase s still performs local save via /api/article-state
    const closeBtn = mounted.target.querySelector<HTMLButtonElement>(
      '[role="dialog"][aria-label="Article image viewer"] button[aria-label="Close image viewer"]',
    )!;
    closeBtn.click();
    await mounted.flushUi();

    const lowerS = mounted.triggerShortcut('s');
    expect(lowerS.handled).toBe(true);
    expect(lowerS.event.preventDefault).toHaveBeenCalledTimes(1);
    await mounted.flushUi();
    expect(countSaveWebhookCalls()).toBe(1);

    const stateCalls = mounted.fetchMock.mock.calls.filter(
      ([url, init]) => url === '/api/article-state' && init?.method === 'POST',
    );
    expect(stateCalls.length).toBeGreaterThanOrEqual(1);
    const saveStateCall = stateCalls.find(([, init]) => {
      const body =
        typeof init?.body === 'string'
          ? (JSON.parse(init.body) as { action?: string; articleId?: string })
          : null;
      return body?.articleId === 'art-1' && body?.action === 'save';
    });
    expect(saveStateCall).toBeTruthy();

    await mounted.unmountPage();
  });

  it('renders Edited badge and toggles inline word-level diffs safely before restoring normal article view', async () => {
    const editedAt = Date.UTC(2026, 2, 15, 14, 30, 0);
    const mounted = await mountReaderPage({
      articleOverrides: {
        title: 'City approves revised transit plan',
        content:
          '<p>Officials confirmed the revised corridor adds &lt;script&gt;alert(1)&lt;/script&gt; evening trains.</p>',
        content_updated_at: editedAt,
        revision_count: 2,
        latest_revision: {
          id: 'rev-1',
          title: 'City approves initial transit plan',
          summary: '',
          content:
            '<p>Officials confirmed the initial corridor adds morning trains.</p>',
          captured_at: editedAt,
        },
      },
    });

    const badge = mounted.target.querySelector('[data-article-edited-badge]');
    const toggle = mounted.target.querySelector<HTMLButtonElement>(
      '[data-toggle-article-changes]',
    );
    expect(badge?.textContent).toContain('Edited');
    expect(toggle?.textContent?.trim()).toBe('Show changes');
    expect(toggle?.getAttribute('aria-pressed')).toBe('false');
    expect(mounted.target.querySelector('[data-article-diff-body]')).toBeNull();

    // Toggle diff view on
    toggle?.click();
    await mounted.flushUi();

    expect(toggle?.textContent?.trim()).toBe('Hide changes');
    expect(toggle?.getAttribute('aria-pressed')).toBe('true');

    const titleEl = mounted.target.querySelector('h1');
    expect(titleEl?.querySelector('del.reader-diff-removed')?.textContent).toBe(
      'initial',
    );
    expect(titleEl?.querySelector('ins.reader-diff-added')?.textContent).toBe(
      'revised',
    );

    const diffBody = mounted.target.querySelector('[data-article-diff-body]');
    expect(diffBody).toBeTruthy();
    expect(diffBody?.querySelector('script')).toBeNull();
    const addedTexts = Array.from(
      diffBody?.querySelectorAll('ins.reader-diff-added') ?? [],
    ).map((el) => el.textContent);
    const removedTexts = Array.from(
      diffBody?.querySelectorAll('del.reader-diff-removed') ?? [],
    ).map((el) => el.textContent);
    expect(addedTexts.join(' ')).toContain('<script>alert(1)</script>');
    expect(addedTexts.join(' ')).toContain('revised');
    expect(removedTexts.join(' ')).toContain('initial');
    expect(removedTexts.join(' ')).toContain('morning');

    // Toggle diff view back off -> restores normal article rendering
    toggle?.click();
    await mounted.flushUi();

    expect(toggle?.textContent?.trim()).toBe('Show changes');
    expect(mounted.target.querySelector('[data-article-diff-body]')).toBeNull();
    // The heading is re-keyed when leaving the diff view, so query it again.
    const restoredTitle = mounted.target.querySelector('h1');
    expect(restoredTitle?.querySelector('ins')).toBeNull();
    expect(restoredTitle?.textContent?.trim()).toBe(
      'City approves revised transit plan',
    );

    await mounted.unmountPage();
  });

  it('restricts revision diffs to the matching feed source and closes diff when switching to Archive', async () => {
    const editedAt = Date.UTC(2026, 2, 15, 14, 30, 0);
    const mounted = await mountReaderPage({
      articleOverrides: {
        title: 'City approves revised transit plan',
        content:
          '<p>Officials confirmed the revised corridor adds evening trains.</p>',
        archive_title: 'Archived Mirror Headline',
        archive_content:
          '<p>Completely different archived mirror snapshot text.</p>',
        has_archive_content: true,
        archive_url: 'https://archive.ph/rev-test',
        content_updated_at: editedAt,
        revision_count: 1,
        latest_revision: {
          id: 'rev-feed-1',
          title: 'City approves initial transit plan',
          summary: '',
          content:
            '<p>Officials confirmed the initial corridor adds morning trains.</p>',
          captured_at: editedAt,
        },
      },
    });

    const getSourceTab = (label: string) =>
      Array.from(
        mounted.target.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
      ).find((button) => button.textContent?.trim() === label);

    // Feed HTML is active by default -> Show changes works on feed content
    const toggle = mounted.target.querySelector<HTMLButtonElement>(
      '[data-toggle-article-changes]',
    );
    expect(toggle).not.toBeNull();
    toggle!.click();
    await mounted.flushUi();
    expect(
      mounted.target.querySelector('[data-article-diff-body]'),
    ).not.toBeNull();

    // Switch to Archive tab -> diff closes, toggle hides, archive title & body render without diffing against feed revision
    const archiveTab = getSourceTab('Archive');
    expect(archiveTab).toBeDefined();
    archiveTab!.click();
    await mounted.flushUi();

    expect(mounted.target.querySelector('[data-article-diff-body]')).toBeNull();
    expect(
      mounted.target.querySelector('[data-toggle-article-changes]'),
    ).toBeNull();
    expect(
      mounted.target.querySelector('[data-article-edited-badge]'),
    ).not.toBeNull();
    expect(mounted.target.querySelector('h1')?.querySelector('ins')).toBeNull();
    expect(mounted.target.querySelector('h1')?.textContent?.trim()).toBe(
      'Archived Mirror Headline',
    );
    expect(
      mounted.target.querySelector('#reader-article-panel')?.textContent,
    ).toContain('Completely different archived mirror snapshot text.');

    // Switch back to Feed HTML -> Show changes reappears off and can be toggled cleanly
    const feedTab = getSourceTab('Feed HTML');
    expect(feedTab).toBeDefined();
    feedTab!.click();
    await mounted.flushUi();

    const restoredToggle = mounted.target.querySelector<HTMLButtonElement>(
      '[data-toggle-article-changes]',
    );
    expect(restoredToggle).not.toBeNull();
    expect(restoredToggle?.getAttribute('aria-pressed')).toBe('false');
    expect(mounted.target.querySelector('[data-article-diff-body]')).toBeNull();

    restoredToggle!.click();
    await mounted.flushUi();
    const diffBody = mounted.target.querySelector('[data-article-diff-body]');
    expect(diffBody).not.toBeNull();
    expect(diffBody?.textContent).not.toContain(
      'Completely different archived mirror snapshot text.',
    );
    const restoredAddedTexts = Array.from(
      diffBody?.querySelectorAll(
        '.reader-diff-paragraph ins.reader-diff-added',
      ) ?? [],
    ).map((el) => el.textContent);
    expect(restoredAddedTexts.join(' ')).toContain('revised');

    await mounted.unmountPage();

    // Opening directly in archive mode with stored archive content also hides diff toggle
    const archiveModeMount = await mountReaderPage({
      pageUrl: 'http://localhost/articles/art-1?mode=archive',
      pageDataOverrides: {
        effectiveMode: 'archive',
        archiveFailed: false,
      },
      articleOverrides: {
        title: 'City approves revised transit plan',
        content:
          '<p>Officials confirmed the revised corridor adds evening trains.</p>',
        archive_title: 'Archived Mirror Headline',
        archive_content:
          '<p>Completely different archived mirror snapshot text.</p>',
        has_archive_content: true,
        archive_url: 'https://archive.ph/rev-test',
        content_updated_at: editedAt,
        revision_count: 1,
        latest_revision: {
          id: 'rev-feed-1',
          title: 'City approves initial transit plan',
          summary: '',
          content:
            '<p>Officials confirmed the initial corridor adds morning trains.</p>',
          captured_at: editedAt,
        },
      },
    });
    expect(
      archiveModeMount.target.querySelector('[data-toggle-article-changes]'),
    ).toBeNull();
    expect(
      archiveModeMount.target.querySelector('[data-article-diff-body]'),
    ).toBeNull();
    expect(
      archiveModeMount.target.querySelector('h1')?.textContent?.trim(),
    ).toBe('Archived Mirror Headline');
    await archiveModeMount.unmountPage();
  });

  it('renders search match navigation bar, wraps via buttons and n/Shift+N, opens closed details, clears highlights, and resets Clear on article switch', async () => {
    const mounted = await mountReaderPage({
      pageUrl: 'http://localhost/articles/art-1?from=%2Fsearch%3Fq%3Dquantum',
      title: 'Quantum Breakthrough Overview',
      articleOverrides: {
        author: 'Quantum Researcher',
      },
      content: [
        '<p>Intro paragraph without match.</p>',
        '<p>Body mention of quantum hardware.</p>',
        '<details id="hidden-sec"><summary>More details</summary><p>Hidden quantum secret inside details.</p></details>',
      ].join(''),
    });

    const bar = mounted.target.querySelector<HTMLElement>(
      '[data-search-match-bar]',
    );
    expect(bar).not.toBeNull();
    expect(bar?.hasAttribute('data-no-reader-swipe')).toBe(true);
    expect(bar?.hasAttribute('data-tts-ignore')).toBe(true);
    assertAllVisibleLabelsMatchAccessibleNames(mounted.target);

    const counter = () =>
      mounted.target
        .querySelector('[data-search-match-counter]')
        ?.textContent?.trim();
    const marks = () =>
      Array.from(
        mounted.target.querySelectorAll<HTMLElement>(
          'mark[data-reader-highlight="true"]',
        ),
      );
    const activeMark = () =>
      mounted.target.querySelector<HTMLElement>(
        'mark[data-reader-highlight="true"][data-reader-highlight-active="true"]',
      );

    // 4 matches total: title (1), author (1), body (1), details (1)
    expect(marks()).toHaveLength(4);
    expect(counter()).toBe('1 / 4');
    expect(activeMark()).toBe(mounted.target.querySelector('h1 mark'));

    // Next button steps to match 2 (author)
    const nextBtn = mounted.target.querySelector<HTMLButtonElement>(
      '[data-search-match-next]',
    )!;
    const prevBtn = mounted.target.querySelector<HTMLButtonElement>(
      '[data-search-match-prev]',
    )!;
    nextBtn.click();
    await mounted.flushUi();
    expect(counter()).toBe('2 / 4');
    expect(activeMark()?.textContent).toBe('Quantum');

    // `n` shortcut steps to match 3 (body)
    const nextShortcut = mounted.triggerShortcut('n');
    expect(nextShortcut.handled).toBe(true);
    expect(nextShortcut.event.preventDefault).toHaveBeenCalledTimes(1);
    await mounted.flushUi();
    expect(counter()).toBe('3 / 4');
    expect(activeMark()?.textContent).toBe('quantum');

    // `n` shortcut steps to match 4 inside closed <details>, opening it
    const detailsEl = mounted.target.querySelector<HTMLDetailsElement>(
      '#user-content-hidden-sec',
    )!;
    expect(detailsEl.open).toBe(false);
    mounted.triggerShortcut('n');
    await mounted.flushUi();
    expect(counter()).toBe('4 / 4');
    expect(detailsEl.open).toBe(true);
    expect(activeMark()?.closest('details')).toBe(detailsEl);

    // Wraparound forward: 4 / 4 -> 1 / 4
    mounted.triggerShortcut('n');
    await mounted.flushUi();
    expect(counter()).toBe('1 / 4');

    // Wraparound backward via Shift+N: 1 / 4 -> 4 / 4
    const prevShortcut = mounted.triggerShortcut('N', { shiftKey: true });
    expect(prevShortcut.handled).toBe(true);
    expect(prevShortcut.event.preventDefault).toHaveBeenCalledTimes(1);
    await mounted.flushUi();
    expect(counter()).toBe('4 / 4');

    // Previous button: 4 / 4 -> 3 / 4
    prevBtn.click();
    await mounted.flushUi();
    expect(counter()).toBe('3 / 4');

    // Clear removes highlights and hides bar
    const clearBtn = mounted.target.querySelector<HTMLButtonElement>(
      '[data-search-match-clear]',
    )!;
    clearBtn.click();
    await mounted.flushUi();
    expect(mounted.target.querySelector('[data-search-match-bar]')).toBeNull();
    expect(marks()).toHaveLength(0);

    // Shortcuts no-op once cleared
    const noopShortcut = mounted.triggerShortcut('n');
    expect(noopShortcut.handled).toBe(false);

    // Switching to another article resets Clear dismissal
    mounted.setPageData({
      article: {
        id: 'art-2',
        url: 'https://example.com/posts/art-2',
        title: 'Second Quantum Article',
        summary: null,
        content: '<p>Another quantum result.</p>',
        saved: false,
        read: false,
        thumbs_up: false,
        thumbs_down: false,
        hidden: false,
        explicitly_hidden: false,
      },
      neighbors: { previous: 'art-1', next: 'art-3' },
    });
    await mounted.flushUi();
    expect(
      mounted.target.querySelector('[data-search-match-bar]'),
    ).not.toBeNull();
    expect(counter()).toBe('1 / 2');
    expect(marks()).toHaveLength(2);

    await mounted.unmountPage();
  });

  it('auto-scrolls to the first search match on clean load and suppresses auto-scroll when URL hash, saved reading progress, or resume checkpoint exists', async () => {
    // 1. Clean load -> auto-scrolls to first match
    const cleanMount = await mountReaderPage({
      pageUrl: 'http://localhost/articles/art-1?from=%2Fsearch%3Fq%3Dquantum',
      title: 'Regular Headline',
      content:
        '<p>Lead text.</p><p id="match-p">Deep quantum insight here.</p>',
    });
    const cleanMain = cleanMount.mainEl!;
    Object.defineProperty(cleanMain, 'scrollHeight', {
      configurable: true,
      value: 2400,
    });
    Object.defineProperty(cleanMain, 'clientHeight', {
      configurable: true,
      value: 800,
    });
    attachRect(cleanMain, { top: 0, bottom: 800, height: 800 });

    // Re-switch to a fresh article with geometry attached before scroll restoration
    cleanMount.setPageData({
      article: {
        id: 'art-clean',
        url: 'https://example.com/posts/art-clean',
        title: 'No Match In Title',
        summary: null,
        content:
          '<p>Lead text.</p><p id="match-p-2">Deep quantum insight here.</p>',
        saved: false,
        read: false,
        thumbs_up: false,
        thumbs_down: false,
        hidden: false,
        explicitly_hidden: false,
      },
      neighbors: { previous: 'art-0', next: 'art-2' },
    });
    flushSync();
    await tick();
    const firstMark = cleanMount.target.querySelector<HTMLElement>(
      'mark[data-reader-highlight="true"]',
    );
    expect(firstMark).not.toBeNull();
    attachRect(firstMark!, { top: 1000, bottom: 1024, height: 24 });
    await cleanMount.flushUi();
    expect(cleanMain.scrollTop).toBeGreaterThan(500);

    // 2. Source switch replaces content: clamps active index without overriding scrollTop
    const scrollBeforeSwitch = cleanMain.scrollTop;
    cleanMount.setPageData({
      article: {
        id: 'art-clean',
        url: 'https://example.com/posts/art-clean',
        title: 'No Match In Title',
        summary: null,
        content:
          '<p>Lead text.</p><p>Deep quantum insight and second quantum note.</p>',
        feed_content: '<p>Feed HTML with one quantum mention.</p>',
        body_origin: 'crawled',
        saved: false,
        read: false,
        thumbs_up: false,
        thumbs_down: false,
        hidden: false,
        explicitly_hidden: false,
      },
      neighbors: { previous: 'art-0', next: 'art-2' },
    });
    await cleanMount.flushUi();
    // Advance to match 2 / 2
    cleanMount.triggerShortcut('n');
    await cleanMount.flushUi();
    expect(
      cleanMount.target
        .querySelector('[data-search-match-counter]')
        ?.textContent?.trim(),
    ).toBe('2 / 2');
    cleanMain.scrollTop = scrollBeforeSwitch;
    const feedTab = Array.from(
      cleanMount.target.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
    ).find((b) => b.textContent?.trim() === 'Feed HTML');
    expect(feedTab).toBeDefined();
    feedTab!.click();
    await cleanMount.flushUi();
    expect(
      cleanMount.target
        .querySelector('[data-search-match-counter]')
        ?.textContent?.trim(),
    ).toBe('1 / 1');
    expect(cleanMain.scrollTop).toBe(scrollBeforeSwitch);
    await cleanMount.unmountPage();

    // 3. Saved reading progress suppresses auto-scroll to first match
    const savedProgressMount = await mountReaderPage({
      pageUrl:
        'http://localhost/articles/art-saved?from=%2Fsearch%3Fq%3Dquantum',
      title: 'No Match Title',
      articleOverrides: { id: 'art-saved' },
      content: '<p>Quantum match near bottom.</p>',
      storedReadingProgress: {
        'art-saved': { ratio: 0.5, scrollTop: 800, updatedAt: Date.now() },
      },
    });
    const savedMain = savedProgressMount.mainEl!;
    expect(savedMain.scrollTop).toBe(800);
    expect(
      savedProgressMount.target
        .querySelector('[data-search-match-counter]')
        ?.textContent?.trim(),
    ).toBe('1 / 1');
    await savedProgressMount.unmountPage();

    // 4. Resume checkpoint suppresses auto-scroll to first match
    const checkpointMount = await mountReaderPage({
      pageUrl: 'http://localhost/articles/art-cp?from=%2Fsearch%3Fq%3Dquantum',
      title: 'No Match Title',
      articleOverrides: { id: 'art-cp' },
      content: '<p>Quantum match in body.</p>',
      pageDataOverrides: {
        readingCheckpoint: {
          ratio: 0.45,
          headingId: 'intro',
          headingText: 'Intro',
          updatedAt: Date.now(),
        },
      },
    });
    const cpMain = checkpointMount.mainEl!;
    expect(cpMain.scrollTop).toBe(0);
    expect(
      checkpointMount.target.querySelector('[data-reading-checkpoint-banner]'),
    ).not.toBeNull();
    expect(
      checkpointMount.target.querySelector('[data-search-match-bar]'),
    ).not.toBeNull();
    await checkpointMount.unmountPage();

    // 5. URL hash target suppresses auto-scroll to first match
    const hashMount = await mountReaderPage({
      pageUrl:
        'http://localhost/articles/art-hash?from=%2Fsearch%3Fq%3Dquantum#target-sec',
      title: 'No Match Title',
      articleOverrides: { id: 'art-hash' },
      content:
        '<h2 id="target-sec">Target Section</h2><p>Quantum match elsewhere.</p>',
    });
    hashMount.window.location.hash = '#target-sec';
    const hashMain = hashMount.mainEl!;
    Object.defineProperty(hashMain, 'scrollHeight', {
      configurable: true,
      value: 2400,
    });
    Object.defineProperty(hashMain, 'clientHeight', {
      configurable: true,
      value: 800,
    });
    attachRect(hashMain, { top: 0, bottom: 800, height: 800 });
    hashMount.setPageData({
      article: {
        id: 'art-hash-2',
        url: 'https://example.com/posts/art-hash-2',
        title: 'No Match Title',
        summary: null,
        content:
          '<h2 id="target-sec">Target Section</h2><p>Quantum match much lower.</p>',
        saved: false,
        read: false,
        thumbs_up: false,
        thumbs_down: false,
        hidden: false,
        explicitly_hidden: false,
      },
      neighbors: { previous: 'art-0', next: 'art-2' },
    });
    flushSync();
    await tick();
    const targetHeading = hashMount.target.querySelector<HTMLElement>(
      '#user-content-target-sec',
    );
    const hashMark = hashMount.target.querySelector<HTMLElement>(
      'mark[data-reader-highlight="true"]',
    );
    expect(targetHeading).not.toBeNull();
    expect(hashMark).not.toBeNull();
    attachRect(targetHeading!, { top: 300, bottom: 340, height: 40 });
    attachRect(hashMark!, { top: 1600, bottom: 1624, height: 24 });
    await hashMount.flushUi();
    // Scrolled to heading (~260), NOT to the mark (~1440)
    expect(hashMain.scrollTop).toBeLessThan(500);
    await hashMount.unmountPage();
  });

  it('shows expanded collapsible feed commentary above crawled link-blog articles, resolves relative links per source, toggles open/closed, and hides on Feed HTML and Archive tabs', async () => {
    const mounted = await mountReaderPage({
      articleOverrides: {
        title: 'Linked Deep Dive',
        feed_title: 'Daring Fireball',
        url: 'https://daringfireball.net/linked/2026/05/10/deep-dive',
        external_url: 'https://publisher.example/articles/deep-dive',
        body_origin: 'crawled',
        content:
          '<p>Crawled destination body with <a href="/appendix">publisher appendix</a>.</p>',
        feed_content:
          '<p>Curator commentary with <a href="/archive/2026">feed archive link</a>.</p>',
        archive_content: '<p>Archived mirror body text.</p>',
        has_archive_content: true,
        archive_url: 'https://archive.ph/link-blog-test',
      },
    });

    const callout = mounted.target.querySelector<HTMLDetailsElement>(
      'details[data-feed-commentary-callout]',
    );
    const articlePanel = mounted.target.querySelector<HTMLElement>(
      '#reader-article-panel',
    );
    expect(callout).not.toBeNull();
    expect(articlePanel).not.toBeNull();
    // Defaults to expanded and stays outside #reader-article-panel
    expect(callout!.open).toBe(true);
    expect(articlePanel!.contains(callout!)).toBe(false);
    const parentChildren = Array.from(articlePanel!.parentElement!.children);
    expect(parentChildren.indexOf(callout!)).toBeGreaterThanOrEqual(0);
    expect(parentChildren.indexOf(callout!)).toBeLessThan(
      parentChildren.indexOf(articlePanel!),
    );

    // Header shows title, feed name, and permalink to article.url
    const summary = callout!.querySelector<HTMLElement>(
      'summary[data-feed-commentary-summary]',
    );
    expect(summary?.textContent).toContain("Feed author's note");
    expect(
      callout!
        .querySelector('[data-feed-commentary-feed-title]')
        ?.textContent?.trim(),
    ).toBe('Daring Fireball');
    const permalink = callout!.querySelector<HTMLAnchorElement>(
      'a[data-feed-commentary-permalink]',
    );
    expect(permalink?.getAttribute('href')).toBe(
      'https://daringfireball.net/linked/2026/05/10/deep-dive',
    );
    expect(permalink?.getAttribute('target')).toBe('_blank');

    // Relative links in commentary resolve against article.url; crawled body links resolve against external_url
    const commentaryLink = callout!.querySelector<HTMLAnchorElement>(
      '[data-feed-commentary-body] a',
    );
    expect(commentaryLink?.getAttribute('href')).toBe(
      'https://daringfireball.net/archive/2026',
    );
    const crawledLink = articlePanel!.querySelector<HTMLAnchorElement>('a');
    expect(crawledLink?.getAttribute('href')).toBe(
      'https://publisher.example/appendix',
    );

    assertAllVisibleLabelsMatchAccessibleNames(callout!);

    // Collapse and re-expand native <details>
    callout!.open = false;
    callout!.dispatchEvent(new Event('toggle'));
    await mounted.flushUi();
    expect(callout!.open).toBe(false);

    callout!.open = true;
    callout!.dispatchEvent(new Event('toggle'));
    await mounted.flushUi();
    expect(callout!.open).toBe(true);

    const getSourceTab = (label: string) =>
      Array.from(
        mounted.target.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
      ).find((button) => button.textContent?.trim() === label);

    // Switching to Feed HTML hides the callout and shows only the feed HTML body
    getSourceTab('Feed HTML')!.click();
    await mounted.flushUi();
    expect(
      mounted.target.querySelector('[data-feed-commentary-callout]'),
    ).toBeNull();
    expect(articlePanel!.textContent).toContain('Curator commentary');

    // Switching to Archive also hides the callout
    getSourceTab('Archive')!.click();
    await mounted.flushUi();
    expect(
      mounted.target.querySelector('[data-feed-commentary-callout]'),
    ).toBeNull();
    expect(articlePanel!.textContent).toContain('Archived mirror body text.');

    // Switching back to Full text restores the callout
    getSourceTab('Full text')!.click();
    await mounted.flushUi();
    expect(
      mounted.target.querySelector('[data-feed-commentary-callout]'),
    ).not.toBeNull();

    await mounted.unmountPage();
  });

  it('keeps feed commentary visible in the callout after manually fetching full text on a link-blog post', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/content')) {
        return new Response(
          JSON.stringify({
            content: '<p>Freshly crawled linked destination article text.</p>',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const mounted = await mountReaderPage({
      fetchImpl: fetchMock,
      articleOverrides: {
        title: 'Manual Fetch Link Post',
        feed_title: 'kottke.org',
        url: 'https://kottke.org/26/05/linked-story',
        external_url: 'https://destination.example/story',
        body_origin: 'feed',
        content: '<p>Original curator note from kottke.org.</p>',
        feed_content: null,
      },
    });

    // Before fetching full text, Feed HTML is active -> no duplicate callout
    expect(
      mounted.target.querySelector('[data-feed-commentary-callout]'),
    ).toBeNull();

    // Trigger manual Fetch full text
    const fetchBtn = Array.from(
      mounted.target.querySelectorAll<HTMLButtonElement>('button'),
    ).find((btn) => btn.textContent?.trim() === 'Fetch full text');
    expect(fetchBtn).toBeDefined();
    fetchBtn!.click();
    await mounted.flushUi();
    await mounted.flushUi();

    const callout = mounted.target.querySelector<HTMLDetailsElement>(
      'details[data-feed-commentary-callout]',
    );
    expect(callout).not.toBeNull();
    expect(callout!.open).toBe(true);
    expect(
      callout!.querySelector('[data-feed-commentary-body]')?.textContent,
    ).toContain('Original curator note from kottke.org.');
    expect(
      mounted.target.querySelector('#reader-article-panel')?.textContent,
    ).toContain('Freshly crawled linked destination article text.');

    await mounted.unmountPage();
  });

  it('omits the feed commentary callout for non-link-blog articles, empty feed commentary, or identical text', async () => {
    // 1. Non-link-blog crawled article (no external_url)
    const regularMount = await mountReaderPage({
      articleOverrides: {
        url: 'https://publisher.example/regular-post',
        external_url: null,
        body_origin: 'crawled',
        content: '<p>Crawled full article body.</p>',
        feed_content: '<p>Short feed teaser.</p>',
      },
    });
    expect(
      regularMount.target.querySelector('[data-feed-commentary-callout]'),
    ).toBeNull();
    await regularMount.unmountPage();

    // 2. Crawled article where external_url matches url after normalization
    const sameUrlMount = await mountReaderPage({
      articleOverrides: {
        url: 'https://publisher.example/post/?utm_source=rss#top',
        external_url: 'https://publisher.example/post',
        body_origin: 'crawled',
        content: '<p>Crawled full article body.</p>',
        feed_content: '<p>Short feed teaser.</p>',
      },
    });
    expect(
      sameUrlMount.target.querySelector('[data-feed-commentary-callout]'),
    ).toBeNull();
    await sameUrlMount.unmountPage();

    // 3. Link-blog article with empty / whitespace-only feed_content
    const emptyFeedMount = await mountReaderPage({
      articleOverrides: {
        url: 'https://daringfireball.net/linked/2026/05/10/empty',
        external_url: 'https://publisher.example/story',
        body_origin: 'crawled',
        content: '<p>Crawled full article body.</p>',
        feed_content: '<p>   </p>',
      },
    });
    expect(
      emptyFeedMount.target.querySelector('[data-feed-commentary-callout]'),
    ).toBeNull();
    await emptyFeedMount.unmountPage();

    // 4. Link-blog article whose feed_content text is identical to crawled content
    const identicalMount = await mountReaderPage({
      articleOverrides: {
        url: 'https://daringfireball.net/linked/2026/05/10/identical',
        external_url: 'https://publisher.example/story',
        body_origin: 'crawled',
        content: '<article><p>Exact same paragraph text.</p></article>',
        feed_content: '<p>Exact same paragraph text.</p>',
      },
    });
    expect(
      identicalMount.target.querySelector('[data-feed-commentary-callout]'),
    ).toBeNull();
    await identicalMount.unmountPage();
  });

  it('renders article.author as a clickable search link in the reader header and falls back to plain text when unsearchable', async () => {
    const linkedMount = await mountReaderPage({
      articleOverrides: {
        author: 'Jane "The Boss" Doe',
      },
    });
    const authorLink = linkedMount.target.querySelector(
      '[data-author-search-link]',
    ) as HTMLAnchorElement | null;
    expect(authorLink).not.toBeNull();
    expect(authorLink?.getAttribute('href')).toBe(
      '/search?q=author%3A%22Jane%20%22%22The%20Boss%22%22%20Doe%22',
    );
    expect(authorLink?.textContent).toContain('Jane "The Boss" Doe');
    await linkedMount.unmountPage();

    const punctuationMount = await mountReaderPage({
      articleOverrides: {
        author: '---',
      },
    });
    expect(
      punctuationMount.target.querySelector('[data-author-search-link]'),
    ).toBeNull();
    expect(punctuationMount.target.textContent).toContain('---');
    await punctuationMount.unmountPage();
  });

  it('loads related reading only on request and never preloads an article open', async () => {
    const { target, flushUi, fetchMock, Event } = await mountReaderPage({
      pageUrl:
        'http://localhost/articles/art-1?from=%2Ffeeds%2Fspace%3Fsort%3Dnewest',
      fetchImpl: async () =>
        Response.json({
          articles: [
            {
              id: 'a?b',
              title: 'A new orbit',
              feedTitle: 'Science Weekly',
              publishedAt: null,
            },
            {
              id: 'b',
              title: 'Solar wind',
              feedTitle: 'Space',
              publishedAt: 1779343200000,
            },
          ],
        }),
    });
    const panel = target.querySelector<HTMLElement>('[data-related-reading]')!;
    expect(panel).not.toBeNull();
    expect(target.querySelector('#reader-article-panel')!.contains(panel)).toBe(
      false,
    );
    expect(panel.hasAttribute('data-no-reader-swipe')).toBe(true);
    expect(panel.hasAttribute('data-tts-ignore')).toBe(true);
    const button = panel.querySelector('button')!;
    expect(button.getAttribute('aria-expanded')).toBe('false');
    expect(fetchMock).not.toHaveBeenCalled();
    button.click();
    await flushUi();
    expect(button.getAttribute('aria-expanded')).toBe('true');
    const links = panel.querySelectorAll('a');
    expect(links).toHaveLength(2);
    expect(links[0].textContent).toContain('A new orbit');
    expect(links[0].textContent).toContain('Science Weekly');
    expect(links[0].getAttribute('href')).toBe(
      '/articles/a%3Fb?from=%2Ffeeds%2Fspace%3Fsort%3Dnewest&related=1',
    );
    expect(links[0].getAttribute('data-sveltekit-preload-data')).toBe('false');
    expect(links[0].getAttribute('data-sveltekit-preload-code')).toBe('false');
    expect(links[0].hasAttribute('data-sveltekit-replacestate')).toBe(false);
    links[0].dispatchEvent(new Event('mouseover', { bubbles: true }));
    links[0].focus();
    await flushUi();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/articles/art-1/related',
      expect.objectContaining({
        mode: 'same-origin',
        credentials: 'same-origin',
        cache: 'no-store',
      }),
    );
    expect(globalThis.__readerPageTestMocks!.goto).not.toHaveBeenCalled();
  });

  it('restores the original queue on Back after a related article with matching neighbors', async () => {
    const storedReaderQueue = JSON.stringify({
      ids: ['art-0', 'art-2'],
      source: '/feeds/space',
    });
    const origin = 'http://localhost/articles/art-0?from=%2Ffeeds%2Fspace';
    const originalArticle = {
      id: 'art-0',
      title: 'Original article',
      url: 'https://example.com/posts/art-0',
      content: '<p>Original</p>',
    };
    const { target, setPageUrl, setPageData, flushUi } = await mountReaderPage({
      storedReaderQueue,
      pageUrl: origin,
      articleOverrides: originalArticle,
      pageDataOverrides: { neighbors: null },
    });
    const nextLink = () =>
      target.querySelector('[aria-label="Next article"]')?.getAttribute('href');
    const originalNext = nextLink();
    expect(originalNext).toContain('/articles/art-2?');

    setPageUrl('/articles/art-1?from=%2Ffeeds%2Fspace&related=1');
    setPageData({
      article: { ...originalArticle, id: 'art-1' },
      neighbors: { previous: 'art-0', next: 'art-2' },
    });
    await flushUi();
    expect(sessionStorage.getItem(READER_QUEUE_STORAGE_KEY)).toBe(
      storedReaderQueue,
    );
    expect(
      target.querySelector(
        '[aria-label="Previous article"],[aria-label="Next article"]',
      ),
    ).toBeNull();
    expect(
      target
        .querySelector('[aria-label="Back to article list"]')
        ?.getAttribute('href'),
    ).toBe('/feeds/space');
    expect(
      target.querySelector('a[href*="mode=archive"]')?.getAttribute('href'),
    ).toContain('related=1');

    setPageUrl(origin);
    setPageData({ article: originalArticle, neighbors: null });
    await flushUi();
    expect(nextLink()).toBe(originalNext);
    expect(sessionStorage.getItem(READER_QUEUE_STORAGE_KEY)).toBe(
      storedReaderQueue,
    );
  });

  it('keeps the stepped list position and queue across related and sibling links', async () => {
    const storedReaderQueue = JSON.stringify({
      ids: ['first', 'second', 'art-1', 'next'],
      source: '/saved',
      pagination: { kind: 'articles', limit: 2, nextCursor: null },
    });
    const { target, setPageUrl, setPageData, flushUi, dispatchPrimaryClick } =
      await mountReaderPage({
        storedReaderQueue,
        pageUrl: 'http://localhost/articles/art-1?from=%2Fsaved',
      });
    const scrollKey = 'feed-me-maybe:article-list-scroll:/saved';
    sessionStorage.setItem(
      scrollKey,
      JSON.stringify({ page: 1, scrollTop: 345, targetArticleId: 'first' }),
    );
    const article = {
      id: 'related',
      title: 'Related',
      url: 'https://example.com/story',
      content: '<p>Story</p>',
    };
    setPageUrl('/articles/related?from=%2Fsaved&related=1');
    setPageData({
      article,
      siblingCoverage: [
        { id: 'sibling', feed_title: 'Other feed', title: 'Another account' },
      ],
    });
    await flushUi();
    const href = target
      .querySelector('[data-sibling-article-link]')!
      .getAttribute('href')!;
    expect(href).toBe('/articles/sibling?from=%2Fsaved&related=1');
    setPageUrl(href);
    setPageData({
      article: { ...article, id: 'sibling', saved: true },
      neighbors: { previous: 'art-1', next: 'next' },
    });
    await flushUi();
    target
      .querySelector<HTMLButtonElement>('[aria-label="Save article"]')!
      .click();
    await waitForInFlightReaderTriage();
    await flushUi();
    expect(sessionStorage.getItem(READER_QUEUE_STORAGE_KEY)).toBe(
      storedReaderQueue,
    );
    expect(target.querySelector('[aria-label="Next article"]')).toBeNull();
    dispatchPrimaryClick(
      target.querySelector('[aria-label="Back to article list"]')!,
    );
    await flushUi();
    expect(globalThis.__readerPageTestMocks!.goto).toHaveBeenCalledWith(
      '/saved',
      { replace: true },
    );
    expect(JSON.parse(sessionStorage.getItem(scrollKey)!)).toEqual({
      page: 2,
      scrollTop: 345,
      targetArticleId: 'art-1',
    });
  });

  it('dismisses a related queue member without advancing, and skips it after Back', async () => {
    const { target, setPageUrl, setPageData, flushUi } = await mountReaderPage({
      storedReaderQueue: JSON.stringify({
        ids: ['a', 'art-1', 'c'],
        source: '/inbox',
      }),
      pageUrl: 'http://localhost/articles/art-1?from=%2Finbox&related=1',
    });
    target
      .querySelector<HTMLButtonElement>(
        '[aria-label="Dislike and hide article"]',
      )!
      .click();
    await waitForInFlightReaderTriage();
    await flushUi();
    expect(globalThis.__readerPageTestMocks!.goto).not.toHaveBeenCalled();
    expect(
      JSON.parse(sessionStorage.getItem(READER_QUEUE_STORAGE_KEY)!),
    ).toMatchObject({
      ids: ['a', 'art-1', 'c'],
      dismissedIds: ['art-1'],
    });
    setPageUrl('/articles/a?from=%2Finbox');
    setPageData({
      article: {
        id: 'a',
        title: 'Original',
        url: 'https://example.com/a',
        content: '<p>Original</p>',
      },
      neighbors: { next: 'art-1' },
    });
    await flushUi();
    expect(
      target.querySelector('[aria-label="Next article"]')?.getAttribute('href'),
    ).toContain('/articles/c?');
  });

  it('updates only the matching saved item and blocks pagination and speech auto-advance', async () => {
    const { target, fetchMock, speechSynthesis, flushUi } =
      await mountReaderPage({
        storedReaderQueue: JSON.stringify({
          ids: ['a', 'art-1'],
          dismissedIds: ['a'],
          source: '/saved',
          pagination: { kind: 'articles', nextCursor: 'more' },
        }),
        pageUrl: 'http://localhost/articles/art-1?from=%2Fsaved&related=1',
        articleOverrides: { saved: true },
        content: '<p>Single paragraph</p>',
      });
    expect(target.querySelector('[aria-label="Next article"]')).toBeNull();
    const auto = target.querySelector<HTMLButtonElement>(
      '[data-reader-speech-auto-advance]',
    )!;
    if (auto.getAttribute('aria-pressed') !== 'true') auto.click();
    target
      .querySelector<HTMLButtonElement>('[aria-label="Read article aloud"]')!
      .click();
    await flushUi();
    expect(auto.getAttribute('aria-pressed')).toBe('true');
    speechSynthesis.utterances[0]!.onend?.();
    await flushUi();
    speechSynthesis.utterances[1]!.onend?.();
    await flushUi();
    expect(globalThis.__readerPageTestMocks!.goto).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    const save = target.querySelector<HTMLButtonElement>(
      '[aria-label="Save article"]',
    )!;
    for (const dismissedIds of [['a', 'art-1'], ['a']]) {
      save.click();
      await waitForInFlightReaderTriage();
      await flushUi();
      expect(
        JSON.parse(sessionStorage.getItem(READER_QUEUE_STORAGE_KEY)!),
      ).toMatchObject({
        ids: ['a', 'art-1'],
        dismissedIds,
        pagination: { nextCursor: 'more' },
      });
    }
  });

  it('supports retry and an empty result, then aborts when the reader goes offline', async () => {
    let calls = 0;
    let signal: AbortSignal | null | undefined;
    const { target, flushUi, document, window, Event } = await mountReaderPage({
      fetchImpl: async (_, init) => {
        signal = init?.signal;
        if (++calls === 1) return new Response(null, { status: 503 });
        if (calls === 2) return Response.json({ articles: [] });
        return new Promise<Response>(() => {});
      },
    });
    const panel = target.querySelector<HTMLElement>('[data-related-reading]')!;
    const button = panel.querySelector('button')!;
    button.click();
    await flushUi();
    const retry = panel.querySelectorAll('button')[1];
    retry.focus();
    retry.click();
    await flushUi();
    expect(document.activeElement).toBe(button);
    expect(panel.textContent).toContain('No related articles');
    button.click();
    button.click();
    await flushUi();
    expect(signal?.aborted).toBe(false);
    window.dispatchEvent(new Event('offline'));
    await flushUi();
    expect(signal?.aborted).toBe(true);
    expect(target.querySelector('[data-related-reading]')).toBeNull();
  });

  it('ignores stale related responses and offers sign-in for a current expired session', async () => {
    const pending = Promise.withResolvers<Response>();
    let calls = 0;
    let firstSignal: AbortSignal | null | undefined;
    const { target, setPageData, flushUi } = await mountReaderPage({
      fetchImpl: async (_, init) => {
        if (++calls === 1) {
          firstSignal = init?.signal;
          return pending.promise;
        }
        return new Response(null, { status: 401 });
      },
    });
    const button = () =>
      target.querySelector<HTMLButtonElement>('[data-related-reading] button')!;
    clearSessionExpired();
    try {
      button().click();
      await flushUi();
      for (const [beforeNavigate] of globalThis.__readerPageTestMocks!
        .beforeNavigate.mock.calls) {
        beforeNavigate();
      }
      expect(firstSignal?.aborted).toBe(true);
      setPageData({
        article: {
          id: 'art-2',
          title: 'Another story',
          url: 'https://example.com/story',
          content: '<p>New</p>',
        },
      });
      await flushUi();
      pending.resolve(new Response(null, { status: 401 }));
      await flushUi();
      expect(isSessionExpired()).toBe(false);
      expect(button().getAttribute('aria-expanded')).toBe('false');
      button().click();
      await flushUi();
      expect(isSessionExpired()).toBe(true);
      expect(
        target.querySelector('[data-related-reading] a')?.getAttribute('href'),
      ).toMatch(/^\/login\?/);
    } finally {
      clearSessionExpired();
    }
  });

  it('renders the compact Also covered by section only when sibling coverage exists', async () => {
    const now = Date.UTC(2026, 4, 15, 12, 0, 0);
    const withSiblings = await mountReaderPage({
      pageDataOverrides: {
        siblingCoverage: [
          {
            id: 'art-sib-hn',
            feed_id: 'feed-hn',
            feed_title: 'Hacker News',
            title: 'HN: Cross-Feed Story',
            read: true,
            published_at: now,
            comments_url: 'https://news.ycombinator.com/item?id=999',
          },
          {
            id: 'art-sib-blog',
            feed_id: 'feed-blog',
            feed_title: 'Tech Blog',
            title: 'Test Article',
            read: false,
            published_at: null,
            comments_url: null,
          },
        ],
      },
    });

    const section = withSiblings.target.querySelector(
      '[data-sibling-coverage]',
    );
    expect(section).not.toBeNull();
    expect(section?.textContent).toContain('Also covered by');

    const hnLink = section?.querySelector(
      '[data-sibling-article-link="art-sib-hn"]',
    ) as HTMLAnchorElement | null;
    expect(hnLink?.getAttribute('href')).toBe(
      '/articles/art-sib-hn?from=%2F&related=1',
    );
    expect(hnLink?.getAttribute('data-sveltekit-preload-data')).toBe('false');
    expect(hnLink?.getAttribute('data-sveltekit-preload-code')).toBe('false');
    expect(hnLink?.textContent).toContain('Hacker News');
    expect(hnLink?.textContent).toContain('HN: Cross-Feed Story');

    const hnDiscussion = section?.querySelector(
      '[data-sibling-discussion-link="art-sib-hn"]',
    ) as HTMLAnchorElement | null;
    expect(hnDiscussion?.getAttribute('href')).toBe(
      'https://news.ycombinator.com/item?id=999',
    );
    expect(hnDiscussion?.getAttribute('target')).toBe('_blank');

    expect(
      section?.querySelector('[data-sibling-read-badge]')?.textContent,
    ).toContain('Read');

    const blogLink = section?.querySelector(
      '[data-sibling-article-link="art-sib-blog"]',
    ) as HTMLAnchorElement | null;
    expect(blogLink?.getAttribute('href')).toBe(
      '/articles/art-sib-blog?from=%2F&related=1',
    );
    expect(
      section?.querySelector('[data-sibling-discussion-link="art-sib-blog"]'),
    ).toBeNull();

    await withSiblings.unmountPage();

    const withoutSiblings = await mountReaderPage({
      pageDataOverrides: {
        siblingCoverage: [],
      },
    });
    expect(
      withoutSiblings.target.querySelector('[data-sibling-coverage]'),
    ).toBeNull();
    await withoutSiblings.unmountPage();

    const offline = await mountReaderPage({
      online: false,
      pageDataOverrides: {
        siblingCoverage: [
          {
            id: 'art-sib-offline',
            feed_id: 'feed-hn',
            feed_title: 'Hacker News',
            title: 'Offline sibling',
            read: false,
            published_at: null,
            comments_url: null,
          },
        ],
      },
    });
    expect(offline.target.querySelector('[data-sibling-coverage]')).toBeNull();
    await offline.unmountPage();
  });

  it('linkifies show-notes timestamps for audio articles only, skips links/code/invalid/out-of-range times, and seeks or starts playback on click', async () => {
    const audioStore = await import('#lib/stores/audio-player.svelte.ts');
    audioStore.resetAudioPlayerForTests();

    const bindMediaProps = (
      el: HTMLAudioElement,
      initialCurrentTime = 0,
      initialDuration = 1800,
    ) => {
      let currentTime = initialCurrentTime;
      const duration = initialDuration;
      let src = '';
      Object.defineProperty(el, 'currentTime', {
        configurable: true,
        get: () => currentTime,
        set: (value: number) => {
          currentTime = value;
        },
      });
      Object.defineProperty(el, 'duration', {
        configurable: true,
        get: () => duration,
      });
      Object.defineProperty(el, 'src', {
        configurable: true,
        get: () => src,
        set: (value: string) => {
          src = value;
        },
      });
      el.load = vi.fn();
      el.pause = vi.fn();
      el.play = vi.fn().mockResolvedValue(undefined);
      return {
        getCurrentTime: () => currentTime,
      };
    };

    // 1. Non-audio article leaves timestamps as plain text.
    const textMount = await mountReaderPage({
      articleOverrides: {
        id: 'art-plain-timestamps',
        enclosure_url: null,
        enclosure_kind: null,
      },
      content: '<p>Meeting at 12:30 and 01:15:00.</p>',
    });
    expect(
      textMount.target.querySelectorAll('[data-audio-seek-seconds]').length,
    ).toBe(0);
    await textMount.unmountPage();

    // 2. Audio article linkifies valid timestamps and skips links, code, invalid >59, and out-of-range times.
    const audioMount = await mountReaderPage({
      articleOverrides: {
        id: 'art-pod-timestamps',
        enclosure_url: 'https://cdn.example.com/episodes/ts-1.mp3',
        enclosure_type: 'audio/mpeg',
        enclosure_kind: 'audio',
        enclosure_duration_seconds: 1800,
      },
      content: `
        <p>Intro at 00:00, main topic at 12:34, invalid 12:60 and 65:00, beyond duration 45:00.</p>
        <p><a href="https://example.com">Link 02:15</a> <code>03:30</code> <pre>04:45</pre> <kbd>05:00</kbd> <samp>06:00</samp></p>
      `,
    });
    const rootAudioEl = audioMount.document.createElement('audio');
    const rootMedia = bindMediaProps(rootAudioEl, 0, 1800);
    audioStore.attachAudioElement(rootAudioEl);

    try {
      const tsButtons = Array.from(
        audioMount.target.querySelectorAll<HTMLButtonElement>(
          '[data-audio-seek-seconds]',
        ),
      );
      expect(
        tsButtons.map((btn) => [
          btn.textContent,
          btn.getAttribute('data-audio-seek-seconds'),
          btn.getAttribute('aria-label'),
        ]),
      ).toEqual([
        ['00:00', '0', 'Jump to 00:00'],
        ['12:34', '754', 'Jump to 12:34'],
      ]);

      // Clicking a timestamp while idle starts playback and seeks to 754s.
      audioMount.dispatchPrimaryClick(tsButtons[1]!);
      await audioMount.flushUi();
      expect(audioStore.getAudioPlayerState().track?.articleId).toBe(
        'art-pod-timestamps',
      );
      expect(audioStore.getAudioPlayerState().currentTime).toBe(754);
      audioStore.handleAudioLoadedMetadata();
      expect(rootMedia.getCurrentTime()).toBe(754);

      // Enter on another timestamp while active seeks directly.
      const enter = new audioMount.window.Event('keydown', {
        bubbles: true,
        cancelable: true,
      });
      Object.defineProperty(enter, 'key', { value: 'Enter' });
      tsButtons[0]!.dispatchEvent(enter);
      await audioMount.flushUi();
      expect(rootMedia.getCurrentTime()).toBe(0);
      expect(audioStore.getAudioPlayerState().currentTime).toBe(0);
    } finally {
      audioStore.detachAudioElement(rootAudioEl);
      audioStore.resetAudioPlayerForTests();
      await audioMount.unmountPage();
    }
  });

  it('fetches and renders collapsible Podcasting 2.0 chapters, highlights active chapter, seeks on click, and hides on error', async () => {
    const audioStore = await import('#lib/stores/audio-player.svelte.ts');
    const { clearPodcastChaptersCacheForTests } =
      await import('#lib/utils/podcast-chapters.ts');
    audioStore.resetAudioPlayerForTests();
    clearPodcastChaptersCacheForTests();

    const chaptersResponse = {
      version: '1.2.0',
      chapters: [
        { startTime: 0, title: 'Intro' },
        {
          startTime: 300,
          title: 'Deep Dive',
          url: 'https://example.com/deep-dive',
        },
        { startTime: 900, title: 'Wrap Up' },
      ],
    };

    const mounted = await mountReaderPage({
      articleOverrides: {
        id: 'art-pod-chapters-1',
        enclosure_url: 'https://cdn.example.com/episodes/ch-1.mp3',
        enclosure_type: 'audio/mpeg',
        enclosure_kind: 'audio',
        enclosure_duration_seconds: 1800,
        enclosure_chapters_url: 'https://cdn.example.com/episodes/ch-1.json',
        enclosure_chapters_type: 'application/json+chapters',
      },
      content: '<p>Episode with chapters</p>',
      fetchImpl: async (input) => {
        const url =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        if (url.includes('/api/articles/art-pod-chapters-1/chapters')) {
          return new Response(JSON.stringify(chaptersResponse), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });

    try {
      await mounted.flushUi();
      const toggleBtn = mounted.target.querySelector<HTMLButtonElement>(
        '#reader-enclosure-chapters-toggle',
      );
      expect(toggleBtn).not.toBeNull();
      expect(toggleBtn?.getAttribute('aria-expanded')).toBe('false');
      expect(
        mounted.target.querySelector('#reader-enclosure-chapters-list'),
      ).toBeNull();

      // Expand chapters list
      mounted.dispatchPrimaryClick(toggleBtn!);
      await mounted.flushUi();
      expect(toggleBtn?.getAttribute('aria-expanded')).toBe('true');

      const chapterButtons = Array.from(
        mounted.target.querySelectorAll<HTMLButtonElement>(
          '#reader-enclosure-chapters-list button.reader-chapter-row',
        ),
      );
      expect(chapterButtons.length).toBe(3);
      expect(chapterButtons[0]?.getAttribute('aria-current')).toBe('true');
      expect(chapterButtons[1]?.getAttribute('aria-current')).toBeNull();

      // Click second chapter -> starts audio at 300s and highlights chapter 2
      mounted.dispatchPrimaryClick(chapterButtons[1]!);
      await mounted.flushUi();
      expect(audioStore.getAudioPlayerState().track?.articleId).toBe(
        'art-pod-chapters-1',
      );
      expect(audioStore.getAudioPlayerState().currentTime).toBe(300);
      expect(chapterButtons[0]?.getAttribute('aria-current')).toBeNull();
      expect(chapterButtons[1]?.getAttribute('aria-current')).toBe('true');

      // Collapse chapters list cleanly
      mounted.dispatchPrimaryClick(toggleBtn!);
      await mounted.flushUi();
      expect(toggleBtn?.getAttribute('aria-expanded')).toBe('false');
      expect(
        mounted.target.querySelector('#reader-enclosure-chapters-list'),
      ).toBeNull();
    } finally {
      audioStore.resetAudioPlayerForTests();
      clearPodcastChaptersCacheForTests();
      await mounted.unmountPage();
    }

    // Error response hides chapter panel silently
    const failedMount = await mountReaderPage({
      articleOverrides: {
        id: 'art-pod-chapters-err',
        enclosure_url: 'https://cdn.example.com/episodes/ch-err.mp3',
        enclosure_type: 'audio/mpeg',
        enclosure_kind: 'audio',
        enclosure_chapters_url: 'https://cdn.example.com/episodes/ch-err.json',
        enclosure_chapters_type: 'application/json+chapters',
      },
      content: '<p>Episode with broken chapters</p>',
      fetchImpl: async (input) => {
        const url =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        if (url.includes('/api/articles/art-pod-chapters-err/chapters')) {
          return new Response(JSON.stringify({ error: 'Bad gateway' }), {
            status: 502,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    try {
      await failedMount.flushUi();
      expect(
        failedMount.target.querySelector('#reader-enclosure-chapters'),
      ).toBeNull();
    } finally {
      await failedMount.unmountPage();
    }
  });

  it('marks session expired and hides chapters panel when chapters endpoint returns HTTP 401', async () => {
    const { clearSessionExpired, isSessionExpired } =
      await import('#lib/client/auth.ts');
    const { clearPodcastChaptersCacheForTests } =
      await import('#lib/utils/podcast-chapters.ts');
    clearSessionExpired();
    clearPodcastChaptersCacheForTests();

    const mounted = await mountReaderPage({
      articleOverrides: {
        id: 'art-pod-chapters-401',
        enclosure_url: 'https://cdn.example.com/episodes/ch-401.mp3',
        enclosure_type: 'audio/mpeg',
        enclosure_kind: 'audio',
        enclosure_chapters_url: 'https://cdn.example.com/episodes/ch-401.json',
        enclosure_chapters_type: 'application/json+chapters',
      },
      content: '<p>Episode with expired session</p>',
      fetchImpl: async (input) => {
        const url =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        if (url.includes('/api/articles/art-pod-chapters-401/chapters')) {
          return new Response(JSON.stringify({ error: 'Unauthorized' }), {
            status: 401,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });

    try {
      await mounted.flushUi();
      expect(isSessionExpired()).toBe(true);
      expect(
        mounted.target.querySelector('#reader-enclosure-chapters'),
      ).toBeNull();
    } finally {
      clearSessionExpired();
      clearPodcastChaptersCacheForTests();
      await mounted.unmountPage();
    }
  });

  it('renders reader-chapter-link class and includes all chapter controls in coarse-pointer 2.75rem touch target rule', async () => {
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const { clearPodcastChaptersCacheForTests } =
      await import('#lib/utils/podcast-chapters.ts');
    clearPodcastChaptersCacheForTests();

    const mounted = await mountReaderPage({
      articleOverrides: {
        id: 'art-pod-chapters-touch',
        enclosure_url: 'https://cdn.example.com/episodes/ch-touch.mp3',
        enclosure_type: 'audio/mpeg',
        enclosure_kind: 'audio',
        enclosure_duration_seconds: 1800,
        enclosure_chapters_url:
          'https://cdn.example.com/episodes/ch-touch.json',
        enclosure_chapters_type: 'application/json+chapters',
      },
      content: '<p>Episode with touch-friendly chapters</p>',
      fetchImpl: async (input) => {
        const url =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        if (url.includes('/api/articles/art-pod-chapters-touch/chapters')) {
          return new Response(
            JSON.stringify({
              version: '1.2.0',
              chapters: [
                {
                  startTime: 0,
                  title: 'Intro',
                  url: 'https://example.com/intro',
                },
              ],
            }),
            {
              status: 200,
              headers: { 'content-type': 'application/json' },
            },
          );
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });

    try {
      await mounted.flushUi();
      const toggleBtn = mounted.target.querySelector<HTMLButtonElement>(
        '#reader-enclosure-chapters-toggle',
      );
      expect(toggleBtn).not.toBeNull();

      mounted.dispatchPrimaryClick(toggleBtn!);
      await mounted.flushUi();

      const chapterRow = mounted.target.querySelector<HTMLButtonElement>(
        '#reader-enclosure-chapters-list button.reader-chapter-row',
      );
      const chapterLink = mounted.target.querySelector<HTMLAnchorElement>(
        '#reader-enclosure-chapters-list a.reader-chapter-link',
      );
      expect(chapterRow).not.toBeNull();
      expect(chapterLink).not.toBeNull();
      expect(chapterLink?.getAttribute('href')).toBe(
        'https://example.com/intro',
      );

      const appCss = readFileSync(
        resolve(process.cwd(), 'src/app.css'),
        'utf8',
      );
      const coarseMatch = appCss.match(
        /@media \(pointer: coarse\)\s*\{([\s\S]*?)\n\}/,
      );
      expect(coarseMatch?.[1]).toContain('#reader-enclosure-chapters-toggle');
      expect(coarseMatch?.[1]).toContain('.reader-chapter-row');
      expect(coarseMatch?.[1]).toContain('.reader-chapter-link');
      expect(coarseMatch?.[1]).toContain('min-width: 2.75rem');
      expect(coarseMatch?.[1]).toContain('min-height: 2.75rem');
    } finally {
      clearPodcastChaptersCacheForTests();
      await mounted.unmountPage();
    }
  });

  it('queues audio enclosure from #reader-enclosure-audio-bar without interrupting active playback', async () => {
    const audioStore = await import('#lib/stores/audio-player.svelte.ts');
    audioStore.resetAudioPlayerForTests();
    audioStore.configureAudioPlayerForTests({
      storage: null,
      mediaSession: null,
      offline: false,
    });

    await audioStore.loadAndPlayAudio({
      articleId: 'currently-playing',
      articleTitle: 'Currently Playing Episode',
      feedTitle: 'Active Podcast',
      enclosureUrl: 'https://cdn.example.com/active.mp3',
      durationSeconds: 1800,
    });
    expect(audioStore.getAudioPlayerState().isPlaying).toBe(true);

    const mounted = await mountReaderPage({
      articleOverrides: {
        id: 'reader-pod-queue-1',
        title: 'Reader Podcast Episode',
        feed_title: 'Reader Show',
        feed_audio_playback_rate: 1.75,
        feed_audio_skip_intro_secs: 10,
        feed_audio_skip_outro_secs: 30,
        enclosure_url: 'https://cdn.example.com/episodes/queue-1.mp3',
        enclosure_type: 'audio/mpeg',
        enclosure_kind: 'audio',
        enclosure_duration_seconds: 1500,
      },
      content: '<p>Show notes for queued episode.</p>',
    });

    try {
      await mounted.flushUi();
      const playNextBtn = mounted.target.querySelector<HTMLButtonElement>(
        '#reader-enclosure-play-next',
      )!;
      const addLastBtn = mounted.target.querySelector<HTMLButtonElement>(
        '#reader-enclosure-add-up-next',
      )!;
      expect(playNextBtn).not.toBeNull();
      expect(addLastBtn).not.toBeNull();

      addLastBtn.click();
      flushSync();
      expect(audioStore.getAudioPlayerState().track?.articleId).toBe(
        'currently-playing',
      );
      expect(audioStore.getAudioPlayerState().isPlaying).toBe(true);
      expect(
        audioStore.getAudioPlayerState().queue.map((t) => t.articleId),
      ).toEqual(['reader-pod-queue-1']);
      expect(audioStore.getAudioPlayerState().queue[0]).toMatchObject({
        audioPlaybackRate: 1.75,
        audioSkipIntroSecs: 10,
        audioSkipOutroSecs: 30,
      });

      // Enqueue another episode and verify Play next moves reader episode to front.
      audioStore.enqueueAudioTrack(
        {
          articleId: 'other-queued',
          articleTitle: 'Other Episode',
          feedTitle: 'Other Show',
          enclosureUrl: 'https://cdn.example.com/other.mp3',
          durationSeconds: 600,
        },
        'next',
      );
      expect(
        audioStore.getAudioPlayerState().queue.map((t) => t.articleId),
      ).toEqual(['other-queued', 'reader-pod-queue-1']);

      playNextBtn.click();
      flushSync();
      expect(
        audioStore.getAudioPlayerState().queue.map((t) => t.articleId),
      ).toEqual(['reader-pod-queue-1', 'other-queued']);
    } finally {
      audioStore.resetAudioPlayerForTests();
      await mounted.unmountPage();
    }
  });

  it('wires t, z, and e shortcuts in the reader with focus restoration and offline guards', async () => {
    const mounted = await mountReaderPage({
      articleOverrides: {
        id: 'art-reader-shortcuts-1',
        title: 'Keyboard Triage Article',
        user_tags: ['alpha'],
        note: '',
      },
      fetchImpl: async (input, init) => {
        const url = String(input);
        if (url.includes('/tags') && init?.method === 'POST') {
          return new Response(JSON.stringify({ tags: ['alpha', 'beta'] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url.includes('/note') && init?.method === 'PATCH') {
          return new Response(
            JSON.stringify({
              note: 'Saved takeaway',
              noteUpdatedAt: '2026-12-31T15:00:00.000Z',
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    });

    try {
      // 1. Pressing t focuses [data-article-tag-input], submits on Enter, and restores reader focus on Escape
      const tResult = mounted.triggerShortcut('t');
      expect(tResult.handled).toBe(true);
      expect(tResult.event.preventDefault).toHaveBeenCalledOnce();
      await mounted.flushUi();

      const tagInput = mounted.target.querySelector<HTMLInputElement>(
        '[data-article-tag-input]',
      );
      expect(tagInput).not.toBeNull();
      expect(mounted.document.activeElement).toBe(tagInput);

      tagInput!.value = 'beta';
      tagInput!.dispatchEvent(
        new mounted.window.Event('input', { bubbles: true }),
      );
      flushSync();
      tagInput!.dispatchEvent(
        Object.assign(
          new mounted.window.Event('keydown', {
            bubbles: true,
            cancelable: true,
          }),
          { key: 'Enter' },
        ),
      );
      await vi.waitFor(() => {
        expect(
          mounted.target.querySelector('[data-article-tag-pill="beta"]'),
        ).not.toBeNull();
      });

      mounted.focusMainContent.mockClear();
      tagInput!.dispatchEvent(
        Object.assign(
          new mounted.window.Event('keydown', {
            bubbles: true,
            cancelable: true,
          }),
          { key: 'Escape' },
        ),
      );
      await mounted.flushUi();
      expect(
        mounted.target.querySelector('[data-article-tag-input]'),
      ).toBeNull();
      expect(mounted.focusMainContent).toHaveBeenCalledOnce();

      // 2. Pressing e expands [data-article-note-editor], focuses textarea, saves valid changes & restores focus on Escape
      mounted.focusMainContent.mockClear();
      const eResult = mounted.triggerShortcut('e');
      expect(eResult.handled).toBe(true);
      expect(eResult.event.preventDefault).toHaveBeenCalledOnce();
      await mounted.flushUi();

      const noteInput = mounted.target.querySelector<HTMLTextAreaElement>(
        '[data-article-note-input]',
      );
      expect(noteInput).not.toBeNull();
      expect(mounted.document.activeElement).toBe(noteInput);

      noteInput!.value = 'Saved takeaway';
      noteInput!.dispatchEvent(
        new mounted.window.Event('input', { bubbles: true }),
      );
      flushSync();
      noteInput!.dispatchEvent(
        Object.assign(
          new mounted.window.Event('keydown', {
            bubbles: true,
            cancelable: true,
          }),
          { key: 'Escape' },
        ),
      );
      await mounted.flushUi();
      expect(mounted.focusMainContent).toHaveBeenCalledOnce();
      await vi.waitFor(() => {
        expect(
          mounted.fetchMock.mock.calls.some(
            ([url, init]) =>
              String(url).includes('/note') && init?.method === 'PATCH',
          ),
        ).toBe(true);
      });

      // 3. Pressing z opens [data-reader-snooze], focuses first preset, and restores focus on Escape and selection
      mounted.focusMainContent.mockClear();
      const zResult = mounted.triggerShortcut('z');
      expect(zResult.handled).toBe(true);
      expect(zResult.event.preventDefault).toHaveBeenCalledOnce();
      await mounted.flushUi();

      const snoozeDetails = mounted.target.querySelector<HTMLDetailsElement>(
        '[data-reader-snooze]',
      );
      const firstSnoozeBtn = mounted.target.querySelector<HTMLButtonElement>(
        '#reader-snooze-menu button:not(:disabled)',
      );
      expect(snoozeDetails?.hasAttribute('open')).toBe(true);
      expect(firstSnoozeBtn).not.toBeNull();
      expect(mounted.document.activeElement).toBe(firstSnoozeBtn);

      // Escape closes snooze menu and restores reader focus instead of summary
      firstSnoozeBtn!.dispatchEvent(
        Object.assign(
          new mounted.window.Event('keydown', {
            bubbles: true,
            cancelable: true,
          }),
          { key: 'Escape' },
        ),
      );
      await mounted.flushUi();
      expect(snoozeDetails?.hasAttribute('open')).toBe(false);
      expect(mounted.focusMainContent).toHaveBeenCalledOnce();

      // Re-open via z and pick the first preset -> closes menu and restores reader focus
      mounted.focusMainContent.mockClear();
      expect(mounted.triggerShortcut('z').handled).toBe(true);
      await mounted.flushUi();
      const presetBtn = mounted.target.querySelector<HTMLButtonElement>(
        '#reader-snooze-menu button[data-reader-snooze-preset]',
      )!;
      presetBtn.click();
      await mounted.flushUi();
      expect(snoozeDetails?.hasAttribute('open')).toBe(false);
      expect(mounted.focusMainContent).toHaveBeenCalledOnce();
    } finally {
      await mounted.unmountPage();
    }
  });

  it('blocks t and e shortcuts when the reader is offline', async () => {
    const mounted = await mountReaderPage({
      articleOverrides: {
        id: 'art-reader-offline-shortcuts',
        note: '',
      },
    });

    try {
      mounted.window.dispatchEvent(new mounted.window.Event('offline'));
      await mounted.flushUi();

      const tResult = mounted.triggerShortcut('t');
      expect(tResult.handled).toBe(false);
      expect(tResult.event.preventDefault).not.toHaveBeenCalled();
      expect(
        mounted.target.querySelector('[data-article-tag-input]'),
      ).toBeNull();

      const eResult = mounted.triggerShortcut('e');
      expect(eResult.handled).toBe(false);
      expect(eResult.event.preventDefault).not.toHaveBeenCalled();
      expect(
        mounted.target.querySelector('[data-article-note-input]'),
      ).toBeNull();
    } finally {
      await mounted.unmountPage();
    }
  });

  it('lazy-loads collapsible Podcasting 2.0 transcript on expand, filters cues by search, highlights active cue, seeks on click, and supports retry on error', async () => {
    const audioStore = await import('#lib/stores/audio-player.svelte.ts');
    const { clearPodcastTranscriptCacheForTests } =
      await import('#lib/utils/podcast-transcript.ts');
    audioStore.resetAudioPlayerForTests();
    clearPodcastTranscriptCacheForTests();

    const transcriptResponse = {
      format: 'vtt',
      timed: true,
      cues: [
        {
          startTime: 845,
          endTime: 857,
          speaker: 'Alex Chen',
          text: 'When a client reconnects after three days offline.',
        },
        {
          startTime: 858,
          endTime: 871,
          speaker: 'Maya Patel',
          text: 'We pair Hybrid Logical Clocks with deterministic tie-breakers.',
        },
        {
          startTime: 872,
          endTime: 888,
          speaker: 'Alex Chen',
          text: 'How do you handle schema migrations for older clients?',
        },
      ],
    };

    let transcriptFetchCount = 0;
    const mounted = await mountReaderPage({
      articleOverrides: {
        id: 'art-pod-transcript-1',
        enclosure_url: 'https://cdn.example.com/episodes/tr-1.mp3',
        enclosure_type: 'audio/mpeg',
        enclosure_kind: 'audio',
        enclosure_duration_seconds: 2890,
        enclosure_transcript_url: 'https://cdn.example.com/episodes/tr-1.vtt',
        enclosure_transcript_type: 'text/vtt',
      },
      content: '<p>Episode with transcript</p>',
      fetchImpl: async (input) => {
        const url =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        if (url.includes('/api/articles/art-pod-transcript-1/transcript')) {
          transcriptFetchCount++;
          return new Response(JSON.stringify(transcriptResponse), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });

    try {
      await mounted.flushUi();
      const toggleBtn = mounted.target.querySelector<HTMLButtonElement>(
        '#reader-enclosure-transcript-toggle',
      );
      expect(toggleBtn).not.toBeNull();
      expect(toggleBtn?.getAttribute('aria-expanded')).toBe('false');
      expect(
        mounted.target.querySelector('#reader-enclosure-transcript-panel'),
      ).toBeNull();
      // Lazy-loaded: no fetch before expanding
      expect(transcriptFetchCount).toBe(0);

      // Expand transcript -> fetches cues
      mounted.dispatchPrimaryClick(toggleBtn!);
      await mounted.flushUi();
      expect(toggleBtn?.getAttribute('aria-expanded')).toBe('true');
      expect(transcriptFetchCount).toBe(1);
      expect(toggleBtn?.getAttribute('aria-controls')).toBe(
        'reader-enclosure-transcript-panel',
      );
      expect(toggleBtn?.textContent).toContain('Transcript (3 cues)');

      const cueButtons = Array.from(
        mounted.target.querySelectorAll<HTMLButtonElement>(
          '#reader-enclosure-transcript-list button.reader-transcript-row',
        ),
      );
      expect(cueButtons.length).toBe(3);
      expect(cueButtons[0]?.textContent).toContain('14:05');
      expect(cueButtons[0]?.textContent).toContain('Alex Chen:');

      // Click second cue -> seeks audio to 858s and highlights active cue
      mounted.dispatchPrimaryClick(cueButtons[1]!);
      await mounted.flushUi();
      expect(audioStore.getAudioPlayerState().track?.articleId).toBe(
        'art-pod-transcript-1',
      );
      expect(audioStore.getAudioPlayerState().currentTime).toBe(858);
      expect(cueButtons[1]?.getAttribute('aria-current')).toBe('true');
      expect(cueButtons[0]?.getAttribute('aria-current')).toBeNull();

      // Filter cues via search input (case-insensitive)
      const searchInput = mounted.target.querySelector<HTMLInputElement>(
        '#reader-enclosure-transcript-search',
      );
      expect(searchInput).not.toBeNull();
      // The live region must exist before its text changes to be announced.
      expect(
        mounted.target
          .querySelector('#reader-enclosure-transcript-match-count')
          ?.getAttribute('role'),
      ).toBe('status');
      searchInput!.value = 'hybrid logical';
      searchInput!.dispatchEvent(
        new mounted.window.Event('input', { bubbles: true }),
      );
      await mounted.flushUi();

      expect(
        mounted.target.querySelector('#reader-enclosure-transcript-match-count')
          ?.textContent,
      ).toContain('1 match');
      const filteredButtons = mounted.target.querySelectorAll(
        '#reader-enclosure-transcript-list button.reader-transcript-row',
      );
      expect(filteredButtons.length).toBe(1);
      expect(filteredButtons[0]?.textContent).toContain('Maya Patel:');

      // Collapse transcript cleanly
      mounted.dispatchPrimaryClick(toggleBtn!);
      await mounted.flushUi();
      expect(toggleBtn?.getAttribute('aria-expanded')).toBe('false');
      expect(
        mounted.target.querySelector('#reader-enclosure-transcript-panel'),
      ).toBeNull();
    } finally {
      audioStore.resetAudioPlayerForTests();
      clearPodcastTranscriptCacheForTests();
      await mounted.unmountPage();
    }

    // Error state shows retry button and succeeds on retry
    let attempt = 0;
    const retryMount = await mountReaderPage({
      articleOverrides: {
        id: 'art-pod-transcript-retry',
        enclosure_url: 'https://cdn.example.com/episodes/tr-retry.mp3',
        enclosure_type: 'audio/mpeg',
        enclosure_kind: 'audio',
        enclosure_transcript_url:
          'https://cdn.example.com/episodes/tr-retry.vtt',
        enclosure_transcript_type: 'text/vtt',
      },
      content: '<p>Episode with flaky transcript</p>',
      fetchImpl: async (input) => {
        const url =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        if (url.includes('/api/articles/art-pod-transcript-retry/transcript')) {
          attempt++;
          if (attempt === 1) {
            return new Response(JSON.stringify({ error: 'Upstream failed' }), {
              status: 502,
              headers: { 'content-type': 'application/json' },
            });
          }
          return new Response(
            JSON.stringify({
              format: 'text',
              timed: false,
              cues: [{ startTime: null, text: 'Recovered transcript line.' }],
            }),
            {
              status: 200,
              headers: { 'content-type': 'application/json' },
            },
          );
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });

    try {
      await retryMount.flushUi();
      const toggleBtn = retryMount.target.querySelector<HTMLButtonElement>(
        '#reader-enclosure-transcript-toggle',
      );
      retryMount.dispatchPrimaryClick(toggleBtn!);
      await retryMount.flushUi();

      expect(
        retryMount.target.querySelector('#reader-enclosure-transcript-error')
          ?.textContent,
      ).toContain('Unable to load transcript.');

      const retryBtn = retryMount.target.querySelector<HTMLButtonElement>(
        '#reader-enclosure-transcript-retry',
      );
      expect(retryBtn).not.toBeNull();
      retryMount.dispatchPrimaryClick(retryBtn!);
      await retryMount.flushUi();

      expect(
        retryMount.target.querySelector('#reader-enclosure-transcript-error'),
      ).toBeNull();
      expect(
        retryMount.target.querySelector('#reader-enclosure-transcript-list')
          ?.textContent,
      ).toContain('Recovered transcript line.');
    } finally {
      clearPodcastTranscriptCacheForTests();
      await retryMount.unmountPage();
    }

    // Hidden when article has no transcript URL
    const noTranscriptMount = await mountReaderPage({
      articleOverrides: {
        id: 'art-pod-no-transcript',
        enclosure_url: 'https://cdn.example.com/episodes/no-tr.mp3',
        enclosure_type: 'audio/mpeg',
        enclosure_kind: 'audio',
      },
      content: '<p>Episode without transcript</p>',
    });

    try {
      await noTranscriptMount.flushUi();
      expect(
        noTranscriptMount.target.querySelector('#reader-enclosure-transcript'),
      ).toBeNull();
    } finally {
      await noTranscriptMount.unmountPage();
    }
  });

  it('applies coarse-pointer 2.75rem touch targets, 1rem search font size, and word-wrapping classes to podcast transcript controls and cues', async () => {
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const { clearPodcastTranscriptCacheForTests } =
      await import('#lib/utils/podcast-transcript.ts');
    clearPodcastTranscriptCacheForTests();

    const mounted = await mountReaderPage({
      articleOverrides: {
        id: 'art-pod-transcript-touch-wrap',
        enclosure_url: 'https://cdn.example.com/episodes/tr-touch.mp3',
        enclosure_type: 'audio/mpeg',
        enclosure_kind: 'audio',
        enclosure_duration_seconds: 1800,
        enclosure_transcript_url:
          'https://cdn.example.com/episodes/tr-touch.vtt',
        enclosure_transcript_type: 'text/vtt',
      },
      content: '<p>Episode with touch-friendly transcript</p>',
      fetchImpl: async (input) => {
        const url =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        if (
          url.includes('/api/articles/art-pod-transcript-touch-wrap/transcript')
        ) {
          return new Response(
            JSON.stringify({
              format: 'vtt',
              timed: true,
              cues: [
                {
                  startTime: 12,
                  endTime: 24,
                  speaker: 'Host',
                  text: 'https://example.com/very/long/unbroken/path/segment/without/spaces/for/wrapping',
                },
                {
                  startTime: null,
                  text: 'UnbrokenTokenWithoutSpaces_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789',
                },
              ],
            }),
            {
              status: 200,
              headers: { 'content-type': 'application/json' },
            },
          );
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });

    try {
      await mounted.flushUi();
      const toggleBtn = mounted.target.querySelector<HTMLButtonElement>(
        '#reader-enclosure-transcript-toggle',
      );
      expect(toggleBtn).not.toBeNull();

      mounted.dispatchPrimaryClick(toggleBtn!);
      await mounted.flushUi();

      const searchInput = mounted.target.querySelector<HTMLInputElement>(
        '#reader-enclosure-transcript-search',
      );
      const timedRow = mounted.target.querySelector<HTMLButtonElement>(
        '#reader-enclosure-transcript-list button.reader-transcript-row',
      );
      const untimedRow = mounted.target.querySelector<HTMLDivElement>(
        '#reader-enclosure-transcript-list div.reader-transcript-row',
      );
      expect(searchInput).not.toBeNull();
      expect(timedRow).not.toBeNull();
      expect(untimedRow).not.toBeNull();

      const timedTextSpan = timedRow?.querySelectorAll('span')[1];
      const untimedTextSpan = untimedRow?.querySelector('span');
      for (const span of [timedTextSpan, untimedTextSpan]) {
        expect(span).not.toBeNull();
        expect(span?.className).toContain('min-w-0');
        expect(span?.className).toContain('flex-1');
        expect(span?.className).toContain('break-words');
        expect(span?.className).toContain('[overflow-wrap:anywhere]');
        expect(span?.className).toContain('leading-relaxed');
      }

      const appCss = readFileSync(
        resolve(process.cwd(), 'src/app.css'),
        'utf8',
      );
      const coarseMatch = appCss.match(
        /@media \(pointer: coarse\)\s*\{([\s\S]*?)\n\}/,
      );
      const coarseBlock = coarseMatch?.[1] ?? '';
      expect(coarseBlock).toContain('#reader-enclosure-transcript-toggle');
      expect(coarseBlock).toContain('#reader-enclosure-transcript-retry');
      expect(coarseBlock).toContain('#reader-enclosure-transcript-search');
      expect(coarseBlock).toContain('button.reader-transcript-row');
      expect(coarseBlock).toContain('min-width: 2.75rem');
      expect(coarseBlock).toContain('min-height: 2.75rem');
      expect(coarseBlock).toMatch(
        /#reader-enclosure-transcript-search\s*\{[^}]*font-size:\s*1rem\b/,
      );
    } finally {
      clearPodcastTranscriptCacheForTests();
      await mounted.unmountPage();
    }
  });

  it('restores keyboard focus after podcast transcript retry settles and respects user focus changes', async () => {
    const { clearPodcastTranscriptCacheForTests } =
      await import('#lib/utils/podcast-transcript.ts');
    clearPodcastTranscriptCacheForTests();

    const createTranscriptFetch = (
      handlers: Array<() => Promise<Response> | Response>,
    ) => {
      let attempt = 0;
      return async (input: string | URL | Request) => {
        const url =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        if (url.includes('/transcript')) {
          const handler = handlers[Math.min(attempt, handlers.length - 1)];
          attempt++;
          return await handler();
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      };
    };

    const failResponse = () =>
      new Response(JSON.stringify({ error: 'Upstream failed' }), {
        status: 502,
        headers: { 'content-type': 'application/json' },
      });

    const cuesResponse = () =>
      new Response(
        JSON.stringify({
          format: 'vtt',
          timed: true,
          cues: [{ startTime: 5, text: 'Recovered cue text.' }],
        }),
        {
          status: 200,
          headers: { 'content-type': 'application/json' },
        },
      );

    const emptyResponse = () =>
      new Response(
        JSON.stringify({
          format: 'vtt',
          timed: true,
          cues: [],
        }),
        {
          status: 200,
          headers: { 'content-type': 'application/json' },
        },
      );

    const baseOverrides = (id: string) => ({
      id,
      enclosure_url: `https://cdn.example.com/episodes/${id}.mp3`,
      enclosure_type: 'audio/mpeg',
      enclosure_kind: 'audio' as const,
      enclosure_transcript_url: `https://cdn.example.com/episodes/${id}.vtt`,
      enclosure_transcript_type: 'text/vtt',
    });

    // 1. Retry succeeds with cues -> focuses search input
    const successMount = await mountReaderPage({
      articleOverrides: baseOverrides('art-pod-tr-focus-success'),
      content: '<p>Episode</p>',
      fetchImpl: createTranscriptFetch([failResponse, cuesResponse]),
    });
    try {
      await successMount.flushUi();
      const toggleBtn = successMount.target.querySelector<HTMLButtonElement>(
        '#reader-enclosure-transcript-toggle',
      )!;
      successMount.dispatchPrimaryClick(toggleBtn);
      await successMount.flushUi();

      const retryBtn = successMount.target.querySelector<HTMLButtonElement>(
        '#reader-enclosure-transcript-retry',
      )!;
      retryBtn.focus();
      expect(successMount.document.activeElement).toBe(retryBtn);

      const inputFocus = vi.spyOn(
        Object.getPrototypeOf(
          successMount.document.createElement('input'),
        ) as HTMLInputElement,
        'focus',
      );
      successMount.dispatchPrimaryClick(retryBtn);
      await successMount.flushUi();

      const searchInput = successMount.target.querySelector<HTMLInputElement>(
        '#reader-enclosure-transcript-search',
      );
      expect(searchInput).not.toBeNull();
      expect(successMount.document.activeElement).toBe(searchInput);
      // Restoring focus must not scroll a reader who has moved down the page.
      expect(inputFocus).toHaveBeenCalledWith({ preventScroll: true });
      inputFocus.mockRestore();
    } finally {
      clearPodcastTranscriptCacheForTests();
      await successMount.unmountPage();
    }

    // 2. Repeated retry error -> focuses newly rendered retry button
    const errorMount = await mountReaderPage({
      articleOverrides: baseOverrides('art-pod-tr-focus-error'),
      content: '<p>Episode</p>',
      fetchImpl: createTranscriptFetch([failResponse, failResponse]),
    });
    try {
      await errorMount.flushUi();
      const toggleBtn = errorMount.target.querySelector<HTMLButtonElement>(
        '#reader-enclosure-transcript-toggle',
      )!;
      errorMount.dispatchPrimaryClick(toggleBtn);
      await errorMount.flushUi();

      const retryBtn = errorMount.target.querySelector<HTMLButtonElement>(
        '#reader-enclosure-transcript-retry',
      )!;
      retryBtn.focus();
      errorMount.dispatchPrimaryClick(retryBtn);
      await errorMount.flushUi();

      const newRetryBtn = errorMount.target.querySelector<HTMLButtonElement>(
        '#reader-enclosure-transcript-retry',
      );
      expect(newRetryBtn).not.toBeNull();
      expect(errorMount.document.activeElement).toBe(newRetryBtn);
    } finally {
      clearPodcastTranscriptCacheForTests();
      await errorMount.unmountPage();
    }

    // 3. Retry returns empty cues -> falls back to transcript toggle
    const emptyMount = await mountReaderPage({
      articleOverrides: baseOverrides('art-pod-tr-focus-empty'),
      content: '<p>Episode</p>',
      fetchImpl: createTranscriptFetch([failResponse, emptyResponse]),
    });
    try {
      await emptyMount.flushUi();
      const toggleBtn = emptyMount.target.querySelector<HTMLButtonElement>(
        '#reader-enclosure-transcript-toggle',
      )!;
      emptyMount.dispatchPrimaryClick(toggleBtn);
      await emptyMount.flushUi();

      const retryBtn = emptyMount.target.querySelector<HTMLButtonElement>(
        '#reader-enclosure-transcript-retry',
      )!;
      retryBtn.focus();
      emptyMount.dispatchPrimaryClick(retryBtn);
      await emptyMount.flushUi();

      expect(
        emptyMount.target.querySelector('#reader-enclosure-transcript-empty'),
      ).not.toBeNull();
      expect(emptyMount.document.activeElement).toBe(toggleBtn);
    } finally {
      clearPodcastTranscriptCacheForTests();
      await emptyMount.unmountPage();
    }

    // 4. Panel collapsed during loading -> falls back to transcript toggle
    let resolveCollapseFetch!: (res: Response) => void;
    const collapseMount = await mountReaderPage({
      articleOverrides: baseOverrides('art-pod-tr-focus-collapse'),
      content: '<p>Episode</p>',
      fetchImpl: createTranscriptFetch([
        failResponse,
        () =>
          new Promise<Response>((resolve) => {
            resolveCollapseFetch = resolve;
          }),
      ]),
    });
    try {
      await collapseMount.flushUi();
      const toggleBtn = collapseMount.target.querySelector<HTMLButtonElement>(
        '#reader-enclosure-transcript-toggle',
      )!;
      collapseMount.dispatchPrimaryClick(toggleBtn);
      await collapseMount.flushUi();

      const retryBtn = collapseMount.target.querySelector<HTMLButtonElement>(
        '#reader-enclosure-transcript-retry',
      )!;
      retryBtn.focus();
      collapseMount.dispatchPrimaryClick(retryBtn);
      await collapseMount.flushUi();

      expect(
        collapseMount.target.querySelector(
          '#reader-enclosure-transcript-loading',
        ),
      ).not.toBeNull();

      // Collapse panel while request is still in-flight (without moving focus)
      collapseMount.dispatchPrimaryClick(toggleBtn);
      await collapseMount.flushUi();

      resolveCollapseFetch(cuesResponse());
      await collapseMount.flushUi();

      expect(toggleBtn.getAttribute('aria-expanded')).toBe('false');
      expect(collapseMount.document.activeElement).toBe(toggleBtn);
    } finally {
      clearPodcastTranscriptCacheForTests();
      await collapseMount.unmountPage();
    }

    // 5. User moves focus elsewhere during loading -> focus is not stolen
    let resolveMovedFocusFetch!: (res: Response) => void;
    const movedFocusMount = await mountReaderPage({
      articleOverrides: baseOverrides('art-pod-tr-focus-moved'),
      content: '<p>Episode</p>',
      fetchImpl: createTranscriptFetch([
        failResponse,
        () =>
          new Promise<Response>((resolve) => {
            resolveMovedFocusFetch = resolve;
          }),
      ]),
    });
    try {
      await movedFocusMount.flushUi();
      const toggleBtn = movedFocusMount.target.querySelector<HTMLButtonElement>(
        '#reader-enclosure-transcript-toggle',
      )!;
      movedFocusMount.dispatchPrimaryClick(toggleBtn);
      await movedFocusMount.flushUi();

      const retryBtn = movedFocusMount.target.querySelector<HTMLButtonElement>(
        '#reader-enclosure-transcript-retry',
      )!;
      retryBtn.focus();
      movedFocusMount.dispatchPrimaryClick(retryBtn);
      await movedFocusMount.flushUi();

      // User moves focus to the toggle button while transcript is loading
      toggleBtn.focus();
      expect(movedFocusMount.document.activeElement).toBe(toggleBtn);

      resolveMovedFocusFetch(cuesResponse());
      await movedFocusMount.flushUi();

      expect(
        movedFocusMount.target.querySelector(
          '#reader-enclosure-transcript-search',
        ),
      ).not.toBeNull();
      expect(movedFocusMount.document.activeElement).toBe(toggleBtn);
    } finally {
      clearPodcastTranscriptCacheForTests();
      await movedFocusMount.unmountPage();
    }
  });
});
