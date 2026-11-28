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

export function stripHtml(value: string): string {
  const withoutTags = decodeHtmlEntities(value)
    .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<\/?[a-z!][^>]*>/gi, ' ');
  return decodeHtmlEntities(withoutTags).replace(/\s+/g, ' ').trim();
}
