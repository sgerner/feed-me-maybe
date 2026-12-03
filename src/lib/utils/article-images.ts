import {
  decodeHtmlEntities,
  isHtmlOpenTagDelimiter,
  isHtmlWhitespace,
  isUsableImageSrc,
  parseOpeningTagAttributes,
  resolveHtmlUrl,
  scanOpeningTagEnd,
  stripDoctypeDeclarations,
  stripHtmlComments,
  toAsciiLowerCase,
} from '#lib/utils/format.ts';

type ArticleImageSource = 'hero' | 'content';

export type ArticleImage = {
  src: string;
  alt: string;
  source: ArticleImageSource;
};

const NON_CONTENT_TAGS = new Set([
  'script',
  'style',
  'textarea',
  'option',
  'noscript',
  'template',
  'iframe',
  'object',
  'embed',
  'svg',
  'math',
  'code',
  'pre',
]);

const RAW_TEXT_NON_CONTENT_TAGS = new Set(['script', 'style', 'textarea']);

function normalizeImageUrl(candidate: string, baseUrl: string): string | null {
  const trimmed = decodeHtmlEntities(candidate).trim();
  if (!isUsableImageSrc(trimmed)) {
    return null;
  }
  const resolved = resolveHtmlUrl(trimmed, baseUrl);
  if (!resolved || !isUsableImageSrc(resolved)) {
    return null;
  }
  try {
    const parsed = new URL(resolved);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
      ? parsed.href
      : null;
  } catch {
    return /^[a-z][a-z0-9+.-]*:/i.test(resolved) ? null : resolved;
  }
}

function isLineTerminatorCode(code: number): boolean {
  return code === 10 || code === 13 || code === 0x2028 || code === 0x2029;
}

function isAsciiAlphaCode(code: number): boolean {
  return (code >= 97 && code <= 122) || (code >= 65 && code <= 90);
}

function isTagNameCharCode(code: number): boolean {
  return (
    isAsciiAlphaCode(code) ||
    (code >= 48 && code <= 57) ||
    code === 45 ||
    code === 58
  );
}

function isEscapedImgPrefix(text: string, index: number): boolean {
  if (index + 7 >= text.length) return false;
  const boundary = text[index + 7];
  return (
    text.charCodeAt(index) === 38 &&
    (text.charCodeAt(index + 1) | 32) === 108 &&
    (text.charCodeAt(index + 2) | 32) === 116 &&
    text.charCodeAt(index + 3) === 59 &&
    (text.charCodeAt(index + 4) | 32) === 105 &&
    (text.charCodeAt(index + 5) | 32) === 109 &&
    (text.charCodeAt(index + 6) | 32) === 103 &&
    (boundary === '/' || isHtmlWhitespace(boundary))
  );
}

function findLineEnd(text: string, fromIndex: number): number {
  for (let i = fromIndex; i < text.length; i++) {
    if (isLineTerminatorCode(text.charCodeAt(i))) {
      return i;
    }
  }
  return text.length;
}

function matchesAsciiEntityAt(
  text: string,
  index: number,
  endIndex: number,
  entity: string,
): boolean {
  if (index + entity.length > endIndex) return false;
  for (let offset = 0; offset < entity.length; offset++) {
    if ((text.charCodeAt(index + offset) | 32) !== entity.charCodeAt(offset)) {
      return false;
    }
  }
  return true;
}

function matchEscapedQuoteEntityAt(
  text: string,
  index: number,
  endIndex: number,
): { quoteKind: '&quot;' | '&apos;'; length: number } | null {
  if (matchesAsciiEntityAt(text, index, endIndex, '&quot;')) {
    return { quoteKind: '&quot;', length: 6 };
  }
  if (matchesAsciiEntityAt(text, index, endIndex, '&apos;')) {
    return { quoteKind: '&apos;', length: 6 };
  }
  if (index + 3 >= endIndex || text.charCodeAt(index + 1) !== 35) {
    return null;
  }

  let cursor = index + 2;
  let radix = 10;
  if (cursor < endIndex && (text.charCodeAt(cursor) | 32) === 120) {
    radix = 16;
    cursor++;
  }
  const digitStart = cursor;
  let value = 0;
  while (cursor < endIndex && cursor - digitStart < 8) {
    const code = text.charCodeAt(cursor);
    let digit = -1;
    if (code >= 48 && code <= 57) {
      digit = code - 48;
    } else if (radix === 16) {
      const lower = code | 32;
      if (lower >= 97 && lower <= 102) {
        digit = lower - 87;
      }
    }
    if (digit === -1) break;
    value = value * radix + digit;
    cursor++;
  }

  if (
    cursor === digitStart ||
    cursor >= endIndex ||
    text.charCodeAt(cursor) !== 59
  ) {
    return null;
  }
  if (value === 34) {
    return { quoteKind: '&quot;', length: cursor - index + 1 };
  }
  if (value === 39) {
    return { quoteKind: '&apos;', length: cursor - index + 1 };
  }
  return null;
}

