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
  removed: number | null;
};

const histories = [
  'views',
  'views+feedback',
  'catalog',
  'catalog+feedback',
  'legacy',
] as const;
type History = (typeof histories)[number];
type Action = {
  id: string;
  type: 'open' | 'thumbs_up' | 'save';
  at: number;
};

type Reader = {
  history: Action[];
  own: string[];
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

function replay(
  reader: Reader,
  catalog: Article[],
  mode: History,
  score = replayScores,
): Observations {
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
    VALUES (?,?,?,?,?)`);
  const mark = {
    open: db.prepare('UPDATE articles SET read=1, read_at=? WHERE id=?'),
    thumbs_up: db.prepare(
      'UPDATE articles SET thumbs_up=1, updated_at=? WHERE id=?',
    ),
    save: db.prepare('UPDATE articles SET saved=1, saved_at=? WHERE id=?'),
  };
  const remove = db.prepare('DELETE FROM articles WHERE id=?');
  const byId = new Map(catalog.map((x) => [x.id, x]));
  const own = new Set(reader.own);
  const opened = new Map(
    reader.history.filter((a) => a.type === 'open').map((a) => [a.id, a.at]),
  );
  const includeCatalog = mode.startsWith('catalog');
  const includeFeedback = mode.endsWith('+feedback');
  const timeline: (
    Action | { id: string; type: 'share' | 'remove'; at: number }
  )[] = reader.history.filter((a) => includeFeedback || a.type === 'open');
  if (mode !== 'legacy') {
    for (const { id, published, removed } of catalog) {
      if (own.has(id)) continue;
      if (includeCatalog) timeline.push({ id, type: 'share', at: published });
      // Deleting an unseen share is a no-op in views mode.
      if (removed !== null) timeline.push({ id, type: 'remove', at: removed });
    }
    // Removals take effect at the cutoff. All other events must precede it.
    timeline.sort(
      (a, b) =>
        a.at - b.at ||
        Number(b.type === 'remove') - Number(a.type === 'remove'),
    );
  }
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
      while (offset < timeline.length) {
        const { id, type, at: time } = timeline[offset];
        if (time > at || (time === at && type !== 'remove')) break;
        offset++;
        const article = byId.get(id);
        if (!article || own.has(id)) throw new Error('Ineligible article');
        if (type === 'remove') {
          remove.run(id);
          continue;
        }
        if (type === 'share') {
          insert(article, time);
          continue;
        }
        if (
          article.published >= time ||
          (article.removed !== null && article.removed <= time)
        )
          throw new Error('Interaction outside share lifetime');
        vi.setSystemTime(time);
        if (!includeCatalog && type === 'open') insert(article, time);
        const { deltasByItem } = updatePreferenceMemoryFromInteractions([
          { articleId: id, type },
        ]);
        log.run(
          type === 'open' ? id : `${type}:${id}`,
          id,
          type,
          time,
          JSON.stringify({ preference_deltas: deltasByItem[0] }),
        );
        mark[type].run(time, id);
      }
      vi.setSystemTime(at);
      db.exec('SAVEPOINT candidates');
      for (const id of ids) {
        const a = byId.get(id);
        const view = opened.get(id);
        if (
          !a ||
          own.has(id) ||
          a.published >= at ||
          view === undefined ||
          view < at ||
          (a.removed !== null && a.removed <= view)
        )
          throw new Error('Ineligible candidate');
        // Catalog stories already exist by share time. In views-only mode,
        // expose candidates just for scoring, even if sessions overlap.
        if (!includeCatalog) insert(a, at);
      }
      const scores = score(db, ids, at);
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
  const catalog: Article[] = [];
  const make = (id: string, title: string, opened: number): Action => {
    catalog.push({
      id,
      title,
      lead: '',
      source: id,
      published: at - 10_000,
      removed: null,
    });
    return { id, type: 'open', at: opened };
  };
  const reader: Reader = {
    own: [],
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
  const first = replay(reader, catalog, 'views');
  expect(first.get('baseline.concordance')).toEqual([0.5]);
  expect(first.get('ranked.concordance')).toEqual([1]);
  // In an overlapping session, future views supply no background corpus.
  const overlap: Reader = {
    ...reader,
    sessions: [
      { at: at - 500, ids: ['f', 'g', 'h'], positives: ['f'] },
      ...reader.sessions,
    ],
  };
  const changed = catalog.map((row) =>
    ['f', 'g', 'h'].includes(row.id) ? { ...row, title: 'Lunar orbit' } : row,
  );
  expect(replay(overlap, changed, 'views').get('ranked.concordance')?.[1]).toBe(
    1,
  );
  reader.sessions[0].positives = ['y'];
  expect(replay(reader, catalog, 'views').get('ranked.concordance')).toEqual([
    0,
  ]);
  reader.sessions[0].ids.push('a');
  expect(() => replay(reader, catalog, 'views')).toThrow('Ineligible');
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

it('replays only available shares and earlier actions across overlapping sessions', () => {
  const share = (
    id: string,
    published = 1,
    removed: number | null = null,
  ): Article => ({
    id,
    title: 'Orbit ' + id,
    lead: '',
    source: id,
    published,
    removed,
  });
  const catalog = [
    share('a'),
    share('b'),
    share('c'),
    share('d'),
    share('past'),
    share('own'),
    share('removed', 2, 18),
    share('withdrawn', 2, 20),
    share('background', 10),
    share('future', 20),
  ];
  const reader: Reader = {
    own: ['own'],
    history: [
      { id: 'past', type: 'open', at: 3 },
      { id: 'withdrawn', type: 'open', at: 5 },
      { id: 'withdrawn', type: 'save', at: 7 },
      { id: 'past', type: 'save', at: 8 },
      { id: 'a', type: 'open', at: 11 },
      { id: 'a', type: 'thumbs_up', at: 19 },
      { id: 'past', type: 'thumbs_up', at: 20 },
      { id: 'c', type: 'open', at: 21 },
      { id: 'a', type: 'save', at: 22 },
      { id: 'b', type: 'open', at: 23 },
      { id: 'd', type: 'open', at: 24 },
    ],
    sessions: [
      { at: 10, ids: ['a', 'b'], positives: ['a'] },
      { at: 20, ids: ['c', 'd'], positives: ['c'] },
    ],
  };
  for (const mode of histories) {
    replay(reader, catalog, mode, (db, ids, at) => {
      const first = at === 10;
      const shared = mode === 'catalog' || mode === 'catalog+feedback';
      const explicit = mode === 'views+feedback' || mode === 'catalog+feedback';
      const retained = first || mode === 'legacy';
      const available = db
        .prepare('SELECT id FROM articles ORDER BY id')
        .pluck()
        .all();
      const expected = shared
        ? first
          ? ['a', 'b', 'c', 'd', 'past', 'removed']
          : ['a', 'b', 'background', 'c', 'd', 'past']
        : first
          ? ['a', 'b', 'past']
          : ['a', 'c', 'd', 'past'];
      if (retained) expected.push('withdrawn');
      expect(available).toEqual(expected);
      const actions = db
        .prepare(
          'SELECT article_id, interaction_type, timestamp FROM user_interactions ORDER BY timestamp',
        )
        .raw()
        .all();
      expect(actions).toEqual([
        ['past', 'open', 3],
        ...(retained ? [['withdrawn', 'open', 5]] : []),
        ...(retained && explicit ? [['withdrawn', 'save', 7]] : []),
        ...(explicit ? [['past', 'save', 8]] : []),
        ...(first ? [] : [['a', 'open', 11]]),
        ...(!first && explicit ? [['a', 'thumbs_up', 19]] : []),
      ]);
      if (explicit) {
        expect(
          db
            .prepare(
              "SELECT saved_at, thumbs_up, fetched_at FROM articles WHERE id='past'",
            )
            .raw()
            .get(),
        ).toEqual([8, 0, shared ? 1 : 3]);
        expect(
          db
            .prepare("SELECT thumbs_up, saved FROM articles WHERE id='a'")
            .raw()
            .get(),
        ).toEqual([first ? 0 : 1, 0]);
        expect(
          db
            .prepare('SELECT MAX(last_reinforced) FROM user_preference_memory')
            .pluck()
            .get(),
        ).toBe(first ? 8 : 19);
      }
      return replayScores(db, ids, at);
    });
  }
});

const dataset = process.env.DESKDROP_DATASET;
if (dataset) {
  it('replays DeskDrop v5 sessions', { timeout: 600_000 }, () => {
    const mode = histories.find(
      (value) => value === (process.env.DESKDROP_HISTORY ?? 'views'),
    );
    if (!mode)
      throw new Error(
        'Use DESKDROP_HISTORY with one of ' + histories.join(', '),
      );
    const {
      split,
      catalog,
      readers,
    }: { split: string; catalog: Article[]; readers: Reader[] } = JSON.parse(
      readFileSync(dataset, 'utf8'),
    );
    if (!readers || !catalog || !['dev', 'test', 'all'].includes(split))
      throw new Error(
        'Prepare DeskDrop again using scripts/prepare_deskdrop.py',
      );
    const report = summarize(
      readers.map((reader) => replay(reader, catalog, mode)),
    );
    console.log('DeskDrop v5', split, mode);
    expect(report.length).toBeGreaterThan(0);
    console.table(report);
  });
}
