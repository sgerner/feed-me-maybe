import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import { build, transform } from 'esbuild';
import { parseHTML } from 'linkedom';
import { compile, compileModule, preprocess } from 'svelte/compiler';
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { SPEECH_RATE_STORAGE_KEY } from '#lib/utils/reader-tts.ts';
import { hasExactVisibleLabelPrefix } from '#lib/utils/toggle-button.ts';

type ReaderPageTestMocks = {
  goto: ReturnType<typeof vi.fn>;
  invalidate: ReturnType<typeof vi.fn>;
  refreshAll: ReturnType<typeof vi.fn>;
  page: {
    url: URL;
    data: Record<string, unknown>;
  };
};

declare global {
  var __readerPageTestMocks: ReaderPageTestMocks | undefined;
}

interface ClientBundleModule {
  mount: (
    component: unknown,
    options: {
      target: Element;
      props?: Record<string, unknown>;
      context?: Map<unknown, unknown>;
    },
  ) => Record<string, unknown>;
  unmount: (component: Record<string, unknown>) => Promise<void> | void;
  flushSync: (fn?: () => void) => void;
  tick: () => Promise<void>;
  Page: unknown;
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

function installReaderDom(options?: {
  withMain?: boolean;
  prefersReducedMotion?: boolean;
}) {
  const withMain = options?.withMain !== false;
  let reducedMotion = Boolean(options?.prefersReducedMotion);

  const savedDescriptors = new Map<string, PropertyDescriptor | undefined>();
  for (const key of GLOBAL_DOM_KEYS) {
    savedDescriptors.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  }

  const shellHtml = withMain
    ? '<!doctype html><html><head></head><body><main id="main-content"><div id="app"></div></main></body></html>'
    : '<!doctype html><html><head></head><body><div id="app"></div></body></html>';

  const parsed = parseHTML(shellHtml);
  const { window, document, Event, CustomEvent } = parsed;

  let activeEl: Element | null = document.body;
  const focusCalls: Array<{ target: HTMLElement; options?: FocusOptions }> = [];
  const scrollIntoViewCalls: Array<{
    target: Element;
    options?: ScrollIntoViewOptions | boolean;
  }> = [];
  const scrollMargins = new WeakMap<Element, string>();

  Object.defineProperty(document, 'activeElement', {
    configurable: true,
    get() {
      return activeEl;
    },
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
    focusCalls.push({ target: this, options: focusOptions });
    setActiveElement(this);
  };

  window.HTMLElement.prototype.blur = function (this: HTMLElement) {
    if (activeEl === this) {
      setActiveElement(document.body);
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
    location: locationUrl,
  });

  type MockMainElement = Omit<
    HTMLElement,
    'scrollHeight' | 'clientHeight' | 'scrollTo'
  > & {
    scrollHeight: number;
    clientHeight: number;
    scrollTo: ReturnType<typeof vi.fn>;
  };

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
    navigator: { onLine: true, userAgent: 'node' },
    localStorage: localStorageMock,
    sessionStorage: sessionStorageMock,
    Element: window.Element,
    HTMLElement: window.HTMLElement,
    HTMLDetailsElement: LinkedomDetailsElement,
    HTMLButtonElement: window.HTMLButtonElement ?? window.HTMLElement,
    HTMLHeadingElement: window.HTMLHeadingElement ?? window.HTMLElement,
    HTMLInputElement: window.HTMLInputElement ?? window.HTMLElement,
    HTMLMediaElement:
      (window as unknown as { HTMLMediaElement?: unknown }).HTMLMediaElement ??
      class HTMLMediaElement {},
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
  let tempDir = '';
  let bundlePath = '';
  const cleanupFns: Array<() => Promise<void> | void> = [];

  beforeAll(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'fmm-reader-page-test-'));
    bundlePath = join(tempDir, 'reader-page-bundle.mjs');
    const pagePath = resolve(
      process.cwd(),
      'src/routes/articles/[id]/+page.svelte',
    );
    const wrapperSource = `
      import { mount, unmount, flushSync, tick } from 'svelte';
      import Page from ${JSON.stringify(pagePath)};
      export { mount, unmount, flushSync, tick, Page };
    `;

    const result = await build({
      stdin: {
        contents: wrapperSource,
        resolveDir: process.cwd(),
        loader: 'ts',
      },
      bundle: true,
      write: false,
      format: 'esm',
      platform: 'browser',
      conditions: ['browser', 'svelte'],
      plugins: [
        {
          name: 'sveltekit-app-stubs',
          setup(builder) {
            builder.onResolve(
              { filter: /^\$app\/(navigation|state)$/ },
              (args) => ({
                path: args.path,
                namespace: 'sveltekit-app-stub',
              }),
            );
            builder.onLoad(
              { filter: /.*/, namespace: 'sveltekit-app-stub' },
              (args) => {
                if (args.path === '$app/navigation') {
                  return {
                    contents: `
                      export const goto = (...a) => globalThis.__readerPageTestMocks.goto(...a);
                      export const invalidate = (...a) => globalThis.__readerPageTestMocks.invalidate(...a);
                      export const refreshAll = (...a) => globalThis.__readerPageTestMocks.refreshAll(...a);
                    `,
                    loader: 'js',
                  };
                }
                return {
                  contents: `
                    export const page = {
                      get url() { return globalThis.__readerPageTestMocks.page.url; },
                      get data() { return globalThis.__readerPageTestMocks.page.data; },
                    };
                  `,
                  loader: 'js',
                };
              },
            );
          },
        },
        {
          name: 'svelte-client-compiler',
          setup(builder) {
            builder.onLoad({ filter: /\.svelte\.(js|ts)$/ }, async (args) => {
              const source = readFileSync(args.path, 'utf8');
              const stripped = args.path.endsWith('.ts')
                ? (await transform(source, { loader: 'ts' })).code
                : source;
              const compiled = compileModule(stripped, {
                filename: args.path,
                generate: 'client',
              });
              return {
                contents: compiled.js.code,
                loader: 'js',
              };
            });
            builder.onLoad({ filter: /\.svelte$/ }, async (args) => {
              const source = readFileSync(args.path, 'utf8');
              const preprocessed = await preprocess(source, vitePreprocess(), {
                filename: args.path,
              });
              const compiled = compile(preprocessed.code, {
                filename: args.path,
                generate: 'client',
                css: 'injected',
              });
              return {
                contents: compiled.js.code.replaceAll('<!>', '<!---->'),
                loader: 'js',
              };
            });
          },
        },
      ],
    });

    writeFileSync(bundlePath, result.outputFiles[0].text, 'utf8');
  });

  afterEach(async () => {
    while (cleanupFns.length > 0) {
      const fn = cleanupFns.pop();
      await fn?.();
    }
    globalThis.__readerPageTestMocks = undefined;
    vi.unstubAllGlobals();
  });

  afterAll(() => {
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  async function mountReaderPage(options?: {
    content?: string;
    title?: string;
    withMain?: boolean;
    prefersReducedMotion?: boolean;
    storedSpeechRate?: string;
  }) {
    const dom = installReaderDom({
      withMain: options?.withMain,
      prefersReducedMotion: options?.prefersReducedMotion,
    });
    cleanupFns.push(() => dom.restore());

    if (options?.storedSpeechRate !== undefined) {
      dom.localStorage.setItem(
        SPEECH_RATE_STORAGE_KEY,
        options.storedSpeechRate,
      );
    }

    globalThis.__readerPageTestMocks = {
      goto: vi.fn().mockResolvedValue(undefined),
      invalidate: vi.fn().mockResolvedValue(undefined),
      refreshAll: vi.fn().mockResolvedValue(undefined),
      page: {
        url: new URL('http://localhost/articles/art-1'),
        data: {
          userId: 'admin',
          sessionId: 'test-session',
        },
      },
    };

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ ok: true })),
    );

    const clientBundle = (await import(
      `${pathToFileURL(bundlePath).href}?t=${Date.now()}-${Math.random()}`
    )) as ClientBundleModule;

    const articleContent =
      options?.content ??
      [
        '<h2 id="intro">Introduction</h2>',
        '<p>First spoken paragraph in the reader body.</p>',
        '<h2 id="deep-dive">Deep Dive</h2>',
        '<p>Second spoken paragraph with additional detail.</p>',
      ].join('');

    const instance = clientBundle.mount(clientBundle.Page, {
      target: dom.target,
      props: {
        data: {
          article: {
            id: 'art-1',
            url: 'https://example.com/posts/art-1',
            title: options?.title ?? 'Deduplicating Reader Controls',
            content: articleContent,
            saved: false,
            read: false,
            thumbs_up: false,
            thumbs_down: false,
            hidden: false,
            explicitly_hidden: false,
          },
          neighbors: {
            previous: 'art-0',
            next: 'art-2',
          },
        },
      },
    });
    cleanupFns.push(() => clientBundle.unmount(instance));

    async function flushUi() {
      clientBundle.flushSync();
      for (let i = 0; i < 4; i++) {
        await clientBundle.tick();
        await Promise.resolve();
      }
      clientBundle.flushSync();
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

    await flushUi();

    return {
      ...dom,
      flushUi,
      dispatchPrimaryClick,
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

    const overflowListenToggle = overflowGroup.querySelector(
      'button[aria-label="Listen to article"]',
    ) as HTMLButtonElement;
    expect(overflowListenToggle.getAttribute('aria-pressed')).toBe('false');
    expect(overflowListenToggle.getAttribute('title')).toBe(
      'Listen to article (p)',
    );
    expect(
      overflowListenToggle.querySelector('span.ml-1\\.5')?.textContent,
    ).toBe('Listen');
    const overflowIdleSvg = overflowListenToggle.querySelector('svg');
    expect(overflowIdleSvg?.getAttribute('width')).toBe('16');
    expect(overflowIdleSvg?.getAttribute('height')).toBe('16');
    expect(overflowIdleSvg?.getAttribute('fill')).toBe('none');

    // Pause/Resume and skip row are hidden while idle; rate controls remain available
    expect(
      overflowGroup.querySelector('button[aria-label="Pause reading aloud"]'),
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
    expect(slowerBtn.querySelector('svg')?.getAttribute('width')).toBe('14');
    expect(slowerBtn.querySelector('svg')?.getAttribute('stroke-width')).toBe(
      '2',
    );
    expect(slowerBtn.querySelector('span.ml-1')?.textContent).toBe('Slower');
    expect(fasterBtn.hasAttribute('aria-pressed')).toBe(false);
    expect(fasterBtn.querySelector('svg')?.getAttribute('stroke-width')).toBe(
      '2',
    );
    expect(fasterBtn.querySelector('span.ml-1')?.textContent).toBe('Faster');
    expect(overflowStatus.hasAttribute('title')).toBe(false);
    expect(overflowStatus.querySelector('.sr-only')?.textContent?.trim()).toBe(
      'Speech speed',
    );
    expect(overflowStatus.textContent?.trim()).toMatch(/^Speech speed\s*1x$/);

    // Open overflow menu and start speech via Listen ToggleButton -> closes menu via closeReaderMore
    moreDetails.open = true;
    moreDetails.dispatchEvent(new Event('toggle'));
    await flushUi();
    expect(moreDetails.open).toBe(true);
    expect(moreSummary.getAttribute('aria-expanded')).toBe('true');

    overflowListenToggle.click();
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
      'Jump to spoken block',
      'Decrease speech speed',
      'Increase speech speed',
    ]);
    for (const btn of floatingButtons) {
      expect(btn.hasAttribute('aria-pressed')).toBe(false);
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
    expect(floatPrev.disabled).toBe(true);
    expect(floatNext.disabled).toBe(false);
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

    // Overflow active controls parity
    expect(overflowListenToggle.getAttribute('aria-pressed')).toBe('true');
    expect(overflowListenToggle.getAttribute('title')).toBe(
      'Stop reading aloud (Shift+P)',
    );
    expect(overflowListenToggle.className).toContain('!text-primary-300');
    expect(
      overflowListenToggle.querySelector('svg')?.getAttribute('fill'),
    ).toBe('currentColor');

    const overflowPlayPause = overflowGroup.querySelector(
      'button[aria-label="Pause reading aloud"]',
    ) as HTMLButtonElement;
    expect(overflowPlayPause).not.toBeNull();
    expect(overflowPlayPause.hasAttribute('aria-pressed')).toBe(false);
    expect(overflowPlayPause.querySelector('svg')?.getAttribute('width')).toBe(
      '15',
    );
    expect(overflowPlayPause.querySelector('span.ml-1\\.5')?.textContent).toBe(
      'Pause',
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
    expect(overflowPrev.disabled).toBe(true);
    expect(overflowPrev.querySelector('svg')).toBeNull();
    expect(overflowPrev.querySelector('span')?.textContent).toBe('Previous');
    expect(overflowNext.disabled).toBe(false);
    expect(overflowNext.querySelector('svg')).toBeNull();
    expect(overflowNext.querySelector('span')?.textContent).toBe('Next');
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
    expect(floatPrev.disabled).toBe(false);
    expect(overflowPrev.disabled).toBe(false);
    expect(floatNext.disabled).toBe(true);
    expect(overflowNext.disabled).toBe(true);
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
    expect(floatRateDown.disabled).toBe(true);
    expect(slowerBtn.disabled).toBe(true);
    expect(floatStatus.getAttribute('title')).toBe('Speech speed: 0.75x');
    expect(overflowStatus.textContent?.trim()).toMatch(
      /^Speech speed\s*0\.75x$/,
    );
    expect(localStorage.getItem(SPEECH_RATE_STORAGE_KEY)).toBe('0.75');

    for (let i = 0; i < 5; i++) {
      floatRateUp.click();
      await flushUi();
    }
    expect(floatRateUp.disabled).toBe(true);
    expect(fasterBtn.disabled).toBe(true);
    expect(floatStatus.getAttribute('title')).toBe('Speech speed: 2x');
    expect(overflowStatus.textContent?.trim()).toMatch(/^Speech speed\s*2x$/);
    expect(localStorage.getItem(SPEECH_RATE_STORAGE_KEY)).toBe('2');

    // Stop speech returns both toolbars to idle
    floatStop.click();
    await flushUi();
    expect(actionBar.classList.contains('reader-action-bar-tts')).toBe(false);
    expect(target.querySelector('.reader-tts-controls')).toBeNull();
    expect(overflowListenToggle.getAttribute('aria-pressed')).toBe('false');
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
      '.reader-tts-controls button[aria-label="Jump to spoken block"]',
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

  it('expands closed <details>, applies scrollMarginTop, updates activeHeadingId, and focuses targets on anchor clicks', async () => {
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
    mainEl!.scrollHeight = 1200;
    mainEl!.clientHeight = 800; // maxScroll = 400 (anchor scroll does not clamp to maxScroll)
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

    // 100 + (620 - 0) - 64 = 656 (> maxScroll 400, preserved unclamped for anchor scroll)
    expect(anchorDetails.open).toBe(true);
    expect(detailsOpenWhenMeasured).toBe(true);
    expect(mainEl!.scrollTo).toHaveBeenCalledWith({
      top: 656,
      behavior: 'smooth',
    });
    expect(deepHeading.getAttribute('tabindex')).toBe('-1');
    expect(focusCalls[focusCalls.length - 1]).toEqual({
      target: deepHeading,
      options: { preventScroll: true },
    });

    const activeTocLink = target.querySelector(
      'nav[aria-label="Table of contents"] a[href="#user-content-deep-section"]',
    );
    expect(activeTocLink?.getAttribute('aria-current')).toBe('location');

    // Outline link click with default 40px scrollMarginTop and reduced motion
    const overviewHeading = target.querySelector(
      '#user-content-overview',
    ) as HTMLElement;
    overviewHeading.setAttribute('tabindex', '0');
    attachRect(overviewHeading, { top: 180, bottom: 220 });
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
});
