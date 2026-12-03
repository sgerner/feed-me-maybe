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
  enqueueArticleCrawl,
} from '#lib/server/feed/job-queue.ts';
import { hasExplicitHide } from '#lib/server/preferences.ts';
import { recordInteraction } from '#lib/server/interactions.ts';
import { fetchArchivedArticle, isGarbageContent } from '#lib/server/archive.ts';
import { wakePoller } from '#lib/server/poller.ts';
import { getConfiguredProxyBaseUrl } from '#lib/server/proxy.ts';
import { resolveStreamNeighbors } from '#lib/server/reader-neighbors.ts';
import { restoresUserContentIds, stripHtmlToText } from '#lib/utils/format.ts';

export type ArticleCrawlJobStatus =
  'queued' | 'processing' | 'completed' | 'failed' | 'skipped' | null;
export type ReaderCrawlStatus = 'idle' | 'pending' | 'failed';

function parseJsonRecord(
  value: string | null | undefined,
): Record<string, unknown> {
  if (!value) return {};
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function resolveEffectiveOpenMode(
  db: ReturnType<typeof getDb>,
  explicitMode: string | null,
  feedOpenMode: unknown,
): ArticleOpenMode {
  if (isArticleOpenMode(explicitMode)) return explicitMode;
  if (isArticleOpenMode(feedOpenMode)) return feedOpenMode;
  const globalRow = db
    .prepare("SELECT value FROM app_settings WHERE key = 'article_open_mode'")
    .get() as { value?: string } | undefined;
  return isArticleOpenMode(globalRow?.value) ? globalRow.value : 'app';
}

function resolveArticleOriginForReader(
  db: ReturnType<typeof getDb>,
  article: Record<string, unknown>,
  articleId: string,
) {
  const hasUpgradedCrawlJob = Boolean(
    db
      .prepare(
        `
          SELECT 1 FROM jobs
          WHERE type = ?
            AND status = 'completed'
            AND CASE WHEN json_valid(payload) = 1
                     THEN json_extract(payload, '$.articleId') END = ?
            AND CASE WHEN json_valid(result) = 1
                     THEN json_extract(result, '$.upgraded') IN (1, true)
                     ELSE 0 END
          LIMIT 1
        `,
      )
      .get(ARTICLE_CRAWL_JOB_TYPE, articleId),
  );
  return resolveArticleBodyOrigin({
    bodyOrigin:
      typeof article.body_origin === 'string' ? article.body_origin : null,
    content: typeof article.content === 'string' ? article.content : '',
    summary: typeof article.summary === 'string' ? article.summary : '',
    hasUpgradedCrawlJob,
  });
}

function resolveAppModeCrawlStatus(
  db: ReturnType<typeof getDb>,
  article: Record<string, unknown>,
  articleId: string,
): ReaderCrawlStatus {
  const cssSelector =
    typeof article.feed_css_selector === 'string'
      ? article.feed_css_selector.trim()
      : '';
  const origin = resolveArticleOriginForReader(db, article, articleId);
  const isSummaryOrEmpty = origin === 'empty' || origin === 'summary';
  const needsCrawl =
    Boolean(article.feed_fetch_full_text) &&
    shouldCrawlArticleBody(origin, cssSelector);

  const activeJob = db
    .prepare(
      `
        SELECT status, payload
        FROM jobs
        WHERE type = ?
          AND status IN ('processing', 'queued')
          AND CASE WHEN json_valid(payload) = 1
                   THEN json_extract(payload, '$.articleId') END = ?
        ORDER BY CASE status WHEN 'processing' THEN 0 ELSE 1 END ASC,
                 created_at ASC,
                 rowid ASC
        LIMIT 1
      `,
    )
    .get(ARTICLE_CRAWL_JOB_TYPE, articleId) as
    { status: string; payload: string | null } | undefined;

  if (activeJob?.status === 'processing') {
    return 'pending';
  }

  if (activeJob?.status === 'queued') {
    const activePayload = parseJsonRecord(activeJob.payload);
    const keepForce =
      activePayload.force === true ||
      activePayload.force === 1 ||
      Boolean(cssSelector);
    const updatedJob = enqueueArticleCrawl(articleId, {
      feedId: String(article.feed_id || ''),
      interactive: true,
      ...(keepForce ? { force: true, respectMarkers: true } : {}),
    });
    if ((updatedJob?.scheduledAt ?? 0) <= Date.now()) {
      wakePoller();
    }
    return 'pending';
  }

  if (needsCrawl) {
    const queued = enqueueArticleCrawl(articleId, {
      feedId: String(article.feed_id || ''),
      interactive: true,
      respectMarkers: true,
      ...(cssSelector ? { force: true } : {}),
    });
    if (queued) {
      wakePoller();
      return 'pending';
    }
  }

  const latestJob = db
    .prepare(
      `
        SELECT status
        FROM jobs
        WHERE type = ?
          AND CASE WHEN json_valid(payload) = 1
                   THEN json_extract(payload, '$.articleId') END = ?
        ORDER BY COALESCE(completed_at, started_at, created_at) DESC,
                 created_at DESC,
                 rowid DESC
        LIMIT 1
      `,
    )
    .get(ARTICLE_CRAWL_JOB_TYPE, articleId) as { status: string } | undefined;

  if (latestJob?.status === 'failed' && isSummaryOrEmpty) {
    return 'failed';
  }

  return 'idle';
}

function deriveArticleCrawlMetadata(
  db: ReturnType<typeof getDb>,
  article: Record<string, unknown>,
  articleId: string,
): {
  crawl_status: ArticleCrawlJobStatus;
  crawl_forced: boolean;
  crawl_error: string;
  crawl_pending_extraction: boolean;
} {
  const latestJob = db
    .prepare(
      `
        SELECT status, payload, result, error_message
        FROM jobs
        WHERE type = ?
          AND CASE WHEN json_valid(payload) = 1
                   THEN json_extract(payload, '$.articleId') END = ?
        ORDER BY CASE status
                   WHEN 'processing' THEN 0
                   WHEN 'queued' THEN 1
                   ELSE 2
                 END ASC,
                 COALESCE(completed_at, started_at, created_at) DESC,
                 created_at DESC,
                 rowid DESC
        LIMIT 1
      `,
    )
    .get(ARTICLE_CRAWL_JOB_TYPE, articleId) as
    | {
        status: string;
        payload: string | null;
        result: string | null;
        error_message: string | null;
      }
    | undefined;

  if (!latestJob) {
    const cssSelector =
      typeof article.feed_css_selector === 'string'
        ? article.feed_css_selector.trim()
        : '';
    const origin = resolveArticleOriginForReader(db, article, articleId);
    return {
      crawl_status: null,
      crawl_forced: false,
      crawl_error: '',
      crawl_pending_extraction: Boolean(
        article.feed_fetch_full_text &&
        shouldCrawlArticleBody(origin, cssSelector),
      ),
    };
  }

  const payload = parseJsonRecord(latestJob.payload);
  const result = parseJsonRecord(latestJob.result);
  const crawlForced = payload.force === true || payload.force === 1;

  if (latestJob.status === 'completed') {
    const skipped = result.status === 'skipped' || result.crawled === false;
    return {
      crawl_status: skipped ? 'skipped' : 'completed',
      crawl_forced: crawlForced,
      crawl_error: '',
      crawl_pending_extraction: false,
    };
  }

  if (
    latestJob.status === 'queued' ||
    latestJob.status === 'processing' ||
    latestJob.status === 'failed'
  ) {
    return {
      crawl_status: latestJob.status,
      crawl_forced: crawlForced,
      crawl_error:
        latestJob.status === 'failed' ? latestJob.error_message || '' : '',
      crawl_pending_extraction: false,
    };
  }

  return {
    crawl_status: null,
    crawl_forced: crawlForced,
    crawl_error: '',
    crawl_pending_extraction: false,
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
      ? resolveAppModeCrawlStatus(db, article, params.id)
      : 'idle';
  Object.assign(article, deriveArticleCrawlMetadata(db, article, params.id));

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
