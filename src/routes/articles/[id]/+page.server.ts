import { error } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import type { ArticleOpenMode } from '#lib/constants/article-open-modes.ts';
import { validateStreamOrigin } from '#lib/reader-queue.ts';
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
import {
  ARTICLE_CRAWL_JOB_TYPE,
  enqueueAiProcess,
  settleArticleCrawlJob,
} from '#lib/server/feed/job-queue.ts';
import {
  getArticleHideReason,
  hasExplicitHide,
  updateHeuristicScore,
} from '#lib/server/preferences.ts';
import { refreshCombinedScore } from '#lib/server/scoring.ts';
import { applyArticleState } from '#lib/server/article-state.ts';
import { fetchArchivedArticle, isGarbageContent } from '#lib/server/archive.ts';
import { wakePoller } from '#lib/server/poller.ts';
import { getConfiguredProxyBaseUrl } from '#lib/server/proxy.ts';
import { resolveStreamNeighbors } from '#lib/server/reader-neighbors.ts';
import { restoresUserContentIds, stripHtmlToText } from '#lib/utils/format.ts';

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

function shouldExtractImmediatelyInAppMode(
  db: ReturnType<typeof getDb>,
  article: Record<string, unknown>,
  articleId: string,
): boolean {
  const existingJobs = db
    .prepare(
      `
        SELECT status FROM jobs
        WHERE type = ?
          AND CASE WHEN json_valid(payload) = 1
                   THEN json_extract(payload, '$.articleId') END = ?
        ORDER BY created_at DESC
      `,
    )
    .all(ARTICLE_CRAWL_JOB_TYPE, articleId) as Array<{ status: string }>;

  if (existingJobs.some((job) => job.status === 'queued')) {
    return true;
  }
  if (
    existingJobs.some(
      (job) =>
        job.status === 'processing' ||
        job.status === 'completed' ||
        job.status === 'failed',
    )
  ) {
    return false;
  }

  if (!article.feed_fetch_full_text) {
    return false;
  }

  const contentLength = stripHtmlToText(article.content).length;
  const summaryLength = stripHtmlToText(article.summary).length;
  return contentLength <= summaryLength;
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
  const article = db
    .prepare(
      `
    SELECT a.*, f.title as feed_title, f.url as feed_url, f.site_url as feed_site_url,
           f.category as feed_category,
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

  const wasOpenable =
    !article.hidden && !article.rejected && !article.thumbs_down;
  let markedReadOnOpen = false;
  if (wasOpenable) {
    const wasUnread = !article.read;
    applyArticleState({ articleIds: [params.id], action: 'open' });
    markedReadOnOpen = wasUnread;
  }

  // Read state and explicit-hide flag after `open` so hidden, state_version,
  // and read flags reflect any hide-on-open / open updates immediately.
  const readerState = db
    .prepare(
      'SELECT read, read_at, saved, saved_at, hidden, hidden_at, thumbs_up, thumbs_down, rejected, rejected_at, cleared_at, state_version, updated_at FROM articles WHERE id = ?',
    )
    .get(params.id);
  if (readerState) Object.assign(article, readerState);
  article.boosted = article.thumbs_up
    ? Boolean(
        db
          .prepare(
            `SELECT 1 FROM user_interactions
             WHERE article_id = ?
               AND interaction_type = 'boost'
               AND COALESCE(json_extract(CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END, '$.undone_at'), 0) = 0
             LIMIT 1`,
          )
          .get(params.id),
      )
    : false;
  article.explicitly_hidden = hasExplicitHide(params.id);
  article.hide_reason = getArticleHideReason(params.id);

  let upgradedInApp = false;
  if (shouldExtractInApp) {
    const outcome = await crawlAndSaveArticleFullText(params.id, {
      interactive: true,
    });
    settleArticleCrawlJob(
      params.id,
      outcome.status === 'failed' ? 'failed' : 'completed',
      {
        feedId: String(article.feed_id || ''),
        recordIfMissing: true,
        result: {
          upgraded: outcome.upgraded,
          status: outcome.status,
          source: 'app_open',
        },
        ...(outcome.status === 'failed' ? { errorMessage: outcome.error } : {}),
      },
    );
    if (outcome.status === 'upgraded') {
      upgradedInApp = true;
      article.content = outcome.content;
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
  if (effectiveMode === 'archive') {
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

  return {
    article,
    neighbors,
    returnPath,
    effectiveMode,
    archiveFailed,
    markedReadOnOpen,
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
