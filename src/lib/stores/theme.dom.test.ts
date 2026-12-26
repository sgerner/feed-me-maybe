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
});
