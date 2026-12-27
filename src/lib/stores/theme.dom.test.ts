import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setupDomTestEnv, type DomTestEnv } from '#lib/test-utils/dom.ts';

vi.mock('$app/env', () => ({
  browser: true,
  building: false,
  dev: false,
}));

function createStorageMock(options?: {
  initialTheme?: string;
  initialMode?: string;
  throwOnGet?: boolean;
  throwOnSet?: boolean;
}): Storage {
  const store = new Map<string, string>();
  if (options?.initialTheme !== undefined) {
    store.set('theme', options.initialTheme);
  }
  if (options?.initialMode !== undefined) {
    store.set('color-mode', options.initialMode);
  }
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      if (options?.throwOnGet) {
        throw new Error('SecurityError: storage blocked');
      }
      return store.get(key) ?? null;
    },
    key(index: number) {
      return [...store.keys()][index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      if (options?.throwOnSet) {
        throw new Error('QuotaExceededError: storage full');
      }
      store.set(key, String(value));
    },
  };
}

describe('theme.svelte.ts and ThemeChooser dual-mode synchronization', () => {
  let domEnv: DomTestEnv;
  let cleanupMount: (() => void) | null = null;

  beforeEach(() => {
    domEnv = setupDomTestEnv();
    domEnv.document.head.innerHTML =
      '<meta name="theme-color" content="#121212" />';
    domEnv.document.documentElement.removeAttribute('data-theme');
    domEnv.document.documentElement.removeAttribute('data-mode');
  });

  afterEach(() => {
    if (cleanupMount) {
      cleanupMount();
      cleanupMount = null;
    }
    domEnv.cleanup();
  });

  it('exports all 24 Skeleton themes and keeps app.html synchronized with light/dark theme colors', async () => {
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      writable: true,
      value: createStorageMock(),
    });
    vi.resetModules();
    const { THEMES, resolveThemeOption } = await import('./theme.svelte.ts');

    expect(THEMES).toHaveLength(24);
    expect(resolveThemeOption('catppuccin')).toEqual({
      name: 'catppuccin',
      label: 'Catppuccin',
      lightThemeColor: '#eff1f5',
      themeColor: '#1e1e2e',
    });
    expect(resolveThemeOption('unknown-theme')).toEqual({
      name: 'cerberus',
      label: 'Cerberus',
      lightThemeColor: '#f8f8fa',
      themeColor: '#121212',
    });

    const appHtml = await fs.readFile(path.resolve('src/app.html'), 'utf8');
    expect(appHtml).toContain(
      '<meta name="color-scheme" content="light dark" />',
    );
    for (const theme of THEMES) {
      expect(appHtml).toContain(
        `${theme.name}: ['${theme.lightThemeColor}', '${theme.themeColor}']`,
      );
    }
  });

  it('guards localStorage errors on boot and set while updating data-theme, data-mode, and meta[name="theme-color"]', async () => {
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      writable: true,
      value: createStorageMock({ throwOnGet: true, throwOnSet: true }),
    });
    domEnv.document.head.innerHTML = '';

    vi.resetModules();
    const { themeStore } = await import('./theme.svelte.ts');

    expect(themeStore.current).toBe('cerberus');
    expect(domEnv.document.documentElement.getAttribute('data-theme')).toBe(
      'cerberus',
    );
    expect(domEnv.document.documentElement.getAttribute('data-mode')).toBe(
      themeStore.resolvedMode,
    );

    expect(() => themeStore.setMode('dark')).not.toThrow();
    expect(domEnv.document.documentElement.getAttribute('data-mode')).toBe(
      'dark',
    );
    expect(
      domEnv.document
        .querySelector('meta[name="theme-color"]')
        ?.getAttribute('content'),
    ).toBe('#121212');

    expect(() => themeStore.set('seafoam')).not.toThrow();
    expect(themeStore.current).toBe('seafoam');
    expect(domEnv.document.documentElement.getAttribute('data-theme')).toBe(
      'seafoam',
    );
    expect(
      domEnv.document
        .querySelector('meta[name="theme-color"]')
        ?.getAttribute('content'),
    ).toBe('#13262e');

    expect(() => themeStore.toggleMode()).not.toThrow();
    expect(domEnv.document.documentElement.getAttribute('data-mode')).toBe(
      'light',
    );
    expect(
      domEnv.document
        .querySelector('meta[name="theme-color"]')
        ?.getAttribute('content'),
    ).toBe('#f2f9f8');
  });

  it('syncs cross-tab window storage events across ThemeChooser buttons and meta[name="theme-color"]', async () => {
    const storage = createStorageMock({
      initialTheme: 'pine',
      initialMode: 'dark',
    });
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      writable: true,
      value: storage,
    });

    vi.resetModules();
    const { flushSync, mount, tick, unmount } = await import('svelte');
    const { THEMES, themeStore } = await import('./theme.svelte.ts');
    const { default: ThemeChooser } =
      await import('#lib/components/ThemeChooser.svelte');

    const instance = mount(ThemeChooser, {
      target: domEnv.container,
    });
    cleanupMount = () => {
      void unmount(instance);
    };
    flushSync();
    await tick();

    const themeButtons = Array.from(
      domEnv.container.querySelectorAll<HTMLButtonElement>(
        '#theme-collection button[data-theme]',
      ),
    );
    expect(themeButtons).toHaveLength(THEMES.length);
    expect(themeStore.current).toBe('pine');
    expect(
      themeButtons
        .find((button) => button.getAttribute('data-theme') === 'pine')
        ?.getAttribute('aria-pressed'),
    ).toBe('true');
    expect(
      domEnv.document
        .querySelector('meta[name="theme-color"]')
        ?.getAttribute('content'),
    ).toBe('#151a13');

    // Cross-tab update to rose
    const roseEvent = Object.assign(new Event('storage'), {
      key: 'theme',
      newValue: 'rose',
    });
    domEnv.window.dispatchEvent(roseEvent);
    flushSync();
    await tick();

    expect(themeStore.current).toBe('rose');
    expect(domEnv.document.documentElement.getAttribute('data-theme')).toBe(
      'rose',
    );
    expect(
      domEnv.document
        .querySelector('meta[name="theme-color"]')
        ?.getAttribute('content'),
    ).toBe('#1f191d');
    expect(
      themeButtons
        .find((button) => button.getAttribute('data-theme') === 'rose')
        ?.getAttribute('aria-pressed'),
    ).toBe('true');

    // Unrelated storage keys are ignored
    domEnv.window.dispatchEvent(
      Object.assign(new Event('storage'), {
        key: 'other-setting',
        newValue: 'modern',
      }),
    );
    flushSync();
    expect(themeStore.current).toBe('rose');

    // Cross-tab storage.clear() (key === null) falls back to cerberus
    storage.clear();
    domEnv.window.dispatchEvent(
      Object.assign(new Event('storage'), {
        key: null,
        newValue: null,
      }),
    );
    flushSync();
    await tick();
    expect(themeStore.current).toBe('cerberus');
  });

  it('uses dual-mode semantic foreground tokens across browse, feed, status, and reader surfaces', async () => {
    const [appCss, articleList, feedPage, statusPage, readerPage] =
      await Promise.all([
        fs.readFile(path.resolve('src/app.css'), 'utf8'),
        fs.readFile(
          path.resolve('src/lib/components/ArticleList.svelte'),
          'utf8',
        ),
        fs.readFile(path.resolve('src/routes/feeds/[id]/+page.svelte'), 'utf8'),
        fs.readFile(
          path.resolve('src/routes/settings/status/+page.svelte'),
          'utf8',
        ),
        fs.readFile(
          path.resolve('src/routes/articles/[id]/+page.svelte'),
          'utf8',
        ),
      ]);

    // Reader paper themes scope status and secondary accent tokens independently of app mode.
    const darkReaderBlock = appCss.match(
      /\.reader-article:is\(\s*\[data-reader-surface-theme='dark'\],\s*\[data-reader-surface-theme='high-contrast'\]\s*\)\s*\{[^}]+\}/,
    )?.[0];
    expect(darkReaderBlock).toBeDefined();
    expect(darkReaderBlock).toContain('--fmm-error-fg:');
    expect(darkReaderBlock).toContain('--fmm-warning-fg:');
    expect(darkReaderBlock).toContain('--fmm-success-fg:');
    expect(darkReaderBlock).toContain('--fmm-accent-secondary:');

    const lightReaderBlock = appCss.match(
      /\.reader-article:is\(\s*\[data-reader-surface-theme='light'\],\s*\[data-reader-surface-theme='sepia'\]\s*\)\s*\{[^}]+\}/,
    )?.[0];
    expect(lightReaderBlock).toBeDefined();
    expect(lightReaderBlock).toContain('--fmm-error-fg:');
    expect(lightReaderBlock).toContain('--fmm-warning-fg:');
    expect(lightReaderBlock).toContain('--fmm-success-fg:');
    expect(lightReaderBlock).toContain('--fmm-accent-secondary:');

    // ArticleList overflow menu and list footer indicators use --fmm-ink* tokens.
    const articleMenuItemRule = articleList.match(
      /\.article-menu-item\s*\{[^}]+\}/,
    )?.[0];
    expect(articleMenuItemRule).toContain('color: var(--fmm-ink);');
    expect(articleMenuItemRule).not.toContain('--color-surface-100');
    expect(articleList).toMatch(
      /style="color: var\(--fmm-ink-secondary\);"[\s\S]*?Loading more articles\.\.\./,
    );
    expect(articleList).toMatch(
      /style="color: var\(--fmm-ink-muted\);">\s*No more articles to show\./,
    );

    // Feed detail auto-hidden banner and status error rows use semantic tokens.
    expect(feedPage).toMatch(
      /style="color: var\(--fmm-ink-secondary\);"[\s\S]*?Showing \{totalHiddenArticles\} auto-hidden/,
    );
    expect(feedPage).toMatch(
      /color: var\(--fmm-accent-fg\);"[\s\S]*?Boost removes it from this view/,
    );
    expect(statusPage).toMatch(
      /style="color: var\(--fmm-ink-secondary\);">\s*\{errorRow\.message\}/,
    );

    // Reader crawl/fetch/archive banners and selector links use --fmm-warning-fg.
    expect(readerPage).not.toContain('var(--color-warning-200');
    expect(readerPage).not.toContain('var(--color-warning-300');
    expect(readerPage).toMatch(
      /style="color: var\(--fmm-warning-fg\);[^"]*"[\s\S]*?Automatic full-text extraction was unavailable/,
    );
    expect(readerPage).toMatch(
      /style="color: var\(--fmm-warning-fg\);[^"]*"[\s\S]*?\{fetchContentError\}/,
    );
    expect(readerPage).toMatch(
      /style="color: var\(--fmm-warning-fg\);[^"]*"[\s\S]*?Archived snapshot was unavailable/,
    );

    // Reader AI Summary controls use --fmm-accent-secondary.
    expect(readerPage).not.toContain('var(--color-secondary-200)');
    expect(readerPage).not.toContain('var(--color-secondary-300)');
    expect(readerPage).toMatch(
      /style="color: var\(--fmm-accent-secondary\);"[\s\S]*?AI Summary/,
    );
    expect(readerPage).toMatch(
      /data-summarize-loading[\s\S]*?color: var\(--fmm-accent-secondary\);/,
    );
    expect(readerPage).toMatch(
      /data-ai-summary-stale[\s\S]*?color: var\(--fmm-accent-secondary\);/,
    );
    expect(readerPage).toMatch(
      /data-regenerate-summary[\s\S]*?color: var\(--fmm-accent-secondary\);/,
    );

    // Reader commentary hover, edited badge, active diff toggle, and diff classes use semantic tokens.
    const commentaryHoverRule = readerPage.match(
      /\.reader-feed-commentary-permalink:hover\s*\{[^}]+\}/,
    )?.[0];
    expect(commentaryHoverRule).toContain('color: var(--fmm-accent-fg);');
    expect(commentaryHoverRule).not.toContain('--color-primary-100');

    const editedBadgeRule = readerPage.match(
      /\.reader-edited-badge\s*\{[^}]+\}/,
    )?.[0];
    expect(editedBadgeRule).toContain('color: var(--fmm-warning-fg);');

    const activeDiffToggleRule = readerPage.match(
      /\.reader-diff-toggle\.is-active\s*\{[^}]+\}/,
    )?.[0];
    expect(activeDiffToggleRule).toContain('color: var(--fmm-accent-fg);');
    expect(activeDiffToggleRule).not.toContain('--color-primary-100');

    const diffAddedRule = readerPage.match(
      /:global\(\.reader-diff-added\)\s*\{[^}]+\}/,
    )?.[0];
    expect(diffAddedRule).toContain('color: var(--fmm-success-fg);');

    const diffRemovedRule = readerPage.match(
      /:global\(\.reader-diff-removed\)\s*\{[^}]+\}/,
    )?.[0];
    expect(diffRemovedRule).toContain('color: var(--fmm-error-fg);');
  });
});
