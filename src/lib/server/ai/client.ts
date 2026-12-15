import type { ArticleAnalysisInput, ArticleScore } from './types.ts';
import {
  ARTICLE_ANALYSIS_SYSTEM_PROMPT,
  ARTICLE_ANALYSIS_CONTENT_TYPES,
  ARTICLE_ANALYSIS_SIGNAL_TAGS,
  buildArticleAnalysisPrompt,
} from './prompts.ts';
import { coerceText, stripHtml } from '#lib/server/normalization.ts';
import {
  fetchSafe,
  isLoopbackUrl,
  MAX_JSON_RESPONSE_BYTES,
  readResponseText,
} from '#lib/server/network.ts';
import {
  buildInlineProviderHttpError,
  hasInlineError,
  isObjectRecord,
  ProviderHttpError,
  readNonOkProviderHttpError,
} from './provider-error.ts';
import { MAX_DIAGNOSTIC_ERROR_LENGTH, redactBoundedSecrets } from './redact.ts';

const MAX_JSON_OBJECT_CANDIDATES = 32;
const MAX_JSON_CANDIDATE_CHARS = 64 * 1024;
const MAX_CAPABILITY_CACHE_ENTRIES = 256;
const MAX_PARAMETER_FALLBACK_RETRIES = 6;
const ARTICLE_ANALYSIS_MAX_TOKENS = 768;
const ARTICLE_ANALYSIS_DEEPSEEK_MAX_TOKENS = 1024;
const ARTICLE_ANALYSIS_REASONING_MAX_TOKENS = 2048;

type CapabilityFallbackOverride = {
  omitResponseFormat?: boolean;
  useMaxTokens?: boolean;
  useMaxCompletionTokens?: boolean;
  omitReasoningEffort?: boolean;
  omitReasoning?: boolean;
  omitThinking?: boolean;
  omitTemperature?: boolean;
};

const capabilityFallbackCache = new Map<string, CapabilityFallbackOverride>();

export function resetAiCapabilityFallbackCache(): void {
  capabilityFallbackCache.clear();
}

function getCapabilityCacheKey(baseUrl: string, model: string): string {
  return `${baseUrl}\0${model.trim()}`;
}

function getCapabilityFallbackOverride(
  cacheKey: string,
): CapabilityFallbackOverride {
  const existing = capabilityFallbackCache.get(cacheKey);
  if (!existing) return {};
  capabilityFallbackCache.delete(cacheKey);
  capabilityFallbackCache.set(cacheKey, existing);
  return existing;
}

function setCapabilityFallbackOverride(
  cacheKey: string,
  override: CapabilityFallbackOverride,
): void {
  const existing = capabilityFallbackCache.get(cacheKey);
  const merged: CapabilityFallbackOverride = { ...existing, ...override };
  if (existing) {
    capabilityFallbackCache.delete(cacheKey);
  }
  capabilityFallbackCache.set(cacheKey, merged);
  while (capabilityFallbackCache.size > MAX_CAPABILITY_CACHE_ENTRIES) {
    const oldestKey = capabilityFallbackCache.keys().next().value;
    if (oldestKey === undefined) break;
    capabilityFallbackCache.delete(oldestKey);
  }
}

function getHostnameLower(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
}

function isOpenAiEndpoint(providerId: string, baseUrl: string): boolean {
  return (
    providerId.toLowerCase() === 'openai' ||
    getHostnameLower(baseUrl) === 'api.openai.com'
  );
}

function isOpenRouterEndpoint(providerId: string, baseUrl: string): boolean {
  return (
    providerId.toLowerCase() === 'openrouter' ||
    getHostnameLower(baseUrl) === 'openrouter.ai'
  );
}

