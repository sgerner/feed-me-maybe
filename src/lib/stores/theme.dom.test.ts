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
  throwOnGet?: boolean;
  throwOnSet?: boolean;
}): Storage {
  const store = new Map<string, string>();
  if (options?.initialTheme !== undefined) {
    store.set('theme', options.initialTheme);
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

describe('theme.svelte.ts and ThemeChooser dark palette synchronization', () => {
  let domEnv: DomTestEnv;
  let cleanupMount: (() => Promise<void>) | null = null;

  beforeEach(() => {
    domEnv = setupDomTestEnv();
    domEnv.document.head.innerHTML =
      '<meta name="theme-color" content="#121212" />';
    domEnv.document.documentElement.removeAttribute('data-theme');
  });

  afterEach(async () => {
    if (cleanupMount) {
      await cleanupMount();
      cleanupMount = null;
    }
    domEnv.cleanup();
  });

  it('exports the shared 6 dark palettes and keeps app.html synchronized with dark-only theme colors', async () => {
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      writable: true,
      value: createStorageMock(),
    });
    vi.resetModules();
    const { THEMES, resolveThemeOption } = await import('./theme.svelte.ts');

    expect(THEMES).toEqual([
      { name: 'cerberus', label: 'Cerberus', themeColor: '#121212' },
      { name: 'modern', label: 'Modern', themeColor: '#292e6e' },
      { name: 'catppuccin', label: 'Catppuccin', themeColor: '#1e1e2e' },
      { name: 'rose', label: 'Rose', themeColor: '#252228' },
      { name: 'pine', label: 'Pine', themeColor: '#1d2218' },
      { name: 'seafoam', label: 'Seafoam', themeColor: '#1f4052' },
    ]);
    expect(resolveThemeOption('catppuccin')).toEqual({
      name: 'catppuccin',
      label: 'Catppuccin',
      themeColor: '#1e1e2e',
    });
    expect(resolveThemeOption('unknown-light-theme')).toEqual({
      name: 'cerberus',
      label: 'Cerberus',
      themeColor: '#121212',
    });

    const appHtml = await fs.readFile(path.resolve('src/app.html'), 'utf8');
    expect(appHtml).toContain('<meta name="color-scheme" content="dark" />');
    expect(appHtml).toContain('<meta name="theme-color" content="#121212" />');
    for (const theme of THEMES) {
      expect(appHtml).toContain(`${theme.name}: '${theme.themeColor}'`);
    }
  });

  it('guards localStorage errors on boot and set while updating data-theme and meta[name="theme-color"]', async () => {
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      writable: true,
      value: createStorageMock({ throwOnGet: true, throwOnSet: true }),
    });
    // Start without an existing meta tag to verify fallback creation too.
    domEnv.document.head.innerHTML = '';

    vi.resetModules();
    const { themeStore } = await import('./theme.svelte.ts');

    expect(themeStore.current).toBe('cerberus');
    expect(domEnv.document.documentElement.getAttribute('data-theme')).toBe(
      'cerberus',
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
    ).toBe('#1f4052');
  });

  it('syncs cross-tab window storage events across ThemeChooser buttons and meta[name="theme-color"]', async () => {
    const storage = createStorageMock({ initialTheme: 'pine' });
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      writable: true,
      value: storage,
    });

    vi.resetModules();
    const { flushSync, mount, tick, unmount } = await import('svelte');
    const { themeStore } = await import('./theme.svelte.ts');
    const { default: ThemeChooser } =
      await import('#lib/components/ThemeChooser.svelte');

    const instance = mount(ThemeChooser, {
      target: domEnv.container,
    });
    cleanupMount = async () => {
      await unmount(instance);
    };
    flushSync();
    await tick();

    const buttons = Array.from(
      domEnv.container.querySelectorAll<HTMLButtonElement>('button'),
    );
    expect(buttons).toHaveLength(6);
    expect(themeStore.current).toBe('pine');
    expect(
      buttons
        .find((button) => button.textContent?.includes('Pine'))
        ?.getAttribute('aria-pressed'),
    ).toBe('true');
    expect(
      domEnv.document
        .querySelector('meta[name="theme-color"]')
        ?.getAttribute('content'),
    ).toBe('#1d2218');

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
    ).toBe('#252228');
    expect(
      buttons
        .find((button) => button.textContent?.includes('Rose'))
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
    expect(
      domEnv.document
        .querySelector('meta[name="theme-color"]')
        ?.getAttribute('content'),
    ).toBe('#121212');
  });
});
