import { marked } from 'marked';
import {
  hasShortcutModifiers,
  isEditableTarget,
  isModalTargetOrOpen,
} from '#lib/utils/keyboard-shortcuts.ts';

const ALLOWED_TAGS = new Set<string>([
  'a',
  'abbr',
  'b',
  'blockquote',
  'br',
  'caption',
  'cite',
  'code',
  'col',
  'colgroup',
  'dd',
  'del',
  'details',
  'div',
  'dl',
  'dt',
  'em',
  'figcaption',
  'figure',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'hr',
  'i',
  'img',
  'ins',
  'kbd',
  'li',
  'mark',
  'ol',
  'p',
  'picture',
  'pre',
  'q',
  's',
  'samp',
  'small',
  'source',
  'span',
  'strong',
  'sub',
  'summary',
  'sup',
  'table',
  'tbody',
  'td',
  'tfoot',
  'th',
  'thead',
  'tr',
  'u',
  'ul',
]);

const VOID_TAGS = new Set<string>(['br', 'col', 'hr', 'img', 'source']);

const NON_TEXT_TAGS = new Set<string>([
  'button',
  'dialog',
  'form',
  'label',
  'select',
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
]);

const GLOBAL_ATTRIBUTES = new Set<string>(['dir', 'id', 'lang', 'title']);

export const USER_CONTENT_ID_PREFIX = 'user-content-';

const USER_CONTENT_ID_ATTR_RE = new RegExp(
  `\\bid="${USER_CONTENT_ID_PREFIX}`,
  'gi',
);

