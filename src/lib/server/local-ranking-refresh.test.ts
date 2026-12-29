import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import {
  createTestDb,
  insertTestArticle,
  insertTestFeed,
  type TestDbHandle,
} from './db/test-db';
import { registerDbFunctions } from './db';
import { applyArticleState, undoArticleState } from './article-state';
import { calculateHeuristicScore } from './preferences';
import { applySettingsMutation } from './settings';
import { refreshLocalRankingBatch } from './local-ranking-refresh';
import {
  getRankingFeedbackRevision,
  refreshRankingAfterGlobalProfileMutation,
} from './ranking-freshness';
import {
  createArticleHighlight,
  deleteArticleHighlight,
  reviewHighlight,
  updateArticleHighlight,
} from './highlights';
import { saveReadingCheckpoint } from './interactions';
import * as poller from './poller';
import { pollFeeds, startPolling, stopPolling } from './poller';

let handle: TestDbHandle;
let feedId: string;
const now = Date.UTC(2026, 10, 21, 13);
const day = 86400000;
beforeAll(() => {
  handle = createTestDb('local-ranking-refresh-');
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.stubEnv('JEV_API_KEY', '');
  vi.stubEnv('TYPESAFE_API_KEY', '');
  vi.stubEnv('SUBQ_API_KEY', '');
});
afterAll(() => {
  handle.cleanup();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});
beforeEach(() => {
  handle.reset();
  vi.setSystemTime(now);
  handle.db
    .prepare(
      "DELETE FROM app_settings WHERE key IN ('ranking_feedback_revision','local_ranking_pass','local_ranking_progress_revision')",
    )
    .run();
  feedId = insertTestFeed(handle.db, { now: now - day });
  handle.db.prepare('UPDATE feeds SET last_fetch_at=?').run(now);
});
function items(prefix: string, n: number, age = day) {
  for (let i = 0; i < n; i++)
    insertTestArticle(handle.db, {
      feedId,
      id: prefix + String(i).padStart(4, '0'),
      title: 'Observatory report',
      categories: '["astronomy"]',
      heuristicScore: 50,
      now: now - age,
    });
}
const stored = (id: string) =>
  handle.db
    .prepare('SELECT heuristic_score FROM articles WHERE id=?')
    .pluck()
    .get(id) as number;

it('converges after a vote and undo even when newer stories crowd the foreground refresh', async () => {
  items('old', 40);
  const vote = applyArticleState({
    articleIds: ['old0039'],
    action: 'thumbs_up',
  });
  const projected = calculateHeuristicScore('old0000');
  expect(projected).toBeGreaterThan(50);
  expect(stored('old0000')).toBe(50);
  await pollFeeds(now);
  expect(stored('old0000')).toBe(projected);
  items('new', 120, 1000);
  vi.setSystemTime(now + 2000);
  undoArticleState({ operationId: vote.operationId });
  expect(stored('old0000')).toBe(projected);
  for (let i = 0; i < 4; i++) await pollFeeds(Date.now());
  expect(stored('old0000')).toBe(50);
});

function revision(n: number) {
  handle.db
    .prepare(
      "INSERT OR REPLACE INTO app_settings(key,value,updated_at) VALUES('ranking_feedback_revision',?,?)",
    )
    .run(n, Date.now());
}
const progress = () =>
  handle.db
    .prepare("SELECT value FROM app_settings WHERE key='local_ranking_pass'")
    .pluck()
    .get();
it('refreshes a completed pass once after a local scoring change without revising provider feedback', () => {
  items('story', 1);
  revision(4);
  handle.db
    .prepare(
      `INSERT INTO app_settings(key,value,updated_at) VALUES ('local_ranking_pass',?,?)`,
    )
    .run(JSON.stringify({ generation: '3/4/0', reviewAt: now + day }), now);
  handle.db
    .prepare("UPDATE articles SET heuristic_score=77 WHERE id='story0000'")
    .run();
  expect(refreshLocalRankingBatch(now).scored).toBe(1);
  expect(stored('story0000')).toBe(50);
  expect(refreshLocalRankingBatch(now).scanned).toBe(0);
  expect(getRankingFeedbackRevision()).toBe(4);
  expect(
    handle.db
      .prepare('SELECT COUNT(*) FROM ranking_refresh_queue')
      .pluck()
      .get(),
  ).toBe(0);
});

