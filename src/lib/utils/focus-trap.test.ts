import { parseHTML } from 'linkedom';
import { tick } from 'svelte';
import { afterEach, describe, expect, it, vi, type Mock } from 'vitest';
import {
  attachFocusTrap,
  getFocusableElements,
  handleFocusTrapKeydown,
  restoreFocus,
  type FocusTrapDocument,
} from './focus-trap';

function createTestDom(markup: string) {
  const { document } = parseHTML(
    `<!doctype html><html><body>${markup}</body></html>`,
  );
  let activeElement: Element | null = document.body;
  const listeners = new Map<string, Set<(event: KeyboardEvent) => void>>();

  const installFocus = (root: ParentNode) => {
    const allElements = [
      ...(root instanceof Object && 'focus' in root
        ? [root as unknown as HTMLElement]
        : []),
      ...Array.from(root.querySelectorAll<HTMLElement>('*')),
    ];
    for (const element of allElements) {
      Object.defineProperty(element, 'getClientRects', {
        configurable: true,
        value: () =>
          element.hasAttribute('hidden') ? [] : [{ width: 100, height: 24 }],
      });
      element.focus = vi.fn(() => {
        activeElement = element;
      });
    }
  };

  installFocus(document.body);

  const doc: FocusTrapDocument = {
    get activeElement() {
      return activeElement;
    },
    addEventListener(type, listener) {
      let bucket = listeners.get(type);
      if (!bucket) {
        bucket = new Set();
        listeners.set(type, bucket);
      }
      bucket.add(listener);
    },
    removeEventListener(type, listener) {
      listeners.get(type)?.delete(listener);
    },
  };

  const dispatchKeydown = (key: string, init: { shiftKey?: boolean } = {}) => {
    const event = {
      key,
      shiftKey: Boolean(init.shiftKey),
      preventDefault: vi.fn(),
    };
    for (const listener of listeners.get('keydown') ?? []) {
      listener(event as unknown as KeyboardEvent);
    }
    return event;
  };

  return {
    document,
    doc,
    setActiveElement(element: Element | null) {
      activeElement = element;
    },
    dispatchKeydown,
  };
}

