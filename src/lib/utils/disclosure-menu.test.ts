import { parseHTML } from 'linkedom';
import { describe, expect, it, vi } from 'vitest';
import {
  closeDisclosureMenu,
  disclosureMenu,
  focusDisclosureSummary,
  isDisclosureOpen,
} from './disclosure-menu.ts';

function setupDom(markup: string) {
  const parsed = parseHTML(
    `<!doctype html><html><body>${markup}</body></html>`,
  );
  const { document, window } = parsed;

  let currentActive: Element | null = document.body;
  Object.defineProperty(document, 'activeElement', {
    configurable: true,
    get: () => currentActive,
    set: (next: Element | null) => {
      currentActive = next;
    },
  });

  const wireFocusable = (root: ParentNode) => {
    const elements = root.querySelectorAll<HTMLElement>(
      'summary, button, a, input, [tabindex]',
    );
    for (const el of Array.from(elements)) {
      el.focus = vi.fn(() => {
        currentActive = el;
      });
    }
  };

  wireFocusable(document);

  function dispatchFocusOut(
    source: Element,
    relatedTarget: EventTarget | null,
  ) {
    const event = new window.Event('focusout', {
      bubbles: true,
      cancelable: false,
    }) as FocusEvent;
    Object.defineProperty(event, 'relatedTarget', {
      value: relatedTarget,
    });
    if (
      relatedTarget &&
      typeof (relatedTarget as HTMLElement).focus === 'function'
    ) {
      currentActive = relatedTarget as Element;
    } else if (relatedTarget === null) {
      currentActive = document.body;
    }
    source.dispatchEvent(event);
    return event;
  }

  function dispatchKeyDown(
    target: EventTarget,
    key: string,
    init: {
      shiftKey?: boolean;
      altKey?: boolean;
      ctrlKey?: boolean;
      metaKey?: boolean;
    } = {},
  ) {
    const event = new window.Event('keydown', {
      bubbles: true,
      cancelable: true,
    }) as KeyboardEvent;
    Object.defineProperties(event, {
      key: { value: key },
      shiftKey: { value: Boolean(init.shiftKey) },
      altKey: { value: Boolean(init.altKey) },
      ctrlKey: { value: Boolean(init.ctrlKey) },
      metaKey: { value: Boolean(init.metaKey) },
    });
    target.dispatchEvent(event);
    return event;
  }

  function dispatchPointerDown(target: EventTarget) {
    const event = new window.Event('pointerdown', {
      bubbles: true,
      cancelable: true,
    }) as PointerEvent;
    target.dispatchEvent(event);
    return event;
  }

  function openMenu(details: HTMLDetailsElement) {
    details.open = true;
    details.setAttribute('open', '');
    details.dispatchEvent(new window.Event('toggle'));
  }

  return {
    document: document as unknown as Document,
    window,
    dispatchFocusOut,
    dispatchKeyDown,
    dispatchPointerDown,
    openMenu,
  };
}

