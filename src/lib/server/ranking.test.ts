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

  it('paginates queryGlobalArticlePage with snapshot cursors across ranked, newest, and oldest sorts despite mid-stream open and hide mutations', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { ArticleCursorError } =
      await import('#lib/constants/article-sort.ts');
    const { decodeArticleCursor, queryGlobalArticlePage } =
      await import('./ranking');
    const { recordInteraction } = await import('./interactions');
    const { applyArticleState } = await import('./article-state');
    const { refreshCombinedScore } = await import('./scoring');
    const db = getDb();
    const now = Date.now() - 1_000;

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run('feed-a', 'https://a.example/rss', 'Feed A', now, now);
    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run('feed-b', 'https://b.example/rss', 'Feed B', now, now);

    db.prepare(
      'INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)',
    ).run('hide_on_open', 'true', now);

    const insertStmt = db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, heuristic_score, read, hidden, published_at, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, 50, 0, 0, ?, ?, ?, ?)`,
    );
    const aiStmt = db.prepare(
      `INSERT OR REPLACE INTO article_ai_metadata (
        article_id, analysis_status, ai_relevance_score, quality_score, novelty_score, created_at
      ) VALUES (?, 'ready', ?, ?, ?, ?)`,
    );
    for (let i = 1; i <= 12; i += 1) {
      const id = `art-${String(i).padStart(2, '0')}`;
      const feedId = i % 2 === 0 ? 'feed-b' : 'feed-a';
      const ts = now - i * 5_000;
      const aiScore = Number((1 - i * 0.06).toFixed(2));
      insertStmt.run(
        id,
        feedId,
        `https://example.com/${i}`,
        `Story ${i}`,
        ts,
        ts,
        now,
        now,
      );
      aiStmt.run(id, aiScore, aiScore, aiScore, now);
      refreshCombinedScore(id);
    }

    for (const sort of ['ranked', 'newest', 'oldest'] as const) {
      db.prepare(
        `UPDATE articles
         SET read = 0, read_at = NULL, hidden = 0, hidden_at = NULL, thumbs_down = 0, updated_at = ?
         WHERE id LIKE 'art-0%' OR id LIKE 'art-1%'`,
      ).run(now);
      db.prepare("DELETE FROM articles WHERE id = 'art-post-snapshot'").run();
      db.prepare('DELETE FROM user_interactions').run();
      db.prepare('DELETE FROM article_state_history').run();
      for (let i = 1; i <= 12; i += 1) {
        refreshCombinedScore(`art-${String(i).padStart(2, '0')}`);
      }

      const snapshotAt = Date.now();
      const page1 = queryGlobalArticlePage(db, {
        unreadOnly: true,
        limit: 5,
        sort,
        snapshotAt,
      });
      expect(page1.articles).toHaveLength(5);
      expect(page1.hasMore).toBe(true);
      expect(page1.nextCursor).toBeTruthy();

      // Mutate items on page 1 (`open` with `hide_on_open` on first item, explicit `hide` on third item) and insert a new post-snapshot article
      recordInteraction(String(page1.articles[0]!.id), 'open');
      applyArticleState({
        articleIds: [String(page1.articles[2]!.id)],
        action: 'hide',
      });
      const postTs = snapshotAt + 5_000;
      insertStmt.run(
        'art-post-snapshot',
        'feed-a',
        'https://example.com/post',
        'Post Snapshot',
        postTs,
        postTs,
        postTs,
        postTs,
      );

      const page2 = queryGlobalArticlePage(db, {
        unreadOnly: true,
        limit: 5,
        sort,
        cursor: page1.nextCursor!,
      });
      expect(page2.articles, `sort=${sort} page2`).toHaveLength(5);
      expect(page2.hasMore).toBe(true);

      const page3 = queryGlobalArticlePage(db, {
        unreadOnly: true,
        limit: 5,
        sort,
        cursor: page2.nextCursor!,
      });
      expect(page3.articles, `sort=${sort} page3`).toHaveLength(2);
      expect(page3.hasMore).toBe(false);
      expect(page3.nextCursor).toBeNull();

      const seenIds = [
        ...page1.articles,
        ...page2.articles,
        ...page3.articles,
      ].map((row) => String(row.id));
      expect(new Set(seenIds).size).toBe(12);
      expect(seenIds).not.toContain('art-post-snapshot');

      if (sort === 'ranked') {
        expect(() => decodeArticleCursor(page1.nextCursor!, 'newest')).toThrow(
          ArticleCursorError,
        );
      }
    }
  });
});
