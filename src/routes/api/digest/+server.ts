import type { RequestHandler } from './$types';
import { hasReadApiAuth } from '#lib/server/auth/tokens.ts';
import {
  DigestQueryError,
  DigestSnapshotNotFoundError,
  getWeeklyDigestArticles,
  hasDigestSnapshot,
  parseDigestQuery,
  projectDigestResponse,
} from '#lib/server/digest.ts';

export const GET: RequestHandler = async ({ locals, url, request }) => {
  if (!hasReadApiAuth(locals)) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const query = parseDigestQuery(url);
    const digest = await getWeeklyDigestArticles({
      ...query,
      forceRefresh: locals.sessionId ? query.forceRefresh : false,
      signal: request?.signal,
    });
    return Response.json(projectDigestResponse(digest));
  } catch (err) {
    if (err instanceof DigestQueryError) {
      return Response.json({ error: err.message }, { status: 400 });
    }
    if (err instanceof DigestSnapshotNotFoundError) {
      return Response.json(
        { error: err.message, code: err.code },
        { status: err.status },
      );
    }
    if (err instanceof Error && err.message.startsWith('days must be')) {
      return Response.json({ error: err.message }, { status: 400 });
    }
    if (request?.signal?.aborted) {
      return Response.json({ error: 'Request aborted' }, { status: 499 });
    }
    console.error('[api] Failed to build weekly digest:', err);
    return Response.json(
      { error: 'Failed to build weekly digest' },
      { status: 500 },
    );
  }
};

export const HEAD: RequestHandler = async ({ locals, url }) => {
  if (!hasReadApiAuth(locals)) {
    return new Response(null, {
      status: 401,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  try {
    const query = parseDigestQuery(url);
    if (query.signature && !hasDigestSnapshot(query.signature)) {
      return new Response(null, {
        status: 404,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(null, {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  } catch (err) {
    if (err instanceof DigestQueryError) {
      return new Response(null, {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (err instanceof Error && err.message.startsWith('days must be')) {
      return new Response(null, {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    console.error('[api] Failed to probe weekly digest:', err);
    return new Response(null, {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    });
  }
};
