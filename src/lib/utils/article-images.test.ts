import { describe, expect, it } from 'vitest';
import { extractArticleImages } from './article-images';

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
  });

  it('extracts markdown, relative, lazy-loaded, and protocol-relative image urls', () => {
    const images = extractArticleImages({
      articleUrl: 'https://example.com/articles/123',
      content:
        '![alt](images/one.png) and ![alt](https://cdn.example.com/two.png)<img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" data-src="/img/three.png" alt="Three"><img data-lazy-src="//cdn.example.com/four.png" alt="Four">',
    });

    expect(images.map((image) => image.alt)).toEqual([
      'Three',
      'Four',
      'alt',
      'alt',
    ]);
    expect(images.map((image) => image.src)).toEqual([
      'https://example.com/img/three.png',
      'https://cdn.example.com/four.png',
      'https://example.com/articles/images/one.png',
      'https://cdn.example.com/two.png',
    ]);
  });

  it('decodes escaped html image urls', () => {
    const images = extractArticleImages({
      articleUrl: 'https://example.com/post',
      content: '&lt;img src="https://example.com/escaped.jpg"&gt;',
    });

    expect(images.map((image) => image.src)).toEqual([
      'https://example.com/escaped.jpg',
    ]);
  });

  it('handles quoted >, keeps the first duplicate src, and decodes numeric and named entities once', () => {
    const images = extractArticleImages({
      articleUrl: 'https://example.com/post',
      heroUrl: 'https://example.com/hero.jpg?w=1200&amp;h=630',
      content:
        '<img data-cmp="2 > 1" src="https://example.com/chart.png?a=1&amp;b=2" src="https://example.com/override.png" alt="Q4 &#8212; &apos;Growth&apos; &amp;lt;target&amp;gt;">',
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
    ]);
  });
});
