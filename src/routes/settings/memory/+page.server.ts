import type { PageServerLoad } from './$types';
import { getDb } from '#lib/server/db/index.ts';
import {
  getDecayedStrength,
  readStoredStrengthAndMass,
  resolveNetPreferences,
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

type ArchivedPreferenceMemoryRow = {
  original_id: string;
  label: string;
  type: string;
  polarity: 'positive' | 'negative';
  strength: number;
  raw_mass?: number | null;
  evidence_count: number;
  last_reinforced: number;
  explanation: string;
  created_at: number;
  archive_reason: 'user_deleted' | 'reset_training';
  archived_at: number;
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
      `SELECT original_id, label, type, polarity, strength, raw_mass, evidence_count,
              last_reinforced, explanation, created_at, archive_reason, archived_at
       FROM user_preference_memory_archive
       WHERE ${USER_ARCHIVED_PREFERENCE_WHERE}
       ORDER BY archived_at DESC, original_id ASC`,
    )
    .all() as ArchivedPreferenceMemoryRow[];
  const archivedPreferences = archivedRows.map((row) => {
    const stored = readStoredStrengthAndMass(row.strength, row.raw_mass);
    return {
      id: row.original_id,
      original_id: row.original_id,
      label: row.label,
      type: row.type,
      polarity: row.polarity,
      strength: Math.min(
        1,
        getDecayedStrength(
          stored.storedStrength,
          Number(row.last_reinforced || 0),
        ),
      ),
      evidence_count: row.evidence_count,
      last_reinforced: row.last_reinforced,
      explanation: row.explanation ?? '',
      created_at: row.created_at,
      archive_reason: row.archive_reason,
      archived_at: row.archived_at,
      displayLabel: formatPreferenceLabel(row.label, row.type),
      displayType: formatPreferenceType(row.type, row.polarity),
    };
  });

  return { preferences, archivedPreferences };
};
