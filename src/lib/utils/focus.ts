export type FocusableElement = {
  focus: (options?: FocusOptions) => void;
  contains?: (other: Node | null) => boolean;
  isConnected?: boolean;
  tagName?: string;
  disabled?: boolean;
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

export interface FocusGuard {
  readonly hadFocus: boolean;
  shouldRestore(): boolean;
  focusInterim(target: FocusTargetResolver, options?: FocusOptions): boolean;
  restore(
    targets: FocusTargetResolver | ReadonlyArray<FocusTargetResolver>,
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

function resolveTarget(target: FocusTargetResolver): FocusableElement | null {
  const candidate = typeof target === 'function' ? target() : target;
  if (!candidate) return null;
  if (candidate.isConnected === false) return null;
  return asFocusableElement(candidate);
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
  const node = activeElement as { tagName?: unknown; isConnected?: unknown };
  if (node.isConnected === false) return true;
  if (typeof node.tagName === 'string') {
    const upper = node.tagName.toUpperCase();
    if (upper === 'BODY' || upper === 'HTML') return true;
  }
  return false;
}

export function isFocusWithin(
  origin: unknown,
  doc?: FocusDocumentLike | null,
): boolean {
  const resolvedDoc = getDefaultDocument(doc);
  if (!origin || typeof origin !== 'object' || !resolvedDoc) return false;
  const active = resolvedDoc.activeElement;
  if (!active || typeof active !== 'object') return false;
  if (active === origin) return true;
  const container = origin as { contains?: (other: unknown) => boolean };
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

export function createFocusGuard(
  origin?: unknown,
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

  return {
    get hadFocus() {
      return hadFocus;
    },
    shouldRestore,
    focusInterim,
    restore,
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
