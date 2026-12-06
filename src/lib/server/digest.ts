import { normalizeCategory } from '#lib/category.ts';
import { resolveArticlePrimaryExternalUrl } from '#lib/utils/article-links.ts';
import { stripHtml } from '#lib/server/normalization.ts';
import crypto from 'node:crypto';
import { getDb } from '#lib/server/db/index.ts';
import {
  AI_CONFIG_REVISION_SETTING,
  getAiConfigRevision,
  parseAiConfigRevision,
} from '#lib/server/ai/config-revision.ts';
import { getConfiguredAiClient } from '#lib/server/ai/runtime.ts';
import { parseLlmJsonObject } from '#lib/server/ai/client.ts';
import { ProviderHttpError } from '#lib/server/ai/provider-error.ts';
import {
  AI_PROCESS_JOB_TYPE,
  getProviderCooldown,
  MAX_RETRY_DELAY_MS,
  setProviderCooldown,
} from '#lib/server/feed/job-queue.ts';
import { hasUsableProviderAuth } from '#lib/server/ai/credentials.ts';
import { isLoopbackUrl } from '#lib/server/network.ts';
import {
  WEEKLY_DIGEST_SYSTEM_PROMPT,
  buildWeeklyDigestPromptResult,
  WEEKLY_DIGEST_PROMPT_MAX_ARTICLES,
  type WeeklyDigestArticleContext,
} from '#lib/server/ai/digest-prompts.ts';
import type { FeedArticleRow } from '#lib/server/feed/articles.ts';
import {
  getExplicitlyHiddenArticleIds,
  hasExplicitHide,
} from '#lib/server/preferences.ts';
import {
  rankingOrderExpression,
  rankingScoreExpression,
} from '#lib/server/ranking.ts';
import { getRankingFeedbackRevision } from '#lib/server/ranking-freshness.ts';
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

const DIGEST_THEME_ARTICLE_LIMIT = 3;

export const WEEKLY_DIGEST_WINDOW_DAYS = 7;
export const CALM_BRIEFING_MIN_DAYS = 1;
export const CALM_BRIEFING_MAX_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
const FALLBACK_CACHE_RETRY_MS = 5 * 60 * 1000;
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

type DigestCachePayload = {
  signature: string;
  generatedAt: number;
  windowDays: number;
  category?: string | null;
  feedId?: string | null;
  articleIds?: string[];
  raw: WeeklyDigestRaw;
  source?: 'ai' | 'empty' | 'fallback';
  revision?: number;
  aiAttempted?: boolean;
  aiConfigRevision?: string;
};

const DIGEST_CONTENT_EXCERPT_SQL_CHARS = 8000;
const DIGEST_SUMMARY_FALLBACK_MAX_CHARS = 320;
const DIGEST_PROMPT_SUMMARY_MAX_CHARS = 180;
const DIGEST_PROJECTED_SUMMARY_MAX_CHARS = 300;

