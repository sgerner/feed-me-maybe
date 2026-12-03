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
  MAX_JSON_RESPONSE_BYTES,
  readResponseText,
} from '#lib/server/network.ts';
import { ProviderHttpError, retryAtFromHeader } from './provider-error';
import { redactSecrets } from './redact';

const ERROR_BODY_MAX_BYTES = 16 * 1024;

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

function isJsonWhitespace(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
}

function isWhitespaceChar(text: string, index: number): boolean {
  const code = text.charCodeAt(index);
  if (code <= 0x7f) {
    return code === 0x20 || (code >= 0x09 && code <= 0x0d);
  }
  return /\s/.test(text[index]);
}

function isAsciiWordChar(code: number): boolean {
  return (
    (code >= 0x30 && code <= 0x39) ||
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x61 && code <= 0x7a) ||
    code === 0x5f
  );
}

function isFenceLangChar(code: number): boolean {
  return isAsciiWordChar(code) || code === 0x2d;
}

function escapeControlCharsInJsonStrings(text: string): string {
  let inString = false;
  let escaped = false;
  let emitFrom = 0;
  let parts: string[] | undefined;

  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (!inString) {
      if (code === 0x22) {
        inString = true;
      }
      continue;
    }

    if (code === 0x0d || code === 0x0a || code === 0x09) {
      escaped = false;
      parts ??= [];
      if (index > emitFrom) {
        parts.push(text.slice(emitFrom, index));
      }
      parts.push(code === 0x0d ? '\\r' : code === 0x0a ? '\\n' : '\\t');
      emitFrom = index + 1;
      continue;
    }

    if (escaped) {
      escaped = false;
    } else if (code === 0x5c) {
      escaped = true;
    } else if (code === 0x22) {
      inString = false;
    }
  }

  if (parts === undefined) return text;
  if (emitFrom < text.length) {
    parts.push(text.slice(emitFrom));
  }
  return parts.join('');
}

function stripTrailingCommas(text: string): string {
  let inString = false;
  let escaped = false;
  let emitFrom = 0;
  let parts: string[] | undefined;

  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (code === 0x5c) {
        escaped = true;
      } else if (code === 0x22) {
        inString = false;
      }
      continue;
    }

    if (code === 0x22) {
      inString = true;
      continue;
    }

    if (code === 0x2c) {
      let lookahead = index + 1;
      while (lookahead < text.length && isWhitespaceChar(text, lookahead)) {
        lookahead += 1;
      }
      const nextCode =
        lookahead < text.length ? text.charCodeAt(lookahead) : -1;
      if (nextCode === 0x7d || nextCode === 0x5d) {
        parts ??= [];
        if (index > emitFrom) {
          parts.push(text.slice(emitFrom, index));
        }
        emitFrom = lookahead;
      }
      index = lookahead - 1;
    }
  }

  if (parts === undefined) return text;
  if (emitFrom < text.length) {
    parts.push(text.slice(emitFrom));
  }
  return parts.join('');
}

function isThinkOpenTagStart(text: string, index: number): boolean {
  if (index + 6 > text.length) return false;
  if (
    text.charCodeAt(index) !== 0x3c ||
    (text.charCodeAt(index + 1) | 0x20) !== 0x74 ||
    (text.charCodeAt(index + 2) | 0x20) !== 0x68 ||
    (text.charCodeAt(index + 3) | 0x20) !== 0x69 ||
    (text.charCodeAt(index + 4) | 0x20) !== 0x6e ||
    (text.charCodeAt(index + 5) | 0x20) !== 0x6b
  ) {
    return false;
  }
  return (
    index + 6 === text.length || !isAsciiWordChar(text.charCodeAt(index + 6))
  );
}

function isThinkCloseTagPrefix(text: string, index: number): boolean {
  return (
    index + 7 <= text.length &&
    text.charCodeAt(index) === 0x3c &&
    text.charCodeAt(index + 1) === 0x2f &&
    (text.charCodeAt(index + 2) | 0x20) === 0x74 &&
    (text.charCodeAt(index + 3) | 0x20) === 0x68 &&
    (text.charCodeAt(index + 4) | 0x20) === 0x69 &&
    (text.charCodeAt(index + 5) | 0x20) === 0x6e &&
    (text.charCodeAt(index + 6) | 0x20) === 0x6b
  );
}

function findLeadingUnclosedThinkIndex(text: string): number {
  let lineBreakStart = 0;
  let cursor = 0;

  while (cursor <= text.length) {
    let pos = cursor;
    while (pos < text.length) {
      const code = text.charCodeAt(pos);
      if (code !== 0x20 && code !== 0x09) break;
      pos += 1;
    }

    if (isThinkOpenTagStart(text, pos)) {
      const closeBracket = text.indexOf('>', pos + 6);
      return closeBracket >= 0 ? lineBreakStart : -1;
    }

    while (pos < text.length) {
      const code = text.charCodeAt(pos);
      if (code === 0x7b || code === 0x22) return -1;
      if (code === 0x0a) {
        lineBreakStart =
          pos > cursor && text.charCodeAt(pos - 1) === 0x0d ? pos - 1 : pos;
        cursor = pos + 1;
        break;
      }
      pos += 1;
    }
    if (pos >= text.length) break;
  }

  return -1;
}

