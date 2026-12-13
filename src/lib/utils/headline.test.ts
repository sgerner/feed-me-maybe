import { describe, expect, it } from 'vitest';
import {
  deduplicateCardSummary,
  deriveItemHeadline,
  MAX_DERIVED_HEADLINE_LENGTH,
} from '#lib/utils/headline.ts';

describe('deriveItemHeadline', () => {
  it('preserves explicit non-empty titles untouched', () => {
    expect(
      deriveItemHeadline({
        title: '  SQLite full-text search tricks for local web apps  ',
        summaryHtml: '<p>Exploring FTS5 indexing and ranking results.</p>',
      }),
    ).toBe('SQLite full-text search tricks for local web apps');
  });

  it('derives the full post when short and single-sentence', () => {
    expect(
      deriveItemHeadline({
        title: '',
        summaryHtml:
          '<p>Spent the morning debugging a sneaky DNS caching bug and finally found the culprit.</p>',
      }),
    ).toBe(
      'Spent the morning debugging a sneaky DNS caching bug and finally found the culprit.',
    );
  });

  it('stops at the first sentence when short and followed by more text', () => {
    expect(
      deriveItemHeadline({
        title: '',
        summaryHtml:
          '<p>We just shipped a faster timeline indexing pipeline for federated instances. Memory usage dropped significantly on medium servers and backfill queues now drain in under two minutes.</p>',
      }),
    ).toBe(
      'We just shipped a faster timeline indexing pipeline for federated instances.',
    );
  });

  it('stops at the first paragraph or line break when reasonably complete', () => {
    expect(
      deriveItemHeadline({
        title: '',
        summaryHtml:
          '<p>Quick update on the federated search rollout</p><p>Everything is back online with lower p95 latency.</p>',
      }),
    ).toBe('Quick update on the federated search rollout');

    expect(
      deriveItemHeadline({
        title: '',
        summaryPlain:
          '   First line of a microblog post\nSecond line with extra context that should stay in summary',
      }),
    ).toBe('First line of a microblog post');
  });

  it('collapses very short leading lines into the following text', () => {
    expect(
      deriveItemHeadline({
        title: '',
        summaryHtml: '<p>Update:<br/>We shipped v2.4 with faster indexing.</p>',
      }),
    ).toBe('Update: We shipped v2.4 with faster indexing.');
  });

  it('does not break early on abbreviations or version numbers', () => {
    expect(
      deriveItemHeadline({
        title: '',
        summaryPlain:
          'Dr. Ada Lovelace released v1.2 of the analytical engine compiler today. Benchmarks look great.',
      }),
    ).toBe(
      'Dr. Ada Lovelace released v1.2 of the analytical engine compiler today.',
    );
  });

  it('clips cleanly on a word boundary near 90 characters with a trailing ellipsis', () => {
    const longPost =
      'This is a long microblog entry without any early sentence punctuation that keeps describing the deployment architecture and queue tuning in considerable detail';
    const headline = deriveItemHeadline({
      title: '',
      summaryPlain: longPost,
    });
    expect(headline.endsWith('…')).toBe(true);
    expect(headline.length).toBeLessThanOrEqual(MAX_DERIVED_HEADLINE_LENGTH);
    expect(headline).toBe(
      'This is a long microblog entry without any early sentence punctuation that keeps…',
    );
  });

  it('decodes HTML entities and ignores script/style tags', () => {
    expect(
      deriveItemHeadline({
        title: '',
        summaryHtml:
          '<style>.x{color:red}</style><p>Fish &amp; Chips &mdash; &ldquo;best&rdquo; in town &lt;3&#33;</p>',
      }),
    ).toBe('Fish & Chips — “best” in town <3!');
  });

  it('handles CJK sentence boundaries and clips CJK text cleanly without spaces', () => {
    const cjkTwoSentences =
      '今日は分散タイムラインの検索インデックスを大幅に高速化しました。メモリ使用量も約半分に削減されています。';
    expect(
      deriveItemHeadline({
        title: '',
        summaryPlain: cjkTwoSentences,
      }),
    ).toBe('今日は分散タイムラインの検索インデックスを大幅に高速化しました。');

    const longCjk =
      '日本語のテキストで句読点がない長い投稿を九十文字付近で綺麗に切り詰めるテストケースです'.repeat(
        3,
      );
    const clipped = deriveItemHeadline({
      title: '',
      summaryPlain: longCjk,
    });
    expect(clipped.endsWith('…')).toBe(true);
    expect(Array.from(clipped).length).toBeLessThanOrEqual(
      MAX_DERIVED_HEADLINE_LENGTH,
    );
  });

  it('preserves multi-codepoint emoji and ZWJ grapheme clusters at clip boundaries', () => {
    const prefix = 'a'.repeat(88);
    const headline = deriveItemHeadline({
      title: '',
      summaryPlain: `${prefix}👨‍👩‍👧‍👦🚀extra`,
    });
    expect(headline.endsWith('…')).toBe(true);
    // Must not contain unpaired UTF-16 surrogates
    expect(
      /[\uD800-\uDFFF]/.test(
        headline.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, ''),
      ),
    ).toBe(false);
    expect(headline).toBe(`${prefix}👨‍👩‍👧‍👦…`);
  });

  it('falls back to author, then host, then Untitled when body has no text', () => {
    expect(
      deriveItemHeadline({
        title: '',
        summaryHtml:
          '<p><img src="https://cdn.example/photo.jpg" alt="Sunset" /></p>',
        author: '@juliaevans',
        url: 'https://mastodon.social/@juliaevans/12345',
      }),
    ).toBe('Post by @juliaevans');

    expect(
      deriveItemHeadline({
        title: '',
        summaryHtml: '<p><img src="https://cdn.example/photo.jpg" /></p>',
        url: 'https://www.mastodon.social/@juliaevans/12345',
      }),
    ).toBe('Post from mastodon.social');

    expect(
      deriveItemHeadline({
        title: '',
        summaryHtml: '',
        contentHtml: '',
      }),
    ).toBe('Untitled');
  });
});

