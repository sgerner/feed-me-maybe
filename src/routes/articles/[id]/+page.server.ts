import {
  normalizeAudioPlaybackRate,
  normalizeAudioSkipSeconds,
} from '#lib/constants/audio-playback.ts';
import { error } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import type { ReaderCrawlStatus } from '#lib/client/reader-crawl.ts';
import type { ArticleOpenMode } from '#lib/constants/article-open-modes.ts';
import { validateStreamOrigin } from '#lib/reader-queue.ts';
import { normalizeBcp47Tag } from '#lib/utils/language.ts';
import {
  hasSuppressedAutoHide,
  isArticleEligibleForInteractiveAi,
} from '#lib/server/ai/eligibility.ts';
import { hasArticleAnalysisText } from '#lib/server/ai/prompts.ts';
import {
  computeTranslationContentHash,
  getCachedArticleTranslation,
  getPreferredReadingLanguage,
  resolveArticleTranslationSource,
} from '#lib/server/ai/translation.ts';
import * as aiRuntime from '#lib/server/ai/runtime.ts';
import { isAiProcessingConfigured } from '#lib/server/ai/runtime.ts';
import { getArticleTags, listUserTags } from '#lib/server/article-tags.ts';
import { getDb } from '#lib/server/db/index.ts';
import { listArticleHighlights } from '#lib/server/highlights.ts';
import {
  crawlAndSaveArticleFullText,
  findVerifiedArchiveCrawl,
  hasArticleArchiveColumns,
  hasArticleBodyOriginColumn,
  hasArticleFeedContentColumn,
  hasNonEmptyArticleBody,
  hasStoredFullArticleText,
  readReaderVisibleAiSummary,
  readSchemaTolerantFeedPublisherAuth,
  resolveArticlePublisherTargetUrl,
  shouldExtractArticleFullText,
  updateArticleArchiveSnapshot,
} from '#lib/server/feed/article-crawl.ts';
import { inspectStoredFeedSecrets } from '#lib/server/feed-auth.ts';
import { resolveArticleBodyOrigin } from '#lib/server/feed/body-origin.ts';
import {
  normalizeReadingTimeMinutes,
  readingTimeSelectExpression,
} from '#lib/server/reading-time.ts';
import {
  ARTICLE_CRAWL_JOB_TYPE,
  ARTICLE_CRAWL_TRANSIENT_COOLDOWN_MS,
  doesCrawlPayloadMatchSettings,
  enqueueAiProcess,
  enqueueArticleCrawl,
  hasBlockingArticleCrawlJob,
  normalizeCrawlSettings,
  resolveArticleCrawlTargetUrl,
  settleArticleCrawlJob,
} from '#lib/server/feed/job-queue.ts';
import {
  getArticleHideReason,
  hasExplicitHide,
  resolveAutoHideAttributionForArticles,
} from '#lib/server/preferences.ts';
import {
  applyArticleState,
  captureStateSnapshot,
  getServerStateWatermark,
  verifyClientStateAnchor,
} from '#lib/server/article-state.ts';
import { consumePostLoginReaderReturn } from '#lib/server/auth/session.ts';
import { getReadingCheckpoint } from '#lib/server/interactions.ts';
import { fetchArchivedArticle, isGarbageContent } from '#lib/server/archive.ts';
import { wakePoller } from '#lib/server/poller.ts';
import { getConfiguredProxyBaseUrl } from '#lib/server/proxy.ts';
import { resolveStreamNeighbors } from '#lib/server/reader-neighbors.ts';
import { resolveCanonicalStoryUrl } from '#lib/server/source-url.ts';
import {
  resolveArticleDiscussionUrl,
  safeFeedSiteUrl,
  type ReaderSiblingCoverage,
} from '#lib/utils/article-links.ts';
import {
  normalizeEnclosureKind,
  normalizeEnclosureType,
  parseEnclosureDuration,
  safeEnclosureHttpUrl,
} from '#lib/utils/enclosure.ts';
import { isSupportedChaptersMimeType } from '#lib/utils/podcast-chapters.ts';
import { isSupportedTranscriptMimeType } from '#lib/utils/podcast-transcript.ts';
import { sanitizeHtml } from '#lib/utils/format.ts';

function refreshArticleUpgradeState(
  db: ReturnType<typeof getDb>,
  article: Record<string, unknown>,
  articleId: string,
): void {
  if (hasArticleBodyOriginColumn(db)) {
    const refreshed = db
      .prepare('SELECT body_origin FROM articles WHERE id = ?')
      .get(articleId) as { body_origin: string } | undefined;
    if (refreshed) {
      article.body_origin = refreshed.body_origin;
    }
  }
  article.ai_summary = readReaderVisibleAiSummary(articleId, db);
}

type ReaderRenderMode = Exclude<ArticleOpenMode, 'tab'> | 'archive';

function isReaderRenderMode(value: unknown): value is ReaderRenderMode {
  return (
    value === 'app' ||
    value === 'iframe' ||
    value === 'proxy' ||
    value === 'archive'
  );
}

function resolveGlobalOpenMode(db: ReturnType<typeof getDb>): ReaderRenderMode {
  const globalRow = db
    .prepare("SELECT value FROM app_settings WHERE key = 'article_open_mode'")
    .get() as { value: string | null } | undefined;
  return isReaderRenderMode(globalRow?.value) ? globalRow.value : 'app';
}

function resolveExplicitOpenMode(
  requestedMode: string | null,
): ReaderRenderMode | null {
  if (isReaderRenderMode(requestedMode)) return requestedMode;
  if (requestedMode === 'tab') return 'app';
  return null;
}

interface ClientArticleRevision {
  id: string;
  title: string;
  summary: string;
  content: string;
  captured_at: number;
}

function normalizeClientArticleRevision(
  value: unknown,
): ClientArticleRevision | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  const row = value as Record<string, unknown>;
  if (
    typeof row.id !== 'string' ||
    !row.id ||
    typeof row.captured_at !== 'number' ||
    !Number.isFinite(row.captured_at)
  ) {
    return null;
  }
  return {
    id: row.id,
    title: typeof row.title === 'string' ? row.title : '',
    summary: typeof row.summary === 'string' ? row.summary : '',
    content: typeof row.content === 'string' ? row.content : '',
    captured_at: row.captured_at,
  };
}

