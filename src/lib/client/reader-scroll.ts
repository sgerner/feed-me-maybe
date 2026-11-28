import type { ReaderHeading } from '#lib/utils/format.ts';

export const READING_PROGRESS_STORAGE_KEY = 'feed-me-maybe:reading-progress';
export const MAX_READING_PROGRESS_ENTRIES = 200;
export const READING_PROGRESS_DEBOUNCE_MS = 150;
export const ACTIVE_HEADING_OFFSET_PX = 96;

export type SavedReadingProgress = {
  ratio: number;
  scrollTop: number;
  updatedAt: number;
};

export type StorageLike = Pick<Storage, 'getItem' | 'setItem'>;

export type AnimationFrameEnv = {
  requestAnimationFrame: (callback: FrameRequestCallback) => number;
  cancelAnimationFrame: (handle: number) => void;
};

export type CachedHeadingEntry = {
  id: string;
  element: HTMLElement | null;
};

function hasOwnEntry<T extends object>(obj: T, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function parseProgressRecord(
  raw: string | null | undefined,
): Record<string, SavedReadingProgress> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {};
    }
    const clean: Record<string, SavedReadingProgress> = {};
    for (const [key, value] of Object.entries(
      parsed as Record<string, unknown>,
    )) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
        continue;
      }
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        clean[key] = value as SavedReadingProgress;
      }
    }
    return clean;
  } catch {
    return {};
  }
}

function trimProgressEntries(
  map: Record<string, SavedReadingProgress>,
  maxEntries: number,
): Record<string, SavedReadingProgress> {
  const entries = Object.entries(map);
  if (entries.length <= maxEntries) return map;
  entries.sort((a, b) => (b[1]?.updatedAt || 0) - (a[1]?.updatedAt || 0));
  return Object.fromEntries(entries.slice(0, maxEntries));
}

export function createReadingProgressCache(options?: {
  storage?: StorageLike | null;
  debounceMs?: number;
  maxEntries?: number;
  now?: () => number;
}) {
  const debounceMs = options?.debounceMs ?? READING_PROGRESS_DEBOUNCE_MS;
  const maxEntries = options?.maxEntries ?? MAX_READING_PROGRESS_ENTRIES;
  const now = options?.now ?? Date.now;

  let cache: Record<string, SavedReadingProgress> | null = null;
  let dirty = false;
  let writeTimer: ReturnType<typeof setTimeout> | null = null;

  function resolveStorage(): StorageLike | null {
    if (options && 'storage' in options) {
      return options.storage ?? null;
    }
    try {
      return typeof localStorage !== 'undefined' ? localStorage : null;
    } catch {
      return null;
    }
  }

  function ensureLoaded(): Record<string, SavedReadingProgress> {
    if (cache !== null) return cache;
    try {
      const raw = resolveStorage()?.getItem(READING_PROGRESS_STORAGE_KEY);
      cache = parseProgressRecord(raw);
    } catch {
      cache = {};
    }
    return cache;
  }

  function persistDirty(): void {
    if (!dirty || cache === null) return;
    cache = trimProgressEntries(cache, maxEntries);
    dirty = false;
    try {
      resolveStorage()?.setItem(
        READING_PROGRESS_STORAGE_KEY,
        JSON.stringify(cache),
      );
    } catch {
      // Storage quota or privacy mode must not break scrolling.
    }
  }

  function scheduleFlush(): void {
    if (writeTimer !== null) {
      clearTimeout(writeTimer);
    }
    writeTimer = setTimeout(() => {
      writeTimer = null;
      persistDirty();
    }, debounceMs);
  }

  function get(articleId: string): SavedReadingProgress | undefined {
    if (!articleId) return undefined;
    const map = ensureLoaded();
    return hasOwnEntry(map, articleId) ? map[articleId] : undefined;
  }

  function record(
    targetArticleId: string,
    scrollTop: number,
    maxScroll: number,
    recordOptions?: { restoringScroll?: boolean },
  ): boolean {
    if (
      !targetArticleId ||
      targetArticleId === '__proto__' ||
      targetArticleId === 'constructor' ||
      targetArticleId === 'prototype' ||
      recordOptions?.restoringScroll
    ) {
      return false;
    }
    const map = ensureLoaded();
    const hadExisting = hasOwnEntry(map, targetArticleId);
    if (scrollTop <= 0 && !hadExisting) {
      return false;
    }
    map[targetArticleId] = {
      ratio:
        maxScroll > 0 ? Math.min(1, Math.max(0, scrollTop / maxScroll)) : 0,
      scrollTop: Math.max(0, Math.round(scrollTop)),
      updatedAt: now(),
    };
    if (!hadExisting) {
      cache = trimProgressEntries(map, maxEntries);
    }
    dirty = true;
    scheduleFlush();
    return true;
  }

  function flush(): void {
    if (writeTimer !== null) {
      clearTimeout(writeTimer);
      writeTimer = null;
    }
    persistDirty();
  }

  return {
    get,
    record,
    flush,
    isDirty: () => dirty,
  };
}