const TOKEN_LIMIT_CONTEXT_OR_RANGE_ERROR_PATTERN =
  /\b(?:context[_\s]*(?:length|window|size|limit)|(?:reduce|shorten|decrease)\s+(?:the\s+)?(?:length|size|number)|(?:prompt|input|messages?)\s+(?:is\s+too\s+long|too\s+long|tokens?\s+exceed)|(?:exceeds?|exceeded|over|above|greater\s+than|more\s+than)\s+(?:the\s+)?(?:model'?s?\s+)?(?:max(?:imum)?\s+)?(?:context|token|output|completion|allowed|limit)|too\s+(?:many\s+tokens|large|big|high|small|low)|out\s+of\s+range|(?:must|should|has\s+to|needs?\s+to)\s+be\s+(?:at\s+(?:least|most)|between|less\s+than|greater\s+than|(?:<=?|>=?)\s*\d|a\s+positive|an?\s+integer|\d)|(?:less|greater)\s+than(?:\s+or\s+equal\s+to)?\s+\d|(?:cannot|can't|must\s+not|should\s+not)\s+exceed|(?:below|above)\s+(?:the\s+)?(?:min(?:imum)?|max(?:imum)?)|(?:min(?:imum)?|max(?:imum)?)\s+(?:allowed\s+)?(?:value|limit|tokens?|output)|(?:invalid|unsupported|unexpected)\s+value|value(?:\s+\S+)?\s+(?:is\s+)?(?:too|out\s+of|must|should|exceeds|not\s+(?:valid|supported|allowed)))\b/i;

const UNSUPPORTED_TOKEN_LIMIT_PARAM_PATTERN =
  /\b(?:unsupported|unknown|unrecognized|unrecognised|disallowed|forbidden|unexpected\s+(?:parameter|field|argument|keyword|property|key|option)|was\s+unexpected|extra\s+inputs?\s+are\s+not\s+permitted|additional\s+properties\s+are\s+not\s+allowed|not\s+(?:a\s+)?(?:supported|recognized|recognised|known|allowed|permitted|valid\s+(?:parameter|field|argument|option|property)))\b/i;

const USE_MAX_TOKENS_PATTERN =
  /\b(?:use|prefer|specify|pass|replace(?:\s+with)?|switch(?:\s+to)?)\s+['"`]?max_tokens\b|\bmax_tokens\b[^.\n]*\binstead\b/i;

const USE_MAX_COMPLETION_TOKENS_PATTERN =
  /\b(?:use|prefer|specify|pass|replace(?:\s+with)?|switch(?:\s+to)?)\s+['"`]?max_completion_tokens\b|\bmax_completion_tokens\b[^.\n]*\binstead\b/i;

function isUnsupportedTokenLimitParamError(
  message: string,
  sentParam: 'max_tokens' | 'max_completion_tokens',
): boolean {
  const sentParamPattern =
    sentParam === 'max_completion_tokens'
      ? /\bmax_completion_tokens\b/i
      : /\bmax_tokens\b/i;
  if (!sentParamPattern.test(message)) return false;
  if (TOKEN_LIMIT_CONTEXT_OR_RANGE_ERROR_PATTERN.test(message)) return false;
  if (UNSUPPORTED_TOKEN_LIMIT_PARAM_PATTERN.test(message)) return true;
  const alternateParamPattern =
    sentParam === 'max_completion_tokens'
      ? USE_MAX_TOKENS_PATTERN
      : USE_MAX_COMPLETION_TOKENS_PATTERN;
  return alternateParamPattern.test(message);
}

function detectParameterFallback(
  error: ProviderHttpError,
  requestBody: Record<string, unknown>,
  currentOverride: CapabilityFallbackOverride = {},
): CapabilityFallbackOverride | null {
  if (error.status !== 400 && error.status !== 422) return null;
  const message = error.message;
  const patch: CapabilityFallbackOverride = {};

  if (
    'response_format' in requestBody &&
    /\b(?:response_format|json_object)\b/i.test(message)
  ) {
    patch.omitResponseFormat = true;
  }
  const canSwitchTokenLimitParam =
    !currentOverride.useMaxTokens && !currentOverride.useMaxCompletionTokens;
  if (
    canSwitchTokenLimitParam &&
    'max_completion_tokens' in requestBody &&
    isUnsupportedTokenLimitParamError(message, 'max_completion_tokens')
  ) {
    patch.useMaxTokens = true;
  } else if (
    canSwitchTokenLimitParam &&
    'max_tokens' in requestBody &&
    isUnsupportedTokenLimitParamError(message, 'max_tokens')
  ) {
    patch.useMaxCompletionTokens = true;
  }
  if (
    'reasoning_effort' in requestBody &&
    /\breasoning_effort\b/i.test(message)
  ) {
    patch.omitReasoningEffort = true;
  }
  if ('reasoning' in requestBody && /\breasoning\b/i.test(message)) {
    patch.omitReasoning = true;
  }
  if ('thinking' in requestBody && /\bthinking\b/i.test(message)) {
    patch.omitThinking = true;
  }
  if ('temperature' in requestBody && /\btemperature\b/i.test(message)) {
    patch.omitTemperature = true;
  }

  return Object.keys(patch).length > 0 ? patch : null;
}

export class AiTruncationError extends Error {
  readonly permanent = true;
}

export class AiRefusalError extends Error {
  readonly permanent = true;
}

export type AiCompletionMetadata = {
  text: string;
  model?: string;
  finishReason?: string | null;
  usage?: Record<string, number>;
};

export type ArticleAnalysisWithMeta = {
  analysis: Partial<ArticleScore>;
  model?: string;
  usage?: Record<string, number>;
};

function escapeControlCharsInJsonStrings(text: string): string {
  return text.replace(/"(?:[^"\\]|\\[\s\S])*"/g, (quoted) =>
    quoted.replace(/\r/g, '\\r').replace(/\n/g, '\\n').replace(/\t/g, '\\t'),
  );
}

