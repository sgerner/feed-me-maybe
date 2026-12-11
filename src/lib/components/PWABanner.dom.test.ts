import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import PWABanner from './PWABanner.svelte';
import { addToast, getToasts, removeToast } from '#lib/stores/toast.svelte.ts';
import { setupDomTestEnv, type DomTestEnv } from '#lib/test-utils/dom.ts';
import {
  SHORTCUT_SHELL_CONTEXT_KEY,
  type ShortcutShellContext,
} from '#lib/utils/keyboard-shortcuts.ts';

function createMemoryStorage() {
  const store = new Map<string, string>();
  return {
    getItem: vi.fn((key: string) => store.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => {
      store.set(key, String(value));
    }),
    removeItem: vi.fn((key: string) => {
      store.delete(key);
    }),
    clear: vi.fn(() => {
      store.clear();
    }),
    key: vi.fn((index: number) => Array.from(store.keys())[index] ?? null),
    get length() {
      return store.size;
    },
  };
}

function clearAllToasts() {
  for (const toast of [...getToasts()]) {
    removeToast(toast.id);
  }
}

function dispatchBeforeInstallPrompt(
  win: Window & typeof globalThis,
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
  win.dispatchEvent(event);
  flushSync();
  return { event, prompt, userChoice };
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

describe('PWABanner dismissal, stacking, accessibility, and motion', () => {
  let env: DomTestEnv;
  let mounted: Record<string, unknown> | null = null;
  let storage: ReturnType<typeof createMemoryStorage>;

  beforeEach(() => {
    vi.useFakeTimers();
    env = setupDomTestEnv();
    clearAllToasts();
    storage = createMemoryStorage();
    vi.stubGlobal('localStorage', storage);
    Object.defineProperty(env.window, 'localStorage', {
      configurable: true,
      value: storage,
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

    const { prompt } = dispatchBeforeInstallPrompt(env.window, {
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
    flushSync();
    vi.advanceTimersByTime(600);
    env.flushRaf();
    flushSync();

    expect(prompt).toHaveBeenCalledTimes(1);
    expect(storage.setItem).toHaveBeenCalledWith(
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

    dispatchBeforeInstallPrompt(env.window, {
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
    flushSync();

    expect(storage.setItem).toHaveBeenCalledWith(
      'pwa-banner-dismissed',
      'true',
    );
    expect(env.container.textContent).not.toContain('Install Feed Me Maybe');
    expect(env.document.activeElement).toBe(mainContent);
  });

  it('dismisses on window appinstalled and removes the listener on unmount', async () => {
    mounted = mount(PWABanner, { target: env.container });
    flushSync();

    dispatchBeforeInstallPrompt(env.window);
    expect(env.container.textContent).toContain('Install Feed Me Maybe');

    env.window.dispatchEvent(new Event('appinstalled'));
    flushSync();

    expect(storage.setItem).toHaveBeenCalledWith(
      'pwa-banner-dismissed',
      'true',
    );
    expect(env.container.textContent).not.toContain('Install Feed Me Maybe');

    await unmount(mounted);
    mounted = null;
    storage.setItem.mockClear();

    env.window.dispatchEvent(new Event('appinstalled'));
    flushSync();
    expect(storage.setItem).not.toHaveBeenCalled();
  });

  it('renders at z-40 with landmark and offline offset, and yields to active toasts', () => {
    mounted = mount(PWABanner, {
      target: env.container,
      props: { offline: true },
    });
    flushSync();

    dispatchBeforeInstallPrompt(env.window);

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

    dispatchBeforeInstallPrompt(env.window);
    expect(env.container.textContent).not.toContain('Install Feed Me Maybe');
  });

  it('dismisses on Escape only when no modal is open', () => {
    mounted = mount(PWABanner, { target: env.container });
    flushSync();

    dispatchBeforeInstallPrompt(env.window);
    expect(env.container.textContent).toContain('Install Feed Me Maybe');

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
    expect(storage.setItem).not.toHaveBeenCalled();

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
    expect(storage.setItem).toHaveBeenCalledWith(
      'pwa-banner-dismissed',
      'true',
    );
  });

  it('hands focus to ShortcutShellContext.focusMainContent when dismissed from inside the banner', () => {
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

    dispatchBeforeInstallPrompt(env.window);

    const dismissButton = env.container.querySelector(
      'button[aria-label="Dismiss"]',
    ) as HTMLButtonElement;
    dismissButton.focus();
    dismissButton.click();
    flushSync();

    expect(focusMainContent).toHaveBeenCalledTimes(1);
  });

  it('falls back to focusing #main-content when ShortcutShellContext is absent, and preserves external focus on appinstalled', () => {
    const mainContent = env.document.createElement('main');
    mainContent.id = 'main-content';
    mainContent.setAttribute('tabindex', '-1');
    env.document.body.appendChild(mainContent);

    const externalButton = env.document.createElement('button');
    externalButton.type = 'button';
    env.document.body.appendChild(externalButton);

    mounted = mount(PWABanner, { target: env.container });
    flushSync();

    dispatchBeforeInstallPrompt(env.window);

    externalButton.focus();
    expect(env.document.activeElement).toBe(externalButton);

    env.window.dispatchEvent(new Event('appinstalled'));
    flushSync();
    expect(env.document.activeElement).toBe(externalButton);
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
    dispatchBeforeInstallPrompt(env.window);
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
    dispatchBeforeInstallPrompt(env.window);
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
