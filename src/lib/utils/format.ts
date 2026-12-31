import { marked } from 'marked';
import {
  hasShortcutModifiers,
  isEditableTarget,
  isModalTargetOrOpen,
} from '#lib/utils/shortcut-targets.ts';
import {
  isTrackingPixelDimensions,
  stripTrackingParamsFromUrl,
} from '#lib/utils/tracking-url.ts';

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
  'embed',
  'form',
  'iframe',
  'label',
  'math',
  'noscript',
  'object',
  'option',
  'script',
  'select',
  'style',
  'svg',
  'template',
  'textarea',
]);

const GLOBAL_ATTRIBUTES = new Set<string>(['dir', 'id', 'lang', 'title']);

export const USER_CONTENT_ID_PREFIX = 'user-content-';

const USER_CONTENT_ID_ATTR_RE = new RegExp(
  `\\bid="${USER_CONTENT_ID_PREFIX}`,
  'gi',
);

function isWhitespaceCodeUnit(code: number): boolean {
  if (code <= 0x7f) {
    return code === 0x20 || (code >= 0x09 && code <= 0x0d);
  }
  return (
    code === 0x00a0 ||
    code === 0xfeff ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x1680 ||
    code === 0x3000
  );
}

function appendCollapsedSegment(
  chunks: string[],
  source: string,
  start: number,
  end: number,
  state: { hasOutput: boolean; pendingSpace: boolean },
): void {
  let i = start;
  while (i < end) {
    if (isWhitespaceCodeUnit(source.charCodeAt(i))) {
      if (state.hasOutput) {
        state.pendingSpace = true;
      }
      i++;
      while (i < end && isWhitespaceCodeUnit(source.charCodeAt(i))) {
        i++;
      }
      continue;
    }

    const runStart = i;
    i++;
    while (i < end && !isWhitespaceCodeUnit(source.charCodeAt(i))) {
      i++;
    }
    if (state.pendingSpace) {
      chunks.push(' ');
      state.pendingSpace = false;
    }
    chunks.push(
      runStart === 0 && i === source.length
        ? source
        : source.slice(runStart, i),
    );
    state.hasOutput = true;
  }
}

export function stripHtmlToText(value: unknown): string {
  if (typeof value !== 'string' || !value) return '';

  const chunks: string[] = [];
  const state = { hasOutput: false, pendingSpace: false };
  let cursor = 0;

  while (cursor < value.length) {
    const lt = value.indexOf('<', cursor);
    if (lt === -1) {
      appendCollapsedSegment(chunks, value, cursor, value.length, state);
      break;
    }

    if (lt > cursor) {
      appendCollapsedSegment(chunks, value, cursor, lt, state);
    }

    const gt = value.indexOf('>', lt + 1);
    if (gt === -1) {
      appendCollapsedSegment(chunks, value, lt, value.length, state);
      break;
    }

    if (gt === lt + 1) {
      appendCollapsedSegment(chunks, value, lt, gt + 1, state);
      cursor = gt + 1;
      continue;
    }

    if (state.hasOutput) {
      state.pendingSpace = true;
    }
    cursor = gt + 1;
  }

  if (chunks.length === 0) return '';
  if (chunks.length === 1) return chunks[0];
  return chunks.join('');
}

export function formatReadingTimeMinutes(value: unknown): string | null {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    return null;
  }
  return `${value} min read`;
}

export interface ReadingProgressPillDisplay {
  text: string;
  percent: number;
  isFallbackPercent: boolean;
}

