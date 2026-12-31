import type { RequestHandler } from './$types';
import { getDb } from '#lib/server/db/index.ts';
import { annotateFeedSubscriptionStatus } from '#lib/server/feed-preview.ts';
import { getConfiguredProxyBaseUrl } from '#lib/server/proxy.ts';
import { readJsonObject } from '#lib/server/request-body.ts';
import { searchApplePodcasts } from '#lib/server/sources/platforms.ts';

const MAX_PODCAST_SEARCH_QUERY_LENGTH = 200;
const PODCAST_SEARCH_TIMEOUT_MS = 20_000;
const DEFAULT_PODCAST_SEARCH_LIMIT = 10;
const MAX_PODCAST_SEARCH_LIMIT = 10;

export const POST: RequestHandler = async ({ request, locals }) => {
  if (!locals.sessionId) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const body = await readJsonObject(request);
  if (!body) {
    return Response.json({ error: 'Invalid request body' }, { status: 400 });
  }

  const rawQuery = body.query;
  if (typeof rawQuery !== 'string' || !rawQuery.trim()) {
    return Response.json(
      { error: 'Podcast search query is required', field: 'query' },
      { status: 400 },
    );
  }

  const query = rawQuery.trim();
  if (query.length > MAX_PODCAST_SEARCH_QUERY_LENGTH) {
    return Response.json(
      {
        error: `Podcast search query must be ${MAX_PODCAST_SEARCH_QUERY_LENGTH} characters or fewer`,
        field: 'query',
      },
      { status: 400 },
    );
  }

  if (body.use_proxy !== undefined && typeof body.use_proxy !== 'boolean') {
    return Response.json(
      { error: 'use_proxy must be a boolean', field: 'use_proxy' },
      { status: 400 },
    );
  }

  let limit = DEFAULT_PODCAST_SEARCH_LIMIT;
  if (body.limit !== undefined) {
    if (
      typeof body.limit !== 'number' ||
      !Number.isInteger(body.limit) ||
      body.limit < 1 ||
      body.limit > MAX_PODCAST_SEARCH_LIMIT
    ) {
      return Response.json(
        {
          error: `limit must be an integer between 1 and ${MAX_PODCAST_SEARCH_LIMIT}`,
          field: 'limit',
        },
        { status: 400 },
      );
    }
    limit = body.limit;
  }

  const proxyBaseUrl = getConfiguredProxyBaseUrl();
  const requestedUseProxy = body.use_proxy === true && Boolean(proxyBaseUrl);

  const outcome = await searchApplePodcasts({
    query,
    limit,
    overallDeadline: AbortSignal.timeout(PODCAST_SEARCH_TIMEOUT_MS),
    requestedUseProxy,
    canFallbackToProxy: Boolean(proxyBaseUrl),
    effectiveProxyBaseUrl: proxyBaseUrl,
  });

  if (!outcome.ok) {
    return Response.json(
      {
        error: outcome.error,
        ...(outcome.httpStatus !== undefined
          ? { httpStatus: outcome.httpStatus }
          : {}),
      },
      { status: 502 },
    );
  }

  const results = annotateFeedSubscriptionStatus(outcome.results, {
    db: getDb(),
  });

  return Response.json(
    {
      query,
      results,
    },
    { status: 200 },
  );
};
