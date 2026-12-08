import { getDb } from '#lib/server/db/index.ts';
import crypto from 'node:crypto';
import {
  protectSecretEnvelope,
  revealSecretEnvelope,
} from '#lib/server/ai/crypto.ts';
import { recordAppError } from '#lib/server/logging.ts';
import {
  FORBIDDEN_CUSTOM_HEADERS,
  getUnreadableCredentialError,
  HEADER_NAME_REGEX,
  isHeadersUnreadable,
  isSecretUnreadable,
  protectHeaders,
  revealHeaders,
  UNREADABLE_HEADERS_ERROR,
  UNREADABLE_SECRET_ERROR,
} from '#lib/server/webhook-credentials.ts';
import {
  assertPublicNetworkUrl,
  fetchSafe,
  isPermanentSafeFetchError,
  isPrivateIpAddress,
  retryAtFromHeader,
  SafeFetchError,
  validatePublicUrl,
} from '#lib/server/network.ts';
import {
  DEFAULT_WEBHOOK_DELIVER_MAX_ATTEMPTS,
  enqueueWebhookDeliveriesBatch,
  enqueueWebhookDelivery,
  enqueueWebhookReplayJob,
  isActiveJobAttempt,
  runDueJobs,
  runWebhookJobAttempt,
  supersedeWebhookDeliveryJobs,
  WEBHOOK_DELIVER_JOB_TYPE,
  type JobRecord,
} from '#lib/server/feed/job-queue.ts';
import { wakePoller } from '#lib/server/poller.ts';
import {
  buildArticleWebhookPayload,
  type ArticleWebhookPayload,
  type WebhookFeedMetadata,
} from '#lib/server/webhook-payload.ts';

export {
  buildArticleWebhookPayload,
  type ArticleWebhookPayload,
  type WebhookFeedMetadata,
};

const REBIND_WILDCARD_REGEX =
  /(?:^|\.)(\d{1,3}[.-]\d{1,3}[.-]\d{1,3}[.-]\d{1,3})\.(?:nip\.io|sslip\.io|xip\.io)$/i;
const RECENT_DELIVERIES_PER_WEBHOOK = 15;
const DELIVERY_ID_CHUNK_SIZE = 500;
const MIN_ACTIVITY_SENTINEL = -9_007_199_254_740_991;

export class WebhookNotFoundError extends Error {
  constructor(id: string) {
    super(`Webhook not found: ${id}`);
    this.name = 'WebhookNotFoundError';
  }
}

export class WebhookDisabledError extends Error {
  constructor(id: string) {
    super(`Webhook is disabled: ${id}`);
    this.name = 'WebhookDisabledError';
  }
}

export class WebhookDeliveryNotFoundError extends Error {
  constructor(id: string) {
    super(`Webhook delivery not found: ${id}`);
    this.name = 'WebhookDeliveryNotFoundError';
  }
}

export class WebhookReplayConfirmationRequiredError extends Error {
  readonly reason: 'already_delivered' | 'webhook_disabled';

  constructor(
    message: string,
    reason: 'already_delivered' | 'webhook_disabled',
  ) {
    super(message);
    this.name = 'WebhookReplayConfirmationRequiredError';
    this.reason = reason;
  }
}

export class WebhookValidationError extends Error {
  readonly field: 'name' | 'url' | 'events' | 'secret' | 'preset' | 'headers';

  constructor(
    message: string,
    field: 'name' | 'url' | 'events' | 'secret' | 'preset' | 'headers',
  ) {
    super(message);
    this.name = 'WebhookValidationError';
    this.field = field;
  }
}

export class WebhookDeliveryError extends Error {
  readonly permanent: boolean;
  readonly status: number | null;
  readonly durationMs: number;
  readonly retryAt?: number;

  constructor(
    message: string,
    options: {
      permanent?: boolean;
      status?: number | null;
      durationMs?: number;
      retryAt?: number;
    } = {},
  ) {
    super(message);
    this.name = 'WebhookDeliveryError';
    this.permanent = options.permanent ?? false;
    this.status = options.status ?? null;
    this.durationMs = options.durationMs ?? 0;
    this.retryAt = options.retryAt;
  }
}

function logSafeWebhookTarget(value: string): string {
  try {
    return new URL(value).origin;
  } catch {
    return 'invalid-webhook-url';
  }
}

export function normalizeWebhookHeaders(
  input: unknown,
): Record<string, string> | null {
  if (input === null || input === undefined) return null;
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new WebhookValidationError(
      'Headers must be a JSON object mapping header names to string values.',
      'headers',
    );
  }

  const normalized: Record<string, string> = {};
  const entries = Object.entries(input as Record<string, unknown>);
  if (entries.length > 20) {
    throw new WebhookValidationError(
      'At most 20 custom headers are supported per webhook.',
      'headers',
    );
  }

  for (const [rawName, rawValue] of entries) {
    const name = rawName.trim();
    if (!name) continue;
    if (!HEADER_NAME_REGEX.test(name)) {
      throw new WebhookValidationError(
        `Invalid header name: ${name}`,
        'headers',
      );
    }
    if (FORBIDDEN_CUSTOM_HEADERS.has(name.toLowerCase())) {
      throw new WebhookValidationError(
        `Header "${name}" cannot be overridden.`,
        'headers',
      );
    }
    if (typeof rawValue !== 'string') {
      throw new WebhookValidationError(
        `Header "${name}" must have a text value.`,
        'headers',
      );
    }
    if (/[\r\n\0]/.test(rawValue)) {
      throw new WebhookValidationError(
        `Header "${name}" contains invalid control characters.`,
        'headers',
      );
    }
    const trimmedValue = rawValue.trim();
    if (trimmedValue) {
      normalized[name] = trimmedValue;
    }
  }

  return Object.keys(normalized).length > 0 ? normalized : null;
}

function safeWebhookHost(value: string): string {
  try {
    return new URL(value).host.toLowerCase();
  } catch {
    return '';
  }
}

export function normalizeWebhookHeaderPatch(
  input: unknown,
): Record<string, string | null> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new WebhookValidationError(
      'Headers must be a JSON object mapping header names to string values or null.',
      'headers',
    );
  }

  const entries = Object.entries(input as Record<string, unknown>);
  if (entries.length > 40) {
    throw new WebhookValidationError(
      'At most 20 custom headers are supported per webhook.',
      'headers',
    );
  }

  const patch: Record<string, string | null> = {};
  for (const [rawName, rawValue] of entries) {
    const name = rawName.trim();
    if (!name) continue;
    if (!HEADER_NAME_REGEX.test(name)) {
      throw new WebhookValidationError(
        `Invalid header name: ${name}`,
        'headers',
      );
    }
    if (FORBIDDEN_CUSTOM_HEADERS.has(name.toLowerCase())) {
      throw new WebhookValidationError(
        `Header "${name}" cannot be overridden.`,
        'headers',
      );
    }
    if (rawValue === null) {
      patch[name] = null;
      continue;
    }
    if (typeof rawValue !== 'string') {
      throw new WebhookValidationError(
        `Header "${name}" must have a text value.`,
        'headers',
      );
    }
    if (/[\r\n\0]/.test(rawValue)) {
      throw new WebhookValidationError(
        `Header "${name}" contains invalid control characters.`,
        'headers',
      );
    }
    const trimmedValue = rawValue.trim();
    patch[name] = trimmedValue.length > 0 ? trimmedValue : null;
  }

  return patch;
}

export function mergeEncryptedWebhookHeaders(
  existingStored: string | null | undefined,
  patchInput: unknown,
  options: { replaceHeaders?: boolean } = {},
): string | null {
  if (patchInput === null) return null;
  const patch = normalizeWebhookHeaderPatch(patchInput);
  const existingUnreadable = isHeadersUnreadable(existingStored);
  if (existingUnreadable && options.replaceHeaders !== true) {
    throw new WebhookValidationError(
      'Webhook headers are unreadable. Clear stored encrypted headers or replace all headers.',
      'headers',
    );
  }

  const baseHeaders = existingUnreadable
    ? {}
    : (revealHeaders(existingStored) ?? {});
  const merged: Record<string, string> = { ...baseHeaders };

  for (const [name, nextValue] of Object.entries(patch)) {
    const lower = name.toLowerCase();
    for (const existingKey of Object.keys(merged)) {
      if (existingKey.toLowerCase() === lower) {
        delete merged[existingKey];
      }
    }
    if (nextValue !== null) {
      merged[name] = nextValue;
    }
  }

  if (Object.keys(merged).length > 20) {
    throw new WebhookValidationError(
      'At most 20 custom headers are supported per webhook.',
      'headers',
    );
  }

  return protectHeaders(merged);
}

function recordWebhookDiagnosticFailure(params: {
  webhookId: string;
  deliveryId: string;
  url: string;
  event: string;
  error: unknown;
  attempt?: number;
}): void {
  const target = logSafeWebhookTarget(params.url);
  console.error(`[webhook] Failed to send to ${target}:`, params.error);
  recordAppError({
    source: 'webhooks',
    error: params.error,
    details: {
      webhookId: params.webhookId,
      deliveryId: params.deliveryId,
      target,
      event: params.event,
      ...(typeof params.attempt === 'number'
        ? { attempt: params.attempt }
        : {}),
    },
  });
}

export async function validatePublicUrlWithDns(
  input: string | URL,
): Promise<URL> {
  const parsed = validatePublicUrl(input);
  const hostname = parsed.hostname
    .replace(/^\[|\]$/g, '')
    .toLowerCase()
    .replace(/\.$/, '');

  const wildcardMatch = hostname.match(REBIND_WILDCARD_REGEX);
  if (wildcardMatch) {
    const candidateIp = wildcardMatch[1].replace(/-/g, '.');
    if (isPrivateIpAddress(candidateIp)) {
      throw new SafeFetchError(
        'Remote host resolves to a private network',
        'private_network',
      );
    }
  }
  if (/^(?:localhost)\.(?:nip\.io|sslip\.io|xip\.io)$/i.test(hostname)) {
    throw new SafeFetchError(
      'Remote host resolves to a private network',
      'private_network',
    );
  }

  return await assertPublicNetworkUrl(parsed);
}

export const WEBHOOK_EVENTS = [
  'article.saved',
  'article.manual_save',
  'article.read',
  'article.thumbs_up',
  'article.ingested',
] as const;

export const WEBHOOK_PRESETS = [
  'json',
  'linkding',
  'karakeep',
  'wallabag',
  'readwise',
] as const;

export type WebhookPreset = (typeof WEBHOOK_PRESETS)[number];

export function normalizeWebhookPreset(input: unknown): WebhookPreset {
  if (input === undefined || input === null || input === '') return 'json';
  if (typeof input !== 'string') {
    throw new WebhookValidationError('Preset must be text.', 'preset');
  }
  const normalized = input.trim().toLowerCase();
  if (normalized === 'standard' || normalized === 'standard_json') {
    return 'json';
  }
  if (normalized === 'readwise_reader') {
    return 'readwise';
  }
  if ((WEBHOOK_PRESETS as readonly string[]).includes(normalized)) {
    return normalized as WebhookPreset;
  }
  throw new WebhookValidationError(
    `Unsupported webhook preset: ${input}`,
    'preset',
  );
}

function presetAuthScheme(preset: WebhookPreset): 'Token' | 'Bearer' | null {
  if (preset === 'linkding' || preset === 'readwise') return 'Token';
  if (preset === 'karakeep' || preset === 'wallabag') return 'Bearer';
  return null;
}

export function normalizeStoredAuthPrefixForPreset(
  value: string,
  preset: WebhookPreset,
): string {
  const scheme = presetAuthScheme(preset);
  if (!scheme) return value;
  const match = value.trim().match(/^(?:Bearer|Token)\s+(.+)$/i);
  if (!match) return value;
  const tokenPart = match[1]?.trim() ?? '';
  return tokenPart ? `${scheme} ${tokenPart}` : value;
}

function normalizeAuthHeaderInput(
  input: unknown,
  preset: WebhookPreset,
): string | null {
  if (input === null) return null;
  if (typeof input !== 'string') {
    throw new WebhookValidationError(
      'Authorization header must have a text value or null.',
      'headers',
    );
  }
  if (/[\r\n\0]/.test(input)) {
    throw new WebhookValidationError(
      'Header "Authorization" contains invalid control characters.',
      'headers',
    );
  }
  const trimmed = input.trim();
  if (!trimmed) return null;

  const scheme = presetAuthScheme(preset);
  if (scheme) {
    const bearerOrToken = trimmed.match(/^(?:Bearer|Token)\s+(.+)$/i);
    if (bearerOrToken) {
      return `${scheme} ${bearerOrToken[1]!.trim()}`;
    }
    if (!/^\S+\s+\S/.test(trimmed)) {
      return `${scheme} ${trimmed}`;
    }
    return trimmed;
  }

  if (/^\S+\s+\S/.test(trimmed)) {
    const stdScheme = trimmed.match(/^(Bearer|Token|Basic)\s+(.+)$/i);
    if (stdScheme) {
      const rawScheme = stdScheme[1]!.toLowerCase();
      const canonical =
        rawScheme === 'bearer'
          ? 'Bearer'
          : rawScheme === 'token'
            ? 'Token'
            : 'Basic';
      return `${canonical} ${stdScheme[2]!.trim()}`;
    }
    return trimmed;
  }
  return `Bearer ${trimmed}`;
}

