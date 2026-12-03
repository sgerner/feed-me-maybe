import type { RequestHandler } from './$types';
import {
  MIN_EXTRACTED_ARTICLE_TEXT_LENGTH,
  MIN_FORCED_CSS_SELECTOR_TEXT_LENGTH,
} from '#lib/constants/article-extraction.ts';
import { hasArticleAnalysisText } from '#lib/server/ai/prompts.ts';
import { isAiProcessingConfigured } from '#lib/server/ai/runtime.ts';
import { getDb } from '#lib/server/db/index.ts';
import {
  capturePublisherFetchFailure,
  type PublisherFetchFailure,
} from '#lib/server/publisher-fetch-context.ts';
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
import { SafeFetchError } from '#lib/server/network.ts';
import { wakePoller } from '#lib/server/poller.ts';
import { refreshRankingAfterProfileMutation } from '#lib/server/ranking-freshness.ts';
import { broadcast } from '#lib/server/realtime.ts';
import { readJsonObject } from '#lib/server/request-body.ts';
import { restoresUserContentIds, stripHtmlToText } from '#lib/utils/format.ts';

const MAX_SSE_ARTICLE_CONTENT_CHARS = 250_000;

function isPublisherFetchErrorLike(
  error: unknown,
): error is Error & { retryable: boolean } {
  return (
    error instanceof Error &&
    error.name === 'PublisherFetchError' &&
    typeof (error as { retryable?: unknown }).retryable === 'boolean'
  );
}

