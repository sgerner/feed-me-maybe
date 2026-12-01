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
    if (
      parsed.searchParams.get('name')?.toLowerCase() === 'orig' ||
      parsed.searchParams.get('name')?.toLowerCase() === 'large'
    ) {
      return {
        width:
          parsed.searchParams.get('name')?.toLowerCase() === 'orig'
            ? 4096
            : 2048,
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

function findTagEnd(html: string, startIndex: number): number {
  let quote: '"' | "'" | null = null;
  for (let i = startIndex; i < html.length; i++) {
    const ch = html[i];
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '>') {
      return i;
    }
  }
  return -1;
}

function parseTagAttributes(attrSource: string): Map<string, string> {
  const attrs = new Map<string, string>();
  const attrRegex =
    /([a-zA-Z_:][\w:.-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let match: RegExpExecArray | null;
  while ((match = attrRegex.exec(attrSource)) !== null) {
    const name = match[1].toLowerCase();
    const rawValue = match[2] ?? match[3] ?? match[4] ?? '';
    attrs.set(name, decodeHtmlEntities(rawValue));
  }
  return attrs;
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

function extractImageCandidates(
  text: string,
  baseUrl: string,
): ExtractedCandidate[] {
  const candidates: ExtractedCandidate[] = [];
  const resolveUrl = (value: string | undefined): string | undefined =>
    value ? (normalizeArticleImageUrl(value, baseUrl) ?? undefined) : undefined;

  const decodedSource =
    !/<[a-zA-Z]/.test(text) && /&lt;[a-zA-Z]/.test(text)
      ? decodeHtmlEntities(text)
      : text.replace(/&lt;img\b[^<\n]*?&gt;/gi, (tag) =>
          decodeHtmlEntities(tag),
        );

  const html = decodedSource
    .replace(/<!--[\s\S]*?(?:-->|$)/g, '')
    .replace(/<!DOCTYPE[^>]*(?:>|$)/gi, '')
    .replace(/<\?[\s\S]*?(?:\?>|$)/g, '')
    .replace(/<!\[CDATA\[([\s\S]*?)(?:\]\]>|$)/g, '$1');

  const figureStack: FigureContext[] = [];
  let pictureContext: PictureContext | null = null;
  let anchorContext: AnchorContext | null = null;
  const nonContentStack: string[] = [];
  const nonContentCounts = new Map<string, number>();

  const emitCandidate = (candidate: ExtractedCandidate) => {
    candidates.push(candidate);
    const activeFigure = figureStack[figureStack.length - 1];
    if (activeFigure && activeFigure.figcaptionDepth === 0) {
      activeFigure.candidates.push(candidate);
    }
  };

  const flushAnchor = () => {
    if (!anchorContext) return;
    const ctx = anchorContext;
    anchorContext = null;
    if (ctx.hasText || !ctx.images.length) return;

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
      emitCandidate(image);
    }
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

    const headMatch = html
      .slice(lt)
      .match(/^<(\/?)([a-zA-Z][a-zA-Z0-9:-]*)(?=[\s/>])/);
    if (!headMatch) {
      appendVisibleText('<');
      i = lt + 1;
      continue;
    }

    const isClosing = headMatch[1] === '/';
    const tagName = headMatch[2].toLowerCase();
    const attrStart = lt + headMatch[0].length;
    const tagEnd = findTagEnd(html, attrStart);
    if (tagEnd === -1) {
      break;
    }

    const rawAttrPart = html.slice(attrStart, tagEnd);
    const selfClosing = /\/\s*$/.test(rawAttrPart);
    i = tagEnd + 1;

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
      if (isClosing) {
        flushAnchor();
      } else {
        flushAnchor();
        if (!selfClosing) {
          const attrs = parseTagAttributes(rawAttrPart.replace(/\/\s*$/, ''));
          anchorContext = {
            rawHref: attrs.get('href'),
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
      const attrs = parseTagAttributes(rawAttrPart.replace(/\/\s*$/, ''));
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
      const attrs = parseTagAttributes(rawAttrPart.replace(/\/\s*$/, ''));
      const rawSrc = attrs.get('src');
      const chosenRawSrc = !isPlaceholderImageSrc(rawSrc)
        ? rawSrc
        : attrs.get('data-src') ||
          attrs.get('data-lazy-src') ||
          attrs.get('data-original');
      const normalizedImgSrc =
        chosenRawSrc && !isPlaceholderImageSrc(chosenRawSrc)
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
      } else {
        emitCandidate(candidate);
      }
    }
  }

  flushAnchor();
  while (figureStack.length > 0) {
    flushFigure(figureStack.pop()!);
  }

  const markdownSource = text
    .replace(/```[\s\S]*?```/g, (block) => ' '.repeat(block.length))
    .replace(/`[^`\n]+`/g, (span) => ' '.repeat(span.length));

  const linkedRanges: [number, number][] = [];
  const linkedMdRegex =
    /\[\s*!\[([^\]]*)]\(([^)\s]+)(?:\s+"[^"]*")?\)\s*]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
  for (const match of markdownSource.matchAll(linkedMdRegex)) {
    const start = match.index ?? 0;
    linkedRanges.push([start, start + match[0].length]);
    const [, rawAlt, rawImgSrc, rawHref] = match;
    if (isPlaceholderImageSrc(rawImgSrc)) continue;
    const normalizedImg = normalizeArticleImageUrl(rawImgSrc, baseUrl);
    if (!normalizedImg) continue;
    const linkUrl = normalizeLinkUrl(rawHref, baseUrl);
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
  }

  for (const match of markdownSource.matchAll(
    /!\[([^\]]*)]\(([^)\s]+)(?:\s+"[^"]*")?\)/g,
  )) {
    const idx = match.index ?? 0;
    if (linkedRanges.some(([start, end]) => idx >= start && idx < end)) {
      continue;
    }
    const [, rawAlt, rawSrc] = match;
    if (isPlaceholderImageSrc(rawSrc)) continue;
    const normalizedImg = normalizeArticleImageUrl(rawSrc, baseUrl);
    if (normalizedImg) {
      candidates.push({
        src: normalizedImg,
        alt: decodeHtmlEntities(rawAlt),
        matchUrls: [normalizedImg],
      });
    }
  }

  return candidates;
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
