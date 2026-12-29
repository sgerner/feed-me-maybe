import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import {
  createTestDb,
  insertTestArticle,
  insertTestFeed,
  type TestDbHandle,
} from './db/test-db';
import { applyArticleState, undoArticleState } from './article-state';
import { calculateHeuristicScore } from './preferences';
import { refreshLocalRankingBatch } from './local-ranking-refresh';
import { getRankingFeedbackRevision } from './ranking-freshness';
import { saveReadingCheckpoint } from './interactions';
import { pollFeeds } from './poller';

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
  expect(plan).toContain('SEARCH a USING INDEX idx_articles_saved_order');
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
  expect(refreshLocalRankingBatch().scored).toBe(2);
  for (const id of [
    'hidden',
    'snoozed',
    'partial',
    'rejected',
    'disabled',
    'cleared',
  ])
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
  expect(refreshLocalRankingBatch(now + 91 * day).scored).toBe(16);
  expect(stored('candidate')).toBe(50);
  expect(getRankingFeedbackRevision()).toBe(0);
});
