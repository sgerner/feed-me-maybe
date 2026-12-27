import { parseHTML } from 'linkedom';
import { flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearSessionExpired, isSessionExpired } from '#lib/client/auth.ts';
import {
  OFFLINE_ARTICLES_CHANGED_EVENT,
  type OfflineArticle,
} from '#lib/offline/index.ts';
import { createReactiveBox } from '#lib/test-utils/reactive-props.svelte.ts';
import { setupDomTestEnv, type DomTestEnv } from '#lib/test-utils/dom.ts';

const navMocks = vi.hoisted(() => ({
  afterNavigate: vi.fn(),
  beforeNavigate: vi.fn(),
  goto: vi.fn(async () => undefined),
  invalidate: vi.fn(async () => undefined),
  refreshAll: vi.fn(async () => undefined),
}));

const offlineMocks = vi.hoisted(() => ({
  cacheArticles: vi.fn(async () => undefined),
  recordSettledOnlineSave: vi.fn(),
}));

const pageState = vi.hoisted(() => ({
  page: {
    url: new URL('http://localhost/articles/art-links-1'),
    params: { id: 'art-links-1' },
    data: {
      userId: 'admin',
      sessionId: 'sess-live',
      feeds: [],
      pinnedSearches: [],
      globalSettings: { articleOpenMode: 'app', hideOnOpen: false },
    } as Record<string, unknown>,
  },
  navigating: { to: null },
}));

vi.mock('$app/navigation', () => navMocks);
vi.mock('$app/state', () => pageState);
vi.mock('#lib/offline/index.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('#lib/offline/index.ts')>();
  return {
    ...actual,
    cacheArticles: offlineMocks.cacheArticles,
    recordSettledOnlineSave: offlineMocks.recordSettledOnlineSave,
  };
});

import ArticlePage from './+page.svelte';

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

function makeArticleData(
  articleOverrides: Record<string, unknown> = {},
  dataOverrides: Record<string, unknown> = {},
) {
  return {
    article: {
      id: 'art-links-1',
      url: 'https://digest.example/weekly-42',
      title: 'Weekly Engineering Digest #42',
      author: 'Ada Lovelace',
      feed_title: 'Digest Feed',
      published_at: Date.UTC(2026, 5, 1, 12, 0, 0),
      image_url: null,
      summary: 'Weekly links.',
      content:
        '<h2>Highlights</h2>' +
        '<p>Jump to <a href="#notes">notes</a> or <a href="mailto:hi@digest.example">email us</a>.</p>' +
        '<p>Read <a href="https://alpha.example/post?utm_source=digest&id=1">Alpha Deep Dive</a> ' +
        'and again <a href="https://alpha.example/post/?fbclid=xyz&id=1">Alpha duplicate</a>.</p>' +
        '<p>Check <a href="https://www.beta.example/guide/"></a> for docs.</p>' +
        '<h2 id="notes">Notes</h2>' +
        '<p>Also see <a href="https://gamma.example/report">Gamma Report</a>.</p>',
      full_text: null,
      archive_content: null,
      saved: false,
      read: false,
      thumbs_up: false,
      thumbs_down: false,
      hidden: false,
      explicitly_hidden: false,
      ...articleOverrides,
    },
    neighbors: { previous: null, next: null },
    mode: 'app',
    isOffline: false,
    ...dataOverrides,
  };
}

function makeSavedArticlePayload(
  overrides: Partial<OfflineArticle> = {},
): OfflineArticle {
  return {
    id: 'saved-page-1',
    feed_id: 'saved-pages-feed',
    url: 'https://alpha.example/post?id=1',
    external_url: null,
    comments_url: null,
    title: 'Alpha Deep Dive',
    author: null,
    categories: null,
    published_at: Date.UTC(2026, 5, 1, 12, 0, 0),
    image_url: null,
    summary: 'Saved summary',
    content: '<p>Saved body</p>',
    full_text: null,
    body_origin: 'crawled',
    read: false,
    saved: true,
    saved_at: Date.UTC(2026, 5, 1, 12, 5, 0),
    thumbs_up: false,
    thumbs_down: false,
    hidden: false,
    explicitly_hidden: false,
    ...overrides,
  } as OfflineArticle;
}

