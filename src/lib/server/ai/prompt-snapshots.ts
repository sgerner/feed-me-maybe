import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import { getDb } from '#lib/server/db/index.ts';
import {
  hasArticleAnalysisText,
  normalizeArticlePromptInput,
  normalizeArticleRankingInput,
  type NormalizedArticlePromptInput,
  type NormalizedArticleRankingInput,
  type PromptEquivalenceInput,
  type RankingEquivalenceInput,
} from './prompts';

export const AI_PROMPT_SNAPSHOTS_SETTING = 'ai_prompt_snapshots';
const MAX_PROMPT_SNAPSHOTS = 2000;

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
};

export function serializePromptSnapshotModelScope(
  scope?: PromptSnapshotModelScope | null,
): string {
  const providerId = scope?.providerId?.trim() || '';
  const modelId = scope?.modelId?.trim() || '';
  const customBaseUrl = (scope?.customBaseUrl ?? '').trim().replace(/\/+$/, '');
  if (!providerId && !modelId && !customBaseUrl) return '';
  return `${providerId}\n${modelId}\n${customBaseUrl}`;
}

type SnapshotStoreState = {
  hydrated: boolean;
  entries: Map<string, PersistedPromptSnapshot>;
};

let memoryStores = new WeakMap<Database.Database, SnapshotStoreState>();

export function hashNormalizedPromptInput(
  input: NormalizedArticlePromptInput,
): string {
  // Hash canonical content/metadata prompt fields excluding wall-clock `age`
  // bucket drift so a valid analysis remains reusable across day boundaries.
  const canonical = JSON.stringify([
    input.title,
    input.author,
    input.categories,
    input.summary,
    input.content,
  ]);
  return crypto
    .createHash('sha256')
    .update(canonical)
    .digest('hex')
    .slice(0, 32);
}

export function hashPromptEquivalenceInput(
  input: PromptEquivalenceInput,
): string {
  return hashNormalizedPromptInput(
    normalizeArticlePromptInput({
      title: input.title,
      author: input.author,
      categories: input.categories,
      summary: input.summary,
      content: input.content,
    }),
  );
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
    (candidate.s === undefined || typeof candidate.s === 'string')
  );
}

function getHydratedStore(
  db: Database.Database,
): Map<string, PersistedPromptSnapshot> {
  let state = memoryStores.get(db);
  if (!state) {
    state = { hydrated: false, entries: new Map() };
    memoryStores.set(db, state);
  }
  if (state.hydrated) return state.entries;

  state.hydrated = true;
  const row = db
    .prepare('SELECT value FROM app_settings WHERE key = ?')
    .get(AI_PROMPT_SNAPSHOTS_SETTING) as { value: string | null } | undefined;
  if (!row?.value) return state.entries;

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
  return state.entries;
}

