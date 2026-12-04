import type { RequestHandler } from './$types';
import { MIN_CSS_SELECTOR_TEXT_LENGTH } from '#lib/constants/article-extraction.ts';
import { getDb } from '#lib/server/db/index.ts';
import { isArticleEligibleForInteractiveAi } from '#lib/server/ai/eligibility.ts';
import {
  areArticlePromptInputsEquivalent,
  areRankingExcerptsEquivalent,
  hasArticleAnalysisText,
} from '#lib/server/ai/prompts.ts';
import { isAiProcessingConfigured } from '#lib/server/ai/runtime.ts';
import {
  broadcastArticleUpdated,
  fetchArticlePublisherOutcome,
  getArticleCrawlRow,
  updateArticleExtractedContent,
} from '#lib/server/feed/article-crawl.ts';
import { resolveArticleBodyOrigin } from '#lib/server/feed/body-origin.ts';
import {
  ARTICLE_CRAWL_TRANSIENT_COOLDOWN_MS,
  enqueueAiProcess,
  settleArticleCrawlJob,
} from '#lib/server/feed/job-queue.ts';
import { updateHeuristicScore } from '#lib/server/preferences.ts';
import { markArticleForRankingRefresh } from '#lib/server/ranking-freshness.ts';
import { refreshCombinedScore } from '#lib/server/scoring.ts';
import { wakePoller } from '#lib/server/poller.ts';
import { readJsonObject } from '#lib/server/request-body.ts';
import { restoresUserContentIds, stripHtmlToText } from '#lib/utils/format.ts';

const MAX_SSE_ARTICLE_CONTENT_CHARS = 250_000;

