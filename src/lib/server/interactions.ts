import { getDb } from '#lib/server/db/index.ts';
import crypto from 'node:crypto';
import {
  updateHeuristicScore,
  updatePreferenceMemoryFromInteraction,
  type PreferenceMemoryDelta,
} from '#lib/server/preferences.ts';
import { refreshRankingAfterProfileMutation } from '#lib/server/ranking-freshness.ts';
import {
  applyArticleState,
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
): void {
  if (type !== 'open') {
    const action: ArticleStateAction = type === 'thumbs_down' ? 'reject' : type;
    applyArticleState({
      articleIds: [articleId],
      action,
      ...(options.visibleArticleIds !== undefined
        ? { visibleArticleIds: options.visibleArticleIds }
        : {}),
    });
    return;
  }

  const db = getDb();
  const now = Date.now();
  let pendingWebhook: 'article.read' | null = null;

  db.transaction(() => {
    // An article can be loaded more than once by SSR, reloads, or client
    // navigation. Keep one implicit open signal per article so repeat visits do
    // not overwhelm explicit feedback in the preference model.
    const openId = crypto.randomUUID();
    const inserted = db
      .prepare(
        `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata)
         SELECT ?, ?, 'open', ?, '{}'
         WHERE NOT EXISTS (
           SELECT 1 FROM user_interactions
           WHERE article_id = ? AND interaction_type = 'open'
         )`,
      )
      .run(openId, articleId, now, articleId);
    const firstOpen = inserted.changes > 0;

    // Open implies read
    db.prepare(
      'UPDATE articles SET read = 1, read_at = COALESCE(read_at, ?), state_version = state_version + 1, updated_at = ? WHERE id = ? AND read = 0',
    ).run(now, now, articleId);

    if (firstOpen) pendingWebhook = 'article.read';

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
      return;
    }

    const preferenceDeltas: PreferenceMemoryDelta[] = [];
    updatePreferenceMemoryFromInteraction(articleId, 'open', preferenceDeltas);
    db.prepare('UPDATE user_interactions SET metadata = ? WHERE id = ?').run(
      JSON.stringify({ preference_deltas: preferenceDeltas }),
      openId,
    );
    refreshRankingAfterProfileMutation(articleId);
  }).immediate();

  if (!pendingWebhook) return;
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