export function stripHtmlToText(value: unknown): string {
  if (typeof value !== 'string' || !value) return '';
  return value
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function countUserContentIds(html: unknown): number {
  if (typeof html !== 'string' || !html) return 0;
  return (html.match(USER_CONTENT_ID_ATTR_RE) ?? []).length;
}

export function restoresUserContentIds(
  nextHtml: unknown,
  previousHtml: unknown,
  expectedTextLength?: number,
): boolean {
  const nextText = stripHtmlToText(nextHtml);
  if (
    expectedTextLength !== undefined &&
    nextText.length !== expectedTextLength
  ) {
    return false;
  }
  return (
    nextText === stripHtmlToText(previousHtml) &&
    countUserContentIds(nextHtml) > countUserContentIds(previousHtml)
  );
}

const SAFE_ANCHOR_TOKEN_RE = /^[\p{L}\p{N}_][\p{L}\p{N}_.:-]*$/u;
const MAX_ANCHOR_TOKEN_LENGTH = 200;
const MAX_RAW_ANCHOR_LENGTH = 2048;
const MAX_RAW_FRAGMENT_HREF_LENGTH = 2048;
const MAX_RAW_HEADERS_LENGTH = 4096;
const MAX_HEADER_TOKENS = 64;

export function normalizeUserContentId(
  raw: string | null | undefined,
): string | undefined {
  if (!raw || raw.length > MAX_RAW_ANCHOR_LENGTH) return undefined;
  const trimmed = raw.trim();
  const prefixLength = USER_CONTENT_ID_PREFIX.length;
  let offset = 0;
  while (
    offset + prefixLength <= trimmed.length &&
    trimmed.slice(offset, offset + prefixLength).toLowerCase() ===
      USER_CONTENT_ID_PREFIX
  ) {
    offset += prefixLength;
  }
  const token = offset > 0 ? trimmed.slice(offset) : trimmed;
  if (
    !token ||
    token.length > MAX_ANCHOR_TOKEN_LENGTH ||
    !SAFE_ANCHOR_TOKEN_RE.test(token)
  ) {
    return undefined;
  }
  return `${USER_CONTENT_ID_PREFIX}${token}`;
}

const TRACKING_SEARCH_PARAM_RE =
  /^(?:utm_|fbclid$|gclid$|mc_cid$|mc_eid$|ref$|rss$|feed$|source$)/i;

function normalizeComparableHostname(hostname: string): string {
  return hostname.toLowerCase().replace(/^www\./, '');
}

function decodeNonDelimiterPathSegment(segment: string): string {
  return segment
    .split(/%2[fF]/)
    .map((part) =>
      part.replace(/(?:%[0-9a-fA-F]{2})+/g, (run) => {
        try {
          return decodeURIComponent(run).replace(/%/g, '%25');
        } catch {
          return run.toUpperCase();
        }
      }),
    )
    .join('%2F');
}

export function normalizeComparablePathname(pathname: string): string {
  const trimmed = pathname.replace(/\/+$/, '') || '/';
  if (trimmed === '/') return '/';
  return trimmed.split('/').map(decodeNonDelimiterPathSegment).join('/');
}

function stripTrackingSearchParams(search: string): string {
  if (!search) return '';
  const params = new URLSearchParams(search);
  const kept: Array<[string, string]> = [];
  for (const [key, val] of params.entries()) {
    if (!TRACKING_SEARCH_PARAM_RE.test(key)) {
      kept.push([key, val]);
    }
  }
  if (kept.length === 0) return '';
  kept.sort(([a, av], [b, bv]) => a.localeCompare(b) || av.localeCompare(bv));
  return new URLSearchParams(kept).toString();
}

function urlsReferToSameDocument(candidate: URL, reference: URL): boolean {
  if (
    (candidate.protocol !== 'http:' && candidate.protocol !== 'https:') ||
    (reference.protocol !== 'http:' && reference.protocol !== 'https:')
  ) {
    return false;
  }
  if (
    normalizeComparableHostname(candidate.hostname) !==
      normalizeComparableHostname(reference.hostname) ||
    candidate.port !== reference.port
  ) {
    return false;
  }
  if (
    normalizeComparablePathname(candidate.pathname) !==
    normalizeComparablePathname(reference.pathname)
  ) {
    return false;
  }
  return (
    stripTrackingSearchParams(candidate.search) ===
    stripTrackingSearchParams(reference.search)
  );
}

export function extractSameDocumentFragment(
  rawHref: string | null | undefined,
  baseUrl?: string | null,
  alternateSameDocUrl?: string | null,
): string | null {
  if (!rawHref) return null;
  const hashPrefixMatch = /^\s*#/.exec(rawHref);
  if (hashPrefixMatch) {
    const fragmentStart = hashPrefixMatch[0].length;
    if (rawHref.length - fragmentStart > MAX_RAW_FRAGMENT_HREF_LENGTH) {
      return '';
    }
    return rawHref.slice(fragmentStart).trim();
  }
  if (/^\s*(?:mailto|tel|javascript|data|blob|about):/i.test(rawHref)) {
    return null;
  }
  const hashIndex = rawHref.indexOf('#');
  if (hashIndex === -1 || hashIndex > MAX_RAW_FRAGMENT_HREF_LENGTH) {
    return null;
  }
  const isExplicitHttpUrl = /^\s*(?:https?:)?\/\//i.test(rawHref);
  const candidateBases: string[] = [];
  if (baseUrl?.trim()) {
    candidateBases.push(baseUrl.trim());
  }
  if (isExplicitHttpUrl && alternateSameDocUrl?.trim()) {
    candidateBases.push(alternateSameDocUrl.trim());
  }
  if (candidateBases.length === 0) return null;

  for (const candidateBase of candidateBases) {
    try {
      const base = new URL(candidateBase);
      if (base.protocol !== 'http:' && base.protocol !== 'https:') {
        continue;
      }
      if (rawHref.length - hashIndex > MAX_RAW_FRAGMENT_HREF_LENGTH) {
        const resolvedPrefix = new URL(
          rawHref.slice(0, hashIndex).trim(),
          base,
        );
        if (urlsReferToSameDocument(resolvedPrefix, base)) {
          return '';
        }
        continue;
      }
      const trimmed = rawHref.trim();
      const resolved = new URL(trimmed, base);
      if (urlsReferToSameDocument(resolved, base)) {
        const trimmedHashIndex = trimmed.indexOf('#');
        const fragment = resolved.hash
          ? resolved.hash.slice(1)
          : trimmed.slice(trimmedHashIndex + 1);
        return fragment.trim();
      }
    } catch {
      // Ignore malformed candidate base or href and check remaining bases.
    }
  }
  return null;
}

export function normalizeFragmentHref(
  rawHref: string | null | undefined,
  baseUrl?: string | null,
  alternateSameDocUrl?: string | null,
): string | undefined {
  const rawFragment = extractSameDocumentFragment(
    rawHref,
    baseUrl,
    alternateSameDocUrl,
  );
  if (!rawFragment || rawFragment.length > MAX_RAW_FRAGMENT_HREF_LENGTH) {
    return undefined;
  }
  let decoded = rawFragment;
  try {
    decoded = decodeURIComponent(rawFragment);
  } catch {
    // Keep raw fragment when percent-encoding is malformed.
  }
  const normalizedId = normalizeUserContentId(decoded);
  return normalizedId ? `#${normalizedId}` : undefined;
}

const ALLOWED_ATTRIBUTES: Record<string, Set<string>> = {
  a: new Set(['href', 'target', 'rel', 'id', 'aria-label', 'data-image-link']),
  col: new Set(['span', 'width']),
  colgroup: new Set(['span', 'width']),
  details: new Set(['open']),
  h1: new Set(['id']),
  h2: new Set(['id']),
  h3: new Set(['id']),
  h4: new Set(['id']),
  h5: new Set(['id']),
  h6: new Set(['id']),
  img: new Set([
    'src',
    'srcset',
    'sizes',
    'alt',
    'width',
    'height',
    'loading',
    'decoding',
  ]),
  li: new Set(['value']),
  ol: new Set(['start', 'reversed', 'type']),
  pre: new Set(['tabindex', 'role', 'aria-label']),
  source: new Set(['srcset', 'sizes', 'media', 'type']),
  table: new Set([
    'border',
    'cellpadding',
    'cellspacing',
    'summary',
    'aria-label',
    'aria-describedby',
  ]),
  td: new Set(['id', 'colspan', 'rowspan', 'headers']),
  th: new Set(['id', 'colspan', 'rowspan', 'headers', 'scope', 'abbr']),
};

const NAMED_ENTITIES: Record<string, string> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&apos;': "'",
  '&#39;': "'",
  '&#x27;': "'",
  '&#x2f;': '/',
  '&#47;': '/',
  '&nbsp;': ' ',
  '&colon;': ':',
  '&tab;': '\t',
  '&newline;': '\n',
  '&hellip;': '…',
  '&ldquo;': '“',
  '&lsquo;': '‘',
  '&mdash;': '—',
  '&ndash;': '–',
  '&rdquo;': '”',
  '&rsquo;': '’',
};

