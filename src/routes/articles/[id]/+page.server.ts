import { error } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import type { ArticleOpenMode } from '#lib/constants/article-open-modes.ts';
import { validateStreamOrigin } from '#lib/reader-queue.ts';
import { getDb } from '#lib/server/db/index.ts';
import {
  crawlAndSaveArticleFullText,
  updateArticleExtractedContent,
} from '#lib/server/feed/article-crawl.ts';
import {
  ARTICLE_CRAWL_JOB_TYPE,
  settleArticleCrawlJob,
} from '#lib/server/feed/job-queue.ts';
import { hasExplicitHide } from '#lib/server/preferences.ts';
import { recordInteraction } from '#lib/server/interactions.ts';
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
  if (
    effectiveMode === 'app' &&
    shouldExtractImmediatelyInAppMode(db, article, params.id)
  ) {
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
      article.content = outcome.content;
      if (!article.image_url && outcome.imageUrl) {
        article.image_url = outcome.imageUrl;
      }
    }
    wakePoller();
  }

  const rawFrom = url.searchParams.get('from');
  const skipServerNeighbors =
    Boolean(isDataRequest) && url.searchParams.get('queued') === '1';

  // Resolve stream-aware neighbors BEFORE recordInteraction mutates `read` or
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
          updateArticleExtractedContent(
            params.id,
            {
              content: archived.content,
              imageUrl: archived.imageUrl,
            },
            db,
          );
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
