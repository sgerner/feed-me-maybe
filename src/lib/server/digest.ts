import { isArticleSnoozed } from '#lib/article-snooze.ts';
import { normalizeCategory } from '#lib/category.ts';
import { resolveArticlePrimaryExternalUrl } from '#lib/utils/article-links.ts';
import { stripHtml } from '#lib/server/normalization.ts';
import { canonicalizeArticleUrl } from '#lib/server/source-url.ts';
import crypto from 'node:crypto';
import { getDb } from '#lib/server/db/index.ts';
import {
  AI_CONFIG_REVISION_SETTING,
  getAiConfigRevision,
  parseAiConfigRevision,
} from '#lib/server/ai/config-revision.ts';
import * as aiRuntime from '#lib/server/ai/runtime.ts';
import { getConfiguredAiClient } from '#lib/server/ai/runtime.ts';
import {
  AiTruncationError,
  parseLlmJsonObject,
} from '#lib/server/ai/client.ts';
import { ProviderHttpError } from '#lib/server/ai/provider-error.ts';
import {
  AI_DIGEST_COOLDOWN_TYPE,
  AI_PROCESS_JOB_TYPE,
  getProviderCooldown,
  MAX_RETRY_DELAY_MS,
  setProviderCooldown,
} from '#lib/server/feed/job-queue.ts';
import {
  hasUsableProviderAuth,
  isProviderCredentialsUnreadable,
} from '#lib/server/ai/credentials.ts';
import { isLoopbackUrl } from '#lib/server/network.ts';
import {
  WEEKLY_DIGEST_SYSTEM_PROMPT,
  buildWeeklyDigestPromptResult,
  WEEKLY_DIGEST_PROMPT_MAX_ARTICLES,
  type WeeklyDigestArticleContext,
} from '#lib/server/ai/digest-prompts.ts';
import { sanitizeOutboundUrl } from '#lib/server/ai/redact.ts';
import type { FeedArticleRow } from '#lib/server/feed/articles.ts';
import { getPureHideOnOpenArticleIds } from '#lib/server/history.ts';
import {
  rankingOrderExpression,
  rankingScoreExpression,
} from '#lib/server/ranking.ts';
import { getRankingProviderSnapshot } from '#lib/server/ranking-provider.ts';
import {
  DEFAULT_OFFLINE_LIMITS,
  type OfflineDigest,
  type OfflineJsonValue,
} from '#lib/offline/types.ts';
import {
  EMPTY_DIGEST_INCLUSION_COUNTS,
  WEEKLY_DIGEST_LIMIT,
  type CalmDailyBriefing as SharedCalmDailyBriefing,
  type DigestArticle,
  type DigestCluster,
  type DigestHistoryEntry,
  type DigestInclusionCounts,
  type DigestSynthesisStatus,
  type WeeklyDigestRaw,
  type WeeklyDigestRawStory,
  type WeeklyDigestRawTheme,
  type WeeklyDigestResult as SharedWeeklyDigestResult,
  type WeeklyDigestStats,
  type WeeklyDigestStory as SharedWeeklyDigestStory,
  type WeeklyDigestTheme as SharedWeeklyDigestTheme,
} from '#lib/digest-types.ts';

export { WEEKLY_DIGEST_LIMIT };
export type {
  DigestArticle,
  DigestCluster,
  DigestHistoryEntry,
  DigestInclusionCounts,
  DigestSynthesisStatus,
  WeeklyDigestRaw,
  WeeklyDigestRawStory,
  WeeklyDigestRawTheme,
  WeeklyDigestStats,
};
export type WeeklyDigestTheme = SharedWeeklyDigestTheme<FeedArticleRow>;
export type WeeklyDigestStory = SharedWeeklyDigestStory<FeedArticleRow>;
export type CalmDailyBriefing = SharedCalmDailyBriefing<FeedArticleRow>;
export type WeeklyDigestResult = SharedWeeklyDigestResult<FeedArticleRow> & {
  clusters: DigestCluster[];
};

function isDigestAiCooldownActive(
  db: ReturnType<typeof getDb>,
  now: number,
): boolean {
  return (
    getProviderCooldown(AI_PROCESS_JOB_TYPE, db, now) > now ||
    getProviderCooldown(AI_DIGEST_COOLDOWN_TYPE, db, now) > now
  );
}

const DIGEST_THEME_ARTICLE_LIMIT = 3;

export const WEEKLY_DIGEST_WINDOW_DAYS = 7;
export const CALM_BRIEFING_MIN_DAYS = 1;
export const CALM_BRIEFING_MAX_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
const FALLBACK_CACHE_RETRY_MS = 5 * 60 * 1000;
const DIGEST_TRUNCATION_COOLDOWN_MS = 15 * 60 * 1000;
const WEEKLY_DIGEST_MAX_TOKENS = 1400;
const WEEKLY_DIGEST_REASONING_MAX_TOKENS = 4096;
const WEEKLY_DIGEST_CACHE_KEY = 'weekly_digest_cache';
const CALM_BRIEFING_HISTORY_KEY = 'calm_daily_briefing_history';
const CALM_BRIEFING_HISTORY_LIMIT = 12;
const SCOPED_CACHE_RETENTION_LIMIT = 24;
const MAX_SCOPE_PARAM_LENGTH = 128;

export class DigestQueryError extends Error {
  readonly status = 400;

  constructor(message: string) {
    super(message);
    this.name = 'DigestQueryError';
  }
}

export class DigestSnapshotNotFoundError extends Error {
  readonly status = 404;
  readonly code = 'SNAPSHOT_UNAVAILABLE';

  constructor(
    message = 'Saved briefing snapshot is unavailable or has expired.',
  ) {
    super(message);
    this.name = 'DigestSnapshotNotFoundError';
  }
}

export type DigestScope = {
  category?: string | null;
  feedId?: string | null;
};

export type WeeklyDigestOptions = {
  now?: number;
  windowDays?: number;
  forceRefresh?: boolean;
  category?: string | null;
  feedId?: string | null;
  signature?: string | null;
  signal?: AbortSignal;
};

export type DigestQuery = {
  windowDays: number;
  forceRefresh: boolean;
  category?: string;
  feedId?: string;
  signature?: string;
};

function hasUnsafeQueryChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function parseOptionalScopeParam(
  raw: string | null,
  label: string,
): string | undefined {
  if (raw === null) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > MAX_SCOPE_PARAM_LENGTH || hasUnsafeQueryChars(trimmed)) {
    throw new DigestQueryError(
      `${label} must be at most ${MAX_SCOPE_PARAM_LENGTH} printable characters`,
    );
  }
  return trimmed;
}

export function parseDigestQuery(url: URL): DigestQuery {
  const rawDays =
    url.searchParams.get('days') || url.searchParams.get('windowDays');
  const windowDays =
    rawDays === null || rawDays === ''
      ? WEEKLY_DIGEST_WINDOW_DAYS
      : Number(rawDays);
  if (
    !Number.isInteger(windowDays) ||
    windowDays < CALM_BRIEFING_MIN_DAYS ||
    windowDays > CALM_BRIEFING_MAX_DAYS
  ) {
    throw new DigestQueryError(
      `days must be an integer from ${CALM_BRIEFING_MIN_DAYS} to ${CALM_BRIEFING_MAX_DAYS}`,
    );
  }

  const category = parseOptionalScopeParam(
    url.searchParams.get('category'),
    'category',
  );
  const feedId = parseOptionalScopeParam(
    url.searchParams.get('feedId') ?? url.searchParams.get('feed'),
    'feedId',
  );
  const signature = parseOptionalScopeParam(
    url.searchParams.get('signature'),
    'signature',
  );
  if (category && feedId) {
    throw new DigestQueryError('Specify either category or feedId, not both');
  }

  const refresh = url.searchParams.get('refresh');
  return {
    windowDays,
    forceRefresh: refresh === '1' || refresh === 'true',
    ...(category ? { category } : {}),
    ...(feedId ? { feedId } : {}),
    ...(signature ? { signature } : {}),
  };
}

type DigestArticleRow = FeedArticleRow & {
  rejected?: number;
  cleared_at?: number | null;
  snoozed_until?: number | null;
  rank_score?: number;
};

type DigestQueryArticleRow = DigestArticleRow & {
  ai_summary?: string | null;
  content_excerpt?: string | null;
};

type ArticleSummaryCandidate = {
  summary?: string | null;
  ai_summary?: string | null;
  content_excerpt?: string | null;
  content?: string | null;
};

type DigestFallbackRetrySlot = {
  signature: string;
  generatedAt: number;
  raw: WeeklyDigestRaw;
  articleIds?: string[];
  revision?: number;
  aiConfigRevision?: string;
};

type DigestHeuristicCacheSlot = {
  signature: string;
  generatedAt: number;
  raw: WeeklyDigestRaw;
  articleIds?: string[];
  clusters?: DigestCluster[];
  deduplicatedArticles?: number;
  revision?: number;
};

type DigestCachePayload = {
  signature: string;
  generatedAt: number;
  windowDays: number;
  category?: string | null;
  feedId?: string | null;
  articleIds?: string[];
  clusters?: DigestCluster[];
  deduplicatedArticles?: number;
  raw: WeeklyDigestRaw;
  source?: 'ai' | 'empty' | 'fallback';
  revision?: number;
  aiAttempted?: boolean;
  aiConfigRevision?: string;
  fallbackRetry?: DigestFallbackRetrySlot;
  heuristicCache?: DigestHeuristicCacheSlot;
};

const DIGEST_CONTENT_EXCERPT_SQL_CHARS = 8000;
const DIGEST_SUMMARY_FALLBACK_MAX_CHARS = 320;
const DIGEST_PROMPT_SUMMARY_MAX_CHARS = 180;
const DIGEST_PROJECTED_SUMMARY_MAX_CHARS = 300;
const SNAPSHOT_MAX_ARTICLE_IDS = 5000;
const SNAPSHOT_SQL_CHUNK_SIZE = 500;

function buildFeedArticleSelect(): string {
  return `
    SELECT a.id, a.feed_id, a.url, a.external_url, a.comments_url, a.title, a.author, a.summary,
           am.summary AS ai_summary,
           CASE
             WHEN NULLIF(TRIM(am.summary), '') IS NULL
              AND NULLIF(TRIM(a.summary), '') IS NULL
             THEN substr(a.content, 1, ${DIGEST_CONTENT_EXCERPT_SQL_CHARS})
           END AS content_excerpt,
           a.image_url, a.categories,
           a.published_at, a.fetched_at, a.read, a.saved, a.hidden, a.thumbs_up, a.boosted, a.thumbs_down,
           a.rejected, a.cleared_at, a.snoozed_until,
           a.heuristic_score, a.combined_score,
           ${rankingScoreExpression('a')} AS rank_score,
           f.title as feed_title, f.url as feed_url, f.open_mode as feed_open_mode,
           f.category as feed_category
    FROM articles a
    JOIN feeds f ON f.id = a.feed_id
    LEFT JOIN article_ai_metadata am ON am.article_id = a.id AND am.analysis_status = 'ready'
  `;
}

function scoreArticle(article: FeedArticleRow, now?: number): number {
  const precomputed = (article as DigestArticleRow).rank_score;
  if (
    now === undefined &&
    typeof precomputed === 'number' &&
    Number.isFinite(precomputed)
  ) {
    return precomputed;
  }
  const referenceNow = now ?? Date.now();
  const combined =
    article.combined_score && article.combined_score > 0
      ? article.combined_score
      : (article.heuristic_score ?? 0);
  const published = article.published_at ?? article.fetched_at ?? 0;
  const ageDays = Math.max(0, (referenceNow - published) / DAY_MS);
  const recentBoost =
    article.published_at == null
      ? 0
      : ageDays <= 1
        ? 8
        : ageDays <= 3
          ? 4
          : ageDays <= 7
            ? 2
            : 0;
  const agePenalty = Math.min(ageDays / 45, 10);
  return combined + recentBoost - agePenalty;
}

function getArticleTime(article: FeedArticleRow): number {
  return article.published_at ?? article.fetched_at ?? 0;
}

function normalizeWindowDays(value: number | undefined): number {
  if (!Number.isFinite(value)) return WEEKLY_DIGEST_WINDOW_DAYS;
  return Math.min(
    CALM_BRIEFING_MAX_DAYS,
    Math.max(CALM_BRIEFING_MIN_DAYS, Math.round(value as number)),
  );
}

function normalizeScopeValue(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, MAX_SCOPE_PARAM_LENGTH) : null;
}

function getOptions(input: number | WeeklyDigestOptions | undefined): {
  now: number;
  windowDays: number;
  forceRefresh: boolean;
  category: string | null;
  feedId: string | null;
  signature: string | null;
  signal?: AbortSignal;
} {
  if (typeof input === 'number') {
    return {
      now: input,
      windowDays: WEEKLY_DIGEST_WINDOW_DAYS,
      forceRefresh: false,
      category: null,
      feedId: null,
      signature: null,
      signal: undefined,
    };
  }

  return {
    now: input?.now ?? Date.now(),
    windowDays: normalizeWindowDays(input?.windowDays),
    forceRefresh: input?.forceRefresh ?? false,
    category: normalizeScopeValue(input?.category),
    feedId: normalizeScopeValue(input?.feedId),
    signature: normalizeScopeValue(input?.signature),
    signal: input?.signal,
  };
}

function cacheKey(windowDays: number, scope?: DigestScope): string {
  const cleanFeedId = normalizeScopeValue(scope?.feedId);
  const cleanCategory = normalizeScopeValue(scope?.category);
  if (cleanFeedId && cleanCategory) {
    return `${WEEKLY_DIGEST_CACHE_KEY}:${windowDays}:feed:${encodeURIComponent(cleanFeedId)}:category:${encodeURIComponent(cleanCategory)}`;
  }
  if (cleanFeedId) {
    return `${WEEKLY_DIGEST_CACHE_KEY}:${windowDays}:feed:${encodeURIComponent(cleanFeedId)}`;
  }
  if (cleanCategory) {
    return `${WEEKLY_DIGEST_CACHE_KEY}:${windowDays}:category:${encodeURIComponent(cleanCategory)}`;
  }
  return windowDays === WEEKLY_DIGEST_WINDOW_DAYS
    ? WEEKLY_DIGEST_CACHE_KEY
    : `${WEEKLY_DIGEST_CACHE_KEY}:${windowDays}`;
}

function toText(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' || typeof value === 'boolean')
    return String(value).trim();
  if (!value || typeof value !== 'object') return '';

  const record = value as Record<string, unknown>;
  for (const key of ['text', 'value', 'label', 'name', 'summary', 'reason']) {
    const nested = toText(record[key]);
    if (nested) return nested;
  }

  return '';
}

function clipPlainText(value: string, limit: number): string {
  const text = value.trim();
  return text.length > limit ? `${text.slice(0, limit - 1).trimEnd()}…` : text;
}

function clipText(value: unknown, limit: number): string {
  const raw = toText(value);
  if (!raw) return '';
  return clipPlainText(stripHtml(raw), limit);
}

const normalizedRowSummaries = new WeakMap<object, string>();

function resolveArticleSummary(article: ArticleSummaryCandidate): string {
  const preNormalized = normalizedRowSummaries.get(article);
  if (
    preNormalized !== undefined &&
    article.summary === preNormalized &&
    !article.ai_summary
  ) {
    return preNormalized;
  }

  const rawAiSummary = toText(article.ai_summary);
  if (rawAiSummary) {
    const aiSummary = stripHtml(rawAiSummary);
    if (aiSummary) return aiSummary;
  }

  const rawDirectSummary = toText(article.summary);
  if (rawDirectSummary) {
    const directSummary = stripHtml(rawDirectSummary);
    if (directSummary) return directSummary;
  }

  const rawExcerpt = toText(article.content_excerpt ?? article.content ?? '');
  if (!rawExcerpt) return '';

  return clipPlainText(
    stripHtml(rawExcerpt),
    DIGEST_SUMMARY_FALLBACK_MAX_CHARS,
  );
}

function normalizeDigestArticleRow(
  row: DigestQueryArticleRow,
): DigestArticleRow {
  const summary = resolveArticleSummary(row);
  const {
    ai_summary: _aiSummary,
    content_excerpt: _contentExcerpt,
    ...article
  } = row;
  const normalized: DigestArticleRow = {
    ...article,
    summary,
  };
  normalizedRowSummaries.set(normalized, summary);
  return normalized;
}

const DEDUPE_STOP_WORDS = new Set([
  'a',
  'an',
  'and',
  'are',
  'as',
  'at',
  'be',
  'by',
  'for',
  'from',
  'in',
  'into',
  'is',
  'it',
  'its',
  'of',
  'on',
  'or',
  'that',
  'the',
  'their',
  'this',
  'to',
  'was',
  'were',
  'will',
  'with',
  'after',
  'how',
  'new',
  'says',
  'what',
  'why',
]);

function canonicalArticleUrl(value: string): string {
  return canonicalizeArticleUrl(value);
}

function articleTitleTokens(title: string): Set<string> {
  return new Set(
    normalizeKeyword(title)
      .split(/\s+/)
      .filter((token) => token.length >= 3 && !DEDUPE_STOP_WORDS.has(token)),
  );
}

function canonicalCoverageUrls(article: FeedArticleRow): string[] {
  const urls = new Set<string>();
  const entryUrl = canonicalArticleUrl(article.url);
  if (entryUrl) urls.add(entryUrl);
  const primaryExternalUrl = resolveArticlePrimaryExternalUrl(article);
  if (primaryExternalUrl) {
    const canonicalExternal = canonicalArticleUrl(primaryExternalUrl);
    if (canonicalExternal) urls.add(canonicalExternal);
  }
  return [...urls];
}

export function deduplicateDigestArticles(
  articles: FeedArticleRow[],
  options: { preserveOrder?: boolean } = {},
): {
  representatives: FeedArticleRow[];
  clusters: DigestCluster[];
} {
  const ordered = options.preserveOrder
    ? [...articles]
    : [...articles].sort((a, b) => scoreArticle(b) - scoreArticle(a));
  const representatives: FeedArticleRow[] = [];
  const clusters: DigestCluster[] = [];
  const repTokenSizes: number[] = [];
  const firstClusterByUrl = new Map<string, number>();
  const clustersByToken = new Map<string, number[]>();

  for (const article of ordered) {
    const artUrls = canonicalCoverageUrls(article);
    let urlMatchIdx = Infinity;
    for (const url of artUrls) {
      const idx = firstClusterByUrl.get(url);
      if (idx !== undefined && idx < urlMatchIdx) urlMatchIdx = idx;
    }
    const artTokens = articleTitleTokens(article.title);

    let bestMatchIdx = urlMatchIdx;
    if (artTokens.size >= 3 && bestMatchIdx > 0) {
      const hitCounts = new Map<number, number>();
      for (const token of artTokens) {
        const postings = clustersByToken.get(token);
        if (!postings) continue;
        for (const clusterIdx of postings) {
          if (clusterIdx >= bestMatchIdx) break;
          hitCounts.set(clusterIdx, (hitCounts.get(clusterIdx) ?? 0) + 1);
        }
      }
      for (const [clusterIdx, intersection] of hitCounts) {
        if (intersection < 3 || clusterIdx >= bestMatchIdx) continue;
        const leftSize = repTokenSizes[clusterIdx]!;
        const union = leftSize + artTokens.size - intersection;
        const shorter = Math.min(leftSize, artTokens.size);
        if (intersection / union >= 0.62 || intersection / shorter >= 0.8) {
          bestMatchIdx = clusterIdx;
        }
      }
    }

    if (bestMatchIdx < clusters.length) {
      const cluster = clusters[bestMatchIdx]!;
      cluster.articleIds.push(article.id);
      if (!cluster.feedIds.includes(article.feed_id)) {
        cluster.feedIds.push(article.feed_id);
      }
      continue;
    }

    const nextIdx = clusters.length;
    representatives.push(article);
    clusters.push({
      id: article.id,
      representativeId: article.id,
      articleIds: [article.id],
      feedIds: [article.feed_id],
    });
    repTokenSizes.push(artTokens.size);
    for (const url of artUrls) {
      if (!firstClusterByUrl.has(url)) firstClusterByUrl.set(url, nextIdx);
    }
    if (artTokens.size >= 3) {
      for (const token of artTokens) {
        let postings = clustersByToken.get(token);
        if (!postings) {
          postings = [];
          clustersByToken.set(token, postings);
        }
        postings.push(nextIdx);
      }
    }
  }

  return { representatives, clusters };
}

function clusterLookup(clusters: DigestCluster[]): Map<string, DigestCluster> {
  const result = new Map<string, DigestCluster>();
  for (const cluster of clusters) {
    for (const articleId of cluster.articleIds) result.set(articleId, cluster);
  }
  return result;
}

function isValidThemeText(value: unknown): boolean {
  const text = clipText(value, 120);
  if (!text) return false;
  const wordCount = text.split(/\s+/).filter(Boolean).length;
  return wordCount >= 2 && wordCount <= 3 && !/^object object$/i.test(text);
}

function resolveTakeaways(
  takeaways: unknown,
  themes: WeeklyDigestRawTheme[],
): string[] {
  const validThemes = themes.filter((theme) => isValidThemeText(theme.name));
  const items = Array.isArray(takeaways)
    ? takeaways
        .map((item) => clipText(item, 180))
        .filter((item) => item.length > 0 && !/^object object$/i.test(item))
        .slice(0, 5)
    : [];

  if (items.length > 0 && validThemes.length === themes.length) return items;

  return validThemes
    .slice(0, 3)
    .map((theme) => {
      const name = clipText(theme.name, 80);
      const summary = clipText(theme.summary, 180);
      return summary ? `${name}: ${summary}` : name;
    })
    .filter((item) => item.length > 0 && !/^object object$/i.test(item));
}

function parseJsonArray(value: string | null | undefined): string[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    if (!Array.isArray(parsed)) return [];
    return parsed.map((item) => toText(item)).filter((item) => item.length > 0);
  } catch {
    return [];
  }
}

function toTitleCase(value: string): string {
  return value
    .split(/[_\s-]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

function formatWindowLabel(timestamp: number): string {
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
  }).format(new Date(timestamp));
}

const DIGEST_SCORE_BUCKET_SIZE = 10;
const DIGEST_SCORE_MAX_BUCKET = 90;

function quantizeDigestScoreBucket(score: number): number {
  if (!Number.isFinite(score)) return 0;
  const bucket =
    Math.floor(Math.round(score) / DIGEST_SCORE_BUCKET_SIZE) *
    DIGEST_SCORE_BUCKET_SIZE;
  return Math.min(DIGEST_SCORE_MAX_BUCKET, Math.max(0, bucket));
}

function hashArticles(
  articles: FeedArticleRow[],
  clusters: ReadonlyMap<string, DigestCluster>,
  windowDays: number,
  windowStartLabel: string,
  windowEndLabel: string,
  aiConfigSignature: string,
  scope?: DigestScope,
  referenceNow?: number,
): string {
  const scoreById = new Map<string, number>();
  for (const article of articles) {
    scoreById.set(article.id, scoreArticle(article, referenceNow));
  }
  const topCandidateIds = [...articles]
    .sort(
      (a, b) =>
        (scoreById.get(b.id) ?? 0) - (scoreById.get(a.id) ?? 0) ||
        getArticleTime(b) - getArticleTime(a) ||
        a.id.localeCompare(b.id),
    )
    .map((article) => article.id);

  const canonicalArticles = [...articles]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((article) => {
      const cluster = clusters.get(article.id);
      const score = scoreById.get(article.id) ?? 0;
      return {
        id: article.id,
        feedId: article.feed_id,
        url: article.url,
        title: article.title ?? '',
        summary: clipPlainText(
          resolveArticleSummary(article),
          DIGEST_PROMPT_SUMMARY_MAX_CHARS,
        ),
        categories: article.categories ?? '',
        feedTitle: article.feed_title ?? '',
        publishedAt: article.published_at ?? '',
        read: Boolean(article.read),
        saved: Boolean(article.saved),
        thumbs_up: Boolean(article.thumbs_up),
        boosted: Boolean(article.boosted),
        scoreBucket: quantizeDigestScoreBucket(score),
        clusterId: cluster?.id ?? article.id,
        clusterArticleIds: cluster ? [...cluster.articleIds] : [article.id],
        clusterFeedIds: cluster ? [...cluster.feedIds] : [article.feed_id],
      };
    });

  const cleanCategory = normalizeScopeValue(scope?.category);
  const cleanFeedId = normalizeScopeValue(scope?.feedId);

  return crypto
    .createHash('sha256')
    .update(
      JSON.stringify({
        windowDays,
        windowStartLabel,
        windowEndLabel,
        aiConfigSignature,
        ...(cleanCategory ? { category: cleanCategory } : {}),
        ...(cleanFeedId ? { feedId: cleanFeedId } : {}),
        topCandidateIds,
        articles: canonicalArticles,
      }),
    )
    .digest('hex');
}

