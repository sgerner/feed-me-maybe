import { tick } from 'svelte';
import { focusFirstAvailable, isElementUnavailable } from './focus.ts';

const FOCUSABLE_SELECTOR =
  'a[href]:not([tabindex="-1"]), button:not([disabled]):not([tabindex="-1"]), input:not([disabled]):not([tabindex="-1"]), select:not([disabled]):not([tabindex="-1"]), textarea:not([disabled]):not([tabindex="-1"]), [tabindex]:not([tabindex="-1"])';

const FOCUSABLE_WITH_SUMMARY_SELECTOR =
  'a[href]:not([tabindex="-1"]), button:not([disabled]):not([tabindex="-1"]), summary:not([tabindex="-1"]), input:not([disabled]):not([tabindex="-1"]), select:not([disabled]):not([tabindex="-1"]), textarea:not([disabled]):not([tabindex="-1"]), [tabindex]:not([tabindex="-1"])';

export type MaybeGetter<T> = T | (() => T);

export type FocusableQueryOptions = {
  includeSummary?: boolean;
};

export type FocusTrapDocument = {
  activeElement?: Element | null;
  addEventListener?: (
    type: 'keydown',
    listener: (event: KeyboardEvent) => void,
  ) => void;
  removeEventListener?: (
    type: 'keydown',
    listener: (event: KeyboardEvent) => void,
  ) => void;
};

export type FocusTrapKeyEvent = Pick<
  KeyboardEvent,
  'key' | 'shiftKey' | 'preventDefault'
> & {
  defaultPrevented?: boolean;
};

export type FocusTrapKeydownOptions = {
  container: MaybeGetter<HTMLElement | null | undefined>;
  onEscape?: () => void;
  includeSummary?: boolean;
  wrapContainerBackward?: boolean;
  wrapContainerForward?: boolean;
  doc?: Pick<FocusTrapDocument, 'activeElement'> | null;
};

export type InitialFocusTarget = 'container' | 'first' | false;
export type InitialFocusTiming = 'raf' | 'tick';

export type AttachFocusTrapOptions = FocusTrapKeydownOptions & {
  initialFocus?: InitialFocusTarget;
  initialFocusTiming?: InitialFocusTiming;
  restoreFocus?: MaybeGetter<boolean>;
  previouslyFocused?: HTMLElement | null;
  fallbackFocus?: MaybeGetter<HTMLElement | null | undefined>;
  listenKeydown?: boolean;
  doc?: FocusTrapDocument | null;
};

function resolveTarget<T>(value: MaybeGetter<T> | undefined): T | undefined {
  return typeof value === 'function' ? (value as () => T)() : value;
}

function hasNegativeTabIndex(element: HTMLElement): boolean {
  const attr = element.getAttribute?.('tabindex');
  if (attr === null || attr === undefined) return false;
  const trimmed = attr.trim();
  if (trimmed === '-1') return true;
  const parsed = Number.parseInt(trimmed, 10);
  return !Number.isNaN(parsed) && parsed < 0;
}

function isElementVisible(element: HTMLElement): boolean {
  if (hasNegativeTabIndex(element)) return false;
  if (isElementUnavailable(element)) return false;
  if (typeof element.getClientRects === 'function') {
    return element.getClientRects().length > 0;
  }
  return true;
}

export function getFocusableElements(
  container: ParentNode,
  options: FocusableQueryOptions = {},
): HTMLElement[] {
  const selector = options.includeSummary
    ? FOCUSABLE_WITH_SUMMARY_SELECTOR
    : FOCUSABLE_SELECTOR;
  return Array.from(container.querySelectorAll<HTMLElement>(selector)).filter(
    isElementVisible,
  );
}

