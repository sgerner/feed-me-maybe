import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestDb, type TestDbHandle } from '#lib/server/db/test-db.ts';

describe('ranking recency boost for undated articles', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-ranking-');
  });

  beforeEach(() => {
    testDb.reset();
  });

  afterAll(() => {
    testDb.cleanup();
  });

  it('gives zero recency boost when published_at is null so fresh dated stories outrank undated archives', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { queryGlobalArticleRanking } = await import('./ranking');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run('feed-a', 'https://a.example/rss', 'Feed A', now, now);
    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run('feed-b', 'https://b.example/rss', 'Feed B', now, now);

    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, heuristic_score, published_at, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, 50, ?, ?, ?, ?)`,
    ).run(
      'undated-archive',
      'feed-a',
      'https://a.example/archive',
      'Undated Archive',
      null,
      now,
      now,
      now,
    );
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, heuristic_score, published_at, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, 50, ?, ?, ?, ?)`,
    ).run(
      'fresh-dated',
      'feed-b',
      'https://b.example/fresh',
      'Fresh Dated',
      now - 60_000,
      now - 60_000,
      now,
      now,
    );

    const ranked = queryGlobalArticleRanking(
      db,
      'a.hidden = 0',
      [],
      10,
      0,
    ) as Array<{
      id: string;
    }>;
    expect(ranked.map((row) => row.id)).toEqual([
      'fresh-dated',
      'undated-archive',
    ]);

    const newest = queryGlobalArticleRanking(
      db,
      'a.hidden = 0',
      [],
      10,
      0,
      'newest',
    ) as Array<{ id: string }>;
    expect(newest.map((row) => row.id)).toEqual([
      'undated-archive',
      'fresh-dated',
    ]);

    const oldest = queryGlobalArticleRanking(
      db,
      'a.hidden = 0',
      [],
      10,
      0,
      'oldest',
    ) as Array<{ id: string }>;
    expect(oldest.map((row) => row.id)).toEqual([
      'fresh-dated',
      'undated-archive',
    ]);
  });

  it('preserves prolific feed_rank 6..10 across snapshot keyset cursors and matches full-corpus ranking and neighbors', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const {
      ArticleCursorError,
      decodeArticleCursor,
      queryGlobalArticlePage,
      queryGlobalArticleRanking,
    } = await import('./ranking');
    const { resolveStreamNeighbors } = await import('./reader-neighbors');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run('prolific', 'https://prolific.example/rss', 'Prolific', now, now);
    for (let f = 1; f <= 20; f += 1) {
      db.prepare(
        'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
      ).run(
        `peer-${f}`,
        `https://peer-${f}.example/rss`,
        `Peer ${f}`,
        now,
        now,
      );
    }

    const insertScored = (
      id: string,
      feedId: string,
      score: number,
      offsetMs: number,
    ) => {
      const ts = now - offsetMs;
      db.prepare(
        `INSERT INTO articles (id, feed_id, url, title, heuristic_score, published_at, fetched_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        feedId,
        `https://example.com/${id}`,
        id,
        score,
        ts,
        ts,
        now,
        now,
      );
    };

    // Prolific items 1..5 score 100..96 -> penalized scores 100, 96.5, 93, 89.5, 86 (Page 1)
    // Prolific items 6..10 score 95..91 -> feed_rank 6..10 penalties 12.5, 15, 15, 15, 15 -> effective 82.5, 79, 78, 77, 76
    // Without feed_rank preservation, prolific-6..10 would jump to 95..91 ahead of peer stories!
    for (let i = 1; i <= 10; i += 1) {
      insertScored(`prolific-${i}`, 'prolific', 101 - i, i * 1000);
    }
    // 20 peer feeds each have 1 story with score 85 (above penalized prolific-6..10 = 82.5..76, below prolific-1..5 = 100..86)
    for (let f = 1; f <= 20; f += 1) {
      insertScored(`peer-top-${f}`, `peer-${f}`, 85, (20 + f) * 1000);
    }
    // 5 lower peer stories score 80 (between prolific-6 = 82.5 and prolific-7..10 = 79..76)
    for (let f = 1; f <= 5; f += 1) {
      insertScored(`peer-mid-${f}`, `peer-${f}`, 82.5, (50 + f) * 1000); // peer feed_rank=2 penalty 2.5 -> effective 80.0
    }

    const fullCorpus = queryGlobalArticleRanking(
      db,
      'f.enabled = 1 AND a.hidden = 0 AND a.thumbs_down = 0 AND a.fetched_at <= ?',
      [now],
      50,
      0,
      'ranked',
      { snapshotAt: now },
    ) as Array<{ id: string }>;
    const fullIds = fullCorpus.map((r) => r.id);

    const page1 = queryGlobalArticlePage<{ id: string }>(db, {
      snapshotAt: now,
      limit: 25,
    });
    expect(page1.hasMore).toBe(true);
    expect(page1.nextCursor).toBeTruthy();
    expect(page1.articles.map((a) => a.id)).toEqual(fullIds.slice(0, 25));

    const page2 = queryGlobalArticlePage<{ id: string }>(db, {
      cursor: page1.nextCursor!,
      limit: 25,
    });
    expect(page2.hasMore).toBe(false);
    expect(page2.nextCursor).toBeNull();
    expect(page2.articles.map((a) => a.id)).toEqual(fullIds.slice(25));

    // Verify prolific-6 ranked before peer-mid-1..5 (82.5 > 80.0), and peer-mid-1..5 ranked before prolific-7..10 (80.0 > 79..76)
    expect(page2.articles.map((a) => a.id)).toEqual([
      'prolific-6',
      'peer-mid-1',
      'peer-mid-2',
      'peer-mid-3',
      'peer-mid-4',
      'peer-mid-5',
      'prolific-7',
      'prolific-8',
      'prolific-9',
      'prolific-10',
    ]);

    // Matches stream neighbors at page boundary
    const boundaryNeighbors = resolveStreamNeighbors(
      db,
      { id: page1.articles[24]!.id, feed_id: 'peer-20' },
      '/',
    );
    expect(boundaryNeighbors.neighbors.next).toBe('prolific-6');

    // Post-window excludeIds fallback also preserves feed_rank 6..10
    const fallbackPage2 = queryGlobalArticlePage<{ id: string }>(db, {
      snapshotAt: now,
      limit: 25,
      offset: 0,
      excludeIds: page1.articles.map((a) => a.id),
    });
    expect(fallbackPage2.articles.map((a) => a.id)).toEqual(
      page2.articles.map((a) => a.id),
    );

    // Malformed and sort-mismatched cursors throw ArticleCursorError
    expect(() => decodeArticleCursor('not valid base64!', 'ranked')).toThrow(
      ArticleCursorError,
    );
    expect(() => decodeArticleCursor(page1.nextCursor!, 'newest')).toThrow(
      ArticleCursorError,
    );
  });

  it('keeps initial unread diversity ranks for newly read stories while omitting read, hidden, and rejected stories from later pages', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { recordInteraction } = await import('./interactions');
    const { queryGlobalArticlePage } = await import('./ranking');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?), (?, ?, ?, 1, ?, ?)',
    ).run(
      'prolific-u',
      'https://pu.example/rss',
      'Prolific Unread',
      now,
      now,
      'steady-u',
      'https://su.example/rss',
      'Steady Unread',
      now,
      now,
    );

    const seed = (
      id: string,
      feedId: string,
      score: number,
      offsetMs: number,
      read = 0,
    ) => {
      const ts = now - offsetMs;
      db.prepare(
        `INSERT INTO articles (id, feed_id, url, title, read, heuristic_score, published_at, fetched_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        feedId,
        `https://example.com/${id}`,
        id,
        read,
        score,
        ts,
        ts,
        now,
        now,
      );
    };

    // Pre-existing read article (read before snapshot) must NOT count toward unread feed_rank
    seed('pre-read-1', 'prolific-u', 100, 500, 1);

    // 6 unread prolific articles: u-1..u-5 have scores 95..91 (effective 95, 91.5, 88, 84.5, 81)
    // u-6 has score 82 -> feed_rank=6 -> penalty 12.5 -> effective 69.5
    for (let i = 1; i <= 5; i += 1) {
      seed(`u-${i}`, 'prolific-u', 96 - i, i * 1000);
    }
    seed('u-6', 'prolific-u', 82, 6000);

    // Steady feed has s-1 (score 75 -> effective 75) and s-2 (score 74 -> feed_rank=2 -> effective 71.5)
    // Full unread snapshot order: u-1, u-2, u-3, u-4, u-5 (Page 1, limit=5), then s-1 (75), s-2 (71.5), u-6 (69.5)
    seed('s-1', 'steady-u', 75, 7000);
    seed('s-2', 'steady-u', 74, 8000);
    seed('s-hidden', 'steady-u', 73, 8500);
    seed('s-rejected', 'steady-u', 72, 9000);

    const page1 = queryGlobalArticlePage<{ id: string }>(db, {
      unreadOnly: true,
      snapshotAt: now,
      limit: 5,
    });
    expect(page1.articles.map((a) => a.id)).toEqual([
      'u-1',
      'u-2',
      'u-3',
      'u-4',
      'u-5',
    ]);
    expect(page1.nextCursor).toBeTruthy();

    // Mark u-1..u-3 read via SQLite trigger (UPDATE articles SET read = 1) and u-4, u-5, s-1 read via recordInteraction
    for (const id of ['u-1', 'u-2', 'u-3']) {
      db.prepare('UPDATE articles SET read = 1 WHERE id = ?').run(id);
    }
    recordInteraction('u-4', 'read');
    recordInteraction('u-5', 'read');
    recordInteraction('s-1', 'read');

    // Live-hide s-hidden and live-reject s-rejected before requesting Page 2
    db.prepare('UPDATE articles SET hidden = 1 WHERE id = ?').run('s-hidden');
    db.prepare('UPDATE articles SET thumbs_down = 1 WHERE id = ?').run(
      's-rejected',
    );

    // On Page 2:
    // - Newly read s-1 is omitted
    // - Live hidden/rejected items are omitted
    // - u-6 keeps feed_rank=6 (effective 69.5 < s-2's 71.5), so s-2 still precedes u-6
    //   and u-6 is NOT skipped above cursor (81.0)!
    const page2 = queryGlobalArticlePage<{ id: string }>(db, {
      unreadOnly: true,
      cursor: page1.nextCursor!,
      limit: 5,
    });
    expect(page2.articles.map((a) => a.id)).toEqual(['s-2', 'u-6']);
    expect(page2.nextCursor).toBeNull();
  });

  it('paginates newest and oldest chronological global streams with keyset cursors across timestamp ties', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { queryGlobalArticlePage } = await import('./ranking');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run('chrono-feed', 'https://chrono.example/rss', 'Chrono', now, now);

    const entries = [
      { id: 'c-1', ts: now - 3000 },
      { id: 'c-2', ts: now - 2000 },
      { id: 'c-3', ts: now - 2000 },
      { id: 'c-4', ts: now - 1000 },
      { id: 'c-5', ts: now - 1000 },
    ];
    for (const entry of entries) {
      db.prepare(
        `INSERT INTO articles (id, feed_id, url, title, published_at, fetched_at, created_at, updated_at)
         VALUES (?, 'chrono-feed', ?, ?, ?, ?, ?, ?)`,
      ).run(
        entry.id,
        `https://chrono.example/${entry.id}`,
        entry.id,
        entry.ts,
        entry.ts,
        now,
        now,
      );
    }

    for (const sort of ['newest', 'oldest'] as const) {
      const collected: string[] = [];
      let cursor: string | undefined;
      for (let guard = 0; guard < 5; guard += 1) {
        const page = queryGlobalArticlePage<{ id: string }>(db, {
          sort,
          snapshotAt: now,
          cursor,
          limit: 2,
        });
        collected.push(...page.articles.map((a) => a.id));
        if (!page.nextCursor) break;
        cursor = page.nextCursor;
      }

      expect(collected).toEqual(
        sort === 'newest'
          ? ['c-5', 'c-4', 'c-3', 'c-2', 'c-1']
          : ['c-1', 'c-2', 'c-3', 'c-4', 'c-5'],
      );
    }
  });

  it('retains diversity ranks across hide_on_open, explicit hide, and thumbs_down between pages without promoting low-score auto-hides', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { applyArticleState } = await import('./article-state');
    const { recordInteraction } = await import('./interactions');
    const { buildSnapshotVisibleClause, queryGlobalArticlePage } =
      await import('./ranking');
    const db = getDb();
    const now = Date.now();

    const visibleClause = buildSnapshotVisibleClause('a', now);
    expect(visibleClause.params).toHaveLength(4);

    db.prepare(
      'INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)',
    ).run('hide_on_open', 'true', now);

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?), (?, ?, ?, 1, ?, ?)',
    ).run(
      'prolific-m',
      'https://pm.example/rss',
      'Prolific Mutated',
      now,
      now,
      'peer-m',
      'https://peerm.example/rss',
      'Peer Mutated',
      now,
      now,
    );

    const seed = (
      id: string,
      feedId: string,
      score: number,
      offsetMs: number,
    ) => {
      const ts = now - offsetMs;
      db.prepare(
        `INSERT INTO articles (id, feed_id, url, title, jev_score, combined_score, heuristic_score, published_at, fetched_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        feedId,
        `https://example.com/${id}`,
        id,
        score,
        score,
        score,
        ts,
        ts,
        now,
        now,
      );
    };

    // Prolific items: pm-1 (95), pm-2 (94), pm-3 (93) -> effective 103, 99.5, 96 (+8 recency boost)
    // pm-4 has score 88 -> feed_rank=4 (-7.5) -> effective 88 + 8 - 7.5 = 88.5 (below peer-1's 90.0!)
    // Without post-snapshot diversity retention, hiding/opening pm-1..pm-3 would promote pm-4 to feed_rank=1 (96 > 90) and skip pm-4!
    seed('pm-1', 'prolific-m', 95, 1_000);
    seed('pm-2', 'prolific-m', 94, 2_000);
    seed('pm-3', 'prolific-m', 93, 3_000);
    seed('pm-4', 'prolific-m', 88, 4_000);

    // Peer feed: peer-1 (82 -> +8 = 90.0, ends Page 1), peer-2 (80 -> feed_rank=2 -> 80 + 8 - 2.5 = 85.5),
    // plus a low-scoring junk item (20) that gets auto-hidden after snapshotAt and must NOT demote peer-2!
    seed('peer-1', 'peer-m', 82, 5_000);
    seed('peer-2', 'peer-m', 80, 6_000);
    seed('peer-junk', 'peer-m', 20, 7_000);

    const page1 = queryGlobalArticlePage<{ id: string }>(db, {
      snapshotAt: now,
      limit: 4,
    });
    expect(page1.articles.map((a) => a.id)).toEqual([
      'pm-1',
      'pm-2',
      'pm-3',
      'peer-1',
    ]);
    expect(page1.nextCursor).toBeTruthy();

    // Between Page 1 and Page 2:
    // 1. Open pm-1 with hide_on_open=true (read=1, hidden=1, heuristic_score recalculated)
    recordInteraction('pm-1', 'open');
    // 2. Explicitly hide pm-2 and reject pm-3 on Page 1
    db.prepare(
      'UPDATE articles SET hidden = 1, hidden_at = ? WHERE id = ?',
    ).run(now + 50, 'pm-2');
    db.prepare(
      'UPDATE articles SET thumbs_down = 1, rejected = 1, rejected_at = ?, hidden = 1, hidden_at = ? WHERE id = ?',
    ).run(now + 60, now + 60, 'pm-3');
    // 3. Auto-hide low-scoring peer-junk after snapshotAt
    applyArticleState({
      action: 'hide',
      articleIds: ['peer-junk'],
    });

    const page2 = queryGlobalArticlePage<{ id: string }>(db, {
      cursor: page1.nextCursor!,
      limit: 4,
    });
    // pm-4 is NOT skipped above peer-1's cursor, and peer-2 is NOT demoted by peer-junk!
    expect(page2.articles.map((a) => a.id)).toEqual(['pm-4', 'peer-2']);
    expect(page2.nextCursor).toBeNull();
  });
});
