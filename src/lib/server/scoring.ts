import type Database from 'better-sqlite3';
import { getDb } from '#lib/server/db/index.ts';
import {
  computeEffectiveArticleScore,
  getActiveScoreMutationContext,
  recordScoreChangesFromBeforeMap,
} from '#lib/server/score-history.ts';

/**
 * Jev is the personalized semantic signal. The existing heuristic remains
 * important for explicit actions, while the article LLM stays responsible for
 * enrichment and quality/novelty metadata.
 */
export const JEV_SCORE_WEIGHT = 0.7;
export const HEURISTIC_SCORE_WEIGHT = 0.2;
export const ARTICLE_AI_SCORE_WEIGHT = 0.1;

export type ScoreSignals = {
  heuristic: number;
  aiComposite: number;
  jevScore: number | null;
  hasAiAnalysis: boolean;
};

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/**
 * Convert the independent signals to the stored 0-100 ranking score.
 *
 * Without Jev this intentionally preserves the legacy formula, so a missing
 * Jev credential or transient Jev outage degrades safely instead of changing
 * the behavior of the existing LLM-only path.
 */
export function calculateCombinedScore(signals: ScoreSignals): number | null {
  const heuristic = clamp(Number(signals.heuristic) || 0, 0, 100);
  const aiComposite = clamp(Number(signals.aiComposite) || 0, 0, 1);

  if (signals.jevScore != null && Number.isFinite(signals.jevScore)) {
    // A neutral article-AI value keeps Jev-only articles on the same scale
    // while their traditional LLM enrichment is still pending.
    const articleAi = signals.hasAiAnalysis ? aiComposite : 0.5;
    return Math.round(
      clamp(
        signals.jevScore * 100 * JEV_SCORE_WEIGHT +
          heuristic * HEURISTIC_SCORE_WEIGHT +
          articleAi * 100 * ARTICLE_AI_SCORE_WEIGHT,
        0,
        100,
      ),
    );
  }

  if (!signals.hasAiAnalysis) return null;
  return Math.round(clamp(heuristic * 0.6 + aiComposite * 100 * 0.4, 0, 100));
}

/** Recompute the active ranking score after either model or user-state data changes. */
export function refreshCombinedScore(
  articleId: string,
  db: Database.Database = getDb(),
): number | null {
  const row = db
    .prepare(
      `
        SELECT a.heuristic_score, a.combined_score, a.jev_score,
               CASE WHEN am.analysis_status = 'ready' THEN 1 ELSE 0 END AS has_ai_analysis,
               COALESCE(am.ai_relevance_score, 0) AS ai_relevance_score,
               COALESCE(am.quality_score, 0) AS quality_score,
               COALESCE(am.novelty_score, 0) AS novelty_score
        FROM articles a
        LEFT JOIN article_ai_metadata am ON am.article_id = a.id
        WHERE a.id = ?
      `,
    )
    .get(articleId) as
    | {
        heuristic_score: number | null;
        combined_score: number | null;
        jev_score: number | null;
        has_ai_analysis: number;
        ai_relevance_score: number;
        quality_score: number;
        novelty_score: number;
      }
    | undefined;

  if (!row) return null;

  const beforeEffective = computeEffectiveArticleScore(
    row.heuristic_score,
    row.combined_score,
  );
  const aiComposite =
    Number(row.ai_relevance_score || 0) * 0.7 +
    Number(row.quality_score || 0) * 0.2 +
    Number(row.novelty_score || 0) * 0.1;
  const combined = calculateCombinedScore({
    heuristic: Number(row.heuristic_score ?? 50),
    aiComposite,
    jevScore:
      row.jev_score == null || !Number.isFinite(Number(row.jev_score))
        ? null
        : Number(row.jev_score),
    hasAiAnalysis: row.has_ai_analysis === 1,
  });

  db.prepare('UPDATE articles SET combined_score = ? WHERE id = ?').run(
    combined,
    articleId,
  );
  const afterEffective = computeEffectiveArticleScore(
    row.heuristic_score,
    combined,
  );
  if (beforeEffective !== afterEffective) {
    recordScoreChangesFromBeforeMap(
      db,
      new Map([[articleId, beforeEffective]]),
      {
        afterScores: new Map([[articleId, afterEffective]]),
      },
    );
  }
  return combined;
}

