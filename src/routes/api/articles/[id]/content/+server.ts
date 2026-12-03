import type { RequestHandler } from './$types';
import type { PublisherFetchFailureDetails } from '#lib/server/archive.ts';
import { getDb } from '#lib/server/db/index.ts';
import { isAiProcessingConfigured } from '#lib/server/ai/runtime.ts';
import {
  asPublisherFetchError,
  captureArticlePublisherContent,
  getArticleCrawlRow,
  updateArticleExtractedContent,
} from '#lib/server/feed/article-crawl.ts';
import {
  ARTICLE_CRAWL_JOB_TYPE,
  ARTICLE_CRAWL_TRANSIENT_COOLDOWN_MS,
  enqueueAiProcess,
  settleArticleCrawlJob,
} from '#lib/server/feed/job-queue.ts';
import { refreshRankingAfterProfileMutation } from '#lib/server/ranking-freshness.ts';
import { broadcast } from '#lib/server/realtime.ts';
import { wakePoller } from '#lib/server/poller.ts';
import { readJsonObject } from '#lib/server/request-body.ts';
import { restoresUserContentIds, stripHtmlToText } from '#lib/utils/format.ts';

const MAX_SSE_ARTICLE_CONTENT_CHARS = 250_000;

function hasActiveRetryCrawlJob(
  db: ReturnType<typeof getDb>,
  articleId: string,
): boolean {
  return Boolean(
    db
      .prepare(
        `
          SELECT 1 FROM jobs
          WHERE type = ?
            AND status IN ('queued', 'processing')
            AND attempts > 0
            AND CASE WHEN json_valid(payload) = 1
                     THEN json_extract(payload, '$.articleId') END = ?
          LIMIT 1
        `,
      )
      .get(ARTICLE_CRAWL_JOB_TYPE, articleId),
  );
}

export const POST: RequestHandler = async ({ locals, params, request }) => {
  if (!locals.sessionId)
    return Response.json({ error: 'Unauthorized' }, { status: 401 });

  const body = request ? await readJsonObject(request) : null;
  const force = body?.force === true;

  const db = getDb();
  const article = getArticleCrawlRow(params.id, db);
  if (!article)
    return Response.json({ error: 'Article not found' }, { status: 404 });

  let result: Awaited<
    ReturnType<typeof captureArticlePublisherContent>
  >['extracted'];
  let capturedFailure: PublisherFetchFailureDetails | null;
  try {
    const captured = await captureArticlePublisherContent(article);
    result = captured.extracted;
    capturedFailure = captured.failure;
  } catch (error) {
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

    const message =
      error instanceof Error && error.message
        ? error.message
        : 'Failed to fetch article from publisher.';
    if (!hasActiveRetryCrawlJob(db, params.id)) {
      const now = Date.now();
      const publisherErr = asPublisherFetchError(error);
      const retryable = publisherErr ? publisherErr.retryable : true;
      const retryAt = publisherErr ? publisherErr.retryAt : undefined;
      const httpStatus = publisherErr ? publisherErr.httpStatus : undefined;
      settleArticleCrawlJob(params.id, 'failed', {
        feedId: article.feed_id,
        errorMessage: message,
        recordIfMissing: true,
        now,
        result: {
          upgraded: false,
          status: 'failed',
          source: 'manual',
          retryable,
          permanent: !retryable,
          ...(retryable
            ? {
                cooldownUntil: Math.max(
                  now + ARTICLE_CRAWL_TRANSIENT_COOLDOWN_MS,
                  retryAt ?? 0,
                ),
              }
            : {}),
          ...(retryAt !== undefined ? { retryAt } : {}),
          ...(httpStatus !== undefined ? { httpStatus } : {}),
        },
      });
    }
    return Response.json({ error: message }, { status: 502 });
  }

  if (!result) {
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

    if (capturedFailure && !hasActiveRetryCrawlJob(db, params.id)) {
      settleArticleCrawlJob(params.id, 'failed', {
        feedId: article.feed_id,
        errorMessage: capturedFailure.error,
        recordIfMissing: true,
        result: {
          upgraded: false,
          status: 'failed',
          source: 'manual',
          retryable: capturedFailure.retryable,
          permanent: !capturedFailure.retryable,
          ...(capturedFailure.httpStatus !== undefined
            ? { httpStatus: capturedFailure.httpStatus }
            : {}),
          ...(capturedFailure.ssrfBlocked ? { ssrfBlocked: true } : {}),
        },
      });
    }
    return Response.json(
      { error: 'The publisher did not return readable article text.' },
      { status: 422 },
    );
  }

  const nextPlain = stripHtmlToText(result.content);
  const nextLength = nextPlain.length;
  const txOutcome = db
    .transaction(() => {
      const fresh = getArticleCrawlRow(params.id, db);
      if (!fresh) {
        return { status: 'not_found' as const };
      }

      const freshSummaryLength = stripHtmlToText(fresh.summary).length;
      const freshExistingPlain = stripHtmlToText(fresh.content);
      const freshExistingLength = Math.max(
        freshExistingPlain.length,
        freshSummaryLength,
      );
      const trimmedSelector = fresh.feed_css_selector?.trim() || '';
      const selectorMatched =
        result.selectorMatched ?? Boolean(trimmedSelector);
      const freshRestoresMissingIds = restoresUserContentIds(
        result.content,
        fresh.content,
        freshExistingLength,
      );
      const allowShorterRefresh =
        nextLength > 0 &&
        ((selectorMatched && (force || nextPlain !== freshExistingPlain)) ||
          (force && nextLength > freshSummaryLength));

      if (
        freshExistingLength > 0 &&
        nextLength <= freshExistingLength &&
        !freshRestoresMissingIds &&
        !allowShorterRefresh
      ) {
        const concurrentUpgraded =
          fresh.content !== article.content &&
          Boolean(fresh.content) &&
          (fresh.body_origin === 'crawled' ||
            freshExistingPlain.length > freshSummaryLength);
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
            contentChanged: false,
          };
        }

        settleArticleCrawlJob(params.id, 'completed', {
          feedId: fresh.feed_id,
          result: { upgraded: false, status: 'unchanged', source: 'manual' },
        });
        return { status: 'already_full_text' as const };
      }

      const contentChanged = result.content !== (fresh.content ?? '');
      const nextImageUrl =
        fresh.image_url?.trim() || result.imageUrl?.trim() || '';
      updateArticleExtractedContent(
        params.id,
        {
          content: result.content,
          bodyOrigin: 'crawled',
          imageUrl: result.imageUrl,
          clearJev: contentChanged,
          resetAiMetadata: contentChanged,
        },
        db,
      );
      settleArticleCrawlJob(params.id, 'completed', {
        feedId: fresh.feed_id,
        result: { upgraded: contentChanged, source: 'manual' },
        recordIfMissing: true,
      });
      if (contentChanged) {
        refreshRankingAfterProfileMutation(params.id);
        if (isAiProcessingConfigured()) {
          enqueueAiProcess(params.id, { feedId: fresh.feed_id });
        }
      }
      return {
        status: 'upgraded' as const,
        feedId: fresh.feed_id,
        content: result.content,
        imageUrl: nextImageUrl,
        contentChanged,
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
    ...(force ? { forced: true } : {}),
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
