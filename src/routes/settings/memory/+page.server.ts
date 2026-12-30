import type { PageServerLoad } from './$types';
import { getDb } from '#lib/server/db/index.ts';
import { getReadingInterestMode } from '#lib/server/reading-interests.ts';
import { autoHideStrongDislikesEnabled } from '#lib/server/preferences.ts';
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
  // An explicit deep link takes precedence over a stale search filter.
  const activeQuery = pinnedId
    ? ''
    : (url?.searchParams.get('active')?.trim() ?? '');
  const active = loadStrongestPreferences(db, { pinnedId, query: activeQuery });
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
    readingInterestMode: getReadingInterestMode(db),
    autoHideStrongDislikes: autoHideStrongDislikesEnabled(db),
    preferences: active.preferences,
    counts: active.counts,
    activeQuery,
    activeMatches: active.matches,
    archivedPreferences: archive.archivedPreferences,
    archivedTotal: archive.total,
    archivedMatches: archive.matches,
    archiveQuery,
    hasTrainingHistory,
  };
};
