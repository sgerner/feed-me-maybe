import {
  resolveArticlePrimaryExternalUrl,
  type ArticleLinkRecord,
} from '#lib/utils/article-links.ts';
import { MAX_HIGHLIGHT_CONTEXT_LENGTH } from '#lib/utils/article-highlights.ts';
import {
  FOOTNOTE_BACKLINK_TEXT_RE,
  FOOTNOTE_BACKREF_HREF_RE,
  type ScrollViewportLike,
} from '#lib/utils/reader-tts.ts';
import type { FootnotePopoverRectLike } from '#lib/client/reader-scroll.ts';

const INTERACTIVE_INPUT_SELECTOR =
  'input, textarea, select, option, button, [contenteditable="true"], [contenteditable=""], [data-selection-popover], [data-footnote-popover], [data-highlight-popover]';
const TTS_IGNORE_SELECTOR = '[data-tts-ignore]';
const HIGHLIGHT_SKIP_SELECTOR =
  'script, style, noscript, [data-tts-ignore], .reader-code-header';
const BLOCK_ELEMENT_TAGS = new Set([
  'address',
  'article',
  'aside',
  'blockquote',
  'dd',
  'details',
  'div',
  'dl',
  'dt',
  'figcaption',
  'figure',
  'footer',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'header',
  'hr',
  'li',
  'main',
  'nav',
  'ol',
  'p',
  'pre',
  'section',
  'table',
  'td',
  'th',
  'tr',
  'ul',
]);

export type SelectionRangeLike = {
  startContainer: Node;
  startOffset?: number;
  endContainer?: Node;
  endOffset?: number;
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
  quoteText: string;
  prefixText: string;
  suffixText: string;
  anchorRect: FootnotePopoverRectLike;
  startNode: Node;
  isInsideTtsIgnore: boolean;
};

export type BlockHighlightAnchor = {
  text: string;
  quoteText: string;
  prefixText: string;
  suffixText: string;
};

export interface HighlightAnchorTarget {
  id: string;
  quoteText: string;
  prefixText?: string | null;
  suffixText?: string | null;
  note?: string | null;
}

export interface HighlightTextSegment {
  node: Text;
  startOffset: number;
  endOffset: number;
}

export interface HighlightMatch {
  startIndex: number;
  endIndex: number;
  segments: HighlightTextSegment[];
}

export interface AppliedHighlightsResult {
  anchoredIds: string[];
  unanchoredIds: string[];
  documentOrderIds: string[];
}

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

  const quoteText = normalizeHighlightText(rawText);
  const { prefixText, suffixText } = extractSelectionAnchorContext(
    articlePanel,
    range,
    quoteText,
  );

  return {
    text: rawText.trim(),
    quoteText,
    prefixText,
    suffixText,
    anchorRect,
    startNode,
    isInsideTtsIgnore: isSelectionNodeInTtsIgnore(startNode, articlePanel),
  };
}

interface NormalizedTextPosition {
  node: Text | null;
  startOffset: number;
  endOffset: number;
}

interface NormalizedTextIndex {
  text: string;
  positions: NormalizedTextPosition[];
}

export function normalizeHighlightText(value: string): string {
  return value.replace(/\s+/gu, ' ').trim();
}

function nearestBlockAncestor(node: Node, root: Element): Element | null {
  let current = toNearestElement(node);
  while (current && current !== root) {
    if (BLOCK_ELEMENT_TAGS.has(current.tagName.toLowerCase())) {
      return current;
    }
    current = current.parentElement;
  }
  return root;
}

