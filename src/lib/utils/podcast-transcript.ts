import { normalizeEnclosureType } from '#lib/utils/enclosure.ts';

export type PodcastTranscriptFormat = 'vtt' | 'srt' | 'json' | 'text' | 'html';

export interface PodcastTranscriptCue {
  startTime: number | null;
  endTime?: number | null;
  speaker?: string;
  text: string;
}

export interface PodcastTranscriptPayload {
  format: PodcastTranscriptFormat;
  timed: boolean;
  cues: PodcastTranscriptCue[];
}

export const SUPPORTED_PODCAST_TRANSCRIPT_MIME_TYPES = [
  'text/vtt',
  'application/x-subrip',
  'application/srt',
  'text/srt',
  'application/json',
  'text/plain',
  'text/html',
] as const;

const TRANSCRIPT_MIME_PRIORITY: Readonly<Record<string, number>> = {
  'text/vtt': 0,
  'application/x-subrip': 1,
  'application/srt': 1,
  'text/srt': 1,
  'application/json': 2,
  'text/plain': 3,
  'text/html': 4,
};

const VALID_FORMATS = new Set<string>(['vtt', 'srt', 'json', 'text', 'html']);

export const MAX_PODCAST_TRANSCRIPT_CUES = 10_000;
const MAX_CUE_TEXT_LENGTH = 2_000;
const MAX_SPEAKER_LENGTH = 120;
const MAX_MERGED_WORD_CUE_LENGTH = 200;

export function getTranscriptMimePriority(
  value: string | null | undefined,
): number {
  if (typeof value !== 'string' || !value.trim()) {
    return -1;
  }
  const normalized = normalizeEnclosureType(value);
  if (!normalized) return -1;
  const priority = TRANSCRIPT_MIME_PRIORITY[normalized];
  return priority === undefined ? -1 : priority;
}

export function isSupportedTranscriptMimeType(
  value: string | null | undefined,
): boolean {
  return getTranscriptMimePriority(value) >= 0;
}

export function inferTranscriptMimeFromUrl(url: string): string | null {
  try {
    const pathname = new URL(url).pathname.toLowerCase();
    if (pathname.endsWith('.vtt')) return 'text/vtt';
    if (pathname.endsWith('.srt')) return 'application/x-subrip';
    if (pathname.endsWith('.json')) return 'application/json';
    if (pathname.endsWith('.txt')) return 'text/plain';
    if (pathname.endsWith('.html') || pathname.endsWith('.htm')) {
      return 'text/html';
    }
  } catch {
    return null;
  }
  return null;
}

function decodeHtmlEntities(input: string): string {
  return input.replace(
    /&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi,
    (match, entity: string) => {
      const lower = entity.toLowerCase();
      if (lower === 'amp') return '&';
      if (lower === 'lt') return '<';
      if (lower === 'gt') return '>';
      if (lower === 'quot') return '"';
      if (lower === 'apos') return "'";
      if (lower === 'nbsp') return ' ';
      if (lower.startsWith('#x')) {
        const code = Number.parseInt(lower.slice(2), 16);
        if (Number.isFinite(code) && code > 0 && code <= 0x10ffff) {
          return String.fromCodePoint(code);
        }
        return match;
      }
      if (lower.startsWith('#')) {
        const code = Number.parseInt(lower.slice(1), 10);
        if (Number.isFinite(code) && code > 0 && code <= 0x10ffff) {
          return String.fromCodePoint(code);
        }
        return match;
      }
      return match;
    },
  );
}

// Tag patterns exclude `<` so hostile unclosed tags cannot make matching quadratic.
function toPlainText(input: string): string {
  const withoutTags = input.replace(/<[^<>]*>/g, '');
  return decodeHtmlEntities(withoutTags).replace(/\s+/g, ' ').trim();
}

function stripTagsToPlainText(input: string): string {
  return toPlainText(input).slice(0, MAX_CUE_TEXT_LENGTH);
}