it('seeks through tied timestamps and catches up after a burst without starving older articles', () => {
  const { db } = handle;
  items('tied', 150);
  revision(1);
  db.prepare('UPDATE articles SET heuristic_score=12').run();
  const first = refreshLocalRankingBatch();
  expect(first).toEqual({ scanned: 64, scored: 64, pending: true });
  expect(stored('tied0149')).toBe(50);
  expect(stored('tied0000')).toBe(12);
  revision(2);
  const queries: string[] = [];
  const prepare = db.prepare.bind(db);
  const spy = vi.spyOn(db, 'prepare').mockImplementation(((sql: string) => {
    queries.push(sql);
    return prepare(sql);
  }) as typeof db.prepare);
  try {
    expect(refreshLocalRankingBatch().scanned).toBe(64);
  } finally {
    spy.mockRestore();
  }
  const sql = queries.find((query) =>
    query.includes('idx_articles_visible_order'),
  )!;
  const plan = (
    db
      .prepare('EXPLAIN QUERY PLAN ' + sql)
      .all(...Array(sql.split('?').length - 1).fill(0)) as { detail: string }[]
  )
    .map((r) => r.detail)
    .join(' ');
  expect(plan).toContain('SEARCH a USING INDEX idx_articles_visible_order');
  expect(
    queries.some((query) => query.includes('idx_articles_saved_order')),
  ).toBe(false);
  expect(plan).not.toContain('TEMP B-TREE');
  revision(3);
  expect(refreshLocalRankingBatch()).toEqual({
    scanned: 22,
    scored: 22,
    pending: true,
  });
  expect(stored('tied0000')).toBe(50);
  const changes = () =>
    db
      .prepare(
        "SELECT count(*) FROM article_score_history WHERE reason='background'",
      )
      .pluck()
      .get();
  expect(changes()).toBe(150);
  for (const n of [64, 64, 22])
    expect(refreshLocalRankingBatch().scanned).toBe(n);
  expect(changes()).toBe(150);
  const writes = db.prepare('SELECT total_changes()').pluck().get();
  expect(refreshLocalRankingBatch()).toEqual({
    scanned: 0,
    scored: 0,
    pending: false,
  });
  expect(db.prepare('SELECT total_changes()').pluck().get()).toBe(writes);
});
it('keeps the cursor and scores atomic on failure and resumes after a corrupt checkpoint', () => {
  const { db } = handle;
  revision(1);
  items('rollback', 67);
  db.prepare('UPDATE articles SET heuristic_score=0').run();
  refreshLocalRankingBatch();
  const saved = progress();
  db.exec(`CREATE TEMP TRIGGER abort_background BEFORE UPDATE ON app_settings
    WHEN NEW.key='local_ranking_pass' BEGIN SELECT RAISE(ABORT,'failed checkpoint'); END`);
  try {
    expect(() => refreshLocalRankingBatch()).toThrow('failed checkpoint');
  } finally {
    db.exec('DROP TRIGGER abort_background');
  }
  expect(progress()).toBe(saved);
  expect(stored('rollback0000')).toBe(0);
  expect(refreshLocalRankingBatch().scanned).toBe(3);
  expect(stored('rollback0000')).toBe(50);
  db.prepare(
    "UPDATE app_settings SET value='{' WHERE key='local_ranking_pass'",
  ).run();
  expect(refreshLocalRankingBatch().scanned).toBe(64);
});
it('preserves provider evidence, hidden and saved state and skips ineligible or unsettled rows', () => {
  const { db } = handle;
  expect(refreshLocalRankingBatch().scanned).toBe(0);
  revision(1);
  const disabled = insertTestFeed(db, { enabled: false });
  const partial = insertTestFeed(db, { id: 'partial' });
  db.prepare("UPDATE feeds SET fetch_full_text=1 WHERE id='partial'").run();
  const article = (
    id: string,
    props: Partial<Parameters<typeof insertTestArticle>[1]> = {},
  ) => insertTestArticle(db, { id, feedId, heuristicScore: 15, now, ...props });
  article('disabled', { feedId: disabled });
  article('partial', { feedId: partial });
  db.prepare(
    "UPDATE articles SET body_origin='summary' WHERE id='partial'",
  ).run();
  article('rejected', { rejected: true });
  article('cleared', { clearedAt: now });
  article('snoozed');
  db.prepare("UPDATE articles SET snoozed_until=? WHERE id='snoozed'").run(
    now + day,
  );
  article('hidden', { hidden: true });
  article('saved', { hidden: true, saved: true });
  article('scored', { jevScore: 0.8, combinedScore: 64 });
  article('paused-save', { saved: true, feedId: disabled });
  expect(refreshLocalRankingBatch().scored).toBe(4);
  expect(stored('paused-save')).toBe(60);
  expect(stored('snoozed')).toBe(50);
  expect(
    db
      .prepare("SELECT snoozed_until FROM articles WHERE id='snoozed'")
      .pluck()
      .get(),
  ).toBe(now + day);
  for (const id of ['hidden', 'partial', 'rejected', 'disabled', 'cleared'])
    expect(stored(id)).toBe(15);
  expect(
    db
      .prepare(
        "SELECT hidden,saved,heuristic_score FROM articles WHERE id='saved'",
      )
      .get(),
  ).toEqual({ hidden: 1, saved: 1, heuristic_score: 60 });
  expect(
    db
      .prepare(
        "SELECT jev_score,heuristic_score,combined_score FROM articles WHERE id='scored'",
      )
      .get(),
  ).toEqual({ jev_score: 0.8, heuristic_score: 50, combined_score: 71 });
  for (const table of [
    'jobs',
    'user_interactions',
    'user_preference_memory',
    'ranking_refresh_queue',
    'article_state_history',
  ])
    expect(
      db
        .prepare('SELECT count(*) FROM ' + table)
        .pluck()
        .get(),
    ).toBe(0);
  expect(getRankingFeedbackRevision()).toBe(1);
});
it('rescores after qualifying reading progress and on expiry without incrementing the provider revision', () => {
  const { db } = handle;
  for (let i = 0; i < 12; i++)
    insertTestArticle(db, {
      feedId,
      id: 'base' + i,
      title: 'Bulletin',
      now: now - day,
    });
  for (const id of ['one', 'two', 'three', 'candidate']) {
    insertTestArticle(db, { id, title: 'Telescope', feedId, now: now - day });
    if (id !== 'candidate')
      db.prepare(
        `INSERT INTO user_interactions(id,article_id,interaction_type,timestamp,metadata)
      VALUES (?,?,'open',?,'{"preference_deltas":[]}')`,
      ).run(id, id, now - 1000);
  }
  expect(refreshLocalRankingBatch().scored).toBe(16);
  const before = stored('candidate');
  expect(before).toBeGreaterThan(50);
  saveReadingCheckpoint('one', { ratio: 0.6 });
  expect(refreshLocalRankingBatch().scanned).toBe(0);
  saveReadingCheckpoint('one', { ratio: 0.75 });
  expect(refreshLocalRankingBatch().scored).toBe(16);
  expect(stored('candidate')).toBeGreaterThan(before);
  saveReadingCheckpoint('one', { ratio: 0.9 });
  saveReadingCheckpoint('one', { ratio: 0.1, updatedAt: now - 1 });
  expect(refreshLocalRankingBatch().scanned).toBe(0);
  saveReadingCheckpoint('one', { ratio: 0.5 });
  expect(refreshLocalRankingBatch().scored).toBe(16);
  expect(stored('candidate')).toBe(before);
  expect(refreshLocalRankingBatch(now + day).scanned).toBe(0);
  expect(refreshLocalRankingBatch(now + 7 * day).scanned).toBe(16);
  expect(refreshLocalRankingBatch(now + 91 * day).scored).toBe(16);
  expect(refreshLocalRankingBatch(now + 100 * day).scanned).toBe(0);
  expect(stored('candidate')).toBe(50);
  expect(getRankingFeedbackRevision()).toBe(0);
});

