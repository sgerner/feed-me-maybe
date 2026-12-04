/**
 * Canonical category normalization shared across client UI grouping, sidebar
 * state, search query tokens, OPML import/export, and SQLite category queries.
 *
 * Uses JavaScript `.trim()` (Unicode White_Space + BOM, including non-ASCII
 * spaces such as U+00A0 NBSP, U+2003 EM SPACE, and U+3000 IDEOGRAPHIC SPACE)
 * rather than SQLite's ASCII-space-only `TRIM(...)`.
 */
export function normalizeCategory(value: string | null | undefined): string {
  return typeof value === 'string' ? value.trim() : '';
}

export function normalizeCategoryKey(value: string | null | undefined): string {
  return normalizeCategory(value).toLowerCase();
}
