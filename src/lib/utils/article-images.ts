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

function isPlaceholderImageSrc(value: string | undefined): boolean {
  if (!value) return true;
  const trimmed = decodeHtmlEntities(value).trim();
  return !trimmed || /^(?:data:|blob:|about:)/i.test(trimmed);
}

export function normalizeArticleImageUrl(
  candidate: string,
  baseUrl: string,
): string | null {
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
    return /^[a-z][a-z0-9+.-]*:/i.test(trimmed) ? null : trimmed;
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
    isAsciiAlphaCode(code) ||
    (code >= 48 && code <= 57) ||
    code === 95 ||
    code === 58 ||
    code === 45 ||
    code === 46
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

function hasAnyRawHtmlTagStart(text: string): boolean {
  let pos = 0;
  while (pos < text.length) {
    const lt = text.indexOf('<', pos);
    if (lt === -1 || lt + 1 >= text.length) return false;
    if (isAsciiAlphaCode(text.charCodeAt(lt + 1))) {
      return true;
    }
    pos = lt + 1;
  }
  return false;
}

function prepareHtmlForImageScan(text: string): string {
  if (
    /^\s*&lt;(?!img(?:[\s/>]|$))[a-zA-Z]/i.test(text) &&
    !hasAnyRawHtmlTagStart(text)
  ) {
    return decodeHtmlEntities(text);
  }
  return decodeEscapedImgTags(text);
}

function parseTagAttributesInRange(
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
      attrs.set(name, '');
      continue;
    }

    pos++; // skip '='
    while (pos < endIndex && isWhitespaceCode(html.charCodeAt(pos))) {
      pos++;
    }
    if (pos >= endIndex) {
      attrs.set(name, '');
      break;
    }

    const quote = html[pos];
    if (quote === '"' || quote === "'") {
      pos++;
      const valueStart = pos;
      while (pos < endIndex && html[pos] !== quote) {
        pos++;
      }
      attrs.set(name, decodeHtmlEntities(html.slice(valueStart, pos)));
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
        attrs.set(name, decodeHtmlEntities(html.slice(valueStart, valueEnd)));
      } else {
        attrs.set(name, '');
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

function scanHtmlContentCandidates(
  html: string,
  baseUrl: string,
  candidates: ExtractedCandidate[],
  maxCandidates: number,
): boolean {
  const resolveUrl = (value: string | undefined): string | undefined =>
    value ? (normalizeArticleImageUrl(value, baseUrl) ?? undefined) : undefined;

  const figureStack: FigureContext[] = [];
  let pictureContext: PictureContext | null = null;
  let anchorContext: AnchorContext | null = null;
  const nonContentStack: string[] = [];
  const nonContentCounts = new Map<string, number>();

  const emitCandidate = (candidate: ExtractedCandidate): boolean => {
    candidates.push(candidate);
    const activeFigure = figureStack[figureStack.length - 1];
    if (activeFigure && activeFigure.figcaptionDepth === 0) {
      activeFigure.candidates.push(candidate);
    }
    return candidates.length < maxCandidates;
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

  const flushFigure = (fig: FigureContext): void => {
    if (!fig.captionParts.length || !fig.candidates.length) return;
    const caption = fig.captionParts.join('').replace(/\s+/g, ' ').trim();
    if (!caption) return;
    for (const candidate of fig.candidates) {
      if (!candidate.caption) {
        candidate.caption = caption;
      }
    }
  };

  const appendVisibleSlice = (start: number, end: number): void => {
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

  const appendVisibleLiteral = (literal: string): void => {
    if (!literal || nonContentStack.length > 0) return;
    if (anchorContext && !anchorContext.hasText && literal.trim()) {
      anchorContext.hasText = true;
    }
    const activeFigure = figureStack[figureStack.length - 1];
    if (activeFigure && activeFigure.figcaptionDepth > 0) {
      activeFigure.captionParts.push(literal);
    }
  };

  let cursor = 0;
  while (cursor < html.length) {
    const lt = html.indexOf('<', cursor);
    if (lt === -1) {
      appendVisibleSlice(cursor, html.length);
      break;
    }

    if (lt > cursor) {
      appendVisibleSlice(cursor, lt);
    }

    if (lt + 1 >= html.length) {
      appendVisibleLiteral('<');
      break;
    }

    const secondCode = html.charCodeAt(lt + 1);

    // Comments, CDATA, and <!DOCTYPE ...>
    if (secondCode === 33) {
      if (
        lt + 3 < html.length &&
        html.charCodeAt(lt + 2) === 45 &&
        html.charCodeAt(lt + 3) === 45
      ) {
        const commentEnd = html.indexOf('-->', lt + 4);
        if (commentEnd === -1) break;
        cursor = commentEnd + 3;
        continue;
      }
      if (html.startsWith('<![CDATA[', lt)) {
        const cdataEnd = html.indexOf(']]>', lt + 9);
        if (cdataEnd === -1) {
          appendVisibleSlice(lt + 9, html.length);
          break;
        }
        appendVisibleSlice(lt + 9, cdataEnd);
        cursor = cdataEnd + 3;
        continue;
      }
      if (lt + 2 < html.length && isAsciiAlphaCode(html.charCodeAt(lt + 2))) {
        const declEnd = html.indexOf('>', lt + 2);
        if (declEnd === -1) break;
        cursor = declEnd + 1;
        continue;
      }
      appendVisibleLiteral('<');
      cursor = lt + 1;
      continue;
    }

    // Processing instructions <?...?>
    if (secondCode === 63) {
      const piEnd = html.indexOf('?>', lt + 2);
      if (piEnd === -1) break;
      cursor = piEnd + 2;
      continue;
    }

    const isClosing = secondCode === 47;
    const nameStart = isClosing ? lt + 2 : lt + 1;
    if (
      nameStart >= html.length ||
      !isAsciiAlphaCode(html.charCodeAt(nameStart))
    ) {
      appendVisibleLiteral('<');
      cursor = lt + 1;
      continue;
    }

    let nameEnd = nameStart + 1;
    while (
      nameEnd < html.length &&
      isTagNameCharCode(html.charCodeAt(nameEnd))
    ) {
      nameEnd++;
    }

    if (nameEnd >= html.length) {
      break;
    }

    const delimCode = html.charCodeAt(nameEnd);
    if (delimCode !== 62 && delimCode !== 47 && !isWhitespaceCode(delimCode)) {
      appendVisibleLiteral('<');
      cursor = lt + 1;
      continue;
    }

    let scanPos = nameEnd;
    let quote: '"' | "'" | null = null;
    let tagEnd = -1;
    let restartAt = -1;
    let selfClosing = false;

    while (scanPos < html.length) {
      const ch = html[scanPos];
      if (quote !== null) {
        if (ch === quote) quote = null;
        scanPos++;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
        selfClosing = false;
        scanPos++;
      } else if (ch === '<') {
        restartAt = scanPos;
        break;
      } else if (ch === '>') {
        tagEnd = scanPos;
        break;
      } else {
        if (ch === '/') {
          selfClosing = true;
        } else if (!isWhitespaceCode(html.charCodeAt(scanPos))) {
          selfClosing = false;
        }
        scanPos++;
      }
    }

    if (restartAt !== -1) {
      cursor = restartAt;
      continue;
    }
    if (tagEnd === -1) {
      break;
    }

    const tagName = html.slice(nameStart, nameEnd).toLowerCase();
    cursor = tagEnd + 1;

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
        const closedFigure = figureStack.pop();
        if (closedFigure) {
          flushFigure(closedFigure);
          const parentFigure = figureStack[figureStack.length - 1];
          if (parentFigure && parentFigure.figcaptionDepth === 0) {
            parentFigure.candidates.push(...closedFigure.candidates);
          }
        }
      } else if (!selfClosing) {
        figureStack.push({
          candidates: [],
          captionParts: [],
          figcaptionDepth: 0,
        });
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
      if (!flushAnchor()) {
        return false;
      }
      if (!isClosing && !selfClosing) {
        const attrs = parseTagAttributesInRange(html, nameEnd, tagEnd);
        anchorContext = {
          rawHref: attrs.get('href'),
          hasText: false,
          images: [],
        };
      }
      continue;
    }

    if (isClosing) {
      continue;
    }

    if (tagName === 'source' && pictureContext) {
      const attrs = parseTagAttributesInRange(html, nameEnd, tagEnd);
      const mimeType = attrs.get('type')?.trim();
      if (mimeType && !/^image\//i.test(mimeType)) {
        continue;
      }
      const rawSrcset = attrs.get('srcset') || attrs.get('data-srcset');
      if (!rawSrcset) continue;
      const parsedCandidates = parseSrcsetCandidates(rawSrcset, resolveUrl);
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
      const attrs = parseTagAttributesInRange(html, nameEnd, tagEnd);
      const chosenRawSrc = selectAttrCandidateSrc(attrs);
      const normalizedImgSrc = chosenRawSrc
        ? normalizeArticleImageUrl(chosenRawSrc, baseUrl)
        : null;

      const rawImgSrcset = attrs.get('srcset') || attrs.get('data-srcset');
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

  if (!flushAnchor()) {
    return false;
  }
  while (figureStack.length > 0) {
    flushFigure(figureStack.pop()!);
  }
  return true;
}

function maskMarkdownCodeSpans(text: string): string {
  const firstTick = text.indexOf('`');
  if (firstTick === -1) return text;

  const chunks: string[] = [];
  let lastEmit = 0;
  let cursor = firstTick;
  let lineEnd = -1;
  let noMoreDoubleTicks = false;
  let minUnclosedFenceLen = Infinity;

  while (cursor < text.length) {
    const tick =
      cursor === firstTick && lastEmit === 0
        ? firstTick
        : text.indexOf('`', cursor);
    if (tick === -1) break;

    let runEnd = tick + 1;
    while (runEnd < text.length && text.charCodeAt(runEnd) === 96) {
      runEnd++;
    }
    const tickCount = runEnd - tick;

    if (tickCount >= 3) {
      if (tickCount >= minUnclosedFenceLen) {
        cursor = runEnd;
        continue;
      }
      const fence = '`'.repeat(tickCount);
      const closeFence = text.indexOf(fence, runEnd);
      if (closeFence === -1) {
        minUnclosedFenceLen = tickCount;
        cursor = runEnd;
        continue;
      }
      let fenceEnd = closeFence + tickCount;
      while (fenceEnd < text.length && text.charCodeAt(fenceEnd) === 96) {
        fenceEnd++;
      }
      if (tick > lastEmit) {
        chunks.push(text.slice(lastEmit, tick));
      }
      chunks.push(' '.repeat(fenceEnd - tick));
      lastEmit = fenceEnd;
      cursor = fenceEnd;
      continue;
    }

    if (tick >= lineEnd) {
      lineEnd = findLineEnd(text, tick);
    }

    if (tickCount === 2) {
      if (noMoreDoubleTicks) {
        cursor = runEnd;
        continue;
      }
      const closeDouble = text.indexOf('``', runEnd);
      if (closeDouble === -1) {
        noMoreDoubleTicks = true;
        cursor = runEnd;
        continue;
      }
      if (closeDouble < lineEnd && closeDouble > runEnd) {
        const spanEnd = closeDouble + 2;
        if (tick > lastEmit) {
          chunks.push(text.slice(lastEmit, tick));
        }
        chunks.push(' '.repeat(spanEnd - tick));
        lastEmit = spanEnd;
        cursor = spanEnd;
        continue;
      }
      cursor = runEnd;
      continue;
    }

    // Single backtick inline code span on the current line
    const closeSingle = text.indexOf('`', runEnd);
    if (closeSingle === -1) {
      break;
    }
    if (closeSingle >= lineEnd) {
      cursor = closeSingle;
      continue;
    }
    if (
      closeSingle > runEnd &&
      (closeSingle + 1 >= text.length ||
        text.charCodeAt(closeSingle + 1) !== 96)
    ) {
      const spanEnd = closeSingle + 1;
      if (tick > lastEmit) {
        chunks.push(text.slice(lastEmit, tick));
      }
      chunks.push(' '.repeat(spanEnd - tick));
      lastEmit = spanEnd;
      cursor = spanEnd;
      continue;
    }
    cursor = closeSingle;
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

type MarkdownParenParseResult =
  | { matched: true; target: string; end: number }
  | { matched: false; failCursor: number; hitEof: boolean };

function parseMarkdownParenTarget(
  text: string,
  startIndex: number,
): MarkdownParenParseResult {
  let targetEnd = startIndex;
  let lastBracketInTarget = -1;

  while (targetEnd < text.length) {
    const code = text.charCodeAt(targetEnd);
    if (code === 41 || isWhitespaceCode(code)) {
      break;
    }
    if (code === 93) {
      lastBracketInTarget = targetEnd;
    }
    targetEnd++;
  }

  if (targetEnd === startIndex) {
    return { matched: false, failCursor: startIndex, hitEof: false };
  }
  if (targetEnd >= text.length) {
    return { matched: false, failCursor: text.length, hitEof: true };
  }

  if (text.charCodeAt(targetEnd) === 41) {
    return {
      matched: true,
      target: text.slice(startIndex, targetEnd),
      end: targetEnd + 1,
    };
  }

  const resumeInTarget = findBangBracketInRange(
    text,
    lastBracketInTarget !== -1 ? lastBracketInTarget + 1 : startIndex,
    targetEnd,
  );

  let wsEnd = targetEnd;
  while (wsEnd < text.length && isWhitespaceCode(text.charCodeAt(wsEnd))) {
    wsEnd++;
  }
  if (wsEnd >= text.length) {
    return {
      matched: false,
      failCursor: resumeInTarget !== -1 ? resumeInTarget : text.length,
      hitEof: resumeInTarget === -1,
    };
  }

  if (text.charCodeAt(wsEnd) !== 34) {
    return {
      matched: false,
      failCursor: resumeInTarget !== -1 ? resumeInTarget : wsEnd,
      hitEof: false,
    };
  }

  const closeQuote = text.indexOf('"', wsEnd + 1);
  if (closeQuote === -1) {
    return {
      matched: false,
      failCursor: resumeInTarget !== -1 ? resumeInTarget : wsEnd + 1,
      hitEof: false,
    };
  }

  if (closeQuote + 1 < text.length && text.charCodeAt(closeQuote + 1) === 41) {
    return {
      matched: true,
      target: text.slice(startIndex, targetEnd),
      end: closeQuote + 2,
    };
  }

  return {
    matched: false,
    failCursor: resumeInTarget !== -1 ? resumeInTarget : wsEnd + 1,
    hitEof: false,
  };
}

function scanMarkdownCandidates(
  rawText: string,
  baseUrl: string,
  candidates: ExtractedCandidate[],
  maxCandidates: number,
): boolean {
  if (rawText.indexOf('![') === -1) return true;
  const text = maskMarkdownCodeSpans(rawText);

  let cursor = 0;
  let wrapperFloor = 0;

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

    const parsedImg = parseMarkdownParenTarget(text, closeBracket + 2);
    if (!parsedImg.matched) {
      if (parsedImg.hitEof) break;
      cursor = parsedImg.failCursor;
      continue;
    }

    const rawAlt = text.slice(open + 2, closeBracket);
    const rawImgSrc = parsedImg.target;
    const imgEnd = parsedImg.end;

    // Check if wrapped in `[ ![alt](src) ](href "title")`
    let linkedHref: string | undefined;
    let nextCursor = imgEnd;

    let left = open - 1;
    while (left >= wrapperFloor && isWhitespaceCode(text.charCodeAt(left))) {
      left--;
    }
    if (
      left >= wrapperFloor &&
      text.charCodeAt(left) === 91 &&
      (left === 0 || text.charCodeAt(left - 1) !== 33)
    ) {
      let right = imgEnd;
      while (right < text.length && isWhitespaceCode(text.charCodeAt(right))) {
        right++;
      }
      if (
        right + 1 < text.length &&
        text.charCodeAt(right) === 93 &&
        text.charCodeAt(right + 1) === 40
      ) {
        const parsedLink = parseMarkdownParenTarget(text, right + 2);
        if (parsedLink.matched) {
          linkedHref = parsedLink.target;
          nextCursor = parsedLink.end;
        }
      }
    }

    cursor = nextCursor;
    wrapperFloor = nextCursor;

    if (isPlaceholderImageSrc(rawImgSrc)) continue;
    const normalizedImg = normalizeArticleImageUrl(rawImgSrc, baseUrl);
    if (!normalizedImg) continue;

    if (linkedHref !== undefined) {
      const linkUrl = normalizeLinkUrl(linkedHref, baseUrl);
      if (linkUrl && isImageTargetUrl(linkUrl)) {
        candidates.push({
          src: linkUrl,
          alt: decodeHtmlEntities(rawAlt),
          matchUrls: uniqueUrls([linkUrl, normalizedImg]),
          upgradedFromLink: true,
        });
      } else {
        candidates.push({
          src: normalizedImg,
          alt: decodeHtmlEntities(rawAlt),
          ...(linkUrl ? { linkHref: linkUrl } : {}),
          matchUrls: [normalizedImg],
        });
      }
    } else {
      candidates.push({
        src: normalizedImg,
        alt: decodeHtmlEntities(rawAlt),
        matchUrls: [normalizedImg],
      });
    }

    if (candidates.length >= maxCandidates) {
      return false;
    }
  }

  return true;
}

function extractImageCandidates(
  text: string,
  baseUrl: string,
  maxCandidates = Infinity,
): ExtractedCandidate[] {
  const candidates: ExtractedCandidate[] = [];
  if (!text || maxCandidates <= 0) return candidates;

  const html = prepareHtmlForImageScan(text);
  if (!scanHtmlContentCandidates(html, baseUrl, candidates, maxCandidates)) {
    return candidates;
  }

  scanMarkdownCandidates(text, baseUrl, candidates, maxCandidates);
  return candidates;
}

export function extractFirstContentImageSrc(
  content: string | null | undefined,
  baseUrl = '',
): string | null {
  if (!content) return null;
  const first = extractImageCandidates(content, baseUrl, 1)[0];
  return first?.src ?? null;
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

  const firstContentCandidate = extractImageCandidates(
    options.content,
    options.articleUrl,
    1,
  )[0];
  if (!firstContentCandidate) return true;

  const heroKey = getCanonicalImageKey(normalizedHero);
  for (const url of [
    firstContentCandidate.src,
    ...firstContentCandidate.matchUrls,
  ]) {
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
