import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ToggleButton from '#lib/components/ToggleButton.svelte';
import { setupDomTestEnv, type DomTestEnv } from '#lib/test-utils/dom.ts';

describe('ToggleButton client click guard and bindable buttonEl', () => {
  let env: DomTestEnv;

  beforeEach(() => {
    env = setupDomTestEnv();
  });

  afterEach(() => {
    env.cleanup();
  });

  it('binds buttonEl, invokes onclick when active, and blocks pointer + keyboard activations while busy or disabled', async () => {
    const wrap = env.document.createElement('div');
    wrap.id = 'wrap';
    const target = env.document.createElement('div');
    target.id = 'target';
    wrap.appendChild(target);
    env.container.appendChild(wrap);

    const parentClick = vi.fn();
    wrap.addEventListener('click', parentClick);

    // Active ToggleButton invokes onclick and binds buttonEl
    const onToggleActive = vi.fn();
    let boundActive: HTMLButtonElement | null = null;
    const activeInst = mount(ToggleButton, {
      target,
      props: {
        get buttonEl() {
          return boundActive;
        },
        set buttonEl(el: HTMLButtonElement | null) {
          boundActive = el;
        },
        pressed: false,
        busy: false,
        disabled: false,
        label: 'Save',
        accessibleLabel: 'Save article',
        onclick: () => onToggleActive(),
      },
    });
    flushSync();
    expect(boundActive).not.toBeNull();
    expect(boundActive).toBe(target.querySelector('button'));

    const okEvent = new Event('click', { bubbles: true, cancelable: true });
    boundActive!.dispatchEvent(okEvent);
    flushSync();
    expect(onToggleActive).toHaveBeenCalledTimes(1);
    expect(parentClick).toHaveBeenCalledTimes(1);
    await unmount(activeInst);

    // Busy & disabled ToggleButtons block onclick + Enter/Space, preventDefault, and stopPropagation
    for (const inactiveProps of [
      { busy: true, disabled: false },
      { busy: false, disabled: true },
    ]) {
      target.innerHTML = '';
      parentClick.mockClear();
      const onToggleInactive = vi.fn();
      let boundInactive: HTMLButtonElement | null = null;
      const inactiveInst = mount(ToggleButton, {
        target,
        props: {
          get buttonEl() {
            return boundInactive;
          },
          set buttonEl(el: HTMLButtonElement | null) {
            boundInactive = el;
          },
          pressed: true,
          ...inactiveProps,
          label: 'Save',
          accessibleLabel: 'Save article',
          onclick: () => onToggleInactive(),
        },
      });
      flushSync();
      const inactiveButton = boundInactive as HTMLButtonElement | null;
      expect(inactiveButton).not.toBeNull();
      expect(inactiveButton!.hasAttribute('disabled')).toBe(false);
      expect(inactiveButton!.getAttribute('aria-disabled')).toBe('true');
      expect(inactiveButton!.getAttribute('aria-busy')).toBe(
        inactiveProps.busy ? 'true' : 'false',
      );

      const blockedEv = new Event('click', {
        bubbles: true,
        cancelable: true,
      });
      inactiveButton!.dispatchEvent(blockedEv);
      flushSync();
      expect(blockedEv.defaultPrevented).toBe(true);
      expect(onToggleInactive).not.toHaveBeenCalled();
      expect(parentClick).not.toHaveBeenCalled();

      for (const key of ['Enter', ' ']) {
        const keyEv = Object.assign(
          new Event('keydown', { bubbles: true, cancelable: true }),
          { key },
        );
        inactiveButton!.dispatchEvent(keyEv);
        expect(keyEv.defaultPrevented).toBe(true);
      }
      await unmount(inactiveInst);
    }
  });
});
