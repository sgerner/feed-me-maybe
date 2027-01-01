import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseHTML } from 'linkedom';
import { flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { READER_TYPOGRAPHY_STORAGE_KEY } from '#lib/reader-typography.ts';
import { setupDomTestEnv, type DomTestEnv } from '#lib/test-utils/dom.ts';
import { SHORTCUT_SHELL_CONTEXT_KEY } from '#lib/utils/keyboard-shortcuts.ts';
import { READER_FOCUS_CONTEXT_KEY } from '#lib/utils/sidebar-state.ts';

const navMocks = vi.hoisted(() => ({
  afterNavigate: vi.fn(),
  beforeNavigate: vi.fn(),
  goto: vi.fn(async () => undefined),
  invalidate: vi.fn(async () => undefined),
  refreshAll: vi.fn(async () => undefined),
}));

const pageState = vi.hoisted(() => ({
  page: {
    url: new URL('http://localhost/articles/art-progress-1'),
    params: { id: 'art-progress-1' },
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

import ArticlePage from './+page.svelte';

function makeArticleData(
  articleOverrides: Record<string, unknown> = {},
  dataOverrides: Record<string, unknown> = {},
) {
  return {
    article: {
      id: 'art-progress-1',
      url: 'https://example.com/posts/long-read',
      title: 'Longform Reading Progress Article',
      author: 'Grace Hopper',
      feed_title: 'Reading Craft',
      published_at: Date.UTC(2026, 5, 1, 12, 0, 0),
      image_url: null,
      reading_time_minutes: 8,
      summary: 'Summary text.',
      content:
        '<p>First longform paragraph for testing the live progress pill.</p>' +
        '<figure><img src="https://example.com/diagram.png" alt="Reading diagram" /></figure>' +
        '<p>Second paragraph with plenty of body text.</p>',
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

function createMemoryStorage(): Storage {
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

function createMainScrollContainer(
  domEnv: DomTestEnv,
  scrollHeight = 2000,
  clientHeight = 1000,
): HTMLElement {
  const main = domEnv.document.createElement('main');
  main.id = 'main-content';
  let scrollTopValue = 0;
  Object.defineProperty(main, 'scrollHeight', {
    configurable: true,
    get: () => scrollHeight,
  });
  Object.defineProperty(main, 'clientHeight', {
    configurable: true,
    get: () => clientHeight,
  });
  Object.defineProperty(main, 'scrollTop', {
    configurable: true,
    get: () => scrollTopValue,
    set: (next: number) => {
      scrollTopValue = next;
    },
  });
  domEnv.document.body.appendChild(main);
  return main;
}

async function settleMount(): Promise<void> {
  flushSync();
  await tick();
  await tick();
  await tick();
  flushSync();
}

describe('Reader live progress pill (DOM)', () => {
  let domEnv: DomTestEnv;
  let storage: Storage;
  let mounted: Record<string, unknown> | null = null;
  let originalDomParser: typeof globalThis.DOMParser | undefined;

  beforeEach(() => {
    domEnv = setupDomTestEnv();
    storage = createMemoryStorage();
    vi.stubGlobal('localStorage', storage);
    const runRaf = (cb: FrameRequestCallback) => {
      queueMicrotask(() => cb(0));
      return 1;
    };
    vi.stubGlobal('requestAnimationFrame', runRaf);
    vi.stubGlobal('cancelAnimationFrame', vi.fn());
    (
      domEnv.window as unknown as {
        requestAnimationFrame: typeof runRaf;
        cancelAnimationFrame: () => void;
      }
    ).requestAnimationFrame = runRaf;
    (
      domEnv.window as unknown as {
        cancelAnimationFrame: () => void;
      }
    ).cancelAnimationFrame = vi.fn();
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
    if (originalDomParser) {
      vi.stubGlobal('DOMParser', originalDomParser);
    }
    vi.unstubAllGlobals();
    domEnv.cleanup();
  });

  it('updates live remaining minutes smoothly on scroll and exposes non-live accessible semantics', async () => {
    const main = createMainScrollContainer(domEnv, 2000, 1000);
    mounted = mount(ArticlePage, {
      target: main,
      props: { data: makeArticleData({ reading_time_minutes: 8 }) as never },
    });
    await settleMount();

    const pill = main.querySelector<HTMLButtonElement>(
      '[data-reader-progress-pill]',
    );
    expect(pill).not.toBeNull();
    expect(pill!.textContent?.trim()).toBe('8 min left');
    expect(pill!.hasAttribute('data-no-reader-swipe')).toBe(true);
    expect(pill!.getAttribute('aria-live')).toBeNull();
    expect(pill!.getAttribute('aria-label')).toContain('8 min left');
    expect(pill!.getAttribute('aria-label')).toContain('show percentage');
    expect(pill!.className).toContain('tabular-nums');

    // Scroll to 50% (remaining = 4 min)
    main.scrollTop = 500;
    main.dispatchEvent(new domEnv.window.Event('scroll'));
    await tick();
    flushSync();
    expect(pill!.textContent?.trim()).toBe('4 min left');
    expect(pill!.getAttribute('aria-label')).toContain(
      '4 min left — reading progress (50%)',
    );

    // Scroll to 92% (remaining = 0.64 min -> < 1 min left)
    main.scrollTop = 920;
    main.dispatchEvent(new domEnv.window.Event('scroll'));
    await tick();
    flushSync();
    expect(pill!.textContent?.trim()).toBe('< 1 min left');

    // Scroll to 100% -> Done
    main.scrollTop = 1000;
    main.dispatchEvent(new domEnv.window.Event('scroll'));
    await tick();
    flushSync();
    expect(pill!.textContent?.trim()).toBe('Done');
  });

  it('cycles time-left -> percent -> hidden on click, persists across reload, and restores via data-reader-more and Reset', async () => {
    const main = createMainScrollContainer(domEnv, 2000, 1000);
    mounted = mount(ArticlePage, {
      target: main,
      props: { data: makeArticleData({ reading_time_minutes: 10 }) as never },
    });
    await settleMount();

    main.scrollTop = 420;
    main.dispatchEvent(new domEnv.window.Event('scroll'));
    await tick();
    flushSync();

    let pill = main.querySelector<HTMLButtonElement>(
      '[data-reader-progress-pill]',
    )!;
    expect(pill.textContent?.trim()).toBe('6 min left');
    expect(pill.getAttribute('data-progress-mode')).toBe('time-left');

    // Click 1: time-left -> percent
    pill.click();
    flushSync();
    await tick();
    expect(pill.textContent?.trim()).toBe('42%');
    expect(pill.getAttribute('data-progress-mode')).toBe('percent');
    expect(pill.getAttribute('aria-label')).toContain('hide');
    expect(
      JSON.parse(storage.getItem(READER_TYPOGRAPHY_STORAGE_KEY) ?? '{}')
        .progressIndicator,
    ).toBe('percent');

    // Simulate reload: remount preserves 'percent'
    await unmount(mounted);
    mounted = mount(ArticlePage, {
      target: main,
      props: { data: makeArticleData({ reading_time_minutes: 10 }) as never },
    });
    await settleMount();

    pill = main.querySelector<HTMLButtonElement>(
      '[data-reader-progress-pill]',
    )!;
    expect(pill).not.toBeNull();
    expect(pill.getAttribute('data-progress-mode')).toBe('percent');

    // Click 2: percent -> hidden
    pill.click();
    flushSync();
    await tick();
    expect(
      main.querySelector<HTMLButtonElement>('[data-reader-progress-pill]'),
    ).toBeNull();
    expect(
      JSON.parse(storage.getItem(READER_TYPOGRAPHY_STORAGE_KEY) ?? '{}')
        .progressIndicator,
    ).toBe('hidden');

    // Restore from data-reader-more menu
    const percentOption = main.querySelector<HTMLButtonElement>(
      '#reader-more-actions [data-reader-progress-option="percent"]',
    );
    expect(percentOption).not.toBeNull();
    percentOption!.click();
    flushSync();
    await tick();
    pill = main.querySelector<HTMLButtonElement>(
      '[data-reader-progress-pill]',
    )!;
    expect(pill).not.toBeNull();
    expect(pill.getAttribute('data-progress-mode')).toBe('percent');

    // Reset typography restores default 'time-left'
    const resetBtn = main.querySelector<HTMLButtonElement>(
      '#reader-more-actions button[aria-label="Reset typography"]',
    );
    expect(resetBtn).not.toBeNull();
    expect(resetBtn!.getAttribute('aria-disabled')).toBe('false');
    resetBtn!.click();
    flushSync();
    await tick();

    pill = main.querySelector<HTMLButtonElement>(
      '[data-reader-progress-pill]',
    )!;
    expect(pill).not.toBeNull();
    expect(pill.getAttribute('data-progress-mode')).toBe('time-left');
    expect(pill.textContent?.trim()).toBe('6 min left');
  });

  it('falls back to scroll percentage when effectiveReadingTimeMinutes is null', async () => {
    const main = createMainScrollContainer(domEnv, 2000, 1000);
    mounted = mount(ArticlePage, {
      target: main,
      props: { data: makeArticleData({ reading_time_minutes: null }) as never },
    });
    await settleMount();

    const pill = main.querySelector<HTMLButtonElement>(
      '[data-reader-progress-pill]',
    )!;
    expect(pill).not.toBeNull();
    expect(pill.getAttribute('data-progress-mode')).toBe('time-left');
    expect(pill.textContent?.trim()).toBe('0%');
    expect(pill.textContent).not.toContain('NaN');
    expect(pill.textContent).not.toContain('min left');

    main.scrollTop = 420;
    main.dispatchEvent(new domEnv.window.Event('scroll'));
    await tick();
    flushSync();
    expect(pill.textContent?.trim()).toBe('42%');
  });

  it('hides the progress pill when the image lightbox opens and restores it on close', async () => {
    const main = createMainScrollContainer(domEnv, 2000, 1000);
    mounted = mount(ArticlePage, {
      target: main,
      props: { data: makeArticleData({ reading_time_minutes: 6 }) as never },
    });
    flushSync();
    await tick();

    expect(main.querySelector('[data-reader-progress-pill]')).not.toBeNull();

    const img = main.querySelector<HTMLImageElement>('[data-reader-body] img');
    expect(img).not.toBeNull();
    img!.click();
    flushSync();
    await tick();

    expect(main.querySelector('[data-reader-progress-pill]')).toBeNull();

    const closeBtn = main.querySelector<HTMLButtonElement>(
      '[role="dialog"] button[aria-label="Close image viewer"]',
    );
    expect(closeBtn).not.toBeNull();
    closeBtn!.click();
    flushSync();
    await tick();

    expect(main.querySelector('[data-reader-progress-pill]')).not.toBeNull();
  });

  it('reflects surface theme and focus mode attributes on the pill', async () => {
    const main = createMainScrollContainer(domEnv, 2000, 1000);
    const context = new Map<unknown, unknown>([
      [
        READER_FOCUS_CONTEXT_KEY,
        {
          active: true,
          toggleFocusMode: vi.fn(),
        },
      ],
    ]);

    mounted = mount(ArticlePage, {
      target: main,
      props: { data: makeArticleData({ reading_time_minutes: 5 }) as never },
      context,
    });
    flushSync();
    await tick();

    const pill = main.querySelector<HTMLButtonElement>(
      '[data-reader-progress-pill]',
    )!;
    expect(pill).not.toBeNull();
    expect(pill.getAttribute('data-reader-focus')).toBe('true');
    expect(pill.getAttribute('data-reader-surface-theme')).toBe('dark');

    for (const theme of ['light', 'sepia', 'high-contrast', 'dark'] as const) {
      const themeBtn = main.querySelector<HTMLButtonElement>(
        `#reader-more-actions [data-reader-theme-option="${theme}"]`,
      );
      expect(themeBtn).not.toBeNull();
      themeBtn!.click();
      flushSync();
      await tick();
      expect(pill.getAttribute('data-reader-surface-theme')).toBe(theme);
    }
  });

  it('restores focus to main content when hiding from the focused pill, but not on time-left to percent or More-menu hides', async () => {
    const main = createMainScrollContainer(domEnv, 2000, 1000);
    const focusMainContent = vi.fn(() => {
      main.focus();
    });
    const context = new Map<unknown, unknown>([
      [
        SHORTCUT_SHELL_CONTEXT_KEY,
        {
          registerViewHandler: vi.fn(() => () => {}),
          focusMainContent,
        },
      ],
    ]);

    mounted = mount(ArticlePage, {
      target: main,
      props: { data: makeArticleData({ reading_time_minutes: 8 }) as never },
      context,
    });
    await settleMount();

    let pill = main.querySelector<HTMLButtonElement>(
      '[data-reader-progress-pill]',
    )!;
    expect(pill).not.toBeNull();
    expect(pill.getAttribute('data-progress-mode')).toBe('time-left');

    // Cycling time-left -> percent while focused keeps focus on the pill
    pill.focus();
    expect(domEnv.document.activeElement).toBe(pill);
    pill.click();
    flushSync();
    await tick();

    expect(pill.getAttribute('data-progress-mode')).toBe('percent');
    expect(focusMainContent).not.toHaveBeenCalled();

    // Cycling percent -> hidden while focused restores focus to main content
    pill.focus();
    expect(domEnv.document.activeElement).toBe(pill);
    pill.click();
    flushSync();
    await tick();

    expect(
      main.querySelector<HTMLButtonElement>('[data-reader-progress-pill]'),
    ).toBeNull();
    expect(focusMainContent).toHaveBeenCalledTimes(1);

    // Restore pill, then hide from #reader-more-actions — focus stays on the More-menu button
    const percentOption = main.querySelector<HTMLButtonElement>(
      '#reader-more-actions [data-reader-progress-option="percent"]',
    )!;
    expect(percentOption).not.toBeNull();
    percentOption.click();
    flushSync();
    await tick();
    pill = main.querySelector<HTMLButtonElement>(
      '[data-reader-progress-pill]',
    )!;
    expect(pill).not.toBeNull();

    focusMainContent.mockClear();
    const hiddenOption = main.querySelector<HTMLButtonElement>(
      '#reader-more-actions [data-reader-progress-option="hidden"]',
    )!;
    expect(hiddenOption).not.toBeNull();
    hiddenOption.focus();
    hiddenOption.click();
    flushSync();
    await tick();

    expect(
      main.querySelector<HTMLButtonElement>('[data-reader-progress-pill]'),
    ).toBeNull();
    expect(focusMainContent).not.toHaveBeenCalled();
    expect(domEnv.document.activeElement).toBe(hiddenOption);
  });

  it('keeps the progress pill below overlays, clears top-right reader controls, and enforces 44px touch targets on coarse pointers in app.css', () => {
    const css = readFileSync(resolve(process.cwd(), 'src/app.css'), 'utf8');

    const pillBlock = css.match(/\.reader-progress-pill\s*\{[^}]*\}/);
    expect(pillBlock).not.toBeNull();
    expect(pillBlock![0]).toContain('z-index: 35;');
    expect(pillBlock![0]).not.toContain('z-index: 60;');

    expect(css).toContain('--fmm-reader-progress-pill-clearance: 2.75rem;');
    expect(css).toMatch(
      /body:has\(\[data-reader-progress-pill\]\)\s*\[data-search-match-bar\]\s*\{[^}]*top:\s*calc\(\s*var\(--fmm-reader-progress-pill-clearance\)\s*\+\s*env\(safe-area-inset-top\)\s*\);/s,
    );
    expect(css).toMatch(
      /body:has\(\[data-reader-progress-pill\]\)\s*\[data-reader-toolbar\]\s*\{[^}]*padding-top:\s*calc\(\s*var\(--fmm-reader-progress-pill-clearance\)\s*\+\s*env\(safe-area-inset-top\)\s*\);/s,
    );

    const coarseMediaStart = css.indexOf('@media (pointer: coarse) {');
    expect(coarseMediaStart).toBeGreaterThan(-1);
    const coarseBlock = css.slice(coarseMediaStart, coarseMediaStart + 1600);
    expect(coarseBlock).toContain(
      '--fmm-reader-progress-pill-clearance: 3.75rem;',
    );
    expect(coarseBlock).toContain('.reader-progress-pill,');
    expect(coarseBlock).toContain('min-width: 2.75rem;');
    expect(coarseBlock).toContain('min-height: 2.75rem;');
  });
});
