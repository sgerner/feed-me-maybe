import {
  extractSameDocumentFragment,
  normalizeUserContentId,
  sanitizeHtml,
  slugifyHeadingText,
  type ReaderHeading,
} from '#lib/utils/format.ts';
import {
  canTriggerSingleKeyShortcut,
  type DocumentLike,
  type ShortcutKeyEvent,
} from '#lib/utils/keyboard-shortcuts.ts';
import {
  FOOTNOTE_BACKLINK_TEXT_RE,
  FOOTNOTE_BACKREF_HREF_RE,
} from '#lib/utils/reader-tts.ts';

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

export const FOOTNOTE_POPOVER_SCROLL_DISMISS_PX = 120;

const FOOTNOTE_BACKREF_EXTENDED_HREF_RE =
  /^#(?:user-content-)?(?:fnref|footnote-?ref|ref-?fn|cite_ref|note-?ref)/i;
const FOOTNOTE_BACKLINK_EXTENDED_TEXT_RE =
  /^(?:(?:\u21a9[\ufe0e\ufe0f]?)+|\u21b5|\u2191|\u21e7|\^)$/u;
const FOOTNOTE_BACKLINK_LABEL_RE =
  /(?:back\s+to\s+(?:content|text|ref|article)|return\s+to\s+(?:content|text|article)|jump\s+back)/i;
