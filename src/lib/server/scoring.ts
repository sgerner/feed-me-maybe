import type Database from 'better-sqlite3';
import { getDb } from '#lib/server/db/index.ts';

/**
 * Jev is the personalized semantic signal. The existing heuristic remains
 * important for explicit actions, while the article LLM stays responsible for
 * enrichment and quality/novelty metadata.
 */
export const JEV_SCORE_WEIGHT = 0.7;
export const HEURISTIC_SCORE_WEIGHT = 0.2;
export const ARTICLE_AI_SCORE_WEIGHT = 0.1;
export const DEFAULT_HEURISTIC_SCORE = 50;
export const LEGACY_HEURISTIC_SCORE_WEIGHT = 0.6;
export const LEGACY_AI_COMPOSITE_WEIGHT = 0.4;
export const AI_RELEVANCE_SCORE_WEIGHT = 0.7;
export const AI_QUALITY_SCORE_WEIGHT = 0.2;
export const AI_NOVELTY_SCORE_WEIGHT = 0.1;

export type ScoreSignals = {
  heuristic: number;
  aiComposite: number;
  jevScore: number | null;
  hasAiAnalysis: boolean;
};

export function clamp(value: number, min: number, max: number): number {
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
  return Math.round(
    clamp(
      heuristic * LEGACY_HEURISTIC_SCORE_WEIGHT +
        aiComposite * 100 * LEGACY_AI_COMPOSITE_WEIGHT,
      0,
      100,
    ),
  );
}

export type CombinedScoreRow = {
  jev_score: number | null;
  has_ai_analysis: number;
  ai_relevance_score: number;
  quality_score: number;
  novelty_score: number;
};

export function computeCombinedScoreFromRow(
  heuristic: number,
  row: CombinedScoreRow,
): number | null {
  const aiComposite =
    Number(row.ai_relevance_score || 0) * AI_RELEVANCE_SCORE_WEIGHT +
    Number(row.quality_score || 0) * AI_QUALITY_SCORE_WEIGHT +
    Number(row.novelty_score || 0) * AI_NOVELTY_SCORE_WEIGHT;
  return calculateCombinedScore({
    heuristic,
    aiComposite,
    jevScore:
      row.jev_score == null || !Number.isFinite(Number(row.jev_score))
        ? null
        : Number(row.jev_score),
    hasAiAnalysis: row.has_ai_analysis === 1,
  });
}

/** Recompute the active ranking score after either model or user-state data changes. */
export function refreshCombinedScore(
  articleId: string,
  db: Database.Database = getDb(),
): number | null {
  const row = db
    .prepare(
      `
        SELECT a.heuristic_score, a.jev_score,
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
    | ({
        heuristic_score: number | null;
      } & CombinedScoreRow)
    | undefined;

  if (!row) return null;

  const combined = computeCombinedScoreFromRow(
    Number(row.heuristic_score ?? DEFAULT_HEURISTIC_SCORE),
    row,
  );

  db.prepare('UPDATE articles SET combined_score = ? WHERE id = ?').run(
    combined,
    articleId,
  );
  return combined;
}

/**
 * Clear persisted provider ranking scores across all articles and recompute
 * legacy combined scores in a single SQL pass when switching ranking providers.
 */
export function clearProviderScoresAndRefreshCombinedScores(
  db = getDb(),
): void {
  db.prepare(
    `
      WITH ready_ai AS MATERIALIZED (
        SELECT
          article_id,
          COALESCE(ai_relevance_score, 0) * ${AI_RELEVANCE_SCORE_WEIGHT} +
            COALESCE(quality_score, 0) * ${AI_QUALITY_SCORE_WEIGHT} +
            COALESCE(novelty_score, 0) * ${AI_NOVELTY_SCORE_WEIGHT} AS ai_composite
        FROM article_ai_metadata
        WHERE analysis_status = 'ready'
      )
      UPDATE articles
      SET jev_score = NULL,
          jev_processed_at = NULL,
          jev_error = '',
          ranking_refreshed_at = NULL,
          combined_score = (
            SELECT CAST(
              ROUND(
                MAX(
                  0,
                  MIN(
                    100,
                    MAX(0, MIN(100, COALESCE(articles.heuristic_score, ${DEFAULT_HEURISTIC_SCORE}))) * ${LEGACY_HEURISTIC_SCORE_WEIGHT} +
                      MAX(0, MIN(1, ready_ai.ai_composite)) * 100 * ${LEGACY_AI_COMPOSITE_WEIGHT}
                  )
                )
              ) AS INTEGER
            )
            FROM ready_ai
            WHERE ready_ai.article_id = articles.id
          )
      WHERE jev_score IS NOT NULL
         OR jev_processed_at IS NOT NULL
         OR jev_error != ''
         OR ranking_refreshed_at IS NOT NULL
    `,
  ).run();
}
