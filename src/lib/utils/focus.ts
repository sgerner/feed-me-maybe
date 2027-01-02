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

type QueryableElement = FocusableElement & {
  querySelector?: (selector: string) => unknown;
  querySelectorAll?: (selector: string) => Iterable<unknown>;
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

type EscapeDismissHandle<T extends EscapeDismissTarget> = {
  update: (nextOptions: EscapeDismissOptions<T>) => void;
  destroy: () => void;
};

export function escapeDismiss<T extends EscapeDismissTarget = HTMLElement>(
  node: T,
  initialOptions: EscapeDismissOptions<T>,
): EscapeDismissHandle<T>;
// Keep this non-generic overload last: `fromAction` infers its types from it.
export function escapeDismiss(
  node: HTMLElement,
  initialOptions: EscapeDismissOptions,
): EscapeDismissHandle<HTMLElement>;
export function escapeDismiss<T extends EscapeDismissTarget>(
  node: T,
  initialOptions: EscapeDismissOptions<T>,
): EscapeDismissHandle<T> {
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

type ArticleCardControlKind =
  'anchor' | 'action-link' | 'summary' | 'menu-item' | 'action-button';

export type ArticleCardControlDescriptor = {
  articleId: string;
  kind: ArticleCardControlKind;
  slot?: string;
  ariaLabel?: string | null;
  href?: string | null;
  index?: number;
};

function getElementAttribute(el: unknown, name: string): string | null {
  if (!el || typeof el !== 'object') return null;
  const candidate = el as { getAttribute?: (attr: string) => string | null };
  if (typeof candidate.getAttribute === 'function') {
    return candidate.getAttribute(name);
  }
  return null;
}

function getElementTagUpper(el: unknown): string {
  if (!el || typeof el !== 'object') return '';
  const tagName = (el as { tagName?: unknown }).tagName;
  return typeof tagName === 'string' ? tagName.toUpperCase() : '';
}

function hasClassToken(el: unknown, token: string): boolean {
  if (!el || typeof el !== 'object') return false;
  const classList = (
    el as { classList?: { contains?: (t: string) => boolean } }
  ).classList;
  if (classList && typeof classList.contains === 'function') {
    return Boolean(classList.contains(token));
  }
  const className =
    (el as { className?: unknown }).className ??
    getElementAttribute(el, 'class');
  if (typeof className === 'string') {
    return className.split(/\s+/).includes(token);
  }
  return false;
}

function findAncestor(
  node: unknown,
  predicate: (candidate: Record<string, unknown>) => boolean,
): Record<string, unknown> | null {
  let current: unknown = node;
  while (current && typeof current === 'object') {
    const obj = current as Record<string, unknown>;
    if (predicate(obj)) return obj;
    current = obj.parentElement ?? obj.parentNode ?? null;
  }
  return null;
}

function resolveArticleCardFromElement(
  node: unknown,
): { card: QueryableElement; articleId: string } | null {
  if (!node || typeof node !== 'object') return null;
  const withClosest = node as { closest?: (selector: string) => unknown };
  if (typeof withClosest.closest === 'function') {
    const found = withClosest.closest('[data-article-id]') as
      (QueryableElement & { dataset?: { articleId?: string } }) | null;
    const dataId =
      found?.dataset?.articleId ??
      getElementAttribute(found, 'data-article-id');
    if (found && typeof dataId === 'string' && dataId.length > 0) {
      return { card: found, articleId: dataId };
    }
  }

  const ancestor = findAncestor(node, (candidate) => {
    const dataset = candidate.dataset as { articleId?: unknown } | undefined;
    if (
      typeof dataset?.articleId === 'string' &&
      dataset.articleId.length > 0
    ) {
      return true;
    }
    const attrId = getElementAttribute(candidate, 'data-article-id');
    if (typeof attrId === 'string' && attrId.length > 0) return true;
    const rawId =
      typeof candidate.id === 'string'
        ? candidate.id
        : getElementAttribute(candidate, 'id');
    return (
      typeof rawId === 'string' &&
      rawId.startsWith('article-') &&
      !rawId.startsWith('article-title-')
    );
  });
  if (!ancestor) return null;

  const dataset = ancestor.dataset as { articleId?: string } | undefined;
  const attrId = getElementAttribute(ancestor, 'data-article-id');
  const rawId =
    typeof ancestor.id === 'string'
      ? ancestor.id
      : getElementAttribute(ancestor, 'id');
  const articleId =
    dataset?.articleId ||
    attrId ||
    (typeof rawId === 'string' && rawId.startsWith('article-')
      ? rawId.slice('article-'.length)
      : '');
  if (!articleId) return null;
  return { card: ancestor as unknown as QueryableElement, articleId };
}

function inferCardControlSlot(el: unknown): string | undefined {
  const ariaLabel = (getElementAttribute(el, 'aria-label') ?? '').toLowerCase();
  const title = (getElementAttribute(el, 'title') ?? '').toLowerCase();
  const label = `${ariaLabel} ${title}`;

  if (
    ariaLabel.startsWith('mark as read') ||
    ariaLabel.startsWith('mark as unread') ||
    title.includes('mark as read') ||
    title.includes('mark as unread')
  ) {
    return 'toggle-read';
  }
  if (
    ariaLabel.startsWith('open in reader') ||
    label.includes('open in reader')
  ) {
    return 'reader';
  }
  if (
    ariaLabel.startsWith('send to external service') ||
    label.includes('send to external service')
  ) {
    return 'send-external';
  }
  if (ariaLabel.startsWith('share ') || ariaLabel === 'share') {
    return 'share';
  }
  if (
    ariaLabel.startsWith('open discussion') ||
    ariaLabel.startsWith('discuss ') ||
    title.includes('open discussion')
  ) {
    return 'discuss';
  }
  if (
    ariaLabel.startsWith('keep & boost') ||
    title.includes('strongly boost')
  ) {
    return 'boost';
  }
  if (
    ariaLabel.startsWith('dislike and hide') ||
    title.includes('dislike and hide')
  ) {
    return 'dislike';
  }
  if (ariaLabel.startsWith('like ') || title === 'like article') {
    return 'like';
  }
  if (
    ariaLabel.startsWith('save ') ||
    title.startsWith('save') ||
    title.startsWith('remove from saved')
  ) {
    return 'save';
  }
  if (
    ariaLabel.startsWith('hide ') ||
    ariaLabel.startsWith('restore ') ||
    title.startsWith('hide article') ||
    title.startsWith('restore article')
  ) {
    return 'hide-restore';
  }
  return undefined;
}

function queryAllInCard(
  container: QueryableElement,
  selector: string,
): FocusableElement[] {
  if (typeof container.querySelectorAll !== 'function') return [];
  const list: FocusableElement[] = [];
  for (const node of container.querySelectorAll(selector)) {
    const focusable = asFocusableElement(node);
    if (focusable) list.push(focusable);
  }
  return list;
}

function isInsideOverflowDisclosure(node: unknown): boolean {
  if (!node || typeof node !== 'object') return false;
  const withClosest = node as { closest?: (selector: string) => unknown };
  if (typeof withClosest.closest === 'function') {
    return Boolean(withClosest.closest('[data-article-overflow]'));
  }
  return Boolean(
    findAncestor(
      node,
      (candidate) =>
        getElementAttribute(candidate, 'data-article-overflow') !== null ||
        Boolean(
          (
            candidate as { hasAttribute?: (n: string) => boolean }
          ).hasAttribute?.('data-article-overflow'),
        ),
    ),
  );
}

function isAvailableCardControl(
  el: FocusableElement | null,
): el is FocusableElement {
  if (!el || isElementUnavailable(el)) return false;
  const upperTag = getElementTagUpper(el);
  if (isDisabledFormControl(el, upperTag)) return false;
  if (
    typeof window !== 'undefined' &&
    typeof window.getComputedStyle === 'function' &&
    typeof Element !== 'undefined' &&
    el instanceof Element
  ) {
    try {
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden') {
        return false;
      }
    } catch {
      // Ignore computed-style errors in synthetic DOM environments.
    }
  }
  return true;
}

function pickMatchingControl(
  candidates: ReadonlyArray<FocusableElement>,
  descriptor: ArticleCardControlDescriptor,
): FocusableElement | null {
  const available = candidates.filter(isAvailableCardControl);
  if (available.length === 0) return null;

  if (descriptor.ariaLabel) {
    const exactLabel = available.find(
      (candidate) =>
        getElementAttribute(candidate, 'aria-label') === descriptor.ariaLabel,
    );
    if (exactLabel) return exactLabel;
  }

  if (descriptor.slot) {
    const slotMatch = available.find(
      (candidate) => inferCardControlSlot(candidate) === descriptor.slot,
    );
    if (slotMatch) return slotMatch;
  }

  if (descriptor.href) {
    const hrefMatch = available.find(
      (candidate) => getElementAttribute(candidate, 'href') === descriptor.href,
    );
    if (hrefMatch) return hrefMatch;
  }

  if (
    typeof descriptor.index === 'number' &&
    descriptor.index >= 0 &&
    descriptor.index < candidates.length
  ) {
    const indexed = candidates[descriptor.index];
    if (isAvailableCardControl(indexed)) return indexed;
  }

  return null;
}

export function captureArticleCardControl(
  element?: unknown,
  doc?: FocusDocumentLike | null,
): ArticleCardControlDescriptor | null {
  const resolvedDoc = getDefaultDocument(doc);
  const target = element !== undefined ? element : resolvedDoc?.activeElement;
  const focusable = asFocusableElement(target);
  if (!focusable) return null;

  const resolvedCard = resolveArticleCardFromElement(focusable);
  if (!resolvedCard) return null;

  const { card, articleId } = resolvedCard;
  const upperTag = getElementTagUpper(focusable);

  if (hasClassToken(focusable, 'article-card-link')) {
    return { articleId, kind: 'anchor' };
  }

  if (isInsideOverflowDisclosure(focusable)) {
    if (upperTag === 'SUMMARY') {
      return {
        articleId,
        kind: 'summary',
        ariaLabel: getElementAttribute(focusable, 'aria-label'),
      };
    }

    const menuItems = queryAllInCard(
      card,
      '[data-article-overflow] .article-menu-item',
    );
    const itemIndex = menuItems.indexOf(focusable);
    return {
      articleId,
      kind: 'menu-item',
      slot: inferCardControlSlot(focusable),
      ariaLabel: getElementAttribute(focusable, 'aria-label'),
      href: getElementAttribute(focusable, 'href'),
      ...(itemIndex >= 0 ? { index: itemIndex } : {}),
    };
  }

  if (upperTag === 'A') {
    const actionLinks = queryAllInCard(card, 'a[data-card-action]');
    const linkIndex = actionLinks.indexOf(focusable);
    return {
      articleId,
      kind: 'action-link',
      slot: inferCardControlSlot(focusable),
      ariaLabel: getElementAttribute(focusable, 'aria-label'),
      href: getElementAttribute(focusable, 'href'),
      ...(linkIndex >= 0 ? { index: linkIndex } : {}),
    };
  }

  const cardButtons = queryAllInCard(card, 'button').filter(
    (btn) => !isInsideOverflowDisclosure(btn),
  );
  const buttonIndex = cardButtons.indexOf(focusable);
  return {
    articleId,
    kind: 'action-button',
    slot: inferCardControlSlot(focusable),
    ariaLabel: getElementAttribute(focusable, 'aria-label'),
    ...(buttonIndex >= 0 ? { index: buttonIndex } : {}),
  };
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

export function findArticleCardControl(
  articleId: string,
  descriptor?: ArticleCardControlDescriptor | null,
  doc?: FocusDocumentLike | null,
): FocusableElement | null {
  if (!articleId) return null;
  if (!descriptor || descriptor.kind === 'anchor') {
    return findArticleCardAnchor(articleId, doc);
  }

  const resolvedDoc = getDefaultDocument(doc);
  if (!resolvedDoc || typeof resolvedDoc.getElementById !== 'function') {
    return null;
  }
  const card = resolvedDoc.getElementById(`article-${articleId}`) as
    QueryableElement | null | undefined;
  if (!card || typeof card.querySelector !== 'function') return null;

  if (descriptor.kind === 'summary') {
    const summary = asFocusableElement(
      card.querySelector('[data-article-overflow] > summary') ??
        card.querySelector('[data-article-overflow] summary'),
    );
    if (isAvailableCardControl(summary)) return summary;
    return findArticleCardAnchor(articleId, resolvedDoc);
  }

  if (descriptor.kind === 'menu-item') {
    const details = card.querySelector('[data-article-overflow]') as
      (QueryableElement & { open?: boolean }) | null | undefined;
    const isOpen = Boolean(
      details &&
      (details.open === true ||
        details.hasAttribute?.('open') ||
        getElementAttribute(details, 'open') !== null),
    );
    if (details && isOpen) {
      let menuItems =
        typeof details.querySelectorAll === 'function'
          ? queryAllInCard(details, '.article-menu-item')
          : [];
      if (menuItems.length === 0) {
        menuItems = queryAllInCard(
          card,
          '[data-article-overflow] .article-menu-item',
        );
      }
      const matched = pickMatchingControl(menuItems, descriptor);
      if (matched) return matched;
    }
    const summary = asFocusableElement(
      details?.querySelector?.('summary') ??
        card.querySelector('[data-article-overflow] summary'),
    );
    if (isAvailableCardControl(summary)) return summary;
    return findArticleCardAnchor(articleId, resolvedDoc);
  }

  if (descriptor.kind === 'action-link') {
    const actionLinks = queryAllInCard(card, 'a[data-card-action]');
    const matched = pickMatchingControl(actionLinks, descriptor);
    if (matched) return matched;
    const singleLink = asFocusableElement(
      card.querySelector('a[data-card-action]'),
    );
    if (isAvailableCardControl(singleLink)) return singleLink;
    return findArticleCardAnchor(articleId, resolvedDoc);
  }

  if (descriptor.kind === 'action-button') {
    const cardButtons = queryAllInCard(card, 'button').filter(
      (btn) => !isInsideOverflowDisclosure(btn),
    );
    const matched = pickMatchingControl(cardButtons, descriptor);
    if (matched) return matched;
    return findArticleCardAnchor(articleId, resolvedDoc);
  }

  return findArticleCardAnchor(articleId, resolvedDoc);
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
