import { DOMParser } from 'linkedom';
import Parser from 'rss-parser';
import {
  deriveRedditThreadPermalink,
  ensureHttpsWww,
  isRedditUrl,
} from '#lib/reddit-comments.ts';
import {
  MAX_DIAGNOSTIC_ERROR_LENGTH,
  redactBoundedSecrets,
} from '#lib/server/ai/redact.ts';
import { applyCustomHeadersToRecord } from '#lib/server/feed-auth.ts';
import {
  decodeHtmlBytes,
  decodeHtmlEntities,
  decodeXmlBytes,
  escapeHtmlAttribute,
  isHtmlWhitespace,
  isUsableImageSrc,
  parseOpeningTagAttributes,
  sanitizeHtml,
  scanNamedOpeningTags,
  stripDoctypeDeclarations,
  stripHtmlComments,
} from '#lib/utils/format.ts';
import {
  MAX_FEED_RESPONSE_BYTES,
  SafeFetchError,
  fetchSafe,
  isPermanentSafeFetchError,
  readResponseText,
  retryAtFromHeader,
  validatePublicUrl,
} from '#lib/server/network.ts';
import {
  coerceText,
  normalizeTextArray,
  stripHtml,
  truncateSummary,
} from '#lib/server/normalization.ts';
import { normalizeFeedSourceUrl } from '#lib/server/source-url.ts';
import {
  inferBodyOriginFromText,
  type ArticleBodyOrigin,
} from './body-origin.ts';
import { extractHtmlIconUrl } from './favicon.ts';
import { isSupportedChaptersMimeType } from '#lib/utils/podcast-chapters.ts';
import {
  getTranscriptMimePriority,
  inferTranscriptMimeFromUrl,
  isSupportedTranscriptMimeType,
} from '#lib/utils/podcast-transcript.ts';
import {
  parseMicroformatsFeed,
  type ParsedMicroformatsFeed,
} from './microformats.ts';
import { normalizeBcp47Tag } from '#lib/utils/language.ts';
import {
  classifyEnclosureKind,
  normalizeEnclosureType,
  parseEnclosureDuration,
  parseEnclosureLength,
  type EnclosureKind,
} from '#lib/utils/enclosure.ts';
import { deriveItemHeadline } from '#lib/utils/headline.ts';

export type { ArticleBodyOrigin } from './body-origin.ts';

type FeedParser = Parser<Record<string, unknown>, Record<string, unknown>>;

export type FeedFormat = 'rss' | 'atom' | 'json' | 'hfeed';

export interface DiscoveredFeedLinkResult {
  url: string;
  redirectedFromUrl?: string;
  linkTitle?: string;
  streamLabel?: string;
  mimeType: string;
  format: FeedFormat;
  useProxy?: boolean;
  autoEnabledProxy?: boolean;
  fetchResult: FetchResult;
  usedSensitiveAuthHeaders?: boolean;
}

export type FetchErrorCode = SafeFetchError['code'] | 'timeout';

export interface FetchResult {
  success: boolean;
  subscriptionUrl?: string;
  permanentRedirect?: boolean;
  permanentRedirectUrl?: string;
  crossOriginAuthTargetUrl?: string;
  title?: string;
  description?: string;
  link?: string;
  imageUrl?: string;
  language?: string;
  blogrollUrl?: string;
  nextPageUrl?: string;
  format?: FeedFormat;
  discoveredFeeds?: DiscoveredFeedLinkResult[];
  items: FetchedItem[];
  error?: string;
  httpStatus?: number;
  retryAt?: number;
  permanentFailure?: boolean;
  errorCode?: FetchErrorCode;
  challengeDetected?: boolean;
  htmlDiscoveryMiss?: boolean;
  etag?: string;
  lastModified?: string;
  notModified?: boolean;
}

export interface FetchedItem {
  guid?: string;
  url: string;
  title: string;
  author?: string;
  summary?: string;
  content?: string;
  bodyOrigin?: ArticleBodyOrigin;
  imageUrl?: string;
  enclosureUrl?: string;
  enclosureType?: string;
  enclosureKind?: EnclosureKind;
  enclosureLength?: number;
  enclosureDurationSeconds?: number;
  enclosureChaptersUrl?: string;
  enclosureChaptersType?: string;
  enclosureTranscriptUrl?: string;
  enclosureTranscriptType?: string;
  externalUrl?: string;
  commentsUrl?: string;
  language?: string;
  categories: string[];
  publishedAt?: Date;
}

const RAW_FETCHED_BODIES = Symbol.for('feed-me-maybe.raw-fetched-bodies');
const MAX_AUTHOR_LENGTH = 512;

export type RawFetchedBodies = {
  rawSummary: string;
  summaryBase: string;
  rawContent: string;
  contentBase: string;
};

export function getRawFetchedItemBodies(
  item: FetchedItem,
): RawFetchedBodies | undefined {
  return (item as FetchedItem & { [RAW_FETCHED_BODIES]?: RawFetchedBodies })[
    RAW_FETCHED_BODIES
  ];
}

export function attachLazySanitizedBodies(
  item: Omit<FetchedItem, 'summary' | 'content'>,
  bodies: RawFetchedBodies,
): FetchedItem {
  let sanitizedSummary: string | undefined;
  let summaryComputed = false;
  let sanitizedContent: string | undefined;
  let contentComputed = false;

  const target = {
    ...item,
    bodyOrigin:
      item.bodyOrigin ??
      inferBodyOriginFromText(bodies.rawSummary, bodies.rawContent),
  } as FetchedItem & {
    [RAW_FETCHED_BODIES]?: RawFetchedBodies;
  };
  Object.defineProperty(target, RAW_FETCHED_BODIES, {
    value: bodies,
    enumerable: false,
    configurable: true,
  });
  Object.defineProperties(target, {
    summary: {
      enumerable: true,
      configurable: true,
      get() {
        if (!summaryComputed) {
          summaryComputed = true;
          if (bodies.rawSummary) {
            const clean = sanitizeHtml(bodies.rawSummary, bodies.summaryBase);
            const bounded = clean.length > 500 ? truncateSummary(clean) : clean;
            sanitizedSummary = bounded || undefined;
          }
        }
        return sanitizedSummary;
      },
      set(value: string | undefined) {
        summaryComputed = true;
        sanitizedSummary = value;
      },
    },
    content: {
      enumerable: true,
      configurable: true,
      get() {
        if (!contentComputed) {
          contentComputed = true;
          if (bodies.rawContent) {
            sanitizedContent =
              sanitizeHtml(bodies.rawContent, bodies.contentBase) || undefined;
          }
        }
        return sanitizedContent;
      },
      set(value: string | undefined) {
        contentComputed = true;
        sanitizedContent = value;
      },
    },
  });
  return target;
}

const parser: FeedParser = new Parser({
  timeout: 15000,
  customFields: {
    feed: ['language', 'dc:language', 'source:blogroll'],
    item: [
      ['description', 'rssDescription'],
      ['media:content', 'mediaContent', { keepArray: true }],
      ['media:group', 'mediaGroup', { keepArray: true }],
      ['media:thumbnail', 'mediaThumbnail', { keepArray: true }],
      ['dc:creator', 'dcCreator'],
      ['dc:date', 'dcDate'],
      ['dc:language', 'dcLanguage'],
      ['itunes:duration', 'itunesDuration'],
      ['podcast:chapters', 'podcastChapters', { keepArray: true }],
      ['podcast:transcript', 'podcastTranscript', { keepArray: true }],
    ],
  },
});

const RSS_TIMEZONE_OFFSETS: Record<string, string> = {
  ACDT: '+1030',
  ACST: '+0930',
  ADT: '-0300',
  AEDT: '+1100',
  AEST: '+1000',
  AKDT: '-0800',
  AKST: '-0900',
  AST: '-0400',
  AWST: '+0800',
  BST: '+0100',
  CAT: '+0200',
  CEST: '+0200',
  CET: '+0100',
  EAT: '+0300',
  EEST: '+0300',
  EET: '+0200',
  HKT: '+0800',
  HST: '-1000',
  IST: '+0530',
  JST: '+0900',
  KST: '+0900',
  MSK: '+0300',
  NDT: '-0230',
  NST: '-0330',
  NZDT: '+1300',
  NZST: '+1200',
  PKT: '+0500',
  SAST: '+0200',
  SGT: '+0800',
  WAT: '+0100',
  WEST: '+0100',
  WET: '+0000',
};

const MAX_PUBLICATION_DATE_LENGTH = 128;

function parsePublicationDate(...candidates: unknown[]): Date | undefined {
  const seen = new Set<string>();
  for (const candidate of candidates) {
    const raw = coerceText(candidate);
    if (!raw || raw.length > MAX_PUBLICATION_DATE_LENGTH || seen.has(raw)) {
      continue;
    }
    seen.add(raw);

    const normalized = raw.replace(/\s+/g, ' ');
    if (normalized !== raw) {
      if (seen.has(normalized)) continue;
      seen.add(normalized);
    }

    let value = normalized;
    const lastSpace = normalized.lastIndexOf(' ');
    if (lastSpace !== -1) {
      const suffix = normalized.slice(lastSpace + 1);
      const zone = (
        suffix.startsWith('(') && suffix.endsWith(')')
          ? suffix.slice(1, -1)
          : suffix
      ).toUpperCase();
      const offset = Object.hasOwn(RSS_TIMEZONE_OFFSETS, zone)
        ? RSS_TIMEZONE_OFFSETS[zone]
        : undefined;
      if (offset) {
        value = `${normalized.slice(0, lastSpace)} ${offset}`;
      }
    }

    const date = new Date(value);
    if (Number.isFinite(date.getTime())) return date;
  }
}

const BARE_AMPERSAND_PATTERN =
  /&(?!#(?:\d{1,8}|x[0-9a-fA-F]{1,6});|[a-zA-Z][\w.-]{0,63};)/g;

export function escapeBareAmpersands(xml: string): string {
  if (!xml.includes('&')) return xml;

  const parts: string[] = [];
  let cursor = 0;

  while (cursor < xml.length) {
    const cdataStart = xml.indexOf('<![CDATA[', cursor);
    if (cdataStart === -1) {
      const tail = xml.slice(cursor).replace(BARE_AMPERSAND_PATTERN, '&amp;');
      if (cursor === 0) return tail;
      parts.push(tail);
      break;
    }

    const cdataEnd = xml.indexOf(']]>', cdataStart + 9);
    if (cdataEnd === -1) {
      const tail = xml.slice(cursor).replace(BARE_AMPERSAND_PATTERN, '&amp;');
      if (cursor === 0) return tail;
      parts.push(tail);
      break;
    }

    if (cdataStart > cursor) {
      parts.push(
        xml.slice(cursor, cdataStart).replace(BARE_AMPERSAND_PATTERN, '&amp;'),
      );
    }
    parts.push(xml.slice(cdataStart, cdataEnd + 3));
    cursor = cdataEnd + 3;
  }

  return parts.join('');
}

async function parseRssXml(xml: string) {
  try {
    return await parser.parseString(xml);
  } catch (firstError) {
    const escaped = escapeBareAmpersands(xml);
    if (escaped !== xml) {
      return await parser.parseString(escaped);
    }
    throw firstError;
  }
}

type MediaEntry = {
  $?: {
    url?: string;
    medium?: string;
    type?: string;
    length?: string;
    fileSize?: string;
    duration?: string;
  };
  url?: string;
  medium?: string;
  type?: string;
  length?: unknown;
  fileSize?: unknown;
  size_in_bytes?: unknown;
  duration?: unknown;
  duration_in_seconds?: unknown;
  baseUrl?: string;
};

function toMediaArray(value: unknown): MediaEntry[] {
  if (!value) return [];
  return (Array.isArray(value) ? value : [value]).filter(
    (entry): entry is MediaEntry => Boolean(entry && typeof entry === 'object'),
  );
}

function getMediaUrl(entry: MediaEntry): string {
  if (typeof entry.$?.url === 'string' && entry.$.url.trim()) {
    return entry.$.url.trim();
  }
  if (typeof entry.url === 'string' && entry.url.trim()) {
    return entry.url.trim();
  }
  return '';
}

function getMediaKind(entry: MediaEntry): { medium: string; type: string } {
  return {
    medium: String(entry.$?.medium ?? entry.medium ?? '')
      .trim()
      .toLowerCase(),
    type: String(entry.$?.type ?? entry.type ?? '')
      .trim()
      .toLowerCase(),
  };
}

function isExplicitImageMedia(entry: MediaEntry): boolean {
  const { medium, type } = getMediaKind(entry);
  return medium === 'image' || type.startsWith('image/');
}

function isNonImageMedia(entry: MediaEntry, url: string): boolean {
  const { medium, type } = getMediaKind(entry);
  if (
    medium === 'audio' ||
    medium === 'video' ||
    type.startsWith('audio/') ||
    type.startsWith('video/') ||
    (type !== '' && !type.startsWith('image/'))
  ) {
    return true;
  }
  return /\.(?:mp3|m4a|ogg|opus|wav|aac|flac|mp4|webm|mov|m4v)(?:[?#]|$)/i.test(
    url,
  );
}

function pickMediaImage(
  mediaContent: unknown,
  mediaThumbnail: unknown,
  enclosure: unknown,
  enclosures?: unknown,
): { url: string; baseUrl?: string } {
  const contents = toMediaArray(mediaContent);
  const thumbnails = toMediaArray(mediaThumbnail);

  for (const entry of contents) {
    const url = getMediaUrl(entry);
    if (url && isExplicitImageMedia(entry)) {
      return { url, baseUrl: entry.baseUrl };
    }
  }

  for (const entry of thumbnails) {
    const url = getMediaUrl(entry);
    if (url) {
      return { url, baseUrl: entry.baseUrl };
    }
  }

  for (const entry of [
    ...toMediaArray(enclosure),
    ...toMediaArray(enclosures),
  ]) {
    const url = getMediaUrl(entry);
    const { type } = getMediaKind(entry);
    if (url && type.startsWith('image/')) {
      return { url, baseUrl: entry.baseUrl };
    }
  }

  for (const entry of contents) {
    const url = getMediaUrl(entry);
    if (url && !isNonImageMedia(entry, url)) {
      return { url, baseUrl: entry.baseUrl };
    }
  }

  return { url: '' };
}

function pickEnclosureFallbackUrl(
  enclosure: unknown,
  enclosures: unknown,
  fallbackBase: string,
): string {
  const candidates: MediaEntry[] = [
    ...toMediaArray(enclosure),
    ...toMediaArray(enclosures),
  ];
  let firstSafeUrl = '';

  for (const entry of candidates) {
    const rawUrl = getMediaUrl(entry);
    if (!rawUrl) continue;
    const safeUrl = safeHttpUrl(rawUrl, entry.baseUrl || fallbackBase);
    if (!safeUrl) continue;
    if (!firstSafeUrl) {
      firstSafeUrl = safeUrl;
    }
    const { medium, type } = getMediaKind(entry);
    if (classifyEnclosureKind(type, safeUrl, medium)) {
      return safeUrl;
    }
  }

  return firstSafeUrl;
}

function collectMediaGroupContents(mediaGroup: unknown): MediaEntry[] {
  const groups = Array.isArray(mediaGroup)
    ? mediaGroup
    : mediaGroup
      ? [mediaGroup]
      : [];
  const results: MediaEntry[] = [];
  for (const group of groups) {
    if (!group || typeof group !== 'object') continue;
    const record = group as Record<string, unknown>;
    results.push(...toMediaArray(record['media:content']));
    results.push(...toMediaArray(record.mediaContent));
  }
  return results;
}

function pickPrimaryEnclosure(options: {
  enclosure: unknown;
  enclosures: unknown;
  mediaContent: unknown;
  mediaGroup: unknown;
  itunesDuration?: unknown;
  itemBase: string;
}): {
  enclosureUrl?: string;
  enclosureType?: string;
  enclosureKind?: EnclosureKind;
  enclosureLength?: number;
  enclosureDurationSeconds?: number;
} {
  const candidates: MediaEntry[] = [
    ...toMediaArray(options.enclosure),
    ...toMediaArray(options.enclosures),
    ...toMediaArray(options.mediaContent),
    ...collectMediaGroupContents(options.mediaGroup),
  ];
  const fallbackDuration = parseEnclosureDuration(options.itunesDuration);

  for (const entry of candidates) {
    const rawUrl = getMediaUrl(entry);
    if (!rawUrl) continue;
    const candidateBase = entry.baseUrl || options.itemBase;
    const safeUrl = safeHttpUrl(rawUrl, candidateBase);
    if (!safeUrl) continue;

    const { medium, type } = getMediaKind(entry);
    const kind = classifyEnclosureKind(type, safeUrl, medium);
    if (!kind) continue;

    const normalizedType = normalizeEnclosureType(type) ?? undefined;
    const length =
      parseEnclosureLength(
        entry.$?.length ??
          entry.$?.fileSize ??
          entry.length ??
          entry.fileSize ??
          entry.size_in_bytes,
      ) ?? undefined;
    const durationSeconds =
      parseEnclosureDuration(
        entry.$?.duration ?? entry.duration ?? entry.duration_in_seconds,
      ) ??
      fallbackDuration ??
      undefined;

    return {
      enclosureUrl: safeUrl,
      enclosureType: normalizedType,
      enclosureKind: kind,
      enclosureLength: length,
      enclosureDurationSeconds: durationSeconds,
    };
  }

  return {};
}

function extractPodcastChapters(
  raw: unknown,
  itemBase: string,
): {
  enclosureChaptersUrl?: string;
  enclosureChaptersType?: string;
} {
  const entries = Array.isArray(raw) ? raw : raw ? [raw] : [];
  let fallback: {
    enclosureChaptersUrl: string;
    enclosureChaptersType?: string;
  } | null = null;

  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const record = entry as {
      $?: { url?: unknown; type?: unknown };
      url?: unknown;
      type?: unknown;
    };
    const rawUrl = record.$?.url ?? record.url;
    if (typeof rawUrl !== 'string' || !rawUrl.trim()) continue;
    const safeUrl = safeHttpUrl(rawUrl, itemBase);
    if (!safeUrl) continue;

    const rawType = record.$?.type ?? record.type;
    const hasExplicitType =
      typeof rawType === 'string' && rawType.trim().length > 0;
    const normalizedType = hasExplicitType
      ? normalizeEnclosureType(rawType)
      : null;
    if (hasExplicitType && !isSupportedChaptersMimeType(normalizedType)) {
      continue;
    }

    if (normalizedType === 'application/json+chapters') {
      return {
        enclosureChaptersUrl: safeUrl,
        enclosureChaptersType: normalizedType,
      };
    }

    if (!fallback) {
      fallback = {
        enclosureChaptersUrl: safeUrl,
        ...(normalizedType ? { enclosureChaptersType: normalizedType } : {}),
      };
    }
  }

  return fallback ?? {};
}

function extractPodcastTranscript(
  raw: unknown,
  itemBase: string,
): {
  enclosureTranscriptUrl?: string;
  enclosureTranscriptType?: string;
} {
  const entries = Array.isArray(raw) ? raw : raw ? [raw] : [];
  let best: {
    priority: number;
    enclosureTranscriptUrl: string;
    enclosureTranscriptType: string;
  } | null = null;

  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const record = entry as {
      $?: { url?: unknown; type?: unknown };
      url?: unknown;
      type?: unknown;
    };
    const rawUrl = record.$?.url ?? record.url;
    if (typeof rawUrl !== 'string' || !rawUrl.trim()) continue;
    const safeUrl = safeHttpUrl(rawUrl, itemBase);
    if (!safeUrl) continue;

    const rawType = record.$?.type ?? record.type;
    const hasExplicitType =
      typeof rawType === 'string' && rawType.trim().length > 0;
    const normalizedType = hasExplicitType
      ? normalizeEnclosureType(rawType)
      : inferTranscriptMimeFromUrl(safeUrl);
    if (!normalizedType || !isSupportedTranscriptMimeType(normalizedType)) {
      continue;
    }

    const priority = getTranscriptMimePriority(normalizedType);
    if (priority < 0) continue;

    if (!best || priority < best.priority) {
      best = {
        priority,
        enclosureTranscriptUrl: safeUrl,
        enclosureTranscriptType: normalizedType,
      };
      if (priority === 0) break;
    }
  }

  return best
    ? {
        enclosureTranscriptUrl: best.enclosureTranscriptUrl,
        enclosureTranscriptType: best.enclosureTranscriptType,
      }
    : {};
}