function logChoice(id: string, type = 'open', at = now - 1000) {
  handle.db
    .prepare(
      `INSERT INTO user_interactions(id,article_id,interaction_type,timestamp,metadata)
     VALUES (?, ?, ?, ?, '{"preference_deltas":[]}')`,
    )
    .run(id + type, id, type, at);
}

function readingSample() {
  items('base', 12);
  for (const id of ['one', 'two', 'three', 'target']) {
    insertTestArticle(handle.db, {
      id,
      title: 'Telescope ' + id,
      feedId,
      now: now - day,
    });
    if (id !== 'target') logChoice(id);
  }
}

it('applies highlight timing only by choice and can disable recent interests without losing opens', () => {
  const { db } = handle;
  readingSample();
  const choose = (value: string) =>
    applySettingsMutation('reading_interest_mode', value);
  refreshLocalRankingBatch();
  const openScore = stored('target');
  expect(openScore).toBeGreaterThan(50);
  const first = createArticleHighlight('one', { quoteText: 'Private study' });
  expect(calculateHeuristicScore('target')).toBe(openScore);
  expect(refreshLocalRankingBatch().scanned).toBe(0);
  expect(choose('highlights').success).toBe(true);
  expect(refreshLocalRankingBatch().scored).toBe(16);
  const deep = stored('target');
  expect(deep).toBeGreaterThan(openScore);
  expect(choose('highlights').success).toBe(true);
  expect(refreshLocalRankingBatch().scanned).toBe(0);
  expect(choose('off').success).toBe(true);
  expect(refreshLocalRankingBatch().scored).toBe(16);
  expect(stored('target')).toBe(50);
  saveReadingCheckpoint('one', { ratio: 0.8 });
  deleteArticleHighlight('one', first.id);
  expect(refreshLocalRankingBatch().scanned).toBe(0);
  expect(refreshLocalRankingBatch(now + 8 * day).scanned).toBe(0);
  expect(choose('reading').success).toBe(true);
  expect(refreshLocalRankingBatch().scored).toBe(16);
  expect(stored('target')).toBe(deep);
  expect(getRankingFeedbackRevision()).toBe(0);
  expect(
    db.prepare('SELECT COUNT(*) FROM ranking_refresh_queue').pluck().get(),
  ).toBe(0);
  expect(
    db
      .prepare(
        "SELECT COUNT(*) FROM user_interactions WHERE interaction_type='open'",
      )
      .pluck()
      .get(),
  ).toBe(3);
});

