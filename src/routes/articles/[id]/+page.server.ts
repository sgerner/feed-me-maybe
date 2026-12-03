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
  getStoredPlainTextLength,
} from '#lib/server/feed/article-crawl.ts';
import {
  resolveArticleBodyOrigin,
  shouldCrawlArticleBody,
} from '#lib/server/feed/body-origin.ts';
import {
  ARTICLE_CRAWL_JOB_TYPE,
  doesCrawlPayloadMatchSettings,
  normalizeCrawlSettings,
  settleArticleCrawlJob,
} from '#lib/server/feed/job-queue.ts';
import { hasExplicitHide } from '#lib/server/preferences.ts';
import { recordInteraction } from '#lib/server/interactions.ts';
import * as archiveModule from '#lib/server/archive.ts';
import { wakePoller } from '#lib/server/poller.ts';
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
  const contentText = stripHtmlToText(contentHtml);
  if (!contentText || isStoredGarbageContent(contentHtml)) {
    return false;
  }
  const origin = resolveArticleBodyOrigin({
    bodyOrigin: article.body_origin,
    summary: typeof article.summary === 'string' ? article.summary : null,
    content: contentHtml,
  });
  return origin === 'crawled' || origin === 'full';
}

function shouldExtractImmediatelyInAppMode(
  db: ReturnType<typeof getDb>,
  article: Record<string, unknown>,
  articleId: string,
): boolean {
  const contentHtml =
    typeof article.content === 'string' ? article.content : '';
  const contentText = stripHtmlToText(contentHtml);
  const garbageContent = isStoredGarbageContent(contentHtml);

  if (article.saved && contentText.length > 0 && !garbageContent) {
    return false;
  }

  const existingJobs = db
    .prepare(
      `
        SELECT status, payload FROM jobs
        WHERE type = ?
          AND CASE WHEN json_valid(payload) = 1
                   THEN json_extract(payload, '$.articleId') END = ?
        ORDER BY COALESCE(completed_at, started_at, created_at) DESC, rowid DESC
      `,
    )
    .all(ARTICLE_CRAWL_JOB_TYPE, articleId) as Array<{
    status: string;
    payload: string;
  }>;

  if (existingJobs.some((job) => job.status === 'processing')) {
    return false;
  }
  if (existingJobs.some((job) => job.status === 'queued')) {
    return true;
  }

  const currentSettings = normalizeCrawlSettings({
    cssSelector:
      typeof article.feed_css_selector === 'string'
        ? article.feed_css_selector
        : null,
    useProxy: Boolean(article.feed_use_proxy),
  });

  const latestSettled = existingJobs.find(
    (job) => job.status === 'completed' || job.status === 'failed',
  );
  if (latestSettled && !garbageContent) {
    if (doesCrawlPayloadMatchSettings(latestSettled.payload, currentSettings)) {
      return false;
    }
    if (!article.feed_fetch_full_text) {
      return false;
    }
    const origin = resolveArticleBodyOrigin({
      bodyOrigin: article.body_origin,
      summary: typeof article.summary === 'string' ? article.summary : null,
      content: contentHtml,
    });
    if (latestSettled.status === 'failed' || origin !== 'crawled') {
      return true;
    }
    return Boolean(currentSettings.cssSelector);
  }

  if (!article.feed_fetch_full_text) {
    return false;
  }

  if (!contentText || garbageContent) {
    return true;
  }

  const origin = resolveArticleBodyOrigin({
    bodyOrigin: article.body_origin,
    summary: typeof article.summary === 'string' ? article.summary : null,
    content: contentHtml,
  });
  return shouldCrawlArticleBody(origin, currentSettings.cssSelector);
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
  // scores, and read flags reflect any hide-on-open / open updates before extraction.
  const readerState = db
    .prepare(
      'SELECT read, read_at, saved, saved_at, hidden, hidden_at, thumbs_up, thumbs_down, rejected, rejected_at, heuristic_score, jev_score, combined_score, state_version, updated_at FROM articles WHERE id = ?',
    )
    .get(params.id);
  if (readerState) Object.assign(article, readerState);
  article.explicitly_hidden = hasExplicitHide(params.id);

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
      settleCrawl: true,
      recordCrawlIfMissing: true,
      source: 'app_open',
    });
    if (outcome.status !== 'upgraded') {
      settleArticleCrawlJob(
        params.id,
        outcome.status === 'failed' ? 'failed' : 'completed',
        {
          feedId: String(article.feed_id || ''),
          recordIfMissing: true,
          settings: {
            cssSelector:
              typeof article.feed_css_selector === 'string'
                ? article.feed_css_selector
                : null,
            useProxy: Boolean(article.feed_use_proxy),
          },
          result: {
            upgraded: outcome.upgraded,
            status: outcome.status,
            source: 'app_open',
          },
          ...(outcome.status === 'failed'
            ? { errorMessage: outcome.error }
            : {}),
        },
      );
    }
    if (outcome.status === 'upgraded') {
      article.content = outcome.content;
      if ('body_origin' in article) {
        article.body_origin = 'crawled';
      }
      if (!article.image_url && outcome.imageUrl) {
        article.image_url = outcome.imageUrl;
      }
      refreshArticleUpgradeState(db, article, params.id);
    }
    wakePoller();
  }

  let archiveFailed = false;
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
          article.title = archived.title || article.title;
          const commitOutcome = applyArticleContentUpgrade(params.id, {
            content: archived.content,
            imageUrl: archived.imageUrl ?? null,
            interactive: true,
            source: 'archive',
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