export const POST: RequestHandler = async ({ locals, params, request }) => {
  if (!locals.sessionId) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const body = request ? await readJsonObject(request) : null;
  const force = body?.force === true;

  const db = getDb();
  const article = getArticleCrawlRow(params.id, db);
  if (!article) {
    return Response.json({ error: 'Article not found' }, { status: 404 });
  }

  let result: Awaited<ReturnType<typeof fetchArticlePublisherContent>> = null;
  let capturedFailure: PublisherFetchFailure | null = null;
  let thrownFailure: { message: string; retryable: boolean } | null = null;

  try {
    const captured = await capturePublisherFetchFailure(() =>
      fetchArticlePublisherContent(
        article,
        force ? { force: true } : undefined,
      ),
    );
    result = captured.value;
    capturedFailure = captured.failure;
  } catch (error) {
    const retryable = isPublisherFetchErrorLike(error)
      ? error.retryable
      : error instanceof SafeFetchError
        ? error.code === 'dns_failure'
        : true;
    const message =
      error instanceof Error && error.message
        ? error.message
        : 'Failed to fetch article from publisher.';
    thrownFailure = { message, retryable };
  }

  if (!result) {
    const concurrent = getArticleCrawlRow(params.id, db);
    if (
      concurrent?.content &&
      concurrent.content !== article.content &&
      stripHtmlToText(concurrent.content).length >
        stripHtmlToText(concurrent.summary).length
    ) {
      return Response.json({
        content: concurrent.content,
        ...(concurrent.image_url ? { imageUrl: concurrent.image_url } : {}),
      });
    }
    if (thrownFailure) {
      return Response.json(
        { error: thrownFailure.message },
        { status: thrownFailure.retryable ? 502 : 422 },
      );
    }
    if (capturedFailure?.retryable) {
      return Response.json({ error: capturedFailure.error }, { status: 502 });
    }
    return Response.json(
      { error: 'The publisher did not return readable article text.' },
      { status: 422 },
    );
  }

  const nextPlain = stripHtmlToText(result.content);
  const nextLength = nextPlain.length;
  const hasCustomSelector = Boolean(article.feed_css_selector?.trim());
  const selectorMatched = result.selectorMatched === true;

  const txOutcome = db
    .transaction(() => {
      const fresh = getArticleCrawlRow(params.id, db);
      if (!fresh) {
        return { status: 'not_found' as const };
      }

      const freshContentPlain = stripHtmlToText(fresh.content);
      const freshSummaryPlain = stripHtmlToText(fresh.summary);
      const freshExistingLength = Math.max(
        freshContentPlain.length,
        freshSummaryPlain.length,
      );
      const freshRestoresMissingIds = restoresUserContentIds(
        result.content,
        fresh.content,
        freshExistingLength,
      );
      const allowShorterRefresh =
        nextLength > 0 &&
        ((selectorMatched &&
          nextLength >= MIN_FORCED_CSS_SELECTOR_TEXT_LENGTH &&
          (force || nextPlain !== freshContentPlain)) ||
          (force &&
            nextLength > freshSummaryPlain.length &&
            nextPlain !== freshContentPlain));

      if (
        freshExistingLength > 0 &&
        nextLength <= freshExistingLength &&
        !freshRestoresMissingIds &&
        !allowShorterRefresh
      ) {
        const concurrentUpgraded =
          fresh.content !== article.content &&
          Boolean(fresh.content) &&
          freshContentPlain.length > freshSummaryPlain.length;
        if (concurrentUpgraded && fresh.content) {
          settleArticleCrawlJob(params.id, 'completed', {
            feedId: fresh.feed_id,
            recordIfMissing: true,
            result: { upgraded: true, source: 'concurrent_crawl' },
          });
          return {
            status: 'kept_longer' as const,
            feedId: fresh.feed_id,
            content: fresh.content,
            imageUrl: fresh.image_url || '',
          };
        }

        const alreadyHasFullBody =
          freshContentPlain.length > freshSummaryPlain.length &&
          nextPlain === freshContentPlain;
        if (hasCustomSelector && !selectorMatched && !alreadyHasFullBody) {
          return { status: 'selector_shorter_than_summary' as const };
        }
        settleArticleCrawlJob(params.id, 'completed', {
          feedId: fresh.feed_id,
          result: { upgraded: false, status: 'unchanged', source: 'manual' },
        });
        return { status: 'already_full_text' as const };
      }

      if (
        hasCustomSelector &&
        !selectorMatched &&
        !allowShorterRefresh &&
        !freshRestoresMissingIds &&
        nextLength < MIN_EXTRACTED_ARTICLE_TEXT_LENGTH
      ) {
        return { status: 'selector_too_short' as const };
      }

      const contentChanged = result.content !== (fresh.content ?? '');
      const nextImageUrl =
        fresh.image_url?.trim() || result.imageUrl?.trim() || '';
      updateArticleExtractedContent(
        params.id,
        {
          content: result.content,
          imageUrl: result.imageUrl,
          resetAiMetadata: contentChanged,
        },
        db,
      );
      settleArticleCrawlJob(params.id, 'completed', {
        feedId: fresh.feed_id,
        recordIfMissing: true,
        result: { upgraded: contentChanged, source: 'manual' },
      });
      if (contentChanged) {
        refreshRankingAfterProfileMutation(params.id);
        if (isAiProcessingConfigured()) {
          enqueueAiProcess(params.id);
        } else if (hasArticleAnalysisText(fresh.summary, result.content)) {
          enqueueJevProcess(params.id);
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
  if (txOutcome.status === 'selector_shorter_than_summary') {
    return Response.json(
      {
        error:
          'Extracted text was shorter than the feed summary. Check the feed CSS selector or try again.',
        alreadyFullText: false,
      },
      { status: 422 },
    );
  }
  if (txOutcome.status === 'selector_too_short') {
    return Response.json(
      {
        error:
          'The configured CSS selector matched too little article text. Check the selector or try again.',
        alreadyFullText: false,
      },
      { status: 422 },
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
  if (txOutcome.status === 'upgraded' && txOutcome.contentChanged) {
    wakePoller();
  }
  return Response.json({
    content: txOutcome.content,
    ...(txOutcome.imageUrl ? { imageUrl: txOutcome.imageUrl } : {}),
  });
};
