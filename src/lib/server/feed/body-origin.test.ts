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

  it('classifies trailing ellipses, read-more links, and CMS boilerplate teasers as summary while keeping full multi-paragraph posts as full', () => {
    expect(
      inferBodyOriginFromText(
        '',
        '<p>Short Atom content preview ending with unicode ellipsis…</p>',
      ),
    ).toBe('summary');
    expect(
      inferBodyOriginFromText(
        'Preview',
        '<p>WordPress excerpt paragraph with bracketed entity [&hellip;]</p>',
      ),
    ).toBe('summary');
    expect(
      inferBodyOriginFromText(
        '',
        `<p>${'Longer single-paragraph teaser exceeding 1200 characters. '.repeat(24)}...</p>`,
      ),
    ).toBe('summary');
    expect(
      inferBodyOriginFromText(
        '',
        '<p>Opening teaser paragraph from Ghost.</p><p><a class="read-more" href="https://example.com/post">Continue reading</a></p>',
      ),
    ).toBe('summary');
    expect(
      inferBodyOriginFromText(
        '',
        '<p>Opening teaser paragraph without special classes.</p><p><a href="https://example.com/post">Read the full article →</a></p>',
      ),
    ).toBe('summary');
    expect(
      inferBodyOriginFromText(
        '',
        'Plain text JSON Feed teaser that cuts off mid-thought… Continue reading →',
      ),
    ).toBe('summary');
    expect(
      inferBodyOriginFromText(
        'Excerpt paragraph from WordPress.',
        '<p>Excerpt paragraph from WordPress.</p><p>The post <a href="https://blog.example.com/post">Launch Notes</a> appeared first on <a href="https://blog.example.com">Example Blog</a>.</p>',
      ),
    ).toBe('summary');
    expect(
      inferBodyOriginFromText(
        '',
        '<p>Free preview paragraph for newsletter readers.</p><p>This post is for paying subscribers. Subscribe to continue reading.</p>',
      ),
    ).toBe('summary');
    expect(
      inferBodyOriginFromText(
        '',
        '<p>Article URL: https://example.com/story</p><p>Comments URL: https://news.ycombinator.com/item?id=1</p><p>Points: 42 | # Comments: 19</p>',
      ),
    ).toBe('summary');

    // Full multi-paragraph WordPress article with trailing Yoast attribution footer stays 'full'
    const fullWordPressBody =
      '<p>First complete paragraph detailing the distributed consensus protocol design and failure modes across regions.</p>' +
      '<p>Second complete paragraph walking through formal verification invariants, quorum intersection, and recovery steps.</p>' +
      '<p>Third complete paragraph summarizing production latency measurements and operational lessons learned.</p>' +
      '<p>The post <a href="https://blog.example.com/consensus">Consensus Notes</a> appeared first on <a href="https://blog.example.com">Example Blog</a>.</p>';
    expect(inferBodyOriginFromText('Short summary.', fullWordPressBody)).toBe(
      'full',
    );
  });

  it('promotes multi-block RSS description essays without content:encoded to full while keeping short or single-block descriptions as summary', () => {
    const multiBlockEssay =
      '<p>First paragraph of a self-contained RSS description essay exploring compiler optimizations and memory layout trade-offs in modern runtimes.</p>' +
      '<p>Second paragraph continuing the complete argument with concrete benchmark numbers and register allocation observations.</p>';
    expect(inferBodyOriginFromText(multiBlockEssay, multiBlockEssay)).toBe(
      'full',
    );

    const shortTwoParagraphNote = '<p>Brief update.</p><p>More soon.</p>';
    expect(
      inferBodyOriginFromText(shortTwoParagraphNote, shortTwoParagraphNote),
    ).toBe('summary');

    const singleBlockDescription = `<p>${'Single block RSS description teaser without structural breaks. '.repeat(6)}</p>`;
    expect(
      inferBodyOriginFromText(singleBlockDescription, singleBlockDescription),
    ).toBe('summary');

    // Adversarial unclosed tags containing read-more tokens do not trigger false teaser matches
    const adversarial =
      '<p>Complete article text before malformed tail.</p>' +
      '<a class="read-more" href="https://example.com" '.repeat(20_000);
    expect(inferBodyOriginFromText('', adversarial)).toBe('full');
  });
});