it('removes the local bonus from early rows when it is switched off mid-pass', () => {
  readingSample();
  items('older', 65, 2 * day);
  expect(refreshLocalRankingBatch().pending).toBe(true);
  expect(stored('target')).toBeGreaterThan(50);
  expect(applySettingsMutation('reading_interest_mode', 'off').success).toBe(
    true,
  );
  expect(refreshLocalRankingBatch().pending).toBe(true);
  expect(refreshLocalRankingBatch().pending).toBe(true);
  expect(refreshLocalRankingBatch().pending).toBe(false);
  expect(stored('target')).toBe(50);
  expect(refreshLocalRankingBatch().scanned).toBe(0);
});

function useHighlights() {
  handle.db
    .prepare(
      "INSERT INTO app_settings(key,value,updated_at) VALUES ('reading_interest_mode','highlights',?)",
    )
    .run(now);
}

it('refreshes local scores on the first and last qualifying highlights only', () => {
  useHighlights();
  const { db } = handle;
  readingSample();
  refreshLocalRankingBatch();
  const initial = stored('target');
  const add = () => createArticleHighlight('one', { quoteText: 'private' });
  vi.setSystemTime(now - 2000);
  const stale = add();
  vi.setSystemTime(now);
  expect(refreshLocalRankingBatch().scanned).toBe(0);
  const first = add();
  expect(refreshLocalRankingBatch().scored).toBe(16);
  const deep = stored('target');
  expect(deep).toBeGreaterThan(initial);
  const second = add();
  updateArticleHighlight('one', second.id, { note: 'private' });
  reviewHighlight(second.id, 'mute', db, now + day);
  deleteArticleHighlight('one', first.id);
  expect(() => deleteArticleHighlight('one', first.id)).toThrow(
    'Highlight not found',
  );
  expect(refreshLocalRankingBatch().scanned).toBe(0);
  saveReadingCheckpoint('one', { ratio: 0.75 });
  saveReadingCheckpoint('one', { ratio: 0.45 });
  expect(refreshLocalRankingBatch().scanned).toBe(0);
  deleteArticleHighlight('one', second.id);
  expect(refreshLocalRankingBatch().scored).toBe(16);
  expect(stored('target')).toBe(initial);
  deleteArticleHighlight('one', stale.id);
  expect(refreshLocalRankingBatch().scanned).toBe(0);
  saveReadingCheckpoint('one', { ratio: 0.75 });
  expect(refreshLocalRankingBatch().scored).toBe(16);
  expect(stored('target')).toBe(deep);
  deleteArticleHighlight('one', add().id);
  expect(refreshLocalRankingBatch().scanned).toBe(0);
  expect(getRankingFeedbackRevision()).toBe(0);
  expect(
    db.prepare('SELECT count(*) FROM ranking_refresh_queue').pluck().get(),
  ).toBe(0);
  expect(
    db.prepare('SELECT count(*) FROM user_interactions').pluck().get(),
  ).toBe(4);
});