export function handleFocusTrapKeydown(
  event: FocusTrapKeyEvent,
  options: FocusTrapKeydownOptions,
): boolean {
  if (event.defaultPrevented) {
    return false;
  }

  if (event.key === 'Escape' && options.onEscape) {
    event.preventDefault();
    options.onEscape();
    return true;
  }

  if (event.key !== 'Tab') {
    return false;
  }

  const container = resolveTarget(options.container);
  if (!container) {
    return false;
  }

  const focusableElements = getFocusableElements(container, {
    includeSummary: options.includeSummary,
  });

  if (focusableElements.length === 0) {
    event.preventDefault();
    container.focus();
    return true;
  }

  const first = focusableElements[0];
  const last = focusableElements[focusableElements.length - 1];
  const doc =
    options.doc !== undefined
      ? options.doc
      : typeof document !== 'undefined'
        ? document
        : null;
  const activeElement = (doc?.activeElement ?? null) as Node | null;
  const wrapBackward = options.wrapContainerBackward ?? true;
  const wrapForward = options.wrapContainerForward ?? true;

  if (!container.contains(activeElement)) {
    event.preventDefault();
    (event.shiftKey ? last : first).focus();
    return true;
  }

  if (
    event.shiftKey &&
    (activeElement === first || (wrapBackward && activeElement === container))
  ) {
    event.preventDefault();
    last.focus();
    return true;
  }

  if (
    !event.shiftKey &&
    (activeElement === last || (wrapForward && activeElement === container))
  ) {
    event.preventDefault();
    first.focus();
    return true;
  }

  return false;
}

export function restoreFocus(
  target: MaybeGetter<HTMLElement | null | undefined>,
  fallback?: MaybeGetter<HTMLElement | null | undefined>,
  options?: FocusOptions,
): boolean {
  return focusFirstAvailable([target, fallback], options);
}

export function attachFocusTrap(options: AttachFocusTrapOptions): () => void {
  const doc: FocusTrapDocument | null =
    options.doc !== undefined
      ? options.doc
      : typeof document !== 'undefined'
        ? document
        : null;
  const captureOpener = options.restoreFocus !== false;
  const opener =
    options.previouslyFocused ??
    (captureOpener
      ? ((doc?.activeElement as HTMLElement | null) ?? null)
      : null);
  const initialFocus = options.initialFocus ?? 'container';
  const initialFocusTiming = options.initialFocusTiming ?? 'raf';
  const listenKeydown = options.listenKeydown ?? true;

  let disposed = false;
  let rafId: number | null = null;

  const applyInitialFocus = () => {
    if (disposed || initialFocus === false) return;
    const container = resolveTarget(options.container);
    if (!container) return;

    if (initialFocus === 'first') {
      getFocusableElements(container, {
        includeSummary: options.includeSummary,
      })[0]?.focus();
    } else {
      container.focus();
    }
  };

  if (initialFocus !== false) {
    if (initialFocusTiming === 'tick') {
      void tick().then(applyInitialFocus);
    } else if (typeof requestAnimationFrame === 'function') {
      rafId = requestAnimationFrame(() => {
        rafId = null;
        applyInitialFocus();
      });
    } else {
      void Promise.resolve().then(applyInitialFocus);
    }
  }

  const onKeydown = (event: KeyboardEvent) => {
    handleFocusTrapKeydown(event, {
      container: options.container,
      onEscape: options.onEscape,
      includeSummary: options.includeSummary,
      wrapContainerBackward: options.wrapContainerBackward,
      wrapContainerForward: options.wrapContainerForward,
      doc,
    });
  };

  if (listenKeydown && doc?.addEventListener) {
    doc.addEventListener('keydown', onKeydown);
  }

  return () => {
    if (disposed) return;
    disposed = true;

    if (rafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(rafId);
      rafId = null;
    }

    if (listenKeydown && doc?.removeEventListener) {
      doc.removeEventListener('keydown', onKeydown);
    }

    if (resolveTarget(options.restoreFocus) ?? true) {
      restoreFocus(opener, options.fallbackFocus);
    }
  };
}
