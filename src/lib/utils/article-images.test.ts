import { describe, expect, it } from 'vitest';
import {
  extractArticleImages,
  extractFirstContentImageSrc,
} from './article-images';

describe('extractArticleImages', () => {
  it('collects hero and content images without duplicates', () => {
    const images = extractArticleImages({
      articleUrl: 'https://example.com/post',
      heroUrl: 'https://example.com/hero.jpg',
      content:
        '<p>Text</p><img src="https://example.com/hero.jpg"><img src="https://example.com/second.jpg" alt="An example &amp; illustration">',
    });

    expect(images[1]?.alt).toBe('An example & illustration');
    expect(images.map((image) => image.src)).toEqual([
      'https://example.com/hero.jpg',
      'https://example.com/second.jpg',
    ]);
    expect(
      extractFirstContentImageSrc(
        '<img src="" src="https://example.com/first.jpg"><img src="https://example.com/second.jpg">',
      ),
    ).toBe('https://example.com/first.jpg');
    expect(
      extractFirstContentImageSrc(
        '<code><img src="/img/code.jpg"></code><p><img src="/img/real.jpg"></p>',
        'https://example.com/posts/1',
      ),
    ).toBe('https://example.com/img/real.jpg');
  });

  it('extracts markdown, relative, lazy-loaded, and protocol-relative image urls', () => {
    const images = extractArticleImages({
      articleUrl: 'https://example.com/articles/123',
      content:
        '![alt](images/one.png) and ![alt](https://cdn.example.com/two.png)<img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" data-src="/img/three.png" alt="Three"><img data-lazy-src="//cdn.example.com/four.png" alt="Four"><img data-original="/img/five.png" alt="Five">',
    });

    expect(images.map((image) => image.alt)).toEqual([
      'Three',
      'Four',
      'Five',
      'alt',
      'alt',
    ]);
    expect(images.map((image) => image.src)).toEqual([
      'https://example.com/img/three.png',
      'https://cdn.example.com/four.png',
      'https://example.com/img/five.png',
      'https://example.com/articles/images/one.png',
      'https://cdn.example.com/two.png',
    ]);
  });

  it('decodes escaped html image urls (including numeric quote entities) while ignoring lookalike tags and unclosed lines', () => {
    const images = extractArticleImages({
      articleUrl: 'https://example.com/post',
      content:
        '&lt;imgx src="https://example.com/wrong.jpg"&gt;\n' +
        '&lt;img src="https://example.com/unclosed-line.jpg"\n' +
        '&lt;img data-cmp="2 &gt; 1" src="https://example.com/escaped.jpg"&gt;\n' +
        '&lt;img data-cmp=&#34;3 &gt; 2&#34; title=&#x27;4 &gt; 3&#x27; src=&#34;https://example.com/numeric-quotes.jpg&#34;&gt;',
    });

    expect(images.map((image) => image.src)).toEqual([
      'https://example.com/escaped.jpg',
      'https://example.com/numeric-quotes.jpg',
    ]);
  });

  it('skips images inside HTML non-content tags and Markdown inline or fenced code spans', () => {
    const content = [
      '<code><img src="https://example.com/in-code.jpg"></code>',
      '<code>&lt;img src="https://example.com/escaped-in-code.jpg"&gt;</code>',
      '<pre><code><img src="https://example.com/in-pre.jpg"></code></pre>',
      '<script>const tpl = "don\'t <img src=\\"https://example.com/in-script.jpg\\">";</script>',
      '<svg><img src="https://example.com/in-svg.jpg"></svg>',
      '<template><img src="https://example.com/in-template.jpg"></template>',
      '`![inline](https://example.com/inline-code.png)`',
      '```markdown\n![fenced](https://example.com/fenced-code.png)\n```',
      '<p><img src="https://example.com/visible-html.jpg" alt="Visible HTML"></p>',
      '![Visible Markdown](https://example.com/visible-md.png)',
    ].join('\n');

    const images = extractArticleImages({
      articleUrl: 'https://example.com/post',
      content,
    });

    expect(images).toEqual([
      {
        src: 'https://example.com/visible-html.jpg',
        alt: 'Visible HTML',
        source: 'content',
      },
      {
        src: 'https://example.com/visible-md.png',
        alt: 'Visible Markdown',
        source: 'content',
      },
    ]);
  });

  it('handles quoted >, unquoted quote sync, first valid duplicate src, and decodes numeric and named entities once', () => {
    const images = extractArticleImages({
      articleUrl: 'https://example.com/post',
      heroUrl: 'https://example.com/hero.jpg?w=1200&amp;h=630',
      content:
        '<img data-cmp="2 > 1\n3 < 4=" data-x=1"2 3" src="https://example.com/chart.png?a=1&amp;b=2" src="https://example.com/override.png" alt="Q4 &#8212; &apos;Growth&apos; &amp;lt;target&amp;gt;">' +
        '<img src="" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" src="ftp://example.com/unsupported.png" src="https://example.com/recovered.png" src="https://example.com/later.png">',
    });

    expect(images).toEqual([
      {
        src: 'https://example.com/hero.jpg?w=1200&h=630',
        alt: '',
        source: 'hero',
      },
      {
        src: 'https://example.com/chart.png?a=1&b=2',
        alt: "Q4 — 'Growth' &lt;target&gt;",
        source: 'content',
      },
      {
        src: 'https://example.com/recovered.png',
        alt: '',
        source: 'content',
      },
    ]);
  });

  it('recovers from malformed unquoted <, ignores lookalike tags, and strips closed or incomplete DOCTYPE subsets', () => {
    const images = extractArticleImages({
      articleUrl: 'https://example.com/post',
      content:
        '<!DOCTYPE html [ <!ENTITY spoof \'<img src="https://example.com/doctype-spoof.jpg">\'> <!ENTITY cmt "<!--"> ]>' +
        '<!-- <img src="https://example.com/commented.jpg"> ![md](https://example.com/commented-md.png) -->' +
        '<imgx src="https://example.com/lookalike.jpg">' +
        '<p>İstanbul</p><img src="https://example.com/unclosed.jpg" <IMG/src="https://example.com/closed.jpg">',
    });

    expect(images.map((image) => image.src)).toEqual([
      'https://example.com/closed.jpg',
    ]);

    expect(
      extractArticleImages({
        articleUrl: 'https://example.com/post',
        content:
          '<!DOCTYPE html [ <!ENTITY broken "a > b"> <img src="https://example.com/unclosed-doctype.jpg"> ![md](https://example.com/unclosed-doctype.png)',
      }),
    ).toEqual([]);
  });

  it('scans pathological unclosed escaped, HTML, backtick, and Markdown image tokens in linear time', () => {
    const pathological =
      '&lt;img src="x '.repeat(10_000) +
      '\n' +
      '<img '.repeat(10_000) +
      'src="inert\n' +
      '`'.repeat(20_000) +
      '\n' +
      '![alt]('.repeat(5_000) +
      'https://example.com/unclosed "title '.repeat(1_000);

    const start = performance.now();
    const images = extractArticleImages({
      articleUrl: 'https://example.com/post',
      content: pathological,
    });
    const elapsedMs = performance.now() - start;

    expect(images).toEqual([]);
    expect(elapsedMs).toBeLessThan(200);
  });
});
