import type { RequestHandler } from './$types';
import { readJsonObject } from '#lib/server/request-body.ts';
import {
  handleWebhookDelete,
  handleWebhookPatch,
  invalidWebhookBodyResponse,
  requireWebhookParamId,
  requireWebhookSession,
} from '#lib/server/webhook-http.ts';

export const PATCH: RequestHandler = async ({ params, request, locals }) => {
  const unauthorized = requireWebhookSession(locals);
  if (unauthorized) return unauthorized;

  const paramId = requireWebhookParamId(params);
  if (paramId.error) return paramId.error;

  const updates = await readJsonObject(request);
  if (!updates) return invalidWebhookBodyResponse();

  return handleWebhookPatch(paramId.id, updates, 'Failed to update webhook');
};

export const DELETE: RequestHandler = async ({ params, locals }) => {
  const unauthorized = requireWebhookSession(locals);
  if (unauthorized) return unauthorized;

  const paramId = requireWebhookParamId(params);
  if (paramId.error) return paramId.error;

  return handleWebhookDelete(paramId.id, 'Failed to delete webhook');
};