export function decodeHtmlEntities(text: string): string {
  if (!text.includes('&')) return text;
  return text.replace(
    /&(?:amp|lt|gt|quot|apos|nbsp|colon|tab|newline|hellip|ldquo|lsquo|mdash|ndash|rdquo|rsquo|#39|#x27|#x2F|#47|#(\d+)|#x([0-9a-fA-F]+));/gi,
    (match, dec, hex) => {
      if (dec !== undefined) {
        const code = Number.parseInt(dec, 10);
        return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
          ? String.fromCodePoint(code)
          : match;
      }
      if (hex !== undefined) {
        const code = Number.parseInt(hex, 16);
        return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
          ? String.fromCodePoint(code)
          : match;
      }
      return NAMED_ENTITIES[match.toLowerCase()] ?? match;
    },
  );
}

function escapeAttribute(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function stripControlAndSpace(value: string): string {
  let out = '';
  for (let i = 0; i < value.length; i++) {
    if (value.charCodeAt(i) > 32) {
      out += value[i];
    }
  }
  return out;
}

function isPlaceholderSrc(value: string | undefined): boolean {
  if (!value) return true;
  const normalized = stripControlAndSpace(
    decodeHtmlEntities(value),
  ).toLowerCase();
  return !normalized || /^(?:data:|blob:|about:)/.test(normalized);
}

function hasAllowedScheme(
  url: string,
  allowedSchemes: readonly string[],
): boolean {
  const normalized = stripControlAndSpace(decodeHtmlEntities(url));
  if (!normalized) return false;
  const schemeMatch = normalized.match(/^([a-z][a-z0-9+.-]*):/i);
  if (!schemeMatch) {
    return true;
  }
  return allowedSchemes.includes(schemeMatch[1].toLowerCase());
}

export type SrcsetCandidate = {
  url: string;
  descriptor: string;
  width?: number;
  density?: number;
};

export function parseSrcsetCandidates(
  raw: string,
  resolveUrl: (value: string | undefined) => string | undefined = (value) =>
    value?.trim() || undefined,
): SrcsetCandidate[] {
  const tokens = raw.trim().split(/\s+/).filter(Boolean);
  const entries: SrcsetCandidate[] = [];
  let i = 0;
  while (i < tokens.length) {
    let urlToken = tokens[i++];
    if (urlToken === ',') continue;
    let hadTrailingComma = false;
    if (urlToken.endsWith(',')) {
      urlToken = urlToken.slice(0, -1);
      hadTrailingComma = true;
    }
    const resolved = resolveUrl(urlToken);
    let validUrl: string | undefined;
    if (
      resolved &&
      !isPlaceholderSrc(resolved) &&
      hasAllowedScheme(resolved, ['http', 'https'])
    ) {
      try {
        const parsed = new URL(resolved);
        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
          validUrl = parsed.href;
        }
      } catch {
        if (!/^[a-z][a-z0-9+.-]*:/i.test(resolved)) {
          validUrl = resolved;
        }
      }
    }

    let descriptor = '';
    let width: number | undefined;
    let density: number | undefined;
    if (!hadTrailingComma && i < tokens.length) {
      const next = tokens[i];
      const commaIdx = next.indexOf(',');
      const candidateDesc = commaIdx === -1 ? next : next.slice(0, commaIdx);
      const descMatch = candidateDesc.match(/^(\d+(?:\.\d+)?)([wx])$/i);
      if (descMatch) {
        descriptor = candidateDesc;
        const numeric = Number.parseFloat(descMatch[1]);
        if (Number.isFinite(numeric) && numeric > 0) {
          if (descMatch[2].toLowerCase() === 'w') {
            width = numeric;
          } else {
            density = numeric;
          }
        }
        if (commaIdx !== -1 && commaIdx < next.length - 1) {
          tokens[i] = next.slice(commaIdx + 1);
        } else {
          i++;
        }
      }
    }
    if (validUrl) {
      entries.push({
        url: validUrl,
        descriptor,
        ...(width !== undefined ? { width } : {}),
        ...(density !== undefined ? { density } : {}),
      });
    }
  }
  return entries;
}

export function serializeSrcsetCandidates(
  raw: string,
  resolveUrl?: (value: string | undefined) => string | undefined,
): string | undefined {
  const entries = parseSrcsetCandidates(raw, resolveUrl);
  if (!entries.length) return undefined;
  return entries
    .map(({ url, descriptor }) => (descriptor ? `${url} ${descriptor}` : url))
    .join(', ');
}

function parseTagAttributes(attrSource: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRegex =
    /([a-zA-Z_:][\w:.-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let match: RegExpExecArray | null;
  while ((match = attrRegex.exec(attrSource)) !== null) {
    const name = match[1].toLowerCase();
    const rawValue = match[2] ?? match[3] ?? match[4] ?? '';
    attrs[name] = decodeHtmlEntities(rawValue);
  }
  return attrs;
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

function addImageLinkAriaLabels(sanitizedHtml: string): string {
  if (!/<a\b/i.test(sanitizedHtml)) return sanitizedHtml;
  return sanitizedHtml.replace(
    /<a\b([^>]*)>([\s\S]*?)<\/a>/gi,
    (fullMatch, rawAttrs: string, innerHtml: string) => {
      const cleanedAttrs = rawAttrs.replace(/\s+data-image-link="[^"]*"/gi, '');
      if (!/<img\b/i.test(innerHtml)) {
        return cleanedAttrs === rawAttrs
          ? fullMatch
          : `<a${cleanedAttrs}>${innerHtml}</a>`;
      }
      const textContent = decodeHtmlEntities(
        innerHtml.replace(/<[^>]*>/g, ' '),
      ).trim();
      if (textContent) {
        return cleanedAttrs === rawAttrs
          ? fullMatch
          : `<a${cleanedAttrs}>${innerHtml}</a>`;
      }

      const hrefMatch = cleanedAttrs.match(/\bhref="([^"]*)"/i);
      const hrefText = hrefMatch ? decodeHtmlEntities(hrefMatch[1]).trim() : '';
      if (!hrefText) {
        return cleanedAttrs === rawAttrs
          ? fullMatch
          : `<a${cleanedAttrs}>${innerHtml}</a>`;
      }
      const hasRenderableImage = /<img\b[^>]*?\b(?:src|srcset)=/i.test(
        innerHtml,
      );
      const isStandaloneImageLink = Boolean(
        hasRenderableImage &&
        hrefText &&
        !hrefText.startsWith('#') &&
        !/^(?:mailto|tel):/i.test(hrefText),
      );

      let nextAttrs = cleanedAttrs;
      if (!/\baria-label\s*=/i.test(nextAttrs)) {
        const altMatch = innerHtml.match(/<img\b[^>]*?\balt="([^"]*)"/i);
        const altText = altMatch ? decodeHtmlEntities(altMatch[1]).trim() : '';
        const label = altText || hrefText || 'Linked image';
        nextAttrs += ` aria-label="${escapeAttribute(label)}"`;
      }
      if (isStandaloneImageLink) {
        nextAttrs += ' data-image-link="true"';
      }
      return nextAttrs === rawAttrs
        ? fullMatch
        : `<a${nextAttrs}>${innerHtml}</a>`;
    },
  );
}

export const MAX_OPEN_TAG_DEPTH = 256;

/**
 * Sanitize content from feeds, AI providers, archives, and Reddit before it
 * reaches a Svelte {@html} sink. Implemented without heavy Node/PostCSS CJS
 * dependencies so client and server chunks stay small and deterministic.
 */
export function sanitizeHtml(
  html: string | null | undefined,
  baseUrl?: string,
  alternateSameDocUrl?: string,
): string {
  if (!html) return '';

  const resolveUrl = (value: string | undefined): string | undefined => {
    const trimmed = value?.trim();
    if (!trimmed) return undefined;
    if (trimmed.startsWith('#')) return trimmed;
    if (trimmed.startsWith('//')) {
      if (baseUrl) {
        try {
          return new URL(trimmed, baseUrl).href;
        } catch {
          // Fall back to HTTPS upgrade when baseUrl is invalid.
        }
      }
      try {
        return new URL(`https:${trimmed}`).href;
      } catch {
        return undefined;
      }
    }
    if (!baseUrl) return trimmed;
    try {
      return new URL(trimmed, baseUrl).href;
    } catch {
      return trimmed;
    }
  };

  // Strip comments, declarations, and processing instructions first.
  const stripped = html
    .replace(/<!--[\s\S]*?(?:-->|$)/g, '')
    .replace(/<!DOCTYPE[^>]*(?:>|$)/gi, '')
    .replace(/<\?[\s\S]*?(?:\?>|$)/g, '')
    .replace(/<!\[CDATA\[([\s\S]*?)(?:\]\]>|$)/g, '$1');

  const out: string[] = [];
  const openStack: string[] = [];
  const openCounts = new Map<string, number>();
  const nonTextStack: string[] = [];
  const nonTextCounts = new Map<string, number>();
  let i = 0;

  while (i < stripped.length) {
    const lt = stripped.indexOf('<', i);
    if (lt === -1) {
      if (nonTextStack.length === 0) {
        out.push(stripped.slice(i));
      }
      break;
    }

    if (lt > i && nonTextStack.length === 0) {
      out.push(stripped.slice(i, lt));
    }

    const headMatch = stripped
      .slice(lt)
      .match(/^<(\/?)([a-zA-Z][a-zA-Z0-9:-]*)(?=[\s/>])/);
    if (!headMatch) {
      if (nonTextStack.length === 0) {
        out.push('&lt;');
      }
      i = lt + 1;
      continue;
    }

    const isClosing = headMatch[1] === '/';
    const tagName = headMatch[2].toLowerCase();
    const attrStart = lt + headMatch[0].length;
    const tagEnd = findTagEnd(stripped, attrStart);

    if (tagEnd === -1) {
      // Unclosed tag at end of input: never emit raw '<'.
      if (
        nonTextStack.length === 0 &&
        !NON_TEXT_TAGS.has(tagName) &&
        ALLOWED_TAGS.has(tagName)
      ) {
        out.push('&lt;');
      }
      break;
    }

    const rawAttrPart = stripped.slice(attrStart, tagEnd);
    const selfClosing = /\/\s*$/.test(rawAttrPart);
    i = tagEnd + 1;

    if (NON_TEXT_TAGS.has(tagName)) {
      if (isClosing) {
        if ((nonTextCounts.get(tagName) ?? 0) > 0) {
          while (nonTextStack.length > 0) {
            const closed = nonTextStack.pop()!;
            nonTextCounts.set(closed, (nonTextCounts.get(closed) ?? 1) - 1);
            if (closed === tagName) {
              break;
            }
          }
        }
      } else if (!selfClosing) {
        nonTextStack.push(tagName);
        nonTextCounts.set(tagName, (nonTextCounts.get(tagName) ?? 0) + 1);
      }
      continue;
    }

    if (nonTextStack.length > 0) {
      continue;
    }

    if (!ALLOWED_TAGS.has(tagName)) {
      continue;
    }

    if (isClosing) {
      if (VOID_TAGS.has(tagName)) continue;
      if ((openCounts.get(tagName) ?? 0) > 0) {
        while (openStack.length > 0) {
          const closed = openStack.pop()!;
          openCounts.set(closed, (openCounts.get(closed) ?? 1) - 1);
          out.push(`</${closed}>`);
          if (closed === tagName) {
            break;
          }
        }
      }
      continue;
    }

    if (!VOID_TAGS.has(tagName) && openStack.length >= MAX_OPEN_TAG_DEPTH) {
      continue;
    }

    const attrs = parseTagAttributes(rawAttrPart.replace(/\/\s*$/, ''));

    if (tagName === 'a' && !attrs.id && attrs.name) {
      attrs.id = attrs.name;
    }

    if ('id' in attrs) {
      const normalizedId = normalizeUserContentId(attrs.id);
      if (normalizedId) {
        attrs.id = normalizedId;
      } else {
        delete attrs.id;
      }
    }

    if ((tagName === 'td' || tagName === 'th') && 'headers' in attrs) {
      if (attrs.headers.length > MAX_RAW_HEADERS_LENGTH) {
        delete attrs.headers;
      } else {
        const trimmedHeaders = attrs.headers.trim();
        const normalizedHeaders = trimmedHeaders
          ? trimmedHeaders
              .split(/\s+/, MAX_HEADER_TOKENS)
              .map((token) => normalizeUserContentId(token))
              .filter((token): token is string => Boolean(token))
          : [];
        if (normalizedHeaders.length > 0) {
          attrs.headers = normalizedHeaders.join(' ');
        } else {
          delete attrs.headers;
        }
      }
    }

    if (tagName === 'a') {
      const rawHref = attrs.href;
      const isFragment =
        extractSameDocumentFragment(rawHref, baseUrl, alternateSameDocUrl) !==
        null;
      if (isFragment) {
        const normalizedFragment = normalizeFragmentHref(
          rawHref,
          baseUrl,
          alternateSameDocUrl,
        );
        if (normalizedFragment) {
          attrs.href = normalizedFragment;
        } else {
          delete attrs.href;
        }
        delete attrs.target;
        delete attrs.rel;
      } else {
        const resolvedHref = resolveUrl(rawHref);
        if (
          resolvedHref &&
          hasAllowedScheme(resolvedHref, ['http', 'https', 'mailto', 'tel'])
        ) {
          attrs.href = resolvedHref;
          attrs.target = '_blank';
          attrs.rel = 'noopener noreferrer';
        } else {
          delete attrs.href;
          delete attrs.target;
          delete attrs.rel;
        }
      }
    } else if (tagName === 'img') {
      const rawSrc = !isPlaceholderSrc(attrs.src)
        ? attrs.src
        : attrs['data-src'] ||
          attrs['data-lazy-src'] ||
          attrs['data-original'] ||
          attrs.src;
      const resolvedSrc = resolveUrl(rawSrc);
      if (
        resolvedSrc &&
        !isPlaceholderSrc(resolvedSrc) &&
        hasAllowedScheme(resolvedSrc, ['http', 'https'])
      ) {
        attrs.src = resolvedSrc;
      } else {
        delete attrs.src;
      }

      const rawSrcset = attrs.srcset || attrs['data-srcset'];
      const srcset = rawSrcset
        ? serializeSrcsetCandidates(rawSrcset, resolveUrl)
        : undefined;
      if (srcset) {
        attrs.srcset = srcset;
      } else {
        delete attrs.srcset;
      }
    } else if (tagName === 'source') {
      const rawSrcset = attrs.srcset || attrs['data-srcset'];
      const srcset = rawSrcset
        ? serializeSrcsetCandidates(rawSrcset, resolveUrl)
        : undefined;
      if (srcset) {
        attrs.srcset = srcset;
      } else {
        delete attrs.srcset;
      }
    } else if (tagName === 'pre') {
      attrs.tabindex = attrs.tabindex?.trim() || '0';
    }

    const allowedForTag = ALLOWED_ATTRIBUTES[tagName];
    const serializedAttrs: string[] = [];
    for (const [attrName, attrValue] of Object.entries(attrs)) {
      if (
        !GLOBAL_ATTRIBUTES.has(attrName) &&
        (!allowedForTag || !allowedForTag.has(attrName))
      ) {
        continue;
      }
      serializedAttrs.push(`${attrName}="${escapeAttribute(attrValue)}"`);
    }

    const attrSuffix = serializedAttrs.length
      ? ` ${serializedAttrs.join(' ')}`
      : '';
    if (VOID_TAGS.has(tagName)) {
      out.push(`<${tagName}${attrSuffix} />`);
    } else if (openStack.length < MAX_OPEN_TAG_DEPTH) {
      out.push(`<${tagName}${attrSuffix}>`);
      openStack.push(tagName);
      openCounts.set(tagName, (openCounts.get(tagName) ?? 0) + 1);
    }
  }

  while (openStack.length > 0) {
    out.push(`</${openStack.pop()!}>`);
  }

  return addImageLinkAriaLabels(out.join(''));
}

const HTML_TAG_PATTERN =
  /<\/?(?:p|div|span|a|ul|ol|li|blockquote|h[1-6]|img|figure|figcaption|table|thead|tbody|tfoot|tr|td|th|caption|colgroup|col|details|summary|pre|code|br|hr|picture|source|section|article|header|footer|main|aside)\b/i;

function looksLikeRawHtml(text: string): boolean {
  const withoutCodeSpans = text
    .replace(/```[\s\S]*?```/g, '')
    .replace(/`[^`\n]+`/g, '')
    .trim();
  if (!withoutCodeSpans) return false;
  return HTML_TAG_PATTERN.test(withoutCodeSpans);
}

const markdownRenderer = new marked.Renderer();

markdownRenderer.link = function ({ href, title, tokens, text: linkText }) {
  const renderedText = this.parser ? this.parser.parseInline(tokens) : linkText;
  const isFragment = Boolean(href && /^\s*#/.test(href));
  if (isFragment) {
    const normalizedFragment = normalizeFragmentHref(href);
    const hrefAttr = normalizedFragment
      ? ` href="${escapeAttribute(normalizedFragment)}"`
      : '';
    return `<a${hrefAttr}${title ? ` title="${escapeAttribute(title)}"` : ''}>${renderedText}</a>`;
  }
  return `<a href="${escapeAttribute(href ?? '')}"${title ? ` title="${escapeAttribute(title)}"` : ''} target="_blank" rel="noopener noreferrer">${renderedText}</a>`;
};

const MARKDOWN_PARSE_OPTIONS = {
  renderer: markdownRenderer,
  gfm: true,
  breaks: true,
  async: false as const,
};

/**
 * Formats non-HTML content by:
 * 1. Converting Markdown to HTML
 * 2. Automatically detecting and linkifying URLs (GFM)
 * 3. Ensuring external links open in a new tab while preserving #fragment links
 */
export function formatContent(
  text: string | null | undefined,
  baseUrl?: string,
  alternateSameDocUrl?: string,
): string {
  if (!text) return '';

  const html = marked.parse(text, MARKDOWN_PARSE_OPTIONS) as string;

  return sanitizeHtml(html, baseUrl, alternateSameDocUrl);
}

/**
 * Renders content that may already be HTML or may be markdown/plain text.
 * HTML is preserved only within the strict allowlist above, without decoding
 * escaped entities inside raw HTML documents (so escaped generics, comparisons,
 * and JSX inside <code>/<pre> are never turned into tags and stripped).
 */
export function renderContent(
  text: string | null | undefined,
  baseUrl?: string,
  alternateSameDocUrl?: string,
): string {
  if (!text) return '';

  if (looksLikeRawHtml(text)) {
    return sanitizeHtml(text, baseUrl, alternateSameDocUrl);
  }

  // Support feeds whose entire payload was entity-encoded HTML with zero raw tags
  if (/^\s*&lt;[a-zA-Z]/.test(text)) {
    const decoded = decodeHtmlEntities(text);
    if (looksLikeRawHtml(decoded)) {
      return sanitizeHtml(decoded, baseUrl, alternateSameDocUrl);
    }
  }

  return formatContent(text, baseUrl, alternateSameDocUrl);
}

export type ReaderHeading = {
  id: string;
  text: string;
  level: 1 | 2 | 3 | 4;
};

export function slugifyHeadingText(text: string): string {
  const slug = text
    .toLowerCase()
    .trim()
    .replace(/['’]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80)
    .replace(/-+$/g, '');
  return slug || 'section';
}

export function extractArticleHeadings(
  container: ParentNode | null | undefined,
): ReaderHeading[] {
  if (!container) return [];

  const headingSelector = 'h1, h2, h3, h4';
  const headingNodes = Array.from(
    container.querySelectorAll<HTMLElement>(headingSelector),
  );
  if (headingNodes.length === 0) return [];

  const headingNodeSet = new Set<Element>(headingNodes);
  const usedIds = new Set<string>();
  for (const el of Array.from(container.querySelectorAll('[id]'))) {
    if (headingNodeSet.has(el)) continue;
    const normalized = normalizeUserContentId(el.getAttribute('id'));
    if (normalized) {
      usedIds.add(normalized);
    }
  }

  const headings: ReaderHeading[] = [];
  for (const el of headingNodes) {
    const text = (el.textContent ?? '').replace(/\s+/g, ' ').trim();
    if (!text) continue;

    const rawLevel = Number.parseInt(el.tagName.slice(1), 10);
    const level = (
      rawLevel >= 1 && rawLevel <= 4 ? rawLevel : 2
    ) as ReaderHeading['level'];

    const existingId = normalizeUserContentId(el.getAttribute('id'));
    const baseId =
      existingId ??
      normalizeUserContentId(slugifyHeadingText(text)) ??
      `${USER_CONTENT_ID_PREFIX}section`;

    let finalId = baseId;
    if (usedIds.has(finalId)) {
      let suffix = 2;
      while (usedIds.has(`${baseId}-${suffix}`)) {
        suffix += 1;
      }
      finalId = `${baseId}-${suffix}`;
    }
    usedIds.add(finalId);

    if (el.getAttribute('id') !== finalId) {
      el.setAttribute('id', finalId);
    }

    headings.push({ id: finalId, text, level });
  }

  return headings;
}

function isEmptyLinklessAnchor(el: Element): boolean {
  if (el.tagName.toLowerCase() !== 'a') return false;
  if (el.hasAttribute('href') && Boolean(el.getAttribute('href')?.trim())) {
    return false;
  }
  if ((el.textContent ?? '').trim().length > 0) return false;
  if (el.querySelector('img, picture')) return false;
  return true;
}

function hasNativeFocus(el: Element): boolean {
  const tag = el.tagName.toLowerCase();
  if (tag === 'a') {
    return Boolean(el.getAttribute('href')?.trim());
  }
  if (tag === 'summary') {
    return true;
  }
  if (
    tag === 'button' ||
    tag === 'input' ||
    tag === 'select' ||
    tag === 'textarea'
  ) {
    if (el.hasAttribute('disabled')) return false;
    if (
      tag === 'input' &&
      el.getAttribute('type')?.toLowerCase() === 'hidden'
    ) {
      return false;
    }
    return true;
  }
  return false;
}

function isVisibleFocusCandidate(el: Element): boolean {
  const tag = el.tagName.toLowerCase();
  if (tag === 'br') return false;
  if (
    el.hasAttribute('hidden') ||
    el.getAttribute('aria-hidden') === 'true' ||
    isEmptyLinklessAnchor(el)
  ) {
    return false;
  }

  const htmlEl = el as HTMLElement;
  if (htmlEl.isConnected && typeof htmlEl.getClientRects === 'function') {
    const rects = htmlEl.getClientRects();
    if (rects.length === 0) return false;
    if (typeof htmlEl.getBoundingClientRect === 'function') {
      const rect = htmlEl.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) return false;
    }
    if (
      typeof getComputedStyle === 'function' &&
      getComputedStyle(htmlEl).visibility === 'hidden'
    ) {
      return false;
    }
    return true;
  }

  if ((el.textContent ?? '').trim().length > 0) return true;
  if (
    tag === 'img' ||
    tag === 'hr' ||
    tag === 'button' ||
    tag === 'input' ||
    tag === 'select' ||
    tag === 'textarea'
  ) {
    return true;
  }
  return Boolean(
    el.querySelector('img, picture, hr, button, input, select, textarea'),
  );
}

function findVisibleNextSibling(startEl: Element): HTMLElement | null {
  let sibling = startEl.nextElementSibling;
  while (sibling) {
    if (isVisibleFocusCandidate(sibling)) {
      return sibling as HTMLElement;
    }
    sibling = sibling.nextElementSibling;
  }
  return null;
}

export function resolveReaderAnchorFocusTarget(
  targetEl: HTMLElement,
  container?: ParentNode | null,
): HTMLElement;
export function resolveReaderAnchorFocusTarget(
  targetEl: HTMLElement | null | undefined,
  container?: ParentNode | null,
): HTMLElement | null;
export function resolveReaderAnchorFocusTarget(
  targetEl: HTMLElement | null | undefined,
  container?: ParentNode | null,
): HTMLElement | null {
  if (!targetEl) return null;

  const withinContainer = (
    candidate: Element | null,
  ): candidate is HTMLElement => {
    if (!candidate) return false;
    if (!container || typeof (container as Node).contains !== 'function') {
      return true;
    }
    return (container as Node).contains(candidate);
  };

  let focusEl: HTMLElement = targetEl;

  if (isEmptyLinklessAnchor(targetEl)) {
    const headingOrSummary =
      typeof targetEl.closest === 'function'
        ? targetEl.closest<HTMLElement>('h1, h2, h3, h4, h5, h6, summary')
        : null;

    if (headingOrSummary && withinContainer(headingOrSummary)) {
      focusEl = headingOrSummary;
    } else {
      const visibleSibling = findVisibleNextSibling(targetEl);
      if (visibleSibling && withinContainer(visibleSibling)) {
        focusEl = visibleSibling;
      } else {
        const parent = targetEl.parentElement;
        if (withinContainer(parent)) {
          const parentNext =
            parent !== container && !isVisibleFocusCandidate(parent)
              ? findVisibleNextSibling(parent)
              : null;
          focusEl =
            parentNext && withinContainer(parentNext) ? parentNext : parent;
        }
      }
    }
  }

  if (
    (focusEl.tabIndex < 0 || focusEl.tagName.toLowerCase() === 'a') &&
    !focusEl.hasAttribute('tabindex') &&
    !hasNativeFocus(focusEl)
  ) {
    focusEl.setAttribute('tabindex', '-1');
  }

  return focusEl;
}

export type ReaderOutlineShortcutContext = {
  singleKeyShortcutsEnabled: boolean;
  lightboxOpen: boolean;
  isReaderMode: boolean;
  headingCount: number;
  hasOpenModal?: boolean;
};

export function shouldToggleReaderOutline(
  event: Pick<
    KeyboardEvent,
    | 'key'
    | 'defaultPrevented'
    | 'repeat'
    | 'altKey'
    | 'ctrlKey'
    | 'metaKey'
    | 'target'
  >,
  context: ReaderOutlineShortcutContext,
): boolean {
  if (
    event.key !== '[' ||
    event.defaultPrevented ||
    event.repeat ||
    hasShortcutModifiers(event) ||
    !context.singleKeyShortcutsEnabled ||
    context.lightboxOpen ||
    !context.isReaderMode ||
    context.headingCount < 2 ||
    context.hasOpenModal
  ) {
    return false;
  }

  return (
    !isEditableTarget(event.target) && !isModalTargetOrOpen(event.target, null)
  );
}
