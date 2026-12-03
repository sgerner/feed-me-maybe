import crypto from 'node:crypto';
import { getDb } from '#lib/server/db/index.ts';
import {
  articleWebhookEventForAction,
  dispatchArticleWebhooks,
  interactionActiveSql,
  parseInteractionMetadata,
} from '#lib/server/interaction-helpers.ts';
import { updateHeuristicScore } from '#lib/server/preferences.ts';
import { refreshRankingAfterFeedback } from '#lib/server/ranking-freshness.ts';
import { wakePoller } from '#lib/server/poller.ts';
import {
  applyArticleState,
  ArticleStateError,
  type ArticleStateAction,
} from '#lib/server/article-state.ts';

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

export type RecordedInteractionState = {
  read: boolean;
  hidden: boolean;
};

export function recordInteraction(
  articleId: string,
  type: InteractionType,
  options: { visibleArticleIds?: unknown } = {},
): RecordedInteractionState | null {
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
      return after ? { read: after.read, hidden: after.hidden } : null;
    } catch (error: unknown) {
      if (error instanceof ArticleStateError && error.status === 404) {
        return null;
      }
      throw error;
    }
  }

  const db = getDb();
  const now = Date.now();
  let shouldDispatchWebhook = false;
  let shouldWakePoller = false;

  const runOpen = (): RecordedInteractionState | null => {
    const current = db
      .prepare(
        'SELECT read, saved, hidden, thumbs_down, rejected FROM articles WHERE id = ?',
      )
      .get(articleId) as
      | {
          read: number;
          saved: number;
          hidden: number;
          thumbs_down: number;
          rejected: number;
        }
      | undefined;

    if (!current) return null;

    // Hidden or rejected articles cannot implicitly accrue read/open feedback
    // or trigger hide-on-open mutations.
    if (current.hidden || current.rejected || current.thumbs_down) {
      return {
        read: Boolean(current.read),
        hidden: Boolean(current.hidden),
      };
    }

    const activeOpen = db
      .prepare(
        `SELECT id FROM user_interactions
         WHERE article_id = ?
           AND interaction_type = 'open'
           AND ${interactionActiveSql()}
         LIMIT 1`,
      )
      .get(articleId) as { id: string } | undefined;

    let firstOpen = false;
    let recordedOpenId: string | null = null;

    if (!activeOpen) {
      firstOpen = true;
      const undoneOpen = db
        .prepare(
          `SELECT id, metadata FROM user_interactions
           WHERE article_id = ?
             AND interaction_type = 'open'
           ORDER BY timestamp DESC, rowid DESC
           LIMIT 1`,
        )
        .get(articleId) as { id: string; metadata: string | null } | undefined;

      if (undoneOpen) {
        const meta = parseInteractionMetadata(undoneOpen.metadata);
        delete meta.undone_at;
        delete meta.undo_operation_id;
        delete meta.preference_deltas;
        db.prepare(
          'UPDATE user_interactions SET timestamp = ?, metadata = ? WHERE id = ?',
        ).run(now, JSON.stringify(meta), undoneOpen.id);
        recordedOpenId = undoneOpen.id;
      } else {
        const openId = crypto.randomUUID();
        db.prepare(
          'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
        ).run(openId, articleId, 'open', now, '{}');
        recordedOpenId = openId;
      }
    }

    db.prepare(
      'UPDATE articles SET read = 1, read_at = COALESCE(read_at, ?), state_version = state_version + 1, updated_at = ? WHERE id = ? AND read = 0',
    ).run(now, now, articleId);

    if (firstOpen) shouldDispatchWebhook = true;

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

    if (firstOpen && recordedOpenId) {
      const refresh = refreshRankingAfterFeedback({
        articleIds: [articleId],
        type: 'open',
        visibleArticleIds: options.visibleArticleIds,
        existingInteractionIds: [recordedOpenId],
        includeFeedSiblings: false,
        allowAutoHideReconcileUnhide: false,
        wakePoller: false,
      });
      shouldWakePoller = refresh.enabledArticleIds.length > 0;
    } else {
      updateHeuristicScore(articleId);
    }

    const updated = db
      .prepare('SELECT read, hidden FROM articles WHERE id = ?')
      .get(articleId) as { read: number; hidden: number } | undefined;
    return updated
      ? { read: Boolean(updated.read), hidden: Boolean(updated.hidden) }
      : { read: true, hidden: false };
  };

  const result = db.inTransaction
    ? runOpen()
    : db.transaction(runOpen).immediate();

  if (shouldWakePoller) {
    wakePoller();
  }
  if (result && shouldDispatchWebhook) {
    dispatchArticleWebhooks(
      [articleId],
      articleWebhookEventForAction(type),
      now,
    );
  }
  return result;
}
