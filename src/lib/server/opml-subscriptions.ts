import crypto from 'node:crypto';
import { normalizeCategory } from '#lib/category.ts';
import { redactSecrets } from './ai/redact.ts';
import { getDb } from './db/index.ts';
import { redactUrlCredentials } from './feed-auth.ts';
import { SafeFetchError, validatePublicUrl } from './network.ts';
import {
  extractOpmlDocumentTitle,
  fetchRemoteOpmlWithSource,
  importOpml,
  OpmlValidationError,
  sanitizeOpmlTitle,
} from './opml.ts';
import type { RemoteOpmlFetchResult } from './opml.ts';
import { normalizeExplicitFeedUriOrHandle } from './source-url.ts';

export const DEFAULT_OPML_SYNC_MAX_ADDITIONS = 50;
export const OPML_SUBSCRIPTION_SYNC_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const OPML_SUBSCRIPTION_FAILURE_COOLDOWN_MS = 60 * 60 * 1000;
export const OPML_SUBSCRIPTION_SYNC_CONCURRENCY = 2;

type OpmlSubscriptionRow = {
  id: string;
  url: string;
  title: string | null;
  category: string | null;
  last_synced_at: number | null;
  etag: string | null;
  last_modified: string | null;
  last_error: string | null;
  enabled: number;
  created_at: number;
  updated_at: number;
};

export type OpmlSubscriptionRecord = {
  id: string;
  url: string;
  title: string;
  category: string;
  last_synced_at: number | null;
  etag: string | null;
  last_modified: string | null;
  last_error: string;
  enabled: boolean;
  created_at: number;
  updated_at: number;
};

export type OpmlSubscriptionSyncResult = {
  subscription: OpmlSubscriptionRecord;
  status: 'synced' | 'not_modified' | 'error';
  added: number;
  unchanged: number;
  skippedOverflow: number;
  warnings: string[];
  errors: string[];
  error?: string;
};

export type CreateOpmlSubscriptionInput = {
  url: string;
  title?: string;
  category?: string;
  enabled?: boolean;
  syncNow?: boolean;
  maxAdditions?: number;
  now?: number;
};

export type CreateOpmlSubscriptionResult = {
  subscription: OpmlSubscriptionRecord;
  created: boolean;
  sync?: OpmlSubscriptionSyncResult;
};

export type UpdateOpmlSubscriptionInput = {
  enabled?: boolean;
  title?: string;
  category?: string;
};

export type SyncDueOpmlSubscriptionsResult = {
  checked: number;
  synced: number;
  notModified: number;
  failed: number;
  added: number;
};

