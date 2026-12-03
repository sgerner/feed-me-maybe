import crypto from 'node:crypto';
import { getDb } from '#lib/server/db/index.ts';
import {
  advanceRankingProviderRevision,
  getRankingProviderSnapshot,
  isRankingProvider,
} from '#lib/server/ranking-provider.ts';
import { isRankingProviderConfigured } from '#lib/server/ai/jev.ts';
import { clearProviderScoresAndRefreshCombinedScores } from '#lib/server/scoring.ts';
import {
  applyPreferenceModelToArticles,
  getDecayMultiplier,
  readStoredStrengthAndMass,
  reconcileAutoHiddenArticlesWithDetails,
} from '#lib/server/preferences.ts';
import { wakePoller } from '#lib/server/poller.ts';
import {
  getRankingFeedbackRevision,
  queueActiveWindowRankingRefresh,
  refreshRankingAfterGlobalProfileMutation,
} from '#lib/server/ranking-freshness.ts';

export const USER_ARCHIVED_PREFERENCE_WHERE = `
  archive_reason IN ('user_deleted', 'reset_training')
  AND polarity IN ('positive', 'negative')
  AND TRIM(label) != ''
  AND TRIM(type) != ''
  AND lower(label) NOT LIKE '%objectobject%'
  AND lower(label) NOT LIKE '%[object%'
  AND lower(label) NOT LIKE '%undefined%'
`;

type ArchivedPreferenceRow = {
  original_id: string;
  label: string;
  type: string;
  polarity: 'positive' | 'negative';
  strength: number;
  raw_mass: number | null;
  evidence_count: number;
  last_reinforced: number;
  explanation: string | null;
  created_at: number;
  archive_reason: string;
  archived_at: number;
};

function isValidRestorableArchiveRow(row: ArchivedPreferenceRow): boolean {
  if (
    row.archive_reason !== 'user_deleted' &&
    row.archive_reason !== 'reset_training'
  ) {
    return false;
  }
  if (row.polarity !== 'positive' && row.polarity !== 'negative') {
    return false;
  }
  const label = (row.label || '').trim();
  const type = (row.type || '').trim();
  if (!label || !type) return false;
  const lowerLabel = label.toLowerCase();
  if (
    lowerLabel.includes('objectobject') ||
    lowerLabel.includes('[object') ||
    lowerLabel.includes('undefined')
  ) {
    return false;
  }
  return true;
}

