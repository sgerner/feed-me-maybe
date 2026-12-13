import { decodeHtmlEntities, stripHtmlToText } from '#lib/utils/format.ts';

export const MAX_DERIVED_HEADLINE_LENGTH = 90;

const MIN_SHORT_LINE_LENGTH = 15;
const MIN_SENTENCE_LENGTH = 20;
const MIN_CJK_SENTENCE_LENGTH = 10;
const MIN_WORD_BOUNDARY_RATIO = 0.55;

const COMMON_ABBREVIATIONS = new Set([
  'dr',
  'mr',
  'mrs',
  'ms',
  'prof',
  'sr',
  'jr',
  'st',
  'vs',
  'etc',
  'eg',
  'ie',
  'no',
  'vol',
  'fig',
  'al',
  'inc',
  'ltd',
  'co',
]);

const CJK_CHAR_RE =
  /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/;
const CJK_SENTENCE_END_RE = /[。！？]/;
const LATIN_SENTENCE_END_RE = /[.!?]/;
const CLOSING_PUNCTUATION_RE = /^["'”’)\]]/;
const BOUNDARY_AFTER_PREFIX_RE = /^[\s.,;:!?—–\-)\]”’"']/;

export interface DeriveItemHeadlineInput {
  title?: string | null;
  summaryHtml?: string | null;
  contentHtml?: string | null;
  summaryPlain?: string | null;
  contentPlain?: string | null;
  author?: string | null;
  url?: string | null;
  maxLength?: number;
}

let cachedSegmenter: Intl.Segmenter | null | undefined;

function getGraphemeSegmenter(): Intl.Segmenter | null {
  if (cachedSegmenter !== undefined) return cachedSegmenter;
  try {
    cachedSegmenter =
      typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
        ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
        : null;
  } catch {
    cachedSegmenter = null;
  }
  return cachedSegmenter;
}

function splitGraphemes(text: string): string[] {
  const segmenter = getGraphemeSegmenter();
  if (segmenter) {
    const clusters: string[] = [];
    for (const { segment } of segmenter.segment(text)) {
      clusters.push(segment);
    }
    return clusters;
  }
  return Array.from(text);
}

function extractLinesFromHtml(raw: string): string[] {
  if (!raw) return [];
  const withLineBreaks = raw
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<hr\s*\/?>/gi, '\n')
    .replace(
      /<\/(?:p|div|li|blockquote|h[1-6]|tr|section|article|header|footer|pre)>/gi,
      '\n',
    )
    .replace(/<[^>]+>/g, ' ');

  const decoded = decodeHtmlEntities(withLineBreaks);
  return decoded
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[\t\f\v\u00a0 ]+/g, ' ').trim())
    .filter((line) => line.length > 0);
}

