import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import { getDb } from '#lib/server/db/index.ts';
import { getAiConfigRevision } from './config-revision.ts';
import {
  hasArticleAnalysisText,
  hashNormalizedPromptInput,
  hashPromptEquivalenceInput,
  normalizeArticleRankingInput,
  type NormalizedArticlePromptInput,
  type NormalizedArticleRankingInput,
  type PromptEquivalenceInput,
  type RankingEquivalenceInput,
} from './prompts.ts';
import * as aiRuntime from './runtime.ts';

export { hashNormalizedPromptInput, hashPromptEquivalenceInput };

export const AI_PROMPT_SNAPSHOTS_SETTING = 'ai_prompt_snapshots';
export const AI_PROMPT_SNAPSHOT_DELTA_PREFIX = 'ai_prompt_snapshots:delta:';
const AI_PROMPT_SNAPSHOT_DELTA_UPPER = 'ai_prompt_snapshots:delta;';
const MAX_PROMPT_SNAPSHOTS = 2000;
const MAX_PROMPT_SNAPSHOT_DELTAS = 64;
const MAX_PROMPT_SNAPSHOT_DELTA_BYTES = 32_768;

export type PromptSnapshotModelScope = {
  providerId?: string | null;
  modelId?: string | null;
  customBaseUrl?: string | null;
};

export type PersistedPromptSnapshot = {
  /** `article_ai_metadata.id` recorded when this analysis was committed. */
  m: string;
  /** `article_ai_metadata.created_at` recorded when this analysis was committed. */
  c: number;
  /** `ai_config_revision` active when this analysis was committed. */
  r: number;
  /** Deterministic SHA-256 hex prefix of canonical prompt fields. */
  p: string;
  /** Deterministic SHA-256 hex prefix of canonical ranking fields. */
  k: string;
  /** Optional normalized `(providerId, modelId, customBaseUrl)` scope key. */
  s?: string;
  /** Optional `articles.updated_at` watermark verified against `p`. */
  u?: number;
  /** Optional timestamp watermark of the latest terminal ready-refresh failure. */
  f?: number;
};

export type MarkChangedPromptsStaleOptions = {
  articleIds?: readonly string[];
  feedIds?: readonly string[];
};

type VerifiedSnapshotState = {
  m: string;
  c: number;
  p: string;
  maxVerifiedUpdatedAt: number;
};

type SnapshotDeltaOp = [string, PersistedPromptSnapshot | null];

type SnapshotStoreState = {
  hydrated: boolean;
  entries: Map<string, PersistedPromptSnapshot>;
  verifiedSnapshots: Map<string, VerifiedSnapshotState>;
  baseUpdatedAt: number;
  deltaCount: number;
  nextDeltaSeq: number;
  batchDepth: number;
  pendingBatchOps: Map<string, PersistedPromptSnapshot | null>;
};

let memoryStores = new WeakMap<Database.Database, SnapshotStoreState>();

export function serializePromptSnapshotModelScope(
  scope?: PromptSnapshotModelScope | null,
): string {
  const providerId = scope?.providerId?.trim() || '';
  const modelId = scope?.modelId?.trim() || '';
  const customBaseUrl = (scope?.customBaseUrl ?? '').trim().replace(/\/+$/, '');
  if (!providerId && !modelId && !customBaseUrl) return '';
  return `${providerId}\n${modelId}\n${customBaseUrl}`;
}

function resolveConfiguredModelScope(
  db: Database.Database,
): PromptSnapshotModelScope | undefined {
  if (
    'getConfiguredAiModelScope' in aiRuntime &&
    typeof aiRuntime.getConfiguredAiModelScope === 'function'
  ) {
    return aiRuntime.getConfiguredAiModelScope(db);
  }
  const row = db
    .prepare(
      'SELECT provider_id, model_id, custom_base_url FROM provider_configs WHERE enabled = 1 LIMIT 1',
    )
    .get() as
    | {
        provider_id: string;
        model_id: string;
        custom_base_url: string | null;
      }
    | undefined;
  if (!row) return undefined;
  return {
    providerId: row.provider_id,
    modelId: row.model_id,
    customBaseUrl: row.custom_base_url,
  };
}

export function hashNormalizedRankingInput(
  input: NormalizedArticleRankingInput,
): string {
  const canonical = JSON.stringify([
    input.title,
    input.author,
    input.categories,
    input.summary,
    input.contentExcerpt,
  ]);
  return crypto
    .createHash('sha256')
    .update(canonical)
    .digest('hex')
    .slice(0, 32);
}

function isValidSnapshotRecord(
  value: unknown,
): value is PersistedPromptSnapshot {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.m === 'string' &&
    candidate.m.length > 0 &&
    typeof candidate.c === 'number' &&
    Number.isFinite(candidate.c) &&
    typeof candidate.r === 'number' &&
    Number.isSafeInteger(candidate.r) &&
    typeof candidate.p === 'string' &&
    candidate.p.length > 0 &&
    typeof candidate.k === 'string' &&
    candidate.k.length > 0 &&
    (candidate.s === undefined || typeof candidate.s === 'string') &&
    (candidate.u === undefined ||
      (typeof candidate.u === 'number' && Number.isFinite(candidate.u))) &&
    (candidate.f === undefined ||
      (typeof candidate.f === 'number' && Number.isFinite(candidate.f)))
  );
}

function createEmptyStoreState(): SnapshotStoreState {
  return {
    hydrated: false,
    entries: new Map(),
    verifiedSnapshots: new Map(),
    baseUpdatedAt: 0,
    deltaCount: 0,
    nextDeltaSeq: 1,
    batchDepth: 0,
    pendingBatchOps: new Map(),
  };
}

function invalidateInMemoryStoreState(db: Database.Database): void {
  memoryStores.delete(db);
}

