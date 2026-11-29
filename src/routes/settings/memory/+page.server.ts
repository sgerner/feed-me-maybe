import type { PageServerLoad } from './$types';
import { getDb } from '#lib/server/db/index.ts';
import { getDecayedStrength } from '#lib/server/preferences.ts';
import { USER_ARCHIVED_PREFERENCE_WHERE } from '#lib/server/settings.ts';
import {
  formatPreferenceLabel,
  formatPreferenceType,
} from '#lib/utils/preference-format.ts';

export {
  formatPreferenceLabel as _formatPreferenceLabel,
  formatPreferenceType as _formatPreferenceType,
};

type PreferenceMemoryRow = {
  id: string;
  label: string;
  type: string;
  polarity: 'positive' | 'negative';
  strength: number;
  evidence_count: number;
  last_reinforced: number;
  explanation: string;
  created_at: number;
};

type ArchivedPreferenceMemoryRow = {
  original_id: string;
  label: string;
  type: string;
  polarity: 'positive' | 'negative';
  strength: number;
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
    .prepare('SELECT * FROM user_preference_memory')
    .all() as PreferenceMemoryRow[];
  const preferences = rows
    .map((row) => ({
      ...row,
      strength: getDecayedStrength(
        Number(row.strength || 0),
        Number(row.last_reinforced || 0),
      ),
      displayLabel: formatPreferenceLabel(row.label, row.type),
      displayType: formatPreferenceType(row.type, row.polarity),
    }))
    .sort((a, b) => b.strength - a.strength);

  const archivedRows = db
    .prepare(
      `SELECT *
       FROM user_preference_memory_archive
       WHERE ${USER_ARCHIVED_PREFERENCE_WHERE}
       ORDER BY archived_at DESC, original_id ASC`,
    )
    .all() as ArchivedPreferenceMemoryRow[];
  const archivedPreferences = archivedRows.map((row) => ({
    id: row.original_id,
    original_id: row.original_id,
    label: row.label,
    type: row.type,
    polarity: row.polarity,
    strength: getDecayedStrength(
      Number(row.strength || 0),
      Number(row.last_reinforced || 0),
    ),
    evidence_count: row.evidence_count,
    last_reinforced: row.last_reinforced,
    explanation: row.explanation ?? '',
    created_at: row.created_at,
    archive_reason: row.archive_reason,
    archived_at: row.archived_at,
    displayLabel: formatPreferenceLabel(row.label, row.type),
    displayType: formatPreferenceType(row.type, row.polarity),
  }));

  return { preferences, archivedPreferences };
};
