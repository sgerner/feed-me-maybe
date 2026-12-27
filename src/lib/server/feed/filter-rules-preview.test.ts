import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import {
  FILTER_RULE_PREVIEW_ARTICLE_LIMIT,
  FILTER_RULE_PREVIEW_SAMPLE_LIMIT,
  type FilterRulePreviewResponse,
} from '#lib/filter-rule-preview.ts';
import {
  createTestDb,
  insertTestArticle,
  insertTestFeed,
} from '#lib/server/db/test-db.ts';
import { getOrCreateSavedPagesFeed } from '#lib/server/saved-pages.ts';
import { applySettingsMutation } from '#lib/server/settings.ts';
import {
  GLOBAL_AUTO_SAVE_RULES_SETTING_KEY,
  GLOBAL_BLOCK_RULES_SETTING_KEY,
  GLOBAL_MARK_READ_RULES_SETTING_KEY,
  MAX_FEED_FILTER_RULES_CHARS,
  parseFilterRuleSet,
  previewFilterRulesOnArticles,
} from './filter-rules.ts';
import { POST as previewFeedRules } from '../../../routes/api/feeds/[id]/preview-rules/+server.ts';
import { POST as previewGlobalRules } from '../../../routes/api/settings/preview-rules/+server.ts';

function snapshotReadOnlyTables(db: Database.Database) {
  return {
    articles: db.prepare('SELECT * FROM articles ORDER BY id').all(),
    feeds: db.prepare('SELECT * FROM feeds ORDER BY id').all(),
    appSettings: db.prepare('SELECT * FROM app_settings ORDER BY key').all(),
    userInteractions: db
      .prepare('SELECT * FROM user_interactions ORDER BY id')
      .all(),
    rankingRefreshQueue: db
      .prepare('SELECT * FROM ranking_refresh_queue ORDER BY article_id')
      .all(),
  };
}

