import { describe, expect, it } from 'vitest';
import { parseArticleTags, sanitizeMuteRuleValue } from './article-tags.ts';

describe('sanitizeMuteRuleValue', () => {
  it('strips line breaks and trims surrounding whitespace', () => {
    expect(sanitizeMuteRuleValue('  Alice\r\nBob\nCarol  ')).toBe(
      'Alice Bob Carol',
    );
    expect(sanitizeMuteRuleValue('   \n\r  ')).toBe('');
    expect(sanitizeMuteRuleValue(null)).toBe('');
    expect(sanitizeMuteRuleValue(undefined)).toBe('');
  });
});

describe('parseArticleTags', () => {
  it('parses JSON array strings into trimmed unique tags', () => {
    expect(
      parseArticleTags(
        JSON.stringify(['Tech', ' AI ', 'tech', '', 'Open\nSource']),
      ),
    ).toEqual(['Tech', 'AI', 'Open Source']);
  });

  it('parses comma-separated strings into trimmed unique tags', () => {
    expect(parseArticleTags('Rust, SQLite, rust, , Web')).toEqual([
      'Rust',
      'SQLite',
      'Web',
    ]);
  });

  it('parses string arrays and respects limit', () => {
    expect(parseArticleTags(['One', 'Two', 'Three'], 2)).toEqual([
      'One',
      'Two',
    ]);
  });

  it('returns an empty array for empty, null, or malformed JSON inputs', () => {
    expect(parseArticleTags(null)).toEqual([]);
    expect(parseArticleTags(undefined)).toEqual([]);
    expect(parseArticleTags('   ')).toEqual([]);
    expect(parseArticleTags('[invalid json')).toEqual([]);
  });
});
