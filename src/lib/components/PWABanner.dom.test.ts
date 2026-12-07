import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import PWABanner from './PWABanner.svelte';
import { setupDomTestEnv, type DomTestEnv } from '#lib/test-utils/dom.ts';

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
