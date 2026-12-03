const CARD_CONTROL_SELECTOR =
  'button, summary, [data-article-overflow], [data-card-action-cluster], [data-card-action]';
const CARD_INTERACTIVE_SELECTOR =
  'a.article-card-link, a, button, summary, [data-article-overflow], [data-card-action-cluster], [data-card-action]';
const OPEN_OVERFLOW_SELECTOR = '[data-article-overflow][open]';

export const DEFAULT_SWIPE_COOLDOWN_MS = 300;
export const DEFAULT_DISMISS_SUPPRESS_TIMEOUT_MS = 500;
export const DEFAULT_POST_POINTER_UP_WINDOW_MS = 100;
export const DEFAULT_OVERFLOW_MENU_GAP_PX = 8;
export const MIN_OVERFLOW_MENU_MAX_HEIGHT_PX = 58;

type ElementLike = {
  closest?: (selector: string) => unknown;
  parentElement?: ElementLike | null;
};

export type DetailsElementLike = {
  open: boolean;
};

export type SelectionLike = {
  isCollapsed?: boolean;
  rangeCount?: number;
  toString: () => string;
};

export type SwipePointerEventLike = {
  isPrimary?: boolean;
  pointerType?: string;
  button?: number;
  target?: unknown;
};

export type CardBodyMouseEventLike = {
  button?: number;
  detail?: number;
  metaKey?: boolean;
  ctrlKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
  defaultPrevented?: boolean;
  type?: string;
  target?: unknown;
};

export type SuppressibleEventLike = {
  preventDefault?: () => void;
  stopPropagation?: () => void;
  stopImmediatePropagation?: () => void;
};

export type CardBodyClickResolution =
  | { action: 'ignore' }
  | { action: 'open-article' }
  | {
      action: 'open-new-tab';
      writeQueue: boolean;
      recordExternalOpen: boolean;
    };

export type CardLinkClickResolution =
  | { action: 'ignore'; preventDefault: boolean }
  | { action: 'open-article' }
  | {
      action: 'allow-new-tab';
      writeQueue: boolean;
      recordExternalOpen: boolean;
    };

export type OverflowMenuPlacement = 'up' | 'down';

export type OverflowMenuLayout = {
  placement: OverflowMenuPlacement;
  maxHeight: number;
};

export type OverflowMenuPlacementMetrics = {
  triggerTop: number;
  triggerBottom: number;
  menuHeight: number;
  viewportHeight: number;
  containerTop?: number;
  containerBottom?: number;
  mobileNavHeight?: number;
  gap?: number;
};

export type ThumbnailCandidate = {
  id: string;
  image_url?: string | null;
};

export type ImageElementLike = {
  complete?: boolean;
  naturalWidth?: number;
};

function asElementLike(value: unknown): ElementLike | null {
  if (!value || typeof value !== 'object') return null;
  const candidate = value as ElementLike;
  if (typeof candidate.closest === 'function') return candidate;
  if (
    candidate.parentElement &&
    typeof candidate.parentElement === 'object' &&
    typeof candidate.parentElement.closest === 'function'
  ) {
    return candidate.parentElement;
  }
  return null;
}

function matchesClosest(target: unknown, selector: string): boolean {
  const element = asElementLike(target);
  return Boolean(element?.closest?.(selector));
}

/**
 * Checks whether an event target is inside an interactive card control
 * (`button`, `summary`, or `[data-article-overflow]`).
 */
export function isCardControlTarget(target: unknown): boolean {
  return matchesClosest(target, CARD_CONTROL_SELECTOR);
}

/**
 * Checks whether an event target is inside `a.article-card-link` or another
 * interactive control that handles its own pointer activation.
 */
export function isCardLinkTarget(target: unknown): boolean {
  return matchesClosest(target, CARD_INTERACTIVE_SELECTOR);
}

/**
 * Guards card swipe initiation so only primary touch/pen gestures outside
 * interactive controls begin tracking horizontal swipes (`mouse` is excluded).
 */
export function shouldStartCardSwipe(event: SwipePointerEventLike): boolean {
  if (!event.isPrimary) return false;
  if (event.pointerType === 'mouse') return false;
  if (typeof event.button === 'number' && event.button !== 0) return false;
  if (isCardControlTarget(event.target)) return false;
  return true;
}

/**
 * Returns `true` when the active document selection contains non-whitespace
 * selected text so text-selection drags on `.article-card-body` do not open
 * the article on mouse release.
 */
