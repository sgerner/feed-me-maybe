import type { RequestHandler } from './$types';
import { testWebhook } from '#lib/server/webhooks.ts';
import {
  requireWebhookParamId,
  requireWebhookSession,
  webhookNotFoundResponse,
} from '#lib/server/webhook-http.ts';

export const POST: RequestHandler = async ({ params, locals }) => {
  const unauthorized = requireWebhookSession(locals);
  if (unauthorized) return unauthorized;

  const paramId = requireWebhookParamId(params);
  if (paramId.error) return paramId.error;

  try {
    const result = await testWebhook(paramId.id);
    return Response.json(result);
  } catch (err) {
    const notFound = webhookNotFoundResponse(err);
    if (notFound) return notFound;

    return Response.json(
      {
        ok: false,
        status: null,
        durationMs: 0,
        error: err instanceof Error ? err.message : 'Webhook test failed',
      },
      { status: 500 },
    );
  }
};
