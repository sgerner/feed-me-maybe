import {
  decodeHtmlEntities,
  isHtmlWhitespace,
  isUsableImageSrc,
  parseOpeningTagAttributes,
  resolveHtmlUrl,
  scanNamedOpeningTags,
  stripDoctypeDeclarations,
  stripHtmlComments,
} from '#lib/utils/format.ts';

type ArticleImageSource = 'hero' | 'content';

export type ArticleImage = {
  src: string;
  alt: string;
  source: ArticleImageSource;
};

function normalizeImageUrl(candidate: string, baseUrl: string): string | null {
  const trimmed = candidate.trim();
  if (!isUsableImageSrc(trimmed)) {
    return null;
  }
  return resolveHtmlUrl(trimmed, baseUrl) ?? null;
}

function isLineTerminatorCode(code: number): boolean {
  return code === 10 || code === 13 || code === 0x2028 || code === 0x2029;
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

function scanEscapedImgTagEnd(
  text: string,
  startIndex: number,
  lineEnd: number,
): { tagEnd: number; nextIndex: number } {
  let quote = '';
  for (let i = startIndex; i < lineEnd; i++) {
    const ch = text[i];
    if (quote !== '') {
      if (quote.length === 1) {
        if (ch === quote) quote = '';
      } else if (ch === '&' && matchesAsciiEntityAt(text, i, lineEnd, quote)) {
        quote = '';
        i += quote.length - 1;
      }
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '&') {
      if (matchesAsciiEntityAt(text, i, lineEnd, '&quot;')) {
        quote = '&quot;';
        i += 5;
      } else if (matchesAsciiEntityAt(text, i, lineEnd, '&apos;')) {
        quote = '&apos;';
        i += 5;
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

function acceptUsableImgCandidateAttr(name: string, value: string): boolean {
  if (
    name === 'src' ||
    name === 'data-src' ||
    name === 'data-lazy-src' ||
    name === 'data-original'
  ) {
    return isUsableImageSrc(value);
  }
  return true;
}

function scanHtmlImgCandidates(
  rawText: string,
  onCandidate: (src: string, alt: string) => boolean,
): boolean {
  const withDecodedImgTags = decodeEscapedImgTags(rawText);
  const cleanedHtml =
    withDecodedImgTags.indexOf('<!') === -1
      ? withDecodedImgTags
      : stripDoctypeDeclarations(stripHtmlComments(withDecodedImgTags));

  let keepScanning = true;
  scanNamedOpeningTags(cleanedHtml, 'img', (attrSource) => {
    if (!attrSource) return;
    const attrs = parseOpeningTagAttributes(attrSource, {
      acceptValue: acceptUsableImgCandidateAttr,
    });
    const src =
      attrs.src ||
      attrs['data-src'] ||
      attrs['data-lazy-src'] ||
      attrs['data-original'];
    if (src && !onCandidate(src.trim(), attrs.alt ?? '')) {
      keepScanning = false;
      return false;
    }
  });

  return keepScanning;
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
  text: string,
  onCandidate: (src: string, alt: string) => boolean,
): boolean {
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
      const decodedSrc = decodeHtmlEntities(text.slice(srcStart, srcEnd));
      cursor = srcEnd + 1;
      if (
        isUsableImageSrc(decodedSrc) &&
        !onCandidate(
          decodedSrc.trim(),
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
      const decodedSrc = decodeHtmlEntities(text.slice(srcStart, srcEnd));
      cursor = closeQuote + 2;
      if (
        isUsableImageSrc(decodedSrc) &&
        !onCandidate(
          decodedSrc.trim(),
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

function extractImageCandidates(text: string): { src: string; alt: string }[] {
  const candidates: { src: string; alt: string }[] = [];

  scanHtmlImgCandidates(text, (src, alt) => {
    candidates.push({ src, alt });
    return true;
  });

  scanMarkdownImgCandidates(text, (src, alt) => {
    candidates.push({ src, alt });
    return true;
  });

  return candidates;
}

export function extractFirstContentImageSrc(
  content: string | null | undefined,
): string | null {
  if (!content) return null;

  let firstSrc: string | null = null;
  const captureFirst = (src: string): boolean => {
    firstSrc = src;
    return false;
  };

  if (!scanHtmlImgCandidates(content, captureFirst) && firstSrc) {
    return firstSrc;
  }

  if (!scanMarkdownImgCandidates(content, captureFirst) && firstSrc) {
    return firstSrc;
  }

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
    const normalized = normalizeImageUrl(candidate, options.articleUrl);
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

  push(
    options.heroUrl ? decodeHtmlEntities(options.heroUrl) : undefined,
    'hero',
  );

  if (options.content) {
    for (const candidate of extractImageCandidates(options.content)) {
      push(candidate.src, 'content', candidate.alt);
    }
  }

  return images;
}