function applyEntryUpsertInMemory(
  entries: Map<string, PersistedPromptSnapshot>,
  articleId: string,
  snapshot: PersistedPromptSnapshot,
): string | undefined {
  let evictedKey: string | undefined;
  if (!entries.has(articleId) && entries.size >= MAX_PROMPT_SNAPSHOTS) {
    const oldestKey = entries.keys().next().value;
    if (oldestKey !== undefined) {
      entries.delete(oldestKey);
      evictedKey = oldestKey;
    }
  }
  entries.delete(articleId);
  entries.set(articleId, snapshot);
  return evictedKey;
}

function getStoreState(db: Database.Database): SnapshotStoreState {
  let state = memoryStores.get(db);
  if (!state) {
    state = createEmptyStoreState();
    memoryStores.set(db, state);
  }
  if (state.hydrated) return state;

  const rows = db
    .prepare(
      `SELECT key, value, updated_at
       FROM app_settings
       WHERE key = ?
          OR (key >= ? AND key < ?)
       ORDER BY key ASC`,
    )
    .all(
      AI_PROMPT_SNAPSHOTS_SETTING,
      AI_PROMPT_SNAPSHOT_DELTA_PREFIX,
      AI_PROMPT_SNAPSHOT_DELTA_UPPER,
    ) as Array<{
    key: string;
    value: string | null;
    updated_at: number | null;
  }>;

  state.entries.clear();
  state.verifiedSnapshots.clear();
  state.pendingBatchOps.clear();
  state.baseUpdatedAt = 0;
  state.deltaCount = 0;
  state.nextDeltaSeq = 1;

  let hasBaseRow = false;
  let maxDeltaSeq = 0;

  for (const row of rows) {
    if (row.key === AI_PROMPT_SNAPSHOTS_SETTING) {
      hasBaseRow = true;
      state.baseUpdatedAt =
        typeof row.updated_at === 'number' && Number.isFinite(row.updated_at)
          ? row.updated_at
          : 0;
      if (!row.value) continue;
      try {
        const parsed = JSON.parse(row.value) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          for (const [articleId, entry] of Object.entries(
            parsed as Record<string, unknown>,
          )) {
            if (articleId && isValidSnapshotRecord(entry)) {
              state.entries.set(articleId, entry);
            }
          }
        }
      } catch {
        state.entries.clear();
      }
      continue;
    }

    if (!row.key.startsWith(AI_PROMPT_SNAPSHOT_DELTA_PREFIX)) continue;
    state.deltaCount += 1;
    const rawSeq = Number.parseInt(
      row.key.slice(AI_PROMPT_SNAPSHOT_DELTA_PREFIX.length),
      10,
    );
    if (Number.isSafeInteger(rawSeq) && rawSeq > maxDeltaSeq) {
      maxDeltaSeq = rawSeq;
    }

    const rowUpdatedAt =
      typeof row.updated_at === 'number' && Number.isFinite(row.updated_at)
        ? row.updated_at
        : 0;
    if (hasBaseRow && rowUpdatedAt < state.baseUpdatedAt) {
      continue;
    }
    if (!row.value) continue;

    try {
      const parsed = JSON.parse(row.value) as unknown;
      if (!Array.isArray(parsed)) continue;
      for (const item of parsed) {
        if (!Array.isArray(item) || item.length < 2) continue;
        const [articleId, entry] = item as [unknown, unknown];
        if (typeof articleId !== 'string' || !articleId) continue;
        if (entry === null) {
          state.entries.delete(articleId);
        } else if (isValidSnapshotRecord(entry)) {
          applyEntryUpsertInMemory(state.entries, articleId, entry);
        }
      }
    } catch {
      // Ignore malformed delta rows rather than dropping valid base entries.
    }
  }

  state.nextDeltaSeq = maxDeltaSeq + 1;
  state.hydrated = true;
  return state;
}

function compactStore(
  db: Database.Database,
  state: SnapshotStoreState,
  now: number,
): void {
  const effectiveNow = Math.max(now, state.baseUpdatedAt);
  const runCompact = () => {
    if (state.entries.size === 0) {
      db.prepare(
        `DELETE FROM app_settings
         WHERE key = ?
            OR (key >= ? AND key < ?)`,
      ).run(
        AI_PROMPT_SNAPSHOTS_SETTING,
        AI_PROMPT_SNAPSHOT_DELTA_PREFIX,
        AI_PROMPT_SNAPSHOT_DELTA_UPPER,
      );
    } else {
      const serialized = JSON.stringify(Object.fromEntries(state.entries));
      db.prepare(
        `INSERT INTO app_settings (key, value, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           value = excluded.value,
           updated_at = excluded.updated_at`,
      ).run(AI_PROMPT_SNAPSHOTS_SETTING, serialized, effectiveNow);
      if (state.deltaCount > 0) {
        db.prepare('DELETE FROM app_settings WHERE key >= ? AND key < ?').run(
          AI_PROMPT_SNAPSHOT_DELTA_PREFIX,
          AI_PROMPT_SNAPSHOT_DELTA_UPPER,
        );
      }
    }
  };

  try {
    if (db.inTransaction) {
      runCompact();
    } else {
      db.transaction(runCompact).immediate();
    }
    state.baseUpdatedAt = state.entries.size === 0 ? 0 : effectiveNow;
    state.deltaCount = 0;
    state.nextDeltaSeq = 1;
  } catch (err) {
    invalidateInMemoryStoreState(db);
    throw err;
  }
}

