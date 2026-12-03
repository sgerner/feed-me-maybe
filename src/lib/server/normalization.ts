/**
 * Convert values returned by RSS/AI providers into safe human-readable text.
 *
 * rss-parser represents namespaced RSS elements such as NYT categories as
 * objects like { _: 'Politics', $: { domain: '...' } }. Stringifying those
 * objects directly creates the literal feature "[object Object]", which can
 * poison preference learning.
 */
const DIRECT_TEXT_KEYS = ['#text', 'term', 'name', 'label', 'value'] as const;
const ATTRIBUTE_LABEL_KEYS = ['term', 'name', 'label', 'value'] as const;

export function coerceText(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value).trim();
  }
  if (Array.isArray(value)) {
    return value
      .map((entry) => coerceText(entry))
      .filter(Boolean)
      .join(' ');
  }
  if (!value || typeof value !== 'object') return '';

  const record = value as Record<string, unknown>;
  for (const key of DIRECT_TEXT_KEYS) {
    if (key in record) {
      const text = coerceText(record[key]);
      if (text) return text;
    }
  }

  const xmlParts: string[] = [];
  if ('_' in record) {
    const directText = coerceText(record._);
    if (directText) xmlParts.push(directText);
  }
  for (const [key, candidate] of Object.entries(record)) {
    if (key === '$' || key === '_' || !Array.isArray(candidate)) continue;
    const childText = coerceText(candidate);
    if (childText) xmlParts.push(childText);
  }
  if (xmlParts.length > 0) {
    return xmlParts.join(' ');
  }

  if (record.$ && typeof record.$ === 'object' && !Array.isArray(record.$)) {
    const attrs = record.$ as Record<string, unknown>;
    for (const key of ATTRIBUTE_LABEL_KEYS) {
      if (key in attrs) {
        const text = coerceText(attrs[key]);
        if (text) return text;
      }
    }
  }

  return '';
}

export function normalizeTextArray(value: unknown, limit = 20): string[] {
  const values = Array.isArray(value) ? value : value == null ? [] : [value];
  const result: string[] = [];
  const seen = new Set<string>();

  for (const item of values) {
    const text = coerceText(item);
    if (!text || seen.has(text)) continue;
    seen.add(text);
    result.push(text);
    if (result.length >= limit) break;
  }

  return result;
}

export function parseJsonTextArray(
  value: string | null | undefined,
  limit = 20,
): string[] {
  if (!value) return [];
  try {
    return normalizeTextArray(JSON.parse(value), limit);
  } catch {
    return [];
  }
}

const NAMED_HTML_ENTITIES: Record<string, string> = {
  amp: '&',
  apos: "'",
  gt: '>',
  hellip: '…',
  ldquo: '“',
  lsquo: '‘',
  lt: '<',
  mdash: '—',
  nbsp: ' ',
  ndash: '–',
  quot: '"',
  rdquo: '”',
  rsquo: '’',
};

