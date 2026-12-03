import {
  decodeHtmlEntities,
  parseSrcsetCandidates,
} from '#lib/utils/format.ts';

type ArticleImageSource = 'hero' | 'content';

export type ArticleImage = {
  src: string;
  alt: string;
  caption?: string;
  linkHref?: string;
  matchUrls: string[];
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

const ESCAPED_SCANNER_TAGS = new Set([
  'img',
  'picture',
  'source',
  'figure',
  'figcaption',
  'a',
  'br',
]);

const BLOCK_BOUNDARY_TAGS = new Set([
  'article',
  'aside',
  'blockquote',
  'details',
  'footer',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'header',
  'hr',
  'li',
  'main',
  'nav',
  'ol',
  'p',
  'pre',
  'section',
  'table',
  'ul',
]);

const IMAGE_SRC_ATTRS = new Set([
  'src',
  'data-src',
  'data-lazy-src',
  'data-original',
]);

const SRCSET_ATTRS = new Set(['srcset', 'data-srcset']);

const MAX_FIGURE_STACK_DEPTH = 64;

const IMAGE_EXTENSION_RE =
  /\.(?:apng|avif|bmp|gif|heic|heif|ico|jfif|jpe?g|png|svg|tiff?|webp)$/i;

const IMAGE_FORMAT_PARAM_RE =
  /^(?:apng|avif|bmp|gif|heic|heif|jfif|jpe?g|png|svg|tiff?|webp)$/i;

const CDN_SIZING_QUERY_PARAMS = new Set([
  'ar',
  'aspect',
  'auto',
  'bg',
  'blur',
  'ch',
  'crop',
  'cs',
  'cw',
  'dpr',
  'fit',
  'fm',
  'format',
  'gravity',
  'h',
  'height',
  'ixlib',
  'lossless',
  'max-h',
  'max-height',
  'max-w',
  'max-width',
  'max_h',
  'max_height',
  'max_w',
  'max_width',
  'maxh',
  'maxheight',
  'maxw',
  'maxwidth',
  'mh',
  'min-h',
  'min-height',
  'min-w',
  'min-width',
  'min_h',
  'min_height',
  'min_w',
  'min_width',
  'minh',
  'minheight',
  'minw',
  'minwidth',
  'mw',
  'orient',
  'pad',
  'progressive',
  'q',
  'ql',
  'quality',
  'resize',
  'scale',
  'sharp',
  'sh',
  'size',
  'strip',
  'sw',
  'sz',
  'trim',
  'upscale',
  'w',
  'width',
  'zoom',
]);

const WIDTH_HINT_QUERY_PARAMS = [
  'w',
  'width',
  'max-w',
  'max-width',
  'max_w',
  'max_width',
  'maxw',
  'maxwidth',
  'mw',
  'resize',
];

function stripControlAndSpace(value: string): string {
  let out = '';
  for (let i = 0; i < value.length; i++) {
    if (value.charCodeAt(i) > 32) {
      out += value[i];
    }
  }
  return out;
}

function isPlaceholderImageSrc(value: string | undefined): boolean {
  if (!value) return true;
  const compact = stripControlAndSpace(decodeHtmlEntities(value));
  return !compact || /^(?:data:|blob:|about:)/i.test(compact);
}

function normalizeDecodedImageUrl(
  decodedCandidate: string,
  baseUrl: string,
): string | null {
  const trimmed = decodedCandidate.trim();
  if (!trimmed) return null;
  const compact = stripControlAndSpace(trimmed);
  if (
    !compact ||
    compact.startsWith('#') ||
    /^(?:javascript:|data:|blob:|about:|mailto:|tel:)/i.test(compact)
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

  if (baseUrl) {
    try {
      const parsed = new URL(trimmed, baseUrl);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return parsed.href;
      }
      return null;
    } catch {
      // Fall through when baseUrl is invalid
    }
  }

  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
      ? parsed.href
      : null;
  } catch {
    return /^[a-z][a-z0-9+.-]*:/i.test(compact) ? null : trimmed;
  }
}

export function normalizeArticleImageUrl(
  candidate: string,
  baseUrl: string,
): string | null {
  return normalizeDecodedImageUrl(decodeHtmlEntities(candidate), baseUrl);
}

function normalizeDecodedLinkUrl(
  decodedCandidate: string | undefined,
  baseUrl: string,
): string | undefined {
  if (!decodedCandidate) return undefined;
  return normalizeDecodedImageUrl(decodedCandidate, baseUrl) ?? undefined;
}

function normalizeLinkUrl(
  candidate: string | undefined,
  baseUrl: string,
): string | undefined {
  if (!candidate) return undefined;
  return normalizeDecodedLinkUrl(decodeHtmlEntities(candidate), baseUrl);
}

function isImageTargetUrl(url: string): boolean {
  try {
    const parsed = new URL(url, 'https://example.invalid');
    let pathname = parsed.pathname;
    try {
      pathname = decodeURIComponent(pathname);
    } catch {
      // Keep raw pathname when percent-encoding is malformed.
    }
    if (IMAGE_EXTENSION_RE.test(pathname)) {
      return true;
    }
    const formatParam =
      parsed.searchParams.get('format') || parsed.searchParams.get('fm');
    if (formatParam && IMAGE_FORMAT_PARAM_RE.test(formatParam.trim())) {
      return true;
    }
    return false;
  } catch {
    const withoutQuery = url.split(/[?#]/, 1)[0] ?? '';
    return IMAGE_EXTENSION_RE.test(withoutQuery);
  }
}

export function getCanonicalImageKey(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.hash = '';
    const host = parsed.hostname.toLowerCase();
    const keptParams: [string, string][] = [];
    for (const [key, value] of parsed.searchParams.entries()) {
      const lowerKey = key.toLowerCase();
      if (CDN_SIZING_QUERY_PARAMS.has(lowerKey)) continue;
      if (
        lowerKey === 's' &&
        (/^\d+(?:x\d+)?$/i.test(value) ||
          ((host === 'redd.it' || host.endsWith('.redd.it')) &&
            /^[0-9a-f]{32,64}$/i.test(value)))
      ) {
        continue;
      }
      if (
        lowerKey === 'name' &&
        /^(?:thumb|small|medium|large|orig|\d+x\d+)$/i.test(value)
      ) {
        continue;
      }
      keptParams.push([key, value]);
    }
    keptParams.sort((a, b) =>
      a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0]),
    );
    parsed.search = '';
    for (const [key, value] of keptParams) {
      parsed.searchParams.append(key, value);
    }
    return parsed.href;
  } catch {
    return url.split('#', 1)[0] ?? url;
  }
}

