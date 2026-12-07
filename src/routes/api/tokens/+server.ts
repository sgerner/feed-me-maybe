import type { RequestHandler } from './$types';
import {
  createReadToken,
  listReadTokens,
  NO_REFERRER_POLICY,
  PRIVATE_NO_STORE_CACHE_CONTROL,
  ReadTokenError,
  revokeReadToken,
} from '#lib/server/auth/tokens.ts';
import { ensureDatabaseInitialized } from '#lib/server/db/migrate.ts';
import { readJsonObject } from '#lib/server/request-body.ts';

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

function requireAdminSession(locals: App.Locals): Response | null {
  if (locals.readToken) {
    return privateJson(
      { error: 'Read tokens are not permitted on this endpoint' },
      403,
    );
  }
  if (!locals.sessionId) {
    return privateJson({ error: 'Unauthorized' }, 401);
  }
  return null;
}

export const GET: RequestHandler = async ({ locals }) => {
  const denied = requireAdminSession(locals);
  if (denied) return denied;

  ensureDatabaseInitialized();
  return privateJson({ tokens: listReadTokens() });
};

export const POST: RequestHandler = async ({ request, locals }) => {
  const denied = requireAdminSession(locals);
  if (denied) return denied;

  const body = await readJsonObject(request);
  if (!body) {
    return privateJson({ error: 'Invalid request body' }, 400);
  }

  ensureDatabaseInitialized();
  try {
    const created = createReadToken({
      name: body.name,
      scope: body.scope,
      userId: locals.userId || 'admin',
    });
    return privateJson(created, 201);
  } catch (err: unknown) {
    if (err instanceof ReadTokenError) {
      return privateJson(
        {
          error: err.message,
          ...(err.field ? { field: err.field } : {}),
        },
        err.status,
      );
    }
    return privateJson({ error: 'Failed to create token' }, 500);
  }
};

export const DELETE: RequestHandler = async ({ request, locals }) => {
  const denied = requireAdminSession(locals);
  if (denied) return denied;

  const body = await readJsonObject(request);
  if (!body) {
    return privateJson({ error: 'Invalid request body' }, 400);
  }
  if (typeof body.id !== 'string' || !body.id.trim()) {
    return privateJson({ error: 'id is required' }, 400);
  }

  ensureDatabaseInitialized();
  return revokeReadToken(body.id)
    ? privateJson({ success: true })
    : privateJson({ error: 'Token not found' }, 404);
};
