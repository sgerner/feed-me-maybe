import {
  extractSameDocumentFragment,
  normalizeUserContentId,
  slugifyHeadingText,
  type ReaderHeading,
} from '#lib/utils/format.ts';

export const READING_PROGRESS_STORAGE_KEY = 'feed-me-maybe:reading-progress';
export const MAX_READING_PROGRESS_ENTRIES = 200;
export const READING_PROGRESS_DEBOUNCE_MS = 150;
const ACTIVE_HEADING_OFFSET_PX = 96;
const SAVED_READ_COMPLETION_RATIO = 0.95;
export const READING_CHECKPOINT_DEBOUNCE_MS = 1_000;
const RESUME_CHECKPOINT_MIN_RATIO = 0.05;
const RESUME_CHECKPOINT_MIN_DELTA = 0.05;
export const DETOUR_SCROLL_THRESHOLD_PX = 4;

export type SavedReadingProgress = {
  ratio: number;
  scrollTop: number;
  updatedAt: number;
};

export type ReadingCheckpointData = {
  ratio: number;
  headingId: string | null;
  headingText: string | null;
  updatedAt: number;
};

export function hasReachedSavedReadThreshold(
  scrollTop: number,
  maxScroll: number,
): boolean {
  if (
    !Number.isFinite(scrollTop) ||
    !Number.isFinite(maxScroll) ||
    maxScroll <= 0
  ) {
    return false;
  }
  return scrollTop / maxScroll >= SAVED_READ_COMPLETION_RATIO;
}

export function shouldShowResumeCheckpointBanner(
  serverCheckpoint: ReadingCheckpointData | null | undefined,
  localProgress: Pick<SavedReadingProgress, 'ratio'> | null | undefined,
): boolean {
  if (
    !serverCheckpoint ||
    typeof serverCheckpoint.ratio !== 'number' ||
    !Number.isFinite(serverCheckpoint.ratio)
  ) {
    return false;
  }
  if (
    serverCheckpoint.ratio < RESUME_CHECKPOINT_MIN_RATIO ||
    serverCheckpoint.ratio >= 0.99
  ) {
    return false;
  }
  const localRatio =
    localProgress &&
    typeof localProgress.ratio === 'number' &&
    Number.isFinite(localProgress.ratio)
      ? Math.min(1, Math.max(0, localProgress.ratio))
      : 0;
  return serverCheckpoint.ratio - localRatio >= RESUME_CHECKPOINT_MIN_DELTA;
}

export type StorageLike = Pick<Storage, 'getItem' | 'setItem'>;

export type AnimationFrameEnv = {
  requestAnimationFrame: (callback: FrameRequestCallback) => number;
  cancelAnimationFrame: (handle: number) => void;
};

export type CachedHeadingEntry = {
  id: string;
  element: HTMLElement | null;
};

export type ReaderReturnSpot = {
  scrollTop: number;
  proseOffsetTop: number | null;
  targetId: string;
  triggerEl: HTMLElement | null;
  landingScrollTop?: number | null;
  openedOutline?: boolean;
  resumedProgress?: boolean;
};

export function hasDetourMovedManually(
  spot:
    | Pick<ReaderReturnSpot, 'landingScrollTop' | 'resumedProgress'>
    | null
    | undefined,
  scrollTop: number,
  thresholdPx: number = DETOUR_SCROLL_THRESHOLD_PX,
): boolean {
  if (!spot) return true;
  if (spot.resumedProgress) return true;
  if (
    typeof spot.landingScrollTop !== 'number' ||
    !Number.isFinite(spot.landingScrollTop)
  ) {
    return false;
  }
  return Math.abs(scrollTop - spot.landingScrollTop) > thresholdPx;
}

