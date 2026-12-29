/**
 * Optional second corpus for conditional engagement after a view.
 * See docs/ranking-evaluation.md for attribution, setup and limitations.
 */
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { closeDb, getDb } from './db/index';
import { initializeDatabase } from './db/migrate';
import { updatePreferenceMemoryFromInteractions } from './preferences';
import { type Observations, summarize } from './replay-metrics';
import { replayScores } from './replay-scores';

type Article = {
  id: string;
  title: string;
  lead: string;
  source: string;
  published: number;
  opened: number;
};

type Reader = {
  history: Article[];
  sessions: { at: number; ids: string[]; positives: string[] }[];
};

function concordance(
  rows: { id: string; score: number }[],
  positives: Set<string>,
) {
  let n = 0,
    wins = 0;
  for (const a of rows) {
    if (!positives.has(a.id)) continue;
    for (const b of rows) {
      if (positives.has(b.id)) continue;
      n++;
      if (a.score > b.score) wins++;
      else if (a.score === b.score) wins += 0.5;
    }
  }
  if (!n) throw new Error('Expected both outcomes');
  return wins / n;
}

function replay(reader: Reader): Observations {
  const db = getDb();
  if (!db.memory) throw new Error('Replay requires an in-memory database');
  const feed =
    db.prepare(`INSERT OR IGNORE INTO feeds(id,url,title,created_at,updated_at)
    VALUES (?,?,?,1,1)`);
  const add = db.prepare(`INSERT INTO articles
    (id,url,feed_id,title,summary,published_at,fetched_at,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?)`);
  const log =
    db.prepare(`INSERT INTO user_interactions(id, article_id, interaction_type, timestamp, metadata)
    VALUES (?,?,'open',?,?)`);
  const byId = new Map(reader.history.map((x) => [x.id, x]));
  const observations: Observations = new Map();
  function insert(a: Article, time: number) {
    const source = a.source || 'unknown';
    feed.run(
      source,
      'https://example.org/feed/' + encodeURIComponent(source),
      source,
    );
    add.run(
      a.id,
      'https://example.org/' + a.id,
      source,
      a.title,
      a.lead,
      a.published,
      time,
      time,
      time,
    );
  }
  db.exec('SAVEPOINT reader');
  try {
    let offset = 0;
    let previous = -Infinity;
    for (const session of reader.sessions) {
      const { at, ids } = session;
      if (at < previous) throw new Error('Unsorted sessions');
      previous = at;
      while (
        offset < reader.history.length &&
        reader.history[offset].opened < at
      ) {
        const past = reader.history[offset++];
        vi.setSystemTime(past.opened);
        insert(past, past.opened);
        const { deltasByItem } = updatePreferenceMemoryFromInteractions([
          { articleId: past.id, type: 'open' },
        ]);
        log.run(
          past.id,
          past.id,
          past.opened,
          JSON.stringify({ preference_deltas: deltasByItem[0] }),
        );
        db.prepare('UPDATE articles SET read=1, read_at=? WHERE id=?').run(
          past.opened,
          past.id,
        );
      }
      vi.setSystemTime(at);
      // Evaluated sessions can overlap. Do not count candidates as catalog
      // history until the view has actually happened.
      db.exec('SAVEPOINT candidates');
      for (const id of ids) {
        const a = byId.get(id);
        if (!a || a.published >= at || a.opened < at)
          throw new Error('Ineligible candidate');
        // The entire candidate set is available together. Never expose the
        // future view time, within-session order, or outcome to the ranker.
        insert(a, at);
      }
      const scores = replayScores(db, ids, at);
      db.exec('ROLLBACK TO candidates; RELEASE candidates');
      const positives = new Set(session.positives);
      for (const [model, values] of Object.entries(scores)) {
        const key = model + '.concordance';
        const observationsForModel = observations.get(key) ?? [];
        observationsForModel.push(concordance(values, positives));
        observations.set(key, observationsForModel);
      }
    }
    return observations;
  } finally {
    db.exec('ROLLBACK TO reader; RELEASE reader');
  }
}

beforeAll(() => {
  vi.stubEnv('DATABASE_URL', ':memory:');
  if (!getDb().memory) throw new Error('Refusing to use an on-disk database');
  initializeDatabase();
  vi.useFakeTimers({ toFake: ['Date'] });
});
afterAll(() => {
  vi.useRealTimers();
  closeDb();
  vi.unstubAllEnvs();
});

it('compares positives with other viewed stories, assigning half credit to ties', () => {
  const items = [
    { id: 'a', score: 1 },
    { id: 'b', score: 2 },
    { id: 'c', score: 2 },
  ];
  expect(concordance(items, new Set(['b']))).toBe(0.75);
  expect(concordance(items, new Set(['b', 'c']))).toBe(1);
  expect(concordance(items, new Set(['a']))).toBe(0);
  expect(() => concordance(items, new Set())).toThrow('both outcomes');
});

it('uses only strictly earlier views and isolates readers even if a session fails', () => {
  const at = Date.UTC(2020, 1, 2);
  const make = (id: string, title: string, opened: number): Article => ({
    id,
    title,
    lead: '',
    source: id,
    published: at - 10_000,
    opened,
  });
  const reader: Reader = {
    history: [
      make('a', 'Lunar orbit', at - 1000),
      make('b', 'Lunar orbit', at - 900),
      make('c', 'Lunar orbit', at - 800),
      make('d', 'Biology', at - 700),
      make('e', 'Biology', at - 600),
      make('z', 'Music', at - 400),
      make('f', 'Biology', at),
      make('g', 'Biology', at),
      make('h', 'Biology', at),
      make('x', 'Lunar orbit', at + 5),
      make('y', 'Biology', at + 10),
    ],
    sessions: [{ at, ids: ['y', 'x'], positives: ['x'] }],
  };
  const first = replay(reader);
  expect(first.get('baseline.concordance')).toEqual([0.5]);
  expect(first.get('ranked.concordance')).toEqual([1]);
  // In an overlapping session, future views supply no background corpus.
  const overlap: Reader = {
    history: reader.history.map((row) =>
      ['f', 'g', 'h'].includes(row.id) ? { ...row, title: 'Lunar orbit' } : row,
    ),
    sessions: [
      { at: at - 500, ids: ['f', 'g', 'h'], positives: ['f'] },
      ...reader.sessions,
    ],
  };
  expect(replay(overlap).get('ranked.concordance')?.[1]).toBe(1);
  reader.sessions[0].positives = ['y'];
  expect(replay(reader).get('ranked.concordance')).toEqual([0]);
  reader.sessions[0].ids.push('a');
  expect(() => replay(reader)).toThrow('Ineligible');
  for (const table of [
    'articles',
    'feeds',
    'user_interactions',
    'user_preference_memory',
  ]) {
    expect(
      getDb()
        .prepare('SELECT COUNT(*) FROM ' + table)
        .pluck()
        .get(),
    ).toBe(0);
  }
});

const dataset = process.env.DESKDROP_DATASET;
if (dataset) {
  it('replays DeskDrop v5 sessions', { timeout: 600_000 }, () => {
    const readers: Reader[] = JSON.parse(readFileSync(dataset, 'utf8'));
    const report = summarize(readers.map(replay));
    expect(report.length).toBeGreaterThan(0);
    console.table(report);
  });
}