function persistDeltaOps(
  db: Database.Database,
  state: SnapshotStoreState,
  ops: readonly SnapshotDeltaOp[],
  now: number,
): void {
  if (ops.length === 0) return;

  if (state.batchDepth > 0) {
    for (const [articleId, snapshot] of ops) {
      state.pendingBatchOps.delete(articleId);
      state.pendingBatchOps.set(articleId, snapshot);
    }
    return;
  }

  if (
    state.entries.size === 0 ||
    state.deltaCount >= MAX_PROMPT_SNAPSHOT_DELTAS
  ) {
    compactStore(db, state, now);
    return;
  }

  const serializedDelta = JSON.stringify(ops);
  if (serializedDelta.length >= MAX_PROMPT_SNAPSHOT_DELTA_BYTES) {
    compactStore(db, state, now);
    return;
  }

  const deltaKey = `${AI_PROMPT_SNAPSHOT_DELTA_PREFIX}${String(
    state.nextDeltaSeq,
  ).padStart(8, '0')}`;
  const effectiveNow = Math.max(now, state.baseUpdatedAt);

  try {
    db.prepare(
      `INSERT INTO app_settings (key, value, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET
         value = excluded.value,
         updated_at = excluded.updated_at`,
    ).run(deltaKey, serializedDelta, effectiveNow);
    state.nextDeltaSeq += 1;
    state.deltaCount += 1;
  } catch (err) {
    invalidateInMemoryStoreState(db);
    throw err;
  }
}

/**
 * Coalesce multiple prompt-snapshot mutations executed inside `fn` (such as
 * per-article feed ingestion churn updates) into a single incremental delta
 * write on completion. If `fn` throws, in-memory cache state is invalidated so
 * rolled-back SQLite transactions never leak uncommitted entries.
 */
export function withBatchedPromptSnapshotWrites<T>(
  db: Database.Database,
  now: number,
  fn: () => T,
): T {
  const state = getStoreState(db);
  state.batchDepth += 1;
  try {
    const result = fn();
    state.batchDepth -= 1;
    if (state.batchDepth === 0 && state.pendingBatchOps.size > 0) {
      const ops: SnapshotDeltaOp[] = [...state.pendingBatchOps.entries()];
      state.pendingBatchOps.clear();
      persistDeltaOps(db, state, ops, now);
    }
    return result;
  } catch (err) {
    invalidateInMemoryStoreState(db);
    throw err;
  }
}

function areSnapshotsEqual(
  a: PersistedPromptSnapshot | undefined,
  b: PersistedPromptSnapshot,
): boolean {
  if (!a) return false;
  return (
    a.m === b.m &&
    a.c === b.c &&
    a.r === b.r &&
    a.p === b.p &&
    a.k === b.k &&
    (a.s ?? '') === (b.s ?? '') &&
    (a.u ?? null) === (b.u ?? null)
  );
}

export function recordPromptSnapshot(
  db: Database.Database,
  articleId: string,
  options: {
    metadataId: string;
    createdAt: number;
    revision: number;
    promptInput: NormalizedArticlePromptInput;
    rankingInput: NormalizedArticleRankingInput;
    modelScope?: PromptSnapshotModelScope | null;
    verifiedArticleUpdatedAt?: number | null;
  },
  now = Date.now(),
): void {
  const state = getStoreState(db);
  const { entries, verifiedSnapshots } = state;
  const effectiveModelScope =
    options.modelScope === undefined
      ? resolveConfiguredModelScope(db)
      : options.modelScope;
  const scopeKey = serializePromptSnapshotModelScope(effectiveModelScope);
  const hasVerifiedUpdatedAt =
    options.verifiedArticleUpdatedAt !== undefined &&
    options.verifiedArticleUpdatedAt !== null &&
    Number.isFinite(options.verifiedArticleUpdatedAt);
  const nextSnapshot: PersistedPromptSnapshot = {
    m: options.metadataId,
    c: options.createdAt,
    r: options.revision,
    p: hashNormalizedPromptInput(options.promptInput),
    k: hashNormalizedRankingInput(options.rankingInput),
    ...(scopeKey ? { s: scopeKey } : {}),
    ...(hasVerifiedUpdatedAt ? { u: options.verifiedArticleUpdatedAt! } : {}),
  };

  const updateVerification = () => {
    if (
      options.verifiedArticleUpdatedAt !== undefined &&
      options.verifiedArticleUpdatedAt !== null &&
      Number.isFinite(options.verifiedArticleUpdatedAt)
    ) {
      const prevVerified = verifiedSnapshots.get(articleId);
      const prevMax =
        prevVerified &&
        prevVerified.m === nextSnapshot.m &&
        prevVerified.c === nextSnapshot.c &&
        prevVerified.p === nextSnapshot.p
          ? prevVerified.maxVerifiedUpdatedAt
          : options.verifiedArticleUpdatedAt;
      verifiedSnapshots.set(articleId, {
        m: nextSnapshot.m,
        c: nextSnapshot.c,
        p: nextSnapshot.p,
        maxVerifiedUpdatedAt: Math.max(
          prevMax,
          options.verifiedArticleUpdatedAt,
        ),
      });
    } else {
      verifiedSnapshots.delete(articleId);
    }
  };

  const existing = entries.get(articleId);
  if (areSnapshotsEqual(existing, nextSnapshot)) {
    updateVerification();
    return;
  }

  const evictedKey = applyEntryUpsertInMemory(entries, articleId, nextSnapshot);
  if (evictedKey !== undefined) {
    verifiedSnapshots.delete(evictedKey);
  }
  updateVerification();

  const ops: SnapshotDeltaOp[] = [];
  if (evictedKey !== undefined) {
    ops.push([evictedKey, null]);
  }
  ops.push([articleId, nextSnapshot]);
  persistDeltaOps(db, state, ops, now);
}

export function hasTrackedPromptSnapshot(
  db: Database.Database,
  articleId: string,
): boolean {
  if (!articleId) return false;
  return getStoreState(db).entries.has(articleId);
}

/**
 * Update an existing tracked snapshot's prompt hash when feed reconciliation
 * intentionally updates `articles.summary` for live aggregator/comment churn
 * without invalidating ready AI metadata (`ignoreSummaryChurn`).
 */
