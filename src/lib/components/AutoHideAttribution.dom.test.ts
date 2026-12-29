import { flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import AutoHideAttribution from '#lib/components/AutoHideAttribution.svelte';
import { setupDomTestEnv } from '#lib/test-utils/dom.ts';
import { createReactiveBox } from '#lib/test-utils/reactive-props.svelte.ts';
import type { AutoHideAttributionFeature } from '#lib/utils/preference-format.ts';

const FEATURES: AutoHideAttributionFeature[] = [
  {
    id: 'pref-crypto',
    type: 'topic',
    label: 'topic:crypto',
    contribution: -1.4,
    active: true,
  },
  {
    id: 'pref-sponsored',
    type: 'phrase',
    label: 'phrase:sponsored',
    contribution: -1.1,
    active: true,
  },
];

describe('AutoHideAttribution.svelte guarded focus and offline behavior', () => {
  let activeCleanup: (() => void) | null = null;

  afterEach(() => {
    activeCleanup?.();
    activeCleanup = null;
  });

  function mountAttribution(
    initial: {
      features?: AutoHideAttributionFeature[];
      archivingPrefId?: string | null;
      offline?: boolean;
      showMemoryLink?: boolean;
      onArchive?: (
        feature: AutoHideAttributionFeature,
        trigger?: HTMLButtonElement | null,
      ) => void;
    } = {},
  ) {
    const env = setupDomTestEnv();
    const { window, document, container: target } = env;

    const featuresBox = createReactiveBox(initial.features ?? FEATURES);
    const archivingBox = createReactiveBox<string | null>(
      initial.archivingPrefId ?? null,
    );
    const offlineBox = createReactiveBox(initial.offline ?? false);
    const showMemoryLinkBox = createReactiveBox(initial.showMemoryLink ?? true);
    const onArchive = initial.onArchive ?? vi.fn();

    const instance = mount(AutoHideAttribution, {
      target,
      props: {
        get features() {
          return featuresBox.current;
        },
        get archivingPrefId() {
          return archivingBox.current;
        },
        get offline() {
          return offlineBox.current;
        },
        get showMemoryLink() {
          return showMemoryLinkBox.current;
        },
        onArchive,
      },
    });
    flushSync();

    activeCleanup = () => {
      void unmount(instance);
      env.cleanup();
    };

    return {
      window,
      document,
      target,
      featuresBox,
      archivingBox,
      offlineBox,
      showMemoryLinkBox,
      onArchive,
    };
  }

  it('describes matches without asserting the historical cause, including offline', () => {
    const ctx = mountAttribution({ offline: true });
    expect(ctx.target.textContent).toContain('Related preferences');
    expect(ctx.target.textContent).not.toContain('Hidden by');
    expect(ctx.target.querySelectorAll('[data-attribution-chip]')).toHaveLength(
      2,
    );
  });

  it('uses aria-disabled instead of native disabled, keeps focus while archiving, and blocks duplicate click/Enter/Space activations', async () => {
    const onArchive = vi.fn();
    const ctx = mountAttribution({ onArchive });

    const btn = ctx.target.querySelector<HTMLButtonElement>(
      '[data-pref-id="pref-crypto"] button',
    );
    expect(btn).not.toBeNull();
    expect(btn!.hasAttribute('disabled')).toBe(false);
    expect(btn!.getAttribute('aria-disabled')).toBe('false');
    expect(btn!.getAttribute('aria-busy')).toBe('false');

    btn!.focus();
    expect(ctx.document.activeElement).toBe(btn);

    // Begin archiving
    btn!.click();
    expect(onArchive).toHaveBeenCalledTimes(1);
    expect(onArchive).toHaveBeenCalledWith(FEATURES[0], btn);

    ctx.archivingBox.current = 'pref-crypto';
    flushSync();
    await tick();

    expect(btn!.hasAttribute('disabled')).toBe(false);
    expect(btn!.getAttribute('aria-disabled')).toBe('true');
    expect(btn!.getAttribute('aria-busy')).toBe('true');
    expect(ctx.document.activeElement).toBe(btn);

    // Duplicate click, Enter, and Space are blocked while archiving is in flight
    btn!.click();
    const enterEvent = new ctx.window.Event('keydown', {
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(enterEvent, 'key', { value: 'Enter' });
    btn!.dispatchEvent(enterEvent);
    expect(enterEvent.defaultPrevented).toBe(true);

    const spaceEvent = new ctx.window.Event('keydown', {
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(spaceEvent, 'key', { value: ' ' });
    btn!.dispatchEvent(spaceEvent);
    expect(spaceEvent.defaultPrevented).toBe(true);

    expect(onArchive).toHaveBeenCalledTimes(1);
    expect(ctx.document.activeElement).toBe(btn);
  });

  it('marks Archive aria-disabled when offline and still notifies onArchive for offline toast feedback', () => {
    const onArchive = vi.fn();
    const ctx = mountAttribution({ offline: true, onArchive });

    const btn = ctx.target.querySelector<HTMLButtonElement>(
      '[data-pref-id="pref-crypto"] button',
    );
    expect(btn).not.toBeNull();
    expect(btn!.hasAttribute('disabled')).toBe(false);
    expect(btn!.getAttribute('aria-disabled')).toBe('true');

    btn!.focus();
    btn!.click();
    expect(onArchive).toHaveBeenCalledTimes(1);
    expect(ctx.document.activeElement).toBe(btn);
  });

  it('respects showMemoryLink prop for inline vs banner layouts', () => {
    const ctx = mountAttribution({ showMemoryLink: false });
    const memoryLinks = [
      ...ctx.target.querySelectorAll<HTMLAnchorElement>('a'),
    ].filter((a) => a.textContent?.includes('Memory settings'));
    expect(memoryLinks).toHaveLength(0);

    ctx.showMemoryLinkBox.current = true;
    flushSync();
    const visibleMemoryLinks = [
      ...ctx.target.querySelectorAll<HTMLAnchorElement>('a'),
    ].filter((a) => a.textContent?.includes('Memory settings'));
    expect(visibleMemoryLinks).toHaveLength(1);
  });
});
