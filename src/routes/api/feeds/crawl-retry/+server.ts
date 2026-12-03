import type { RequestHandler } from './$types';
import {
  MAX_MANUAL_CRAWL_RETRY_BATCH,
  retryFailedArticleCrawls,
} from '#lib/server/feed/job-queue.ts';
import { readJsonObject } from '#lib/server/request-body.ts';
import { scheduleNextPoll, wakePoller } from '#lib/server/poller.ts';

export const POST: RequestHandler = async ({ locals, request }) => {
  if (!locals.sessionId) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const body = request ? await readJsonObject(request) : null;
  const feedId =
    typeof body?.feedId === 'string' && body.feedId.trim()
      ? body.feedId.trim()
      : undefined;

  const retried = retryFailedArticleCrawls({
    ...(feedId ? { feedId } : {}),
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
    limit: MAX_MANUAL_CRAWL_RETRY_BATCH,
  });
};
