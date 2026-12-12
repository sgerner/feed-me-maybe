export const BCP47_TAG_RE = /^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{1,8})*$/;
export const NON_SPECIFIC_LANGUAGE_SUBTAGS = new Set([
  'und',
  'mul',
  'mis',
  'zxx',
]);
export const PRIVATE_USE_PRIMARY_RE = /^q[a-t][a-z]$/i;
export const MAX_LANGUAGE_TAG_LENGTH = 64;

export function normalizeBcp47Tag(
  raw: string | null | undefined,
): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.length > MAX_LANGUAGE_TAG_LENGTH ||
    !BCP47_TAG_RE.test(trimmed)
  ) {
    return null;
  }

  try {
    const [canonical] = Intl.getCanonicalLocales(trimmed);
    if (
      !canonical ||
      canonical.length > MAX_LANGUAGE_TAG_LENGTH ||
      !BCP47_TAG_RE.test(canonical)
    ) {
      return null;
    }

    const primary = canonical.split('-', 1)[0].toLowerCase();
    if (
      NON_SPECIFIC_LANGUAGE_SUBTAGS.has(primary) ||
      PRIVATE_USE_PRIMARY_RE.test(primary)
    ) {
      return null;
    }

    return canonical;
  } catch {
    return null;
  }
}

export function resolveArticleLanguage(
  articleLanguage: string | null | undefined,
  feedLanguage?: string | null | undefined,
): string | null {
  return normalizeBcp47Tag(articleLanguage) ?? normalizeBcp47Tag(feedLanguage);
}
