import { parseHTML } from 'linkedom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { extractArticleHeadings } from '#lib/utils/format.ts';
import {
  computeActiveHeadingId,
  createReadingProgressCache,
  createScrollFrameCoalescer,
  filterReaderOutlineHeadings,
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

describe('in-memory reading progress cache, detour freeze, and debounced localStorage writes', () => {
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

  it('skips initial scrollTop <= 0 writes, restoringScroll updates, and paused detours without overwriting saved progress', () => {
    let clock = 5_000;
    const progress = createReadingProgressCache({ now: () => clock });

    expect(progress.record('art-1', 0, 1_000)).toBe(false);
    expect(progress.record('art-1', -4, 1_000)).toBe(false);
    expect(
      progress.record('art-1', 300, 1_000, { restoringScroll: true }),
    ).toBe(false);
    expect(progress.record('art-1', 900, 1_000, { paused: true })).toBe(false);
    expect(progress.isDirty()).toBe(false);

    vi.advanceTimersByTime(READING_PROGRESS_DEBOUNCE_MS * 2);
    expect(setItemMock).not.toHaveBeenCalled();

    // Save genuine reading position at scrollTop = 400.
    expect(progress.record('art-1', 400, 1_000)).toBe(true);
    vi.advanceTimersByTime(READING_PROGRESS_DEBOUNCE_MS);
    expect(setItemMock).toHaveBeenCalledTimes(1);

    // Detour jumps (footnotes, outline peek, programmatic hash scroll) must not overwrite 400.
    clock = 6_000;
    expect(progress.record('art-1', 980, 1_000, { paused: true })).toBe(false);
    expect(progress.record('art-1', 40, 1_000, { paused: true })).toBe(false);
    expect(progress.isDirty()).toBe(false);
    expect(progress.get('art-1')).toEqual({
      ratio: 0.4,
      scrollTop: 400,
      updatedAt: 5_000,
    });

    // Returning manually to top when unpaused updates stored entry to 0.
    clock = 7_000;
    expect(progress.record('art-1', 0, 1_000)).toBe(true);
    vi.advanceTimersByTime(READING_PROGRESS_DEBOUNCE_MS);
    expect(setItemMock).toHaveBeenCalledTimes(2);
    const persisted = JSON.parse(
      storageData.get(READING_PROGRESS_STORAGE_KEY)!,
    ) as Record<string, SavedReadingProgress>;
    expect(persisted['art-1']).toEqual({
      ratio: 0,
      scrollTop: 0,
      updatedAt: 7_000,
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
    expect(getItemMock).toHaveBeenCalledTimes(2);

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

  it('merges concurrent multi-tab localStorage updates by updatedAt without overwriting unrelated articles', () => {
    const storageListeners = new Set<(event: StorageEvent) => void>();
    vi.stubGlobal('window', {
      addEventListener: vi.fn(
        (type: string, cb: (event: StorageEvent) => void) => {
          if (type === 'storage') storageListeners.add(cb);
        },
      ),
      removeEventListener: vi.fn(
        (type: string, cb: (event: StorageEvent) => void) => {
          if (type === 'storage') storageListeners.delete(cb);
        },
      ),
    });

    storageData.set(
      READING_PROGRESS_STORAGE_KEY,
      JSON.stringify({
        'shared-seed': { ratio: 0.2, scrollTop: 200, updatedAt: 1_000 },
      }),
    );

    let clockA = 2_000;
    let clockB = 2_500;
    const tabA = createReadingProgressCache({ now: () => clockA });
    const tabB = createReadingProgressCache({ now: () => clockB });

    // Both tabs load initial storage before either writes.
    expect(tabA.get('shared-seed')?.scrollTop).toBe(200);
    expect(tabB.get('shared-seed')?.scrollTop).toBe(200);

    // Tab A scrolls article A and flushes first.
    tabA.record('article-a', 450, 900);
    tabA.flush();

    // Tab B scrolls article B without having received a storage event yet, then flushes.
    // Tab B's flush must merge with latest localStorage so article-a is NOT clobbered!
    tabB.record('article-b', 600, 1_200);
    tabB.flush();

    const afterBothFlushes = JSON.parse(
      storageData.get(READING_PROGRESS_STORAGE_KEY)!,
    ) as Record<string, SavedReadingProgress>;
    expect(afterBothFlushes['shared-seed']?.scrollTop).toBe(200);
    expect(afterBothFlushes['article-a']).toEqual({
      ratio: 0.5,
      scrollTop: 450,
      updatedAt: 2_000,
    });
    expect(afterBothFlushes['article-b']).toEqual({
      ratio: 0.5,
      scrollTop: 600,
      updatedAt: 2_500,
    });

    // If Tab B recorded a newer position for shared-seed (t=3500) before Tab A flushes a stale one (t=3000), newer wins.
    clockB = 3_500;
    tabB.record('shared-seed', 700, 1_000);
    tabB.flush();

    clockA = 3_000;
    tabA.record('shared-seed', 300, 1_000);
    tabA.flush();

    const afterConflict = JSON.parse(
      storageData.get(READING_PROGRESS_STORAGE_KEY)!,
    ) as Record<string, SavedReadingProgress>;
    expect(afterConflict['shared-seed']).toEqual({
      ratio: 0.7,
      scrollTop: 700,
      updatedAt: 3_500,
    });

    // Cross-tab StorageEvent keeps passive tab cache up to date without overwriting local dirty entries.
    clockA = 4_000;
    tabA.record('article-a-dirty', 800, 1_000);
    const externalPayload = JSON.stringify({
      ...afterConflict,
      'from-tab-c': { ratio: 0.9, scrollTop: 900, updatedAt: 4_200 },
    });
    storageData.set(READING_PROGRESS_STORAGE_KEY, externalPayload);
    for (const listener of storageListeners) {
      listener({
        key: READING_PROGRESS_STORAGE_KEY,
        newValue: externalPayload,
      } as StorageEvent);
    }

    expect(tabA.get('from-tab-c')?.scrollTop).toBe(900);
    expect(tabA.get('article-a-dirty')?.scrollTop).toBe(800);

    tabA.dispose();
    tabB.dispose();
    expect(storageListeners.size).toBe(0);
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

describe('outline heading filtering, cached element resolution, and active heading sync', () => {
  it('excludes duplicate leading h1 matching article.title and blockquote headings while keeping DOM IDs', () => {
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

  it('resolves heading elements once, supports lockedHeadingId and maxScrollTop bottom sections, and avoids querySelector scans', () => {
    const { document } = parseHTML(
      '<div id="content"><h2>Intro</h2><h3>Middle</h3><h2>Conclusion</h2><h2>References</h2></div>',
    );
    const container = document.getElementById(
      'content',
    ) as unknown as HTMLElement;
    const headings = extractArticleHeadings(container);
    const cached = resolveHeadingElements(container, headings);
    expect(cached).toHaveLength(4);
    expect(cached.every((entry) => entry.element !== null)).toBe(true);

    let scrollTop = 0;
    const headingOffsets = [40, 320, 1_120, 1_340];
    cached.forEach((entry, index) => {
      entry.element!.getBoundingClientRect = () => {
        const top = headingOffsets[index]! - scrollTop;
        return { top, bottom: top + 36 } as DOMRect;
      };
    });

    const mainEl = {
      getBoundingClientRect: () => ({ top: 0, bottom: 800 }) as DOMRect,
    };

    const querySelectorSpy = vi.spyOn(container, 'querySelector');
    const querySelectorAllSpy = vi.spyOn(container, 'querySelectorAll');

    expect(
      computeActiveHeadingId({
        isReaderMode: true,
        articleContentEl: container,
        mainEl,
        cachedHeadings: cached,
        scrollTop: 0,
        maxScrollTop: 700,
      }),
    ).toBe('user-content-intro');

    scrollTop = 260;
    expect(
      computeActiveHeadingId({
        isReaderMode: true,
        articleContentEl: container,
        mainEl,
        cachedHeadings: cached,
        scrollTop,
        maxScrollTop: 700,
      }),
    ).toBe('user-content-middle');

    // Smooth-scroll lock preserves clicked heading while scrolling or clamped at maxScrollTop.
    expect(
      computeActiveHeadingId({
        isReaderMode: true,
        articleContentEl: container,
        mainEl,
        cachedHeadings: cached,
        scrollTop: 700,
        maxScrollTop: 700,
        lockedHeadingId: 'user-content-conclusion',
      }),
    ).toBe('user-content-conclusion');

    // At maxScrollTop without lock, visible bottom section is highlighted.
    scrollTop = 699;
    expect(
      computeActiveHeadingId({
        isReaderMode: true,
        articleContentEl: container,
        mainEl,
        cachedHeadings: cached,
        scrollTop,
        maxScrollTop: 700,
      }),
    ).toBe('user-content-references');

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
        ({ top: index * 20, bottom: index * 20 + 24 }) as DOMRect;
    });
    const mainEl = {
      getBoundingClientRect: () => ({ top: 0, bottom: 800 }) as DOMRect,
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
        entry.element!.getBoundingClientRect = () => {
          const top = index * 200 - currentScrollTop;
          return { top, bottom: top + 32 } as DOMRect;
        };
      });
      const mainEl = {
        getBoundingClientRect: () => ({ top: 0, bottom: 800 }) as DOMRect,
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
            scrollTop: currentScrollTop,
            maxScrollTop: maxScroll,
          });
        },
        { env },
      );

      const querySelectorSpy = vi.spyOn(container, 'querySelector');
      const querySelectorAllSpy = vi.spyOn(container, 'querySelectorAll');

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