function stripThinkingTraces(value: string): {
  text: string;
  hadThinking: boolean;
  unclosedThinking: boolean;
} {
  let hadThinking = false;
  let cursor = 0;
  let emitFrom = 0;
  let parts: string[] | undefined;

  while (cursor < value.length) {
    const lt = value.indexOf('<', cursor);
    if (lt < 0) break;
    if (!isThinkOpenTagStart(value, lt)) {
      cursor = lt + 1;
      continue;
    }

    const openGt = value.indexOf('>', lt + 6);
    if (openGt < 0) {
      break;
    }

    let searchPos = openGt + 1;
    let closeEnd = -1;
    while (searchPos < value.length) {
      const closeLt = value.indexOf('<', searchPos);
      if (closeLt < 0) break;
      if (!isThinkCloseTagPrefix(value, closeLt)) {
        searchPos = closeLt + 1;
        continue;
      }
      let wsEnd = closeLt + 7;
      while (wsEnd < value.length && isWhitespaceChar(value, wsEnd)) {
        wsEnd += 1;
      }
      if (wsEnd < value.length && value.charCodeAt(wsEnd) === 0x3e) {
        closeEnd = wsEnd + 1;
        break;
      }
      searchPos = wsEnd;
    }

    if (closeEnd < 0) {
      break;
    }

    hadThinking = true;
    parts ??= [];
    if (lt > emitFrom) {
      parts.push(value.slice(emitFrom, lt));
    }
    emitFrom = closeEnd;
    cursor = closeEnd;
  }

  let withoutClosed = value;
  if (parts !== undefined) {
    if (emitFrom < value.length) {
      parts.push(value.slice(emitFrom));
    }
    withoutClosed = parts.join('');
  }

  let unclosedThinking = false;
  let cleaned = withoutClosed;
  const unclosedIndex = findLeadingUnclosedThinkIndex(withoutClosed);
  if (unclosedIndex >= 0) {
    hadThinking = true;
    unclosedThinking = true;
    cleaned = withoutClosed.slice(0, unclosedIndex);
  }

  return { text: cleaned, hadThinking, unclosedThinking };
}

type JsonCandidate = {
  start: number;
  end: number;
  fenced: boolean;
};

function isFencedObjectStart(text: string, objectStart: number): boolean {
  let pos = objectStart - 1;
  while (pos >= 0 && isWhitespaceChar(text, pos)) {
    pos -= 1;
  }
  while (pos >= 0 && isFenceLangChar(text.charCodeAt(pos))) {
    pos -= 1;
  }
  return (
    pos >= 2 &&
    text.charCodeAt(pos) === 0x60 &&
    text.charCodeAt(pos - 1) === 0x60 &&
    text.charCodeAt(pos - 2) === 0x60
  );
}

function discoverBalancedCandidates(
  text: string,
  resetStringOnNewline: boolean,
): { candidates: JsonCandidate[]; sawNewlineInString: boolean } {
  const starts: number[] = [];
  const ends: number[] = [];
  const states: number[] = [];
  const stack: number[] = [];

  let inString = false;
  let escaped = false;
  let sawNewlineInString = false;

  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);

    if (inString) {
      if (code === 0x0a || code === 0x0d) {
        sawNewlineInString = true;
        if (resetStringOnNewline) {
          inString = false;
          escaped = false;
          continue;
        }
      }
      if (escaped) {
        escaped = false;
      } else if (code === 0x5c) {
        escaped = true;
      } else if (code === 0x22) {
        inString = false;
      }
      continue;
    }

    if (stack.length > 0) {
      const topId = stack[stack.length - 1];
      if (states[topId] === 0 && !isJsonWhitespace(code)) {
        states[topId] =
          code === 0x22 || code === 0x7d || code === 0x2c ? 1 : -1;
      }
    }

    if (code === 0x22) {
      if (stack.length > 0) {
        inString = true;
      }
    } else if (code === 0x7b) {
      const id = starts.length;
      starts.push(index);
      ends.push(-1);
      states.push(0);
      stack.push(id);
    } else if (code === 0x7d) {
      if (stack.length > 0) {
        const id = stack.pop()!;
        ends[id] = index;
      }
    }
  }

  const candidates: JsonCandidate[] = [];
  for (let id = 0; id < starts.length; id += 1) {
    const start = starts[id];
    const end = ends[id];
    if (end > start && states[id] === 1) {
      candidates.push({
        start,
        end,
        fenced: isFencedObjectStart(text, start),
      });
    }
  }

  return { candidates, sawNewlineInString };
}

function parseJsonRecord(text: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Caller tries next repair pass if needed.
  }
  return undefined;
}

