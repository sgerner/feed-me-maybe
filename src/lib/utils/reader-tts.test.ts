import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseHTML } from 'linkedom';
import { describe, expect, it } from 'vitest';
import { renderContent } from './format';
import {
  clampSpeechRate,
  clearActiveSpeechBlockState,
  DEFAULT_SPEECH_RATE,
  extractReaderSpeechBlocks,
  findInitialSpeechBlockIndex,
  formatPausedSpeechStatus,
  formatSpeechJumpMenuLabels,
  formatSpeechJumpToolbarLabel,
  formatSpeechRate,
  formatSpokenBlockDescription,
  isScrollViewportAtCompletion,
  isSpeechSkipIgnoredTarget,
  MAX_SPEECH_CHUNK_LENGTH,
  parseStoredSpeechRate,
  READER_SPEECH_DESCRIPTION_ID,
  resolveReaderSpeechShortcut,
  setActiveSpeechBlockState,
  splitTextIntoSpeechChunks,
  type ReaderSpeechShortcutContext,
} from './reader-tts';
import type { DocumentLike } from './keyboard-shortcuts';

describe('extractReaderSpeechBlocks', () => {
  it('includes the article headline first followed by readable prose blocks', () => {
    const { document } = parseHTML(
      `<article>
        <h1 id="article-title">Designing Calm Feed Readers</h1>
        <div id="content">
          <p>First paragraph of the essay.</p>
          <h2> Core Principles </h2>
          <p>Second paragraph with <code>inlineCode()</code> preserved.</p>
          <p data-tts-ignore>No content available.</p>
        </div>
      </article>`,
    );
    const titleEl = document.getElementById('article-title');
    const contentEl = document.getElementById('content');

    const blocks = extractReaderSpeechBlocks(contentEl, {
      title: '  Designing Calm   Feed Readers ',
      titleElement: titleEl,
    });

    expect(
      blocks.map((block) => ({ text: block.text, isTitle: block.isTitle })),
    ).toEqual([
      { text: 'Designing Calm Feed Readers', isTitle: true },
      { text: 'First paragraph of the essay.', isTitle: false },
      { text: 'Core Principles', isTitle: false },
      {
        text: 'Second paragraph with inlineCode() preserved.',
        isTitle: false,
      },
    ]);
    expect(blocks[0]?.element).toBe(titleEl);
    expect(blocks[1]?.element?.tagName.toLowerCase()).toBe('p');
  });

  it('skips pre, table, svg, and footnote backlinks while preserving surrounding prose and nested lists', () => {
    const rawHtml = `
      <p>Claim supported by evidence<sup id="fnref:1"><a href="#fn:1">[1]</a></sup>.</p>
      <pre><code>const secret = computeMatrix();\nconsole.log(secret);</code></pre>
      <table>
        <caption>Quarterly figures</caption>
        <thead><tr><th>Metric</th><th>Value</th></tr></thead>
        <tbody><tr><td>Latency</td><td>12ms</td></tr></tbody>
      </table>
      <p>Icon label <svg><text>Hidden SVG Label</text></svg> continues cleanly.</p>
      <ul>
        <li>Outer bullet<ul><li>Nested bullet</li></ul></li>
      </ul>
      <ol>
        <li id="fn:1">Primary source citation <a href="#fnref%3A1">↩</a></li>
        <li id="fn:2">Secondary note <a href="#fnref:2">↩︎</a></li>
      </ol>
    `;
    const sanitized = renderContent(rawHtml, 'https://example.com/post');
    const { document } = parseHTML(`<div id="content">${sanitized}</div>`);
    const contentEl = document.getElementById('content');

    const blocks = extractReaderSpeechBlocks(contentEl, {
      title: 'Research Notes',
    });
    const texts = blocks.map((b) => b.text);

    expect(texts).toEqual([
      'Research Notes',
      'Claim supported by evidence[1].',
      'Icon label continues cleanly.',
      'Outer bullet',
      'Nested bullet',
      'Primary source citation',
      'Secondary note',
    ]);
    expect(texts.join(' ')).not.toContain('computeMatrix');
    expect(texts.join(' ')).not.toContain('Quarterly');
    expect(texts.join(' ')).not.toContain('Latency');
    expect(texts.join(' ')).not.toContain('Hidden SVG Label');
    expect(texts.join(' ')).not.toContain('↩');
  });

  it('joins adjacent inline elements and line breaks with spaces without detaching punctuation', () => {
    const { document } = parseHTML(
      `<div id="content">
        <p><span>Hello</span><span>world</span></p>
        <p><strong>Part 1:</strong><em>Getting started</em></p>
        <p>First line<br />Second line</p>
        <p>Read <a href="https://example.com">this guide</a>, then continue.</p>
      </div>`,
    );
    const contentEl = document.getElementById('content');

    const texts = extractReaderSpeechBlocks(contentEl).map((b) => b.text);
    expect(texts).toEqual([
      'Hello world',
      'Part 1: Getting started',
      'First line Second line',
      'Read this guide, then continue.',
    ]);
  });

  it('splits oversized blocks on sentence boundaries under 1,800 characters and handles run-on fallbacks', () => {
    const sentences = Array.from(
      { length: 45 },
      (_, idx) =>
        `Sentence ${idx + 1} explains how chunked Web Speech utterances avoid browser truncation limits cleanly.`,
    );
    const paragraph = sentences.join(' ');
    expect(paragraph.length).toBeGreaterThan(3600);

    const { document } = parseHTML(
      `<div id="content"><p id="long-p">${paragraph}</p></div>`,
    );
    const contentEl = document.getElementById('content');
    const longP = document.getElementById('long-p');

    const blocks = extractReaderSpeechBlocks(contentEl);
    expect(blocks.length).toBeGreaterThanOrEqual(3);
    for (const block of blocks) {
      expect(block.text.length).toBeLessThan(MAX_SPEECH_CHUNK_LENGTH);
      expect(block.text.endsWith('.')).toBe(true);
      expect(block.element).toBe(longP);
    }
    expect(blocks.map((b) => b.text).join(' ')).toBe(paragraph);

    // Run-on word list and unbroken token still stay strictly under 1,800 chars
    const runOnWords = Array.from({ length: 500 }, (_, i) => `token${i}`).join(
      ' ',
    );
    const wordChunks = splitTextIntoSpeechChunks(runOnWords);
    expect(wordChunks.length).toBeGreaterThan(1);
    for (const chunk of wordChunks) {
      expect(chunk.length).toBeLessThan(MAX_SPEECH_CHUNK_LENGTH);
    }

    const unbroken = 'x'.repeat(4100);
    const sliced = splitTextIntoSpeechChunks(unbroken);
    expect(sliced.map((s) => s.length)).toEqual([1799, 1799, 502]);
    expect(sliced.join('')).toBe(unbroken);
  });
});

