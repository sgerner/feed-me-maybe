export type FocusableElement = {
  focus: (options?: FocusOptions) => void;
  contains?: (other: Node | null) => boolean;
  closest?: (selector: string) => unknown;
  isConnected?: boolean;
  disabled?: boolean;
  inert?: boolean;
  hidden?: boolean | string;
  tagName?: string;
  getAttribute?: (name: string) => string | null;
  hasAttribute?: (name: string) => boolean;
  setAttribute?: (name: string, value: string) => void;
  removeAttribute?: (name: string) => void;
  addEventListener?: (
    type: string,
    listener: () => void,
    options?: boolean | AddEventListenerOptions,
  ) => void;
  removeEventListener?: (
    type: string,
    listener: () => void,
    options?: boolean | EventListenerOptions,
  ) => void;
};

export type FocusTarget = FocusableElement;

export type FocusContainerLike = {
  contains?: (other: Node | null) => boolean;
};

export type QueryableElement = FocusableElement & {
  querySelector?: (selector: string) => unknown;
};

export type FocusDocumentLike = {
  activeElement?: unknown;
  body?: unknown;
  documentElement?: unknown;
  getElementById?: (id: string) => unknown;
};

export type FocusTargetResolver =
  | FocusableElement
  | null
  | undefined
  | (() => FocusableElement | null | undefined);

export type FocusCandidate = FocusTargetResolver;

export type FocusOrigin =
  unknown | (() => unknown) | ReadonlyArray<unknown | (() => unknown)>;

export type EscapeKeyEventLike = {
  key: string;
  defaultPrevented?: boolean;
  altKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
  isComposing?: boolean;
  preventDefault: () => void;
  stopPropagation?: () => void;
};

export type EscapeDismissTarget = {
  addEventListener: (
    type: 'keydown',
    listener: (event: KeyboardEvent) => void,
  ) => void;
  removeEventListener: (
    type: 'keydown',
    listener: (event: KeyboardEvent) => void,
  ) => void;
};

export type EscapeDismissOptions<T extends EscapeDismissTarget = HTMLElement> =
  | ((node: T) => void)
  | {
      enabled?: boolean;
      onEscape: (node: T) => void;
    };

export type ClickGuardEventLike = {
  currentTarget?: unknown;
  preventDefault: () => void;
  stopPropagation?: () => void;
  stopImmediatePropagation?: () => void;
};

export type KeydownGuardEventLike = {
  key: string;
  currentTarget?: unknown;
  defaultPrevented?: boolean;
  altKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
  isComposing?: boolean;
  preventDefault: () => void;
  stopPropagation?: () => void;
  stopImmediatePropagation?: () => void;
};

export type FocusHandoffOptions = FocusOptions & {
  flush?: () => void | Promise<unknown>;
  guard?: FocusGuard | null;
  preserveWithin?: FocusOrigin | null;
  doc?: FocusDocumentLike | null;
};

export type HandoffFocusOptions = FocusHandoffOptions;

export interface FocusGuard {
  readonly hadFocus: boolean;
  shouldRestore(): boolean;
  focusInterim(target: FocusTargetResolver, options?: FocusOptions): boolean;
  restore(
    targets: FocusTargetResolver | ReadonlyArray<FocusTargetResolver>,
    options?: FocusOptions,
  ): boolean;
  retain(
    fallbacks?: FocusTargetResolver | ReadonlyArray<FocusTargetResolver>,
    options?: FocusOptions,
  ): boolean;
}

function getDefaultDocument(
  doc?: FocusDocumentLike | null,
): FocusDocumentLike | null {
  if (doc !== undefined) return doc;
  return typeof document !== 'undefined' ? document : null;
}

function asFocusableElement(value: unknown): FocusableElement | null {
  if (
    value &&
    typeof value === 'object' &&
    typeof (value as FocusableElement).focus === 'function'
  ) {
    return value as FocusableElement;
  }
  return null;
}

function hasBooleanAttribute(
  node: { getAttribute?: (name: string) => string | null },
  name: string,
): boolean {
  return (
    typeof node.getAttribute === 'function' && node.getAttribute(name) !== null
  );
}

