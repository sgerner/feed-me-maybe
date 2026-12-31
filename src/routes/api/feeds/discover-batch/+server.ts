import type { RequestHandler } from './$types';
import {
  BatchDiscoveryError,
  discoverBatchFeeds,
  fetchHtmlBlogrollCandidates,
  parseExplicitUrlArray,
  parseUrlListInput,
} from '#lib/server/batch-discovery.ts';
import { getConfiguredProxyBaseUrl } from '#lib/server/proxy.ts';
import { readJsonObject } from '#lib/server/request-body.ts';

export const POST: RequestHandler = async ({ request, locals }) => {
  if (!locals.sessionId) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const body = await readJsonObject(request);
  if (!body) {
    return Response.json({ error: 'Invalid body' }, { status: 400 });
  }

  const { text, urls, url, blogrollUrl } = body;
  const hasText = text !== undefined && text !== null;
  const hasUrls = urls !== undefined && urls !== null;
  const rawBlogrollUrl = blogrollUrl !== undefined ? blogrollUrl : url;
  const hasBlogrollUrl =
    rawBlogrollUrl !== undefined && rawBlogrollUrl !== null;

  const providedModes = [hasText, hasUrls, hasBlogrollUrl].filter(
    Boolean,
  ).length;
  if (providedModes === 0) {
    return Response.json(
      { error: 'Provide text, urls, or a blogroll URL to discover feeds.' },
      { status: 400 },
    );
  }
  if (providedModes > 1) {
    return Response.json(
      { error: 'Provide only one of text, urls, or url per request.' },
      { status: 400 },
    );
  }

  const proxyBaseUrl = getConfiguredProxyBaseUrl();

  try {
    if (hasText) {
      if (typeof text !== 'string' || !text.trim()) {
        return Response.json(
          { error: 'URL list text is required' },
          { status: 400 },
        );
      }
      const parsed = parseUrlListInput(text);
      if (parsed.candidates.length === 0) {
        return Response.json(
          { error: 'No URLs were found in the submitted text.' },
          { status: 400 },
        );
      }
      const preview = await discoverBatchFeeds(parsed, { proxyBaseUrl });
      return Response.json(preview);
    }

    if (hasUrls) {
      if (
        !Array.isArray(urls) ||
        urls.length === 0 ||
        !urls.every((entry) => typeof entry === 'string')
      ) {
        return Response.json(
          { error: 'urls must be a non-empty array of URL strings' },
          { status: 400 },
        );
      }
      const parsed = parseExplicitUrlArray(urls);
      if (parsed.candidates.length === 0) {
        return Response.json(
          { error: 'At least one URL is required' },
          { status: 400 },
        );
      }
      const preview = await discoverBatchFeeds(parsed, { proxyBaseUrl });
      return Response.json(preview);
    }

    if (typeof rawBlogrollUrl !== 'string' || !rawBlogrollUrl.trim()) {
      return Response.json(
        { error: 'Blogroll URL is required' },
        { status: 400 },
      );
    }

    const fetched = await fetchHtmlBlogrollCandidates(rawBlogrollUrl, {
      proxyBaseUrl,
    });
    const preview = await discoverBatchFeeds(fetched.parsed, {
      proxyBaseUrl,
      resolvedUrl: fetched.resolvedUrl,
      discoveredFromUrl: fetched.discoveredFromUrl,
    });
    return Response.json(preview);
  } catch (err: unknown) {
    if (err instanceof BatchDiscoveryError) {
      return Response.json({ error: err.message }, { status: 400 });
    }
    throw err;
  }
};
