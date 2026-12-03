import crypto from 'node:crypto';
import { getDb } from '#lib/server/db/index.ts';
import { updateHeuristicScore } from '#lib/server/preferences.ts';
import { refreshRankingAfterFeedback } from '#lib/server/ranking-freshness.ts';
import {
  applyArticleState,
  ArticleStateError,
  type ArticleStateAction,
} from '#lib/server/article-state.ts';
import { wakePoller } from '#lib/server/poller.ts';
import { dispatchWebhookEvent } from '#lib/server/webhooks.ts';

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
): { read: boolean; hidden: boolean } | null {
  // Delegate all non-open state mutations to applyArticleState so every entry
  // point shares identical history, supersession, boost state, and cohort refresh.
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
      const updated = result.changes[0];
      return updated
        ? { read: updated.after.read, hidden: updated.after.hidden }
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
  const safeMeta = "CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END";
  let pendingWebhook: 'article.read' | null = null;
  let shouldWakePoller = false;

  const outcome = db
    .transaction(() => {
      const current = db
        .prepare(
          'SELECT read, saved, hidden, rejected, thumbs_down FROM articles WHERE id = ?',
        )
        .get(articleId) as
        | {
            read: number;
            saved: number;
            hidden: number;
            rejected: number;
            thumbs_down: number;
          }
        | undefined;
      if (!current) {
        return { skipped: true as const, flags: null };
      }
      // Inspecting an already hidden or rejected article must not mark it read
      // or record implicit open preference evidence.
      if (current.hidden || current.rejected || current.thumbs_down) {
        return {
          skipped: true as const,
          flags: {
            read: Boolean(current.read),
            hidden: Boolean(current.hidden),
          },
        };
      }

      // Keep one active implicit open signal per article so repeat visits do not
      // multiply preference evidence, while allowing a single re-open after an
      // explicit unread to re-apply open learning once without growing row count.
      let firstOpen: boolean;
      let recordedOpenId: string | null = null;
      const activeOpen = db
        .prepare(
          `SELECT id FROM user_interactions
           WHERE article_id = ? AND interaction_type = 'open'
             AND json_extract(${safeMeta}, '$.undone_at') IS NULL
           LIMIT 1`,
        )
        .get(articleId) as { id: string } | undefined;
      if (activeOpen) {
        firstOpen = false;
      } else {
        const undoneOpen = db
          .prepare(
            `SELECT id FROM user_interactions
             WHERE article_id = ? AND interaction_type = 'open'
             ORDER BY timestamp DESC, rowid DESC
             LIMIT 1`,
          )
          .get(articleId) as { id: string } | undefined;
        if (undoneOpen) {
          db.prepare(
            "UPDATE user_interactions SET timestamp = ?, metadata = '{}' WHERE id = ?",
          ).run(now, undoneOpen.id);
          firstOpen = true;
          recordedOpenId = undoneOpen.id;
        } else {
          const openId = crypto.randomUUID();
          db.prepare(
            'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
          ).run(openId, articleId, 'open', now, '{}');
          firstOpen = true;
          recordedOpenId = openId;
        }
      }

      db.prepare(
        'UPDATE articles SET read = 1, read_at = COALESCE(read_at, ?), state_version = state_version + 1, updated_at = ? WHERE id = ? AND read = 0',
      ).run(now, now, articleId);

      if (firstOpen) pendingWebhook = 'article.read';

      let finalHidden = Boolean(current.hidden);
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
          finalHidden = true;
          // Automatic hides are state management, not negative feedback.
          const undoneAutoHide = db
            .prepare(
              `SELECT id FROM user_interactions
               WHERE article_id = ?
                 AND interaction_type = 'hide'
                 AND COALESCE(json_extract(${safeMeta}, '$.auto'), 0) = 1
                 AND COALESCE(json_extract(${safeMeta}, '$.reason'), 'hide_on_open') != 'preference_model'
                 AND json_extract(${safeMeta}, '$.undone_at') IS NOT NULL
               ORDER BY timestamp DESC, rowid DESC
               LIMIT 1`,
            )
            .get(articleId) as { id: string } | undefined;
          if (undoneAutoHide) {
            db.prepare(
              'UPDATE user_interactions SET timestamp = ?, metadata = \'{"auto":true,"reason":"hide_on_open"}\' WHERE id = ?',
            ).run(now, undoneAutoHide.id);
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
        updateHeuristicScore(articleId);
      } else {
        const refresh = refreshRankingAfterFeedback({
          articleIds: [articleId],
          type: 'open',
          visibleArticleIds: options.visibleArticleIds,
          interactionAlreadyRecorded: true,
          existingInteractionId: recordedOpenId ?? undefined,
          includeFeedSiblings: false,
          wakePoller: false,
        });
        shouldWakePoller = refresh.enabledArticleIds.length > 0;
      }

      const latest = db
        .prepare('SELECT read, hidden FROM articles WHERE id = ?')
        .get(articleId) as { read: number; hidden: number } | undefined;
      return {
        skipped: false as const,
        flags: latest
          ? { read: Boolean(latest.read), hidden: Boolean(latest.hidden) }
          : { read: true, hidden: finalHidden },
      };
    })
    .immediate();

  if (shouldWakePoller) {
    wakePoller();
  }

  if (!outcome.skipped && pendingWebhook) {
    const article = db
      .prepare('SELECT * FROM articles WHERE id = ?')
      .get(articleId) as Record<string, unknown> | undefined;
    if (article) {
      dispatchWebhookEvent({
        type: pendingWebhook,
        timestamp: now,
        payload: { article },
      });
    }
  }

  return outcome.flags;
}