function hasOwnEntry<T extends object>(obj: T, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function isPrototypeKey(key: string): boolean {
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
      if (isPrototypeKey(key)) {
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
  let lastSeenRaw: string | null | undefined = undefined;
  const dirtyEntries = new Map<string, SavedReadingProgress>();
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
      const raw =
        resolveStorage()?.getItem(READING_PROGRESS_STORAGE_KEY) ?? null;
      lastSeenRaw = raw;
      cache = parseProgressRecord(raw);
    } catch {
      lastSeenRaw = null;
      cache = {};
    }
    return cache;
  }

  function syncWithStorage(): Record<string, SavedReadingProgress> {
    const storage = resolveStorage();
    if (!storage) {
      cache ??= {};
      return cache;
    }
    try {
      const raw = storage.getItem(READING_PROGRESS_STORAGE_KEY) ?? null;
      if (cache === null || raw !== lastSeenRaw) {
        const merged = parseProgressRecord(raw);
        for (const [articleId, dirtyEntry] of dirtyEntries.entries()) {
          const existing = hasOwnEntry(merged, articleId)
            ? merged[articleId]
            : undefined;
          if (!existing || dirtyEntry.updatedAt >= (existing.updatedAt || 0)) {
            merged[articleId] = dirtyEntry;
          }
        }
        cache = trimProgressEntries(merged, maxEntries);
        lastSeenRaw = raw;
      }
    } catch {
      cache ??= {};
    }
    return cache;
  }

  function persistDirty(): void {
    if (dirtyEntries.size === 0 || cache === null) return;
    const merged = syncWithStorage();
    const trimmed = trimProgressEntries(merged, maxEntries);
    cache = trimmed;
    dirtyEntries.clear();
    try {
      const serialized = JSON.stringify(trimmed);
      resolveStorage()?.setItem(READING_PROGRESS_STORAGE_KEY, serialized);
      lastSeenRaw = serialized;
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
    if (!articleId || isPrototypeKey(articleId)) return undefined;
    if (dirtyEntries.has(articleId)) {
      return dirtyEntries.get(articleId);
    }
    const map = syncWithStorage();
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
      isPrototypeKey(targetArticleId) ||
      recordOptions?.restoringScroll ||
      recordOptions?.paused
    ) {
      return false;
    }
    const map = ensureLoaded();
    const hadExisting =
      dirtyEntries.has(targetArticleId) || hasOwnEntry(map, targetArticleId);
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
      const trimmed = trimProgressEntries(map, maxEntries);
      cache = trimmed;
      if (dirtyEntries.size > maxEntries) {
        for (const key of dirtyEntries.keys()) {
          if (!hasOwnEntry(trimmed, key)) {
            dirtyEntries.delete(key);
          }
        }
      }
    }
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

  function cancel(): void {
    if (writeTimer !== null) {
      clearTimeout(writeTimer);
      writeTimer = null;
    }
    dirtyEntries.clear();
    cache = null;
    lastSeenRaw = undefined;
  }

  return {
    get,
    record,
    flush,
    cancel,
    isDirty: () => dirtyEntries.size > 0,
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

function escapeCssIdent(value: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(value);
  }
  return value.replace(/[^a-zA-Z0-9_-]/g, '\\$&');
}

export function openClosedDetailsAncestors(
  startEl: Element | null | undefined,
  boundary?: Element | null,
): void {
  let ancestor = startEl?.parentElement ?? null;
  while (ancestor && ancestor !== boundary) {
    if (ancestor.tagName.toUpperCase() === 'DETAILS') {
      const details = ancestor as HTMLDetailsElement;
      if (!details.open) {
        details.open = true;
      }
      if (!details.hasAttribute('open')) {
        details.setAttribute('open', '');
      }
    }
    ancestor = ancestor.parentElement;
  }
}

export function getReaderScrollBehavior(
  win: Pick<Window, 'matchMedia'> | undefined = typeof window !== 'undefined'
    ? window
    : undefined,
): ScrollBehavior {
  const prefersReducedMotion = Boolean(
    win?.matchMedia?.('(prefers-reduced-motion: reduce)').matches,
  );
  return prefersReducedMotion ? 'auto' : 'smooth';
}

export function scrollElementTo(
  container: HTMLElement,
  top: number,
  behavior: ScrollBehavior,
): void {
  if (typeof container.scrollTo === 'function') {
    container.scrollTo({ top, behavior });
  }
  if (
    (behavior === 'auto' && container.scrollTop !== top) ||
    typeof container.scrollTo !== 'function'
  ) {
    container.scrollTop = top;
  }
}

export const READER_PAGE_SCROLL_RATIO = 0.85;
export const READER_SCROLL_BOTTOM_TOLERANCE_PX = 2;

export type ReaderPageScrollDirection = 'down' | 'up';

export type ReaderPageScrollResult =
  | { status: 'scrolled'; targetTop: number }
  | { status: 'at-bottom'; targetTop: number }
  | { status: 'at-top'; targetTop: number };

export type ScrollMetricsLike = Pick<
  HTMLElement,
  'scrollTop' | 'scrollHeight' | 'clientHeight'
>;

export function computeReaderPageScrollTarget(
  metrics: ScrollMetricsLike,
  direction: ReaderPageScrollDirection,
): ReaderPageScrollResult {
  const clientHeight = Math.max(0, metrics.clientHeight);
  const scrollHeight = Math.max(0, metrics.scrollHeight);
  const maxScrollTop = Math.max(0, scrollHeight - clientHeight);
  const currentTop = Math.max(0, metrics.scrollTop);
  const step = Math.max(1, Math.round(clientHeight * READER_PAGE_SCROLL_RATIO));

  if (direction === 'down') {
    if (
      maxScrollTop <= READER_SCROLL_BOTTOM_TOLERANCE_PX ||
      currentTop >= maxScrollTop - READER_SCROLL_BOTTOM_TOLERANCE_PX
    ) {
      return { status: 'at-bottom', targetTop: maxScrollTop };
    }
    return {
      status: 'scrolled',
      targetTop: Math.min(maxScrollTop, currentTop + step),
    };
  }

  if (currentTop <= 0) {
    return { status: 'at-top', targetTop: 0 };
  }
  return {
    status: 'scrolled',
    targetTop: Math.max(0, currentTop - step),
  };
}

export function pageReaderScrollContainer(
  container: HTMLElement,
  direction: ReaderPageScrollDirection,
  options: {
    behavior?: ScrollBehavior;
    win?: Pick<Window, 'matchMedia'>;
  } = {},
): ReaderPageScrollResult {
  const result = computeReaderPageScrollTarget(container, direction);
  if (result.status === 'scrolled') {
    const behavior = options.behavior ?? getReaderScrollBehavior(options.win);
    scrollElementTo(container, result.targetTop, behavior);
  }
  return result;
}

export type ScrollIntoContainerOptions = {
  behavior?: ScrollBehavior;
  fallbackBlock?: ScrollLogicalPosition;
  fallbackTarget?: HTMLElement;
  clampToMax?: 'always' | 'when-positive' | 'never';
  getTopOffset?: (containerRect: DOMRect) => number;
  comfortBand?: {
    topOffset: number;
    getBottomLimit: (containerRect: DOMRect) => number;
  };
  beforeContainerScroll?: (
    container: HTMLElement,
    nextTop: number,
    maxScroll: number,
    behavior: ScrollBehavior,
  ) => void;
  beforeFallbackScroll?: (behavior: ScrollBehavior) => void;
};

export function scrollElementIntoContainer(
  container: HTMLElement | null | undefined,
  targetEl: HTMLElement,
  options: ScrollIntoContainerOptions = {},
): boolean {
  const behavior = options.behavior ?? getReaderScrollBehavior();
  if (container) {
    const containerRect = container.getBoundingClientRect();
    const targetRect = targetEl.getBoundingClientRect();
    if (options.comfortBand) {
      const topComfort = containerRect.top + options.comfortBand.topOffset;
      const bottomComfort = options.comfortBand.getBottomLimit(containerRect);
      if (targetRect.top >= topComfort && targetRect.bottom <= bottomComfort) {
        return false;
      }
    }
    const topOffset = options.getTopOffset
      ? options.getTopOffset(containerRect)
      : 0;
    const rawTop = Math.max(
      0,
      container.scrollTop + (targetRect.top - containerRect.top) - topOffset,
    );
    const maxScroll = Math.max(
      0,
      container.scrollHeight - container.clientHeight,
    );
    const clampMode = options.clampToMax ?? 'never';
    const nextTop =
      clampMode === 'always'
        ? Math.min(maxScroll, rawTop)
        : clampMode === 'when-positive' && maxScroll > 0
          ? Math.min(maxScroll, rawTop)
          : rawTop;
    options.beforeContainerScroll?.(container, nextTop, maxScroll, behavior);
    scrollElementTo(container, nextTop, behavior);
    return true;
  }
  options.beforeFallbackScroll?.(behavior);
  (options.fallbackTarget ?? targetEl).scrollIntoView({
    behavior,
    block: options.fallbackBlock ?? 'start',
  });
  return true;
}

export function computeSpeechComfortBottomLimit(
  mainRect: Pick<DOMRect, 'top' | 'bottom'>,
  doc:
    Pick<ParentNode, 'querySelector'> | null | undefined = typeof document !==
  'undefined'
    ? document
    : null,
): number {
  let limit = mainRect.bottom - 116;
  if (!doc) return limit;
  const barTop = doc
    .querySelector<HTMLElement>('.reader-action-bar')
    ?.getBoundingClientRect().top;
  if (typeof barTop === 'number' && barTop > mainRect.top) {
    limit = Math.min(limit, barTop - 16);
  }
  const statusRect = doc
    .querySelector<HTMLElement>('.mobile-status-strip')
    ?.getBoundingClientRect();
  if (statusRect && statusRect.height > 0 && statusRect.top > mainRect.top) {
    limit = Math.min(limit, statusRect.top - 16);
  }
  const pillRect = doc
    .querySelector<HTMLElement>('[data-reader-return-pill]')
    ?.getBoundingClientRect();
  if (pillRect && pillRect.height > 0 && pillRect.top > mainRect.top) {
    limit = Math.min(limit, pillRect.top - 16);
  }
  return limit;
}

function normalizeHeadingComparisonText(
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

export function filterReaderOutlineHeadings(
  container: ParentNode | null | undefined,
  headings: readonly ReaderHeading[],
  articleTitle: string | null | undefined,
): ReaderHeading[] {
  if (!container || headings.length === 0) return [];
  const normalizedTitle = normalizeHeadingComparisonText(articleTitle);
  const filtered: ReaderHeading[] = [];
  let seenLeadingHeading = false;

  for (const heading of headings) {
    const el = container.querySelector<HTMLElement>(
      `#${escapeCssIdent(heading.id)}`,
    );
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

export function findReaderFragmentTarget(
  container: ParentNode | null | undefined,
  rawFragment: string | null | undefined,
): HTMLElement | null {
  if (!container || !rawFragment) return null;
  let decoded = rawFragment.trim();
  if (!decoded) return null;
  try {
    decoded = decodeURIComponent(decoded);
  } catch {
    // Keep raw fragment if percent-encoding is malformed.
  }

  const candidates: string[] = [];
  const directId = normalizeUserContentId(decoded);
  if (directId) candidates.push(directId);

  const slugId = normalizeUserContentId(slugifyHeadingText(decoded));
  if (slugId && !candidates.includes(slugId)) {
    candidates.push(slugId);
  }

  for (const candidateId of candidates) {
    const target = container.querySelector<HTMLElement>(
      `#${escapeCssIdent(candidateId)}`,
    );
    if (target) return target;
  }

  return null;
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
  scrollTop?: number;
  maxScrollTop?: number;
  mainBottom?: number;
  lockedHeadingId?: string;
}): string {
  const {
    isReaderMode,
    articleContentEl,
    mainEl,
    cachedHeadings,
    scrollTop = 0,
    maxScrollTop = 0,
    mainBottom,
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
  const effectiveBottom =
    mainBottom ??
    mainRect?.bottom ??
    (typeof window !== 'undefined' ? window.innerHeight : 800);
  const threshold = mainTop + ACTIVE_HEADING_OFFSET_PX;
  const atBottom = maxScrollTop > 0 && scrollTop >= maxScrollTop - 2;

  let current = cachedHeadings[0]?.id ?? '';
  for (const heading of cachedHeadings) {
    const el = heading.element;
    if (!el) continue;
    const rect = el.getBoundingClientRect();
    const rectBottom = rect.bottom ?? rect.top;
    if (rect.top <= threshold) {
      current = heading.id;
    } else if (atBottom && rect.top < effectiveBottom && rectBottom > mainTop) {
      current = heading.id;
    } else {
      break;
    }
  }
  return current;
}

export function computeCollapsedOutlineScrollTop(options: {
  beforeScrollTop: number;
  currentScrollTop: number;
  beforeHeight: number;
  afterHeight: number;
  beforeProseTop: number | null;
  afterProseTop: number | null;
}): number {
  const {
    beforeScrollTop,
    currentScrollTop,
    beforeHeight,
    afterHeight,
    beforeProseTop,
    afterProseTop,
  } = options;
  const heightDelta = afterHeight - beforeHeight;

  if (beforeProseTop !== null && afterProseTop !== null) {
    const remainingProseShift = afterProseTop - beforeProseTop;
    if (Math.abs(remainingProseShift) >= 0.5) {
      return Math.max(0, Math.round(currentScrollTop + remainingProseShift));
    }
    if (
      heightDelta !== 0 &&
      currentScrollTop === beforeScrollTop &&
      beforeProseTop === 0 &&
      afterProseTop === 0
    ) {
      return Math.max(0, Math.round(beforeScrollTop + heightDelta));
    }
    return currentScrollTop;
  }

  if (heightDelta !== 0) {
    const browserAppliedDelta = currentScrollTop - beforeScrollTop;
    const remainingDelta = heightDelta - browserAppliedDelta;
    if (Math.abs(remainingDelta) >= 0.5) {
      return Math.max(0, Math.round(currentScrollTop + remainingDelta));
    }
  }

  return currentScrollTop;
}

export function computeReturnTargetScrollTop(options: {
  spotScrollTop: number;
  spotProseOffsetTop: number | null;
  currentProseOffsetTop: number | null;
  maxScrollTop: number;
}): number {
  const {
    spotScrollTop,
    spotProseOffsetTop,
    currentProseOffsetTop,
    maxScrollTop,
  } = options;
  let targetTop = spotScrollTop;
  if (
    spotProseOffsetTop !== null &&
    currentProseOffsetTop !== null &&
    spotScrollTop >= spotProseOffsetTop - 24
  ) {
    targetTop = spotScrollTop + (currentProseOffsetTop - spotProseOffsetTop);
  }
  const rounded = Math.round(targetTop);
  return Math.max(
    0,
    maxScrollTop > 0 ? Math.min(maxScrollTop, rounded) : rounded,
  );
}

export type PrimaryClickEventLike = Pick<
  MouseEvent,
  'defaultPrevented' | 'button' | 'metaKey' | 'ctrlKey' | 'shiftKey' | 'altKey'
> & {
  target?: EventTarget | null;
};

export function isUnmodifiedPrimaryClick(
  event: PrimaryClickEventLike,
): boolean {
  return !(
    event.defaultPrevented ||
    event.button !== 0 ||
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    event.altKey
  );
}

export function resolveClickTargetElement(
  target: EventTarget | null | undefined,
): Element | null {
  if (!target || typeof target !== 'object') return null;
  if (typeof Element !== 'undefined' && target instanceof Element) {
    return target;
  }
  if (typeof Node !== 'undefined' && target instanceof Node) {
    return target.parentElement;
  }
  const nodeLike = target as {
    nodeType?: unknown;
    parentElement?: Element | null;
  };
  if (nodeLike.nodeType === 1) {
    return target as Element;
  }
  return nodeLike.parentElement ?? null;
}

export function getUnmodifiedPrimaryClickTarget(
  event: PrimaryClickEventLike,
): Element | null {
  if (!isUnmodifiedPrimaryClick(event)) return null;
  return resolveClickTargetElement(event.target);
}

export type SelectionLike = {
  isCollapsed?: boolean;
  toString?: () => string;
};

export function hasNonCollapsedTextSelection(
  win:
    | { getSelection?: () => SelectionLike | null }
    | null
    | undefined = typeof window !== 'undefined' ? window : undefined,
): boolean {
  if (!win || typeof win.getSelection !== 'function') {
    return false;
  }
  try {
    const selection = win.getSelection();
    return Boolean(
      selection &&
      !selection.isCollapsed &&
      String(selection.toString?.() ?? '').trim() !== '',
    );
  } catch {
    return false;
  }
}

export function extractReaderLinkFragment(
  anchor: Pick<Element, 'getAttribute'>,
  options: {
    baseUrl?: string | null;
    archiveUrl?: string | null;
  } = {},
): string | null {
  const rawHref = anchor.getAttribute('href')?.trim();
  return extractSameDocumentFragment(
    rawHref,
    options.baseUrl ?? undefined,
    options.archiveUrl ?? undefined,
  );
}

export function focusOutlineHeadingLink(
  listEl: ParentNode | null | undefined,
  preferredHeadingId?: string | null,
): HTMLElement | null {
  if (!listEl) return null;
  const preferredLink = preferredHeadingId
    ? listEl.querySelector<HTMLElement>(
        `a[href="#${escapeCssIdent(preferredHeadingId)}"]`,
      )
    : null;
  const targetLink =
    preferredLink ??
    listEl.querySelector<HTMLElement>('a[aria-current="location"]') ??
    listEl.querySelector<HTMLElement>('a[href]');
  targetLink?.focus({ preventScroll: true });
  return targetLink ?? null;
}
