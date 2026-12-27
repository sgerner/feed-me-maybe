export const MAX_ARTICLE_NOTE_LENGTH = 10000;

export function normalizeArticleNote(raw: string): string {
  return raw.replace(/\r\n?/g, '\n').trim();
}

export function validateArticleNote(
  raw: unknown,
): { ok: true; value: string } | { ok: false; error: string } {
  if (typeof raw !== 'string') {
    return { ok: false, error: 'Note must be a string' };
  }
  const normalized = normalizeArticleNote(raw);
  if (normalized.length > MAX_ARTICLE_NOTE_LENGTH) {
    return {
      ok: false,
      error: `Note must be ${MAX_ARTICLE_NOTE_LENGTH} characters or fewer`,
    };
  }
  return { ok: true, value: normalized };
}