function hasArticleColumn(
  db: ReturnType<typeof getDb>,
  columnName: string,
): boolean {
  const columns = db.prepare('PRAGMA table_info(articles)').all() as Array<{
    name: string;
  }>;
  return columns.some((column) => column.name === columnName);
}

function hasArticleRevisionsTable(db: ReturnType<typeof getDb>): boolean {
  return Boolean(
    db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'article_revisions'",
      )
      .get(),
  );
}

function buildClientArticlePayload(
  article: Record<string, unknown>,
  effectiveMode: ReaderRenderMode,
): Record<string, unknown> {
  const includeContent = effectiveMode === 'app' || effectiveMode === 'archive';
  const includeFeedContent =
    includeContent && article.body_origin === 'crawled';
  const includeArchiveContent = effectiveMode === 'archive';

  return {
    id: article.id,
    feed_id: article.feed_id,
    url: article.url,
    external_url: article.external_url,
    comments_url: article.comments_url,
    title: article.title,
    author: article.author,
    categories: article.categories,
    user_tags: Array.isArray(article.user_tags) ? article.user_tags : [],
    note: typeof article.note === 'string' ? article.note : '',
    note_updated_at:
      typeof article.note_updated_at === 'string' && article.note_updated_at
        ? article.note_updated_at
        : null,
    summary: article.summary,
    ...(includeContent ? { content: article.content } : {}),
    ...(includeFeedContent ? { feed_content: article.feed_content } : {}),
    ...(includeArchiveContent
      ? { archive_content: article.archive_content }
      : {}),
    archive_title: article.archive_title,
    archive_url: article.archive_url,
    has_archive_content: Boolean(article.has_archive_content),
    body_origin: article.body_origin,
    reading_time_minutes: normalizeReadingTimeMinutes(
      article.reading_time_minutes,
    ),
    image_url: article.image_url,
    enclosure_url:
      typeof article.enclosure_url === 'string' && article.enclosure_url
        ? article.enclosure_url
        : null,
    enclosure_type:
      typeof article.enclosure_type === 'string' && article.enclosure_type
        ? article.enclosure_type
        : null,
    enclosure_kind: normalizeEnclosureKind(article.enclosure_kind),
    enclosure_length:
      typeof article.enclosure_length === 'number' &&
      Number.isFinite(article.enclosure_length) &&
      article.enclosure_length > 0
        ? article.enclosure_length
        : null,
    enclosure_duration_seconds: parseEnclosureDuration(
      article.enclosure_duration_seconds,
    ),
    enclosure_chapters_url: (() => {
      const chaptersUrl = safeEnclosureHttpUrl(article.enclosure_chapters_url);
      const chaptersType = normalizeEnclosureType(
        article.enclosure_chapters_type,
      );
      return chaptersUrl && isSupportedChaptersMimeType(chaptersType)
        ? chaptersUrl
        : null;
    })(),
    enclosure_chapters_type: (() => {
      const chaptersUrl = safeEnclosureHttpUrl(article.enclosure_chapters_url);
      const chaptersType = normalizeEnclosureType(
        article.enclosure_chapters_type,
      );
      return chaptersUrl && isSupportedChaptersMimeType(chaptersType)
        ? chaptersType
        : null;
    })(),
    enclosure_transcript_url: (() => {
      const transcriptUrl = safeEnclosureHttpUrl(
        article.enclosure_transcript_url,
      );
      const transcriptType = normalizeEnclosureType(
        article.enclosure_transcript_type,
      );
      return transcriptUrl && isSupportedTranscriptMimeType(transcriptType)
        ? transcriptUrl
        : null;
    })(),
    enclosure_transcript_type: (() => {
      const transcriptUrl = safeEnclosureHttpUrl(
        article.enclosure_transcript_url,
      );
      const transcriptType = normalizeEnclosureType(
        article.enclosure_transcript_type,
      );
      return transcriptUrl && isSupportedTranscriptMimeType(transcriptType)
        ? transcriptType
        : null;
    })(),
    language:
      typeof article.language === 'string'
        ? normalizeBcp47Tag(article.language)
        : null,
    feed_title: article.feed_title,
    feed_url: article.feed_url,
    feed_site_url: article.feed_site_url,
    feed_category: article.feed_category,
    feed_language:
      typeof article.feed_language === 'string'
        ? normalizeBcp47Tag(article.feed_language)
        : null,
    feed_use_proxy: article.feed_use_proxy,
    feed_open_mode: article.feed_open_mode,
    feed_audio_playback_rate: normalizeAudioPlaybackRate(
      article.feed_audio_playback_rate,
    ),
    feed_audio_skip_intro_secs: normalizeAudioSkipSeconds(
      article.feed_audio_skip_intro_secs,
    ),
    feed_audio_skip_outro_secs: normalizeAudioSkipSeconds(
      article.feed_audio_skip_outro_secs,
    ),
    published_at: article.published_at,
    fetched_at: article.fetched_at,
    snoozed_until:
      typeof article.snoozed_until === 'number' &&
      Number.isFinite(article.snoozed_until)
        ? article.snoozed_until
        : null,
    content_updated_at:
      typeof article.content_updated_at === 'number' &&
      Number.isFinite(article.content_updated_at)
        ? article.content_updated_at
        : null,
    revision_count:
      typeof article.revision_count === 'number' &&
      Number.isFinite(article.revision_count) &&
      article.revision_count > 0
        ? Math.trunc(article.revision_count)
        : 0,
    ...(includeContent
      ? {
          latest_revision: normalizeClientArticleRevision(
            article.latest_revision,
          ),
        }
      : {}),
    read: article.read,
    read_at: article.read_at,
    ai_summary: article.ai_summary,
    thumbs_up: article.thumbs_up,
    boosted: article.boosted,
    thumbs_down: article.thumbs_down,
    saved: article.saved,
    hidden: article.hidden,
    hide_reason: article.hide_reason,
    explicitly_hidden: article.explicitly_hidden,
    rejected: article.rejected,
    ...(article.matched_features
      ? { matched_features: article.matched_features }
      : {}),
  };
}

