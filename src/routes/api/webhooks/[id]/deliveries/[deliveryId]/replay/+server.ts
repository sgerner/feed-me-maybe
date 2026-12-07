import type { RequestHandler } from './$types';
import {
  replayWebhookDelivery,
  WebhookDeliveryNotFoundError,
  WebhookDisabledError,
  WebhookNotFoundError,
  WebhookReplayConfirmationRequiredError,
  WebhookValidationError,
} from '#lib/server/webhooks.ts';

export const POST: RequestHandler = async ({ params, request, locals }) => {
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

  let confirm = false;
  if (request) {
    const rawBody = await request.text();
    if (rawBody.trim().length > 0) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawBody);
      } catch {
        return Response.json({ error: 'Invalid body' }, { status: 400 });
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return Response.json({ error: 'Invalid body' }, { status: 400 });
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
    const delivery = await replayWebhookDelivery(id, deliveryId, {
      confirm,
      requireConfirmForDelivered: true,
    });
    return Response.json({ success: true, delivery });
  } catch (err: any) {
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
    if (err instanceof WebhookValidationError) {
      return Response.json(
        { error: err.message, field: err.field },
        { status: 400 },
      );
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
