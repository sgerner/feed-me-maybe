import { getDb } from '#lib/server/db/index.ts';
import crypto from 'node:crypto';
import {
  updateHeuristicScore,
  updatePreferenceMemoryFromInteractions,
} from '#lib/server/preferences.ts';
import { refreshRankingAfterProfileMutations } from '#lib/server/ranking-freshness.ts';
import { wakePoller } from '#lib/server/poller.ts';
import {
  applyArticleState,
  ArticleStateError,
  type ArticleStateAction,
} from '#lib/server/article-state.ts';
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
  const db = getDb();
  const readCurrentFlags = (): { read: boolean; hidden: boolean } | null => {
    const row = db
      .prepare('SELECT read, hidden FROM articles WHERE id = ?')
      .get(articleId) as { read: number; hidden: number } | undefined;
    return row
      ? { read: Boolean(row.read), hidden: Boolean(row.hidden) }
      : null;
  };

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
        ? { read: after.read, hidden: after.hidden }
        : readCurrentFlags();
    } catch (caught) {
      if (caught instanceof ArticleStateError && caught.status === 404) {
        return null;
      }
      throw caught;
    }
  }

  const now = Date.now();
  let pendingWebhook: 'article.read' | null = null;
  let shouldWakePoller = false;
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

      // An article can be loaded more than once by SSR, reloads, or client
      // navigation. Keep one implicit open signal per article so repeat visits
      // do not overwhelm explicit feedback in the preference model, while
      // allowing a single re-open after an explicit unread to re-apply open
      // learning once without accumulating duplicate open rows.
      const activeOpen = db
        .prepare(
          `SELECT id FROM user_interactions
           WHERE article_id = ?
             AND interaction_type = 'open'
             AND COALESCE(json_extract(${safeMeta}, '$.undone_at'), 0) = 0
           LIMIT 1`,
        )
        .get(articleId) as { id: string } | undefined;
      const firstOpen = !activeOpen;
      if (firstOpen) {
        db.prepare(
          `DELETE FROM user_interactions
           WHERE article_id = ?
             AND interaction_type = 'open'
             AND COALESCE(json_extract(${safeMeta}, '$.undone_at'), 0) != 0`,
        ).run(articleId);
      }

      // Open implies read
      const readUpdated = db
        .prepare(
          'UPDATE articles SET read = 1, read_at = COALESCE(read_at, ?), state_version = state_version + 1, updated_at = ? WHERE id = ? AND read = 0',
        )
        .run(now, now, articleId);

      if (readUpdated.changes > 0 || firstOpen) {
        pendingWebhook = 'article.read';
      }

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
          db.prepare(
            `DELETE FROM user_interactions
             WHERE article_id = ?
               AND interaction_type = 'hide'
               AND COALESCE(json_extract(${safeMeta}, '$.auto'), 0) = 1
               AND COALESCE(json_extract(${safeMeta}, '$.reason'), '') != 'preference_model'
               AND COALESCE(json_extract(${safeMeta}, '$.undone_at'), 0) != 0`,
          ).run(articleId);
          // Automatic hides are state management, not negative feedback.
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

      if (!firstOpen) {
        // A prior unread action may have changed the heuristic inputs since the
        // first open, even though this visit adds no new preference evidence.
        updateHeuristicScore(articleId);
        return { skipped: false as const, flags: readCurrentFlags() };
      }

      const { deltasByItem } = updatePreferenceMemoryFromInteractions([
        { articleId, type: 'open' },
      ]);
      const preferenceDeltas = deltasByItem[0] || [];
      db.prepare(
        'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
      ).run(
        crypto.randomUUID(),
        articleId,
        'open',
        now,
        JSON.stringify({ preference_deltas: preferenceDeltas }),
      );

      const refresh = refreshRankingAfterProfileMutations([articleId], {
        wakePoller: false,
      });
      shouldWakePoller = refresh.enabledArticleIds.length > 0;
      return { skipped: false as const, flags: readCurrentFlags() };
    })
    .immediate();

  if (shouldWakePoller) {
    wakePoller();
  }

  if (outcome.skipped || !pendingWebhook) return outcome.flags;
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
  return outcome.flags;
}