export const POST: RequestHandler = async ({
  locals,
  params,
  request,
  url,
}) => {
  if (!locals.sessionId)
    return Response.json({ error: 'Unauthorized' }, { status: 401 });

  let force =
    url?.searchParams.get('force') === '1' ||
    url?.searchParams.get('force') === 'true';
  if (request) {
    const contentLength = request.headers.get('content-length');
    const contentType = request.headers.get('content-type') || '';
    if (
      (contentLength && contentLength !== '0') ||
      contentType.includes('application/json')
    ) {
      const body = await readJsonObject(request);
      if (body && body.force !== undefined) {
        if (typeof body.force !== 'boolean') {
          return Response.json(
            { error: 'force must be a boolean' },
            { status: 400 },
          );
        }
        if (body.force) force = true;
      }
    }
  }

  const db = getDb();
  const article = getArticleCrawlRow(params.id, db);
  if (!article)
    return Response.json({ error: 'Article not found' }, { status: 404 });

  const initialLength = Math.max(
    stripHtmlToText(article.content).length,
    stripHtmlToText(article.summary).length,
  );
  const hasCustomSelector = Boolean(article.feed_css_selector?.trim());

  const { extracted, failure } = await fetchArticlePublisherOutcome(article);
  if (!extracted || !extracted.content.trim()) {
    const freshAfterEmpty = getArticleCrawlRow(params.id, db);
    if (
      freshAfterEmpty?.content &&
      stripHtmlToText(freshAfterEmpty.content).length > initialLength
    ) {
      return Response.json({
        content: freshAfterEmpty.content,
        ...(freshAfterEmpty.image_url
          ? { imageUrl: freshAfterEmpty.image_url }
          : {}),
      });
    }

    if (failure?.retryable === true && failure.error) {
      const failedAt = Date.now();
      settleArticleCrawlJob(params.id, 'failed', {
        feedId: article.feed_id,
        recordIfMissing: true,
        now: failedAt,
        errorMessage: failure.error,
        result: {
          upgraded: false,
          status: 'failed',
          source: 'manual',
          retryable: true,
          permanent: false,
          cooldownUntil: Math.max(
            failedAt + ARTICLE_CRAWL_TRANSIENT_COOLDOWN_MS,
            failure.retryAt ?? 0,
          ),
          ...(failure.retryAt !== undefined
            ? { retryAt: failure.retryAt }
            : {}),
          ...(failure.httpStatus !== undefined
            ? { httpStatus: failure.httpStatus }
            : {}),
        },
      });
      return Response.json(
        {
          error: failure.error,
          retryable: true,
          ...(failure.httpStatus !== undefined
            ? { httpStatus: failure.httpStatus }
            : {}),
          ...(failure.retryAt !== undefined
            ? { retryAt: failure.retryAt }
            : {}),
        },
        { status: 502 },
      );
    }

    return Response.json(
      {
        error:
          failure?.error ||
          (hasCustomSelector
            ? 'Configured CSS selector did not return readable article text. Check the feed’s CSS selector rule.'
            : 'The publisher did not return readable article text.'),
      },
      { status: 422 },
    );
  }

  const selectorMatched = Boolean(extracted.selectorMatched);
  const removedSelectorMatched = Boolean(extracted.removedSelectorMatched);
  const nextPlain = stripHtmlToText(extracted.content);
  const nextLength = nextPlain.length;

  const outcome = db
    .transaction(() => {
      const fresh = getArticleCrawlRow(params.id, db);
      if (!fresh) {
        return { kind: 'not_found' as const };
      }

      const freshContentPlain = stripHtmlToText(fresh.content);
      const freshSummaryPlain = stripHtmlToText(fresh.summary);
      const freshExistingLength = Math.max(
        freshContentPlain.length,
        freshSummaryPlain.length,
      );
      const restoresMissingIds = restoresUserContentIds(
        extracted.content,
        fresh.content,
        freshExistingLength,
      );
      const hasActiveSelectors = Boolean(
        fresh.feed_css_selector?.trim() || fresh.feed_remove_selector?.trim(),
      );
      const allowShorterRefresh =
        nextLength > 0 &&
        (((selectorMatched || removedSelectorMatched) &&
          (force || nextPlain !== freshContentPlain)) ||
          ((force || hasActiveSelectors) &&
            nextLength >= MIN_CSS_SELECTOR_TEXT_LENGTH &&
            nextLength > freshSummaryPlain.length &&
            nextPlain !== freshContentPlain));

      if (
        freshExistingLength > 0 &&
        nextLength <= freshExistingLength &&
        !restoresMissingIds &&
        !allowShorterRefresh
      ) {
        if (fresh.content && freshContentPlain.length > initialLength) {
          return {
            kind: 'concurrent_upgrade' as const,
            content: fresh.content,
            imageUrl: fresh.image_url || undefined,
          };
        }
        const origin = resolveArticleBodyOrigin({
          bodyOrigin: fresh.body_origin,
          summary: fresh.summary,
          content: fresh.content,
        });
        if (hasCustomSelector && (origin === 'empty' || origin === 'summary')) {
          return { kind: 'selector_too_short' as const };
        }
        return { kind: 'already_full_text' as const };
      }

      const commitNow = Date.now();
      const queueAi = isAiProcessingConfigured();
      const isRead = Boolean(fresh.read);
      const isVisible =
        Boolean(fresh.feed_enabled) &&
        fresh.cleared_at == null &&
        !fresh.hidden &&
        !fresh.rejected &&
        !fresh.thumbs_down;
      const aiEligible = isArticleEligibleForInteractiveAi(params.id, db);
      const promptChanged = !areArticlePromptInputsEquivalent(
        {
          title: fresh.title,
          author: fresh.author,
          categories: fresh.categories,
          summary: fresh.summary,
          content: fresh.content,
        },
        {
          title: fresh.title,
          author: fresh.author,
          categories: fresh.categories,
          summary: fresh.summary,
          content: extracted.content,
        },
      );
      const rankingExcerptChanged = !areRankingExcerptsEquivalent(
        fresh.content,
        extracted.content,
      );
      const keepReadyAi =
        fresh.ai_analysis_status === 'ready' && !promptChanged;
      const hasAnalysisText = hasArticleAnalysisText(
        fresh.summary,
        extracted.content,
      );
      const shouldQueueAi =
        aiEligible && queueAi && hasAnalysisText && !keepReadyAi;
      const shouldRefreshRanking =
        !isRead && isVisible && (rankingExcerptChanged || shouldQueueAi);

      const applied = updateArticleExtractedContent(
        params.id,
        {
          content: extracted.content,
          imageUrl: extracted.imageUrl,
          now: commitNow,
          expectedContent: fresh.content,
          clearJev: shouldRefreshRanking,
          clearAiJobs: promptChanged,
          deleteQueuedJevJobs: Boolean(fresh.hidden),
          markReadyAiStale:
            promptChanged && (!fresh.hidden || Boolean(fresh.saved)),
        },
        db,
      );
      if (!applied) {
        return { kind: 'conflict' as const };
      }

      settleArticleCrawlJob(params.id, 'completed', {
        feedId: fresh.feed_id,
        now: commitNow,
        recordIfMissing: true,
        result: {
          upgraded: true,
          status: 'upgraded',
          source: 'manual',
          ...(selectorMatched ? { selectorMatched: true } : {}),
        },
      });
      updateHeuristicScore(params.id);
      refreshCombinedScore(params.id);

      if (shouldRefreshRanking) {
        markArticleForRankingRefresh(params.id, undefined, commitNow);
      }
      if (shouldQueueAi) {
        db.prepare(
          `UPDATE article_ai_metadata
           SET analysis_status = 'pending',
               analysis_error = '',
               processed_at = NULL
           WHERE article_id = ?
             AND analysis_status IN ('failed', 'skipped')`,
        ).run(params.id);
        enqueueAiProcess(params.id, {
          feedId: fresh.feed_id,
          now: commitNow,
          interactive: true,
        });
      }
      return {
        kind: 'upgraded' as const,
        feedId: fresh.feed_id,
        imageUrl: extracted.imageUrl || fresh.image_url || undefined,
        shouldWake: shouldRefreshRanking || shouldQueueAi,
      };
    })
    .immediate();

  if (outcome.kind === 'not_found') {
    return Response.json({ error: 'Article not found' }, { status: 404 });
  }
  if (outcome.kind === 'conflict') {
    return Response.json(
      { error: 'The article changed while fetching text. Try again.' },
      { status: 409 },
    );
  }
  if (outcome.kind === 'concurrent_upgrade') {
    return Response.json({
      content: outcome.content,
      ...(outcome.imageUrl ? { imageUrl: outcome.imageUrl } : {}),
    });
  }
  if (outcome.kind === 'selector_too_short') {
    return Response.json(
      {
        error:
          'Configured CSS selector did not return more text than the feed summary. Check the feed’s CSS selector rule.',
        alreadyFullText: false,
      },
      { status: 422 },
    );
  }
  if (outcome.kind === 'already_full_text') {
    return Response.json(
      {
        error:
          'The publisher did not return more text than is already available.',
        alreadyFullText: true,
      },
      { status: 422 },
    );
  }

  broadcastArticleUpdated({
    articleId: params.id,
    feedId: outcome.feedId,
    status: 'upgraded',
    upgraded: true,
    ...(extracted.content.length <= MAX_SSE_ARTICLE_CONTENT_CHARS
      ? { content: extracted.content }
      : {}),
    ...(outcome.imageUrl ? { imageUrl: outcome.imageUrl } : {}),
    bodyOrigin: 'crawled',
  });
  if (outcome.shouldWake) {
    wakePoller();
  }
  return Response.json({
    content: extracted.content,
    ...(extracted.imageUrl ? { imageUrl: extracted.imageUrl } : {}),
  });
};
