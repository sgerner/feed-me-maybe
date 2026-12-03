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

function isUnsafeObjectKey(key: string): boolean {
  return key === '__proto__' || key === 'constructor' || key === 'prototype';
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
      if (isUnsafeObjectKey(key)) {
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

function mergeProgressRecords(
  base: Record<string, SavedReadingProgress>,
  incoming: Record<string, SavedReadingProgress>,
  preferIncomingOnTie = false,
): Record<string, SavedReadingProgress> {
  const merged: Record<string, SavedReadingProgress> = { ...base };
  for (const [key, entry] of Object.entries(incoming)) {
    if (isUnsafeObjectKey(key)) continue;
    const current = hasOwnEntry(merged, key) ? merged[key] : undefined;
    if (!current) {
      merged[key] = entry;
      continue;
    }
    const incomingUpdated = entry?.updatedAt || 0;
    const currentUpdated = current.updatedAt || 0;
    if (
      incomingUpdated > currentUpdated ||
      (preferIncomingOnTie && incomingUpdated === currentUpdated)
    ) {
      merged[key] = entry;
    }
  }
  return merged;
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
  const hasExplicitStorage = Boolean(options && 'storage' in options);

  let cache: Record<string, SavedReadingProgress> | null = null;
  let dirty = false;
  const dirtyEntries = new Map<string, SavedReadingProgress>();
  let writeTimer: ReturnType<typeof setTimeout> | null = null;
  let storageListenerAttached = false;

  function resolveStorage(): StorageLike | null {
    if (hasExplicitStorage) {
      return options?.storage ?? null;
    }
    try {
      return typeof localStorage !== 'undefined' ? localStorage : null;
    } catch {
      return null;
    }
  }

  function handleWindowStorage(event: StorageEvent): void {
    if (event.key !== null && event.key !== READING_PROGRESS_STORAGE_KEY) {
      return;
    }
    const external = parseProgressRecord(event.newValue);
    if (event.key === null && event.newValue === null) {
      const preservedDirty: Record<string, SavedReadingProgress> = {};
      for (const [k, v] of dirtyEntries) {
        preservedDirty[k] = v;
      }
      cache = trimProgressEntries(preservedDirty, maxEntries);
      return;
    }
    const current = cache ?? {};
    let next = mergeProgressRecords(current, external, true);
    if (dirtyEntries.size > 0) {
      const localPending: Record<string, SavedReadingProgress> = {};
      for (const [k, v] of dirtyEntries) {
        localPending[k] = v;
      }
      next = mergeProgressRecords(next, localPending, true);
    }
    cache = trimProgressEntries(next, maxEntries);
  }

  function attachStorageListenerIfNeeded(): void {
    if (
      storageListenerAttached ||
      hasExplicitStorage ||
      typeof window === 'undefined' ||
      typeof window.addEventListener !== 'function'
    ) {
      return;
    }
    window.addEventListener('storage', handleWindowStorage);
    storageListenerAttached = true;
  }

  function ensureLoaded(): Record<string, SavedReadingProgress> {
    attachStorageListenerIfNeeded();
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
    const storage = resolveStorage();
    let merged = cache;
    if (storage) {
      try {
        const latestRaw = storage.getItem(READING_PROGRESS_STORAGE_KEY);
        const latestStored = parseProgressRecord(latestRaw);
        merged = mergeProgressRecords(merged, latestStored, false);
      } catch {
        // Ignore storage read failures and fall back to in-memory entries.
      }
    }
    if (dirtyEntries.size > 0) {
      const localPending: Record<string, SavedReadingProgress> = {};
      for (const [k, v] of dirtyEntries) {
        localPending[k] = v;
      }
      merged = mergeProgressRecords(merged, localPending, true);
    }
    cache = trimProgressEntries(merged, maxEntries);
    dirtyEntries.clear();
    dirty = false;
    try {
      storage?.setItem(READING_PROGRESS_STORAGE_KEY, JSON.stringify(cache));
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
    if (!articleId || isUnsafeObjectKey(articleId)) return undefined;
    const map = ensureLoaded();
    return hasOwnEntry(map, articleId) ? map[articleId] : undefined;
  }

  function record(
    targetArticleId: string,
    scrollTop: number,
    maxScroll: number,
    recordOptions?: { restoringScroll?: boolean; paused?: boolean },
  ): boolean {
    if (
      !targetArticleId ||
      isUnsafeObjectKey(targetArticleId) ||
      recordOptions?.restoringScroll ||
      recordOptions?.paused
    ) {
      return false;
    }
    const map = ensureLoaded();
    const hadExisting = hasOwnEntry(map, targetArticleId);
    if (scrollTop <= 0 && !hadExisting) {
      return false;
    }
    const entry: SavedReadingProgress = {
      ratio:
        maxScroll > 0 ? Math.min(1, Math.max(0, scrollTop / maxScroll)) : 0,
      scrollTop: Math.max(0, Math.round(scrollTop)),
      updatedAt: now(),
    };
    map[targetArticleId] = entry;
    dirtyEntries.set(targetArticleId, entry);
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

  function dispose(): void {
    flush();
    if (
      storageListenerAttached &&
      typeof window !== 'undefined' &&
      typeof window.removeEventListener === 'function'
    ) {
      window.removeEventListener('storage', handleWindowStorage);
      storageListenerAttached = false;
    }
  }

  return {
    get,
    record,
    flush,
    dispose,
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

export function normalizeHeadingComparisonText(
  value: string | null | undefined,
): string {
  return (value ?? '')
    .replace(/['’‘]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function isInsideBlockquote(
  element: Element | null,
  boundary: ParentNode,
): boolean {
  let node: Element | null = element;
  while (node && node !== boundary) {
    if (node.tagName.toLowerCase() === 'blockquote') {
      return true;
    }
    node = node.parentElement;
  }
  return false;
}

function collectHeadingElementsById(
  container: ParentNode,
): Map<string, HTMLElement> {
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
  return elementsById;
}

function findElementByIdWithin(
  container: ParentNode,
  targetId: string,
): HTMLElement | null {
  if (!targetId || typeof container.querySelectorAll !== 'function') {
    return null;
  }
  for (const el of Array.from(
    container.querySelectorAll<HTMLElement>('[id]'),
  )) {
    if (el.getAttribute('id') === targetId) {
      return el;
    }
  }
  return null;
}

export function filterReaderOutlineHeadings(
  container: ParentNode | null | undefined,
  headings: readonly ReaderHeading[],
  articleTitle: string | null | undefined,
): ReaderHeading[] {
  if (!container || headings.length === 0) return [];
  const normalizedTitle = normalizeHeadingComparisonText(articleTitle);
  const elementsById = collectHeadingElementsById(container);
  const filtered: ReaderHeading[] = [];
  let seenLeadingHeading = false;

  for (const heading of headings) {
    const el =
      elementsById.get(heading.id) ??
      findElementByIdWithin(container, heading.id);
    if (isInsideBlockquote(el, container)) {
      continue;
    }
    if (!seenLeadingHeading) {
      if (
        heading.level === 1 &&
        normalizedTitle.length > 0 &&
        normalizeHeadingComparisonText(heading.text) === normalizedTitle
      ) {
        continue;
      }
      seenLeadingHeading = true;
    }
    filtered.push(heading);
  }

  return filtered;
}

export function resolveHeadingElements(
  container: ParentNode | null | undefined,
  headings: readonly ReaderHeading[],
): CachedHeadingEntry[] {
  if (!container || headings.length === 0) return [];

  const elementsById = collectHeadingElementsById(container);

  return headings.map((heading) => ({
    id: heading.id,
    element:
      elementsById.get(heading.id) ??
      findElementByIdWithin(container, heading.id),
  }));
}

export function computeActiveHeadingId(options: {
  isReaderMode: boolean;
  articleContentEl: object | null | undefined;
  mainEl?: Pick<HTMLElement, 'getBoundingClientRect'> | null;
  cachedHeadings: readonly CachedHeadingEntry[];
  scrollTop?: number;
  maxScrollTop?: number;
  lockedHeadingId?: string;
}): string {
  const {
    isReaderMode,
    articleContentEl,
    mainEl,
    cachedHeadings,
    scrollTop = 0,
    maxScrollTop = 0,
    lockedHeadingId,
  } = options;
  if (!isReaderMode || cachedHeadings.length < 2 || !articleContentEl) {
    return '';
  }

  if (
    lockedHeadingId &&
    cachedHeadings.some((heading) => heading.id === lockedHeadingId)
  ) {
    return lockedHeadingId;
  }

  const mainRect = mainEl?.getBoundingClientRect();
  const mainTop = mainRect?.top ?? 0;
  const mainBottom =
    typeof mainRect?.bottom === 'number'
      ? mainRect.bottom
      : typeof window !== 'undefined'
        ? window.innerHeight
        : 800;
  const threshold = mainTop + ACTIVE_HEADING_OFFSET_PX;
  const atBottom = maxScrollTop > 0 && scrollTop >= maxScrollTop - 2;
  let current = cachedHeadings[0]?.id ?? '';

  for (const heading of cachedHeadings) {
    const el = heading.element;
    if (!el) continue;
    const rect = el.getBoundingClientRect();
    if (rect.top <= threshold) {
      current = heading.id;
    } else if (
      atBottom &&
      typeof rect.bottom === 'number' &&
      rect.top < mainBottom &&
      rect.bottom > mainTop
    ) {
      current = heading.id;
    } else {
      break;
    }
  }
  return current;
}
