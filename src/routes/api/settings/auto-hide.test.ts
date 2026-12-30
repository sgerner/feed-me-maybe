import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createTestDb,
  insertTestArticle,
  insertTestFeed,
  type TestDbHandle,
} from '#lib/server/db/test-db.ts';
import {
  applyPreferenceModelToArticle,
  applyPreferenceModelToArticles,
  getPreferenceStateForArticle,
  reconcileFeedArticlesPreferences,
  updatePreferenceMemoryFromInteractions,
} from '#lib/server/preferences.ts';
import { applyFeedMuteRuleToArticles } from '#lib/server/feed/filter-rules.ts';
import { load } from '../../settings/memory/+page.server';
import { POST } from './+server';

describe('automatic hides from learned preferences', () => {
  let testDb: TestDbHandle;
  const locals = { sessionId: 'session' };

  beforeEach(() => {
    testDb = createTestDb('fmm-auto-hide-');
  });
  afterEach(() => testDb.cleanup());

  function update(value: string, key = 'auto_hide_strong_dislikes') {
    return POST({
      locals,
      request: new Request('http://localhost/api/settings', {
        method: 'POST',
        body: JSON.stringify({ key, value }),
      }),
    } as Parameters<typeof POST>[0]);
  }

  function memory() {
    return load({
      locals,
      url: new URL('http://localhost/settings/memory'),
    } as Parameters<typeof load>[0]);
  }

  it('offers local reading modes without turning on highlight learning by default', async () => {
    expect(await memory()).toMatchObject({ readingInterestMode: 'reading' });
    expect((await update('true', 'reading_interest_mode')).status).toBe(400);
    expect((await update('highlights', 'reading_interest_mode')).status).toBe(
      200,
    );
    expect(await memory()).toMatchObject({ readingInterestMode: 'highlights' });
    expect((await update('off', 'reading_interest_mode')).status).toBe(200);
    expect((await update('true', 'reset_training')).status).toBe(200);
    expect(await memory()).toMatchObject({ readingInterestMode: 'off' });
  });

  it('defaults on, rejects malformed values and preserves the choice across a training reset', async () => {
    expect(await memory()).toMatchObject({ autoHideStrongDislikes: true });
    expect((await update('false')).status).toBe(200);
    expect((await update('yes')).status).toBe(400);
    expect((await update('true', 'reset_training')).status).toBe(200);
    expect(await memory()).toMatchObject({ autoHideStrongDislikes: false });
    expect((await update('true')).status).toBe(200);
    expect(await memory()).toMatchObject({ autoHideStrongDislikes: true });
  });

  it('still ranks strong dislikes, preserves existing hides and respects explicit mutes', async () => {
    const { db } = testDb;
    const feedId = insertTestFeed(db);
    const article = () =>
      insertTestArticle(db, {
        feedId,
        title: 'Obituary: Community leader',
        categories: '["Obituaries"]',
        author: 'Alice Writer',
        heuristicScore: 100,
      });
    const old = article();
    updatePreferenceMemoryFromInteractions(
      Array.from({ length: 3 }, () => ({
        articleId: article(),
        type: 'thumbs_down' as const,
      })),
    );
    const state = db.prepare(
      'SELECT hidden, heuristic_score FROM articles WHERE id = ?',
    );
    expect(getPreferenceStateForArticle(old).shouldAutoHide).toBe(true);
    applyPreferenceModelToArticle(old);
    expect(state.get(old)).toMatchObject({ hidden: 1 });

    expect((await update('false')).status).toBe(200);
    const single = article();
    const batch = article();
    const deferred = article();
    applyPreferenceModelToArticle(single);
    expect(state.get(single)).toMatchObject({
      hidden: 0,
      heuristic_score: expect.any(Number),
    });
    const ranked = state.get(single) as { heuristic_score: number };
    expect(ranked.heuristic_score).toBeLessThan(40);
    expect(applyPreferenceModelToArticles([batch])).toEqual(new Set());
    expect(state.get(batch)).toEqual(ranked);
    expect(
      applyPreferenceModelToArticles([deferred], { skipHeuristicUpdate: true }),
    ).toEqual(new Set());
    expect(state.get(deferred)).toEqual({ hidden: 0, heuristic_score: 100 });
    expect(reconcileFeedArticlesPreferences([feedId]).hiddenIds).toEqual(
      new Set(),
    );
    expect(state.get(deferred)).toEqual(ranked);
    expect(state.get(old)).toMatchObject({ hidden: 1 });
    expect(
      db
        .prepare(
          "SELECT COUNT(*) FROM user_interactions WHERE interaction_type='hide'",
        )
        .pluck()
        .get(),
    ).toBe(1);

    expect(
      applyFeedMuteRuleToArticles(db, feedId, 'author', 'Alice Writer', [
        { id: single, author: 'Alice Writer' },
      ]),
    ).toEqual(new Set([single]));
    expect((await update('true')).status).toBe(200);
    expect(state.get(batch)).toMatchObject({ hidden: 0 });
    expect(applyPreferenceModelToArticles([batch])).toEqual(new Set([batch]));
    expect(state.get(single)).toMatchObject({ hidden: 1 });
  });
});