export const _buildClientArticlePayload = buildClientArticlePayload;

const MAX_READER_SIBLING_COVERAGE = 10;
// Bound work for heavily syndicated stories.
const MAX_READER_SIBLING_CANDIDATES = 500;

interface RawSiblingCoverageRow {
  id: string;
  feed_id: string;
  feed_title: string | null;
  url: string;
  external_url: string | null;
  title: string | null;
  read: number | boolean | null;
  published_at: number | null;
  fetched_at: number | null;
  comments_url: string | null;
}

function buildReaderSiblingCoverageSql(): string {
  return `
    SELECT a.id,
           a.feed_id,
           a.url,
           a.external_url,
           a.title,
           a.read,
           a.published_at,
           a.fetched_at,
           a.comments_url,
           f.title AS feed_title
    FROM articles a
    JOIN feeds f ON f.id = a.feed_id
    WHERE a.story_key = ?
      AND a.id != ?
      AND a.feed_id != ?
      AND COALESCE(a.hidden, 0) = 0
      AND COALESCE(a.rejected, 0) = 0
      AND COALESCE(a.thumbs_down, 0) = 0
      AND a.cleared_at IS NULL
      AND COALESCE(a.snoozed_until, 0) <= ?
      AND COALESCE(f.enabled, 0) = 1
      AND COALESCE(f.hide_globally, 0) = 0
      AND COALESCE(f.snoozed_until, 0) <= ?
    ORDER BY COALESCE(a.published_at, a.fetched_at, 0) DESC, a.id DESC
    LIMIT ${MAX_READER_SIBLING_CANDIDATES}
  `;
}

export const _buildReaderSiblingCoverageSql = buildReaderSiblingCoverageSql;

function queryReaderSiblingCoverage(
  db: ReturnType<typeof getDb>,
  article: {
    id?: unknown;
    feed_id?: unknown;
    url?: unknown;
    external_url?: unknown;
  },
  limit = MAX_READER_SIBLING_COVERAGE,
): ReaderSiblingCoverage[] {
  const currentId = typeof article.id === 'string' ? article.id : '';
  const currentFeedId =
    typeof article.feed_id === 'string' ? article.feed_id : '';
  if (!currentId || !currentFeedId || limit <= 0) return [];

  const targetRef = {
    url: typeof article.url === 'string' ? article.url : '',
    external_url:
      typeof article.external_url === 'string' ? article.external_url : '',
  };
  const targetCanonicalUrl = resolveCanonicalStoryUrl(targetRef);
  if (!targetCanonicalUrl) return [];

  const now = Date.now();
  const candidates = db
    .prepare(buildReaderSiblingCoverageSql())
    .all(
      'url:' + targetCanonicalUrl,
      currentId,
      currentFeedId,
      now,
      now,
    ) as RawSiblingCoverageRow[];

  const seenFeeds = new Set<string>();
  const siblings: ReaderSiblingCoverage[] = [];

  for (const row of candidates) {
    if (seenFeeds.has(row.feed_id)) continue;
    seenFeeds.add(row.feed_id);
    const discussionUrl = resolveArticleDiscussionUrl({
      url: row.url,
      external_url: row.external_url,
      comments_url: row.comments_url,
    });
    siblings.push({
      id: row.id,
      feed_id: row.feed_id,
      feed_title: typeof row.feed_title === 'string' ? row.feed_title : '',
      title: typeof row.title === 'string' ? row.title : '',
      read: Boolean(row.read),
      published_at:
        typeof row.published_at === 'number' &&
        Number.isFinite(row.published_at)
          ? row.published_at
          : null,
      comments_url: discussionUrl || null,
    });
    if (siblings.length >= limit) break;
  }

  return siblings;
}

export const _queryReaderSiblingCoverage = queryReaderSiblingCoverage;

function parseJobResultRecord(
  raw: string | null | undefined,
): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

