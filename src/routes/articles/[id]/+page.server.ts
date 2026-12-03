import { error } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import {
  isArticleOpenMode,
  type ArticleOpenMode,
} from '#lib/constants/article-open-modes.ts';
import { isArticleEligibleForInteractiveAi } from '#lib/server/ai/eligibility.ts';
import {
  areArticlePromptInputsEquivalent,
  hasArticleAnalysisText,
} from '#lib/server/ai/prompts.ts';
import { isAiProcessingConfigured } from '#lib/server/ai/runtime.ts';
import { getDb } from '#lib/server/db/index.ts';
import {
  crawlAndSaveArticleFullText,
  updateArticleExtractedContent,
} from '#lib/server/feed/article-crawl.ts';
import { shouldCrawlArticleBody } from '#lib/server/feed/body-origin.ts';
import {
  ARTICLE_CRAWL_JOB_TYPE,
  enqueueAiProcess,
  normalizeCrawlSettings,
  settleArticleCrawlJob,
  shouldExtractArticleCrawlInAppMode,
} from '#lib/server/feed/job-queue.ts';
import { recordAppError } from '#lib/server/logging.ts';
import {
  hasExplicitHide,
  updateHeuristicScore,
} from '#lib/server/preferences.ts';
import { refreshCombinedScore } from '#lib/server/scoring.ts';
import { recordInteraction } from '#lib/server/interactions.ts';
import { fetchArchivedArticle, isGarbageContent } from '#lib/server/archive.ts';
import { wakePoller } from '#lib/server/poller.ts';
import { getConfiguredProxyBaseUrl } from '#lib/server/proxy.ts';
import { resolveStreamNeighbors } from '#lib/server/reader-neighbors.ts';
import { restoresUserContentIds, stripHtmlToText } from '#lib/utils/format.ts';

function resolveEffectiveOpenMode(
  db: ReturnType<typeof getDb>,
  requestedMode: string | null,
  feedOpenMode: unknown,
): ArticleOpenMode | 'archive' {
  if (requestedMode === 'archive') return 'archive';
  if (isArticleOpenMode(requestedMode)) return requestedMode;
  if (isArticleOpenMode(feedOpenMode)) return feedOpenMode;
  const globalRow = db
    .prepare("SELECT value FROM app_settings WHERE key = 'article_open_mode'")
    .get() as { value: string | null } | undefined;
  return isArticleOpenMode(globalRow?.value) ? globalRow.value : 'app';
}

function shouldExtractImmediatelyInAppMode(
  db: ReturnType<typeof getDb>,
  article: Record<string, unknown>,
  articleId: string,
  now = Date.now(),
): boolean {
  if (article.saved && stripHtmlToText(article.content).length > 0) {
    return false;
  }

  const settings = normalizeCrawlSettings({
    cssSelector: article.feed_css_selector as string | null,
    useProxy: article.feed_use_proxy as number | null,
  });

  const existingJobs = db
    .prepare(
      `
        SELECT status, payload, completed_at, created_at, result, attempts, scheduled_at FROM jobs
        WHERE type = ?
          AND CASE WHEN json_valid(payload) = 1
                   THEN json_extract(payload, '$.articleId') END = ?
        ORDER BY created_at DESC
      `,
    )
    .all(ARTICLE_CRAWL_JOB_TYPE, articleId) as Array<{
    status: string;
    payload: string | null;
    completed_at: number | null;
    created_at: number | null;
    result: string | null;
    attempts: number | null;
    scheduled_at: number | null;
  }>;

  const jobDecision = shouldExtractArticleCrawlInAppMode(
    existingJobs,
    settings,
    now,
  );
  if (jobDecision === 'skip') {
    return false;
  }
  if (jobDecision === 'extract_queued') {
    return true;
  }

  if (!article.feed_fetch_full_text) {
    return false;
  }

  return shouldCrawlArticleBody({
    bodyOrigin: article.body_origin as string | null,
    content: article.content as string | null,
    summary: article.summary as string | null,
    cssSelector: settings.cssSelector,
  });
}

