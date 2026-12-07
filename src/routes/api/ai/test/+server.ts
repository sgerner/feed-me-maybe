import type { RequestHandler } from './$types';
import { getDb } from '#lib/server/db/index.ts';
import { isLoopbackUrl, SafeFetchError } from '#lib/server/network.ts';
import { createAiClient } from '#lib/server/ai/client.ts';
import {
  isCustomAiProviderId,
  isValidCustomModelId,
  normalizeComparableBaseUrl,
  validateCustomBaseUrl,
} from '#lib/server/ai/config-validation.ts';
import {
  hasProviderCredentials,
  inspectProviderCredentials,
  mergeProviderCredentials,
  resolveCanonicalCredential,
  resolveProviderApiKey,
  UNREADABLE_AI_CREDENTIALS_ERROR,
} from '#lib/server/ai/credentials.ts';
import { getProvider } from '#lib/server/ai/models-dev.ts';
import { ProviderHttpError } from '#lib/server/ai/provider-error.ts';
import { redactSecrets } from '#lib/server/ai/redact.ts';
import { readJsonObject } from '#lib/server/request-body.ts';

const CONNECTION_TEST_TIMEOUT_MS = 10_000;
const CONNECTION_TEST_MAX_TOKENS = 64;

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
): string {
  let rawMessage: string;
  if (isTimeoutError(err)) {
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

  return redactSecrets(rawMessage.replace(/\s+/g, ' ').trim().slice(0, 400), [
    ...secrets,
  ]);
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

  if (typeof providerId !== 'string' || typeof modelId !== 'string') {
    return Response.json(
      {
        ok: false,
        status: null,
        durationMs: 0,
        model: null,
        error: 'providerId and modelId required',
      } satisfies AiConnectionTestResult,
      { status: 400 },
    );
  }

  const providerIdValue = providerId.trim();
  const modelIdValue = modelId.trim();
  if (!providerIdValue || !modelIdValue) {
    return Response.json(
      {
        ok: false,
        status: null,
        durationMs: 0,
        model: null,
        error: 'providerId and modelId required',
      } satisfies AiConnectionTestResult,
      { status: 400 },
    );
  }

  if (
    (config !== undefined &&
      (typeof config !== 'object' ||
        config === null ||
        Array.isArray(config))) ||
    (customBaseUrl !== undefined && typeof customBaseUrl !== 'string') ||
    (confirmCustomBaseUrl !== undefined &&
      typeof confirmCustomBaseUrl !== 'boolean')
  ) {
    return Response.json(
      {
        ok: false,
        status: null,
        durationMs: 0,
        model: null,
        error: 'Invalid AI configuration',
      } satisfies AiConnectionTestResult,
      { status: 400 },
    );
  }

  const safeConfig = Object.fromEntries(
    Object.entries((config || {}) as Record<string, unknown>)
      .filter(
        ([, value]) => typeof value === 'string' && value.trim().length > 0,
      )
      .map(([key, value]) => [key, String(value).trim()]),
  );

  const db = getDb();
  const allConfigRows = db
    .prepare(
      `SELECT id, provider_id, model_id, custom_base_url, enabled,
              api_key_encrypted, api_key_nonce
       FROM provider_configs
       ORDER BY enabled DESC, updated_at DESC, id DESC`,
    )
    .all() as Array<{
    id: string;
    provider_id: string;
    model_id: string;
    custom_base_url: string | null;
    enabled: number;
    api_key_encrypted: string | null;
    api_key_nonce: string | null;
  }>;
  const previousActive = allConfigRows.find((row) => row.enabled === 1);
  const existingRows = allConfigRows.filter(
    (row) => row.provider_id === providerIdValue,
  );
  const existing =
    existingRows.find((row) =>
      hasProviderCredentials(row.api_key_encrypted, row.api_key_nonce),
    ) ?? existingRows[0];

  const inspectedExisting = inspectProviderCredentials(
    existing?.api_key_encrypted,
    existing?.api_key_nonce,
  );
  const existingCredentials = inspectedExisting.credentials;
  const incomingSecretCandidates = [
    ...Object.values(safeConfig),
    ...Object.values(existingCredentials),
  ];

  const isCustomProvider = isCustomAiProviderId(providerIdValue);
  let provider;
  let catalogUnavailable = false;
  if (!isCustomProvider) {
    try {
      provider = await getProvider(providerIdValue);
    } catch {
      provider = undefined;
      catalogUnavailable = true;
    }
  }

  const rawCustomBaseUrl =
    typeof customBaseUrl === 'string' ? customBaseUrl.trim() : '';
  const isCrossProviderSwitch = Boolean(
    previousActive && previousActive.provider_id !== providerIdValue,
  );
  const matchesOtherProviderUrl =
    rawCustomBaseUrl.length > 0 &&
    allConfigRows.some(
      (row) =>
        row.provider_id !== providerIdValue &&
        normalizeComparableBaseUrl(row.custom_base_url) ===
          normalizeComparableBaseUrl(rawCustomBaseUrl),
    );
  const matchesExistingTargetProviderUrl =
    rawCustomBaseUrl.length > 0 &&
    Boolean(existing?.custom_base_url) &&
    normalizeComparableBaseUrl(existing?.custom_base_url) ===
      normalizeComparableBaseUrl(rawCustomBaseUrl);
  const isCatalogModel = Boolean(
    provider?.models.some((model) => model.id === modelIdValue),
  );
  const stripUnconfirmedCrossProviderUrl = isCustomProvider
    ? confirmCustomBaseUrl === false
    : rawCustomBaseUrl.length > 0 &&
      confirmCustomBaseUrl !== true &&
      !matchesExistingTargetProviderUrl &&
      (confirmCustomBaseUrl === false ||
        matchesOtherProviderUrl ||
        (isCrossProviderSwitch && isCatalogModel));
  const effectiveCustomBaseUrl = stripUnconfirmedCrossProviderUrl
    ? ''
    : rawCustomBaseUrl;

  let validatedBaseUrl: string | null =
    customBaseUrl === undefined || stripUnconfirmedCrossProviderUrl
      ? (existing?.custom_base_url ?? null)
      : null;
  if (effectiveCustomBaseUrl) {
    const urlCheck = await validateCustomBaseUrl(effectiveCustomBaseUrl);
    if (!urlCheck.ok) {
      return Response.json(
        {
          ok: false,
          status: null,
          durationMs: 0,
          model: null,
          error: redactSecrets(urlCheck.error, incomingSecretCandidates),
        } satisfies AiConnectionTestResult,
        { status: 400 },
      );
    }
    validatedBaseUrl = urlCheck.url;
  }

  if (isCustomProvider && !validatedBaseUrl) {
    return Response.json(
      {
        ok: false,
        status: null,
        durationMs: 0,
        model: null,
        error: 'Enter a custom base URL for the custom provider.',
      } satisfies AiConnectionTestResult,
      { status: 400 },
    );
  }

  const resolvedBaseUrl = validatedBaseUrl || provider?.baseUrl || '';
  if (!resolvedBaseUrl) {
    return Response.json(
      {
        ok: false,
        status: null,
        durationMs: 0,
        model: null,
        error: catalogUnavailable
          ? 'Model registry is unreachable. Enter a custom base URL to test this connection.'
          : 'Select a supported text chat model and provider, or enter a custom base URL.',
      } satisfies AiConnectionTestResult,
      { status: 400 },
    );
  }

  const isModelValid = Boolean(
    provider?.models.some((model) => model.id === modelIdValue) ||
    isValidCustomModelId(modelIdValue),
  );
  if (!isModelValid) {
    return Response.json(
      {
        ok: false,
        status: null,
        durationMs: 0,
        model: null,
        error: 'Enter a valid model ID for the selected provider.',
      } satisfies AiConnectionTestResult,
      { status: 400 },
    );
  }

  if (
    inspectedExisting.isUnreadable &&
    !resolveCanonicalCredential(safeConfig, provider?.requiredEnvVars ?? [])
  ) {
    return Response.json(
      {
        ok: false,
        status: null,
        durationMs: 0,
        model: null,
        error: UNREADABLE_AI_CREDENTIALS_ERROR,
      } satisfies AiConnectionTestResult,
      { status: 409 },
    );
  }

  const mergedCredentials = mergeProviderCredentials(
    existingCredentials,
    safeConfig,
    provider?.requiredEnvVars ?? [],
  );
  const apiKey = resolveProviderApiKey(
    mergedCredentials,
    provider?.requiredEnvVars ?? [],
  );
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
  const modelInfo = provider?.models.find((m) => m.id === modelIdValue);
  const client = createAiClient({
    baseUrl: resolvedBaseUrl,
    apiKey,
    model: modelIdValue,
    providerId: providerIdValue,
    supportsTemperature: modelInfo?.temperature !== false,
    allowLoopback,
  });

  const startedAt = Date.now();
  try {
    const completion = await client.completeChatWithMeta(
      'Reply with OK.',
      'Ping',
      CONNECTION_TEST_MAX_TOKENS,
      { signal: AbortSignal.timeout(CONNECTION_TEST_TIMEOUT_MS) },
    );
    const durationMs = Math.max(0, Date.now() - startedAt);
    const resolvedModel = redactSecrets(
      (completion.model || modelIdValue).trim().slice(0, 200),
      allSecrets,
    );
    return Response.json({
      ok: true,
      status: 200,
      durationMs,
      model: resolvedModel || modelIdValue,
      error: null,
    } satisfies AiConnectionTestResult);
  } catch (err: unknown) {
    const durationMs = Math.max(0, Date.now() - startedAt);
    const status = err instanceof ProviderHttpError ? err.status : null;
    return Response.json({
      ok: false,
      status,
      durationMs,
      model: null,
      error: formatProbeError(err, allSecrets),
    } satisfies AiConnectionTestResult);
  }
};
