import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  it,
  vi,
} from 'vitest';
import type { ArticleRankingReasons } from '#lib/article-ranking-reasons.ts';
import {
  createTestDb,
  insertTestArticle,
  insertTestFeed,
  type TestDbHandle,
} from '#lib/server/db/test-db.ts';
import { updateHeuristicScores } from '#lib/server/preferences.ts';
import { GET } from './+server';

let library: TestDbHandle;
let feedId: string;
const now = Date.UTC(2026, 11, 10, 12);
const day = 86_400_000;

beforeAll(() => {
  library = createTestDb('feed-me-ranking-reasons-');
});
beforeEach(() => {
  library.reset();
  feedId = insertTestFeed(library.db);
  vi.spyOn(Date, 'now').mockReturnValue(now);
});
afterEach(() => {
  vi.restoreAllMocks();
});
afterAll(() => {
  library.cleanup();
});

function request(id: string, sessionId: string | null = 'reader') {
  return GET({ params: { id }, locals: { sessionId } } as Parameters<
    typeof GET
  >[0]);
}

async function explain(id: string): Promise<ArticleRankingReasons> {
  const response = await request(id);
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toContain('no-store');
  return response.json();
}

function preference(
  id: string,
  label: string,
  polarity: string,
  strength = 0.9,
) {
  library.db
    .prepare(
      `
    INSERT INTO user_preference_memory
      (id, type, label, polarity, strength, evidence_count, last_reinforced, explanation, created_at)
    VALUES (?,?,?,?,?,3,?,'private history',?)
  `,
    )
    .run(id, label.split(':')[0], label, polarity, strength, now, now);
}

it('keeps article matches private, checks the session first and handles stale cards', async () => {
  for (const [id, session, status] of [
    ['absent', null, 401],
    ['absent', 'reader', 404],
  ] as const) {
    const response = await request(id, session);
    expect(response.status).toBe(status);
    expect(response.headers.get('cache-control')).toContain('no-store');
  }
});

it('describes the strongest net matches and score drift without training or scoring remotely', async () => {
  const db = library.db;
  const id = insertTestArticle(db, {
    feedId,
    now,
    title: 'Rust compilers',
    author: 'Morgan',
    saved: true,
    // A repeated feed category also appears in the analysis. Only one
    // link per matched preference can be keyed in the dialog.
    categories: '["AI", "Robots", "Satellites", "Space", "Space"]',
    content: 'private body',
    jevScore: 0.75,
  });
  db.prepare(
    `INSERT INTO article_ai_metadata(id,article_id,analysis_status,topics,created_at)
              VALUES ('meta',?,'ready','["Space"]',?)`,
  ).run(id, now);
  preference('p1', 'topic:robots', 'negative');
  preference('p2', 'topic:ai', 'positive', 0.8);
  preference('p3', 'topic:space', 'positive');
  preference('p4', 'author:morgan', 'negative', 0.3);
  preference('cancel', 'topic:satellites', 'positive');
  preference('opposed', 'topic:satellites', 'negative');

  const fetch = vi
    .spyOn(globalThis, 'fetch')
    .mockRejectedValue(new Error('unexpected network request'));
  const changes = db.prepare('SELECT total_changes()').pluck();
  const before = changes.get();
  const reasons = await explain(id);
  expect(reasons).toEqual({
    freshness: 'new',
    feedback: ['saved'],
    preferences: [
      { id: 'p3', type: 'Topic', label: 'Space', polarity: 'positive' },
      { id: 'p1', type: 'Topic', label: 'Robots', polarity: 'negative' },
      { id: 'p2', type: 'Topic', label: 'AI', polarity: 'positive' },
    ],
    recentTerms: [],
    hasProviderScore: true,
    hasArticleAnalysis: true,
    pending: true,
  });
  expect(changes.get()).toBe(before);
  expect(fetch).not.toHaveBeenCalled();
  updateHeuristicScores([id], { now, db });
  expect((await explain(id)).pending).toBe(false);
  db.prepare("DELETE FROM user_preference_memory WHERE id='p3'").run();
  expect((await explain(id)).preferences.map((p) => p.id)).toEqual([
    'p1',
    'p2',
    'p4',
  ]);
});