function normalizeCustomHeadersPatch(
  input: unknown,
): Record<string, string | null> | null {
  if (input === null) return null;
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new WebhookValidationError(
      'Custom headers must be a JSON object mapping header names to string values or null.',
      'headers',
    );
  }
  for (const rawName of Object.keys(input as Record<string, unknown>)) {
    if (rawName.trim().toLowerCase() === 'authorization') {
      throw new WebhookValidationError(
        'Use authHeader to update or clear the Authorization header.',
        'headers',
      );
    }
  }
  return normalizeWebhookHeaderPatch(input);
}

function mergeGranularWebhookHeaders(
  existingStored: string | null | undefined,
  params: {
    authHeader?: unknown;
    customHeaders?: unknown;
    preset: WebhookPreset;
    replaceHeaders?: boolean;
  },
): string | null {
  const hasAuthPatch = params.authHeader !== undefined;
  const hasCustomPatch = params.customHeaders !== undefined;
  const normalizedAuth = hasAuthPatch
    ? normalizeAuthHeaderInput(params.authHeader, params.preset)
    : undefined;
  const normalizedCustom = hasCustomPatch
    ? normalizeCustomHeadersPatch(params.customHeaders)
    : undefined;

  const existingUnreadable = isHeadersUnreadable(existingStored);
  if (existingUnreadable && params.replaceHeaders !== true) {
    const customClearsOrReplacesAll =
      hasCustomPatch &&
      (normalizedCustom === null ||
        (Object.keys(normalizedCustom!).length > 0 &&
          Object.values(normalizedCustom!).every((val) => val !== null)));
    if (!hasAuthPatch || !customClearsOrReplacesAll) {
      throw new WebhookValidationError(
        'Webhook headers are unreadable. Clear or replace both Authorization and custom headers.',
        'headers',
      );
    }
  }

  const baseHeaders = existingUnreadable
    ? {}
    : (revealHeaders(existingStored) ?? {});
  const merged: Record<string, string> = { ...baseHeaders };

  if (hasAuthPatch) {
    for (const key of Object.keys(merged)) {
      if (key.toLowerCase() === 'authorization') {
        delete merged[key];
      }
    }
    if (normalizedAuth !== null && normalizedAuth !== undefined) {
      merged.Authorization = normalizedAuth;
    }
  }

  if (hasCustomPatch) {
    if (normalizedCustom === null) {
      for (const key of Object.keys(merged)) {
        if (key.toLowerCase() !== 'authorization') {
          delete merged[key];
        }
      }
    } else if (normalizedCustom !== undefined) {
      for (const [name, nextValue] of Object.entries(normalizedCustom)) {
        const lower = name.toLowerCase();
        for (const existingKey of Object.keys(merged)) {
          if (existingKey.toLowerCase() === lower) {
            delete merged[existingKey];
          }
        }
        if (nextValue !== null) {
          merged[name] = nextValue;
        }
      }
    }
  }

  if (Object.keys(merged).length > 20) {
    throw new WebhookValidationError(
      'At most 20 custom headers are supported per webhook.',
      'headers',
    );
  }

  return protectHeaders(merged);
}

export function isWebhookEventList(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((event) => WEBHOOK_EVENTS.some((allowed) => allowed === event))
  );
}

export function parseWebhookEvents(value: string): string[] {
  try {
    const events: unknown = JSON.parse(value);
    return isWebhookEventList(events) ? events : [];
  } catch {
    return [];
  }
}

export type WebhookEventType = (typeof WEBHOOK_EVENTS)[number] | 'webhook.test';

export type WebhookEvent = {
  type: WebhookEventType;
  timestamp: number;
  payload: any;
  idempotencyKey?: string;
};

export type WebhookTestResult = {
  ok: boolean;
  status: number | null;
  durationMs: number;
  error: string | null;
};

export type WebhookDeliveryStatus =
  'queued' | 'processing' | 'retrying' | 'delivered' | 'failed';

export type WebhookDeliverySummary = {
  id: string;
  webhook_id: string;
  event_type: string;
  status: WebhookDeliveryStatus;
  attempts: number;
  max_attempts: number;
  response_status: number | null;
  duration_ms: number | null;
  error_message: string;
  next_retry_at: number | null;
  created_at: number;
  updated_at: number;
  completed_at: number | null;
  article_title: string | null;
  article_url: string | null;
};

type RawWebhookDeliveryRow = {
  id: string;
  webhook_id: string;
  job_id: string | null;
  event_type: string;
  payload: string;
  status: string;
  attempts: number;
  max_attempts: number;
  response_status: number | null;
  duration_ms: number | null;
  error_message: string | null;
  next_retry_at: number | null;
  completed_at: number | null;
  created_at: number;
  updated_at: number;
};

type WebhookDeliveryPreviewRow = {
  id: string;
  webhook_id: string;
  event_type: string;
  payload?: string;
  article_title?: string | null;
  article_url?: string | null;
  status: string;
  attempts: number;
  max_attempts: number;
  response_status: number | null;
  duration_ms: number | null;
  error_message: string | null;
  next_retry_at: number | null;
  completed_at: number | null;
  created_at: number;
  updated_at: number;
};

const DELIVERY_SUMMARY_SELECT_COLUMNS = `
  d.id,
  d.webhook_id,
  d.event_type,
  d.status,
  d.attempts,
  d.max_attempts,
  d.response_status,
  d.duration_ms,
  d.error_message,
  d.next_retry_at,
  d.completed_at,
  d.created_at,
  d.updated_at,
  CASE WHEN json_valid(d.payload) = 1 AND json_type(d.payload, '$.payload.article.title') = 'text'
       THEN json_extract(d.payload, '$.payload.article.title')
       ELSE NULL END AS article_title,
  CASE WHEN json_valid(d.payload) = 1 AND json_type(d.payload, '$.payload.article.url') = 'text'
       THEN json_extract(d.payload, '$.payload.article.url')
       ELSE NULL END AS article_url
`;

type WebhookUrlRow = { id: string; url: string };

