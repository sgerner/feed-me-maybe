/**
 * Runtime-neutral helpers for parsing article categories/tags and sanitizing
 * mute rule values for both server and browser code.
 */

export type MuteRuleField = 'author' | 'tag';

/**
 * Strip line breaks and surrounding whitespace so a single value can never
 * inject multiple newline-delimited filter rules.
 */
export function sanitizeMuteRuleValue(
  value: string | null | undefined,
): string {
  if (typeof value !== 'string') return '';
  return value.replace(/[\r\n]+/g, ' ').trim();
}

/**
 * Extract trimmed, newline-free, unique tag names from an article's
 * `categories` field (JSON array string, comma-separated string, or string
 * array). Deduplication is case-insensitive while preserving first-seen casing.
 */
export function parseArticleTags(
  categories: readonly string[] | string | null | undefined,
  limit = 20,
): string[] {
  if (!categories || limit <= 0) return [];

  let rawEntries: unknown[];
  if (Array.isArray(categories)) {
    rawEntries = [...categories];
  } else if (typeof categories === 'string') {
    const trimmed = categories.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith('[')) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        rawEntries = Array.isArray(parsed) ? parsed : [];
      } catch {
        rawEntries = [];
      }
    } else {
      rawEntries = trimmed.split(',');
    }
  } else {
    return [];
  }

  const result: string[] = [];
  const seen = new Set<string>();
  for (const entry of rawEntries) {
    if (typeof entry !== 'string') continue;
    const sanitized = sanitizeMuteRuleValue(entry);
    if (!sanitized) continue;
    const key = sanitized.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(sanitized);
    if (result.length >= limit) break;
  }

  return result;
}