function getAiCacheState(
  db: ReturnType<typeof getDb>,
  options: { skipCredentialDecryption?: boolean; allowManualAi?: boolean } = {},
): {
  enabled: boolean;
  manualEnabled: boolean;
  credentialsUnreadable: boolean;
  revision: number;
  signature: string;
  configRevision: string;
} {
  const settingsRow = db
    .prepare(
      `SELECT
         (SELECT value FROM app_settings WHERE key = 'ai_enabled') AS ai_enabled,
         (SELECT value FROM app_settings WHERE key = ?) AS ai_config_revision`,
    )
    .get(AI_CONFIG_REVISION_SETTING) as
    | { ai_enabled: string | null; ai_config_revision: string | null }
    | undefined;
  const config = db
    .prepare(
      'SELECT id, provider_id, model_id, custom_base_url, api_key_encrypted, api_key_nonce, updated_at FROM provider_configs WHERE enabled = 1 ORDER BY updated_at DESC, id DESC LIMIT 1',
    )
    .get() as
    | {
        id: string;
        provider_id: string;
        model_id: string;
        custom_base_url: string | null;
        api_key_encrypted: string | null;
        api_key_nonce: string | null;
        updated_at: number | null;
      }
    | undefined;

  const aiEnabledSetting = settingsRow?.ai_enabled !== 'false';
  const hasStoredEncryptedCredentials = Boolean(
    config?.api_key_encrypted?.trim() && config?.api_key_nonce?.trim(),
  );
  const credentialsUnreadable = Boolean(
    (aiEnabledSetting || options.allowManualAi) &&
    config &&
    !options.skipCredentialDecryption &&
    isProviderCredentialsUnreadable(
      config.api_key_encrypted,
      config.api_key_nonce,
    ),
  );
  const hasUsableCredentials = options.skipCredentialDecryption
    ? Boolean(config) &&
      (hasStoredEncryptedCredentials || isLoopbackUrl(config?.custom_base_url))
    : hasUsableProviderAuth(
        config?.api_key_encrypted,
        config?.api_key_nonce,
        config?.custom_base_url,
      );
  const enabled = aiEnabledSetting && hasUsableCredentials;
  const manualEnabled = hasUsableCredentials;
  const normalizedBaseUrl = (config?.custom_base_url ?? '')
    .trim()
    .replace(/\/+$/, '');
  const rankingProvider = getRankingProviderSnapshot(db);
  const revision = parseAiConfigRevision(settingsRow?.ai_config_revision);
  const configRevision = `r${revision}-${crypto
    .createHash('sha256')
    .update(
      JSON.stringify({
        revision,
        ai_enabled: aiEnabledSetting,
        id: config?.id ?? '',
        provider_id: config?.provider_id ?? '',
        model_id: config?.model_id ?? '',
        custom_base_url: normalizedBaseUrl,
        updated_at: config?.updated_at ?? null,
        has_credentials: hasStoredEncryptedCredentials,
      }),
    )
    .digest('hex')
    .slice(0, 16)}`;

  return {
    enabled,
    manualEnabled,
    credentialsUnreadable,
    revision,
    signature: JSON.stringify({
      provider_id: config?.provider_id ?? '',
      model_id: config?.model_id ?? '',
      custom_base_url: normalizedBaseUrl,
      ranking_provider: rankingProvider.provider,
      ranking_provider_revision: rankingProvider.revision,
    }),
    configRevision,
  };
}

function isAiConfigRevisionCurrent(
  db: ReturnType<typeof getDb>,
  expectedRevision: string,
): boolean {
  return (
    getAiCacheState(db, { skipCredentialDecryption: true }).configRevision ===
    expectedRevision
  );
}

function loadCache(
  db: ReturnType<typeof getDb>,
  key: string,
): DigestCachePayload | null {
  const row = db
    .prepare('SELECT value FROM app_settings WHERE key = ?')
    .get(key) as { value: string } | undefined;

  if (!row?.value) return null;

  try {
    return JSON.parse(row.value) as DigestCachePayload;
  } catch {
    return null;
  }
}

function isPreservedAiCachePayload(cache: DigestCachePayload | null): boolean {
  if (!cache?.raw) return false;
  if (cache.source === 'ai') return true;
  if (cache.source === 'fallback' || cache.source === 'empty') return false;
  const headline = toText(cache.raw.headline);
  return (
    Boolean(headline) &&
    headline !== 'A calm look at your reading' &&
    headline !== 'Calm Daily Briefing'
  );
}

function isValidFallbackRetrySlot(
  value: unknown,
): value is DigestFallbackRetrySlot {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const slot = value as Record<string, unknown>;
  return (
    typeof slot.signature === 'string' &&
    slot.signature.length > 0 &&
    typeof slot.generatedAt === 'number' &&
    Number.isFinite(slot.generatedAt) &&
    Boolean(slot.raw) &&
    typeof slot.raw === 'object' &&
    !Array.isArray(slot.raw)
  );
}

function isValidHeuristicCacheSlot(
  value: unknown,
): value is DigestHeuristicCacheSlot {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const slot = value as Record<string, unknown>;
  return (
    typeof slot.signature === 'string' &&
    slot.signature.length > 0 &&
    typeof slot.generatedAt === 'number' &&
    Number.isFinite(slot.generatedAt) &&
    Boolean(slot.raw) &&
    typeof slot.raw === 'object' &&
    !Array.isArray(slot.raw)
  );
}

function resolveFallbackRetrySlot(
  cache: DigestCachePayload | null,
): DigestFallbackRetrySlot | null {
  if (!cache) return null;
  if (isValidFallbackRetrySlot(cache.fallbackRetry)) {
    return cache.fallbackRetry;
  }
  if (
    !isPreservedAiCachePayload(cache) &&
    cache.source === 'fallback' &&
    cache.aiAttempted !== false &&
    typeof cache.signature === 'string' &&
    cache.signature.length > 0 &&
    typeof cache.generatedAt === 'number' &&
    Number.isFinite(cache.generatedAt) &&
    cache.raw &&
    typeof cache.raw === 'object' &&
    !Array.isArray(cache.raw)
  ) {
    return {
      signature: cache.signature,
      generatedAt: cache.generatedAt,
      raw: cache.raw,
      articleIds: cache.articleIds,
      revision: cache.revision,
      aiConfigRevision: cache.aiConfigRevision,
    };
  }
  return null;
}

function resolveHeuristicCacheSlot(
  cache: DigestCachePayload | null,
): DigestHeuristicCacheSlot | null {
  if (!cache) return null;
  const nested = isValidHeuristicCacheSlot(cache.heuristicCache)
    ? cache.heuristicCache
    : null;
  if (isPreservedAiCachePayload(cache)) {
    return nested;
  }
  const hasTopLevelHeuristic = Boolean(
    cache.source === 'fallback' &&
    cache.aiAttempted !== true &&
    typeof cache.signature === 'string' &&
    cache.signature.length > 0 &&
    typeof cache.generatedAt === 'number' &&
    Number.isFinite(cache.generatedAt) &&
    cache.raw &&
    typeof cache.raw === 'object' &&
    !Array.isArray(cache.raw),
  );
  if (
    nested &&
    (!hasTopLevelHeuristic || nested.generatedAt > cache.generatedAt)
  ) {
    return nested;
  }
  if (hasTopLevelHeuristic) {
    return {
      signature: cache.signature,
      generatedAt: cache.generatedAt,
      raw: cache.raw,
      articleIds: cache.articleIds ?? nested?.articleIds,
      clusters:
        cache.clusters ??
        (nested?.signature === cache.signature ? nested.clusters : undefined),
      deduplicatedArticles:
        typeof cache.deduplicatedArticles === 'number'
          ? cache.deduplicatedArticles
          : nested?.signature === cache.signature
            ? nested.deduplicatedArticles
            : undefined,
      revision: cache.revision ?? nested?.revision,
    };
  }
  return nested;
}

type ResolvedAuthoritativeCacheSlot = {
  signature: string;
  generatedAt: number;
  windowDays: number;
  category: string | null;
  feedId: string | null;
  articleIds?: string[];
  clusters?: DigestCluster[];
  deduplicatedArticles?: number;
  raw: WeeklyDigestRaw;
  source: 'ai' | 'fallback';
  isAi: boolean;
};

function resolvePreservedAiAuthoritativeSlot(
  cache: DigestCachePayload,
): ResolvedAuthoritativeCacheSlot | null {
  if (
    isPreservedAiCachePayload(cache) &&
    typeof cache.signature === 'string' &&
    cache.signature.length > 0 &&
    typeof cache.generatedAt === 'number' &&
    Number.isFinite(cache.generatedAt)
  ) {
    return {
      signature: cache.signature,
      generatedAt: cache.generatedAt,
      windowDays: cache.windowDays,
      category: cache.category ?? null,
      feedId: cache.feedId ?? null,
      articleIds: cache.articleIds,
      clusters: cache.clusters,
      deduplicatedArticles:
        typeof cache.deduplicatedArticles === 'number'
          ? cache.deduplicatedArticles
          : undefined,
      raw: cache.raw,
      source: 'ai',
      isAi: true,
    };
  }
  return null;
}

function resolveHeuristicAuthoritativeSlot(
  cache: DigestCachePayload,
): ResolvedAuthoritativeCacheSlot | null {
  if (cache.source === 'empty') return null;
  const heuristic = resolveHeuristicCacheSlot(cache);
  if (!heuristic) return null;
  return {
    signature: heuristic.signature,
    generatedAt: heuristic.generatedAt,
    windowDays: cache.windowDays,
    category: cache.category ?? null,
    feedId: cache.feedId ?? null,
    articleIds: heuristic.articleIds,
    clusters:
      heuristic.clusters ??
      (cache.signature === heuristic.signature ? cache.clusters : undefined),
    deduplicatedArticles:
      typeof heuristic.deduplicatedArticles === 'number'
        ? heuristic.deduplicatedArticles
        : cache.signature === heuristic.signature &&
            typeof cache.deduplicatedArticles === 'number'
          ? cache.deduplicatedArticles
          : undefined,
    raw: heuristic.raw,
    source: 'fallback',
    isAi: false,
  };
}

function resolveAuthoritativeCacheSlot(
  cache: DigestCachePayload | null,
  aiEnabled = true,
): ResolvedAuthoritativeCacheSlot | null {
  if (!cache) return null;
  const aiSlot = resolvePreservedAiAuthoritativeSlot(cache);
  const heuristicSlot = resolveHeuristicAuthoritativeSlot(cache);
  if (!aiEnabled) {
    return heuristicSlot ?? aiSlot;
  }
  return aiSlot ?? heuristicSlot;
}

function isPreservedAiHistoryEntry(entry: DigestHistoryEntry): boolean {
  if (entry.source === 'ai') return true;
  if (entry.source === 'fallback' || entry.source === 'empty') return false;
  const headline = toText(entry.headline);
  return (
    Boolean(headline) &&
    headline !== 'A calm look at your reading' &&
    headline !== 'Calm Daily Briefing'
  );
}

function fallbackHistorySignature(entry: {
  generatedAt: number;
  windowDays: number;
  headline: string;
  totalArticles: number;
  deduplicatedArticles: number;
}): string {
  return `legacy-${crypto
    .createHash('sha256')
    .update(
      JSON.stringify({
        generatedAt: entry.generatedAt,
        windowDays: entry.windowDays,
        headline: entry.headline,
        totalArticles: entry.totalArticles,
        deduplicatedArticles: entry.deduplicatedArticles,
      }),
    )
    .digest('hex')
    .slice(0, 24)}`;
}

function normalizeStoredRawStoryList(value: unknown): WeeklyDigestRawStory[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((story) => {
      if (!story || typeof story !== 'object') return null;
      const item = story as Record<string, unknown>;
      const articleId = toText(item.articleId);
      if (!articleId) return null;
      const reason = clipText(item.reason, 220);
      const status = normalizeStoryStatus(item.status);
      const cleanUncertainty = clipText(item.uncertainty, 220);
      return {
        articleId,
        reason,
        ...(status ? { status } : {}),
        ...(cleanUncertainty ? { uncertainty: cleanUncertainty } : {}),
      } satisfies WeeklyDigestRawStory;
    })
    .filter((story): story is WeeklyDigestRawStory => Boolean(story))
    .slice(0, 5);
}

function normalizeStoredDigestRaw(value: unknown): WeeklyDigestRaw | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  const data = value as Record<string, unknown>;
  const headline = clipText(data.headline, 100) || 'Calm Daily Briefing';
  const summary = clipText(data.summary, 500);
  const themes: WeeklyDigestRawTheme[] = Array.isArray(data.themes)
    ? data.themes
        .map((theme) => {
          if (!theme || typeof theme !== 'object' || Array.isArray(theme)) {
            return null;
          }
          const item = theme as Record<string, unknown>;
          const name = clipText(item.name, 80);
          if (!isValidThemeText(name)) return null;
          const articleIds = Array.isArray(item.articleIds)
            ? item.articleIds
                .map((id) => toText(id))
                .filter(Boolean)
                .filter((id, index, ids) => ids.indexOf(id) === index)
                .slice(0, 4)
            : [];
          if (articleIds.length === 0) return null;
          return {
            name,
            summary: clipText(item.summary, 220),
            articleIds,
          };
        })
        .filter((theme): theme is WeeklyDigestRawTheme => Boolean(theme))
    : [];
  const topSignal = normalizeStoredRawStoryList(data.topSignal);
  const worthYourTime = normalizeStoredRawStoryList(data.worthYourTime);
  const whatChanged = normalizeStoredRawStoryList(data.whatChanged);
  const rawTopStories = normalizeStoredRawStoryList(data.topStories);
  const rawMissedStories = normalizeStoredRawStoryList(
    data.missedStories,
  ).slice(0, 2);
  const topStories = rawTopStories.length > 0 ? rawTopStories : topSignal;
  const missedStories =
    rawMissedStories.length > 0 ? rawMissedStories : worthYourTime.slice(0, 2);
  const uncertainty = Array.isArray(data.uncertainty)
    ? data.uncertainty
        .map((item) => clipText(item, 220))
        .filter(Boolean)
        .slice(0, 3)
    : [];
  const takeaways = resolveTakeaways(data.takeaways, themes);

  return {
    headline,
    summary,
    takeaways,
    themes,
    topStories,
    missedStories,
    topSignal: topSignal.length > 0 ? topSignal : topStories,
    worthYourTime: worthYourTime.length > 0 ? worthYourTime : missedStories,
    whatChanged,
    uncertainty,
  };
}

function trimIdFast(raw: string): string {
  const len = raw.length;
  if (len === 0) return '';
  if (raw.charCodeAt(0) > 32 && raw.charCodeAt(len - 1) > 32) {
    return raw;
  }
  return raw.trim();
}

function normalizeStoredArticleIds(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const ids: string[] = [];
  for (let i = 0; i < value.length; i += 1) {
    const raw = value[i];
    if (typeof raw !== 'string') continue;
    const trimmed = trimIdFast(raw);
    if (trimmed) ids.push(trimmed);
  }
  return ids;
}

function compactDigestClusters(
  clusters: readonly DigestCluster[],
): DigestCluster[] {
  const compact: DigestCluster[] = [];
  for (const cluster of clusters) {
    if (
      cluster.articleIds.length > 1 ||
      cluster.id !== cluster.representativeId ||
      cluster.articleIds[0] !== cluster.representativeId
    ) {
      compact.push(cluster);
    }
  }
  return compact;
}

function normalizeStoredDigestClusters(
  value: unknown,
): DigestCluster[] | undefined {
  if (!Array.isArray(value)) return undefined;
  if (value.length === 0) return [];
  const clusters: DigestCluster[] = [];
  const seenClusterIds = new Set<string>();
  const seenArticleIds = new Set<string>();

  for (const rawCluster of value) {
    if (
      !rawCluster ||
      typeof rawCluster !== 'object' ||
      Array.isArray(rawCluster)
    ) {
      continue;
    }
    const item = rawCluster as Record<string, unknown>;
    if (!Array.isArray(item.articleIds)) continue;
    const articleIds: string[] = [];
    for (const rawId of item.articleIds) {
      if (typeof rawId !== 'string') continue;
      const trimmed = trimIdFast(rawId);
      if (!trimmed || seenArticleIds.has(trimmed)) continue;
      seenArticleIds.add(trimmed);
      articleIds.push(trimmed);
    }
    if (articleIds.length === 0) continue;

    const rawRepresentativeId =
      typeof item.representativeId === 'string'
        ? trimIdFast(item.representativeId)
        : '';
    const representativeId =
      rawRepresentativeId && articleIds.includes(rawRepresentativeId)
        ? rawRepresentativeId
        : articleIds[0]!;
    const rawId = typeof item.id === 'string' ? trimIdFast(item.id) : '';
    const id = rawId && !seenClusterIds.has(rawId) ? rawId : representativeId;
    if (seenClusterIds.has(id)) continue;
    seenClusterIds.add(id);

    const feedIds: string[] = [];
    const seenFeedIds = new Set<string>();
    if (Array.isArray(item.feedIds)) {
      for (const rawFeedId of item.feedIds) {
        if (typeof rawFeedId !== 'string') continue;
        const trimmed = trimIdFast(rawFeedId);
        if (!trimmed || seenFeedIds.has(trimmed)) continue;
        seenFeedIds.add(trimmed);
        feedIds.push(trimmed);
      }
    }

    clusters.push({
      id,
      representativeId,
      articleIds,
      feedIds,
    });
  }

  return clusters.length > 0 ? clusters : undefined;
}

function reconcileStoredMultiClusters(
  storedClusters: readonly DigestCluster[],
  getSurvivingFeedId: (id: string) => string | undefined,
): {
  clusters: DigestCluster[];
  memberToCluster: Map<string, DigestCluster>;
  collapsedDuplicates: number;
} {
  const reconciled: DigestCluster[] = [];
  const memberToCluster = new Map<string, DigestCluster>();
  if (storedClusters.length === 0) {
    return {
      clusters: reconciled,
      memberToCluster,
      collapsedDuplicates: 0,
    };
  }

  const usedClusterIds = new Set<string>();
  let collapsedDuplicates = 0;

  for (const cluster of storedClusters) {
    const articleIds: string[] = [];
    for (const id of cluster.articleIds) {
      if (getSurvivingFeedId(id) === undefined || memberToCluster.has(id)) {
        continue;
      }
      articleIds.push(id);
    }
    if (articleIds.length === 0) continue;

    const representativeId = articleIds.includes(cluster.representativeId)
      ? cluster.representativeId
      : articleIds[0]!;
    const id =
      getSurvivingFeedId(cluster.id) !== undefined &&
      !usedClusterIds.has(cluster.id)
        ? cluster.id
        : representativeId;
    usedClusterIds.add(id);

    const feedIds: string[] = [];
    for (const articleId of articleIds) {
      const feedId = getSurvivingFeedId(articleId);
      if (feedId && !feedIds.includes(feedId)) {
        feedIds.push(feedId);
      }
    }

    const entry: DigestCluster = {
      id,
      representativeId,
      articleIds,
      feedIds,
    };
    reconciled.push(entry);
    for (const articleId of articleIds) {
      memberToCluster.set(articleId, entry);
    }
    collapsedDuplicates += articleIds.length - 1;
  }

  return {
    clusters: reconciled,
    memberToCluster,
    collapsedDuplicates,
  };
}

function reconcileStoredClusters(
  storedClusters: DigestCluster[],
  survivingFeedById: ReadonlyMap<string, string>,
  orderedSurvivingIds: readonly string[],
): DigestCluster[] {
  if (orderedSurvivingIds.length === 0) return [];

  const { memberToCluster } = reconcileStoredMultiClusters(
    storedClusters,
    (id) => survivingFeedById.get(id),
  );
  const reconciled: DigestCluster[] = [];
  const emittedClusters = new Set<DigestCluster>();

  for (const id of orderedSurvivingIds) {
    const existing = memberToCluster.get(id);
    if (existing) {
      if (!emittedClusters.has(existing)) {
        emittedClusters.add(existing);
        reconciled.push(existing);
      }
      continue;
    }
    const feedId = survivingFeedById.get(id);
    if (!feedId) continue;
    reconciled.push({
      id,
      representativeId: id,
      articleIds: [id],
      feedIds: [feedId],
    });
  }

  return reconciled;
}

function saveCache(
  db: ReturnType<typeof getDb>,
  key: string,
  cache: DigestCachePayload,
  options?: { credentialsUnreadable?: boolean },
): void {
  if (options?.credentialsUnreadable) return;

  const existing = loadCache(db, key);
  const existingIsAi = isPreservedAiCachePayload(existing);
  let nextPayload: DigestCachePayload;

  if (cache.source === 'empty') {
    const {
      fallbackRetry: _dropRetry,
      heuristicCache: _dropHeuristic,
      ...cleanEmpty
    } = cache;
    nextPayload = cleanEmpty;
  } else if (cache.source === 'ai') {
    const {
      fallbackRetry: _dropRetry,
      heuristicCache: _dropHeuristic,
      ...cleanAi
    } = cache;
    nextPayload = {
      ...cleanAi,
      ...(isValidHeuristicCacheSlot(existing?.heuristicCache)
        ? { heuristicCache: existing.heuristicCache }
        : {}),
    };
  } else if (cache.aiAttempted !== false) {
    const fallbackRetry: DigestFallbackRetrySlot = {
      signature: cache.signature,
      generatedAt: cache.generatedAt,
      raw: cache.raw,
      ...(cache.articleIds !== undefined
        ? { articleIds: cache.articleIds }
        : {}),
      ...(cache.revision !== undefined ? { revision: cache.revision } : {}),
      ...(cache.aiConfigRevision !== undefined
        ? { aiConfigRevision: cache.aiConfigRevision }
        : {}),
    };
    if (existing && existingIsAi) {
      const {
        fallbackRetry: _prevRetry,
        heuristicCache: _prevHeuristic,
        ...preservedAiFields
      } = existing;
      nextPayload = {
        ...preservedAiFields,
        ...(isValidHeuristicCacheSlot(existing.heuristicCache)
          ? { heuristicCache: existing.heuristicCache }
          : {}),
        fallbackRetry,
      };
    } else {
      const {
        fallbackRetry: _dropRetry,
        heuristicCache: _dropHeuristic,
        ...baseFallback
      } = cache;
      nextPayload = {
        ...baseFallback,
        ...(isValidHeuristicCacheSlot(existing?.heuristicCache)
          ? { heuristicCache: existing.heuristicCache }
          : {}),
        fallbackRetry,
      };
    }
  } else {
    const heuristicCache: DigestHeuristicCacheSlot = {
      signature: cache.signature,
      generatedAt: cache.generatedAt,
      raw: cache.raw,
      ...(cache.articleIds !== undefined
        ? { articleIds: cache.articleIds }
        : {}),
      ...(cache.clusters !== undefined ? { clusters: cache.clusters } : {}),
      ...(cache.deduplicatedArticles !== undefined
        ? { deduplicatedArticles: cache.deduplicatedArticles }
        : {}),
      ...(cache.revision !== undefined ? { revision: cache.revision } : {}),
    };
    if (existing && existingIsAi) {
      const {
        fallbackRetry: _prevRetry,
        heuristicCache: _prevHeuristic,
        ...preservedAiFields
      } = existing;
      nextPayload = {
        ...preservedAiFields,
        ...(isValidFallbackRetrySlot(existing.fallbackRetry)
          ? { fallbackRetry: existing.fallbackRetry }
          : {}),
        heuristicCache,
      };
    } else {
      const {
        fallbackRetry: _dropRetry,
        heuristicCache: _dropHeuristic,
        ...baseHeuristic
      } = cache;
      nextPayload = {
        ...baseHeuristic,
        ...(isValidFallbackRetrySlot(existing?.fallbackRetry)
          ? { fallbackRetry: existing.fallbackRetry }
          : {}),
        heuristicCache,
      };
    }
  }

  const now = Date.now();
  db.prepare(
    'INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
  ).run(key, JSON.stringify(nextPayload), now);
  if (key.startsWith(`${WEEKLY_DIGEST_CACHE_KEY}:`)) {
    db.prepare(
      `DELETE FROM app_settings
       WHERE key IN (
         SELECT key FROM app_settings
         WHERE key LIKE ?
         ORDER BY updated_at DESC
         LIMIT -1 OFFSET ?
       )`,
    ).run(`${WEEKLY_DIGEST_CACHE_KEY}:%`, SCOPED_CACHE_RETENTION_LIMIT);
  }
}