function resolveReaderCrawlState(
  db: ReturnType<typeof getDb>,
  articleId: string,
  article: Record<string, unknown>,
): {
  crawlStatus: 'idle' | 'pending' | 'failed';
  crawlError: string;
} {
  if (article.body_origin === 'crawled') {
    return { crawlStatus: 'idle', crawlError: '' };
  }

  const jobs = db
    .prepare(
      `
        SELECT status, error_message
        FROM jobs
        WHERE type = ?
          AND CASE WHEN json_valid(payload) = 1
                   THEN json_extract(payload, '$.articleId') END = ?
        ORDER BY CASE status
          WHEN 'processing' THEN 0
          WHEN 'queued' THEN 1
          WHEN 'failed' THEN 2
          ELSE 3
        END,
        COALESCE(completed_at, created_at) DESC,
        id DESC
      `,
    )
    .all(ARTICLE_CRAWL_JOB_TYPE, articleId) as Array<{
    status: string;
    error_message: string | null;
  }>;

  if (
    jobs.some((job) => job.status === 'processing' || job.status === 'queued')
  ) {
    return { crawlStatus: 'pending', crawlError: '' };
  }

  const latestFailed = jobs.find((job) => job.status === 'failed');
  if (latestFailed) {
    return {
      crawlStatus: 'failed',
      crawlError: latestFailed.error_message || '',
    };
  }

  return { crawlStatus: 'idle', crawlError: '' };
}

