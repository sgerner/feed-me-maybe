import { describe, expect, it } from 'vitest';
import {
  inferBodyOriginFromText,
  isArticleBodyOrigin,
  normalizePersistedBodyOrigin,
  resolveArticleBodyOrigin,
  shouldCrawlArticleBody,
} from './body-origin.ts';

describe('article body_origin provenance helpers', () => {
  it('validates explicit ArticleBodyOrigin values', () => {
    expect(isArticleBodyOrigin('empty')).toBe(true);
    expect(isArticleBodyOrigin('summary')).toBe(true);
    expect(isArticleBodyOrigin('full')).toBe(true);
    expect(isArticleBodyOrigin('crawled')).toBe(true);
    expect(isArticleBodyOrigin('unknown')).toBe(false);
    expect(isArticleBodyOrigin(null)).toBe(false);
  });

  it('infers empty, summary, and full origins from plain text lengths without a 500-char ceiling', () => {
    expect(inferBodyOriginFromText('', '')).toBe('empty');
    expect(inferBodyOriginFromText('   ', null)).toBe('empty');

    const longSummary = 'Long publisher teaser sentence. '.repeat(25);
    expect(longSummary.length).toBeGreaterThan(500);
    expect(inferBodyOriginFromText(longSummary, '')).toBe('summary');
    expect(inferBodyOriginFromText(longSummary, `<p>${longSummary}</p>`)).toBe(
      'summary',
    );

    expect(
      inferBodyOriginFromText(
        'Short teaser.',
        '<p>Short teaser. Full body paragraph with much more detail.</p>',
      ),
    ).toBe('full');
  });

  it('preserves explicit provenance in resolveArticleBodyOrigin and normalizePersistedBodyOrigin', () => {
    const longTeaser = 'Detailed feed excerpt '.repeat(30);
    expect(
      resolveArticleBodyOrigin({
        bodyOrigin: 'summary',
        summary: 'Short',
        content: `<p>${longTeaser}</p>`,
      }),
    ).toBe('summary');
    expect(
      resolveArticleBodyOrigin({
        bodyOrigin: 'crawled',
        summary: longTeaser,
        content: '<p>Concise selector extract</p>',
      }),
    ).toBe('crawled');

    expect(normalizePersistedBodyOrigin('crawled', '', '')).toBe('empty');
    expect(
      normalizePersistedBodyOrigin('summary', 'Short', `<p>${longTeaser}</p>`),
    ).toBe('summary');
    expect(
      normalizePersistedBodyOrigin('crawled', longTeaser, '<p>Short</p>'),
    ).toBe('crawled');
  });

  it('decides crawl eligibility across empty, summary, full, and crawled origins', () => {
    expect(shouldCrawlArticleBody('empty', '')).toBe(true);
    expect(shouldCrawlArticleBody('summary', '')).toBe(true);
    expect(shouldCrawlArticleBody('full', '')).toBe(false);
    expect(shouldCrawlArticleBody('full', 'article.post-body')).toBe(true);
    expect(shouldCrawlArticleBody('crawled', 'article.post-body')).toBe(false);
    expect(
      shouldCrawlArticleBody('crawled', 'article.post-body', { force: true }),
    ).toBe(true);
    expect(shouldCrawlArticleBody('crawled', '', { force: true })).toBe(false);
  });
});
