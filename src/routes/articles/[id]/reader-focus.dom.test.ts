import { parseHTML } from 'linkedom';
import { flushSync, mount, settled, tick, unmount } from 'svelte';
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
import { READER_QUEUE_STORAGE_KEY } from '#lib/reader-queue.ts';
import { createReactiveBox } from '#lib/test-utils/reactive-props.svelte.ts';
import { SHORTCUT_SHELL_CONTEXT_KEY } from '#lib/utils/keyboard-shortcuts.ts';
import Page from './+page.svelte';

const mockUrlBox = createReactiveBox(
  new URL('http://localhost/articles/art-1'),
);

function setMockUrl(href: string) {
  mockUrlBox.current = new URL(href);
}

function createPageProps(initial: Record<string, unknown>) {
  const articleBox = createReactiveBox(initial);
  return {
    get data() {
      return { article: articleBox.current };
    },
    setArticle(next: Record<string, unknown>) {
      articleBox.current = next;
    },
  };
}

vi.mock('$app/state', () => ({
  page: {
    get url() {
      return mockUrlBox.current;
    },
    data: {
      userId: 'admin',
      sessionId: 'test-session',
    },
  },
}));

vi.mock('$app/navigation', () => ({
  beforeNavigate: () => {},
  goto: (...args: unknown[]) =>
    globalThis.__readerFocusTestMocks?.goto(...args),
  preloadCode: async () => {},
  refreshAll: (...args: unknown[]) =>
    globalThis.__readerFocusTestMocks?.refreshAll(...args),
  invalidate: (...args: unknown[]) =>
    globalThis.__readerFocusTestMocks?.invalidate(...args),
}));

vi.mock('#lib/client/csrf.ts', () => ({
  fetchWithCsrf: (...args: unknown[]) =>
    globalThis.__readerFocusTestMocks?.fetchWithCsrf(...args),
}));

vi.mock('#lib/offline/index.ts', () => ({
  cacheArticles: async () => {},
  getCachedArticles: async () => [],
  getOfflineMutations: async () => [],
  OFFLINE_OUTBOX_CHANGE_EVENT: 'feed-me-maybe:outbox-changed',
  applyMutationToCachedArticle: async () => {},
  clearSupersededOfflineMutations: async () => [],
  enqueueOfflineMutation: async () => {},
  reconcileMutedArticlesInCache: async () => {},
  OFFLINE_ARTICLES_CHANGED_EVENT: 'feed-me-maybe:offline-articles-changed',
}));

vi.mock('#lib/stores/toast.svelte.ts', () => ({
  addToast: (...args: unknown[]) =>
    globalThis.__readerFocusTestMocks?.addToast(...args),
}));

const mod = {
  mount: (
    component: typeof Page,
    options: {
      target: Element;
      props?: Record<string, unknown>;
      context?: Map<unknown, unknown>;
    },
  ) =>
    mount(component, {
      target: options.target,
      props: options.props as any,
      context: options.context,
    }),
  unmount,
  flushSync,
  tick,
  settled,
  createPageProps,
  setMockUrl,
  Page,
};

interface MockUtterance {
  text: string;
  rate: number;
  lang: string;
  onstart: (() => void) | null;
  onpause: (() => void) | null;
  onresume: (() => void) | null;
  onend: (() => void) | null;
  onerror: ((event?: { error?: string }) => void) | null;
}

type ReaderTestMocks = {
  fetchWithCsrf: Mock<(...args: any[]) => any>;
  goto: Mock<(...args: any[]) => any>;
  refreshAll: Mock<(...args: any[]) => any>;
  invalidate: Mock<(...args: any[]) => any>;
  addToast: Mock<(...args: any[]) => any>;
};

declare global {
  var __readerFocusTestMocks: ReaderTestMocks | undefined;
}

const GLOBAL_DOM_KEYS = [
  'window',
  'document',
  'navigator',
  'localStorage',
  'sessionStorage',
  'location',
  'Element',
  'HTMLElement',
  'HTMLButtonElement',
  'HTMLDetailsElement',
  'HTMLMediaElement',
  'SVGElement',
  'Node',
  'Text',
  'Comment',
  'DocumentFragment',
  'Event',
  'CustomEvent',
  'SpeechSynthesisUtterance',
  'getComputedStyle',
  'requestAnimationFrame',
  'cancelAnimationFrame',
] as const;

