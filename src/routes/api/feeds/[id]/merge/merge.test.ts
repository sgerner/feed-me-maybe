import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createTestDb,
  insertTestArticle,
  insertTestFeed,
  type TestDbHandle,
} from '#lib/server/db/test-db.ts';
import { mergeFeeds } from '#lib/server/feed-merge.ts';
import { findExistingRedditFeedId } from '#lib/server/feed-management.ts';
import { getOrCreateSavedPagesFeed } from '#lib/server/saved-pages.ts';
import { getServerStateRevision } from '#lib/server/state-revision.ts';
import { POST } from './+server.ts';

describe('POST /api/feeds/[id]/merge and mergeFeeds', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-feed-merge-');
  });

  afterAll(() => {
    testDb.cleanup();
  });

  beforeEach(() => {
    testDb.reset();
  });

  async function callPost(
    sourceFeedId: string,
    body: unknown,
    sessionId: string | null = 'sess-1',
  ) {
    const request = new Request(
      `http://localhost/api/feeds/${sourceFeedId}/merge`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: typeof body === 'string' ? body : JSON.stringify(body),
      },
    );
    return POST({
      params: { id: sourceFeedId },
      locals: { sessionId },
      request,
    } as Parameters<typeof POST>[0]);
  }

  it('rejects unauthenticated, invalid, identical, missing, and saved-pages feed merge requests', async () => {
    const sourceId = insertTestFeed(testDb.db, {
      id: 'feed-src',
      url: 'https://src.example/rss.xml',
      title: 'Source Feed',
    });
    const targetId = insertTestFeed(testDb.db, {
      id: 'feed-dst',
      url: 'https://dst.example/rss.xml',
      title: 'Target Feed',
    });
    const savedPagesFeedId = getOrCreateSavedPagesFeed(testDb.db).id;

    // 401 unauthorized
    const unauthRes = await callPost(
      sourceId,
      { targetFeedId: targetId },
      null,
    );
    expect(unauthRes.status).toBe(401);

    // 400 invalid JSON
    const badJsonRes = await callPost(sourceId, '{not-json');
    expect(badJsonRes.status).toBe(400);

    // 400 missing targetFeedId
    const missingTargetBodyRes = await callPost(sourceId, {});
    expect(missingTargetBodyRes.status).toBe(400);

    // 400 identical feed IDs
    const selfRes = await callPost(sourceId, { targetFeedId: sourceId });
    expect(selfRes.status).toBe(400);

    // 404 missing source feed
    const missingSrcRes = await callPost('does-not-exist', {
      targetFeedId: targetId,
    });
    expect(missingSrcRes.status).toBe(404);

    // 404 missing target feed
    const missingDstRes = await callPost(sourceId, {
      targetFeedId: 'does-not-exist',
    });
    expect(missingDstRes.status).toBe(404);

    // 404 saved-pages feed as source
    const savedSrcRes = await callPost(savedPagesFeedId, {
      targetFeedId: targetId,
    });
    expect(savedSrcRes.status).toBe(404);

    // 404 saved-pages feed as target
    const savedDstRes = await callPost(sourceId, {
      targetFeedId: savedPagesFeedId,
    });
    expect(savedDstRes.status).toBe(404);
  });

  it('transfers non-colliding articles intact, cancels jobs, records redirected_from_url, and bumps server revision', async () => {
    const now = Date.now();
    const sourceId = insertTestFeed(testDb.db, {
      id: 'feed-old',
      url: 'https://old.example/rss.xml',
      title: 'Old Feed',
      now,
    });
    const targetId = insertTestFeed(testDb.db, {
      id: 'feed-new',
      url: 'https://new.example/rss.xml',
      title: 'New Feed',
      now,
    });

    const movedArticleId = insertTestArticle(testDb.db, {
      id: 'art-unique-1',
      feedId: sourceId,
      url: 'https://old.example/posts/unique-1',
      title: 'Unique Old Story',
      read: 1,
      saved: 1,
      now,
    });
    testDb.db
      .prepare('UPDATE articles SET note = ? WHERE id = ?')
      .run('Important reader note', movedArticleId);

    // Add highlight, tag, and interaction on non-colliding article
    testDb.db
      .prepare(
        `INSERT INTO article_highlights (id, article_id, quote_text, created_at, updated_at)
         VALUES ('hl-1', ?, 'Key quote', ?, ?)`,
      )
      .run(movedArticleId, now, now);
    testDb.db
      .prepare(
        `INSERT INTO article_tags (article_id, tag, normalized_tag, created_at)
         VALUES (?, 'Engineering', 'engineering', ?)`,
      )
      .run(movedArticleId, now);
    testDb.db
      .prepare(
        `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata)
         VALUES ('ui-1', ?, 'save', ?, '{}')`,
      )
      .run(movedArticleId, now);

    // Add a queued feed_fetch job for the source feed
    testDb.db
      .prepare(
        `INSERT INTO jobs (id, type, status, payload, created_at)
         VALUES ('job-old-fetch', 'feed_fetch', 'queued', ?, ?)`,
      )
      .run(JSON.stringify({ feedId: sourceId }), now);

    const revBefore = getServerStateRevision(testDb.db);
    const res = await callPost(sourceId, { targetFeedId: targetId });
    expect(res.status).toBe(200);
    const data = (await res.json()) as {
      success: boolean;
      movedArticles: number;
      mergedArticles: number;
      preservedHighlights: number;
      preservedTags: number;
      cancelledJobs: number;
      redirectedFromUrlRecorded: boolean;
      serverRevision: number;
    };

    expect(data.success).toBe(true);
    expect(data.movedArticles).toBe(1);
    expect(data.mergedArticles).toBe(0);
    expect(data.preservedHighlights).toBe(1);
    expect(data.preservedTags).toBe(1);
    expect(data.cancelledJobs).toBe(1);
    expect(data.redirectedFromUrlRecorded).toBe(true);
    expect(data.serverRevision).toBeGreaterThan(revBefore);

    // Source feed deleted
    expect(
      testDb.db.prepare('SELECT id FROM feeds WHERE id = ?').get(sourceId),
    ).toBeUndefined();

    // Target feed records redirected_from_url for OPML deduplication
    const targetRow = testDb.db
      .prepare('SELECT redirected_from_url FROM feeds WHERE id = ?')
      .get(targetId) as { redirected_from_url: string | null };
    expect(targetRow.redirected_from_url).toBe('https://old.example/rss.xml');
    expect(
      findExistingRedditFeedId('https://old.example/rss.xml', testDb.db),
    ).toBe(targetId);

    // Non-colliding article moved with original id and dependent rows intact
    const movedRow = testDb.db
      .prepare(
        'SELECT id, feed_id, saved, read, note FROM articles WHERE id = ?',
      )
      .get(movedArticleId) as {
      id: string;
      feed_id: string;
      saved: number;
      read: number;
      note: string;
    };
    expect(movedRow).toEqual({
      id: movedArticleId,
      feed_id: targetId,
      saved: 1,
      read: 1,
      note: 'Important reader note',
    });

    expect(
      testDb.db
        .prepare(
          'SELECT COUNT(*) AS cnt FROM article_highlights WHERE article_id = ?',
        )
        .get(movedArticleId),
    ).toEqual({ cnt: 1 });
    expect(
      testDb.db
        .prepare(
          'SELECT COUNT(*) AS cnt FROM article_tags WHERE article_id = ?',
        )
        .get(movedArticleId),
    ).toEqual({ cnt: 1 });
    expect(
      testDb.db
        .prepare(
          'SELECT COUNT(*) AS cnt FROM user_interactions WHERE article_id = ?',
        )
        .get(movedArticleId),
    ).toEqual({ cnt: 1 });

    // Zero orphaned jobs for source feed
    expect(testDb.db.prepare('SELECT COUNT(*) AS cnt FROM jobs').get()).toEqual(
      { cnt: 0 },
    );
  });

  it('merges colliding articles by story_key and idx_articles_feed_url_noguid while preserving state and unioning all dependent tables', async () => {
    const now = Date.now();
    const sourceId = insertTestFeed(testDb.db, {
      id: 'feed-src-dup',
      url: 'https://dup-src.example/feed.xml',
      title: 'Duplicate Source',
      now,
    });
    const targetId = insertTestFeed(testDb.db, {
      id: 'feed-dst-dup',
      url: 'https://dup-dst.example/feed.xml',
      title: 'Surviving Target',
      now,
    });
    // Pre-populate target redirected_from_url to verify existing value is not overwritten
    testDb.db
      .prepare('UPDATE feeds SET redirected_from_url = ? WHERE id = ?')
      .run('https://already-recorded.example/feed.xml', targetId);

    // Collision 1: story_key match (same canonical URL, different UTM params)
    const targetArt1 = insertTestArticle(testDb.db, {
      id: 'art-t1',
      feedId: targetId,
      guid: 'guid-t1',
      url: 'https://publisher.example/story-1',
      title: 'Shared Story One',
      read: 0,
      saved: 0,
      publishedAt: now - 5_000,
      fetchedAt: now - 4_000,
      now: now - 4_000,
    });
    testDb.db
      .prepare(`UPDATE articles SET note = ?, note_updated_at = ? WHERE id = ?`)
      .run('Target note', '2026-01-01T00:00:00.000Z', targetArt1);

    const sourceArt1 = insertTestArticle(testDb.db, {
      id: 'art-s1',
      feedId: sourceId,
      guid: 'guid-s1',
      url: 'https://publisher.example/story-1?utm_source=rss',
      title: 'Shared Story One',
      read: 1,
      saved: 1,
      thumbsUp: 1,
      publishedAt: now - 10_000,
      fetchedAt: now - 8_000,
      now: now - 8_000,
    });
    testDb.db
      .prepare(
        `UPDATE articles
         SET note = ?, note_updated_at = ?, boosted = 1, read_at = ?, saved_at = ?
         WHERE id = ?`,
      )
      .run(
        'Source note',
        '2026-01-02T00:00:00.000Z',
        now - 2_000,
        now - 1_000,
        sourceArt1,
      );

    // Collision 2: idx_articles_feed_url_noguid (empty guid, same URL, case/whitespace title)
    const targetArt2 = insertTestArticle(testDb.db, {
      id: 'art-t2',
      feedId: targetId,
      guid: '',
      url: 'https://noguid.example/item',
      title: '  No Guid Item  ',
      read: 1,
      saved: 1,
      now,
    });
    testDb.db
      .prepare('UPDATE articles SET note = ? WHERE id = ?')
      .run('Same note', targetArt2);

    const sourceArt2 = insertTestArticle(testDb.db, {
      id: 'art-s2',
      feedId: sourceId,
      guid: '',
      url: 'https://noguid.example/item',
      title: 'no guid item',
      read: 0,
      saved: 0,
      thumbsDown: 1,
      now,
    });
    testDb.db
      .prepare('UPDATE articles SET note = ? WHERE id = ?')
      .run('Same note', sourceArt2);

    // Dependent rows on Collision 1 (with overlapping keys to test conflict handling)
    testDb.db
      .prepare(
        `INSERT INTO article_highlights (id, article_id, quote_text, created_at, updated_at)
         VALUES ('hl-t1', ?, 'Target quote', ?, ?), ('hl-s1', ?, 'Source quote', ?, ?)`,
      )
      .run(targetArt1, now, now, sourceArt1, now, now);

    testDb.db
      .prepare(
        `INSERT INTO article_tags (article_id, tag, normalized_tag, created_at)
         VALUES (?, 'Shared', 'shared', ?), (?, 'Shared', 'shared', ?), (?, 'SourceOnly', 'sourceonly', ?)`,
      )
      .run(targetArt1, now, sourceArt1, now, sourceArt1, now);

    testDb.db
      .prepare(
        `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata)
         VALUES ('ui-t1', ?, 'read', ?, '{}'), ('ui-s1', ?, 'save', ?, '{}')`,
      )
      .run(targetArt1, now - 3_000, sourceArt1, now - 1_000);

    testDb.db
      .prepare(
        `INSERT INTO article_state_history (id, operation_id, idempotency_key, article_id, action, created_at)
         VALUES ('ash-t1', 'op-1', 'idem-dup', ?, 'read', ?),
                ('ash-s1', 'op-1', 'idem-dup', ?, 'read', ?),
                ('ash-s2', 'op-2', 'idem-unique', ?, 'save', ?)`,
      )
      .run(targetArt1, now, sourceArt1, now, sourceArt1, now);

    testDb.db
      .prepare(
        `INSERT INTO article_revisions (id, article_id, title, summary, content, captured_at)
         VALUES ('rev-s1', ?, 'Rev 1', 'Sum', 'Body', ?)`,
      )
      .run(sourceArt1, now);

    testDb.db
      .prepare(
        `INSERT INTO article_translations (id, article_id, target_lang, content_hash, translated_title, translated_html, created_at, updated_at)
         VALUES ('tr-t1', ?, 'es', 'hash-dup', 'Titulo', '<p>Hola</p>', ?, ?),
                ('tr-s1', ?, 'es', 'hash-dup', 'Titulo 2', '<p>Hola 2</p>', ?, ?),
                ('tr-s2', ?, 'fr', 'hash-fr', 'Titre', '<p>Bonjour</p>', ?, ?)`,
      )
      .run(targetArt1, now, now, sourceArt1, now, now, sourceArt1, now, now);

    // Target has pending AI metadata, source has completed -> source should win
    testDb.db
      .prepare(
        `INSERT INTO article_ai_metadata (id, article_id, summary, analysis_status, created_at)
         VALUES ('ai-t1', ?, '', 'pending', ?),
                ('ai-s1', ?, 'Completed AI summary', 'completed', ?)`,
      )
      .run(targetArt1, now, sourceArt1, now);

    const res = await callPost(sourceId, { targetFeedId: targetId });
    expect(res.status).toBe(200);
    const data = (await res.json()) as {
      movedArticles: number;
      mergedArticles: number;
      preservedHighlights: number;
      preservedTags: number;
      redirectedFromUrlRecorded: boolean;
    };

    expect(data.movedArticles).toBe(0);
    expect(data.mergedArticles).toBe(2);
    expect(data.preservedHighlights).toBe(1);
    expect(data.preservedTags).toBe(1);
    expect(data.redirectedFromUrlRecorded).toBe(false);

    // Existing redirected_from_url was not overwritten
    const targetFeedRow = testDb.db
      .prepare('SELECT redirected_from_url FROM feeds WHERE id = ?')
      .get(targetId) as { redirected_from_url: string | null };
    expect(targetFeedRow.redirected_from_url).toBe(
      'https://already-recorded.example/feed.xml',
    );

    // Collision 1 state merged properly
    const merged1 = testDb.db
      .prepare(
        `SELECT read, saved, thumbs_up, boosted, note, published_at, fetched_at, revision_count
         FROM articles WHERE id = ?`,
      )
      .get(targetArt1) as {
      read: number;
      saved: number;
      thumbs_up: number;
      boosted: number;
      note: string;
      published_at: number;
      fetched_at: number;
      revision_count: number;
    };
    expect(merged1).toEqual({
      read: 1,
      saved: 1,
      thumbs_up: 1,
      boosted: 1,
      note: 'Target note\n\nSource note',
      published_at: now - 10_000,
      fetched_at: now - 8_000,
      revision_count: 1,
    });

    // Collision 2: identical notes were not duplicated, thumbs_down & saved both preserved
    const merged2 = testDb.db
      .prepare(
        `SELECT read, saved, thumbs_down, rejected, note FROM articles WHERE id = ?`,
      )
      .get(targetArt2) as {
      read: number;
      saved: number;
      thumbs_down: number;
      rejected: number;
      note: string;
    };
    expect(merged2).toEqual({
      read: 1,
      saved: 1,
      thumbs_down: 1,
      rejected: 1,
      note: 'Same note',
    });

    // Dependent rows verified on targetArt1
    expect(
      testDb.db
        .prepare(
          'SELECT COUNT(*) AS cnt FROM article_highlights WHERE article_id = ?',
        )
        .get(targetArt1),
    ).toEqual({ cnt: 2 });
    const tags = (
      testDb.db
        .prepare(
          'SELECT normalized_tag FROM article_tags WHERE article_id = ? ORDER BY normalized_tag ASC',
        )
        .all(targetArt1) as Array<{ normalized_tag: string }>
    ).map((r) => r.normalized_tag);
    expect(tags).toEqual(['shared', 'sourceonly']);

    expect(
      testDb.db
        .prepare(
          'SELECT COUNT(*) AS cnt FROM user_interactions WHERE article_id = ?',
        )
        .get(targetArt1),
    ).toEqual({ cnt: 2 });

    expect(
      testDb.db
        .prepare(
          'SELECT COUNT(*) AS cnt FROM article_state_history WHERE article_id = ?',
        )
        .get(targetArt1),
    ).toEqual({ cnt: 2 });

    expect(
      testDb.db
        .prepare(
          'SELECT COUNT(*) AS cnt FROM article_revisions WHERE article_id = ?',
        )
        .get(targetArt1),
    ).toEqual({ cnt: 1 });

    const langs = (
      testDb.db
        .prepare(
          'SELECT target_lang FROM article_translations WHERE article_id = ? ORDER BY target_lang ASC',
        )
        .all(targetArt1) as Array<{ target_lang: string }>
    ).map((r) => r.target_lang);
    expect(langs).toEqual(['es', 'fr']);

    const aiRow = testDb.db
      .prepare(
        'SELECT summary, analysis_status FROM article_ai_metadata WHERE article_id = ?',
      )
      .get(targetArt1) as { summary: string; analysis_status: string };
    expect(aiRow).toEqual({
      summary: 'Completed AI summary',
      analysis_status: 'completed',
    });
  });

  it('rolls back the entire transaction if any step fails', () => {
    const sourceId = insertTestFeed(testDb.db, {
      id: 'feed-rb-src',
      url: 'https://rb-src.example/rss.xml',
      title: 'Rollback Source',
    });
    const targetId = insertTestFeed(testDb.db, {
      id: 'feed-rb-dst',
      url: 'https://rb-dst.example/rss.xml',
      title: 'Rollback Target',
    });
    const artId = insertTestArticle(testDb.db, {
      id: 'art-rb-1',
      feedId: sourceId,
      url: 'https://rb-src.example/story-1',
      title: 'Rollback Story',
    });

    // Install a temporary trigger that aborts when deleting the source feed
    testDb.db.exec(`
      CREATE TRIGGER test_abort_feed_delete
      BEFORE DELETE ON feeds
      WHEN OLD.id = 'feed-rb-src'
      BEGIN
        SELECT RAISE(ABORT, 'simulated merge failure');
      END;
    `);

    try {
      expect(() => mergeFeeds(sourceId, targetId, testDb.db)).toThrow(
        /simulated merge failure/,
      );
    } finally {
      testDb.db.exec('DROP TRIGGER IF EXISTS test_abort_feed_delete');
    }

    // Both feeds and the article must remain completely unchanged
    expect(
      testDb.db.prepare('SELECT id FROM feeds WHERE id = ?').get(sourceId),
    ).toBeDefined();
    expect(
      testDb.db.prepare('SELECT feed_id FROM articles WHERE id = ?').get(artId),
    ).toEqual({ feed_id: sourceId });
    expect(
      testDb.db
        .prepare('SELECT redirected_from_url FROM feeds WHERE id = ?')
        .get(targetId),
    ).toEqual({ redirected_from_url: null });
  });

  it('keeps source-only enclosure metadata together and unions categories across collisions', () => {
    const sourceId = insertTestFeed(testDb.db, {
      id: 'feed-media-src',
      url: 'https://media-src.example/rss.xml',
      title: 'Media Source',
    });
    const targetId = insertTestFeed(testDb.db, {
      id: 'feed-media-dst',
      url: 'https://media-dst.example/rss.xml',
      title: 'Media Target',
    });
    const url = 'https://publisher.example/shared-episode';
    const title = 'Shared Episode';

    const targetArticleId = insertTestArticle(testDb.db, {
      id: 'art-media-target',
      feedId: targetId,
      url,
      title,
      categories: JSON.stringify(['target', 'shared']),
    });
    insertTestArticle(testDb.db, {
      id: 'art-media-source',
      feedId: sourceId,
      guid: 'source-media-guid',
      url,
      title,
      categories: JSON.stringify(['source', 'shared']),
      enclosureUrl: 'https://cdn.example/episode.mp3',
      enclosureType: 'audio/mpeg',
      enclosureKind: 'audio',
      enclosureLength: 12_345_678,
      enclosureDurationSeconds: 1_234,
      enclosureChaptersUrl: 'https://cdn.example/episode-chapters.json',
      enclosureChaptersType: 'application/json+chapters',
    });
    insertTestArticle(testDb.db, {
      id: 'art-metadata-only-source',
      feedId: sourceId,
      guid: 'source-metadata-guid',
      url,
      title,
      categories: JSON.stringify(['another-source', 'shared']),
      enclosureType: 'video/mp4',
      enclosureKind: 'video',
      enclosureLength: 99,
    });

    const result = mergeFeeds(sourceId, targetId, testDb.db);

    expect(result.mergedArticles).toBe(2);
    const merged = testDb.db
      .prepare(
        `SELECT categories, enclosure_url, enclosure_type, enclosure_kind,
                enclosure_length, enclosure_duration_seconds,
                enclosure_chapters_url, enclosure_chapters_type
         FROM articles WHERE id = ?`,
      )
      .get(targetArticleId) as {
      categories: string;
      enclosure_url: string | null;
      enclosure_type: string | null;
      enclosure_kind: string | null;
      enclosure_length: number | null;
      enclosure_duration_seconds: number | null;
      enclosure_chapters_url: string | null;
      enclosure_chapters_type: string | null;
    };

    expect(new Set(JSON.parse(merged.categories) as string[])).toEqual(
      new Set(['target', 'shared', 'source', 'another-source']),
    );
    expect(merged).toMatchObject({
      enclosure_url: 'https://cdn.example/episode.mp3',
      enclosure_type: 'audio/mpeg',
      enclosure_kind: 'audio',
      enclosure_length: 12_345_678,
      enclosure_duration_seconds: 1_234,
      enclosure_chapters_url: 'https://cdn.example/episode-chapters.json',
      enclosure_chapters_type: 'application/json+chapters',
    });
  });
});
