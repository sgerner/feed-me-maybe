import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import {
  applyArticleState,
  undoArticleState,
} from '#lib/server/article-state.ts';
import {
  createTestDb,
  insertTestArticle,
  insertTestFeed,
  type TestDbHandle,
} from '#lib/server/db/test-db.ts';
import { recordInteraction } from '#lib/server/interactions.ts';
import { listHistoryArticles } from './history';
import { resolveStreamNeighbors } from './reader-neighbors';

describe('read history stream, cleared_at filtering, and unread auto-hide reversal (#193)', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-history-');
  });

  beforeEach(() => {
    testDb.reset();
    testDb.db
      .prepare(
        "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('hide_on_open', 'true', ?)",
      )
      .run(Date.now());
  });

  afterAll(() => {
    testDb.cleanup();
  });

  it('orders read items by COALESCE(read_at, updated_at, fetched_at) DESC including legacy read_at=NULL rows and pure hide_on_open reads', () => {
    const db = testDb.db;
    const now = Date.now();

    insertTestFeed(db, {
      id: 'feed-hist',
      title: 'History Feed',
      category: 'tech',
      enabled: 1,
      now,
    });

    // Legacy read row with read_at = NULL
    insertTestArticle(db, {
      id: 'hist-legacy',
      feedId: 'feed-hist',
      title: 'Legacy read article',
      publishedAt: now - 50_000,
      fetchedAt: now - 20_000,
      read: 1,
      now: now - 3_000,
    });
    db.prepare('UPDATE articles SET read_at = NULL WHERE id = ?').run(
      'hist-legacy',
    );

    // Auto-hidden on open read row via recordInteraction(..., 'open')
    insertTestArticle(db, {
      id: 'hist-auto-hide',
      feedId: 'feed-hist',
      title: 'Opened with hide_on_open',
      publishedAt: now - 40_000,
      fetchedAt: now - 15_000,
      read: 0,
      now: now - 10_000,
    });
    const dateSpy = vi.spyOn(Date, 'now').mockReturnValue(now - 1_000);
    try {
      recordInteraction('hist-auto-hide', 'open');
    } finally {
      dateSpy.mockRestore();
    }

    // Manually hidden read row (excluded from history)
    insertTestArticle(db, {
      id: 'hist-manual-hide',
      feedId: 'feed-hist',
      title: 'Manually hidden read article',
      read: 1,
      now: now - 500,
    });
    applyArticleState({
      articleIds: ['hist-manual-hide'],
      action: 'hide',
      queuedAt: now - 400,
      idempotencyKey: 'hist-manual-hide-1',
    });

    // Rejected read row (excluded from history)
    insertTestArticle(db, {
      id: 'hist-rejected',
      feedId: 'feed-hist',
      title: 'Rejected read article',
      read: 1,
      thumbsDown: 1,
      rejected: 1,
      now: now - 200,
    });

    const page = listHistoryArticles({ page: 1, limit: 10 });
    expect(page.totalArticles).toBe(2);
    expect(page.articles.map((a) => a.id)).toEqual([
      'hist-auto-hide',
      'hist-legacy',
    ]);
    expect(page.articles[0]?.hide_on_open).toBe(true);

    // Reader neighbor resolution on /history matches history stream order
    expect(
      resolveStreamNeighbors(
        db,
        { id: 'hist-auto-hide', feed_id: 'feed-hist' },
        '/history',
      ).neighbors,
    ).toEqual({
      previous: null,
      next: 'hist-legacy',
    });

    // Marking an auto-hidden read story unread clears hidden=0 so it returns to unread streams, and undo restores both read=1 and hidden=1
    const unreadOp = applyArticleState({
      articleIds: ['hist-auto-hide'],
      action: 'unread',
      idempotencyKey: 'hist-unread-1',
    });
    expect(unreadOp.changes[0]?.changed).toBe(true);

    const afterUnread = db
      .prepare('SELECT read, hidden, hidden_at FROM articles WHERE id = ?')
      .get('hist-auto-hide') as {
      read: number;
      hidden: number;
      hidden_at: number | null;
    };
    expect(afterUnread).toEqual({ read: 0, hidden: 0, hidden_at: null });

    undoArticleState(unreadOp.operationId);
    const afterUndo = db
      .prepare('SELECT read, hidden FROM articles WHERE id = ?')
      .get('hist-auto-hide') as { read: number; hidden: number };
    expect(afterUndo).toEqual({ read: 1, hidden: 1 });

    // Cleared feed items are excluded from history without mutating read=1
    db.prepare('UPDATE articles SET cleared_at = ? WHERE id = ?').run(
      now,
      'hist-legacy',
    );
    const afterClear = listHistoryArticles({ page: 1, limit: 10 });
    expect(afterClear.articles.map((a) => a.id)).toEqual(['hist-auto-hide']);
  });
});