export function formatReadingProgressPill(
  readingProgress: number,
  totalMinutes: number | null | undefined,
  mode: 'time-left' | 'percent',
): ReadingProgressPillDisplay {
  const clamped = Number.isFinite(readingProgress)
    ? Math.max(0, Math.min(100, readingProgress))
    : 0;
  const percent = Math.round(clamped);

  if (mode === 'percent') {
    return {
      text: `${percent}%`,
      percent,
      isFallbackPercent: false,
    };
  }

  const hasValidMinutes =
    typeof totalMinutes === 'number' &&
    Number.isFinite(totalMinutes) &&
    totalMinutes > 0;

  if (!hasValidMinutes) {
    return {
      text: `${percent}%`,
      percent,
      isFallbackPercent: true,
    };
  }

  if (percent >= 100) {
    return {
      text: 'Done',
      percent: 100,
      isFallbackPercent: false,
    };
  }

  const remainingMinutes = totalMinutes * (1 - clamped / 100);
  if (remainingMinutes > 0 && remainingMinutes < 1) {
    return {
      text: '< 1 min left',
      percent,
      isFallbackPercent: false,
    };
  }

  return {
    text: `${Math.ceil(remainingMinutes)} min left`,
    percent,
    isFallbackPercent: false,
  };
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

const CODE_LANGUAGE_TOKEN_RE = /^[a-z0-9+#._-]{1,32}$/;
const CODE_LANGUAGE_CLASS_RE = /^(?:language|lang)-(.+)$/i;

function normalizeCodeLanguageToken(
  raw: string | undefined,
): string | undefined {
  if (!raw) return undefined;
  const normalized = raw.trim().toLowerCase();
  if (!normalized || !CODE_LANGUAGE_TOKEN_RE.test(normalized)) {
    return undefined;
  }
  return normalized;
}

export function extractCodeLanguage(
  attrs: Record<string, string>,
): string | undefined {
  const fromDataAttr = normalizeCodeLanguageToken(attrs['data-language']);
  if (fromDataAttr) {
    return fromDataAttr;
  }

  const classAttr = attrs.class;
  if (!classAttr) return undefined;

  for (const rawToken of classAttr.trim().split(/\s+/)) {
    const match = CODE_LANGUAGE_CLASS_RE.exec(rawToken);
    if (!match) continue;
    const normalized = normalizeCodeLanguageToken(match[1]);
    if (normalized) {
      return normalized;
    }
  }

  return undefined;
}

const FOOTNOTE_BACKREF_FRAGMENT_RE =
  /^#(?:user-content-)?(?:fnref|footnote-?ref|ref-?fn|cite_ref|note-?ref)/i;
const FOOTNOTE_BACKLINK_CLASS_TOKEN_RE =
  /(?:backref|backlink|back-?ref|back-?link|reversefootnote|footnote-return|fn-return)/i;
const FOOTNOTE_REF_CLASS_TOKEN_RE =
  /^(?:footnote(?:-(?:ref|reference|link|anchor|number|call|marker))?|fn-?ref|note-?ref|endnote-?ref|sidenote-?ref|citation-?ref|reference-link)$/i;

function splitHtmlTokenList(value: string | undefined): string[] {
  if (!value) return [];
  const trimmed = value.trim();
  if (!trimmed) return [];
  return trimmed.toLowerCase().split(/\s+/);
}

function isSemanticFootnoteRefAnchor(
  attrs: Record<string, string>,
  normalizedFragment: string,
): boolean {
  if (FOOTNOTE_BACKREF_FRAGMENT_RE.test(normalizedFragment)) {
    return false;
  }

  const roleTokens = splitHtmlTokenList(attrs.role);
  if (roleTokens.includes('doc-backlink')) {
    return false;
  }

  const epubTypeTokens = splitHtmlTokenList(attrs['epub:type']);
  if (epubTypeTokens.includes('backlink')) {
    return false;
  }

  const relTokens = splitHtmlTokenList(attrs.rel);
  if (relTokens.some((token) => FOOTNOTE_BACKLINK_CLASS_TOKEN_RE.test(token))) {
    return false;
  }

  const classTokens = splitHtmlTokenList(attrs.class);
  if (
    classTokens.some((token) => FOOTNOTE_BACKLINK_CLASS_TOKEN_RE.test(token))
  ) {
    return false;
  }

  if (roleTokens.includes('doc-noteref')) {
    return true;
  }
  if (epubTypeTokens.includes('noteref')) {
    return true;
  }
  if (relTokens.includes('footnote')) {
    return true;
  }
  if ('data-footnote-ref' in attrs) {
    const rawVal = attrs['data-footnote-ref'].trim().toLowerCase();
    if (rawVal === '' || rawVal === 'true') {
      return true;
    }
  }
  return classTokens.some((token) => FOOTNOTE_REF_CLASS_TOKEN_RE.test(token));
}

const ALLOWED_ATTRIBUTES: Record<string, Set<string>> = {
  a: new Set([
    'href',
    'target',
    'rel',
    'referrerpolicy',
    'id',
    'aria-label',
    'data-footnote-ref',
  ]),
  code: new Set(['data-language']),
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
    'referrerpolicy',
  ]),
  li: new Set(['value']),
  ol: new Set(['start', 'reversed', 'type']),
  pre: new Set(['tabindex', 'role', 'aria-label', 'data-language']),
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

const CASE_SENSITIVE_HTML_ENTITIES: Record<string, string> = {
  '&Agrave;': 'À',
  '&Aacute;': 'Á',
  '&Acirc;': 'Â',
  '&Atilde;': 'Ã',
  '&Auml;': 'Ä',
  '&Aring;': 'Å',
  '&AElig;': 'Æ',
  '&Ccedil;': 'Ç',
  '&Egrave;': 'È',
  '&Eacute;': 'É',
  '&Ecirc;': 'Ê',
  '&Euml;': 'Ë',
  '&Igrave;': 'Ì',
  '&Iacute;': 'Í',
  '&Icirc;': 'Î',
  '&Iuml;': 'Ï',
  '&ETH;': 'Ð',
  '&Ntilde;': 'Ñ',
  '&Ograve;': 'Ò',
  '&Oacute;': 'Ó',
  '&Ocirc;': 'Ô',
  '&Otilde;': 'Õ',
  '&Ouml;': 'Ö',
  '&Oslash;': 'Ø',
  '&OElig;': 'Œ',
  '&Scaron;': 'Š',
  '&Ugrave;': 'Ù',
  '&Uacute;': 'Ú',
  '&Ucirc;': 'Û',
  '&Uuml;': 'Ü',
  '&Yacute;': 'Ý',
  '&Yuml;': 'Ÿ',
  '&THORN;': 'Þ',
  '&agrave;': 'à',
  '&aacute;': 'á',
  '&acirc;': 'â',
  '&atilde;': 'ã',
  '&auml;': 'ä',
  '&aring;': 'å',
  '&aelig;': 'æ',
  '&ccedil;': 'ç',
  '&egrave;': 'è',
  '&eacute;': 'é',
  '&ecirc;': 'ê',
  '&euml;': 'ë',
  '&igrave;': 'ì',
  '&iacute;': 'í',
  '&icirc;': 'î',
  '&iuml;': 'ï',
  '&eth;': 'ð',
  '&ntilde;': 'ñ',
  '&ograve;': 'ò',
  '&oacute;': 'ó',
  '&ocirc;': 'ô',
  '&otilde;': 'õ',
  '&ouml;': 'ö',
  '&oslash;': 'ø',
  '&oelig;': 'œ',
  '&scaron;': 'š',
  '&ugrave;': 'ù',
  '&uacute;': 'ú',
  '&ucirc;': 'û',
  '&uuml;': 'ü',
  '&yacute;': 'ý',
  '&yuml;': 'ÿ',
  '&thorn;': 'þ',
  '&szlig;': 'ß',
  '&Prime;': '″',
  '&prime;': '′',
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
  '&ensp;': '\u2002',
  '&emsp;': '\u2003',
  '&thinsp;': '\u2009',
  '&shy;': '\u00ad',
  '&zwj;': '\u200d',
  '&zwnj;': '\u200c',
  '&lrm;': '\u200e',
  '&rlm;': '\u200f',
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
  '&sbquo;': '‚',
  '&bdquo;': '„',
  '&laquo;': '«',
  '&raquo;': '»',
  '&lsaquo;': '‹',
  '&rsaquo;': '›',
  '&bull;': '•',
  '&middot;': '·',
  '&copy;': '©',
  '&reg;': '®',
  '&trade;': '™',
  '&deg;': '°',
  '&plusmn;': '±',
  '&times;': '×',
  '&divide;': '÷',
  '&sect;': '§',
  '&para;': '¶',
  '&euro;': '€',
  '&pound;': '£',
  '&yen;': '¥',
  '&cent;': '¢',
  '&curren;': '¤',
  '&rarr;': '→',
  '&larr;': '←',
  '&uarr;': '↑',
  '&darr;': '↓',
  '&harr;': '↔',
};

export function decodeHtmlEntities(text: string): string {
  if (!text.includes('&')) return text;
  return text.replace(
    /&(?:#(\d+)|#x([0-9a-fA-F]+)|[a-zA-Z][a-zA-Z0-9]{1,31});/g,
    (match, dec, hex) => {
      if (dec !== undefined) {
        const code = Number.parseInt(dec, 10);
        return Number.isFinite(code) &&
          code >= 0 &&
          code <= 0x10ffff &&
          (code < 0xd800 || code > 0xdfff)
          ? String.fromCodePoint(code)
          : match;
      }
      if (hex !== undefined) {
        const code = Number.parseInt(hex, 16);
        return Number.isFinite(code) &&
          code >= 0 &&
          code <= 0x10ffff &&
          (code < 0xd800 || code > 0xdfff)
          ? String.fromCodePoint(code)
          : match;
      }
      return (
        CASE_SENSITIVE_HTML_ENTITIES[match] ??
        NAMED_ENTITIES[match.toLowerCase()] ??
        match
      );
    },
  );
}

const HTML_META_CHARSET_SCAN_BYTES = 4096;
const XML_PROLOG_SCAN_BYTES = 384;

function detectBomEncoding(bytes: Uint8Array): string | undefined {
  if (
    (bytes[0] === 0xff && bytes[1] === 0xfe) ||
    (bytes[0] === 0x3c && bytes[1] === 0)
  ) {
    return 'utf-16le';
  }
  if (
    (bytes[0] === 0xfe && bytes[1] === 0xff) ||
    (bytes[0] === 0 && bytes[1] === 0x3c)
  ) {
    return 'utf-16be';
  }
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return 'utf-8';
  }
  return undefined;
}

function parseContentTypeCharset(contentType: string): string | undefined {
  return /charset\s*=\s*["']?([^;"'\s]+)/i.exec(contentType)?.[1];
}

function bytesToLatin1Prefix(bytes: Uint8Array, maxBytes: number): string {
  const limit = Math.min(bytes.length, maxBytes);
  let prefix = '';
  for (let i = 0; i < limit; i += 1) {
    prefix += String.fromCharCode(bytes[i]);
  }
  return prefix;
}

function decodeBytesWithFallback(bytes: Uint8Array, encoding?: string): string {
  try {
    return new TextDecoder(encoding || 'utf-8').decode(bytes);
  } catch {
    // Unknown charset labels are common in hand-written feeds, OPML files, and legacy HTML pages.
    return new TextDecoder('utf-8').decode(bytes);
  }
}

// Per the HTML spec, a <meta> tag readable as ASCII cannot really be UTF-16.
function normalizeMetaCharset(label: string): string {
  try {
    return new TextDecoder(label).encoding.startsWith('utf-16')
      ? 'utf-8'
      : label;
  } catch {
    return label;
  }
}

export function decodeXmlBytes(bytes: Uint8Array, contentType = ''): string {
  let encoding =
    detectBomEncoding(bytes) ?? parseContentTypeCharset(contentType);
  if (!encoding) {
    const prefix = bytesToLatin1Prefix(bytes, XML_PROLOG_SCAN_BYTES);
    encoding = /^\s*<\?xml[^>]*encoding\s*=\s*["']([^"']+)/i.exec(prefix)?.[1];
  }
  return decodeBytesWithFallback(bytes, encoding);
}

export function decodeHtmlBytes(bytes: Uint8Array, contentType = ''): string {
  let encoding =
    detectBomEncoding(bytes) ?? parseContentTypeCharset(contentType);
  if (!encoding) {
    const prefix = stripHtmlComments(
      bytesToLatin1Prefix(bytes, HTML_META_CHARSET_SCAN_BYTES),
    );
    scanNamedOpeningTags(prefix, 'meta', (attrSource) => {
      const attrs = parseOpeningTagAttributes(attrSource);
      const directCharset = attrs.charset?.trim();
      if (directCharset) {
        encoding = normalizeMetaCharset(directCharset);
        return false;
      }
      if (
        attrs['http-equiv']?.trim().toLowerCase() === 'content-type' &&
        attrs.content
      ) {
        const metaCharset = parseContentTypeCharset(attrs.content);
        if (metaCharset) {
          encoding = normalizeMetaCharset(metaCharset);
          return false;
        }
      }
      return undefined;
    });
  }
  return decodeBytesWithFallback(bytes, encoding);
}

const HTML_ATTRIBUTE_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '"': '&quot;',
  '<': '&lt;',
  '>': '&gt;',
};

export function escapeHtmlAttribute(value: string): string {
  return value.replace(/[&"<>]/g, (ch) => HTML_ATTRIBUTE_ESCAPES[ch]);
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

export function isUsableImageSrc(value: string | undefined): boolean {
  if (!value) return false;
  const compact = stripControlAndSpace(value);
  if (!compact || compact.startsWith('#')) return false;
  return (
    !isPlaceholderSrc(compact) && hasAllowedScheme(compact, ['http', 'https'])
  );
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

export function isHtmlWhitespace(ch: string | undefined): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f';
}

export function isHtmlOpenTagDelimiter(ch: string | undefined): boolean {
  return ch === '>' || ch === '/' || isHtmlWhitespace(ch);
}

export function toAsciiLowerCase(value: string): string {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0x41 && code <= 0x5a) {
      return value.replace(/[A-Z]/g, (ch) =>
        String.fromCharCode(ch.charCodeAt(0) + 32),
      );
    }
  }
  return value;
}

function findUnclosedQuoteRecoveryGt(
  html: string,
  openQuoteIndex: number,
  closeQuoteIndex: number,
): number {
  let firstGt = -1;
  let ltAfterGt = -1;
  let sawNewline = false;

  for (let k = openQuoteIndex + 1; k < closeQuoteIndex; k++) {
    const c = html[k];
    if (c === '\n' || c === '\r') {
      sawNewline = true;
      if (ltAfterGt !== -1) {
        return firstGt;
      }
    } else if (c === '>' && firstGt === -1) {
      firstGt = k;
    } else if (c === '<' && firstGt !== -1 && ltAfterGt === -1) {
      ltAfterGt = k;
      if (sawNewline) {
        return firstGt;
      }
    }
  }

  if (ltAfterGt === -1) {
    return -1;
  }

  let prev = closeQuoteIndex - 1;
  while (prev > ltAfterGt && isHtmlWhitespace(html[prev])) {
    prev--;
  }
  return html[prev] === '=' ? firstGt : -1;
}

export type OpeningTagScanOptions = {
  recoverUnclosedQuotes?: boolean;
  restartOnUnquotedLt?: boolean;
};

export type OpeningTagScanResult = {
  tagEnd: number;
  nextIndex: number;
};

export function scanOpeningTagEnd(
  html: string,
  startIndex: number,
  options?: OpeningTagScanOptions,
): OpeningTagScanResult {
  const recover = options?.recoverUnclosedQuotes === true;
  const restartOnLt = options?.restartOnUnquotedLt !== false;

  for (let i = startIndex; i < html.length; i++) {
    const code = html.charCodeAt(i);
    if (code === 0x22 || code === 0x27) {
      const quoteChar = code === 0x22 ? '"' : "'";
      const closeQuote = html.indexOf(quoteChar, i + 1);
      if (closeQuote === -1) {
        if (recover) {
          const fallbackGt = html.indexOf('>', i + 1);
          return fallbackGt === -1
            ? { tagEnd: -1, nextIndex: html.length }
            : { tagEnd: fallbackGt, nextIndex: fallbackGt + 1 };
        }
        return { tagEnd: -1, nextIndex: html.length };
      }
      if (recover) {
        const recoveryGt = findUnclosedQuoteRecoveryGt(html, i, closeQuote);
        if (recoveryGt !== -1) {
          return { tagEnd: recoveryGt, nextIndex: recoveryGt + 1 };
        }
      }
      i = closeQuote;
    } else if (code === 0x3c && restartOnLt) {
      return { tagEnd: -1, nextIndex: i };
    } else if (code === 0x3e) {
      return { tagEnd: i, nextIndex: i + 1 };
    }
  }

  return { tagEnd: -1, nextIndex: html.length };
}

export function findTagEnd(
  html: string,
  startIndex: number,
  options?: OpeningTagScanOptions,
): number {
  return scanOpeningTagEnd(html, startIndex, {
    recoverUnclosedQuotes: options?.recoverUnclosedQuotes,
    restartOnUnquotedLt: options?.restartOnUnquotedLt ?? false,
  }).tagEnd;
}

export function scanNamedOpeningTags(
  html: string,
  tagName: string,
  onTag: (
    attrSource: string,
    tagStart: number,
    tagEnd: number,
  ) => boolean | void,
  options?: OpeningTagScanOptions & { lowerHtml?: string },
): void {
  const needle = `<${toAsciiLowerCase(tagName)}`;
  if (html.length <= needle.length || html.indexOf('<') === -1) return;

  const lower = options?.lowerHtml ?? toAsciiLowerCase(html);
  let cursor = 0;

  while (cursor < lower.length) {
    const openIndex = lower.indexOf(needle, cursor);
    if (openIndex === -1) break;

    const afterName = openIndex + needle.length;
    if (afterName >= html.length) break;

    if (!isHtmlOpenTagDelimiter(html[afterName])) {
      cursor = afterName;
      continue;
    }

    const { tagEnd, nextIndex } = scanOpeningTagEnd(html, afterName, options);
    cursor = nextIndex;
    if (tagEnd === -1) {
      continue;
    }

    if (onTag(html.slice(afterName, tagEnd), openIndex, tagEnd) === false) {
      return;
    }
  }
}

export function findDoctypeEnd(html: string, startIndex: number): number {
  let bracketDepth = 0;
  for (let i = startIndex; i < html.length; i++) {
    const ch = html[i];
    if (ch === '"' || ch === "'") {
      const closeQuote = html.indexOf(ch, i + 1);
      if (closeQuote === -1) return -1;
      i = closeQuote;
    } else if (
      ch === '<' &&
      html[i + 1] === '!' &&
      html[i + 2] === '-' &&
      html[i + 3] === '-'
    ) {
      const commentEnd = html.indexOf('-->', i + 4);
      if (commentEnd === -1) return -1;
      i = commentEnd + 2;
    } else if (ch === '<' && bracketDepth > 0 && html[i + 1] === '?') {
      const piEnd = html.indexOf('?>', i + 2);
      if (piEnd === -1) return -1;
      i = piEnd + 1;
    } else if (ch === '[') {
      bracketDepth++;
    } else if (ch === ']' && bracketDepth > 0) {
      bracketDepth--;
    } else if (ch === '>' && bracketDepth === 0) {
      return i;
    }
  }
  return -1;
}

function matchesAsciiDoctypePrefix(html: string, index: number): boolean {
  if (index + 9 > html.length) return false;
  for (let offset = 0; offset < 9; offset++) {
    let code = html.charCodeAt(index + offset);
    if (code >= 0x41 && code <= 0x5a) code += 0x20;
    if (code !== '<!doctype'.charCodeAt(offset)) return false;
  }
  return true;
}

function isDoctypeBoundary(ch: string | undefined): boolean {
  return (
    ch === '>' || ch === '[' || ch === '"' || ch === "'" || isHtmlWhitespace(ch)
  );
}

export function isDoctypeDeclarationAt(html: string, index: number): boolean {
  if (!matchesAsciiDoctypePrefix(html, index)) return false;
  const boundary = html[index + 9];
  return boundary === undefined || isDoctypeBoundary(boundary);
}

export function skipHtmlProlog(html: string): number {
  let i = html.charCodeAt(0) === 0xfeff ? 1 : 0;

  while (i < html.length) {
    while (i < html.length && isHtmlWhitespace(html[i])) {
      i++;
    }
    if (i >= html.length) {
      return -1;
    }

    if (html.startsWith('<!--', i)) {
      const commentEnd = html.indexOf('-->', i + 4);
      if (commentEnd === -1) return -1;
      i = commentEnd + 3;
      continue;
    }

    if (html.startsWith('<?', i)) {
      const piEnd = html.indexOf('?>', i + 2);
      if (piEnd === -1) return -1;
      i = piEnd + 2;
      continue;
    }

    if (matchesAsciiDoctypePrefix(html, i)) {
      if (isDoctypeBoundary(html[i + 9])) {
        const doctypeEnd = findDoctypeEnd(html, i + 9);
        if (doctypeEnd === -1) return -1;
        i = doctypeEnd + 1;
        continue;
      }
      return -1;
    }

    return i;
  }

  return -1;
}

export function stripHtmlComments(html: string): string {
  let openIndex = html.indexOf('<!--');
  if (openIndex === -1) {
    return html;
  }

  let cursor = 0;
  const parts: string[] = [];
  while (openIndex !== -1) {
    if (openIndex > cursor) {
      parts.push(html.slice(cursor, openIndex));
    }
    const closeIndex = html.indexOf('-->', openIndex + 4);
    if (closeIndex === -1) {
      cursor = html.length;
      break;
    }
    cursor = closeIndex + 3;
    openIndex = html.indexOf('<!--', cursor);
  }

  if (cursor < html.length) {
    parts.push(html.slice(cursor));
  }
  return parts.join('');
}

export function stripDoctypeDeclarations(html: string): string {
  let searchFrom = 0;
  let cursor = 0;
  let parts: string[] | null = null;

  while (searchFrom < html.length) {
    const bangIndex = html.indexOf('<!', searchFrom);
    if (bangIndex === -1) break;

    if (html.startsWith('<!--', bangIndex)) {
      const closeComment = html.indexOf('-->', bangIndex + 4);
      if (closeComment === -1) break;
      searchFrom = closeComment + 3;
      continue;
    }

    if (!isDoctypeDeclarationAt(html, bangIndex)) {
      searchFrom = bangIndex + 2;
      continue;
    }

    parts ??= [];
    if (bangIndex > cursor) {
      parts.push(html.slice(cursor, bangIndex));
    }

    const doctypeEnd = findDoctypeEnd(html, bangIndex + 9);
    if (doctypeEnd === -1) {
      cursor = html.length;
      break;
    }

    cursor = doctypeEnd + 1;
    searchFrom = cursor;
  }

  if (!parts) return html;
  if (cursor < html.length) {
    parts.push(html.slice(cursor));
  }
  return parts.join('');
}

export type ParseOpeningTagAttributesOptions = {
  acceptValue?: (name: string, value: string) => boolean;
};

export function parseOpeningTagAttributes(
  attrSource: string,
  options?: ParseOpeningTagAttributesOptions,
): Record<string, string> {
  let end = attrSource.length;
  while (end > 0 && isHtmlWhitespace(attrSource[end - 1])) {
    end--;
  }
  if (end > 0 && attrSource[end - 1] === '/') {
    end--;
  }

  const acceptValue = options?.acceptValue;
  const attrs: Record<string, string> = Object.create(null);
  let i = 0;

  while (i < end) {
    while (
      i < end &&
      (isHtmlWhitespace(attrSource[i]) || attrSource[i] === '/')
    ) {
      i++;
    }
    if (i >= end) break;

    const firstChar = attrSource[i];
    if (firstChar === '"' || firstChar === "'") {
      const closeQuote = attrSource.indexOf(firstChar, i + 1);
      if (closeQuote === -1 || closeQuote >= end) break;
      i = closeQuote + 1;
      continue;
    }
    if (firstChar === '>') {
      i++;
      continue;
    }

    const nameStart = i;
    if (firstChar === '=') {
      // HTML5: leading '=' starts the attribute name (e.g. `=src="bad"`).
      i++;
    }
    while (
      i < end &&
      !isHtmlWhitespace(attrSource[i]) &&
      attrSource[i] !== '=' &&
      attrSource[i] !== '/' &&
      attrSource[i] !== '>' &&
      attrSource[i] !== '"' &&
      attrSource[i] !== "'"
    ) {
      i++;
    }
    const name = toAsciiLowerCase(attrSource.slice(nameStart, i));

    while (i < end && isHtmlWhitespace(attrSource[i])) {
      i++;
    }

    let rawValue = '';
    if (i < end && attrSource[i] === '=') {
      i++;
      while (i < end && isHtmlWhitespace(attrSource[i])) {
        i++;
      }
      if (i >= end) break;

      const quote = attrSource[i];
      if (quote === '"' || quote === "'") {
        i++;
        const closeQuote = attrSource.indexOf(quote, i);
        if (closeQuote === -1 || closeQuote >= end) {
          break;
        }
        rawValue = attrSource.slice(i, closeQuote);
        i = closeQuote + 1;
      } else {
        const valueStart = i;
        while (
          i < end &&
          !isHtmlWhitespace(attrSource[i]) &&
          attrSource[i] !== '"' &&
          attrSource[i] !== "'"
        ) {
          i++;
        }
        rawValue = attrSource.slice(valueStart, i);
      }
    }

    if (name && !(name in attrs)) {
      const decoded = decodeHtmlEntities(rawValue);
      if (!acceptValue || acceptValue(name, decoded)) {
        attrs[name] = decoded;
      }
    }
  }

  return attrs;
}

function stripHtmlTagsToSpaces(html: string): string {
  let lt = html.indexOf('<');
  if (lt === -1) return html;

  const parts: string[] = [];
  let cursor = 0;

  while (lt !== -1) {
    if (lt > cursor) {
      parts.push(html.slice(cursor, lt));
    }
    const gt = html.indexOf('>', lt + 1);
    if (gt === -1) {
      parts.push(html.slice(lt));
      cursor = html.length;
      break;
    }
    parts.push(' ');
    cursor = gt + 1;
    lt = html.indexOf('<', cursor);
  }

  if (cursor < html.length) {
    parts.push(html.slice(cursor));
  }
  return parts.join('');
}

function findNextAnchorStart(
  lowerHtml: string,
  html: string,
  fromIndex: number,
): number {
  let pos = fromIndex;
  while (pos < lowerHtml.length) {
    const idx = lowerHtml.indexOf('<a', pos);
    if (idx === -1) return -1;
    const afterName = idx + 2;
    if (afterName < html.length && isHtmlOpenTagDelimiter(html[afterName])) {
      return idx;
    }
    pos = afterName;
  }
  return -1;
}

function addImageLinkAriaLabels(sanitizedHtml: string): string {
  if (
    !sanitizedHtml ||
    (sanitizedHtml.indexOf('<a') === -1 && sanitizedHtml.indexOf('<A') === -1)
  ) {
    return sanitizedHtml;
  }

  const lowerHtml =
    sanitizedHtml.indexOf('<A') === -1 && sanitizedHtml.indexOf('</A') === -1
      ? sanitizedHtml
      : toAsciiLowerCase(sanitizedHtml);

  let openIndex = findNextAnchorStart(lowerHtml, sanitizedHtml, 0);
  if (openIndex === -1) {
    return sanitizedHtml;
  }

  let cursor = 0;
  let cachedCloseIndex = -1;
  let parts: string[] | null = null;

  while (openIndex !== -1) {
    const afterName = openIndex + 2;
    const { tagEnd, nextIndex } = scanOpeningTagEnd(sanitizedHtml, afterName);
    if (tagEnd === -1) {
      openIndex = findNextAnchorStart(lowerHtml, sanitizedHtml, nextIndex);
      continue;
    }

    const rawAttrs = sanitizedHtml.slice(afterName, tagEnd);
    let trimmedAttrEnd = rawAttrs.length;
    while (
      trimmedAttrEnd > 0 &&
      isHtmlWhitespace(rawAttrs[trimmedAttrEnd - 1])
    ) {
      trimmedAttrEnd--;
    }
    if (trimmedAttrEnd > 0 && rawAttrs[trimmedAttrEnd - 1] === '/') {
      openIndex = findNextAnchorStart(lowerHtml, sanitizedHtml, nextIndex);
      continue;
    }

    const innerStart = tagEnd + 1;
    const nextOpenIndex = findNextAnchorStart(
      lowerHtml,
      sanitizedHtml,
      innerStart,
    );

    if (cachedCloseIndex < innerStart) {
      cachedCloseIndex = lowerHtml.indexOf('</a>', innerStart);
      if (cachedCloseIndex === -1) {
        break;
      }
    }

    if (nextOpenIndex !== -1 && nextOpenIndex < cachedCloseIndex) {
      openIndex = nextOpenIndex;
      continue;
    }

    const closeIndex = cachedCloseIndex;
    const nextOpenAfterClose =
      nextOpenIndex === -1 || nextOpenIndex >= closeIndex + 4
        ? nextOpenIndex
        : findNextAnchorStart(lowerHtml, sanitizedHtml, closeIndex + 4);

    const innerHtml = sanitizedHtml.slice(innerStart, closeIndex);
    if (
      innerHtml.indexOf('<img') === -1 &&
      innerHtml.indexOf('<I') === -1 &&
      innerHtml.indexOf('<i') === -1
    ) {
      openIndex = nextOpenAfterClose;
      continue;
    }

    const innerLower =
      lowerHtml === sanitizedHtml
        ? toAsciiLowerCase(innerHtml)
        : lowerHtml.slice(innerStart, closeIndex);

    if (innerLower.indexOf('<img') === -1) {
      openIndex = nextOpenAfterClose;
      continue;
    }

    const textContent = decodeHtmlEntities(
      stripHtmlTagsToSpaces(innerHtml),
    ).trim();
    if (textContent) {
      openIndex = nextOpenAfterClose;
      continue;
    }

    const anchorAttrs = parseOpeningTagAttributes(rawAttrs);
    const hrefText = (anchorAttrs.href ?? '').trim();
    if (!hrefText) {
      openIndex = nextOpenAfterClose;
      continue;
    }

    let sawImgTag = false;
    let hasRenderableImage = false;
    let firstAltText = '';
    let capturedAlt = false;

    scanNamedOpeningTags(
      innerHtml,
      'img',
      (imgAttrSource) => {
        sawImgTag = true;
        const imgAttrs = parseOpeningTagAttributes(imgAttrSource);
        if (imgAttrs.src?.trim() || imgAttrs.srcset?.trim()) {
          hasRenderableImage = true;
        }
        if (!capturedAlt && 'alt' in imgAttrs) {
          capturedAlt = true;
          firstAltText = imgAttrs.alt.trim();
        }
        if (hasRenderableImage && capturedAlt) {
          return false;
        }
      },
      { lowerHtml: innerLower },
    );

    if (!sawImgTag) {
      openIndex = nextOpenAfterClose;
      continue;
    }

    const isStandaloneImageLink = Boolean(
      hasRenderableImage &&
      hrefText &&
      !hrefText.startsWith('#') &&
      !/^(?:mailto|tel):/i.test(hrefText),
    );

    let appendedAttrs = '';
    if (!('aria-label' in anchorAttrs)) {
      const label = firstAltText || hrefText || 'Linked image';
      appendedAttrs += ` aria-label="${escapeHtmlAttribute(label)}"`;
    }
    if (isStandaloneImageLink && anchorAttrs['data-image-link'] !== 'true') {
      appendedAttrs += ' data-image-link="true"';
    }

    if (appendedAttrs) {
      parts ??= [];
      if (tagEnd > cursor) {
        parts.push(sanitizedHtml.slice(cursor, tagEnd));
      }
      parts.push(appendedAttrs);
      cursor = tagEnd;
    }

    openIndex = nextOpenAfterClose;
  }

  if (!parts) {
    return sanitizedHtml;
  }
  if (cursor < sanitizedHtml.length) {
    parts.push(sanitizedHtml.slice(cursor));
  }
  return parts.join('');
}

const LAZY_IMG_SRC_ATTRS = [
  'data-src',
  'data-lazy-src',
  'data-original',
  'data-orig-file',
  'data-large-file',
  'data-medium-file',
  'data-actualsrc',
  'data-hi-res-src',
  'data-canonical-src',
  'data-lazy',
  'data-url',
  'data-image',
] as const;

const LAZY_SRCSET_ATTRS = [
  'srcset',
  'data-srcset',
  'data-lazy-srcset',
  'data-orig-srcset',
] as const;

const LAZY_CLASS_TOKEN_RE =
  /\b(?:lazy|lazyload|lazyloaded|lazyloading|placeholder|blur-up|lqip|js-only)\b/i;

const SPACER_IMAGE_SRC_RE =
  /(?:^|[/_.-])(?:1x1|spacer|blank|placeholder|transparent)(?:[._?-]|$)/i;

const NOSCRIPT_MEDIA_TAGS = new Set<string>([
  'a',
  'figcaption',
  'figure',
  'img',
  'picture',
  'source',
]);

const NOSCRIPT_CAPTION_INLINE_TAGS = new Set<string>([
  'a',
  'abbr',
  'b',
  'br',
  'cite',
  'code',
  'em',
  'i',
  'kbd',
  'mark',
  'q',
  's',
  'samp',
  'small',
  'span',
  'strong',
  'sub',
  'sup',
  'u',
]);

function hasLazyMediaAttribute(attrs: Record<string, string>): boolean {
  for (const attr of LAZY_IMG_SRC_ATTRS) {
    if (attrs[attr]?.trim()) return true;
  }
  for (let idx = 1; idx < LAZY_SRCSET_ATTRS.length; idx++) {
    if (attrs[LAZY_SRCSET_ATTRS[idx]]?.trim()) return true;
  }
  return Boolean(
    attrs['data-sizes']?.trim() ||
    attrs['data-lqip']?.trim() ||
    'data-placeholder-background' in attrs,
  );
}

function resolveSanitizedImgSrc(
  attrs: Record<string, string>,
  resolveUrl: (value: string | undefined) => string | undefined,
): { src: string | undefined; promotedFromLazyAttr: boolean } {
  const tryCandidate = (raw: string | undefined): string | undefined => {
    if (!raw || isPlaceholderSrc(raw)) return undefined;
    const resolved = resolveUrl(raw);
    if (
      resolved &&
      !isPlaceholderSrc(resolved) &&
      hasAllowedScheme(resolved, ['http', 'https'])
    ) {
      return resolved;
    }
    return undefined;
  };

  const primary = !SPACER_IMAGE_SRC_RE.test(attrs.src || '')
    ? tryCandidate(attrs.src)
    : undefined;
  if (primary) return { src: primary, promotedFromLazyAttr: false };

  for (const attr of LAZY_IMG_SRC_ATTRS) {
    const promoted = tryCandidate(attrs[attr]);
    if (promoted) return { src: promoted, promotedFromLazyAttr: true };
  }

  return { src: tryCandidate(attrs.src), promotedFromLazyAttr: false };
}

function applySanitizedSrcset(
  attrs: Record<string, string>,
  resolveUrl: (value: string | undefined) => string | undefined,
): void {
  let resolvedSrcset: string | undefined;
  for (const attr of LAZY_SRCSET_ATTRS) {
    const raw = attrs[attr];
    if (!raw) continue;
    const candidate = serializeSrcsetCandidates(raw, resolveUrl);
    if (candidate) {
      resolvedSrcset = candidate;
      break;
    }
  }
  if (resolvedSrcset) {
    attrs.srcset = resolvedSrcset;
  } else {
    delete attrs.srcset;
  }

  if (!attrs.sizes?.trim()) {
    const dataSizes = attrs['data-sizes']?.trim();
    if (dataSizes && dataSizes.toLowerCase() !== 'auto') {
      attrs.sizes = dataSizes;
    }
  }
}

function findClosingNoscriptTag(
  html: string,
  fromIndex: number,
): { start: number; end: number } | null {
  let searchIndex = fromIndex;
  while (searchIndex < html.length) {
    const closeStart = html.indexOf('</', searchIndex);
    if (closeStart === -1) return null;

    const nameEnd = closeStart + 10; // '</noscript'.length
    if (nameEnd >= html.length) return null;

    if (toAsciiLowerCase(html.slice(closeStart + 2, nameEnd)) !== 'noscript') {
      searchIndex = closeStart + 2;
      continue;
    }

    let cursor = nameEnd;
    while (cursor < html.length && isHtmlWhitespace(html[cursor])) {
      cursor++;
    }
    if (cursor >= html.length) return null;
    if (html[cursor] === '>') {
      return { start: closeStart, end: cursor + 1 };
    }
    searchIndex = cursor;
  }
  return null;
}

function extractSanitizedNoscriptMedia(
  rawInner: string,
  baseUrl: string | undefined,
  alternateSameDocUrl: string | undefined,
  insideFigure: boolean,
): { html: string; imageUrls: Set<string> } | null {
  if (!rawInner.trim()) return null;

  const source =
    !rawInner.includes('<') && rawInner.includes('&')
      ? decodeHtmlEntities(rawInner)
      : rawInner;
  if (!/<(?:img|source)\b/i.test(source)) {
    return null;
  }

  const parts: string[] = [];
  const nonTextStack: string[] = [];
  const nonTextCounts = new Map<string, number>();
  let figcaptionDepth = 0;
  let pos = 0;

  while (pos < source.length) {
    const lt = source.indexOf('<', pos);
    if (lt === -1) {
      if (nonTextStack.length === 0 && figcaptionDepth > 0) {
        parts.push(source.slice(pos));
      }
      break;
    }

    if (lt > pos && nonTextStack.length === 0 && figcaptionDepth > 0) {
      parts.push(source.slice(pos, lt));
    }

    const headMatch = source
      .slice(lt)
      .match(/^<(\/?)([a-zA-Z][a-zA-Z0-9:-]*)(?=[\s/>])/);
    if (!headMatch) {
      if (nonTextStack.length === 0 && figcaptionDepth > 0) {
        parts.push('&lt;');
      }
      pos = lt + 1;
      continue;
    }

    const isClosing = headMatch[1] === '/';
    const tagName = headMatch[2].toLowerCase();
    const attrStart = lt + headMatch[0].length;
    const tagEnd = findTagEnd(source, attrStart);
    if (tagEnd === -1) {
      break;
    }

    const rawAttrPart = source.slice(attrStart, tagEnd);
    const selfClosing = /\/\s*$/.test(rawAttrPart);
    const fullTag = source.slice(lt, tagEnd + 1);
    pos = tagEnd + 1;

    if (NON_TEXT_TAGS.has(tagName)) {
      if (isClosing) {
        if ((nonTextCounts.get(tagName) ?? 0) > 0) {
          while (nonTextStack.length > 0) {
            const closed = nonTextStack.pop()!;
            nonTextCounts.set(closed, (nonTextCounts.get(closed) ?? 1) - 1);
            if (closed === tagName) break;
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

    if (tagName === 'figure' && insideFigure) {
      continue;
    }

    if (tagName === 'figcaption') {
      if (isClosing) {
        if (figcaptionDepth > 0) {
          figcaptionDepth--;
          parts.push('</figcaption>');
        }
      } else if (!selfClosing) {
        figcaptionDepth++;
        parts.push(fullTag);
      }
      continue;
    }

    if (figcaptionDepth > 0 && NOSCRIPT_CAPTION_INLINE_TAGS.has(tagName)) {
      parts.push(fullTag);
      continue;
    }

    if (NOSCRIPT_MEDIA_TAGS.has(tagName)) {
      parts.push(fullTag);
    }
  }

  while (figcaptionDepth > 0) {
    parts.push('</figcaption>');
    figcaptionDepth--;
  }

  if (parts.length === 0) return null;

  const sanitized = sanitizeHtmlInternal(
    parts.join(''),
    baseUrl,
    alternateSameDocUrl,
    false,
  ).replace(/<a\b(?![^>]*\bid=)[^>]*><\/a>/gi, '');

  if (!/<(?:img|source)\b[^>]*?\b(?:src|srcset)="/i.test(sanitized)) {
    return null;
  }

  const imageUrls = new Set<string>();
  const imgSrcRe = /<img\b[^>]*?\bsrc="([^"]+)"/gi;
  let match: RegExpExecArray | null;
  while ((match = imgSrcRe.exec(sanitized)) !== null) {
    const decoded = decodeHtmlEntities(match[1]).trim();
    if (decoded) {
      imageUrls.add(decoded);
    }
  }

  return { html: sanitized, imageUrls };
}

export const MAX_OPEN_TAG_DEPTH = 256;

export function resolveHtmlUrl(
  value: string | undefined,
  baseUrl?: string,
): string | undefined {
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
}

type EmittedMediaCandidate = {
  outStartIndex: number;
  isPlaceholderOrLazy: boolean;
  resolvedSrc?: string;
};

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
  return sanitizeHtmlInternal(html, baseUrl, alternateSameDocUrl, true);
}

function sanitizeHtmlInternal(
  html: string | null | undefined,
  baseUrl: string | undefined,
  alternateSameDocUrl: string | undefined,
  allowNoscriptUnwrap: boolean,
): string {
  if (!html) return '';

  const resolveUrl = (value: string | undefined): string | undefined =>
    resolveHtmlUrl(value, baseUrl);

  // Strip declarations, comments, and processing instructions first.
  const stripped = stripHtmlComments(stripDoctypeDeclarations(html))
    .replace(/<\?[\s\S]*?(?:\?>|$)/g, '')
    .replace(/<!\[CDATA\[([\s\S]*?)(?:\]\]>|$)/g, '$1');

  const out: string[] = [];
  const openStack: string[] = [];
  const openCounts = new Map<string, number>();
  const nonTextStack: string[] = [];
  const nonTextCounts = new Map<string, number>();
  let lastMediaCandidate: EmittedMediaCandidate | null = null;
  let justEmittedNoscriptMedia = false;
  let justEmittedNoscriptImageUrls: Set<string> | null = null;
  let activePictureStartOutIndex = -1;
  let activePictureHasUsableNonLazyMedia = false;
  let activePictureResolvedSrc: string | undefined;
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
      const textChunk = stripped.slice(i, lt);
      if (textChunk.trim()) {
        lastMediaCandidate = null;
        justEmittedNoscriptMedia = false;
        justEmittedNoscriptImageUrls = null;
        activePictureStartOutIndex = -1;
      }
      out.push(textChunk);
    }

    const headMatch = stripped
      .slice(lt)
      .match(/^<(\/?)([a-zA-Z][a-zA-Z0-9:-]*)(?=[\s/>])/);
    if (!headMatch) {
      if (nonTextStack.length === 0) {
        lastMediaCandidate = null;
        justEmittedNoscriptMedia = false;
        justEmittedNoscriptImageUrls = null;
        activePictureStartOutIndex = -1;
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

    if (
      allowNoscriptUnwrap &&
      tagName === 'noscript' &&
      nonTextStack.length === 0
    ) {
      if (isClosing || selfClosing) {
        continue;
      }
      const closeNoscript = findClosingNoscriptTag(stripped, i);
      if (!closeNoscript) {
        // Unclosed <noscript> swallows remaining markup until end-of-input.
        break;
      }
      const rawInner = stripped.slice(i, closeNoscript.start);
      i = closeNoscript.end;

      const noscriptMedia = extractSanitizedNoscriptMedia(
        rawInner,
        baseUrl,
        alternateSameDocUrl,
        (openCounts.get('figure') ?? 0) > 0,
      );
      if (noscriptMedia) {
        if (
          lastMediaCandidate &&
          (lastMediaCandidate.isPlaceholderOrLazy ||
            Boolean(
              lastMediaCandidate.resolvedSrc &&
              noscriptMedia.imageUrls.has(lastMediaCandidate.resolvedSrc),
            ))
        ) {
          out.length = lastMediaCandidate.outStartIndex;
        }
        out.push(noscriptMedia.html);
        lastMediaCandidate = null;
        justEmittedNoscriptMedia = true;
        justEmittedNoscriptImageUrls = noscriptMedia.imageUrls;
        activePictureStartOutIndex = -1;
      }
      continue;
    }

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
          const nextCount = (openCounts.get(closed) ?? 1) - 1;
          openCounts.set(closed, nextCount);
          out.push(`</${closed}>`);

          if (closed === 'picture' && nextCount === 0) {
            const isReplaceablePicture =
              !activePictureHasUsableNonLazyMedia ||
              Boolean(
                activePictureResolvedSrc &&
                justEmittedNoscriptImageUrls?.has(activePictureResolvedSrc),
              );
            if (
              justEmittedNoscriptMedia &&
              activePictureStartOutIndex !== -1 &&
              isReplaceablePicture
            ) {
              out.length = activePictureStartOutIndex;
              justEmittedNoscriptMedia = false;
              justEmittedNoscriptImageUrls = null;
              lastMediaCandidate = null;
            } else if (activePictureStartOutIndex !== -1) {
              lastMediaCandidate = {
                outStartIndex: activePictureStartOutIndex,
                isPlaceholderOrLazy: !activePictureHasUsableNonLazyMedia,
                resolvedSrc: activePictureResolvedSrc,
              };
              justEmittedNoscriptMedia = false;
              justEmittedNoscriptImageUrls = null;
            } else {
              lastMediaCandidate = null;
              justEmittedNoscriptMedia = false;
              justEmittedNoscriptImageUrls = null;
            }
            activePictureStartOutIndex = -1;
            activePictureHasUsableNonLazyMedia = false;
            activePictureResolvedSrc = undefined;
          } else {
            lastMediaCandidate = null;
            justEmittedNoscriptMedia = false;
            justEmittedNoscriptImageUrls = null;
            if ((openCounts.get('picture') ?? 0) === 0) {
              activePictureStartOutIndex = -1;
            }
          }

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

    const attrs = parseOpeningTagAttributes(rawAttrPart);
    const originalRawSrc = attrs.src;
    const hadLazyAttrs = hasLazyMediaAttribute(attrs);
    const hadLazyClassOrHidden =
      LAZY_CLASS_TOKEN_RE.test(attrs.class || '') ||
      attrs['aria-hidden']?.trim().toLowerCase() === 'true' ||
      'hidden' in attrs;
    let imgPromotedFromLazyAttr = false;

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
      let isFootnoteRef = false;
      if (isFragment) {
        const normalizedFragment = normalizeFragmentHref(
          rawHref,
          baseUrl,
          alternateSameDocUrl,
        );
        if (normalizedFragment) {
          attrs.href = normalizedFragment;
          isFootnoteRef = isSemanticFootnoteRefAnchor(
            attrs,
            normalizedFragment,
          );
        } else {
          delete attrs.href;
        }
        delete attrs.target;
        delete attrs.rel;
        delete attrs.referrerpolicy;
      } else {
        const resolvedHref = resolveUrl(rawHref);
        if (
          resolvedHref &&
          hasAllowedScheme(resolvedHref, ['http', 'https', 'mailto', 'tel'])
        ) {
          attrs.href = stripTrackingParamsFromUrl(resolvedHref);
          attrs.target = '_blank';
          attrs.rel = 'noopener noreferrer';
          attrs.referrerpolicy = 'no-referrer';
        } else {
          delete attrs.href;
          delete attrs.target;
          delete attrs.rel;
          delete attrs.referrerpolicy;
        }
      }
      if (isFootnoteRef) {
        attrs['data-footnote-ref'] = 'true';
      } else {
        delete attrs['data-footnote-ref'];
      }
    } else if (tagName === 'img') {
      const { src: resolvedSrc, promotedFromLazyAttr } = resolveSanitizedImgSrc(
        attrs,
        resolveUrl,
      );
      imgPromotedFromLazyAttr = promotedFromLazyAttr;
      if (resolvedSrc) {
        attrs.src = resolvedSrc;
      } else {
        delete attrs.src;
      }

      const hadDirectSrcset = Boolean(
        attrs.srcset && serializeSrcsetCandidates(attrs.srcset, resolveUrl),
      );
      applySanitizedSrcset(attrs, resolveUrl);
      if (!attrs.src && attrs.srcset) {
        const firstCandidate = parseSrcsetCandidates(attrs.srcset)[0]?.url;
        if (firstCandidate) {
          attrs.src = firstCandidate;
          if (!hadDirectSrcset) {
            imgPromotedFromLazyAttr = true;
          }
        }
      }
      if (isTrackingPixelDimensions(attrs.width, attrs.height)) {
        continue;
      }
      if (attrs.src || attrs.srcset) {
        attrs.referrerpolicy = 'no-referrer';
      } else {
        delete attrs.referrerpolicy;
      }
    } else if (tagName === 'source') {
      applySanitizedSrcset(attrs, resolveUrl);
      if (!attrs.srcset && attrs['data-src']) {
        const fallbackSrcset = serializeSrcsetCandidates(
          attrs['data-src'],
          resolveUrl,
        );
        if (fallbackSrcset) {
          attrs.srcset = fallbackSrcset;
        }
      }
    } else if (tagName === 'pre' || tagName === 'code') {
      if (tagName === 'pre') {
        attrs.tabindex = attrs.tabindex?.trim() || '0';
      }
      const normalizedLanguage = extractCodeLanguage(attrs);
      if (normalizedLanguage) {
        attrs['data-language'] = normalizedLanguage;
      } else {
        delete attrs['data-language'];
      }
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
      serializedAttrs.push(`${attrName}="${escapeHtmlAttribute(attrValue)}"`);
    }

    const attrSuffix = serializedAttrs.length
      ? ` ${serializedAttrs.join(' ')}`
      : '';
    const insidePicture = (openCounts.get('picture') ?? 0) > 0;

    if (tagName === 'img') {
      const isHiddenPlaceholder =
        attrs['aria-hidden']?.trim().toLowerCase() === 'true' ||
        'hidden' in attrs;
      const hadInvalidOrPlaceholderRawSrc =
        isPlaceholderSrc(originalRawSrc) ||
        SPACER_IMAGE_SRC_RE.test(originalRawSrc || '') ||
        !attrs.src;
      const isPlaceholderOrLazy =
        isHiddenPlaceholder ||
        (!imgPromotedFromLazyAttr &&
          (hadInvalidOrPlaceholderRawSrc || hadLazyClassOrHidden));

      if (!insidePicture) {
        if (
          justEmittedNoscriptMedia &&
          (isPlaceholderOrLazy ||
            Boolean(attrs.src && justEmittedNoscriptImageUrls?.has(attrs.src)))
        ) {
          justEmittedNoscriptMedia = false;
          justEmittedNoscriptImageUrls = null;
          lastMediaCandidate = null;
          continue;
        }
        out.push(`<img${attrSuffix} />`);
        lastMediaCandidate = {
          outStartIndex: out.length - 1,
          isPlaceholderOrLazy,
          resolvedSrc: attrs.src,
        };
        justEmittedNoscriptMedia = false;
        justEmittedNoscriptImageUrls = null;
        continue;
      }

      if (!isPlaceholderOrLazy && attrs.src) {
        activePictureHasUsableNonLazyMedia = true;
      }
      activePictureResolvedSrc = attrs.src;
      out.push(`<img${attrSuffix} />`);
      continue;
    }

    if (tagName === 'source' && insidePicture) {
      if (attrs.srcset && !hadLazyAttrs && !hadLazyClassOrHidden) {
        activePictureHasUsableNonLazyMedia = true;
      }
      out.push(`<source${attrSuffix} />`);
      continue;
    }

    if (VOID_TAGS.has(tagName)) {
      if (insidePicture) {
        activePictureStartOutIndex = -1;
      }
      lastMediaCandidate = null;
      justEmittedNoscriptMedia = false;
      justEmittedNoscriptImageUrls = null;
      out.push(`<${tagName}${attrSuffix} />`);
    } else if (openStack.length < MAX_OPEN_TAG_DEPTH) {
      if (tagName === 'picture' && !insidePicture) {
        activePictureStartOutIndex = out.length;
        activePictureHasUsableNonLazyMedia = false;
        activePictureResolvedSrc = undefined;
        lastMediaCandidate = null;
      } else {
        if (insidePicture) {
          activePictureStartOutIndex = -1;
        }
        lastMediaCandidate = null;
        justEmittedNoscriptMedia = false;
        justEmittedNoscriptImageUrls = null;
      }
      out.push(`<${tagName}${attrSuffix}>`);
      openStack.push(tagName);
      openCounts.set(tagName, (openCounts.get(tagName) ?? 0) + 1);
    }
  }

  while (openStack.length > 0) {
    out.push(`</${openStack.pop()!}>`);
  }

  const joined = out.join('');
  return allowNoscriptUnwrap ? addImageLinkAriaLabels(joined) : joined;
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
      ? ` href="${escapeHtmlAttribute(normalizedFragment)}"`
      : '';
    return `<a${hrefAttr}${title ? ` title="${escapeHtmlAttribute(title)}"` : ''}>${renderedText}</a>`;
  }
  return `<a href="${escapeHtmlAttribute(href ?? '')}"${title ? ` title="${escapeHtmlAttribute(title)}"` : ''} target="_blank" rel="noopener noreferrer">${renderedText}</a>`;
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

export type RenderContentOptions = {
  hideImages?: boolean;
};

function rewriteDeferredMediaAttributes(rawAttrs: string): string {
  const len = rawAttrs.length;
  let i = 0;
  let cursor = 0;
  let parts: string[] | null = null;

  while (i < len) {
    while (i < len && (isHtmlWhitespace(rawAttrs[i]) || rawAttrs[i] === '/')) {
      i++;
    }
    if (i >= len) break;

    const nameStart = i;
    while (
      i < len &&
      !isHtmlWhitespace(rawAttrs[i]) &&
      rawAttrs[i] !== '=' &&
      rawAttrs[i] !== '/' &&
      rawAttrs[i] !== '>'
    ) {
      i++;
    }
    const nameEnd = i;
    const rawName = rawAttrs.slice(nameStart, nameEnd);
    const lowerName = toAsciiLowerCase(rawName);

    let afterSpaces = i;
    while (afterSpaces < len && isHtmlWhitespace(rawAttrs[afterSpaces])) {
      afterSpaces++;
    }

    if (afterSpaces < len && rawAttrs[afterSpaces] === '=') {
      let valStart = afterSpaces + 1;
      while (valStart < len && isHtmlWhitespace(rawAttrs[valStart])) {
        valStart++;
      }
      if (valStart < len) {
        const quote = rawAttrs[valStart];
        if (quote === '"' || quote === "'") {
          const closeQuote = rawAttrs.indexOf(quote, valStart + 1);
          i = closeQuote === -1 ? len : closeQuote + 1;
        } else {
          i = valStart;
          while (
            i < len &&
            !isHtmlWhitespace(rawAttrs[i]) &&
            rawAttrs[i] !== '>'
          ) {
            i++;
          }
        }
      } else {
        i = valStart;
      }
    } else {
      i = afterSpaces;
    }

    if (lowerName === 'src' || lowerName === 'srcset') {
      if (!parts) parts = [];
      parts.push(
        rawAttrs.slice(cursor, nameStart),
        lowerName === 'src' ? 'data-deferred-src' : 'data-deferred-srcset',
      );
      cursor = nameEnd;
    }
  }

  if (!parts) return rawAttrs;
  parts.push(rawAttrs.slice(cursor));
  return parts.join('');
}

/**
 * Moves `src` and `srcset` attributes on `<img>` and `<source>` tags to
 * `data-deferred-src` and `data-deferred-srcset` so browsers do not start
 * fetching hidden images before reader controls mount.
 */
export function deferImagesInSanitizedHtml(html: string): string {
  if (!html) return html;
  const lower = toAsciiLowerCase(html);
  if (lower.indexOf('<img') === -1 && lower.indexOf('<source') === -1) {
    return html;
  }

  let cursor = 0;
  let searchFrom = 0;
  let parts: string[] | null = null;

  while (searchFrom < lower.length) {
    const lt = lower.indexOf('<', searchFrom);
    if (lt === -1) break;

    let tagLen: number;
    if (lower.startsWith('<img', lt)) {
      tagLen = 4;
    } else if (lower.startsWith('<source', lt)) {
      tagLen = 7;
    } else {
      searchFrom = lt + 1;
      continue;
    }

    const boundary = html[lt + tagLen];
    if (
      boundary !== undefined &&
      !isHtmlWhitespace(boundary) &&
      boundary !== '/' &&
      boundary !== '>'
    ) {
      searchFrom = lt + tagLen;
      continue;
    }

    const attrStart = lt + tagLen;
    const { tagEnd, nextIndex } = scanOpeningTagEnd(html, attrStart);
    if (tagEnd === -1) {
      searchFrom = nextIndex;
      continue;
    }

    const rawAttrs = html.slice(attrStart, tagEnd);
    const rewrittenAttrs = rewriteDeferredMediaAttributes(rawAttrs);
    if (rewrittenAttrs !== rawAttrs) {
      if (!parts) parts = [];
      parts.push(html.slice(cursor, attrStart), rewrittenAttrs);
      cursor = tagEnd;
    }
    searchFrom = tagEnd + 1;
  }

  if (!parts) return html;
  parts.push(html.slice(cursor));
  return parts.join('');
}

/**
 * Moves live `src` / `srcset` attributes on an `<img>` (and any `<source>`
 * siblings inside an enclosing `<picture>`) to `data-deferred-*` attributes
 * and clears `data-image-revealed`.
 */
export function deferElementImageSources(image: HTMLImageElement): void {
  const src = image.getAttribute('src');
  if (src !== null) {
    image.setAttribute('data-deferred-src', src);
    image.removeAttribute('src');
  }
  const srcset = image.getAttribute('srcset');
  if (srcset !== null) {
    image.setAttribute('data-deferred-srcset', srcset);
    image.removeAttribute('srcset');
  }
  image.removeAttribute('data-image-revealed');

  const picture = image.closest('picture');
  if (picture) {
    picture.removeAttribute('data-image-revealed');
    for (const sourceEl of picture.querySelectorAll('source')) {
      const sourceSrcset = sourceEl.getAttribute('srcset');
      if (sourceSrcset !== null) {
        sourceEl.setAttribute('data-deferred-srcset', sourceSrcset);
        sourceEl.removeAttribute('srcset');
      }
      const sourceSrc = sourceEl.getAttribute('src');
      if (sourceSrc !== null) {
        sourceEl.setAttribute('data-deferred-src', sourceSrc);
        sourceEl.removeAttribute('src');
      }
    }
  }
}

/**
 * Restores deferred `data-deferred-src` / `data-deferred-srcset` attributes
 * back onto an `<img>` (and any `<source>` siblings inside an enclosing
 * `<picture>`). Sets `data-image-revealed="true"` when `markRevealed` is true,
 * or removes it when images are no longer hidden globally.
 */
export function restoreElementImageSources(
  image: HTMLImageElement,
  markRevealed: boolean,
): void {
  const deferredSrc = image.getAttribute('data-deferred-src');
  if (deferredSrc !== null) {
    if (!image.hasAttribute('src')) {
      image.setAttribute('src', deferredSrc);
    }
    image.removeAttribute('data-deferred-src');
  }
  const deferredSrcset = image.getAttribute('data-deferred-srcset');
  if (deferredSrcset !== null) {
    if (!image.hasAttribute('srcset')) {
      image.setAttribute('srcset', deferredSrcset);
    }
    image.removeAttribute('data-deferred-srcset');
  }
  if (markRevealed) {
    image.setAttribute('data-image-revealed', 'true');
  } else {
    image.removeAttribute('data-image-revealed');
  }

  const picture = image.closest('picture');
  if (picture) {
    for (const sourceEl of picture.querySelectorAll('source')) {
      const sourceDeferredSrcset = sourceEl.getAttribute(
        'data-deferred-srcset',
      );
      if (sourceDeferredSrcset !== null) {
        if (!sourceEl.hasAttribute('srcset')) {
          sourceEl.setAttribute('srcset', sourceDeferredSrcset);
        }
        sourceEl.removeAttribute('data-deferred-srcset');
      }
      const sourceDeferredSrc = sourceEl.getAttribute('data-deferred-src');
      if (sourceDeferredSrc !== null) {
        if (!sourceEl.hasAttribute('src')) {
          sourceEl.setAttribute('src', sourceDeferredSrc);
        }
        sourceEl.removeAttribute('data-deferred-src');
      }
    }
    if (markRevealed) {
      picture.setAttribute('data-image-revealed', 'true');
    } else {
      picture.removeAttribute('data-image-revealed');
    }
  }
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
  options?: RenderContentOptions,
): string {
  if (!text) return '';

  let sanitized: string;
  if (looksLikeRawHtml(text)) {
    sanitized = sanitizeHtml(text, baseUrl, alternateSameDocUrl);
  } else if (/^\s*&lt;[a-zA-Z]/.test(text)) {
    // Support feeds whose entire payload was entity-encoded HTML with zero raw tags
    const decoded = decodeHtmlEntities(text);
    sanitized = looksLikeRawHtml(decoded)
      ? sanitizeHtml(decoded, baseUrl, alternateSameDocUrl)
      : formatContent(text, baseUrl, alternateSameDocUrl);
  } else {
    sanitized = formatContent(text, baseUrl, alternateSameDocUrl);
  }

  return options?.hideImages
    ? deferImagesInSanitizedHtml(sanitized)
    : sanitized;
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