function extractXmlLink(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (Array.isArray(value)) {
    for (const entry of value) {
      const candidate = extractXmlLink(entry);
      if (candidate) return candidate;
    }
    return '';
  }
  if (!value || typeof value !== 'object') return '';
  const record = value as {
    _?: unknown;
    href?: unknown;
    $?: Record<string, unknown>;
  };
  if (typeof record._ === 'string' && record._.trim()) {
    return record._.trim();
  }
  if (typeof record.href === 'string' && record.href.trim()) {
    return record.href.trim();
  }
  if (record.$ && typeof record.$ === 'object') {
    const href = record.$.href;
    if (typeof href === 'string' && href.trim()) return href.trim();
  }
  return '';
}

function safeHttpUrl(value: unknown, baseUrl: string): string {
  if (typeof value !== 'string' || !value.trim()) return '';
  try {
    const parsed = new URL(value.trim(), baseUrl);
    if (!['http:', 'https:'].includes(parsed.protocol)) return '';
    if (parsed.username || parsed.password) return '';
    return parsed.href;
  } catch {
    return '';
  }
}

export function normalizePublicBlogrollUrl(
  value: unknown,
  baseUrl?: string,
): string | undefined {
  const raw =
    typeof value === 'string' ? value.trim() : coerceText(value).trim();
  if (!raw) return undefined;
  try {
    const parsed = baseUrl ? new URL(raw, baseUrl) : new URL(raw);
    if (!['http:', 'https:'].includes(parsed.protocol)) return undefined;
    parsed.username = '';
    parsed.password = '';
    return validatePublicUrl(parsed.href).href;
  } catch {
    return undefined;
  }
}

export function readRetryAt(
  value: string | null | undefined,
  now = Date.now(),
  maxDelayMs?: number,
): number | undefined {
  const parsed = retryAtFromHeader(value, now, maxDelayMs);
  return parsed !== undefined && parsed > now ? parsed : undefined;
}

function safeCommentsHttpUrl(value: unknown, baseUrl: string): string {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed || /^\d+$/.test(trimmed)) return '';
  return safeHttpUrl(trimmed, baseUrl);
}

export function areEquivalentRedditTargetUrls(
  leftUrl: string,
  rightUrl: string,
): boolean {
  if (!leftUrl || !rightUrl) return false;
  if (leftUrl === rightUrl) return true;
  if (!isRedditUrl(leftUrl) || !isRedditUrl(rightUrl)) return false;
  try {
    const left = ensureHttpsWww(leftUrl);
    const right = ensureHttpsWww(rightUrl);
    return (
      left.pathname.replace(/\/+$/, '').toLowerCase() ===
        right.pathname.replace(/\/+$/, '').toLowerCase() &&
      left.search === right.search
    );
  } catch {
    return false;
  }
}

function normalizeComparableHttpUrl(value: string): string {
  if (!value) return '';
  try {
    const parsed = new URL(value);
    parsed.hash = '';
    if (parsed.pathname.length > 1) {
      parsed.pathname = parsed.pathname.replace(/\/+$/, '');
    }
    return parsed.href;
  } catch {
    return value;
  }
}

function areEquivalentTargetUrls(leftUrl: string, rightUrl: string): boolean {
  if (!leftUrl || !rightUrl) return false;
  if (areEquivalentRedditTargetUrls(leftUrl, rightUrl)) return true;
  return (
    normalizeComparableHttpUrl(leftUrl) === normalizeComparableHttpUrl(rightUrl)
  );
}

function normalizeFeedHost(value: string | undefined): string {
  if (!value) return '';
  try {
    return new URL(value).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return '';
  }
}

const MAX_ATOM_FOOTER_SCAN_CHARS = 16_384;
const REDDIT_COMMENT_ENTRY_ID_RE = /^(?:tag:[^:]+,\d+:)?t1_([a-z0-9_-]+)$/i;

function findAnchorCloseTagEnd(html: string, closeStart: number): number {
  if (
    closeStart + 3 >= html.length ||
    html.charCodeAt(closeStart) !== 0x3c /* < */ ||
    html.charCodeAt(closeStart + 1) !== 0x2f /* / */ ||
    (html.charCodeAt(closeStart + 2) | 32) !== 0x61 /* a */
  ) {
    return -1;
  }
  let i = closeStart + 3;
  while (i < html.length && isHtmlWhitespace(html[i])) {
    i += 1;
  }
  return i < html.length && html.charCodeAt(i) === 0x3e /* > */ ? i : -1;
}

export function extractRedditAtomFooterLinks(options: {
  rawHtml: string | undefined;
  entryUrl: string;
  entryId?: string;
  baseUrl?: string;
}): { externalUrl?: string; commentsUrl?: string } {
  const { rawHtml, entryUrl, entryId, baseUrl } = options;
  const entryIsReddit = Boolean(entryUrl && isRedditUrl(entryUrl));
  const baseIsReddit = Boolean(baseUrl && isRedditUrl(baseUrl));
  if (!entryIsReddit && !baseIsReddit) return {};

  const resolvedBase = baseUrl || entryUrl || 'https://www.reddit.com';
  const commentEntryMatch = REDDIT_COMMENT_ENTRY_ID_RE.exec(
    (entryId || '').trim(),
  );
  const isCommentEntry = Boolean(commentEntryMatch);
  const commentEntryId = commentEntryMatch?.[1];
  let linkHref = '';
  let commentsHref = '';

  if (rawHtml) {
    const scOffMarker = '<!-- SC_OFF -->';
    const scOnMarker = '<!-- SC_ON -->';
    const lastScOff = rawHtml.lastIndexOf(scOffMarker);
    const lastScOn = rawHtml.lastIndexOf(scOnMarker);
    let footer = '';

    if (lastScOn !== -1 && lastScOn > lastScOff) {
      const footerStart = lastScOn + scOnMarker.length;
      footer = rawHtml.slice(
        footerStart,
        footerStart + MAX_ATOM_FOOTER_SCAN_CHARS,
      );
    } else if (lastScOff === -1 && lastScOn === -1) {
      footer =
        rawHtml.length > MAX_ATOM_FOOTER_SCAN_CHARS
          ? rawHtml.slice(-MAX_ATOM_FOOTER_SCAN_CHARS)
          : rawHtml;
    }

    if (footer) {
      scanNamedOpeningTags(footer, 'a', (attrSource, _tagStart, openTagEnd) => {
        if (!attrSource || footer.charCodeAt(openTagEnd - 1) === 0x2f /* / */) {
          return;
        }
        const closeTagStart = footer.indexOf('<', openTagEnd + 1);
        if (closeTagStart === -1) return false;
        const closeTagEnd = findAnchorCloseTagEnd(footer, closeTagStart);
        if (closeTagEnd === -1) {
          return;
        }

        const label = decodeHtmlEntities(
          footer.slice(openTagEnd + 1, closeTagStart),
        )
          .trim()
          .toLowerCase();
        if (!isCommentEntry && !linkHref && label === '[link]') {
          const attrs = parseOpeningTagAttributes(attrSource, {
            acceptValue: (name, value) =>
              name !== 'href' || Boolean(value.trim()),
          });
          linkHref = attrs.href?.trim() ?? '';
        } else if (!commentsHref && label === '[comments]') {
          const attrs = parseOpeningTagAttributes(attrSource, {
            acceptValue: (name, value) =>
              name !== 'href' || Boolean(value.trim()),
          });
          commentsHref = attrs.href?.trim() ?? '';
        }
        if ((isCommentEntry || linkHref) && commentsHref) {
          return false;
        }
      });
    }
  }

  let externalUrl: string | undefined;
  if (!isCommentEntry && linkHref) {
    const resolvedLink = safeHttpUrl(linkHref, resolvedBase);
    if (
      resolvedLink &&
      !areEquivalentRedditTargetUrls(resolvedLink, entryUrl)
    ) {
      externalUrl = resolvedLink;
    }
  }

  let commentsUrl: string | undefined;
  if (commentsHref) {
    const resolvedComments = safeHttpUrl(commentsHref, resolvedBase);
    if (resolvedComments) {
      commentsUrl = isCommentEntry
        ? deriveRedditThreadPermalink(resolvedComments, {
            isComment: true,
            commentId: commentEntryId,
          })
        : resolvedComments;
    }
  }
  if (!commentsUrl && entryIsReddit) {
    commentsUrl = isCommentEntry
      ? deriveRedditThreadPermalink(entryUrl, {
          isComment: true,
          commentId: commentEntryId,
        })
      : deriveRedditThreadPermalink(entryUrl);
  }

  return {
    ...(externalUrl ? { externalUrl } : {}),
    ...(commentsUrl ? { commentsUrl } : {}),
  };
}

export function populateRedditAtomLinks(items: FetchedItem[]): void {
  for (const item of items) {
    const rawBodies = getRawFetchedItemBodies(item);
    const rawHtml = rawBodies
      ? rawBodies.rawContent || rawBodies.rawSummary
      : item.content || item.summary || '';
    if (!item.externalUrl || !item.commentsUrl) {
      const itemBaseUrl =
        (rawBodies
          ? rawBodies.rawContent
            ? rawBodies.contentBase
            : rawBodies.summaryBase
          : undefined) || item.url;
      const extracted = extractRedditAtomFooterLinks({
        rawHtml,
        entryUrl: item.url,
        entryId: item.guid,
        baseUrl: itemBaseUrl,
      });
      if (!item.externalUrl && extracted.externalUrl) {
        item.externalUrl = extracted.externalUrl;
      }
      if (!item.commentsUrl && extracted.commentsUrl) {
        item.commentsUrl = extracted.commentsUrl;
      }
    }
    if (item.externalUrl && item.bodyOrigin === 'full') {
      item.bodyOrigin =
        stripHtml(rawHtml).length > 0 ||
        /<(?:img|picture|video|audio|iframe|figure|svg)\b/i.test(rawHtml)
          ? 'summary'
          : 'empty';
    }
  }
}

const MAX_CHALLENGE_VISIBLE_TEXT_LENGTH = 1500;

const CHALLENGE_STRUCTURAL_MARKERS = [
  'cf-browser-verification',
  'cf-challenge-running',
  'cf-im-under-attack',
  '__cf_chl_jschl_tk__',
  'cdn-cgi/challenge-platform',
  'challenge-form',
] as const;

const HIGH_CONFIDENCE_CHALLENGE_TITLE_PREFIXES = [
  'just a moment',
  'attention required',
  'one more step',
  'checking your browser',
  'ddos-guard',
] as const;

const SECONDARY_CHALLENGE_TITLE_PREFIXES = [
  'security check',
  'access denied',
  'please wait',
] as const;

const CHALLENGE_PROSE_INDICATORS = [
  'checking your browser',
  'enable javascript and cookies to continue',
  'verify you are a human',
  'please complete the security check',
  'checking if the site connection is secure',
  'ddos protection by cloudflare',
  'why do i have to complete a captcha',
  'performing security verification',
] as const;

const CHALLENGE_TITLE_BODY_CUES = [
  'just a moment',
  'security check',
  'verify',
  'captcha',
  'robot',
  'javascript',
  'cookies',
  'cloudflare',
  'browser',
  'human',
  'challenge',
  'ray id',
  'please wait',
] as const;

const HIDDEN_CHALLENGE_TAG_NAMES = ['script', 'style', 'noscript'] as const;

function hasChallengeResponseHeader(headers: Headers): boolean {
  const cfMitigated = headers.get('cf-mitigated');
  if (!cfMitigated) return false;
  return cfMitigated
    .split(',')
    .some((token) => token.trim().toLowerCase() === 'challenge');
}

function stripHiddenChallengeElements(html: string, lowerHtml: string): string {
  let cursor = 0;
  let searchFrom = 0;
  let parts: string[] | null = null;

  while (searchFrom < lowerHtml.length) {
    const tagStart = lowerHtml.indexOf('<', searchFrom);
    if (tagStart === -1) break;

    let matchedTag: (typeof HIDDEN_CHALLENGE_TAG_NAMES)[number] | null = null;
    for (const tagName of HIDDEN_CHALLENGE_TAG_NAMES) {
      if (!lowerHtml.startsWith(tagName, tagStart + 1)) continue;
      const boundaryChar = lowerHtml[tagStart + 1 + tagName.length];
      if (
        boundaryChar === '>' ||
        boundaryChar === '/' ||
        boundaryChar === undefined ||
        isHtmlWhitespace(boundaryChar)
      ) {
        matchedTag = tagName;
        break;
      }
    }

    if (!matchedTag) {
      searchFrom = tagStart + 1;
      continue;
    }

    const openTagEnd = lowerHtml.indexOf('>', tagStart + 1 + matchedTag.length);
    if (openTagEnd === -1) break;

    const closeNeedle = `</${matchedTag}`;
    let closeStart = lowerHtml.indexOf(closeNeedle, openTagEnd + 1);
    let closeEnd = lowerHtml.length;
    while (closeStart !== -1) {
      const afterName = lowerHtml[closeStart + closeNeedle.length];
      if (
        afterName === '>' ||
        afterName === undefined ||
        isHtmlWhitespace(afterName)
      ) {
        const gt = lowerHtml.indexOf('>', closeStart + closeNeedle.length);
        closeEnd = gt === -1 ? lowerHtml.length : gt + 1;
        break;
      }
      closeStart = lowerHtml.indexOf(closeNeedle, closeStart + 1);
    }

    parts ??= [];
    if (tagStart > cursor) {
      parts.push(html.slice(cursor, tagStart));
    }
    cursor = closeEnd;
    searchFrom = closeEnd;
  }

  if (!parts) return html;
  if (cursor < html.length) {
    parts.push(html.slice(cursor));
  }
  return parts.join(' ');
}

function extractFirstClosedTitleText(html: string, lowerHtml: string): string {
  let pos = 0;
  while (pos < lowerHtml.length) {
    const start = lowerHtml.indexOf('<title', pos);
    if (start === -1) return '';
    const boundary = lowerHtml[start + 6];
    if (
      boundary !== '>' &&
      boundary !== '/' &&
      boundary !== undefined &&
      !isHtmlWhitespace(boundary)
    ) {
      pos = start + 6;
      continue;
    }
    const openEnd = lowerHtml.indexOf('>', start + 6);
    if (openEnd === -1) return '';
    const closeStart = lowerHtml.indexOf('</title', openEnd + 1);
    if (closeStart === -1) return '';
    return decodeHtmlEntities(stripHtml(html.slice(openEnd + 1, closeStart)))
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();
  }
  return '';
}

function matchesChallengeTitlePrefix(
  normalizedTitle: string,
  prefixes: readonly string[],
): boolean {
  if (!normalizedTitle) return false;
  for (const prefix of prefixes) {
    if (!normalizedTitle.startsWith(prefix)) continue;
    const nextChar = normalizedTitle[prefix.length];
    if (
      nextChar === undefined ||
      nextChar === ' ' ||
      nextChar === '.' ||
      nextChar === '!' ||
      nextChar === '|' ||
      nextChar === '-' ||
      nextChar === ':'
    ) {
      return true;
    }
  }
  return false;
}

function isBotChallengeHtml(html: string): boolean {
  const withoutComments = stripHtmlComments(html);
  const lowerWithoutComments = withoutComments.toLowerCase();
  const normalizedTitle = extractFirstClosedTitleText(
    withoutComments,
    lowerWithoutComments,
  );

  const hasHighConfidenceTitle = matchesChallengeTitlePrefix(
    normalizedTitle,
    HIGH_CONFIDENCE_CHALLENGE_TITLE_PREFIXES,
  );
  const hasSecondaryChallengeTitle = matchesChallengeTitlePrefix(
    normalizedTitle,
    SECONDARY_CHALLENGE_TITLE_PREFIXES,
  );
  const hasChallengeTitle =
    hasHighConfidenceTitle || hasSecondaryChallengeTitle;

  const visibleHtml = stripHiddenChallengeElements(
    withoutComments,
    lowerWithoutComments,
  );
  const visibleText = decodeHtmlEntities(stripHtml(visibleHtml))
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
  const isShortPage = visibleText.length <= MAX_CHALLENGE_VISIBLE_TEXT_LENGTH;

  if (isShortPage || hasChallengeTitle) {
    for (const marker of CHALLENGE_STRUCTURAL_MARKERS) {
      if (lowerWithoutComments.includes(marker)) {
        return true;
      }
    }
  }

  if (!isShortPage) {
    return false;
  }

  for (const indicator of CHALLENGE_PROSE_INDICATORS) {
    if (visibleText.includes(indicator)) {
      return true;
    }
  }

  if (hasChallengeTitle) {
    if (hasHighConfidenceTitle && visibleText.length === 0) {
      return true;
    }
    for (const cue of CHALLENGE_TITLE_BODY_CUES) {
      if (visibleText.includes(cue)) {
        return true;
      }
    }
  }

  return false;
}

function isTimeoutOrAbortError(err: unknown): boolean {
  const candidates = [err, err instanceof Error ? err.cause : undefined];
  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== 'object') continue;
    const name = (candidate as { name?: unknown }).name;
    if (name === 'TimeoutError' || name === 'AbortError') {
      return true;
    }
  }
  return false;
}

