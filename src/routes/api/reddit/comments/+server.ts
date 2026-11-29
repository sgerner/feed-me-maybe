import type { RequestHandler } from './$types';
import { readPrivateEnv } from '#lib/server/env.ts';
import { readJsonObject } from '#lib/server/request-body.ts';
import { getConfiguredProxyBaseUrl } from '#lib/server/proxy.ts';
import {
  MAX_JSON_RESPONSE_BYTES,
  fetchSafe,
  readResponseText,
} from '#lib/server/network.ts';
import {
  normalizeRedditCommentSort,
  normalizeRedditCommentsUrl,
  parseRedditCommentsPayload,
} from '#lib/reddit-comments.ts';
import { recordAppError } from '#lib/server/logging.ts';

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

  if (!url.includes('reddit.com')) {
    return Response.json({ error: 'Not a Reddit URL' }, { status: 400 });
  }

  let requestedSort: string | undefined;
  if (body.sort !== undefined && body.sort !== null && body.sort !== '') {
    const normalizedSort = normalizeRedditCommentSort(body.sort);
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

  const proxyBaseUrl = getConfiguredProxyBaseUrl();
  const userAgent =
    readPrivateEnv('REDDIT_USER_AGENT')?.trim() ||
    'web:feed-me-maybe:v1.0 (by /u/sgerner)';

  // Always use proxy for Reddit if available, regardless of what the client said,
  // because we know Reddit blocks most server IPs.
  let response;
  try {
    response = (
      await fetchSafe(
        jsonUrl,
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
          allowedContentTypes: ['application/json', 'application/ld+json'],
        },
      )
    ).response;

    // If we get a 403, try old.reddit.com as it sometimes has different blocking rules
    if (response.status === 403) {
      await response.body?.cancel();
      const oldRedditUrl = jsonUrl.replace('www.reddit.com', 'old.reddit.com');
      const secondAttempt = (
        await fetchSafe(
          oldRedditUrl,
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
            allowedContentTypes: ['application/json', 'application/ld+json'],
          },
        )
      ).response;
      if (secondAttempt.ok) {
        response = secondAttempt;
      } else {
        await secondAttempt.body?.cancel();
      }
    }

    // If still 403, try with a browser User-Agent
    if (response.status === 403) {
      await response.body?.cancel();
      const browserUA =
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
      const thirdAttempt = (
        await fetchSafe(
          jsonUrl,
          {
            headers: {
              'User-Agent': browserUA,
              Accept: 'application/json',
            },
            signal: AbortSignal.timeout(15000),
          },
          {
            proxyBaseUrl,
            maxBytes: MAX_JSON_RESPONSE_BYTES,
            allowedContentTypes: ['application/json', 'application/ld+json'],
          },
        )
      ).response;
      if (thirdAttempt.ok) {
        response = thirdAttempt;
      } else {
        await thirdAttempt.body?.cancel();
      }
    }

    if (!response.ok) {
      await response.body?.cancel();
      recordAppError({
        source: 'api.reddit.comments',
        error: new Error(`Reddit returned HTTP ${response.status}`),
        details: {
          url,
          jsonUrl,
          targetUrl: jsonUrl,
          useProxy: Boolean(body.useProxy),
          proxyConfigured: Boolean(proxyBaseUrl),
        },
        path: '/api/reddit/comments',
        method: 'POST',
      });
      return Response.json(
        { error: `Reddit returned HTTP ${response.status}` },
        { status: 502 },
      );
    }

    const data = JSON.parse(
      await readResponseText(response, MAX_JSON_RESPONSE_BYTES),
    );
    if (!Array.isArray(data) || data.length < 2) {
      recordAppError({
        source: 'api.reddit.comments',
        error: new Error('Unexpected Reddit response format'),
        details: {
          url,
          jsonUrl,
          targetUrl: jsonUrl,
          useProxy: Boolean(body.useProxy),
          proxyConfigured: Boolean(proxyBaseUrl),
        },
        path: '/api/reddit/comments',
        method: 'POST',
      });
      return Response.json(
        { error: 'Unexpected Reddit response format' },
        { status: 502 },
      );
    }

    return Response.json(parseRedditCommentsPayload(data, url));
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Fetch failed';
    recordAppError({
      source: 'api.reddit.comments',
      error: err,
      details: {
        url,
        jsonUrl,
        targetUrl: jsonUrl,
        useProxy: Boolean(body.useProxy),
        proxyConfigured: Boolean(proxyBaseUrl),
      },
      path: '/api/reddit/comments',
      method: 'POST',
    });
    return Response.json({ error: msg }, { status: 502 });
  }
};
