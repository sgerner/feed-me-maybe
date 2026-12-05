import { getDb } from '#lib/server/db/index.ts';
import crypto from 'node:crypto';
import { recordAppError } from '#lib/server/logging.ts';
import { decrypt, encrypt } from '#lib/server/ai/crypto.ts';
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

const ENCRYPTED_SECRET_PREFIX = 'v1:';
const UNREADABLE_SECRET_ERROR =
  'Webhook signing secret is unreadable. Restore APP_SECRET or replace the signing secret.';
const UNREADABLE_HEADERS_ERROR =
  'Webhook headers are unreadable. Restore APP_SECRET or replace the encrypted headers.';
const REBIND_WILDCARD_REGEX =
  /(?:^|\.)(\d{1,3}[.-]\d{1,3}[.-]\d{1,3}[.-]\d{1,3})\.(?:nip\.io|sslip\.io|xip\.io)$/i;
const HEADER_NAME_REGEX = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const FORBIDDEN_CUSTOM_HEADERS = new Set([
  'host',
  'content-length',
  'connection',
  'transfer-encoding',
  'keep-alive',
  'upgrade',
  'te',
  'trailer',
  'proxy-authorization',
]);
const RECENT_DELIVERIES_PER_WEBHOOK = 15;

export class WebhookNotFoundError extends Error {
  constructor(id: string) {
    super(`Webhook not found: ${id}`);
    this.name = 'WebhookNotFoundError';
  }
}

