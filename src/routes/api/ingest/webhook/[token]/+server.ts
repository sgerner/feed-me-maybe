import type { RequestHandler } from './$types';
import {
  NO_REFERRER_POLICY,
  PRIVATE_NO_STORE_CACHE_CONTROL,
} from '#lib/server/auth/tokens.ts';
import { commitFetchedFeedResult } from '#lib/server/feed/ingester.ts';
import { wakePoller } from '#lib/server/poller.ts';
import {
  findWebhookFeedByToken,
  MAX_WEBHOOK_INGEST_BODY_BYTES,
  parseWebhookIngestPayload,
  readBoundedJsonObject,
  WebhookIngestError,
} from '#lib/server/webhook-ingest.ts';

function webhookJsonResponse(
  body: Record<string, unknown>,
  status: number,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': PRIVATE_NO_STORE_CACHE_CONTROL,
      'Referrer-Policy': NO_REFERRER_POLICY,
    },
  });
}

export const POST: RequestHandler = async ({ params, request }) => {
  const token = params.token ?? '';
  const feed = findWebhookFeedByToken(token);
  if (!feed) {
    return webhookJsonResponse({ error: 'Unauthorized' }, 401);
  }

  if (!feed.enabled) {
    return webhookJsonResponse(
      { error: 'Feed is paused', reason: 'feed_disabled' },
      409,
    );
  }

  let body: Record<string, unknown>;
  try {
    body = await readBoundedJsonObject(request, MAX_WEBHOOK_INGEST_BODY_BYTES);
  } catch (err) {
    if (err instanceof WebhookIngestError) {
      return webhookJsonResponse(
        {
          error: err.message,
          ...(err.field ? { field: err.field } : {}),
        },
        err.status,
      );
    }
    return webhookJsonResponse({ error: 'Invalid request body' }, 400);
  }

  const nowMs = Date.now();
  let parsed: ReturnType<typeof parseWebhookIngestPayload>;
  try {
    parsed = parseWebhookIngestPayload(body, feed.id, nowMs);
  } catch (err) {
    if (err instanceof WebhookIngestError) {
      return webhookJsonResponse(
        {
          error: err.message,
          ...(err.field ? { field: err.field } : {}),
        },
        err.status,
      );
    }
    return webhookJsonResponse({ error: 'Invalid webhook payload' }, 400);
  }

  const result = commitFetchedFeedResult({
    feedId: feed.id,
    fetchResult: parsed.fetchResult,
    startedAt: nowMs,
    now: nowMs,
    customTitle: Boolean(feed.custom_title),
    fetchCountSinceChange: 0,
  });

  if (!result.success) {
    return webhookJsonResponse(
      { error: result.error || 'Failed to ingest webhook item' },
      500,
    );
  }

  if ((result.jobsQueued ?? 0) > 0) {
    wakePoller();
  }

  const inserted = result.articlesNew > 0;
  return webhookJsonResponse(
    {
      ok: true,
      feedId: feed.id,
      articlesFound: result.articlesFound,
      articlesNew: result.articlesNew,
      deduplicated: !inserted,
    },
    inserted ? 201 : 200,
  );
};
