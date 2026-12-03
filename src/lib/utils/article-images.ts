import {
  decodeHtmlEntities,
  isHtmlOpenTagDelimiter,
  isHtmlWhitespace,
  isUsableImageSrc,
  parseOpeningTagAttributes,
  parseSrcsetCandidates,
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

export function normalizeArticleImageUrl(
  candidate: string,
  baseUrl: string,
): string | null {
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

function normalizeLinkUrl(
  candidate: string | undefined,
  baseUrl: string,
): string | undefined {
  if (!candidate) return undefined;
  const trimmed = decodeHtmlEntities(candidate).trim();
  if (
    !trimmed ||
    trimmed.startsWith('#') ||
    /^(?:javascript:|data:|blob:|about:|mailto:|tel:)/i.test(trimmed)
  ) {
    return undefined;
  }
  const normalized = normalizeArticleImageUrl(trimmed, baseUrl);
  return normalized ?? undefined;
}

function isImageTargetUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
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

function isUnicodeWhitespaceCode(code: number): boolean {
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

function matchEscapedScannerTagPrefix(text: string, index: number): number {
  if (
    index + 5 >= text.length ||
    !matchesAsciiEntityAt(text, index, text.length, '&lt;')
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

  const delimChar = text[pos];
  const validDelim =
    delimChar === '/' ||
    isHtmlWhitespace(delimChar) ||
    matchesAsciiEntityAt(text, pos, text.length, '&gt;');
  if (!validDelim) {
    return -1;
  }

  const lowerName = toAsciiLowerCase(text.slice(nameStart, pos));
  if (!ESCAPED_SCANNER_TAGS.has(lowerName)) {
    return -1;
  }

  return pos;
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

function scanEscapedScannerTagEnd(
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

function decodeEscapedScannerTags(text: string): string {
  let firstAmp = text.indexOf('&');
  if (firstAmp === -1) return text;

  const chunks: string[] = [];
  let lastEmit = 0;
  let cursor = firstAmp;
  let lineEnd = -1;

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

    const { tagEnd, nextIndex } = scanEscapedScannerTagEnd(
      text,
      afterPrefix,
      lineEnd,
    );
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
  rawHref?: string;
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
  rawHtml: string,
  baseUrl: string,
  onCandidate: (candidate: ExtractedCandidate) => boolean,
): boolean {
  if (rawHtml.indexOf('<') === -1) {
    return true;
  }
  const html =
    rawHtml.indexOf('<!') === -1
      ? rawHtml
      : stripHtmlComments(stripDoctypeDeclarations(rawHtml));
  if (html.indexOf('<') === -1) {
    return true;
  }

  const resolveUrl = (value: string | undefined): string | undefined =>
    value ? (normalizeArticleImageUrl(value, baseUrl) ?? undefined) : undefined;

  const acceptImgCandidateAttr = (name: string, value: string): boolean => {
    if (
      name === 'src' ||
      name === 'data-src' ||
      name === 'data-lazy-src' ||
      name === 'data-original'
    ) {
      return normalizeArticleImageUrl(value, baseUrl) !== null;
    }
    if (name === 'srcset' || name === 'data-srcset') {
      return parseSrcsetCandidates(value, resolveUrl).length > 0;
    }
    return true;
  };

  let lowerHtml: string | undefined;
  const figureStack: FigureContext[] = [];
  let excessFigureDepth = 0;
  let pictureContext: PictureContext | null = null;
  let anchorContext: AnchorContext | null = null;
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

    const linkUrl = normalizeLinkUrl(ctx.rawHref, baseUrl);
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
    const caption = fig.captionParts.join('').replace(/\s+/g, ' ').trim();
    if (!caption) return;
    for (const candidate of fig.candidates) {
      if (!candidate.caption) {
        candidate.caption = caption;
      }
    }
  };

  const appendVisibleText = (rawChunk: string) => {
    if (!rawChunk || nonContentStack.length > 0) return;
    if (
      !anchorContext &&
      (figureStack.length === 0 ||
        figureStack[figureStack.length - 1].figcaptionDepth === 0)
    ) {
      return;
    }
    const decoded = decodeHtmlEntities(rawChunk);
    if (anchorContext && decoded.trim()) {
      anchorContext.hasText = true;
    }
    const activeFigure = figureStack[figureStack.length - 1];
    if (activeFigure && activeFigure.figcaptionDepth > 0) {
      activeFigure.captionParts.push(decoded);
    }
  };

  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf('<', i);
    if (lt === -1) {
      appendVisibleText(html.slice(i));
      break;
    }

    if (lt > i) {
      appendVisibleText(html.slice(i, lt));
    }

    if (lt + 1 >= html.length) {
      appendVisibleText('<');
      break;
    }

    const nextCode = html.charCodeAt(lt + 1);

    if (nextCode === 33) {
      if (html.startsWith('<![CDATA[', lt)) {
        const closeCdata = html.indexOf(']]>', lt + 9);
        if (closeCdata === -1) {
          appendVisibleText(html.slice(lt + 9));
          break;
        }
        appendVisibleText(html.slice(lt + 9, closeCdata));
        i = closeCdata + 3;
        continue;
      }
      const closeDecl = html.indexOf('>', lt + 2);
      if (closeDecl === -1) break;
      i = closeDecl + 1;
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
      appendVisibleText('<');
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

    if (!isHtmlOpenTagDelimiter(html[pos])) {
      appendVisibleText('<');
      i = lt + 1;
      continue;
    }

    const tagName = toAsciiLowerCase(html.slice(nameStart, pos));
    const attrStart = pos;
    const { tagEnd, nextIndex } = scanOpeningTagEnd(html, attrStart);
    i = nextIndex;
    if (tagEnd === -1) {
      continue;
    }

    const selfClosing = isSelfClosingTagRange(html, attrStart, tagEnd);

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

    if (tagName === 'figure') {
      if (isClosing) {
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
      if (isClosing) {
        if (!flushAnchor()) return false;
      } else {
        if (!flushAnchor()) return false;
        if (!selfClosing) {
          const attrs = parseOpeningTagAttributes(
            html.slice(attrStart, tagEnd),
            {
              acceptValue: (name, value) =>
                name !== 'href' ||
                normalizeLinkUrl(value, baseUrl) !== undefined,
            },
          );
          anchorContext = {
            rawHref: attrs.href,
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
      const attrs = parseOpeningTagAttributes(html.slice(attrStart, tagEnd));
      const mimeType = attrs.type?.trim();
      if (mimeType && !/^image\//i.test(mimeType)) {
        continue;
      }
      const rawSrcset = attrs.srcset || attrs['data-srcset'];
      if (!rawSrcset) continue;
      const parsedCandidates = parseSrcsetCandidates(rawSrcset, resolveUrl);
      const tier = attrs.media?.trim() ? 3 : 4;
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
      const attrs = parseOpeningTagAttributes(html.slice(attrStart, tagEnd), {
        acceptValue: acceptImgCandidateAttr,
      });
      const chosenRawSrc =
        attrs.src ||
        attrs['data-src'] ||
        attrs['data-lazy-src'] ||
        attrs['data-original'];
      const normalizedImgSrc = chosenRawSrc
        ? normalizeArticleImageUrl(chosenRawSrc, baseUrl)
        : null;

      const rawImgSrcset = attrs.srcset || attrs['data-srcset'];
      const imgSrcsetEntries = rawImgSrcset
        ? parseSrcsetCandidates(rawImgSrcset, resolveUrl)
        : [];

      const rankedOptions: RankedSourceOption[] = [
        ...(pictureContext ? pictureContext.sourceOptions : []),
      ];
      let localOrder = pictureContext ? pictureContext.nextOrder : 0;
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
        ...(pictureContext ? pictureContext.matchUrls : []),
        ...imgSrcsetEntries.map((entry) => entry.url),
        ...(normalizedImgSrc ? [normalizedImgSrc] : []),
      ]);

      const candidate: ExtractedCandidate = {
        src: bestSrc,
        alt: attrs.alt ?? '',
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
    if (code === 41 || isUnicodeWhitespaceCode(code)) {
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

  const resumeInSrc = findBangBracketInRange(
    text,
    lastBracketInSrc !== -1 ? lastBracketInSrc + 1 : srcStart,
    srcEnd,
  );

  if (text.charCodeAt(srcEnd) === 41) {
    return {
      matched: true,
      rawUrl: text.slice(srcStart, srcEnd),
      nextCursor: srcEnd + 1,
    };
  }

  let wsEnd = srcEnd;
  while (
    wsEnd < text.length &&
    isUnicodeWhitespaceCode(text.charCodeAt(wsEnd))
  ) {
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

function scanMarkdownCandidates(
  rawText: string,
  baseUrl: string,
  onCandidate: (candidate: ExtractedCandidate) => boolean,
): boolean {
  if (rawText.indexOf('![') === -1) return true;
  const withoutCode = stripMarkdownCodeLinear(rawText);
  const text =
    withoutCode.indexOf('<!') === -1
      ? withoutCode
      : stripHtmlComments(stripDoctypeDeclarations(withoutCode));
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
    while (
      back >= lastConsumedEnd &&
      isUnicodeWhitespaceCode(text.charCodeAt(back))
    ) {
      back--;
    }
    const hasLeadingLinkBracket =
      back >= lastConsumedEnd &&
      text.charCodeAt(back) === 91 &&
      (back === 0 || text.charCodeAt(back - 1) !== 33);

    if (hasLeadingLinkBracket) {
      let fwd = imgTarget.nextCursor;
      while (
        fwd < text.length &&
        isUnicodeWhitespaceCode(text.charCodeAt(fwd))
      ) {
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
          if (isUsableImageSrc(rawImgSrc)) {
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
        if (isUsableImageSrc(rawImgSrc)) {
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
    if (isUsableImageSrc(rawImgSrc)) {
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
  const html = decodeEscapedScannerTags(text);
  if (!scanHtmlCandidates(html, baseUrl, onCandidate)) {
    return false;
  }
  return scanMarkdownCandidates(text, baseUrl, onCandidate);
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
