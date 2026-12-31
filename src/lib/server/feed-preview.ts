import type {
  FeedPreviewCandidate,
  FeedPreviewFormat,
  FeedPreviewSampleItem,
} from '#lib/feed-preview.ts';
import { sanitizeExternalHttpUrl as sanitizeExternalHttpUrlOrNull } from '#lib/redirect-banner.ts';
import { getDb } from '#lib/server/db/index.ts';
import {
  buildFeedAuthCacheFingerprint,
  extractFeedUrlCredentials,
  getHttpOrigin,
  isSameHttpOrigin,
  redactUrlCredentials,
  resolvePlainFeedOutboundHeaders,
  validateFeedAuthPassword,
  validateFeedAuthUsername,
  validateNoConflictingAuthorization,
  type FeedAuthField,
  type ResolvedFeedOutboundHeaders,
  type ValidatedFeedAuthRequestFields,
} from '#lib/server/feed-auth.ts';
import {
  findExistingRedditFeedId,
  normalizeFeedInputUrl,
  normalizeFeedUrl,
  type DiscoveredFeedSource,
} from '#lib/server/feed-management.ts';
import { validatePublicUrl } from '#lib/server/network.ts';
import type {
  FeedFormat,
  FetchedItem,
  FetchResult,
} from '#lib/server/feed/fetcher.ts';
import { coerceText, stripHtml } from '#lib/server/normalization.ts';
import { isRedditUrl, normalizeRedditUrl } from '#lib/server/sources/reddit.ts';
import { deriveItemHeadline } from '#lib/utils/headline.ts';

export const PREVIEW_CACHE_TTL_MS = 5 * 60 * 1000;
export const PREVIEW_CACHE_MAX_ENTRIES = 50;
const PREVIEW_SAMPLE_ITEMS_LIMIT = 5;
const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_PREVIEW_DESCRIPTION_LENGTH = 280;
const MAX_PREVIEW_HEADLINE_LENGTH = 200;

export type CachedPreviewStream = {
  sourceType: 'reddit' | 'rss' | 'web_scrape';
  normalizedUrl: string;
  redirectedFromUrl?: string | null;
  sourceMetadata: string;
  useProxy: boolean;
  autoEnabledProxy: boolean;
  hasStreamTitle?: boolean;
  isMultiDiscoverySelfLink?: boolean;
  fetchResult: FetchResult;
  defaultTitle: string;
  format: FeedFormat | 'reddit' | 'web_scrape';
  cachedAt: number;
  expiresAt: number;
};

export type CachedPreviewDiscoveryCandidate = {
  url: string;
  redirectedFromUrl?: string;
  title: string;
  streamLabel?: string;
  type: FeedPreviewFormat;
  format: FeedPreviewFormat;
  mimeType?: string;
  siteUrl?: string;
  blogrollUrl?: string;
  description?: string;
  hasStreamTitle?: boolean;
};

export type CachedPreviewDiscovery = {
  requestedUrl: string;
  blogrollUrl?: string;
  candidates: CachedPreviewDiscoveryCandidate[];
  useProxy: boolean;
  autoEnabledProxy: boolean;
  cachedAt: number;
  expiresAt: number;
};

export type CandidateAuthContext = {
  cleanUrl: string;
  authUsername: string;
  authPassword: string;
  cookieHeader: string;
  userAgent: string;
  customHeaders: Record<string, string>;
  outboundHeaders: ResolvedFeedOutboundHeaders;
  authFingerprint: string;
  hadEmbeddedCredentials: boolean;
  embeddedUsername: string;
  embeddedPassword: string;
  leftOriginScope: boolean;
};

type CacheRecord = {
  stream: CachedPreviewStream;
  aliases: string[];
};

const previewDiscoveryCache = new Map<string, CachedPreviewDiscovery>();
const previewStreamCache = new Map<string, CacheRecord>();
const aliasToCanonicalKey = new Map<string, string>();

export function parseFeedOriginScopeUrl(
  rawOriginUrl: unknown,
  options: { invalidUrlError?: string } = {},
):
  | { valid: true; originScopeUrl: string | null }
  | { valid: false; error: string; field: 'url' } {
  if (rawOriginUrl === undefined || rawOriginUrl === null) {
    return { valid: true, originScopeUrl: null };
  }
  if (typeof rawOriginUrl !== 'string') {
    return {
      valid: false,
      error: 'origin_url must be a string',
      field: 'url',
    };
  }
  if (!rawOriginUrl.trim()) {
    return { valid: true, originScopeUrl: null };
  }
  const cleanOrigin = extractFeedUrlCredentials(
    normalizeFeedInputUrl(rawOriginUrl),
  ).cleanUrl;
  if (!getHttpOrigin(cleanOrigin)) {
    return {
      valid: false,
      error:
        options.invalidUrlError ??
        'Only public http/https feed URLs are supported',
      field: 'url',
    };
  }
  return { valid: true, originScopeUrl: cleanOrigin };
}