function scanEscapedImgTagEnd(
  text: string,
  startIndex: number,
  lineEnd: number,
): { tagEnd: number; nextIndex: number } {
  let quote: '' | '"' | "'" | '&quot;' | '&apos;' = '';
  for (let i = startIndex; i < lineEnd; i++) {
    const ch = text[i];
    if (quote !== '') {
      if (quote.length === 1) {
        if (ch === quote) quote = '';
      } else if (ch === '&') {
        const entityQuote = matchEscapedQuoteEntityAt(text, i, lineEnd);
        if (entityQuote?.quoteKind === quote) {
          quote = '';
          i += entityQuote.length - 1;
        }
      }
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '&') {
      const entityQuote = matchEscapedQuoteEntityAt(text, i, lineEnd);
      if (entityQuote) {
        quote = entityQuote.quoteKind;
        i += entityQuote.length - 1;
      } else if (matchesAsciiEntityAt(text, i, lineEnd, '&gt;')) {
        return { tagEnd: i + 4, nextIndex: i + 4 };
      } else if (matchesAsciiEntityAt(text, i, lineEnd, '&lt;')) {
        return { tagEnd: -1, nextIndex: i };
      }
    }
  }

  return {
    tagEnd: -1,
    nextIndex: lineEnd < text.length ? lineEnd + 1 : text.length,
  };
}

function decodeEscapedImgTags(text: string): string {
  let firstAmp = text.indexOf('&');
  if (firstAmp === -1) return text;

  const chunks: string[] = [];
  let lastEmit = 0;
  let cursor = firstAmp;
  let lineEnd = -1;

  while (cursor < text.length) {
    const amp = cursor === firstAmp ? firstAmp : text.indexOf('&', cursor);
    firstAmp = -1;
    if (amp === -1 || amp + 7 >= text.length) break;

    if (!isEscapedImgPrefix(text, amp)) {
      cursor = amp + 1;
      continue;
    }

    if (amp >= lineEnd) {
      lineEnd = findLineEnd(text, amp);
    }

    const { tagEnd, nextIndex } = scanEscapedImgTagEnd(text, amp + 7, lineEnd);
    cursor = nextIndex;
    if (tagEnd === -1) {
      continue;
    }

    if (amp > lastEmit) {
      chunks.push(text.slice(lastEmit, amp));
    }
    chunks.push(decodeHtmlEntities(text.slice(amp, tagEnd)));
    lastEmit = tagEnd;
  }

  if (lastEmit === 0) return text;
  if (lastEmit < text.length) {
    chunks.push(text.slice(lastEmit));
  }
  return chunks.join('');
}

function isSelfClosingTagRange(
  html: string,
  attrStart: number,
  tagEnd: number,
): boolean {
  let trimEnd = tagEnd;
  while (trimEnd > attrStart && isHtmlWhitespace(html[trimEnd - 1])) {
    trimEnd--;
  }
  if (trimEnd <= attrStart || html[trimEnd - 1] !== '/') {
    return false;
  }
  if (trimEnd - 1 === attrStart) {
    return true;
  }
  const prev = html[trimEnd - 2];
  return isHtmlWhitespace(prev) || prev === '"' || prev === "'";
}

function skipRawTextElement(
  html: string,
  fromIndex: number,
  lowerHtml: string,
  tagName: string,
): number {
  const closeNeedle = `</${tagName}`;
  let searchFrom = fromIndex;
  while (searchFrom < lowerHtml.length) {
    const closeStart = lowerHtml.indexOf(closeNeedle, searchFrom);
    if (closeStart === -1) {
      return html.length;
    }
    const afterName = closeStart + closeNeedle.length;
    if (afterName >= html.length) {
      return html.length;
    }
    if (!isHtmlOpenTagDelimiter(html[afterName])) {
      searchFrom = afterName;
      continue;
    }
    const { tagEnd, nextIndex } = scanOpeningTagEnd(html, afterName, {
      restartOnUnquotedLt: false,
    });
    return tagEnd === -1 ? html.length : nextIndex;
  }
  return html.length;
}

