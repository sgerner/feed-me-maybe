import type { PageServerLoad } from './$types';
import { getDb } from '#lib/server/db/index.ts';
import {
  resolveNetPreferences,
  type PreferenceMemoryInputRow,
} from '#lib/server/preferences.ts';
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
  return { preferences };
};
