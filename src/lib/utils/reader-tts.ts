import {
  canTriggerSingleKeyShortcut,
  hasShortcutModifiers,
  type DocumentLike,
  type ShortcutKeyEvent,
} from '#lib/utils/keyboard-shortcuts.ts';
import {
  claimMediaSession,
  releaseMediaSession,
  setMediaSessionActionSafely,
} from '#lib/utils/media-session.ts';

export const SPEECH_RATE_STORAGE_KEY = 'feed-me-maybe:speech-rate';
export const SPEECH_VOICE_STORAGE_KEY = 'feed-me-maybe:speech-voice';
export const SPEECH_AUTO_ADVANCE_STORAGE_KEY =
  'feed-me-maybe:speech-auto-advance';
export const SPEECH_PREFERENCES_CHANGED_EVENT =
  'feed-me-maybe:speech-preferences-changed';
export const MIN_SPEECH_RATE = 0.75;
export const MAX_SPEECH_RATE = 2;
export const DEFAULT_SPEECH_RATE = 1;
export const DEFAULT_SPEECH_AUTO_ADVANCE = false;
export const SPEECH_RATE_STEP = 0.25;
export const MAX_SPEECH_CHUNK_LENGTH = 1800;
export const READER_SPEECH_DESCRIPTION_ID = 'reader-tts-active-block-state';

export type SpeechPlaybackState = 'idle' | 'speaking' | 'paused';

export type SpeechVoiceLike = {
  voiceURI: string;
  name: string;
  lang: string;
  localService?: boolean;
  default?: boolean;
};

export type SpeechVoiceGroup<TVoice extends SpeechVoiceLike = SpeechVoiceLike> =
  {
    lang: string;
    label: string;
    voices: TVoice[];
  };

export type ResolveSpeechVoiceOptions = {
  preferredVoiceURI?: string | null;
  blockLang?: string | null;
  articleLang?: string | null;
  documentLang?: string | null;
  navigatorLang?: string | null;
};

export type ReaderMediaSessionMetadataInput = {
  title?: string | null;
  author?: string | null;
  feedTitle?: string | null;
  artworkUrl?: string | null;
  baseOrigin?: string | null;
};

export type ReaderMediaSessionHandlers = {
  onPlay?: (() => void) | null;
  onPause?: (() => void) | null;
  onStop?: (() => void) | null;
  onSeekBackward?: (() => void) | null;
  onSeekForward?: (() => void) | null;
  onPreviousTrack?: (() => void) | null;
  onNextTrack?: (() => void) | null;
};

export type ReaderSpeechBlock = {
  index: number;
  text: string;
  element: HTMLElement | null;
  isTitle: boolean;
};

export type ExtractReaderSpeechOptions = {
  title?: string | null;
  titleElement?: HTMLElement | null;
  maxChunkLength?: number;
  targetChunkLength?: number;
};

export type ScrollViewportLike = {
  scrollTop?: number;
  scrollHeight?: number;
  clientHeight?: number;
  getBoundingClientRect?: () => {
    top: number;
    height: number;
    bottom?: number;
  };
};

