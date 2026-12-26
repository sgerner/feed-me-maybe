import {
  asElementLike,
  hasShortcutModifiers,
  isEditableTarget,
  isInteractiveTarget,
  isModalTargetOrOpen as isModalTargetOrOpenWithDoc,
  type DocumentLike,
} from './shortcut-targets.ts';

export {
  hasShortcutModifiers,
  isEditableTarget,
  isInteractiveTarget,
  type DocumentLike,
};

const SINGLE_KEY_SHORTCUTS_KEY = 'feed-me-maybe:single-key-shortcuts';
let sessionPreference: boolean | undefined;

export const SINGLE_KEY_SHORTCUTS_CHANGE_EVENT =
  'feed-me-maybe:single-key-shortcuts-change';
export const G_CHORD_TIMEOUT_MS = 1000;

const MENU_SELECTOR =
  '[data-article-overflow], [data-reader-more], [data-reader-snooze]';
const OPEN_MENU_DOCUMENT_SELECTOR =
  '[data-article-overflow][open], [data-reader-more][open], [data-reader-snooze][open]';
const MODIFIER_ONLY_KEYS = new Set(['Shift', 'Control', 'Alt', 'Meta']);

export type ShortcutKeyEvent = {
  key: string;
  shiftKey?: boolean;
  altKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  isComposing?: boolean;
  repeat?: boolean;
  defaultPrevented?: boolean;
  target?: EventTarget | null | unknown;
  preventDefault: () => void;
};

export function getSingleKeyShortcutsEnabled(): boolean {
  if (sessionPreference !== undefined) return sessionPreference;
  try {
    return localStorage.getItem(SINGLE_KEY_SHORTCUTS_KEY) !== 'false';
  } catch {
    return true;
  }
}

export function setSingleKeyShortcutsEnabled(enabled: boolean): void {
  try {
    localStorage.setItem(SINGLE_KEY_SHORTCUTS_KEY, String(enabled));
    sessionPreference = undefined;
  } catch {
    sessionPreference = enabled;
  }

  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(SINGLE_KEY_SHORTCUTS_CHANGE_EVENT));
  }
}

export function isQuickJumpShortcut(
  event: Pick<
    ShortcutKeyEvent,
    | 'key'
    | 'shiftKey'
    | 'altKey'
    | 'ctrlKey'
    | 'metaKey'
    | 'isComposing'
    | 'repeat'
    | 'defaultPrevented'
  >,
): boolean {
  if (event.defaultPrevented || event.repeat || event.isComposing) {
    return false;
  }
  if (event.altKey || event.shiftKey) {
    return false;
  }
  const hasPrimaryModifier = Boolean(event.metaKey || event.ctrlKey);
  if (!hasPrimaryModifier) {
    return false;
  }
  return event.key.toLowerCase() === 'k';
}

export function isModalTargetOrOpen(
  target: unknown,
  doc: DocumentLike | null | undefined = typeof document !== 'undefined'
    ? document
    : null,
): boolean {
  return isModalTargetOrOpenWithDoc(target, doc);
}

function isOpenOrMockMenuElement(value: unknown): boolean {
  const menu = asElementLike(value);
  if (!menu) return false;
  if (menu.open === true) return true;
  if (typeof menu.getAttribute === 'function') {
    return menu.getAttribute('open') !== null;
  }
  return menu.open !== false;
}

function isMenuTargetOrOpen(
  target: unknown,
  doc: DocumentLike | null | undefined,
): boolean {
  const node = asElementLike(target);
  if (node && typeof node.closest === 'function') {
    const targetMenu = node.closest(MENU_SELECTOR);
    if (isOpenOrMockMenuElement(targetMenu)) {
      return true;
    }
  }
  if (!doc) return false;

  const activeElement = asElementLike(doc.activeElement);
  if (activeElement && typeof activeElement.closest === 'function') {
    const activeMenu = activeElement.closest(MENU_SELECTOR);
    if (isOpenOrMockMenuElement(activeMenu)) {
      return true;
    }
  }

  return Boolean(
    typeof doc.querySelector === 'function' &&
    doc.querySelector(OPEN_MENU_DOCUMENT_SELECTOR),
  );
}

