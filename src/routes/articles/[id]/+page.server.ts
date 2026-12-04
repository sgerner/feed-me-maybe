import { error } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import type { ReaderCrawlStatus } from '#lib/client/reader-crawl.ts';
import {
  isArticleOpenMode,
  type ArticleOpenMode,
} from '#lib/constants/article-open-modes.ts';
import {
  hasPreferenceModelAutoHide,
  isArticleEligibleForInteractiveAi,
} from '#lib/server/ai/eligibility.ts';
import { hasArticleAnalysisText } from '#lib/server/ai/prompts.ts';
import { isAiProcessingConfigured } from '#lib/server/ai/runtime.ts';
import * as archiveModule from '#lib/server/archive.ts';
import { getDb } from '#lib/server/db/index.ts';
import {
  applyArticleContentUpgrade,
  crawlAndSaveArticleFullText,
  getStoredPlainTextLength,
  hasStoredFullArticleText,
} from '#lib/server/feed/article-crawl.ts';
import {
  hasStoredArticleBody,
  resolveArticleBodyOrigin,
  shouldCrawlArticleBody,
} from '#lib/server/feed/body-origin.ts';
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
import { recordInteraction } from '#lib/server/interactions.ts';
import { wakePoller } from '#lib/server/poller.ts';
import { hasExplicitHide } from '#lib/server/preferences.ts';
import { getConfiguredProxyBaseUrl } from '#lib/server/proxy.ts';
import { resolveStreamNeighbors } from '#lib/server/reader-neighbors.ts';
import { stripHtmlToText } from '#lib/utils/format.ts';

function refreshArticleUpgradeState(
  db: ReturnType<typeof getDb>,
  article: Record<string, unknown>,
  articleId: string,
): void {
  const refreshed = db
    .prepare(
      `
        SELECT a.heuristic_score, a.jev_score, a.combined_score, a.updated_at,
               am.summary AS ai_summary
        FROM articles a
        LEFT JOIN article_ai_metadata am
          ON am.article_id = a.id AND am.analysis_status = 'ready'
        WHERE a.id = ?
      `,
    )
    .get(articleId) as
    | {
        heuristic_score: number | null;
        jev_score: number | null;
        combined_score: number | null;
        updated_at: number | null;
        ai_summary: string | null;
      }
    | undefined;
  if (refreshed) {
    article.heuristic_score = refreshed.heuristic_score;
    article.jev_score = refreshed.jev_score;
    article.combined_score = refreshed.combined_score;
    article.updated_at = refreshed.updated_at;
    article.ai_summary = refreshed.ai_summary ?? null;
  }
}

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

function isStoredGarbageContent(value: unknown): boolean {
  if (typeof value !== 'string' || !value.trim()) return false;
  try {
    return (
      typeof archiveModule.isGarbageContent === 'function' &&
      archiveModule.isGarbageContent(value)
    );
  } catch {
    return false;
  }
}

