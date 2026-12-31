import {
  isModalTargetOrOpen,
  type DocumentLike,
} from './keyboard-shortcuts.ts';

export interface DisclosureMenuOptions {
  /**
   * Optional selector for mutually exclusive `<details>` menus (for example,
   * `'[data-article-overflow]'`). Opening one menu closes any other open
   * `<details>` matching this selector in the document.
   */
  groupSelector?: string;
  /**
   * Optional callback invoked whenever the disclosure open state changes.
   */
  onOpenChange?: (open: boolean) => void;
  /**
   * Optional callback invoked after Escape closes the disclosure menu.
   * Return `true` to indicate focus was restored by the caller and skip
   * focusing the `<summary>` trigger.
   */
  onEscapeClose?: () => boolean | void;
  /**
   * Optional document override for unit tests.
   */
  doc?: Document | null;
}

export interface FocusDisclosureSummaryOptions {
  /**
   * Pass `{ preventScroll }` when focusing `<summary>`.
   */
  preventScroll?: boolean;
}

export interface CloseDisclosureMenuOptions {
  /**
   * Focus the disclosure's `<summary>` trigger after closing (defaults to `true`).
   */
  focusSummary?: boolean;
  /**
   * Pass `{ preventScroll }` when focusing `<summary>` after closing.
   */
  preventScroll?: boolean;
  /**
   * Optional callback invoked when closing.
   */
  onOpenChange?: (open: boolean) => void;
}

type ParentTraversalNode = {
  parentElement?: unknown;
  parentNode?: unknown;
};

type DisclosureInstance = {
  node: HTMLDetailsElement;
  options: DisclosureMenuOptions;
  doc: Document | null;
  lastNotifiedOpen: boolean;
  pendingTabExit: boolean;
  pendingTabTimer: ReturnType<typeof setTimeout> | null;
};

type DocumentRegistry = {
  instances: Set<DisclosureInstance>;
  onPointerDown: (event: PointerEvent) => void;
  onKeyDown: (event: KeyboardEvent) => void;
};

const instanceByElement = new WeakMap<HTMLDetailsElement, DisclosureInstance>();
const registryByDocument = new WeakMap<Document, DocumentRegistry>();

function isDetailsElement(value: unknown): value is HTMLDetailsElement {
  if (!value || typeof value !== 'object') return false;
  const tagName = (value as { tagName?: unknown }).tagName;
  return typeof tagName === 'string' && tagName.toUpperCase() === 'DETAILS';
}

function isSummaryElement(value: unknown): value is HTMLElement {
  if (!value || typeof value !== 'object') return false;
  const tagName = (value as { tagName?: unknown }).tagName;
  return typeof tagName === 'string' && tagName.toUpperCase() === 'SUMMARY';
}

export function isDisclosureOpen(
  details: Pick<HTMLDetailsElement, 'open'> & {
    hasAttribute?: (name: string) => boolean;
  },
): boolean {
  if (details.open === true) return true;
  if (typeof details.hasAttribute === 'function') {
    return details.hasAttribute('open');
  }
  return false;
}

function setDisclosureElementClosed(details: HTMLDetailsElement): boolean {
  const wasOpen = isDisclosureOpen(details);
  details.open = false;
  if (typeof details.removeAttribute === 'function') {
    details.removeAttribute('open');
  }
  return wasOpen;
}

function nodeContains(container: Element, target: unknown): boolean {
  if (!container || !target || typeof target !== 'object') return false;
  if (container === target) return true;

  if (typeof container.contains === 'function') {
    try {
      if (container.contains(target as Node)) {
        return true;
      }
    } catch {
      // Ignore non-Node EventTargets (such as Window) and fall back to traversal.
    }
  }

  let current: unknown =
    (target as ParentTraversalNode).parentElement ??
    (target as ParentTraversalNode).parentNode ??
    null;
  while (current && typeof current === 'object') {
    if (current === container) return true;
    current =
      (current as ParentTraversalNode).parentElement ??
      (current as ParentTraversalNode).parentNode ??
      null;
  }

  return false;
}

function resolveDetailsElement(
  target: EventTarget | Element | null | undefined,
): HTMLDetailsElement | null {
  if (!target || typeof target !== 'object') return null;
  if (isDetailsElement(target)) return target;

  const closest = (target as { closest?: (selector: string) => unknown })
    .closest;
  if (typeof closest === 'function') {
    const matched = closest.call(target, 'details');
    if (isDetailsElement(matched)) return matched;
  }

  let current: unknown =
    (target as ParentTraversalNode).parentElement ??
    (target as ParentTraversalNode).parentNode ??
    null;
  while (current && typeof current === 'object') {
    if (isDetailsElement(current)) return current;
    current =
      (current as ParentTraversalNode).parentElement ??
      (current as ParentTraversalNode).parentNode ??
      null;
  }

  return null;
}

