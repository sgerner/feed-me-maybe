import { describe, expect, it, vi } from 'vitest';
import {
  captureArticleCardControl,
  createFocusGuard,
  escapeDismiss,
  findArticleCardAnchor,
  findArticleCardControl,
  findElementById,
  focusContentElement,
  focusFirstAvailable,
  focusFirstConnected,
  guardAriaDisabled,
  guardAriaDisabledClick,
  guardAriaDisabledKeydown,
  handoffFocus,
  handleEscapeKeydown,
  isActivationKey,
  isAriaDisabled,
  isBodyOrMissingFocus,
  isConnectedFocusable,
  isFocusWithin,
  restorePaginationFocus,
  runWithFocusHandoff,
  type FocusableElement,
  type FocusDocumentLike,
} from './focus';

type MockElement = FocusableElement & {
  id?: string;
  children?: MockElement[];
  attributes?: Record<string, string>;
  querySelector?: (selector: string) => unknown;
  querySelectorAll?: (selector: string) => Iterable<unknown>;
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
      inert?: boolean;
      hidden?: boolean;
      attributes?: Record<string, string>;
      closestMap?: Record<string, MockElement | null>;
      children?: MockElement[];
      queryMap?: Record<string, MockElement | null>;
      queryAllMap?: Record<string, MockElement[]>;
    } = {},
  ): MockElement {
    const children = options.children ?? [];
    const attributes = { ...(options.attributes ?? {}) };
    if (options.disabled && attributes.disabled === undefined) {
      attributes.disabled = '';
    }
    const listeners = new Map<string, Set<{ fn: () => void; once: boolean }>>();
    const el: MockElement = {
      id: options.id,
      tagName,
      isConnected: options.isConnected ?? true,
      disabled: options.disabled,
      inert: options.inert,
      hidden: options.hidden,
      attributes,
      children,
      focus: vi.fn((_opts?: FocusOptions) => {
        const currentAttrs = el.attributes ?? attributes;
        if (
          el.isConnected !== false &&
          el.disabled !== true &&
          el.inert !== true &&
          el.hidden !== true &&
          currentAttrs.disabled === undefined &&
          currentAttrs.inert === undefined &&
          currentAttrs.hidden === undefined
        ) {
          doc.activeElement = el;
        }
      }),
      getAttribute: vi.fn(
        (name: string) => (el.attributes ?? attributes)[name] ?? null,
      ),
      hasAttribute: vi.fn(
        (name: string) =>
          Object.prototype.hasOwnProperty.call(
            el.attributes ?? attributes,
            name,
          ) && (el.attributes ?? attributes)[name] !== undefined,
      ),
      setAttribute: vi.fn((name: string, value: string) => {
        const targetAttrs = el.attributes ?? attributes;
        targetAttrs[name] = value;
      }),
      removeAttribute: vi.fn((name: string) => {
        const targetAttrs = el.attributes ?? attributes;
        delete targetAttrs[name];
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
      closest: (selector: string) => options.closestMap?.[selector] ?? null,
      contains: (other: unknown) => {
        if (!other || typeof other !== 'object') return false;
        if (other === el) return true;
        return children.some(
          (child) =>
            child === other || Boolean(child.contains?.(other as Node)),
        );
      },
      querySelector: (selector: string) => options.queryMap?.[selector] ?? null,
      querySelectorAll: (selector: string) =>
        options.queryAllMap?.[selector] ?? [],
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
    it('identifies null, BODY, HTML, disconnected, hidden, and disabled elements as missing focus', () => {
      const { doc, body, makeElement } = createMockDom();
      const disconnected = makeElement('BUTTON', { isConnected: false });
      const hiddenEl = makeElement('INPUT', { hidden: true });
      const insideHidden = makeElement('INPUT', {
        closestMap: { '[hidden]': hiddenEl },
      });
      const disabledBtn = makeElement('BUTTON', { disabled: true });
      const ariaDisabledBtn = makeElement('BUTTON', {
        attributes: { 'aria-disabled': 'true' },
      });
      const connected = makeElement('BUTTON');

      expect(isBodyOrMissingFocus(null, doc)).toBe(true);
      expect(isBodyOrMissingFocus(body, doc)).toBe(true);
      expect(isBodyOrMissingFocus({ tagName: 'HTML' }, doc)).toBe(true);
      expect(isBodyOrMissingFocus(disconnected, doc)).toBe(true);
      expect(isBodyOrMissingFocus(hiddenEl, doc)).toBe(true);
      expect(isBodyOrMissingFocus(insideHidden, doc)).toBe(true);
      expect(isBodyOrMissingFocus(disabledBtn, doc)).toBe(true);
      expect(isBodyOrMissingFocus(ariaDisabledBtn, doc)).toBe(false);
      expect(isBodyOrMissingFocus(connected, doc)).toBe(false);
    });

    it('detects direct, descendant, and multi-origin focus inside disclosure trigger/panel pairs', () => {
      const { doc, makeElement } = createMockDom();
      const input = makeElement('INPUT', { id: 'saved-search-name' });
      const submit = makeElement('BUTTON', { id: 'save-btn' });
      const form = makeElement('FORM', {
        id: 'save-search-form',
        children: [input, submit],
      });
      const toggle = makeElement('BUTTON', { id: 'save-search-toggle' });
      const outside = makeElement('BUTTON', { id: 'outside' });

      input.focus();
      expect(isFocusWithin(form, doc)).toBe(true);
      expect(isFocusWithin([() => form, () => toggle], doc)).toBe(true);
      expect(isFocusWithin(input, doc)).toBe(true);
      expect(isFocusWithin(outside, doc)).toBe(false);

      toggle.focus();
      expect(isFocusWithin([() => form, () => toggle], doc)).toBe(true);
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

    it('supports multi-origin disclosure dismissal from either the trigger or the form', () => {
      const { doc, makeElement } = createMockDom();
      const toggleButton = makeElement('BUTTON', { id: 'save-search-toggle' });
      const nameInput = makeElement('INPUT', { id: 'saved-search-name' });
      const form = makeElement('FORM', {
        id: 'save-search-form',
        children: [nameInput],
      });
      const searchInput = makeElement('INPUT', { id: 'search-query' });

      // Dismissing while #save-search-toggle itself holds focus keeps focus on #save-search-toggle
      toggleButton.focus();
      const triggerGuard = createFocusGuard([() => form, () => toggleButton], {
        doc,
      });
      form.hidden = true;
      expect(triggerGuard.restore([toggleButton, searchInput])).toBe(true);
      expect(doc.activeElement).toBe(toggleButton);

      // Dismissing while #saved-search-name inside #save-search-form holds focus returns focus to #save-search-toggle
      form.hidden = false;
      nameInput.focus();
      const formGuard = createFocusGuard([() => form, () => toggleButton], {
        doc,
      });
      form.hidden = true;
      nameInput.closest = (selector: string) =>
        selector === '[hidden]' ? form : null;
      expect(formGuard.restore([toggleButton, searchInput])).toBe(true);
      expect(doc.activeElement).toBe(toggleButton);
    });

    it('retains focus on busy aria-disabled restore controls after failure unless the user tabbed away', () => {
      const { doc, makeElement } = createMockDom();
      const restoreBtn = makeElement('BUTTON', {
        id: 'restore-a1',
        attributes: { 'aria-disabled': 'true', 'aria-busy': 'true' },
      });
      const selectAll = makeElement('INPUT', { id: 'select-all-recovery' });
      const searchInput = makeElement('INPUT', { id: 'recovery-search' });

      // User activates #restore-a1 and stays on it when HTTP 500 returns
      restoreBtn.focus();
      const stayGuard = createFocusGuard(restoreBtn, { doc });
      restoreBtn.attributes = {
        'aria-disabled': 'false',
        'aria-busy': 'false',
      };
      expect(stayGuard.retain([selectAll, searchInput])).toBe(true);
      expect(doc.activeElement).toBe(restoreBtn);

      // User activates #restore-a1 then tabs to #recovery-search before HTTP 500 returns
      restoreBtn.focus();
      const movedGuard = createFocusGuard(restoreBtn, { doc });
      searchInput.focus();
      expect(movedGuard.retain([selectAll, searchInput])).toBe(false);
      expect(doc.activeElement).toBe(searchInput);

      // Originating control unmounted unexpectedly on failure -> falls back to #select-all-recovery
      restoreBtn.focus();
      const unmountedGuard = createFocusGuard(restoreBtn, { doc });
      restoreBtn.isConnected = false;
      expect(unmountedGuard.retain([selectAll, searchInput])).toBe(true);
      expect(doc.activeElement).toBe(selectAll);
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

    it('captures and resolves card links, action links, action buttons, overflow summary, and menu items across card re-renders', () => {
      const { doc, makeElement } = createMockDom();
      const cardLink = makeElement('A', {
        attributes: {
          class: 'article-card-link article-card-title',
          href: '/articles/a1',
        },
      });
      const discussLink = makeElement('A', {
        attributes: {
          'data-card-action': '',
          'aria-label': 'Discuss Story One',
          href: 'https://news.ycombinator.com/item?id=1',
        },
      });
      const hideBtn = makeElement('BUTTON', {
        attributes: {
          'aria-label': 'Hide Story One',
          title: 'Hide article (h)',
        },
      });
      const saveBtn = makeElement('BUTTON', {
        attributes: {
          'aria-label': 'Save Story One',
          title: 'Save (s)',
        },
      });
      const summary = makeElement('SUMMARY', {
        attributes: { 'aria-label': 'More actions for Story One' },
      });
      const shareItem = makeElement('BUTTON', {
        attributes: {
          class: 'article-menu-item',
          'aria-label': 'Share Story One',
        },
      });
      const markReadItem = makeElement('BUTTON', {
        attributes: {
          class: 'article-menu-item',
          'aria-label': 'Mark as read Story One',
        },
      });
      const overflowDetails = makeElement('DETAILS', {
        attributes: { 'data-article-overflow': '', open: '' },
        queryMap: { summary },
        queryAllMap: { '.article-menu-item': [shareItem, markReadItem] },
      });
      for (const overflowChild of [summary, shareItem, markReadItem]) {
        overflowChild.closest = (selector: string) =>
          selector === '[data-article-overflow]' ? overflowDetails : null;
      }
      const card = makeElement('ARTICLE', {
        id: 'article-a1',
        attributes: { 'data-article-id': 'a1' },
        queryMap: {
          '.article-card-link': cardLink,
          'a[data-card-action]': discussLink,
          '[data-article-overflow]': overflowDetails,
          '[data-article-overflow] > summary': summary,
          '[data-article-overflow] summary': summary,
        },
        queryAllMap: {
          'a[data-card-action]': [discussLink],
          button: [hideBtn, saveBtn, shareItem, markReadItem],
          '[data-article-overflow] .article-menu-item': [
            shareItem,
            markReadItem,
          ],
        },
      });
      for (const child of [
        cardLink,
        discussLink,
        hideBtn,
        saveBtn,
        summary,
        shareItem,
        markReadItem,
      ]) {
        (child as Record<string, unknown>).parentElement = card;
      }

      const linkDesc = captureArticleCardControl(cardLink, doc);
      expect(linkDesc).toEqual({ articleId: 'a1', kind: 'anchor' });
      expect(findArticleCardControl('a1', linkDesc, doc)).toBe(cardLink);

      const discussDesc = captureArticleCardControl(discussLink, doc);
      expect(discussDesc?.kind).toBe('action-link');
      expect(findArticleCardControl('a1', discussDesc, doc)).toBe(discussLink);

      const saveDesc = captureArticleCardControl(saveBtn, doc);
      expect(saveDesc).toMatchObject({
        articleId: 'a1',
        kind: 'action-button',
        slot: 'save',
      });
      expect(findArticleCardControl('a1', saveDesc, doc)).toBe(saveBtn);

      // Hide -> Restore button swap resolves cleanly via slot 'hide-restore'
      const hideDesc = captureArticleCardControl(hideBtn, doc);
      hideBtn.setAttribute?.('aria-label', 'Restore Story One');
      hideBtn.setAttribute?.('title', 'Restore article');
      expect(findArticleCardControl('a1', hideDesc, doc)).toBe(hideBtn);

      const summaryDesc = captureArticleCardControl(summary, doc);
      expect(summaryDesc?.kind).toBe('summary');
      expect(findArticleCardControl('a1', summaryDesc, doc)).toBe(summary);

      // Mark as read -> Mark as unread resolves via slot 'toggle-read' while open
      const markReadDesc = captureArticleCardControl(markReadItem, doc);
      expect(markReadDesc).toMatchObject({
        articleId: 'a1',
        kind: 'menu-item',
        slot: 'toggle-read',
      });
      markReadItem.setAttribute?.('aria-label', 'Mark as unread Story One');
      expect(findArticleCardControl('a1', markReadDesc, doc)).toBe(
        markReadItem,
      );

      // When overflow disclosure closes, menu-item falls back to <summary>
      overflowDetails.removeAttribute?.('open');
      expect(findArticleCardControl('a1', markReadDesc, doc)).toBe(summary);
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

    it('skips disconnected, hidden, and natively disabled candidates while keeping aria-disabled focusable', () => {
      const { doc, makeElement } = createMockDom();
      const disconnected = makeElement('BUTTON', { isConnected: false });
      const hiddenInput = makeElement('INPUT', { hidden: true });
      const disabledCheckbox = makeElement('INPUT', { disabled: true });
      const fallbackSearch = makeElement('INPUT', { id: 'recovery-search' });

      expect(
        focusFirstAvailable([
          disconnected,
          hiddenInput,
          disabledCheckbox,
          fallbackSearch,
        ]),
      ).toBe(true);
      expect(doc.activeElement).toBe(fallbackSearch);

      const ariaDisabledRestore = makeElement('BUTTON', {
        id: 'restore-a1',
        attributes: { 'aria-disabled': 'true', 'aria-busy': 'true' },
      });
      expect(focusFirstAvailable([ariaDisabledRestore, fallbackSearch])).toBe(
        true,
      );
      expect(doc.activeElement).toBe(ariaDisabledRestore);
    });
  });

  describe('guardAriaDisabledClick and handleEscapeKeydown', () => {
    it('blocks duplicate clicks when inactive or aria-disabled="true"', () => {
      const { makeElement } = createMockDom();
      const busyButton = makeElement('BUTTON', {
        attributes: { 'aria-disabled': 'true' },
      });
      const activeButton = makeElement('BUTTON', {
        attributes: { 'aria-disabled': 'false' },
      });

      expect(isAriaDisabled(busyButton)).toBe(true);
      expect(isAriaDisabled(activeButton)).toBe(false);

      const blockedByAttr = {
        currentTarget: busyButton,
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
        stopImmediatePropagation: vi.fn(),
      };
      expect(guardAriaDisabledClick(blockedByAttr, false)).toBe(true);
      expect(blockedByAttr.preventDefault).toHaveBeenCalledOnce();
      expect(blockedByAttr.stopPropagation).toHaveBeenCalledOnce();
      expect(blockedByAttr.stopImmediatePropagation).toHaveBeenCalledOnce();

      const blockedByState = {
        currentTarget: activeButton,
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
        stopImmediatePropagation: vi.fn(),
      };
      expect(guardAriaDisabled(blockedByState, true)).toBe(true);
      expect(blockedByState.preventDefault).toHaveBeenCalledOnce();
      expect(blockedByState.stopImmediatePropagation).toHaveBeenCalledOnce();

      const allowed = {
        currentTarget: activeButton,
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
        stopImmediatePropagation: vi.fn(),
      };
      expect(guardAriaDisabledClick(allowed, false)).toBe(false);
      expect(allowed.preventDefault).not.toHaveBeenCalled();
    });

    it('blocks unmodified Enter and Space keydowns on aria-disabled controls while preserving Tab, Escape, and modified shortcuts', () => {
      const { makeElement } = createMockDom();
      const disabledButton = makeElement('BUTTON', {
        attributes: { 'aria-disabled': 'true' },
      });
      const activeButton = makeElement('BUTTON', {
        attributes: { 'aria-disabled': 'false' },
      });

      const makeKeyEvent = (
        key: string,
        target: MockElement,
        overrides: Partial<Parameters<typeof guardAriaDisabledKeydown>[0]> = {},
      ) => ({
        key,
        currentTarget: target,
        altKey: false,
        ctrlKey: false,
        metaKey: false,
        shiftKey: false,
        isComposing: false,
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
        stopImmediatePropagation: vi.fn(),
        ...overrides,
      });

      expect(isActivationKey({ key: 'Enter' })).toBe(true);
      expect(isActivationKey({ key: ' ' })).toBe(true);
      expect(isActivationKey({ key: 'Spacebar' })).toBe(true);
      expect(isActivationKey({ key: 'Tab' })).toBe(false);
      expect(isActivationKey({ key: 'Escape' })).toBe(false);
      expect(isActivationKey({ key: 'Enter', ctrlKey: true })).toBe(false);
      expect(isActivationKey({ key: 'Enter', isComposing: true })).toBe(false);

      const enterOnDisabled = makeKeyEvent('Enter', disabledButton);
      expect(guardAriaDisabledKeydown(enterOnDisabled, false)).toBe(true);
      expect(enterOnDisabled.preventDefault).toHaveBeenCalledOnce();
      expect(enterOnDisabled.stopPropagation).toHaveBeenCalledOnce();
      expect(enterOnDisabled.stopImmediatePropagation).toHaveBeenCalledOnce();

      const spaceOnInactive = makeKeyEvent(' ', activeButton);
      expect(guardAriaDisabledKeydown(spaceOnInactive, true)).toBe(true);
      expect(spaceOnInactive.preventDefault).toHaveBeenCalledOnce();

      // Never trap keyboard focus or block Escape dismissal
      const tabOnDisabled = makeKeyEvent('Tab', disabledButton);
      expect(guardAriaDisabledKeydown(tabOnDisabled, true)).toBe(false);
      expect(tabOnDisabled.preventDefault).not.toHaveBeenCalled();

      const escapeOnDisabled = makeKeyEvent('Escape', disabledButton);
      expect(guardAriaDisabledKeydown(escapeOnDisabled, true)).toBe(false);
      expect(escapeOnDisabled.preventDefault).not.toHaveBeenCalled();

      // Custom key list (e.g. <select> arrow keys while saving)
      const arrowDownOnSelect = makeKeyEvent('ArrowDown', disabledButton);
      expect(
        guardAriaDisabledKeydown(arrowDownOnSelect, false, {
          keys: ['ArrowDown', 'Enter', ' '],
        }),
      ).toBe(true);
      expect(arrowDownOnSelect.preventDefault).toHaveBeenCalledOnce();

      // Active control passes Enter through
      const enterOnActive = makeKeyEvent('Enter', activeButton);
      expect(guardAriaDisabledKeydown(enterOnActive, false)).toBe(false);
      expect(enterOnActive.preventDefault).not.toHaveBeenCalled();
    });

    it('supports isConnectedFocusable, focusFirstConnected, handoffFocus, and runWithFocusHandoff', async () => {
      const { doc, makeElement } = createMockDom();
      const disconnected = makeElement('BUTTON', { isConnected: false });
      const nativeDisabled = makeElement('BUTTON', { disabled: true });
      const inertEl = makeElement('BUTTON', { inert: true });
      const insideInert = makeElement('BUTTON', {
        closestMap: { '[inert]': inertEl },
      });
      const ariaDisabled = makeElement('BUTTON', {
        attributes: { 'aria-disabled': 'true' },
      });
      const outside = makeElement('BUTTON', { id: 'outside' });
      const fallback = makeElement('MAIN');

      expect(isConnectedFocusable(disconnected)).toBe(false);
      expect(isConnectedFocusable(nativeDisabled)).toBe(false);
      expect(isConnectedFocusable(inertEl)).toBe(false);
      expect(isConnectedFocusable(insideInert)).toBe(false);
      expect(isConnectedFocusable(ariaDisabled)).toBe(true);

      const focused = focusFirstConnected([
        disconnected,
        nativeDisabled,
        inertEl,
        insideInert,
        () => ariaDisabled,
        fallback,
      ]);
      expect(focused).toBe(ariaDisabled);
      expect(doc.activeElement).toBe(ariaDisabled);

      let mountedTarget: MockElement | null = null;
      const flush = vi.fn(async () => {
        mountedTarget = fallback;
      });
      const result = await runWithFocusHandoff(
        async () => 'done',
        [disconnected, () => mountedTarget],
        { flush },
      );
      expect(result).toBe('done');
      expect(flush).toHaveBeenCalledOnce();
      expect(doc.activeElement).toBe(fallback);

      // preserveWithin skips focus handoff if user moved focus outside the preserved region
      outside.focus();
      await runWithFocusHandoff(async () => 'preserved', [fallback], {
        preserveWithin: ariaDisabled,
        doc,
      });
      expect(doc.activeElement).toBe(outside);

      const defaultFlushed = await handoffFocus([ariaDisabled]);
      expect(defaultFlushed).toBe(ariaDisabled);
      expect(doc.activeElement).toBe(ariaDisabled);

      // guard option skips handoff when guard never had focus or when user moved focus elsewhere during flush
      outside.focus();
      const unownedGuard = createFocusGuard(ariaDisabled, { doc });
      expect(unownedGuard.hadFocus).toBe(false);
      expect(await handoffFocus([fallback], { guard: unownedGuard, doc })).toBe(
        null,
      );
      expect(doc.activeElement).toBe(outside);

      ariaDisabled.focus();
      const activeGuard = createFocusGuard(ariaDisabled, { doc });
      expect(
        await handoffFocus([fallback], {
          guard: activeGuard,
          doc,
          flush: () => {
            outside.focus();
          },
        }),
      ).toBe(null);
      expect(doc.activeElement).toBe(outside);
    });

    it('invokes Escape callback only on unmodified, non-prevented Escape events when enabled', () => {
      const onEscape = vi.fn();
      const baseEvent = () => ({
        key: 'Escape',
        defaultPrevented: false,
        altKey: false,
        ctrlKey: false,
        metaKey: false,
        shiftKey: false,
        isComposing: false,
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      });

      const disabledCall = baseEvent();
      expect(handleEscapeKeydown(disabledCall, onEscape, false)).toBe(false);
      expect(onEscape).not.toHaveBeenCalled();

      const modifiedCall = { ...baseEvent(), ctrlKey: true };
      expect(handleEscapeKeydown(modifiedCall, onEscape, true)).toBe(false);
      expect(onEscape).not.toHaveBeenCalled();

      const preventedCall = { ...baseEvent(), defaultPrevented: true };
      expect(handleEscapeKeydown(preventedCall, onEscape, true)).toBe(false);
      expect(onEscape).not.toHaveBeenCalled();

      const validCall = baseEvent();
      expect(handleEscapeKeydown(validCall, onEscape, true)).toBe(true);
      expect(validCall.preventDefault).toHaveBeenCalledOnce();
      expect(validCall.stopPropagation).toHaveBeenCalledOnce();
      expect(onEscape).toHaveBeenCalledOnce();
    });

    it('manages keydown listeners across escapeDismiss update and destroy', () => {
      const listeners = new Set<(event: KeyboardEvent) => void>();
      const target = {
        addEventListener: vi.fn(
          (_type: 'keydown', fn: (event: KeyboardEvent) => void) => {
            listeners.add(fn);
          },
        ),
        removeEventListener: vi.fn(
          (_type: 'keydown', fn: (event: KeyboardEvent) => void) => {
            listeners.delete(fn);
          },
        ),
      };
      const onEscape = vi.fn();
      const action = escapeDismiss(target, { enabled: false, onEscape });

      const dispatchEscape = () => {
        const event = {
          key: 'Escape',
          defaultPrevented: false,
          altKey: false,
          ctrlKey: false,
          metaKey: false,
          shiftKey: false,
          isComposing: false,
          preventDefault: vi.fn(),
          stopPropagation: vi.fn(),
        } as unknown as KeyboardEvent;
        for (const fn of listeners) fn(event);
        return event;
      };

      dispatchEscape();
      expect(onEscape).not.toHaveBeenCalled();

      action.update({ enabled: true, onEscape });
      dispatchEscape();
      expect(onEscape).toHaveBeenCalledWith(target);

      action.destroy();
      expect(listeners.size).toBe(0);
    });
  });
});
