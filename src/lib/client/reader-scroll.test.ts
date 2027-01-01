import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseHTML } from 'linkedom';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from 'vitest';
import { extractArticleHeadings } from '#lib/utils/format.ts';
import {
  computeActiveHeadingId,
  computeCollapsedOutlineScrollTop,
  computeFootnotePopoverPosition,
  computeReaderPageScrollTarget,
  computeReturnTargetScrollTop,
  computeSpeechComfortBottomLimit,
  createReadingProgressCache,
  createScrollFrameCoalescer,
  DETOUR_SCROLL_THRESHOLD_PX,
  extractReaderLinkFragment,
  filterReaderOutlineHeadings,
  findReaderFragmentTarget,
  focusOutlineHeadingLink,
  getAnchoredHighlightIds,
  getReaderScrollBehavior,
  getUnmodifiedPrimaryClickTarget,
  hasNonCollapsedTextSelection,
  hasReachedSavedReadThreshold,
  hasDetourMovedManually,
  isFootnoteReferenceAnchor,
  isUnmodifiedPrimaryClick,
  MAX_READING_PROGRESS_ENTRIES,
  openClosedDetailsAncestors,
  pageReaderScrollContainer,
  READER_PAGE_SCROLL_RATIO,
  READER_SCROLL_BOTTOM_TOLERANCE_PX,
  READING_PROGRESS_DEBOUNCE_MS,
  READING_PROGRESS_STORAGE_KEY,
  resolveClickTargetElement,
  resolveFootnotePreview,
  resolveHeadingElements,
  resolveHeadingStepTargetId,
  resolveHighlightStepTargetId,
  resolveReaderStepShortcut,
  resolveSteppedTargetId,
  scrollElementIntoContainer,
  scrollElementTo,
  shouldShowResumeCheckpointBanner,
  type SavedReadingProgress,
} from './reader-scroll';

describe('reader scroll frame coalescing', () => {
  it('coalesces multiple scroll events within one animation frame into a single pass', () => {
    const queuedCallbacks = new Map<number, FrameRequestCallback>();
    let nextHandle = 0;
    const requestAnimationFrame = vi.fn((cb: FrameRequestCallback) => {
      const handle = nextHandle++;
      queuedCallbacks.set(handle, cb);
      return handle;
    });
    const cancelAnimationFrame = vi.fn((handle: number) => {
      queuedCallbacks.delete(handle);
    });
    const onFrame = vi.fn();

    const coalescer = createScrollFrameCoalescer(onFrame, {
      env: { requestAnimationFrame, cancelAnimationFrame },
    });

    for (let i = 0; i < 10; i++) {
      coalescer.onScroll();
    }

    expect(requestAnimationFrame).toHaveBeenCalledTimes(1);
    expect(onFrame).not.toHaveBeenCalled();
    expect(coalescer.hasPendingFrame()).toBe(true);

    const firstCallback = queuedCallbacks.get(0)!;
    queuedCallbacks.delete(0);
    firstCallback(16.67);

    expect(onFrame).toHaveBeenCalledTimes(1);
    expect(coalescer.hasPendingFrame()).toBe(false);

    coalescer.onScroll();
    coalescer.onScroll();
    expect(requestAnimationFrame).toHaveBeenCalledTimes(2);
    const secondCallback = queuedCallbacks.get(1)!;
    queuedCallbacks.delete(1);
    secondCallback(33.34);
    expect(onFrame).toHaveBeenCalledTimes(2);
  });

  it('ignores scroll events while restoringScroll is true and skips queued frames if restoration starts', () => {
    const queuedCallbacks = new Map<number, FrameRequestCallback>();
    let nextHandle = 1;
    let restoringScroll = true;
    const requestAnimationFrame = vi.fn((cb: FrameRequestCallback) => {
      const handle = nextHandle++;
      queuedCallbacks.set(handle, cb);
      return handle;
    });
    const cancelAnimationFrame = vi.fn((handle: number) => {
      queuedCallbacks.delete(handle);
    });
    const onFrame = vi.fn();

    const coalescer = createScrollFrameCoalescer(onFrame, {
      isRestoringScroll: () => restoringScroll,
      env: { requestAnimationFrame, cancelAnimationFrame },
    });

    coalescer.onScroll();
    expect(requestAnimationFrame).not.toHaveBeenCalled();
    expect(onFrame).not.toHaveBeenCalled();

    restoringScroll = false;
    coalescer.onScroll();
    expect(requestAnimationFrame).toHaveBeenCalledTimes(1);

    restoringScroll = true;
    const callback = queuedCallbacks.get(1)!;
    callback(16.67);
    expect(onFrame).not.toHaveBeenCalled();
    expect(coalescer.hasPendingFrame()).toBe(false);
  });

  it('cancels any queued animation frame on unmount or before article switches', () => {
    const queuedCallbacks = new Map<number, FrameRequestCallback>();
    const requestAnimationFrame = vi.fn((cb: FrameRequestCallback) => {
      queuedCallbacks.set(0, cb);
      return 0;
    });
    const cancelAnimationFrame = vi.fn((handle: number) => {
      queuedCallbacks.delete(handle);
    });
    const onFrame = vi.fn();

    const coalescer = createScrollFrameCoalescer(onFrame, {
      env: { requestAnimationFrame, cancelAnimationFrame },
    });

    coalescer.onScroll();
    expect(coalescer.hasPendingFrame()).toBe(true);

    coalescer.cancel();
    expect(cancelAnimationFrame).toHaveBeenCalledWith(0);
    expect(coalescer.hasPendingFrame()).toBe(false);
    expect(queuedCallbacks.size).toBe(0);

    coalescer.cancel();
    expect(cancelAnimationFrame).toHaveBeenCalledTimes(1);
  });
});

