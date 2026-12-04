import { describe, expect, it } from 'vitest';
import {
  inferBodyOriginFromText,
  resolveArticleBodyOrigin,
  shouldCrawlArticleBody,
} from './body-origin';

describe('article body origin classification and selector crawl gating', () => {
  it('classifies escaped generics, JSX snippets, and open dialogs as non-empty text via tag-first stripHtml', () => {
    expect(
      inferBodyOriginFromText('', '<pre><code>&lt;Button /&gt;</code></pre>'),
    ).toBe('full');
    expect(
      inferBodyOriginFromText(
        'Short intro',
        '<p>Short intro and <code>Vec&lt;String&gt;</code> comparison notes.</p>',
      ),
    ).toBe('full');
    expect(inferBodyOriginFromText('', '<div>   </div>')).toBe('empty');
  });

  it('normalizes legacy provenance tokens and gates full-body crawls on cssSelector or removeSelector', () => {
    expect(
      resolveArticleBodyOrigin({
        bodyOrigin: 'extracted',
        summary: 'Teaser',
        content: '<p>Full text</p>',
      }),
    ).toBe('crawled');
    expect(
      resolveArticleBodyOrigin({
        contentSource: 'feed_full',
        summary: 'Same length',
        content: '<p>Same length</p>',
      }),
    ).toBe('full');
    expect(
      resolveArticleBodyOrigin({
        contentSource: 'feed_excerpt',
        summary: '',
        content: '<p>Excerpt</p>',
      }),
    ).toBe('summary');

    expect(shouldCrawlArticleBody('empty')).toBe(true);
    expect(shouldCrawlArticleBody('summary')).toBe(true);
    expect(shouldCrawlArticleBody('full')).toBe(false);
    expect(shouldCrawlArticleBody('full', 'article.post-body')).toBe(true);
    expect(shouldCrawlArticleBody('full', '', '.newsletter-cta')).toBe(true);
    expect(
      shouldCrawlArticleBody('crawled', 'article.post-body', '.newsletter-cta'),
    ).toBe(false);
  });
});
