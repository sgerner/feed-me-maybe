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
import { isAiProcessingConfigured } from '#lib/server/ai/runtime.ts';
import { getDb } from '#lib/server/db/index.ts';
import {
  applyArticleContentUpgrade,
  crawlAndSaveArticleFullText,
  getTableColumnNames,
  hasArticleBodyOriginColumn,
  hasNonEmptyArticleBody,
  hasStoredFullArticleText,
  readReaderVisibleAiSummary,
  shouldExtractArticleFullText,
} from '#lib/server/feed/article-crawl.ts';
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
import { recordInteraction } from '#lib/server/interactions.ts';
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
    useProxy: Boolean(article.feed_use_proxy),
  });
  const origin = resolveArticleBodyOrigin({
    bodyOrigin: article.body_origin,
    summary: article.summary,
    content: article.content,
  });
  const eligibleBody = shouldExtractArticleFullText(article);
  const forceFullWithSelector = Boolean(
    settings.cssSelector && origin === 'full',
  );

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

  if (existingJobs.some((job) => job.status === 'processing')) {
    return { crawlStatus: 'pending', upgraded: false };
  }

  const queuedJob = existingJobs.find((job) => job.status === 'queued');

  if (queuedJob) {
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
        ...(forceFullWithSelector ? { force: true } : {}),
      });
      wakePoller();
      return { crawlStatus: 'pending', upgraded: false };
    }
  } else {
    const latestSettled = existingJobs.find(
      (job) => job.status === 'completed' || job.status === 'failed',
    );
    if (
      latestSettled &&
      doesCrawlPayloadMatchSettings(latestSettled.payload, settings)
    ) {
      if (latestSettled.status === 'completed') {
        return { crawlStatus: 'idle', upgraded: false };
      }
      if (hasBlockingArticleCrawlJob(articleId, settings, db, now)) {
        return {
          crawlStatus: eligibleBody ? 'failed' : 'idle',
          upgraded: false,
        };
      }
    }
    if (!article.feed_fetch_full_text || !eligibleBody) {
      return { crawlStatus: 'idle', upgraded: false };
    }
  }

  const outcome = await crawlAndSaveArticleFullText(articleId, {
    interactive: true,
    source: 'app_open',
    ...(forceFullWithSelector ? { force: true } : {}),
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
              ...(outcome.status !== 'skipped' && outcome.selectorMatched
                ? { selectorMatched: true }
                : {}),
            },
      ...(outcome.status === 'failed' ? { errorMessage: outcome.error } : {}),
    },
  );
  if (outcome.status === 'upgraded') {
    article.content = outcome.content;
    if (!article.image_url && outcome.imageUrl) {
      article.image_url = outcome.imageUrl;
    }
    refreshArticleUpgradeState(db, article, articleId);
    if (outcome.queuedWork) {
      wakePoller();
    }
  } else {
    wakePoller();
  }
  return {
    crawlStatus: outcome.status === 'failed' ? 'failed' : 'idle',
    upgraded: outcome.status === 'upgraded',
  };
}

function shouldSkipArchiveMirrorLookup(
  db: ReturnType<typeof getDb>,
  article: Record<string, unknown>,
  articleId: string,
): boolean {
  if (hasStoredFullArticleText(article)) {
    return true;
  }
  if (!hasNonEmptyArticleBody(article.content)) {
    return false;
  }

  const settings = normalizeCrawlSettings({
    cssSelector:
      typeof article.feed_css_selector === 'string'
        ? article.feed_css_selector
        : '',
    useProxy: Boolean(article.feed_use_proxy),
  });
  const settledArchiveJobs = db
    .prepare(
      `
        SELECT payload, result FROM jobs
        WHERE type = ?
          AND status = 'completed'
          AND CASE WHEN json_valid(payload) = 1
                   THEN json_extract(payload, '$.articleId') END = ?
        ORDER BY COALESCE(completed_at, created_at) DESC, rowid DESC
      `,
    )
    .all(ARTICLE_CRAWL_JOB_TYPE, articleId) as Array<{
    payload: string | null;
    result: string | null;
  }>;

  return settledArchiveJobs.some((job) => {
    if (!doesCrawlPayloadMatchSettings(job.payload, settings)) {
      return false;
    }
    const result = parseJobResultRecord(job.result);
    return result.source === 'archive';
  });
}

