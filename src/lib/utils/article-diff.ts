export const ARTICLE_REVISION_MIN_CHAR_DIFF = 50;
export const MAX_ARTICLE_REVISIONS_PER_ARTICLE = 5;
export const MAX_WORD_LCS_CELLS = 200_000;
export const MAX_PARAGRAPH_LCS_CELLS = 100_000;

export type DiffTokenType = 'equal' | 'added' | 'removed';

export interface DiffToken {
  type: DiffTokenType;
  text: string;
}

export interface DiffParagraph {
  tokens: DiffToken[];
  hasChanges: boolean;
}

export interface ArticleRevisionComparable {
  title?: string | null;
  summary?: string | null;
  content?: string | null;
}

const NAMED_HTML_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '\u2013',
  mdash: '\u2014',
  lsquo: '\u2018',
  rsquo: '\u2019',
  ldquo: '\u201c',
  rdquo: '\u201d',
  hellip: '\u2026',
};

const NON_TEXT_BLOCK_RE =
  /<(script|style|noscript|template|svg|math)\b[^>]*>[\s\S]*?<\/\1>/gi;
const BLOCK_BREAK_TAG_RE =
  /<\/?(?:p|div|section|article|blockquote|pre|h[1-6]|li|tr|td|th|dd|dt|figcaption|hr)\b[^>]*>|<br\s*\/?>/gi;
const HTML_TAG_RE = /<[^>]+>/g;
const HTML_ENTITY_RE = /&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]+);/gi;

function decodeHtmlEntities(input: string): string {
  if (!input.includes('&')) return input;
  return input.replace(HTML_ENTITY_RE, (full, entity: string) => {
    const lower = entity.toLowerCase();
    if (lower.startsWith('#x')) {
      const codePoint = Number.parseInt(lower.slice(2), 16);
      if (
        Number.isFinite(codePoint) &&
        codePoint >= 0 &&
        codePoint <= 0x10ffff
      ) {
        try {
          return String.fromCodePoint(codePoint);
        } catch {
          return full;
        }
      }
      return full;
    }
    if (lower.startsWith('#')) {
      const codePoint = Number.parseInt(lower.slice(1), 10);
      if (
        Number.isFinite(codePoint) &&
        codePoint >= 0 &&
        codePoint <= 0x10ffff
      ) {
        try {
          return String.fromCodePoint(codePoint);
        } catch {
          return full;
        }
      }
      return full;
    }
    return NAMED_HTML_ENTITIES[lower] ?? full;
  });
}

function collapseInlineWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

export function normalizeRevisionText(
  input: string | null | undefined,
): string {
  if (!input) return '';
  const withoutNonText = input.replace(NON_TEXT_BLOCK_RE, ' ');
  const withoutTags = withoutNonText
    .replace(BLOCK_BREAK_TAG_RE, ' ')
    .replace(HTML_TAG_RE, '');
  return collapseInlineWhitespace(decodeHtmlEntities(withoutTags));
}

export function extractNormalizedParagraphs(
  input: string | null | undefined,
): string[] {
  if (!input) return [];
  const withoutNonText = input.replace(NON_TEXT_BLOCK_RE, ' ');
  const withBreaks = withoutNonText
    .replace(/\r\n?/g, '\n')
    .replace(BLOCK_BREAK_TAG_RE, '\n\n')
    .replace(HTML_TAG_RE, '');
  const decoded = decodeHtmlEntities(withBreaks);
  const parts = decoded.split(/\n{2,}/);
  const paragraphs: string[] = [];
  for (const part of parts) {
    const normalized = collapseInlineWhitespace(part);
    if (normalized) {
      paragraphs.push(normalized);
    }
  }
  return paragraphs;
}

function tokenizeWords(text: string): string[] {
  if (!text) return [];
  return text.match(/[\p{L}\p{N}_'-]+|\s+|[^\s\p{L}\p{N}_'-]+/gu) ?? [];
}