function loadHistory(db: ReturnType<typeof getDb>): DigestHistoryEntry[] {
  const row = db
    .prepare('SELECT value FROM app_settings WHERE key = ?')
    .get(CALM_BRIEFING_HISTORY_KEY) as { value: string } | undefined;
  if (!row?.value) return [];

  try {
    const parsed = JSON.parse(row.value);
    if (!Array.isArray(parsed)) return [];
    const bySignature = new Map<string, DigestHistoryEntry>();
    for (const rawItem of parsed) {
      if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
        continue;
      }
      const item = rawItem as Record<string, unknown>;
      const generatedAt = Number(item.generatedAt) || 0;
      if (generatedAt <= 0) continue;
      const totalArticles = Math.max(0, Number(item.totalArticles) || 0);
      if (totalArticles <= 0) continue;
      const windowDays = normalizeWindowDays(Number(item.windowDays));
      const headline = clipText(item.headline, 100) || 'Calm Daily Briefing';
      const deduplicatedArticles = Math.max(
        0,
        Number(item.deduplicatedArticles) || 0,
      );
      const category = normalizeScopeValue(
        typeof item.category === 'string' ? item.category : null,
      );
      const feedId = normalizeScopeValue(
        typeof item.feedId === 'string' ? item.feedId : null,
      );
      const feedTitle =
        typeof item.feedTitle === 'string' && item.feedTitle.trim()
          ? clipText(item.feedTitle, 120)
          : null;
      const source =
        item.source === 'ai' ||
        item.source === 'empty' ||
        item.source === 'fallback'
          ? item.source
          : undefined;
      const articleIds = normalizeStoredArticleIds(item.articleIds);
      const clusters = normalizeStoredDigestClusters(item.clusters);
      const raw = normalizeStoredDigestRaw(item.raw);
      const effectiveDeduplicatedArticles =
        deduplicatedArticles > 0
          ? deduplicatedArticles
          : clusters && articleIds
            ? Math.max(
                clusters.length,
                articleIds.length -
                  clusters.reduce(
                    (sum, c) => sum + Math.max(0, c.articleIds.length - 1),
                    0,
                  ),
              )
            : (clusters?.length ?? 0);
      const rawSignature =
        typeof item.signature === 'string' ? item.signature.trim() : '';
      const signature =
        rawSignature ||
        fallbackHistorySignature({
          generatedAt,
          windowDays,
          headline,
          totalArticles,
          deduplicatedArticles: effectiveDeduplicatedArticles,
        });
      const normalized: DigestHistoryEntry = {
        generatedAt,
        windowDays,
        headline,
        totalArticles,
        deduplicatedArticles: effectiveDeduplicatedArticles,
        signature,
        ...(category ? { category } : {}),
        ...(feedId ? { feedId } : {}),
        ...(feedTitle ? { feedTitle } : {}),
        ...(source ? { source } : {}),
        ...(articleIds ? { articleIds } : {}),
        ...(clusters ? { clusters } : {}),
        ...(raw ? { raw } : {}),
      };
      const existing = bySignature.get(signature);
      if (!existing) {
        bySignature.set(signature, normalized);
      } else if (
        !isPreservedAiHistoryEntry(existing) &&
        isPreservedAiHistoryEntry(normalized)
      ) {
        bySignature.set(signature, normalized);
      }
    }
    return [...bySignature.values()].slice(0, CALM_BRIEFING_HISTORY_LIMIT);
  } catch {
    return [];
  }
}

function saveHistory(
  db: ReturnType<typeof getDb>,
  entry: DigestHistoryEntry,
  options: { forceRefresh?: boolean } = {},
): DigestHistoryEntry[] {
  const existing = loadHistory(db);
  if (entry.totalArticles <= 0) {
    return existing;
  }
  const normalizedSignature =
    entry.signature.trim() || fallbackHistorySignature(entry);
  if (entry.source === 'fallback' || entry.source === 'empty') {
    const matching = existing.find(
      (item) => item.signature === normalizedSignature,
    );
    if (matching && isPreservedAiHistoryEntry(matching)) {
      return existing;
    }
  }
  const normalizedEntry: DigestHistoryEntry = {
    ...entry,
    signature: normalizedSignature,
  };
  const retained = existing
    .map((item) => {
      if (item.signature !== normalizedSignature) return item;
      if (
        options.forceRefresh &&
        item.generatedAt !== normalizedEntry.generatedAt
      ) {
        const archivedSignature = `${item.signature}-${item.generatedAt}`.slice(
          0,
          MAX_SCOPE_PARAM_LENGTH,
        );
        return { ...item, signature: archivedSignature };
      }
      return null;
    })
    .filter((item): item is DigestHistoryEntry => Boolean(item));

  const deduped = [normalizedEntry];
  const seenSignatures = new Set<string>([normalizedSignature]);
  for (const item of retained) {
    if (seenSignatures.has(item.signature)) continue;
    seenSignatures.add(item.signature);
    deduped.push(item);
    if (deduped.length >= CALM_BRIEFING_HISTORY_LIMIT) break;
  }
  db.prepare(
    'INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
  ).run(CALM_BRIEFING_HISTORY_KEY, JSON.stringify(deduped), Date.now());
  return deduped;
}

function normalizeStoryStatus(value: unknown): 'new' | 'ongoing' | undefined {
  const status = toText(value).toLowerCase();
  return status === 'new' || status === 'ongoing' ? status : undefined;
}

function normalizeStoryList(
  value: unknown,
  allowedArticleIds?: ReadonlySet<string>,
): WeeklyDigestRawStory[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((story) => {
      if (!story || typeof story !== 'object') return null;
      const item = story as Record<string, unknown>;
      if (typeof item.articleId !== 'string' || typeof item.reason !== 'string')
        return null;
      const articleId = item.articleId.trim();
      if (
        !articleId ||
        (allowedArticleIds && !allowedArticleIds.has(articleId))
      ) {
        return null;
      }
      const status = normalizeStoryStatus(item.status);
      if (item.status !== undefined && item.status !== null && !status) {
        return null;
      }
      if (
        item.uncertainty !== undefined &&
        item.uncertainty !== null &&
        typeof item.uncertainty !== 'string'
      )
        return null;
      const cleanUncertainty =
        typeof item.uncertainty === 'string'
          ? clipText(item.uncertainty, 220)
          : '';
      return {
        articleId,
        reason: clipText(item.reason, 220),
        ...(status ? { status } : {}),
        ...(cleanUncertainty ? { uncertainty: cleanUncertainty } : {}),
      } satisfies WeeklyDigestRawStory;
    })
    .filter((story): story is WeeklyDigestRawStory => Boolean(story))
    .slice(0, 5);
}

function normalizeThemeNameKey(name: string): string {
  return name.replace(/\s+/g, ' ').trim().toLowerCase();
}

export function normalizeCalmBriefingResponse(
  raw: unknown,
  allowedArticleIds?: ReadonlySet<string>,
): WeeklyDigestRaw | null {
  if (!raw || typeof raw !== 'object') return null;
  const data = raw as Record<string, unknown>;
  if (
    typeof data.headline !== 'string' ||
    typeof data.summary !== 'string' ||
    !Array.isArray(data.themes) ||
    !Array.isArray(data.takeaways)
  ) {
    return null;
  }
  if (
    !Array.isArray(data.topSignal ?? data.topStories) ||
    !Array.isArray(data.worthYourTime ?? data.missedStories) ||
    !Array.isArray(data.whatChanged) ||
    !Array.isArray(data.uncertainty)
  ) {
    return null;
  }
  const mergedThemes = new Map<string, WeeklyDigestRawTheme>();
  if (Array.isArray(data.themes)) {
    for (const theme of data.themes) {
      if (!theme || typeof theme !== 'object' || Array.isArray(theme)) {
        continue;
      }
      const item = theme as Record<string, unknown>;
      if (
        typeof item.name !== 'string' ||
        typeof item.summary !== 'string' ||
        !Array.isArray(item.articleIds) ||
        item.articleIds.some((id) => typeof id !== 'string')
      ) {
        continue;
      }
      const name = clipText(item.name, 80);
      if (!isValidThemeText(name)) continue;
      const summary = clipText(item.summary, 220);
      const validIds = item.articleIds
        .map((id) => id.trim())
        .filter((id) => id && (!allowedArticleIds || allowedArticleIds.has(id)))
        .filter((id, index, ids) => ids.indexOf(id) === index);
      if (validIds.length === 0) continue;

      const key = normalizeThemeNameKey(name);
      const existing = mergedThemes.get(key);
      if (existing) {
        if (!existing.summary && summary) {
          existing.summary = summary;
        }
        for (const id of validIds) {
          if (existing.articleIds.length >= 4) break;
          if (!existing.articleIds.includes(id)) {
            existing.articleIds.push(id);
          }
        }
      } else {
        mergedThemes.set(key, {
          name,
          summary,
          articleIds: validIds.slice(0, 4),
        });
      }
    }
  }
  const themes = [...mergedThemes.values()].filter(
    (theme) => theme.articleIds.length >= 2,
  );

  const topSignal = normalizeStoryList(data.topSignal, allowedArticleIds);
  const worthYourTime = normalizeStoryList(
    data.worthYourTime,
    allowedArticleIds,
  );
  const whatChanged = normalizeStoryList(data.whatChanged, allowedArticleIds);
  const topStories =
    topSignal.length > 0
      ? topSignal
      : normalizeStoryList(data.topStories, allowedArticleIds);
  const missedStories =
    worthYourTime.length > 0
      ? worthYourTime.slice(0, 2)
      : normalizeStoryList(data.missedStories, allowedArticleIds).slice(0, 2);
  const uncertainty = Array.isArray(data.uncertainty)
    ? data.uncertainty
        .filter((item): item is string => typeof item === 'string')
        .map((item) => clipText(item, 220))
        .filter(Boolean)
        .slice(0, 3)
    : [];
  const takeaways = data.takeaways
    .filter((item): item is string => typeof item === 'string')
    .map((item) => clipText(item, 180))
    .filter(Boolean)
    .slice(0, 5);
  const hasUsableSelection =
    topStories.length > 0 ||
    missedStories.length > 0 ||
    whatChanged.length > 0 ||
    themes.length > 0;
  if (!hasUsableSelection) return null;

  return {
    headline: clipText(data.headline, 100) || 'Weekly Digest',
    summary: clipText(data.summary, 500),
    takeaways: resolveTakeaways(takeaways, themes),
    themes,
    topStories,
    missedStories,
    topSignal: topStories,
    worthYourTime: worthYourTime.length > 0 ? worthYourTime : missedStories,
    whatChanged,
    uncertainty,
  };
}

export const normalizeDigestResponse = normalizeCalmBriefingResponse;

function articleCategoryBucket(article: FeedArticleRow): string {
  return normalizeCategory(article.feed_category);
}

function selectWithinCategoryBucket(
  articles: FeedArticleRow[],
): FeedArticleRow[] {
  const selected: FeedArticleRow[] = [];
  const selectedIds = new Set<string>();
  const feedCounts = new Map<string, number>();

  const add = (article: FeedArticleRow): void => {
    if (selectedIds.has(article.id)) return;
    selectedIds.add(article.id);
    selected.push(article);
    feedCounts.set(article.feed_id, (feedCounts.get(article.feed_id) || 0) + 1);
  };

  const byScore = [...articles].sort(
    (a, b) => scoreArticle(b) - scoreArticle(a),
  );
  const byRecency = [...articles].sort(
    (a, b) => getArticleTime(b) - getArticleTime(a),
  );

  for (const article of byScore) {
    if (selected.length >= 30) break;
    if ((feedCounts.get(article.feed_id) || 0) >= 3) continue;
    add(article);
  }

  for (const article of byScore) {
    if (selected.length >= 45) break;
    if (selectedIds.has(article.id) || article.read) continue;
    if ((feedCounts.get(article.feed_id) || 0) >= 3) continue;
    add(article);
  }

  for (const article of byRecency) {
    if (selected.length >= WEEKLY_DIGEST_LIMIT) break;
    if (selectedIds.has(article.id)) continue;
    if ((feedCounts.get(article.feed_id) || 0) >= 3) continue;
    add(article);
  }

  for (const article of byScore) {
    if (selected.length >= WEEKLY_DIGEST_LIMIT) break;
    add(article);
  }

  const byFeed = new Map<string, FeedArticleRow[]>();
  for (const article of selected.slice(0, WEEKLY_DIGEST_LIMIT)) {
    const queue = byFeed.get(article.feed_id) ?? [];
    queue.push(article);
    byFeed.set(article.feed_id, queue);
  }
  const interleaved: FeedArticleRow[] = [];
  const queues = [...byFeed.values()];
  for (let round = 0; interleaved.length < WEEKLY_DIGEST_LIMIT; round += 1) {
    let addedInRound = false;
    for (const queue of queues) {
      if (round < queue.length) {
        interleaved.push(queue[round]);
        addedInRound = true;
      }
    }
    if (!addedInRound) break;
  }
  return interleaved;
}

function pickDigestSelection(articles: FeedArticleRow[]): FeedArticleRow[] {
  const byCategory = new Map<string, FeedArticleRow[]>();
  for (const article of articles) {
    const category = articleCategoryBucket(article);
    const group = byCategory.get(category) ?? [];
    group.push(article);
    byCategory.set(category, group);
  }

  if (byCategory.size <= 1) {
    return selectWithinCategoryBucket(articles);
  }

  const orderedCategoryQueues = [...byCategory.entries()]
    .map(([category, group]) => {
      const queue = selectWithinCategoryBucket(group);
      const topScore =
        queue.length > 0
          ? Math.max(...queue.map((item) => scoreArticle(item)))
          : -Infinity;
      const latestTime =
        queue.length > 0
          ? Math.max(...queue.map((item) => getArticleTime(item)))
          : 0;
      return { category, queue, topScore, latestTime };
    })
    .filter((entry) => entry.queue.length > 0)
    .sort(
      (a, b) =>
        b.topScore - a.topScore ||
        b.latestTime - a.latestTime ||
        a.category.localeCompare(b.category),
    )
    .map((entry) => entry.queue);

  const interleaved: FeedArticleRow[] = [];
  for (let round = 0; interleaved.length < WEEKLY_DIGEST_LIMIT; round += 1) {
    let addedInRound = false;
    for (const queue of orderedCategoryQueues) {
      if (interleaved.length >= WEEKLY_DIGEST_LIMIT) break;
      if (round < queue.length) {
        interleaved.push(queue[round]);
        addedInRound = true;
      }
    }
    if (!addedInRound) break;
  }

  return interleaved;
}

function buildArticleContext(
  article: FeedArticleRow,
  clusters: Map<string, DigestCluster>,
  referenceNow = Date.now(),
): WeeklyDigestArticleContext {
  const cluster = clusters.get(article.id);
  const summary = resolveArticleSummary(article);
  return {
    id: article.id,
    title: clipText(article.title, 180),
    feedTitle: clipText(article.feed_title?.trim() || 'Unknown Feed', 80),
    sourceUrl: clipText(sanitizeOutboundUrl(article.url), 240),
    summary: clipPlainText(summary, 240),
    categories: parseJsonArray(article.categories),
    read: Boolean(article.read),
    saved: Boolean(article.saved),
    publishedAtLabel: formatWindowLabel(
      getArticleTime(article) || referenceNow,
    ),
    score: scoreArticle(article),
    clusterId: cluster?.id || article.id,
    clusterSize: cluster?.articleIds.length || 1,
    relatedArticleIds: cluster?.articleIds || [article.id],
  };
}

function sanitizePromptArticleId(id: string): string {
  return id
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\s*\|\s*/g, '');
}

type DigestPromptCandidate = {
  prompt: string;
  includedArticleIds: Set<string>;
  corpus: WeeklyDigestArticleContext[];
  includedArticles: FeedArticleRow[];
};

function buildDigestPromptCandidate(
  representatives: FeedArticleRow[],
  clusters: DigestCluster[],
  windowStartLabel: string,
  windowEndLabel: string,
  referenceNow: number,
): DigestPromptCandidate {
  const clusterMap = clusterLookup(clusters);
  const promptArticles = pickDigestSelection(representatives).slice(
    0,
    WEEKLY_DIGEST_PROMPT_MAX_ARTICLES,
  );
  const corpus = promptArticles.map((article) =>
    buildArticleContext(article, clusterMap, referenceNow),
  );
  const { prompt, includedArticleIds } = buildWeeklyDigestPromptResult(
    windowStartLabel,
    windowEndLabel,
    corpus,
  );
  const includedArticles = promptArticles.filter((article) =>
    includedArticleIds.has(sanitizePromptArticleId(article.id)),
  );
  return {
    prompt,
    includedArticleIds,
    corpus,
    includedArticles,
  };
}