export function createScrollFrameCoalescer(
  onFrame: () => void,
  options?: {
    isRestoringScroll?: () => boolean;
    env?: AnimationFrameEnv;
  },
) {
  let rafHandle: number | null = null;

  function resolveEnv(): AnimationFrameEnv | null {
    if (options?.env) return options.env;
    if (
      typeof window !== 'undefined' &&
      typeof window.requestAnimationFrame === 'function' &&
      typeof window.cancelAnimationFrame === 'function'
    ) {
      return window;
    }
    return null;
  }

  function onScroll(): void {
    if (options?.isRestoringScroll?.()) return;
    if (rafHandle !== null) return;
    const env = resolveEnv();
    if (!env) {
      onFrame();
      return;
    }
    rafHandle = env.requestAnimationFrame(() => {
      rafHandle = null;
      if (options?.isRestoringScroll?.()) return;
      onFrame();
    });
  }

  function cancel(): void {
    if (rafHandle === null) return;
    const pendingHandle = rafHandle;
    rafHandle = null;
    resolveEnv()?.cancelAnimationFrame(pendingHandle);
  }

  return {
    onScroll,
    cancel,
    hasPendingFrame: () => rafHandle !== null,
  };
}

export function escapeCssIdent(value: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(value);
  }
  return value.replace(/[^a-zA-Z0-9_-]/g, '\\$&');
}

export function resolveHeadingElements(
  container: ParentNode | null | undefined,
  headings: readonly ReaderHeading[],
): CachedHeadingEntry[] {
  if (!container || headings.length === 0) return [];

  const elementsById = new Map<string, HTMLElement>();
  if (typeof container.querySelectorAll === 'function') {
    for (const el of Array.from(
      container.querySelectorAll<HTMLElement>('h1[id], h2[id], h3[id], h4[id]'),
    )) {
      const id = el.getAttribute('id');
      if (id && !elementsById.has(id)) {
        elementsById.set(id, el);
      }
    }
  }

  return headings.map((heading) => ({
    id: heading.id,
    element:
      elementsById.get(heading.id) ??
      (typeof container.querySelector === 'function'
        ? container.querySelector<HTMLElement>(`#${escapeCssIdent(heading.id)}`)
        : null),
  }));
}

export function computeActiveHeadingId(options: {
  isReaderMode: boolean;
  articleContentEl: object | null | undefined;
  mainEl?: Pick<HTMLElement, 'getBoundingClientRect'> | null;
  cachedHeadings: readonly CachedHeadingEntry[];
}): string {
  const { isReaderMode, articleContentEl, mainEl, cachedHeadings } = options;
  if (!isReaderMode || cachedHeadings.length < 2 || !articleContentEl) {
    return '';
  }

  const threshold =
    (mainEl?.getBoundingClientRect().top ?? 0) + ACTIVE_HEADING_OFFSET_PX;
  let current = cachedHeadings[0]?.id ?? '';
  for (const heading of cachedHeadings) {
    const el = heading.element;
    if (!el) continue;
    if (el.getBoundingClientRect().top <= threshold) {
      current = heading.id;
    } else {
      break;
    }
  }
  return current;
}