export function hasSelectedText(
  selection: SelectionLike | null | undefined,
): boolean {
  if (!selection) return false;
  if (selection.isCollapsed === true) return false;
  if (typeof selection.rangeCount === 'number' && selection.rangeCount <= 0) {
    return false;
  }
  return selection.toString().trim().length > 0;
}

/**
 * Returns `true` when middle-button `mousedown` on `.article-card-body` should
 * call `preventDefault()` to suppress browser autoscroll before `auxclick`
 * opens the article in a new tab.
 */
export function shouldPreventCardBodyMiddleMouseDown(
  event: Pick<CardBodyMouseEventLike, 'button' | 'defaultPrevented' | 'target'>,
): boolean {
  if (event.defaultPrevented) return false;
  if (event.button !== 1) return false;
  if (isCardLinkTarget(event.target)) return false;
  return true;
}

/**
 * Resolves `.article-card-body` `click` and `auxclick` events while ignoring
 * `a.article-card-link` targets, active text selections, post-swipe clicks,
 * and unsupported button/modifier combinations. When `articleOpenMode` is
 * `'tab'`, `writeQueue` is `false` because cards open their resolved external
 * destination (`external_url` when present, otherwise `url`) directly.
 */
export function resolveCardBodyClickAction(
  event: CardBodyMouseEventLike,
  options: {
    selection?: SelectionLike | null;
    now?: number;
    lastSwipeTime?: number;
    swipeCooldownMs?: number;
    articleOpenMode?: string;
  } = {},
): CardBodyClickResolution {
  if (event.defaultPrevented) return { action: 'ignore' };
  if (isCardLinkTarget(event.target)) return { action: 'ignore' };
  if (hasSelectedText(options.selection)) return { action: 'ignore' };

  const now = options.now ?? Date.now();
  const lastSwipeTime = options.lastSwipeTime ?? 0;
  const cooldownMs = options.swipeCooldownMs ?? DEFAULT_SWIPE_COOLDOWN_MS;
  if (lastSwipeTime > 0 && now - lastSwipeTime < cooldownMs) {
    return { action: 'ignore' };
  }

  const button = event.button ?? 0;
  const isTabMode = options.articleOpenMode === 'tab';
  const writeQueue = !isTabMode;
  const recordExternalOpen = isTabMode;

  if (event.type === 'auxclick') {
    if (button === 1 && !event.altKey) {
      return { action: 'open-new-tab', writeQueue, recordExternalOpen };
    }
    return { action: 'ignore' };
  }

  if (button !== 0) return { action: 'ignore' };
  if (event.altKey) return { action: 'ignore' };

  if (event.metaKey || event.ctrlKey || event.shiftKey) {
    return { action: 'open-new-tab', writeQueue, recordExternalOpen };
  }

  return { action: 'open-article' };
}

/**
 * Resolves `a.article-card-link` `click` and `auxclick` events so modified
 * primary clicks (`Cmd`/`Ctrl`/`Shift`) and middle-button `auxclick` stay
 * native while recording reader queue context (`app`/`archive`) or the shared
 * idempotent external `open` intent (`tab`).
 */
export function resolveCardLinkClickAction(
  event: CardBodyMouseEventLike,
  options: {
    selection?: SelectionLike | null;
    now?: number;
    lastSwipeTime?: number;
    swipeCooldownMs?: number;
    articleOpenMode?: string;
  } = {},
): CardLinkClickResolution {
  if (event.defaultPrevented) {
    return { action: 'ignore', preventDefault: false };
  }
  if ((event.detail ?? 0) > 0 && hasSelectedText(options.selection)) {
    return { action: 'ignore', preventDefault: true };
  }

  const now = options.now ?? Date.now();
  const lastSwipeTime = options.lastSwipeTime ?? 0;
  const cooldownMs = options.swipeCooldownMs ?? DEFAULT_SWIPE_COOLDOWN_MS;
  const withinSwipeCooldown =
    lastSwipeTime > 0 && now - lastSwipeTime < cooldownMs;

  const button = event.button ?? 0;
  const isTabMode = options.articleOpenMode === 'tab';
  const writeQueue = !isTabMode;
  const recordExternalOpen = isTabMode;

  if (event.type === 'auxclick') {
    if (button === 1 && !event.altKey) {
      if (withinSwipeCooldown) {
        return { action: 'ignore', preventDefault: true };
      }
      return { action: 'allow-new-tab', writeQueue, recordExternalOpen };
    }
    return { action: 'ignore', preventDefault: false };
  }

  if (button !== 0 || event.altKey) {
    return { action: 'ignore', preventDefault: false };
  }

  if (withinSwipeCooldown) {
    return { action: 'ignore', preventDefault: true };
  }

  if (event.metaKey || event.ctrlKey || event.shiftKey) {
    return { action: 'allow-new-tab', writeQueue, recordExternalOpen };
  }

  return { action: 'open-article' };
}

