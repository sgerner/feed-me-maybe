import {
  createRawSnippet,
  flushSync,
  getContext,
  mount,
  tick,
  unmount,
} from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  LEGACY_READER_SCALE_STORAGE_KEY,
  READER_TYPOGRAPHY_CHANGED_EVENT,
  READER_TYPOGRAPHY_STORAGE_KEY,
  resolveReaderTypographyCssVars,
  writeReaderTypography,
} from '#lib/reader-typography.ts';
import { setupDomTestEnv, type DomTestEnv } from '#lib/test-utils/dom.ts';

const navMocks = vi.hoisted(() => ({
  afterNavigate: vi.fn(),
  beforeNavigate: vi.fn(),
  goto: vi.fn(async () => undefined),
  invalidate: vi.fn(async () => undefined),
  refreshAll: vi.fn(async () => undefined),
}));

const offlineMocks = vi.hoisted(() => ({
  activateOfflineUser: vi.fn(async () => 'admin'),
  applyMutationToArticle: vi.fn((a) => a),
  OFFLINE_OUTBOX_CHANGE_EVENT: 'feed-me-maybe:outbox-changed',
  OFFLINE_PRIVATE_DATA_CLEARED_EVENT: 'feed-me-maybe:private-data-cleared',
  dismissBlockedOfflineMutations: vi.fn(async () => ({
    dismissed: 0,
    remaining: 0,
    refreshed: false,
  })),
  clearOfflinePrivateData: vi.fn(async () => undefined),
  clearPrivateCacheStorage: vi.fn(async () => undefined),
  clearReaderWebStorage: vi.fn(() => undefined),
  enqueueOfflineMutation: vi.fn(async () => undefined),
  getOfflineMutations: vi.fn(async () => []),
  getOfflineSyncStatus: vi.fn(async () => ({
    pendingCount: 0,
    state: 'idle' as const,
    needsSignIn: false,
    lastSyncedAt: null as number | null,
    nextAttemptAt: null as number | null,
    lastError: null as string | null,
  })),
  getCachedArticles: vi.fn(async () => [] as Array<Record<string, unknown>>),
  installOfflineSync: vi.fn(() => () => undefined),
  replayOfflineMutations: vi.fn(async () => ({
    state: 'idle' as const,
    synced: 0,
    retried: 0,
    blocked: 0,
    conflicts: 0,
    remaining: 0,
    nextAttemptAt: null,
    lastError: null,
  })),
  retryBlockedOfflineMutations: vi.fn(async () => ({
    state: 'idle' as const,
    remaining: 0,
    retried: 0,
    blocked: 0,
    conflicts: 0,
    synced: 0,
    nextAttemptAt: null,
    lastError: null,
  })),
  reconcileCachedFeed: vi.fn(async () => undefined),
}));