function collectHighlightableTextNodes(root: Element): Text[] {
  const doc = root.ownerDocument;
  const nodes: Text[] = [];

  if (doc && typeof doc.createTreeWalker === 'function') {
    const walker = doc.createTreeWalker(root, 4); // NodeFilter.SHOW_TEXT === 4
    let current = walker.nextNode();
    while (current) {
      if (
        current.nodeType === 3 &&
        !matchesSelectorWithinRoot(current, HIGHLIGHT_SKIP_SELECTOR, root)
      ) {
        nodes.push(current as Text);
      }
      current = walker.nextNode();
    }
    return nodes;
  }

  const walk = (node: Node) => {
    if (node.nodeType === 3) {
      if (!matchesSelectorWithinRoot(node, HIGHLIGHT_SKIP_SELECTOR, root)) {
        nodes.push(node as Text);
      }
      return;
    }
    if (
      node !== root &&
      isElementNode(node) &&
      typeof node.matches === 'function' &&
      node.matches(HIGHLIGHT_SKIP_SELECTOR)
    ) {
      return;
    }
    const children = node.childNodes;
    if (!children) return;
    for (let i = 0; i < children.length; i++) {
      const child = children[i];
      if (child) walk(child);
    }
  };

  walk(root);
  return nodes;
}

function buildNormalizedTextIndex(root: Element): NormalizedTextIndex {
  const textNodes = collectHighlightableTextNodes(root);
  const chars: string[] = [];
  const positions: NormalizedTextPosition[] = [];

  let pendingSpace: NormalizedTextPosition | null = null;
  let lastBlock: Element | null = null;

  for (const node of textNodes) {
    const data = node.data ?? node.nodeValue ?? '';
    if (!data) continue;

    const block = nearestBlockAncestor(node, root);
    if (
      lastBlock !== null &&
      block !== lastBlock &&
      chars.length > 0 &&
      !pendingSpace
    ) {
      pendingSpace = { node: null, startOffset: 0, endOffset: 0 };
    }
    lastBlock = block;

    for (let offset = 0; offset < data.length; offset++) {
      const ch = data[offset]!;
      if (/\s/u.test(ch)) {
        if (chars.length > 0 && !pendingSpace) {
          pendingSpace = {
            node,
            startOffset: offset,
            endOffset: offset + 1,
          };
        }
        continue;
      }

      if (pendingSpace) {
        chars.push(' ');
        positions.push(pendingSpace);
        pendingSpace = null;
      }
      chars.push(ch);
      positions.push({
        node,
        startOffset: offset,
        endOffset: offset + 1,
      });
    }
  }

  return {
    text: chars.join(''),
    positions,
  };
}

function resolveNormalizedStartIndex(
  index: NormalizedTextIndex,
  range: SelectionRangeLike,
): number {
  const container = range.startContainer;
  const offset = typeof range.startOffset === 'number' ? range.startOffset : 0;

  if (container.nodeType === 3) {
    for (let i = 0; i < index.positions.length; i++) {
      const pos = index.positions[i]!;
      if (pos.node === container && pos.startOffset >= offset) {
        return i;
      }
    }
  }

  const startNode = resolveSelectionRangeStartNode(range);
  for (let i = 0; i < index.positions.length; i++) {
    const pos = index.positions[i]!;
    if (!pos.node) continue;
    if (pos.node === startNode || isNodeInsideRoot(pos.node, startNode)) {
      return i;
    }
  }

  return -1;
}

function sliceAnchorContext(
  indexText: string,
  startIndex: number,
  quoteLength: number,
): { prefixText: string; suffixText: string } {
  const prefixStart = Math.max(0, startIndex - MAX_HIGHLIGHT_CONTEXT_LENGTH);
  const suffixEnd = Math.min(
    indexText.length,
    startIndex + quoteLength + MAX_HIGHLIGHT_CONTEXT_LENGTH,
  );
  return {
    prefixText: indexText.slice(prefixStart, startIndex),
    suffixText: indexText.slice(startIndex + quoteLength, suffixEnd),
  };
}

function extractSelectionAnchorContext(
  root: Element,
  range: SelectionRangeLike,
  quoteText: string,
): { prefixText: string; suffixText: string } {
  if (!quoteText) {
    return { prefixText: '', suffixText: '' };
  }

  try {
    const index = buildNormalizedTextIndex(root);
    if (!index.text) {
      return { prefixText: '', suffixText: '' };
    }

    const hintStart = resolveNormalizedStartIndex(index, range);
    let bestIdx = -1;
    let bestDistance = Number.POSITIVE_INFINITY;
    let searchFrom = 0;

    while (searchFrom <= index.text.length - quoteText.length) {
      const found = index.text.indexOf(quoteText, searchFrom);
      if (found === -1) break;
      if (hintStart < 0) {
        bestIdx = found;
        break;
      }
      const distance = Math.abs(found - hintStart);
      if (distance < bestDistance) {
        bestDistance = distance;
        bestIdx = found;
      }
      searchFrom = found + 1;
    }

    if (bestIdx < 0) {
      return { prefixText: '', suffixText: '' };
    }

    return sliceAnchorContext(index.text, bestIdx, quoteText.length);
  } catch {
    return { prefixText: '', suffixText: '' };
  }
}

