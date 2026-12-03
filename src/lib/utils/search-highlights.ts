import { extractHighlightTerms } from '#lib/search-query.ts';

const SKIPPED_HIGHLIGHT_PARENTS = new Set([
  'SCRIPT',
  'STYLE',
  'NOSCRIPT',
  'TEXTAREA',
  'PRE',
  'CODE',
  'KBD',
  'SAMP',
  'MARK',
  'BUTTON',
  'SELECT',
  'OPTION',
]);

const MAX_HIGHLIGHT_MARKS = 200;

function escapeRegexChar(char: string): string {
  return char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildSearchTermPattern(rawTerm: string, isPhrase: boolean): string {
  const normalized = rawTerm.trim();
  if (!normalized) return '';
  const escaped = Array.from(normalized)
    .map((char) => (/\s/.test(char) ? '\\s+' : escapeRegexChar(char)))
    .join('');

  if (isPhrase) {
    const startsWord = /[\p{L}\p{N}]/u.test(normalized[0] || '');
    const endsWord = /[\p{L}\p{N}]/u.test(
      normalized[normalized.length - 1] || '',
    );
    const prefix = startsWord ? '(?<![\\p{L}\\p{N}])' : '';
    const suffix = endsWord ? '(?![\\p{L}\\p{N}])' : '';
    return `${prefix}${escaped}${suffix}`;
  }

  // FTS5 tokens match word prefixes (e.g. `quant` matches `quantum`).
  const startsWord = /[\p{L}\p{N}]/u.test(normalized[0] || '');
  const prefix = startsWord ? '(?<![\\p{L}\\p{N}])' : '';
  const suffix =
    normalized.length >= 3
      ? '[\\p{L}\\p{N}_-]{0,24}'
      : /[\p{L}\p{N}]/u.test(normalized[normalized.length - 1] || '')
        ? '(?![\\p{L}\\p{N}])'
        : '';
  return `${prefix}${escaped}${suffix}`;
}

export function extractReaderHighlightQuery(
  streamOrigin: string | null | undefined,
): string {
  if (!streamOrigin || !streamOrigin.startsWith('/search')) return '';
  try {
    const parsed = new URL(streamOrigin, 'http://feed-me-maybe.local');
    if (parsed.pathname !== '/search') return '';
    return (parsed.searchParams.get('q') || '').trim();
  } catch {
    return '';
  }
}

export function buildReaderHighlightRegex(
  rawQuery: string,
  target: 'title' | 'author' | 'body',
): RegExp | null {
  const extracted = extractHighlightTerms(rawQuery);
  const candidates =
    target === 'title'
      ? extracted.title
      : target === 'author'
        ? extracted.author
        : extracted.body;
  if (candidates.length === 0) return null;

  const patterns = candidates
    .map((term) => buildSearchTermPattern(term, /\s/.test(term)))
    .filter(Boolean);
  if (patterns.length === 0) return null;

  try {
    return new RegExp(`(${patterns.join('|')})`, 'giu');
  } catch {
    return null;
  }
}

export function clearReaderSearchHighlights(
  root: HTMLElement | null | undefined,
): void {
  if (!root) return;
  const marks = root.querySelectorAll('mark[data-reader-highlight="true"]');
  if (marks.length === 0) return;

  const parents = new Set<Node>();
  for (const mark of marks) {
    const parent = mark.parentNode;
    if (parent) parents.add(parent);
    mark.replaceWith(...mark.childNodes);
  }
  for (const parent of parents) {
    parent.normalize();
  }
}

function shouldSkipTextNode(node: Text, root: HTMLElement): boolean {
  let parent: Node | null = node.parentNode;
  while (parent && parent !== root) {
    if (parent instanceof Element) {
      if (SKIPPED_HIGHLIGHT_PARENTS.has(parent.tagName)) return true;
      if (parent.hasAttribute('data-no-reader-highlight')) return true;
    }
    parent = parent.parentNode;
  }
  return false;
}

export function applyReaderSearchHighlights(
  root: HTMLElement | null | undefined,
  regex: RegExp | null,
): number {
  if (!root) return 0;
  clearReaderSearchHighlights(root);
  if (!regex) return 0;

  const doc = root.ownerDocument;
  const walker = doc.createTreeWalker(root, 4); // NodeFilter.SHOW_TEXT
  const textNodes: Text[] = [];
  let current = walker.nextNode();
  while (current) {
    const textNode = current as Text;
    if (
      textNode.nodeValue &&
      textNode.nodeValue.trim().length > 0 &&
      !shouldSkipTextNode(textNode, root)
    ) {
      textNodes.push(textNode);
    }
    current = walker.nextNode();
  }

  let totalMarks = 0;
  for (const textNode of textNodes) {
    if (totalMarks >= MAX_HIGHLIGHT_MARKS) break;
    const content = textNode.nodeValue || '';
    regex.lastIndex = 0;
    let match = regex.exec(content);
    if (!match) continue;

    const fragment = doc.createDocumentFragment();
    let lastIndex = 0;
    while (match && totalMarks < MAX_HIGHLIGHT_MARKS) {
      const matchText = match[0];
      if (!matchText) {
        regex.lastIndex += 1;
        match = regex.exec(content);
        continue;
      }
      const start = match.index;
      if (start > lastIndex) {
        fragment.append(doc.createTextNode(content.slice(lastIndex, start)));
      }
      const mark = doc.createElement('mark');
      mark.setAttribute('data-reader-highlight', 'true');
      mark.className = 'reader-search-highlight';
      mark.textContent = matchText;
      fragment.append(mark);
      totalMarks += 1;
      lastIndex = start + matchText.length;
      match = regex.exec(content);
    }

    if (lastIndex < content.length) {
      fragment.append(doc.createTextNode(content.slice(lastIndex)));
    }
    textNode.replaceWith(fragment);
  }

  return totalMarks;
}