export interface OverflowMenuDismissalGuard {
  handlePointerDown(
    event: { target?: unknown; isPrimary?: boolean },
    openMenus: Iterable<DetailsElementLike>,
  ): boolean;
  handlePointerUp(): void;
  handlePointerCancel(): void;
  shouldSuppressClick(event: SuppressibleEventLike): boolean;
  isArmed(): boolean;
  reset(): void;
}

type TimerHandle = ReturnType<typeof globalThis.setTimeout> | number;

/**
 * Tracks outside-`pointerdown` dismissal for `[data-article-overflow][open]`
 * menus and suppresses the single accompanying `click` or `auxclick` event,
 * while clearing suppression on `pointercancel` or timeout so aborted gestures
 * never block subsequent taps.
 */
export function createOverflowMenuDismissalGuard(
  options: {
    now?: () => number;
    setTimer?: (callback: () => void, ms: number) => TimerHandle;
    clearTimer?: (id: TimerHandle) => void;
    suppressTimeoutMs?: number;
    postPointerUpWindowMs?: number;
  } = {},
): OverflowMenuDismissalGuard {
  const now = options.now ?? Date.now;
  const setTimer: (callback: () => void, ms: number) => TimerHandle =
    options.setTimer ?? ((callback, ms) => globalThis.setTimeout(callback, ms));
  const clearTimer: (id: TimerHandle) => void =
    options.clearTimer ?? ((id) => globalThis.clearTimeout(id as never));
  const suppressTimeoutMs =
    options.suppressTimeoutMs ?? DEFAULT_DISMISS_SUPPRESS_TIMEOUT_MS;
  const postPointerUpWindowMs =
    options.postPointerUpWindowMs ?? DEFAULT_POST_POINTER_UP_WINDOW_MS;

  let armedUntil: number | null = null;
  let timerId: TimerHandle | null = null;

  function clearScheduledTimer(): void {
    if (timerId !== null) {
      clearTimer(timerId);
      timerId = null;
    }
  }

  function reset(): void {
    armedUntil = null;
    clearScheduledTimer();
  }

  function scheduleExpiry(delayMs: number): void {
    clearScheduledTimer();
    armedUntil = now() + delayMs;
    timerId = setTimer(() => {
      armedUntil = null;
      timerId = null;
    }, delayMs);
  }

  function isArmed(): boolean {
    if (armedUntil === null) return false;
    if (now() > armedUntil) {
      reset();
      return false;
    }
    return true;
  }

  function isInsideOpenMenu(target: unknown): boolean {
    return matchesClosest(target, OPEN_OVERFLOW_SELECTOR);
  }

  function isInsideAnyOverflowMenu(target: unknown): boolean {
    return matchesClosest(target, '[data-article-overflow]');
  }

  function handlePointerDown(
    event: { target?: unknown; isPrimary?: boolean },
    openMenus: Iterable<DetailsElementLike>,
  ): boolean {
    const activeMenus = Array.from(openMenus).filter(
      (menu) => menu.open === true,
    );
    if (activeMenus.length === 0) {
      if (event.isPrimary !== false) {
        reset();
      }
      return false;
    }
    if (isInsideOpenMenu(event.target)) {
      if (event.isPrimary !== false) {
        reset();
      }
      return false;
    }

    for (const menu of activeMenus) {
      menu.open = false;
    }

    if (isInsideAnyOverflowMenu(event.target)) {
      reset();
      return true;
    }

    scheduleExpiry(suppressTimeoutMs);
    return true;
  }

  function handlePointerUp(): void {
    if (!isArmed()) return;
    const remaining =
      armedUntil !== null
        ? Math.max(0, Math.min(armedUntil - now(), postPointerUpWindowMs))
        : postPointerUpWindowMs;
    scheduleExpiry(remaining);
  }

  function handlePointerCancel(): void {
    reset();
  }

  function shouldSuppressClick(event: SuppressibleEventLike): boolean {
    if (!isArmed()) return false;
    reset();
    event.preventDefault?.();
    event.stopPropagation?.();
    event.stopImmediatePropagation?.();
    return true;
  }

  return {
    handlePointerDown,
    handlePointerUp,
    handlePointerCancel,
    shouldSuppressClick,
    isArmed,
    reset,
  };
}

