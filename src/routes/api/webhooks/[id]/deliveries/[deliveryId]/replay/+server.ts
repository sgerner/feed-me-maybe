import type { RequestHandler } from './$types';
import {
  replayWebhookDelivery,
  WebhookDisabledError,
  WebhookReplayConfirmationRequiredError,
} from '#lib/server/webhooks.ts';
import {
  invalidWebhookBodyResponse,
  requireWebhookSessionAndParamId,
  webhookErrorResponse,
} from '#lib/server/webhook-http.ts';

export const POST: RequestHandler = async ({ params, request, locals }) => {
  const auth = requireWebhookSessionAndParamId(locals, params);
  if (auth.error) return auth.error;

  const deliveryId = params.deliveryId?.trim();
  if (!deliveryId) {
    return Response.json({ error: 'deliveryId is required' }, { status: 400 });
  }

  let confirm = false;
  if (request) {
    const rawBody = await request.text();
    if (rawBody.trim().length > 0) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawBody);
      } catch {
        return invalidWebhookBodyResponse();
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return invalidWebhookBodyResponse();
      }
      const rawConfirm = (parsed as Record<string, unknown>).confirm;
      if (rawConfirm !== undefined && typeof rawConfirm !== 'boolean') {
        return Response.json(
          { error: 'confirm must be a boolean' },
          { status: 400 },
        );
      }
      confirm = rawConfirm === true;
    }
  }

  try {
    const delivery = await replayWebhookDelivery(auth.id, deliveryId, {
      confirm,
      requireConfirmForDelivered: true,
    });
    return Response.json({ success: true, delivery });
  } catch (err) {
    if (err instanceof WebhookDisabledError) {
      return Response.json(
        {
          error: err.message,
          requiresConfirmation: true,
          reason: 'webhook_disabled',
        },
        { status: 409 },
      );
    }
    if (err instanceof WebhookReplayConfirmationRequiredError) {
      return Response.json(
        {
          error: err.message,
          requiresConfirmation: true,
          reason: err.reason,
        },
        { status: 409 },
      );
    }
    return webhookErrorResponse(err, {
      allowNotFound: true,
      fallbackMessage: 'Failed to replay webhook delivery',
    });
  }
};