export type InitialSpeechBlockOptions = {
  completed?: boolean;
  readingProgress?: number;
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

export const FOOTNOTE_BACKLINK_TEXT_RE = /^(?:\u21a9[\ufe0e\ufe0f]?)+$/u;
const FOOTNOTE_BACKLINK_CHAR_RE = /\u21a9[\ufe0e\ufe0f]?/gu;
export const FOOTNOTE_BACKREF_HREF_RE = /^#(?:user-content-)?fnref/i;
const NO_SPACE_BEFORE_RE = /^[.,!?;:)\]}»”’—–-]/u;
const NO_SPACE_AFTER_RE = /[([{«“‘—–-]$/u;
const SPEECH_SKIP_IGNORED_SELECTOR =
  'pre, table, [role="tab"], [role="tablist"]';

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

export function parseStoredSpeechVoice(raw: string | null | undefined): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512) return '';
  return trimmed;
}

export function parseStoredSpeechAutoAdvance(
  raw: string | null | undefined,
): boolean {
  if (typeof raw !== 'string') return DEFAULT_SPEECH_AUTO_ADVANCE;
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1') return true;
  if (normalized === 'false' || normalized === '0') return false;
  return DEFAULT_SPEECH_AUTO_ADVANCE;
}

function dispatchSpeechPreferencesChanged(): void {
  if (
    typeof window === 'undefined' ||
    typeof window.dispatchEvent !== 'function' ||
    typeof CustomEvent === 'undefined'
  ) {
    return;
  }
  try {
    window.dispatchEvent(new CustomEvent(SPEECH_PREFERENCES_CHANGED_EVENT));
  } catch {
    // Ignore restricted event environments.
  }
}

export function readStoredSpeechRate(): number {
  if (typeof localStorage === 'undefined') return DEFAULT_SPEECH_RATE;
  try {
    return parseStoredSpeechRate(localStorage.getItem(SPEECH_RATE_STORAGE_KEY));
  } catch {
    return DEFAULT_SPEECH_RATE;
  }
}

export function writeStoredSpeechRate(rate: number): number {
  const normalized = clampSpeechRate(rate);
  if (typeof localStorage !== 'undefined') {
    try {
      localStorage.setItem(SPEECH_RATE_STORAGE_KEY, String(normalized));
      dispatchSpeechPreferencesChanged();
    } catch {
      // Storage may be unavailable in private/sandboxed contexts.
    }
  }
  return normalized;
}

export function readStoredSpeechVoice(): string {
  if (typeof localStorage === 'undefined') return '';
  try {
    return parseStoredSpeechVoice(
      localStorage.getItem(SPEECH_VOICE_STORAGE_KEY),
    );
  } catch {
    return '';
  }
}

export function writeStoredSpeechVoice(
  voiceURI: string | null | undefined,
): string {
  const normalized = parseStoredSpeechVoice(voiceURI);
  if (typeof localStorage !== 'undefined') {
    try {
      if (normalized) {
        localStorage.setItem(SPEECH_VOICE_STORAGE_KEY, normalized);
      } else {
        localStorage.removeItem(SPEECH_VOICE_STORAGE_KEY);
      }
      dispatchSpeechPreferencesChanged();
    } catch {
      // Storage may be unavailable in private/sandboxed contexts.
    }
  }
  return normalized;
}

export function readStoredSpeechAutoAdvance(): boolean {
  if (typeof localStorage === 'undefined') return DEFAULT_SPEECH_AUTO_ADVANCE;
  try {
    return parseStoredSpeechAutoAdvance(
      localStorage.getItem(SPEECH_AUTO_ADVANCE_STORAGE_KEY),
    );
  } catch {
    return DEFAULT_SPEECH_AUTO_ADVANCE;
  }
}

export function writeStoredSpeechAutoAdvance(enabled: boolean): boolean {
  const normalized = Boolean(enabled);
  if (typeof localStorage !== 'undefined') {
    try {
      localStorage.setItem(
        SPEECH_AUTO_ADVANCE_STORAGE_KEY,
        normalized ? 'true' : 'false',
      );
      dispatchSpeechPreferencesChanged();
    } catch {
      // Storage may be unavailable in private/sandboxed contexts.
    }
  }
  return normalized;
}

let cachedLanguageDisplayNames: Intl.DisplayNames | null | undefined;

function getLanguageDisplayNames(): Intl.DisplayNames | null {
  if (cachedLanguageDisplayNames !== undefined) {
    return cachedLanguageDisplayNames;
  }
  if (typeof Intl !== 'undefined' && typeof Intl.DisplayNames === 'function') {
    try {
      cachedLanguageDisplayNames = new Intl.DisplayNames(['en'], {
        type: 'language',
      });
      return cachedLanguageDisplayNames;
    } catch {
      cachedLanguageDisplayNames = null;
      return null;
    }
  }
  cachedLanguageDisplayNames = null;
  return null;
}

export function normalizeSpeechLangTag(raw: string | null | undefined): string {
  if (typeof raw !== 'string') return 'und';
  const cleaned = raw.trim().replace(/_/g, '-');
  if (!cleaned) return 'und';
  if (
    typeof Intl !== 'undefined' &&
    typeof Intl.getCanonicalLocales === 'function'
  ) {
    try {
      const canonical = Intl.getCanonicalLocales(cleaned)[0];
      if (canonical) return canonical;
    } catch {
      // Fall back to subtag normalization below for non-standard voice tags.
    }
  }
  const parts = cleaned.split('-').filter(Boolean);
  if (parts.length === 0) return 'und';
  return parts
    .map((part, idx) => {
      if (idx === 0) return part.toLowerCase();
      if (part.length === 2 && /^[a-zA-Z]{2}$/.test(part)) {
        return part.toUpperCase();
      }
      if (part.length === 4 && /^[a-zA-Z]{4}$/.test(part)) {
        return part[0].toUpperCase() + part.slice(1).toLowerCase();
      }
      return part;
    })
    .join('-');
}

export function getPrimarySpeechLangSubtag(
  raw: string | null | undefined,
): string {
  const normalized = normalizeSpeechLangTag(raw);
  if (normalized === 'und') return '';
  return normalized.split('-')[0]?.toLowerCase() ?? '';
}

export function formatSpeechLanguageLabel(
  rawLang: string | null | undefined,
): string {
  const normalized = normalizeSpeechLangTag(rawLang);
  if (!normalized || normalized === 'und') {
    return 'Other languages';
  }
  const displayNames = getLanguageDisplayNames();
  if (displayNames) {
    try {
      const resolved = displayNames.of(normalized)?.trim();
      if (resolved && resolved.toLowerCase() !== normalized.toLowerCase()) {
        return `${resolved} (${normalized})`;
      }
    } catch {
      const primary = getPrimarySpeechLangSubtag(normalized);
      if (primary) {
        try {
          const primaryLabel = displayNames.of(primary)?.trim();
          if (
            primaryLabel &&
            primaryLabel.toLowerCase() !== primary.toLowerCase()
          ) {
            return `${primaryLabel} (${normalized})`;
          }
        } catch {
          // Use normalized tag directly.
        }
      }
    }
  }
  return normalized;
}

export function getAvailableSpeechVoices<
  TVoice extends SpeechVoiceLike = SpeechSynthesisVoice,
>(synth?: { getVoices?: () => readonly TVoice[] } | null): TVoice[] {
  const targetSynth =
    synth !== undefined
      ? synth
      : typeof window !== 'undefined' && 'speechSynthesis' in window
        ? (window.speechSynthesis as unknown as {
            getVoices?: () => readonly TVoice[];
          })
        : null;
  if (!targetSynth || typeof targetSynth.getVoices !== 'function') {
    return [];
  }
  let rawVoices: readonly TVoice[];
  try {
    rawVoices = targetSynth.getVoices() ?? [];
  } catch {
    return [];
  }
  const seen = new Set<string>();
  const result: TVoice[] = [];
  for (const voice of rawVoices) {
    if (!voice || typeof voice !== 'object') continue;
    const uri = typeof voice.voiceURI === 'string' ? voice.voiceURI.trim() : '';
    const name = typeof voice.name === 'string' ? voice.name.trim() : '';
    if (!uri && !name) continue;
    const key = uri || `${name}::${voice.lang ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(voice);
  }
  return result;
}

export function groupSpeechVoicesByLanguage<TVoice extends SpeechVoiceLike>(
  voices: readonly TVoice[],
  preferredLang?: string | null,
): SpeechVoiceGroup<TVoice>[] {
  if (!voices.length) return [];
  const groupsMap = new Map<string, TVoice[]>();
  for (const voice of voices) {
    const tag = normalizeSpeechLangTag(voice.lang);
    const bucket = groupsMap.get(tag);
    if (bucket) {
      bucket.push(voice);
    } else {
      groupsMap.set(tag, [voice]);
    }
  }

  const preferredNorm = preferredLang
    ? normalizeSpeechLangTag(preferredLang).toLowerCase()
    : '';
  const preferredPrimary = preferredLang
    ? getPrimarySpeechLangSubtag(preferredLang)
    : '';

  const groups: SpeechVoiceGroup<TVoice>[] = [];
  for (const [lang, bucket] of groupsMap) {
    const sortedVoices = [...bucket].sort((left, right) => {
      const nameCmp = (left.name || left.voiceURI).localeCompare(
        right.name || right.voiceURI,
        undefined,
        { sensitivity: 'base' },
      );
      if (nameCmp !== 0) return nameCmp;
      return Number(Boolean(right.default)) - Number(Boolean(left.default));
    });
    groups.push({
      lang,
      label: formatSpeechLanguageLabel(lang),
      voices: sortedVoices,
    });
  }

  groups.sort((left, right) => {
    const leftUnd = left.lang === 'und';
    const rightUnd = right.lang === 'und';
    if (leftUnd !== rightUnd) return leftUnd ? 1 : -1;

    if (preferredNorm && preferredNorm !== 'und') {
      const leftExact = left.lang.toLowerCase() === preferredNorm;
      const rightExact = right.lang.toLowerCase() === preferredNorm;
      if (leftExact !== rightExact) return leftExact ? -1 : 1;
    }

    if (preferredPrimary) {
      const leftPrimary =
        getPrimarySpeechLangSubtag(left.lang) === preferredPrimary;
      const rightPrimary =
        getPrimarySpeechLangSubtag(right.lang) === preferredPrimary;
      if (leftPrimary !== rightPrimary) return leftPrimary ? -1 : 1;
    }

    return left.label.localeCompare(right.label, undefined, {
      sensitivity: 'base',
    });
  });

  return groups;
}

function pickBestLangMatchedVoice<TVoice extends SpeechVoiceLike>(
  matches: readonly TVoice[],
): TVoice | null {
  if (matches.length === 0) return null;
  return (
    matches.find((v) => v.default && v.localService) ??
    matches.find((v) => v.default) ??
    matches.find((v) => v.localService) ??
    matches[0] ??
    null
  );
}

export function resolveSpeechVoice<TVoice extends SpeechVoiceLike>(
  voices: readonly TVoice[],
  options: ResolveSpeechVoiceOptions = {},
): TVoice | null {
  if (!voices.length) return null;

  const preferred = parseStoredSpeechVoice(options.preferredVoiceURI);
  if (preferred) {
    const exactUri = voices.find((voice) => voice.voiceURI === preferred);
    if (exactUri) return exactUri;
    const exactName = voices.find((voice) => voice.name === preferred);
    if (exactName) return exactName;
  }

  const fallbackCandidates = [
    options.blockLang,
    options.articleLang,
    options.documentLang,
    options.navigatorLang !== undefined
      ? options.navigatorLang
      : typeof navigator !== 'undefined'
        ? navigator.language
        : null,
  ];

  for (const candidate of fallbackCandidates) {
    const normalized = normalizeSpeechLangTag(candidate);
    if (!normalized || normalized === 'und') continue;
    const lowerNorm = normalized.toLowerCase();
    const exactMatches = voices.filter(
      (voice) => normalizeSpeechLangTag(voice.lang).toLowerCase() === lowerNorm,
    );
    const exactPick = pickBestLangMatchedVoice(exactMatches);
    if (exactPick) return exactPick;

    const primary = getPrimarySpeechLangSubtag(normalized);
    if (primary) {
      const primaryMatches = voices.filter(
        (voice) => getPrimarySpeechLangSubtag(voice.lang) === primary,
      );
      const primaryPick = pickBestLangMatchedVoice(primaryMatches);
      if (primaryPick) return primaryPick;
    }
  }

  return voices.find((voice) => voice.default) ?? voices[0] ?? null;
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
  /** Stop adding sentences here. A single longer sentence stays whole. */
  targetLength = maxLength,
): string[] {
  const normalized = normalizeSpeechText(rawText);
  if (!normalized) return [];

  const hardLimit = maxLength > 1 ? maxLength - 1 : 1;
  const softLimit = Math.min(targetLength, hardLimit);
  if (normalized.length <= softLimit) {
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
    if (candidate.length <= softLimit) {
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
    const chunks = splitTextIntoSpeechChunks(
      rawText,
      maxChunkLength,
      options.targetChunkLength,
    );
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

  if (!contentRoot) {
    return blocks;
  }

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
      if (!targetEl || targetEl === (contentRoot as unknown)) {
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
    contentRoot,
    isElementNode(contentRoot as unknown as Node)
      ? (contentRoot as unknown as HTMLElement)
      : null,
  );

  return blocks;
}

const MAX_PAUSED_PREVIEW_LENGTH = 80;

function splitAriaTokenList(raw: string | null | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(/\s+/u)
    .map((token) => token.trim())
    .filter(Boolean);
}

function resolveValidBlockPosition(
  index: number,
  total: number,
): { current: number; count: number } | null {
  if (
    !Number.isFinite(index) ||
    !Number.isFinite(total) ||
    total <= 0 ||
    index < 0 ||
    index >= total
  ) {
    return null;
  }
  return {
    current: Math.floor(index) + 1,
    count: Math.floor(total),
  };
}

function truncateSpeechPreview(rawText: string): string {
  const normalized = normalizeSpeechText(rawText);
  if (!normalized) return '';
  if (normalized.length <= MAX_PAUSED_PREVIEW_LENGTH) {
    return normalized;
  }
  return `${normalized.slice(0, MAX_PAUSED_PREVIEW_LENGTH - 1).trimEnd()}…`;
}

export function formatSpokenBlockDescription(
  state: SpeechPlaybackState,
  index: number,
  total: number,
): string {
  if (state === 'idle') return '';
  const position = resolveValidBlockPosition(index, total);
  if (!position) return '';
  const prefix =
    state === 'paused' ? 'Paused reading aloud' : 'Currently reading aloud';
  return `${prefix}, block ${position.current} of ${position.count}`;
}

export function formatPausedSpeechStatus(
  state: SpeechPlaybackState,
  index: number,
  total: number,
  block?: Pick<ReaderSpeechBlock, 'text' | 'isTitle'> | null,
): string {
  if (state !== 'paused') return '';
  const position = resolveValidBlockPosition(index, total);
  if (!position) return '';
  const base = `Paused reading aloud, block ${position.current} of ${position.count}`;
  const preview = block?.text ? truncateSpeechPreview(block.text) : '';
  return preview ? `${base}: ${preview}` : base;
}

export function formatSpeechJumpToolbarLabel(
  index: number,
  total: number,
): string {
  const position = resolveValidBlockPosition(index, total);
  if (!position) return 'Jump to spoken block';
  return `Jump to spoken block (${position.current} of ${position.count})`;
}

export function formatSpeechJumpMenuLabels(
  index: number,
  total: number,
): {
  visibleLabel: string;
  ariaLabel: string;
  title: string;
} {
  const position = resolveValidBlockPosition(index, total);
  if (!position) {
    return {
      visibleLabel: 'Jump',
      ariaLabel: 'Jump to spoken block',
      title: 'Jump to spoken block',
    };
  }
  const compact = `${position.current}/${position.count}`;
  return {
    visibleLabel: `Jump (${compact})`,
    ariaLabel: `Jump (${compact}) to spoken block`,
    title: `Jump to spoken block (${position.current} of ${position.count})`,
  };
}

export function setActiveSpeechBlockState(
  element: Element | null | undefined,
  descriptionId = READER_SPEECH_DESCRIPTION_ID,
): void {
  if (!element) return;
  element.setAttribute('data-tts-active', 'true');
  element.setAttribute('aria-current', 'step');

  const trimmedId = descriptionId.trim();
  if (!trimmedId) return;

  const tokens = splitAriaTokenList(element.getAttribute('aria-describedby'));
  if (!tokens.includes(trimmedId)) {
    tokens.push(trimmedId);
  }
  element.setAttribute('aria-describedby', tokens.join(' '));
}

export function clearActiveSpeechBlockState(
  element: Element | null | undefined,
  descriptionId = READER_SPEECH_DESCRIPTION_ID,
): void {
  if (!element) return;
  element.removeAttribute('data-tts-active');
  if (element.getAttribute('aria-current') === 'step') {
    element.removeAttribute('aria-current');
  }

  const trimmedId = descriptionId.trim();
  if (!trimmedId) return;

  const existing = element.getAttribute('aria-describedby');
  if (existing === null) return;

  const remaining = splitAriaTokenList(existing).filter(
    (token) => token !== trimmedId,
  );
  if (remaining.length > 0) {
    element.setAttribute('aria-describedby', remaining.join(' '));
  } else {
    element.removeAttribute('aria-describedby');
  }
}

export function isScrollViewportAtCompletion(
  scrollContainer?: ScrollViewportLike | null,
  readingProgress?: number,
): boolean {
  if (typeof readingProgress === 'number' && readingProgress >= 100) {
    return true;
  }
  if (
    !scrollContainer ||
    typeof scrollContainer.scrollTop !== 'number' ||
    typeof scrollContainer.scrollHeight !== 'number'
  ) {
    return false;
  }

  const viewportHeight =
    scrollContainer.clientHeight ||
    scrollContainer.getBoundingClientRect?.().height ||
    0;
  if (viewportHeight <= 0) {
    return false;
  }

  const maxScroll = Math.max(0, scrollContainer.scrollHeight - viewportHeight);
  if (maxScroll <= 0) {
    return false;
  }

  return (
    scrollContainer.scrollTop >= maxScroll - 2 ||
    Math.round((scrollContainer.scrollTop / maxScroll) * 100) >= 100
  );
}

/**
 * Selects the starting block index for speech playback based on `#main-content`.
 * Starts at index 0 (including `article.title`) when the title remains near the top
 * or when scroll progress reaches completion, and selects the first visible prose
 * block below the top reading margin when scrolled partway through the article.
 */
export function findInitialSpeechBlockIndex(
  blocks: readonly Pick<ReaderSpeechBlock, 'element'>[],
  scrollContainer?: ScrollViewportLike | null,
  options: InitialSpeechBlockOptions = {},
): number {
  if (blocks.length === 0) return 0;
  if (
    options.completed ||
    isScrollViewportAtCompletion(scrollContainer, options.readingProgress)
  ) {
    return 0;
  }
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
  const topReadingMargin = Math.min(40, Math.round(viewportHeight * 0.1));
  const readingTop = viewportTop + topReadingMargin;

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
    candidates[0].index === 0 &&
    candidates[0].bottom > readingTop &&
    candidates[0].top < viewportBottom
  ) {
    return 0;
  }
  if (
    typeof scrollTop === 'number' &&
    scrollTop <= 80 &&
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

  const firstBelowTopMargin = visible.find((item) => item.bottom > readingTop);
  if (firstBelowTopMargin) {
    return firstBelowTopMargin.index;
  }

  return visible[0].index;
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

const INTERACTIVE_OR_IGNORED_SPEECH_CLICK_SELECTOR =
  'a[href], button, summary, input, select, textarea, label, audio, video, iframe, pre, table, [role="button"], [role="link"], [contenteditable="true"], [data-tts-ignore], [data-reader-outline], [aria-label="Table of contents"]';

const IGNORED_SPEECH_SELECTION_NODE_SELECTOR =
  'button, input, select, textarea, audio, video, iframe, pre, table, [contenteditable="true"], [contenteditable=""], [data-tts-ignore], [data-reader-outline], [aria-label="Table of contents"]';

function lookupSpeechBlockIndexForElement(
  blocks: readonly ReaderSpeechBlock[],
  startElement: Element,
  root: ParentNode | null,
): number {
  const elementToFirstIndex = new Map<HTMLElement, number>();
  for (let idx = 0; idx < blocks.length; idx++) {
    const blockEl = blocks[idx]?.element;
    if (blockEl && !elementToFirstIndex.has(blockEl)) {
      elementToFirstIndex.set(blockEl, idx);
    }
  }
  if (elementToFirstIndex.size === 0) {
    return -1;
  }

  let current: Element | null = startElement;
  while (current) {
    const matchedIndex = elementToFirstIndex.get(current as HTMLElement);
    if (matchedIndex !== undefined) {
      return matchedIndex;
    }
    if (root && current === (root as unknown as Element)) {
      break;
    }
    current = current.parentElement;
  }

  return -1;
}

export function findSpeechBlockIndexForNode(
  blocks: readonly ReaderSpeechBlock[],
  node: Node | null | undefined,
  options: {
    root?: ParentNode | null;
  } = {},
): number {
  if (!blocks.length || !node || typeof node !== 'object') {
    return -1;
  }

  const startElement: Element | null = isElementNode(node)
    ? node
    : (node.parentElement ?? null);
  if (!startElement) {
    return -1;
  }

  const root = options.root ?? null;
  if (
    root &&
    typeof (root as unknown as Node).contains === 'function' &&
    !(root as unknown as Node).contains(startElement)
  ) {
    return -1;
  }

  if (
    typeof startElement.closest === 'function' &&
    Boolean(startElement.closest(IGNORED_SPEECH_SELECTION_NODE_SELECTOR))
  ) {
    return -1;
  }

  return lookupSpeechBlockIndexForElement(blocks, startElement, root);
}

export function findClickedSpeechBlockIndex(
  blocks: readonly ReaderSpeechBlock[],
  target: EventTarget | Node | null | undefined,
  options: {
    root?: ParentNode | null;
    selection?: { isCollapsed?: boolean; toString?: () => string } | null;
  } = {},
): number {
  if (!blocks.length || !target || typeof target !== 'object') {
    return -1;
  }

  try {
    const sel =
      options.selection !== undefined
        ? options.selection
        : typeof window !== 'undefined' &&
            typeof window.getSelection === 'function'
          ? window.getSelection()
          : null;
    if (
      sel &&
      sel.isCollapsed === false &&
      String(sel.toString?.() ?? '').trim().length > 0
    ) {
      return -1;
    }
  } catch {
    // Ignore selection inspection errors in restricted DOM environments.
  }

  const candidateNode = target as Node;
  const startElement: Element | null = isElementNode(candidateNode)
    ? candidateNode
    : (candidateNode.parentElement ?? null);
  if (!startElement) {
    return -1;
  }

  const root = options.root ?? null;
  if (
    root &&
    typeof (root as unknown as Node).contains === 'function' &&
    !(root as unknown as Node).contains(startElement)
  ) {
    return -1;
  }

  if (
    typeof startElement.closest === 'function' &&
    Boolean(startElement.closest(INTERACTIVE_OR_IGNORED_SPEECH_CLICK_SELECTOR))
  ) {
    return -1;
  }

  return lookupSpeechBlockIndexForElement(blocks, startElement, root);
}

function resolveSafeArtworkUrl(
  rawUrl: string | null | undefined,
  baseOrigin?: string | null,
): string | null {
  if (!rawUrl || !rawUrl.trim()) return null;
  try {
    const origin =
      baseOrigin ??
      (typeof location !== 'undefined' ? location.origin : undefined);
    const parsed = origin ? new URL(rawUrl, origin) : new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return parsed.href;
  } catch {
    return null;
  }
}

export function buildReaderMediaArtwork(
  artworkUrl?: string | null,
  baseOrigin?: string | null,
): MediaImage[] {
  const artwork: MediaImage[] = [];
  const heroSrc = resolveSafeArtworkUrl(artworkUrl, baseOrigin);
  if (heroSrc) {
    artwork.push({ src: heroSrc });
  }
  const icon192 = resolveSafeArtworkUrl(
    '/android-chrome-192x192.png',
    baseOrigin,
  );
  const icon512 = resolveSafeArtworkUrl(
    '/android-chrome-512x512.png',
    baseOrigin,
  );
  if (icon192) {
    artwork.push({ src: icon192, sizes: '192x192', type: 'image/png' });
  }
  if (icon512) {
    artwork.push({ src: icon512, sizes: '512x512', type: 'image/png' });
  }
  return artwork;
}

function getBrowserMediaSession(
  override?: MediaSession | null,
): MediaSession | null {
  if (override !== undefined) return override;
  if (typeof navigator !== 'undefined' && 'mediaSession' in navigator) {
    return navigator.mediaSession ?? null;
  }
  return null;
}

export function clearReaderMediaSession(
  mediaSessionOverride?: MediaSession | null,
): void {
  const session = getBrowserMediaSession(mediaSessionOverride);
  if (!session) return;
  releaseMediaSession('tts', session);
}

export function syncReaderMediaSession(
  metadataInput: ReaderMediaSessionMetadataInput,
  speechState: SpeechPlaybackState,
  handlers: ReaderMediaSessionHandlers,
  mediaSessionOverride?: MediaSession | null,
): void {
  const session = getBrowserMediaSession(mediaSessionOverride);
  if (!session) return;

  if (speechState === 'idle') {
    clearReaderMediaSession(session);
    return;
  }

  const claimed = claimMediaSession('tts', session, {
    force: speechState === 'speaking',
  });
  if (!claimed) {
    return;
  }

  const title = metadataInput.title?.trim() || 'Untitled story';
  const feedTitle = metadataInput.feedTitle?.trim() || '';
  const author = metadataInput.author?.trim() || '';
  const artist = author || feedTitle || 'Feed Me Maybe';
  const album = feedTitle || 'Feed Me Maybe';
  const artwork = buildReaderMediaArtwork(
    metadataInput.artworkUrl,
    metadataInput.baseOrigin,
  );
  const metadataInit: MediaMetadataInit = {
    title,
    artist,
    album,
    artwork,
  };

  try {
    session.metadata =
      typeof MediaMetadata === 'function'
        ? new MediaMetadata(metadataInit)
        : (metadataInit as unknown as MediaMetadata);
  } catch {
    // Ignore MediaMetadata construction errors on non-standard browsers.
  }

  try {
    session.playbackState = speechState === 'speaking' ? 'playing' : 'paused';
  } catch {
    // Ignore read-only playbackState implementations.
  }

  setMediaSessionActionSafely(
    session,
    'play',
    handlers.onPlay ? () => handlers.onPlay?.() : null,
  );
  setMediaSessionActionSafely(
    session,
    'pause',
    handlers.onPause ? () => handlers.onPause?.() : null,
  );
  setMediaSessionActionSafely(
    session,
    'stop',
    handlers.onStop ? () => handlers.onStop?.() : null,
  );
  setMediaSessionActionSafely(
    session,
    'seekbackward',
    handlers.onSeekBackward ? () => handlers.onSeekBackward?.() : null,
  );
  setMediaSessionActionSafely(
    session,
    'seekforward',
    handlers.onSeekForward ? () => handlers.onSeekForward?.() : null,
  );
  setMediaSessionActionSafely(
    session,
    'previoustrack',
    handlers.onPreviousTrack ? () => handlers.onPreviousTrack?.() : null,
  );
  setMediaSessionActionSafely(
    session,
    'nexttrack',
    handlers.onNextTrack ? () => handlers.onNextTrack?.() : null,
  );
}

export function syncSelectElementValue(
  node: HTMLSelectElement,
  params: { value: string; count?: number },
): { update: (next: { value: string; count?: number }) => void } {
  const apply = (targetValue: string) => {
    const options = Array.from(node.querySelectorAll('option'));
    const resolvedValue = options.some((opt) => opt.value === targetValue)
      ? targetValue
      : '';
    let matchedOption: HTMLOptionElement | null = null;
    for (const opt of options) {
      if (opt.value === resolvedValue && matchedOption === null) {
        matchedOption = opt;
      } else {
        opt.selected = false;
      }
    }
    if (matchedOption) {
      matchedOption.selected = true;
    }
    if (node.value !== resolvedValue) {
      try {
        node.value = resolvedValue;
      } catch {
        // LinkeDOM HTMLSelectElement.value is getter-only; option.selected updates it.
      }
    }
  };
  apply(params.value);
  return {
    update(next) {
      apply(next.value);
    },
  };
}

export type StoredSpeechPreferences = {
  rate: number;
  preferredVoiceURI: string;
  autoAdvance: boolean;
};

export function isSpeechPreferenceStorageEvent(
  event?: Event | { key?: string | null } | null,
): boolean {
  if (!event || !('key' in event)) return true;
  const key = (event as { key?: string | null }).key;
  return (
    key === null ||
    key === SPEECH_RATE_STORAGE_KEY ||
    key === SPEECH_VOICE_STORAGE_KEY ||
    key === SPEECH_AUTO_ADVANCE_STORAGE_KEY
  );
}

export function readStoredSpeechPreferences(): StoredSpeechPreferences {
  return {
    rate: readStoredSpeechRate(),
    preferredVoiceURI: readStoredSpeechVoice(),
    autoAdvance: readStoredSpeechAutoAdvance(),
  };
}

export function cancelSpeechSynthesisSafely(
  synth?: { cancel?: () => void } | null,
): boolean {
  const targetSynth =
    synth !== undefined
      ? synth
      : typeof window !== 'undefined' && 'speechSynthesis' in window
        ? window.speechSynthesis
        : null;
  if (!targetSynth || typeof targetSynth.cancel !== 'function') {
    return false;
  }
  try {
    targetSynth.cancel();
    return true;
  } catch {
    return false;
  }
}

export type CreateReaderSpeechUtteranceOptions = {
  text: string;
  rate: number;
  voices?: readonly SpeechSynthesisVoice[];
  preferredVoiceURI?: string | null;
  blockElement?: Pick<Element, 'closest'> | null;
  articleLang?: string | null;
  documentLang?: string | null;
  navigatorLang?: string | null;
};

export type CreatedReaderSpeechUtterance = {
  utterance: SpeechSynthesisUtterance;
  voices: SpeechSynthesisVoice[];
  chosenVoice: SpeechSynthesisVoice | null;
};

export function createReaderSpeechUtterance(
  options: CreateReaderSpeechUtteranceOptions,
): CreatedReaderSpeechUtterance {
  // Generated voices only need these fields, even without device speech.
  const utterance =
    typeof SpeechSynthesisUtterance === 'undefined'
      ? ({ text: options.text, lang: '' } as SpeechSynthesisUtterance)
      : new SpeechSynthesisUtterance(options.text);
  utterance.rate = options.rate;
  const voices =
    options.voices && options.voices.length > 0
      ? [...options.voices]
      : getAvailableSpeechVoices();
  const langAttr =
    options.blockElement?.closest?.('[lang]')?.getAttribute('lang') ?? null;
  const documentLang =
    options.documentLang !== undefined
      ? options.documentLang
      : typeof document !== 'undefined'
        ? document.documentElement.lang
        : null;
  const chosenVoice = resolveSpeechVoice(voices, {
    preferredVoiceURI: options.preferredVoiceURI,
    blockLang: langAttr,
    articleLang: options.articleLang ?? null,
    documentLang,
    navigatorLang: options.navigatorLang,
  });
  if (chosenVoice) {
    utterance.voice = chosenVoice;
  }
  const effectiveLang = langAttr || chosenVoice?.lang || documentLang || '';
  if (effectiveLang) {
    utterance.lang = effectiveLang;
  }
  return { utterance, voices, chosenVoice };
}
