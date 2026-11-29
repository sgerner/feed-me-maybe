import { error } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import {
  isArticleOpenMode,
  type ArticleOpenMode,
} from '#lib/constants/article-open-modes.ts';
import { getDb } from '#lib/server/db/index.ts';
import {
  applyArticleContentUpgrade,
  crawlAndSaveArticleFullText,
} from '#lib/server/feed/article-crawl.ts';
import {
  ARTICLE_CRAWL_JOB_TYPE,
  settleArticleCrawlJob,
} from '#lib/server/feed/job-queue.ts';
import { stripHtml } from '#lib/server/normalization.ts';
import { hasExplicitHide } from '#lib/server/preferences.ts';
import { recordInteraction } from '#lib/server/interactions.ts';
import { fetchArchivedArticle, isGarbageContent } from '#lib/server/archive.ts';
import { wakePoller } from '#lib/server/poller.ts';
import { getConfiguredProxyBaseUrl } from '#lib/server/proxy.ts';
import { resolveStreamNeighbors } from '#lib/server/reader-neighbors.ts';
import { sanitizeHtml, stripHtmlToText } from '#lib/utils/format.ts';

function stripHtmlText(value: unknown): string {
  return typeof value === 'string' ? stripHtml(value) : '';
}

function readReadyAiSummary(
  db: ReturnType<typeof getDb>,
  articleId: string,
): string | null {
  const row = db
    .prepare(
      "SELECT summary FROM article_ai_metadata WHERE article_id = ? AND analysis_status = 'ready'",
    )
    .get(articleId) as { summary: string | null } | undefined;
  return row?.summary ?? null;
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
  if (
    effectiveMode === 'app' &&
    shouldExtractImmediatelyInAppMode(db, article, params.id)
  ) {
    const outcome = await crawlAndSaveArticleFullText(params.id, {
      interactive: true,
      source: 'app_open',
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
      article.ai_summary = readReadyAiSummary(db, params.id);
      if (!article.image_url && outcome.imageUrl) {
        article.image_url = outcome.imageUrl;
      }
    }
    wakePoller();
  }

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
    const targetUrl = String(article.external_url || article.url || '');
    const archived = await fetchArchivedArticle(
      targetUrl,
      String(article.title || 'Archived Article'),
      article.feed_use_proxy ? getConfiguredProxyBaseUrl() : undefined,
    );

    if (archived && archived.content && !isGarbageContent(archived.content)) {
      const sanitizedArchivedContent = sanitizeHtml(
        archived.content,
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
          content: sanitizedArchivedContent,
          imageUrl: archived.imageUrl,
          source: 'archive',
          allowFootnoteIdRepair: true,
        });
        if (upgradeOutcome.status === 'upgraded') {
          article.content = upgradeOutcome.content;
          if (upgradeOutcome.bodyReplaced) {
            article.ai_summary = readReadyAiSummary(db, params.id);
          }
          if (!article.image_url && upgradeOutcome.imageUrl) {
            article.image_url = upgradeOutcome.imageUrl;
          }
          wakePoller();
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

  return {
    article,
    neighbors,
    returnPath,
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
