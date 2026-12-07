import type { RequestHandler } from './$types';
import { hasReadApiAuth } from '#lib/server/auth/tokens.ts';
import {
  DigestQueryError,
  DigestSnapshotNotFoundError,
  getWeeklyDigestArticles,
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

export const HEAD: RequestHandler = async (event) => {
  const response = await GET(event);
  return new Response(null, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
};
