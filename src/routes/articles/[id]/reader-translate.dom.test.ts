import { flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setupDomTestEnv, type DomTestEnv } from '#lib/test-utils/dom.ts';
import { createReactiveBox } from '#lib/test-utils/reactive-props.svelte.ts';
import {
  SHORTCUT_SHELL_CONTEXT_KEY,
  type ShortcutViewRegistration,
} from '#lib/utils/keyboard-shortcuts.ts';
import type { OfflineArticle } from '#lib/offline/types.ts';

const navMocks = vi.hoisted(() => ({
  beforeNavigate: vi.fn(),
  goto: vi.fn<(href: string, opts?: Record<string, unknown>) => Promise<void>>(
    async () => undefined,
  ),
  invalidate: vi.fn(async () => undefined),
  refreshAll: vi.fn(async () => undefined),
}));

const csrfMocks = vi.hoisted(() => ({
  fetchWithCsrf: vi.fn(),
}));

const offlineState = vi.hoisted(() => {
  const articles = new Map<string, OfflineArticle>();
  return {
    articles,
    reset() {
      articles.clear();
    },
  };
});

const offlineMocks = vi.hoisted(() => ({
  OFFLINE_ARTICLES_CHANGED_EVENT: 'feed-me-maybe:offline-articles-changed',
  getCachedArticles: vi.fn(async () => [...offlineState.articles.values()]),
  cacheArticles: vi.fn(async () => undefined),
  enqueueOfflineMutation: vi.fn(async () => undefined),
  clearSupersededOfflineMutations: vi.fn(async () => []),
  applyMutationToCachedArticle: vi.fn(async () => undefined),
  advanceServerStateWatermark: vi.fn(async () => undefined),
}));

const pageState = vi.hoisted(() => ({
  page: {
    url: new URL('http://localhost/articles/art-de'),
    route: { id: '/articles/[id]' as string | null },
    data: {
      userId: 'admin',
      sessionId: 'sess-translate',
      globalSettings: {
        articleOpenMode: 'app',
        hideOnOpen: false,
      },
    } as Record<string, unknown>,
  },
}));

vi.mock('$app/navigation', () => navMocks);
vi.mock('$app/state', () => pageState);
vi.mock('#lib/client/csrf.ts', () => ({
  fetchWithCsrf: csrfMocks.fetchWithCsrf,
}));
vi.mock('#lib/offline/index.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('#lib/offline/index.ts')>();
  return {
    ...actual,
    ...offlineMocks,
  };
});

import ReaderPage from './+page.svelte';

