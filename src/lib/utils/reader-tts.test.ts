import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseHTML } from 'linkedom';
import { describe, expect, it } from 'vitest';
import { renderContent } from './format';
import {
  buildReaderMediaArtwork,
  cancelSpeechSynthesisSafely,
  clampSpeechRate,
  clearActiveSpeechBlockState,
  clearReaderMediaSession,
  createReaderSpeechUtterance,
  DEFAULT_SPEECH_AUTO_ADVANCE,
  DEFAULT_SPEECH_RATE,
  extractReaderSpeechBlocks,
  findClickedSpeechBlockIndex,
  findInitialSpeechBlockIndex,
  findSpeechBlockIndexForNode,
  formatPausedSpeechStatus,
  formatSpeechJumpMenuLabels,
  formatSpeechJumpToolbarLabel,
  formatSpeechLanguageLabel,
  formatSpeechRate,
  formatSpokenBlockDescription,
  getAvailableSpeechVoices,
  getPrimarySpeechLangSubtag,
  groupSpeechVoicesByLanguage,
  isScrollViewportAtCompletion,
  isSpeechPreferenceStorageEvent,
  isSpeechSkipIgnoredTarget,
  MAX_SPEECH_CHUNK_LENGTH,
  normalizeSpeechLangTag,
  parseStoredSpeechAutoAdvance,
  parseStoredSpeechRate,
  parseStoredSpeechVoice,
  READER_SPEECH_DESCRIPTION_ID,
  readStoredSpeechAutoAdvance,
  readStoredSpeechPreferences,
  readStoredSpeechRate,
  readStoredSpeechVoice,
  resolveReaderSpeechShortcut,
  resolveSpeechVoice,
  setActiveSpeechBlockState,
  SPEECH_AUTO_ADVANCE_STORAGE_KEY,
  SPEECH_RATE_STORAGE_KEY,
  SPEECH_VOICE_STORAGE_KEY,
  splitTextIntoSpeechChunks,
  syncReaderMediaSession,
  writeStoredSpeechAutoAdvance,
  writeStoredSpeechRate,
  writeStoredSpeechVoice,
  type ReaderSpeechShortcutContext,
  type SpeechVoiceLike,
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

  it('ignores ArrowLeft/ArrowRight when focus or target sits on role="tab" or inside role="tablist"', () => {
    const { document } = parseHTML(
      `<div role="tablist" id="source-tablist" aria-label="Article content source">
        <button id="tab-feed" type="button" role="tab" aria-selected="true"><span>Feed HTML</span></button>
        <button id="tab-full" type="button" role="tab" aria-selected="false">Full text</button>
      </div>`,
    );
    const tablistEl = document.getElementById('source-tablist')!;
    const feedTab = document.getElementById('tab-feed')!;
    const feedTabLabel = feedTab.querySelector('span')!;

    expect(isSpeechSkipIgnoredTarget(feedTab)).toBe(true);
    expect(isSpeechSkipIgnoredTarget(feedTabLabel)).toBe(true);
    expect(isSpeechSkipIgnoredTarget(tablistEl)).toBe(true);

    expect(
      resolveReaderSpeechShortcut(
        makeEvent('ArrowRight', { target: feedTab }),
        baseContext,
      ),
    ).toBeNull();
    expect(
      resolveReaderSpeechShortcut(
        makeEvent('ArrowLeft', { target: feedTabLabel }),
        baseContext,
      ),
    ).toBeNull();
    expect(
      resolveReaderSpeechShortcut(makeEvent('ArrowRight'), {
        ...baseContext,
        doc: {
          activeElement: feedTab,
          querySelector: () => null,
        },
      }),
    ).toBeNull();
    expect(
      resolveReaderSpeechShortcut(makeEvent('ArrowLeft'), {
        ...baseContext,
        doc: {
          activeElement: tablistEl,
          querySelector: () => null,
        },
      }),
    ).toBeNull();
    // Non-arrow Read Aloud shortcuts like 'p' still work while focused on a tab
    expect(
      resolveReaderSpeechShortcut(
        makeEvent('p', { target: feedTab }),
        baseContext,
      ),
    ).toBe('toggle');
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

describe('speech voice discovery, grouping, language fallback, and storage helpers', () => {
  const sampleVoices: SpeechVoiceLike[] = [
    {
      voiceURI: 'com.example.en-gb.daniel',
      name: 'Daniel',
      lang: 'en_gb',
      localService: true,
      default: false,
    },
    {
      voiceURI: 'com.example.en-us.samantha',
      name: 'Samantha',
      lang: 'en-US',
      localService: true,
      default: true,
    },
    {
      voiceURI: 'com.example.en-us.alex',
      name: 'Alex',
      lang: 'en-US',
      localService: false,
      default: false,
    },
    {
      voiceURI: 'com.example.fr-fr.thomas',
      name: 'Thomas',
      lang: 'fr-FR',
      localService: true,
      default: false,
    },
    {
      voiceURI: 'com.example.ja-jp.kyoko',
      name: 'Kyoko',
      lang: 'ja-JP',
      localService: true,
      default: false,
    },
  ];

  it('normalizes language tags, deduplicates getVoices(), and groups voices by language', () => {
    expect(normalizeSpeechLangTag(' en_us ')).toBe('en-US');
    expect(normalizeSpeechLangTag('zh_hans_cn')).toBe('zh-Hans-CN');
    expect(getPrimarySpeechLangSubtag('pt-BR')).toBe('pt');
    expect(formatSpeechLanguageLabel('fr-FR')).toContain('fr-FR');

    const deduped = getAvailableSpeechVoices({
      getVoices: () => [...sampleVoices, { ...sampleVoices[1] }],
    });
    expect(deduped).toHaveLength(5);

    const groups = groupSpeechVoicesByLanguage(deduped, 'fr-FR');
    expect(groups.map((g) => g.lang)).toEqual([
      'fr-FR',
      'en-US',
      'en-GB',
      'ja-JP',
    ]);
    const enUsGroup = groups.find((g) => g.lang === 'en-US')!;
    expect(enUsGroup.voices.map((v) => v.name)).toEqual(['Alex', 'Samantha']);
  });

  it('resolves preferred voice URI first and falls back across block, article, document, and navigator languages', () => {
    // 1. Saved preferred voice matches directly
    const byUri = resolveSpeechVoice(sampleVoices, {
      preferredVoiceURI: 'com.example.ja-jp.kyoko',
      articleLang: 'en-US',
    });
    expect(byUri?.name).toBe('Kyoko');
    expect(byUri?.lang).toBe('ja-JP');

    // 2. Missing preferred voice falls back to block language first, then article language
    const byBlockLang = resolveSpeechVoice(sampleVoices, {
      preferredVoiceURI: 'missing.voice.id',
      blockLang: 'fr-CA',
      articleLang: 'en-US',
      documentLang: 'en-US',
    });
    expect(byBlockLang?.name).toBe('Thomas');
    expect(byBlockLang?.lang).toBe('fr-FR');

    // 3. Exact dialect match beats primary-subtag default
    const byExactDialect = resolveSpeechVoice(sampleVoices, {
      articleLang: 'en-GB',
      documentLang: 'en-US',
    });
    expect(byExactDialect?.name).toBe('Daniel');
    expect(normalizeSpeechLangTag(byExactDialect?.lang)).toBe('en-GB');

    // 4. Unmatched article language falls back to default voice
    const fallbackDefault = resolveSpeechVoice(sampleVoices, {
      articleLang: 'de-DE',
      documentLang: 'es-ES',
      navigatorLang: 'it-IT',
    });
    expect(fallbackDefault?.name).toBe('Samantha');
  });

  it('persists and parses speech rate, preferred voice, and auto-advance preferences safely', () => {
    const map = new Map<string, string>();
    const storage = {
      get length() {
        return map.size;
      },
      clear: () => map.clear(),
      key: (i: number) => Array.from(map.keys())[i] ?? null,
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => {
        map.set(k, v);
      },
      removeItem: (k: string) => {
        map.delete(k);
      },
    };
    const prevStorage = Object.getOwnPropertyDescriptor(
      globalThis,
      'localStorage',
    );
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      writable: true,
      value: storage,
    });

    try {
      expect(parseStoredSpeechVoice(null)).toBe('');
      expect(parseStoredSpeechVoice('  voice.one  ')).toBe('voice.one');
      expect(parseStoredSpeechVoice('x'.repeat(600))).toBe('');

      expect(parseStoredSpeechAutoAdvance(null)).toBe(
        DEFAULT_SPEECH_AUTO_ADVANCE,
      );
      expect(parseStoredSpeechAutoAdvance('true')).toBe(true);
      expect(parseStoredSpeechAutoAdvance('1')).toBe(true);
      expect(parseStoredSpeechAutoAdvance('false')).toBe(false);

      writeStoredSpeechRate(1.75);
      expect(map.get(SPEECH_RATE_STORAGE_KEY)).toBe('1.75');
      expect(readStoredSpeechRate()).toBe(1.75);

      writeStoredSpeechVoice('com.example.fr-fr.thomas');
      expect(map.get(SPEECH_VOICE_STORAGE_KEY)).toBe(
        'com.example.fr-fr.thomas',
      );
      expect(readStoredSpeechVoice()).toBe('com.example.fr-fr.thomas');

      writeStoredSpeechVoice('   ');
      expect(map.has(SPEECH_VOICE_STORAGE_KEY)).toBe(false);
      expect(readStoredSpeechVoice()).toBe('');

      writeStoredSpeechAutoAdvance(true);
      expect(map.get(SPEECH_AUTO_ADVANCE_STORAGE_KEY)).toBe('true');
      expect(readStoredSpeechAutoAdvance()).toBe(true);
    } finally {
      if (prevStorage) {
        Object.defineProperty(globalThis, 'localStorage', prevStorage);
      } else {
        Reflect.deleteProperty(globalThis, 'localStorage');
      }
    }
  });
});

describe('findClickedSpeechBlockIndex and MediaSession synchronization', () => {
  it('resolves tapped prose blocks (including inline descendants and multi-chunk paragraphs) while ignoring links, code, tables, and selections', () => {
    const longSentence =
      'Calm typography helps readers stay focused across long paragraphs. ';
    const multiChunkParagraph = longSentence.repeat(40);
    const { document } = parseHTML(
      `<article>
        <h1 id="title">Readable Essay</h1>
        <div id="content">
          <nav data-reader-outline="true"><p id="outline-note">Outline note</p></nav>
          <p id="p1">Opening paragraph with <em id="inline-em">emphasized prose</em> and <a id="inline-link" href="https://example.com">an external link</a>.</p>
          <pre id="code"><code id="code-inner">const x = 1;</code></pre>
          <table id="tbl"><tr><td id="cell">Cell text</td></tr></table>
          <p id="p-long">${multiChunkParagraph}</p>
        </div>
      </article>`,
    );

    const contentEl = document.getElementById('content')!;
    const titleEl = document.getElementById('title')!;
    const blocks = extractReaderSpeechBlocks(contentEl, {
      title: 'Readable Essay',
      titleElement: titleEl,
    });

    const p1Index = blocks.findIndex((b) => b.element?.id === 'p1');
    const pLongFirstIndex = blocks.findIndex((b) => b.element?.id === 'p-long');
    const pLongChunks = blocks.filter((b) => b.element?.id === 'p-long');
    expect(p1Index).toBeGreaterThanOrEqual(1);
    expect(pLongChunks.length).toBeGreaterThan(1);

    // Direct paragraph tap and inline child tap both resolve to block index
    expect(
      findClickedSpeechBlockIndex(blocks, document.getElementById('p1'), {
        root: contentEl,
      }),
    ).toBe(p1Index);
    expect(
      findClickedSpeechBlockIndex(
        blocks,
        document.getElementById('inline-em'),
        { root: contentEl },
      ),
    ).toBe(p1Index);

    // Multi-chunk paragraph resolves to its first chunk index
    expect(
      findClickedSpeechBlockIndex(blocks, document.getElementById('p-long'), {
        root: contentEl,
      }),
    ).toBe(pLongFirstIndex);

    // Non-collapsed selection suppresses tap-to-speak so text selection still works
    expect(
      findClickedSpeechBlockIndex(blocks, document.getElementById('p1'), {
        root: contentEl,
        selection: {
          isCollapsed: false,
          toString: () => 'Opening paragraph',
        },
      }),
    ).toBe(-1);

    // Interactive/excluded elements return -1
    for (const ignoredId of [
      'inline-link',
      'code',
      'code-inner',
      'tbl',
      'cell',
      'outline-note',
      'title',
    ]) {
      expect(
        findClickedSpeechBlockIndex(
          blocks,
          document.getElementById(ignoredId),
          { root: contentEl },
        ),
      ).toBe(-1);
    }
  });

  it('maps selection start nodes (elements, text nodes, links) to speech blocks via findSpeechBlockIndexForNode without rejecting non-collapsed selections', () => {
    const { document } = parseHTML(
      `<article>
        <h1 id="title">Readable Essay</h1>
        <div id="content">
          <p id="p1">Opening paragraph with <a id="inline-link" href="https://example.com">linked words</a>.</p>
          <p id="p2">Second paragraph with <strong id="inline-strong">bold text</strong>.</p>
          <aside data-tts-ignore><p id="ignored-p">Ignored aside text</p></aside>
          <pre id="code"><code id="code-inner">const y = 2;</code></pre>
        </div>
      </article>`,
    );

    const contentEl = document.getElementById('content')!;
    const titleEl = document.getElementById('title')!;
    const blocks = extractReaderSpeechBlocks(contentEl, {
      title: 'Readable Essay',
      titleElement: titleEl,
    });

    const p1Index = blocks.findIndex((b) => b.element?.id === 'p1');
    const p2Index = blocks.findIndex((b) => b.element?.id === 'p2');
    expect(p1Index).toBeGreaterThanOrEqual(1);
    expect(p2Index).toBeGreaterThan(p1Index);

    // Works on direct element, nested text node, and inline <a> descendants
    expect(
      findSpeechBlockIndexForNode(blocks, document.getElementById('p1'), {
        root: contentEl,
      }),
    ).toBe(p1Index);
    expect(
      findSpeechBlockIndexForNode(
        blocks,
        document.getElementById('inline-link')!.firstChild,
        { root: contentEl },
      ),
    ).toBe(p1Index);
    expect(
      findSpeechBlockIndexForNode(
        blocks,
        document.getElementById('inline-strong')!.firstChild,
        { root: contentEl },
      ),
    ).toBe(p2Index);

    // Rejects nodes inside data-tts-ignore, code blocks, or outside root
    for (const ignoredNode of [
      document.getElementById('ignored-p')!.firstChild,
      document.getElementById('code-inner')!.firstChild,
      document.getElementById('title')!.firstChild,
    ]) {
      expect(
        findSpeechBlockIndexForNode(blocks, ignoredNode, { root: contentEl }),
      ).toBe(-1);
    }
  });

  it('populates MediaSession metadata, artwork, playbackState, and action handlers and clears cleanly', () => {
    const handlers = new Map<string, (() => void) | null>();
    const mediaSession = {
      metadata: null as unknown,
      playbackState: 'none' as MediaSessionPlaybackState,
      setActionHandler: (action: string, handler: (() => void) | null) => {
        if (action === 'unsupported') {
          throw new TypeError('Unsupported action');
        }
        handlers.set(action, handler);
      },
    };
    class FakeMediaMetadata {
      title: string;
      artist: string;
      album: string;
      artwork: MediaImage[];
      constructor(init: MediaMetadataInit) {
        this.title = init.title ?? '';
        this.artist = init.artist ?? '';
        this.album = init.album ?? '';
        this.artwork = [...(init.artwork ?? [])];
      }
    }

    const prevMetadata = Object.getOwnPropertyDescriptor(
      globalThis,
      'MediaMetadata',
    );
    Object.defineProperty(globalThis, 'MediaMetadata', {
      configurable: true,
      writable: true,
      value: FakeMediaMetadata,
    });

    try {
      const artwork = buildReaderMediaArtwork(
        'https://cdn.example.com/hero.jpg',
        'https://reader.example.com',
      );
      expect(artwork[0]?.src).toBe('https://cdn.example.com/hero.jpg');
      expect(
        artwork.some((a) => a.src.endsWith('/android-chrome-512x512.png')),
      ).toBe(true);

      const events: string[] = [];
      syncReaderMediaSession(
        {
          title: 'Systems Design Notes',
          author: 'Ada Lovelace',
          feedTitle: 'Engineering Weekly',
          artworkUrl: 'https://cdn.example.com/hero.jpg',
          baseOrigin: 'https://reader.example.com',
        },
        'speaking',
        {
          onPlay: () => events.push('play'),
          onPause: () => events.push('pause'),
          onStop: () => events.push('stop'),
          onSeekBackward: () => events.push('seekbackward'),
          onSeekForward: () => events.push('seekforward'),
          onPreviousTrack: () => events.push('previoustrack'),
          onNextTrack: () => events.push('nexttrack'),
        },
        mediaSession as unknown as MediaSession,
      );

      expect(mediaSession.playbackState).toBe('playing');
      const meta = mediaSession.metadata as FakeMediaMetadata;
      expect(meta.title).toBe('Systems Design Notes');
      expect(meta.artist).toBe('Ada Lovelace');
      expect(meta.album).toBe('Engineering Weekly');
      expect(meta.artwork[0]?.src).toBe('https://cdn.example.com/hero.jpg');

      for (const action of [
        'play',
        'pause',
        'stop',
        'seekbackward',
        'seekforward',
        'previoustrack',
        'nexttrack',
      ]) {
        handlers.get(action)?.();
      }
      expect(events).toEqual([
        'play',
        'pause',
        'stop',
        'seekbackward',
        'seekforward',
        'previoustrack',
        'nexttrack',
      ]);

      clearReaderMediaSession(mediaSession as unknown as MediaSession);
      expect(mediaSession.playbackState).toBe('none');
      expect(mediaSession.metadata).toBeNull();
      expect(handlers.get('play')).toBeNull();
      expect(handlers.get('nexttrack')).toBeNull();
    } finally {
      if (prevMetadata) {
        Object.defineProperty(globalThis, 'MediaMetadata', prevMetadata);
      } else {
        Reflect.deleteProperty(globalThis, 'MediaMetadata');
      }
    }
  });
});

describe('shared speech utterance, safe cancel, and storage preference helpers', () => {
  it('filters speech preference storage events and reads stored preferences', () => {
    expect(isSpeechPreferenceStorageEvent(undefined)).toBe(true);
    expect(isSpeechPreferenceStorageEvent(null)).toBe(true);
    expect(isSpeechPreferenceStorageEvent(new Event('custom'))).toBe(true);
    expect(isSpeechPreferenceStorageEvent({ key: null })).toBe(true);
    expect(
      isSpeechPreferenceStorageEvent({ key: SPEECH_RATE_STORAGE_KEY }),
    ).toBe(true);
    expect(
      isSpeechPreferenceStorageEvent({ key: SPEECH_VOICE_STORAGE_KEY }),
    ).toBe(true);
    expect(
      isSpeechPreferenceStorageEvent({ key: SPEECH_AUTO_ADVANCE_STORAGE_KEY }),
    ).toBe(true);
    expect(isSpeechPreferenceStorageEvent({ key: 'unrelated-key' })).toBe(
      false,
    );
    expect(isSpeechPreferenceStorageEvent({ key: '' })).toBe(false);

    const store = new Map<string, string>();
    const prevStorage = Object.getOwnPropertyDescriptor(
      globalThis,
      'localStorage',
    );
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => {
          store.set(k, v);
        },
        removeItem: (k: string) => {
          store.delete(k);
        },
      },
    });
    try {
      writeStoredSpeechRate(1.5);
      writeStoredSpeechVoice('voice-de');
      writeStoredSpeechAutoAdvance(true);
      expect(readStoredSpeechPreferences()).toEqual({
        rate: 1.5,
        preferredVoiceURI: 'voice-de',
        autoAdvance: true,
      });
    } finally {
      if (prevStorage) {
        Object.defineProperty(globalThis, 'localStorage', prevStorage);
      } else {
        Reflect.deleteProperty(globalThis, 'localStorage');
      }
    }
  });

  it('cancels speech synthesis safely and swallows errors', () => {
    let cancelled = 0;
    expect(
      cancelSpeechSynthesisSafely({
        cancel: () => {
          cancelled += 1;
        },
      }),
    ).toBe(true);
    expect(cancelled).toBe(1);

    expect(
      cancelSpeechSynthesisSafely({
        cancel: () => {
          throw new Error('synth busy');
        },
      }),
    ).toBe(false);

    expect(cancelSpeechSynthesisSafely(null)).toBe(false);
    expect(cancelSpeechSynthesisSafely({})).toBe(false);
  });

  it('builds configured SpeechSynthesisUtterance instances with voice and language resolution', () => {
    class FakeUtterance {
      text: string;
      rate = 1;
      lang = '';
      voice: SpeechSynthesisVoice | null = null;
      constructor(text: string) {
        this.text = text;
      }
    }
    const prevUtterance = Object.getOwnPropertyDescriptor(
      globalThis,
      'SpeechSynthesisUtterance',
    );
    const prevWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');

    const enVoice = {
      voiceURI: 'voice-en',
      name: 'English',
      lang: 'en-US',
      localService: true,
      default: true,
    } as SpeechSynthesisVoice;
    const frVoice = {
      voiceURI: 'voice-fr',
      name: 'French',
      lang: 'fr-FR',
      localService: true,
      default: false,
    } as SpeechSynthesisVoice;

    Object.defineProperty(globalThis, 'SpeechSynthesisUtterance', {
      configurable: true,
      value: FakeUtterance,
    });
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {
        speechSynthesis: {
          getVoices: () => [enVoice, frVoice],
        },
      },
    });

    try {
      const { document } = parseHTML(
        '<article lang="en-US"><p lang="fr-FR">Bonjour le monde</p><p>Hello world</p></article>',
      );
      const [frenchPara, englishPara] = Array.from(
        document.querySelectorAll('p'),
      );

      // Resolves from block [lang] and loads voices from speechSynthesis when voices list is empty
      const frBuilt = createReaderSpeechUtterance({
        text: 'Bonjour le monde',
        rate: 1.25,
        voices: [],
        blockElement: frenchPara,
        articleLang: 'en-US',
        documentLang: 'en-US',
      });
      expect(frBuilt.utterance.text).toBe('Bonjour le monde');
      expect(frBuilt.utterance.rate).toBe(1.25);
      expect(frBuilt.utterance.voice).toBe(frVoice);
      expect(frBuilt.utterance.lang).toBe('fr-FR');
      expect(frBuilt.voices).toEqual([enVoice, frVoice]);
      expect(frBuilt.chosenVoice).toBe(frVoice);

      // Explicit preferredVoiceURI overrides article language
      const prefBuilt = createReaderSpeechUtterance({
        text: 'Hello world',
        rate: 1.5,
        voices: [enVoice, frVoice],
        preferredVoiceURI: 'voice-fr',
        blockElement: englishPara,
        articleLang: 'en-US',
        documentLang: 'en-US',
      });
      expect(prefBuilt.utterance.voice).toBe(frVoice);
      expect(prefBuilt.utterance.lang).toBe('en-US');
      expect(prefBuilt.chosenVoice).toBe(frVoice);
    } finally {
      if (prevUtterance) {
        Object.defineProperty(
          globalThis,
          'SpeechSynthesisUtterance',
          prevUtterance,
        );
      } else {
        Reflect.deleteProperty(globalThis, 'SpeechSynthesisUtterance');
      }
      if (prevWindow) {
        Object.defineProperty(globalThis, 'window', prevWindow);
      } else {
        Reflect.deleteProperty(globalThis, 'window');
      }
    }
  });
});
