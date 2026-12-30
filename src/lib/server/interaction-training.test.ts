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
  applyPreferenceModelToArticle,
  applyPreferenceModelToArticles,
  calculateHeuristicScore,
  DECAY_HALF_LIFE_DAYS,
  getArticleHideReason,
  getPreferenceStateForArticle,
  reconcileAutoHiddenArticlesWithDetails,
  resolveArchivedPreferences,
  type ArchivedPreferenceInputRow,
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
        `SELECT id, polarity, evidence_count, evidence_mass, raw_mass
         FROM user_preference_memory
         WHERE label = 'negative_filter:obituary'
         ORDER BY polarity`,
      )
      .all() as Array<{
      id: string;
      polarity: string;
      evidence_count: number;
      evidence_mass: number;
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
      expect(evidence()[0].evidence_mass).toBeCloseTo(3, 5);
    } finally {
      clock.mockRestore();
    }
  });

  it('keeps year-old rejections aged through a new vote, reversal and replay', () => {
    const now = Date.now();
    const old = now - 365 * 86_400_000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(old);
    try {
      act('reject', 'one', 'two');
      clock.mockReturnValue(now);
      act('reject', 'three');
      const support = 1 + 2 * 2 ** (-365 / DECAY_HALF_LIFE_DAYS);
      expect(evidence()[0].evidence_count).toBe(3);
      expect(evidence()[0].evidence_mass).toBeCloseTo(support, 8);
      expect(getPreferenceStateForArticle('target').adjustment).toBeLessThan(
        -18,
      );
      expect(
        getPreferenceStateForArticle('target').totalNegativeEvidence,
      ).toBeCloseTo(support, 8);
      expect(getArticleState('target')?.hidden).toBe(false);
      applyPreferenceModelToArticle('target');
      expect(getArticleState('target')?.hidden).toBe(false);
      expect(applyPreferenceModelToArticles(['target'])).toEqual(new Set());

      const restoreOld = act('restore', 'one', 'two');
      expect(evidence()[0].evidence_mass).toBeCloseTo(1, 8);
      undoArticleState(restoreOld);
      expect(evidence()[0].evidence_mass).toBeCloseTo(support, 8);
      const restoreAll = act('restore', 'one', 'two', 'three');
      expect(evidence()).toEqual([]);
      clock.mockReturnValue(now + DECAY_HALF_LIFE_DAYS * 86_400_000);
      undoArticleState(restoreAll);
      expect(evidence()[0].evidence_count).toBe(3);
      expect(evidence()[0].evidence_mass).toBeCloseTo(support / 2, 8);
      expect(getArticleState('target')?.hidden).toBe(false);
    } finally {
      clock.mockRestore();
    }
  });

  it('reconciles a hide when support decays below the threshold, even with a low rank', () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now - 18 * 86_400_000);
    try {
      act('reject', 'one', 'two');
      clock.mockReturnValue(now);
      act('reject', 'three');
      expect(getArticleState('target')?.hidden).toBe(true);
      const later = now + 86_400_000;
      const state = getPreferenceStateForArticle('target', { now: later });
      expect(state.totalNegativeEvidence).toBeLessThan(2.5);
      expect(state.adjustment).toBeLessThan(-18);
      expect(
        reconcileAutoHiddenArticlesWithDetails({ now: later })
          .unhiddenArticleIds,
      ).toEqual(['target']);
    } finally {
      clock.mockRestore();
    }
  });

  it('discounts an archived undo at its original time, then merges and restores without refreshing old votes', () => {
    const db = library.db;
    const now = Date.now();
    const halfLife = DECAY_HALF_LIFE_DAYS * 86_400_000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now - 3 * halfLife);
    const mutate = (key: string) =>
      expect(applySettingsMutation(key, 'true').success).toBe(true);
    try {
      act('reject', 'one', 'two');
      clock.mockReturnValue(now - halfLife);
      act('reject', 'three');
      const [original] = evidence();
      expect(original.evidence_mass).toBeCloseTo(1.5);
      mutate('delete_pref_' + original.id);
      act('restore', 'one');
      clock.mockReturnValue(now);
      const archived = db
        .prepare(
          'SELECT * FROM user_preference_memory_archive WHERE original_id = ?',
        )
        .get(original.id) as ArchivedPreferenceInputRow;
      expect(resolveArchivedPreferences([archived])[0]).toMatchObject({
        evidenceCount: 3,
        negativeDecayedEvidence: 0.75,
      });

      const feedId = insertTestFeed(db);
      insertTestArticle(db, { feedId, id: 'four', title: 'Obituary: Author' });
      act('reject', 'four');
      mutate('restore_pref_' + original.id);
      // Only two, three and four remain, at ages of 3, 1 and 0 half-lives.
      expect(evidence()).toMatchObject([
        { evidence_count: 3, evidence_mass: 1.625 },
      ]);
      expect(getArticleState('target')?.hidden).toBe(false);
      mutate('reset_training');
      clock.mockReturnValue(now + halfLife);
      mutate('restore_archived_training');
      expect(evidence()).toMatchObject([
        { evidence_count: 3, evidence_mass: 1.625 },
      ]);
      expect(
        getPreferenceStateForArticle('target').totalNegativeEvidence,
      ).toBeCloseTo(1.625 / 2);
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

  it.each(['delete_archived_pref_', 'clear_archived_training'])(
    'does not replay reset-fenced deltas after %s',
    (cleanupKey) => {
      library.db
        .prepare('UPDATE articles SET title = ? WHERE id = ?')
        .run('rare orbital telescope', 'one');
      library.db
        .prepare('UPDATE articles SET title = ? WHERE id = ?')
        .run('rare orbital telescope', 'two');

      const oldSave = applyArticleState({
        articleIds: ['one'],
        action: 'save',
      });
      expect(applySettingsMutation('reset_training', 'true').success).toBe(
        true,
      );
      const oldPreference = library.db
        .prepare(
          `SELECT original_id AS id, label FROM user_preference_memory_archive
         WHERE label LIKE 'phrase:%' LIMIT 1`,
        )
        .get() as { id: string; label: string };
      expect(oldPreference).toBeTruthy();
      const cleanup = cleanupKey.startsWith('delete_archived_pref_')
        ? cleanupKey + oldPreference.id
        : cleanupKey;
      expect(applySettingsMutation(cleanup, 'true').success).toBe(true);

      // A new article learns the same feature under a fresh preference id.
      act('save', 'two');
      const newPreference = library.db
        .prepare(
          `SELECT id FROM user_preference_memory
         WHERE label = ?`,
        )
        .pluck()
        .get(oldPreference.label) as string;
      expect(newPreference).toBeTruthy();
      expect(newPreference).not.toBe(oldPreference.id);
      expect(
        applySettingsMutation('delete_pref_' + newPreference, 'true').success,
      ).toBe(true);
      expect(
        applySettingsMutation('restore_pref_' + newPreference, 'true').success,
      ).toBe(true);

      const restoredPreference = library.db
        .prepare(
          `SELECT id, evidence_count FROM user_preference_memory
         WHERE label = ?`,
        )
        .get(oldPreference.label) as
        { id: string; evidence_count: number } | undefined;
      expect(restoredPreference).toEqual({
        id: newPreference,
        evidence_count: 1,
      });

      undoArticleState(oldSave.operationId);
      const survivingPreference = library.db
        .prepare(
          `SELECT id, evidence_count FROM user_preference_memory
         WHERE label = ?`,
        )
        .get(oldPreference.label) as
        { id: string; evidence_count: number } | undefined;
      expect(survivingPreference).toEqual({
        id: newPreference,
        evidence_count: 1,
      });
    },
  );

  it('does not discount a fresh preference when the old reset-fenced save is withdrawn first', () => {
    library.db
      .prepare('UPDATE articles SET title = ? WHERE id = ?')
      .run('rare orbital telescope', 'one');
    library.db
      .prepare('UPDATE articles SET title = ? WHERE id = ?')
      .run('rare orbital telescope', 'two');

    const oldSave = applyArticleState({ articleIds: ['one'], action: 'save' });
    expect(applySettingsMutation('reset_training', 'true').success).toBe(true);
    const oldPreference = library.db
      .prepare(
        `SELECT original_id AS id, label FROM user_preference_memory_archive
         WHERE label LIKE 'phrase:%' LIMIT 1`,
      )
      .get() as { id: string; label: string };
    expect(oldPreference).toBeTruthy();
    expect(
      applySettingsMutation('delete_archived_pref_' + oldPreference.id, 'true')
        .success,
    ).toBe(true);
    undoArticleState(oldSave.operationId);

    act('save', 'two');
    const newPreference = library.db
      .prepare(`SELECT id FROM user_preference_memory WHERE label = ?`)
      .pluck()
      .get(oldPreference.label) as string;
    expect(newPreference).toBeTruthy();
    expect(
      applySettingsMutation('delete_pref_' + newPreference, 'true').success,
    ).toBe(true);
    expect(
      applySettingsMutation('restore_pref_' + newPreference, 'true').success,
    ).toBe(true);
    expect(
      library.db
        .prepare(
          `SELECT id, evidence_count FROM user_preference_memory WHERE label = ?`,
        )
        .get(oldPreference.label),
    ).toEqual({ id: newPreference, evidence_count: 1 });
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
