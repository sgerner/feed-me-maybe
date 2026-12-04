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

  let feedId: string | undefined;
  let limit = MAX_MANUAL_CRAWL_RETRY_BATCH;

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
      const body = parsed as { feedId?: unknown; limit?: unknown };
      if (typeof body.feedId === 'string' && body.feedId.trim()) {
        feedId = body.feedId.trim();
      }
      if (body.limit !== undefined) {
        if (
          typeof body.limit !== 'number' ||
          !Number.isInteger(body.limit) ||
          body.limit < 1
        ) {
          return Response.json(
            { error: 'limit must be a positive integer' },
            { status: 400 },
          );
        }
        limit = Math.min(body.limit, MAX_MANUAL_CRAWL_RETRY_BATCH);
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
