import { describe, expect, it, vi } from 'vitest';
import {
  createFocusGuard,
  findArticleCardAnchor,
  findElementById,
  focusFirstAvailable,
  focusFirstConnected,
  guardAriaDisabled,
  handoffFocus,
  isBodyOrMissingFocus,
  isConnectedFocusable,
  isFocusWithin,
  restorePaginationFocus,
  runWithFocusHandoff,
  type FocusableElement,
  type FocusDocumentLike,
  type FocusTarget,
} from './focus';

function createMockTarget(
  overrides: Partial<FocusTarget> & { ariaDisabled?: boolean } = {},
): FocusTarget & { focusMock: ReturnType<typeof vi.fn> } {
  const { ariaDisabled = false, ...rest } = overrides;
  const focusMock = vi.fn();
  return {
    isConnected: true,
    disabled: false,
    focus: focusMock,
    focusMock,
    getAttribute: (name: string) => {
      if (name === 'disabled' && rest.disabled) return '';
      if (name === 'aria-disabled' && ariaDisabled) return 'true';
      return null;
    },
    ...rest,
  };
}

type MockElement = FocusableElement & {
  id?: string;
  children?: MockElement[];
  querySelector?: (selector: string) => unknown;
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
      children?: MockElement[];
      queryMap?: Record<string, MockElement | null>;
    } = {},
  ): MockElement {
    const children = options.children ?? [];
    const el: MockElement = {
      id: options.id,
      tagName,
      isConnected: options.isConnected ?? true,
      children,
      focus: vi.fn(() => {
        if (el.isConnected !== false) {
          doc.activeElement = el;
        }
      }),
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

describe('focus handoff utilities', () => {
  it('treats connected aria-disabled controls as focusable while rejecting disconnected or natively disabled elements', () => {
    const enabled = createMockTarget();
    const ariaDisabled = createMockTarget({ ariaDisabled: true });
    const nativelyDisabled = createMockTarget({ disabled: true });
    const disconnected = createMockTarget({ isConnected: false });

    expect(isConnectedFocusable(enabled)).toBe(true);
    expect(isConnectedFocusable(ariaDisabled)).toBe(true);
    expect(isConnectedFocusable(nativelyDisabled)).toBe(false);
    expect(isConnectedFocusable(disconnected)).toBe(false);
    expect(isConnectedFocusable(null)).toBe(false);
  });

  it('guards aria-disabled activations by preventing default only when disabled', () => {
    const blockedEvent = { preventDefault: vi.fn() };
    expect(guardAriaDisabled(blockedEvent, true)).toBe(true);
    expect(blockedEvent.preventDefault).toHaveBeenCalledOnce();

    const allowedEvent = { preventDefault: vi.fn() };
    expect(guardAriaDisabled(allowedEvent, false)).toBe(false);
    expect(allowedEvent.preventDefault).not.toHaveBeenCalled();
  });

  it('focuses the first connected candidate and falls back when an opener was unmounted', () => {
    const unmountedOpener = createMockTarget({ isConnected: false });
    const disabledControl = createMockTarget({ disabled: true });
    const mainLandmark = createMockTarget();

    const focused = focusFirstConnected([
      unmountedOpener,
      disabledControl,
      () => mainLandmark,
    ]);

    expect(focused).toBe(mainLandmark);
    expect(unmountedOpener.focusMock).not.toHaveBeenCalled();
    expect(disabledControl.focusMock).not.toHaveBeenCalled();
    expect(mainLandmark.focusMock).toHaveBeenCalledOnce();
  });

  it('preserves focus when activeElement remains connected inside preserveWithin', async () => {
    const activeRadio = createMockTarget();
    const fallbackButton = createMockTarget();
    const formContainer = {
      contains: (node: unknown) => node === activeRadio,
    };
    const doc: FocusDocumentLike = {
      activeElement: activeRadio,
      body: {},
      documentElement: {},
    };

    const result = await handoffFocus([fallbackButton], {
      flush: async () => undefined,
      preserveWithin: formContainer,
      doc,
    });

    expect(result).toBe(activeRadio);
    expect(activeRadio.focusMock).not.toHaveBeenCalled();
    expect(fallbackButton.focusMock).not.toHaveBeenCalled();
  });

  it('falls back to candidates when activeElement dropped to document.body', async () => {
    const body = {};
    const urlInput = createMockTarget();
    const formContainer = {
      contains: () => false,
    };
    const doc: FocusDocumentLike = {
      activeElement: body,
      body,
      documentElement: {},
    };

    const result = await handoffFocus([() => urlInput], {
      flush: async () => undefined,
      preserveWithin: formContainer,
      doc,
    });

    expect(result).toBe(urlInput);
    expect(urlInput.focusMock).toHaveBeenCalledOnce();
  });

  it('waits for async stream updates to unmount empty-state triggers before restoring focus', async () => {
    const emptyStateCta = createMockTarget({ isConnected: true });
    const mainContent = createMockTarget({ isConnected: true });
    let step2Button: ReturnType<typeof createMockTarget> | null = null;

    const restored = await runWithFocusHandoff(
      async () => {
        // Simulate refreshAll() unmounting the empty-state Add feed button.
        emptyStateCta.isConnected = false;
      },
      [emptyStateCta, () => mainContent],
      { flush: async () => undefined },
    );

    expect(restored).toBe(mainContent);
    expect(emptyStateCta.focusMock).not.toHaveBeenCalled();
    expect(mainContent.focusMock).toHaveBeenCalledOnce();

    const stepFocused = await runWithFocusHandoff(
      () => {
        step2Button = createMockTarget({ isConnected: true });
      },
      [() => step2Button],
      { flush: async () => undefined },
    );

    expect(stepFocused).toBe(step2Button);
    expect(step2Button!.focusMock).toHaveBeenCalledOnce();
  });
});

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
