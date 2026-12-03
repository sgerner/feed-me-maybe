import type { RequestHandler } from './$types';
import { getDb } from '#lib/server/db/index.ts';
import {
  cacheDiscoveredFeedCandidates,
  discoverAndValidateFeedSource,
  normalizeFeedUrl,
} from '#lib/server/feed-management.ts';
import {
  buildFeedPreviewCandidates,
  cacheDiscoveredFeedPreview,
} from '#lib/server/feed-preview.ts';
import { validatePublicUrl } from '#lib/server/network.ts';
import { getConfiguredProxyBaseUrl } from '#lib/server/proxy.ts';
import { readJsonObject } from '#lib/server/request-body.ts';

export const POST: RequestHandler = async ({ request, locals }) => {
  if (!locals.sessionId) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const body = await readJsonObject(request);
  if (!body) {
    return Response.json({ error: 'Invalid request body' }, { status: 400 });
  }

  const requestedUrl = body.url;
  if (typeof requestedUrl !== 'string' || !requestedUrl.trim()) {
    return Response.json(
      { error: 'Feed URL is required', field: 'url' },
      { status: 400 },
    );
  }

  let url: string;
  try {
    url = normalizeFeedUrl(validatePublicUrl(requestedUrl.trim()).href);
  } catch {
    return Response.json(
      { error: 'Only public http/https feed URLs are supported', field: 'url' },
      { status: 400 },
    );
  }

  const proxyBaseUrl = getConfiguredProxyBaseUrl();
  const discovered = await discoverAndValidateFeedSource({
    url,
    proxyBaseUrl,
  });

  if (!discovered.ok) {
    return Response.json(
      {
        error: discovered.error,
        field: 'url',
      },
      { status: 422 },
    );
  }

  const nowMs = Date.now();
  cacheDiscoveredFeedPreview({
    requestedUrl: url,
    discovered,
    proxyBaseUrl,
    nowMs,
  });

  const discoveryToken =
    discovered.sourceType === 'rss' && discovered.candidates.length > 0
      ? cacheDiscoveredFeedCandidates({
          sessionId: locals.sessionId,
          sourceUrl: url,
          candidates: discovered.candidates,
          now: nowMs,
        })
      : undefined;

  const candidates = buildFeedPreviewCandidates(discovered, {
    db: getDb(),
    nowMs,
  });

  return Response.json(
    {
      requestedUrl: url,
      sourceType: discovered.sourceType,
      ...(discoveryToken ? { discoveryToken } : {}),
      candidates,
    },
    { status: 200 },
  );
};
