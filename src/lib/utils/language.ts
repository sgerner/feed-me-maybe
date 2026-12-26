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

export const DEFAULT_PREFERRED_READING_LANGUAGE = 'en';

export type PreferredLanguageOption = {
  code: string;
  label: string;
};

export const PREFERRED_READING_LANGUAGE_OPTIONS: readonly PreferredLanguageOption[] =
  [
    { code: 'en', label: 'English (en)' },
    { code: 'es', label: 'Spanish (es)' },
    { code: 'fr', label: 'French (fr)' },
    { code: 'de', label: 'German (de)' },
    { code: 'it', label: 'Italian (it)' },
    { code: 'pt', label: 'Portuguese (pt)' },
    { code: 'nl', label: 'Dutch (nl)' },
    { code: 'ja', label: 'Japanese (ja)' },
    { code: 'ko', label: 'Korean (ko)' },
    { code: 'zh-Hans', label: 'Chinese (Simplified, zh-Hans)' },
    { code: 'zh-Hant', label: 'Chinese (Traditional, zh-Hant)' },
    { code: 'ru', label: 'Russian (ru)' },
    { code: 'uk', label: 'Ukrainian (uk)' },
    { code: 'pl', label: 'Polish (pl)' },
    { code: 'tr', label: 'Turkish (tr)' },
    { code: 'ar', label: 'Arabic (ar)' },
    { code: 'he', label: 'Hebrew (he)' },
    { code: 'fa', label: 'Persian (fa)' },
    { code: 'ur', label: 'Urdu (ur)' },
    { code: 'hi', label: 'Hindi (hi)' },
    { code: 'vi', label: 'Vietnamese (vi)' },
    { code: 'id', label: 'Indonesian (id)' },
    { code: 'sv', label: 'Swedish (sv)' },
    { code: 'da', label: 'Danish (da)' },
    { code: 'nb', label: 'Norwegian Bokmal (nb)' },
    { code: 'fi', label: 'Finnish (fi)' },
    { code: 'cs', label: 'Czech (cs)' },
    { code: 'el', label: 'Greek (el)' },
    { code: 'th', label: 'Thai (th)' },
  ];

const RTL_PRIMARY_SUBTAGS = new Set([
  'ar',
  'arc',
  'ckb',
  'dv',
  'fa',
  'ha',
  'he',
  'iw',
  'khw',
  'ks',
  'ku',
  'ps',
  'sd',
  'ug',
  'ur',
  'yi',
]);

const RTL_SCRIPT_SUBTAGS = new Set([
  'adlm',
  'arab',
  'hebr',
  'mand',
  'mend',
  'nkoo',
  'samr',
  'syrc',
  'thaa',
]);

export function isRtlLanguage(raw: string | null | undefined): boolean {
  const normalized = normalizeBcp47Tag(raw);
  if (!normalized) return false;
  const parts = normalized.toLowerCase().split('-');
  if (RTL_PRIMARY_SUBTAGS.has(parts[0])) {
    return true;
  }
  return parts.slice(1).some((part) => RTL_SCRIPT_SUBTAGS.has(part));
}

export function getLanguageDirection(
  raw: string | null | undefined,
): 'rtl' | 'ltr' | 'auto' {
  const normalized = normalizeBcp47Tag(raw);
  if (!normalized) return 'auto';
  return isRtlLanguage(normalized) ? 'rtl' : 'ltr';
}

export function areLanguagesEquivalent(
  left: string | null | undefined,
  right: string | null | undefined,
): boolean {
  const a = normalizeBcp47Tag(left);
  const b = normalizeBcp47Tag(right);
  if (!a || !b) return false;
  if (a.toLowerCase() === b.toLowerCase()) return true;
  const partsA = a.toLowerCase().split('-');
  const partsB = b.toLowerCase().split('-');
  if (partsA[0] !== partsB[0]) return false;
  // Distinguish explicit Chinese script variants (e.g. zh-Hans vs zh-Hant).
  const scriptA = partsA.find((part) => part.length === 4);
  const scriptB = partsB.find((part) => part.length === 4);
  if (scriptA && scriptB && scriptA !== scriptB) {
    return false;
  }
  return true;
}

export function formatLanguageName(raw: string | null | undefined): string {
  const normalized = normalizeBcp47Tag(raw);
  if (!normalized) return '';
  try {
    const displayNames = new Intl.DisplayNames(['en'], { type: 'language' });
    const formatted = displayNames.of(normalized);
    if (formatted && formatted.trim()) {
      return formatted;
    }
  } catch {
    // Fall back to the canonical BCP-47 tag when Intl.DisplayNames is unavailable.
  }
  return normalized;
}