describe('deduplicateCardSummary', () => {
  it('omits the summary when it matches the headline verbatim', () => {
    expect(
      deduplicateCardSummary(
        'Spent the morning debugging a sneaky DNS caching bug and finally found the culprit.',
        '<p>Spent the morning debugging a sneaky DNS caching bug and finally found the culprit.</p>',
      ),
    ).toBe('');
  });

  it('trims the repeated opening sentence and keeps remaining text', () => {
    expect(
      deduplicateCardSummary(
        'We just shipped a faster timeline indexing pipeline for federated instances.',
        '<p>We just shipped a faster timeline indexing pipeline for federated instances. Memory usage dropped significantly on medium servers and backfill queues now drain in under two minutes.</p>',
      ),
    ).toBe(
      'Memory usage dropped significantly on medium servers and backfill queues now drain in under two minutes.',
    );
  });

  it('trims the repeated prefix for ellipsis-clipped headlines and prepends an ellipsis', () => {
    expect(
      deduplicateCardSummary(
        'This is a long microblog entry without any early sentence punctuation that keeps…',
        '<p>This is a long microblog entry without any early sentence punctuation that keeps describing the deployment architecture.</p>',
      ),
    ).toBe('… describing the deployment architecture.');
  });

  it('does not strip partial word prefixes for short titles', () => {
    const html = '<p>Going to the store today for fresh coffee.</p>';
    expect(deduplicateCardSummary('Go', html)).toBe(html);
  });

  it('preserves unrelated summaries with their inline HTML formatting intact', () => {
    const html =
      '<p>Exploring <code>FTS5</code> indexing, prefix queries, and ranking results.</p>';
    expect(
      deduplicateCardSummary(
        'SQLite full-text search tricks for local web apps',
        html,
      ),
    ).toBe(html);
  });

  it('escapes HTML characters in trimmed remainder text', () => {
    expect(
      deduplicateCardSummary(
        'First sentence is complete.',
        '<p>First sentence is complete. Use &lt;script&gt; carefully &amp; safely.</p>',
      ),
    ).toBe('Use &lt;script&gt; carefully &amp; safely.');
  });
});