function extractUrlWidthHint(url: string): {
  width?: number;
  hasSizingParams: boolean;
} {
  try {
    const parsed = new URL(url);
    parsed.hash = '';
    const withoutHash = parsed.href;
    const hasSizingParams = getCanonicalImageKey(withoutHash) !== withoutHash;
    for (const param of WIDTH_HINT_QUERY_PARAMS) {
      const raw = parsed.searchParams.get(param);
      if (!raw) continue;
      const match = raw.trim().match(/^(\d+)/);
      if (match) {
        const numeric = Number.parseInt(match[1], 10);
        if (Number.isFinite(numeric) && numeric > 0) {
          return { width: numeric, hasSizingParams };
        }
      }
    }
    const nameParam = parsed.searchParams.get('name')?.toLowerCase();
    if (nameParam === 'orig' || nameParam === 'large') {
      return {
        width: nameParam === 'orig' ? 4096 : 2048,
        hasSizingParams,
      };
    }
    return { hasSizingParams };
  } catch {
    return { hasSizingParams: false };
  }
}

function shouldPreferCandidateSrc(
  currentSrc: string,
  nextSrc: string,
  nextUpgradedFromLink: boolean,
): boolean {
  if (currentSrc === nextSrc) return false;
  if (nextUpgradedFromLink) return true;
  const currentHint = extractUrlWidthHint(currentSrc);
  const nextHint = extractUrlWidthHint(nextSrc);
  if (currentHint.width !== undefined && nextHint.width !== undefined) {
    return nextHint.width > currentHint.width;
  }
  if (currentHint.hasSizingParams && !nextHint.hasSizingParams) {
    return true;
  }
  return false;
}

function uniqueUrls(urls: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const url of urls) {
    if (!url || seen.has(url)) continue;
    seen.add(url);
    out.push(url);
  }
  return out;
}

function isWhitespaceCode(code: number): boolean {
  if (code === 32 || (code >= 9 && code <= 13)) return true;
  if (code < 128) return false;
  return /\s/.test(String.fromCharCode(code));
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

function toAsciiLowerCase(value: string): string {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 65 && code <= 90) {
      return value.replace(/[A-Z]/g, (ch) =>
        String.fromCharCode(ch.charCodeAt(0) + 32),
      );
    }
  }
  return value;
}

function isAttrNameDelimiterCode(code: number): boolean {
  return (
    isWhitespaceCode(code) ||
    code === 61 ||
    code === 47 ||
    code === 62 ||
    code === 34 ||
    code === 39
  );
}

function isEscapedGtAt(text: string, index: number): boolean {
  return (
    index + 3 < text.length &&
    text.charCodeAt(index) === 38 &&
    (text.charCodeAt(index + 1) | 32) === 103 &&
    (text.charCodeAt(index + 2) | 32) === 116 &&
    text.charCodeAt(index + 3) === 59
  );
}

type EscapedEntityToken = {
  kind: 'lt' | 'gt' | 'dq' | 'sq';
  length: number;
};

function matchEscapedEntityTokenAt(
  text: string,
  index: number,
  end: number,
): EscapedEntityToken | null {
  if (index + 3 >= end || text.charCodeAt(index) !== 38) return null;

  const c1 = text.charCodeAt(index + 1);
  if (c1 === 35) {
    // Numeric entity: &#34; / &#39; / &#x22; / &#x27;
    if (index + 4 >= end) return null;
    const c2 = text.charCodeAt(index + 2);
    const isHex = (c2 | 32) === 120;
    const digitStart = isHex ? index + 3 : index + 2;
    const maxPos = Math.min(end, index + 16);
    let pos = digitStart;
    let codePoint = 0;
    while (pos < maxPos) {
      const code = text.charCodeAt(pos);
      if (code === 59) {
        if (pos === digitStart) return null;
        if (codePoint === 34) return { kind: 'dq', length: pos - index + 1 };
        if (codePoint === 39) return { kind: 'sq', length: pos - index + 1 };
        return null;
      }
      let digit = -1;
      if (code >= 48 && code <= 57) {
        digit = code - 48;
      } else if (isHex) {
        const lower = code | 32;
        if (lower >= 97 && lower <= 102) {
          digit = lower - 87;
        }
      }
      if (digit === -1) return null;
      if (codePoint <= 0x10ffff) {
        codePoint = codePoint * (isHex ? 16 : 10) + digit;
      }
      pos++;
    }
    return null;
  }

  const lower1 = c1 | 32;
  if (lower1 === 108 || lower1 === 103) {
    if (
      (text.charCodeAt(index + 2) | 32) === 116 &&
      text.charCodeAt(index + 3) === 59
    ) {
      return { kind: lower1 === 108 ? 'lt' : 'gt', length: 4 };
    }
    return null;
  }

  if (lower1 === 113 && index + 5 < end) {
    if (
      (text.charCodeAt(index + 2) | 32) === 117 &&
      (text.charCodeAt(index + 3) | 32) === 111 &&
      (text.charCodeAt(index + 4) | 32) === 116 &&
      text.charCodeAt(index + 5) === 59
    ) {
      return { kind: 'dq', length: 6 };
    }
    return null;
  }

  if (lower1 === 97 && index + 5 < end) {
    if (
      (text.charCodeAt(index + 2) | 32) === 112 &&
      (text.charCodeAt(index + 3) | 32) === 111 &&
      (text.charCodeAt(index + 4) | 32) === 115 &&
      text.charCodeAt(index + 5) === 59
    ) {
      return { kind: 'sq', length: 6 };
    }
  }

  return null;
}

function matchEscapedScannerTagPrefix(text: string, index: number): number {
  if (index + 5 >= text.length) return -1;
  if (
    text.charCodeAt(index) !== 38 ||
    (text.charCodeAt(index + 1) | 32) !== 108 ||
    (text.charCodeAt(index + 2) | 32) !== 116 ||
    text.charCodeAt(index + 3) !== 59
  ) {
    return -1;
  }

  let pos = index + 4;
  if (pos < text.length && text.charCodeAt(pos) === 47) {
    pos++;
  }
  const nameStart = pos;
  while (
    pos < text.length &&
    pos - nameStart <= 11 &&
    isTagNameCharCode(text.charCodeAt(pos))
  ) {
    pos++;
  }
  if (pos === nameStart || pos - nameStart > 10 || pos >= text.length) {
    return -1;
  }

  const delim = text.charCodeAt(pos);
  const validDelim =
    delim === 47 || isWhitespaceCode(delim) || isEscapedGtAt(text, pos);
  if (!validDelim) {
    return -1;
  }

  const lowerName = toAsciiLowerCase(text.slice(nameStart, pos));
  if (!ESCAPED_SCANNER_TAGS.has(lowerName)) {
    return -1;
  }

  return pos;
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
    if (isEscapedGtAt(text, amp)) {
      return amp;
    }
    pos = amp + 1;
  }
  return -1;
}