export function shouldRetryDiscoveryWithProxy(result: FetchResult): boolean {
  if (result.challengeDetected) {
    return true;
  }
  if (result.htmlDiscoveryMiss) {
    return false;
  }
  if (result.errorCode) {
    return result.errorCode === 'dns_failure' || result.errorCode === 'timeout';
  }
  if (result.httpStatus !== undefined) {
    return (
      result.httpStatus === 403 ||
      result.httpStatus === 429 ||
      (result.httpStatus >= 500 && result.httpStatus < 600)
    );
  }
  return true;
}

export async function buildHttpErrorFetchResult(
  response: Response,
): Promise<FetchResult> {
  const challengeDetected = hasChallengeResponseHeader(response.headers);
  await response.body?.cancel();
  return {
    success: false,
    items: [],
    error: `HTTP error ${response.status}`,
    httpStatus: response.status,
    retryAt: readRetryAt(response.headers.get('retry-after')),
    ...(challengeDetected ? { challengeDetected: true } : {}),
    ...(response.status === 410 ? { permanentFailure: true } : {}),
  };
}

export function buildCaughtFetchErrorResult(
  err: unknown,
  fallbackMessage = 'Unknown fetch error',
): FetchResult {
  const rawError = err instanceof Error ? err.message : fallbackMessage;
  return {
    success: false,
    items: [],
    error: redactBoundedSecrets(rawError, MAX_DIAGNOSTIC_ERROR_LENGTH),
    ...(err instanceof SafeFetchError
      ? {
          errorCode: err.code,
          ...(err.permanentRedirect && err.finalUrl
            ? { subscriptionUrl: err.finalUrl, permanentRedirect: true }
            : {}),
          ...(err.permanentRedirectUrl
            ? { permanentRedirectUrl: err.permanentRedirectUrl }
            : {}),
        }
      : isTimeoutOrAbortError(err)
        ? { errorCode: 'timeout' as const }
        : {}),
    ...(isPermanentSafeFetchError(err) ? { permanentFailure: true } : {}),
  };
}

/** Whether a document opens like XML or JSON feed data. Linear: the input is untrusted. */
function startsWithFeedData(prefix: string): boolean {
  let rest = prefix.trimStart();
  for (;;) {
    const close = rest.startsWith('<?')
      ? '?>'
      : rest.startsWith('<!--')
        ? '-->'
        : null;
    if (!close) break;
    const end = rest.indexOf(close, 2);
    if (end === -1) return false;
    rest = rest.slice(end + close.length).trimStart();
  }
  return rest.startsWith('{') || /^<(?:rss|feed|rdf:RDF)[\s/>]/.test(rest);
}

function decodeFeed(bytes: Buffer, contentType: string): string {
  const limit = Math.min(bytes.length, 384);
  let start = 0;
  if (
    limit >= 3 &&
    bytes[0] === 0xef &&
    bytes[1] === 0xbb &&
    bytes[2] === 0xbf
  ) {
    start = 3;
  }
  let leadingPrefix = '';
  for (let i = start; i < limit; i += 1) {
    leadingPrefix += String.fromCharCode(bytes[i]);
  }

  // Servers mislabel feeds as text/html; a <meta> quoted inside one must not pick its charset.
  if (
    /^\s*<\?xml[^>]*encoding\s*=/i.test(leadingPrefix) ||
    startsWithFeedData(bytes.toString('latin1', start, 4096))
  ) {
    return decodeXmlBytes(bytes, contentType);
  }

  if (
    /^(?:text\/html|application\/xhtml\+xml|text\/mf2\+html)(?:;|$)/i.test(
      contentType.trim(),
    ) ||
    /^\s*(?:<!doctype\s+html(?:\s|>|$)|<html[\s>])/i.test(leadingPrefix)
  ) {
    return decodeHtmlBytes(bytes, contentType);
  }

  return decodeXmlBytes(bytes, contentType);
}

function isXmlWhitespace(xml: string, index: number): boolean {
  const code = xml.charCodeAt(index);
  if (
    code === 0x20 ||
    code === 0x09 ||
    code === 0x0a ||
    code === 0x0d ||
    code === 0x0b ||
    code === 0x0c ||
    code === 0xfeff
  ) {
    return true;
  }
  return code > 0x7f && /\s/.test(xml[index]!);
}

function isAsciiWordChar(code: number): boolean {
  return (
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x61 && code <= 0x7a) ||
    (code >= 0x30 && code <= 0x39) ||
    code === 0x5f
  );
}

function matchesIgnoreCase(
  source: string,
  start: number,
  lowerTarget: string,
): boolean {
  if (start + lowerTarget.length > source.length) return false;
  for (let idx = 0; idx < lowerTarget.length; idx += 1) {
    const code = source.charCodeAt(start + idx);
    const normalized =
      code >= 0x41 && code <= 0x5a
        ? code + 0x20
        : code > 0x7f
          ? source[start + idx].toLowerCase().charCodeAt(0)
          : code;
    if (normalized !== lowerTarget.charCodeAt(idx)) return false;
  }
  return true;
}

function scanDoctypeEnd(xml: string, start: number): number {
  let bracketDepth = 0;

  for (let i = start; i < xml.length; i += 1) {
    const code = xml.charCodeAt(i);

    if (code === 0x22 || code === 0x27) {
      const quoteEnd = xml.indexOf(code === 0x22 ? '"' : "'", i + 1);
      if (quoteEnd === -1) return -1;
      i = quoteEnd;
      continue;
    }

    if (code === 0x3c) {
      if (xml.startsWith('<!--', i)) {
        const commentEnd = xml.indexOf('-->', i + 4);
        if (commentEnd === -1) return -1;
        i = commentEnd + 2;
        continue;
      }
      if (bracketDepth > 0 && xml.charCodeAt(i + 1) === 0x3f) {
        const piEnd = xml.indexOf('?>', i + 2);
        if (piEnd === -1) return -1;
        i = piEnd + 1;
        continue;
      }
    }

    if (code === 0x5b) {
      bracketDepth += 1;
    } else if (code === 0x5d) {
      if (bracketDepth > 0) {
        bracketDepth -= 1;
      }
    } else if (code === 0x3e && bracketDepth === 0) {
      return i + 1;
    }
  }

  return -1;
}

function skipXmlProlog(xml: string): number {
  const len = xml.length;
  let i = 0;

  while (i < len) {
    while (i < len && isXmlWhitespace(xml, i)) {
      i += 1;
    }
    if (i >= len || xml.charCodeAt(i) !== 0x3c /* < */) {
      return -1;
    }
    const next = xml.charCodeAt(i + 1);
    if (next === 0x3f /* ? */) {
      const end = xml.indexOf('?>', i + 2);
      if (end === -1) return -1;
      i = end + 2;
      continue;
    }
    if (next === 0x21 /* ! */) {
      if (
        xml.charCodeAt(i + 2) === 0x2d /* - */ &&
        xml.charCodeAt(i + 3) === 0x2d /* - */
      ) {
        const end = xml.indexOf('-->', i + 4);
        if (end === -1) return -1;
        i = end + 3;
        continue;
      }
      if (
        matchesIgnoreCase(xml, i, '<!doctype') &&
        (i + 9 >= len || !isAsciiWordChar(xml.charCodeAt(i + 9)))
      ) {
        const doctypeEnd = scanDoctypeEnd(xml, i + 9);
        if (doctypeEnd === -1) return -1;
        i = doctypeEnd;
        continue;
      }
    }
    return i;
  }

  return -1;
}

function readAtomRootTag(
  xml: string,
): { rootStart: number; tagName: string } | null {
  const rootStart = skipXmlProlog(xml);
  if (rootStart === -1) return null;
  let i = rootStart + 1;
  let colonIndex = -1;
  while (i < xml.length) {
    const code = xml.charCodeAt(i);
    if (code === 0x3a /* : */) {
      if (i === rootStart + 1 || colonIndex !== -1) return null;
      colonIndex = i;
      break;
    }
    const isPrefixChar =
      isAsciiWordChar(code) || code === 0x2e || code === 0x2d;
    if (!isPrefixChar) break;
    i += 1;
  }
  const localStart = colonIndex === -1 ? rootStart + 1 : colonIndex + 1;
  if (!matchesIgnoreCase(xml, localStart, 'feed')) return null;
  const boundaryIndex = localStart + 4;
  if (boundaryIndex >= xml.length) return null;
  const boundaryCode = xml.charCodeAt(boundaryIndex);
  if (
    boundaryCode !== 0x3e /* > */ &&
    !(
      boundaryCode === 0x2f /* / */ &&
      xml.charCodeAt(boundaryIndex + 1) === 0x3e /* > */
    ) &&
    !isXmlWhitespace(xml, boundaryIndex)
  ) {
    return null;
  }
  return {
    rootStart,
    tagName: xml.slice(rootStart + 1, boundaryIndex),
  };
}

export function hasAtomRootElement(xml: string): boolean {
  return readAtomRootTag(xml) !== null;
}

function hasRssOrRdfRootElement(xml: string): boolean {
  const rootStart = skipXmlProlog(xml);
  if (rootStart === -1) return false;
  const tagStart = rootStart + 1;
  const tagLength = matchesIgnoreCase(xml, tagStart, 'rss')
    ? 3
    : matchesIgnoreCase(xml, tagStart, 'rdf:rdf')
      ? 7
      : 0;
  if (tagLength === 0) return false;
  const boundaryIndex = tagStart + tagLength;
  if (boundaryIndex >= xml.length) return false;
  const boundaryCode = xml.charCodeAt(boundaryIndex);
  return (
    boundaryCode === 0x3e /* > */ ||
    (boundaryCode === 0x2f /* / */ &&
      xml.charCodeAt(boundaryIndex + 1) === 0x3e) /* > */ ||
    isXmlWhitespace(xml, boundaryIndex)
  );
}

function hasClosedRootElement(
  xml: string,
  rootStart: number,
  rootTagName: string,
): boolean {
  const len = xml.length;
  const targetTag = rootTagName.toLowerCase();
  const afterName = rootStart + 1 + targetTag.length;
  if (afterName >= len || !matchesIgnoreCase(xml, rootStart + 1, targetTag)) {
    return false;
  }
  const boundaryCode = xml.charCodeAt(afterName);
  if (
    boundaryCode !== 0x3e /* > */ &&
    !(
      boundaryCode === 0x2f /* / */ &&
      xml.charCodeAt(afterName + 1) === 0x3e /* > */
    ) &&
    !isXmlWhitespace(xml, afterName)
  ) {
    return false;
  }

  let rootTagEnd = -1;
  for (let j = afterName; j < len; j += 1) {
    const code = xml.charCodeAt(j);
    if (code === 0x22 /* " */ || code === 0x27 /* ' */) {
      const quoteEnd = xml.indexOf(code === 0x22 ? '"' : "'", j + 1);
      if (quoteEnd === -1) return false;
      j = quoteEnd;
    } else if (code === 0x3e /* > */) {
      rootTagEnd = j;
      break;
    } else if (code === 0x3c /* < */) {
      return false;
    }
  }
  if (rootTagEnd === -1) return false;
  if (xml.charCodeAt(rootTagEnd - 1) === 0x2f /* / */) {
    return true;
  }

  let i = rootTagEnd + 1;
  while (i < len) {
    const lt = xml.indexOf('<', i);
    if (lt === -1 || lt + 1 >= len) return false;

    const next = xml.charCodeAt(lt + 1);
    if (next === 0x21 /* ! */) {
      if (xml.startsWith('<!--', lt)) {
        const commentEnd = xml.indexOf('-->', lt + 4);
        if (commentEnd === -1) return false;
        i = commentEnd + 3;
        continue;
      }
      if (xml.startsWith('<![CDATA[', lt)) {
        const cdataEnd = xml.indexOf(']]>', lt + 9);
        if (cdataEnd === -1) return false;
        i = cdataEnd + 3;
        continue;
      }
      i = lt + 2;
      continue;
    }
    if (next === 0x3f /* ? */) {
      const piEnd = xml.indexOf('?>', lt + 2);
      if (piEnd === -1) return false;
      i = piEnd + 2;
      continue;
    }
    if (next === 0x2f /* / */) {
      const closeStart = lt + 2;
      const closeEnd = closeStart + targetTag.length;
      if (closeEnd < len && matchesIgnoreCase(xml, closeStart, targetTag)) {
        let k = closeEnd;
        while (k < len && isXmlWhitespace(xml, k)) {
          k += 1;
        }
        if (k >= len) return false;
        if (xml.charCodeAt(k) === 0x3e /* > */) {
          return true;
        }
        i = k;
        continue;
      }
      i = closeStart;
      continue;
    }
    i = lt + 1;
  }

  return false;
}

export function extractFirstImgSrc(html: string, baseUrl?: string): string {
  if (html.length < 10 || html.indexOf('<') === -1) return '';

  const cleaned =
    html.indexOf('<!') === -1
      ? html
      : stripHtmlComments(stripDoctypeDeclarations(html));

  let foundSrc = '';
  scanNamedOpeningTags(cleaned, 'img', (attrSource) => {
    if (!attrSource) return;
    const attrs = parseOpeningTagAttributes(attrSource, {
      acceptValue: (name, value) =>
        name !== 'src' ||
        (isUsableImageSrc(value) &&
          (!baseUrl || Boolean(safeHttpUrl(value, baseUrl)))),
    });
    if (attrs.src) {
      foundSrc = attrs.src.trim();
      return false;
    }
  });

  return foundSrc;
}

const ENTITY_ONLY_VOID_TAGS = new Set(['br', 'hr', 'img', 'wbr']);

const ENTITY_ONLY_HTML_CONTAINER_TAGS = new Set([
  'a',
  'abbr',
  'b',
  'bdi',
  'bdo',
  'blockquote',
  'cite',
  'code',
  'del',
  'dfn',
  'div',
  'em',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'i',
  'ins',
  'kbd',
  'mark',
  'p',
  'q',
  's',
  'samp',
  'script',
  'small',
  'span',
  'strong',
  'style',
  'sub',
  'sup',
  'time',
  'u',
  'var',
]);

const ENTITY_ONLY_SAFE_CONTAINER_TAGS = new Set([
  'a',
  'abbr',
  'article',
  'b',
  'bdi',
  'bdo',
  'blockquote',
  'cite',
  'code',
  'del',
  'dfn',
  'div',
  'em',
  'figure',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'i',
  'ins',
  'kbd',
  'li',
  'mark',
  'ol',
  'p',
  'pre',
  'q',
  's',
  'samp',
  'section',
  'small',
  'span',
  'strong',
  'sub',
  'sup',
  'table',
  'time',
  'u',
  'ul',
  'var',
]);

const MAX_ENTITY_ONLY_TAG_NAME_LENGTH = 10;

function hasEntityDecodedHtmlTag(
  decoded: string,
  containerTags: ReadonlySet<string>,
  allowComments: boolean,
): boolean {
  const len = decoded.length;
  let openTags: Set<string> | undefined;
  let pendingOpenTags: Set<string> | undefined;
  let pendingTagEnd = -1;
  let checkedUnclosedComment = false;
  let nextGt = -1;
  let cursor = 0;

  while (cursor < len) {
    const lt = decoded.indexOf('<', cursor);
    if (lt === -1 || lt + 3 >= len) return false;

    if (pendingTagEnd !== -1 && lt > pendingTagEnd) {
      if (pendingOpenTags) {
        openTags ??= new Set();
        for (const pendingTag of pendingOpenTags) {
          openTags.add(pendingTag);
        }
        pendingOpenTags.clear();
      }
      pendingTagEnd = -1;
    }

    if (decoded.startsWith('<!--', lt)) {
      if (allowComments && !checkedUnclosedComment) {
        if (decoded.indexOf('-->', lt + 4) !== -1) {
          return true;
        }
        checkedUnclosedComment = true;
      }
      cursor = lt + 4;
      continue;
    }

    const isClosing = decoded.charCodeAt(lt + 1) === 0x2f; /* / */
    const nameStart = isClosing ? lt + 2 : lt + 1;
    const firstCode = decoded.charCodeAt(nameStart);
    const isFirstAlpha =
      (firstCode >= 0x41 && firstCode <= 0x5a) ||
      (firstCode >= 0x61 && firstCode <= 0x7a);
    if (!isFirstAlpha) {
      cursor = lt + 1;
      continue;
    }

    let nameEnd = nameStart + 1;
    while (nameEnd < len && isAsciiWordChar(decoded.charCodeAt(nameEnd))) {
      nameEnd += 1;
    }
    if (nameEnd >= len) return false;

    if (nextGt < nameEnd) {
      nextGt = decoded.indexOf('>', nameEnd);
      if (nextGt === -1) return false;
    }

    let nextCursor = nameEnd;
    if (nameEnd - nameStart <= MAX_ENTITY_ONLY_TAG_NAME_LENGTH) {
      const tagName = decoded.slice(nameStart, nameEnd).toLowerCase();
      if (ENTITY_ONLY_VOID_TAGS.has(tagName)) {
        return true;
      }

      if (isClosing) {
        if (openTags?.has(tagName)) {
          let ws = nameEnd;
          while (ws < nextGt && isXmlWhitespace(decoded, ws)) {
            ws += 1;
          }
          if (ws === nextGt) {
            return true;
          }
          nextCursor = ws;
        }
      } else if (containerTags.has(tagName)) {
        if (nextGt === nameEnd) {
          openTags ??= new Set();
          openTags.add(tagName);
          cursor = nextGt + 1;
          continue;
        }
        if (!openTags?.has(tagName)) {
          pendingOpenTags ??= new Set();
          pendingOpenTags.add(tagName);
          pendingTagEnd = nextGt;
        }
      }
    }

    cursor = nextCursor;
  }

  return false;
}

