import type { PageServerLoad } from './$types';
import { getDb } from '#lib/server/db/index.ts';
import {
  loadArchivedPreferences,
  loadStrongestPreferences,
} from '#lib/server/memory-page.ts';
import {
  formatPreferenceLabel,
  formatPreferenceType,
} from '#lib/utils/preference-format.ts';

export {
  formatPreferenceLabel as _formatPreferenceLabel,
  formatPreferenceType as _formatPreferenceType,
};

export const load: PageServerLoad = async ({ locals, url }) => {
  if (!locals.sessionId) return {};
  const db = getDb();
  const pinnedId = url?.searchParams.get('pref')?.trim();
  const archiveQuery = url?.searchParams.get('archived')?.trim() ?? '';
  const { preferences, counts } = loadStrongestPreferences(db, { pinnedId });
  const archive = loadArchivedPreferences(db, {
    query: archiveQuery,
    pinnedId,
  });

  const hasTrainingHistory = Boolean(
    db.prepare('SELECT 1 FROM user_preference_memory LIMIT 1').get() ||
    db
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
      .get(),
  );

  return {
    preferences,
    counts,
    archivedPreferences: archive.archivedPreferences,
    archivedTotal: archive.total,
    archivedMatches: archive.matches,
    archiveQuery,
    hasTrainingHistory,
  };
};
