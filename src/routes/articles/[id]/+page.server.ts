import { error } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import {
  isArticleOpenMode,
  type ArticleOpenMode,
} from '#lib/constants/article-open-modes.ts';
import { getDb } from '#lib/server/db/index.ts';
import { updateArticleExtractedContent } from '#lib/server/feed/article-crawl.ts';
import {
  resolveArticleBodyOrigin,
  shouldCrawlArticleBody,
} from '#lib/server/feed/body-origin.ts';
import {
  ARTICLE_CRAWL_JOB_TYPE,
  doesCrawlPayloadMatchSettings,
  enqueueArticleCrawl,
  isFailedArticleCrawlInCooldown,
  normalizeCrawlSettings,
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

export type ReaderCrawlStatus = 'idle' | 'pending' | 'failed';

function resolveAppModeCrawlStatus(
  db: ReturnType<typeof getDb>,
  article: Record<string, unknown>,
  articleId: string,
): { crawlStatus: ReaderCrawlStatus; crawlError: string } {
  const origin = resolveArticleBodyOrigin({
    bodyOrigin:
      typeof article.body_origin === 'string' ? article.body_origin : null,
    summary: typeof article.summary === 'string' ? article.summary : null,
    content: typeof article.content === 'string' ? article.content : null,
  });
  const settings = normalizeCrawlSettings({
    cssSelector:
      typeof article.feed_css_selector === 'string'
        ? article.feed_css_selector
        : null,
    useProxy: article.feed_use_proxy as boolean | number | null | undefined,
  });
  const needsCrawl = shouldCrawlArticleBody(origin, settings.cssSelector);

  const existingJobs = db
    .prepare(
      `
        SELECT status, payload, result, error_message, completed_at, created_at FROM jobs
        WHERE type = ?
          AND CASE WHEN json_valid(payload) = 1
                   THEN json_extract(payload, '$.articleId') END = ?
        ORDER BY COALESCE(completed_at, started_at, created_at) DESC,
                 created_at DESC,
                 rowid DESC
      `,
    )
    .all(ARTICLE_CRAWL_JOB_TYPE, articleId) as Array<{
    status: string;
    payload: string | null;
    result: string | null;
    error_message: string | null;
    completed_at: number | null;
    created_at: number | null;
  }>;

  if (existingJobs.some((job) => job.status === 'processing')) {
    return { crawlStatus: 'pending', crawlError: '' };
  }

  if (existingJobs.some((job) => job.status === 'queued')) {
    enqueueArticleCrawl(articleId, {
      feedId: String(article.feed_id || ''),
      interactive: true,
      ...(settings.cssSelector ? { force: true } : {}),
    });
    wakePoller();
    return { crawlStatus: 'pending', crawlError: '' };
  }

  const latestSettled = existingJobs.find(
    (job) => job.status === 'completed' || job.status === 'failed',
  );
  const hasMatchingFailed =
    Boolean(latestSettled) &&
    latestSettled?.status === 'failed' &&
    doesCrawlPayloadMatchSettings(latestSettled.payload, settings);

  if (
    latestSettled &&
    doesCrawlPayloadMatchSettings(latestSettled.payload, settings)
  ) {
    if (latestSettled.status === 'completed') {
      return { crawlStatus: 'idle', crawlError: '' };
    }
    if (!needsCrawl) {
      return { crawlStatus: 'idle', crawlError: '' };
    }
    if (isFailedArticleCrawlInCooldown(latestSettled)) {
      return {
        crawlStatus: 'failed',
        crawlError: latestSettled.error_message || '',
      };
    }
  }

  if (!article.feed_fetch_full_text || !needsCrawl) {
    return hasMatchingFailed && needsCrawl
      ? {
          crawlStatus: 'failed',
          crawlError: latestSettled?.error_message || '',
        }
      : { crawlStatus: 'idle', crawlError: '' };
  }

  if (
    !settings.cssSelector &&
    article.saved &&
    (origin === 'full' || origin === 'crawled')
  ) {
    return { crawlStatus: 'idle', crawlError: '' };
  }

  const queued = enqueueArticleCrawl(articleId, {
    feedId: String(article.feed_id || ''),
    interactive: true,
    ...(settings.cssSelector ? { force: true } : {}),
  });
  if (queued) {
    wakePoller();
    return { crawlStatus: 'pending', crawlError: '' };
  }

  return hasMatchingFailed
    ? {
        crawlStatus: 'failed',
        crawlError: latestSettled?.error_message || '',
      }
    : { crawlStatus: 'idle', crawlError: '' };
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
  const { crawlStatus, crawlError } =
    effectiveMode === 'app'
      ? resolveAppModeCrawlStatus(db, article, params.id)
      : { crawlStatus: 'idle' as ReaderCrawlStatus, crawlError: '' };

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
          const persisted = updateArticleExtractedContent(
            params.id,
            {
              content: archived.content,
              imageUrl: archived.imageUrl,
            },
            db,
          );
          if (persisted) {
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