function parseAtom(
  xml: string,
  baseUrl: string,
  atomRoot: { rootStart: number; tagName: string } | null = readAtomRootTag(
    xml,
  ),
) {
  if (!atomRoot) return null;

  if (!hasClosedRootElement(xml, atomRoot.rootStart, atomRoot.tagName)) {
    throw new Error('Truncated Atom feed: missing closing </feed> tag');
  }

  const root = new DOMParser().parseFromString(xml, 'text/xml')
    .documentElement as unknown as Element | null;
  if (root?.localName.split(':').at(-1)?.toLowerCase() !== 'feed') return null;

  const getAttr = (element: Element, name: string): string | undefined => {
    const target = name.toLowerCase();
    for (const attribute of Array.from(element.attributes)) {
      if (attribute.name.toLowerCase() === target) {
        return attribute.value;
      }
    }
    return undefined;
  };
  const isMediaElement = (element: Element) =>
    element.prefix === 'media' ||
    element.tagName.toLowerCase().startsWith('media:') ||
    element.namespaceURI === 'http://search.yahoo.com/mrss/';
  type ElementIndex = {
    atom: Map<string, Element[]>;
    media: Map<string, Element[]>;
  };
  const emptyElements: readonly Element[] = [];
  const indexChildren = (node: Element): ElementIndex => {
    const atom = new Map<string, Element[]>();
    const media = new Map<string, Element[]>();
    for (
      let child = node.firstElementChild;
      child;
      child = child.nextElementSibling
    ) {
      const key = child.localName.split(':').at(-1);
      if (!key) continue;
      const bucket = isMediaElement(child) ? media : atom;
      const existing = bucket.get(key);
      if (existing) {
        existing.push(child);
      } else {
        bucket.set(key, [child]);
      }
    }
    return { atom, media };
  };
  const atomChildren = (
    index: ElementIndex,
    name: string,
  ): readonly Element[] => index.atom.get(name) ?? emptyElements;
  const mediaChildren = (
    index: ElementIndex,
    name: string,
  ): readonly Element[] => index.media.get(name) ?? emptyElements;
  const getOwnDeclaredXmlLang = (element: Element): string | undefined => {
    const rawLang = getAttr(element, 'xml:lang');
    return rawLang !== undefined
      ? (normalizeBcp47Tag(rawLang) ?? undefined)
      : undefined;
  };
  const resolveDeclaredXmlBase = (
    element: Element,
    fallbackBase: string,
  ): string | undefined => {
    let resolved = fallbackBase;
    let hasDeclaredBase = false;
    const chain: Element[] = [];
    for (
      let ancestor: Element | null = element;
      ancestor;
      ancestor = ancestor.parentElement
    ) {
      chain.unshift(ancestor);
    }
    for (const ancestor of chain) {
      const declared = getAttr(ancestor, 'xml:base');
      if (declared) {
        const next = safeHttpUrl(declared, resolved);
        if (next) {
          resolved = next;
          hasDeclaredBase = true;
        }
      }
    }
    return hasDeclaredBase ? resolved : undefined;
  };
  const escapeTextForHtml = (value: string) =>
    value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const htmlVoidTags = new Set([
    'area',
    'base',
    'br',
    'col',
    'embed',
    'hr',
    'img',
    'input',
    'link',
    'meta',
    'param',
    'source',
    'track',
    'wbr',
  ]);
  const normalizeAtomType = (element: Element): string =>
    (getAttr(element, 'type') || '').split(';')[0].trim().toLowerCase();
  const unwrapAtomXhtmlContainer = (element: Element): Element => {
    let onlyElementChild: Element | null = null;
    for (let child = element.firstChild; child; child = child.nextSibling) {
      if (child.nodeType === 1) {
        if (onlyElementChild) return element;
        onlyElementChild = child as Element;
      } else if (
        (child.nodeType === 3 || child.nodeType === 4) &&
        child.textContent?.trim()
      ) {
        return element;
      }
    }
    if (
      !onlyElementChild ||
      onlyElementChild.localName.split(':').at(-1)?.toLowerCase() !== 'div'
    ) {
      return element;
    }
    return onlyElementChild;
  };
  const serializeXhtmlChildren = (container: Element): string => {
    const parts: string[] = [];
    for (let child = container.firstChild; child; child = child.nextSibling) {
      if (child.nodeType === 3 || child.nodeType === 4) {
        parts.push(escapeTextForHtml(child.textContent || ''));
        continue;
      }
      if (child.nodeType !== 1) continue;
      const childEl = child as Element;
      const rawTag = childEl.localName || childEl.tagName;
      const tag = rawTag.split(':').at(-1)!.toLowerCase();
      const attrs: string[] = [];
      for (const attr of Array.from(childEl.attributes)) {
        const lowerName = attr.name.toLowerCase();
        if (lowerName === 'xmlns' || lowerName.startsWith('xmlns:')) continue;
        attrs.push(`${attr.name}="${escapeHtmlAttribute(attr.value)}"`);
      }
      const attrSuffix = attrs.length > 0 ? ` ${attrs.join(' ')}` : '';
      if (htmlVoidTags.has(tag)) {
        parts.push(`<${tag}${attrSuffix} />`);
      } else {
        parts.push(
          `<${tag}${attrSuffix}>${serializeXhtmlChildren(childEl)}</${tag}>`,
        );
      }
    }
    return parts.join('');
  };
  const text = (index: ElementIndex, name: string) =>
    index.atom.get(name)?.[0]?.textContent?.trim();
  const firstAuthorName = (authors: readonly Element[]) => {
    for (const author of authors) {
      const name = text(indexChildren(author), 'name');
      if (name) return name.slice(0, MAX_AUTHOR_LENGTH);
    }
    return undefined;
  };
  const isEntityOnlyHtml = (value: string) => {
    if (/<(?:!--|\/?[a-zA-Z!])/.test(value)) return false;
    if (!/&(?:lt|gt|#0*6[02]|#x0*3[ce]);/i.test(value)) return false;
    const decoded = decodeHtmlEntities(value);
    return (
      decoded !== value &&
      hasEntityDecodedHtmlTag(decoded, ENTITY_ONLY_HTML_CONTAINER_TAGS, true)
    );
  };
  const atomPlainText = (index: ElementIndex, name: string) => {
    const element = index.atom.get(name)?.[0];
    if (!element) return undefined;
    const type = normalizeAtomType(element);
    if (type === 'xhtml' || type === 'application/xhtml+xml') {
      const container = unwrapAtomXhtmlContainer(element);
      return stripHtml(serializeXhtmlChildren(container).trim()) || undefined;
    }
    const content = element.textContent?.trim() || '';
    if (!content) return undefined;
    if (type === 'html' || type === 'text/html') {
      const htmlContent = isEntityOnlyHtml(content)
        ? decodeHtmlEntities(content)
        : content;
      return stripHtml(htmlContent) || undefined;
    }
    if (!type && isEntityOnlyHtml(content)) {
      return stripHtml(decodeHtmlEntities(content)) || undefined;
    }
    return content;
  };
  const isEntityOnlySafeHtml = (value: string) => {
    if (/<(?:!--|\/?[a-zA-Z!])/.test(value)) return false;
    if (!/&(?:lt|gt|#0*6[02]|#x0*3[ce]);/i.test(value)) return false;
    const decoded = decodeHtmlEntities(value);
    return (
      decoded !== value &&
      hasEntityDecodedHtmlTag(decoded, ENTITY_ONLY_SAFE_CONTAINER_TAGS, false)
    );
  };
  const atomText = (
    index: ElementIndex,
    name: string,
  ): { value?: string; base?: string } => {
    const element = index.atom.get(name)?.[0];
    if (!element) return {};
    const type = normalizeAtomType(element);
    if (type === 'xhtml' || type === 'application/xhtml+xml') {
      const container = unwrapAtomXhtmlContainer(element);
      const declaredBase = resolveDeclaredXmlBase(container, baseUrl);
      return {
        value: serializeXhtmlChildren(container).trim(),
        base: declaredBase,
      };
    }
    const declaredBase = resolveDeclaredXmlBase(element, baseUrl);
    const content = element.textContent?.trim() || '';
    return {
      value:
        type === 'html' || type === 'text/html'
          ? isEntityOnlySafeHtml(content)
            ? decodeHtmlEntities(content)
            : content
          : escapeTextForHtml(content),
      base: declaredBase,
    };
  };
  const findRelationLink = (
    index: ElementIndex,
    shortRel: string,
    ianaRel: string,
    allowOmittedRel = false,
  ) => {
    let fallbackHref = '';
    for (const element of atomChildren(index, 'link')) {
      const relation = getAttr(element, 'rel')?.trim().toLowerCase();
      if (
        relation !== shortRel &&
        relation !== ianaRel &&
        !(allowOmittedRel && !relation)
      ) {
        continue;
      }
      const mimeType = normalizeAtomType(element);
      if (mimeType && DISCOVERY_LINK_MIME_TYPES.has(mimeType)) {
        continue;
      }
      const resolvedBase = resolveDeclaredXmlBase(element, baseUrl) || baseUrl;
      const href = safeHttpUrl(getAttr(element, 'href'), resolvedBase);
      if (!href) continue;
      if (
        !mimeType ||
        mimeType === 'text/html' ||
        mimeType === 'application/xhtml+xml'
      ) {
        return href;
      }
      if (!fallbackHref) {
        fallbackHref = href;
      }
    }
    return fallbackHref;
  };
  const link = (index: ElementIndex) =>
    findRelationLink(
      index,
      'alternate',
      'http://www.iana.org/assignments/relation/alternate',
      true,
    );
  const repliesLink = (index: ElementIndex) =>
    findRelationLink(
      index,
      'replies',
      'http://www.iana.org/assignments/relation/replies',
    );
  const relatedLink = (index: ElementIndex) =>
    findRelationLink(
      index,
      'related',
      'http://www.iana.org/assignments/relation/related',
    );
  const selfLink = (index: ElementIndex) => {
    for (const element of atomChildren(index, 'link')) {
      const relation = getAttr(element, 'rel')?.trim().toLowerCase();
      if (
        relation !== 'self' &&
        relation !== 'http://www.iana.org/assignments/relation/self'
      ) {
        continue;
      }
      const resolvedBase = resolveDeclaredXmlBase(element, baseUrl) || baseUrl;
      const href = safeHttpUrl(getAttr(element, 'href'), resolvedBase);
      if (href) return href;
    }
    return '';
  };
  const nextPageLink = (index: ElementIndex) => {
    let prevArchiveHref = '';
    for (const element of atomChildren(index, 'link')) {
      const relation = getAttr(element, 'rel')?.trim().toLowerCase();
      if (
        relation !== 'next' &&
        relation !== 'http://www.iana.org/assignments/relation/next' &&
        relation !== 'prev-archive' &&
        relation !== 'http://www.iana.org/assignments/relation/prev-archive'
      ) {
        continue;
      }
      const resolvedBase = resolveDeclaredXmlBase(element, baseUrl) || baseUrl;
      const href = safeHttpUrl(getAttr(element, 'href'), resolvedBase);
      if (!href) continue;
      if (
        relation === 'next' ||
        relation === 'http://www.iana.org/assignments/relation/next'
      ) {
        return href;
      }
      if (!prevArchiveHref) {
        prevArchiveHref = href;
      }
    }
    return prevArchiveHref;
  };
  const enclosureLinks = (index: ElementIndex) =>
    atomChildren(index, 'link').flatMap((element) => {
      const relation = getAttr(element, 'rel')?.trim().toLowerCase();
      if (
        relation !== 'enclosure' &&
        relation !== 'http://www.iana.org/assignments/relation/enclosure'
      ) {
        return [];
      }
      const href = getAttr(element, 'href')?.trim() || '';
      if (!href) return [];
      return [
        {
          url: href,
          type: getAttr(element, 'type')?.trim() || '',
          length: getAttr(element, 'length')?.trim() || '',
          baseUrl: resolveDeclaredXmlBase(element, baseUrl),
        },
      ];
    });
  const feedIndex = indexChildren(root);
  const feedDeclaredBase = resolveDeclaredXmlBase(root, baseUrl) || baseUrl;
  const feedAuthor = firstAuthorName(atomChildren(feedIndex, 'author'));
  const feedImageRaw = text(feedIndex, 'logo') || text(feedIndex, 'icon');
  const feedLanguage = getOwnDeclaredXmlLang(root);
  const feedLink = link(feedIndex);
  const feedSelfUrl = selfLink(feedIndex) || undefined;
  const feedNextPageUrl = nextPageLink(feedIndex) || undefined;
  const feedHost =
    normalizeFeedHost(feedLink) ||
    normalizeFeedHost(feedSelfUrl) ||
    normalizeFeedHost(baseUrl);
  return {
    title: atomPlainText(feedIndex, 'title'),
    description: atomPlainText(feedIndex, 'subtitle'),
    link: feedLink,
    selfUrl: feedSelfUrl,
    nextPageUrl: feedNextPageUrl,
    language: feedLanguage,
    image: {
      url: safeHttpUrl(feedImageRaw, feedDeclaredBase) || feedImageRaw,
    },
    items: atomChildren(feedIndex, 'entry').map(
      (entry): Record<string, unknown> => {
        const entryIndex = indexChildren(entry);
        const summary = atomText(entryIndex, 'summary');
        const content = atomText(entryIndex, 'content');
        const mediaScopeIndices = [
          entryIndex,
          ...mediaChildren(entryIndex, 'group').map(indexChildren),
        ];
        const mediaContent = mediaScopeIndices.flatMap((scopeIndex) =>
          mediaChildren(scopeIndex, 'content').map((el) => ({
            $: {
              url: getAttr(el, 'url') || '',
              medium: getAttr(el, 'medium') || '',
              type: getAttr(el, 'type') || '',
              fileSize: getAttr(el, 'fileSize') || '',
            },
            baseUrl: resolveDeclaredXmlBase(el, baseUrl),
          })),
        );
        const mediaThumbnail = mediaScopeIndices.flatMap((scopeIndex) =>
          mediaChildren(scopeIndex, 'thumbnail').map((el) => ({
            $: { url: getAttr(el, 'url') || '' },
            baseUrl: resolveDeclaredXmlBase(el, baseUrl),
          })),
        );
        let mediaDescriptionEl: Element | undefined;
        for (const scopeIndex of mediaScopeIndices) {
          mediaDescriptionEl = mediaChildren(scopeIndex, 'description').find(
            (el) => Boolean(el.textContent?.trim()),
          );
          if (mediaDescriptionEl) break;
        }
        const summaryValue =
          summary.value ||
          (mediaDescriptionEl
            ? escapeTextForHtml(mediaDescriptionEl.textContent!.trim())
            : undefined);
        const summaryBase =
          summary.base ||
          (mediaDescriptionEl
            ? resolveDeclaredXmlBase(mediaDescriptionEl, baseUrl)
            : undefined);
        const entryDeclaredBase = resolveDeclaredXmlBase(entry, baseUrl);
        const entryId = text(entryIndex, 'id');
        const entryLink = link(entryIndex);
        const redditFooterLinks = extractRedditAtomFooterLinks({
          rawHtml: content.value || summaryValue,
          entryUrl: entryLink,
          entryId,
          baseUrl:
            (content.value ? content.base : summaryBase) ||
            entryDeclaredBase ||
            entryLink ||
            baseUrl,
        });
        const isRedditEntry = Boolean(
          (entryLink && isRedditUrl(entryLink)) ||
          (baseUrl && isRedditUrl(baseUrl)),
        );
        let resolvedLink = entryLink;
        let resolvedExternalUrl = redditFooterLinks.externalUrl;
        if (!isRedditEntry && !resolvedExternalUrl) {
          const relatedHref = relatedLink(entryIndex);
          if (relatedHref) {
            if (!entryLink) {
              resolvedExternalUrl = relatedHref;
            } else if (!areEquivalentTargetUrls(entryLink, relatedHref)) {
              const entryHost = normalizeFeedHost(entryLink);
              const relatedHost = normalizeFeedHost(relatedHref);
              if (
                feedHost &&
                relatedHost === feedHost &&
                entryHost !== feedHost
              ) {
                resolvedLink = relatedHref;
                resolvedExternalUrl = entryLink;
              } else {
                resolvedExternalUrl = relatedHref;
              }
            }
          }
        }
        const entryCommentsUrl =
          repliesLink(entryIndex) || redditFooterLinks.commentsUrl;
        return {
          id: entryId,
          title: atomPlainText(entryIndex, 'title'),
          link: resolvedLink,
          externalUrl: resolvedExternalUrl,
          commentsUrl: entryCommentsUrl,
          language: getOwnDeclaredXmlLang(entry),
          baseUrl: entryDeclaredBase,
          author:
            firstAuthorName(atomChildren(entryIndex, 'author')) ?? feedAuthor,
          summary: summaryValue,
          summaryBase,
          content: content.value,
          contentBase: content.base,
          enclosures: enclosureLinks(entryIndex),
          mediaContent,
          mediaThumbnail,
          categories: atomChildren(entryIndex, 'category').map((category) =>
            getAttr(category, 'term'),
          ),
          pubDate: [
            text(entryIndex, 'published'),
            text(entryIndex, 'updated'),
          ].find((value) => value && Number.isFinite(Date.parse(value))),
        };
      },
    ),
  };
}

export function parseJsonFeed(source: string, baseUrl?: string) {
  const feed = JSON.parse(source) as Record<string, unknown>;
  if (
    !feed ||
    typeof feed.version !== 'string' ||
    !/^https:\/\/jsonfeed\.org\/version\/1(?:\.1)?$/.test(feed.version) ||
    !Array.isArray(feed.items)
  )
    throw new Error('The URL did not return a valid JSON Feed');

  const htmlText = (value: unknown) =>
    coerceText(value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  const rawNextUrl = coerceText(feed.next_url).trim();
  const nextPageUrl = rawNextUrl
    ? baseUrl
      ? safeHttpUrl(rawNextUrl, baseUrl) || undefined
      : rawNextUrl
    : undefined;
  return {
    title: coerceText(feed.title),
    description: coerceText(feed.description),
    link: coerceText(feed.home_page_url),
    selfUrl: coerceText(feed.feed_url) || undefined,
    nextPageUrl,
    language: normalizeBcp47Tag(coerceText(feed.language)) ?? undefined,
    image: { url: coerceText(feed.icon) || coerceText(feed.favicon) },
    items: feed.items.flatMap((entry: unknown) => {
      if (!entry || typeof entry !== 'object') return [];
      const item = entry as Record<string, unknown>;
      const author = (
        Array.isArray(item.authors) ? item.authors[0] : item.author
      ) as { name?: unknown } | undefined;
      const authorName =
        coerceText(author?.name).slice(0, MAX_AUTHOR_LENGTH) || undefined;
      const date = [item.date_published, item.date_modified].find(
        (value) =>
          typeof value === 'string' && Number.isFinite(Date.parse(value)),
      );
      const summaryRaw = coerceText(item.summary);
      const contentTextRaw = coerceText(item.content_text);
      const contentHtmlRaw = coerceText(item.content_html);
      const explicitSummary = summaryRaw ? htmlText(summaryRaw) : '';
      const derivedSummary = explicitSummary
        ? explicitSummary
        : contentTextRaw
          ? htmlText(contentTextRaw)
          : contentHtmlRaw || '';
      const attachments = Array.isArray(item.attachments)
        ? item.attachments.flatMap((attachment: unknown) => {
            if (!attachment || typeof attachment !== 'object') return [];
            const record = attachment as Record<string, unknown>;
            const url = coerceText(record.url);
            if (!url) return [];
            return [
              {
                url,
                type: coerceText(record.mime_type),
                size_in_bytes: record.size_in_bytes,
                duration_in_seconds: record.duration_in_seconds,
              },
            ];
          })
        : [];
      return [
        {
          guid: item.id,
          link: item.url || item.external_url,
          externalUrl: item.external_url,
          title: item.title,
          author: authorName,
          summary: derivedSummary,
          explicitSummary,
          content: contentHtmlRaw || htmlText(contentTextRaw),
          language: normalizeBcp47Tag(coerceText(item.language)) ?? undefined,
          enclosures: attachments,
          mediaContent:
            item.image || item.banner_image
              ? { url: item.image || item.banner_image, medium: 'image' }
              : undefined,
          categories: item.tags,
          pubDate: date,
        },
      ];
    }),
  };
}

const MAX_DISCOVERY_CANDIDATES = 12;
const MAX_CONCURRENT_DISCOVERY_FETCHES = 4;
const SUBPATH_FALLBACK_PATH_COUNT = 4;

export const STANDARD_FALLBACK_FEED_PATHS = [
  '/feed',
  '/rss.xml',
  '/atom.xml',
  '/feed.xml',
  '/index.xml',
  '/rss',
  '/feed.json',
] as const;

const DISCOVERY_LINK_MIME_TYPES = new Set([
  'application/rss+xml',
  'application/atom+xml',
  'application/feed+json',
  'application/json',
  'application/rdf+xml',
  'application/xml',
  'text/xml',
]);

const BLOGROLL_LINK_MIME_TYPES = new Set([
  'text/x-opml',
  'text/x-opml+xml',
  'application/opml+xml',
  'application/xml',
  'text/xml',
]);

const EXPLICIT_OPML_MIME_TYPES = new Set([
  'text/x-opml',
  'text/x-opml+xml',
  'application/opml+xml',
]);

type DiscoveryCandidate = {
  url: string;
  linkTitle?: string;
  mimeType: string;
};

export function isDiscoveryBlogrollLink(
  relTokens: readonly string[],
  mimeType: string,
): boolean {
  if (
    relTokens.includes('blogroll') &&
    (mimeType === '' || BLOGROLL_LINK_MIME_TYPES.has(mimeType))
  ) {
    return true;
  }
  if (EXPLICIT_OPML_MIME_TYPES.has(mimeType)) {
    return true;
  }
  return false;
}

export function extractBlogrollCandidatesFromHtml(
  html: string,
  baseUrl: string,
): { candidates: string[]; blockedPrivateOrInvalid: boolean } {
  const document = new DOMParser().parseFromString(
    html,
    'text/html',
  ) as unknown as Document;
  const base =
    safeHttpUrl(
      document.querySelector('head base[href]')?.getAttribute('href'),
      baseUrl,
    ) || baseUrl;
  const seen = new Set<string>();
  const candidates: string[] = [];
  let blockedPrivateOrInvalid = false;

  for (const link of document.querySelectorAll('link')) {
    const attrs = Object.fromEntries(
      Array.from(link.attributes, ({ name, value }) => [
        name.toLowerCase(),
        value,
      ]),
    );
    const rel = (attrs.rel || '').toLowerCase().split(/\s+/).filter(Boolean);
    const type = (attrs.type || '').toLowerCase().split(';')[0].trim();
    if (!isDiscoveryBlogrollLink(rel, type)) continue;
    const rawHref = attrs.href?.trim() || '';
    if (!rawHref) continue;
    const normalized = normalizePublicBlogrollUrl(rawHref, base);
    if (!normalized) {
      blockedPrivateOrInvalid = true;
      continue;
    }
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    candidates.push(normalized);
  }

  return { candidates, blockedPrivateOrInvalid };
}

export function extractBlogrollCandidatesFromLinkHeader(
  linkHeader: string | null,
  baseUrl: string,
): { candidates: string[]; blockedPrivateOrInvalid: boolean } {
  if (!linkHeader || !linkHeader.trim()) {
    return { candidates: [], blockedPrivateOrInvalid: false };
  }
  const seen = new Set<string>();
  const candidates: string[] = [];
  let blockedPrivateOrInvalid = false;

  for (const rawEntry of splitLinkHeaderEntries(linkHeader)) {
    const entry = rawEntry.trim();
    if (!entry.startsWith('<')) continue;
    const gtIndex = entry.indexOf('>', 1);
    if (gtIndex <= 1) continue;

    const rawUri = entry.slice(1, gtIndex).trim();
    if (!rawUri || /[\s<>]/.test(rawUri)) continue;

    const params = parseLinkHeaderParameters(entry.slice(gtIndex + 1));
    const rel = (params.rel || '').toLowerCase().split(/\s+/).filter(Boolean);
    const type = (params.type || '').toLowerCase().split(';')[0].trim();
    if (!isDiscoveryBlogrollLink(rel, type)) continue;

    const normalized = normalizePublicBlogrollUrl(rawUri, baseUrl);
    if (!normalized) {
      blockedPrivateOrInvalid = true;
      continue;
    }
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    candidates.push(normalized);
  }

  return { candidates, blockedPrivateOrInvalid };
}

const IANA_NEXT_REL = 'http://www.iana.org/assignments/relation/next';
const IANA_PREV_ARCHIVE_REL =
  'http://www.iana.org/assignments/relation/prev-archive';

export function extractPaginationUrlFromLinkHeader(
  linkHeader: string | null,
  baseUrl: string,
): string | undefined {
  if (!linkHeader || !linkHeader.trim()) {
    return undefined;
  }
  let prevArchiveUrl: string | undefined;

  for (const rawEntry of splitLinkHeaderEntries(linkHeader)) {
    const entry = rawEntry.trim();
    if (!entry.startsWith('<')) continue;
    const gtIndex = entry.indexOf('>', 1);
    if (gtIndex <= 1) continue;

    const rawUri = entry.slice(1, gtIndex).trim();
    if (!rawUri || /[\s<>]/.test(rawUri)) continue;

    const params = parseLinkHeaderParameters(entry.slice(gtIndex + 1));
    const relTokens = (params.rel || '')
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);
    const isNext =
      relTokens.includes('next') || relTokens.includes(IANA_NEXT_REL);
    const isPrevArchive =
      relTokens.includes('prev-archive') ||
      relTokens.includes(IANA_PREV_ARCHIVE_REL);
    if (!isNext && !isPrevArchive) continue;

    const resolved = safeHttpUrl(rawUri, baseUrl);
    if (!resolved) continue;
    if (isNext) return resolved;
    if (!prevArchiveUrl) {
      prevArchiveUrl = resolved;
    }
  }

  return prevArchiveUrl;
}

export function extractRssSourceBlogrollUrl(
  xml: string,
  baseUrl: string,
): { url?: string; blockedPrivateOrInvalid: boolean } {
  // Inspect only channel/feed header before the first <item> or <entry>
  const firstEntryIdx = xml.search(/<(?:item|entry)(?:[\s>]|$)/i);
  const headerXml = firstEntryIdx === -1 ? xml : xml.slice(0, firstEntryIdx);
  const match = /<source:blogroll\b[^>]*>([\s\S]*?)<\/source:blogroll>/i.exec(
    headerXml,
  );
  if (!match) return { blockedPrivateOrInvalid: false };

  const rawValue = decodeHtmlEntities(
    match[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1'),
  ).trim();
  if (!rawValue) return { blockedPrivateOrInvalid: false };

  const normalized = normalizePublicBlogrollUrl(rawValue, baseUrl);
  if (!normalized) {
    return { blockedPrivateOrInvalid: true };
  }
  return { url: normalized, blockedPrivateOrInvalid: false };
}

function isDiscoveryFeedLink(
  relTokens: readonly string[],
  mimeType: string,
): boolean {
  if (
    relTokens.includes('alternate') &&
    DISCOVERY_LINK_MIME_TYPES.has(mimeType)
  ) {
    return true;
  }
  if (
    relTokens.includes('feed') &&
    (mimeType === '' || DISCOVERY_LINK_MIME_TYPES.has(mimeType))
  ) {
    return true;
  }
  return false;
}

function splitLinkHeaderEntries(header: string): string[] {
  const entries: string[] = [];
  let start = 0;
  let inAngleBrackets = false;
  let inQuotes = false;
  let escaped = false;

  for (let i = 0; i < header.length; i += 1) {
    const ch = header[i];
    if (inQuotes) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inQuotes = false;
      }
      continue;
    }
    if (inAngleBrackets) {
      if (ch === '>') {
        inAngleBrackets = false;
      } else if (ch === '<') {
        entries.push(header.slice(start, i));
        start = i;
      }
      continue;
    }
    if (ch === '<') {
      inAngleBrackets = true;
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      entries.push(header.slice(start, i));
      start = i + 1;
    }
  }
  entries.push(header.slice(start));
  return entries;
}

function parseLinkHeaderParameters(rawParams: string): Record<string, string> {
  const segments: string[] = [];
  let start = 0;
  let inQuotes = false;
  let escaped = false;

  for (let i = 0; i < rawParams.length; i += 1) {
    const ch = rawParams[i];
    if (inQuotes) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inQuotes = false;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ';') {
      segments.push(rawParams.slice(start, i));
      start = i + 1;
    }
  }
  segments.push(rawParams.slice(start));

  const params: Record<string, string> = {};
  for (const segment of segments) {
    const trimmed = segment.trim();
    if (!trimmed) continue;
    const eqIndex = trimmed.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = trimmed.slice(0, eqIndex).trim().toLowerCase();
    if (!key || Object.prototype.hasOwnProperty.call(params, key)) continue;
    let value = trimmed.slice(eqIndex + 1).trim();
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
      value = value.slice(1, -1).replace(/\\(.)/g, '$1');
    }
    params[key] = value;
  }
  return params;
}

function parseLinkHeaderDiscoveryCandidates(
  linkHeader: string | null,
  baseUrl: string,
  options: {
    seenNormalizedUrls?: Set<string>;
    maxCandidates?: number;
  } = {},
): {
  candidates: DiscoveryCandidate[];
  sawAdvertisedLink: boolean;
  blogrollUrl?: string;
} {
  const maxCandidates = options.maxCandidates ?? MAX_DISCOVERY_CANDIDATES;
  if (!linkHeader || !linkHeader.trim()) {
    return { candidates: [], sawAdvertisedLink: false };
  }

  const seenNormalizedUrls = options.seenNormalizedUrls ?? new Set<string>();
  const candidates: DiscoveryCandidate[] = [];
  let sawAdvertisedLink = false;
  let blogrollUrl: string | undefined;

  for (const rawEntry of splitLinkHeaderEntries(linkHeader)) {
    const entry = rawEntry.trim();
    if (!entry.startsWith('<')) continue;
    const gtIndex = entry.indexOf('>', 1);
    if (gtIndex <= 1) continue;

    const rawUri = entry.slice(1, gtIndex).trim();
    if (!rawUri || /[\s<>]/.test(rawUri)) continue;

    const params = parseLinkHeaderParameters(entry.slice(gtIndex + 1));
    const rel = (params.rel || '').toLowerCase().split(/\s+/).filter(Boolean);
    const type = (params.type || '').toLowerCase().split(';')[0].trim();

    if (isDiscoveryBlogrollLink(rel, type)) {
      if (!blogrollUrl) {
        blogrollUrl = normalizePublicBlogrollUrl(rawUri, baseUrl);
      }
      continue;
    }

    if (maxCandidates <= 0 || candidates.length >= maxCandidates) continue;
    if (!isDiscoveryFeedLink(rel, type)) continue;

    const candidate = safeHttpUrl(rawUri, baseUrl);
    if (!candidate) continue;
    if (isIgnoredDiscoveryLink(type, candidate, rel)) continue;

    const normalizedCandidate = normalizeFeedSourceUrl(candidate);
    sawAdvertisedLink = true;
    try {
      validatePublicUrl(candidate);
    } catch {
      continue;
    }
    if (seenNormalizedUrls.has(normalizedCandidate)) continue;
    seenNormalizedUrls.add(normalizedCandidate);

    const linkTitle = params.title?.trim() || undefined;
    candidates.push({
      url: candidate,
      linkTitle,
      mimeType: type,
    });
  }

  return {
    candidates,
    sawAdvertisedLink,
    ...(blogrollUrl ? { blogrollUrl } : {}),
  };
}

function isIgnoredDiscoveryLink(
  mimeType: string,
  candidateUrl: string,
  relTokens: readonly string[],
): boolean {
  if (
    mimeType.includes('oembed') ||
    relTokens.includes('oembed') ||
    relTokens.includes('https://api.w.org/')
  ) {
    return true;
  }
  try {
    const parsed = new URL(candidateUrl);
    const lowerPath = parsed.pathname.toLowerCase();
    const lowerSearch = parsed.search.toLowerCase();
    if (
      lowerPath === '/wp-json' ||
      lowerPath.startsWith('/wp-json/') ||
      lowerPath.includes('/wp-json/') ||
      parsed.searchParams.has('rest_route')
    ) {
      return true;
    }
    if (
      lowerPath === '/oembed' ||
      lowerPath.startsWith('/oembed/') ||
      lowerPath.endsWith('/oembed') ||
      lowerPath.includes('/oembed/') ||
      lowerSearch.includes('oembed')
    ) {
      return true;
    }
    return false;
  } catch {
    return true;
  }
}

const EXPLICIT_FEED_ANCHOR_MIME_TYPES = new Set([
  'application/rss+xml',
  'application/atom+xml',
  'application/feed+json',
  'application/rdf+xml',
]);

const NON_FEED_ASSET_EXTENSION_RE =
  /\.(?:html?|pdf|png|jpe?g|gif|webp|avif|svg|ico|css|m?js|zip|gz|tar|bz2|xz|mp3|mp4|wav|ogg|webm|woff2?|ttf|eot|docx?|xlsx?|pptx?)$/i;

const IGNORED_FEED_XML_FILENAMES = new Set([
  'sitemap.xml',
  'sitemap_index.xml',
  'sitemap-index.xml',
  'opensearch.xml',
  'browserconfig.xml',
  'crossdomain.xml',
  'manifest.xml',
]);

const IGNORED_FEED_JSON_FILENAMES = new Set([
  'manifest.json',
  'package.json',
  'openapi.json',
  'swagger.json',
  'search.json',
  'config.json',
]);

const FEED_XML_FILENAMES = new Set([
  'feed.xml',
  'rss.xml',
  'rss2.xml',
  'atom.xml',
  'index.xml',
  'posts.xml',
  'blog.xml',
  'news.xml',
  'articles.xml',
  'updates.xml',
  'podcast.xml',
]);

const FEED_JSON_FILENAMES = new Set([
  'feed.json',
  'rss.json',
  'atom.json',
  'index.json',
]);

const FEED_QUERY_FORMAT_VALUES = new Set([
  'rss',
  'rss2',
  'atom',
  'feed',
  'jsonfeed',
  'rdf',
]);

const CONSERVATIVE_FEED_ANCHOR_TEXT_RE =
  /^(?:(?:subscribe(?:\s+(?:via|to|with))?\s+)?(?:rss(?:\s*2(?:\.0)?)?|atom(?:\s*1(?:\.0)?)?|json\s+feed|xml\s+feed|web\s+feed|news\s+feed|blog\s+feed|site\s+feed|posts?\s+feed|podcast\s+feed|syndication(?:\s+feed)?)(?:\s+feed)?|(?:rss|atom)\s*(?:\/|&|\+|or)\s*(?:rss|atom)(?:\s+feed)?|subscribe\s*\((?:rss|atom|json\s+feed)\))$/i;

const SHORT_FEED_SUFFIX_TEXT_RE = /\b(?:rss|atom|json)\s+feed$/i;

function inferFallbackFeedMimeType(urlOrPath: string): string {
  const lower = urlOrPath.toLowerCase();
  let pathPart = lower;
  try {
    pathPart = new URL(urlOrPath).pathname.toLowerCase();
  } catch {
    // Use raw path string when urlOrPath is a relative path.
  }
  if (pathPart.endsWith('.json')) {
    return 'application/feed+json';
  }
  if (pathPart.endsWith('.atom') || pathPart.endsWith('atom.xml')) {
    return 'application/atom+xml';
  }
  return 'application/rss+xml';
}

function isNonFeedAssetPath(parsed: URL): boolean {
  const lowerPath = parsed.pathname.toLowerCase();
  if (NON_FEED_ASSET_EXTENSION_RE.test(lowerPath)) {
    return true;
  }
  const segments = lowerPath.split('/').filter(Boolean);
  const lastSegment = segments[segments.length - 1] ?? '';
  if (
    IGNORED_FEED_XML_FILENAMES.has(lastSegment) ||
    IGNORED_FEED_JSON_FILENAMES.has(lastSegment) ||
    /^sitemap[^/]*\.xml$/i.test(lastSegment) ||
    /^opensearch[^/]*\.xml$/i.test(lastSegment)
  ) {
    return true;
  }
  return false;
}

function isFeedAnchorPath(parsed: URL): boolean {
  if (isNonFeedAssetPath(parsed)) {
    return false;
  }
  const lowerPath = parsed.pathname.toLowerCase();
  const segments = lowerPath.split('/').filter(Boolean);
  const lastSegment = segments[segments.length - 1] ?? '';

  if (
    lastSegment.endsWith('.rss') ||
    lastSegment.endsWith('.atom') ||
    lastSegment.endsWith('.rdf')
  ) {
    return true;
  }
  if (lastSegment.endsWith('.xml')) {
    if (FEED_XML_FILENAMES.has(lastSegment)) {
      return true;
    }
    const baseName = lastSegment.slice(0, -4);
    if (/(?:^|[-_.])(?:rss2?|atom|feed)(?:$|[-_.])/.test(baseName)) {
      return true;
    }
  }
  if (lastSegment.endsWith('.json')) {
    if (FEED_JSON_FILENAMES.has(lastSegment)) {
      return true;
    }
    const baseName = lastSegment.slice(0, -5);
    if (/(?:^|[-_.])(?:rss2?|atom|feed)(?:$|[-_.])/.test(baseName)) {
      return true;
    }
  }
  if (/^(?:feed|rss2?|atom)(?:\.php)?$/.test(lastSegment)) {
    return true;
  }
  if (
    segments.length >= 2 &&
    segments[segments.length - 2] === 'feed' &&
    /^(?:rss2?|atom|json|xml)$/.test(lastSegment)
  ) {
    return true;
  }
  if (
    segments.length >= 3 &&
    segments[segments.length - 3] === 'feeds' &&
    segments[segments.length - 2] === 'posts' &&
    lastSegment === 'default'
  ) {
    return true;
  }

  for (const [rawKey, rawValue] of parsed.searchParams.entries()) {
    const key = rawKey.toLowerCase();
    const value = rawValue.toLowerCase().trim();
    if (key === 'feed' && value !== '') {
      return true;
    }
    if (
      (key === 'format' || key === 'type' || key === 'alt') &&
      FEED_QUERY_FORMAT_VALUES.has(value)
    ) {
      return true;
    }
  }

  return false;
}

function isFeedAnchorText(rawText: string): boolean {
  const normalized = rawText.replace(/\s+/g, ' ').trim();
  if (!normalized || normalized.length > 48) {
    return false;
  }
  if (CONSERVATIVE_FEED_ANCHOR_TEXT_RE.test(normalized)) {
    return true;
  }
  if (normalized.length <= 40 && SHORT_FEED_SUFFIX_TEXT_RE.test(normalized)) {
    return true;
  }
  return false;
}

// linkedom nests unclosed anchors, so `textContent` on every anchor is quadratic. Feed labels are
// short, so read only the start of each one.
function readAnchorText(anchor: Element): string {
  let text = '';
  let node: Node | null = anchor.firstChild;
  for (
    let visited = 0;
    node && visited < 64 && text.length < 256;
    visited += 1
  ) {
    if (node.nodeType === 3) text += node.nodeValue ?? '';
    if (node.firstChild) {
      node = node.firstChild;
      continue;
    }
    while (node && node !== anchor && !node.nextSibling) node = node.parentNode;
    node = node && node !== anchor ? node.nextSibling : null;
  }
  return text.replace(/\s+/g, ' ').trim();
}

function extractAnchorDiscoveryCandidates(
  document: Document,
  base: string,
  options: {
    pageOrigin: string;
    normalizedFinalHref: string;
    normalizedInitialHref: string;
    seenNormalizedUrls: Set<string>;
    maxCandidates: number;
  },
): DiscoveryCandidate[] {
  const {
    pageOrigin,
    normalizedFinalHref,
    normalizedInitialHref,
    seenNormalizedUrls,
    maxCandidates,
  } = options;
  if (maxCandidates <= 0) {
    return [];
  }

  const matchedByNormalized = new Map<
    string,
    { tier: 1 | 2 | 3; isSameOrigin: boolean; candidate: DiscoveryCandidate }
  >();

  for (const anchor of document.querySelectorAll('a')) {
    const attrs = Object.fromEntries(
      Array.from(anchor.attributes, ({ name, value }) => [
        name.toLowerCase(),
        value,
      ]),
    );
    const rawHref = attrs.href?.trim() || '';
    if (!rawHref || rawHref.startsWith('#')) continue;

    const candidate = safeHttpUrl(rawHref, base);
    if (!candidate) continue;

    const rel = (attrs.rel || '').toLowerCase().split(/\s+/).filter(Boolean);
    const type = (attrs.type || '').toLowerCase().split(';')[0].trim();
    if (isDiscoveryBlogrollLink(rel, type)) continue;
    if (isIgnoredDiscoveryLink(type, candidate, rel)) continue;

    let parsedCandidate: URL;
    try {
      parsedCandidate = new URL(candidate);
    } catch {
      continue;
    }

    const anchorText = readAnchorText(anchor);
    const titleAttr = attrs.title?.trim() || '';
    const ariaLabel = attrs['aria-label']?.trim() || '';
    const labels = `${parsedCandidate.pathname} ${anchorText} ${titleAttr} ${ariaLabel}`;
    if (/\bcomments?\b/i.test(labels)) continue;

    let tier: 1 | 2 | 3 | null = null;
    if (
      EXPLICIT_FEED_ANCHOR_MIME_TYPES.has(type) ||
      isDiscoveryFeedLink(rel, type)
    ) {
      tier = 1;
    } else if (isFeedAnchorPath(parsedCandidate)) {
      tier = 2;
    } else if (
      !isNonFeedAssetPath(parsedCandidate) &&
      (isFeedAnchorText(anchorText) ||
        isFeedAnchorText(titleAttr) ||
        isFeedAnchorText(ariaLabel))
    ) {
      tier = 3;
    }

    if (tier === null) continue;

    const normalizedCandidate = normalizeFeedSourceUrl(candidate);
    if (
      normalizedCandidate === normalizedFinalHref ||
      normalizedCandidate === normalizedInitialHref ||
      seenNormalizedUrls.has(normalizedCandidate)
    ) {
      continue;
    }

    try {
      validatePublicUrl(candidate);
    } catch {
      continue;
    }

    const existing = matchedByNormalized.get(normalizedCandidate);
    if (existing && existing.tier <= tier) {
      continue;
    }

    const linkTitle = titleAttr || anchorText || ariaLabel || undefined;
    const mimeType = DISCOVERY_LINK_MIME_TYPES.has(type)
      ? type
      : inferFallbackFeedMimeType(candidate);
    matchedByNormalized.set(normalizedCandidate, {
      tier,
      isSameOrigin: parsedCandidate.origin === pageOrigin,
      candidate: {
        url: candidate,
        linkTitle,
        mimeType,
      },
    });
  }

  const orderedEntries: Array<[string, DiscoveryCandidate]> = [];
  for (const targetSameOrigin of [true, false] as const) {
    for (const targetTier of [1, 2, 3] as const) {
      for (const [normalizedUrl, entry] of matchedByNormalized.entries()) {
        if (
          entry.isSameOrigin === targetSameOrigin &&
          entry.tier === targetTier
        ) {
          orderedEntries.push([normalizedUrl, entry.candidate]);
        }
      }
    }
  }

  const result: DiscoveryCandidate[] = [];
  for (const [normalizedUrl, candidate] of orderedEntries) {
    if (result.length >= maxCandidates) break;
    seenNormalizedUrls.add(normalizedUrl);
    result.push(candidate);
  }
  return result;
}

function buildParentSubpathPrefixes(finalUrl: string): string[] {
  let parsed: URL;
  try {
    parsed = new URL(finalUrl);
  } catch {
    return [];
  }

  const segments = parsed.pathname.split('/').filter(Boolean);
  // A lone extensionless segment such as `/blog` is a section even without a trailing slash.
  const isDirectory =
    parsed.pathname.endsWith('/') ||
    (segments.length === 1 && !segments[0].includes('.'));
  const dirSegments = isDirectory ? segments : segments.slice(0, -1);

  const allSubpaths: string[] = [];
  for (let depth = dirSegments.length; depth >= 1; depth -= 1) {
    allSubpaths.push(`/${dirSegments.slice(0, depth).join('/')}`);
  }

  if (allSubpaths.length === 0) {
    return [''];
  }
  if (allSubpaths.length <= 2) {
    return [...allSubpaths, ''];
  }
  // Bound deep directory hierarchies to closest parent, top-level section, and origin.
  return [allSubpaths[0], allSubpaths[allSubpaths.length - 1], ''];
}

function buildFallbackDiscoveryCandidates(
  finalUrl: string,
  options: {
    normalizedFinalHref: string;
    normalizedInitialHref: string;
    seenNormalizedUrls: Set<string>;
  },
): DiscoveryCandidate[] {
  const { normalizedFinalHref, normalizedInitialHref, seenNormalizedUrls } =
    options;

  const fallbackOrigin = (() => {
    try {
      return new URL(finalUrl).origin;
    } catch {
      return '';
    }
  })();
  if (!fallbackOrigin) {
    return [];
  }

  const candidates: DiscoveryCandidate[] = [];

  for (const prefix of buildParentSubpathPrefixes(finalUrl)) {
    // The origin always gets every standard path; subpaths only get the most common ones.
    const paths = prefix
      ? STANDARD_FALLBACK_FEED_PATHS.slice(0, SUBPATH_FALLBACK_PATH_COUNT)
      : STANDARD_FALLBACK_FEED_PATHS;
    for (const path of paths) {
      const candidate = safeHttpUrl(`${prefix}${path}`, fallbackOrigin);
      if (!candidate) continue;
      const normalizedCandidate = normalizeFeedSourceUrl(candidate);
      if (
        normalizedCandidate === normalizedFinalHref ||
        normalizedCandidate === normalizedInitialHref ||
        seenNormalizedUrls.has(normalizedCandidate)
      ) {
        continue;
      }
      try {
        validatePublicUrl(candidate);
      } catch {
        continue;
      }
      seenNormalizedUrls.add(normalizedCandidate);
      candidates.push({
        url: candidate,
        mimeType: inferFallbackFeedMimeType(path),
      });
    }
  }

  return candidates;
}

function extractRssChannelSelfUrl(
  xml: string,
  baseUrl: string,
): string | undefined {
  try {
    const prepared = escapeBareAmpersands(xml);
    const root = new DOMParser().parseFromString(prepared, 'text/xml')
      .documentElement as unknown as Element | null;
    if (!root) return undefined;

    const getAttr = (element: Element, name: string): string | undefined => {
      const target = name.toLowerCase();
      for (const attribute of Array.from(element.attributes)) {
        if (attribute.name.toLowerCase() === target) {
          return attribute.value;
        }
      }
      return undefined;
    };

    const resolveXmlBase = (element: Element): string => {
      let resolved = baseUrl;
      const chain: Element[] = [];
      for (
        let ancestor: Element | null = element;
        ancestor;
        ancestor = ancestor.parentElement
      ) {
        chain.unshift(ancestor);
      }
      for (const ancestor of chain) {
        const declared = getAttr(ancestor, 'xml:base');
        if (declared) {
          const next = safeHttpUrl(declared, resolved);
          if (next) resolved = next;
        }
      }
      return resolved;
    };

    let channelEl: Element | null = null;
    const rootTag = (root.localName || root.tagName)
      .split(':')
      .at(-1)
      ?.toLowerCase();
    if (rootTag === 'channel') {
      channelEl = root;
    } else {
      for (
        let child = root.firstElementChild;
        child;
        child = child.nextElementSibling
      ) {
        const childTag = (child.localName || child.tagName)
          .split(':')
          .at(-1)
          ?.toLowerCase();
        if (childTag === 'channel') {
          channelEl = child;
          break;
        }
      }
    }
    if (!channelEl) return undefined;

    for (
      let child = channelEl.firstElementChild;
      child;
      child = child.nextElementSibling
    ) {
      const childTag = (child.localName || child.tagName)
        .split(':')
        .at(-1)
        ?.toLowerCase();
      if (childTag !== 'link') continue;
      const rel = getAttr(child, 'rel')?.trim().toLowerCase();
      if (
        rel !== 'self' &&
        rel !== 'http://www.iana.org/assignments/relation/self'
      ) {
        continue;
      }
      const href = safeHttpUrl(getAttr(child, 'href'), resolveXmlBase(child));
      if (href) return href;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

export function extractRssChannelNextPageUrl(
  xml: string,
  baseUrl: string,
): string | undefined {
  try {
    const prepared = escapeBareAmpersands(xml);
    const root = new DOMParser().parseFromString(prepared, 'text/xml')
      .documentElement as unknown as Element | null;
    if (!root) return undefined;

    const getAttr = (element: Element, name: string): string | undefined => {
      const target = name.toLowerCase();
      for (const attribute of Array.from(element.attributes)) {
        if (attribute.name.toLowerCase() === target) {
          return attribute.value;
        }
      }
      return undefined;
    };

    const resolveXmlBase = (element: Element): string => {
      let resolved = baseUrl;
      const chain: Element[] = [];
      for (
        let ancestor: Element | null = element;
        ancestor;
        ancestor = ancestor.parentElement
      ) {
        chain.unshift(ancestor);
      }
      for (const ancestor of chain) {
        const declared = getAttr(ancestor, 'xml:base');
        if (declared) {
          const next = safeHttpUrl(declared, resolved);
          if (next) resolved = next;
        }
      }
      return resolved;
    };

    let channelEl: Element | null = null;
    const rootTag = (root.localName || root.tagName)
      .split(':')
      .at(-1)
      ?.toLowerCase();
    if (rootTag === 'channel') {
      channelEl = root;
    } else {
      for (
        let child = root.firstElementChild;
        child;
        child = child.nextElementSibling
      ) {
        const childTag = (child.localName || child.tagName)
          .split(':')
          .at(-1)
          ?.toLowerCase();
        if (childTag === 'channel') {
          channelEl = child;
          break;
        }
      }
    }
    if (!channelEl) return undefined;

    let prevArchiveHref: string | undefined;
    for (
      let child = channelEl.firstElementChild;
      child;
      child = child.nextElementSibling
    ) {
      const childTag = (child.localName || child.tagName)
        .split(':')
        .at(-1)
        ?.toLowerCase();
      if (childTag !== 'link') continue;
      const rel = getAttr(child, 'rel')?.trim().toLowerCase();
      const isNext = rel === 'next' || rel === IANA_NEXT_REL;
      const isPrevArchive =
        rel === 'prev-archive' || rel === IANA_PREV_ARCHIVE_REL;
      if (!isNext && !isPrevArchive) continue;
      const href = safeHttpUrl(getAttr(child, 'href'), resolveXmlBase(child));
      if (!href) continue;
      if (isNext) return href;
      if (!prevArchiveHref) {
        prevArchiveHref = href;
      }
    }
    return prevArchiveHref;
  } catch {
    return undefined;
  }
}

function preservesQueryParams(source: URL, candidate: URL): boolean {
  const checkedKeys = new Set<string>();
  for (const key of source.searchParams.keys()) {
    if (checkedKeys.has(key)) continue;
    checkedKeys.add(key);
    const sourceValues = source.searchParams.getAll(key).sort();
    const candidateValues = candidate.searchParams.getAll(key).sort();
    if (
      sourceValues.length !== candidateValues.length ||
      sourceValues.some((value, index) => value !== candidateValues[index])
    ) {
      return false;
    }
  }
  return true;
}

function collectFeedItemIdentifiers(
  items: readonly FetchedItem[],
): Set<string> {
  const ids = new Set<string>();
  for (const item of items) {
    const guid = item.guid?.trim();
    if (guid) ids.add(`guid:${guid}`);
    const normalizedUrl = normalizeFeedSourceUrl(item.url);
    if (normalizedUrl) ids.add(`url:${normalizedUrl}`);
  }
  return ids;
}

function matchesVerifiedFeedIdentity(
  parent: {
    format: FeedFormat;
    title?: string;
    items: readonly FetchedItem[];
  },
  candidate: FetchResult,
): boolean {
  if (
    !candidate.success ||
    candidate.httpStatus !== 200 ||
    candidate.format !== parent.format
  ) {
    return false;
  }
  const parentTitle = parent.title?.trim().toLowerCase() || '';
  const candidateTitle = candidate.title?.trim().toLowerCase() || '';
  if (parentTitle && candidateTitle && parentTitle === candidateTitle) {
    return true;
  }
  const parentIds = collectFeedItemIdentifiers(parent.items);
  if (parentIds.size === 0) return false;
  const candidateIds = collectFeedItemIdentifiers(candidate.items);
  for (const id of parentIds) {
    if (candidateIds.has(id)) {
      return true;
    }
  }
  return false;
}

function resolveCanonicalSelfSubscriptionUrl(input: {
  rawSelfUrl: unknown;
  parsedUrl: URL;
  finalUrl: string;
  permanentRedirect: boolean;
}): string | null {
  const resolved = safeHttpUrl(input.rawSelfUrl, input.finalUrl);
  if (!resolved) return null;

  const wasRedirected =
    normalizeFeedSourceUrl(input.finalUrl) !==
    normalizeFeedSourceUrl(input.parsedUrl.href);
  if (wasRedirected && !input.permanentRedirect) {
    return null;
  }

  try {
    validatePublicUrl(resolved);
    const selfParsed = new URL(resolved);
    const finalParsed = new URL(input.finalUrl);
    if (selfParsed.origin !== finalParsed.origin) {
      return null;
    }
    if (
      !input.permanentRedirect &&
      selfParsed.origin !== input.parsedUrl.origin
    ) {
      return null;
    }
    if (
      !preservesQueryParams(input.parsedUrl, selfParsed) ||
      !preservesQueryParams(finalParsed, selfParsed)
    ) {
      return null;
    }
    return resolved;
  } catch {
    return null;
  }
}

function inferFeedFormatFromMimeType(mimeType: string): FeedFormat {
  if (mimeType === 'application/atom+xml' || mimeType === 'text/atom') {
    return 'atom';
  }
  if (mimeType === 'application/feed+json' || mimeType === 'application/json') {
    return 'json';
  }
  if (mimeType === 'text/mf2+html') {
    return 'hfeed';
  }
  return 'rss';
}

function isHtmlFeedResponse(contentType: string, body: string): boolean {
  return (
    /^(?:text\/html|application\/xhtml\+xml|text\/mf2\+html)(?:;|$)/i.test(
      contentType,
    ) || /^\s*(?:<!doctype html|<html[\s>])/i.test(body)
  );
}

type ParsedFeedResult = {
  title?: unknown;
  description?: unknown;
  link?: unknown;
  selfUrl?: unknown;
  nextPageUrl?: unknown;
  language?: unknown;
  dcLanguage?: unknown;
  'dc:language'?: unknown;
  'source:blogroll'?: unknown;
  image?: { url?: unknown };
  items?: Array<Record<string, unknown>>;
};

async function parseDirectSyndicationFeed(
  xml: string,
  finalUrl: string,
): Promise<{ result: ParsedFeedResult; format: FeedFormat } | null> {
  if (xml.trimStart().startsWith('{')) {
    return {
      result: parseJsonFeed(xml, finalUrl),
      format: 'json',
    };
  }
  const atomRoot = readAtomRootTag(xml);
  if (atomRoot) {
    const atomResult = parseAtom(xml, finalUrl, atomRoot);
    if (atomResult) {
      return {
        result: atomResult,
        format: 'atom',
      };
    }
  }
  if (hasRssOrRdfRootElement(xml)) {
    const rssParsed = await parseRssXml(xml);
    return {
      result: {
        ...rssParsed,
        selfUrl: extractRssChannelSelfUrl(xml, finalUrl),
        nextPageUrl: extractRssChannelNextPageUrl(xml, finalUrl),
      },
      format: 'rss',
    };
  }
  return null;
}

function escapePlainTextForHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function toMicroformatsFeedResult(
  hfeed: ParsedMicroformatsFeed,
  baseUrl: string,
  fallbackIconUrl?: string,
) {
  return {
    title: hfeed.title,
    description: hfeed.description,
    link: hfeed.link || baseUrl,
    language: hfeed.language,
    image: { url: hfeed.imageUrl || fallbackIconUrl },
    items: hfeed.items.map((item) => ({
      guid: item.guid,
      link: item.url,
      title: item.title,
      author: item.author,
      summary: item.summary ? escapePlainTextForHtml(item.summary) : undefined,
      content: item.content,
      baseUrl,
      summaryBase: baseUrl,
      contentBase: baseUrl,
      mediaContent: item.imageUrl ? { url: item.imageUrl } : undefined,
      categories: item.categories,
      pubDate: item.publishedAt?.toISOString() || item.published,
      isoDate: item.updated,
    })),
  };
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workerCount = Math.max(1, Math.min(concurrency, items.length));
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < items.length) {
        const currentIndex = nextIndex;
        nextIndex += 1;
        results[currentIndex] = await worker(items[currentIndex], currentIndex);
      }
    }),
  );
  return results;
}