export function isElementUnavailable(value: unknown): boolean {
  if (!value || typeof value !== 'object') return true;
  const node = value as {
    isConnected?: unknown;
    disabled?: unknown;
    inert?: unknown;
    hidden?: unknown;
    parentElement?: unknown;
    getAttribute?: (name: string) => string | null;
    closest?: (selector: string) => unknown;
  };
  if (node.isConnected === false) return true;
  if (node.disabled === true || hasBooleanAttribute(node, 'disabled')) {
    return true;
  }
  if (node.inert === true || hasBooleanAttribute(node, 'inert')) {
    return true;
  }
  if (
    node.hidden === true ||
    node.hidden === 'until-found' ||
    hasBooleanAttribute(node, 'hidden')
  ) {
    return true;
  }
  if (
    typeof node.getAttribute === 'function' &&
    node.getAttribute('aria-hidden') === 'true'
  ) {
    return true;
  }
  if (
    typeof node.closest === 'function' &&
    Boolean(
      node.closest('[hidden]') ||
      node.closest('[inert]') ||
      node.closest('[aria-hidden="true"]'),
    )
  ) {
    return true;
  }
  let ancestor = node.parentElement;
  while (ancestor && typeof ancestor === 'object') {
    const anc = ancestor as {
      inert?: unknown;
      hidden?: unknown;
      parentElement?: unknown;
      getAttribute?: (name: string) => string | null;
    };
    if (anc.inert === true || hasBooleanAttribute(anc, 'inert')) {
      return true;
    }
    if (
      anc.hidden === true ||
      anc.hidden === 'until-found' ||
      hasBooleanAttribute(anc, 'hidden')
    ) {
      return true;
    }
    if (
      typeof anc.getAttribute === 'function' &&
      anc.getAttribute('aria-hidden') === 'true'
    ) {
      return true;
    }
    ancestor = anc.parentElement;
  }
  if (
    typeof Element !== 'undefined' &&
    value instanceof Element &&
    typeof getComputedStyle === 'function'
  ) {
    const style = getComputedStyle(value);
    if (style?.display === 'none' || style?.visibility === 'hidden') {
      return true;
    }
  }
  return false;
}

function resolveTarget(target: FocusTargetResolver): FocusableElement | null {
  const candidate = typeof target === 'function' ? target() : target;
  if (!candidate || isElementUnavailable(candidate)) return null;
  return asFocusableElement(candidate);
}

export function isConnectedFocusable(
  candidate: unknown,
): candidate is FocusableElement {
  return Boolean(
    candidate &&
    !isElementUnavailable(candidate) &&
    asFocusableElement(candidate),
  );
}

export function isAriaDisabled(target: unknown): boolean {
  if (!target || typeof target !== 'object') return false;
  const getAttribute = (
    target as { getAttribute?: (name: string) => string | null }
  ).getAttribute;
  return (
    typeof getAttribute === 'function' &&
    getAttribute.call(target, 'aria-disabled') === 'true'
  );
}

export function guardAriaDisabledClick(
  event: ClickGuardEventLike,
  inactive = false,
): boolean {
  if (!inactive && !isAriaDisabled(event.currentTarget)) {
    return false;
  }
  event.preventDefault();
  event.stopPropagation?.();
  event.stopImmediatePropagation?.();
  return true;
}

export const guardAriaDisabled = guardAriaDisabledClick;

const DEFAULT_ACTIVATION_KEYS: ReadonlyArray<string> = [
  'Enter',
  ' ',
  'Spacebar',
];

export function isActivationKey(
  event: Pick<
    KeydownGuardEventLike,
    'key' | 'altKey' | 'ctrlKey' | 'metaKey' | 'isComposing'
  >,
  keys: ReadonlyArray<string> = DEFAULT_ACTIVATION_KEYS,
): boolean {
  if (event.altKey || event.ctrlKey || event.metaKey || event.isComposing) {
    return false;
  }
  return keys.includes(event.key);
}

export function guardAriaDisabledKeydown(
  event: KeydownGuardEventLike,
  inactive = false,
  options: { keys?: ReadonlyArray<string> } = {},
): boolean {
  if (!inactive && !isAriaDisabled(event.currentTarget)) {
    return false;
  }
  const keys = options.keys ?? DEFAULT_ACTIVATION_KEYS;
  if (!isActivationKey(event, keys)) {
    return false;
  }
  event.preventDefault();
  event.stopPropagation?.();
  event.stopImmediatePropagation?.();
  return true;
}

export function handleEscapeKeydown(
  event: EscapeKeyEventLike,
  onEscape: () => void,
  enabled = true,
): boolean {
  if (
    !enabled ||
    event.key !== 'Escape' ||
    event.defaultPrevented ||
    event.altKey ||
    event.ctrlKey ||
    event.metaKey ||
    event.shiftKey ||
    event.isComposing
  ) {
    return false;
  }
  event.preventDefault();
  event.stopPropagation?.();
  onEscape();
  return true;
}