function createStorageMock(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.get(key) ?? null;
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

function createSampleArticle(overrides: Record<string, unknown> = {}) {
  return {
    id: 'art-1',
    url: 'https://example.com/articles/art-1',
    title: 'Accessible Reader Controls',
    author: 'Ada Lovelace',
    summary: '<p>Short summary text.</p>',
    content:
      '<p>First paragraph of the article.</p><p>Second paragraph of the article.</p>',
    feed_id: 'feed-1',
    feed_title: 'Systems Weekly',
    saved: false,
    read: false,
    thumbs_up: false,
    thumbs_down: false,
    hidden: false,
    explicitly_hidden: false,
    rejected: false,
    archive_url: 'https://archive.example/art-1',
    ...overrides,
  };
}

function installReaderDom() {
  const savedDescriptors = new Map<string, PropertyDescriptor | undefined>();
  for (const key of GLOBAL_DOM_KEYS) {
    savedDescriptors.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  }

  const parsed = parseHTML(
    '<!doctype html><html><head></head><body><main id="main-content" tabindex="-1"></main></body></html>',
  );
  const { window, document, Event, CustomEvent } = parsed;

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

  const eventTargetProto = Object.getPrototypeOf(window.Node.prototype) as {
    addEventListener: (
      type: string,
      listener: EventListenerOrEventListenerObject,
      options?: boolean | AddEventListenerOptions,
    ) => void;
    removeEventListener: (
      type: string,
      listener: EventListenerOrEventListenerObject,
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
    listener: EventListenerOrEventListenerObject,
    listenerOptions?: boolean | AddEventListenerOptions,
  ) {
    if (typeof listener !== 'function') {
      return origAdd.call(this, type, listener, listenerOptions);
    }
    let byTarget = listenerMap.get(listener);
    if (!byTarget) {
      byTarget = new WeakMap();
      listenerMap.set(listener, byTarget);
    }
    let wrapped = byTarget.get(this);
    if (!wrapped) {
      wrapped = (ev: Event) => listener.call(this, ev);
      byTarget.set(this, wrapped);
    }
    const capture =
      typeof listenerOptions === 'object'
        ? Boolean(listenerOptions?.capture)
        : listenerOptions;
    return origAdd.call(this, type, wrapped, capture);
  };

  eventTargetProto.removeEventListener = function (
    this: object,
    type: string,
    listener: EventListenerOrEventListenerObject,
    listenerOptions?: boolean | EventListenerOptions,
  ) {
    const wrapped =
      typeof listener === 'function'
        ? (listenerMap.get(listener)?.get(this) ?? listener)
        : listener;
    const capture =
      typeof listenerOptions === 'object'
        ? Boolean(listenerOptions?.capture)
        : listenerOptions;
    return origRemove.call(this, type, wrapped, capture);
  };

  // Track real browser focus behavior: focusing a disconnected or natively
  // disabled control fails, and unmounting/disabling the active element drops
  // document.activeElement to BODY.
  let focusedElement: Element | null = null;
  const setFocusedElement = (next: Element | null) => {
    const prev = focusedElement;
    focusedElement = next;
    if (prev && prev !== next) {
      prev.dispatchEvent(new Event('blur'));
    }
  };
  const htmlProto = window.HTMLElement.prototype as unknown as {
    focus: (opts?: FocusOptions) => void;
    blur: () => void;
  };
  htmlProto.focus = function (this: Element) {
    if (!document.contains(this)) return;
    if ((this as HTMLButtonElement).disabled || this.hasAttribute('disabled')) {
      return;
    }
    setFocusedElement(this);
  };
  htmlProto.blur = function (this: Element) {
    if (focusedElement === this) {
      setFocusedElement(null);
    }
  };
  Object.defineProperty(document, 'activeElement', {
    configurable: true,
    get() {
      if (
        focusedElement &&
        document.contains(focusedElement) &&
        !(focusedElement as HTMLButtonElement).disabled &&
        !focusedElement.hasAttribute('disabled')
      ) {
        return focusedElement;
      }
      return document.body;
    },
  });

  // Simulate pending iframe document in LinkeDOM so loading overlay stays
  // mounted until dismissed or load event fires.
  const iframeProto = (
    (window as unknown as { HTMLIFrameElement?: { prototype: object } })
      .HTMLIFrameElement ?? window.HTMLElement
  ).prototype as { contentDocument?: { URL: string; readyState: string } };
  if (!Object.getOwnPropertyDescriptor(iframeProto, 'contentDocument')) {
    Object.defineProperty(iframeProto, 'contentDocument', {
      configurable: true,
      get(this: Element) {
        if (this.tagName?.toUpperCase() === 'IFRAME') {
          return { URL: 'about:blank', readyState: 'loading' };
        }
        return null;
      },
    });
  }

  // Polyfill <details open> property reflection in LinkeDOM
  const detailsProto = (
    (window as unknown as { HTMLDetailsElement?: { prototype: object } })
      .HTMLDetailsElement ?? window.HTMLElement
  ).prototype as { open?: boolean };
  if (!Object.getOwnPropertyDescriptor(detailsProto, 'open')) {
    Object.defineProperty(detailsProto, 'open', {
      configurable: true,
      get(this: Element) {
        return this.hasAttribute('open');
      },
      set(this: Element, value: boolean) {
        if (value) {
          this.setAttribute('open', '');
        } else {
          this.removeAttribute('open');
        }
      },
    });
  }

  const computedStyleStub = () => ({
    getPropertyValue: () => '',
    opacity: '1',
    transform: 'none',
    scrollMarginTop: '40px',
  });
  const elemProto = window.Element.prototype as unknown as {
    animate?: () => {
      cancel: () => void;
      finish: () => void;
      onfinish: null;
      finished: Promise<void>;
    };
    scrollIntoView?: () => void;
    scrollTo?: () => void;
    getBoundingClientRect?: () => DOMRect;
  };
  elemProto.animate ??= () => ({
    cancel() {},
    finish() {},
    onfinish: null,
    finished: Promise.resolve(),
  });
  elemProto.scrollIntoView ??= () => {};
  elemProto.scrollTo ??= () => {};
  elemProto.getBoundingClientRect ??= () =>
    ({
      top: 100,
      bottom: 160,
      left: 0,
      right: 640,
      width: 640,
      height: 60,
      x: 0,
      y: 100,
      toJSON: () => ({}),
    }) as DOMRect;

  let currentOnSpeak: ((utterance: MockUtterance) => void) | undefined;
  const utterances: MockUtterance[] = [];
  class MockSpeechSynthesisUtterance implements MockUtterance {
    text: string;
    rate = 1;
    lang = '';
    onstart: (() => void) | null = null;
    onpause: (() => void) | null = null;
    onresume: (() => void) | null = null;
    onend: (() => void) | null = null;
    onerror: ((event?: { error?: string }) => void) | null = null;

    constructor(text: string) {
      this.text = text;
    }
  }

  const speechSynthesis = {
    speaking: false,
    paused: false,
    pending: false,
    cancel: vi.fn(() => {
      speechSynthesis.speaking = false;
      speechSynthesis.paused = false;
      speechSynthesis.pending = false;
    }),
    speak: vi.fn((utterance: MockUtterance) => {
      utterances.push(utterance);
      speechSynthesis.speaking = true;
      speechSynthesis.paused = false;
      currentOnSpeak?.(utterance);
    }),
    pause: vi.fn(() => {
      speechSynthesis.paused = true;
    }),
    resume: vi.fn(() => {
      speechSynthesis.paused = false;
      speechSynthesis.speaking = true;
    }),
  };

  const localStorage = createStorageMock();
  const sessionStorage = createStorageMock();
  const locationObj = new URL('http://localhost/articles/art-1');

  Object.assign(window, {
    getComputedStyle: computedStyleStub,
    speechSynthesis,
    SpeechSynthesisUtterance: MockSpeechSynthesisUtterance,
    localStorage,
    sessionStorage,
    location: locationObj,
    matchMedia: () => ({ matches: true }),
  });

  const applyGlobals = () => {
    const overrides: Record<string, unknown> = {
      window,
      document,
      navigator: { onLine: true, clipboard: { writeText: vi.fn() } },
      localStorage,
      sessionStorage,
      location: locationObj,
      Element: window.Element,
      HTMLElement: window.HTMLElement,
      HTMLButtonElement:
        (window as unknown as { HTMLButtonElement?: unknown })
          .HTMLButtonElement ?? window.HTMLElement,
      HTMLDetailsElement:
        (window as unknown as { HTMLDetailsElement?: unknown })
          .HTMLDetailsElement ?? window.HTMLElement,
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
      SpeechSynthesisUtterance: MockSpeechSynthesisUtterance,
      getComputedStyle: computedStyleStub,
      requestAnimationFrame: (cb: FrameRequestCallback) =>
        setTimeout(() => cb(Date.now()), 0),
      cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) =>
        clearTimeout(id),
    };
    for (const [key, value] of Object.entries(overrides)) {
      Object.defineProperty(globalThis, key, {
        value,
        configurable: true,
        writable: true,
      });
    }
  };

  applyGlobals();

  const mainEl = document.getElementById(
    'main-content',
  ) as unknown as HTMLElement;

  return {
    window: window as unknown as Window & typeof globalThis,
    document: document as unknown as Document,
    Event: Event as unknown as typeof globalThis.Event,
    mainEl,
    utterances,
    speechSynthesis,
    localStorage,
    sessionStorage,
    applyGlobals,
    prepareMount(
      options: { onSpeak?: (utterance: MockUtterance) => void } = {},
    ) {
      applyGlobals();
      focusedElement = null;
      currentOnSpeak = options.onSpeak;
      utterances.length = 0;
      speechSynthesis.speaking = false;
      speechSynthesis.paused = false;
      speechSynthesis.pending = false;
      speechSynthesis.cancel.mockClear();
      speechSynthesis.speak.mockClear();
      speechSynthesis.pause.mockClear();
      speechSynthesis.resume.mockClear();
      localStorage.clear();
      sessionStorage.clear();
      mainEl.innerHTML = '';
      const target = document.createElement('div') as unknown as HTMLElement;
      mainEl.appendChild(target);
      return target;
    },
    restore() {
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

function deferredResponse() {
  let resolvePromise!: (response: Response) => void;
  let rejectPromise!: (reason?: unknown) => void;
  const promise = new Promise<Response>((res, rej) => {
    resolvePromise = res;
    rejectPromise = rej;
  });
  return { promise, resolve: resolvePromise, reject: rejectPromise };
}

describe('Reader speech and toolbar focus retention', () => {
  let suiteDom: ReturnType<typeof installReaderDom>;
  const cleanupFns: Array<() => Promise<void> | void> = [];

  beforeAll(() => {
    suiteDom = installReaderDom();
  });

  afterEach(async () => {
    while (cleanupFns.length > 0) {
      const fn = cleanupFns.pop();
      await fn?.();
    }
    globalThis.__readerFocusTestMocks = undefined;
  });

  afterAll(() => {
    suiteDom?.restore();
  });

  async function mountReader(
    options: {
      mode?: 'app' | 'archive' | 'iframe' | 'proxy';
      article?: Record<string, unknown>;
      speechRate?: string;
      queue?: Record<string, unknown>;
      onSpeak?: (utterance: MockUtterance) => void;
    } = {},
  ) {
    while (cleanupFns.length > 0) {
      const fn = cleanupFns.pop();
      await fn?.();
    }
    const target = suiteDom.prepareMount({ onSpeak: options.onSpeak });
    if (options.speechRate) {
      suiteDom.localStorage.setItem(
        'feed-me-maybe:speech-rate',
        options.speechRate,
      );
    }
    if (options.queue) {
      suiteDom.sessionStorage.setItem(
        READER_QUEUE_STORAGE_KEY,
        JSON.stringify(options.queue),
      );
    }

    const mocks: ReaderTestMocks = {
      fetchWithCsrf: vi.fn(),
      goto: vi.fn(async () => undefined),
      refreshAll: vi.fn(async () => undefined),
      invalidate: vi.fn(async () => undefined),
      addToast: vi.fn(),
    };
    globalThis.__readerFocusTestMocks = mocks;

    const params = new URLSearchParams();
    if (options.mode && options.mode !== 'app') {
      params.set('mode', options.mode);
    }
    if (options.queue && typeof options.queue.source === 'string') {
      params.set('from', options.queue.source);
    }
    const queryString = params.toString();
    mod.setMockUrl(
      `http://localhost/articles/art-1${queryString ? `?${queryString}` : ''}`,
    );

    let shortcutViewHandler: {
      onShortcut?: (event: Record<string, unknown>) => boolean;
    } | null = null;
    const shortcutShell = {
      registerViewHandler: (handler: {
        onShortcut?: (event: Record<string, unknown>) => boolean;
      }) => {
        shortcutViewHandler = handler;
        return () => {
          shortcutViewHandler = null;
        };
      },
      focusMainContent: () => {
        suiteDom.mainEl.focus();
      },
    };

    const props = mod.createPageProps(createSampleArticle(options.article));
    const instance = mod.mount(mod.Page, {
      target,
      props,
      context: new Map([[SHORTCUT_SHELL_CONTEXT_KEY, shortcutShell]]),
    });
    mod.flushSync();

    let unmounted = false;
    const unmountInstance = async () => {
      if (unmounted) return;
      unmounted = true;
      suiteDom.applyGlobals();
      await mod.unmount(instance);
      target.remove();
    };

    cleanupFns.push(async () => {
      await unmountInstance();
    });

    async function flushUi() {
      for (let i = 0; i < 6; i++) {
        await Promise.resolve();
      }
      await new Promise((resolveTimer) => setTimeout(resolveTimer, 0));
      mod.flushSync();
      await mod.tick();
      await mod.settled();
      mod.flushSync();
    }

    function clickAndFocus(el: HTMLElement) {
      el.focus();
      const ev = new suiteDom.Event('click', {
        bubbles: true,
        cancelable: true,
      });
      el.dispatchEvent(ev);
      mod.flushSync();
      return ev;
    }

    function openMoreMenu() {
      const details = target.querySelector(
        '[data-reader-more]',
      ) as HTMLDetailsElement;
      expect(details).not.toBeNull();
      details.setAttribute('open', '');
      details.dispatchEvent(new suiteDom.Event('toggle'));
      mod.flushSync();
      return details;
    }

    function pressShortcut(key: string, shiftKey = false) {
      const event = {
        key,
        shiftKey,
        altKey: false,
        ctrlKey: false,
        metaKey: false,
        isComposing: false,
        repeat: false,
        defaultPrevented: false,
        target: suiteDom.document.activeElement,
        preventDefault: vi.fn(),
      };
      shortcutViewHandler?.onShortcut?.(event);
      mod.flushSync();
      return event;
    }

    return {
      ...suiteDom,
      target,
      mocks,
      props,
      flushUi,
      clickAndFocus,
      openMoreMenu,
      pressShortcut,
      unmountInstance,
    };
  }

  it.each(['app', 'archive'] as const)(
    'moves focus across speech start, stop, utterance.onend, and utterance.onerror in %s mode',
    async (mode) => {
      const ctx = await mountReader({ mode });
      await ctx.flushUi();

      const readAloudBtn = ctx.target.querySelector(
        'button[aria-label="Read article aloud"]',
      ) as HTMLButtonElement;
      expect(readAloudBtn).not.toBeNull();

      // Start speech from Read article aloud -> moves focus to Pause reading aloud
      ctx.clickAndFocus(readAloudBtn);
      await ctx.flushUi();

      const pauseToolbarBtn = ctx.target.querySelector(
        '.reader-tts-controls button[aria-label="Pause reading aloud"]',
      ) as HTMLButtonElement;
      expect(pauseToolbarBtn).not.toBeNull();
      expect(ctx.document.activeElement).toBe(pauseToolbarBtn);

      // Stop speech from Stop reading aloud -> restores focus to Read article aloud
      const stopBtn = ctx.target.querySelector(
        '.reader-tts-controls button[aria-label="Stop reading aloud"]',
      ) as HTMLButtonElement;
      ctx.clickAndFocus(stopBtn);
      await ctx.flushUi();

      const restoredReadAloud = ctx.target.querySelector(
        'button[aria-label="Read article aloud"]',
      ) as HTMLButtonElement;
      expect(restoredReadAloud).not.toBeNull();
      expect(ctx.document.activeElement).toBe(restoredReadAloud);

      // Restart speech, open [data-reader-more], focus Pause inside #reader-more-actions,
      // then finish final block via utterance.onend -> restores focus to Listen inside open menu
      ctx.clickAndFocus(restoredReadAloud);
      await ctx.flushUi();

      const details = ctx.openMoreMenu();
      const morePauseBtn = ctx.target.querySelector(
        '#reader-more-actions button[aria-label="Pause reading aloud"]',
      ) as HTMLButtonElement;
      expect(morePauseBtn).not.toBeNull();
      morePauseBtn.focus();
      expect(ctx.document.activeElement).toBe(morePauseBtn);

      // Advance utterances until playback finishes via utterance.onend
      while (ctx.utterances.length > 0) {
        const current = ctx.utterances[ctx.utterances.length - 1]!;
        const countBefore = ctx.utterances.length;
        current.onend?.();
        mod.flushSync();
        if (ctx.utterances.length === countBefore) break;
      }
      await ctx.flushUi();

      expect(details.hasAttribute('open')).toBe(true);
      const moreListenBtn = ctx.target.querySelector(
        '#reader-more-actions button[aria-label="Listen to article"]',
      ) as HTMLButtonElement;
      expect(moreListenBtn).not.toBeNull();
      expect(ctx.document.activeElement).toBe(moreListenBtn);
    },
  );

  it.each(['app', 'archive'] as const)(
    'preserves native button semantics on Listen/Pause/Resume/Stop and manages overflow menu focus transitions in %s mode',
    async (mode) => {
      const ctx = await mountReader({ mode });
      await ctx.flushUi();

      const summary = ctx.target.querySelector(
        'summary[aria-label="More reader actions"]',
      ) as HTMLElement;
      expect(summary).not.toBeNull();

      const assertNativeActionButton = (btn: Element | null, label: string) => {
        expect(btn, `Expected ${label} button`).not.toBeNull();
        expect(btn!.tagName.toUpperCase()).toBe('BUTTON');
        expect(btn!.getAttribute('type')).toBe('button');
        expect(btn!.hasAttribute('role')).toBe(false);
        expect(btn!.hasAttribute('aria-pressed')).toBe(false);
        expect(btn!.hasAttribute('disabled')).toBe(false);
        expect(btn!.hasAttribute('aria-disabled')).toBe(false);
      };

      const idleToolbarBtn = ctx.target.querySelector(
        'button[aria-label="Read article aloud"]',
      );
      assertNativeActionButton(idleToolbarBtn, 'Read article aloud');

      // 1. Activate Listen from open #reader-more-actions -> closes menu and focuses <summary>
      const details = ctx.openMoreMenu();
      const moreListen = ctx.target.querySelector(
        '#reader-more-actions button[aria-label="Listen to article"]',
      ) as HTMLButtonElement;
      assertNativeActionButton(moreListen, 'Listen to article');

      ctx.clickAndFocus(moreListen);
      await ctx.flushUi();

      expect(details.hasAttribute('open')).toBe(false);
      expect(ctx.document.activeElement).toBe(summary);

      // 2. While speaking, toolbar & overflow Pause and Stop are native action buttons (no aria-pressed)
      assertNativeActionButton(
        ctx.target.querySelector(
          '.reader-tts-controls button[aria-label="Pause reading aloud"]',
        ),
        'Toolbar Pause',
      );
      assertNativeActionButton(
        ctx.target.querySelector(
          '.reader-tts-controls button[aria-label="Stop reading aloud"]',
        ),
        'Toolbar Stop',
      );

      ctx.openMoreMenu();
      const morePause = ctx.target.querySelector(
        '#reader-more-actions button[aria-label="Pause reading aloud"]',
      ) as HTMLButtonElement;
      const moreStop = ctx.target.querySelector(
        '#reader-more-actions button[aria-label="Stop reading aloud"]',
      ) as HTMLButtonElement;
      assertNativeActionButton(morePause, 'Overflow Pause');
      assertNativeActionButton(moreStop, 'Overflow Stop');

      // Clicking Pause -> Resume inside open #reader-more-actions keeps menu open & retains button focus
      ctx.clickAndFocus(morePause);
      await ctx.flushUi();
      expect(details.hasAttribute('open')).toBe(true);
      const moreResume = ctx.target.querySelector(
        '#reader-more-actions button[aria-label="Resume reading aloud"]',
      ) as HTMLButtonElement;
      assertNativeActionButton(moreResume, 'Overflow Resume');
      expect(ctx.document.activeElement).toBe(moreResume);
      assertNativeActionButton(
        ctx.target.querySelector(
          '.reader-tts-controls button[aria-label="Resume reading aloud"]',
        ),
        'Toolbar Resume',
      );

      ctx.clickAndFocus(moreResume);
      await ctx.flushUi();
      expect(details.hasAttribute('open')).toBe(true);
      expect(ctx.document.activeElement).toBe(moreResume);

      // 3. Clicking Stop inside open #reader-more-actions closes menu and focuses <summary>
      ctx.clickAndFocus(moreStop);
      await ctx.flushUi();
      expect(details.hasAttribute('open')).toBe(false);
      expect(ctx.document.activeElement).toBe(summary);
      expect(ctx.target.querySelector('.reader-tts-controls')).toBeNull();

      // 4. If #reader-more-actions remains open while focus sits on Stop or Jump and playback ends
      //    (utterance.onerror or natural completion), focus restores to Listen inside the open menu
      const readAloudAgain = ctx.target.querySelector(
        'button[aria-label="Read article aloud"]',
      ) as HTMLButtonElement;
      ctx.clickAndFocus(readAloudAgain);
      await ctx.flushUi();

      ctx.openMoreMenu();
      const focusedMoreStop = ctx.target.querySelector(
        '#reader-more-actions button[aria-label="Stop reading aloud"]',
      ) as HTMLButtonElement;
      focusedMoreStop.focus();
      expect(ctx.document.activeElement).toBe(focusedMoreStop);

      ctx.utterances[ctx.utterances.length - 1]?.onerror?.({
        error: 'audio-busy',
      });
      await ctx.flushUi();

      expect(details.hasAttribute('open')).toBe(true);
      const restoredMoreListen = ctx.target.querySelector(
        '#reader-more-actions button[aria-label="Listen to article"]',
      ) as HTMLButtonElement;
      assertNativeActionButton(restoredMoreListen, 'Restored Listen');
      expect(ctx.document.activeElement).toBe(restoredMoreListen);

      // 5. While #reader-more-actions remains open with focus on Jump (X/Y) or Next,
      //    natural playback completion via utterance.onend keeps menu open and restores focus to Listen
      const readAloudForJump = ctx.target.querySelector(
        'button[aria-label="Read article aloud"]',
      ) as HTMLButtonElement;
      ctx.clickAndFocus(readAloudForJump);
      await ctx.flushUi();

      ctx.openMoreMenu();
      const moreJumpBtn = ctx.target.querySelector(
        '#reader-more-actions button[aria-label$="to spoken block"]',
      ) as HTMLButtonElement;
      expect(moreJumpBtn).not.toBeNull();
      moreJumpBtn.focus();
      expect(ctx.document.activeElement).toBe(moreJumpBtn);

      while (ctx.utterances.length > 0) {
        const current = ctx.utterances[ctx.utterances.length - 1]!;
        const countBefore = ctx.utterances.length;
        current.onend?.();
        mod.flushSync();
        if (ctx.utterances.length === countBefore) break;
      }
      await ctx.flushUi();

      expect(details.hasAttribute('open')).toBe(true);
      const afterJumpEndListen = ctx.target.querySelector(
        '#reader-more-actions button[aria-label="Listen to article"]',
      ) as HTMLButtonElement;
      assertNativeActionButton(afterJumpEndListen, 'Post-Jump Restored Listen');
      expect(ctx.document.activeElement).toBe(afterJumpEndListen);
    },
  );

  it.each(['app', 'archive'] as const)(
    'preserves focus and spoken-block ARIA state across desktop and tablet layout transitions and disconnected Jump fallbacks in %s mode',
    async (mode) => {
      const ctx = await mountReader({
        mode,
        article: {
          content:
            '<p>Desktop and tablet paragraph one.</p><p>Desktop and tablet paragraph two.</p>',
        },
      });
      await ctx.flushUi();

      const setViewport = (width: number, height: number) => {
        Object.defineProperty(globalThis.window, 'innerWidth', {
          value: width,
          configurable: true,
          writable: true,
        });
        Object.defineProperty(globalThis.window, 'innerHeight', {
          value: height,
          configurable: true,
          writable: true,
        });
        globalThis.window.dispatchEvent(new ctx.Event('resize'));
        mod.flushSync();
      };

      // Start on Desktop (1280x800, single-row .reader-action-bar-tts)
      setViewport(1280, 800);
      const readAloudBtn = ctx.target.querySelector(
        'button[aria-label="Read article aloud"]',
      ) as HTMLButtonElement;
      ctx.clickAndFocus(readAloudBtn);
      await ctx.flushUi();

      const ttsControlsBefore = ctx.target.querySelector(
        '.reader-tts-controls',
      ) as HTMLElement;
      const pauseToolbarBtn = ctx.target.querySelector(
        '.reader-tts-controls button[aria-label="Pause reading aloud"]',
      ) as HTMLButtonElement;
      const nextToolbarBtn = ctx.target.querySelector(
        '.reader-tts-controls button[aria-label="Next spoken block"]',
      ) as HTMLButtonElement;
      expect(ctx.document.activeElement).toBe(pauseToolbarBtn);

      // Advance to first prose paragraph (block 2 of 3) and transition Desktop -> Tablet (768x1024, stacked two-row)
      ctx.clickAndFocus(nextToolbarBtn);
      await ctx.flushUi();
      expect(ctx.document.activeElement).toBe(nextToolbarBtn);

      setViewport(768, 1024);
      await ctx.flushUi();

      const paragraphs = Array.from(
        ctx.target.querySelectorAll('.prose p'),
      ) as HTMLElement[];
      const descEl = ctx.document.getElementById(
        'reader-tts-active-block-state',
      )!;
      const statusEl = ctx.document.getElementById('reader-tts-status')!;

      // Persistent DOM keeps exact control instance focused and preserves spoken-block ARIA state
      expect(ctx.target.querySelectorAll('.reader-tts-controls').length).toBe(
        1,
      );
      expect(ctx.target.querySelector('.reader-tts-controls')).toBe(
        ttsControlsBefore,
      );
      expect(ctx.document.activeElement).toBe(nextToolbarBtn);
      expect(paragraphs[0]!.getAttribute('data-tts-active')).toBe('true');
      expect(paragraphs[0]!.getAttribute('aria-current')).toBe('step');
      expect(paragraphs[0]!.getAttribute('aria-describedby')).toBe(
        'reader-tts-active-block-state',
      );
      expect(descEl.textContent).toBe('Currently reading aloud, block 2 of 3');

      // Pause on Tablet, Jump to spoken block, then transition Tablet (768x1024) -> Desktop (1280x800)
      ctx.clickAndFocus(pauseToolbarBtn);
      await ctx.flushUi();
      const jumpToolbarBtn = ctx.target.querySelector(
        '.reader-tts-controls button[aria-label="Jump to spoken block (2 of 3)"]',
      ) as HTMLButtonElement;
      ctx.clickAndFocus(jumpToolbarBtn);
      await ctx.flushUi();
      expect(ctx.document.activeElement).toBe(paragraphs[0]);

      setViewport(1280, 800);
      await ctx.flushUi();
      expect(ctx.document.activeElement).toBe(paragraphs[0]);
      expect(paragraphs[0]!.getAttribute('aria-current')).toBe('step');
      expect(descEl.textContent).toBe('Paused reading aloud, block 2 of 3');
      expect(statusEl.textContent?.trim()).toBe(
        'Paused reading aloud, block 2 of 3: Desktop and tablet paragraph one.',
      );

      // If active prose block disconnects before overflow Jump, closeReaderMore falls back to <summary>
      paragraphs[0]!.remove();
      const summary = ctx.target.querySelector(
        'summary[aria-label="More reader actions"]',
      ) as HTMLElement;
      const details = ctx.openMoreMenu();
      const overflowJump = ctx.target.querySelector(
        '#reader-more-actions button[aria-label="Jump (2/3) to spoken block"]',
      ) as HTMLButtonElement;
      ctx.clickAndFocus(overflowJump);
      await ctx.flushUi();
      expect(details.hasAttribute('open')).toBe(false);
      expect(ctx.document.activeElement).toBe(summary);
    },
  );

  it.each(['app', 'archive'] as const)(
    'syncs spoken-block ARIA state, polite paused status, and toolbar/overflow Jump focus in %s mode',
    async (mode) => {
      const ctx = await mountReader({
        mode,
        article: {
          content:
            '<p id="prose-1" aria-describedby="existing-note">First paragraph of the article.</p><p id="prose-2">Second paragraph of the article.</p>',
        },
      });
      await ctx.flushUi();

      const descEl = ctx.document.getElementById(
        'reader-tts-active-block-state',
      )!;
      const statusEl = ctx.document.getElementById('reader-tts-status')!;
      const titleEl = ctx.target.querySelector('article h1') as HTMLElement;
      const paragraphs = Array.from(
        ctx.target.querySelectorAll('.prose p'),
      ) as HTMLElement[];
      expect(paragraphs.length).toBe(2);
      // Verify pre-existing aria-describedby token preservation
      paragraphs[0]!.setAttribute('aria-describedby', 'existing-note');

      expect(descEl.textContent).toBe('');
      expect(statusEl.textContent?.trim()).toBe('');

      // Start speech -> block 1 of 3 (title) carries aria-current="step" & aria-describedby
      const readAloudBtn = ctx.target.querySelector(
        'button[aria-label="Read article aloud"]',
      ) as HTMLButtonElement;
      ctx.clickAndFocus(readAloudBtn);
      await ctx.flushUi();

      expect(titleEl.getAttribute('data-tts-active')).toBe('true');
      expect(titleEl.getAttribute('aria-current')).toBe('step');
      expect(titleEl.getAttribute('aria-describedby')).toBe(
        'reader-tts-active-block-state',
      );
      expect(descEl.textContent).toBe('Currently reading aloud, block 1 of 3');
      // Polite status stays silent during continuous speaking
      expect(statusEl.textContent?.trim()).toBe('');

      // Advance to block 2 of 3 (first prose paragraph with pre-existing aria-describedby)
      const nextBtn = ctx.target.querySelector(
        '.reader-tts-controls button[aria-label="Next spoken block"]',
      ) as HTMLButtonElement;
      ctx.clickAndFocus(nextBtn);
      await ctx.flushUi();

      expect(titleEl.hasAttribute('data-tts-active')).toBe(false);
      expect(titleEl.hasAttribute('aria-current')).toBe(false);
      expect(titleEl.hasAttribute('aria-describedby')).toBe(false);

      expect(paragraphs[0]!.getAttribute('data-tts-active')).toBe('true');
      expect(paragraphs[0]!.getAttribute('aria-current')).toBe('step');
      expect(paragraphs[0]!.getAttribute('aria-describedby')).toBe(
        'existing-note reader-tts-active-block-state',
      );
      expect(descEl.textContent).toBe('Currently reading aloud, block 2 of 3');

      // Pause -> updates #reader-tts-active-block-state AND polite #reader-tts-status
      const pauseBtn = ctx.target.querySelector(
        '.reader-tts-controls button[aria-label="Pause reading aloud"]',
      ) as HTMLButtonElement;
      ctx.clickAndFocus(pauseBtn);
      await ctx.flushUi();

      expect(descEl.textContent).toBe('Paused reading aloud, block 2 of 3');
      expect(statusEl.textContent?.trim()).toBe(
        'Paused reading aloud, block 2 of 3: First paragraph of the article.',
      );

      // Toolbar Jump to spoken block (2 of 3) -> focuses active prose paragraph with temporary tabindex="-1"
      const toolbarJump = ctx.target.querySelector(
        '.reader-tts-controls button[aria-label="Jump to spoken block (2 of 3)"]',
      ) as HTMLButtonElement;
      expect(toolbarJump).not.toBeNull();
      ctx.clickAndFocus(toolbarJump);
      await ctx.flushUi();

      expect(ctx.document.activeElement).toBe(paragraphs[0]);
      expect(paragraphs[0]!.getAttribute('tabindex')).toBe('-1');

      // Moving focus away cleans up temporary tabindex="-1" via one-time blur listener
      const resumeBtn = ctx.target.querySelector(
        '.reader-tts-controls button[aria-label="Resume reading aloud"]',
      ) as HTMLButtonElement;
      ctx.clickAndFocus(resumeBtn);
      await ctx.flushUi();
      expect(paragraphs[0]!.hasAttribute('tabindex')).toBe(false);
      expect(statusEl.textContent?.trim()).toBe('');

      // Overflow Jump (2/3) -> closes menu WITHOUT focusing <summary> and focuses spoken block directly
      const details = ctx.openMoreMenu();
      const moreJump = ctx.target.querySelector(
        '#reader-more-actions button[aria-label="Jump (2/3) to spoken block"]',
      ) as HTMLButtonElement;
      expect(moreJump).not.toBeNull();
      expect(moreJump.textContent?.trim()).toBe('Jump (2/3)');
      ctx.clickAndFocus(moreJump);
      await ctx.flushUi();

      expect(details.hasAttribute('open')).toBe(false);
      expect(ctx.document.activeElement).toBe(paragraphs[0]);
      expect(paragraphs[0]!.getAttribute('tabindex')).toBe('-1');

      // Stopping speech while user is reading/focused on the jumped prose block preserves prose focus
      // and cleans up spoken-block ARIA tokens without clobbering existing-note
      ctx.pressShortcut('P', true);
      await ctx.flushUi();

      expect(ctx.document.activeElement).toBe(paragraphs[0]);
      expect(paragraphs[0]!.hasAttribute('data-tts-active')).toBe(false);
      expect(paragraphs[0]!.hasAttribute('aria-current')).toBe(false);
      expect(paragraphs[0]!.getAttribute('aria-describedby')).toBe(
        'existing-note',
      );
      expect(descEl.textContent).toBe('');
      expect(statusEl.textContent?.trim()).toBe('');
    },
  );

  it('restores focus to Read article aloud when utterance.onerror fires immediately on startSpeech', async () => {
    const syncErrCtx = await mountReader({
      onSpeak: (utterance) => {
        utterance.onerror?.({ error: 'synthesis-failed' });
      },
    });
    await syncErrCtx.flushUi();

    const readAloudSync = syncErrCtx.target.querySelector(
      'button[aria-label="Read article aloud"]',
    ) as HTMLButtonElement;
    syncErrCtx.clickAndFocus(readAloudSync);
    await syncErrCtx.flushUi();

    const restoredSync = syncErrCtx.target.querySelector(
      'button[aria-label="Read article aloud"]',
    ) as HTMLButtonElement;
    expect(syncErrCtx.document.activeElement).toBe(restoredSync);
    expect(syncErrCtx.mocks.addToast).toHaveBeenCalledWith(
      'Text-to-speech playback stopped unexpectedly',
      'info',
    );

    // Also verify utterance.onerror firing after DOM flush before/after tick
    const asyncErrCtx = await mountReader();
    await asyncErrCtx.flushUi();

    const readAloudAsync = asyncErrCtx.target.querySelector(
      'button[aria-label="Read article aloud"]',
    ) as HTMLButtonElement;
    asyncErrCtx.clickAndFocus(readAloudAsync);
    // Fire onerror right after flushSync (while readAloudAsync is already unmounted)
    asyncErrCtx.utterances[0]?.onerror?.({ error: 'audio-hardware' });
    await asyncErrCtx.flushUi();

    const restoredAsync = asyncErrCtx.target.querySelector(
      'button[aria-label="Read article aloud"]',
    ) as HTMLButtonElement;
    expect(asyncErrCtx.document.activeElement).toBe(restoredAsync);
  });

  it('leaves focus untouched when shortcuts p or Shift+P fire from #main-content or on route/article cleanup', async () => {
    const ctx = await mountReader();
    await ctx.flushUi();

    ctx.mainEl.focus();
    expect(ctx.document.activeElement).toBe(ctx.mainEl);

    ctx.pressShortcut('p', false);
    await ctx.flushUi();
    expect(ctx.document.activeElement).toBe(ctx.mainEl);

    ctx.pressShortcut('P', true);
    await ctx.flushUi();
    expect(ctx.document.activeElement).toBe(ctx.mainEl);

    // Focus toolbar Pause, then switch article -> stopSpeech({ restoreFocus: false }) skips restoration
    const readAloudBtn = ctx.target.querySelector(
      'button[aria-label="Read article aloud"]',
    ) as HTMLButtonElement;
    ctx.clickAndFocus(readAloudBtn);
    await ctx.flushUi();

    const pauseBtn = ctx.target.querySelector(
      '.reader-tts-controls button[aria-label="Pause reading aloud"]',
    ) as HTMLButtonElement;
    expect(ctx.document.activeElement).toBe(pauseBtn);

    const backLink = ctx.target.querySelector(
      'a[aria-label="Back to article list"]',
    ) as HTMLAnchorElement;
    ctx.props.setArticle(
      createSampleArticle({ id: 'art-2', title: 'Next Story' }),
    );
    backLink.focus();
    await ctx.flushUi();
    expect(ctx.document.activeElement).toBe(backLink);
  });

  it.each(['app', 'archive'] as const)(
    'retains focus and blocks inactive clicks at block and speed playback limits in %s mode',
    async (mode) => {
      const ctx = await mountReader({ mode, speechRate: '1' });
      await ctx.flushUi();

      const readAloudBtn = ctx.target.querySelector(
        'button[aria-label="Read article aloud"]',
      ) as HTMLButtonElement;
      ctx.clickAndFocus(readAloudBtn);
      await ctx.flushUi();

      const prevToolbar = ctx.target.querySelector(
        '.reader-tts-controls button[aria-label="Previous spoken block"]',
      ) as HTMLButtonElement;
      const nextToolbar = ctx.target.querySelector(
        '.reader-tts-controls button[aria-label="Next spoken block"]',
      ) as HTMLButtonElement;
      const decToolbar = ctx.target.querySelector(
        '.reader-tts-controls button[aria-label="Decrease speech speed"]',
      ) as HTMLButtonElement;
      const incToolbar = ctx.target.querySelector(
        '.reader-tts-controls button[aria-label="Increase speech speed"]',
      ) as HTMLButtonElement;

      // Initial block is 0 -> Previous is aria-disabled="true", without native disabled
      expect(prevToolbar.hasAttribute('disabled')).toBe(false);
      expect(prevToolbar.getAttribute('aria-disabled')).toBe('true');
      const speakCountAtStart = ctx.speechSynthesis.speak.mock.calls.length;
      const blockedPrevEvent = ctx.clickAndFocus(prevToolbar);
      expect(blockedPrevEvent.defaultPrevented).toBe(true);
      expect(ctx.document.activeElement).toBe(prevToolbar);
      expect(ctx.speechSynthesis.speak).toHaveBeenCalledTimes(
        speakCountAtStart,
      );

      // Step Next to final block (title -> p1 -> p2 = index 2) -> Next becomes aria-disabled="true" & keeps focus
      ctx.clickAndFocus(nextToolbar);
      ctx.clickAndFocus(nextToolbar);
      await ctx.flushUi();
      expect(nextToolbar.hasAttribute('disabled')).toBe(false);
      expect(nextToolbar.getAttribute('aria-disabled')).toBe('true');
      expect(ctx.document.activeElement).toBe(nextToolbar);

      const speakCountAtEnd = ctx.speechSynthesis.speak.mock.calls.length;
      expect(ctx.clickAndFocus(nextToolbar).defaultPrevented).toBe(true);
      expect(ctx.speechSynthesis.speak).toHaveBeenCalledTimes(speakCountAtEnd);

      // Step Previous back to index 0 -> Previous becomes aria-disabled="true" & keeps focus
      ctx.clickAndFocus(prevToolbar);
      ctx.clickAndFocus(prevToolbar);
      await ctx.flushUi();
      expect(prevToolbar.getAttribute('aria-disabled')).toBe('true');
      expect(ctx.document.activeElement).toBe(prevToolbar);

      // Decrease speed from 1x -> 0.75x (MIN_SPEECH_RATE) -> keeps focus & blocks extra click
      ctx.clickAndFocus(decToolbar);
      await ctx.flushUi();
      expect(decToolbar.hasAttribute('disabled')).toBe(false);
      expect(decToolbar.getAttribute('aria-disabled')).toBe('true');
      expect(ctx.document.activeElement).toBe(decToolbar);
      expect(ctx.clickAndFocus(decToolbar).defaultPrevented).toBe(true);

      // Increase speed up to 2x (MAX_SPEECH_RATE) -> keeps focus & blocks extra click
      for (let i = 0; i < 5; i++) {
        ctx.clickAndFocus(incToolbar);
      }
      await ctx.flushUi();
      expect(incToolbar.hasAttribute('disabled')).toBe(false);
      expect(incToolbar.getAttribute('aria-disabled')).toBe('true');
      expect(ctx.document.activeElement).toBe(incToolbar);
      expect(ctx.clickAndFocus(incToolbar).defaultPrevented).toBe(true);

      // Overflow menu Previous/Next/Slower/Faster controls also retain focus at limits
      ctx.openMoreMenu();
      const morePrev = ctx.target.querySelector(
        '#reader-more-actions button[aria-label="Previous spoken block"]',
      ) as HTMLButtonElement;
      const moreNext = ctx.target.querySelector(
        '#reader-more-actions button[aria-label="Next spoken block"]',
      ) as HTMLButtonElement;
      const moreSlower = ctx.target.querySelector(
        '#reader-more-actions button[aria-label="Slower speech speed"]',
      ) as HTMLButtonElement;
      const moreFaster = ctx.target.querySelector(
        '#reader-more-actions button[aria-label="Faster speech speed"]',
      ) as HTMLButtonElement;

      expect(morePrev.getAttribute('aria-disabled')).toBe('true');
      expect(ctx.clickAndFocus(morePrev).defaultPrevented).toBe(true);
      expect(ctx.document.activeElement).toBe(morePrev);

      ctx.clickAndFocus(moreNext);
      ctx.clickAndFocus(moreNext);
      await ctx.flushUi();
      expect(moreNext.getAttribute('aria-disabled')).toBe('true');
      expect(ctx.document.activeElement).toBe(moreNext);

      expect(moreFaster.getAttribute('aria-disabled')).toBe('true');
      expect(ctx.clickAndFocus(moreFaster).defaultPrevented).toBe(true);
      expect(ctx.document.activeElement).toBe(moreFaster);

      for (let i = 0; i < 5; i++) {
        ctx.clickAndFocus(moreSlower);
      }
      await ctx.flushUi();
      expect(moreSlower.getAttribute('aria-disabled')).toBe('true');
      expect(ctx.document.activeElement).toBe(moreSlower);
      expect(ctx.clickAndFocus(moreSlower).defaultPrevented).toBe(true);
    },
  );

  it.each(['app', 'archive'] as const)(
    'retains focus on Save, Read, Like, Dislike, and Hide across in-flight requests and 200/500 responses in %s mode',
    async (mode) => {
      const ctx = await mountReader({ mode });
      await ctx.flushUi();

      const saveBtn = ctx.target.querySelector(
        'button[aria-label="Save article"]',
      ) as HTMLButtonElement;
      const readBtn = ctx.target.querySelector(
        'button[aria-label="Read article"]',
      ) as HTMLButtonElement;

      // 1. Save in-flight -> aria-busy="true", aria-disabled="true", focus retained, duplicate clicks blocked
      const saveReq = deferredResponse();
      ctx.mocks.fetchWithCsrf.mockImplementationOnce(() => saveReq.promise);

      ctx.clickAndFocus(saveBtn);
      expect(ctx.document.activeElement).toBe(saveBtn);
      expect(saveBtn.hasAttribute('disabled')).toBe(false);
      expect(saveBtn.getAttribute('aria-busy')).toBe('true');
      expect(saveBtn.getAttribute('aria-disabled')).toBe('true');
      expect(readBtn.getAttribute('aria-disabled')).toBe('true');
      expect(readBtn.getAttribute('aria-busy')).toBe('false');

      // Duplicate clicks on Save, Read, Like, Dislike, and Hide while pending are blocked
      expect(ctx.clickAndFocus(saveBtn).defaultPrevented).toBe(true);
      ctx.openMoreMenu();
      const likeBtn = ctx.target.querySelector(
        '#reader-more-actions button[aria-label="Like article"]',
      ) as HTMLButtonElement;
      const dislikeBtn = ctx.target.querySelector(
        '#reader-more-actions button[aria-label="Dislike and hide article"]',
      ) as HTMLButtonElement;
      const hideBtn = ctx.target.querySelector(
        '#reader-more-actions button[aria-label="Hide article"]',
      ) as HTMLButtonElement;

      expect(ctx.clickAndFocus(likeBtn).defaultPrevented).toBe(true);
      expect(ctx.document.activeElement).toBe(likeBtn);
      expect(ctx.clickAndFocus(dislikeBtn).defaultPrevented).toBe(true);
      expect(ctx.document.activeElement).toBe(dislikeBtn);
      expect(ctx.clickAndFocus(hideBtn).defaultPrevented).toBe(true);
      expect(ctx.document.activeElement).toBe(hideBtn);
      expect(ctx.mocks.fetchWithCsrf).toHaveBeenCalledTimes(1);

      // Refocus saveBtn and resolve 200
      saveBtn.focus();
      saveReq.resolve(
        Response.json({
          operationId: 'op-save',
          changes: [
            {
              changed: true,
              after: {
                read: false,
                saved: true,
                hidden: false,
                thumbsUp: false,
                thumbsDown: false,
              },
            },
          ],
        }),
      );
      await ctx.flushUi();
      expect(ctx.document.activeElement).toBe(saveBtn);
      expect(saveBtn.getAttribute('aria-pressed')).toBe('true');
      expect(saveBtn.getAttribute('aria-busy')).toBe('false');
      expect(saveBtn.getAttribute('aria-disabled')).toBe('false');

      // 2. Read toggle 400 deterministic error -> reverts state and keeps focus on Read article
      const readErrReq = deferredResponse();
      ctx.mocks.fetchWithCsrf.mockImplementationOnce(() => readErrReq.promise);
      ctx.clickAndFocus(readBtn);
      expect(ctx.document.activeElement).toBe(readBtn);
      expect(readBtn.getAttribute('aria-busy')).toBe('true');
      expect(readBtn.getAttribute('aria-disabled')).toBe('true');

      readErrReq.resolve(
        new Response(JSON.stringify({ error: 'Invalid request' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
      await ctx.flushUi();
      expect(ctx.document.activeElement).toBe(readBtn);
      expect(readBtn.getAttribute('aria-pressed')).toBe('false');
      expect(readBtn.getAttribute('aria-busy')).toBe('false');
      expect(readBtn.getAttribute('aria-disabled')).toBe('false');

      // 3. Read toggle 500 transient error -> queues offline state and keeps focus on Read article
      const readQueuedReq = deferredResponse();
      ctx.mocks.fetchWithCsrf.mockImplementationOnce(
        () => readQueuedReq.promise,
      );
      ctx.clickAndFocus(readBtn);
      expect(ctx.document.activeElement).toBe(readBtn);
      expect(readBtn.getAttribute('aria-busy')).toBe('true');
      expect(readBtn.getAttribute('aria-disabled')).toBe('true');

      readQueuedReq.resolve(
        new Response(JSON.stringify({ error: 'Server error' }), {
          status: 500,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
      await ctx.flushUi();
      expect(ctx.document.activeElement).toBe(readBtn);
      expect(readBtn.getAttribute('aria-pressed')).toBe('true');
      expect(readBtn.getAttribute('aria-busy')).toBe('false');
      expect(readBtn.getAttribute('aria-disabled')).toBe('false');
    },
  );

  it('retains focus on Fetch full text across 500, 422, and 200 responses (including active speech stop and user tab-away)', async () => {
    // 1. 500 error then 422 alreadyFullText
    const ctx = await mountReader();
    await ctx.flushUi();

    const fetchBtn = ctx.target.querySelector(
      'button[aria-label="Fetch full text"], button.btn.preset-tonal',
    ) as HTMLButtonElement;
    expect(fetchBtn).not.toBeNull();

    const req500 = deferredResponse();
    ctx.mocks.fetchWithCsrf.mockImplementationOnce(() => req500.promise);
    ctx.clickAndFocus(fetchBtn);
    expect(ctx.document.activeElement).toBe(fetchBtn);
    expect(fetchBtn.hasAttribute('disabled')).toBe(false);
    expect(fetchBtn.getAttribute('aria-busy')).toBe('true');
    expect(fetchBtn.getAttribute('aria-disabled')).toBe('true');

    req500.resolve(
      new Response(JSON.stringify({ error: 'Upstream timeout' }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    await ctx.flushUi();
    expect(ctx.document.activeElement).toBe(fetchBtn);
    expect(fetchBtn.getAttribute('aria-busy')).toBe('false');
    expect(fetchBtn.getAttribute('aria-disabled')).toBe('false');
    expect(ctx.target.querySelector('[role="alert"]')?.textContent).toContain(
      'Upstream timeout',
    );

    // 422 alreadyFullText -> marks loaded, keeps focus, blocks subsequent clicks
    const req422 = deferredResponse();
    ctx.mocks.fetchWithCsrf.mockImplementationOnce(() => req422.promise);
    ctx.clickAndFocus(fetchBtn);
    req422.resolve(
      new Response(JSON.stringify({ alreadyFullText: true }), {
        status: 422,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    await ctx.flushUi();
    expect(ctx.document.activeElement).toBe(fetchBtn);
    expect(fetchBtn.getAttribute('aria-busy')).toBe('false');
    expect(fetchBtn.getAttribute('aria-disabled')).toBe('true');
    expect(fetchBtn.textContent?.trim()).toBe('Full text loaded');
    expect(ctx.clickAndFocus(fetchBtn).defaultPrevented).toBe(true);

    // 2. 200 response while speech is actively playing -> stops speech via signature effect
    //    WITHOUT stealing focus away from Fetch full text
    const speechCtx = await mountReader();
    await speechCtx.flushUi();

    const readAloudBtn = speechCtx.target.querySelector(
      'button[aria-label="Read article aloud"]',
    ) as HTMLButtonElement;
    speechCtx.clickAndFocus(readAloudBtn);
    await speechCtx.flushUi();

    const speechFetchBtn = speechCtx.target.querySelector(
      'button.btn.preset-tonal',
    ) as HTMLButtonElement;
    const req200 = deferredResponse();
    speechCtx.mocks.fetchWithCsrf.mockImplementationOnce(() => req200.promise);
    speechCtx.clickAndFocus(speechFetchBtn);

    req200.resolve(
      Response.json({
        content:
          '<p>Expanded publisher paragraph one.</p><p>Expanded publisher paragraph two.</p>',
      }),
    );
    await speechCtx.flushUi();

    expect(speechCtx.target.querySelector('.reader-tts-controls')).toBeNull();
    expect(speechCtx.document.activeElement).toBe(speechFetchBtn);
    expect(speechFetchBtn.getAttribute('aria-disabled')).toBe('true');
    expect(speechFetchBtn.getAttribute('aria-busy')).toBe('false');

    // 3. User tabs away to Save article while Fetch full text is in flight -> does not steal focus
    const tabAwayCtx = await mountReader();
    await tabAwayCtx.flushUi();

    const tabFetchBtn = tabAwayCtx.target.querySelector(
      'button.btn.preset-tonal',
    ) as HTMLButtonElement;
    const tabSaveBtn = tabAwayCtx.target.querySelector(
      'button[aria-label="Save article"]',
    ) as HTMLButtonElement;
    const reqTabAway = deferredResponse();
    tabAwayCtx.mocks.fetchWithCsrf.mockImplementationOnce(
      () => reqTabAway.promise,
    );

    tabAwayCtx.clickAndFocus(tabFetchBtn);
    tabSaveBtn.focus();
    expect(tabAwayCtx.document.activeElement).toBe(tabSaveBtn);

    reqTabAway.resolve(
      Response.json({ content: '<p>Full text after tabbing away.</p>' }),
    );
    await tabAwayCtx.flushUi();
    expect(tabAwayCtx.document.activeElement).toBe(tabSaveBtn);
  });

  it('preserves #fragment focus for linkless <a name> anchors while keeping enclosed and standalone linked images zoomable', async () => {
    const ctx = await mountReader({
      article: {
        content: [
          '<p><a href="#fig-1">Jump to Figure 1</a></p>',
          '<p><a name="fig-1"><img src="/img/fig-1.png" alt="Figure 1"></a></p>',
          '<p><a href="https://example.com/interactive"><img src="/img/dashboard.png" alt="Dashboard"></a></p>',
          '<p><a href="https://example.com/reference">External reference</a></p>',
        ].join(''),
      },
    });
    await ctx.flushUi();

    const namedAnchor = ctx.target.querySelector('#user-content-fig-1');
    expect(namedAnchor).not.toBeNull();
    expect(namedAnchor?.hasAttribute('href')).toBe(false);
    expect(namedAnchor?.hasAttribute('data-image-link')).toBe(false);

    const zoomButton = namedAnchor?.querySelector(
      'button[aria-label="Enlarge image: Figure 1"]',
    ) as HTMLButtonElement | null;
    expect(zoomButton).not.toBeNull();

    function dispatchClick(
      el: HTMLElement,
      modifiers: Partial<{
        button: number;
        metaKey: boolean;
        ctrlKey: boolean;
        shiftKey: boolean;
        altKey: boolean;
      }> = {},
    ) {
      el.focus();
      const ev = Object.assign(
        new ctx.Event('click', {
          bubbles: true,
          cancelable: true,
        }),
        {
          button: 0,
          metaKey: false,
          ctrlKey: false,
          shiftKey: false,
          altKey: false,
          ...modifiers,
        },
      );
      el.dispatchEvent(ev);
      return ev;
    }

    // Normal external link click and modified clicks on #fragment / image links fall back to the normal browser click path
    const externalLink = ctx.target.querySelector(
      'a[href="https://example.com/reference"]',
    ) as HTMLAnchorElement | null;
    expect(externalLink).not.toBeNull();
    expect(dispatchClick(externalLink!).defaultPrevented).toBe(false);
    expect(
      ctx.target.querySelector('[aria-label="Article image viewer"]'),
    ).toBeNull();

    const jumpLink = ctx.target.querySelector(
      'a[href="#user-content-fig-1"]',
    ) as HTMLAnchorElement | null;
    expect(jumpLink).not.toBeNull();
    expect(dispatchClick(jumpLink!, { ctrlKey: true }).defaultPrevented).toBe(
      false,
    );
    expect(ctx.document.activeElement).toBe(jumpLink);

    const linkedImageAnchor = ctx.target.querySelector(
      'a[data-image-link="true"]',
    ) as HTMLAnchorElement | null;
    expect(linkedImageAnchor).not.toBeNull();
    expect(
      dispatchClick(linkedImageAnchor!, { metaKey: true }).defaultPrevented,
    ).toBe(false);
    expect(
      ctx.target.querySelector('[aria-label="Article image viewer"]'),
    ).toBeNull();

    expect(dispatchClick(jumpLink!).defaultPrevented).toBe(true);
    await ctx.flushUi();

    expect(
      ctx.target.querySelector('[aria-label="Article image viewer"]'),
    ).toBeNull();
    expect(ctx.document.activeElement).toBe(namedAnchor);

    ctx.clickAndFocus(zoomButton!);
    await ctx.flushUi();
    expect(
      ctx.target.querySelector('[aria-label="Article image viewer"]'),
    ).not.toBeNull();

    const closeBtn = ctx.target.querySelector(
      'button[aria-label="Close image viewer"]',
    ) as HTMLButtonElement;
    ctx.clickAndFocus(closeBtn);
    await ctx.flushUi();
    expect(
      ctx.target.querySelector('[aria-label="Article image viewer"]'),
    ).toBeNull();

    expect(dispatchClick(linkedImageAnchor!).defaultPrevented).toBe(true);
    await ctx.flushUi();

    const dialog = ctx.target.querySelector(
      '[aria-label="Article image viewer"]',
    );
    expect(dialog).not.toBeNull();
    expect(
      dialog?.querySelector('a[href="https://example.com/interactive"]')
        ?.textContent,
    ).toContain('Open link');
  });

  it('hands off focus on embedded Dismiss frame notice and manual/automatic loading overlay dismissal without stealing focus', async () => {
    // 1. Dismiss frame notice while loading overlay is visible -> moves focus to overlay Dismiss button
    const ctx1 = await mountReader({ mode: 'iframe' });
    await ctx1.flushUi();

    const dismissNoticeBtn1 = ctx1.target.querySelector(
      'button[aria-label="Dismiss frame notice"]',
    ) as HTMLButtonElement | null;
    const overlayDismissBtn1 = Array.from(
      ctx1.target.querySelectorAll('button'),
    ).find(
      (btn) => btn.textContent?.trim() === 'Dismiss',
    ) as HTMLButtonElement | null;
    const iframeEl1 = ctx1.target.querySelector(
      'iframe',
    ) as HTMLIFrameElement | null;
    expect(dismissNoticeBtn1).not.toBeNull();
    expect(overlayDismissBtn1).toBeDefined();
    expect(iframeEl1).not.toBeNull();

    ctx1.clickAndFocus(dismissNoticeBtn1!);
    await ctx1.flushUi();
    expect(
      ctx1.target.querySelector('button[aria-label="Dismiss frame notice"]'),
    ).toBeNull();
    expect(ctx1.document.activeElement).toBe(overlayDismissBtn1);

    // 2. Manual click on loading overlay Dismiss -> moves focus to iframeEl
    ctx1.clickAndFocus(overlayDismissBtn1!);
    await ctx1.flushUi();
    expect(
      Array.from(ctx1.target.querySelectorAll('button')).find(
        (btn) => btn.textContent?.trim() === 'Dismiss',
      ),
    ).toBeUndefined();
    expect(ctx1.document.activeElement).toBe(iframeEl1);

    // 3. Dismiss frame notice after loading overlay is already dismissed -> moves focus to iframeEl
    const ctx2 = await mountReader({ mode: 'iframe' });
    await ctx2.flushUi();

    const iframeEl2 = ctx2.target.querySelector(
      'iframe',
    ) as HTMLIFrameElement | null;
    const dismissNoticeBtn2 = ctx2.target.querySelector(
      'button[aria-label="Dismiss frame notice"]',
    ) as HTMLButtonElement | null;
    expect(iframeEl2).not.toBeNull();
    expect(dismissNoticeBtn2).not.toBeNull();

    // Automatic onload dismissal while focus is on Dismiss frame notice -> must NOT steal focus
    dismissNoticeBtn2!.focus();
    expect(ctx2.document.activeElement).toBe(dismissNoticeBtn2);
    iframeEl2!.dispatchEvent(new ctx2.Event('load'));
    await ctx2.flushUi();
    expect(ctx2.document.activeElement).toBe(dismissNoticeBtn2);

    // Now dismiss frame notice while focused -> moves focus to iframeEl2
    ctx2.clickAndFocus(dismissNoticeBtn2!);
    await ctx2.flushUi();
    expect(ctx2.document.activeElement).toBe(iframeEl2);

    // 4. Automatic onload dismissal while focus is inside loading overlay -> moves focus to iframeEl
    const ctx3 = await mountReader({ mode: 'iframe' });
    await ctx3.flushUi();

    const overlayDismissBtn3 = Array.from(
      ctx3.target.querySelectorAll('button'),
    ).find(
      (btn) => btn.textContent?.trim() === 'Dismiss',
    ) as HTMLButtonElement | null;
    const iframeEl3 = ctx3.target.querySelector(
      'iframe',
    ) as HTMLIFrameElement | null;
    expect(overlayDismissBtn3).toBeDefined();
    expect(iframeEl3).not.toBeNull();

    overlayDismissBtn3!.focus();
    expect(ctx3.document.activeElement).toBe(overlayDismissBtn3);
    iframeEl3!.dispatchEvent(new ctx3.Event('load'));
    await ctx3.flushUi();
    expect(ctx3.document.activeElement).toBe(iframeEl3);

    // 5. Fallback to #main-content when browser declines iframe focus
    const ctx4 = await mountReader({ mode: 'iframe' });
    await ctx4.flushUi();

    const overlayDismissBtn4 = Array.from(
      ctx4.target.querySelectorAll('button'),
    ).find(
      (btn) => btn.textContent?.trim() === 'Dismiss',
    ) as HTMLButtonElement | null;
    const iframeEl4 = ctx4.target.querySelector(
      'iframe',
    ) as HTMLIFrameElement | null;
    expect(overlayDismissBtn4).toBeDefined();
    expect(iframeEl4).not.toBeNull();
    iframeEl4!.focus = () => {
      // Simulate a browser declining cross-origin iframe focus
    };

    ctx4.clickAndFocus(overlayDismissBtn4!);
    await ctx4.flushUi();
    expect(ctx4.document.activeElement).toBe(ctx4.mainEl);
  });

  it('restores focus when load-more Next article exhausts the queue and keeps focus on retryable failure without stealing focus', async () => {
    const createDeferred = () => {
      let resolve!: (value: Response) => void;
      const promise = new Promise<Response>((res) => {
        resolve = res;
      });
      return { promise, resolve };
    };

    const origFetch = globalThis.fetch;
    try {
      // 1. Queue with Previous article: initial prefetch fails (retryable) -> Next button stays focused;
      //    next click exhausts queue -> button unmounts and focus moves to Previous article link
      let prefetchCall = 0;
      const exhaustReq = createDeferred();
      globalThis.fetch = vi.fn(async () => {
        prefetchCall += 1;
        if (prefetchCall === 1) {
          return new Response(JSON.stringify({ error: 'Network hiccup' }), {
            status: 503,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return exhaustReq.promise;
      }) as typeof fetch;

      const ctx1 = await mountReader({
        queue: {
          ids: ['art-0', 'art-1'],
          source: '/',
          scope: 'admin',
          pagination: {
            kind: 'articles',
            nextCursor: 'cursor-2',
            limit: 20,
          },
        },
      });
      await ctx1.flushUi();

      const nextBtn1 = ctx1.target.querySelector(
        'button[aria-label="Next article"]',
      ) as HTMLButtonElement | null;
      const prevLink1 = ctx1.target.querySelector(
        'a[aria-label="Previous article"]',
      ) as HTMLAnchorElement | null;
      expect(nextBtn1).not.toBeNull();
      expect(prevLink1).not.toBeNull();

      // Retryable failure on click keeps focus on Next article button
      prefetchCall = 0;
      ctx1.clickAndFocus(nextBtn1!);
      await ctx1.flushUi();
      expect(
        ctx1.target.querySelector('button[aria-label="Next article"]'),
      ).toBe(nextBtn1);
      expect(ctx1.document.activeElement).toBe(nextBtn1);

      // Second click exhausts queue -> button unmounts, focus moves to Previous article link
      ctx1.clickAndFocus(nextBtn1!);
      exhaustReq.resolve(
        new Response(JSON.stringify({ articles: [], nextCursor: null }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
      await ctx1.flushUi();

      expect(
        ctx1.target.querySelector('button[aria-label="Next article"]'),
      ).toBeNull();
      expect(ctx1.document.activeElement).toBe(prevLink1);

      // 2. Queue without Previous article: exhausting queue moves focus to Back to article list link
      let callCount2 = 0;
      const exhaustReq2 = createDeferred();
      globalThis.fetch = vi.fn(async () => {
        callCount2 += 1;
        if (callCount2 === 1) {
          return new Response(JSON.stringify({ error: 'Initial hiccup' }), {
            status: 503,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return exhaustReq2.promise;
      }) as typeof fetch;

      const ctx2 = await mountReader({
        queue: {
          ids: ['art-1'],
          source: '/',
          scope: 'admin',
          pagination: {
            kind: 'articles',
            nextCursor: 'cursor-2',
            limit: 20,
          },
        },
      });
      await ctx2.flushUi();

      const nextBtn2 = ctx2.target.querySelector(
        'button[aria-label="Next article"]',
      ) as HTMLButtonElement | null;
      const backLink2 = ctx2.target.querySelector(
        'a[aria-label="Back to article list"]',
      ) as HTMLAnchorElement | null;
      expect(nextBtn2).not.toBeNull();
      expect(backLink2).not.toBeNull();
      expect(
        ctx2.target.querySelector('a[aria-label="Previous article"]'),
      ).toBeNull();

      ctx2.clickAndFocus(nextBtn2!);
      exhaustReq2.resolve(
        new Response(JSON.stringify({ articles: [], nextCursor: null }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
      await ctx2.flushUi();

      expect(
        ctx2.target.querySelector('button[aria-label="Next article"]'),
      ).toBeNull();
      expect(ctx2.document.activeElement).toBe(backLink2);

      // 3. Activating Next article via keyboard shortcut 'j' keeps its #main-content focus without moving focus to Previous article
      let callCount3 = 0;
      const exhaustReq3 = createDeferred();
      globalThis.fetch = vi.fn(async () => {
        callCount3 += 1;
        if (callCount3 === 1) {
          return new Response(JSON.stringify({ error: 'Initial hiccup' }), {
            status: 503,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return exhaustReq3.promise;
      }) as typeof fetch;

      const ctx3 = await mountReader({
        queue: {
          ids: ['art-0', 'art-1'],
          source: '/',
          scope: 'admin',
          pagination: {
            kind: 'articles',
            nextCursor: 'cursor-2',
            limit: 20,
          },
        },
      });
      await ctx3.flushUi();

      const saveBtn3 = ctx3.target.querySelector(
        'button[aria-label="Save article"]',
      ) as HTMLButtonElement;
      saveBtn3.focus();
      expect(ctx3.document.activeElement).toBe(saveBtn3);

      ctx3.pressShortcut('j');
      expect(ctx3.document.activeElement).toBe(ctx3.mainEl);
      exhaustReq3.resolve(
        new Response(JSON.stringify({ articles: [], nextCursor: null }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
      await ctx3.flushUi();

      expect(
        ctx3.target.querySelector('button[aria-label="Next article"]'),
      ).toBeNull();
      expect(ctx3.document.activeElement).toBe(ctx3.mainEl);

      // 4. User moves focus away to Save article while Next article prefetch is in flight -> does NOT steal focus
      let callCount4 = 0;
      const exhaustReq4 = createDeferred();
      globalThis.fetch = vi.fn(async () => {
        callCount4 += 1;
        if (callCount4 === 1) {
          return new Response(JSON.stringify({ error: 'Initial hiccup' }), {
            status: 503,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return exhaustReq4.promise;
      }) as typeof fetch;

      const ctx4 = await mountReader({
        queue: {
          ids: ['art-0', 'art-1'],
          source: '/',
          scope: 'admin',
          pagination: {
            kind: 'articles',
            nextCursor: 'cursor-2',
            limit: 20,
          },
        },
      });
      await ctx4.flushUi();

      const nextBtn4 = ctx4.target.querySelector(
        'button[aria-label="Next article"]',
      ) as HTMLButtonElement;
      const saveBtn4 = ctx4.target.querySelector(
        'button[aria-label="Save article"]',
      ) as HTMLButtonElement;
      ctx4.clickAndFocus(nextBtn4);
      saveBtn4.focus();
      expect(ctx4.document.activeElement).toBe(saveBtn4);

      exhaustReq4.resolve(
        new Response(JSON.stringify({ articles: [], nextCursor: null }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
      await ctx4.flushUi();

      expect(
        ctx4.target.querySelector('button[aria-label="Next article"]'),
      ).toBeNull();
      expect(ctx4.document.activeElement).toBe(saveBtn4);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('renders inline auto-hide attribution below the title, preserves focus across archive/restore, and blocks offline archive clicks', async () => {
    let resolveArchive!: (res: Response) => void;
    const deferredArchive = new Promise<Response>((resolve) => {
      resolveArchive = resolve;
    });
    const ctx = await mountReader({
      article: {
        id: 'art-hidden-1',
        title: 'Why Local-First Sync Engines Are Replacing Cloud Caches',
        hidden: true,
        hide_reason: 'preference_model',
        matched_features: [
          {
            id: 'pref-crypto',
            type: 'topic',
            label: 'topic:crypto',
            contribution: -1.5,
            active: true,
          },
          {
            id: 'pref-sponsored',
            type: 'phrase',
            label: 'phrase:sponsored',
            contribution: -1.1,
            active: true,
          },
        ],
      },
    });
    await ctx.flushUi();

    const banner = ctx.target.querySelector<HTMLElement>(
      '[data-auto-hide-banner]',
    );
    expect(banner).not.toBeNull();
    expect(banner!.textContent).toContain('Auto-hidden by your preferences');
    expect(banner!.textContent).toContain('Topic · Crypto');
    expect(banner!.textContent).toContain('Title Phrase · Sponsored');
    expect(banner!.textContent).toContain('Restore story');
    expect(banner!.textContent).toContain('Memory settings →');

    const cryptoArchiveBtn = banner!.querySelector<HTMLButtonElement>(
      '[data-pref-id="pref-crypto"] button',
    );
    expect(cryptoArchiveBtn).not.toBeNull();
    expect(cryptoArchiveBtn!.hasAttribute('disabled')).toBe(false);

    ctx.mocks.fetchWithCsrf.mockImplementationOnce(() => deferredArchive);

    // Focus and activate Archive
    cryptoArchiveBtn!.focus();
    expect(ctx.document.activeElement).toBe(cryptoArchiveBtn);
    cryptoArchiveBtn!.click();
    await ctx.flushUi();

    // While archiving is in flight, focus stays on the button with aria-busy + aria-disabled
    expect(cryptoArchiveBtn!.hasAttribute('disabled')).toBe(false);
    expect(cryptoArchiveBtn!.getAttribute('aria-disabled')).toBe('true');
    expect(cryptoArchiveBtn!.getAttribute('aria-busy')).toBe('true');
    expect(ctx.document.activeElement).toBe(cryptoArchiveBtn);

    // Resolve archive -> chip transitions to Archived and focus moves cleanly to chip Memory link
    resolveArchive(
      new Response(JSON.stringify({ success: true, restoredCount: 1 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    await ctx.flushUi();

    const archivedChip = banner!.querySelector<HTMLElement>(
      '[data-pref-id="pref-crypto"]',
    );
    expect(archivedChip?.getAttribute('data-attribution-active')).toBe('false');
    expect(archivedChip?.textContent).toContain('Archived');

    const chipMemoryLink = archivedChip?.querySelector<HTMLAnchorElement>(
      'a[href="/settings/memory?pref=pref-crypto"]',
    );
    expect(chipMemoryLink).not.toBeNull();
    expect(ctx.document.activeElement).toBe(chipMemoryLink);
    expect(ctx.document.activeElement).not.toBe(ctx.document.body);

    const statusRegion = ctx.target.querySelector('[data-auto-hide-status]');
    expect(statusRegion?.textContent).toContain("Archived 'Topic · Crypto'");
    expect(ctx.mocks.addToast).toHaveBeenCalledWith(
      expect.stringContaining("Archived 'Topic · Crypto'"),
      'success',
      6000,
      expect.objectContaining({ label: 'Undo' }),
    );

    // Offline click on remaining active chip fires zero network requests and displays offline toast
    ctx.mocks.fetchWithCsrf.mockClear();
    ctx.mocks.addToast.mockClear();
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { onLine: false },
    });

    const sponsoredArchiveBtn = banner!.querySelector<HTMLButtonElement>(
      '[data-pref-id="pref-sponsored"] button',
    );
    expect(sponsoredArchiveBtn).not.toBeNull();
    sponsoredArchiveBtn!.focus();
    sponsoredArchiveBtn!.click();
    await ctx.flushUi();

    expect(ctx.mocks.fetchWithCsrf).not.toHaveBeenCalled();
    expect(ctx.mocks.addToast).toHaveBeenCalledWith(
      expect.stringContaining('offline'),
      'info',
    );

    // Restore online and click Restore story -> banner unmounts without dropping focus to body
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { onLine: true },
    });
    ctx.mocks.fetchWithCsrf.mockResolvedValueOnce(
      new Response(JSON.stringify({ success: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    const restoreBtn = banner!.querySelector<HTMLButtonElement>(
      '[data-auto-hide-restore]',
    );
    expect(restoreBtn).not.toBeNull();
    restoreBtn!.focus();
    restoreBtn!.click();
    await ctx.flushUi();

    expect(ctx.target.querySelector('[data-auto-hide-banner]')).toBeNull();
    expect(ctx.document.activeElement).not.toBe(ctx.document.body);
  });

  it('refreshes server state and reader counts on preference archive and undo restore', async () => {
    const cryptoFeature = {
      id: 'pref-crypto-sync',
      type: 'topic' as const,
      label: 'topic:crypto',
      contribution: -1.5,
      active: true,
    };
    const hiddenArticle = createSampleArticle({
      id: 'art-hidden-sync-1',
      title: 'Synced Auto-Hidden Story',
      hidden: true,
      explicitly_hidden: false,
      hide_reason: 'preference_model',
      matched_features: [cryptoFeature],
    });
    const restoredArticle = createSampleArticle({
      id: 'art-hidden-sync-1',
      title: 'Synced Auto-Hidden Story',
      hidden: false,
      explicitly_hidden: false,
      hide_reason: null,
      matched_features: [],
    });

    const ctx = await mountReader({ article: hiddenArticle });
    await ctx.flushUi();

    ctx.mocks.refreshAll.mockClear();
    ctx.mocks.invalidate.mockClear();
    ctx.mocks.addToast.mockClear();

    let refreshStep = 0;
    ctx.mocks.refreshAll.mockImplementation(async () => {
      refreshStep += 1;
      if (refreshStep === 1) {
        ctx.props.setArticle(restoredArticle);
      } else {
        ctx.props.setArticle(hiddenArticle);
      }
    });

    const banner = ctx.target.querySelector<HTMLElement>(
      '[data-auto-hide-banner]',
    );
    expect(banner).not.toBeNull();
    const archiveBtn = banner!.querySelector<HTMLButtonElement>(
      '[data-pref-id="pref-crypto-sync"] button',
    );
    expect(archiveBtn).not.toBeNull();

    ctx.mocks.fetchWithCsrf.mockResolvedValueOnce(
      new Response(JSON.stringify({ success: true, restoredCount: 1 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    archiveBtn!.focus();
    archiveBtn!.click();
    await ctx.flushUi();

    expect(ctx.mocks.refreshAll).toHaveBeenCalledTimes(1);
    expect(ctx.mocks.invalidate).toHaveBeenCalledWith('app:reader-counts');
    expect(ctx.target.querySelector('[data-auto-hide-banner]')).toBeNull();
    expect(ctx.document.activeElement).not.toBe(ctx.document.body);

    const toastCall = ctx.mocks.addToast.mock.calls.find(
      (call) =>
        typeof call[3] === 'object' &&
        call[3] !== null &&
        (call[3] as { label?: string }).label === 'Undo',
    );
    expect(toastCall).toBeDefined();
    const undoAction = toastCall![3] as { run: () => Promise<void> };

    ctx.mocks.invalidate.mockClear();
    ctx.mocks.fetchWithCsrf.mockResolvedValueOnce(
      new Response(JSON.stringify({ success: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    await undoAction.run();
    await ctx.flushUi();

    expect(ctx.mocks.refreshAll).toHaveBeenCalledTimes(2);
    expect(ctx.mocks.invalidate).toHaveBeenCalledWith('app:reader-counts');
    const restoredBanner = ctx.target.querySelector<HTMLElement>(
      '[data-auto-hide-banner]',
    );
    expect(restoredBanner).not.toBeNull();
    const restoredChip = restoredBanner!.querySelector<HTMLElement>(
      '[data-pref-id="pref-crypto-sync"]',
    );
    expect(restoredChip?.getAttribute('data-attribution-active')).toBe('true');
  });

  it('pages #main-content with Space and Shift+Space, advances to nextId at bottom, and stops at top without navigating to previousId', async () => {
    const ctx = await mountReader({
      queue: {
        ids: ['art-0', 'art-1', 'art-2'],
        source: '/',
        scope: 'admin',
      },
    });
    await ctx.flushUi();

    Object.defineProperty(ctx.mainEl, 'clientHeight', {
      configurable: true,
      value: 600,
    });
    Object.defineProperty(ctx.mainEl, 'scrollHeight', {
      configurable: true,
      value: 1600,
    });
    ctx.mainEl.scrollTop = 0;
    const scrollCalls: Array<{ top?: number; behavior?: ScrollBehavior }> = [];
    ctx.mainEl.scrollTo = vi.fn((opts?: ScrollToOptions) => {
      scrollCalls.push({ top: opts?.top, behavior: opts?.behavior });
      if (typeof opts?.top === 'number') {
        ctx.mainEl.scrollTop = opts.top;
      }
    }) as unknown as typeof ctx.mainEl.scrollTo;

    ctx.mainEl.focus();
    expect(ctx.document.activeElement).toBe(ctx.mainEl);

    // 1. First Space scrolls down 85% of 600 = 510px
    const down1 = ctx.pressShortcut(' ');
    expect(down1.preventDefault).toHaveBeenCalledOnce();
    expect(ctx.mainEl.scrollTop).toBe(510);
    expect(ctx.mocks.goto).not.toHaveBeenCalled();

    // 2. Shift+Space scrolls back up to 0 and stops at top without navigating to art-0
    const up1 = ctx.pressShortcut(' ', true);
    expect(up1.preventDefault).toHaveBeenCalledOnce();
    expect(ctx.mainEl.scrollTop).toBe(0);
    expect(ctx.mocks.goto).not.toHaveBeenCalled();

    const upAtTop = ctx.pressShortcut(' ', true);
    expect(upAtTop.preventDefault).toHaveBeenCalledOnce();
    expect(ctx.mainEl.scrollTop).toBe(0);
    expect(ctx.mocks.goto).not.toHaveBeenCalled();

    // 3. Repeated Space presses reach maxScrollTop (1000) and then advance to art-2
    const down2 = ctx.pressShortcut(' ');
    expect(down2.preventDefault).toHaveBeenCalledOnce();
    expect(ctx.mainEl.scrollTop).toBe(510);

    const down3 = ctx.pressShortcut(' ');
    expect(down3.preventDefault).toHaveBeenCalledOnce();
    expect(ctx.mainEl.scrollTop).toBe(1000);
    expect(ctx.mocks.goto).not.toHaveBeenCalled();

    const advanceEv = ctx.pressShortcut(' ');
    expect(advanceEv.preventDefault).toHaveBeenCalledOnce();
    await ctx.flushUi();
    expect(ctx.mocks.goto).toHaveBeenCalledWith(
      expect.stringContaining('/articles/art-2'),
      expect.objectContaining({ replace: true }),
    );
    expect(ctx.document.activeElement).toBe(ctx.mainEl);
  });

  it('calls handleLoadMoreNext when Space is pressed at the bottom of the last loaded queue article', async () => {
    const originalFetch = globalThis.fetch;
    try {
      let fetchCalls = 0;
      globalThis.fetch = vi.fn(async () => {
        fetchCalls += 1;
        if (fetchCalls === 1) {
          return new Response(JSON.stringify({ error: 'Initial hiccup' }), {
            status: 503,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(
          JSON.stringify({
            articles: [{ id: 'art-next-page' }],
            nextCursor: null,
          }),
          {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          },
        );
      }) as typeof fetch;

      const ctx = await mountReader({
        queue: {
          ids: ['art-0', 'art-1'],
          source: '/',
          scope: 'admin',
          pagination: {
            kind: 'articles',
            nextCursor: 'cursor-2',
            limit: 20,
          },
        },
      });
      await ctx.flushUi();

      // Short article (maxScrollTop = 0) -> already at bottom
      Object.defineProperty(ctx.mainEl, 'clientHeight', {
        configurable: true,
        value: 600,
      });
      Object.defineProperty(ctx.mainEl, 'scrollHeight', {
        configurable: true,
        value: 600,
      });
      ctx.mainEl.scrollTop = 0;
      ctx.mainEl.focus();

      const spaceEv = ctx.pressShortcut(' ');
      expect(spaceEv.preventDefault).toHaveBeenCalledOnce();
      await ctx.flushUi();

      expect(fetchCalls).toBe(2);
      expect(ctx.mocks.goto).toHaveBeenCalledWith(
        expect.stringContaining('/articles/art-next-page'),
        expect.objectContaining({ replace: true }),
      );
      expect(ctx.document.activeElement).toBe(ctx.mainEl);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('does not intercept Space or Shift+Space on focused interactive controls, while lightbox is open, or in embedded modes', async () => {
    // 1. Focused button keeps native Space activation
    const ctx = await mountReader({
      article: {
        content:
          '<p>Intro text.</p><p><img src="https://example.com/chart.png" alt="Chart"></p>',
      },
      queue: {
        ids: ['art-0', 'art-1', 'art-2'],
        source: '/',
        scope: 'admin',
      },
    });
    await ctx.flushUi();

    Object.defineProperty(ctx.mainEl, 'clientHeight', {
      configurable: true,
      value: 600,
    });
    Object.defineProperty(ctx.mainEl, 'scrollHeight', {
      configurable: true,
      value: 1600,
    });
    ctx.mainEl.scrollTop = 200;
    const scrollSpy = vi.fn();
    ctx.mainEl.scrollTo = scrollSpy as unknown as typeof ctx.mainEl.scrollTo;

    const saveBtn = ctx.target.querySelector<HTMLButtonElement>(
      'button[aria-label="Save article"]',
    )!;
    expect(saveBtn).not.toBeNull();
    saveBtn.focus();
    const buttonSpace = ctx.pressShortcut(' ');
    expect(buttonSpace.preventDefault).not.toHaveBeenCalled();
    expect(scrollSpy).not.toHaveBeenCalled();
    expect(ctx.mocks.goto).not.toHaveBeenCalled();

    // 2. Lightbox open suppresses Space and Shift+Space
    const zoomBtn = ctx.target.querySelector<HTMLButtonElement>(
      'button[aria-label="Enlarge image: Chart"]',
    )!;
    expect(zoomBtn).not.toBeNull();
    zoomBtn.click();
    await ctx.flushUi();
    expect(
      ctx.target.querySelector('[aria-label="Article image viewer"]'),
    ).not.toBeNull();

    ctx.mainEl.focus();
    const lightboxSpace = ctx.pressShortcut(' ');
    const lightboxShiftSpace = ctx.pressShortcut(' ', true);
    expect(lightboxSpace.preventDefault).not.toHaveBeenCalled();
    expect(lightboxShiftSpace.preventDefault).not.toHaveBeenCalled();
    expect(scrollSpy).not.toHaveBeenCalled();

    // 3. Embedded iframe and proxy modes suppress Space and Shift+Space
    for (const embeddedMode of ['iframe', 'proxy'] as const) {
      const embeddedCtx = await mountReader({
        mode: embeddedMode,
        queue: {
          ids: ['art-0', 'art-1', 'art-2'],
          source: '/',
          scope: 'admin',
        },
      });
      await embeddedCtx.flushUi();
      embeddedCtx.mainEl.focus();

      const embeddedSpace = embeddedCtx.pressShortcut(' ');
      const embeddedShiftSpace = embeddedCtx.pressShortcut(' ', true);
      expect(embeddedSpace.preventDefault).not.toHaveBeenCalled();
      expect(embeddedShiftSpace.preventDefault).not.toHaveBeenCalled();
      expect(embeddedCtx.mocks.goto).not.toHaveBeenCalled();
    }
  });
});
