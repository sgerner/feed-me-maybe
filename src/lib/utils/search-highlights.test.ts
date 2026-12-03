import { parseHTML } from 'linkedom';
import { describe, expect, it } from 'vitest';
import {
  applyReaderSearchHighlights,
  buildReaderHighlightRegex,
  clearReaderSearchHighlights,
  extractReaderHighlightQuery,
} from './search-highlights';

describe('reader search highlights (#163)', () => {
  it('extracts search query from /search stream origin and builds scoped highlight regexes', () => {
    expect(
      extractReaderHighlightQuery(
        '/search?q=title%3A%22async+traits%22+rust&sort=relevance',
      ),
    ).toBe('title:"async traits" rust');
    expect(extractReaderHighlightQuery('/inbox')).toBe('');

    const titleRegex = buildReaderHighlightRegex(
      'title:"async traits" author:Matsakis content:boilerplate -hype',
      'title',
    );
    expect(titleRegex).not.toBeNull();
    expect('Rust Async Traits in practice'.match(titleRegex!)).toEqual([
      'Async Traits',
    ]);
    expect(buildReaderHighlightRegex('is:unread', 'body')).toBeNull();
  });

  it('wraps matched title, author, and body text in <mark data-reader-highlight="true"> while skipping code/pre/button and cleaning up cleanly', () => {
    const { document, Element } = parseHTML(`
      <!doctype html>
      <html>
        <body>
          <div id="reader">
            <h1 id="title">Rust Async Traits Deep Dive</h1>
            <p id="author">By Niko Matsakis</p>
            <article id="body">
              <p>Production async traits reduce boilerplate.</p>
              <pre><code>async fn skipped_code_block() {}</code></pre>
              <button type="button">Copy boilerplate snippet</button>
            </article>
          </div>
        </body>
      </html>
    `);

    const prevElement = globalThis.Element;
    Object.assign(globalThis, { Element });

    try {
      const query =
        'title:"async traits" author:Matsakis content:boilerplate -skipped';
      const readerRoot = document.getElementById(
        'reader',
      ) as unknown as HTMLElement;
      const titleEl = document.getElementById(
        'title',
      ) as unknown as HTMLElement;
      const authorEl = document.getElementById(
        'author',
      ) as unknown as HTMLElement;
      const bodyEl = document.getElementById('body') as unknown as HTMLElement;

      const titleMarks = applyReaderSearchHighlights(
        titleEl,
        buildReaderHighlightRegex(query, 'title'),
      );
      const authorMarks = applyReaderSearchHighlights(
        authorEl,
        buildReaderHighlightRegex(query, 'author'),
      );
      const bodyMarks = applyReaderSearchHighlights(
        bodyEl,
        buildReaderHighlightRegex(query, 'body'),
      );

      expect(titleMarks + authorMarks + bodyMarks).toBe(3);
      expect(
        titleEl.querySelector('mark[data-reader-highlight="true"]')
          ?.textContent,
      ).toBe('Async Traits');
      expect(
        authorEl.querySelector('mark[data-reader-highlight="true"]')
          ?.textContent,
      ).toBe('Matsakis');
      expect(
        bodyEl.querySelector('p mark[data-reader-highlight="true"]')
          ?.textContent,
      ).toBe('boilerplate');

      // Code and button text are never wrapped
      expect(
        applyReaderSearchHighlights(
          bodyEl,
          buildReaderHighlightRegex('async boilerplate', 'body'),
        ),
      ).toBe(2);
      expect(bodyEl.querySelector('pre mark')).toBeNull();
      expect(bodyEl.querySelector('button mark')).toBeNull();

      clearReaderSearchHighlights(readerRoot);
      expect(
        readerRoot.querySelectorAll('mark[data-reader-highlight="true"]'),
      ).toHaveLength(0);
      expect(titleEl.textContent).toBe('Rust Async Traits Deep Dive');
    } finally {
      Object.assign(globalThis, { Element: prevElement });
    }
  });
});
