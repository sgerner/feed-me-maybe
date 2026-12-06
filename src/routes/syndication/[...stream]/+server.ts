import type { RequestHandler } from './$types';
import {
  extractRequestTokenCredentials,
  hasSyndicationAuth,
  NO_REFERRER_POLICY,
  PRIVATE_NO_STORE_CACHE_CONTROL,
  validateReadToken,
} from '#lib/server/auth/tokens.ts';
import { ensureDatabaseInitialized } from '#lib/server/db/migrate.ts';
import {
  buildSyndicationHttpResponse,
  parseSyndicationRoute,
  resolveSyndicationFeed,
  SyndicationRequestError,
} from '#lib/server/syndication.ts';

function errorJson(message: string, status: number): Response {
  return new Response(JSON.stringify({ error: message }), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': PRIVATE_NO_STORE_CACHE_CONTROL,
      'Referrer-Policy': NO_REFERRER_POLICY,
    },
  });
}

export const GET: RequestHandler = async ({ params, url, request, locals }) => {
  ensureDatabaseInitialized();

  // Support both hooks.server.ts resolution and direct handler invocation in tests.
  if (!locals.readToken) {
    const creds = extractRequestTokenCredentials(request, url);
    if (creds.kind === 'invalid') {
      return errorJson('Unauthorized', 401);
    }
    if (creds.kind === 'present') {
      const validated = validateReadToken(creds.secret, {
        source: creds.source,
      });
      if (!validated) {
        return errorJson('Unauthorized', 401);
      }
      locals.readToken = validated;
      locals.userId = validated.userId || 'admin';
    }
  }

  if (!hasSyndicationAuth(locals)) {
    return errorJson('Unauthorized', 401);
  }

  try {
    const parsedRoute = parseSyndicationRoute(params.stream ?? '', url);
    const feed = await resolveSyndicationFeed(
      parsedRoute,
      url,
      request?.signal,
    );
    return buildSyndicationHttpResponse(request, feed, parsedRoute.format);
  } catch (err: unknown) {
    if (err instanceof SyndicationRequestError) {
      return errorJson(err.message, err.status);
    }
    if (request?.signal?.aborted) {
      return errorJson('Request aborted', 499);
    }
    console.error('[syndication] Failed to build outbound feed:', err);
    return errorJson('Failed to build syndication feed', 500);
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
