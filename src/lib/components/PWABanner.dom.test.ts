import { flushSync, mount, tick, unmount } from 'svelte';
import { SvelteMap } from 'svelte/reactivity';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import PWABanner from './PWABanner.svelte';
import { addToast, getToasts, removeToast } from '#lib/stores/toast.svelte.ts';
import { setupDomTestEnv, type DomTestEnv } from '#lib/test-utils/dom.ts';
import {
  SHORTCUT_SHELL_CONTEXT_KEY,
  type ShortcutShellContext,
} from '#lib/utils/keyboard-shortcuts.ts';

function isElementInert(el: Element | null): boolean {
  if (!el) return false;
  return (
    Boolean((el as HTMLElement & { inert?: boolean }).inert) ||
    el.hasAttribute('inert')
  );
}

function clearAllToasts() {
  for (const toast of [...getToasts()]) {
    removeToast(toast.id);
  }
}

describe('PWABanner restricted localStorage handling', () => {
  let env: DomTestEnv;
  let mounted: Record<string, unknown> | null = null;

  beforeEach(() => {
    vi.useFakeTimers();
    env = setupDomTestEnv();
    clearAllToasts();
  });

  afterEach(async () => {
    if (mounted) {
      await unmount(mounted);
      mounted = null;
    }
    clearAllToasts();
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

describe('PWABanner dismissal, stacking, accessibility, and motion (#506 reconciliation)', () => {
  let env: DomTestEnv;
  let mounted: Record<string, unknown> | null = null;
  let storageMap: Map<string, string>;
  let storageStub: {
    readonly length: number;
    key: (index: number) => string | null;
    getItem: ReturnType<typeof vi.fn>;
    setItem: ReturnType<typeof vi.fn>;
    removeItem: ReturnType<typeof vi.fn>;
    clear: ReturnType<typeof vi.fn>;
  };

  function dispatchBeforeInstallPrompt(
    overrides: {
      prompt?: () => void | Promise<void>;
      userChoice?: Promise<{ outcome: 'accepted' | 'dismissed' }>;
    } = {},
  ) {
    const prompt = overrides.prompt ?? vi.fn(() => Promise.resolve());
    const userChoice =
      overrides.userChoice ?? Promise.resolve({ outcome: 'accepted' as const });
    const event = Object.assign(
      new Event('beforeinstallprompt', { cancelable: true }),
      {
        prompt,
        userChoice,
      },
    );
    env.window.dispatchEvent(event);
    flushSync();
    return { event, prompt, userChoice };
  }

  beforeEach(() => {
    vi.useFakeTimers();
    env = setupDomTestEnv();
    clearAllToasts();
    storageMap = new Map<string, string>();
    storageStub = {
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
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(
      'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/126.0.0.0 Mobile Safari/537.36',
    );
  });

  afterEach(async () => {
    if (mounted) {
      await unmount(mounted);
      mounted = null;
    }
    clearAllToasts();
    env.cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('dismisses without showing manual steps when an Android user declines the install prompt', async () => {
    mounted = mount(PWABanner, { target: env.container });
    flushSync();

    const { prompt } = dispatchBeforeInstallPrompt({
      userChoice: Promise.resolve({ outcome: 'dismissed' }),
    });

    const installButton = Array.from(
      env.container.querySelectorAll('button'),
    ).find((btn) => btn.textContent?.includes('Install Now')) as
      HTMLButtonElement | undefined;
    expect(installButton).toBeTruthy();

    installButton!.click();
    await Promise.resolve();
    await Promise.resolve();
    await tick();
    flushSync();
    vi.advanceTimersByTime(600);
    env.flushRaf();
    flushSync();

    expect(prompt).toHaveBeenCalledTimes(1);
    expect(storageStub.setItem).toHaveBeenCalledWith(
      'pwa-banner-dismissed',
      'true',
    );
    expect(env.container.textContent).not.toContain('Install Feed Me Maybe');
    expect(env.container.textContent).not.toContain('menu icon');
  });

  it('clears deferredPrompt, dismisses cleanly, and hands focus back when prompt() rejects', async () => {
    const mainContent = env.document.createElement('main');
    mainContent.id = 'main-content';
    mainContent.setAttribute('tabindex', '-1');
    env.document.body.appendChild(mainContent);

    mounted = mount(PWABanner, { target: env.container });
    flushSync();

    dispatchBeforeInstallPrompt({
      prompt: vi.fn(() => Promise.reject(new Error('Prompt failed'))),
    });

    const installButton = Array.from(
      env.container.querySelectorAll('button'),
    ).find((btn) => btn.textContent?.includes('Install Now')) as
      HTMLButtonElement | undefined;
    expect(installButton).toBeTruthy();

    installButton!.focus();
    expect(env.document.activeElement).toBe(installButton);

    installButton!.click();
    await Promise.resolve();
    await Promise.resolve();
    await tick();
    flushSync();
    await tick();

    expect(storageStub.setItem).toHaveBeenCalledWith(
      'pwa-banner-dismissed',
      'true',
    );
    expect(env.container.textContent).not.toContain('Install Feed Me Maybe');
    expect(env.document.activeElement).toBe(mainContent);
  });

  it('dismisses on window appinstalled and removes the listener on unmount', async () => {
    mounted = mount(PWABanner, { target: env.container });
    flushSync();

    dispatchBeforeInstallPrompt();
    expect(env.container.textContent).toContain('Install Feed Me Maybe');

    env.window.dispatchEvent(new Event('appinstalled'));
    flushSync();

    expect(storageStub.setItem).toHaveBeenCalledWith(
      'pwa-banner-dismissed',
      'true',
    );
    expect(env.container.textContent).not.toContain('Install Feed Me Maybe');

    await unmount(mounted);
    mounted = null;
    storageStub.setItem.mockClear();

    env.window.dispatchEvent(new Event('appinstalled'));
    flushSync();
    expect(storageStub.setItem).not.toHaveBeenCalled();
  });

  it('renders at z-40 with landmark and offline offset, and yields to active toasts', () => {
    mounted = mount(PWABanner, {
      target: env.container,
      props: { offline: true },
    });
    flushSync();

    dispatchBeforeInstallPrompt();

    const region = env.container.querySelector(
      '[role="region"][aria-label="Install Feed Me Maybe"]',
    ) as HTMLDivElement | null;
    expect(region).toBeTruthy();
    expect(region!.className).toContain('z-40');
    expect(region!.className).not.toContain('z-[100]');
    expect(region!.className).toContain('--fmm-mobile-nav-height');
    expect(region!.className).toContain('--fmm-mobile-status-height');
    expect(region!.className).toContain('env(safe-area-inset-bottom)');

    addToast('Article marked as read', 'info', 3000);
    flushSync();
    expect(
      env.container.querySelector(
        '[role="region"][aria-label="Install Feed Me Maybe"]',
      ),
    ).toBeNull();

    clearAllToasts();
    flushSync();
    expect(
      env.container.querySelector(
        '[role="region"][aria-label="Install Feed Me Maybe"]',
      ),
    ).toBeTruthy();
  });

  it('hides while suppressed prop is true', () => {
    mounted = mount(PWABanner, {
      target: env.container,
      props: { suppressed: true },
    });
    flushSync();

    dispatchBeforeInstallPrompt();
    expect(env.container.textContent).not.toContain('Install Feed Me Maybe');
  });

  it('dismisses on Escape only when no modal is open and banner is not inert', () => {
    const reactiveProps = new SvelteMap<string, boolean>([['inert', false]]);
    mounted = mount(PWABanner, {
      target: env.container,
      props: {
        get inert() {
          return reactiveProps.get('inert') ?? false;
        },
      },
    });
    flushSync();

    dispatchBeforeInstallPrompt();
    expect(env.container.textContent).toContain('Install Feed Me Maybe');

    // Guarded when inert is true
    reactiveProps.set('inert', true);
    flushSync();
    env.document.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      }),
    );
    flushSync();
    expect(env.container.textContent).toContain('Install Feed Me Maybe');
    expect(storageStub.setItem).not.toHaveBeenCalled();

    reactiveProps.set('inert', false);
    flushSync();

    // Guarded when a modal is open
    const modal = env.document.createElement('div');
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    env.document.body.appendChild(modal);

    env.document.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      }),
    );
    flushSync();
    expect(env.container.textContent).toContain('Install Feed Me Maybe');
    expect(storageStub.setItem).not.toHaveBeenCalled();

    modal.remove();

    const escapeEvent = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    });
    env.document.dispatchEvent(escapeEvent);
    flushSync();

    expect(escapeEvent.defaultPrevented).toBe(true);
    expect(env.container.textContent).not.toContain('Install Feed Me Maybe');
    expect(storageStub.setItem).toHaveBeenCalledWith(
      'pwa-banner-dismissed',
      'true',
    );
  });

  it('hands focus to ShortcutShellContext.focusMainContent when dismissed from inside the banner without fallbackFocusTarget', async () => {
    const focusMainContent = vi.fn();
    const shortcutShell: ShortcutShellContext = {
      registerViewHandler: vi.fn(() => () => undefined),
      focusMainContent,
    };

    mounted = mount(PWABanner, {
      target: env.container,
      context: new Map([[SHORTCUT_SHELL_CONTEXT_KEY, shortcutShell]]),
    });
    flushSync();

    dispatchBeforeInstallPrompt();

    const dismissButton = env.container.querySelector(
      'button[aria-label="Dismiss"]',
    ) as HTMLButtonElement;
    dismissButton.focus();
    dismissButton.click();
    flushSync();
    await tick();

    expect(focusMainContent).toHaveBeenCalledTimes(1);
  });

  it('preserves external focus on appinstalled', async () => {
    const mainContent = env.document.createElement('main');
    mainContent.id = 'main-content';
    mainContent.setAttribute('tabindex', '-1');
    env.document.body.appendChild(mainContent);

    const externalButton = env.document.createElement('button');
    externalButton.type = 'button';
    env.document.body.appendChild(externalButton);

    mounted = mount(PWABanner, { target: env.container });
    flushSync();

    dispatchBeforeInstallPrompt();

    externalButton.focus();
    expect(env.document.activeElement).toBe(externalButton);

    env.window.dispatchEvent(new Event('appinstalled'));
    flushSync();
    await tick();
    expect(env.document.activeElement).toBe(externalButton);
  });

  it('dismisses the banner and returns focus to fallback without stealing focus from an open modal', async () => {
    const fallback = env.document.createElement('main');
    fallback.id = 'main-content';
    fallback.tabIndex = -1;
    env.document.body.appendChild(fallback);

    const host = env.document.createElement('div');
    env.container.appendChild(host);

    // Phase 1: Dismissing from inside the banner with no modal open returns focus to fallback
    mounted = mount(PWABanner, {
      target: host,
      props: { fallbackFocusTarget: fallback },
    });
    flushSync();
    dispatchBeforeInstallPrompt();

    const dismissButton = host.querySelector(
      'button[aria-label="Dismiss"]',
    ) as HTMLButtonElement;
    expect(dismissButton).toBeTruthy();

    dismissButton.focus();
    expect(env.document.activeElement).toBe(dismissButton);

    const escapeEvent = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    });
    env.document.dispatchEvent(escapeEvent);
    flushSync();
    await tick();

    expect(escapeEvent.defaultPrevented).toBe(true);
    expect(
      host.querySelector('[role="region"][aria-label="Install Feed Me Maybe"]'),
    ).toBeNull();
    expect(env.document.activeElement).toBe(fallback);

    await unmount(mounted);
    mounted = null;
    storageMap.clear();

    // Phase 2: When a modal is open, dismissing the banner does not steal focus from the modal
    let resolveChoice!: (value: { outcome: 'accepted' | 'dismissed' }) => void;
    const userChoice = new Promise<{ outcome: 'accepted' | 'dismissed' }>(
      (resolve) => {
        resolveChoice = resolve;
      },
    );

    mounted = mount(PWABanner, {
      target: host,
      props: { fallbackFocusTarget: fallback },
    });
    flushSync();
    dispatchBeforeInstallPrompt({ userChoice });

    const installButton = Array.from(host.querySelectorAll('button')).find(
      (btn) => btn.textContent?.includes('Install Now'),
    ) as HTMLButtonElement;
    expect(installButton).toBeTruthy();

    installButton.focus();
    installButton.click();

    const modal = env.document.createElement('div');
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    const modalInput = env.document.createElement('input');
    modalInput.type = 'text';
    modal.appendChild(modalInput);
    env.document.body.appendChild(modal);
    modalInput.focus();
    expect(env.document.activeElement).toBe(modalInput);

    resolveChoice({ outcome: 'accepted' });
    await userChoice;
    await tick();
    flushSync();
    await tick();

    expect(
      host.querySelector('[role="region"][aria-label="Install Feed Me Maybe"]'),
    ).toBeNull();
    expect(env.document.activeElement).toBe(modalInput);

    modal.remove();
  });

  it('uses zero-duration, zero-offset fly transition when prefers-reduced-motion: reduce is active', async () => {
    let reducedMotion = false;
    const matchMediaSpy = vi
      .spyOn(env.window, 'matchMedia')
      .mockImplementation((query: string) => ({
        matches: query === '(prefers-reduced-motion: reduce)' && reducedMotion,
        media: query,
        onchange: null,
        addListener: () => undefined,
        removeListener: () => undefined,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        dispatchEvent: () => false,
      }));
    const animateSpy = vi.spyOn(Element.prototype, 'animate');

    // Default motion: fly animates with duration 500 and y: 100
    mounted = mount(PWABanner, { target: env.container });
    flushSync();
    dispatchBeforeInstallPrompt();
    await Promise.resolve();
    env.flushRaf();
    flushSync();

    expect(matchMediaSpy).toHaveBeenCalledWith(
      '(prefers-reduced-motion: reduce)',
    );
    expect(
      animateSpy.mock.calls.some(([keyframes, options]) => {
        const opts = options as KeyframeAnimationOptions | undefined;
        const frames = (keyframes ?? []) as Keyframe[];
        return (
          opts?.duration === 500 &&
          frames.some((frame) =>
            String(frame.transform ?? '').includes('100px'),
          )
        );
      }),
    ).toBe(true);

    await unmount(mounted);
    mounted = null;
    animateSpy.mockClear();

    // Reduced motion: duration 0 and y: 0 (no non-zero duration or 100px offset)
    reducedMotion = true;
    mounted = mount(PWABanner, { target: env.container });
    flushSync();
    dispatchBeforeInstallPrompt();
    await Promise.resolve();
    env.flushRaf();
    flushSync();

    expect(
      animateSpy.mock.calls.some(([keyframes, options]) => {
        const opts = options as KeyframeAnimationOptions | undefined;
        const frames = (keyframes ?? []) as Keyframe[];
        return (
          Number(opts?.duration ?? 0) > 0 ||
          frames.some((frame) =>
            String(frame.transform ?? '').includes('100px'),
          )
        );
      }),
    ).toBe(false);
  });
});