function scanHtmlImgCandidates(
  rawText: string,
  baseUrl: string,
  onCandidate: (src: string, alt: string) => boolean,
): boolean {
  const withDecodedImgTags = decodeEscapedImgTags(rawText);
  if (withDecodedImgTags.indexOf('<') === -1) {
    return true;
  }

  const cleanedHtml =
    withDecodedImgTags.indexOf('<!') === -1
      ? withDecodedImgTags
      : stripHtmlComments(stripDoctypeDeclarations(withDecodedImgTags));
  if (cleanedHtml.indexOf('<') === -1) {
    return true;
  }

  const acceptImgCandidateAttr = (name: string, value: string): boolean => {
    if (
      name === 'src' ||
      name === 'data-src' ||
      name === 'data-lazy-src' ||
      name === 'data-original'
    ) {
      return normalizeImageUrl(value, baseUrl) !== null;
    }
    return true;
  };

  let lowerCleanedHtml: string | undefined;
  const nonContentStack: string[] = [];
  const nonContentCounts = new Map<string, number>();
  let i = 0;

  while (i < cleanedHtml.length) {
    const lt = cleanedHtml.indexOf('<', i);
    if (lt === -1 || lt + 1 >= cleanedHtml.length) {
      break;
    }

    if (cleanedHtml.startsWith('<![CDATA[', lt)) {
      i = lt + 9;
      continue;
    }

    if (cleanedHtml.charCodeAt(lt + 1) === 63) {
      const closePi = cleanedHtml.indexOf('?>', lt + 2);
      if (closePi === -1) break;
      i = closePi + 2;
      continue;
    }

    let pos = lt + 1;
    const isClosing = cleanedHtml.charCodeAt(pos) === 47;
    if (isClosing) {
      pos++;
    }
    if (
      pos >= cleanedHtml.length ||
      !isAsciiAlphaCode(cleanedHtml.charCodeAt(pos))
    ) {
      i = lt + 1;
      continue;
    }

    const nameStart = pos;
    pos++;
    while (
      pos < cleanedHtml.length &&
      isTagNameCharCode(cleanedHtml.charCodeAt(pos))
    ) {
      pos++;
    }
    if (pos >= cleanedHtml.length) {
      break;
    }
    if (!isHtmlOpenTagDelimiter(cleanedHtml[pos])) {
      i = lt + 1;
      continue;
    }

    const tagName = toAsciiLowerCase(cleanedHtml.slice(nameStart, pos));
    const attrStart = pos;
    const { tagEnd, nextIndex } = scanOpeningTagEnd(cleanedHtml, attrStart);
    i = nextIndex;
    if (tagEnd === -1) {
      continue;
    }

    const selfClosing = isSelfClosingTagRange(cleanedHtml, attrStart, tagEnd);

    if (
      nonContentStack.length === 0 &&
      RAW_TEXT_NON_CONTENT_TAGS.has(tagName)
    ) {
      if (!isClosing && !selfClosing) {
        lowerCleanedHtml ??= toAsciiLowerCase(cleanedHtml);
        i = skipRawTextElement(cleanedHtml, i, lowerCleanedHtml, tagName);
      }
      continue;
    }

    if (NON_CONTENT_TAGS.has(tagName)) {
      if (isClosing) {
        if ((nonContentCounts.get(tagName) ?? 0) > 0) {
          while (nonContentStack.length > 0) {
            const closed = nonContentStack.pop()!;
            nonContentCounts.set(
              closed,
              (nonContentCounts.get(closed) ?? 1) - 1,
            );
            if (closed === tagName) break;
          }
        }
      } else if (!selfClosing) {
        nonContentStack.push(tagName);
        nonContentCounts.set(tagName, (nonContentCounts.get(tagName) ?? 0) + 1);
      }
      continue;
    }

    if (nonContentStack.length > 0 || isClosing || tagName !== 'img') {
      continue;
    }

    const attrs = parseOpeningTagAttributes(
      cleanedHtml.slice(attrStart, tagEnd),
      { acceptValue: acceptImgCandidateAttr },
    );
    const rawSrc =
      attrs.src ||
      attrs['data-src'] ||
      attrs['data-lazy-src'] ||
      attrs['data-original'];
    if (!rawSrc) {
      continue;
    }
    const normalized = normalizeImageUrl(rawSrc, baseUrl);
    if (normalized && !onCandidate(normalized, attrs.alt ?? '')) {
      return false;
    }
  }

  return true;
}