export function extractBlockHighlightAnchor(
  root: Element | null | undefined,
  block: Element | null | undefined,
): BlockHighlightAnchor | null {
  if (!root || !block || !isNodeInsideRoot(block, root)) {
    return null;
  }

  try {
    const index = buildNormalizedTextIndex(root);
    if (!index.text || index.positions.length === 0) {
      return null;
    }

    let firstIdx = -1;
    let lastIdx = -1;
    for (let i = 0; i < index.positions.length; i++) {
      const pos = index.positions[i]!;
      if (!pos.node) continue;
      if (isNodeInsideRoot(pos.node, block)) {
        if (firstIdx === -1) {
          firstIdx = i;
        }
        lastIdx = i;
      }
    }

    if (firstIdx < 0 || lastIdx < firstIdx) {
      return null;
    }

    while (firstIdx <= lastIdx && index.text[firstIdx] === ' ') {
      firstIdx++;
    }
    while (lastIdx >= firstIdx && index.text[lastIdx] === ' ') {
      lastIdx--;
    }

    if (firstIdx > lastIdx) {
      return null;
    }

    const quoteText = index.text.slice(firstIdx, lastIdx + 1);
    if (!quoteText) {
      return null;
    }

    const { prefixText, suffixText } = sliceAnchorContext(
      index.text,
      firstIdx,
      quoteText.length,
    );

    return {
      text: quoteText,
      quoteText,
      prefixText,
      suffixText,
    };
  } catch {
    return null;
  }
}

const PARAGRAPH_FOCUS_SKIPPED_TAGS = new Set([
  'audio',
  'button',
  'canvas',
  'embed',
  'hr',
  'iframe',
  'img',
  'input',
  'math',
  'noscript',
  'object',
  'picture',
  'pre',
  'script',
  'select',
  'source',
  'style',
  'svg',
  'table',
  'template',
  'textarea',
  'video',
]);

function isFootnoteBacklinkElement(el: Element): boolean {
  if (el.tagName.toLowerCase() !== 'a') return false;
  if (
    el.hasAttribute('data-footnote-backref') ||
    el.getAttribute('role') === 'doc-backlink'
  ) {
    return true;
  }
  const href = el.getAttribute('href')?.trim() ?? '';
  const rawText = (el.textContent ?? '').replace(/\s+/g, '').trim();
  if (rawText && FOOTNOTE_BACKLINK_TEXT_RE.test(rawText)) {
    return true;
  }
  if (
    href &&
    FOOTNOTE_BACKREF_HREF_RE.test(href) &&
    (!rawText || FOOTNOTE_BACKLINK_TEXT_RE.test(rawText))
  ) {
    return true;
  }
  return false;
}

function isSkippedParagraphElement(el: Element): boolean {
  const tag = el.tagName.toLowerCase();
  if (PARAGRAPH_FOCUS_SKIPPED_TAGS.has(tag)) return true;
  if (el.hasAttribute('hidden') || el.hasAttribute('data-tts-ignore')) {
    return true;
  }
  if (el.getAttribute('aria-hidden') === 'true') {
    return true;
  }
  if (typeof el.matches === 'function' && el.matches('.reader-code-header')) {
    return true;
  }
  const style = (el as HTMLElement).style;
  if (style && (style.display === 'none' || style.visibility === 'hidden')) {
    return true;
  }
  if (isFootnoteBacklinkElement(el)) {
    return true;
  }
  return false;
}

