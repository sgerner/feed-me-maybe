import { parseHTML } from 'linkedom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { extractArticleHeadings } from '#lib/utils/format.ts';
import {
  computeActiveHeadingId,
  createReadingProgressCache,
  createScrollFrameCoalescer,
  MAX_READING_PROGRESS_ENTRIES,
  READING_PROGRESS_DEBOUNCE_MS,
  READING_PROGRESS_STORAGE_KEY,
  resolveHeadingElements,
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

    // Dispatch a burst of scroll events in the same frame (note first handle is 0).
    for (let i = 0; i < 10; i++) {
      coalescer.onScroll();
    }

    expect(requestAnimationFrame).toHaveBeenCalledTimes(1);
    expect(onFrame).not.toHaveBeenCalled();
    expect(coalescer.hasPendingFrame()).toBe(true);

    // Run the animation frame callback.
    const firstCallback = queuedCallbacks.get(0)!;
    queuedCallbacks.delete(0);
    firstCallback(16.67);

    expect(onFrame).toHaveBeenCalledTimes(1);
    expect(coalescer.hasPendingFrame()).toBe(false);

    // Subsequent scroll events schedule the next frame cleanly.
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

    // Restoration finishes, scroll queues a frame, then restoration starts before frame runs.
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

    // Calling cancel again when no frame is pending is a safe no-op.
    coalescer.cancel();
    expect(cancelAnimationFrame).toHaveBeenCalledTimes(1);
  });
});

