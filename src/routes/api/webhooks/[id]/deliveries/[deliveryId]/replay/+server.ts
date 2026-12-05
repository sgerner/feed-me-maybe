import type { RequestHandler } from './$types';
import {
  WebhookDisabledError,
  replayWebhookDelivery,
  WebhookDeliveryNotFoundError,
  WebhookNotFoundError,
} from '#lib/server/webhooks.ts';

export const POST: RequestHandler = async ({ params, locals }) => {
  if (!locals.sessionId) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const id = params.id?.trim();
  const deliveryId = params.deliveryId?.trim();
  if (!id || !deliveryId) {
    return Response.json(
      { error: 'webhook id and deliveryId are required' },
      { status: 400 },
    );
  }

  try {
    const delivery = await replayWebhookDelivery(id, deliveryId);
    return Response.json({ success: true, delivery });
  } catch (err: any) {
    if (err instanceof WebhookDisabledError) {
      return Response.json({ error: err.message }, { status: 409 });
    }
    if (
      err instanceof WebhookNotFoundError ||
      err instanceof WebhookDeliveryNotFoundError
    ) {
      return Response.json({ error: err.message }, { status: 404 });
    }
    return Response.json(
      {
        error:
          err instanceof Error
            ? err.message
            : 'Failed to replay webhook delivery',
      },
      { status: 500 },
    );
  }
};
