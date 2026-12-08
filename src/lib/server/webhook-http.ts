import { SafeFetchError } from '#lib/server/network.ts';
import {
  deleteWebhook,
  isWebhookEventList,
  updateWebhook,
  WebhookDeliveryNotFoundError,
  WebhookNotFoundError,
  WebhookValidationError,
} from '#lib/server/webhooks.ts';

export function invalidWebhookBodyResponse(): Response {
  return Response.json({ error: 'Invalid body' }, { status: 400 });
}

export function missingWebhookIdResponse(): Response {
  return Response.json({ error: 'id is required' }, { status: 400 });
}

export function requireWebhookSession(locals: {
  sessionId?: string;
}): Response | null {
  if (!locals.sessionId) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }
  return null;
}

export function requireWebhookParamId(params: {
  id?: string;
}): { id: string; error?: never } | { id?: never; error: Response } {
  const id = params.id?.trim();
  if (!id) {
    return { error: missingWebhookIdResponse() };
  }
  return { id };
}

export function requireWebhookSessionAndParamId(
  locals: { sessionId?: string },
  params: { id?: string },
): { id: string; error?: never } | { id?: never; error: Response } {
  const unauthorized = requireWebhookSession(locals);
  if (unauthorized) return { error: unauthorized };
  return requireWebhookParamId(params);
}

export function webhookNotFoundResponse(err: unknown): Response | null {
  if (
    err instanceof WebhookNotFoundError ||
    err instanceof WebhookDeliveryNotFoundError
  ) {
    return Response.json({ error: err.message }, { status: 404 });
  }
  return null;
}

export function webhookSafeFetchResponse(err: unknown): Response | null {
  if (err instanceof SafeFetchError) {
    return Response.json({ error: err.message, field: 'url' }, { status: 400 });
  }
  return null;
}

export function webhookValidationResponse(err: unknown): Response | null {
  if (err instanceof WebhookValidationError) {
    return Response.json(
      { error: err.message, field: err.field },
      { status: 400 },
    );
  }
  return null;
}

function resolveServerErrorMessage(
  err: unknown,
  fallbackMessage?: string,
): unknown {
  if (err instanceof Error) return err.message;
  if (fallbackMessage !== undefined) return fallbackMessage;
  return (err as { message?: unknown })?.message;
}

export function webhookErrorResponse(
  err: unknown,
  options: { allowNotFound?: boolean; fallbackMessage?: string } = {},
): Response {
  if (options.allowNotFound) {
    const notFound = webhookNotFoundResponse(err);
    if (notFound) return notFound;
  }
  const validation = webhookValidationResponse(err);
  if (validation) return validation;
  const safeFetch = webhookSafeFetchResponse(err);
  if (safeFetch) return safeFetch;

  return Response.json(
    { error: resolveServerErrorMessage(err, options.fallbackMessage) },
    { status: 500 },
  );
}

export async function handleWebhookPatch(
  id: string,
  updates: Record<string, unknown>,
  fallbackMessage?: string,
): Promise<Response> {
  if (
    updates.name !== undefined &&
    (typeof updates.name !== 'string' || !updates.name.trim())
  ) {
    return Response.json(
      { error: 'Name must be non-empty text', field: 'name' },
      { status: 400 },
    );
  }
  if (
    updates.url !== undefined &&
    (typeof updates.url !== 'string' || !updates.url.trim())
  ) {
    return Response.json(
      { error: 'Target URL must be non-empty text', field: 'url' },
      { status: 400 },
    );
  }
  if (updates.events !== undefined && !isWebhookEventList(updates.events)) {
    return Response.json(
      { error: 'Select at least one supported event', field: 'events' },
      { status: 400 },
    );
  }
  if (
    updates.secret !== undefined &&
    updates.secret !== null &&
    typeof updates.secret !== 'string'
  ) {
    return Response.json(
      { error: 'Signing secret must be text', field: 'secret' },
      { status: 400 },
    );
  }
  if (updates.preset !== undefined && typeof updates.preset !== 'string') {
    return Response.json(
      { error: 'Preset must be text', field: 'preset' },
      { status: 400 },
    );
  }
  if (updates.enabled !== undefined && typeof updates.enabled !== 'boolean') {
    return Response.json(
      { error: 'enabled must be a boolean', field: 'enabled' },
      { status: 400 },
    );
  }
  const rawReplaceHeaders = updates.replace_headers ?? updates.replaceHeaders;
  if (
    rawReplaceHeaders !== undefined &&
    typeof rawReplaceHeaders !== 'boolean'
  ) {
    return Response.json(
      { error: 'replace_headers must be a boolean', field: 'headers' },
      { status: 400 },
    );
  }
  const hasAuthHeaderField =
    Object.prototype.hasOwnProperty.call(updates, 'authHeader') ||
    Object.prototype.hasOwnProperty.call(updates, 'auth_header');
  const rawAuthHeader = Object.prototype.hasOwnProperty.call(
    updates,
    'authHeader',
  )
    ? updates.authHeader
    : updates.auth_header;
  if (
    hasAuthHeaderField &&
    rawAuthHeader !== undefined &&
    rawAuthHeader !== null &&
    typeof rawAuthHeader !== 'string'
  ) {
    return Response.json(
      { error: 'Authorization header must be text', field: 'headers' },
      { status: 400 },
    );
  }
  const hasCustomHeadersField =
    Object.prototype.hasOwnProperty.call(updates, 'customHeaders') ||
    Object.prototype.hasOwnProperty.call(updates, 'custom_headers');
  const rawCustomHeaders = Object.prototype.hasOwnProperty.call(
    updates,
    'customHeaders',
  )
    ? updates.customHeaders
    : updates.custom_headers;

  try {
    await updateWebhook(id, {
      ...(typeof updates.name === 'string'
        ? { name: updates.name.trim() }
        : {}),
      ...(typeof updates.url === 'string' ? { url: updates.url.trim() } : {}),
      ...(Array.isArray(updates.events)
        ? { events: updates.events as string[] }
        : {}),
      ...(updates.secret === null || typeof updates.secret === 'string'
        ? { secret: updates.secret }
        : {}),
      ...(typeof updates.preset === 'string' ? { preset: updates.preset } : {}),
      ...(updates.headers !== undefined ? { headers: updates.headers } : {}),
      ...(hasAuthHeaderField &&
      (rawAuthHeader === null || typeof rawAuthHeader === 'string')
        ? { authHeader: rawAuthHeader }
        : {}),
      ...(hasCustomHeadersField && rawCustomHeaders !== undefined
        ? { customHeaders: rawCustomHeaders }
        : {}),
      ...(typeof rawReplaceHeaders === 'boolean'
        ? { replaceHeaders: rawReplaceHeaders }
        : {}),
      ...(typeof updates.enabled === 'boolean'
        ? { enabled: updates.enabled }
        : {}),
    });
    return Response.json({ success: true });
  } catch (err) {
    return webhookErrorResponse(err, {
      allowNotFound: true,
      fallbackMessage,
    });
  }
}

export function handleWebhookDelete(
  id: string,
  fallbackMessage?: string,
): Response {
  try {
    deleteWebhook(id);
    return Response.json({ success: true });
  } catch (err) {
    return Response.json(
      { error: resolveServerErrorMessage(err, fallbackMessage) },
      { status: 500 },
    );
  }
}