async function resolveAppModeCrawl(
  db: ReturnType<typeof getDb>,
  article: Record<string, unknown>,
  articleId: string,
  now = Date.now(),
): Promise<{ crawlStatus: ReaderCrawlStatus; upgraded: boolean }> {
  if (article.saved && hasStoredFullArticleText(article)) {
    return { crawlStatus: 'idle', upgraded: false };
  }

  const settings = normalizeCrawlSettings({
    cssSelector:
      typeof article.feed_css_selector === 'string'
        ? article.feed_css_selector
        : '',
    removeSelector:
      typeof article.feed_remove_selector === 'string'
        ? article.feed_remove_selector
        : '',
    urlRewriteRules:
      typeof article.feed_url_rewrite_rules === 'string'
        ? article.feed_url_rewrite_rules
        : '',
    useProxy: Boolean(article.feed_use_proxy),
    authUsername:
      typeof article.feed_auth_username === 'string'
        ? article.feed_auth_username
        : null,
    authPassword:
      typeof article.feed_auth_password === 'string'
        ? article.feed_auth_password
        : null,
    cookieHeader:
      typeof article.feed_cookie_header === 'string'
        ? article.feed_cookie_header
        : null,
    customHeaders:
      typeof article.feed_custom_headers === 'string'
        ? article.feed_custom_headers
        : null,
    pollSuspendedReason:
      typeof article.feed_poll_suspended_reason === 'string'
        ? article.feed_poll_suspended_reason
        : null,
  });
  const articleUrl = resolveArticleCrawlTargetUrl(article);
  let cachedOrigin: ReturnType<typeof resolveArticleBodyOrigin> | undefined;
  const getOrigin = (): ReturnType<typeof resolveArticleBodyOrigin> => {
    if (cachedOrigin === undefined) {
      cachedOrigin = resolveArticleBodyOrigin({
        bodyOrigin: article.body_origin,
        summary: article.summary,
        content: article.content,
      });
    }
    return cachedOrigin;
  };
  const isForceFullWithSelector = (): boolean =>
    (Boolean(settings.cssSelector) || Boolean(settings.removeSelector)) &&
    getOrigin() === 'full';

  const existingJobs = db
    .prepare(
      `
        SELECT status, payload, result, attempts, scheduled_at FROM jobs
        WHERE type = ?
          AND CASE WHEN json_valid(payload) = 1
                   THEN json_extract(payload, '$.articleId') END = ?
        ORDER BY COALESCE(completed_at, created_at) DESC, rowid DESC
      `,
    )
    .all(ARTICLE_CRAWL_JOB_TYPE, articleId) as Array<{
    status: string;
    payload: string | null;
    result: string | null;
    attempts: number | null;
    scheduled_at: number | null;
  }>;

  const processingJob = existingJobs.find((job) => job.status === 'processing');
  const queuedJob = existingJobs.find((job) => job.status === 'queued');

  let forceReextract = false;
  let forceOverwriteReextract = false;
  let inheritForceOverwrite = false;
  let inheritForce = false;
  if (processingJob) {
    const processingPayload = parseJobResultRecord(processingJob.payload);
    const settingsMatch = doesCrawlPayloadMatchSettings(
      processingJob.payload,
      settings,
      articleUrl,
    );
    inheritForce =
      processingPayload.force === true || processingPayload.force === 1;
    inheritForceOverwrite =
      processingPayload.forceOverwrite === true ||
      processingPayload.forceOverwrite === 1;
    if (
      Boolean(settings.authFingerprint) &&
      !settingsMatch &&
      getOrigin() === 'crawled'
    ) {
      forceReextract = true;
    } else if (
      !inheritForce &&
      !inheritForceOverwrite &&
      !shouldExtractArticleFullText(article)
    ) {
      return { crawlStatus: 'idle', upgraded: false };
    }
  } else if (queuedJob) {
    const queuedPayload = parseJobResultRecord(queuedJob.payload);
    const queuedResult = parseJobResultRecord(queuedJob.result);
    const retryAt =
      typeof queuedResult.retryAt === 'number' &&
      Number.isFinite(queuedResult.retryAt)
        ? queuedResult.retryAt
        : 0;
    const settingsMatch = doesCrawlPayloadMatchSettings(
      queuedJob.payload,
      settings,
      articleUrl,
    );
    const deferForBackoff =
      settingsMatch &&
      (retryAt > now ||
        (Number(queuedJob.attempts || 0) > 0 &&
          queuedJob.scheduled_at != null &&
          Number(queuedJob.scheduled_at) > now));

    if (deferForBackoff) {
      enqueueArticleCrawl(articleId, {
        feedId: String(article.feed_id || ''),
        interactive: true,
        now,
        ...(isForceFullWithSelector() ? { force: true } : {}),
      });
      wakePoller();
      return { crawlStatus: 'pending', upgraded: false };
    }
    if (queuedPayload.force === true || queuedPayload.force === 1) {
      forceReextract = true;
    }
    if (
      (queuedPayload.forceOverwrite === true ||
        queuedPayload.forceOverwrite === 1) &&
      !article.saved
    ) {
      forceOverwriteReextract = true;
    }
    if (!settingsMatch && getOrigin() === 'crawled') {
      if (
        Boolean(settings.authFingerprint) ||
        Boolean(settings.cssSelector) ||
        Boolean(settings.removeSelector)
      ) {
        forceReextract = true;
      }
      if (!article.saved) {
        forceOverwriteReextract = true;
      }
    }
  } else {
    const latestSettled = existingJobs.find(
      (job) => job.status === 'completed' || job.status === 'failed',
    );
    const latestMatchesSettings = Boolean(
      latestSettled &&
      doesCrawlPayloadMatchSettings(
        latestSettled.payload,
        settings,
        articleUrl,
      ),
    );
    if (latestSettled && latestMatchesSettings) {
      if (latestSettled.status === 'completed') {
        return { crawlStatus: 'idle', upgraded: false };
      }
      if (
        hasBlockingArticleCrawlJob(articleId, settings, db, now, articleUrl)
      ) {
        return {
          crawlStatus: shouldExtractArticleFullText(article)
            ? 'failed'
            : 'idle',
          upgraded: false,
        };
      }
    }
    const needsAuthenticatedReextract =
      Boolean(settings.authFingerprint) &&
      !(latestSettled?.status === 'completed' && latestMatchesSettings) &&
      (getOrigin() === 'crawled' ||
        Boolean(latestSettled && !latestMatchesSettings));
    const needsSettledSettingsReextract = Boolean(
      latestSettled &&
      !latestMatchesSettings &&
      getOrigin() === 'crawled' &&
      !article.saved &&
      (article.feed_fetch_full_text ||
        settings.cssSelector ||
        settings.removeSelector ||
        settings.urlRewriteRules),
    );
    if (needsSettledSettingsReextract) {
      forceOverwriteReextract = true;
      if (
        Boolean(settings.cssSelector) ||
        Boolean(settings.removeSelector) ||
        needsAuthenticatedReextract
      ) {
        forceReextract = true;
      }
    } else if (needsAuthenticatedReextract) {
      forceReextract = true;
    } else if (
      !article.feed_fetch_full_text ||
      !shouldExtractArticleFullText(article)
    ) {
      return { crawlStatus: 'idle', upgraded: false };
    }
  }

  const outcome = await crawlAndSaveArticleFullText(articleId, {
    interactive: true,
    source: 'app_open',
    ...(inheritForce || isForceFullWithSelector() || forceReextract
      ? { force: true }
      : {}),
    ...(inheritForceOverwrite || forceOverwriteReextract
      ? { forceOverwrite: true }
      : {}),
    now,
  });
  const failedRetryable =
    outcome.status === 'failed' && outcome.retryable === true;
  settleArticleCrawlJob(
    articleId,
    outcome.status === 'failed' ? 'failed' : 'completed',
    {
      feedId: String(article.feed_id || ''),
      recordIfMissing: true,
      now,
      result:
        outcome.status === 'failed'
          ? {
              upgraded: false,
              status: 'failed',
              source: 'app_open',
              retryable: failedRetryable,
              permanent: !failedRetryable,
              ...(failedRetryable
                ? {
                    cooldownUntil: Math.max(
                      now + ARTICLE_CRAWL_TRANSIENT_COOLDOWN_MS,
                      outcome.retryAt ?? 0,
                    ),
                  }
                : {}),
              ...(outcome.retryAt !== undefined
                ? { retryAt: outcome.retryAt }
                : {}),
              ...(outcome.httpStatus !== undefined
                ? { httpStatus: outcome.httpStatus }
                : {}),
              ...(outcome.ssrfBlocked ? { ssrfBlocked: true } : {}),
            }
          : {
              upgraded: outcome.upgraded,
              status: outcome.status,
              source: 'app_open',
              ...('selectorMatched' in outcome && outcome.selectorMatched
                ? { selectorMatched: true }
                : {}),
            },
      ...(outcome.status === 'failed' ? { errorMessage: outcome.error } : {}),
    },
  );
  if (outcome.status === 'upgraded') {
    if (
      article.body_origin !== 'crawled' &&
      !hasNonEmptyArticleBody(article.feed_content) &&
      hasNonEmptyArticleBody(article.content)
    ) {
      article.feed_content = article.content;
    }
    article.content = outcome.content;
    article.body_origin = 'crawled';
    if (!article.image_url && outcome.imageUrl) {
      article.image_url = outcome.imageUrl;
    }
    refreshArticleUpgradeState(db, article, articleId);
    if (outcome.queuedWork) {
      wakePoller();
    }
  }
  return {
    crawlStatus: outcome.status === 'failed' ? 'failed' : 'idle',
    upgraded: outcome.status === 'upgraded',
  };
}

