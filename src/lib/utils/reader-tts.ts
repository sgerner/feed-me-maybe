import {
  canTriggerSingleKeyShortcut,
  hasShortcutModifiers,
  type DocumentLike,
  type ShortcutKeyEvent,
} from '#lib/utils/keyboard-shortcuts.ts';

export const SPEECH_RATE_STORAGE_KEY = 'feed-me-maybe:speech-rate';
export const MIN_SPEECH_RATE = 0.75;
export const MAX_SPEECH_RATE = 2;
export const DEFAULT_SPEECH_RATE = 1;
export const SPEECH_RATE_STEP = 0.25;
export const MAX_SPEECH_CHUNK_LENGTH = 1800;

export type SpeechPlaybackState = 'idle' | 'speaking' | 'paused';

export type ReaderSpeechBlock = {
  index: number;
  text: string;
  element: HTMLElement | null;
  isTitle: boolean;
};

export type ExtractReaderSpeechOptions = {
  title?: string | null;
  titleElement?: HTMLElement | null;
  fallbackContentRoot?: ParentNode | null;
  fallbackContentRoots?: readonly (ParentNode | null | undefined)[];
  maxChunkLength?: number;
};

export type SpeechHighlightOptions = {
  scroll?: boolean;
  forceScroll?: boolean;
};

export type SpeechUtteranceLike = {
  text: string;
  rate: number;
  lang: string;
  onstart: ((event?: unknown) => void) | null;
  onpause: ((event?: unknown) => void) | null;
  onresume: ((event?: unknown) => void) | null;
  onend: ((event?: unknown) => void) | null;
  onerror: ((event?: { error?: string } | unknown) => void) | null;
};

export type SpeechSynthesisLike = {
  readonly speaking: boolean;
  readonly pending: boolean;
  readonly paused: boolean;
  speak: (utterance: SpeechSynthesisUtterance) => void;
  cancel: () => void;
  pause: () => void;
  resume: () => void;
  addEventListener?: (type: string, listener: () => void) => void;
  removeEventListener?: (type: string, listener: () => void) => void;
  onvoiceschanged?: (() => void) | null;
};

export type SpeechWindowLike = {
  speechSynthesis?: SpeechSynthesisLike;
  SpeechSynthesisUtterance?: new (text: string) => SpeechSynthesisUtterance;
  addEventListener?: (type: string, listener: () => void) => void;
  removeEventListener?: (type: string, listener: () => void) => void;
};

export type SpeechDocumentLike = {
  visibilityState?: DocumentVisibilityState | string;
  addEventListener?: (type: string, listener: () => void) => void;
  removeEventListener?: (type: string, listener: () => void) => void;
};

export type SpeechStorageLike = {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
};

export type ReaderSpeechSnapshot = {
  state: SpeechPlaybackState;
  blocks: ReaderSpeechBlock[];
  currentBlockIndex: number;
  rate: number;
  activeUtterance: SpeechSynthesisUtterance | null;
  sourceId: string | null;
};

export type ReaderSpeechControllerOptions = {
  sourceId?: string;
  win?: SpeechWindowLike | null;
  doc?: SpeechDocumentLike | null;
  storage?: SpeechStorageLike | null;
  UtteranceCtor?: (new (text: string) => SpeechSynthesisUtterance) | null;
  resumeCheckDelayMs?: number;
  listenLifecycle?: boolean;
  coordinateGlobal?: boolean;
  onStateChange?: (snapshot: ReaderSpeechSnapshot) => void;
  onHighlightBlock?: (
    index: number,
    block: ReaderSpeechBlock,
    options: SpeechHighlightOptions,
  ) => void;
  onClearHighlight?: () => void;
  onUnexpectedError?: (errorCode?: string) => void;
};

export type ReaderSpeechController = {
  getSnapshot: () => ReaderSpeechSnapshot;
  subscribe: (listener: (snapshot: ReaderSpeechSnapshot) => void) => () => void;
  isSupported: () => boolean;
  loadStoredRate: () => number;
  start: (input: {
    blocks: ReaderSpeechBlock[];
    initialIndex?: number;
    sourceId?: string;
  }) => boolean;
  speakBlockAt: (
    index: number,
    options?: { forceScroll?: boolean; cancelQueue?: boolean },
  ) => void;
  pause: () => void;
  resume: () => void;
  toggle: (onStart?: () => void) => void;
  stop: (options?: { cancelQueue?: boolean }) => void;
  skipBlock: (delta: number) => void;
  adjustRate: (delta: number) => number;
  setRate: (nextRate: number) => number;
  reconcile: () => void;
  destroy: () => void;
};

export type ScrollViewportLike = {
  scrollTop?: number;
  clientHeight?: number;
  getBoundingClientRect?: () => {
    top: number;
    height: number;
    bottom?: number;
  };
};

