import type { ArticleAnalysisInput, ArticleScore } from './types';
import {
  ARTICLE_ANALYSIS_SYSTEM_PROMPT,
  ARTICLE_ANALYSIS_CONTENT_TYPES,
  ARTICLE_ANALYSIS_SIGNAL_TAGS,
  buildArticleAnalysisPrompt,
} from './prompts';
import { coerceText, stripHtml } from '#lib/server/normalization.ts';
import {
  fetchSafe,
  isLoopbackUrl,
  MAX_JSON_RESPONSE_BYTES,
  readResponseText,
} from '#lib/server/network.ts';
import {
  DEFAULT_MAX_RETRY_DELAY_MS,
  parseRetryValue,
  ProviderHttpError,
  retryAtFromHeader,
} from './provider-error';
import { redactSecrets } from './redact';

const ERROR_BODY_MAX_BYTES = 16 * 1024;
const MAX_JSON_OBJECT_CANDIDATES = 32;
const MAX_JSON_CANDIDATE_CHARS = 64 * 1024;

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

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function hasInlineError(value: unknown): boolean {
  if (value === null || value === undefined || value === false) return false;
  if (typeof value === 'string') return value.trim().length > 0;
  if (typeof value === 'object') {
    return Array.isArray(value)
      ? value.length > 0
      : Object.keys(value).length > 0;
  }
  return true;
}

function getHeaderCaseInsensitive(
  headers: Record<string, unknown>,
  name: string,
): unknown {
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) return value;
  }
  return undefined;
}

function resolveInlineErrorRetryAt(
  rawError: unknown,
  responseHeaders: Headers,
  now = Date.now(),
  maxDelayMs = DEFAULT_MAX_RETRY_DELAY_MS,
): number | undefined {
  const record = isObjectRecord(rawError) ? rawError : undefined;
  const metadata =
    record && isObjectRecord(record.metadata) ? record.metadata : undefined;
  const metaHeaders =
    metadata && isObjectRecord(metadata.headers) ? metadata.headers : undefined;

  const typedCandidates: unknown[] = [
    record?.retryAt,
    record?.retry_at,
    record?.retryAfter,
    record?.retry_after,
    record?.resetAt,
    record?.reset_at,
    metadata?.retryAt,
    metadata?.retry_at,
    metadata?.retryAfter,
    metadata?.retry_after,
    metadata?.resetAt,
    metadata?.reset_at,
  ];
  for (const candidate of typedCandidates) {
    const parsed = parseRetryValue(candidate, now, maxDelayMs);
    if (parsed !== undefined) return parsed;
  }

  if (metaHeaders) {
    const rawMetaRetryAfter = getHeaderCaseInsensitive(
      metaHeaders,
      'retry-after',
    );
    if (typeof rawMetaRetryAfter === 'string') {
      const parsed = retryAtFromHeader(rawMetaRetryAfter, now, maxDelayMs);
      if (parsed !== undefined) return parsed;
    } else if (typeof rawMetaRetryAfter === 'number') {
      const parsed = retryAtFromHeader(
        String(rawMetaRetryAfter),
        now,
        maxDelayMs,
      );
      if (parsed !== undefined) return parsed;
    }
    for (const resetHeader of ['x-ratelimit-reset', 'ratelimit-reset']) {
      const parsed = parseRetryValue(
        getHeaderCaseInsensitive(metaHeaders, resetHeader),
        now,
        maxDelayMs,
      );
      if (parsed !== undefined) return parsed;
    }
  }

  const headerRetryAfter = retryAtFromHeader(
    responseHeaders.get('retry-after'),
    now,
    maxDelayMs,
  );
  if (headerRetryAfter !== undefined) return headerRetryAfter;

  for (const resetHeader of ['x-ratelimit-reset', 'ratelimit-reset']) {
    const parsed = parseRetryValue(
      responseHeaders.get(resetHeader),
      now,
      maxDelayMs,
    );
    if (parsed !== undefined) return parsed;
  }
  return undefined;
}

