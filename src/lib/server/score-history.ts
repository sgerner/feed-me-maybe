import type Database from 'better-sqlite3';
import { getDb } from '#lib/server/db/index.ts';
import { getScoreHistoryWatermark } from '#lib/server/state-revision.ts';

export type ScoreChangeReason =
  | ''
  | 'open'
  | 'read'
  | 'unread'
  | 'thumbs_up'
  | 'boost'
  | 'save'
  | 'thumbs_down'
  | 'hide'
  | 'hide_on_open'
  | 'reversal'
  | 'preference'
  | 'background';

export type ScoreMutationContext = {
  reason: ScoreChangeReason;
  baseWatermark: number;
  triggerArticleId?: string | null;
  suppressed?: boolean;
};

const SELECT_CHUNK_SIZE = 400;
const INSERT_CHUNK_SIZE = 150;

const contextStack: ScoreMutationContext[] = [];

export function computeEffectiveArticleScore(
  heuristicScore: number | null | undefined,
  combinedScore: number | null | undefined,
): number {
  const combined =
    combinedScore != null &&
    Number.isFinite(combinedScore) &&
    combinedScore !== 0
      ? Number(combinedScore)
      : null;
  if (combined !== null) return combined;
  return heuristicScore != null && Number.isFinite(heuristicScore)
    ? Number(heuristicScore)
    : 0;
}

export function getActiveScoreMutationContext():
  ScoreMutationContext | undefined {
  return contextStack.at(-1);
}

/**
 * Executes a synchronous score-updating block within a shared watermark/reason
 * context so multi-step operations (such as clearing `combined_score` on cohort
 * siblings and then recomputing `heuristic_score`) stamp a consistent
 * `base_watermark`, `reason`, and `trigger_article_id`.
 */
export function withScoreMutationContext<T>(
  input: {
    db?: Database.Database;
    reason: ScoreChangeReason;
    triggerArticleId?: string | null;
  },
  fn: () => T,
): T {
  const parent = contextStack.at(-1);
  if (parent?.suppressed) {
    return fn();
  }
  const db = input.db ?? getDb();
  const baseWatermark = parent?.baseWatermark ?? getScoreHistoryWatermark(db);
  contextStack.push({
    reason: input.reason || parent?.reason || '',
    baseWatermark,
    triggerArticleId:
      input.triggerArticleId !== undefined
        ? input.triggerArticleId
        : (parent?.triggerArticleId ?? null),
  });
  try {
    return fn();
  } finally {
    contextStack.pop();
  }
}

/**
 * Suppresses score-history logging while scoring brand-new articles during
 * initial feed ingestion (whose `fetched_at` is already newer than any prior
 * pagination snapshot), keeping active pagination sessions on the fast path.
 */
export function withScoreHistorySuppressed<T>(fn: () => T): T {
  contextStack.push({
    reason: '',
    baseWatermark: 0,
    suppressed: true,
  });
  try {
    return fn();
  } finally {
    contextStack.pop();
  }
}

export function captureEffectiveScores(
  db: Database.Database,
  articleIds: readonly string[],
): Map<string, number> {
  const result = new Map<string, number>();
  const active = contextStack.at(-1);
  if (active?.suppressed) return result;

  const uniqueIds = [...new Set(articleIds.filter(Boolean))];
  if (uniqueIds.length === 0) return result;

  for (let offset = 0; offset < uniqueIds.length; offset += SELECT_CHUNK_SIZE) {
    const chunk = uniqueIds.slice(offset, offset + SELECT_CHUNK_SIZE);
    const placeholders = chunk.map(() => '?').join(', ');
    const rows = db
      .prepare(
        `SELECT id,
                COALESCE(NULLIF(combined_score, 0), heuristic_score, 0) AS effective_score
         FROM articles
         WHERE id IN (${placeholders})`,
      )
      .all(...chunk) as Array<{ id: string; effective_score: number }>;
    for (const row of rows) {
      result.set(row.id, Number(row.effective_score ?? 0));
    }
  }
  return result;
}

