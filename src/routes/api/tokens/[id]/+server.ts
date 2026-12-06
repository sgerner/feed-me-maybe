import type { RequestHandler } from './$types';
import {
  NO_REFERRER_POLICY,
  PRIVATE_NO_STORE_CACHE_CONTROL,
  revokeReadToken,
} from '#lib/server/auth/tokens.ts';
import { ensureDatabaseInitialized } from '#lib/server/db/migrate.ts';

function privateJson(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': PRIVATE_NO_STORE_CACHE_CONTROL,
      'Referrer-Policy': NO_REFERRER_POLICY,
    },
  });
}

export const DELETE: RequestHandler = async ({ params, locals }) => {
  if (locals.readToken) {
    return privateJson(
      { error: 'Read tokens are not permitted on this endpoint' },
      403,
    );
  }
  if (!locals.sessionId) {
    return privateJson({ error: 'Unauthorized' }, 401);
  }

  const id = (params.id || '').trim();
  if (!id) {
    return privateJson({ error: 'id is required' }, 400);
  }

  ensureDatabaseInitialized();
  return revokeReadToken(id)
    ? privateJson({ success: true })
    : privateJson({ error: 'Token not found' }, 404);
};