export const load: PageServerLoad = async ({ params, locals, url }) => {
  if (!locals.sessionId) {
    throw error(401, 'Unauthorized');
  }

  const db = getDb();
  const article = db
    .prepare(
      `
    SELECT a.*, f.title as feed_title, f.url as feed_url, f.site_url as feed_site_url,
           f.use_proxy as feed_use_proxy, f.open_mode as feed_open_mode,
           f.fetch_full_text as feed_fetch_full_text, f.css_selector as feed_css_selector,
           am.summary as ai_summary
    FROM articles a
    JOIN feeds f ON f.id = a.feed_id
    LEFT JOIN article_ai_metadata am ON am.article_id = a.id AND am.analysis_status = 'ready'
    WHERE a.id = ?
  `,
    )
    .get(params.id) as Record<string, unknown> | undefined;

  if (!article) {
    throw error(404, 'Article not found');
  }

  article.feed_site_url = safeFeedSiteUrl(article.feed_site_url);

  const effectiveMode = resolveEffectiveOpenMode(
    db,
    url.searchParams.get('mode'),
    article.feed_open_mode,
  );
  const shouldExtractInApp =
    effectiveMode === 'app' &&
    shouldExtractImmediatelyInAppMode(db, article, params.id);

  // Resolve stream-aware neighbors BEFORE recordInteraction mutates `read` or
  // `hidden` flags (e.g. marking an `/inbox` item read or `hide_on_open`).
  const { neighbors, returnPath } = resolveStreamNeighbors(
    db,
    {
      id: String(article.id),
      feed_id: String(article.feed_id),
      published_at: (article.published_at as number | null) ?? null,
      fetched_at: (article.fetched_at as number | null) ?? null,
    },
    url.searchParams.get('from'),
  );

  const wasOpenable =
    !article.hidden && !article.rejected && !article.thumbs_down;
  if (wasOpenable) {
    recordInteraction(params.id, 'open');
  }

  // Read state and explicit-hide flag after `open` so hidden, state_version,
  // and read flags reflect any hide-on-open / open updates immediately.
  const readerState = db
    .prepare(
      'SELECT read, read_at, saved, saved_at, hidden, hidden_at, thumbs_up, thumbs_down, rejected, rejected_at, state_version, updated_at FROM articles WHERE id = ?',
    )
    .get(params.id);
  if (readerState) Object.assign(article, readerState);
  article.explicitly_hidden = hasExplicitHide(params.id);

  let upgradedInApp = false;
  if (shouldExtractInApp) {
    const crawlNow = Date.now();
    const forceSelectorCrawl = Boolean(
      String(article.feed_css_selector || '').trim(),
    );
    const outcome = await crawlAndSaveArticleFullText(params.id, {
      interactive: true,
      force: forceSelectorCrawl,
      now: crawlNow,
    });
    if (outcome.status === 'failed') {
      recordAppError({
        source: 'articles.reader.crawl',
        error: outcome.cause ?? new Error(outcome.error),
        details: {
          articleId: params.id,
          feedId: String(article.feed_id || ''),
          retryable: Boolean(outcome.retryable),
          ...(outcome.httpStatus !== undefined
            ? { httpStatus: outcome.httpStatus }
            : {}),
        },
        path: url.pathname,
        method: 'GET',
      });
    }
    settleArticleCrawlJob(
      params.id,
      outcome.status === 'failed' ? 'failed' : 'completed',
      {
        feedId: String(article.feed_id || ''),
        recordIfMissing: true,
        cssSelector: String(article.feed_css_selector || ''),
        useProxy: Boolean(article.feed_use_proxy),
        now: crawlNow,
        result: {
          upgraded: outcome.upgraded,
          status: outcome.status,
          source: 'app_open',
        },
        ...(outcome.status === 'failed'
          ? {
              errorMessage: outcome.error,
              httpStatus: outcome.httpStatus,
              retryable: outcome.retryable,
              explicitPermanent: outcome.explicitPermanent,
              ssrfBlocked: outcome.ssrfBlocked,
              retryAt: outcome.retryAt,
            }
          : {}),
      },
    );
    if (outcome.status === 'upgraded') {
      upgradedInApp = true;
      article.content = outcome.content;
      article.body_origin = 'crawled';
      if (!article.image_url && outcome.imageUrl) {
        article.image_url = outcome.imageUrl;
      }
      const postExtractRow = db
        .prepare(
          `SELECT a.heuristic_score, a.jev_score, a.combined_score, a.updated_at,
                  am.summary AS ai_summary
           FROM articles a
           LEFT JOIN article_ai_metadata am ON am.article_id = a.id AND am.analysis_status = 'ready'
           WHERE a.id = ?`,
        )
        .get(params.id);
      if (postExtractRow) Object.assign(article, postExtractRow);
    }
    wakePoller();
  }

  if (
    !upgradedInApp &&
    effectiveMode === 'app' &&
    wasOpenable &&
    Boolean(article.hidden) &&
    isAiProcessingConfigured() &&
    hasArticleAnalysisText(
      (article.summary as string | null) ?? null,
      (article.content as string | null) ?? null,
    ) &&
    isArticleEligibleForInteractiveAi(params.id, db)
  ) {
    const hasActiveCrawl = db
      .prepare(
        `SELECT 1 FROM jobs
         WHERE type = ?
           AND status IN ('queued', 'processing')
           AND CASE WHEN json_valid(payload) = 1
                    THEN json_extract(payload, '$.articleId') END = ?
         LIMIT 1`,
      )
      .get(ARTICLE_CRAWL_JOB_TYPE, params.id);
    if (!hasActiveCrawl) {
      db.prepare(
        `UPDATE article_ai_metadata
         SET analysis_status = 'pending',
             analysis_error = '',
             processed_at = NULL
         WHERE article_id = ?
           AND analysis_status IN ('failed', 'skipped')`,
      ).run(params.id);
      if (
        enqueueAiProcess(params.id, {
          feedId: String(article.feed_id || ''),
          interactive: true,
        })
      ) {
        wakePoller();
      }
    }
  }

  let archiveFailed = false;
  if (url.searchParams.get('mode') === 'archive') {
    const archived = await fetchArchivedArticle(
      String(article.external_url || '').trim() || String(article.url || ''),
      String(article.title || 'Archived Article'),
      article.feed_use_proxy ? getConfiguredProxyBaseUrl() : undefined,
    );

    if (archived && archived.content && !isGarbageContent(archived.content)) {
      const existingLength = Math.max(
        stripHtmlToText(article.content).length,
        stripHtmlToText(article.summary).length,
      );
      const archivedLength = stripHtmlToText(archived.content).length;
      article.archive_url = archived.archiveUrl;
      article.image_url = archived.imageUrl || article.image_url;

      if (archivedLength >= existingLength || !existingLength) {
        const previousTitle = String(article.title || '');
        article.title = archived.title || article.title;
        const previousContent = article.content;
        article.content = archived.content;
        if (
          archivedLength > existingLength ||
          restoresUserContentIds(
            archived.content,
            previousContent,
            existingLength,
          )
        ) {
          const promptChanged = !areArticlePromptInputsEquivalent(
            {
              title: previousTitle,
              author: (article.author as string | null) ?? null,
              categories: (article.categories as string | null) ?? null,
              summary: (article.summary as string | null) ?? null,
              content: (previousContent as string | null) ?? null,
            },
            {
              title: String(article.title || ''),
              author: (article.author as string | null) ?? null,
              categories: (article.categories as string | null) ?? null,
              summary: (article.summary as string | null) ?? null,
              content: archived.content,
            },
          );
          const applied = updateArticleExtractedContent(
            params.id,
            {
              content: archived.content,
              imageUrl: archived.imageUrl,
              deleteQueuedJevJobs: Boolean(article.hidden),
              markReadyAiStale:
                promptChanged && (!article.hidden || Boolean(article.saved)),
            },
            db,
          );
          if (applied) {
            article.body_origin = 'crawled';
            const feedId = String(article.feed_id || '');
            settleArticleCrawlJob(params.id, 'completed', {
              feedId,
              recordIfMissing: true,
              result: {
                upgraded: true,
                status: 'upgraded',
                source: 'archive',
              },
            });
            updateHeuristicScore(params.id);
            refreshCombinedScore(params.id);
            const archiveAiStatus = db
              .prepare(
                'SELECT analysis_status FROM article_ai_metadata WHERE article_id = ?',
              )
              .pluck()
              .get(params.id) as string | undefined;
            const keepArchiveReadyAi =
              archiveAiStatus === 'ready' && !promptChanged;
            if (
              !keepArchiveReadyAi &&
              isAiProcessingConfigured() &&
              hasArticleAnalysisText(
                (article.summary as string | null) ?? null,
                archived.content,
              ) &&
              isArticleEligibleForInteractiveAi(params.id, db)
            ) {
              db.prepare(
                `UPDATE article_ai_metadata
                 SET analysis_status = 'pending',
                     analysis_error = '',
                     processed_at = NULL
                 WHERE article_id = ?
                   AND analysis_status IN ('failed', 'skipped')`,
              ).run(params.id);
              if (enqueueAiProcess(params.id, { feedId, interactive: true })) {
                wakePoller();
              }
            }
            const refreshedScores = db
              .prepare(
                'SELECT heuristic_score, jev_score, combined_score, updated_at FROM articles WHERE id = ?',
              )
              .get(params.id);
            if (refreshedScores) Object.assign(article, refreshedScores);
          }
        }
      } else {
        archiveFailed = true;
      }
    } else {
      archiveFailed = true;
    }
  }

  const { crawlStatus, crawlError } = resolveReaderCrawlState(
    db,
    params.id,
    article,
  );

  return {
    article,
    neighbors,
    returnPath,
    archiveFailed,
    crawlStatus,
    crawlError,
  };
};

function safeFeedSiteUrl(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) return '';
  try {
    const parsed = new URL(value.trim());
    if (!['http:', 'https:'].includes(parsed.protocol)) return '';
    if (parsed.username || parsed.password) return '';
    return parsed.href;
  } catch {
    return '';
  }
}
