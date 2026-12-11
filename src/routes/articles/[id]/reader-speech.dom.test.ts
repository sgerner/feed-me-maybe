import { flushSync, mount, unmount } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setupDomTestEnv, type DomTestEnv } from '#lib/test-utils/dom.ts';
import { hasExactVisibleLabelPrefix } from '#lib/utils/toggle-button.ts';

vi.mock('$app/state', () => ({
  page: {
    url: new URL('http://localhost/articles/art-1'),
    data: {
      userId: 'admin',
      sessionId: 'test-session',
      globalSettings: { articleOpenMode: 'app', hideOnOpen: false },
    },
  },
}));

vi.mock('$app/navigation', () => ({
  beforeNavigate: () => {},
  goto: async () => {},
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

function installReaderDom(
  env: DomTestEnv,
  options: { reducedMotion?: boolean; voices?: SpeechSynthesisVoice[] } = {},
) {
  const { window, document } = env;
  const localStorage = createMemoryStorage();
  const sessionStorage = createMemoryStorage();

  const utterances: FakeUtterance[] = [];
  let synthSpeaking = false;
  let synthPaused = false;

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
    get speaking() {
      return synthSpeaking;
    },
    get paused() {
      return synthPaused;
    },
    get pending() {
      return false;
    },
    getVoices: vi.fn(() => options.voices ?? []),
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

  (
    window.Element.prototype as unknown as { scrollIntoView?: () => void }
  ).scrollIntoView ??= () => {};

  const prevGetComputedStyle = window.getComputedStyle;
  const prevMatchMedia = window.matchMedia;
  const prevRaf = window.requestAnimationFrame;
  const prevCancelRaf = window.cancelAnimationFrame;

  const timerRaf = (cb: FrameRequestCallback) =>
    setTimeout(() => cb(Date.now()), 0) as unknown as number;
  const timerCancelRaf = (id: number) =>
    clearTimeout(id as unknown as ReturnType<typeof setTimeout>);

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
    value: new URL('http://localhost/articles/art-1'),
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

  vi.stubGlobal('navigator', {
    onLine: true,
    clipboard: { writeText: vi.fn() },
  });
  vi.stubGlobal('location', new URL('http://localhost/articles/art-1'));
  vi.stubGlobal('localStorage', localStorage);
  vi.stubGlobal('sessionStorage', sessionStorage);
  vi.stubGlobal('getComputedStyle', computedStyleStub);
  vi.stubGlobal('matchMedia', matchMedia);
  vi.stubGlobal('requestAnimationFrame', timerRaf);
  vi.stubGlobal('cancelAnimationFrame', timerCancelRaf);
  vi.stubGlobal('SpeechSynthesisUtterance', MockSpeechSynthesisUtterance);
  vi.stubGlobal('speechSynthesis', speechSynthesis);

  const main = document.createElement('main');
  main.id = 'main-content';
  const target = document.createElement('div');
  main.appendChild(target);
  env.container.appendChild(main);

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
    document,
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
      env.cleanup();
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
  const cleanupFns: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanupFns.length > 0) {
      const fn = cleanupFns.pop();
      await fn?.();
    }
    vi.unstubAllGlobals();
  });

  async function mountReaderPage(
    options: {
      reducedMotion?: boolean;
      savedProgress?: { ratio: number; scrollTop: number; updatedAt: number };
      voices?: SpeechSynthesisVoice[];
      language?: string | null;
      feed_language?: string | null;
    } = {},
  ) {
    const env = setupDomTestEnv();
    const dom = installReaderDom(env, {
      reducedMotion: options.reducedMotion,
      voices: options.voices,
    });
    cleanupFns.push(() => dom.restore());

    if (options.savedProgress) {
      dom.localStorage.setItem(
        'feed-me-maybe:reading-progress',
        JSON.stringify({ 'art-1': options.savedProgress }),
      );
    }

    const paragraphsHtml = Array.from(
      { length: 6 },
      (_, idx) => `<p>Paragraph ${idx + 1} prose body for speech testing.</p>`,
    ).join('');

    const instance = mount(Page, {
      target: dom.target,
      props: {
        data: {
          article: {
            id: 'art-1',
            url: 'https://example.com/art-1',
            title: 'Calm Tablet Typography',
            content: paragraphsHtml,
            language: options.language ?? null,
            feed_language: options.feed_language ?? null,
            saved: false,
            read: false,
            thumbs_up: false,
            thumbs_down: false,
            hidden: false,
            explicitly_hidden: false,
          },
          neighbors: { previous: 'art-0', next: 'art-2' },
        } as any,
      },
    });
    cleanupFns.push(() => unmount(instance));
    flushSync();

    await new Promise((r) => setTimeout(r, 25));
    flushSync();

    const layout = attachLayoutRects(dom.target, () => dom.main.scrollTop);

    function click(el: Element | null) {
      expect(el).not.toBeNull();
      el!.dispatchEvent(
        new Event('click', { bubbles: true, cancelable: true }),
      );
      flushSync();
    }

    return { dom, layout, click };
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
    const { dom, click } = await mountReaderPage({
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
      flushSync();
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

  it('emits lang and dir="auto" on reader containers and selects matching non-English voice in Automatic mode', async () => {
    const voices = [
      {
        voiceURI: 'voice-en',
        name: 'English Voice',
        lang: 'en-US',
        default: true,
        localService: true,
      },
      {
        voiceURI: 'voice-fr',
        name: 'French Voice',
        lang: 'fr-FR',
        default: false,
        localService: true,
      },
    ] as unknown as SpeechSynthesisVoice[];

    const { dom, click } = await mountReaderPage({
      language: 'fr-fr',
      feed_language: 'de',
      voices,
    });
    const contentEl = dom.target.querySelector('#reader-article-panel')!;
    const readerEl = contentEl.closest('[style*="--reader-font-scale"]')!;

    expect(readerEl.getAttribute('lang')).toBe('fr-FR');
    expect(readerEl.getAttribute('dir')).toBe('auto');
    expect(contentEl.getAttribute('lang')).toBe('fr-FR');
    expect(contentEl.getAttribute('dir')).toBe('auto');

    click(dom.target.querySelector('button[aria-label="Read article aloud"]'));
    const spoken = dom.utterances[dom.utterances.length - 1];
    expect(spoken?.voice?.voiceURI).toBe('voice-fr');
    expect(spoken?.lang).toBe('fr-FR');
    click(dom.target.querySelector('button[aria-label="Stop reading aloud"]'));
  });

  it('falls back to feed_language and omits lang while preserving dir="auto" for invalid/missing tags', async () => {
    const feedFallback = await mountReaderPage({
      language: null,
      feed_language: 'ar',
    });
    const arContentEl = feedFallback.dom.target.querySelector(
      '#reader-article-panel',
    )!;
    const arReaderEl = arContentEl.closest('[style*="--reader-font-scale"]')!;
    expect(arReaderEl.getAttribute('lang')).toBe('ar');
    expect(arReaderEl.getAttribute('dir')).toBe('auto');
    expect(arContentEl.getAttribute('lang')).toBe('ar');
    expect(arContentEl.getAttribute('dir')).toBe('auto');

    const invalidOnly = await mountReaderPage({
      language: 'und',
      feed_language: 'qaa',
    });
    const noLangContentEl = invalidOnly.dom.target.querySelector(
      '#reader-article-panel',
    )!;
    const noLangReaderEl = noLangContentEl.closest(
      '[style*="--reader-font-scale"]',
    )!;
    expect(noLangReaderEl.hasAttribute('lang')).toBe(false);
    expect(noLangReaderEl.getAttribute('dir')).toBe('auto');
    expect(noLangContentEl.hasAttribute('lang')).toBe(false);
    expect(noLangContentEl.getAttribute('dir')).toBe('auto');
  });
});
