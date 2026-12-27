import { parseHTML } from 'linkedom';
import { describe, expect, it } from 'vitest';
import {
  buildArticleMarkdownFilename,
  serializeArticleToMarkdown,
  type ArticleMarkdownInput,
} from '#lib/utils/article-markdown.ts';
import { formatContent, sanitizeHtml } from '#lib/utils/format.ts';

function parseHtmlWithLinkedom(html: string): Document {
  return parseHTML(html).document as unknown as Document;
}

function serialize(input: ArticleMarkdownInput): string {
  return serializeArticleToMarkdown(input, {
    parseHtml: parseHtmlWithLinkedom,
  });
}

describe('serializeArticleToMarkdown', () => {
  it('prepends a level-1 title and non-empty metadata lines with tracking params stripped', () => {
    const markdown = serialize({
      title: '  Deep Dive:   SQLite WAL  ',
      feedTitle: 'Systems Weekly',
      author: 'Ada Lovelace',
      publishedAt: Date.UTC(2026, 2, 15, 14, 30, 0),
      canonicalUrl:
        'https://example.com/posts/sqlite-wal?id=42&utm_source=rss&fbclid=abc123',
      contentSource: 'full',
      html: '<p>Hello world.</p>',
    });

    expect(markdown).toBe(
      [
        '# Deep Dive: SQLite WAL',
        '',
        '- Source: Systems Weekly',
        '- Author: Ada Lovelace',
        '- Published: 2026-03-15',
        '- URL: https://example.com/posts/sqlite-wal?id=42',
        '',
        'Hello world.',
      ].join('\n'),
    );
  });

  it('omits empty metadata fields and handles empty or summary-only fallback articles', () => {
    expect(
      serialize({
        title: '',
        feedTitle: '   ',
        author: null,
        publishedAt: null,
        canonicalUrl: '',
        html: '',
      }),
    ).toBe('');

    const summaryHtml = formatContent(
      'Short summary with **bold** text and [a link](https://example.com/?utm_medium=email).',
      'https://example.com/',
    );
    const summaryOnly = serialize({
      title: 'Summary Only Post',
      contentSource: 'summary',
      html: summaryHtml,
    });

    expect(summaryOnly).toBe(
      [
        '# Summary Only Post',
        '',
        'Short summary with **bold** text and [a link](https://example.com/).',
      ].join('\n'),
    );
  });

  it('serializes headings h1 through h6 and thematic breaks', () => {
    const html = sanitizeHtml(
      [
        '<h1>One</h1>',
        '<h2>Two</h2>',
        '<h3>Three</h3>',
        '<h4>Four</h4>',
        '<h5>Five</h5>',
        '<h6>Six</h6>',
        '<hr>',
        '<p>Line one<br>Line two</p>',
      ].join(''),
    );

    expect(serialize({ html })).toBe(
      [
        '# One',
        '',
        '## Two',
        '',
        '### Three',
        '',
        '#### Four',
        '',
        '##### Five',
        '',
        '###### Six',
        '',
        '---',
        '',
        'Line one  \nLine two',
      ].join('\n'),
    );
  });

  it('serializes inline formatting, code spans with embedded backticks, links, and quotes', () => {
    const html = sanitizeHtml(
      '<p>Use <strong>bold</strong>, <b>also bold</b>, <em>italic</em>, <i>also italic</i>, ' +
        '<del>old</del>, <s>struck</s>, <code>inline</code>, <kbd>Ctrl+C</kbd>, ' +
        '<samp>`tick`</samp>, <q>quoted</q>, and ' +
        '<a href="https://example.com/docs?ref=home&utm_campaign=launch&gclid=xyz">docs</a>.</p>',
    );

    expect(serialize({ html })).toBe(
      'Use **bold**, **also bold**, *italic*, *also italic*, ~~old~~, ~~struck~~, ' +
        '`inline`, `Ctrl+C`, `` `tick` ``, "quoted", and [docs](https://example.com/docs?ref=home).',
    );
  });

  it('serializes images, figures with figcaptions, and picture elements', () => {
    const html = sanitizeHtml(
      [
        '<figure>',
        '<picture>',
        '<source srcset="https://cdn.example.com/hero.avif" type="image/avif">',
        '<img src="https://cdn.example.com/hero.jpg?utm_source=feed" alt="System diagram">',
        '</picture>',
        '<figcaption>Architecture overview</figcaption>',
        '</figure>',
        '<p><a href="https://example.com/full?utm_term=img"><img src="https://cdn.example.com/thumb.png" alt="Thumb"></a></p>',
      ].join(''),
    );

    expect(serialize({ html })).toBe(
      [
        '![System diagram](https://cdn.example.com/hero.jpg)',
        '',
        '*Architecture overview*',
        '',
        '[![Thumb](https://cdn.example.com/thumb.png)](https://example.com/full)',
      ].join('\n'),
    );
  });

  it('serializes nested blockquotes', () => {
    const html = sanitizeHtml(
      '<blockquote><p>Outer quote.</p><blockquote><p>Inner quote.</p></blockquote></blockquote>',
    );

    expect(serialize({ html })).toBe(
      ['> Outer quote.', '>', '> > Inner quote.'].join('\n'),
    );
  });

  it('serializes unordered, ordered with start attribute, and nested lists', () => {
    const html = sanitizeHtml(
      [
        '<ul>',
        '<li>Alpha<ul><li>Nested A</li><li>Nested B</li></ul></li>',
        '<li><p>Beta first paragraph</p><p>Beta second paragraph</p></li>',
        '</ul>',
        '<ol start="3">',
        '<li>Third</li>',
        '<li>Fourth</li>',
        '</ol>',
      ].join(''),
    );

    expect(serialize({ html })).toBe(
      [
        '- Alpha',
        '  - Nested A',
        '  - Nested B',
        '- Beta first paragraph',
        '',
        '  Beta second paragraph',
        '',
        '3. Third',
        '4. Fourth',
      ].join('\n'),
    );
  });

  it('serializes tables as GFM pipe tables with escaped pipes and captions', () => {
    const html = sanitizeHtml(
      [
        '<table>',
        '<caption>Comparison</caption>',
        '<thead><tr><th>Feature</th><th>Notes</th></tr></thead>',
        '<tbody>',
        '<tr><td>Pipe</td><td>Use a | b safely</td></tr>',
        '<tr><td>Line<br>Break</td><td><code>ok</code></td></tr>',
        '</tbody>',
        '</table>',
      ].join(''),
    );

    expect(serialize({ html })).toBe(
      [
        '*Comparison*',
        '',
        '| Feature | Notes |',
        '| --- | --- |',
        '| Pipe | Use a \\| b safely |',
        '| Line<br>Break | `ok` |',
      ].join('\n'),
    );
  });

  it('serializes fenced code blocks with normalized data-language and longer fences for embedded backticks', () => {
    const html = sanitizeHtml(
      [
        '<pre><code class="language-TypeScript">const x = 1;\nconsole.log(x);\n</code></pre>',
        '<pre data-language="markdown"><code>Here is a fence:\n```\ncode\n```</code></pre>',
      ].join(''),
    );

    expect(serialize({ html })).toBe(
      [
        '```typescript',
        'const x = 1;',
        'console.log(x);',
        '```',
        '',
        '````markdown',
        'Here is a fence:',
        '```',
        'code',
        '```',
        '````',
      ].join('\n'),
    );
  });

  it('serializes footnote references, definition lists, and details/summary elements', () => {
    const html = sanitizeHtml(
      [
        '<p>Claim<sup><a href="#fn-1" data-footnote-ref="true">1</a></sup> and x<sup>2</sup>.</p>',
        '<dl><dt>WAL</dt><dd>Write-Ahead Logging</dd><dt>FTS5</dt><dd>Full-text search</dd></dl>',
        '<details><summary>More details</summary><p>Hidden explanation.</p></details>',
      ].join(''),
    );

    expect(serialize({ html })).toBe(
      [
        'Claim[^1] and x<sup>2</sup>.',
        '',
        '**WAL**',
        ': Write-Ahead Logging',
        '',
        '**FTS5**',
        ': Full-text search',
        '',
        '**More details**',
        '',
        'Hidden explanation.',
      ].join('\n'),
    );
  });

  it('appends a Highlights section with blockquotes and plain-text notes when highlights exist', () => {
    const md = serialize({
      title: 'Annotated Essay',
      html: '<p>Body paragraph.</p>',
      highlights: [
        {
          quoteText: 'First highlighted passage.',
          note: 'Key insight with <script>alert(1)</script> literal text.',
        },
        {
          quoteText: 'Second passage\nacross two lines.',
          note: '',
        },
      ],
    });

    expect(md).toBe(
      [
        '# Annotated Essay',
        '',
        'Body paragraph.',
        '',
        '## Highlights',
        '',
        '> First highlighted passage.',
        '',
        'Note: Key insight with &lt;script&gt;alert(1)&lt;/script&gt; literal text.',
        '',
        '> Second passage',
        '> across two lines.',
      ].join('\n'),
    );
  });

  it('leaves Markdown output unchanged when highlights is empty or omitted', () => {
    const withoutHighlights = serialize({
      title: 'Plain Essay',
      html: '<p>Body paragraph.</p>',
    });
    const withEmptyHighlights = serialize({
      title: 'Plain Essay',
      html: '<p>Body paragraph.</p>',
      highlights: [],
    });

    expect(withEmptyHighlights).toBe(withoutHighlights);
    expect(withEmptyHighlights).not.toContain('## Highlights');
  });

  it('places an escaped ## Note section after metadata and before body while preserving ## Highlights', () => {
    const md = serialize({
      title: 'Document Note Essay',
      feedTitle: 'Systems Weekly',
      author: 'Ada Lovelace',
      publishedAt: Date.UTC(2026, 2, 15, 14, 30, 0),
      canonicalUrl: 'https://example.com/posts/doc-note',
      note: '  First takeaway with <script>alert(1)</script> literal.\r\n\r\nSecond paragraph with <b>tags</b>.  ',
      html: '<p>Main article body.</p>',
      highlights: [
        {
          quoteText: 'Quoted passage.',
          note: 'Highlight note.',
        },
      ],
    });

    expect(md).toBe(
      [
        '# Document Note Essay',
        '',
        '- Source: Systems Weekly',
        '- Author: Ada Lovelace',
        '- Published: 2026-03-15',
        '- URL: https://example.com/posts/doc-note',
        '',
        '## Note',
        '',
        'First takeaway with &lt;script&gt;alert(1)&lt;/script&gt; literal.',
        '',
        'Second paragraph with &lt;b&gt;tags&lt;/b&gt;.',
        '',
        'Main article body.',
        '',
        '## Highlights',
        '',
        '> Quoted passage.',
        '',
        'Note: Highlight note.',
      ].join('\n'),
    );
  });

  it('omits ## Note when note is blank, whitespace-only, or null', () => {
    const base = serialize({
      title: 'No Note Essay',
      feedTitle: 'Systems Weekly',
      html: '<p>Body only.</p>',
    });
    expect(
      serialize({
        title: 'No Note Essay',
        feedTitle: 'Systems Weekly',
        note: '   \r\n  ',
        html: '<p>Body only.</p>',
      }),
    ).toBe(base);
    expect(
      serialize({
        title: 'No Note Essay',
        feedTitle: 'Systems Weekly',
        note: null,
        html: '<p>Body only.</p>',
      }),
    ).toBe(base);
    expect(base).not.toContain('## Note');
  });
});

describe('buildArticleMarkdownFilename', () => {
  it('slugifies titles into safe .md filenames', () => {
    expect(
      buildArticleMarkdownFilename('Hello, World! Café & Notes (2026)', 'id-1'),
    ).toBe('hello-world-cafe-notes-2026.md');
  });

  it('falls back to article id or default when title has no ASCII slug characters', () => {
    expect(buildArticleMarkdownFilename('   !!!   ', 'article_42')).toBe(
      'article-42.md',
    );
    expect(buildArticleMarkdownFilename('', '')).toBe('article.md');
  });

  it('truncates long titles cleanly without trailing hyphens', () => {
    const filename = buildArticleMarkdownFilename('a '.repeat(60), 'id-1');
    expect(filename.endsWith('.md')).toBe(true);
    expect(filename.length).toBeLessThanOrEqual(83);
    expect(filename).not.toMatch(/-\.md$/);
  });
});