describe('in-memory reading progress cache and debounced localStorage writes', () => {
  let storageData: Map<string, string>;
  let getItemMock: ReturnType<typeof vi.fn>;
  let setItemMock: ReturnType<typeof vi.fn>;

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

  it('parses localStorage once into memory and debounces writes by 150 ms across rapid updates', () => {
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

    // Simulate 50 rapid scroll frames 16ms apart (< 150ms debounce).
    for (let i = 1; i <= 50; i++) {
      clock += 16;
      progress.record('article-active', i * 20, 2_000);
      vi.advanceTimersByTime(16);
    }

    // Still within trailing 150ms of the final scroll frame: 0 localStorage writes, 1 initial read.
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

  it('skips initial scrollTop <= 0 writes and restoringScroll updates, but persists returning to top', () => {
    const progress = createReadingProgressCache({ now: () => 5_000 });

    expect(progress.record('art-1', 0, 1_000)).toBe(false);
    expect(progress.record('art-1', -4, 1_000)).toBe(false);
    expect(
      progress.record('art-1', 300, 1_000, { restoringScroll: true }),
    ).toBe(false);
    expect(progress.isDirty()).toBe(false);

    vi.advanceTimersByTime(READING_PROGRESS_DEBOUNCE_MS * 2);
    expect(setItemMock).not.toHaveBeenCalled();

    // Once scrolled down, scrolling back to top (scrollTop = 0) updates the stored entry to 0.
    expect(progress.record('art-1', 400, 1_000)).toBe(true);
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

    // Record progress on two new articles; art-1 (100) and art-2 (200) must be evicted.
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

    const progress = createReadingProgressCache({ now: () => 9_000 });

    // Clean flush before any scroll does not read or write storage.
    progress.flush();
    expect(setItemMock).not.toHaveBeenCalled();

    // User scrolls art-prev and immediately switches to art-next (j/k) before 150ms elapses.
    progress.record('art-prev', 320, 1_000);
    expect(setItemMock).not.toHaveBeenCalled();

    // Flush runs on beforeNavigate / article switch before restoring art-next.
    progress.flush();
    expect(setItemMock).toHaveBeenCalledTimes(1);
    expect(progress.isDirty()).toBe(false);

    // Restoring art-next reads from the in-memory cache without re-parsing localStorage.
    expect(progress.get('art-next')).toEqual({
      ratio: 0.75,
      scrollTop: 750,
      updatedAt: 1_500,
    });
    expect(getItemMock).toHaveBeenCalledTimes(1);

    // Subsequent pagehide/unmount or timer expiry does not write again when clean.
    progress.flush();
    vi.advanceTimersByTime(READING_PROGRESS_DEBOUNCE_MS * 2);
    expect(setItemMock).toHaveBeenCalledTimes(1);

    const persisted = JSON.parse(
      storageData.get(READING_PROGRESS_STORAGE_KEY)!,
    ) as Record<string, SavedReadingProgress>;
    expect(persisted['art-prev']).toEqual({
      ratio: 0.32,
      scrollTop: 320,
      updatedAt: 9_000,
    });
    expect(persisted['art-next']).toEqual({
      ratio: 0.75,
      scrollTop: 750,
      updatedAt: 1_500,
    });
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
    // In-memory state still works within the session even when localStorage throws.
    expect(restricted.get('art-1')).toEqual({
      ratio: 0.5,
      scrollTop: 250,
      updatedAt: 3_000,
    });

    expect(() => restricted.flush()).not.toThrow();
    expect(restricted.isDirty()).toBe(false);

    // Malformed JSON or JSON array falls back to an empty map cleanly.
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

describe('cached heading element resolution and active heading sync', () => {
  it('resolves heading elements once and syncs activeHeadingId from cached rects without querySelector scans', () => {
    const { document } = parseHTML(
      '<div id="content"><h2>Intro</h2><h3>Details</h3><h2>Conclusion</h2></div>',
    );
    const container = document.getElementById(
      'content',
    ) as unknown as HTMLElement;
    const headings = extractArticleHeadings(container);
    expect(headings.map((h) => h.id)).toEqual([
      'user-content-intro',
      'user-content-details',
      'user-content-conclusion',
    ]);

    const cached = resolveHeadingElements(container, headings);
    expect(cached).toHaveLength(3);
    expect(cached.every((entry) => entry.element !== null)).toBe(true);

    let scrollTop = 0;
    const headingOffsets = [40, 320, 700];
    cached.forEach((entry, index) => {
      entry.element!.getBoundingClientRect = () =>
        ({ top: headingOffsets[index]! - scrollTop }) as DOMRect;
    });

    const mainEl = {
      getBoundingClientRect: () => ({ top: 0 }) as DOMRect,
    };

    const querySelectorSpy = vi.spyOn(container, 'querySelector');
    const querySelectorAllSpy = vi.spyOn(container, 'querySelectorAll');

    // At scrollTop = 0: threshold is 0 + 96 = 96 -> Intro (top 40 <= 96) is active.
    expect(
      computeActiveHeadingId({
        isReaderMode: true,
        articleContentEl: container,
        mainEl,
        cachedHeadings: cached,
      }),
    ).toBe('user-content-intro');

    // Scroll past Details (320 - 260 = 60 <= 96), Conclusion still below (700 - 260 = 440 > 96).
    scrollTop = 260;
    expect(
      computeActiveHeadingId({
        isReaderMode: true,
        articleContentEl: container,
        mainEl,
        cachedHeadings: cached,
      }),
    ).toBe('user-content-details');

    // Scroll past Conclusion (700 - 650 = 50 <= 96).
    scrollTop = 650;
    expect(
      computeActiveHeadingId({
        isReaderMode: true,
        articleContentEl: container,
        mainEl,
        cachedHeadings: cached,
      }),
    ).toBe('user-content-conclusion');

    // When all headings sit below threshold, defaults to the first heading ID.
    scrollTop = -200;
    expect(
      computeActiveHeadingId({
        isReaderMode: true,
        articleContentEl: container,
        mainEl,
        cachedHeadings: cached,
      }),
    ).toBe('user-content-intro');

    expect(querySelectorSpy).not.toHaveBeenCalled();
    expect(querySelectorAllSpy).not.toHaveBeenCalled();
  });

  it('clears active heading in embedded mode, missing content, single-heading content, or rebuilt summary/full-text DOM', () => {
    const { document } = parseHTML(
      '<div id="content"><h2>First</h2><h2>Second</h2></div>',
    );
    const container = document.getElementById(
      'content',
    ) as unknown as HTMLElement;
    const headings = extractArticleHeadings(container);
    const cached = resolveHeadingElements(container, headings);
    cached.forEach((entry, index) => {
      entry.element!.getBoundingClientRect = () =>
        ({ top: index * 20 }) as DOMRect;
    });
    const mainEl = {
      getBoundingClientRect: () => ({ top: 0 }) as DOMRect,
    };

    expect(
      computeActiveHeadingId({
        isReaderMode: false,
        articleContentEl: container,
        mainEl,
        cachedHeadings: cached,
      }),
    ).toBe('');

    expect(
      computeActiveHeadingId({
        isReaderMode: true,
        articleContentEl: null,
        mainEl,
        cachedHeadings: cached,
      }),
    ).toBe('');

    expect(
      computeActiveHeadingId({
        isReaderMode: true,
        articleContentEl: container,
        mainEl,
        cachedHeadings: cached.slice(0, 1),
      }),
    ).toBe('');

    // Simulate summary toggle replacing DOM with a summary that has no headings.
    container.innerHTML =
      '<div class="leading-relaxed"><p>Short summary.</p></div>';
    const summaryHeadings = extractArticleHeadings(container);
    const rebuiltCache = resolveHeadingElements(container, summaryHeadings);
    expect(rebuiltCache).toEqual([]);
    expect(
      computeActiveHeadingId({
        isReaderMode: true,
        articleContentEl: container,
        mainEl,
        cachedHeadings: rebuiltCache,
      }),
    ).toBe('');
  });

  it('handles 240 scroll events across 200 stored entries and 24 headings with frame coalescing, 1 storage read, 1 debounced write, and 0 selector scans', () => {
    vi.useFakeTimers();
    try {
      const seed: Record<string, SavedReadingProgress> = {};
      for (let i = 1; i <= MAX_READING_PROGRESS_ENTRIES; i++) {
        seed[`seed-${i}`] = {
          ratio: 0.5,
          scrollTop: 500,
          updatedAt: i * 10,
        };
      }
      let rawStored = JSON.stringify(seed);
      const storage = {
        getItem: vi.fn(() => rawStored),
        setItem: vi.fn((_key: string, val: string) => {
          rawStored = val;
        }),
      };

      const htmlParts: string[] = [];
      for (let i = 1; i <= 24; i++) {
        htmlParts.push(`<h2>Section ${i}</h2><p>Body paragraph ${i}</p>`);
      }
      const { document } = parseHTML(
        `<div id="content">${htmlParts.join('')}</div>`,
      );
      const container = document.getElementById(
        'content',
      ) as unknown as HTMLElement;
      const headings = extractArticleHeadings(container);
      const cachedHeadings = resolveHeadingElements(container, headings);
      expect(cachedHeadings).toHaveLength(24);

      let currentScrollTop = 0;
      const maxScroll = 4_800;
      cachedHeadings.forEach((entry, index) => {
        entry.element!.getBoundingClientRect = () =>
          ({ top: index * 200 - currentScrollTop }) as DOMRect;
      });
      const mainEl = {
        getBoundingClientRect: () => ({ top: 0 }) as DOMRect,
      };

      const pendingFrames: FrameRequestCallback[] = [];
      const env = {
        requestAnimationFrame: vi.fn((cb: FrameRequestCallback) => {
          pendingFrames.push(cb);
          return pendingFrames.length;
        }),
        cancelAnimationFrame: vi.fn(() => {
          pendingFrames.length = 0;
        }),
      };

      let clock = 10_000;
      const progressCache = createReadingProgressCache({
        storage,
        now: () => clock,
      });

      let activeHeadingId = '';
      let framePasses = 0;
      const coalescer = createScrollFrameCoalescer(
        () => {
          framePasses++;
          progressCache.record('active-article', currentScrollTop, maxScroll);
          activeHeadingId = computeActiveHeadingId({
            isReaderMode: true,
            articleContentEl: container,
            mainEl,
            cachedHeadings,
          });
        },
        { env },
      );

      const querySelectorSpy = vi.spyOn(container, 'querySelector');
      const querySelectorAllSpy = vi.spyOn(container, 'querySelectorAll');

      // 240 scroll events arriving at 16 events per animation frame across 15 frames.
      for (let eventIdx = 1; eventIdx <= 240; eventIdx++) {
        currentScrollTop = eventIdx * 20;
        clock += 1;
        coalescer.onScroll();
        if (eventIdx % 16 === 0 && pendingFrames.length > 0) {
          const cb = pendingFrames.shift()!;
          cb(eventIdx);
          vi.advanceTimersByTime(16);
        }
      }

      expect(framePasses).toBe(15);
      expect(storage.getItem).toHaveBeenCalledTimes(1);
      expect(storage.setItem).not.toHaveBeenCalled();
      expect(querySelectorSpy).not.toHaveBeenCalled();
      expect(querySelectorAllSpy).not.toHaveBeenCalled();
      expect(activeHeadingId).toBe('user-content-section-24');

      vi.advanceTimersByTime(READING_PROGRESS_DEBOUNCE_MS);
      expect(storage.setItem).toHaveBeenCalledTimes(1);
      const finalSaved = JSON.parse(rawStored) as Record<
        string,
        SavedReadingProgress
      >;
      expect(Object.keys(finalSaved)).toHaveLength(
        MAX_READING_PROGRESS_ENTRIES,
      );
      expect(finalSaved['active-article']?.scrollTop).toBe(4_800);
      expect(finalSaved['active-article']?.ratio).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