function hasReadableInlineText(node: Node): boolean {
  if (node.nodeType === 3) {
    return Boolean((node.nodeValue ?? '').trim());
  }
  if (!isElementNode(node) || isSkippedParagraphElement(node)) {
    return false;
  }
  for (const child of Array.from(node.childNodes)) {
    if (hasReadableInlineText(child)) {
      return true;
    }
  }
  return false;
}

export function extractReadableParagraphBlocks(
  contentRoot: Element | null | undefined,
): HTMLElement[] {
  if (!contentRoot) {
    return [];
  }

  const blocks: HTMLElement[] = [];
  const seen = new Set<HTMLElement>();

  const walkContainer = (
    parent: Element,
    fallbackElement: HTMLElement | null,
  ) => {
    let inlineRun: ChildNode[] = [];

    const flushInlineRun = () => {
      if (inlineRun.length === 0) return;
      const runNodes = inlineRun;
      inlineRun = [];
      if (!runNodes.some((node) => hasReadableInlineText(node))) {
        return;
      }

      let targetEl = fallbackElement;
      if (!targetEl || targetEl === contentRoot) {
        // Bare root text has no element to mark, so only use an element that
        // holds the whole run; a lone link or <br> is not the paragraph.
        const readable = runNodes.filter(hasReadableInlineText);
        const only = readable.length === 1 ? readable[0] : null;
        targetEl = only && isElementNode(only) ? (only as HTMLElement) : null;
      }

      if (targetEl && targetEl !== contentRoot && !seen.has(targetEl)) {
        seen.add(targetEl);
        blocks.push(targetEl);
      }
    };

    for (const child of Array.from(parent.childNodes)) {
      if (isElementNode(child)) {
        if (isSkippedParagraphElement(child)) {
          const skippedTag = child.tagName.toLowerCase();
          if (
            skippedTag === 'pre' ||
            skippedTag === 'table' ||
            skippedTag === 'hr' ||
            BLOCK_ELEMENT_TAGS.has(skippedTag)
          ) {
            flushInlineRun();
          }
          continue;
        }

        const tag = child.tagName.toLowerCase();
        if (BLOCK_ELEMENT_TAGS.has(tag) || tag === 'summary') {
          flushInlineRun();
          walkContainer(child, child as HTMLElement);
          continue;
        }
      }

      inlineRun.push(child);
    }

    flushInlineRun();
  };

  walkContainer(contentRoot, null);
  return blocks;
}

export function findFirstVisibleParagraphIndex(
  blocks: readonly HTMLElement[],
  scrollContainer?: ScrollViewportLike | null,
): number {
  if (blocks.length === 0) return -1;
  if (
    !scrollContainer ||
    typeof scrollContainer.getBoundingClientRect !== 'function'
  ) {
    return 0;
  }

  const containerRect = scrollContainer.getBoundingClientRect();
  const viewportTop = containerRect.top;
  const viewportHeight =
    containerRect.height || scrollContainer.clientHeight || 0;
  if (viewportHeight <= 0) {
    return 0;
  }
  const viewportBottom = containerRect.bottom ?? viewportTop + viewportHeight;
  const topReadingMargin = Math.min(40, Math.round(viewportHeight * 0.1));
  const readingTop = viewportTop + topReadingMargin;

  let nearestIndex = -1;
  let nearestDistance = Number.POSITIVE_INFINITY;

  for (let i = 0; i < blocks.length; i++) {
    const el = blocks[i];
    if (!el || typeof el.getBoundingClientRect !== 'function') continue;
    const rect = el.getBoundingClientRect();
    if (rect.height <= 0 && rect.width <= 0) continue;

    if (rect.bottom > readingTop && rect.top < viewportBottom) {
      return i;
    }

    const distance = Math.abs(rect.top - readingTop);
    if (distance < nearestDistance) {
      nearestDistance = distance;
      nearestIndex = i;
    }
  }

  return nearestIndex >= 0 ? nearestIndex : 0;
}