// Untimed prose can be one huge block, so split it instead of truncating it.
function appendUntimedCues(cues: PodcastTranscriptCue[], block: string): void {
  let rest = toPlainText(block);
  while (rest && cues.length < MAX_PODCAST_TRANSCRIPT_CUES) {
    let end = rest.length;
    if (end > MAX_CUE_TEXT_LENGTH) {
      const space = rest.lastIndexOf(' ', MAX_CUE_TEXT_LENGTH);
      end = space > 0 ? space : MAX_CUE_TEXT_LENGTH;
    }
    cues.push({ startTime: null, text: rest.slice(0, end) });
    rest = rest.slice(end).trimStart();
  }
}

function normalizeSpeaker(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;
  const cleaned = stripTagsToPlainText(raw).slice(0, MAX_SPEAKER_LENGTH).trim();
  return cleaned || undefined;
}

function parseTimestampToSeconds(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const match = trimmed.match(
    /^(?:(\d+):)?(\d{1,2}):(\d{2})(?:[.,](\d{1,3}))?$/,
  );
  if (!match) return null;

  const hours = match[1] ? Number.parseInt(match[1], 10) : 0;
  const minutes = Number.parseInt(match[2], 10);
  const seconds = Number.parseInt(match[3], 10);
  const msRaw = match[4] ?? '0';
  const millis = Number.parseInt(msRaw.padEnd(3, '0'), 10);

  if (
    !Number.isFinite(hours) ||
    !Number.isFinite(minutes) ||
    !Number.isFinite(seconds) ||
    !Number.isFinite(millis) ||
    minutes >= 60 ||
    seconds >= 60
  ) {
    return null;
  }

  return (
    Math.round((hours * 3600 + minutes * 60 + seconds + millis / 1000) * 1000) /
    1000
  );
}

function normalizeNewlines(raw: string): string {
  return raw.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
}

function sortTimedCues(
  entries: Array<{ cue: PodcastTranscriptCue; index: number }>,
): PodcastTranscriptCue[] {
  entries.sort((a, b) => {
    const aStart = a.cue.startTime ?? Number.POSITIVE_INFINITY;
    const bStart = b.cue.startTime ?? Number.POSITIVE_INFINITY;
    return aStart - bStart || a.index - b.index;
  });
  return entries.map((entry) => entry.cue);
}

export function parseWebVttTranscript(
  rawText: string,
): PodcastTranscriptPayload | null {
  const normalized = normalizeNewlines(rawText);
  const lines = normalized.split('\n');
  const entries: Array<{ cue: PodcastTranscriptCue; index: number }> = [];

  let i = 0;
  // Skip optional leading blank lines and WEBVTT header
  while (i < lines.length && !lines[i].trim()) {
    i++;
  }
  if (i < lines.length && /^WEBVTT(?:\s|$)/i.test(lines[i].trim())) {
    i++;
    while (
      i < lines.length &&
      lines[i].trim() !== '' &&
      !lines[i].includes('-->')
    ) {
      i++;
    }
  }

  while (i < lines.length && entries.length < MAX_PODCAST_TRANSCRIPT_CUES) {
    while (i < lines.length && !lines[i].trim()) {
      i++;
    }
    if (i >= lines.length) break;

    const firstLine = lines[i].trim();
    if (
      /^NOTE(?:\s|$)/i.test(firstLine) ||
      /^STYLE(?:\s|$)/i.test(firstLine) ||
      /^REGION(?:\s|$)/i.test(firstLine)
    ) {
      i++;
      while (i < lines.length && lines[i].trim() !== '') {
        i++;
      }
      continue;
    }

    let timingLine = firstLine;
    if (!timingLine.includes('-->')) {
      i++;
      if (i >= lines.length) break;
      timingLine = lines[i].trim();
    }

    const timingMatch = timingLine.match(/^(\S+)\s+-->\s+(\S+)(?:\s+.*)?$/);
    if (!timingMatch) {
      i++;
      continue;
    }

    const startTime = parseTimestampToSeconds(timingMatch[1]);
    const endTime = parseTimestampToSeconds(timingMatch[2]);
    i++;

    const textLines: string[] = [];
    while (i < lines.length && lines[i].trim() !== '') {
      textLines.push(lines[i]);
      i++;
    }

    if (startTime === null) continue;
    const rawBody = textLines.join(' ');
    const voiceMatch = rawBody.match(/<v(?:\.[^<>\s.]+)*\s([^<>]+)>/i);
    const speaker = normalizeSpeaker(voiceMatch?.[1]);
    const text = stripTagsToPlainText(rawBody);
    if (!text) continue;

    const cue: PodcastTranscriptCue = {
      startTime,
      ...(endTime !== null && endTime >= startTime ? { endTime } : {}),
      ...(speaker ? { speaker } : {}),
      text,
    };
    entries.push({ cue, index: entries.length });
  }

  if (entries.length === 0) return null;

  return {
    format: 'vtt',
    timed: true,
    cues: sortTimedCues(entries),
  };
}