function resolveInlineErrorStatus(rawError: unknown): number {
  const record = isObjectRecord(rawError) ? rawError : undefined;
  const metadata =
    record && isObjectRecord(record.metadata) ? record.metadata : undefined;

  for (const candidate of [
    record?.code,
    record?.status,
    record?.statusCode,
    record?.http_status,
    metadata?.status,
    metadata?.code,
  ]) {
    if (
      typeof candidate === 'number' &&
      Number.isInteger(candidate) &&
      candidate >= 400 &&
      candidate <= 599
    ) {
      return candidate;
    }
    if (typeof candidate === 'string' && /^\d{3}$/.test(candidate.trim())) {
      const parsed = Number(candidate.trim());
      if (parsed >= 400 && parsed <= 599) return parsed;
    }
  }

  for (const token of [record?.code, record?.type, record?.status]) {
    if (typeof token !== 'string') continue;
    const normalized = token.trim().toLowerCase();
    if (!normalized) continue;
    if (
      normalized.includes('rate_limit') ||
      normalized.includes('too_many_requests')
    ) {
      return 429;
    }
    if (
      normalized.includes('insufficient_quota') ||
      normalized.includes('insufficient_credits') ||
      normalized.includes('payment_required') ||
      normalized.includes('credit') ||
      normalized.includes('billing')
    ) {
      return 402;
    }
    if (
      normalized.includes('invalid_api_key') ||
      normalized.includes('authentication') ||
      normalized.includes('unauthorized') ||
      normalized.includes('unauthenticated')
    ) {
      return 401;
    }
    if (
      normalized.includes('permission') ||
      normalized.includes('forbidden') ||
      normalized.includes('access_denied') ||
      normalized.includes('moderation')
    ) {
      return 403;
    }
    if (normalized.includes('not_found')) {
      return 404;
    }
    if (normalized.includes('timeout')) {
      return 408;
    }
    if (
      normalized.includes('invalid_request') ||
      normalized.includes('bad_request') ||
      normalized.includes('context_length')
    ) {
      return 400;
    }
  }

  return 502;
}

function buildInlineProviderHttpError(
  rawError: unknown,
  responseHeaders: Headers,
  apiKey: string,
  now = Date.now(),
): ProviderHttpError {
  const status = resolveInlineErrorStatus(rawError);
  const retryAt = resolveInlineErrorRetryAt(
    rawError,
    responseHeaders,
    now,
    DEFAULT_MAX_RETRY_DELAY_MS,
  );

  let rawDetail = '';
  if (typeof rawError === 'string') {
    rawDetail = rawError;
  } else if (isObjectRecord(rawError)) {
    const messageText =
      typeof rawError.message === 'string' ? rawError.message.trim() : '';
    const metadata = isObjectRecord(rawError.metadata)
      ? rawError.metadata
      : undefined;
    const rawMeta =
      metadata && typeof metadata.raw === 'string' ? metadata.raw.trim() : '';
    if (messageText && rawMeta && !messageText.includes(rawMeta)) {
      rawDetail = `${messageText} - ${rawMeta}`;
    } else {
      rawDetail = messageText || rawMeta;
    }
  }

  const detail = redactSecrets(
    rawDetail.replace(/\s+/g, ' ').trim().slice(0, 300),
    [apiKey],
  );
  const message = `AI provider returned HTTP ${status}${detail ? `: ${detail}` : ''}`;
  return new ProviderHttpError(message, status, retryAt);
}

