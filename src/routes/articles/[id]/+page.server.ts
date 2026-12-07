import { error } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import type { ReaderCrawlStatus } from '#lib/client/reader-crawl.ts';
import type { ArticleOpenMode } from '#lib/constants/article-open-modes.ts';
import { validateStreamOrigin } from '#lib/reader-queue.ts';
import {
  hasPreferenceModelAutoHide,
  isArticleEligibleForInteractiveAi,
} from '#lib/server/ai/eligibility.ts';
import { hasArticleAnalysisText } from '#lib/server/ai/prompts.ts';
import * as aiRuntime from '#lib/server/ai/runtime.ts';
import { isAiProcessingConfigured } from '#lib/server/ai/runtime.ts';
import { getDb } from '#lib/server/db/index.ts';
import {
  applyArticleContentUpgrade,
  crawlAndSaveArticleFullText,
  findVerifiedArchiveCrawl,
  hasArticleBodyOriginColumn,
  hasNonEmptyArticleBody,
  isLikelyTruncatedOrPaywalledArticleBody,
  readReaderVisibleAiSummary,
  readSchemaTolerantFeedPublisherAuth,
  shouldExtractArticleFullText,
} from '#lib/server/feed/article-crawl.ts';
import { inspectStoredFeedSecrets } from '#lib/server/feed-auth.ts';
import { MIN_EXTRACTED_ARTICLE_TEXT_LENGTH } from '#lib/constants/article-extraction.ts';
import { resolveArticleBodyOrigin } from '#lib/server/feed/body-origin.ts';
import {
  ARTICLE_CRAWL_JOB_TYPE,
  ARTICLE_CRAWL_TRANSIENT_COOLDOWN_MS,
  doesCrawlPayloadMatchSettings,
  enqueueAiProcess,
  enqueueArticleCrawl,
  hasBlockingArticleCrawlJob,
  normalizeCrawlSettings,
  settleArticleCrawlJob,
} from '#lib/server/feed/job-queue.ts';
import { stripHtml } from '#lib/server/normalization.ts';
import {
  getArticleHideReason,
  hasExplicitHide,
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
import { safeFeedSiteUrl } from '#lib/utils/article-links.ts';
import { sanitizeHtml } from '#lib/utils/format.ts';

function stripHtmlText(value: unknown): string {
  return typeof value === 'string' ? stripHtml(value) : '';
}

function refreshArticleUpgradeState(
  db: ReturnType<typeof getDb>,
  article: Record<string, unknown>,
  articleId: string,
): void {
  const bodyOriginSelect = hasArticleBodyOriginColumn(db)
    ? ', a.body_origin'
    : '';
  const refreshed = db
    .prepare(
      `
        SELECT a.heuristic_score, a.jev_score, a.combined_score, a.updated_at${bodyOriginSelect}
        FROM articles a
        WHERE a.id = ?
      `,
    )
    .get(articleId) as Record<string, unknown> | undefined;
  if (refreshed) {
    Object.assign(article, refreshed);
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

function resolveEffectiveOpenMode(
  db: ReturnType<typeof getDb>,
  requestedMode: string | null,
  feedOpenMode: unknown,
): ReaderRenderMode {
  if (isReaderRenderMode(requestedMode)) return requestedMode;
  if (requestedMode === 'tab') return 'app';
  if (isReaderRenderMode(feedOpenMode)) return feedOpenMode;
  if (feedOpenMode === 'tab') return 'app';
  const globalRow = db
    .prepare("SELECT value FROM app_settings WHERE key = 'article_open_mode'")
    .get() as { value: string | null } | undefined;
  return isReaderRenderMode(globalRow?.value) ? globalRow.value : 'app';
}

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
  if (article.saved && hasNonEmptyArticleBody(article.content)) {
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
    pollSuspendedReason:
      typeof article.feed_poll_suspended_reason === 'string'
        ? article.feed_poll_suspended_reason
        : null,
  });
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
      if (Boolean(settings.authFingerprint) || Boolean(settings.cssSelector)) {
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
      doesCrawlPayloadMatchSettings(latestSettled.payload, settings),
    );
    if (latestSettled && latestMatchesSettings) {
      if (latestSettled.status === 'completed') {
        return { crawlStatus: 'idle', upgraded: false };
      }
      if (hasBlockingArticleCrawlJob(articleId, settings, db, now)) {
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
        settings.removeSelector),
    );
    if (needsSettledSettingsReextract) {
      forceOverwriteReextract = true;
      if (Boolean(settings.cssSelector) || needsAuthenticatedReextract) {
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
  const article = db
    .prepare(
      `
    SELECT a.*, f.title as feed_title, f.url as feed_url, f.site_url as feed_site_url,
           f.category as feed_category,
           f.use_proxy as feed_use_proxy, f.open_mode as feed_open_mode,
           f.fetch_full_text as feed_fetch_full_text, f.css_selector as feed_css_selector,
           f.remove_selector as feed_remove_selector,
           f.auth_username as feed_auth_username,
           f.auth_password as feed_auth_password,
           f.cookie_header as feed_cookie_header,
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

  article.feed_site_url = safeFeedSiteUrl(article.feed_site_url);
  article.ai_summary = readReaderVisibleAiSummary(params.id, db);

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

  // Read state, scores, and explicit-hide flag after `open` so `read = 1` and
  // any `hide_on_open` state are already committed before extraction runs.
  const readerState = db
    .prepare(
      'SELECT read, read_at, saved, saved_at, hidden, hidden_at, thumbs_up, thumbs_down, rejected, rejected_at, cleared_at, heuristic_score, jev_score, combined_score, state_version, updated_at, boosted FROM articles WHERE id = ?',
    )
    .get(params.id);
  if (readerState) Object.assign(article, readerState);
  article.explicitly_hidden = hasExplicitHide(params.id);
  article.hide_reason = getArticleHideReason(params.id);

  const effectiveMode = resolveEffectiveOpenMode(
    db,
    url.searchParams.get('mode'),
    article.feed_open_mode,
  );
  let crawlStatus: ReaderCrawlStatus = 'idle';
  let upgradedReaderContent = false;
  if (effectiveMode === 'app') {
    const crawlResult = await resolveAppModeCrawl(db, article, params.id);
    crawlStatus = crawlResult.crawlStatus;
    upgradedReaderContent = crawlResult.upgraded;
  }

  let archiveFailed = false;
  if (effectiveMode === 'archive') {
    const verifiedArchive = hasNonEmptyArticleBody(article.content)
      ? findVerifiedArchiveCrawl(params.id, db)
      : null;
    if (verifiedArchive?.archiveUrl) {
      article.archive_url = verifiedArchive.archiveUrl;
    }

    const shouldSkipArchiveFetch = Boolean(verifiedArchive);

    if (!shouldSkipArchiveFetch) {
      const targetUrl =
        String(article.external_url || '').trim() || String(article.url || '');
      const feedSecrets = inspectStoredFeedSecrets({
        auth_password:
          typeof article.feed_auth_password === 'string'
            ? article.feed_auth_password
            : null,
        cookie_header:
          typeof article.feed_cookie_header === 'string'
            ? article.feed_cookie_header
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
          const summaryLength = stripHtmlText(article.summary).length;
          const storedContentValid = hasNonEmptyArticleBody(article.content);
          const storedContentPaywalled =
            !storedContentValid ||
            isLikelyTruncatedOrPaywalledArticleBody(
              article.content,
              article.summary,
            );
          const existingLength = storedContentValid
            ? Math.max(stripHtmlText(article.content).length, summaryLength)
            : summaryLength;
          const archivedLength = stripHtmlText(sanitizedArchivedContent).length;
          const replacesPaywalledBody =
            storedContentPaywalled &&
            archivedLength >= MIN_EXTRACTED_ARTICLE_TEXT_LENGTH &&
            archivedLength > summaryLength &&
            !isLikelyTruncatedOrPaywalledArticleBody(
              sanitizedArchivedContent,
              article.summary,
            );
          const allowSelectorArchiveReplacement = Boolean(
            !article.saved &&
            (cssSelector || removeSelector) &&
            archivedLength > summaryLength &&
            archivedLength > 0,
          );

          if (
            archivedLength >= existingLength ||
            !existingLength ||
            replacesPaywalledBody ||
            allowSelectorArchiveReplacement
          ) {
            article.title = archived.title || article.title;
            const upgradeOutcome = applyArticleContentUpgrade(params.id, {
              title: String(article.title || ''),
              content: sanitizedArchivedContent,
              imageUrl: archived.imageUrl,
              archiveUrl: archived.archiveUrl,
              source: 'archive',
              allowFootnoteIdRepair: true,
              ...(allowSelectorArchiveReplacement ? { force: true } : {}),
            });
            if (upgradeOutcome.status === 'upgraded') {
              upgradedReaderContent = true;
              article.content = upgradeOutcome.content;
              article.body_origin = 'crawled';
              article.archive_url = archived.archiveUrl;
              article.image_url = archived.imageUrl || article.image_url;
              if (!article.image_url && upgradeOutcome.imageUrl) {
                article.image_url = upgradeOutcome.imageUrl;
              }
              refreshArticleUpgradeState(db, article, params.id);
              if (upgradeOutcome.queuedWork) {
                wakePoller();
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

  delete article.feed_auth_username;
  delete article.feed_auth_password;
  delete article.feed_cookie_header;
  delete article.feed_poll_suspended_reason;

  if (
    !upgradedReaderContent &&
    (Boolean(article.read) || Boolean(article.saved)) &&
    (!article.hidden ||
      (!article.explicitly_hidden &&
        (Boolean(article.saved) ||
          !hasPreferenceModelAutoHide(params.id, db)))) &&
    !article.cleared_at &&
    !article.rejected &&
    !article.thumbs_down &&
    isAiProcessingConfigured() &&
    hasArticleAnalysisText(
      typeof article.summary === 'string' ? article.summary : null,
      typeof article.content === 'string' ? article.content : null,
    ) &&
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

  const readingCheckpoint = article.saved
    ? getReadingCheckpoint(params.id, db)
    : null;
  const canSummarize =
    'isManualAiConfigured' in aiRuntime &&
    typeof aiRuntime.isManualAiConfigured === 'function'
      ? aiRuntime.isManualAiConfigured(db)
      : isAiProcessingConfigured(db);

  return {
    article,
    effectiveMode,
    neighbors,
    returnPath,
    archiveFailed,
    markedReadOnOpen,
    crawlStatus,
    canSummarize,
    previousServerStateAt,
    serverStateAt,
    previousServerRevision: preOpenSnapshot.revision,
    serverRevision: postOpenSnapshot.revision,
    stateLineageId: postOpenSnapshot.stateLineageId,
    previousStateHistoryAnchor: preOpenSnapshot.historyAnchor,
    stateHistoryAnchor: postOpenSnapshot.historyAnchor,
    ...(stateAnchorPresent !== undefined ? { stateAnchorPresent } : {}),
    readingCheckpoint,
  };
};