export function resolveCandidateAuthContext(
  rawUrl: string,
  authFields: ValidatedFeedAuthRequestFields,
  originScopeUrl: string | null,
  options: { invalidUrlError?: string } = {},
):
  | { valid: true; context: CandidateAuthContext }
  | { valid: false; error: string; field: FeedAuthField | 'url' } {
  const extracted = extractFeedUrlCredentials(normalizeFeedInputUrl(rawUrl));
  let cleanUrl: string;
  try {
    cleanUrl = normalizeFeedUrl(validatePublicUrl(extracted.cleanUrl).href);
  } catch {
    return {
      valid: false,
      error:
        options.invalidUrlError ??
        'Only public http/https feed URLs are supported',
      field: 'url',
    };
  }

  const urlUsernameValidation = validateFeedAuthUsername(extracted.username);
  if (!urlUsernameValidation.valid) {
    return {
      valid: false,
      error: urlUsernameValidation.error,
      field: 'auth_username',
    };
  }
  const urlPasswordValidation = validateFeedAuthPassword(extracted.password);
  if (!urlPasswordValidation.valid) {
    return {
      valid: false,
      error: urlPasswordValidation.error,
      field: 'auth_password',
    };
  }

  const leftOriginScope = Boolean(
    originScopeUrl && !isSameFeedAuthScope(cleanUrl, originScopeUrl),
  );
  const allowOriginSensitive = !leftOriginScope;
  const authUsername = !allowOriginSensitive
    ? ''
    : authFields.explicitUsernameProvided
      ? authFields.authUsername
      : urlUsernameValidation.value || authFields.authUsername;
  const authPassword = !allowOriginSensitive
    ? ''
    : authFields.explicitPasswordProvided
      ? authFields.authPassword
      : urlPasswordValidation.value || authFields.authPassword;
  const cookieHeader = allowOriginSensitive ? authFields.cookieHeader : '';
  const customHeaders = allowOriginSensitive ? authFields.customHeaders : {};
  const userAgent = authFields.userAgent;

  const conflictCheck = validateNoConflictingAuthorization({
    authUsername,
    authPassword,
    customHeaders,
  });
  if (!conflictCheck.valid) {
    return {
      valid: false,
      error: conflictCheck.error,
      field: conflictCheck.field,
    };
  }

  const outboundHeaders = resolvePlainFeedOutboundHeaders({
    authUsername,
    authPassword,
    cookieHeader,
    userAgent,
    customHeaders,
  });

  return {
    valid: true,
    context: {
      cleanUrl,
      authUsername,
      authPassword,
      cookieHeader,
      userAgent,
      customHeaders,
      outboundHeaders,
      authFingerprint: buildFeedAuthCacheFingerprint(outboundHeaders),
      hadEmbeddedCredentials: extracted.hadEmbeddedCredentials,
      embeddedUsername: urlUsernameValidation.value,
      embeddedPassword: urlPasswordValidation.value,
      leftOriginScope,
    },
  };
}

export function scopePersistedStreamCredentials(
  context: CandidateAuthContext,
  resolvedNormalizedUrl: string,
  originScopeUrl: string | null = null,
): {
  authUsername: string;
  authPassword: string;
  cookieHeader: string;
  userAgent: string;
  customHeaders: Record<string, string>;
} {
  const sameOrigin =
    isSameFeedAuthScope(resolvedNormalizedUrl, context.cleanUrl) &&
    (!originScopeUrl ||
      isSameFeedAuthScope(resolvedNormalizedUrl, originScopeUrl));
  return {
    authUsername: sameOrigin ? context.authUsername : '',
    authPassword: sameOrigin ? context.authPassword : '',
    cookieHeader: sameOrigin ? context.cookieHeader : '',
    userAgent: context.userAgent,
    customHeaders: sameOrigin ? context.customHeaders : {},
  };
}

