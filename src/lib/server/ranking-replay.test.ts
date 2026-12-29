/**
 * Local recommendation replay. The synthetic cases run in CI. The external
 * IDEA study is opt-in and never downloaded by the tests or application.
 * See docs/ranking-evaluation.md for the protocol and limitations.
 */
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type Database from 'better-sqlite3';
import { closeDb, getDb } from '#lib/server/db/index.ts';
import { initializeDatabase } from '#lib/server/db/migrate.ts';
import {
  calculateHeuristicScoresForArticles,
  updatePreferenceMemoryFromInteractions,
} from '#lib/server/preferences.ts';
import {
  buildFeedDiversityCte,
  diversifiedOrderByClause,
  chronologicalOrderByClause,
} from '#lib/server/ranking.ts';

type Article = {
  articleId: string;
  title: string;
  lead: string;
  author: string;
  primaryCategory: string;
  outlet: string;
  datePublished: string;
};

type Recommendation = {
  informfully_id: string;
  articleId: string;
  createdAt: string;
  prediction?: number;
  flag: string;
};

type Interaction = {
  informfully_id: string;
  articleId: string;
  createdAt: string;
  updatedAt: string;
  duration: number;
  maxScrolledContent: number;
};

type Slate = {
  time: number;
  candidates: Article[];
  unpromoted: Set<string>;
  positions?: Map<string, number>;
  opened: Map<string, number>;
  engaged: Set<string>;
};

function timestamp(value: string): number {
  const time = Date.parse(value.replace(' ', 'T') + 'Z');
  if (!Number.isFinite(time)) throw new Error('Invalid IDEA timestamp');
  return time;
}

function groupBy<T>(rows: T[], key: (row: T) => string): Record<string, T[]> {
  const groups: Record<string, T[]> = Object.create(null);
  for (const row of rows) (groups[key(row)] ??= []).push(row);
  return groups;
}

const DAY = 86_400_000;

/** Each daily list can straddle two seconds and can repeat an article. */
function makeSlates(
  articles: Map<string, Article>,
  recommendations: Recommendation[],
  interactions: Interaction[],
): Slate[] {
  const days = groupBy(recommendations, (row) => row.createdAt.slice(0, 10));
  const slates = Object.keys(days)
    .sort()
    .map((date) => {
      const rows = days[date]!;
      const candidates = [...new Set(rows.map((r) => r.articleId))].map(
        (id) => {
          const article = articles.get(id);
          if (!article) throw new Error('Missing IDEA article');
          return article;
        },
      );
      const promoted = new Set(
        rows.filter((r) => r.flag !== 'none').map((r) => r.articleId),
      );
      // A repeated article can have different positions. Its original
      // exposure is ambiguous, so omit it only from the matched diagnostic.
      const positions = new Map<string, number>();
      for (const [id, appearances] of Object.entries(
        groupBy(rows, (r) => r.articleId),
      )) {
        const position = appearances[0].prediction;
        if (
          position !== undefined &&
          appearances.every((r) => r.prediction === position)
        )
          positions.set(id, position);
      }
      return {
        time: Math.max(...rows.map((r) => timestamp(r.createdAt))),
        candidates,
        unpromoted: new Set(
          candidates.map((a) => a.articleId).filter((id) => !promoted.has(id)),
        ),
        positions,
        opened: new Map<string, number>(),
        engaged: new Set<string>(),
      };
    });

  for (const [index, slate] of slates.entries()) {
    const end = Math.min(slate.time + DAY, slates[index + 1]?.time ?? Infinity);
    const ids = new Set(slate.candidates.map((article) => article.articleId));
    for (const event of interactions) {
      if (!ids.has(event.articleId)) continue;
      const when = timestamp(event.createdAt);
      if (when < slate.time || when >= end) continue;
      const first = slate.opened.get(event.articleId) ?? Infinity;
      slate.opened.set(event.articleId, Math.min(first, when));
      // Duration and max scroll are cumulative. A later session must not supply
      // an earlier day's outcome. Cap idle tabs and require some reading depth.
      if (
        timestamp(event.updatedAt) < end &&
        event.duration >= 30_000 &&
        event.duration <= 1_800_000 &&
        event.maxScrolledContent >= 0.5
      ) {
        slate.engaged.add(event.articleId);
      }
    }
  }
  return slates;
}