const FOOTNOTE_SHORT_LABEL_RE =
  /^[[(]?\s*(?:\d{1,3}|[a-z]{1,2}|[ivxlcdm]{1,4}|[*†‡§¶#]+|(?:fn|note)\s*\d{1,3})\s*[\])]?$/i;
const FOOTNOTE_TARGET_ID_RE =
  /^(?:fn|footnote|foot-?note|note|endnote|end-?note|cite_note|bibnote|ftn|refnote)[-_.:]?(?:\d|[a-z0-9]+[-_.:]\d)/i;
const FOOTNOTE_HEADING_TAGS = new Set(['H1', 'H2', 'H3', 'H4', 'H5', 'H6']);
const FOOTNOTE_ITEM_TAGS = new Set(['LI', 'DD', 'ASIDE', 'P', 'BLOCKQUOTE']);
const FOOTNOTE_INLINE_TARGET_TAGS = new Set([
  'A',
  'SPAN',
  'SUP',
  'SUB',
  'STRONG',
  'EM',
  'B',
  'I',
  'SMALL',
  'MARK',
  'CODE',
  'CITE',
]);

export type ResolvedFootnotePreview = {
  fragment: string;
  targetId: string;
  label: string;
  html: string;
  text: string;
};

export type FootnotePopoverRectLike = {
  top: number;
  bottom: number;
  left: number;
  right: number;
  width: number;
  height: number;
};

export type FootnotePopoverPosition = {
  mode: 'anchored' | 'docked';
  placement: 'above' | 'below' | 'bottom';
  left: number;
  top: number | null;
  bottom: number | null;
  maxWidth: number;
  maxHeight: number;
};

function isFootnoteBacklinkAnchor(
  anchor: Pick<Element, 'getAttribute' | 'textContent'>,
): boolean {
  const rawHref = anchor.getAttribute('href')?.trim() ?? '';
  const text = (anchor.textContent ?? '').replace(/\s+/g, ' ').trim();
  if (
    rawHref &&
    (FOOTNOTE_BACKREF_HREF_RE.test(rawHref) ||
      FOOTNOTE_BACKREF_EXTENDED_HREF_RE.test(rawHref))
  ) {
    return true;
  }
  if (
    text &&
    (FOOTNOTE_BACKLINK_TEXT_RE.test(text) ||
      FOOTNOTE_BACKLINK_EXTENDED_TEXT_RE.test(text))
  ) {
    return true;
  }
  if (rawHref.startsWith('#')) {
    const label =
      `${anchor.getAttribute('aria-label') ?? ''} ${anchor.getAttribute('title') ?? ''}`.trim();
    if (label && FOOTNOTE_BACKLINK_LABEL_RE.test(label)) {
      return true;
    }
  }
  return false;
}

export function isFootnoteReferenceAnchor(
  anchor: Pick<Element, 'getAttribute' | 'textContent' | 'closest'> & {
    querySelector?: Element['querySelector'];
  },
  rawFragment: string | null | undefined,
): boolean {
  const fragment = rawFragment?.trim() ?? '';
  if (!fragment) return false;

  const normalizedHref = fragment.startsWith('#') ? fragment : `#${fragment}`;
  if (
    FOOTNOTE_BACKREF_HREF_RE.test(normalizedHref) ||
    FOOTNOTE_BACKREF_EXTENDED_HREF_RE.test(normalizedHref)
  ) {
    return false;
  }

  if (isFootnoteBacklinkAnchor(anchor)) {
    return false;
  }

  if (anchor.getAttribute('data-footnote-ref') === 'true') {
    return true;
  }

  const text = (anchor.textContent ?? '').replace(/\s+/g, ' ').trim();
  if (!text || text.length > 16 || !FOOTNOTE_SHORT_LABEL_RE.test(text)) {
    return false;
  }

  const inSup = Boolean(
    anchor.closest?.('sup') || anchor.querySelector?.('sup'),
  );
  if (inSup) {
    return true;
  }

  const bareFragment = fragment
    .replace(/^#/, '')
    .replace(/^user-content-/i, '');
  return FOOTNOTE_TARGET_ID_RE.test(bareFragment);
}

function findFootnoteContainer(
  container: ParentNode,
  target: HTMLElement,
  anchor: Element,
): HTMLElement | null {
  const tagName = target.tagName.toUpperCase();
  if (FOOTNOTE_HEADING_TAGS.has(tagName)) {
    return null;
  }
  if (target === anchor || target.contains(anchor)) {
    return null;
  }

  let candidate: HTMLElement | null = null;
  if (FOOTNOTE_ITEM_TAGS.has(tagName)) {
    candidate = target;
  } else if (FOOTNOTE_INLINE_TARGET_TAGS.has(tagName)) {
    const enclosing = target.closest<HTMLElement>('li, dd, aside, p');
    if (
      enclosing &&
      enclosing !== (container as unknown) &&
      typeof (container as Node).contains === 'function' &&
      (container as Node).contains(enclosing)
    ) {
      candidate = enclosing;
    }
  } else if (tagName === 'DIV' || tagName === 'SECTION') {
    if (target.querySelectorAll('li').length <= 1) {
      candidate = target;
    }
  }

  if (!candidate || candidate === (container as unknown)) {
    return null;
  }
  if (FOOTNOTE_HEADING_TAGS.has(candidate.tagName.toUpperCase())) {
    return null;
  }
  if (candidate === anchor || candidate.contains(anchor)) {
    return null;
  }

  return candidate;
}

function formatFootnotePreviewLabel(
  anchor: Pick<Element, 'textContent'>,
): string {
  const cleaned = (anchor.textContent ?? '').replace(/[[\]()\s]+/g, ' ').trim();
  if (!cleaned || cleaned.length > 12) {
    return 'Footnote';
  }
  if (/^(?:fn|note|footnote)\b/i.test(cleaned)) {
    return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
  }
  return `Footnote ${cleaned}`;
}

export function resolveFootnotePreview(
  container: ParentNode | null | undefined,
  anchor: HTMLAnchorElement | null | undefined,
  rawFragment: string | null | undefined,
): ResolvedFootnotePreview | null {
  if (!container || !anchor || !rawFragment) return null;
  if (!isFootnoteReferenceAnchor(anchor, rawFragment)) return null;

  const target = findReaderFragmentTarget(container, rawFragment);
  if (!target) return null;

  const noteEl = findFootnoteContainer(container, target, anchor);
  if (!noteEl) return null;

  const clone = noteEl.cloneNode(true) as HTMLElement;
  for (const link of Array.from(clone.querySelectorAll('a'))) {
    const href = link.getAttribute('href')?.trim() ?? '';
    const linkText = (link.textContent ?? '').trim();
    if (isFootnoteBacklinkAnchor(link) || (!href && !linkText)) {
      const parent = link.parentElement;
      link.remove();
      if (
        parent &&
        (parent.tagName.toUpperCase() === 'SUP' ||
          parent.tagName.toUpperCase() === 'SPAN') &&
        !(parent.textContent ?? '').trim() &&
        parent.children.length === 0
      ) {
        parent.remove();
      }
    }
  }

  clone.removeAttribute('id');
  for (const elWithId of Array.from(clone.querySelectorAll('[id]'))) {
    elWithId.removeAttribute('id');
  }

  const text = (clone.textContent ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return null;

  const html = sanitizeHtml(clone.innerHTML).trim();
  if (!html) return null;

  return {
    fragment: rawFragment.trim(),
    targetId: target.getAttribute('id') ?? '',
    label: formatFootnotePreviewLabel(anchor),
    html,
    text,
  };
}

export function computeFootnotePopoverPosition(options: {
  anchorRect: FootnotePopoverRectLike;
  popoverWidth: number;
  popoverHeight: number;
  viewportWidth: number;
  viewportHeight: number;
  margin?: number;
  gap?: number;
  narrowBreakpoint?: number;
  bottomClearance?: number;
}): FootnotePopoverPosition {
  const {
    anchorRect,
    popoverWidth,
    popoverHeight,
    viewportWidth,
    viewportHeight,
    margin = 12,
    gap = 10,
    narrowBreakpoint = 640,
    bottomClearance = 84,
  } = options;

  const safeViewportWidth = Math.max(240, viewportWidth);
  const safeViewportHeight = Math.max(240, viewportHeight);

  if (safeViewportWidth < narrowBreakpoint) {
    const maxWidth = Math.max(200, Math.round(safeViewportWidth - margin * 2));
    const maxHeight = Math.max(
      160,
      Math.min(
        340,
        Math.floor(safeViewportHeight - bottomClearance - margin * 2),
      ),
    );
    return {
      mode: 'docked',
      placement: 'bottom',
      left: margin,
      top: null,
      bottom: Math.max(margin, Math.round(bottomClearance)),
      maxWidth,
      maxHeight,
    };
  }

  const maxWidth = Math.min(
    420,
    Math.max(240, Math.round(safeViewportWidth - margin * 2)),
  );
  const maxHeight = Math.max(
    160,
    Math.min(360, Math.round(safeViewportHeight - margin * 2)),
  );
  const effectiveWidth = Math.min(
    Math.max(200, popoverWidth || maxWidth),
    maxWidth,
  );
  const effectiveHeight = Math.min(
    Math.max(96, popoverHeight || 180),
    maxHeight,
  );

  const spaceBelow = safeViewportHeight - anchorRect.bottom - gap - margin;
  const spaceAbove = anchorRect.top - gap - margin;

  let placement: 'above' | 'below';
  if (spaceBelow >= effectiveHeight) {
    placement = 'below';
  } else if (spaceAbove >= effectiveHeight) {
    placement = 'above';
  } else {
    placement = spaceBelow >= spaceAbove ? 'below' : 'above';
  }

  const rawTop =
    placement === 'below'
      ? anchorRect.bottom + gap
      : anchorRect.top - gap - effectiveHeight;
  const maxTop = Math.max(
    margin,
    safeViewportHeight - margin - effectiveHeight,
  );
  const clampedTop = Math.min(maxTop, Math.max(margin, rawTop));

  const anchorCenterX = anchorRect.left + anchorRect.width / 2;
  const rawLeft = anchorCenterX - effectiveWidth / 2;
  const maxLeft = Math.max(margin, safeViewportWidth - margin - effectiveWidth);
  const clampedLeft = Math.min(maxLeft, Math.max(margin, rawLeft));

  return {
    mode: 'anchored',
    placement,
    left: Math.round(clampedLeft),
    top: Math.round(clampedTop),
    bottom: null,
    maxWidth,
    maxHeight,
  };
}

export type SteppedTargetPosition = {
  id: string;
  top: number;
};

export type ReaderStepShortcutAction =
  'heading-prev' | 'heading-next' | 'highlight-next' | 'highlight-prev';

const STEP_POSITION_TOLERANCE_PX = 8;

export function hasUsableElementRect(
  rect: Pick<DOMRect, 'top' | 'bottom' | 'width' | 'height'>,
): boolean {
  return (
    rect.width > 0 || rect.height > 0 || rect.top !== 0 || rect.bottom !== 0
  );
}

export function getAnchoredHighlightIds(
  documentOrderIds: readonly string[],
  unanchoredIds: readonly string[],
): string[] {
  if (documentOrderIds.length === 0) return [];
  const unanchoredSet = new Set(unanchoredIds);
  const seen = new Set<string>();
  const anchored: string[] = [];
  for (const id of documentOrderIds) {
    if (!id || unanchoredSet.has(id) || seen.has(id)) continue;
    seen.add(id);
    anchored.push(id);
  }
  return anchored;
}

export function resolveSteppedTargetId(options: {
  ids: readonly string[];
  direction: 1 | -1;
  currentId?: string | null;
  positions?: readonly SteppedTargetPosition[] | null;
  referenceTop?: number;
  tolerancePx?: number;
}): string | null {
  const {
    ids,
    direction,
    currentId,
    positions,
    referenceTop = 0,
    tolerancePx = STEP_POSITION_TOLERANCE_PX,
  } = options;
  if (ids.length === 0) return null;

  if (currentId) {
    const currentIndex = ids.indexOf(currentId);
    if (currentIndex !== -1) {
      const nextIndex = currentIndex + direction;
      if (nextIndex < 0 || nextIndex >= ids.length) {
        return null;
      }
      return ids[nextIndex] ?? null;
    }
  }

  if (positions && positions.length > 0) {
    const topById = new Map<string, number>();
    for (const entry of positions) {
      if (entry.id && Number.isFinite(entry.top) && !topById.has(entry.id)) {
        topById.set(entry.id, entry.top);
      }
    }
    if (topById.size > 0) {
      if (direction === 1) {
        for (const id of ids) {
          const top = topById.get(id);
          if (top !== undefined && top > referenceTop + tolerancePx) {
            return id;
          }
        }
        return null;
      }
      for (let i = ids.length - 1; i >= 0; i--) {
        const id = ids[i]!;
        const top = topById.get(id);
        if (top !== undefined && top < referenceTop - tolerancePx) {
          return id;
        }
      }
      return null;
    }
  }

  return direction === 1 ? (ids[0] ?? null) : (ids[ids.length - 1] ?? null);
}

export function resolveHeadingStepTargetId(options: {
  headings: readonly Pick<ReaderHeading, 'id'>[];
  direction: 1 | -1;
  activeHeadingId?: string | null;
  lockedHeadingId?: string | null;
  cachedHeadings?: readonly CachedHeadingEntry[];
  mainEl?: Pick<HTMLElement, 'getBoundingClientRect'> | null;
}): string | null {
  const {
    headings,
    direction,
    activeHeadingId,
    lockedHeadingId,
    cachedHeadings,
    mainEl,
  } = options;
  const ids = headings.map((heading) => heading.id).filter(Boolean);
  if (ids.length === 0) return null;

  if (lockedHeadingId && ids.includes(lockedHeadingId)) {
    return resolveSteppedTargetId({
      ids,
      direction,
      currentId: lockedHeadingId,
    });
  }

  const positions: SteppedTargetPosition[] = [];
  if (cachedHeadings && cachedHeadings.length > 0) {
    for (const entry of cachedHeadings) {
      if (
        !entry.element ||
        typeof entry.element.getBoundingClientRect !== 'function'
      ) {
        continue;
      }
      const rect = entry.element.getBoundingClientRect();
      if (hasUsableElementRect(rect)) {
        positions.push({ id: entry.id, top: rect.top });
      }
    }
  }

  if (positions.length > 0) {
    const mainTop = mainEl?.getBoundingClientRect().top ?? 0;
    const threshold = mainTop + ACTIVE_HEADING_OFFSET_PX;
    const firstPosition = positions[0]!;
    if (firstPosition.top > threshold + STEP_POSITION_TOLERANCE_PX) {
      return resolveSteppedTargetId({
        ids,
        direction,
        currentId: null,
        positions,
        referenceTop: threshold,
      });
    }
    if (activeHeadingId && ids.includes(activeHeadingId)) {
      // Mid-section, "previous" means the start of the section being read.
      const activeTop = positions.find(({ id }) => id === activeHeadingId)?.top;
      if (
        direction === -1 &&
        activeTop !== undefined &&
        activeTop < mainTop - STEP_POSITION_TOLERANCE_PX
      ) {
        return activeHeadingId;
      }
      return resolveSteppedTargetId({
        ids,
        direction,
        currentId: activeHeadingId,
      });
    }
    if (direction === 1) {
      return resolveSteppedTargetId({
        ids,
        direction: 1,
        currentId: null,
        positions,
        referenceTop: threshold,
      });
    }
    // Single-heading or unlocked fallback: jump back to a heading scrolled past the top.
    return resolveSteppedTargetId({
      ids,
      direction: -1,
      currentId: null,
      positions,
      referenceTop: mainTop,
    });
  }

  return resolveSteppedTargetId({
    ids,
    direction,
    currentId: activeHeadingId,
  });
}

export function resolveHighlightStepTargetId(options: {
  documentOrderIds: readonly string[];
  unanchoredIds: readonly string[];
  direction: 1 | -1;
  activeHighlightId?: string | null;
  positions?: readonly SteppedTargetPosition[] | null;
  referenceTop?: number;
  tolerancePx?: number;
}): string | null {
  const anchoredIds = getAnchoredHighlightIds(
    options.documentOrderIds,
    options.unanchoredIds,
  );
  return resolveSteppedTargetId({
    ids: anchoredIds,
    direction: options.direction,
    currentId: options.activeHighlightId,
    positions: options.positions,
    referenceTop: options.referenceTop,
    tolerancePx: options.tolerancePx,
  });
}

export function resolveReaderStepShortcut(
  event: Pick<
    ShortcutKeyEvent,
    | 'key'
    | 'shiftKey'
    | 'altKey'
    | 'ctrlKey'
    | 'metaKey'
    | 'isComposing'
    | 'repeat'
    | 'defaultPrevented'
    | 'target'
  > & { getModifierState?: (key: string) => boolean },
  context: {
    isReaderMode: boolean;
    lightboxOpen: boolean;
    isShowingTranslation?: boolean;
    singleKeyShortcutsEnabled?: boolean;
    doc?: DocumentLike | null;
  },
): ReaderStepShortcutAction | null {
  if (!context.isReaderMode || context.lightboxOpen) {
    return null;
  }

  let candidate: ReaderStepShortcutAction | null = null;
  // Many layouts type braces with AltGr (Ctrl+Alt on Windows) or Option.
  const isTypedBrace =
    (event.key === '{' || event.key === '}') &&
    !event.metaKey &&
    (!event.ctrlKey || Boolean(event.getModifierState?.('AltGraph')));
  if (isTypedBrace) {
    candidate = event.key === '{' ? 'heading-prev' : 'heading-next';
  } else if (
    event.shiftKey &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.altKey
  ) {
    const lowerKey = event.key.toLowerCase();
    if (lowerKey === 'j') {
      candidate = 'highlight-next';
    } else if (lowerKey === 'k') {
      candidate = 'highlight-prev';
    }
  }

  if (!candidate) return null;

  if (
    (candidate === 'highlight-next' || candidate === 'highlight-prev') &&
    context.isShowingTranslation
  ) {
    return null;
  }

  if (
    !canTriggerSingleKeyShortcut(
      // Copy fields by name: KeyboardEvent getters do not survive spreading.
      isTypedBrace
        ? {
            defaultPrevented: event.defaultPrevented,
            repeat: event.repeat,
            isComposing: event.isComposing,
            target: event.target,
          }
        : event,
      {
        allowRepeat: true,
        enabled: context.singleKeyShortcutsEnabled,
        doc: context.doc,
      },
    )
  ) {
    return null;
  }

  return candidate;
}
