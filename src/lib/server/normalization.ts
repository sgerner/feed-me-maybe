/**
 * Convert values returned by RSS/AI providers into safe human-readable text.
 *
 * rss-parser represents namespaced RSS elements such as NYT categories as
 * objects like { _: 'Politics', $: { domain: '...' } }. Stringifying those
 * objects directly creates the literal feature "[object Object]", which can
 * poison preference learning.
 */
export function coerceText(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value).trim();
  }
  if (!value || typeof value !== 'object') return '';

  const record = value as Record<string, unknown>;
  for (const key of ['_', '#text', 'term', 'name', 'label', 'value']) {
    const candidate = record[key];
    if (typeof candidate === 'string') {
      const text = candidate.trim();
      if (text) return text;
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

function findTagEnd(html: string, startIndex: number): number {
  let quote: '"' | "'" | null = null;
  for (let i = startIndex; i < html.length; i++) {
    const ch = html[i];
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '>') {
      return i;
    }
  }
  return -1;
}

function stripRawHtmlMarkup(value: string): string {
  const source = value.replace(/<!\[CDATA\[([\s\S]*?)(?:\]\]>|$)/g, '$1');
  const out: string[] = [];
  let cursor = 0;

  while (cursor < source.length) {
    const lt = source.indexOf('<', cursor);
    if (lt === -1) {
      out.push(source.slice(cursor));
      break;
    }

    if (lt > cursor) {
      out.push(source.slice(cursor, lt));
    }

    if (source.startsWith('<!--', lt)) {
      const commentEnd = source.indexOf('-->', lt + 4);
      if (commentEnd !== -1) {
        out.push(' ');
        cursor = commentEnd + 3;
        continue;
      }
      out.push('<');
      cursor = lt + 1;
      continue;
    }

    if (source.startsWith('<?', lt)) {
      const piEnd = source.indexOf('?>', lt + 2);
      if (piEnd !== -1) {
        out.push(' ');
        cursor = piEnd + 2;
        continue;
      }
    }

    const rawTextMatch = source.slice(lt).match(/^<(script|style)(?=[\s/>])/i);
    if (rawTextMatch) {
      const tagName = rawTextMatch[1].toLowerCase();
      const attrStart = lt + rawTextMatch[0].length;
      const openEnd = findTagEnd(source, attrStart);
      if (openEnd === -1) {
        out.push('<');
        cursor = lt + 1;
        continue;
      }
      out.push(' ');
      if (/\/\s*$/.test(source.slice(attrStart, openEnd))) {
        cursor = openEnd + 1;
        continue;
      }
      const closeRe =
        tagName === 'script' ? /<\/script(?=[\s/>])/gi : /<\/style(?=[\s/>])/gi;
      closeRe.lastIndex = openEnd + 1;
      const closeMatch = closeRe.exec(source);
      if (closeMatch) {
        const closeEnd = findTagEnd(
          source,
          closeMatch.index + closeMatch[0].length,
        );
        cursor = closeEnd === -1 ? source.length : closeEnd + 1;
      } else {
        cursor = source.length;
      }
      continue;
    }

    if (/^<\/?[a-z!]/i.test(source.slice(lt, lt + 3))) {
      const tagEnd = findTagEnd(source, lt + 1);
      if (tagEnd !== -1) {
        out.push(' ');
        cursor = tagEnd + 1;
        continue;
      }
    }

    out.push('<');
    cursor = lt + 1;
  }

  return out.join('');
}

export function stripHtml(value: string): string {
  const withoutTags = stripRawHtmlMarkup(value);
  return decodeHtmlEntities(withoutTags).replace(/\s+/g, ' ').trim();
}