export function parseSrtTranscript(
  rawText: string,
): PodcastTranscriptPayload | null {
  const normalized = normalizeNewlines(rawText);
  const blocks = normalized.split(/\n(?:[^\S\n]*\n)+/);
  const entries: Array<{ cue: PodcastTranscriptCue; index: number }> = [];

  for (const block of blocks) {
    if (entries.length >= MAX_PODCAST_TRANSCRIPT_CUES) break;
    const lines = block
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    if (lines.length < 2) continue;

    let timingIndex = 0;
    if (!lines[0].includes('-->') && lines[1].includes('-->')) {
      timingIndex = 1;
    }
    const timingMatch = lines[timingIndex].match(
      /^(\S+)\s+-->\s+(\S+)(?:\s+.*)?$/,
    );
    if (!timingMatch) continue;

    const startTime = parseTimestampToSeconds(timingMatch[1]);
    const endTime = parseTimestampToSeconds(timingMatch[2]);
    if (startTime === null) continue;

    const rawBody = lines.slice(timingIndex + 1).join(' ');
    const text = stripTagsToPlainText(rawBody);
    if (!text) continue;

    const cue: PodcastTranscriptCue = {
      startTime,
      ...(endTime !== null && endTime >= startTime ? { endTime } : {}),
      text,
    };
    entries.push({ cue, index: entries.length });
  }

  if (entries.length === 0) return null;

  return {
    format: 'srt',
    timed: true,
    cues: sortTimedCues(entries),
  };
}

function parseNumericTime(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value >= 0 ? value : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (trimmed.includes(':')) {
      return parseTimestampToSeconds(trimmed);
    }
    const num = Number(trimmed);
    return Number.isFinite(num) && num >= 0 ? num : null;
  }
  return null;
}

export function parseJsonTranscript(
  raw: unknown,
): PodcastTranscriptPayload | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }

  const record = raw as Record<string, unknown>;
  if (!Array.isArray(record.segments)) {
    return null;
  }

  const entries: Array<{ cue: PodcastTranscriptCue; index: number }> = [];
  let hasTimedCue = false;
  // Podcasting 2.0 JSON often has one segment per word; join those into phrases.
  let wordRun: PodcastTranscriptCue | null = null;

  for (
    let i = 0;
    i < record.segments.length && entries.length < MAX_PODCAST_TRANSCRIPT_CUES;
    i++
  ) {
    const entry = record.segments[i];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      continue;
    }
    const item = entry as Record<string, unknown>;
    const rawBody =
      typeof item.body === 'string'
        ? item.body
        : typeof item.text === 'string'
          ? item.text
          : '';
    const text = stripTagsToPlainText(rawBody);
    if (!text) continue;

    const startTime = parseNumericTime(item.startTime);
    const endTime = parseNumericTime(item.endTime);
    if (startTime !== null) {
      hasTimedCue = true;
    }

    const speaker =
      typeof item.speaker === 'string'
        ? normalizeSpeaker(item.speaker)
        : undefined;

    const isWord = !text.includes(' ');
    const isPunctuation = /^[.,!?;:…]+$/.test(text);
    if (
      wordRun &&
      isWord &&
      wordRun.speaker === speaker &&
      (wordRun.startTime === null) === (startTime === null) &&
      (isPunctuation || !/[.!?…]$/.test(wordRun.text)) &&
      wordRun.text.length + text.length < MAX_MERGED_WORD_CUE_LENGTH
    ) {
      wordRun.text += isPunctuation ? text : ` ${text}`;
      if (endTime !== null && endTime >= (wordRun.startTime ?? Infinity)) {
        wordRun.endTime = endTime;
      }
      continue;
    }

    const cue: PodcastTranscriptCue = {
      startTime,
      ...(startTime !== null && endTime !== null && endTime >= startTime
        ? { endTime }
        : {}),
      ...(speaker ? { speaker } : {}),
      text,
    };
    entries.push({ cue, index: i });
    wordRun = isWord ? cue : null;
  }

  if (entries.length === 0) return null;

  return {
    format: 'json',
    timed: hasTimedCue,
    cues: hasTimedCue
      ? sortTimedCues(entries)
      : entries.map((entry) => entry.cue),
  };
}

