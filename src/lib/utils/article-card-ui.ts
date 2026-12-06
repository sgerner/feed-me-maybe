import {
  closeDisclosureMenu,
  focusDisclosureSummary,
  isDisclosureOpen,
} from './disclosure-menu.ts';

export const SWIPE_INTENT_THRESHOLD = 10;
export const SWIPE_DIRECTION_RATIO = 1.2;
export const SWIPE_ACTION_THRESHOLD = 60;
export const SWIPE_LONG_LEFT_THRESHOLD = 140;
export const MAX_SWIPE_OFFSET = 180;
export const SWIPE_DAMPING = 0.8;
export const OVERFLOW_FOCUS_SCROLL_GUARD_MS = 250;

export type CardSwipeDirection =
  'none' | 'undecided' | 'horizontal' | 'vertical';

export type CardSwipeAction =
  'save' | 'hide' | 'thumbs_down' | 'unhide' | 'restore';

export type CardSwipeIndicator =
  | {
      direction: 'right';
      label: 'Save' | 'Unsave' | 'Restore';
      background: 'var(--color-success-500)' | 'var(--color-warning-500)';
      willUnsave: boolean;
      opacity: number;
    }
  | {
      direction: 'left';
      label: 'Hide' | 'Dislike + Hide';
      background: 'var(--color-error-500)';
      willUnsave: false;
      opacity: number;
    };

export type OverflowMenuSummaryLike = {
  isConnected?: boolean;
  tagName?: string;
  focus?: (options?: { preventScroll?: boolean }) => void;
};

export type OverflowMenuElementLike = {
  open?: boolean;
  isConnected?: boolean;
  tagName?: string;
  children?: ArrayLike<unknown>;
  hasAttribute?: (name: string) => boolean;
  removeAttribute?: (name: string) => void;
  contains?: (other: Node | null) => boolean;
  querySelector?: (selector: string) => OverflowMenuSummaryLike | null;
};

export type OverflowMenuRootLike = {
  activeElement?: unknown;
  querySelectorAll: (selector: string) => Iterable<OverflowMenuElementLike>;
};

export type CloseOpenOverflowMenusOptions = {
  except?: OverflowMenuElementLike | null;
  isRestoringScroll?: boolean;
  activeElement?: unknown;
  focusScrollGuardArmedAt?: number | null;
  now?: number;
  focusScrollGuardMs?: number;
  restoreFocusSummary?: boolean;
  preserveFocusedMenu?: boolean;
};

export function isWithinOverflowFocusScrollGuard(options: {
  focusScrollGuardArmedAt?: number | null;
  now?: number;
  focusScrollGuardMs?: number;
}): boolean {
  if (options.focusScrollGuardArmedAt == null) {
    return false;
  }
  const now = options.now ?? Date.now();
  const guardMs = options.focusScrollGuardMs ?? OVERFLOW_FOCUS_SCROLL_GUARD_MS;
  const elapsed = now - options.focusScrollGuardArmedAt;
  return elapsed >= 0 && elapsed < guardMs;
}

function menuContainsFocusTarget(
  menu: OverflowMenuElementLike,
  target: unknown,
): boolean {
  if (!target || typeof target !== 'object') return false;
  if (menu.isConnected === false) return false;
  const targetLike = target as {
    isConnected?: boolean;
    tagName?: unknown;
  };
  if (targetLike.isConnected === false) return false;
  if (typeof targetLike.tagName === 'string') {
    const upperTag = targetLike.tagName.toUpperCase();
    if (upperTag === 'BODY' || upperTag === 'HTML') return false;
  }
  if (menu === target) return true;

  if (typeof menu.contains === 'function') {
    try {
      if (menu.contains(target as Node)) {
        return true;
      }
    } catch {
      // Fall back to parent traversal for non-Node mocks.
    }
  }

  let current: unknown =
    (target as { parentElement?: unknown; parentNode?: unknown })
      .parentElement ??
    (target as { parentElement?: unknown; parentNode?: unknown }).parentNode ??
    null;
  while (current && typeof current === 'object') {
    if (current === menu) return true;
    current =
      (current as { parentElement?: unknown; parentNode?: unknown })
        .parentElement ??
      (current as { parentElement?: unknown; parentNode?: unknown })
        .parentNode ??
      null;
  }

  return false;
}

