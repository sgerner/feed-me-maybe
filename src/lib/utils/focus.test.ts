import { describe, expect, it, vi } from 'vitest';
import {
  createFocusGuard,
  findArticleCardAnchor,
  findElementById,
  focusContentElement,
  focusFirstAvailable,
  isBodyOrMissingFocus,
  isFocusWithin,
  restorePaginationFocus,
  type FocusableElement,
  type FocusDocumentLike,
} from './focus';

type MockElement = FocusableElement & {
  id?: string;
  children?: MockElement[];
  querySelector?: (selector: string) => unknown;
  dispatchEventType?: (type: string) => void;
};

function createMockDom() {
  const elements = new Map<string, MockElement>();
  const body: MockElement = {
    tagName: 'BODY',
    isConnected: true,
    focus: vi.fn(() => {
      doc.activeElement = body;
    }),
  };

  const doc: FocusDocumentLike = {
    body,
    documentElement: { tagName: 'HTML', isConnected: true },
    activeElement: body,
    getElementById: (id: string) => elements.get(id) ?? null,
  };

  function makeElement(
    tagName: string,
    options: {
      id?: string;
      isConnected?: boolean;
      disabled?: boolean;
      attributes?: Record<string, string>;
      children?: MockElement[];
      queryMap?: Record<string, MockElement | null>;
    } = {},
  ): MockElement {
    const children = options.children ?? [];
    const attrs = new Map<string, string>(
      Object.entries(options.attributes ?? {}),
    );
    if (options.disabled) {
      attrs.set('disabled', '');
    }
    const listeners = new Map<string, Set<{ fn: () => void; once: boolean }>>();

    const el: MockElement = {
      id: options.id,
      tagName,
      disabled: options.disabled,
      isConnected: options.isConnected ?? true,
      children,
      focus: vi.fn(() => {
        if (el.isConnected !== false) {
          doc.activeElement = el;
        }
      }),
      getAttribute: vi.fn((name: string) => attrs.get(name) ?? null),
      hasAttribute: vi.fn((name: string) => attrs.has(name)),
      setAttribute: vi.fn((name: string, value: string) => {
        attrs.set(name, value);
      }),
      removeAttribute: vi.fn((name: string) => {
        attrs.delete(name);
      }),
      addEventListener: vi.fn(
        (
          type: string,
          listener: () => void,
          listenerOptions?: boolean | AddEventListenerOptions,
        ) => {
          const once =
            typeof listenerOptions === 'object' && listenerOptions !== null
              ? Boolean(listenerOptions.once)
              : false;
          let set = listeners.get(type);
          if (!set) {
            set = new Set();
            listeners.set(type, set);
          }
          set.add({ fn: listener, once });
        },
      ),
      removeEventListener: vi.fn((type: string, listener: () => void) => {
        const set = listeners.get(type);
        if (!set) return;
        for (const entry of Array.from(set)) {
          if (entry.fn === listener) {
            set.delete(entry);
          }
        }
      }),
      dispatchEventType: (type: string) => {
        const set = listeners.get(type);
        if (!set) return;
        for (const entry of Array.from(set)) {
          if (entry.once) {
            set.delete(entry);
          }
          entry.fn();
        }
      },
      contains: (other: unknown) => {
        if (!other || typeof other !== 'object') return false;
        if (other === el) return true;
        return children.some(
          (child) =>
            child === other || Boolean(child.contains?.(other as Node)),
        );
      },
      querySelector: (selector: string) => options.queryMap?.[selector] ?? null,
    };
    if (options.id) {
      elements.set(options.id, el);
    }
    return el;
  }

  return { doc, body, elements, makeElement };
}

