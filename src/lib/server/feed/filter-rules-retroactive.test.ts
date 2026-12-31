import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { resolveFilterRuleAttributionForArticles } from '#lib/server/article-state.ts';
import {
  addArticleTag,
  removeArticleTag,
  getArticleTags,
} from '#lib/server/article-tags.ts';
import {
  createTestDb,
  insertTestArticle,
  insertTestFeed,
} from '#lib/server/db/test-db.ts';
import { getOrCreateSavedPagesFeed } from '#lib/server/saved-pages.ts';
import { applySettingsMutation } from '#lib/server/settings.ts';
import {
  applyFeedFilterRulesToArticles,
  applyFilterRulesRetroactively,
  getFilterRuleStats,
  undoRetroactiveFilterRuleRun,
} from './filter-rules.ts';
import {
  DELETE as undoFeedRules,
  POST as applyFeedRules,
} from '../../../routes/api/feeds/[id]/apply-rules/+server.ts';
import {
  DELETE as undoGlobalRules,
  POST as applyGlobalRules,
} from '../../../routes/api/settings/apply-rules/+server.ts';
import { POST as previewFeedRules } from '../../../routes/api/feeds/[id]/preview-rules/+server.ts';
import { POST as previewGlobalRules } from '../../../routes/api/settings/preview-rules/+server.ts';

