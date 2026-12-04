import type { RequestHandler } from './$types';
import {
  MAX_MANUAL_CRAWL_RETRY_BATCH,
  retryFailedArticleCrawls,
} from '#lib/server/feed/job-queue.ts';
import { scheduleNextPoll, wakePoller } from '#lib/server/poller.ts';

export const POST: RequestHandler = async ({ locals, request }) => {
  if (!locals.sessionId) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  let limit = MAX_MANUAL_CRAWL_RETRY_BATCH;
  let feedId: string | undefined;
  if (request) {
    const rawBody = await request.text();
    if (rawBody.trim() !== '') {
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawBody);
      } catch {
        return Response.json(
          { error: 'Invalid request body' },
          { status: 400 },
        );
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return Response.json(
          { error: 'Invalid request body' },
          { status: 400 },
        );
      }
      const candidate = parsed as { limit?: unknown; feedId?: unknown };
      if (candidate.limit !== undefined) {
        if (
          typeof candidate.limit !== 'number' ||
          !Number.isInteger(candidate.limit) ||
          candidate.limit < 1
        ) {
          return Response.json(
            { error: 'limit must be a positive integer' },
            { status: 400 },
          );
        }
        limit = Math.min(MAX_MANUAL_CRAWL_RETRY_BATCH, candidate.limit);
      }
      if (candidate.feedId !== undefined) {
        if (typeof candidate.feedId !== 'string' || !candidate.feedId.trim()) {
          return Response.json(
            { error: 'feedId must be a non-empty string' },
            { status: 400 },
          );
        }
        feedId = candidate.feedId.trim();
      }
    }
  }

  const retried = retryFailedArticleCrawls({
    ...(feedId ? { feedId } : {}),
    limit,
    includePermanent: true,
  });
  if (retried > 0) {
    wakePoller();
  } else {
    scheduleNextPoll();
  }

  return Response.json({
    success: true,
    retried,
    queued: retried,
    queuedCount: retried,
    limit,
  });
};