function scoreContextMatch(
  fullText: string,
  matchStart: number,
  matchLength: number,
  prefix: string,
  suffix: string,
): number {
  let score = 0;

  if (prefix) {
    const actualPrefix = fullText.slice(
      Math.max(0, matchStart - prefix.length),
      matchStart,
    );
    let prefixMatched = 0;
    for (let i = 1; i <= actualPrefix.length && i <= prefix.length; i++) {
      if (actualPrefix[actualPrefix.length - i] === prefix[prefix.length - i]) {
        prefixMatched++;
      } else {
        break;
      }
    }
    score += prefixMatched;
    if (prefixMatched === prefix.length) {
      score += 16;
    }
  }

  if (suffix) {
    const matchEnd = matchStart + matchLength;
    const actualSuffix = fullText.slice(matchEnd, matchEnd + suffix.length);
    let suffixMatched = 0;
    for (let i = 0; i < actualSuffix.length && i < suffix.length; i++) {
      if (actualSuffix[i] === suffix[i]) {
        suffixMatched++;
      } else {
        break;
      }
    }
    score += suffixMatched;
    if (suffixMatched === suffix.length) {
      score += 16;
    }
  }

  return score;
}

function collectSegmentsForMatch(
  index: NormalizedTextIndex,
  startIndex: number,
  endIndex: number,
): HighlightTextSegment[] {
  const segments: HighlightTextSegment[] = [];
  for (let i = startIndex; i < endIndex; i++) {
    const pos = index.positions[i];
    if (!pos || !pos.node) continue;
    const prev = segments[segments.length - 1];
    if (prev && prev.node === pos.node && prev.endOffset === pos.startOffset) {
      prev.endOffset = pos.endOffset;
    } else if (
      prev &&
      prev.node === pos.node &&
      pos.startOffset >= prev.startOffset
    ) {
      prev.endOffset = Math.max(prev.endOffset, pos.endOffset);
    } else {
      segments.push({
        node: pos.node,
        startOffset: pos.startOffset,
        endOffset: pos.endOffset,
      });
    }
  }
  return segments;
}

function findHighlightMatchInIndex(
  index: NormalizedTextIndex,
  anchor: Pick<
    HighlightAnchorTarget,
    'quoteText' | 'prefixText' | 'suffixText'
  >,
): HighlightMatch | null {
  const quote = normalizeHighlightText(anchor.quoteText ?? '');
  if (!quote || !index.text) {
    return null;
  }

  const prefix = (anchor.prefixText ?? '').replace(/\s+/gu, ' ');
  const suffix = (anchor.suffixText ?? '').replace(/\s+/gu, ' ');

  const candidates: number[] = [];
  let searchFrom = 0;
  while (searchFrom <= index.text.length - quote.length) {
    const found = index.text.indexOf(quote, searchFrom);
    if (found === -1) break;
    candidates.push(found);
    searchFrom = found + 1;
  }

  if (candidates.length === 0) {
    return null;
  }

  let bestStart = candidates[0]!;
  if (candidates.length > 1) {
    let bestScore = -1;
    for (const candidate of candidates) {
      const score = scoreContextMatch(
        index.text,
        candidate,
        quote.length,
        prefix,
        suffix,
      );
      if (score > bestScore) {
        bestScore = score;
        bestStart = candidate;
      }
    }
  }

  const endIndex = bestStart + quote.length;
  const segments = collectSegmentsForMatch(index, bestStart, endIndex);
  if (segments.length === 0) {
    return null;
  }

  return {
    startIndex: bestStart,
    endIndex,
    segments,
  };
}

export function findHighlightMatch(
  root: Element | null | undefined,
  anchor: Pick<
    HighlightAnchorTarget,
    'quoteText' | 'prefixText' | 'suffixText'
  >,
): HighlightMatch | null {
  if (!root) return null;
  const index = buildNormalizedTextIndex(root);
  return findHighlightMatchInIndex(index, anchor);
}

export function clearArticleHighlights(root: Element | null | undefined): void {
  if (!root || typeof root.querySelectorAll !== 'function') return;
  const marks = Array.from(root.querySelectorAll('mark[data-highlight-id]'));
  const touchedParents = new Set<Node>();

  for (const mark of marks) {
    const parent = mark.parentNode;
    if (!parent) continue;
    while (mark.firstChild) {
      parent.insertBefore(mark.firstChild, mark);
    }
    parent.removeChild(mark);
    touchedParents.add(parent);
  }

  for (const parent of touchedParents) {
    if (typeof parent.normalize === 'function') {
      parent.normalize();
    }
  }
}

