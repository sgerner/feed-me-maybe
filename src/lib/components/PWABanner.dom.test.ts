import { flushSync, mount, tick, unmount } from 'svelte';
import { SvelteMap } from 'svelte/reactivity';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import PWABanner from './PWABanner.svelte';
import { setupDomTestEnv, type DomTestEnv } from '#lib/test-utils/dom.ts';

function isElementInert(el: Element | null): boolean {
  if (!el) return false;
  return (
    Boolean((el as HTMLElement & { inert?: boolean }).inert) ||
    el.hasAttribute('inert')
  );
}

describe('PWABanner restricted localStorage handling', () => {
  let env: DomTestEnv;
  let mounted: Record<string, unknown> | null = null;

  beforeEach(() => {
    vi.useFakeTimers();
    env = setupDomTestEnv();
  });

  afterEach(async () => {
    if (mounted) {
      await unmount(mounted);
      mounted = null;
    }
    env.cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('catches localStorage getItem and setItem exceptions without uncaught runtime errors', () => {
    const throwingStorage = {
      getItem: vi.fn(() => {
        throw new DOMException('Access is denied', 'SecurityError');
      }),
      setItem: vi.fn(() => {
        throw new DOMException('Quota exceeded', 'QuotaExceededError');
      }),
      removeItem: vi.fn(),
      clear: vi.fn(),
      key: vi.fn(() => null),
      length: 0,
    };
    vi.stubGlobal('localStorage', throwingStorage);
    Object.defineProperty(env.window, 'localStorage', {
      configurable: true,
      value: throwingStorage,
    });
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15',
    );

    expect(() => {
      mounted = mount(PWABanner, { target: env.container });
      flushSync();
    }).not.toThrow();

    expect(throwingStorage.getItem).toHaveBeenCalledWith(
      'pwa-banner-dismissed',
    );

    vi.advanceTimersByTime(3000);
    flushSync();

    expect(env.container.textContent).toContain('Install Feed Me Maybe');

    const dismissButton = env.container.querySelector(
      'button[aria-label="Dismiss"]',
    ) as HTMLButtonElement;
    expect(dismissButton).toBeTruthy();

    expect(() => {
      dismissButton.click();
      flushSync();
      vi.advanceTimersByTime(600);
      env.flushRaf();
      flushSync();
    }).not.toThrow();

    expect(throwingStorage.setItem).toHaveBeenCalledWith(
      'pwa-banner-dismissed',
      'true',
    );
  });

  it('cleans up pending iOS reveal timer when unmounted before timeout elapses', async () => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15',
    );

    mounted = mount(PWABanner, { target: env.container });
    flushSync();
    await unmount(mounted);
    mounted = null;

    expect(() => {
      vi.advanceTimersByTime(3500);
      flushSync();
    }).not.toThrow();
    expect(env.container.textContent).not.toContain('Install Feed Me Maybe');
  });
});