function makeArticle(overrides: Record<string, unknown> = {}) {
  return {
    id: 'art-de',
    url: 'https://example.de/art-de',
    title: 'Hallo Welt aus Berlin',
    author: 'Max Mustermann',
    summary: 'Kurze Zusammenfassung.',
    content:
      '<p>Dies ist ein deutscher Artikel mit <strong>Formatierung</strong>.</p>',
    body_origin: 'crawled',
    language: 'de',
    feed_id: 'feed-de',
    feed_title: 'Berliner Technik',
    feed_language: 'de',
    feed_category: 'Tech',
    read: false,
    saved: false,
    hidden: false,
    hide_reason: null,
    rejected: false,
    thumbs_up: false,
    boosted: false,
    thumbs_down: false,
    ai_summary: null,
    ...overrides,
  };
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

async function flushAsync(turns = 6) {
  for (let i = 0; i < turns; i += 1) {
    await tick();
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

describe('reader inline AI translation UX, Q shortcut, and RTL switching', () => {
  let dom: DomTestEnv;
  let host: HTMLDivElement;
  let mounted: ReturnType<typeof mount> | null = null;
  let registeredViewHandler: ShortcutViewRegistration | null = null;

  beforeEach(() => {
    dom = setupDomTestEnv();
    const localStorageMock = createStorageMock();
    const sessionStorageMock = createStorageMock();
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      writable: true,
      value: localStorageMock,
    });
    Object.defineProperty(globalThis, 'sessionStorage', {
      configurable: true,
      writable: true,
      value: sessionStorageMock,
    });
    Object.defineProperty(dom.window, 'localStorage', {
      configurable: true,
      writable: true,
      value: localStorageMock,
    });
    Object.defineProperty(dom.window, 'sessionStorage', {
      configurable: true,
      writable: true,
      value: sessionStorageMock,
    });
    Object.defineProperty(dom.window, 'scrollTo', {
      configurable: true,
      value: vi.fn(),
    });
    Object.defineProperty(globalThis, 'scrollTo', {
      configurable: true,
      value: vi.fn(),
    });
    Object.defineProperty(dom.window, 'matchMedia', {
      configurable: true,
      value: vi.fn(() => ({
        matches: false,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    });
    Object.defineProperty(globalThis.navigator, 'onLine', {
      configurable: true,
      value: true,
    });

    offlineState.reset();
    navMocks.beforeNavigate.mockReset();
    navMocks.goto.mockReset().mockResolvedValue(undefined);
    csrfMocks.fetchWithCsrf.mockReset();
    registeredViewHandler = null;
    host = dom.document.createElement('div');
    dom.document.body.appendChild(host);
  });

  afterEach(async () => {
    if (mounted) {
      await unmount(mounted);
      mounted = null;
    }
    dom.cleanup();
  });

  function mountReader(initialData: Record<string, unknown>) {
    const dataBox = createReactiveBox(initialData);
    const context = new Map<unknown, unknown>([
      [
        SHORTCUT_SHELL_CONTEXT_KEY,
        {
          registerViewHandler: (handler: ShortcutViewRegistration) => {
            registeredViewHandler = handler;
            return () => {
              if (registeredViewHandler === handler) {
                registeredViewHandler = null;
              }
            };
          },
        },
      ],
    ]);
    mounted = mount(ReaderPage, {
      target: host,
      context,
      props: {
        get data() {
          return dataBox.current;
        },
      } as never,
    });
    flushSync();
    return { dataBox };
  }

  it('highlights Translate button for foreign-language articles, translates in place, shows banner, and toggles Show original with Q', async () => {
    csrfMocks.fetchWithCsrf.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          translation: {
            article_id: 'art-de',
            target_lang: 'en',
            source_lang: 'de',
            content_hash: 'hash-1',
            translated_title: 'Hello World from Berlin',
            translated_html:
              '<p>This is a German article with <strong>formatting</strong>.</p>',
            model: 'gpt-4o-mini',
            created_at: 1000,
            updated_at: 1000,
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    mountReader({
      article: makeArticle(),
      effectiveMode: 'app',
      canSummarize: true,
      preferredReadingLanguage: 'en',
      cachedTranslation: null,
    });

    const translateBtn = host.querySelector<HTMLButtonElement>(
      '[data-translate-article]',
    );
    expect(translateBtn).not.toBeNull();
    expect(translateBtn?.getAttribute('data-translate-highlighted')).toBe(
      'true',
    );
    expect(translateBtn?.textContent).toContain('Translate');
    expect(translateBtn?.textContent).toContain('Q');

    translateBtn?.click();
    await flushAsync();

    expect(csrfMocks.fetchWithCsrf).toHaveBeenCalledTimes(1);
    expect(csrfMocks.fetchWithCsrf).toHaveBeenCalledWith(
      '/api/articles/art-de/translate',
      expect.objectContaining({ method: 'POST' }),
    );

    const h1 = host.querySelector('h1');
    expect(h1?.textContent?.trim()).toBe('Hello World from Berlin');

    const panel = host.querySelector('#reader-article-panel');
    expect(panel?.textContent).toContain('This is a German article');
    expect(panel?.getAttribute('lang')).toBe('en');
    expect(panel?.getAttribute('dir')).toBe('ltr');

    const banner = host.querySelector('[data-translation-banner]');
    expect(banner).not.toBeNull();
    expect(banner?.textContent).toMatch(/German/i);
    expect(banner?.textContent).toMatch(/English/i);

    expect(translateBtn?.textContent).toContain('Show original');

    // Toggle back to original via Q shortcut without extra network calls.
    expect(registeredViewHandler?.onShortcut).toBeTypeOf('function');
    const handledOff = registeredViewHandler!.onShortcut!({
      key: 'q',
      shiftKey: false,
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      target: dom.document.body,
      preventDefault: vi.fn(),
    });
    expect(handledOff).toBe(true);
    flushSync();

    expect(host.querySelector('h1')?.textContent?.trim()).toBe(
      'Hallo Welt aus Berlin',
    );
    expect(host.querySelector('#reader-article-panel')?.textContent).toContain(
      'Dies ist ein deutscher Artikel',
    );
    expect(host.querySelector('[data-translation-banner]')).toBeNull();
    expect(csrfMocks.fetchWithCsrf).toHaveBeenCalledTimes(1);

    // Press Q again to restore cached translation in memory with zero network calls.
    const handledOn = registeredViewHandler!.onShortcut!({
      key: 'q',
      shiftKey: false,
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      target: dom.document.body,
      preventDefault: vi.fn(),
    });
    expect(handledOn).toBe(true);
    flushSync();
    expect(host.querySelector('h1')?.textContent?.trim()).toBe(
      'Hello World from Berlin',
    );
    expect(csrfMocks.fetchWithCsrf).toHaveBeenCalledTimes(1);
  });

  it('sets dir="rtl" and lang for RTL target translations and reverts both on Show original', async () => {
    csrfMocks.fetchWithCsrf.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          translation: {
            article_id: 'art-en',
            target_lang: 'ar',
            source_lang: 'en',
            content_hash: 'hash-ar',
            translated_title: 'مرحبا بالعالم',
            translated_html: '<p>هذا مقال مترجم إلى العربية.</p>',
            model: 'gpt-4o-mini',
            created_at: 1000,
            updated_at: 1000,
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    mountReader({
      article: makeArticle({
        id: 'art-en',
        title: 'Hello World',
        content: '<p>This is an English article.</p>',
        language: 'en',
        feed_language: 'en',
      }),
      effectiveMode: 'app',
      canSummarize: true,
      preferredReadingLanguage: 'ar',
      cachedTranslation: null,
    });

    const panelBefore = host.querySelector('#reader-article-panel');
    expect(panelBefore?.getAttribute('lang')).toBe('en');
    expect(panelBefore?.getAttribute('dir')).toBe('auto');

    host.querySelector<HTMLButtonElement>('[data-translate-article]')?.click();
    await flushAsync();

    const panelTranslated = host.querySelector('#reader-article-panel');
    expect(panelTranslated?.getAttribute('lang')).toBe('ar');
    expect(panelTranslated?.getAttribute('dir')).toBe('rtl');

    host
      .querySelector<HTMLButtonElement>('[data-translation-show-original]')
      ?.click();
    flushSync();

    const panelReverted = host.querySelector('#reader-article-panel');
    expect(panelReverted?.getAttribute('lang')).toBe('en');
    expect(panelReverted?.getAttribute('dir')).toBe('auto');
  });

  it('shows error banner with /settings/ai link when provider is not configured (409)', async () => {
    csrfMocks.fetchWithCsrf.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          error:
            'Configure an AI provider in Settings → AI (/settings/ai) before translating.',
        }),
        { status: 409, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    mountReader({
      article: makeArticle({ language: null, feed_language: null }),
      effectiveMode: 'app',
      canSummarize: false,
      preferredReadingLanguage: 'en',
      cachedTranslation: null,
    });

    const translateBtn = host.querySelector<HTMLButtonElement>(
      '[data-translate-article]',
    );
    expect(translateBtn).not.toBeNull();
    expect(translateBtn?.getAttribute('data-translate-highlighted')).toBeNull();

    translateBtn?.click();
    await flushAsync();

    const errorBanner = host.querySelector('[data-translate-error]');
    expect(errorBanner).not.toBeNull();
    expect(errorBanner?.textContent).toContain('/settings/ai');
    const settingsLink = errorBanner?.querySelector('a[href="/settings/ai"]');
    expect(settingsLink).not.toBeNull();
  });

  const translationResponse = (title: string) =>
    new Response(
      JSON.stringify({
        translation: {
          article_id: 'art-de',
          target_lang: 'en',
          source_lang: 'de',
          content_hash: title,
          translated_title: title,
          translated_html: `<p>${title} body.</p>`,
          model: 'm',
          created_at: 1,
          updated_at: 1,
        },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  const heading = () => host.querySelector('h1')?.textContent?.trim();
  const clickTranslate = async () => {
    host.querySelector<HTMLButtonElement>('[data-translate-article]')?.click();
    await flushAsync();
  };

  it('drops the translation when full text replaces the body, then can translate the new body', async () => {
    csrfMocks.fetchWithCsrf
      .mockResolvedValueOnce(translationResponse('Old translation'))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ content: '<p>Der vollständige neue Text.</p>' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(translationResponse('New translation'));
    mountReader({
      article: makeArticle({ body_origin: 'feed' }),
      effectiveMode: 'app',
      preferredReadingLanguage: 'en',
    });

    await clickTranslate();
    expect(heading()).toBe('Old translation');

    host
      .querySelector<HTMLButtonElement>('button[title^="Fetch full text"]')
      ?.click();
    await flushAsync();
    expect(heading()).toBe('Hallo Welt aus Berlin');

    await clickTranslate();
    expect(heading()).toBe('New translation');
  });

  it('ignores a translation that arrives after switching articles', async () => {
    let resolve!: (response: Response) => void;
    csrfMocks.fetchWithCsrf.mockReturnValueOnce(
      new Promise<Response>((done) => {
        resolve = done;
      }),
    );
    const { dataBox } = mountReader({
      article: makeArticle(),
      effectiveMode: 'app',
      preferredReadingLanguage: 'en',
    });
    await clickTranslate();

    dataBox.current = {
      article: makeArticle({ id: 'art-2', title: 'Zweiter Artikel' }),
      effectiveMode: 'app',
      preferredReadingLanguage: 'en',
    };
    await flushAsync();
    resolve(translationResponse('Stale translation'));
    await flushAsync();

    expect(heading()).toBe('Zweiter Artikel');
    expect(host.querySelector('[data-translation-banner]')).toBeNull();
  });
});
