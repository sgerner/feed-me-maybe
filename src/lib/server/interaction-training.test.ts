import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import {
  applyArticleState,
  getArticleState,
  undoArticleState,
  type ArticleStateAction,
} from './article-state';
import {
  createTestDb,
  insertTestArticle,
  insertTestFeed,
  type TestDbHandle,
} from './db/test-db';
import {
  calculateHeuristicScore,
  DECAY_HALF_LIFE_DAYS,
  getArticleHideReason,
} from './preferences';
import { applySettingsMutation } from './settings';

vi.mock('#lib/server/poller.ts', () => ({ wakePoller: vi.fn() }));

describe('training from explicit article rejections', () => {
  let library: TestDbHandle;
  beforeAll(() => {
    library = createTestDb('feed-me-maybe-rejection-');
  });
  afterAll(() => library.cleanup());
  beforeEach(() => {
    library.reset();
    const feedId = insertTestFeed(library.db);
    for (const id of ['one', 'two', 'three', 'target']) {
      insertTestArticle(library.db, {
        feedId,
        id,
        title: id === 'target' ? 'In memoriam' : 'Obituary ' + id,
      });
    }
  });

  function act(action: ArticleStateAction, ...articleIds: string[]) {
    return applyArticleState({ articleIds, action }).operationId;
  }

  function evidence() {
    return library.db
      .prepare(
        `SELECT id, polarity, evidence_count, raw_mass
         FROM user_preference_memory
         WHERE label = 'negative_filter:obituary'
         ORDER BY polarity`,
      )
      .all() as Array<{
      id: string;
      polarity: string;
      evidence_count: number;
      raw_mass: number;
    }>;
  }

  it('learns a rejection even after a save and open, without rewriting reading history', () => {
    const ids = ['one', 'two', 'three'];
    act('save', ...ids);
    act('open', ...ids);
    const [positive] = evidence();
    const reject = act('reject', ...ids);
    expect(evidence()).toMatchObject([
      { polarity: 'negative', evidence_count: 3 },
    ]);
    expect(calculateHeuristicScore('target')).toBeLessThan(50);
    expect(getArticleState('one')).toMatchObject({
      read: true,
      saved: true,
      rejected: true,
    });
    expect(
      library.db
        .prepare(
          `SELECT COUNT(*) AS count FROM user_interactions
           WHERE interaction_type IN ('open', 'save')
             AND json_extract(metadata, '$.undone_at') IS NULL
             AND json_type(metadata, '$.ranking_scores') = 'object'`,
        )
        .get(),
    ).toEqual({ count: 6 });

    // Undo uses the saved deltas and original timestamps, even if the article changed.
    library.db
      .prepare("UPDATE articles SET title = 'Changed' WHERE id != 'target'")
      .run();
    const clock = vi
      .spyOn(Date, 'now')
      .mockReturnValue(Date.now() + DECAY_HALF_LIFE_DAYS * 86_400_000);
    try {
      expect(undoArticleState(reject).restoredArticleIds).toHaveLength(3);
      expect(evidence()).toMatchObject([
        { polarity: 'positive', evidence_count: 6 },
      ]);
      expect(evidence()[0].raw_mass).toBeCloseTo(positive.raw_mass / 2, 5);
    } finally {
      clock.mockRestore();
    }
  });

  it('counts hide then reject once and restores manual hide intent only on undo', () => {
    act('hide', 'one');
    const [hide] = evidence();
    const reject = act('reject', 'one');
    act('reject', 'two');
    expect(evidence()).toMatchObject([
      { polarity: 'negative', evidence_count: 2 },
    ]);
    expect(getArticleState('target')?.hidden).toBe(false);
    undoArticleState(reject);
    expect(getArticleHideReason('one')).toBe('manual_hide');
    act('unreject', 'two');
    expect(evidence()[0].raw_mass).toBeCloseTo(hide.raw_mass, 5);

    act('reject', 'one');
    const restore = act('restore', 'one');
    expect(evidence()).toEqual([]);
    undoArticleState(restore);
    expect(evidence()).toMatchObject([
      { polarity: 'negative', evidence_count: 1 },
    ]);
    act('unhide', 'one');
    expect(evidence()).toEqual([]);
  });

  it('reinstates only still active actions and leaves other stories untouched', () => {
    act('save', 'one', 'two');
    act('reject', 'one');
    act('unsave', 'one');
    act('read', 'one');
    expect(evidence()).toMatchObject([
      { polarity: 'negative', evidence_count: 1 },
      { polarity: 'positive', evidence_count: 1 },
    ]);
    const unread = act('unread', 'one');
    undoArticleState(unread);
    const release = act('unreject', 'one');
    expect(evidence()).toMatchObject([
      { polarity: 'positive', evidence_count: 2 },
    ]);
    undoArticleState(release);
    expect(evidence()).toMatchObject([
      { polarity: 'negative', evidence_count: 1 },
      { polarity: 'positive', evidence_count: 1 },
    ]);
    act('unread', 'one');
    act('restore', 'one');
    expect(evidence()).toMatchObject([
      { polarity: 'positive', evidence_count: 1 },
    ]);
  });

  it('restores an earlier open on a switch to boost and suppresses it again on undo', () => {
    act('open', 'one');
    act('reject', 'one');
    const boost = act('boost', 'one');
    expect(evidence()).toMatchObject([
      { polarity: 'positive', evidence_count: 2 },
    ]);
    undoArticleState(boost);
    expect(evidence()).toMatchObject([
      { polarity: 'negative', evidence_count: 1 },
    ]);
    applyArticleState(['one'], { rejected: false, hidden: false });
    expect(evidence()).toMatchObject([
      { polarity: 'positive', evidence_count: 1 },
    ]);
  });

  it('does not turn a propagated cluster rejection into a training decision', () => {
    act('save', 'one', 'two');
    const reject = applyArticleState({
      action: 'reject',
      articleIds: ['one', 'two'],
      feedbackArticleIds: ['one'],
    });
    expect(evidence()).toMatchObject([
      { polarity: 'negative', evidence_count: 1 },
      { polarity: 'positive', evidence_count: 1 },
    ]);
    act('unsave', 'one');
    expect(undoArticleState(reject.operationId).conflicts).toEqual(['one']);
    act('unreject', 'one');
    expect(evidence()).toMatchObject([
      { polarity: 'positive', evidence_count: 1 },
    ]);
  });

  it('keeps suppressed saves reversible across preference archive and restore', () => {
    act('reject', 'one');
    act('save', 'one');
    const [rejection] = evidence();
    expect(evidence()).toMatchObject([
      { polarity: 'negative', evidence_count: 1 },
    ]);
    expect(
      applySettingsMutation('delete_pref_' + rejection.id, 'true').success,
    ).toBe(true);
    expect(
      applySettingsMutation('restore_pref_' + rejection.id, 'true').success,
    ).toBe(true);
    expect(evidence()).toMatchObject([
      { polarity: 'negative', evidence_count: 1 },
    ]);
    act('restore', 'one');
    expect(evidence()).toMatchObject([
      { polarity: 'positive', evidence_count: 1 },
    ]);
  });

  it('does not use a reset rejection to suppress training from a later decision', () => {
    act('reject', 'one');
    expect(applySettingsMutation('reset_training', 'true').success).toBe(true);
    act('save', 'one');
    expect(evidence()).toMatchObject([
      { polarity: 'positive', evidence_count: 1 },
    ]);
    act('unreject', 'one');
    expect(evidence()).toMatchObject([
      { polarity: 'positive', evidence_count: 1 },
    ]);
  });

  it('restoring a reset rejection suspends only the still-active decisions again', () => {
    act('reject', 'one');
    expect(applySettingsMutation('reset_training', 'true').success).toBe(true);
    act('save', 'one', 'two');
    expect(evidence()).toMatchObject([
      { polarity: 'positive', evidence_count: 2 },
    ]);
    expect(
      applySettingsMutation('restore_archived_training', 'true').success,
    ).toBe(true);
    expect(evidence()).toMatchObject([
      { polarity: 'negative', evidence_count: 1 },
      { polarity: 'positive', evidence_count: 1 },
    ]);
    act('unreject', 'one');
    expect(evidence()).toMatchObject([
      { polarity: 'positive', evidence_count: 2 },
    ]);
  });

  it('retains independent evidence across the archive of an already suppressed decision', () => {
    act('save', 'one', 'two');
    act('reject', 'one');
    const [rejection] = evidence();
    expect(
      applySettingsMutation('delete_pref_' + rejection.id, 'true').success,
    ).toBe(true);
    expect(
      applySettingsMutation('restore_pref_' + rejection.id, 'true').success,
    ).toBe(true);
    expect(evidence()).toMatchObject([
      { polarity: 'negative', evidence_count: 1 },
      { polarity: 'positive', evidence_count: 1 },
    ]);
    act('unreject', 'one');
    expect(evidence()).toMatchObject([
      { polarity: 'positive', evidence_count: 2 },
    ]);
  });

  it.each(['delete', 'reset'])(
    'respects permanent %s while a save is suppressed',
    (mode) => {
      act('save', 'one');
      const reject = act('reject', 'one');
      const [rejection] = evidence();
      const key =
        mode === 'delete' ? 'delete_pref_' + rejection.id : 'reset_training';
      expect(applySettingsMutation(key, 'true').success).toBe(true);
      expect(
        applySettingsMutation('clear_archived_training', 'true').success,
      ).toBe(true);
      undoArticleState(reject);
      expect(getArticleState('one')).toMatchObject({
        saved: true,
        rejected: false,
      });
      expect(evidence()).toEqual([]);
    },
  );
});
