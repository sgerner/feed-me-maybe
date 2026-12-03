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

  it('decodes escaped html image urls while ignoring lookalike tags and unclosed lines', () => {
    const images = extractArticleImages({
      articleUrl: 'https://example.com/post',
      content:
        '&lt;imgx src="https://example.com/wrong.jpg"&gt;\n' +
        '&lt;img src="https://example.com/unclosed-line.jpg"\n' +
        '&lt;img data-cmp="2 &gt; 1" src="https://example.com/escaped.jpg"&gt;',
    });

    expect(images.map((image) => image.src)).toEqual([
      'https://example.com/escaped.jpg',
    ]);
  });

  it('handles quoted >, keeps the first valid duplicate src, and decodes numeric and named entities once', () => {
    const images = extractArticleImages({
      articleUrl: 'https://example.com/post',
      heroUrl: 'https://example.com/hero.jpg?w=1200&amp;h=630',
      content:
        '<img data-cmp="2 > 1" src="https://example.com/chart.png?a=1&amp;b=2" src="https://example.com/override.png" alt="Q4 &#8212; &apos;Growth&apos; &amp;lt;target&amp;gt;">' +
        '<img src="" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" src="https://example.com/recovered.png" src="https://example.com/later.png">',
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
        '<!DOCTYPE html [ <!ENTITY spoof \'<img src="https://example.com/doctype-spoof.jpg">\'> ]>' +
        '<!-- <img src="https://example.com/commented.jpg"> -->' +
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
          '<!DOCTYPE html [ <!ENTITY broken "a > b"> <img src="https://example.com/unclosed-doctype.jpg">',
      }),
    ).toEqual([]);
  });

  it('scans pathological unclosed escaped, HTML, and Markdown image tokens in linear time', () => {
    const pathological =
      '&lt;img src="x '.repeat(10_000) +
      '\n' +
      '<img '.repeat(10_000) +
      'src="inert\n' +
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