describe('reader collapsible Links panel with one-click page save', () => {
  let domEnv: DomTestEnv;
  let mounted: Record<string, unknown> | null = null;
  let originalDomParser: typeof globalThis.DOMParser | undefined;

  beforeEach(() => {
    domEnv = setupDomTestEnv();
    clearSessionExpired();
    offlineMocks.cacheArticles.mockClear();
    offlineMocks.recordSettledOnlineSave.mockClear();
    originalDomParser = globalThis.DOMParser;
    class LinkedomDOMParser {
      parseFromString(html: string): Document {
        return parseHTML(html).document as unknown as Document;
      }
    }
    vi.stubGlobal(
      'DOMParser',
      LinkedomDOMParser as unknown as typeof globalThis.DOMParser,
    );
    if (
      typeof (
        domEnv.window.HTMLElement.prototype as { scrollIntoView?: unknown }
      ).scrollIntoView !== 'function'
    ) {
      Object.defineProperty(
        domEnv.window.HTMLElement.prototype,
        'scrollIntoView',
        {
          configurable: true,
          writable: true,
          value: vi.fn(),
        },
      );
    }
    vi.stubGlobal('navigator', {
      ...domEnv.window.navigator,
      onLine: true,
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
      ),
    );
  });

  afterEach(async () => {
    if (mounted) {
      await unmount(mounted);
      mounted = null;
    }
    clearSessionExpired();
    if (originalDomParser) {
      vi.stubGlobal('DOMParser', originalDomParser);
    }
    domEnv.cleanup();
  });

  it('renders the collapsed Links panel and reader menu jump button with exact deduplicated count, and omits both when no qualifying links exist', async () => {
    const reactive = createReactivePageProps(makeArticleData());
    mounted = mount(ArticlePage, {
      target: domEnv.container,
      props: reactive.props as never,
    });
    flushSync();
    await tick();

    const panel = domEnv.container.querySelector('[data-reader-links-panel]');
    expect(panel).not.toBeNull();
    expect(panel!.hasAttribute('data-no-reader-swipe')).toBe(true);
    expect(panel!.hasAttribute('data-tts-ignore')).toBe(true);

    const toggle = domEnv.container.querySelector<HTMLButtonElement>(
      '[data-reader-links-toggle]',
    );
    expect(toggle).not.toBeNull();
    expect(toggle!.getAttribute('aria-expanded')).toBe('false');
    expect(
      domEnv.container
        .querySelector('[data-reader-links-count]')
        ?.textContent?.trim(),
    ).toBe('3');
    expect(domEnv.container.querySelector('#reader-links-list')).toBeNull();

    const jumpBtn = domEnv.container.querySelector<HTMLButtonElement>(
      '[data-reader-links-jump]',
    );
    expect(jumpBtn).not.toBeNull();
    expect(jumpBtn!.textContent?.trim()).toBe('Links (3)');
    expect(jumpBtn!.getAttribute('aria-label')).toBe(
      'Links (3) — jump to article links',
    );

    // Clicking the reader menu jump button expands the panel
    jumpBtn!.click();
    flushSync();
    await tick();

    expect(toggle!.getAttribute('aria-expanded')).toBe('true');
    const rows = domEnv.container.querySelectorAll('[data-reader-link-row]');
    expect(rows.length).toBe(3);

    const labels = Array.from(rows).map((row) =>
      row.querySelector('[data-reader-link-external]')?.textContent?.trim(),
    );
    const hosts = Array.from(rows).map((row) =>
      row.querySelector('[data-reader-link-host]')?.textContent?.trim(),
    );
    const hrefs = Array.from(rows).map((row) =>
      row.querySelector('[data-reader-link-external]')?.getAttribute('href'),
    );

    expect(labels).toEqual([
      'Alpha Deep Dive',
      'beta.example/guide',
      'Gamma Report',
    ]);
    expect(hosts).toEqual(['alpha.example', 'beta.example', 'gamma.example']);
    expect(hrefs).toEqual([
      'https://alpha.example/post?id=1',
      'https://www.beta.example/guide/',
      'https://gamma.example/report',
    ]);

    // Switching to an article with zero qualifying external links omits both controls
    reactive.setData(
      makeArticleData({
        id: 'art-links-empty',
        content:
          '<p>Only <a href="#local">local</a> and <a href="mailto:test@example.com">mail</a>.</p>',
      }),
    );
    flushSync();
    await tick();

    expect(
      domEnv.container.querySelector('[data-reader-links-panel]'),
    ).toBeNull();
    expect(
      domEnv.container.querySelector('[data-reader-links-jump]'),
    ).toBeNull();
  });

  it('saves links via POST /api/articles/save-url with inline Saved, Already saved, offline cache sync, and resets on navigation', async () => {
    let resolveFirstSave: ((value: Response) => void) | null = null;
    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url === '/api/articles/save-url') {
          const parsed = JSON.parse(String(init?.body ?? '{}')) as {
            url?: string;
          };
          if (parsed.url === 'https://alpha.example/post?id=1') {
            return await new Promise<Response>((resolve) => {
              resolveFirstSave = resolve;
            });
          }
          if (parsed.url === 'https://www.beta.example/guide/') {
            return new Response(
              JSON.stringify({
                article: makeSavedArticlePayload({
                  id: 'saved-page-2',
                  url: 'https://www.beta.example/guide/',
                  title: 'Beta Guide',
                }),
                alreadyExisted: true,
                serverRevision: 77,
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            );
          }
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    );
    vi.stubGlobal('fetch', fetchMock);

    const changedEvents: Event[] = [];
    const onChanged = (event: Event) => changedEvents.push(event);
    window.addEventListener(OFFLINE_ARTICLES_CHANGED_EVENT, onChanged);

    try {
      const reactive = createReactivePageProps(makeArticleData());
      mounted = mount(ArticlePage, {
        target: domEnv.container,
        props: reactive.props as never,
      });
      flushSync();
      await tick();

      domEnv.container
        .querySelector<HTMLButtonElement>('[data-reader-links-toggle]')!
        .click();
      flushSync();
      await tick();

      const rows = domEnv.container.querySelectorAll('[data-reader-link-row]');
      const firstSaveBtn = rows[0]!.querySelector<HTMLButtonElement>(
        '[data-reader-link-save]',
      )!;
      firstSaveBtn.click();
      flushSync();
      await tick();

      // In-flight saving state
      expect(firstSaveBtn.textContent?.trim()).toBe('Saving...');
      expect(firstSaveBtn.getAttribute('aria-disabled')).toBe('true');
      expect(firstSaveBtn.disabled).toBe(false);

      // Resolve HTTP 201 created
      resolveFirstSave!(
        new Response(
          JSON.stringify({
            article: makeSavedArticlePayload(),
            alreadyExisted: false,
            serverRevision: 55,
          }),
          { status: 201, headers: { 'Content-Type': 'application/json' } },
        ),
      );
      await tick();
      await new Promise((resolve) => setTimeout(resolve, 0));
      flushSync();

      const firstStatus = rows[0]!.querySelector('[data-reader-link-status]');
      expect(firstStatus?.getAttribute('data-reader-link-status')).toBe(
        'saved',
      );
      expect(firstStatus?.textContent?.trim()).toBe('Saved');
      expect(
        rows[0]!
          .querySelector('[data-reader-link-open-saved]')
          ?.getAttribute('href'),
      ).toBe('/articles/saved-page-1');

      expect(offlineMocks.recordSettledOnlineSave).toHaveBeenCalledWith(
        'admin',
        'saved-page-1',
        55,
      );
      expect(offlineMocks.cacheArticles).toHaveBeenCalledWith(
        'admin',
        expect.arrayContaining([
          expect.objectContaining({
            id: 'saved-page-1',
            saved: true,
          }),
        ]),
      );
      expect(changedEvents).toHaveLength(1);

      // Save second link -> HTTP 200 alreadyExisted: true
      const secondSaveBtn = rows[1]!.querySelector<HTMLButtonElement>(
        '[data-reader-link-save]',
      )!;
      secondSaveBtn.click();
      await tick();
      await new Promise((resolve) => setTimeout(resolve, 0));
      flushSync();

      const secondStatus = rows[1]!.querySelector('[data-reader-link-status]');
      expect(secondStatus?.getAttribute('data-reader-link-status')).toBe(
        'duplicate',
      );
      expect(secondStatus?.textContent?.trim()).toBe('Already saved');
      expect(
        rows[1]!
          .querySelector('[data-reader-link-open-saved]')
          ?.getAttribute('href'),
      ).toBe('/articles/saved-page-2');
      expect(offlineMocks.recordSettledOnlineSave).toHaveBeenCalledWith(
        'admin',
        'saved-page-2',
        77,
      );
      expect(changedEvents).toHaveLength(2);

      // Navigate to a different article -> panel collapses and save state resets
      reactive.setData(
        makeArticleData({
          id: 'art-links-2',
          content:
            '<p>Fresh link <a href="https://alpha.example/post?id=1">Alpha again</a>.</p>',
        }),
      );
      flushSync();
      await tick();

      const toggleAfterNav = domEnv.container.querySelector<HTMLButtonElement>(
        '[data-reader-links-toggle]',
      );
      expect(toggleAfterNav?.getAttribute('aria-expanded')).toBe('false');
      toggleAfterNav!.click();
      flushSync();
      await tick();

      const resetRow = domEnv.container.querySelector(
        '[data-reader-link-row]',
      )!;
      expect(resetRow.querySelector('[data-reader-link-status]')).toBeNull();
      expect(
        resetRow.querySelector('[data-reader-link-save]')?.textContent?.trim(),
      ).toBe('Save page');
    } finally {
      window.removeEventListener(OFFLINE_ARTICLES_CHANGED_EVENT, onChanged);
    }
  });

  it('handles 4xx/5xx/401/network errors per row without breaking other rows and allows retry', async () => {
    let gammaAttempt = 0;
    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url === '/api/articles/save-url') {
          const parsed = JSON.parse(String(init?.body ?? '{}')) as {
            url?: string;
          };
          if (parsed.url === 'https://alpha.example/post?id=1') {
            return new Response(
              JSON.stringify({ error: 'Host blocked extraction' }),
              { status: 422, headers: { 'Content-Type': 'application/json' } },
            );
          }
          if (parsed.url === 'https://www.beta.example/guide/') {
            return new Response(JSON.stringify({ error: 'Unauthorized' }), {
              status: 401,
              headers: { 'Content-Type': 'application/json' },
            });
          }
          if (parsed.url === 'https://gamma.example/report') {
            gammaAttempt += 1;
            if (gammaAttempt === 1) {
              throw new TypeError('Failed to fetch');
            }
            return new Response(
              JSON.stringify({
                article: makeSavedArticlePayload({
                  id: 'saved-gamma',
                  url: 'https://gamma.example/report',
                  title: 'Gamma Report',
                }),
                alreadyExisted: false,
              }),
              { status: 201, headers: { 'Content-Type': 'application/json' } },
            );
          }
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    );
    vi.stubGlobal('fetch', fetchMock);

    mounted = mount(ArticlePage, {
      target: domEnv.container,
      props: { data: makeArticleData() as never },
    });
    flushSync();
    await tick();

    domEnv.container
      .querySelector<HTMLButtonElement>('[data-reader-links-toggle]')!
      .click();
    flushSync();
    await tick();

    const rows = domEnv.container.querySelectorAll('[data-reader-link-row]');

    // Row 0: 422 server error
    rows[0]!
      .querySelector<HTMLButtonElement>('[data-reader-link-save]')!
      .click();
    await tick();
    await new Promise((resolve) => setTimeout(resolve, 0));
    flushSync();

    expect(
      rows[0]!.querySelector('[data-reader-link-error]')?.textContent?.trim(),
    ).toBe('Host blocked extraction');
    expect(rows[1]!.querySelector('[data-reader-link-error]')).toBeNull();

    // Row 1: 401 marks session expired
    rows[1]!
      .querySelector<HTMLButtonElement>('[data-reader-link-save]')!
      .click();
    await tick();
    await new Promise((resolve) => setTimeout(resolve, 0));
    flushSync();

    expect(isSessionExpired()).toBe(true);
    expect(
      rows[1]!.querySelector('[data-reader-link-error]')?.textContent?.trim(),
    ).toContain('Session expired');

    // Row 2: network failure, then retry succeeds and clears session expired
    rows[2]!
      .querySelector<HTMLButtonElement>('[data-reader-link-save]')!
      .click();
    await tick();
    await new Promise((resolve) => setTimeout(resolve, 0));
    flushSync();

    expect(
      rows[2]!.querySelector('[data-reader-link-error]')?.textContent?.trim(),
    ).toContain('Network error');

    rows[2]!
      .querySelector<HTMLButtonElement>('[data-reader-link-save]')!
      .click();
    await tick();
    await new Promise((resolve) => setTimeout(resolve, 0));
    flushSync();

    expect(isSessionExpired()).toBe(false);
    expect(
      rows[2]!.querySelector('[data-reader-link-status]')?.textContent?.trim(),
    ).toBe('Saved');
    expect(rows[2]!.querySelector('[data-reader-link-error]')).toBeNull();
  });

  it('blocks save requests immediately with an inline message when offline', async () => {
    const fetchMock = vi.fn(
      async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('navigator', {
      ...domEnv.window.navigator,
      onLine: false,
    });

    mounted = mount(ArticlePage, {
      target: domEnv.container,
      props: { data: makeArticleData({}, { isOffline: true }) as never },
    });
    flushSync();
    await tick();

    domEnv.container
      .querySelector<HTMLButtonElement>('[data-reader-links-toggle]')!
      .click();
    flushSync();
    await tick();

    fetchMock.mockClear();
    const firstRow = domEnv.container.querySelector('[data-reader-link-row]')!;
    firstRow
      .querySelector<HTMLButtonElement>('[data-reader-link-save]')!
      .click();
    flushSync();
    await tick();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(
      firstRow.querySelector('[data-reader-link-error]')?.textContent?.trim(),
    ).toBe('Saving a web page requires an internet connection.');
  });

  it('keeps focus on the row, marks the current article saved, and refreshes counts', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async (input: RequestInfo | URL) =>
          new Response(
            JSON.stringify(
              String(input) === '/api/articles/save-url'
                ? {
                    article: makeSavedArticlePayload({ id: 'art-links-1' }),
                    alreadyExisted: true,
                  }
                : { ok: true },
            ),
            { status: 200 },
          ),
      ),
    );
    mounted = mount(ArticlePage, {
      target: domEnv.container,
      props: { data: makeArticleData() as never },
    });
    flushSync();
    domEnv.container
      .querySelector<HTMLButtonElement>('[data-reader-links-toggle]')!
      .click();
    flushSync();
    await tick();
    navMocks.invalidate.mockClear();

    const row = domEnv.container.querySelector('[data-reader-link-row]')!;
    const button = row.querySelector<HTMLButtonElement>(
      '[data-reader-link-save]',
    )!;
    // linkedom does not track focus.
    Object.defineProperty(document, 'activeElement', {
      configurable: true,
      get: () => button,
    });
    const focus = vi.spyOn(
      domEnv.window.HTMLElement.prototype as unknown as { focus: () => void },
      'focus',
    );

    button.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await tick();
    flushSync();

    expect(focus.mock.contexts).toContain(
      row.querySelector('[data-reader-link-open-saved]'),
    );
    expect(navMocks.invalidate).toHaveBeenCalledWith('app:reader-counts');
    expect(
      domEnv.container
        .querySelector('[aria-label="Save article"]')
        ?.getAttribute('aria-pressed'),
    ).toBe('true');
    focus.mockRestore();
  });
});
