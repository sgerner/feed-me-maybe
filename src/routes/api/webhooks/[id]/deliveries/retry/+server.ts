import type { RequestHandler } from './$types';
import {
  getWebhooks,
  retryFailedWebhookDeliveries,
} from '#lib/server/webhooks.ts';
import {
  requireWebhookSessionAndParamId,
  webhookErrorResponse,
} from '#lib/server/webhook-http.ts';

export const POST: RequestHandler = async ({ params, locals }) => {
  const auth = requireWebhookSessionAndParamId(locals, params);
  if (auth.error) return auth.error;

  try {
    const result = await retryFailedWebhookDeliveries(auth.id);
    if (!result.ok && result.retried === 0 && result.error) {
      return Response.json(
        {
          ...result,
          webhooks: getWebhooks(),
        },
        { status: 409 },
      );
    }
    return Response.json({
      success: result.ok,
      ...result,
      webhooks: getWebhooks(),
    });
  } catch (err) {
    return webhookErrorResponse(err, {
      allowNotFound: true,
      fallbackMessage: 'Failed to retry failed webhook deliveries',
    });
  }
};
