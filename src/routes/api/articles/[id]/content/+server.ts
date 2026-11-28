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
import { broadcast } from '#lib/server/realtime.ts';
import { wakePoller } from '#lib/server/poller.ts';

const MAX_SSE_ARTICLE_CONTENT_CHARS = 250_000;

export const POST: RequestHandler = async ({ locals, params }) => {
  if (!locals.sessionId)
    return Response.json({ error: 'Unauthorized' }, { status: 401 });

  const db = getDb();
  const article = db
    .prepare(
      `
    SELECT a.feed_id, a.url, a.external_url, a.content, a.summary, a.image_url, f.use_proxy, f.css_selector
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
        image_url: string | null;
        use_proxy: number;
        css_selector: string | null;
      }
    | undefined;
  if (!article)
    return Response.json({ error: 'Article not found' }, { status: 404 });

  const plainText = (content: string | null | undefined) =>
    (content || '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  const textLength = (content: string | null | undefined) =>
    plainText(content).length;
  const countUserContentIds = (html: string | null | undefined) =>
    (html?.match(/\bid="user-content-/gi) ?? []).length;

  let result: Awaited<ReturnType<typeof fetchPublisherArticle>> = null;
  try {
    result = await fetchPublisherArticle(
      article.external_url || article.url,
      article.use_proxy ? getConfiguredProxyBaseUrl() : undefined,
      article.css_selector || undefined,
    );
  } catch {
    result = null;
  }

  if (!result?.content) {
    const concurrent = db
      .prepare('SELECT content, summary FROM articles WHERE id = ?')
      .get(params.id) as
      { content: string | null; summary: string | null } | undefined;
    if (
      concurrent?.content &&
      concurrent.content !== article.content &&
      textLength(concurrent.content) > textLength(concurrent.summary)
    ) {
      return Response.json({ content: concurrent.content });
    }
    return Response.json(
      { error: 'The publisher did not return readable article text.' },
      { status: 422 },
    );
  }

  const nextLength = textLength(result.content);
  const txOutcome = db
    .transaction(() => {
      const fresh = db
        .prepare(
          'SELECT feed_id, content, summary, image_url FROM articles WHERE id = ?',
        )
        .get(params.id) as
        | {
            feed_id: string;
            content: string | null;
            summary: string | null;
            image_url: string | null;
          }
        | undefined;
      if (!fresh) {
        return { status: 'not_found' as const };
      }

      const freshExistingLength = Math.max(
        textLength(fresh.content),
        textLength(fresh.summary),
      );
      const freshRestoresMissingIds =
        nextLength === freshExistingLength &&
        plainText(result.content) === plainText(fresh.content) &&
        countUserContentIds(result.content) >
          countUserContentIds(fresh.content);

      if (
        freshExistingLength > 0 &&
        nextLength <= freshExistingLength &&
        !freshRestoresMissingIds
      ) {
        const concurrentUpgraded =
          fresh.content !== article.content &&
          Boolean(fresh.content) &&
          textLength(fresh.content) > textLength(fresh.summary);
        if (concurrentUpgraded && fresh.content) {
          settleArticleCrawlJob(params.id, 'completed', {
            feedId: fresh.feed_id,
            result: { upgraded: true, source: 'concurrent_crawl' },
          });
          return {
            status: 'kept_longer' as const,
            feedId: fresh.feed_id,
            content: fresh.content,
            imageUrl: fresh.image_url || '',
          };
        }
        return { status: 'already_full_text' as const };
      }

      const nextImageUrl =
        fresh.image_url?.trim() || result.imageUrl?.trim() || '';
      db.prepare(
        "UPDATE articles SET content = ?, image_url = COALESCE(NULLIF(image_url, ''), ?), updated_at = ? WHERE id = ?",
      ).run(result.content, result.imageUrl ?? null, Date.now(), params.id);
      db.prepare(
        `UPDATE article_ai_metadata
         SET analysis_status = 'pending', analysis_error = '', processed_at = NULL
         WHERE article_id = ?`,
      ).run(params.id);
      settleArticleCrawlJob(params.id, 'completed', {
        feedId: fresh.feed_id,
        result: { upgraded: true, source: 'manual' },
      });
      refreshRankingAfterProfileMutation(params.id);
      if (isAiProcessingConfigured()) {
        enqueueAiProcess(params.id);
      }
      return {
        status: 'upgraded' as const,
        feedId: fresh.feed_id,
        content: result.content,
        imageUrl: nextImageUrl,
      };
    })
    .immediate();

  if (txOutcome.status === 'not_found') {
    return Response.json({ error: 'Article not found' }, { status: 404 });
  }
  if (txOutcome.status === 'already_full_text') {
    return Response.json(
      {
        error:
          'The publisher did not return more text than is already available.',
        alreadyFullText: true,
      },
      { status: 422 },
    );
  }

  broadcast('article_updated', {
    articleId: params.id,
    feedId: txOutcome.feedId,
    status: 'upgraded',
    upgraded: true,
    ...(txOutcome.content.length <= MAX_SSE_ARTICLE_CONTENT_CHARS
      ? { content: txOutcome.content }
      : {}),
    ...(txOutcome.imageUrl ? { imageUrl: txOutcome.imageUrl } : {}),
  });
  if (txOutcome.status === 'upgraded') {
    wakePoller();
  }
  return Response.json({
    content: txOutcome.content,
    ...(txOutcome.imageUrl ? { imageUrl: txOutcome.imageUrl } : {}),
  });
};
