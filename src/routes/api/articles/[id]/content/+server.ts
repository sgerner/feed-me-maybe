import type { RequestHandler } from './$types';
import { MIN_CSS_SELECTOR_TEXT_LENGTH } from '#lib/constants/article-extraction.ts';
import { hasArticleAnalysisText } from '#lib/server/ai/prompts.ts';
import { isAiProcessingConfigured } from '#lib/server/ai/runtime.ts';
import * as archiveModule from '#lib/server/archive.ts';
import type { PublisherFetchFailure } from '#lib/server/archive.ts';
import { getDb } from '#lib/server/db/index.ts';
import {
  fetchArticlePublisherContent,
  getArticleCrawlRow,
  updateArticleExtractedContent,
} from '#lib/server/feed/article-crawl.ts';
import {
  enqueueAiProcess,
  enqueueJevProcess,
  settleArticleCrawlJob,
} from '#lib/server/feed/job-queue.ts';
import { refreshRankingAfterProfileMutation } from '#lib/server/ranking-freshness.ts';
import { broadcast } from '#lib/server/realtime.ts';
import { wakePoller } from '#lib/server/poller.ts';
import { restoresUserContentIds, stripHtmlToText } from '#lib/utils/format.ts';

const MAX_SSE_ARTICLE_CONTENT_CHARS = 250_000;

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

  const now = Date.now();
  let result: Awaited<ReturnType<typeof fetchArticlePublisherContent>> = null;
  let failure: PublisherFetchFailure | null = null;
  try {
    if (
      'capturePublisherFetchFailure' in archiveModule &&
      typeof archiveModule.capturePublisherFetchFailure === 'function'
    ) {
      const captured = await archiveModule.capturePublisherFetchFailure(() =>
        fetchArticlePublisherContent(article),
      );
      result = captured.value;
      failure = captured.failure;
    } else {
      result = await fetchArticlePublisherContent(article);
    }
  } catch (err) {
    if (
      err instanceof Error &&
      (err.name === 'PublisherFetchError' || 'retryable' in err)
    ) {
      const fetchErr = err as Error & {
        retryable?: boolean;
        permanent?: boolean;
        httpStatus?: number;
        retryAt?: number;
        ssrfBlocked?: boolean;
      };
      failure = {
        error: fetchErr.message,
        retryable: Boolean(fetchErr.retryable),
        permanent: Boolean(fetchErr.permanent),
        httpStatus: fetchErr.httpStatus,
        retryAt: fetchErr.retryAt,
        ssrfBlocked: fetchErr.ssrfBlocked,
        cause: err,
      };
    }
    result = null;
  }

  if (!result) {
    if (!force) {
      const concurrent = getArticleCrawlRow(params.id, db);
      if (
        concurrent?.content &&
        concurrent.content !== article.content &&
        (concurrent.body_origin === 'crawled' ||
          stripHtmlToText(concurrent.content).length >
            stripHtmlToText(concurrent.summary).length)
      ) {
        return Response.json({
          content: concurrent.content,
          ...(concurrent.image_url ? { imageUrl: concurrent.image_url } : {}),
        });
      }
    }
    return Response.json(
      {
        error:
          failure?.error ||
          'The publisher did not return readable article text.',
      },
      { status: failure?.retryable ? 502 : 422 },
    );
  }

  const existingPlain = stripHtmlToText(article.content);
  const summaryPlain = stripHtmlToText(article.summary);
  const existingLength = Math.max(existingPlain.length, summaryPlain.length);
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
    if (!force) {
      const concurrent = getArticleCrawlRow(params.id, db);
      if (
        concurrent?.content &&
        concurrent.content !== article.content &&
        (concurrent.body_origin === 'crawled' ||
          stripHtmlToText(concurrent.content).length >
            stripHtmlToText(concurrent.summary).length)
      ) {
        return Response.json({
          content: concurrent.content,
          ...(concurrent.image_url ? { imageUrl: concurrent.image_url } : {}),
        });
      }
    }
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
  const txOutcome = db
    .transaction(() => {
      const fresh = getArticleCrawlRow(params.id, db);
      if (!fresh) {
        return { status: 'not_found' as const };
      }

      const freshExistingPlain = stripHtmlToText(fresh.content);
      const freshSummaryPlain = stripHtmlToText(fresh.summary);
      const freshExistingLength = Math.max(
        freshExistingPlain.length,
        freshSummaryPlain.length,
      );
      const freshRestoresMissingIds = restoresUserContentIds(
        result.content,
        fresh.content,
        freshExistingLength,
      );
      const freshAllowShorter = Boolean(
        (result.selectorMatched &&
          (force || nextPlain !== freshExistingPlain)) ||
        (force &&
          nextLength >= MIN_CSS_SELECTOR_TEXT_LENGTH &&
          nextLength > freshSummaryPlain.length &&
          nextPlain !== freshExistingPlain),
      );

      if (
        fresh.content !== article.content &&
        !force &&
        (fresh.body_origin === 'crawled' ||
          freshExistingPlain.length > freshSummaryPlain.length) &&
        freshExistingPlain.length >= nextLength &&
        !freshRestoresMissingIds &&
        !freshAllowShorter
      ) {
        settleArticleCrawlJob(params.id, 'completed', {
          feedId: fresh.feed_id,
          now,
          result: { upgraded: true, source: 'concurrent_crawl' },
        });
        return {
          status: 'concurrent_upgrade' as const,
          feedId: fresh.feed_id,
          content: fresh.content || '',
          imageUrl: fresh.image_url || '',
        };
      }

      if (
        freshExistingLength > 0 &&
        nextLength <= freshExistingLength &&
        !freshRestoresMissingIds &&
        !freshAllowShorter
      ) {
        return { status: 'already_full_text' as const };
      }

      const nextImageUrl =
        fresh.image_url?.trim() || result.imageUrl?.trim() || '';
      const applied = updateArticleExtractedContent(
        params.id,
        {
          content: result.content,
          imageUrl: result.imageUrl,
          now,
          clearJev: true,
          expectedContent: fresh.content,
          resetAiMetadata: queueAi,
        },
        db,
      );
      if (!applied) {
        return { status: 'conflict' as const };
      }

      settleArticleCrawlJob(params.id, 'completed', {
        feedId: fresh.feed_id,
        recordIfMissing: true,
        now,
        result: { upgraded: true, source: 'manual' },
      });
      refreshRankingAfterProfileMutation(params.id, { wakePoller: false });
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
  if (txOutcome.status === 'conflict') {
    return Response.json(
      { error: 'The article changed while fetching text. Try again.' },
      { status: 409 },
    );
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
