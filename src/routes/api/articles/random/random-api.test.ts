import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { getDb } from '#lib/server/db/index.ts';
import { createTestDb, type TestDbHandle } from '#lib/server/db/test-db.ts';
import { GET } from './+server.ts';

function invokeRandom(
  query: string,
  locals: Record<string, unknown> = { sessionId: 'sess-test' },
) {
  return GET({
    locals,
    url: new URL(`http://localhost/api/articles/random${query}`),
  } as unknown as Parameters<typeof GET>[0]);
}

describe('GET /api/articles/random', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-random-api-');
  });

  beforeEach(() => {
    testDb.reset();
    const db = getDb();
    const now = Date.now();
    db.prepare(
      `
      INSERT INTO feeds (id, url, title, category, enabled, hide_globally, snoozed_until, created_at, updated_at)
      VALUES
        ('feed-1', 'https://one.example.com/rss.xml', 'Feed One', 'Tech', 1, 0, NULL, 1000, 1000),
        ('feed-paused', 'https://paused.example.com/rss.xml', 'Paused Feed', 'Tech', 0, 0, NULL, 1000, 1000),
        ('feed-hidden', 'https://hidden.example.com/rss.xml', 'Hidden Feed', 'Tech', 1, 1, NULL, 1000, 1000),
        ('feed-snoozed', 'https://snoozed.example.com/rss.xml', 'Snoozed Feed', 'Tech', 1, 0, ?, 1000, 1000)
    `,
    ).run(now + 3_600_000);

    const insertArticle = db.prepare(`
      INSERT INTO articles (
        id, feed_id, guid, url, title, summary,
        published_at, fetched_at,
        read, saved, hidden, thumbs_down, rejected, cleared_at, snoozed_until,
        reading_time_minutes, reading_progress_ratio,
        created_at, updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, 1000, 1000, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1000, 1000)
    `);

    // Saved short unread article (3 min, tagged systems)
    insertArticle.run(
      'saved-short-1',
      'feed-1',
      'g-saved-short-1',
      'https://one.example.com/saved-short-1',
      'Saved Short 1',
      'Summary',
      0,
      1,
      0,
      0,
      0,
      null,
      null,
      3,
      null,
    );
    // Saved short read & in-progress article (5 min, tagged design)
    insertArticle.run(
      'saved-short-2',
      'feed-1',
      'g-saved-short-2',
      'https://one.example.com/saved-short-2',
      'Saved Short 2',
      'Summary',
      1,
      1,
      0,
      0,
      0,
      null,
      null,
      5,
      0.4,
    );
    // Saved medium article (12 min, cleared_at set — saved items remain eligible)
    insertArticle.run(
      'saved-med-1',
      'feed-1',
      'g-saved-med-1',
      'https://one.example.com/saved-med-1',
      'Saved Medium 1',
      'Summary',
      0,
      1,
      0,
      0,
      0,
      1500,
      null,
      12,
      null,
    );
    // Saved article with NULL reading_time_minutes
    insertArticle.run(
      'saved-no-time',
      'feed-1',
      'g-saved-no-time',
      'https://one.example.com/saved-no-time',
      'Saved No Time',
      'Summary',
      0,
      1,
      0,
      0,
      0,
      null,
      null,
      null,
      null,
    );
    // Saved hidden article (must be excluded)
    insertArticle.run(
      'saved-hidden',
      'feed-1',
      'g-saved-hidden',
      'https://one.example.com/saved-hidden',
      'Saved Hidden',
      'Summary',
      0,
      1,
      1,
      0,
      0,
      null,
      null,
      2,
      null,
    );
    // Saved rejected article (must be excluded)
    insertArticle.run(
      'saved-rejected',
      'feed-1',
      'g-saved-rejected',
      'https://one.example.com/saved-rejected',
      'Saved Rejected',
      'Summary',
      0,
      1,
      0,
      0,
      1,
      null,
      null,
      2,
      null,
    );
    // Saved snoozed article (must be excluded)
    insertArticle.run(
      'saved-snoozed',
      'feed-1',
      'g-saved-snoozed',
      'https://one.example.com/saved-snoozed',
      'Saved Snoozed',
      'Summary',
      0,
      1,
      0,
      0,
      0,
      null,
      now + 3_600_000,
      2,
      null,
    );

    // Visible unread non-saved article (4 min)
    insertArticle.run(
      'unread-visible-1',
      'feed-1',
      'g-unread-visible-1',
      'https://one.example.com/unread-visible-1',
      'Unread Visible 1',
      'Summary',
      0,
      0,
      0,
      0,
      0,
      null,
      null,
      4,
      null,
    );
    // Cleared non-saved unread article (must be excluded)
    insertArticle.run(
      'unread-cleared',
      'feed-1',
      'g-unread-cleared',
      'https://one.example.com/unread-cleared',
      'Unread Cleared',
      'Summary',
      0,
      0,
      0,
      0,
      0,
      1500,
      null,
      3,
      null,
    );
    // Unread article from paused feed (must be excluded)
    insertArticle.run(
      'unread-paused-feed',
      'feed-paused',
      'g-unread-paused',
      'https://paused.example.com/unread',
      'Unread Paused Feed',
      'Summary',
      0,
      0,
      0,
      0,
      0,
      null,
      null,
      3,
      null,
    );
    // Unread article from globally-hidden feed (must be excluded)
    insertArticle.run(
      'unread-hidden-feed',
      'feed-hidden',
      'g-unread-hidden-feed',
      'https://hidden.example.com/unread',
      'Unread Hidden Feed',
      'Summary',
      0,
      0,
      0,
      0,
      0,
      null,
      null,
      3,
      null,
    );
    // Unread article from snoozed feed (must be excluded)
    insertArticle.run(
      'unread-snoozed-feed',
      'feed-snoozed',
      'g-unread-snoozed-feed',
      'https://snoozed.example.com/unread',
      'Unread Snoozed Feed',
      'Summary',
      0,
      0,
      0,
      0,
      0,
      null,
      null,
      3,
      null,
    );

    db.prepare(
      `
      INSERT INTO article_tags (article_id, tag, normalized_tag, created_at)
      VALUES
        ('saved-short-1', 'systems', 'systems', 1000),
        ('saved-short-2', 'design', 'design', 1000)
    `,
    ).run();
  });

  afterAll(() => {
    testDb.cleanup();
  });

  it('returns 401 without read auth', async () => {
    await expect(invokeRandom('?scope=saved', {})).rejects.toMatchObject({
      status: 401,
    });
  });

  it('accepts API token read auth and rejects feeds-only tokens', async () => {
    const response = await invokeRandom('?scope=saved&maxMinutes=5', {
      readToken: {
        id: 'tok-1',
        userId: 'admin',
        name: 'Read API',
        tokenPrefix: 'fmm_1234',
        scope: 'api',
        lastUsedAt: null,
        createdAt: 1000,
        source: 'bearer',
      },
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      article: { id: string } | null;
      totalMatching: number;
    };
    expect(body.totalMatching).toBe(2);
    expect(['saved-short-1', 'saved-short-2']).toContain(body.article?.id);

    await expect(
      invokeRandom('?scope=saved', {
        readToken: {
          id: 'tok-2',
          userId: 'admin',
          name: 'Feeds Token',
          tokenPrefix: 'fmm_5678',
          scope: 'feeds',
          lastUsedAt: null,
          createdAt: 1000,
          source: 'query',
        },
      }),
    ).rejects.toMatchObject({ status: 401 });
  });

  it('returns 400 on invalid scope or non-positive maxMinutes', async () => {
    for (const query of [
      '?scope=invalid',
      '?scope=',
      '?maxMinutes=0',
      '?maxMinutes=-5',
      '?maxMinutes=abc',
      '?maxMinutes=3.5',
      '?maxMinutes=',
    ]) {
      const response = await invokeRandom(query);
      expect(response.status, query).toBe(400);
    }
  });

  it('filters saved articles by maxMinutes and excludes hidden, rejected, snoozed, and excludeId', async () => {
    const response = await invokeRandom(
      '?scope=saved&maxMinutes=5&excludeId=saved-short-1',
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      article: {
        id: string;
        reading_time_minutes: number;
        user_tags: string[];
      } | null;
      totalMatching: number;
    };
    expect(body.totalMatching).toBe(1);
    expect(body.article?.id).toBe('saved-short-2');
    expect(body.article?.reading_time_minutes).toBe(5);
    expect(body.article?.user_tags).toEqual(['design']);
  });

  it('supports unread=1, inProgress=1, and tag filters on saved scope', async () => {
    const unreadRes = await invokeRandom('?scope=saved&maxMinutes=5&unread=1');
    const unreadBody = (await unreadRes.json()) as {
      article: { id: string } | null;
      totalMatching: number;
    };
    expect(unreadBody.totalMatching).toBe(1);
    expect(unreadBody.article?.id).toBe('saved-short-1');

    const inProgressRes = await invokeRandom('?scope=saved&inProgress=1');
    const inProgressBody = (await inProgressRes.json()) as {
      article: { id: string } | null;
      totalMatching: number;
    };
    expect(inProgressBody.totalMatching).toBe(1);
    expect(inProgressBody.article?.id).toBe('saved-short-2');

    const tagRes = await invokeRandom('?scope=saved&tag=Systems');
    const tagBody = (await tagRes.json()) as {
      article: { id: string } | null;
      totalMatching: number;
    };
    expect(tagBody.totalMatching).toBe(1);
    expect(tagBody.article?.id).toBe('saved-short-1');
  });

  it('defaults scope to saved and keeps cleared saved items eligible', async () => {
    const response = await invokeRandom('');
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      article: { id: string } | null;
      totalMatching: number;
    };
    expect(body.totalMatching).toBe(4);
    expect([
      'saved-short-1',
      'saved-short-2',
      'saved-med-1',
      'saved-no-time',
    ]).toContain(body.article?.id);
  });

  it('returns only visible unread articles for scope=unread and null with 200 when none match', async () => {
    const response = await invokeRandom('?scope=unread&maxMinutes=5');
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      article: { id: string } | null;
      totalMatching: number;
    };
    // saved-short-1 (unread, visible, 3m) and unread-visible-1 (unread, visible, 4m)
    expect(body.totalMatching).toBe(2);
    expect(['saved-short-1', 'unread-visible-1']).toContain(body.article?.id);

    const emptyRes = await invokeRandom('?scope=unread&maxMinutes=1');
    expect(emptyRes.status).toBe(200);
    const emptyBody = (await emptyRes.json()) as {
      article: null;
      totalMatching: number;
    };
    expect(emptyBody).toEqual({ article: null, totalMatching: 0 });
  });

  it('treats copies of one story as a single unread pick', async () => {
    const db = getDb();
    db.prepare(
      `UPDATE articles SET url = 'https://one.example.com/same-story'
       WHERE id IN ('saved-short-1', 'unread-visible-1')`,
    ).run();

    const res = await invokeRandom('?scope=unread&maxMinutes=5');
    expect(await res.json()).toMatchObject({ totalMatching: 1 });

    // Excluding one copy must not hand back its twin
    const excluded = await invokeRandom(
      '?scope=unread&maxMinutes=5&excludeId=saved-short-1',
    );
    expect(await excluded.json()).toEqual({ article: null, totalMatching: 0 });
  });

  it('returns empty 200 safely when maxMinutes is requested and reading_time_minutes column is absent', async () => {
    const db = getDb();
    db.exec('ALTER TABLE articles DROP COLUMN reading_time_minutes');

    const response = await invokeRandom('?scope=saved&maxMinutes=5');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ article: null, totalMatching: 0 });

    // Without maxMinutes, saved scope still works without reading_time_minutes
    const noMaxRes = await invokeRandom('?scope=saved');
    expect(noMaxRes.status).toBe(200);
    const noMaxBody = (await noMaxRes.json()) as {
      article: { id: string; reading_time_minutes: null } | null;
      totalMatching: number;
    };
    expect(noMaxBody.totalMatching).toBe(4);
    expect(noMaxBody.article?.reading_time_minutes).toBeNull();
  });
});
