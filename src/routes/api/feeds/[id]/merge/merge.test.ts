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

    // Target has pending AI metadata, source has fresh ready -> source should win
    testDb.db
      .prepare(
        `INSERT INTO article_ai_metadata (id, article_id, summary, analysis_status, processed_at, created_at)
         VALUES ('ai-t1', ?, '', 'pending', NULL, ?),
                ('ai-s1', ?, 'Ready AI summary', 'ready', ?, ?)`,
      )
      .run(targetArt1, now, sourceArt1, now, now);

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
        'SELECT summary, analysis_status, processed_at FROM article_ai_metadata WHERE article_id = ?',
      )
      .get(targetArt1) as {
      summary: string;
      analysis_status: string;
      processed_at: number | null;
    };
    expect(aiRow).toEqual({
      summary: 'Ready AI summary',
      analysis_status: 'ready',
      processed_at: now,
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

  it('ranks fresh ready AI metadata above stale ready, pending, failed, and skipped, and cancels redundant queued target AI jobs without touching processing jobs', () => {
    const now = Date.now();
    const sourceId = insertTestFeed(testDb.db, {
      id: 'feed-ai-src',
      url: 'https://ai-src.example/rss.xml',
      title: 'AI Source',
      now,
    });
    const targetId = insertTestFeed(testDb.db, {
      id: 'feed-ai-dst',
      url: 'https://ai-dst.example/rss.xml',
      title: 'AI Target',
      now,
    });

    const cases = [
      {
        key: 'pending',
        targetStatus: 'pending',
        targetProcessedAt: null,
        sourceStatus: 'ready',
        sourceProcessedAt: now - 1_000,
        expectedSummary: 'source-pending',
        expectedStatus: 'ready',
        expectedProcessedAt: now - 1_000,
      },
      {
        key: 'failed',
        targetStatus: 'failed',
        targetProcessedAt: null,
        sourceStatus: 'ready',
        sourceProcessedAt: now - 1_000,
        expectedSummary: 'source-failed',
        expectedStatus: 'ready',
        expectedProcessedAt: now - 1_000,
      },
      {
        key: 'skipped',
        targetStatus: 'skipped',
        targetProcessedAt: now - 5_000,
        sourceStatus: 'ready',
        sourceProcessedAt: now - 1_000,
        expectedSummary: 'source-skipped',
        expectedStatus: 'ready',
        expectedProcessedAt: now - 1_000,
      },
      {
        key: 'stale-ready',
        targetStatus: 'ready',
        targetProcessedAt: null,
        sourceStatus: 'ready',
        sourceProcessedAt: now - 1_000,
        expectedSummary: 'source-stale-ready',
        expectedStatus: 'ready',
        expectedProcessedAt: now - 1_000,
      },
      {
        key: 'both-fresh-ready',
        targetStatus: 'ready',
        targetProcessedAt: now - 2_000,
        sourceStatus: 'ready',
        sourceProcessedAt: now - 1_000,
        expectedSummary: 'target-both-fresh-ready',
        expectedStatus: 'ready',
        expectedProcessedAt: now - 2_000,
      },
      {
        key: 'stale-beats-failed',
        targetStatus: 'failed',
        targetProcessedAt: null,
        sourceStatus: 'ready',
        sourceProcessedAt: null,
        expectedSummary: 'source-stale-beats-failed',
        expectedStatus: 'ready',
        expectedProcessedAt: null,
      },
    ] as const;

    const targetIds: Record<string, string> = {};

    for (const c of cases) {
      const url = `https://publisher.example/ai-${c.key}`;
      const title = `AI Story ${c.key}`;
      const targetArtId = insertTestArticle(testDb.db, {
        id: `art-ai-t-${c.key}`,
        feedId: targetId,
        guid: `guid-t-${c.key}`,
        url,
        title,
        now,
      });
      const sourceArtId = insertTestArticle(testDb.db, {
        id: `art-ai-s-${c.key}`,
        feedId: sourceId,
        guid: `guid-s-${c.key}`,
        url,
        title,
        now,
      });
      targetIds[c.key] = targetArtId;

      testDb.db
        .prepare(
          `INSERT INTO article_ai_metadata (id, article_id, summary, analysis_status, processed_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?),
                  (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          `meta-t-${c.key}`,
          targetArtId,
          `target-${c.key}`,
          c.targetStatus,
          c.targetProcessedAt,
          now,
          `meta-s-${c.key}`,
          sourceArtId,
          `source-${c.key}`,
          c.sourceStatus,
          c.sourceProcessedAt,
          now,
        );
    }

    // Target has no AI metadata, source has fresh ready + target has queued ai_process job
    const targetNoMetaId = insertTestArticle(testDb.db, {
      id: 'art-ai-t-none',
      feedId: targetId,
      guid: 'guid-t-none',
      url: 'https://publisher.example/ai-none',
      title: 'AI Story none',
      now,
    });
    const sourceNoMetaId = insertTestArticle(testDb.db, {
      id: 'art-ai-s-none',
      feedId: sourceId,
      guid: 'guid-s-none',
      url: 'https://publisher.example/ai-none',
      title: 'AI Story none',
      now,
    });
    testDb.db
      .prepare(
        `INSERT INTO article_ai_metadata (id, article_id, summary, analysis_status, processed_at, created_at)
         VALUES ('meta-s-none', ?, 'source-none', 'ready', ?, ?)`,
      )
      .run(sourceNoMetaId, now - 500, now);

    // Seed target queued & processing ai_process jobs
    testDb.db
      .prepare(
        `INSERT INTO jobs (id, type, status, payload, created_at)
         VALUES ('job-t-pending-queued', 'ai_process', 'queued', ?, ?),
                ('job-t-pending-processing', 'ai_process', 'processing', ?, ?),
                ('job-t-none-queued', 'ai_process', 'queued', ?, ?),
                ('job-t-stale-queued', 'ai_process', 'queued', ?, ?)`,
      )
      .run(
        JSON.stringify({ feedId: targetId, articleId: targetIds.pending }),
        now,
        JSON.stringify({ feedId: targetId, articleId: targetIds.pending }),
        now,
        JSON.stringify({ feedId: targetId, articleId: targetNoMetaId }),
        now,
        JSON.stringify({
          feedId: targetId,
          articleId: targetIds['stale-beats-failed'],
        }),
        now,
      );

    const result = mergeFeeds(sourceId, targetId, testDb.db, now);

    // 2 redundant queued ai_process jobs cancelled (pending + none); stale-beats-failed keeps its queued job; processing job untouched
    expect(result.cancelledJobs).toBe(2);

    for (const c of cases) {
      const row = testDb.db
        .prepare(
          'SELECT summary, analysis_status, processed_at FROM article_ai_metadata WHERE article_id = ?',
        )
        .get(targetIds[c.key]) as {
        summary: string;
        analysis_status: string;
        processed_at: number | null;
      };
      expect(row).toEqual({
        summary: c.expectedSummary,
        analysis_status: c.expectedStatus,
        processed_at: c.expectedProcessedAt,
      });
    }

    const adoptedNoMeta = testDb.db
      .prepare(
        'SELECT summary, analysis_status, processed_at FROM article_ai_metadata WHERE article_id = ?',
      )
      .get(targetNoMetaId) as {
      summary: string;
      analysis_status: string;
      processed_at: number | null;
    };
    expect(adoptedNoMeta).toEqual({
      summary: 'source-none',
      analysis_status: 'ready',
      processed_at: now - 500,
    });

    const remainingJobIds = (
      testDb.db.prepare('SELECT id FROM jobs ORDER BY id ASC').all() as Array<{
        id: string;
      }>
    ).map((r) => r.id);
    expect(remainingJobIds).toEqual([
      'job-t-pending-processing',
      'job-t-stale-queued',
    ]);
  });

  it('preserves moved-article jobs with rewritten feedId while deleting source feed_fetch and colliding source-article jobs', () => {
    const now = Date.now();
    const sourceId = insertTestFeed(testDb.db, {
      id: 'feed-jobs-src',
      url: 'https://jobs-src.example/rss.xml',
      title: 'Jobs Source',
      now,
    });
    const targetId = insertTestFeed(testDb.db, {
      id: 'feed-jobs-dst',
      url: 'https://jobs-dst.example/rss.xml',
      title: 'Jobs Target',
      now,
    });

    const movedArticleId = insertTestArticle(testDb.db, {
      id: 'art-jobs-moved',
      feedId: sourceId,
      guid: 'guid-moved',
      url: 'https://jobs-src.example/moved',
      title: 'Moved Story',
      now,
    });

    // Colliding pair
    insertTestArticle(testDb.db, {
      id: 'art-jobs-target-dup',
      feedId: targetId,
      guid: 'guid-t-dup',
      url: 'https://publisher.example/dup-job-story',
      title: 'Dup Job Story',
      now,
    });
    const collidingSourceId = insertTestArticle(testDb.db, {
      id: 'art-jobs-source-dup',
      feedId: sourceId,
      guid: 'guid-s-dup',
      url: 'https://publisher.example/dup-job-story',
      title: 'Dup Job Story',
      now,
    });

    testDb.db
      .prepare(
        `INSERT INTO jobs (id, type, status, payload, created_at)
         VALUES ('job-moved-crawl-queued', 'article_crawl', 'queued', ?, ?),
                ('job-moved-ai-queued', 'ai_process', 'queued', ?, ?),
                ('job-moved-ai-completed', 'ai_process', 'completed', ?, ?),
                ('job-src-fetch', 'feed_fetch', 'queued', ?, ?),
                ('job-colliding-crawl', 'article_crawl', 'queued', ?, ?),
                ('job-colliding-ai', 'ai_process', 'completed', ?, ?)`,
      )
      .run(
        JSON.stringify({ feedId: sourceId, articleId: movedArticleId }),
        now,
        JSON.stringify({ feedId: sourceId, articleId: movedArticleId }),
        now,
        JSON.stringify({ feedId: sourceId, articleId: movedArticleId }),
        now,
        JSON.stringify({ feedId: sourceId }),
        now,
        JSON.stringify({ feedId: sourceId, articleId: collidingSourceId }),
        now,
        JSON.stringify({ feedId: sourceId, articleId: collidingSourceId }),
        now,
      );

    const result = mergeFeeds(sourceId, targetId, testDb.db, now);

    expect(result.movedArticles).toBe(1);
    expect(result.mergedArticles).toBe(1);
    // Source feed_fetch + 2 colliding source-article jobs deleted
    expect(result.cancelledJobs).toBe(3);

    const survivingJobs = testDb.db
      .prepare('SELECT id, type, status, payload FROM jobs ORDER BY id ASC')
      .all() as Array<{
      id: string;
      type: string;
      status: string;
      payload: string;
    }>;
    expect(survivingJobs.map((j) => j.id)).toEqual([
      'job-moved-ai-completed',
      'job-moved-ai-queued',
      'job-moved-crawl-queued',
    ]);
    for (const job of survivingJobs) {
      expect(JSON.parse(job.payload)).toEqual({
        feedId: targetId,
        articleId: movedArticleId,
      });
    }
  });

  it('settles ineligible pending AI metadata to skipped and cancels queued AI jobs while preserving active processing jobs', () => {
    const now = Date.now();
    const sourceId = insertTestFeed(testDb.db, {
      id: 'feed-settle-src',
      url: 'https://settle-src.example/rss.xml',
      title: 'Settle Source',
      enabled: 1,
      now,
    });
    const targetId = insertTestFeed(testDb.db, {
      id: 'feed-settle-dst',
      url: 'https://settle-dst.example/rss.xml',
      title: 'Settle Target (Disabled)',
      enabled: 0,
      now,
    });

    // Moved article becomes ineligible because target feed is disabled; has queued AI job
    const movedIneligibleId = insertTestArticle(testDb.db, {
      id: 'art-settle-moved',
      feedId: sourceId,
      guid: 'guid-settle-moved',
      url: 'https://settle-src.example/moved',
      title: 'Moved Into Disabled Feed',
      now,
    });
    // Moved article becomes ineligible, but has an active processing job -> must stay pending & job untouched
    const movedProcessingId = insertTestArticle(testDb.db, {
      id: 'art-settle-processing',
      feedId: sourceId,
      guid: 'guid-settle-processing',
      url: 'https://settle-src.example/processing',
      title: 'Moved With Active Worker',
      now,
    });

    // Colliding article on an enabled target feed becomes ineligible because source is read
    const enabledSourceId = insertTestFeed(testDb.db, {
      id: 'feed-settle-src-2',
      url: 'https://settle-src-2.example/rss.xml',
      title: 'Settle Source 2',
      enabled: 1,
      now,
    });
    const enabledTargetId = insertTestFeed(testDb.db, {
      id: 'feed-settle-dst-2',
      url: 'https://settle-dst-2.example/rss.xml',
      title: 'Settle Target 2',
      enabled: 1,
      now,
    });
    const targetCollidingId = insertTestArticle(testDb.db, {
      id: 'art-settle-t-col',
      feedId: enabledTargetId,
      guid: 'guid-t-col',
      url: 'https://publisher.example/settle-col',
      title: 'Colliding Becomes Read',
      read: 0,
      saved: 0,
      now,
    });
    insertTestArticle(testDb.db, {
      id: 'art-settle-s-col',
      feedId: enabledSourceId,
      guid: 'guid-s-col',
      url: 'https://publisher.example/settle-col',
      title: 'Colliding Becomes Read',
      read: 1,
      saved: 0,
      now,
    });

    testDb.db
      .prepare(
        `INSERT INTO article_ai_metadata (id, article_id, summary, analysis_status, processed_at, created_at)
         VALUES ('meta-moved', ?, '', 'pending', NULL, ?),
                ('meta-proc', ?, '', 'pending', NULL, ?),
                ('meta-col', ?, '', 'pending', NULL, ?)`,
      )
      .run(
        movedIneligibleId,
        now,
        movedProcessingId,
        now,
        targetCollidingId,
        now,
      );

    testDb.db
      .prepare(
        `INSERT INTO jobs (id, type, status, payload, created_at)
         VALUES ('job-moved-queued', 'ai_process', 'queued', ?, ?),
                ('job-moved-processing', 'ai_process', 'processing', ?, ?),
                ('job-col-queued', 'ai_process', 'queued', ?, ?)`,
      )
      .run(
        JSON.stringify({ feedId: sourceId, articleId: movedIneligibleId }),
        now,
        JSON.stringify({ feedId: sourceId, articleId: movedProcessingId }),
        now,
        JSON.stringify({
          feedId: enabledTargetId,
          articleId: targetCollidingId,
        }),
        now,
      );

    const disabledResult = mergeFeeds(sourceId, targetId, testDb.db, now);
    expect(disabledResult.cancelledJobs).toBe(1);

    const movedMeta = testDb.db
      .prepare(
        'SELECT analysis_status, processed_at FROM article_ai_metadata WHERE article_id = ?',
      )
      .get(movedIneligibleId) as {
      analysis_status: string;
      processed_at: number | null;
    };
    expect(movedMeta).toEqual({
      analysis_status: 'skipped',
      processed_at: now,
    });

    const procMeta = testDb.db
      .prepare(
        'SELECT analysis_status, processed_at FROM article_ai_metadata WHERE article_id = ?',
      )
      .get(movedProcessingId) as {
      analysis_status: string;
      processed_at: number | null;
    };
    expect(procMeta).toEqual({
      analysis_status: 'pending',
      processed_at: null,
    });

    // Processing job survived with rewritten feedId
    const procJob = testDb.db
      .prepare('SELECT status, payload FROM jobs WHERE id = ?')
      .get('job-moved-processing') as { status: string; payload: string };
    expect(procJob.status).toBe('processing');
    expect(JSON.parse(procJob.payload)).toEqual({
      feedId: targetId,
      articleId: movedProcessingId,
    });
    expect(
      testDb.db
        .prepare('SELECT id FROM jobs WHERE id = ?')
        .get('job-moved-queued'),
    ).toBeUndefined();

    // Colliding merge: target became read -> queued job cancelled and pending metadata settled to skipped
    const collidingResult = mergeFeeds(
      enabledSourceId,
      enabledTargetId,
      testDb.db,
      now,
    );
    expect(collidingResult.cancelledJobs).toBe(1);

    const colMeta = testDb.db
      .prepare(
        'SELECT analysis_status, processed_at FROM article_ai_metadata WHERE article_id = ?',
      )
      .get(targetCollidingId) as {
      analysis_status: string;
      processed_at: number | null;
    };
    expect(colMeta).toEqual({
      analysis_status: 'skipped',
      processed_at: now,
    });
    expect(
      testDb.db
        .prepare('SELECT id FROM jobs WHERE id = ?')
        .get('job-col-queued'),
    ).toBeUndefined();
  });

  it('keeps user-requested AI jobs for read articles and fresh analysis merges', () => {
    const now = Date.now();
    const sourceId = insertTestFeed(testDb.db, {
      id: 'feed-req-src',
      url: 'https://req-src.example/rss.xml',
      title: 'Source',
    });
    const targetId = insertTestFeed(testDb.db, {
      id: 'feed-req-dst',
      url: 'https://req-dst.example/rss.xml',
      title: 'Target',
    });
    for (const id of ['interactive', 'manual']) {
      insertTestArticle(testDb.db, {
        id: `art-req-${id}`,
        feedId: sourceId,
        guid: id,
        url: `https://req-src.example/${id}`,
        title: id,
        read: 1,
        now,
      });
      testDb.db
        .prepare(
          `INSERT INTO jobs (id, type, status, payload, created_at)
           VALUES (?, 'ai_process', 'queued', ?, ?)`,
        )
        .run(
          `job-${id}`,
          JSON.stringify({
            feedId: sourceId,
            articleId: `art-req-${id}`,
            [id]: true,
          }),
          now,
        );
    }
    for (const [id, feedId] of [
      ['art-req-col-dst', targetId],
      ['art-req-col-src', sourceId],
    ]) {
      insertTestArticle(testDb.db, {
        id,
        feedId,
        guid: id,
        url: 'https://publisher.example/col',
        title: 'Colliding',
        now,
      });
    }
    testDb.db
      .prepare(
        `INSERT INTO article_ai_metadata (id, article_id, summary, analysis_status, processed_at, created_at)
         VALUES ('meta-req', 'art-req-col-src', '', 'ready', ?, ?)`,
      )
      .run(now, now);
    testDb.db
      .prepare(
        `INSERT INTO jobs (id, type, status, payload, created_at)
         VALUES ('job-col-manual', 'ai_process', 'queued', ?, ?)`,
      )
      .run(JSON.stringify({ articleId: 'art-req-col-dst', manual: true }), now);

    expect(mergeFeeds(sourceId, targetId, testDb.db, now).cancelledJobs).toBe(
      0,
    );
    expect(testDb.db.prepare('SELECT id FROM jobs ORDER BY id').all()).toEqual([
      { id: 'job-col-manual' },
      { id: 'job-interactive' },
      { id: 'job-manual' },
    ]);
  });
});
