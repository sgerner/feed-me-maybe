import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestDb, type TestDbHandle } from '#lib/server/db/test-db.ts';
import type { OfflineArticle } from '#lib/offline/types.ts';

describe('GET /api/offline/articles', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-offline-articles-api-');
  });

  beforeEach(() => {
    testDb.reset();
  });

  afterAll(() => {
    testDb.cleanup();
  });

  it('rejects unauthenticated requests with 401', async () => {
    const { GET } = await import('./+server');
    await expect(GET({ locals: {} } as never)).rejects.toMatchObject({
      status: 401,
    });
  });

  it('hydrates a bounded 100-item recovery slice with full hide_reason and rejected fidelity across recoveryArticles and savedArticles', async () => {
    const { GET } = await import('./+server');
    const db = testDb.db;
    const now = Date.now();

    const insertFeed = db.prepare(
      `INSERT INTO feeds (id, url, title, site_url, category, open_mode, enabled, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'reader', ?, ?, ?)`,
    );
    insertFeed.run(
      'feed-active',
      'https://active.example/rss.xml',
      'Active Systems',
      'https://active.example',
      'Systems',
      1,
      now,
      now,
    );
    insertFeed.run(
      'feed-paused',
      'https://paused.example/rss.xml',
      'Paused Digest',
      'https://paused.example',
      'Digest',
      0,
      now,
      now,
    );

    const insertArticle = db.prepare(
      `INSERT INTO articles
        (id, feed_id, url, title, categories, published_at, fetched_at,
         read, saved, saved_at, hidden, hidden_at,
         rejected, thumbs_down, rejected_at, cleared_at,
         created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const insertInteraction = db.prepare(
      `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata)
       VALUES (?, ?, ?, ?, ?)`,
    );

    // Saved items: visible, preference_model hidden, legacy thumbs_down=1/rejected=0, standalone rejected=1/thumbs_down=0, and hide_on_open
    insertArticle.run(
      'saved-visible',
      'feed-active',
      'https://active.example/saved-visible',
      'Saved Visible Story',
      '["Systems"]',
      now - 500,
      now - 500,
      0,
      1,
      now - 100,
      0,
      null,
      0,
      0,
      null,
      null,
      now,
      now,
    );
    insertArticle.run(
      'saved-pref-hidden',
      'feed-active',
      'https://active.example/saved-pref',
      'Saved Auto-Hidden Story',
      '["Systems"]',
      now - 600,
      now - 600,
      0,
      1,
      now - 200,
      1,
      now - 250,
      0,
      0,
      null,
      null,
      now,
      now,
    );
    insertInteraction.run(
      'int-saved-pref',
      'saved-pref-hidden',
      'hide',
      now - 250,
      '{"auto":true,"reason":"preference_model"}',
    );

    insertArticle.run(
      'saved-legacy-thumbs-down',
      'feed-active',
      'https://active.example/saved-legacy-td',
      'Saved Legacy Thumbs Down',
      '["Systems"]',
      now - 700,
      now - 700,
      1,
      1,
      now - 300,
      1,
      now - 350,
      0,
      1,
      now - 350,
      null,
      now,
      now,
    );

    insertArticle.run(
      'saved-standalone-rejected',
      'feed-paused',
      'https://paused.example/saved-rejected',
      'Saved Standalone Rejected',
      '["Digest"]',
      now - 800,
      now - 800,
      0,
      1,
      now - 400,
      0,
      null,
      1,
      0,
      now - 450,
      null,
      now,
      now,
    );

    // Cleared hidden item must be excluded from recoveryArticles
    insertArticle.run(
      'cleared-hidden',
      'feed-active',
      'https://active.example/cleared-hidden',
      'Cleared Hidden Story',
      '["Systems"]',
      now - 900,
      now - 900,
      0,
      0,
      null,
      1,
      now - 10,
      0,
      0,
      null,
      now - 5,
      now,
      now,
    );

    // Seed 60 newer hide_on_open items + 80 older actionable items (total 140 non-saved recovery items)
    // Actionable items must take priority in the 100-item bounded slice so hide_on_open reads do not crowd them out.
    db.transaction(() => {
      for (let i = 0; i < 60; i += 1) {
        const id = `open-${String(i).padStart(2, '0')}`;
        const ts = now - 1_000 - i * 10;
        insertArticle.run(
          id,
          'feed-active',
          `https://active.example/${id}`,
          `Opened Story ${i}`,
          '["Systems"]',
          ts,
          ts,
          1,
          0,
          null,
          1,
          ts,
          0,
          0,
          null,
          null,
          now,
          now,
        );
        insertInteraction.run(
          `int-${id}`,
          id,
          'hide',
          ts,
          '{"auto":true,"reason":"hide_on_open"}',
        );
      }

      for (let i = 0; i < 80; i += 1) {
        const id = `act-${String(i).padStart(2, '0')}`;
        const ts = now - 10_000 - i * 10;
        const feedId = i % 2 === 0 ? 'feed-active' : 'feed-paused';
        if (i % 4 === 0) {
          // preference_model
          insertArticle.run(
            id,
            feedId,
            `https://active.example/${id}`,
            `Auto Hidden ${i}`,
            '["Systems"]',
            ts,
            ts,
            0,
            0,
            null,
            1,
            ts,
            0,
            0,
            null,
            null,
            now,
            now,
          );
          insertInteraction.run(
            `int-${id}`,
            id,
            'hide',
            ts,
            '{"auto":true,"reason":"preference_model"}',
          );
        } else if (i % 4 === 1) {
          // manual_hide
          insertArticle.run(
            id,
            feedId,
            `https://active.example/${id}`,
            `Manual Hidden ${i}`,
            '["Systems"]',
            ts,
            ts,
            0,
            0,
            null,
            1,
            ts,
            0,
            0,
            null,
            null,
            now,
            now,
          );
          insertInteraction.run(`int-${id}`, id, 'hide', ts, '{}');
        } else if (i % 4 === 2) {
          // standalone rejected = 1, thumbs_down = 0
          insertArticle.run(
            id,
            feedId,
            `https://active.example/${id}`,
            `Standalone Rejected ${i}`,
            '["Systems"]',
            ts,
            ts,
            0,
            0,
            null,
            0,
            null,
            1,
            0,
            ts,
            null,
            now,
            now,
          );
        } else {
          // legacy thumbs_down = 1, rejected = 0
          insertArticle.run(
            id,
            feedId,
            `https://active.example/${id}`,
            `Legacy Thumbs Down ${i}`,
            '["Systems"]',
            ts,
            ts,
            0,
            0,
            null,
            1,
            ts,
            0,
            1,
            ts,
            null,
            now,
            now,
          );
        }
      }
    })();

    const response = await GET({ locals: { sessionId: 'sess-1' } } as never);
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe(
      'private, no-store, max-age=0',
    );

    const payload = (await response.json()) as {
      articles: OfflineArticle[];
      savedArticles: OfflineArticle[];
      recoveryArticles: OfflineArticle[];
    };

    // Bounded at 100 items: all 80 actionable items + 20 newest hide_on_open items, excluding cleared and saved items
    expect(payload.recoveryArticles).toHaveLength(100);
    expect(
      payload.recoveryArticles.some((item) => item.id === 'cleared-hidden'),
    ).toBe(false);
    expect(payload.recoveryArticles.some((item) => Boolean(item.saved))).toBe(
      false,
    );

    const byReason = payload.recoveryArticles.reduce<Record<string, number>>(
      (acc, item) => {
        const key = String(item.hide_reason);
        acc[key] = (acc[key] || 0) + 1;
        return acc;
      },
      {},
    );
    expect(byReason).toEqual({
      preference_model: 20,
      manual_hide: 20,
      rejected: 40,
      hide_on_open: 20,
    });

    // Both standalone rejected=1/thumbs_down=0 and legacy thumbs_down=1/rejected=0 normalize rejected=1 and hide_reason='rejected'
    const standaloneRec = payload.recoveryArticles.find(
      (item) => item.id === 'act-02',
    );
    expect(standaloneRec).toMatchObject({
      rejected: 1,
      thumbs_down: 0,
      hide_reason: 'rejected',
      state_changed_at: now - 10_020,
    });
    const legacyRec = payload.recoveryArticles.find(
      (item) => item.id === 'act-03',
    );
    expect(legacyRec).toMatchObject({
      rejected: 1,
      thumbs_down: 1,
      hide_reason: 'rejected',
      state_changed_at: now - 10_030,
    });

    // Saved articles preserve exact hide_reason + state_changed_at when hidden/rejected and null when visible
    expect(
      payload.savedArticles.find((item) => item.id === 'saved-visible'),
    ).toMatchObject({
      rejected: 0,
      hide_reason: null,
      state_changed_at: null,
    });
    expect(
      payload.savedArticles.find((item) => item.id === 'saved-pref-hidden'),
    ).toMatchObject({
      rejected: 0,
      hide_reason: 'preference_model',
      state_changed_at: now - 250,
    });
    expect(
      payload.savedArticles.find(
        (item) => item.id === 'saved-legacy-thumbs-down',
      ),
    ).toMatchObject({
      rejected: 1,
      thumbs_down: 1,
      hide_reason: 'rejected',
      state_changed_at: now - 350,
    });
    expect(
      payload.savedArticles.find(
        (item) => item.id === 'saved-standalone-rejected',
      ),
    ).toMatchObject({
      rejected: 1,
      thumbs_down: 0,
      hide_reason: 'rejected',
      state_changed_at: now - 450,
      feed_enabled: 0,
      feed_category: 'Digest',
    });
  });
});