const pageState = vi.hoisted(() => ({
  page: {
    url: new URL('http://localhost/articles/art-typo-1'),
    params: { id: 'art-typo-1' },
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
vi.mock('$app/forms', () => ({
  enhance: () => ({ destroy() {} }),
}));
vi.mock('#lib/feeds.ts', () => ({
  syncFeeds: vi.fn(async () => undefined),
  importOpmlWithToasts: vi.fn(async () => null),
}));
vi.mock('#lib/offline/index.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('#lib/offline/index.ts')>();
  return {
    ...actual,
    ...offlineMocks,
  };
});
vi.mock('#lib/components/PWABanner.svelte', () => ({
  default: () => ({}),
}));
vi.mock('#lib/components/QuickJumpModal.svelte', () => ({
  default: () => ({}),
}));
vi.mock('#lib/components/KeyboardShortcuts.svelte', () => ({
  default: () => ({}),
}));
vi.mock('#lib/components/AddFeedModal.svelte', () => ({
  default: () => ({}),
}));

import Layout from '../../+layout.svelte';
import ArticlePage from './+page.svelte';

function makeArticleData(overrides: Record<string, unknown> = {}) {
  return {
    article: {
      id: 'art-typo-1',
      url: 'https://example.com/long-read',
      title: 'Long-Form Essay on Typography',
      author: 'Jane Reader',
      feed_title: 'Design Notes',
      image_url: null,
      content:
        '<p>First long-form paragraph for testing typography settings.</p><p>Second paragraph with <code>inlineCode()</code> and <a href="https://example.com/link">a link</a>.</p>',
      saved: false,
      read: false,
      thumbs_up: false,
      thumbs_down: false,
      hidden: false,
      explicitly_hidden: false,
      ...overrides,
    },
    neighbors: { previous: null, next: null },
  };
}

describe('Reader typography and width controls (DOM)', () => {
  let domEnv: DomTestEnv;
  let storage: Storage;
  let mounted: Record<string, unknown> | null = null;

  beforeEach(() => {
    domEnv = setupDomTestEnv();
    pageState.page.url = new URL('http://localhost/articles/art-typo-1');

    const map = new Map<string, string>();
    storage = {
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
    vi.stubGlobal('localStorage', storage);

    const htmlProto = globalThis.HTMLElement.prototype as unknown as {
      scrollIntoView?: () => void;
    };
    if (typeof htmlProto.scrollIntoView !== 'function') {
      htmlProto.scrollIntoView = vi.fn();
    }

    const dialogProto = (globalThis.HTMLDialogElement ?? globalThis.HTMLElement)
      .prototype as unknown as {
      showModal?: () => void;
      close?: () => void;
      open?: boolean;
    };
    if (typeof dialogProto.showModal !== 'function') {
      dialogProto.showModal = function (this: HTMLElement) {
        this.setAttribute('open', '');
      };
    }
    if (typeof dialogProto.close !== 'function') {
      dialogProto.close = function (this: HTMLElement) {
        this.removeAttribute('open');
        this.dispatchEvent(new domEnv.window.Event('close'));
      };
    }
    if (!Object.getOwnPropertyDescriptor(dialogProto, 'open')) {
      Object.defineProperty(dialogProto, 'open', {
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
    }
  });

  afterEach(async () => {
    if (mounted) {
      await unmount(mounted);
      mounted = null;
    }
    vi.unstubAllGlobals();
    domEnv.cleanup();
    vi.clearAllMocks();
  });

  it('exposes font size, typeface, line spacing, column width, and reset in #reader-more-actions and persists across reloads', async () => {
    // Seed legacy scale key to verify migration on mount
    storage.setItem(LEGACY_READER_SCALE_STORAGE_KEY, '1.15');

    mounted = mount(ArticlePage, {
      target: domEnv.container,
      props: { data: makeArticleData() } as never,
    });
    flushSync();
    await tick();

    const panel = domEnv.container.querySelector<HTMLElement>(
      '#reader-article-panel',
    )!;
    const wrapper = domEnv.container.querySelector<HTMLElement>(
      '[style*="--reader-max-width"]',
    )!;
    expect(panel).not.toBeNull();
    expect(wrapper).not.toBeNull();

    // Migrated legacy scale applied immediately
    expect(panel.getAttribute('style')).toContain('--reader-font-scale: 1.15');
    expect(wrapper.getAttribute('style')).toContain(
      '--reader-max-width: 56rem',
    );

    const moreMenu = domEnv.container.querySelector<HTMLElement>(
      '#reader-more-actions',
    )!;
    expect(
      moreMenu
        .querySelector('[data-reader-font-scale-value]')
        ?.textContent?.trim(),
    ).toBe('115%');

    // Tap Serif, Relaxed, Narrow, and Increase text size
    const findPresetButton = (groupLabel: string, text: string) =>
      Array.from(
        moreMenu.querySelectorAll<HTMLButtonElement>(
          `[role="group"][aria-label="${groupLabel}"] button`,
        ),
      ).find((btn) => btn.textContent?.trim() === text)!;

    const serifBtn = findPresetButton('Typeface', 'Serif');
    const relaxedBtn = findPresetButton('Line spacing', 'Relaxed');
    const narrowBtn = findPresetButton('Column width', 'Narrow');
    const increaseBtn = moreMenu.querySelector<HTMLButtonElement>(
      'button[aria-label="Increase text size"]',
    )!;

    serifBtn.click();
    relaxedBtn.click();
    narrowBtn.click();
    increaseBtn.click();
    flushSync();

    const expectedVars = resolveReaderTypographyCssVars({
      fontScale: 1.2,
      fontFamily: 'serif',
      lineSpacing: 'relaxed',
      columnWidth: 'narrow',
      surfaceTheme: 'dark',
      hideImages: false,
    });

    expect(serifBtn.getAttribute('aria-pressed')).toBe('true');
    expect(relaxedBtn.getAttribute('aria-pressed')).toBe('true');
    expect(narrowBtn.getAttribute('aria-pressed')).toBe('true');
    expect(panel.getAttribute('style')).toContain(
      `--reader-font-scale: ${expectedVars['--reader-font-scale']}`,
    );
    expect(panel.getAttribute('style')).toContain(
      `--reader-font-family: ${expectedVars['--reader-font-family']}`,
    );
    expect(panel.getAttribute('style')).toContain(
      `--reader-line-height: ${expectedVars['--reader-line-height']}`,
    );
    expect(wrapper.getAttribute('style')).toContain(
      `--reader-max-width: ${expectedVars['--reader-max-width']}`,
    );

    // Persisted in both structured and legacy keys
    expect(storage.getItem(LEGACY_READER_SCALE_STORAGE_KEY)).toBe('1.2');
    expect(
      JSON.parse(storage.getItem(READER_TYPOGRAPHY_STORAGE_KEY) ?? '{}'),
    ).toEqual({
      fontScale: 1.2,
      fontFamily: 'serif',
      lineSpacing: 'relaxed',
      columnWidth: 'narrow',
      surfaceTheme: 'dark',
      hideImages: false,
    });

    // Remount simulates page reload -> settings persist
    await unmount(mounted);
    mounted = mount(ArticlePage, {
      target: domEnv.container,
      props: { data: makeArticleData() } as never,
    });
    flushSync();
    await tick();

    const reloadedPanel = domEnv.container.querySelector<HTMLElement>(
      '#reader-article-panel',
    )!;
    const reloadedWrapper = domEnv.container.querySelector<HTMLElement>(
      '[style*="--reader-max-width"]',
    )!;
    expect(reloadedPanel.getAttribute('style')).toContain(
      `--reader-font-family: ${expectedVars['--reader-font-family']}`,
    );
    expect(reloadedPanel.getAttribute('style')).toContain(
      `--reader-line-height: ${expectedVars['--reader-line-height']}`,
    );
    expect(reloadedWrapper.getAttribute('style')).toContain(
      '--reader-max-width: 40rem',
    );

    // Reset restores defaults
    const resetBtn = domEnv.container.querySelector<HTMLButtonElement>(
      '#reader-more-actions button[aria-label="Reset typography"]',
    )!;
    expect(resetBtn.getAttribute('aria-disabled')).toBe('false');
    resetBtn.click();
    flushSync();

    expect(resetBtn.getAttribute('aria-disabled')).toBe('true');
    expect(reloadedPanel.getAttribute('style')).toContain(
      '--reader-font-scale: 1',
    );
    expect(reloadedPanel.getAttribute('style')).toContain(
      '--reader-line-height: 1.75',
    );
    expect(reloadedWrapper.getAttribute('style')).toContain(
      '--reader-max-width: 56rem',
    );
  });

  it('does not render typography controls or apply --reader-max-width in embedded iframe/proxy modes', async () => {
    pageState.page.url = new URL(
      'http://localhost/articles/art-typo-1?mode=iframe',
    );

    mounted = mount(ArticlePage, {
      target: domEnv.container,
      props: { data: makeArticleData() } as never,
    });
    flushSync();
    await tick();

    const embeddedWrapper = domEnv.container.querySelector<HTMLElement>(
      '[data-embedded-container]',
    )!;
    expect(embeddedWrapper).not.toBeNull();
    expect(embeddedWrapper.getAttribute('style')).toBeNull();
    expect(
      domEnv.container.querySelector(
        '#reader-more-actions [aria-label="Reading typography"]',
      ),
    ).toBeNull();
  });

  it('switches reading surface themes, updates aria-pressed, syncs across storage events, and resets to dark', async () => {
    mounted = mount(ArticlePage, {
      target: domEnv.container,
      props: { data: makeArticleData() } as never,
    });
    flushSync();
    await tick();

    const articleEl = domEnv.container.querySelector<HTMLElement>(
      'article.reader-article',
    )!;
    const moreMenu = domEnv.container.querySelector<HTMLElement>(
      '#reader-more-actions',
    )!;
    const themeGroup = moreMenu.querySelector<HTMLElement>(
      '[role="group"][aria-label="Reading theme"]',
    )!;
    expect(articleEl).not.toBeNull();
    expect(themeGroup).not.toBeNull();
    expect(articleEl.getAttribute('data-reader-surface-theme')).toBe('dark');

    const getThemeButton = (theme: string) =>
      themeGroup.querySelector<HTMLButtonElement>(
        `button[data-reader-theme-option="${theme}"]`,
      )!;

    const themes = ['light', 'sepia', 'high-contrast', 'dark'] as const;
    for (const theme of themes) {
      const btn = getThemeButton(theme);
      expect(btn).not.toBeNull();
      btn.click();
      flushSync();

      expect(articleEl.getAttribute('data-reader-surface-theme')).toBe(theme);
      for (const candidate of themes) {
        expect(getThemeButton(candidate).getAttribute('aria-pressed')).toBe(
          candidate === theme ? 'true' : 'false',
        );
      }
      expect(
        JSON.parse(storage.getItem(READER_TYPOGRAPHY_STORAGE_KEY) ?? '{}')
          .surfaceTheme,
      ).toBe(theme);
    }

    // Sync via storage event from another tab/surface
    storage.setItem(
      READER_TYPOGRAPHY_STORAGE_KEY,
      JSON.stringify({
        fontScale: 1,
        fontFamily: 'sans',
        lineSpacing: 'default',
        columnWidth: 'wide',
        surfaceTheme: 'sepia',
      }),
    );
    const storageEvent = new domEnv.window.Event('storage');
    Object.defineProperty(storageEvent, 'key', {
      value: READER_TYPOGRAPHY_STORAGE_KEY,
    });
    domEnv.window.dispatchEvent(storageEvent);
    flushSync();

    expect(articleEl.getAttribute('data-reader-surface-theme')).toBe('sepia');
    expect(getThemeButton('sepia').getAttribute('aria-pressed')).toBe('true');
    expect(getThemeButton('dark').getAttribute('aria-pressed')).toBe('false');

    // Sync via custom typography changed event
    storage.setItem(
      READER_TYPOGRAPHY_STORAGE_KEY,
      JSON.stringify({
        fontScale: 1,
        fontFamily: 'sans',
        lineSpacing: 'default',
        columnWidth: 'wide',
        surfaceTheme: 'light',
      }),
    );
    domEnv.window.dispatchEvent(
      new domEnv.window.Event(READER_TYPOGRAPHY_CHANGED_EVENT),
    );
    flushSync();

    expect(articleEl.getAttribute('data-reader-surface-theme')).toBe('light');
    expect(getThemeButton('light').getAttribute('aria-pressed')).toBe('true');

    // Reset typography restores surfaceTheme to dark
    const resetBtn = moreMenu.querySelector<HTMLButtonElement>(
      'button[aria-label="Reset typography"]',
    )!;
    expect(resetBtn.getAttribute('aria-disabled')).toBe('false');
    resetBtn.click();
    flushSync();

    expect(articleEl.getAttribute('data-reader-surface-theme')).toBe('dark');
    expect(getThemeButton('dark').getAttribute('aria-pressed')).toBe('true');
    expect(resetBtn.getAttribute('aria-disabled')).toBe('true');
  });

  it('applies saved typography CSS custom properties to the offline cached reader .prose-glass container', async () => {
    writeReaderTypography({
      fontScale: 1.25,
      fontFamily: 'mono',
      lineSpacing: 'relaxed',
      columnWidth: 'narrow',
      surfaceTheme: 'sepia',
    });
    const expectedVars = resolveReaderTypographyCssVars({
      fontScale: 1.25,
      fontFamily: 'mono',
      lineSpacing: 'relaxed',
      columnWidth: 'narrow',
      surfaceTheme: 'sepia',
      hideImages: false,
    });

    const cachedArticle = {
      id: 'offline-typo-1',
      url: 'https://example.com/offline-typo',
      title: 'Offline Cached Essay',
      author: 'Offline Author',
      feed_title: 'Offline Feed',
      content: '<p>Offline cached body paragraph.</p>',
      saved: true,
      read: false,
      hidden: false,
    };
    offlineMocks.getCachedArticles.mockResolvedValue([cachedArticle]);

    let openCachedArticleFn:
      | ((
          article: Record<string, unknown>,
          options?: { origin?: string | null },
        ) => Promise<void>)
      | undefined;

    const children = createRawSnippet(() => {
      openCachedArticleFn = getContext('openCachedArticle');
      return {
        render: () => '<section id="offline-host">Offline Host</section>',
      };
    });

    mounted = mount(Layout, {
      target: domEnv.container,
      props: {
        data: pageState.page.data as never,
        children,
      },
    });
    flushSync();
    await tick();

    expect(openCachedArticleFn).toBeTypeOf('function');
    await openCachedArticleFn!(cachedArticle, { origin: '/saved' });
    flushSync();
    await tick();

    const cachedProse = domEnv.container.querySelector<HTMLElement>(
      'dialog[aria-labelledby="offline-article-title"] .prose-glass',
    )!;
    expect(cachedProse).not.toBeNull();
    expect(cachedProse.getAttribute('data-reader-surface-theme')).toBe('sepia');
    const styleAttr = cachedProse.getAttribute('style') ?? '';
    expect(styleAttr).toContain(
      `--reader-font-scale: ${expectedVars['--reader-font-scale']}`,
    );
    expect(styleAttr).toContain(
      `--reader-font-family: ${expectedVars['--reader-font-family']}`,
    );
    expect(styleAttr).toContain(
      `--reader-line-height: ${expectedVars['--reader-line-height']}`,
    );
  });

  it('toggles Hide images, suppresses the hero banner, collapses inline images to data-tts-ignore placeholders, reveals one image at a time, and keeps lightbox working', async () => {
    const richArticle = makeArticleData({
      image_url: 'https://example.com/hero.jpg',
      content:
        '<p>Opening paragraph.</p>' +
        '<figure><img src="https://example.com/chart.png" alt="Quarterly revenue chart" title="Revenue breakdown" /><figcaption>Quarterly revenue chart</figcaption></figure>' +
        '<p><picture><source srcset="https://example.com/photo-2x.webp" type="image/webp" /><img src="https://example.com/photo.jpg" title="Editorial studio photo" /></picture></p>' +
        '<p><a href="https://example.com/linked-full.jpg"><img src="https://example.com/linked-thumb.jpg" alt="Linked thumbnail" /></a></p>',
    });

    mounted = mount(ArticlePage, {
      target: domEnv.container,
      props: { data: richArticle } as never,
    });
    flushSync();
    await tick();

    const moreMenu = domEnv.container.querySelector<HTMLElement>(
      '#reader-more-actions',
    )!;
    const hideImagesToggle = moreMenu.querySelector<HTMLButtonElement>(
      'button[data-reader-hide-images-toggle]',
    )!;
    const panel = domEnv.container.querySelector<HTMLElement>(
      '#reader-article-panel',
    )!;

    expect(hideImagesToggle).not.toBeNull();
    expect(hideImagesToggle.getAttribute('aria-pressed')).toBe('false');
    expect(
      domEnv.container.querySelector('button[aria-label="Open article image"]'),
    ).not.toBeNull();
    expect(panel.querySelectorAll('img').length).toBe(3);
    expect(
      panel.querySelectorAll('[data-reader-image-placeholder="true"]').length,
    ).toBe(0);

    // Enable Hide images
    hideImagesToggle.click();
    flushSync();
    await tick();

    expect(hideImagesToggle.getAttribute('aria-pressed')).toBe('true');
    expect(
      JSON.parse(storage.getItem(READER_TYPOGRAPHY_STORAGE_KEY) ?? '{}')
        .hideImages,
    ).toBe(true);
    // Hero banner is suppressed
    expect(
      domEnv.container.querySelector('button[aria-label="Open article image"]'),
    ).toBeNull();
    // All inline images are collapsed into placeholders with data-tts-ignore and alt/title captions
    expect(panel.querySelectorAll('img').length).toBe(0);
    const placeholders = Array.from(
      panel.querySelectorAll<HTMLButtonElement>(
        'button[data-reader-image-placeholder="true"]',
      ),
    );
    expect(placeholders).toHaveLength(3);
    for (const placeholder of placeholders) {
      expect(placeholder.hasAttribute('data-tts-ignore')).toBe(true);
      expect(placeholder.textContent).toContain('Show image');
    }
    expect(placeholders[0].textContent).toContain('Quarterly revenue chart');
    expect(placeholders[1].textContent).toContain('Editorial studio photo');
    expect(placeholders[2].textContent).toContain('Linked thumbnail');

    // Click the first placeholder to reveal only that image without turning off hideImages
    placeholders[0].click();
    flushSync();
    await tick();

    expect(hideImagesToggle.getAttribute('aria-pressed')).toBe('true');
    expect(
      JSON.parse(storage.getItem(READER_TYPOGRAPHY_STORAGE_KEY) ?? '{}')
        .hideImages,
    ).toBe(true);
    expect(
      panel.querySelectorAll('button[data-reader-image-placeholder="true"]')
        .length,
    ).toBe(2);
    const revealedImages = panel.querySelectorAll('img');
    expect(revealedImages).toHaveLength(1);
    expect(revealedImages[0].getAttribute('src')).toBe(
      'https://example.com/chart.png',
    );
    // Title caption stays active on the revealed image (and does not duplicate figcaption)
    const titleCaptions = panel.querySelectorAll(
      '[data-image-title-caption="true"]',
    );
    expect(titleCaptions).toHaveLength(1);
    expect(titleCaptions[0].textContent).toBe('Revenue breakdown');

    // Lightbox zoom wrapper works on the revealed image
    const enlargeBtn = panel.querySelector<HTMLButtonElement>(
      'button[aria-label="Enlarge image: Quarterly revenue chart"]',
    )!;
    expect(enlargeBtn).not.toBeNull();
    enlargeBtn.click();
    flushSync();
    await tick();

    const lightboxDialog = domEnv.container.querySelector<HTMLElement>(
      '[role="dialog"][aria-label*="Image viewer"], [role="dialog"][aria-modal="true"]',
    );
    expect(lightboxDialog).not.toBeNull();
    expect(
      lightboxDialog?.querySelector('img[src="https://example.com/chart.png"]'),
    ).not.toBeNull();

    // Toggling Hide images off restores all images and hero banner; re-enabling resets revealed state
    hideImagesToggle.click();
    flushSync();
    await tick();

    expect(hideImagesToggle.getAttribute('aria-pressed')).toBe('false');
    expect(
      domEnv.container.querySelector('button[aria-label="Open article image"]'),
    ).not.toBeNull();
    expect(panel.querySelectorAll('img').length).toBe(3);
    expect(
      panel.querySelectorAll('[data-reader-image-placeholder="true"]').length,
    ).toBe(0);

    hideImagesToggle.click();
    flushSync();
    await tick();

    expect(panel.querySelectorAll('img').length).toBe(0);
    expect(
      panel.querySelectorAll('[data-reader-image-placeholder="true"]').length,
    ).toBe(3);
  });
});