function normalizeKeyword(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

const THEME_STOP_WORDS = new Set([
  'about',
  'after',
  'again',
  'all',
  'also',
  'any',
  'are',
  'been',
  'being',
  'between',
  'both',
  'can',
  'could',
  'did',
  'does',
  'doing',
  'down',
  'each',
  'even',
  'from',
  'have',
  'here',
  'into',
  'just',
  'made',
  'more',
  'most',
  'much',
  'must',
  'need',
  'news',
  'not',
  'now',
  'only',
  'over',
  'people',
  'should',
  'some',
  'than',
  'that',
  'the',
  'their',
  'them',
  'then',
  'there',
  'these',
  'they',
  'thing',
  'things',
  'this',
  'those',
  'through',
  'too',
  'under',
  'very',
  'want',
  'what',
  'when',
  'where',
  'which',
  'while',
  'who',
  'will',
  'with',
  'would',
  'your',
]);

function tokenizeThemeText(value: string): string[] {
  return normalizeKeyword(value)
    .split(/\s+/)
    .map((token) => token.trim())
    .filter((token) => token.length >= 2 && !THEME_STOP_WORDS.has(token));
}

function collectThemePhrases(tokens: string[]): string[] {
  const phrases = new Set<string>();

  for (let start = 0; start < tokens.length; start += 1) {
    for (const length of [2, 3]) {
      if (start + length > tokens.length) continue;
      const phrase = tokens.slice(start, start + length).join(' ');
      if (phrase.split(/\s+/).length >= 2) {
        phrases.add(phrase);
      }
    }
  }

  return [...phrases];
}

function buildThemePhrasesForArticle(article: FeedArticleRow): string[] {
  const phrases = new Set<string>();

  for (const phrase of collectThemePhrases(tokenizeThemeText(article.title))) {
    phrases.add(phrase);
  }

  const categoryTokens = parseJsonArray(article.categories).flatMap((item) =>
    tokenizeThemeText(item),
  );
  if (categoryTokens.length >= 2) {
    for (const phrase of collectThemePhrases(categoryTokens)) {
      phrases.add(phrase);
    }
  }

  return [...phrases];
}

function deriveHeuristicThemes(
  articles: FeedArticleRow[],
): WeeklyDigestRawTheme[] {
  const phraseStats = new Map<
    string,
    { count: number; score: number; articleIds: Set<string> }
  >();

  for (const article of articles) {
    const score = scoreArticle(article);
    const phrases = new Set(buildThemePhrasesForArticle(article));

    for (const phrase of phrases) {
      const wordCount = phrase.split(/\s+/).filter(Boolean).length;
      if (wordCount < 2 || wordCount > 3) continue;

      const current = phraseStats.get(phrase) || {
        count: 0,
        score: 0,
        articleIds: new Set<string>(),
      };

      if (current.articleIds.has(article.id)) continue;
      current.articleIds.add(article.id);
      current.count += 1;
      current.score = Math.max(current.score, score);
      phraseStats.set(phrase, current);
    }
  }

  const orderedThemes = [...phraseStats.entries()]
    .map(([phrase, stats]) => ({
      phrase,
      count: stats.count,
      score: stats.score,
      articleIds: [...stats.articleIds],
      words: phrase.split(/\s+/).filter(Boolean).length,
    }))
    .filter((item) => item.count >= 2)
    .sort(
      (a, b) =>
        b.count - a.count ||
        b.words - a.words ||
        b.score - a.score ||
        a.phrase.localeCompare(b.phrase),
    )
    .slice(0, 4);

  return orderedThemes
    .map((theme) => {
      const matchingArticles = articles
        .filter((article) => theme.articleIds.includes(article.id))
        .sort((a, b) => scoreArticle(b) - scoreArticle(a))
        .slice(0, 4);
      if (matchingArticles.length < 2) return null;
      const title = toTitleCase(theme.phrase);
      const shownCount = Math.min(
        matchingArticles.length,
        DIGEST_THEME_ARTICLE_LIMIT,
      );

      return {
        name: title,
        summary: `${shownCount} articles centered on ${title}.`,
        articleIds: matchingArticles.map((article) => article.id),
      } satisfies WeeklyDigestRawTheme;
    })
    .filter((theme): theme is WeeklyDigestRawTheme => theme !== null);
}

function getStoryStatus(
  article: FeedArticleRow,
  cluster?: DigestCluster,
  now = Date.now(),
): 'new' | 'ongoing' {
  const age = now - getArticleTime(article);
  return (cluster && cluster.articleIds.length > 1) || age > 2 * DAY_MS
    ? 'ongoing'
    : 'new';
}

function resolveStories(
  stories: WeeklyDigestRawStory[],
  articleMap: Map<string, FeedArticleRow>,
  fallback: FeedArticleRow[],
  minimumCount: number,
  clusters: Map<string, DigestCluster>,
  now = Date.now(),
): WeeklyDigestStory[] {
  const resolved: WeeklyDigestStory[] = [];
  const usedClusters = new Set<string>();

  for (const story of stories) {
    const article = articleMap.get(toText(story.articleId));
    if (!article) continue;
    const cluster = clusters.get(article.id);
    const clusterId = cluster?.id || article.id;
    if (usedClusters.has(clusterId)) continue;
    usedClusters.add(clusterId);
    resolved.push({
      article,
      reason: clipText(story.reason, 220),
      status: story.status || getStoryStatus(article, cluster, now),
      uncertainty: clipText(story.uncertainty, 220) || undefined,
      sourceCount: cluster?.feedIds.length || 1,
      relatedArticleIds: cluster?.articleIds || [article.id],
    });
  }

  for (const article of fallback) {
    if (resolved.length >= Math.max(stories.length, minimumCount)) break;
    const cluster = clusters.get(article.id);
    const clusterId = cluster?.id || article.id;
    if (usedClusters.has(clusterId)) continue;
    usedClusters.add(clusterId);
    resolved.push({
      article,
      reason: '',
      status: getStoryStatus(article, cluster, now),
      sourceCount: cluster?.feedIds.length || 1,
      relatedArticleIds: cluster?.articleIds || [article.id],
    });
  }

  return resolved.slice(0, Math.max(stories.length, minimumCount));
}

const THEME_COUNT_WORDS: Record<string, number> = {
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
};

const COUNT_TO_THEME_WORD: Record<number, string> = {
  1: 'one',
  2: 'two',
  3: 'three',
};

function reconcileThemeSummaryCount(
  summary: string,
  linkCount: number,
): string {
  if (linkCount <= 0 || !summary) return summary;
  return summary.replace(
    /\b(\d+|one|two|three|four|five|six|seven|eight|nine|ten)\s+(articles?|stories)\b/gi,
    (match, rawCount: string, rawNoun: string) => {
      const lowerCount = rawCount.toLowerCase();
      const parsed =
        lowerCount in THEME_COUNT_WORDS
          ? THEME_COUNT_WORDS[lowerCount]
          : Number(rawCount);
      if (!Number.isFinite(parsed) || parsed === linkCount) return match;
      const isWord = lowerCount in THEME_COUNT_WORDS;
      const isCapitalized =
        rawCount.charAt(0) !== rawCount.charAt(0).toLowerCase();
      const baseWord = COUNT_TO_THEME_WORD[linkCount];
      const formattedCount =
        isWord && baseWord
          ? isCapitalized
            ? baseWord.charAt(0).toUpperCase() + baseWord.slice(1)
            : baseWord
          : String(linkCount);
      const isStoryNoun = /^stor/i.test(rawNoun);
      const formattedNoun = isStoryNoun
        ? linkCount === 1
          ? 'story'
          : 'stories'
        : linkCount === 1
          ? 'article'
          : 'articles';
      return `${formattedCount} ${formattedNoun}`;
    },
  );
}

function resolveThemes(
  themes: WeeklyDigestRawTheme[],
  articleMap: Map<string, FeedArticleRow>,
): WeeklyDigestTheme[] {
  const resolvedByKey = new Map<string, WeeklyDigestTheme>();

  for (const theme of themes) {
    if (!theme || typeof theme !== 'object') continue;
    const rawIds = Array.isArray(theme.articleIds) ? theme.articleIds : [];
    const articles = rawIds
      .map((id) => articleMap.get(toText(id)))
      .filter((article): article is FeedArticleRow => Boolean(article));

    if (articles.length === 0) continue;

    const name = clipText(theme.name, 80);
    if (!isValidThemeText(name)) continue;

    const summary = clipText(theme.summary, 220);
    const key = normalizeThemeNameKey(name);
    const existing = resolvedByKey.get(key);
    if (existing) {
      if (!existing.summary && summary) {
        existing.summary = summary;
      }
      const seenIds = new Set(existing.articles.map((item) => item.id));
      for (const article of articles) {
        if (seenIds.has(article.id)) continue;
        seenIds.add(article.id);
        existing.articles.push(article);
      }
      const shownCount = Math.min(
        existing.articles.length,
        DIGEST_THEME_ARTICLE_LIMIT,
      );
      existing.summary = reconcileThemeSummaryCount(
        existing.summary,
        shownCount,
      );
      continue;
    }

    const dedupedArticles: FeedArticleRow[] = [];
    const seenIds = new Set<string>();
    for (const article of articles) {
      if (seenIds.has(article.id)) continue;
      seenIds.add(article.id);
      dedupedArticles.push(article);
    }

    const shownCount = Math.min(
      dedupedArticles.length,
      DIGEST_THEME_ARTICLE_LIMIT,
    );
    resolvedByKey.set(key, {
      name,
      summary: reconcileThemeSummaryCount(summary, shownCount),
      articles: dedupedArticles,
    });
  }

  return [...resolvedByKey.values()];
}

function deriveActiveFeeds(
  articles: FeedArticleRow[],
): Array<{ feedId: string; title: string; count: number }> {
  const counts = new Map<
    string,
    { feedId: string; title: string; count: number }
  >();

  for (const article of articles) {
    const current = counts.get(article.feed_id) || {
      feedId: article.feed_id,
      title: article.feed_title?.trim() || 'Unknown Feed',
      count: 0,
    };
    current.count += 1;
    counts.set(article.feed_id, current);
  }

  return [...counts.values()].sort(
    (a, b) =>
      b.count - a.count ||
      a.title.localeCompare(b.title) ||
      a.feedId.localeCompare(b.feedId),
  );
}

type DigestFlight = {
  promise: Promise<WeeklyDigestResult>;
  controller: AbortController;
  waiters: number;
};

const inFlightDigests = new Map<string, DigestFlight>();

async function buildWeeklyDigestRaw(
  articles: FeedArticleRow[],
  now: number,
  windowDays: number,
  clusters: DigestCluster[],
  promptCandidate: DigestPromptCandidate,
  digestClient: Awaited<ReturnType<typeof getConfiguredAiClient>>,
  startedRevision: number,
  signal?: AbortSignal,
  expectedConfigRevision?: string,
): Promise<{
  raw: WeeklyDigestRaw;
  source: 'ai' | 'empty' | 'fallback';
  skippedDueToCooldown?: boolean;
}> {
  if (articles.length === 0) {
    return {
      raw: buildDeterministicBriefing(articles, now, clusters, windowDays),
      source: 'empty',
    };
  }

  const db = getDb();
  const { prompt, includedArticleIds, corpus } = promptCandidate;
  const canAttemptAi =
    Boolean(digestClient) &&
    corpus.length > 0 &&
    getAiConfigRevision(db) === startedRevision;
  const cooldownActive = canAttemptAi && isDigestAiCooldownActive(db, now);

  const applyDigestBackoffCooldown = () => {
    if (
      getAiConfigRevision(db) === startedRevision &&
      (!expectedConfigRevision ||
        isAiConfigRevisionCurrent(getDb(), expectedConfigRevision))
    ) {
      setProviderCooldown(
        AI_DIGEST_COOLDOWN_TYPE,
        Math.min(now + DIGEST_TRUNCATION_COOLDOWN_MS, now + MAX_RETRY_DELAY_MS),
        now,
      );
    }
  };

  if (canAttemptAi && digestClient && !cooldownActive) {
    try {
      const promptedArticleIds = new Set(includedArticleIds);
      for (const item of corpus) {
        if (!includedArticleIds.has(sanitizePromptArticleId(item.id))) continue;
        const cleanClusterId = item.clusterId.replace(/\s+/g, ' ').trim();
        if (cleanClusterId) promptedArticleIds.add(cleanClusterId);
        const safeClusterId = sanitizePromptArticleId(item.clusterId);
        if (safeClusterId) promptedArticleIds.add(safeClusterId);
        for (const relatedId of item.relatedArticleIds
          .map((id) => id.replace(/\s+/g, ' ').trim())
          .filter(Boolean)
          .slice(0, 4)) {
          promptedArticleIds.add(relatedId);
          const safeRelatedId = sanitizePromptArticleId(relatedId);
          if (safeRelatedId) promptedArticleIds.add(safeRelatedId);
        }
      }
      const digestMaxTokens = digestClient.isReasoning
        ? WEEKLY_DIGEST_REASONING_MAX_TOKENS
        : WEEKLY_DIGEST_MAX_TOKENS;
      const completion = await digestClient.completeChatWithMeta(
        WEEKLY_DIGEST_SYSTEM_PROMPT,
        prompt,
        digestMaxTokens,
        { jsonMode: true, signal },
      );

      if (completion && getAiConfigRevision(db) === startedRevision) {
        const extracted = completion.text
          ? extractDigestJson(completion.text)
          : null;
        const parsed =
          extracted !== null
            ? normalizeCalmBriefingResponse(extracted, promptedArticleIds)
            : null;
        if (parsed) return { raw: parsed, source: 'ai' };
        if (completion.finishReason === 'length') {
          console.warn(
            '[digest] AI briefing response truncated at output token limit',
            {
              model: completion.model ?? null,
              finishReason: completion.finishReason,
            },
          );
          throw new AiTruncationError(
            'AI provider returned truncated digest JSON at output token limit',
          );
        }
        if (extracted === null) {
          console.warn(
            '[digest] AI briefing returned unparseable JSON; using deterministic fallback',
            {
              model: completion.model ?? null,
              finishReason: completion.finishReason ?? null,
            },
          );
          applyDigestBackoffCooldown();
        }
      }
    } catch (error) {
      if (signal?.aborted) {
        throw signal.reason instanceof Error
          ? signal.reason
          : error instanceof Error
            ? error
            : new DOMException('Aborted', 'AbortError');
      }
      const providerError =
        error instanceof ProviderHttpError
          ? error
          : error instanceof Error && error.cause instanceof ProviderHttpError
            ? error.cause
            : null;
      const truncationError =
        error instanceof AiTruncationError
          ? error
          : error instanceof Error && error.cause instanceof AiTruncationError
            ? error.cause
            : null;
      if (
        getAiConfigRevision(db) === startedRevision &&
        providerError &&
        [400, 401, 402, 403, 404, 429].includes(providerError.status) &&
        (!expectedConfigRevision ||
          isAiConfigRevisionCurrent(getDb(), expectedConfigRevision))
      ) {
        setProviderCooldown(
          AI_PROCESS_JOB_TYPE,
          Math.min(
            Math.max(now + 60_000, providerError.retryAt ?? 0),
            now + MAX_RETRY_DELAY_MS,
          ),
          now,
        );
      } else if (truncationError) {
        applyDigestBackoffCooldown();
      }
      console.warn(
        '[digest] AI briefing failed; using deterministic fallback',
        error,
      );
    }
  }

  return {
    raw: buildDeterministicBriefing(articles, now, clusters, windowDays),
    source: 'fallback',
    ...(cooldownActive ? { skippedDueToCooldown: true } : {}),
  };
}

export function buildDeterministicBriefing(
  articles: FeedArticleRow[],
  now = Date.now(),
  clusters: DigestCluster[] = deduplicateDigestArticles(articles).clusters,
  windowDays = WEEKLY_DIGEST_WINDOW_DAYS,
): WeeklyDigestRaw {
  const clusterMap = clusterLookup(clusters);
  const representatives = articles.filter((article) => {
    const cluster = clusterMap.get(article.id);
    return !cluster || cluster.representativeId === article.id;
  });
  const heuristics = deriveHeuristicThemes(representatives);
  const topSignal = selectHeuristicTopStories(representatives).map(
    (article) => {
      const summary = resolveArticleSummary(article);
      return {
        articleId: article.id,
        status: getStoryStatus(article, clusterMap.get(article.id), now),
        reason: summary
          ? clipPlainText(summary, 160)
          : `Representative article from ${article.feed_title?.trim() || 'this feed'}.`,
      };
    },
  );
  const worthYourTime = selectHeuristicWorthStories(representatives).map(
    (article) => {
      const summary = resolveArticleSummary(article);
      return {
        articleId: article.id,
        status: getStoryStatus(article, clusterMap.get(article.id), now),
        reason: summary
          ? `${article.read ? 'Worth revisiting' : 'Unread and worth a look'}: ${clipPlainText(summary, 130)}`
          : article.read
            ? 'A useful story to revisit.'
            : 'Unread article worth a look.',
      };
    },
  );
  const whatChanged = selectHeuristicWhatChanged(representatives, now).map(
    (article) => {
      const summary = resolveArticleSummary(article);
      const lead = summary
        ? clipPlainText(summary, 140)
        : clipText(article.title, 140);
      return {
        articleId: article.id,
        status: getStoryStatus(article, clusterMap.get(article.id), now),
        reason: `Published ${formatWindowLabel(getArticleTime(article))}; ${lead}.`,
      };
    },
  );
  const uncertainty = clusters.some((cluster) => cluster.feedIds.length > 1)
    ? [
        'Some storylines are covered by multiple feeds; open the source links to compare the details.',
      ]
    : [];
  const missedStories = selectHeuristicMissedStories(representatives).map(
    (article) => {
      const summary = resolveArticleSummary(article);
      return {
        articleId: article.id,
        status: getStoryStatus(article, clusterMap.get(article.id), now),
        reason: summary
          ? `Unread but notable: ${clipPlainText(summary, 140)}`
          : 'Unread article worth a look.',
      };
    },
  );

  return {
    headline: 'A calm look at your reading',
    summary:
      articles.length === 0
        ? `No eligible articles arrived in the last ${windowDays} day${windowDays === 1 ? '' : 's'}.`
        : `${articles.length} eligible ${articles.length === 1 ? 'story' : 'stories'} from ${new Set(articles.map((article) => article.feed_id)).size} feeds over the last ${windowDays} day${windowDays === 1 ? '' : 's'}. This briefing groups related coverage and keeps the full reading set available below.`,
    takeaways: heuristics
      .slice(0, 3)
      .map((theme) => `${theme.name}: ${theme.summary}`),
    themes: heuristics,
    topStories: topSignal,
    missedStories,
    topSignal,
    worthYourTime,
    whatChanged,
    uncertainty,
  };
}

export function extractDigestJson(value: string): unknown {
  try {
    return parseLlmJsonObject(value);
  } catch {
    return null;
  }
}

const selectUniqueByFeed = (
  articles: FeedArticleRow[],
  limit: number,
): FeedArticleRow[] => {
  const sorted = [...articles].sort(
    (a, b) => scoreArticle(b) - scoreArticle(a),
  );
  const selected: FeedArticleRow[] = [];
  const selectedIds = new Set<string>();
  const feedCounts = new Map<string, number>();
  const distinctCategories = new Set(
    sorted.map((article) => articleCategoryBucket(article)),
  );

  if (distinctCategories.size > 1 && limit > 1) {
    const seenCategories = new Set<string>();
    for (const article of sorted) {
      if (selected.length >= limit) break;
      const category = articleCategoryBucket(article);
      if (seenCategories.has(category)) continue;
      seenCategories.add(category);
      selected.push(article);
      selectedIds.add(article.id);
      feedCounts.set(
        article.feed_id,
        (feedCounts.get(article.feed_id) || 0) + 1,
      );
    }
  }

  for (const article of sorted) {
    if (selected.length >= limit) break;
    if (selectedIds.has(article.id)) continue;
    if ((feedCounts.get(article.feed_id) || 0) >= 2) continue;
    selected.push(article);
    selectedIds.add(article.id);
    feedCounts.set(article.feed_id, (feedCounts.get(article.feed_id) || 0) + 1);
  }

  if (selected.length < limit) {
    for (const article of sorted) {
      if (selected.length >= limit || selectedIds.has(article.id)) continue;
      selected.push(article);
      selectedIds.add(article.id);
    }
  }

  return selected
    .sort(
      (a, b) =>
        scoreArticle(b) - scoreArticle(a) ||
        getArticleTime(b) - getArticleTime(a),
    )
    .slice(0, limit);
};

function selectHeuristicTopStories(
  articles: FeedArticleRow[],
): FeedArticleRow[] {
  return selectUniqueByFeed(articles, 5);
}

function selectHeuristicWorthStories(
  articles: FeedArticleRow[],
): FeedArticleRow[] {
  return selectUniqueByFeed(
    [...articles].sort(
      (a, b) =>
        Number(b.read === 0 || b.saved) - Number(a.read === 0 || a.saved) ||
        scoreArticle(b) - scoreArticle(a),
    ),
    5,
  );
}

function selectHeuristicWhatChanged(
  articles: FeedArticleRow[],
  now = Date.now(),
): FeedArticleRow[] {
  return [...articles]
    .sort(
      (a, b) =>
        getArticleTime(b) - getArticleTime(a) ||
        scoreArticle(b) - scoreArticle(a),
    )
    .filter((article) => getArticleTime(article) >= now - 3 * DAY_MS)
    .slice(0, 5);
}

function selectHeuristicMissedStories(
  articles: FeedArticleRow[],
): FeedArticleRow[] {
  const unread = [...articles]
    .filter((article) => !article.read)
    .sort((a, b) => scoreArticle(b) - scoreArticle(a));
  const read = [...articles]
    .filter((article) => Boolean(article.read))
    .sort((a, b) => scoreArticle(b) - scoreArticle(a));
  return [...unread, ...read].slice(0, 2);
}

function getWindowPureHideOnOpenArticleIds(
  windowArticles: DigestArticleRow[],
  db?: ReturnType<typeof getDb>,
): Set<string> {
  const candidateIds: string[] = [];
  for (const article of windowArticles) {
    if (
      !article.cleared_at &&
      !article.thumbs_down &&
      !article.rejected &&
      article.hidden &&
      article.read
    ) {
      candidateIds.push(article.id);
    }
  }
  return getPureHideOnOpenArticleIds(candidateIds, db);
}

function getInclusionCounts(
  windowArticles: DigestArticleRow[],
  eligibleArticles: DigestArticleRow[],
  representativeCount: number,
  pureHideOnOpenIds?: ReadonlySet<string>,
): DigestInclusionCounts {
  const resolvedPureHideOnOpenIds =
    pureHideOnOpenIds ?? getWindowPureHideOnOpenArticleIds(windowArticles);
  const excludedArticles = windowArticles.length - eligibleArticles.length;
  let excludedThumbsDown = 0;
  let excludedRejected = 0;
  let excludedHiddenUnread = 0;

  for (const article of windowArticles) {
    if (article.cleared_at) continue;
    if (article.thumbs_down) excludedThumbsDown += 1;
    else if (article.rejected) excludedRejected += 1;
    else if (
      article.hidden &&
      (!article.read || !resolvedPureHideOnOpenIds.has(article.id))
    )
      excludedHiddenUnread += 1;
  }

  return {
    windowArticles: windowArticles.length,
    eligibleArticles: eligibleArticles.length,
    excludedArticles,
    excludedThumbsDown,
    excludedRejected,
    excludedHiddenUnread,
    visibleUnread: eligibleArticles.filter(
      (article) => !article.read && !article.hidden,
    ).length,
    hiddenRead: eligibleArticles.filter((article) =>
      Boolean(article.read && article.hidden),
    ).length,
    read: eligibleArticles.filter((article) => Boolean(article.read)).length,
    unread: eligibleArticles.filter((article) => !article.read).length,
    saved: eligibleArticles.filter((article) => Boolean(article.saved)).length,
    duplicateArticles: Math.max(
      0,
      eligibleArticles.length - representativeCount,
    ),
    deduplicatedArticles: representativeCount,
  };
}

function resolveBriefing(
  raw: WeeklyDigestRaw,
  articleMap: Map<string, FeedArticleRow>,
  representatives: FeedArticleRow[],
  clusters: DigestCluster[],
  now: number,
  preserveExactStories = false,
): CalmDailyBriefing {
  const clusterMap = clusterLookup(clusters);
  const rawTopSignal = raw.topSignal?.length ? raw.topSignal : raw.topStories;
  const rawWorth = raw.worthYourTime?.length
    ? raw.worthYourTime
    : raw.missedStories;
  const rawChanged = raw.whatChanged || [];
  const topSignal = resolveStories(
    rawTopSignal,
    articleMap,
    preserveExactStories ? [] : selectHeuristicTopStories(representatives),
    preserveExactStories ? 0 : 1,
    clusterMap,
    now,
  ).slice(0, 3);
  const worthYourTime = resolveStories(
    rawWorth,
    articleMap,
    preserveExactStories ? [] : selectHeuristicWorthStories(representatives),
    preserveExactStories ? 0 : 2,
    clusterMap,
    now,
  ).slice(0, 5);
  const whatChanged = resolveStories(
    rawChanged,
    articleMap,
    preserveExactStories
      ? []
      : selectHeuristicWhatChanged(representatives, now),
    preserveExactStories ? 0 : 1,
    clusterMap,
    now,
  ).slice(0, 5);

  return {
    headline: raw.headline || 'A calm look at your reading',
    summary: raw.summary || '',
    topSignal,
    worthYourTime,
    whatChanged,
    uncertainty: (raw.uncertainty || [])
      .map((item) => clipText(item, 220))
      .filter(Boolean)
      .slice(0, 3),
  };
}

function buildDigestResult(
  raw: WeeklyDigestRaw,
  allArticles: DigestArticleRow[],
  windowStart: number,
  windowEnd: number,
  now: number,
  windowDays: number,
  cacheHit: boolean,
  generatedAt: number,
  aiEnabled: boolean,
  aiGenerated: boolean,
  inclusionCounts: DigestInclusionCounts,
  clusters: DigestCluster[],
  history: DigestHistoryEntry[],
  meta: {
    category?: string | null;
    feedId?: string | null;
    signature?: string;
    isHistorical?: boolean;
    preserveExactStories?: boolean;
  } = {},
): WeeklyDigestResult {
  const isHistorical = Boolean(meta.isHistorical);
  const preserveSavedIssue = isHistorical || Boolean(meta.preserveExactStories);
  const articleMap = new Map(
    allArticles.map((article) => [article.id, article]),
  );
  const representatives = clusters
    .map((cluster) => articleMap.get(cluster.representativeId))
    .filter((article): article is DigestArticleRow => Boolean(article));
  const resolvedThemes = resolveThemes(raw.themes, articleMap);
  const fallbackThemes = preserveSavedIssue
    ? []
    : resolveThemes(deriveHeuristicThemes(representatives), articleMap);
  const hasRecordedStories =
    (raw.topSignal?.length ?? 0) > 0 ||
    (raw.topStories?.length ?? 0) > 0 ||
    (raw.worthYourTime?.length ?? 0) > 0 ||
    (raw.missedStories?.length ?? 0) > 0 ||
    (raw.whatChanged?.length ?? 0) > 0;
  const preserveExactStories = preserveSavedIssue && hasRecordedStories;
  const briefing = resolveBriefing(
    raw,
    articleMap,
    representatives,
    clusters,
    now,
    preserveExactStories,
  );
  const topStories = resolveStories(
    raw.topStories,
    articleMap,
    preserveExactStories ? [] : selectHeuristicTopStories(representatives),
    preserveExactStories ? 0 : 1,
    clusterLookup(clusters),
    now,
  );
  const missedStories = resolveStories(
    raw.missedStories,
    articleMap,
    preserveExactStories ? [] : selectHeuristicMissedStories(representatives),
    preserveExactStories ? 0 : 2,
    clusterLookup(clusters),
    now,
  );

  const isEmptyWindow = allArticles.length === 0;
  const effectiveAiGenerated = !isEmptyWindow && Boolean(aiGenerated);
  const synthesisStatus: DigestSynthesisStatus = isEmptyWindow
    ? 'empty'
    : effectiveAiGenerated
      ? 'ai'
      : aiEnabled
        ? 'fallback'
        : 'heuristic';

  return {
    totalArticles: allArticles.length,
    totalFeeds: new Set(allArticles.map((article) => article.feed_id)).size,
    unreadArticles: allArticles.filter((article) => !article.read).length,
    savedArticles: allArticles.filter((article) => Boolean(article.saved))
      .length,
    windowStart,
    windowEnd,
    generatedAt,
    cacheHit,
    aiEnabled,
    aiGenerated: effectiveAiGenerated,
    synthesisStatus,
    windowDays,
    headline: raw.headline || briefing.headline,
    summary: raw.summary || briefing.summary,
    takeaways: resolveTakeaways(raw.takeaways, raw.themes),
    themes: resolvedThemes.length ? resolvedThemes : fallbackThemes,
    topStories,
    missedStories,
    activeFeeds: deriveActiveFeeds(allArticles),
    allArticles,
    totalPages: Math.max(
      1,
      Math.ceil(allArticles.length / WEEKLY_DIGEST_LIMIT),
    ),
    limit: WEEKLY_DIGEST_LIMIT,
    briefing,
    inclusionCounts,
    clusters,
    history,
    deduplicatedArticles: representatives.length,
    category: meta.category ?? null,
    feedId: meta.feedId ?? null,
    signature: meta.signature ?? '',
    isHistorical,
  };
}

function queryWindowArticles(
  db: ReturnType<typeof getDb>,
  windowStart: number,
  windowEnd: number,
  scope?: DigestScope,
  now = Date.now(),
): DigestArticleRow[] {
  const whereParts = [
    'f.enabled = 1',
    'a.cleared_at IS NULL',
    '(a.snoozed_until IS NULL OR a.snoozed_until <= ?)',
    'COALESCE(a.published_at, a.fetched_at) >= ?',
    'COALESCE(a.published_at, a.fetched_at) <= ?',
  ];
  const params: Array<string | number> = [now, windowStart, windowEnd];
  const cleanCategory = normalizeScopeValue(scope?.category);
  const cleanFeedId = normalizeScopeValue(scope?.feedId);
  if (cleanCategory) {
    whereParts.push('normalize_category(f.category) = ?');
    params.push(cleanCategory);
  }
  if (cleanFeedId) {
    whereParts.push('a.feed_id = ?');
    params.push(cleanFeedId);
  }
  if (!cleanCategory && !cleanFeedId) {
    whereParts.push('COALESCE(f.hide_globally, 0) = 0');
    whereParts.push('(f.snoozed_until IS NULL OR f.snoozed_until <= ?)');
    params.push(windowEnd);
  }
  const select = `${buildFeedArticleSelect()} WHERE ${whereParts.join(' AND ')} ORDER BY ${rankingOrderExpression('a')} DESC, COALESCE(a.published_at, a.fetched_at) DESC`;
  const rows = db.prepare(select).all(...params) as DigestQueryArticleRow[];
  return rows.map(normalizeDigestArticleRow);
}

function filterEligibleArticles(
  windowArticles: DigestArticleRow[],
  pureHideOnOpenIds: ReadonlySet<string>,
  now = Date.now(),
): DigestArticleRow[] {
  return windowArticles.filter(
    (article) =>
      !article.cleared_at &&
      !isArticleSnoozed(article.snoozed_until, now) &&
      !article.thumbs_down &&
      !article.rejected &&
      (!article.hidden ||
        (Boolean(article.read) && pureHideOnOpenIds.has(article.id))),
  );
}

function projectDigestArticle(
  article: FeedArticleRow,
  referenceNow?: number,
): DigestArticle {
  const precomputed = (article as DigestArticleRow).rank_score;
  const computedScore =
    typeof precomputed === 'number' && Number.isFinite(precomputed)
      ? precomputed
      : scoreArticle(article, referenceNow);
  const rankScore = Number.isFinite(computedScore)
    ? Math.round(computedScore * 1000) / 1000
    : 0;
  return {
    id: article.id,
    feed_id: article.feed_id,
    url: article.url,
    external_url: article.external_url || null,
    comments_url: article.comments_url || null,
    title: article.title,
    author: article.author ?? null,
    summary: clipPlainText(
      resolveArticleSummary(article),
      DIGEST_PROJECTED_SUMMARY_MAX_CHARS,
    ),
    feed_title: article.feed_title ?? null,
    feed_open_mode: article.feed_open_mode ?? null,
    published_at: article.published_at ?? null,
    fetched_at: article.fetched_at ?? null,
    read: Number(article.read),
    saved: Number(article.saved),
    hidden: Number(article.hidden),
    rank_score: rankScore,
    ...(article.thumbs_up ? { thumbs_up: 1 } : {}),
    ...(article.thumbs_down ? { thumbs_down: 1 } : {}),
  };
}

function projectDigestStory(
  story: WeeklyDigestStory,
  toArticle: (article: FeedArticleRow) => DigestArticle,
): SharedWeeklyDigestStory<DigestArticle> {
  return {
    article: toArticle(story.article),
    reason: story.reason,
    status: story.status,
    ...(story.uncertainty !== undefined
      ? { uncertainty: story.uncertainty }
      : {}),
    sourceCount: story.sourceCount,
    relatedArticleIds: story.relatedArticleIds,
  };
}

export function projectDigestResponse(
  digest: WeeklyDigestResult,
): SharedWeeklyDigestResult<DigestArticle> {
  const projectedById = new Map<string, DigestArticle>();
  const toArticle = (article: FeedArticleRow): DigestArticle => {
    let projected = projectedById.get(article.id);
    if (!projected) {
      projected = projectDigestArticle(article, digest.windowEnd);
      projectedById.set(article.id, projected);
    }
    return projected;
  };
  const allArticles = digest.allArticles.map(toArticle);

  return {
    totalArticles: digest.totalArticles,
    totalFeeds: digest.totalFeeds,
    unreadArticles: digest.unreadArticles,
    savedArticles: digest.savedArticles,
    windowStart: digest.windowStart,
    windowEnd: digest.windowEnd,
    generatedAt: digest.generatedAt,
    cacheHit: digest.cacheHit,
    aiEnabled: digest.aiEnabled,
    aiGenerated: digest.aiGenerated,
    synthesisStatus: digest.synthesisStatus,
    windowDays: digest.windowDays,
    headline: digest.headline,
    summary: digest.summary,
    takeaways: digest.takeaways,
    themes: digest.themes.map((theme) => {
      const articles = theme.articles
        .slice(0, DIGEST_THEME_ARTICLE_LIMIT)
        .map(toArticle);
      return {
        name: theme.name,
        summary: reconcileThemeSummaryCount(theme.summary, articles.length),
        articles,
      };
    }),
    topStories: digest.topStories.map((story) =>
      projectDigestStory(story, toArticle),
    ),
    missedStories: digest.missedStories.map((story) =>
      projectDigestStory(story, toArticle),
    ),
    activeFeeds: digest.activeFeeds,
    allArticles,
    totalPages: digest.totalPages,
    limit: digest.limit,
    briefing: {
      headline: digest.briefing.headline,
      summary: digest.briefing.summary,
      topSignal: digest.briefing.topSignal.map((story) =>
        projectDigestStory(story, toArticle),
      ),
      worthYourTime: digest.briefing.worthYourTime.map((story) =>
        projectDigestStory(story, toArticle),
      ),
      whatChanged: digest.briefing.whatChanged.map((story) =>
        projectDigestStory(story, toArticle),
      ),
      uncertainty: digest.briefing.uncertainty,
    },
    inclusionCounts: digest.inclusionCounts,
    history: digest.history.map(
      ({ raw: _raw, articleIds: _articleIds, clusters: _clusters, ...entry }) =>
        entry,
    ),
    deduplicatedArticles: digest.deduplicatedArticles,
    category: digest.category,
    feedId: digest.feedId,
    signature: digest.signature,
    isHistorical: digest.isHistorical,
  };
}

function resolveFeedTitle(
  db: ReturnType<typeof getDb>,
  feedId: string | null,
  articles: DigestArticleRow[],
): string | null {
  if (!feedId) return null;
  const fromArticle = articles.find((item) => item.feed_id === feedId);
  const trimmedFromArticle = fromArticle?.feed_title?.trim();
  if (trimmedFromArticle) return trimmedFromArticle;
  const row = db.prepare('SELECT title FROM feeds WHERE id = ?').get(feedId) as
    { title: string | null } | undefined;
  return row?.title?.trim() || null;
}

type StoredDigestSnapshot = {
  signature: string;
  generatedAt: number;
  windowDays: number;
  category?: string | null;
  feedId?: string | null;
  articleIds?: string[];
  clusters?: DigestCluster[];
  deduplicatedArticles?: number;
  source?: 'ai' | 'empty' | 'fallback';
  raw: WeeklyDigestRaw;
};

function dedupeSnapshotArticleIds(articleIds: readonly unknown[]): string[] {
  const uniqueIds: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < articleIds.length; i += 1) {
    const raw = articleIds[i];
    if (typeof raw !== 'string') continue;
    const trimmed = trimIdFast(raw);
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    uniqueIds.push(trimmed);
    if (uniqueIds.length >= SNAPSHOT_MAX_ARTICLE_IDS) break;
  }
  return uniqueIds;
}

