import { expect, it } from 'vitest';
import {
  createTestDb,
  insertTestArticle,
  insertTestFeed,
} from '#lib/server/db/test-db.ts';
import {
  applyArticleState,
  undoArticleState,
} from '#lib/server/article-state.ts';

it('updates and undoes local scores for the voted article and related stories', () => {
  const testDb = createTestDb('feed-me-maybe-local-ranking-');
  try {
    const { db } = testDb;
    const feedId = insertTestFeed(db, { title: 'Technology' });
    const articleId = insertTestArticle(db, {
      feedId,
      title: 'Compiler release',
      heuristicScore: 50,
    });
    const related = insertTestArticle(db, {
      feedId,
      title: 'Compiler release',
      heuristicScore: 50,
    });
    const score = db
      .prepare('SELECT heuristic_score FROM articles WHERE id = ?')
      .pluck();
    const vote = applyArticleState({
      articleIds: [articleId],
      action: 'thumbs_up',
    });
    expect(score.get(articleId)).toBeGreaterThan(50);
    expect(score.get(related)).toBeGreaterThan(50);
    expect(undoArticleState(vote.operationId).restoredArticleIds).toEqual([
      articleId,
    ]);
    expect(score.get(articleId)).toBe(50);
    expect(score.get(related)).toBe(50);
  } finally {
    testDb.cleanup();
  }
});
