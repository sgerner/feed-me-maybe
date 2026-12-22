import {
  resolveArticlePrimaryExternalUrl,
  type ArticleLinkRecord,
} from '#lib/utils/article-links.ts';
import type { FootnotePopoverRectLike } from '#lib/client/reader-scroll.ts';

const INTERACTIVE_INPUT_SELECTOR =
  'input, textarea, select, option, button, [contenteditable="true"], [contenteditable=""], [data-selection-popover], [data-footnote-popover]';
const TTS_IGNORE_SELECTOR = '[data-tts-ignore]';

export type SelectionRangeLike = {
  startContainer: Node;
  startOffset?: number;
  endContainer?: Node;
  commonAncestorContainer?: Node;
  getBoundingClientRect?: () => FootnotePopoverRectLike;
  getClientRects?: () => ArrayLike<FootnotePopoverRectLike>;
};

export type ReaderSelectionLike = {
  isCollapsed?: boolean;
  rangeCount?: number;
  anchorNode?: Node | null;
  focusNode?: Node | null;
  toString?: () => string;
  getRangeAt?: (index: number) => SelectionRangeLike;
};

export type ResolvedReaderSelection = {
  text: string;
  anchorRect: FootnotePopoverRectLike;
  startNode: Node;
  isInsideTtsIgnore: boolean;
};

function isElementNode(node: Node | null | undefined): node is Element {
  return Boolean(node && node.nodeType === 1);
}

function toNearestElement(node: Node | null | undefined): Element | null {
  if (!node) return null;
  return isElementNode(node) ? node : (node.parentElement ?? null);
}

function isNodeInsideRoot(
  node: Node | null | undefined,
  root: Node | null | undefined,
): boolean {
  if (!node || !root || typeof root.contains !== 'function') {
    return false;
  }
  return root === node || root.contains(node);
}

function matchesSelectorWithinRoot(
  node: Node | null | undefined,
  selector: string,
  root?: Node | null,
): boolean {
  const element = toNearestElement(node);
  if (!element || typeof element.closest !== 'function') {
    return false;
  }
  const matched = element.closest(selector);
  if (!matched) {
    return false;
  }
  if (!root) {
    return true;
  }
  return isNodeInsideRoot(matched, root);
}

export function isSelectionNodeInInteractiveInput(
  node: Node | null | undefined,
  root?: Node | null,
): boolean {
  return matchesSelectorWithinRoot(node, INTERACTIVE_INPUT_SELECTOR, root);
}

export function isSelectionNodeInTtsIgnore(
  node: Node | null | undefined,
  root?: Node | null,
): boolean {
  return matchesSelectorWithinRoot(node, TTS_IGNORE_SELECTOR, root);
}

export function resolveSelectionRangeStartNode(
  range: SelectionRangeLike,
): Node {
  const container = range.startContainer;
  if (
    isElementNode(container) &&
    typeof range.startOffset === 'number' &&
    range.startOffset >= 0 &&
    range.startOffset < container.childNodes.length
  ) {
    const child = container.childNodes[range.startOffset];
    if (child) {
      return child;
    }
  }
  return container;
}

function hasNonZeroRect(
  rect: FootnotePopoverRectLike | null | undefined,
): boolean {
  if (!rect) return false;
  return rect.width > 0 || rect.height > 0;
}

function toPlainRect(rect: FootnotePopoverRectLike): FootnotePopoverRectLike {
  return {
    top: rect.top,
    bottom: rect.bottom,
    left: rect.left,
    right: rect.right,
    width: rect.width,
    height: rect.height,
  };
}

function resolveRangeAnchorRect(
  range: SelectionRangeLike,
  fallbackNode: Node,
): FootnotePopoverRectLike | null {
  const primaryRect =
    typeof range.getBoundingClientRect === 'function'
      ? range.getBoundingClientRect()
      : null;
  if (primaryRect && hasNonZeroRect(primaryRect)) {
    return toPlainRect(primaryRect);
  }

  if (typeof range.getClientRects === 'function') {
    const rects = range.getClientRects();
    for (let i = 0; i < rects.length; i++) {
      const candidate = rects[i];
      if (candidate && hasNonZeroRect(candidate)) {
        return toPlainRect(candidate);
      }
    }
  }

  const fallbackEl = toNearestElement(fallbackNode);
  if (fallbackEl && typeof fallbackEl.getBoundingClientRect === 'function') {
    return toPlainRect(fallbackEl.getBoundingClientRect());
  }

  return primaryRect ? toPlainRect(primaryRect) : null;
}