function hasStoredFullText(article: Record<string, unknown>): boolean {
  const contentHtml =
    typeof article.content === 'string' ? article.content : '';
  if (
    !hasStoredArticleBody(contentHtml) ||
    isStoredGarbageContent(contentHtml)
  ) {
    return false;
  }
  return hasStoredFullArticleText({
    body_origin: article.body_origin,
    summary: typeof article.summary === 'string' ? article.summary : null,
    content: contentHtml,
  });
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
  const contentHtml =
    typeof article.content === 'string' ? article.content : '';
  const hasBody = hasStoredArticleBody(contentHtml);
  const garbageContent = isStoredGarbageContent(contentHtml);

  if (article.saved && hasBody && !garbageContent) {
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

  const existingJobs = db
    .prepare(
      `
        SELECT status, payload, result, attempts, scheduled_at FROM jobs
        WHERE type = ?
          AND CASE WHEN json_valid(payload) = 1
                   THEN json_extract(payload, '$.articleId') END = ?
        ORDER BY COALESCE(completed_at, started_at, created_at) DESC, rowid DESC
      `,
    )
    .all(ARTICLE_CRAWL_JOB_TYPE, articleId) as Array<{
    status: string;
    payload: string | null;
    result: string | null;
    attempts: number;
    scheduled_at: number | null;
  }>;

  if (existingJobs.some((job) => job.status === 'processing')) {
    return { crawlStatus: 'pending', upgraded: false };
  }

  const queuedJob = existingJobs.find((job) => job.status === 'queued');
  const latestSettled = existingJobs.find(
    (job) => job.status === 'completed' || job.status === 'failed',
  );
  const crawledNeedsSelectorUpgrade = Boolean(
    latestSettled &&
    !doesCrawlPayloadMatchSettings(latestSettled.payload, settings) &&
    origin === 'crawled' &&
    settings.cssSelector,
  );
  const eligibleBody =
    garbageContent ||
    !hasBody ||
    shouldCrawlArticleBody(origin, settings.cssSelector) ||
    crawledNeedsSelectorUpgrade;
  const forceFullWithSelector = Boolean(
    settings.cssSelector && (origin === 'full' || crawledNeedsSelectorUpgrade),
  );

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
    if (
      latestSettled &&
      !garbageContent &&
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
      settings,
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
  }
  wakePoller();
  return {
    crawlStatus: outcome.status === 'failed' ? 'failed' : 'idle',
    upgraded: outcome.status === 'upgraded',
  };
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

  let markedReadOnOpen = false;
  const wasOpenable =
    !article.hidden && !article.rejected && !article.thumbs_down;
  if (wasOpenable) {
    const wasUnread = !article.read;
    recordInteraction(params.id, 'open');
    markedReadOnOpen = wasUnread;
  }

  // Read state and explicit-hide flag after `open` so hidden, state_version,
  // scores, and read flags reflect any hide-on-open / open updates before extraction.
  const readerState = db
    .prepare(
      'SELECT read, read_at, saved, saved_at, hidden, hidden_at, thumbs_up, thumbs_down, rejected, rejected_at, heuristic_score, jev_score, combined_score, state_version, updated_at FROM articles WHERE id = ?',
    )
    .get(params.id);
  if (readerState) Object.assign(article, readerState);
  article.explicitly_hidden = hasExplicitHide(params.id);

  let crawlStatus: ReaderCrawlStatus = 'idle';
  let upgradedInApp = false;
  if (effectiveMode === 'app') {
    const crawlResult = await resolveAppModeCrawl(db, article, params.id);
    crawlStatus = crawlResult.crawlStatus;
    upgradedInApp = crawlResult.upgraded;
  }

  let archiveFailed = false;
  let upgradedInArchive = false;
  if (effectiveMode === 'archive') {
    if (!hasStoredFullText(article)) {
      const cssSelector =
        typeof article.feed_css_selector === 'string'
          ? article.feed_css_selector.trim() || undefined
          : undefined;
      const crawlSettings = {
        cssSelector: cssSelector ?? null,
        useProxy: Boolean(article.feed_use_proxy),
      };
      const archived = await archiveModule.fetchArchivedArticle(
        String(article.external_url || '').trim() || String(article.url || ''),
        String(article.title || 'Archived Article'),
        article.feed_use_proxy ? getConfiguredProxyBaseUrl() : undefined,
        ...(cssSelector ? [cssSelector] : []),
      );

      if (
        archived &&
        archived.content &&
        !isStoredGarbageContent(archived.content)
      ) {
        const existingLength = getStoredPlainTextLength(
          typeof article.content === 'string' ? article.content : null,
          typeof article.summary === 'string' ? article.summary : null,
        );
        const archivedLength = stripHtmlToText(archived.content).length;
        article.archive_url = archived.archiveUrl;
        article.image_url = archived.imageUrl || article.image_url;

        if (archivedLength >= existingLength || !existingLength) {
          const nextTitle = archived.title || String(article.title || '');
          article.title = nextTitle;
          const commitOutcome = applyArticleContentUpgrade(params.id, {
            content: archived.content,
            nextTitle,
            imageUrl: archived.imageUrl ?? null,
            archiveUrl: archived.archiveUrl,
            interactive: true,
            source: 'archive',
            broadcast: true,
            settleCrawl: true,
            recordCrawlIfMissing: true,
            allowFootnoteIdRepair: true,
          });
          article.content = commitOutcome.upgraded
            ? commitOutcome.content
            : archived.content;
          if ('body_origin' in article) {
            article.body_origin = 'crawled';
          }
          if (commitOutcome.upgraded) {
            upgradedInArchive = true;
            refreshArticleUpgradeState(db, article, params.id);
          } else {
            settleArticleCrawlJob(params.id, 'completed', {
              feedId: String(article.feed_id || ''),
              recordIfMissing: true,
              settings: crawlSettings,
              result: {
                upgraded: false,
                status: commitOutcome.status,
                source: 'archive',
              },
            });
          }
          if (commitOutcome.queuedWork) {
            wakePoller();
          }
        } else {
          archiveFailed = true;
          settleArticleCrawlJob(params.id, 'completed', {
            feedId: String(article.feed_id || ''),
            recordIfMissing: true,
            settings: crawlSettings,
            result: {
              upgraded: false,
              status: 'unchanged',
              source: 'archive',
            },
          });
        }
      } else {
        archiveFailed = true;
        settleArticleCrawlJob(params.id, 'failed', {
          feedId: String(article.feed_id || ''),
          recordIfMissing: true,
          settings: crawlSettings,
          errorMessage: 'Archive snapshot unavailable or unreadable',
          result: {
            upgraded: false,
            status: 'failed',
            source: 'archive',
          },
        });
      }
    }
  }

  if (
    !upgradedInApp &&
    !upgradedInArchive &&
    Boolean(article.hidden) &&
    (Boolean(article.read) || Boolean(article.saved)) &&
    (Boolean(article.saved) || !hasPreferenceModelAutoHide(params.id, db)) &&
    isAiProcessingConfigured() &&
    hasArticleAnalysisText(
      (article.summary as string | null) ?? null,
      (article.content as string | null) ?? null,
    ) &&
    isArticleEligibleForInteractiveAi(params.id, db)
  ) {
    const existingAiRow = db
      .prepare(
        'SELECT analysis_status, processed_at FROM article_ai_metadata WHERE article_id = ?',
      )
      .get(params.id) as
      | { analysis_status: string | null; processed_at: number | null }
      | undefined;
    const needsInteractiveAi =
      !existingAiRow ||
      existingAiRow.analysis_status !== 'ready' ||
      existingAiRow.processed_at === null;
    if (needsInteractiveAi) {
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
  }

  return {
    article,
    neighbors,
    returnPath,
    archiveFailed,
    markedReadOnOpen,
    crawlStatus,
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