function hasRecordedDigestStories(raw: WeeklyDigestRaw): boolean {
  return (
    (raw.topSignal?.length ?? 0) > 0 ||
    (raw.topStories?.length ?? 0) > 0 ||
    (raw.worthYourTime?.length ?? 0) > 0 ||
    (raw.missedStories?.length ?? 0) > 0 ||
    (raw.whatChanged?.length ?? 0) > 0
  );
}

function hydrateSnapshotDigest(
  db: ReturnType<typeof getDb>,
  snapshot: StoredDigestSnapshot,
  aiEnabled: boolean,
  history: DigestHistoryEntry[],
  isHistorical: boolean,
  now = Date.now(),
): WeeklyDigestResult {
  const windowDays = normalizeWindowDays(snapshot.windowDays);
  const windowEnd =
    Number.isFinite(snapshot.generatedAt) && snapshot.generatedAt > 0
      ? snapshot.generatedAt
      : Date.now();
  const windowStart = windowEnd - windowDays * DAY_MS;

  let windowArticles: DigestArticleRow[];
  let allArticles: DigestArticleRow[];
  let pureHideOnOpenIds: ReadonlySet<string>;
  let preserveOrder = false;

  if (Array.isArray(snapshot.articleIds)) {
    preserveOrder = true;
    const uniqueIds = dedupeSnapshotArticleIds(snapshot.articleIds);

    if (uniqueIds.length === 0) {
      windowArticles = [];
      allArticles = [];
      pureHideOnOpenIds = new Set();
    } else {
      const isGlobalSnapshot =
        !normalizeScopeValue(snapshot.category) &&
        !normalizeScopeValue(snapshot.feedId);
      const rows: DigestArticleRow[] = [];
      for (
        let offset = 0;
        offset < uniqueIds.length;
        offset += SNAPSHOT_SQL_CHUNK_SIZE
      ) {
        const chunk = uniqueIds.slice(offset, offset + SNAPSHOT_SQL_CHUNK_SIZE);
        const placeholders = chunk.map(() => '?').join(', ');
        const whereClause = isGlobalSnapshot
          ? `WHERE f.enabled = 1 AND COALESCE(f.hide_globally, 0) = 0 AND (f.snoozed_until IS NULL OR f.snoozed_until <= ?) AND a.id IN (${placeholders})`
          : `WHERE f.enabled = 1 AND a.id IN (${placeholders})`;
        const queryParams: Array<string | number> = isGlobalSnapshot
          ? [now, ...chunk]
          : chunk;
        const chunkRows = (
          db
            .prepare(`${buildFeedArticleSelect()} ${whereClause}`)
            .all(...queryParams) as DigestQueryArticleRow[]
        ).map(normalizeDigestArticleRow);
        rows.push(...chunkRows);
      }
      const orderIndex = new Map(uniqueIds.map((id, idx) => [id, idx]));
      windowArticles = rows.sort(
        (a, b) =>
          (orderIndex.get(a.id) ?? Number.MAX_SAFE_INTEGER) -
          (orderIndex.get(b.id) ?? Number.MAX_SAFE_INTEGER),
      );
      pureHideOnOpenIds = getWindowPureHideOnOpenArticleIds(windowArticles, db);
      allArticles = filterEligibleArticles(
        windowArticles,
        pureHideOnOpenIds,
        now,
      );
    }
  } else {
    windowArticles = queryWindowArticles(
      db,
      windowStart,
      windowEnd,
      {
        category: snapshot.category,
        feedId: snapshot.feedId,
      },
      now,
    );
    pureHideOnOpenIds = getWindowPureHideOnOpenArticleIds(windowArticles, db);
    allArticles = filterEligibleArticles(
      windowArticles,
      pureHideOnOpenIds,
      now,
    );
  }

  let clusters: DigestCluster[];
  let representativeCount: number;
  if (snapshot.clusters !== undefined) {
    const survivingFeedById = new Map(
      allArticles.map((article) => [article.id, article.feed_id]),
    );
    clusters = reconcileStoredClusters(
      snapshot.clusters,
      survivingFeedById,
      allArticles.map((article) => article.id),
    );
    representativeCount = clusters.length;
  } else {
    const deduped = deduplicateDigestArticles(allArticles, {
      preserveOrder,
    });
    clusters = deduped.clusters;
    representativeCount = deduped.representatives.length;
  }

  const inclusionCounts = getInclusionCounts(
    windowArticles,
    allArticles,
    representativeCount,
    pureHideOnOpenIds,
  );
  const aiGenerated = isPreservedAiCachePayload({
    signature: snapshot.signature,
    generatedAt: windowEnd,
    windowDays,
    raw: snapshot.raw,
    source: snapshot.source,
  });

  return buildDigestResult(
    snapshot.raw,
    allArticles,
    windowStart,
    windowEnd,
    windowEnd,
    windowDays,
    true,
    windowEnd,
    aiEnabled,
    aiGenerated,
    inclusionCounts,
    clusters,
    history,
    {
      category: snapshot.category ?? null,
      feedId: snapshot.feedId ?? null,
      signature: snapshot.signature,
      isHistorical,
      preserveExactStories: preserveOrder,
    },
  );
}

function findSnapshotBySignature(
  db: ReturnType<typeof getDb>,
  signature: string,
  history: DigestHistoryEntry[],
): StoredDigestSnapshot | null {
  const fromHistory = history.find(
    (entry) => entry.signature === signature && Boolean(entry.raw),
  );
  if (fromHistory?.raw && isPreservedAiHistoryEntry(fromHistory)) {
    return {
      signature: fromHistory.signature,
      generatedAt: fromHistory.generatedAt,
      windowDays: fromHistory.windowDays,
      category: fromHistory.category ?? null,
      feedId: fromHistory.feedId ?? null,
      articleIds: fromHistory.articleIds,
      clusters: fromHistory.clusters,
      deduplicatedArticles: fromHistory.deduplicatedArticles,
      source: fromHistory.source,
      raw: fromHistory.raw,
    };
  }

  const cacheRows = db
    .prepare(
      "SELECT value FROM app_settings WHERE key = 'weekly_digest_cache' OR key LIKE 'weekly_digest_cache:%' ORDER BY updated_at DESC",
    )
    .all() as Array<{ value: string }>;
  let fallbackHeuristicSnapshot: StoredDigestSnapshot | null = null;

  for (const row of cacheRows) {
    try {
      const parsed = JSON.parse(row.value) as DigestCachePayload;
      const candidateSlots = [
        resolvePreservedAiAuthoritativeSlot(parsed),
        resolveHeuristicAuthoritativeSlot(parsed),
      ];
      for (const slot of candidateSlots) {
        if (!slot || slot.signature !== signature) continue;
        const normalizedRaw = normalizeStoredDigestRaw(slot.raw);
        if (!normalizedRaw) continue;
        const snapshot: StoredDigestSnapshot = {
          signature: slot.signature,
          generatedAt: slot.generatedAt,
          windowDays: slot.windowDays,
          category: slot.category,
          feedId: slot.feedId,
          articleIds: normalizeStoredArticleIds(slot.articleIds),
          clusters: normalizeStoredDigestClusters(slot.clusters),
          deduplicatedArticles: slot.deduplicatedArticles,
          source: slot.source,
          raw: normalizedRaw,
        };
        if (slot.isAi) {
          return snapshot;
        }
        if (!fallbackHeuristicSnapshot) {
          fallbackHeuristicSnapshot = snapshot;
        }
      }
    } catch {
      // Ignore malformed cache entries.
    }
  }

  if (fromHistory?.raw) {
    return {
      signature: fromHistory.signature,
      generatedAt: fromHistory.generatedAt,
      windowDays: fromHistory.windowDays,
      category: fromHistory.category ?? null,
      feedId: fromHistory.feedId ?? null,
      articleIds: fromHistory.articleIds,
      clusters: fromHistory.clusters,
      deduplicatedArticles: fromHistory.deduplicatedArticles,
      source: fromHistory.source,
      raw: fromHistory.raw,
    };
  }

  return fallbackHeuristicSnapshot;
}

export type InitialDigestPageData =
  | SharedWeeklyDigestResult<DigestArticle>
  | {
      snapshotUnavailable: true;
      requestedSignature: string;
      windowDays: number;
      category: string | null;
      feedId: string | null;
    }
  | Record<string, never>;

export function hasDigestSnapshot(signature: string): boolean {
  const normalizedSignature = signature.trim();
  if (!normalizedSignature) {
    return false;
  }
  const db = getDb();
  const history = loadHistory(db);
  return findSnapshotBySignature(db, normalizedSignature, history) !== null;
}

export function getInitialDigestPageData(
  query: DigestQuery,
): InitialDigestPageData {
  if (!query.signature) {
    return {};
  }
  const db = getDb();
  const aiState = getAiCacheState(db, { skipCredentialDecryption: true });
  const history = loadHistory(db);
  const snapshot = findSnapshotBySignature(db, query.signature, history);
  if (snapshot) {
    return projectDigestResponse(
      hydrateSnapshotDigest(db, snapshot, aiState.enabled, history, true),
    );
  }
  return {
    snapshotUnavailable: true,
    requestedSignature: query.signature,
    windowDays: query.windowDays,
    category: query.category ?? null,
    feedId: query.feedId ?? null,
  };
}

export async function getWeeklyDigestArticles(
  input: number | WeeklyDigestOptions = {},
): Promise<WeeklyDigestResult> {
  const {
    now,
    windowDays,
    forceRefresh,
    category,
    feedId,
    signature: requestedSignature,
    signal,
  } = getOptions(input);
  if (signal?.aborted) {
    throw signal.reason instanceof Error
      ? signal.reason
      : new DOMException('Aborted', 'AbortError');
  }
  const db = getDb();
  const history = loadHistory(db);

  if (requestedSignature) {
    const snapshot = findSnapshotBySignature(db, requestedSignature, history);
    if (!snapshot) {
      throw new DigestSnapshotNotFoundError();
    }
    const snapshotAiState = getAiCacheState(db, {
      skipCredentialDecryption: true,
    });
    return hydrateSnapshotDigest(
      db,
      snapshot,
      snapshotAiState.enabled,
      history,
      true,
      now,
    );
  }

  const scope: DigestScope = { category, feedId };
  const windowStart = now - windowDays * DAY_MS;
  const windowEnd = now;
  const windowArticles = queryWindowArticles(
    db,
    windowStart,
    windowEnd,
    scope,
    now,
  );
  const pureHideOnOpenIds = getWindowPureHideOnOpenArticleIds(
    windowArticles,
    db,
  );
  const allArticles = filterEligibleArticles(
    windowArticles,
    pureHideOnOpenIds,
    now,
  );
  const { representatives, clusters } = deduplicateDigestArticles(allArticles);
  const inclusionCounts = getInclusionCounts(
    windowArticles,
    allArticles,
    representatives.length,
    pureHideOnOpenIds,
  );
  const isEmptyWindow = allArticles.length === 0;
  const windowStartLabel = formatWindowLabel(windowStart);
  const windowEndLabel = formatWindowLabel(windowEnd);
  const promptCandidate = buildDigestPromptCandidate(
    representatives,
    clusters,
    windowStartLabel,
    windowEndLabel,
    now,
  );
  const aiState = getAiCacheState(db, { allowManualAi: forceRefresh });
  const allowAiSynthesis =
    aiState.enabled || (forceRefresh && aiState.manualEnabled);
  const signature = hashArticles(
    promptCandidate.includedArticles,
    clusterLookup(clusters),
    windowDays,
    windowStartLabel,
    windowEndLabel,
    aiState.signature,
    scope,
    now,
  );
  const activeCacheKey = cacheKey(windowDays, scope);
  const cacheEntry = forceRefresh ? null : loadCache(db, activeCacheKey);
  let cachedHitSlot: {
    raw: WeeklyDigestRaw;
    generatedAt: number;
    aiGenerated: boolean;
  } | null = null;

  if (cacheEntry && !aiState.credentialsUnreadable) {
    if (
      isEmptyWindow &&
      cacheEntry.source === 'empty' &&
      cacheEntry.signature === signature
    ) {
      cachedHitSlot = {
        raw: cacheEntry.raw,
        generatedAt: cacheEntry.generatedAt,
        aiGenerated: false,
      };
    } else if (!isEmptyWindow && aiState.enabled) {
      if (
        isPreservedAiCachePayload(cacheEntry) &&
        cacheEntry.signature === signature
      ) {
        cachedHitSlot = {
          raw: cacheEntry.raw,
          generatedAt: cacheEntry.generatedAt,
          aiGenerated: true,
        };
      } else {
        const retrySlot = resolveFallbackRetrySlot(cacheEntry);
        if (
          retrySlot &&
          retrySlot.signature === signature &&
          (retrySlot.revision ?? 0) === aiState.revision &&
          (!retrySlot.aiConfigRevision ||
            retrySlot.aiConfigRevision === aiState.configRevision) &&
          now - retrySlot.generatedAt < FALLBACK_CACHE_RETRY_MS
        ) {
          cachedHitSlot = {
            raw: retrySlot.raw,
            generatedAt: retrySlot.generatedAt,
            aiGenerated: false,
          };
        }
      }
    } else if (!isEmptyWindow) {
      const heuristicSlot = resolveHeuristicCacheSlot(cacheEntry);
      if (heuristicSlot && heuristicSlot.signature === signature) {
        cachedHitSlot = {
          raw: heuristicSlot.raw,
          generatedAt: heuristicSlot.generatedAt,
          aiGenerated: false,
        };
      }
    }
  }

  if (cachedHitSlot) {
    const normalizedCachedRaw =
      normalizeStoredDigestRaw(cachedHitSlot.raw) ?? cachedHitSlot.raw;
    return buildDigestResult(
      normalizedCachedRaw,
      allArticles,
      windowStart,
      windowEnd,
      now,
      windowDays,
      true,
      cachedHitSlot.generatedAt,
      aiState.enabled,
      cachedHitSlot.aiGenerated,
      inclusionCounts,
      clusters,
      history,
      {
        category,
        feedId,
        signature,
        isHistorical: false,
      },
    );
  }

  const startedRevision = aiState.revision;
  const startedConfigRevision = aiState.configRevision;
  const flightKey = `${activeCacheKey}:${allowAiSynthesis ? `ai:rev-${startedConfigRevision}` : `heuristic:rev-${startedRevision}`}:${signature}`;
  const runGeneration = async (
    flightController: AbortController,
  ): Promise<WeeklyDigestResult> => {
    let digestClient: Awaited<ReturnType<typeof getConfiguredAiClient>> = null;
    let skippedDueToCooldown = false;
    if (
      !isEmptyWindow &&
      allowAiSynthesis &&
      getAiConfigRevision(db) === startedRevision
    ) {
      if (isDigestAiCooldownActive(db, now)) {
        skippedDueToCooldown = true;
      } else {
        try {
          digestClient =
            !aiState.enabled &&
            forceRefresh &&
            'getManualAiClient' in aiRuntime &&
            typeof aiRuntime.getManualAiClient === 'function'
              ? await aiRuntime.getManualAiClient()
              : await getConfiguredAiClient();
        } catch (error) {
          if (flightController.signal.aborted) {
            throw flightController.signal.reason instanceof Error
              ? flightController.signal.reason
              : new DOMException('Aborted', 'AbortError');
          }
          if (error instanceof Error && error.name === 'AbortError') {
            throw error;
          }
          console.warn(
            '[digest] AI client lookup failed; using deterministic fallback',
            error,
          );
        }
        if (flightController.signal.aborted) {
          throw flightController.signal.reason instanceof Error
            ? flightController.signal.reason
            : new DOMException('Aborted', 'AbortError');
        }
      }
    }
    const {
      raw,
      source,
      skippedDueToCooldown: rawSkippedDueToCooldown,
    } = await buildWeeklyDigestRaw(
      allArticles,
      now,
      windowDays,
      clusters,
      promptCandidate,
      digestClient,
      startedRevision,
      flightController.signal,
      allowAiSynthesis ? startedConfigRevision : undefined,
    );
    if (rawSkippedDueToCooldown) {
      skippedDueToCooldown = true;
    }
    if (flightController.signal.aborted) {
      throw flightController.signal.reason instanceof Error
        ? flightController.signal.reason
        : new DOMException('Aborted', 'AbortError');
    }

    const articleIds = allArticles.map((article) => article.id);
    const feedTitle = resolveFeedTitle(db, feedId, allArticles);
    const toRawStories = (
      stories: WeeklyDigestStory[],
    ): WeeklyDigestRawStory[] =>
      stories.map((story) => ({
        articleId: story.article.id,
        reason: story.reason,
        ...(story.status ? { status: story.status } : {}),
        ...(story.uncertainty ? { uncertainty: story.uncertainty } : {}),
      }));
    const buildCandidateResult = (
      candidateRaw: WeeklyDigestRaw,
      candidateAiGenerated: boolean,
      candidateHistory: DigestHistoryEntry[],
    ) =>
      buildDigestResult(
        candidateRaw,
        allArticles,
        windowStart,
        windowEnd,
        now,
        windowDays,
        false,
        now,
        allowAiSynthesis,
        candidateAiGenerated,
        inclusionCounts,
        clusters,
        candidateHistory,
        {
          category,
          feedId,
          signature,
          isHistorical: false,
        },
      );

    if (skippedDueToCooldown && source === 'fallback' && allowAiSynthesis) {
      return buildCandidateResult(raw, false, loadHistory(db));
    }

    const persisted = db
      .transaction(() => {
        const configStillCurrent =
          getAiConfigRevision(db) === startedRevision &&
          (!allowAiSynthesis ||
            isAiConfigRevisionCurrent(db, startedConfigRevision));
        const latestHistory = loadHistory(db);
        if (!configStillCurrent) {
          return { committed: false as const, history: latestHistory };
        }

        const candidateResult = buildCandidateResult(
          raw,
          source === 'ai',
          latestHistory,
        );
        const persistedRaw: WeeklyDigestRaw = {
          ...raw,
          themes: candidateResult.themes.map((theme) => ({
            name: theme.name,
            summary: theme.summary,
            articleIds: theme.articles.map((article) => article.id),
          })),
          topStories: toRawStories(candidateResult.topStories),
          missedStories: toRawStories(candidateResult.missedStories),
          topSignal: toRawStories(candidateResult.briefing.topSignal),
          worthYourTime: toRawStories(candidateResult.briefing.worthYourTime),
          whatChanged: toRawStories(candidateResult.briefing.whatChanged),
        };

        const existingCache = loadCache(db, activeCacheKey);
        const preservesExistingAiBriefing = Boolean(
          aiState.credentialsUnreadable ||
          (source === 'fallback' &&
            existingCache &&
            isPreservedAiCachePayload(existingCache) &&
            (aiState.enabled ||
              existingCache.signature === signature ||
              forceRefresh)),
        );

        const persistedClusters = compactDigestClusters(clusters);

        saveCache(
          db,
          activeCacheKey,
          {
            signature,
            generatedAt: now,
            windowDays,
            ...(category ? { category } : {}),
            ...(feedId ? { feedId } : {}),
            articleIds,
            clusters: persistedClusters,
            deduplicatedArticles: representatives.length,
            raw: persistedRaw,
            source,
            revision: startedRevision,
            aiAttempted: allowAiSynthesis,
            ...(allowAiSynthesis && source === 'fallback'
              ? { aiConfigRevision: startedConfigRevision }
              : {}),
          },
          { credentialsUnreadable: aiState.credentialsUnreadable },
        );

        const shouldSkipFallbackHistory =
          preservesExistingAiBriefing ||
          (source === 'fallback' &&
            aiState.enabled &&
            latestHistory.some(isPreservedAiHistoryEntry));
        const nextHistory = shouldSkipFallbackHistory
          ? latestHistory
          : saveHistory(
              db,
              {
                generatedAt: now,
                windowDays,
                headline:
                  persistedRaw.headline || 'A calm look at your reading',
                totalArticles: allArticles.length,
                deduplicatedArticles: representatives.length,
                signature,
                ...(category ? { category } : {}),
                ...(feedId ? { feedId } : {}),
                ...(feedTitle ? { feedTitle } : {}),
                source,
                articleIds,
                clusters: persistedClusters,
                raw: persistedRaw,
              },
              { forceRefresh },
            );

        return {
          committed: true as const,
          result: {
            ...candidateResult,
            history: nextHistory,
          },
        };
      })
      .immediate();

    if (persisted.committed) {
      return persisted.result;
    }

    const fallbackRaw =
      source === 'ai'
        ? buildDeterministicBriefing(allArticles, now, clusters, windowDays)
        : raw;
    return buildCandidateResult(fallbackRaw, false, persisted.history);
  };

  let flight = inFlightDigests.get(flightKey);
  if (flight?.controller.signal.aborted) {
    inFlightDigests.delete(flightKey);
    flight = undefined;
  }
  if (!flight) {
    const controller = new AbortController();
    const created: DigestFlight = {
      controller,
      waiters: 0,
      promise: runGeneration(controller).finally(() => {
        if (inFlightDigests.get(flightKey) === created) {
          inFlightDigests.delete(flightKey);
        }
      }),
    };
    inFlightDigests.set(flightKey, created);
    flight = created;
  }

  flight.waiters += 1;
  return new Promise<WeeklyDigestResult>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      flight.waiters = Math.max(0, flight.waiters - 1);
      if (flight.waiters === 0) {
        if (inFlightDigests.get(flightKey) === flight) {
          inFlightDigests.delete(flightKey);
        }
        flight.controller.abort(signal?.reason);
      }
      reject(
        signal?.reason instanceof Error
          ? signal.reason
          : new DOMException('Aborted', 'AbortError'),
      );
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    flight.promise.then(
      (result) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        flight.waiters = Math.max(0, flight.waiters - 1);
        resolve(result);
      },
      (err) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        flight.waiters = Math.max(0, flight.waiters - 1);
        reject(err);
      },
    );
  });
}