export class WebhookDeliveryNotFoundError extends Error {
  constructor(id: string) {
    super(`Webhook delivery not found: ${id}`);
    this.name = 'WebhookDeliveryNotFoundError';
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

function protectSecret(secret: string | undefined | null): string | null {
  if (!secret) return null;
  const { encrypted, nonce } = encrypt(secret);
  return `${ENCRYPTED_SECRET_PREFIX}${nonce}:${encrypted}`;
}

function revealSecret(stored: string | null | undefined): string {
  if (!stored) return '';
  if (!stored.startsWith(ENCRYPTED_SECRET_PREFIX)) return stored;
  const separator = stored.indexOf(':', ENCRYPTED_SECRET_PREFIX.length);
  if (separator < 0) return '';
  return decrypt(
    stored.slice(separator + 1),
    stored.slice(ENCRYPTED_SECRET_PREFIX.length, separator),
  );
}

function isSecretUnreadable(stored: string | null | undefined): boolean {
  return Boolean(stored && !revealSecret(stored));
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

function protectHeaders(
  headers: Record<string, string> | undefined | null,
): string | null {
  if (!headers || Object.keys(headers).length === 0) return null;
  return protectSecret(JSON.stringify(headers));
}

function revealHeaders(
  stored: string | null | undefined,
): Record<string, string> | null {
  if (!stored) return {};
  const raw = revealSecret(stored);
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(
      parsed as Record<string, unknown>,
    )) {
      if (typeof value !== 'string') return null;
      if (
        HEADER_NAME_REGEX.test(key) &&
        !FORBIDDEN_CUSTOM_HEADERS.has(key.toLowerCase()) &&
        !/[\r\n\0]/.test(value)
      ) {
        out[key] = value;
      }
    }
    return out;
  } catch {
    return null;
  }
}

function isHeadersUnreadable(stored: string | null | undefined): boolean {
  return Boolean(stored && revealHeaders(stored) === null);
}

function getUnreadableCredentialError(hook: {
  secret?: string | null;
  headers?: string | null;
}): string | null {
  if (isSecretUnreadable(hook.secret)) {
    return UNREADABLE_SECRET_ERROR;
  }
  if (isHeadersUnreadable(hook.headers)) {
    return UNREADABLE_HEADERS_ERROR;
  }
  return null;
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

function clearLegacyWebhookDiagnosticsOnRecovery(
  webhookId: string,
  legacyTargets: string[] = [],
): void {
  try {
    const db = getDb();
    db.transaction(() => {
      db.prepare(
        `DELETE FROM app_error_logs
         WHERE source IN ('webhooks', 'webhook.dispatch')
           AND json_valid(details) = 1
           AND json_extract(details, '$.webhookId') = ?
           AND COALESCE(json_extract(details, '$.deliveryId'), '') = ''`,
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

function clearWebhookErrors(
  webhookId: string,
  legacyTargets: string[] = [],
): void {
  try {
    const db = getDb();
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

function toDeliverySummary(row: RawWebhookDeliveryRow): WebhookDeliverySummary {
  let articleTitle: string | null = null;
  let articleUrl: string | null = null;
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

export function enqueueWebhookEvent(
  event: WebhookEvent,
): EnqueueWebhookEventResult {
  const db = getDb();
  const now = Date.now();
  const idempotencyKey =
    typeof event.idempotencyKey === 'string' && event.idempotencyKey.trim()
      ? event.idempotencyKey.trim()
      : null;
  const payloadEvent: WebhookEvent = {
    type: event.type,
    timestamp: event.timestamp || now,
    payload: event.payload,
  };
  const serializedPayload = JSON.stringify(payloadEvent);

  const outcome = db
    .transaction(() => {
      const hooks = db
        .prepare(
          'SELECT id, url, events, secret, headers FROM webhooks WHERE enabled = 1',
        )
        .all() as Array<{
        id: string;
        url: string;
        events: string;
        secret: string | null;
        headers: string | null;
      }>;

      const deliveryIds: string[] = [];
      const blockedFailures: Array<{
        webhookId: string;
        deliveryId: string;
        url: string;
        errorMessage: string;
      }> = [];
      let queued = 0;

      const selectExistingDelivery = db.prepare(
        'SELECT id FROM webhook_deliveries WHERE id = ? AND webhook_id = ?',
      );
      const insertQueuedDelivery = db.prepare(
        `INSERT INTO webhook_deliveries (
          id, webhook_id, job_id, event_type, payload, status,
          attempts, max_attempts, error_message, created_at, updated_at
        ) VALUES (?, ?, NULL, ?, ?, 'queued', 0, ?, '', ?, ?)`,
      );
      const insertFailedDelivery = db.prepare(
        `INSERT INTO webhook_deliveries (
          id, webhook_id, job_id, event_type, payload, status,
          attempts, max_attempts, response_status, duration_ms,
          error_message, next_retry_at, completed_at, created_at, updated_at
        ) VALUES (?, ?, NULL, ?, ?, 'failed', 0, ?, NULL, 0, ?, NULL, ?, ?, ?)`,
      );
      const attachJob = db.prepare(
        'UPDATE webhook_deliveries SET job_id = ? WHERE id = ?',
      );

      for (const hook of hooks) {
        if (!parseWebhookEvents(hook.events).includes(payloadEvent.type)) {
          continue;
        }
        const deliveryId = idempotencyKey
          ? deriveWebhookDeliveryId(hook.id, idempotencyKey)
          : crypto.randomUUID();
        if (
          idempotencyKey &&
          selectExistingDelivery.get(deliveryId, hook.id) !== undefined
        ) {
          deliveryIds.push(deliveryId);
          continue;
        }
        const activityAt = nextWebhookActivityTimestamp(db, hook.id, now);
        const unreadableError = getUnreadableCredentialError(hook);
        if (unreadableError) {
          insertFailedDelivery.run(
            deliveryId,
            hook.id,
            payloadEvent.type,
            serializedPayload,
            DEFAULT_WEBHOOK_DELIVER_MAX_ATTEMPTS,
            unreadableError,
            activityAt,
            now,
            activityAt,
          );
          blockedFailures.push({
            webhookId: hook.id,
            deliveryId,
            url: hook.url,
            errorMessage: unreadableError,
          });
          deliveryIds.push(deliveryId);
          continue;
        }

        insertQueuedDelivery.run(
          deliveryId,
          hook.id,
          payloadEvent.type,
          serializedPayload,
          DEFAULT_WEBHOOK_DELIVER_MAX_ATTEMPTS,
          now,
          activityAt,
        );
        const job = enqueueWebhookDelivery(deliveryId, hook.id, {
          now,
          maxAttempts: DEFAULT_WEBHOOK_DELIVER_MAX_ATTEMPTS,
        });
        attachJob.run(job.id, deliveryId);
        queued += 1;
        deliveryIds.push(deliveryId);
      }

      return { queued, deliveryIds, blockedFailures };
    })
    .immediate();

  for (const blocked of outcome.blockedFailures) {
    recordWebhookDiagnosticFailure({
      webhookId: blocked.webhookId,
      deliveryId: blocked.deliveryId,
      url: blocked.url,
      event: payloadEvent.type,
      error: new WebhookDeliveryError(blocked.errorMessage, {
        permanent: true,
        durationMs: 0,
      }),
    });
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

export async function dispatchWebhookEvent(
  event: WebhookEvent,
): Promise<EnqueueWebhookEventResult> {
  const queuedResult = enqueueWebhookEvent(event);
  if (queuedResult.queued === 0) {
    return queuedResult;
  }

  await runDueJobs({
    maxJobs: Math.max(16, queuedResult.queued),
    types: [WEBHOOK_DELIVER_JOB_TYPE],
  });

  return queuedResult;
}

export async function dispatchManualArticleSave(
  articleId: string,
): Promise<EnqueueWebhookEventResult> {
  const db = getDb();
  const payload = buildArticleWebhookPayload(articleId, db);
  if (!payload) {
    throw new Error('Article not found');
  }

  return await dispatchWebhookEvent({
    type: 'article.manual_save',
    timestamp: Date.now(),
    payload,
  });
}

async function sendWebhook(
  hook: any,
  event: WebhookEvent,
  deliveryId: string,
): Promise<{ status: number; durationMs: number }> {
  const startedAt = Date.now();
  const secret = revealSecret(hook.secret);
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

  const claimOutcome = db
    .transaction((): 'claimed' | 'disabled' | 'superseded' => {
      if (!isActiveJobAttempt(job, db)) {
        return 'superseded';
      }
      if (!hook.enabled && !isReplay) {
        const disabledUpdate = db
          .prepare(
            `UPDATE webhook_deliveries
             SET status = 'failed', error_message = 'Webhook disabled',
                 next_retry_at = NULL,
                 completed_at = MAX(COALESCE(completed_at, 0), ?),
                 updated_at = MAX(updated_at, ?)
             WHERE id = ?
               AND (job_id IS NULL OR job_id = ?)
               AND (
                 status IN ('queued', 'retrying')
                 OR (status = 'processing' AND attempts <= ?)
               )`,
          )
          .run(now, now, deliveryId, job.id, job.attempts);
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
        if (!isActiveJobAttempt(job, db)) {
          return false;
        }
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
      })
      .immediate();
    if (!settled) {
      return { deliveryId, skipped: true, reason: 'attempt_superseded' };
    }
    clearLegacyWebhookDiagnosticsOnRecovery(
      hook.id,
      getUnambiguousLegacyWebhookTargets(hook.id, [hook.url]),
    );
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

export async function replayWebhookDelivery(
  webhookId: string,
  deliveryId: string,
): Promise<WebhookDeliverySummary> {
  const db = getDb();
  const hook = db
    .prepare('SELECT id, url, secret, headers FROM webhooks WHERE id = ?')
    .get(webhookId) as
    | {
        id: string;
        url: string;
        secret: string | null;
        headers: string | null;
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
        maxAttempts: DEFAULT_WEBHOOK_DELIVER_MAX_ATTEMPTS,
        scheduledAt: now,
      });
      db.prepare(
        `UPDATE webhook_deliveries
         SET status = 'queued', attempts = 0, max_attempts = ?,
             job_id = ?, response_status = NULL, duration_ms = NULL,
             error_message = '', next_retry_at = NULL, completed_at = NULL,
             updated_at = ?
         WHERE id = ?`,
      ).run(
        DEFAULT_WEBHOOK_DELIVER_MAX_ATTEMPTS,
        job.id,
        activityAt,
        deliveryId,
      );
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
    clearLegacyWebhookDiagnosticsOnRecovery(
      hook.id,
      getUnambiguousLegacyWebhookTargets(hook.id, [hook.url]),
    );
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
  deliveries: WebhookDeliverySummary[];
  failed_deliveries_count: number;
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

  const deliveriesByHookId = new Map<string, WebhookDeliverySummary[]>();
  const latestActivityByHookId = new Map<
    string,
    WebhookDeliverySummary | null
  >();
  const failedCountByHookId = new Map<string, number>();
  const selectDeliveries = db.prepare(
    `SELECT * FROM webhook_deliveries
     WHERE webhook_id = ?
     ORDER BY created_at DESC, rowid DESC
     LIMIT ?`,
  );
  const selectLatestActivityDelivery = db.prepare(
    `SELECT * FROM webhook_deliveries
     WHERE webhook_id = ?
       AND status IN ('delivered', 'retrying', 'failed')
     ORDER BY updated_at DESC, created_at DESC, rowid DESC
     LIMIT 1`,
  );
  const countFailedDeliveries = db.prepare(
    `SELECT COUNT(*) AS count FROM webhook_deliveries
     WHERE webhook_id = ? AND status IN ('failed', 'retrying')`,
  );
  for (const hook of hooks) {
    const rows = selectDeliveries.all(
      hook.id,
      RECENT_DELIVERIES_PER_WEBHOOK,
    ) as RawWebhookDeliveryRow[];
    deliveriesByHookId.set(hook.id, rows.map(toDeliverySummary));
    const latestRow = selectLatestActivityDelivery.get(hook.id) as
      RawWebhookDeliveryRow | undefined;
    latestActivityByHookId.set(
      hook.id,
      latestRow ? toDeliverySummary(latestRow) : null,
    );
    const failedCountRow = countFailedDeliveries.get(hook.id) as
      { count?: number | null } | undefined;
    failedCountByHookId.set(hook.id, Number(failedCountRow?.count ?? 0));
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
    const revealedSecret = hasStoredSecret ? revealSecret(rawSecret) : '';
    const secretUnreadable = hasStoredSecret && !revealedSecret;

    const hasStoredHeaders =
      typeof rawHeaders === 'string' && rawHeaders.length > 0;
    const headersUnreadable =
      hasStoredHeaders && isHeadersUnreadable(rawHeaders);

    const deliveries = deliveriesByHookId.get(hook.id) || [];
    const latestDelivery = latestActivityByHookId.get(hook.id) || null;
    const target = logSafeWebhookTarget(hook.url);
    const legacyFailure =
      webhookIdsByTarget.get(target)?.length === 1
        ? latestErrorLogByTarget.get(target)
        : undefined;
    const loggedFailure =
      latestErrorLogByHookId.get(hook.id) || legacyFailure || null;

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
      } else if (latestDelivery.status === 'retrying') {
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
        (loggedFailure ||
          hook.updated_at <= hook.created_at ||
          latestDelivery.updated_at >= hook.updated_at)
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

    return {
      ...hook,
      preset: hook.preset || 'json',
      has_secret: hasStoredSecret && Boolean(revealedSecret) ? 1 : 0,
      secret_unreadable: secretUnreadable,
      has_headers: hasStoredHeaders && !headersUnreadable ? 1 : 0,
      headers_unreadable: headersUnreadable,
      deliveries,
      failed_deliveries_count: failedDeliveriesCount,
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
    protectSecret(secret),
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
    enabled?: boolean;
  },
) {
  const db = getDb();
  const existing = db
    .prepare(
      'SELECT id, url, secret, headers, created_at, updated_at FROM webhooks WHERE id = ?',
    )
    .get(id) as
    | {
        id: string;
        url: string;
        secret: string | null;
        headers: string | null;
        created_at: number;
        updated_at: number;
      }
    | undefined;
  if (!existing) {
    throw new WebhookNotFoundError(id);
  }

  const sets: string[] = [];
  const params: any[] = [];
  let nextSecret = existing.secret;
  let nextHeaders = existing.headers;
  let hasConfigUpdate = false;

  if (updates.name !== undefined) {
    sets.push('name = ?');
    params.push(updates.name);
    hasConfigUpdate = true;
  }
  if (updates.url !== undefined) {
    const safeUrl = (await validatePublicUrlWithDns(updates.url)).href;
    sets.push('url = ?');
    params.push(safeUrl);
    hasConfigUpdate = true;
  }
  if (updates.preset !== undefined) {
    sets.push('preset = ?');
    params.push(normalizeWebhookPreset(updates.preset));
    hasConfigUpdate = true;
  }
  if (updates.events !== undefined) {
    sets.push('events = ?');
    params.push(JSON.stringify(updates.events));
    hasConfigUpdate = true;
  }
  if (updates.secret === null) {
    nextSecret = null;
    sets.push('secret = NULL');
    hasConfigUpdate = true;
  } else if (
    typeof updates.secret === 'string' &&
    updates.secret.trim().length > 0
  ) {
    nextSecret = protectSecret(updates.secret.trim());
    sets.push('secret = ?');
    params.push(nextSecret);
    hasConfigUpdate = true;
  }
  if (updates.headers === null) {
    nextHeaders = null;
    sets.push('headers = NULL');
    hasConfigUpdate = true;
  } else if (updates.headers !== undefined) {
    const normalizedHeaders = normalizeWebhookHeaders(updates.headers);
    if (normalizedHeaders === null) {
      nextHeaders = null;
      sets.push('headers = NULL');
    } else {
      nextHeaders = protectHeaders(normalizedHeaders);
      sets.push('headers = ?');
      params.push(nextHeaders);
    }
    hasConfigUpdate = true;
  }
  if (updates.enabled !== undefined) {
    sets.push('enabled = ?');
    params.push(updates.enabled ? 1 : 0);
  }

  if (sets.length === 0) return;

  const canClearErrors =
    hasConfigUpdate &&
    !isSecretUnreadable(nextSecret) &&
    !isHeadersUnreadable(nextHeaders);
  if (canClearErrors) {
    const updatedAt = Math.max(
      Date.now(),
      existing.created_at + 1,
      readMaxWebhookDeliveryUpdatedAt(db, id) + 1,
    );
    sets.push('updated_at = ?');
    params.push(updatedAt);
  }

  params.push(id);
  const legacyTargetsToClear = canClearErrors
    ? getUnambiguousLegacyWebhookTargets(id, [existing.url])
    : [];
  db.prepare(`UPDATE webhooks SET ${sets.join(', ')} WHERE id = ?`).run(
    ...params,
  );
  if (canClearErrors) {
    clearWebhookErrors(id, legacyTargetsToClear);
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