export function refreshTrackedPromptSnapshotForIgnoredChurn(
  db: Database.Database,
  articleId: string,
  input: PromptEquivalenceInput,
  now = Date.now(),
  articleUpdatedAt?: number | null,
): void {
  const state = getStoreState(db);
  const existing = state.entries.get(articleId);
  if (!existing) return;
  const nextPromptHash = hashPromptEquivalenceInput(input);
  const hasArticleUpdatedAt =
    articleUpdatedAt !== undefined &&
    articleUpdatedAt !== null &&
    Number.isFinite(articleUpdatedAt);
  if (existing.p === nextPromptHash) {
    if (hasArticleUpdatedAt) {
      if (existing.u !== articleUpdatedAt) {
        const updated: PersistedPromptSnapshot = {
          ...existing,
          u: articleUpdatedAt!,
        };
        applyEntryUpsertInMemory(state.entries, articleId, updated);
        persistDeltaOps(db, state, [[articleId, updated]], now);
      }
      state.verifiedSnapshots.set(articleId, {
        m: existing.m,
        c: existing.c,
        p: existing.p,
        maxVerifiedUpdatedAt: articleUpdatedAt!,
      });
    }
    return;
  }
  const { u: _prevU, ...rest } = existing;
  const updated: PersistedPromptSnapshot = {
    ...rest,
    p: nextPromptHash,
    ...(hasArticleUpdatedAt ? { u: articleUpdatedAt! } : {}),
  };
  applyEntryUpsertInMemory(state.entries, articleId, updated);
  if (hasArticleUpdatedAt) {
    state.verifiedSnapshots.set(articleId, {
      m: updated.m,
      c: updated.c,
      p: updated.p,
      maxVerifiedUpdatedAt: articleUpdatedAt!,
    });
  } else {
    state.verifiedSnapshots.delete(articleId);
  }
  persistDeltaOps(db, state, [[articleId, updated]], now);
}

/**
 * Record the timestamp of a terminal ready-refresh failure on an existing
 * tracked prompt snapshot so pruning or removing failed job history does not
 * cause `didPromptChangeSinceLatestFailure` to prematurely clear
 * `analysis_error` when the article has not changed since the failure.
 */
export function recordReadyRefreshFailureWatermark(
  db: Database.Database,
  articleId: string,
  failedAt: number,
  now = failedAt,
): void {
  if (!articleId || !Number.isFinite(failedAt)) return;
  const state = getStoreState(db);
  const existing = state.entries.get(articleId);
  if (!existing) return;
  const nextFailedAt = Math.max(existing.f ?? 0, failedAt);
  if (existing.f === nextFailedAt) return;
  const updated: PersistedPromptSnapshot = {
    ...existing,
    f: nextFailedAt,
  };
  state.entries.set(articleId, updated);
  persistDeltaOps(db, state, [[articleId, updated]], now);
}

/**
 * Refresh an existing tracked snapshot's prompt and/or ranking hash when feed
 * ingestion mutates live aggregator/comment summary text that `ignoreSummaryChurn`
 * classifies as equivalent to the already-analyzed article body.
 */
export function refreshTrackedPromptSnapshotForEquivalentChurn(
  db: Database.Database,
  articleId: string,
  options: {
    metadataId: string;
    createdAt: number;
    promptInput?: PromptEquivalenceInput;
    rankingInput?: RankingEquivalenceInput;
    articleUpdatedAt?: number | null;
  },
  now = Date.now(),
): boolean {
  const state = getStoreState(db);
  const entry = state.entries.get(articleId);
  if (!entry) return false;
  if (entry.m !== options.metadataId || entry.c !== options.createdAt) {
    return false;
  }

  const nextPromptHash = options.promptInput
    ? hashPromptEquivalenceInput(options.promptInput)
    : entry.p;
  const nextRankingHash = options.rankingInput
    ? hashNormalizedRankingInput(
        normalizeArticleRankingInput(options.rankingInput),
      )
    : entry.k;
  const hasArticleUpdatedAt =
    options.articleUpdatedAt !== undefined &&
    options.articleUpdatedAt !== null &&
    Number.isFinite(options.articleUpdatedAt);
  if (nextPromptHash === entry.p && nextRankingHash === entry.k) {
    if (hasArticleUpdatedAt) {
      if (entry.u !== options.articleUpdatedAt) {
        const updated: PersistedPromptSnapshot = {
          ...entry,
          u: options.articleUpdatedAt!,
        };
        applyEntryUpsertInMemory(state.entries, articleId, updated);
        persistDeltaOps(db, state, [[articleId, updated]], now);
      }
      state.verifiedSnapshots.set(articleId, {
        m: entry.m,
        c: entry.c,
        p: entry.p,
        maxVerifiedUpdatedAt: options.articleUpdatedAt!,
      });
    }
    return false;
  }

  const { u: _prevU, ...rest } = entry;
  const updated: PersistedPromptSnapshot = {
    ...rest,
    p: nextPromptHash,
    k: nextRankingHash,
    ...(hasArticleUpdatedAt
      ? { u: options.articleUpdatedAt! }
      : nextPromptHash === entry.p && entry.u !== undefined
        ? { u: entry.u }
        : {}),
  };
  applyEntryUpsertInMemory(state.entries, articleId, updated);
  if (hasArticleUpdatedAt && options.promptInput) {
    state.verifiedSnapshots.set(articleId, {
      m: updated.m,
      c: updated.c,
      p: updated.p,
      maxVerifiedUpdatedAt: options.articleUpdatedAt!,
    });
  } else if (nextPromptHash !== entry.p) {
    state.verifiedSnapshots.delete(articleId);
  }
  persistDeltaOps(db, state, [[articleId, updated]], now);
  return true;
}

