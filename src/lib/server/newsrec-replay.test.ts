/**
 * Optional first-list Portuguese headline study. See docs/ranking-evaluation.md
 * for attribution, protocol and the distinction between votes and truth labels.
 */
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { closeDb, getDb } from './db/index';
import { initializeDatabase } from './db/migrate';
import {
  calculateHeuristicScoresForArticles,
  updatePreferenceMemoryFromInteractions,
} from './preferences';
import { concordance, summarize, type Observations } from './replay-metrics';

type Reader = {
  at: number;
  history: { at: number; id: string; type: 'thumbs_up' | 'thumbs_down' }[];
  ids: string[];
  positives: string[];
  negatives: string[];
};
type Titles = Record<string, string>;

function scoreFirstList(
  { at, history, ids }: Pick<Reader, 'at' | 'history' | 'ids'>,
  titles: Titles,
) {
  const db = getDb();
  if (!db.memory) throw new Error('Refusing to use an on-disk database');
  const shown = new Set(ids);
  if (
    shown.size !== 20 ||
    ids.length !== 20 ||
    !history.length ||
    !Number.isSafeInteger(at)
  )
    throw new Error(
      'Expected prior ratings and one list of 20 distinct articles',
    );
  db.exec('SAVEPOINT reader');
  try {
    db.exec(
      "INSERT INTO feeds(id,url,title,created_at,updated_at) VALUES('study','https://example.org','Study',1,1)",
    );
    const insert = db.prepare(`INSERT INTO articles
      (id,url,feed_id,title,fetched_at,created_at,updated_at,thumbs_up,thumbs_down)
      VALUES(?,?,'study',?,?,?,?,?,?)`);
    const log =
      db.prepare(`INSERT INTO user_interactions(id,article_id,interaction_type,timestamp,metadata)
      VALUES(?,?,?,?,?)`);
    function add(id: string, time: number, choice?: string) {
      if (!titles[id]) throw new Error('Missing title');
      insert.run(
        id,
        'https://example.org/' + id,
        titles[id],
        time,
        time,
        time,
        Number(choice === 'thumbs_up'),
        Number(choice === 'thumbs_down'),
      );
    }
    let previous = -Infinity;
    for (const { at: time, id, type } of history) {
      if (
        shown.has(id) ||
        !Number.isSafeInteger(time) ||
        time >= at ||
        time < previous ||
        (type !== 'thumbs_up' && type !== 'thumbs_down')
      )
        throw new Error('Invalid pre-list feedback');
      previous = time;
      vi.setSystemTime(time);
      add(id, time, type);
      const { deltasByItem } = updatePreferenceMemoryFromInteractions([
        { articleId: id, type },
      ]);
      log.run(
        id,
        id,
        type,
        time,
        JSON.stringify({ preference_deltas: deltasByItem[0] }),
      );
    }
    vi.setSystemTime(at);
    for (const id of ids) add(id, at);
    // No publication dates are available. Compare local scores before
    // freshness or source penalties and split score ties equally.
    const baseline = calculateHeuristicScoresForArticles(ids, {
      db,
      now: at,
      readingInterests: null,
    });
    const ranked = calculateHeuristicScoresForArticles(ids, { db, now: at });
    return { baseline, ranked };
  } finally {
    db.exec('ROLLBACK TO reader; RELEASE reader');
  }
}

function evaluate(reader: Reader, titles: Titles): Observations {
  const metrics: Observations = new Map();
  const { positives, negatives } = reader;
  const rated = [...positives, ...negatives];
  if (
    new Set(rated).size !== rated.length ||
    rated.some((id) => !reader.ids.includes(id))
  )
    throw new Error('Invalid first-list ratings');
  if (!positives.length || !negatives.length) return metrics;
  const scores = scoreFirstList(reader, titles);
  for (const [name, values] of Object.entries(scores)) {
    const items = rated.map((id) => {
      const score = values.get(id);
      if (score === undefined || !Number.isFinite(score))
        throw new Error('Missing local score');
      return { id, score };
    });
    metrics.set(name + '.concordance', [
      concordance(items, new Set(positives)),
    ]);
  }
  return metrics;
}