describe('disclosureMenu Svelte action and helpers', () => {
  it('closes an open details menu when focusout moves outside, while keeping it open for internal focus moves', () => {
    const { document, dispatchFocusOut, openMenu } = setupDom(`
      <article id="card-1">
        <details id="menu-1" data-article-overflow>
          <summary id="summary-1">More actions</summary>
          <div role="group">
            <button id="share-1" type="button">Share</button>
            <button id="read-1" type="button">Mark as read</button>
          </div>
        </details>
      </article>
      <article id="card-2">
        <a id="card-2-link" href="/articles/2">Second article</a>
      </article>
    `);

    const menu1 = document.getElementById('menu-1') as HTMLDetailsElement;
    const summary1 = document.getElementById('summary-1') as HTMLElement;
    const share1 = document.getElementById('share-1') as HTMLElement;
    const read1 = document.getElementById('read-1') as HTMLElement;
    const card2Link = document.getElementById('card-2-link') as HTMLElement;

    const action = disclosureMenu(menu1, {
      groupSelector: '[data-article-overflow]',
      doc: document,
    });

    openMenu(menu1);
    summary1.focus();

    // Tabbing between summary and internal buttons keeps menu open
    dispatchFocusOut(summary1, share1);
    expect(isDisclosureOpen(menu1)).toBe(true);

    dispatchFocusOut(share1, read1);
    expect(isDisclosureOpen(menu1)).toBe(true);

    // Tabbing out of the last item to the next card closes menu immediately
    dispatchFocusOut(read1, card2Link);
    expect(isDisclosureOpen(menu1)).toBe(false);
    expect(document.activeElement).toBe(card2Link);

    action.destroy();
  });

  it('ignores non-Tab focusout events with null relatedTarget, but closes on end-of-document Tab exit', () => {
    const onOpenChange = vi.fn();
    const { document, dispatchFocusOut, dispatchKeyDown, openMenu } = setupDom(`
      <details id="reader-more" data-reader-more>
        <summary id="reader-summary">More</summary>
        <div id="reader-more-actions" role="group">
          <button id="like-btn" type="button">Like</button>
          <button id="hide-btn" type="button">Hide</button>
        </div>
      </details>
    `);

    const readerMore = document.getElementById(
      'reader-more',
    ) as HTMLDetailsElement;
    const likeBtn = document.getElementById('like-btn') as HTMLElement;
    const hideBtn = document.getElementById('hide-btn') as HTMLElement;

    const action = disclosureMenu(readerMore, {
      onOpenChange,
      doc: document,
    });

    openMenu(readerMore);
    expect(onOpenChange).toHaveBeenLastCalledWith(true);

    // Disabled button or background blur without Tab (relatedTarget: null) keeps panel open
    likeBtn.focus();
    dispatchFocusOut(likeBtn, null);
    expect(isDisclosureOpen(readerMore)).toBe(true);

    // Tabbing past the final focusable control in the document closes the panel even if relatedTarget is null
    hideBtn.focus();
    dispatchKeyDown(hideBtn, 'Tab');
    dispatchFocusOut(hideBtn, null);
    expect(isDisclosureOpen(readerMore)).toBe(false);
    expect(onOpenChange).toHaveBeenLastCalledWith(false);

    action.destroy();
  });

  it('closes any other open [data-article-overflow] menu when a card overflow menu opens', () => {
    const { document, openMenu } = setupDom(`
      <details id="menu-1" data-article-overflow>
        <summary id="summary-1">More 1</summary>
        <button id="share-1" type="button">Share</button>
      </details>
      <details id="menu-2" data-article-overflow>
        <summary id="summary-2">More 2</summary>
        <button id="share-2" type="button">Share</button>
      </details>
    `);

    const menu1 = document.getElementById('menu-1') as HTMLDetailsElement;
    const menu2 = document.getElementById('menu-2') as HTMLDetailsElement;

    const action1 = disclosureMenu(menu1, {
      groupSelector: '[data-article-overflow]',
      doc: document,
    });
    const action2 = disclosureMenu(menu2, {
      groupSelector: '[data-article-overflow]',
      doc: document,
    });

    openMenu(menu1);
    expect(isDisclosureOpen(menu1)).toBe(true);
    expect(isDisclosureOpen(menu2)).toBe(false);

    openMenu(menu2);
    expect(isDisclosureOpen(menu1)).toBe(false);
    expect(isDisclosureOpen(menu2)).toBe(true);

    action1.destroy();
    action2.destroy();
  });

  it('resolves Escape from the focused details menu, stops propagation, closes that menu, and focuses summary', () => {
    const windowEscapeSpy = vi.fn();
    const { document, dispatchKeyDown } = setupDom(`
      <details id="menu-1" data-article-overflow open>
        <summary id="summary-1">More 1</summary>
        <button id="share-1" type="button">Share 1</button>
      </details>
      <details id="menu-2" data-article-overflow open>
        <summary id="summary-2">More 2</summary>
        <button id="share-2" type="button">Share 2</button>
      </details>
    `);

    document.addEventListener('keydown', windowEscapeSpy);

    const menu1 = document.getElementById('menu-1') as HTMLDetailsElement;
    const menu2 = document.getElementById('menu-2') as HTMLDetailsElement;
    const summary2 = document.getElementById('summary-2') as HTMLElement;
    const share2 = document.getElementById('share-2') as HTMLElement;

    const action1 = disclosureMenu(menu1, {
      groupSelector: '[data-article-overflow]',
      doc: document,
    });
    const action2 = disclosureMenu(menu2, {
      groupSelector: '[data-article-overflow]',
      doc: document,
    });

    share2.focus();
    const event = dispatchKeyDown(share2, 'Escape');

    expect(event.defaultPrevented).toBe(true);
    expect(isDisclosureOpen(menu2)).toBe(false);
    expect(isDisclosureOpen(menu1)).toBe(true);
    expect(summary2.focus).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(summary2);
    expect(windowEscapeSpy).not.toHaveBeenCalled();

    // Pressing Escape again while menu2 is closed allows parent/window handlers to run
    const closedEscape = dispatchKeyDown(summary2, 'Escape');
    expect(closedEscape.defaultPrevented).toBe(false);
    expect(windowEscapeSpy).toHaveBeenCalledOnce();

    action1.destroy();
    action2.destroy();
  });

  it('restores focus to summary on document-level Escape if focus dropped to BODY while menu remained open, unless a modal is open', () => {
    const onOpenChange = vi.fn();
    const { document, dispatchKeyDown, openMenu } = setupDom(`
      <details id="reader-more" data-reader-more>
        <summary id="reader-summary">More</summary>
        <div role="group">
          <button id="like-btn" type="button">Like</button>
        </div>
      </details>
      <div id="lightbox" role="dialog" aria-modal="true"></div>
    `);

    const readerMore = document.getElementById(
      'reader-more',
    ) as HTMLDetailsElement;
    const readerSummary = document.getElementById(
      'reader-summary',
    ) as HTMLElement;
    const lightbox = document.getElementById('lightbox') as HTMLElement;

    const action = disclosureMenu(readerMore, {
      onOpenChange,
      doc: document,
    });

    openMenu(readerMore);

    // While an aria-modal dialog is present, Escape does not steal from the modal
    const modalEscape = dispatchKeyDown(document.body, 'Escape');
    expect(modalEscape.defaultPrevented).toBe(false);
    expect(isDisclosureOpen(readerMore)).toBe(true);

    // Remove modal; now Escape on BODY closes the open menu and focuses summary
    lightbox.remove();
    const bodyEscape = dispatchKeyDown(document.body, 'Escape');
    expect(bodyEscape.defaultPrevented).toBe(true);
    expect(isDisclosureOpen(readerMore)).toBe(false);
    expect(onOpenChange).toHaveBeenLastCalledWith(false);
    expect(readerSummary.focus).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(readerSummary);

    action.destroy();
  });

  it('registers capture-phase pointerdown on document and closes open menus on outside pointerdown', () => {
    const { document, dispatchPointerDown, openMenu } = setupDom(`
      <button id="outside-save" type="button">Save</button>
      <details id="menu-1" data-article-overflow>
        <summary id="summary-1">More</summary>
        <div id="panel-1" role="group">
          <button id="inside-btn" type="button">A+</button>
        </div>
      </details>
    `);

    const addListenerSpy = vi.spyOn(document, 'addEventListener');
    const removeListenerSpy = vi.spyOn(document, 'removeEventListener');

    const outsideSave = document.getElementById('outside-save') as HTMLElement;
    const menu1 = document.getElementById('menu-1') as HTMLDetailsElement;
    const insideBtn = document.getElementById('inside-btn') as HTMLElement;

    const action = disclosureMenu(menu1, { doc: document });
    expect(addListenerSpy).toHaveBeenCalledWith(
      'pointerdown',
      expect.any(Function),
      true,
    );

    openMenu(menu1);

    // Clicking inside keeps panel open
    dispatchPointerDown(insideBtn);
    expect(isDisclosureOpen(menu1)).toBe(true);

    // Clicking outside closes panel
    dispatchPointerDown(outsideSave);
    expect(isDisclosureOpen(menu1)).toBe(false);

    action.destroy();
    expect(removeListenerSpy).toHaveBeenCalledWith(
      'pointerdown',
      expect.any(Function),
      true,
    );
  });

  it('closes details and focuses mounted summary via closeDisclosureMenu for in-place item actions', () => {
    const onOpenChange = vi.fn();
    const { document, openMenu } = setupDom(`
      <details id="menu-1" data-article-overflow>
        <summary id="summary-1">More actions</summary>
        <div role="group">
          <button id="share-btn" type="button">Share</button>
        </div>
      </details>
    `);

    const menu1 = document.getElementById('menu-1') as HTMLDetailsElement;
    const summary1 = document.getElementById('summary-1') as HTMLElement;
    const shareBtn = document.getElementById('share-btn') as HTMLElement;

    const action = disclosureMenu(menu1, {
      onOpenChange,
      doc: document,
    });

    openMenu(menu1);
    shareBtn.focus();

    const closed = closeDisclosureMenu(shareBtn);
    expect(closed).toBe(true);
    expect(isDisclosureOpen(menu1)).toBe(false);
    expect(onOpenChange).toHaveBeenLastCalledWith(false);
    expect(summary1.focus).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(summary1);

    expect(focusDisclosureSummary(null)).toBeNull();

    action.destroy();
  });

  it('forwards preventScroll options in focusDisclosureSummary and closeDisclosureMenu', () => {
    const onOpenChange = vi.fn();
    const { document, openMenu } = setupDom(`
      <details id="menu-1" data-article-overflow>
        <summary id="summary-1">More actions</summary>
        <div role="group">
          <button id="share-btn" type="button">Share</button>
        </div>
      </details>
    `);

    const menu1 = document.getElementById('menu-1') as HTMLDetailsElement;
    const summary1 = document.getElementById('summary-1') as HTMLElement;
    const shareBtn = document.getElementById('share-btn') as HTMLElement;

    const action = disclosureMenu(menu1, {
      onOpenChange,
      doc: document,
    });

    openMenu(menu1);
    shareBtn.focus();

    const closed = closeDisclosureMenu(shareBtn, { preventScroll: true });
    expect(closed).toBe(true);
    expect(isDisclosureOpen(menu1)).toBe(false);
    expect(onOpenChange).toHaveBeenLastCalledWith(false);
    expect(summary1.focus).toHaveBeenCalledWith({ preventScroll: true });
    expect(document.activeElement).toBe(summary1);

    vi.mocked(summary1.focus).mockClear();
    expect(focusDisclosureSummary(menu1, { preventScroll: false })).toBe(
      summary1,
    );
    expect(summary1.focus).toHaveBeenCalledWith({ preventScroll: false });

    vi.mocked(summary1.focus).mockClear();
    openMenu(menu1);
    closeDisclosureMenu(shareBtn, { focusSummary: false, preventScroll: true });
    expect(isDisclosureOpen(menu1)).toBe(false);
    expect(summary1.focus).not.toHaveBeenCalled();

    action.destroy();
  });

  it('skips summary focus on Escape when onEscapeClose returns true, and still notifies onOpenChange(false)', () => {
    const onOpenChange = vi.fn();
    let handled = true;
    const onEscapeClose = vi.fn(() => handled);
    const { document, openMenu, dispatchKeyDown } = setupDom(`
      <details id="menu-1" data-article-overflow>
        <summary id="summary-1">More actions</summary>
        <div role="group">
          <button id="share-1" type="button">Share</button>
        </div>
      </details>
    `);

    const menu1 = document.getElementById('menu-1') as HTMLDetailsElement;
    const summary1 = document.getElementById('summary-1') as HTMLElement;
    const share1 = document.getElementById('share-1') as HTMLElement;

    const action = disclosureMenu(menu1, {
      onOpenChange,
      onEscapeClose,
      doc: document,
    });

    // Programmatic open without toggle event still closes and notifies on Escape
    menu1.open = true;
    menu1.setAttribute('open', '');
    share1.focus();

    const event = dispatchKeyDown(share1, 'Escape');
    expect(event.defaultPrevented).toBe(true);
    expect(isDisclosureOpen(menu1)).toBe(false);
    expect(onEscapeClose).toHaveBeenCalledOnce();
    expect(onOpenChange).toHaveBeenLastCalledWith(false);
    expect(summary1.focus).not.toHaveBeenCalled();

    // When onEscapeClose returns false, summary focus fallback runs
    handled = false;
    openMenu(menu1);
    share1.focus();
    dispatchKeyDown(share1, 'Escape');
    expect(isDisclosureOpen(menu1)).toBe(false);
    expect(summary1.focus).toHaveBeenCalledOnce();

    action.destroy();
  });
});