function tryParseJsonObject(
  candidate: string,
): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(candidate);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return undefined;
  } catch (error) {
    if (error instanceof RangeError) return undefined;
  }

  const withoutCommas = stripTrailingCommas(candidate);
  if (withoutCommas !== candidate) {
    const repairedCommas = parseJsonRecord(withoutCommas);
    if (repairedCommas) return repairedCommas;
  }

  const escapedControls = escapeControlCharsInJsonStrings(candidate);
  if (escapedControls !== candidate) {
    const repairedControls =
      withoutCommas === candidate
        ? escapedControls
        : stripTrailingCommas(escapedControls);
    return parseJsonRecord(repairedControls);
  }

  return undefined;
}

function selectValidCandidate(
  text: string,
  candidates: JsonCandidate[],
  budget: { remaining: number },
): Record<string, unknown> | undefined {
  for (const preferFenced of [true, false]) {
    for (const candidate of candidates) {
      if (candidate.fenced !== preferFenced) continue;
      const length = candidate.end - candidate.start + 1;
      if (length > budget.remaining) continue;
      budget.remaining -= length;
      const parsed = tryParseJsonObject(
        text.slice(candidate.start, candidate.end + 1),
      );
      if (parsed) return parsed;
    }
  }
  return undefined;
}

export function parseLlmJsonObject(result: string): unknown {
  const { text: cleaned } = stripThinkingTraces(result);
  const budget = { remaining: Math.max(cleaned.length * 2, 65_536) };

  const firstPass = discoverBalancedCandidates(cleaned, false);
  const parsed = selectValidCandidate(cleaned, firstPass.candidates, budget);
  if (parsed) return parsed;

  if (firstPass.sawNewlineInString) {
    const secondPass = discoverBalancedCandidates(cleaned, true);
    const fallbackParsed = selectValidCandidate(
      cleaned,
      secondPass.candidates,
      budget,
    );
    if (fallbackParsed) return fallbackParsed;
  }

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

function parseRetryValue(value: unknown): number | undefined {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) return undefined;
    const resolved =
      value >= 1_000_000_000_000
        ? Math.round(value)
        : value >= 1_000_000_000
          ? Math.round(value * 1000)
          : Date.now() + Math.round(value * 1000);
    return Number.isSafeInteger(resolved) && resolved > 0
      ? resolved
      : undefined;
  }

  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    return parseRetryValue(Number(trimmed));
  }
  const durationMatch = /^(\d+(?:\.\d+)?)\s*(ms|s|m)$/i.exec(trimmed);
  if (durationMatch) {
    const amount = Number(durationMatch[1]);
    const unit = durationMatch[2].toLowerCase();
    const multiplier = unit === 'ms' ? 1 : unit === 'm' ? 60_000 : 1000;
    const resolved = Date.now() + Math.round(amount * multiplier);
    return Number.isSafeInteger(resolved) && resolved > 0
      ? resolved
      : undefined;
  }
  return retryAtFromHeader(trimmed);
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
): number | undefined {
  const record = isObjectRecord(rawError) ? rawError : undefined;
  const metadata =
    record && isObjectRecord(record.metadata) ? record.metadata : undefined;
  const metaHeaders =
    metadata && isObjectRecord(metadata.headers) ? metadata.headers : undefined;

  const candidates: unknown[] = [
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
    metaHeaders ? getHeaderCaseInsensitive(metaHeaders, 'retry-after') : null,
    metaHeaders
      ? getHeaderCaseInsensitive(metaHeaders, 'x-ratelimit-reset')
      : null,
    metaHeaders
      ? getHeaderCaseInsensitive(metaHeaders, 'ratelimit-reset')
      : null,
    responseHeaders.get('retry-after'),
    responseHeaders.get('x-ratelimit-reset'),
  ];

  for (const candidate of candidates) {
    const parsed = parseRetryValue(candidate);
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
): ProviderHttpError {
  const status = resolveInlineErrorStatus(rawError);
  const retryAt = resolveInlineErrorRetryAt(rawError, responseHeaders);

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

interface AiClientConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  providerId?: string;
  defaultHeaders?: Record<string, string>;
  supportsTemperature?: boolean;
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

    const timeoutSignal = AbortSignal.timeout(30_000);
    const signal = options.signal
      ? AbortSignal.any([timeoutSignal, options.signal])
      : timeoutSignal;

    const { response: res } = await fetchSafe(
      endpoint,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
          ...defaultHeaders,
        },
        body: JSON.stringify(requestBody),
        signal,
      },
      { maxRedirects: 0, maxBytes: MAX_JSON_RESPONSE_BYTES },
    );

    if (!res.ok) {
      const rawError = await readResponseText(res, ERROR_BODY_MAX_BYTES).catch(
        () => '',
      );
      const detail = redactSecrets(
        rawError.slice(0, 300).replace(/\s+/g, ' '),
        [apiKey],
      );
      const message = `AI provider returned HTTP ${res.status}${detail ? `: ${detail}` : ''}`;
      throw new ProviderHttpError(
        message,
        res.status,
        retryAtFromHeader(res.headers.get('retry-after')),
      );
    }

    const rawBody = await readResponseText(res, MAX_JSON_RESPONSE_BYTES);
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
