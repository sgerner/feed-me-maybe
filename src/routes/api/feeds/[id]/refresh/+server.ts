import type { RequestHandler } from './$types';
import { getDb } from '#lib/server/db/index.ts';
import {
  FEED_FETCH_JOB_TYPE,
  getJob,
  getLatestFeedFetchJob,
} from '#lib/server/feed/job-queue.ts';
import {
  dispatchFeedRefresh,
  getFeedExists,
  getFeedHealth,
  getLatestFeedFetchLog,
  parseRefreshForceFlag,
} from '#lib/server/feed-management.ts';

export const GET: RequestHandler = async ({ params, locals, url }) => {
  if (!locals.sessionId) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const feed = getFeedExists(params.id);
  if (!feed) return Response.json({ error: 'Feed not found' }, { status: 404 });

  const jobId = url.searchParams.get('jobId');
  let job: ReturnType<typeof getJob> = null;
  if (jobId) {
    const requestedJob = getJob(jobId);
    if (
      !requestedJob ||
      requestedJob.type !== FEED_FETCH_JOB_TYPE ||
      requestedJob.payload.feedId !== feed.id
    ) {
      return Response.json(
        { error: 'Feed fetch job not found' },
        { status: 404 },
      );
    }
    job = requestedJob;
  }

  const health = getFeedHealth(feed.id);
  if (!jobId) {
    job =
      (health?.activeJob ? getJob(health.activeJob.id) : null) ??
      getLatestFeedFetchJob(feed.id);
  }

  return Response.json({
    job,
    fetch: getLatestFeedFetchLog(feed.id),
    health,
  });
};

export const POST: RequestHandler = async ({ params, request, locals }) => {
  if (!locals.sessionId) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const db = getDb();
  const feed = db
    .prepare('SELECT id, poll_suspended_reason FROM feeds WHERE id = ?')
    .get(params.id) as
    { id: string; poll_suspended_reason: string | null } | undefined;
  if (!feed) {
    return Response.json({ error: 'Feed not found' }, { status: 404 });
  }

  const force = await parseRefreshForceFlag(request);
  if (force && feed.poll_suspended_reason) {
    // Allow manual retries on suspended feeds to probe immediately even if a
    // prior queued job carried a deferred retry schedule.
    db.prepare(
      `UPDATE jobs
       SET scheduled_at = ?, result = '{}'
       WHERE type = ?
         AND status = 'queued'
         AND CASE WHEN json_valid(payload) = 1
                  THEN json_extract(payload, '$.feedId') END = ?`,
    ).run(Date.now(), FEED_FETCH_JOB_TYPE, feed.id);
  }

  return Response.json(
    dispatchFeedRefresh(feed.id, {
      force,
      path: `/api/feeds/${feed.id}/refresh`,
    }),
    { status: 202 },
  );
};