/**
 * Clear all cached provider scores and recompute fallback combined scores in
 * a single set-based pass matching `calculateCombinedScore`.
 */
export function clearProviderScoresAndRefreshCombinedScores(): void {
  const db = getDb();
  const activeContext = getActiveScoreMutationContext();
  if (!activeContext?.suppressed) {
    const reason = activeContext?.reason || 'preference';
    const triggerArticleId = activeContext?.triggerArticleId ?? null;
    const baseWatermarkParam =
      activeContext?.baseWatermark !== undefined
        ? activeContext.baseWatermark
        : null;
    db.prepare(
      `WITH wm AS (
         SELECT COALESCE(
           ?,
           MAX(
             COALESCE((SELECT seq FROM sqlite_sequence WHERE name = 'article_score_history'), 0),
             COALESCE((SELECT MAX(id) FROM article_score_history), 0)
           )
         ) AS base_watermark
       ),
       computed AS (
         SELECT
           a.id AS article_id,
           COALESCE(NULLIF(a.combined_score, 0), a.heuristic_score, 0) AS before_score,
           COALESCE(
             NULLIF(
               CASE
                 WHEN am.analysis_status = 'ready' THEN ROUND(
                   MAX(0.0, MIN(100.0,
                     MAX(0.0, MIN(100.0, COALESCE(a.heuristic_score, 50.0))) * 0.6 +
                     MAX(0.0, MIN(1.0,
                       COALESCE(am.ai_relevance_score, 0.0) * 0.7 +
                       COALESCE(am.quality_score, 0.0) * 0.2 +
                       COALESCE(am.novelty_score, 0.0) * 0.1
                     )) * 100.0 * 0.4
                   ))
                 )
                 ELSE NULL
               END,
               0
             ),
             a.heuristic_score,
             0
           ) AS after_score
         FROM articles a
         LEFT JOIN article_ai_metadata am ON am.article_id = a.id
       )
       INSERT INTO article_score_history (
         article_id,
         before_score,
         after_score,
         base_watermark,
         reason,
         trigger_article_id,
         created_at
       )
       SELECT
         computed.article_id,
         computed.before_score,
         computed.after_score,
         wm.base_watermark,
         ?,
         ?,
         ?
       FROM computed
       CROSS JOIN wm
       WHERE computed.before_score != computed.after_score`,
    ).run(baseWatermarkParam, reason, triggerArticleId, Date.now());
  }
  db.prepare(
    `UPDATE articles
     SET jev_score = NULL,
         jev_processed_at = NULL,
         jev_error = '',
         combined_score = computed.next_combined_score
     FROM (
       SELECT
         a.rowid AS target_rowid,
         CASE
           WHEN am.analysis_status = 'ready' THEN ROUND(
             MAX(0.0, MIN(100.0,
               MAX(0.0, MIN(100.0, COALESCE(a.heuristic_score, 50.0))) * 0.6 +
               MAX(0.0, MIN(1.0,
                 COALESCE(am.ai_relevance_score, 0.0) * 0.7 +
                 COALESCE(am.quality_score, 0.0) * 0.2 +
                 COALESCE(am.novelty_score, 0.0) * 0.1
               )) * 100.0 * 0.4
             ))
           )
           ELSE NULL
         END AS next_combined_score
       FROM articles a
       LEFT JOIN article_ai_metadata am ON am.article_id = a.id
     ) AS computed
     WHERE articles.rowid = computed.target_rowid`,
  ).run();
}
