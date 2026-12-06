import type { PageServerLoad } from './$types';
import { getDb } from '#lib/server/db/index.ts';
import {
  resolveArchivedPreferences,
  resolveNetPreferences,
  type ArchivedPreferenceInputRow,
  type PreferenceMemoryInputRow,
} from '#lib/server/preferences.ts';
import { USER_ARCHIVED_PREFERENCE_WHERE } from '#lib/server/settings.ts';
import {
  formatPreferenceLabel,
  formatPreferenceType,
} from '#lib/utils/preference-format.ts';

export {
  formatPreferenceLabel as _formatPreferenceLabel,
  formatPreferenceType as _formatPreferenceType,
};

export const load: PageServerLoad = async ({ locals }) => {
  if (!locals.sessionId) return {};
  const db = getDb();
  const rows = db
    .prepare(
      'SELECT id, label, type, polarity, strength, raw_mass, evidence_count, last_reinforced, explanation, created_at FROM user_preference_memory',
    )
    .all() as PreferenceMemoryInputRow[];
  const preferences = resolveNetPreferences(rows)
    .map((item) => ({
      id: item.id,
      label: item.label,
      type: item.type,
      polarity: item.polarity,
      strength: item.strength,
      evidence_count: item.evidenceCount,
      opposing_evidence_count: item.opposingEvidenceCount,
      last_reinforced: item.lastReinforced,
      explanation: item.explanation,
      created_at: item.createdAt,
      displayLabel: formatPreferenceLabel(item.label, item.type),
      displayType: formatPreferenceType(item.type, item.polarity),
    }))
    .sort((a, b) => b.strength - a.strength);

  const archivedRows = db
    .prepare(
      `SELECT *
       FROM user_preference_memory_archive
       WHERE ${USER_ARCHIVED_PREFERENCE_WHERE}
       ORDER BY archived_at DESC, original_id ASC`,
    )
    .all() as ArchivedPreferenceInputRow[];
  const archivedPreferences = resolveArchivedPreferences(archivedRows)
    .map((item) => ({
      id: item.id,
      original_id: item.originalId,
      label: item.label,
      type: item.type,
      polarity: item.polarity,
      strength: item.strength,
      evidence_count: item.evidenceCount,
      opposing_evidence_count: item.opposingEvidenceCount,
      last_reinforced: item.lastReinforced,
      explanation: item.explanation,
      created_at: item.createdAt,
      archive_reason: item.archiveReason,
      archived_at: item.archivedAt,
      displayLabel: formatPreferenceLabel(item.label, item.type),
      displayType: formatPreferenceType(item.type, item.polarity),
    }))
    .sort((a, b) => b.archived_at - a.archived_at || a.id.localeCompare(b.id));

  const interactionRow = db
    .prepare(
      `SELECT 1 AS found
       FROM user_interactions
       WHERE COALESCE(
         json_extract(
           CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END,
           '$.training_reset_at'
         ),
         0
       ) = 0
       LIMIT 1`,
    )
    .get() as { found?: number } | undefined;
  const hasTrainingHistory = rows.length > 0 || Boolean(interactionRow);

  return { preferences, archivedPreferences, hasTrainingHistory };
};
