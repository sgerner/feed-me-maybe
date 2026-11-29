import { error } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals }) => {
  if (!locals.sessionId) {
    throw error(401, 'Unauthorized');
  }

  return {};
};