export function captureAllEffectiveScores(
  db: Database.Database,
): Map<string, number> {
  const result = new Map<string, number>();
  const active = contextStack.at(-1);
  if (active?.suppressed) return result;

  const rows = db
    .prepare(
      `SELECT id,
              COALESCE(NULLIF(combined_score, 0), heuristic_score, 0) AS effective_score
       FROM articles`,
    )
    .all() as Array<{ id: string; effective_score: number }>;
  for (const row of rows) {
    result.set(row.id, Number(row.effective_score ?? 0));
  }
  return result;
}

export function recordScoreChangesFromBeforeMap(
  db: Database.Database,
  beforeScores: ReadonlyMap<string, number>,
  options: {
    reason?: ScoreChangeReason;
    triggerArticleId?: string | null;
    now?: number;
    afterScores?: ReadonlyMap<string, number>;
  } = {},
): number {
  const active = contextStack.at(-1);
  if (active?.suppressed || beforeScores.size === 0) return 0;

  const afterScores =
    options.afterScores ?? captureEffectiveScores(db, [...beforeScores.keys()]);
  const deltas: Array<{
    articleId: string;
    beforeScore: number;
    afterScore: number;
  }> = [];

  for (const [articleId, beforeScore] of beforeScores.entries()) {
    const afterScore = afterScores.get(articleId);
    if (afterScore === undefined || beforeScore === afterScore) continue;
    deltas.push({ articleId, beforeScore, afterScore });
  }

  if (deltas.length === 0) return 0;

  const baseWatermark = active?.baseWatermark ?? getScoreHistoryWatermark(db);
  const reason = active?.reason || options.reason || '';
  const triggerArticleId =
    active?.triggerArticleId !== undefined
      ? active.triggerArticleId
      : (options.triggerArticleId ?? null);
  const createdAt = options.now ?? Date.now();

  for (let offset = 0; offset < deltas.length; offset += INSERT_CHUNK_SIZE) {
    const chunk = deltas.slice(offset, offset + INSERT_CHUNK_SIZE);
    const valuesSql = chunk.map(() => '(?, ?, ?, ?, ?, ?, ?)').join(', ');
    const params: Array<string | number | null> = [];
    for (const delta of chunk) {
      params.push(
        delta.articleId,
        delta.beforeScore,
        delta.afterScore,
        baseWatermark,
        reason,
        triggerArticleId,
        createdAt,
      );
    }
    db.prepare(
      `INSERT INTO article_score_history (
         article_id, before_score, after_score, base_watermark, reason, trigger_article_id, created_at
       ) VALUES ${valuesSql}`,
    ).run(...params);
  }
  return deltas.length;
}

/**
 * Resolves the pre-open `article_score_history` watermark for an article after
 * its most recent `unread` transition so ranked neighbor queries can
 * reconstruct pre-open scores when opening or interacting with the article
 * mutated scores.
 */
export function resolvePreOpenScoreWatermark(
  db: Database.Database,
  articleId: string,
): number | undefined {
  const row = db
    .prepare(
      `
      WITH bounds AS (
        SELECT COALESCE(
          (
            SELECT MAX(id)
            FROM article_score_history
            WHERE article_id = ?
              AND reason = 'unread'
          ),
          0
        ) AS last_unread_id
      )
      SELECT COALESCE(
        (
          SELECT sh.base_watermark
          FROM article_score_history sh, bounds
          WHERE sh.id > bounds.last_unread_id
            AND (sh.article_id = ? OR sh.trigger_article_id = ?)
            AND sh.reason IN ('open', 'read')
          ORDER BY sh.id ASC
          LIMIT 1
        ),
        (
          SELECT sh.base_watermark
          FROM article_score_history sh, bounds
          WHERE sh.id > bounds.last_unread_id
            AND sh.article_id = ?
            AND sh.reason IN ('thumbs_up', 'boost', 'save', 'thumbs_down', 'hide', 'hide_on_open')
          ORDER BY sh.id ASC
          LIMIT 1
        )
      ) AS pre_open_watermark
    `,
    )
    .get(articleId, articleId, articleId, articleId) as
    { pre_open_watermark: number | null } | undefined;

  const candidateWatermark = row?.pre_open_watermark;
  return typeof candidateWatermark === 'number' &&
    Number.isSafeInteger(candidateWatermark) &&
    candidateWatermark >= 0 &&
    getScoreHistoryWatermark(db) > candidateWatermark
    ? candidateWatermark
    : undefined;
}
