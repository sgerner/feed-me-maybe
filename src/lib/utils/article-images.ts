type ArticleImageSource = 'hero' | 'content';

export type ArticleImage = {
  src: string;
  alt: string;
  source: ArticleImageSource;
};

function decodeHtmlEntities(text: string): string {
  const entities: Record<string, string> = {
    '&amp;': '&',
    '&lt;': '<',
    '&gt;': '>',
    '&quot;': '"',
    '&#x27;': "'",
    '&#39;': "'",
    '&#x2f;': '/',
    '&#47;': '/',
    '&nbsp;': ' ',
  };
  return text.replace(
    /&(?:amp|lt|gt|quot|nbsp|#x27|#39|#x2F|#47);/gi,
    (match) => entities[match.toLowerCase()] ?? match,
  );
}

function isPlaceholderImageSrc(value: string | undefined): boolean {
  if (!value) return true;
  const trimmed = decodeHtmlEntities(value).trim();
  return !trimmed || /^(?:data:|blob:|about:)/i.test(trimmed);
}

function normalizeImageUrl(candidate: string, baseUrl: string): string | null {
  const trimmed = decodeHtmlEntities(candidate).trim();
  if (!trimmed) return null;
  if (
    trimmed.startsWith('#') ||
    /^(?:javascript:|data:|blob:|about:|mailto:|tel:)/i.test(trimmed)
  ) {
    return null;
  }

  if (trimmed.startsWith('//')) {
    if (baseUrl) {
      try {
        return new URL(trimmed, baseUrl).href;
      } catch {
        // Fall through to https upgrade
      }
    }
    try {
      return new URL(`https:${trimmed}`).href;
    } catch {
      return null;
    }
  }

  try {
    return new URL(trimmed, baseUrl).href;
  } catch {
    return trimmed;
  }
}

function isWhitespaceCode(code: number): boolean {
  if (code === 32 || (code >= 9 && code <= 13)) return true;
  if (code < 128) return false;
  return /\s/.test(String.fromCharCode(code));
}

function isLineTerminatorCode(code: number): boolean {
  return code === 10 || code === 13 || code === 0x2028 || code === 0x2029;
}

function isTagDelimiterAfterImg(code: number): boolean {
  return code === 47 || isWhitespaceCode(code);
}

function isAttrNameCode(code: number): boolean {
  return (
    (code >= 97 && code <= 122) ||
    (code >= 65 && code <= 90) ||
    (code >= 48 && code <= 57) ||
    code === 95 ||
    code === 58 ||
    code === 45
  );
}

function isEscapedImgPrefix(text: string, index: number): boolean {
  if (index + 7 >= text.length) return false;
  return (
    text.charCodeAt(index) === 38 &&
    (text.charCodeAt(index + 1) | 32) === 108 &&
    (text.charCodeAt(index + 2) | 32) === 116 &&
    text.charCodeAt(index + 3) === 59 &&
    (text.charCodeAt(index + 4) | 32) === 105 &&
    (text.charCodeAt(index + 5) | 32) === 109 &&
    (text.charCodeAt(index + 6) | 32) === 103 &&
    isTagDelimiterAfterImg(text.charCodeAt(index + 7))
  );
}

function isRawImgPrefix(html: string, index: number): boolean {
  if (index + 4 >= html.length) return false;
  return (
    html.charCodeAt(index) === 60 &&
    (html.charCodeAt(index + 1) | 32) === 105 &&
    (html.charCodeAt(index + 2) | 32) === 109 &&
    (html.charCodeAt(index + 3) | 32) === 103 &&
    isTagDelimiterAfterImg(html.charCodeAt(index + 4))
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

function findNextEscapedGt(text: string, fromIndex: number): number {
  let pos = fromIndex;
  const limit = text.length - 4;
  while (pos <= limit) {
    const amp = text.indexOf('&', pos);
    if (amp === -1 || amp > limit) return -1;
    if (
      (text.charCodeAt(amp + 1) | 32) === 103 &&
      (text.charCodeAt(amp + 2) | 32) === 116 &&
      text.charCodeAt(amp + 3) === 59
    ) {
      return amp;
    }
    pos = amp + 1;
  }
  return -1;
}

function decodeEscapedImgTags(text: string): string {
  let firstAmp = text.indexOf('&');
  if (firstAmp === -1) return text;

  const chunks: string[] = [];
  let lastEmit = 0;
  let cursor = firstAmp;
  let lineEnd = -1;
  let nextGtPos = -1;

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

    const gtSearchStart = amp + 7;
    if (nextGtPos < gtSearchStart) {
      nextGtPos = findNextEscapedGt(
        text,
        Math.max(gtSearchStart, nextGtPos + 1),
      );
      if (nextGtPos === -1) {
        break;
      }
    }

    if (nextGtPos >= lineEnd) {
      cursor = lineEnd < text.length ? lineEnd + 1 : text.length;
      continue;
    }

    const tagEnd = nextGtPos + 4;
    if (amp > lastEmit) {
      chunks.push(text.slice(lastEmit, amp));
    }
    chunks.push(decodeHtmlEntities(text.slice(amp, tagEnd)));
    lastEmit = tagEnd;
    cursor = tagEnd;
  }

  if (lastEmit === 0) return text;
  if (lastEmit < text.length) {
    chunks.push(text.slice(lastEmit));
  }
  return chunks.join('');
}

function parseImgTagAttributes(
  html: string,
  startIndex: number,
  endIndex: number,
): Map<string, string> {
  const attrs = new Map<string, string>();
  let pos = startIndex;

  while (pos < endIndex) {
    while (
      pos < endIndex &&
      (isWhitespaceCode(html.charCodeAt(pos)) || html.charCodeAt(pos) === 47)
    ) {
      pos++;
    }
    if (pos >= endIndex) break;

    const nameStart = pos;
    while (pos < endIndex && isAttrNameCode(html.charCodeAt(pos))) {
      pos++;
    }
    if (pos === nameStart) {
      const ch = html[pos];
      if (ch === '"' || ch === "'") {
        pos++;
        while (pos < endIndex && html[pos] !== ch) pos++;
        if (pos < endIndex) pos++;
      } else {
        pos++;
      }
      continue;
    }

    const name = html.slice(nameStart, pos).toLowerCase();
    while (pos < endIndex && isWhitespaceCode(html.charCodeAt(pos))) {
      pos++;
    }
    if (pos >= endIndex || html.charCodeAt(pos) !== 61) {
      continue;
    }

    pos++; // skip '='
    while (pos < endIndex && isWhitespaceCode(html.charCodeAt(pos))) {
      pos++;
    }
    if (pos >= endIndex) break;

    const quote = html[pos];
    if (quote === '"' || quote === "'") {
      pos++;
      const valueStart = pos;
      while (pos < endIndex && html[pos] !== quote) {
        pos++;
      }
      attrs.set(name, html.slice(valueStart, pos));
      if (pos < endIndex) pos++;
    } else {
      const valueStart = pos;
      while (
        pos < endIndex &&
        !isWhitespaceCode(html.charCodeAt(pos)) &&
        html[pos] !== '"' &&
        html[pos] !== "'"
      ) {
        pos++;
      }
      let valueEnd = pos;
      if (valueEnd === endIndex && html.charCodeAt(valueEnd - 1) === 47) {
        valueEnd--;
      }
      if (valueEnd > valueStart) {
        attrs.set(name, html.slice(valueStart, valueEnd));
      }
    }
  }

  return attrs;
}

function selectAttrCandidateSrc(attrs: Map<string, string>): string | null {
  const candidates = [
    attrs.get('src'),
    attrs.get('data-src'),
    attrs.get('data-lazy-src'),
    attrs.get('data-original'),
  ];
  for (const candidate of candidates) {
    if (candidate && !isPlaceholderImageSrc(candidate)) {
      return candidate;
    }
  }
  return null;
}

function scanHtmlImgCandidates(
  html: string,
  onCandidate: (src: string, rawAlt: string) => boolean,
): boolean {
  let cursor = 0;

  while (cursor < html.length) {
    const lt = html.indexOf('<', cursor);
    if (lt === -1 || lt + 4 >= html.length) break;

    if (!isRawImgPrefix(html, lt)) {
      cursor = lt + 1;
      continue;
    }

    let i = lt + 4;
    let quote: '"' | "'" | null = null;
    let tagEnd = -1;
    let restartAt = -1;

    while (i < html.length) {
      const ch = html[i];
      if (quote !== null) {
        if (ch === quote) quote = null;
        i++;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
        i++;
      } else if (ch === '<') {
        restartAt = i;
        break;
      } else if (ch === '>') {
        tagEnd = i;
        break;
      } else {
        i++;
      }
    }

    if (restartAt !== -1) {
      cursor = restartAt;
      continue;
    }
    if (tagEnd === -1) {
      // EOF reached before an unquoted '>'
      break;
    }

    cursor = tagEnd + 1;
    const attrs = parseImgTagAttributes(html, lt + 4, tagEnd);
    const src = selectAttrCandidateSrc(attrs);
    if (src && !onCandidate(src, attrs.get('alt') ?? '')) {
      return false;
    }
  }

  return true;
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
  onCandidate: (src: string, rawAlt: string) => boolean,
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
      if (code === 41 || isWhitespaceCode(code)) {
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
      const src = text.slice(srcStart, srcEnd);
      cursor = srcEnd + 1;
      if (
        !isPlaceholderImageSrc(src) &&
        !onCandidate(src, text.slice(open + 2, closeBracket))
      ) {
        return false;
      }
      continue;
    }

    let wsEnd = srcEnd;
    while (wsEnd < text.length && isWhitespaceCode(text.charCodeAt(wsEnd))) {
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
      const src = text.slice(srcStart, srcEnd);
      cursor = closeQuote + 2;
      if (
        !isPlaceholderImageSrc(src) &&
        !onCandidate(src, text.slice(open + 2, closeBracket))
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
  const html = decodeEscapedImgTags(text);

  scanHtmlImgCandidates(html, (src, rawAlt) => {
    candidates.push({ src, alt: decodeHtmlEntities(rawAlt) });
    return true;
  });

  scanMarkdownImgCandidates(text, (src, rawAlt) => {
    candidates.push({ src, alt: decodeHtmlEntities(rawAlt) });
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
    firstSrc = decodeHtmlEntities(src).trim();
    return false;
  };

  const html = decodeEscapedImgTags(content);
  if (!scanHtmlImgCandidates(html, captureFirst) && firstSrc) {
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

  push(options.heroUrl, 'hero');

  if (options.content) {
    for (const candidate of extractImageCandidates(options.content)) {
      push(candidate.src, 'content', candidate.alt);
    }
  }

  return images;
}