describe('spoken block ARIA state and label helpers', () => {
  it('syncs aria-current="step" and token-safe aria-describedby without clobbering existing tokens or aria-current="location"', () => {
    const { document } = parseHTML(
      `<article>
        <p id="plain-p">Plain paragraph.</p>
        <p id="annotated-p" aria-describedby="fn-1 note-2">Annotated paragraph.</p>
        <a id="outline-link" href="#sec-1" aria-current="location">Section 1</a>
      </article>`,
    );
    const plainP = document.getElementById('plain-p')!;
    const annotatedP = document.getElementById('annotated-p')!;
    const outlineLink = document.getElementById('outline-link')!;

    setActiveSpeechBlockState(plainP);
    setActiveSpeechBlockState(plainP);
    expect(plainP.getAttribute('data-tts-active')).toBe('true');
    expect(plainP.getAttribute('aria-current')).toBe('step');
    expect(plainP.getAttribute('aria-describedby')).toBe(
      READER_SPEECH_DESCRIPTION_ID,
    );

    clearActiveSpeechBlockState(plainP);
    expect(plainP.hasAttribute('data-tts-active')).toBe(false);
    expect(plainP.hasAttribute('aria-current')).toBe(false);
    expect(plainP.hasAttribute('aria-describedby')).toBe(false);

    setActiveSpeechBlockState(annotatedP);
    expect(annotatedP.getAttribute('aria-current')).toBe('step');
    expect(annotatedP.getAttribute('aria-describedby')).toBe(
      `fn-1 note-2 ${READER_SPEECH_DESCRIPTION_ID}`,
    );

    clearActiveSpeechBlockState(annotatedP);
    expect(annotatedP.hasAttribute('data-tts-active')).toBe(false);
    expect(annotatedP.hasAttribute('aria-current')).toBe(false);
    expect(annotatedP.getAttribute('aria-describedby')).toBe('fn-1 note-2');

    clearActiveSpeechBlockState(outlineLink);
    expect(outlineLink.getAttribute('aria-current')).toBe('location');
  });

  it('formats active descriptions, silences live status while speaking, and includes block counts in jump labels', () => {
    expect(formatSpokenBlockDescription('idle', 0, 5)).toBe('');
    expect(formatSpokenBlockDescription('speaking', 0, 5)).toBe(
      'Currently reading aloud, block 1 of 5',
    );
    expect(formatSpokenBlockDescription('paused', 2, 5)).toBe(
      'Paused reading aloud, block 3 of 5',
    );

    expect(
      formatPausedSpeechStatus('speaking', 1, 4, {
        text: 'Spoken paragraph',
        isTitle: false,
      }),
    ).toBe('');
    expect(
      formatPausedSpeechStatus('idle', 1, 4, {
        text: 'Spoken paragraph',
        isTitle: false,
      }),
    ).toBe('');
    expect(
      formatPausedSpeechStatus('paused', 1, 4, {
        text: 'Core Principles',
        isTitle: false,
      }),
    ).toBe('Paused reading aloud, block 2 of 4: Core Principles');

    const longText = 'word '.repeat(30).trim();
    const truncatedStatus = formatPausedSpeechStatus('paused', 0, 3, {
      text: longText,
      isTitle: false,
    });
    expect(truncatedStatus).toMatch(
      /^Paused reading aloud, block 1 of 3: word .*…$/,
    );

    expect(formatSpeechJumpToolbarLabel(0, 0)).toBe('Jump to spoken block');
    expect(formatSpeechJumpToolbarLabel(1, 8)).toBe(
      'Jump to spoken block (2 of 8)',
    );
    expect(formatSpeechJumpMenuLabels(1, 8)).toEqual({
      visibleLabel: 'Jump (2/8)',
      ariaLabel: 'Jump (2/8) to spoken block',
      title: 'Jump to spoken block (2 of 8)',
    });
  });
});

