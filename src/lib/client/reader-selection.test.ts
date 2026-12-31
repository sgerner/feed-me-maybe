import { parseHTML } from 'linkedom';
import { describe, expect, it } from 'vitest';
import {
  applyArticleHighlights,
  clearArticleHighlights,
  extractBlockHighlightAnchor,
  extractReadableParagraphBlocks,
  findFirstVisibleParagraphIndex,
  findHighlightMatch,
  formatReaderQuoteMarkdown,
  isSelectionNodeInInteractiveInput,
  isSelectionNodeInTtsIgnore,
  resolveReaderSelection,
  type ReaderSelectionLike,
  type SelectionRangeLike,
} from './reader-selection.ts';

function makeRect(
  overrides: Partial<{
    top: number;
    bottom: number;
    left: number;
    right: number;
    width: number;
    height: number;
  }> = {},
) {
  return {
    top: 120,
    bottom: 144,
    left: 200,
    right: 420,
    width: 220,
    height: 24,
    ...overrides,
  };
}

function makeSelection(options: {
  text: string;
  anchorNode: Node;
  focusNode?: Node;
  startContainer?: Node;
  startOffset?: number;
  endContainer?: Node;
  isCollapsed?: boolean;
  rect?: ReturnType<typeof makeRect>;
  clientRects?: Array<ReturnType<typeof makeRect>>;
}): ReaderSelectionLike {
  const startContainer = options.startContainer ?? options.anchorNode;
  const endContainer =
    options.endContainer ?? options.focusNode ?? options.anchorNode;
  const range: SelectionRangeLike = {
    startContainer,
    startOffset: options.startOffset ?? 0,
    endContainer,
    getBoundingClientRect: () => options.rect ?? makeRect(),
    getClientRects: () => options.clientRects ?? [],
  };
  return {
    isCollapsed: options.isCollapsed ?? false,
    rangeCount: 1,
    anchorNode: options.anchorNode,
    focusNode: options.focusNode ?? options.anchorNode,
    toString: () => options.text,
    getRangeAt: () => range,
  };
}

describe('formatReaderQuoteMarkdown', () => {
  it('formats a single-line quote with display title and tracking-stripped URL', () => {
    const result = formatReaderQuoteMarkdown({
      text: '  Calm reading starts with clean typography.  ',
      title: 'Design Notes',
      article: {
        url: 'https://example.com/posts/design-notes?utm_source=rss&utm_medium=feed&id=42',
      },
    });

    expect(result).toBe(
      '> Calm reading starts with clean typography.\n\n— [Design Notes](https://example.com/posts/design-notes?id=42)',
    );
  });

  it('prefers external_url on link-aggregator items via resolveArticlePrimaryExternalUrl', () => {
    const result = formatReaderQuoteMarkdown({
      text: 'Prefer the canonical publisher link.',
      title: 'Publisher Essay [2026]',
      article: {
        url: 'https://news.ycombinator.com/item?id=12345',
        external_url:
          'https://publisher.example/essay(v2)?utm_medium=social&fbclid=abc',
      },
    });

    expect(result).toBe(
      '> Prefer the canonical publisher link.\n\n— [Publisher Essay \\[2026\\]](https://publisher.example/essay(v2%29)',
    );
  });

  it('formats multi-paragraph selections and collapses consecutive blank lines', () => {
    const result = formatReaderQuoteMarkdown({
      text: 'First paragraph.\r\n\r\n\r\nSecond paragraph.\nThird line.',
      title: 'Multi-Paragraph Essay',
      url: 'https://example.org/essay?utm_campaign=weekly',
    });

    expect(result).toBe(
      '> First paragraph.\n>\n> Second paragraph.\n> Third line.\n\n— [Multi-Paragraph Essay](https://example.org/essay)',
    );
  });

  it('handles missing title, missing URL, and empty selections gracefully', () => {
    expect(
      formatReaderQuoteMarkdown({
        text: 'Only URL attribution.',
        url: 'https://example.org/only-url?utm_source=test',
      }),
    ).toBe('> Only URL attribution.\n\n— https://example.org/only-url');

    expect(
      formatReaderQuoteMarkdown({
        text: 'Only title attribution.',
        title: 'Untitled Draft',
        url: 'javascript:alert(1)',
      }),
    ).toBe('> Only title attribution.\n\n— Untitled Draft');

    expect(
      formatReaderQuoteMarkdown({
        text: '   \n\t  ',
        title: 'Ignored',
        url: 'https://example.org/empty',
      }),
    ).toBe('');
  });
});