function persistStore(
  db: Database.Database,
  entries: Map<string, PersistedPromptSnapshot>,
  now = Date.now(),
): void {
  if (entries.size === 0) {
    db.prepare('DELETE FROM app_settings WHERE key = ?').run(
      AI_PROMPT_SNAPSHOTS_SETTING,
    );
    return;
  }
  const serialized = JSON.stringify(Object.fromEntries(entries));
  db.prepare(
    `INSERT INTO app_settings (key, value, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET
       value = excluded.value,
       updated_at = excluded.updated_at`,
  ).run(AI_PROMPT_SNAPSHOTS_SETTING, serialized, now);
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
  },
  now = Date.now(),
): void {
  const entries = getHydratedStore(db);
  if (!entries.has(articleId) && entries.size >= MAX_PROMPT_SNAPSHOTS) {
    const oldestKey = entries.keys().next().value;
    if (oldestKey !== undefined) {
      entries.delete(oldestKey);
    }
  }
  const scopeKey = serializePromptSnapshotModelScope(options.modelScope);
  entries.delete(articleId);
  entries.set(articleId, {
    m: options.metadataId,
    c: options.createdAt,
    r: options.revision,
    p: hashNormalizedPromptInput(options.promptInput),
    k: hashNormalizedRankingInput(options.rankingInput),
    ...(scopeKey ? { s: scopeKey } : {}),
  });
  persistStore(db, entries, now);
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
): void {
  const entries = getHydratedStore(db);
  const existing = entries.get(articleId);
  if (!existing) return;
  const nextPromptHash = hashPromptEquivalenceInput(input);
  if (existing.p === nextPromptHash) return;
  entries.set(articleId, {
    ...existing,
    p: nextPromptHash,
  });
  persistStore(db, entries, now);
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
  },
  now = Date.now(),
): boolean {
  const entries = getHydratedStore(db);
  const entry = entries.get(articleId);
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
  if (nextPromptHash === entry.p && nextRankingHash === entry.k) {
    return false;
  }

  entry.p = nextPromptHash;
  entry.k = nextRankingHash;
  persistStore(db, entries, now);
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
  const entries = getHydratedStore(db);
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
  if (!snapshot) return false;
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
  articleIds?: readonly string[],
): number {
  const entries = getHydratedStore(db);
  if (entries.size === 0) return 0;

  const targetIdSet = new Set(
    (articleIds ?? []).map((id) => id.trim()).filter(Boolean),
  );
  const trackedIds = [...entries.keys()];
  const rows = db
    .prepare(
      `SELECT a.id AS article_id,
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
              am.processed_at
       FROM articles a
       JOIN article_ai_metadata am ON am.article_id = a.id
       WHERE a.id IN (SELECT value FROM json_each(?))`,
    )
    .all(JSON.stringify(trackedIds)) as Array<{
    article_id: string;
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
    processed_at: number | null;
  }>;

  const seenIds = new Set<string>();
  const staleArticleIds: string[] = [];
  let storeMutated = false;

  for (const row of rows) {
    seenIds.add(row.article_id);
    const snapshot = entries.get(row.article_id);
    if (!snapshot) continue;
    if (
      snapshot.m !== row.metadata_id ||
      snapshot.c !== row.metadata_created_at
    ) {
      entries.delete(row.article_id);
      storeMutated = true;
      continue;
    }
    const eligibleForBackgroundRefresh =
      (!row.hidden || Boolean(row.saved)) &&
      (!row.read || Boolean(row.saved) || targetIdSet.has(row.article_id));
    if (
      eligibleForBackgroundRefresh &&
      row.analysis_status === 'ready' &&
      row.processed_at != null &&
      hasArticleAnalysisText(row.summary, row.content)
    ) {
      const currentHash = hashPromptEquivalenceInput({
        title: row.title,
        author: row.author,
        categories: row.categories,
        summary: row.summary,
        content: row.content,
      });
      if (currentHash !== snapshot.p) {
        staleArticleIds.push(row.article_id);
      }
    }
  }

  for (const trackedId of trackedIds) {
    if (!seenIds.has(trackedId)) {
      entries.delete(trackedId);
      storeMutated = true;
    }
  }

  if (staleArticleIds.length > 0) {
    db.prepare(
      `UPDATE article_ai_metadata
       SET analysis_error = '',
           processed_at = NULL
       WHERE article_id IN (SELECT value FROM json_each(?))
         AND analysis_status = 'ready'`,
    ).run(JSON.stringify(staleArticleIds));
  }

  if (storeMutated) {
    persistStore(db, entries, now);
  }

  return staleArticleIds.length;
}

export function clearPersistedPromptSnapshots(db = getDb()): void {
  const state = memoryStores.get(db);
  if (state) {
    state.entries.clear();
    state.hydrated = true;
  }
  db.prepare('DELETE FROM app_settings WHERE key = ?').run(
    AI_PROMPT_SNAPSHOTS_SETTING,
  );
}

/**
 * Drop all in-process prompt snapshot caches without touching SQLite so tests
 * can deterministically simulate a server/worker process restart.
 */
export function resetInMemoryPromptSnapshots(): void {
  memoryStores = new WeakMap<Database.Database, SnapshotStoreState>();
}