function* readIdea(
  directory: string,
  split: 'dev' | 'test',
): Generator<Slate[]> {
  function load<T>(name: string): T[] {
    const rows: unknown = JSON.parse(
      readFileSync(join(directory, name + '.json'), 'utf8'),
    );
    if (!Array.isArray(rows)) throw new Error('Expected an IDEA collection');
    return rows as T[];
  }
  const articles = new Map(
    load<Article>('articles').map((a) => [a.articleId, a]),
  );
  const byReader = (row: Recommendation | Interaction) => row.informfully_id;
  const lists = groupBy(load<Recommendation>('recommendations'), byReader);
  const events = groupBy(load<Interaction>('interactions'), byReader);
  for (const [id, rows] of Object.entries(lists)) {
    const dev = createHash('sha256').update(id).digest()[0] < 64;
    if (dev === (split === 'dev'))
      yield makeSlates(articles, rows!, events[id] ?? []);
  }
}

type Ordering = { newest: string[]; baseline: string[]; ranked: string[] };
type Observations = Map<string, number[]>;

function mean(values: number[]): number {
  return values.reduce((a, b) => a + b, 0) / values.length;
}

/** Binary gain. Days with no recorded positive cannot identify a better order. */
function ndcg(order: string[], relevant: Set<string>, k = 5): number | null {
  let ideal = 0;
  let actual = 0;
  let hits = 0;
  for (const [position, id] of order.entries()) {
    if (!relevant.has(id)) continue;
    if (position < k) actual += 1 / Math.log2(2 + position);
    ideal += 1 / Math.log2(2 + hits);
    if (++hits === k) break;
  }
  return ideal > 0 ? actual / ideal : null;
}

function measure(slate: Slate, orders: Ordering, scores: Observations) {
  const sources = new Map(slate.candidates.map((a) => [a.articleId, a.outlet]));
  function record(key: string, value: number | null) {
    if (value == null) return;
    const values = scores.get(key) ?? [];
    values.push(value);
    scores.set(key, values);
  }
  const opened = new Set(slate.opened.keys());
  for (const [model, order] of Object.entries(orders)) {
    record(
      model + '.sources@5',
      new Set(order.slice(0, 5).map((id) => sources.get(id))).size,
    );
    record(model + '.open@5', ndcg(order, opened));
    record(model + '.open@10', ndcg(order, opened, 10));
    record(model + '.engaged@5', ndcg(order, slate.engaged));
    const regular = order.filter((id) => slate.unpromoted.has(id));
    record(model + '.unpromotedOpen@5', ndcg(regular, opened));
    record(model + '.unpromotedEngaged@5', ndcg(regular, slate.engaged));
  }
}

type PairGroup = {
  trials: number[];
  baseline: number[];
  ranked: number[];
};

// Match the same two articles in the same displayed positions on the same
// day. Keep both directions so an order identical for everyone scores 50%.
function addMatchedPairs(
  groups: Map<string, PairGroup>,
  slate: Slate,
  orders: Ordering,
  labels: Set<string>,
) {
  const positions = slate.positions;
  if (!positions || !labels.size) return;
  const { baseline, ranked } = orders;
  const prior = new Map(baseline.map((id, i) => [id, i]));
  for (const [i, a] of ranked.entries()) {
    if (!positions.has(a)) continue;
    for (let j = i + 1; j < ranked.length; j++) {
      const b = ranked[j];
      if (!positions.has(b) || labels.has(a) === labels.has(b)) continue;
      const [first, second] = a < b ? [a, b] : [b, a];
      const key = JSON.stringify([
        Math.floor(slate.time / DAY),
        first,
        second,
        positions.get(first),
        positions.get(second),
      ]);
      const group = groups.get(key) ?? {
        trials: [0, 0],
        baseline: [0, 0],
        ranked: [0, 0],
      };
      const direction = labels.has(first) ? 0 : 1;
      group.trials[direction]++;
      if (labels.has(a)) group.ranked[direction]++;
      if (labels.has(a) === prior.get(a)! < prior.get(b)!)
        group.baseline[direction]++;
      groups.set(key, group);
    }
  }
}