describe('findInitialSpeechBlockIndex', () => {
  function attachRect(
    el: HTMLElement,
    rect: { top: number; bottom: number; height?: number; width?: number },
  ) {
    el.getBoundingClientRect = () =>
      ({
        top: rect.top,
        bottom: rect.bottom,
        left: 0,
        right: 680,
        width: rect.width ?? 680,
        height: rect.height ?? rect.bottom - rect.top,
        x: 0,
        y: rect.top,
        toJSON: () => ({}),
      }) as DOMRect;
  }

  it('starts at index 0 when near the top (including 25px and 60px offsets) and selects the topmost prose block below the top reading margin when scrolled', () => {
    const { document } = parseHTML(
      `<article>
        <h1 id="title">Article Title</h1>
        <div id="content">
          <p id="p0">Clipped upper paragraph.</p>
          <p id="p1">Topmost readable paragraph.</p>
          <p id="p2">${'Centered paragraph sentence. '.repeat(90)}</p>
          <p id="p3">Following paragraph.</p>
        </div>
      </article>`,
    );
    const titleEl = document.getElementById('title')!;
    const contentEl = document.getElementById('content')!;
    const p0 = document.getElementById('p0')!;
    const p1 = document.getElementById('p1')!;
    const p2 = document.getElementById('p2')!;
    const p3 = document.getElementById('p3')!;

    const blocks = extractReaderSpeechBlocks(contentEl, {
      title: 'Article Title',
      titleElement: titleEl,
    });
    // p2 is > 1800 chars, so it spans multiple chunks
    expect(blocks.filter((b) => b.element === p2).length).toBeGreaterThan(1);

    // Unscrolled at top of #main-content: starts at title (index 0)
    attachRect(titleEl, { top: 140, bottom: 190 });
    attachRect(p0, { top: 210, bottom: 260 });
    attachRect(p1, { top: 280, bottom: 350 });
    attachRect(p2, { top: 380, bottom: 560 });
    attachRect(p3, { top: 590, bottom: 700 });

    const unscrolledMain = {
      scrollTop: 0,
      scrollHeight: 2000,
      clientHeight: 800,
      getBoundingClientRect: () => ({ top: 0, bottom: 800, height: 800 }),
    };
    expect(findInitialSpeechBlockIndex(blocks, unscrolledMain)).toBe(0);

    // Minor 25px scroll nudge: title remains visible near top -> starts at index 0 (not centerY p2)
    attachRect(titleEl, { top: 115, bottom: 165 });
    attachRect(p0, { top: 185, bottom: 235 });
    attachRect(p1, { top: 255, bottom: 325 });
    attachRect(p2, { top: 355, bottom: 535 });
    attachRect(p3, { top: 565, bottom: 675 });
    expect(
      findInitialSpeechBlockIndex(blocks, {
        ...unscrolledMain,
        scrollTop: 25,
      }),
    ).toBe(0);

    // Minor 60px scroll nudge with visible title: still starts at index 0
    attachRect(titleEl, { top: 80, bottom: 130 });
    attachRect(p0, { top: 150, bottom: 200 });
    attachRect(p1, { top: 220, bottom: 290 });
    attachRect(p2, { top: 320, bottom: 500 });
    expect(
      findInitialSpeechBlockIndex(blocks, {
        ...unscrolledMain,
        scrollTop: 60,
      }),
    ).toBe(0);

    // 60px scroll on compact header where title scrolled into top margin: selects topmost prose block (p0), not midpoint p2
    attachRect(titleEl, { top: -20, bottom: 24 });
    attachRect(p0, { top: 48, bottom: 130 });
    attachRect(p1, { top: 155, bottom: 240 });
    attachRect(p2, { top: 360, bottom: 540 });
    const firstP0Index = blocks.findIndex((b) => b.element === p0);
    expect(
      findInitialSpeechBlockIndex(blocks, {
        ...unscrolledMain,
        scrollTop: 60,
      }),
    ).toBe(firstP0Index);

    // Scrolled partway down: skips p0 clipped inside top reading margin (bottom 24 <= 40) and selects topmost prose p1 (not midpoint p2)
    attachRect(titleEl, { top: -480, bottom: -430 });
    attachRect(p0, { top: -80, bottom: 24 });
    attachRect(p1, { top: 80, bottom: 210 });
    attachRect(p2, { top: 360, bottom: 560 });
    attachRect(p3, { top: 590, bottom: 710 });

    const scrolledMain = {
      scrollTop: 620,
      scrollHeight: 2000,
      clientHeight: 800,
      getBoundingClientRect: () => ({ top: 0, bottom: 800, height: 800 }),
    };
    const firstP1Index = blocks.findIndex((b) => b.element === p1);
    expect(findInitialSpeechBlockIndex(blocks, scrolledMain)).toBe(
      firstP1Index,
    );
  });

  it('restarts at index 0 when scroll progress reaches completion or completed option is set', () => {
    const { document } = parseHTML(
      `<article>
        <h1 id="title">Completed Essay</h1>
        <div id="content">
          <p id="p1">Opening paragraph.</p>
          <p id="p2">Middle paragraph.</p>
          <p id="p3">Final paragraph at the bottom.</p>
        </div>
      </article>`,
    );
    const titleEl = document.getElementById('title')!;
    const contentEl = document.getElementById('content')!;
    const p1 = document.getElementById('p1')!;
    const p2 = document.getElementById('p2')!;
    const p3 = document.getElementById('p3')!;

    const blocks = extractReaderSpeechBlocks(contentEl, {
      title: 'Completed Essay',
      titleElement: titleEl,
    });

    attachRect(titleEl, { top: -1150, bottom: -1100 });
    attachRect(p1, { top: -980, bottom: -840 });
    attachRect(p2, { top: 120, bottom: 320 });
    attachRect(p3, { top: 360, bottom: 560 });

    const atBottomMain = {
      scrollTop: 1200,
      scrollHeight: 2000,
      clientHeight: 800,
      getBoundingClientRect: () => ({ top: 0, bottom: 800, height: 800 }),
    };

    expect(isScrollViewportAtCompletion(atBottomMain)).toBe(true);
    expect(
      isScrollViewportAtCompletion({
        ...atBottomMain,
        scrollTop: 600,
      }),
    ).toBe(false);
    expect(
      isScrollViewportAtCompletion(
        {
          ...atBottomMain,
          scrollTop: 600,
        },
        100,
      ),
    ).toBe(true);

    expect(findInitialSpeechBlockIndex(blocks, atBottomMain)).toBe(0);
    expect(
      findInitialSpeechBlockIndex(
        blocks,
        { ...atBottomMain, scrollTop: 950 },
        { completed: true },
      ),
    ).toBe(0);
    expect(
      findInitialSpeechBlockIndex(
        blocks,
        { ...atBottomMain, scrollTop: 950 },
        { readingProgress: 100 },
      ),
    ).toBe(0);
  });
});

