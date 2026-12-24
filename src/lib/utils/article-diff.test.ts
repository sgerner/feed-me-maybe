import { describe, expect, it } from 'vitest';
import {
  ARTICLE_REVISION_MIN_CHAR_DIFF,
  computeParagraphWordDiff,
  computeWordDiff,
  extractNormalizedParagraphs,
  measureNormalizedTextDiffChars,
  normalizeRevisionText,
  shouldRecordArticleRevision,
} from './article-diff';

describe('article-diff utilities', () => {
  it('normalizes HTML tags, non-text blocks, entities, and whitespace', () => {
    const raw =
      '<style>.ad { display:none; }</style><p>Hello &amp;   <b>welcome</b>&#160;to&nbsp;the&mdash;story!</p><script>alert(1)</script>';
    expect(normalizeRevisionText(raw)).toBe(
      'Hello & welcome to the\u2014story!',
    );
  });

  it('extracts normalized paragraphs across block tags and blank lines', () => {
    const html =
      '<p>First paragraph.</p><div>Second <em>paragraph</em>.</div><br><p>Third paragraph.</p>';
    expect(extractNormalizedParagraphs(html)).toEqual([
      'First paragraph.',
      'Second paragraph.',
      'Third paragraph.',
    ]);
  });

  it('computes word-level additions, removals, and equal spans', () => {
    const tokens = computeWordDiff(
      'City approves new transit budget',
      'City approves revised regional transit budget today',
    );
    expect(
      tokens
        .filter((token) => token.type !== 'added')
        .map((token) => token.text)
        .join(''),
    ).toBe('City approves new transit budget');
    expect(
      tokens
        .filter((token) => token.type !== 'removed')
        .map((token) => token.text)
        .join(''),
    ).toBe('City approves revised regional transit budget today');
    expect(
      tokens
        .filter((token) => token.type === 'removed')
        .map((token) => token.text.trim())
        .filter(Boolean),
    ).toEqual(['new']);
    expect(
      tokens
        .filter((token) => token.type === 'added')
        .map((token) => token.text.trim())
        .filter(Boolean),
    ).toEqual(['revised', 'regional', 'today']);
  });

  it('handles empty and identical inputs cleanly', () => {
    expect(computeWordDiff('', '')).toEqual([]);
    expect(computeWordDiff('<p>Same</p>', '  Same  ')).toEqual([
      { type: 'equal', text: 'Same' },
    ]);
    expect(computeWordDiff('', 'Added words')).toEqual([
      { type: 'added', text: 'Added words' },
    ]);
    expect(computeWordDiff('Removed words', '')).toEqual([
      { type: 'removed', text: 'Removed words' },
    ]);
  });

  it('falls back gracefully when token pairs exceed max LCS cells', () => {
    const prev = Array.from({ length: 80 }, (_, i) => `oldword${i}`).join(' ');
    const next = Array.from({ length: 80 }, (_, i) => `newword${i}`).join(' ');
    const tokens = computeWordDiff(prev, next, 100);
    expect(tokens.some((token) => token.type === 'removed')).toBe(true);
    expect(tokens.some((token) => token.type === 'added')).toBe(true);
    expect(
      tokens
        .filter((token) => token.type !== 'removed')
        .map((token) => token.text)
        .join(''),
    ).toBe(next);
  });

  it('aligns unchanged paragraphs and diffs only edited paragraphs', () => {
    const prev =
      '<p>Opening paragraph stays identical.</p><p>Initial estimate was 10 million dollars.</p><p>Closing paragraph stays identical.</p>';
    const next =
      '<p>Opening paragraph stays identical.</p><p>Revised estimate was 18 million dollars after review.</p><p>Closing paragraph stays identical.</p>';
    const paragraphs = computeParagraphWordDiff(prev, next);
    expect(paragraphs).toHaveLength(3);
    expect(paragraphs[0].hasChanges).toBe(false);
    expect(paragraphs[1].hasChanges).toBe(true);
    expect(paragraphs[1].tokens).toEqual([
      { type: 'removed', text: 'Initial' },
      { type: 'added', text: 'Revised' },
      { type: 'equal', text: ' estimate was ' },
      { type: 'removed', text: '10' },
      { type: 'added', text: '18' },
      { type: 'equal', text: ' million dollars' },
      { type: 'added', text: ' after review' },
      { type: 'equal', text: '.' },
    ]);
    expect(paragraphs[2].hasChanges).toBe(false);
  });

  it('preserves raw angle brackets from decoded entities as plain text tokens without HTML interpretation', () => {
    const tokens = computeWordDiff(
      'Check &lt;script&gt;old&lt;/script&gt;',
      'Check &lt;img src=x onerror=alert(1)&gt;',
    );
    const reconstructedCurrent = tokens
      .filter((t) => t.type !== 'removed')
      .map((t) => t.text)
      .join('');
    expect(reconstructedCurrent).toBe('Check <img src=x onerror=alert(1)>');
  });

  it('ignores markup-only and sub-threshold changes while detecting >50 char edits and title edits', () => {
    const baseBody =
      '<p>The council met Tuesday evening to review the municipal water plan for the upcoming fiscal year.</p>';

    // Markup/whitespace noise only -> 0 char diff
    const noisyBody =
      '<div class="article"><p>The council met Tuesday evening   to review the municipal water plan for the upcoming fiscal year.</p><img src="https://tracker.example/pixel.gif" width="1" height="1" /></div>';
    expect(measureNormalizedTextDiffChars(baseBody, noisyBody)).toBe(0);
    expect(
      shouldRecordArticleRevision(
        { title: 'Water Plan', content: baseBody },
        { title: 'Water Plan', content: noisyBody },
      ),
    ).toBe(false);

    // Exactly 50 chars added -> not strictly greater than 50
    const fiftyCharAddition =
      ' ' + 'a'.repeat(ARTICLE_REVISION_MIN_CHAR_DIFF - 1);
    expect(
      shouldRecordArticleRevision(
        { title: 'Water Plan', content: baseBody },
        {
          title: 'Water Plan',
          content: `${baseBody}<p>${fiftyCharAddition}</p>`,
        },
      ),
    ).toBe(false);

    // 51+ chars added -> triggers revision
    const substantiveAddition =
      '<p>Officials also announced a new rebate program for residents installing smart irrigation controllers.</p>';
    expect(
      shouldRecordArticleRevision(
        { title: 'Water Plan', content: baseBody },
        { title: 'Water Plan', content: `${baseBody}${substantiveAddition}` },
      ),
    ).toBe(true);

    // Same length but >50 chars replaced -> triggers revision
    const sameLengthReplacement =
      '<p>Committee members adjourned Wednesday morning after rejecting the regional transit bond proposal completely.</p>';
    expect(
      shouldRecordArticleRevision(
        { title: 'Water Plan', content: baseBody },
        { title: 'Water Plan', content: sameLengthReplacement },
      ),
    ).toBe(true);

    // Title edit -> triggers revision even when body is unchanged
    expect(
      shouldRecordArticleRevision(
        { title: 'Water Plan Approved', content: baseBody },
        { title: 'Water Plan Delayed Until Fall', content: baseBody },
      ),
    ).toBe(true);

    // Placeholder title filled in -> does not trigger revision on its own
    expect(
      shouldRecordArticleRevision(
        { title: 'Untitled', content: baseBody },
        { title: 'Water Plan Approved', content: baseBody },
      ),
    ).toBe(false);
  });
});
