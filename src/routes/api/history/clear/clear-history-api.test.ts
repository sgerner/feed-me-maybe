import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { getDb } from '#lib/server/db/index.ts';
import {
  createTestDb,
  insertTestArticle,
  insertTestFeed,
  type TestDbHandle,
} from '#lib/server/db/test-db.ts';
import { listHistoryArticles } from '#lib/server/history.ts';
import { POST } from './+server.ts';

describe('POST /api/history/clear', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-history-clear-api-');
  });

  beforeEach(() => {
    testDb.reset();
    const db = getDb();
    const now = 10_000;
    insertTestFeed(db, {
      id: 'feed-tech',
      title: 'Tech Feed',
      category: 'Tech',
      now,
    });
    insertTestFeed(db, {
      id: 'feed-design',
      title: 'Design Feed',
      category: 'Design',
      now,
    });

    insertTestArticle(db, {
      id: 'tech-read-unsaved',
      feedId: 'feed-tech',
      title: 'Tech Read Unsaved',
      read: 1,
      saved: 0,
      hidden: 0,
      now: 5_000,
    });
    insertTestArticle(db, {
      id: 'tech-read-saved',
      feedId: 'feed-tech',
      title: 'Tech Read Saved',
      read: 1,
      saved: 1,
      hidden: 0,
      now: 6_000,
    });
    insertTestArticle(db, {
      id: 'design-read-unsaved',
      feedId: 'feed-design',
      title: 'Design Read Unsaved',
      read: 1,
      saved: 0,
      hidden: 0,
      now: 8_000,
    });
    db.prepare('UPDATE articles SET read_at = updated_at WHERE read = 1').run();
  });

  afterAll(() => {
    testDb.cleanup();
  });

  async function callPost(body?: string, sessionId?: string) {
    const request = new Request('http://localhost/api/history/clear', {
      method: 'POST',
      headers:
        body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body,
    });
    return POST({
      locals: sessionId ? { sessionId } : {},
      request,
    } as Parameters<typeof POST>[0]);
  }

  it('requires authentication and validates optional filter bounds', async () => {
    const unauth = await callPost(undefined, undefined);
    expect(unauth.status).toBe(401);

    const badJson = await callPost('{bad-json', 'sess-1');
    expect(badJson.status).toBe(400);

    const badAfter = await callPost(
      JSON.stringify({ readAfter: 'not-a-ts' }),
      'sess-1',
    );
    expect(badAfter.status).toBe(400);

    const inverted = await callPost(
      JSON.stringify({ readAfter: 9_000, readBefore: 4_000 }),
      'sess-1',
    );
    expect(inverted.status).toBe(400);
  });

  it('clears scoped or full history while preserving saved stories', async () => {
    const scopedRes = await callPost(
      JSON.stringify({ category: 'Tech' }),
      'sess-1',
    );
    expect(scopedRes.status).toBe(200);
    expect(await scopedRes.json()).toEqual({
      success: true,
      cleared: 1,
      preservedSaved: 1,
    });
    expect(listHistoryArticles().articles.map((a) => a.id)).toEqual([
      'design-read-unsaved',
      'tech-read-saved',
    ]);

    const fullRes = await callPost('', 'sess-1');
    expect(fullRes.status).toBe(200);
    expect(await fullRes.json()).toEqual({
      success: true,
      cleared: 1,
      preservedSaved: 1,
    });
    expect(listHistoryArticles().articles.map((a) => a.id)).toEqual([
      'tech-read-saved',
    ]);
  });
});
