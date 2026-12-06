import type {
  FeedPreviewCandidate,
  FeedPreviewFormat,
  FeedPreviewSampleItem,
} from '#lib/feed-preview.ts';
import { getDb } from '#lib/server/db/index.ts';
import {
  buildFeedAuthCacheFingerprint,
  isSameHttpOrigin,
  redactUrlCredentials,
} from '#lib/server/feed-auth.ts';
import {
  findExistingRedditFeedId,
  normalizeFeedUrl,
  type DiscoveredFeedSource,
} from '#lib/server/feed-management.ts';
import type {
  FeedFormat,
  FetchedItem,
  FetchResult,
} from '#lib/server/feed/fetcher.ts';
import { coerceText, stripHtml } from '#lib/server/normalization.ts';
import { isRedditUrl, normalizeRedditUrl } from '#lib/server/sources/reddit.ts';

export const PREVIEW_CACHE_TTL_MS = 5 * 60 * 1000;
export const PREVIEW_CACHE_MAX_ENTRIES = 50;
export const PREVIEW_SAMPLE_ITEMS_LIMIT = 5;
const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_PREVIEW_DESCRIPTION_LENGTH = 280;
const MAX_PREVIEW_HEADLINE_LENGTH = 200;

export type CachedPreviewStream = {
  sourceType: 'reddit' | 'rss';
  normalizedUrl: string;
  redirectedFromUrl?: string | null;
  sourceMetadata: string;
  useProxy: boolean;
  autoEnabledProxy: boolean;
  hasStreamTitle?: boolean;
  fetchResult: FetchResult;
  defaultTitle: string;
  format: FeedFormat | 'reddit';
  cachedAt: number;
  expiresAt: number;
};

type CacheRecord = {
  stream: CachedPreviewStream;
  aliases: string[];
};

const previewStreamCache = new Map<string, CacheRecord>();
const aliasToCanonicalKey = new Map<string, string>();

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

function pruneExpiredPreviewEntries(nowMs: number): void {
  for (const [canonicalKey, record] of previewStreamCache) {
    if (record.stream.expiresAt <= nowMs) {
      removeCacheRecord(canonicalKey);
    }
  }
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

  if (discovered.sourceType === 'reddit') {
    upsertCachedStream(
      {
        sourceType: 'reddit',
        normalizedUrl: redactUrlCredentials(discovered.normalizedUrl),
        sourceMetadata: discovered.sourceMetadata,
        useProxy: discovered.useProxy,
        autoEnabledProxy: discovered.autoEnabledProxy,
        fetchResult: stripDiscoveredFeeds(discovered.fetchResult),
        defaultTitle: discovered.defaultTitle,
        format: 'reddit',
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

  const singleStream = discovered.candidates.length === 1;
  const hasSensitiveOutbound = Boolean(
    input.outboundHeaders?.authorization || input.outboundHeaders?.cookie,
  );
  for (const candidate of discovered.candidates) {
    const cleanCandidateUrl = redactUrlCredentials(candidate.url);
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

export function getCachedFeedPreview(
  url: string,
  proxyBaseUrl?: string,
  nowMs = Date.now(),
  authFingerprint = '',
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
  previewStreamCache.clear();
  aliasToCanonicalKey.clear();
}

export function getFeedPreviewCacheSize(nowMs = Date.now()): number {
  pruneExpiredPreviewEntries(nowMs);
  return previewStreamCache.size;
}

function sanitizeExternalHttpUrl(rawUrl: unknown): string {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return '';
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      parsed.username = '';
      parsed.password = '';
      return parsed.href;
    }
    return '';
  } catch {
    return '';
  }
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
    .map(({ item, publishedAtMs }) => ({
      title:
        cleanPreviewText(item.title, MAX_PREVIEW_HEADLINE_LENGTH) || 'Untitled',
      url: sanitizeExternalHttpUrl(item.url),
      publishedAt: publishedAtMs,
    }));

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

export function findExistingSubscribedFeedId(
  candidateUrl: string,
  db = getDb(),
): string | null {
  if (isRedditUrl(candidateUrl)) {
    return findExistingRedditFeedId(
      normalizeRedditUrl(candidateUrl).normalizedUrl,
      db,
    );
  }
  const normalized = normalizeFeedUrl(candidateUrl);
  const row = db
    .prepare('SELECT id FROM feeds WHERE url = ? LIMIT 1')
    .get(normalized) as { id: string } | undefined;
  return row?.id ?? null;
}

export function isFeedUrlAlreadySubscribed(
  candidateUrl: string,
  db = getDb(),
): boolean {
  return findExistingSubscribedFeedId(candidateUrl, db) !== null;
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
  } = {},
): FeedPreviewCandidate[] {
  const db = options.db ?? getDb();
  const nowMs = options.nowMs ?? Date.now();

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

    return [
      {
        url: cleanNormalizedUrl,
        title,
        description,
        siteUrl,
        format: 'reddit',
        type: 'reddit',
        alreadySubscribed: Boolean(
          findExistingRedditFeedId(cleanNormalizedUrl, db),
        ),
        ...activity,
      },
    ];
  }

  const nonRedditUrls = discovered.candidates
    .map((candidate) => redactUrlCredentials(candidate.url))
    .filter((candidateUrl) => !isRedditUrl(candidateUrl));
  const existingNonRedditUrls = new Set<string>();
  if (nonRedditUrls.length > 0) {
    const placeholders = nonRedditUrls.map(() => '?').join(', ');
    const rows = db
      .prepare(`SELECT url FROM feeds WHERE url IN (${placeholders})`)
      .all(...nonRedditUrls) as Array<{ url: string }>;
    for (const row of rows) {
      existingNonRedditUrls.add(row.url);
    }
  }

  return discovered.candidates.map((candidate) => {
    const cleanCandidateUrl = redactUrlCredentials(candidate.url);
    const cleanTitle =
      candidate.title === candidate.url
        ? cleanCandidateUrl
        : cleanPreviewText(candidate.title, 160) || cleanCandidateUrl;
    const activity = computeStreamActivity(candidate.fetchResult.items, nowMs);
    const format: FeedPreviewFormat = candidate.format;
    const alreadySubscribed = isRedditUrl(cleanCandidateUrl)
      ? Boolean(
          findExistingRedditFeedId(
            normalizeRedditUrl(cleanCandidateUrl).normalizedUrl,
            db,
          ),
        )
      : existingNonRedditUrls.has(cleanCandidateUrl);

    return {
      url: cleanCandidateUrl,
      title: cleanTitle,
      ...(candidate.streamLabel ? { streamLabel: candidate.streamLabel } : {}),
      ...(candidate.redirectedFromUrl
        ? {
            redirectedFromUrl: redactUrlCredentials(
              candidate.redirectedFromUrl,
            ),
          }
        : {}),
      description: cleanPreviewText(
        candidate.description ?? candidate.fetchResult.description,
        MAX_PREVIEW_DESCRIPTION_LENGTH,
      ),
      siteUrl: sanitizeExternalHttpUrl(
        candidate.siteUrl ?? candidate.fetchResult.link,
      ),
      format,
      type: format,
      ...(candidate.mimeType ? { mimeType: candidate.mimeType } : {}),
      ...(candidate.hasStreamTitle ? { hasStreamTitle: true } : {}),
      alreadySubscribed,
      ...activity,
    };
  });
}