function isAbbreviationBeforePeriod(
  text: string,
  periodIndex: number,
): boolean {
  const before = text.slice(0, periodIndex);
  const match = before.match(/(?:^|[\s(["'“‘])([A-Za-z.]+)$/);
  if (!match) return false;
  const token = match[1];
  if (token.length === 1) return true;
  if (/^(?:[A-Za-z]\.)+[A-Za-z]?$/.test(token)) return true;
  const cleaned = token.replace(/\./g, '').toLowerCase();
  return COMMON_ABBREVIATIONS.has(cleaned);
}

function findFirstSentenceEnd(text: string, maxLength: number): number {
  const graphemes = splitGraphemes(text);
  const limit = Math.min(graphemes.length, maxLength);
  let charOffset = 0;

  for (let i = 0; i < limit; i++) {
    const g = graphemes[i];
    const nextCharOffset = charOffset + g.length;
    const graphemeCount = i + 1;

    if (CJK_SENTENCE_END_RE.test(g)) {
      let endIdx = nextCharOffset;
      let endCount = graphemeCount;
      while (
        endCount < limit &&
        CLOSING_PUNCTUATION_RE.test(graphemes[endCount])
      ) {
        endIdx += graphemes[endCount].length;
        endCount += 1;
      }
      if (endCount >= MIN_CJK_SENTENCE_LENGTH) {
        return endIdx;
      }
    } else if (LATIN_SENTENCE_END_RE.test(g)) {
      let endIdx = nextCharOffset;
      let endCount = graphemeCount;
      while (
        endCount < limit &&
        CLOSING_PUNCTUATION_RE.test(graphemes[endCount])
      ) {
        endIdx += graphemes[endCount].length;
        endCount += 1;
      }

      const followedByBreak =
        endCount >= graphemes.length || /^\s$/.test(graphemes[endCount]);
      if (
        followedByBreak &&
        endCount >= MIN_SENTENCE_LENGTH &&
        (g !== '.' || !isAbbreviationBeforePeriod(text, charOffset))
      ) {
        return endIdx;
      }
    }

    charOffset = nextCharOffset;
  }

  return -1;
}

function clipOnWordBoundary(text: string, maxLength: number): string {
  const graphemes = splitGraphemes(text);
  if (graphemes.length <= maxLength) return text;

  const budget = Math.max(1, maxLength - 1);
  const minWordCutoff = Math.floor(budget * MIN_WORD_BOUNDARY_RATIO);

  let breakIndex = -1;
  for (let i = budget; i >= minWordCutoff; i--) {
    if (/^\s$/.test(graphemes[i])) {
      breakIndex = i;
      break;
    }
  }

  const sliceEnd = breakIndex > 0 ? breakIndex : budget;
  const clipped = graphemes
    .slice(0, sliceEnd)
    .join('')
    .replace(/[\s,;:\-–—]+$/u, '');

  if (!clipped) {
    return `${graphemes.slice(0, budget).join('').trimEnd()}…`;
  }
  return `${clipped}…`;
}

function extractHostLabel(rawUrl: string | null | undefined): string {
  if (!rawUrl) return '';
  try {
    const parsed = new URL(rawUrl);
    return parsed.hostname.replace(/^www\./i, '').trim();
  } catch {
    return '';
  }
}

export function deriveItemHeadline(input: DeriveItemHeadlineInput): string {
  const explicitTitle = (input.title ?? '').trim();
  if (explicitTitle) return explicitTitle;

  const maxLength = Math.max(
    10,
    input.maxLength ?? MAX_DERIVED_HEADLINE_LENGTH,
  );

  const candidates: string[][] = [];
  for (const rawHtml of [input.summaryHtml, input.contentHtml]) {
    const lines = rawHtml ? extractLinesFromHtml(rawHtml) : [];
    if (lines.length > 0) {
      candidates.push(lines);
      break;
    }
  }
  if (candidates.length === 0) {
    for (const plain of [input.summaryPlain, input.contentPlain]) {
      if (!plain) continue;
      const lines = decodeHtmlEntities(plain)
        .replace(/\r\n?/g, '\n')
        .split('\n')
        .map((line) => line.replace(/[\t\f\v\u00a0 ]+/g, ' ').trim())
        .filter((line) => line.length > 0);
      if (lines.length > 0) {
        candidates.push(lines);
        break;
      }
    }
  }

  if (candidates.length > 0) {
    const lines = candidates[0];
    const firstLine = lines[0];
    const firstLineLen = splitGraphemes(firstLine).length;
    const minLineThreshold = CJK_CHAR_RE.test(firstLine)
      ? MIN_CJK_SENTENCE_LENGTH
      : MIN_SHORT_LINE_LENGTH;

    if (
      lines.length > 1 &&
      firstLineLen >= minLineThreshold &&
      firstLineLen <= maxLength
    ) {
      const sentenceEnd = findFirstSentenceEnd(firstLine, maxLength);
      if (sentenceEnd > 0 && sentenceEnd < firstLine.length) {
        return firstLine.slice(0, sentenceEnd).trim();
      }
      return firstLine;
    }

    const collapsed = lines.join(' ').replace(/\s+/g, ' ').trim();
    const collapsedLen = splitGraphemes(collapsed).length;
    const sentenceEnd = findFirstSentenceEnd(collapsed, maxLength);
    if (sentenceEnd > 0 && sentenceEnd < collapsed.length) {
      return collapsed.slice(0, sentenceEnd).trim();
    }
    if (collapsedLen <= maxLength) {
      return collapsed;
    }
    return clipOnWordBoundary(collapsed, maxLength);
  }

  const author = (input.author ?? '').replace(/\s+/g, ' ').trim();
  if (author) {
    return clipOnWordBoundary(`Post by ${author}`, maxLength);
  }

  const host = extractHostLabel(input.url);
  if (host) {
    return clipOnWordBoundary(`Post from ${host}`, maxLength);
  }

  return 'Untitled';
}

function escapeHtmlText(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function normalizePlainForCompare(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function hasValidPrefixBoundary(
  prefix: string,
  remainder: string,
  fromEllipsis: boolean,
): boolean {
  if (!remainder) return true;
  if (fromEllipsis) return true;
  if (BOUNDARY_AFTER_PREFIX_RE.test(remainder)) return true;
  const lastChar = prefix.slice(-1);
  if (CJK_SENTENCE_END_RE.test(lastChar) || CJK_CHAR_RE.test(lastChar)) {
    return true;
  }
  return false;
}

export function deduplicateCardSummary(
  title: string | null | undefined,
  formattedSummaryHtml: string,
): string {
  if (!formattedSummaryHtml) return '';

  const normalizedTitle = normalizePlainForCompare(title ?? '');
  if (!normalizedTitle || normalizedTitle.toLowerCase() === 'untitled') {
    return formattedSummaryHtml;
  }

  const summaryPlain = normalizePlainForCompare(
    decodeHtmlEntities(stripHtmlToText(formattedSummaryHtml)),
  );
  if (!summaryPlain) return '';

  if (summaryPlain.toLowerCase() === normalizedTitle.toLowerCase()) {
    return '';
  }

  const ellipsisMatch = normalizedTitle.match(/(?:…|\.{3})$/);
  const hasEllipsis = Boolean(ellipsisMatch);
  const matchPrefix = hasEllipsis
    ? normalizedTitle.slice(0, -ellipsisMatch![0].length).trimEnd()
    : normalizedTitle;

  if (!matchPrefix || summaryPlain.length < matchPrefix.length) {
    return formattedSummaryHtml;
  }

  const summaryHead = summaryPlain.slice(0, matchPrefix.length);
  if (summaryHead.toLowerCase() !== matchPrefix.toLowerCase()) {
    return formattedSummaryHtml;
  }

  const rawRemainder = summaryPlain.slice(matchPrefix.length);
  if (!hasValidPrefixBoundary(matchPrefix, rawRemainder, hasEllipsis)) {
    return formattedSummaryHtml;
  }

  const trimmedRemainder = rawRemainder.trim();
  if (!trimmedRemainder) {
    return '';
  }

  if (hasEllipsis) {
    const startsWithSpace = /^\s/.test(rawRemainder);
    const continuation = startsWithSpace
      ? `… ${trimmedRemainder}`
      : `…${trimmedRemainder}`;
    return escapeHtmlText(continuation);
  }

  return escapeHtmlText(trimmedRemainder);
}
