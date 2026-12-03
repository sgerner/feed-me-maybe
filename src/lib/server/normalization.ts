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

function findTagEnd(source: string, attrStart: number): number {
  // HTML5 attribute tokenizer states:
  // 0 = attribute name / between attributes, 1 = after '=', 2 = unquoted value,
  // 0x22 = double-quoted value, 0x27 = single-quoted value
  let state = 0;
  for (let pos = attrStart; pos < source.length; pos++) {
    const ch = source.charCodeAt(pos);
    if (state === 0x22 || state === 0x27) {
      if (ch === state) state = 0;
      continue;
    }
    if (ch === 0x3e) return pos;
    if (state === 1) {
      if (isAsciiWhitespace(ch)) continue;
      state = ch === 0x22 || ch === 0x27 ? ch : 2;
    } else if (state === 2) {
      if (isAsciiWhitespace(ch)) state = 0;
    } else if (ch === 0x3d) {
      state = 1;
    }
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

export function stripHtml(value: string): string {
  let firstLt = value.indexOf('<');
  if (firstLt === -1) {
    return decodeHtmlEntities(value).replace(/\s+/g, ' ').trim();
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
      const tagEnd = findTagEnd(value, lt + 7);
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
      const tagEnd = findTagEnd(value, lt + 6);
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
      const tagEnd = findTagEnd(value, gtSearchStart);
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

  const withoutTags = chunks.length === 1 ? chunks[0] : chunks.join('');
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