function decodeEscapedTagSlice(rawSlice: string): string {
  const len = rawSlice.length;
  const parts: string[] = [];
  let plainStart = 0;
  let pos = 0;

  while (pos < len) {
    const ch = rawSlice[pos];
    if (ch === '"' || ch === "'") {
      if (pos > plainStart) {
        parts.push(decodeHtmlEntities(rawSlice.slice(plainStart, pos)));
      }
      let closePos = rawSlice.indexOf(ch, pos + 1);
      if (closePos === -1) closePos = len;
      const decodedInner = decodeHtmlEntities(
        rawSlice.slice(pos + 1, closePos),
      );
      const escapedInner =
        ch === '"'
          ? decodedInner.replace(/"/g, '&quot;')
          : decodedInner.replace(/'/g, '&#39;');
      parts.push(ch, escapedInner);
      if (closePos < len) {
        parts.push(ch);
        pos = closePos + 1;
        plainStart = pos;
      } else {
        plainStart = len;
        break;
      }
      continue;
    }

    if (ch === '&') {
      const tok = matchEscapedEntityTokenAt(rawSlice, pos, len);
      if (tok && (tok.kind === 'dq' || tok.kind === 'sq')) {
        if (pos > plainStart) {
          parts.push(decodeHtmlEntities(rawSlice.slice(plainStart, pos)));
        }
        const quoteChar = tok.kind === 'dq' ? '"' : "'";
        const innerStart = pos + tok.length;
        let scan = innerStart;
        let closeStart = len;
        let nextAfterClose = len;
        while (scan < len) {
          if (rawSlice.charCodeAt(scan) === 38) {
            const innerTok = matchEscapedEntityTokenAt(rawSlice, scan, len);
            if (innerTok && innerTok.kind === tok.kind) {
              closeStart = scan;
              nextAfterClose = scan + innerTok.length;
              break;
            }
          }
          scan++;
        }
        const decodedInner = decodeHtmlEntities(
          rawSlice.slice(innerStart, closeStart),
        );
        const escapedInner =
          quoteChar === '"'
            ? decodedInner.replace(/"/g, '&quot;')
            : decodedInner.replace(/'/g, '&#39;');
        parts.push(quoteChar, escapedInner);
        if (closeStart < len) {
          parts.push(quoteChar);
        }
        pos = nextAfterClose;
        plainStart = pos;
        continue;
      }
    }

    pos++;
  }

  if (plainStart === 0) {
    return decodeHtmlEntities(rawSlice);
  }
  if (plainStart < len) {
    parts.push(decodeHtmlEntities(rawSlice.slice(plainStart)));
  }
  return parts.join('');
}

function decodeEscapedScannerTags(text: string): string {
  if (!/&lt;/i.test(text)) return text;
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
    if (amp === -1 || amp + 5 >= text.length) break;

    const afterPrefix = matchEscapedScannerTagPrefix(text, amp);
    if (afterPrefix === -1) {
      cursor = amp + 1;
      continue;
    }

    if (amp >= lineEnd) {
      lineEnd = findLineEnd(text, amp);
    }

    if (nextGtPos < afterPrefix) {
      nextGtPos = findNextEscapedGt(text, Math.max(afterPrefix, nextGtPos + 1));
      if (nextGtPos === -1) {
        break;
      }
    }

    if (nextGtPos >= lineEnd) {
      cursor = lineEnd < text.length ? lineEnd + 1 : text.length;
      continue;
    }

    let scanPos = afterPrefix;
    let quote: '"' | "'" | 'dq' | 'sq' | null = null;
    let quoteOpenPos = -1;
    let tagEnd = -1;
    let restartAt = -1;

    while (scanPos < lineEnd) {
      const ch = text[scanPos];
      if (quote === '"' || quote === "'") {
        if (ch === quote) {
          quote = null;
          quoteOpenPos = -1;
        }
        scanPos++;
      } else if (quote === 'dq' || quote === 'sq') {
        if (ch === '&') {
          const tok = matchEscapedEntityTokenAt(text, scanPos, lineEnd);
          if (tok && tok.kind === quote) {
            quote = null;
            quoteOpenPos = -1;
            scanPos += tok.length;
            continue;
          }
        }
        scanPos++;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
        quoteOpenPos = scanPos;
        scanPos++;
      } else if (ch === '&') {
        const tok = matchEscapedEntityTokenAt(text, scanPos, lineEnd);
        if (tok) {
          if (tok.kind === 'gt') {
            tagEnd = scanPos + tok.length;
            break;
          }
          if (tok.kind === 'lt') {
            restartAt = scanPos;
            break;
          }
          quote = tok.kind;
          quoteOpenPos = scanPos;
          scanPos += tok.length;
          continue;
        }
        scanPos++;
      } else if (ch === '<') {
        restartAt = scanPos + 1;
        break;
      } else {
        scanPos++;
      }
    }

    if (restartAt !== -1) {
      cursor = restartAt;
      continue;
    }
    if (tagEnd === -1) {
      if (quote !== null && quoteOpenPos >= afterPrefix) {
        cursor = quoteOpenPos + 1;
      } else {
        cursor = lineEnd < text.length ? lineEnd + 1 : text.length;
      }
      continue;
    }

    if (amp > lastEmit) {
      chunks.push(text.slice(lastEmit, amp));
    }
    chunks.push(decodeEscapedTagSlice(text.slice(amp, tagEnd)));
    lastEmit = tagEnd;
    cursor = tagEnd;
  }

  if (lastEmit === 0) return text;
  if (lastEmit < text.length) {
    chunks.push(text.slice(lastEmit));
  }
  return chunks.join('');
}

function recordDecodedTagAttribute(
  attrs: Map<string, string>,
  name: string,
  decodedValue: string,
  baseUrl: string,
  resolveDecodedUrl: (value: string | undefined) => string | undefined,
): void {
  if (!name || attrs.has(name)) return;
  if (IMAGE_SRC_ATTRS.has(name)) {
    const normalized = normalizeDecodedImageUrl(decodedValue, baseUrl);
    if (normalized) {
      attrs.set(name, normalized);
    }
    return;
  }
  if (SRCSET_ATTRS.has(name)) {
    if (parseSrcsetCandidates(decodedValue, resolveDecodedUrl).length > 0) {
      attrs.set(name, decodedValue);
    }
    return;
  }
  if (name === 'href') {
    const trimmedHref = decodedValue.trim();
    if (
      trimmedHref &&
      (trimmedHref.startsWith('#') ||
        normalizeDecodedLinkUrl(trimmedHref, baseUrl) !== undefined)
    ) {
      attrs.set(name, trimmedHref);
    }
    return;
  }
  attrs.set(name, decodedValue);
}

function parseTagAttributesRange(
  html: string,
  startIndex: number,
  endIndex: number,
  baseUrl: string,
  resolveDecodedUrl: (value: string | undefined) => string | undefined,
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

    const firstCh = html[pos];
    if (firstCh === '"' || firstCh === "'") {
      pos++;
      while (pos < endIndex && html[pos] !== firstCh) pos++;
      if (pos < endIndex) pos++;
      continue;
    }

    const nameStart = pos;
    if (html.charCodeAt(pos) === 61) {
      // HTML5: leading '=' starts the attribute name (e.g. `=src="bad"`).
      pos++;
    }
    while (pos < endIndex && !isAttrNameDelimiterCode(html.charCodeAt(pos))) {
      pos++;
    }
    if (pos === nameStart) {
      pos++;
      continue;
    }

    const name = toAsciiLowerCase(html.slice(nameStart, pos));
    while (pos < endIndex && isWhitespaceCode(html.charCodeAt(pos))) {
      pos++;
    }
    if (pos >= endIndex || html.charCodeAt(pos) !== 61) {
      recordDecodedTagAttribute(attrs, name, '', baseUrl, resolveDecodedUrl);
      continue;
    }

    pos++; // skip '='
    while (pos < endIndex && isWhitespaceCode(html.charCodeAt(pos))) {
      pos++;
    }
    if (pos >= endIndex) {
      recordDecodedTagAttribute(attrs, name, '', baseUrl, resolveDecodedUrl);
      break;
    }

    const quote = html[pos];
    if (quote === '"' || quote === "'") {
      pos++;
      const valueStart = pos;
      while (pos < endIndex && html[pos] !== quote) {
        pos++;
      }
      recordDecodedTagAttribute(
        attrs,
        name,
        decodeHtmlEntities(html.slice(valueStart, pos)),
        baseUrl,
        resolveDecodedUrl,
      );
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
      recordDecodedTagAttribute(
        attrs,
        name,
        valueEnd > valueStart
          ? decodeHtmlEntities(html.slice(valueStart, valueEnd))
          : '',
        baseUrl,
        resolveDecodedUrl,
      );
    }
  }

  return attrs;
}

function isSelfClosingTagRange(
  html: string,
  attrStart: number,
  tagEnd: number,
): boolean {
  let trimEnd = tagEnd;
  while (
    trimEnd > attrStart &&
    isWhitespaceCode(html.charCodeAt(trimEnd - 1))
  ) {
    trimEnd--;
  }
  if (trimEnd <= attrStart || html.charCodeAt(trimEnd - 1) !== 47) {
    return false;
  }
  if (trimEnd - 1 === attrStart) {
    return true;
  }
  const prevCode = html.charCodeAt(trimEnd - 2);
  return isWhitespaceCode(prevCode) || prevCode === 34 || prevCode === 39;
}

function selectAttrCandidateSrc(attrs: Map<string, string>): string | null {
  return (
    attrs.get('src') ??
    attrs.get('data-src') ??
    attrs.get('data-lazy-src') ??
    attrs.get('data-original') ??
    null
  );
}

function findDeclarationEnd(html: string, startIndex: number): number {
  let bracketDepth = 0;
  for (let pos = startIndex; pos < html.length; pos++) {
    const ch = html[pos];
    if (ch === '"' || ch === "'") {
      const closeQuote = html.indexOf(ch, pos + 1);
      if (closeQuote === -1) return -1;
      pos = closeQuote;
    } else if (
      ch === '<' &&
      pos + 3 < html.length &&
      html.charCodeAt(pos + 1) === 33 &&
      html.charCodeAt(pos + 2) === 45 &&
      html.charCodeAt(pos + 3) === 45
    ) {
      const closeComment = html.indexOf('-->', pos + 4);
      if (closeComment === -1) return -1;
      pos = closeComment + 2;
    } else if (
      ch === '<' &&
      bracketDepth > 0 &&
      pos + 1 < html.length &&
      html.charCodeAt(pos + 1) === 63
    ) {
      const closePi = html.indexOf('?>', pos + 2);
      if (closePi === -1) return -1;
      pos = closePi + 1;
    } else if (ch === '[') {
      bracketDepth++;
    } else if (ch === ']') {
      if (bracketDepth > 0) bracketDepth--;
    } else if (ch === '>' && bracketDepth === 0) {
      return pos;
    }
  }
  return -1;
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
    const delimCode = html.charCodeAt(afterName);
    if (delimCode !== 62 && delimCode !== 47 && !isWhitespaceCode(delimCode)) {
      searchFrom = afterName;
      continue;
    }
    let scanPos = afterName;
    let quote: '"' | "'" | null = null;
    while (scanPos < html.length) {
      const ch = html[scanPos];
      if (quote !== null) {
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '>') {
        return scanPos + 1;
      }
      scanPos++;
    }
    return html.length;
  }
  return html.length;
}

function matchesAsciiDoctypePrefix(text: string, index: number): boolean {
  if (index + 9 > text.length) return false;
  for (let offset = 0; offset < 9; offset++) {
    let code = text.charCodeAt(index + offset);
    if (code >= 65 && code <= 90) code += 32;
    if (code !== '<!doctype'.charCodeAt(offset)) return false;
  }
  const boundaryPos = index + 9;
  if (boundaryPos >= text.length) return true;
  const boundary = text[boundaryPos];
  return (
    boundary === '>' ||
    boundary === '[' ||
    boundary === '"' ||
    boundary === "'" ||
    isWhitespaceCode(text.charCodeAt(boundaryPos))
  );
}

function stripCommentsAndDoctypesLinear(text: string): string {
  if (text.indexOf('<!') === -1) return text;

  let searchFrom = 0;
  let cursor = 0;
  let parts: string[] | null = null;

  while (searchFrom < text.length) {
    const bangIndex = text.indexOf('<!', searchFrom);
    if (bangIndex === -1) break;

    if (text.startsWith('<!--', bangIndex)) {
      parts ??= [];
      if (bangIndex > cursor) {
        parts.push(text.slice(cursor, bangIndex));
      }
      const closeComment = text.indexOf('-->', bangIndex + 4);
      if (closeComment === -1) {
        cursor = text.length;
        break;
      }
      cursor = closeComment + 3;
      searchFrom = cursor;
      continue;
    }

    if (matchesAsciiDoctypePrefix(text, bangIndex)) {
      parts ??= [];
      if (bangIndex > cursor) {
        parts.push(text.slice(cursor, bangIndex));
      }
      const closeDecl = findDeclarationEnd(text, bangIndex + 9);
      if (closeDecl === -1) {
        cursor = text.length;
        break;
      }
      cursor = closeDecl + 1;
      searchFrom = cursor;
      continue;
    }

    searchFrom = bangIndex + 2;
  }

  if (!parts) return text;
  if (cursor < text.length) {
    parts.push(text.slice(cursor));
  }
  return parts.join('');
}

type RankedSourceOption = {
  url: string;
  width?: number;
  density?: number;
  tier: 1 | 2 | 3 | 4;
  order: number;
};

type ExtractedCandidate = {
  src: string;
  alt: string;
  caption?: string;
  linkHref?: string;
  matchUrls: string[];
  upgradedFromLink?: boolean;
};

type FigureContext = {
  candidates: ExtractedCandidate[];
  captionParts: string[];
  figcaptionDepth: number;
};

type PictureContext = {
  sourceOptions: RankedSourceOption[];
  matchUrls: string[];
  nextOrder: number;
};

type AnchorContext = {
  decodedHref: string;
  hasText: boolean;
  images: ExtractedCandidate[];
};

function pickBestSourceOption(
  options: readonly RankedSourceOption[],
): string | undefined {
  if (!options.length) return undefined;
  let best = options[0];
  for (let idx = 1; idx < options.length; idx++) {
    const candidate = options[idx];
    const bestWidth = best.width ?? 0;
    const candWidth = candidate.width ?? 0;
    if (bestWidth !== candWidth) {
      if (candWidth > bestWidth) best = candidate;
      continue;
    }
    const bestDensity = best.density ?? 0;
    const candDensity = candidate.density ?? 0;
    if (bestDensity !== candDensity) {
      if (candDensity > bestDensity) best = candidate;
      continue;
    }
    if (candidate.tier !== best.tier) {
      if (candidate.tier > best.tier) best = candidate;
      continue;
    }
    if (candidate.order < best.order) {
      best = candidate;
    }
  }
  return best.url;
}

function scanHtmlCandidates(
  html: string,
  baseUrl: string,
  onCandidate: (candidate: ExtractedCandidate) => boolean,
): boolean {
  const resolveDecodedUrl = (value: string | undefined): string | undefined =>
    value ? (normalizeDecodedImageUrl(value, baseUrl) ?? undefined) : undefined;

  const figureStack: FigureContext[] = [];
  let excessFigureDepth = 0;
  let pictureContext: PictureContext | null = null;
  let anchorContext: AnchorContext | null = null;
  let lowerHtml: string | undefined;
  const nonContentStack: string[] = [];
  const nonContentCounts = new Map<string, number>();

  const emitCandidate = (candidate: ExtractedCandidate): boolean => {
    const activeFigure = figureStack[figureStack.length - 1];
    if (activeFigure && activeFigure.figcaptionDepth === 0) {
      activeFigure.candidates.push(candidate);
    }
    return onCandidate(candidate);
  };

  const flushAnchor = (): boolean => {
    if (!anchorContext) return true;
    const ctx = anchorContext;
    anchorContext = null;
    if (ctx.hasText || !ctx.images.length) return true;

    const linkUrl = normalizeDecodedLinkUrl(ctx.decodedHref, baseUrl);
    const upgradeToHref = Boolean(
      linkUrl && isImageTargetUrl(linkUrl) && ctx.images.length === 1,
    );

    for (const image of ctx.images) {
      if (upgradeToHref && linkUrl) {
        image.matchUrls = uniqueUrls([linkUrl, ...image.matchUrls]);
        image.src = linkUrl;
        image.upgradedFromLink = true;
      } else if (linkUrl) {
        image.linkHref = linkUrl;
      }
      if (!emitCandidate(image)) {
        return false;
      }
    }
    return true;
  };

  const flushFigure = (fig: FigureContext) => {
    if (!fig.captionParts.length || !fig.candidates.length) return;
    const caption = fig.captionParts.join('').replace(/\s+/g, ' ').trim();
    if (!caption) return;
    for (const candidate of fig.candidates) {
      if (!candidate.caption) {
        candidate.caption = caption;
      }
    }
  };

  const appendVisibleSlice = (start: number, end: number) => {
    if (end <= start || nonContentStack.length > 0) return;
    const activeFigure = figureStack[figureStack.length - 1];
    const inFigcaption = Boolean(
      activeFigure && activeFigure.figcaptionDepth > 0,
    );
    const needAnchorCheck = Boolean(anchorContext && !anchorContext.hasText);
    if (!inFigcaption && !needAnchorCheck) return;

    const decoded = decodeHtmlEntities(html.slice(start, end));
    if (anchorContext && !anchorContext.hasText && decoded.trim()) {
      anchorContext.hasText = true;
    }
    if (activeFigure && activeFigure.figcaptionDepth > 0) {
      activeFigure.captionParts.push(decoded);
    }
  };

  const appendVisibleLiteral = (literal: string) => {
    if (!literal || nonContentStack.length > 0) return;
    if (anchorContext && !anchorContext.hasText && literal.trim()) {
      anchorContext.hasText = true;
    }
    const activeFigure = figureStack[figureStack.length - 1];
    if (activeFigure && activeFigure.figcaptionDepth > 0) {
      activeFigure.captionParts.push(literal);
    }
  };

  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf('<', i);
    if (lt === -1) {
      appendVisibleSlice(i, html.length);
      break;
    }

    if (lt > i) {
      appendVisibleSlice(i, lt);
    }

    if (lt + 1 >= html.length) {
      appendVisibleLiteral('<');
      break;
    }

    const nextCode = html.charCodeAt(lt + 1);

    // Handle comments, CDATA, and <!DOCTYPE ...> declarations linearly without regex passes.
    if (nextCode === 33) {
      if (
        lt + 3 < html.length &&
        html.charCodeAt(lt + 2) === 45 &&
        html.charCodeAt(lt + 3) === 45
      ) {
        const closeComment = html.indexOf('-->', lt + 4);
        if (closeComment === -1) break;
        i = closeComment + 3;
        continue;
      }
      if (html.startsWith('<![CDATA[', lt)) {
        const closeCdata = html.indexOf(']]>', lt + 9);
        if (closeCdata === -1) {
          appendVisibleSlice(lt + 9, html.length);
          break;
        }
        appendVisibleSlice(lt + 9, closeCdata);
        i = closeCdata + 3;
        continue;
      }
      if (matchesAsciiDoctypePrefix(html, lt)) {
        const closeDecl = findDeclarationEnd(html, lt + 9);
        if (closeDecl === -1) break;
        i = closeDecl + 1;
        continue;
      }
      if (lt + 2 < html.length && isAsciiAlphaCode(html.charCodeAt(lt + 2))) {
        const closeBogus = html.indexOf('>', lt + 2);
        if (closeBogus === -1) break;
        i = closeBogus + 1;
        continue;
      }
      appendVisibleLiteral('<');
      i = lt + 1;
      continue;
    }

    if (nextCode === 63) {
      const closePi = html.indexOf('?>', lt + 2);
      if (closePi === -1) break;
      i = closePi + 2;
      continue;
    }

    let pos = lt + 1;
    const isClosing = nextCode === 47;
    if (isClosing) {
      pos++;
    }
    if (pos >= html.length || !isAsciiAlphaCode(html.charCodeAt(pos))) {
      appendVisibleLiteral('<');
      i = lt + 1;
      continue;
    }

    const nameStart = pos;
    pos++;
    while (pos < html.length && isTagNameCharCode(html.charCodeAt(pos))) {
      pos++;
    }
    if (pos >= html.length) {
      break;
    }

    const delimCode = html.charCodeAt(pos);
    if (delimCode !== 62 && delimCode !== 47 && !isWhitespaceCode(delimCode)) {
      appendVisibleLiteral('<');
      i = lt + 1;
      continue;
    }

    const tagName = toAsciiLowerCase(html.slice(nameStart, pos));
    const attrStart = pos;

    let scanPos = attrStart;
    let quote: '"' | "'" | null = null;
    let tagEnd = -1;
    let restartAt = -1;

    while (scanPos < html.length) {
      const ch = html[scanPos];
      if (quote !== null) {
        if (ch === quote) quote = null;
        scanPos++;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
        scanPos++;
      } else if (ch === '<') {
        restartAt = scanPos;
        break;
      } else if (ch === '>') {
        tagEnd = scanPos;
        break;
      } else {
        scanPos++;
      }
    }

    if (restartAt !== -1) {
      i = restartAt;
      continue;
    }
    if (tagEnd === -1) {
      break;
    }

    const selfClosing = isSelfClosingTagRange(html, attrStart, tagEnd);
    i = tagEnd + 1;

    if (
      nonContentStack.length === 0 &&
      RAW_TEXT_NON_CONTENT_TAGS.has(tagName)
    ) {
      if (!isClosing && !selfClosing) {
        lowerHtml ??= toAsciiLowerCase(html);
        i = skipRawTextElement(html, i, lowerHtml, tagName);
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

    if (nonContentStack.length > 0) {
      continue;
    }

    if (
      anchorContext &&
      anchorContext.images.length > 0 &&
      BLOCK_BOUNDARY_TAGS.has(tagName)
    ) {
      if (!flushAnchor()) return false;
    }

    if (tagName === 'figure') {
      if (isClosing) {
        pictureContext = null;
        if (excessFigureDepth > 0) {
          excessFigureDepth--;
        } else {
          const closedFigure = figureStack.pop();
          if (closedFigure) {
            flushFigure(closedFigure);
            const parentFigure = figureStack[figureStack.length - 1];
            if (parentFigure && parentFigure.figcaptionDepth === 0) {
              parentFigure.candidates.push(...closedFigure.candidates);
            }
          }
        }
      } else if (!selfClosing) {
        if (figureStack.length >= MAX_FIGURE_STACK_DEPTH) {
          excessFigureDepth++;
        } else {
          figureStack.push({
            candidates: [],
            captionParts: [],
            figcaptionDepth: 0,
          });
        }
      }
      continue;
    }

    if (tagName === 'figcaption') {
      const activeFigure = figureStack[figureStack.length - 1];
      if (activeFigure) {
        if (isClosing) {
          if (activeFigure.figcaptionDepth > 0) {
            activeFigure.figcaptionDepth -= 1;
            activeFigure.captionParts.push(' ');
          }
        } else if (!selfClosing) {
          if (activeFigure.captionParts.length > 0) {
            activeFigure.captionParts.push(' ');
          }
          activeFigure.figcaptionDepth += 1;
        }
      }
      continue;
    }

    if (tagName === 'br') {
      const activeFigure = figureStack[figureStack.length - 1];
      if (activeFigure && activeFigure.figcaptionDepth > 0) {
        activeFigure.captionParts.push(' ');
      }
      continue;
    }

    if (tagName === 'picture') {
      if (isClosing) {
        pictureContext = null;
      } else if (!selfClosing) {
        pictureContext = {
          sourceOptions: [],
          matchUrls: [],
          nextOrder: 0,
        };
      }
      continue;
    }

    if (tagName === 'a') {
      if (!flushAnchor()) return false;
      if (!isClosing && !selfClosing) {
        const attrs = parseTagAttributesRange(
          html,
          attrStart,
          tagEnd,
          baseUrl,
          resolveDecodedUrl,
        );
        const decodedHref = attrs.get('href')?.trim();
        if (decodedHref) {
          anchorContext = {
            decodedHref,
            hasText: false,
            images: [],
          };
        }
      }
      continue;
    }

    if (isClosing) {
      continue;
    }

    if (tagName === 'source' && pictureContext) {
      const attrs = parseTagAttributesRange(
        html,
        attrStart,
        tagEnd,
        baseUrl,
        resolveDecodedUrl,
      );
      const mimeType = attrs.get('type')?.trim();
      if (mimeType && !/^image\//i.test(mimeType)) {
        continue;
      }
      const rawSrcset = attrs.get('srcset') || attrs.get('data-srcset');
      if (!rawSrcset) continue;
      const parsedCandidates = parseSrcsetCandidates(
        rawSrcset,
        resolveDecodedUrl,
      );
      const tier = attrs.get('media')?.trim() ? 3 : 4;
      for (const entry of parsedCandidates) {
        pictureContext.matchUrls.push(entry.url);
        pictureContext.sourceOptions.push({
          url: entry.url,
          width: entry.width,
          density: entry.density,
          tier,
          order: pictureContext.nextOrder++,
        });
      }
      continue;
    }

    if (tagName === 'img') {
      const activePicture = pictureContext;
      pictureContext = null;

      const attrs = parseTagAttributesRange(
        html,
        attrStart,
        tagEnd,
        baseUrl,
        resolveDecodedUrl,
      );
      const normalizedImgSrc = selectAttrCandidateSrc(attrs);

      const rawImgSrcset = attrs.get('srcset') || attrs.get('data-srcset');
      const imgSrcsetEntries = rawImgSrcset
        ? parseSrcsetCandidates(rawImgSrcset, resolveDecodedUrl)
        : [];

      const rankedOptions: RankedSourceOption[] = [
        ...(activePicture ? activePicture.sourceOptions : []),
      ];
      let localOrder = activePicture ? activePicture.nextOrder : 0;
      for (const entry of imgSrcsetEntries) {
        rankedOptions.push({
          url: entry.url,
          width: entry.width,
          density: entry.density,
          tier: 2,
          order: localOrder++,
        });
      }
      if (normalizedImgSrc) {
        rankedOptions.push({
          url: normalizedImgSrc,
          tier: 1,
          order: localOrder,
        });
      }

      const bestSrc = pickBestSourceOption(rankedOptions);
      if (!bestSrc) continue;

      const matchUrls = uniqueUrls([
        bestSrc,
        ...(activePicture ? activePicture.matchUrls : []),
        ...imgSrcsetEntries.map((entry) => entry.url),
        ...(normalizedImgSrc ? [normalizedImgSrc] : []),
      ]);

      const candidate: ExtractedCandidate = {
        src: bestSrc,
        alt: attrs.get('alt') ?? '',
        matchUrls,
      };

      if (anchorContext) {
        anchorContext.images.push(candidate);
      } else if (!emitCandidate(candidate)) {
        return false;
      }
    }
  }

  if (!flushAnchor()) return false;
  while (figureStack.length > 0) {
    flushFigure(figureStack.pop()!);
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
      const closeRun = runs[closeIdx];
      const blankStart = openRun.start;
      const blankEnd = closeRun.start + closeRun.len;
      if (blankStart > lastEmit) {
        chunks.push(text.slice(lastEmit, blankStart));
      }
      chunks.push(' '.repeat(blankEnd - blankStart));
      lastEmit = blankEnd;
      r = closeIdx + 1;
      continue;
    }

    const closeIdx = nextSameInlineOnLine[r];
    if (closeIdx === -1) {
      r++;
      continue;
    }
    const closeRun = runs[closeIdx];
    const blankStart = openRun.start;
    const blankEnd = closeRun.start + closeRun.len;
    if (blankStart > lastEmit) {
      chunks.push(text.slice(lastEmit, blankStart));
    }
    chunks.push(' '.repeat(blankEnd - blankStart));
    lastEmit = blankEnd;
    r = closeIdx + 1;
  }

  if (lastEmit === 0) return text;
  if (lastEmit < text.length) {
    chunks.push(text.slice(lastEmit));
  }
  return chunks.join('');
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

type MarkdownParenMatch =
  | { matched: true; rawUrl: string; nextCursor: number }
  | { matched: false; nextCursor: number };

function parseMarkdownParenTarget(
  text: string,
  parenIndex: number,
): MarkdownParenMatch {
  const srcStart = parenIndex + 1;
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
    return { matched: false, nextCursor: srcStart };
  }
  if (srcEnd >= text.length) {
    return { matched: false, nextCursor: text.length };
  }

  if (text.charCodeAt(srcEnd) === 41) {
    return {
      matched: true,
      rawUrl: text.slice(srcStart, srcEnd),
      nextCursor: srcEnd + 1,
    };
  }

  const resumeInSrc = findBangBracketInRange(
    text,
    lastBracketInSrc !== -1 ? lastBracketInSrc + 1 : srcStart,
    srcEnd,
  );

  let wsEnd = srcEnd;
  while (wsEnd < text.length && isWhitespaceCode(text.charCodeAt(wsEnd))) {
    wsEnd++;
  }
  if (wsEnd >= text.length) {
    return {
      matched: false,
      nextCursor: resumeInSrc !== -1 ? resumeInSrc : text.length,
    };
  }

  if (text.charCodeAt(wsEnd) !== 34) {
    return {
      matched: false,
      nextCursor: resumeInSrc !== -1 ? resumeInSrc : wsEnd,
    };
  }

  const closeQuote = text.indexOf('"', wsEnd + 1);
  if (closeQuote === -1) {
    return {
      matched: false,
      nextCursor: resumeInSrc !== -1 ? resumeInSrc : wsEnd + 1,
    };
  }

  if (closeQuote + 1 < text.length && text.charCodeAt(closeQuote + 1) === 41) {
    return {
      matched: true,
      rawUrl: text.slice(srcStart, srcEnd),
      nextCursor: closeQuote + 2,
    };
  }

  return {
    matched: false,
    nextCursor: resumeInSrc !== -1 ? resumeInSrc : wsEnd + 1,
  };
}

const RAW_HTML_TAG_OUTSIDE_CODE_RE =
  /<\/?(?:p|div|span|a|ul|ol|li|blockquote|h[1-6]|img|figure|figcaption|table|thead|tbody|tfoot|tr|td|th|caption|colgroup|col|details|summary|pre|code|br|hr|picture|source|section|article|header|footer|main|aside)\b/i;

function scanMarkdownCandidatesFromCleanedText(
  text: string,
  baseUrl: string,
  onCandidate: (candidate: ExtractedCandidate) => boolean,
): boolean {
  if (text.indexOf('![') === -1) return true;

  let cursor = 0;
  let lastConsumedEnd = 0;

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

    const imgTarget = parseMarkdownParenTarget(text, closeBracket + 1);
    if (!imgTarget.matched) {
      cursor = imgTarget.nextCursor;
      continue;
    }

    const rawAlt = text.slice(open + 2, closeBracket);
    const rawImgSrc = imgTarget.rawUrl;

    let back = open - 1;
    while (back >= lastConsumedEnd && isWhitespaceCode(text.charCodeAt(back))) {
      back--;
    }
    const hasLeadingLinkBracket =
      back >= lastConsumedEnd &&
      text.charCodeAt(back) === 91 &&
      (back === 0 || text.charCodeAt(back - 1) !== 33);

    if (hasLeadingLinkBracket) {
      let fwd = imgTarget.nextCursor;
      while (fwd < text.length && isWhitespaceCode(text.charCodeAt(fwd))) {
        fwd++;
      }
      if (
        fwd + 1 < text.length &&
        text.charCodeAt(fwd) === 93 &&
        text.charCodeAt(fwd + 1) === 40
      ) {
        const linkTarget = parseMarkdownParenTarget(text, fwd + 1);
        if (linkTarget.matched) {
          cursor = linkTarget.nextCursor;
          lastConsumedEnd = cursor;
          if (!isPlaceholderImageSrc(rawImgSrc)) {
            const normalizedImg = normalizeArticleImageUrl(rawImgSrc, baseUrl);
            if (normalizedImg) {
              const linkUrl = normalizeLinkUrl(linkTarget.rawUrl, baseUrl);
              const candidate: ExtractedCandidate =
                linkUrl && isImageTargetUrl(linkUrl)
                  ? {
                      src: linkUrl,
                      alt: decodeHtmlEntities(rawAlt),
                      matchUrls: uniqueUrls([linkUrl, normalizedImg]),
                      upgradedFromLink: true,
                    }
                  : {
                      src: normalizedImg,
                      alt: decodeHtmlEntities(rawAlt),
                      ...(linkUrl ? { linkHref: linkUrl } : {}),
                      matchUrls: [normalizedImg],
                    };
              if (!onCandidate(candidate)) {
                return false;
              }
            }
          }
          continue;
        }
        cursor = linkTarget.nextCursor;
        lastConsumedEnd = cursor;
        if (!isPlaceholderImageSrc(rawImgSrc)) {
          const normalizedImg = normalizeArticleImageUrl(rawImgSrc, baseUrl);
          if (
            normalizedImg &&
            !onCandidate({
              src: normalizedImg,
              alt: decodeHtmlEntities(rawAlt),
              matchUrls: [normalizedImg],
            })
          ) {
            return false;
          }
        }
        continue;
      }
    }

    cursor = imgTarget.nextCursor;
    lastConsumedEnd = cursor;
    if (!isPlaceholderImageSrc(rawImgSrc)) {
      const normalizedImg = normalizeArticleImageUrl(rawImgSrc, baseUrl);
      if (
        normalizedImg &&
        !onCandidate({
          src: normalizedImg,
          alt: decodeHtmlEntities(rawAlt),
          matchUrls: [normalizedImg],
        })
      ) {
        return false;
      }
    }
  }

  return true;
}