function buildFeedArticleSelect(): string {
  return `
    SELECT a.id, a.feed_id, a.url, a.external_url, a.comments_url, a.title, a.author, a.summary,
           am.summary AS ai_summary,
           substr(a.content, 1, ${DIGEST_CONTENT_EXCERPT_SQL_CHARS}) AS content_excerpt,
           a.image_url, a.categories,
           a.published_at, a.fetched_at, a.read, a.saved, a.hidden, a.thumbs_up, a.boosted, a.thumbs_down,
           a.rejected, a.cleared_at,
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

function clipText(value: unknown, limit: number): string {
  const text = stripHtml(toText(value));
  return text.length > limit ? `${text.slice(0, limit - 1).trimEnd()}…` : text;
}

function resolveArticleSummary(article: ArticleSummaryCandidate): string {
  const aiSummary = stripHtml(toText(article.ai_summary));
  if (aiSummary) return aiSummary;

  const directSummary = stripHtml(toText(article.summary));
  if (directSummary) return directSummary;

  return clipText(
    article.content_excerpt ?? article.content ?? '',
    DIGEST_SUMMARY_FALLBACK_MAX_CHARS,
  );
}

function normalizeDigestArticleRow(
  row: DigestQueryArticleRow,
): DigestArticleRow {
  const {
    ai_summary: _aiSummary,
    content_excerpt: _contentExcerpt,
    ...article
  } = row;
  return {
    ...article,
    summary: resolveArticleSummary(row),
  };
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
  try {
    const url = new URL(value);
    url.hash = '';
    for (const key of [...url.searchParams.keys()]) {
      if (/^(utm_|ref$|source$|src$|fbclid$|gclid$)/i.test(key)) {
        url.searchParams.delete(key);
      }
    }
    return url.toString().replace(/\/$/, '').toLowerCase();
  } catch {
    return value.trim().toLowerCase().replace(/\/$/, '');
  }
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

function relatedCoverage(
  article: FeedArticleRow,
  candidate: FeedArticleRow,
): boolean {
  const candidateUrls = new Set(canonicalCoverageUrls(candidate));
  if (canonicalCoverageUrls(article).some((url) => candidateUrls.has(url)))
    return true;

  const left = articleTitleTokens(article.title);
  const right = articleTitleTokens(candidate.title);
  if (left.size < 3 || right.size < 3) return false;

  const intersection = [...left].filter((token) => right.has(token)).length;
  const union = new Set([...left, ...right]).size;
  const shorter = Math.min(left.size, right.size);
  return (
    intersection >= 3 &&
    (intersection / union >= 0.62 || intersection / shorter >= 0.8)
  );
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

  for (const article of ordered) {
    const cluster = clusters.find((item) => {
      const representative = representatives.find(
        (candidate) => candidate.id === item.representativeId,
      );
      return representative ? relatedCoverage(representative, article) : false;
    });

    if (cluster) {
      cluster.articleIds.push(article.id);
      if (!cluster.feedIds.includes(article.feed_id))
        cluster.feedIds.push(article.feed_id);
      continue;
    }

    representatives.push(article);
    clusters.push({
      id: article.id,
      representativeId: article.id,
      articleIds: [article.id],
      feedIds: [article.feed_id],
    });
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
        summary: clipText(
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
  options: { skipCredentialDecryption?: boolean } = {},
): {
  enabled: boolean;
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
  const enabled =
    aiEnabledSetting &&
    (options.skipCredentialDecryption
      ? Boolean(config) &&
        (hasStoredEncryptedCredentials ||
          isLoopbackUrl(config?.custom_base_url))
      : hasUsableProviderAuth(
          config?.api_key_encrypted,
          config?.api_key_nonce,
          config?.custom_base_url,
        ));
  const normalizedBaseUrl = (config?.custom_base_url ?? '')
    .trim()
    .replace(/\/+$/, '');
  const rankingProvider = getRankingProviderSnapshot(db);
  const rankingFeedbackRevision = getRankingFeedbackRevision(db);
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
    revision,
    signature: JSON.stringify({
      provider_id: config?.provider_id ?? '',
      model_id: config?.model_id ?? '',
      custom_base_url: normalizedBaseUrl,
      ranking_provider: rankingProvider.provider,
      ranking_provider_revision: rankingProvider.revision,
      ranking_feedback_revision: rankingFeedbackRevision,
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

function saveCache(
  db: ReturnType<typeof getDb>,
  key: string,
  cache: DigestCachePayload,
  options?: { preserveExistingAi?: boolean },
): void {
  if (cache.source === 'fallback') {
    const existing = loadCache(db, key);
    if (
      existing &&
      isPreservedAiCachePayload(existing) &&
      (existing.signature === cache.signature || options?.preserveExistingAi)
    ) {
      return;
    }
  }
  const now = Date.now();
  db.prepare(
    'INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
  ).run(key, JSON.stringify(cache), now);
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
      const articleIds = Array.isArray(item.articleIds)
        ? item.articleIds
            .filter((id): id is string => typeof id === 'string')
            .map((id) => id.trim())
            .filter(Boolean)
        : undefined;
      const raw = normalizeStoredDigestRaw(item.raw);
      const rawSignature =
        typeof item.signature === 'string' ? item.signature.trim() : '';
      const signature =
        rawSignature ||
        fallbackHistorySignature({
          generatedAt,
          windowDays,
          headline,
          totalArticles,
          deduplicatedArticles,
        });
      const normalized: DigestHistoryEntry = {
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
        ...(articleIds ? { articleIds } : {}),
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
    sourceUrl: clipText(article.url, 240),
    summary: clipText(summary, 240),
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
): Promise<{ raw: WeeklyDigestRaw; source: 'ai' | 'empty' | 'fallback' }> {
  if (articles.length === 0) {
    return {
      raw: buildDeterministicBriefing(articles, now, clusters, windowDays),
      source: 'empty',
    };
  }

  const db = getDb();
  const { prompt, includedArticleIds, corpus } = promptCandidate;

  if (
    digestClient &&
    corpus.length > 0 &&
    getAiConfigRevision(db) === startedRevision &&
    getProviderCooldown(AI_PROCESS_JOB_TYPE, undefined, now) <= now
  ) {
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
      const response = await digestClient.completeChat(
        WEEKLY_DIGEST_SYSTEM_PROMPT,
        prompt,
        1400,
        { jsonMode: true, signal },
      );

      if (response && getAiConfigRevision(db) === startedRevision) {
        const parsed = normalizeCalmBriefingResponse(
          extractDigestJson(response),
          promptedArticleIds,
        );
        if (parsed) return { raw: parsed, source: 'ai' };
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
          ? clipText(summary, 160)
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
          ? `${article.read ? 'Worth revisiting' : 'Unread and worth a look'}: ${clipText(summary, 130)}`
          : article.read
            ? 'A useful story to revisit.'
            : 'Unread article worth a look.',
      };
    },
  );
  const whatChanged = selectHeuristicWhatChanged(representatives, now).map(
    (article) => {
      const summary = resolveArticleSummary(article);
      return {
        articleId: article.id,
        status: getStoryStatus(article, clusterMap.get(article.id), now),
        reason: `Published ${formatWindowLabel(getArticleTime(article))}; ${clipText(summary || article.title, 140)}.`,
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
          ? `Unread but notable: ${clipText(summary, 140)}`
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

function getWindowExplicitlyHiddenArticleIds(
  windowArticles: DigestArticleRow[],
  db?: ReturnType<typeof getDb>,
): Set<string> {
  const candidateIds: string[] = [];
  for (const article of windowArticles) {
    if (
      !article.thumbs_down &&
      !article.rejected &&
      article.hidden &&
      article.read
    ) {
      candidateIds.push(article.id);
    }
  }
  return getExplicitlyHiddenArticleIds(candidateIds, db);
}

function getInclusionCounts(
  windowArticles: DigestArticleRow[],
  eligibleArticles: DigestArticleRow[],
  representativeCount: number,
  explicitlyHiddenIds?: ReadonlySet<string>,
): DigestInclusionCounts {
  const excludedArticles = windowArticles.length - eligibleArticles.length;
  let excludedThumbsDown = 0;
  let excludedRejected = 0;
  let excludedHiddenUnread = 0;

  for (const article of windowArticles) {
    if (article.thumbs_down) excludedThumbsDown += 1;
    else if (article.rejected) excludedRejected += 1;
    else if (
      article.hidden &&
      (!article.read ||
        (explicitlyHiddenIds
          ? explicitlyHiddenIds.has(article.id)
          : hasExplicitHide(article.id)))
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
): DigestArticleRow[] {
  const whereParts = [
    'f.enabled = 1',
    'a.cleared_at IS NULL',
    'COALESCE(a.published_at, a.fetched_at) >= ?',
    'COALESCE(a.published_at, a.fetched_at) <= ?',
  ];
  const params: Array<string | number> = [windowStart, windowEnd];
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
  const select = `${buildFeedArticleSelect()} WHERE ${whereParts.join(' AND ')} ORDER BY ${rankingOrderExpression('a')} DESC, COALESCE(a.published_at, a.fetched_at) DESC`;
  const rows = db.prepare(select).all(...params) as DigestQueryArticleRow[];
  return rows.map(normalizeDigestArticleRow);
}

function filterEligibleArticles(
  windowArticles: DigestArticleRow[],
  explicitlyHiddenIds: ReadonlySet<string>,
): DigestArticleRow[] {
  return windowArticles.filter(
    (article) =>
      !article.cleared_at &&
      !article.thumbs_down &&
      !article.rejected &&
      (!article.hidden ||
        (Boolean(article.read) && !explicitlyHiddenIds.has(article.id))),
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
    external_url: article.external_url ?? null,
    comments_url: article.comments_url ?? null,
    title: article.title,
    author: article.author ?? null,
    summary: clipText(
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
      ({ raw: _raw, articleIds: _articleIds, ...entry }) => entry,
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
  source?: 'ai' | 'empty' | 'fallback';
  raw: WeeklyDigestRaw;
};

function hydrateSnapshotDigest(
  db: ReturnType<typeof getDb>,
  snapshot: StoredDigestSnapshot,
  aiEnabled: boolean,
  history: DigestHistoryEntry[],
  isHistorical: boolean,
): WeeklyDigestResult {
  const windowDays = normalizeWindowDays(snapshot.windowDays);
  const windowEnd =
    Number.isFinite(snapshot.generatedAt) && snapshot.generatedAt > 0
      ? snapshot.generatedAt
      : Date.now();
  const windowStart = windowEnd - windowDays * DAY_MS;

  let windowArticles: DigestArticleRow[];
  let allArticles: DigestArticleRow[];
  let explicitlyHiddenIds: ReadonlySet<string>;
  let preserveOrder = false;

  if (Array.isArray(snapshot.articleIds)) {
    preserveOrder = true;
    const uniqueIds: string[] = [];
    const seen = new Set<string>();
    for (const id of snapshot.articleIds) {
      const trimmed = typeof id === 'string' ? id.trim() : '';
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      uniqueIds.push(trimmed);
      if (uniqueIds.length >= 5000) break;
    }

    if (uniqueIds.length === 0) {
      windowArticles = [];
      allArticles = [];
      explicitlyHiddenIds = new Set();
    } else {
      const rows: DigestArticleRow[] = [];
      for (let offset = 0; offset < uniqueIds.length; offset += 500) {
        const chunk = uniqueIds.slice(offset, offset + 500);
        const placeholders = chunk.map(() => '?').join(', ');
        const chunkRows = (
          db
            .prepare(
              `${buildFeedArticleSelect()} WHERE a.id IN (${placeholders})`,
            )
            .all(...chunk) as DigestQueryArticleRow[]
        ).map(normalizeDigestArticleRow);
        rows.push(...chunkRows);
      }
      const orderIndex = new Map(uniqueIds.map((id, idx) => [id, idx]));
      allArticles = rows.sort(
        (a, b) =>
          (orderIndex.get(a.id) ?? Number.MAX_SAFE_INTEGER) -
          (orderIndex.get(b.id) ?? Number.MAX_SAFE_INTEGER),
      );
      windowArticles = allArticles;
      explicitlyHiddenIds = getWindowExplicitlyHiddenArticleIds(
        windowArticles,
        db,
      );
    }
  } else {
    windowArticles = queryWindowArticles(db, windowStart, windowEnd, {
      category: snapshot.category,
      feedId: snapshot.feedId,
    });
    explicitlyHiddenIds = getWindowExplicitlyHiddenArticleIds(
      windowArticles,
      db,
    );
    allArticles = filterEligibleArticles(windowArticles, explicitlyHiddenIds);
  }

  const { representatives, clusters } = deduplicateDigestArticles(allArticles, {
    preserveOrder,
  });
  const inclusionCounts = getInclusionCounts(
    windowArticles,
    allArticles,
    representatives.length,
    explicitlyHiddenIds,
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
  if (fromHistory?.raw) {
    return {
      signature: fromHistory.signature,
      generatedAt: fromHistory.generatedAt,
      windowDays: fromHistory.windowDays,
      category: fromHistory.category ?? null,
      feedId: fromHistory.feedId ?? null,
      articleIds: fromHistory.articleIds,
      source: fromHistory.source,
      raw: fromHistory.raw,
    };
  }

  const cacheRows = db
    .prepare(
      "SELECT value FROM app_settings WHERE key = 'weekly_digest_cache' OR key LIKE 'weekly_digest_cache:%' ORDER BY updated_at DESC",
    )
    .all() as Array<{ value: string }>;
  for (const row of cacheRows) {
    try {
      const parsed = JSON.parse(row.value) as DigestCachePayload;
      const normalizedRaw = normalizeStoredDigestRaw(parsed?.raw);
      if (parsed?.signature === signature && normalizedRaw) {
        return {
          signature: parsed.signature,
          generatedAt: parsed.generatedAt,
          windowDays: parsed.windowDays,
          category: parsed.category ?? null,
          feedId: parsed.feedId ?? null,
          articleIds: parsed.articleIds,
          source: parsed.source,
          raw: normalizedRaw,
        };
      }
    } catch {
      // Ignore malformed cache entries.
    }
  }

  return null;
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
    );
  }

  const scope: DigestScope = { category, feedId };
  const windowStart = now - windowDays * DAY_MS;
  const windowEnd = now;
  const windowArticles = queryWindowArticles(db, windowStart, windowEnd, scope);
  const explicitlyHiddenIds = getWindowExplicitlyHiddenArticleIds(
    windowArticles,
    db,
  );
  const allArticles = filterEligibleArticles(
    windowArticles,
    explicitlyHiddenIds,
  );
  const { representatives, clusters } = deduplicateDigestArticles(allArticles);
  const inclusionCounts = getInclusionCounts(
    windowArticles,
    allArticles,
    representatives.length,
    explicitlyHiddenIds,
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
  const aiState = getAiCacheState(db, {
    skipCredentialDecryption: isEmptyWindow,
  });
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
  const matchingCache = cacheEntry?.signature === signature ? cacheEntry : null;
  const cachedFallbackIsFresh = Boolean(
    matchingCache?.source === 'fallback' &&
    matchingCache.aiAttempted !== false &&
    (matchingCache.revision ?? 0) === aiState.revision &&
    (!matchingCache.aiConfigRevision ||
      matchingCache.aiConfigRevision === aiState.configRevision) &&
    now - matchingCache.generatedAt < FALLBACK_CACHE_RETRY_MS,
  );
  const cached = matchingCache
    ? isEmptyWindow || matchingCache.source === 'empty'
      ? matchingCache
      : aiState.enabled
        ? isPreservedAiCachePayload(matchingCache) || cachedFallbackIsFresh
          ? matchingCache
          : null
        : matchingCache.source === 'fallback'
          ? matchingCache
          : null
    : null;

  if (cached?.signature === signature) {
    const normalizedCachedRaw =
      normalizeStoredDigestRaw(cached.raw) ?? cached.raw;
    return buildDigestResult(
      normalizedCachedRaw,
      allArticles,
      windowStart,
      windowEnd,
      now,
      windowDays,
      true,
      cached.generatedAt,
      aiState.enabled,
      !isEmptyWindow && isPreservedAiCachePayload(cached),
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
  const flightKey = `${activeCacheKey}:${aiState.enabled ? `ai:rev-${startedConfigRevision}` : `heuristic:rev-${startedRevision}`}:${signature}`;
  const runGeneration = async (
    flightController: AbortController,
  ): Promise<WeeklyDigestResult> => {
    let digestClient: Awaited<ReturnType<typeof getConfiguredAiClient>> = null;
    if (
      !isEmptyWindow &&
      aiState.enabled &&
      getAiConfigRevision(db) === startedRevision &&
      getProviderCooldown(AI_PROCESS_JOB_TYPE, db, now) <= now
    ) {
      try {
        digestClient = await getConfiguredAiClient();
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
    const { raw, source } = await buildWeeklyDigestRaw(
      allArticles,
      now,
      windowDays,
      clusters,
      promptCandidate,
      digestClient,
      startedRevision,
      flightController.signal,
      aiState.enabled ? startedConfigRevision : undefined,
    );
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
        aiState.enabled,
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

    const persisted = db
      .transaction(() => {
        const configStillCurrent =
          getAiConfigRevision(db) === startedRevision &&
          (!aiState.enabled ||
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
          source === 'fallback' &&
          existingCache &&
          isPreservedAiCachePayload(existingCache) &&
          (existingCache.signature === signature || forceRefresh),
        );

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
            raw: persistedRaw,
            source,
            revision: startedRevision,
            aiAttempted: aiState.enabled,
            ...(aiState.enabled && source === 'fallback'
              ? { aiConfigRevision: startedConfigRevision }
              : {}),
          },
          { preserveExistingAi: forceRefresh },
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

/**
 * Hydrates cached briefings from SQLite `app_settings` for offline snapshot sync
 * without ever invoking AI synthesis or network calls.
 * Shares `hydrateSnapshotDigest` with historical issues so cached story IDs and
 * order are preserved across visibility changes and later arrivals.
 */
export function getCachedOfflineDigests(
  limit: number = DEFAULT_OFFLINE_LIMITS.digests,
  options?: { now?: number },
): OfflineDigest[] {
  const maxDigests = Math.max(0, Math.floor(limit));
  if (maxDigests === 0) return [];
  const now = options?.now ?? Date.now();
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
  const history = loadHistory(db);
  if (rows.length === 0 && history.length === 0) return [];

  const bySlot = new Map<
    string,
    {
      windowDays: number;
      category: string | null;
      feedId: string | null;
      cached: DigestCachePayload;
      updatedAt: number;
    }
  >();

  for (const row of rows) {
    const meta = parseOfflineCacheKeyMeta(row.key);
    if (!meta) continue;
    try {
      const parsed = JSON.parse(row.value) as DigestCachePayload;
      if (!parsed?.raw || typeof parsed.raw !== 'object') continue;
      if (parsed.source === 'empty') continue;
      const category = normalizeScopeValue(parsed.category) ?? meta.category;
      const feedId = normalizeScopeValue(parsed.feedId) ?? meta.feedId;
      const slotId = buildOfflineDigestRecordId(
        meta.windowDays,
        category,
        feedId,
      );
      const existing = bySlot.get(slotId);
      if (!existing) {
        bySlot.set(slotId, {
          windowDays: meta.windowDays,
          category,
          feedId,
          cached: parsed,
          updatedAt: row.updated_at,
        });
      } else if (
        !isPreservedAiCachePayload(existing.cached) &&
        isPreservedAiCachePayload(parsed)
      ) {
        bySlot.set(slotId, {
          windowDays: meta.windowDays,
          category,
          feedId,
          cached: parsed,
          updatedAt: row.updated_at,
        });
      }
    } catch {
      // Ignore malformed cache entries.
    }
  }

  if (bySlot.size === 0 && history.length === 0) return [];
  const orderedSlots = [...bySlot.entries()].sort(([, left], [, right]) => {
    const aiDiff =
      Number(isPreservedAiCachePayload(right.cached)) -
      Number(isPreservedAiCachePayload(left.cached));
    if (aiDiff !== 0) return aiDiff;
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

  const aiState = getAiCacheState(db, { skipCredentialDecryption: true });
  const digests: OfflineDigest[] = [];
  const seenSignatures = new Set<string>();

  for (const [
    slotId,
    { windowDays, category, feedId, cached },
  ] of orderedSlots) {
    if (digests.length >= maxDigests) break;
    if (!cached.signature) continue;
    const scope: DigestScope = { category, feedId };
    const windowStart = now - windowDays * DAY_MS;
    const windowEnd = now;
    const windowArticles = queryWindowArticles(
      db,
      windowStart,
      windowEnd,
      scope,
    );
    const explicitlyHiddenIds = getWindowExplicitlyHiddenArticleIds(
      windowArticles,
      db,
    );
    const eligibleArticles = filterEligibleArticles(
      windowArticles,
      explicitlyHiddenIds,
    );
    if (eligibleArticles.length === 0) continue;
    const { representatives, clusters } =
      deduplicateDigestArticles(eligibleArticles);
    const windowStartLabel = formatWindowLabel(windowStart);
    const windowEndLabel = formatWindowLabel(windowEnd);
    const promptCandidate = buildDigestPromptCandidate(
      representatives,
      clusters,
      windowStartLabel,
      windowEndLabel,
      now,
    );
    const currentSignature = hashArticles(
      promptCandidate.includedArticles,
      clusterLookup(clusters),
      windowDays,
      windowStartLabel,
      windowEndLabel,
      aiState.signature,
      scope,
      now,
    );
    if (cached.signature !== currentSignature) {
      continue;
    }
    const normalizedRaw = normalizeStoredDigestRaw(cached.raw) ?? cached.raw;
    const hydrated = hydrateSnapshotDigest(
      db,
      {
        signature: cached.signature,
        generatedAt: cached.generatedAt,
        windowDays,
        category,
        feedId,
        articleIds: cached.articleIds,
        source: cached.source,
        raw: normalizedRaw,
      },
      aiState.enabled,
      history,
      false,
    );
    if (hydrated.totalArticles === 0 || hydrated.synthesisStatus === 'empty') {
      continue;
    }
    if (cached.signature) {
      seenSignatures.add(cached.signature);
    }
    const projected = projectDigestResponse(hydrated);
    digests.push({
      id: slotId,
      generatedAt: projected.generatedAt,
      payload: JSON.parse(JSON.stringify(projected)) as OfflineJsonValue,
    });
  }

  for (const entry of history) {
    if (digests.length >= maxDigests) break;
    if (
      !entry?.raw ||
      !entry.signature ||
      seenSignatures.has(entry.signature)
    ) {
      continue;
    }
    const normalizedRaw = normalizeStoredDigestRaw(entry.raw);
    if (!normalizedRaw) continue;
    const hydrated = hydrateSnapshotDigest(
      db,
      {
        signature: entry.signature,
        generatedAt: entry.generatedAt,
        windowDays: normalizeWindowDays(entry.windowDays),
        category: normalizeScopeValue(entry.category),
        feedId: normalizeScopeValue(entry.feedId),
        articleIds: entry.articleIds,
        source: entry.source,
        raw: normalizedRaw,
      },
      aiState.enabled,
      history,
      true,
    );
    if (hydrated.totalArticles === 0 || hydrated.synthesisStatus === 'empty') {
      continue;
    }
    seenSignatures.add(entry.signature);
    const projected = projectDigestResponse(hydrated);
    digests.push({
      id: `briefing-snap-${encodeURIComponent(entry.signature)}`,
      generatedAt: projected.generatedAt,
      payload: JSON.parse(JSON.stringify(projected)) as OfflineJsonValue,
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
  const hasExplicitWindow =
    typeof requestedWindowDays === 'number' &&
    Number.isInteger(requestedWindowDays) &&
    requestedWindowDays >= CALM_BRIEFING_MIN_DAYS &&
    requestedWindowDays <= CALM_BRIEFING_MAX_DAYS;

  if (hasExplicitWindow) {
    const exact = loadCache(db, cacheKey(requestedWindowDays, scope));
    if (exact?.raw) caches.push(exact);
    if (caches.length === 0 && isScoped && !requestedCategory) {
      const unscopedFallback = loadCache(db, cacheKey(requestedWindowDays));
      if (unscopedFallback?.raw) caches.push(unscopedFallback);
    }
  } else if (isScoped) {
    const defaultScoped = loadCache(
      db,
      cacheKey(WEEKLY_DIGEST_WINDOW_DAYS, scope),
    );
    if (defaultScoped?.raw) caches.push(defaultScoped);
    const otherRows = db
      .prepare(
        "SELECT value FROM app_settings WHERE key LIKE 'weekly_digest_cache:%' ORDER BY updated_at DESC LIMIT 12",
      )
      .all() as Array<{ value: string }>;
    for (const row of otherRows) {
      try {
        const parsed = JSON.parse(row.value) as DigestCachePayload;
        if (
          parsed?.raw &&
          (parsed.category ?? null) === requestedCategory &&
          (parsed.feedId ?? null) === requestedFeedId &&
          !caches.some((item) => item.signature === parsed.signature)
        ) {
          caches.push(parsed);
        }
      } catch {
        // Ignore malformed cache entries.
      }
    }
    if (caches.length === 0 && !requestedCategory) {
      const unscopedPrimary = loadCache(db, WEEKLY_DIGEST_CACHE_KEY);
      if (unscopedPrimary?.raw) caches.push(unscopedPrimary);
    }
  } else {
    const primary = loadCache(db, WEEKLY_DIGEST_CACHE_KEY);
    if (primary?.raw) caches.push(primary);
    const otherRows = db
      .prepare(
        "SELECT value FROM app_settings WHERE key LIKE 'weekly_digest_cache:%' ORDER BY updated_at DESC LIMIT 8",
      )
      .all() as Array<{ value: string }>;
    for (const row of otherRows) {
      try {
        const parsed = JSON.parse(row.value) as DigestCachePayload;
        if (
          parsed?.raw &&
          !parsed.category &&
          !parsed.feedId &&
          !caches.some((item) => item.signature === parsed.signature)
        ) {
          caches.push(parsed);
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
             f.enabled AS feed_enabled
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
    (target.hidden && !target.read),
  );
  let resolvedTargetLastOpenTs: number | null | undefined = undefined;

  const resolveWindowInteractions = (
    windowArticles: DigestArticleRow[],
  ): {
    explicitlyHiddenIds: Set<string>;
    targetLastOpenTs: number | null;
  } => {
    const candidateIds: string[] = [];
    for (const article of windowArticles) {
      if (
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
        explicitlyHiddenIds: getExplicitlyHiddenArticleIds(candidateIds, db),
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
                 ), 0) AS is_auto
          FROM user_interactions ui
          WHERE ui.article_id IN (SELECT value FROM json_each(?))
            AND ui.interaction_type IN ('open', 'hide', 'unhide', 'restore', 'unreject', 'boost')
            AND COALESCE(json_extract(
              CASE WHEN json_valid(ui.metadata) THEN ui.metadata ELSE '{}' END,
              '$.undone_at'
            ), 0) = 0
        ),
        ranked AS (
          SELECT article_id,
                 interaction_type,
                 ROW_NUMBER() OVER (
                   PARTITION BY article_id
                   ORDER BY timestamp DESC, ui_rowid DESC
                 ) AS rn
          FROM active
          WHERE interaction_type IN ('hide', 'unhide', 'restore', 'unreject', 'boost')
            AND (interaction_type != 'hide' OR is_auto = 0)
        )
        SELECT 'hidden' AS kind, article_id AS id, NULL AS ts
        FROM ranked
        WHERE rn = 1 AND interaction_type = 'hide'
        UNION ALL
        SELECT 'open' AS kind, ? AS id, MAX(timestamp) AS ts
        FROM active
        WHERE article_id = ? AND interaction_type = 'open'
      `,
      )
      .all(JSON.stringify(queryIds), articleId, articleId) as Array<{
      kind: 'hidden' | 'open';
      id: string;
      ts: number | null;
    }>;

    const explicitlyHiddenIds = new Set<string>();
    let targetOpenTs: number | null = null;
    for (const row of rows) {
      if (row.kind === 'hidden' && candidateIdSet.has(row.id)) {
        explicitlyHiddenIds.add(row.id);
      } else if (row.kind === 'open') {
        targetOpenTs = row.ts ?? null;
      }
    }
    resolvedTargetLastOpenTs = targetOpenTs;
    return { explicitlyHiddenIds, targetLastOpenTs: targetOpenTs };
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
    const windowDays = normalizeWindowDays(cached.windowDays);
    const windowEnd = Number.isFinite(cached.generatedAt)
      ? cached.generatedAt
      : Date.now();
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
    const scopeSuffix =
      scopeWhereParts.length > 0 ? ` AND ${scopeWhereParts.join(' AND ')}` : '';
    const liveSelect = `${buildFeedArticleSelect()} WHERE f.enabled = 1 AND ${baseEligiblePredicate} AND COALESCE(a.published_at, a.fetched_at) >= ? AND COALESCE(a.published_at, a.fetched_at) <= ?${scopeSuffix} ORDER BY ${rankingOrderExpression('a')} DESC, COALESCE(a.published_at, a.fetched_at) DESC, a.id DESC`;
    const targetSelect = `${buildFeedArticleSelect()} WHERE f.enabled = 1 AND a.id = ? AND COALESCE(a.published_at, a.fetched_at) >= ? AND COALESCE(a.published_at, a.fetched_at) <= ?${scopeSuffix} LIMIT 1`;

    const liveWindowArticles = (
      db
        .prepare(liveSelect)
        .all(windowStart, windowEnd, ...scopeParams) as DigestQueryArticleRow[]
    ).map(normalizeDigestArticleRow);
    const { explicitlyHiddenIds, targetLastOpenTs } =
      resolveWindowInteractions(liveWindowArticles);

    const allArticles = filterEligibleArticles(
      liveWindowArticles,
      explicitlyHiddenIds,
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
