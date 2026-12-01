import {
  decodeHtmlEntities,
  findTagEnd,
  parseOpeningTagAttributes,
} from '#lib/utils/format.ts';

type ArticleImageSource = 'hero' | 'content';

export type ArticleImage = {
  src: string;
  alt: string;
  source: ArticleImageSource;
};

function isPlaceholderImageSrc(value: string | undefined): boolean {
  if (!value) return true;
  const trimmed = value.trim();
  return !trimmed || /^(?:data:|blob:|about:)/i.test(trimmed);
}

function normalizeImageUrl(candidate: string, baseUrl: string): string | null {
  const trimmed = candidate.trim();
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

function extractImageCandidates(text: string): { src: string; alt: string }[] {
  const candidates: { src: string; alt: string }[] = [];
  const html = text.replace(/&lt;img\b.*?&gt;/gi, (tag) =>
    decodeHtmlEntities(tag),
  );
  const lowerHtml = html.toLowerCase();
  let cursor = 0;
  while (cursor < lowerHtml.length) {
    const openIndex = lowerHtml.indexOf('<img', cursor);
    if (openIndex === -1) break;

    const afterName = openIndex + 4;
    const boundary = html[afterName];
    if (
      boundary !== undefined &&
      boundary !== '>' &&
      boundary !== '/' &&
      !/\s/.test(boundary)
    ) {
      cursor = afterName;
      continue;
    }

    const tagEnd = findTagEnd(html, afterName, { recoverUnclosedQuotes: true });
    if (tagEnd === -1) break;

    const attrs = parseOpeningTagAttributes(html.slice(afterName, tagEnd));
    const rawSrc = attrs.src;
    const src = !isPlaceholderImageSrc(rawSrc)
      ? rawSrc
      : attrs['data-src'] || attrs['data-lazy-src'] || attrs['data-original'];
    if (src && !isPlaceholderImageSrc(src)) {
      candidates.push({ src, alt: attrs.alt ?? '' });
    }
    cursor = tagEnd + 1;
  }

  for (const [, alt, rawSrc] of text.matchAll(
    /!\[([^\]]*)]\(([^)\s]+)(?:\s+"[^"]*")?\)/g,
  )) {
    const src = decodeHtmlEntities(rawSrc);
    if (!isPlaceholderImageSrc(src)) {
      candidates.push({ src, alt: decodeHtmlEntities(alt) });
    }
  }
  return candidates;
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