it('only wakes the live poller after a committed change in depth', async () => {
  useHighlights();
  const { db } = handle;
  readingSample();
  refreshLocalRankingBatch();
  const path = join(handle.dir, 'other.db');
  await db.backup(path);
  const other = new Database(path);
  const wake = vi.spyOn(poller, 'scheduleReadingDepthRefresh');
  try {
    registerDbFunctions(other);
    const input = { quoteText: 'private' };
    const first = createArticleHighlight('one', input, other);
    expect(refreshLocalRankingBatch(now, other).scored).toBe(16);
    deleteArticleHighlight('one', first.id, other);
    expect(refreshLocalRankingBatch(now, other).scored).toBe(16);
    expect(refreshLocalRankingBatch().scanned).toBe(0);
    expect(wake).not.toHaveBeenCalled();
    createArticleHighlight('target', input);
    expect(wake).not.toHaveBeenCalled();
    const live = createArticleHighlight('one', input);
    expect(wake).toHaveBeenCalledTimes(1);
    const extra = createArticleHighlight('one', input);
    deleteArticleHighlight('one', live.id);
    expect(wake).toHaveBeenCalledTimes(1);
    deleteArticleHighlight('one', extra.id);
    expect(wake).toHaveBeenCalledTimes(2);
  } finally {
    wake.mockRestore();
    other.close();
  }
});

it('rolls back a highlight if its local score revision fails', () => {
  useHighlights();
  const { db } = handle;
  readingSample();
  db.exec(`CREATE TEMP TRIGGER fail_depth BEFORE INSERT ON app_settings
    WHEN NEW.key='local_ranking_progress_revision' BEGIN SELECT RAISE(ABORT,'failed depth'); END`);
  try {
    expect(() =>
      createArticleHighlight('one', { quoteText: 'private' }),
    ).toThrow('failed depth');
    expect(
      db.prepare('SELECT count(*) FROM article_highlights').pluck().get(),
    ).toBe(0);
  } finally {
    db.exec('DROP TRIGGER fail_depth');
  }
});

it('leaves a library with only passive progress idle', () => {
  items('passive', 70);
  saveReadingCheckpoint('passive0000', { ratio: 0.7 });
  expect(refreshLocalRankingBatch().scanned).toBe(0);
  saveReadingCheckpoint('passive0000', { ratio: 0.8 });
  expect(refreshLocalRankingBatch().scanned).toBe(0);
  expect(progress()).toBeUndefined();
});

it('notices a deep checkpoint that first qualifies after reopening', () => {
  readingSample();
  saveReadingCheckpoint('one', { ratio: 0.8, updatedAt: now - 2000 });
  refreshLocalRankingBatch();
  const initial = stored('target');
  expect(initial).toBeGreaterThan(50);
  saveReadingCheckpoint('one', { ratio: 0.85 });
  expect(refreshLocalRankingBatch().scored).toBe(16);
  expect(stored('target')).toBeGreaterThan(initial);
  saveReadingCheckpoint('one', { ratio: 0.95 });
  expect(refreshLocalRankingBatch().scanned).toBe(0);
  expect(getRankingFeedbackRevision()).toBe(0);
});

it('keeps checkpoints and weekly decay idle below three distinct positive stories', () => {
  useHighlights();
  readingSample();
  handle.db
    .prepare(
      "UPDATE articles SET external_url='https://example.com/one?ref=feed' WHERE id='two'",
    )
    .run();
  refreshLocalRankingBatch();
  expect(stored('target')).toBe(50);
  saveReadingCheckpoint('three', { ratio: 0.85 });
  createArticleHighlight('one', { quoteText: 'private' });
  expect(refreshLocalRankingBatch().scanned).toBe(0);
  expect(refreshLocalRankingBatch(now + 8 * day).scanned).toBe(0);
});

