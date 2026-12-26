import {
  extractPhraseWords,
  extractPositiveHighlightTerms,
  foldSearchDiacritics,
} from '#lib/search-query.ts';

const SKIP_HIGHLIGHT_TAGS = new Set([
  'code',
  'pre',
  'script',
  'style',
  'textarea',
  'noscript',
  'svg',
  'math',
  'kbd',
  'samp',
  'button',
  'mark',
]);

export const READER_HIGHLIGHT_ATTR = 'data-reader-highlight';
export const READER_HIGHLIGHT_ACTIVE_ATTR = 'data-reader-highlight-active';

export type DomSearchHighlightResult = {
  cleanup: () => void;
  matches: HTMLElement[];
  count: number;
};

export function extractQueryFromStreamOrigin(
  origin: string | null | undefined,
): string {
  const trimmed = origin?.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed, 'http://feed-me-maybe.local');
    if (parsed.pathname !== '/search') return '';
    return (
      parsed.searchParams.get('q') ||
      parsed.searchParams.get('query') ||
      ''
    ).trim();
  } catch {
    return '';
  }
}

export function getReaderHighlightTermsFromOrigin(
  origin: string | null | undefined,
): string[] {
  const rawQuery = extractQueryFromStreamOrigin(origin);
  if (!rawQuery) return [];
  return extractPositiveHighlightTerms(rawQuery);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildFoldedStringWithMap(source: string): {
  folded: string;
  startOffsets: number[];
  endOffsets: number[];
} {
  let folded = '';
  const startOffsets: number[] = [];
  const endOffsets: number[] = [];

  let i = 0;
  while (i < source.length) {
    const cp = source.codePointAt(i)!;
    const charLen = cp > 0xffff ? 2 : 1;
    const rawChar = source.slice(i, i + charLen);
    const clean = foldSearchDiacritics(rawChar);
    for (let k = 0; k < clean.length; k += 1) {
      folded += clean[k];
      startOffsets.push(i);
      endOffsets.push(i + charLen);
    }
    i += charLen;
  }

  return { folded, startOffsets, endOffsets };
}

function buildPhraseRegex(terms: readonly string[]): RegExp | null {
  const normalizedPhrases = terms
    .map((term) =>
      extractPhraseWords(term)
        .map((word) => foldSearchDiacritics(word))
        .filter(Boolean),
    )
    .filter((words) => words.length > 0);

  if (normalizedPhrases.length === 0) return null;

  // Match longer phrases first so `"quantum computing"` highlights as one span before `"quantum"`.
  normalizedPhrases.sort(
    (left, right) => right.join(' ').length - left.join(' ').length,
  );

  const uniquePatterns: string[] = [];
  const seen = new Set<string>();
  for (const words of normalizedPhrases) {
    const pattern = words.map(escapeRegExp).join('[^\\p{L}\\p{N}]+');
    if (!seen.has(pattern)) {
      seen.add(pattern);
      uniquePatterns.push(pattern);
    }
  }

  return new RegExp(
    `(?<![\\p{L}\\p{N}])(?:${uniquePatterns.join('|')})(?![\\p{L}\\p{N}])`,
    'giu',
  );
}

function collectEligibleTextNodes(root: ParentNode): Text[] {
  const collected: Text[] = [];

  const visit = (node: Node) => {
    if (node.nodeType === 3) {
      if (node.nodeValue && node.nodeValue.trim().length > 0) {
        collected.push(node as Text);
      }
      return;
    }
    if (node.nodeType !== 1 && node.nodeType !== 11) {
      return;
    }
    if (node.nodeType === 1) {
      const el = node as Element;
      const tag = el.tagName.toLowerCase();
      if (
        SKIP_HIGHLIGHT_TAGS.has(tag) ||
        el.hasAttribute(READER_HIGHLIGHT_ATTR)
      ) {
        return;
      }
    }
    const children = node.childNodes;
    for (let idx = 0; idx < children.length; idx += 1) {
      visit(children[idx]);
    }
  };

  const rootChildren = root.childNodes;
  for (let idx = 0; idx < rootChildren.length; idx += 1) {
    visit(rootChildren[idx]);
  }
  return collected;
}

function resolveOwnerDocument(root: ParentNode): Document | null {
  const node = root as Node;
  if (node.nodeType === 9) {
    return node as Document;
  }
  return node.ownerDocument ?? null;
}

export function clearDomSearchHighlights(
  root: ParentNode | null | undefined,
): void {
  if (!root || typeof root.querySelectorAll !== 'function') return;
  const doc = resolveOwnerDocument(root);
  if (!doc) return;

  const marks = Array.from(
    root.querySelectorAll(`mark[${READER_HIGHLIGHT_ATTR}]`),
  );
  const touchedParents = new Set<Node>();
  for (const mark of marks) {
    const parent = mark.parentNode;
    if (!parent) continue;
    parent.replaceChild(doc.createTextNode(mark.textContent ?? ''), mark);
    touchedParents.add(parent);
  }
  for (const parent of touchedParents) {
    parent.normalize?.();
  }
}

export function setActiveDomSearchHighlight(
  matches: readonly HTMLElement[],
  activeIndex: number,
): HTMLElement | null {
  let activeMatch: HTMLElement | null = null;
  for (let idx = 0; idx < matches.length; idx += 1) {
    const match = matches[idx];
    if (idx === activeIndex) {
      match.setAttribute(READER_HIGHLIGHT_ACTIVE_ATTR, 'true');
      activeMatch = match;
    } else {
      match.removeAttribute(READER_HIGHLIGHT_ACTIVE_ATTR);
    }
  }
  return activeMatch;
}

export function applyDomSearchHighlightsWithMatches(
  root: ParentNode | null | undefined,
  terms: readonly string[],
): DomSearchHighlightResult {
  if (!root) return { cleanup: () => {}, matches: [], count: 0 };
  clearDomSearchHighlights(root);

  const regex = buildPhraseRegex(terms);
  if (!regex) return { cleanup: () => {}, matches: [], count: 0 };

  const doc = resolveOwnerDocument(root);
  if (!doc) return { cleanup: () => {}, matches: [], count: 0 };

  const matches: HTMLElement[] = [];
  const textNodes = collectEligibleTextNodes(root);
  for (const textNode of textNodes) {
    const rawText = textNode.nodeValue ?? '';
    if (!rawText) continue;
    const parent = textNode.parentNode;
    if (!parent) continue;

    const { folded, startOffsets, endOffsets } =
      buildFoldedStringWithMap(rawText);
    if (!folded) continue;

    regex.lastIndex = 0;
    const ranges: Array<{ start: number; end: number }> = [];
    let match: RegExpExecArray | null;
    while ((match = regex.exec(folded)) !== null) {
      if (match[0].length === 0) {
        regex.lastIndex += 1;
        continue;
      }
      const foldedStart = match.index;
      const foldedEnd = match.index + match[0].length - 1;
      const origStart = startOffsets[foldedStart];
      const origEnd = endOffsets[foldedEnd];
      if (
        origStart !== undefined &&
        origEnd !== undefined &&
        origEnd > origStart
      ) {
        ranges.push({ start: origStart, end: origEnd });
      }
    }

    if (ranges.length === 0) continue;

    const fragment = doc.createDocumentFragment();
    let cursor = 0;
    for (const range of ranges) {
      if (range.start < cursor) continue;
      if (range.start > cursor) {
        fragment.appendChild(
          doc.createTextNode(rawText.slice(cursor, range.start)),
        );
      }
      const mark = doc.createElement('mark');
      mark.setAttribute(READER_HIGHLIGHT_ATTR, 'true');
      mark.appendChild(
        doc.createTextNode(rawText.slice(range.start, range.end)),
      );
      fragment.appendChild(mark);
      matches.push(mark);
      cursor = range.end;
    }
    if (cursor < rawText.length) {
      fragment.appendChild(doc.createTextNode(rawText.slice(cursor)));
    }
    parent.replaceChild(fragment, textNode);
  }

  return {
    cleanup: () => {
      clearDomSearchHighlights(root);
    },
    matches,
    count: matches.length,
  };
}

export function applyDomSearchHighlights(
  root: ParentNode | null | undefined,
  terms: readonly string[],
): () => void {
  return applyDomSearchHighlightsWithMatches(root, terms).cleanup;
}
