import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build, transform } from 'esbuild';
import { parseHTML } from 'linkedom';
import { compile, compileModule } from 'svelte/compiler';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { hasExactVisibleLabelPrefix } from '#lib/utils/toggle-button.ts';

type ClientBundleModule = {
  mount: (
    component: unknown,
    options: { target: Element; props: Record<string, unknown> },
  ) => Record<string, unknown>;
  unmount: (instance: Record<string, unknown>) => Promise<void>;
  flushSync: () => void;
  Page: unknown;
};

type FakeUtterance = {
  text: string;
  rate: number;
  lang: string;
  onstart: (() => void) | null;
  onpause: (() => void) | null;
  onresume: (() => void) | null;
  onend: (() => void) | null;
  onerror: ((event?: unknown) => void) | null;
};

const GLOBAL_DOM_KEYS = [
  'window',
  'document',
  'navigator',
  'location',
  'localStorage',
  'sessionStorage',
  'Node',
  'Text',
  'Comment',
  'DocumentFragment',
  'Element',
  'HTMLElement',
  'HTMLMediaElement',
  'HTMLDetailsElement',
  'HTMLInputElement',
  'HTMLAnchorElement',
  'HTMLButtonElement',
  'SVGElement',
  'Event',
  'MouseEvent',
  'KeyboardEvent',
  'CustomEvent',
  'getComputedStyle',
  'requestAnimationFrame',
  'cancelAnimationFrame',
  'SpeechSynthesisUtterance',
  'speechSynthesis',
] as const;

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