function stripHtmlPlainText(value: unknown): string {
  if (typeof value !== 'string' || !value) return '';
  return value
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function buildWebhookRequestBody(
  presetInput: unknown,
  payloadEvent: WebhookEvent,
): string {
  let preset: WebhookPreset;
  try {
    preset = normalizeWebhookPreset(presetInput);
  } catch {
    preset = 'json';
  }

  if (preset === 'json') {
    return JSON.stringify(payloadEvent);
  }

  const article =
    payloadEvent.payload &&
    typeof payloadEvent.payload === 'object' &&
    payloadEvent.payload.article &&
    typeof payloadEvent.payload.article === 'object'
      ? (payloadEvent.payload.article as Record<string, unknown>)
      : null;

  const url =
    typeof article?.url === 'string' && article.url.trim()
      ? article.url.trim()
      : 'https://example.com/feed-me-maybe-webhook-test';
  const title =
    typeof article?.title === 'string' && article.title.trim()
      ? article.title.trim()
      : 'Feed Me Maybe Webhook Test';
  const summary = stripHtmlPlainText(article?.summary || article?.content);
  const content =
    typeof article?.content === 'string' && article.content.trim()
      ? article.content
      : '';
  const author =
    typeof article?.author === 'string' && article.author.trim()
      ? article.author.trim()
      : '';

  if (preset === 'linkding') {
    return JSON.stringify({
      url,
      title,
      description: summary,
      notes: '',
      is_archived: false,
      unread: true,
      shared: false,
      tag_names: [],
    });
  }

  if (preset === 'karakeep') {
    return JSON.stringify({
      type: 'link',
      url,
      title,
    });
  }

  if (preset === 'wallabag') {
    return JSON.stringify({
      url,
      title,
      ...(content ? { content } : {}),
    });
  }

  // readwise (Readwise Reader API v3)
  return JSON.stringify({
    url,
    title,
    ...(author ? { author } : {}),
    ...(summary ? { summary } : {}),
    ...(content ? { html: content } : {}),
    saved_using: 'Feed Me Maybe',
  });
}

function deriveWebhookDeliveryId(
  webhookId: string,
  idempotencyKey: string,
): string {
  const bytes = Buffer.from(
    crypto
      .createHash('sha256')
      .update(`webhook-delivery:v1:${webhookId}:${idempotencyKey}`)
      .digest()
      .subarray(0, 16),
  );
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function getUnambiguousLegacyWebhookTargets(
  webhookId: string,
  webhookUrls: Array<string | null | undefined>,
): string[] {
  try {
    const db = getDb();
    const hooks = db
      .prepare('SELECT id, url FROM webhooks')
      .all() as WebhookUrlRow[];
    const targets = new Set<string>();

    for (const url of webhookUrls) {
      if (typeof url !== 'string' || !url.trim()) continue;
      const target = logSafeWebhookTarget(url);
      if (target === 'invalid-webhook-url') continue;

      const owners = hooks.filter(
        (hook) => logSafeWebhookTarget(hook.url) === target,
      );
      if (owners.length === 1 && owners[0].id === webhookId) {
        targets.add(target);
      }
    }

    return [...targets];
  } catch {
    // A failed ownership check must preserve unattributed diagnostics.
    return [];
  }
}

function isRecoveredCredentialErrorMessage(
  message: string | null | undefined,
  secretUnreadable: boolean,
  headersUnreadable: boolean,
): boolean {
  if (!message) return false;
  return (
    (!secretUnreadable && message === UNREADABLE_SECRET_ERROR) ||
    (!headersUnreadable && message === UNREADABLE_HEADERS_ERROR)
  );
}

function hasWebhookDiagnosticRows(db: ReturnType<typeof getDb>): boolean {
  return Boolean(
    db
      .prepare(
        `SELECT 1 FROM app_error_logs
         WHERE source IN ('webhooks', 'webhook.dispatch')
         LIMIT 1`,
      )
      .get(),
  );
}

function clearLegacyWebhookDiagnosticsOnRecovery(
  webhookId: string,
  webhookUrls: Array<string | null | undefined> = [],
): void {
  try {
    const db = getDb();
    if (!hasWebhookDiagnosticRows(db)) return;

    const legacyTargets = [
      ...new Set(getUnambiguousLegacyWebhookTargets(webhookId, webhookUrls)),
    ];
    const hasLegacyWebhookError = Boolean(
      db
        .prepare(
          `SELECT 1 FROM app_error_logs
           WHERE source IN ('webhooks', 'webhook.dispatch')
             AND json_valid(details) = 1
             AND json_extract(details, '$.webhookId') = ?
             AND COALESCE(json_extract(details, '$.deliveryId'), '') = ''
           LIMIT 1`,
        )
        .get(webhookId),
    );
    let hasLegacyTargetError = false;
    if (!hasLegacyWebhookError && legacyTargets.length > 0) {
      const checkTargetStmt = db.prepare(
        `SELECT 1 FROM app_error_logs
         WHERE source IN ('webhooks', 'webhook.dispatch')
           AND json_valid(details) = 1
           AND COALESCE(json_extract(details, '$.webhookId'), '') = ''
           AND json_extract(details, '$.target') = ?
         LIMIT 1`,
      );
      for (const target of legacyTargets) {
        if (checkTargetStmt.get(target)) {
          hasLegacyTargetError = true;
          break;
        }
      }
    }
    if (!hasLegacyWebhookError && !hasLegacyTargetError) return;

    db.transaction(() => {
      if (hasLegacyWebhookError) {
        db.prepare(
          `DELETE FROM app_error_logs
           WHERE source IN ('webhooks', 'webhook.dispatch')
             AND json_valid(details) = 1
             AND json_extract(details, '$.webhookId') = ?
             AND COALESCE(json_extract(details, '$.deliveryId'), '') = ''`,
        ).run(webhookId);
      }

      if (legacyTargets.length > 0) {
        const deleteLegacyTarget = db.prepare(
          `DELETE FROM app_error_logs
           WHERE source IN ('webhooks', 'webhook.dispatch')
             AND json_valid(details) = 1
             AND COALESCE(json_extract(details, '$.webhookId'), '') = ''
             AND json_extract(details, '$.target') = ?`,
        );
        for (const target of legacyTargets) {
          deleteLegacyTarget.run(target);
        }
      }
    }).immediate();
  } catch {
    // Best-effort cleanup
  }
}

function clearWebhookErrors(
  webhookId: string,
  legacyTargets: string[] = [],
): void {
  try {
    const db = getDb();
    if (!hasWebhookDiagnosticRows(db)) return;
    db.transaction(() => {
      db.prepare(
        `DELETE FROM app_error_logs
         WHERE source IN ('webhooks', 'webhook.dispatch')
           AND json_valid(details) = 1
           AND json_extract(details, '$.webhookId') = ?`,
      ).run(webhookId);

      const deleteLegacyTarget = db.prepare(
        `DELETE FROM app_error_logs
         WHERE source IN ('webhooks', 'webhook.dispatch')
           AND json_valid(details) = 1
           AND COALESCE(json_extract(details, '$.webhookId'), '') = ''
           AND json_extract(details, '$.target') = ?`,
      );
      for (const target of new Set(legacyTargets)) {
        deleteLegacyTarget.run(target);
      }
    }).immediate();
  } catch {
    // Best-effort cleanup
  }
}

function toDeliverySummary(
  row: WebhookDeliveryPreviewRow,
): WebhookDeliverySummary {
  let articleTitle: string | null = null;
  let articleUrl: string | null = null;
  if ('article_title' in row || 'article_url' in row) {
    if (typeof row.article_title === 'string' && row.article_title.trim()) {
      articleTitle = row.article_title.trim();
    }
    if (typeof row.article_url === 'string' && row.article_url.trim()) {
      articleUrl = row.article_url.trim();
    }
  } else if (typeof row.payload === 'string') {
    try {
      const parsed = JSON.parse(row.payload || '{}') as {
        payload?: { article?: { title?: unknown; url?: unknown } };
      };
      const article = parsed?.payload?.article;
      if (typeof article?.title === 'string' && article.title.trim()) {
        articleTitle = article.title.trim();
      }
      if (typeof article?.url === 'string' && article.url.trim()) {
        articleUrl = article.url.trim();
      }
    } catch {
      // Ignore malformed payload preview fields
    }
  }

  const status: WebhookDeliveryStatus =
    row.status === 'processing' ||
    row.status === 'retrying' ||
    row.status === 'delivered' ||
    row.status === 'failed'
      ? row.status
      : 'queued';

  return {
    id: row.id,
    webhook_id: row.webhook_id,
    event_type: row.event_type,
    status,
    attempts: Number(row.attempts || 0),
    max_attempts: Number(row.max_attempts || 0),
    response_status:
      row.response_status == null ? null : Number(row.response_status),
    duration_ms: row.duration_ms == null ? null : Number(row.duration_ms),
    error_message: row.error_message || '',
    next_retry_at: row.next_retry_at == null ? null : Number(row.next_retry_at),
    created_at: Number(row.created_at),
    updated_at: Number(row.updated_at),
    completed_at: row.completed_at == null ? null : Number(row.completed_at),
    article_title: articleTitle,
    article_url: articleUrl,
  };
}

function readMaxWebhookDeliveryUpdatedAt(
  db: ReturnType<typeof getDb>,
  webhookId: string,
): number {
  const row = db
    .prepare(
      'SELECT MAX(updated_at) AS max_updated_at FROM webhook_deliveries WHERE webhook_id = ?',
    )
    .get(webhookId) as { max_updated_at?: number | null } | undefined;
  return typeof row?.max_updated_at === 'number' &&
    Number.isFinite(row.max_updated_at)
    ? row.max_updated_at
    : 0;
}

function readWebhookUpdatedAt(
  db: ReturnType<typeof getDb>,
  webhookId: string,
): number {
  const row = db
    .prepare('SELECT updated_at FROM webhooks WHERE id = ?')
    .get(webhookId) as { updated_at?: number | null } | undefined;
  return typeof row?.updated_at === 'number' && Number.isFinite(row.updated_at)
    ? row.updated_at
    : 0;
}

function nextWebhookActivityTimestamp(
  db: ReturnType<typeof getDb>,
  webhookId: string,
  floor = Date.now(),
): number {
  return Math.max(
    floor,
    readWebhookUpdatedAt(db, webhookId),
    readMaxWebhookDeliveryUpdatedAt(db, webhookId) + 1,
  );
}

export type EnqueueWebhookEventResult = {
  queued: number;
  failed: number;
  deliveryIds: string[];
  errors: string[];
};

export type DispatchWebhookEventResult = EnqueueWebhookEventResult & {
  delivered?: number;
  retrying?: number;
  lastStatus?: number | null;
  retryErrors?: string[];
};

export type SettledWebhookEventResult = EnqueueWebhookEventResult & {
  delivered: number;
  retrying: number;
  lastStatus: number | null;
  retryErrors: string[];
};

export function enqueueWebhookEventsBatch(
  events: readonly WebhookEvent[],
): EnqueueWebhookEventResult {
  if (events.length === 0) {
    return {
      queued: 0,
      failed: 0,
      deliveryIds: [],
      errors: [],
    };
  }

  const db = getDb();
  const now = Date.now();
  const preparedEvents = events.map((event) => {
    const idempotencyKey =
      typeof event.idempotencyKey === 'string' && event.idempotencyKey.trim()
        ? event.idempotencyKey.trim()
        : null;
    const payloadEvent: WebhookEvent = {
      type: event.type,
      timestamp: event.timestamp || now,
      payload: event.payload,
    };
    return {
      idempotencyKey,
      payloadEvent,
      serializedPayload: JSON.stringify(payloadEvent),
    };
  });

  const outcome = db
    .transaction(() => {
      const hooks = db
        .prepare(
          'SELECT id, url, events, secret, headers, updated_at FROM webhooks WHERE enabled = 1',
        )
        .all() as Array<{
        id: string;
        url: string;
        events: string;
        secret: string | null;
        headers: string | null;
        updated_at: number | null;
      }>;

      const deliveryIds: string[] = [];
      const blockedFailures: Array<{
        webhookId: string;
        deliveryId: string;
        url: string;
        eventType: WebhookEventType;
        errorMessage: string;
      }> = [];
      if (hooks.length === 0) {
        return { queued: 0, deliveryIds, blockedFailures };
      }

      const parsedHooks = hooks.map((hook) => ({
        ...hook,
        eventSet: new Set(parseWebhookEvents(hook.events)),
      }));
      const unreadableByHookId = new Map<string, string | null>();
      const maxUpdatedAtByHookId = new Map<string, number>();

      const candidatePlans: Array<{
        itemIndex: number;
        hookIndex: number;
        deliveryId: string;
        hasIdempotencyKey: boolean;
      }> = [];
      const deterministicIdsToCheck = new Set<string>();
      for (let itemIndex = 0; itemIndex < preparedEvents.length; itemIndex++) {
        const item = preparedEvents[itemIndex];
        for (let hookIndex = 0; hookIndex < parsedHooks.length; hookIndex++) {
          const hook = parsedHooks[hookIndex];
          if (!hook.eventSet.has(item.payloadEvent.type)) {
            continue;
          }
          const deliveryId = item.idempotencyKey
            ? deriveWebhookDeliveryId(hook.id, item.idempotencyKey)
            : crypto.randomUUID();
          if (item.idempotencyKey) {
            deterministicIdsToCheck.add(deliveryId);
          }
          candidatePlans.push({
            itemIndex,
            hookIndex,
            deliveryId,
            hasIdempotencyKey: item.idempotencyKey !== null,
          });
        }
      }

      const existingDeliveryKeys = new Set<string>();
      if (deterministicIdsToCheck.size > 0) {
        const checkIds = [...deterministicIdsToCheck];
        for (
          let offset = 0;
          offset < checkIds.length;
          offset += DELIVERY_ID_CHUNK_SIZE
        ) {
          const chunk = checkIds.slice(offset, offset + DELIVERY_ID_CHUNK_SIZE);
          const placeholders = chunk.map(() => '?').join(', ');
          const rows = db
            .prepare(
              `SELECT id, webhook_id FROM webhook_deliveries WHERE id IN (${placeholders})`,
            )
            .all(...chunk) as Array<{ id: string; webhook_id: string }>;
          for (const row of rows) {
            existingDeliveryKeys.add(`${row.webhook_id}\0${row.id}`);
          }
        }
      }

      const queuedDeliveries: Array<{
        deliveryId: string;
        webhookId: string;
        preassignedJobId: string;
        eventType: WebhookEventType;
        serializedPayload: string;
        activityAt: number;
      }> = [];
      const failedDeliveries: Array<{
        deliveryId: string;
        webhookId: string;
        eventType: WebhookEventType;
        serializedPayload: string;
        errorMessage: string;
        activityAt: number;
      }> = [];

      for (const plan of candidatePlans) {
        const item = preparedEvents[plan.itemIndex];
        const hook = parsedHooks[plan.hookIndex];
        const dedupKey = `${hook.id}\0${plan.deliveryId}`;
        if (plan.hasIdempotencyKey && existingDeliveryKeys.has(dedupKey)) {
          deliveryIds.push(plan.deliveryId);
          continue;
        }
        if (plan.hasIdempotencyKey) {
          existingDeliveryKeys.add(dedupKey);
        }

        let prevMaxUpdatedAt = maxUpdatedAtByHookId.get(hook.id);
        if (prevMaxUpdatedAt === undefined) {
          prevMaxUpdatedAt = readMaxWebhookDeliveryUpdatedAt(db, hook.id);
        }
        const hookUpdatedAt =
          typeof hook.updated_at === 'number' &&
          Number.isFinite(hook.updated_at)
            ? hook.updated_at
            : 0;
        const activityAt = Math.max(now, hookUpdatedAt, prevMaxUpdatedAt + 1);
        maxUpdatedAtByHookId.set(hook.id, activityAt);

        let unreadableError = unreadableByHookId.get(hook.id);
        if (unreadableError === undefined) {
          unreadableError = getUnreadableCredentialError(hook);
          unreadableByHookId.set(hook.id, unreadableError);
        }

        if (unreadableError) {
          failedDeliveries.push({
            deliveryId: plan.deliveryId,
            webhookId: hook.id,
            eventType: item.payloadEvent.type,
            serializedPayload: item.serializedPayload,
            errorMessage: unreadableError,
            activityAt,
          });
          blockedFailures.push({
            webhookId: hook.id,
            deliveryId: plan.deliveryId,
            url: hook.url,
            eventType: item.payloadEvent.type,
            errorMessage: unreadableError,
          });
          deliveryIds.push(plan.deliveryId);
          continue;
        }

        queuedDeliveries.push({
          deliveryId: plan.deliveryId,
          webhookId: hook.id,
          preassignedJobId: crypto.randomUUID(),
          eventType: item.payloadEvent.type,
          serializedPayload: item.serializedPayload,
          activityAt,
        });
        deliveryIds.push(plan.deliveryId);
      }

      const resolvedJobIds = enqueueWebhookDeliveriesBatch(
        queuedDeliveries.map((row) => ({
          deliveryId: row.deliveryId,
          webhookId: row.webhookId,
          id: row.preassignedJobId,
        })),
        {
          now,
          maxAttempts: DEFAULT_WEBHOOK_DELIVER_MAX_ATTEMPTS,
        },
        db,
      );

      const insertChunkSize = 250;
      const queuedRowSql = "(?, ?, ?, ?, ?, 'queued', 0, ?, '', ?, ?)";
      let fullQueuedStmt: ReturnType<typeof db.prepare<unknown[]>> | null =
        null;
      for (
        let offset = 0;
        offset < queuedDeliveries.length;
        offset += insertChunkSize
      ) {
        const chunk = queuedDeliveries.slice(offset, offset + insertChunkSize);
        const params: Array<string | number> = [];
        for (let i = 0; i < chunk.length; i++) {
          const row = chunk[i];
          params.push(
            row.deliveryId,
            row.webhookId,
            resolvedJobIds[offset + i],
            row.eventType,
            row.serializedPayload,
            DEFAULT_WEBHOOK_DELIVER_MAX_ATTEMPTS,
            now,
            row.activityAt,
          );
        }
        if (chunk.length === insertChunkSize) {
          if (!fullQueuedStmt) {
            const fullValuesSql = Array.from(
              { length: insertChunkSize },
              () => queuedRowSql,
            ).join(', ');
            fullQueuedStmt = db.prepare<unknown[]>(
              `INSERT INTO webhook_deliveries (
                id, webhook_id, job_id, event_type, payload, status,
                attempts, max_attempts, error_message, created_at, updated_at
              ) VALUES ${fullValuesSql}`,
            );
          }
          fullQueuedStmt.run(...params);
        } else {
          const valuesSql = chunk.map(() => queuedRowSql).join(', ');
          db.prepare(
            `INSERT INTO webhook_deliveries (
              id, webhook_id, job_id, event_type, payload, status,
              attempts, max_attempts, error_message, created_at, updated_at
            ) VALUES ${valuesSql}`,
          ).run(...params);
        }
      }

      const failedRowSql =
        "(?, ?, NULL, ?, ?, 'failed', 0, ?, NULL, 0, ?, NULL, ?, ?, ?)";
      let fullFailedStmt: ReturnType<typeof db.prepare<unknown[]>> | null =
        null;
      for (
        let offset = 0;
        offset < failedDeliveries.length;
        offset += insertChunkSize
      ) {
        const chunk = failedDeliveries.slice(offset, offset + insertChunkSize);
        const params: Array<string | number> = [];
        for (const row of chunk) {
          params.push(
            row.deliveryId,
            row.webhookId,
            row.eventType,
            row.serializedPayload,
            DEFAULT_WEBHOOK_DELIVER_MAX_ATTEMPTS,
            row.errorMessage,
            row.activityAt,
            now,
            row.activityAt,
          );
        }
        if (chunk.length === insertChunkSize) {
          if (!fullFailedStmt) {
            const fullValuesSql = Array.from(
              { length: insertChunkSize },
              () => failedRowSql,
            ).join(', ');
            fullFailedStmt = db.prepare<unknown[]>(
              `INSERT INTO webhook_deliveries (
                id, webhook_id, job_id, event_type, payload, status,
                attempts, max_attempts, response_status, duration_ms,
                error_message, next_retry_at, completed_at, created_at, updated_at
              ) VALUES ${fullValuesSql}`,
            );
          }
          fullFailedStmt.run(...params);
        } else {
          const valuesSql = chunk.map(() => failedRowSql).join(', ');
          db.prepare(
            `INSERT INTO webhook_deliveries (
              id, webhook_id, job_id, event_type, payload, status,
              attempts, max_attempts, response_status, duration_ms,
              error_message, next_retry_at, completed_at, created_at, updated_at
            ) VALUES ${valuesSql}`,
          ).run(...params);
        }
      }

      return { queued: queuedDeliveries.length, deliveryIds, blockedFailures };
    })
    .immediate();

  if (outcome.blockedFailures.length > 0) {
    db.transaction(() => {
      for (const blocked of outcome.blockedFailures) {
        recordWebhookDiagnosticFailure({
          webhookId: blocked.webhookId,
          deliveryId: blocked.deliveryId,
          url: blocked.url,
          event: blocked.eventType,
          error: new WebhookDeliveryError(blocked.errorMessage, {
            permanent: true,
            durationMs: 0,
          }),
        });
      }
    })();
  }

  if (outcome.queued > 0) {
    wakePoller();
  }

  return {
    queued: outcome.queued,
    failed: outcome.blockedFailures.length,
    deliveryIds: outcome.deliveryIds,
    errors: outcome.blockedFailures.map((item) => item.errorMessage),
  };
}

export function enqueueWebhookEvent(
  event: WebhookEvent,
): EnqueueWebhookEventResult {
  return enqueueWebhookEventsBatch([event]);
}

function summarizeSettledDeliveries(
  db: ReturnType<typeof getDb>,
  queuedResult: EnqueueWebhookEventResult,
): SettledWebhookEventResult {
  if (queuedResult.deliveryIds.length === 0) {
    return {
      ...queuedResult,
      delivered: 0,
      retrying: 0,
      lastStatus: null,
      retryErrors: [],
    };
  }

  const rowById = new Map<
    string,
    {
      id: string;
      status: string;
      response_status: number | null;
      error_message: string | null;
    }
  >();
  const uniqueIds = [...new Set(queuedResult.deliveryIds)];
  for (
    let offset = 0;
    offset < uniqueIds.length;
    offset += DELIVERY_ID_CHUNK_SIZE
  ) {
    const chunk = uniqueIds.slice(offset, offset + DELIVERY_ID_CHUNK_SIZE);
    const placeholders = chunk.map(() => '?').join(', ');
    const rows = db
      .prepare(
        `SELECT id, status, response_status, error_message
         FROM webhook_deliveries
         WHERE id IN (${placeholders})`,
      )
      .all(...chunk) as Array<{
      id: string;
      status: string;
      response_status: number | null;
      error_message: string | null;
    }>;
    for (const row of rows) {
      rowById.set(row.id, row);
    }
  }

  let delivered = 0;
  let retrying = 0;
  let failed = 0;
  let failureOrRetryStatus: number | null = null;
  let deliveredStatus: number | null = null;
  const errors: string[] = [];
  const retryErrors: string[] = [];

  for (const id of queuedResult.deliveryIds) {
    const row = rowById.get(id);
    if (!row) continue;
    const statusCode =
      typeof row.response_status === 'number' ? row.response_status : null;
    const errText = (row.error_message || '').trim();
    if (row.status === 'delivered') {
      delivered += 1;
      if (deliveredStatus === null && statusCode !== null) {
        deliveredStatus = statusCode;
      }
    } else if (row.status === 'failed') {
      failed += 1;
      if (failureOrRetryStatus === null && statusCode !== null) {
        failureOrRetryStatus = statusCode;
      }
      errors.push(
        errText ||
          (statusCode !== null
            ? `HTTP ${statusCode}`
            : 'Webhook delivery failed'),
      );
    } else {
      retrying += 1;
      if (failureOrRetryStatus === null && statusCode !== null) {
        failureOrRetryStatus = statusCode;
      }
      if (errText) {
        retryErrors.push(errText);
      } else if (statusCode !== null) {
        retryErrors.push(`HTTP ${statusCode}`);
      }
    }
  }

  return {
    queued: queuedResult.queued,
    delivered,
    retrying,
    failed,
    deliveryIds: queuedResult.deliveryIds,
    lastStatus: failureOrRetryStatus ?? deliveredStatus,
    errors: errors.length > 0 ? errors : queuedResult.errors,
    retryErrors,
  };
}

export async function dispatchWebhookEventsBatch(
  events: readonly WebhookEvent[],
): Promise<DispatchWebhookEventResult> {
  const db = getDb();
  const queuedResult = enqueueWebhookEventsBatch(events);
  if (queuedResult.queued === 0) {
    return summarizeSettledDeliveries(db, queuedResult);
  }

  await runDueJobs({
    maxJobs: Math.max(16, queuedResult.queued),
    types: [WEBHOOK_DELIVER_JOB_TYPE],
  });

  if (queuedResult.deliveryIds.length > 0) {
    const now = Date.now();
    const uniqueIds = [...new Set(queuedResult.deliveryIds)];
    const dueUnclaimedJobs: Array<string | null> = [];
    for (
      let offset = 0;
      offset < uniqueIds.length;
      offset += DELIVERY_ID_CHUNK_SIZE
    ) {
      const chunk = uniqueIds.slice(offset, offset + DELIVERY_ID_CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(', ');
      const chunkJobs = db
        .prepare(
          `SELECT d.job_id
           FROM webhook_deliveries d
           JOIN jobs j ON j.id = d.job_id
           WHERE d.id IN (${placeholders})
             AND d.status = 'queued'
             AND j.status = 'queued'
             AND COALESCE(j.scheduled_at, 0) <= ?`,
        )
        .pluck()
        .all(...chunk, now) as Array<string | null>;
      dueUnclaimedJobs.push(...chunkJobs);
    }
    for (const jobId of dueUnclaimedJobs) {
      if (jobId) {
        await runWebhookJobAttempt(jobId);
      }
    }
  }

  return summarizeSettledDeliveries(db, queuedResult);
}

export async function dispatchWebhookEvent(
  event: WebhookEvent,
): Promise<DispatchWebhookEventResult> {
  return dispatchWebhookEventsBatch([event]);
}

export async function dispatchManualArticleSave(
  articleId: string,
): Promise<SettledWebhookEventResult> {
  const db = getDb();
  const payload = buildArticleWebhookPayload(articleId, db);
  if (!payload) {
    throw new Error('Article not found');
  }

  const res = await dispatchWebhookEvent({
    type: 'article.manual_save',
    timestamp: Date.now(),
    payload,
  });
  return {
    queued: res.queued,
    delivered: res.delivered ?? 0,
    retrying: res.retrying ?? 0,
    failed: res.failed,
    deliveryIds: res.deliveryIds,
    lastStatus: res.lastStatus ?? null,
    errors: res.errors,
    retryErrors: res.retryErrors ?? [],
  };
}

async function sendWebhook(
  hook: any,
  event: WebhookEvent,
  deliveryId: string,
): Promise<{ status: number; durationMs: number }> {
  const startedAt = Date.now();
  const secret = revealSecretEnvelope(hook.secret);
  if (hook.secret && !secret) {
    throw new WebhookDeliveryError(UNREADABLE_SECRET_ERROR, {
      permanent: true,
      durationMs: Math.max(0, Date.now() - startedAt),
    });
  }

  const customHeaders = revealHeaders(hook.headers);
  if (hook.headers && customHeaders === null) {
    throw new WebhookDeliveryError(UNREADABLE_HEADERS_ERROR, {
      permanent: true,
      durationMs: Math.max(0, Date.now() - startedAt),
    });
  }

  let safeUrl: string;
  try {
    safeUrl = (await validatePublicUrlWithDns(hook.url)).href;
  } catch (err) {
    const durationMs = Math.max(0, Date.now() - startedAt);
    const permanent =
      !(err instanceof SafeFetchError) || isPermanentSafeFetchError(err);
    throw new WebhookDeliveryError(
      err instanceof Error ? err.message : 'Invalid webhook destination URL',
      { permanent, durationMs },
    );
  }

  const payloadEvent: WebhookEvent = {
    type: event.type,
    timestamp: event.timestamp || startedAt,
    payload: event.payload,
  };

  const body = buildWebhookRequestBody(hook.preset, payloadEvent);
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'User-Agent': 'feed-me-maybe-webhook/1.0',
    ...(customHeaders || {}),
    'X-Feed-Me-Maybe-Event': payloadEvent.type,
    'X-Feed-Me-Maybe-Delivery': deliveryId,
    'X-Feed-Me-Maybe-Timestamp': String(payloadEvent.timestamp),
  };

  if (secret) {
    const signature = crypto
      .createHmac('sha256', secret)
      .update(body)
      .digest('hex');
    headers['X-Feed-Me-Maybe-Signature'] = `sha256=${signature}`;
  }

  let response: Response;
  try {
    ({ response } = await fetchSafe(
      safeUrl,
      {
        method: 'POST',
        headers,
        body,
        signal: AbortSignal.timeout(10_000),
      },
      { maxRedirects: 0 },
    ));
  } catch (err) {
    const durationMs = Math.max(0, Date.now() - startedAt);
    const permanent = isPermanentSafeFetchError(err);
    throw new WebhookDeliveryError(
      err instanceof Error ? err.message : 'Webhook request failed',
      { permanent, durationMs },
    );
  }

  await response.body?.cancel();
  const durationMs = Math.max(0, Date.now() - startedAt);
  if (!response.ok) {
    const status = response.status;
    const isRetryable = status === 429 || status >= 500;
    const retryAt = isRetryable
      ? retryAtFromHeader(response.headers.get('retry-after'), Date.now())
      : undefined;
    throw new WebhookDeliveryError(
      `HTTP ${status}: ${response.statusText || 'Request failed'}`,
      {
        permanent: !isRetryable,
        status,
        durationMs,
        retryAt,
      },
    );
  }
  return { status: response.status, durationMs };
}

export async function executeWebhookDeliveryJob(
  deliveryId: string,
  job: Pick<JobRecord, 'id' | 'attempts' | 'maxAttempts' | 'payload'> & {
    startedAt?: number | null;
    leaseToken?: symbol;
  },
  now = Date.now(),
): Promise<Record<string, unknown>> {
  const db = getDb();
  if (!isActiveJobAttempt(job, db)) {
    return { deliveryId, skipped: true, reason: 'attempt_superseded' };
  }

  const delivery = db
    .prepare('SELECT * FROM webhook_deliveries WHERE id = ?')
    .get(deliveryId) as RawWebhookDeliveryRow | undefined;
  if (!delivery) {
    return { deliveryId, skipped: true, reason: 'delivery_missing' };
  }
  if (
    (delivery.job_id !== null && delivery.job_id !== job.id) ||
    (delivery.status !== 'queued' &&
      delivery.status !== 'retrying' &&
      delivery.status !== 'processing')
  ) {
    return { deliveryId, skipped: true, reason: 'attempt_superseded' };
  }

  const hook = db
    .prepare('SELECT * FROM webhooks WHERE id = ?')
    .get(delivery.webhook_id) as any;
  if (!hook) {
    return { deliveryId, skipped: true, reason: 'webhook_deleted' };
  }

  const isReplay =
    Boolean(job.payload && typeof job.payload === 'object') &&
    (job.payload as Record<string, unknown>).replay === true;
  const allowDisabledAttempt = isReplay && job.attempts === 1;

  const claimOutcome = db
    .transaction((): 'claimed' | 'disabled' | 'superseded' => {
      if (!isActiveJobAttempt(job, db)) {
        return 'superseded';
      }
      if (!hook.enabled && !allowDisabledAttempt) {
        const disabledUpdate = db
          .prepare(
            `UPDATE webhook_deliveries
             SET status = CASE
                   WHEN status = 'processing' THEN (
                     CASE WHEN MAX(0, attempts - 1) > 0 THEN 'retrying' ELSE 'queued' END
                   )
                   ELSE status
                 END,
                 attempts = CASE
                   WHEN status = 'processing' THEN MAX(0, attempts - 1)
                   ELSE attempts
                 END,
                 job_id = NULL,
                 next_retry_at = NULL,
                 completed_at = NULL,
                 updated_at = MAX(updated_at, ?)
             WHERE id = ?
               AND (job_id IS NULL OR job_id = ?)
               AND (
                 status IN ('queued', 'retrying')
                 OR (status = 'processing' AND attempts <= ?)
               )`,
          )
          .run(now, deliveryId, job.id, job.attempts);
        return disabledUpdate.changes === 1 ? 'disabled' : 'superseded';
      }

      const claimUpdate = db
        .prepare(
          `UPDATE webhook_deliveries
           SET status = 'processing', attempts = ?, job_id = ?,
               updated_at = MAX(updated_at, ?)
           WHERE id = ?
             AND (job_id IS NULL OR job_id = ?)
             AND (
               status IN ('queued', 'retrying')
               OR (status = 'processing' AND attempts <= ?)
             )`,
        )
        .run(job.attempts, job.id, now, deliveryId, job.id, job.attempts);
      return claimUpdate.changes === 1 ? 'claimed' : 'superseded';
    })
    .immediate();

  if (claimOutcome === 'disabled') {
    return { deliveryId, skipped: true, reason: 'webhook_disabled' };
  }
  if (claimOutcome !== 'claimed') {
    return { deliveryId, skipped: true, reason: 'attempt_superseded' };
  }

  let parsedEvent: WebhookEvent;
  try {
    parsedEvent = JSON.parse(delivery.payload) as WebhookEvent;
  } catch {
    throw new WebhookDeliveryError('Stored webhook payload is invalid JSON', {
      permanent: true,
    });
  }

  try {
    const outcome = await sendWebhook(hook, parsedEvent, delivery.id);
    const completedAt = Math.max(now, Date.now());
    const settled = db
      .transaction((): boolean => {
        if (isActiveJobAttempt(job, db)) {
          const deliveredUpdate = db
            .prepare(
              `UPDATE webhook_deliveries
               SET status = 'delivered', attempts = ?, response_status = ?,
                   duration_ms = ?, error_message = '', next_retry_at = NULL,
                   completed_at = MAX(updated_at, ?),
                   updated_at = MAX(updated_at, ?)
               WHERE id = ?
                 AND job_id = ?
                 AND status = 'processing'
                 AND attempts = ?`,
            )
            .run(
              job.attempts,
              outcome.status,
              outcome.durationMs,
              completedAt,
              completedAt,
              deliveryId,
              job.id,
              job.attempts,
            );
          return deliveredUpdate.changes === 1;
        }

        const jobRow = db
          .prepare('SELECT result FROM jobs WHERE id = ?')
          .get(job.id) as { result: string | null } | undefined;
        let disabledMidFlight = false;
        if (jobRow?.result) {
          try {
            const parsed = JSON.parse(jobRow.result) as Record<string, unknown>;
            disabledMidFlight = parsed?.supersededBy === 'webhook_disabled';
          } catch {
            disabledMidFlight = false;
          }
        }
        if (!disabledMidFlight) {
          return false;
        }
        const deliveredPausedUpdate = db
          .prepare(
            `UPDATE webhook_deliveries
             SET status = 'delivered', attempts = MAX(attempts, ?),
                 response_status = ?, duration_ms = ?, error_message = '',
                 next_retry_at = NULL,
                 completed_at = MAX(updated_at, ?),
                 updated_at = MAX(updated_at, ?)
             WHERE id = ?
               AND job_id IS NULL
               AND status IN ('queued', 'retrying')`,
          )
          .run(
            job.attempts,
            outcome.status,
            outcome.durationMs,
            completedAt,
            completedAt,
            deliveryId,
          );
        return deliveredPausedUpdate.changes === 1;
      })
      .immediate();
    if (!settled) {
      return { deliveryId, skipped: true, reason: 'attempt_superseded' };
    }
    clearLegacyWebhookDiagnosticsOnRecovery(hook.id, [hook.url]);
    return {
      deliveryId,
      webhookId: hook.id,
      status: outcome.status,
      durationMs: outcome.durationMs,
      delivered: true,
    };
  } catch (err) {
    const stillOwned =
      isActiveJobAttempt(job, db) &&
      Boolean(
        db
          .prepare(
            `SELECT 1 FROM webhook_deliveries
             WHERE id = ?
               AND job_id = ?
               AND status = 'processing'
               AND attempts = ?
             LIMIT 1`,
          )
          .get(deliveryId, job.id, job.attempts),
      );
    if (stillOwned) {
      recordWebhookDiagnosticFailure({
        webhookId: hook.id,
        deliveryId,
        url: hook.url,
        event: parsedEvent.type,
        error: err,
        attempt: job.attempts,
      });
    }
    throw err;
  }
}

export type ReplayWebhookDeliveryOptions = {
  confirm?: boolean;
  requireConfirmForDelivered?: boolean;
};

export async function replayWebhookDelivery(
  webhookId: string,
  deliveryId: string,
  options: ReplayWebhookDeliveryOptions = {},
): Promise<WebhookDeliverySummary> {
  const db = getDb();
  const hook = db
    .prepare(
      'SELECT id, url, secret, headers, enabled FROM webhooks WHERE id = ?',
    )
    .get(webhookId) as
    | {
        id: string;
        url: string;
        secret: string | null;
        headers: string | null;
        enabled: number;
      }
    | undefined;
  if (!hook) {
    throw new WebhookNotFoundError(webhookId);
  }

  const existing = db
    .prepare('SELECT * FROM webhook_deliveries WHERE id = ? AND webhook_id = ?')
    .get(deliveryId, webhookId) as RawWebhookDeliveryRow | undefined;
  if (!existing) {
    throw new WebhookDeliveryNotFoundError(deliveryId);
  }
  if (existing.event_type === 'webhook.test') {
    throw new WebhookValidationError(
      'Synthetic test deliveries cannot be replayed. Use Test instead.',
      'events',
    );
  }
  if (!hook.enabled && options.confirm !== true) {
    throw new WebhookDisabledError(webhookId);
  }
  if (
    options.requireConfirmForDelivered === true &&
    existing.status === 'delivered' &&
    options.confirm !== true
  ) {
    throw new WebhookReplayConfirmationRequiredError(
      'Delivery already succeeded. Confirm replay to send a duplicate event.',
      'already_delivered',
    );
  }

  const replayMaxAttempts =
    Number(existing.max_attempts) > 0
      ? Number(existing.max_attempts)
      : DEFAULT_WEBHOOK_DELIVER_MAX_ATTEMPTS;

  const now = Date.now();
  const activityAt = nextWebhookActivityTimestamp(db, webhookId, now);
  const unreadableError = getUnreadableCredentialError(hook);
  if (unreadableError) {
    db.transaction(() => {
      supersedeWebhookDeliveryJobs(
        { deliveryId },
        { supersededBy: 'unreadable_credentials', now },
      );
      db.prepare(
        `UPDATE webhook_deliveries
         SET status = 'failed', attempts = 0, job_id = NULL,
             response_status = NULL, duration_ms = 0, error_message = ?,
             next_retry_at = NULL, completed_at = ?, updated_at = ?
         WHERE id = ?`,
      ).run(unreadableError, activityAt, activityAt, deliveryId);
    }).immediate();

    recordWebhookDiagnosticFailure({
      webhookId: hook.id,
      deliveryId,
      url: hook.url,
      event: existing.event_type,
      error: new WebhookDeliveryError(unreadableError, {
        permanent: true,
        durationMs: 0,
      }),
    });

    const failedRow = db
      .prepare('SELECT * FROM webhook_deliveries WHERE id = ?')
      .get(deliveryId) as RawWebhookDeliveryRow | undefined;
    if (!failedRow) {
      throw new WebhookDeliveryNotFoundError(deliveryId);
    }
    return toDeliverySummary(failedRow);
  }

  const replayJobId = db
    .transaction(() => {
      const job = enqueueWebhookReplayJob(deliveryId, webhookId, {
        now,
        maxAttempts: replayMaxAttempts,
        scheduledAt: now,
        allowDisabled: !hook.enabled && options.confirm === true,
      });
      db.prepare(
        `UPDATE webhook_deliveries
         SET status = 'queued', attempts = 0, max_attempts = ?,
             job_id = ?, response_status = NULL, duration_ms = NULL,
             error_message = '', next_retry_at = NULL, completed_at = NULL,
             updated_at = ?
         WHERE id = ?`,
      ).run(replayMaxAttempts, job.id, activityAt, deliveryId);
      return job.id;
    })
    .immediate();

  const disposition = await runWebhookJobAttempt(replayJobId);
  if (disposition === 'retried') {
    wakePoller();
  }

  const updated = db
    .prepare('SELECT * FROM webhook_deliveries WHERE id = ?')
    .get(deliveryId) as RawWebhookDeliveryRow | undefined;
  if (!updated) {
    throw new WebhookDeliveryNotFoundError(deliveryId);
  }
  return toDeliverySummary(updated);
}

export type RetryFailedWebhookDeliveriesResult = {
  ok: boolean;
  retried: number;
  delivered: number;
  retrying: number;
  failed: number;
  error: string | null;
};

export async function retryFailedWebhookDeliveries(
  webhookId: string,
): Promise<RetryFailedWebhookDeliveriesResult> {
  const db = getDb();
  const hook = db
    .prepare(
      'SELECT id, url, secret, headers, enabled FROM webhooks WHERE id = ?',
    )
    .get(webhookId) as
    | {
        id: string;
        url: string;
        secret: string | null;
        headers: string | null;
        enabled: number;
      }
    | undefined;
  if (!hook) {
    throw new WebhookNotFoundError(webhookId);
  }

  const failedRows = db
    .prepare(
      `SELECT id, event_type
       FROM webhook_deliveries
       WHERE webhook_id = ?
         AND event_type != 'webhook.test'
         AND status = 'failed'
       ORDER BY created_at ASC, rowid ASC`,
    )
    .all(webhookId) as Array<{ id: string; event_type: string }>;

  if (!hook.enabled) {
    return {
      ok: false,
      retried: 0,
      delivered: 0,
      retrying: 0,
      failed: failedRows.length,
      error:
        'Webhook is disabled. Enable it before retrying failed deliveries.',
    };
  }

  const unreadableError = getUnreadableCredentialError(hook);
  if (unreadableError) {
    return {
      ok: false,
      retried: 0,
      delivered: 0,
      retrying: 0,
      failed: failedRows.length,
      error: unreadableError,
    };
  }

  if (failedRows.length === 0) {
    return {
      ok: true,
      retried: 0,
      delivered: 0,
      retrying: 0,
      failed: 0,
      error: null,
    };
  }

  const now = Date.now();
  const jobIds = db
    .transaction((): string[] => {
      let activityAt = nextWebhookActivityTimestamp(db, webhookId, now);
      const ids: string[] = [];
      const updateDelivery = db.prepare(
        `UPDATE webhook_deliveries
         SET status = 'queued', attempts = 0, max_attempts = ?,
             job_id = ?, response_status = NULL, duration_ms = NULL,
             error_message = '', next_retry_at = NULL, completed_at = NULL,
             updated_at = ?
         WHERE id = ?`,
      );
      for (const row of failedRows) {
        const job = enqueueWebhookReplayJob(row.id, webhookId, {
          now,
          maxAttempts: DEFAULT_WEBHOOK_DELIVER_MAX_ATTEMPTS,
          scheduledAt: now,
        });
        updateDelivery.run(
          DEFAULT_WEBHOOK_DELIVER_MAX_ATTEMPTS,
          job.id,
          activityAt,
          row.id,
        );
        activityAt += 1;
        ids.push(job.id);
      }
      return ids;
    })
    .immediate();

  await runDueJobs({
    maxJobs: Math.max(16, jobIds.length),
    types: [WEBHOOK_DELIVER_JOB_TYPE],
  });

  const selectQueuedJob = db.prepare(
    "SELECT status FROM jobs WHERE id = ? AND status = 'queued'",
  );
  for (const jobId of jobIds) {
    if (selectQueuedJob.get(jobId)) {
      await runWebhookJobAttempt(jobId);
    }
  }

  const deliveryIds = failedRows.map((row) => row.id);
  const placeholders = deliveryIds.map(() => '?').join(', ');
  const settledRows = db
    .prepare(
      `SELECT status, error_message
       FROM webhook_deliveries
       WHERE id IN (${placeholders})`,
    )
    .all(...deliveryIds) as Array<{
    status: string;
    error_message: string | null;
  }>;

  let delivered = 0;
  let retrying = 0;
  let failed = 0;
  let firstError: string | null = null;
  for (const row of settledRows) {
    if (row.status === 'delivered') {
      delivered += 1;
    } else if (row.status === 'failed') {
      failed += 1;
      if (!firstError && row.error_message) {
        firstError = row.error_message;
      }
    } else {
      retrying += 1;
      if (!firstError && row.error_message) {
        firstError = row.error_message;
      }
    }
  }

  if (retrying > 0) {
    wakePoller();
  }

  return {
    ok: failed === 0,
    retried: failedRows.length,
    delivered,
    retrying,
    failed,
    error: firstError,
  };
}

function parseJobRetryAt(rawResult: string | null | undefined): number | null {
  if (!rawResult) return null;
  try {
    const parsed = JSON.parse(rawResult) as Record<string, unknown>;
    const retryAt = parsed?.retryAt;
    return typeof retryAt === 'number' &&
      Number.isFinite(retryAt) &&
      retryAt > 0
      ? retryAt
      : null;
  } catch {
    return null;
  }
}

export type ReconcileWebhookDeliveriesOptions = {
  webhookId?: string;
  now?: number;
  immediateRetry?: boolean;
  hostChanged?: boolean;
};

export type ReconcileWebhookDeliveriesResult = {
  requeued: number;
  rescheduled: number;
  dueCount: number;
};

export function reconcileWebhookDeliveries(
  options: ReconcileWebhookDeliveriesOptions = {},
): ReconcileWebhookDeliveriesResult {
  const db = getDb();
  const now = options.now ?? Date.now();
  const immediateRetry = options.immediateRetry === true;
  const hostChanged = options.hostChanged === true;

  const outcome = db
    .transaction((): ReconcileWebhookDeliveriesResult => {
      const hooks = (
        options.webhookId
          ? db
              .prepare(
                `SELECT id, url, secret, headers, enabled
                 FROM webhooks
                 WHERE id = ? AND enabled = 1`,
              )
              .all(options.webhookId)
          : db
              .prepare(
                `SELECT id, url, secret, headers, enabled
                 FROM webhooks
                 WHERE enabled = 1`,
              )
              .all()
      ) as Array<{
        id: string;
        url: string;
        secret: string | null;
        headers: string | null;
        enabled: number;
      }>;

      if (hooks.length === 0) {
        return { requeued: 0, rescheduled: 0, dueCount: 0 };
      }

      const selectActiveQueuedJobs = db.prepare(
        `SELECT id, scheduled_at, result,
                CASE WHEN json_valid(payload) = 1
                     THEN json_extract(payload, '$.deliveryId')
                     ELSE NULL END AS delivery_id
         FROM jobs
         WHERE type = ?
           AND status IN ('queued', 'processing')
           AND status = 'queued'
           AND CASE WHEN json_valid(payload) = 1
                    THEN json_extract(payload, '$.webhookId') END = ?`,
      );
      const updateQueuedJobSchedule = db.prepare(
        `UPDATE jobs
         SET scheduled_at = ?,
             error_message = '',
             result = ?
         WHERE id = ? AND status = 'queued'`,
      );
      const updateDeliveryNextRetry = db.prepare(
        `UPDATE webhook_deliveries
         SET next_retry_at = ?,
             updated_at = MAX(updated_at, ?)
         WHERE id = ?`,
      );
      const selectRecoverableDeliveries = db.prepare(
        `SELECT d.*
         FROM webhook_deliveries d
         LEFT JOIN jobs j ON j.id = d.job_id
         WHERE d.webhook_id = ?
           AND d.event_type != 'webhook.test'
           AND (
             (
               d.status IN ('queued', 'retrying', 'processing')
               AND (
                 d.job_id IS NULL
                 OR j.id IS NULL
                 OR j.status NOT IN ('queued', 'processing')
               )
             )
             OR (
               d.status = 'failed'
               AND d.error_message IN (?, ?, 'Webhook disabled')
             )
           )
           AND NOT EXISTS (
             SELECT 1 FROM jobs active_j
             WHERE active_j.type = ?
               AND active_j.status IN ('queued', 'processing')
               AND CASE WHEN json_valid(active_j.payload) = 1
                        THEN json_extract(active_j.payload, '$.deliveryId') END = d.id
           )
         ORDER BY d.created_at ASC, d.rowid ASC`,
      );
      const selectLatestJobResult = db.prepare(
        `SELECT result
         FROM jobs
         WHERE type = ?
           AND json_valid(payload) = 1
           AND json_extract(payload, '$.deliveryId') = ?
         ORDER BY COALESCE(completed_at, created_at) DESC, rowid DESC
         LIMIT 1`,
      );
      const seedRequeuedJobState = db.prepare(
        `UPDATE jobs
         SET attempts = ?,
             result = ?
         WHERE id = ?`,
      );
      const updateRequeuedDelivery = db.prepare(
        `UPDATE webhook_deliveries
         SET status = ?,
             attempts = ?,
             max_attempts = ?,
             job_id = ?,
             error_message = ?,
             next_retry_at = ?,
             completed_at = NULL,
             updated_at = MAX(updated_at, ?)
         WHERE id = ?`,
      );

      let requeued = 0;
      let rescheduled = 0;
      let dueCount = 0;
      const clearUnreadableCredentialLogs = hasWebhookDiagnosticRows(db)
        ? db.prepare(
            `DELETE FROM app_error_logs
             WHERE source IN ('webhooks', 'webhook.dispatch')
               AND message IN (?, ?)
               AND json_valid(details) = 1
               AND json_extract(details, '$.webhookId') = ?`,
          )
        : null;

      for (const hook of hooks) {
        if (getUnreadableCredentialError(hook)) {
          continue;
        }
        clearUnreadableCredentialLogs?.run(
          UNREADABLE_SECRET_ERROR,
          UNREADABLE_HEADERS_ERROR,
          hook.id,
        );

        if (immediateRetry) {
          const queuedJobs = selectActiveQueuedJobs.all(
            WEBHOOK_DELIVER_JOB_TYPE,
            hook.id,
          ) as Array<{
            id: string;
            scheduled_at: number | null;
            result: string | null;
            delivery_id: string | null;
          }>;

          for (const queuedJob of queuedJobs) {
            const retryAt = parseJobRetryAt(queuedJob.result);
            const nextScheduledAt =
              !hostChanged && retryAt !== null && retryAt > now ? retryAt : now;
            let nextResultObj: Record<string, unknown> = {};
            if (queuedJob.result) {
              try {
                const parsed = JSON.parse(queuedJob.result) as unknown;
                if (
                  parsed &&
                  typeof parsed === 'object' &&
                  !Array.isArray(parsed)
                ) {
                  nextResultObj = { ...(parsed as Record<string, unknown>) };
                }
              } catch {
                nextResultObj = {};
              }
            }
            if (hostChanged) {
              delete nextResultObj.retryAt;
            }
            const changed = updateQueuedJobSchedule.run(
              nextScheduledAt,
              JSON.stringify(nextResultObj),
              queuedJob.id,
            ).changes;
            if (changed > 0) {
              rescheduled += 1;
              if (nextScheduledAt <= now) {
                dueCount += 1;
              }
              if (queuedJob.delivery_id) {
                updateDeliveryNextRetry.run(
                  nextScheduledAt > now ? nextScheduledAt : now,
                  now,
                  queuedJob.delivery_id,
                );
              }
            }
          }
        }

        const recoverableRows = selectRecoverableDeliveries.all(
          hook.id,
          UNREADABLE_SECRET_ERROR,
          UNREADABLE_HEADERS_ERROR,
          WEBHOOK_DELIVER_JOB_TYPE,
        ) as RawWebhookDeliveryRow[];

        let activityAt = nextWebhookActivityTimestamp(db, hook.id, now);
        for (const row of recoverableRows) {
          const lastJob = selectLatestJobResult.get(
            WEBHOOK_DELIVER_JOB_TYPE,
            row.id,
          ) as { result: string | null } | undefined;
          const retryAt = parseJobRetryAt(lastJob?.result);
          const scheduledAt =
            !hostChanged && retryAt !== null && retryAt > now ? retryAt : now;

          const wasFailed = row.status === 'failed';
          const priorAttempts = wasFailed
            ? 0
            : row.status === 'processing'
              ? Math.max(0, Number(row.attempts || 0) - 1)
              : Math.max(0, Number(row.attempts || 0));
          const maxAttempts = wasFailed
            ? DEFAULT_WEBHOOK_DELIVER_MAX_ATTEMPTS
            : Math.max(
                Number(row.max_attempts || 0),
                DEFAULT_WEBHOOK_DELIVER_MAX_ATTEMPTS,
                priorAttempts + 1,
              );
          const nextStatus = priorAttempts > 0 ? 'retrying' : 'queued';
          const nextErrorMessage = wasFailed ? '' : row.error_message || '';

          const job = enqueueWebhookDelivery(row.id, hook.id, {
            now,
            maxAttempts,
            scheduledAt,
          });
          if (priorAttempts > 0 || (retryAt !== null && scheduledAt > now)) {
            seedRequeuedJobState.run(
              priorAttempts,
              JSON.stringify(
                retryAt !== null && scheduledAt > now
                  ? { retryAt: scheduledAt }
                  : {},
              ),
              job.id,
            );
          }

          updateRequeuedDelivery.run(
            nextStatus,
            priorAttempts,
            maxAttempts,
            job.id,
            nextErrorMessage,
            scheduledAt > now ? scheduledAt : null,
            activityAt,
            row.id,
          );
          activityAt += 1;
          requeued += 1;
          if (scheduledAt <= now) {
            dueCount += 1;
          }
        }
      }

      return { requeued, rescheduled, dueCount };
    })
    .immediate();

  if (outcome.requeued > 0 || outcome.rescheduled > 0) {
    wakePoller();
  }

  return outcome;
}

export async function testWebhook(id: string): Promise<WebhookTestResult> {
  const db = getDb();
  const hook = db.prepare('SELECT * FROM webhooks WHERE id = ?').get(id) as any;
  if (!hook) {
    throw new WebhookNotFoundError(id);
  }

  const startedAt = Date.now();
  const activityAt = nextWebhookActivityTimestamp(db, hook.id, startedAt);
  const deliveryId = crypto.randomUUID();
  const event: WebhookEvent = {
    type: 'webhook.test',
    timestamp: startedAt,
    payload: {
      test: true,
      webhook: {
        id: hook.id,
        name: hook.name,
      },
    },
  };

  const unreadableError = getUnreadableCredentialError(hook);
  if (unreadableError) {
    db.prepare(
      `INSERT INTO webhook_deliveries (
        id, webhook_id, job_id, event_type, payload, status,
        attempts, max_attempts, response_status, duration_ms,
        error_message, next_retry_at, completed_at, created_at, updated_at
      ) VALUES (?, ?, NULL, 'webhook.test', ?, 'failed', 0, 1, NULL, 0, ?, NULL, ?, ?, ?)`,
    ).run(
      deliveryId,
      hook.id,
      JSON.stringify(event),
      unreadableError,
      activityAt,
      startedAt,
      activityAt,
    );
    recordWebhookDiagnosticFailure({
      webhookId: hook.id,
      deliveryId,
      url: hook.url,
      event: 'webhook.test',
      error: new WebhookDeliveryError(unreadableError, {
        permanent: true,
        durationMs: 0,
      }),
    });
    return {
      ok: false,
      status: null,
      durationMs: 0,
      error: unreadableError,
    };
  }

  try {
    const { status, durationMs } = await sendWebhook(hook, event, deliveryId);
    const completedAt = Math.max(activityAt, Date.now());
    db.prepare(
      `INSERT INTO webhook_deliveries (
        id, webhook_id, job_id, event_type, payload, status,
        attempts, max_attempts, response_status, duration_ms,
        error_message, next_retry_at, completed_at, created_at, updated_at
      ) VALUES (?, ?, NULL, 'webhook.test', ?, 'delivered', 1, 1, ?, ?, '', NULL, ?, ?, ?)`,
    ).run(
      deliveryId,
      hook.id,
      JSON.stringify(event),
      status,
      durationMs,
      completedAt,
      startedAt,
      completedAt,
    );
    clearLegacyWebhookDiagnosticsOnRecovery(hook.id, [hook.url]);
    return {
      ok: true,
      status,
      durationMs,
      error: null,
    };
  } catch (err: any) {
    const wallCompletedAt = Date.now();
    const completedAt = Math.max(activityAt, wallCompletedAt);
    const durationMs = Math.max(0, wallCompletedAt - startedAt);
    const status = typeof err?.status === 'number' ? err.status : null;
    const errorMessage =
      err instanceof Error ? err.message : 'Webhook test failed';

    db.prepare(
      `INSERT INTO webhook_deliveries (
        id, webhook_id, job_id, event_type, payload, status,
        attempts, max_attempts, response_status, duration_ms,
        error_message, next_retry_at, completed_at, created_at, updated_at
      ) VALUES (?, ?, NULL, 'webhook.test', ?, 'failed', 1, 1, ?, ?, ?, NULL, ?, ?, ?)`,
    ).run(
      deliveryId,
      hook.id,
      JSON.stringify(event),
      status,
      durationMs,
      errorMessage,
      completedAt,
      startedAt,
      completedAt,
    );
    recordWebhookDiagnosticFailure({
      webhookId: hook.id,
      deliveryId,
      url: hook.url,
      event: 'webhook.test',
      error: err,
    });
    return {
      ok: false,
      status,
      durationMs,
      error: errorMessage,
    };
  }
}

export type PublicWebhookFailure = {
  message: string;
  failedAt: number;
  event?: string;
  status?: 'retrying' | 'failed';
  attempts?: number | null;
  maxAttempts?: number | null;
  responseStatus?: number | null;
  nextRetryAt?: number | null;
};

export type PublicWebhookRow = {
  id: string;
  name: string;
  url: string;
  preset: string;
  events: string;
  enabled: number;
  created_at: number;
  updated_at: number;
  has_secret: number;
  secret_unreadable: boolean;
  has_headers: number;
  headers_unreadable: boolean;
  header_count: number;
  has_auth_header: boolean;
  custom_header_names: string[];
  deliveries: WebhookDeliverySummary[];
  failed_deliveries_count: number;
  retryable_failed_count: number;
  paused_deliveries_count: number;
  last_error: string | null;
  last_error_at: number | null;
  last_failure: PublicWebhookFailure | null;
};

export function getWebhooks(db = getDb()): PublicWebhookRow[] {
  const hooks = db
    .prepare(
      `SELECT id, name, url, preset, events, secret, headers, enabled, created_at, updated_at
       FROM webhooks ORDER BY created_at DESC`,
    )
    .all() as Array<{
    id: string;
    name: string;
    url: string;
    preset: string | null;
    events: string;
    secret: string | null;
    headers: string | null;
    enabled: number;
    created_at: number;
    updated_at: number;
  }>;

  if (hooks.length === 0) {
    return [];
  }

  const deliveriesByHookId = new Map<string, WebhookDeliverySummary[]>();
  const latestActivityByHookId = new Map<
    string,
    WebhookDeliverySummary | null
  >();
  const latestFailedEventByHookId = new Map<
    string,
    WebhookDeliverySummary | null
  >();
  const failedCountByHookId = new Map<string, number>();
  const retryableFailedCountByHookId = new Map<string, number>();
  const pausedCountByHookId = new Map<string, number>();

  const isRealSqliteDb =
    typeof (db as { transaction?: unknown }).transaction === 'function';

  if (isRealSqliteDb) {
    const recentRows = db
      .prepare(
        `SELECT ${DELIVERY_SUMMARY_SELECT_COLUMNS}
         FROM webhooks w
         JOIN webhook_deliveries d
           ON d.rowid IN (
             SELECT recent.rowid
             FROM webhook_deliveries recent
             WHERE recent.webhook_id = w.id
             ORDER BY recent.created_at DESC, recent.rowid DESC
             LIMIT ?
           )
         ORDER BY d.webhook_id ASC, d.created_at DESC, d.rowid DESC`,
      )
      .all(RECENT_DELIVERIES_PER_WEBHOOK) as WebhookDeliveryPreviewRow[];
    for (const row of recentRows) {
      let list = deliveriesByHookId.get(row.webhook_id);
      if (!list) {
        list = [];
        deliveriesByHookId.set(row.webhook_id, list);
      }
      list.push(toDeliverySummary(row));
    }

    const latestActivityRows = db
      .prepare(
        `SELECT ${DELIVERY_SUMMARY_SELECT_COLUMNS}
         FROM webhooks w
         JOIN webhook_deliveries d
           ON d.rowid = (
             SELECT act.rowid
             FROM webhook_deliveries act
             WHERE act.webhook_id = w.id
               AND act.updated_at = NULLIF(
                 MAX(
                   COALESCE((SELECT MAX(r.updated_at) FROM webhook_deliveries r WHERE r.webhook_id = w.id AND r.status = 'delivered'), ${MIN_ACTIVITY_SENTINEL}),
                   COALESCE((SELECT MAX(r.updated_at) FROM webhook_deliveries r WHERE r.webhook_id = w.id AND r.status = 'retrying'), ${MIN_ACTIVITY_SENTINEL}),
                   COALESCE((SELECT MAX(r.updated_at) FROM webhook_deliveries r WHERE r.webhook_id = w.id AND r.status = 'failed'), ${MIN_ACTIVITY_SENTINEL})
                 ),
                 ${MIN_ACTIVITY_SENTINEL}
               )
               AND act.status IN ('delivered', 'retrying', 'failed')
             ORDER BY act.created_at DESC, act.rowid DESC
             LIMIT 1
           )`,
      )
      .all() as WebhookDeliveryPreviewRow[];
    for (const row of latestActivityRows) {
      latestActivityByHookId.set(row.webhook_id, toDeliverySummary(row));
    }

    const latestFailedEventRows = db
      .prepare(
        `SELECT ${DELIVERY_SUMMARY_SELECT_COLUMNS}
         FROM webhooks w
         JOIN webhook_deliveries d
           ON d.rowid = (
             SELECT f.rowid
             FROM webhook_deliveries f
             WHERE f.webhook_id = w.id
               AND f.status = 'failed'
               AND f.event_type != 'webhook.test'
             ORDER BY f.updated_at DESC, f.created_at DESC, f.rowid DESC
             LIMIT 1
           )`,
      )
      .all() as WebhookDeliveryPreviewRow[];
    for (const row of latestFailedEventRows) {
      latestFailedEventByHookId.set(row.webhook_id, toDeliverySummary(row));
    }

    const countRows = db
      .prepare(
        `SELECT
           webhook_id,
           COALESCE(SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END), 0) AS retryable_failed_count,
           COALESCE(
             SUM(
               CASE
                 WHEN enabled = 1 AND status IN ('failed', 'retrying') THEN 1
                 WHEN enabled = 0 AND status = 'failed' THEN 1
                 ELSE 0
               END
             ),
             0
           ) AS failed_deliveries_count,
           COALESCE(SUM(is_paused), 0) AS paused_deliveries_count
         FROM (
           SELECT w.id AS webhook_id, 1 AS enabled, d.status, 0 AS is_paused
           FROM webhooks w
           JOIN webhook_deliveries d
             ON d.webhook_id = w.id
            AND d.status IN ('failed', 'retrying')
            AND d.event_type != 'webhook.test'
           WHERE w.enabled = 1
           UNION ALL
           SELECT
             w.id AS webhook_id,
             0 AS enabled,
             d.status,
             CASE
               WHEN d.status IN ('queued', 'retrying', 'processing')
                 AND (
                   d.job_id IS NULL
                   OR j.id IS NULL
                   OR j.status NOT IN ('queued', 'processing')
                 )
                 AND NOT EXISTS (
                   SELECT 1 FROM jobs active_j
                   WHERE active_j.type = ?
                     AND active_j.status IN ('queued', 'processing')
                     AND CASE WHEN json_valid(active_j.payload) = 1
                              THEN json_extract(active_j.payload, '$.deliveryId') END = d.id
                 )
               THEN 1
               ELSE 0
             END AS is_paused
           FROM webhooks w
           JOIN webhook_deliveries d
             ON d.webhook_id = w.id
            AND d.status IN ('failed', 'queued', 'retrying', 'processing')
            AND d.event_type != 'webhook.test'
           LEFT JOIN jobs j ON j.id = d.job_id
           WHERE w.enabled = 0
         )
         GROUP BY webhook_id`,
      )
      .all(WEBHOOK_DELIVER_JOB_TYPE) as Array<{
      webhook_id: string;
      retryable_failed_count: number | null;
      failed_deliveries_count: number | null;
      paused_deliveries_count: number | null;
    }>;
    for (const row of countRows) {
      retryableFailedCountByHookId.set(
        row.webhook_id,
        Number(row.retryable_failed_count ?? 0),
      );
      failedCountByHookId.set(
        row.webhook_id,
        Number(row.failed_deliveries_count ?? 0),
      );
      pausedCountByHookId.set(
        row.webhook_id,
        Number(row.paused_deliveries_count ?? 0),
      );
    }
  } else {
    const selectDeliveries = db.prepare(
      `SELECT * FROM webhook_deliveries
       WHERE webhook_id = ?
       ORDER BY created_at DESC, rowid DESC
       LIMIT ?`,
    );
    const selectLatestActivity = db.prepare(
      `SELECT * FROM webhook_deliveries
       WHERE webhook_id = ?
         AND status IN ('delivered', 'retrying', 'failed')
       ORDER BY updated_at DESC, created_at DESC, rowid DESC
       LIMIT 1`,
    );
    const selectLatestFailedEvent = db.prepare(
      `SELECT * FROM webhook_deliveries
       WHERE webhook_id = ?
         AND event_type != 'webhook.test'
         AND status = 'failed'
       ORDER BY updated_at DESC, created_at DESC, rowid DESC
       LIMIT 1`,
    );
    const countRetryableFailed = db.prepare(
      `SELECT COUNT(*) AS count FROM webhook_deliveries
       WHERE webhook_id = ?
         AND event_type != 'webhook.test'
         AND status = 'failed'`,
    );
    const countActiveFailed = db.prepare(
      `SELECT COUNT(*) AS count FROM webhook_deliveries
       WHERE webhook_id = ?
         AND event_type != 'webhook.test'
         AND status IN ('failed', 'retrying')`,
    );
    const countPaused = db.prepare(
      `SELECT COUNT(*) AS count
       FROM webhook_deliveries d
       LEFT JOIN jobs j ON j.id = d.job_id
       WHERE d.webhook_id = ?
         AND d.event_type != 'webhook.test'
         AND d.status IN ('queued', 'retrying', 'processing')
         AND (
           d.job_id IS NULL
           OR j.id IS NULL
           OR j.status NOT IN ('queued', 'processing')
         )
         AND NOT EXISTS (
           SELECT 1 FROM jobs active_j
           WHERE active_j.type = ?
             AND active_j.status IN ('queued', 'processing')
             AND CASE WHEN json_valid(active_j.payload) = 1
                      THEN json_extract(active_j.payload, '$.deliveryId') END = d.id
         )`,
    );

    for (const hook of hooks) {
      const rawRows = selectDeliveries.all(
        hook.id,
        RECENT_DELIVERIES_PER_WEBHOOK,
      ) as WebhookDeliveryPreviewRow[];
      deliveriesByHookId.set(hook.id, rawRows.map(toDeliverySummary));

      const latestRow = selectLatestActivity.get(hook.id) as
        WebhookDeliveryPreviewRow | undefined;
      if (latestRow) {
        latestActivityByHookId.set(hook.id, toDeliverySummary(latestRow));
      }

      const failedEventRow = selectLatestFailedEvent.get(hook.id) as
        WebhookDeliveryPreviewRow | undefined;
      if (failedEventRow) {
        latestFailedEventByHookId.set(
          hook.id,
          toDeliverySummary(failedEventRow),
        );
      }

      const retryableCount = Number(
        (countRetryableFailed.get(hook.id) as { count?: number } | undefined)
          ?.count ?? 0,
      );
      retryableFailedCountByHookId.set(hook.id, retryableCount);
      if (hook.enabled) {
        const failedCount = Number(
          (countActiveFailed.get(hook.id) as { count?: number } | undefined)
            ?.count ?? 0,
        );
        failedCountByHookId.set(hook.id, failedCount);
        pausedCountByHookId.set(hook.id, 0);
      } else {
        const pausedCount = Number(
          (
            countPaused.get(hook.id, WEBHOOK_DELIVER_JOB_TYPE) as
              { count?: number } | undefined
          )?.count ?? 0,
        );
        failedCountByHookId.set(hook.id, retryableCount);
        pausedCountByHookId.set(hook.id, pausedCount);
      }
    }
  }

  const errorRows = db
    .prepare(
      `SELECT message, details, created_at
       FROM app_error_logs
       WHERE source IN ('webhooks', 'webhook.dispatch')
       ORDER BY created_at DESC, rowid DESC`,
    )
    .all() as Array<{ message: string; details: string; created_at: number }>;

  type LoggedFailureEntry = {
    message: string;
    failedAt: number;
    event?: string;
    hasDeliveryId: boolean;
  };
  const latestErrorLogByHookId = new Map<string, LoggedFailureEntry>();
  const latestErrorLogByTarget = new Map<string, LoggedFailureEntry>();
  const webhookIdsByTarget = new Map<string, string[]>();

  for (const hook of hooks) {
    const target = logSafeWebhookTarget(hook.url);
    const owners = webhookIdsByTarget.get(target) ?? [];
    owners.push(hook.id);
    webhookIdsByTarget.set(target, owners);
  }

  for (const row of errorRows) {
    try {
      const parsed = JSON.parse(row.details || '{}') as {
        webhookId?: string;
        deliveryId?: string;
        target?: string;
        event?: string;
      };
      const entry: LoggedFailureEntry = {
        message: row.message,
        failedAt: row.created_at,
        hasDeliveryId:
          typeof parsed.deliveryId === 'string' && parsed.deliveryId.length > 0,
        ...(typeof parsed.event === 'string' ? { event: parsed.event } : {}),
      };
      const hasWebhookId =
        typeof parsed.webhookId === 'string' && parsed.webhookId.length > 0;
      if (hasWebhookId) {
        if (!latestErrorLogByHookId.has(parsed.webhookId!)) {
          latestErrorLogByHookId.set(parsed.webhookId!, entry);
        }
      } else if (
        typeof parsed.target === 'string' &&
        parsed.target &&
        !latestErrorLogByTarget.has(parsed.target)
      ) {
        latestErrorLogByTarget.set(parsed.target, entry);
      }
    } catch {
      // Ignore malformed JSON details
    }
  }

  return hooks.map(({ secret: rawSecret, headers: rawHeaders, ...hook }) => {
    const hasStoredSecret =
      typeof rawSecret === 'string' && rawSecret.length > 0;
    const revealedSecret = hasStoredSecret
      ? revealSecretEnvelope(rawSecret)
      : '';
    const secretUnreadable = hasStoredSecret && !revealedSecret;

    const hasStoredHeaders =
      typeof rawHeaders === 'string' && rawHeaders.length > 0;
    const revealedHeadersMap = hasStoredHeaders
      ? revealHeaders(rawHeaders)
      : {};
    const headersUnreadable = hasStoredHeaders && revealedHeadersMap === null;
    const readableHeaderNames =
      revealedHeadersMap !== null ? Object.keys(revealedHeadersMap) : [];
    const hasAuthHeader = readableHeaderNames.some(
      (key) => key.toLowerCase() === 'authorization',
    );
    const customHeaderNames = readableHeaderNames.filter(
      (key) => key.toLowerCase() !== 'authorization',
    );

    const deliveries = deliveriesByHookId.get(hook.id) || [];
    const latestDelivery = latestActivityByHookId.get(hook.id) || null;
    const latestFailedEventDelivery =
      latestFailedEventByHookId.get(hook.id) || null;
    const target = logSafeWebhookTarget(hook.url);
    const legacyFailure =
      webhookIdsByTarget.get(target)?.length === 1
        ? latestErrorLogByTarget.get(target)
        : undefined;
    const rawLoggedFailure =
      latestErrorLogByHookId.get(hook.id) || legacyFailure || null;
    const loggedFailure =
      rawLoggedFailure &&
      !isRecoveredCredentialErrorMessage(
        rawLoggedFailure.message,
        secretUnreadable,
        headersUnreadable,
      )
        ? rawLoggedFailure
        : null;
    const latestDeliveryHasRecoveredCredentialError = Boolean(
      latestDelivery &&
      isRecoveredCredentialErrorMessage(
        latestDelivery.error_message,
        secretUnreadable,
        headersUnreadable,
      ),
    );
    const latestFailedEventHasRecoveredCredentialError = Boolean(
      latestFailedEventDelivery &&
      isRecoveredCredentialErrorMessage(
        latestFailedEventDelivery.error_message,
        secretUnreadable,
        headersUnreadable,
      ),
    );

    let activeFailure: PublicWebhookFailure | null = null;
    if (latestDelivery) {
      if (
        loggedFailure &&
        !loggedFailure.hasDeliveryId &&
        loggedFailure.failedAt > latestDelivery.updated_at
      ) {
        activeFailure = {
          message: loggedFailure.message,
          failedAt: loggedFailure.failedAt,
          status: 'failed',
          ...(loggedFailure.event ? { event: loggedFailure.event } : {}),
        };
      } else if (
        latestDelivery.status === 'retrying' &&
        !latestDeliveryHasRecoveredCredentialError
      ) {
        activeFailure = {
          message: latestDelivery.error_message || 'Delivery retrying',
          failedAt: latestDelivery.updated_at,
          event: latestDelivery.event_type,
          status: 'retrying',
          attempts: latestDelivery.attempts,
          maxAttempts: latestDelivery.max_attempts,
          responseStatus: latestDelivery.response_status,
          nextRetryAt: latestDelivery.next_retry_at,
        };
      } else if (
        latestDelivery.status === 'failed' &&
        !latestDeliveryHasRecoveredCredentialError &&
        ((latestDelivery.event_type !== 'webhook.test' &&
          (loggedFailure ||
            hook.updated_at <= hook.created_at ||
            latestDelivery.updated_at >= hook.updated_at)) ||
          (latestDelivery.event_type === 'webhook.test' &&
            (loggedFailure || latestDelivery.updated_at > hook.updated_at)))
      ) {
        activeFailure = {
          message:
            latestDelivery.error_message ||
            loggedFailure?.message ||
            'Delivery failed',
          failedAt: latestDelivery.updated_at,
          event: latestDelivery.event_type,
          status: 'failed',
          attempts: latestDelivery.attempts,
          maxAttempts: latestDelivery.max_attempts,
          responseStatus: latestDelivery.response_status,
          nextRetryAt: null,
        };
      } else if (
        latestFailedEventDelivery &&
        !latestFailedEventHasRecoveredCredentialError &&
        (latestDelivery.event_type === 'webhook.test' ||
          latestDelivery.status === 'failed')
      ) {
        activeFailure = {
          message: latestFailedEventDelivery.error_message || 'Delivery failed',
          failedAt: latestFailedEventDelivery.updated_at,
          event: latestFailedEventDelivery.event_type,
          status: 'failed',
          attempts: latestFailedEventDelivery.attempts,
          maxAttempts: latestFailedEventDelivery.max_attempts,
          responseStatus: latestFailedEventDelivery.response_status,
          nextRetryAt: null,
        };
      }
    } else if (loggedFailure) {
      activeFailure = {
        message: loggedFailure.message,
        failedAt: loggedFailure.failedAt,
        status: 'failed',
        ...(loggedFailure.event ? { event: loggedFailure.event } : {}),
      };
    }

    const unreadableError = secretUnreadable
      ? UNREADABLE_SECRET_ERROR
      : headersUnreadable
        ? UNREADABLE_HEADERS_ERROR
        : null;
    const failure: PublicWebhookFailure | null = unreadableError
      ? {
          message: unreadableError,
          failedAt:
            activeFailure?.failedAt ??
            loggedFailure?.failedAt ??
            hook.updated_at,
          status: 'failed',
          ...((activeFailure?.event ?? loggedFailure?.event)
            ? { event: activeFailure?.event ?? loggedFailure?.event }
            : {}),
        }
      : activeFailure;

    const failedDeliveriesCount = failedCountByHookId.get(hook.id) ?? 0;
    const retryableFailedCount = retryableFailedCountByHookId.get(hook.id) ?? 0;
    const pausedDeliveriesCount = pausedCountByHookId.get(hook.id) ?? 0;

    return {
      ...hook,
      preset: hook.preset || 'json',
      has_secret: hasStoredSecret && Boolean(revealedSecret) ? 1 : 0,
      secret_unreadable: secretUnreadable,
      has_headers:
        hasStoredHeaders && !headersUnreadable && readableHeaderNames.length > 0
          ? 1
          : 0,
      headers_unreadable: headersUnreadable,
      header_count: readableHeaderNames.length,
      has_auth_header: hasAuthHeader,
      custom_header_names: customHeaderNames,
      deliveries,
      failed_deliveries_count: failedDeliveriesCount,
      retryable_failed_count: retryableFailedCount,
      paused_deliveries_count: pausedDeliveriesCount,
      last_error: unreadableError ?? activeFailure?.message ?? null,
      last_error_at: activeFailure?.failedAt ?? null,
      last_failure: failure,
    };
  });
}

export type CreateWebhookOptions = {
  preset?: string;
  headers?: unknown;
};

export async function createWebhook(
  name: string,
  url: string,
  events: string[],
  secret?: string,
  options: CreateWebhookOptions = {},
) {
  const db = getDb();
  const id = crypto.randomUUID();
  const now = Date.now();
  const preset = normalizeWebhookPreset(options.preset);
  const normalizedHeaders = normalizeWebhookHeaders(options.headers);
  const safeUrl = (await validatePublicUrlWithDns(url)).href;
  db.prepare(
    'INSERT INTO webhooks (id, name, url, preset, events, secret, headers, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)',
  ).run(
    id,
    name,
    safeUrl,
    preset,
    JSON.stringify(events),
    protectSecretEnvelope(secret, null),
    protectHeaders(normalizedHeaders),
    now,
    now,
  );
  return id;
}

export async function updateWebhook(
  id: string,
  updates: {
    name?: string;
    url?: string;
    preset?: string;
    events?: string[];
    secret?: string | null;
    headers?: unknown;
    authHeader?: string | null;
    customHeaders?: unknown;
    replaceHeaders?: boolean;
    enabled?: boolean;
  },
) {
  const db = getDb();
  const existing = db
    .prepare(
      'SELECT id, url, preset, secret, headers, enabled, created_at, updated_at FROM webhooks WHERE id = ?',
    )
    .get(id) as
    | {
        id: string;
        url: string;
        preset: string | null;
        secret: string | null;
        headers: string | null;
        created_at: number;
        updated_at: number;
        enabled: number;
      }
    | undefined;
  if (!existing) {
    throw new WebhookNotFoundError(id);
  }

  const sets: string[] = [];
  const params: any[] = [];
  let nextPreset = normalizeWebhookPreset(existing.preset ?? undefined);
  let nextSecret = existing.secret;
  let nextHeaders = existing.headers;
  let nextEnabled = Number(existing.enabled ? 1 : 0);
  let hasConfigUpdate = false;
  let urlChanged = false;
  let hostChanged = false;
  let presetChanged = false;
  let secretChanged = false;
  let headersChanged = false;
  let shouldWriteHeaders = false;

  if (updates.name !== undefined) {
    sets.push('name = ?');
    params.push(updates.name);
    hasConfigUpdate = true;
  }
  if (updates.url !== undefined) {
    const safeUrl = (await validatePublicUrlWithDns(updates.url)).href;
    urlChanged = safeUrl !== existing.url;
    hostChanged =
      urlChanged && safeWebhookHost(existing.url) !== safeWebhookHost(safeUrl);
    sets.push('url = ?');
    params.push(safeUrl);
    hasConfigUpdate = true;
  }
  if (updates.preset !== undefined) {
    const normalizedPreset = normalizeWebhookPreset(updates.preset);
    presetChanged = normalizedPreset !== nextPreset;
    nextPreset = normalizedPreset;
    sets.push('preset = ?');
    params.push(nextPreset);
    hasConfigUpdate = true;
  }
  if (updates.events !== undefined) {
    sets.push('events = ?');
    params.push(JSON.stringify(updates.events));
    hasConfigUpdate = true;
  }
  if (updates.secret === null) {
    secretChanged = existing.secret !== null;
    nextSecret = null;
    sets.push('secret = NULL');
    hasConfigUpdate = true;
  } else if (
    typeof updates.secret === 'string' &&
    updates.secret.trim().length > 0
  ) {
    nextSecret = protectSecretEnvelope(updates.secret.trim(), null);
    secretChanged = true;
    sets.push('secret = ?');
    params.push(nextSecret);
    hasConfigUpdate = true;
  }

  const hasGranularHeaders =
    updates.authHeader !== undefined || updates.customHeaders !== undefined;
  if (updates.headers !== undefined && hasGranularHeaders) {
    throw new WebhookValidationError(
      'Provide either headers or authHeader/customHeaders, not both.',
      'headers',
    );
  }

  if (updates.headers === null) {
    headersChanged = existing.headers !== null;
    nextHeaders = null;
    shouldWriteHeaders = true;
    hasConfigUpdate = true;
  } else if (updates.headers !== undefined) {
    nextHeaders = mergeEncryptedWebhookHeaders(
      existing.headers,
      updates.headers,
      { replaceHeaders: updates.replaceHeaders === true },
    );
    headersChanged = true;
    shouldWriteHeaders = true;
    hasConfigUpdate = true;
  } else if (hasGranularHeaders) {
    nextHeaders = mergeGranularWebhookHeaders(existing.headers, {
      authHeader: updates.authHeader,
      customHeaders: updates.customHeaders,
      preset: nextPreset,
      replaceHeaders: updates.replaceHeaders === true,
    });
    headersChanged = true;
    shouldWriteHeaders = true;
    hasConfigUpdate = true;
  }

  if (
    updates.preset !== undefined &&
    nextHeaders &&
    !isHeadersUnreadable(nextHeaders)
  ) {
    const revealed = revealHeaders(nextHeaders);
    if (revealed) {
      const authKey = Object.keys(revealed).find(
        (key) => key.toLowerCase() === 'authorization',
      );
      if (authKey) {
        const normalizedAuth = normalizeStoredAuthPrefixForPreset(
          revealed[authKey]!,
          nextPreset,
        );
        if (normalizedAuth !== revealed[authKey]) {
          const rewritten: Record<string, string> = {};
          for (const [key, val] of Object.entries(revealed)) {
            if (key.toLowerCase() === 'authorization') {
              rewritten.Authorization = normalizedAuth;
            } else {
              rewritten[key] = val;
            }
          }
          nextHeaders = protectHeaders(rewritten);
          headersChanged = true;
          shouldWriteHeaders = true;
          hasConfigUpdate = true;
        }
      }
    }
  }

  if (shouldWriteHeaders) {
    if (nextHeaders === null) {
      sets.push('headers = NULL');
    } else {
      sets.push('headers = ?');
      params.push(nextHeaders);
    }
  }

  if (updates.enabled !== undefined) {
    nextEnabled = updates.enabled ? 1 : 0;
    sets.push('enabled = ?');
    params.push(nextEnabled);
  }

  if (sets.length === 0) return;

  const canClearErrors =
    hasConfigUpdate &&
    !isSecretUnreadable(nextSecret) &&
    !isHeadersUnreadable(nextHeaders);
  const now = Date.now();
  const updatedAt = Math.max(
    now,
    readMaxWebhookDeliveryUpdatedAt(db, id) + 1,
    canClearErrors ? existing.created_at + 1 : 0,
  );
  sets.push('updated_at = ?');
  params.push(updatedAt);

  params.push(id);
  const legacyTargetsToClear = canClearErrors
    ? getUnambiguousLegacyWebhookTargets(id, [existing.url])
    : [];

  db.transaction(() => {
    db.prepare(`UPDATE webhooks SET ${sets.join(', ')} WHERE id = ?`).run(
      ...params,
    );
    if (nextEnabled === 0) {
      supersedeWebhookDeliveryJobs(
        { webhookId: id },
        {
          supersededBy: 'webhook_disabled',
          preserveQueuedRecord: true,
          now,
        },
      );
      db.prepare(
        `UPDATE webhook_deliveries
         SET status = CASE
               WHEN status = 'processing' THEN (
                 CASE WHEN MAX(0, attempts - 1) > 0 THEN 'retrying' ELSE 'queued' END
               )
               ELSE status
             END,
             attempts = CASE
               WHEN status = 'processing' THEN MAX(0, attempts - 1)
               ELSE attempts
             END,
             job_id = NULL,
             next_retry_at = NULL,
             completed_at = NULL,
             updated_at = MAX(updated_at, ?)
         WHERE webhook_id = ?
           AND event_type != 'webhook.test'
           AND status IN ('queued', 'retrying', 'processing')`,
      ).run(updatedAt, id);
    }
  }).immediate();

  if (canClearErrors) {
    clearWebhookErrors(id, legacyTargetsToClear);
  }

  if (
    nextEnabled === 1 &&
    !getUnreadableCredentialError({ secret: nextSecret, headers: nextHeaders })
  ) {
    const immediateRetry =
      urlChanged || presetChanged || secretChanged || headersChanged;
    const reconciled = reconcileWebhookDeliveries({
      webhookId: id,
      now,
      immediateRetry,
      hostChanged,
    });
    if (reconciled.dueCount > 0) {
      await runDueJobs({
        maxJobs: Math.max(16, reconciled.dueCount),
        types: [WEBHOOK_DELIVER_JOB_TYPE],
      });
    }
  }
}

export function deleteWebhook(id: string) {
  const db = getDb();
  const existing = db
    .prepare('SELECT url FROM webhooks WHERE id = ?')
    .get(id) as { url: string } | undefined;
  const legacyTargetsToClear = existing
    ? getUnambiguousLegacyWebhookTargets(id, [existing.url])
    : [];
  db.transaction(() => {
    supersedeWebhookDeliveryJobs(
      { webhookId: id },
      { supersededBy: 'webhook_deleted' },
    );
    db.prepare('DELETE FROM webhooks WHERE id = ?').run(id);
  }).immediate();
  clearWebhookErrors(id, legacyTargetsToClear);
}