export function parseHtmlTranscript(
  rawText: string,
): PodcastTranscriptPayload | null {
  const withoutScripts = normalizeNewlines(rawText)
    .replace(/<(script|style|noscript)\b[^<>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(
      /<\/(?:p|div|li|tr|blockquote|h[1-6]|section|article|dt|dd)>/gi,
      '\n',
    );

  const lines = withoutScripts.split('\n');
  const cues: PodcastTranscriptCue[] = [];

  for (const line of lines) {
    if (cues.length >= MAX_PODCAST_TRANSCRIPT_CUES) break;
    appendUntimedCues(cues, line);
  }

  if (cues.length === 0) return null;

  return {
    format: 'html',
    timed: false,
    cues,
  };
}

export function parsePlainTextTranscript(
  rawText: string,
): PodcastTranscriptPayload | null {
  const normalized = normalizeNewlines(rawText).trim();
  if (!normalized) return null;

  const rawBlocks = normalized.includes('\n\n')
    ? normalized.split(/\n{2,}/)
    : normalized.split('\n');
  const cues: PodcastTranscriptCue[] = [];

  for (const block of rawBlocks) {
    if (cues.length >= MAX_PODCAST_TRANSCRIPT_CUES) break;
    appendUntimedCues(cues, block);
  }

  if (cues.length === 0) return null;

  return {
    format: 'text',
    timed: false,
    cues,
  };
}

function resolveTranscriptFormat(
  rawText: string,
  responseContentType?: string | null,
  declaredType?: string | null,
): PodcastTranscriptFormat {
  const normalizedDeclared = normalizeEnclosureType(declaredType);
  const normalizedResponse = normalizeEnclosureType(responseContentType);
  const preferred = normalizedDeclared ?? normalizedResponse;

  if (preferred === 'text/vtt') return 'vtt';
  if (
    preferred === 'application/x-subrip' ||
    preferred === 'application/srt' ||
    preferred === 'text/srt'
  ) {
    return 'srt';
  }
  if (preferred === 'application/json') return 'json';
  if (preferred === 'text/html') return 'html';

  // Sniff content when declared/response type is text/plain or absent
  const trimmed = normalizeNewlines(rawText).trimStart();
  if (/^WEBVTT(?:\s|$)/i.test(trimmed)) return 'vtt';
  if (trimmed.startsWith('{') && trimmed.includes('"segments"')) return 'json';
  if (
    /^(?:\d+\n)?\d{1,2}:\d{2}:\d{2}[.,]\d{1,3}\s+-->\s+\d{1,2}:\d{2}:\d{2}[.,]\d{1,3}/.test(
      trimmed,
    )
  ) {
    return 'srt';
  }
  if (preferred === 'text/plain') return 'text';
  if (/<(?:p|div|html|body|article|section|cite)\b/i.test(trimmed)) {
    return 'html';
  }
  return 'text';
}

export function parsePodcastTranscript(
  rawText: string,
  responseContentType?: string | null,
  declaredType?: string | null,
): PodcastTranscriptPayload | null {
  if (typeof rawText !== 'string' || !rawText.trim()) {
    return null;
  }

  const format = resolveTranscriptFormat(
    rawText,
    responseContentType,
    declaredType,
  );

  if (format === 'vtt') {
    return parseWebVttTranscript(rawText);
  }
  if (format === 'srt') {
    return parseSrtTranscript(rawText);
  }
  if (format === 'json') {
    try {
      const parsed: unknown = JSON.parse(normalizeNewlines(rawText));
      return parseJsonTranscript(parsed);
    } catch {
      return null;
    }
  }
  if (format === 'html') {
    return parseHtmlTranscript(rawText);
  }
  return parsePlainTextTranscript(rawText);
}

export function parsePodcastTranscriptApiPayload(
  raw: unknown,
): PodcastTranscriptPayload | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }

  const record = raw as Record<string, unknown>;
  if (typeof record.format !== 'string' || !VALID_FORMATS.has(record.format)) {
    return null;
  }
  if (!Array.isArray(record.cues)) {
    return null;
  }

  const cues: PodcastTranscriptCue[] = [];
  let hasTimedCue = false;

  for (
    let i = 0;
    i < record.cues.length && cues.length < MAX_PODCAST_TRANSCRIPT_CUES;
    i++
  ) {
    const entry = record.cues[i];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      continue;
    }
    const item = entry as Record<string, unknown>;
    const text =
      typeof item.text === 'string'
        ? item.text.trim().slice(0, MAX_CUE_TEXT_LENGTH)
        : '';
    if (!text) continue;

    const startTime =
      typeof item.startTime === 'number' &&
      Number.isFinite(item.startTime) &&
      item.startTime >= 0
        ? item.startTime
        : null;
    const endTime =
      typeof item.endTime === 'number' &&
      Number.isFinite(item.endTime) &&
      startTime !== null &&
      item.endTime >= startTime
        ? item.endTime
        : undefined;
    const speaker =
      typeof item.speaker === 'string' && item.speaker.trim()
        ? item.speaker.trim().slice(0, MAX_SPEAKER_LENGTH)
        : undefined;

    if (startTime !== null) {
      hasTimedCue = true;
    }

    cues.push({
      startTime,
      ...(endTime !== undefined ? { endTime } : {}),
      ...(speaker ? { speaker } : {}),
      text,
    });
  }

  return {
    format: record.format as PodcastTranscriptFormat,
    timed: Boolean(record.timed) && hasTimedCue,
    cues,
  };
}

