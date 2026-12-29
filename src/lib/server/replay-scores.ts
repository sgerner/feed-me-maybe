import type Database from 'better-sqlite3';
import { calculateHeuristicScoresForArticles } from '#lib/server/preferences.ts';
import {
  buildFeedDiversityCte,
  diversifiedOrderByClause,
  diversifiedScoreExpression,
  effectiveTimestampExpression,
  chronologicalOrderByClause,
} from '#lib/server/ranking.ts';

type RankedItem = { id: string; score: number };

/** Resolve ties exactly as the application does but keep scores for pairwise metrics. */
export function replayScores(
  db: Database.Database,
  ids: string[],
  time: number,
) {
  if (!db.memory) throw new Error('Replay requires an in-memory database');
  const candidates = 'a.id IN (SELECT value FROM json_each(?))';
  const json = JSON.stringify(ids);
  const scores = calculateHeuristicScoresForArticles(ids, { db, now: time });
  const baseline = calculateHeuristicScoresForArticles(ids, {
    db,
    now: time,
    readingInterests: null,
  });
  const update = db.prepare(
    'UPDATE articles SET heuristic_score = ? WHERE id = ?',
  );
  const newest = db
    .prepare(
      `
    SELECT a.id, ${effectiveTimestampExpression()} AS score FROM articles a WHERE ${candidates}
    ORDER BY ${chronologicalOrderByClause('newest')}
  `,
    )
    .all(json) as RankedItem[];
  const order = db.prepare(
    `
    WITH ${buildFeedDiversityCte(candidates, { referenceTimeMs: time })}
    SELECT id, ${diversifiedScoreExpression()} AS score FROM ranked_article_ids ORDER BY ${diversifiedOrderByClause()}
  `,
  );
  function rank(values: Map<string, number>) {
    for (const [id, score] of values) update.run(score, id);
    return order.all(json) as RankedItem[];
  }
  return {
    newest,
    baseline: rank(baseline),
    ranked: rank(scores),
    interest: ids.map((id) => ({
      id,
      score: scores.get(id)! - baseline.get(id)!,
    })),
  };
}
