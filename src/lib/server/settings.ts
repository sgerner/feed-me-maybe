import { getDb } from '#lib/server/db/index.ts';
import {
  advanceRankingProviderRevision,
  getRankingProviderSnapshot,
  isRankingProvider,
} from '#lib/server/ranking-provider.ts';
import { isRankingProviderConfigured } from '#lib/server/ai/jev.ts';
import { refreshCombinedScore } from '#lib/server/scoring.ts';
import { reconcileAutoHiddenArticles } from '#lib/server/preferences.ts';
import {
  getRankingFeedbackRevision,
  refreshRankingAfterGlobalProfileMutation,
} from '#lib/server/ranking-freshness.ts';

function updateRankingProvider(value: string): {
  success: boolean;
  message?: string;
  provider?: string;
  configured?: boolean;
  changed?: boolean;
} {
  if (!isRankingProvider(value)) {
    return { success: false, message: 'Invalid ranking provider' };
  }

  const db = getDb();
  const now = Date.now();
  const changed = db
    .transaction(() => {
      const currentProvider = getRankingProviderSnapshot().provider;
      if (currentProvider === value) return false;

      db.prepare(
        `INSERT INTO app_settings (key, value, updated_at)
         VALUES ('ranking_provider', ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           value = excluded.value, updated_at = excluded.updated_at`,
      ).run(value, now);
      advanceRankingProviderRevision(now);
      // Retry-After is provider-specific; carrying Jev's cooldown into a new
      // provider selection can leave the newly selected scorer blocked.
      db.prepare(
        "DELETE FROM app_settings WHERE key = 'provider_cooldown_jev_process'",
      ).run();

      // The legacy jev_score column stores whichever selected provider is
      // active. Clear it before recomputing the fallback ranking so a score
      // from the old model is never reused under the new selection.
      db.prepare(
        `UPDATE articles
         SET jev_score = NULL, jev_processed_at = NULL, jev_error = ''`,
      ).run();
      db.prepare('DELETE FROM ranking_refresh_queue').run();
      db.prepare(
        "DELETE FROM jobs WHERE type = 'jev_process' AND status != 'processing'",
      ).run();

      const revision = getRankingFeedbackRevision();
      const articleIds = db.prepare('SELECT id FROM articles').all() as Array<{
        id: string;
      }>;
      const queueRefresh = db.prepare(
        `INSERT INTO ranking_refresh_queue
           (article_id, requested_revision, heuristic_revision, not_before, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      );
      for (const { id } of articleIds) {
        queueRefresh.run(id, revision, revision, now, now);
        refreshCombinedScore(id);
      }

      return true;
    })
    .immediate();

  return {
    success: true,
    provider: value,
    configured: isRankingProviderConfigured(value),
    changed,
    message: changed
      ? 'Ranking provider updated; article scores are being recalculated'
      : 'Ranking provider is already selected',
  };
}

export function applySettingsMutation(
  key: string,
  value: string,
): {
  success: boolean;
  message?: string;
  provider?: string;
  configured?: boolean;
  changed?: boolean;
} {
  const db = getDb();

  if (key === 'ranking_provider') return updateRankingProvider(value);

  if (key === 'reset_training' && value === 'true') {
    const now = Date.now();
    db.transaction(() => {
      db.prepare(
        `INSERT OR REPLACE INTO user_preference_memory_archive
         (original_id, label, type, polarity, strength, evidence_count,
          last_reinforced, explanation, created_at, archive_reason, archived_at)
         SELECT id, label, type, polarity, strength, evidence_count,
                last_reinforced, explanation, created_at, 'reset_training', ?
         FROM user_preference_memory`,
      ).run(now);
      db.prepare('DELETE FROM user_preference_memory').run();
      reconcileAutoHiddenArticles();
      db.prepare('DELETE FROM user_interactions').run();
      refreshRankingAfterGlobalProfileMutation();
    }).immediate();
    return { success: true, message: 'Training data reset' };
  }

  if (key.startsWith('delete_pref_') && value === 'true') {
    const prefId = key.slice('delete_pref_'.length);
    if (!prefId) return { success: false, message: 'Preference id missing' };
    const now = Date.now();
    db.transaction(() => {
      const target = db
        .prepare('SELECT type, label FROM user_preference_memory WHERE id = ?')
        .get(prefId) as { type: string; label: string } | undefined;
      if (!target) return;

      let deletedChanges: number;
      if (target.type && target.label) {
        db.prepare(
          `INSERT OR REPLACE INTO user_preference_memory_archive
           (original_id, label, type, polarity, strength, evidence_count,
            last_reinforced, explanation, created_at, archive_reason, archived_at)
           SELECT id, label, type, polarity, strength, evidence_count,
                  last_reinforced, explanation, created_at, 'user_deleted', ?
           FROM user_preference_memory
           WHERE type = ? AND label = ?`,
        ).run(now, target.type, target.label);
        deletedChanges = db
          .prepare(
            'DELETE FROM user_preference_memory WHERE type = ? AND label = ?',
          )
          .run(target.type, target.label).changes;
      } else {
        db.prepare(
          `INSERT OR REPLACE INTO user_preference_memory_archive
           (original_id, label, type, polarity, strength, evidence_count,
            last_reinforced, explanation, created_at, archive_reason, archived_at)
           SELECT id, label, type, polarity, strength, evidence_count,
                  last_reinforced, explanation, created_at, 'user_deleted', ?
           FROM user_preference_memory
           WHERE id = ?`,
        ).run(now, prefId);
        deletedChanges = db
          .prepare('DELETE FROM user_preference_memory WHERE id = ?')
          .run(prefId).changes;
      }

      if (deletedChanges > 0) {
        reconcileAutoHiddenArticles();
        refreshRankingAfterGlobalProfileMutation();
      }
    }).immediate();
    return { success: true, message: 'Preference deleted' };
  }

  db.prepare(
    'INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
  ).run(key, value, Date.now());
  return { success: true };
}