export function escapeDismiss<T extends EscapeDismissTarget = HTMLElement>(
  node: T,
  initialOptions: EscapeDismissOptions<T>,
): {
  update: (nextOptions: EscapeDismissOptions<T>) => void;
  destroy: () => void;
} {
  let currentOptions = initialOptions;

  const listener = (event: KeyboardEvent) => {
    const enabled =
      typeof currentOptions === 'function'
        ? true
        : (currentOptions.enabled ?? true);
    const callback =
      typeof currentOptions === 'function'
        ? currentOptions
        : currentOptions.onEscape;
    handleEscapeKeydown(
      event,
      () => {
        callback(node);
      },
      enabled,
    );
  };

  node.addEventListener('keydown', listener);

  return {
    update(nextOptions: EscapeDismissOptions<T>) {
      currentOptions = nextOptions;
    },
    destroy() {
      node.removeEventListener('keydown', listener);
    },
  };
}

export function isBodyOrMissingFocus(
  activeElement: unknown,
  doc?: FocusDocumentLike | null,
): boolean {
  const resolvedDoc = getDefaultDocument(doc);
  if (!activeElement || typeof activeElement !== 'object') return true;
  if (resolvedDoc) {
    if (activeElement === resolvedDoc.body) return true;
    if (activeElement === resolvedDoc.documentElement) return true;
  }
  const node = activeElement as { tagName?: unknown };
  if (isElementUnavailable(activeElement)) return true;
  if (typeof node.tagName === 'string') {
    const upper = node.tagName.toUpperCase();
    if (upper === 'BODY' || upper === 'HTML') return true;
  }
  return false;
}

export function isFocusWithin(
  origin: FocusOrigin,
  doc?: FocusDocumentLike | null,
): boolean {
  const resolvedDoc = getDefaultDocument(doc);
  if (!resolvedDoc) return false;
  if (Array.isArray(origin)) {
    return origin.some((candidate) => isFocusWithin(candidate, resolvedDoc));
  }
  const resolvedOrigin = typeof origin === 'function' ? origin() : origin;
  if (!resolvedOrigin || typeof resolvedOrigin !== 'object') return false;
  const active = resolvedDoc.activeElement;
  if (!active || typeof active !== 'object') return false;
  if (active === resolvedOrigin) return true;
  const container = resolvedOrigin as {
    contains?: (other: unknown) => boolean;
  };
  if (typeof container.contains === 'function') {
    return Boolean(container.contains(active));
  }
  return false;
}

const NATIVE_FORM_CONTROLS = new Set(['BUTTON', 'INPUT', 'SELECT', 'TEXTAREA']);

const temporaryTabIndexElements = new WeakSet<FocusableElement>();

function hasAttributeCompat(el: FocusableElement, name: string): boolean {
  if (typeof el.hasAttribute === 'function') {
    return el.hasAttribute(name);
  }
  if (typeof el.getAttribute === 'function') {
    return el.getAttribute(name) !== null;
  }
  return false;
}

function isDisabledFormControl(
  el: FocusableElement,
  upperTag: string,
): boolean {
  if (!NATIVE_FORM_CONTROLS.has(upperTag)) return false;
  if (el.disabled === true) return true;
  return hasAttributeCompat(el, 'disabled');
}

function isNativelyFocusableElement(
  el: FocusableElement,
  upperTag: string,
): boolean {
  if (NATIVE_FORM_CONTROLS.has(upperTag)) {
    return !isDisabledFormControl(el, upperTag);
  }
  if (upperTag === 'SUMMARY' || upperTag === 'IFRAME') {
    return true;
  }
  if (upperTag === 'A' || upperTag === 'AREA') {
    if (
      typeof el.hasAttribute !== 'function' &&
      typeof el.getAttribute !== 'function'
    ) {
      return true;
    }
    return hasAttributeCompat(el, 'href');
  }
  if (typeof el.getAttribute === 'function') {
    const contentEditable = el.getAttribute('contenteditable');
    if (
      contentEditable === '' ||
      contentEditable === 'true' ||
      contentEditable === 'plaintext-only'
    ) {
      return true;
    }
  }
  return false;
}