function mapSubscriptionRow(row: OpmlSubscriptionRow): OpmlSubscriptionRecord {
  return {
    id: row.id,
    url: redactUrlCredentials(row.url),
    title: row.title ?? '',
    category: row.category ?? '',
    last_synced_at: row.last_synced_at ?? null,
    etag: row.etag ?? null,
    last_modified: row.last_modified ?? null,
    last_error: row.last_error ?? '',
    enabled: Boolean(row.enabled),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function sanitizeErrorMessage(err: unknown): string {
  const raw =
    err instanceof Error && err.message ? err.message : 'OPML sync failed';
  return redactSecrets(redactUrlCredentials(raw)).slice(0, 500);
}

export function normalizeOpmlSubscriptionUrl(rawUrl: string): string {
  const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!trimmed) {
    throw new OpmlValidationError('Remote OPML URL is required.');
  }

  const normalized = redactUrlCredentials(
    normalizeExplicitFeedUriOrHandle(trimmed),
  );
  try {
    const validated = validatePublicUrl(normalized);
    return redactUrlCredentials(validated.href);
  } catch (err: unknown) {
    if (err instanceof SafeFetchError) {
      throw new OpmlValidationError(
        redactSecrets(redactUrlCredentials(err.message)),
      );
    }
    throw new OpmlValidationError(
      redactSecrets(
        redactUrlCredentials(
          err instanceof Error && err.message
            ? err.message
            : 'Invalid remote OPML URL.',
        ),
      ),
    );
  }
}

export function listOpmlSubscriptions(): OpmlSubscriptionRecord[] {
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT id, url, title, category, last_synced_at, etag, last_modified,
              last_error, enabled, created_at, updated_at
       FROM opml_subscriptions
       ORDER BY COALESCE(NULLIF(title, ''), url) COLLATE NOCASE ASC, created_at DESC`,
    )
    .all() as OpmlSubscriptionRow[];
  return rows.map(mapSubscriptionRow);
}

export function getOpmlSubscriptionById(
  id: string,
): OpmlSubscriptionRecord | null {
  const db = getDb();
  const row = db
    .prepare(
      `SELECT id, url, title, category, last_synced_at, etag, last_modified,
              last_error, enabled, created_at, updated_at
       FROM opml_subscriptions
       WHERE id = ?`,
    )
    .get(id) as OpmlSubscriptionRow | undefined;
  return row ? mapSubscriptionRow(row) : null;
}

export function getOpmlSubscriptionByUrl(
  rawUrl: string,
): OpmlSubscriptionRecord | null {
  const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!trimmed) return null;
  const normalized = redactUrlCredentials(
    normalizeExplicitFeedUriOrHandle(trimmed),
  );
  const db = getDb();
  const row = db
    .prepare(
      `SELECT id, url, title, category, last_synced_at, etag, last_modified,
              last_error, enabled, created_at, updated_at
       FROM opml_subscriptions
       WHERE url = ?`,
    )
    .get(normalized) as OpmlSubscriptionRow | undefined;
  return row ? mapSubscriptionRow(row) : null;
}

export async function createOpmlSubscription(
  input: CreateOpmlSubscriptionInput,
): Promise<CreateOpmlSubscriptionResult> {
  const normalizedUrl = normalizeOpmlSubscriptionUrl(input.url);
  const now = input.now ?? Date.now();
  const db = getDb();

  const existingRow = db
    .prepare(
      `SELECT id, url, title, category, last_synced_at, etag, last_modified,
              last_error, enabled, created_at, updated_at
       FROM opml_subscriptions
       WHERE url = ?`,
    )
    .get(normalizedUrl) as OpmlSubscriptionRow | undefined;

  if (existingRow) {
    const existing = mapSubscriptionRow(existingRow);
    const shouldSync = input.syncNow !== false;
    if (shouldSync) {
      const sync = await syncOpmlSubscription(existing.id, {
        now,
        maxAdditions: input.maxAdditions,
      });
      return {
        subscription: sync.subscription,
        created: false,
        sync,
      };
    }
    return {
      subscription: existing,
      created: false,
    };
  }

  const id = crypto.randomUUID();
  const title =
    typeof input.title === 'string'
      ? sanitizeOpmlTitle(input.title).trim()
      : '';
  const category =
    typeof input.category === 'string' ? normalizeCategory(input.category) : '';
  const enabled = input.enabled !== false ? 1 : 0;

  db.prepare(
    `INSERT INTO opml_subscriptions (
      id, url, title, category, last_synced_at, etag, last_modified,
      last_error, enabled, created_at, updated_at
    ) VALUES (?, ?, ?, ?, NULL, NULL, NULL, '', ?, ?, ?)`,
  ).run(id, normalizedUrl, title, category, enabled, now, now);

  const createdRecord = getOpmlSubscriptionById(id)!;
  const shouldSync = input.syncNow !== false;
  if (!shouldSync) {
    return {
      subscription: createdRecord,
      created: true,
    };
  }

  const sync = await syncOpmlSubscription(id, {
    now,
    maxAdditions: input.maxAdditions,
  });
  return {
    subscription: sync.subscription,
    created: true,
    sync,
  };
}

export function updateOpmlSubscription(
  id: string,
  updates: UpdateOpmlSubscriptionInput,
): OpmlSubscriptionRecord | null {
  const existing = getOpmlSubscriptionById(id);
  if (!existing) return null;

  const nextEnabled =
    updates.enabled !== undefined
      ? updates.enabled
        ? 1
        : 0
      : existing.enabled
        ? 1
        : 0;
  const nextTitle =
    updates.title !== undefined
      ? sanitizeOpmlTitle(updates.title).trim()
      : existing.title;
  const nextCategory =
    updates.category !== undefined
      ? normalizeCategory(updates.category)
      : existing.category;
  const reEnabled = updates.enabled === true && !existing.enabled;
  const nextLastError = reEnabled ? '' : existing.last_error;
  const now = Date.now();

  getDb()
    .prepare(
      `UPDATE opml_subscriptions
       SET enabled = ?, title = ?, category = ?, last_error = ?, updated_at = ?
       WHERE id = ?`,
    )
    .run(nextEnabled, nextTitle, nextCategory, nextLastError, now, id);

  return getOpmlSubscriptionById(id);
}

export function deleteOpmlSubscription(id: string): boolean {
  const result = getDb()
    .prepare('DELETE FROM opml_subscriptions WHERE id = ?')
    .run(id);
  return result.changes > 0;
}

type SyncOpmlSubscriptionOptions = {
  now?: number;
  maxAdditions?: number;
  requireEnabled?: boolean;
  signal?: AbortSignal;
  shouldContinue?: () => boolean;
};

function resolveNextSubscriptionUrl(
  db: ReturnType<typeof getDb>,
  id: string,
  currentUrl: string,
  remote: Pick<
    RemoteOpmlFetchResult,
    | 'subscriptionUrl'
    | 'resolvedUrl'
    | 'permanentRedirect'
    | 'discoveredFromUrl'
  >,
): string {
  const candidateUrl =
    remote.subscriptionUrl ||
    (remote.permanentRedirect || remote.discoveredFromUrl
      ? remote.resolvedUrl
      : '');
  if (!candidateUrl) {
    return currentUrl;
  }
  const redactedCandidate = redactUrlCredentials(candidateUrl);
  if (!redactedCandidate || redactedCandidate === currentUrl) {
    return currentUrl;
  }
  const collision = db
    .prepare('SELECT id FROM opml_subscriptions WHERE url = ? AND id != ?')
    .get(redactedCandidate, id) as { id: string } | undefined;
  return collision ? currentUrl : redactedCandidate;
}

async function syncOpmlSubscriptionInternal(
  id: string,
  options: SyncOpmlSubscriptionOptions = {},
): Promise<OpmlSubscriptionSyncResult | null> {
  const isCancelled = () =>
    Boolean(options.signal?.aborted) || options.shouldContinue?.() === false;
  if (isCancelled()) {
    return null;
  }

  const existing = getOpmlSubscriptionById(id);
  if (!existing || (options.requireEnabled && !existing.enabled)) {
    return null;
  }

  const now = options.now ?? Date.now();
  const maxAdditions =
    typeof options.maxAdditions === 'number' &&
    Number.isFinite(options.maxAdditions) &&
    options.maxAdditions >= 0
      ? Math.floor(options.maxAdditions)
      : DEFAULT_OPML_SYNC_MAX_ADDITIONS;
  const db = getDb();

  try {
    const remote = await fetchRemoteOpmlWithSource(existing.url, {
      etag: existing.etag,
      lastModified: existing.last_modified,
      ...(options.signal ? { signal: options.signal } : {}),
    });

    if (isCancelled()) {
      return null;
    }

    const active = getOpmlSubscriptionById(id);
    if (!active || (options.requireEnabled && !active.enabled)) {
      return null;
    }

    if (remote.notModified) {
      const nextUrl = resolveNextSubscriptionUrl(db, id, existing.url, remote);
      db.prepare(
        `UPDATE opml_subscriptions
         SET url = ?,
             last_synced_at = ?,
             etag = ?,
             last_modified = ?,
             last_error = '',
             updated_at = ?
         WHERE id = ?`,
      ).run(
        nextUrl,
        now,
        remote.etag ?? existing.etag,
        remote.lastModified ?? existing.last_modified,
        now,
        id,
      );
      const updated = getOpmlSubscriptionById(id)!;
      return {
        subscription: updated,
        status: 'not_modified',
        added: 0,
        unchanged: 0,
        skippedOverflow: 0,
        warnings: [],
        errors: [],
      };
    }

    const importResult = importOpml(remote.xml, {
      addOnly: true,
      maxAdditions,
      ...(active.category ? { defaultCategory: active.category } : {}),
    });
    const skippedOverflow = importResult.skippedOverflow ?? 0;

    const discoveredTitle = active.title
      ? active.title
      : extractOpmlDocumentTitle(remote.xml);

    const nextUrl = resolveNextSubscriptionUrl(db, id, existing.url, remote);

    db.prepare(
      `UPDATE opml_subscriptions
       SET url = ?,
           title = ?,
           last_synced_at = ?,
           etag = ?,
           last_modified = ?,
           last_error = '',
           updated_at = ?
       WHERE id = ?`,
    ).run(
      nextUrl,
      discoveredTitle,
      now,
      skippedOverflow > 0 ? null : (remote.etag ?? null),
      skippedOverflow > 0 ? null : (remote.lastModified ?? null),
      now,
      id,
    );

    const updated = getOpmlSubscriptionById(id);
    if (!updated) return null;
    return {
      subscription: updated,
      status: 'synced',
      added: importResult.added,
      unchanged: importResult.unchanged,
      skippedOverflow,
      warnings: importResult.warnings ?? [],
      errors: importResult.errors,
    };
  } catch (err: unknown) {
    if (isCancelled()) {
      return null;
    }
    const active = getOpmlSubscriptionById(id);
    if (!active || (options.requireEnabled && !active.enabled)) {
      return null;
    }
    const safeError = sanitizeErrorMessage(err);
    db.prepare(
      `UPDATE opml_subscriptions
       SET last_error = ?, updated_at = ?
       WHERE id = ?`,
    ).run(safeError, now, id);
    const updated = getOpmlSubscriptionById(id);
    if (!updated) return null;
    return {
      subscription: updated,
      status: 'error',
      added: 0,
      unchanged: 0,
      skippedOverflow: 0,
      warnings: [],
      errors: [safeError],
      error: safeError,
    };
  }
}

export async function syncOpmlSubscription(
  id: string,
  options: { now?: number; maxAdditions?: number } = {},
): Promise<OpmlSubscriptionSyncResult> {
  const result = await syncOpmlSubscriptionInternal(id, options);
  if (!result) {
    throw new OpmlValidationError('OPML subscription not found.');
  }
  return result;
}

export async function syncDueOpmlSubscriptions(
  now = Date.now(),
  options: {
    intervalMs?: number;
    maxAdditions?: number;
    failureCooldownMs?: number;
    concurrency?: number;
    /** Aborts in-flight remote OPML fetches when cancelled. */
    signal?: AbortSignal;
    /** Checked before each subscription and post-fetch writes so a stopped poller does no further work. */
    shouldContinue?: () => boolean;
  } = {},
): Promise<SyncDueOpmlSubscriptionsResult> {
  const canContinue = () =>
    !options.signal?.aborted && (options.shouldContinue?.() ?? true);
  if (!canContinue()) {
    return {
      checked: 0,
      synced: 0,
      notModified: 0,
      failed: 0,
      added: 0,
    };
  }
  const intervalMs = options.intervalMs ?? OPML_SUBSCRIPTION_SYNC_INTERVAL_MS;
  const failureCooldownMs =
    options.failureCooldownMs ?? OPML_SUBSCRIPTION_FAILURE_COOLDOWN_MS;
  const rawConcurrency =
    typeof options.concurrency === 'number' &&
    Number.isFinite(options.concurrency)
      ? Math.floor(options.concurrency)
      : OPML_SUBSCRIPTION_SYNC_CONCURRENCY;
  const concurrency = Math.max(1, rawConcurrency);
  const db = getDb();
  const dueRows = db
    .prepare(
      `SELECT id
       FROM opml_subscriptions
       WHERE enabled = 1
         AND (last_synced_at IS NULL OR ? - last_synced_at >= ?)
         AND (
           COALESCE(last_error, '') = ''
           OR ? - updated_at >= ?
         )
       ORDER BY COALESCE(last_synced_at, 0) ASC, created_at ASC`,
    )
    .all(now, intervalMs, now, failureCooldownMs) as Array<{ id: string }>;

  let synced = 0;
  let notModified = 0;
  let failed = 0;
  let added = 0;

  if (dueRows.length === 0) {
    return {
      checked: 0,
      synced: 0,
      notModified: 0,
      failed: 0,
      added: 0,
    };
  }

  let nextIndex = 0;
  const workerCount = Math.min(concurrency, dueRows.length);
  const runWorker = async (): Promise<void> => {
    while (nextIndex < dueRows.length && canContinue()) {
      const row = dueRows[nextIndex]!;
      nextIndex += 1;
      const result = await syncOpmlSubscriptionInternal(row.id, {
        now,
        maxAdditions: options.maxAdditions,
        requireEnabled: true,
        ...(options.signal ? { signal: options.signal } : {}),
        ...(options.shouldContinue
          ? { shouldContinue: options.shouldContinue }
          : {}),
      });
      if (!result) continue;
      if (result.status === 'synced') {
        synced += 1;
        added += result.added;
      } else if (result.status === 'not_modified') {
        notModified += 1;
      } else {
        failed += 1;
      }
    }
  };

  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));

  return {
    checked: dueRows.length,
    synced,
    notModified,
    failed,
    added,
  };
}
