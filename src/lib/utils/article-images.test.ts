import { describe, expect, it } from 'vitest';
import { extractArticleImages, shouldShowArticleHero } from './article-images';
import { formatContent, renderContent } from './format';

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

  it('extracts <picture><source srcset>, ignores non-image <source> MIME types, and captures <figcaption>', () => {
    const content = `
      <figure>
        <picture>
          <source srcset="/media/clip.mp4 1920w" type="video/mp4">
          <source srcset="/img/chart-400.webp 400w, //cdn.example.com/chart-1200.webp 1200w" type="image/webp">
          <img src="/img/chart-160.jpg" srcset="/img/chart-320.jpg 320w" alt="Quarterly chart">
        </picture>
        <figcaption>Figure 1: <em>Quarterly</em> revenue &amp; margin</figcaption>
      </figure>
    `;

    const images = extractArticleImages({
      articleUrl: 'https://example.com/posts/q3',
      content,
    });

    expect(images).toHaveLength(1);
    expect(images[0]).toEqual({
      src: 'https://cdn.example.com/chart-1200.webp',
      alt: 'Quarterly chart',
      caption: 'Figure 1: Quarterly revenue & margin',
      matchUrls: [
        'https://cdn.example.com/chart-1200.webp',
        'https://example.com/img/chart-400.webp',
        'https://example.com/img/chart-320.jpg',
        'https://example.com/img/chart-160.jpg',
      ],
      source: 'content',
    });
  });

  it('upgrades standalone image links, preserves non-image linkHref, and skips icons inside text links', () => {
    const content = [
      '<p><a href="https://example.com/author"><img src="/icons/avatar.png" alt=""> Jane Doe</a></p>',
      '<figure><a href="/photos/full-res.jpg"><img src="/photos/thumb.jpg" alt="Mountain ridge"></a><figcaption>Tap to inspect full resolution</figcaption></figure>',
      '<p><a href="https://example.com/interactive-dashboard"><img src="/img/dashboard-preview.png" alt="Interactive dashboard"></a></p>',
      '[![Markdown zoom](/img/md-thumb.png)](/img/md-full.png)',
    ].join('\n');

    const rendered = renderContent(content, 'https://example.com/blog/entry');
    expect(rendered).toContain(
      'href="https://example.com/photos/full-res.jpg"',
    );
    expect(rendered).toContain('data-image-link="true"');
    expect((rendered.match(/data-image-link="true"/g) ?? []).length).toBe(2);

    const renderedMarkdown = formatContent(
      '[![Markdown zoom](/img/md-thumb.png)](/img/md-full.png)',
      'https://example.com/blog/entry',
    );
    expect(renderedMarkdown).toContain('data-image-link="true"');

    const images = extractArticleImages({
      articleUrl: 'https://example.com/blog/entry',
      content,
    });

    expect(images).toEqual([
      {
        src: 'https://example.com/photos/full-res.jpg',
        alt: 'Mountain ridge',
        caption: 'Tap to inspect full resolution',
        matchUrls: [
          'https://example.com/photos/full-res.jpg',
          'https://example.com/photos/thumb.jpg',
        ],
        source: 'content',
      },
      {
        src: 'https://example.com/img/dashboard-preview.png',
        alt: 'Interactive dashboard',
        linkHref: 'https://example.com/interactive-dashboard',
        matchUrls: ['https://example.com/img/dashboard-preview.png'],
        source: 'content',
      },
      {
        src: 'https://example.com/img/md-full.png',
        alt: 'Markdown zoom',
        matchUrls: [
          'https://example.com/img/md-full.png',
          'https://example.com/img/md-thumb.png',
        ],
        source: 'content',
      },
    ]);
  });

  it('strips CDN sizing query parameters during deduplication while keeping identity parameters distinct', () => {
    const deduped = extractArticleImages({
      articleUrl: 'https://example.com/post',
      heroUrl: 'https://cdn.example.com/lead.jpg?w=640&fit=crop&auto=format',
      content:
        '<figure><img src="https://cdn.example.com/lead.jpg?w=1600&amp;q=85" alt="Lead photo"><figcaption>Lead caption</figcaption></figure>',
    });

    expect(deduped).toEqual([
      {
        src: 'https://cdn.example.com/lead.jpg?w=1600&q=85',
        alt: 'Lead photo',
        caption: 'Lead caption',
        matchUrls: [
          'https://cdn.example.com/lead.jpg?w=640&fit=crop&auto=format',
          'https://cdn.example.com/lead.jpg?w=1600&q=85',
        ],
        source: 'hero',
      },
    ]);
    expect(
      shouldShowArticleHero({
        articleUrl: 'https://example.com/post',
        heroUrl: 'https://cdn.example.com/lead.jpg?w=640&fit=crop&auto=format',
        content:
          '<p><a href="https://example.com/bio"><img src="/avatar.png"> Byline</a></p><picture><source srcset="https://cdn.example.com/lead.webp 1200w" type="image/webp"><img src="https://cdn.example.com/lead.jpg?w=400"></picture>',
      }),
    ).toBe(false);

    const distinctById = extractArticleImages({
      articleUrl: 'https://example.com/post',
      heroUrl: 'https://example.com/media/image.php?id=1&w=800',
      content:
        '<img src="https://example.com/media/image.php?id=2&amp;w=800" alt="Second item">',
    });

    expect(distinctById.map((image) => image.src)).toEqual([
      'https://example.com/media/image.php?id=1&w=800',
      'https://example.com/media/image.php?id=2&w=800',
    ]);
    expect(
      shouldShowArticleHero({
        articleUrl: 'https://example.com/post',
        heroUrl: 'https://example.com/media/image.php?id=1&w=800',
        content:
          '<img src="https://example.com/media/image.php?id=2&amp;w=800" alt="Second item">',
      }),
    ).toBe(true);
  });
});
