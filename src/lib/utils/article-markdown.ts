import { extractCodeLanguage } from '#lib/utils/format.ts';
import {
  escapeMarkdownPlainText,
  type ArticleMarkdownHighlight,
} from '#lib/utils/article-highlights.ts';
import { stripTrackingParamsFromUrl } from '#lib/utils/tracking-url.ts';

export type { ArticleMarkdownHighlight };

const ELEMENT_NODE = 1;
const TEXT_NODE = 3;

export type ArticleMarkdownContentSource =
  'feed' | 'full' | 'archive' | 'summary';

export interface ArticleMarkdownInput {
  html?: string | null;
  title?: string | null;
  feedTitle?: string | null;
  author?: string | null;
  publishedAt?: number | string | Date | null;
  canonicalUrl?: string | null;
  contentSource?: ArticleMarkdownContentSource | null;
  note?: string | null;
  highlights?: readonly ArticleMarkdownHighlight[] | null;
}

export interface ArticleMarkdownOptions {
  parseHtml?: (html: string) => Document;
}

interface SerializeContext {
  inTableCell: boolean;
}

const DEFAULT_CONTEXT: SerializeContext = {
  inTableCell: false,
};

const BLOCK_TAGS = new Set<string>([
  'blockquote',
  'details',
  'div',
  'dl',
  'figcaption',
  'figure',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'hr',
  'ol',
  'p',
  'pre',
  'table',
  'ul',
]);

const IGNORED_TAGS = new Set<string>([
  'col',
  'colgroup',
  'noscript',
  'script',
  'source',
  'style',
  'template',
]);

function collapseWhitespace(value: string): string {
  return value.replace(/[\t\n\f\r ]+/g, ' ');
}

function normalizeInlineText(value: string): string {
  return collapseWhitespace(value).trim();
}

function formatPublishedDate(
  value: number | string | Date | null | undefined,
): string {
  if (value === null || value === undefined) return '';
  if (value instanceof Date) {
    return Number.isNaN(value.getTime())
      ? ''
      : value.toISOString().slice(0, 10);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return '';
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? '' : date.toISOString().slice(0, 10);
  }
  const trimmed = value.trim();
  if (!trimmed) return '';
  const parsed = new Date(trimmed);
  if (!Number.isNaN(parsed.getTime())) {
    return parsed.toISOString().slice(0, 10);
  }
  return trimmed;
}

function formatMarkdownDestination(url: string): string {
  const trimmed = url.trim();
  if (!trimmed) return '';
  if (/[\s()<>]/.test(trimmed)) {
    return `<${trimmed.replace(/[<>]/g, (ch) => encodeURIComponent(ch))}>`;
  }
  return trimmed;
}

function escapeLinkLabel(text: string): string {
  return text.replace(/([[\]])/g, '\\$1');
}

function escapeTableCell(text: string): string {
  return text.replace(/\|/g, '\\|').trim();
}

function wrapInlineDelimiter(raw: string, delimiter: string): string {
  if (!raw.trim()) return '';
  const leadingMatch = /^\s+/.exec(raw);
  const trailingMatch = /\s+$/.exec(raw);
  const leading = leadingMatch ? ' ' : '';
  const trailing = trailingMatch ? ' ' : '';
  const inner = raw.trim();
  return `${leading}${delimiter}${inner}${delimiter}${trailing}`;
}