export function findActiveTranscriptCueIndex(
  cues: readonly PodcastTranscriptCue[],
  currentTime: number,
): number {
  if (cues.length === 0 || !Number.isFinite(currentTime) || currentTime < 0) {
    return -1;
  }

  let low = 0;
  let high = cues.length - 1;
  let activeIndex = -1;

  while (low <= high) {
    const mid = (low + high) >>> 1;
    const startTime = cues[mid].startTime;
    if (startTime === null) {
      // Untimed cues are ordered at the end (or all cues are untimed)
      high = mid - 1;
      continue;
    }
    if (startTime <= currentTime) {
      activeIndex = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }

  return activeIndex;
}

const MAX_CACHED_TRANSCRIPT_ENTRIES = 24;
const podcastTranscriptCache = new Map<string, PodcastTranscriptPayload>();

export function getCachedPodcastTranscript(
  cacheKey: string,
): PodcastTranscriptPayload | undefined {
  return podcastTranscriptCache.get(cacheKey);
}

export function setCachedPodcastTranscript(
  cacheKey: string,
  payload: PodcastTranscriptPayload,
): void {
  if (podcastTranscriptCache.has(cacheKey)) {
    podcastTranscriptCache.delete(cacheKey);
  }
  podcastTranscriptCache.set(cacheKey, payload);
  if (podcastTranscriptCache.size > MAX_CACHED_TRANSCRIPT_ENTRIES) {
    const oldestKey = podcastTranscriptCache.keys().next().value;
    if (oldestKey !== undefined) {
      podcastTranscriptCache.delete(oldestKey);
    }
  }
}

export function clearPodcastTranscriptCacheForTests(): void {
  podcastTranscriptCache.clear();
}