describe('resolveReaderSelection', () => {
  it('resolves valid non-collapsed selections inside #reader-article-panel', () => {
    const { document } = parseHTML(`
      <article>
        <h1 id="outside-title">Article Title</h1>
        <div id="reader-article-panel">
          <p id="p1">Hello <em>emphasized world</em> here.</p>
          <figure>
            <figcaption id="cap" data-tts-ignore>Figure caption text</figcaption>
          </figure>
          <input id="note-input" value="editable" />
          <div id="editable" contenteditable="true">Editable note</div>
        </div>
      </article>
    `);

    const panel = document.getElementById('reader-article-panel')!;
    const emText = document.querySelector('#p1 em')!.firstChild!;
    const selection = makeSelection({
      text: 'emphasized world',
      anchorNode: emText,
      rect: makeRect({ top: 180, bottom: 202, left: 140, right: 300 }),
    });

    const resolved = resolveReaderSelection(selection, panel);
    expect(resolved).not.toBeNull();
    expect(resolved?.text).toBe('emphasized world');
    expect(resolved?.startNode).toBe(emText);
    expect(resolved?.isInsideTtsIgnore).toBe(false);
    expect(resolved?.anchorRect.top).toBe(180);
  });

  it('rejects collapsed, whitespace-only, outside-panel, and interactive-input selections', () => {
    const { document } = parseHTML(`
      <article>
        <h1 id="outside-title">Outside Heading</h1>
        <div id="reader-article-panel">
          <p id="p1">Inside prose</p>
          <textarea id="ta">Inside textarea</textarea>
          <div id="ce" contenteditable="true">Inside contenteditable</div>
          <button id="btn">Copy</button>
        </div>
      </article>
    `);

    const panel = document.getElementById('reader-article-panel')!;
    const p1Text = document.getElementById('p1')!.firstChild!;
    const outsideText = document.getElementById('outside-title')!.firstChild!;

    // Collapsed
    expect(
      resolveReaderSelection(
        makeSelection({
          text: 'Inside',
          anchorNode: p1Text,
          isCollapsed: true,
        }),
        panel,
      ),
    ).toBeNull();

    // Whitespace-only
    expect(
      resolveReaderSelection(
        makeSelection({ text: '   \n ', anchorNode: p1Text }),
        panel,
      ),
    ).toBeNull();

    // Anchor outside panel
    expect(
      resolveReaderSelection(
        makeSelection({
          text: 'Outside Heading',
          anchorNode: outsideText,
          focusNode: p1Text,
        }),
        panel,
      ),
    ).toBeNull();

    // Focus outside panel
    expect(
      resolveReaderSelection(
        makeSelection({
          text: 'Inside prose',
          anchorNode: p1Text,
          focusNode: outsideText,
        }),
        panel,
      ),
    ).toBeNull();

    // Interactive inputs & contenteditable
    for (const id of ['ta', 'ce', 'btn']) {
      const node = document.getElementById(id)!.firstChild!;
      expect(isSelectionNodeInInteractiveInput(node, panel)).toBe(true);
      expect(
        resolveReaderSelection(
          makeSelection({ text: 'Inside', anchorNode: node }),
          panel,
        ),
      ).toBeNull();
    }
  });

  it('flags selections starting inside data-tts-ignore while keeping quote resolution available', () => {
    const { document } = parseHTML(`
      <div id="reader-article-panel">
        <aside data-tts-ignore><p id="ignored-p">Caption note</p></aside>
      </div>
    `);
    const panel = document.getElementById('reader-article-panel')!;
    const ignoredText = document.getElementById('ignored-p')!.firstChild!;

    expect(isSelectionNodeInTtsIgnore(ignoredText, panel)).toBe(true);
    const resolved = resolveReaderSelection(
      makeSelection({ text: 'Caption note', anchorNode: ignoredText }),
      panel,
    );
    expect(resolved).not.toBeNull();
    expect(resolved?.text).toBe('Caption note');
    expect(resolved?.isInsideTtsIgnore).toBe(true);
  });

  it('resolves child node when range.startContainer is an element with startOffset', () => {
    const { document } = parseHTML(`
      <div id="reader-article-panel"><p id="p1">First</p><p id="p2">Second</p></div>
    `);
    const panel = document.getElementById('reader-article-panel')!;
    const p2 = document.getElementById('p2')!;

    const resolved = resolveReaderSelection(
      makeSelection({
        text: 'Second',
        anchorNode: p2.firstChild!,
        startContainer: panel,
        startOffset: 1,
        endContainer: p2.firstChild!,
      }),
      panel,
    );
    expect(resolved).not.toBeNull();
    expect(resolved?.startNode).toBe(p2);
  });

  it('captures normalized quoteText plus up to 64 chars of prefixText and suffixText context', () => {
    const { document } = parseHTML(`
      <div id="reader-article-panel">
        <p id="p1">Alpha beta gamma delta target phrase epsilon zeta eta theta.</p>
      </div>
    `);
    const panel = document.getElementById('reader-article-panel')!;
    const p1Text = document.getElementById('p1')!.firstChild!;

    const resolved = resolveReaderSelection(
      makeSelection({
        text: 'target  phrase',
        anchorNode: p1Text,
        startContainer: p1Text,
        startOffset: 23,
        endContainer: p1Text,
      }),
      panel,
    );

    expect(resolved).not.toBeNull();
    expect(resolved?.quoteText).toBe('target phrase');
    expect(resolved?.prefixText).toBe('Alpha beta gamma delta ');
    expect(resolved?.suffixText).toBe(' epsilon zeta eta theta.');
    expect(resolved!.prefixText.length).toBeLessThanOrEqual(64);
    expect(resolved!.suffixText.length).toBeLessThanOrEqual(64);
  });
});

