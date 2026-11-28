import type { RequestHandler } from './$types';
import {
  MAX_MANUAL_CRAWL_RETRY_BATCH,
  retryFailedArticleCrawls,
} from '#lib/server/feed/job-queue.ts';
import { wakePoller } from '#lib/server/poller.ts';

export const POST: RequestHandler = async ({ request, locals }) => {
  if (!locals.sessionId) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  let limit = MAX_MANUAL_CRAWL_RETRY_BATCH;
  const rawBody = await request.text();
  if (rawBody.trim() !== '') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      return Response.json({ error: 'Invalid request body' }, { status: 400 });
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return Response.json({ error: 'Invalid request body' }, { status: 400 });
    }
    const requestedLimit = (parsed as { limit?: unknown }).limit;
    if (requestedLimit !== undefined) {
      if (
        typeof requestedLimit !== 'number' ||
        !Number.isInteger(requestedLimit) ||
        requestedLimit < 1
      ) {
        return Response.json(
          { error: 'limit must be a positive integer' },
          { status: 400 },
        );
      }
      limit = Math.min(MAX_MANUAL_CRAWL_RETRY_BATCH, requestedLimit);
    }
  }

  const result = retryFailedArticleCrawls({ limit });
  if (result.queued > 0) {
    wakePoller();
  }
  return Response.json({
    success: true,
    queued: result.queued,
    limit: result.limit,
  });
};
