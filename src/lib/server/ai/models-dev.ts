import {
  fetchSafe,
  MAX_JSON_RESPONSE_BYTES,
  readResponseText,
} from '#lib/server/network.ts';
import type { AiProvider, AiModel } from './types.ts';

const MODELS_DEV_URL = 'https://models.dev/api.json';
const CACHE_TTL = 1000 * 60 * 60; // 1 hour
const STALE_REFRESH_BACKOFF_MS = 1000 * 60 * 5; // 5 minutes
const OPENAI_API_URL = 'https://api.openai.com/v1';
const OPENAI_COMPATIBLE_NPM = '@ai-sdk/openai-compatible';

let cache: { data: Record<string, any>; timestamp: number } | null = null;
let staleRefreshBlockedUntil = 0;
let pendingFetch: Promise<Record<string, any>> | null = null;

function isRecord(value: unknown): value is Record<string, any> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function safeHttpUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  try {
    const url = new URL(value.trim());
    if (!['http:', 'https:'].includes(url.protocol)) return undefined;
    if (url.username || url.password) return undefined;
    return url.href;
  } catch {
    return undefined;
  }
}

function compatibleBaseUrl(id: string, provider: Record<string, any>): string {
  const npm = provider.npm;
  if (id === 'openai' && npm === '@ai-sdk/openai') return OPENAI_API_URL;

  const hasCompatibleAdapter =
    npm === OPENAI_COMPATIBLE_NPM ||
    npm === '@ai-sdk/openai' ||
    (id === 'openrouter' && npm === '@openrouter/ai-sdk-provider');
  const api = typeof provider.api === 'string' ? provider.api.trim() : '';
  if (!hasCompatibleAdapter || !api || api.includes('${')) return '';

  try {
    const url = new URL(api);
    if (
      url.protocol !== 'https:' ||
      !url.hostname ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    ) {
      return '';
    }
    return url.toString().replace(/\/$/, '');
  } catch {
    return '';
  }
}

function isTextChatModel(model: Record<string, any>): boolean {
  const modalities = model.modalities;
  const contextWindow = Number(model.limit?.context);
  return (
    model.status !== 'deprecated' &&
    Number.isFinite(contextWindow) &&
    contextWindow > 0 &&
    isRecord(modalities) &&
    Array.isArray(modalities.input) &&
    modalities.input.includes('text') &&
    Array.isArray(modalities.output) &&
    modalities.output.includes('text')
  );
}

async function fetchModelsDev() {
  const now = Date.now();
  if (
    cache &&
    (now - cache.timestamp < CACHE_TTL || now < staleRefreshBlockedUntil)
  ) {
    return cache.data;
  }

  if (pendingFetch) return pendingFetch;

  pendingFetch = (async () => {
    try {
      const { response } = await fetchSafe(
        MODELS_DEV_URL,
        {
          signal: AbortSignal.timeout(5_000),
        },
        {
          maxBytes: MAX_JSON_RESPONSE_BYTES,
        },
      );
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`Failed to fetch models.dev: ${response.statusText}`);
      }

      const rawBody = await readResponseText(response, MAX_JSON_RESPONSE_BYTES);
      const parsed: unknown = JSON.parse(rawBody);
      if (!isRecord(parsed)) {
        throw new Error('Invalid models.dev catalog');
      }

      cache = { data: parsed, timestamp: Date.now() };
      staleRefreshBlockedUntil = 0;
      return parsed;
    } catch (error) {
      if (cache) {
        staleRefreshBlockedUntil = Date.now() + STALE_REFRESH_BACKOFF_MS;
        return cache.data;
      }
      throw error;
    } finally {
      pendingFetch = null;
    }
  })();
  return pendingFetch;
}

export const CUSTOM_AI_PROVIDER_ID = 'custom';

export const CUSTOM_AI_PROVIDER: AiProvider = {
  id: CUSTOM_AI_PROVIDER_ID,
  name: 'Custom OpenAI-Compatible',
  description:
    'Connect a local Ollama, vLLM, llama.cpp, or custom OpenAI-compatible endpoint.',
  baseUrl: '',
  requiredEnvVars: [],
  models: [],
};

export async function getProviders(): Promise<AiProvider[]> {
  const data = await fetchModelsDev();
  if (!isRecord(data)) throw new Error('Invalid models.dev catalog');

  return Object.entries(data).flatMap(([id, rawProvider]) => {
    if (id === CUSTOM_AI_PROVIDER_ID || !isRecord(rawProvider)) return [];
    const baseUrl = compatibleBaseUrl(id, rawProvider);
    if (!baseUrl) return [];

    const models: AiModel[] = Object.entries(
      isRecord(rawProvider.models) ? rawProvider.models : {},
    )
      .filter(([, model]) => isRecord(model) && isTextChatModel(model))
      .map(([modelId, model]) => ({
        id: modelId,
        name: model.name || modelId,
        family: model.family,
        contextWindow: Number(model.limit?.context),
        inputPrice: safeNonNegativeNumber(model.cost?.input),
        outputPrice: safeNonNegativeNumber(model.cost?.output),
        reasoning: Boolean(model.reasoning),
        toolCall: Boolean(model.tool_call),
        structuredOutput: Boolean(model.structured_output),
        temperature: model.temperature !== false,
      }));

    if (models.length === 0) return [];

    return {
      id,
      name: rawProvider.name || id,
      description: rawProvider.description || '',
      baseUrl,
      docsUrl: safeHttpUrl(rawProvider.doc),
      npm: rawProvider.npm,
      requiredEnvVars: Array.isArray(rawProvider.env)
        ? rawProvider.env.filter(
            (name: unknown): name is string => typeof name === 'string',
          )
        : [],
      models,
    };
  });
}

function safeNonNegativeNumber(value: unknown): number {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : 0;
}

export async function getProvider(id: string): Promise<AiProvider | undefined> {
  if (id === CUSTOM_AI_PROVIDER_ID) {
    return CUSTOM_AI_PROVIDER;
  }
  const providers = await getProviders();
  return providers.find((p) => p.id === id);
}