function scanContentImageCandidates(
  text: string,
  baseUrl: string,
  onCandidate: (candidate: ExtractedCandidate) => boolean,
): boolean {
  const withoutCode =
    text.indexOf('`') === -1 ? text : stripMarkdownCodeLinear(text);
  const cleanedWithoutCode =
    withoutCode !== text ? stripCommentsAndDoctypesLinear(withoutCode) : null;
  const htmlSource =
    cleanedWithoutCode !== null &&
    !RAW_HTML_TAG_OUTSIDE_CODE_RE.test(cleanedWithoutCode) &&
    !/^\s*&lt;[a-zA-Z]/.test(text)
      ? cleanedWithoutCode
      : text;
  const html = decodeEscapedScannerTags(htmlSource);
  if (!scanHtmlCandidates(html, baseUrl, onCandidate)) {
    return false;
  }
  if (withoutCode.indexOf('![') === -1) {
    return true;
  }
  return scanMarkdownCandidatesFromCleanedText(
    cleanedWithoutCode ?? stripCommentsAndDoctypesLinear(withoutCode),
    baseUrl,
    onCandidate,
  );
}

function extractImageCandidates(
  text: string,
  baseUrl: string,
): ExtractedCandidate[] {
  const candidates: ExtractedCandidate[] = [];
  scanContentImageCandidates(text, baseUrl, (candidate) => {
    candidates.push(candidate);
    return true;
  });
  return candidates;
}