export function getWeeklyDigestSelectionPreview(
  articles: FeedArticleRow[],
): WeeklyDigestArticleContext[] {
  const { representatives, clusters } = deduplicateDigestArticles(articles);
  const clusterMap = clusterLookup(clusters);
  return pickDigestSelection(representatives).map((article) =>
    buildArticleContext(article, clusterMap),
  );
}

function findNeighborsInIds(
  ids: readonly string[],
  articleId: string,
): { previous: string | null; next: string | null } | null {
  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const id of ids) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    deduped.push(id);
  }
  const index = deduped.indexOf(articleId);
  if (index < 0) return null;
  return {
    previous: index > 0 ? deduped[index - 1] : null,
    next: index + 1 < deduped.length ? deduped[index + 1] : null,
  };
}

function findNeighborsInDigestResult(
  digestResult: WeeklyDigestResult,
  articleId: string,
): { previous: string | null; next: string | null } | null {
  const rankedIds = [
    ...(digestResult.briefing?.topSignal || digestResult.topStories || []),
    ...(digestResult.briefing?.worthYourTime ||
      digestResult.missedStories ||
      []),
    ...(digestResult.briefing?.whatChanged || []),
  ].map((story) => story.article.id);
  const rankedMatch = findNeighborsInIds(rankedIds, articleId);
  if (rankedMatch) return rankedMatch;

  for (const theme of digestResult.themes) {
    const themeMatch = findNeighborsInIds(
      theme.articles.slice(0, 3).map((item) => item.id),
      articleId,
    );
    if (themeMatch) return themeMatch;
  }

  const allMatch = findNeighborsInIds(
    digestResult.allArticles.map((item) => item.id),
    articleId,
  );
  if (allMatch) return allMatch;

  return null;
}

function buildOfflineDigestRecordId(
  windowDays: number,
  category: string | null,
  feedId: string | null,
): string {
  if (category) {
    return `briefing-cat-${encodeURIComponent(category)}-${windowDays}`;
  }
  if (feedId) {
    return `briefing-feed-${encodeURIComponent(feedId)}-${windowDays}`;
  }
  return `briefing-${windowDays}`;
}

function parseOfflineCacheKeyMeta(key: string): {
  windowDays: number;
  category: string | null;
  feedId: string | null;
} | null {
  if (key === WEEKLY_DIGEST_CACHE_KEY) {
    return {
      windowDays: WEEKLY_DIGEST_WINDOW_DAYS,
      category: null,
      feedId: null,
    };
  }
  if (!key.startsWith('weekly_digest_cache:')) return null;
  const suffix = key.slice('weekly_digest_cache:'.length);
  if (/^\d+$/.test(suffix)) {
    const parsedDays = Number(suffix);
    if (
      !Number.isInteger(parsedDays) ||
      parsedDays < CALM_BRIEFING_MIN_DAYS ||
      parsedDays > CALM_BRIEFING_MAX_DAYS
    ) {
      return null;
    }
    return { windowDays: parsedDays, category: null, feedId: null };
  }
  const categoryMatch = /^(\d+):category:(.+)$/.exec(suffix);
  if (categoryMatch) {
    const parsedDays = Number(categoryMatch[1]);
    if (
      !Number.isInteger(parsedDays) ||
      parsedDays < CALM_BRIEFING_MIN_DAYS ||
      parsedDays > CALM_BRIEFING_MAX_DAYS
    ) {
      return null;
    }
    try {
      const category = normalizeScopeValue(
        decodeURIComponent(categoryMatch[2]),
      );
      if (!category) return null;
      return { windowDays: parsedDays, category, feedId: null };
    } catch {
      return null;
    }
  }
  const feedMatch = /^(\d+):feed:(.+)$/.exec(suffix);
  if (feedMatch && !feedMatch[2].includes(':category:')) {
    const parsedDays = Number(feedMatch[1]);
    if (
      !Number.isInteger(parsedDays) ||
      parsedDays < CALM_BRIEFING_MIN_DAYS ||
      parsedDays > CALM_BRIEFING_MAX_DAYS
    ) {
      return null;
    }
    try {
      const feedId = normalizeScopeValue(decodeURIComponent(feedMatch[2]));
      if (!feedId) return null;
      return { windowDays: parsedDays, category: null, feedId };
    } catch {
      return null;
    }
  }
  return null;
}

type SnapshotStatsTuple = [
  id: string,
  feedId: string,
  read: number,
  saved: number,
  hidden: number,
  thumbsDown: number,
  rejected: number,
];

function collectProjectedReferencedArticleIds(
  projected: Pick<
    SharedWeeklyDigestResult<DigestArticle>,
    'topStories' | 'missedStories' | 'briefing' | 'themes'
  >,
): Set<string> {
  const referencedIds = new Set<string>();
  const addStorySection = (
    stories: ReadonlyArray<SharedWeeklyDigestStory<DigestArticle>>,
  ) => {
    for (const story of stories) {
      if (story.article.id) {
        referencedIds.add(story.article.id);
      }
      for (const relatedId of story.relatedArticleIds) {
        if (relatedId) {
          referencedIds.add(relatedId);
        }
      }
    }
  };

  addStorySection(projected.topStories);
  addStorySection(projected.missedStories);
  addStorySection(projected.briefing.topSignal);
  addStorySection(projected.briefing.worthYourTime);
  addStorySection(projected.briefing.whatChanged);

  for (const theme of projected.themes) {
    for (const article of theme.articles) {
      if (article.id) {
        referencedIds.add(article.id);
      }
    }
  }

  return referencedIds;
}

function boundProjectedOfflineDigest(
  projected: SharedWeeklyDigestResult<DigestArticle>,
  preserveArticleOrder: boolean,
): SharedWeeklyDigestResult<DigestArticle> {
  const referencedIds = collectProjectedReferencedArticleIds(projected);
  const indexed = projected.allArticles;
  if (indexed.length <= WEEKLY_DIGEST_LIMIT) {
    return projected;
  }

  const ranked = preserveArticleOrder
    ? indexed
    : [...indexed].sort((left, right) => {
        const leftScore =
          typeof left.rank_score === 'number' &&
          Number.isFinite(left.rank_score)
            ? left.rank_score
            : null;
        const rightScore =
          typeof right.rank_score === 'number' &&
          Number.isFinite(right.rank_score)
            ? right.rank_score
            : null;
        if (leftScore !== null && rightScore !== null) {
          if (rightScore !== leftScore) return rightScore - leftScore;
        } else if (leftScore !== null) {
          return -1;
        } else if (rightScore !== null) {
          return 1;
        }
        return 0;
      });

  const keptIds = new Set<string>(referencedIds);
  for (const article of ranked.slice(0, WEEKLY_DIGEST_LIMIT)) {
    if (article.id) {
      keptIds.add(article.id);
    }
  }

  const orderedSource = !preserveArticleOrder ? ranked : indexed;
  const boundedAll: DigestArticle[] = [];
  const seenIds = new Set<string>();
  for (const article of orderedSource) {
    if (!keptIds.has(article.id) || seenIds.has(article.id)) continue;
    seenIds.add(article.id);
    boundedAll.push(article);
  }

  return {
    ...projected,
    allArticles: boundedAll,
  };
}

type SnapshotStatsEntry = {
  idx: number;
  feedIdx: number;
  feedId: string;
  flags: number;
};

type LazyOfflineHistoryCandidate = {
  projected: DigestHistoryEntry;
  rawItem: Record<string, unknown>;
  normalizedRaw?: WeeklyDigestRaw | null;
  normalizedClusters?: DigestCluster[] | undefined;
  clustersNormalized?: boolean;
};

type ParsedCacheMemoEntry = {
  rawValue: string;
  parsed: DigestCachePayload | null;
  resolvedSlot: ResolvedAuthoritativeCacheSlot | null;
  normalizedRaw?: WeeklyDigestRaw;
  normalizedClusters?: DigestCluster[];
  clustersNormalized?: boolean;
};

const MAX_OFFLINE_CACHE_MEMO_SIZE = 48;
const offlineParsedCacheMemo = new Map<string, ParsedCacheMemoEntry>();
let offlineHistoryMemo: {
  rawValue: string;
  candidates: LazyOfflineHistoryCandidate[];
} | null = null;

function parseCachedSlotMemoized(
  key: string,
  rawValue: string,
  aiEnabled: boolean,
): ParsedCacheMemoEntry {
  const memoKey = `${key}\0${aiEnabled ? '1' : '0'}`;
  const hit = offlineParsedCacheMemo.get(memoKey);
  if (hit && hit.rawValue === rawValue) {
    return hit;
  }
  let parsed: DigestCachePayload | null = null;
  let resolvedSlot: ResolvedAuthoritativeCacheSlot | null = null;
  try {
    const candidate = JSON.parse(rawValue) as DigestCachePayload;
    if (
      candidate &&
      typeof candidate === 'object' &&
      ((candidate.raw && typeof candidate.raw === 'object') ||
        (candidate.heuristicCache?.raw &&
          typeof candidate.heuristicCache.raw === 'object'))
    ) {
      parsed = candidate;
      resolvedSlot = resolveAuthoritativeCacheSlot(candidate, aiEnabled);
    }
  } catch {
    parsed = null;
    resolvedSlot = null;
  }
  const entry: ParsedCacheMemoEntry = { rawValue, parsed, resolvedSlot };
  if (offlineParsedCacheMemo.size >= MAX_OFFLINE_CACHE_MEMO_SIZE) {
    const oldestKey = offlineParsedCacheMemo.keys().next().value;
    if (oldestKey !== undefined) {
      offlineParsedCacheMemo.delete(oldestKey);
    }
  }
  offlineParsedCacheMemo.set(memoKey, entry);
  return entry;
}

function loadOfflineHistoryCandidates(
  db: ReturnType<typeof getDb>,
): LazyOfflineHistoryCandidate[] {
  const row = db
    .prepare('SELECT value FROM app_settings WHERE key = ?')
    .get(CALM_BRIEFING_HISTORY_KEY) as { value: string } | undefined;
  if (!row?.value) return [];
  if (offlineHistoryMemo && offlineHistoryMemo.rawValue === row.value) {
    return offlineHistoryMemo.candidates;
  }

  try {
    const parsed = JSON.parse(row.value);
    if (!Array.isArray(parsed)) return [];
    const bySignature = new Map<string, LazyOfflineHistoryCandidate>();
    for (const rawEntry of parsed) {
      if (
        !rawEntry ||
        typeof rawEntry !== 'object' ||
        Array.isArray(rawEntry)
      ) {
        continue;
      }
      const item = rawEntry as Record<string, unknown>;
      const generatedAt = Number(item.generatedAt) || 0;
      if (generatedAt <= 0) continue;
      const totalArticles = Math.max(0, Number(item.totalArticles) || 0);
      if (totalArticles <= 0) continue;
      const windowDays = normalizeWindowDays(Number(item.windowDays));
      const headline = clipText(item.headline, 100) || 'Calm Daily Briefing';
      const rawDedup = Math.max(0, Number(item.deduplicatedArticles) || 0);
      let deduplicatedArticles = rawDedup;
      if (rawDedup <= 0 && Array.isArray(item.clusters)) {
        const normalizedClusters = normalizeStoredDigestClusters(item.clusters);
        const normalizedIds = normalizeStoredArticleIds(item.articleIds);
        deduplicatedArticles =
          normalizedClusters && normalizedIds
            ? Math.max(
                normalizedClusters.length,
                normalizedIds.length -
                  normalizedClusters.reduce(
                    (sum, c) => sum + Math.max(0, c.articleIds.length - 1),
                    0,
                  ),
              )
            : (normalizedClusters?.length ?? 0);
      }
      const category = normalizeScopeValue(
        typeof item.category === 'string' ? item.category : null,
      );
      const feedId = normalizeScopeValue(
        typeof item.feedId === 'string' ? item.feedId : null,
      );
      const feedTitle =
        typeof item.feedTitle === 'string' && item.feedTitle.trim()
          ? clipText(item.feedTitle, 120)
          : null;
      const source =
        item.source === 'ai' ||
        item.source === 'empty' ||
        item.source === 'fallback'
          ? item.source
          : undefined;
      const rawSignature =
        typeof item.signature === 'string' ? trimIdFast(item.signature) : '';
      const signature =
        rawSignature ||
        fallbackHistorySignature({
          generatedAt,
          windowDays,
          headline,
          totalArticles,
          deduplicatedArticles,
        });
      const projected: DigestHistoryEntry = {
        generatedAt,
        windowDays,
        headline,
        totalArticles,
        deduplicatedArticles,
        signature,
        ...(category ? { category } : {}),
        ...(feedId ? { feedId } : {}),
        ...(feedTitle ? { feedTitle } : {}),
        ...(source ? { source } : {}),
      };
      const existing = bySignature.get(signature);
      if (!existing) {
        bySignature.set(signature, { projected, rawItem: item });
      } else if (
        !isPreservedAiHistoryEntry(existing.projected) &&
        isPreservedAiHistoryEntry(projected)
      ) {
        bySignature.set(signature, { projected, rawItem: item });
      }
    }
    const candidates = [...bySignature.values()].slice(
      0,
      CALM_BRIEFING_HISTORY_LIMIT,
    );
    offlineHistoryMemo = { rawValue: row.value, candidates };
    return candidates;
  } catch {
    return [];
  }
}

/**
 * Hydrates cached briefings from SQLite `app_settings` for offline snapshot sync
 * without ever invoking AI synthesis or network calls.
 * Shares snapshot semantics with historical issues so cached story IDs and
 * order are preserved across visibility changes and later arrivals, while
 * hydrating full article projections only for retained offline rows.
 */