export function readPersistedPromptSnapshotForRow(
  db: Database.Database,
  articleId: string,
  options: {
    metadataId: string;
    createdAt: number;
  },
): PersistedPromptSnapshot | null {
  const { entries } = getStoreState(db);
  const entry = entries.get(articleId);
  if (!entry) return null;
  if (entry.m !== options.metadataId || entry.c !== options.createdAt) {
    return null;
  }
  return entry;
}

export function hasMatchingPersistedPromptSnapshot(
  db: Database.Database,
  articleId: string,
  row: {
    metadataId: string;
    metadataCreatedAt: number;
    title?: string | null;
    author?: string | null;
    categories?: readonly string[] | string | null;
    summary?: string | null;
    content?: string | null;
  },
): boolean {
  const snapshot = readPersistedPromptSnapshotForRow(db, articleId, {
    metadataId: row.metadataId,
    createdAt: row.metadataCreatedAt,
  });
  if (
    !isSnapshotCompatibleWithScopeAndRevision(snapshot, {
      revision: getAiConfigRevision(db),
      modelScope: resolveConfiguredModelScope(db),
      allowSameScopeAcrossRevisions: true,
    })
  ) {
    return false;
  }
  return (
    snapshot.p ===
    hashPromptEquivalenceInput({
      title: row.title,
      author: row.author,
      categories: row.categories,
      summary: row.summary,
      content: row.content,
    })
  );
}

export function isSnapshotCompatibleWithScopeAndRevision(
  entry: PersistedPromptSnapshot | null,
  options: {
    revision: number;
    modelScope?: PromptSnapshotModelScope | null;
    allowSameScopeAcrossRevisions?: boolean;
  },
): entry is PersistedPromptSnapshot {
  const currentScopeKey = serializePromptSnapshotModelScope(options.modelScope);
  if (!entry) return false;
  const entryScopeKey = entry.s || '';
  if (entryScopeKey !== currentScopeKey) return false;
  if (entry.r === options.revision) return true;
  return Boolean(
    options.allowSameScopeAcrossRevisions && currentScopeKey.length > 0,
  );
}

export function readVerifiedPromptSnapshot(
  db: Database.Database,
  articleId: string,
  options: {
    metadataId: string;
    createdAt: number;
    revision: number;
    modelScope?: PromptSnapshotModelScope | null;
    allowSameScopeAcrossRevisions?: boolean;
  },
): { promptHash: string; rankingHash: string } | null {
  const entry = readPersistedPromptSnapshotForRow(db, articleId, options);
  if (
    !isSnapshotCompatibleWithScopeAndRevision(entry, {
      revision: options.revision,
      modelScope: options.modelScope,
      allowSameScopeAcrossRevisions: options.allowSameScopeAcrossRevisions,
    })
  ) {
    return null;
  }
  return {
    promptHash: entry.p,
    rankingHash: entry.k,
  };
}

function isReadonlyStringArray(
  value: readonly string[] | MarkChangedPromptsStaleOptions | undefined,
): value is readonly string[] {
  return Array.isArray(value);
}

/**
 * Inspect tracked `'ready'` AI metadata rows whose `processed_at` is still set
 * and mark `processed_at = NULL` (keeping `analysis_status = 'ready'` so
 * last-good metadata stays readable) whenever the underlying article's prompt
 * input has diverged from the persisted prompt hash (for example, after a
 * content edit while AI processing was disabled). Also prunes orphaned entries.
 */
