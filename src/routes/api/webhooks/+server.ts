import type { RequestHandler } from './$types';
import {
  createWebhook,
  getWebhooks,
  isWebhookEventList,
  parseWebhookEvents,
} from '#lib/server/webhooks.ts';
import { readJsonObject } from '#lib/server/request-body.ts';
import {
  handleWebhookDelete,
  handleWebhookPatch,
  invalidWebhookBodyResponse,
  missingWebhookIdResponse,
  requireWebhookSession,
  webhookErrorResponse,
} from '#lib/server/webhook-http.ts';

export const GET: RequestHandler = async ({ locals }) => {
  const unauthorized = requireWebhookSession(locals);
  if (unauthorized) return unauthorized;

  const webhooks = getWebhooks().map((hook) => ({
    ...hook,
    events: parseWebhookEvents(hook.events),
  }));
  return Response.json({ webhooks });
};

export const POST: RequestHandler = async ({ request, locals }) => {
  const unauthorized = requireWebhookSession(locals);
  if (unauthorized) return unauthorized;

  const body = await readJsonObject(request);
  if (!body) return invalidWebhookBodyResponse();
  const { name, url, events, secret, preset, headers } = body;

  const missingField =
    typeof name !== 'string' || !name.trim()
      ? 'name'
      : typeof url !== 'string' || !url.trim()
        ? 'url'
        : !isWebhookEventList(events)
          ? 'events'
          : null;

  if (missingField) {
    return Response.json(
      {
        error: 'Name, target URL, and at least one event are required.',
        field: missingField,
      },
      { status: 400 },
    );
  }
  if (secret != null && typeof secret !== 'string') {
    return Response.json(
      { error: 'Signing secret must be text', field: 'secret' },
      { status: 400 },
    );
  }
  if (preset != null && typeof preset !== 'string') {
    return Response.json(
      { error: 'Preset must be text', field: 'preset' },
      { status: 400 },
    );
  }

  try {
    const id = await createWebhook(
      (name as string).trim(),
      (url as string).trim(),
      events as string[],
      typeof secret === 'string' ? secret : undefined,
      {
        ...(typeof preset === 'string' ? { preset } : {}),
        ...(headers !== undefined
          ? { headers: headers as Record<string, unknown> | null }
          : {}),
      },
    );
    return Response.json({ success: true, id });
  } catch (err) {
    return webhookErrorResponse(err);
  }
};

async function requireWebhookMutationBody(
  request: Request,
  locals: { sessionId?: string },
): Promise<
  | { id: string; updates: Record<string, unknown>; error?: never }
  | { id?: never; updates?: never; error: Response }
> {
  const unauthorized = requireWebhookSession(locals);
  if (unauthorized) return { error: unauthorized };

  const body = await readJsonObject(request);
  if (!body) return { error: invalidWebhookBodyResponse() };
  const { id, ...updates } = body;

  if (typeof id !== 'string' || !id) {
    return { error: missingWebhookIdResponse() };
  }
  return { id, updates };
}

export const PATCH: RequestHandler = async ({ request, locals }) => {
  const parsed = await requireWebhookMutationBody(request, locals);
  if (parsed.error) return parsed.error;
  return handleWebhookPatch(parsed.id, parsed.updates);
};

export const DELETE: RequestHandler = async ({ request, locals }) => {
  const parsed = await requireWebhookMutationBody(request, locals);
  if (parsed.error) return parsed.error;
  return handleWebhookDelete(parsed.id);
};
