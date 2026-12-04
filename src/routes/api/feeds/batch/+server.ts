import type { RequestHandler } from './$types';
import { normalizeCategory, normalizeCategoryKey } from '#lib/category.ts';
import { renameCategoryInSearchQuery } from '#lib/search-query.ts';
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
import { MAX_SEARCH_LENGTH, parseSearchQuery } from '#lib/server/search.ts';

type BatchAction =
  | 'enable'
  | 'disable'
  | 'retry'
  | 'refresh'
  | 'set_category'
  | 'delete'
  | 'rename_category'
  | 'clear_category';
const VALID_ACTIONS = new Set<BatchAction>([
  'enable',
  'disable',
  'retry',
  'refresh',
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
    const sourceCategory =
      typeof rawSource === 'string' ? normalizeCategory(rawSource) : '';
    if (!sourceCategory) {
      return Response.json(
        { error: 'category must be a non-empty string' },
        { status: 400 },
      );
    }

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
      targetCategory =
        typeof rawTarget === 'string' ? normalizeCategory(rawTarget) : '';
      if (!targetCategory) {
        return Response.json(
          { error: 'nextCategory must be a non-empty string' },
          { status: 400 },
        );
      }
      if (targetCategory.length > MAX_CATEGORY_LENGTH) {
        return Response.json(
          {
            error: `Category name must be ${MAX_CATEGORY_LENGTH} characters or fewer`,
          },
          { status: 400 },
        );
      }
    }

    const { updated, feedIds, updatedSavedSearches } = db
      .transaction(() => {
        const matchedRows = db
          .prepare(
            `SELECT id FROM feeds
             WHERE category IS NOT NULL AND normalize_category(category) = ?
             ORDER BY id ASC`,
          )
          .all(sourceCategory) as Array<{ id: string }>;
        const matchedFeedIds = matchedRows.map((row) => row.id);

        const feedChanges = db
          .prepare(
            `UPDATE feeds
             SET category = ?, updated_at = ?
             WHERE category IS NOT NULL AND normalize_category(category) = ?`,
          )
          .run(targetCategory, now, sourceCategory).changes;

        let savedSearchChanges = 0;
        if (
          action === 'rename_category' &&
          feedChanges > 0 &&
          sourceCategory !== targetCategory
        ) {
          const hasAlternateCaseCategory = Boolean(
            db
              .prepare(
                `SELECT 1 FROM feeds
                 WHERE category IS NOT NULL
                   AND normalize_category(category) != ''
                   AND lower_category(category) = ?
                   AND normalize_category(category) != ?
                 LIMIT 1`,
              )
              .get(normalizeCategoryKey(sourceCategory), targetCategory),
          );
          const savedSearchRows = db
            .prepare('SELECT id, query FROM saved_searches')
            .all() as Array<{ id: string; query: string }>;
          const updateSavedSearchStmt = db.prepare(
            'UPDATE saved_searches SET query = ?, updated_at = ? WHERE id = ?',
          );

          for (const row of savedSearchRows) {
            const nextQuery = renameCategoryInSearchQuery(
              row.query,
              sourceCategory,
              targetCategory,
              { caseInsensitive: !hasAlternateCaseCategory },
            );
            if (
              nextQuery === row.query ||
              nextQuery.length > MAX_SEARCH_LENGTH
            ) {
              continue;
            }
            try {
              parseSearchQuery(nextQuery);
            } catch {
              continue;
            }
            savedSearchChanges += updateSavedSearchStmt.run(
              nextQuery,
              now,
              row.id,
            ).changes;
          }
        }

        return {
          updated: feedChanges,
          feedIds: matchedFeedIds,
          updatedSavedSearches: savedSearchChanges,
        };
      })
      .immediate();

    return Response.json({
      success: true,
      action,
      updated,
      category: targetCategory,
      feedIds,
      ...(action === 'rename_category' ? { updatedSavedSearches } : {}),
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
      typeof body.category === 'string' ? normalizeCategory(body.category) : '';
  }

  const placeholders = feedIds.map(() => '?').join(', ');

  let shouldWakePoller = false;
  let queuedCount: number | undefined;
  let deletedArticleIds: string[] = [];
  const updated = db
    .transaction(() => {
      if (action === 'enable') {
        const candidateRows = db
          .prepare(
            `SELECT id, enabled FROM feeds
             WHERE id IN (${placeholders})
               AND (enabled = 0 OR COALESCE(poll_suspended_reason, '') != '')`,
          )
          .all(...feedIds) as Array<{ id: string; enabled: number | null }>;
        if (candidateRows.length === 0) {
          return 0;
        }
        const result = db
          .prepare(
            `
            UPDATE feeds
            SET enabled = 1,
                error_count = CASE WHEN enabled = 0 OR COALESCE(poll_suspended_reason, '') != '' THEN 0 ELSE error_count END,
                last_error = CASE WHEN enabled = 0 OR COALESCE(poll_suspended_reason, '') != '' THEN NULL ELSE last_error END,
                poll_suspended_reason = CASE WHEN enabled = 0 OR COALESCE(poll_suspended_reason, '') != '' THEN NULL ELSE poll_suspended_reason END,
                last_http_status = CASE WHEN enabled = 0 OR COALESCE(poll_suspended_reason, '') != '' THEN NULL ELSE last_http_status END,
                last_fetch_status = CASE WHEN (enabled = 0 OR COALESCE(poll_suspended_reason, '') != '') AND last_fetch_status = 'error' THEN 'never' ELSE last_fetch_status END,
                updated_at = ?
            WHERE id IN (${placeholders})
              AND (enabled = 0 OR COALESCE(poll_suspended_reason, '') != '')
          `,
          )
          .run(now, ...feedIds);
        const resumedDisabledIds = candidateRows
          .filter((row) => !row.enabled)
          .map((row) => row.id);
        const resumedSuspendedIds = candidateRows
          .filter((row) => Boolean(row.enabled))
          .map((row) => row.id);
        if (resumedDisabledIds.length > 0) {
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
          ).run(now, FEED_FETCH_JOB_TYPE, JSON.stringify(resumedDisabledIds));
          reconcileResumedFeeds(resumedDisabledIds, { now, db });
        }
        for (const suspendedId of resumedSuspendedIds) {
          enqueueFeedFetch(suspendedId, {
            force: true,
            resetAttempts: true,
            now,
          });
        }
        shouldWakePoller = candidateRows.length > 0;
        return result.changes;
      }

      if (action === 'retry' || action === 'refresh') {
        const activeRows = db
          .prepare(
            `SELECT id FROM feeds WHERE id IN (${placeholders}) AND enabled = 1`,
          )
          .all(...feedIds) as Array<{ id: string }>;
        if (activeRows.length === 0) {
          queuedCount = 0;
          return 0;
        }
        const result = db
          .prepare(
            `
            UPDATE feeds
            SET error_count = 0,
                last_error = NULL,
                last_fetch_status = CASE WHEN last_fetch_status = 'error' THEN 'never' ELSE last_fetch_status END,
                updated_at = ?
            WHERE id IN (${placeholders}) AND enabled = 1
          `,
          )
          .run(now, ...feedIds);
        let queued = 0;
        for (const row of activeRows) {
          const job = enqueueFeedFetch(row.id, {
            force: true,
            resetAttempts: true,
            now,
          });
          if (job.status === 'queued') queued += 1;
        }
        queuedCount = queued;
        shouldWakePoller = activeRows.length > 0;
        return result.changes;
      }

      if (action === 'disable') {
        const changes = db
          .prepare(
            `UPDATE feeds SET enabled = 0, updated_at = ? WHERE id IN (${placeholders})`,
          )
          .run(now, ...feedIds).changes;
        cancelActiveFetchLogsForFeeds(feedIds, now, db);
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

      deletedArticleIds = (
        db
          .prepare(`SELECT id FROM articles WHERE feed_id IN (${placeholders})`)
          .all(...feedIds) as Array<{ id: string }>
      ).map((row) => row.id);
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
    ...(action === 'delete' ? { deletedArticleIds } : {}),
  });
};