beforeAll(() => {
  vi.stubEnv('DATABASE_URL', ':memory:');
  if (!getDb().memory) throw new Error('Replay requires an in-memory database');
  initializeDatabase();
  vi.useFakeTimers({ toFake: ['Date'] });
});

afterAll(() => {
  vi.useRealTimers();
  closeDb();
  vi.unstubAllEnvs();
});

const reader: Reader = {
  at: 1_560_000_000_000,
  history: [
    { id: 'event-a', type: 'thumbs_up', at: 1_559_999_960_000 },
    { id: 'event-b', type: 'thumbs_down', at: 1_559_999_970_000 },
    { id: 'event-c', type: 'thumbs_up', at: 1_559_999_980_000 },
    { id: 'event-d', type: 'thumbs_up', at: 1_559_999_990_000 },
  ],
  ids: Array.from({ length: 20 }, (_, i) => String(i)),
  positives: ['0'],
  negatives: ['1'],
};

const titles: Titles = {
  ...Object.fromEntries(reader.ids.map((id) => [id, 'Prêmio cultural ' + id])),
  'event-a': 'Energia solar no Brasil',
  'event-b': 'Exposição ferroviária municipal',
  'event-c': 'Energia solar em escolas',
  'event-d': 'Energia solar nas cidades',
  '0': 'Descobertas sobre energia solar',
  '1': 'Exposição ferroviária regional',
};

it('compares only explicit opposite votes, scores ties fairly and isolates readers', () => {
  const observations = evaluate(reader, titles);
  expect(observations.get('ranked.concordance')).toEqual([1]);
  expect(
    evaluate({ ...reader, positives: ['1'], negatives: ['0'] }, titles).get(
      'ranked.concordance',
    ),
  ).toEqual([0]);
  expect(evaluate({ ...reader, negatives: [] }, titles).size).toBe(0);
  const sameTitle = { ...titles, '1': titles['0'] };
  expect(evaluate(reader, sameTitle).get('ranked.concordance')).toEqual([0.5]);
  expect(
    getDb().prepare('SELECT COUNT(*) FROM user_interactions').pluck().get(),
  ).toBe(0);
  expect(
    getDb()
      .prepare('SELECT COUNT(*) FROM user_preference_memory')
      .pluck()
      .get(),
  ).toBe(0);
});

it('rejects late votes, previously rated candidates and ambiguous outcomes', () => {
  const last = reader.history.at(-1)!;
  for (const bad of [
    { ...last, at: reader.at },
    { ...last, id: reader.ids[0] },
  ])
    expect(() =>
      scoreFirstList(
        { ...reader, history: [...reader.history.slice(0, -1), bad] },
        titles,
      ),
    ).toThrow('Invalid pre-list feedback');
  expect(() => evaluate({ ...reader, negatives: ['0'] }, titles)).toThrow(
    'Invalid first-list ratings',
  );
  expect(() => evaluate({ ...reader, positives: ['unseen'] }, titles)).toThrow(
    'Invalid first-list ratings',
  );
  expect(getDb().prepare('SELECT COUNT(*) FROM articles').pluck().get()).toBe(
    0,
  );
});

const dataset = process.env.NEWSREC_DATASET;
if (dataset) {
  it('replays the first NewsREC lists', { timeout: 120000 }, () => {
    const data: { split: string; titles: Titles; readers: Reader[] } =
      JSON.parse(readFileSync(dataset, 'utf8'));
    if (!['dev', 'test'].includes(data.split))
      throw new Error('Prepare a NewsREC reader split');
    const readers = data.readers.map((r) => evaluate(r, data.titles));
    const chance = readers.map((r) =>
      r.size
        ? new Map([
            ['baseline.concordance', [0.5]],
            ['ranked.concordance', r.get('ranked.concordance')!],
          ])
        : r,
    );
    const report = summarize(readers);
    expect(report.length).toBeGreaterThan(0);
    console.log(
      'NewsREC',
      data.split,
      data.readers.length,
      'readers',
      JSON.stringify({ vsPreferences: report, vsChance: summarize(chance) }),
    );
  });
}
