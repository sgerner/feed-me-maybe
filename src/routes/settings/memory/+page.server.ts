import type { PageServerLoad } from './$types';
import { getDb } from '#lib/server/db/index.ts';
import {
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

type ArchivedMemoryRow = {
  original_id: string;
  label: string;
  type: string;
  polarity: 'positive' | 'negative';
  strength: number;
  evidence_count: number;
  last_reinforced: number;
  explanation: string | null;
  created_at: number;
  archive_reason: string;
  archived_at: number;
};

export const load: PageServerLoad = async ({ locals }) => {
  if (!locals.sessionId) return {};
  const db = getDb();
  const now = Date.now();
  const rows = db
    .prepare(
      `SELECT id, label, type, polarity, strength, raw_mass, evidence_count,
              last_reinforced, explanation, created_at
       FROM user_preference_memory`,
    )
    .all() as PreferenceMemoryInputRow[];
  const preferences = resolveNetPreferences(rows, { now }).map((row) => ({
    ...row,
    displayLabel: formatPreferenceLabel(row.label, row.type),
    displayType: formatPreferenceType(row.type, row.polarity),
  }));

  const archivedRows = db
    .prepare(
      `SELECT original_id, label, type, polarity, strength, evidence_count,
              last_reinforced, explanation, created_at, archive_reason, archived_at
       FROM user_preference_memory_archive
       WHERE ${USER_ARCHIVED_PREFERENCE_WHERE}
       ORDER BY archived_at DESC`,
    )
    .all() as ArchivedMemoryRow[];

  const activeFeatureKeys = new Set(
    preferences.map((item) => `${item.type}|${item.label}`),
  );
  const archivedByFeature = new Map<string, ArchivedMemoryRow[]>();
  for (const row of archivedRows) {
    const key = `${row.type}|${row.label}`;
    if (activeFeatureKeys.has(key)) continue;
    const list = archivedByFeature.get(key);
    if (list) list.push(row);
    else archivedByFeature.set(key, [row]);
  }

  const archivedPreferences = resolveNetPreferences(
    [...archivedByFeature.values()].flat().map((row) => ({
      id: row.original_id,
      type: row.type,
      label: row.label,
      polarity: row.polarity,
      strength: Math.max(0, Math.min(1, Number(row.strength || 0))),
      raw_mass: Math.max(0, Number(row.strength || 0)),
      evidence_count: row.evidence_count,
      last_reinforced: row.last_reinforced,
      explanation: row.explanation,
      created_at: row.created_at,
    })),
    { now },
  ).map((row) => {
    const sourceRows = archivedByFeature.get(`${row.type}|${row.label}`) || [];
    const latestArchivedAt = sourceRows.reduce(
      (acc, r) => Math.max(acc, Number(r.archived_at || 0)),
      0,
    );
    return {
      ...row,
      archived_at: latestArchivedAt,
      displayLabel: formatPreferenceLabel(row.label, row.type),
      displayType: formatPreferenceType(row.type, row.polarity),
    };
  });

  return { preferences, archivedPreferences };
};
