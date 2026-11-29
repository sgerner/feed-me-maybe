import type { RequestHandler } from './$types';
import { getDb } from '#lib/server/db/index.ts';
import {
  cancelQueuedArticleWorkForFeeds,
  deleteJobsForFeeds,
} from '#lib/server/feed/job-queue.ts';
import { reconcileResumedFeeds } from '#lib/server/feed/resume.ts';
import { wakePoller } from '#lib/server/poller.ts';
import { readJsonObject } from '#lib/server/request-body.ts';

type BatchAction =
  | 'enable'
  | 'disable'
  | 'set_category'
  | 'delete'
  | 'rename_category'
  | 'clear_category';
const VALID_ACTIONS = new Set<BatchAction>([
  'enable',
  'disable',
  'set_category',
  'delete',
  'rename_category',
  'clear_category',
]);
const MAX_BATCH_SIZE = 500;
const MAX_CATEGORY_LENGTH = 120;

export const POST: RequestHandler = async ({ request, locals }) => {
  if (!locals.sessionId) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const body = await readJsonObject(request);
  if (!body) {
    return Response.json({ error: 'Invalid request body' }, { status: 400 });
  }

  if (
    typeof body.action !== 'string' ||
    !VALID_ACTIONS.has(body.action as BatchAction)
  ) {
    return Response.json({ error: 'Invalid batch action' }, { status: 400 });
  }
  const action = body.action as BatchAction;

  const db = getDb();
  const now = Date.now();

  if (action === 'rename_category' || action === 'clear_category') {
    const rawSource =
      typeof body.fromCategory === 'string' ? body.fromCategory : body.category;
    if (typeof rawSource !== 'string' || !rawSource.trim()) {
      return Response.json(
        { error: 'category must be a non-empty string' },
        { status: 400 },
      );
    }
    const sourceCategory = rawSource.trim();

    let targetCategory = '';
    if (action === 'rename_category') {
      const rawTarget =
        typeof body.nextCategory === 'string'
          ? body.nextCategory
          : typeof body.toCategory === 'string'
            ? body.toCategory
            : typeof body.newCategory === 'string'
              ? body.newCategory
              : typeof body.fromCategory === 'string' &&
                  typeof body.category === 'string'
                ? body.category
                : null;
      if (typeof rawTarget !== 'string' || !rawTarget.trim()) {
        return Response.json(
          { error: 'nextCategory must be a non-empty string' },
          { status: 400 },
        );
      }
      targetCategory = rawTarget.trim();
      if (targetCategory.length > MAX_CATEGORY_LENGTH) {
        return Response.json(
          {
            error: `Category name must be ${MAX_CATEGORY_LENGTH} characters or fewer`,
          },
          { status: 400 },
        );
      }
    }

    const updated = db
      .transaction(
        () =>
          db
            .prepare(
              `UPDATE feeds
             SET category = ?, updated_at = ?
             WHERE category IS NOT NULL AND TRIM(category) = ?`,
            )
            .run(targetCategory, now, sourceCategory).changes,
      )
      .immediate();

    return Response.json({
      success: true,
      action,
      updated,
      category: targetCategory,
    });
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

  const placeholders = feedIds.map(() => '?').join(', ');

  let shouldWakePoller = false;
  const updated = db
    .transaction(() => {
      if (action === 'enable') {
        const disabledRows = db
          .prepare(
            `SELECT id FROM feeds WHERE id IN (${placeholders}) AND enabled = 0`,
          )
          .all(...feedIds) as Array<{ id: string }>;
        const result = db
          .prepare(
            `
            UPDATE feeds
            SET enabled = 1,
                error_count = CASE WHEN enabled = 0 THEN 0 ELSE error_count END,
                last_error = CASE WHEN enabled = 0 THEN NULL ELSE last_error END,
                last_fetch_status = CASE WHEN enabled = 0 AND last_fetch_status = 'error' THEN 'never' ELSE last_fetch_status END,
                updated_at = ?
            WHERE id IN (${placeholders})
          `,
          )
          .run(now, ...feedIds);
        const resumedFeedIds = disabledRows.map((row) => row.id);
        reconcileResumedFeeds(resumedFeedIds, { now, db });
        shouldWakePoller = resumedFeedIds.length > 0;
        return result.changes;
      }

      if (action === 'disable') {
        const changes = db
          .prepare(
            `UPDATE feeds SET enabled = 0, updated_at = ? WHERE id IN (${placeholders})`,
          )
          .run(now, ...feedIds).changes;
        cancelQueuedArticleWorkForFeeds(feedIds, db);
        return changes;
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
  });
};