function restoreMenuSummaryFocus(menu: OverflowMenuElementLike): void {
  const focused = focusDisclosureSummary(
    menu as unknown as HTMLDetailsElement,
    { preventScroll: true },
  );
  if (focused) return;

  if (menu.isConnected === false) return;
  const summary = menu.querySelector?.('summary');
  if (
    summary &&
    summary.isConnected !== false &&
    typeof summary.focus === 'function'
  ) {
    summary.focus({ preventScroll: true });
  }
}
export function closeOpenOverflowMenus(
  root: OverflowMenuRootLike | null | undefined,
  options: CloseOpenOverflowMenusOptions = {},
): number {
  if (!root || options.isRestoringScroll) {
    return 0;
  }

  const activeElement =
    options.activeElement !== undefined
      ? options.activeElement
      : root.activeElement;
  const guardActive = isWithinOverflowFocusScrollGuard({
    focusScrollGuardArmedAt: options.focusScrollGuardArmedAt,
    now: options.now,
    focusScrollGuardMs: options.focusScrollGuardMs,
  });

  let closed = 0;
  for (const menu of root.querySelectorAll('[data-article-overflow][open]')) {
    if (
      menu === options.except ||
      !isDisclosureOpen(
        menu as Pick<HTMLDetailsElement, 'open'> & {
          hasAttribute?: (name: string) => boolean;
        },
      )
    ) {
      continue;
    }

    if (menu.isConnected === false) {
      closeDisclosureMenu(menu as unknown as Element, { focusSummary: false });
      menu.open = false;
      menu.removeAttribute?.('open');
      closed += 1;
      continue;
    }

    const menuHasFocus = menuContainsFocusTarget(menu, activeElement);
    if ((guardActive || options.preserveFocusedMenu) && menuHasFocus) {
      continue;
    }

    closeDisclosureMenu(menu as unknown as Element, { focusSummary: false });
    menu.open = false;
    menu.removeAttribute?.('open');
    closed += 1;

    if (menuHasFocus && options.restoreFocusSummary !== false) {
      restoreMenuSummaryFocus(menu);
    }
  }

  return closed;
}

export function canSwipeCardLeft(
  options: {
    savedOnly?: boolean;
    isBoostReview?: boolean;
    canHide?: boolean;
    isHiddenCard?: boolean;
  } = {},
): boolean {
  return (
    !options.savedOnly &&
    !options.isBoostReview &&
    options.canHide !== false &&
    !options.isHiddenCard
  );
}

export function clampCardSwipeOffset(
  dx: number,
  options: {
    savedOnly?: boolean;
    isBoostReview?: boolean;
    canHide?: boolean;
    canSave?: boolean;
    canRestore?: boolean;
    isHiddenCard?: boolean;
  } = {},
): number {
  if (!canSwipeCardLeft(options) && dx <= 0) {
    return 0;
  }
  if (
    options.canSave === false &&
    !options.isHiddenCard &&
    !options.canRestore &&
    dx >= 0
  ) {
    return 0;
  }

  const raw = dx * SWIPE_DAMPING;
  return Math.max(-MAX_SWIPE_OFFSET, Math.min(MAX_SWIPE_OFFSET, raw));
}

export function resolveCardSwipeAction(input: {
  dx: number;
  dy: number;
  swipeDirection: CardSwipeDirection;
  savedOnly?: boolean;
  isBoostReview?: boolean;
  canHide?: boolean;
  canDislike?: boolean;
  canSave?: boolean;
  canRestore?: boolean;
  isHiddenCard?: boolean;
  isRejectedCard?: boolean;
}): CardSwipeAction | null {
  if (
    input.swipeDirection !== 'horizontal' ||
    Math.abs(input.dx) <= Math.abs(input.dy)
  ) {
    return null;
  }

  if (canSwipeCardLeft(input)) {
    if (input.canDislike !== false && input.dx < -SWIPE_LONG_LEFT_THRESHOLD) {
      return 'thumbs_down';
    }
    if (input.dx < -SWIPE_ACTION_THRESHOLD) {
      return 'hide';
    }
  }

  if (input.dx > SWIPE_ACTION_THRESHOLD) {
    if (input.isHiddenCard || input.canRestore) {
      return input.isRejectedCard ? 'restore' : 'unhide';
    }
    if (input.canSave !== false) {
      return 'save';
    }
  }

  return null;
}

export function getCardSwipeIndicator(input: {
  swipeOffset: number;
  saved?: boolean | number | null;
  savedOnly?: boolean;
  isBoostReview?: boolean;
  canHide?: boolean;
  canDislike?: boolean;
  canSave?: boolean;
  canRestore?: boolean;
  isHiddenCard?: boolean;
}): CardSwipeIndicator | null {
  const isRestorable = Boolean(input.isHiddenCard || input.canRestore);
  if (input.swipeOffset > 0) {
    if (isRestorable) {
      return {
        direction: 'right',
        label: 'Restore',
        background: 'var(--color-success-500)',
        willUnsave: false,
        opacity: Math.min(
          Math.abs(input.swipeOffset) / SWIPE_ACTION_THRESHOLD,
          0.8,
        ),
      };
    }
    if (input.canSave === false) {
      return null;
    }
    const willUnsave = Boolean(input.savedOnly || input.saved);
    return {
      direction: 'right',
      label: willUnsave ? 'Unsave' : 'Save',
      background: willUnsave
        ? 'var(--color-warning-500)'
        : 'var(--color-success-500)',
      willUnsave,
      opacity: Math.min(
        Math.abs(input.swipeOffset) / SWIPE_ACTION_THRESHOLD,
        0.8,
      ),
    };
  }

  if (input.swipeOffset < 0 && !input.isHiddenCard && canSwipeCardLeft(input)) {
    return {
      direction: 'left',
      label:
        input.canDislike !== false &&
        input.swipeOffset < -SWIPE_LONG_LEFT_THRESHOLD
          ? 'Dislike + Hide'
          : 'Hide',
      background: 'var(--color-error-500)',
      willUnsave: false,
      opacity: Math.min(
        Math.abs(input.swipeOffset) / SWIPE_ACTION_THRESHOLD,
        0.8,
      ),
    };
  }

  return null;
}
