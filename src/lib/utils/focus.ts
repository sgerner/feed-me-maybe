import { tick } from 'svelte';

export type FocusTarget = {
  isConnected?: boolean;
  disabled?: boolean;
  focus: (options?: FocusOptions) => void;
  getAttribute?: (name: string) => string | null;
};

export type FocusContainerLike = {
  contains: (other: Node | null) => boolean;
};

export type FocusCandidate =
  FocusTarget | (() => FocusTarget | null | undefined) | null | undefined;

export type FocusableElement = {
  focus: (options?: FocusOptions) => void;
  contains?: (other: Node | null) => boolean;
  isConnected?: boolean;
  disabled?: boolean;
  tagName?: string;
  getAttribute?: (name: string) => string | null;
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

export type HandoffFocusOptions = FocusOptions & {
  flush?: () => Promise<void>;
  preserveWithin?: FocusContainerLike | null;
  doc?: FocusDocumentLike | null;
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

function resolveCandidate(candidate: FocusCandidate): FocusTarget | null {
  const value = typeof candidate === 'function' ? candidate() : candidate;
  return value ?? null;
}

function isNativelyDisabled(target: FocusTarget): boolean {
  if (target.disabled === true) return true;
  if (typeof target.getAttribute === 'function') {
    return target.getAttribute('disabled') !== null;
  }
  return false;
}

export function isConnectedFocusable(
  target: FocusTarget | null | undefined,
): target is FocusTarget {
  if (!target || typeof target.focus !== 'function') return false;
  if (target.isConnected === false) return false;
  if (isNativelyDisabled(target)) return false;
  return true;
}

export function guardAriaDisabled(
  event: { preventDefault: () => void },
  disabled: boolean,
): boolean {
  if (!disabled) return false;
  event.preventDefault();
  return true;
}

export function focusFirstConnected(
  candidates: readonly FocusCandidate[],
  options?: FocusOptions,
): FocusTarget | null {
  for (const candidate of candidates) {
    const resolved = resolveCandidate(candidate);
    if (isConnectedFocusable(resolved)) {
      resolved.focus(options);
      return resolved;
    }
  }
  return null;
}

export async function handoffFocus(
  candidates: readonly FocusCandidate[],
  options: HandoffFocusOptions = {},
): Promise<FocusTarget | null> {
  const {
    flush = tick,
    preserveWithin,
    doc: providedDoc,
    ...focusOptions
  } = options;
  await flush();

  const doc = getDefaultDocument(providedDoc);

  if (preserveWithin && typeof preserveWithin.contains === 'function' && doc) {
    const active = doc.activeElement as FocusTarget | null | undefined;
    if (
      active &&
      active !== doc.body &&
      active !== doc.documentElement &&
      isConnectedFocusable(active) &&
      preserveWithin.contains(active as unknown as Node)
    ) {
      return active;
    }
  }

  return focusFirstConnected(candidates, focusOptions);
}

export async function runWithFocusHandoff(
  action: () => void | Promise<void>,
  candidates: readonly FocusCandidate[],
  options: HandoffFocusOptions = {},
): Promise<FocusTarget | null> {
  const flush = options.flush ?? tick;
  await action();
  // Flush intermediate reactive effects (such as child stream state updates)
  // before handoffFocus flushes the resulting DOM updates and resolves targets.
  await flush();
  return handoffFocus(candidates, options);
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

export function focusElement(
  target: FocusTargetResolver,
  options?: FocusOptions,
): boolean {
  const resolved = resolveTarget(target);
  if (!resolved) return false;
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
