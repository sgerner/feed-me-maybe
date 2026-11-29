import { error } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import {
  DigestQueryError,
  getInitialDigestPageData,
  parseDigestQuery,
} from '#lib/server/digest.ts';

export const load: PageServerLoad = async ({ locals, url }) => {
  if (!locals.sessionId) {
    throw error(401, 'Unauthorized');
  }

  if (!url) {
    return {};
  }

  try {
    const query = parseDigestQuery(url);
    return getInitialDigestPageData(query);
  } catch (err) {
    if (err instanceof DigestQueryError) {
      throw error(400, err.message);
    }
    throw err;
  }
};
