import { getDb } from '#lib/server/db/index.ts';
import crypto from 'node:crypto';
import { updateHeuristicScore } from '#lib/server/preferences.ts';
import { refreshRankingAfterFeedback } from '#lib/server/ranking-freshness.ts';
import {
  applyArticleState,
  ArticleStateError,
  type ArticleStateAction,
} from '#lib/server/article-state.ts';
import { wakePoller } from '#lib/server/poller.ts';
import { bumpServerStateRevision } from '#lib/server/state-revision.ts';
import { dispatchWebhookEvent } from '#lib/server/webhooks.ts';
import { buildArticleWebhookPayload } from '#lib/server/webhook-payload.ts';

export type InteractionType =
  | 'read'
  | 'unread'
  | 'hide'
  | 'save'
  | 'thumbs_up'
  | 'unthumbs_up'
  | 'thumbs_down'
  | 'boost'
  | 'unhide'
  | 'unsave'
  | 'open';

export function recordInteraction(
  articleId: string,
  type: InteractionType,
  options: { visibleArticleIds?: unknown } = {},
): { read: boolean; hidden: boolean; warning?: string } | null {
  if (type !== 'open') {
    const action: ArticleStateAction = type === 'thumbs_down' ? 'reject' : type;
    try {
      const result = applyArticleState({
        articleIds: [articleId],
        action,
        ...(options.visibleArticleIds !== undefined
          ? { visibleArticleIds: options.visibleArticleIds }
          : {}),
      });
      const after = result.changes[0]?.after;
      return after
        ? {
            read: after.read,
            hidden: after.hidden,
            ...(result.warning ? { warning: result.warning } : {}),
          }
        : null;
    } catch (error: unknown) {
      if (error instanceof ArticleStateError && error.status === 404) {
        return null;
      }
      throw error;
    }
  }

  const db = getDb();
  const now = Date.now();
  let pendingWebhook: 'article.read' | null = null;
  let shouldWakePoller = false;
  const selectFlags = db.prepare(
    'SELECT read, hidden FROM articles WHERE id = ?',
  );
  const readCurrentFlags = (): { read: boolean; hidden: boolean } | null => {
    const row = selectFlags.get(articleId) as
      { read: number; hidden: number } | undefined;
    return row
      ? { read: Boolean(row.read), hidden: Boolean(row.hidden) }
      : null;
  };
  const safeMeta = "CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END";

  const outcome = db
    .transaction(() => {
      const current = db
        .prepare(
          'SELECT read, hidden, rejected, thumbs_down FROM articles WHERE id = ?',
        )
        .get(articleId) as
        | {
            read: number;
            hidden: number;
            rejected: number;
            thumbs_down: number;
          }
        | undefined;
      if (!current) {
        return { skipped: true as const, flags: null };
      }
      if (current.hidden || current.rejected || current.thumbs_down) {
        return {
          skipped: true as const,
          flags: {
            read: Boolean(current.read),
            hidden: Boolean(current.hidden),
          },
        };
      }

      // Pin legacy NULL saved_at / read_at before any UPDATE touches updated_at
      // so unrelated state transitions cannot shift saved or history keyset order.
      db.prepare(
        `UPDATE articles
         SET saved_at = CASE WHEN saved = 1 THEN COALESCE(saved_at, updated_at, fetched_at) ELSE NULL END,
             read_at = CASE WHEN read = 1 THEN COALESCE(read_at, updated_at, fetched_at) ELSE NULL END
         WHERE id = ? AND ((saved = 1 AND saved_at IS NULL) OR (read = 1 AND read_at IS NULL))`,
      ).run(articleId);

      // An article can be loaded more than once by SSR, reloads, or client
      // navigation. Keep one implicit open signal per article so repeat visits
      // do not overwhelm explicit feedback, while allowing a single re-open
      // after an explicit unread to re-apply open learning once.
      const activeOpen = db
        .prepare(
          `SELECT id FROM user_interactions
           WHERE article_id = ? AND interaction_type = 'open'
             AND COALESCE(json_extract(${safeMeta}, '$.undone_at'), 0) = 0
           LIMIT 1`,
        )
        .get(articleId) as { id: string } | undefined;
      const firstOpen = !activeOpen;
      if (firstOpen) {
        db.prepare(
          `DELETE FROM user_interactions
           WHERE article_id = ? AND interaction_type = 'open'
             AND COALESCE(json_extract(${safeMeta}, '$.undone_at'), 0) != 0`,
        ).run(articleId);
      }

      // Open implies read
      const readUpdated = db
        .prepare(
          'UPDATE articles SET read = 1, read_at = COALESCE(read_at, ?), state_version = state_version + 1, updated_at = ? WHERE id = ? AND read = 0',
        )
        .run(now, now, articleId);
      const openWasAlreadyRead = readUpdated.changes === 0;

      if (firstOpen && !current.read) pendingWebhook = 'article.read';

      // Handle "Hide on Open" global setting
      const hideSetting = db
        .prepare("SELECT value FROM app_settings WHERE key = 'hide_on_open'")
        .get() as { value: string } | undefined;
      if (hideSetting?.value === 'true') {
        const hidden = db
          .prepare(
            'UPDATE articles SET hidden = 1, hidden_at = COALESCE(hidden_at, ?), state_version = state_version + 1, updated_at = ? WHERE id = ? AND hidden = 0 AND saved = 0',
          )
          .run(now, now, articleId);
        if (hidden.changes > 0) {
          // Automatic hides are state management, not negative feedback.
          const undoneOpenHide = db
            .prepare(
              `SELECT id FROM user_interactions
               WHERE article_id = ?
                 AND interaction_type = 'hide'
                 AND COALESCE(json_extract(${safeMeta}, '$.auto'), 0) = 1
                 AND COALESCE(json_extract(${safeMeta}, '$.reason'), '') = 'hide_on_open'
                 AND COALESCE(json_extract(${safeMeta}, '$.undone_at'), 0) != 0
               ORDER BY timestamp DESC, rowid DESC
               LIMIT 1`,
            )
            .get(articleId) as { id: string } | undefined;
          if (undoneOpenHide) {
            db.prepare(
              `UPDATE user_interactions
               SET timestamp = ?, metadata = '{"auto":true,"reason":"hide_on_open"}'
               WHERE id = ?`,
            ).run(now, undoneOpenHide.id);
          } else {
            db.prepare(
              'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
            ).run(
              crypto.randomUUID(),
              articleId,
              'hide',
              now,
              '{"auto":true,"reason":"hide_on_open"}',
            );
          }
        }
      }

      if (!firstOpen) {
        // A prior unread action may have changed the heuristic inputs since the
        // first open, even though this visit adds no new preference evidence.
        updateHeuristicScore(articleId);
        bumpServerStateRevision(db, now);
        return { skipped: false as const, flags: readCurrentFlags() };
      }

      const refresh = refreshRankingAfterFeedback({
        articleIds: [articleId],
        type: 'open',
        visibleArticleIds: options.visibleArticleIds,
        includeFeedSiblings: false,
        wakePoller: false,
      });
      if (openWasAlreadyRead) {
        db.prepare(
          `UPDATE user_interactions
           SET metadata = json_set(${safeMeta}, '$.already_read', 1)
           WHERE article_id = ?
             AND interaction_type = 'open'
             AND COALESCE(json_extract(${safeMeta}, '$.undone_at'), 0) = 0`,
        ).run(articleId);
      }
      shouldWakePoller = refresh.enabledArticleIds.length > 0;
      bumpServerStateRevision(db, now);
      return { skipped: false as const, flags: readCurrentFlags() };
    })
    .immediate();

  if (shouldWakePoller) {
    wakePoller();
  }

  if (outcome.skipped || !pendingWebhook) return outcome.flags;
  const webhookPayload = buildArticleWebhookPayload(articleId, db);
  if (webhookPayload) {
    dispatchWebhookEvent({
      type: pendingWebhook,
      timestamp: now,
      payload: webhookPayload,
    });
  }
  return outcome.flags;
}