const RECENT_READER_LOAD_TTL_MS = 6 * 60 * 60 * 1000;
const MAX_RECENT_READER_LOADS = 2_000;
const recentReaderLoads = new Map<string, number>();

function recordRecentReaderLoad(key: string, nowMs: number): void {
  for (const [entryKey, loadedAt] of recentReaderLoads) {
    if (nowMs - loadedAt > RECENT_READER_LOAD_TTL_MS) {
      recentReaderLoads.delete(entryKey);
    }
  }
  recentReaderLoads.delete(key);
  recentReaderLoads.set(key, nowMs);
  while (recentReaderLoads.size > MAX_RECENT_READER_LOADS) {
    const oldestKey = recentReaderLoads.keys().next().value;
    if (oldestKey === undefined) break;
    recentReaderLoads.delete(oldestKey);
  }
}

function resolveSameOriginRefererPathname(
  request: Request | undefined,
  currentOrigin: string,
): string | null {
  const rawReferer = request?.headers?.get?.('referer');
  if (!rawReferer) return null;
  try {
    const parsed = new URL(rawReferer);
    if (parsed.origin !== currentOrigin) return null;
    return parsed.pathname;
  } catch {
    return null;
  }
}

export const load: PageServerLoad = async ({
  params,
  locals,
  url,
  isDataRequest,
  request,
}) => {
  if (!locals.sessionId) {
    throw error(401, 'Unauthorized');
  }

  const db = getDb();
  const explicitMode = resolveExplicitOpenMode(url.searchParams.get('mode'));
  const globalMode = explicitMode ?? resolveGlobalOpenMode(db);
  const hasBodyOrigin = hasArticleBodyOriginColumn(db);
  const hasFeedContent = hasArticleFeedContentColumn(db);
  const hasArchiveColumns = hasArticleArchiveColumns(db);
  const hasContentUpdatedAt = hasArticleColumn(db, 'content_updated_at');
  const hasRevisionCount = hasArticleColumn(db, 'revision_count');
  const hasEnclosureChaptersUrl = hasArticleColumn(
    db,
    'enclosure_chapters_url',
  );
  const hasEnclosureChaptersType = hasArticleColumn(
    db,
    'enclosure_chapters_type',
  );
  const hasEnclosureTranscriptUrl = hasArticleColumn(
    db,
    'enclosure_transcript_url',
  );
  const hasEnclosureTranscriptType = hasArticleColumn(
    db,
    'enclosure_transcript_type',
  );
  const hasNote = hasArticleColumn(db, 'note');
  const hasNoteUpdatedAt = hasArticleColumn(db, 'note_updated_at');
  const hasRevisionsTable = hasArticleRevisionsTable(db);

  const effectiveModeSql = explicitMode
    ? `'${explicitMode}'`
    : `CASE WHEN f.open_mode IN ('app', 'iframe', 'proxy', 'archive') THEN f.open_mode WHEN f.open_mode = 'tab' THEN 'app' ELSE '${globalMode}' END`;
  const contentExpr =
    explicitMode === 'app' || explicitMode === 'archive'
      ? 'a.content'
      : explicitMode === 'iframe' || explicitMode === 'proxy'
        ? 'NULL AS content'
        : `CASE WHEN (${effectiveModeSql}) IN ('app', 'archive') THEN a.content ELSE NULL END AS content`;
  const feedContentExpr =
    !hasFeedContent || !hasBodyOrigin
      ? 'NULL AS feed_content'
      : explicitMode === 'app' || explicitMode === 'archive'
        ? "CASE WHEN a.body_origin = 'crawled' THEN a.feed_content ELSE NULL END AS feed_content"
        : explicitMode === 'iframe' || explicitMode === 'proxy'
          ? 'NULL AS feed_content'
          : `CASE WHEN (${effectiveModeSql}) IN ('app', 'archive') AND a.body_origin = 'crawled' THEN a.feed_content ELSE NULL END AS feed_content`;
  const archiveContentExpr = !hasArchiveColumns
    ? 'NULL AS archive_content'
    : explicitMode === 'archive'
      ? 'a.archive_content'
      : explicitMode !== null
        ? 'NULL AS archive_content'
        : `CASE WHEN (${effectiveModeSql}) = 'archive' THEN a.archive_content ELSE NULL END AS archive_content`;
  const hasArchiveContentExpr = hasArchiveColumns
    ? "CASE WHEN length(trim(COALESCE(a.archive_content, ''))) > 0 THEN 1 ELSE 0 END AS has_archive_content"
    : '0 AS has_archive_content';
  const archiveMetaExpr = hasArchiveColumns
    ? 'a.archive_title, a.archive_url'
    : "'' AS archive_title, '' AS archive_url";
  const bodyOriginExpr = hasBodyOrigin ? 'a.body_origin' : "'' AS body_origin";
  const contentUpdatedAtExpr = hasContentUpdatedAt
    ? 'a.content_updated_at'
    : 'NULL AS content_updated_at';
  const revisionCountExpr = hasRevisionCount
    ? 'COALESCE(a.revision_count, 0) AS revision_count'
    : '0 AS revision_count';
  const enclosureChaptersUrlExpr = hasEnclosureChaptersUrl
    ? 'a.enclosure_chapters_url'
    : 'NULL AS enclosure_chapters_url';
  const enclosureChaptersTypeExpr = hasEnclosureChaptersType
    ? 'a.enclosure_chapters_type'
    : 'NULL AS enclosure_chapters_type';
  const enclosureTranscriptUrlExpr = hasEnclosureTranscriptUrl
    ? 'a.enclosure_transcript_url'
    : 'NULL AS enclosure_transcript_url';
  const enclosureTranscriptTypeExpr = hasEnclosureTranscriptType
    ? 'a.enclosure_transcript_type'
    : 'NULL AS enclosure_transcript_type';
  const noteExpr = hasNote ? "COALESCE(a.note, '') AS note" : "'' AS note";
  const noteUpdatedAtExpr = hasNoteUpdatedAt
    ? 'a.note_updated_at'
    : 'NULL AS note_updated_at';
  const readingTimeExpr = readingTimeSelectExpression(db, 'a');

  const article = db
    .prepare(
      `
    SELECT a.id, a.feed_id, a.url, a.title, a.author, a.summary,
           ${contentExpr},
           ${feedContentExpr},
           ${archiveContentExpr},
           ${hasArchiveContentExpr},
           ${archiveMetaExpr},
           ${bodyOriginExpr},
           ${contentUpdatedAtExpr},
           ${revisionCountExpr},
           ${noteExpr},
           ${noteUpdatedAtExpr},
           ${readingTimeExpr},
           a.image_url, a.enclosure_url, a.enclosure_type, a.enclosure_kind,
           a.enclosure_length, a.enclosure_duration_seconds,
           ${enclosureChaptersUrlExpr}, ${enclosureChaptersTypeExpr},
           ${enclosureTranscriptUrlExpr}, ${enclosureTranscriptTypeExpr},
           a.external_url, a.comments_url, a.language, a.categories,
           a.published_at, a.fetched_at, a.read, a.read_at, a.saved,
           a.hidden, a.cleared_at, a.snoozed_until, a.thumbs_up, a.boosted, a.thumbs_down,
           a.rejected, a.state_version, a.created_at,
           f.title as feed_title, f.url as feed_url, f.site_url as feed_site_url,
           f.category as feed_category, f.language as feed_language,
           f.use_proxy as feed_use_proxy, f.open_mode as feed_open_mode,
           f.audio_playback_rate as feed_audio_playback_rate,
           f.audio_skip_intro_secs as feed_audio_skip_intro_secs,
           f.audio_skip_outro_secs as feed_audio_skip_outro_secs,
           f.fetch_full_text as feed_fetch_full_text, f.css_selector as feed_css_selector,
           f.remove_selector as feed_remove_selector,
           f.url_rewrite_rules as feed_url_rewrite_rules,
           f.auth_username as feed_auth_username,
           f.auth_password as feed_auth_password,
           f.cookie_header as feed_cookie_header,
           f.custom_headers as feed_custom_headers,
           f.poll_suspended_reason as feed_poll_suspended_reason
    FROM articles a
    JOIN feeds f ON f.id = a.feed_id
    WHERE a.id = ?
  `,
    )
    .get(params.id) as Record<string, unknown> | undefined;

  if (!article) {
    throw error(404, 'Article not found');
  }

  const effectiveMode: ReaderRenderMode =
    explicitMode ??
    (isReaderRenderMode(article.feed_open_mode)
      ? article.feed_open_mode
      : article.feed_open_mode === 'tab'
        ? 'app'
        : globalMode);

  article.feed_site_url = safeFeedSiteUrl(article.feed_site_url);
  article.ai_summary = readReaderVisibleAiSummary(params.id, db);
  const includeContent = effectiveMode === 'app' || effectiveMode === 'archive';
  article.latest_revision =
    includeContent &&
    hasRevisionsTable &&
    typeof article.revision_count === 'number' &&
    article.revision_count > 0
      ? (db
          .prepare(
            `SELECT id, title, summary, content, captured_at
             FROM article_revisions
             WHERE article_id = ?
             ORDER BY captured_at DESC, rowid DESC
             LIMIT 1`,
          )
          .get(params.id) ?? null)
      : null;

  const rawFrom = url.searchParams.get('from');
  const skipServerNeighbors =
    Boolean(isDataRequest) && url.searchParams.get('queued') === '1';

  // Resolve stream-aware neighbors BEFORE applyArticleState mutates `read` or
  // `hidden` flags (e.g. marking an `/inbox` item read or `hide_on_open`).
  // Client-side SvelteKit data transitions with a valid `sessionStorage` queue
  // pass `queued=1` so the server skips redundant neighbor SQL; full SSR/reload
  // loads (`isDataRequest === false`) always compute fallback neighbors.
  const { neighbors, returnPath } = skipServerNeighbors
    ? {
        neighbors: { previous: null, next: null },
        returnPath: validateStreamOrigin(rawFrom) ?? '/',
      }
    : resolveStreamNeighbors(
        db,
        {
          id: String(article.id),
          feed_id: String(article.feed_id),
          published_at: (article.published_at as number | null) ?? null,
          fetched_at: (article.fetched_at as number | null) ?? null,
        },
        rawFrom,
      );

  const nowMs = Date.now();
  const readerLoadKey = `${locals.sessionId}:${params.id}:${Number(article.created_at ?? 0)}`;
  const loadedAt = recentReaderLoads.get(readerLoadKey);
  const wasLoadedInSession =
    loadedAt !== undefined && nowMs - loadedAt <= RECENT_READER_LOAD_TTL_MS;
  const refererPathname = resolveSameOriginRefererPathname(request, url.origin);
  const consumedPostLoginGate = consumePostLoginReaderReturn(
    locals.sessionId,
    params.id,
    nowMs,
  );
  const isSameArticleDataRefresh =
    Boolean(isDataRequest) &&
    (refererPathname !== null
      ? refererPathname === url.pathname || refererPathname === '/login'
      : wasLoadedInSession && Number(article.state_version ?? 0) > 0);
  const shouldSkipPassiveOpen =
    url.searchParams.get('skipOpen') === '1' ||
    consumedPostLoginGate ||
    isSameArticleDataRefresh;
  recordRecentReaderLoad(readerLoadKey, nowMs);

  const wasOpenable =
    !article.saved &&
    !shouldSkipPassiveOpen &&
    !article.read &&
    !article.hidden &&
    !article.rejected &&
    !article.thumbs_down &&
    !article.cleared_at;
  const clientAnchor =
    request?.headers?.get('x-offline-state-anchor') ??
    url?.searchParams?.get('stateAnchor') ??
    url?.searchParams?.get('anchor');
  const stateAnchorPresent = verifyClientStateAnchor(clientAnchor, db);
  const preOpenSnapshot = captureStateSnapshot(db);
  const previousServerStateAt = getServerStateWatermark();
  let markedReadOnOpen = false;
  if (wasOpenable) {
    applyArticleState({ articleIds: [params.id], action: 'open' });
    markedReadOnOpen = true;
  }
  const postOpenSnapshot = markedReadOnOpen
    ? captureStateSnapshot(db)
    : preOpenSnapshot;
  const serverStateAt = markedReadOnOpen
    ? getServerStateWatermark()
    : previousServerStateAt;

  // Read state and explicit-hide flag after `open` so `read = 1` and
  // any `hide_on_open` state are already committed before extraction runs.
  const readerState = db
    .prepare(
      'SELECT read, read_at, saved, hidden, snoozed_until, thumbs_up, thumbs_down, rejected, cleared_at, state_version, boosted FROM articles WHERE id = ?',
    )
    .get(params.id);
  if (readerState) Object.assign(article, readerState);
  article.explicitly_hidden = hasExplicitHide(params.id);
  article.hide_reason = getArticleHideReason(params.id);
  if (article.hide_reason === 'preference_model') {
    const matchedFeatures = resolveAutoHideAttributionForArticles(db, [
      params.id,
    ]).get(params.id);
    if (matchedFeatures && matchedFeatures.length > 0) {
      article.matched_features = matchedFeatures;
    }
  }

  let crawlStatus: ReaderCrawlStatus = 'idle';
  let upgradedReaderContent = false;
  if (effectiveMode === 'app') {
    const crawlResult = await resolveAppModeCrawl(db, article, params.id);
    crawlStatus = crawlResult.crawlStatus;
    upgradedReaderContent = crawlResult.upgraded;
  }

  let archiveFailed = false;
  if (effectiveMode === 'archive') {
    const hasStoredArchive = hasNonEmptyArticleBody(article.archive_content);
    const verifiedLegacyArchive =
      !hasStoredArchive && hasNonEmptyArticleBody(article.content)
        ? findVerifiedArchiveCrawl(params.id, db)
        : null;
    if (verifiedLegacyArchive?.archiveUrl && !article.archive_url) {
      article.archive_url = verifiedLegacyArchive.archiveUrl;
    }
    const shouldSkipArchiveFetch =
      hasStoredArchive || Boolean(verifiedLegacyArchive);

    if (!shouldSkipArchiveFetch) {
      const resolvedTarget = resolveArticlePublisherTargetUrl({
        url: String(article.url || ''),
        external_url:
          typeof article.external_url === 'string'
            ? article.external_url
            : null,
        feed_url_rewrite_rules:
          typeof article.feed_url_rewrite_rules === 'string'
            ? article.feed_url_rewrite_rules
            : null,
      });
      if (!resolvedTarget.ok) {
        archiveFailed = true;
      } else {
        const targetUrl = resolvedTarget.url;
        const feedSecrets = inspectStoredFeedSecrets({
          auth_password:
            typeof article.feed_auth_password === 'string'
              ? article.feed_auth_password
              : null,
          cookie_header:
            typeof article.feed_cookie_header === 'string'
              ? article.feed_cookie_header
              : null,
          custom_headers:
            typeof article.feed_custom_headers === 'string'
              ? article.feed_custom_headers
              : null,
        });
        const auth =
          !feedSecrets.hasUnreadableSecret && article.feed_id
            ? readSchemaTolerantFeedPublisherAuth(
                db,
                String(article.feed_id),
                targetUrl,
              )
            : undefined;

        if (feedSecrets.hasUnreadableSecret || auth?.unreadableError) {
          archiveFailed = true;
        } else {
          const cssSelector =
            typeof article.feed_css_selector === 'string'
              ? article.feed_css_selector.trim() || undefined
              : undefined;
          const removeSelector =
            typeof article.feed_remove_selector === 'string'
              ? article.feed_remove_selector.trim() || undefined
              : undefined;
          const proxySuspendedWithCredentials = Boolean(
            auth?.hasSensitiveHeaders &&
            !auth.options?.authorization &&
            !auth.options?.cookie,
          );
          const proxyBaseUrl =
            article.feed_use_proxy && !proxySuspendedWithCredentials
              ? getConfiguredProxyBaseUrl()
              : undefined;
          const requestOptions = auth?.options
            ? {
                ...auth.options,
                ...(removeSelector ? { removeSelector } : {}),
              }
            : removeSelector
              ? { removeSelector }
              : undefined;

          const archived = requestOptions
            ? await fetchArchivedArticle(
                targetUrl,
                String(article.title || 'Archived Article'),
                proxyBaseUrl,
                cssSelector,
                requestOptions,
              )
            : cssSelector
              ? await fetchArchivedArticle(
                  targetUrl,
                  String(article.title || 'Archived Article'),
                  proxyBaseUrl,
                  cssSelector,
                )
              : await fetchArchivedArticle(
                  targetUrl,
                  String(article.title || 'Archived Article'),
                  proxyBaseUrl,
                );

          if (
            archived &&
            archived.content &&
            !isGarbageContent(archived.content)
          ) {
            const sanitizedArchivedContent = sanitizeHtml(
              archived.content,
              archived.archiveUrl || targetUrl,
              targetUrl,
            );
            if (hasNonEmptyArticleBody(sanitizedArchivedContent)) {
              const nextArchiveTitle =
                archived.title?.trim() || String(article.title || '');
              const nextArchiveUrl = archived.archiveUrl?.trim() || '';
              const savedArchive = updateArticleArchiveSnapshot(
                params.id,
                {
                  content: sanitizedArchivedContent,
                  title: nextArchiveTitle,
                  archiveUrl: nextArchiveUrl,
                  imageUrl: archived.imageUrl,
                },
                db,
              );
              if (savedArchive) {
                article.archive_content = sanitizedArchivedContent;
                article.archive_title = nextArchiveTitle;
                article.archive_url = nextArchiveUrl;
                article.has_archive_content = true;
                if (!article.image_url && archived.imageUrl) {
                  article.image_url = archived.imageUrl;
                }
              } else {
                archiveFailed = true;
              }
            } else {
              archiveFailed = true;
            }
          } else {
            archiveFailed = true;
          }
        }
      }
    }
  }

  if (
    !upgradedReaderContent &&
    (Boolean(article.read) || Boolean(article.saved)) &&
    (!article.hidden ||
      (!article.explicitly_hidden &&
        (Boolean(article.saved) || !hasSuppressedAutoHide(params.id, db)))) &&
    !article.cleared_at &&
    !article.rejected &&
    !article.thumbs_down &&
    isAiProcessingConfigured()
  ) {
    const summaryText =
      typeof article.summary === 'string' ? article.summary : null;
    let contentForAnalysis =
      typeof article.content === 'string' ? article.content : null;
    if (
      !hasArticleAnalysisText(summaryText, contentForAnalysis) &&
      effectiveMode !== 'app' &&
      effectiveMode !== 'archive'
    ) {
      const contentRow = db
        .prepare('SELECT content FROM articles WHERE id = ?')
        .get(params.id) as { content: string | null } | undefined;
      contentForAnalysis =
        typeof contentRow?.content === 'string' ? contentRow.content : null;
    }
    if (
      hasArticleAnalysisText(summaryText, contentForAnalysis) &&
      isArticleEligibleForInteractiveAi(params.id, db)
    ) {
      const settledReadyMeta = db
        .prepare(
          `SELECT 1 FROM article_ai_metadata
           WHERE article_id = ?
             AND analysis_status = 'ready'
             AND processed_at IS NOT NULL
           LIMIT 1`,
        )
        .get(params.id);
      const hasActiveCrawl = settledReadyMeta
        ? true
        : db
            .prepare(
              `
                SELECT 1 FROM jobs
                WHERE type = ?
                  AND status IN ('queued', 'processing')
                  AND CASE WHEN json_valid(payload) = 1
                           THEN json_extract(payload, '$.articleId') END = ?
                LIMIT 1
              `,
            )
            .get(ARTICLE_CRAWL_JOB_TYPE, params.id);
      if (!settledReadyMeta && !hasActiveCrawl) {
        db.prepare(
          `
            UPDATE article_ai_metadata
            SET analysis_status = 'pending',
                analysis_error = '',
                processed_at = NULL
            WHERE article_id = ?
              AND analysis_status IN ('failed', 'skipped')
          `,
        ).run(params.id);
        if (
          enqueueAiProcess(params.id, {
            feedId: String(article.feed_id || ''),
            interactive: true,
          })
        ) {
          wakePoller();
        }
        article.ai_summary = readReaderVisibleAiSummary(params.id, db);
      }
    }
  }

  const readingCheckpoint = getReadingCheckpoint(params.id, db);
  const highlights = listArticleHighlights(params.id, db);
  const siblingCoverage = queryReaderSiblingCoverage(db, article);
  article.user_tags = getArticleTags(params.id, db);
  const allTags = listUserTags(db).map((item) => item.tag);
  const canSummarize =
    'isManualAiConfigured' in aiRuntime &&
    typeof aiRuntime.isManualAiConfigured === 'function'
      ? aiRuntime.isManualAiConfigured(db)
      : isAiProcessingConfigured(db);
  const preferredReadingLanguage = getPreferredReadingLanguage(db);
  const translationSource = resolveArticleTranslationSource({
    title: typeof article.title === 'string' ? article.title : null,
    content: typeof article.content === 'string' ? article.content : null,
    summary: typeof article.summary === 'string' ? article.summary : null,
  });
  const cachedTranslation =
    includeContent && (translationSource.bodyHtml || translationSource.title)
      ? getCachedArticleTranslation(
          params.id,
          preferredReadingLanguage,
          computeTranslationContentHash(
            translationSource.title,
            translationSource.bodyHtml,
          ),
          db,
        )
      : null;

  return {
    article: buildClientArticlePayload(article, effectiveMode),
    allTags,
    effectiveMode,
    neighbors,
    siblingCoverage,
    returnPath,
    archiveFailed,
    markedReadOnOpen,
    crawlStatus,
    canSummarize,
    preferredReadingLanguage,
    cachedTranslation,
    previousServerStateAt,
    serverStateAt,
    previousServerRevision: preOpenSnapshot.revision,
    serverRevision: postOpenSnapshot.revision,
    stateLineageId: postOpenSnapshot.stateLineageId,
    previousStateHistoryAnchor: preOpenSnapshot.historyAnchor,
    stateHistoryAnchor: postOpenSnapshot.historyAnchor,
    ...(stateAnchorPresent !== undefined ? { stateAnchorPresent } : {}),
    readingCheckpoint,
    highlights,
  };
};