function stripTrailingCommas(text: string): string {
  return text.replace(/"(?:[^"\\]|\\[\s\S])*"|,\s*(?=[}\]])/g, (match) =>
    match.startsWith(',') ? '' : match,
  );
}

function stripThinkingTraces(value: string): {
  text: string;
  hadThinking: boolean;
  unclosedThinking: boolean;
} {
  const parts: string[] = [];
  let hadThinking = false;
  let unclosedThinking = false;
  let jsonDepth = 0;
  let inString = false;
  let escaped = false;
  let retainedStart = 0;
  let retainedEnd = value.length;
  let sawJsonSyntax = false;

  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (char === '\\') {
        escaped = true;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }

    if (
      char === '<' &&
      value.slice(index, index + 6).toLowerCase() === '<think'
    ) {
      const boundary = value[index + 6];
      if (!boundary || !/[a-z0-9_]/i.test(boundary)) {
        const openingEnd = value.indexOf('>', index + 6);
        if (openingEnd === -1) break;
        let closingEnd = -1;
        for (let cursor = openingEnd + 1; cursor < value.length; cursor += 1) {
          if (
            value[cursor] !== '<' ||
            value.slice(cursor, cursor + 7).toLowerCase() !== '</think'
          ) {
            continue;
          }
          let closingCursor = cursor + 7;
          while (/\s/.test(value[closingCursor] ?? '')) closingCursor += 1;
          if (value[closingCursor] === '>') {
            closingEnd = closingCursor;
            break;
          }
        }

        if (closingEnd >= 0) {
          parts.push(value.slice(retainedStart, index));
          retainedStart = closingEnd + 1;
          hadThinking = true;
          index = closingEnd;
          continue;
        }

        const lineStart = value.lastIndexOf('\n', index - 1) + 1;
        const linePrefix = value.slice(lineStart, index);
        if (/^[ \t]*$/.test(linePrefix) && !sawJsonSyntax) {
          hadThinking = true;
          unclosedThinking = true;
          retainedEnd = index;
        }

        break;
      }
    }

    if (
      char === '<' &&
      value.slice(index, index + 7).toLowerCase() === '</think'
    ) {
      let closingCursor = index + 7;
      while (/\s/.test(value[closingCursor] ?? '')) closingCursor += 1;
      if (value[closingCursor] === '>') {
        parts.length = 0;
        retainedStart = closingCursor + 1;
        hadThinking = true;
        jsonDepth = 0;
        sawJsonSyntax = false;
        index = closingCursor;
        continue;
      }
    }

    if (char === '"' || char === '{') sawJsonSyntax = true;
    if (char === '"' && jsonDepth > 0) {
      inString = true;
    } else if (char === '{') {
      jsonDepth += 1;
    } else if (char === '}' && jsonDepth > 0) {
      jsonDepth -= 1;
    }
  }

  parts.push(value.slice(retainedStart, retainedEnd));
  return { text: parts.join(''), hadThinking, unclosedThinking };
}

function findBalancedObjectEnd(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  let escaped = false;

  const endLimit = Math.min(text.length, start + MAX_JSON_CANDIDATE_CHARS);
  for (let index = start; index < endLimit; index += 1) {
    const char = text[index];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (char === '\\') {
        escaped = true;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }

    if (char === '"') {
      inString = true;
    } else if (char === '{') {
      depth += 1;
    } else if (char === '}') {
      depth -= 1;
      if (depth === 0) return index;
    }
  }

  return -1;
}

