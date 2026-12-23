import { describe, expect, it } from 'vitest';
import {
  hasNormalizedArticleTag,
  MAX_ARTICLE_TAG_LENGTH,
  MAX_ARTICLE_TAGS_PER_ARTICLE,
  normalizeArticleTagKey,
  normalizeArticleTagLabel,
  normalizeArticleTagList,
  validateArticleTag,
} from './article-tags.ts';

describe('article-tags normalization and validation', () => {
  it('trims and collapses whitespace while preserving display casing', () => {
    expect(normalizeArticleTagLabel('  Q2   Research \t Notes  ')).toBe(
      'Q2 Research Notes',
    );
    expect(normalizeArticleTagKey('  Q2   Research \t Notes  ')).toBe(
      'q2 research notes',
    );
  });

  it('validates tag type, non-empty content, and max length', () => {
    expect(validateArticleTag(123)).toEqual({
      ok: false,
      error: 'Tag must be a string',
    });
    expect(validateArticleTag('   ')).toEqual({
      ok: false,
      error: 'Tag cannot be empty',
    });
    expect(validateArticleTag('a'.repeat(MAX_ARTICLE_TAG_LENGTH))).toEqual({
      ok: true,
      value: {
        tag: 'a'.repeat(MAX_ARTICLE_TAG_LENGTH),
        normalizedTag: 'a'.repeat(MAX_ARTICLE_TAG_LENGTH),
      },
    });
    expect(validateArticleTag('a'.repeat(MAX_ARTICLE_TAG_LENGTH + 1))).toEqual({
      ok: false,
      error: `Tag must be ${MAX_ARTICLE_TAG_LENGTH} characters or fewer`,
    });
  });

  it('deduplicates tag lists case-insensitively and enforces max tag count', () => {
    const deduped = normalizeArticleTagList([
      '  Rust  ',
      'rust',
      'Q2  Research',
      'q2 research',
    ]);
    expect(deduped).toEqual({
      ok: true,
      value: [
        { tag: 'Rust', normalizedTag: 'rust' },
        { tag: 'Q2 Research', normalizedTag: 'q2 research' },
      ],
    });

    const maxTags = Array.from(
      { length: MAX_ARTICLE_TAGS_PER_ARTICLE },
      (_, i) => `tag-${i + 1}`,
    );
    expect(normalizeArticleTagList(maxTags).ok).toBe(true);

    const tooMany = [...maxTags, 'tag-overflow'];
    expect(normalizeArticleTagList(tooMany)).toEqual({
      ok: false,
      error: `An article can have at most ${MAX_ARTICLE_TAGS_PER_ARTICLE} tags`,
    });
  });

  it('matches tags case-insensitively with normalized whitespace', () => {
    expect(hasNormalizedArticleTag(['Rust', 'Q2 Research'], 'rust')).toBe(true);
    expect(
      hasNormalizedArticleTag(['Rust', 'Q2 Research'], '  q2   research '),
    ).toBe(true);
    expect(hasNormalizedArticleTag(['Rust'], 'go')).toBe(false);
    expect(hasNormalizedArticleTag(undefined, 'rust')).toBe(false);
  });
});
