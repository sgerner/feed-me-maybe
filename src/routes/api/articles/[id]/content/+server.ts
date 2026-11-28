import type { RequestHandler } from './$types';
import { getDb } from '#lib/server/db/index.ts';
import { fetchPublisherArticle } from '#lib/server/archive.ts';
import { getConfiguredProxyBaseUrl } from '#lib/server/proxy.ts';
import { isAiProcessingConfigured } from '#lib/server/ai/runtime.ts';
import {
  enqueueAiProcess,
  settleArticleCrawlJob,
} from '#lib/server/feed/job-queue.ts';
import { refreshRankingAfterProfileMutation } from '#lib/server/ranking-freshness.ts';
import { wakePoller } from '#lib/server/poller.ts';
import { readJsonObject } from '#lib/server/request-body.ts';

export const POST: RequestHandler = async ({ locals, params, request }) => {
  if (!locals.sessionId)
    return Response.json({ error: 'Unauthorized' }, { status: 401 });

  const body = request ? await readJsonObject(request) : null;
  const force = body?.force === true;

  const db = getDb();
  const article = db
    .prepare(
      `
    SELECT a.feed_id, a.url, a.external_url, a.content, a.summary, f.use_proxy, f.css_selector
    FROM articles a JOIN feeds f ON f.id = a.feed_id
    WHERE a.id = ?
  `,
    )
    .get(params.id) as
    | {
        feed_id: string;
        url: string;
        external_url: string | null;
        content: string | null;
        summary: string | null;
        use_proxy: number;
        css_selector: string | null;
      }
    | undefined;
  if (!article)
    return Response.json({ error: 'Article not found' }, { status: 404 });

  let result: Awaited<ReturnType<typeof fetchPublisherArticle>>;
  try {
    result = await fetchPublisherArticle(
      article.external_url || article.url,
      article.use_proxy ? getConfiguredProxyBaseUrl() : undefined,
      article.css_selector || undefined,
    );
  } catch (error) {
    const message =
      error instanceof Error && error.message
        ? error.message
        : 'Failed to fetch article from publisher.';
    return Response.json({ error: message }, { status: 502 });
  }

  if (!result?.content) {
    return Response.json(
      { error: 'The publisher did not return readable article text.' },
      { status: 422 },
    );
  }

  const plainText = (content: string | null | undefined) =>
    (content || '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  const textLength = (content: string | null | undefined) =>
    plainText(content).length;
  const summaryLength = textLength(article.summary);
  const existingLength = Math.max(textLength(article.content), summaryLength);
  const nextLength = textLength(result.content);
  const existingPlain = plainText(article.content);
  const nextPlain = plainText(result.content);
  const trimmedSelector = article.css_selector?.trim() || '';
  const selectorMatched = result.selectorMatched ?? Boolean(trimmedSelector);
  const countUserContentIds = (html: string | null | undefined) =>
    (html?.match(/\bid="user-content-/gi) ?? []).length;
  const restoresMissingIds =
    nextLength === existingLength &&
    nextPlain === existingPlain &&
    countUserContentIds(result.content) > countUserContentIds(article.content);
  const allowShorterRefresh =
    nextLength > 0 &&
    ((selectorMatched && (force || nextPlain !== existingPlain)) ||
      (force && nextLength > summaryLength));

  if (
    existingLength > 0 &&
    nextLength <= existingLength &&
    !restoresMissingIds &&
    !allowShorterRefresh
  ) {
    settleArticleCrawlJob(params.id, 'completed', {
      feedId: article.feed_id,
      result: { upgraded: false, status: 'unchanged', source: 'manual' },
    });
    return Response.json(
      {
        error:
          'The publisher did not return more text than is already available.',
        alreadyFullText: true,
      },
      { status: 422 },
    );
  }

  const contentChanged = result.content !== (article.content ?? '');
  const updated = db.transaction(() => {
    const update = db
      .prepare(
        "UPDATE articles SET content = ?, image_url = COALESCE(NULLIF(image_url, ''), ?), updated_at = ? WHERE id = ? AND content IS ?",
      )
      .run(
        result.content,
        result.imageUrl ?? null,
        Date.now(),
        params.id,
        article.content,
      );
    if (!update.changes) return false;
    if (contentChanged) {
      db.prepare(
        `UPDATE article_ai_metadata
         SET analysis_status = 'pending', analysis_error = '', processed_at = NULL
         WHERE article_id = ?`,
      ).run(params.id);
    }
    settleArticleCrawlJob(params.id, 'completed', {
      feedId: article.feed_id,
      result: { upgraded: contentChanged, source: 'manual' },
      recordIfMissing: true,
    });
    if (contentChanged) {
      refreshRankingAfterProfileMutation(params.id);
      if (isAiProcessingConfigured()) {
        enqueueAiProcess(params.id);
      }
    }
    return true;
  })();
  if (!updated) {
    return Response.json(
      { error: 'The article changed while fetching text. Try again.' },
      { status: 409 },
    );
  }
  wakePoller();
  return Response.json({ content: result.content });
};