function findDisclosureSummary(
  details: HTMLDetailsElement | null | undefined,
): HTMLElement | null {
  if (!details) return null;

  if (details.children) {
    for (const child of Array.from(details.children)) {
      if (isSummaryElement(child)) {
        return child;
      }
    }
  }

  if (typeof details.querySelector === 'function') {
    const queried = details.querySelector('summary');
    if (isSummaryElement(queried)) {
      return queried;
    }
  }

  return null;
}

export function focusDisclosureSummary(
  details: HTMLDetailsElement | null | undefined,
  options: FocusDisclosureSummaryOptions = {},
): HTMLElement | null {
  if (!details || details.isConnected === false) return null;
  const summary = findDisclosureSummary(details);
  if (
    !summary ||
    summary.isConnected === false ||
    typeof summary.focus !== 'function'
  ) {
    return null;
  }
  if (options.preventScroll !== undefined) {
    summary.focus({ preventScroll: options.preventScroll });
  } else {
    summary.focus();
  }
  return summary;
}

function notifyOpenChange(instance: DisclosureInstance, open: boolean): void {
  if (instance.lastNotifiedOpen === open) return;
  instance.lastNotifiedOpen = open;
  instance.options.onOpenChange?.(open);
}

function closeDetailsAndNotify(details: HTMLDetailsElement): boolean {
  const wasOpen = setDisclosureElementClosed(details);
  const instance = instanceByElement.get(details);
  if (instance && (wasOpen || instance.lastNotifiedOpen)) {
    instance.lastNotifiedOpen = false;
    instance.options.onOpenChange?.(false);
  }
  return wasOpen;
}

function closeDetailsOnEscape(instance: DisclosureInstance): void {
  const wasOpen = setDisclosureElementClosed(instance.node);
  const focusHandled = Boolean(instance.options.onEscapeClose?.());
  if (wasOpen || instance.lastNotifiedOpen) {
    instance.lastNotifiedOpen = false;
    instance.options.onOpenChange?.(false);
  }
  if (!focusHandled) {
    focusDisclosureSummary(instance.node);
  }
}

export function closeDisclosureMenu(
  target: EventTarget | Element | null | undefined,
  options: CloseDisclosureMenuOptions = {},
): boolean {
  const details = resolveDetailsElement(target);
  if (!details) return false;

  const wasOpen = closeDetailsAndNotify(details);
  options.onOpenChange?.(false);

  if (options.focusSummary !== false) {
    focusDisclosureSummary(
      details,
      options.preventScroll !== undefined
        ? { preventScroll: options.preventScroll }
        : undefined,
    );
  }

  return wasOpen;
}

function hasKeyModifiers(
  event: Pick<KeyboardEvent, 'altKey' | 'ctrlKey' | 'metaKey'>,
): boolean {
  return Boolean(event.altKey || event.ctrlKey || event.metaKey);
}

function closeSiblingDisclosures(
  activeDetails: HTMLDetailsElement,
  groupSelector: string | undefined,
  doc: Document | null,
): void {
  if (!groupSelector || !doc || typeof doc.querySelectorAll !== 'function') {
    return;
  }

  const siblings = doc.querySelectorAll(groupSelector);
  for (const candidate of Array.from(siblings)) {
    if (candidate === activeDetails || !isDetailsElement(candidate)) continue;
    if (isDisclosureOpen(candidate)) {
      closeDetailsAndNotify(candidate);
    }
  }
}

function resolveDocument(
  node: HTMLDetailsElement,
  options: DisclosureMenuOptions,
): Document | null {
  if (options.doc !== undefined) return options.doc;
  if (node.ownerDocument) return node.ownerDocument;
  return typeof document !== 'undefined' ? document : null;
}