export function getCachedOfflineDigests(
  limit: number = DEFAULT_OFFLINE_LIMITS.digests,
  options?: { now?: number },
): OfflineDigest[] {
  const maxDigests = Math.max(0, Math.floor(limit));
  if (maxDigests === 0) return [];
  const now =
    typeof options?.now === 'number' && Number.isFinite(options.now)
      ? options.now
      : Date.now();
  const db = getDb();
  const rows = db
    .prepare(
      "SELECT key, value, updated_at FROM app_settings WHERE key = ? OR key LIKE 'weekly_digest_cache:%' ORDER BY updated_at DESC",
    )
    .all(WEEKLY_DIGEST_CACHE_KEY) as Array<{
    key: string;
    value: string;
    updated_at: number;
  }>;
  const historyCandidates = loadOfflineHistoryCandidates(db);
  if (rows.length === 0 && historyCandidates.length === 0) return [];

  const aiState = getAiCacheState(db, { skipCredentialDecryption: true });
  const isPreferredSlot = (slot: ResolvedAuthoritativeCacheSlot): boolean =>
    aiState.enabled ? slot.isAi : !slot.isAi;

  const bySlot = new Map<
    string,
    {
      windowDays: number;
      category: string | null;
      feedId: string | null;
      cached: ResolvedAuthoritativeCacheSlot;
      memoEntry: ParsedCacheMemoEntry;
      updatedAt: number;
    }
  >();

  for (const row of rows) {
    const meta = parseOfflineCacheKeyMeta(row.key);
    if (!meta) continue;
    const memoEntry = parseCachedSlotMemoized(
      row.key,
      row.value,
      aiState.enabled,
    );
    const slot = memoEntry.resolvedSlot;
    if (!slot) continue;
    const category = normalizeScopeValue(slot.category) ?? meta.category;
    const feedId = normalizeScopeValue(slot.feedId) ?? meta.feedId;
    const slotId = buildOfflineDigestRecordId(
      meta.windowDays,
      category,
      feedId,
    );
    const existing = bySlot.get(slotId);
    if (
      !existing ||
      (!isPreferredSlot(existing.cached) && isPreferredSlot(slot))
    ) {
      bySlot.set(slotId, {
        windowDays: meta.windowDays,
        category,
        feedId,
        cached: slot,
        memoEntry,
        updatedAt: row.updated_at,
      });
    }
  }

  if (bySlot.size === 0 && historyCandidates.length === 0) return [];
  const orderedSlots = [...bySlot.entries()].sort(([, left], [, right]) => {
    const modeDiff =
      Number(isPreferredSlot(right.cached)) -
      Number(isPreferredSlot(left.cached));
    if (modeDiff !== 0) return modeDiff;
    const unscopedDiff =
      Number(!right.category && !right.feedId) -
      Number(!left.category && !left.feedId);
    if (unscopedDiff !== 0) return unscopedDiff;
    const genDiff =
      (Number(right.cached.generatedAt) || 0) -
      (Number(left.cached.generatedAt) || 0);
    if (genDiff !== 0) return genDiff;
    return right.updatedAt - left.updatedAt;
  });

  const projectedHistory = historyCandidates.map((item) => item.projected);
  let lazyFullHistory: DigestHistoryEntry[] | null = null;
  const getFullHistory = (): DigestHistoryEntry[] => {
    if (!lazyFullHistory) {
      lazyFullHistory = loadHistory(db);
    }
    return lazyFullHistory;
  };

  type FeedSlotMeta = {
    idx: number;
    feedId: string;
    title: string;
    tieBreakRank: number;
    hideGlobally: boolean;
    snoozedUntil: number | null;
  };
  let feedsList: FeedSlotMeta[] | null = null;
  let feedMetaById: Map<string, FeedSlotMeta> | null = null;
  const ensureFeedsMeta = (): {
    list: FeedSlotMeta[];
    byId: Map<string, FeedSlotMeta>;
  } => {
    if (!feedsList || !feedMetaById) {
      const feedRows = db
        .prepare(
          'SELECT id, title, COALESCE(hide_globally, 0), snoozed_until FROM feeds WHERE enabled = 1',
        )
        .raw(true)
        .all() as Array<[string, string | null, number, number | null]>;
      const temp = feedRows.map(
        ([feedId, title, hideGlobally, snoozedUntil]) => ({
          feedId,
          title: title?.trim() || 'Unknown Feed',
          hideGlobally: Boolean(hideGlobally),
          snoozedUntil:
            typeof snoozedUntil === 'number' && Number.isFinite(snoozedUntil)
              ? snoozedUntil
              : null,
        }),
      );
      const sortedForTieBreak = [...temp].sort(
        (a, b) =>
          a.title.localeCompare(b.title) || a.feedId.localeCompare(b.feedId),
      );
      const rankByFeedId = new Map<string, number>();
      for (let i = 0; i < sortedForTieBreak.length; i += 1) {
        rankByFeedId.set(sortedForTieBreak[i]!.feedId, i);
      }
      feedsList = [];
      feedMetaById = new Map<string, FeedSlotMeta>();
      for (let i = 0; i < temp.length; i += 1) {
        const item = temp[i]!;
        const meta: FeedSlotMeta = {
          idx: i,
          feedId: item.feedId,
          title: item.title,
          tieBreakRank: rankByFeedId.get(item.feedId) ?? i,
          hideGlobally: item.hideGlobally,
          snoozedUntil: item.snoozedUntil,
        };
        feedsList.push(meta);
        feedMetaById.set(item.feedId, meta);
      }
    }
    return { list: feedsList, byId: feedMetaById };
  };

  const statsEntryById = new Map<string, SnapshotStatsEntry>();
  let nextStatsIdx = 0;
  let seenStamp = new Int32Array(1024);
  let currentStamp = 0;
  const nextStamp = (): number => {
    if (seenStamp.length < nextStatsIdx) {
      let nextCap = seenStamp.length;
      while (nextCap < nextStatsIdx) nextCap *= 2;
      seenStamp = new Int32Array(nextCap);
      currentStamp = 1;
      return currentStamp;
    }
    currentStamp += 1;
    return currentStamp;
  };

  const fullChunkFeedOnlyStmt = db
    .prepare(
      `SELECT a.id, a.feed_id, a.read
       FROM articles a
       WHERE a.cleared_at IS NULL AND a.id IN (${Array.from({ length: SNAPSHOT_SQL_CHUNK_SIZE }, () => '?').join(', ')})`,
    )
    .raw(true);

  let minSnapshotWindowStart = Infinity;
  let unreadIndexScanned = false;
  let globalSavedIds: Set<string> | null = null;
  let globalRecoveryFlags: Map<string, number> | null = null;

  const registerStatsIds = (rawIds: readonly unknown[] | undefined): void => {
    if (!Array.isArray(rawIds)) return;
    for (let i = 0; i < rawIds.length; i += 1) {
      const raw = rawIds[i];
      if (typeof raw !== 'string') continue;
      const id = trimIdFast(raw);
      if (!id || statsEntryById.has(id)) continue;
      statsEntryById.set(id, {
        idx: nextStatsIdx++,
        feedIdx: -1,
        feedId: '',
        flags: 0,
      });
      pendingStatsIds.push(id);
    }
  };

  const pendingStatsIds: string[] = [];

  const flushPendingStatsIds = (): void => {
    if (pendingStatsIds.length === 0) return;
    const { byId: feedsById } = ensureFeedsMeta();
    const missing = pendingStatsIds.splice(0, pendingStatsIds.length);

    if (missing.length <= 128 && !unreadIndexScanned) {
      const tuples = db
        .prepare(
          `SELECT a.id, a.feed_id, a.read, a.saved, a.hidden, a.thumbs_down, a.rejected
           FROM articles a
           WHERE a.cleared_at IS NULL AND a.id IN (${missing.map(() => '?').join(', ')})`,
        )
        .raw(true)
        .all(...missing) as SnapshotStatsTuple[];
      for (let t = 0; t < tuples.length; t += 1) {
        const tuple = tuples[t]!;
        const feedMeta = feedsById.get(tuple[1]);
        if (!feedMeta) continue;
        const entry = statsEntryById.get(tuple[0]);
        if (!entry) continue;
        entry.feedIdx = feedMeta.idx;
        entry.feedId = feedMeta.feedId;
        entry.flags =
          (tuple[2] ? 1 : 0) |
          (tuple[3] ? 2 : 0) |
          (tuple[4] ? 4 : 0) |
          (tuple[5] ? 8 : 0) |
          (tuple[6] ? 16 : 0);
      }
      return;
    }

    if (!unreadIndexScanned) {
      unreadIndexScanned = true;
      // Uses covering partial index idx_articles_search_counts (WHERE read = 0) with zero table B-tree probes!
      let unreadRows: Array<[string, string, number, number, number, number]>;
      if (Number.isFinite(minSnapshotWindowStart)) {
        try {
          unreadRows = db
            .prepare(
              'SELECT id, feed_id, saved, hidden, thumbs_down, rejected FROM articles INDEXED BY idx_articles_search_counts WHERE read = 0 AND COALESCE(published_at, fetched_at) >= ?',
            )
            .raw(true)
            .all(minSnapshotWindowStart - DAY_MS) as Array<
            [string, string, number, number, number, number]
          >;
        } catch {
          unreadRows = db
            .prepare(
              'SELECT id, feed_id, saved, hidden, thumbs_down, rejected FROM articles WHERE read = 0 AND cleared_at IS NULL',
            )
            .raw(true)
            .all() as Array<[string, string, number, number, number, number]>;
        }
      } else {
        unreadRows = db
          .prepare(
            'SELECT id, feed_id, saved, hidden, thumbs_down, rejected FROM articles WHERE read = 0 AND cleared_at IS NULL',
          )
          .raw(true)
          .all() as Array<[string, string, number, number, number, number]>;
      }
      for (let i = 0; i < unreadRows.length; i += 1) {
        const row = unreadRows[i]!;
        const entry = statsEntryById.get(row[0]);
        if (!entry) continue;
        const feedMeta = feedsById.get(row[1]);
        if (!feedMeta) continue;
        entry.feedIdx = feedMeta.idx;
        entry.feedId = feedMeta.feedId;
        entry.flags =
          (row[2] ? 2 : 0) |
          (row[3] ? 4 : 0) |
          (row[4] ? 8 : 0) |
          (row[5] ? 16 : 0);
      }

      const savedRows = db
        .prepare('SELECT id FROM articles WHERE saved = 1')
        .raw(true)
        .all() as Array<[string]>;
      globalSavedIds = new Set<string>();
      for (let i = 0; i < savedRows.length; i += 1) {
        globalSavedIds.add(savedRows[i]![0]);
      }

      const recoveryRows = db
        .prepare(
          'SELECT id, hidden, thumbs_down, rejected FROM articles WHERE hidden = 1 OR rejected = 1 OR thumbs_down = 1',
        )
        .raw(true)
        .all() as Array<[string, number, number, number]>;
      globalRecoveryFlags = new Map<string, number>();
      for (let i = 0; i < recoveryRows.length; i += 1) {
        const row = recoveryRows[i]!;
        globalRecoveryFlags.set(
          row[0],
          (row[1] ? 4 : 0) | (row[2] ? 8 : 0) | (row[3] ? 16 : 0),
        );
      }
    }

    // Only remaining unresolved IDs (read = 1 or deleted) need primary key lookups!
    const remainingIds: string[] = [];
    for (let i = 0; i < missing.length; i += 1) {
      const id = missing[i]!;
      const entry = statsEntryById.get(id);
      if (entry && entry.feedIdx < 0) {
        remainingIds.push(id);
      }
    }
    if (remainingIds.length === 0) return;

    const savedIds = globalSavedIds!;
    const recoveryFlags = globalRecoveryFlags!;
    for (
      let offset = 0;
      offset < remainingIds.length;
      offset += SNAPSHOT_SQL_CHUNK_SIZE
    ) {
      const chunk = remainingIds.slice(
        offset,
        offset + SNAPSHOT_SQL_CHUNK_SIZE,
      );
      const tuples = (
        chunk.length === SNAPSHOT_SQL_CHUNK_SIZE
          ? fullChunkFeedOnlyStmt.all(...chunk)
          : db
              .prepare(
                `SELECT a.id, a.feed_id, a.read
                 FROM articles a
                 WHERE a.cleared_at IS NULL AND a.id IN (${chunk.map(() => '?').join(', ')})`,
              )
              .raw(true)
              .all(...chunk)
      ) as Array<[string, string, number]>;
      for (let t = 0; t < tuples.length; t += 1) {
        const [id, feedId, readVal] = tuples[t]!;
        const entry = statsEntryById.get(id);
        if (!entry || entry.feedIdx >= 0) continue;
        const feedMeta = feedsById.get(feedId);
        if (!feedMeta) continue;
        entry.feedIdx = feedMeta.idx;
        entry.feedId = feedMeta.feedId;
        entry.flags =
          (readVal ? 1 : 0) |
          (savedIds.has(id) ? 2 : 0) |
          (recoveryFlags.get(id) ?? 0);
      }
    }
  };

  const ensureStatsLoaded = (rawIds: readonly unknown[]): void => {
    registerStatsIds(rawIds);
    flushPendingStatsIds();
  };

  const pureHideOnOpenById = new Map<string, boolean>();
  const ensurePureHideOnOpenLoaded = (
    candidateIds: readonly string[],
  ): void => {
    const unchecked: string[] = [];
    for (const id of candidateIds) {
      if (!pureHideOnOpenById.has(id)) {
        unchecked.push(id);
      }
    }
    if (unchecked.length === 0) return;
    for (const id of unchecked) {
      pureHideOnOpenById.set(id, false);
    }
    const matched = getPureHideOnOpenArticleIds(unchecked, db);
    for (const id of matched) {
      pureHideOnOpenById.set(id, true);
    }
  };

  const fullRowById = new Map<string, DigestArticleRow | null>();
  const fullSelectSql = buildFeedArticleSelect();
  const ensureFullRowsLoaded = (ids: readonly string[]): void => {
    const missing: string[] = [];
    for (const id of ids) {
      if (!fullRowById.has(id)) {
        missing.push(id);
      }
    }
    if (missing.length === 0) return;

    for (
      let offset = 0;
      offset < missing.length;
      offset += SNAPSHOT_SQL_CHUNK_SIZE
    ) {
      const chunk = missing.slice(offset, offset + SNAPSHOT_SQL_CHUNK_SIZE);
      for (const id of chunk) {
        fullRowById.set(id, null);
      }
      const placeholders = chunk.map(() => '?').join(', ');
      const chunkRows = (
        db
          .prepare(
            `${fullSelectSql} WHERE f.enabled = 1 AND a.cleared_at IS NULL AND a.id IN (${placeholders})`,
          )
          .all(...chunk) as DigestQueryArticleRow[]
      ).map(normalizeDigestArticleRow);
      for (const row of chunkRows) {
        fullRowById.set(row.id, row);
      }
    }
  };

  const hydrateBoundedOfflinePayload = (
    snapshot: StoredDigestSnapshot,
    isHistorical: boolean,
  ): SharedWeeklyDigestResult<DigestArticle> | null => {
    if (
      !Array.isArray(snapshot.articleIds) ||
      snapshot.clusters === undefined ||
      !hasRecordedDigestStories(snapshot.raw)
    ) {
      const hydrated = hydrateSnapshotDigest(
        db,
        snapshot,
        aiState.enabled,
        getFullHistory(),
        isHistorical,
        now,
      );
      if (
        hydrated.totalArticles === 0 ||
        hydrated.synthesisStatus === 'empty'
      ) {
        return null;
      }
      return boundProjectedOfflineDigest(
        projectDigestResponse(hydrated),
        Array.isArray(snapshot.articleIds) || isHistorical,
      );
    }

    const rawIds = snapshot.articleIds;
    if (rawIds.length === 0) return null;

    ensureStatsLoaded(rawIds);
    const { list: allFeeds } = ensureFeedsMeta();
    const feedCounts = new Int32Array(allFeeds.length);
    const isGlobalSnapshot =
      !normalizeScopeValue(snapshot.category) &&
      !normalizeScopeValue(snapshot.feedId);

    // Probe only this snapshot's ids: articles has no snoozed_until or cleared_at index.
    const excludedByRowStateIds = new Set(
      db
        .prepare(
          'SELECT id FROM articles WHERE id IN (SELECT value FROM json_each(?)) AND (snoozed_until > ? OR cleared_at IS NOT NULL)',
        )
        .pluck()
        .all(JSON.stringify(rawIds), now) as string[],
    );

    const stamp = nextStamp();
    const topWindowIds: string[] = [];
    const survivingCandidateIds: string[] = [];
    const hiddenReadCandidates: string[] = [];
    let uniqueSeenCount = 0;
    let windowArticles = 0;
    let eligibleArticles = 0;
    let unreadArticles = 0;
    let savedArticles = 0;
    let excludedThumbsDown = 0;
    let excludedRejected = 0;
    let excludedHiddenUnread = 0;
    let visibleUnread = 0;
    let hiddenRead = 0;
    let readCount = 0;

    for (let i = 0; i < rawIds.length; i += 1) {
      const raw = rawIds[i];
      if (typeof raw !== 'string') continue;
      const id = trimIdFast(raw);
      if (!id || excludedByRowStateIds.has(id)) continue;
      const entry = statsEntryById.get(id);
      if (!entry || seenStamp[entry.idx] === stamp) continue;
      seenStamp[entry.idx] = stamp;
      uniqueSeenCount += 1;
      if (uniqueSeenCount > SNAPSHOT_MAX_ARTICLE_IDS) break;
      if (entry.feedIdx < 0) continue;

      if (isGlobalSnapshot) {
        const feedMeta = allFeeds[entry.feedIdx]!;
        if (
          feedMeta.hideGlobally ||
          (feedMeta.snoozedUntil !== null && feedMeta.snoozedUntil > now)
        ) {
          continue;
        }
      }

      windowArticles += 1;

      const flags = entry.flags;
      const isRead = (flags & 1) !== 0;
      const isHidden = (flags & 4) !== 0;

      if ((flags & 8) !== 0) {
        excludedThumbsDown += 1;
        continue;
      }
      if ((flags & 16) !== 0) {
        excludedRejected += 1;
        continue;
      }
      if (isHidden) {
        if (!isRead) {
          excludedHiddenUnread += 1;
          continue;
        }
        hiddenReadCandidates.push(id);
      }

      survivingCandidateIds.push(id);
    }

    if (survivingCandidateIds.length === 0) return null;

    if (hiddenReadCandidates.length > 0) {
      ensurePureHideOnOpenLoaded(hiddenReadCandidates);
    }

    const eligibleStamp = nextStamp();
    for (let i = 0; i < survivingCandidateIds.length; i += 1) {
      const id = survivingCandidateIds[i]!;
      const entry = statsEntryById.get(id)!;
      const flags = entry.flags;
      const isRead = (flags & 1) !== 0;
      const isHidden = (flags & 4) !== 0;

      if (isHidden && isRead && !pureHideOnOpenById.get(id)) {
        excludedHiddenUnread += 1;
        continue;
      }

      seenStamp[entry.idx] = eligibleStamp;
      eligibleArticles += 1;
      feedCounts[entry.feedIdx] += 1;
      if (topWindowIds.length < WEEKLY_DIGEST_LIMIT) {
        topWindowIds.push(id);
      }

      if (isRead) {
        readCount += 1;
        if (isHidden) hiddenRead += 1;
      } else {
        unreadArticles += 1;
        if (!isHidden) visibleUnread += 1;
      }
      if ((flags & 2) !== 0) savedArticles += 1;
    }

    if (eligibleArticles === 0) return null;

    const isSurvivingInSnapshot = (id: string): string | undefined => {
      const entry = statsEntryById.get(id);
      return entry &&
        entry.feedIdx >= 0 &&
        seenStamp[entry.idx] === eligibleStamp
        ? entry.feedId
        : undefined;
    };

    const {
      clusters: multiClusters,
      memberToCluster: clusterMap,
      collapsedDuplicates,
    } = reconcileStoredMultiClusters(snapshot.clusters, isSurvivingInSnapshot);
    const deduplicatedArticles = Math.max(
      0,
      eligibleArticles - collapsedDuplicates,
    );
    const inclusionCounts: DigestInclusionCounts = {
      windowArticles,
      eligibleArticles,
      excludedArticles: windowArticles - eligibleArticles,
      excludedThumbsDown,
      excludedRejected,
      excludedHiddenUnread,
      visibleUnread,
      hiddenRead,
      read: readCount,
      unread: unreadArticles,
      saved: savedArticles,
      duplicateArticles: Math.max(0, eligibleArticles - deduplicatedArticles),
      deduplicatedArticles,
    };

    const activeFeedMetas: Array<{
      feedId: string;
      title: string;
      count: number;
      tieBreakRank: number;
    }> = [];
    for (let f = 0; f < allFeeds.length; f += 1) {
      const count = feedCounts[f]!;
      if (count <= 0) continue;
      const meta = allFeeds[f]!;
      activeFeedMetas.push({
        feedId: meta.feedId,
        title: meta.title,
        count,
        tieBreakRank: meta.tieBreakRank,
      });
    }
    activeFeedMetas.sort(
      (a, b) => b.count - a.count || a.tieBreakRank - b.tieBreakRank,
    );
    const activeFeeds = activeFeedMetas.map(({ feedId, title, count }) => ({
      feedId,
      title,
      count,
    }));

    const candidateHydrationIds = new Set<string>(topWindowIds);
    const addCandidateStoryRefs = (
      stories: readonly WeeklyDigestRawStory[] | undefined,
    ) => {
      if (!stories) return;
      for (const story of stories) {
        const id = toText(story.articleId);
        if (isSurvivingInSnapshot(id) === undefined) continue;
        candidateHydrationIds.add(id);
        const cluster = clusterMap.get(id);
        if (cluster) {
          for (const relatedId of cluster.articleIds) {
            if (isSurvivingInSnapshot(relatedId) !== undefined) {
              candidateHydrationIds.add(relatedId);
            }
          }
        }
      }
    };
    addCandidateStoryRefs(snapshot.raw.topStories);
    addCandidateStoryRefs(snapshot.raw.missedStories);
    addCandidateStoryRefs(snapshot.raw.topSignal);
    addCandidateStoryRefs(snapshot.raw.worthYourTime);
    addCandidateStoryRefs(snapshot.raw.whatChanged);
    for (const theme of snapshot.raw.themes) {
      for (const rawId of theme.articleIds) {
        const id = toText(rawId);
        if (isSurvivingInSnapshot(id) !== undefined) {
          candidateHydrationIds.add(id);
        }
      }
    }

    ensureFullRowsLoaded([...candidateHydrationIds]);
    const articleMap = new Map<string, DigestArticleRow>();
    for (const id of candidateHydrationIds) {
      const row = fullRowById.get(id);
      if (row) {
        articleMap.set(id, row);
      }
    }

    const windowDays = normalizeWindowDays(snapshot.windowDays);
    const windowEnd =
      Number.isFinite(snapshot.generatedAt) && snapshot.generatedAt > 0
        ? snapshot.generatedAt
        : Date.now();
    const windowStart = windowEnd - windowDays * DAY_MS;

    const resolvedThemes = resolveThemes(snapshot.raw.themes, articleMap);
    const briefing = resolveBriefing(
      snapshot.raw,
      articleMap,
      [],
      multiClusters,
      windowEnd,
      true,
    );
    const topStories = resolveStories(
      snapshot.raw.topStories,
      articleMap,
      [],
      0,
      clusterMap,
      windowEnd,
    );
    const missedStories = resolveStories(
      snapshot.raw.missedStories,
      articleMap,
      [],
      0,
      clusterMap,
      windowEnd,
    );

    const projectedById = new Map<string, DigestArticle>();
    const toArticle = (article: FeedArticleRow): DigestArticle => {
      let projected = projectedById.get(article.id);
      if (!projected) {
        projected = projectDigestArticle(article, windowEnd);
        projectedById.set(article.id, projected);
      }
      return projected;
    };

    const projectedThemes = resolvedThemes.map((theme) => {
      const articles = theme.articles
        .slice(0, DIGEST_THEME_ARTICLE_LIMIT)
        .map(toArticle);
      return {
        name: theme.name,
        summary: reconcileThemeSummaryCount(theme.summary, articles.length),
        articles,
      };
    });
    const projectedTopStories = topStories.map((story) =>
      projectDigestStory(story, toArticle),
    );
    const projectedMissedStories = missedStories.map((story) =>
      projectDigestStory(story, toArticle),
    );
    const projectedBriefing = {
      headline: briefing.headline,
      summary: briefing.summary,
      topSignal: briefing.topSignal.map((story) =>
        projectDigestStory(story, toArticle),
      ),
      worthYourTime: briefing.worthYourTime.map((story) =>
        projectDigestStory(story, toArticle),
      ),
      whatChanged: briefing.whatChanged.map((story) =>
        projectDigestStory(story, toArticle),
      ),
      uncertainty: briefing.uncertainty,
    };

    const keptIds = collectProjectedReferencedArticleIds({
      topStories: projectedTopStories,
      missedStories: projectedMissedStories,
      briefing: projectedBriefing,
      themes: projectedThemes,
    });
    for (let i = 0; i < topWindowIds.length; i += 1) {
      keptIds.add(topWindowIds[i]!);
    }

    const boundedAllArticles: DigestArticle[] = [];
    if (keptIds.size === topWindowIds.length) {
      for (let i = 0; i < topWindowIds.length; i += 1) {
        const row = articleMap.get(topWindowIds[i]!);
        if (row) {
          boundedAllArticles.push(toArticle(row));
        }
      }
    } else {
      const emitStamp = nextStamp();
      let emitUniqueSeen = 0;
      for (let i = 0; i < rawIds.length; i += 1) {
        const raw = rawIds[i];
        if (typeof raw !== 'string') continue;
        const id = trimIdFast(raw);
        if (!id) continue;
        const entry = statsEntryById.get(id);
        if (!entry || seenStamp[entry.idx] === emitStamp) continue;
        seenStamp[entry.idx] = emitStamp;
        emitUniqueSeen += 1;
        if (emitUniqueSeen > SNAPSHOT_MAX_ARTICLE_IDS) break;
        if (entry.feedIdx < 0 || !keptIds.has(id)) continue;
        const row = articleMap.get(id);
        if (row) {
          boundedAllArticles.push(toArticle(row));
          if (boundedAllArticles.length >= keptIds.size) break;
        }
      }
    }

    const aiGenerated = isPreservedAiCachePayload({
      signature: snapshot.signature,
      generatedAt: windowEnd,
      windowDays,
      raw: snapshot.raw,
      source: snapshot.source,
    });
    const synthesisStatus: DigestSynthesisStatus = aiGenerated
      ? 'ai'
      : aiState.enabled
        ? 'fallback'
        : 'heuristic';

    return {
      totalArticles: eligibleArticles,
      totalFeeds: activeFeeds.length,
      unreadArticles,
      savedArticles,
      windowStart,
      windowEnd,
      generatedAt: windowEnd,
      cacheHit: true,
      aiEnabled: aiState.enabled,
      aiGenerated,
      synthesisStatus,
      windowDays,
      headline: snapshot.raw.headline || projectedBriefing.headline,
      summary: snapshot.raw.summary || projectedBriefing.summary,
      takeaways: resolveTakeaways(snapshot.raw.takeaways, snapshot.raw.themes),
      themes: projectedThemes,
      topStories: projectedTopStories,
      missedStories: projectedMissedStories,
      activeFeeds,
      allArticles: boundedAllArticles,
      totalPages: Math.max(
        1,
        Math.ceil(eligibleArticles / WEEKLY_DIGEST_LIMIT),
      ),
      limit: WEEKLY_DIGEST_LIMIT,
      briefing: projectedBriefing,
      inclusionCounts,
      history: projectedHistory.map((entry) => ({ ...entry })),
      deduplicatedArticles,
      category: snapshot.category ?? null,
      feedId: snapshot.feedId ?? null,
      signature: snapshot.signature,
      isHistorical,
    };
  };

  const preselectedSignatures = new Set<string>();
  let preselectedCount = 0;
  const preselectionBudget = maxDigests + 2;
  for (const [, { windowDays, cached }] of orderedSlots) {
    if (preselectedCount >= preselectionBudget) break;
    if (
      Number.isFinite(cached.generatedAt) &&
      cached.generatedAt > 0 &&
      Array.isArray(cached.articleIds)
    ) {
      minSnapshotWindowStart = Math.min(
        minSnapshotWindowStart,
        cached.generatedAt - normalizeWindowDays(windowDays) * DAY_MS,
      );
    }
    registerStatsIds(cached.articleIds);
    if (cached.signature) preselectedSignatures.add(cached.signature);
    preselectedCount += 1;
  }
  for (const candidate of historyCandidates) {
    if (preselectedCount >= preselectionBudget) break;
    const sig = candidate.projected.signature;
    if (!candidate.rawItem.raw || !sig || preselectedSignatures.has(sig)) {
      continue;
    }
    if (Array.isArray(candidate.rawItem.articleIds)) {
      if (
        Number.isFinite(candidate.projected.generatedAt) &&
        candidate.projected.generatedAt > 0
      ) {
        minSnapshotWindowStart = Math.min(
          minSnapshotWindowStart,
          candidate.projected.generatedAt -
            normalizeWindowDays(candidate.projected.windowDays) * DAY_MS,
        );
      }
      registerStatsIds(candidate.rawItem.articleIds);
    }
    preselectedSignatures.add(sig);
    preselectedCount += 1;
  }
  flushPendingStatsIds();

  const digests: OfflineDigest[] = [];
  const seenSignatures = new Set<string>();

  for (const [
    slotId,
    { windowDays, category, feedId, cached, memoEntry },
  ] of orderedSlots) {
    if (digests.length >= maxDigests) break;
    if (memoEntry.normalizedRaw === undefined) {
      memoEntry.normalizedRaw =
        normalizeStoredDigestRaw(cached.raw) ?? cached.raw;
    }
    if (!memoEntry.clustersNormalized) {
      memoEntry.normalizedClusters = normalizeStoredDigestClusters(
        cached.clusters,
      );
      memoEntry.clustersNormalized = true;
    }
    const projected = hydrateBoundedOfflinePayload(
      {
        signature: cached.signature,
        generatedAt: cached.generatedAt,
        windowDays,
        category,
        feedId,
        articleIds: Array.isArray(cached.articleIds)
          ? cached.articleIds
          : undefined,
        clusters: memoEntry.normalizedClusters,
        deduplicatedArticles:
          typeof cached.deduplicatedArticles === 'number'
            ? cached.deduplicatedArticles
            : undefined,
        source: cached.source,
        raw: memoEntry.normalizedRaw,
      },
      false,
    );
    if (!projected) {
      continue;
    }
    if (cached.signature) {
      seenSignatures.add(cached.signature);
    }
    digests.push({
      id: slotId,
      generatedAt: projected.generatedAt,
      payload: projected as unknown as OfflineJsonValue,
    });
  }

  for (const candidate of historyCandidates) {
    if (digests.length >= maxDigests) break;
    const { projected: meta, rawItem } = candidate;
    if (!rawItem.raw || !meta.signature || seenSignatures.has(meta.signature)) {
      continue;
    }
    if (candidate.normalizedRaw === undefined) {
      candidate.normalizedRaw = normalizeStoredDigestRaw(rawItem.raw) ?? null;
    }
    if (!candidate.normalizedRaw) continue;
    if (!candidate.clustersNormalized) {
      candidate.normalizedClusters = normalizeStoredDigestClusters(
        rawItem.clusters,
      );
      candidate.clustersNormalized = true;
    }
    const projected = hydrateBoundedOfflinePayload(
      {
        signature: meta.signature,
        generatedAt: meta.generatedAt,
        windowDays: meta.windowDays,
        category: meta.category ?? null,
        feedId: meta.feedId ?? null,
        articleIds: Array.isArray(rawItem.articleIds)
          ? (rawItem.articleIds as string[])
          : undefined,
        clusters: candidate.normalizedClusters,
        deduplicatedArticles: meta.deduplicatedArticles,
        source: meta.source,
        raw: candidate.normalizedRaw,
      },
      true,
    );
    if (!projected) {
      continue;
    }
    seenSignatures.add(meta.signature);
    digests.push({
      id: `briefing-snap-${encodeURIComponent(meta.signature)}`,
      generatedAt: projected.generatedAt,
      payload: projected as unknown as OfflineJsonValue,
    });
  }

  return digests;
}