type BacktickRun = {
  start: number;
  len: number;
  lineId: number;
};

function stripMarkdownCodeLinear(text: string): string {
  const firstTick = text.indexOf('`');
  if (firstTick === -1) return text;

  const runs: BacktickRun[] = [];
  let scanCursor = firstTick;
  let currentLineEnd = -1;
  let lineId = 0;

  while (scanCursor < text.length) {
    const tick =
      scanCursor === firstTick ? firstTick : text.indexOf('`', scanCursor);
    if (tick === -1) break;
    if (tick > currentLineEnd) {
      currentLineEnd = findLineEnd(text, tick);
      lineId++;
    }
    let end = tick + 1;
    while (end < text.length && text.charCodeAt(end) === 96) {
      end++;
    }
    runs.push({ start: tick, len: end - tick, lineId });
    scanCursor = end;
  }

  if (runs.length < 2) return text;

  const maxFenceAfter = new Int32Array(runs.length);
  const nextSameInlineOnLine = new Int32Array(runs.length).fill(-1);
  const inlineByLen = new Map<number, number>();
  let seenLineId = -1;
  let suffixMaxFence = 0;

  for (let idx = runs.length - 1; idx >= 0; idx--) {
    maxFenceAfter[idx] = suffixMaxFence;
    const run = runs[idx];
    if (run.lineId !== seenLineId) {
      inlineByLen.clear();
      seenLineId = run.lineId;
    }
    if (run.len >= 3) {
      if (run.len > suffixMaxFence) {
        suffixMaxFence = run.len;
      }
    } else {
      const nextIdx = inlineByLen.get(run.len);
      if (nextIdx !== undefined) {
        nextSameInlineOnLine[idx] = nextIdx;
      }
      inlineByLen.set(run.len, idx);
    }
  }

  const chunks: string[] = [];
  let lastEmit = 0;
  let r = 0;

  const blankCodeSpan = (openRun: BacktickRun, closeRun: BacktickRun) => {
    const blankStart = openRun.start;
    const blankEnd = closeRun.start + closeRun.len;
    if (blankStart > lastEmit) {
      chunks.push(text.slice(lastEmit, blankStart));
    }
    chunks.push(' '.repeat(blankEnd - blankStart));
    lastEmit = blankEnd;
  };

  while (r < runs.length) {
    const openRun = runs[r];
    if (openRun.len >= 3) {
      if (maxFenceAfter[r] < openRun.len) {
        r++;
        continue;
      }
      let closeIdx = r + 1;
      while (closeIdx < runs.length && runs[closeIdx].len < openRun.len) {
        closeIdx++;
      }
      if (closeIdx >= runs.length) {
        r++;
        continue;
      }
      blankCodeSpan(openRun, runs[closeIdx]);
      r = closeIdx + 1;
      continue;
    }

    const closeIdx = nextSameInlineOnLine[r];
    if (closeIdx === -1) {
      r++;
      continue;
    }
    blankCodeSpan(openRun, runs[closeIdx]);
    r = closeIdx + 1;
  }

  if (lastEmit === 0) return text;
  if (lastEmit < text.length) {
    chunks.push(text.slice(lastEmit));
  }
  return chunks.join('');
}

function isUnicodeWhitespace(code: number): boolean {
  if (code === 32 || (code >= 9 && code <= 13)) return true;
  if (code < 128) return false;
  return /\s/.test(String.fromCharCode(code));
}

function findBangBracketInRange(
  text: string,
  startIndex: number,
  endIndex: number,
): number {
  const limit = endIndex - 1;
  for (let i = startIndex; i < limit; i++) {
    if (text.charCodeAt(i) === 33 && text.charCodeAt(i + 1) === 91) {
      return i;
    }
  }
  return -1;
}