function tryParseJsonObject(
  candidate: string,
): Record<string, unknown> | undefined {
  const attempts = [
    candidate,
    stripTrailingCommas(candidate),
    stripTrailingCommas(escapeControlCharsInJsonStrings(candidate)),
  ];
  for (const attempt of attempts) {
    try {
      const parsed = JSON.parse(attempt);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Try next safe repair pass.
    }
  }
  return undefined;
}

export function parseLlmJsonObject(result: string): unknown {
  const { text: cleaned } = stripThinkingTraces(result);
  let firstValid: Record<string, unknown> | undefined;
  let candidateCount = 0;
  const scanLimit = Math.min(cleaned.length, MAX_JSON_RESPONSE_BYTES);

  for (
    let index = 0;
    index < scanLimit && candidateCount < MAX_JSON_OBJECT_CANDIDATES;
    index += 1
  ) {
    if (cleaned[index] !== '{') continue;
    candidateCount += 1;
    const end = findBalancedObjectEnd(cleaned, index);
    if (end < 0) continue;

    const parsed = tryParseJsonObject(cleaned.slice(index, end + 1));
    if (!parsed) continue;

    const isFenced = /```[a-z0-9_-]*\s*$/i.test(cleaned.slice(0, index));
    if (isFenced) return parsed;
    if (!firstValid) firstValid = parsed;
    index = end;
  }

  if (firstValid) return firstValid;
  throw new Error('AI provider returned invalid JSON');
}

export interface AiClientConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  providerId?: string;
  defaultHeaders?: Record<string, string>;
  supportsTemperature?: boolean;
  supportsStructuredOutput?: boolean;
  isReasoning?: boolean;
  allowLoopback?: boolean;
}

function normalizeText(value: string, limit: number): string {
  return stripHtml(value).slice(0, limit).trim();
}

function normalizeTag(value: unknown): string {
  return stripHtml(coerceText(value))
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

function normalizeStringArray(
  value: unknown,
  limit: number,
  maxLength: number,
): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new Error('AI provider returned invalid article analysis');
  }
  const result: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    const text = normalizeText(item, maxLength);
    const key = text.toLowerCase();
    if (!text || seen.has(key)) continue;
    seen.add(key);
    result.push(text);
    if (result.length >= limit) break;
  }
  return result;
}

function normalizeSignals(value: unknown): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new Error('AI provider returned invalid article analysis');
  }
  const allowedSignals = new Set<string>(ARTICLE_ANALYSIS_SIGNAL_TAGS);
  const normalized = value.map(normalizeTag).filter(Boolean);
  if (normalized.some((signal) => !allowedSignals.has(signal))) {
    throw new Error('AI provider returned invalid article analysis');
  }
  return [...new Set(normalized)].slice(0, 6);
}

function normalizeLikelihood(value: unknown): string {
  const normalized = normalizeTag(value);
  if (
    normalized === 'high' ||
    normalized === 'medium' ||
    normalized === 'low'
  ) {
    return normalized;
  }
  return '';
}

function normalizeAnalysis(raw: unknown): ArticleScore {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('AI provider returned invalid article analysis');
  }
  const data = raw as Record<string, unknown>;
  const validContentTypes = new Set<string>(ARTICLE_ANALYSIS_CONTENT_TYPES);
  const contentType = normalizeTag(data.contentType);
  const rawInterest = data.likelyUserInterest ?? data.LikelyUserInterest;
  const hasInterest = rawInterest !== undefined && rawInterest !== null;
  const interest = hasInterest ? normalizeTag(rawInterest) : '';
  const hasExplanation =
    data.explanation !== undefined && data.explanation !== null;
  const scores = [data.relevanceScore, data.noveltyScore, data.qualityScore];
  const summary =
    typeof data.summary === 'string' ? normalizeText(data.summary, 1200) : '';
  if (
    !summary ||
    typeof data.contentType !== 'string' ||
    (hasInterest &&
      (typeof rawInterest !== 'string' ||
        !['high', 'medium', 'low'].includes(interest))) ||
    !validContentTypes.has(contentType) ||
    (hasExplanation && typeof data.explanation !== 'string') ||
    scores.some(
      (score) =>
        typeof score !== 'number' ||
        !Number.isFinite(score) ||
        score < 0 ||
        score > 1,
    )
  ) {
    throw new Error('AI provider returned invalid article analysis');
  }
  return {
    summary,
    topics: normalizeStringArray(data.topics, 8, 80),
    entities: normalizeStringArray(data.entities, 8, 80),
    contentType,
    relevanceScore: data.relevanceScore as number,
    noveltyScore: data.noveltyScore as number,
    qualityScore: data.qualityScore as number,
    likelyUserInterest: hasInterest ? normalizeLikelihood(interest) : '',
    signals: normalizeSignals(data.signals),
    explanation: hasExplanation
      ? normalizeText(data.explanation as string, 500)
      : '',
  };
}

function normalizeUsage(raw: unknown): Record<string, number> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const usage: Record<string, number> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === 'number' && Number.isFinite(value)) {
      usage[key] = value;
    }
  }
  return Object.keys(usage).length ? usage : undefined;
}

export function createAiClient(config: AiClientConfig) {
  const {
    baseUrl,
    apiKey,
    model,
    providerId = '',
    defaultHeaders = {},
    supportsTemperature = true,
    supportsStructuredOutput,
    isReasoning = false,
    allowLoopback = false,
  } = config;
  const normalizedBaseUrl = baseUrl.trim().replace(/\/+$/, '');
  const capabilityCacheKey = getCapabilityCacheKey(normalizedBaseUrl, model);
  const isDeepSeek =
    providerId.toLowerCase() === 'deepseek' ||
    model.toLowerCase().startsWith('deepseek-');
  const isOpenAi =
    !isDeepSeek && isOpenAiEndpoint(providerId, normalizedBaseUrl);
  const isOpenRouter =
    !isDeepSeek && isOpenRouterEndpoint(providerId, normalizedBaseUrl);

  function buildRequestBody(
    systemPrompt: string,
    userPrompt: string,
    maxTokens: number,
    options: { jsonMode?: boolean },
    override: CapabilityFallbackOverride,
  ): Record<string, unknown> {
    const requestBody: Record<string, unknown> = {
      model,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
    };

    if (
      (isOpenAi && isReasoning && !override.useMaxTokens) ||
      override.useMaxCompletionTokens
    ) {
      requestBody.max_completion_tokens = maxTokens;
    } else {
      requestBody.max_tokens = maxTokens;
    }

    if (
      options.jsonMode &&
      supportsStructuredOutput !== false &&
      !override.omitResponseFormat
    ) {
      requestBody.response_format = { type: 'json_object' };
    }

    if (isDeepSeek) {
      // DeepSeek V4 enables thinking by default. With a small JSON budget it
      // can spend the entire completion on reasoning_content and return an
      // empty message.content. Article enrichment needs the final JSON, not
      // the hidden reasoning trace.
      if (!override.omitThinking) {
        requestBody.thinking = { type: 'disabled' };
      }
    } else {
      if (supportsTemperature && !override.omitTemperature) {
        requestBody.temperature = 0.1;
      }
      if (isReasoning) {
        if (isOpenAi && !override.omitReasoningEffort) {
          requestBody.reasoning_effort = 'low';
        } else if (isOpenRouter && !override.omitReasoning) {
          requestBody.reasoning = { effort: 'low' };
        }
      }
    }

    return requestBody;
  }

  async function completeChatWithMeta(
    systemPrompt: string,
    userPrompt: string,
    maxTokens = 512,
    options: { jsonMode?: boolean; signal?: AbortSignal } = {},
  ): Promise<AiCompletionMetadata> {
    const endpoint = `${normalizedBaseUrl}/chat/completions`;
    const cachedOverride = getCapabilityFallbackOverride(capabilityCacheKey);

    const timeoutController = new AbortController();
    const timeoutId = setTimeout(() => {
      timeoutController.abort(
        new DOMException('AI request timed out after 30s', 'TimeoutError'),
      );
    }, 30_000);
    const signal = options.signal
      ? AbortSignal.any([timeoutController.signal, options.signal])
      : timeoutController.signal;

    const trimmedApiKey = apiKey.trim();
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...(trimmedApiKey ? { Authorization: `Bearer ${trimmedApiKey}` } : {}),
      ...defaultHeaders,
    };

    type ChatCompletionEnvelope = {
      model?: unknown;
      usage?: unknown;
      error?: unknown;
      errors?: unknown[];
      choices?: Array<{
        finish_reason?: string | null;
        error?: unknown;
        message?: {
          content?: unknown;
          reasoning_content?: unknown;
          reasoning?: unknown;
          reasoning_details?: unknown;
          refusal?: unknown;
        };
      }>;
    };

    async function sendAttempt(
      requestBody: Record<string, unknown>,
    ): Promise<ChatCompletionEnvelope> {
      const { response: attemptRes } = await fetchSafe(
        endpoint,
        {
          method: 'POST',
          headers,
          body: JSON.stringify(requestBody),
          signal,
        },
        {
          maxRedirects: 0,
          maxBytes: MAX_JSON_RESPONSE_BYTES,
          allowLoopback: Boolean(allowLoopback) && isLoopbackUrl(endpoint),
        },
      );

      if (!attemptRes.ok) {
        throw await readNonOkProviderHttpError(attemptRes, {
          providerLabel: 'AI provider',
          extraSecrets: [apiKey],
        });
      }

      const attemptBody = await readResponseText(
        attemptRes,
        MAX_JSON_RESPONSE_BYTES,
      );
      let parsedBody: unknown;
      try {
        parsedBody = JSON.parse(attemptBody);
      } catch {
        const detail = redactBoundedSecrets(
          attemptBody.trimStart(),
          MAX_DIAGNOSTIC_ERROR_LENGTH,
          [apiKey],
        )
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 300);
        throw new Error(
          `AI provider returned invalid JSON response${detail ? `: ${detail}` : ''}`,
        );
      }
      if (!isObjectRecord(parsedBody)) {
        throw new Error('AI provider returned invalid response envelope');
      }

      const envelope = parsedBody as ChatCompletionEnvelope;
      const attemptChoice = Array.isArray(envelope.choices)
        ? envelope.choices[0]
        : undefined;
      const inlineError = hasInlineError(envelope.error)
        ? envelope.error
        : hasInlineError(attemptChoice?.error)
          ? attemptChoice?.error
          : Array.isArray(envelope.errors) &&
              envelope.errors.length > 0 &&
              hasInlineError(envelope.errors[0])
            ? envelope.errors[0]
            : undefined;
      if (inlineError !== undefined) {
        throw buildInlineProviderHttpError(inlineError, attemptRes.headers, {
          providerLabel: 'AI provider',
          extraSecrets: [apiKey],
        });
      }

      return envelope;
    }

    let data: ChatCompletionEnvelope;
    try {
      let currentOverride: CapabilityFallbackOverride = { ...cachedOverride };
      let hasPendingOverride = false;
      for (let attempt = 0; ; attempt += 1) {
        const requestBody = buildRequestBody(
          systemPrompt,
          userPrompt,
          maxTokens,
          options,
          currentOverride,
        );
        try {
          data = await sendAttempt(requestBody);
          if (hasPendingOverride) {
            setCapabilityFallbackOverride(capabilityCacheKey, currentOverride);
          }
          break;
        } catch (error) {
          if (
            !(error instanceof ProviderHttpError) ||
            signal.aborted ||
            attempt >= MAX_PARAMETER_FALLBACK_RETRIES
          ) {
            throw error;
          }
          const fallbackPatch = detectParameterFallback(
            error,
            requestBody,
            currentOverride,
          );
          if (!fallbackPatch) {
            throw error;
          }
          const hasNewFlag = (
            Object.keys(fallbackPatch) as Array<
              keyof CapabilityFallbackOverride
            >
          ).some((key) => fallbackPatch[key] && !currentOverride[key]);
          if (!hasNewFlag) {
            throw error;
          }
          currentOverride = {
            ...currentOverride,
            ...fallbackPatch,
          };
          hasPendingOverride = true;
        }
      }
    } finally {
      clearTimeout(timeoutId);
    }

    const choice = Array.isArray(data.choices) ? data.choices[0] : undefined;

    const finishReason = choice?.finish_reason ?? null;
    const content = choice?.message?.content;

    let arrayRefusal = '';
    let sawTypedReasoning = false;
    let rawText: string;
    if (Array.isArray(content)) {
      const textParts: string[] = [];
      for (const part of content) {
        if (!part || typeof part !== 'object') {
          const textPart = coerceText(part);
          if (textPart) textParts.push(textPart);
          continue;
        }
        const record = part as Record<string, unknown>;
        const partType =
          typeof record.type === 'string'
            ? record.type.trim().toLowerCase()
            : '';
        if (partType === 'thinking' || partType === 'reasoning') {
          sawTypedReasoning = true;
          continue;
        }
        if (partType === 'refusal') {
          const refusalPart = coerceText(
            record.refusal ?? record.text ?? record.content,
          );
          if (refusalPart && !arrayRefusal) arrayRefusal = refusalPart;
          continue;
        }
        const textPart = coerceText(record.text ?? record.content ?? record);
        if (textPart) textParts.push(textPart);
      }
      rawText = textParts.join('\n');
    } else {
      rawText = coerceText(content);
    }

    const refusal = coerceText(choice?.message?.refusal) || arrayRefusal;
    if (refusal || finishReason === 'content_filter') {
      const redactedRefusal = refusal
        ? redactBoundedSecrets(
            refusal.trimStart(),
            MAX_DIAGNOSTIC_ERROR_LENGTH,
            [apiKey],
          )
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 300)
        : '';
      throw new AiRefusalError(
        redactedRefusal
          ? `AI provider refused request: ${redactedRefusal}`
          : 'AI provider blocked response via content_filter',
      );
    }

    const stripped = stripThinkingTraces(rawText);
    const text = stripped.text.trim();
    const hasReasoning =
      sawTypedReasoning ||
      stripped.hadThinking ||
      Boolean(coerceText(choice?.message?.reasoning_content)) ||
      Boolean(coerceText(choice?.message?.reasoning)) ||
      (Array.isArray(choice?.message?.reasoning_details) &&
        choice.message.reasoning_details.length > 0);
    if (stripped.unclosedThinking && finishReason === 'length') {
      throw new AiTruncationError(
        'AI provider returned no final message content; reasoning consumed the output limit',
      );
    }
    if (!text) {
      if (finishReason === 'length') {
        throw new AiTruncationError(
          hasReasoning
            ? 'AI provider returned no final message content; reasoning consumed the output limit'
            : 'AI provider response truncated at token limit',
        );
      }
      throw new Error('AI provider returned no message content');
    }
    return {
      text,
      model: typeof data.model === 'string' && data.model ? data.model : model,
      finishReason,
      usage: normalizeUsage(data.usage),
    };
  }

  async function completeChat(
    systemPrompt: string,
    userPrompt: string,
    maxTokens = 512,
    options: { jsonMode?: boolean; signal?: AbortSignal } = {},
  ): Promise<string> {
    const completion = await completeChatWithMeta(
      systemPrompt,
      userPrompt,
      maxTokens,
      options,
    );
    return completion.text;
  }

  async function analyzeArticleWithMeta(
    input: ArticleAnalysisInput,
    options: { signal?: AbortSignal } = {},
  ): Promise<ArticleAnalysisWithMeta> {
    const analysisMaxTokens = isReasoning
      ? ARTICLE_ANALYSIS_REASONING_MAX_TOKENS
      : isDeepSeek
        ? ARTICLE_ANALYSIS_DEEPSEEK_MAX_TOKENS
        : ARTICLE_ANALYSIS_MAX_TOKENS;
    const completion = await completeChatWithMeta(
      ARTICLE_ANALYSIS_SYSTEM_PROMPT,
      buildArticleAnalysisPrompt(input),
      analysisMaxTokens,
      { jsonMode: true, signal: options.signal },
    );
    let analysis: Partial<ArticleScore>;
    try {
      const parsed = parseLlmJsonObject(completion.text);
      analysis = normalizeAnalysis(parsed);
    } catch (error) {
      if (completion.finishReason === 'length') {
        throw new AiTruncationError(
          'AI provider returned truncated JSON at output token limit',
        );
      }
      throw error;
    }
    return {
      analysis,
      model: completion.model,
      usage: completion.usage,
    };
  }

  async function analyzeArticle(
    input: ArticleAnalysisInput,
    options: { signal?: AbortSignal } = {},
  ): Promise<Partial<ArticleScore>> {
    const result = await analyzeArticleWithMeta(input, options);
    return result.analysis;
  }

  return {
    get isReasoning(): boolean {
      return Boolean(isReasoning);
    },
    completeChat,
    completeChatWithMeta,
    analyzeArticle,
    analyzeArticleWithMeta,
  };
}