describe('speech rate persistence helpers', () => {
  it('clamps, parses, and formats speech rates between 0.75x and 2x', () => {
    expect(clampSpeechRate(0.4)).toBe(0.75);
    expect(clampSpeechRate(2.8)).toBe(2);
    expect(clampSpeechRate(1.25)).toBe(1.25);
    expect(clampSpeechRate(Number.NaN)).toBe(DEFAULT_SPEECH_RATE);

    expect(parseStoredSpeechRate(null)).toBe(1);
    expect(parseStoredSpeechRate('')).toBe(1);
    expect(parseStoredSpeechRate('invalid')).toBe(1);
    expect(parseStoredSpeechRate('1.5')).toBe(1.5);
    expect(parseStoredSpeechRate('0.2')).toBe(0.75);
    expect(parseStoredSpeechRate('3.5')).toBe(2);

    expect(formatSpeechRate(1)).toBe('1x');
    expect(formatSpeechRate(1.25)).toBe('1.25x');
    expect(formatSpeechRate(1.5)).toBe('1.5x');
    expect(formatSpeechRate(2)).toBe('2x');
  });
});

describe('resolveReaderSpeechShortcut and target guards', () => {
  function makeEvent(
    key: string,
    overrides: Partial<{
      shiftKey: boolean;
      altKey: boolean;
      ctrlKey: boolean;
      metaKey: boolean;
      isComposing: boolean;
      repeat: boolean;
      defaultPrevented: boolean;
      target: unknown;
    }> = {},
  ) {
    return {
      key,
      shiftKey: false,
      altKey: false,
      ctrlKey: false,
      metaKey: false,
      isComposing: false,
      repeat: false,
      defaultPrevented: false,
      target: { tagName: 'DIV' },
      ...overrides,
    };
  }

  const cleanDoc: DocumentLike = {
    activeElement: { tagName: 'BODY' },
    querySelector: () => null,
  };

  const baseContext: ReaderSpeechShortcutContext = {
    isReaderMode: true,
    lightboxOpen: false,
    speechState: 'speaking',
    singleKeyShortcutsEnabled: true,
    doc: cleanDoc,
  };

  it('maps p, Shift+P, comma, period, ArrowLeft, and ArrowRight according to playback state', () => {
    expect(resolveReaderSpeechShortcut(makeEvent('p'), baseContext)).toBe(
      'toggle',
    );
    expect(
      resolveReaderSpeechShortcut(makeEvent('p'), {
        ...baseContext,
        speechState: 'idle',
      }),
    ).toBe('toggle');
    expect(
      resolveReaderSpeechShortcut(
        makeEvent('P', { shiftKey: true }),
        baseContext,
      ),
    ).toBe('stop');
    expect(
      resolveReaderSpeechShortcut(makeEvent('P', { shiftKey: true }), {
        ...baseContext,
        speechState: 'paused',
      }),
    ).toBe('stop');
    expect(
      resolveReaderSpeechShortcut(makeEvent('P', { shiftKey: true }), {
        ...baseContext,
        speechState: 'idle',
      }),
    ).toBeNull();

    expect(resolveReaderSpeechShortcut(makeEvent(','), baseContext)).toBe(
      'rate-down',
    );
    expect(resolveReaderSpeechShortcut(makeEvent('.'), baseContext)).toBe(
      'rate-up',
    );
    expect(
      resolveReaderSpeechShortcut(makeEvent('ArrowLeft'), baseContext),
    ).toBe('skip-prev');
    expect(
      resolveReaderSpeechShortcut(makeEvent('ArrowRight'), baseContext),
    ).toBe('skip-next');
    expect(
      resolveReaderSpeechShortcut(makeEvent('ArrowRight'), {
        ...baseContext,
        speechState: 'idle',
      }),
    ).toBeNull();
  });

  it('ignores ArrowLeft/ArrowRight when lightboxOpen is true or focus/target sits inside pre or table', () => {
    const { document } = parseHTML(
      `<div>
        <pre id="code-block" tabindex="0"><code id="code-inner">x = 1</code></pre>
        <table id="data-table"><tr><td><a id="table-link" href="#a">Cell</a></td></tr></table>
      </div>`,
    );
    const preEl = document.getElementById('code-block')!;
    const codeInner = document.getElementById('code-inner')!;
    const tableLink = document.getElementById('table-link')!;

    expect(isSpeechSkipIgnoredTarget(preEl)).toBe(true);
    expect(isSpeechSkipIgnoredTarget(codeInner)).toBe(true);
    expect(isSpeechSkipIgnoredTarget(tableLink)).toBe(true);

    expect(
      resolveReaderSpeechShortcut(makeEvent('ArrowRight'), {
        ...baseContext,
        lightboxOpen: true,
      }),
    ).toBeNull();
    expect(
      resolveReaderSpeechShortcut(
        makeEvent('ArrowLeft', { target: codeInner }),
        baseContext,
      ),
    ).toBeNull();
    expect(
      resolveReaderSpeechShortcut(makeEvent('ArrowRight'), {
        ...baseContext,
        doc: {
          activeElement: tableLink,
          querySelector: () => null,
        },
      }),
    ).toBeNull();
  });

  it('blocks shortcuts on editable inputs, modals, open menus, modifiers, non-reader mode, and disabled single-key preference', () => {
    expect(
      resolveReaderSpeechShortcut(
        makeEvent('p', { target: { tagName: 'INPUT' } }),
        baseContext,
      ),
    ).toBeNull();
    expect(
      resolveReaderSpeechShortcut(
        makeEvent('p', { ctrlKey: true }),
        baseContext,
      ),
    ).toBeNull();
    expect(
      resolveReaderSpeechShortcut(
        makeEvent('ArrowLeft', { altKey: true }),
        baseContext,
      ),
    ).toBeNull();
    expect(
      resolveReaderSpeechShortcut(makeEvent('p'), {
        ...baseContext,
        isReaderMode: false,
      }),
    ).toBeNull();
    expect(
      resolveReaderSpeechShortcut(makeEvent('p'), {
        ...baseContext,
        singleKeyShortcutsEnabled: false,
      }),
    ).toBeNull();
    expect(
      resolveReaderSpeechShortcut(makeEvent('.'), {
        ...baseContext,
        doc: {
          activeElement: { tagName: 'BODY' },
          querySelector: (selector: string) =>
            selector.includes('dialog[open]') ? { tagName: 'DIALOG' } : null,
        },
      }),
    ).toBeNull();
  });

  it('styles [data-tts-active="true"] with an inset :focus-visible outline and responsive speech bar in app.css and documents speech shortcuts in KeyboardShortcuts.svelte', () => {
    const css = readFileSync(resolve(process.cwd(), 'src/app.css'), 'utf8');
    expect(css).toMatch(/\.prose-glass \[data-tts-active=['"]true['"]\]/);
    expect(css).toMatch(
      /\.prose-glass \[data-tts-active=['"]true['"]\]:focus-visible\s*\{[^}]*outline-offset:\s*-2px;/,
    );

    const shortcutsModal = readFileSync(
      resolve(process.cwd(), 'src/lib/components/KeyboardShortcuts.svelte'),
      'utf8',
    );
    expect(shortcutsModal).toContain("key: 'p'");
    expect(shortcutsModal).toContain("key: 'Shift+P'");
    expect(shortcutsModal).toContain("key: ','");
    expect(shortcutsModal).toContain("key: '.'");
    expect(shortcutsModal).toContain('speech, and article triage shortcuts');

    // Tablet (<1024px) stacks .reader-action-bar-tts and elevates --fmm-reader-toast-bottom; >=1024px uses single row
    expect(css).toContain('--fmm-reader-toast-bottom');
    expect(css).toContain(
      'max-width: min(56rem, calc(100vw - var(--fmm-sidebar-width) - 4rem))',
    );
    expect(css).toMatch(
      /@media\s*\(min-width:\s*1024px\)\s*\{[\s\S]*?\.reader-action-bar-tts\s*\{[\s\S]*?flex-direction:\s*row;/,
    );

    const layoutSvelte = readFileSync(
      resolve(process.cwd(), 'src/routes/+layout.svelte'),
      'utf8',
    );
    expect(layoutSvelte).toContain('bottom-[var(--fmm-reader-toast-bottom)]');
  });
});