export function markTrackedReadyRowsWithChangedPromptsStale(
  db = getDb(),
  now = Date.now(),
  scope?: readonly string[] | MarkChangedPromptsStaleOptions,
): number {
  const state = getStoreState(db);
  const { entries, verifiedSnapshots } = state;
  if (entries.size === 0) return 0;

  const rawArticleIds = isReadonlyStringArray(scope)
    ? scope
    : scope?.articleIds;
  const rawFeedIds = isReadonlyStringArray(scope) ? undefined : scope?.feedIds;
  const hasArticleFilter = rawArticleIds !== undefined;
  const hasFeedFilter = rawFeedIds !== undefined;

  const targetIdSet = new Set(
    (rawArticleIds ?? []).map((id) => id.trim()).filter(Boolean),
  );
  const feedIdList = hasFeedFilter
    ? [...new Set((rawFeedIds ?? []).map((id) => id.trim()).filter(Boolean))]
    : [];

  if (hasArticleFilter && targetIdSet.size === 0) return 0;
  if (hasFeedFilter && feedIdList.length === 0) return 0;

  const candidateIds = hasArticleFilter
    ? [...targetIdSet].filter((id) => entries.has(id))
    : [...entries.keys()];
  if (candidateIds.length === 0) return 0;

  const seenIds = new Set<string>();
  const staleArticleIds: string[] = [];
  const clearedFailedReadyIds: string[] = [];
  const deltaOps: SnapshotDeltaOp[] = [];
  let selectLatestFailedJobStmt: ReturnType<typeof db.prepare> | null = null;
  let selectLatestCrawlUpgradeStmt: ReturnType<typeof db.prepare> | null = null;
  const readLatestCrawlUpgradeAt = (articleId: string): number => {
    selectLatestCrawlUpgradeStmt ??= db.prepare(
      `SELECT MAX(COALESCE(completed_at, created_at, 0)) AS upgraded_at
       FROM jobs
       WHERE type = 'article_crawl'
         AND status = 'completed'
         AND CASE
               WHEN json_valid(payload) = 1
               THEN json_extract(payload, '$.articleId')
             END = ?
         AND CASE
               WHEN json_valid(result) = 1
               THEN json_extract(result, '$.upgraded')
             END = 1
         AND COALESCE(
               CASE
                 WHEN json_valid(result) = 1
                 THEN json_extract(result, '$.promptUnchanged')
               END,
               0
             ) != 1`,
    );
    const row = selectLatestCrawlUpgradeStmt.get(articleId) as
      { upgraded_at: number | null } | undefined;
    return typeof row?.upgraded_at === 'number' &&
      Number.isFinite(row.upgraded_at)
      ? row.upgraded_at
      : 0;
  };
  const didPromptChangeSinceLatestFailure = (
    articleId: string,
    currentHash: string,
    snapshot: PersistedPromptSnapshot,
    articleUpdatedAt: number | null,
  ): boolean => {
    selectLatestFailedJobStmt ??= db.prepare(
      `SELECT CASE
                WHEN json_valid(result) = 1
                THEN json_extract(result, '$.promptHash')
              END AS prompt_hash,
              CASE
                WHEN json_valid(result) = 1
                THEN json_extract(result, '$.identityUnavailable')
              END AS identity_unavailable,
              COALESCE(completed_at, created_at, 0) AS failed_at
       FROM jobs
       WHERE type = 'ai_process'
         AND status = 'failed'
         AND CASE
               WHEN json_valid(payload) = 1
               THEN json_extract(payload, '$.articleId')
             END = ?
       ORDER BY COALESCE(completed_at, created_at) DESC, rowid DESC
       LIMIT 1`,
    );
    const failedJob = selectLatestFailedJobStmt.get(articleId) as
      | {
          prompt_hash: string | null;
          identity_unavailable: number | boolean | null;
          failed_at: number;
        }
      | undefined;
    if (
      failedJob?.identity_unavailable === 1 ||
      failedJob?.identity_unavailable === true
    ) {
      return currentHash !== snapshot.p;
    }
    if (failedJob?.prompt_hash) {
      return currentHash !== failedJob.prompt_hash;
    }
    if (failedJob) {
      const updatedAfterFailure =
        articleUpdatedAt !== null &&
        Number.isFinite(articleUpdatedAt) &&
        articleUpdatedAt > failedJob.failed_at;
      if (updatedAfterFailure) {
        return true;
      }
      return readLatestCrawlUpgradeAt(articleId) > failedJob.failed_at;
    }
    if (currentHash === snapshot.p) {
      return false;
    }
    const latestCrawlUpgradeAt = readLatestCrawlUpgradeAt(articleId);
    if (snapshot.f !== undefined) {
      const updatedAfterFailure =
        articleUpdatedAt !== null &&
        Number.isFinite(articleUpdatedAt) &&
        articleUpdatedAt > snapshot.f;
      if (updatedAfterFailure || latestCrawlUpgradeAt > snapshot.f) {
        const clearedWatermark: PersistedPromptSnapshot = { ...snapshot };
        delete clearedWatermark.f;
        entries.set(articleId, clearedWatermark);
        deltaOps.push([articleId, clearedWatermark]);
        return true;
      }
      return false;
    }
    const watermark = Math.max(
      snapshot.c,
      articleUpdatedAt !== null && Number.isFinite(articleUpdatedAt)
        ? articleUpdatedAt
        : 0,
      latestCrawlUpgradeAt,
    );
    const withWatermark: PersistedPromptSnapshot = {
      ...snapshot,
      f: watermark,
    };
    entries.set(articleId, withWatermark);
    deltaOps.push([articleId, withWatermark]);
    return false;
  };

  if (hasArticleFilter) {
    const scopedRows = (
      hasFeedFilter
        ? db
            .prepare(
              `SELECT a.id AS article_id,
                      a.updated_at,
                      a.title,
                      a.author,
                      a.categories,
                      a.summary,
                      a.content,
                      a.read,
                      a.saved,
                      a.hidden,
                      am.id AS metadata_id,
                      am.created_at AS metadata_created_at,
                      am.analysis_status,
                      am.analysis_error,
                      am.processed_at
               FROM articles a
               JOIN article_ai_metadata am ON am.article_id = a.id
               WHERE a.id IN (SELECT value FROM json_each(?))
                 AND a.feed_id IN (SELECT value FROM json_each(?))`,
            )
            .all(JSON.stringify(candidateIds), JSON.stringify(feedIdList))
        : db
            .prepare(
              `SELECT a.id AS article_id,
                      a.updated_at,
                      a.title,
                      a.author,
                      a.categories,
                      a.summary,
                      a.content,
                      a.read,
                      a.saved,
                      a.hidden,
                      am.id AS metadata_id,
                      am.created_at AS metadata_created_at,
                      am.analysis_status,
                      am.analysis_error,
                      am.processed_at
               FROM articles a
               JOIN article_ai_metadata am ON am.article_id = a.id
               WHERE a.id IN (SELECT value FROM json_each(?))`,
            )
            .all(JSON.stringify(candidateIds))
    ) as Array<{
      article_id: string;
      updated_at: number | null;
      title: string | null;
      author: string | null;
      categories: string | null;
      summary: string | null;
      content: string | null;
      read: number | null;
      saved: number | null;
      hidden: number | null;
      metadata_id: string;
      metadata_created_at: number;
      analysis_status: string | null;
      analysis_error: string | null;
      processed_at: number | null;
    }>;

    for (const row of scopedRows) {
      seenIds.add(row.article_id);
      const snapshot = entries.get(row.article_id);
      if (!snapshot) continue;
      if (
        snapshot.m !== row.metadata_id ||
        snapshot.c !== row.metadata_created_at
      ) {
        entries.delete(row.article_id);
        verifiedSnapshots.delete(row.article_id);
        deltaOps.push([row.article_id, null]);
        continue;
      }

      const eligibleForBackgroundRefresh =
        (!row.hidden || Boolean(row.saved)) &&
        (!row.read || Boolean(row.saved) || targetIdSet.has(row.article_id));
      if (!eligibleForBackgroundRefresh || row.analysis_status !== 'ready') {
        continue;
      }
      if (row.processed_at == null) {
        if (
          Boolean(row.analysis_error?.trim()) &&
          hasArticleAnalysisText(row.summary, row.content)
        ) {
          const currentHash = hashPromptEquivalenceInput({
            title: row.title,
            author: row.author,
            categories: row.categories,
            summary: row.summary,
            content: row.content,
          });
          if (
            didPromptChangeSinceLatestFailure(
              row.article_id,
              currentHash,
              snapshot,
              row.updated_at,
            )
          ) {
            verifiedSnapshots.delete(row.article_id);
            clearedFailedReadyIds.push(row.article_id);
          }
        }
        continue;
      }

      const verified = verifiedSnapshots.get(row.article_id);
      if (
        verified !== undefined &&
        verified.m === snapshot.m &&
        verified.c === snapshot.c &&
        verified.p === snapshot.p &&
        snapshot.u !== undefined &&
        row.updated_at !== null &&
        Number.isFinite(row.updated_at) &&
        row.updated_at === snapshot.u
      ) {
        continue;
      }

      if (!hasArticleAnalysisText(row.summary, row.content)) {
        if (row.updated_at !== null && Number.isFinite(row.updated_at)) {
          if (snapshot.u !== row.updated_at) {
            entries.set(row.article_id, { ...snapshot, u: row.updated_at });
          }
          verifiedSnapshots.set(row.article_id, {
            m: snapshot.m,
            c: snapshot.c,
            p: snapshot.p,
            maxVerifiedUpdatedAt: row.updated_at,
          });
        }
        continue;
      }

      const currentHash = hashPromptEquivalenceInput({
        title: row.title,
        author: row.author,
        categories: row.categories,
        summary: row.summary,
        content: row.content,
      });
      if (currentHash !== snapshot.p) {
        verifiedSnapshots.delete(row.article_id);
        staleArticleIds.push(row.article_id);
      } else if (row.updated_at !== null && Number.isFinite(row.updated_at)) {
        if (snapshot.u !== row.updated_at) {
          entries.set(row.article_id, { ...snapshot, u: row.updated_at });
        }
        verifiedSnapshots.set(row.article_id, {
          m: snapshot.m,
          c: snapshot.c,
          p: snapshot.p,
          maxVerifiedUpdatedAt: row.updated_at,
        });
      }
    }

    if (!hasFeedFilter) {
      for (const candidateId of candidateIds) {
        if (!seenIds.has(candidateId)) {
          entries.delete(candidateId);
          verifiedSnapshots.delete(candidateId);
          deltaOps.push([candidateId, null]);
        }
      }
    }
  } else {
    // Phase 1: Inspect lightweight timestamps, visibility flags, and metadata IDs
    // without loading full HTML `summary` or `content` columns.
    const metaRows = (
      hasFeedFilter
        ? db
            .prepare(
              `SELECT a.id AS article_id,
                      a.updated_at,
                      a.read,
                      a.saved,
                      a.hidden,
                      am.id AS metadata_id,
                      am.created_at AS metadata_created_at,
                      am.analysis_status,
                      am.analysis_error,
                      am.processed_at
               FROM articles a
               JOIN article_ai_metadata am ON am.article_id = a.id
               WHERE a.id IN (SELECT value FROM json_each(?))
                 AND a.feed_id IN (SELECT value FROM json_each(?))`,
            )
            .all(JSON.stringify(candidateIds), JSON.stringify(feedIdList))
        : db
            .prepare(
              `SELECT a.id AS article_id,
                      a.updated_at,
                      a.read,
                      a.saved,
                      a.hidden,
                      am.id AS metadata_id,
                      am.created_at AS metadata_created_at,
                      am.analysis_status,
                      am.analysis_error,
                      am.processed_at
               FROM articles a
               JOIN article_ai_metadata am ON am.article_id = a.id
               WHERE a.id IN (SELECT value FROM json_each(?))`,
            )
            .all(JSON.stringify(candidateIds))
    ) as Array<{
      article_id: string;
      updated_at: number | null;
      read: number | null;
      saved: number | null;
      hidden: number | null;
      metadata_id: string;
      metadata_created_at: number;
      analysis_status: string | null;
      analysis_error: string | null;
      processed_at: number | null;
    }>;

    const needsContentCheckIds: string[] = [];
    const failedReadyCheckIds = new Set<string>();

    for (const row of metaRows) {
      seenIds.add(row.article_id);
      const snapshot = entries.get(row.article_id);
      if (!snapshot) continue;
      if (
        snapshot.m !== row.metadata_id ||
        snapshot.c !== row.metadata_created_at
      ) {
        entries.delete(row.article_id);
        verifiedSnapshots.delete(row.article_id);
        deltaOps.push([row.article_id, null]);
        continue;
      }

      const eligibleForBackgroundRefresh =
        (!row.hidden || Boolean(row.saved)) &&
        (!row.read || Boolean(row.saved) || targetIdSet.has(row.article_id));
      if (!eligibleForBackgroundRefresh || row.analysis_status !== 'ready') {
        continue;
      }
      if (row.processed_at == null) {
        if (row.analysis_error?.trim()) {
          needsContentCheckIds.push(row.article_id);
          failedReadyCheckIds.add(row.article_id);
        }
        continue;
      }

      const verified = verifiedSnapshots.get(row.article_id);
      const matchesWatermark =
        verified !== undefined &&
        verified.m === snapshot.m &&
        verified.c === snapshot.c &&
        verified.p === snapshot.p &&
        snapshot.u !== undefined &&
        row.updated_at !== null &&
        Number.isFinite(row.updated_at) &&
        row.updated_at === snapshot.u;
      if (!matchesWatermark) {
        needsContentCheckIds.push(row.article_id);
      }
    }

    // Only prune missing rows when no feed filter excluded other feeds' rows.
    if (!hasFeedFilter) {
      for (const candidateId of candidateIds) {
        if (!seenIds.has(candidateId)) {
          entries.delete(candidateId);
          verifiedSnapshots.delete(candidateId);
          deltaOps.push([candidateId, null]);
        }
      }
    }

    if (needsContentCheckIds.length > 0) {
      const contentRows = db
        .prepare(
          `SELECT a.id AS article_id,
                  a.updated_at,
                  a.title,
                  a.author,
                  a.categories,
                  a.summary,
                  a.content
           FROM articles a
           WHERE a.id IN (SELECT value FROM json_each(?))`,
        )
        .all(JSON.stringify(needsContentCheckIds)) as Array<{
        article_id: string;
        updated_at: number | null;
        title: string | null;
        author: string | null;
        categories: string | null;
        summary: string | null;
        content: string | null;
      }>;

      for (const row of contentRows) {
        const snapshot = entries.get(row.article_id);
        if (!snapshot) continue;
        if (failedReadyCheckIds.has(row.article_id)) {
          if (hasArticleAnalysisText(row.summary, row.content)) {
            const currentHash = hashPromptEquivalenceInput({
              title: row.title,
              author: row.author,
              categories: row.categories,
              summary: row.summary,
              content: row.content,
            });
            if (
              didPromptChangeSinceLatestFailure(
                row.article_id,
                currentHash,
                snapshot,
                row.updated_at,
              )
            ) {
              verifiedSnapshots.delete(row.article_id);
              clearedFailedReadyIds.push(row.article_id);
            }
          }
          continue;
        }
        if (!hasArticleAnalysisText(row.summary, row.content)) {
          if (row.updated_at !== null && Number.isFinite(row.updated_at)) {
            if (snapshot.u !== row.updated_at) {
              entries.set(row.article_id, {
                ...snapshot,
                u: row.updated_at,
              });
            }
            verifiedSnapshots.set(row.article_id, {
              m: snapshot.m,
              c: snapshot.c,
              p: snapshot.p,
              maxVerifiedUpdatedAt: row.updated_at,
            });
          }
          continue;
        }
        const currentHash = hashPromptEquivalenceInput({
          title: row.title,
          author: row.author,
          categories: row.categories,
          summary: row.summary,
          content: row.content,
        });
        if (currentHash !== snapshot.p) {
          verifiedSnapshots.delete(row.article_id);
          staleArticleIds.push(row.article_id);
        } else if (row.updated_at !== null && Number.isFinite(row.updated_at)) {
          if (snapshot.u !== row.updated_at) {
            entries.set(row.article_id, {
              ...snapshot,
              u: row.updated_at,
            });
          }
          verifiedSnapshots.set(row.article_id, {
            m: snapshot.m,
            c: snapshot.c,
            p: snapshot.p,
            maxVerifiedUpdatedAt: row.updated_at,
          });
        }
      }
    }
  }

  let newlyStaleCount = 0;
  if (staleArticleIds.length > 0) {
    // Exhausted mid-flight prompt mismatches already settled the last-good row.
    const result = db
      .prepare(
        `UPDATE article_ai_metadata
       SET analysis_error = '',
           processed_at = NULL
       WHERE article_id IN (SELECT value FROM json_each(?))
         AND analysis_status = 'ready'
         AND NOT EXISTS (
           SELECT 1
           FROM jobs j
           WHERE j.type = 'ai_process'
             AND j.status = 'failed'
             AND instr(j.error_message, 'Article content changed while AI analysis was running') > 0
             AND CASE WHEN json_valid(j.payload) = 1
                      THEN j.payload ->> '$.articleId' END = article_ai_metadata.article_id
             AND COALESCE(j.completed_at, j.created_at) >= article_ai_metadata.processed_at
             AND COALESCE(
               (SELECT a.updated_at
                FROM articles a
                WHERE a.id = article_ai_metadata.article_id),
               0
             ) <= COALESCE(j.completed_at, j.created_at)
         )`,
      )
      .run(JSON.stringify(staleArticleIds));
    newlyStaleCount = result.changes;
  }

  if (clearedFailedReadyIds.length > 0) {
    const cleared = db
      .prepare(
        `UPDATE article_ai_metadata
         SET analysis_error = ''
         WHERE article_id IN (SELECT value FROM json_each(?))
           AND analysis_status = 'ready'
           AND processed_at IS NULL
           AND COALESCE(analysis_error, '') != ''`,
      )
      .run(JSON.stringify(clearedFailedReadyIds));
    newlyStaleCount += cleared.changes;
  }

  if (deltaOps.length > 0) {
    persistDeltaOps(db, state, deltaOps, now);
  }

  return newlyStaleCount;
}

export function clearPersistedPromptSnapshots(db = getDb()): void {
  const state = memoryStores.get(db);
  if (state) {
    state.entries.clear();
    state.verifiedSnapshots.clear();
    state.pendingBatchOps.clear();
    state.baseUpdatedAt = 0;
    state.deltaCount = 0;
    state.nextDeltaSeq = 1;
    state.batchDepth = 0;
    state.hydrated = true;
  }
  db.prepare(
    `DELETE FROM app_settings
     WHERE key = ?
        OR (key >= ? AND key < ?)`,
  ).run(
    AI_PROMPT_SNAPSHOTS_SETTING,
    AI_PROMPT_SNAPSHOT_DELTA_PREFIX,
    AI_PROMPT_SNAPSHOT_DELTA_UPPER,
  );
}

/**
 * Drop all in-process prompt snapshot caches without touching SQLite so tests
 * can deterministically simulate a server/worker process restart.
 */
export function resetInMemoryPromptSnapshots(): void {
  memoryStores = new WeakMap<Database.Database, SnapshotStoreState>();
}
