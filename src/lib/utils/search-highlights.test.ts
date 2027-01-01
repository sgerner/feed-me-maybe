import { parseHTML } from 'linkedom';
import { describe, expect, it } from 'vitest';
import {
  extractArticleHeadings,
  renderContent,
  resolveReaderAnchorFocusTarget,
  sanitizeHtml,
} from './format';
import { extractReaderSpeechBlocks } from './reader-tts';
import {
  createToggleLabelInvariant,
  resolveToggleButtonContract,
} from './toggle-button';
import {
  applyDomKeywordSpotlights,
  applyDomSearchHighlights,
  applyDomSearchHighlightsWithMatches,
  clearDomKeywordSpotlights,
  clearDomSearchHighlights,
  extractQueryFromStreamOrigin,
  getReaderHighlightTermsFromOrigin,
  highlightKeywordSpotlightsInHtml,
  highlightKeywordSpotlightsInText,
  KEYWORD_SPOTLIGHT_ATTR,
  READER_HIGHLIGHT_ACTIVE_ATTR,
  READER_HIGHLIGHT_ATTR,
  setActiveDomSearchHighlight,
} from './search-highlights';

describe('reader DOM search highlights', () => {
  it('extracts positive terms only when origin is /search with a query', () => {
    expect(extractQueryFromStreamOrigin('/inbox')).toBe('');
    expect(extractQueryFromStreamOrigin('/saved?q=quantum')).toBe('');
    expect(
      extractQueryFromStreamOrigin(
        '/search?q=title%3A%22quantum+error%22+author%3ALovelace+-rumor+domain%3Aexample.com&sort=relevance',
      ),
    ).toBe('title:"quantum error" author:Lovelace -rumor domain:example.com');

    expect(
      getReaderHighlightTermsFromOrigin(
        '/search?q=title%3A%22quantum+error%22+author%3ALovelace+-rumor+NOT+clickbait+after%3A7d',
      ),
    ).toEqual(['quantum error', 'Lovelace']);
  });

  it('highlights positive terms across title, author, and sanitized body while preserving user-content IDs, code/pre blocks, and image zoom buttons', () => {
    const sanitizedBody = renderContent(
      [
        '<h2 id="quantum-overview">Quantum Error Overview</h2>',
        '<p>Researchers at Café Quantum achieved fault-tolerant <strong>quantum error</strong> correction without rumor.</p>',
        '<p>Inline <code>const quantum = computeError();</code> stays untouched.</p>',
        '<pre><code>function quantumError() { return 42; }</code></pre>',
        '<p><img src="https://example.com/diagram.png" alt="Quantum diagram" /></p>',
      ].join(''),
      'https://example.com/post',
    );

    const { document } = parseHTML(
      `<!doctype html><html><body>
        <span id="author-el">Ada Lovelace</span>
        <h1 id="title-el">Quantum Error Breakthrough</h1>
        <div id="body-el">${sanitizedBody}</div>
      </body></html>`,
    );

    // Simulate enhanceArticleImages wrapping <img> inside <button class="article-image-zoom">
    const bodyEl = document.getElementById('body-el')!;
    const headingsBefore = extractArticleHeadings(bodyEl);
    expect(headingsBefore).toEqual([
      {
        id: 'user-content-quantum-overview',
        text: 'Quantum Error Overview',
        level: 2,
      },
    ]);
    const img = bodyEl.querySelector('img')!;
    const zoomBtn = document.createElement('button');
    zoomBtn.type = 'button';
    zoomBtn.className = 'article-image-zoom';
    zoomBtn.setAttribute('aria-label', 'Zoom image: Quantum diagram');
    img.parentNode!.replaceChild(zoomBtn, img);
    zoomBtn.appendChild(img);

    const terms = getReaderHighlightTermsFromOrigin(
      '/search?q=%22quantum+error%22+cafe+Lovelace+-rumor',
    );
    expect(terms).toEqual(['quantum error', 'cafe', 'Lovelace']);

    const titleEl = document.getElementById('title-el')!;
    const authorEl = document.getElementById('author-el')!;
    applyDomSearchHighlights(authorEl, terms);
    applyDomSearchHighlights(titleEl, terms);
    const cleanupBody = applyDomSearchHighlights(bodyEl, terms);

    // Author and title highlighted
    expect(
      authorEl.querySelector(`mark[${READER_HIGHLIGHT_ATTR}]`)?.textContent,
    ).toBe('Lovelace');
    expect(
      titleEl.querySelector(`mark[${READER_HIGHLIGHT_ATTR}]`)?.textContent,
    ).toBe('Quantum Error');

    // Body highlights diacritic match ("Café" matched by "cafe") and phrase match ("quantum error")
    const bodyMarks = Array.from(
      bodyEl.querySelectorAll(`mark[${READER_HIGHLIGHT_ATTR}]`),
    ).map((m) => m.textContent);
    expect(bodyMarks).toEqual(['Quantum Error', 'Café', 'quantum error']);

    // Negated term ("rumor") is never highlighted
    expect(bodyMarks).not.toContain('rumor');

    // Heading user-content-* ID preserved
    expect(bodyEl.querySelector('h2')?.getAttribute('id')).toBe(
      'user-content-quantum-overview',
    );

    // <code>, <pre>, and <button class="article-image-zoom"> untouched
    expect(bodyEl.querySelector('code mark')).toBeNull();
    expect(bodyEl.querySelector('pre mark')).toBeNull();
    expect(bodyEl.querySelector('button.article-image-zoom mark')).toBeNull();
    expect(
      bodyEl
        .querySelector('button.article-image-zoom img')
        ?.getAttribute('alt'),
    ).toBe('Quantum diagram');

    // Reader TTS prose extraction preserves exact speech text and titleElement binding across <mark> and <strong> wrappers
    const speechBlocksBeforeCrawl = extractReaderSpeechBlocks(bodyEl, {
      title: 'Quantum Error Breakthrough',
      titleElement: titleEl as unknown as HTMLElement,
    });
    expect(speechBlocksBeforeCrawl[0]).toMatchObject({
      text: 'Quantum Error Breakthrough',
      element: titleEl,
      isTitle: true,
    });
    expect(speechBlocksBeforeCrawl.map((block) => block.text)).toContain(
      'Researchers at Café Quantum achieved fault-tolerant quantum error correction without rumor.',
    );

    // Simulate full-text crawl replacing body HTML and re-applying highlights
    bodyEl.innerHTML = sanitizeHtml(
      '<p>Full crawled article text discussing quantum error thresholds at Café Paris.</p>',
      'https://example.com/post',
    );
    applyDomSearchHighlights(bodyEl, terms);
    expect(
      Array.from(bodyEl.querySelectorAll(`mark[${READER_HIGHLIGHT_ATTR}]`)).map(
        (m) => m.textContent,
      ),
    ).toEqual(['quantum error', 'Café']);
    expect(
      extractReaderSpeechBlocks(bodyEl, {
        title: 'Quantum Error Breakthrough',
        titleElement: titleEl as unknown as HTMLElement,
      }).map((block) => block.text),
    ).toEqual([
      'Quantum Error Breakthrough',
      'Full crawled article text discussing quantum error thresholds at Café Paris.',
    ]);

    // Cleanup unwraps marks cleanly back to normalized plain text
    cleanupBody();
    clearDomSearchHighlights(bodyEl);
    expect(bodyEl.querySelectorAll('mark')).toHaveLength(0);
    expect(bodyEl.textContent).toBe(
      'Full crawled article text discussing quantum error thresholds at Café Paris.',
    );
  });

  it('preserves reader anchor focus resolution on highlighted headings and constant ToggleButton contracts on /search source chips', () => {
    const html = renderContent(
      '<h2><a id="quantum-anchor"></a>Quantum Error Architecture</h2><p>Details on quantum error mitigation.</p>',
      'https://example.com/post',
    );
    const { document } = parseHTML(
      `<!doctype html><html><body><article id="reader"><div id="body">${html}</div></article></body></html>`,
    );
    const readerEl = document.getElementById('reader')!;
    const bodyEl = document.getElementById('body')!;
    extractArticleHeadings(bodyEl);

    const cleanup = applyDomSearchHighlights(bodyEl, ['quantum error']);
    const anchorTarget = document.getElementById(
      'user-content-quantum-anchor',
    ) as unknown as HTMLElement;
    expect(anchorTarget).not.toBeNull();

    const focusTarget = resolveReaderAnchorFocusTarget(anchorTarget, readerEl);
    expect(focusTarget?.tagName.toLowerCase()).toBe('h2');
    expect(focusTarget?.getAttribute('tabindex')).toBe('-1');
    expect(
      focusTarget?.querySelector(`mark[${READER_HIGHLIGHT_ATTR}]`)?.textContent,
    ).toBe('Quantum Error');

    cleanup();
    expect(focusTarget?.getAttribute('tabindex')).toBe('-1');
    expect(focusTarget?.textContent).toBe('Quantum Error Architecture');

    // Verify /search Sources filter and icon-only exclude ToggleButton contracts
    const checkFilterInvariant = createToggleLabelInvariant();
    for (const pressed of [false, true]) {
      const contract = resolveToggleButtonContract({
        pressed,
        label: 'Systems Daily',
      });
      checkFilterInvariant({
        pressed,
        ariaLabel: contract.ariaLabel,
        visibleText: contract.visibleText,
        contextKey: 'feed-1',
      });
      expect(contract.ariaLabel).toBe('Systems Daily');
      expect(contract.visibleText).toBe('Systems Daily');
    }

    const checkExcludeInvariant = createToggleLabelInvariant();
    for (const pressed of [false, true]) {
      const contract = resolveToggleButtonContract({
        pressed,
        label: 'Exclude Systems Daily from search',
        iconOnly: true,
      });
      checkExcludeInvariant({
        pressed,
        ariaLabel: contract.ariaLabel,
        visibleText: contract.visibleText,
        contextKey: 'feed-1',
      });
      expect(contract.ariaLabel).toBe('Exclude Systems Daily from search');
      expect(contract.visibleText).toBeNull();
    }
  });

  it('returns ordered match elements and counts across title, author, and body and toggles active match attribute', () => {
    const { document } = parseHTML(
      `<!doctype html><html><body>
        <h1 id="title-el">Quantum Computing Roadmap</h1>
        <span id="author-el">Dr. Quantum Lovelace</span>
        <div id="body-el">
          <p>First mention of quantum hardware.</p>
          <p>Second mention of <em>Quantum</em> algorithms and quantum error correction.</p>
        </div>
      </body></html>`,
    );

    const titleEl = document.getElementById('title-el')!;
    const authorEl = document.getElementById('author-el')!;
    const bodyEl = document.getElementById('body-el')!;

    const titleResult = applyDomSearchHighlightsWithMatches(titleEl, [
      'quantum',
    ]);
    const authorResult = applyDomSearchHighlightsWithMatches(authorEl, [
      'quantum',
    ]);
    const bodyResult = applyDomSearchHighlightsWithMatches(bodyEl, ['quantum']);

    expect(titleResult.count).toBe(1);
    expect(authorResult.count).toBe(1);
    expect(bodyResult.count).toBe(3);

    const allMatches = [
      ...titleResult.matches,
      ...authorResult.matches,
      ...bodyResult.matches,
    ];
    expect(allMatches.map((el) => el.textContent)).toEqual([
      'Quantum',
      'Quantum',
      'quantum',
      'Quantum',
      'quantum',
    ]);

    const firstActive = setActiveDomSearchHighlight(allMatches, 0);
    expect(firstActive).toBe(allMatches[0]);
    expect(allMatches[0].getAttribute(READER_HIGHLIGHT_ACTIVE_ATTR)).toBe(
      'true',
    );
    expect(allMatches[1].getAttribute(READER_HIGHLIGHT_ACTIVE_ATTR)).toBeNull();

    const thirdActive = setActiveDomSearchHighlight(allMatches, 2);
    expect(thirdActive).toBe(allMatches[2]);
    expect(allMatches[0].getAttribute(READER_HIGHLIGHT_ACTIVE_ATTR)).toBeNull();
    expect(allMatches[2].getAttribute(READER_HIGHLIGHT_ACTIVE_ATTR)).toBe(
      'true',
    );

    titleResult.cleanup();
    authorResult.cleanup();
    bodyResult.cleanup();
    expect(
      document.querySelectorAll(`mark[${READER_HIGHLIGHT_ATTR}]`),
    ).toHaveLength(0);

    // Empty terms or null root return empty results cleanly
    const emptyResult = applyDomSearchHighlightsWithMatches(null, ['quantum']);
    expect(emptyResult.count).toBe(0);
    expect(emptyResult.matches).toEqual([]);
  });

  it('applies keyword spotlights without nesting inside user passage highlights or search marks and keeps cleanup boundaries isolated', () => {
    const { document } = parseHTML(
      `<!doctype html><html><body>
        <h1 id="title-el">Building local-first apps with SQLite</h1>
        <span id="author-el">Ada SQLite</span>
        <div id="body-el">
          <p><mark class="reader-highlight" data-highlight-id="hl-1">Manual SQLite note</mark> alongside another SQLite mention and a local-first Café.</p>
          <p>Inline <code>SQLite</code> and <pre><code>local-first</code></pre> and <button type="button">SQLite</button> stay untouched.</p>
        </div>
      </body></html>`,
    );

    const titleEl = document.getElementById('title-el')!;
    const authorEl = document.getElementById('author-el')!;
    const bodyEl = document.getElementById('body-el')!;

    // 1. Search highlights run first for "SQLite"
    const searchResult = applyDomSearchHighlightsWithMatches(bodyEl, [
      'SQLite',
    ]);
    expect(searchResult.count).toBe(1);
    expect(bodyEl.querySelectorAll('mark.reader-highlight mark').length).toBe(
      0,
    );

    // 2. Spotlights run after passage highlights and search highlights
    const cleanupTitle = applyDomKeywordSpotlights(titleEl, [
      'local-first',
      'SQLite',
    ]);
    const cleanupAuthor = applyDomKeywordSpotlights(authorEl, ['SQLite']);
    const cleanupBody = applyDomKeywordSpotlights(bodyEl, [
      'local-first',
      'SQLite',
      'cafe',
    ]);

    expect(
      Array.from(
        titleEl.querySelectorAll(`mark[${KEYWORD_SPOTLIGHT_ATTR}="true"]`),
      ).map((m) => m.textContent),
    ).toEqual(['local-first', 'SQLite']);
    expect(
      Array.from(
        authorEl.querySelectorAll(`mark[${KEYWORD_SPOTLIGHT_ATTR}="true"]`),
      ).map((m) => m.textContent),
    ).toEqual(['SQLite']);

    // In body, "SQLite" was already marked by passage highlight and search mark,
    // so only "local-first" and diacritic-folded "Café" receive spotlight marks.
    expect(
      Array.from(
        bodyEl.querySelectorAll(`mark[${KEYWORD_SPOTLIGHT_ATTR}="true"]`),
      ).map((m) => m.textContent),
    ).toEqual(['local-first', 'Café']);

    // Zero nested <mark> elements anywhere
    expect(bodyEl.querySelector('mark mark')).toBeNull();
    // Skipped tags untouched
    expect(bodyEl.querySelector('code mark')).toBeNull();
    expect(bodyEl.querySelector('pre mark')).toBeNull();
    expect(bodyEl.querySelector('button mark')).toBeNull();

    // Clearing search highlights leaves spotlight marks and user passage highlights intact
    clearDomSearchHighlights(bodyEl);
    expect(
      bodyEl.querySelectorAll(`mark[${READER_HIGHLIGHT_ATTR}]`),
    ).toHaveLength(0);
    expect(
      bodyEl.querySelectorAll(`mark[${KEYWORD_SPOTLIGHT_ATTR}="true"]`),
    ).toHaveLength(2);
    expect(bodyEl.querySelectorAll('mark.reader-highlight')).toHaveLength(1);

    // Clearing spotlights leaves user passage highlights intact
    cleanupTitle();
    cleanupAuthor();
    cleanupBody();
    clearDomKeywordSpotlights(bodyEl);
    expect(
      document.querySelectorAll(`mark[${KEYWORD_SPOTLIGHT_ATTR}]`),
    ).toHaveLength(0);
    expect(bodyEl.querySelectorAll('mark.reader-highlight')).toHaveLength(1);
  });

  it('highlights keyword spotlights safely in plain text and sanitized HTML', () => {
    const titleHtml = highlightKeywordSpotlightsInText(
      'Why <local-first> & SQLite matter',
      ['local-first', 'SQLite'],
    );
    expect(titleHtml).toBe(
      'Why &lt;<mark data-keyword-spotlight="true">local-first</mark>&gt; &amp; <mark data-keyword-spotlight="true">SQLite</mark> matter',
    );

    const summaryHtml = highlightKeywordSpotlightsInHtml(
      '<p>How local-first &amp; <strong>SQLite</strong> work with <code>SQLite</code> and <mark>SvelteKit</mark> in Caf&#233;.</p>',
      ['local-first', 'SQLite', 'SvelteKit', 'cafe'],
    );
    expect(summaryHtml).toBe(
      '<p>How <mark data-keyword-spotlight="true">local-first</mark> &amp; <strong><mark data-keyword-spotlight="true">SQLite</mark></strong> work with <code>SQLite</code> and <mark>SvelteKit</mark> in <mark data-keyword-spotlight="true">Café</mark>.</p>',
    );
  });

  it('matches spotlight terms literally, including punctuation and spaceless scripts', () => {
    const marked = (text: string, terms: string[]) =>
      [
        ...highlightKeywordSpotlightsInText(text, terms).matchAll(
          /<mark[^>]*>(.*?)<\/mark>/g,
        ),
      ].map((match) => match[1]);

    expect(marked('Plan C beats C++ and C#', ['C++'])).toEqual(['C++']);
    expect(marked('Net gains for .NET', ['.NET'])).toEqual(['.NET']);
    expect(marked('a <b> "q" (x|y) z', ['<b>', '"q"', '(x|y)'])).toEqual([
      '&lt;b&gt;',
      '&quot;q&quot;',
      '(x|y)',
    ]);
    expect(marked('local-first and local first', ['local first'])).toEqual([
      'local-first',
      'local first',
    ]);
    expect(
      marked('今日は機械学習の話。SQLiteの話', ['機械学習', 'SQLite']),
    ).toEqual(['機械学習', 'SQLite']);
    expect(marked('SQLiteX xSQLite', ['SQLite'])).toEqual([]);
  });

  it('matches across HTML entities and keeps unknown references verbatim', () => {
    const mark = (text: string) =>
      `<mark data-keyword-spotlight="true">${text}</mark>`;
    expect(
      highlightKeywordSpotlightsInHtml(
        '<p>AT&amp;T don&rsquo;t &constructor; &zzz;</p>',
        ['AT&T', 'don', 'constructor'],
      ),
    ).toBe(`<p>${mark('AT&amp;T')} ${mark('don')}’t &constructor; &zzz;</p>`);
  });
});