function splitTextNodeAt(node: Text, offset: number): Text {
  if (typeof node.splitText === 'function') {
    return node.splitText(offset);
  }
  const doc = node.ownerDocument;
  const text = node.data ?? node.nodeValue ?? '';
  const tail = doc.createTextNode(text.slice(offset));
  node.data = text.slice(0, offset);
  if (node.parentNode) {
    node.parentNode.insertBefore(tail, node.nextSibling);
  }
  return tail;
}

function wrapSegmentInMark(
  segment: HighlightTextSegment,
  highlight: HighlightAnchorTarget,
): void {
  const { node, startOffset, endOffset } = segment;
  const parent = node.parentNode;
  const doc = node.ownerDocument;
  if (!parent || !doc) return;

  const data = node.data ?? node.nodeValue ?? '';
  if (
    startOffset < 0 ||
    endOffset <= startOffset ||
    startOffset >= data.length
  ) {
    return;
  }

  const clampedEnd = Math.min(endOffset, data.length);
  if (clampedEnd < data.length) {
    splitTextNodeAt(node, clampedEnd);
  }

  const targetNode =
    startOffset > 0 ? splitTextNodeAt(node, startOffset) : node;

  const mark = doc.createElement('mark');
  mark.className = 'reader-highlight';
  mark.setAttribute('data-highlight-id', highlight.id);
  const hasNote = Boolean((highlight.note ?? '').trim());
  mark.setAttribute('data-highlight-has-note', hasNote ? 'true' : 'false');
  mark.setAttribute('tabindex', '0');

  parent.insertBefore(mark, targetNode);
  mark.appendChild(targetNode);
}

export function applyArticleHighlights(
  root: Element | null | undefined,
  highlights: readonly HighlightAnchorTarget[],
): AppliedHighlightsResult {
  if (!root) {
    return {
      anchoredIds: [],
      unanchoredIds: highlights.map((item) => item.id),
      documentOrderIds: highlights.map((item) => item.id),
    };
  }

  clearArticleHighlights(root);

  if (highlights.length === 0) {
    return {
      anchoredIds: [],
      unanchoredIds: [],
      documentOrderIds: [],
    };
  }

  const index = buildNormalizedTextIndex(root);
  const matched: Array<{
    highlight: HighlightAnchorTarget;
    match: HighlightMatch;
  }> = [];
  const unanchoredIds: string[] = [];

  for (const highlight of highlights) {
    const match = findHighlightMatchInIndex(index, highlight);
    if (match) {
      matched.push({ highlight, match });
    } else {
      unanchoredIds.push(highlight.id);
    }
  }

  // Sort matched highlights in document order for export and deterministic layout.
  matched.sort((a, b) => a.match.startIndex - b.match.startIndex);
  const documentOrderIds = [
    ...matched.map((item) => item.highlight.id),
    ...unanchoredIds,
  ];

  // Wrap non-overlapping ranges from end to start so text node splits never
  // invalidate earlier offsets in the same Text node.
  const nonOverlapping: typeof matched = [];
  let lastEnd = -1;
  for (const item of matched) {
    if (item.match.startIndex < lastEnd) {
      // Overlapping highlight: keep it in unanchoredIds so the user can still
      // inspect/edit/delete it without corrupting DOM mark nesting.
      unanchoredIds.push(item.highlight.id);
      continue;
    }
    nonOverlapping.push(item);
    lastEnd = item.match.endIndex;
  }

  const anchoredIds = nonOverlapping.map((item) => item.highlight.id);

  for (let i = nonOverlapping.length - 1; i >= 0; i--) {
    const { highlight, match } = nonOverlapping[i]!;
    for (let j = match.segments.length - 1; j >= 0; j--) {
      wrapSegmentInMark(match.segments[j]!, highlight);
    }
  }

  return {
    anchoredIds,
    unanchoredIds,
    documentOrderIds,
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