export type ReaderSpeechShortcutAction =
  'toggle' | 'stop' | 'rate-down' | 'rate-up' | 'skip-prev' | 'skip-next';

export type ReaderSpeechShortcutContext = {
  isReaderMode: boolean;
  lightboxOpen: boolean;
  speechState: SpeechPlaybackState;
  singleKeyShortcutsEnabled?: boolean;
  doc?: DocumentLike | null;
};

const SKIPPED_TAGS = new Set([
  'audio',
  'button',
  'canvas',
  'embed',
  'hr',
  'iframe',
  'img',
  'input',
  'math',
  'noscript',
  'object',
  'picture',
  'pre',
  'script',
  'select',
  'source',
  'style',
  'svg',
  'table',
  'template',
  'textarea',
  'video',
]);

const BLOCK_TAGS = new Set([
  'article',
  'aside',
  'blockquote',
  'dd',
  'details',
  'div',
  'dl',
  'dt',
  'figcaption',
  'figure',
  'footer',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'header',
  'li',
  'main',
  'nav',
  'ol',
  'p',
  'section',
  'summary',
  'ul',
]);

const FOOTNOTE_BACKLINK_TEXT_RE = /^(?:\u21a9[\ufe0e\ufe0f]?)+$/u;
const FOOTNOTE_BACKLINK_CHAR_RE = /\u21a9[\ufe0e\ufe0f]?/gu;
const FOOTNOTE_BACKREF_HREF_RE = /^#(?:user-content-)?fnref/i;
const NO_SPACE_BEFORE_RE = /^[.,!?;:)\]}»”’—–-]/u;
const NO_SPACE_AFTER_RE = /[([{«“‘—–-]$/u;
const SPEECH_SKIP_IGNORED_SELECTOR = 'pre, table';

type ElementCheckLike = {
  tagName?: unknown;
  closest?: (selector: string) => unknown;
};

export function clampSpeechRate(value: number): number {
  if (!Number.isFinite(value) || value <= 0) {
    return DEFAULT_SPEECH_RATE;
  }
  const clamped = Math.max(MIN_SPEECH_RATE, Math.min(MAX_SPEECH_RATE, value));
  return Number(clamped.toFixed(2));
}

export function parseStoredSpeechRate(raw: string | null | undefined): number {
  if (raw === null || raw === undefined || raw.trim() === '') {
    return DEFAULT_SPEECH_RATE;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return DEFAULT_SPEECH_RATE;
  }
  return clampSpeechRate(parsed);
}

export function formatSpeechRate(rate: number): string {
  const normalized = clampSpeechRate(rate);
  return `${Number(normalized.toFixed(2))}x`;
}

function normalizeSpeechText(value: string): string {
  return value
    .replace(FOOTNOTE_BACKLINK_CHAR_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function isElementNode(node: Node | null | undefined): node is Element {
  return Boolean(node && node.nodeType === 1);
}

function isTextNode(node: Node | null | undefined): node is Text {
  return Boolean(node && node.nodeType === 3);
}

function isFootnoteBacklink(el: Element): boolean {
  if (el.tagName.toLowerCase() !== 'a') return false;
  if (
    el.hasAttribute('data-footnote-backref') ||
    el.getAttribute('role') === 'doc-backlink'
  ) {
    return true;
  }
  const href = el.getAttribute('href')?.trim() ?? '';
  const rawText = (el.textContent ?? '').replace(/\s+/g, '').trim();
  if (rawText && FOOTNOTE_BACKLINK_TEXT_RE.test(rawText)) {
    return true;
  }
  if (
    href &&
    FOOTNOTE_BACKREF_HREF_RE.test(href) &&
    (!rawText || FOOTNOTE_BACKLINK_TEXT_RE.test(rawText))
  ) {
    return true;
  }
  return false;
}

function isSkippedElement(el: Element): boolean {
  const tag = el.tagName.toLowerCase();
  if (SKIPPED_TAGS.has(tag)) return true;
  if (el.hasAttribute('hidden') || el.hasAttribute('data-tts-ignore')) {
    return true;
  }
  if (el.getAttribute('aria-hidden') === 'true') {
    return true;
  }
  if (isFootnoteBacklink(el)) {
    return true;
  }
  return false;
}

type InlinePiece = {
  text: string;
  isElement: boolean;
  isBreak?: boolean;
};

function joinInlinePieces(pieces: readonly InlinePiece[]): string {
  let out = '';
  let prevWasElement = false;

  for (const piece of pieces) {
    if (piece.isBreak) {
      if (out && !/\s$/u.test(out)) {
        out += ' ';
      }
      prevWasElement = false;
      continue;
    }

    const text = piece.text.replace(FOOTNOTE_BACKLINK_CHAR_RE, ' ');
    if (!text.trim()) {
      if (text.length > 0 && out && !/\s$/u.test(out)) {
        out += ' ';
      }
      continue;
    }

    if (!out) {
      out = text;
      prevWasElement = piece.isElement;
      continue;
    }

    const hasBoundarySpace = /\s$/u.test(out) || /^\s/u.test(text);
    const shouldInsertSpace =
      !hasBoundarySpace &&
      prevWasElement &&
      piece.isElement &&
      !NO_SPACE_AFTER_RE.test(out) &&
      !NO_SPACE_BEFORE_RE.test(text);

    out += shouldInsertSpace ? ` ${text}` : text;
    prevWasElement = piece.isElement;
  }

  return normalizeSpeechText(out);
}

function extractInlineElementText(el: Element): string {
  if (isSkippedElement(el)) return '';
  const tag = el.tagName.toLowerCase();
  if (tag === 'br') return ' ';

  const pieces: InlinePiece[] = [];
  for (const child of Array.from(el.childNodes)) {
    if (isTextNode(child)) {
      const value = child.nodeValue ?? '';
      if (value) {
        pieces.push({ text: value, isElement: false });
      }
    } else if (isElementNode(child)) {
      if (isSkippedElement(child)) continue;
      const childTag = child.tagName.toLowerCase();
      if (childTag === 'br') {
        pieces.push({ text: ' ', isElement: false, isBreak: true });
        continue;
      }
      const nested = extractInlineElementText(child);
      if (nested) {
        pieces.push({
          text: BLOCK_TAGS.has(childTag) ? ` ${nested} ` : nested,
          isElement: true,
        });
      }
    }
  }

  return joinInlinePieces(pieces);
}

function extractInlineRunText(nodes: readonly ChildNode[]): string {
  const pieces: InlinePiece[] = [];
  for (const node of nodes) {
    if (isTextNode(node)) {
      const value = node.nodeValue ?? '';
      if (value) {
        pieces.push({ text: value, isElement: false });
      }
    } else if (isElementNode(node)) {
      if (isSkippedElement(node)) continue;
      if (node.tagName.toLowerCase() === 'br') {
        pieces.push({ text: ' ', isElement: false, isBreak: true });
        continue;
      }
      const text = extractInlineElementText(node);
      if (text) {
        pieces.push({ text, isElement: true });
      }
    }
  }
  return joinInlinePieces(pieces);
}

function segmentSentences(text: string): string[] {
  if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
    const segmenter = new Intl.Segmenter(undefined, {
      granularity: 'sentence',
    });
    const segments: string[] = [];
    for (const part of segmenter.segment(text)) {
      const trimmed = part.segment.trim();
      if (trimmed) {
        segments.push(trimmed);
      }
    }
    if (segments.length > 0) {
      return segments;
    }
  }

  const matches = text.match(/[^.!?。！？]+(?:[.!?。！？]+['"”’)\]]*)?\s*/gu);
  if (!matches) return [text];
  return matches.map((entry) => entry.trim()).filter(Boolean);
}

function splitLongSegmentByWords(segment: string, hardLimit: number): string[] {
  const chunks: string[] = [];
  const clauses = segment
    .split(/(?<=[,;:])\s+|(?:\s+[—–-]\s+)/u)
    .map((part) => part.trim())
    .filter(Boolean);

  const units = clauses.length > 1 ? clauses : [segment];
  let current = '';

  const pushWords = (piece: string) => {
    const words = piece.split(/\s+/u).filter(Boolean);
    for (const word of words) {
      if (word.length > hardLimit) {
        if (current) {
          chunks.push(current);
          current = '';
        }
        for (let offset = 0; offset < word.length; offset += hardLimit) {
          chunks.push(word.slice(offset, offset + hardLimit));
        }
        continue;
      }

      const candidate = current ? `${current} ${word}` : word;
      if (candidate.length <= hardLimit) {
        current = candidate;
      } else {
        if (current) chunks.push(current);
        current = word;
      }
    }
  };

  for (const unit of units) {
    if (unit.length > hardLimit) {
      pushWords(unit);
      continue;
    }
    const candidate = current ? `${current} ${unit}` : unit;
    if (candidate.length <= hardLimit) {
      current = candidate;
    } else {
      if (current) chunks.push(current);
      current = unit;
    }
  }

  if (current) {
    chunks.push(current);
  }

  return chunks;
}

/**
 * Splits normalized prose on sentence boundaries so each utterance stays strictly
 * under `maxLength` characters (default 1,800; well under the 32,767-char Web Speech cap).
 */
export function splitTextIntoSpeechChunks(
  rawText: string,
  maxLength = MAX_SPEECH_CHUNK_LENGTH,
): string[] {
  const normalized = normalizeSpeechText(rawText);
  if (!normalized) return [];

  const hardLimit = maxLength > 1 ? maxLength - 1 : 1;
  if (normalized.length <= hardLimit) {
    return [normalized];
  }

  const sentences = segmentSentences(normalized);
  const chunks: string[] = [];
  let current = '';

  for (const sentence of sentences) {
    if (sentence.length > hardLimit) {
      if (current) {
        chunks.push(current);
        current = '';
      }
      chunks.push(...splitLongSegmentByWords(sentence, hardLimit));
      continue;
    }

    const candidate = current ? `${current} ${sentence}` : sentence;
    if (candidate.length <= hardLimit) {
      current = candidate;
    } else {
      if (current) {
        chunks.push(current);
      }
      current = sentence;
    }
  }

  if (current) {
    chunks.push(current);
  }

  return chunks;
}

export function extractReaderSpeechBlocks(
  contentRoot: ParentNode | null | undefined,
  options: ExtractReaderSpeechOptions = {},
): ReaderSpeechBlock[] {
  const maxChunkLength = options.maxChunkLength ?? MAX_SPEECH_CHUNK_LENGTH;
  const blocks: ReaderSpeechBlock[] = [];

  const pushChunks = (
    rawText: string,
    element: HTMLElement | null,
    isTitle: boolean,
  ) => {
    const chunks = splitTextIntoSpeechChunks(rawText, maxChunkLength);
    for (const chunk of chunks) {
      blocks.push({
        index: blocks.length,
        text: chunk,
        element,
        isTitle,
      });
    }
  };

  const normalizedTitle = options.title
    ? normalizeSpeechText(options.title)
    : '';
  if (normalizedTitle) {
    pushChunks(normalizedTitle, options.titleElement ?? null, true);
  }

  const walkRoot = (rootNode: ParentNode) => {
    const walkContainer = (
      parent: ParentNode,
      fallbackElement: HTMLElement | null,
    ) => {
      let inlineRun: ChildNode[] = [];

      const flushInlineRun = () => {
        if (inlineRun.length === 0) return;
        const runNodes = inlineRun;
        inlineRun = [];
        const text = extractInlineRunText(runNodes);
        if (!text) return;

        let targetEl = fallbackElement;
        if (!targetEl || targetEl === (rootNode as unknown)) {
          const firstElement = runNodes.find((n): n is Element =>
            isElementNode(n),
          );
          if (firstElement) {
            targetEl = firstElement as HTMLElement;
          }
        }
        pushChunks(text, targetEl, false);
      };

      for (const child of Array.from(parent.childNodes)) {
        if (isElementNode(child)) {
          if (isSkippedElement(child)) {
            const skippedTag = child.tagName.toLowerCase();
            if (
              skippedTag === 'pre' ||
              skippedTag === 'table' ||
              skippedTag === 'hr' ||
              BLOCK_TAGS.has(skippedTag)
            ) {
              flushInlineRun();
            }
            continue;
          }

          const tag = child.tagName.toLowerCase();
          if (BLOCK_TAGS.has(tag)) {
            flushInlineRun();
            walkContainer(child, child as HTMLElement);
            continue;
          }
        }

        inlineRun.push(child);
      }

      flushInlineRun();
    };

    walkContainer(
      rootNode,
      isElementNode(rootNode as unknown as Node)
        ? (rootNode as unknown as HTMLElement)
        : null,
    );
  };

  if (contentRoot) {
    walkRoot(contentRoot);
  }

  if (!blocks.some((block) => !block.isTitle)) {
    const fallbackRoots = [
      options.fallbackContentRoot,
      ...(options.fallbackContentRoots ?? []),
    ];
    for (const fallbackRoot of fallbackRoots) {
      if (!fallbackRoot) continue;
      walkRoot(fallbackRoot);
      if (blocks.some((block) => !block.isTitle)) {
        break;
      }
    }
  }

  return blocks;
}

/**
 * Selects the starting block index for speech playback based on `#main-content`.
 * Starts at index 0 (including `article.title`) when `#main-content` is unscrolled at
 * the top, and selects the first visible block spanning or immediately below the
 * viewport vertical center when scrolled partway through the article.
 */
export function findInitialSpeechBlockIndex(
  blocks: readonly Pick<ReaderSpeechBlock, 'element'>[],
  scrollContainer?: ScrollViewportLike | null,
): number {
  if (blocks.length === 0) return 0;
  if (
    !scrollContainer ||
    typeof scrollContainer.getBoundingClientRect !== 'function'
  ) {
    return 0;
  }

  const containerRect = scrollContainer.getBoundingClientRect();
  const viewportTop = containerRect.top;
  const viewportHeight =
    containerRect.height || scrollContainer.clientHeight || 0;
  if (viewportHeight <= 0) {
    return 0;
  }
  const viewportBottom = containerRect.bottom ?? viewportTop + viewportHeight;
  const centerY = viewportTop + viewportHeight / 2;

  const seenElements = new Set<HTMLElement>();
  const candidates: Array<{
    index: number;
    top: number;
    bottom: number;
  }> = [];

  for (let index = 0; index < blocks.length; index++) {
    const el = blocks[index]?.element;
    if (
      !el ||
      seenElements.has(el) ||
      typeof el.getBoundingClientRect !== 'function'
    ) {
      continue;
    }
    seenElements.add(el);
    const rect = el.getBoundingClientRect();
    if (rect.height <= 0 && rect.width <= 0) {
      continue;
    }
    candidates.push({
      index,
      top: rect.top,
      bottom: rect.bottom,
    });
  }

  if (candidates.length === 0) {
    return 0;
  }

  const scrollTop = scrollContainer.scrollTop;
  if (
    typeof scrollTop === 'number' &&
    scrollTop <= 24 &&
    candidates[0].top >= viewportTop - 8
  ) {
    return 0;
  }

  const visible = candidates.filter(
    (item) => item.bottom > viewportTop && item.top < viewportBottom,
  );
  if (visible.length === 0) {
    return 0;
  }

  const centeredOrBelow = visible.find((item) => item.bottom >= centerY);
  if (centeredOrBelow) {
    return centeredOrBelow.index;
  }

  return visible[visible.length - 1].index;
}

export function isSpeechSkipIgnoredTarget(target: unknown): boolean {
  if (!target || typeof target !== 'object') return false;
  const node = target as ElementCheckLike;

  if (typeof node.tagName === 'string') {
    const tag = node.tagName.toLowerCase();
    if (tag === 'pre' || tag === 'table') {
      return true;
    }
  }

  if (
    typeof node.closest === 'function' &&
    Boolean(node.closest(SPEECH_SKIP_IGNORED_SELECTOR))
  ) {
    return true;
  }

  return false;
}

export function resolveReaderSpeechShortcut(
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
  >,
  context: ReaderSpeechShortcutContext,
): ReaderSpeechShortcutAction | null {
  if (!context.isReaderMode || context.lightboxOpen) {
    return null;
  }

  if (hasShortcutModifiers(event)) {
    return null;
  }

  const doc =
    context.doc !== undefined
      ? context.doc
      : typeof document !== 'undefined'
        ? document
        : null;

  if (
    !canTriggerSingleKeyShortcut(event, {
      enabled: context.singleKeyShortcutsEnabled,
      doc,
    })
  ) {
    return null;
  }

  if (event.key === 'p' && !event.shiftKey) {
    return 'toggle';
  }

  if ((event.key === 'P' || event.key === 'p') && event.shiftKey) {
    return context.speechState !== 'idle' ? 'stop' : null;
  }

  if (event.key === ',' && !event.shiftKey) {
    return 'rate-down';
  }

  if (event.key === '.' && !event.shiftKey) {
    return 'rate-up';
  }

  if (
    (event.key === 'ArrowLeft' || event.key === 'ArrowRight') &&
    !event.shiftKey
  ) {
    if (context.speechState === 'idle') {
      return null;
    }
    if (
      isSpeechSkipIgnoredTarget(event.target) ||
      isSpeechSkipIgnoredTarget(doc?.activeElement)
    ) {
      return null;
    }
    return event.key === 'ArrowLeft' ? 'skip-prev' : 'skip-next';
  }

  return null;
}

const IDLE_SPEECH_SNAPSHOT: ReaderSpeechSnapshot = {
  state: 'idle',
  blocks: [],
  currentBlockIndex: 0,
  rate: DEFAULT_SPEECH_RATE,
  activeUtterance: null,
  sourceId: null,
};

let retainedSpeechUtterance: SpeechSynthesisUtterance | null = null;
let activeGlobalController: ReaderSpeechController | null = null;
let sharedSpeechSnapshot: ReaderSpeechSnapshot = { ...IDLE_SPEECH_SNAPSHOT };
const sharedSpeechListeners = new Set<
  (snapshot: ReaderSpeechSnapshot) => void
>();

function notifySharedSpeech(snapshot: ReaderSpeechSnapshot): void {
  sharedSpeechSnapshot = snapshot;
  for (const listener of sharedSpeechListeners) {
    listener(snapshot);
  }
}

export function getActiveSpeechUtterance(): SpeechSynthesisUtterance | null {
  return retainedSpeechUtterance;
}

export function getReaderSpeechSnapshot(): ReaderSpeechSnapshot {
  return sharedSpeechSnapshot;
}

export function subscribeReaderSpeech(
  listener: (snapshot: ReaderSpeechSnapshot) => void,
): () => void {
  sharedSpeechListeners.add(listener);
  listener(sharedSpeechSnapshot);
  return () => {
    sharedSpeechListeners.delete(listener);
  };
}

export function createReaderSpeechController(
  options: ReaderSpeechControllerOptions = {},
): ReaderSpeechController {
  const coordinateGlobal = options.coordinateGlobal !== false;
  const resumeCheckDelayMs = options.resumeCheckDelayMs ?? 150;

  let state: SpeechPlaybackState = 'idle';
  let blocks: ReaderSpeechBlock[] = [];
  let currentBlockIndex = 0;
  let rate = DEFAULT_SPEECH_RATE;
  let activeUtterance: SpeechSynthesisUtterance | null = null;
  let activeHighlightedEl: HTMLElement | null = null;
  let sourceId: string | null = options.sourceId ?? null;
  let sessionToken = 0;
  let resumeCheckTimer: ReturnType<typeof setTimeout> | null = null;
  let needsRestartOnResume = false;
  const listeners = new Set<(snapshot: ReaderSpeechSnapshot) => void>();

  const resolveWin = (): SpeechWindowLike | null => {
    if (options.win !== undefined) return options.win;
    return typeof window !== 'undefined'
      ? (window as unknown as SpeechWindowLike)
      : null;
  };

  const resolveDoc = (): SpeechDocumentLike | null => {
    if (options.doc !== undefined) return options.doc;
    return typeof document !== 'undefined' ? document : null;
  };

  const resolveStorage = (): SpeechStorageLike | null => {
    if (options.storage !== undefined) return options.storage;
    try {
      return typeof localStorage !== 'undefined' ? localStorage : null;
    } catch {
      return null;
    }
  };

  const resolveUtteranceCtor = ():
    (new (text: string) => SpeechSynthesisUtterance) | null => {
    if (options.UtteranceCtor !== undefined) return options.UtteranceCtor;
    const win = resolveWin();
    if (win?.SpeechSynthesisUtterance) return win.SpeechSynthesisUtterance;
    return typeof SpeechSynthesisUtterance !== 'undefined'
      ? SpeechSynthesisUtterance
      : null;
  };

  const getSynth = (): SpeechSynthesisLike | null => {
    const win = resolveWin();
    if (!win || !('speechSynthesis' in win) || !win.speechSynthesis) {
      return null;
    }
    return win.speechSynthesis;
  };

  const isSupported = (): boolean =>
    Boolean(getSynth() && resolveUtteranceCtor());

  const clearResumeTimer = (): void => {
    if (resumeCheckTimer !== null) {
      clearTimeout(resumeCheckTimer);
      resumeCheckTimer = null;
    }
  };

  const getSnapshot = (): ReaderSpeechSnapshot => ({
    state,
    blocks,
    currentBlockIndex,
    rate,
    activeUtterance,
    sourceId,
  });

  const emit = (): void => {
    const snapshot = getSnapshot();
    options.onStateChange?.(snapshot);
    for (const listener of listeners) {
      listener(snapshot);
    }
    if (
      coordinateGlobal &&
      (activeGlobalController === controller ||
        snapshot.state !== 'idle' ||
        activeGlobalController === null)
    ) {
      if (snapshot.state !== 'idle') {
        activeGlobalController = controller;
      } else if (activeGlobalController === controller) {
        activeGlobalController = null;
      }
      notifySharedSpeech(
        snapshot.state === 'idle' && activeGlobalController === null
          ? { ...IDLE_SPEECH_SNAPSHOT, rate: snapshot.rate }
          : snapshot,
      );
    }
  };

  const setRetainedUtterance = (
    next: SpeechSynthesisUtterance | null,
  ): void => {
    const prev = activeUtterance;
    activeUtterance = next;
    if (next !== null) {
      retainedSpeechUtterance = next;
    } else if (
      retainedSpeechUtterance === prev ||
      activeGlobalController === controller ||
      activeGlobalController === null
    ) {
      retainedSpeechUtterance = null;
    }
  };

  const stop = (stopOptions: { cancelQueue?: boolean } = {}): void => {
    const wasActive =
      state !== 'idle' || activeUtterance !== null || blocks.length > 0;
    sessionToken += 1;
    clearResumeTimer();
    needsRestartOnResume = false;

    if (stopOptions.cancelQueue !== false && wasActive) {
      const synth = getSynth();
      if (synth) {
        try {
          synth.cancel();
        } catch {
          // Ignore browser synthesis teardown errors.
        }
      }
    }

    setRetainedUtterance(null);
    activeHighlightedEl = null;
    state = 'idle';
    blocks = [];
    currentBlockIndex = 0;
    options.onClearHighlight?.();
    emit();
  };

  const speakBlockAt = (
    index: number,
    speakOptions: { forceScroll?: boolean; cancelQueue?: boolean } = {},
  ): void => {
    const synth = getSynth();
    const UtteranceClass = resolveUtteranceCtor();
    if (!synth || !UtteranceClass) {
      stop({ cancelQueue: false });
      return;
    }
    if (index < 0 || index >= blocks.length) {
      stop({ cancelQueue: false });
      return;
    }

    clearResumeTimer();
    const token = ++sessionToken;
    needsRestartOnResume = false;

    if (speakOptions.cancelQueue) {
      try {
        synth.cancel();
      } catch {
        // Ignore browser synthesis teardown errors.
      }
    }

    const previousEl = activeHighlightedEl;
    const block = blocks[index];
    currentBlockIndex = index;
    state = 'speaking';

    const shouldScroll =
      Boolean(speakOptions.forceScroll) || block.element !== previousEl;
    activeHighlightedEl = block.element;
    options.onHighlightBlock?.(index, block, {
      scroll: shouldScroll,
      forceScroll: Boolean(speakOptions.forceScroll),
    });

    const utterance = new UtteranceClass(block.text);
    utterance.rate = rate;
    const langAttr = block.element?.closest?.('[lang]')?.getAttribute?.('lang');
    if (langAttr) {
      utterance.lang = langAttr;
    }

    setRetainedUtterance(utterance);

    utterance.onstart = () => {
      if (token !== sessionToken) return;
      needsRestartOnResume = false;
      if (state !== 'speaking') {
        state = 'speaking';
        emit();
      }
    };

    utterance.onpause = () => {
      if (token !== sessionToken) return;
      if (state === 'speaking') {
        state = 'paused';
        emit();
      }
    };

    utterance.onresume = () => {
      if (token !== sessionToken) return;
      if (state === 'paused') {
        needsRestartOnResume = false;
        state = 'speaking';
        emit();
      }
    };

    utterance.onend = () => {
      if (token !== sessionToken) return;
      const nextIndex = index + 1;
      if (nextIndex < blocks.length) {
        speakBlockAt(nextIndex, { cancelQueue: false });
      } else {
        stop({ cancelQueue: false });
      }
    };

    utterance.onerror = (event: unknown) => {
      if (token !== sessionToken) return;
      const errorCode = (
        event as { error?: string } | SpeechSynthesisErrorEvent | undefined
      )?.error;
      if (errorCode === 'canceled' || errorCode === 'interrupted') {
        sessionToken += 1;
        clearResumeTimer();
        needsRestartOnResume = true;
        state = 'paused';
        emit();
        return;
      }
      stop();
      options.onUnexpectedError?.(errorCode);
    };

    emit();
    synth.speak(utterance);
  };

  const loadStoredRate = (): number => {
    const storage = resolveStorage();
    if (!storage) return rate;
    try {
      rate = parseStoredSpeechRate(storage.getItem(SPEECH_RATE_STORAGE_KEY));
    } catch {
      // Reader controls remain useful when storage is unavailable.
    }
    emit();
    return rate;
  };

  const start = (input: {
    blocks: ReaderSpeechBlock[];
    initialIndex?: number;
    sourceId?: string;
  }): boolean => {
    const synth = getSynth();
    if (!synth || !resolveUtteranceCtor() || input.blocks.length === 0) {
      return false;
    }

    if (
      coordinateGlobal &&
      activeGlobalController &&
      activeGlobalController !== controller
    ) {
      activeGlobalController.stop({ cancelQueue: true });
    }

    if (input.sourceId !== undefined) {
      sourceId = input.sourceId;
    }

    const shouldCancelQueue =
      state !== 'idle' ||
      Boolean(synth.speaking || synth.pending || synth.paused);

    blocks = [...input.blocks];
    const startIndex = Math.max(
      0,
      Math.min(blocks.length - 1, input.initialIndex ?? 0),
    );
    if (coordinateGlobal) {
      activeGlobalController = controller;
    }
    speakBlockAt(startIndex, { cancelQueue: shouldCancelQueue });
    return true;
  };

  const pause = (): void => {
    if (state !== 'speaking') return;
    clearResumeTimer();
    state = 'paused';
    emit();
    const synth = getSynth();
    if (synth) {
      try {
        synth.pause();
      } catch {
        needsRestartOnResume = true;
      }
    }
  };

  const resume = (): void => {
    if (state !== 'paused') return;
    const synth = getSynth();
    if (!synth || !resolveUtteranceCtor() || blocks.length === 0) {
      stop({ cancelQueue: false });
      return;
    }

    if (
      needsRestartOnResume ||
      (!synth.paused && !synth.speaking && !synth.pending)
    ) {
      const shouldCancel = Boolean(
        synth.speaking || synth.pending || synth.paused,
      );
      speakBlockAt(currentBlockIndex, { cancelQueue: shouldCancel });
      return;
    }

    try {
      synth.resume();
      state = 'speaking';
      emit();
    } catch {
      speakBlockAt(currentBlockIndex, { cancelQueue: true });
      return;
    }

    clearResumeTimer();
    const expectedToken = sessionToken;
    resumeCheckTimer = setTimeout(() => {
      resumeCheckTimer = null;
      if (expectedToken !== sessionToken || state !== 'speaking') {
        return;
      }
      if (synth.paused || (!synth.speaking && !synth.pending)) {
        speakBlockAt(currentBlockIndex, {
          cancelQueue: Boolean(synth.paused || synth.speaking || synth.pending),
        });
      }
    }, resumeCheckDelayMs);
  };

  const toggle = (onStart?: () => void): void => {
    if (state === 'idle') {
      onStart?.();
    } else if (state === 'speaking') {
      pause();
    } else {
      resume();
    }
  };

  const skipBlock = (delta: number): void => {
    if (state === 'idle' || blocks.length === 0) return;
    const targetIndex = Math.max(
      0,
      Math.min(blocks.length - 1, currentBlockIndex + delta),
    );
    if (state === 'speaking') {
      speakBlockAt(targetIndex, { cancelQueue: true });
    } else {
      clearResumeTimer();
      sessionToken += 1;
      needsRestartOnResume = true;
      const synth = getSynth();
      if (synth) {
        try {
          synth.cancel();
        } catch {
          // Ignore browser synthesis teardown errors.
        }
      }
      const block = blocks[targetIndex];
      currentBlockIndex = targetIndex;
      activeHighlightedEl = block.element;
      options.onHighlightBlock?.(targetIndex, block, {
        scroll: true,
        forceScroll: false,
      });
      emit();
    }
  };

  const setRate = (nextRate: number): number => {
    const clamped = clampSpeechRate(nextRate);
    const changed = clamped !== rate;
    rate = clamped;
    const storage = resolveStorage();
    if (storage) {
      try {
        storage.setItem(SPEECH_RATE_STORAGE_KEY, String(clamped));
      } catch {
        // Reader controls remain useful when storage is unavailable.
      }
    }

    if (!changed || state === 'idle' || blocks.length === 0) {
      emit();
      return clamped;
    }

    if (state === 'speaking') {
      speakBlockAt(currentBlockIndex, {
        forceScroll: false,
        cancelQueue: true,
      });
    } else if (state === 'paused') {
      clearResumeTimer();
      sessionToken += 1;
      needsRestartOnResume = true;
      const synth = getSynth();
      if (synth) {
        try {
          synth.cancel();
        } catch {
          // Ignore browser synthesis teardown errors.
        }
      }
      emit();
    }
    return clamped;
  };

  const adjustRate = (delta: number): number => setRate(rate + delta);

  const reconcile = (): void => {
    if (state !== 'speaking') return;
    const synth = getSynth();
    if (!synth || !resolveUtteranceCtor()) {
      stop({ cancelQueue: false });
      return;
    }
    if (synth.paused) {
      clearResumeTimer();
      state = 'paused';
      emit();
      return;
    }
    if (!synth.speaking && !synth.pending) {
      sessionToken += 1;
      clearResumeTimer();
      needsRestartOnResume = true;
      state = 'paused';
      emit();
    }
  };

  let removeLifecycleListeners: (() => void) | null = null;
  if (options.listenLifecycle !== false) {
    const doc = resolveDoc();
    const synth = getSynth();
    const win = resolveWin();
    const handleReconcile = () => reconcile();
    let attachedVoicesProp = false;

    doc?.addEventListener?.('visibilitychange', handleReconcile);
    win?.addEventListener?.('pageshow', handleReconcile);
    if (synth && typeof synth.addEventListener === 'function') {
      synth.addEventListener('voiceschanged', handleReconcile);
    } else if (synth && 'onvoiceschanged' in synth && !synth.onvoiceschanged) {
      synth.onvoiceschanged = handleReconcile;
      attachedVoicesProp = true;
    }

    removeLifecycleListeners = () => {
      doc?.removeEventListener?.('visibilitychange', handleReconcile);
      win?.removeEventListener?.('pageshow', handleReconcile);
      if (synth && typeof synth.removeEventListener === 'function') {
        synth.removeEventListener('voiceschanged', handleReconcile);
      } else if (
        synth &&
        attachedVoicesProp &&
        synth.onvoiceschanged === handleReconcile
      ) {
        synth.onvoiceschanged = null;
      }
    };
  }

  const subscribe = (
    listener: (snapshot: ReaderSpeechSnapshot) => void,
  ): (() => void) => {
    listeners.add(listener);
    listener(getSnapshot());
    return () => {
      listeners.delete(listener);
    };
  };

  const destroy = (): void => {
    removeLifecycleListeners?.();
    removeLifecycleListeners = null;
    stop();
    listeners.clear();
  };

  const controller: ReaderSpeechController = {
    getSnapshot,
    subscribe,
    isSupported,
    loadStoredRate,
    start,
    speakBlockAt,
    pause,
    resume,
    toggle,
    stop,
    skipBlock,
    adjustRate,
    setRate,
    reconcile,
    destroy,
  };

  return controller;
}