export async function fetchFeed(
  url: string,
  options: {
    etag?: string;
    lastModified?: string;
    proxyBaseUrl?: string;
    fallbackProxyBaseUrl?: string;
    discover?: boolean;
    adoptSelfLink?: boolean;
    allowMicroformats?: boolean;
    deadline?: AbortSignal;
    authorization?: string;
    cookie?: string;
    userAgent?: string;
    customHeaders?: Record<string, string>;
  } = {},
): Promise<FetchResult> {
  try {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(url);
    } catch {
      return {
        success: false,
        items: [],
        error: 'Invalid URL',
        permanentFailure: true,
        errorCode: 'invalid_url',
      };
    }
    if (!['http:', 'https:'].includes(parsedUrl.protocol)) {
      return {
        success: false,
        items: [],
        error: 'Only http/https URLs are supported',
        permanentFailure: true,
        errorCode: 'invalid_url',
      };
    }

    const overallDeadline =
      options.deadline ?? AbortSignal.timeout(options.discover ? 30000 : 15000);
    const requestDeadline = options.discover
      ? AbortSignal.any([overallDeadline, AbortSignal.timeout(15000)])
      : overallDeadline;
    const headers: Record<string, string> = {
      'User-Agent': options.userAgent?.trim() || 'FeedMeMaybe/1.0 RSS Reader',
      Accept: options.discover
        ? 'text/html, application/xhtml+xml, text/mf2+html, application/rss+xml;q=0.9, application/atom+xml;q=0.9, application/feed+json;q=0.9, application/xml;q=0.8, text/xml;q=0.8, application/json;q=0.7'
        : 'application/rss+xml, application/atom+xml, application/feed+json, application/json, application/xml, text/xml, text/mf2+html;q=0.7, text/html;q=0.5, application/xhtml+xml;q=0.5',
    };

    if (options.authorization) {
      headers['Authorization'] = options.authorization;
    }
    if (options.cookie) {
      headers['Cookie'] = options.cookie;
    }
    applyCustomHeadersToRecord(headers, options.customHeaders, {
      hasAuthorization: Boolean(options.authorization),
    });
    if (options.etag) {
      headers['If-None-Match'] = options.etag;
    }
    if (options.lastModified) {
      headers['If-Modified-Since'] = options.lastModified;
    }

    const customHeaderNames = options.customHeaders
      ? Object.keys(options.customHeaders)
      : [];
    const { response, finalUrl, permanentRedirect, permanentRedirectUrl } =
      await fetchSafe(
        parsedUrl.href,
        {
          headers,
          signal: requestDeadline,
        },
        {
          proxyBaseUrl: options.proxyBaseUrl,
          maxBytes: MAX_FEED_RESPONSE_BYTES,
          ...(customHeaderNames.length > 0
            ? { sensitiveHeaders: customHeaderNames }
            : {}),
          allowedContentTypes: [
            'application/atom+xml',
            'application/rss+xml',
            'application/feed+json',
            'application/json',
            'application/xml',
            'text/xml',
            'text/rss',
            'text/atom',
            'application/rdf+xml',
            'application/octet-stream',
            'text/plain',
            'text/html',
            'application/xhtml+xml',
            'text/mf2+html',
          ],
        },
      );
    const subscriptionUrl = permanentRedirect ? finalUrl : parsedUrl.href;
    const hasParentSensitiveHeaders = Boolean(
      options.authorization || options.cookie || customHeaderNames.length > 0,
    );
    const crossOriginPermanentRedirectUrl =
      permanentRedirectUrl &&
      (() => {
        try {
          return new URL(permanentRedirectUrl).origin !== parsedUrl.origin;
        } catch {
          return false;
        }
      })()
        ? permanentRedirectUrl
        : undefined;

    if (response.status === 304) {
      return {
        success: true,
        subscriptionUrl,
        permanentRedirect,
        ...(permanentRedirectUrl ? { permanentRedirectUrl } : {}),
        items: [],
        notModified: true,
        httpStatus: 304,
        etag: response.headers.get('etag') || undefined,
        lastModified: response.headers.get('last-modified') || undefined,
      };
    }

    if (!response.ok) {
      return {
        ...(await buildHttpErrorFetchResult(response)),
        ...(permanentRedirect ? { subscriptionUrl, permanentRedirect } : {}),
        ...(permanentRedirectUrl ? { permanentRedirectUrl } : {}),
      };
    }

    const probeDiscoveryCandidates = async ({
      candidates,
      sawAdvertisedLink,
      discoveredPageIconUrl,
      discoveredPageBlogrollUrl,
      allowMicroformats = false,
    }: {
      candidates: readonly DiscoveryCandidate[];
      sawAdvertisedLink: boolean;
      discoveredPageIconUrl?: string;
      discoveredPageBlogrollUrl?: string;
      allowMicroformats?: boolean;
    }): Promise<FetchResult> => {
      if (candidates.length === 0) {
        if (overallDeadline.aborted) {
          return {
            success: false,
            items: [],
            errorCode: 'timeout',
            error:
              'Feed discovery timed out before all candidates could be checked.',
            ...(permanentRedirect
              ? { subscriptionUrl, permanentRedirect }
              : {}),
            ...(permanentRedirectUrl ? { permanentRedirectUrl } : {}),
            ...(hasParentSensitiveHeaders && crossOriginPermanentRedirectUrl
              ? { crossOriginAuthTargetUrl: crossOriginPermanentRedirectUrl }
              : {}),
          };
        }
        return {
          success: false,
          items: [],
          ...(permanentRedirect ? { subscriptionUrl, permanentRedirect } : {}),
          ...(permanentRedirectUrl ? { permanentRedirectUrl } : {}),
          ...(hasParentSensitiveHeaders && crossOriginPermanentRedirectUrl
            ? { crossOriginAuthTargetUrl: crossOriginPermanentRedirectUrl }
            : {}),
          error: sawAdvertisedLink
            ? 'The website advertised feeds, but none returned a readable feed.'
            : 'No feed was advertised by this website. Enter the feed URL directly.',
        };
      }

      const initialOriginMatches = (() => {
        try {
          return new URL(finalUrl).origin === parsedUrl.origin;
        } catch {
          return false;
        }
      })();
      const crossOriginAuthFailures: Array<{
        url: string;
        httpStatus?: number;
        isPermanentRedirect?: boolean;
      }> = [];

      const settledCandidates = await mapWithConcurrency(
        candidates,
        MAX_CONCURRENT_DISCOVERY_FETCHES,
        async (candidate): Promise<DiscoveredFeedLinkResult | null> => {
          if (overallDeadline.aborted) return null;
          const candidateDeadline = AbortSignal.any([
            overallDeadline,
            AbortSignal.timeout(15000),
          ]);
          const candidateMatchesInitialOrigin = (() => {
            try {
              return new URL(candidate.url).origin === parsedUrl.origin;
            } catch {
              return false;
            }
          })();
          const forwardSensitiveHeaders =
            initialOriginMatches && candidateMatchesInitialOrigin;
          const candidateHasSensitiveHeaders = Boolean(
            forwardSensitiveHeaders && hasParentSensitiveHeaders,
          );
          let candidateUseProxy = Boolean(options.proxyBaseUrl);
          let candidateAutoEnabledProxy = false;
          let candidateResult = await fetchFeed(candidate.url, {
            adoptSelfLink: false,
            allowMicroformats,
            deadline: candidateDeadline,
            proxyBaseUrl: options.proxyBaseUrl,
            ...(options.userAgent ? { userAgent: options.userAgent } : {}),
            ...(forwardSensitiveHeaders && options.authorization
              ? { authorization: options.authorization }
              : {}),
            ...(forwardSensitiveHeaders && options.cookie
              ? { cookie: options.cookie }
              : {}),
            ...(forwardSensitiveHeaders &&
            options.customHeaders &&
            Object.keys(options.customHeaders).length > 0
              ? { customHeaders: options.customHeaders }
              : {}),
          });
          if (
            (!candidateResult.success || !candidateResult.subscriptionUrl) &&
            !options.proxyBaseUrl &&
            options.fallbackProxyBaseUrl &&
            !candidateHasSensitiveHeaders &&
            !overallDeadline.aborted &&
            shouldRetryDiscoveryWithProxy(candidateResult)
          ) {
            const proxyDeadline = AbortSignal.any([
              overallDeadline,
              AbortSignal.timeout(15000),
            ]);
            const proxiedResult = await fetchFeed(candidate.url, {
              adoptSelfLink: false,
              allowMicroformats,
              deadline: proxyDeadline,
              proxyBaseUrl: options.fallbackProxyBaseUrl,
              ...(options.userAgent ? { userAgent: options.userAgent } : {}),
            });
            if (proxiedResult.success && proxiedResult.subscriptionUrl) {
              candidateResult = proxiedResult;
              candidateUseProxy = true;
              candidateAutoEnabledProxy = true;
            }
          }
          if (!candidateResult.success || !candidateResult.subscriptionUrl) {
            if (hasParentSensitiveHeaders) {
              const candidateRedirectTarget =
                candidateResult.permanentRedirectUrl &&
                (() => {
                  try {
                    return (
                      new URL(candidateResult.permanentRedirectUrl).origin !==
                      parsedUrl.origin
                    );
                  } catch {
                    return false;
                  }
                })()
                  ? candidateResult.permanentRedirectUrl
                  : undefined;
              if (candidateRedirectTarget) {
                crossOriginAuthFailures.push({
                  url: candidateRedirectTarget,
                  httpStatus: candidateResult.httpStatus,
                  isPermanentRedirect: true,
                });
              } else if (
                !forwardSensitiveHeaders &&
                (candidateResult.httpStatus === 401 ||
                  candidateResult.httpStatus === 403)
              ) {
                crossOriginAuthFailures.push({
                  url: candidate.url,
                  httpStatus: candidateResult.httpStatus,
                  isPermanentRedirect: Boolean(crossOriginPermanentRedirectUrl),
                });
              }
            }
            return null;
          }
          const finalCandidateMatchesOrigin = (() => {
            try {
              return (
                new URL(candidateResult.subscriptionUrl).origin ===
                parsedUrl.origin
              );
            } catch {
              return false;
            }
          })();
          const normalizedCandidateHref = normalizeFeedSourceUrl(candidate.url);
          const normalizedSubscriptionHref = normalizeFeedSourceUrl(
            candidateResult.subscriptionUrl,
          );
          const redirectedFromUrl =
            candidateResult.permanentRedirect === true &&
            normalizedSubscriptionHref !== normalizedCandidateHref
              ? normalizedCandidateHref
              : undefined;
          let candidateFetchResult = candidateResult;
          if (!candidateFetchResult.imageUrl && discoveredPageIconUrl) {
            candidateFetchResult = {
              ...candidateFetchResult,
              imageUrl: discoveredPageIconUrl,
            };
          }
          if (!candidateFetchResult.blogrollUrl && discoveredPageBlogrollUrl) {
            candidateFetchResult = {
              ...candidateFetchResult,
              blogrollUrl: discoveredPageBlogrollUrl,
            };
          }
          return {
            url: candidateResult.subscriptionUrl,
            ...(redirectedFromUrl ? { redirectedFromUrl } : {}),
            linkTitle: candidate.linkTitle,
            mimeType: candidate.mimeType,
            format:
              candidateResult.format ??
              inferFeedFormatFromMimeType(candidate.mimeType),
            useProxy: candidateUseProxy,
            autoEnabledProxy: candidateAutoEnabledProxy,
            fetchResult: candidateFetchResult,
            usedSensitiveAuthHeaders: Boolean(
              forwardSensitiveHeaders &&
              finalCandidateMatchesOrigin &&
              hasParentSensitiveHeaders,
            ),
          };
        },
      );

      const seenResolvedUrls = new Set<string>();
      const validCandidates = settledCandidates.filter(
        (entry): entry is DiscoveredFeedLinkResult => {
          if (entry === null) return false;
          const normalizedResolved = normalizeFeedSourceUrl(entry.url);
          if (seenResolvedUrls.has(normalizedResolved)) return false;
          seenResolvedUrls.add(normalizedResolved);
          return true;
        },
      );
      if (validCandidates.length > 0) {
        return {
          ...validCandidates[0].fetchResult,
          discoveredFeeds: validCandidates,
        };
      }
      const primaryAuthFailure = crossOriginAuthFailures[0];
      const fallbackCrossOriginTarget =
        primaryAuthFailure?.url ??
        (hasParentSensitiveHeaders
          ? crossOriginPermanentRedirectUrl
          : undefined);
      const effectivePermanentRedirectUrl =
        (primaryAuthFailure?.isPermanentRedirect
          ? primaryAuthFailure.url
          : undefined) ?? permanentRedirectUrl;
      if (overallDeadline.aborted) {
        return {
          success: false,
          items: [],
          errorCode: 'timeout',
          error:
            'Feed discovery timed out before all candidates could be checked.',
          ...(effectivePermanentRedirectUrl
            ? { permanentRedirectUrl: effectivePermanentRedirectUrl }
            : {}),
          ...(fallbackCrossOriginTarget
            ? { crossOriginAuthTargetUrl: fallbackCrossOriginTarget }
            : {}),
          ...(primaryAuthFailure?.httpStatus
            ? { httpStatus: primaryAuthFailure.httpStatus }
            : {}),
        };
      }
      return {
        success: false,
        items: [],
        error: sawAdvertisedLink
          ? 'The website advertised feeds, but none returned a readable feed.'
          : 'No feed was advertised by this website. Enter the feed URL directly.',
        ...(effectivePermanentRedirectUrl
          ? { permanentRedirectUrl: effectivePermanentRedirectUrl }
          : {}),
        ...(fallbackCrossOriginTarget
          ? { crossOriginAuthTargetUrl: fallbackCrossOriginTarget }
          : {}),
        ...(primaryAuthFailure?.httpStatus
          ? { httpStatus: primaryAuthFailure.httpStatus }
          : {}),
      };
    };

    const responseContentType = response.headers.get('content-type') || '';
    const xml = await readResponseText(
      response,
      MAX_FEED_RESPONSE_BYTES,
      (bytes) => decodeFeed(bytes, responseContentType),
    );
    let format: FeedFormat = 'rss';
    let result: ParsedFeedResult;
    let discoveredFallbackBlogrollUrl: string | undefined;
    const isHtmlResponse = isHtmlFeedResponse(responseContentType, xml);
    const responseChallengeDetected =
      hasChallengeResponseHeader(response.headers) ||
      (isHtmlResponse && isBotChallengeHtml(xml));
    let directFeed: { result: ParsedFeedResult; format: FeedFormat } | null =
      null;

    if (options.discover && isHtmlResponse) {
      try {
        directFeed = await parseDirectSyndicationFeed(xml, finalUrl);
      } catch {
        directFeed = null;
      }
    }

    if (directFeed) {
      result = directFeed.result;
      format = directFeed.format;
    } else if (options.discover && isHtmlResponse) {
      const document = new DOMParser().parseFromString(
        xml,
        'text/html',
      ) as unknown as Document;
      const discoveredPageIconUrl = extractHtmlIconUrl(document, finalUrl);
      const base =
        safeHttpUrl(
          document.querySelector('head base[href]')?.getAttribute('href'),
          finalUrl,
        ) || finalUrl;
      const seenNormalizedUrls = new Set<string>();
      const seenMf2NormalizedUrls = new Set<string>();
      const candidates: DiscoveryCandidate[] = [];
      const mf2LinkCandidates: DiscoveryCandidate[] = [];
      let sawAdvertisedLink = false;
      let discoveredPageBlogrollUrl: string | undefined;

      for (const link of document.querySelectorAll('link')) {
        const attrs = Object.fromEntries(
          Array.from(link.attributes, ({ name, value }) => [
            name.toLowerCase(),
            value,
          ]),
        );
        const rel = (attrs.rel || '')
          .toLowerCase()
          .split(/\s+/)
          .filter(Boolean);
        const type = (attrs.type || '').toLowerCase().split(';')[0].trim();
        if (isDiscoveryBlogrollLink(rel, type)) {
          if (!discoveredPageBlogrollUrl) {
            const rawHref = attrs.href?.trim() || '';
            if (rawHref) {
              discoveredPageBlogrollUrl = normalizePublicBlogrollUrl(
                rawHref,
                base,
              );
            }
          }
          continue;
        }
        if (
          type === 'text/mf2+html' &&
          (rel.includes('alternate') || rel.includes('feed'))
        ) {
          if (mf2LinkCandidates.length >= MAX_DISCOVERY_CANDIDATES) continue;
          const rawHref = attrs.href?.trim() || '';
          if (!rawHref) continue;
          const candidate = safeHttpUrl(rawHref, base);
          if (!candidate) continue;
          const normalizedCandidate = normalizeFeedSourceUrl(candidate);
          try {
            validatePublicUrl(candidate);
          } catch {
            continue;
          }
          if (seenMf2NormalizedUrls.has(normalizedCandidate)) continue;
          seenMf2NormalizedUrls.add(normalizedCandidate);
          mf2LinkCandidates.push({
            url: candidate,
            linkTitle: attrs.title?.trim() || undefined,
            mimeType: type,
          });
          continue;
        }
        if (candidates.length >= MAX_DISCOVERY_CANDIDATES) continue;
        if (!isDiscoveryFeedLink(rel, type)) continue;
        const rawHref = attrs.href?.trim() || '';
        if (!rawHref) continue;
        const candidate = safeHttpUrl(rawHref, base);
        if (!candidate) continue;
        if (isIgnoredDiscoveryLink(type, candidate, rel)) continue;
        const normalizedCandidate = normalizeFeedSourceUrl(candidate);
        sawAdvertisedLink = true;
        try {
          validatePublicUrl(candidate);
        } catch {
          continue;
        }
        if (seenNormalizedUrls.has(normalizedCandidate)) continue;
        seenNormalizedUrls.add(normalizedCandidate);
        const linkTitle = attrs.title?.trim() || undefined;
        candidates.push({
          url: candidate,
          linkTitle,
          mimeType: type,
        });
      }

      if (
        candidates.length < MAX_DISCOVERY_CANDIDATES ||
        !discoveredPageBlogrollUrl
      ) {
        const headerDiscovery = parseLinkHeaderDiscoveryCandidates(
          response.headers.get('link'),
          finalUrl,
          {
            seenNormalizedUrls,
            maxCandidates: Math.max(
              0,
              MAX_DISCOVERY_CANDIDATES - candidates.length,
            ),
          },
        );
        if (headerDiscovery.sawAdvertisedLink) {
          sawAdvertisedLink = true;
        }
        if (!discoveredPageBlogrollUrl && headerDiscovery.blogrollUrl) {
          discoveredPageBlogrollUrl = headerDiscovery.blogrollUrl;
        }
        candidates.push(...headerDiscovery.candidates);
      }

      let candidateGroups = [candidates];
      if (candidates.length === 0 && !sawAdvertisedLink) {
        const normalizedFinalHref = normalizeFeedSourceUrl(finalUrl);
        const normalizedInitialHref = normalizeFeedSourceUrl(parsedUrl.href);
        const pageOrigin = new URL(finalUrl).origin;
        const anchorCandidates = extractAnchorDiscoveryCandidates(
          document,
          base,
          {
            pageOrigin,
            normalizedFinalHref,
            normalizedInitialHref,
            seenNormalizedUrls,
            maxCandidates: MAX_DISCOVERY_CANDIDATES,
          },
        );
        const fallbackCandidates = buildFallbackDiscoveryCandidates(finalUrl, {
          normalizedFinalHref,
          normalizedInitialHref,
          seenNormalizedUrls,
        });
        // Anchors are guesses, and off-origin ones often name someone else's feed, so the
        // site's own conventional paths are tried before those.
        const isSameOrigin = ({ url }: DiscoveryCandidate) =>
          new URL(url).origin === pageOrigin;
        candidateGroups = [
          anchorCandidates.filter(isSameOrigin),
          fallbackCandidates,
          anchorCandidates.filter((candidate) => !isSameOrigin(candidate)),
        ].filter((group) => group.length > 0);
      }

      let discoveryResult: FetchResult | undefined;
      for (const group of candidateGroups) {
        if (overallDeadline.aborted) {
          discoveryResult = {
            success: false,
            items: [],
            errorCode: 'timeout',
            error:
              'Feed discovery timed out before all candidates could be checked.',
            ...(permanentRedirectUrl ? { permanentRedirectUrl } : {}),
            ...(hasParentSensitiveHeaders && crossOriginPermanentRedirectUrl
              ? { crossOriginAuthTargetUrl: crossOriginPermanentRedirectUrl }
              : {}),
          };
          break;
        }
        const groupResult = await probeDiscoveryCandidates({
          candidates: group,
          sawAdvertisedLink,
          discoveredPageIconUrl,
          discoveredPageBlogrollUrl,
        });
        if (groupResult.success) {
          return groupResult;
        }
        if (groupResult.errorCode === 'timeout' || overallDeadline.aborted) {
          discoveryResult = groupResult;
          break;
        }
        // Keep the first failure that asks the user to re-enter credentials elsewhere.
        if (!discoveryResult?.crossOriginAuthTargetUrl) {
          discoveryResult = groupResult;
        }
      }
      discoveryResult ??= await probeDiscoveryCandidates({
        candidates: [],
        sawAdvertisedLink,
      });

      if (
        mf2LinkCandidates.length > 0 &&
        !overallDeadline.aborted &&
        discoveryResult.errorCode !== 'timeout'
      ) {
        const mf2DiscoveryResult = await probeDiscoveryCandidates({
          candidates: mf2LinkCandidates,
          sawAdvertisedLink: true,
          discoveredPageIconUrl,
          discoveredPageBlogrollUrl,
          allowMicroformats: true,
        });
        if (mf2DiscoveryResult.success) {
          return mf2DiscoveryResult;
        }
        if (mf2DiscoveryResult.errorCode === 'timeout') {
          discoveryResult = mf2DiscoveryResult;
        }
      }

      const hfeed = parseMicroformatsFeed(document, finalUrl);
      if (!hfeed) {
        if (discoveryResult.errorCode === 'timeout') {
          return discoveryResult;
        }
        return responseChallengeDetected
          ? { ...discoveryResult, challengeDetected: true }
          : { ...discoveryResult, htmlDiscoveryMiss: true };
      }
      result = toMicroformatsFeedResult(hfeed, base, discoveredPageIconUrl);
      format = 'hfeed';
      discoveredFallbackBlogrollUrl = discoveredPageBlogrollUrl;
    } else {
      try {
        if (xml.trimStart().startsWith('{')) {
          result = parseJsonFeed(xml, finalUrl);
          format = 'json';
        } else {
          const atomRoot = readAtomRootTag(xml);
          const atomResult = atomRoot
            ? parseAtom(xml, finalUrl, atomRoot)
            : null;
          if (atomResult) {
            result = atomResult;
            format = 'atom';
          } else {
            let hfeedDirectResult:
              ReturnType<typeof toMicroformatsFeedResult> | undefined;
            const isRssOrRdfRoot = hasRssOrRdfRootElement(xml);
            if (
              options.allowMicroformats !== false &&
              isHtmlFeedResponse(responseContentType, xml) &&
              !isRssOrRdfRoot
            ) {
              const document = new DOMParser().parseFromString(
                xml,
                'text/html',
              ) as unknown as Document;
              const base =
                safeHttpUrl(
                  document
                    .querySelector('head base[href]')
                    ?.getAttribute('href'),
                  finalUrl,
                ) || finalUrl;
              const hfeed = parseMicroformatsFeed(document, finalUrl);
              if (hfeed) {
                const discoveredPageIconUrl = extractHtmlIconUrl(
                  document,
                  finalUrl,
                );
                hfeedDirectResult = toMicroformatsFeedResult(
                  hfeed,
                  base,
                  discoveredPageIconUrl,
                );
              }
            }
            if (hfeedDirectResult) {
              result = hfeedDirectResult;
              format = 'hfeed';
            } else {
              if (
                /^(?:text\/html|application\/xhtml\+xml|text\/mf2\+html)(?:;|$)/i.test(
                  responseContentType,
                ) &&
                !isRssOrRdfRoot
              ) {
                throw new SafeFetchError(
                  `Unsupported content type: ${responseContentType.split(';')[0].trim()}`,
                  'unsupported_content_type',
                  {
                    finalUrl,
                    permanentRedirect,
                    permanentRedirectUrl,
                  },
                );
              }
              const rssParsed = await parseRssXml(xml);
              result = {
                ...rssParsed,
                selfUrl: extractRssChannelSelfUrl(xml, finalUrl),
                nextPageUrl: extractRssChannelNextPageUrl(xml, finalUrl),
              };
              format = 'rss';
            }
          }
        }
      } catch (parseError) {
        if (options.discover) {
          const headerDiscovery = parseLinkHeaderDiscoveryCandidates(
            response.headers.get('link'),
            finalUrl,
          );
          if (
            headerDiscovery.candidates.length > 0 ||
            headerDiscovery.sawAdvertisedLink
          ) {
            return await probeDiscoveryCandidates({
              candidates: headerDiscovery.candidates,
              sawAdvertisedLink: headerDiscovery.sawAdvertisedLink,
              discoveredPageBlogrollUrl: headerDiscovery.blogrollUrl,
            });
          }
        }
        if (responseChallengeDetected) {
          return {
            ...buildCaughtFetchErrorResult(parseError, 'Unknown fetch error'),
            challengeDetected: true,
          };
        }
        throw parseError;
      }
    }

    const newEtag = response.headers.get('etag') || undefined;
    const newLastModified = response.headers.get('last-modified') || undefined;

    const items: FetchedItem[] = (result.items || [])
      .map((item: Record<string, unknown>) => {
        const pickedMedia = pickMediaImage(
          item.mediaContent,
          item.mediaThumbnail,
          item.enclosure,
          item.enclosures,
        );
        let imageUrl = pickedMedia.url;

        const explicitFullBody =
          format === 'rss'
            ? coerceText(item['content:encoded']).trim()
            : (
                coerceText(item['content:encoded']) || coerceText(item.content)
              ).trim();
        const explicitSummary =
          format === 'rss'
            ? (
                coerceText(item.rssDescription) || coerceText(item.summary)
              ).trim()
            : format === 'json'
              ? coerceText(item.explicitSummary).trim()
              : coerceText(item.summary).trim();
        const summary =
          coerceText(item.summary) ||
          coerceText(item.rssDescription) ||
          coerceText(item.content) ||
          coerceText(item.contentSnippet);
        const content = explicitFullBody || coerceText(item.content) || summary;
        const richMediaPattern =
          /<(?:img|picture|video|audio|iframe|figure|svg)\b/i;
        const explicitFullPlain = explicitFullBody
          ? stripHtml(explicitFullBody)
          : '';
        const explicitSummaryPlain = explicitSummary
          ? stripHtml(explicitSummary)
          : '';
        const explicitFullHasMedia = richMediaPattern.test(explicitFullBody);
        const explicitSummaryHasMedia = richMediaPattern.test(explicitSummary);
        const duplicatesSummaryTeaser =
          explicitFullBody.length > 0 &&
          explicitSummary.length > 0 &&
          explicitFullPlain === explicitSummaryPlain &&
          (!explicitFullHasMedia || explicitSummaryHasMedia);
        const hasExplicitFullBody =
          explicitFullBody.length > 0 &&
          !duplicatesSummaryTeaser &&
          (explicitFullPlain.length > 0 || explicitFullHasMedia);
        const contentPlain =
          content === explicitFullBody
            ? explicitFullPlain
            : content === explicitSummary
              ? explicitSummaryPlain
              : content
                ? stripHtml(content)
                : '';
        const summaryPlain =
          summary === explicitSummary
            ? explicitSummaryPlain
            : summary === content
              ? contentPlain
              : summary
                ? stripHtml(summary)
                : '';
        const hasAnyBody =
          hasExplicitFullBody ||
          contentPlain.length > 0 ||
          summaryPlain.length > 0 ||
          richMediaPattern.test(content) ||
          richMediaPattern.test(summary);

        const identifier = coerceText(item.guid) || coerceText(item.id);
        const directUrl =
          safeHttpUrl(extractXmlLink(item.link), finalUrl) ||
          safeHttpUrl(item['rdf:about'], finalUrl);
        const fallbackBase =
          (typeof item.baseUrl === 'string' && item.baseUrl) ||
          directUrl ||
          finalUrl;
        const safeUrl =
          directUrl ||
          pickEnclosureFallbackUrl(
            item.enclosure,
            item.enclosures,
            fallbackBase,
          ) ||
          (/^https?:\/\//i.test(identifier)
            ? safeHttpUrl(identifier, finalUrl)
            : '');
        if (!safeUrl) return null;
        const itemBase =
          (typeof item.baseUrl === 'string' && item.baseUrl) ||
          safeUrl ||
          finalUrl;
        const summaryBase =
          (typeof item.summaryBase === 'string' && item.summaryBase) ||
          itemBase;
        const contentBase =
          (typeof item.contentBase === 'string' && item.contentBase) ||
          itemBase;
        const mediaBase = pickedMedia.baseUrl || itemBase;

        // Fallback: extract first valid img src from HTML content
        if (!imageUrl) {
          imageUrl = extractFirstImgSrc(content, mediaBase);
        }

        const safeImageUrl = safeHttpUrl(imageUrl, mediaBase);
        const rawItunesDuration =
          item.itunesDuration ??
          item['itunes:duration'] ??
          (item.itunes as { duration?: unknown } | undefined)?.duration;
        const primaryEnclosure = pickPrimaryEnclosure({
          enclosure: item.enclosure,
          enclosures: item.enclosures,
          mediaContent: item.mediaContent,
          mediaGroup: item.mediaGroup,
          itunesDuration:
            typeof rawItunesDuration === 'object' &&
            rawItunesDuration !== null &&
            '_' in rawItunesDuration
              ? (rawItunesDuration as { _?: unknown })._
              : rawItunesDuration,
          itemBase,
        });
        const podcastChapters = extractPodcastChapters(
          item.podcastChapters ?? item['podcast:chapters'],
          itemBase,
        );
        const podcastTranscript = extractPodcastTranscript(
          item.podcastTranscript ?? item['podcast:transcript'],
          itemBase,
        );
        const externalUrl = safeHttpUrl(item.externalUrl, finalUrl);
        const resolvedExternalUrl =
          externalUrl && !areEquivalentTargetUrls(externalUrl, safeUrl)
            ? externalUrl
            : undefined;
        const commentsUrl = safeCommentsHttpUrl(
          item.commentsUrl ?? item.comments,
          finalUrl,
        );
        const isRedditAtomLinkPost =
          format === 'atom' &&
          Boolean(resolvedExternalUrl) &&
          isRedditUrl(safeUrl);
        const resolvedBodyOrigin: ArticleBodyOrigin = (() => {
          if (!hasAnyBody) return 'empty';
          if (isRedditAtomLinkPost) return 'summary';
          if (explicitFullBody.length > 0) {
            const inferred = inferBodyOriginFromText(
              explicitSummary,
              explicitFullBody,
              {
                summaryPlain: explicitSummaryPlain,
                contentPlain: explicitFullPlain,
              },
            );
            return inferred === 'empty' ? 'summary' : inferred;
          }
          if (format === 'rss') {
            const inferred = inferBodyOriginFromText(explicitSummary, content, {
              summaryPlain: explicitSummaryPlain,
              contentPlain,
            });
            return inferred === 'empty' ? 'summary' : inferred;
          }
          return 'summary';
        })();

        const author =
          (
            coerceText(item.creator) ||
            coerceText(item.author) ||
            coerceText(item['dc:creator'])
          ).slice(0, MAX_AUTHOR_LENGTH) || undefined;

        return attachLazySanitizedBodies(
          {
            guid: identifier || undefined,
            url: safeUrl,
            title: deriveItemHeadline({
              title: coerceText(item.title),
              summaryHtml: summary,
              contentHtml: content,
              summaryPlain,
              contentPlain,
              author,
              url: safeUrl,
            }),
            author,
            bodyOrigin: resolvedBodyOrigin,
            imageUrl: safeImageUrl || undefined,
            enclosureUrl: primaryEnclosure.enclosureUrl,
            enclosureType: primaryEnclosure.enclosureType,
            enclosureKind: primaryEnclosure.enclosureKind,
            enclosureLength: primaryEnclosure.enclosureLength,
            enclosureDurationSeconds: primaryEnclosure.enclosureDurationSeconds,
            enclosureChaptersUrl: podcastChapters.enclosureChaptersUrl,
            enclosureChaptersType: podcastChapters.enclosureChaptersType,
            enclosureTranscriptUrl: podcastTranscript.enclosureTranscriptUrl,
            enclosureTranscriptType: podcastTranscript.enclosureTranscriptType,
            externalUrl: resolvedExternalUrl,
            commentsUrl: commentsUrl || undefined,
            language:
              normalizeBcp47Tag(coerceText(item.language)) ??
              normalizeBcp47Tag(coerceText(item.dcLanguage)) ??
              normalizeBcp47Tag(coerceText(item['dc:language'])) ??
              undefined,
            categories: normalizeTextArray(item.categories),
            publishedAt: parsePublicationDate(
              item.pubDate,
              item.isoDate,
              item.dcDate,
              item['dc:date'],
            ),
          },
          {
            rawSummary: summary,
            summaryBase,
            rawContent: content,
            contentBase,
          },
        );
      })
      .filter((item): item is FetchedItem => Boolean(item));

    const coercedTitle = coerceText(result.title) || undefined;
    const coercedDescription = coerceText(result.description) || undefined;
    const channelLink = extractXmlLink(result.link);
    const channelImageUrl =
      extractXmlLink(result.image?.url) || coerceText(result.image?.url);
    const feedLanguage =
      normalizeBcp47Tag(coerceText(result.language)) ??
      normalizeBcp47Tag(coerceText(result.dcLanguage)) ??
      normalizeBcp47Tag(coerceText(result['dc:language'])) ??
      undefined;
    const feedBlogrollUrl =
      normalizePublicBlogrollUrl(result['source:blogroll'], finalUrl) ??
      extractBlogrollCandidatesFromLinkHeader(
        response.headers.get('link'),
        finalUrl,
      ).candidates[0] ??
      discoveredFallbackBlogrollUrl;
    const feedNextPageUrl =
      safeHttpUrl(result.nextPageUrl, finalUrl) ||
      extractPaginationUrlFromLinkHeader(
        response.headers.get('link'),
        finalUrl,
      ) ||
      undefined;

    let effectiveSubscriptionUrl = subscriptionUrl;
    if (options.discover || options.adoptSelfLink) {
      const candidateSelfUrl = resolveCanonicalSelfSubscriptionUrl({
        rawSelfUrl: result.selfUrl,
        parsedUrl,
        finalUrl,
        permanentRedirect,
      });
      if (
        candidateSelfUrl &&
        normalizeFeedSourceUrl(candidateSelfUrl) !==
          normalizeFeedSourceUrl(subscriptionUrl) &&
        !overallDeadline.aborted
      ) {
        const initialOriginMatches = (() => {
          try {
            return new URL(finalUrl).origin === parsedUrl.origin;
          } catch {
            return false;
          }
        })();
        const candidateMatchesInitialOrigin = (() => {
          try {
            return new URL(candidateSelfUrl).origin === parsedUrl.origin;
          } catch {
            return false;
          }
        })();
        const forwardSensitiveHeaders =
          initialOriginMatches && candidateMatchesInitialOrigin;
        const verificationDeadline = AbortSignal.any([
          overallDeadline,
          AbortSignal.timeout(10000),
        ]);
        const verified = await fetchFeed(candidateSelfUrl, {
          discover: false,
          adoptSelfLink: false,
          deadline: verificationDeadline,
          proxyBaseUrl: options.proxyBaseUrl,
          ...(options.userAgent ? { userAgent: options.userAgent } : {}),
          ...(forwardSensitiveHeaders && options.authorization
            ? { authorization: options.authorization }
            : {}),
          ...(forwardSensitiveHeaders && options.cookie
            ? { cookie: options.cookie }
            : {}),
          ...(forwardSensitiveHeaders && options.customHeaders
            ? { customHeaders: options.customHeaders }
            : {}),
        });
        if (
          matchesVerifiedFeedIdentity(
            { format, title: coercedTitle, items },
            verified,
          )
        ) {
          effectiveSubscriptionUrl = candidateSelfUrl;
        }
      }
    }

    return {
      success: true,
      subscriptionUrl: effectiveSubscriptionUrl,
      permanentRedirect,
      ...(permanentRedirectUrl ? { permanentRedirectUrl } : {}),
      httpStatus: response.status,
      title: coercedTitle,
      description: coercedDescription,
      link: safeHttpUrl(channelLink, finalUrl) || undefined,
      imageUrl: safeHttpUrl(channelImageUrl, finalUrl) || undefined,
      ...(feedLanguage ? { language: feedLanguage } : {}),
      ...(feedBlogrollUrl ? { blogrollUrl: feedBlogrollUrl } : {}),
      ...(feedNextPageUrl ? { nextPageUrl: feedNextPageUrl } : {}),
      format,
      items,
      etag: newEtag,
      lastModified: newLastModified,
    };
  } catch (err: unknown) {
    return buildCaughtFetchErrorResult(err, 'Unknown fetch error');
  }
}
