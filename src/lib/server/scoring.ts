import type Database from 'better-sqlite3';
import { getDb } from '#lib/server/db/index.ts';
import {
  computeEffectiveArticleScore,
  recordScoreChangesFromBeforeMap,
} from '#lib/server/score-history.ts';

export type ScoreSignals = {
  heuristic: number;
  aiComposite: number;

  hasAiAnalysis: boolean;
};

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

export function calculateCombinedScore(signals: ScoreSignals): number | null {
  const heuristic = clamp(Number(signals.heuristic) || 0, 0, 100);
  const aiComposite = clamp(Number(signals.aiComposite) || 0, 0, 1);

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
        SELECT a.heuristic_score, a.combined_score,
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