export function decodeHtmlEntities(value: string): string {
  if (!value.includes('&')) return value;
  return value.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (match, entity: string) => {
    const lower = entity.toLowerCase();
    if (lower in NAMED_HTML_ENTITIES) return NAMED_HTML_ENTITIES[lower];
    if (lower.startsWith('#x')) {
      const code = Number.parseInt(lower.slice(2), 16);
      return Number.isInteger(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : match;
    }
    if (lower.startsWith('#')) {
      const code = Number.parseInt(lower.slice(1), 10);
      return Number.isInteger(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : match;
    }
    return match;
  });
}

function isAsciiAlpha(code: number): boolean {
  return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
}

function isTagNameContinuation(code: number): boolean {
  return (
    isAsciiAlpha(code) ||
    (code >= 0x30 && code <= 0x39) ||
    code === 0x2d ||
    code === 0x5f ||
    code === 0x3a
  );
}

function isAsciiWhitespace(code: number): boolean {
  return (
    code === 0x20 ||
    code === 0x09 ||
    code === 0x0a ||
    code === 0x0c ||
    code === 0x0d
  );
}

function matchesAsciiWord(
  source: string,
  offset: number,
  lowerWord: string,
): boolean {
  if (offset + lowerWord.length > source.length) return false;
  for (let i = 0; i < lowerWord.length; i++) {
    if ((source.charCodeAt(offset + i) | 32) !== lowerWord.charCodeAt(i)) {
      return false;
    }
  }
  return true;
}

function findRawTextCloseEnd(
  source: string,
  searchFrom: number,
  tagName: 'script' | 'style',
): number {
  let pos = searchFrom;
  while (pos < source.length) {
    const closeIdx = source.indexOf('</', pos);
    if (closeIdx === -1) return -1;
    const nameStart = closeIdx + 2;
    if (!matchesAsciiWord(source, nameStart, tagName)) {
      pos = nameStart;
      continue;
    }
    let after = nameStart + tagName.length;
    while (
      after < source.length &&
      isAsciiWhitespace(source.charCodeAt(after))
    ) {
      after++;
    }
    if (after >= source.length) return -1;
    if (source.charCodeAt(after) === 0x3e) return after + 1;
    pos = after;
  }
  return -1;
}

function isSelfClosingTagEnd(
  source: string,
  attrStart: number,
  tagEnd: number,
): boolean {
  let pos = tagEnd - 1;
  while (pos >= attrStart && isAsciiWhitespace(source.charCodeAt(pos))) {
    pos--;
  }
  return pos >= attrStart && source.charCodeAt(pos) === 0x2f;
}

function findRawTagEnd(source: string, searchFrom: number): number {
  let quote = 0;
  for (let i = searchFrom; i < source.length; i++) {
    const ch = source.charCodeAt(i);
    if (quote !== 0) {
      if (ch === quote) {
        quote = 0;
      }
      continue;
    }
    if (ch === 0x3e) {
      return i;
    }
    if (ch === 0x22 || ch === 0x27) {
      quote = ch;
    }
  }
  return -1;
}

const ENTITY_ENCODED_HTML_MARKUP_RE =
  /&(?:#0*60|#x0*3c|lt);(?:!--|!doctype\b|\/?(?:a|abbr|address|article|aside|audio|b|blockquote|body|br|canvas|caption|cite|code|col|colgroup|data|dd|del|details|dfn|dialog|div|dl|dt|em|embed|fieldset|figcaption|figure|footer|form|h[1-6]|head|header|hr|html|i|iframe|img|input|ins|kbd|label|legend|li|link|main|map|mark|math|menu|meta|meter|nav|noscript|object|ol|optgroup|option|output|p|picture|pre|progress|q|rp|rt|ruby|s|samp|script|search|section|select|small|source|span|strong|style|sub|summary|sup|svg|table|tbody|td|template|textarea|tfoot|th|thead|time|title|tr|track|u|ul|var|video|wbr)(?:[\s/>]|&(?:#0*62|#x0*3e|gt);|$))/i;

function hasRawHtmlMarkup(source: string): boolean {
  let scanPos = 0;
  while (scanPos < source.length) {
    const lt = source.indexOf('<', scanPos);
    if (lt === -1 || lt + 1 >= source.length) return false;
    if (source.startsWith('<!--', lt)) return true;
    const c1 = source.charCodeAt(lt + 1);
    const tagNameChar = c1 === 0x2f ? source.charCodeAt(lt + 2) : c1;
    if (isAsciiAlpha(tagNameChar) || tagNameChar === 0x21) {
      return true;
    }
    scanPos = lt + 1;
  }
  return false;
}

function stripRawHtmlMarkup(value: string): string {
  let firstLt = value.indexOf('<');
  if (firstLt === -1) {
    return value;
  }

  const chunks: string[] = [];
  let textStart = 0;
  let scanPos = firstLt;

  while (scanPos < value.length) {
    const lt = firstLt !== -1 ? firstLt : value.indexOf('<', scanPos);
    firstLt = -1;
    if (lt === -1) break;

    if (lt + 1 >= value.length) {
      break;
    }

    if (value.startsWith('<!--', lt)) {
      if (lt > textStart) chunks.push(value.slice(textStart, lt));
      chunks.push(' ');
      if (value.charCodeAt(lt + 4) === 0x3e) {
        textStart = lt + 5;
        scanPos = textStart;
        continue;
      }
      if (
        value.charCodeAt(lt + 4) === 0x2d &&
        value.charCodeAt(lt + 5) === 0x3e
      ) {
        textStart = lt + 6;
        scanPos = textStart;
        continue;
      }
      const commentEnd = value.indexOf('-->', lt + 4);
      if (commentEnd === -1) {
        textStart = value.length;
        break;
      }
      textStart = commentEnd + 3;
      scanPos = textStart;
      continue;
    }

    if (
      matchesAsciiWord(value, lt + 1, 'script') &&
      !isTagNameContinuation(value.charCodeAt(lt + 7))
    ) {
      if (lt > textStart) chunks.push(value.slice(textStart, lt));
      chunks.push(' ');
      const tagEnd = findRawTagEnd(value, lt + 7);
      if (tagEnd === -1) {
        textStart = value.length;
        break;
      }
      if (isSelfClosingTagEnd(value, lt + 7, tagEnd)) {
        textStart = tagEnd + 1;
        scanPos = textStart;
        continue;
      }
      const closeEnd = findRawTextCloseEnd(value, tagEnd + 1, 'script');
      if (closeEnd === -1) {
        textStart = value.length;
        break;
      }
      textStart = closeEnd;
      scanPos = textStart;
      continue;
    }

    if (
      matchesAsciiWord(value, lt + 1, 'style') &&
      !isTagNameContinuation(value.charCodeAt(lt + 6))
    ) {
      if (lt > textStart) chunks.push(value.slice(textStart, lt));
      chunks.push(' ');
      const tagEnd = findRawTagEnd(value, lt + 6);
      if (tagEnd === -1) {
        textStart = value.length;
        break;
      }
      if (isSelfClosingTagEnd(value, lt + 6, tagEnd)) {
        textStart = tagEnd + 1;
        scanPos = textStart;
        continue;
      }
      const closeEnd = findRawTextCloseEnd(value, tagEnd + 1, 'style');
      if (closeEnd === -1) {
        textStart = value.length;
        break;
      }
      textStart = closeEnd;
      scanPos = textStart;
      continue;
    }

    const c1 = value.charCodeAt(lt + 1);
    const tagNameChar = c1 === 0x2f ? value.charCodeAt(lt + 2) : c1;
    if (isAsciiAlpha(tagNameChar) || tagNameChar === 0x21) {
      if (lt > textStart) chunks.push(value.slice(textStart, lt));
      chunks.push(' ');
      const gtSearchStart = c1 === 0x2f ? lt + 3 : lt + 2;
      const tagEnd = findRawTagEnd(value, gtSearchStart);
      if (tagEnd === -1) {
        textStart = value.length;
        break;
      }
      textStart = tagEnd + 1;
      scanPos = textStart;
      continue;
    }

    scanPos = lt + 1;
  }

  if (textStart < value.length) {
    chunks.push(value.slice(textStart));
  }

  return chunks.length === 1 ? chunks[0] : chunks.join('');
}

export function stripHtml(value: string): string {
  if (hasRawHtmlMarkup(value)) {
    return decodeHtmlEntities(stripRawHtmlMarkup(value))
      .replace(/\s+/g, ' ')
      .trim();
  }

  if (
    value.includes('&') &&
    (ENTITY_ENCODED_HTML_MARKUP_RE.test(value) ||
      /&(?:#0*60|#x0*3c|lt);\/?(?:button|BUTTON)(?:[\s/>]|&(?:#0*62|#x0*3e|gt);|$)/.test(
        value,
      ))
  ) {
    const decoded = decodeHtmlEntities(value);
    return decodeHtmlEntities(stripRawHtmlMarkup(decoded))
      .replace(/\s+/g, ' ')
      .trim();
  }

  return decodeHtmlEntities(value).replace(/\s+/g, ' ').trim();
}

export function truncateSummary(value: string, maxLength = 500): string {
  if (maxLength <= 0) return '';
  const escaped = stripHtml(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  if (escaped.length <= maxLength) return escaped;
  return escaped
    .slice(0, maxLength)
    .replace(/&[^;]*$/, '')
    .replace(/[\uD800-\uDBFF]$/, '')
    .trim();
}
