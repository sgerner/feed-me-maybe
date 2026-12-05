import type { RequestHandler } from './$types';
import {
  getWebhooks,
  retryFailedWebhookDeliveries,
  WebhookNotFoundError,
} from '#lib/server/webhooks.ts';

export const POST: RequestHandler = async ({ params, locals }) => {
  if (!locals.sessionId) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const id = params.id?.trim();
  if (!id) {
    return Response.json({ error: 'webhook id is required' }, { status: 400 });
  }

  try {
    const result = await retryFailedWebhookDeliveries(id);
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
    if (err instanceof WebhookNotFoundError) {
      return Response.json({ error: err.message }, { status: 404 });
    }
    return Response.json(
      {
        error:
          err instanceof Error
            ? err.message
            : 'Failed to retry failed webhook deliveries',
      },
      { status: 500 },
    );
  }
};
