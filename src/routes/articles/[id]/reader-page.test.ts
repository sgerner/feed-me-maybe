import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseHTML } from 'linkedom';
import { render } from 'svelte/server';
import { describe, expect, it, vi } from 'vitest';

const mockPage = vi.hoisted(() => ({
  url: new URL('http://localhost/articles/art-1'),
  data: {
    userId: 'admin',
    sessionId: 'test-session',
    globalSettings: { articleOpenMode: 'app', hideOnOpen: false },
  } as Record<string, unknown>,
}));

vi.mock('$app/state', () => ({
  page: mockPage,
}));

vi.mock('$app/navigation', () => ({
  beforeNavigate: vi.fn(),
  goto: vi.fn(),
  refreshAll: vi.fn(),
}));

import {
  computeActiveHeadingId,
  filterReaderOutlineHeadings,
  resolveHeadingElements,
} from '#lib/client/reader-scroll.ts';
import {
  extractArticleHeadings,
  extractSameDocumentFragment,
  findReaderFragmentTarget,
} from '#lib/utils/format.ts';
import ReaderPage from './+page.svelte';

describe('article reader outline, fragment navigation, and anchor scoping', () => {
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

  it('locks active heading during smooth scroll and marks visible bottom sections at maxScrollTop without querySelector scans', () => {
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
    const cachedHeadings = resolveHeadingElements(container, headings);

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

    const mainEl = {
      getBoundingClientRect: () => ({ top: 0, bottom: 800 }) as DOMRect,
    };

    expect(
      computeActiveHeadingId({
        isReaderMode: true,
        articleContentEl: container,
        mainEl,
        cachedHeadings,
        scrollTop: 900,
        maxScrollTop: 1400,
      }),
    ).toBe('user-content-middle');

    expect(
      computeActiveHeadingId({
        isReaderMode: true,
        articleContentEl: container,
        mainEl,
        cachedHeadings,
        scrollTop: 300,
        maxScrollTop: 1400,
        lockedHeadingId: 'user-content-conclusion',
      }),
    ).toBe('user-content-conclusion');

    expect(
      computeActiveHeadingId({
        isReaderMode: true,
        articleContentEl: container,
        mainEl,
        cachedHeadings,
        scrollTop: 1399,
        maxScrollTop: 1400,
      }),
    ).toBe('user-content-references');
  });

  it('resolves canonical, relative, protocol/slash/UTM-variant, and archive-mirror fragment links in renderContent and SSR', () => {
    const articleUrl =
      'https://www.example.com/2026/reader-notes/?utm_source=rss';
    const archiveUrl = 'https://archive.is/abcde/';

    expect(extractSameDocumentFragment('#user-content-fn:1', articleUrl)).toBe(
      'user-content-fn:1',
    );
    expect(
      extractSameDocumentFragment(
        'https://www.example.com/2026/reader-notes/#fn:1',
        articleUrl,
      ),
    ).toBe('fn:1');
    expect(
      extractSameDocumentFragment(
        'http://example.com/2026/reader-notes#fn%3A2',
        articleUrl,
      ),
    ).toBe('fn%3A2');
    expect(
      extractSameDocumentFragment('/2026/reader-notes#fn-3', articleUrl),
    ).toBe('fn-3');
    expect(
      extractSameDocumentFragment(
        'https://www.example.com/2026%2Freader-notes#fn:1',
        articleUrl,
      ),
    ).toBeNull();
    expect(
      extractSameDocumentFragment(
        '../reader-notes#fnref-1',
        'https://example.com/2026/reader-notes/',
      ),
    ).toBe('fnref-1');
    expect(
      extractSameDocumentFragment(
        'https://archive.is/abcde#fn-4',
        articleUrl,
        archiveUrl,
      ),
    ).toBe('fn-4');

    expect(
      extractSameDocumentFragment(
        'https://www.example.com/2026/other-post#fn:1',
        articleUrl,
      ),
    ).toBeNull();
    expect(
      extractSameDocumentFragment(
        'https://other.example.org/2026/reader-notes#fn:1',
        articleUrl,
      ),
    ).toBeNull();
    expect(
      extractSameDocumentFragment(
        'https://www.example.com/2026/reader-notes/',
        articleUrl,
      ),
    ).toBeNull();
    expect(
      extractSameDocumentFragment(
        'https://news.example.com/item?id=99#c1',
        'https://news.example.com/item?id=42',
      ),
    ).toBeNull();
    expect(
      extractSameDocumentFragment('mailto:editor@example.com#fn1', articleUrl),
    ).toBeNull();

    const { body } = render(ReaderPage, {
      props: {
        data: {
          article: {
            id: 'art-1',
            url: articleUrl,
            archive_url: archiveUrl,
            title: 'Reader Notes',
            content: `<p>Claim<sup id="fnref:1"><a href="https://www.example.com/2026/reader-notes/#fn:1">[1]</a></sup> and <a href="/2026/reader-notes#fn:2">[2]</a> and <a href="https://archive.is/abcde#fn:2">[archive-2]</a> and <a href="https://www.example.com/2026/other#fn:1">other post</a>.</p><ol><li id="fn:1">First note <a href="http://example.com/2026/reader-notes#fnref%3A1">↩</a></li><li id="fn:2">Second note</li></ol>`,
          },
        },
      },
    });

    const { document } = parseHTML(
      `<!doctype html><html><body>${body}</body></html>`,
    );
    const prose = document.querySelector('.prose-glass')!;
    const links = Array.from(prose.querySelectorAll('a'));

    expect(links[0]?.getAttribute('href')).toBe('#user-content-fn:1');
    expect(links[0]?.hasAttribute('target')).toBe(false);
    expect(links[0]?.hasAttribute('rel')).toBe(false);
    expect(links[1]?.getAttribute('href')).toBe('#user-content-fn:2');
    expect(links[1]?.hasAttribute('target')).toBe(false);
    expect(links[2]?.getAttribute('href')).toBe('#user-content-fn:2');
    expect(links[2]?.hasAttribute('target')).toBe(false);
    expect(links[3]?.getAttribute('target')).toBe('_blank');
    expect(links[3]?.getAttribute('rel')).toBe('noopener noreferrer');
    expect(links[4]?.getAttribute('href')).toBe('#user-content-fnref:1');
    expect(links[4]?.hasAttribute('target')).toBe(false);

    expect(findReaderFragmentTarget(prose, 'fn:1')?.id).toBe(
      'user-content-fn:1',
    );
    expect(findReaderFragmentTarget(prose, 'fnref%3A1')?.id).toBe(
      'user-content-fnref:1',
    );
  });

  it('scopes .prose-glass anchor styling to a[href], offsets toasts for return pill and More menu, and collapses inline outline by default', () => {
    const css = readFileSync(resolve(process.cwd(), 'src/app.css'), 'utf8');
    expect(css).toMatch(/\.prose-glass a\[href\]\s*\{/);
    expect(css).toMatch(/\.prose-glass a\[href\]:hover\s*\{/);
    expect(css).not.toMatch(/\.prose-glass a\s*\{/);
    expect(css).not.toMatch(/\.prose-glass a:hover\s*\{/);
    expect(css).toContain('--fmm-reader-more-offset');
    expect(css).toContain(
      'body:has([data-reader-return-pill]) .app-toasts-reader',
    );

    const readerSource = readFileSync(
      resolve(process.cwd(), 'src/routes/articles/[id]/+page.svelte'),
      'utf8',
    );
    expect(readerSource).toContain('let outlineOpen = $state(false);');
    expect(readerSource).toContain('data-reader-return-pill');
    expect(readerSource).toContain('aria-label="Reading position"');
  });
});