export function canTriggerSingleKeyShortcut(
  event: Pick<
    ShortcutKeyEvent,
    | 'defaultPrevented'
    | 'repeat'
    | 'altKey'
    | 'ctrlKey'
    | 'metaKey'
    | 'isComposing'
    | 'target'
  >,
  options: {
    allowRepeat?: boolean;
    enabled?: boolean;
    doc?: DocumentLike | null;
  } = {},
): boolean {
  if (event.defaultPrevented) return false;
  if (!options.allowRepeat && event.repeat) return false;
  if (hasShortcutModifiers(event)) return false;

  const enabled = options.enabled ?? getSingleKeyShortcutsEnabled();
  if (!enabled) return false;

  const doc =
    options.doc !== undefined
      ? options.doc
      : typeof document !== 'undefined'
        ? document
        : null;

  if (isEditableTarget(event.target)) return false;
  if (doc?.activeElement && isEditableTarget(doc.activeElement)) return false;
  if (isModalTargetOrOpen(event.target, doc)) return false;
  if (isMenuTargetOrOpen(event.target, doc)) return false;

  return true;
}

export interface GChordTracker<T = string> {
  handleKeydown(event: ShortcutKeyEvent): T | null;
  reset(): void;
  isPending(): boolean;
}

export function createGChordTracker<T = string>(
  chords: Record<string, T>,
  options: {
    timeoutMs?: number;
    now?: () => number;
    doc?: DocumentLike | null;
    enabled?: () => boolean;
  } = {},
): GChordTracker<T> {
  const timeoutMs = options.timeoutMs ?? G_CHORD_TIMEOUT_MS;
  const now = options.now ?? Date.now;
  let pendingAt: number | null = null;
  let timeoutId: ReturnType<typeof setTimeout> | null = null;

  function reset(): void {
    pendingAt = null;
    if (timeoutId !== null) {
      clearTimeout(timeoutId);
      timeoutId = null;
    }
  }

  function isPending(): boolean {
    if (pendingAt === null) return false;
    if (now() - pendingAt >= timeoutMs) {
      reset();
      return false;
    }
    return true;
  }

  function handleKeydown(event: ShortcutKeyEvent): T | null {
    if (MODIFIER_ONLY_KEYS.has(event.key)) {
      return null;
    }

    if (
      !canTriggerSingleKeyShortcut(event, {
        doc: options.doc,
        enabled: options.enabled?.(),
      })
    ) {
      reset();
      return null;
    }

    if (isPending()) {
      reset();
      if (!event.shiftKey && Object.hasOwn(chords, event.key)) {
        event.preventDefault();
        return chords[event.key];
      }
      return null;
    }

    if (event.key === 'g' && !event.shiftKey) {
      pendingAt = now();
      timeoutId = setTimeout(() => {
        pendingAt = null;
        timeoutId = null;
      }, timeoutMs);
    }

    return null;
  }

  return {
    handleKeydown,
    reset,
    isPending,
  };
}

export const SHORTCUT_SHELL_CONTEXT_KEY = 'feed-me-maybe:shortcut-shell';

export type ShortcutGlobalAction =
  'help' | 'add-feed' | 'sync' | 'search' | 'toggle-unread';

type ShortcutMenuElementLike = {
  open?: boolean;
  contains?: (node: unknown) => boolean;
  removeAttribute?: (name: string) => void;
};

export type ShortcutViewRegistration = {
  onCloseMenu?: (menu: unknown) => void;
  onEscape?: (event: ShortcutKeyEvent) => boolean | void;
  onShortcut?: (event: ShortcutKeyEvent) => boolean | void;
};

export type ShortcutShellContext = {
  registerViewHandler: (handler: ShortcutViewRegistration) => () => void;
  focusMainContent: () => void;
};

export interface ShortcutDispatcher {
  handleKeydown(event: ShortcutKeyEvent): boolean;
  registerViewHandler(handler: ShortcutViewRegistration): () => void;
  reset(): void;
  isChordPending(): boolean;
}

type DocumentWithQueryAll = DocumentLike & {
  querySelectorAll?: (selector: string) => Iterable<unknown>;
};

function getOpenMenus(
  doc: DocumentLike | null | undefined,
): ShortcutMenuElementLike[] {
  if (!doc) return [];
  const docWithAll = doc as DocumentWithQueryAll;
  if (typeof docWithAll.querySelectorAll === 'function') {
    const matches = Array.from(
      docWithAll.querySelectorAll(OPEN_MENU_DOCUMENT_SELECTOR),
    )
      .map((item) => asElementLike(item) as ShortcutMenuElementLike | null)
      .filter((item): item is ShortcutMenuElementLike => item !== null);
    if (matches.length > 0) return matches;
  }
  if (typeof doc.querySelector === 'function') {
    const single = asElementLike(
      doc.querySelector(OPEN_MENU_DOCUMENT_SELECTOR),
    ) as ShortcutMenuElementLike | null;
    if (single) return [single];
  }
  return [];
}