export type DigestNeighborQuery = {
  windowDays?: number | null;
  category?: string | null;
  feedId?: string | null;
  signature?: string | null;
  query?: string | null;
  clusterId?: string | null;
  showAll?: boolean;
};

/**
 * Resolves section neighbors from an already-cached digest or history snapshot
 * in SQLite without ever triggering AI synthesis or network calls.
 */
export function getCachedDigestNeighbors(
  articleId: string,
  requestedQuery?: number | DigestNeighborQuery | null,
  legacyFilters?: {
    query?: string | null;
    clusterId?: string | null;
    feedId?: string | null;
    category?: string | null;
    signature?: string | null;
    showAll?: boolean;
  },
): { previous: string | null; next: string | null } {
  const db = getDb();
  const normalizedInput: DigestNeighborQuery =
    typeof requestedQuery === 'number' || requestedQuery == null
      ? {
          windowDays: requestedQuery ?? null,
          ...legacyFilters,
        }
      : {
          ...legacyFilters,
          ...requestedQuery,
        };

  const requestedWindowDays = normalizedInput.windowDays;
  const requestedCategory = normalizeScopeValue(normalizedInput.category);
  const requestedFeedId = normalizeScopeValue(normalizedInput.feedId);
  const requestedSignature = normalizeScopeValue(normalizedInput.signature);
  const normalizedSearchQuery =
    normalizedInput.query?.trim().toLowerCase() || '';
  const requestedClusterId = normalizedInput.clusterId?.trim() || '';
  const showAll = Boolean(normalizedInput.showAll);

  if (requestedSignature) {
    const history = loadHistory(db);
    const snapshot = findSnapshotBySignature(db, requestedSignature, history);
    if (!snapshot) return { previous: null, next: null };
    const digestResult = hydrateSnapshotDigest(db, snapshot, false, [], true);
    const snapshotFeedId = normalizeScopeValue(snapshot.feedId);
    const filterByFeedId =
      requestedFeedId && requestedFeedId !== snapshotFeedId
        ? requestedFeedId
        : '';
    if (normalizedSearchQuery || requestedClusterId || filterByFeedId) {
      const matchedCluster = requestedClusterId
        ? digestResult.clusters.find(
            (cluster) =>
              cluster.representativeId === requestedClusterId ||
              cluster.id === requestedClusterId ||
              cluster.articleIds.includes(requestedClusterId),
          )
        : null;
      const clusterIds = matchedCluster
        ? new Set(matchedCluster.articleIds)
        : requestedClusterId
          ? new Set([requestedClusterId])
          : null;
      const filteredIds = digestResult.allArticles
        .filter((article) => {
          if (clusterIds && !clusterIds.has(article.id)) return false;
          if (filterByFeedId && article.feed_id !== filterByFeedId) {
            return false;
          }
          if (!normalizedSearchQuery) return true;
          return `${article.title} ${article.feed_title || ''}`
            .toLowerCase()
            .includes(normalizedSearchQuery);
        })
        .map((article) => article.id);
      return (
        findNeighborsInIds(filteredIds, articleId) ?? {
          previous: null,
          next: null,
        }
      );
    }
    if (showAll) {
      return (
        findNeighborsInIds(
          digestResult.allArticles.map((item) => item.id),
          articleId,
        ) ?? { previous: null, next: null }
      );
    }
    return (
      findNeighborsInDigestResult(digestResult, articleId) ?? {
        previous: null,
        next: null,
      }
    );
  }

  if (
    requestedWindowDays !== undefined &&
    requestedWindowDays !== null &&
    (typeof requestedWindowDays !== 'number' ||
      !Number.isInteger(requestedWindowDays) ||
      requestedWindowDays < CALM_BRIEFING_MIN_DAYS ||
      requestedWindowDays > CALM_BRIEFING_MAX_DAYS)
  ) {
    return { previous: null, next: null };
  }

  const scope: DigestScope = {
    category: requestedCategory,
    feedId: requestedFeedId,
  };
  const isScoped = Boolean(requestedCategory || requestedFeedId);
  const caches: DigestCachePayload[] = [];
  const neighborAiState = getAiCacheState(db, {
    skipCredentialDecryption: true,
  });
  const pushCacheSlots = (entry: DigestCachePayload | null) => {
    if (!entry) return;
    const pushIfNew = (candidate: DigestCachePayload) => {
      if (
        candidate.raw &&
        !caches.some(
          (item) =>
            item.signature === candidate.signature &&
            item.generatedAt === candidate.generatedAt,
        )
      ) {
        caches.push(candidate);
      }
    };
    if (!neighborAiState.enabled) {
      const heuristic = resolveHeuristicCacheSlot(entry);
      if (heuristic) {
        pushIfNew({
          ...entry,
          signature: heuristic.signature,
          generatedAt: heuristic.generatedAt,
          raw: heuristic.raw,
          articleIds: heuristic.articleIds ?? entry.articleIds,
          clusters: heuristic.clusters ?? entry.clusters,
          deduplicatedArticles:
            heuristic.deduplicatedArticles ?? entry.deduplicatedArticles,
          source: 'fallback',
          aiAttempted: false,
        });
      }
    }
    pushIfNew(entry);
    if (neighborAiState.enabled) {
      const retry = resolveFallbackRetrySlot(entry);
      if (retry) {
        pushIfNew({
          ...entry,
          signature: retry.signature,
          generatedAt: retry.generatedAt,
          raw: retry.raw,
          articleIds: retry.articleIds ?? entry.articleIds,
          source: 'fallback',
          aiAttempted: true,
        });
      }
    }
  };
  const hasExplicitWindow =
    typeof requestedWindowDays === 'number' &&
    Number.isInteger(requestedWindowDays) &&
    requestedWindowDays >= CALM_BRIEFING_MIN_DAYS &&
    requestedWindowDays <= CALM_BRIEFING_MAX_DAYS;

  if (hasExplicitWindow) {
    const exact = loadCache(db, cacheKey(requestedWindowDays, scope));
    pushCacheSlots(exact);
    if (caches.length === 0 && isScoped && !requestedCategory) {
      const unscopedFallback = loadCache(db, cacheKey(requestedWindowDays));
      pushCacheSlots(unscopedFallback);
    }
  } else if (isScoped) {
    const defaultScoped = loadCache(
      db,
      cacheKey(WEEKLY_DIGEST_WINDOW_DAYS, scope),
    );
    pushCacheSlots(defaultScoped);
    const otherRows = db
      .prepare(
        "SELECT value FROM app_settings WHERE key LIKE 'weekly_digest_cache:%' ORDER BY updated_at DESC LIMIT 12",
      )
      .all() as Array<{ value: string }>;
    for (const row of otherRows) {
      try {
        const parsed = JSON.parse(row.value) as DigestCachePayload;
        if (
          (parsed?.category ?? null) === requestedCategory &&
          (parsed?.feedId ?? null) === requestedFeedId
        ) {
          pushCacheSlots(parsed);
        }
      } catch {
        // Ignore malformed cache entries.
      }
    }
    if (caches.length === 0 && !requestedCategory) {
      const unscopedPrimary = loadCache(db, WEEKLY_DIGEST_CACHE_KEY);
      pushCacheSlots(unscopedPrimary);
    }
  } else {
    const primary = loadCache(db, WEEKLY_DIGEST_CACHE_KEY);
    pushCacheSlots(primary);
    const otherRows = db
      .prepare(
        "SELECT value FROM app_settings WHERE key LIKE 'weekly_digest_cache:%' ORDER BY updated_at DESC LIMIT 8",
      )
      .all() as Array<{ value: string }>;
    for (const row of otherRows) {
      try {
        const parsed = JSON.parse(row.value) as DigestCachePayload;
        if (!parsed?.category && !parsed?.feedId) {
          pushCacheSlots(parsed);
        }
      } catch {
        // Ignore malformed cache entries.
      }
    }
  }

  if (caches.length === 0) {
    return { previous: null, next: null };
  }

  const target = db
    .prepare(
      `
      SELECT COALESCE(a.published_at, a.fetched_at) AS effective_ts,
             a.read, a.hidden, a.thumbs_down, a.rejected, a.cleared_at,
             a.snoozed_until, f.enabled AS feed_enabled
      FROM articles a
      JOIN feeds f ON f.id = a.feed_id
      WHERE a.id = ?
    `,
    )
    .get(articleId) as
    | {
        effective_ts: number;
        read: number;
        hidden: number;
        thumbs_down: number;
        rejected: number | null;
        cleared_at: number | null;
        snoozed_until: number | null;
        feed_enabled: number;
      }
    | undefined;

  if (!target || !target.feed_enabled) {
    return { previous: null, next: null };
  }

  const targetPreExcluded = Boolean(
    target.cleared_at ||
    target.thumbs_down ||
    target.rejected ||
    isArticleSnoozed(target.snoozed_until) ||
    (target.hidden && !target.read),
  );
  let resolvedTargetLastOpenTs: number | null | undefined = undefined;

  const resolveWindowInteractions = (
    windowArticles: DigestArticleRow[],
  ): {
    pureHideOnOpenIds: Set<string>;
    targetLastOpenTs: number | null;
  } => {
    const candidateIds: string[] = [];
    for (const article of windowArticles) {
      if (
        !article.cleared_at &&
        !article.thumbs_down &&
        !article.rejected &&
        article.hidden &&
        article.read
      ) {
        candidateIds.push(article.id);
      }
    }
    const candidateIdSet = new Set(candidateIds);
    const needTargetOpen =
      resolvedTargetLastOpenTs === undefined &&
      (targetPreExcluded || candidateIdSet.has(articleId));

    if (!needTargetOpen) {
      return {
        pureHideOnOpenIds: getPureHideOnOpenArticleIds(candidateIds, db),
        targetLastOpenTs: resolvedTargetLastOpenTs ?? null,
      };
    }

    const queryIds = [...new Set([...candidateIds, articleId].filter(Boolean))];
    const rows = db
      .prepare(
        `
        WITH active AS (
          SELECT ui.article_id,
                 ui.interaction_type,
                 ui.timestamp,
                 ui.rowid AS ui_rowid,
                 COALESCE(json_extract(
                   CASE WHEN json_valid(ui.metadata) THEN ui.metadata ELSE '{}' END,
                   '$.auto'
                 ), 0) AS is_auto,
                 COALESCE(json_extract(
                   CASE WHEN json_valid(ui.metadata) THEN ui.metadata ELSE '{}' END,
                   '$.reason'
                 ), '') AS reason
          FROM user_interactions ui
          WHERE ui.article_id IN (SELECT value FROM json_each(?))
            AND ui.interaction_type IN ('open', 'hide', 'unhide', 'restore', 'unreject', 'boost')
            AND COALESCE(json_extract(
              CASE WHEN json_valid(ui.metadata) THEN ui.metadata ELSE '{}' END,
              '$.undone_at'
            ), 0) = 0
        ),
        ranked_non_auto AS (
          SELECT article_id,
                 interaction_type,
                 ROW_NUMBER() OVER (
                   PARTITION BY article_id
                   ORDER BY timestamp DESC, ui_rowid DESC
                 ) AS rn
          FROM active
          WHERE interaction_type IN ('hide', 'unhide', 'restore', 'unreject', 'boost')
            AND (interaction_type != 'hide' OR is_auto = 0)
        ),
        ranked_all AS (
          SELECT article_id,
                 interaction_type,
                 is_auto,
                 reason,
                 ROW_NUMBER() OVER (
                   PARTITION BY article_id
                   ORDER BY timestamp DESC, ui_rowid DESC
                 ) AS rn
          FROM active
          WHERE interaction_type IN ('hide', 'unhide', 'restore', 'unreject', 'boost')
        )
        SELECT 'pure_open_hide' AS kind, ra.article_id AS id, NULL AS ts
        FROM ranked_all ra
        LEFT JOIN ranked_non_auto rna
          ON rna.article_id = ra.article_id AND rna.rn = 1
        WHERE ra.rn = 1
          AND ra.interaction_type = 'hide'
          AND ra.is_auto = 1
          AND ra.reason = 'hide_on_open'
          AND COALESCE(rna.interaction_type, '') != 'hide'
        UNION ALL
        SELECT 'open' AS kind, ? AS id, MAX(timestamp) AS ts
        FROM active
        WHERE article_id = ? AND interaction_type = 'open'
      `,
      )
      .all(JSON.stringify(queryIds), articleId, articleId) as Array<{
      kind: 'pure_open_hide' | 'open';
      id: string;
      ts: number | null;
    }>;

    const pureHideOnOpenIds = new Set<string>();
    let targetOpenTs: number | null = null;
    for (const row of rows) {
      if (row.kind === 'pure_open_hide' && candidateIdSet.has(row.id)) {
        pureHideOnOpenIds.add(row.id);
      } else if (row.kind === 'open') {
        targetOpenTs = row.ts ?? null;
      }
    }
    resolvedTargetLastOpenTs = targetOpenTs;
    return { pureHideOnOpenIds, targetLastOpenTs: targetOpenTs };
  };

  const compareDigestAnchor = (
    left: FeedArticleRow,
    right: FeedArticleRow,
  ): number => {
    const leftScore = scoreArticle(left);
    const rightScore = scoreArticle(right);
    if (leftScore !== rightScore) {
      return leftScore - rightScore;
    }
    const leftTs = left.published_at ?? left.fetched_at ?? 0;
    const rightTs = right.published_at ?? right.fetched_at ?? 0;
    if (leftTs !== rightTs) {
      return leftTs - rightTs;
    }
    return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
  };

  const seekAnchorInOrderedList = (
    orderedLive: readonly FeedArticleRow[],
    anchorArticle: FeedArticleRow,
  ): { previous: string | null; next: string | null } => {
    let previous: string | null = null;
    let next: string | null = null;
    for (const candidate of orderedLive) {
      const cmp = compareDigestAnchor(candidate, anchorArticle);
      if (cmp > 0) {
        previous = candidate.id;
      } else if (cmp < 0) {
        next = candidate.id;
        break;
      }
    }
    return { previous, next };
  };

  const seenWindows = new Set<string>();
  const baseEligiblePredicate =
    'a.cleared_at IS NULL AND COALESCE(a.thumbs_down, 0) = 0 AND COALESCE(a.rejected, 0) = 0 AND (COALESCE(a.hidden, 0) = 0 OR COALESCE(a.read, 0) != 0)';

  for (const cached of caches) {
    const normalizedRaw = normalizeStoredDigestRaw(cached.raw);
    if (!normalizedRaw) continue;
    const now = Date.now();
    const windowDays = normalizeWindowDays(cached.windowDays);
    const windowEnd = Number.isFinite(cached.generatedAt)
      ? cached.generatedAt
      : now;
    const windowStart = windowEnd - windowDays * DAY_MS;
    if (target.effective_ts < windowStart || target.effective_ts > windowEnd) {
      continue;
    }

    const cachedCategory = normalizeScopeValue(cached.category);
    const cachedFeedId = normalizeScopeValue(cached.feedId);
    const windowKey = `${windowStart}:${windowEnd}:${cachedCategory ?? ''}:${cachedFeedId ?? ''}:${cached.signature ?? ''}`;
    if (seenWindows.has(windowKey)) continue;
    seenWindows.add(windowKey);

    const scopeWhereParts: string[] = [];
    const scopeParams: Array<string | number> = [];
    if (cachedCategory) {
      scopeWhereParts.push('normalize_category(f.category) = ?');
      scopeParams.push(cachedCategory);
    }
    if (cachedFeedId) {
      scopeWhereParts.push('a.feed_id = ?');
      scopeParams.push(cachedFeedId);
    }
    if (!cachedCategory && !cachedFeedId) {
      scopeWhereParts.push('COALESCE(f.hide_globally, 0) = 0');
      scopeWhereParts.push('(f.snoozed_until IS NULL OR f.snoozed_until <= ?)');
      scopeParams.push(now);
    }
    const scopeSuffix =
      scopeWhereParts.length > 0 ? ` AND ${scopeWhereParts.join(' AND ')}` : '';
    const liveSelect = `${buildFeedArticleSelect()} WHERE f.enabled = 1 AND ${baseEligiblePredicate} AND (a.snoozed_until IS NULL OR a.snoozed_until <= ?) AND COALESCE(a.published_at, a.fetched_at) >= ? AND COALESCE(a.published_at, a.fetched_at) <= ?${scopeSuffix} ORDER BY ${rankingOrderExpression('a')} DESC, COALESCE(a.published_at, a.fetched_at) DESC, a.id DESC`;
    const targetSelect = `${buildFeedArticleSelect()} WHERE f.enabled = 1 AND a.id = ? AND COALESCE(a.published_at, a.fetched_at) >= ? AND COALESCE(a.published_at, a.fetched_at) <= ?${scopeSuffix} LIMIT 1`;

    const liveWindowArticles = (
      db
        .prepare(liveSelect)
        .all(
          now,
          windowStart,
          windowEnd,
          ...scopeParams,
        ) as DigestQueryArticleRow[]
    ).map(normalizeDigestArticleRow);
    const { pureHideOnOpenIds, targetLastOpenTs } =
      resolveWindowInteractions(liveWindowArticles);

    const allArticles = filterEligibleArticles(
      liveWindowArticles,
      pureHideOnOpenIds,
      now,
    );

    const targetIsLive = allArticles.some(
      (article) => article.id === articleId,
    );
    let anchorArticle: DigestArticleRow | null = null;
    if (!targetIsLive) {
      if (targetLastOpenTs === null) {
        return { previous: null, next: null };
      }
      const targetRow = db
        .prepare(targetSelect)
        .get(articleId, windowStart, windowEnd, ...scopeParams) as
        DigestQueryArticleRow | undefined;
      if (!targetRow) {
        continue;
      }
      anchorArticle = normalizeDigestArticleRow(targetRow);
      if (
        target.hidden &&
        !target.thumbs_down &&
        !target.rejected &&
        targetLastOpenTs < windowEnd
      ) {
        return { previous: null, next: null };
      }
    }

    const { clusters } = deduplicateDigestArticles(allArticles);
    const digestResult = buildDigestResult(
      normalizedRaw,
      allArticles,
      windowStart,
      windowEnd,
      windowEnd,
      windowDays,
      true,
      windowEnd,
      false,
      isPreservedAiCachePayload(cached),
      EMPTY_DIGEST_INCLUSION_COUNTS,
      clusters,
      [],
      {
        category: cachedCategory,
        feedId: cachedFeedId,
        signature: cached.signature,
        isHistorical: false,
      },
    );

    const clientFilterFeedId =
      requestedFeedId && requestedFeedId !== cachedFeedId
        ? requestedFeedId
        : '';
    const hasIncludedFilter = Boolean(
      normalizedSearchQuery || requestedClusterId || clientFilterFeedId,
    );

    if (hasIncludedFilter) {
      const matchedCluster = requestedClusterId
        ? digestResult.clusters.find(
            (cluster) =>
              cluster.representativeId === requestedClusterId ||
              cluster.id === requestedClusterId ||
              cluster.articleIds.includes(requestedClusterId),
          )
        : null;
      const clusterIds = matchedCluster
        ? new Set(matchedCluster.articleIds)
        : requestedClusterId
          ? new Set([requestedClusterId])
          : null;
      const matchesIncludedFilters = (article: FeedArticleRow): boolean => {
        if (clusterIds && !clusterIds.has(article.id)) {
          if (anchorArticle && article.id === articleId && requestedClusterId) {
            const { clusters: anchoredClusters } = deduplicateDigestArticles([
              ...allArticles,
              anchorArticle,
            ]);
            const anchoredMatch = anchoredClusters.find(
              (c) =>
                c.representativeId === requestedClusterId ||
                c.id === requestedClusterId ||
                c.articleIds.includes(requestedClusterId),
            );
            if (
              !anchoredMatch ||
              !anchoredMatch.articleIds.includes(articleId)
            ) {
              return false;
            }
          } else {
            return false;
          }
        }
        if (clientFilterFeedId && article.feed_id !== clientFilterFeedId) {
          return false;
        }
        if (!normalizedSearchQuery) return true;
        return `${article.title} ${article.feed_title || ''}`
          .toLowerCase()
          .includes(normalizedSearchQuery);
      };

      const filteredIncluded = digestResult.allArticles.filter(
        matchesIncludedFilters,
      );
      if (targetIsLive) {
        const filteredMatch = findNeighborsInIds(
          filteredIncluded.map((item) => item.id),
          articleId,
        );
        if (filteredMatch) return filteredMatch;
        continue;
      }
      if (anchorArticle && matchesIncludedFilters(anchorArticle)) {
        return seekAnchorInOrderedList(filteredIncluded, anchorArticle);
      }
      continue;
    }

    if (showAll) {
      if (targetIsLive) {
        const allMatch = findNeighborsInIds(
          digestResult.allArticles.map((item) => item.id),
          articleId,
        );
        if (allMatch) return allMatch;
        continue;
      }
      if (anchorArticle) {
        return seekAnchorInOrderedList(digestResult.allArticles, anchorArticle);
      }
      continue;
    }

    const rankedIds = [
      ...(digestResult.briefing?.topSignal || digestResult.topStories || []),
      ...(digestResult.briefing?.worthYourTime ||
        digestResult.missedStories ||
        []),
      ...(digestResult.briefing?.whatChanged || []),
    ].map((story) => story.article.id);
    if (targetIsLive) {
      const rankedMatch = findNeighborsInIds(rankedIds, articleId);
      if (rankedMatch) return rankedMatch;

      for (const theme of digestResult.themes) {
        const themeMatch = findNeighborsInIds(
          theme.articles.slice(0, 3).map((item) => item.id),
          articleId,
        );
        if (themeMatch) return themeMatch;
      }

      const allMatch = findNeighborsInIds(
        digestResult.allArticles.map((item) => item.id),
        articleId,
      );
      if (allMatch) return allMatch;
      continue;
    }

    if (anchorArticle) {
      const rawRankedIds = [
        ...(normalizedRaw.topSignal || normalizedRaw.topStories || []),
        ...(normalizedRaw.worthYourTime || normalizedRaw.missedStories || []),
        ...(normalizedRaw.whatChanged || []),
      ].map((story) => story.articleId);
      const liveRankedSet = new Set(rankedIds);
      if (rawRankedIds.includes(articleId)) {
        const anchoredRankedMatch = findNeighborsInIds(
          rawRankedIds.filter(
            (id) => id === articleId || liveRankedSet.has(id),
          ),
          articleId,
        );
        if (anchoredRankedMatch) return anchoredRankedMatch;
      }

      for (const rawTheme of normalizedRaw.themes || []) {
        if (!rawTheme.articleIds?.includes(articleId)) continue;
        const liveTheme = digestResult.themes.find(
          (theme) => theme.name === rawTheme.name,
        );
        const liveThemeIds = new Set(
          (liveTheme?.articles.slice(0, 3) || []).map((item) => item.id),
        );
        const anchoredThemeMatch = findNeighborsInIds(
          rawTheme.articleIds.filter(
            (id) => id === articleId || liveThemeIds.has(id),
          ),
          articleId,
        );
        if (anchoredThemeMatch) return anchoredThemeMatch;
      }

      return seekAnchorInOrderedList(digestResult.allArticles, anchorArticle);
    }
  }

  return { previous: null, next: null };
}
