import type { RequestHandler } from './$types';
import {
  FEED_FETCH_JOB_TYPE,
  getJob,
  getLatestFeedFetchJob,
} from '#lib/server/feed/job-queue.ts';
import {
  dispatchFeedCrawlRetry,
  dispatchFeedRefresh,
  getFeedExists,
  getFeedHealth,
  getLatestFeedFetchLog,
  parseRefreshOptions,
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

  const feed = getFeedExists(params.id);
  if (!feed) {
    return Response.json({ error: 'Feed not found' }, { status: 404 });
  }
  if (feed.source_type === 'webhook') {
    return Response.json(
      {
        error:
          'Webhook feeds receive pushed items and cannot be manually refreshed.',
        queued: false,
        skipped: true,
        reason: 'webhook_feed',
        job: null,
        fetch: getLatestFeedFetchLog(feed.id),
        health: getFeedHealth(feed.id),
      },
      { status: 409 },
    );
  }
  if (!feed.enabled) {
    return Response.json(
      {
        error: 'Feed is paused. Enable it before refreshing.',
        queued: false,
        skipped: true,
        reason: 'feed_disabled',
        job: null,
        fetch: getLatestFeedFetchLog(feed.id),
        health: getFeedHealth(feed.id),
      },
      { status: 409 },
    );
  }

  const { force, retryCrawls } = await parseRefreshOptions(request);
  if (retryCrawls) {
    return Response.json(
      dispatchFeedCrawlRetry(feed.id, {
        path: `/api/feeds/${feed.id}/refresh`,
      }),
      { status: 202 },
    );
  }
  return Response.json(
    dispatchFeedRefresh(feed.id, {
      force,
      path: `/api/feeds/${feed.id}/refresh`,
    }),
    { status: 202 },
  );
};
