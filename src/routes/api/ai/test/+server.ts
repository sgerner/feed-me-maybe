import type { RequestHandler } from './$types';
import { isLoopbackUrl, SafeFetchError } from '#lib/server/network.ts';
import { createAiClient } from '#lib/server/ai/client.ts';
import { resolveValidatedAiConfigRequest } from '#lib/server/ai/config-validation.ts';
import {
  mergeProviderCredentials,
  resolveProviderApiKey,
} from '#lib/server/ai/credentials.ts';
import { ProviderHttpError } from '#lib/server/ai/provider-error.ts';
import {
  MAX_DIAGNOSTIC_ERROR_LENGTH,
  redactBoundedSecrets,
} from '#lib/server/ai/redact.ts';
import { readJsonObject } from '#lib/server/request-body.ts';

const CONNECTION_TEST_TIMEOUT_MS = 10_000;
const CONNECTION_TEST_MAX_TOKENS = 64;
const CONNECTION_TEST_REASONING_MAX_TOKENS = 1024;

export type AiConnectionTestResult = {
  ok: boolean;
  status: number | null;
  durationMs: number;
  model: string | null;
  error: string | null;
};

function isTimeoutError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const candidate = err as { name?: unknown; cause?: unknown };
  if (candidate.name === 'TimeoutError' || candidate.name === 'AbortError') {
    return true;
  }
  if (candidate.cause && typeof candidate.cause === 'object') {
    const causeName = (candidate.cause as { name?: unknown }).name;
    return causeName === 'TimeoutError' || causeName === 'AbortError';
  }
  return false;
}

function formatProbeError(
  err: unknown,
  secrets: Array<string | undefined>,
  requestAborted = false,
): string {
  let rawMessage: string;
  if (requestAborted) {
    rawMessage = 'Connection test was cancelled.';
  } else if (isTimeoutError(err)) {
    rawMessage = 'Connection test timed out after 10s.';
  } else if (
    err instanceof ProviderHttpError ||
    err instanceof SafeFetchError
  ) {
    rawMessage = err.message;
  } else if (err instanceof Error) {
    const cause =
      err.cause instanceof Error && err.cause.message
        ? err.cause.message.trim()
        : '';
    rawMessage =
      cause && !err.message.includes(cause)
        ? `${err.message}: ${cause}`
        : err.message;
  } else {
    rawMessage = 'AI connection test failed.';
  }

  return redactBoundedSecrets(
    rawMessage.trimStart(),
    MAX_DIAGNOSTIC_ERROR_LENGTH,
    secrets,
  )
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 400);
}

function validationFailureResponse(status: number, error: string): Response {
  return Response.json(
    {
      ok: false,
      status: null,
      durationMs: 0,
      model: null,
      error,
    } satisfies AiConnectionTestResult,
    { status },
  );
}

export const POST: RequestHandler = async ({ request, locals }) => {
  if (!locals.sessionId) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const body = await readJsonObject(request);
  if (!body) {
    return Response.json({ error: 'Invalid body' }, { status: 400 });
  }

  const { providerId, modelId, config, customBaseUrl, confirmCustomBaseUrl } =
    body as {
      providerId: unknown;
      modelId: unknown;
      config?: unknown;
      customBaseUrl?: unknown;
      confirmCustomBaseUrl?: unknown;
    };

  const validation = await resolveValidatedAiConfigRequest(
    {
      providerId,
      modelId,
      config,
      customBaseUrl,
      confirmCustomBaseUrl,
    },
    {
      unreadableCredentialsPolicy: 'target_without_incoming_credential',
      requireResolvedBaseUrl: true,
      allowCatalogUnavailableWithExisting: false,
      redactUrlError: true,
    },
  );
  if (!validation.ok) {
    return validationFailureResponse(validation.status, validation.error);
  }

  const {
    providerId: providerIdValue,
    modelId: modelIdValue,
    safeConfig,
    existingCredentials,
    incomingSecretCandidates,
    provider,
    persistedSnapshot,
    requiredEnvVars,
    validatedBaseUrl,
    resolvedBaseUrl,
  } = validation;

  const mergedCredentials = mergeProviderCredentials(
    existingCredentials,
    safeConfig,
    requiredEnvVars,
  );
  const apiKey = resolveProviderApiKey(mergedCredentials, requiredEnvVars);
  const allowLoopback =
    Boolean(validatedBaseUrl) && isLoopbackUrl(validatedBaseUrl);
  if (!apiKey && !allowLoopback) {
    return Response.json(
      {
        ok: false,
        status: null,
        durationMs: 0,
        model: null,
        error: 'Enter a provider credential before testing this connection.',
      } satisfies AiConnectionTestResult,
      { status: 400 },
    );
  }

  const allSecrets = [
    apiKey,
    ...incomingSecretCandidates,
    ...Object.values(mergedCredentials),
  ];
  const modelInfo = provider
    ? provider.models.find((m) => m.id === modelIdValue)
    : persistedSnapshot?.model?.id === modelIdValue
      ? persistedSnapshot.model
      : undefined;
  const client = createAiClient({
    baseUrl: resolvedBaseUrl,
    apiKey,
    model: modelIdValue,
    providerId: providerIdValue,
    supportsTemperature: modelInfo?.temperature !== false,
    supportsStructuredOutput: modelInfo?.structuredOutput,
    isReasoning: modelInfo?.reasoning,
    allowLoopback,
  });
  const connectionTestMaxTokens = modelInfo?.reasoning
    ? CONNECTION_TEST_REASONING_MAX_TOKENS
    : CONNECTION_TEST_MAX_TOKENS;

  if (request.signal?.aborted) {
    return Response.json({
      ok: false,
      status: null,
      durationMs: 0,
      model: null,
      error: 'Connection test was cancelled.',
    } satisfies AiConnectionTestResult);
  }

  const startedAt = Date.now();
  const timeoutSignal = AbortSignal.timeout(CONNECTION_TEST_TIMEOUT_MS);
  const probeSignal = request.signal
    ? AbortSignal.any([request.signal, timeoutSignal])
    : timeoutSignal;
  try {
    const completion = await client.completeChatWithMeta(
      'Reply with OK.',
      'Ping',
      connectionTestMaxTokens,
      { signal: probeSignal },
    );
    const durationMs = Math.max(0, Date.now() - startedAt);
    const resolvedModel = redactBoundedSecrets(
      (completion.model || modelIdValue).trim(),
      200,
      allSecrets,
    ).trim();
    return Response.json({
      ok: true,
      status: 200,
      durationMs,
      model: resolvedModel || modelIdValue,
      error: null,
    } satisfies AiConnectionTestResult);
  } catch (err: unknown) {
    const durationMs = Math.max(0, Date.now() - startedAt);
    const requestAborted = Boolean(request.signal?.aborted);
    const status =
      !requestAborted && err instanceof ProviderHttpError ? err.status : null;
    return Response.json({
      ok: false,
      status,
      durationMs,
      model: null,
      error: formatProbeError(err, allSecrets, requestAborted),
    } satisfies AiConnectionTestResult);
  }
};