function makeJsonRequest(method: 'POST' | 'DELETE', body: unknown): Request {
  return new Request('http://localhost/test', {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('auto_tag logging, 30-day filter rule stats, retroactive apply, and atomic Undo', () => {
  let db: Database.Database;
  let cleanup: () => void;

  beforeEach(() => {
    const ctx = createTestDb();
    db = ctx.db;
    cleanup = ctx.cleanup;
  });

  afterEach(() => {
    cleanup();
  });

  it('logs auto_tag matches in user_interactions on ingestion while hidden-item attribution ignores auto_tag rows', () => {
    const now = Date.UTC(2026, 11, 15, 12, 0, 0);
    const feedId = insertTestFeed(db, {
      id: 'feed-autotag-log',
      title: 'Security Feed',
      url: 'https://sec.example.com/rss',
    });
    db.prepare(
      'UPDATE feeds SET block_rules = ?, auto_tag_rules = ? WHERE id = ?',
    ).run('title:Sponsored', 'security <= tag:cve', feedId);

    applySettingsMutation(
      'global_filter_rules',
      JSON.stringify({
        global_auto_tag_rules: 'must-read <= author:Ada',
      }),
    );

    insertTestArticle(db, {
      id: 'art-tagged',
      feedId: feedId,
      title: 'Zero-day patch analysis',
      author: 'Ada',
      categories: JSON.stringify(['cve']),
      url: 'https://sec.example.com/1',
    });
    insertTestArticle(db, {
      id: 'art-hidden',
      feedId: feedId,
      title: 'Sponsored antivirus offer',
      author: 'Ada',
      categories: JSON.stringify(['cve']),
      url: 'https://sec.example.com/2',
    });

    const hiddenIds = applyFeedFilterRulesToArticles(
      db,
      feedId,
      [
        {
          id: 'art-tagged',
          title: 'Zero-day patch analysis',
          author: 'Ada',
          categories: ['cve'],
          url: 'https://sec.example.com/1',
        },
        {
          id: 'art-hidden',
          title: 'Sponsored antivirus offer',
          author: 'Ada',
          categories: ['cve'],
          url: 'https://sec.example.com/2',
        },
      ],
      { now },
    );

    expect([...hiddenIds]).toEqual(['art-hidden']);
    expect(getArticleTags('art-tagged', db)).toEqual(['security', 'must-read']);
    expect(getArticleTags('art-hidden', db)).toEqual([]);

    const autoTagRows = db
      .prepare(
        `SELECT article_id, interaction_type, timestamp, metadata
         FROM user_interactions
         WHERE interaction_type = 'auto_tag'
         ORDER BY timestamp ASC`,
      )
      .all() as Array<{
      article_id: string;
      interaction_type: string;
      timestamp: number;
      metadata: string;
    }>;
    expect(autoTagRows).toHaveLength(2);

    const feedAutoTagMeta = JSON.parse(autoTagRows[0].metadata) as Record<
      string,
      unknown
    >;
    expect(feedAutoTagMeta).toMatchObject({
      auto: true,
      reason: 'filter_rule',
      rule_type: 'auto_tag',
      rule_scope: 'feed',
      matched_rule: 'security <= tag:cve',
      tag: 'security',
      normalized_tag: 'security',
    });

    const globalAutoTagMeta = JSON.parse(autoTagRows[1].metadata) as Record<
      string,
      unknown
    >;
    expect(globalAutoTagMeta).toMatchObject({
      auto: true,
      reason: 'filter_rule',
      rule_type: 'auto_tag',
      rule_scope: 'global',
      matched_rule: 'must-read <= author:Ada',
      tag: 'must-read',
      normalized_tag: 'must-read',
    });

    // Hidden-item attribution must return ONLY hide rules and ignore auto_tag rows.
    const attribution = resolveFilterRuleAttributionForArticles(db, [
      'art-tagged',
      'art-hidden',
    ]);
    expect(attribution.has('art-tagged')).toBe(false);
    expect(attribution.get('art-hidden')).toEqual({
      matchedRule: 'title:Sponsored',
      ruleType: 'block',
      ruleScope: 'feed',
    });
  });

  it('aggregates 30-day rule hit counts and last-matched timestamps per scope, excluding >30d and undone rows', () => {
    const now = Date.UTC(2026, 11, 20, 12, 0, 0);
    const fiveDaysAgo = now - 5 * 24 * 60 * 60 * 1000;
    const fortyDaysAgo = now - 40 * 24 * 60 * 60 * 1000;

    const feedId = insertTestFeed(db, {
      id: 'feed-stats',
      title: 'Stats Feed',
      url: 'https://stats.example.com/rss',
    });
    db.prepare(
      `UPDATE feeds
       SET block_rules = ?, keep_rules = ?, mark_read_rules = ?, auto_save_rules = ?, auto_tag_rules = ?
       WHERE id = ?`,
    ).run(
      'title:Sponsored\ntitle:UnusedBlock',
      'SQLite\nSvelte\nC, C++',
      'title:Changelog',
      'author:Ada',
      'security <= tag:cve',
      feedId,
    );

    applySettingsMutation(
      'global_filter_rules',
      JSON.stringify({
        global_block_rules: 'title:GlobalAd\ntitle:NeverMatched',
        global_auto_tag_rules: 'deep-dive <= title:Architecture',
      }),
    );

    const a1 = insertTestArticle(db, { id: 'a1', feedId: feedId });
    const a2 = insertTestArticle(db, { id: 'a2', feedId: feedId });
    const a3 = insertTestArticle(db, { id: 'a3', feedId: feedId });

    const insertUi = db.prepare(
      'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
    );
    // Active feed block hit (within 30d)
    insertUi.run(
      'ui-1',
      a1,
      'hide',
      fiveDaysAgo,
      JSON.stringify({
        auto: true,
        reason: 'filter_rule',
        rule_type: 'block',
        rule_scope: 'feed',
        matched_rule: 'title:Sponsored',
      }),
    );
    // Stale feed block hit (>30d) -> excluded
    insertUi.run(
      'ui-2',
      a2,
      'hide',
      fortyDaysAgo,
      JSON.stringify({
        auto: true,
        reason: 'filter_rule',
        rule_type: 'block',
        rule_scope: 'feed',
        matched_rule: 'title:Sponsored',
      }),
    );
    // Undone feed block hit -> excluded
    insertUi.run(
      'ui-3',
      a2,
      'hide',
      now - 1000,
      JSON.stringify({
        auto: true,
        reason: 'filter_rule',
        rule_type: 'block',
        rule_scope: 'feed',
        matched_rule: 'title:Sponsored',
        undone_at: now - 500,
      }),
    );
    // Active feed keep-rule hide (comma-joined keep rule set)
    insertUi.run(
      'ui-4',
      a2,
      'hide',
      now - 2000,
      JSON.stringify({
        auto: true,
        reason: 'filter_rule',
        rule_type: 'keep',
        rule_scope: 'feed',
        matched_rule: 'SQLite, Svelte',
      }),
    );
    // Active feed auto_tag hit
    insertUi.run(
      'ui-5',
      a1,
      'auto_tag',
      now - 3000,
      JSON.stringify({
        auto: true,
        reason: 'filter_rule',
        rule_type: 'auto_tag',
        rule_scope: 'feed',
        matched_rule: 'security <= tag:cve',
      }),
    );
    // Active global block hit & global auto_tag hit
    insertUi.run(
      'ui-6',
      a1,
      'hide',
      now - 4000,
      JSON.stringify({
        auto: true,
        reason: 'filter_rule',
        rule_type: 'block',
        rule_scope: 'global',
        matched_rule: 'title:GlobalAd',
      }),
    );
    insertUi.run(
      'ui-7',
      a2,
      'auto_tag',
      now - 1500,
      JSON.stringify({
        auto: true,
        reason: 'filter_rule',
        rule_type: 'auto_tag',
        rule_scope: 'global',
        matched_rule: 'deep-dive <= title:Architecture',
      }),
    );
    // Legacy keep-rule rows can also represent a single rule containing commas.
    insertUi.run(
      'ui-8',
      a2,
      'hide',
      now - 2500,
      JSON.stringify({
        auto: true,
        reason: 'filter_rule',
        rule_type: 'keep',
        rule_scope: 'feed',
        matched_rule: 'C, C++',
      }),
    );

    const appliedKeepHideIds = applyFeedFilterRulesToArticles(
      db,
      feedId,
      [{ id: a3, title: 'No saved keep rule matches' }],
      { now: now - 1000 },
    );
    expect([...appliedKeepHideIds]).toEqual([a3]);
    const structuredKeepRow = db
      .prepare(
        `SELECT metadata FROM user_interactions
         WHERE article_id = ? AND interaction_type = 'hide'`,
      )
      .get(a3) as { metadata: string };
    expect(JSON.parse(structuredKeepRow.metadata)).toMatchObject({
      matched_rule: 'SQLite, Svelte, C, C++',
      matched_rules: ['SQLite', 'Svelte', 'C, C++'],
    });

    const feedStats = getFilterRuleStats(db, { scope: 'feed', feedId }, now);
    expect(feedStats.windowDays).toBe(30);
    expect(feedStats.block).toEqual([
      { rule: 'title:Sponsored', hits: 1, lastMatchedAt: fiveDaysAgo },
      { rule: 'title:UnusedBlock', hits: 0, lastMatchedAt: null },
    ]);
    expect(feedStats.keep).toEqual([
      { rule: 'SQLite', hits: 2, lastMatchedAt: now - 1000 },
      { rule: 'Svelte', hits: 2, lastMatchedAt: now - 1000 },
      { rule: 'C, C++', hits: 2, lastMatchedAt: now - 1000 },
    ]);
    expect(feedStats.autoTag).toEqual([
      { rule: 'security <= tag:cve', hits: 1, lastMatchedAt: now - 3000 },
    ]);

    const globalStats = getFilterRuleStats(db, { scope: 'global' }, now);
    expect(globalStats.block).toEqual([
      { rule: 'title:GlobalAd', hits: 1, lastMatchedAt: now - 4000 },
      { rule: 'title:NeverMatched', hits: 0, lastMatchedAt: null },
    ]);
    expect(globalStats.autoTag).toEqual([
      {
        rule: 'deep-dive <= title:Architecture',
        hits: 1,
        lastMatchedAt: now - 1500,
      },
    ]);
  });

  it('enforces auth, 404, and 400 validation on apply-rules endpoints', async () => {
    const feedId = insertTestFeed(db, {
      id: 'feed-auth',
      title: 'Auth Feed',
      url: 'https://auth.example.com/rss',
    });
    const savedPagesFeedId = getOrCreateSavedPagesFeed(db).id;

    const unauthFeed = await applyFeedRules({
      params: { id: feedId },
      locals: { sessionId: null },
      request: makeJsonRequest('POST', {}),
    } as never);
    expect(unauthFeed.status).toBe(401);

    const unauthGlobal = await applyGlobalRules({
      locals: { sessionId: null },
      request: makeJsonRequest('POST', {}),
    } as never);
    expect(unauthGlobal.status).toBe(401);

    const missingFeed = await applyFeedRules({
      params: { id: 'does-not-exist' },
      locals: { sessionId: 'sess-1' },
      request: makeJsonRequest('POST', {}),
    } as never);
    expect(missingFeed.status).toBe(404);

    const savedPagesResp = await applyFeedRules({
      params: { id: savedPagesFeedId },
      locals: { sessionId: 'sess-1' },
      request: makeJsonRequest('POST', {}),
    } as never);
    expect(savedPagesResp.status).toBe(404);

    const badUndoFeed = await undoFeedRules({
      params: { id: feedId },
      locals: { sessionId: 'sess-1' },
      request: makeJsonRequest('DELETE', { runId: '   ' }),
    } as never);
    expect(badUndoFeed.status).toBe(400);

    const badUndoGlobal = await undoGlobalRules({
      locals: { sessionId: 'sess-1' },
      request: makeJsonRequest('DELETE', {}),
    } as never);
    expect(badUndoGlobal.status).toBe(400);
  });

  it('retroactively applies saved per-feed rules with precedence, auto-hide exemptions, unreadPreview parity, and atomic Undo', async () => {
    const baseTime = Date.UTC(2026, 11, 22, 10, 0, 0);
    const feedId = insertTestFeed(db, {
      id: 'feed-retro',
      title: 'Retro Feed',
      url: 'https://retro.example.com/rss',
    });
    db.prepare(
      `UPDATE feeds
       SET block_rules = ?, mark_read_rules = ?, auto_save_rules = ?, auto_tag_rules = ?
       WHERE id = ?`,
    ).run(
      'title:Sponsored',
      'title:Changelog',
      'author:Ada',
      'security <= tag:cve',
      feedId,
    );

    // 1. Unread article matching block rule -> hidden
    insertTestArticle(db, {
      id: 'art-block',
      feedId: feedId,
      title: 'Sponsored post',
      publishedAt: baseTime - 1000,
    });
    // 2. Unread article matching block rule BUT exempt from auto-hide (previously saved)
    insertTestArticle(db, {
      id: 'art-exempt',
      feedId: feedId,
      title: 'Sponsored saved guide',
      saved: 1,
      publishedAt: baseTime - 2000,
    });
    // 3. Unread article matching both auto_save and mark_read and auto_tag -> auto_save wins over mark_read + gets tag
    insertTestArticle(db, {
      id: 'art-save-tag',
      feedId: feedId,
      title: 'Changelog for security patch',
      author: 'Ada',
      categories: JSON.stringify(['cve']),
      publishedAt: baseTime - 3000,
    });
    // 4. Unread article matching mark_read -> marked read
    insertTestArticle(db, {
      id: 'art-read',
      feedId: feedId,
      title: 'Changelog 1.2',
      author: 'Bob',
      publishedAt: baseTime - 4000,
    });
    // 5. Already-read article matching block rule -> skipped by unread-only retroactive apply
    insertTestArticle(db, {
      id: 'art-already-read',
      feedId: feedId,
      title: 'Sponsored old item',
      read: 1,
      publishedAt: baseTime - 5000,
    });

    // Dry-run preview should report exact unreadPreview count (3 matching unread: art-block, art-save-tag, art-read)
    const previewRes = await previewFeedRules({
      params: { id: feedId },
      locals: { sessionId: 'sess-1' },
      request: makeJsonRequest('POST', {}),
    } as never);
    expect(previewRes.status).toBe(200);
    const previewData = await previewRes.json();
    expect(previewData.unreadPreview).toMatchObject({
      evaluatedCount: 4,
      articleLimit: 1000,
      matchedCount: 3,
      counts: {
        hiddenByBlock: 1,
        hiddenByKeep: 0,
        autoSaved: 1,
        markedRead: 1,
        autoTagged: 1,
        unchanged: 1,
      },
    });

    // Execute retroactive apply
    const applyRes = await applyFeedRules({
      params: { id: feedId },
      locals: { sessionId: 'sess-1' },
      request: makeJsonRequest('POST', {}),
    } as never);
    expect(applyRes.status).toBe(200);
    const applyData = await applyRes.json();
    expect(applyData.affectedCount).toBe(3);
    expect(applyData.counts).toEqual({
      hiddenByBlock: 1,
      hiddenByKeep: 0,
      autoSaved: 1,
      markedRead: 1,
      autoTagged: 1,
      unchanged: 1,
    });
    expect(applyData.stats.block[0].hits).toBe(1);
    expect(applyData.stats.autoSave[0].hits).toBe(1);
    expect(applyData.stats.markRead[0].hits).toBe(1);
    expect(applyData.stats.autoTag[0].hits).toBe(1);

    // Verify DB states
    const getState = (id: string) =>
      db
        .prepare('SELECT hidden, saved, read FROM articles WHERE id = ?')
        .get(id) as { hidden: number; saved: number; read: number };
    expect(getState('art-block')).toEqual({ hidden: 1, saved: 0, read: 0 });
    expect(getState('art-exempt')).toEqual({ hidden: 0, saved: 1, read: 0 });
    expect(getState('art-save-tag')).toEqual({ hidden: 0, saved: 1, read: 0 });
    expect(getArticleTags('art-save-tag', db)).toEqual(['security']);
    expect(getState('art-read')).toEqual({ hidden: 0, saved: 0, read: 1 });
    expect(getState('art-already-read')).toEqual({
      hidden: 0,
      saved: 0,
      read: 1,
    });

    // Undo the full run atomically
    const undoRes = await undoFeedRules({
      params: { id: feedId },
      locals: { sessionId: 'sess-1' },
      request: makeJsonRequest('DELETE', { runId: applyData.runId }),
    } as never);
    expect(undoRes.status).toBe(200);
    const undoData = await undoRes.json();
    expect(undoData.revertedCount).toBe(3);
    expect(undoData.skippedCount).toBe(0);
    expect(undoData.reverted).toEqual({
      unhidden: 1,
      unsaved: 1,
      unread: 1,
      untagged: 1,
    });
    // 30-day hit counts must return to 0 after Undo
    expect(undoData.stats.block[0].hits).toBe(0);
    expect(undoData.stats.autoSave[0].hits).toBe(0);
    expect(undoData.stats.markRead[0].hits).toBe(0);
    expect(undoData.stats.autoTag[0].hits).toBe(0);

    // Verify DB states restored
    expect(getState('art-block')).toEqual({ hidden: 0, saved: 0, read: 0 });
    expect(getState('art-save-tag')).toEqual({ hidden: 0, saved: 0, read: 0 });
    expect(getArticleTags('art-save-tag', db)).toEqual([]);
    expect(getState('art-read')).toEqual({ hidden: 0, saved: 0, read: 0 });

    // Second undo is idempotent
    const secondUndoRes = await undoFeedRules({
      params: { id: feedId },
      locals: { sessionId: 'sess-1' },
      request: makeJsonRequest('DELETE', { runId: applyData.runId }),
    } as never);
    const secondUndoData = await secondUndoRes.json();
    expect(secondUndoData.revertedCount).toBe(0);
  });

  it.each(['SEC', 'sec'])(
    'preserves manual state and tag edits (%s) during Undo',
    (editedTag) => {
      const t0 = Date.UTC(2026, 11, 25, 10, 0, 0);
      const feedId = insertTestFeed(db, {
        id: 'feed-guard',
        title: 'Guard Feed',
        url: 'https://guard.example.com/rss',
      });
      db.prepare(
        `UPDATE feeds
       SET block_rules = ?, mark_read_rules = ?, auto_save_rules = ?, auto_tag_rules = ?
       WHERE id = ?`,
      ).run(
        'title:Spam',
        'title:Digest',
        'title:Keeper',
        'sec <= title:CVE',
        feedId,
      );

      insertTestArticle(db, {
        id: 'g-hide-manual',
        feedId: feedId,
        title: 'Spam alert',
      });
      insertTestArticle(db, {
        id: 'g-read-manual',
        feedId: feedId,
        title: 'Digest weekly',
      });
      insertTestArticle(db, {
        id: 'g-save-manual',
        feedId: feedId,
        title: 'Keeper guide',
      });
      insertTestArticle(db, {
        id: 'g-tag-manual',
        feedId: feedId,
        title: 'CVE-2026-0001',
      });
      insertTestArticle(db, {
        id: 'g-untouched',
        feedId: feedId,
        title: 'Spam untouched',
      });

      const applied = applyFilterRulesRetroactively(
        db,
        { scope: 'feed', feedId },
        t0,
      );
      expect(applied.affectedCount).toBe(5);

      const tLater = t0 + 5000;
      // 1. User manually unhid and re-hid g-hide-manual later
      db.prepare(
        'UPDATE articles SET hidden = 1, hidden_at = ?, updated_at = ? WHERE id = ?',
      ).run(tLater, tLater, 'g-hide-manual');
      db.prepare(
        'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
      ).run('manual-hide', 'g-hide-manual', 'hide', tLater, JSON.stringify({}));

      // 2. User manually marked g-read-manual read again later
      db.prepare(
        'UPDATE articles SET read = 1, read_at = ?, updated_at = ? WHERE id = ?',
      ).run(tLater, tLater, 'g-read-manual');
      db.prepare(
        'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
      ).run('manual-read', 'g-read-manual', 'read', tLater, JSON.stringify({}));

      // 3. User manually re-saved g-save-manual later
      db.prepare(
        'UPDATE articles SET saved = 1, saved_at = ?, updated_at = ? WHERE id = ?',
      ).run(tLater, tLater, 'g-save-manual');
      db.prepare(
        'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
      ).run('manual-save', 'g-save-manual', 'save', tLater, JSON.stringify({}));

      if (editedTag === 'sec') removeArticleTag('g-tag-manual', 'sec', db);
      addArticleTag('g-tag-manual', editedTag, db, tLater);

      const undone = undoRetroactiveFilterRuleRun(
        db,
        { scope: 'feed', feedId, runId: applied.runId },
        tLater + 1000,
      );
      expect(undone.revertedCount).toBe(1);
      expect(undone.skippedCount).toBe(4);
      expect(undone.reverted).toEqual({
        unhidden: 1,
        unsaved: 0,
        unread: 0,
        untagged: 0,
      });

      // Untouched article was reverted, manually modified articles kept their manual state
      expect(
        (
          db
            .prepare('SELECT hidden FROM articles WHERE id = ?')
            .get('g-untouched') as { hidden: number }
        ).hidden,
      ).toBe(0);
      expect(
        (
          db
            .prepare('SELECT hidden FROM articles WHERE id = ?')
            .get('g-hide-manual') as { hidden: number }
        ).hidden,
      ).toBe(1);
      expect(
        (
          db
            .prepare('SELECT read FROM articles WHERE id = ?')
            .get('g-read-manual') as { read: number }
        ).read,
      ).toBe(1);
      expect(
        (
          db
            .prepare('SELECT saved FROM articles WHERE id = ?')
            .get('g-save-manual') as { saved: number }
        ).saved,
      ).toBe(1);
      expect(getArticleTags('g-tag-manual', db)).toEqual([editedTag]);
    },
  );

  it('retroactively applies global rules across enabled non-saved-pages feeds and supports global Undo', async () => {
    const enabledFeed = insertTestFeed(db, {
      id: 'feed-enabled',
      title: 'Enabled Feed',
      url: 'https://enabled.example.com/rss',
    });
    const disabledFeed = insertTestFeed(db, {
      id: 'feed-disabled',
      title: 'Disabled Feed',
      url: 'https://disabled.example.com/rss',
    });
    db.prepare('UPDATE feeds SET enabled = 0 WHERE id = ?').run(disabledFeed);
    const savedPagesFeedId = getOrCreateSavedPagesFeed(db).id;

    applySettingsMutation(
      'global_filter_rules',
      JSON.stringify({
        global_block_rules: 'title:Promo',
        global_auto_tag_rules: 'rust <= title:Rust',
      }),
    );

    insertTestArticle(db, {
      id: 'glob-1',
      feedId: enabledFeed,
      title: 'Promo offer',
    });
    insertTestArticle(db, {
      id: 'glob-2',
      feedId: enabledFeed,
      title: 'Rust 2.0 release',
    });
    insertTestArticle(db, {
      id: 'glob-disabled',
      feedId: disabledFeed,
      title: 'Promo in disabled feed',
    });
    insertTestArticle(db, {
      id: 'glob-saved-page',
      feedId: savedPagesFeedId,
      title: 'Promo saved page',
    });

    const previewRes = await previewGlobalRules({
      locals: { sessionId: 'sess-1' },
      request: makeJsonRequest('POST', {}),
    } as never);
    const previewData = await previewRes.json();
    expect(previewData.unreadPreview).toMatchObject({
      evaluatedCount: 2,
      matchedCount: 2,
      counts: {
        hiddenByBlock: 1,
        hiddenByKeep: 0,
        autoSaved: 0,
        markedRead: 0,
        autoTagged: 1,
        unchanged: 0,
      },
    });

    const applyRes = await applyGlobalRules({
      locals: { sessionId: 'sess-1' },
      request: makeJsonRequest('POST', {}),
    } as never);
    expect(applyRes.status).toBe(200);
    const applyData = await applyRes.json();
    expect(applyData.scope).toBe('global');
    expect(applyData.affectedCount).toBe(2);
    expect(applyData.stats.block[0].hits).toBe(1);
    expect(applyData.stats.autoTag[0].hits).toBe(1);

    // Disabled feed and saved-pages feed were untouched
    expect(
      (
        db
          .prepare('SELECT hidden FROM articles WHERE id = ?')
          .get('glob-disabled') as { hidden: number }
      ).hidden,
    ).toBe(0);
    expect(
      (
        db
          .prepare('SELECT hidden FROM articles WHERE id = ?')
          .get('glob-saved-page') as { hidden: number }
      ).hidden,
    ).toBe(0);

    const undoRes = await undoGlobalRules({
      locals: { sessionId: 'sess-1' },
      request: makeJsonRequest('DELETE', { runId: applyData.runId }),
    } as never);
    expect(undoRes.status).toBe(200);
    const undoData = await undoRes.json();
    expect(undoData.revertedCount).toBe(2);
    expect(undoData.stats.block[0].hits).toBe(0);
    expect(undoData.stats.autoTag[0].hits).toBe(0);
    expect(getArticleTags('glob-2', db)).toEqual([]);
  });
});
