import { parseHTML } from 'linkedom';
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
      paragraphFocus: false,
      progressIndicator: 'time-left',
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
      paragraphFocus: false,
      progressIndicator: 'time-left',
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
      paragraphFocus: false,
      progressIndicator: 'time-left',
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

  it('toggles Hide images non-destructively, renders hero and inline data-tts-ignore placeholders, keeps DOM wrappers connected, moves focus on reveal, and keeps lightbox working', async () => {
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
    expect(panel.getAttribute('data-hide-images')).toBeNull();
    expect(
      domEnv.container.querySelector('button[aria-label="Open article image"]'),
    ).not.toBeNull();
    expect(panel.querySelectorAll('img').length).toBe(3);
    expect(
      panel.querySelectorAll('[data-reader-image-placeholder="true"]').length,
    ).toBe(0);

    const figureNode = panel.querySelector('figure')!;
    const figcaptionNode = panel.querySelector('figcaption')!;
    const linkedAnchorNode = panel.querySelector<HTMLAnchorElement>(
      'a[href="https://example.com/linked-full.jpg"]',
    )!;
    expect(figureNode).not.toBeNull();
    expect(figcaptionNode).not.toBeNull();
    expect(linkedAnchorNode).not.toBeNull();

    // Enable Hide images
    hideImagesToggle.click();
    flushSync();
    await tick();

    expect(hideImagesToggle.getAttribute('aria-pressed')).toBe('true');
    expect(panel.getAttribute('data-hide-images')).toBe('true');
    expect(
      JSON.parse(storage.getItem(READER_TYPOGRAPHY_STORAGE_KEY) ?? '{}')
        .hideImages,
    ).toBe(true);
    // Hero banner renders a Show image placeholder without setting hero img src
    expect(
      domEnv.container.querySelector('button[aria-label="Open article image"]'),
    ).toBeNull();
    const heroPlaceholder = domEnv.container.querySelector<HTMLButtonElement>(
      'button[data-reader-hero-placeholder="true"]',
    );
    expect(heroPlaceholder).not.toBeNull();
    expect(heroPlaceholder?.hasAttribute('data-tts-ignore')).toBe(true);
    expect(heroPlaceholder?.textContent).toContain('Show image');

    // Wrapper nodes remain permanently connected in the DOM
    expect(figureNode.isConnected).toBe(true);
    expect(figcaptionNode.isConnected).toBe(true);
    expect(linkedAnchorNode.isConnected).toBe(true);

    // Inline <img> elements stay in DOM with deferred sources (no live src/srcset)
    const deferredImages = Array.from(panel.querySelectorAll('img'));
    expect(deferredImages).toHaveLength(3);
    for (const img of deferredImages) {
      expect(img.hasAttribute('src')).toBe(false);
      expect(img.hasAttribute('data-deferred-src')).toBe(true);
      expect(img.getAttribute('data-image-revealed')).toBeNull();
    }
    const deferredSource = panel.querySelector('picture source')!;
    expect(deferredSource.hasAttribute('srcset')).toBe(false);
    expect(deferredSource.getAttribute('data-deferred-srcset')).toBe(
      'https://example.com/photo-2x.webp',
    );

    const placeholders = Array.from(
      panel.querySelectorAll<HTMLButtonElement>(
        'button[data-reader-image-placeholder="true"]',
      ),
    );
    expect(placeholders).toHaveLength(3);
    for (const placeholder of placeholders) {
      expect(placeholder.hasAttribute('data-tts-ignore')).toBe(true);
      expect(placeholder.textContent).toContain('Show image');
      // Never nested inside an anchor
      expect(placeholder.closest('a[href]')).toBeNull();
    }
    expect(placeholders[0].textContent).toContain('Quarterly revenue chart');
    expect(placeholders[1].textContent).toContain('Editorial studio photo');
    expect(placeholders[2].textContent).toContain('Linked thumbnail');

    // Activate the first placeholder to reveal only that image and move focus to its lightbox button
    placeholders[0].focus();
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
    const revealedImages = panel.querySelectorAll(
      'img[data-image-revealed="true"]',
    );
    expect(revealedImages).toHaveLength(1);
    expect(revealedImages[0].getAttribute('src')).toBe(
      'https://example.com/chart.png',
    );
    expect(revealedImages[0].hasAttribute('data-deferred-src')).toBe(false);
    // Title caption stays active on the revealed image (and does not duplicate figcaption)
    const titleCaptions = panel.querySelectorAll(
      '[data-image-title-caption="true"]',
    );
    expect(titleCaptions).toHaveLength(1);
    expect(titleCaptions[0].textContent).toBe('Revenue breakdown');

    // Focus moved cleanly from placeholder to the revealed lightbox button
    const enlargeBtn = panel.querySelector<HTMLButtonElement>(
      'button[aria-label="Enlarge image: Quarterly revenue chart"]',
    )!;
    expect(enlargeBtn).not.toBeNull();
    expect(document.activeElement).toBe(enlargeBtn);

    // Lightbox zoom wrapper works on the revealed image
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

    // Activate the linked-image placeholder and verify focus moves to parent <a href>
    const remainingPlaceholders = Array.from(
      panel.querySelectorAll<HTMLButtonElement>(
        'button[data-reader-image-placeholder="true"]',
      ),
    );
    const linkedPlaceholder = remainingPlaceholders.find((btn) =>
      btn.textContent?.includes('Linked thumbnail'),
    )!;
    expect(linkedPlaceholder).not.toBeNull();
    linkedPlaceholder.focus();
    linkedPlaceholder.click();
    flushSync();
    await tick();

    expect(document.activeElement).toBe(linkedAnchorNode);
    expect(linkedAnchorNode.querySelector('img')?.getAttribute('src')).toBe(
      'https://example.com/linked-thumb.jpg',
    );

    // Activate hero placeholder and verify focus moves to the revealed hero trigger
    heroPlaceholder!.focus();
    heroPlaceholder!.click();
    flushSync();
    await tick();

    const revealedHeroBtn = domEnv.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Open article image"]',
    );
    expect(revealedHeroBtn).not.toBeNull();
    expect(revealedHeroBtn?.querySelector('img')?.getAttribute('src')).toBe(
      'https://example.com/hero.jpg',
    );
    expect(document.activeElement).toBe(revealedHeroBtn);

    // Toggling Hide images off restores all images and hero banner; wrappers stay connected
    hideImagesToggle.click();
    flushSync();
    await tick();

    expect(hideImagesToggle.getAttribute('aria-pressed')).toBe('false');
    expect(panel.getAttribute('data-hide-images')).toBeNull();
    expect(figureNode.isConnected).toBe(true);
    expect(figcaptionNode.isConnected).toBe(true);
    expect(linkedAnchorNode.isConnected).toBe(true);
    expect(
      domEnv.container.querySelector('button[aria-label="Open article image"]'),
    ).not.toBeNull();
    expect(panel.querySelectorAll('img[src]').length).toBe(3);
    expect(panel.querySelectorAll('img[data-deferred-src]').length).toBe(0);
    expect(panel.querySelector('picture source')?.getAttribute('srcset')).toBe(
      'https://example.com/photo-2x.webp',
    );
    expect(
      panel.querySelectorAll('[data-reader-image-placeholder="true"]').length,
    ).toBe(0);

    // Re-enabling Hide images resets revealed state and re-defers all images without detaching wrappers
    hideImagesToggle.click();
    flushSync();
    await tick();

    expect(figureNode.isConnected).toBe(true);
    expect(figcaptionNode.isConnected).toBe(true);
    expect(linkedAnchorNode.isConnected).toBe(true);
    expect(panel.querySelectorAll('img[src]').length).toBe(0);
    expect(panel.querySelectorAll('img[data-deferred-src]').length).toBe(3);
    expect(
      panel.querySelectorAll('[data-reader-image-placeholder="true"]').length,
    ).toBe(3);
    expect(
      domEnv.container.querySelector(
        'button[data-reader-hero-placeholder="true"]',
      ),
    ).not.toBeNull();
  });

  it('defers hero and inline image sources at initial mount when hideImages is pre-enabled in storage', async () => {
    writeReaderTypography({ hideImages: true });

    const richArticle = makeArticleData({
      image_url: 'https://example.com/hero.jpg',
      content:
        '<p>Intro text.</p>' +
        '<figure><picture><source srcset="https://example.com/pic-2x.webp" type="image/webp" /><img src="https://example.com/pic.jpg" alt="Deferred pic" /></picture><figcaption>Caption highlight target</figcaption></figure>' +
        '<p><a href="https://example.com/ext-page"><img src="https://example.com/badge.png" alt="External badge" /></a></p>',
    });

    mounted = mount(ArticlePage, {
      target: domEnv.container,
      props: { data: richArticle } as never,
    });
    flushSync();
    await tick();

    const panel = domEnv.container.querySelector<HTMLElement>(
      '#reader-article-panel',
    )!;
    expect(panel.getAttribute('data-hide-images')).toBe('true');
    // Zero live src or srcset attributes on mount (inline or hero)
    expect(domEnv.container.querySelectorAll('img[src]').length).toBe(0);
    expect(domEnv.container.querySelectorAll('source[srcset]').length).toBe(0);
    expect(panel.querySelectorAll('img[data-deferred-src]').length).toBe(2);
    expect(panel.querySelectorAll('source[data-deferred-srcset]').length).toBe(
      1,
    );
    expect(
      domEnv.container.querySelector(
        'button[data-reader-hero-placeholder="true"]',
      ),
    ).not.toBeNull();
    // Wrapper nodes remain connected so captions and links stay available
    expect(panel.querySelector('figcaption')?.textContent).toBe(
      'Caption highlight target',
    );
    expect(
      panel.querySelector('a[href="https://example.com/ext-page"]'),
    ).not.toBeNull();
  });

  it('defers summary-only HTML images at initial mount when hideImages is pre-enabled and preserves live URLs on Markdown export', async () => {
    writeReaderTypography({ hideImages: true });
    const writeText = vi.fn(async () => undefined);
    const originalDomParser = globalThis.DOMParser;
    const originalNavigator = Object.getOwnPropertyDescriptor(
      globalThis,
      'navigator',
    );
    class LinkedomDOMParser {
      parseFromString(html: string): Document {
        return parseHTML(html).document as unknown as Document;
      }
    }
    vi.stubGlobal(
      'DOMParser',
      LinkedomDOMParser as unknown as typeof globalThis.DOMParser,
    );
    Object.defineProperty(globalThis, 'navigator', {
      value: { clipboard: { writeText } },
      configurable: true,
    });

    try {
      const summaryOnlyArticle = makeArticleData({
        content: null,
        feed_content: null,
        summary:
          '<p>Summary intro text.</p>' +
          '<figure><picture><source srcset="https://example.com/summary-pic-2x.webp" type="image/webp" /><img src="https://example.com/summary-pic.jpg" alt="Deferred summary pic" /></picture><figcaption>Summary caption</figcaption></figure>' +
          '<p><a href="https://example.com/summary-ext"><img src="https://example.com/summary-badge.png" alt="Summary external badge" /></a></p>',
      });

      mounted = mount(ArticlePage, {
        target: domEnv.container,
        props: { data: summaryOnlyArticle } as never,
      });
      flushSync();
      await tick();

      const panel = domEnv.container.querySelector<HTMLElement>(
        '#reader-article-panel',
      )!;
      expect(panel.getAttribute('data-hide-images')).toBe('true');

      // Zero live src or srcset attributes on mount for summary-only articles
      expect(domEnv.container.querySelectorAll('img[src]').length).toBe(0);
      expect(domEnv.container.querySelectorAll('source[srcset]').length).toBe(
        0,
      );
      expect(panel.querySelectorAll('img[data-deferred-src]').length).toBe(2);
      expect(
        panel.querySelectorAll('source[data-deferred-srcset]').length,
      ).toBe(1);

      // Show image placeholder buttons are attached with data-tts-ignore
      const placeholders = Array.from(
        panel.querySelectorAll<HTMLButtonElement>(
          'button[data-reader-image-placeholder="true"]',
        ),
      );
      expect(placeholders).toHaveLength(2);
      for (const placeholder of placeholders) {
        expect(placeholder.hasAttribute('data-tts-ignore')).toBe(true);
        expect(placeholder.textContent).toContain('Show image');
        expect(placeholder.closest('a[href]')).toBeNull();
      }
      expect(placeholders[0].textContent).toContain('Deferred summary pic');
      expect(placeholders[1].textContent).toContain('Summary external badge');

      // Wrapper nodes remain connected
      expect(panel.querySelector('figcaption')?.textContent).toBe(
        'Summary caption',
      );
      expect(
        panel.querySelector('a[href="https://example.com/summary-ext"]'),
      ).not.toBeNull();

      // Markdown export while Hide images is active still emits live image URLs
      const copyBtn = domEnv.container.querySelector<HTMLButtonElement>(
        '[data-reader-copy-markdown]',
      );
      expect(copyBtn).not.toBeNull();
      copyBtn!.click();
      await tick();
      await Promise.resolve();

      expect(writeText).toHaveBeenCalledTimes(1);
      const copied = String((writeText.mock.calls[0] as unknown[])[0]);
      expect(copied).toContain(
        '![Deferred summary pic](https://example.com/summary-pic.jpg)',
      );
      expect(copied).toContain(
        '![Summary external badge](https://example.com/summary-badge.png)',
      );
      expect(copied).not.toContain('data-deferred-src');
    } finally {
      vi.stubGlobal('DOMParser', originalDomParser);
      if (originalNavigator) {
        Object.defineProperty(globalThis, 'navigator', originalNavigator);
      }
    }
  });

  it('omits the hero when a summary-only article already leads with that image', async () => {
    mounted = mount(ArticlePage, {
      target: domEnv.container,
      props: {
        data: makeArticleData({
          content: null,
          feed_content: null,
          image_url: 'https://example.com/lead.jpg',
          summary:
            '<p><img src="https://example.com/lead.jpg" alt="Lead" /></p>',
        }),
      } as never,
    });
    flushSync();
    await tick();

    expect(
      domEnv.container.querySelectorAll(
        'img[src="https://example.com/lead.jpg"]',
      ),
    ).toHaveLength(1);
  });

  it('toggles Hide images on summary-only articles, reveals individual images with focus and lightbox, and restores on toggle off', async () => {
    const summaryOnlyArticle = makeArticleData({
      content: null,
      feed_content: null,
      summary:
        '<p>Summary opening paragraph.</p>' +
        '<figure><img src="https://example.com/summary-chart.png" alt="Summary revenue chart" title="Summary breakdown" /><figcaption>Summary revenue chart</figcaption></figure>' +
        '<p><picture><source srcset="https://example.com/summary-photo-2x.webp" type="image/webp" /><img src="https://example.com/summary-photo.jpg" title="Summary studio photo" /></picture></p>' +
        '<p><a href="https://example.com/summary-linked-full.jpg"><img src="https://example.com/summary-linked-thumb.jpg" alt="Summary linked thumbnail" /></a></p>',
    });

    mounted = mount(ArticlePage, {
      target: domEnv.container,
      props: { data: summaryOnlyArticle } as never,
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

    expect(hideImagesToggle.getAttribute('aria-pressed')).toBe('false');
    expect(panel.getAttribute('data-hide-images')).toBeNull();
    expect(panel.querySelectorAll('img[src]').length).toBe(3);
    expect(
      panel.querySelectorAll('[data-reader-image-placeholder="true"]').length,
    ).toBe(0);

    const figureNode = panel.querySelector('figure')!;
    const figcaptionNode = panel.querySelector('figcaption')!;
    const linkedAnchorNode = panel.querySelector<HTMLAnchorElement>(
      'a[href="https://example.com/summary-linked-full.jpg"]',
    )!;

    // Enable Hide images
    hideImagesToggle.click();
    flushSync();
    await tick();

    expect(hideImagesToggle.getAttribute('aria-pressed')).toBe('true');
    expect(panel.getAttribute('data-hide-images')).toBe('true');
    expect(figureNode.isConnected).toBe(true);
    expect(figcaptionNode.isConnected).toBe(true);
    expect(linkedAnchorNode.isConnected).toBe(true);

    const deferredImages = Array.from(panel.querySelectorAll('img'));
    expect(deferredImages).toHaveLength(3);
    for (const img of deferredImages) {
      expect(img.hasAttribute('src')).toBe(false);
      expect(img.hasAttribute('data-deferred-src')).toBe(true);
      expect(img.getAttribute('data-image-revealed')).toBeNull();
    }
    const deferredSource = panel.querySelector('picture source')!;
    expect(deferredSource.hasAttribute('srcset')).toBe(false);
    expect(deferredSource.getAttribute('data-deferred-srcset')).toBe(
      'https://example.com/summary-photo-2x.webp',
    );

    const placeholders = Array.from(
      panel.querySelectorAll<HTMLButtonElement>(
        'button[data-reader-image-placeholder="true"]',
      ),
    );
    expect(placeholders).toHaveLength(3);
    expect(placeholders[0].textContent).toContain('Summary revenue chart');
    expect(placeholders[1].textContent).toContain('Summary studio photo');
    expect(placeholders[2].textContent).toContain('Summary linked thumbnail');

    // Reveal the first image and verify focus moves to its lightbox trigger
    placeholders[0].focus();
    placeholders[0].click();
    flushSync();
    await tick();

    expect(
      panel.querySelectorAll('button[data-reader-image-placeholder="true"]')
        .length,
    ).toBe(2);
    const revealedImages = panel.querySelectorAll(
      'img[data-image-revealed="true"]',
    );
    expect(revealedImages).toHaveLength(1);
    expect(revealedImages[0].getAttribute('src')).toBe(
      'https://example.com/summary-chart.png',
    );
    expect(revealedImages[0].hasAttribute('data-deferred-src')).toBe(false);

    const enlargeBtn = panel.querySelector<HTMLButtonElement>(
      'button[aria-label="Enlarge image: Summary revenue chart"]',
    )!;
    expect(enlargeBtn).not.toBeNull();
    expect(document.activeElement).toBe(enlargeBtn);

    // Lightbox zoom works on the revealed summary image
    enlargeBtn.click();
    flushSync();
    await tick();

    const lightboxDialog = domEnv.container.querySelector<HTMLElement>(
      '[role="dialog"][aria-label*="Image viewer"], [role="dialog"][aria-modal="true"]',
    );
    expect(lightboxDialog).not.toBeNull();
    expect(
      lightboxDialog?.querySelector(
        'img[src="https://example.com/summary-chart.png"]',
      ),
    ).not.toBeNull();

    // Reveal the linked image and verify focus moves to the parent anchor
    const linkedPlaceholder = Array.from(
      panel.querySelectorAll<HTMLButtonElement>(
        'button[data-reader-image-placeholder="true"]',
      ),
    ).find((btn) => btn.textContent?.includes('Summary linked thumbnail'))!;
    expect(linkedPlaceholder).not.toBeNull();
    linkedPlaceholder.focus();
    linkedPlaceholder.click();
    flushSync();
    await tick();

    expect(document.activeElement).toBe(linkedAnchorNode);
    expect(linkedAnchorNode.querySelector('img')?.getAttribute('src')).toBe(
      'https://example.com/summary-linked-thumb.jpg',
    );

    // Toggle Hide images off: restores all images while keeping wrappers connected
    hideImagesToggle.click();
    flushSync();
    await tick();

    expect(hideImagesToggle.getAttribute('aria-pressed')).toBe('false');
    expect(panel.getAttribute('data-hide-images')).toBeNull();
    expect(figureNode.isConnected).toBe(true);
    expect(figcaptionNode.isConnected).toBe(true);
    expect(linkedAnchorNode.isConnected).toBe(true);
    expect(panel.querySelectorAll('img[src]').length).toBe(3);
    expect(panel.querySelectorAll('img[data-deferred-src]').length).toBe(0);
    expect(panel.querySelector('picture source')?.getAttribute('srcset')).toBe(
      'https://example.com/summary-photo-2x.webp',
    );
    expect(
      panel.querySelectorAll('[data-reader-image-placeholder="true"]').length,
    ).toBe(0);
  });
});