function formatInlineCode(text: string): string {
  const normalized = text.replace(/\r\n?/g, '\n').replace(/\n+/g, ' ');
  if (!normalized) return '';
  let maxRun = 0;
  for (const match of normalized.matchAll(/`+/g)) {
    if (match[0].length > maxRun) {
      maxRun = match[0].length;
    }
  }
  const fence = '`'.repeat(maxRun + 1);
  const needsPadding =
    normalized.startsWith('`') ||
    normalized.endsWith('`') ||
    (normalized.startsWith(' ') &&
      normalized.endsWith(' ') &&
      normalized.trim().length > 0);
  return needsPadding
    ? `${fence} ${normalized} ${fence}`
    : `${fence}${normalized}${fence}`;
}

function formatFencedCodeBlock(code: string, language?: string): string {
  const normalized = code.replace(/\r\n?/g, '\n').replace(/\n$/, '');
  let maxRun = 0;
  for (const match of normalized.matchAll(/`+/g)) {
    if (match[0].length > maxRun) {
      maxRun = match[0].length;
    }
  }
  const fence = '`'.repeat(Math.max(3, maxRun + 1));
  const info = language ?? '';
  if (!normalized) {
    return `${fence}${info}\n${fence}`;
  }
  return `${fence}${info}\n${normalized}\n${fence}`;
}

function getElementAttributes(el: Element): Record<string, string> {
  const attrs: Record<string, string> = {};
  const dataLang = el.getAttribute('data-language');
  if (dataLang !== null) {
    attrs['data-language'] = dataLang;
  }
  const classAttr = el.getAttribute('class');
  if (classAttr !== null) {
    attrs.class = classAttr;
  }
  return attrs;
}

function isFootnoteRefAnchor(el: Element): boolean {
  if (el.tagName.toLowerCase() !== 'a') return false;
  if (!el.hasAttribute('data-footnote-ref')) return false;
  const val = (el.getAttribute('data-footnote-ref') ?? '').trim().toLowerCase();
  return val === '' || val === 'true';
}

function serializeFootnoteRef(el: Element): string {
  const rawText = normalizeInlineText(el.textContent ?? '');
  const strippedBrackets = rawText
    .replace(/^\[+/, '')
    .replace(/\]+$/, '')
    .trim();
  if (strippedBrackets) {
    return `[^${strippedBrackets}]`;
  }
  const href = (el.getAttribute('href') ?? '').trim();
  if (href.startsWith('#')) {
    const fragment = href
      .slice(1)
      .replace(/^user-content-/i, '')
      .replace(/^(?:fn|footnote|note)-?/i, '')
      .trim();
    if (fragment) {
      return `[^${fragment}]`;
    }
  }
  return '';
}

function getChildNodes(node: Node): Node[] {
  const children: Node[] = [];
  for (let child = node.firstChild; child; child = child.nextSibling) {
    children.push(child);
  }
  return children;
}

function hasBlockChild(el: Element): boolean {
  for (const child of getChildNodes(el)) {
    if (child.nodeType === ELEMENT_NODE) {
      const tag = (child as Element).tagName.toLowerCase();
      if (BLOCK_TAGS.has(tag)) {
        return true;
      }
    }
  }
  return false;
}

function serializeImage(el: Element): string {
  const rawSrc = (el.getAttribute('src') ?? '').trim();
  const alt = normalizeInlineText(el.getAttribute('alt') ?? '');
  if (!rawSrc) {
    return alt;
  }
  const cleanSrc = stripTrackingParamsFromUrl(rawSrc);
  const destination = formatMarkdownDestination(cleanSrc);
  if (!destination) {
    return alt;
  }
  return `![${escapeLinkLabel(alt)}](${destination})`;
}

function serializeInlineChildren(node: Node, ctx: SerializeContext): string {
  const parts: string[] = [];
  for (const child of getChildNodes(node)) {
    const piece = serializeInlineNode(child, ctx);
    if (piece) {
      parts.push(piece);
    }
  }
  return parts
    .join('')
    .replace(/[ \t]{2,}(?!\n)/g, ' ')
    .replace(/ *\n */g, (match) => (match.startsWith('  \n') ? '  \n' : '\n'));
}

function serializeInlineNode(node: Node, ctx: SerializeContext): string {
  if (node.nodeType === TEXT_NODE) {
    return collapseWhitespace(node.nodeValue ?? '');
  }
  if (node.nodeType !== ELEMENT_NODE) {
    return '';
  }

  const el = node as Element;
  const tag = el.tagName.toLowerCase();

  if (IGNORED_TAGS.has(tag)) {
    return '';
  }

  switch (tag) {
    case 'br':
      return ctx.inTableCell ? '<br>' : '  \n';
    case 'strong':
    case 'b':
      return wrapInlineDelimiter(serializeInlineChildren(el, ctx), '**');
    case 'em':
    case 'i':
      return wrapInlineDelimiter(serializeInlineChildren(el, ctx), '*');
    case 'del':
    case 's':
      return wrapInlineDelimiter(serializeInlineChildren(el, ctx), '~~');
    case 'code':
    case 'kbd':
    case 'samp':
      return formatInlineCode(el.textContent ?? '');
    case 'q': {
      const inner = serializeInlineChildren(el, ctx).trim();
      return inner ? `"${inner}"` : '';
    }
    case 'img':
      return serializeImage(el);
    case 'picture': {
      const img = el.querySelector('img');
      return img ? serializeImage(img) : '';
    }
    case 'sup': {
      const nonEmptyChildren = getChildNodes(el).filter((child) => {
        if (child.nodeType === TEXT_NODE) {
          return (child.nodeValue ?? '').trim().length > 0;
        }
        return child.nodeType === ELEMENT_NODE;
      });
      if (
        nonEmptyChildren.length === 1 &&
        nonEmptyChildren[0].nodeType === ELEMENT_NODE &&
        isFootnoteRefAnchor(nonEmptyChildren[0] as Element)
      ) {
        return serializeFootnoteRef(nonEmptyChildren[0] as Element);
      }
      const inner = serializeInlineChildren(el, ctx).trim();
      return inner ? `<sup>${inner}</sup>` : '';
    }
    case 'sub': {
      const inner = serializeInlineChildren(el, ctx).trim();
      return inner ? `<sub>${inner}</sub>` : '';
    }
    case 'a': {
      if (isFootnoteRefAnchor(el)) {
        return serializeFootnoteRef(el);
      }
      const rawHref = (el.getAttribute('href') ?? '').trim();
      const inner = serializeInlineChildren(el, ctx);
      const trimmedInner = inner.trim();
      if (!rawHref) {
        return inner;
      }
      const cleanHref = stripTrackingParamsFromUrl(rawHref);
      const destination = formatMarkdownDestination(cleanHref);
      if (!destination) {
        return inner;
      }
      if (!trimmedInner) {
        return '';
      }
      const leading = /^\s/.test(inner) ? ' ' : '';
      const trailing = /\s$/.test(inner) ? ' ' : '';
      // Do not escape brackets when the link wraps a single Markdown image.
      const isImageOnlyLink = /^!\[[^\]]*\]\([^)]+\)$/.test(trimmedInner);
      const label = isImageOnlyLink
        ? trimmedInner
        : escapeLinkLabel(trimmedInner);
      return `${leading}[${label}](${destination})${trailing}`;
    }
    default:
      return serializeInlineChildren(el, ctx);
  }
}

function serializePreBlock(el: Element): string {
  const codeEl = el.querySelector('code');
  const language =
    (codeEl ? extractCodeLanguage(getElementAttributes(codeEl)) : undefined) ??
    extractCodeLanguage(getElementAttributes(el));
  const codeText = codeEl ? (codeEl.textContent ?? '') : (el.textContent ?? '');
  return formatFencedCodeBlock(codeText, language);
}

function serializeBlockquote(el: Element): string {
  const inner = serializeBlocks(el);
  if (!inner) return '';
  return inner
    .split('\n')
    .map((line) => (line.length > 0 ? `> ${line}` : '>'))
    .join('\n');
}

function serializeListItem(li: Element, marker: string): string {
  const indent = ' '.repeat(marker.length);
  const blockContent = serializeBlocks(li, { tightNestedLists: true });
  if (!blockContent) {
    return '';
  }
  const lines = blockContent.split('\n');
  return lines
    .map((line, index) => {
      if (index === 0) {
        return `${marker}${line}`;
      }
      return line.length > 0 ? `${indent}${line}` : '';
    })
    .join('\n');
}

function serializeList(el: Element, ordered: boolean): string {
  const items = getChildNodes(el).filter(
    (child): child is Element =>
      child.nodeType === ELEMENT_NODE &&
      (child as Element).tagName.toLowerCase() === 'li',
  );
  if (items.length === 0) return '';

  const isReversed = ordered && el.hasAttribute('reversed');
  const rawStart = ordered ? el.getAttribute('start') : null;
  const parsedStart =
    rawStart !== null && /^-?\d+$/.test(rawStart.trim())
      ? Number.parseInt(rawStart.trim(), 10)
      : isReversed
        ? items.length
        : 1;

  let currentNumber = parsedStart;
  const serializedItems: string[] = [];

  for (const li of items) {
    if (ordered) {
      const rawValue = li.getAttribute('value');
      if (rawValue !== null && /^-?\d+$/.test(rawValue.trim())) {
        currentNumber = Number.parseInt(rawValue.trim(), 10);
      }
    }
    const marker = ordered ? `${currentNumber}. ` : '- ';
    const rendered = serializeListItem(li, marker);
    if (rendered) {
      serializedItems.push(rendered);
    }
    if (ordered) {
      currentNumber += isReversed ? -1 : 1;
    }
  }

  return serializedItems.join('\n');
}

function serializeTable(el: Element): string {
  const captionEl = getChildNodes(el).find(
    (child): child is Element =>
      child.nodeType === ELEMENT_NODE &&
      (child as Element).tagName.toLowerCase() === 'caption',
  );
  const caption = captionEl
    ? serializeInlineChildren(captionEl, DEFAULT_CONTEXT).trim()
    : '';

  const rows: { cells: string[]; isHeader: boolean }[] = [];

  const collectRows = (container: Element, inThead: boolean): void => {
    for (const child of getChildNodes(container)) {
      if (child.nodeType !== ELEMENT_NODE) continue;
      const childEl = child as Element;
      const tag = childEl.tagName.toLowerCase();
      if (tag === 'thead' || tag === 'tbody' || tag === 'tfoot') {
        collectRows(childEl, tag === 'thead');
      } else if (tag === 'tr') {
        const cellEls = getChildNodes(childEl).filter(
          (cell): cell is Element => {
            if (cell.nodeType !== ELEMENT_NODE) return false;
            const cellTag = (cell as Element).tagName.toLowerCase();
            return cellTag === 'th' || cellTag === 'td';
          },
        );
        if (cellEls.length === 0) continue;
        const cells = cellEls.map((cellEl) => {
          const text = serializeInlineChildren(cellEl, { inTableCell: true });
          return escapeTableCell(text.replace(/\s*\n\s*/g, '<br>'));
        });
        const allTh = cellEls.every(
          (cellEl) => cellEl.tagName.toLowerCase() === 'th',
        );
        rows.push({ cells, isHeader: inThead || allTh });
      }
    }
  };

  collectRows(el, false);
  if (rows.length === 0) {
    return caption;
  }

  const colCount = Math.max(...rows.map((row) => row.cells.length));
  if (colCount === 0) {
    return caption;
  }

  const padRow = (cells: string[]): string[] => {
    const padded = cells.slice();
    while (padded.length < colCount) {
      padded.push('');
    }
    return padded;
  };

  const formatRow = (cells: string[]): string =>
    `| ${padRow(cells).join(' | ')} |`;

  const headerRow = rows[0];
  const bodyRows = rows.slice(1);
  const separator = `| ${Array.from({ length: colCount }, () => '---').join(' | ')} |`;

  const tableLines = [
    formatRow(headerRow.cells),
    separator,
    ...bodyRows.map((row) => formatRow(row.cells)),
  ];

  const tableMarkdown = tableLines.join('\n');
  return caption ? `*${caption}*\n\n${tableMarkdown}` : tableMarkdown;
}

function serializeFigure(el: Element): string {
  const parts: string[] = [];
  const captions: string[] = [];

  for (const child of getChildNodes(el)) {
    if (
      child.nodeType === ELEMENT_NODE &&
      (child as Element).tagName.toLowerCase() === 'figcaption'
    ) {
      const cap = serializeBlocks(child as Element).trim();
      if (cap) {
        captions.push(cap);
      }
      continue;
    }
    if (child.nodeType === ELEMENT_NODE) {
      const childEl = child as Element;
      const tag = childEl.tagName.toLowerCase();
      if (BLOCK_TAGS.has(tag)) {
        const block = serializeBlockElement(childEl);
        if (block) parts.push(block);
      } else {
        const inline = serializeInlineNode(childEl, DEFAULT_CONTEXT).trim();
        if (inline) parts.push(inline);
      }
    } else if (child.nodeType === TEXT_NODE) {
      const text = normalizeInlineText(child.nodeValue ?? '');
      if (text) parts.push(text);
    }
  }

  for (const cap of captions) {
    parts.push(`*${cap}*`);
  }

  return parts.join('\n\n');
}

function serializeDefinitionList(el: Element): string {
  const lines: string[] = [];
  for (const child of getChildNodes(el)) {
    if (child.nodeType !== ELEMENT_NODE) continue;
    const childEl = child as Element;
    const tag = childEl.tagName.toLowerCase();
    if (tag === 'dt') {
      const term = serializeInlineChildren(childEl, DEFAULT_CONTEXT).trim();
      if (term) {
        if (lines.length > 0) {
          lines.push('');
        }
        lines.push(`**${term}**`);
      }
    } else if (tag === 'dd') {
      const def = serializeBlocks(childEl).trim();
      if (def) {
        const defLines = def.split('\n');
        lines.push(`: ${defLines[0]}`);
        for (const extra of defLines.slice(1)) {
          lines.push(extra.length > 0 ? `  ${extra}` : '');
        }
      }
    }
  }
  return lines.join('\n').trim();
}

function serializeDetails(el: Element): string {
  let summaryText = '';
  const bodyBlocks: string[] = [];
  let inlineBuffer = '';

  const flushInline = (): void => {
    const trimmed = inlineBuffer.trim();
    if (trimmed) {
      bodyBlocks.push(trimmed);
    }
    inlineBuffer = '';
  };

  for (const child of getChildNodes(el)) {
    if (
      child.nodeType === ELEMENT_NODE &&
      (child as Element).tagName.toLowerCase() === 'summary' &&
      !summaryText
    ) {
      summaryText = serializeInlineChildren(
        child as Element,
        DEFAULT_CONTEXT,
      ).trim();
      continue;
    }
    if (
      child.nodeType === ELEMENT_NODE &&
      BLOCK_TAGS.has((child as Element).tagName.toLowerCase())
    ) {
      flushInline();
      const block = serializeBlockElement(child as Element);
      if (block) bodyBlocks.push(block);
    } else {
      inlineBuffer += serializeInlineNode(child, DEFAULT_CONTEXT);
    }
  }
  flushInline();

  const parts: string[] = [];
  if (summaryText) {
    parts.push(`**${summaryText}**`);
  }
  if (bodyBlocks.length > 0) {
    parts.push(bodyBlocks.join('\n\n'));
  }
  return parts.join('\n\n');
}

function serializeBlockElement(el: Element): string {
  const tag = el.tagName.toLowerCase();
  if (IGNORED_TAGS.has(tag)) {
    return '';
  }

  switch (tag) {
    case 'h1':
    case 'h2':
    case 'h3':
    case 'h4':
    case 'h5':
    case 'h6': {
      const level = Number.parseInt(tag.slice(1), 10);
      const text = normalizeInlineText(
        serializeInlineChildren(el, DEFAULT_CONTEXT),
      );
      return text ? `${'#'.repeat(level)} ${text}` : '';
    }
    case 'p': {
      const text = serializeInlineChildren(el, DEFAULT_CONTEXT).trim();
      return text;
    }
    case 'hr':
      return '---';
    case 'pre':
      return serializePreBlock(el);
    case 'blockquote':
      return serializeBlockquote(el);
    case 'ul':
      return serializeList(el, false);
    case 'ol':
      return serializeList(el, true);
    case 'table':
      return serializeTable(el);
    case 'figure':
      return serializeFigure(el);
    case 'dl':
      return serializeDefinitionList(el);
    case 'details':
      return serializeDetails(el);
    case 'div':
    case 'figcaption':
      return serializeBlocks(el);
    default:
      return hasBlockChild(el)
        ? serializeBlocks(el)
        : serializeInlineChildren(el, DEFAULT_CONTEXT).trim();
  }
}

function serializeBlocks(
  container: Node,
  options: { tightNestedLists?: boolean } = {},
): string {
  const blocks: Array<{ text: string; tag: string }> = [];
  let inlineBuffer = '';

  const flushInline = (): void => {
    const trimmed = inlineBuffer
      .replace(/[ \t]{2,}(?!\n)/g, ' ')
      .replace(/^ +| +$/gm, (match, offset, full) => {
        // Preserve hard line-break trailing two spaces before \n.
        const nextChar = full[offset + match.length];
        if (nextChar === '\n' && match.length >= 2) {
          return '  ';
        }
        return '';
      })
      .trim();
    if (trimmed) {
      blocks.push({ text: trimmed, tag: 'inline' });
    }
    inlineBuffer = '';
  };

  for (const child of getChildNodes(container)) {
    if (child.nodeType === ELEMENT_NODE) {
      const el = child as Element;
      const tag = el.tagName.toLowerCase();
      if (IGNORED_TAGS.has(tag)) {
        continue;
      }
      if (BLOCK_TAGS.has(tag)) {
        flushInline();
        const block = serializeBlockElement(el);
        if (block) {
          blocks.push({ text: block, tag });
        }
        continue;
      }
    }
    inlineBuffer += serializeInlineNode(child, DEFAULT_CONTEXT);
  }

  flushInline();

  let out = '';
  for (let i = 0; i < blocks.length; i += 1) {
    const current = blocks[i];
    if (i > 0) {
      const prev = blocks[i - 1];
      const isTightListContinuation =
        options.tightNestedLists &&
        (current.tag === 'ul' || current.tag === 'ol') &&
        (prev.tag === 'inline' || prev.tag === 'ul' || prev.tag === 'ol');
      out += isTightListContinuation ? '\n' : '\n\n';
    }
    out += current.text;
  }
  return out;
}

function parseHtmlDocument(
  html: string,
  options?: ArticleMarkdownOptions,
): Document | null {
  const wrapped = `<!doctype html><html><body>${html}</body></html>`;
  if (options?.parseHtml) {
    return options.parseHtml(wrapped);
  }
  if (typeof globalThis.DOMParser === 'function') {
    const parser = new globalThis.DOMParser();
    return parser.parseFromString(wrapped, 'text/html');
  }
  return null;
}

/**
 * Serializes sanitized article HTML and metadata into clean, readable Markdown.
 * Runtime-neutral and zero-dependency: uses `DOMParser` in the browser and
 * accepts an optional `parseHtml` adapter for Node unit tests.
 */
export function serializeArticleToMarkdown(
  input: ArticleMarkdownInput,
  options?: ArticleMarkdownOptions,
): string {
  const sections: string[] = [];

  const title = normalizeInlineText(input.title ?? '');
  if (title) {
    sections.push(`# ${title}`);
  }

  const metadataLines: string[] = [];
  const feedTitle = normalizeInlineText(input.feedTitle ?? '');
  if (feedTitle) {
    metadataLines.push(`- Source: ${feedTitle}`);
  }
  const author = normalizeInlineText(input.author ?? '');
  if (author) {
    metadataLines.push(`- Author: ${author}`);
  }
  const published = formatPublishedDate(input.publishedAt);
  if (published) {
    metadataLines.push(`- Published: ${published}`);
  }
  const rawUrl = (input.canonicalUrl ?? '').trim();
  if (rawUrl) {
    const cleanUrl = stripTrackingParamsFromUrl(rawUrl);
    if (cleanUrl) {
      metadataLines.push(`- URL: ${cleanUrl}`);
    }
  }
  if (metadataLines.length > 0) {
    sections.push(metadataLines.join('\n'));
  }

  const formattedNote = formatArticleNoteMarkdownSection(input.note);
  if (formattedNote) {
    sections.push(formattedNote);
  }

  const rawHtml = (input.html ?? '').trim();
  if (rawHtml) {
    const doc = parseHtmlDocument(rawHtml, options);
    const body = doc?.body
      ? serializeBlocks(doc.body)
          .replace(/\n{3,}/g, '\n\n')
          .trim()
      : '';
    if (body) {
      sections.push(body);
    }
  }

  const formattedHighlights = formatHighlightsMarkdownSection(input.highlights);
  if (formattedHighlights) {
    sections.push(formattedHighlights);
  }

  return sections.join('\n\n').trim();
}

export function formatHighlightBlockquote(quoteText: string): string {
  const normalized = quoteText.replace(/\r\n?/g, '\n').trim();
  if (!normalized) return '';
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
    quotedLines.push(`> ${escapeMarkdownPlainText(trimmed)}`);
    previousWasBlank = false;
  }
  return quotedLines.join('\n');
}

function formatHighlightEntry(highlight: ArticleMarkdownHighlight): string {
  const blockquote = formatHighlightBlockquote(highlight.quoteText ?? '');
  if (!blockquote) return '';

  const rawNote = (highlight.note ?? '').replace(/\r\n?/g, '\n').trim();
  if (rawNote) {
    const safeNote = rawNote
      .split('\n')
      .map((line) => escapeMarkdownPlainText(line.trimEnd()))
      .join('\n');
    return `${blockquote}\n\nNote: ${safeNote}`;
  }
  return blockquote;
}

function formatHighlightsMarkdownSection(
  highlights: readonly ArticleMarkdownHighlight[] | null | undefined,
): string {
  if (!highlights || highlights.length === 0) {
    return '';
  }

  const entries: string[] = [];
  for (const highlight of highlights) {
    const entry = formatHighlightEntry(highlight);
    if (entry) {
      entries.push(entry);
    }
  }

  if (entries.length === 0) {
    return '';
  }

  return `## Highlights\n\n${entries.join('\n\n')}`;
}

function formatArticleNoteMarkdownSection(
  note: string | null | undefined,
): string {
  const rawNote = (note ?? '').replace(/\r\n?/g, '\n').trim();
  if (!rawNote) {
    return '';
  }

  const safeNote = rawNote
    .split('\n')
    .map((line) => escapeMarkdownPlainText(line.trimEnd()))
    .join('\n');
  return `## Note\n\n${safeNote}`;
}

export interface CrossArticleMarkdownHighlight extends ArticleMarkdownHighlight {
  articleId: string;
  articleTitle?: string | null;
  articleUrl?: string | null;
  feedTitle?: string | null;
}

/**
 * Formats a cross-article list of highlights into a single Markdown document
 * grouped by article (in order of first appearance), including each article's
 * title, feed name, and source URL while escaping raw angle brackets.
 */
export function formatCrossArticleHighlightsMarkdown(
  highlights: readonly CrossArticleMarkdownHighlight[] | null | undefined,
): string {
  const sections: string[] = ['# Highlights'];
  if (!highlights || highlights.length === 0) {
    return `${sections[0]}\n`;
  }

  const groups = new Map<
    string,
    {
      title: string;
      feedTitle: string;
      url: string;
      entries: string[];
    }
  >();

  for (const item of highlights) {
    const entry = formatHighlightEntry(item);
    if (!entry) continue;

    let group = groups.get(item.articleId);
    if (!group) {
      const title =
        escapeMarkdownPlainText(normalizeInlineText(item.articleTitle ?? '')) ||
        'Untitled';
      const feedTitle = escapeMarkdownPlainText(
        normalizeInlineText(item.feedTitle ?? ''),
      );
      const rawUrl = (item.articleUrl ?? '').trim();
      const cleanUrl = rawUrl
        ? escapeMarkdownPlainText(stripTrackingParamsFromUrl(rawUrl))
        : '';
      group = {
        title,
        feedTitle,
        url: cleanUrl,
        entries: [],
      };
      groups.set(item.articleId, group);
    }
    group.entries.push(entry);
  }

  for (const group of groups.values()) {
    const articleParts: string[] = [`## ${group.title}`];
    const metaLines: string[] = [];
    if (group.feedTitle) {
      metaLines.push(`- Source: ${group.feedTitle}`);
    }
    if (group.url) {
      metaLines.push(`- URL: ${group.url}`);
    }
    if (metaLines.length > 0) {
      articleParts.push(metaLines.join('\n'));
    }
    articleParts.push(group.entries.join('\n\n'));
    sections.push(articleParts.join('\n\n'));
  }

  return `${sections.join('\n\n')}\n`;
}

/**
 * Builds a filesystem-safe UTF-8 `.md` filename slug derived from an article
 * title, falling back to `fallbackId` (e.g. `article.id`) or `'article'`.
 */
export function buildArticleMarkdownFilename(
  title: string | null | undefined,
  fallbackId?: string | null,
): string {
  const slugify = (value: string | null | undefined): string => {
    if (!value) return '';
    return value
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 80)
      .replace(/-+$/g, '');
  };

  const slug = slugify(title) || slugify(fallbackId) || 'article';
  return `${slug}.md`;
}