export function isSameFeedAuthScope(
  candidateUrl: string | null | undefined,
  referenceUrl: string | null | undefined,
): boolean {
  if (!candidateUrl || !referenceUrl) return false;
  if (isSameHttpOrigin(candidateUrl, referenceUrl)) return true;
  if (!isRedditUrl(candidateUrl) || !isRedditUrl(referenceUrl)) return false;
  try {
    const candidateParsed = new URL(candidateUrl);
    const referenceParsed = new URL(referenceUrl);
    if (
      referenceParsed.protocol === 'https:' &&
      candidateParsed.protocol !== 'https:'
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function buildCacheKey(
  url: string,
  proxyBaseUrl?: string,
  authFingerprint = '',
): string {
  const baseKey = `${proxyBaseUrl?.trim() || ''}::${url}`;
  return authFingerprint ? `${baseKey}::${authFingerprint}` : baseKey;
}

function stripDiscoveredFeeds(fetchResult: FetchResult): FetchResult {
  if (!fetchResult.discoveredFeeds) return fetchResult;
  const { discoveredFeeds: _omit, ...rest } = fetchResult;
  return rest;
}

function removeCacheRecord(canonicalKey: string): void {
  const existing = previewStreamCache.get(canonicalKey);
  if (!existing) return;
  previewStreamCache.delete(canonicalKey);
  for (const aliasKey of existing.aliases) {
    if (aliasToCanonicalKey.get(aliasKey) === canonicalKey) {
      aliasToCanonicalKey.delete(aliasKey);
    }
  }
}

function pruneExpiredDiscoveryEntries(nowMs: number): void {
  for (const [key, entry] of previewDiscoveryCache) {
    if (entry.expiresAt <= nowMs) {
      previewDiscoveryCache.delete(key);
    }
  }
}

function pruneExpiredPreviewEntries(nowMs: number): void {
  for (const [canonicalKey, record] of previewStreamCache) {
    if (record.stream.expiresAt <= nowMs) {
      removeCacheRecord(canonicalKey);
    }
  }
}

function upsertCachedDiscovery(
  discovery: CachedPreviewDiscovery,
  options: {
    proxyBaseUrl?: string;
    authFingerprint?: string;
    nowMs: number;
  },
): void {
  pruneExpiredDiscoveryEntries(options.nowMs);

  const key = buildCacheKey(
    discovery.requestedUrl,
    options.proxyBaseUrl,
    options.authFingerprint,
  );
  if (previewDiscoveryCache.has(key)) {
    previewDiscoveryCache.delete(key);
  }
  while (previewDiscoveryCache.size >= PREVIEW_CACHE_MAX_ENTRIES) {
    const oldestKey = previewDiscoveryCache.keys().next().value;
    if (oldestKey === undefined) break;
    previewDiscoveryCache.delete(oldestKey);
  }
  previewDiscoveryCache.set(key, discovery);
}

function upsertCachedStream(
  stream: CachedPreviewStream,
  options: {
    proxyBaseUrl?: string;
    authFingerprint?: string;
    aliasUrls?: string[];
    extraAliasKeys?: string[];
    nowMs: number;
  },
): void {
  pruneExpiredPreviewEntries(options.nowMs);

  const canonicalKey = buildCacheKey(
    stream.normalizedUrl,
    options.proxyBaseUrl,
    options.authFingerprint,
  );
  if (previewStreamCache.has(canonicalKey)) {
    removeCacheRecord(canonicalKey);
  }

  const aliases: string[] = [canonicalKey];
  for (const aliasUrl of options.aliasUrls ?? []) {
    if (!aliasUrl) continue;
    const aliasKey = buildCacheKey(
      aliasUrl,
      options.proxyBaseUrl,
      options.authFingerprint,
    );
    if (!aliases.includes(aliasKey)) {
      aliases.push(aliasKey);
    }
  }
  for (const extraAliasKey of options.extraAliasKeys ?? []) {
    if (extraAliasKey && !aliases.includes(extraAliasKey)) {
      aliases.push(extraAliasKey);
    }
  }

  while (previewStreamCache.size >= PREVIEW_CACHE_MAX_ENTRIES) {
    const oldestKey = previewStreamCache.keys().next().value;
    if (oldestKey === undefined) break;
    removeCacheRecord(oldestKey);
  }

  previewStreamCache.set(canonicalKey, { stream, aliases });
  for (const aliasKey of aliases) {
    aliasToCanonicalKey.set(aliasKey, canonicalKey);
  }
}

export function cacheDiscoveredFeedPreview(input: {
  requestedUrl: string;
  discovered: Extract<DiscoveredFeedSource, { ok: true }>;
  proxyBaseUrl?: string;
  outboundHeaders?: {
    authorization?: string;
    cookie?: string;
    userAgent?: string;
    customHeaders?: Record<string, string>;
  };
  authFingerprint?: string;
  nowMs?: number;
}): void {
  const nowMs = input.nowMs ?? Date.now();
  const expiresAt = nowMs + PREVIEW_CACHE_TTL_MS;
  const { discovered, proxyBaseUrl } = input;
  const cleanRequestedUrl = redactUrlCredentials(input.requestedUrl);
  const fullFingerprint =
    input.authFingerprint ??
    buildFeedAuthCacheFingerprint(input.outboundHeaders);
  const nonSensitiveFingerprint =
    input.authFingerprint ??
    buildFeedAuthCacheFingerprint({
      userAgent: input.outboundHeaders?.userAgent,
    });

  if (
    discovered.sourceType === 'reddit' ||
    discovered.sourceType === 'web_scrape'
  ) {
    upsertCachedStream(
      {
        sourceType: discovered.sourceType,
        normalizedUrl: redactUrlCredentials(discovered.normalizedUrl),
        sourceMetadata: discovered.sourceMetadata,
        useProxy: discovered.useProxy,
        autoEnabledProxy: discovered.autoEnabledProxy,
        fetchResult: stripDiscoveredFeeds(discovered.fetchResult),
        defaultTitle: discovered.defaultTitle,
        format: discovered.sourceType,
        cachedAt: nowMs,
        expiresAt,
      },
      {
        proxyBaseUrl,
        authFingerprint: fullFingerprint,
        aliasUrls: [cleanRequestedUrl],
        nowMs,
      },
    );
    return;
  }

  const normalizedRequestedUrl = normalizeFeedUrl(cleanRequestedUrl);
  const singleStream = discovered.candidates.length === 1;
  if (!singleStream) {
    const cleanDiscoveryBlogrollUrl = discovered.blogrollUrl
      ? redactUrlCredentials(discovered.blogrollUrl)
      : undefined;
    upsertCachedDiscovery(
      {
        requestedUrl: normalizedRequestedUrl,
        ...(cleanDiscoveryBlogrollUrl
          ? { blogrollUrl: cleanDiscoveryBlogrollUrl }
          : {}),
        candidates: discovered.candidates.map((candidate) => {
          const cleanCandidateUrl = redactUrlCredentials(candidate.url);
          const cleanCandidateBlogrollUrl =
            candidate.blogrollUrl ?? candidate.fetchResult.blogrollUrl;
          return {
            url: cleanCandidateUrl,
            ...(candidate.redirectedFromUrl
              ? {
                  redirectedFromUrl: redactUrlCredentials(
                    candidate.redirectedFromUrl,
                  ),
                }
              : {}),
            title:
              candidate.title === candidate.url
                ? cleanCandidateUrl
                : candidate.title,
            ...(candidate.streamLabel
              ? { streamLabel: candidate.streamLabel }
              : {}),
            type: candidate.type,
            format: candidate.format,
            ...(candidate.mimeType ? { mimeType: candidate.mimeType } : {}),
            ...(candidate.siteUrl
              ? { siteUrl: redactUrlCredentials(candidate.siteUrl) }
              : {}),
            ...(cleanCandidateBlogrollUrl
              ? { blogrollUrl: redactUrlCredentials(cleanCandidateBlogrollUrl) }
              : {}),
            ...(candidate.description
              ? { description: candidate.description }
              : {}),
            ...(candidate.hasStreamTitle ? { hasStreamTitle: true } : {}),
          };
        }),
        useProxy: discovered.useProxy,
        autoEnabledProxy: discovered.autoEnabledProxy,
        cachedAt: nowMs,
        expiresAt,
      },
      {
        proxyBaseUrl,
        authFingerprint: fullFingerprint,
        nowMs,
      },
    );
  }

  const hasSensitiveOutbound = Boolean(
    input.outboundHeaders?.authorization ||
    input.outboundHeaders?.cookie ||
    input.outboundHeaders?.customHeaders,
  );
  for (const candidate of discovered.candidates) {
    const cleanCandidateUrl = redactUrlCredentials(candidate.url);
    const normalizedCandidateUrl = normalizeFeedUrl(cleanCandidateUrl);
    const candidateFeedTitle = coerceText(candidate.fetchResult.title);
    const defaultTitle = candidate.hasStreamTitle
      ? candidate.title
      : candidateFeedTitle ||
        (candidate.title !== candidate.url ? candidate.title : '');
    const usedSensitive =
      input.authFingerprint !== undefined
        ? true
        : hasSensitiveOutbound
          ? (candidate.usedSensitiveAuthHeaders ??
            isSameFeedAuthScope(cleanCandidateUrl, cleanRequestedUrl))
          : false;
    const candidateFingerprint = usedSensitive
      ? fullFingerprint
      : nonSensitiveFingerprint;
    upsertCachedStream(
      {
        sourceType: 'rss',
        normalizedUrl: cleanCandidateUrl,
        redirectedFromUrl: candidate.redirectedFromUrl ?? null,
        sourceMetadata: '{}',
        useProxy: candidate.useProxy,
        autoEnabledProxy: candidate.autoEnabledProxy,
        hasStreamTitle: candidate.hasStreamTitle,
        ...(!singleStream && normalizedCandidateUrl === normalizedRequestedUrl
          ? { isMultiDiscoverySelfLink: true }
          : {}),
        fetchResult: stripDiscoveredFeeds(candidate.fetchResult),
        defaultTitle,
        format: candidate.format,
        cachedAt: nowMs,
        expiresAt,
      },
      {
        proxyBaseUrl,
        authFingerprint: candidateFingerprint,
        aliasUrls:
          singleStream && candidateFingerprint === fullFingerprint
            ? [cleanRequestedUrl]
            : [],
        extraAliasKeys:
          singleStream &&
          candidateFingerprint !== fullFingerprint &&
          cleanRequestedUrl
            ? [buildCacheKey(cleanRequestedUrl, proxyBaseUrl, fullFingerprint)]
            : [],
        nowMs,
      },
    );
  }
}

export function getCachedFeedDiscovery(
  url: string,
  proxyBaseUrl?: string,
  nowMs = Date.now(),
  authFingerprint = '',
): CachedPreviewDiscovery | null {
  pruneExpiredDiscoveryEntries(nowMs);

  const normalizedInput = normalizeFeedUrl(redactUrlCredentials(url));
  const key = buildCacheKey(normalizedInput, proxyBaseUrl, authFingerprint);
  const record = previewDiscoveryCache.get(key);
  if (!record) return null;
  if (record.expiresAt <= nowMs) {
    previewDiscoveryCache.delete(key);
    return null;
  }
  // Refresh LRU order on hit
  previewDiscoveryCache.delete(key);
  previewDiscoveryCache.set(key, record);
  return record;
}

export function getCachedFeedPreview(
  url: string,
  proxyBaseUrl?: string,
  nowMs = Date.now(),
  authFingerprint = '',
  options: { discover?: boolean } = {},
): CachedPreviewStream | null {
  pruneExpiredPreviewEntries(nowMs);

  const normalizedInput = normalizeFeedUrl(redactUrlCredentials(url));
  const lookupUrls = [normalizedInput];
  if (isRedditUrl(normalizedInput)) {
    const redditCanonical = normalizeRedditUrl(normalizedInput).normalizedUrl;
    if (!lookupUrls.includes(redditCanonical)) {
      lookupUrls.push(redditCanonical);
    }
  }

  for (const lookupUrl of lookupUrls) {
    const aliasKey = buildCacheKey(lookupUrl, proxyBaseUrl, authFingerprint);
    const canonicalKey = aliasToCanonicalKey.get(aliasKey);
    if (!canonicalKey) continue;
    const record = previewStreamCache.get(canonicalKey);
    if (!record) {
      aliasToCanonicalKey.delete(aliasKey);
      continue;
    }
    if (record.stream.expiresAt <= nowMs) {
      removeCacheRecord(canonicalKey);
      continue;
    }
    if (options.discover && record.stream.isMultiDiscoverySelfLink) {
      continue;
    }
    // Refresh LRU order on hit
    previewStreamCache.delete(canonicalKey);
    previewStreamCache.set(canonicalKey, record);
    return record.stream;
  }

  return null;
}

export function deleteCachedFeedPreview(
  url: string,
  proxyBaseUrl?: string,
  authFingerprint?: string,
): void {
  const normalizedInput = normalizeFeedUrl(redactUrlCredentials(url));
  const lookupUrls = [normalizedInput];
  if (isRedditUrl(normalizedInput)) {
    const redditCanonical = normalizeRedditUrl(normalizedInput).normalizedUrl;
    if (!lookupUrls.includes(redditCanonical)) {
      lookupUrls.push(redditCanonical);
    }
  }
  const matchingCanonicalKeys = new Set<string>();
  for (const lookupUrl of lookupUrls) {
    const baseKey = buildCacheKey(lookupUrl, proxyBaseUrl);
    const exactKey = buildCacheKey(lookupUrl, proxyBaseUrl, authFingerprint);
    for (const candidateAlias of [baseKey, exactKey]) {
      const canonicalKey =
        aliasToCanonicalKey.get(candidateAlias) ?? candidateAlias;
      if (previewStreamCache.has(canonicalKey)) {
        matchingCanonicalKeys.add(canonicalKey);
      }
    }
    const prefix = `${baseKey}::`;
    for (const [aliasKey, canonicalKey] of aliasToCanonicalKey) {
      if (aliasKey === baseKey || aliasKey.startsWith(prefix)) {
        matchingCanonicalKeys.add(canonicalKey);
      }
    }
  }
  for (const canonicalKey of matchingCanonicalKeys) {
    removeCacheRecord(canonicalKey);
  }
}

export function clearFeedPreviewCache(): void {
  previewDiscoveryCache.clear();
  previewStreamCache.clear();
  aliasToCanonicalKey.clear();
}

function sanitizeExternalHttpUrl(rawUrl: unknown): string {
  return sanitizeExternalHttpUrlOrNull(rawUrl) ?? '';
}

function cleanPreviewText(raw: unknown, maxLength: number): string {
  const text = stripHtml(coerceText(raw));
  if (!text) return '';
  return text.length > maxLength
    ? `${text.slice(0, maxLength - 1).trimEnd()}…`
    : text;
}

function readValidTimestamp(date: Date | undefined): number | null {
  if (!(date instanceof Date)) return null;
  const ms = date.getTime();
  return Number.isFinite(ms) ? ms : null;
}

function computeStreamActivity(
  items: FetchedItem[],
  nowMs: number,
): {
  totalItems: number;
  latestPostAt: number | null;
  recentPostCount30d: number;
  postsPerWeek: number;
  hasPublishDates: boolean;
  isDormant: boolean;
  sampleItems: FeedPreviewSampleItem[];
} {
  const totalItems = items.length;
  const cutoffMs = nowMs - THIRTY_DAYS_MS;

  const indexed = items.map((item, index) => ({
    item,
    index,
    publishedAtMs: readValidTimestamp(item.publishedAt),
  }));

  let latestPostAt: number | null = null;
  let datedCount = 0;
  let recentPostCount30d = 0;

  for (const entry of indexed) {
    if (entry.publishedAtMs === null) continue;
    datedCount += 1;
    if (latestPostAt === null || entry.publishedAtMs > latestPostAt) {
      latestPostAt = entry.publishedAtMs;
    }
    if (entry.publishedAtMs >= cutoffMs) {
      recentPostCount30d += 1;
    }
  }

  const hasPublishDates = datedCount > 0;
  const postsPerWeek =
    recentPostCount30d > 0
      ? Math.round(((recentPostCount30d * 7) / 30) * 10) / 10
      : 0;
  const isDormant =
    totalItems === 0 || (hasPublishDates && recentPostCount30d === 0);

  const sortedForSample = [...indexed].sort((left, right) => {
    if (left.publishedAtMs !== null && right.publishedAtMs !== null) {
      if (right.publishedAtMs !== left.publishedAtMs) {
        return right.publishedAtMs - left.publishedAtMs;
      }
      return left.index - right.index;
    }
    if (left.publishedAtMs !== null) return -1;
    if (right.publishedAtMs !== null) return 1;
    return left.index - right.index;
  });

  const sampleItems: FeedPreviewSampleItem[] = sortedForSample
    .slice(0, PREVIEW_SAMPLE_ITEMS_LIMIT)
    .map(({ item, publishedAtMs }) => {
      const cleanedTitle = cleanPreviewText(
        item.title,
        MAX_PREVIEW_HEADLINE_LENGTH,
      );
      const previewTitle =
        cleanedTitle && cleanedTitle !== 'Untitled'
          ? cleanedTitle
          : deriveItemHeadline({
              title: '',
              summaryHtml: item.summary,
              contentHtml: item.content,
              author: item.author,
              url: item.url,
            });
      return {
        title: previewTitle,
        url: sanitizeExternalHttpUrl(item.url),
        publishedAt: publishedAtMs,
      };
    });

  return {
    totalItems,
    latestPostAt,
    recentPostCount30d,
    postsPerWeek,
    hasPublishDates,
    isDormant,
    sampleItems,
  };
}

function findSingleUrlFeedMatchId(
  rawUrl: string,
  db: ReturnType<typeof getDb>,
  excludeFeedId: string | null,
): string | null {
  const clean = redactUrlCredentials(rawUrl.trim());
  if (!clean) return null;
  if (isRedditUrl(clean)) {
    return findExistingRedditFeedId(
      normalizeRedditUrl(clean).normalizedUrl,
      db,
      excludeFeedId ? { excludeFeedId } : {},
    );
  }
  const normalized = normalizeFeedUrl(clean);
  const directRow = (
    excludeFeedId
      ? db
          .prepare('SELECT id FROM feeds WHERE url = ? AND id != ? LIMIT 1')
          .get(normalized, excludeFeedId)
      : db.prepare('SELECT id FROM feeds WHERE url = ? LIMIT 1').get(normalized)
  ) as { id: string } | undefined;
  if (directRow) return directRow.id;

  const redirectedRow = (
    excludeFeedId
      ? db
          .prepare(
            'SELECT id FROM feeds WHERE redirected_from_url = ? AND id != ? LIMIT 1',
          )
          .get(normalized, excludeFeedId)
      : db
          .prepare('SELECT id FROM feeds WHERE redirected_from_url = ? LIMIT 1')
          .get(normalized)
  ) as { id: string } | undefined;
  return redirectedRow?.id ?? null;
}

export function findExistingSubscribedFeedId(
  candidateUrl: string,
  db = getDb(),
  options: {
    excludeFeedId?: string;
    redirectedFromUrl?: string | null;
  } = {},
): string | null {
  const excludeFeedId = options.excludeFeedId?.trim() || null;
  const directMatch = findSingleUrlFeedMatchId(candidateUrl, db, excludeFeedId);
  if (directMatch) return directMatch;

  if (options.redirectedFromUrl?.trim()) {
    return findSingleUrlFeedMatchId(
      options.redirectedFromUrl,
      db,
      excludeFeedId,
    );
  }
  return null;
}

type MatchedSubscribedFeed = {
  feedId: string;
  enabled: boolean;
  pollSuspendedReason: string | null;
};

function readSubscribedFeedMetadataById(
  feedId: string | null,
  db: ReturnType<typeof getDb>,
): MatchedSubscribedFeed | null {
  if (!feedId) return null;
  const row = db
    .prepare(
      'SELECT id, enabled, poll_suspended_reason FROM feeds WHERE id = ? LIMIT 1',
    )
    .get(feedId) as
    | {
        id: string;
        enabled: number | null;
        poll_suspended_reason: string | null;
      }
    | undefined;
  if (!row) return null;
  return {
    feedId: row.id,
    enabled: Boolean(row.enabled),
    pollSuspendedReason: row.poll_suspended_reason ?? null,
  };
}

function collectExistingNonRedditFeeds(
  candidateUrls: readonly string[],
  db: ReturnType<typeof getDb>,
  excludeFeedId: string | null,
): Map<string, MatchedSubscribedFeed> {
  const normalizedUrls = Array.from(
    new Set(
      candidateUrls
        .map((entry) => normalizeFeedUrl(redactUrlCredentials(entry)))
        .filter((entry) => Boolean(entry) && !isRedditUrl(entry)),
    ),
  );
  const existing = new Map<string, MatchedSubscribedFeed>();
  if (normalizedUrls.length === 0) return existing;

  const placeholders = normalizedUrls.map(() => '?').join(', ');
  const rows = (
    excludeFeedId
      ? db
          .prepare(
            `SELECT id, url, redirected_from_url, enabled, poll_suspended_reason FROM feeds WHERE id != ? AND (url IN (${placeholders}) OR redirected_from_url IN (${placeholders}))`,
          )
          .all(excludeFeedId, ...normalizedUrls, ...normalizedUrls)
      : db
          .prepare(
            `SELECT id, url, redirected_from_url, enabled, poll_suspended_reason FROM feeds WHERE url IN (${placeholders}) OR redirected_from_url IN (${placeholders})`,
          )
          .all(...normalizedUrls, ...normalizedUrls)
  ) as Array<{
    id: string;
    url: string;
    redirected_from_url: string | null;
    enabled: number | null;
    poll_suspended_reason: string | null;
  }>;
  for (const row of rows) {
    const match: MatchedSubscribedFeed = {
      feedId: row.id,
      enabled: Boolean(row.enabled),
      pollSuspendedReason: row.poll_suspended_reason ?? null,
    };
    if (row.url) existing.set(normalizeFeedUrl(row.url), match);
    if (row.redirected_from_url) {
      existing.set(normalizeFeedUrl(row.redirected_from_url), match);
    }
  }
  return existing;
}

function findMatchedSubscribedFeed(
  rawUrl: string | undefined,
  existingNonRedditFeeds: ReadonlyMap<string, MatchedSubscribedFeed>,
  db: ReturnType<typeof getDb>,
  excludeFeedId: string | null,
): MatchedSubscribedFeed | null {
  if (!rawUrl) return null;
  const cleanUrl = redactUrlCredentials(rawUrl.trim());
  if (!cleanUrl) return null;
  if (isRedditUrl(cleanUrl)) {
    const redditFeedId = findExistingRedditFeedId(
      normalizeRedditUrl(cleanUrl).normalizedUrl,
      db,
      excludeFeedId ? { excludeFeedId } : {},
    );
    return readSubscribedFeedMetadataById(redditFeedId, db);
  }
  return existingNonRedditFeeds.get(normalizeFeedUrl(cleanUrl)) ?? null;
}

export function buildDiscoveredCandidateOptions(
  candidates: ReadonlyArray<{
    url: string;
    redirectedFromUrl?: string;
    title: string;
    streamLabel?: string;
    type: FeedPreviewFormat;
    format: FeedPreviewFormat;
    mimeType?: string;
    siteUrl?: string;
    description?: string;
  }>,
  options: {
    db?: ReturnType<typeof getDb>;
    excludeFeedId?: string;
  } = {},
) {
  const db = options.db ?? getDb();
  const excludeFeedId = options.excludeFeedId?.trim() || null;
  const lookupUrls: string[] = [];
  for (const candidate of candidates) {
    lookupUrls.push(redactUrlCredentials(candidate.url));
    if (candidate.redirectedFromUrl) {
      lookupUrls.push(redactUrlCredentials(candidate.redirectedFromUrl));
    }
  }
  const existingNonRedditFeeds = collectExistingNonRedditFeeds(
    lookupUrls,
    db,
    excludeFeedId,
  );

  return candidates.map((candidate) => {
    const cleanCandidateUrl = redactUrlCredentials(candidate.url);
    const cleanRedirectedFromUrl = candidate.redirectedFromUrl
      ? redactUrlCredentials(candidate.redirectedFromUrl)
      : undefined;
    const matchedFeed =
      findMatchedSubscribedFeed(
        cleanCandidateUrl,
        existingNonRedditFeeds,
        db,
        excludeFeedId,
      ) ??
      findMatchedSubscribedFeed(
        cleanRedirectedFromUrl,
        existingNonRedditFeeds,
        db,
        excludeFeedId,
      );
    const alreadySubscribed = Boolean(matchedFeed);

    return {
      url: cleanCandidateUrl,
      ...(cleanRedirectedFromUrl
        ? { redirectedFromUrl: cleanRedirectedFromUrl }
        : {}),
      title:
        candidate.title === candidate.url ? cleanCandidateUrl : candidate.title,
      ...(candidate.streamLabel ? { streamLabel: candidate.streamLabel } : {}),
      type: candidate.type,
      format: candidate.format,
      ...(candidate.mimeType ? { mimeType: candidate.mimeType } : {}),
      ...(candidate.siteUrl
        ? { siteUrl: redactUrlCredentials(candidate.siteUrl) }
        : {}),
      ...(candidate.description ? { description: candidate.description } : {}),
      alreadySubscribed,
      ...(matchedFeed
        ? {
            feedId: matchedFeed.feedId,
            enabled: matchedFeed.enabled,
            pollSuspendedReason: matchedFeed.pollSuspendedReason,
          }
        : {}),
    };
  });
}

export function annotateFeedSubscriptionStatus<T extends { feedUrl: string }>(
  entries: ReadonlyArray<T>,
  options: {
    db?: ReturnType<typeof getDb>;
    excludeFeedId?: string;
  } = {},
): Array<
  T & {
    alreadySubscribed: boolean;
    feedId?: string;
    enabled?: boolean;
    pollSuspendedReason?: string | null;
  }
> {
  if (entries.length === 0) return [];
  const db = options.db ?? getDb();
  const excludeFeedId = options.excludeFeedId?.trim() || null;
  const lookupUrls = entries.map((entry) =>
    redactUrlCredentials(entry.feedUrl),
  );
  const existingNonRedditFeeds = collectExistingNonRedditFeeds(
    lookupUrls,
    db,
    excludeFeedId,
  );

  return entries.map((entry) => {
    const cleanUrl = redactUrlCredentials(entry.feedUrl);
    const matchedFeed = findMatchedSubscribedFeed(
      cleanUrl,
      existingNonRedditFeeds,
      db,
      excludeFeedId,
    );
    return {
      ...entry,
      alreadySubscribed: Boolean(matchedFeed),
      ...(matchedFeed
        ? {
            feedId: matchedFeed.feedId,
            enabled: matchedFeed.enabled,
            pollSuspendedReason: matchedFeed.pollSuspendedReason,
          }
        : {}),
    };
  });
}

function buildFallbackRedditDescription(sourceMetadataJson: string): string {
  try {
    const meta = JSON.parse(sourceMetadataJson) as {
      subreddit?: string;
      username?: string;
      query?: string;
    };
    if (meta.subreddit) return `Posts from r/${meta.subreddit} on Reddit.`;
    if (meta.username) return `Posts from u/${meta.username} on Reddit.`;
    if (meta.query) return `Reddit search results for "${meta.query}".`;
  } catch {
    // Ignore malformed metadata
  }
  return 'Reddit community feed.';
}

export function buildFeedPreviewCandidates(
  discovered: Extract<DiscoveredFeedSource, { ok: true }>,
  options: {
    db?: ReturnType<typeof getDb>;
    nowMs?: number;
    excludeFeedId?: string;
  } = {},
): FeedPreviewCandidate[] {
  const db = options.db ?? getDb();
  const nowMs = options.nowMs ?? Date.now();
  const excludeFeedId = options.excludeFeedId?.trim() || null;

  if (discovered.sourceType === 'web_scrape') {
    const cleanNormalizedUrl = redactUrlCredentials(discovered.normalizedUrl);
    const activity = computeStreamActivity(discovered.fetchResult.items, nowMs);
    const title =
      cleanPreviewText(discovered.fetchResult.title, 160) ||
      cleanPreviewText(discovered.defaultTitle, 160) ||
      cleanNormalizedUrl;
    const description =
      cleanPreviewText(
        discovered.fetchResult.description,
        MAX_PREVIEW_DESCRIPTION_LENGTH,
      ) || 'Web page scraped with CSS selectors.';
    const siteUrl =
      sanitizeExternalHttpUrl(discovered.fetchResult.link) ||
      sanitizeExternalHttpUrl(cleanNormalizedUrl);
    const matchedFeed = readSubscribedFeedMetadataById(
      findExistingSubscribedFeedId(cleanNormalizedUrl, db, {
        ...(excludeFeedId ? { excludeFeedId } : {}),
      }),
      db,
    );

    return [
      {
        url: cleanNormalizedUrl,
        title,
        description,
        siteUrl,
        format: 'web_scrape',
        type: 'web_scrape',
        ...(discovered.matchedCount !== undefined
          ? { matchedCount: discovered.matchedCount }
          : {}),
        alreadySubscribed: Boolean(matchedFeed),
        ...(matchedFeed
          ? {
              feedId: matchedFeed.feedId,
              enabled: matchedFeed.enabled,
              pollSuspendedReason: matchedFeed.pollSuspendedReason,
            }
          : {}),
        ...activity,
      },
    ];
  }

  if (discovered.sourceType === 'reddit') {
    const cleanNormalizedUrl = redactUrlCredentials(discovered.normalizedUrl);
    const activity = computeStreamActivity(discovered.fetchResult.items, nowMs);
    const title =
      cleanPreviewText(discovered.fetchResult.title, 160) ||
      cleanPreviewText(discovered.defaultTitle, 160) ||
      cleanNormalizedUrl;
    const description =
      cleanPreviewText(
        discovered.fetchResult.description,
        MAX_PREVIEW_DESCRIPTION_LENGTH,
      ) || buildFallbackRedditDescription(discovered.sourceMetadata);
    const siteUrl =
      sanitizeExternalHttpUrl(discovered.fetchResult.link) ||
      sanitizeExternalHttpUrl(cleanNormalizedUrl);
    const matchedRedditFeed = readSubscribedFeedMetadataById(
      findExistingRedditFeedId(
        cleanNormalizedUrl,
        db,
        excludeFeedId ? { excludeFeedId } : {},
      ),
      db,
    );

    return [
      {
        url: cleanNormalizedUrl,
        title,
        description,
        siteUrl,
        format: 'reddit',
        type: 'reddit',
        alreadySubscribed: Boolean(matchedRedditFeed),
        ...(matchedRedditFeed
          ? {
              feedId: matchedRedditFeed.feedId,
              enabled: matchedRedditFeed.enabled,
              pollSuspendedReason: matchedRedditFeed.pollSuspendedReason,
            }
          : {}),
        ...activity,
      },
    ];
  }

  const lookupUrls: string[] = [];
  for (const candidate of discovered.candidates) {
    lookupUrls.push(redactUrlCredentials(candidate.url));
    if (candidate.redirectedFromUrl) {
      lookupUrls.push(redactUrlCredentials(candidate.redirectedFromUrl));
    }
  }
  const existingNonRedditFeeds = collectExistingNonRedditFeeds(
    lookupUrls,
    db,
    excludeFeedId,
  );

  return discovered.candidates.map((candidate) => {
    const cleanCandidateUrl = redactUrlCredentials(candidate.url);
    const cleanRedirectedFromUrl = candidate.redirectedFromUrl
      ? redactUrlCredentials(candidate.redirectedFromUrl)
      : undefined;
    const cleanTitle =
      candidate.title === candidate.url
        ? cleanCandidateUrl
        : cleanPreviewText(candidate.title, 160) || cleanCandidateUrl;
    const activity = computeStreamActivity(candidate.fetchResult.items, nowMs);
    const format: FeedPreviewFormat = candidate.format;
    const matchedFeed =
      findMatchedSubscribedFeed(
        cleanCandidateUrl,
        existingNonRedditFeeds,
        db,
        excludeFeedId,
      ) ??
      findMatchedSubscribedFeed(
        cleanRedirectedFromUrl,
        existingNonRedditFeeds,
        db,
        excludeFeedId,
      );
    const alreadySubscribed = Boolean(matchedFeed);
    const blogrollUrl = sanitizeExternalHttpUrl(
      candidate.blogrollUrl ?? candidate.fetchResult.blogrollUrl,
    );

    return {
      url: cleanCandidateUrl,
      title: cleanTitle,
      ...(candidate.streamLabel ? { streamLabel: candidate.streamLabel } : {}),
      ...(cleanRedirectedFromUrl
        ? { redirectedFromUrl: cleanRedirectedFromUrl }
        : {}),
      description: cleanPreviewText(
        candidate.description ?? candidate.fetchResult.description,
        MAX_PREVIEW_DESCRIPTION_LENGTH,
      ),
      siteUrl: sanitizeExternalHttpUrl(
        candidate.siteUrl ?? candidate.fetchResult.link,
      ),
      ...(blogrollUrl ? { blogrollUrl } : {}),
      format,
      type: format,
      ...(candidate.mimeType ? { mimeType: candidate.mimeType } : {}),
      ...(candidate.hasStreamTitle ? { hasStreamTitle: true } : {}),
      alreadySubscribed,
      ...(matchedFeed
        ? {
            feedId: matchedFeed.feedId,
            enabled: matchedFeed.enabled,
            pollSuspendedReason: matchedFeed.pollSuspendedReason,
          }
        : {}),
      ...activity,
    };
  });
}
