/** Optional editorial-link and wire-copy proxies. Labels are held outside the scorer. */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { stripHtml } from './normalization';
import { preferenceTerms } from './preference-terms';
import { selectRelatedReading, type RelatedStory } from './related-reading';

const DAY = 86_400_000;
const months = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
];
type Row = {
  headline: string;
  date: string;
  state: string;
  group_id: string | number;
};
type Entry = { story: RelatedStory; group: string; normalized: string };

function normalizeTitle(title: string) {
  return title
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}+#]+/gu, ' ')
    .trim();
}

function prepare(rows: Row[]): Entry[] {
  const seen = new Set<string>();
  const result: Entry[] = [];
  for (const row of rows) {
    if (
      typeof row.headline !== 'string' ||
      typeof row.date !== 'string' ||
      typeof row.state !== 'string' ||
      (typeof row.group_id !== 'string' && typeof row.group_id !== 'number')
    )
      throw new Error('Invalid headline row');
    const match =
      /^(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-(\d{2})-(\d{4})$/.exec(
        row.date,
      );
    if (!match) throw new Error('Invalid headline date');
    const month = months.indexOf(match[1]);
    const day = Number(match[2]);
    const year = Number(match[3]);
    const date = Date.UTC(year, month, day);
    const parsed = new Date(date);
    if (
      parsed.getUTCFullYear() !== year ||
      parsed.getUTCMonth() !== month ||
      parsed.getUTCDate() !== day
    )
      throw new Error('Invalid headline date');
    const identity = JSON.stringify([row.date, row.state, row.headline]);
    const id = createHash('sha256').update(identity).digest('hex');
    if (seen.has(id)) continue;
    seen.add(id);
    result.push({
      story: {
        id,
        title: row.headline,
        summary: '',
        story_key: id,
        feed_id: 'neutral',
        feed_title: 'Neutral',
        published_at: date,
        fetched_at: date,
        score: 50,
      },
      group: String(row.group_id),
      normalized: stripHtml(row.headline)
        .normalize('NFKC')
        .toLowerCase()
        .replace(/[^\p{L}\p{N}+#]+/gu, ' ')
        .trim(),
    });
  }
  return result.sort(
    (a, b) =>
      a.story.fetched_at - b.story.fetched_at ||
      a.story.id.localeCompare(b.story.id),
  );
}

function pool(entries: Entry[], index: number): Entry[] {
  const seed = entries[index];
  return entries
    .slice(Math.max(0, index - 384), index)
    .concat(entries.slice(index + 1, index + 385))
    .filter(
      (entry) =>
        Math.abs(entry.story.fetched_at - seed.story.fetched_at) <= 7 * DAY &&
        entry.normalized !== seed.normalized,
    );
}

function tokens(story: RelatedStory) {
  return new Set([
    ...preferenceTerms(story.title, 16),
    ...preferenceTerms(story.summary, 32),
  ]);
}

function controls(
  seed: Entry,
  candidates: Entry[],
): { jaccard: string[]; bm25: string[] } {
  const query = tokens(seed.story);
  const documents = candidates.map((entry) => ({
    entry,
    terms: tokens(entry.story),
  }));
  const frequency = new Map<string, number>();
  for (const { terms } of documents)
    for (const term of terms)
      frequency.set(term, (frequency.get(term) ?? 0) + 1);
  const averageLength =
    documents.reduce((sum, doc) => sum + doc.terms.size, 0) /
      documents.length || 1;
  const scored = documents.map(({ entry, terms }) => {
    const shared = [...query].filter((term) => terms.has(term));
    const jaccard =
      shared.length / (query.size + terms.size - shared.length) || 0;
    const lengthFactor =
      1 + 1.2 * (1 - 0.75 + (0.75 * terms.size) / averageLength);
    const bm25 =
      shared.reduce((sum, term) => {
        const df = frequency.get(term)!;
        return (
          sum +
          (Math.log(1 + (documents.length - df + 0.5) / (df + 0.5)) * 2.2) /
            lengthFactor
        );
      }, 0) *
      (0.2 +
        0.8 /
          (1 + Math.abs(entry.story.fetched_at - seed.story.fetched_at) / DAY));
    return { entry, jaccard, bm25 };
  });
  function rank(metric: 'jaccard' | 'bm25') {
    const seen = new Set<string>();
    return scored
      .filter((item) => item[metric] > 0)
      .sort(
        (a, b) =>
          b[metric] - a[metric] ||
          b.entry.story.fetched_at - a.entry.story.fetched_at ||
          b.entry.story.id.localeCompare(a.entry.story.id),
      )
      .filter(({ entry }) => {
        if (seen.has(entry.normalized)) return false;
        seen.add(entry.normalized);
        return true;
      })
      .slice(0, 3)
      .map(({ entry }) => entry.story.id);
  }
  return { jaccard: rank('jaccard'), bm25: rank('bm25') };
}

function queries(entries: Entry[]): number[] {
  const groups = new Map<string, number[]>();
  entries.forEach((entry, index) =>
    groups.set(entry.group, [...(groups.get(entry.group) ?? []), index]),
  );
  const eligible: number[] = [];
  for (const indices of groups.values()) {
    const ordered = indices
      .slice()
      .sort((a, b) => entries[a].story.id.localeCompare(entries[b].story.id));
    const index = ordered.find((i) =>
      indices.some(
        (j) =>
          i !== j &&
          entries[i].normalized !== entries[j].normalized &&
          Math.abs(entries[i].story.fetched_at - entries[j].story.fetched_at) <=
            7 * DAY,
      ),
    );
    if (index !== undefined) eligible.push(index);
  }
  return eligible
    .sort((a, b) => entries[a].story.id.localeCompare(entries[b].story.id))
    .slice(0, 2500);
}

type Metrics = {
  count: number;
  coverage: number;
  first: number;
  hit3: number;
  mrr3: number;
  precision: number;
};
function summarize(
  results: { ids: string[]; targets: Set<string> }[],
): Metrics & { firstConditional: number } {
  let coverage = 0,
    first = 0,
    hit3 = 0,
    mrr3 = 0,
    returned = 0,
    relevant = 0;
  for (const { ids, targets } of results) {
    if (ids.length) coverage++;
    returned += ids.slice(0, 3).length;
    relevant += ids.slice(0, 3).filter((id) => targets.has(id)).length;
    const rank = ids.slice(0, 3).findIndex((id) => targets.has(id));
    if (rank === 0) first++;
    if (rank >= 0) {
      hit3++;
      mrr3 += 1 / (rank + 1);
    }
  }
  const count = results.length;
  return {
    count,
    coverage: count ? coverage / count : 0,
    first: count ? first / count : 0,
    firstConditional: coverage ? first / coverage : 0,
    hit3: count ? hit3 / count : 0,
    mrr3: count ? mrr3 / count : 0,
    precision: returned ? relevant / returned : 0,
  };
}

it('keeps labels out of candidates and counts unanswerable queries as misses', () => {
  const rows: Row[] = [
    {
      headline: 'River bridge opens',
      date: 'Mar-07-1983',
      state: 'a',
      group_id: 'x',
    },
    {
      headline: 'Bridge over river opens',
      date: 'Mar-07-1983',
      state: 'b',
      group_id: 'x',
    },
    {
      headline: 'Other headline',
      date: 'Mar-07-1983',
      state: 'c',
      group_id: 'z',
    },
  ];
  const entries = prepare(rows);
  expect(queries(entries)).toHaveLength(1);
  const seed = entries[queries(entries)[0]];
  const candidates = pool(entries, entries.indexOf(seed));
  expect(controls(seed, candidates)).toEqual(
    controls(
      seed,
      candidates.map((e) => ({ ...e, group: 'changed' })),
    ),
  );
  expect(summarize([{ ids: [], targets: new Set(['missing']) }])).toEqual({
    count: 1,
    coverage: 0,
    first: 0,
    firstConditional: 0,
    hit3: 0,
    mrr3: 0,
    precision: 0,
  });
  expect(prepare([...rows, rows[0]])).toHaveLength(3);
  expect(() => prepare([{ ...rows[0], date: 'Feb-30-1983' }])).toThrow();
});

it('ranks distinct headlines and reports precision over returned items', () => {
  const entries = prepare([
    {
      headline: 'River bridge opens',
      date: 'Mar-07-1983',
      state: 'seed',
      group_id: 'x',
    },
    {
      headline: 'River bridge plans',
      date: 'Mar-07-1983',
      state: 'a',
      group_id: 'x',
    },
    {
      headline: 'RIVER BRIDGE PLANS!',
      date: 'Mar-07-1983',
      state: 'b',
      group_id: 'x',
    },
    {
      headline: 'River bridge closes',
      date: 'Mar-13-1983',
      state: 'c',
      group_id: 'z',
    },
    {
      headline: 'Unrelated subject',
      date: 'Mar-07-1983',
      state: 'd',
      group_id: 'z',
    },
  ]);
  const seed = entries.find(
    (entry) => entry.story.title === 'River bridge opens',
  )!;
  const candidates = entries.filter((entry) => entry !== seed);
  const { jaccard, bm25 } = controls(seed, candidates);
  for (const ids of [jaccard, bm25]) {
    expect(ids).toHaveLength(2);
    expect(
      new Set(
        ids.map(
          (id) => entries.find((entry) => entry.story.id === id)!.normalized,
        ),
      ).size,
    ).toBe(2);
  }
  expect(entries.find((entry) => entry.story.id === bm25[0])!.normalized).toBe(
    'river bridge plans',
  );
  const metrics = summarize([
    { ids: ['a', 'b', 'c'], targets: new Set(['a', 'c']) },
    { ids: ['d'], targets: new Set(['missing']) },
  ]);
  expect(metrics.precision).toBe(0.5);
  expect(metrics.hit3).toBe(0.5);
  expect(metrics.mrr3).toBe(0.5);
});

it('keeps lexical and pool-truncation misses in the query set', () => {
  const rows: Row[] = [
    { headline: 'Alpha beta', date: 'Mar-07-1983', state: 'a', group_id: 'x' },
    { headline: 'Gamma delta', date: 'Mar-07-1983', state: 'b', group_id: 'x' },
  ];
  const lexical = prepare(rows);
  const index = queries(lexical)[0];
  expect(index).toBeDefined();
  const candidates = pool(lexical, index);
  expect(candidates).toHaveLength(1);
  expect(controls(lexical[index], candidates)).toEqual({
    jaccard: [],
    bm25: [],
  });
  expect(
    selectRelatedReading(
      lexical[index].story,
      candidates.map((e) => e.story),
      lexical[index].story.fetched_at + DAY,
    ),
  ).toEqual([]);

  const crowded = prepare([
    ...rows,
    ...Array.from({ length: 900 }, (_, i) => ({
      headline: `Unrelated headline ${i}`,
      date: 'Mar-07-1983',
      state: String(i),
      group_id: `filler-${i}`,
    })),
  ]);
  const pair = crowded
    .map((entry, i) => ({ entry, i }))
    .filter(({ entry }) => entry.group === 'x');
  // Place the two same-group stories beyond both sides of the bounded pool.
  const first = pair[0].entry;
  const second = pair[1].entry;
  const middle = crowded.filter((entry) => entry.group !== 'x');
  const ordered = [first, ...middle, second];
  expect(queries(ordered)).toContain(0);
  expect(pool(ordered, 0).some((entry) => entry.group === 'x')).toBe(false);
  expect(summarize([{ ids: [], targets: new Set() }]).hit3).toBe(0);
});

type Question = { seed: Entry; candidates: Entry[]; targets: Set<string> };

function compare(split: string, questions: Iterable<Question>) {
  type Outcome = { ids: string[]; targets: Set<string> };
  const results: { current: Outcome[]; jaccard: Outcome[]; bm25: Outcome[] } = {
    current: [],
    jaccard: [],
    bm25: [],
  };
  for (const { seed, candidates, targets } of questions) {
    const ids = selectRelatedReading(
      seed.story,
      candidates.map((e) => e.story),
      seed.story.fetched_at + 7 * DAY,
    ).map((x) => x.id);
    results.current.push({ ids, targets });
    const controlsForQuery = controls(seed, candidates);
    results.bm25.push({ ids: controlsForQuery.bm25, targets });
    results.jaccard.push({ ids: controlsForQuery.jaccard, targets });
  }
  const hasTarget = (r: Outcome) => r.targets.size > 0;
  const covered = (_: Outcome, i: number) => results.current[i].ids.length > 0;
  function report(include: (v: Outcome, i: number) => boolean) {
    return Object.fromEntries(
      Object.entries(results).map(([key, values]) => [
        key,
        summarize(values.filter(include)),
      ]),
    );
  }
  const queries = results.current.length;
  expect(queries).toBeGreaterThan(0);
  console.log(
    JSON.stringify({
      split,
      queries,
      candidateRecall: results.current.filter(hasTarget).length / queries,
      all: report(() => true),
      answerable: report(hasTarget),
      onCurrentCoverage: report(covered),
    }),
  );
}

if (process.env.HEADLINES_DATASET)
  it('replays the pinned HEADLINES split', () => {
    const split = process.env.HEADLINES_SPLIT ?? 'dev';
    const hashes: Record<string, string> = {
      dev: '88f4a14b84431f4f8002dfc13f060b1490474d33cf67686b51cc06ab292cbefc',
      test: 'dbac32c1590cb59eb34bbd195ebd7266734bb077db859c16f26dafdc408c3ef3',
    };
    if (!Object.hasOwn(hashes, split))
      throw new Error('HEADLINES_SPLIT must be dev or test');
    const data = readFileSync(process.env.HEADLINES_DATASET!);
    if (createHash('sha256').update(data).digest('hex') !== hashes[split])
      throw new Error('HEADLINES checksum mismatch');
    const entries = prepare(JSON.parse(data.toString('utf8')) as Row[]);
    const selected = queries(entries);
    compare(
      split,
      selected.map((index) => {
        const seed = entries[index];
        const candidates = pool(entries, index);
        const targets = new Set(
          candidates
            .filter((e) => e.group === seed.group)
            .map((e) => e.story.id),
        );
        return { seed, candidates, targets };
      }),
    );
  }, 120_000);

type WikinewsRow = {
  id: string;
  title: string;
  summary: string;
  date: string;
  targets: string[];
};

function* editorialQuestions(rows: WikinewsRow[]): Generator<Question> {
  const history: Entry[] = [];
  for (const row of rows) {
    const date = Date.parse(row.date);
    const last = history.at(-1);
    if (!Number.isFinite(date) || (last && last.story.fetched_at > date))
      throw new Error('Expected ordered publication dates');
    const seed: Entry = {
      story: {
        id: row.id,
        title: row.title,
        summary: row.summary,
        story_key: row.id,
        feed_id: 'neutral',
        feed_title: 'Neutral',
        published_at: date,
        fetched_at: date,
        score: 50,
      },
      group: '',
      normalized: normalizeTitle(row.title),
    };
    if (row.targets.length) {
      const candidates: Entry[] = [];
      // Day resolution is insufficient to infer which same-day item appeared first.
      for (let i = history.length - 1; i >= 0 && candidates.length < 384; i--) {
        const item = history[i];
        const elapsed = date - item.story.fetched_at;
        if (elapsed > 45 * DAY) break;
        if (elapsed > 0 && item.normalized !== seed.normalized)
          candidates.push(item);
      }
      const targets = new Set(
        candidates
          .filter((item) => row.targets.includes(item.story.id))
          .map((e) => e.story.id),
      );
      yield { seed, candidates, targets };
    }
    history.push(seed);
  }
}

it('uses only older editorial candidates and never copies the answers into features', () => {
  const item = (id: string, date: string, targets: string[] = []) => ({
    id,
    title: 'Artemis ' + id,
    summary: '',
    date,
    targets,
  });
  const rows = [
    item('old', '2015-01-01'),
    item('early', '2015-03-04'),
    item('same', '2015-03-05'),
    item('seed', '2015-03-05', ['old', 'early', 'same', 'later']),
    item('later', '2015-03-06'),
  ];
  const questions = [...editorialQuestions(rows)];
  expect(questions).toHaveLength(1);
  const [question] = questions;
  expect(question.candidates.map((e) => e.story.id)).toEqual(['early']);
  expect(question.targets).toEqual(new Set(['early']));
  expect(question.seed.story).not.toHaveProperty('targets');
  expect(() => [...editorialQuestions(rows.toReversed())]).toThrow(/ordered/);
});

if (process.env.WIKINEWS_DATASET)
  it('replays editorial recommendations from Wikinews', () => {
    const data = JSON.parse(
      readFileSync(process.env.WIKINEWS_DATASET!, 'utf8'),
    ) as { split: string; articles: WikinewsRow[] };
    if (
      !['dev', 'test'].includes(data.split) ||
      data.articles.some(
        (row) => row.date < '2013-01-01' !== (data.split === 'dev'),
      )
    )
      throw new Error('Unexpected Wikinews split');
    compare(data.split, editorialQuestions(data.articles));
  }, 180_000);
