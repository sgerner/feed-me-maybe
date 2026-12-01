import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseHTML } from 'linkedom';
import { describe, expect, it } from 'vitest';
import { formatContent, renderContent } from './format';
import {
  clampSpeechRate,
  createReaderSpeechController,
  DEFAULT_SPEECH_RATE,
  extractReaderSpeechBlocks,
  findInitialSpeechBlockIndex,
  formatSpeechRate,
  getActiveSpeechUtterance,
  getReaderSpeechSnapshot,
  isSpeechSkipIgnoredTarget,
  MAX_SPEECH_CHUNK_LENGTH,
  parseStoredSpeechRate,
  resolveReaderSpeechShortcut,
  SPEECH_RATE_STEP,
  splitTextIntoSpeechChunks,
  subscribeReaderSpeech,
  type ReaderSpeechShortcutContext,
  type SpeechUtteranceLike,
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

  it('falls back to rendered AI summary prose only when primary body content has no readable prose', () => {
    const aiHtml = formatContent(
      'Key takeaway from the linked benchmark.\n\n- Zero-copy parsing halved latency.\n- Memory stayed flat.',
      'https://example.com/link-post',
    );
    const { document } = parseHTML(
      `<article>
        <h1 id="title">Benchmarking Zero-Copy Parsers</h1>
        <div id="ai-summary">${aiHtml}</div>
        <div id="empty-body"><p data-tts-ignore>No content available.</p></div>
        <div id="image-only-body"><img src="https://example.com/chart.png" alt="Chart" /></div>
        <div id="full-body"><p>Primary article body paragraph.</p></div>
      </article>`,
    );

    const titleEl = document.getElementById('title');
    const aiSummaryEl = document.getElementById('ai-summary');
    const emptyBodyEl = document.getElementById('empty-body');
    const imageOnlyBodyEl = document.getElementById('image-only-body');
    const fullBodyEl = document.getElementById('full-body');

    const emptyFallbackBlocks = extractReaderSpeechBlocks(emptyBodyEl, {
      title: 'Benchmarking Zero-Copy Parsers',
      titleElement: titleEl,
      fallbackContentRoot: aiSummaryEl,
    });
    expect(emptyFallbackBlocks.map((b) => b.text)).toEqual([
      'Benchmarking Zero-Copy Parsers',
      'Key takeaway from the linked benchmark.',
      'Zero-copy parsing halved latency.',
      'Memory stayed flat.',
    ]);
    expect(emptyFallbackBlocks.map((b) => b.index)).toEqual([0, 1, 2, 3]);
    expect(emptyFallbackBlocks[0]?.isTitle).toBe(true);
    expect(emptyFallbackBlocks[1]?.isTitle).toBe(false);

    const imageOnlyFallbackBlocks = extractReaderSpeechBlocks(imageOnlyBodyEl, {
      title: 'Benchmarking Zero-Copy Parsers',
      titleElement: titleEl,
      fallbackContentRoot: aiSummaryEl,
    });
    expect(imageOnlyFallbackBlocks.map((b) => b.text)).toEqual(
      emptyFallbackBlocks.map((b) => b.text),
    );

    const fullBodyBlocks = extractReaderSpeechBlocks(fullBodyEl, {
      title: 'Benchmarking Zero-Copy Parsers',
      titleElement: titleEl,
      fallbackContentRoot: aiSummaryEl,
    });
    expect(fullBodyBlocks.map((b) => b.text)).toEqual([
      'Benchmarking Zero-Copy Parsers',
      'Primary article body paragraph.',
    ]);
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

  it('starts at index 0 (headline) when #main-content is at the top, and selects the block near viewport center when scrolled', () => {
    const { document } = parseHTML(
      `<article>
        <h1 id="title">Article Title</h1>
        <div id="content">
          <p id="p1">Intro paragraph.</p>
          <p id="p2">${'Centered paragraph sentence. '.repeat(90)}</p>
          <p id="p3">Following paragraph.</p>
        </div>
      </article>`,
    );
    const titleEl = document.getElementById('title')!;
    const contentEl = document.getElementById('content')!;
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
    attachRect(p1, { top: 220, bottom: 320 });
    attachRect(p2, { top: 350, bottom: 540 });
    attachRect(p3, { top: 570, bottom: 680 });

    const unscrolledMain = {
      scrollTop: 0,
      clientHeight: 800,
      getBoundingClientRect: () => ({ top: 0, bottom: 800, height: 800 }),
    };
    expect(findInitialSpeechBlockIndex(blocks, unscrolledMain)).toBe(0);

    // Scrolled partway down: viewport center is 400 -> selects first chunk of p2
    attachRect(titleEl, { top: -480, bottom: -430 });
    attachRect(p1, { top: 80, bottom: 210 });
    attachRect(p2, { top: 360, bottom: 560 });
    attachRect(p3, { top: 590, bottom: 710 });

    const scrolledMain = {
      scrollTop: 620,
      clientHeight: 800,
      getBoundingClientRect: () => ({ top: 0, bottom: 800, height: 800 }),
    };
    const firstP2Index = blocks.findIndex((b) => b.element === p2);
    expect(findInitialSpeechBlockIndex(blocks, scrolledMain)).toBe(
      firstP2Index,
    );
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

  it('styles [data-tts-active="true"] in app.css and documents speech shortcuts in KeyboardShortcuts.svelte', () => {
    const css = readFileSync(resolve(process.cwd(), 'src/app.css'), 'utf8');
    expect(css).toMatch(/\.prose-glass \[data-tts-active=['"]true['"]\]/);

    const shortcutsModal = readFileSync(
      resolve(process.cwd(), 'src/lib/components/KeyboardShortcuts.svelte'),
      'utf8',
    );
    expect(shortcutsModal).toContain("key: 'p'");
    expect(shortcutsModal).toContain("key: 'Shift+P'");
    expect(shortcutsModal).toContain("key: ','");
    expect(shortcutsModal).toContain("key: '.'");
    expect(shortcutsModal).toContain('speech, and article triage shortcuts');
  });
});

describe('createReaderSpeechController', () => {
  function createMockSpeechEnv() {
    const utterances: SpeechUtteranceLike[] = [];
    const docListeners = new Map<string, Set<() => void>>();
    const winListeners = new Map<string, Set<() => void>>();
    const synthListeners = new Map<string, Set<() => void>>();
    const storageMap = new Map<string, string>();

    let speaking = false;
    let pending = false;
    let paused = false;
    let cancelCalls = 0;
    let pauseCalls = 0;
    let resumeCalls = 0;
    let currentUtterance: SpeechUtteranceLike | null = null;

    class MockUtterance implements SpeechUtteranceLike {
      text: string;
      rate = 1;
      lang = '';
      onstart: ((event?: unknown) => void) | null = null;
      onpause: ((event?: unknown) => void) | null = null;
      onresume: ((event?: unknown) => void) | null = null;
      onend: ((event?: unknown) => void) | null = null;
      onerror: ((event?: { error?: string } | unknown) => void) | null = null;

      constructor(text: string) {
        this.text = text;
        utterances.push(this);
      }
    }

    const synth = {
      get speaking() {
        return speaking;
      },
      set speaking(value: boolean) {
        speaking = value;
      },
      get pending() {
        return pending;
      },
      set pending(value: boolean) {
        pending = value;
      },
      get paused() {
        return paused;
      },
      set paused(value: boolean) {
        paused = value;
      },
      speak(utterance: SpeechSynthesisUtterance) {
        currentUtterance = utterance as unknown as SpeechUtteranceLike;
        speaking = true;
        paused = false;
        currentUtterance.onstart?.();
      },
      cancel() {
        cancelCalls += 1;
        const prev = currentUtterance;
        currentUtterance = null;
        speaking = false;
        pending = false;
        paused = false;
        prev?.onerror?.({ error: 'canceled' });
      },
      pause() {
        pauseCalls += 1;
        if (speaking) {
          paused = true;
          currentUtterance?.onpause?.();
        }
      },
      resume() {
        resumeCalls += 1;
        if (paused) {
          paused = false;
          speaking = true;
          currentUtterance?.onresume?.();
        }
      },
      addEventListener(type: string, listener: () => void) {
        const set = synthListeners.get(type) ?? new Set();
        set.add(listener);
        synthListeners.set(type, set);
      },
      removeEventListener(type: string, listener: () => void) {
        synthListeners.get(type)?.delete(listener);
      },
    };

    const doc = {
      visibilityState: 'visible' as DocumentVisibilityState,
      addEventListener(type: string, listener: () => void) {
        const set = docListeners.get(type) ?? new Set();
        set.add(listener);
        docListeners.set(type, set);
      },
      removeEventListener(type: string, listener: () => void) {
        docListeners.get(type)?.delete(listener);
      },
    };

    const win = {
      speechSynthesis: synth,
      SpeechSynthesisUtterance: MockUtterance as unknown as new (
        text: string,
      ) => SpeechSynthesisUtterance,
      addEventListener(type: string, listener: () => void) {
        const set = winListeners.get(type) ?? new Set();
        set.add(listener);
        winListeners.set(type, set);
      },
      removeEventListener(type: string, listener: () => void) {
        winListeners.get(type)?.delete(listener);
      },
    };

    const storage = {
      getItem: (key: string) => storageMap.get(key) ?? null,
      setItem: (key: string, val: string) => {
        storageMap.set(key, val);
      },
    };

    return {
      win,
      doc,
      synth,
      storage,
      utterances,
      get cancelCalls() {
        return cancelCalls;
      },
      get pauseCalls() {
        return pauseCalls;
      },
      get resumeCalls() {
        return resumeCalls;
      },
      finishCurrentUtterance() {
        const active = currentUtterance;
        currentUtterance = null;
        speaking = false;
        pending = false;
        active?.onend?.();
      },
      interruptExternally(
        error: 'interrupted' | 'canceled' | 'audio-hardware',
      ) {
        const active = currentUtterance;
        currentUtterance = null;
        speaking = false;
        pending = false;
        paused = false;
        active?.onerror?.({ error });
      },
      silentBackgroundStop() {
        currentUtterance = null;
        speaking = false;
        pending = false;
        paused = false;
      },
      dispatchVisibilityChange(nextState: DocumentVisibilityState) {
        doc.visibilityState = nextState;
        for (const listener of docListeners.get('visibilitychange') ?? []) {
          listener();
        }
      },
      dispatchVoicesChanged() {
        for (const listener of synthListeners.get('voiceschanged') ?? []) {
          listener();
        }
      },
    };
  }

  function sampleBlocks() {
    const { document } = parseHTML(
      `<article>
        <h1 id="t">Calm Audio Design</h1>
        <div id="c">
          <p id="p1" lang="en-US">First paragraph of the story.</p>
          <p id="p2">Second paragraph concludes cleanly.</p>
        </div>
      </article>`,
    );
    return extractReaderSpeechBlocks(document.getElementById('c'), {
      title: 'Calm Audio Design',
      titleElement: document.getElementById('t'),
    });
  }

  it('retains the active utterance and advances across blocks without premature cancel() calls', () => {
    const env = createMockSpeechEnv();
    const controller = createReaderSpeechController({
      sourceId: 'article-reader',
      win: env.win,
      doc: env.doc,
      storage: env.storage,
    });

    const blocks = sampleBlocks();
    expect(controller.start({ blocks, initialIndex: 0 })).toBe(true);
    expect(controller.getSnapshot().state).toBe('speaking');
    expect(controller.getSnapshot().currentBlockIndex).toBe(0);
    expect(env.cancelCalls).toBe(0);
    expect(getActiveSpeechUtterance()).toBe(env.utterances[0]);
    expect(controller.getSnapshot().activeUtterance).toBe(env.utterances[0]);

    // Natural block 0 -> block 1 transition: no cancel(), active utterance updated
    env.finishCurrentUtterance();
    expect(env.cancelCalls).toBe(0);
    expect(controller.getSnapshot().state).toBe('speaking');
    expect(controller.getSnapshot().currentBlockIndex).toBe(1);
    expect(env.utterances[1]?.text).toBe('First paragraph of the story.');
    expect(env.utterances[1]?.lang).toBe('en-US');
    expect(getActiveSpeechUtterance()).toBe(env.utterances[1]);

    // Natural block 1 -> block 2 transition: still zero cancel() calls
    env.finishCurrentUtterance();
    expect(env.cancelCalls).toBe(0);
    expect(controller.getSnapshot().currentBlockIndex).toBe(2);
    expect(getActiveSpeechUtterance()).toBe(env.utterances[2]);

    // Final block finishes naturally -> idle and utterance reference released
    env.finishCurrentUtterance();
    expect(env.cancelCalls).toBe(0);
    expect(controller.getSnapshot().state).toBe('idle');
    expect(getActiveSpeechUtterance()).toBeNull();
    expect(controller.getSnapshot().activeUtterance).toBeNull();

    controller.destroy();
  });

  it('switches to paused on external interrupted/canceled errors and recovers in one tap on Resume', () => {
    const env = createMockSpeechEnv();
    const unexpectedErrors: Array<string | undefined> = [];
    const controller = createReaderSpeechController({
      sourceId: 'article-reader',
      win: env.win,
      doc: env.doc,
      storage: env.storage,
      onUnexpectedError: (code) => unexpectedErrors.push(code),
    });

    const blocks = sampleBlocks();
    controller.start({ blocks, initialIndex: 1 });
    expect(controller.getSnapshot().state).toBe('speaking');
    expect(controller.getSnapshot().currentBlockIndex).toBe(1);

    // OS / phone call audio interruption arrives
    env.interruptExternally('interrupted');
    expect(controller.getSnapshot().state).toBe('paused');
    expect(controller.getSnapshot().currentBlockIndex).toBe(1);
    expect(unexpectedErrors).toEqual([]);

    // Single tap on toggle/resume restarts block 1 cleanly
    controller.toggle();
    expect(controller.getSnapshot().state).toBe('speaking');
    expect(controller.getSnapshot().currentBlockIndex).toBe(1);
    expect(env.utterances.at(-1)?.text).toBe('First paragraph of the story.');

    // External 'canceled' (e.g. another tab/app taking speechSynthesis) also pauses cleanly
    env.interruptExternally('canceled');
    expect(controller.getSnapshot().state).toBe('paused');
    expect(unexpectedErrors).toEqual([]);

    controller.resume();
    expect(controller.getSnapshot().state).toBe('speaking');
    expect(env.utterances.length).toBe(3);

    // Explicit user skip and rate adjustment DO call cancel() without triggering paused state
    const cancelsBeforeUserActions = env.cancelCalls;
    controller.skipBlock(1);
    expect(env.cancelCalls).toBe(cancelsBeforeUserActions + 1);
    expect(controller.getSnapshot().state).toBe('speaking');
    expect(controller.getSnapshot().currentBlockIndex).toBe(2);

    controller.adjustRate(SPEECH_RATE_STEP);
    expect(env.cancelCalls).toBe(cancelsBeforeUserActions + 2);
    expect(controller.getSnapshot().state).toBe('speaking');
    expect(controller.getSnapshot().rate).toBe(1.25);

    // Non-interruption fatal synthesis error stops and reports error
    env.interruptExternally('audio-hardware');
    expect(controller.getSnapshot().state).toBe('idle');
    expect(unexpectedErrors).toEqual(['audio-hardware']);

    controller.destroy();
  });

  it('reconciles silent background stops on visibilitychange and voiceschanged while preserving active background speech', () => {
    const env = createMockSpeechEnv();
    const controller = createReaderSpeechController({
      sourceId: 'article-reader',
      win: env.win,
      doc: env.doc,
      storage: env.storage,
    });

    const blocks = sampleBlocks();
    controller.start({ blocks, initialIndex: 1 });
    expect(controller.getSnapshot().state).toBe('speaking');

    // Backgrounding when browser keeps speaking aloud: remains 'speaking'
    env.dispatchVisibilityChange('hidden');
    expect(controller.getSnapshot().state).toBe('speaking');

    // Browser silently drops synthesis while backgrounded -> switches cleanly to 'paused'
    env.silentBackgroundStop();
    env.dispatchVisibilityChange('visible');
    expect(controller.getSnapshot().state).toBe('paused');
    expect(controller.getSnapshot().currentBlockIndex).toBe(1);

    // One-tap resume restarts the interrupted paragraph
    controller.resume();
    expect(controller.getSnapshot().state).toBe('speaking');
    expect(env.utterances.at(-1)?.text).toBe('First paragraph of the story.');

    // Voices reload silently halts synthesis -> voiceschanged reconciles to 'paused'
    env.silentBackgroundStop();
    env.dispatchVoicesChanged();
    expect(controller.getSnapshot().state).toBe('paused');

    controller.destroy();
  });

  it('coordinates global controllers and broadcasts shared reader speech snapshots', () => {
    const env = createMockSpeechEnv();
    const seenStates: string[] = [];
    const unsubscribe = subscribeReaderSpeech((snapshot) => {
      seenStates.push(`${snapshot.sourceId ?? 'none'}:${snapshot.state}`);
    });

    const readerController = createReaderSpeechController({
      sourceId: 'article-reader',
      win: env.win,
      doc: env.doc,
      storage: env.storage,
    });
    const offlineController = createReaderSpeechController({
      sourceId: 'offline-dialog',
      win: env.win,
      doc: env.doc,
      storage: env.storage,
    });

    const blocks = sampleBlocks();
    readerController.start({ blocks, initialIndex: 0 });
    expect(getReaderSpeechSnapshot().sourceId).toBe('article-reader');
    expect(getReaderSpeechSnapshot().state).toBe('speaking');

    // Starting offline dialog TTS stops online reader TTS automatically
    offlineController.start({ blocks, initialIndex: 1 });
    expect(readerController.getSnapshot().state).toBe('idle');
    expect(offlineController.getSnapshot().state).toBe('speaking');
    expect(getReaderSpeechSnapshot().sourceId).toBe('offline-dialog');

    offlineController.stop();
    expect(getReaderSpeechSnapshot().state).toBe('idle');
    expect(seenStates).toContain('article-reader:speaking');
    expect(seenStates).toContain('offline-dialog:speaking');

    unsubscribe();
    readerController.destroy();
    offlineController.destroy();
  });
});

describe('responsive speech bar, toast offset, and scroll clearance CSS contracts', () => {
  it('stacks the speech bar below 960px, uses a single pill from 960px up, and keeps toasts clear of both the speech bar and open menu', () => {
    const css = readFileSync(resolve(process.cwd(), 'src/app.css'), 'utf8');
    const layoutSvelte = readFileSync(
      resolve(process.cwd(), 'src/routes/+layout.svelte'),
      'utf8',
    );
    const readerSvelte = readFileSync(
      resolve(process.cwd(), 'src/routes/articles/[id]/+page.svelte'),
      'utf8',
    );

    // Non-shrinking button groups and responsive two-row -> single-row transition at 960px
    expect(css).toContain('min-width: max-content;');
    expect(css).toMatch(
      /@media\s*\(min-width:\s*768px\)[\s\S]*?\.reader-action-bar-tts\s*\{[\s\S]*?flex-direction:\s*column;/,
    );
    expect(css).toMatch(
      /@media\s*\(min-width:\s*960px\)[\s\S]*?\.reader-action-bar-tts\s*\{[\s\S]*?flex-direction:\s*row;/,
    );

    // Toast clearance above .reader-action-bar-tts and top override when [data-reader-more][open]
    expect(css).toContain('body:has(.reader-action-bar-tts) .app-toasts');
    expect(css).toMatch(
      /body:has\(\[data-reader-more\]\[open\]\)\s*\.app-toasts\s*\{[\s\S]*?bottom:\s*auto;/,
    );
    expect(layoutSvelte).toContain('readerSpeechActive');
    expect(layoutSvelte).toContain(
      'bottom-[calc((var(--fmm-reader-bar-height)*2)+1rem+env(safe-area-inset-bottom))]',
    );

    // Matching bottom scroll clearance in +page.svelte and AI summary fallback binding
    expect(readerSvelte).toContain('fallbackContentRoot: articleAiSummaryEl');
    expect(readerSvelte).toMatch(
      /@media\s*\(min-width:\s*768px\)[\s\S]*?:global\(#main-content:has\(\.reader-action-bar-tts\)\)/,
    );
    expect(readerSvelte).toMatch(
      /@media\s*\(min-width:\s*960px\)[\s\S]*?:global\(#main-content:has\(\.reader-action-bar-tts\)\)/,
    );
  });
});