function makeJsonRequest(body: unknown): Request {
  return new Request('http://localhost/test', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('previewFilterRulesOnArticles (pure dry-run evaluator)', () => {
  it('enforces exact hide precedence (feed block > feed keep > global keep > global block) and action precedence (auto-save > mark-read) on visible items only', () => {
    const feedRules = parseFilterRuleSet({
      blockRules: 'title:Sponsored',
      keepRules: 'tag:release\nSQLite',
      autoSaveRules: 'author:Ada',
      markReadRules: 'url:/changelog',
    });
    const globalRules = parseFilterRuleSet({
      blockRules: 'SQLite\nGlobalSpam',
      keepRules: 'GlobalOnly',
      autoSaveRules: 'tag:security',
      markReadRules: 'title:Digest',
    });

    const result = previewFilterRulesOnArticles(
      [
        {
          id: 'a1',
          title: 'Sponsored SQLite release',
          author: 'Ada',
          url: 'https://example.com/changelog/1',
          categories: ['release', 'security'],
          feedRules,
        },
        {
          id: 'a2',
          title: 'SQLite 3.50 notes',
          author: 'Ada',
          url: 'https://example.com/changelog/2',
          categories: ['release'],
          feedRules,
        },
        {
          id: 'a3',
          title: 'SQLite security advisory',
          author: 'Bob',
          url: 'https://example.com/changelog/3',
          categories: ['security'],
          feedRules,
        },
        {
          id: 'a4',
          title: 'SQLite weekly',
          author: 'Bob',
          url: 'https://example.com/changelog/4',
          categories: [],
          feedRules,
        },
        {
          id: 'a5',
          title: 'SQLite Digest',
          author: 'Bob',
          url: 'https://example.com/post/5',
          categories: [],
          feedRules,
        },
        {
          id: 'a6',
          title: 'Unrelated post',
          author: 'Bob',
          url: 'https://example.com/post/6',
          categories: [],
          feedRules,
        },
        {
          id: 'a7',
          title: 'SQLite deep dive',
          author: 'Carol',
          url: 'https://example.com/post/7',
          categories: [],
          feedRules,
        },
      ],
      globalRules,
    );

    expect(result.evaluatedCount).toBe(7);
    expect(result.totalMatched).toBe(6);
    expect(result.counts).toEqual({
      hiddenByBlock: 1,
      hiddenByKeep: 1,
      autoSaved: 2,
      markedRead: 2,
      autoTagged: 0,
      unchanged: 1,
    });
    expect(result.samples).toEqual([
      {
        articleId: 'a1',
        title: 'Sponsored SQLite release',
        outcome: 'hidden_by_block',
        ruleScope: 'feed',
        matchedRule: 'title:Sponsored',
      },
      {
        articleId: 'a2',
        title: 'SQLite 3.50 notes',
        outcome: 'auto_saved',
        ruleScope: 'feed',
        matchedRule: 'author:Ada',
      },
      {
        articleId: 'a3',
        title: 'SQLite security advisory',
        outcome: 'auto_saved',
        ruleScope: 'global',
        matchedRule: 'tag:security',
      },
      {
        articleId: 'a4',
        title: 'SQLite weekly',
        outcome: 'marked_read',
        ruleScope: 'feed',
        matchedRule: 'url:/changelog',
      },
      {
        articleId: 'a5',
        title: 'SQLite Digest',
        outcome: 'marked_read',
        ruleScope: 'global',
        matchedRule: 'title:Digest',
      },
      {
        articleId: 'a6',
        title: 'Unrelated post',
        outcome: 'hidden_by_keep',
        ruleScope: 'feed',
        matchedRule: 'tag:release, SQLite',
      },
    ]);
  });

  it('caps sample list while reporting full counts', () => {
    const feedRules = parseFilterRuleSet({ blockRules: 'Noise' });
    const emptyGlobal = parseFilterRuleSet({});
    const articles = Array.from({ length: 25 }, (_, i) => ({
      id: `art-${i}`,
      title: `Noise article ${i}`,
      feedRules,
    }));

    const result = previewFilterRulesOnArticles(articles, emptyGlobal);
    expect(result.evaluatedCount).toBe(25);
    expect(result.totalMatched).toBe(25);
    expect(result.counts.hiddenByBlock).toBe(25);
    expect(result.samples).toHaveLength(FILTER_RULE_PREVIEW_SAMPLE_LIMIT);
    expect(result.sampleLimit).toBe(FILTER_RULE_PREVIEW_SAMPLE_LIMIT);
  });
});

describe('POST /api/feeds/[id]/preview-rules and POST /api/settings/preview-rules', () => {
  let db: Database.Database;
  let cleanup: () => void;

  beforeEach(() => {
    const testDb = createTestDb();
    db = testDb.db;
    cleanup = testDb.cleanup;
  });

  afterEach(() => {
    cleanup();
  });

  it('returns 401 when unauthenticated for both preview endpoints', async () => {
    const feedRes = await previewFeedRules({
      params: { id: 'feed-1' },
      request: makeJsonRequest({ block_rules: 'test' }),
      locals: { sessionId: null },
    } as never);
    expect(feedRes.status).toBe(401);

    const globalRes = await previewGlobalRules({
      request: makeJsonRequest({ global_block_rules: 'test' }),
      locals: { sessionId: null },
    } as never);
    expect(globalRes.status).toBe(401);
  });

  it('returns 404 for unknown feed IDs and saved-pages feed IDs', async () => {
    const missingRes = await previewFeedRules({
      params: { id: 'does-not-exist' },
      request: makeJsonRequest({ block_rules: 'Sponsored' }),
      locals: { sessionId: 'sess-1' },
    } as never);
    expect(missingRes.status).toBe(404);

    const savedPagesFeed = getOrCreateSavedPagesFeed(db);
    const savedPagesRes = await previewFeedRules({
      params: { id: savedPagesFeed.id },
      request: makeJsonRequest({ block_rules: 'Sponsored' }),
      locals: { sessionId: 'sess-1' },
    } as never);
    expect(savedPagesRes.status).toBe(404);
  });

  it('returns 400 with offending field name when rules exceed MAX_FEED_FILTER_RULES_CHARS', async () => {
    const feedId = insertTestFeed(db, {
      id: 'feed-cap',
      title: 'Cap Feed',
      url: 'https://example.com/cap.xml',
    });

    const feedRes = await previewFeedRules({
      params: { id: feedId },
      request: makeJsonRequest({
        block_rules: 'x'.repeat(MAX_FEED_FILTER_RULES_CHARS + 1),
        keep_rules: '',
      }),
      locals: { sessionId: 'sess-1' },
    } as never);
    expect(feedRes.status).toBe(400);
    const feedErr = (await feedRes.json()) as { error: string; field: string };
    expect(feedErr.field).toBe('block_rules');
    expect(feedErr.error).toContain(String(MAX_FEED_FILTER_RULES_CHARS));

    const globalRes = await previewGlobalRules({
      request: makeJsonRequest({
        global_block_rules: '',
        global_keep_rules: 'y'.repeat(MAX_FEED_FILTER_RULES_CHARS + 1),
      }),
      locals: { sessionId: 'sess-1' },
    } as never);
    expect(globalRes.status).toBe(400);
    const globalErr = (await globalRes.json()) as {
      error: string;
      field: string;
    };
    expect(globalErr.field).toBe('global_keep_rules');
    expect(globalErr.error).toContain(String(MAX_FEED_FILTER_RULES_CHARS));
  });

  it('handles empty feeds cleanly without mutating any table', async () => {
    const feedId = insertTestFeed(db, {
      id: 'feed-empty',
      title: 'Empty Feed',
      url: 'https://example.com/empty.xml',
    });
    const before = snapshotReadOnlyTables(db);

    const res = await previewFeedRules({
      params: { id: feedId },
      request: makeJsonRequest({
        block_rules: 'Sponsored',
        keep_rules: '',
        mark_read_rules: '',
        auto_save_rules: '',
      }),
      locals: { sessionId: 'sess-1' },
    } as never);
    expect(res.status).toBe(200);
    const data = (await res.json()) as FilterRulePreviewResponse;
    expect(data.evaluatedCount).toBe(0);
    expect(data.totalMatched).toBe(0);
    expect(data.counts).toEqual({
      hiddenByBlock: 0,
      hiddenByKeep: 0,
      autoSaved: 0,
      markedRead: 0,
      autoTagged: 0,
      unchanged: 0,
    });
    expect(data.samples).toEqual([]);
    expect(snapshotReadOnlyTables(db)).toEqual(before);
  });

  it('evaluates draft per-feed rules with saved global rules, enforces 200-article window, and stays strictly read-only', async () => {
    const feedId = insertTestFeed(db, {
      id: 'feed-main',
      title: 'Tech Blog',
      url: 'https://example.com/tech.xml',
    });

    applySettingsMutation(GLOBAL_BLOCK_RULES_SETTING_KEY, 'title:Crypto');
    applySettingsMutation(GLOBAL_MARK_READ_RULES_SETTING_KEY, 'tag:roundup');

    const baseTime = Date.UTC(2026, 5, 1, 12, 0, 0);
    // Insert 205 articles so we also verify the 200-article newest-first window
    for (let i = 0; i < 205; i++) {
      insertTestArticle(db, {
        id: `art-${String(i).padStart(3, '0')}`,
        feedId,
        title:
          i === 204
            ? 'Sponsored launch'
            : i === 203
              ? 'Crypto weekly'
              : i === 202
                ? 'Security alert'
                : i === 201
                  ? 'Weekly links'
                  : i === 0
                    ? 'Sponsored ancient item outside window'
                    : `Regular article ${i}`,
        author: i === 202 ? 'Alice' : 'Staff',
        url: `https://example.com/posts/${i}`,
        categories:
          i === 201 ? JSON.stringify(['roundup']) : JSON.stringify([]),
        publishedAt: baseTime + i * 1000,
        fetchedAt: baseTime + i * 1000,
      });
    }

    const before = snapshotReadOnlyTables(db);

    const res = await previewFeedRules({
      params: { id: feedId },
      request: makeJsonRequest({
        block_rules: 'title:Sponsored',
        keep_rules: '',
        mark_read_rules: '',
        auto_save_rules: 'author:Alice',
      }),
      locals: { sessionId: 'sess-1' },
    } as never);

    expect(res.status).toBe(200);
    const data = (await res.json()) as FilterRulePreviewResponse;
    expect(data.evaluatedCount).toBe(FILTER_RULE_PREVIEW_ARTICLE_LIMIT);
    expect(data.articleLimit).toBe(FILTER_RULE_PREVIEW_ARTICLE_LIMIT);
    expect(data.counts).toEqual({
      hiddenByBlock: 2,
      hiddenByKeep: 0,
      autoSaved: 1,
      markedRead: 1,
      autoTagged: 0,
      unchanged: 196,
    });
    expect(data.samples).toEqual([
      {
        articleId: 'art-204',
        title: 'Sponsored launch',
        outcome: 'hidden_by_block',
        ruleScope: 'feed',
        matchedRule: 'title:Sponsored',
      },
      {
        articleId: 'art-203',
        title: 'Crypto weekly',
        outcome: 'hidden_by_block',
        ruleScope: 'global',
        matchedRule: 'title:Crypto',
      },
      {
        articleId: 'art-202',
        title: 'Security alert',
        outcome: 'auto_saved',
        ruleScope: 'feed',
        matchedRule: 'author:Alice',
      },
      {
        articleId: 'art-201',
        title: 'Weekly links',
        outcome: 'marked_read',
        ruleScope: 'global',
        matchedRule: 'tag:roundup',
      },
    ]);

    expect(snapshotReadOnlyTables(db)).toEqual(before);
  });

  it('evaluates draft global rules across active non-saved-page feeds respecting per-feed overrides and read-only invariant', async () => {
    const feedKeepOverrideId = insertTestFeed(db, {
      id: 'feed-keep',
      title: 'SQLite News',
      url: 'https://sqlite.example.com/rss',
      keepRules: 'SQLite',
      enabled: 1,
    });
    const feedPlainId = insertTestFeed(db, {
      id: 'feed-plain',
      title: 'General Tech',
      url: 'https://tech.example.com/rss',
      enabled: 1,
    });
    const feedDisabledId = insertTestFeed(db, {
      id: 'feed-disabled',
      title: 'Paused Feed',
      url: 'https://paused.example.com/rss',
      enabled: 0,
    });
    const savedPagesFeed = getOrCreateSavedPagesFeed(db);

    const now = Date.UTC(2026, 6, 1, 12, 0, 0);
    // Feed keep rule ("SQLite") overrides draft global block rule ("SQLite")
    insertTestArticle(db, {
      id: 'g-1',
      feedId: feedKeepOverrideId,
      title: 'SQLite release announcement',
      url: 'https://sqlite.example.com/1',
      categories: JSON.stringify(['release']),
      publishedAt: now + 4000,
      fetchedAt: now + 4000,
    });
    // Blocked by draft global block rule on plain feed
    insertTestArticle(db, {
      id: 'g-2',
      feedId: feedPlainId,
      title: 'SQLite rumor',
      url: 'https://tech.example.com/2',
      publishedAt: now + 3000,
      fetchedAt: now + 3000,
    });
    // Auto-saved by draft global auto-save rule (overrides draft global mark-read)
    insertTestArticle(db, {
      id: 'g-3',
      feedId: feedPlainId,
      title: 'Security patch notes',
      url: 'https://tech.example.com/3',
      categories: JSON.stringify(['security']),
      publishedAt: now + 2000,
      fetchedAt: now + 2000,
    });
    // Disabled feed article — must be excluded
    insertTestArticle(db, {
      id: 'g-disabled',
      feedId: feedDisabledId,
      title: 'SQLite from paused feed',
      url: 'https://paused.example.com/1',
      publishedAt: now + 5000,
      fetchedAt: now + 5000,
    });
    // Saved pages article — must be excluded
    insertTestArticle(db, {
      id: 'g-saved-page',
      feedId: savedPagesFeed.id,
      title: 'SQLite saved bookmark',
      url: 'https://saved.example.com/1',
      publishedAt: now + 6000,
      fetchedAt: now + 6000,
    });

    const before = snapshotReadOnlyTables(db);

    const res = await previewGlobalRules({
      request: makeJsonRequest({
        global_block_rules: 'SQLite',
        global_keep_rules: '',
        global_mark_read_rules: 'title:patch notes',
        global_auto_save_rules: 'tag:security',
      }),
      locals: { sessionId: 'sess-1' },
    } as never);

    expect(res.status).toBe(200);
    const data = (await res.json()) as FilterRulePreviewResponse;
    expect(data.evaluatedCount).toBe(3);
    expect(data.counts).toEqual({
      hiddenByBlock: 1,
      hiddenByKeep: 0,
      autoSaved: 1,
      markedRead: 0,
      autoTagged: 0,
      unchanged: 1,
    });
    expect(data.samples).toEqual([
      {
        articleId: 'g-2',
        title: 'SQLite rumor',
        feedId: feedPlainId,
        feedTitle: 'General Tech',
        outcome: 'hidden_by_block',
        ruleScope: 'global',
        matchedRule: 'SQLite',
      },
      {
        articleId: 'g-3',
        title: 'Security patch notes',
        feedId: feedPlainId,
        feedTitle: 'General Tech',
        outcome: 'auto_saved',
        ruleScope: 'global',
        matchedRule: 'tag:security',
      },
    ]);

    // Read-only guarantee: no tables mutated, including app_settings
    expect(snapshotReadOnlyTables(db)).toEqual(before);
    expect(
      db
        .prepare('SELECT value FROM app_settings WHERE key = ?')
        .get(GLOBAL_AUTO_SAVE_RULES_SETTING_KEY),
    ).toBeUndefined();
  });

  it('previews per-feed and global auto_tag_rules without mutating article_tags, skips hidden items, and validates syntax', async () => {
    const feedId = insertTestFeed(db, {
      title: 'Security Feed',
      url: 'https://example.com/security-preview.xml',
    });
    const now = Date.now();
    insertTestArticle(db, {
      id: 't-1',
      feedId,
      title: 'Sponsored CVE alert',
      author: 'Jane Doe',
      categories: JSON.stringify(['cve']),
      publishedAt: now,
    });
    insertTestArticle(db, {
      id: 't-2',
      feedId,
      title: 'OpenSSL CVE-2026-0001',
      author: 'Jane Doe',
      categories: JSON.stringify(['cve']),
      publishedAt: now - 1000,
    });
    insertTestArticle(db, {
      id: 't-3',
      feedId,
      title: 'Engineering notes',
      author: 'Jane Doe',
      categories: '[]',
      publishedAt: now - 2000,
    });

    const before = snapshotReadOnlyTables(db);
    const beforeTags = db.prepare('SELECT * FROM article_tags').all();

    const feedPreviewRes = await previewFeedRules({
      params: { id: feedId },
      request: makeJsonRequest({
        block_rules: 'title:Sponsored',
        auto_save_rules: 'tag:cve',
        auto_tag_rules: 'security <= tag:cve\nmust-read <= author:Jane Doe',
      }),
      locals: { sessionId: 'sess-1' },
    } as never);
    expect(feedPreviewRes.status).toBe(200);
    const feedData = (await feedPreviewRes.json()) as FilterRulePreviewResponse;
    expect(feedData.totalMatched).toBe(3);
    expect(feedData.counts).toEqual({
      hiddenByBlock: 1,
      hiddenByKeep: 0,
      autoSaved: 1,
      markedRead: 0,
      autoTagged: 2,
      unchanged: 0,
    });
    expect(feedData.samples).toEqual([
      {
        articleId: 't-1',
        title: 'Sponsored CVE alert',
        outcome: 'hidden_by_block',
        ruleScope: 'feed',
        matchedRule: 'title:Sponsored',
      },
      {
        articleId: 't-2',
        title: 'OpenSSL CVE-2026-0001',
        outcome: 'auto_saved',
        ruleScope: 'feed',
        matchedRule: 'tag:cve',
        matchedTags: ['security', 'must-read'],
      },
      {
        articleId: 't-3',
        title: 'Engineering notes',
        outcome: 'auto_tagged',
        ruleScope: 'feed',
        matchedRule: 'must-read <= author:Jane Doe',
        matchedTags: ['must-read'],
      },
    ]);

    const invalidGlobalRes = await previewGlobalRules({
      request: makeJsonRequest({
        global_auto_tag_rules: 'not-a-valid-rule',
      }),
      locals: { sessionId: 'sess-1' },
    } as never);
    expect(invalidGlobalRes.status).toBe(400);
    expect(await invalidGlobalRes.json()).toMatchObject({
      field: 'global_auto_tag_rules',
    });

    const globalPreviewRes = await previewGlobalRules({
      request: makeJsonRequest({
        global_auto_tag_rules: 'must-read <= author:Jane Doe',
      }),
      locals: { sessionId: 'sess-1' },
    } as never);
    expect(globalPreviewRes.status).toBe(200);
    const globalData =
      (await globalPreviewRes.json()) as FilterRulePreviewResponse;
    expect(globalData.counts.autoTagged).toBe(3);
    expect(globalData.samples[0]).toMatchObject({
      outcome: 'auto_tagged',
      ruleScope: 'global',
      matchedTags: ['must-read'],
    });

    expect(snapshotReadOnlyTables(db)).toEqual(before);
    expect(db.prepare('SELECT * FROM article_tags').all()).toEqual(beforeTags);
  });
});