function coalesceTokens(tokens: DiffToken[]): DiffToken[] {
  if (tokens.length <= 1) return tokens;
  const merged: DiffToken[] = [];
  for (const token of tokens) {
    if (!token.text) continue;
    const prev = merged[merged.length - 1];
    if (prev && prev.type === token.type) {
      prev.text += token.text;
    } else {
      merged.push({ type: token.type, text: token.text });
    }
  }
  return merged;
}

function computeLcsOps(
  a: readonly string[],
  b: readonly string[],
): DiffToken[] {
  const m = a.length;
  const n = b.length;
  if (m === 0 && n === 0) return [];
  if (m === 0) return [{ type: 'added', text: b.join('') }];
  if (n === 0) return [{ type: 'removed', text: a.join('') }];

  const width = n + 1;
  const dp = new Uint32Array((m + 1) * width);

  for (let i = m - 1; i >= 0; i--) {
    const rowOffset = i * width;
    const nextRowOffset = (i + 1) * width;
    const aToken = a[i];
    for (let j = n - 1; j >= 0; j--) {
      if (aToken === b[j]) {
        dp[rowOffset + j] = dp[nextRowOffset + j + 1] + 1;
      } else {
        const down = dp[nextRowOffset + j];
        const right = dp[rowOffset + j + 1];
        dp[rowOffset + j] = down >= right ? down : right;
      }
    }
  }

  const result: DiffToken[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      result.push({ type: 'equal', text: a[i] });
      i++;
      j++;
    } else if (dp[(i + 1) * width + j] >= dp[i * width + (j + 1)]) {
      result.push({ type: 'removed', text: a[i] });
      i++;
    } else {
      result.push({ type: 'added', text: b[j] });
      j++;
    }
  }
  while (i < m) {
    result.push({ type: 'removed', text: a[i] });
    i++;
  }
  while (j < n) {
    result.push({ type: 'added', text: b[j] });
    j++;
  }
  return coalesceTokens(result);
}

function splitSentences(text: string): string[] {
  if (!text) return [];
  return text.match(/[^.!?\n]+(?:[.!?]+|\n+|$)\s*/g) ?? [text];
}

function diffBoundedTokens(
  prevTokens: readonly string[],
  nextTokens: readonly string[],
  maxCells: number,
): DiffToken[] {
  let prefix = 0;
  const minLen = Math.min(prevTokens.length, nextTokens.length);
  while (prefix < minLen && prevTokens[prefix] === nextTokens[prefix]) {
    prefix++;
  }

  let suffix = 0;
  while (
    suffix < prevTokens.length - prefix &&
    suffix < nextTokens.length - prefix &&
    prevTokens[prevTokens.length - 1 - suffix] ===
      nextTokens[nextTokens.length - 1 - suffix]
  ) {
    suffix++;
  }

  const head = prefix > 0 ? prevTokens.slice(0, prefix).join('') : '';
  const tail =
    suffix > 0 ? prevTokens.slice(prevTokens.length - suffix).join('') : '';
  const midPrev = prevTokens.slice(prefix, prevTokens.length - suffix);
  const midNext = nextTokens.slice(prefix, nextTokens.length - suffix);

  const tokens: DiffToken[] = [];
  if (head) tokens.push({ type: 'equal', text: head });

  if (midPrev.length === 0 && midNext.length === 0) {
    // Nothing changed in the middle
  } else if (midPrev.length === 0) {
    tokens.push({ type: 'added', text: midNext.join('') });
  } else if (midNext.length === 0) {
    tokens.push({ type: 'removed', text: midPrev.join('') });
  } else if (midPrev.length * midNext.length <= maxCells) {
    tokens.push(...computeLcsOps(midPrev, midNext));
  } else {
    const prevMidText = midPrev.join('');
    const nextMidText = midNext.join('');
    const prevSentences = splitSentences(prevMidText);
    const nextSentences = splitSentences(nextMidText);
    if (
      prevSentences.length > 1 &&
      nextSentences.length > 1 &&
      prevSentences.length * nextSentences.length <= maxCells
    ) {
      tokens.push(...computeLcsOps(prevSentences, nextSentences));
    } else {
      tokens.push({ type: 'removed', text: prevMidText });
      tokens.push({ type: 'added', text: nextMidText });
    }
  }

  if (tail) tokens.push({ type: 'equal', text: tail });
  return coalesceTokens(tokens);
}