describe('focus utilities', () => {
  describe('isBodyOrMissingFocus and isFocusWithin', () => {
    it('identifies null, BODY, HTML, and disconnected elements as missing focus', () => {
      const { doc, body, makeElement } = createMockDom();
      const disconnected = makeElement('BUTTON', { isConnected: false });
      const connected = makeElement('BUTTON');

      expect(isBodyOrMissingFocus(null, doc)).toBe(true);
      expect(isBodyOrMissingFocus(body, doc)).toBe(true);
      expect(isBodyOrMissingFocus({ tagName: 'HTML' }, doc)).toBe(true);
      expect(isBodyOrMissingFocus(disconnected, doc)).toBe(true);
      expect(isBodyOrMissingFocus(connected, doc)).toBe(false);
    });

    it('detects direct and descendant focus inside a container', () => {
      const { doc, makeElement } = createMockDom();
      const input = makeElement('INPUT', { id: 'saved-search-name' });
      const submit = makeElement('BUTTON', { id: 'save-btn' });
      const form = makeElement('FORM', {
        id: 'save-search-form',
        children: [input, submit],
      });
      const outside = makeElement('BUTTON', { id: 'outside' });

      input.focus();
      expect(isFocusWithin(form, doc)).toBe(true);
      expect(isFocusWithin(input, doc)).toBe(true);
      expect(isFocusWithin(outside, doc)).toBe(false);
    });
  });

  describe('focusContentElement', () => {
    it('sets temporary tabindex="-1" on non-interactive prose blocks and removes it once on blur', () => {
      const { doc, makeElement } = createMockDom();
      const paragraph = makeElement('P');
      const heading = makeElement('H2');
      const listItem = makeElement('LI');

      for (const proseEl of [paragraph, heading, listItem]) {
        expect(proseEl.hasAttribute?.('tabindex')).toBe(false);
        expect(focusContentElement(proseEl, { preventScroll: true })).toBe(
          true,
        );
        expect(doc.activeElement).toBe(proseEl);
        expect(proseEl.getAttribute?.('tabindex')).toBe('-1');
        expect(proseEl.focus).toHaveBeenCalledWith({ preventScroll: true });

        // Calling again before blur keeps a single temporary tabindex="-1"
        expect(focusContentElement(proseEl, { preventScroll: true })).toBe(
          true,
        );
        expect(proseEl.getAttribute?.('tabindex')).toBe('-1');

        proseEl.dispatchEventType?.('blur');
        expect(proseEl.hasAttribute?.('tabindex')).toBe(false);

        // Subsequent blur does not throw or re-mutate tabindex if later set externally
        proseEl.setAttribute?.('tabindex', '0');
        proseEl.dispatchEventType?.('blur');
        expect(proseEl.getAttribute?.('tabindex')).toBe('0');
      }
    });

    it('preserves native focusability and existing tabindex on links, summaries, buttons, and pre[tabindex="0"]', () => {
      const { doc, makeElement } = createMockDom();
      const link = makeElement('A', {
        attributes: { href: 'https://example.com' },
      });
      const summary = makeElement('SUMMARY');
      const button = makeElement('BUTTON');
      const codeBlock = makeElement('PRE', {
        attributes: { tabindex: '0' },
      });
      const existingDialogTarget = makeElement('DIV', {
        attributes: { tabindex: '-1' },
      });

      for (const el of [link, summary, button]) {
        expect(focusContentElement(el, { preventScroll: true })).toBe(true);
        expect(doc.activeElement).toBe(el);
        expect(el.hasAttribute?.('tabindex')).toBe(false);
        expect(el.setAttribute).not.toHaveBeenCalled();
        el.dispatchEventType?.('blur');
        expect(el.hasAttribute?.('tabindex')).toBe(false);
      }

      expect(focusContentElement(codeBlock)).toBe(true);
      expect(codeBlock.getAttribute?.('tabindex')).toBe('0');
      codeBlock.dispatchEventType?.('blur');
      expect(codeBlock.getAttribute?.('tabindex')).toBe('0');

      expect(focusContentElement(existingDialogTarget)).toBe(true);
      expect(existingDialogTarget.getAttribute?.('tabindex')).toBe('-1');
      existingDialogTarget.dispatchEventType?.('blur');
      expect(existingDialogTarget.getAttribute?.('tabindex')).toBe('-1');
    });

    it('treats href-less anchors as non-interactive and skips disconnected or disabled elements', () => {
      const { makeElement } = createMockDom();
      const placeholderAnchor = makeElement('A');
      const disconnectedP = makeElement('P', { isConnected: false });
      const disabledButton = makeElement('BUTTON', { disabled: true });

      expect(focusContentElement(placeholderAnchor)).toBe(true);
      expect(placeholderAnchor.getAttribute?.('tabindex')).toBe('-1');
      placeholderAnchor.dispatchEventType?.('blur');
      expect(placeholderAnchor.hasAttribute?.('tabindex')).toBe(false);

      expect(focusContentElement(disconnectedP)).toBe(false);
      expect(disconnectedP.hasAttribute?.('tabindex')).toBe(false);

      expect(focusContentElement(disabledButton)).toBe(false);
      expect(disabledButton.hasAttribute?.('tabindex')).toBe(false);
    });
  });

  describe('createFocusGuard', () => {
    it('restores focus when activeElement remained on origin or dropped to BODY', () => {
      const { doc, body, makeElement } = createMockDom();
      const formInput = makeElement('INPUT');
      const form = makeElement('FORM', { children: [formInput] });
      const toggleButton = makeElement('BUTTON', { id: 'save-search-toggle' });

      formInput.focus();
      const guard = createFocusGuard(form, { doc });
      expect(guard.hadFocus).toBe(true);

      // Simulate hiding #save-search-form which drops focus to BODY
      doc.activeElement = body;
      expect(guard.shouldRestore()).toBe(true);
      expect(guard.restore(toggleButton)).toBe(true);
      expect(doc.activeElement).toBe(toggleButton);
    });

    it('does not steal focus if the user navigated to an unrelated control during an async update', () => {
      const { doc, makeElement } = createMockDom();
      const loadMoreBtn = makeElement('BUTTON', { id: 'load-more' });
      const searchInput = makeElement('INPUT', { id: 'search-query' });
      const newResultLink = makeElement('A', { id: 'new-item' });

      loadMoreBtn.focus();
      const guard = createFocusGuard(loadMoreBtn, { doc });

      // User tabs to searchInput while fetch is in flight
      searchInput.focus();
      expect(guard.shouldRestore()).toBe(false);
      expect(guard.restore(newResultLink)).toBe(false);
      expect(doc.activeElement).toBe(searchInput);
    });

    it('does not restore focus when origin did not hold focus at creation time', () => {
      const { doc, makeElement } = createMockDom();
      const trigger = makeElement('BUTTON');
      const fallback = makeElement('INPUT');

      const guard = createFocusGuard(trigger, { doc });
      expect(guard.hadFocus).toBe(false);
      expect(guard.shouldRestore()).toBe(false);
      expect(guard.restore(fallback)).toBe(false);
    });

    it('supports interim focus when an empty-state trigger unmounts before reload finishes', () => {
      const { doc, body, makeElement } = createMockDom();
      const resetBtn = makeElement('BUTTON', { id: 'reset-filters' });
      const recoveryInput = makeElement('INPUT', { id: 'recovery-search' });
      const heading = makeElement('H1', { id: 'recovery-heading' });

      resetBtn.focus();
      const guard = createFocusGuard(resetBtn, { doc });

      // Empty state unmounts on loading = true
      resetBtn.isConnected = false;
      doc.activeElement = body;

      expect(guard.focusInterim(recoveryInput)).toBe(true);
      expect(doc.activeElement).toBe(recoveryInput);

      // Reload completes while focus remained on interim recoveryInput
      expect(guard.shouldRestore()).toBe(true);
      expect(guard.restore([recoveryInput, heading])).toBe(true);
      expect(doc.activeElement).toBe(recoveryInput);
    });
  });

  describe('anchor lookup and restorePaginationFocus', () => {
    it('resolves .article-card-link on /search and #recovery-title-* on /recovery', () => {
      const { doc, makeElement } = createMockDom();
      const cardLink = makeElement('A');
      makeElement('ARTICLE', {
        id: 'article-a2',
        queryMap: { '.article-card-link': cardLink },
      });
      const recoveryTitle = makeElement('A', { id: 'recovery-title-r2' });

      expect(findArticleCardAnchor('a2', doc)).toBe(cardLink);
      expect(findArticleCardAnchor('missing', doc)).toBeNull();
      expect(findElementById('recovery-title-r2', doc)).toBe(recoveryTitle);
    });

    it('moves focus to the first newly appended item on pagination success', () => {
      const { doc, makeElement } = createMockDom();
      const paginationBtn = makeElement('BUTTON');
      const firstLink = makeElement('A');
      const secondNewLink = makeElement('A');
      makeElement('ARTICLE', {
        id: 'article-1',
        queryMap: { '.article-card-link': firstLink },
      });
      makeElement('ARTICLE', {
        id: 'article-2',
        queryMap: { '.article-card-link': secondNewLink },
      });

      paginationBtn.focus();
      const guard = createFocusGuard(paginationBtn, { doc });

      const restored = restorePaginationFocus({
        guard,
        firstNewItemId: '2',
        lastItemId: '2',
        resolveItemAnchor: (id) => findArticleCardAnchor(id, doc),
        paginationButton: paginationBtn,
      });

      expect(restored).toBe(true);
      expect(doc.activeElement).toBe(secondNewLink);
    });

    it('keeps focus on the mounted pagination button when a pagination request fails', () => {
      const { doc, makeElement } = createMockDom();
      const paginationBtn = makeElement('BUTTON');
      const firstLink = makeElement('A');
      makeElement('ARTICLE', {
        id: 'article-1',
        queryMap: { '.article-card-link': firstLink },
      });

      paginationBtn.focus();
      const guard = createFocusGuard(paginationBtn, { doc });

      const restored = restorePaginationFocus({
        guard,
        failed: true,
        lastItemId: '1',
        resolveItemAnchor: (id) => findArticleCardAnchor(id, doc),
        paginationButton: paginationBtn,
      });

      expect(restored).toBe(true);
      expect(doc.activeElement).toBe(paginationBtn);
    });

    it('moves focus to the last item when zero new items are added and the pagination button unmounts', () => {
      const { doc, body, makeElement } = createMockDom();
      const paginationBtn = makeElement('BUTTON');
      const lastItemLink = makeElement('A', { id: 'recovery-title-r5' });
      const searchInput = makeElement('INPUT', { id: 'recovery-search' });

      paginationBtn.focus();
      const guard = createFocusGuard(paginationBtn, { doc });

      // Final page returned 0 new items and nextCursor became null
      paginationBtn.isConnected = false;
      doc.activeElement = body;

      const restored = restorePaginationFocus({
        guard,
        firstNewItemId: null,
        lastItemId: 'r5',
        resolveItemAnchor: (id) => findElementById(`recovery-title-${id}`, doc),
        paginationButton: () =>
          paginationBtn.isConnected ? paginationBtn : null,
        fallbackTarget: searchInput,
      });

      expect(restored).toBe(true);
      expect(doc.activeElement).toBe(lastItemLink);
    });

    it('skips disconnected candidates in focusFirstAvailable', () => {
      const { doc, makeElement } = createMockDom();
      const disconnected = makeElement('BUTTON', { isConnected: false });
      const fallback = makeElement('INPUT', { isConnected: true });

      expect(focusFirstAvailable([disconnected, fallback])).toBe(true);
      expect(doc.activeElement).toBe(fallback);
    });
  });
});