it('flags only outstanding score or refresh work for this article', async () => {
  const db = library.db;
  const id = insertTestArticle(db, { feedId, now, jevScore: 0.62 });
  updateHeuristicScores([id], { now, db });
  const job = db.prepare(
    "INSERT INTO jobs (id,type,payload,status,created_at) VALUES (?, 'jev_process', ?, ?, ?)",
  );
  job.run('other', JSON.stringify({ articleId: 'other' }), 'queued', now);
  job.run('invalid', '{', 'processing', now);
  job.run('done', JSON.stringify({ articleId: id }), 'completed', now);
  expect((await explain(id)).pending).toBe(false);
  db.prepare(
    'INSERT INTO ranking_refresh_queue (article_id, requested_revision, not_before, created_at) VALUES (?, 2, ?, ?)',
  ).run(id, now + 60_000, now);
  expect((await explain(id)).pending).toBe(true);
  db.prepare('DELETE FROM ranking_refresh_queue WHERE article_id = ?').run(id);
  job.run('pending', JSON.stringify({ articleId: id }), 'queued', now);
  expect((await explain(id)).pending).toBe(true);
  db.prepare(
    "UPDATE jobs SET status = 'processing' WHERE id = 'pending'",
  ).run();
  expect((await explain(id)).pending).toBe(true);
  db.prepare("DELETE FROM jobs WHERE id = 'pending'").run();
  expect((await explain(id)).pending).toBe(false);
});

it('only names terms from the candidate that actually earn a recent interest bonus', async () => {
  const db = library.db;
  const story = (title: string, url?: string) =>
    insertTestArticle(db, {
      feedId,
      title,
      url,
      now: now - day * 2,
      heuristicScore: 50,
    });
  for (let i = 0; i < 12; i++) story('Other news ' + i);
  for (const i of [1, 2, 3]) {
    const id = story(
      'Robotics workshop private ' + i,
      'https://example.com/selected/' + i,
    );
    db.prepare(
      `INSERT INTO user_interactions (id,article_id,interaction_type,timestamp,metadata)
                VALUES (?,?,'open',?,'{"preference_deltas":[]}')`,
    ).run('open' + i, id, now - day);
  }
  const copy = story('Robotics', 'https://example.com/selected/1');
  const next = story('Robotics exhibition');
  expect((await explain(copy)).recentTerms).toEqual([]);
  expect(await explain(next)).toMatchObject({
    recentTerms: ['Robotics'],
    pending: true,
  });
  updateHeuristicScores([next], { db, now });
  expect((await explain(next)).pending).toBe(false);
  db.prepare(
    "UPDATE user_interactions SET metadata=json_set(metadata,'$.undone_at',?) WHERE id='open2'",
  ).run(now);
  expect(await explain(next)).toMatchObject({ recentTerms: [], pending: true });
});

it('formats technical terms even when a token is an inherited JavaScript property', async () => {
  const id = insertTestArticle(library.db, {
    feedId,
    now,
    title: 'Constructor',
    categories: '["C++"]',
  });
  preference('name', 'phrase:constructor', 'positive');
  preference('language', 'topic:c_plus_plus', 'positive');
  expect((await explain(id)).preferences.map((p) => p.label)).toEqual([
    'C++',
    'Constructor',
  ]);
});

it('reports direct state while ignoring automatic and undone hides', async () => {
  const db = library.db;
  const id = insertTestArticle(db, {
    feedId,
    now,
    thumbsDown: true,
    hidden: true,
  });
  const add = db.prepare(
    "INSERT INTO user_interactions(id,article_id,interaction_type,timestamp,metadata) VALUES (?,?,'hide',?,?)",
  );
  add.run('automatic', id, now, '{"auto":true}');
  add.run('undone', id, now, JSON.stringify({ undone_at: now }));
  expect((await explain(id)).feedback).toEqual(['disliked']);
  add.run('manual', id, now, '{}');
  expect((await explain(id)).feedback).toEqual(['disliked', 'hidden']);
});

it('keeps a crawling summary out of preferences and honors explicit actions', async () => {
  const db = library.db;
  const id = insertTestArticle(db, {
    feedId,
    now,
    summary: 'A field guide to minerals',
  });
  preference('tutorial', 'content_type:tutorial', 'positive');
  db.prepare(
    "INSERT INTO jobs(id,type,status,payload,created_at) VALUES ('job','article_crawl','queued',?,?)",
  ).run(JSON.stringify({ articleId: id }), now);
  expect((await explain(id)).preferences).toEqual([]);
  db.prepare('UPDATE articles SET read=1, thumbs_up=1 WHERE id=?').run(id);
  expect(await explain(id)).toMatchObject({
    feedback: ['liked', 'read'],
    preferences: [{ id: 'tutorial' }],
  });
});

it.each([
  [null, 'undated'],
  [now + 300001, 'undated'],
  [now + 300000, 'new'],
  [now - day, 'new'],
  [now - day - 1, 'recent'],
  [now - 7 * day, 'recent'],
  [now - 7 * day - 1, 'older'],
] as const)(
  'reports the freshness band for publication at %s',
  async (publishedAt, band) => {
    const id = insertTestArticle(library.db, {
      feedId,
      now,
      publishedAt,
      heuristicScore: 50,
    });
    expect((await explain(id)).freshness).toBe(band);
  },
);
