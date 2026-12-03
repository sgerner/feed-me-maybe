import { getDb } from '#lib/server/db/index.ts';
import crypto from 'node:crypto';
import { recordAppError } from '#lib/server/logging.ts';
import { decrypt, encrypt } from '#lib/server/ai/crypto.ts';
import {
  assertPublicNetworkUrl,
  fetchSafe,
  isPrivateIpAddress,
  SafeFetchError,
  validatePublicUrl,
} from '#lib/server/network.ts';

const ENCRYPTED_SECRET_PREFIX = 'v1:';
const UNREADABLE_SECRET_ERROR =
  'Webhook signing secret is unreadable. Restore APP_SECRET or replace the signing secret.';
const REBIND_WILDCARD_REGEX =
  /(?:^|\.)(\d{1,3}[.-]\d{1,3}[.-]\d{1,3}[.-]\d{1,3})\.(?:nip\.io|sslip\.io|xip\.io)$/i;

export class WebhookNotFoundError extends Error {
  constructor(id: string) {
    super(`Webhook not found: ${id}`);
    this.name = 'WebhookNotFoundError';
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
  'article.read',
  'article.thumbs_up',
  'article.ingested',
] as const;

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
};

export type WebhookTestResult = {
  ok: boolean;
  status: number | null;
  durationMs: number;
  error: string | null;
};

type WebhookUrlRow = { id: string; url: string };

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

export async function dispatchWebhookEvent(event: WebhookEvent) {
  const db = getDb();
  const hooks = db
    .prepare('SELECT * FROM webhooks WHERE enabled = 1')
    .all() as any[];

  const deliveries: Promise<void>[] = [];
  for (const hook of hooks) {
    if (parseWebhookEvents(hook.events).includes(event.type)) {
      deliveries.push(
        sendWebhook(hook, event)
          .then(() => {
            clearWebhookErrors(
              hook.id,
              getUnambiguousLegacyWebhookTargets(hook.id, [hook.url]),
            );
          })
          .catch((err) => {
            const target = logSafeWebhookTarget(hook.url);
            console.error(`[webhook] Failed to send to ${target}:`, err);
            recordAppError({
              source: 'webhooks',
              error: err,
              details: { webhookId: hook.id, target, event: event.type },
            });
          }),
      );
    }
  }
  await Promise.all(deliveries);
}

async function sendWebhook(hook: any, event: WebhookEvent): Promise<number> {
  const safeUrl = (await validatePublicUrlWithDns(hook.url)).href;
  const payloadEvent: WebhookEvent = {
    type: event.type,
    timestamp: event.timestamp || Date.now(),
    payload: event.payload,
  };
  const body = JSON.stringify(payloadEvent);
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'User-Agent': 'feed-me-maybe-webhook/1.0',
    'X-Feed-Me-Maybe-Event': payloadEvent.type,
    'X-Feed-Me-Maybe-Delivery': crypto.randomUUID(),
    'X-Feed-Me-Maybe-Timestamp': String(payloadEvent.timestamp),
  };

  const secret = revealSecret(hook.secret);
  if (hook.secret && !secret) {
    throw new Error(UNREADABLE_SECRET_ERROR);
  }
  if (secret) {
    const signature = crypto
      .createHmac('sha256', secret)
      .update(body)
      .digest('hex');
    headers['X-Feed-Me-Maybe-Signature'] = `sha256=${signature}`;
  }

  const { response } = await fetchSafe(
    safeUrl,
    {
      method: 'POST',
      headers,
      body,
      signal: AbortSignal.timeout(10_000),
    },
    { maxRedirects: 0 },
  );

  await response.body?.cancel();
  if (!response.ok) {
    const httpError = new Error(
      `HTTP ${response.status}: ${response.statusText || 'Request failed'}`,
    ) as Error & { status?: number };
    httpError.status = response.status;
    throw httpError;
  }
  return response.status;
}

export async function testWebhook(id: string): Promise<WebhookTestResult> {
  const db = getDb();
  const hook = db.prepare('SELECT * FROM webhooks WHERE id = ?').get(id) as any;
  if (!hook) {
    throw new WebhookNotFoundError(id);
  }

  const startedAt = Date.now();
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

  try {
    const status = await sendWebhook(hook, event);
    clearWebhookErrors(
      hook.id,
      getUnambiguousLegacyWebhookTargets(hook.id, [hook.url]),
    );
    return {
      ok: true,
      status,
      durationMs: Math.max(0, Date.now() - startedAt),
      error: null,
    };
  } catch (err: any) {
    const target = logSafeWebhookTarget(hook.url);
    recordAppError({
      source: 'webhooks',
      error: err,
      details: { webhookId: hook.id, target, event: 'webhook.test' },
    });
    return {
      ok: false,
      status: typeof err?.status === 'number' ? err.status : null,
      durationMs: Math.max(0, Date.now() - startedAt),
      error: err instanceof Error ? err.message : 'Webhook test failed',
    };
  }
}