/**
 * Computes whether an article card overflow menu should open upward
 * (`bottom-full`) or flip downward (`top-full`) based on `#main-content`
 * clipping bounds and fixed `.mobile-core-nav` bottom clearance, falling back
 * to full `<main>` bounds when unobstructed clearances are tight since open
 * card wrappers (`z-index: 35`) stack above `.mobile-core-nav` (`z-index: 30`).
 */
export function resolveOverflowMenuPlacement(
  metrics: OverflowMenuPlacementMetrics,
): OverflowMenuPlacement {
  const {
    triggerTop,
    triggerBottom,
    menuHeight,
    viewportHeight,
    containerTop = 0,
    containerBottom = viewportHeight,
    mobileNavHeight = 0,
    gap = DEFAULT_OVERFLOW_MENU_GAP_PX,
  } = metrics;

  const visibleTop = Math.max(0, containerTop);
  const fullBottom = Math.min(viewportHeight, containerBottom);
  const unobstructedBottom = fullBottom - Math.max(0, mobileNavHeight);

  const topClearance = triggerTop - visibleTop;
  const unobstructedBottomClearance = unobstructedBottom - triggerBottom;
  const fullBottomClearance = fullBottom - triggerBottom;
  const requiredClearance = Math.max(0, menuHeight) + Math.max(0, gap);

  if (topClearance >= requiredClearance) return 'up';
  if (unobstructedBottomClearance >= requiredClearance) return 'down';
  if (fullBottomClearance >= requiredClearance) return 'down';

  const isTightContainer =
    unobstructedBottom - visibleTop < requiredClearance * 2;
  return (isTightContainer
    ? fullBottomClearance
    : unobstructedBottomClearance) > topClearance
    ? 'down'
    : 'up';
}

/**
 * Computes a bounded `max-height` (in pixels) for an open card overflow menu
 * inside `#main-content` so 44px menu buttons stay unclipped and internally
 * scrollable on short landscape viewports.
 */
export function resolveOverflowMenuMaxHeight(
  metrics: OverflowMenuPlacementMetrics,
  placement: OverflowMenuPlacement = resolveOverflowMenuPlacement(metrics),
): number {
  const {
    triggerTop,
    triggerBottom,
    viewportHeight,
    containerTop = 0,
    containerBottom = viewportHeight,
    gap = DEFAULT_OVERFLOW_MENU_GAP_PX,
  } = metrics;

  const visibleTop = Math.max(0, containerTop);
  const fullBottom = Math.min(viewportHeight, containerBottom);
  const resolvedGap = Math.max(0, gap);
  const availableSpace =
    placement === 'down'
      ? fullBottom - triggerBottom - resolvedGap
      : triggerTop - visibleTop - resolvedGap;

  return Math.max(MIN_OVERFLOW_MENU_MAX_HEIGHT_PX, Math.floor(availableSpace));
}

export function resolveOverflowMenuLayout(
  metrics: OverflowMenuPlacementMetrics,
): OverflowMenuLayout {
  const placement = resolveOverflowMenuPlacement(metrics);
  return {
    placement,
    maxHeight: resolveOverflowMenuMaxHeight(metrics, placement),
  };
}

/**
 * Builds a stable key scoping broken thumbnail tracking to both the article ID
 * and the specific `image_url`.
 */
export function getThumbnailKey(
  articleId: string,
  imageUrl: string | null | undefined,
): string | null {
  const normalizedId = articleId.trim();
  const normalizedUrl = imageUrl?.trim() ?? '';
  if (!normalizedId || !normalizedUrl) return null;
  return `${normalizedId}\u0000${normalizedUrl}`;
}

/**
 * Returns `true` when the card has a non-empty `image_url` that has not failed
 * for this article.
 */
export function shouldShowCardThumbnail(
  article: ThumbnailCandidate,
  brokenThumbnails: ReadonlySet<string>,
): boolean {
  const key = getThumbnailKey(article.id, article.image_url);
  if (!key) return false;
  return !brokenThumbnails.has(key);
}

/**
 * Detects `<img>` elements whose network request already settled in a broken
 * state (`complete && naturalWidth === 0`), such as pre-hydration 404s, while
 * leaving pending lazy images (`complete === false`) intact.
 */
export function isBrokenThumbnailElement(
  img: ImageElementLike | null | undefined,
): boolean {
  if (!img || img.complete !== true) return false;
  return (img.naturalWidth ?? 0) === 0;
}