it.each(['save', 'thumbs_down', 'hide', 'open'])(
  'ignores checkpoints and expiry of a copy superseded by a newer %s',
  (type) => {
    useHighlights();
    readingSample();
    insertTestArticle(handle.db, {
      id: 'copy',
      feedId,
      externalUrl: 'https://example.com/original?utm_source=feed',
      now: now - 90 * day,
    });
    insertTestArticle(handle.db, {
      id: 'original',
      feedId,
      now: now - 90 * day,
    });
    logChoice('copy', 'open', now - 90 * day);
    logChoice('original', type);
    refreshLocalRankingBatch();
    saveReadingCheckpoint('copy', { ratio: 0.85 });
    createArticleHighlight('copy', { quoteText: 'private' });
    expect(refreshLocalRankingBatch().scanned).toBe(0);
    expect(refreshLocalRankingBatch(now + 1).scanned).toBe(0);
    if (type === 'open') {
      saveReadingCheckpoint('original', { ratio: 0.85 });
      expect(refreshLocalRankingBatch().scanned).toBe(18);
    }
  },
);

it('uses the same representative as scoring when copies open at the same time', () => {
  readingSample();
  insertTestArticle(handle.db, {
    id: 'syndicated',
    feedId,
    externalUrl: 'https://example.com/one#comments',
    now: now - day,
  });
  logChoice('syndicated');
  refreshLocalRankingBatch();
  const initial = stored('target');
  saveReadingCheckpoint('syndicated', { ratio: 0.85 });
  expect(refreshLocalRankingBatch().scanned).toBe(0);
  saveReadingCheckpoint('one', { ratio: 0.85 });
  expect(refreshLocalRankingBatch().scanned).toBe(17);
  expect(stored('target')).toBeGreaterThan(initial);
});

it.each(['one', 'copy'])(
  'wakes when the final dismissal of %s expires, revealing the third positive story',
  (id) => {
    readingSample();
    insertTestArticle(handle.db, {
      id: 'copy',
      feedId,
      externalUrl: 'https://example.com/one#comments',
      now: now - 90 * day,
    });
    logChoice(id, 'thumbs_down', now - 89 * day);
    logChoice(id, 'hide', now - 80 * day);
    refreshLocalRankingBatch();
    expect(stored('target')).toBe(50);
    expect(refreshLocalRankingBatch(now + 10 * day).scanned).toBe(0);
    expect(refreshLocalRankingBatch(now + 10 * day + 1).scored).toBe(17);
    expect(stored('target')).toBeGreaterThan(50);
    expect(getRankingFeedbackRevision()).toBe(0);
  },
);

it.each([88, 89])(
  'stays dormant when another positive expires at or before reactivation (%i days old)',
  (age) => {
    readingSample();
    handle.db
      .prepare(
        "UPDATE user_interactions SET timestamp=? WHERE article_id='two'",
      )
      .run(now - age * day);
    logChoice('one', 'hide', now - 88 * day);
    refreshLocalRankingBatch();
    expect(refreshLocalRankingBatch(now + 3 * day).scanned).toBe(0);
  },
);

it.each(['current', 'legacy'])(
  'revisits early rows when evidence expires mid-pass with a %s cursor',
  (cursor) => {
    readingSample();
    items('older', 60, 2 * day);
    expect(refreshLocalRankingBatch().pending).toBe(true);
    expect(stored('target')).toBeGreaterThan(50);
    if (cursor === 'legacy')
      handle.db
        .prepare(
          "UPDATE app_settings SET value=json_remove(value,'$.reviewAt') WHERE key='local_ranking_pass'",
        )
        .run();
    const later = now + 91 * day;
    expect(refreshLocalRankingBatch(later).pending).toBe(true);
    expect(refreshLocalRankingBatch(later).pending).toBe(true);
    expect(stored('target')).toBe(50);
    expect(refreshLocalRankingBatch(later).pending).toBe(false);
    expect(refreshLocalRankingBatch(later).scanned).toBe(0);
  },
);