function attachInstanceToDocument(
  doc: Document | null,
  instance: DisclosureInstance,
): void {
  if (
    !doc ||
    typeof doc.addEventListener !== 'function' ||
    typeof doc.removeEventListener !== 'function'
  ) {
    return;
  }

  let registry = registryByDocument.get(doc);
  if (!registry) {
    const instances = new Set<DisclosureInstance>();

    const onPointerDown = (event: PointerEvent) => {
      for (const candidate of instances) {
        if (!isDisclosureOpen(candidate.node)) continue;
        if (nodeContains(candidate.node, event.target)) continue;
        closeDetailsAndNotify(candidate.node);
      }
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key !== 'Escape' ||
        event.defaultPrevented ||
        hasKeyModifiers(event)
      ) {
        return;
      }

      if (isModalTargetOrOpen(event.target, doc as unknown as DocumentLike)) {
        return;
      }

      const activeOnDocumentBody =
        !doc.activeElement ||
        doc.activeElement === doc.body ||
        doc.activeElement === doc.documentElement;

      let targetInstance: DisclosureInstance | null = null;
      for (const candidate of instances) {
        if (!isDisclosureOpen(candidate.node)) continue;
        if (
          nodeContains(candidate.node, event.target) ||
          nodeContains(candidate.node, doc.activeElement)
        ) {
          targetInstance = candidate;
          break;
        }
        if (activeOnDocumentBody && !targetInstance) {
          targetInstance = candidate;
        }
      }

      if (!targetInstance) return;

      event.preventDefault();
      event.stopPropagation();
      closeDetailsOnEscape(targetInstance);
    };

    registry = {
      instances,
      onPointerDown,
      onKeyDown,
    };
    registryByDocument.set(doc, registry);
    doc.addEventListener('pointerdown', onPointerDown, true);
    doc.addEventListener('keydown', onKeyDown);
  }

  registry.instances.add(instance);
}

function detachInstanceFromDocument(
  doc: Document | null,
  instance: DisclosureInstance,
): void {
  if (!doc) return;
  const registry = registryByDocument.get(doc);
  if (!registry) return;

  registry.instances.delete(instance);
  if (registry.instances.size === 0) {
    doc.removeEventListener('pointerdown', registry.onPointerDown, true);
    doc.removeEventListener('keydown', registry.onKeyDown);
    registryByDocument.delete(doc);
  }
}

export function disclosureMenu(
  node: HTMLDetailsElement,
  initialOptions: DisclosureMenuOptions = {},
): {
  update: (nextOptions?: DisclosureMenuOptions) => void;
  destroy: () => void;
} {
  const clearPendingTabExit = () => {
    instance.pendingTabExit = false;
    if (instance.pendingTabTimer !== null) {
      clearTimeout(instance.pendingTabTimer);
      instance.pendingTabTimer = null;
    }
  };

  const instance: DisclosureInstance = {
    node,
    options: initialOptions,
    doc: resolveDocument(node, initialOptions),
    lastNotifiedOpen: isDisclosureOpen(node),
    pendingTabExit: false,
    pendingTabTimer: null,
  };

  instanceByElement.set(node, instance);
  attachInstanceToDocument(instance.doc, instance);

  const onNodeKeyDown = (event: KeyboardEvent) => {
    if (event.defaultPrevented || hasKeyModifiers(event)) return;

    if (event.key === 'Tab' && isDisclosureOpen(node)) {
      clearPendingTabExit();
      instance.pendingTabExit = true;
      instance.pendingTabTimer = setTimeout(() => {
        instance.pendingTabExit = false;
        instance.pendingTabTimer = null;
      }, 0);
      return;
    }

    if (event.key !== 'Escape' || !isDisclosureOpen(node)) return;

    event.preventDefault();
    event.stopPropagation();
    closeDetailsOnEscape(instance);
  };

  const onNodeFocusOut = (event: FocusEvent) => {
    const wasTabExit = instance.pendingTabExit;
    clearPendingTabExit();

    if (!isDisclosureOpen(node)) return;

    const nextTarget = event.relatedTarget;
    if (!nextTarget) {
      if (wasTabExit) {
        closeDetailsAndNotify(node);
      }
      return;
    }

    if (nodeContains(node, nextTarget)) return;
    closeDetailsAndNotify(node);
  };

  const onNodeToggle = () => {
    const open = isDisclosureOpen(node);
    if (open) {
      closeSiblingDisclosures(
        node,
        instance.options.groupSelector,
        instance.doc,
      );
    }
    notifyOpenChange(instance, open);
  };

  node.addEventListener('keydown', onNodeKeyDown);
  node.addEventListener('focusout', onNodeFocusOut);
  node.addEventListener('toggle', onNodeToggle);

  return {
    update(nextOptions: DisclosureMenuOptions = {}) {
      const nextDoc = resolveDocument(node, nextOptions);
      if (nextDoc !== instance.doc) {
        detachInstanceFromDocument(instance.doc, instance);
        instance.doc = nextDoc;
        attachInstanceToDocument(instance.doc, instance);
      }
      instance.options = nextOptions;
      instance.lastNotifiedOpen = isDisclosureOpen(node);
    },
    destroy() {
      clearPendingTabExit();
      node.removeEventListener('keydown', onNodeKeyDown);
      node.removeEventListener('focusout', onNodeFocusOut);
      node.removeEventListener('toggle', onNodeToggle);
      detachInstanceFromDocument(instance.doc, instance);
      instanceByElement.delete(node);
    },
  };
}