describe('in-memory reading progress cache, detour freeze, and two-tab isolation', () => {
  let storageData: Map<string, string>;
  let getItemMock: Mock<(...args: any[]) => any>;
  let setItemMock: Mock<(...args: any[]) => any>;

  beforeEach(() => {
    vi.useFakeTimers();
    storageData = new Map<string, string>();
    getItemMock = vi.fn((key: string) => storageData.get(key) ?? null);
    setItemMock = vi.fn((key: string, value: string) => {
      storageData.set(key, value);
    });
    vi.stubGlobal('localStorage', {
      getItem: getItemMock,
      setItem: setItemMock,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('parses localStorage once into memory during scroll bursts and debounces writes by 150 ms', () => {
    storageData.set(
      READING_PROGRESS_STORAGE_KEY,
      JSON.stringify({
        'existing-1': { ratio: 0.25, scrollTop: 250, updatedAt: 1_000 },
      }),
    );

    let clock = 2_000;
    const progress = createReadingProgressCache({ now: () => clock });

    expect(progress.get('existing-1')).toEqual({
      ratio: 0.25,
      scrollTop: 250,
      updatedAt: 1_000,
    });
    expect(getItemMock).toHaveBeenCalledTimes(1);

    // 50 rapid scroll frames 16ms apart (< 150ms debounce): 0 additional reads, 0 writes.
    for (let i = 1; i <= 50; i++) {
      clock += 16;
      progress.record('article-active', i * 20, 2_000);
      vi.advanceTimersByTime(16);
    }

    expect(getItemMock).toHaveBeenCalledTimes(1);
    expect(setItemMock).not.toHaveBeenCalled();
    expect(progress.isDirty()).toBe(true);
    expect(progress.get('article-active')).toEqual({
      ratio: 0.5,
      scrollTop: 1_000,
      updatedAt: clock,
    });

    // Advance remaining debounce window to flush once.
    vi.advanceTimersByTime(READING_PROGRESS_DEBOUNCE_MS);
    expect(setItemMock).toHaveBeenCalledTimes(1);
    expect(progress.isDirty()).toBe(false);

    const persisted = JSON.parse(
      storageData.get(READING_PROGRESS_STORAGE_KEY)!,
    ) as Record<string, SavedReadingProgress>;
    expect(persisted['existing-1']).toEqual({
      ratio: 0.25,
      scrollTop: 250,
      updatedAt: 1_000,
    });
    expect(persisted['article-active']).toEqual({
      ratio: 0.5,
      scrollTop: 1_000,
      updatedAt: clock,
    });
  });

  it('skips initial scrollTop <= 0 writes, restoringScroll updates, and paused detour scrolls', () => {
    const progress = createReadingProgressCache({ now: () => 5_000 });

    expect(progress.record('art-1', 0, 1_000)).toBe(false);
    expect(progress.record('art-1', -4, 1_000)).toBe(false);
    expect(
      progress.record('art-1', 300, 1_000, { restoringScroll: true }),
    ).toBe(false);
    expect(progress.record('art-1', 900, 1_000, { paused: true })).toBe(false);
    expect(progress.isDirty()).toBe(false);

    vi.advanceTimersByTime(READING_PROGRESS_DEBOUNCE_MS * 2);
    expect(setItemMock).not.toHaveBeenCalled();

    // Record normal reading spot at 400, then take an anchor/outline detour to 950 while paused.
    expect(progress.record('art-1', 400, 1_000)).toBe(true);
    expect(progress.record('art-1', 950, 1_000, { paused: true })).toBe(false);
    expect(progress.get('art-1')).toEqual({
      ratio: 0.4,
      scrollTop: 400,
      updatedAt: 5_000,
    });

    // Once scrolled down, manually scrolling back to top (scrollTop = 0) updates stored entry to 0.
    expect(progress.record('art-1', 0, 1_000)).toBe(true);
    vi.advanceTimersByTime(READING_PROGRESS_DEBOUNCE_MS);

    expect(setItemMock).toHaveBeenCalledTimes(1);
    const persisted = JSON.parse(
      storageData.get(READING_PROGRESS_STORAGE_KEY)!,
    ) as Record<string, SavedReadingProgress>;
    expect(persisted['art-1']).toEqual({
      ratio: 0,
      scrollTop: 0,
      updatedAt: 5_000,
    });
  });

  it('preserves unrelated article progress across two tabs so one tab cannot overwrite progress saved by another', () => {
    storageData.set(
      READING_PROGRESS_STORAGE_KEY,
      JSON.stringify({
        'shared-baseline': { ratio: 0.1, scrollTop: 100, updatedAt: 1_000 },
        'tab-b-existing': { ratio: 0.2, scrollTop: 200, updatedAt: 1_200 },
      }),
    );

    let clock = 2_000;
    const tabA = createReadingProgressCache({ now: () => clock });
    const tabB = createReadingProgressCache({ now: () => clock });

    // Tab A loads initial localStorage snapshot and scrolls article A (not yet flushed).
    expect(tabA.get('shared-baseline')?.scrollTop).toBe(100);
    clock = 2_100;
    tabA.record('tab-a-article', 350, 1_000);

    // Tab B scrolls a brand-new article AND updates tab-b-existing, flushing to localStorage first.
    clock = 2_200;
    tabB.record('tab-b-new', 720, 1_200);
    clock = 2_300;
    tabB.record('tab-b-existing', 840, 1_000);
    tabB.flush();

    // Now Tab A flushes its debounced write (and later scrolls again after Tab B writes another update).
    vi.advanceTimersByTime(READING_PROGRESS_DEBOUNCE_MS);

    let persisted = JSON.parse(
      storageData.get(READING_PROGRESS_STORAGE_KEY)!,
    ) as Record<string, SavedReadingProgress>;
    expect(persisted['shared-baseline']).toEqual({
      ratio: 0.1,
      scrollTop: 100,
      updatedAt: 1_000,
    });
    expect(persisted['tab-a-article']).toEqual({
      ratio: 0.35,
      scrollTop: 350,
      updatedAt: 2_100,
    });
    expect(persisted['tab-b-new']).toEqual({
      ratio: 0.6,
      scrollTop: 720,
      updatedAt: 2_200,
    });
    expect(persisted['tab-b-existing']).toEqual({
      ratio: 0.84,
      scrollTop: 840,
      updatedAt: 2_300,
    });

    // Round 2: Tab B saves another unrelated article after Tab A already flushed once;
    // Tab A must also see Tab B's saved progress via get() and keep it intact on subsequent writes.
    clock = 3_000;
    tabB.record('tab-b-later', 500, 1_000);
    tabB.flush();

    expect(tabA.get('tab-b-later')).toEqual({
      ratio: 0.5,
      scrollTop: 500,
      updatedAt: 3_000,
    });

    clock = 3_500;
    tabA.record('tab-a-article', 600, 1_000);
    tabA.flush();

    persisted = JSON.parse(
      storageData.get(READING_PROGRESS_STORAGE_KEY)!,
    ) as Record<string, SavedReadingProgress>;
    expect(persisted['tab-b-later']).toEqual({
      ratio: 0.5,
      scrollTop: 500,
      updatedAt: 3_000,
    });
    expect(persisted['tab-b-new']).toEqual({
      ratio: 0.6,
      scrollTop: 720,
      updatedAt: 2_200,
    });
    expect(persisted['tab-a-article']).toEqual({
      ratio: 0.6,
      scrollTop: 600,
      updatedAt: 3_500,
    });
  });

  it('evicts the oldest entries beyond 200 sorted by updatedAt descending', () => {
    const seed: Record<string, SavedReadingProgress> = {};
    for (let i = 1; i <= MAX_READING_PROGRESS_ENTRIES; i++) {
      seed[`art-${i}`] = {
        ratio: 0.4,
        scrollTop: 400,
        updatedAt: i * 100,
      };
    }
    storageData.set(READING_PROGRESS_STORAGE_KEY, JSON.stringify(seed));

    let clock = 50_000;
    const progress = createReadingProgressCache({ now: () => clock });

    progress.record('art-201', 600, 1_000);
    clock = 50_100;
    progress.record('art-202', 800, 1_000);

    expect(progress.get('art-1')).toBeUndefined();
    expect(progress.get('art-2')).toBeUndefined();
    expect(progress.get('art-3')).toBeDefined();
    expect(progress.get('art-201')?.scrollTop).toBe(600);
    expect(progress.get('art-202')?.scrollTop).toBe(800);

    progress.flush();
    expect(setItemMock).toHaveBeenCalledTimes(1);

    const persisted = JSON.parse(
      storageData.get(READING_PROGRESS_STORAGE_KEY)!,
    ) as Record<string, SavedReadingProgress>;
    expect(Object.keys(persisted)).toHaveLength(MAX_READING_PROGRESS_ENTRIES);
    expect(persisted['art-1']).toBeUndefined();
    expect(persisted['art-2']).toBeUndefined();
    expect(persisted['art-201']).toEqual({
      ratio: 0.6,
      scrollTop: 600,
      updatedAt: 50_000,
    });
    expect(persisted['art-202']).toEqual({
      ratio: 0.8,
      scrollTop: 800,
      updatedAt: 50_100,
    });
  });

  it('flushes dirty progress immediately on navigation, pagehide, unmount, and article switches without duplicate writes', () => {
    storageData.set(
      READING_PROGRESS_STORAGE_KEY,
      JSON.stringify({
        'art-next': { ratio: 0.75, scrollTop: 750, updatedAt: 1_500 },
      }),
    );

    const jsonParseSpy = vi.spyOn(JSON, 'parse');
    const progress = createReadingProgressCache({ now: () => 9_000 });

    progress.flush();
    expect(setItemMock).not.toHaveBeenCalled();

    progress.record('art-prev', 320, 1_000);
    expect(setItemMock).not.toHaveBeenCalled();

    progress.flush();
    expect(setItemMock).toHaveBeenCalledTimes(1);
    expect(progress.isDirty()).toBe(false);

    expect(progress.get('art-next')).toEqual({
      ratio: 0.75,
      scrollTop: 750,
      updatedAt: 1_500,
    });
    expect(jsonParseSpy).toHaveBeenCalledTimes(1);

    progress.flush();
    vi.advanceTimersByTime(READING_PROGRESS_DEBOUNCE_MS * 2);
    expect(setItemMock).toHaveBeenCalledTimes(1);
  });

  it('catches localStorage read/write exceptions and malformed JSON in restricted privacy modes', () => {
    vi.stubGlobal('localStorage', {
      getItem: vi.fn(() => {
        throw new Error('SecurityError: storage disabled');
      }),
      setItem: vi.fn(() => {
        throw new Error('QuotaExceededError');
      }),
    });

    const restricted = createReadingProgressCache({ now: () => 3_000 });
    expect(() => restricted.get('art-1')).not.toThrow();
    expect(restricted.get('art-1')).toBeUndefined();

    expect(() => restricted.record('art-1', 250, 500)).not.toThrow();
    expect(restricted.get('art-1')).toEqual({
      ratio: 0.5,
      scrollTop: 250,
      updatedAt: 3_000,
    });

    expect(() => restricted.flush()).not.toThrow();
    expect(restricted.isDirty()).toBe(false);

    const corruptedStorage = {
      getItem: vi.fn(() => '[1, 2, 3]'),
      setItem: vi.fn(),
    };
    const corrupted = createReadingProgressCache({
      storage: corruptedStorage,
      now: () => 4_000,
    });
    expect(corrupted.get('art-1')).toBeUndefined();
    corrupted.record('art-1', 100, 400);
    corrupted.flush();
    expect(corruptedStorage.setItem).toHaveBeenCalledWith(
      READING_PROGRESS_STORAGE_KEY,
      JSON.stringify({
        'art-1': { ratio: 0.25, scrollTop: 100, updatedAt: 4_000 },
      }),
    );
  });
});

describe('outline heading filtering, cached heading sync, and collapsed outline scroll compensation', () => {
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

    expect(
      findReaderFragmentTarget(container, 'Implementation Details')?.id,
    ).toBe('user-content-implementation-details');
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

  it('resolves heading elements once, locks smooth-scroll targets, marks bottom sections at maxScrollTop, and scans 0 selectors during scroll', () => {
    const { document } = parseHTML(
      `<div id="prose">
        <h2>Intro</h2>
        <h2>Middle</h2>
        <h2>Conclusion</h2>
        <h2>References</h2>
      </div>`,
    );
    const container = document.getElementById(
      'prose',
    ) as unknown as HTMLElement;
    const headings = extractArticleHeadings(container);
    const cached = resolveHeadingElements(container, headings);

    const positions: Record<string, { top: number; bottom: number }> = {
      'user-content-intro': { top: -900, bottom: -860 },
      'user-content-middle': { top: -120, bottom: -80 },
      'user-content-conclusion': { top: 420, bottom: 460 },
      'user-content-references': { top: 640, bottom: 680 },
    };

    for (const entry of cached) {
      const box = positions[entry.id]!;
      entry.element!.getBoundingClientRect = () =>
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

    const querySelectorSpy = vi.spyOn(container, 'querySelector');
    const querySelectorAllSpy = vi.spyOn(container, 'querySelectorAll');

    // Mid-scroll: only headings above mainTop + 96 are active.
    expect(
      computeActiveHeadingId({
        isReaderMode: true,
        articleContentEl: container,
        mainEl,
        cachedHeadings: cached,
        scrollTop: 900,
        maxScrollTop: 1400,
      }),
    ).toBe('user-content-middle');

    // Smooth-scroll lock preserves selected heading even while mid-scroll or clamped at maxScrollTop.
    expect(
      computeActiveHeadingId({
        isReaderMode: true,
        articleContentEl: container,
        mainEl,
        cachedHeadings: cached,
        scrollTop: 1400,
        maxScrollTop: 1400,
        lockedHeadingId: 'user-content-conclusion',
      }),
    ).toBe('user-content-conclusion');

    // Manual scroll to maxScrollTop highlights visible bottom section inside viewport.
    expect(
      computeActiveHeadingId({
        isReaderMode: true,
        articleContentEl: container,
        mainEl,
        cachedHeadings: cached,
        scrollTop: 1399,
        maxScrollTop: 1400,
      }),
    ).toBe('user-content-references');

    expect(querySelectorSpy).not.toHaveBeenCalled();
    expect(querySelectorAllSpy).not.toHaveBeenCalled();
  });

  it('compensates scrollTop when collapsing inline outline while scrolled past it and adjusts return target for outline height delta', () => {
    // Prose shifted upward by -216px when outline collapsed from 258px to 42px with overflow-anchor: none.
    expect(
      computeCollapsedOutlineScrollTop({
        beforeScrollTop: 1200,
        currentScrollTop: 1200,
        beforeHeight: 258,
        afterHeight: 42,
        beforeProseTop: -400,
        afterProseTop: -616,
      }),
    ).toBe(984);

    // If browser already adjusted scrollTop partially, only applies the remaining shift.
    expect(
      computeCollapsedOutlineScrollTop({
        beforeScrollTop: 1200,
        currentScrollTop: 1100,
        beforeHeight: 258,
        afterHeight: 42,
        beforeProseTop: -400,
        afterProseTop: -516,
      }),
    ).toBe(984);

    // Return spot captured when outline was collapsed (proseOffsetTop = 420), restored while outline is open (proseOffsetTop = 636).
    expect(
      computeReturnTargetScrollTop({
        spotScrollTop: 1500,
        spotProseOffsetTop: 420,
        currentProseOffsetTop: 636,
        maxScrollTop: 4000,
      }),
    ).toBe(1716);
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
    expect(readerSource).toContain('data-reader-return-pill');
  });

  it('opens nested closed <details> ancestors up to boundary without opening boundary or outer disclosures', () => {
    const { document } = parseHTML(
      '<!doctype html><html><body>' +
        '<details id="outer-menu"><summary>Outer</summary>' +
        '<article id="reader-boundary">' +
        '<details id="section-a"><summary>Section A</summary>' +
        '<details id="section-b"><summary>Section B</summary><p id="target">Nested prose</p></details>' +
        '</details>' +
        '<details id="sibling-closed"><summary>Sibling</summary><p>Untouched</p></details>' +
        '</article>' +
        '</details>' +
        '</body></html>',
    );
    const outerMenu = document.getElementById('outer-menu')!;
    const boundary = document.getElementById('reader-boundary')!;
    const sectionA = document.getElementById('section-a')!;
    const sectionB = document.getElementById('section-b')!;
    const siblingClosed = document.getElementById('sibling-closed')!;
    const target = document.getElementById('target')!;

    openClosedDetailsAncestors(target, boundary);

    expect(sectionA.hasAttribute('open')).toBe(true);
    expect(sectionB.hasAttribute('open')).toBe(true);
    expect(outerMenu.hasAttribute('open')).toBe(false);
    expect(siblingClosed.hasAttribute('open')).toBe(false);
  });

  it('resolves reduced-motion scroll behavior, scrolls containers with clamping/comfort bands/fallbacks, and clears action bar + mobile status strip', () => {
    expect(getReaderScrollBehavior(undefined)).toBe('smooth');
    expect(
      getReaderScrollBehavior({
        matchMedia: vi.fn().mockReturnValue({ matches: false }),
      }),
    ).toBe('smooth');
    expect(
      getReaderScrollBehavior({
        matchMedia: vi.fn().mockReturnValue({ matches: true }),
      }),
    ).toBe('auto');

    // scrollElementTo: smooth preserves scrollTo delegation; auto guarantees synchronous scrollTop sync
    const smoothEl = {
      scrollTop: 10,
      scrollTo: vi.fn(),
    } as unknown as HTMLElement;
    scrollElementTo(smoothEl, 240, 'smooth');
    expect(smoothEl.scrollTo).toHaveBeenCalledWith({
      top: 240,
      behavior: 'smooth',
    });
    expect(smoothEl.scrollTop).toBe(10);

    const autoEl = {
      scrollTop: 10,
      scrollTo: vi.fn(),
    } as unknown as HTMLElement;
    scrollElementTo(autoEl, 240, 'auto');
    expect(autoEl.scrollTo).toHaveBeenCalledWith({
      top: 240,
      behavior: 'auto',
    });
    expect(autoEl.scrollTop).toBe(240);

    const legacyEl = { scrollTop: 0 } as unknown as HTMLElement;
    scrollElementTo(legacyEl, 180, 'smooth');
    expect(legacyEl.scrollTop).toBe(180);

    // scrollElementIntoContainer: comfortBand short-circuit, clamping modes, and scrollIntoView fallback
    const makeRect = (top: number, bottom: number) =>
      ({
        top,
        bottom,
        left: 0,
        right: 600,
        width: 600,
        height: bottom - top,
        x: 0,
        y: top,
        toJSON: () => ({}),
      }) as DOMRect;

    const container = {
      scrollTop: 200,
      scrollHeight: 1000,
      clientHeight: 500,
      getBoundingClientRect: () => makeRect(0, 500),
      scrollTo: vi.fn(),
    } as unknown as HTMLElement;
    const targetInComfort = {
      getBoundingClientRect: () => makeRect(120, 260),
      scrollIntoView: vi.fn(),
    } as unknown as HTMLElement;

    expect(
      scrollElementIntoContainer(container, targetInComfort, {
        behavior: 'smooth',
        comfortBand: { topOffset: 72, getBottomLimit: (r) => r.bottom - 116 },
      }),
    ).toBe(false);
    expect(container.scrollTo).not.toHaveBeenCalled();

    const targetNearBottom = {
      getBoundingClientRect: () => makeRect(460, 520),
      scrollIntoView: vi.fn(),
    } as unknown as HTMLElement;
    const beforeScroll = vi.fn();

    // rawTop = 200 + (460 - 0) - 60 = 600, maxScroll = 1000 - 500 = 500 -> clamped to 500
    expect(
      scrollElementIntoContainer(container, targetNearBottom, {
        behavior: 'auto',
        clampToMax: 'always',
        getTopOffset: () => 60,
        beforeContainerScroll: beforeScroll,
      }),
    ).toBe(true);
    expect(beforeScroll).toHaveBeenCalledWith(container, 500, 500, 'auto');
    expect(container.scrollTop).toBe(500);

    // Fallback when container is null uses fallbackTarget and fallbackBlock
    const fallbackTarget = {
      scrollIntoView: vi.fn(),
    } as unknown as HTMLElement;
    const beforeFallback = vi.fn();
    expect(
      scrollElementIntoContainer(null, targetNearBottom, {
        behavior: 'smooth',
        fallbackBlock: 'center',
        fallbackTarget,
        beforeFallbackScroll: beforeFallback,
      }),
    ).toBe(true);
    expect(beforeFallback).toHaveBeenCalledWith('smooth');
    expect(fallbackTarget.scrollIntoView).toHaveBeenCalledWith({
      behavior: 'smooth',
      block: 'center',
    });

    // computeSpeechComfortBottomLimit: clears .reader-action-bar, visible .mobile-status-strip, and visible [data-reader-return-pill]
    const mainRect = { top: 0, bottom: 800 };
    expect(computeSpeechComfortBottomLimit(mainRect, null)).toBe(684);

    const barRect: DOMRect | null = makeRect(660, 772);
    let stripRect: DOMRect | null = makeRect(0, 0); // height 0 on desktop (display: none)
    let pillRect: DOMRect | null = makeRect(0, 0); // hidden/zero-height pill ignored
    const mockDoc = {
      querySelector: (selector: string) => {
        if (selector === '.reader-action-bar' && barRect) {
          return { getBoundingClientRect: () => barRect! } as HTMLElement;
        }
        if (selector === '.mobile-status-strip' && stripRect) {
          return { getBoundingClientRect: () => stripRect! } as HTMLElement;
        }
        if (selector === '[data-reader-return-pill]' && pillRect) {
          return { getBoundingClientRect: () => pillRect! } as HTMLElement;
        }
        return null;
      },
    };
    expect(computeSpeechComfortBottomLimit(mainRect, mockDoc)).toBe(644);

    stripRect = makeRect(628, 656); // visible 28px mobile status strip stacked above action bar
    expect(computeSpeechComfortBottomLimit(mainRect, mockDoc)).toBe(612);

    pillRect = makeRect(580, 620); // visible 40px return pill stacked above status strip / TTS bar
    expect(computeSpeechComfortBottomLimit(mainRect, mockDoc)).toBe(564);
  });

  it('detects manual detour movement past landingScrollTop threshold and latches resumedProgress', () => {
    expect(hasDetourMovedManually(null, 0)).toBe(true);
    expect(hasDetourMovedManually(undefined, 250)).toBe(true);
    expect(hasDetourMovedManually({ landingScrollTop: null }, 250)).toBe(false);
    expect(hasDetourMovedManually({}, 250)).toBe(false);

    const spot = { landingScrollTop: 1800, resumedProgress: false };
    expect(hasDetourMovedManually(spot, 1800)).toBe(false);
    expect(
      hasDetourMovedManually(spot, 1800 + DETOUR_SCROLL_THRESHOLD_PX),
    ).toBe(false);
    expect(
      hasDetourMovedManually(spot, 1800 - DETOUR_SCROLL_THRESHOLD_PX),
    ).toBe(false);
    expect(
      hasDetourMovedManually(spot, 1800 + DETOUR_SCROLL_THRESHOLD_PX + 1),
    ).toBe(true);
    expect(
      hasDetourMovedManually(spot, 1800 - DETOUR_SCROLL_THRESHOLD_PX - 1),
    ).toBe(true);

    expect(
      hasDetourMovedManually(
        { landingScrollTop: 1800, resumedProgress: true },
        1800,
      ),
    ).toBe(true);
  });

  it('aligns .reader-return-pill and .app-toasts-reader with --fmm-reader-toast-bottom on tablet/desktop and clears return pill during mobile TTS', () => {
    const css = readFileSync(resolve(process.cwd(), 'src/app.css'), 'utf8');

    expect(css).toMatch(
      /\.reader-return-pill\s*\{[\s\S]*?bottom:\s*calc\(var\(--fmm-reader-toast-bottom\)\s*-\s*0\.125rem\);/,
    );
    expect(css).toMatch(
      /body:has\(\[data-reader-return-pill\]\)\s+\.app-toasts-reader\s*\{\s*bottom:\s*calc\(var\(--fmm-reader-toast-bottom\)\s*\+\s*3rem\);/,
    );

    // No hardcoded 768px overrides pinning .reader-return-pill to 72px or .app-toasts-reader to 1.25rem
    expect(css).not.toContain('calc(var(--fmm-reader-bar-height) + 1.75rem)');
    expect(css).not.toMatch(
      /\.app-toasts-reader\s*\{\s*bottom:\s*1\.25rem;\s*\}/,
    );

    // Sidebar horizontal alignment preserved on >=768px
    expect(css).toMatch(
      /body:has\(#app-sidebar\)\s+\.reader-return-pill\s*\{[\s\S]*?left:\s*calc\(50%\s*\+\s*\(var\(--fmm-sidebar-width\)\s*\/\s*2\)\);/,
    );

    // Mobile speech toast rules add 3rem clearance when [data-reader-return-pill] is mounted
    expect(css).toMatch(
      /body:not\(:has\(\[data-reader-more\]\[open\]\)\):has\(\.reader-action-bar-tts\):has\(\s*\[data-reader-return-pill\]\s*\)\s*\.app-toasts\s*\{\s*bottom:\s*calc\(\s*var\(--fmm-reader-bar-height\)\s*\*\s*2\s*\+\s*1rem\s*\+\s*3rem\s*\+\s*env\(safe-area-inset-bottom\)\s*\);/,
    );
    expect(css).toMatch(
      /body:not\(:has\(\[data-reader-more\]\[open\]\)\):has\(\.reader-action-bar-tts\):has\(\s*\.mobile-status-strip\s*\):has\(\[data-reader-return-pill\]\)\s*\.app-toasts\s*\{\s*bottom:\s*calc\(\s*var\(--fmm-reader-bar-height\)\s*\*\s*2\s*\+\s*var\(--fmm-mobile-status-height\)\s*\+\s*1rem\s*\+\s*3rem\s*\+\s*env\(safe-area-inset-bottom\)\s*\);/,
    );
  });

  it('evaluates saved 95% auto-read threshold and Resume reading checkpoint banner eligibility', () => {
    expect(hasReachedSavedReadThreshold(0, 0)).toBe(false);
    expect(hasReachedSavedReadThreshold(949, 1000)).toBe(false);
    expect(hasReachedSavedReadThreshold(950, 1000)).toBe(true);
    expect(hasReachedSavedReadThreshold(1000, 1000)).toBe(true);

    expect(shouldShowResumeCheckpointBanner(null, null)).toBe(false);
    expect(
      shouldShowResumeCheckpointBanner(
        { ratio: 0.03, headingId: null, headingText: null, updatedAt: 100 },
        null,
      ),
    ).toBe(false);
    expect(
      shouldShowResumeCheckpointBanner(
        { ratio: 0.995, headingId: null, headingText: null, updatedAt: 100 },
        null,
      ),
    ).toBe(false);
    expect(
      shouldShowResumeCheckpointBanner(
        {
          ratio: 0.45,
          headingId: 'part-2',
          headingText: 'Part 2',
          updatedAt: 100,
        },
        null,
      ),
    ).toBe(true);
    expect(
      shouldShowResumeCheckpointBanner(
        {
          ratio: 0.45,
          headingId: 'part-2',
          headingText: 'Part 2',
          updatedAt: 100,
        },
        { ratio: 0.42 },
      ),
    ).toBe(false);
    expect(
      shouldShowResumeCheckpointBanner(
        {
          ratio: 0.45,
          headingId: 'part-2',
          headingText: 'Part 2',
          updatedAt: 100,
        },
        { ratio: 0.35 },
      ),
    ).toBe(true);
  });

  it('guards unmodified primary clicks and normalizes Element and Text node targets', () => {
    const { document } = parseHTML('<p><span id="child">Hello</span></p>');
    const span = document.getElementById('child')!;
    const textNode = span.firstChild!;

    expect(
      isUnmodifiedPrimaryClick({
        defaultPrevented: false,
        button: 0,
        metaKey: false,
        ctrlKey: false,
        shiftKey: false,
        altKey: false,
      }),
    ).toBe(true);
    expect(
      isUnmodifiedPrimaryClick({
        defaultPrevented: true,
        button: 0,
        metaKey: false,
        ctrlKey: false,
        shiftKey: false,
        altKey: false,
      }),
    ).toBe(false);
    expect(
      isUnmodifiedPrimaryClick({
        defaultPrevented: false,
        button: 1,
        metaKey: false,
        ctrlKey: false,
        shiftKey: false,
        altKey: false,
      }),
    ).toBe(false);
    expect(
      isUnmodifiedPrimaryClick({
        defaultPrevented: false,
        button: 0,
        metaKey: true,
        ctrlKey: false,
        shiftKey: false,
        altKey: false,
      }),
    ).toBe(false);

    expect(resolveClickTargetElement(span)).toBe(span);
    expect(resolveClickTargetElement(textNode)).toBe(span);
    expect(resolveClickTargetElement(null)).toBeNull();

    expect(
      getUnmodifiedPrimaryClickTarget({
        defaultPrevented: false,
        button: 0,
        metaKey: false,
        ctrlKey: false,
        shiftKey: false,
        altKey: false,
        target: textNode,
      }),
    ).toBe(span);
    expect(
      getUnmodifiedPrimaryClickTarget({
        defaultPrevented: false,
        button: 0,
        metaKey: false,
        ctrlKey: true,
        shiftKey: false,
        altKey: false,
        target: span,
      }),
    ).toBeNull();
  });

  it('detects non-collapsed text selections safely', () => {
    expect(hasNonCollapsedTextSelection(null)).toBe(false);
    expect(
      hasNonCollapsedTextSelection({
        getSelection: () => ({ isCollapsed: true, toString: () => 'text' }),
      }),
    ).toBe(false);
    expect(
      hasNonCollapsedTextSelection({
        getSelection: () => ({ isCollapsed: false, toString: () => '   ' }),
      }),
    ).toBe(false);
    expect(
      hasNonCollapsedTextSelection({
        getSelection: () => ({
          isCollapsed: false,
          toString: () => 'Selected phrase',
        }),
      }),
    ).toBe(true);
    expect(
      hasNonCollapsedTextSelection({
        getSelection: () => {
          throw new Error('selection unavailable');
        },
      }),
    ).toBe(false);
  });

  it('extracts same-document fragments with baseUrl and archiveUrl support', () => {
    const { document } = parseHTML(
      '<div><a id="hash" href="#sec-1">Hash</a><a id="arch" href="https://archive.ph/xyz#sec-2">Archive</a><a id="ext" href="https://other.example/page#sec-3">External</a></div>',
    );
    expect(
      extractReaderLinkFragment(document.getElementById('hash')!, {
        baseUrl: 'https://example.com/post',
      }),
    ).toBe('sec-1');
    expect(
      extractReaderLinkFragment(document.getElementById('arch')!, {
        baseUrl: 'https://example.com/post',
        archiveUrl: 'https://archive.ph/xyz',
      }),
    ).toBe('sec-2');
    expect(
      extractReaderLinkFragment(document.getElementById('arch')!, {
        baseUrl: 'https://example.com/post',
      }),
    ).toBeNull();
    expect(
      extractReaderLinkFragment(document.getElementById('ext')!, {
        baseUrl: 'https://example.com/post',
        archiveUrl: 'https://archive.ph/xyz',
      }),
    ).toBeNull();
  });

  it('focuses preferred, active, or first heading link in an outline list with preventScroll', () => {
    const { document } = parseHTML(
      `<ol id="outline">
        <li><a id="h1" href="#intro">Intro</a></li>
        <li><a id="h2" href="#details" aria-current="location">Details</a></li>
        <li><a id="h3" href="#summary">Summary</a></li>
      </ol>`,
    );
    const list = document.getElementById('outline')!;
    const focused: Array<{ id: string; opts: unknown }> = [];
    for (const id of ['h1', 'h2', 'h3']) {
      const el = document.getElementById(id)!;
      el.focus = ((opts?: FocusOptions) => {
        focused.push({ id, opts });
      }) as typeof el.focus;
    }

    expect(focusOutlineHeadingLink(list, 'summary')?.id).toBe('h3');
    expect(focusOutlineHeadingLink(list)?.id).toBe('h2');
    document.getElementById('h2')!.removeAttribute('aria-current');
    expect(focusOutlineHeadingLink(list)?.id).toBe('h1');
    expect(focusOutlineHeadingLink(null)).toBeNull();
    expect(focused).toEqual([
      { id: 'h3', opts: { preventScroll: true } },
      { id: 'h2', opts: { preventScroll: true } },
      { id: 'h1', opts: { preventScroll: true } },
    ]);
  });
});

describe('reader spacebar paging helper', () => {
  it('computes 85% viewport steps, clamps to bounds, and respects minimum 1px step', () => {
    expect(READER_PAGE_SCROLL_RATIO).toBe(0.85);
    expect(READER_SCROLL_BOTTOM_TOLERANCE_PX).toBe(2);

    // Page down from top: 85% of 600 = 510
    expect(
      computeReaderPageScrollTarget(
        { scrollTop: 0, scrollHeight: 2000, clientHeight: 600 },
        'down',
      ),
    ).toEqual({ status: 'scrolled', targetTop: 510 });

    // Page down near bottom clamps to maxScrollTop (1400)
    expect(
      computeReaderPageScrollTarget(
        { scrollTop: 1100, scrollHeight: 2000, clientHeight: 600 },
        'down',
      ),
    ).toEqual({ status: 'scrolled', targetTop: 1400 });

    // Page up from mid-article: 1100 - 510 = 590
    expect(
      computeReaderPageScrollTarget(
        { scrollTop: 1100, scrollHeight: 2000, clientHeight: 600 },
        'up',
      ),
    ).toEqual({ status: 'scrolled', targetTop: 590 });

    // Page up near top clamps to 0
    expect(
      computeReaderPageScrollTarget(
        { scrollTop: 200, scrollHeight: 2000, clientHeight: 600 },
        'up',
      ),
    ).toEqual({ status: 'scrolled', targetTop: 0 });

    // Page up at top returns at-top
    expect(
      computeReaderPageScrollTarget(
        { scrollTop: 0, scrollHeight: 2000, clientHeight: 600 },
        'up',
      ),
    ).toEqual({ status: 'at-top', targetTop: 0 });

    // Tiny viewport enforces minimum 1px step
    expect(
      computeReaderPageScrollTarget(
        { scrollTop: 0, scrollHeight: 10, clientHeight: 0 },
        'down',
      ),
    ).toEqual({ status: 'scrolled', targetTop: 1 });
  });

  it('detects bottom within 2px tolerance and treats short articles (maxScrollTop <= 2) as at-bottom', () => {
    // Exactly at maxScrollTop - 2
    expect(
      computeReaderPageScrollTarget(
        { scrollTop: 1398, scrollHeight: 2000, clientHeight: 600 },
        'down',
      ),
    ).toEqual({ status: 'at-bottom', targetTop: 1400 });

    // Just before tolerance (maxScrollTop - 3) still scrolls
    expect(
      computeReaderPageScrollTarget(
        { scrollTop: 1397, scrollHeight: 2000, clientHeight: 600 },
        'down',
      ),
    ).toEqual({ status: 'scrolled', targetTop: 1400 });

    // Short articles where maxScrollTop <= 2 are immediately at-bottom
    expect(
      computeReaderPageScrollTarget(
        { scrollTop: 0, scrollHeight: 600, clientHeight: 600 },
        'down',
      ),
    ).toEqual({ status: 'at-bottom', targetTop: 0 });
    expect(
      computeReaderPageScrollTarget(
        { scrollTop: 0, scrollHeight: 602, clientHeight: 600 },
        'down',
      ),
    ).toEqual({ status: 'at-bottom', targetTop: 2 });
  });

  it('executes container scrolling with smooth or reduced-motion auto behavior and skips scrollTo at boundaries', () => {
    const scrollCalls: Array<{ top: number; behavior: ScrollBehavior }> = [];
    const container = {
      scrollTop: 0,
      scrollHeight: 2000,
      clientHeight: 600,
      scrollTo(opts: ScrollToOptions) {
        scrollCalls.push({
          top: opts.top ?? 0,
          behavior: opts.behavior ?? 'auto',
        });
        container.scrollTop = opts.top ?? 0;
      },
    } as unknown as HTMLElement;

    const standardWin = {
      matchMedia: () => ({ matches: false }) as MediaQueryList,
    };
    const reducedWin = {
      matchMedia: () => ({ matches: true }) as MediaQueryList,
    };

    expect(
      pageReaderScrollContainer(container, 'down', { win: standardWin }),
    ).toEqual({ status: 'scrolled', targetTop: 510 });
    expect(scrollCalls).toEqual([{ top: 510, behavior: 'smooth' }]);

    expect(
      pageReaderScrollContainer(container, 'down', { win: reducedWin }),
    ).toEqual({ status: 'scrolled', targetTop: 1020 });
    expect(scrollCalls).toEqual([
      { top: 510, behavior: 'smooth' },
      { top: 1020, behavior: 'auto' },
    ]);

    // Move to bottom and verify at-bottom does not call scrollTo
    container.scrollTop = 1400;
    scrollCalls.length = 0;
    expect(
      pageReaderScrollContainer(container, 'down', { win: standardWin }),
    ).toEqual({ status: 'at-bottom', targetTop: 1400 });
    expect(scrollCalls).toEqual([]);

    // Move to top and verify at-top does not call scrollTo
    container.scrollTop = 0;
    expect(
      pageReaderScrollContainer(container, 'up', { win: standardWin }),
    ).toEqual({ status: 'at-top', targetTop: 0 });
    expect(scrollCalls).toEqual([]);
  });
});

describe('footnote reference detection, preview extraction, and popover clamping', () => {
  it('detects semantic data-footnote-ref anchors and legacy stored markup while rejecting backlinks and normal section links', () => {
    const { document } = parseHTML(`
      <article id="reader">
        <p>
          Semantic <a id="a-sem" href="#user-content-fn-1" data-footnote-ref="true">1</a>
          Legacy sup <sup><a id="a-sup" href="#user-content-note-2">2</a></sup>
          Legacy bare <a id="a-bare" href="#user-content-footnote-3">[3]</a>
          Section <a id="a-sec" href="#user-content-overview">Overview</a>
          Heading ref <sup><a id="a-head" href="#user-content-sec-heading">4</a></sup>
          Missing <a id="a-missing" href="#user-content-fn-99" data-footnote-ref="true">99</a>
        </p>
        <h2 id="user-content-sec-heading">Section Heading</h2>
        <section>
          <ol>
            <li id="user-content-fn-1">
              <p>Semantic note with <a href="https://example.org/ref" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">source link</a>. <a id="a-back" href="#user-content-fnref-1">↩</a></p>
            </li>
            <li id="user-content-note-2">
              <p>Legacy sup note body. <a href="#user-content-fnref-2">↩︎</a></p>
            </li>
          </ol>
          <p id="user-content-footnote-3">Standalone paragraph footnote <a href="#user-content-ref-fn-3">↑</a></p>
        </section>
      </article>
    `);

    const reader = document.getElementById('reader')!;
    const aSem = document.getElementById('a-sem') as HTMLAnchorElement;
    const aSup = document.getElementById('a-sup') as HTMLAnchorElement;
    const aBare = document.getElementById('a-bare') as HTMLAnchorElement;
    const aSec = document.getElementById('a-sec') as HTMLAnchorElement;
    const aHead = document.getElementById('a-head') as HTMLAnchorElement;
    const aMissing = document.getElementById('a-missing') as HTMLAnchorElement;
    const aBack = document.getElementById('a-back') as HTMLAnchorElement;

    expect(isFootnoteReferenceAnchor(aSem, 'user-content-fn-1')).toBe(true);
    expect(isFootnoteReferenceAnchor(aSup, 'user-content-note-2')).toBe(true);
    expect(isFootnoteReferenceAnchor(aBare, 'user-content-footnote-3')).toBe(
      true,
    );
    expect(isFootnoteReferenceAnchor(aSec, 'user-content-overview')).toBe(
      false,
    );
    expect(isFootnoteReferenceAnchor(aBack, 'user-content-fnref-1')).toBe(
      false,
    );

    const semPreview = resolveFootnotePreview(
      reader,
      aSem,
      'user-content-fn-1',
    );
    expect(semPreview).not.toBeNull();
    expect(semPreview?.label).toBe('Footnote 1');
    expect(semPreview?.text).toBe('Semantic note with source link.');
    expect(semPreview?.html).toContain('https://example.org/ref');
    expect(semPreview?.html).not.toContain('↩');
    expect(semPreview?.html).not.toContain('user-content-fnref-1');
    expect(semPreview?.html).not.toContain('id=');

    const supPreview = resolveFootnotePreview(
      reader,
      aSup,
      'user-content-note-2',
    );
    expect(supPreview?.label).toBe('Footnote 2');
    expect(supPreview?.text).toBe('Legacy sup note body.');
    expect(supPreview?.html).not.toContain('↩');

    const barePreview = resolveFootnotePreview(
      reader,
      aBare,
      'user-content-footnote-3',
    );
    expect(barePreview?.label).toBe('Footnote 3');
    expect(barePreview?.text).toBe('Standalone paragraph footnote');
    expect(barePreview?.html).not.toContain('↑');

    // Heading targets and missing targets fall back safely to null
    expect(
      resolveFootnotePreview(reader, aHead, 'user-content-sec-heading'),
    ).toBeNull();
    expect(
      resolveFootnotePreview(reader, aMissing, 'user-content-fn-99'),
    ).toBeNull();
    expect(
      resolveFootnotePreview(reader, aSec, 'user-content-overview'),
    ).toBeNull();
  });

  it('clamps anchored popovers within desktop viewport bounds and docks on narrow screens', () => {
    // Near bottom-right corner on desktop -> flips above and clamps left inside viewport
    const bottomRight = computeFootnotePopoverPosition({
      anchorRect: {
        top: 660,
        bottom: 680,
        left: 980,
        right: 996,
        width: 16,
        height: 20,
      },
      popoverWidth: 360,
      popoverHeight: 180,
      viewportWidth: 1024,
      viewportHeight: 720,
    });
    expect(bottomRight.mode).toBe('anchored');
    expect(bottomRight.placement).toBe('above');
    expect(bottomRight.left).toBe(1024 - 12 - 360);
    expect(bottomRight.top).toBe(660 - 10 - 180);

    // Near top-left corner on desktop -> places below and clamps left to margin
    const topLeft = computeFootnotePopoverPosition({
      anchorRect: {
        top: 24,
        bottom: 44,
        left: 10,
        right: 22,
        width: 12,
        height: 20,
      },
      popoverWidth: 360,
      popoverHeight: 160,
      viewportWidth: 1024,
      viewportHeight: 720,
    });
    expect(topLeft.mode).toBe('anchored');
    expect(topLeft.placement).toBe('below');
    expect(topLeft.left).toBe(12);
    expect(topLeft.top).toBe(54);

    // Narrow mobile viewport -> docks near bottom edge
    const mobile = computeFootnotePopoverPosition({
      anchorRect: {
        top: 200,
        bottom: 220,
        left: 160,
        right: 176,
        width: 16,
        height: 20,
      },
      popoverWidth: 320,
      popoverHeight: 180,
      viewportWidth: 390,
      viewportHeight: 844,
      bottomClearance: 92,
    });
    expect(mobile.mode).toBe('docked');
    expect(mobile.placement).toBe('bottom');
    expect(mobile.top).toBeNull();
    expect(mobile.bottom).toBe(92);
    expect(mobile.left).toBe(12);
    expect(mobile.maxWidth).toBe(366);
  });
});

describe('heading and highlight keyboard stepping helpers', () => {
  it('filters unanchored highlights and preserves document order', () => {
    expect(
      getAnchoredHighlightIds(
        ['hl-1', 'hl-2', 'hl-3', 'hl-2', 'hl-4'],
        ['hl-2', 'hl-4'],
      ),
    ).toEqual(['hl-1', 'hl-3']);
    expect(getAnchoredHighlightIds([], ['hl-1'])).toEqual([]);
  });

  it('resolves consecutive steps and clamps at list boundaries without wrapping', () => {
    const ids = ['sec-1', 'sec-2', 'sec-3'];

    expect(
      resolveSteppedTargetId({ ids, direction: 1, currentId: 'sec-1' }),
    ).toBe('sec-2');
    expect(
      resolveSteppedTargetId({ ids, direction: 1, currentId: 'sec-2' }),
    ).toBe('sec-3');
    expect(
      resolveSteppedTargetId({ ids, direction: 1, currentId: 'sec-3' }),
    ).toBeNull();

    expect(
      resolveSteppedTargetId({ ids, direction: -1, currentId: 'sec-3' }),
    ).toBe('sec-2');
    expect(
      resolveSteppedTargetId({ ids, direction: -1, currentId: 'sec-1' }),
    ).toBeNull();

    expect(resolveSteppedTargetId({ ids: [], direction: 1 })).toBeNull();
  });

  it('resolves initial steps from visual positions relative to referenceTop', () => {
    const ids = ['a', 'b', 'c'];
    const positions = [
      { id: 'a', top: -120 },
      { id: 'b', top: 98 },
      { id: 'c', top: 420 },
    ];

    expect(
      resolveSteppedTargetId({
        ids,
        direction: 1,
        currentId: null,
        positions,
        referenceTop: 96,
      }),
    ).toBe('c');

    expect(
      resolveSteppedTargetId({
        ids,
        direction: -1,
        currentId: null,
        positions,
        referenceTop: 96,
      }),
    ).toBe('a');

    // When all items are below referenceTop, stepping previous returns null.
    expect(
      resolveSteppedTargetId({
        ids,
        direction: -1,
        currentId: null,
        positions: [
          { id: 'a', top: 200 },
          { id: 'b', top: 500 },
        ],
        referenceTop: 96,
      }),
    ).toBeNull();
  });

  it('resolves heading step targets for intro scroll position, locked smooth scrolls, and single headings', () => {
    const headings = [{ id: 'intro' }, { id: 'details' }, { id: 'conclusion' }];
    const makeHeadingEl = (top: number) =>
      ({
        getBoundingClientRect: () => ({
          top,
          bottom: top + 32,
          left: 0,
          right: 400,
          width: 400,
          height: 32,
        }),
      }) as unknown as HTMLElement;
    const mainEl = {
      getBoundingClientRect: () =>
        ({
          top: 0,
          bottom: 768,
          left: 0,
          right: 1024,
          width: 1024,
          height: 768,
        }) as DOMRect,
    };

    // Scrolled above the first heading: '}' lands on first heading, '{' returns null
    const aboveFirst = [
      { id: 'intro', element: makeHeadingEl(260) },
      { id: 'details', element: makeHeadingEl(680) },
      { id: 'conclusion', element: makeHeadingEl(1120) },
    ];
    expect(
      resolveHeadingStepTargetId({
        headings,
        direction: 1,
        activeHeadingId: 'intro',
        lockedHeadingId: '',
        cachedHeadings: aboveFirst,
        mainEl,
      }),
    ).toBe('intro');
    expect(
      resolveHeadingStepTargetId({
        headings,
        direction: -1,
        activeHeadingId: 'intro',
        lockedHeadingId: '',
        cachedHeadings: aboveFirst,
        mainEl,
      }),
    ).toBeNull();

    // Consecutive step while locked during smooth scroll ignores stale rects
    expect(
      resolveHeadingStepTargetId({
        headings,
        direction: 1,
        activeHeadingId: 'intro',
        lockedHeadingId: 'intro',
        cachedHeadings: aboveFirst,
        mainEl,
      }),
    ).toBe('details');
    expect(
      resolveHeadingStepTargetId({
        headings,
        direction: 1,
        activeHeadingId: 'conclusion',
        lockedHeadingId: 'conclusion',
        cachedHeadings: aboveFirst,
        mainEl,
      }),
    ).toBeNull();

    // Already at second heading: '}' -> conclusion, '{' -> intro
    const atSecond = [
      { id: 'intro', element: makeHeadingEl(-420) },
      { id: 'details', element: makeHeadingEl(40) },
      { id: 'conclusion', element: makeHeadingEl(500) },
    ];
    expect(
      resolveHeadingStepTargetId({
        headings,
        direction: 1,
        activeHeadingId: 'details',
        cachedHeadings: atSecond,
        mainEl,
      }),
    ).toBe('conclusion');
    expect(
      resolveHeadingStepTargetId({
        headings,
        direction: -1,
        activeHeadingId: 'details',
        cachedHeadings: atSecond,
        mainEl,
      }),
    ).toBe('intro');

    // Single-heading article where activeHeadingId is empty
    const singleHeading = [{ id: 'only-section' }];
    expect(
      resolveHeadingStepTargetId({
        headings: singleHeading,
        direction: 1,
        activeHeadingId: '',
        cachedHeadings: [{ id: 'only-section', element: makeHeadingEl(240) }],
        mainEl,
      }),
    ).toBe('only-section');
    expect(
      resolveHeadingStepTargetId({
        headings: singleHeading,
        direction: -1,
        activeHeadingId: '',
        cachedHeadings: [{ id: 'only-section', element: makeHeadingEl(-200) }],
        mainEl,
      }),
    ).toBe('only-section');
  });

  it('skips unanchored highlights when resolving highlight step targets', () => {
    const documentOrderIds = ['hl-1', 'hl-unanchored', 'hl-2', 'hl-3'];
    const unanchoredIds = ['hl-unanchored'];

    expect(
      resolveHighlightStepTargetId({
        documentOrderIds,
        unanchoredIds,
        direction: 1,
        activeHighlightId: 'hl-1',
      }),
    ).toBe('hl-2');

    expect(
      resolveHighlightStepTargetId({
        documentOrderIds,
        unanchoredIds,
        direction: -1,
        activeHighlightId: 'hl-2',
      }),
    ).toBe('hl-1');

    // When all highlights are unanchored, stepping returns null
    expect(
      resolveHighlightStepTargetId({
        documentOrderIds: ['hl-unanchored'],
        unanchoredIds: ['hl-unanchored'],
        direction: 1,
      }),
    ).toBeNull();
  });

  it('enforces shortcut guards for heading and highlight stepping keys', () => {
    const makeEvent = (
      key: string,
      overrides: Partial<{
        shiftKey: boolean;
        ctrlKey: boolean;
        metaKey: boolean;
        altKey: boolean;
        repeat: boolean;
        defaultPrevented: boolean;
        isComposing: boolean;
        target: unknown;
      }> = {},
    ) => ({
      key,
      shiftKey: false,
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      repeat: false,
      defaultPrevented: false,
      isComposing: false,
      target: null,
      ...overrides,
    });

    const readerContext = {
      isReaderMode: true,
      lightboxOpen: false,
      isShowingTranslation: false,
      singleKeyShortcutsEnabled: true,
      doc: null,
    };

    // Standard US layout sets shiftKey: true for '{' and '}'
    expect(
      resolveReaderStepShortcut(
        makeEvent('{', { shiftKey: true }),
        readerContext,
      ),
    ).toBe('heading-prev');
    expect(
      resolveReaderStepShortcut(
        makeEvent('}', { shiftKey: true }),
        readerContext,
      ),
    ).toBe('heading-next');

    // Shift+J and Shift+K match only with shiftKey and no ctrl/meta/alt
    expect(
      resolveReaderStepShortcut(
        makeEvent('J', { shiftKey: true }),
        readerContext,
      ),
    ).toBe('highlight-next');
    expect(
      resolveReaderStepShortcut(
        makeEvent('K', { shiftKey: true }),
        readerContext,
      ),
    ).toBe('highlight-prev');
    expect(resolveReaderStepShortcut(makeEvent('j'), readerContext)).toBeNull();
    expect(resolveReaderStepShortcut(makeEvent('k'), readerContext)).toBeNull();

    // Key repeat is allowed for smooth holding
    expect(
      resolveReaderStepShortcut(
        makeEvent('}', { shiftKey: true, repeat: true }),
        readerContext,
      ),
    ).toBe('heading-next');
    expect(
      resolveReaderStepShortcut(
        makeEvent('J', { shiftKey: true, repeat: true }),
        readerContext,
      ),
    ).toBe('highlight-next');

    // Blocked in embedded mode, lightbox, or when single-key shortcuts are disabled
    expect(
      resolveReaderStepShortcut(makeEvent('}', { shiftKey: true }), {
        ...readerContext,
        isReaderMode: false,
      }),
    ).toBeNull();
    expect(
      resolveReaderStepShortcut(makeEvent('J', { shiftKey: true }), {
        ...readerContext,
        lightboxOpen: true,
      }),
    ).toBeNull();
    expect(
      resolveReaderStepShortcut(makeEvent('{', { shiftKey: true }), {
        ...readerContext,
        singleKeyShortcutsEnabled: false,
      }),
    ).toBeNull();

    // Translation mode blocks highlight stepping but still allows heading stepping
    expect(
      resolveReaderStepShortcut(makeEvent('J', { shiftKey: true }), {
        ...readerContext,
        isShowingTranslation: true,
      }),
    ).toBeNull();
    expect(
      resolveReaderStepShortcut(makeEvent('}', { shiftKey: true }), {
        ...readerContext,
        isShowingTranslation: true,
      }),
    ).toBe('heading-next');

    // Blocked with ctrl/meta/alt, editable target, or open modal
    expect(
      resolveReaderStepShortcut(
        makeEvent('J', { shiftKey: true, ctrlKey: true }),
        readerContext,
      ),
    ).toBeNull();
    expect(
      resolveReaderStepShortcut(
        makeEvent('}', { shiftKey: true, metaKey: true }),
        readerContext,
      ),
    ).toBeNull();
    expect(
      resolveReaderStepShortcut(
        makeEvent('{', { shiftKey: true, target: { tagName: 'TEXTAREA' } }),
        readerContext,
      ),
    ).toBeNull();
    expect(
      resolveReaderStepShortcut(makeEvent('J', { shiftKey: true }), {
        ...readerContext,
        doc: {
          querySelector: (selector: string) =>
            selector.includes('aria-modal') ? {} : null,
        },
      }),
    ).toBeNull();
  });

  it("goes back to the current section's heading once it is scrolled past", () => {
    const heading = (id: string, top: number) => ({
      id,
      element: {
        getBoundingClientRect: () =>
          ({ top, bottom: top + 30, width: 500, height: 30 }) as DOMRect,
      } as unknown as HTMLElement,
    });
    const step = (activeTop: number) =>
      resolveHeadingStepTargetId({
        headings: [{ id: 'one' }, { id: 'two' }, { id: 'three' }],
        direction: -1,
        activeHeadingId: 'two',
        cachedHeadings: [
          heading('one', -900),
          heading('two', activeTop),
          heading('three', 900),
        ],
      });
    expect(step(-300)).toBe('two');
    expect(step(40)).toBe('one');
  });

  it('accepts braces typed with AltGr or Option but not Ctrl chords', () => {
    const resolve = (
      key: string,
      modifiers: Partial<
        Record<'ctrlKey' | 'altKey' | 'metaKey' | 'altGraph', boolean>
      >,
    ) =>
      resolveReaderStepShortcut(
        {
          key,
          ...modifiers,
          getModifierState: (name: string) =>
            name === 'AltGraph' && Boolean(modifiers.altGraph),
        },
        { isReaderMode: true, lightboxOpen: false, doc: null },
      );

    // Windows reports AltGr as Ctrl+Alt; macOS layouts use Option.
    expect(resolve('{', { ctrlKey: true, altKey: true, altGraph: true })).toBe(
      'heading-prev',
    );
    expect(resolve('}', { altKey: true })).toBe('heading-next');
    expect(resolve('}', { ctrlKey: true, altKey: true })).toBeNull();
    expect(resolve('}', { ctrlKey: true })).toBeNull();
    expect(resolve('}', { metaKey: true, altKey: true })).toBeNull();
  });
});
