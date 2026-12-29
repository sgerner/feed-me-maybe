import { describe, expect, it } from 'vitest';
import {
  MAX_ARTICLE_NOTE_LENGTH,
  insertTimestampIntoNote,
  normalizeArticleNote,
  validateArticleNote,
} from './article-note.ts';

describe('article-note utilities', () => {
  it('normalizes and validates article notes', () => {
    expect(normalizeArticleNote('  hello\r\nworld  ')).toBe('hello\nworld');
    expect(validateArticleNote('ok')).toEqual({ ok: true, value: 'ok' });
    expect(validateArticleNote(123)).toEqual({
      ok: false,
      error: 'Note must be a string',
    });
    expect(
      validateArticleNote('x'.repeat(MAX_ARTICLE_NOTE_LENGTH + 1)),
    ).toEqual({
      ok: false,
      error: `Note must be ${MAX_ARTICLE_NOTE_LENGTH} characters or fewer`,
    });
  });

  it('inserts timestamps with clean surrounding spacing and caret position', () => {
    expect(insertTimestampIntoNote('', '[14:32]', 0, 0)).toEqual({
      ok: true,
      value: '[14:32] ',
      caret: 8,
    });

    expect(insertTimestampIntoNote('Great quote', '[14:32]', 11, 11)).toEqual({
      ok: true,
      value: 'Great quote [14:32] ',
      caret: 20,
    });

    expect(insertTimestampIntoNote('Line 1\n', '[14:32]', 7, 7)).toEqual({
      ok: true,
      value: 'Line 1\n[14:32] ',
      caret: 15,
    });

    // Mid-text before a space does not duplicate the space
    expect(insertTimestampIntoNote('Hello world', '[4:15]', 5, 5)).toEqual({
      ok: true,
      value: 'Hello [4:15] world',
      caret: 12,
    });

    // Mid-text replacing a selection
    expect(insertTimestampIntoNote('Hello world', '[1:02:30]', 6, 11)).toEqual({
      ok: true,
      value: 'Hello [1:02:30] ',
      caret: 16,
    });
  });

  it('respects MAX_ARTICLE_NOTE_LENGTH when inserting timestamps', () => {
    const token = '[14:32]'; // length 7
    // Exactly fits when dropping trailing space (9992 + ' ' + '[14:32]' = 10000)
    const exactDraft = 'a'.repeat(MAX_ARTICLE_NOTE_LENGTH - token.length - 1);
    const exactResult = insertTimestampIntoNote(
      exactDraft,
      token,
      exactDraft.length,
      exactDraft.length,
    );
    expect(exactResult).toEqual({
      ok: true,
      value: `${exactDraft} ${token}`,
      caret: MAX_ARTICLE_NOTE_LENGTH,
    });

    // Over limit by 1 character -> rejected cleanly without truncation
    const tooLongDraft = 'a'.repeat(MAX_ARTICLE_NOTE_LENGTH - token.length);
    expect(
      insertTimestampIntoNote(
        tooLongDraft,
        token,
        tooLongDraft.length,
        tooLongDraft.length,
      ),
    ).toEqual({
      ok: false,
      error: `Note must be ${MAX_ARTICLE_NOTE_LENGTH} characters or fewer`,
    });
  });
});
