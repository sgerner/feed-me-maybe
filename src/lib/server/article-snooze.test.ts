import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  ARTICLE_SNOOZE_PRESETS,
  formatArticleSnoozedUntil,
  getArticleSnoozePresetLabel,
  isArticleSnoozed,
  isValidArticleSnoozeTimestamp,
} from '#lib/article-snooze.ts';
import {
  createTestDb,
  insertTestArticle,
  insertTestFeed,
  type TestDbHandle,
} from '#lib/server/db/test-db.ts';

describe('per-article preset snooze (articles.snoozed_until)', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-article-snooze-');
  });

  beforeEach(() => {
    testDb.reset();
    testDb.db
      .prepare("DELETE FROM app_settings WHERE key != 'admin_password_hash'")
      .run();
  });

  afterAll(() => {
    testDb.cleanup();
  });

  it('provides deterministic future presets and helper checks in article-snooze.ts', () => {
    const now = new Date(2026, 3, 15, 10, 0, 0, 0).getTime(); // Wed Apr 15 2026 10:00 local
    expect(ARTICLE_SNOOZE_PRESETS.map((p) => p.id)).toEqual([
      'later_today',
      'tomorrow',
      'this_weekend',
      'next_week',
    ]);

    for (const preset of ARTICLE_SNOOZE_PRESETS) {
      const target = preset.resolveTimestamp(now);
      expect(Number.isSafeInteger(target)).toBe(true);
      expect(target).toBeGreaterThan(now);
      expect(isArticleSnoozed(target, now)).toBe(true);
      expect(isArticleSnoozed(target, target)).toBe(false);
      expect(isValidArticleSnoozeTimestamp(target, now)).toBe(true);
      expect(formatArticleSnoozedUntil(target, now).length).toBeGreaterThan(0);
    }

    // The rolling choices keep truthful labels across local date boundaries.
    const lateNight = new Date(2026, 3, 15, 22, 30, 0, 0).getTime();
    const laterToday = ARTICLE_SNOOZE_PRESETS[0];
    const laterTodayLate = laterToday.resolveTimestamp(lateNight);
    const laterTodayTarget = new Date(laterTodayLate);
    expect(laterTodayLate).toBeGreaterThan(lateNight);
    expect(laterTodayTarget.getDate()).toBe(16);
    expect(laterTodayTarget.getHours()).toBe(1);
    expect(laterTodayTarget.getMinutes()).toBe(30);
    expect(getArticleSnoozePresetLabel(laterToday, lateNight)).toBe(
      'In 3 hours',
    );

    const sunday = new Date(2026, 3, 19, 10, 0, 0, 0).getTime();
    const thisWeekend = ARTICLE_SNOOZE_PRESETS[2];
    const weekendTarget = new Date(thisWeekend.resolveTimestamp(sunday));
    expect(weekendTarget.getDay()).toBe(6);
    expect(weekendTarget.getDate()).toBe(25);
    expect(getArticleSnoozePresetLabel(thisWeekend, sunday)).toBe(
      'Next Saturday',
    );

    expect(isArticleSnoozed(null, now)).toBe(false);
    expect(isArticleSnoozed(undefined, now)).toBe(false);
    expect(isArticleSnoozed(Number.NaN, now)).toBe(false);
    expect(isValidArticleSnoozeTimestamp(now, now)).toBe(false);
    expect(isValidArticleSnoozeTimestamp(now - 1000, now)).toBe(false);
    expect(isValidArticleSnoozeTimestamp(Number.POSITIVE_INFINITY, now)).toBe(
      false,
    );
    expect(isValidArticleSnoozeTimestamp('123456', now)).toBe(false);
  });

  it('validates snoozed_until in POST /api/article-state, persists snooze/unsnooze, and supports Undo independently of other flags', async () => {
    const { POST: postArticleState } =
      await import('../../routes/api/article-state/+server.ts');
    const { POST: postUndo } =
      await import('../../routes/api/article-state/undo/+server.ts');
    const db = testDb.db;
    const now = Date.now();

    const feedId = insertTestFeed(db, {
      id: 'feed-api-snooze',
      title: 'API Snooze Feed',
      url: 'https://api-snooze.example/rss',
      now,
    });
    const articleId = insertTestArticle(db, {
      id: 'art-api-snooze',
      feedId,
      title: 'Long Read',
      url: 'https://api-snooze.example/1',
      saved: true,
      read: false,
      hidden: false,
      now,
    });

    const callState = (body: unknown) =>
      postArticleState({
        locals: { sessionId: 'sess-test' },
        request: new Request('http://localhost/api/article-state', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        }),
      } as unknown as Parameters<typeof postArticleState>[0]);

    // Reject missing, non-finite, non-integer, or past snoozed_until with HTTP 400
    for (const badPayload of [
      { articleId, action: 'snooze' },
      { articleId, action: 'snooze', snoozed_until: null },
      { articleId, action: 'snooze', snoozed_until: 'tomorrow' },
      { articleId, action: 'snooze', snoozed_until: 0 },
      { articleId, action: 'snooze', snoozed_until: -5000 },
      { articleId, action: 'snooze', snoozed_until: now - 10_000 },
      { articleId, action: 'snooze', snoozed_until: now + 123.45 },
      { articleId, action: 'snooze', snoozed_until: Number.MAX_SAFE_INTEGER },
    ]) {
      const badRes = await callState(badPayload);
      expect(badRes.status).toBe(400);
    }

    // Valid future timestamp succeeds and leaves read/saved/hidden untouched
    const futureTs = now + 24 * 60 * 60 * 1000;
    const snoozeRes = await callState({
      articleId,
      action: 'snooze',
      snoozed_until: futureTs,
    });
    expect(snoozeRes.status).toBe(200);
    const snoozeBody = (await snoozeRes.json()) as {
      operationId: string;
      changes: Array<{
        changed: boolean;
        before: { snoozedUntil: number | null; saved: boolean; read: boolean };
        after: {
          snoozedUntil: number | null;
          saved: boolean;
          read: boolean;
          hidden: boolean;
        };
      }>;
    };
    expect(snoozeBody.changes[0]?.changed).toBe(true);
    expect(snoozeBody.changes[0]?.before.snoozedUntil).toBeNull();
    expect(snoozeBody.changes[0]?.after.snoozedUntil).toBe(futureTs);
    expect(snoozeBody.changes[0]?.after.saved).toBe(true);
    expect(snoozeBody.changes[0]?.after.read).toBe(false);
    expect(snoozeBody.changes[0]?.after.hidden).toBe(false);

    // Undo restores snoozed_until back to null
    const undoRes = await postUndo({
      locals: { sessionId: 'sess-test' },
      request: new Request('http://localhost/api/article-state/undo', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ operationId: snoozeBody.operationId }),
      }),
    } as unknown as Parameters<typeof postUndo>[0]);
    expect(undoRes.status).toBe(200);
    const afterUndoRow = db
      .prepare(
        'SELECT snoozed_until, saved, read, hidden FROM articles WHERE id = ?',
      )
      .get(articleId) as {
      snoozed_until: number | null;
      saved: number;
      read: number;
      hidden: number;
    };
    expect(afterUndoRow.snoozed_until).toBeNull();
    expect(afterUndoRow.saved).toBe(1);
    expect(afterUndoRow.read).toBe(0);
    expect(afterUndoRow.hidden).toBe(0);

    // Snooze again, then unsnooze explicitly
    const snoozeAgainRes = await callState({
      articleId,
      action: 'snooze',
      snoozed_until: futureTs,
    });
    expect(snoozeAgainRes.status).toBe(200);

    const unsnoozeRes = await callState({
      articleId,
      action: 'unsnooze',
    });
    expect(unsnoozeRes.status).toBe(200);
    const unsnoozeBody = (await unsnoozeRes.json()) as {
      operationId: string;
      changes: Array<{
        changed: boolean;
        before: { snoozedUntil: number | null };
        after: { snoozedUntil: number | null };
      }>;
    };
    expect(unsnoozeBody.changes[0]?.changed).toBe(true);
    expect(unsnoozeBody.changes[0]?.before.snoozedUntil).toBe(futureTs);
    expect(unsnoozeBody.changes[0]?.after.snoozedUntil).toBeNull();

    // Undoing unsnooze restores the previous snoozed_until timestamp
    const undoUnsnoozeRes = await postUndo({
      locals: { sessionId: 'sess-test' },
      request: new Request('http://localhost/api/article-state/undo', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ operationId: unsnoozeBody.operationId }),
      }),
    } as unknown as Parameters<typeof postUndo>[0]);
    expect(undoUnsnoozeRes.status).toBe(200);
    const restoredSnoozeRow = db
      .prepare('SELECT snoozed_until FROM articles WHERE id = ?')
      .get(articleId) as { snoozed_until: number | null };
    expect(restoredSnoozeRow.snoozed_until).toBe(futureTs);
  });

  it('keeps snoozed stories available at expiry despite matching negative feedback', async () => {
    const { applyArticleState } = await import('./article-state');
    const {
      applyPreferenceModelToArticle,
      applyPreferenceModelToArticles,
      reconcileAutoHiddenArticlesWithDetails,
      reconcileFeedArticlesPreferences,
    } = await import('./preferences');
    const { queryGlobalArticlePage } = await import('./ranking');
    const db = testDb.db;
    const feedId = insertTestFeed(db, {});
    const add = (title: string) => insertTestArticle(db, { feedId, title });
    const target = add('In memoriam');
    const control = add('Obituary: Designer');
    const until = Date.now() + 86_400_000;
    const snooze = (articleId: string) =>
      applyArticleState({
        articleIds: [articleId],
        action: 'snooze',
        snoozedUntil: until,
      });
    snooze(target);
    applyArticleState({
      articleIds: ['Author', 'Artist', 'Researcher'].map((name) =>
        add('Obituary: ' + name),
      ),
      action: 'reject',
    });

    const readState = db.prepare(
      'SELECT hidden, heuristic_score FROM articles WHERE id = ?',
    );
    expect(readState.get(control)).toEqual({ hidden: 1, heuristic_score: 25 });
    expect(readState.get(target)).toEqual({ hidden: 0, heuristic_score: 25 });
    applyPreferenceModelToArticle(target, { now: until - 1 });
    expect(
      applyPreferenceModelToArticles([target], {
        now: until - 1,
        skipHeuristicUpdate: true,
      }),
    ).toEqual(new Set());
    expect(
      reconcileFeedArticlesPreferences([feedId], { now: until - 1 }).hiddenIds,
    ).toEqual(new Set());
    expect(
      db
        .prepare(
          "SELECT id FROM user_interactions WHERE article_id = ? AND interaction_type = 'hide'",
        )
        .get(target),
    ).toBeUndefined();

    // An existing model hide can also be retracted while the story is snoozed.
    snooze(control);
    expect(
      reconcileAutoHiddenArticlesWithDetails({ now: until - 1 })
        .unhiddenArticleIds,
    ).toEqual([control]);
    const visible = (snapshotAt: number) =>
      queryGlobalArticlePage<{ id: string }>(db, {
        snapshotAt,
        limit: 10,
      }).articles.map((row) => row.id);
    expect(visible(until - 1)).toEqual([]);
    expect(visible(until)).toEqual(expect.arrayContaining([target, control]));

    // Snoozing does not permanently opt out of future model decisions.
    applyPreferenceModelToArticle(target, { now: until });
    expect(readState.get(target)).toMatchObject({ hidden: 1 });
    expect(applyPreferenceModelToArticles([control], { now: until })).toEqual(
      new Set([control]),
    );
  });

  it('hides snoozed articles from / and /inbox, keeps /saved and /articles/[id] accessible, resurfaces on expiry, and sorts /snoozed', async () => {
    const { queryGlobalArticlePage } = await import('#lib/server/ranking.ts');
    const { load: loadSaved } =
      await import('../../routes/saved/+page.server.ts');
    const { load: loadSnoozed } =
      await import('../../routes/snoozed/+page.server.ts');
    const { load: loadReader } =
      await import('../../routes/articles/[id]/+page.server.ts');
    const db = testDb.db;
    const now = Date.now();

    const feedId = insertTestFeed(db, {
      id: 'feed-stream-snooze',
      title: 'Stream Feed',
      url: 'https://stream-snooze.example/rss',
      category: 'Tech',
      now,
    });
    const activeId = insertTestArticle(db, {
      id: 'art-visible',
      feedId,
      title: 'Visible Article',
      url: 'https://stream-snooze.example/visible',
      now,
    });
    const snoozedSoonId = insertTestArticle(db, {
      id: 'art-snoozed-soon',
      feedId,
      title: 'Snoozed Soon',
      url: 'https://stream-snooze.example/soon',
      saved: true,
      now,
    });
    const snoozedLaterId = insertTestArticle(db, {
      id: 'art-snoozed-later',
      feedId,
      title: 'Snoozed Later',
      url: 'https://stream-snooze.example/later',
      now,
    });
    const expiredId = insertTestArticle(db, {
      id: 'art-snoozed-expired',
      feedId,
      title: 'Expired Snooze',
      url: 'https://stream-snooze.example/expired',
      now,
    });

    const soonTs = now + 2 * 60 * 60 * 1000;
    const laterTs = now + 48 * 60 * 60 * 1000;
    const expiredTs = now - 60_000;

    db.prepare('UPDATE articles SET snoozed_until = ? WHERE id = ?').run(
      soonTs,
      snoozedSoonId,
    );
    db.prepare('UPDATE articles SET snoozed_until = ? WHERE id = ?').run(
      laterTs,
      snoozedLaterId,
    );
    db.prepare('UPDATE articles SET snoozed_until = ? WHERE id = ?').run(
      expiredTs,
      expiredId,
    );

    // Explicit searches keep snoozed articles accessible with their action state.
    const { searchArticles } = await import('#lib/server/search.ts');
    expect(searchArticles({ query: 'is:saved' }).articles).toContainEqual(
      expect.objectContaining({ id: snoozedSoonId, snoozedUntil: soonTs }),
    );

    // 1. Global stream (/) excludes active snoozes and includes expired snoozes
    const globalPage = queryGlobalArticlePage<{ id: string }>(db, {
      snapshotAt: now,
      limit: 20,
    });
    const globalIds = globalPage.articles.map((a) => a.id);
    expect(globalIds).toContain(activeId);
    expect(globalIds).toContain(expiredId);
    expect(globalIds).not.toContain(snoozedSoonId);
    expect(globalIds).not.toContain(snoozedLaterId);

    // 2. /saved still shows saved articles even while snoozed
    const savedData = (await loadSaved({
      locals: { sessionId: 'sess-test' },
      url: new URL('http://localhost/saved'),
      request: new Request('http://localhost/saved'),
    } as never)) as {
      articles: Array<{ id: string; snoozed_until?: number | null }>;
    };
    expect(savedData.articles.map((a) => a.id)).toContain(snoozedSoonId);
    expect(
      savedData.articles.find((a) => a.id === snoozedSoonId)?.snoozed_until,
    ).toBe(soonTs);

    // 4. Direct article URL (/articles/[id]) remains readable while snoozed
    const readerData = (await loadReader({
      locals: { sessionId: 'sess-test' },
      params: { id: snoozedSoonId },
      url: new URL(`http://localhost/articles/${snoozedSoonId}`),
      request: new Request(`http://localhost/articles/${snoozedSoonId}`),
    } as never)) as { article: { id: string; snoozed_until: number | null } };
    expect(readerData.article.id).toBe(snoozedSoonId);
    expect(readerData.article.snoozed_until).toBe(soonTs);

    // 5. /snoozed lists only actively snoozed articles sorted by snoozed_until ASC
    const snoozedData = (await loadSnoozed({
      locals: { sessionId: 'sess-test' },
    } as never)) as {
      articles: Array<{ id: string; snoozed_until: number }>;
      total: number;
    };
    expect(snoozedData.total).toBe(2);
    expect(snoozedData.articles.map((a) => a.id)).toEqual([
      snoozedSoonId,
      snoozedLaterId,
    ]);

    // 6. Automatic resurfacing: once snapshotAt >= soonTs, snoozedSoonId reappears without a background job
    const resurfacedPage = queryGlobalArticlePage<{ id: string }>(db, {
      snapshotAt: soonTs,
      limit: 20,
    });
    expect(resurfacedPage.articles.map((a) => a.id)).toContain(snoozedSoonId);
    expect(resurfacedPage.articles.map((a) => a.id)).not.toContain(
      snoozedLaterId,
    );
  });
});

