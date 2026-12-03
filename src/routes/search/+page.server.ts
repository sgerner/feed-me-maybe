import { listSavedSearches } from '#lib/server/saved-searches.ts';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, depends }) => {
  if (!locals.sessionId) {
    return {
      savedSearches: [],
    };
  }

  depends('app:reader-counts');
  const savedSearches = (locals.savedSearches ??= listSavedSearches());
  locals.pinnedSearches ??= savedSearches.filter((search) => search.pinned);

  return {
    savedSearches,
  };
};
