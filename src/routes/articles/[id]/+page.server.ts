import { error } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import type { ReaderCrawlStatus } from '#lib/client/reader-crawl.ts';
import {
  isArticleOpenMode,
  type ArticleOpenMode,
} from '#lib/constants/article-open-modes.ts';
import { getDb } from '#lib/server/db/index.ts';
import {
  crawlAndSaveArticleFullText,
  updateArticleExtractedContent,
} from '#lib/server/feed/article-crawl.ts';
import {
  resolveArticleBodyOrigin,
  shouldCrawlArticleBody,
} from '#lib/server/feed/body-origin.ts';
import {
  ARTICLE_CRAWL_JOB_TYPE,
  ARTICLE_CRAWL_TRANSIENT_COOLDOWN_MS,
  doesCrawlPayloadMatchSettings,
  enqueueArticleCrawl,
  hasBlockingArticleCrawlJob,
  normalizeCrawlSettings,
  settleArticleCrawlJob,
} from '#lib/server/feed/job-queue.ts';
import { hasExplicitHide } from '#lib/server/preferences.ts';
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
): Promise<ReaderCrawlStatus> {
  if (article.saved && stripHtmlToText(article.content).length > 0) {
    return 'idle';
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
  const eligibleBody = shouldCrawlArticleBody(origin, settings.cssSelector);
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
    attempts: number;
    scheduled_at: number | null;
  }>;

  if (existingJobs.some((job) => job.status === 'processing')) {
    return 'pending';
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
      return 'pending';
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
        return 'idle';
      }
      if (hasBlockingArticleCrawlJob(articleId, settings, db, now)) {
        return eligibleBody ? 'failed' : 'idle';
      }
    }
    if (!article.feed_fetch_full_text || !eligibleBody) {
      return 'idle';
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
  }
  wakePoller();
  return outcome.status === 'failed' ? 'failed' : 'idle';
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
  const crawlStatus: ReaderCrawlStatus =
    effectiveMode === 'app'
      ? await resolveAppModeCrawl(db, article, params.id)
      : 'idle';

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

  if (!article.hidden && !article.rejected && !article.thumbs_down) {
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
          if (
            updateArticleExtractedContent(
              params.id,
              {
                content: archived.content,
                imageUrl: archived.imageUrl,
              },
              db,
            )
          ) {
            article.body_origin = 'crawled';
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
    archiveFailed,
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
