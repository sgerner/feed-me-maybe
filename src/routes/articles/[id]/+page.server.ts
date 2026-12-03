import { error } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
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
  doesCrawlPayloadMatchSettings,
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

function parsePayloadObject(raw: string | null): Record<string, unknown> {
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

function parseRetryDeadline(rawResult: string | null): number | undefined {
  const parsed = parsePayloadObject(rawResult);
  const retryAt = parsed.retryAt;
  return typeof retryAt === 'number' && Number.isFinite(retryAt) && retryAt > 0
    ? retryAt
    : undefined;
}

function getImmediateAppExtractionPlan(
  db: ReturnType<typeof getDb>,
  article: Record<string, unknown>,
  articleId: string,
  now = Date.now(),
): { extract: boolean; force: boolean } {
  if (article.saved && stripHtmlToText(article.content).length > 0) {
    return { extract: false, force: false };
  }

  const settings = normalizeCrawlSettings({
    cssSelector:
      typeof article.feed_css_selector === 'string'
        ? article.feed_css_selector
        : null,
    useProxy: article.feed_use_proxy as number | boolean | null,
  });
  const origin = resolveArticleBodyOrigin({
    bodyOrigin: article.body_origin,
    summary: article.summary,
    content: article.content,
  });

  if (origin === 'crawled') {
    return { extract: false, force: false };
  }

  const existingJobs = db
    .prepare(
      `
        SELECT status, payload, result FROM jobs
        WHERE type = ?
          AND CASE WHEN json_valid(payload) = 1
                   THEN json_extract(payload, '$.articleId') END = ?
        ORDER BY created_at DESC, id DESC
      `,
    )
    .all(ARTICLE_CRAWL_JOB_TYPE, articleId) as Array<{
    status: string;
    payload: string | null;
    result: string | null;
  }>;

  if (existingJobs.some((job) => job.status === 'processing')) {
    return { extract: false, force: false };
  }

  const queuedJob = existingJobs.find((job) => job.status === 'queued');
  if (queuedJob) {
    const queuedPayload = parsePayloadObject(queuedJob.payload);
    const queuedRetryAt = parseRetryDeadline(queuedJob.result);
    if (
      queuedRetryAt !== undefined &&
      queuedRetryAt > now &&
      Boolean(queuedPayload.useProxy) === settings.useProxy
    ) {
      return { extract: false, force: false };
    }
    const queuedForce =
      queuedPayload.force === true ||
      queuedPayload.force === 1 ||
      (origin === 'full' && Boolean(settings.cssSelector));
    return { extract: true, force: queuedForce };
  }

  if (!article.feed_fetch_full_text) {
    return { extract: false, force: false };
  }

  const latestSettled = existingJobs.find(
    (job) => job.status === 'completed' || job.status === 'failed',
  );
  if (latestSettled) {
    const settledPayload = parsePayloadObject(latestSettled.payload);
    const settledResult = parsePayloadObject(latestSettled.result);
    if (
      latestSettled.status === 'completed' &&
      (settledResult.upgraded === true || settledResult.upgraded === 1)
    ) {
      return { extract: false, force: false };
    }
    if (latestSettled.status === 'failed') {
      const settledRetryAt = parseRetryDeadline(latestSettled.result);
      if (
        settledRetryAt !== undefined &&
        settledRetryAt > now &&
        Boolean(settledPayload.useProxy) === settings.useProxy
      ) {
        return { extract: false, force: false };
      }
    }
    if (doesCrawlPayloadMatchSettings(settledPayload, settings)) {
      return { extract: false, force: false };
    }
    if (!shouldCrawlArticleBody(origin, settings.cssSelector)) {
      return { extract: false, force: false };
    }
    return {
      extract: true,
      force: origin === 'full' && Boolean(settings.cssSelector),
    };
  }

  const extract = shouldCrawlArticleBody(origin, settings.cssSelector);
  return {
    extract,
    force: extract && origin === 'full' && Boolean(settings.cssSelector),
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
  const appExtractionPlan =
    effectiveMode === 'app'
      ? getImmediateAppExtractionPlan(db, article, params.id)
      : { extract: false, force: false };
  if (appExtractionPlan.extract) {
    const outcome = await crawlAndSaveArticleFullText(params.id, {
      interactive: true,
      force: appExtractionPlan.force,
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
          ...(outcome.status === 'failed' && outcome.retryAt !== undefined
            ? { retryAt: outcome.retryAt }
            : {}),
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
          !(article.saved && stripHtmlToText(previousContent).length > 0) &&
          (archivedLength > existingLength ||
            restoresUserContentIds(
              archived.content,
              previousContent,
              existingLength,
            ))
        ) {
          updateArticleExtractedContent(
            params.id,
            {
              content: archived.content,
              imageUrl: archived.imageUrl,
            },
            db,
          );
          article.body_origin = 'crawled';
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
