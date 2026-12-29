import type { RequestHandler } from './$types';
import { normalizeCategory, normalizeCategoryKey } from '#lib/category.ts';
import {
  removeCategoryFromSearchQuery,
  renameCategoryInSearchQuery,
} from '#lib/search-query.ts';
import {
  isConfigSuspendedReason,
  isPermanentConfigSuspendedReason,
} from '#lib/redirect-banner.ts';
import { getDb } from '#lib/server/db/index.ts';
import {
  CREDENTIALS_UNREADABLE_SUSPENDED_REASON,
  inspectStoredFeedSecrets,
} from '#lib/server/feed-auth.ts';
import {
  cancelActiveFetchLogsForFeeds,
  getAllFeedHealth,
} from '#lib/server/feed-management.ts';
import {
  cancelQueuedArticleWorkForFeeds,
  cancelQueuedCrawlWorkForFeeds,
  cancelQueuedFeedFetchJobsForFeeds,
  deleteJobsForFeeds,
  enqueueFeedFetch,
  enqueueUnreadStubCrawlsForFeed,
  retryFailedArticleCrawlsForFeed,
} from '#lib/server/feed/job-queue.ts';
import { reconcileResumedFeeds } from '#lib/server/feed/resume.ts';
import { wakePoller } from '#lib/server/poller.ts';
import { readJsonObject } from '#lib/server/request-body.ts';
import { excludeSavedPagesFeedSql } from '#lib/server/saved-pages.ts';
import { excludeWebhookFeedSql } from '#lib/server/webhook-ingest.ts';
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
        const excludeSavedPages = excludeSavedPagesFeedSql(undefined, db);
        const matchedRows = db
          .prepare(
            `SELECT id FROM feeds
             WHERE category IS NOT NULL
               AND normalize_category(category) = ?
               AND ${excludeSavedPages}
             ORDER BY id ASC`,
          )
          .all(sourceCategory) as Array<{ id: string }>;
        const matchedFeedIds = matchedRows.map((row) => row.id);

        const feedChanges = db
          .prepare(
            `UPDATE feeds
             SET category = ?, updated_at = ?
             WHERE category IS NOT NULL
               AND normalize_category(category) = ?
               AND ${excludeSavedPages}`,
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
        } else if (action === 'clear_category' && feedChanges > 0) {
          const hasAlternateCaseCategory = Boolean(
            db
              .prepare(
                `SELECT 1 FROM feeds
                 WHERE category IS NOT NULL
                   AND normalize_category(category) != ''
                   AND lower_category(category) = ?
                 LIMIT 1`,
              )
              .get(normalizeCategoryKey(sourceCategory)),
          );
          const savedSearchRows = db
            .prepare('SELECT id, query FROM saved_searches')
            .all() as Array<{ id: string; query: string }>;
          const updateSavedSearchStmt = db.prepare(
            'UPDATE saved_searches SET query = ?, updated_at = ? WHERE id = ?',
          );
          const deleteSavedSearchStmt = db.prepare(
            'DELETE FROM saved_searches WHERE id = ?',
          );

          for (const row of savedSearchRows) {
            const nextQuery = removeCategoryFromSearchQuery(
              row.query,
              sourceCategory,
              { caseInsensitive: !hasAlternateCaseCategory },
            );
            if (nextQuery === row.query) {
              continue;
            }
            if (!nextQuery.trim()) {
              savedSearchChanges += deleteSavedSearchStmt.run(row.id).changes;
              continue;
            }
            if (nextQuery.length > MAX_SEARCH_LENGTH) {
              continue;
            }
            try {
              parseSearchQuery(nextQuery);
              savedSearchChanges += updateSavedSearchStmt.run(
                nextQuery,
                now,
                row.id,
              ).changes;
            } catch {
              savedSearchChanges += deleteSavedSearchStmt.run(row.id).changes;
            }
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

  let resolvedFeedIds: string[];
  if (
    body.feedIds === undefined &&
    (body.statusFilter === 'dormant' ||
      body.statusFilter === 'errored' ||
      body.statusFilter === 'suspended')
  ) {
    if (body.statusFilter === 'dormant') {
      resolvedFeedIds = getAllFeedHealth(now)
        .filter((entry) => entry.status === 'dormant')
        .map((entry) => entry.feedId);
    } else if (body.statusFilter === 'errored') {
      resolvedFeedIds = (
        db
          .prepare(
            `SELECT id FROM feeds
             WHERE enabled = 1
               AND COALESCE(poll_suspended_reason, '') = ''
               AND (error_count > 0 OR last_fetch_status = 'error')
               AND ${excludeSavedPagesFeedSql(undefined, db)}
             ORDER BY id ASC`,
          )
          .all() as Array<{ id: string }>
      ).map((row) => row.id);
    } else {
      resolvedFeedIds = (
        db
          .prepare(
            `SELECT id, poll_suspended_reason FROM feeds
             WHERE enabled = 1
               AND COALESCE(poll_suspended_reason, '') != ''
               AND ${excludeSavedPagesFeedSql(undefined, db)}
             ORDER BY id ASC`,
          )
          .all() as Array<{ id: string; poll_suspended_reason: string | null }>
      )
        .filter((row) => !isConfigSuspendedReason(row.poll_suspended_reason))
        .map((row) => row.id);
    }
    if (resolvedFeedIds.length === 0) {
      return Response.json({
        success: true,
        action,
        updated: 0,
        ...(action === 'retry' || action === 'refresh' ? { queued: 0 } : {}),
        ...(action === 'delete' ? { deletedArticleIds: [] } : {}),
      });
    }
  } else {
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
    resolvedFeedIds = Array.from(
      new Set(body.feedIds.map((id) => (id as string).trim())),
    );
  }
  const feedIds = resolvedFeedIds;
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
      const excludeSavedPages = excludeSavedPagesFeedSql(undefined, db);
      const allowedFeedIds = (
        db
          .prepare(
            `SELECT id FROM feeds WHERE id IN (${placeholders}) AND ${excludeSavedPages}`,
          )
          .all(...feedIds) as Array<{ id: string }>
      ).map((row) => row.id);
      if (allowedFeedIds.length === 0) {
        if (action === 'retry' || action === 'refresh') {
          queuedCount = 0;
        }
        return 0;
      }
      const allowedPlaceholders = allowedFeedIds.map(() => '?').join(', ');

      if (action === 'enable') {
        const candidateRows = db
          .prepare(
            `SELECT id, enabled, poll_suspended_reason, auth_password, cookie_header, custom_headers FROM feeds
             WHERE id IN (${allowedPlaceholders})
               AND (enabled = 0 OR COALESCE(poll_suspended_reason, '') != '')`,
          )
          .all(...allowedFeedIds) as Array<{
          id: string;
          enabled: number | null;
          poll_suspended_reason: string | null;
          auth_password: string | null;
          cookie_header: string | null;
          custom_headers: string | null;
        }>;
        if (candidateRows.length === 0) {
          return 0;
        }
        const readableRows: typeof candidateRows = [];
        const unreadableRows: Array<{
          row: (typeof candidateRows)[number];
          error: string;
        }> = [];
        for (const row of candidateRows) {
          const inspected = inspectStoredFeedSecrets(row);
          if (inspected.unreadableError) {
            unreadableRows.push({ row, error: inspected.unreadableError });
          } else {
            readableRows.push(row);
          }
        }

        let changes = 0;
        if (readableRows.length > 0) {
          const readableIds = readableRows.map((row) => row.id);
          const readablePlaceholders = readableIds.map(() => '?').join(', ');
          changes += db
            .prepare(
              `
              UPDATE feeds
              SET enabled = 1,
                  error_count = CASE
                    WHEN poll_suspended_reason = ? THEN 0
                    WHEN COALESCE(poll_suspended_reason, '') != '' THEN error_count
                    WHEN enabled = 0 THEN 0
                    ELSE error_count
                  END,
                  last_error = CASE
                    WHEN poll_suspended_reason = ? THEN NULL
                    WHEN COALESCE(poll_suspended_reason, '') != '' THEN last_error
                    WHEN enabled = 0 THEN NULL
                    ELSE last_error
                  END,
                  poll_suspended_reason = CASE
                    WHEN poll_suspended_reason = ? THEN NULL
                    ELSE poll_suspended_reason
                  END,
                  last_http_status = CASE
                    WHEN poll_suspended_reason = ? THEN NULL
                    ELSE last_http_status
                  END,
                  last_fetch_status = CASE
                    WHEN poll_suspended_reason = ? AND last_fetch_status = 'error' THEN 'never'
                    WHEN enabled = 0 AND COALESCE(poll_suspended_reason, '') = '' AND last_fetch_status = 'error' THEN 'never'
                    ELSE last_fetch_status
                  END,
                  updated_at = ?
              WHERE id IN (${readablePlaceholders})
                AND (enabled = 0 OR COALESCE(poll_suspended_reason, '') != '')
            `,
            )
            .run(
              CREDENTIALS_UNREADABLE_SUSPENDED_REASON,
              CREDENTIALS_UNREADABLE_SUSPENDED_REASON,
              CREDENTIALS_UNREADABLE_SUSPENDED_REASON,
              CREDENTIALS_UNREADABLE_SUSPENDED_REASON,
              CREDENTIALS_UNREADABLE_SUSPENDED_REASON,
              now,
              ...readableIds,
            ).changes;

          const hasRemotePollSuspension = (
            row: (typeof readableRows)[number],
          ) =>
            Boolean(
              row.poll_suspended_reason &&
              row.poll_suspended_reason !==
                CREDENTIALS_UNREADABLE_SUSPENDED_REASON,
            );
          const resumedDisabledIds = readableRows
            .filter((row) => !row.enabled && !hasRemotePollSuspension(row))
            .map((row) => row.id);
          const forcedFetchRows = readableRows.filter(
            (row) => Boolean(row.enabled) || hasRemotePollSuspension(row),
          );
          if (resumedDisabledIds.length > 0) {
            reconcileResumedFeeds(resumedDisabledIds, { now, db });
          }
          for (const suspendedRow of forcedFetchRows) {
            enqueueFeedFetch(suspendedRow.id, {
              force: true,
              resetAttempts: true,
              now,
            });
            if (
              suspendedRow.poll_suspended_reason ===
              CREDENTIALS_UNREADABLE_SUSPENDED_REASON
            ) {
              retryFailedArticleCrawlsForFeed(suspendedRow.id, { now });
              enqueueUnreadStubCrawlsForFeed(suspendedRow.id, {
                now,
                reextractUnauthenticatedCrawls: true,
              });
            }
          }
          shouldWakePoller = true;
        }

        for (const { row, error } of unreadableRows) {
          changes += db
            .prepare(
              `
              UPDATE feeds
              SET enabled = 1,
                  error_count = CASE WHEN enabled = 0 THEN 0 ELSE COALESCE(error_count, 0) END,
                  last_error = ?,
                  poll_suspended_reason = ?,
                  last_http_status = NULL,
                  last_fetch_status = 'error',
                  updated_at = ?
              WHERE id = ?
            `,
            )
            .run(
              error,
              CREDENTIALS_UNREADABLE_SUSPENDED_REASON,
              now,
              row.id,
            ).changes;
          cancelQueuedFeedFetchJobsForFeeds([row.id], now, db);
          cancelQueuedCrawlWorkForFeeds([row.id], db);
        }
        return changes;
      }

      if (action === 'retry' || action === 'refresh') {
        const activeRows = (
          db
            .prepare(
              `SELECT id, poll_suspended_reason, auth_password, cookie_header, custom_headers
               FROM feeds WHERE id IN (${allowedPlaceholders}) AND enabled = 1
                 AND ${excludeWebhookFeedSql(undefined, db)}`,
            )
            .all(...allowedFeedIds) as Array<{
            id: string;
            poll_suspended_reason: string | null;
            auth_password: string | null;
            cookie_header: string | null;
            custom_headers: string | null;
          }>
        ).filter(
          (row) => !isPermanentConfigSuspendedReason(row.poll_suspended_reason),
        );
        if (activeRows.length === 0) {
          queuedCount = 0;
          return 0;
        }
        const readableRows: typeof activeRows = [];
        const unreadableRows: Array<{
          row: (typeof activeRows)[number];
          error: string;
        }> = [];
        for (const row of activeRows) {
          const inspected = inspectStoredFeedSecrets(row);
          if (inspected.unreadableError) {
            unreadableRows.push({ row, error: inspected.unreadableError });
          } else {
            readableRows.push(row);
          }
        }

        let changes = 0;
        let queued = 0;
        if (readableRows.length > 0) {
          const readableIds = readableRows.map((row) => row.id);
          const readablePlaceholders = readableIds.map(() => '?').join(', ');
          changes += db
            .prepare(
              `
              UPDATE feeds
              SET error_count = CASE
                    WHEN poll_suspended_reason IN (?, 'error_limit') THEN 0
                    WHEN COALESCE(poll_suspended_reason, '') != '' THEN error_count
                    ELSE 0
                  END,
                  last_error = CASE
                    WHEN poll_suspended_reason IN (?, 'error_limit') THEN NULL
                    WHEN COALESCE(poll_suspended_reason, '') != '' THEN last_error
                    ELSE NULL
                  END,
                  poll_suspended_reason = CASE
                    WHEN poll_suspended_reason IN (?, 'error_limit') THEN NULL
                    ELSE poll_suspended_reason
                  END,
                  last_http_status = CASE
                    WHEN poll_suspended_reason IN (?, 'error_limit') THEN NULL
                    ELSE last_http_status
                  END,
                  last_fetch_status = CASE
                    WHEN (poll_suspended_reason IN (?, 'error_limit') OR COALESCE(poll_suspended_reason, '') = '') AND last_fetch_status = 'error' THEN 'never'
                    ELSE last_fetch_status
                  END,
                  updated_at = ?
              WHERE id IN (${readablePlaceholders}) AND enabled = 1
            `,
            )
            .run(
              CREDENTIALS_UNREADABLE_SUSPENDED_REASON,
              CREDENTIALS_UNREADABLE_SUSPENDED_REASON,
              CREDENTIALS_UNREADABLE_SUSPENDED_REASON,
              CREDENTIALS_UNREADABLE_SUSPENDED_REASON,
              CREDENTIALS_UNREADABLE_SUSPENDED_REASON,
              now,
              ...readableIds,
            ).changes;
          for (const row of readableRows) {
            const job = enqueueFeedFetch(row.id, {
              force: true,
              resetAttempts: true,
              now,
            });
            if (job.status === 'queued') queued += 1;
            if (
              row.poll_suspended_reason ===
              CREDENTIALS_UNREADABLE_SUSPENDED_REASON
            ) {
              retryFailedArticleCrawlsForFeed(row.id, { now });
              enqueueUnreadStubCrawlsForFeed(row.id, {
                now,
                reextractUnauthenticatedCrawls: true,
              });
            }
          }
          shouldWakePoller = true;
        }

        for (const { row, error } of unreadableRows) {
          changes += db
            .prepare(
              `
              UPDATE feeds
              SET last_error = ?,
                  poll_suspended_reason = ?,
                  last_http_status = NULL,
                  last_fetch_status = 'error',
                  updated_at = ?
              WHERE id = ? AND enabled = 1
            `,
            )
            .run(
              error,
              CREDENTIALS_UNREADABLE_SUSPENDED_REASON,
              now,
              row.id,
            ).changes;
          cancelQueuedFeedFetchJobsForFeeds([row.id], now, db);
          cancelQueuedCrawlWorkForFeeds([row.id], db);
        }

        queuedCount = queued;
        return changes;
      }

      if (action === 'disable') {
        const changes = db
          .prepare(
            `UPDATE feeds SET enabled = 0, updated_at = ? WHERE id IN (${allowedPlaceholders})`,
          )
          .run(now, ...allowedFeedIds).changes;
        cancelActiveFetchLogsForFeeds(allowedFeedIds, now, db);
        cancelQueuedFeedFetchJobsForFeeds(allowedFeedIds, now, db);
        cancelQueuedArticleWorkForFeeds(allowedFeedIds, db);
        return changes;
      }

      if (action === 'set_category') {
        return db
          .prepare(
            `UPDATE feeds SET category = ?, updated_at = ? WHERE id IN (${allowedPlaceholders})`,
          )
          .run(nextCategory, now, ...allowedFeedIds).changes;
      }

      deletedArticleIds = (
        db
          .prepare(
            `SELECT id FROM articles WHERE feed_id IN (${allowedPlaceholders})`,
          )
          .all(...allowedFeedIds) as Array<{ id: string }>
      ).map((row) => row.id);
      deleteJobsForFeeds(allowedFeedIds, db);
      return db
        .prepare(
          `DELETE FROM feeds WHERE id IN (${allowedPlaceholders}) AND ${excludeSavedPages}`,
        )
        .run(...allowedFeedIds).changes;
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
