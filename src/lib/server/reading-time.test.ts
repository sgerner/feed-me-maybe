import { describe, expect, it } from 'vitest';
import {
  CJK_CHARS_PER_MINUTE,
  estimateReadingTimeMinutes,
  MIN_EFFECTIVE_WORD_COUNT,
  normalizeReadingTimeMinutes,
  WORDS_PER_MINUTE,
} from '#lib/server/reading-time.ts';
import { formatReadingTimeMinutes } from '#lib/utils/format.ts';

function repeatWords(count: number, word = 'article'): string {
  return Array.from({ length: count }, () => word).join(' ');
}

describe('reading-time helper', () => {
  it('suppresses estimates for empty and summary body origins', () => {
    const longHtml = `<p>${repeatWords(450)}</p>`;
    expect(estimateReadingTimeMinutes(longHtml, 'empty')).toBeNull();
    expect(estimateReadingTimeMinutes(longHtml, 'summary')).toBeNull();
    expect(estimateReadingTimeMinutes(longHtml, '')).toBeNull();
    expect(estimateReadingTimeMinutes('', 'full')).toBeNull();
    expect(estimateReadingTimeMinutes('   ', 'crawled')).toBeNull();
    expect(estimateReadingTimeMinutes(null, 'full')).toBeNull();
  });

  it('suppresses short bodies under 80 effective words and rounds up to at least 1 min at 80+ words', () => {
    expect(
      estimateReadingTimeMinutes(
        `<p>${repeatWords(MIN_EFFECTIVE_WORD_COUNT - 1)}</p>`,
        'full',
      ),
    ).toBeNull();
    expect(
      estimateReadingTimeMinutes(
        `<p>${repeatWords(MIN_EFFECTIVE_WORD_COUNT)}</p>`,
        'full',
      ),
    ).toBe(1);
    expect(
      estimateReadingTimeMinutes(
        `<p>${repeatWords(WORDS_PER_MINUTE)}</p>`,
        'crawled',
      ),
    ).toBe(1);
    expect(
      estimateReadingTimeMinutes(
        `<p>${repeatWords(WORDS_PER_MINUTE + 1)}</p>`,
        'full',
      ),
    ).toBe(2);
    expect(
      estimateReadingTimeMinutes(
        `<p>${repeatWords(WORDS_PER_MINUTE * 6)}</p>`,
        'crawled',
      ),
    ).toBe(6);
  });

  it('strips HTML tags, comments, script, and style blocks and decodes entities before counting', () => {
    const hiddenScript = `<script>const x = "${repeatWords(500)}";</script>`;
    const hiddenStyle = `<style>.body::after { content: "${repeatWords(500)}"; }</style>`;
    const comment = `<!-- ${repeatWords(500)} -->`;
    const shortVisible = `<p>${repeatWords(40)} &amp; &ldquo;quoted&rdquo;</p>`;

    expect(
      estimateReadingTimeMinutes(
        `${hiddenScript}${hiddenStyle}${comment}${shortVisible}`,
        'full',
      ),
    ).toBeNull();

    const longWithEntities = `<article>${hiddenScript}${hiddenStyle}<p>${repeatWords(224)} rock&nbsp;&amp;&nbsp;roll</p></article>`;
    expect(estimateReadingTimeMinutes(longWithEntities, 'full')).toBe(2);
  });

  it('counts CJK characters at 500 characters per minute and handles mixed Latin + CJK text', () => {
    const shortCjk = `<p>${'漢'.repeat(170)}</p>`;
    expect(estimateReadingTimeMinutes(shortCjk, 'full')).toBeNull();

    const oneMinCjk = `<p>${'漢'.repeat(CJK_CHARS_PER_MINUTE)}</p>`;
    expect(estimateReadingTimeMinutes(oneMinCjk, 'full')).toBe(1);

    const twoMinCjk = `<p>${'あ'.repeat(CJK_CHARS_PER_MINUTE + 1)}</p>`;
    expect(estimateReadingTimeMinutes(twoMinCjk, 'crawled')).toBe(2);

    const mixedHangulAndEnglish = `<p>${repeatWords(150, 'system')} ${'한'.repeat(250)}</p>`;
    // 150 / 225 (0.667) + 250 / 500 (0.5) = 1.167 -> ceil = 2
    expect(estimateReadingTimeMinutes(mixedHangulAndEnglish, 'full')).toBe(2);
  });

  it('normalizes and formats positive integer reading time values', () => {
    expect(normalizeReadingTimeMinutes(6)).toBe(6);
    expect(normalizeReadingTimeMinutes(0)).toBeNull();
    expect(normalizeReadingTimeMinutes(-3)).toBeNull();
    expect(normalizeReadingTimeMinutes(2.5)).toBeNull();
    expect(normalizeReadingTimeMinutes(null)).toBeNull();
    expect(normalizeReadingTimeMinutes(undefined)).toBeNull();

    expect(formatReadingTimeMinutes(1)).toBe('1 min read');
    expect(formatReadingTimeMinutes(6)).toBe('6 min read');
    expect(formatReadingTimeMinutes(0)).toBeNull();
    expect(formatReadingTimeMinutes(-1)).toBeNull();
    expect(formatReadingTimeMinutes(1.5)).toBeNull();
    expect(formatReadingTimeMinutes(null)).toBeNull();
    expect(formatReadingTimeMinutes(undefined)).toBeNull();
  });
});
