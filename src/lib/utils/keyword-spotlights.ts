export const KEYWORD_SPOTLIGHTS_SETTING_KEY = 'keyword_spotlights';
export const MIN_KEYWORD_SPOTLIGHT_LENGTH = 2;
export const MAX_KEYWORD_SPOTLIGHT_LENGTH = 80;
export const MAX_KEYWORD_SPOTLIGHT_TERMS = 50;

export type KeywordSpotlightsParseResult =
  | {
      valid: true;
      terms: string[];
      raw: string;
    }
  | {
      valid: false;
      error: string;
    };

export function parseKeywordSpotlightsInput(
  value: string,
): KeywordSpotlightsParseResult {
  const lines = value.split(/\r?\n/);
  const terms: string[] = [];
  const seen = new Set<string>();

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    if (trimmed.length < MIN_KEYWORD_SPOTLIGHT_LENGTH) {
      return {
        valid: false,
        error: `Spotlight terms must be at least ${MIN_KEYWORD_SPOTLIGHT_LENGTH} characters.`,
      };
    }

    if (trimmed.length > MAX_KEYWORD_SPOTLIGHT_LENGTH) {
      return {
        valid: false,
        error: `Spotlight terms must be ${MAX_KEYWORD_SPOTLIGHT_LENGTH} characters or fewer.`,
      };
    }

    const dedupeKey = trimmed.toLocaleLowerCase();
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    terms.push(trimmed);

    if (terms.length > MAX_KEYWORD_SPOTLIGHT_TERMS) {
      return {
        valid: false,
        error: `You can save at most ${MAX_KEYWORD_SPOTLIGHT_TERMS} spotlight terms.`,
      };
    }
  }

  return {
    valid: true,
    terms,
    raw: terms.join('\n'),
  };
}

export function parseStoredKeywordSpotlights(raw: string | null | undefined): {
  raw: string;
  terms: string[];
} {
  if (typeof raw !== 'string' || !raw.trim()) {
    return { raw: '', terms: [] };
  }

  const lines = raw.split(/\r?\n/);
  const terms: string[] = [];
  const seen = new Set<string>();

  for (const line of lines) {
    const trimmed = line.trim();
    if (
      trimmed.length < MIN_KEYWORD_SPOTLIGHT_LENGTH ||
      trimmed.length > MAX_KEYWORD_SPOTLIGHT_LENGTH
    ) {
      continue;
    }
    const dedupeKey = trimmed.toLocaleLowerCase();
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    terms.push(trimmed);
    if (terms.length >= MAX_KEYWORD_SPOTLIGHT_TERMS) {
      break;
    }
  }

  return {
    raw: terms.join('\n'),
    terms,
  };
}