function scanMarkdownImgCandidates(
  rawText: string,
  baseUrl: string,
  onCandidate: (src: string, alt: string) => boolean,
): boolean {
  if (rawText.indexOf('![') === -1) return true;
  const withoutCode = stripMarkdownCodeLinear(rawText);
  const text =
    withoutCode.indexOf('<!') === -1
      ? withoutCode
      : stripHtmlComments(stripDoctypeDeclarations(withoutCode));
  if (text.indexOf('![') === -1) return true;

  let cursor = 0;

  while (cursor < text.length) {
    const open = text.indexOf('![', cursor);
    if (open === -1) break;

    const closeBracket = text.indexOf(']', open + 2);
    if (closeBracket === -1) {
      break;
    }

    if (
      closeBracket + 1 >= text.length ||
      text.charCodeAt(closeBracket + 1) !== 40
    ) {
      cursor = closeBracket + 1;
      continue;
    }

    const srcStart = closeBracket + 2;
    let srcEnd = srcStart;
    let lastBracketInSrc = -1;
    while (srcEnd < text.length) {
      const code = text.charCodeAt(srcEnd);
      if (code === 41 || isUnicodeWhitespace(code)) {
        break;
      }
      if (code === 93) {
        lastBracketInSrc = srcEnd;
      }
      srcEnd++;
    }

    if (srcEnd === srcStart) {
      cursor = srcStart;
      continue;
    }
    if (srcEnd >= text.length) {
      break;
    }

    const resumeInSrc = findBangBracketInRange(
      text,
      lastBracketInSrc !== -1 ? lastBracketInSrc + 1 : srcStart,
      srcEnd,
    );

    if (text.charCodeAt(srcEnd) === 41) {
      const normalized = normalizeImageUrl(
        text.slice(srcStart, srcEnd),
        baseUrl,
      );
      cursor = srcEnd + 1;
      if (
        normalized &&
        !onCandidate(
          normalized,
          decodeHtmlEntities(text.slice(open + 2, closeBracket)),
        )
      ) {
        return false;
      }
      continue;
    }

    let wsEnd = srcEnd;
    while (wsEnd < text.length && isUnicodeWhitespace(text.charCodeAt(wsEnd))) {
      wsEnd++;
    }
    if (wsEnd >= text.length) {
      if (resumeInSrc !== -1) {
        cursor = resumeInSrc;
        continue;
      }
      break;
    }

    if (text.charCodeAt(wsEnd) !== 34) {
      cursor = resumeInSrc !== -1 ? resumeInSrc : wsEnd;
      continue;
    }

    const closeQuote = text.indexOf('"', wsEnd + 1);
    if (closeQuote === -1) {
      cursor = resumeInSrc !== -1 ? resumeInSrc : wsEnd + 1;
      continue;
    }

    if (
      closeQuote + 1 < text.length &&
      text.charCodeAt(closeQuote + 1) === 41
    ) {
      const normalized = normalizeImageUrl(
        text.slice(srcStart, srcEnd),
        baseUrl,
      );
      cursor = closeQuote + 2;
      if (
        normalized &&
        !onCandidate(
          normalized,
          decodeHtmlEntities(text.slice(open + 2, closeBracket)),
        )
      ) {
        return false;
      }
      continue;
    }

    cursor = resumeInSrc !== -1 ? resumeInSrc : wsEnd + 1;
  }

  return true;
}

function scanContentImageCandidates(
  text: string,
  baseUrl: string,
  onCandidate: (src: string, alt: string) => boolean,
): boolean {
  if (!scanHtmlImgCandidates(text, baseUrl, onCandidate)) {
    return false;
  }
  return scanMarkdownImgCandidates(text, baseUrl, onCandidate);
}

export function extractFirstContentImageSrc(
  content: string | null | undefined,
  baseUrl = '',
): string | null {
  if (!content) return null;

  let firstSrc: string | null = null;
  scanContentImageCandidates(content, baseUrl, (src) => {
    firstSrc = src;
    return false;
  });
  return firstSrc;
}

export function extractArticleImages(options: {
  articleUrl: string;
  heroUrl?: string | null;
  content?: string | null;
}): ArticleImage[] {
  const images: ArticleImage[] = [];
  const seen = new Map<string, ArticleImage>();

  const push = (
    candidate: string | null | undefined,
    source: ArticleImageSource,
    alt = '',
  ) => {
    if (!candidate) return;
    const normalized =
      source === 'hero'
        ? normalizeImageUrl(candidate, options.articleUrl)
        : candidate;
    if (!normalized) return;
    const existing = seen.get(normalized);
    if (existing) {
      if (!existing.alt) existing.alt = alt;
      return;
    }
    const image = { src: normalized, source, alt };
    seen.set(normalized, image);
    images.push(image);
  };

  push(options.heroUrl, 'hero');

  if (options.content) {
    scanContentImageCandidates(
      options.content,
      options.articleUrl,
      (src, alt) => {
        push(src, 'content', alt);
        return true;
      },
    );
  }

  return images;
}
