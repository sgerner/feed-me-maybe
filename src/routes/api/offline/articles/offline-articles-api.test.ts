import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestDb, type TestDbHandle } from '#lib/server/db/test-db.ts';
import type { OfflineArticle } from '#lib/offline/types.ts';

describe('GET /api/offline/articles', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-offline-articles-');
  });

  afterAll(() => {
    testDb.cleanup();
  });

  beforeEach(() => {
    testDb.reset();
    const now = Date.now();
    testDb.db
      .prepare(
        'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run('feed-1', 'https://example.com/rss', 'Science Daily', 1, now, now);
    testDb.db
      .prepare(
        'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(
        'feed-paused',
        'https://example.com/paused',
        'Paused Feed',
        0,
        now,
        now,
      );
  });

  it('requires authentication', async () => {
    const { GET } = await import('./+server');
    await expect(
      GET({ locals: { sessionId: null } } as never),
    ).rejects.toMatchObject({ status: 401 });
  });

  it('hydrates a bounded 100-item recovery slice with hide_reason and includes hide_reason on hidden/rejected saved items', async () => {
    const { GET } = await import('./+server');
    const db = testDb.db;
    const now = 1_700_000_000_000;

    const insertArticle = db.prepare(
      `INSERT INTO articles (
        id, feed_id, url, title, summary, content, read, saved, saved_at,
        hidden, hidden_at, rejected, thumbs_down, rejected_at, cleared_at,
        fetched_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const insertInteraction = db.prepare(
      'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
    );

    // 1 visible unread item
    insertArticle.run(
      'unread-1',
      'feed-1',
      'https://example.com/u1',
      'Unread 1',
      'Unread summary',
      '<p>Unread body</p>',
      0,
      0,
      null,
      0,
      null,
      0,
      0,
      null,
      null,
      now,
      now,
      now,
    );

    // Saved items: 1 visible, 1 auto-hidden, 1 rejected without thumbs_down
    insertArticle.run(
      'saved-visible',
      'feed-1',
      'https://example.com/sv',
      'Saved Visible',
      'Summary',
      '<p>Body</p>',
      0,
      1,
      now - 10,
      0,
      null,
      0,
      0,
      null,
      null,
      now - 10,
      now,
      now,
    );
    insertArticle.run(
      'saved-auto-hidden',
      'feed-1',
      'https://example.com/sah',
      'Saved Auto Hidden',
      'Summary',
      '<p>Body</p>',
      0,
      1,
      now - 20,
      1,
      now - 20,
      0,
      0,
      null,
      null,
      now - 20,
      now,
      now,
    );
    insertInteraction.run(
      'ui-sah',
      'saved-auto-hidden',
      'hide',
      now - 20,
      '{"auto":true,"reason":"preference_model"}',
    );

    insertArticle.run(
      'saved-rejected',
      'feed-1',
      'https://example.com/sr',
      'Saved Rejected',
      'Summary',
      '<p>Body</p>',
      0,
      1,
      now - 30,
      0,
      null,
      1,
      0,
      now - 30,
      null,
      now - 30,
      now,
      now,
    );

    // Cleared hidden item should be excluded from recoveryArticles
    insertArticle.run(
      'cleared-hidden',
      'feed-1',
      'https://example.com/ch',
      'Cleared Hidden',
      'Summary',
      '<p>Body</p>',
      0,
      0,
      null,
      1,
      now,
      0,
      0,
      null,
      now,
      now,
      now,
      now,
    );

    // 105 non-saved recovery items across all 4 hide reasons (including paused feed)
    db.transaction(() => {
      for (let i = 0; i < 105; i += 1) {
        const id = `rec-${i.toString().padStart(3, '0')}`;
        const ts = now - (i + 1) * 1000;
        const bucket = i % 4;
        const feedId = i % 5 === 0 ? 'feed-paused' : 'feed-1';
        const isRejected = bucket === 2 ? 1 : 0;
        const isThumbsDown = bucket === 2 && i % 8 === 2 ? 1 : 0;
        insertArticle.run(
          id,
          feedId,
          `https://example.com/${id}`,
          `Recovery ${i}`,
          `Cached summary ${i}`,
          `<p>Cached content ${i}</p>`,
          bucket === 3 ? 1 : 0,
          0,
          null,
          bucket === 2 && !isThumbsDown ? 0 : 1,
          bucket === 2 && !isThumbsDown ? null : ts,
          isRejected,
          isThumbsDown,
          isRejected ? ts : null,
          null,
          ts,
          now,
          now,
        );
        if (bucket === 0) {
          insertInteraction.run(
            `ui-${id}`,
            id,
            'hide',
            ts,
            '{"auto":true,"reason":"preference_model"}',
          );
        } else if (bucket === 1) {
          insertInteraction.run(`ui-${id}`, id, 'hide', ts, '{}');
        } else if (bucket === 3) {
          insertInteraction.run(
            `ui-${id}`,
            id,
            'hide',
            ts,
            '{"auto":true,"reason":"hide_on_open"}',
          );
        }
      }
    })();

    const res = await GET({ locals: { sessionId: 'sess-1' } } as never);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toContain('no-store');

    const payload = (await res.json()) as {
      articles: OfflineArticle[];
      savedArticles: OfflineArticle[];
      recoveryArticles: OfflineArticle[];
    };

    expect(payload.articles.map((a) => a.id)).toEqual(['unread-1']);
    expect(payload.recoveryArticles).toHaveLength(100);
    expect(payload.recoveryArticles.map((a) => a.id)).not.toContain(
      'cleared-hidden',
    );
    expect(payload.recoveryArticles[0]).toMatchObject({
      id: 'rec-000',
      hide_reason: 'preference_model',
      summary: 'Cached summary 0',
      content: '<p>Cached content 0</p>',
      state_changed_at: now - 1000,
    });
    expect(payload.recoveryArticles[1]).toMatchObject({
      id: 'rec-001',
      hide_reason: 'manual_hide',
    });
    expect(payload.recoveryArticles[2]).toMatchObject({
      id: 'rec-002',
      rejected: 1,
      hide_reason: 'rejected',
    });
    expect(payload.recoveryArticles[3]).toMatchObject({
      id: 'rec-003',
      hide_reason: 'hide_on_open',
    });
    // Oldest 5 beyond 100 limit are excluded
    expect(payload.recoveryArticles.some((a) => a.id === 'rec-100')).toBe(
      false,
    );

    const savedById = new Map(payload.savedArticles.map((a) => [a.id, a]));
    expect(savedById.get('saved-visible')).toMatchObject({
      rejected: 0,
      hide_reason: null,
      state_changed_at: null,
    });
    expect(savedById.get('saved-auto-hidden')).toMatchObject({
      hidden: 1,
      rejected: 0,
      hide_reason: 'preference_model',
      state_changed_at: now - 20,
    });
    expect(savedById.get('saved-rejected')).toMatchObject({
      rejected: 1,
      hide_reason: 'rejected',
      state_changed_at: now - 30,
    });
  });
});