export interface AiClientConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  providerId?: string;
  defaultHeaders?: Record<string, string>;
  supportsTemperature?: boolean;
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
  if (
    typeof data.summary !== 'string' ||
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
    summary: normalizeText(data.summary, 1200),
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
    allowLoopback = false,
  } = config;
  const isDeepSeek =
    providerId.toLowerCase() === 'deepseek' ||
    model.toLowerCase().startsWith('deepseek-');

  async function completeChatWithMeta(
    systemPrompt: string,
    userPrompt: string,
    maxTokens = 512,
    options: { jsonMode?: boolean; signal?: AbortSignal } = {},
  ): Promise<AiCompletionMetadata> {
    const endpoint = `${baseUrl.replace(/\/+$/, '')}/chat/completions`;
    const requestBody: Record<string, unknown> = {
      model,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      max_tokens: maxTokens,
    };

    if (isDeepSeek) {
      // DeepSeek V4 enables thinking by default. With a small JSON budget it
      // can spend the entire completion on reasoning_content and return an
      // empty message.content. Article enrichment needs the final JSON, not
      // the hidden reasoning trace.
      requestBody.thinking = { type: 'disabled' };
      if (options.jsonMode) {
        requestBody.response_format = { type: 'json_object' };
      }
    } else {
      if (supportsTemperature) requestBody.temperature = 0.1;
    }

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

    let res: Response;
    let rawBody: string;
    try {
      ({ response: res } = await fetchSafe(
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
      ));

      if (!res.ok) {
        const now = Date.now();
        const rawError = await readResponseText(
          res,
          ERROR_BODY_MAX_BYTES,
        ).catch(() => '');
        let envelopeError: unknown;
        try {
          const parsedError = JSON.parse(rawError) as unknown;
          if (
            isObjectRecord(parsedError) &&
            hasInlineError(parsedError.error)
          ) {
            envelopeError = parsedError.error;
          }
        } catch {
          // Non-JSON upstream error body.
        }
        const retryAt =
          retryAtFromHeader(
            res.headers.get('retry-after'),
            now,
            DEFAULT_MAX_RETRY_DELAY_MS,
          ) ??
          resolveInlineErrorRetryAt(
            envelopeError,
            res.headers,
            now,
            DEFAULT_MAX_RETRY_DELAY_MS,
          );
        const detail = redactSecrets(
          rawError.slice(0, 300).replace(/\s+/g, ' '),
          [apiKey],
        );
        const message = `AI provider returned HTTP ${res.status}${detail ? `: ${detail}` : ''}`;
        throw new ProviderHttpError(message, res.status, retryAt);
      }

      rawBody = await readResponseText(res, MAX_JSON_RESPONSE_BYTES);
    } finally {
      clearTimeout(timeoutId);
    }
    let parsedBody: unknown;
    try {
      parsedBody = JSON.parse(rawBody);
    } catch {
      const detail = redactSecrets(
        rawBody.slice(0, 300).replace(/\s+/g, ' ').trim(),
        [apiKey],
      );
      throw new Error(
        `AI provider returned invalid JSON response${detail ? `: ${detail}` : ''}`,
      );
    }
    if (!isObjectRecord(parsedBody)) {
      throw new Error('AI provider returned invalid response envelope');
    }

    const data = parsedBody as {
      model?: unknown;
      usage?: unknown;
      error?: unknown;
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
    const choice = Array.isArray(data.choices) ? data.choices[0] : undefined;
    const inlineError = hasInlineError(data.error)
      ? data.error
      : hasInlineError(choice?.error)
        ? choice?.error
        : undefined;
    if (inlineError !== undefined) {
      throw buildInlineProviderHttpError(inlineError, res.headers, apiKey);
    }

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
        ? redactSecrets(refusal.replace(/\s+/g, ' ').trim().slice(0, 300), [
            apiKey,
          ])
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
  ): Promise<ArticleAnalysisWithMeta> {
    const completion = await completeChatWithMeta(
      ARTICLE_ANALYSIS_SYSTEM_PROMPT,
      buildArticleAnalysisPrompt(input),
      isDeepSeek ? 1024 : 768,
      { jsonMode: true },
    );
    let parsed: unknown;
    try {
      parsed = parseLlmJsonObject(completion.text);
    } catch (error) {
      if (completion.finishReason === 'length') {
        throw new AiTruncationError(
          'AI provider returned truncated JSON at output token limit',
        );
      }
      throw error;
    }
    return {
      analysis: normalizeAnalysis(parsed),
      model: completion.model,
      usage: completion.usage,
    };
  }

  async function analyzeArticle(
    input: ArticleAnalysisInput,
  ): Promise<Partial<ArticleScore>> {
    const result = await analyzeArticleWithMeta(input);
    return result.analysis;
  }

  return {
    completeChat,
    completeChatWithMeta,
    analyzeArticle,
    analyzeArticleWithMeta,
  };
}
