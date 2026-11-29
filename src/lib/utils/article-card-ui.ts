export const SWIPE_INTENT_THRESHOLD = 10;
export const SWIPE_DIRECTION_RATIO = 1.2;
export const SWIPE_ACTION_THRESHOLD = 60;
export const SWIPE_LONG_LEFT_THRESHOLD = 140;
export const MAX_SWIPE_OFFSET = 180;
export const SWIPE_DAMPING = 0.8;
export const DEFAULT_OVERFLOW_MENU_HEIGHT = 160;
export const OVERFLOW_MENU_MARGIN = 8;

export type CardSwipeDirection =
  'none' | 'undecided' | 'horizontal' | 'vertical';

export type CardSwipeAction =
  'save' | 'hide' | 'unhide' | 'restore' | 'thumbs_down';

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
      background: 'var(--color-error-500)' | 'var(--color-primary-500)';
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

export type OverflowMenuElementLike = {
  open: boolean;
  removeAttribute?: (name: string) => void;
};

export type OverflowMenuRootLike = {
  querySelectorAll: (selector: string) => Iterable<OverflowMenuElementLike>;
};

export function shouldFlipOverflowMenu(
  input: OverflowMenuPlacementInput,
): boolean {
  const effectiveTop = Math.max(0, input.containerTop ?? 0);
  const effectiveBottom =
    input.obstructionTop != null && input.obstructionTop > effectiveTop
      ? Math.min(input.containerBottom, input.obstructionTop)
      : input.containerBottom;
  const resolvedMenuHeight =
    input.menuHeight > 0 ? input.menuHeight : DEFAULT_OVERFLOW_MENU_HEIGHT;
  const margin = input.margin ?? OVERFLOW_MENU_MARGIN;
  const requiredSpace = resolvedMenuHeight + margin;

  const spaceAbove = input.triggerTop - effectiveTop;
  const spaceBelow = effectiveBottom - input.triggerBottom;

  if (spaceAbove >= requiredSpace) {
    return false;
  }

  return spaceBelow > spaceAbove;
}

export function closeOpenOverflowMenus(
  root: OverflowMenuRootLike | null | undefined,
  options: {
    except?: OverflowMenuElementLike | null;
    isRestoringScroll?: boolean;
  } = {},
): number {
  if (!root || options.isRestoringScroll) {
    return 0;
  }

  let closed = 0;
  for (const menu of root.querySelectorAll('[data-article-overflow][open]')) {
    if (menu === options.except || !menu.open) {
      continue;
    }
    menu.open = false;
    menu.removeAttribute?.('open');
    closed += 1;
  }

  return closed;
}

export function canSwipeCardLeft(
  options: {
    savedOnly?: boolean;
    isBoostReview?: boolean;
  } = {},
): boolean {
  return !options.savedOnly && !options.isBoostReview;
}

export function clampCardSwipeOffset(
  dx: number,
  options: {
    savedOnly?: boolean;
    isBoostReview?: boolean;
  } = {},
): number {
  if (!canSwipeCardLeft(options) && dx <= 0) {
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
  hidden?: boolean | number | null;
  rejected?: boolean | number | null;
}): CardSwipeAction | null {
  if (
    input.swipeDirection !== 'horizontal' ||
    Math.abs(input.dx) <= Math.abs(input.dy)
  ) {
    return null;
  }

  if (canSwipeCardLeft(input)) {
    if (input.dx < -SWIPE_LONG_LEFT_THRESHOLD) {
      return 'thumbs_down';
    }
    if (input.dx < -SWIPE_ACTION_THRESHOLD) {
      if (input.rejected) {
        return 'restore';
      }
      if (input.hidden) {
        return 'unhide';
      }
      return 'hide';
    }
  }

  if (input.dx > SWIPE_ACTION_THRESHOLD) {
    return 'save';
  }

  return null;
}

export function getCardSwipeIndicator(input: {
  swipeOffset: number;
  saved?: boolean | number | null;
  savedOnly?: boolean;
  isBoostReview?: boolean;
  hidden?: boolean | number | null;
  rejected?: boolean | number | null;
}): CardSwipeIndicator | null {
  if (input.swipeOffset > 0) {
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
    const isLongLeft = input.swipeOffset < -SWIPE_LONG_LEFT_THRESHOLD;
    const isRestore = !isLongLeft && Boolean(input.hidden || input.rejected);
    return {
      direction: 'left',
      label: isLongLeft ? 'Dislike + Hide' : isRestore ? 'Restore' : 'Hide',
      background: isRestore
        ? 'var(--color-primary-500)'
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