describe('focus-trap utilities', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('queries focusable elements with optional summary support and skips hidden, inert, or negative-tabindex controls', () => {
    const { document } = createTestDom(`
      <div id="trap">
        <a id="link" href="/feeds">Feeds</a>
        <a id="neg-link" href="/skip" tabindex="-1">Skip link</a>
        <a>Missing href</a>
        <button id="disabled-btn" disabled>Disabled</button>
        <button id="option-btn" type="button" role="option" tabindex="-1">Option</button>
        <details><summary id="more">More</summary></details>
        <details><summary id="neg-summary" tabindex="-1">Skip summary</summary></details>
        <input id="input" />
        <input id="neg-input" tabindex="-1" />
        <button id="hidden-btn" hidden>Hidden</button>
        <div hidden><button id="inside-hidden">Inside hidden</button></div>
        <button id="inert-btn" inert>Inert</button>
        <div inert><button id="inside-inert">Inside inert</button></div>
        <div id="prop-inert-wrap"><button id="inside-prop-inert">Inside prop inert</button></div>
        <div aria-hidden="true"><button id="inside-aria-hidden">Inside aria-hidden</button></div>
        <div id="neg-tab" tabindex="-1">Skip</div>
        <div id="zero-tab" tabindex="0">Custom</div>
      </div>
    `);

    const propInertWrap = document.getElementById(
      'prop-inert-wrap',
    ) as HTMLElement & { inert?: boolean };
    propInertWrap.inert = true;

    const trap = document.getElementById('trap') as HTMLElement;

    expect(getFocusableElements(trap).map((el) => el.id)).toEqual([
      'link',
      'input',
      'zero-tab',
    ]);
    expect(
      getFocusableElements(trap, { includeSummary: true }).map((el) => el.id),
    ).toEqual(['link', 'more', 'input', 'zero-tab']);
  });

  it('ignores Escape and Tab keydowns when event.defaultPrevented is true', () => {
    const { document, doc, setActiveElement } = createTestDom(`
      <button id="outside">Outside</button>
      <div id="dialog" tabindex="-1">
        <button id="first">First</button>
        <button id="last">Last</button>
      </div>
    `);

    const outside = document.getElementById('outside') as HTMLElement;
    const dialog = document.getElementById('dialog') as HTMLElement;
    const last = document.getElementById('last') as HTMLElement;
    const onEscape = vi.fn();

    const preventedEscape = {
      key: 'Escape',
      shiftKey: false,
      defaultPrevented: true,
      preventDefault: vi.fn(),
    };
    expect(
      handleFocusTrapKeydown(preventedEscape, {
        container: dialog,
        onEscape,
        doc,
      }),
    ).toBe(false);
    expect(preventedEscape.preventDefault).not.toHaveBeenCalled();
    expect(onEscape).not.toHaveBeenCalled();

    setActiveElement(outside);
    const preventedTabFromOutside = {
      key: 'Tab',
      shiftKey: false,
      defaultPrevented: true,
      preventDefault: vi.fn(),
    };
    expect(
      handleFocusTrapKeydown(preventedTabFromOutside, {
        container: dialog,
        doc,
      }),
    ).toBe(false);
    expect(preventedTabFromOutside.preventDefault).not.toHaveBeenCalled();
    expect(doc.activeElement).toBe(outside);

    setActiveElement(last);
    const preventedWrapTab = {
      key: 'Tab',
      shiftKey: false,
      defaultPrevented: true,
      preventDefault: vi.fn(),
    };
    expect(
      handleFocusTrapKeydown(preventedWrapTab, {
        container: dialog,
        doc,
      }),
    ).toBe(false);
    expect(preventedWrapTab.preventDefault).not.toHaveBeenCalled();
    expect(doc.activeElement).toBe(last);
  });

  it('handles Escape and wraps Tab / Shift+Tab across first, last, outside, and container flags', () => {
    const { document, doc, setActiveElement } = createTestDom(`
      <button id="outside">Outside</button>
      <div id="dialog" tabindex="-1">
        <button id="first">First</button>
        <button id="middle">Middle</button>
        <button id="last">Last</button>
      </div>
    `);

    const outside = document.getElementById('outside') as HTMLElement;
    const dialog = document.getElementById('dialog') as HTMLElement;
    const first = document.getElementById('first') as HTMLElement;
    const middle = document.getElementById('middle') as HTMLElement;
    const last = document.getElementById('last') as HTMLElement;
    const onEscape = vi.fn();

    const makeKey = (key: string, shiftKey = false) => ({
      key,
      shiftKey,
      preventDefault: vi.fn(),
    });

    // Escape invokes callback and prevents default
    const escEvent = makeKey('Escape');
    expect(
      handleFocusTrapKeydown(escEvent, { container: dialog, onEscape, doc }),
    ).toBe(true);
    expect(escEvent.preventDefault).toHaveBeenCalledOnce();
    expect(onEscape).toHaveBeenCalledOnce();

    // Outside focus pulls into first on Tab and last on Shift+Tab
    setActiveElement(outside);
    const tabFromOutside = makeKey('Tab');
    expect(
      handleFocusTrapKeydown(tabFromOutside, { container: dialog, doc }),
    ).toBe(true);
    expect(tabFromOutside.preventDefault).toHaveBeenCalledOnce();
    expect(doc.activeElement).toBe(first);

    setActiveElement(outside);
    const shiftTabFromOutside = makeKey('Tab', true);
    expect(
      handleFocusTrapKeydown(shiftTabFromOutside, { container: dialog, doc }),
    ).toBe(true);
    expect(doc.activeElement).toBe(last);

    // Middle element allows native Tab progression
    setActiveElement(middle);
    const middleTab = makeKey('Tab');
    expect(handleFocusTrapKeydown(middleTab, { container: dialog, doc })).toBe(
      false,
    );
    expect(middleTab.preventDefault).not.toHaveBeenCalled();

    // Last -> First on Tab, First -> Last on Shift+Tab
    setActiveElement(last);
    expect(
      handleFocusTrapKeydown(makeKey('Tab'), { container: dialog, doc }),
    ).toBe(true);
    expect(doc.activeElement).toBe(first);

    expect(
      handleFocusTrapKeydown(makeKey('Tab', true), { container: dialog, doc }),
    ).toBe(true);
    expect(doc.activeElement).toBe(last);

    // Container wrap flags: modal defaults wrap both directions
    setActiveElement(dialog);
    expect(
      handleFocusTrapKeydown(makeKey('Tab'), { container: dialog, doc }),
    ).toBe(true);
    expect(doc.activeElement).toBe(first);

    setActiveElement(dialog);
    expect(
      handleFocusTrapKeydown(makeKey('Tab', true), { container: dialog, doc }),
    ).toBe(true);
    expect(doc.activeElement).toBe(last);

    // Lightbox configuration: backward container wrap enabled, forward disabled
    setActiveElement(dialog);
    const lightboxForwardTab = makeKey('Tab');
    expect(
      handleFocusTrapKeydown(lightboxForwardTab, {
        container: dialog,
        wrapContainerBackward: true,
        wrapContainerForward: false,
        doc,
      }),
    ).toBe(false);
    expect(lightboxForwardTab.preventDefault).not.toHaveBeenCalled();

    const lightboxBackwardTab = makeKey('Tab', true);
    expect(
      handleFocusTrapKeydown(lightboxBackwardTab, {
        container: dialog,
        wrapContainerBackward: true,
        wrapContainerForward: false,
        doc,
      }),
    ).toBe(true);
    expect(doc.activeElement).toBe(last);

    // Sidebar configuration: both container wrap flags disabled
    setActiveElement(dialog);
    expect(
      handleFocusTrapKeydown(makeKey('Tab', true), {
        container: dialog,
        wrapContainerBackward: false,
        wrapContainerForward: false,
        doc,
      }),
    ).toBe(false);
  });

  it('keeps focus on an empty container when Tab is pressed', () => {
    const { document, doc } = createTestDom(
      '<div id="empty-dialog" tabindex="-1"><button disabled>Nope</button></div>',
    );
    const emptyDialog = document.getElementById('empty-dialog') as HTMLElement;
    const tabEvent = { key: 'Tab', shiftKey: false, preventDefault: vi.fn() };

    expect(
      handleFocusTrapKeydown(tabEvent, { container: emptyDialog, doc }),
    ).toBe(true);
    expect(tabEvent.preventDefault).toHaveBeenCalledOnce();
    expect(emptyDialog.focus).toHaveBeenCalledOnce();
    expect(doc.activeElement).toBe(emptyDialog);
  });

  it('supports requestAnimationFrame and tick initial focus modes and cancels pending focus on teardown', async () => {
    const rafQueue: FrameRequestCallback[] = [];
    vi.stubGlobal(
      'requestAnimationFrame',
      vi.fn((cb: FrameRequestCallback) => {
        rafQueue.push(cb);
        return rafQueue.length;
      }),
    );
    vi.stubGlobal(
      'cancelAnimationFrame',
      vi.fn((id: number) => {
        rafQueue[id - 1] = () => undefined;
      }),
    );

    const { document, doc, dispatchKeydown } = createTestDom(`
      <button id="opener">Open</button>
      <div id="modal" tabindex="-1">
        <details><summary id="summary">Section</summary></details>
        <button id="inside">Action</button>
      </div>
    `);
    const opener = document.getElementById('opener') as HTMLElement;
    const modal = document.getElementById('modal') as HTMLElement;
    const summary = document.getElementById('summary') as HTMLElement;
    opener.focus();

    // RAF container initial focus + keydown listener teardown
    const onEscape = vi.fn();
    const cleanupRaf = attachFocusTrap({
      container: () => modal,
      initialFocus: 'container',
      initialFocusTiming: 'raf',
      onEscape,
      doc,
    });
    expect(doc.activeElement).toBe(opener);
    rafQueue[0]?.(16);
    expect(doc.activeElement).toBe(modal);

    const esc = dispatchKeydown('Escape');
    expect(esc.preventDefault).toHaveBeenCalledOnce();
    expect(onEscape).toHaveBeenCalledOnce();

    cleanupRaf();
    expect(doc.activeElement).toBe(opener);

    // Listener is removed after cleanup
    onEscape.mockClear();
    dispatchKeydown('Escape');
    expect(onEscape).not.toHaveBeenCalled();

    // Cancelled RAF before frame fires does not move focus
    const cleanupCancelledRaf = attachFocusTrap({
      container: modal,
      initialFocus: 'container',
      initialFocusTiming: 'raf',
      restoreFocus: false,
      doc,
    });
    cleanupCancelledRaf();
    rafQueue[1]?.(32);
    expect(doc.activeElement).toBe(opener);

    // Tick initial focus with first focusable + summary matching
    const cleanupTick = attachFocusTrap({
      container: modal,
      includeSummary: true,
      initialFocus: 'first',
      initialFocusTiming: 'tick',
      restoreFocus: false,
      doc,
    });
    await tick();
    expect(doc.activeElement).toBe(summary);
    cleanupTick();
    // restoreFocus: false leaves focus untouched on teardown
    expect(doc.activeElement).toBe(summary);
  });

  it('skips disconnected, inert, or hidden openers and falls back to fallbackFocus during restoration', () => {
    const { document, doc } = createTestDom(`
      <aside id="sidebar" inert>
        <button id="inert-opener">Mobile Link</button>
      </aside>
      <div hidden>
        <button id="hidden-opener">Hidden Link</button>
      </div>
      <main id="main" tabindex="-1">
        <button id="opener">Add Feed</button>
      </main>
      <div id="modal" tabindex="-1"></div>
    `);

    const main = document.getElementById('main') as HTMLElement;
    const opener = document.getElementById('opener') as HTMLElement;
    const inertOpener = document.getElementById('inert-opener') as HTMLElement;
    const hiddenOpener = document.getElementById(
      'hidden-opener',
    ) as HTMLElement;
    const modal = document.getElementById('modal') as HTMLElement;

    opener.focus();
    const cleanup = attachFocusTrap({
      container: modal,
      initialFocus: false,
      previouslyFocused: opener,
      fallbackFocus: () => main,
      doc,
    });

    // Disconnect opener before closing the modal
    opener.remove();
    expect(opener.isConnected).toBe(false);
    (opener.focus as Mock<(...args: any[]) => any>).mockClear();

    cleanup();
    expect(opener.focus).not.toHaveBeenCalled();
    expect(main.focus).toHaveBeenCalledOnce();
    expect(doc.activeElement).toBe(main);

    // Inert ancestor opener falls back cleanly to main
    (main.focus as Mock<(...args: any[]) => any>).mockClear();
    (inertOpener.focus as Mock<(...args: any[]) => any>).mockClear();
    const cleanupInert = attachFocusTrap({
      container: modal,
      initialFocus: false,
      previouslyFocused: inertOpener,
      fallbackFocus: () => main,
      doc,
    });
    cleanupInert();
    expect(inertOpener.focus).not.toHaveBeenCalled();
    expect(main.focus).toHaveBeenCalledOnce();
    expect(doc.activeElement).toBe(main);

    // Hidden ancestor opener falls back cleanly to main
    (main.focus as Mock<(...args: any[]) => any>).mockClear();
    (hiddenOpener.focus as Mock<(...args: any[]) => any>).mockClear();
    expect(restoreFocus(hiddenOpener, () => main)).toBe(true);
    expect(hiddenOpener.focus).not.toHaveBeenCalled();
    expect(main.focus).toHaveBeenCalledOnce();

    // Direct restoreFocus helper returns false when both target and fallback are unavailable
    expect(restoreFocus(opener)).toBe(false);
    expect(restoreFocus(inertOpener)).toBe(false);
  });

  it('evaluates MaybeGetter<boolean> restoreFocus at cleanup time so callers can suppress or allow opener restoration dynamically', () => {
    const { document, doc } = createTestDom(`
      <button id="opener">Preview Selectors</button>
      <div id="modal" tabindex="-1">
        <button id="save">Save Rules</button>
      </div>
      <input id="candidate-radio" type="radio" />
    `);

    const opener = document.getElementById('opener') as HTMLElement;
    const modal = document.getElementById('modal') as HTMLElement;
    const candidateRadio = document.getElementById(
      'candidate-radio',
    ) as HTMLElement;

    // 1. Suppressing restoreFocus dynamically before cleanup preserves focus handed off to candidate radio
    let shouldRestore = true;
    opener.focus();
    const cleanupSuppressed = attachFocusTrap({
      container: modal,
      initialFocus: false,
      restoreFocus: () => shouldRestore,
      doc,
    });

    candidateRadio.focus();
    expect(doc.activeElement).toBe(candidateRadio);
    shouldRestore = false;
    cleanupSuppressed();
    expect(doc.activeElement).toBe(candidateRadio);

    // 2. Keeping restoreFocus getter true restores focus to opener captured at setup (even if initially false)
    let allowRestoreLater = false;
    opener.focus();
    const cleanupRestored = attachFocusTrap({
      container: modal,
      initialFocus: false,
      restoreFocus: () => allowRestoreLater,
      doc,
    });

    modal.focus();
    expect(doc.activeElement).toBe(modal);
    allowRestoreLater = true;
    cleanupRestored();
    expect(doc.activeElement).toBe(opener);
  });
});