describe('PWABanner focus handoff and inert isolation', () => {
  let env: DomTestEnv;
  let mounted: Record<string, unknown> | null = null;
  let storageMap: Map<string, string>;

  beforeEach(() => {
    vi.useFakeTimers();
    env = setupDomTestEnv();
    storageMap = new Map<string, string>();
    const storageStub = {
      get length() {
        return storageMap.size;
      },
      key: (index: number) => Array.from(storageMap.keys())[index] ?? null,
      getItem: vi.fn((key: string) => storageMap.get(key) ?? null),
      setItem: vi.fn((key: string, value: string) => {
        storageMap.set(key, String(value));
      }),
      removeItem: vi.fn((key: string) => {
        storageMap.delete(key);
      }),
      clear: vi.fn(() => {
        storageMap.clear();
      }),
    };
    vi.stubGlobal('localStorage', storageStub);
    Object.defineProperty(env.window, 'localStorage', {
      configurable: true,
      writable: true,
      value: storageStub,
    });
  });

  afterEach(async () => {
    if (mounted) {
      await unmount(mounted);
      mounted = null;
    }
    env.cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function dispatchAndroidInstallPrompt(
    userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>,
  ) {
    const promptSpy = vi.fn();
    const promptEvent = new Event('beforeinstallprompt', {
      cancelable: true,
    }) as Event & {
      prompt: () => void;
      userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
    };
    promptEvent.prompt = promptSpy;
    promptEvent.userChoice = userChoice;
    env.window.dispatchEvent(promptEvent);
    flushSync();
    return { promptSpy, promptEvent };
  }

  it('moves focus to fallbackFocusTarget when dismissing from the Dismiss button', async () => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15',
    );

    const fallback = env.document.createElement('main');
    fallback.tabIndex = -1;
    env.container.appendChild(fallback);

    const host = env.document.createElement('div');
    env.container.appendChild(host);

    mounted = mount(PWABanner, {
      target: host,
      props: { fallbackFocusTarget: fallback },
    });
    flushSync();
    vi.advanceTimersByTime(3000);
    flushSync();

    const dismissButton = host.querySelector(
      'button[aria-label="Dismiss"]',
    ) as HTMLButtonElement;
    expect(dismissButton).toBeTruthy();

    dismissButton.focus();
    expect(env.document.activeElement).toBe(dismissButton);

    dismissButton.click();
    flushSync();
    await tick();

    expect(env.document.activeElement).toBe(fallback);
  });

  it('falls back to #main-content when dismissing from Got it without fallbackFocusTarget', async () => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15',
    );

    const mainContent = env.document.createElement('main');
    mainContent.id = 'main-content';
    mainContent.tabIndex = -1;
    env.container.appendChild(mainContent);

    const host = env.document.createElement('div');
    env.container.appendChild(host);

    mounted = mount(PWABanner, { target: host });
    flushSync();
    vi.advanceTimersByTime(3000);
    flushSync();

    const gotItButton = Array.from(host.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Got it'),
    ) as HTMLButtonElement;
    expect(gotItButton).toBeTruthy();

    gotItButton.focus();
    expect(env.document.activeElement).toBe(gotItButton);

    gotItButton.click();
    flushSync();
    await tick();

    expect(env.document.activeElement).toBe(mainContent);
  });

  it('hands off focus after accepted Android handleInstall() when focus remained in the banner', async () => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(
      'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/120.0.0.0 Mobile Safari/537.36',
    );

    const fallback = env.document.createElement('main');
    fallback.tabIndex = -1;
    env.container.appendChild(fallback);

    const host = env.document.createElement('div');
    env.container.appendChild(host);

    mounted = mount(PWABanner, {
      target: host,
      props: { fallbackFocusTarget: fallback },
    });
    flushSync();

    let resolveChoice!: (value: { outcome: 'accepted' | 'dismissed' }) => void;
    const userChoice = new Promise<{ outcome: 'accepted' | 'dismissed' }>(
      (resolve) => {
        resolveChoice = resolve;
      },
    );
    const { promptSpy } = dispatchAndroidInstallPrompt(userChoice);

    const installButton = Array.from(host.querySelectorAll('button')).find(
      (b) => b.textContent?.includes('Install Now'),
    ) as HTMLButtonElement;
    expect(installButton).toBeTruthy();

    installButton.focus();
    expect(env.document.activeElement).toBe(installButton);

    installButton.click();
    expect(promptSpy).toHaveBeenCalledTimes(1);

    resolveChoice({ outcome: 'accepted' });
    await userChoice;
    await tick();
    flushSync();
    await tick();

    expect(env.document.activeElement).toBe(fallback);
  });

  it('leaves focus untouched after accepted Android handleInstall() when focus moved elsewhere before userChoice resolved', async () => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(
      'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/120.0.0.0 Mobile Safari/537.36',
    );

    const fallback = env.document.createElement('main');
    fallback.tabIndex = -1;
    env.container.appendChild(fallback);

    const externalButton = env.document.createElement('button');
    externalButton.type = 'button';
    externalButton.textContent = 'External control';
    env.container.appendChild(externalButton);

    const host = env.document.createElement('div');
    env.container.appendChild(host);

    mounted = mount(PWABanner, {
      target: host,
      props: { fallbackFocusTarget: fallback },
    });
    flushSync();

    let resolveChoice!: (value: { outcome: 'accepted' | 'dismissed' }) => void;
    const userChoice = new Promise<{ outcome: 'accepted' | 'dismissed' }>(
      (resolve) => {
        resolveChoice = resolve;
      },
    );
    dispatchAndroidInstallPrompt(userChoice);

    const installButton = Array.from(host.querySelectorAll('button')).find(
      (b) => b.textContent?.includes('Install Now'),
    ) as HTMLButtonElement;
    expect(installButton).toBeTruthy();

    installButton.focus();
    installButton.click();

    externalButton.focus();
    expect(env.document.activeElement).toBe(externalButton);

    resolveChoice({ outcome: 'accepted' });
    await userChoice;
    await tick();
    flushSync();
    await tick();

    expect(env.document.activeElement).toBe(externalButton);
  });

  it('marks the banner container inert when inert prop is true and removes it when false', async () => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15',
    );

    const reactiveProps = new SvelteMap<string, boolean>([['inert', true]]);
    mounted = mount(PWABanner, {
      target: env.container,
      props: {
        get inert() {
          return reactiveProps.get('inert') ?? false;
        },
      },
    });
    flushSync();
    vi.advanceTimersByTime(3000);
    flushSync();

    const dismissButton = env.container.querySelector(
      'button[aria-label="Dismiss"]',
    ) as HTMLButtonElement;
    expect(dismissButton).toBeTruthy();

    const bannerContainer = dismissButton.closest('.glass-card')
      ?.parentElement as HTMLElement | null;
    expect(bannerContainer).not.toBeNull();
    expect(isElementInert(bannerContainer)).toBe(true);

    reactiveProps.set('inert', false);
    flushSync();
    await tick();

    expect(isElementInert(bannerContainer)).toBe(false);
  });
});
