import { getDb } from '#lib/server/db/index.ts';
import {
  advanceRankingProviderRevision,
  getRankingProviderSnapshot,
  isRankingProvider,
} from '#lib/server/ranking-provider.ts';
import { isRankingProviderConfigured } from '#lib/server/ai/jev.ts';
import { clearProviderScoresAndRefreshCombinedScores } from '#lib/server/scoring.ts';
import { reconcileAutoHiddenArticles } from '#lib/server/preferences.ts';
import { wakePoller } from '#lib/server/poller.ts';
import {
  getRankingFeedbackRevision,
  queueActiveWindowRankingRefresh,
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
      // active. Clear it and recompute fallback combined scores in one pass so
      // old provider scores are never reused under the new selection.
      clearProviderScoresAndRefreshCombinedScores();
      db.prepare('DELETE FROM ranking_refresh_queue').run();
      db.prepare(
        "DELETE FROM jobs WHERE type = 'jev_process' AND status != 'processing'",
      ).run();

      const revision = getRankingFeedbackRevision();
      queueActiveWindowRankingRefresh({
        now,
        revision,
        respectRateLimit: false,
      });

      return true;
    })
    .immediate();

  if (changed) {
    wakePoller();
  }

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
      reconcileAutoHiddenArticles({ now, db, skipScoreUpdate: true });
      db.prepare('DELETE FROM user_interactions').run();
      refreshRankingAfterGlobalProfileMutation({ interactionsCleared: true });
    }).immediate();
    return { success: true, message: 'Training data reset' };
  }

  if (key.startsWith('delete_pref_') && value === 'true') {
    const prefId = key.slice('delete_pref_'.length);
    if (!prefId) return { success: false, message: 'Preference id missing' };
    const now = Date.now();
    db.transaction(() => {
      db.prepare(
        `INSERT OR REPLACE INTO user_preference_memory_archive
         (original_id, label, type, polarity, strength, evidence_count,
          last_reinforced, explanation, created_at, archive_reason, archived_at)
         SELECT id, label, type, polarity, strength, evidence_count,
                last_reinforced, explanation, created_at, 'user_deleted', ?
         FROM user_preference_memory
         WHERE id = ?`,
      ).run(now, prefId);
      const deleted = db
        .prepare('DELETE FROM user_preference_memory WHERE id = ?')
        .run(prefId);
      if (deleted.changes > 0) {
        reconcileAutoHiddenArticles({ now, db, skipScoreUpdate: true });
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
