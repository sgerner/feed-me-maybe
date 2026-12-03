import type { RequestHandler } from './$types';
import {
  MAX_MANUAL_CRAWL_RETRY_BATCH,
  retryFailedArticleCrawls,
} from '#lib/server/feed/job-queue.ts';
import { wakePoller } from '#lib/server/poller.ts';
import { readJsonObject } from '#lib/server/request-body.ts';

export const POST: RequestHandler = async ({ locals, request }) => {
  if (!locals.sessionId) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  let limit = MAX_MANUAL_CRAWL_RETRY_BATCH;
  const contentLength = Number(request.headers.get('content-length') || 0);
  const contentType = request.headers.get('content-type') || '';
  if (contentLength > 0 || contentType.includes('application/json')) {
    const body = await readJsonObject(request);
    if (body?.limit !== undefined) {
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
      limit = Math.min(MAX_MANUAL_CRAWL_RETRY_BATCH, body.limit);
    }
  }

  const { queued, limit: effectiveLimit } = retryFailedArticleCrawls({ limit });
  if (queued > 0) {
    wakePoller();
  }

  return Response.json({
    success: true,
    queued,
    limit: effectiveLimit,
  });
};
