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

function findTagEnd(source: string, startIndex: number): number {
  let pos = startIndex;
  while (pos < source.length) {
    const gt = source.indexOf('>', pos);
    if (gt === -1) return -1;
    let quote = 0;
    for (let i = pos; i < gt; i++) {
      const code = source.charCodeAt(i);
      if (quote !== 0) {
        if (code === quote) quote = 0;
      } else if (code === 0x22 || code === 0x27) {
        quote = code;
      }
    }
    if (quote === 0) return gt;
    const closeQuote = source.indexOf(quote === 0x22 ? '"' : "'", gt + 1);
    if (closeQuote === -1) return -1;
    pos = closeQuote + 1;
  }
  return -1;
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
    const afterName = nameStart + tagName.length;
    if (
      afterName < source.length &&
      isTagNameContinuation(source.charCodeAt(afterName))
    ) {
      pos = afterName;
      continue;
    }
    const closeEnd = findTagEnd(source, afterName);
    return closeEnd === -1 ? -1 : closeEnd + 1;
  }
  return -1;
}

function isSelfClosingOpenTag(
  source: string,
  attrStart: number,
  openEnd: number,
): boolean {
  let pos = openEnd - 1;
  while (pos >= attrStart && isAsciiWhitespace(source.charCodeAt(pos))) {
    pos--;
  }
  return pos >= attrStart && source.charCodeAt(pos) === 0x2f;
}

function unwrapCdataLinear(value: string): string {
  let cdataStart = value.indexOf('<![CDATA[');
  if (cdataStart === -1) return value;

  const parts: string[] = [];
  let cursor = 0;
  while (cdataStart !== -1) {
    if (cdataStart > cursor) parts.push(value.slice(cursor, cdataStart));
    const contentStart = cdataStart + 9;
    const cdataEnd = value.indexOf(']]>', contentStart);
    if (cdataEnd === -1) {
      parts.push(value.slice(contentStart));
      cursor = value.length;
      break;
    }
    parts.push(value.slice(contentStart, cdataEnd));
    cursor = cdataEnd + 3;
    cdataStart = value.indexOf('<![CDATA[', cursor);
  }
  if (cursor < value.length) parts.push(value.slice(cursor));
  return parts.join('');
}

function stripRawHtmlMarkup(value: string): string {
  const source = unwrapCdataLinear(value);
  let firstLt = source.indexOf('<');
  if (firstLt === -1) return source;

  const chunks: string[] = [];
  let textStart = 0;
  let scanPos = firstLt;

  while (scanPos < source.length) {
    const lt = firstLt !== -1 ? firstLt : source.indexOf('<', scanPos);
    firstLt = -1;
    if (lt === -1 || lt + 1 >= source.length) break;

    if (source.startsWith('<!--', lt)) {
      if (lt > textStart) chunks.push(source.slice(textStart, lt));
      chunks.push(' ');
      if (source.charCodeAt(lt + 4) === 0x3e) {
        textStart = lt + 5;
        scanPos = textStart;
        continue;
      }
      if (
        source.charCodeAt(lt + 4) === 0x2d &&
        source.charCodeAt(lt + 5) === 0x3e
      ) {
        textStart = lt + 6;
        scanPos = textStart;
        continue;
      }
      const commentEnd = source.indexOf('-->', lt + 4);
      if (commentEnd === -1) {
        textStart = source.length;
        break;
      }
      textStart = commentEnd + 3;
      scanPos = textStart;
      continue;
    }

    if (source.charCodeAt(lt + 1) === 0x3f) {
      if (lt > textStart) chunks.push(source.slice(textStart, lt));
      chunks.push(' ');
      const piEnd = source.indexOf('?>', lt + 2);
      if (piEnd === -1) {
        textStart = source.length;
        break;
      }
      textStart = piEnd + 2;
      scanPos = textStart;
      continue;
    }

    if (
      matchesAsciiWord(source, lt + 1, 'script') &&
      (lt + 7 >= source.length ||
        !isTagNameContinuation(source.charCodeAt(lt + 7)))
    ) {
      if (lt > textStart) chunks.push(source.slice(textStart, lt));
      chunks.push(' ');
      const openEnd = findTagEnd(source, lt + 7);
      if (openEnd === -1) {
        textStart = source.length;
        break;
      }
      if (isSelfClosingOpenTag(source, lt + 7, openEnd)) {
        textStart = openEnd + 1;
        scanPos = textStart;
        continue;
      }
      const closeEnd = findRawTextCloseEnd(source, openEnd + 1, 'script');
      if (closeEnd === -1) {
        textStart = source.length;
        break;
      }
      textStart = closeEnd;
      scanPos = textStart;
      continue;
    }

    if (
      matchesAsciiWord(source, lt + 1, 'style') &&
      (lt + 6 >= source.length ||
        !isTagNameContinuation(source.charCodeAt(lt + 6)))
    ) {
      if (lt > textStart) chunks.push(source.slice(textStart, lt));
      chunks.push(' ');
      const openEnd = findTagEnd(source, lt + 6);
      if (openEnd === -1) {
        textStart = source.length;
        break;
      }
      if (isSelfClosingOpenTag(source, lt + 6, openEnd)) {
        textStart = openEnd + 1;
        scanPos = textStart;
        continue;
      }
      const closeEnd = findRawTextCloseEnd(source, openEnd + 1, 'style');
      if (closeEnd === -1) {
        textStart = source.length;
        break;
      }
      textStart = closeEnd;
      scanPos = textStart;
      continue;
    }

    const c1 = source.charCodeAt(lt + 1);
    const isStartOrDecl = isAsciiAlpha(c1) || c1 === 0x21;
    const isCloseTag = c1 === 0x2f && isAsciiAlpha(source.charCodeAt(lt + 2));
    if (isStartOrDecl || isCloseTag) {
      if (lt > textStart) chunks.push(source.slice(textStart, lt));
      chunks.push(' ');
      const gtSearchStart = isCloseTag ? lt + 3 : lt + 2;
      const tagEnd = findTagEnd(source, gtSearchStart);
      if (tagEnd === -1) {
        textStart = source.length;
        break;
      }
      textStart = tagEnd + 1;
      scanPos = textStart;
      continue;
    }

    scanPos = lt + 1;
  }

  if (textStart < source.length) {
    chunks.push(source.slice(textStart));
  }

  return chunks.length === 1 ? chunks[0] : chunks.join('');
}

export function stripHtml(value: string): string {
  const withoutTags = stripRawHtmlMarkup(value);
  return decodeHtmlEntities(withoutTags).replace(/\s+/g, ' ').trim();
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