export function focusElement(
  target: FocusTargetResolver,
  options?: FocusOptions,
): boolean {
  const resolved = resolveTarget(target);
  if (!resolved) return false;
  resolved.focus(options);
  return true;
}

export function focusContentElement(
  target: FocusTargetResolver,
  options?: FocusOptions,
): boolean {
  const resolved = resolveTarget(target);
  if (!resolved) return false;

  const upperTag =
    typeof resolved.tagName === 'string' ? resolved.tagName.toUpperCase() : '';
  if (isDisabledFormControl(resolved, upperTag)) {
    return false;
  }

  const hasAuthorTabIndex =
    !temporaryTabIndexElements.has(resolved) &&
    hasAttributeCompat(resolved, 'tabindex');

  if (
    !hasAuthorTabIndex &&
    !isNativelyFocusableElement(resolved, upperTag) &&
    !temporaryTabIndexElements.has(resolved)
  ) {
    temporaryTabIndexElements.add(resolved);
    resolved.setAttribute?.('tabindex', '-1');
    const cleanup = () => {
      temporaryTabIndexElements.delete(resolved);
      resolved.removeEventListener?.('blur', cleanup);
      const currentTabIndex =
        typeof resolved.getAttribute === 'function'
          ? resolved.getAttribute('tabindex')
          : '-1';
      if (currentTabIndex === '-1') {
        resolved.removeAttribute?.('tabindex');
      }
    };
    resolved.addEventListener?.('blur', cleanup, { once: true });
  }

  resolved.focus(options);
  return true;
}

export function focusFirstAvailable(
  targets: ReadonlyArray<FocusTargetResolver>,
  options?: FocusOptions,
): boolean {
  for (const target of targets) {
    if (focusElement(target, options)) {
      return true;
    }
  }
  return false;
}

export function focusFirstConnected(
  targets: ReadonlyArray<FocusTargetResolver>,
  options: FocusOptions = { preventScroll: true },
): FocusableElement | null {
  for (const target of targets) {
    const resolved = resolveTarget(target);
    if (resolved) {
      resolved.focus(options);
      return resolved;
    }
  }
  return null;
}

export async function handoffFocus(
  targets: ReadonlyArray<FocusTargetResolver>,
  options: FocusHandoffOptions = {},
): Promise<FocusableElement | null> {
  const { flush, guard, preserveWithin, doc, ...restFocusOptions } = options;
  if (guard && !guard.hadFocus) {
    return null;
  }
  const resolvedDoc = getDefaultDocument(doc);
  if (flush) {
    await flush();
  } else {
    await Promise.resolve();
    await Promise.resolve();
  }
  if (guard && !guard.shouldRestore()) {
    return null;
  }
  if (
    preserveWithin !== undefined &&
    preserveWithin !== null &&
    resolvedDoc &&
    !isBodyOrMissingFocus(resolvedDoc.activeElement, resolvedDoc) &&
    !isFocusWithin(preserveWithin, resolvedDoc)
  ) {
    return asFocusableElement(resolvedDoc.activeElement);
  }
  const focusOptions: FocusOptions =
    Object.keys(restFocusOptions).length > 0
      ? restFocusOptions
      : { preventScroll: true };
  return focusFirstConnected(targets, focusOptions);
}

export async function runWithFocusHandoff<T>(
  action: () => T | Promise<T>,
  targets: ReadonlyArray<FocusTargetResolver>,
  options: FocusHandoffOptions = {},
): Promise<T> {
  const { guard, preserveWithin, doc, ...restOptions } = options;
  const resolvedDoc = getDefaultDocument(doc);
  const shouldHandoff =
    (!guard || guard.hadFocus) &&
    (preserveWithin === undefined ||
      preserveWithin === null ||
      !resolvedDoc ||
      isBodyOrMissingFocus(resolvedDoc.activeElement, resolvedDoc) ||
      isFocusWithin(preserveWithin, resolvedDoc));
  const result = await action();
  if (shouldHandoff) {
    await handoffFocus(targets, {
      ...restOptions,
      guard,
      preserveWithin,
      doc: resolvedDoc,
    });
  }
  return result;
}

function toTargetResolvers(
  source?:
    FocusOrigin | FocusTargetResolver | ReadonlyArray<FocusTargetResolver>,
): FocusTargetResolver[] {
  if (source === undefined || source === null) return [];
  if (Array.isArray(source)) {
    return source.flatMap((entry) => toTargetResolvers(entry));
  }
  if (typeof source === 'function') {
    return [() => asFocusableElement((source as () => unknown)())];
  }
  const focusable = asFocusableElement(source);
  return focusable ? [focusable] : [];
}

