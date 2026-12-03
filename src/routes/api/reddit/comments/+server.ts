import type { RequestHandler } from './$types';
import { readJsonObject } from '#lib/server/request-body.ts';
import { getConfiguredProxyBaseUrl } from '#lib/server/proxy.ts';
import {
  BROWSER_USER_AGENT,
  MAX_JSON_RESPONSE_BYTES,
  fetchSafe,
  readResponseText,
} from '#lib/server/network.ts';
import {
  isRedditUrl,
  normalizeRedditCommentSort,
  normalizeRedditCommentsUrl,
  parseRedditCommentsPayload,
  type RedditCommentSort,
} from '#lib/reddit-comments.ts';
import { recordAppError } from '#lib/server/logging.ts';
import { getRedditUserAgent } from '#lib/server/sources/reddit.ts';

const REDDIT_JSON_CONTENT_TYPES = [
  'application/json',
  'application/ld+json',
] as const;

async function fetchRedditCommentsResponse(
  targetUrl: string,
  userAgent: string,
  proxyBaseUrl?: string,
): Promise<Response> {
  const { response } = await fetchSafe(
    targetUrl,
    {
      headers: {
        'User-Agent': userAgent,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(15000),
    },
    {
      proxyBaseUrl,
      maxBytes: MAX_JSON_RESPONSE_BYTES,
      allowedContentTypes: REDDIT_JSON_CONTENT_TYPES,
    },
  );
  return response;
}

function upstreamCommentsErrorResponse(
  error: unknown,
  message: string,
  details: Record<string, unknown>,
): Response {
  recordAppError({
    source: 'api.reddit.comments',
    error,
    details,
    path: '/api/reddit/comments',
    method: 'POST',
  });
  return Response.json({ error: message }, { status: 502 });
}

export const POST: RequestHandler = async ({ request, locals }) => {
  if (!locals.sessionId) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const body = await readJsonObject(request);
  if (!body) {
    return Response.json({ error: 'Invalid body' }, { status: 400 });
  }

  const url = body.url;
  if (!url || typeof url !== 'string') {
    return Response.json({ error: 'URL is required' }, { status: 400 });
  }

  const rawSort = body.sort;
  let requestedSort: RedditCommentSort | undefined;
  if (rawSort !== undefined && rawSort !== null && rawSort !== '') {
    const normalizedSort = normalizeRedditCommentSort(rawSort);
    if (!normalizedSort) {
      return Response.json({ error: 'Invalid comment sort' }, { status: 400 });
    }
    requestedSort = normalizedSort;
  }

  let jsonUrl: string;
  try {
    jsonUrl = normalizeRedditCommentsUrl(url, requestedSort);
  } catch {
    return Response.json({ error: 'Invalid URL' }, { status: 400 });
  }

  if (!isRedditUrl(url)) {
    return Response.json({ error: 'Not a Reddit URL' }, { status: 400 });
  }

  const proxyBaseUrl = getConfiguredProxyBaseUrl();
  const userAgent = getRedditUserAgent();
  const errorDetails = {
    url,
    jsonUrl,
    targetUrl: jsonUrl,
    sort: requestedSort ?? null,
    useProxy: Boolean(body.useProxy),
    proxyConfigured: Boolean(proxyBaseUrl),
  };

  // Always use proxy for Reddit if available, regardless of what the client said,
  // because we know Reddit blocks most server IPs.
  try {
    let response = await fetchRedditCommentsResponse(
      jsonUrl,
      userAgent,
      proxyBaseUrl,
    );

    if (response.status === 403) {
      await response.body?.cancel();
      const fallbacks: Array<[string, string]> = [
        [jsonUrl.replace('www.reddit.com', 'old.reddit.com'), userAgent],
        [jsonUrl, BROWSER_USER_AGENT],
      ];
      for (const [fallbackUrl, fallbackUserAgent] of fallbacks) {
        const attempt = await fetchRedditCommentsResponse(
          fallbackUrl,
          fallbackUserAgent,
          proxyBaseUrl,
        );
        if (attempt.ok) {
          response = attempt;
          break;
        }
        await attempt.body?.cancel();
      }
    }

    if (!response.ok) {
      await response.body?.cancel();
      const message = `Reddit returned HTTP ${response.status}`;
      return upstreamCommentsErrorResponse(
        new Error(message),
        message,
        errorDetails,
      );
    }

    const data = JSON.parse(
      await readResponseText(response, MAX_JSON_RESPONSE_BYTES),
    );
    if (!Array.isArray(data) || data.length < 2) {
      const message = 'Unexpected Reddit response format';
      return upstreamCommentsErrorResponse(
        new Error(message),
        message,
        errorDetails,
      );
    }

    return Response.json(parseRedditCommentsPayload(data, url));
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Fetch failed';
    return upstreamCommentsErrorResponse(err, msg, errorDetails);
  }
};
