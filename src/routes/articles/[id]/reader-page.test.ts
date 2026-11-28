import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseHTML } from 'linkedom';
import { describe, expect, it } from 'vitest';
import { extractArticleHeadings, renderContent } from '#lib/utils/format.ts';
import {
  computeActiveOutlineHeadingId,
  filterReaderOutlineHeadings,
  findReaderFragmentTarget,
  resolveSameArticleFragment,
  stripSameArticleNewTabAttrs,
} from './+page.svelte';

describe('article reader outline, fragment interception, and anchor scoping', () => {
  it('excludes leading h1 matching article.title and headings inside blockquotes while keeping DOM IDs', () => {
    const { document } = parseHTML(
      `<div id="prose">
        <blockquote><h3>Quoted Epigraph Heading</h3></blockquote>
        <h1>  Feed Me’s Deep Dive  </h1>
        <h2>Overview</h2>
        <blockquote><h2>Quoted Callout Section</h2><p>Quote body</p></blockquote>
        <h3>Implementation Details</h3>
        <h4>Benchmarks</h4>
      </div>`,
    );
    const container = document.getElementById('prose')!;
    const rawHeadings = extractArticleHeadings(container);
    const filtered = filterReaderOutlineHeadings(
      container,
      rawHeadings,
      "Feed Me's Deep Dive",
    );

    expect(filtered).toEqual([
      { id: 'user-content-overview', text: 'Overview', level: 2 },
      {
        id: 'user-content-implementation-details',
        text: 'Implementation Details',
        level: 3,
      },
      { id: 'user-content-benchmarks', text: 'Benchmarks', level: 4 },
    ]);

    // Excluded headings still keep user-content- IDs in the DOM for direct anchor targets.
    expect(container.querySelector('h1')?.getAttribute('id')).toBe(
      'user-content-feed-mes-deep-dive',
    );
    expect(container.querySelector('blockquote h3')?.getAttribute('id')).toBe(
      'user-content-quoted-epigraph-heading',
    );
  });

  it('keeps a leading h1 when its text differs from article.title', () => {
    const { document } = parseHTML(
      `<div id="prose">
        <h1>Part I: Foundations</h1>
        <h2>Background</h2>
      </div>`,
    );
    const container = document.getElementById('prose')!;
    const rawHeadings = extractArticleHeadings(container);
    const filtered = filterReaderOutlineHeadings(
      container,
      rawHeadings,
      'Systems Engineering Issue #12',
    );

    expect(filtered).toEqual([
      {
        id: 'user-content-part-i-foundations',
        text: 'Part I: Foundations',
        level: 1,
      },
      { id: 'user-content-background', text: 'Background', level: 2 },
    ]);
  });

  it('locks active heading during smooth scroll and marks visible bottom sections at maxScrollTop', () => {
    const { document } = parseHTML(
      `<div id="prose">
        <h2 id="user-content-intro">Intro</h2>
        <h2 id="user-content-middle">Middle</h2>
        <h2 id="user-content-conclusion">Conclusion</h2>
        <h2 id="user-content-references">References</h2>
      </div>`,
    );
    const container = document.getElementById('prose')!;
    const headings = extractArticleHeadings(container);

    const positions: Record<string, { top: number; bottom: number }> = {
      'user-content-intro': { top: -900, bottom: -860 },
      'user-content-middle': { top: -120, bottom: -80 },
      'user-content-conclusion': { top: 420, bottom: 460 },
      'user-content-references': { top: 640, bottom: 680 },
    };

    for (const [id, box] of Object.entries(positions)) {
      const el = document.getElementById(id)!;
      el.getBoundingClientRect = () =>
        ({
          top: box.top,
          bottom: box.bottom,
          left: 0,
          right: 600,
          width: 600,
          height: box.bottom - box.top,
          x: 0,
          y: box.top,
          toJSON: () => ({}),
        }) as DOMRect;
    }

    // Mid-scroll (not at maxScrollTop): only headings above mainTop + 96 are active.
    expect(
      computeActiveOutlineHeadingId({
        headings,
        container,
        mainTop: 0,
        mainBottom: 800,
        scrollTop: 900,
        maxScrollTop: 1400,
      }),
    ).toBe('user-content-middle');

    // During smooth-scroll jump to "Conclusion", lockedHeadingId preserves selection
    // even while scrollTop is still mid-article or clamped at maxScrollTop.
    expect(
      computeActiveOutlineHeadingId({
        headings,
        container,
        mainTop: 0,
        mainBottom: 800,
        scrollTop: 300,
        maxScrollTop: 1400,
        lockedHeadingId: 'user-content-conclusion',
      }),
    ).toBe('user-content-conclusion');

    expect(
      computeActiveOutlineHeadingId({
        headings,
        container,
        mainTop: 0,
        mainBottom: 800,
        scrollTop: 1400,
        maxScrollTop: 1400,
        lockedHeadingId: 'user-content-conclusion',
      }),
    ).toBe('user-content-conclusion');

    // Manual scroll to maxScrollTop (including fractional rounding within 2px):
    // marks the final visible bottom section inside the viewport.
    expect(
      computeActiveOutlineHeadingId({
        headings,
        container,
        mainTop: 0,
        mainBottom: 800,
        scrollTop: 1399,
        maxScrollTop: 1400,
      }),
    ).toBe('user-content-references');
  });

  it('resolves canonical, relative, protocol/slash/UTM-variant, and hash links for article.url', () => {
    const articleUrl =
      'https://www.example.com/2026/reader-notes/?utm_source=rss';

    expect(
      resolveSameArticleFragment('#user-content-fn:1', articleUrl),
    ).toEqual({
      isSameArticle: true,
      fragment: 'user-content-fn:1',
    });
    expect(resolveSameArticleFragment('#', articleUrl)).toEqual({
      isSameArticle: true,
      fragment: null,
    });
    expect(
      resolveSameArticleFragment(
        'https://www.example.com/2026/reader-notes/#fn:1',
        articleUrl,
      ),
    ).toEqual({
      isSameArticle: true,
      fragment: 'fn:1',
    });
    expect(
      resolveSameArticleFragment(
        'http://example.com/2026/reader-notes#fn%3A2',
        articleUrl,
      ),
    ).toEqual({
      isSameArticle: true,
      fragment: 'fn:2',
    });
    expect(
      resolveSameArticleFragment('/2026/reader-notes#fn-3', articleUrl),
    ).toEqual({
      isSameArticle: true,
      fragment: 'fn-3',
    });
    expect(
      resolveSameArticleFragment(
        '../reader-notes#fnref-1',
        'https://example.com/2026/reader-notes/',
      ),
    ).toEqual({
      isSameArticle: true,
      fragment: 'fnref-1',
    });
    expect(
      resolveSameArticleFragment(
        'https://archive.is/abcde#fn-4',
        articleUrl,
        'https://archive.is/abcde/',
      ),
    ).toEqual({
      isSameArticle: true,
      fragment: 'fn-4',
    });

    // External URLs, sibling paths, distinct query IDs, and non-fragment self-links must not match.
    expect(
      resolveSameArticleFragment(
        'https://www.example.com/2026/other-post#fn:1',
        articleUrl,
      ),
    ).toBeNull();
    expect(
      resolveSameArticleFragment(
        'https://other.example.org/2026/reader-notes#fn:1',
        articleUrl,
      ),
    ).toBeNull();
    expect(
      resolveSameArticleFragment(
        'https://www.example.com/2026/reader-notes/',
        articleUrl,
      ),
    ).toBeNull();
    expect(
      resolveSameArticleFragment(
        'https://news.example.com/item?id=99#c1',
        'https://news.example.com/item?id=42',
      ),
    ).toBeNull();
    expect(
      resolveSameArticleFragment('mailto:editor@example.com#fn1', articleUrl),
    ).toBeNull();
  });

  it('strips target="_blank" and rel from same-article fragment links in prose while keeping external links untouched', () => {
    const articleUrl = 'https://blog.example.com/posts/footnotes';
    const html = renderContent(
      `<p>Claim<sup id="fnref:1"><a href="https://blog.example.com/posts/footnotes#fn:1">[1]</a></sup> and <a href="/posts/footnotes#fn:2">[2]</a> and <a href="https://blog.example.com/posts/other#fn:1">other post</a> and <a href="https://external.example.org">external</a>.</p><ol><li id="fn:1">First note <a href="https://blog.example.com/posts/footnotes/#fnref%3A1">↩</a></li><li id="fn:2">Second note</li></ol>`,
      articleUrl,
    );

    const { document } = parseHTML(
      `<div id="reader"><a id="source-link" href="${articleUrl}#top" target="_blank" rel="noopener">Visit Source</a><div class="prose prose-glass">${html}</div></div>`,
    );
    const readerRoot = document.getElementById('reader')!;
    stripSameArticleNewTabAttrs(readerRoot, articleUrl);

    const proseLinks = Array.from(
      readerRoot.querySelectorAll('.prose-glass a'),
    );
    expect(proseLinks[0]?.getAttribute('target')).toBeNull();
    expect(proseLinks[0]?.getAttribute('rel')).toBeNull();
    expect(proseLinks[1]?.getAttribute('target')).toBeNull();
    expect(proseLinks[1]?.getAttribute('rel')).toBeNull();
    expect(proseLinks[2]?.getAttribute('target')).toBe('_blank');
    expect(proseLinks[2]?.getAttribute('rel')).toBe('noopener noreferrer');
    expect(proseLinks[3]?.getAttribute('target')).toBe('_blank');
    expect(proseLinks[4]?.getAttribute('target')).toBeNull();

    // Non-.prose-glass links remain untouched.
    expect(document.getElementById('source-link')?.getAttribute('target')).toBe(
      '_blank',
    );

    // Fragment target lookup resolves sanitized user-content- IDs.
    expect(findReaderFragmentTarget(readerRoot, 'fn:1')?.id).toBe(
      'user-content-fn:1',
    );
    expect(findReaderFragmentTarget(readerRoot, 'fnref%3A1')?.id).toBe(
      'user-content-fnref:1',
    );
  });

  it('scopes .prose-glass anchor styling to a[href] and collapses inline outline by default', () => {
    const css = readFileSync(resolve(process.cwd(), 'src/app.css'), 'utf8');
    expect(css).toMatch(/\.prose-glass a\[href\]\s*\{/);
    expect(css).toMatch(/\.prose-glass a\[href\]:hover\s*\{/);
    expect(css).not.toMatch(/\.prose-glass a\s*\{/);
    expect(css).not.toMatch(/\.prose-glass a:hover\s*\{/);

    const readerSource = readFileSync(
      resolve(process.cwd(), 'src/routes/articles/[id]/+page.svelte'),
      'utf8',
    );
    expect(readerSource).toContain('let outlineOpen = $state(false);');
    expect(readerSource).toContain('aria-label="Reading position"');
  });
});