export function resolveReaderSelection(
  selection: ReaderSelectionLike | null | undefined,
  articlePanel: Element | null | undefined,
): ResolvedReaderSelection | null {
  if (!selection || !articlePanel || selection.isCollapsed) {
    return null;
  }

  const rawText = String(selection.toString?.() ?? '');
  if (!rawText.trim()) {
    return null;
  }

  const rangeCount = selection.rangeCount ?? 0;
  if (rangeCount <= 0 || typeof selection.getRangeAt !== 'function') {
    return null;
  }

  let range: SelectionRangeLike;
  try {
    range = selection.getRangeAt(0);
  } catch {
    return null;
  }

  const anchorNode = selection.anchorNode ?? range.startContainer;
  const focusNode = selection.focusNode ?? range.endContainer ?? anchorNode;

  if (
    !isNodeInsideRoot(anchorNode, articlePanel) ||
    !isNodeInsideRoot(focusNode, articlePanel) ||
    !isNodeInsideRoot(range.startContainer, articlePanel) ||
    (range.endContainer && !isNodeInsideRoot(range.endContainer, articlePanel))
  ) {
    return null;
  }

  if (
    isSelectionNodeInInteractiveInput(anchorNode, articlePanel) ||
    isSelectionNodeInInteractiveInput(focusNode, articlePanel) ||
    isSelectionNodeInInteractiveInput(range.startContainer, articlePanel)
  ) {
    return null;
  }

  const startNode = resolveSelectionRangeStartNode(range);
  if (isSelectionNodeInInteractiveInput(startNode, articlePanel)) {
    return null;
  }

  const anchorRect = resolveRangeAnchorRect(range, startNode);
  if (!anchorRect) {
    return null;
  }

  return {
    text: rawText.trim(),
    anchorRect,
    startNode,
    isInsideTtsIgnore: isSelectionNodeInTtsIgnore(startNode, articlePanel),
  };
}

export type FormatReaderQuoteOptions = {
  text: string;
  title?: string | null;
  article?: ArticleLinkRecord | null;
  url?: string | null;
};

function escapeMarkdownLinkLabel(value: string): string {
  return value.replace(/([[\]])/g, '\\$1');
}

function escapeMarkdownLinkUrl(value: string): string {
  return value.replace(/\)/g, '%29').replace(/\s+/g, '%20');
}

export function formatReaderQuoteMarkdown(
  options: FormatReaderQuoteOptions,
): string {
  const normalized = options.text.replace(/\r\n?/g, '\n').trim();
  if (!normalized) {
    return '';
  }

  const rawLines = normalized.split('\n');
  const quotedLines: string[] = [];
  let previousWasBlank = false;

  for (const rawLine of rawLines) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      if (quotedLines.length > 0 && !previousWasBlank) {
        quotedLines.push('>');
        previousWasBlank = true;
      }
      continue;
    }
    quotedLines.push(`> ${trimmed}`);
    previousWasBlank = false;
  }

  const blockquote = quotedLines.join('\n');
  const normalizedTitle = (options.title ?? '').replace(/\s+/g, ' ').trim();
  const resolvedUrl =
    (options.article
      ? resolveArticlePrimaryExternalUrl(options.article)
      : '') ||
    (options.url ? resolveArticlePrimaryExternalUrl({ url: options.url }) : '');

  if (normalizedTitle && resolvedUrl) {
    return `${blockquote}\n\n— [${escapeMarkdownLinkLabel(normalizedTitle)}](${escapeMarkdownLinkUrl(resolvedUrl)})`;
  }
  if (resolvedUrl) {
    return `${blockquote}\n\n— ${resolvedUrl}`;
  }
  if (normalizedTitle) {
    return `${blockquote}\n\n— ${normalizedTitle}`;
  }
  return blockquote;
}