function summarizePairs(groups: Map<string, PairGroup>) {
  let matched = 0;
  let baseline = 0;
  let ranked = 0;
  for (const group of groups.values()) {
    const [left, right] = group.trials;
    const n = Math.min(left, right);
    if (!n) continue;
    matched += n;
    for (const dir of [0, 1]) {
      baseline += (n * group.baseline[dir]) / group.trials[dir];
      ranked += (n * group.ranked[dir]) / group.trials[dir];
    }
  }
  return {
    matched,
    baseline: matched ? baseline / (2 * matched) : null,
    ranked: matched ? ranked / (2 * matched) : null,
  };
}

function rankedIds(
  db: Database.Database,
  ids: string[],
  time: number,
): Ordering {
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
    SELECT a.id FROM articles a WHERE ${candidates}
    ORDER BY ${chronologicalOrderByClause('newest')}
  `,
    )
    .pluck()
    .all(json) as string[];
  const order = db
    .prepare(
      `
    WITH ${buildFeedDiversityCte(candidates, { referenceTimeMs: time })}
    SELECT id FROM ranked_article_ids ORDER BY ${diversifiedOrderByClause()}
  `,
    )
    .pluck();
  function rank(values: Map<string, number>) {
    for (const [id, score] of values) update.run(score, id);
    return order.all(json) as string[];
  }
  return { newest, baseline: rank(baseline), ranked: rank(scores) };
}

function replayReader(
  db: Database.Database,
  slates: Slate[],
  pairs?: { opens: Map<string, PairGroup>; engaged: Map<string, PairGroup> },
) {
  if (!db.memory) throw new Error('Replay requires an in-memory database');
  const feed =
    db.prepare(`INSERT OR IGNORE INTO feeds(id, url, title, created_at, updated_at)
    VALUES (?, ?, ?, 1, 1)`);
  const add = db.prepare(`INSERT INTO articles(
      id, url, feed_id, title, summary, author, categories, published_at, fetched_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const opened =
    db.prepare(`INSERT INTO user_interactions(id, article_id, interaction_type, timestamp, metadata)
    VALUES (?, ?, 'open', ?, ?)`);
  const seen = new Set<string>();
  const metrics: Observations = new Map();
  // Roll back even on failure. No reader shares a profile or candidate catalog.
  db.exec('SAVEPOINT reader');
  try {
    let trained = false;
    for (const slate of slates) {
      const sourceIds = new Map<string, string>();
      const now = slate.time;
      vi.setSystemTime(now);
      for (const a of slate.candidates) {
        if (seen.has(a.articleId)) continue;
        seen.add(a.articleId);
        // Dataset IDs can reflect insertion or display order. Blind the SQL tie-break.
        const id = createHash('sha256')
          .update(a.articleId)
          .digest('hex')
          .slice(0, 32);
        sourceIds.set(id, a.articleId);
        feed.run(
          a.outlet,
          'https://example.org/' + encodeURIComponent(a.outlet),
          a.outlet,
        );
        add.run(
          id,
          'https://example.org/' + id,
          a.outlet,
          a.title,
          a.lead,
          a.author === 'NONE' ? '' : a.author,
          JSON.stringify([a.primaryCategory]),
          Math.min(now, timestamp(a.datePublished)),
          now,
          now,
          now,
        );
      }
      if (trained && sourceIds.size >= 5) {
        const ids = rankedIds(db, [...sourceIds.keys()], now);
        const original = (id: string) => sourceIds.get(id)!;
        const orders = {
          newest: ids.newest.map(original),
          baseline: ids.baseline.map(original),
          ranked: ids.ranked.map(original),
        };
        measure(slate, orders, metrics);
        if (pairs) {
          addMatchedPairs(
            pairs.opens,
            slate,
            orders,
            new Set(slate.opened.keys()),
          );
          addMatchedPairs(pairs.engaged, slate, orders, slate.engaged);
        }
      }
      // Delay feedback until after ranking. Absence of an open is never a dislike.
      const byOriginal = new Map(
        [...sourceIds].map(([id, original]) => [original, id]),
      );
      for (const [original, when] of [...slate.opened].sort(
        (a, b) => a[1] - b[1],
      )) {
        const id = byOriginal.get(original);
        if (!id) continue;
        vi.setSystemTime(when);
        const { deltasByItem } = updatePreferenceMemoryFromInteractions([
          { articleId: id, type: 'open' },
        ]);
        opened.run(
          id,
          id,
          when,
          JSON.stringify({ preference_deltas: deltasByItem[0] }),
        );
        db.prepare('UPDATE articles SET read=1, read_at=? WHERE id=?').run(
          when,
          id,
        );
        trained = true;
      }
    }
    return metrics;
  } finally {
    db.exec('ROLLBACK TO reader; RELEASE reader');
  }
}

// The same readers and slates appear on both sides. Resample readers,
// retaining all their days together instead of treating days as independent.
function pairedInterval(differences: number[]) {
  let seed = 0x1dea;
  function randomIndex() {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    return Math.floor((seed / 2 ** 32) * differences.length);
  }
  const means = Array.from({ length: 2000 }, () => {
    let sum = 0;
    for (let i = 0; i < differences.length; i++)
      sum += differences[randomIndex()];
    return sum / differences.length;
  }).sort((a, b) => a - b);
  return {
    difference: Number(mean(differences).toFixed(5)),
    lower95: Number(means[49].toFixed(5)),
    upper95: Number(means[1949].toFixed(5)),
  };
}

function summarize(readers: Observations[]) {
  const keys = new Set(readers.flatMap((r) => [...r.keys()]));
  return [...keys].sort().map((metric) => {
    const values = readers.flatMap((r) =>
      r.has(metric) ? [mean(r.get(metric)!)] : [],
    );
    const slates = readers.reduce(
      (n, r) => n + (r.get(metric)?.length ?? 0),
      0,
    );
    const deltas = metric.startsWith('ranked.')
      ? readers.flatMap((r) => {
          const full = r.get(metric);
          const base = r.get(metric.replace('ranked.', 'baseline.'));
          if (full?.length !== base?.length)
            throw new Error('Unpaired observations');
          return full && base ? [mean(full) - mean(base)] : [];
        })
      : [];
    return {
      metric,
      readers: values.length,
      slates,
      mean: Number(mean(values).toFixed(5)),
      ...(deltas.length ? pairedInterval(deltas) : {}),
    };
  });
}

beforeAll(() => {
  vi.stubEnv('DATABASE_URL', ':memory:');
  const db = getDb();
  if (!db.memory) throw new Error('Refusing to use an on-disk database');
  initializeDatabase();
  vi.useFakeTimers({ toFake: ['Date'] });
});

afterAll(() => {
  vi.useRealTimers();
  closeDb();
  vi.unstubAllEnvs();
});

it('balances opposite choices at matched display positions', () => {
  const groups = new Map<string, PairGroup>();
  const slate: Slate = {
    time: DAY,
    candidates: [],
    positions: new Map([
      ['a', 100],
      ['b', 99],
    ]),
    unpromoted: new Set(),
    opened: new Map(),
    engaged: new Set(),
  };
  const orders = {
    newest: ['a', 'b'],
    baseline: ['a', 'b'],
    ranked: ['a', 'b'],
  };
  for (let i = 0; i < 3; i++)
    addMatchedPairs(groups, slate, orders, new Set(['a']));
  addMatchedPairs(
    groups,
    {
      ...slate,
      positions: new Map([
        ['b', 100],
        ['a', 99],
      ]),
    },
    orders,
    new Set(['b']),
  );
  expect(summarizePairs(groups)).toMatchObject({ matched: 0 });
  addMatchedPairs(
    groups,
    slate,
    { ...orders, ranked: ['b', 'a'] },
    new Set(['b']),
  );
  expect(summarizePairs(groups)).toEqual({
    matched: 1,
    baseline: 0.5,
    ranked: 1,
  });
});

it('pairs reader means and counts repeated days only once per reader', () => {
  const rows = [
    new Map([
      ['ranked.open@5', [1, 1, 1]],
      ['baseline.open@5', [0, 0, 0]],
    ]),
    new Map([
      ['ranked.open@5', [0]],
      ['baseline.open@5', [1]],
    ]),
  ];
  expect(
    summarize(rows).find((row) => row.metric === 'ranked.open@5'),
  ).toMatchObject({
    readers: 2,
    slates: 4,
    mean: 0.5,
    difference: 0,
    lower95: -1,
    upper95: 1,
  });
});

it('normalizes gain to reachable positives at the cutoff and skips unlabelled days', () => {
  expect(ndcg(['a', 'b', 'c'], new Set(['c', 'a']), 1)).toBe(1);
  expect(ndcg(['a', 'b', 'c'], new Set(['b', 'c']), 2)).toBeCloseTo(
    1 / Math.log2(3) / (1 + 1 / Math.log2(3)),
  );
  expect(ndcg(['a', 'b', 'c'], new Set(['c']), 2)).toBe(0);
  expect(ndcg(['a', 'b', 'c'], new Set(['d']))).toBeNull();
});

const article = (articleId: string, primaryCategory = 'Sports'): Article => ({
  articleId,
  title: 'Report ' + articleId,
  lead: '',
  author: '',
  primaryCategory,
  outlet: 'Example',
  datePublished: '2023-10-01 00:00:00',
});

it('deduplicates lists and keeps later feedback out of an earlier evaluation window', () => {
  const articles = new Map(['a', 'b', 'c', 'd'].map((id) => [id, article(id)]));
  const entry = (articleId: string, time: string) => ({
    articleId,
    informfully_id: 'reader',
    createdAt: '2023-10-' + time,
    flag: 'none',
  });
  const event = (id: string, when: string, until = when) => ({
    ...entry(id, when),
    updatedAt: '2023-10-' + until,
    duration: 60_000,
    maxScrolledContent: 0.8,
  });
  const [first, second] = makeSlates(
    articles,
    [
      { ...entry('a', '01 10:00:00'), prediction: 100 },
      { ...entry('a', '01 10:00:01'), flag: 'popular', prediction: 99 },
      { ...entry('b', '01 10:00:01'), prediction: 98 },
      entry('c', '01 10:00:01'),
      entry('d', '02 08:00:00'),
    ],
    [
      event('a', '01 10:00:00'),
      event('a', '02 08:00:00'),
      event('b', '01 10:01:00', '02 09:00:00'),
      event('c', '01 10:02:00'),
      event('d', '03 08:00:00'),
    ],
  );
  expect(first.candidates).toHaveLength(3);
  expect(first.positions).toEqual(new Map([['b', 98]]));
  expect(first.unpromoted).toEqual(new Set(['b', 'c']));
  expect([...first.opened.keys()]).toEqual(['b', 'c']);
  expect(first.engaged).toEqual(new Set(['c']));
  expect(second.opened.size).toBe(0);
});

it('scores before learning, excludes repeats and isolates each reader in SQLite', () => {
  const first = timestamp('2023-10-01 06:00:00');
  const day = (prefix: string, time: number, open: string): Slate => ({
    time,
    candidates: Array.from({ length: 6 }, (_, i) =>
      article(prefix + i, i === 0 ? 'Travel' : 'Sports'),
    ),
    unpromoted: new Set(),
    opened: new Map([[open, time + 1000]]),
    engaged: new Set([open]),
  });
  const yesterday = day('a', first, 'a0');
  const today = day('b', first + DAY, 'b0');
  today.candidates.push(yesterday.candidates[0]);
  const db = getDb();
  const result = replayReader(db, [yesterday, today]);
  expect(result.get('ranked.open@5')).toHaveLength(1);
  expect(result.get('ranked.engaged@5')).toEqual(result.get('ranked.open@5'));
  expect(replayReader(db, [today]).size).toBe(0);
  expect(replayReader(db, [yesterday, today])).toEqual(result);
  for (const table of [
    'articles',
    'user_interactions',
    'user_preference_memory',
  ]) {
    expect(
      db
        .prepare('SELECT count(*) FROM ' + table)
        .pluck()
        .get(),
    ).toBe(0);
  }
});

const dataset = process.env.IDEA_DATASET;
if (dataset) {
  it('replays the public IDEA daily slates', { timeout: 600_000 }, () => {
    const split = process.env.IDEA_SPLIT ?? 'dev';
    if (split !== 'dev' && split !== 'test')
      throw new Error('Use IDEA_SPLIT=dev or test');
    const pairs = {
      opens: new Map<string, PairGroup>(),
      engaged: new Map<string, PairGroup>(),
    };
    const readers = Array.from(readIdea(dataset, split), (rows) =>
      replayReader(getDb(), rows, pairs),
    );
    const report = summarize(readers);
    expect(report.length).toBeGreaterThan(0);
    console.table(report);
    console.table({
      opens: summarizePairs(pairs.opens),
      engaged: summarizePairs(pairs.engaged),
    });
  });
}
