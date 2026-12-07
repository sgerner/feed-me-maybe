import { createRawSnippet, flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FeedSyncOutcome } from '#lib/feeds.ts';
import { setupDomTestEnv, type DomTestEnv } from '#lib/test-utils/dom.ts';

const toastMocks = vi.hoisted(() => ({
  addToast: vi.fn(),
}));

vi.mock('#lib/stores/toast.svelte.ts', () => ({
  addToast: toastMocks.addToast,
}));

import PullToRefresh from './PullToRefresh.svelte';

function dispatchTouch(
  env: DomTestEnv,
  target: Element,
  type: 'touchstart' | 'touchmove' | 'touchend' | 'touchcancel',
  coords?: { screenX?: number; screenY: number },
): Event {
  const event = Object.assign(
    new env.window.Event(type, {
      bubbles: true,
      cancelable: true,
    }),
    coords
      ? {
          changedTouches: [
            {
              screenX: coords.screenX ?? 0,
              screenY: coords.screenY,
            },
          ],
          touches:
            type === 'touchend' || type === 'touchcancel'
              ? []
              : [
                  {
                    screenX: coords.screenX ?? 0,
                    screenY: coords.screenY,
                  },
                ],
        }
      : { changedTouches: [], touches: [] },
  );
  target.dispatchEvent(event);
  flushSync();
  return event;
}