function installReaderDom(options: { reducedMotion?: boolean } = {}) {
  const {
    window,
    document,
    Node,
    Element,
    HTMLElement,
    HTMLInputElement,
    HTMLAnchorElement,
    HTMLButtonElement,
    SVGElement,
    Event,
    CustomEvent,
  } = parseHTML(
    '<!doctype html><html><head></head><body><main id="main-content"><div id="app"></div></main></body></html>',
  );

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

  const savedDescriptors = new Map<string, PropertyDescriptor | undefined>();
  for (const key of GLOBAL_DOM_KEYS) {
    savedDescriptors.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  }

  const localStorage = createMemoryStorage();
  const sessionStorage = createMemoryStorage();

  const utterances: FakeUtterance[] = [];
  let synthSpeaking = false;
  let synthPaused = false;

  class MockSpeechSynthesisUtterance {
    text: string;
    rate = 1;
    lang = '';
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
    get speaking() {
      return synthSpeaking;
    },
    get paused() {
      return synthPaused;
    },
    get pending() {
      return false;
    },
    cancel: vi.fn(() => {
      synthSpeaking = false;
      synthPaused = false;
    }),
    speak: vi.fn((utterance: FakeUtterance) => {
      utterances.push(utterance);
      synthSpeaking = true;
      synthPaused = false;
      utterance.onstart?.();
    }),
    pause: vi.fn(() => {
      synthPaused = true;
      utterances[utterances.length - 1]?.onpause?.();
    }),
    resume: vi.fn(() => {
      synthPaused = false;
      synthSpeaking = true;
      utterances[utterances.length - 1]?.onresume?.();
    }),
  };

  const matchMedia = vi.fn((query: string) => ({
    matches:
      Boolean(options.reducedMotion) &&
      query.includes('prefers-reduced-motion: reduce'),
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

  const eventTargetProto = Object.getPrototypeOf(
    window.Element.prototype,
  ) as EventTarget;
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
    evtOpts?: boolean | AddEventListenerOptions,
  ) {
    if (typeof listener !== 'function') {
      return origAdd.call(this, type, listener, evtOpts);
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
      typeof evtOpts === 'object' ? Boolean(evtOpts?.capture) : evtOpts;
    return origAdd.call(this, type, wrapped, capture);
  };
  eventTargetProto.removeEventListener = function (
    this: object,
    type: string,
    listener: EventListenerOrEventListenerObject,
    evtOpts?: boolean | EventListenerOptions,
  ) {
    const wrapped =
      typeof listener === 'function'
        ? (listenerMap.get(listener)?.get(this) ?? listener)
        : listener;
    const capture =
      typeof evtOpts === 'object' ? Boolean(evtOpts?.capture) : evtOpts;
    return origRemove.call(this, type, wrapped, capture);
  };

  (
    window.Element.prototype as unknown as {
      animate?: () => {
        cancel: () => void;
        finish: () => void;
        onfinish: null;
        finished: Promise<void>;
      };
      scrollIntoView?: () => void;
    }
  ).animate ??= () => ({
    cancel() {},
    finish() {},
    onfinish: null,
    finished: Promise.resolve(),
  });
  (
    window.Element.prototype as unknown as { scrollIntoView?: () => void }
  ).scrollIntoView ??= () => {};

  Object.assign(window, {
    localStorage,
    sessionStorage,
    speechSynthesis,
    SpeechSynthesisUtterance: MockSpeechSynthesisUtterance,
    matchMedia,
    getComputedStyle: computedStyleStub,
    location: new URL('http://localhost/articles/art-1'),
    requestAnimationFrame: (cb: FrameRequestCallback) =>
      setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) =>
      clearTimeout(id),
  });

  const DetailsCtor =
    (window as unknown as { HTMLDetailsElement?: unknown })
      .HTMLDetailsElement ?? HTMLElement;

  const globalPatches: Record<string, unknown> = {
    window,
    document,
    navigator: { onLine: true, clipboard: { writeText: vi.fn() } },
    location: new URL('http://localhost/articles/art-1'),
    localStorage,
    sessionStorage,
    Node: window.Node ?? Node,
    Text: window.Text,
    Comment: window.Comment,
    DocumentFragment: window.DocumentFragment,
    Element,
    HTMLElement,
    HTMLMediaElement:
      (window as unknown as { HTMLMediaElement?: unknown }).HTMLMediaElement ??
      class HTMLMediaElement {},
    HTMLDetailsElement: DetailsCtor,
    HTMLInputElement,
    HTMLAnchorElement,
    HTMLButtonElement,
    SVGElement,
    Event,
    MouseEvent: Event,
    KeyboardEvent: Event,
    CustomEvent,
    getComputedStyle: computedStyleStub,
    requestAnimationFrame: window.requestAnimationFrame,
    cancelAnimationFrame: window.cancelAnimationFrame,
    SpeechSynthesisUtterance: MockSpeechSynthesisUtterance,
    speechSynthesis,
  };
  for (const [key, value] of Object.entries(globalPatches)) {
    Object.defineProperty(globalThis, key, {
      value,
      configurable: true,
      writable: true,
    });
  }

  const main = document.getElementById(
    'main-content',
  ) as unknown as HTMLElement;
  const target = document.getElementById('app') as unknown as HTMLElement;

  let mainScrollTop = 0;
  let mainScrollHeight = 2000;
  const mainClientHeight = 800;
  const scrollCalls: Array<{ top: number; behavior?: ScrollBehavior }> = [];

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
    set: (val: number) => {
      mainScrollHeight = val;
    },
  });
  Object.defineProperty(main, 'clientHeight', {
    configurable: true,
    get: () => mainClientHeight,
  });
  main.getBoundingClientRect = () =>
    ({
      top: 0,
      bottom: mainClientHeight,
      left: 0,
      right: 768,
      width: 768,
      height: mainClientHeight,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    }) as DOMRect;
  main.scrollTo = ((arg: ScrollToOptions | number, y?: number) => {
    if (typeof arg === 'number') {
      mainScrollTop = y ?? 0;
      scrollCalls.push({ top: mainScrollTop });
    } else {
      mainScrollTop = arg.top ?? 0;
      scrollCalls.push({ top: mainScrollTop, behavior: arg.behavior });
    }
  }) as HTMLElement['scrollTo'];

  return {
    document: document as unknown as Document,
    Event: Event as unknown as typeof globalThis.Event,
    main,
    target,
    localStorage,
    utterances,
    speechSynthesis,
    scrollCalls,
    setScrollMetrics(scrollTop: number, scrollHeight = 2000) {
      mainScrollTop = scrollTop;
      mainScrollHeight = scrollHeight;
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

function attachLayoutRects(
  root: ParentNode,
  getScrollTop: () => number,
): { titleEl: HTMLElement; paragraphs: HTMLElement[] } {
  const titleEl = root.querySelector('article h1') as HTMLElement;
  const paragraphs = Array.from(
    root.querySelectorAll('.prose p'),
  ) as HTMLElement[];

  const setDynamicRect = (el: HTMLElement, docTop: number, height: number) => {
    el.getBoundingClientRect = () => {
      const top = docTop - getScrollTop();
      return {
        top,
        bottom: top + height,
        left: 256,
        right: 736,
        width: 480,
        height,
        x: 256,
        y: top,
        toJSON: () => ({}),
      } as DOMRect;
    };
  };

  setDynamicRect(titleEl, 140, 52);
  paragraphs.forEach((p, idx) => {
    setDynamicRect(p, 240 + idx * 360, 180);
  });

  const actionBar = root.querySelector(
    '.reader-action-bar',
  ) as HTMLElement | null;
  if (actionBar) {
    actionBar.getBoundingClientRect = () =>
      ({
        top: 688,
        bottom: 784,
        left: 320,
        right: 672,
        width: 352,
        height: 96,
        x: 320,
        y: 688,
        toJSON: () => ({}),
      }) as DOMRect;
  }

  return { titleEl, paragraphs };
}

describe('Reader speech More menu controls and completed-article playback restart', () => {
  let tempDir = '';
  let bundlePath = '';
  const cleanupFns: Array<() => Promise<void> | void> = [];

  const setupBundle = async () => {
    if (bundlePath) return;
    tempDir = mkdtempSync(join(tmpdir(), 'fmm-reader-speech-test-'));
    bundlePath = join(tempDir, 'reader-page-bundle.mjs');
    const pagePath = resolve(
      process.cwd(),
      'src/routes/articles/[id]/+page.svelte',
    );
    const wrapperSource = `
      import { mount, unmount, flushSync } from 'svelte';
      import Page from ${JSON.stringify(pagePath)};
      export { mount, unmount, flushSync, Page };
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
          name: 'sveltekit-runtime-shims',
          setup(builder) {
            builder.onResolve({ filter: /^\$app\/state$/ }, () => ({
              path: 'virtual:app-state',
              namespace: 'sveltekit-shim',
            }));
            builder.onLoad(
              { filter: /^virtual:app-state$/, namespace: 'sveltekit-shim' },
              () => ({
                contents: `
                  export const page = {
                    url: new URL('http://localhost/articles/art-1'),
                    data: {
                      userId: 'admin',
                      sessionId: 'test-session',
                      globalSettings: { articleOpenMode: 'app', hideOnOpen: false },
                    },
                  };
                `,
                loader: 'ts',
              }),
            );
            builder.onResolve({ filter: /^\$app\/navigation$/ }, () => ({
              path: 'virtual:app-navigation',
              namespace: 'sveltekit-shim',
            }));
            builder.onLoad(
              {
                filter: /^virtual:app-navigation$/,
                namespace: 'sveltekit-shim',
              },
              () => ({
                contents: `
                  export const beforeNavigate = () => {};
                  export const goto = async () => {};
                  export const invalidate = async () => {};
                  export const refreshAll = async () => {};
                `,
                loader: 'ts',
              }),
            );
          },
        },
        {
          name: 'svelte-client-compiler',
          setup(builder) {
            builder.onLoad({ filter: /\.svelte\.[jt]s$/ }, async (args) => {
              const source = readFileSync(args.path, 'utf8');
              const stripped = await transform(source, {
                loader: args.path.endsWith('.ts') ? 'ts' : 'js',
                format: 'esm',
              });
              const compiled = compileModule(stripped.code, {
                filename: args.path,
                generate: 'client',
              });
              return {
                contents: compiled.js.code,
                loader: 'js',
              };
            });
            builder.onLoad({ filter: /\.svelte$/ }, (args) => {
              const source = readFileSync(args.path, 'utf8');
              const compiled = compile(source, {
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
  };

  afterEach(async () => {
    while (cleanupFns.length > 0) {
      const fn = cleanupFns.pop();
      await fn?.();
    }
    vi.unstubAllGlobals();
  });

  afterAll(() => {
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  async function mountReaderPage(
    options: {
      reducedMotion?: boolean;
      savedProgress?: { ratio: number; scrollTop: number; updatedAt: number };
    } = {},
  ) {
    await setupBundle();
    const dom = installReaderDom({ reducedMotion: options.reducedMotion });
    cleanupFns.push(() => dom.restore());

    if (options.savedProgress) {
      dom.localStorage.setItem(
        'feed-me-maybe:reading-progress',
        JSON.stringify({ 'art-1': options.savedProgress }),
      );
    }

    const mod = (await import(
      `${pathToFileURL(bundlePath).href}?t=${Date.now()}-${Math.random()}`
    )) as ClientBundleModule;

    const paragraphsHtml = Array.from(
      { length: 6 },
      (_, idx) => `<p>Paragraph ${idx + 1} prose body for speech testing.</p>`,
    ).join('');

    const instance = mod.mount(mod.Page, {
      target: dom.target,
      props: {
        data: {
          article: {
            id: 'art-1',
            url: 'https://example.com/art-1',
            title: 'Calm Tablet Typography',
            content: paragraphsHtml,
            saved: false,
            read: false,
            thumbs_up: false,
            thumbs_down: false,
            hidden: false,
            explicitly_hidden: false,
          },
          neighbors: { previous: 'art-0', next: 'art-2' },
        },
      },
    });
    cleanupFns.push(() => mod.unmount(instance));
    mod.flushSync();

    await new Promise((r) => setTimeout(r, 25));
    mod.flushSync();

    const layout = attachLayoutRects(dom.target, () => dom.main.scrollTop);

    function click(el: Element | null) {
      expect(el).not.toBeNull();
      el!.dispatchEvent(
        new dom.Event('click', { bubbles: true, cancelable: true }),
      );
      mod.flushSync();
    }

    return { dom, mod, layout, click };
  }

  it('shows Listen when idle, shows Pause/Resume beside Stop without aria-pressed during playback, and halts on Stop', async () => {
    const { dom, click } = await mountReaderPage();
    assertAllVisibleLabelsMatchAccessibleNames(dom.target);

    const moreGroup = dom.target.querySelector('#reader-more-actions')!;
    const idleListen = moreGroup.querySelector(
      'button[aria-label="Listen to article"]',
    );
    expect(idleListen).not.toBeNull();
    expect(idleListen?.hasAttribute('aria-pressed')).toBe(false);
    expect(idleListen?.textContent?.trim()).toBe('Listen');
    expect(
      moreGroup.querySelector('button[aria-label="Stop reading aloud"]'),
    ).toBeNull();
    expect(
      moreGroup.querySelector('button[aria-label="Pause reading aloud"]'),
    ).toBeNull();

    // Start speech from More menu Listen button
    click(idleListen);
    expect(dom.utterances.length).toBe(1);
    expect(dom.utterances[0]?.text).toBe('Calm Tablet Typography');
    assertAllVisibleLabelsMatchAccessibleNames(dom.target);

    // While speaking: More menu omits Listen, shows Pause beside Stop (no aria-pressed)
    expect(
      moreGroup.querySelector('button[aria-label="Listen to article"]'),
    ).toBeNull();
    const pauseBtn = moreGroup.querySelector(
      'button[aria-label="Pause reading aloud"]',
    );
    const stopBtn = moreGroup.querySelector(
      'button[aria-label="Stop reading aloud"]',
    );
    expect(pauseBtn?.textContent?.trim()).toBe('Pause');
    expect(pauseBtn?.hasAttribute('aria-pressed')).toBe(false);
    expect(stopBtn?.textContent?.trim()).toBe('Stop');
    expect(stopBtn?.hasAttribute('aria-pressed')).toBe(false);

    // Pause from More menu -> shows Resume beside Stop
    click(pauseBtn);
    assertAllVisibleLabelsMatchAccessibleNames(dom.target);
    const resumeBtn = moreGroup.querySelector(
      'button[aria-label="Resume reading aloud"]',
    );
    expect(resumeBtn?.textContent?.trim()).toBe('Resume');
    expect(resumeBtn?.hasAttribute('aria-pressed')).toBe(false);
    expect(
      moreGroup
        .querySelector('button[aria-label="Stop reading aloud"]')
        ?.textContent?.trim(),
    ).toBe('Stop');

    // Clicking Stop halts playback and restores idle Listen button
    click(moreGroup.querySelector('button[aria-label="Stop reading aloud"]'));
    expect(dom.speechSynthesis.cancel).toHaveBeenCalled();
    assertAllVisibleLabelsMatchAccessibleNames(dom.target);
    expect(
      moreGroup.querySelector('button[aria-label="Listen to article"]'),
    ).not.toBeNull();
    expect(
      moreGroup.querySelector('button[aria-label="Stop reading aloud"]'),
    ).toBeNull();
    expect(dom.target.querySelector('.reader-tts-controls')).toBeNull();
  });

  it('restarts at block 0 and scrolls back to the title on articles restored to 100% progress and after natural completion', async () => {
    const { dom, mod, click } = await mountReaderPage({
      reducedMotion: true,
      savedProgress: {
        ratio: 1,
        scrollTop: 1200,
        updatedAt: Date.now(),
      },
    });

    // Restored to 100% progress at bottom of #main-content
    expect(dom.main.scrollTop).toBe(1200);

    const toolbarListen = dom.target.querySelector(
      'button[aria-label="Read article aloud"]',
    );
    click(toolbarListen);

    // Must start at block 0 (the article title) and scroll back to top with reduced-motion 'auto'
    expect(dom.utterances[0]?.text).toBe('Calm Tablet Typography');
    expect(dom.scrollCalls.length).toBeGreaterThan(0);
    expect(dom.scrollCalls[dom.scrollCalls.length - 1]).toEqual({
      top: 0,
      behavior: 'auto',
    });
    expect(dom.main.scrollTop).toBe(0);

    // Advance through every remaining speech block until natural completion
    while (dom.target.querySelector('.reader-tts-controls')) {
      const current = dom.utterances[dom.utterances.length - 1];
      // Simulate speech auto-scrolling partway down (even if below 100% due to comments/footer)
      dom.setScrollMetrics(900, 2000);
      current?.onend?.();
      mod.flushSync();
    }

    expect(dom.main.scrollTop).toBe(900);
    const countAfterFirstPass = dom.utterances.length;
    expect(countAfterFirstPass).toBe(7); // 1 title + 6 paragraphs

    // Starting speech again after natural completion restarts at block 0 and scrolls title into view
    click(dom.target.querySelector('button[aria-label="Read article aloud"]'));
    expect(dom.utterances.length).toBe(countAfterFirstPass + 1);
    expect(dom.utterances[dom.utterances.length - 1]?.text).toBe(
      'Calm Tablet Typography',
    );
    expect(dom.main.scrollTop).toBe(0);
  });

  it('reads the visible title at 25px/60px nudges, topmost prose mid-article, and smooth-scrolls on completion restart when reduced motion is off', async () => {
    const { dom, click } = await mountReaderPage({ reducedMotion: false });

    // 25px nudge -> still starts at title
    dom.setScrollMetrics(25, 2000);
    click(dom.target.querySelector('button[aria-label="Read article aloud"]'));
    expect(dom.utterances[dom.utterances.length - 1]?.text).toBe(
      'Calm Tablet Typography',
    );
    click(dom.target.querySelector('button[aria-label="Stop reading aloud"]'));

    // 60px nudge -> title (140-60=80..132) still visible -> starts at title
    dom.setScrollMetrics(60, 2000);
    click(dom.target.querySelector('button[aria-label="Read article aloud"]'));
    expect(dom.utterances[dom.utterances.length - 1]?.text).toBe(
      'Calm Tablet Typography',
    );
    click(dom.target.querySelector('button[aria-label="Stop reading aloud"]'));

    // Mid-article scroll (520px): p0 (240..420 -> -280..-100) off-screen, p1 (600..780 -> 80..260) topmost visible prose (not midpoint p2 at 440..620)
    dom.setScrollMetrics(520, 2000);
    click(dom.target.querySelector('button[aria-label="Read article aloud"]'));
    expect(dom.utterances[dom.utterances.length - 1]?.text).toBe(
      'Paragraph 2 prose body for speech testing.',
    );
    click(dom.target.querySelector('button[aria-label="Stop reading aloud"]'));

    // Scrolled to 100% completion (1200px) with reducedMotion: false -> restarts at title and smooth-scrolls to top
    dom.scrollCalls.length = 0;
    dom.setScrollMetrics(1200, 2000);
    click(dom.target.querySelector('button[aria-label="Read article aloud"]'));
    expect(dom.utterances[dom.utterances.length - 1]?.text).toBe(
      'Calm Tablet Typography',
    );
    expect(dom.scrollCalls[dom.scrollCalls.length - 1]).toEqual({
      top: 0,
      behavior: 'smooth',
    });
  });
});