export function createFocusGuard(
  origin?: FocusOrigin,
  options: { doc?: FocusDocumentLike | null } = {},
): FocusGuard {
  const resolvedDoc = getDefaultDocument(options.doc);
  const hadFocus =
    origin !== undefined
      ? isFocusWithin(origin, resolvedDoc)
      : !isBodyOrMissingFocus(resolvedDoc?.activeElement, resolvedDoc);
  let interimElement: FocusableElement | null = null;

  function shouldRestore(): boolean {
    if (!hadFocus) return false;
    const active = resolvedDoc?.activeElement;
    if (isBodyOrMissingFocus(active, resolvedDoc)) return true;
    if (origin !== undefined && isFocusWithin(origin, resolvedDoc)) return true;
    if (interimElement && isFocusWithin(interimElement, resolvedDoc)) {
      return true;
    }
    return false;
  }

  function focusInterim(
    target: FocusTargetResolver,
    focusOptions?: FocusOptions,
  ): boolean {
    if (!shouldRestore()) return false;
    const resolved = resolveTarget(target);
    if (!resolved) return false;
    interimElement = resolved;
    resolved.focus(focusOptions);
    return true;
  }

  function restore(
    targets: FocusTargetResolver | ReadonlyArray<FocusTargetResolver>,
    focusOptions?: FocusOptions,
  ): boolean {
    if (!shouldRestore()) return false;
    const list: ReadonlyArray<FocusTargetResolver> = Array.isArray(targets)
      ? targets
      : [targets as FocusTargetResolver];
    return focusFirstAvailable(list, focusOptions);
  }

  function retain(
    fallbacks?: FocusTargetResolver | ReadonlyArray<FocusTargetResolver>,
    focusOptions?: FocusOptions,
  ): boolean {
    if (!shouldRestore()) return false;
    const fallbackList: ReadonlyArray<FocusTargetResolver> =
      fallbacks === undefined
        ? []
        : Array.isArray(fallbacks)
          ? fallbacks
          : [fallbacks as FocusTargetResolver];
    return focusFirstAvailable(
      [...toTargetResolvers(origin), ...fallbackList],
      focusOptions,
    );
  }

  return {
    get hadFocus() {
      return hadFocus;
    },
    shouldRestore,
    focusInterim,
    restore,
    retain,
  };
}

export function findElementById(
  id: string,
  doc?: FocusDocumentLike | null,
): FocusableElement | null {
  if (!id) return null;
  const resolvedDoc = getDefaultDocument(doc);
  if (!resolvedDoc || typeof resolvedDoc.getElementById !== 'function') {
    return null;
  }
  const found = resolvedDoc.getElementById(id);
  const focusable = asFocusableElement(found);
  if (!focusable || focusable.isConnected === false) return null;
  return focusable;
}

export function findArticleCardAnchor(
  articleId: string,
  doc?: FocusDocumentLike | null,
): FocusableElement | null {
  if (!articleId) return null;
  const resolvedDoc = getDefaultDocument(doc);
  if (!resolvedDoc || typeof resolvedDoc.getElementById !== 'function') {
    return null;
  }
  const card = resolvedDoc.getElementById(`article-${articleId}`) as
    QueryableElement | null | undefined;
  if (!card || typeof card.querySelector !== 'function') return null;
  const anchor = asFocusableElement(card.querySelector('.article-card-link'));
  if (!anchor || anchor.isConnected === false) return null;
  return anchor;
}

export function restorePaginationFocus(params: {
  guard: FocusGuard;
  firstNewItemId?: string | null;
  lastItemId?: string | null;
  resolveItemAnchor: (id: string) => FocusableElement | null;
  paginationButton?: FocusTargetResolver;
  fallbackTarget?: FocusTargetResolver;
  failed?: boolean;
}): boolean {
  const {
    guard,
    firstNewItemId = null,
    lastItemId = null,
    resolveItemAnchor,
    paginationButton,
    fallbackTarget,
    failed = false,
  } = params;

  if (!guard.shouldRestore()) return false;

  if (!failed && firstNewItemId) {
    if (focusElement(() => resolveItemAnchor(firstNewItemId))) {
      return true;
    }
  }

  return focusFirstAvailable([
    paginationButton,
    lastItemId ? () => resolveItemAnchor(lastItemId) : null,
    fallbackTarget,
  ]);
}