describe('PullToRefresh touch angle lock, pinned syncing banner, and offline state', () => {
  let env: DomTestEnv;
  let mainEl: HTMLElement;
  let mounted: Record<string, unknown> | null = null;

  beforeEach(() => {
    toastMocks.addToast.mockReset();
    env = setupDomTestEnv();
    env.document.body.innerHTML = '<main></main>';
    mainEl = env.document.querySelector('main') as HTMLElement;
    Object.defineProperty(mainEl, 'scrollTop', {
      value: 0,
      writable: true,
      configurable: true,
    });
    mainEl.appendChild(env.container);
    vi.stubGlobal('navigator', { onLine: true });
    Object.defineProperty(env.window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: vi.fn((query: string) => ({
        matches: false,
        media: query,
      })),
    });
  });

  afterEach(async () => {
    if (mounted) {
      await unmount(mounted);
      mounted = null;
    }
    env.cleanup();
    vi.unstubAllGlobals();
  });

  function mountPullToRefresh(options: {
    onSync?: () => Promise<FeedSyncOutcome | boolean | void>;
    syncing?: boolean;
    disabled?: boolean;
    mobileOnly?: boolean;
    childHtml?: string;
  }) {
    const {
      onSync = vi.fn(async () => 'completed' as const),
      syncing = false,
      disabled = false,
      mobileOnly = false,
      childHtml = '<article class="article-card" data-testid="card">Story</article>',
    } = options;

    const children = createRawSnippet(() => ({
      render: () => childHtml,
    }));

    mounted = mount(PullToRefresh, {
      target: env.container,
      props: {
        onSync,
        syncing,
        disabled,
        mobileOnly,
        children,
      },
    });
    flushSync();

    const wrapper = env.container.querySelector(
      '[role="presentation"]',
    ) as HTMLElement;
    const banner = wrapper.firstElementChild as HTMLElement;
    const status = env.container.querySelector(
      '[role="status"]',
    ) as HTMLElement;
    return { wrapper, banner, status, onSync };
  }

  it('ignores horizontal card swipes with downward thumb drift at scrollTop <= 0 and active .article-swiping cards', async () => {
    const onSync = vi.fn(async () => 'completed' as const);
    const { wrapper, banner } = mountPullToRefresh({ onSync });
    const card = wrapper.querySelector('[data-testid="card"]') as HTMLElement;

    // 1. Single horizontal drag with downward thumb drift large enough to hit >=60px if unguarded (dx = -192, dy = 160 -> |dx| = 1.2 * |dy|)
    dispatchTouch(env, card, 'touchstart', { screenX: 250, screenY: 50 });
    const driftMove = dispatchTouch(env, card, 'touchmove', {
      screenX: 58,
      screenY: 210,
    });
    expect(driftMove.defaultPrevented).toBe(false);
    expect(banner.getAttribute('style')).toContain('height: 0px');
    dispatchTouch(env, card, 'touchend', { screenX: 58, screenY: 210 });
    await tick();
    expect(onSync).not.toHaveBeenCalled();

    // 2. Multi-step gesture: horizontal intent lock followed by steep downward thumb drift stays canceled
    dispatchTouch(env, card, 'touchstart', { screenX: 200, screenY: 40 });
    dispatchTouch(env, card, 'touchmove', { screenX: 170, screenY: 45 });
    dispatchTouch(env, card, 'touchmove', { screenX: 110, screenY: 240 });
    expect(banner.getAttribute('style')).toContain('height: 0px');
    dispatchTouch(env, card, 'touchend', { screenX: 110, screenY: 240 });
    await tick();
    expect(onSync).not.toHaveBeenCalled();

    // 3. Active .article-swiping class cancels pull even on pure vertical coordinates
    card.classList.add('article-swiping');
    dispatchTouch(env, card, 'touchstart', { screenX: 100, screenY: 20 });
    dispatchTouch(env, card, 'touchmove', { screenX: 100, screenY: 220 });
    expect(banner.getAttribute('style')).toContain('height: 0px');
    dispatchTouch(env, card, 'touchend', { screenX: 100, screenY: 220 });
    await tick();
    expect(onSync).not.toHaveBeenCalled();
  });

  it('pins the banner at 48px height and full opacity with a spinning icon and Syncing... until onSync settles', async () => {
    let resolveSync!: (outcome: FeedSyncOutcome) => void;
    const onSync = vi.fn(
      () =>
        new Promise<FeedSyncOutcome>((resolve) => {
          resolveSync = resolve;
        }),
    );

    const { wrapper, banner, status } = mountPullToRefresh({ onSync });

    dispatchTouch(env, wrapper, 'touchstart', { screenX: 120, screenY: 10 });
    const pullMove = dispatchTouch(env, wrapper, 'touchmove', {
      screenX: 124,
      screenY: 185,
    });
    expect(pullMove.defaultPrevented).toBe(true);
    expect(banner.getAttribute('style')).toContain('height: 70px');
    expect(banner.textContent?.trim()).toBe('Release to sync');

    // Release at pullDistance = 70 >= 60 -> banner stays pinned at 48px with opacity: 1 and spinner
    dispatchTouch(env, wrapper, 'touchend', { screenX: 124, screenY: 185 });
    await tick();
    flushSync();

    expect(onSync).toHaveBeenCalledTimes(1);
    expect(banner.getAttribute('style')).toContain('height: 48px');
    expect(banner.getAttribute('style')).toContain('opacity: 1');
    expect(banner.textContent?.trim()).toBe('Syncing...');
    expect(banner.querySelector('svg.animate-spin')).not.toBeNull();
    expect(status.textContent?.trim()).toBe('Syncing feeds.');

    // Resolve slow sync -> banner collapses to 0px and polite status announces completion
    resolveSync('completed');
    await Promise.resolve();
    await tick();
    flushSync();

    expect(banner.getAttribute('style')).toContain('height: 0px');
    expect(banner.getAttribute('style')).toContain('opacity: 0');
    expect(banner.querySelector('svg.animate-spin')).toBeNull();
    expect(status.textContent?.trim()).toBe('Feed sync finished.');
  });

  it('holds the banner at 48px with a spinner when syncing prop is true and excludes desktop viewports when mobileOnly is true', async () => {
    const { banner } = mountPullToRefresh({ syncing: true, mobileOnly: true });
    expect(banner.getAttribute('style')).toContain('height: 48px');
    expect(banner.getAttribute('style')).toContain('opacity: 1');
    expect(banner.textContent?.trim()).toBe('Syncing...');
    expect(banner.querySelector('svg.animate-spin')).not.toBeNull();
    expect(banner.className).toContain('md:hidden');

    await unmount(mounted!);
    mounted = null;
    env.container.innerHTML = '';

    Object.defineProperty(env.window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: vi.fn((query: string) => ({
        matches: query === '(min-width: 768px)',
        media: query,
      })),
    });

    const desktopOnSync = vi.fn(async () => 'completed' as const);
    const desktop = mountPullToRefresh({
      onSync: desktopOnSync,
      mobileOnly: true,
    });
    dispatchTouch(env, desktop.wrapper, 'touchstart', {
      screenX: 100,
      screenY: 10,
    });
    dispatchTouch(env, desktop.wrapper, 'touchmove', {
      screenX: 100,
      screenY: 220,
    });
    expect(desktop.banner.getAttribute('style')).toContain('height: 0px');
    dispatchTouch(env, desktop.wrapper, 'touchend', {
      screenX: 100,
      screenY: 220,
    });
    await tick();
    expect(desktopOnSync).not.toHaveBeenCalled();
  });

  it('displays Offline in the banner during a pull when navigator.onLine is false', () => {
    vi.stubGlobal('navigator', { onLine: false });
    const { wrapper, banner } = mountPullToRefresh({});

    dispatchTouch(env, wrapper, 'touchstart', { screenX: 80, screenY: 10 });
    dispatchTouch(env, wrapper, 'touchmove', { screenX: 80, screenY: 110 });
    expect(banner.getAttribute('style')).toContain('height: 40px');
    expect(banner.textContent?.trim()).toBe('Offline');

    dispatchTouch(env, wrapper, 'touchmove', { screenX: 80, screenY: 200 });
    expect(banner.getAttribute('style')).toContain('height: 76px');
    expect(banner.textContent?.trim()).toBe('Offline');
  });
});
