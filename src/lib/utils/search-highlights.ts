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
export const KEYWORD_SPOTLIGHT_ATTR = 'data-keyword-spotlight';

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
        el.hasAttribute(READER_HIGHLIGHT_ATTR) ||
        el.hasAttribute(KEYWORD_SPOTLIGHT_ATTR)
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

function clearDomHighlightsByAttribute(
  root: ParentNode | null | undefined,
  attributeName: string,
): void {
  if (!root || typeof root.querySelectorAll !== 'function') return;
  const doc = resolveOwnerDocument(root);
  if (!doc) return;

  const marks = Array.from(root.querySelectorAll(`mark[${attributeName}]`));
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

export function clearDomSearchHighlights(
  root: ParentNode | null | undefined,
): void {
  clearDomHighlightsByAttribute(root, READER_HIGHLIGHT_ATTR);
}

export function clearDomKeywordSpotlights(
  root: ParentNode | null | undefined,
): void {
  clearDomHighlightsByAttribute(root, KEYWORD_SPOTLIGHT_ATTR);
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

function findFoldedMatchRanges(
  rawText: string,
  regex: RegExp,
): Array<{ start: number; end: number }> {
  const { folded, startOffsets, endOffsets } =
    buildFoldedStringWithMap(rawText);
  if (!folded) return [];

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
  return ranges;
}

function applyDomHighlightsByAttribute(
  root: ParentNode | null | undefined,
  terms: readonly string[],
  attributeName: string,
): DomSearchHighlightResult {
  if (!root) return { cleanup: () => {}, matches: [], count: 0 };
  clearDomHighlightsByAttribute(root, attributeName);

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

    const ranges = findFoldedMatchRanges(rawText, regex);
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
      mark.setAttribute(attributeName, 'true');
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
      clearDomHighlightsByAttribute(root, attributeName);
    },
    matches,
    count: matches.length,
  };
}

export function applyDomSearchHighlightsWithMatches(
  root: ParentNode | null | undefined,
  terms: readonly string[],
): DomSearchHighlightResult {
  return applyDomHighlightsByAttribute(root, terms, READER_HIGHLIGHT_ATTR);
}

export function applyDomSearchHighlights(
  root: ParentNode | null | undefined,
  terms: readonly string[],
): () => void {
  return applyDomSearchHighlightsWithMatches(root, terms).cleanup;
}

export function applyDomKeywordSpotlights(
  root: ParentNode | null | undefined,
  terms: readonly string[],
): () => void {
  return applyDomHighlightsByAttribute(root, terms, KEYWORD_SPOTLIGHT_ATTR)
    .cleanup;
}

function escapeHtmlText(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function highlightTextSegmentWithRegex(rawText: string, regex: RegExp): string {
  const ranges = findFoldedMatchRanges(rawText, regex);
  if (ranges.length === 0) return escapeHtmlText(rawText);

  let html = '';
  let cursor = 0;
  for (const range of ranges) {
    if (range.start < cursor) continue;
    if (range.start > cursor) {
      html += escapeHtmlText(rawText.slice(cursor, range.start));
    }
    html += `<mark ${KEYWORD_SPOTLIGHT_ATTR}="true">${escapeHtmlText(
      rawText.slice(range.start, range.end),
    )}</mark>`;
    cursor = range.end;
  }
  if (cursor < rawText.length) {
    html += escapeHtmlText(rawText.slice(cursor));
  }
  return html;
}

export function highlightKeywordSpotlightsInText(
  text: string,
  terms: readonly string[],
): string {
  if (!text) return '';
  const regex = buildPhraseRegex(terms);
  if (!regex) return escapeHtmlText(text);
  return highlightTextSegmentWithRegex(text, regex);
}

const DECODABLE_HTML_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: '\u00a0',
  ndash: '\u2013',
  mdash: '\u2014',
  lsquo: '\u2018',
  rsquo: '\u2019',
  ldquo: '\u201c',
  rdquo: '\u201d',
  hellip: '\u2026',
};

function decodeKnownHtmlEntities(value: string): string {
  return value.replace(
    /&(?:#(\d+)|#x([0-9a-fA-F]+)|([a-zA-Z]+));/g,
    (
      full,
      dec: string | undefined,
      hex: string | undefined,
      named: string | undefined,
    ) => {
      if (dec !== undefined) {
        const codePoint = Number.parseInt(dec, 10);
        if (
          Number.isFinite(codePoint) &&
          codePoint > 0 &&
          codePoint <= 0x10ffff
        ) {
          return String.fromCodePoint(codePoint);
        }
        return full;
      }
      if (hex !== undefined) {
        const codePoint = Number.parseInt(hex, 16);
        if (
          Number.isFinite(codePoint) &&
          codePoint > 0 &&
          codePoint <= 0x10ffff
        ) {
          return String.fromCodePoint(codePoint);
        }
        return full;
      }
      if (named !== undefined) {
        const mapped = DECODABLE_HTML_ENTITIES[named.toLowerCase()];
        if (mapped !== undefined) return mapped;
      }
      return full;
    },
  );
}

function highlightHtmlTextChunk(chunk: string, regex: RegExp): string {
  if (!chunk || chunk.trim().length === 0) return chunk;
  const parts = chunk.split(/(&[a-zA-Z][a-zA-Z0-9]+;)/g);
  let out = '';
  for (let idx = 0; idx < parts.length; idx += 1) {
    const part = parts[idx];
    if (!part) continue;
    if (idx % 2 === 1) {
      const entityName = part.slice(1, -1).toLowerCase();
      if (!(entityName in DECODABLE_HTML_ENTITIES)) {
        out += part;
        continue;
      }
    }
    const decoded = decodeKnownHtmlEntities(part);
    out += highlightTextSegmentWithRegex(decoded, regex);
  }
  return out;
}

export function highlightKeywordSpotlightsInHtml(
  html: string,
  terms: readonly string[],
): string {
  if (!html) return '';
  const regex = buildPhraseRegex(terms);
  if (!regex) return html;

  const tokenRe = /(<\/?[a-zA-Z][^>]*>|<!--[\s\S]*?-->)/g;
  let result = '';
  let lastIndex = 0;
  let skipDepth = 0;
  let match: RegExpExecArray | null;

  while ((match = tokenRe.exec(html)) !== null) {
    const textChunk = html.slice(lastIndex, match.index);
    if (textChunk) {
      result +=
        skipDepth > 0 ? textChunk : highlightHtmlTextChunk(textChunk, regex);
    }

    const token = match[0];
    result += token;
    lastIndex = match.index + token.length;

    if (token.startsWith('<!--')) continue;
    const tagMatch = /^<(\/)?([a-zA-Z][a-zA-Z0-9:-]*)/.exec(token);
    if (!tagMatch) continue;
    const isClosing = Boolean(tagMatch[1]);
    const tagName = tagMatch[2].toLowerCase();
    const isSelfClosing = token.endsWith('/>');
    if (SKIP_HIGHLIGHT_TAGS.has(tagName) && !isSelfClosing) {
      if (isClosing) {
        skipDepth = Math.max(0, skipDepth - 1);
      } else {
        skipDepth += 1;
      }
    }
  }

  if (lastIndex < html.length) {
    const tail = html.slice(lastIndex);
    result += skipDepth > 0 ? tail : highlightHtmlTextChunk(tail, regex);
  }

  return result;
}
