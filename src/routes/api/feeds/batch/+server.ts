import type { RequestHandler } from './$types';
import { getDb } from '#lib/server/db/index.ts';
import { cancelActiveFetchLogsForFeeds } from '#lib/server/feed-management.ts';
import {
  cancelQueuedArticleWorkForFeeds,
  deleteJobsForFeeds,
  enqueueFeedFetch,
  FEED_FETCH_JOB_TYPE,
} from '#lib/server/feed/job-queue.ts';
import { reconcileResumedFeeds } from '#lib/server/feed/resume.ts';
import { wakePoller } from '#lib/server/poller.ts';
import { readJsonObject } from '#lib/server/request-body.ts';

type BatchAction =
  'enable' | 'disable' | 'retry' | 'refresh' | 'set_category' | 'delete';
const VALID_ACTIONS = new Set<BatchAction>([
  'enable',
  'disable',
  'retry',
  'refresh',
  'set_category',
  'delete',
]);
const MAX_BATCH_SIZE = 500;

export const POST: RequestHandler = async ({ request, locals }) => {
  if (!locals.sessionId) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const body = await readJsonObject(request);
  if (!body) {
    return Response.json({ error: 'Invalid request body' }, { status: 400 });
  }

  if (
    !Array.isArray(body.feedIds) ||
    body.feedIds.length === 0 ||
    body.feedIds.some((id) => typeof id !== 'string' || !id.trim())
  ) {
    return Response.json(
      { error: 'feedIds must be a non-empty array of feed IDs' },
      { status: 400 },
    );
  }
  const feedIds = Array.from(
    new Set(body.feedIds.map((id) => (id as string).trim())),
  );
  if (feedIds.length > MAX_BATCH_SIZE) {
    return Response.json(
      { error: `Cannot modify more than ${MAX_BATCH_SIZE} feeds at once` },
      { status: 400 },
    );
  }

  if (
    typeof body.action !== 'string' ||
    !VALID_ACTIONS.has(body.action as BatchAction)
  ) {
    return Response.json({ error: 'Invalid batch action' }, { status: 400 });
  }
  const action = body.action as BatchAction;

  let nextCategory = '';
  if (action === 'set_category') {
    if (
      body.category !== undefined &&
      body.category !== null &&
      typeof body.category !== 'string'
    ) {
      return Response.json(
        { error: 'category must be text or null' },
        { status: 400 },
      );
    }
    nextCategory =
      typeof body.category === 'string' ? body.category.trim() : '';
  }

  const db = getDb();
  const now = Date.now();
  const placeholders = feedIds.map(() => '?').join(', ');

  let shouldWakePoller = false;
  let queuedCount: number | undefined;
  const updated = db
    .transaction(() => {
      if (action === 'enable') {
        const disabledRows = db
          .prepare(
            `SELECT id FROM feeds WHERE id IN (${placeholders}) AND enabled = 0`,
          )
          .all(...feedIds) as Array<{ id: string }>;
        if (disabledRows.length === 0) {
          return 0;
        }
        const result = db
          .prepare(
            `
            UPDATE feeds
            SET enabled = 1,
                error_count = 0,
                last_error = NULL,
                last_fetch_status = CASE WHEN last_fetch_status = 'error' THEN 'never' ELSE last_fetch_status END,
                updated_at = ?
            WHERE id IN (${placeholders}) AND enabled = 0
          `,
          )
          .run(now, ...feedIds);
        const resumedFeedIds = disabledRows.map((row) => row.id);
        if (resumedFeedIds.length > 0) {
          db.prepare(
            `UPDATE jobs
             SET status = 'completed',
                 result = CASE
                   WHEN json_valid(result) = 1 THEN json_set(result, '$.skipped', json('true'), '$.reason', 'superseded')
                   ELSE '{"skipped":true,"reason":"superseded"}'
                 END,
                 error_message = '',
                 completed_at = ?,
                 started_at = NULL,
                 scheduled_at = NULL
             WHERE type = ?
               AND status = 'queued'
               AND json_valid(payload) = 1
               AND json_extract(payload, '$.feedId') IN (SELECT value FROM json_each(?))`,
          ).run(now, FEED_FETCH_JOB_TYPE, JSON.stringify(resumedFeedIds));
        }
        reconcileResumedFeeds(resumedFeedIds, { now, db });
        shouldWakePoller = true;
        return result.changes;
      }

      if (action === 'disable') {
        const changes = db
          .prepare(
            `UPDATE feeds SET enabled = 0, updated_at = ? WHERE id IN (${placeholders})`,
          )
          .run(now, ...feedIds).changes;
        cancelQueuedArticleWorkForFeeds(feedIds, db);
        cancelActiveFetchLogsForFeeds(feedIds, now, db);
        return changes;
      }

      if (action === 'retry' || action === 'refresh') {
        const enabledRows = db
          .prepare(
            `SELECT id FROM feeds WHERE id IN (${placeholders}) AND enabled = 1`,
          )
          .all(...feedIds) as Array<{ id: string }>;
        if (enabledRows.length === 0) {
          queuedCount = 0;
          return 0;
        }
        const enabledIds = enabledRows.map((row) => row.id);
        const enabledPlaceholders = enabledIds.map(() => '?').join(', ');
        db.prepare(
          `
            UPDATE feeds
            SET error_count = 0,
                last_error = NULL,
                last_fetch_status = CASE WHEN last_fetch_status = 'error' THEN 'never' ELSE last_fetch_status END,
                updated_at = ?
            WHERE id IN (${enabledPlaceholders})
          `,
        ).run(now, ...enabledIds);
        let queued = 0;
        for (const row of enabledRows) {
          const job = enqueueFeedFetch(row.id, {
            force: true,
            resetAttempts: true,
            now,
          });
          if (job.status === 'queued') queued += 1;
        }
        queuedCount = queued;
        shouldWakePoller = true;
        return enabledRows.length;
      }

      if (action === 'set_category') {
        return db
          .prepare(
            `UPDATE feeds SET category = ?, updated_at = ? WHERE id IN (${placeholders})`,
          )
          .run(nextCategory, now, ...feedIds).changes;
      }

      deleteJobsForFeeds(feedIds, db);
      return db
        .prepare(`DELETE FROM feeds WHERE id IN (${placeholders})`)
        .run(...feedIds).changes;
    })
    .immediate();

  if (shouldWakePoller) {
    wakePoller();
  }

  return Response.json({
    success: true,
    action,
    updated,
    ...(queuedCount !== undefined ? { queued: queuedCount } : {}),
  });
};
