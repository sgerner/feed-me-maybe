/**
 * Local recommendation replay. The synthetic cases run in CI. The external
 * IDEA study is opt-in and never downloaded by the tests or application.
 * See docs/ranking-evaluation.md for the protocol and limitations.
 */
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { concordance, type Observations, summarize } from './replay-metrics';
import type Database from 'better-sqlite3';
import { closeDb, getDb } from '#lib/server/db/index.ts';
import { initializeDatabase } from '#lib/server/db/migrate.ts';
import { updatePreferenceMemoryFromInteractions } from '#lib/server/preferences.ts';
import { replayScores } from './replay-scores';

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

type Feedback = {
  id: string;
  at: number;
  removedAt: number | null;
  kind: 'like' | 'dislike' | 'favourite' | 'bookmark';
};

type Slate = {
  time: number;
  candidates: Article[];
  unpromoted: Set<string>;
  positions?: Map<string, number>;
  opened: Map<string, number>;
  engaged: Set<string>;
  progress?: Map<string, { at: number; ratio: number }>;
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
        progress: new Map<string, { at: number; ratio: number }>(),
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
      const at = timestamp(event.updatedAt);
      if (at < when || at >= end) continue;
      const ratio = event.maxScrolledContent;
      if (
        Number.isFinite(ratio) &&
        ratio >= 0 &&
        ratio <= 1 &&
        at >= (slate.progress.get(event.articleId)?.at ?? -Infinity)
      )
        slate.progress.set(event.articleId, { at, ratio });
      if (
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

function readFeedback(
  file: string,
  split: 'dev' | 'test',
): Record<string, Feedback[]> {
  const input = JSON.parse(readFileSync(file, 'utf8'));
  if (
    input.split !== split ||
    !input.readers ||
    typeof input.readers !== 'object'
  )
    throw new Error('Prepare IDEA feedback for the selected reader split');
  return input.readers;
}

function* readIdea(
  directory: string,
  split: 'dev' | 'test',
  feedback: Record<string, Feedback[]> = {},
) {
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
    const hash = createHash('sha256').update(id).digest();
    const readerSplit = hash[0] < 64 ? 'dev' : 'test';
    if (readerSplit === split)
      yield {
        slates: makeSlates(articles, rows!, events[id] ?? []),
        decisions: feedback[hash.toString('hex')] ?? [],
      };
  }
}

type Ordering = { newest: string[]; baseline: string[]; ranked: string[] };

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

function record(scores: Observations, key: string, value: number | null) {
  if (value == null) return;
  const values = scores.get(key) ?? [];
  values.push(value);
  scores.set(key, values);
}

// Read outcome labels only after scoring. Restrict conditional comparisons
// to opened articles with an explicit answer to the interest question.
function measureFeedback(
  slate: Slate,
  end: number,
  decisions: Feedback[],
  sourceIds: Map<string, string>,
  results: Pick<
    ReturnType<typeof replayScores>,
    'newest' | 'baseline' | 'ranked'
  >,
  scores: Observations,
) {
  const positive = new Set<string>();
  const negative = new Set<string>();
  const marked = new Set<string>();
  for (const { id, at, removedAt, kind } of decisions) {
    const original = sourceIds.get(id);
    if (
      original === undefined ||
      at < slate.time ||
      at >= end ||
      (removedAt !== null && removedAt < end)
    )
      continue;
    if (kind === 'bookmark' || kind === 'favourite') {
      marked.add(id);
    } else if ((slate.opened.get(original) ?? Infinity) < at) {
      if (kind === 'like') positive.add(id);
      if (kind === 'dislike') negative.add(id);
    }
  }
  for (const id of negative) {
    if (positive.delete(id)) negative.delete(id);
  }
  for (const model of ['newest', 'baseline', 'ranked'] as const) {
    const rows = results[model];
    const order = rows.map((row) => row.id);
    record(scores, model + '.interesting@5', ndcg(order, positive));
    record(scores, model + '.marked@5', ndcg(order, marked));
    if (positive.size && negative.size) {
      const rated = rows.filter(
        (row) => positive.has(row.id) || negative.has(row.id),
      );
      record(scores, model + '.ratedConcordance', concordance(rated, positive));
    }
  }
}

function measure(slate: Slate, orders: Ordering, scores: Observations) {
  const sources = new Map(slate.candidates.map((a) => [a.articleId, a.outlet]));
  const opened = new Set(slate.opened.keys());
  for (const [model, order] of Object.entries(orders)) {
    record(
      scores,
      model + '.sources@5',
      new Set(order.slice(0, 5).map((id) => sources.get(id))).size,
    );
    record(scores, model + '.open@5', ndcg(order, opened));
    record(scores, model + '.open@10', ndcg(order, opened, 10));
    record(scores, model + '.engaged@5', ndcg(order, slate.engaged));
    const regular = order.filter((id) => slate.unpromoted.has(id));
    record(scores, model + '.unpromotedOpen@5', ndcg(regular, opened));
    record(
      scores,
      model + '.unpromotedEngaged@5',
      ndcg(regular, slate.engaged),
    );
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

type History = 'opens' | 'progress' | 'feedback' | 'all';
type Action = {
  id: string;
  type: 'open' | 'save' | 'thumbs_up' | 'thumbs_down';
  at: number;
};

// Reconstruct the choices active just before scoring. A later withdrawal
// must not change an earlier decision. Keep only one endorsement per type.
function actionsAt(
  opens: Map<string, number>,
  earlier: Feedback[],
  cutoff: number,
): Action[] {
  const explicit = new Map<string, Map<Action['type'], number>>();
  for (const { id, kind, at, removedAt } of earlier) {
    if (at >= cutoff || (removedAt !== null && removedAt <= cutoff)) continue;
    if (
      (kind === 'like' || kind === 'dislike') &&
      (opens.get(id) ?? Infinity) >= at
    )
      continue;
    const type =
      kind === 'bookmark'
        ? 'save'
        : kind === 'dislike'
          ? 'thumbs_down'
          : 'thumbs_up';
    const choices = explicit.get(id) ?? new Map<Action['type'], number>();
    choices.set(type, Math.min(at, choices.get(type) ?? Infinity));
    explicit.set(id, choices);
  }
  const events: Action[] = [];
  for (const [id, choices] of explicit) {
    if (choices.has('thumbs_down') && choices.has('thumbs_up')) {
      choices.delete('thumbs_down');
      choices.delete('thumbs_up');
    }
    if (choices.has('thumbs_down')) choices.delete('save');
    for (const [type, at] of choices) events.push({ id, type, at });
  }
  for (const [id, at] of opens)
    if (at < cutoff && !explicit.get(id)?.has('thumbs_down'))
      events.push({ id, type: 'open', at });
  return events.sort(
    (a, b) =>
      a.at - b.at || a.id.localeCompare(b.id) || a.type.localeCompare(b.type),
  );
}

function replayReader(
  db: Database.Database,
  slates: Slate[],
  pairs?: { opens: Map<string, PairGroup>; engaged: Map<string, PairGroup> },
  decisions: Feedback[] = [],
  history: History = 'opens',
  score = replayScores,
) {
  if (!db.memory) throw new Error('Replay requires an in-memory database');
  const feed =
    db.prepare(`INSERT OR IGNORE INTO feeds(id, url, title, created_at, updated_at)
    VALUES (?, ?, ?, 1, 1)`);
  const add = db.prepare(`INSERT INTO articles(
      id, url, feed_id, title, summary, author, categories, published_at, fetched_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const log =
    db.prepare(`INSERT INTO user_interactions(id, article_id, interaction_type, timestamp, metadata)
    VALUES (?, ?, ?, ?, ?)`);
  const checkpoint = db.prepare(`UPDATE articles
    SET reading_progress_ratio=?, reading_checkpoint_updated_at=? WHERE id=?`);
  function learn({ id, type, at }: Action) {
    vi.setSystemTime(at);
    const { deltasByItem } = updatePreferenceMemoryFromInteractions([
      { articleId: id, type },
    ]);
    log.run(
      type + ':' + id,
      id,
      type,
      at,
      JSON.stringify({ preference_deltas: deltasByItem[0] }),
    );
  }
  const useFeedback = history === 'feedback' || history === 'all';
  const useProgress = history === 'progress' || history === 'all';
  const earlier: Feedback[] = [];
  const opens = new Map<string, number>();
  const seen = new Set<string>();
  const metrics: Observations = new Map();
  // Roll back even on failure. No reader shares a profile or candidate catalog.
  db.exec('SAVEPOINT reader');
  try {
    for (const [index, slate] of slates.entries()) {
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
      const end = Math.min(now + DAY, slates[index + 1]?.time ?? Infinity);
      if (opens.size && sourceIds.size >= 5) {
        if (useFeedback) {
          // Rebuild only in the opt-in, in-memory experiment. This handles
          // retractions and releases an open when a rejection is withdrawn.
          db.exec(
            'DELETE FROM user_interactions; DELETE FROM user_preference_memory;',
          );
          for (const action of actionsAt(opens, earlier, now)) learn(action);
          vi.setSystemTime(now);
        }
        const ids = score(db, [...sourceIds.keys()], now);
        const original = ({ id }: { id: string }) => sourceIds.get(id)!;
        const orders = {
          newest: ids.newest.map(original),
          baseline: ids.baseline.map(original),
          ranked: ids.ranked.map(original),
        };
        measure(slate, orders, metrics);
        if (decisions.length) {
          measureFeedback(slate, end, decisions, sourceIds, ids, metrics);
        }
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
      if (useFeedback) {
        for (const event of decisions) {
          if (sourceIds.has(event.id) && event.at >= now && event.at < end)
            earlier.push(event);
        }
      }
      const byOriginal = new Map(
        [...sourceIds].map(([id, original]) => [original, id]),
      );
      for (const [original, when] of [...slate.opened].sort(
        (a, b) => a[1] - b[1],
      )) {
        const id = byOriginal.get(original);
        if (!id) continue;
        opens.set(id, when);
        if (!useFeedback) learn({ id, type: 'open', at: when });
        const progress = slate.progress?.get(original);
        if (useProgress && progress && progress.at >= when && progress.at < end)
          checkpoint.run(progress.ratio, progress.at, id);
        db.prepare('UPDATE articles SET read=1, read_at=? WHERE id=?').run(
          when,
          id,
        );
      }
    }
    return metrics;
  } finally {
    db.exec('ROLLBACK TO reader; RELEASE reader');
  }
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
  expect(first.progress).toEqual(
    new Map([['c', { at: timestamp('2023-10-01 10:02:00'), ratio: 0.8 }]]),
  );
  expect(second.opened.size).toBe(0);
});

it('distinguishes explicit reading interest from bookmarks, missing ratings and withdrawals', () => {
  const slate: Slate = {
    time: 100,
    candidates: [],
    opened: new Map(['a', 'b', 'c', 'd', 'f', 'g'].map((id) => [id, 110])),
    engaged: new Set(),
    unpromoted: new Set(),
  };
  const order = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
  const labels: Feedback[] = [
    { id: 'a', kind: 'like', at: 120, removedAt: 220 },
    { id: 'b', kind: 'dislike', at: 130, removedAt: null },
    { id: 'b', kind: 'like', at: 120, removedAt: 130 },
    { id: 'c', kind: 'bookmark', at: 100, removedAt: null },
    { id: 'd', kind: 'favourite', at: 110, removedAt: 140 },
    { id: 'd', kind: 'like', at: 200, removedAt: null },
    { id: 'e', kind: 'like', at: 125, removedAt: null },
    { id: 'f', kind: 'like', at: 120, removedAt: null },
    { id: 'f', kind: 'dislike', at: 125, removedAt: null },
    { id: 'g', kind: 'like', at: 110, removedAt: null },
    { id: 'g', kind: 'favourite', at: 99, removedAt: null },
    { id: 'repeat', kind: 'dislike', at: 135, removedAt: null },
  ];
  const items = order.map((id, i) => ({ id, score: 10 - i }));
  const rows = {
    newest: items.map((row) => ({ ...row, score: 0 })),
    baseline: [...items]
      .reverse()
      .map((row) => ({ ...row, score: -row.score })),
    ranked: items,
  };
  const scores: Observations = new Map();
  const ids = new Map(order.map((id) => [id, id]));
  measureFeedback(slate, 200, labels, ids, rows, scores);
  expect(scores.get('ranked.interesting@5')).toEqual([1]);
  expect(scores.get('ranked.marked@5')).toEqual([0.5]);
  expect(scores.get('ranked.ratedConcordance')).toEqual([1]);
  expect(scores.get('baseline.ratedConcordance')).toEqual([0]);
  expect(scores.get('newest.ratedConcordance')).toEqual([0.5]);

  const onlyPositive: Observations = new Map();
  measureFeedback(slate, 200, [labels[0]], ids, rows, onlyPositive);
  expect(onlyPositive.has('ranked.ratedConcordance')).toBe(false);
  expect(onlyPositive.has('ranked.marked@5')).toBe(false);
});

it('uses only known endorsements and releases the original open and bookmark after a rejection is withdrawn', () => {
  const opens = new Map([
    ['a', 2],
    ['b', 1],
  ]);
  const labels: Feedback[] = [
    { id: 'a', kind: 'bookmark', at: 1, removedAt: null },
    { id: 'a', kind: 'dislike', at: 4, removedAt: 6 },
    { id: 'a', kind: 'like', at: 2, removedAt: null },
    { id: 'b', kind: 'like', at: 4, removedAt: null },
    { id: 'b', kind: 'favourite', at: 5, removedAt: null },
    { id: 'b', kind: 'bookmark', at: 3, removedAt: 4 },
    { id: 'c', kind: 'like', at: 3, removedAt: null },
  ];
  expect(actionsAt(opens, labels, 4)).toEqual([
    { id: 'a', type: 'save', at: 1 },
    { id: 'b', type: 'open', at: 1 },
    { id: 'a', type: 'open', at: 2 },
  ]);
  expect(actionsAt(opens, labels, 5)).toEqual([
    { id: 'b', type: 'open', at: 1 },
    { id: 'a', type: 'thumbs_down', at: 4 },
    { id: 'b', type: 'thumbs_up', at: 4 },
  ]);
  const restored = actionsAt(opens, labels, 6);
  expect(restored).toEqual([
    ...actionsAt(opens, labels, 4),
    { id: 'b', type: 'thumbs_up', at: 4 },
  ]);
  expect(actionsAt(opens, [...labels].reverse(), 6)).toEqual(restored);
});

it.each(['opens', 'progress', 'feedback', 'all'] as const)(
  'replays %s history without using current outcomes or future scroll depth',
  (history) => {
    const first = timestamp('2023-10-01 06:00:00');
    const days: Slate[] = ['a', 'b', 'c'].map((prefix, i) => {
      const time = first + DAY * i;
      return {
        time,
        candidates: Array.from({ length: 5 }, (_, j) => article(prefix + j)),
        unpromoted: new Set(),
        opened: new Map([[prefix + '0', time + 1000]]),
        engaged: new Set(),
        progress: new Map([
          [prefix + '0', { at: time + (i === 0 ? 2000 : DAY), ratio: 0.9 }],
        ]),
      };
    });
    const key = (id: string) =>
      createHash('sha256').update(id).digest('hex').slice(0, 32);
    const labels: Feedback[] = [
      {
        id: key('a0'),
        kind: 'like',
        at: first + 2500,
        removedAt: first + DAY + 1,
      },
      {
        id: key('b0'),
        kind: 'dislike',
        at: first + DAY + 2000,
        removedAt: null,
      },
      { id: key('c0'), kind: 'bookmark', at: first + 2 * DAY, removedAt: null },
      { id: key('b2'), kind: 'bookmark', at: first + 1, removedAt: null },
    ];
    const feedback = history === 'feedback' || history === 'all';
    const progress = history === 'progress' || history === 'all';
    let calls = 0;
    replayReader(getDb(), days, undefined, labels, history, (db, ids, now) => {
      const earlier = db
        .prepare(
          'SELECT interaction_type FROM user_interactions ORDER BY timestamp',
        )
        .pluck()
        .all();
      expect(earlier).toEqual(
        ++calls === 1
          ? feedback
            ? ['open', 'thumbs_up']
            : ['open']
          : ['open', feedback ? 'thumbs_down' : 'open'],
      );
      expect(
        db
          .prepare(
            'SELECT id FROM articles WHERE reading_progress_ratio IS NOT NULL',
          )
          .pluck()
          .all(),
      ).toEqual(progress ? [key('a0')] : []);
      expect(
        db
          .prepare('SELECT MAX(timestamp) FROM user_interactions')
          .pluck()
          .get(),
      ).toBeLessThan(now);
      return replayScores(db, ids, now);
    });
    expect(calls).toBe(2);
    expect(
      getDb().prepare('SELECT count(*) FROM user_interactions').pluck().get(),
    ).toBe(0);
  },
);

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
    const feedback = process.env.IDEA_FEEDBACK
      ? readFeedback(process.env.IDEA_FEEDBACK, split)
      : undefined;
    const history = process.env.IDEA_HISTORY ?? 'opens';
    if (
      history !== 'opens' &&
      history !== 'progress' &&
      history !== 'feedback' &&
      history !== 'all'
    )
      throw new Error('Use IDEA_HISTORY=opens, progress, feedback or all');
    if ((history === 'feedback' || history === 'all') && !feedback)
      throw new Error(
        'IDEA_HISTORY with earlier ratings requires IDEA_FEEDBACK',
      );
    const readers: Observations[] = [];
    for (const { slates, decisions } of readIdea(dataset, split, feedback)) {
      readers.push(replayReader(getDb(), slates, pairs, decisions, history));
      // Release prepared statements between readers in long study replays.
      if (history === 'feedback' || history === 'all') {
        closeDb();
        initializeDatabase();
      }
    }
    console.log('IDEA', split, history);
    const report = summarize(readers);
    expect(report.length).toBeGreaterThan(0);
    if (
      feedback &&
      !report.some((row) => row.metric === 'ranked.interesting@5')
    )
      throw new Error(
        'No matching IDEA ratings for these readers and articles',
      );
    console.table(report);
    console.table({
      opens: summarizePairs(pairs.opens),
      engaged: summarizePairs(pairs.engaged),
    });
  });
}
