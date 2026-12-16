const EDITABLE_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT']);
const EDITABLE_SELECTOR =
  'input, textarea, select, [contenteditable="true"], [contenteditable=""], [contenteditable="plaintext-only"], [role="textbox"]';
const INTERACTIVE_TAGS = new Set(['BUTTON', 'A', 'SUMMARY', 'AUDIO', 'VIDEO']);
const INTERACTIVE_ROLES = new Set([
  'button',
  'link',
  'tab',
  'checkbox',
  'switch',
  'menuitem',
  'radio',
  'slider',
]);
const INTERACTIVE_SELECTOR =
  'button, a, summary, audio, video, [role="button"], [role="link"], [role="tab"], [role="checkbox"], [role="switch"], [role="menuitem"], [role="radio"], [role="slider"]';
const MODAL_SELECTOR = 'dialog[open], [role="dialog"], [aria-modal="true"]';
const OPEN_MODAL_DOCUMENT_SELECTOR = 'dialog[open], [aria-modal="true"]';

export type ElementLike = {
  tagName?: unknown;
  open?: unknown;
  isContentEditable?: unknown;
  contentEditable?: unknown;
  getAttribute?: (name: string) => string | null;
  closest?: (selector: string) => unknown;
};

export type DocumentLike = {
  activeElement?: unknown;
  querySelector?: (selector: string) => unknown;
};

export type ShortcutModifierEvent = {
  altKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  isComposing?: boolean;
};

export function asElementLike(value: unknown): ElementLike | null {
  return value && typeof value === 'object' ? (value as ElementLike) : null;
}

function isContentEditableValue(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const normalized = value.toLowerCase();
  return (
    normalized === '' ||
    normalized === 'true' ||
    normalized === 'plaintext-only'
  );
}

export function hasShortcutModifiers(event: ShortcutModifierEvent): boolean {
  return Boolean(
    event.altKey || event.ctrlKey || event.metaKey || event.isComposing,
  );
}

export function isEditableTarget(target: unknown): boolean {
  const node = asElementLike(target);
  if (!node) return false;

  if (
    typeof node.tagName === 'string' &&
    EDITABLE_TAGS.has(node.tagName.toUpperCase())
  ) {
    return true;
  }

  if (node.isContentEditable === true) return true;
  if (isContentEditableValue(node.contentEditable)) return true;

  if (typeof node.getAttribute === 'function') {
    const contentEditableAttr = node.getAttribute('contenteditable');
    if (
      contentEditableAttr !== null &&
      isContentEditableValue(contentEditableAttr)
    ) {
      return true;
    }
    if (node.getAttribute('role') === 'textbox') {
      return true;
    }
  }

  if (
    typeof node.closest === 'function' &&
    Boolean(node.closest(EDITABLE_SELECTOR))
  ) {
    return true;
  }

  return false;
}

export function isInteractiveTarget(target: unknown): boolean {
  const node = asElementLike(target);
  if (!node) return false;

  if (
    typeof node.tagName === 'string' &&
    INTERACTIVE_TAGS.has(node.tagName.toUpperCase())
  ) {
    return true;
  }

  if (typeof node.getAttribute === 'function') {
    const role = node.getAttribute('role')?.trim().toLowerCase();
    if (role && INTERACTIVE_ROLES.has(role)) {
      return true;
    }
  }

  if (
    typeof node.closest === 'function' &&
    Boolean(node.closest(INTERACTIVE_SELECTOR))
  ) {
    return true;
  }

  return false;
}

function isModalElement(target: unknown): boolean {
  const node = asElementLike(target);
  if (!node) return false;

  if (
    typeof node.tagName === 'string' &&
    node.tagName.toUpperCase() === 'DIALOG' &&
    (node.open === true ||
      (typeof node.getAttribute === 'function' &&
        node.getAttribute('open') !== null))
  ) {
    return true;
  }

  if (typeof node.getAttribute === 'function') {
    if (node.getAttribute('role') === 'dialog') return true;
    if (node.getAttribute('aria-modal') === 'true') return true;
  }

  if (
    typeof node.closest === 'function' &&
    Boolean(node.closest(MODAL_SELECTOR))
  ) {
    return true;
  }

  return false;
}

export function isModalTargetOrOpen(
  target: unknown,
  doc: DocumentLike | null | undefined = null,
): boolean {
  if (isModalElement(target)) return true;
  if (!doc) return false;
  if (isModalElement(doc.activeElement)) return true;
  if (
    typeof doc.querySelector === 'function' &&
    Boolean(doc.querySelector(OPEN_MODAL_DOCUMENT_SELECTOR))
  ) {
    return true;
  }
  return false;
}
