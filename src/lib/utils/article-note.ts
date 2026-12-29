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

export function insertTimestampIntoNote(
  draft: string,
  token: string,
  selectionStart: number,
  selectionEnd: number,
): { ok: true; value: string; caret: number } | { ok: false; error: string } {
  const length = draft.length;
  const clampedStart = Number.isFinite(selectionStart)
    ? Math.min(Math.max(0, Math.floor(selectionStart)), length)
    : length;
  const clampedEnd = Number.isFinite(selectionEnd)
    ? Math.min(Math.max(clampedStart, Math.floor(selectionEnd)), length)
    : clampedStart;

  const before = draft.slice(0, clampedStart);
  const after = draft.slice(clampedEnd);

  const leadingSpace = before.length > 0 && !/\s$/.test(before) ? ' ' : '';
  const trailingSpace = after.length === 0 || !/^\s/.test(after) ? ' ' : '';

  let insertion = `${leadingSpace}${token}${trailingSpace}`;
  if (
    before.length + insertion.length + after.length > MAX_ARTICLE_NOTE_LENGTH &&
    trailingSpace.length > 0 &&
    before.length + leadingSpace.length + token.length + after.length <=
      MAX_ARTICLE_NOTE_LENGTH
  ) {
    insertion = `${leadingSpace}${token}`;
  }

  const nextDraft = `${before}${insertion}${after}`;
  if (
    nextDraft.length > MAX_ARTICLE_NOTE_LENGTH ||
    normalizeArticleNote(nextDraft).length > MAX_ARTICLE_NOTE_LENGTH
  ) {
    return {
      ok: false,
      error: `Note must be ${MAX_ARTICLE_NOTE_LENGTH} characters or fewer`,
    };
  }

  return {
    ok: true,
    value: nextDraft,
    caret: before.length + insertion.length,
  };
}
