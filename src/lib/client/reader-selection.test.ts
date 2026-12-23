import { parseHTML } from 'linkedom';
import { describe, expect, it } from 'vitest';
import {
  applyArticleHighlights,
  clearArticleHighlights,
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