export function getWebhooks() {
  const db = getDb();
  const hooks = db
    .prepare(
      `SELECT id, name, url, events, secret, enabled, created_at, updated_at
       FROM webhooks ORDER BY created_at DESC`,
    )
    .all() as Array<{
    id: string;
    name: string;
    url: string;
    events: string;
    secret: string | null;
    enabled: number;
    created_at: number;
    updated_at: number;
  }>;

  const errorRows = db
    .prepare(
      `SELECT message, details, created_at
       FROM app_error_logs
       WHERE source IN ('webhooks', 'webhook.dispatch')
       ORDER BY created_at DESC, rowid DESC`,
    )
    .all() as Array<{ message: string; details: string; created_at: number }>;

  const latestByHookId = new Map<
    string,
    { message: string; failedAt: number; event?: string }
  >();
  const latestByTarget = new Map<
    string,
    { message: string; failedAt: number; event?: string }
  >();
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
        target?: string;
        event?: string;
      };
      const entry = {
        message: row.message,
        failedAt: row.created_at,
        ...(typeof parsed.event === 'string' ? { event: parsed.event } : {}),
      };
      const hasWebhookId =
        typeof parsed.webhookId === 'string' && parsed.webhookId.length > 0;
      if (hasWebhookId) {
        if (!latestByHookId.has(parsed.webhookId!)) {
          latestByHookId.set(parsed.webhookId!, entry);
        }
      } else if (
        typeof parsed.target === 'string' &&
        parsed.target &&
        !latestByTarget.has(parsed.target)
      ) {
        latestByTarget.set(parsed.target, entry);
      }
    } catch {
      // Ignore malformed JSON details
    }
  }

  return hooks.map(({ secret: rawSecret, ...hook }) => {
    const hasStoredSecret =
      typeof rawSecret === 'string' && rawSecret.length > 0;
    const revealedSecret = hasStoredSecret ? revealSecret(rawSecret) : '';
    const secretUnreadable = hasStoredSecret && !revealedSecret;
    const target = logSafeWebhookTarget(hook.url);
    const legacyFailure =
      webhookIdsByTarget.get(target)?.length === 1
        ? latestByTarget.get(target)
        : undefined;
    const loggedFailure = latestByHookId.get(hook.id) || legacyFailure || null;
    const failure = secretUnreadable
      ? {
          message: UNREADABLE_SECRET_ERROR,
          failedAt: loggedFailure?.failedAt ?? hook.updated_at,
          ...(loggedFailure?.event ? { event: loggedFailure.event } : {}),
        }
      : loggedFailure;
    return {
      ...hook,
      has_secret: hasStoredSecret && Boolean(revealedSecret) ? 1 : 0,
      secret_unreadable: secretUnreadable,
      last_error: secretUnreadable
        ? UNREADABLE_SECRET_ERROR
        : (loggedFailure?.message ?? null),
      last_error_at: loggedFailure?.failedAt ?? null,
      last_failure: failure,
    };
  });
}

export async function createWebhook(
  name: string,
  url: string,
  events: string[],
  secret?: string,
) {
  const db = getDb();
  const id = crypto.randomUUID();
  const now = Date.now();
  const safeUrl = (await validatePublicUrlWithDns(url)).href;
  db.prepare(
    'INSERT INTO webhooks (id, name, url, events, secret, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)',
  ).run(
    id,
    name,
    safeUrl,
    JSON.stringify(events),
    protectSecret(secret),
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
    events?: string[];
    secret?: string | null;
    enabled?: boolean;
  },
) {
  const db = getDb();
  const existing = db
    .prepare('SELECT id, url, secret FROM webhooks WHERE id = ?')
    .get(id) as { id: string; url: string; secret: string | null } | undefined;
  if (!existing) {
    throw new WebhookNotFoundError(id);
  }

  const sets: string[] = [];
  const params: any[] = [];
  let nextSecret = existing.secret;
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
  if (updates.enabled !== undefined) {
    sets.push('enabled = ?');
    params.push(updates.enabled ? 1 : 0);
  }

  if (sets.length === 0) return;

  sets.push('updated_at = ?');
  params.push(Date.now());

  params.push(id);
  const legacyTargetsToClear =
    hasConfigUpdate && !isSecretUnreadable(nextSecret)
      ? getUnambiguousLegacyWebhookTargets(id, [existing.url])
      : [];
  db.prepare(`UPDATE webhooks SET ${sets.join(', ')} WHERE id = ?`).run(
    ...params,
  );
  if (hasConfigUpdate && !isSecretUnreadable(nextSecret)) {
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
  db.prepare('DELETE FROM webhooks WHERE id = ?').run(id);
  clearWebhookErrors(id, legacyTargetsToClear);
}
