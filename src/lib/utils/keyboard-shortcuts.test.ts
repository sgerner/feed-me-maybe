import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from 'vitest';
import {
  canTriggerSingleKeyShortcut,
  createGChordTracker,
  createShortcutDispatcher,
  G_CHORD_TIMEOUT_MS,
  getSingleKeyShortcutsEnabled,
  hasShortcutModifiers,
  isEditableTarget,
  isInteractiveTarget,
  isModalTargetOrOpen,
  isQuickJumpShortcut,
  setSingleKeyShortcutsEnabled,
  SINGLE_KEY_SHORTCUTS_CHANGE_EVENT,
  type DocumentLike,
  type ShortcutKeyEvent,
} from './keyboard-shortcuts';

function createKeyEvent(
  key: string,
  overrides: Omit<Partial<ShortcutKeyEvent>, 'preventDefault'> = {},
) {
  const preventDefault = vi.fn(() => {
    event.defaultPrevented = true;
  });
  const event = {
    key,
    shiftKey: false,
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    isComposing: false,
    repeat: false,
    defaultPrevented: false,
    target: { tagName: 'DIV' } as unknown,
    ...overrides,
    preventDefault,
  };
  return event;
}

describe('keyboard-shortcuts utilities', () => {
  let storageMap: Map<string, string>;
  let dispatchEventMock: Mock<(...args: any[]) => any>;

  beforeEach(() => {
    vi.useFakeTimers();
    storageMap = new Map<string, string>();
    dispatchEventMock = vi.fn();

    vi.stubGlobal('localStorage', {
      getItem: vi.fn((key: string) => storageMap.get(key) ?? null),
      setItem: vi.fn((key: string, value: string) => {
        storageMap.set(key, value);
      }),
    });
    vi.stubGlobal('window', {
      dispatchEvent: dispatchEventMock,
    });
    vi.stubGlobal('document', {
      activeElement: { tagName: 'BODY' },
      querySelector: vi.fn(() => null),
    });

    setSingleKeyShortcutsEnabled(true);
    dispatchEventMock.mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  describe('single-key opt-out state', () => {
    it('defaults to enabled, persists opt-out in localStorage, and dispatches change events', () => {
      expect(getSingleKeyShortcutsEnabled()).toBe(true);

      setSingleKeyShortcutsEnabled(false);
      expect(getSingleKeyShortcutsEnabled()).toBe(false);
      expect(dispatchEventMock).toHaveBeenCalledTimes(1);
      const dispatched = dispatchEventMock.mock.calls[0]?.[0] as CustomEvent;
      expect(dispatched.type).toBe(SINGLE_KEY_SHORTCUTS_CHANGE_EVENT);

      expect(canTriggerSingleKeyShortcut(createKeyEvent('j'))).toBe(false);

      setSingleKeyShortcutsEnabled(true);
      expect(getSingleKeyShortcutsEnabled()).toBe(true);
      expect(canTriggerSingleKeyShortcut(createKeyEvent('j'))).toBe(true);
    });

    it('falls back to in-memory session preference when localStorage throws', () => {
      vi.stubGlobal('localStorage', {
        getItem: () => {
          throw new Error('Storage blocked');
        },
        setItem: () => {
          throw new Error('Storage blocked');
        },
      });

      setSingleKeyShortcutsEnabled(false);
      expect(getSingleKeyShortcutsEnabled()).toBe(false);
      expect(canTriggerSingleKeyShortcut(createKeyEvent('?'))).toBe(false);

      setSingleKeyShortcutsEnabled(true);
      expect(getSingleKeyShortcutsEnabled()).toBe(true);
    });
  });

  describe('editable and modal target guards', () => {
    it('blocks input, textarea, select, contenteditable, and textbox roles', () => {
      expect(isEditableTarget({ tagName: 'INPUT' })).toBe(true);
      expect(isEditableTarget({ tagName: 'textarea' })).toBe(true);
      expect(isEditableTarget({ tagName: 'SELECT' })).toBe(true);
      expect(
        isEditableTarget({ tagName: 'DIV', isContentEditable: true }),
      ).toBe(true);
      expect(
        isEditableTarget({
          tagName: 'DIV',
          getAttribute: (attr: string) =>
            attr === 'contenteditable' ? '' : null,
        }),
      ).toBe(true);
      expect(
        isEditableTarget({
          tagName: 'DIV',
          getAttribute: (attr: string) => (attr === 'role' ? 'textbox' : null),
        }),
      ).toBe(true);
      expect(
        isEditableTarget({
          tagName: 'SPAN',
          closest: (selector: string) =>
            selector.includes('input') ? { tagName: 'INPUT' } : null,
        }),
      ).toBe(true);
      expect(isEditableTarget({ tagName: 'A' })).toBe(false);
    });

    it('detects interactive controls and ARIA widget roles while allowing paging on #main-content and body', () => {
      expect(isInteractiveTarget({ tagName: 'BUTTON' })).toBe(true);
      expect(isInteractiveTarget({ tagName: 'a' })).toBe(true);
      expect(isInteractiveTarget({ tagName: 'SUMMARY' })).toBe(true);
      expect(isInteractiveTarget({ tagName: 'AUDIO' })).toBe(true);
      expect(isInteractiveTarget({ tagName: 'VIDEO' })).toBe(true);

      for (const role of [
        'button',
        'link',
        'tab',
        'checkbox',
        'switch',
        'menuitem',
        'radio',
        'slider',
      ]) {
        expect(
          isInteractiveTarget({
            tagName: 'DIV',
            getAttribute: (attr: string) => (attr === 'role' ? role : null),
          }),
        ).toBe(true);
      }

      // Descendant inside an interactive ancestor is also detected via closest()
      expect(
        isInteractiveTarget({
          tagName: 'SPAN',
          closest: (selector: string) =>
            selector.includes('button') ? { tagName: 'BUTTON' } : null,
        }),
      ).toBe(true);

      // Reader containers and plain prose targets allow Spacebar paging
      expect(
        isInteractiveTarget({
          tagName: 'MAIN',
          getAttribute: (attr: string) =>
            attr === 'id' ? 'main-content' : null,
          closest: () => null,
        }),
      ).toBe(false);
      expect(
        isInteractiveTarget({ tagName: 'BODY', closest: () => null }),
      ).toBe(false);
      expect(isInteractiveTarget({ tagName: 'P', closest: () => null })).toBe(
        false,
      );
      expect(isInteractiveTarget(null)).toBe(false);
    });

    it('blocks shortcuts when activeElement is editable even if event.target is body', () => {
      const doc: DocumentLike = {
        activeElement: { tagName: 'INPUT' },
        querySelector: () => null,
      };
      const event = createKeyEvent('/', { target: { tagName: 'BODY' } });
      expect(canTriggerSingleKeyShortcut(event, { doc })).toBe(false);
    });

    it('blocks shortcuts when a modal or open dialog holds focus or is open in the document', () => {
      const modalTarget = {
        tagName: 'BUTTON',
        closest: (selector: string) =>
          selector.includes('[aria-modal="true"]') ? { tagName: 'DIV' } : null,
      };
      expect(
        isModalTargetOrOpen(modalTarget, { querySelector: () => null }),
      ).toBe(true);

      const docWithOpenModal: DocumentLike = {
        activeElement: { tagName: 'BODY' },
        querySelector: (selector: string) =>
          selector.includes('dialog[open]') ? { tagName: 'DIALOG' } : null,
      };
      expect(
        canTriggerSingleKeyShortcut(createKeyEvent('u'), {
          doc: docWithOpenModal,
        }),
      ).toBe(false);
    });

    it.each([
      '[data-reader-more]',
      '[data-reader-snooze]',
      '[data-article-overflow]',
    ])('blocks shortcuts while %s is open', (menu) => {
      const menuButton = {
        tagName: 'BUTTON',
        closest: (selector: string) =>
          selector.includes(menu) ? { tagName: 'DETAILS' } : null,
      };
      expect(
        canTriggerSingleKeyShortcut(
          createKeyEvent('v', { target: menuButton }),
        ),
      ).toBe(false);

      const docWithOpenMenu: DocumentLike = {
        activeElement: { tagName: 'BODY' },
        querySelector: (selector: string) =>
          selector.includes(menu + '[open]')
            ? { tagName: 'DETAILS', open: true }
            : null,
      };
      expect(
        canTriggerSingleKeyShortcut(createKeyEvent('x'), {
          doc: docWithOpenMenu,
        }),
      ).toBe(false);
    });
  });

  describe('modifier, repeat, and defaultPrevented guards', () => {
    it('rejects ctrl, alt, meta, and IME composition while allowing shift for shifted symbols', () => {
      expect(hasShortcutModifiers(createKeyEvent('r', { ctrlKey: true }))).toBe(
        true,
      );
      expect(hasShortcutModifiers(createKeyEvent('r', { metaKey: true }))).toBe(
        true,
      );
      expect(hasShortcutModifiers(createKeyEvent('r', { altKey: true }))).toBe(
        true,
      );
      expect(
        hasShortcutModifiers(createKeyEvent('r', { isComposing: true })),
      ).toBe(true);

      expect(
        canTriggerSingleKeyShortcut(createKeyEvent('R', { shiftKey: true })),
      ).toBe(true);
      expect(
        canTriggerSingleKeyShortcut(createKeyEvent('?', { shiftKey: true })),
      ).toBe(true);
      expect(
        canTriggerSingleKeyShortcut(createKeyEvent('+', { shiftKey: true })),
      ).toBe(true);
    });

    it('blocks repeated or defaultPrevented events unless allowRepeat is enabled', () => {
      expect(
        canTriggerSingleKeyShortcut(createKeyEvent('v', { repeat: true })),
      ).toBe(false);
      expect(
        canTriggerSingleKeyShortcut(createKeyEvent('j', { repeat: true }), {
          allowRepeat: true,
        }),
      ).toBe(true);
      expect(
        canTriggerSingleKeyShortcut(
          createKeyEvent('s', { defaultPrevented: true }),
        ),
      ).toBe(false);
    });
  });

  describe('g chord tracker', () => {
    const routes = {
      a: '/',
      u: '/inbox',
      h: '/history',
      b: '/saved',
      d: '/digest',
      f: '/feeds',
      s: '/settings',
      c: 'quick-jump',
    };

    it('matches Cmd+K and Ctrl+K quick-jump shortcuts from any target while rejecting Alt/Shift/repeat', () => {
      expect(
        isQuickJumpShortcut(
          createKeyEvent('k', {
            metaKey: true,
            target: { tagName: 'INPUT' },
          }),
        ),
      ).toBe(true);
      expect(
        isQuickJumpShortcut(
          createKeyEvent('K', {
            ctrlKey: true,
            target: { tagName: 'TEXTAREA' },
          }),
        ),
      ).toBe(true);
      expect(isQuickJumpShortcut(createKeyEvent('k'))).toBe(false);
      expect(
        isQuickJumpShortcut(
          createKeyEvent('k', { ctrlKey: true, shiftKey: true }),
        ),
      ).toBe(false);
      expect(
        isQuickJumpShortcut(
          createKeyEvent('k', { metaKey: true, altKey: true }),
        ),
      ).toBe(false);
      expect(
        isQuickJumpShortcut(
          createKeyEvent('k', { ctrlKey: true, repeat: true }),
        ),
      ).toBe(false);
    });

    it('matches g c quick-jump chord outside editable targets and blocks inside open modals', () => {
      const tracker = createGChordTracker(routes);

      expect(tracker.handleKeydown(createKeyEvent('g'))).toBeNull();
      const second = createKeyEvent('c');
      expect(tracker.handleKeydown(second)).toBe('quick-jump');
      expect(second.preventDefault).toHaveBeenCalledOnce();

      const docWithQuickJumpOpen: DocumentLike = {
        activeElement: { tagName: 'INPUT' },
        querySelector: (selector: string) =>
          selector.includes('[aria-modal="true"]') ? { tagName: 'DIV' } : null,
      };
      const blockedTracker = createGChordTracker(routes, {
        doc: docWithQuickJumpOpen,
      });
      expect(blockedTracker.handleKeydown(createKeyEvent('g'))).toBeNull();
      expect(blockedTracker.isPending()).toBe(false);
      expect(
        canTriggerSingleKeyShortcut(createKeyEvent('\\'), {
          doc: docWithQuickJumpOpen,
        }),
      ).toBe(false);
    });

    it('matches valid g chords within 1000ms and calls preventDefault on completion', () => {
      const tracker = createGChordTracker(routes);

      const first = createKeyEvent('g');
      expect(tracker.handleKeydown(first)).toBeNull();
      expect(first.preventDefault).not.toHaveBeenCalled();
      expect(tracker.isPending()).toBe(true);

      vi.advanceTimersByTime(G_CHORD_TIMEOUT_MS - 1);
      const second = createKeyEvent('s');
      expect(tracker.handleKeydown(second)).toBe('/settings');
      expect(second.preventDefault).toHaveBeenCalledOnce();
      expect(second.defaultPrevented).toBe(true);
      expect(tracker.isPending()).toBe(false);

      tracker.handleKeydown(createKeyEvent('g'));
      const historyKey = createKeyEvent('h');
      expect(tracker.handleKeydown(historyKey)).toBe('/history');
      expect(historyKey.preventDefault).toHaveBeenCalledOnce();
    });

    it('expires pending g chords after 1000ms without preventing downstream single-key handlers', () => {
      const tracker = createGChordTracker(routes);

      tracker.handleKeydown(createKeyEvent('g'));
      expect(tracker.isPending()).toBe(true);

      vi.advanceTimersByTime(G_CHORD_TIMEOUT_MS);
      expect(tracker.isPending()).toBe(false);

      const lateSave = createKeyEvent('s');
      expect(tracker.handleKeydown(lateSave)).toBeNull();
      expect(lateSave.preventDefault).not.toHaveBeenCalled();
    });

    it('resets on unmatched keys, shifted G, opt-out disablement, or editable targets', () => {
      const tracker = createGChordTracker(routes);

      // Uppercase G does not start a chord
      tracker.handleKeydown(createKeyEvent('G', { shiftKey: true }));
      expect(tracker.isPending()).toBe(false);

      // Unmatched follow-up key resets without calling preventDefault
      tracker.handleKeydown(createKeyEvent('g'));
      const unmatched = createKeyEvent('z');
      expect(tracker.handleKeydown(unmatched)).toBeNull();
      expect(unmatched.preventDefault).not.toHaveBeenCalled();
      expect(tracker.isPending()).toBe(false);

      // Opt-out blocks starting and completing chords
      tracker.handleKeydown(createKeyEvent('g'));
      setSingleKeyShortcutsEnabled(false);
      const blockedByPref = createKeyEvent('u');
      expect(tracker.handleKeydown(blockedByPref)).toBeNull();
      expect(blockedByPref.preventDefault).not.toHaveBeenCalled();
      expect(tracker.isPending()).toBe(false);

      // Editable target blocks chord start and completion
      setSingleKeyShortcutsEnabled(true);
      expect(
        tracker.handleKeydown(
          createKeyEvent('g', { target: { tagName: 'INPUT' } }),
        ),
      ).toBeNull();
      expect(tracker.isPending()).toBe(false);
    });
  });

  describe('shell shortcut dispatcher', () => {
    const routes = {
      a: '/',
      u: '/inbox',
      b: '/saved',
      d: '/digest',
      f: '/feeds',
      s: '/settings',
    };

    it('consumes unbound g chords (g h, g x, g v, g /) within G_CHORD_TIMEOUT_MS without triggering view or global actions', () => {
      const onChordNavigate = vi.fn();
      const onGlobalShortcut = vi.fn();
      const onViewShortcut = vi.fn(() => true);
      const dispatcher = createShortcutDispatcher({
        chordRoutes: routes,
        onChordNavigate,
        onGlobalShortcut,
      });
      dispatcher.registerViewHandler({ onShortcut: onViewShortcut });

      for (const followUp of ['h', 'x', 'v', '/']) {
        expect(dispatcher.handleKeydown(createKeyEvent('g'))).toBe(true);
        expect(dispatcher.isChordPending()).toBe(true);

        vi.advanceTimersByTime(G_CHORD_TIMEOUT_MS - 10);
        const unbound = createKeyEvent(followUp);
        expect(dispatcher.handleKeydown(unbound)).toBe(true);
        expect(unbound.preventDefault).not.toHaveBeenCalled();
        expect(dispatcher.isChordPending()).toBe(false);
      }

      // Modifier-only key during pending chord preserves pending window, then consumes shifted follow-up
      expect(dispatcher.handleKeydown(createKeyEvent('g'))).toBe(true);
      expect(
        dispatcher.handleKeydown(createKeyEvent('Shift', { shiftKey: true })),
      ).toBe(false);
      expect(dispatcher.isChordPending()).toBe(true);
      expect(
        dispatcher.handleKeydown(createKeyEvent('H', { shiftKey: true })),
      ).toBe(true);
      expect(dispatcher.isChordPending()).toBe(false);

      expect(onChordNavigate).not.toHaveBeenCalled();
      expect(onGlobalShortcut).not.toHaveBeenCalled();
      expect(onViewShortcut).not.toHaveBeenCalled();
    });

    it('dispatches bound g h chord navigation to /history without triggering view h action', () => {
      const onChordNavigate = vi.fn();
      const onViewShortcut = vi.fn(() => true);
      const dispatcher = createShortcutDispatcher({
        chordRoutes: { ...routes, h: '/history' },
        onChordNavigate,
      });
      dispatcher.registerViewHandler({ onShortcut: onViewShortcut });

      expect(dispatcher.handleKeydown(createKeyEvent('g'))).toBe(true);
      const historyKey = createKeyEvent('h');
      expect(dispatcher.handleKeydown(historyKey)).toBe(true);
      expect(historyKey.preventDefault).toHaveBeenCalledOnce();
      expect(onChordNavigate).toHaveBeenCalledWith('/history');
      expect(onViewShortcut).not.toHaveBeenCalled();
    });

    it('triggers single-key view actions like s after G_CHORD_TIMEOUT_MS elapses', () => {
      const onChordNavigate = vi.fn();
      const savedKeys: string[] = [];
      const dispatcher = createShortcutDispatcher({
        chordRoutes: routes,
        onChordNavigate,
      });
      dispatcher.registerViewHandler({
        onShortcut: (event) => {
          if (!canTriggerSingleKeyShortcut(event)) return false;
          if (event.key === 's' && !event.shiftKey) {
            event.preventDefault();
            savedKeys.push(event.key);
            return true;
          }
          return false;
        },
      });

      dispatcher.handleKeydown(createKeyEvent('g'));
      vi.advanceTimersByTime(G_CHORD_TIMEOUT_MS);

      const saveEvent = createKeyEvent('s');
      expect(dispatcher.handleKeydown(saveEvent)).toBe(true);
      expect(saveEvent.preventDefault).toHaveBeenCalledOnce();
      expect(savedKeys).toEqual(['s']);
      expect(onChordNavigate).not.toHaveBeenCalled();
    });

    it('honors Escape for closing open menus and exiting reader when single-key shortcuts are disabled while enforcing guards', () => {
      setSingleKeyShortcutsEnabled(false);

      let modalOpen = false;
      let openMenuEl: {
        tagName: string;
        open: boolean;
        removeAttribute: Mock<(...args: any[]) => any>;
      } | null = null;
      let activeElement: unknown = { tagName: 'MAIN' };

      const doc: DocumentLike = {
        get activeElement() {
          return activeElement;
        },
        querySelector: (selector: string) => {
          if (
            selector.includes('[data-reader-more][open]') &&
            openMenuEl?.open
          ) {
            return openMenuEl;
          }
          return null;
        },
      };

      const onCloseMenu = vi.fn();
      const onEscape = vi.fn((event: ShortcutKeyEvent) => {
        event.preventDefault();
        return true;
      });

      const dispatcher = createShortcutDispatcher({
        chordRoutes: routes,
        onChordNavigate: vi.fn(),
        isModalOpen: () => modalOpen,
        doc,
      });
      dispatcher.registerViewHandler({ onCloseMenu, onEscape });

      // 1. Modal guard runs before Escape
      modalOpen = true;
      const modalEsc = createKeyEvent('Escape');
      expect(dispatcher.handleKeydown(modalEsc)).toBe(false);
      expect(onEscape).not.toHaveBeenCalled();
      modalOpen = false;

      // 2. Editable target guard blocks Escape
      activeElement = { tagName: 'INPUT' };
      const inputEsc = createKeyEvent('Escape', {
        target: { tagName: 'INPUT' },
      });
      expect(dispatcher.handleKeydown(inputEsc)).toBe(false);
      expect(onEscape).not.toHaveBeenCalled();
      activeElement = { tagName: 'MAIN' };

      // 3. Open overflow menu closes first without exiting reader
      openMenuEl = {
        tagName: 'DETAILS',
        open: true,
        removeAttribute: vi.fn(),
      };
      const menuEsc = createKeyEvent('Escape');
      expect(dispatcher.handleKeydown(menuEsc)).toBe(true);
      expect(menuEsc.preventDefault).toHaveBeenCalledOnce();
      expect(openMenuEl.open).toBe(false);
      expect(onCloseMenu).toHaveBeenCalledWith(openMenuEl);
      expect(onEscape).not.toHaveBeenCalled();

      // 4. Target inside an open menu container still enforces menu guard on Escape
      const openMenuTarget = {
        tagName: 'BUTTON',
        closest: (selector: string) =>
          selector.includes('[data-reader-more]')
            ? { tagName: 'DETAILS', open: true }
            : null,
      };
      expect(
        dispatcher.handleKeydown(
          createKeyEvent('Escape', { target: openMenuTarget }),
        ),
      ).toBe(false);
      expect(onEscape).not.toHaveBeenCalled();

      // 5. Summary inside a closed disclosure menu (open: false) allows second Escape to exit reader
      const closedSummaryTarget = {
        tagName: 'SUMMARY',
        closest: (selector: string) =>
          selector.includes('[data-reader-more]')
            ? { tagName: 'DETAILS', open: false, getAttribute: () => null }
            : null,
      };
      activeElement = closedSummaryTarget;
      const exitFromSummaryEsc = createKeyEvent('Escape', {
        target: closedSummaryTarget,
      });
      expect(dispatcher.handleKeydown(exitFromSummaryEsc)).toBe(true);
      expect(exitFromSummaryEsc.preventDefault).toHaveBeenCalledOnce();
      expect(onEscape).toHaveBeenCalledOnce();

      // 6. With focus on main and no modal or menu open, Escape also exits reader with shortcuts disabled
      activeElement = { tagName: 'MAIN' };
      const exitEsc = createKeyEvent('Escape');
      expect(dispatcher.handleKeydown(exitEsc)).toBe(true);
      expect(exitEsc.preventDefault).toHaveBeenCalledOnce();
      expect(onEscape).toHaveBeenCalledTimes(2);
    });

    it('maintains active view handler across overlapping mount and unmount lifecycles', () => {
      const calls: string[] = [];
      const dispatcher = createShortcutDispatcher({
        chordRoutes: routes,
        onChordNavigate: vi.fn(),
      });

      const unregisterList = dispatcher.registerViewHandler({
        onShortcut: () => {
          calls.push('list');
          return true;
        },
      });
      const unregisterReader = dispatcher.registerViewHandler({
        onShortcut: () => {
          calls.push('reader');
          return true;
        },
      });

      // Old route unmounting after new route mounted keeps new route active
      unregisterList();
      dispatcher.handleKeydown(createKeyEvent('j'));
      expect(calls).toEqual(['reader']);

      unregisterReader();
      expect(dispatcher.handleKeydown(createKeyEvent('j'))).toBe(false);
    });

    it('dispatches structured g c chord actions and conditional backslash toggle-unread global shortcuts', () => {
      type Action = { type: 'route'; href: string } | { type: 'quick-jump' };
      const onChordNavigate = vi.fn();
      let canToggleUnread = true;
      const onGlobalShortcut = vi.fn((action: string) => {
        if (action === 'toggle-unread') return canToggleUnread;
      });

      const dispatcher = createShortcutDispatcher<Action>({
        chordRoutes: {
          a: { type: 'route', href: '/' },
          c: { type: 'quick-jump' },
        },
        onChordNavigate,
        onGlobalShortcut,
      });

      expect(dispatcher.handleKeydown(createKeyEvent('g'))).toBe(true);
      const chordKey = createKeyEvent('c');
      expect(dispatcher.handleKeydown(chordKey)).toBe(true);
      expect(chordKey.preventDefault).toHaveBeenCalledOnce();
      expect(onChordNavigate).toHaveBeenCalledWith({ type: 'quick-jump' });

      const activeToggle = createKeyEvent('\\');
      expect(dispatcher.handleKeydown(activeToggle)).toBe(true);
      expect(activeToggle.preventDefault).toHaveBeenCalledOnce();
      expect(onGlobalShortcut).toHaveBeenCalledWith(
        'toggle-unread',
        activeToggle,
      );

      canToggleUnread = false;
      const noopToggle = createKeyEvent('\\');
      expect(dispatcher.handleKeydown(noopToggle)).toBe(false);
      expect(noopToggle.preventDefault).not.toHaveBeenCalled();
    });

    it('keeps shared shortcut-targets runtime-neutral (null doc default) while keyboard-shortcuts falls back to document', async () => {
      const shortcutTargets = await import('./shortcut-targets');
      vi.stubGlobal('document', {
        activeElement: { tagName: 'DIALOG', open: true },
        querySelector: vi.fn(() => ({ tagName: 'DIALOG', open: true })),
      });

      expect(shortcutTargets.hasShortcutModifiers).toBe(hasShortcutModifiers);
      expect(shortcutTargets.isEditableTarget).toBe(isEditableTarget);
      expect(shortcutTargets.isModalTargetOrOpen({ tagName: 'DIV' })).toBe(
        false,
      );
      expect(isModalTargetOrOpen({ tagName: 'DIV' })).toBe(true);
    });

    it('lets active view shortcut handler claim / before falling back to global search routing', () => {
      const onGlobalShortcut = vi.fn();
      let claimSlash = true;
      const onViewShortcut = vi.fn((event: ShortcutKeyEvent) => {
        if (event.key === '/' && claimSlash) {
          event.preventDefault();
          return true;
        }
        return false;
      });
      const dispatcher = createShortcutDispatcher({
        chordRoutes: routes,
        onChordNavigate: vi.fn(),
        onGlobalShortcut,
      });
      dispatcher.registerViewHandler({ onShortcut: onViewShortcut });

      const claimedEvent = createKeyEvent('/');
      expect(dispatcher.handleKeydown(claimedEvent)).toBe(true);
      expect(onViewShortcut).toHaveBeenCalledTimes(1);
      expect(claimedEvent.preventDefault).toHaveBeenCalledOnce();
      expect(onGlobalShortcut).not.toHaveBeenCalled();

      claimSlash = false;
      const fallbackEvent = createKeyEvent('/');
      expect(dispatcher.handleKeydown(fallbackEvent)).toBe(true);
      expect(onViewShortcut).toHaveBeenCalledTimes(2);
      expect(fallbackEvent.preventDefault).toHaveBeenCalledOnce();
      expect(onGlobalShortcut).toHaveBeenCalledWith('search', fallbackEvent);
    });
  });
});