function restoreArchivedRows(
  rows: ArchivedPreferenceRow[],
  now: number,
): number {
  const db = getDb();
  const findMatching = db.prepare(
    `SELECT id, strength, raw_mass, evidence_count, last_reinforced, explanation
     FROM user_preference_memory
     WHERE type = ? AND label = ? AND polarity = ?
     ORDER BY COALESCE(raw_mass, strength, 0) DESC, strength DESC
     LIMIT 1`,
  );
  const idExists = db.prepare(
    'SELECT 1 FROM user_preference_memory WHERE id = ? LIMIT 1',
  );
  const updateExisting = db.prepare(
    `UPDATE user_preference_memory
     SET strength = ?, raw_mass = ?, evidence_count = ?, last_reinforced = ?, explanation = ?
     WHERE id = ?`,
  );
  const insertRestored = db.prepare(
    `INSERT INTO user_preference_memory
       (id, label, type, polarity, strength, raw_mass, evidence_count, last_reinforced, explanation, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const deleteArchived = db.prepare(
    'DELETE FROM user_preference_memory_archive WHERE original_id = ?',
  );

  let restoredCount = 0;
  for (const row of rows) {
    if (!isValidRestorableArchiveRow(row)) continue;
    const rowStored = readStoredStrengthAndMass(row.strength, row.raw_mass);
    const existing = findMatching.get(row.type, row.label, row.polarity) as
      | {
          id: string;
          strength: number;
          raw_mass: number | null;
          evidence_count: number;
          last_reinforced: number;
          explanation: string | null;
        }
      | undefined;

    if (existing) {
      const existingStored = readStoredStrengthAndMass(
        existing.strength,
        existing.raw_mass,
      );
      const combinedMass = Math.max(
        0.02,
        existingStored.storedMass *
          getDecayMultiplier(Number(existing.last_reinforced || 0), now) +
          rowStored.storedMass *
            getDecayMultiplier(Number(row.last_reinforced || 0), now),
      );
      const combinedStrength = Math.max(0.02, Math.min(1, combinedMass));
      const combinedEvidence = Math.max(
        1,
        Math.max(0, Number(existing.evidence_count || 0)) +
          Math.max(0, Number(row.evidence_count || 0)),
      );
      const explanation =
        (existing.explanation || '').trim() || (row.explanation || '').trim();
      updateExisting.run(
        combinedStrength,
        combinedMass,
        combinedEvidence,
        now,
        explanation,
        existing.id,
      );
    } else {
      const targetId = idExists.get(row.original_id)
        ? crypto.randomUUID()
        : row.original_id;
      const restoredStrength = Math.max(
        0.02,
        Math.min(1, rowStored.storedStrength),
      );
      const restoredMass = Math.max(restoredStrength, rowStored.storedMass);
      insertRestored.run(
        targetId,
        row.label,
        row.type,
        row.polarity,
        restoredStrength,
        restoredMass,
        Math.max(1, Number(row.evidence_count || 1)),
        Number(row.last_reinforced || now),
        row.explanation ?? '',
        Number(row.created_at || now),
      );
    }
    deleteArchived.run(row.original_id);
    restoredCount += 1;
  }

  return restoredCount;
}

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

function applyRestoredNegativePreferences(): void {
  const db = getDb();
  const visibleCandidates = db
    .prepare(
      `SELECT a.id FROM articles a
       JOIN feeds f ON f.id = a.feed_id
       WHERE f.enabled = 1
         AND a.cleared_at IS NULL
         AND COALESCE(a.hidden, 0) = 0
         AND COALESCE(a.rejected, 0) = 0
         AND COALESCE(a.thumbs_down, 0) = 0`,
    )
    .all() as Array<{ id: string }>;
  if (visibleCandidates.length > 0) {
    applyPreferenceModelToArticles(
      visibleCandidates.map((row) => row.id),
      { skipHeuristicUpdate: true },
    );
  }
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
         (original_id, label, type, polarity, strength, raw_mass, evidence_count,
          last_reinforced, explanation, created_at, archive_reason, archived_at)
         SELECT id, label, type, polarity,
                MIN(1.0, MAX(0.0, COALESCE(strength, 0))),
                MAX(
                  MIN(1.0, MAX(0.0, COALESCE(strength, 0))),
                  COALESCE(raw_mass, strength, 0)
                ),
                evidence_count, last_reinforced, explanation, created_at,
                'reset_training', ?
         FROM user_preference_memory`,
      ).run(now);
      db.prepare('DELETE FROM user_preference_memory').run();
      const reconciled = reconcileAutoHiddenArticlesWithDetails({
        now,
        db,
        skipHeuristicUpdate: true,
      });

      const preservedHideRows = db
        .prepare(
          `SELECT ui.id
           FROM user_interactions ui
           JOIN articles a ON a.id = ui.article_id
           WHERE a.hidden = 1
             AND a.cleared_at IS NULL
             AND ui.interaction_type = 'hide'
             AND COALESCE(
               json_extract(
                 CASE WHEN json_valid(ui.metadata) THEN ui.metadata ELSE '{}' END,
                 '$.undone_at'
               ),
               0
             ) = 0
             AND (
               COALESCE(
                 json_extract(
                   CASE WHEN json_valid(ui.metadata) THEN ui.metadata ELSE '{}' END,
                   '$.auto'
                 ),
                 0
               ) = 0
               OR COALESCE(
                 json_extract(
                   CASE WHEN json_valid(ui.metadata) THEN ui.metadata ELSE '{}' END,
                   '$.reason'
                 ),
                 'hide_on_open'
               ) != 'preference_model'
             )
             AND NOT EXISTS (
               SELECT 1
               FROM user_interactions newer
               WHERE newer.article_id = ui.article_id
                 AND newer.interaction_type IN ('unhide', 'restore', 'unreject', 'boost')
                 AND COALESCE(
                   json_extract(
                     CASE WHEN json_valid(newer.metadata) THEN newer.metadata ELSE '{}' END,
                     '$.undone_at'
                   ),
                   0
                 ) = 0
                 AND (
                   newer.timestamp > ui.timestamp
                   OR (newer.timestamp = ui.timestamp AND newer.rowid > ui.rowid)
                 )
             )`,
        )
        .all() as Array<{ id: string }>;

      if (preservedHideRows.length > 0) {
        const preservedJson = JSON.stringify(
          preservedHideRows.map((row) => row.id),
        );
        db.prepare(
          `UPDATE user_interactions
           SET metadata = json_remove(
             json_set(
               CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END,
               '$.training_reset_at',
               ?
             ),
             '$.preference_deltas'
           )
           WHERE id IN (SELECT value FROM json_each(?))`,
        ).run(now, preservedJson);
        db.prepare(
          'DELETE FROM user_interactions WHERE id NOT IN (SELECT value FROM json_each(?))',
        ).run(preservedJson);
      } else {
        db.prepare('DELETE FROM user_interactions').run();
      }

      refreshRankingAfterGlobalProfileMutation({
        interactionsCleared: true,
        unhiddenArticleIds: reconciled.unhiddenArticleIds,
      });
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
           (original_id, label, type, polarity, strength, raw_mass, evidence_count,
            last_reinforced, explanation, created_at, archive_reason, archived_at)
           SELECT id, label, type, polarity,
                  MIN(1.0, MAX(0.0, COALESCE(strength, 0))),
                  MAX(
                    MIN(1.0, MAX(0.0, COALESCE(strength, 0))),
                    COALESCE(raw_mass, strength, 0)
                  ),
                  evidence_count, last_reinforced, explanation, created_at,
                  'user_deleted', ?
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
           (original_id, label, type, polarity, strength, raw_mass, evidence_count,
            last_reinforced, explanation, created_at, archive_reason, archived_at)
           SELECT id, label, type, polarity,
                  MIN(1.0, MAX(0.0, COALESCE(strength, 0))),
                  MAX(
                    MIN(1.0, MAX(0.0, COALESCE(strength, 0))),
                    COALESCE(raw_mass, strength, 0)
                  ),
                  evidence_count, last_reinforced, explanation, created_at,
                  'user_deleted', ?
           FROM user_preference_memory
           WHERE id = ?`,
        ).run(now, prefId);
        deletedChanges = db
          .prepare('DELETE FROM user_preference_memory WHERE id = ?')
          .run(prefId).changes;
      }

      if (deletedChanges > 0) {
        refreshRankingAfterGlobalProfileMutation();
      }
    }).immediate();
    return { success: true, message: 'Preference deleted' };
  }

  if (key.startsWith('restore_pref_') && value === 'true') {
    const prefId = key.slice('restore_pref_'.length).trim();
    if (!prefId) return { success: false, message: 'Preference id missing' };
    const now = Date.now();
    const restored = db
      .transaction(() => {
        const rows = db
          .prepare(
            `SELECT original_id, label, type, polarity, strength, raw_mass, evidence_count,
                    last_reinforced, explanation, created_at, archive_reason, archived_at
             FROM user_preference_memory_archive
             WHERE original_id = ?
               AND ${USER_ARCHIVED_PREFERENCE_WHERE}`,
          )
          .all(prefId) as ArchivedPreferenceRow[];
        const count = restoreArchivedRows(rows, now);
        if (count > 0) {
          if (rows.some((row) => row.polarity === 'negative')) {
            applyRestoredNegativePreferences();
          }
          refreshRankingAfterGlobalProfileMutation();
        }
        return count;
      })
      .immediate();
    if (restored === 0) {
      return {
        success: false,
        message: 'Archived preference cannot be restored',
      };
    }
    return { success: true, message: 'Preference restored' };
  }

  if (key === 'restore_archived_training' && value === 'true') {
    const now = Date.now();
    const restored = db
      .transaction(() => {
        const rows = db
          .prepare(
            `SELECT original_id, label, type, polarity, strength, raw_mass, evidence_count,
                    last_reinforced, explanation, created_at, archive_reason, archived_at
             FROM user_preference_memory_archive
             WHERE ${USER_ARCHIVED_PREFERENCE_WHERE}
             ORDER BY archived_at ASC, original_id ASC`,
          )
          .all() as ArchivedPreferenceRow[];
        const count = restoreArchivedRows(rows, now);
        if (count > 0) {
          if (rows.some((row) => row.polarity === 'negative')) {
            applyRestoredNegativePreferences();
          }
          refreshRankingAfterGlobalProfileMutation();
        }
        return count;
      })
      .immediate();
    if (restored === 0) {
      return {
        success: false,
        message: 'No archived preferences to restore',
      };
    }
    return {
      success: true,
      message:
        restored === 1
          ? '1 preference restored'
          : `${restored} preferences restored`,
    };
  }

  db.prepare(
    'INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
  ).run(key, value, Date.now());
  return { success: true };
}