export function createShortcutDispatcher<T = string>(options: {
  chordRoutes: Record<string, T>;
  onChordNavigate: (route: T) => void;
  onGlobalShortcut?: (
    action: ShortcutGlobalAction,
    event: ShortcutKeyEvent,
  ) => boolean | void;
  isModalOpen?: () => boolean;
  enabled?: () => boolean;
  timeoutMs?: number;
  now?: () => number;
  doc?: DocumentLike | null;
}): ShortcutDispatcher {
  const chordTracker = createGChordTracker(options.chordRoutes, {
    timeoutMs: options.timeoutMs,
    now: options.now,
    doc: options.doc,
    enabled: options.enabled,
  });
  const viewStack: ShortcutViewRegistration[] = [];

  function resolveDoc(): DocumentLike | null {
    return options.doc !== undefined
      ? options.doc
      : typeof document !== 'undefined'
        ? document
        : null;
  }

  function registerViewHandler(handler: ShortcutViewRegistration): () => void {
    viewStack.push(handler);
    return () => {
      const index = viewStack.lastIndexOf(handler);
      if (index >= 0) {
        viewStack.splice(index, 1);
      }
    };
  }

  function reset(): void {
    chordTracker.reset();
  }

  function isChordPending(): boolean {
    return chordTracker.isPending();
  }

  function handleKeydown(event: ShortcutKeyEvent): boolean {
    if (event.defaultPrevented) {
      chordTracker.reset();
      return false;
    }

    if (MODIFIER_ONLY_KEYS.has(event.key)) {
      return false;
    }

    const doc = resolveDoc();

    if (options.isModalOpen?.() || isModalTargetOrOpen(event.target, doc)) {
      chordTracker.reset();
      return false;
    }

    const activeView =
      viewStack.length > 0 ? viewStack[viewStack.length - 1] : null;

    if (event.key === 'Escape') {
      chordTracker.reset();
      if (event.repeat || event.shiftKey || hasShortcutModifiers(event)) {
        return false;
      }
      if (isEditableTarget(event.target)) return false;
      if (doc?.activeElement && isEditableTarget(doc.activeElement)) {
        return false;
      }

      const openMenus = getOpenMenus(doc);
      if (openMenus.length > 0) {
        event.preventDefault();
        for (const menu of openMenus) {
          menu.open = false;
          menu.removeAttribute?.('open');
        }
        activeView?.onCloseMenu?.(openMenus[0]);
        return true;
      }

      if (isMenuTargetOrOpen(event.target, doc)) {
        return false;
      }

      if (activeView?.onEscape) {
        return activeView.onEscape(event) !== false;
      }
      return false;
    }

    const hadPendingChord = chordTracker.isPending();
    const chordRoute = chordTracker.handleKeydown(event);
    if (chordRoute !== null) {
      options.onChordNavigate(chordRoute);
      return true;
    }
    if (hadPendingChord || chordTracker.isPending()) {
      return hadPendingChord
        ? !hasShortcutModifiers(event) &&
            !isEditableTarget(event.target) &&
            !(doc?.activeElement && isEditableTarget(doc.activeElement))
        : true;
    }

    const enabled = options.enabled?.();
    if (canTriggerSingleKeyShortcut(event, { enabled, doc })) {
      if (event.key === '?' && options.onGlobalShortcut) {
        event.preventDefault();
        options.onGlobalShortcut('help', event);
        return true;
      }
      if (event.key === '+' && options.onGlobalShortcut) {
        event.preventDefault();
        options.onGlobalShortcut('add-feed', event);
        return true;
      }
      if (event.key === 'R' && options.onGlobalShortcut) {
        event.preventDefault();
        options.onGlobalShortcut('sync', event);
        return true;
      }
      if (event.key === '/') {
        if (activeView?.onShortcut?.(event)) {
          return true;
        }
        if (options.onGlobalShortcut) {
          event.preventDefault();
          options.onGlobalShortcut('search', event);
          return true;
        }
        return false;
      }
      if (event.key === '\\' && options.onGlobalShortcut) {
        if (options.onGlobalShortcut('toggle-unread', event) !== false) {
          if (!event.defaultPrevented) {
            event.preventDefault();
          }
          return true;
        }
      }
    }

    if (activeView?.onShortcut) {
      return Boolean(activeView.onShortcut(event));
    }

    return false;
  }

  return {
    handleKeydown,
    registerViewHandler,
    reset,
    isChordPending,
  };
}