export function computeWordDiff(
  previousText: string | null | undefined,
  currentText: string | null | undefined,
  maxCells = MAX_WORD_LCS_CELLS,
): DiffToken[] {
  const prevNorm = normalizeRevisionText(previousText);
  const nextNorm = normalizeRevisionText(currentText);
  if (!prevNorm && !nextNorm) return [];
  if (prevNorm === nextNorm) return [{ type: 'equal', text: nextNorm }];
  if (!prevNorm) return [{ type: 'added', text: nextNorm }];
  if (!nextNorm) return [{ type: 'removed', text: prevNorm }];

  return diffBoundedTokens(
    tokenizeWords(prevNorm),
    tokenizeWords(nextNorm),
    maxCells,
  );
}

type ParagraphOp =
  | { type: 'equal'; text: string }
  | { type: 'removed'; text: string }
  | { type: 'added'; text: string };

function alignParagraphs(
  prevParagraphs: readonly string[],
  nextParagraphs: readonly string[],
): ParagraphOp[] {
  let prefix = 0;
  const minLen = Math.min(prevParagraphs.length, nextParagraphs.length);
  while (prefix < minLen && prevParagraphs[prefix] === nextParagraphs[prefix]) {
    prefix++;
  }

  let suffix = 0;
  while (
    suffix < prevParagraphs.length - prefix &&
    suffix < nextParagraphs.length - prefix &&
    prevParagraphs[prevParagraphs.length - 1 - suffix] ===
      nextParagraphs[nextParagraphs.length - 1 - suffix]
  ) {
    suffix++;
  }

  const ops: ParagraphOp[] = [];
  for (let i = 0; i < prefix; i++) {
    ops.push({ type: 'equal', text: prevParagraphs[i] });
  }

  const midPrev = prevParagraphs.slice(prefix, prevParagraphs.length - suffix);
  const midNext = nextParagraphs.slice(prefix, nextParagraphs.length - suffix);

  if (midPrev.length === 0) {
    for (const p of midNext) ops.push({ type: 'added', text: p });
  } else if (midNext.length === 0) {
    for (const p of midPrev) ops.push({ type: 'removed', text: p });
  } else if (midPrev.length * midNext.length <= MAX_PARAGRAPH_LCS_CELLS) {
    const m = midPrev.length;
    const n = midNext.length;
    const width = n + 1;
    const dp = new Uint32Array((m + 1) * width);
    for (let i = m - 1; i >= 0; i--) {
      const rowOffset = i * width;
      const nextRowOffset = (i + 1) * width;
      for (let j = n - 1; j >= 0; j--) {
        if (midPrev[i] === midNext[j]) {
          dp[rowOffset + j] = dp[nextRowOffset + j + 1] + 1;
        } else {
          const down = dp[nextRowOffset + j];
          const right = dp[rowOffset + j + 1];
          dp[rowOffset + j] = down >= right ? down : right;
        }
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (midPrev[i] === midNext[j]) {
        ops.push({ type: 'equal', text: midPrev[i] });
        i++;
        j++;
      } else if (dp[(i + 1) * width + j] >= dp[i * width + (j + 1)]) {
        ops.push({ type: 'removed', text: midPrev[i] });
        i++;
      } else {
        ops.push({ type: 'added', text: midNext[j] });
        j++;
      }
    }
    while (i < m) {
      ops.push({ type: 'removed', text: midPrev[i] });
      i++;
    }
    while (j < n) {
      ops.push({ type: 'added', text: midNext[j] });
      j++;
    }
  } else {
    for (const p of midPrev) ops.push({ type: 'removed', text: p });
    for (const p of midNext) ops.push({ type: 'added', text: p });
  }

  for (let i = prevParagraphs.length - suffix; i < prevParagraphs.length; i++) {
    ops.push({ type: 'equal', text: prevParagraphs[i] });
  }
  return ops;
}

export function computeParagraphWordDiff(
  previousContent: string | null | undefined,
  currentContent: string | null | undefined,
  maxWordCells = MAX_WORD_LCS_CELLS,
): DiffParagraph[] {
  const prevParagraphs = extractNormalizedParagraphs(previousContent);
  const nextParagraphs = extractNormalizedParagraphs(currentContent);
  if (prevParagraphs.length === 0 && nextParagraphs.length === 0) return [];

  const ops = alignParagraphs(prevParagraphs, nextParagraphs);
  const result: DiffParagraph[] = [];

  let i = 0;
  while (i < ops.length) {
    const op = ops[i];
    if (op.type === 'equal') {
      result.push({
        tokens: [{ type: 'equal', text: op.text }],
        hasChanges: false,
      });
      i++;
      continue;
    }

    const removedRun: string[] = [];
    const addedRun: string[] = [];
    while (i < ops.length && ops[i].type !== 'equal') {
      if (ops[i].type === 'removed') {
        removedRun.push(ops[i].text);
      } else {
        addedRun.push(ops[i].text);
      }
      i++;
    }

    const pairCount = Math.min(removedRun.length, addedRun.length);
    for (let k = 0; k < pairCount; k++) {
      const tokens = diffBoundedTokens(
        tokenizeWords(removedRun[k]),
        tokenizeWords(addedRun[k]),
        maxWordCells,
      );
      result.push({
        tokens,
        hasChanges: tokens.some((token) => token.type !== 'equal'),
      });
    }
    for (let k = pairCount; k < removedRun.length; k++) {
      result.push({
        tokens: [{ type: 'removed', text: removedRun[k] }],
        hasChanges: true,
      });
    }
    for (let k = pairCount; k < addedRun.length; k++) {
      result.push({
        tokens: [{ type: 'added', text: addedRun[k] }],
        hasChanges: true,
      });
    }
  }

  return result;
}

export function measureNormalizedTextDiffChars(
  previousContent: string | null | undefined,
  currentContent: string | null | undefined,
  shortCircuitThreshold = ARTICLE_REVISION_MIN_CHAR_DIFF,
): number {
  const prevNorm = normalizeRevisionText(previousContent);
  const nextNorm = normalizeRevisionText(currentContent);
  if (prevNorm === nextNorm) return 0;

  const lengthDelta = Math.abs(nextNorm.length - prevNorm.length);
  if (lengthDelta > shortCircuitThreshold) {
    return lengthDelta;
  }

  const tokens = diffBoundedTokens(
    tokenizeWords(prevNorm),
    tokenizeWords(nextNorm),
    MAX_WORD_LCS_CELLS,
  );
  let addedChars = 0;
  let removedChars = 0;
  for (const token of tokens) {
    if (token.type === 'added') {
      addedChars += token.text.length;
    } else if (token.type === 'removed') {
      removedChars += token.text.length;
    }
  }
  return Math.max(addedChars, removedChars);
}

function isPlaceholderTitleText(normalizedTitle: string): boolean {
  return !normalizedTitle || normalizedTitle.toLowerCase() === 'untitled';
}

export function shouldRecordArticleRevision(
  previous: ArticleRevisionComparable,
  next: ArticleRevisionComparable,
  minCharDiff = ARTICLE_REVISION_MIN_CHAR_DIFF,
): boolean {
  const prevTitle = normalizeRevisionText(previous.title);
  const nextTitle = normalizeRevisionText(next.title);
  if (
    !isPlaceholderTitleText(prevTitle) &&
    !isPlaceholderTitleText(nextTitle) &&
    prevTitle !== nextTitle
  ) {
    return true;
  }

  const prevBody = previous.content || previous.summary || '';
  const nextBody = next.content || next.summary || '';
  const diffChars = measureNormalizedTextDiffChars(
    prevBody,
    nextBody,
    minCharDiff,
  );
  return diffChars > minCharDiff;
}
