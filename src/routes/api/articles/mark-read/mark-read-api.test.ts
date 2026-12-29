import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { getDb } from '#lib/server/db/index.ts';
import { createTestDb, type TestDbHandle } from '#lib/server/db/test-db.ts';
import {
  applyArticleState,
  getArticleState,
  getUnreadCounts,
  markArticlesReadByScope,
  undoArticleState,
} from '#lib/server/article-state.ts';
import { createSavedSearch } from '#lib/server/saved-searches.ts';
import { getRankingFeedbackRevision } from '#lib/server/ranking-freshness.ts';
import { POST as markReadPost } from './+server.ts';
import { POST as undoPost } from '../../article-state/undo/+server.ts';

const MS_PER_DAY = 24 * 60 * 60 * 1000;

function makePostRequest(
  body: unknown,
  headers: Record<string, string> = {},
): Request {
  return new Request('http://localhost/api/articles/mark-read', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

function callMarkRead(request: Request, locals: { sessionId: string | null }) {
  return markReadPost({
    request,
    locals,
  } as unknown as Parameters<typeof markReadPost>[0]);
}

function callUndo(request: Request, locals: { sessionId: string | null }) {
  return undoPost({
    request,
    locals,
  } as unknown as Parameters<typeof undoPost>[0]);
}

describe('POST /api/articles/mark-read and markArticlesReadByScope', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-mark-read-api-');
  });

  beforeEach(() => {
    testDb.reset();
    const db = getDb();
    const now = Date.now();
    db.prepare(
      `
      INSERT INTO feeds (id, url, title, category, enabled, created_at, updated_at)
      VALUES
        ('feed-tech', 'https://tech.example.com/rss.xml', 'Tech Feed', 'Tech', 1, ?, ?),
        ('feed-news', 'https://news.example.com/rss.xml', 'News Feed', 'News', 1, ?, ?),
        ('feed-paused', 'https://paused.example.com/rss.xml', 'Paused Feed', 'Tech', 0, ?, ?)
    `,
    ).run(now, now, now, now, now, now);
  });

  afterAll(() => {
    testDb.cleanup();
  });

  function insertArticle(options: {
    id: string;
    feedId?: string;
    title?: string;
    summary?: string;
    publishedAt?: number | null;
    fetchedAt: number;
    read?: boolean;
    saved?: boolean;
    hidden?: boolean;
    rejected?: boolean;
    thumbsDown?: boolean;
    clearedAt?: number | null;
  }) {
    const db = getDb();
    db.prepare(
      `
      INSERT INTO articles (
        id, feed_id, guid, url, title, summary,
        published_at, fetched_at,
        read, read_at, saved, saved_at, hidden, hidden_at,
        thumbs_up, boosted, thumbs_down, rejected, rejected_at, cleared_at,
        heuristic_score, combined_score, created_at, updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?, 0.5, 0.5, ?, ?)
    `,
    ).run(
      options.id,
      options.feedId ?? 'feed-tech',
      `guid-${options.id}`,
      `https://example.com/${options.id}`,
      options.title ?? `Story ${options.id}`,
      options.summary ?? `Summary ${options.id}`,
      options.publishedAt ?? null,
      options.fetchedAt,
      options.read ? 1 : 0,
      options.read ? options.fetchedAt : null,
      options.saved ? 1 : 0,
      options.saved ? options.fetchedAt : null,
      options.hidden ? 1 : 0,
      options.hidden ? options.fetchedAt : null,
      options.thumbsDown ? 1 : 0,
      options.rejected ? 1 : 0,
      options.rejected ? options.fetchedAt : null,
      options.clearedAt ?? null,
      options.fetchedAt,
      options.fetchedAt,
    );
  }

  it('requires an authenticated session', async () => {
    const res = await callMarkRead(makePostRequest({ feedId: 'feed-tech' }), {
      sessionId: null,
    });
    expect(res.status).toBe(401);
  });

  it('validates olderThanDays, snapshotAt, dryRun, and idempotencyKey', async () => {
    const locals = { sessionId: 'sess-1' };

    const badAge = await callMarkRead(
      makePostRequest({ olderThanDays: 14 }),
      locals,
    );
    expect(badAge.status).toBe(400);

    const badSnapshot = await callMarkRead(
      makePostRequest({ snapshotAt: -5 }),
      locals,
    );
    expect(badSnapshot.status).toBe(400);

    const badDryRun = await callMarkRead(
      makePostRequest({ dryRun: 'yes' }),
      locals,
    );
    expect(badDryRun.status).toBe(400);

    const badKey = await callMarkRead(
      makePostRequest({ idempotencyKey: 'x'.repeat(201) }),
      locals,
    );
    expect(badKey.status).toBe(400);
  });

  it('marks all unread articles across pages for feed, category, and global scopes, preserves saved/hidden/rejected, and restores atomically via undo', async () => {
    const now = Date.now();
    // Insert 40 unread articles in feed-tech (> 25 page 1 limit), including 1 saved unread
    for (let i = 0; i < 40; i += 1) {
      insertArticle({
        id: `tech-${i}`,
        feedId: 'feed-tech',
        publishedAt: now - i * 1_000,
        fetchedAt: now - i * 1_000,
        saved: i === 0,
      });
    }
    // Hidden, rejected, cleared, and already-read articles in feed-tech
    insertArticle({
      id: 'tech-hidden',
      feedId: 'feed-tech',
      publishedAt: now - 5_000,
      fetchedAt: now - 5_000,
      hidden: true,
    });
    insertArticle({
      id: 'tech-rejected',
      feedId: 'feed-tech',
      publishedAt: now - 5_000,
      fetchedAt: now - 5_000,
      hidden: true,
      rejected: true,
      thumbsDown: true,
    });
    insertArticle({
      id: 'tech-cleared',
      feedId: 'feed-tech',
      publishedAt: now - 5_000,
      fetchedAt: now - 5_000,
      hidden: true,
      clearedAt: now - 1_000,
    });
    insertArticle({
      id: 'tech-already-read',
      feedId: 'feed-tech',
      publishedAt: now - 5_000,
      fetchedAt: now - 5_000,
      read: true,
    });
    // News feed unread article & paused feed unread article
    insertArticle({
      id: 'news-1',
      feedId: 'feed-news',
      publishedAt: now - 2_000,
      fetchedAt: now - 2_000,
    });
    insertArticle({
      id: 'paused-1',
      feedId: 'feed-paused',
      publishedAt: now - 2_000,
      fetchedAt: now - 2_000,
    });

    const locals = { sessionId: 'sess-1' };

    // Dry run on feed-tech should report exactly 40 without mutating DB
    const dryRes = await callMarkRead(
      makePostRequest({ feedId: 'feed-tech', dryRun: true }),
      locals,
    );
    expect(dryRes.status).toBe(200);
    const dryBody = (await dryRes.json()) as Record<string, unknown>;
    expect(dryBody.dryRun).toBe(true);
    expect(dryBody.matchingCount).toBe(40);
    expect(dryBody.markedCount).toBe(0);
    expect(dryBody.operationId).toBeNull();
    expect(dryBody.serverRevision).toBe(dryBody.previousServerRevision);
    expect(getUnreadCounts().visibleUnread).toBe(41);

    // Real mark-read on feed-tech with loadedArticleIds
    const res = await callMarkRead(
      makePostRequest({
        feedId: 'feed-tech',
        idempotencyKey: 'mark-tech-all',
        loadedArticleIds: ['tech-0', 'tech-1', 'news-1'],
      }),
      locals,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      operationId: string;
      markedCount: number;
      matchingCount: number;
      affectedArticleIds: string[];
      loadedAffectedArticleIds: string[];
      previousServerRevision: number;
      serverRevision: number;
      idempotent: boolean;
    };
    expect(body.markedCount).toBe(40);
    expect(body.matchingCount).toBe(40);
    expect(body.operationId).toBeTruthy();
    expect(body.affectedArticleIds).toHaveLength(40);
    expect(body.loadedAffectedArticleIds.sort()).toEqual(['tech-0', 'tech-1']);
    expect(body.serverRevision).toBeGreaterThan(body.previousServerRevision);
    expect(body.idempotent).toBe(false);

    // Saved unread article is now read AND still saved and visible
    const savedState = getArticleState('tech-0');
    expect(savedState?.read).toBe(true);
    expect(savedState?.saved).toBe(true);
    expect(savedState?.hidden).toBe(false);
    expect(savedState?.clearedAt).toBeNull();

    // Hidden, rejected, cleared articles remain untouched
    expect(getArticleState('tech-hidden')?.read).toBe(false);
    expect(getArticleState('tech-hidden')?.hidden).toBe(true);
    expect(getArticleState('tech-rejected')?.read).toBe(false);
    expect(getArticleState('tech-rejected')?.rejected).toBe(true);
    expect(getArticleState('tech-cleared')?.read).toBe(false);
    expect(getArticleState('tech-cleared')?.clearedAt).not.toBeNull();

    // News feed untouched
    expect(getArticleState('news-1')?.read).toBe(false);
    expect(getUnreadCounts().visibleUnread).toBe(1);

    // Idempotent replay returns same operationId without double-mutating
    const replayRes = await callMarkRead(
      makePostRequest({
        feedId: 'feed-tech',
        idempotencyKey: 'mark-tech-all',
        loadedArticleIds: ['tech-0'],
      }),
      locals,
    );
    expect(replayRes.status).toBe(200);
    const replayBody = (await replayRes.json()) as {
      operationId: string;
      idempotent: boolean;
      markedCount: number;
      loadedAffectedArticleIds: string[];
    };
    expect(replayBody.operationId).toBe(body.operationId);
    expect(replayBody.idempotent).toBe(true);
    expect(replayBody.markedCount).toBe(40);
    expect(replayBody.loadedAffectedArticleIds).toEqual(['tech-0']);

    // Undo via POST /api/article-state/undo restores all 40 articles back to unread
    const undoRes = await callUndo(
      new Request('http://localhost/api/article-state/undo', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ operationId: body.operationId }),
      }),
      locals,
    );
    expect(undoRes.status).toBe(200);
    const undoBody = (await undoRes.json()) as {
      restoredArticleIds: string[];
      conflicts: string[];
    };
    expect(undoBody.restoredArticleIds).toHaveLength(40);
    expect(undoBody.conflicts).toHaveLength(0);
    expect(getUnreadCounts().visibleUnread).toBe(41);
    expect(getArticleState('tech-0')?.read).toBe(false);
    expect(getArticleState('tech-0')?.saved).toBe(true);

    // Category scope ('Tech') excludes paused feeds and News feed
    const catRes = await callMarkRead(
      makePostRequest({ category: '  Tech  ' }),
      locals,
    );
    expect(catRes.status).toBe(200);
    const catBody = (await catRes.json()) as { markedCount: number };
    expect(catBody.markedCount).toBe(40);
    expect(getArticleState('paused-1')?.read).toBe(false);
    expect(getArticleState('news-1')?.read).toBe(false);

    // Global scope marks remaining enabled unread ('news-1')
    const globalRes = await callMarkRead(makePostRequest({}), locals);
    expect(globalRes.status).toBe(200);
    const globalBody = (await globalRes.json()) as { markedCount: number };
    expect(globalBody.markedCount).toBe(1);
    expect(getArticleState('news-1')?.read).toBe(true);
    expect(getUnreadCounts().visibleUnread).toBe(0);
  });

  it('filters age cutoffs (1, 7, 30 days) against effective publication timestamp and respects snapshotAt', () => {
    const now = 1_750_000_000_000;
    // Recent (12 hours ago)
    insertArticle({
      id: 'age-12h',
      publishedAt: now - 12 * 60 * 60 * 1000,
      fetchedAt: now - 12 * 60 * 60 * 1000,
    });
    // 2 days old (published_at)
    insertArticle({
      id: 'age-2d',
      publishedAt: now - 2 * MS_PER_DAY,
      fetchedAt: now - 10_000,
    });
    // 10 days old (published_at NULL -> falls back to fetched_at)
    insertArticle({
      id: 'age-10d-null-pub',
      publishedAt: null,
      fetchedAt: now - 10 * MS_PER_DAY,
    });
    // 40 days old
    insertArticle({
      id: 'age-40d',
      publishedAt: now - 40 * MS_PER_DAY,
      fetchedAt: now - 40 * MS_PER_DAY,
    });
    // Old published_at (10 days ago) but fetched AFTER snapshotAt
    const snapshotAt = now - 5_000;
    insertArticle({
      id: 'post-snapshot-old',
      publishedAt: now - 10 * MS_PER_DAY,
      fetchedAt: now - 1_000,
    });

    // Older than 30 days -> only age-40d
    const res30 = markArticlesReadByScope({
      olderThanDays: 30,
      snapshotAt,
      now,
    });
    expect(res30.markedCount).toBe(1);
    expect(res30.affectedArticleIds).toEqual(['age-40d']);

    // Older than 7 days with snapshotAt -> age-10d-null-pub (NOT post-snapshot-old)
    const res7 = markArticlesReadByScope({
      olderThanDays: 7,
      snapshotAt,
      now,
    });
    expect(res7.markedCount).toBe(1);
    expect(res7.affectedArticleIds).toEqual(['age-10d-null-pub']);
    expect(getArticleState('post-snapshot-old')?.read).toBe(false);

    // Older than 1 day with snapshotAt -> age-2d (NOT age-12h, NOT post-snapshot-old)
    const res1 = markArticlesReadByScope({
      olderThanDays: 1,
      snapshotAt,
      now,
    });
    expect(res1.markedCount).toBe(1);
    expect(res1.affectedArticleIds).toEqual(['age-2d']);
    expect(getArticleState('age-12h')?.read).toBe(false);
    expect(getArticleState('post-snapshot-old')?.read).toBe(false);
  });

  it('rejects conflicting idempotencyKey used for a different action', async () => {
    const now = Date.now();
    insertArticle({ id: 'conflict-1', publishedAt: now, fetchedAt: now });
    applyArticleState({
      articleIds: ['conflict-1'],
      action: 'save',
      idempotencyKey: 'shared-key',
    });

    const res = await callMarkRead(
      makePostRequest({
        feedId: 'feed-tech',
        idempotencyKey: 'shared-key',
      }),
      { sessionId: 'sess-1' },
    );
    expect(res.status).toBe(409);
  });

  it('handles > 500 matching articles in one transaction and restores all via undo', async () => {
    const now = Date.now();
    const db = getDb();
    const insertMany = db.transaction(() => {
      for (let i = 0; i < 550; i += 1) {
        insertArticle({
          id: `bulk-${i}`,
          feedId: 'feed-tech',
          publishedAt: now - i * 1_000,
          fetchedAt: now - i * 1_000,
        });
      }
    });
    insertMany();

    const result = markArticlesReadByScope({
      feedId: 'feed-tech',
      loadedArticleIds: ['bulk-0', 'bulk-549'],
      now,
    });
    expect(result.markedCount).toBe(550);
    expect(result.affectedArticleIds).toHaveLength(500);
    expect(result.affectedArticleIdsTruncated).toBe(true);
    expect(result.loadedAffectedArticleIds.sort()).toEqual([
      'bulk-0',
      'bulk-549',
    ]);
    expect(getUnreadCounts().visibleUnread).toBe(0);

    const undoRes = await callUndo(
      new Request('http://localhost/api/article-state/undo', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ operationId: result.operationId }),
      }),
      { sessionId: 'sess-1' },
    );
    expect(undoRes.status).toBe(200);
    const undoBody = (await undoRes.json()) as {
      restoredArticleIds: string[];
    };
    expect(undoBody.restoredArticleIds).toHaveLength(550);
    expect(getUnreadCounts().visibleUnread).toBe(550);
  });

  it('uses an index for age-filtered mark-read queries after ANALYZE', () => {
    const now = 1_750_000_000_000;
    const db = getDb();
    db.transaction(() => {
      for (let i = 0; i < 120; i += 1) {
        insertArticle({
          id: `plan-${i}`,
          feedId: i % 2 === 0 ? 'feed-tech' : 'feed-news',
          publishedAt: now - i * MS_PER_DAY,
          fetchedAt: now - i * MS_PER_DAY,
          read: i % 3 === 0,
        });
      }
    })();
    db.exec('ANALYZE');

    const plan = db
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT a.id
         FROM articles a
         INNER JOIN feeds f ON f.id = a.feed_id
         WHERE f.enabled = 1
           AND a.hidden = 0
           AND a.thumbs_down = 0
           AND COALESCE(a.rejected, 0) = 0
           AND a.cleared_at IS NULL
           AND a.read = 0
           AND CASE WHEN a.published_at IS NOT NULL THEN a.published_at ELSE a.fetched_at END <= ?`,
      )
      .all(now - 7 * MS_PER_DAY) as Array<{ detail: string }>;
    const details = plan.map((row) => row.detail).join('\n');
    expect(details).toMatch(
      /idx_articles_(search_counts|effective_publication|feed_stats)/,
    );
  });

  it('global mark-all-read skips hide_globally feeds, while a feed-scoped mark-all-read includes them', () => {
    const now = Date.now();
    getDb()
      .prepare("UPDATE feeds SET hide_globally = 1 WHERE id = 'feed-news'")
      .run();
    insertArticle({
      id: 'tech-1',
      feedId: 'feed-tech',
      fetchedAt: now - 1_000,
    });
    insertArticle({
      id: 'tech-2',
      feedId: 'feed-tech',
      fetchedAt: now - 2_000,
    });
    insertArticle({
      id: 'news-1',
      feedId: 'feed-news',
      fetchedAt: now - 1_000,
    });
    insertArticle({
      id: 'news-2',
      feedId: 'feed-news',
      fetchedAt: now - 2_000,
    });

    const globalResult = markArticlesReadByScope({});
    expect(globalResult.markedCount).toBe(2);
    expect([...globalResult.affectedArticleIds].sort()).toEqual([
      'tech-1',
      'tech-2',
    ]);
    expect(getArticleState('tech-1')?.read).toBe(true);
    expect(getArticleState('tech-2')?.read).toBe(true);
    expect(getArticleState('news-1')?.read).toBe(false);
    expect(getArticleState('news-2')?.read).toBe(false);

    const feedResult = markArticlesReadByScope({ feedId: 'feed-news' });
    expect(feedResult.markedCount).toBe(2);
    expect(getArticleState('news-1')?.read).toBe(true);
    expect(getArticleState('news-2')?.read).toBe(true);
  });

  it('preserves cached ranking scores and avoids ranking_refresh_queue when undoing markArticlesReadByScope', () => {
    const db = getDb();
    const now = Date.now();
    const processedAt = now - 60_000;
    const ids = Array.from({ length: 20 }, (_, i) => `scored-${i}`);

    for (const [index, id] of ids.entries()) {
      insertArticle({
        id,
        feedId: 'feed-tech',
        publishedAt: now - (index + 1) * 60_000,
        fetchedAt: now - (index + 1) * 60_000,
      });
      const jevScore = Number((0.6 + index * 0.01).toFixed(2));
      const heuristicScore = Number((0.4 + index * 0.01).toFixed(2));
      const combinedScore = Number((0.55 + index * 0.01).toFixed(2));
      db.prepare(
        `UPDATE articles
         SET jev_score = ?,
             jev_processed_at = ?,
             heuristic_score = ?,
             combined_score = ?
         WHERE id = ?`,
      ).run(jevScore, processedAt, heuristicScore, combinedScore, id);
    }

    const revBefore = getRankingFeedbackRevision();
    const markResult = markArticlesReadByScope({ feedId: 'feed-tech' });
    expect(markResult.markedCount).toBe(20);
    expect(markResult.operationId).toBeTypeOf('string');
    expect(getRankingFeedbackRevision()).toBe(revBefore);
    if (!markResult.operationId) {
      throw new Error('Expected operationId from markArticlesReadByScope');
    }

    const undoResult = undoArticleState(markResult.operationId);
    expect(undoResult.restoredArticleIds).toHaveLength(20);
    expect(undoResult.conflicts).toEqual([]);
    expect(getRankingFeedbackRevision()).toBe(revBefore);

    const queueCount = (
      db.prepare('SELECT COUNT(*) AS c FROM ranking_refresh_queue').get() as {
        c: number;
      }
    ).c;
    expect(queueCount).toBe(0);

    const rows = db
      .prepare(
        `SELECT id, read, jev_score, jev_processed_at, heuristic_score, combined_score
         FROM articles
         WHERE id IN (SELECT value FROM json_each(?))`,
      )
      .all(JSON.stringify(ids)) as Array<{
      id: string;
      read: number;
      jev_score: number | null;
      jev_processed_at: number | null;
      heuristic_score: number | null;
      combined_score: number | null;
    }>;
    expect(rows).toHaveLength(20);
    for (const row of rows) {
      const index = Number(row.id.replace('scored-', ''));
      expect(row.read).toBe(0);
      expect(row.jev_score).toBe(Number((0.6 + index * 0.01).toFixed(2)));
      expect(row.jev_processed_at).toBe(processedAt);
      expect(row.heuristic_score).toBe(Number((0.4 + index * 0.01).toFixed(2)));
      expect(row.combined_score).toBe(Number((0.55 + index * 0.01).toFixed(2)));
    }
  });

  it('supports FTS5 keyword queries, operator queries, olderThanDays, is:read, idempotency, and undo', async () => {
    const now = Date.now();
    const locals = { sessionId: 'sess-1' };

    insertArticle({
      id: 'rust-old-unread',
      feedId: 'feed-tech',
      title: 'Rust compiler release notes',
      summary: 'Detailed Rust release summary',
      publishedAt: now - 10 * MS_PER_DAY,
      fetchedAt: now - 10 * MS_PER_DAY,
      saved: true,
    });
    insertArticle({
      id: 'rust-recent-unread',
      feedId: 'feed-tech',
      title: 'Rust async ecosystem',
      summary: 'Recent Rust update',
      publishedAt: now - 12 * 60 * 60 * 1000,
      fetchedAt: now - 12 * 60 * 60 * 1000,
    });
    insertArticle({
      id: 'rust-already-read',
      feedId: 'feed-tech',
      title: 'Rust memory safety',
      summary: 'Already read Rust story',
      publishedAt: now - 10 * MS_PER_DAY,
      fetchedAt: now - 10 * MS_PER_DAY,
      read: true,
    });
    insertArticle({
      id: 'rust-hidden',
      feedId: 'feed-tech',
      title: 'Rust hidden story',
      summary: 'Should stay untouched',
      publishedAt: now - 10 * MS_PER_DAY,
      fetchedAt: now - 10 * MS_PER_DAY,
      hidden: true,
    });
    insertArticle({
      id: 'python-unread',
      feedId: 'feed-news',
      title: 'Python packaging guide',
      summary: 'Non-matching topic',
      publishedAt: now - 10 * MS_PER_DAY,
      fetchedAt: now - 10 * MS_PER_DAY,
    });

    // is:read query returns zero unread matches
    const readOnlyDry = await callMarkRead(
      makePostRequest({ searchQuery: 'rust is:read', dryRun: true }),
      locals,
    );
    expect(readOnlyDry.status).toBe(200);
    expect((await readOnlyDry.json()) as Record<string, unknown>).toMatchObject(
      {
        dryRun: true,
        matchingCount: 0,
        markedCount: 0,
      },
    );

    // Dry-run FTS5 query with olderThanDays: 7 matches only rust-old-unread
    const dryOlder = await callMarkRead(
      makePostRequest({
        searchQuery: 'rust',
        olderThanDays: 7,
        dryRun: true,
      }),
      locals,
    );
    expect(dryOlder.status).toBe(200);
    expect((await dryOlder.json()) as Record<string, unknown>).toMatchObject({
      dryRun: true,
      matchingCount: 1,
      markedCount: 0,
    });

    // Mark matching FTS5 query older than 7 days with idempotency key
    const markOlderRes = await callMarkRead(
      makePostRequest({
        searchQuery: 'rust',
        olderThanDays: 7,
        idempotencyKey: 'search-rust-7d',
        loadedArticleIds: ['rust-old-unread', 'python-unread'],
      }),
      locals,
    );
    expect(markOlderRes.status).toBe(200);
    const markOlderBody = (await markOlderRes.json()) as {
      operationId: string;
      markedCount: number;
      matchingCount: number;
      affectedArticleIds: string[];
      loadedAffectedArticleIds: string[];
      idempotent: boolean;
    };
    expect(markOlderBody.markedCount).toBe(1);
    expect(markOlderBody.affectedArticleIds).toEqual(['rust-old-unread']);
    expect(markOlderBody.loadedAffectedArticleIds).toEqual(['rust-old-unread']);
    expect(markOlderBody.idempotent).toBe(false);

    // Saved flag preserved, recent & non-matching & hidden articles untouched
    expect(getArticleState('rust-old-unread')?.read).toBe(true);
    expect(getArticleState('rust-old-unread')?.saved).toBe(true);
    expect(getArticleState('rust-recent-unread')?.read).toBe(false);
    expect(getArticleState('python-unread')?.read).toBe(false);
    expect(getArticleState('rust-hidden')?.read).toBe(false);

    // Idempotent retry returns the same operation without re-mutating
    const retryRes = await callMarkRead(
      makePostRequest({
        searchQuery: 'rust',
        olderThanDays: 7,
        idempotencyKey: 'search-rust-7d',
      }),
      locals,
    );
    expect(retryRes.status).toBe(200);
    const retryBody = (await retryRes.json()) as {
      operationId: string;
      idempotent: boolean;
      markedCount: number;
    };
    expect(retryBody.operationId).toBe(markOlderBody.operationId);
    expect(retryBody.idempotent).toBe(true);
    expect(retryBody.markedCount).toBe(1);

    // Undo restores rust-old-unread to unread
    const undoRes = await callUndo(
      new Request('http://localhost/api/article-state/undo', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ operationId: markOlderBody.operationId }),
      }),
      locals,
    );
    expect(undoRes.status).toBe(200);
    expect(getArticleState('rust-old-unread')?.read).toBe(false);
    expect(getArticleState('rust-old-unread')?.saved).toBe(true);

    // Operator query category:News matches only python-unread
    const operatorRes = await callMarkRead(
      makePostRequest({ searchQuery: 'category:News is:unread' }),
      locals,
    );
    expect(operatorRes.status).toBe(200);
    const operatorBody = (await operatorRes.json()) as {
      markedCount: number;
      affectedArticleIds: string[];
    };
    expect(operatorBody.markedCount).toBe(1);
    expect(operatorBody.affectedArticleIds).toEqual(['python-unread']);
    expect(getArticleState('python-unread')?.read).toBe(true);
    expect(getArticleState('rust-old-unread')?.read).toBe(false);
  });

  it('supports savedSearchId lookup and validates conflicting, invalid, and missing search scopes', async () => {
    const now = Date.now();
    const locals = { sessionId: 'sess-1' };

    insertArticle({
      id: 'saved-match-1',
      feedId: 'feed-tech',
      title: 'WebAssembly runtime benchmarks',
      summary: 'Wasm performance deep dive',
      publishedAt: now - 3 * MS_PER_DAY,
      fetchedAt: now - 3 * MS_PER_DAY,
    });
    insertArticle({
      id: 'saved-other-1',
      feedId: 'feed-news',
      title: 'Local transit updates',
      summary: 'Unrelated news item',
      publishedAt: now - 3 * MS_PER_DAY,
      fetchedAt: now - 3 * MS_PER_DAY,
    });

    const saved = createSavedSearch({
      name: 'Wasm Watch',
      query: 'WebAssembly is:unread',
      pinned: true,
    });

    // Reject both searchQuery and savedSearchId
    const bothRes = await callMarkRead(
      makePostRequest({
        searchQuery: 'WebAssembly',
        savedSearchId: saved.id,
      }),
      locals,
    );
    expect(bothRes.status).toBe(400);

    // Reject invalid search query
    const invalidRes = await callMarkRead(
      makePostRequest({ searchQuery: 'is:notavalidstate' }),
      locals,
    );
    expect(invalidRes.status).toBe(400);

    // Reject whitespace-only searchQuery
    const blankRes = await callMarkRead(
      makePostRequest({ searchQuery: '   ' }),
      locals,
    );
    expect(blankRes.status).toBe(400);

    // Reject missing savedSearchId with 404
    const missingRes = await callMarkRead(
      makePostRequest({ savedSearchId: 'missing-saved-search-id' }),
      locals,
    );
    expect(missingRes.status).toBe(404);

    // Dry run + real mark-read via savedSearchId
    const dryRes = await callMarkRead(
      makePostRequest({ savedSearchId: saved.id, dryRun: true }),
      locals,
    );
    expect(dryRes.status).toBe(200);
    expect((await dryRes.json()) as Record<string, unknown>).toMatchObject({
      dryRun: true,
      matchingCount: 1,
    });

    const applyRes = await callMarkRead(
      makePostRequest({ savedSearchId: saved.id }),
      locals,
    );
    expect(applyRes.status).toBe(200);
    const applyBody = (await applyRes.json()) as {
      operationId: string;
      markedCount: number;
      affectedArticleIds: string[];
    };
    expect(applyBody.markedCount).toBe(1);
    expect(applyBody.affectedArticleIds).toEqual(['saved-match-1']);
    expect(getArticleState('saved-match-1')?.read).toBe(true);
    expect(getArticleState('saved-other-1')?.read).toBe(false);
  });
});