describe('v249 -> v251 article_snoozed_until upgrade and startup replay', () => {
  it('upgrades a populated v249 database without articles.snoozed_until across two separate startup connections', async () => {
    const { closeDb, getDb } = await import('#lib/server/db/index.ts');
    const { initializeDatabase } = await import('#lib/server/db/migrate.ts');
    const { applyArticleState } = await import('./article-state.ts');
    const upgradeHandle = createTestDb('feed-me-maybe-v249-snooze-upgrade-');

    try {
      const legacyDb = upgradeHandle.db;
      const now = Date.now();

      // Reconstruct a v249 database without articles.snoozed_until before inserting data.
      legacyDb.exec(`
        DROP INDEX IF EXISTS idx_articles_feed_snoozed;
        ALTER TABLE articles DROP COLUMN snoozed_until;
        DROP TABLE opml_subscriptions;
        DELETE FROM schema_migrations WHERE version > 249;
      `);

      const preUpgradeCols = legacyDb
        .prepare('PRAGMA table_info(articles)')
        .all() as Array<{ name: string }>;
      expect(preUpgradeCols.some((c) => c.name === 'snoozed_until')).toBe(
        false,
      );
      expect(
        legacyDb
          .prepare('SELECT MAX(version) FROM schema_migrations')
          .pluck()
          .get(),
      ).toBe(249);
      expect(
        legacyDb
          .prepare('SELECT name FROM schema_migrations WHERE version = 249')
          .get(),
      ).toEqual({ name: 'server_query_covering_indexes' });

      // Populate v249 database with articles carrying distinct saved/read state.
      const feedId = insertTestFeed(legacyDb, {
        id: 'feed-v249-upgrade',
        title: 'Legacy v249 Feed',
        url: 'https://v249-upgrade.example/rss',
        now,
      });
      const savedUnreadId = insertTestArticle(legacyDb, {
        id: 'art-v249-saved-unread',
        feedId,
        title: 'Saved Unread Legacy Article',
        url: 'https://v249-upgrade.example/1',
        read: false,
        saved: true,
        now,
      });
      const readUnsavedId = insertTestArticle(legacyDb, {
        id: 'art-v249-read-unsaved',
        feedId,
        title: 'Read Unsaved Legacy Article',
        url: 'https://v249-upgrade.example/2',
        read: true,
        saved: false,
        now,
      });

      const readCoveringIndexState = (db: ReturnType<typeof getDb>) => {
        const indexNames = db
          .prepare(
            `SELECT name FROM sqlite_master
             WHERE type = 'index'
               AND name IN ('idx_articles_feed_stats', 'idx_articles_jev_errors', 'idx_articles_feed_id')
             ORDER BY name`,
          )
          .pluck()
          .all() as string[];
        return indexNames;
      };

      // 1. First normal startup on a fresh connection: upgrades v249 -> v251.
      closeDb();
      initializeDatabase();
      const firstConn = getDb();
      expect(firstConn).not.toBe(legacyDb);

      expect(
        firstConn
          .prepare(
            'SELECT version, name FROM schema_migrations WHERE version >= 249 ORDER BY version',
          )
          .all(),
      ).toEqual([
        { version: 249, name: 'server_query_covering_indexes' },
        { version: 250, name: 'opml_subscriptions' },
        { version: 251, name: 'article_snoozed_until' },
        { version: 252, name: 'feed_custom_headers' },
        { version: 253, name: 'article_enclosure_chapters' },
        { version: 254, name: 'article_highlights_daily_review' },
        { version: 255, name: 'article_translations' },
        { version: 256, name: 'article_note_columns' },
        { version: 257, name: 'feed_dedup_strategy' },
        { version: 258, name: 'feed_auto_tag_rules' },
        { version: 259, name: 'article_feed_snoozed_index' },
        { version: 260, name: 'feed_default_sort' },
        { version: 261, name: 'feed_url_rewrite_rules' },
        { version: 262, name: 'active_preference_hide_index' },
        { version: 263, name: 'preference_evidence_mass' },
        { version: 264, name: 'indexed_story_identity' },
        { version: 265, name: 'feed_rank_read_partition' },
        { version: 266, name: 'feed_webhook_ingest_tokens' },
        { version: 267, name: 'feed_next_page_url' },
        { version: 268, name: 'feed_hidden_order' },
        { version: 269, name: 'retire_external_ranking' },
        { version: 270, name: 'feed_ignore_entry_updates' },
        { version: 271, name: 'feed_audio_preferences' },
        { version: 272, name: 'article_enclosure_transcript' },
        { version: 273, name: 'feed_max_unread_items' },
      ]);
      expect(readCoveringIndexState(firstConn)).toEqual([
        'idx_articles_feed_stats',
      ]);

      const upgradedCols = firstConn
        .prepare('PRAGMA table_info(articles)')
        .all() as Array<{
        name: string;
        type: string;
        dflt_value: string | null;
        notnull: number;
      }>;
      const snoozedCol = upgradedCols.find((c) => c.name === 'snoozed_until');
      expect(snoozedCol).toMatchObject({
        name: 'snoozed_until',
        type: 'INTEGER',
        notnull: 0,
        dflt_value: null,
      });

      expect(
        firstConn
          .prepare(
            'SELECT read, saved, snoozed_until FROM articles WHERE id = ?',
          )
          .get(savedUnreadId),
      ).toEqual({ read: 0, saved: 1, snoozed_until: null });
      expect(
        firstConn
          .prepare(
            'SELECT read, saved, snoozed_until FROM articles WHERE id = ?',
          )
          .get(readUnsavedId),
      ).toEqual({ read: 1, saved: 0, snoozed_until: null });
      expect(firstConn.pragma('integrity_check', { simple: true })).toBe('ok');
      expect(firstConn.pragma('foreign_key_check')).toEqual([]);

      // Persist a snooze on the upgraded database before closing.
      const futureSnoozeTs = now + 24 * 60 * 60 * 1000;
      applyArticleState({
        articleIds: [savedUnreadId],
        action: 'snooze',
        snoozedUntil: futureSnoozeTs,
      });
      expect(
        firstConn
          .prepare(
            'SELECT read, saved, snoozed_until FROM articles WHERE id = ?',
          )
          .get(savedUnreadId),
      ).toEqual({ read: 0, saved: 1, snoozed_until: futureSnoozeTs });

      // 2. Second normal startup on a separate connection: replay preserves everything.
      closeDb();
      initializeDatabase();
      const secondConn = getDb();
      expect(secondConn).not.toBe(firstConn);

      expect(
        secondConn
          .prepare(
            'SELECT version, name FROM schema_migrations WHERE version >= 249 ORDER BY version',
          )
          .all(),
      ).toEqual([
        { version: 249, name: 'server_query_covering_indexes' },
        { version: 250, name: 'opml_subscriptions' },
        { version: 251, name: 'article_snoozed_until' },
        { version: 252, name: 'feed_custom_headers' },
        { version: 253, name: 'article_enclosure_chapters' },
        { version: 254, name: 'article_highlights_daily_review' },
        { version: 255, name: 'article_translations' },
        { version: 256, name: 'article_note_columns' },
        { version: 257, name: 'feed_dedup_strategy' },
        { version: 258, name: 'feed_auto_tag_rules' },
        { version: 259, name: 'article_feed_snoozed_index' },
        { version: 260, name: 'feed_default_sort' },
        { version: 261, name: 'feed_url_rewrite_rules' },
        { version: 262, name: 'active_preference_hide_index' },
        { version: 263, name: 'preference_evidence_mass' },
        { version: 264, name: 'indexed_story_identity' },
        { version: 265, name: 'feed_rank_read_partition' },
        { version: 266, name: 'feed_webhook_ingest_tokens' },
        { version: 267, name: 'feed_next_page_url' },
        { version: 268, name: 'feed_hidden_order' },
        { version: 269, name: 'retire_external_ranking' },
        { version: 270, name: 'feed_ignore_entry_updates' },
        { version: 271, name: 'feed_audio_preferences' },
        { version: 272, name: 'article_enclosure_transcript' },
        { version: 273, name: 'feed_max_unread_items' },
      ]);
      expect(readCoveringIndexState(secondConn)).toEqual([
        'idx_articles_feed_stats',
      ]);
      expect(
        secondConn
          .prepare(
            'SELECT read, saved, snoozed_until FROM articles WHERE id = ?',
          )
          .get(savedUnreadId),
      ).toEqual({ read: 0, saved: 1, snoozed_until: futureSnoozeTs });
      expect(
        secondConn
          .prepare(
            'SELECT read, saved, snoozed_until FROM articles WHERE id = ?',
          )
          .get(readUnsavedId),
      ).toEqual({ read: 1, saved: 0, snoozed_until: null });
      expect(secondConn.pragma('integrity_check', { simple: true })).toBe('ok');
      expect(secondConn.pragma('foreign_key_check')).toEqual([]);
    } finally {
      upgradeHandle.cleanup();
    }
  });
});
