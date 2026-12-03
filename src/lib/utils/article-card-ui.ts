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
export const DEFAULT_OVERFLOW_MENU_HEIGHT = 160;
export const OVERFLOW_MENU_MARGIN = 8;
export const OVERFLOW_FOCUS_SCROLL_GUARD_MS = 250;

export type CardSwipeDirection =
  'none' | 'undecided' | 'horizontal' | 'vertical';

export type CardSwipeAction = 'save' | 'hide' | 'restore' | 'thumbs_down';

export type CardSwipeIndicator =
  | {
      direction: 'right';
      label: 'Save' | 'Unsave';
      background: 'var(--color-success-500)' | 'var(--color-warning-500)';
      willUnsave: boolean;
      opacity: number;
    }
  | {
      direction: 'left';
      label: 'Hide' | 'Restore' | 'Dislike + Hide';
      background: 'var(--color-error-500)' | 'var(--color-success-500)';
      willUnsave: false;
      opacity: number;
    };

export type OverflowMenuPlacementInput = {
  triggerTop: number;
  triggerBottom: number;
  menuHeight: number;
  containerTop?: number;
  containerBottom: number;
  obstructionTop?: number | null;
  margin?: number;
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
};

export function shouldFlipOverflowMenu(
  input: OverflowMenuPlacementInput,
): boolean {
  const effectiveTop = Math.max(0, input.containerTop ?? 0);
  const fullBottom = input.containerBottom;
  const effectiveBottom =
    input.obstructionTop != null && input.obstructionTop > effectiveTop
      ? Math.min(fullBottom, input.obstructionTop)
      : fullBottom;
  const resolvedMenuHeight =
    input.menuHeight > 0 ? input.menuHeight : DEFAULT_OVERFLOW_MENU_HEIGHT;
  const margin = input.margin ?? OVERFLOW_MENU_MARGIN;
  const requiredSpace = resolvedMenuHeight + margin;

  const spaceAbove = input.triggerTop - effectiveTop;
  const unobstructedSpaceBelow = effectiveBottom - input.triggerBottom;
  const fullSpaceBelow = fullBottom - input.triggerBottom;

  if (spaceAbove >= requiredSpace) {
    return false;
  }

  if (unobstructedSpaceBelow >= requiredSpace) {
    return true;
  }

  if (fullSpaceBelow >= requiredSpace) {
    return true;
  }

  const isTightContainer = effectiveBottom - effectiveTop < requiredSpace * 2;
  return (
    (isTightContainer ? fullSpaceBelow : unobstructedSpaceBelow) > spaceAbove
  );
}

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

    const menuHasFocus = menuContainsFocusTarget(menu, activeElement);
    if (guardActive && menuHasFocus) {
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
  } = {},
): boolean {
  return (
    !options.savedOnly && !options.isBoostReview && options.canHide !== false
  );
}

export function clampCardSwipeOffset(
  dx: number,
  options: {
    savedOnly?: boolean;
    isBoostReview?: boolean;
    canHide?: boolean;
    canSave?: boolean;
  } = {},
): number {
  if (!canSwipeCardLeft(options) && dx <= 0) {
    return 0;
  }
  if (options.canSave === false && dx >= 0) {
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
  hidden?: boolean | number | null;
  rejected?: boolean | number | null;
  thumbsDown?: boolean | number | null;
}): CardSwipeAction | null {
  if (
    input.swipeDirection !== 'horizontal' ||
    Math.abs(input.dx) <= Math.abs(input.dy)
  ) {
    return null;
  }

  if (canSwipeCardLeft(input)) {
    const isRejected = Boolean(input.rejected || input.thumbsDown);
    const isHiddenOrRejected = Boolean(input.hidden || isRejected);
    if (input.canDislike !== false && input.dx < -SWIPE_LONG_LEFT_THRESHOLD) {
      return isRejected ? 'restore' : 'thumbs_down';
    }
    if (input.dx < -SWIPE_ACTION_THRESHOLD) {
      return isHiddenOrRejected ? 'restore' : 'hide';
    }
  }

  if (input.canSave !== false && input.dx > SWIPE_ACTION_THRESHOLD) {
    return 'save';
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
  hidden?: boolean | number | null;
  rejected?: boolean | number | null;
  thumbsDown?: boolean | number | null;
}): CardSwipeIndicator | null {
  if (input.swipeOffset > 0 && input.canSave !== false) {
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

  if (input.swipeOffset < 0 && canSwipeCardLeft(input)) {
    const isRejected = Boolean(input.rejected || input.thumbsDown);
    const isHiddenOrRejected = Boolean(input.hidden || isRejected);
    const willDislike =
      input.canDislike !== false &&
      input.swipeOffset < -SWIPE_LONG_LEFT_THRESHOLD &&
      !isRejected;
    const willRestore = !willDislike && isHiddenOrRejected;
    return {
      direction: 'left',
      label: willDislike ? 'Dislike + Hide' : willRestore ? 'Restore' : 'Hide',
      background: willRestore
        ? 'var(--color-success-500)'
        : 'var(--color-error-500)',
      willUnsave: false,
      opacity: Math.min(
        Math.abs(input.swipeOffset) / SWIPE_ACTION_THRESHOLD,
        0.8,
      ),
    };
  }

  return null;
}