describe('applyArticleHighlights and findHighlightMatch', () => {
  it('disambiguates repeated quotes using prefixText and suffixText and wraps cross-element ranges in marks', () => {
    const { document } = parseHTML(`
      <div id="reader-article-panel">
        <p id="p1">First section mentions <em>repeated</em> quote before alpha.</p>
        <p id="p2">Second section mentions <strong>repeated</strong> quote before beta.</p>
      </div>
    `);
    const panel = document.getElementById('reader-article-panel')!;

    const match = findHighlightMatch(panel, {
      quoteText: 'repeated quote',
      prefixText: 'Second section mentions ',
      suffixText: ' before beta.',
    });
    expect(match).not.toBeNull();

    const applied = applyArticleHighlights(panel, [
      {
        id: 'hl-second',
        quoteText: 'repeated quote',
        prefixText: 'Second section mentions ',
        suffixText: ' before beta.',
        note: 'Second occurrence note',
      },
      {
        id: 'hl-first',
        quoteText: 'repeated quote',
        prefixText: 'First section mentions ',
        suffixText: ' before alpha.',
        note: '',
      },
      {
        id: 'hl-missing',
        quoteText: 'passage no longer present in DOM',
      },
    ]);

    expect(applied.anchoredIds).toEqual(['hl-first', 'hl-second']);
    expect(applied.unanchoredIds).toEqual(['hl-missing']);
    expect(applied.documentOrderIds).toEqual([
      'hl-first',
      'hl-second',
      'hl-missing',
    ]);

    const secondMarks = Array.from(
      panel.querySelectorAll('mark[data-highlight-id="hl-second"]'),
    );
    expect(secondMarks.length).toBeGreaterThanOrEqual(2);
    expect(secondMarks.map((m) => m.textContent).join('')).toBe(
      'repeated quote',
    );
    expect(secondMarks[0]?.getAttribute('data-highlight-has-note')).toBe(
      'true',
    );
    expect(document.getElementById('p2')?.textContent).toBe(
      'Second section mentions repeated quote before beta.',
    );

    clearArticleHighlights(panel);
    expect(panel.querySelectorAll('mark[data-highlight-id]')).toHaveLength(0);
    expect(document.getElementById('p2')?.textContent).toBe(
      'Second section mentions repeated quote before beta.',
    );
  });
});

describe('extractReadableParagraphBlocks', () => {
  it('extracts readable blocks while excluding hidden, empty, skipped, and data-tts-ignore elements', () => {
    const { document } = parseHTML(`
      <div id="reader-article-panel">
        <h2 id="h2">Section Heading</h2>
        <p id="p1">First readable paragraph.</p>
        <p id="p-empty">   </p>
        <p id="p-hidden" hidden>Hidden paragraph.</p>
        <p id="p-aria-hidden" aria-hidden="true">Screen reader hidden.</p>
        <p id="p-tts-ignore" data-tts-ignore>Ignored metadata.</p>
        <div class="reader-code-block">
          <div class="reader-code-header">TypeScript</div>
          <pre><code>const x = 1;</code></pre>
        </div>
        <blockquote>
          <p id="bq-p">Quoted insight inside blockquote.</p>
        </blockquote>
        <ul>
          <li id="li1">First list item</li>
          <li id="li2">Second list item</li>
        </ul>
        <p id="p-inline-ignore">Visible text <span data-tts-ignore>skip me</span> end.</p>
      </div>
    `);
    const panel = document.getElementById('reader-article-panel')!;
    const blocks = extractReadableParagraphBlocks(panel);

    expect(blocks.map((el) => el.id)).toEqual([
      'h2',
      'p1',
      'bq-p',
      'li1',
      'li2',
      'p-inline-ignore',
    ]);
  });
});

