import type { RequestHandler } from './$types';
import { ensureDatabaseInitialized } from '#lib/server/db/migrate.ts';
import {
  MAX_MANUAL_JEV_RETRY_BATCH,
  retryFailedJevJobs,
} from '#lib/server/feed/job-queue.ts';
import { scheduleNextPoll, wakePoller } from '#lib/server/poller.ts';

export const POST: RequestHandler = async ({ locals, request }) => {
  if (!locals.sessionId) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  let limit = MAX_MANUAL_JEV_RETRY_BATCH;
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
      const candidate = parsed as { limit?: unknown };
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
        limit = Math.min(MAX_MANUAL_JEV_RETRY_BATCH, candidate.limit);
      }
    }
  }

  ensureDatabaseInitialized();
  const retried = retryFailedJevJobs({ limit });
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