it('does not rescan bookmarks on each visible page or write unchanged scores at the end of a pass', () => {
  const { db } = handle;
  items('saved', 130);
  db.prepare('UPDATE articles SET saved=1').run();
  db.prepare("UPDATE articles SET hidden=1 WHERE id='saved0000'").run();
  revision(1);
  const batches = [];
  for (let i = 0; i < 6; i++) {
    const result = refreshLocalRankingBatch();
    batches.push(result);
    if (!result.pending) break;
  }
  expect(batches.map((b) => b.scanned)).toEqual([64, 64, 64, 64, 3]);
  expect(batches.reduce((sum, b) => sum + b.scored, 0)).toBe(130);
  expect(stored('saved0000')).toBe(60);
  db.prepare('UPDATE articles SET saved=0,hidden=0,heuristic_score=50').run();
  db.prepare('DELETE FROM articles WHERE id>=?').run('saved0065');
  revision(2);
  db.exec(`CREATE TEMP TRIGGER reject_noops BEFORE UPDATE OF heuristic_score ON articles
    BEGIN SELECT RAISE(ABORT,'rewrote unchanged score'); END`);
  try {
    expect(refreshLocalRankingBatch().scored).toBe(64);
    expect(refreshLocalRankingBatch().scored).toBe(1);
  } finally {
    db.exec('DROP TRIGGER reject_noops');
  }
});
it('honors a completed global rebuild and does not rescan reset training on the next timer', () => {
  items('reset', 85);
  revision(1);
  expect(refreshLocalRankingBatch().pending).toBe(true);
  refreshRankingAfterGlobalProfileMutation({ interactionsCleared: true });
  expect(refreshLocalRankingBatch().scanned).toBe(0);
  expect(refreshLocalRankingBatch(now + 100 * day).scanned).toBe(0);
});
it('ignores depth on withdrawn, reset, forgotten, dismissed, superseded and expired choices', () => {
  useHighlights();
  const { db } = handle;
  items('old', 10);
  const add =
    db.prepare(`INSERT INTO user_interactions(id,article_id,interaction_type,timestamp,metadata)
    VALUES (?,?,?,?,?)`);
  const log = (i: number, type = 'open', extra = {}, at = now - 500) => {
    const id = 'old000' + i;
    add.run(
      id + type,
      id,
      type,
      at,
      JSON.stringify({ preference_deltas: [], ...extra }),
    );
  };
  for (let i = 0; i < 5; i++) log(i);
  log(3, 'save');
  log(4, 'hide');
  log(5, 'open', { undone_at: now });
  log(6, 'open', { training_reset_at: now });
  log(7, 'open', {}, now - 91 * day);
  log(8, 'open', { reading_interest_exclusions: ['removed'] });
  log(9, 'thumbs_up');
  refreshLocalRankingBatch();
  for (let i = 3; i <= 9; i++) {
    const id = 'old000' + i;
    const highlight = createArticleHighlight(id, { quoteText: 'private' });
    deleteArticleHighlight(id, highlight.id);
    saveReadingCheckpoint(id, { ratio: 0.85 });
  }
  expect(refreshLocalRankingBatch().scanned).toBe(0);
});
it('drains separate local batches without waking the feed worker and cancels them on stop', async () => {
  const { db } = handle;
  items('many', 160);
  db.prepare('UPDATE articles SET heuristic_score=8').run();
  revision(1);
  vi.useRealTimers();
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  vi.setSystemTime(now);
  try {
    startPolling();
    await pollFeeds(now);
    expect(stored('many0159')).toBe(50);
    expect(stored('many0000')).toBe(8);
    const prepare = db.prepare.bind(db);
    const spy = vi.spyOn(db, 'prepare').mockImplementation(((sql: string) => {
      if (sql.includes('fetch_count_since_change'))
        throw new Error('Unexpected feed poll');
      return prepare(sql);
    }) as typeof db.prepare);
    try {
      await vi.advanceTimersByTimeAsync(510);
      expect(stored('many0050')).toBe(50);
      expect(
        spy.mock.calls.some(([sql]) =>
          String(sql).includes('fetch_count_since_change'),
        ),
      ).toBe(false);
    } finally {
      spy.mockRestore();
    }
    stopPolling();
    await vi.advanceTimersByTimeAsync(4000);
    expect(stored('many0000')).toBe(8);
    expect(refreshLocalRankingBatch().scanned).toBe(32);
    expect(stored('many0000')).toBe(50);
  } finally {
    stopPolling();
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(now);
  }
});