describe('extractReadableParagraphBlocks with bare root text', () => {
  it('never targets a link or line break that holds only part of the text', () => {
    const { document } = parseHTML(`
      <div id="panel">Bare intro with <a href="#x">a link</a><br>and more.<p id="p">A paragraph.</p><em id="whole">Whole run.</em></div>
    `);
    const blocks = extractReadableParagraphBlocks(
      document.getElementById('panel')!,
    );

    expect(blocks.map((el) => el.id)).toEqual(['p', 'whole']);
  });
});

describe('extractBlockHighlightAnchor', () => {
  it('extracts normalized quoteText, prefixText, and suffixText that re-anchor cleanly on duplicate paragraphs', () => {
    const { document } = parseHTML(`
      <div id="reader-article-panel">
        <p id="intro">Opening context before the first repeated block.</p>
        <p id="dup1">Identical   <em>repeated</em> paragraph.</p>
        <p id="middle">Unique middle bridge separating both copies.</p>
        <p id="dup2">Identical <strong>repeated</strong> paragraph.</p>
        <p id="outro">Closing context after the second repeated block.</p>
      </div>
    `);
    const panel = document.getElementById('reader-article-panel')!;
    const dup1 = document.getElementById('dup1')!;
    const dup2 = document.getElementById('dup2')!;

    const anchor1 = extractBlockHighlightAnchor(panel, dup1);
    const anchor2 = extractBlockHighlightAnchor(panel, dup2);

    expect(anchor1).not.toBeNull();
    expect(anchor2).not.toBeNull();
    expect(anchor1!.quoteText).toBe('Identical repeated paragraph.');
    expect(anchor2!.quoteText).toBe('Identical repeated paragraph.');
    expect(anchor1!.prefixText).toContain(
      'Opening context before the first repeated block.',
    );
    expect(anchor1!.suffixText).toContain(
      'Unique middle bridge separating both copies.',
    );
    expect(anchor2!.prefixText).toContain(
      'Unique middle bridge separating both copies.',
    );
    expect(anchor2!.suffixText).toContain(
      'Closing context after the second repeated block.',
    );

    const applied = applyArticleHighlights(panel, [
      {
        id: 'hl-dup-2',
        quoteText: anchor2!.quoteText,
        prefixText: anchor2!.prefixText,
        suffixText: anchor2!.suffixText,
      },
    ]);
    expect(applied.anchoredIds).toEqual(['hl-dup-2']);
    expect(dup1.querySelectorAll('mark[data-highlight-id]')).toHaveLength(0);
    expect(
      Array.from(dup2.querySelectorAll('mark[data-highlight-id="hl-dup-2"]'))
        .map((el) => el.textContent)
        .join(''),
    ).toBe('Identical repeated paragraph.');
  });

  it('returns null for blocks outside root or blocks with only ignored text', () => {
    const { document } = parseHTML(`
      <div id="reader-article-panel">
        <p id="ignored"><span data-tts-ignore>Only ignored</span></p>
      </div>
      <p id="outside">Outside panel</p>
    `);
    const panel = document.getElementById('reader-article-panel')!;
    expect(
      extractBlockHighlightAnchor(panel, document.getElementById('ignored')),
    ).toBeNull();
    expect(
      extractBlockHighlightAnchor(panel, document.getElementById('outside')),
    ).toBeNull();
  });
});

describe('findFirstVisibleParagraphIndex', () => {
  it('picks the first paragraph visible below the top reading margin', () => {
    const { document } = parseHTML(`
      <div id="panel">
        <p id="p1">Above viewport</p>
        <p id="p2">Visible first</p>
        <p id="p3">Visible second</p>
      </div>
    `);
    const p1 = document.getElementById('p1')!;
    const p2 = document.getElementById('p2')!;
    const p3 = document.getElementById('p3')!;

    p1.getBoundingClientRect = () =>
      makeRect({ top: -100, bottom: -20, height: 80 }) as DOMRect;
    p2.getBoundingClientRect = () =>
      makeRect({ top: 80, bottom: 140, height: 60 }) as DOMRect;
    p3.getBoundingClientRect = () =>
      makeRect({ top: 160, bottom: 220, height: 60 }) as DOMRect;

    const scrollContainer = {
      clientHeight: 600,
      getBoundingClientRect: () => ({ top: 0, bottom: 600, height: 600 }),
    };

    expect(findFirstVisibleParagraphIndex([p1, p2, p3], scrollContainer)).toBe(
      1,
    );
    expect(findFirstVisibleParagraphIndex([], scrollContainer)).toBe(-1);
  });
});