export function extractFirstContentImageSrc(
  content: string | null | undefined,
  baseUrl = '',
): string | null {
  if (!content) return null;

  let firstSrc: string | null = null;
  scanContentImageCandidates(content, baseUrl, (candidate) => {
    firstSrc = candidate.src;
    return false;
  });
  return firstSrc;
}

export function shouldShowArticleHero(options: {
  articleUrl: string;
  heroUrl?: string | null;
  content?: string | null;
}): boolean {
  if (!options.heroUrl) return false;
  const normalizedHero = normalizeArticleImageUrl(
    options.heroUrl,
    options.articleUrl,
  );
  if (!normalizedHero) return false;
  if (!options.content) return true;

  let firstContentCandidate: ExtractedCandidate | null = null;
  scanContentImageCandidates(
    options.content,
    options.articleUrl,
    (candidate) => {
      firstContentCandidate = candidate;
      return false;
    },
  );
  if (!firstContentCandidate) return true;

  const first = firstContentCandidate as ExtractedCandidate;
  const heroKey = getCanonicalImageKey(normalizedHero);
  for (const url of [first.src, ...first.matchUrls]) {
    if (getCanonicalImageKey(url) === heroKey) {
      return false;
    }
  }
  return true;
}

export function extractArticleImages(options: {
  articleUrl: string;
  heroUrl?: string | null;
  content?: string | null;
}): ArticleImage[] {
  const images: ArticleImage[] = [];
  const seenByCanonicalKey = new Map<string, ArticleImage>();

  const registerCandidate = (
    candidate: ExtractedCandidate,
    source: ArticleImageSource,
  ) => {
    const allUrls = uniqueUrls([candidate.src, ...candidate.matchUrls]);
    const canonicalKeys = uniqueUrls(
      allUrls.map((url) => getCanonicalImageKey(url)),
    );

    let existing: ArticleImage | undefined;
    for (const key of canonicalKeys) {
      existing = seenByCanonicalKey.get(key);
      if (existing) break;
    }

    if (existing) {
      if (
        shouldPreferCandidateSrc(
          existing.src,
          candidate.src,
          Boolean(candidate.upgradedFromLink),
        )
      ) {
        existing.src = candidate.src;
      }
      if (!existing.alt && candidate.alt) {
        existing.alt = candidate.alt;
      }
      if (!existing.caption && candidate.caption) {
        existing.caption = candidate.caption;
      }
      if (!existing.linkHref && candidate.linkHref) {
        existing.linkHref = candidate.linkHref;
      }
      existing.matchUrls = uniqueUrls([...existing.matchUrls, ...allUrls]);
      for (const key of canonicalKeys) {
        seenByCanonicalKey.set(key, existing);
      }
      return;
    }

    const image: ArticleImage = {
      src: candidate.src,
      alt: candidate.alt,
      ...(candidate.caption ? { caption: candidate.caption } : {}),
      ...(candidate.linkHref ? { linkHref: candidate.linkHref } : {}),
      matchUrls: allUrls,
      source,
    };
    for (const key of canonicalKeys) {
      seenByCanonicalKey.set(key, image);
    }
    images.push(image);
  };

  if (options.heroUrl) {
    const normalizedHero = normalizeArticleImageUrl(
      options.heroUrl,
      options.articleUrl,
    );
    if (normalizedHero) {
      registerCandidate(
        {
          src: normalizedHero,
          alt: '',
          matchUrls: [normalizedHero],
        },
        'hero',
      );
    }
  }

  if (options.content) {
    for (const candidate of extractImageCandidates(
      options.content,
      options.articleUrl,
    )) {
      registerCandidate(candidate, 'content');
    }
  }

  return images;
}