export const load: PageServerLoad = async ({
  params,
  locals,
  url,
  isDataRequest,
}) => {
  if (!locals.sessionId) {
    throw error(401, 'Unauthorized');
  }

  const db = getDb();
  const removeSelectorExpr = getTableColumnNames(db, 'feeds').has(
    'remove_selector',
  )
    ? 'f.remove_selector AS feed_remove_selector'
    : 'NULL AS feed_remove_selector';
  const article = db
    .prepare(
      `
    SELECT a.*, f.title as feed_title, f.url as feed_url, f.site_url as feed_site_url,
           f.category as feed_category,
           f.use_proxy as feed_use_proxy, f.open_mode as feed_open_mode,
           f.fetch_full_text as feed_fetch_full_text, f.css_selector as feed_css_selector,
           ${removeSelectorExpr}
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

  // Resolve stream-aware neighbors BEFORE recordInteraction mutates `read` or
  // `hidden` flags (e.g. marking an `/inbox` item read or `hide_on_open`).
  // Skip server neighbor SQL when an active client queue drives a `/__data.json` transition.
  const rawFrom = url.searchParams.get('from');
  const { neighbors, returnPath } =
    Boolean(isDataRequest) && url.searchParams.get('queued') === '1'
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

  let markedReadOnOpen = false;
  const wasOpenable =
    !article.hidden && !article.rejected && !article.thumbs_down;
  if (wasOpenable) {
    const wasUnread = !article.read;
    recordInteraction(params.id, 'open');
    markedReadOnOpen = wasUnread;
  }

  // Read state, scores, and explicit-hide flag after `open` so `read = 1` and
  // any `hide_on_open` state are already committed before extraction runs.
  const readerState = db
    .prepare(
      'SELECT read, read_at, saved, saved_at, hidden, hidden_at, thumbs_up, thumbs_down, rejected, rejected_at, cleared_at, boosted, heuristic_score, jev_score, combined_score, state_version, updated_at FROM articles WHERE id = ?',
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
  if (
    effectiveMode === 'archive' &&
    !shouldSkipArchiveMirrorLookup(db, article, params.id)
  ) {
    const targetUrl =
      String(article.external_url || '').trim() || String(article.url || '');
    const cssSelector =
      typeof article.feed_css_selector === 'string'
        ? article.feed_css_selector.trim() || undefined
        : undefined;
    const archived = await fetchArchivedArticle(
      targetUrl,
      String(article.title || 'Archived Article'),
      article.feed_use_proxy ? getConfiguredProxyBaseUrl() : undefined,
      ...(cssSelector ? [cssSelector] : []),
    );

    if (archived && archived.content && !isGarbageContent(archived.content)) {
      const sanitizedArchivedContent = sanitizeHtml(
        archived.content,
        archived.archiveUrl || targetUrl,
        targetUrl,
      );
      const existingLength = Math.max(
        stripHtmlText(article.content).length,
        stripHtmlText(article.summary).length,
      );
      const archivedLength = stripHtmlText(sanitizedArchivedContent).length;
      article.archive_url = archived.archiveUrl;
      article.image_url = archived.imageUrl || article.image_url;

      if (archivedLength >= existingLength || !existingLength) {
        article.title = archived.title || article.title;
        const upgradeOutcome = applyArticleContentUpgrade(params.id, {
          title: String(article.title || ''),
          content: sanitizedArchivedContent,
          imageUrl: archived.imageUrl,
          archiveUrl: archived.archiveUrl,
          source: 'archive',
          allowFootnoteIdRepair: true,
        });
        if (upgradeOutcome.status === 'upgraded') {
          upgradedReaderContent = true;
          article.content = upgradeOutcome.content;
          if (!article.image_url && upgradeOutcome.imageUrl) {
            article.image_url = upgradeOutcome.imageUrl;
          }
          refreshArticleUpgradeState(db, article, params.id);
          if (upgradeOutcome.queuedWork) {
            wakePoller();
          }
        } else {
          article.content = sanitizedArchivedContent;
          settleArticleCrawlJob(params.id, 'completed', {
            feedId: String(article.feed_id || ''),
            recordIfMissing: true,
            result: {
              upgraded: false,
              status: 'unchanged',
              source: 'archive',
            },
          });
        }
      } else {
        archiveFailed = true;
      }
    } else {
      archiveFailed = true;
    }
  }

  if (
    !upgradedReaderContent &&
    Boolean(article.hidden) &&
    (Boolean(article.read) || Boolean(article.saved)) &&
    !article.explicitly_hidden &&
    !hasPreferenceModelAutoHide(params.id, db) &&
    !article.rejected &&
    !article.thumbs_down &&
    isAiProcessingConfigured() &&
    hasArticleAnalysisText(
      typeof article.summary === 'string' ? article.summary : null,
      typeof article.content === 'string' ? article.content : null,
    ) &&
    isArticleEligibleForInteractiveAi(params.id, db)
  ) {
    const hasActiveCrawl = db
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
    if (!hasActiveCrawl) {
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

  return {
    article,
    effectiveMode,
    neighbors,
    returnPath,
    archiveFailed,
    markedReadOnOpen,
    crawlStatus,
  };
};
