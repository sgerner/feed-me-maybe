import http from 'node:http';
import { render } from 'svelte/server';
import { describe, expect, it, vi } from 'vitest';
import {
  createTestDb,
  insertTestArticle,
  insertTestFeed,
} from '#lib/server/db/test-db.ts';
import {
  type ArticleImageItem,
  extractArticleImages,
  extractFirstContentImageSrc,
  isImageTargetUrl,
  normalizeArticleImageUrl,
  normalizeImageTitleText,
  resolveArticleImageCaption,
  shouldShowArticleHero,
} from './article-images';
import { formatContent, renderContent } from './format';

const mockPage = vi.hoisted(() => ({
  url: new URL('http://127.0.0.1/articles/test-article'),
  data: {
    userId: 'admin',
    sessionId: 'test-session',
  } as Record<string, unknown>,
}));

vi.mock('$app/state', () => ({
  page: mockPage,
}));

vi.mock('$app/navigation', () => ({
  beforeNavigate: vi.fn(),
  goto: vi.fn(),
  invalidate: vi.fn(),
  refreshAll: vi.fn(),
}));

import ReaderPage from '../../routes/articles/[id]/+page.svelte';
import LoginPage from '../../routes/login/+page.svelte';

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

  it('decodes escaped html image urls (including numeric quote entities) and escaped figure/picture/anchor markup with quote-aware &gt; and &lt; restart', () => {
    const images = extractArticleImages({
      articleUrl: 'https://example.com/post',
      content: [
        '&lt;imgx src="https://example.com/wrong.jpg"&gt;',
        '&lt;img src="https://example.com/unclosed-line.jpg"',
        '&lt;img data-cmp="2 &gt; 1" src="https://example.com/escaped.jpg"&gt;',
        '&lt;img data-cmp=&#34;3 &gt; 2&#34; title=&#x27;4 &gt; 3&#x27; src=&#34;https://example.com/numeric-quotes.jpg&#34;&gt;',
        '&lt;img data-cmp="2 &gt; 1" alt="Say &quot;2 &gt; 1&quot;" src="https://example.com/escaped-gt-raw-quote.jpg"&gt;',
        '&lt;img alt=&quot;It&#39;s 2 &gt; 1&quot; src=&quot;https://example.com/escaped-gt-entity-quote.jpg&quot;&gt;',
        '&lt;img data-broken &lt;img src="https://example.com/escaped-restarted.jpg" alt="Escaped restart"&gt;',
        '&lt;img data-broken <img src="https://example.com/raw-after-escaped.jpg" alt="Raw after escaped"> &gt;',
        '&lt;a href="/author"&gt;&lt;img src="/icons/escaped-avatar.png"&gt; Escaped Author&lt;/a&gt;',
        '&lt;a href="/photos/escaped-full.png"&gt;&lt;img src="/photos/escaped-thumb.png" alt="Escaped linked"&gt;&lt;/a&gt;',
        '&lt;figure&gt;&lt;picture&gt;&lt;source srcset="/img/escaped-hi.webp 1200w" type="image/webp"&gt;&lt;img src="/img/escaped-lo.jpg" alt="Escaped pic"&gt;&lt;/picture&gt;&lt;figcaption&gt;Escaped &amp; caption&lt;/figcaption&gt;&lt;/figure&gt;',
      ].join('\n'),
    });

    expect(images).toEqual([
      {
        src: 'https://example.com/escaped.jpg',
        alt: '',
        matchUrls: ['https://example.com/escaped.jpg'],
        source: 'content',
      },
      {
        src: 'https://example.com/numeric-quotes.jpg',
        alt: '',
        title: '4 > 3',
        matchUrls: ['https://example.com/numeric-quotes.jpg'],
        source: 'content',
      },
      {
        src: 'https://example.com/escaped-gt-raw-quote.jpg',
        alt: 'Say "2 > 1"',
        matchUrls: ['https://example.com/escaped-gt-raw-quote.jpg'],
        source: 'content',
      },
      {
        src: 'https://example.com/escaped-gt-entity-quote.jpg',
        alt: "It's 2 > 1",
        matchUrls: ['https://example.com/escaped-gt-entity-quote.jpg'],
        source: 'content',
      },
      {
        src: 'https://example.com/escaped-restarted.jpg',
        alt: 'Escaped restart',
        matchUrls: ['https://example.com/escaped-restarted.jpg'],
        source: 'content',
      },
      {
        src: 'https://example.com/raw-after-escaped.jpg',
        alt: 'Raw after escaped',
        matchUrls: ['https://example.com/raw-after-escaped.jpg'],
        source: 'content',
      },
      {
        src: 'https://example.com/photos/escaped-full.png',
        fallbackSrc: 'https://example.com/photos/escaped-thumb.png',
        alt: 'Escaped linked',
        matchUrls: [
          'https://example.com/photos/escaped-full.png',
          'https://example.com/photos/escaped-thumb.png',
        ],
        source: 'content',
      },
      {
        src: 'https://example.com/img/escaped-hi.webp',
        fallbackSrc: 'https://example.com/img/escaped-lo.jpg',
        alt: 'Escaped pic',
        caption: 'Escaped & caption',
        matchUrls: [
          'https://example.com/img/escaped-hi.webp',
          'https://example.com/img/escaped-lo.jpg',
        ],
        source: 'content',
      },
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
        matchUrls: ['https://example.com/visible-html.jpg'],
        source: 'content',
      },
      {
        src: 'https://example.com/visible-md.png',
        alt: 'Visible Markdown',
        matchUrls: ['https://example.com/visible-md.png'],
        source: 'content',
      },
    ]);
  });

  it('requires whitespace or slash after <img and &lt;img and supports quote-aware attributes', () => {
    const images = extractArticleImages({
      articleUrl: 'https://example.com/post',
      content: [
        '<imgx src="https://example.com/not-img.jpg">',
        '&lt;imgx src="https://example.com/not-escaped-img.jpg"&gt;',
        '<IMG/src=\'https://example.com/slash-delim.jpg\' alt="A > B &amp; C < D"/>',
        '&LT;IMG loading="lazy" SRC=&quot;https://example.com/upper-escaped.jpg&quot; ALT=&quot;Upper&quot;&GT;',
      ].join(' '),
    });

    expect(images).toEqual([
      {
        src: 'https://example.com/slash-delim.jpg',
        alt: 'A > B & C < D',
        matchUrls: ['https://example.com/slash-delim.jpg'],
        source: 'content',
      },
      {
        src: 'https://example.com/upper-escaped.jpg',
        alt: 'Upper',
        matchUrls: ['https://example.com/upper-escaped.jpg'],
        source: 'content',
      },
    ]);
  });

  it('preserves placeholder fallback priority across src, data-src, data-lazy-src, and data-original', () => {
    const images = extractArticleImages({
      articleUrl: 'https://example.com/post',
      content: [
        '<img src="https://example.com/direct.jpg" data-src="https://example.com/ignored.jpg">',
        '<img src="data:image/png;base64,AAA" data-src="https://example.com/from-data-src.jpg" data-lazy-src="https://example.com/ignored-lazy.jpg">',
        '<img src="blob:https://example.com/123" data-src="data:image/gif;base64,BBB" data-lazy-src="https://example.com/from-lazy-src.jpg" data-original="https://example.com/ignored-original.jpg">',
        '<img src="about:blank" data-original="https://example.com/from-original.jpg">',
        '<img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=">',
      ].join(''),
    });

    expect(images.map((image) => image.src)).toEqual([
      'https://example.com/direct.jpg',
      'https://example.com/from-data-src.jpg',
      'https://example.com/from-lazy-src.jpg',
      'https://example.com/from-original.jpg',
    ]);
  });

  it('extracts markdown images with optional titles, ignores code spans, and recovers cleanly from unclosed delimiters', () => {
    const content = [
      '&lt;img src="https://example.com/unclosed-line-one.jpg"',
      '&lt;img src="https://example.com/line-two.jpg" alt="Line Two"&gt;',
      '<img data-broken <img src="https://example.com/restarted.jpg" alt="Restarted">',
      '`![InlineCode](https://example.com/ignored-inline.png)`',
      '```\n![FencedCode](https://example.com/ignored-fenced.png)\n```',
      '<figure><picture><source srcset="https://cdn.example.com/recovered-1200.webp 1200w" <source srcset="https://cdn.example.com/valid-1200.webp 1200w" type="image/webp"><img src="https://example.com/fallback.jpg" alt="Recovered pic"></picture><figcaption>Recovered caption</figcaption></figure>',
      '![Titled &amp; Quoted](https://example.com/titled.png " Diagram title ")',
      '![EmptyTitle](https://example.com/empty-title.png "")',
      '[![LinkedTitle](https://example.com/linked-thumb.png "Thumb")](https://example.com/linked-full.png "Full")',
      '![unclosed-bracket without close',
      `${'![prefix'.repeat(200)}] ![AfterBracket](https://example.com/after-bracket.png)`,
      '<img src="https://example.com/unclosed-eof.jpg"',
    ].join('\n');

    const images = extractArticleImages({
      articleUrl: 'https://example.com/post',
      content,
    });

    expect(images).toEqual([
      {
        src: 'https://example.com/line-two.jpg',
        alt: 'Line Two',
        matchUrls: ['https://example.com/line-two.jpg'],
        source: 'content',
      },
      {
        src: 'https://example.com/restarted.jpg',
        alt: 'Restarted',
        matchUrls: ['https://example.com/restarted.jpg'],
        source: 'content',
      },
      {
        src: 'https://cdn.example.com/valid-1200.webp',
        fallbackSrc: 'https://example.com/fallback.jpg',
        alt: 'Recovered pic',
        caption: 'Recovered caption',
        matchUrls: [
          'https://cdn.example.com/valid-1200.webp',
          'https://example.com/fallback.jpg',
        ],
        source: 'content',
      },
      {
        src: 'https://example.com/titled.png',
        alt: 'Titled & Quoted',
        title: 'Diagram title',
        matchUrls: ['https://example.com/titled.png'],
        source: 'content',
      },
      {
        src: 'https://example.com/empty-title.png',
        alt: 'EmptyTitle',
        matchUrls: ['https://example.com/empty-title.png'],
        source: 'content',
      },
      {
        src: 'https://example.com/linked-full.png',
        fallbackSrc: 'https://example.com/linked-thumb.png',
        alt: 'LinkedTitle',
        title: 'Thumb',
        matchUrls: [
          'https://example.com/linked-full.png',
          'https://example.com/linked-thumb.png',
        ],
        source: 'content',
      },
      {
        src: 'https://example.com/after-bracket.png',
        alt: 'AfterBracket',
        matchUrls: ['https://example.com/after-bracket.png'],
        source: 'content',
      },
    ]);

    const markdownWithCodeHtml = [
      '<!-- <img src="https://example.com/commented-before-md-code.jpg"> -->',
      'Example inline `<img src="https://example.com/in-md-inline.jpg">` snippet.',
      '```html',
      '<img src="https://example.com/in-md-fence.jpg">',
      '```',
      '![Real Diagram](https://example.com/real-md-diagram.png)',
    ].join('\n');
    expect(
      extractArticleImages({
        articleUrl: 'https://example.com/post',
        content: markdownWithCodeHtml,
      }).map((img) => img.src),
    ).toEqual(['https://example.com/real-md-diagram.png']);
  });

  it('handles malformed and duplicate attributes, single-pass entity decoding, DOCTYPE internal subsets, context recovery, and bounded figure nesting', () => {
    expect(
      normalizeArticleImageUrl(
        'https://example.com/img.jpg?tag=&amp;lt;b&amp;gt;',
        'https://example.com/post',
      ),
    ).toBe('https://example.com/img.jpg?tag=&lt;b&gt;');
    expect(
      normalizeArticleImageUrl('\u0001#frag', 'https://example.com/post'),
    ).toBeNull();
    expect(normalizeArticleImageUrl('ht\u0001tp://[invalid', '')).toBeNull();

    const doctypeAndMalformedContent = [
      '<!DOCTYPE html [ <!ENTITY cmp "1 > 0"> <!ENTITY cmt "<!--"> <!ENTITY spoof \'<img src="https://example.com/doctype-spoof.jpg"> ![md](https://example.com/doctype-md.png)\'> ]>',
      '<!-- <img src="https://example.com/commented.jpg"> ![md](https://example.com/commented-md.png) -->',
      '<!bogus "unclosed> <img src="https://example.com/after-bogus.jpg">',
      '<script>const tpl = "<script> <img title=\\"unclosed>";</script>',
      '<code>&lt;img src="https://example.com/escaped-in-code.jpg"&gt;</code>',
      '<p>İstanbul a <! b</p>',
      '<img src="https://example.com/unclosed-turkish.jpg" <IMG/src="https://example.com/first-dup.jpg" src="https://example.com/second-dup.jpg" alt="First alt" alt="Second alt">',
      '<img data-cmp="2 > 1\n3 < 4=" data-x=1"2 3" src="" src="   " src="data:image/gif;base64,AAA" src="javascript:void(0)" src="ftp://example.com/unsupported.png" src="#frag" src="https://example.com/recovered-dup.png" src="https://example.com/later-dup.png">',
      '&lt;img data-cmp=&#34;3 &gt; 2&#34; title=&#x27;4 &gt; 3&#x27; src=&#34;https://example.com/numeric-quotes.jpg&#34;&gt;',
      '<img @src="https://example.com/at-src.jpg" [src]="https://example.com/bracket-src.jpg" =src="https://example.com/eq-src.jpg" "stray" = src="https://example.com/real-prefixed.jpg">',
      '<img src="#" data-src="javascript:alert(1)" data-lazy-src="/img/lazy-after-hash.jpg">',
      '<img srcset="" srcset="/img/srcset-good.webp 800w" srcset="/img/srcset-later.webp 1600w">',
      '<img src="https://example.com/single-decode.jpg?label=&amp;lt;x&amp;gt;" alt="Q4 &#8212; &apos;Growth&apos; &amp;lt;target&amp;gt;">',
      '<picture><source srcset="/img/unclosed-pic-hi.webp 1200w" type="image/webp"><img src="/img/unclosed-pic-lo.jpg"><img src="/img/after-unclosed-pic.jpg">',
      '<a href="" href="javascript:void(0)" href="/photos/unclosed-anchor-full.jpg"><img src="/photos/unclosed-anchor-thumb.jpg" alt="Unclosed anchor"><p>Body paragraph after unclosed anchor</p>',
      '<a name="legacy-fig"><img src="/img/legacy-named.png" alt="Legacy named"> Accompanying text</a>',
      '<!DOCTYPE html [ <!ENTITY unclosed "x > y"> <img src="https://example.com/after-unclosed-doctype.jpg"> ![md](https://example.com/after-unclosed-doctype-md.png)',
    ].join('\n');

    const extracted = extractArticleImages({
      articleUrl: 'https://example.com/blog/post',
      content: doctypeAndMalformedContent,
    });

    expect(extracted.map((img) => img.src)).toEqual([
      'https://example.com/after-bogus.jpg',
      'https://example.com/first-dup.jpg',
      'https://example.com/recovered-dup.png',
      'https://example.com/numeric-quotes.jpg',
      'https://example.com/real-prefixed.jpg',
      'https://example.com/img/lazy-after-hash.jpg',
      'https://example.com/img/srcset-good.webp',
      'https://example.com/single-decode.jpg?label=&lt;x&gt;',
      'https://example.com/img/unclosed-pic-hi.webp',
      'https://example.com/img/after-unclosed-pic.jpg',
      'https://example.com/photos/unclosed-anchor-full.jpg',
      'https://example.com/img/legacy-named.png',
    ]);
    expect(extracted[1]?.alt).toBe('First alt');
    expect(extracted[7]?.alt).toBe("Q4 — 'Growth' &lt;target&gt;");

    const deepFigures =
      '<figure>'.repeat(120) +
      '<img src="https://example.com/deep-figure.jpg" alt="Deep">' +
      '<figcaption>Deep caption</figcaption>' +
      '</figure>'.repeat(120);
    const deepImages = extractArticleImages({
      articleUrl: 'https://example.com/post',
      content: deepFigures,
    });
    expect(deepImages).toEqual([
      {
        src: 'https://example.com/deep-figure.jpg',
        alt: 'Deep',
        caption: 'Deep caption',
        matchUrls: ['https://example.com/deep-figure.jpg'],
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
        matchUrls: ['https://example.com/hero.jpg?w=1200&h=630'],
        source: 'hero',
      },
      {
        src: 'https://example.com/chart.png?a=1&b=2',
        alt: "Q4 — 'Growth' &lt;target&gt;",
        matchUrls: ['https://example.com/chart.png?a=1&b=2'],
        source: 'content',
      },
      {
        src: 'https://example.com/recovered.png',
        alt: '',
        matchUrls: ['https://example.com/recovered.png'],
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
      fallbackSrc: 'https://example.com/img/chart-160.jpg',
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
        fallbackSrc: 'https://example.com/photos/thumb.jpg',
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
        fallbackSrc: 'https://example.com/img/md-thumb.png',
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

  it('shares linear first-image lookup via extractFirstContentImageSrc and deduplicates reader hero SSR', () => {
    expect(extractFirstContentImageSrc(null)).toBeNull();
    expect(extractFirstContentImageSrc('')).toBeNull();
    expect(
      extractFirstContentImageSrc(
        '<imgx src="https://example.com/nope.jpg"><img src="data:image/gif;base64,AAA" data-original="/images/lead.jpg">',
      ),
    ).toBe('/images/lead.jpg');
    expect(
      extractFirstContentImageSrc(
        [
          '<!-- <img src="https://example.com/commented.jpg"> -->',
          '<code><img src="https://example.com/in-code.jpg"></code>',
          '<template><img src="https://example.com/in-template.jpg"></template>',
          '<img><img src="   "><img src="javascript:alert(1)"><img src="#anchor">',
          '<a href="https://example.com/author"><img src="/icons/avatar.png"> Author</a>',
          '<img src="" src="https://example.com/first-usable.jpg" src="https://example.com/second-usable.jpg">',
        ].join(''),
        'https://example.com/articles/1',
      ),
    ).toBe('https://example.com/first-usable.jpg');
    expect(
      extractFirstContentImageSrc(
        '<picture><source srcset="/img/lead-1600.avif 1600w" type="image/avif"><img src="/img/lead-400.jpg"></picture>',
        'https://example.com/posts/1',
      ),
    ).toBe('https://example.com/img/lead-1600.avif');
    expect(
      extractFirstContentImageSrc(
        '<a href="/photos/hi-res.jpg"><img src="/photos/thumb.jpg"></a>',
        'https://example.com/posts/1',
      ),
    ).toBe('https://example.com/photos/hi-res.jpg');
    expect(
      extractFirstContentImageSrc(
        'Lead paragraph ![Hero](https://example.com/lead.png "Hero title") and ![Second](https://example.com/second.png)',
      ),
    ).toBe('https://example.com/lead.png');
    expect(
      extractFirstContentImageSrc(
        '[![Zoom](/img/thumb.png "Thumb")](/img/full.png "Full")',
        'https://example.com/posts/1',
      ),
    ).toBe('https://example.com/img/full.png');

    const earlyExitPayload =
      '<p><img src="https://example.com/early.jpg"></p>' +
      '<img '.repeat(24000) +
      '![a'.repeat(24000);
    const earlyStart = performance.now();
    expect(extractFirstContentImageSrc(earlyExitPayload)).toBe(
      'https://example.com/early.jpg',
    );
    expect(
      shouldShowArticleHero({
        articleUrl: 'https://example.com/post',
        heroUrl: 'https://example.com/early.jpg?w=600',
        content: earlyExitPayload,
      }),
    ).toBe(false);
    expect(performance.now() - earlyStart).toBeLessThan(50);

    mockPage.url = new URL('http://127.0.0.1/articles/art-dedup');
    const duplicateHeroRender = render(ReaderPage, {
      props: {
        data: {
          article: {
            id: 'art-dedup',
            url: 'https://publisher.example/posts/1',
            title: 'Duplicate Hero Story',
            image_url: 'https://cdn.publisher.example/media/hero.jpg?w=1200',
            content:
              '<p><img src="https://cdn.publisher.example/media/hero.jpg?w=640" alt="Hero alt"></p><p>Body text</p>',
          },
        },
      },
    });
    expect(duplicateHeroRender.body).not.toContain(
      'aria-label="Open article image"',
    );

    const distinctHeroRender = render(ReaderPage, {
      props: {
        data: {
          article: {
            id: 'art-distinct',
            url: 'https://publisher.example/posts/2',
            title: 'Distinct Hero Story',
            image_url: 'https://publisher.example/hero.jpg',
            content:
              '<p><img src="https://publisher.example/diagram.jpg" alt="Diagram"></p>',
          },
        },
      },
    });
    expect(distinctHeroRender.body).toContain(
      'aria-label="Open article image"',
    );
  });

  it('renders GET /articles/[id] in linear time on unclosed &lt;img, <img, <!--, ![a, [![a, trailing ], and trailing " inputs without stalling concurrent GET /login', async () => {
    const N_SMALL = 6000;
    const N_LARGE = 24000;
    const entityItem = {
      image: 'https://publisher.example/hero.jpg',
      content_html: `<p>${'&lt;img '.repeat(N_LARGE)}</p>`,
    };
    const markdownItem = {
      image: 'https://publisher.example/hero.jpg',
      content_html: `<p>${'![a'.repeat(N_LARGE)}</p>`,
    };
    const entityItemSmall = `<p>${'&lt;img '.repeat(N_SMALL)}</p>`;
    const markdownItemSmall = `<p>${'![a'.repeat(N_SMALL)}</p>`;
    const rawImgLarge = `<p>${'<img '.repeat(N_LARGE)}</p>`;
    const unclosedCommentLarge = `<p>${'<!-- '.repeat(N_LARGE)}</p>`;
    const trailingBracketLarge = `<p>${'![a'.repeat(N_LARGE)}]</p>`;
    const trailingQuoteLarge = `<p>${'![a](x'.repeat(N_LARGE)} "</p>`;
    const linkedMarkdownLarge = `<p>${'[![a'.repeat(N_LARGE)}]</p>`;
    const unclosedBackticksLarge = `<p>${'`a'.repeat(N_LARGE)}\`${'![a'.repeat(1000)}</p>`;
    const escapedUnclosedQuoteRestartLarge = `<p>&lt;img a="${'&lt;img '.repeat(N_LARGE)}&gt;</p>`;
    const escapedRepeatedUnclosedQuotesLarge = `<p>${'&lt;img a="'.repeat(N_LARGE)}&gt;</p>`;

    for (const adversarial of [
      rawImgLarge,
      unclosedCommentLarge,
      trailingBracketLarge,
      trailingQuoteLarge,
      linkedMarkdownLarge,
      unclosedBackticksLarge,
      escapedUnclosedQuoteRestartLarge,
      escapedRepeatedUnclosedQuotesLarge,
    ]) {
      const start = performance.now();
      expect(extractFirstContentImageSrc(adversarial)).toBeNull();
      expect(
        shouldShowArticleHero({
          articleUrl: 'https://publisher.example/post',
          heroUrl: 'https://publisher.example/hero.jpg',
          content: adversarial,
        }),
      ).toBe(true);
      expect(
        extractArticleImages({
          articleUrl: 'https://publisher.example/post',
          heroUrl: 'https://publisher.example/hero.jpg',
          content: adversarial,
        }).map((img) => img.src),
      ).toEqual(['https://publisher.example/hero.jpg']);
      expect(performance.now() - start).toBeLessThan(150);
    }

    const testDb = createTestDb('feed-me-maybe-article-images-redos-');
    try {
      const { load: loadArticle } =
        await import('../../routes/articles/[id]/+page.server');
      const { load: loadLogin } =
        await import('../../routes/login/+page.server');

      const db = testDb.db;
      const now = Date.now();
      const feedId = insertTestFeed(db, {
        id: 'feed-redos',
        title: 'ReDoS Regression Feed',
        now,
      });

      const fixtures = [
        { id: 'entity-small', content: entityItemSmall },
        { id: 'entity-large', content: entityItem.content_html },
        { id: 'markdown-small', content: markdownItemSmall },
        { id: 'markdown-large', content: markdownItem.content_html },
      ];

      for (const item of fixtures) {
        insertTestArticle(db, {
          id: item.id,
          feedId,
          url: `https://publisher.example/posts/${item.id}`,
          title: `Story ${item.id}`,
          summary: 'Short summary',
          content: item.content,
          imageUrl: entityItem.image,
          now,
        });
      }

      const server = http.createServer((req, res) => {
        void (async () => {
          const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
          if (req.method === 'GET' && reqUrl.pathname === '/login') {
            const data = await loadLogin({
              cookies: { get: () => undefined },
              url: reqUrl,
            } as unknown as Parameters<typeof loadLogin>[0]);
            const rendered = render(LoginPage, {
              props: { data: data as never, form: null },
            });
            res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
            res.end(rendered.body);
            return;
          }

          if (
            req.method === 'GET' &&
            reqUrl.pathname.startsWith('/articles/')
          ) {
            const id = reqUrl.pathname.slice('/articles/'.length);
            mockPage.url = reqUrl;
            const data = await loadArticle({
              params: { id },
              locals: { sessionId: 'sess-redos' },
              url: reqUrl,
            } as unknown as Parameters<typeof loadArticle>[0]);
            const rendered = render(ReaderPage, {
              props: { data: data as never },
            });
            res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
            res.end(rendered.body);
            return;
          }

          res.writeHead(404);
          res.end();
        })().catch((error) => {
          res.writeHead(500);
          res.end(String(error));
        });
      });

      await new Promise<void>((resolve) => {
        server.listen(0, '127.0.0.1', () => resolve());
      });

      try {
        const address = server.address();
        const port = typeof address === 'object' && address ? address.port : 0;

        const requestPath = (pathname: string) =>
          new Promise<{ statusCode?: number; elapsedMs: number; body: string }>(
            (resolve, reject) => {
              const startedAt = performance.now();
              const req = http.get(
                `http://127.0.0.1:${port}${pathname}`,
                (res) => {
                  const chunks: Buffer[] = [];
                  res.on('data', (chunk: Buffer) => chunks.push(chunk));
                  res.on('end', () => {
                    resolve({
                      statusCode: res.statusCode,
                      elapsedMs: performance.now() - startedAt,
                      body: Buffer.concat(chunks).toString('utf8'),
                    });
                  });
                },
              );
              req.on('error', reject);
            },
          );

        // Warm up JIT and Svelte SSR
        await requestPath('/articles/entity-small');
        await requestPath('/articles/markdown-small');
        await requestPath('/login');

        const median = (values: number[]) =>
          [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];

        for (const kind of ['entity', 'markdown'] as const) {
          const smallSamples: number[] = [];
          const largeSamples: number[] = [];

          for (let run = 0; run < 5; run += 1) {
            const smallRes = await requestPath(`/articles/${kind}-small`);
            expect(smallRes.statusCode).toBe(200);
            expect(smallRes.body).toContain('aria-label="Open article image"');
            expect(smallRes.elapsedMs).toBeLessThan(150);
            smallSamples.push(smallRes.elapsedMs);

            const largeRes = await requestPath(`/articles/${kind}-large`);
            expect(largeRes.statusCode).toBe(200);
            expect(largeRes.body).toContain('aria-label="Open article image"');
            expect(largeRes.elapsedMs).toBeLessThan(150);
            largeSamples.push(largeRes.elapsedMs);
          }

          const ratio =
            median(largeSamples) / Math.max(median(smallSamples), 1);
          expect(ratio).toBeLessThan(8);
        }

        for (const kind of ['entity', 'markdown'] as const) {
          const [articleRes, loginRes] = await Promise.all([
            requestPath(`/articles/${kind}-large`),
            requestPath('/login'),
          ]);

          expect(articleRes.statusCode).toBe(200);
          expect(articleRes.elapsedMs).toBeLessThan(150);
          expect(loginRes.statusCode).toBe(200);
          expect(loginRes.elapsedMs).toBeLessThan(150);
        }
      } finally {
        await new Promise<void>((resolve, reject) => {
          server.close((err) => (err ? reject(err) : resolve()));
        });
      }
    } finally {
      testDb.cleanup();
    }
  });

  it('preserves inline fallbackSrc across srcset, <picture>, standalone image links, and canonical deduplication upgrades', () => {
    expect(isImageTargetUrl('https://cdn.example.com/diagram.webp')).toBe(true);
    expect(
      isImageTargetUrl('https://cdn.example.com/media/render?id=9&fm=png'),
    ).toBe(true);
    expect(isImageTargetUrl('https://example.com/articles/overview')).toBe(
      false,
    );

    const upgradedItems: ArticleImageItem[] = extractArticleImages({
      articleUrl: 'https://example.com/posts/offline-diagrams',
      heroUrl: 'https://cdn.example.com/lead.png?w=600',
      content: [
        '<picture><source srcset="https://cdn.example.com/lead.png?w=2400 2400w" type="image/png"><img src="https://cdn.example.com/lead.png?w=800" alt="Lead architecture"></picture>',
        '<img src="https://cdn.example.com/responsive-400.jpg" srcset="https://cdn.example.com/responsive-400.jpg 400w, https://cdn.example.com/responsive-1600.jpg 1600w" alt="Responsive chart">',
        '<a href="/assets/topology-full.png"><img src="/assets/topology-inline.png" alt="Topology"></a>',
        '[![Latency heatmap](/assets/heatmap-inline.png)](/assets/heatmap-full.png)',
        '<img src="https://cdn.example.com/plain-inline.png" alt="Plain inline">',
      ].join('\n'),
    });

    expect(upgradedItems).toEqual([
      {
        src: 'https://cdn.example.com/lead.png?w=2400',
        fallbackSrc: 'https://cdn.example.com/lead.png?w=800',
        alt: 'Lead architecture',
        matchUrls: [
          'https://cdn.example.com/lead.png?w=600',
          'https://cdn.example.com/lead.png?w=2400',
          'https://cdn.example.com/lead.png?w=800',
        ],
        source: 'hero',
      },
      {
        src: 'https://cdn.example.com/responsive-1600.jpg',
        fallbackSrc: 'https://cdn.example.com/responsive-400.jpg',
        alt: 'Responsive chart',
        matchUrls: [
          'https://cdn.example.com/responsive-1600.jpg',
          'https://cdn.example.com/responsive-400.jpg',
        ],
        source: 'content',
      },
      {
        src: 'https://example.com/assets/topology-full.png',
        fallbackSrc: 'https://example.com/assets/topology-inline.png',
        alt: 'Topology',
        matchUrls: [
          'https://example.com/assets/topology-full.png',
          'https://example.com/assets/topology-inline.png',
        ],
        source: 'content',
      },
      {
        src: 'https://cdn.example.com/plain-inline.png',
        alt: 'Plain inline',
        matchUrls: ['https://cdn.example.com/plain-inline.png'],
        source: 'content',
      },
      {
        src: 'https://example.com/assets/heatmap-full.png',
        fallbackSrc: 'https://example.com/assets/heatmap-inline.png',
        alt: 'Latency heatmap',
        matchUrls: [
          'https://example.com/assets/heatmap-full.png',
          'https://example.com/assets/heatmap-inline.png',
        ],
        source: 'content',
      },
    ]);

    // Reverse canonical deduplication: high-res heroUrl paired with smaller inline content <img> records inline fallbackSrc
    const heroHigherRes = extractArticleImages({
      articleUrl: 'https://example.com/posts/reverse-dedupe',
      heroUrl: 'https://cdn.example.com/cover.jpg?w=2400',
      content:
        '<p><img src="https://cdn.example.com/cover.jpg?w=640" alt="Cover diagram"></p>',
    });
    expect(heroHigherRes).toEqual([
      {
        src: 'https://cdn.example.com/cover.jpg?w=2400',
        fallbackSrc: 'https://cdn.example.com/cover.jpg?w=640',
        alt: 'Cover diagram',
        matchUrls: [
          'https://cdn.example.com/cover.jpg?w=2400',
          'https://cdn.example.com/cover.jpg?w=640',
        ],
        source: 'hero',
      },
    ]);
  });

  it('extracts and normalizes HTML and Markdown image titles and merges title during deduplication', () => {
    const images = extractArticleImages({
      articleUrl: 'https://xkcd.com/927/',
      heroUrl: 'https://imgs.xkcd.com/comics/standards.png?w=600',
      content: [
        '<img src="https://imgs.xkcd.com/comics/standards.png?w=1200" alt="Standards" title="  Fortunately, the charging one\n\t has been solved &amp; standardized.  ">',
        '<img src="https://example.com/whitespace-only.png" alt="Blank" title="   \n\t  ">',
        '![Panel](https://example.com/md-double.png "  Hover  note &quot;two&quot;  ")',
        "![Single](https://example.com/md-single.png 'Single quoted \\'note\\'')",
        '[![Comic](https://example.com/md-linked.png "Linked punchline")](https://example.com/comic-page)',
      ].join('\n'),
    });

    expect(images).toEqual([
      {
        src: 'https://imgs.xkcd.com/comics/standards.png?w=1200',
        alt: 'Standards',
        title: 'Fortunately, the charging one has been solved & standardized.',
        matchUrls: [
          'https://imgs.xkcd.com/comics/standards.png?w=600',
          'https://imgs.xkcd.com/comics/standards.png?w=1200',
        ],
        source: 'hero',
      },
      {
        src: 'https://example.com/whitespace-only.png',
        alt: 'Blank',
        matchUrls: ['https://example.com/whitespace-only.png'],
        source: 'content',
      },
      {
        src: 'https://example.com/md-double.png',
        alt: 'Panel',
        title: 'Hover note "two"',
        matchUrls: ['https://example.com/md-double.png'],
        source: 'content',
      },
      {
        src: 'https://example.com/md-single.png',
        alt: 'Single',
        title: "Single quoted 'note'",
        matchUrls: ['https://example.com/md-single.png'],
        source: 'content',
      },
      {
        src: 'https://example.com/md-linked.png',
        alt: 'Comic',
        title: 'Linked punchline',
        linkHref: 'https://example.com/comic-page',
        matchUrls: ['https://example.com/md-linked.png'],
        source: 'content',
      },
    ]);
  });

  it('resolves image caption priority across figcaption, title, and alt with whitespace normalization', () => {
    expect(normalizeImageTitleText('  Line one\n\t line two  ')).toBe(
      'Line one line two',
    );
    expect(
      resolveArticleImageCaption({
        caption: 'Figure 1',
        title: 'Hover punchline',
        alt: 'Alt text',
      }),
    ).toBe('Figure 1 — Hover punchline');
    expect(
      resolveArticleImageCaption({
        caption: '  Same   Caption ',
        title: 'same caption',
        alt: 'Alt text',
      }),
    ).toBe('Same Caption');
    expect(
      resolveArticleImageCaption({
        caption: '',
        title: 'Fortunately, the charging one has been solved.',
        alt: 'Standards',
      }),
    ).toBe('Fortunately, the charging one has been solved.');
    expect(
      resolveArticleImageCaption({
        caption: '   ',
        title: '  ',
        alt: 'Fallback alt text',
      }),
    ).toBe('Fallback alt text');
    expect(
      resolveArticleImageCaption({
        caption: 'Only figcaption',
        alt: 'Alt text',
      }),
    ).toBe('Only figcaption');
  });
});
