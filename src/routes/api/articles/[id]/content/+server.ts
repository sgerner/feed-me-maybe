import type { RequestHandler } from './$types';
import { MIN_CSS_SELECTOR_TEXT_LENGTH } from '#lib/constants/article-extraction.ts';
import { hasArticleAnalysisText } from '#lib/server/ai/prompts.ts';
import { isAiProcessingConfigured } from '#lib/server/ai/runtime.ts';
import { getDb } from '#lib/server/db/index.ts';
import {
  fetchArticlePublisherContentWithDiagnostics,
  getArticleCrawlRow,
  updateArticleExtractedContent,
} from '#lib/server/feed/article-crawl.ts';
import {
  enqueueAiProcess,
  enqueueJevProcess,
  settleArticleCrawlJob,
} from '#lib/server/feed/job-queue.ts';
import { wakePoller } from '#lib/server/poller.ts';
import { refreshRankingAfterProfileMutations } from '#lib/server/ranking-freshness.ts';
import { broadcast } from '#lib/server/realtime.ts';
import { restoresUserContentIds, stripHtmlToText } from '#lib/utils/format.ts';

async function parseOptionalForceBody(
  request: Request | undefined,
): Promise<{ ok: true; force: boolean } | { ok: false; error: string }> {
  if (!request) return { ok: true, force: false };
  const raw = await request.text();
  if (!raw.trim()) return { ok: true, force: false };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, error: 'Invalid request body' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: 'Invalid request body' };
  }
  return {
    ok: true,
    force: (parsed as { force?: unknown }).force === true,
  };
}

export const POST: RequestHandler = async ({ locals, params, request }) => {
  if (!locals.sessionId) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const bodyResult = await parseOptionalForceBody(request);
  if (!bodyResult.ok) {
    return Response.json({ error: bodyResult.error }, { status: 400 });
  }
  const { force } = bodyResult;

  const db = getDb();
  const article = getArticleCrawlRow(params.id, db);
  if (!article) {
    return Response.json({ error: 'Article not found' }, { status: 404 });
  }

  const existingPlain = stripHtmlToText(article.content);
  const summaryPlain = stripHtmlToText(article.summary);
  const existingLength = Math.max(existingPlain.length, summaryPlain.length);

  const now = Date.now();
  const { value: result, failure } =
    await fetchArticlePublisherContentWithDiagnostics(article, { now });

  if (!result) {
    if (!force) {
      const freshAfterFailure = getArticleCrawlRow(params.id, db);
      if (
        freshAfterFailure &&
        freshAfterFailure.content !== article.content &&
        freshAfterFailure.body_origin === 'crawled' &&
        stripHtmlToText(freshAfterFailure.content).length > existingLength
      ) {
        return Response.json({
          content: freshAfterFailure.content || '',
          imageUrl: freshAfterFailure.image_url || '',
        });
      }
    }

    const headers: Record<string, string> = {};
    if (
      failure?.retryable &&
      typeof failure.retryAt === 'number' &&
      Number.isFinite(failure.retryAt) &&
      failure.retryAt > now
    ) {
      headers['Retry-After'] = String(
        Math.max(1, Math.ceil((failure.retryAt - now) / 1000)),
      );
    }

    return Response.json(
      {
        error:
          failure?.error ||
          'The publisher did not return readable article text.',
      },
      {
        status: failure?.retryable ? 502 : 422,
        headers,
      },
    );
  }

  const nextPlain = stripHtmlToText(result.content);
  const nextLength = nextPlain.length;
  const restoresMissingIds = restoresUserContentIds(
    result.content,
    article.content,
    existingLength,
  );
  const allowShorterReplacement = Boolean(
    (result.selectorMatched && (force || nextPlain !== existingPlain)) ||
    (force &&
      nextLength >= MIN_CSS_SELECTOR_TEXT_LENGTH &&
      nextLength > summaryPlain.length &&
      nextPlain !== existingPlain),
  );

  if (
    existingLength > 0 &&
    nextLength <= existingLength &&
    !restoresMissingIds &&
    !allowShorterReplacement
  ) {
    return Response.json(
      {
        error:
          'The publisher did not return more text than is already available.',
        alreadyFullText: true,
      },
      { status: 422 },
    );
  }

  const queueAi = isAiProcessingConfigured();
  const txResult = db
    .transaction(() => {
      const fresh = getArticleCrawlRow(params.id, db);
      if (!fresh) return { status: 'not_found' as const };

      if (
        fresh.content !== article.content &&
        fresh.body_origin === 'crawled' &&
        !force &&
        stripHtmlToText(fresh.content).length >= nextLength
      ) {
        return {
          status: 'concurrent_upgrade' as const,
          content: fresh.content || '',
          imageUrl: fresh.image_url || '',
        };
      }

      const applied = updateArticleExtractedContent(
        params.id,
        {
          content: result.content,
          imageUrl: result.imageUrl,
          now,
          clearJev: true,
          expectedContent: fresh.content,
          resetAiMetadata: true,
        },
        db,
      );
      if (!applied) return { status: 'conflict' as const };

      const nextImageUrl =
        fresh.image_url?.trim() || result.imageUrl?.trim() || '';

      settleArticleCrawlJob(params.id, 'completed', {
        feedId: fresh.feed_id,
        recordIfMissing: true,
        now,
        result: { upgraded: true, source: 'manual' },
      });
      refreshRankingAfterProfileMutations([params.id], { wakePoller: false });
      if (queueAi && hasArticleAnalysisText(fresh.summary, result.content)) {
        enqueueAiProcess(params.id, { feedId: fresh.feed_id, now });
      } else if (
        fresh.cleared_at == null &&
        !fresh.hidden &&
        !fresh.rejected &&
        !fresh.thumbs_down
      ) {
        enqueueJevProcess(params.id, { feedId: fresh.feed_id, now });
      }
      return {
        status: 'updated' as const,
        feedId: fresh.feed_id,
        content: result.content,
        imageUrl: nextImageUrl,
      };
    })
    .immediate();

  if (txResult.status === 'not_found') {
    return Response.json({ error: 'Article not found' }, { status: 404 });
  }
  if (txResult.status === 'conflict') {
    return Response.json(
      { error: 'The article changed while fetching text. Try again.' },
      { status: 409 },
    );
  }
  if (txResult.status === 'concurrent_upgrade') {
    return Response.json({
      content: txResult.content,
      imageUrl: txResult.imageUrl,
    });
  }

  broadcast('article_updated', {
    articleId: params.id,
    feedId: txResult.feedId,
    status: 'upgraded',
    upgraded: true,
    content: txResult.content,
    imageUrl: txResult.imageUrl,
  });
  wakePoller();
  return Response.json({
    content: txResult.content,
    imageUrl: txResult.imageUrl,
  });
};
