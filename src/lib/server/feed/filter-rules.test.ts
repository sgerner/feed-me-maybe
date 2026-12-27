import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import {
  appendFeedMuteRule,
  applyFeedFilterRulesToArticles,
  evaluateCombinedActionFilterRules,
  buildMuteFilterRule,
  evaluateCombinedFilterRules,
  evaluateFeedFilterRules,
  GLOBAL_AUTO_SAVE_RULES_SETTING_KEY,
  GLOBAL_AUTO_TAG_RULES_SETTING_KEY,
  GLOBAL_BLOCK_RULES_SETTING_KEY,
  GLOBAL_KEEP_RULES_SETTING_KEY,
  GLOBAL_MARK_READ_RULES_SETTING_KEY,
  MAX_FEED_FILTER_RULES_CHARS,
  normalizeFeedFilterRulesText,
  parseFeedFilterRulesFields,
  parseFilterRules,
  removeFeedMuteRule,
  sanitizeMuteRuleValue,
} from './filter-rules.ts';
import { applySettingsMutation } from '#lib/server/settings.ts';
import {
  createTestDb,
  insertTestArticle,
  insertTestFeed,
} from '#lib/server/db/test-db.ts';
import { commitFetchedFeedResult } from './ingester.ts';
import {
  applyArticleState,
  listRecoveryArticles,
} from '#lib/server/article-state.ts';
import {
  getArticleHideReason,
  getArticleHideReasonsMap,
  isArticleExemptFromAutoHide,
} from '#lib/server/preferences.ts';
import { searchArticles } from '#lib/server/search.ts';
import { PATCH as patchFeed } from '../../../routes/api/feeds/[id]/+server.ts';
import {
  canAnalyzeExistingArticle,
  hasSuppressedAutoHide,
  isArticleEligibleForInteractiveAi,
} from '#lib/server/ai/eligibility.ts';
import { processArticle } from '#lib/server/ai/processor.ts';
import {
  applyArticleContentUpgrade,
  crawlAndSaveArticleFullText,
} from './article-crawl.ts';
import { enqueueAiBackfill } from './job-queue.ts';

vi.mock('#lib/server/ai/runtime.ts', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('#lib/server/ai/runtime.ts')>();
  return {
    ...actual,
    isAiProcessingConfigured: vi.fn(actual.isAiProcessingConfigured),
    getConfiguredAiClient: vi.fn(actual.getConfiguredAiClient),
    isManualAiConfigured: vi.fn(actual.isManualAiConfigured),
    getManualAiClient: vi.fn(actual.getManualAiClient),
  };
});

describe('feed filter rules engine', () => {
  it('treats unknown prefixes as literal text even when inherited by objects', () => {
    const keepRules = parseFilterRules('constructor: example');
    expect(
      evaluateFeedFilterRules(
        { title: 'Constructor: Example' },
        { blockRules: [], keepRules },
      ),
    ).toEqual({ hide: false });
  });

  it('parses rules ignoring blank lines, whitespace, and empty prefixed patterns', () => {
    const parsed = parseFilterRules(
      '  Sponsored  \n\n  title: Podcast \r\n  AUTHOR: Jane Doe  \n  url: /ads/ \n  tag: Promo \n  title:   \n',
    );
    expect(parsed).toEqual([
      { raw: 'Sponsored', field: 'any', needle: 'sponsored' },
      { raw: 'title:Podcast', field: 'title', needle: 'podcast' },
      { raw: 'author:Jane Doe', field: 'author', needle: 'jane doe' },
      { raw: 'url:/ads/', field: 'url', needle: '/ads/' },
      { raw: 'tag:Promo', field: 'tag', needle: 'promo' },
    ]);
  });

  it('normalizes rule text and enforces the combined 4000-character cap', () => {
    expect(normalizeFeedFilterRulesText('  One \r\n\n  Two  \n')).toBe(
      'One\nTwo',
    );

    const ok = parseFeedFilterRulesFields(
      {
        block_rules: '  Sponsored \n\n title:Podcast ',
        keep_rules: ' SQLite ',
      },
      { blockRules: '', keepRules: '' },
    );
    expect(ok).toEqual({
      valid: true,
      blockRulesProvided: true,
      keepRulesProvided: true,
      markReadRulesProvided: false,
      autoSaveRulesProvided: false,
      autoTagRulesProvided: false,
      blockRules: 'Sponsored\ntitle:Podcast',
      keepRules: 'SQLite',
      markReadRules: '',
      autoSaveRules: '',
      autoTagRules: '',
    });

    const tooLong = parseFeedFilterRulesFields(
      { block_rules: 'a'.repeat(2500), keep_rules: 'b'.repeat(1600) },
      { blockRules: '', keepRules: '' },
    );
    expect(tooLong.valid).toBe(false);
    if (!tooLong.valid) {
      expect(tooLong.error).toContain(String(MAX_FEED_FILTER_RULES_CHARS));
    }

    const wrongType = parseFeedFilterRulesFields(
      { block_rules: 123 as unknown as string },
      { blockRules: '', keepRules: '' },
    );
    expect(wrongType).toEqual({
      valid: false,
      error: 'block_rules must be text',
      field: 'block_rules',
    });
  });

  it('matches plain substrings across title, author, summary, and categories by default', () => {
    const rules = {
      blockRules: parseFilterRules('Sponsored\nCrypto'),
      keepRules: [],
    };
    expect(
      evaluateFeedFilterRules(
        {
          title: 'Daily roundup',
          author: 'Sponsored Partner',
          summary: 'Regular news',
          url: 'https://example.com/1',
          categories: ['Tech'],
        },
        rules,
      ),
    ).toEqual({
      hide: true,
      ruleType: 'block',
      matchedRule: 'Sponsored',
    });

    expect(
      evaluateFeedFilterRules(
        {
          title: 'Weekly digest',
          author: 'Editor',
          summary: 'Contains <b>crypto</b> update',
          url: 'https://example.com/2',
          categories: [],
        },
        rules,
      ),
    ).toEqual({
      hide: true,
      ruleType: 'block',
      matchedRule: 'Crypto',
    });

    expect(
      evaluateFeedFilterRules(
        {
          title: 'Clean article',
          author: 'Editor',
          summary: 'Nothing blocked here',
          url: 'https://example.com/sponsored-only-in-url',
          categories: ['Sponsored-Tag'],
        },
        rules,
      ),
    ).toEqual({
      hide: true,
      ruleType: 'block',
      matchedRule: 'Sponsored',
    });

    // Default (unprefixed) rules do NOT match url-only text
    expect(
      evaluateFeedFilterRules(
        {
          title: 'Clean article',
          author: 'Editor',
          summary: 'Nothing blocked here',
          url: 'https://example.com/sponsored-only-in-url',
          categories: ['Tech'],
        },
        rules,
      ),
    ).toEqual({ hide: false });
  });

  it('restricts prefixed rules to title, author, url, and tag fields', () => {
    const baseArticle = {
      title: 'Release Notes',
      author: 'Alice',
      summary: 'Mentions podcast and promo in summary',
      url: 'https://example.com/deals/123',
      categories: ['Release', 'SQLite'],
    };

    expect(
      evaluateFeedFilterRules(baseArticle, {
        blockRules: parseFilterRules('title:podcast'),
        keepRules: [],
      }),
    ).toEqual({ hide: false });

    expect(
      evaluateFeedFilterRules(baseArticle, {
        blockRules: parseFilterRules('author:alice'),
        keepRules: [],
      }),
    ).toEqual({ hide: true, ruleType: 'block', matchedRule: 'author:alice' });

    expect(
      evaluateFeedFilterRules(baseArticle, {
        blockRules: parseFilterRules('url:/deals/'),
        keepRules: [],
      }),
    ).toEqual({ hide: true, ruleType: 'block', matchedRule: 'url:/deals/' });

    expect(
      evaluateFeedFilterRules(baseArticle, {
        blockRules: parseFilterRules('tag:sqlite'),
        keepRules: [],
      }),
    ).toEqual({ hide: true, ruleType: 'block', matchedRule: 'tag:sqlite' });
  });

  it('enforces keep rules and gives block rules precedence over keep rules', () => {
    const rules = {
      blockRules: parseFilterRules('Sponsored\ntitle:Podcast'),
      keepRules: parseFilterRules('SQLite\nSvelte'),
    };

    // Matches keep rule and no block rule -> stays visible
    expect(
      evaluateFeedFilterRules(
        { title: 'SQLite 3.55 release', summary: 'Performance improvements' },
        rules,
      ),
    ).toEqual({ hide: false });

    // Matches neither keep rule -> hidden by keep rule miss
    expect(
      evaluateFeedFilterRules(
        { title: 'Postgres 18 release', summary: 'New features' },
        rules,
      ),
    ).toEqual({
      hide: true,
      ruleType: 'keep',
      matchedRule: 'SQLite, Svelte',
    });

    // Matches BOTH keep rule and block rule -> block wins
    expect(
      evaluateFeedFilterRules(
        { title: 'Podcast: SQLite deep dive', summary: 'Sponsored episode' },
        rules,
      ),
    ).toEqual({
      hide: true,
      ruleType: 'block',
      matchedRule: 'Sponsored',
    });
  });

  it('evaluates combined per-feed and global rules in strict precedence order', () => {
    const feedBlockRules = parseFilterRules('title:Podcast');
    const feedKeepRules = parseFilterRules('SQLite');
    const globalBlockRules = parseFilterRules('Sponsored\nSQLite');
    const globalKeepRules = parseFilterRules('Svelte');

    // 1. Per-feed block rules hide matching articles first (even if per-feed keep matches)
    expect(
      evaluateCombinedFilterRules(
        { title: 'Podcast: SQLite special' },
        { feedBlockRules, feedKeepRules, globalBlockRules, globalKeepRules },
      ),
    ).toEqual({
      hide: true,
      ruleType: 'block',
      ruleScope: 'feed',
      matchedRule: 'title:Podcast',
    });

    // 2. Per-feed keep rules override global block rules for matching articles
    expect(
      evaluateCombinedFilterRules(
        { title: 'Sponsored SQLite guide' },
        {
          feedBlockRules: [],
          feedKeepRules,
          globalBlockRules,
          globalKeepRules,
        },
      ),
    ).toEqual({ hide: false });

    // 2b. Per-feed keep rules hide non-matching articles with feed scope
    expect(
      evaluateCombinedFilterRules(
        { title: 'Svelte release notes' },
        {
          feedBlockRules: [],
          feedKeepRules,
          globalBlockRules,
          globalKeepRules,
        },
      ),
    ).toEqual({
      hide: true,
      ruleType: 'keep',
      ruleScope: 'feed',
      matchedRule: 'SQLite',
    });

    // 3. Global keep rules override global block rules when no per-feed keep rules exist
    expect(
      evaluateCombinedFilterRules(
        { title: 'Sponsored Svelte deep dive' },
        {
          feedBlockRules: [],
          feedKeepRules: [],
          globalBlockRules,
          globalKeepRules,
        },
      ),
    ).toEqual({ hide: false });

    // 3b. Global keep rules hide non-matching articles with global scope
    expect(
      evaluateCombinedFilterRules(
        { title: 'Rust compiler update' },
        {
          feedBlockRules: [],
          feedKeepRules: [],
          globalBlockRules,
          globalKeepRules,
        },
      ),
    ).toEqual({
      hide: true,
      ruleType: 'keep',
      ruleScope: 'global',
      matchedRule: 'Svelte',
    });

    // 4. Global block rules hide remaining matching articles with global scope
    expect(
      evaluateCombinedFilterRules(
        { title: 'Sponsored announcement' },
        {
          feedBlockRules: [],
          feedKeepRules: [],
          globalBlockRules,
          globalKeepRules: [],
        },
      ),
    ).toEqual({
      hide: true,
      ruleType: 'block',
      ruleScope: 'global',
      matchedRule: 'Sponsored',
    });
  });
});

describe('per-feed filter rules integration (API, ingestion gating, recovery)', () => {
  const testDb = createTestDb('feed-filter-rules-');

  beforeEach(() => {
    testDb.reset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(() => {
    testDb.cleanup();
  });

  it('PATCH /api/feeds/[id] validates, trims, persists, and returns block_rules and keep_rules', async () => {
    const feedId = insertTestFeed(testDb.db, {
      title: 'Tech News',
      url: 'https://example.com/tech.xml',
    });

    const response = await patchFeed({
      params: { id: feedId },
      locals: { sessionId: 'test-session' },
      request: new Request(`http://localhost/api/feeds/${feedId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          block_rules: '  Sponsored  \n\n  title:Podcast  \r\n',
          keep_rules: '  SQLite  \n  Svelte  ',
        }),
      }),
    } as Parameters<typeof patchFeed>[0]);

    expect(response.status).toBe(200);
    const payload = (await response.json()) as {
      feed: { block_rules: string; keep_rules: string };
    };
    expect(payload.feed.block_rules).toBe('Sponsored\ntitle:Podcast');
    expect(payload.feed.keep_rules).toBe('SQLite\nSvelte');

    const badResponse = await patchFeed({
      params: { id: feedId },
      locals: { sessionId: 'test-session' },
      request: new Request(`http://localhost/api/feeds/${feedId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          block_rules: 'x'.repeat(MAX_FEED_FILTER_RULES_CHARS + 1),
        }),
      }),
    } as Parameters<typeof patchFeed>[0]);

    expect(badResponse.status).toBe(400);
    const badPayload = (await badResponse.json()) as {
      error: string;
      field: string;
    };
    expect(badPayload.field).toBe('block_rules');
  });

  it('hides matching items at ingestion, skips crawl/AI/ranking/webhooks, logs filter_rule, and restores cleanly from /recovery', async () => {
    const now = Date.now();
    const feedId = insertTestFeed(testDb.db, {
      title: 'Release & News Feed',
      url: 'https://example.com/releases.xml',
      blockRules: 'Sponsored\ntitle:Podcast',
      keepRules: 'SQLite\nSvelte',
      now,
    });
    testDb.db
      .prepare('UPDATE feeds SET fetch_full_text = 1 WHERE id = ?')
      .run(feedId);

    // Enable an article.ingested webhook to verify rule-hidden items do NOT dispatch webhooks
    testDb.db
      .prepare(
        `INSERT INTO webhooks (id, name, url, events, secret, enabled, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 1, ?, ?)`,
      )
      .run(
        'wh-1',
        'Ingest Hook',
        'https://hooks.example.com/ingest',
        JSON.stringify(['article.ingested']),
        '',
        now,
        now,
      );

    commitFetchedFeedResult({
      feedId,
      fetchResult: {
        success: true,
        notModified: false,
        title: 'Release & News Feed',
        description: '',
        items: [
          {
            guid: 'item-keep',
            url: 'https://example.com/sqlite-5',
            title: 'SQLite 3.55 Released',
            author: 'Core Team',
            summary: 'Major performance gains in SQLite.',
            content: '',
            categories: ['Release'],
            publishedAt: new Date(now - 1000),
          },
          {
            guid: 'item-blocked',
            url: 'https://example.com/podcast-sqlite',
            title: 'Podcast: SQLite Episode',
            author: 'Host',
            summary: 'Talking about SQLite.',
            content: '',
            categories: ['Audio'],
            publishedAt: new Date(now - 2000),
          },
          {
            guid: 'item-keep-miss',
            url: 'https://example.com/other-news',
            title: 'Unrelated Framework Update',
            author: 'Writer',
            summary: 'No matching keep terms here.',
            content: '',
            categories: ['News'],
            publishedAt: new Date(now - 3000),
          },
        ],
      },
      now,
    });

    const rows = testDb.db
      .prepare(
        'SELECT id, guid, hidden FROM articles WHERE feed_id = ? ORDER BY guid ASC',
      )
      .all(feedId) as Array<{ id: string; guid: string; hidden: number }>;

    const byGuid = new Map(rows.map((r) => [r.guid, r]));
    const keptId = byGuid.get('item-keep')!.id;
    const blockedId = byGuid.get('item-blocked')!.id;
    const keepMissId = byGuid.get('item-keep-miss')!.id;

    expect(byGuid.get('item-keep')!.hidden).toBe(0);
    expect(byGuid.get('item-blocked')!.hidden).toBe(1);
    expect(byGuid.get('item-keep-miss')!.hidden).toBe(1);

    // Verify crawl, AI, ranking, and webhook queues only include the kept article
    const crawlJobs = testDb.db
      .prepare("SELECT payload FROM jobs WHERE type = 'article_crawl'")
      .all() as Array<{ payload: string }>;
    const crawledIds = crawlJobs.map(
      (job) => (JSON.parse(job.payload) as { articleId: string }).articleId,
    );
    expect(crawledIds).toContain(keptId);
    expect(crawledIds).not.toContain(blockedId);
    expect(crawledIds).not.toContain(keepMissId);

    const webhookDeliveries = testDb.db
      .prepare('SELECT payload FROM webhook_deliveries')
      .all() as Array<{ payload: string }>;
    expect(webhookDeliveries).toHaveLength(1);
    expect(webhookDeliveries[0].payload).toContain(keptId);
    expect(webhookDeliveries[0].payload).not.toContain(blockedId);
    expect(webhookDeliveries[0].payload).not.toContain(keepMissId);

    const rankingQueueIds = (
      testDb.db
        .prepare('SELECT article_id FROM ranking_refresh_queue')
        .all() as Array<{ article_id: string }>
    ).map((r) => r.article_id);
    expect(rankingQueueIds).not.toContain(blockedId);
    expect(rankingQueueIds).not.toContain(keepMissId);

    // Verify hide reason resolution
    expect(getArticleHideReason(blockedId, testDb.db)).toBe('filter_rule');
    expect(getArticleHideReason(keepMissId, testDb.db)).toBe('filter_rule');
    const reasonsMap = getArticleHideReasonsMap(
      [keptId, blockedId, keepMissId],
      testDb.db,
    );
    expect(reasonsMap.get(keptId)).toBeNull();
    expect(reasonsMap.get(blockedId)).toBe('filter_rule');
    expect(reasonsMap.get(keepMissId)).toBe('filter_rule');

    // Verify /recovery lists filter_rule items with matched rule text & counts
    const recovery = listRecoveryArticles({ reason: 'filter_rule' });
    expect(recovery.reasonCounts.filter_rule).toBe(2);
    expect(recovery.reasonCounts.actionable).toBe(2);
    expect(recovery.articles).toHaveLength(2);

    const blockedRecovery = recovery.articles.find((a) => a.id === blockedId);
    expect(blockedRecovery?.hideReason).toBe('filter_rule');
    expect(blockedRecovery?.filterRuleType).toBe('block');
    expect(blockedRecovery?.filterRuleMatch).toBe('title:Podcast');

    const keepMissRecovery = recovery.articles.find((a) => a.id === keepMissId);
    expect(keepMissRecovery?.hideReason).toBe('filter_rule');
    expect(keepMissRecovery?.filterRuleType).toBe('keep');
    expect(keepMissRecovery?.filterRuleMatch).toBe('SQLite, Svelte');

    // Restore blocked article -> stays visible and exempt from re-hiding
    applyArticleState({ articleIds: [blockedId], action: 'restore' });
    const restoredRow = testDb.db
      .prepare('SELECT hidden FROM articles WHERE id = ?')
      .get(blockedId) as { hidden: number };
    expect(restoredRow.hidden).toBe(0);

    // Re-evaluating filter rules must NOT re-hide the restored article
    const reHidden = applyFeedFilterRulesToArticles(
      testDb.db,
      feedId,
      [
        {
          id: blockedId,
          title: 'Podcast: SQLite Episode',
          author: 'Host',
          summary: 'Talking about SQLite.',
          url: 'https://example.com/podcast-sqlite',
          categories: ['Audio'],
        },
      ],
      { now: now + 5000 },
    );
    expect(reHidden.size).toBe(0);
    const stillVisibleRow = testDb.db
      .prepare('SELECT hidden FROM articles WHERE id = ?')
      .get(blockedId) as { hidden: number };
    expect(stillVisibleRow.hidden).toBe(0);
  });

  it('exempts saved, read, and positively rated articles from filter-rule auto-hiding', () => {
    const now = Date.now();
    const feedId = insertTestFeed(testDb.db, {
      title: 'Noisy Feed',
      url: 'https://example.com/noisy.xml',
      blockRules: 'Sponsored',
      now,
    });

    const savedId = insertTestArticle(testDb.db, {
      feedId,
      title: 'Sponsored Saved Post',
      saved: 1,
      now,
    });
    const readId = insertTestArticle(testDb.db, {
      feedId,
      title: 'Sponsored Read Post',
      read: 1,
      now,
    });
    const likedId = insertTestArticle(testDb.db, {
      feedId,
      title: 'Sponsored Liked Post',
      thumbsUp: 1,
      now,
    });
    const normalId = insertTestArticle(testDb.db, {
      feedId,
      title: 'Sponsored Unread Post',
      now,
    });

    const hiddenIds = applyFeedFilterRulesToArticles(
      testDb.db,
      feedId,
      [
        { id: savedId, title: 'Sponsored Saved Post' },
        { id: readId, title: 'Sponsored Read Post' },
        { id: likedId, title: 'Sponsored Liked Post' },
        { id: normalId, title: 'Sponsored Unread Post' },
      ],
      { now },
    );

    expect([...hiddenIds]).toEqual([normalId]);
  });

  it('suppresses interactive AI, stale-ready invalidation, midflight commits, and backfill for unsaved filter_rule hides while preserving saved, restored, hide_on_open, and manual summarize flows', async () => {
    const aiRuntime = await import('#lib/server/ai/runtime.ts');
    vi.mocked(aiRuntime.isAiProcessingConfigured).mockReturnValue(true);
    vi.mocked(aiRuntime.isManualAiConfigured).mockReturnValue(true);

    const db = testDb.db;
    const now = Date.now();
    const feedId = insertTestFeed(db, {
      title: 'Filtered AI Feed',
      url: 'https://example.com/filtered-ai.xml',
      blockRules: 'Sponsored',
      now,
    });

    // 1. Unsaved filter_rule auto-hidden article with existing ready AI metadata
    const hiddenId = insertTestArticle(db, {
      feedId,
      title: 'Sponsored Promo Post',
      summary: 'Short teaser',
      content: '<p>Short teaser</p>',
      now,
    });
    const hiddenIds = applyFeedFilterRulesToArticles(
      db,
      feedId,
      [{ id: hiddenId, title: 'Sponsored Promo Post' }],
      { now },
    );
    expect([...hiddenIds]).toEqual([hiddenId]);
    db.prepare(
      `INSERT INTO article_ai_metadata (id, article_id, summary, analysis_status, processed_at, created_at)
       VALUES (?, ?, ?, 'ready', ?, ?)`,
    ).run(
      'meta-fr-hidden',
      hiddenId,
      'Existing ready summary',
      now - 1000,
      now - 1000,
    );

    expect(hasSuppressedAutoHide(hiddenId, db)).toBe(true);
    expect(
      canAnalyzeExistingArticle(hiddenId, { interactive: false, db }),
    ).toBe(false);
    expect(canAnalyzeExistingArticle(hiddenId, { interactive: true, db })).toBe(
      false,
    );
    expect(isArticleEligibleForInteractiveAi(hiddenId, db)).toBe(false);

    // Interactive app_open upgrade saves content but does NOT mark ready AI stale or queue AI
    const upgradeOutcome = applyArticleContentUpgrade(hiddenId, {
      content:
        '<article><p>Full extracted body for a filter-rule auto-hidden sponsored post.</p></article>',
      source: 'app_open',
      now: now + 100,
    });
    expect(upgradeOutcome.status).toBe('upgraded');
    expect(upgradeOutcome.queuedWork).toBe(false);
    expect(
      db
        .prepare(
          'SELECT analysis_status, processed_at FROM article_ai_metadata WHERE article_id = ?',
        )
        .get(hiddenId),
    ).toEqual({
      analysis_status: 'ready',
      processed_at: now - 1000,
    });
    expect(
      db
        .prepare(
          "SELECT COUNT(*) FROM jobs WHERE type = 'ai_process' AND json_extract(payload, '$.articleId') = ?",
        )
        .pluck()
        .get(hiddenId),
    ).toBe(0);

    // Background backfill skips the unsaved filter_rule auto-hidden article
    enqueueAiBackfill({ now: now + 200 });
    expect(
      db
        .prepare(
          "SELECT COUNT(*) FROM jobs WHERE type = 'ai_process' AND json_extract(payload, '$.articleId') = ?",
        )
        .pluck()
        .get(hiddenId),
    ).toBe(0);

    // 2. Midflight non-manual AI commit aborts and settles pending metadata as skipped if filter_rule hides the article mid-analysis
    const midflightId = insertTestArticle(db, {
      feedId,
      title: 'Sponsored Midflight Story',
      summary: 'Substantive summary for midflight analysis.',
      content: '<p>Substantive content body for midflight analysis.</p>',
      now,
    });
    db.prepare(
      `INSERT INTO article_ai_metadata (id, article_id, summary, analysis_status, processed_at, created_at)
       VALUES (?, ?, '', 'pending', NULL, ?)`,
    ).run('meta-fr-midflight', midflightId, now);

    const midflightAnalyze = vi.fn(async () => {
      applyFeedFilterRulesToArticles(
        db,
        feedId,
        [{ id: midflightId, title: 'Sponsored Midflight Story' }],
        { now: now + 300 },
      );
      return {
        summary: 'Should not commit after filter_rule hide',
        topics: ['promo'],
        relevanceScore: 0.7,
      };
    });
    vi.mocked(aiRuntime.getConfiguredAiClient).mockResolvedValue({
      analyzeArticle: midflightAnalyze,
    } as never);

    await processArticle(midflightId, { interactive: false });
    expect(midflightAnalyze).toHaveBeenCalledTimes(1);
    expect(
      db
        .prepare(
          'SELECT analysis_status, summary FROM article_ai_metadata WHERE article_id = ?',
        )
        .get(midflightId),
    ).toEqual({
      analysis_status: 'skipped',
      summary: '',
    });

    // 3. Manual summarize (manual: true) still runs and commits on a filter_rule auto-hidden article
    const manualAnalyze = vi.fn(async () => ({
      summary: 'Manual summary for filter_rule hidden article',
      topics: ['manual'],
      relevanceScore: 0.85,
    }));
    vi.mocked(aiRuntime.getManualAiClient).mockResolvedValue({
      analyzeArticle: manualAnalyze,
    } as never);

    await processArticle(midflightId, { manual: true });
    expect(manualAnalyze).toHaveBeenCalledTimes(1);
    expect(
      db
        .prepare(
          'SELECT analysis_status, summary FROM article_ai_metadata WHERE article_id = ?',
        )
        .get(midflightId),
    ).toEqual({
      analysis_status: 'ready',
      summary: 'Manual summary for filter_rule hidden article',
    });

    // 4. Saved filter_rule auto-hidden article remains eligible and queues interactive AI
    const savedId = insertTestArticle(db, {
      feedId,
      title: 'Sponsored Bookmarked Story',
      summary: 'Short teaser',
      content: '<p>Short teaser</p>',
      hidden: 1,
      saved: 1,
      now,
    });
    db.prepare(
      `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata)
       VALUES (?, ?, 'hide', ?, '{"auto":true,"reason":"filter_rule","rule_type":"block","matched_rule":"Sponsored"}')`,
    ).run('ui-fr-saved', savedId, now);
    expect(canAnalyzeExistingArticle(savedId, { interactive: false, db })).toBe(
      true,
    );
    expect(isArticleEligibleForInteractiveAi(savedId, db)).toBe(true);
    const savedUpgrade = applyArticleContentUpgrade(savedId, {
      content:
        '<article><p>Full extracted body for a saved filter-rule hidden bookmark.</p></article>',
      source: 'app_open',
      now: now + 400,
    });
    expect(savedUpgrade.status).toBe('upgraded');
    expect(savedUpgrade.queuedWork).toBe(true);

    // 5. Restored filter_rule article becomes eligible again
    applyArticleState({ articleIds: [hiddenId], action: 'restore' });
    expect(hasSuppressedAutoHide(hiddenId, db)).toBe(false);
    expect(
      canAnalyzeExistingArticle(hiddenId, { interactive: false, db }),
    ).toBe(true);
    expect(isArticleEligibleForInteractiveAi(hiddenId, db)).toBe(true);

    // 6. hide_on_open unsaved article remains eligible for interactive AI
    const hideOnOpenId = insertTestArticle(db, {
      feedId,
      title: 'Opened Reader Story',
      summary: 'Short teaser',
      content: '<p>Short teaser</p>',
      read: 1,
      hidden: 1,
      saved: 0,
      now,
    });
    db.prepare(
      `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata)
       VALUES (?, ?, 'hide', ?, '{"auto":true,"reason":"hide_on_open"}')`,
    ).run('ui-hoo-elig', hideOnOpenId, now);
    expect(hasSuppressedAutoHide(hideOnOpenId, db)).toBe(false);
    expect(isArticleEligibleForInteractiveAi(hideOnOpenId, db)).toBe(true);
  });

  it('applies global filter rules across feeds with empty per-feed rules, enforces precedence, records rule_scope, and stops hiding once cleared', () => {
    const db = testDb.db;
    const now = Date.now();
    const emptyRulesFeedId = insertTestFeed(db, {
      title: 'General Tech Feed',
      url: 'https://example.com/general-tech.xml',
      now,
    });
    const trustedFeedId = insertTestFeed(db, {
      title: 'Trusted SQLite Feed',
      url: 'https://example.com/trusted-sqlite.xml',
      keepRules: 'SQLite',
      now,
    });
    db.prepare('UPDATE feeds SET fetch_full_text = 1 WHERE id IN (?, ?)').run(
      emptyRulesFeedId,
      trustedFeedId,
    );
    db.prepare(
      `INSERT INTO webhooks (id, name, url, events, secret, enabled, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 1, ?, ?)`,
    ).run(
      'wh-global',
      'Global Ingest Hook',
      'https://hooks.example.com/global-ingest',
      JSON.stringify(['article.ingested']),
      '',
      now,
      now,
    );

    expect(
      applySettingsMutation(GLOBAL_BLOCK_RULES_SETTING_KEY, 'Sponsored\nCrypto')
        .success,
    ).toBe(true);

    // 1. Feed with empty per-feed rules still evaluates global block rules at ingest
    commitFetchedFeedResult({
      feedId: emptyRulesFeedId,
      fetchResult: {
        success: true,
        notModified: false,
        title: 'General Tech Feed',
        description: '',
        items: [
          {
            guid: 'global-blocked-item',
            url: 'https://example.com/sponsored-global',
            title: 'Sponsored Cloud Offer',
            author: 'Partner',
            summary: 'Limited time deal',
            content: '',
            categories: ['Deals'],
            publishedAt: new Date(now - 1000),
          },
          {
            guid: 'global-visible-item',
            url: 'https://example.com/clean-global',
            title: 'Linux Kernel Update',
            author: 'Maintainer',
            summary: 'Performance improvements',
            content: '',
            categories: ['Linux'],
            publishedAt: new Date(now - 2000),
          },
        ],
      },
      now,
    });

    const generalRows = db
      .prepare(
        'SELECT id, guid, hidden FROM articles WHERE feed_id = ? ORDER BY guid ASC',
      )
      .all(emptyRulesFeedId) as Array<{
      id: string;
      guid: string;
      hidden: number;
    }>;
    const generalByGuid = new Map(generalRows.map((r) => [r.guid, r]));
    const globalBlockedId = generalByGuid.get('global-blocked-item')!.id;
    const globalVisibleId = generalByGuid.get('global-visible-item')!.id;

    expect(generalByGuid.get('global-blocked-item')!.hidden).toBe(1);
    expect(generalByGuid.get('global-visible-item')!.hidden).toBe(0);
    expect(hasSuppressedAutoHide(globalBlockedId, db)).toBe(true);

    // Crawl, ranking queue, and webhook deliveries exclude globally hidden item
    const crawledIds = (
      db
        .prepare("SELECT payload FROM jobs WHERE type = 'article_crawl'")
        .all() as Array<{ payload: string }>
    ).map((j) => (JSON.parse(j.payload) as { articleId: string }).articleId);
    expect(crawledIds).toContain(globalVisibleId);
    expect(crawledIds).not.toContain(globalBlockedId);

    const webhookPayloads = (
      db.prepare('SELECT payload FROM webhook_deliveries').all() as Array<{
        payload: string;
      }>
    ).map((row) => row.payload);
    expect(webhookPayloads.some((p) => p.includes(globalVisibleId))).toBe(true);
    expect(webhookPayloads.some((p) => p.includes(globalBlockedId))).toBe(
      false,
    );

    // Hide metadata includes rule_scope: 'global' and /recovery surfaces it
    const hideMetaRow = db
      .prepare(
        "SELECT metadata FROM user_interactions WHERE article_id = ? AND interaction_type = 'hide'",
      )
      .get(globalBlockedId) as { metadata: string };
    expect(JSON.parse(hideMetaRow.metadata)).toEqual({
      auto: true,
      reason: 'filter_rule',
      rule_type: 'block',
      rule_scope: 'global',
      matched_rule: 'Sponsored',
    });

    const recovery = listRecoveryArticles({ reason: 'filter_rule' });
    const recoveredGlobal = recovery.articles.find(
      (a) => a.id === globalBlockedId,
    );
    expect(recoveredGlobal).toMatchObject({
      hideReason: 'filter_rule',
      filterRuleType: 'block',
      filterRuleScope: 'global',
      filterRuleMatch: 'Sponsored',
    });

    // 2. Per-feed keep rule overrides global block rule for matching item
    commitFetchedFeedResult({
      feedId: trustedFeedId,
      fetchResult: {
        success: true,
        notModified: false,
        title: 'Trusted SQLite Feed',
        description: '',
        items: [
          {
            guid: 'override-by-feed-keep',
            url: 'https://example.com/sponsored-sqlite',
            title: 'Sponsored SQLite Benchmarks',
            author: 'SQLite Team',
            summary: 'Benchmarks',
            content: '',
            categories: ['Database'],
            publishedAt: new Date(now - 1000),
          },
        ],
      },
      now: now + 100,
    });
    const overrideRow = db
      .prepare('SELECT hidden FROM articles WHERE guid = ?')
      .get('override-by-feed-keep') as { hidden: number };
    expect(overrideRow.hidden).toBe(0);

    // 3. Global keep rule overrides global block rule when feed has no per-feed rules
    expect(
      applySettingsMutation(GLOBAL_KEEP_RULES_SETTING_KEY, 'Svelte').success,
    ).toBe(true);
    const savedExemptId = insertTestArticle(db, {
      feedId: emptyRulesFeedId,
      title: 'Unrelated Saved Story',
      saved: 1,
      now: now + 200,
    });
    const globalKeepMatchedId = insertTestArticle(db, {
      feedId: emptyRulesFeedId,
      title: 'Sponsored Svelte 5 Guide',
      now: now + 200,
    });
    const globalKeepMissedId = insertTestArticle(db, {
      feedId: emptyRulesFeedId,
      title: 'Regular Database News',
      now: now + 200,
    });

    const hiddenByGlobalKeep = applyFeedFilterRulesToArticles(
      db,
      emptyRulesFeedId,
      [
        { id: savedExemptId, title: 'Unrelated Saved Story' },
        { id: globalKeepMatchedId, title: 'Sponsored Svelte 5 Guide' },
        { id: globalKeepMissedId, title: 'Regular Database News' },
      ],
      { now: now + 200 },
    );
    expect([...hiddenByGlobalKeep]).toEqual([globalKeepMissedId]);

    const keepMissRecovery = listRecoveryArticles({ reason: 'filter_rule' });
    expect(
      keepMissRecovery.articles.find((a) => a.id === globalKeepMissedId),
    ).toMatchObject({
      filterRuleType: 'keep',
      filterRuleScope: 'global',
      filterRuleMatch: 'Svelte',
    });

    // 4. Clearing global rules removes all global filtering on the next batch
    expect(
      applySettingsMutation(
        'global_filter_rules',
        JSON.stringify({ global_block_rules: '', global_keep_rules: '' }),
      ).success,
    ).toBe(true);

    const afterClearId = insertTestArticle(db, {
      feedId: emptyRulesFeedId,
      title: 'Sponsored Post After Clearing Global Rules',
      now: now + 300,
    });
    const hiddenAfterClear = applyFeedFilterRulesToArticles(
      db,
      emptyRulesFeedId,
      [
        {
          id: afterClearId,
          title: 'Sponsored Post After Clearing Global Rules',
        },
      ],
      { now: now + 300 },
    );
    expect(hiddenAfterClear.size).toBe(0);
  });

  it('validates mark_read_rules and auto_save_rules with the shared 4000-character budget', () => {
    const parsed = parseFeedFilterRulesFields(
      {
        mark_read_rules: '  title:patch notes \r\n\n tag:changelog ',
        auto_save_rules: '  tag:security \n author:Jane Doe ',
      },
      { blockRules: 'Sponsored', keepRules: '' },
    );
    expect(parsed).toEqual({
      valid: true,
      blockRulesProvided: false,
      keepRulesProvided: false,
      markReadRulesProvided: true,
      autoSaveRulesProvided: true,
      autoTagRulesProvided: false,
      blockRules: 'Sponsored',
      keepRules: '',
      markReadRules: 'title:patch notes\ntag:changelog',
      autoSaveRules: 'tag:security\nauthor:Jane Doe',
      autoTagRules: '',
    });

    const overBudget = parseFeedFilterRulesFields(
      {
        mark_read_rules: 'm'.repeat(1500),
        auto_save_rules: 's'.repeat(1600),
      },
      { blockRules: 'b'.repeat(1000), keepRules: '' },
    );
    expect(overBudget.valid).toBe(false);
    if (!overBudget.valid) {
      expect(overBudget.field).toBe('auto_save_rules');
      expect(overBudget.error).toContain(String(MAX_FEED_FILTER_RULES_CHARS));
    }

    const badMarkRead = parseFeedFilterRulesFields(
      { mark_read_rules: 42 as unknown as string },
      { blockRules: '', keepRules: '' },
    );
    expect(badMarkRead).toEqual({
      valid: false,
      error: 'mark_read_rules must be text',
      field: 'mark_read_rules',
    });

    const badAutoSave = parseFeedFilterRulesFields(
      { auto_save_rules: ['tag:security'] as unknown as string },
      { blockRules: '', keepRules: '' },
    );
    expect(badAutoSave).toEqual({
      valid: false,
      error: 'auto_save_rules must be text',
      field: 'auto_save_rules',
    });
  });

  it('PATCH /api/feeds/[id] validates, trims, persists, and returns mark_read_rules and auto_save_rules', async () => {
    const now = Date.now();
    const feedId = insertTestFeed(testDb.db, {
      title: 'Action Rules Feed',
      url: 'https://example.com/action-rules-patch.xml',
      now,
    });

    const res = await patchFeed({
      params: { id: feedId },
      locals: { sessionId: 'test-session' },
      request: new Request(`http://localhost/api/feeds/${feedId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          block_rules: '  Sponsored  ',
          keep_rules: '',
          mark_read_rules: '  title:patch notes \r\n\n tag:changelog  ',
          auto_save_rules: '  tag:security \n author:Alice  ',
        }),
      }),
    } as never);
    expect(res.status).toBe(200);
    const payload = (await res.json()) as {
      feed: {
        block_rules: string;
        keep_rules: string;
        mark_read_rules: string;
        auto_save_rules: string;
      };
    };
    expect(payload.feed.block_rules).toBe('Sponsored');
    expect(payload.feed.mark_read_rules).toBe(
      'title:patch notes\ntag:changelog',
    );
    expect(payload.feed.auto_save_rules).toBe('tag:security\nauthor:Alice');

    const badRes = await patchFeed({
      params: { id: feedId },
      locals: { sessionId: 'test-session' },
      request: new Request(`http://localhost/api/feeds/${feedId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mark_read_rules: 'x'.repeat(MAX_FEED_FILTER_RULES_CHARS + 1),
        }),
      }),
    } as never);
    expect(badRes.status).toBe(400);
    const badPayload = (await badRes.json()) as {
      error: string;
      field?: string;
    };
    expect(badPayload.field).toBe('mark_read_rules');
  });

  it('evaluates action rule precedence with auto_save overriding mark_read across feed and global scopes', () => {
    const decisionFeedAutoSave = evaluateCombinedActionFilterRules(
      {
        title: 'Security Patch Notes',
        categories: ['security', 'changelog'],
      },
      {
        feedAutoSaveRules: parseFilterRules('tag:security'),
        globalAutoSaveRules: parseFilterRules('title:security'),
        feedMarkReadRules: parseFilterRules('title:patch notes'),
        globalMarkReadRules: parseFilterRules('tag:changelog'),
      },
    );
    expect(decisionFeedAutoSave).toEqual({
      action: 'auto_save',
      ruleScope: 'feed',
      matchedRule: 'tag:security',
    });

    const decisionGlobalAutoSave = evaluateCombinedActionFilterRules(
      {
        title: 'Security Patch Notes',
        categories: ['security'],
      },
      {
        feedAutoSaveRules: [],
        globalAutoSaveRules: parseFilterRules('tag:security'),
        feedMarkReadRules: parseFilterRules('title:patch notes'),
        globalMarkReadRules: [],
      },
    );
    expect(decisionGlobalAutoSave).toEqual({
      action: 'auto_save',
      ruleScope: 'global',
      matchedRule: 'tag:security',
    });

    const decisionFeedMarkRead = evaluateCombinedActionFilterRules(
      {
        title: 'Minor Patch Notes',
        categories: ['changelog'],
      },
      {
        feedAutoSaveRules: parseFilterRules('tag:security'),
        globalAutoSaveRules: [],
        feedMarkReadRules: parseFilterRules('title:patch notes'),
        globalMarkReadRules: parseFilterRules('tag:changelog'),
      },
    );
    expect(decisionFeedMarkRead).toEqual({
      action: 'mark_read',
      ruleScope: 'feed',
      matchedRule: 'title:patch notes',
    });
  });

  it('applies per-feed and global mark_read_rules and auto_save_rules on ingest with deterministic precedence, searchability, and auto-hide exemption', async () => {
    const db = testDb.db;
    const now = Date.now();
    const feedId = insertTestFeed(db, {
      title: 'Release & Advisory Feed',
      url: 'https://example.com/release-advisory.xml',
      blockRules: 'title:Sponsored',
      markReadRules: 'title:patch notes',
      autoSaveRules: 'tag:security',
      now,
    });

    expect(
      applySettingsMutation(
        GLOBAL_MARK_READ_RULES_SETTING_KEY,
        'author:ReleaseBot',
      ).success,
    ).toBe(true);
    expect(
      applySettingsMutation(
        GLOBAL_AUTO_SAVE_RULES_SETTING_KEY,
        'url:/advisory/',
      ).success,
    ).toBe(true);

    try {
      commitFetchedFeedResult({
        feedId,
        fetchResult: {
          success: true,
          notModified: false,
          title: 'Release & Advisory Feed',
          description: 'Updates',
          items: [
            {
              guid: 'act-1',
              title: 'Sponsored Security Patch Notes',
              url: 'https://example.com/advisory/sponsored',
              author: 'ReleaseBot',
              summary: 'Matches block, auto-save, and mark-read.',
              content: '<p>Matches block, auto-save, and mark-read.</p>',
              categories: ['security'],
              publishedAt: new Date(now),
            },
            {
              guid: 'act-2',
              title: 'Critical Security Patch Notes',
              url: 'https://example.com/security-patch',
              author: 'Security Team',
              summary: 'Matches both feed auto-save and feed mark-read.',
              content: '<p>Critical CVE fix details.</p>',
              categories: ['security'],
              publishedAt: new Date(now),
            },
            {
              guid: 'act-3',
              title: 'Global Advisory Release',
              url: 'https://example.com/advisory/cve-123',
              author: 'ReleaseBot',
              summary: 'Matches global auto-save and global mark-read.',
              content: '<p>Global advisory body.</p>',
              categories: ['ops'],
              publishedAt: new Date(now),
            },
            {
              guid: 'act-4',
              title: 'v1.4.2 Patch Notes',
              url: 'https://example.com/patch-1-4-2',
              author: 'Maintainer',
              summary: 'Routine patch notes for v1.4.2.',
              content: '<p>UniquePatchSearchToken42 fixed minor bugs.</p>',
              categories: ['release'],
              publishedAt: new Date(now),
            },
            {
              guid: 'act-5',
              title: 'Nightly Build Summary',
              url: 'https://example.com/nightly-100',
              author: 'ReleaseBot',
              summary: 'Automated nightly status.',
              content: '<p>GlobalBotSearchToken99 green build.</p>',
              categories: ['ci'],
              publishedAt: new Date(now),
            },
            {
              guid: 'act-6',
              title: 'Deep Dive on SQLite WAL',
              url: 'https://example.com/sqlite-wal',
              author: 'Engineer',
              summary: 'Normal unread story.',
              content: '<p>Normal unread story.</p>',
              categories: ['databases'],
              publishedAt: new Date(now),
            },
          ],
        },
        now,
      });

      const rows = db
        .prepare(
          `SELECT id, guid, hidden, read, read_at, saved, saved_at, state_version
           FROM articles WHERE feed_id = ? ORDER BY guid ASC`,
        )
        .all(feedId) as Array<{
        id: string;
        guid: string;
        hidden: number;
        read: number;
        read_at: number | null;
        saved: number;
        saved_at: number | null;
        state_version: number;
      }>;
      const byGuid = new Map(rows.map((row) => [row.guid, row]));

      // 1. Block rule takes precedence over both auto_save and mark_read
      const blocked = byGuid.get('act-1')!;
      expect(blocked.hidden).toBe(1);
      expect(blocked.saved).toBe(0);
      expect(blocked.read).toBe(0);
      expect(blocked.state_version).toBe(1);

      // 2. Per-feed auto_save overrides per-feed mark_read
      const feedAutoSaved = byGuid.get('act-2')!;
      expect(feedAutoSaved.hidden).toBe(0);
      expect(feedAutoSaved.saved).toBe(1);
      expect(feedAutoSaved.saved_at).toBe(now);
      expect(feedAutoSaved.read).toBe(0);
      expect(feedAutoSaved.read_at).toBeNull();
      expect(feedAutoSaved.state_version).toBe(1);
      expect(isArticleExemptFromAutoHide(feedAutoSaved.id, db)).toBe(true);

      // 3. Global auto_save overrides global mark_read
      const globalAutoSaved = byGuid.get('act-3')!;
      expect(globalAutoSaved.hidden).toBe(0);
      expect(globalAutoSaved.saved).toBe(1);
      expect(globalAutoSaved.saved_at).toBe(now);
      expect(globalAutoSaved.read).toBe(0);
      expect(globalAutoSaved.state_version).toBe(1);
      expect(isArticleExemptFromAutoHide(globalAutoSaved.id, db)).toBe(true);

      // 4. Per-feed mark_read marks read, keeps hidden = 0, stays out of recovery
      const feedMarkRead = byGuid.get('act-4')!;
      expect(feedMarkRead.hidden).toBe(0);
      expect(feedMarkRead.read).toBe(1);
      expect(feedMarkRead.read_at).toBe(now);
      expect(feedMarkRead.saved).toBe(0);
      expect(feedMarkRead.state_version).toBe(1);

      // 5. Global mark_read marks read, keeps hidden = 0
      const globalMarkRead = byGuid.get('act-5')!;
      expect(globalMarkRead.hidden).toBe(0);
      expect(globalMarkRead.read).toBe(1);
      expect(globalMarkRead.read_at).toBe(now);
      expect(globalMarkRead.saved).toBe(0);
      expect(globalMarkRead.state_version).toBe(1);

      // 6. Unmatched article stays unread, unsaved, visible
      const normal = byGuid.get('act-6')!;
      expect(normal.hidden).toBe(0);
      expect(normal.read).toBe(0);
      expect(normal.saved).toBe(0);
      expect(normal.state_version).toBe(0);

      // Verify user_interactions metadata for auto-save and mark-read
      const interactions = db
        .prepare(
          `SELECT article_id, interaction_type, metadata
           FROM user_interactions
           WHERE article_id IN (?, ?, ?, ?)`,
        )
        .all(
          feedAutoSaved.id,
          globalAutoSaved.id,
          feedMarkRead.id,
          globalMarkRead.id,
        ) as Array<{
        article_id: string;
        interaction_type: string;
        metadata: string;
      }>;
      const interactionByArticle = new Map(
        interactions.map((row) => [row.article_id, row]),
      );
      expect(interactionByArticle.get(feedAutoSaved.id)?.interaction_type).toBe(
        'save',
      );
      expect(
        JSON.parse(interactionByArticle.get(feedAutoSaved.id)!.metadata),
      ).toEqual({
        auto: true,
        reason: 'filter_rule',
        rule_type: 'auto_save',
        rule_scope: 'feed',
        matched_rule: 'tag:security',
      });
      expect(
        interactionByArticle.get(globalAutoSaved.id)?.interaction_type,
      ).toBe('save');
      expect(
        JSON.parse(interactionByArticle.get(globalAutoSaved.id)!.metadata),
      ).toEqual({
        auto: true,
        reason: 'filter_rule',
        rule_type: 'auto_save',
        rule_scope: 'global',
        matched_rule: 'url:/advisory/',
      });
      expect(interactionByArticle.get(feedMarkRead.id)?.interaction_type).toBe(
        'read',
      );
      expect(
        JSON.parse(interactionByArticle.get(feedMarkRead.id)!.metadata),
      ).toEqual({
        auto: true,
        reason: 'filter_rule',
        rule_type: 'mark_read',
        rule_scope: 'feed',
        matched_rule: 'title:patch notes',
      });
      expect(
        interactionByArticle.get(globalMarkRead.id)?.interaction_type,
      ).toBe('read');
      expect(
        JSON.parse(interactionByArticle.get(globalMarkRead.id)!.metadata),
      ).toEqual({
        auto: true,
        reason: 'filter_rule',
        rule_type: 'mark_read',
        rule_scope: 'global',
        matched_rule: 'author:ReleaseBot',
      });

      // Recovery queue includes only the blocked item, never mark-read or auto-saved items
      const recovery = listRecoveryArticles({ reason: 'filter_rule' });
      expect(recovery.articles.map((item) => item.id)).toEqual([blocked.id]);

      // Default search includes mark-read articles and excludes filter-hidden articles
      const patchSearch = searchArticles({ query: 'UniquePatchSearchToken42' });
      expect(patchSearch.articles.map((item) => item.id)).toContain(
        feedMarkRead.id,
      );
      const botSearch = searchArticles({ query: 'GlobalBotSearchToken99' });
      expect(botSearch.articles.map((item) => item.id)).toContain(
        globalMarkRead.id,
      );
      const blockedSearch = searchArticles({
        query: 'Sponsored Security Patch Notes',
      });
      expect(blockedSearch.articles.map((item) => item.id)).not.toContain(
        blocked.id,
      );
    } finally {
      applySettingsMutation(
        'global_filter_rules',
        JSON.stringify({
          global_block_rules: '',
          global_keep_rules: '',
          global_mark_read_rules: '',
          global_auto_save_rules: '',
        }),
      );
    }
  });
  it('appends, deduplicates, sanitizes, validates length, and removes mute rules', () => {
    expect(sanitizeMuteRuleValue('  Jane\r\nDoe\nJr.  ')).toBe('Jane Doe Jr.');
    expect(buildMuteFilterRule('author', 'Jane\nDoe')).toBe('author:Jane Doe');
    expect(buildMuteFilterRule('tag', '  \r\n  ')).toBeNull();

    // Appends new author rule and strips embedded line breaks
    const appendedAuthor = appendFeedMuteRule(
      { blockRules: 'Sponsored\n', keepRules: 'SQLite' },
      'author',
      '  Jane\nDoe  ',
    );
    expect(appendedAuthor).toEqual({
      valid: true,
      rule: 'author:Jane Doe',
      added: true,
      blockRules: 'Sponsored\nauthor:Jane Doe',
    });

    // Deduplicates case-insensitively against existing block rules
    const duplicateAuthor = appendFeedMuteRule(
      { blockRules: 'Sponsored\nAUTHOR:  jane doe ', keepRules: '' },
      'author',
      'Jane Doe',
    );
    expect(duplicateAuthor).toEqual({
      valid: true,
      rule: 'author:Jane Doe',
      added: false,
      blockRules: 'Sponsored\nAUTHOR:  jane doe',
    });

    // Rejects empty sanitized values
    const emptyValue = appendFeedMuteRule(
      { blockRules: '', keepRules: '' },
      'tag',
      ' \r\n ',
    );
    expect(emptyValue).toEqual({
      valid: false,
      error: 'Mute value must not be empty.',
      field: 'value',
    });

    // Enforces MAX_FEED_FILTER_RULES_CHARS across combined block_rules + keep_rules
    const nearLimitBlock = 'x'.repeat(MAX_FEED_FILTER_RULES_CHARS - 20);
    const tooLong = appendFeedMuteRule(
      { blockRules: nearLimitBlock, keepRules: 'y'.repeat(15) },
      'tag',
      'Sponsored',
    );
    expect(tooLong.valid).toBe(false);
    if (!tooLong.valid) {
      expect(tooLong.field).toBe('block_rules');
      expect(tooLong.error).toContain(String(MAX_FEED_FILTER_RULES_CHARS));
    }

    const tooLongAcrossAllRules = appendFeedMuteRule(
      {
        blockRules: 'x'.repeat(MAX_FEED_FILTER_RULES_CHARS - 2002),
        keepRules: '',
        markReadRules: 'r'.repeat(1000),
        autoSaveRules: 'a'.repeat(1000),
      },
      'tag',
      'Sponsored',
    );
    expect(tooLongAcrossAllRules.valid).toBe(false);
    if (!tooLongAcrossAllRules.valid) {
      expect(tooLongAcrossAllRules.field).toBe('block_rules');
      expect(tooLongAcrossAllRules.error).toContain(
        String(MAX_FEED_FILTER_RULES_CHARS),
      );
    }

    // Removes only the matching rule line and preserves other rules
    const removed = removeFeedMuteRule(
      'Sponsored\nauthor:Jane Doe\ntag:Crypto',
      'author',
      'jane doe',
    );
    expect(removed).toEqual({
      removed: true,
      rule: 'author:jane doe',
      blockRules: 'Sponsored\ntag:Crypto',
    });

    // Removing a non-existent rule is a safe no-op
    const notFound = removeFeedMuteRule(
      'Sponsored\ntag:Crypto',
      'author',
      'Bob',
    );
    expect(notFound).toEqual({
      removed: false,
      rule: 'author:Bob',
      blockRules: 'Sponsored\ntag:Crypto',
    });
  });

  it('applyFeedMuteRuleToArticles only hides articles matching the target mute rule and ignores unrelated feed or global rules', async () => {
    const { applyFeedMuteRuleToArticles, GLOBAL_BLOCK_RULES_SETTING_KEY } =
      await import('./filter-rules.ts');
    const now = Date.now();
    const feedId = 'feed-targeted-mute';

    testDb.db
      .prepare(
        `INSERT INTO feeds (id, url, title, block_rules, keep_rules, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        feedId,
        'https://targeted.example/rss',
        'Targeted Feed',
        'tag:UnrelatedBlock',
        'title:MustKeep',
        now,
        now,
      );
    testDb.db
      .prepare(
        `INSERT OR REPLACE INTO app_settings (key, value, updated_at)
         VALUES (?, ?, ?)`,
      )
      .run(GLOBAL_BLOCK_RULES_SETTING_KEY, 'title:GlobalBlock', now);

    const insertArticle = testDb.db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, author, categories, read, saved, hidden, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, 0, 0, ?, ?, ?)`,
    );
    insertArticle.run(
      'art-target-author',
      feedId,
      'https://targeted.example/1',
      'MustKeep Target Story',
      'Alice Writer',
      JSON.stringify(['Tech']),
      now,
      now,
      now,
    );
    insertArticle.run(
      'art-unrelated-block',
      feedId,
      'https://targeted.example/2',
      'MustKeep Unrelated Block Story',
      'Bob Writer',
      JSON.stringify(['UnrelatedBlock']),
      now,
      now,
      now,
    );
    insertArticle.run(
      'art-keep-miss',
      feedId,
      'https://targeted.example/3',
      'Other Topic Story',
      'Carol Writer',
      JSON.stringify(['News']),
      now,
      now,
      now,
    );
    insertArticle.run(
      'art-global-block',
      feedId,
      'https://targeted.example/4',
      'GlobalBlock Story',
      'Dave Writer',
      JSON.stringify(['News']),
      now,
      now,
      now,
    );

    const candidates = testDb.db
      .prepare(
        'SELECT id, title, author, summary, url, categories FROM articles WHERE feed_id = ?',
      )
      .all(feedId) as Array<{
      id: string;
      title: string;
      author: string;
      summary: string | null;
      url: string;
      categories: string;
    }>;

    const hiddenIds = applyFeedMuteRuleToArticles(
      testDb.db,
      feedId,
      'author',
      'Alice Writer',
      candidates,
      { now },
    );

    expect([...hiddenIds]).toEqual(['art-target-author']);

    const rows = testDb.db
      .prepare('SELECT id, hidden FROM articles WHERE feed_id = ? ORDER BY id')
      .all(feedId) as Array<{ id: string; hidden: number }>;
    expect(rows).toEqual([
      { id: 'art-global-block', hidden: 0 },
      { id: 'art-keep-miss', hidden: 0 },
      { id: 'art-target-author', hidden: 1 },
      { id: 'art-unrelated-block', hidden: 0 },
    ]);
  });

  it('applyFeedMuteRuleToArticles cancels queued article jobs and settles pending AI metadata while preserving processing, non-matching, and exempt articles', async () => {
    const { applyFeedMuteRuleToArticles } = await import('./filter-rules.ts');
    const db = testDb.db;
    const now = Date.now();
    const feedId = insertTestFeed(db, {
      title: 'Inline Mute Cleanup Feed',
      url: 'https://mute-cleanup.example/rss',
      now,
    });

    const mutedQueuedId = insertTestArticle(db, {
      feedId,
      title: 'Muted Queued Story',
      author: 'Alice Writer',
      now,
    });
    const mutedProcessingId = insertTestArticle(db, {
      feedId,
      title: 'Muted Processing Story',
      author: 'Alice Writer',
      now,
    });
    const nonMatchingId = insertTestArticle(db, {
      feedId,
      title: 'Other Author Story',
      author: 'Bob Writer',
      now,
    });
    const exemptSavedId = insertTestArticle(db, {
      feedId,
      title: 'Saved Exempt Story',
      author: 'Alice Writer',
      saved: 1,
      now,
    });

    const insertMeta = db.prepare(
      `INSERT INTO article_ai_metadata (id, article_id, summary, analysis_status, processed_at, created_at)
       VALUES (?, ?, '', 'pending', NULL, ?)`,
    );
    insertMeta.run('meta-muted-queued', mutedQueuedId, now);
    insertMeta.run('meta-muted-processing', mutedProcessingId, now);
    insertMeta.run('meta-non-matching', nonMatchingId, now);
    insertMeta.run('meta-exempt-saved', exemptSavedId, now);

    const insertJob = db.prepare(
      `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, created_at)
       VALUES (?, ?, ?, ?, 0, 3, ?)`,
    );
    // Queued jobs for mutedQueuedId (all 3 should be deleted)
    insertJob.run(
      'job-mq-crawl',
      'article_crawl',
      'queued',
      JSON.stringify({ articleId: mutedQueuedId }),
      now,
    );
    insertJob.run(
      'job-mq-ai',
      'ai_process',
      'queued',
      JSON.stringify({ articleId: mutedQueuedId }),
      now,
    );
    insertJob.run(
      'job-mq-jev',
      'jev_process',
      'queued',
      JSON.stringify({ articleId: mutedQueuedId }),
      now,
    );

    // Processing jobs for mutedProcessingId (must survive) + queued jev_process (deleted)
    insertJob.run(
      'job-mp-crawl',
      'article_crawl',
      'processing',
      JSON.stringify({ articleId: mutedProcessingId }),
      now,
    );
    insertJob.run(
      'job-mp-ai',
      'ai_process',
      'processing',
      JSON.stringify({ articleId: mutedProcessingId }),
      now,
    );
    insertJob.run(
      'job-mp-jev-queued',
      'jev_process',
      'queued',
      JSON.stringify({ articleId: mutedProcessingId }),
      now,
    );

    // Queued jobs for nonMatchingId and exemptSavedId (must survive)
    insertJob.run(
      'job-nm-crawl',
      'article_crawl',
      'queued',
      JSON.stringify({ articleId: nonMatchingId }),
      now,
    );
    insertJob.run(
      'job-nm-ai',
      'ai_process',
      'queued',
      JSON.stringify({ articleId: nonMatchingId }),
      now,
    );
    insertJob.run(
      'job-ex-crawl',
      'article_crawl',
      'queued',
      JSON.stringify({ articleId: exemptSavedId }),
      now,
    );
    insertJob.run(
      'job-ex-ai',
      'ai_process',
      'queued',
      JSON.stringify({ articleId: exemptSavedId }),
      now,
    );

    const candidates = db
      .prepare(
        'SELECT id, title, author, summary, url, categories FROM articles WHERE feed_id = ?',
      )
      .all(feedId) as Array<{
      id: string;
      title: string;
      author: string;
      summary: string | null;
      url: string;
      categories: string | null;
    }>;

    const hiddenIds = applyFeedMuteRuleToArticles(
      db,
      feedId,
      'author',
      'Alice Writer',
      candidates,
      { now },
    );

    expect([...hiddenIds].sort()).toEqual(
      [mutedProcessingId, mutedQueuedId].sort(),
    );

    const remainingJobIds = (
      db.prepare('SELECT id FROM jobs ORDER BY id').all() as Array<{
        id: string;
      }>
    ).map((r) => r.id);
    expect(remainingJobIds).toEqual([
      'job-ex-ai',
      'job-ex-crawl',
      'job-mp-ai',
      'job-mp-crawl',
      'job-nm-ai',
      'job-nm-crawl',
    ]);

    const metaRows = db
      .prepare(
        'SELECT article_id, analysis_status, processed_at FROM article_ai_metadata ORDER BY id',
      )
      .all() as Array<{
      article_id: string;
      analysis_status: string;
      processed_at: number | null;
    }>;
    expect(metaRows).toEqual([
      {
        article_id: exemptSavedId,
        analysis_status: 'pending',
        processed_at: null,
      },
      {
        article_id: mutedProcessingId,
        analysis_status: 'pending',
        processed_at: null,
      },
      {
        article_id: mutedQueuedId,
        analysis_status: 'skipped',
        processed_at: now,
      },
      {
        article_id: nonMatchingId,
        analysis_status: 'pending',
        processed_at: null,
      },
    ]);
  });

  it('crawlAndSaveArticleFullText settles pending AI metadata when skipping a hidden article', async () => {
    const db = testDb.db;
    const now = Date.now();
    const feedId = insertTestFeed(db, {
      title: 'Hidden Crawl Skip Feed',
      url: 'https://hidden-crawl.example/rss',
      now,
    });
    db.prepare('UPDATE feeds SET fetch_full_text = 1 WHERE id = ?').run(feedId);
    const hiddenArticleId = insertTestArticle(db, {
      feedId,
      title: 'Hidden Pending Story',
      hidden: 1,
      now,
    });
    db.prepare(
      `INSERT INTO article_ai_metadata (id, article_id, summary, analysis_status, processed_at, created_at)
       VALUES (?, ?, '', 'pending', NULL, ?)`,
    ).run('meta-hidden-crawl', hiddenArticleId, now);

    const outcome = await crawlAndSaveArticleFullText(hiddenArticleId, {
      broadcast: false,
      now,
    });

    expect(outcome).toEqual({
      status: 'skipped',
      upgraded: false,
      reason: 'article_hidden',
    });
    expect(
      db
        .prepare(
          'SELECT analysis_status, analysis_error, processed_at FROM article_ai_metadata WHERE article_id = ?',
        )
        .get(hiddenArticleId),
    ).toEqual({
      analysis_status: 'skipped',
      analysis_error: '',
      processed_at: now,
    });
  });

  it('excludes mark_read articles from crawl, AI, and Jev job queues while keeping auto_save and unread articles eligible', async () => {
    const db = testDb.db;
    const now = Date.now();
    const prevJevApiKey = process.env.JEV_API_KEY;
    process.env.JEV_API_KEY = 'jev-test-key-mark-read';

    const { encrypt } = await import('#lib/server/ai/crypto.ts');
    const creds = encrypt(JSON.stringify({ apiKey: 'sk-mark-read-test' }));

    const queuedJobsFor = (articleId: string) =>
      db
        .prepare(
          `SELECT type FROM jobs
           WHERE type IN ('article_crawl', 'ai_process', 'jev_process')
             AND json_extract(payload, '$.articleId') = ?
           ORDER BY type ASC`,
        )
        .pluck()
        .all(articleId) as string[];

    try {
      // 1. Full-text crawl feed (stub articles): crawl queued for auto_save & unread, skipped for mark_read
      const crawlFeedId = insertTestFeed(db, {
        title: 'Crawl Action Gating Feed',
        url: 'https://example.com/action-gating-crawl.xml',
        markReadRules: 'title:Silenced',
        autoSaveRules: 'tag:important',
        now,
      });
      db.prepare('UPDATE feeds SET fetch_full_text = 1 WHERE id = ?').run(
        crawlFeedId,
      );

      commitFetchedFeedResult({
        feedId: crawlFeedId,
        fetchResult: {
          success: true,
          notModified: false,
          title: 'Crawl Action Gating Feed',
          description: 'Crawl gating test',
          items: [
            {
              guid: 'crawl-mark-read',
              title: 'Silenced Routine Stub',
              url: 'https://example.com/crawl-silenced',
              summary: 'Short teaser',
              content: '',
              categories: ['routine'],
              publishedAt: new Date(now),
            },
            {
              guid: 'crawl-auto-save',
              title: 'Silenced Important Stub',
              url: 'https://example.com/crawl-important',
              summary: 'Short teaser',
              content: '',
              categories: ['important'],
              publishedAt: new Date(now),
            },
            {
              guid: 'crawl-unread',
              title: 'Normal Unread Stub',
              url: 'https://example.com/crawl-unread',
              summary: 'Short teaser',
              content: '',
              categories: ['news'],
              publishedAt: new Date(now),
            },
          ],
        },
        now,
      });

      const crawlByTitle = new Map(
        (
          db
            .prepare(
              'SELECT id, title, read, saved, hidden FROM articles WHERE feed_id = ?',
            )
            .all(crawlFeedId) as Array<{
            id: string;
            title: string;
            read: number;
            saved: number;
            hidden: number;
          }>
        ).map((row) => [row.title, row]),
      );
      expect(crawlByTitle.get('Silenced Routine Stub')).toMatchObject({
        read: 1,
        saved: 0,
        hidden: 0,
      });
      expect(
        queuedJobsFor(crawlByTitle.get('Silenced Routine Stub')!.id),
      ).toEqual([]);
      expect(
        queuedJobsFor(crawlByTitle.get('Silenced Important Stub')!.id),
      ).toEqual(['article_crawl']);
      expect(queuedJobsFor(crawlByTitle.get('Normal Unread Stub')!.id)).toEqual(
        ['article_crawl'],
      );

      // 2. AI-enabled non-crawl feed: ai_process queued for auto_save & unread, skipped for mark_read
      db.prepare('DELETE FROM provider_configs').run();
      db.prepare(
        `INSERT INTO provider_configs (id, provider_id, model_id, api_key_encrypted, api_key_nonce, enabled, created_at, updated_at)
         VALUES ('cfg-mark-read', 'openrouter', 'qwen/qwen3-32b', ?, ?, 1, ?, ?)`,
      ).run(creds.encrypted, creds.nonce, now, now);

      const aiFeedId = insertTestFeed(db, {
        title: 'AI Action Gating Feed',
        url: 'https://example.com/action-gating-ai.xml',
        markReadRules: 'title:Silenced',
        autoSaveRules: 'tag:important',
        now,
      });

      commitFetchedFeedResult({
        feedId: aiFeedId,
        fetchResult: {
          success: true,
          notModified: false,
          title: 'AI Action Gating Feed',
          description: 'AI gating test',
          items: [
            {
              guid: 'ai-mark-read',
              title: 'Silenced AI Digest',
              url: 'https://example.com/ai-silenced',
              summary: 'Detailed summary',
              content: '<p>Full body text for AI analysis.</p>',
              categories: ['routine'],
              publishedAt: new Date(now),
            },
            {
              guid: 'ai-auto-save',
              title: 'Silenced Important AI Advisory',
              url: 'https://example.com/ai-important',
              summary: 'Detailed summary',
              content: '<p>Full body text for AI analysis.</p>',
              categories: ['important'],
              publishedAt: new Date(now),
            },
          ],
        },
        now,
      });

      const aiByTitle = new Map(
        (
          db
            .prepare('SELECT id, title FROM articles WHERE feed_id = ?')
            .all(aiFeedId) as Array<{ id: string; title: string }>
        ).map((row) => [row.title, row.id]),
      );
      expect(queuedJobsFor(aiByTitle.get('Silenced AI Digest')!)).toEqual([]);
      expect(
        queuedJobsFor(aiByTitle.get('Silenced Important AI Advisory')!),
      ).toEqual(['ai_process']);

      // 3. Jev-enabled feed without AI: jev_process queued for auto_save & unread, skipped for mark_read
      const aiRuntime = await import('#lib/server/ai/runtime.ts');
      const prevAiConfigured = vi
        .mocked(aiRuntime.isAiProcessingConfigured)
        .getMockImplementation();
      vi.mocked(aiRuntime.isAiProcessingConfigured).mockReturnValue(false);
      try {
        const jevFeedId = insertTestFeed(db, {
          title: 'Jev Action Gating Feed',
          url: 'https://example.com/action-gating-jev.xml',
          markReadRules: 'title:Silenced',
          autoSaveRules: 'tag:important',
          now,
        });

        commitFetchedFeedResult({
          feedId: jevFeedId,
          fetchResult: {
            success: true,
            notModified: false,
            title: 'Jev Action Gating Feed',
            description: 'Jev gating test',
            items: [
              {
                guid: 'jev-mark-read',
                title: 'Silenced Jev Digest',
                url: 'https://example.com/jev-silenced',
                summary: 'Detailed summary',
                content: '<p>Full body text for Jev ranking.</p>',
                categories: ['routine'],
                publishedAt: new Date(now),
              },
              {
                guid: 'jev-auto-save',
                title: 'Silenced Important Jev Advisory',
                url: 'https://example.com/jev-important',
                summary: 'Detailed summary',
                content: '<p>Full body text for Jev ranking.</p>',
                categories: ['important'],
                publishedAt: new Date(now),
              },
            ],
          },
          now,
        });

        const jevByTitle = new Map(
          (
            db
              .prepare('SELECT id, title FROM articles WHERE feed_id = ?')
              .all(jevFeedId) as Array<{ id: string; title: string }>
          ).map((row) => [row.title, row.id]),
        );
        expect(queuedJobsFor(jevByTitle.get('Silenced Jev Digest')!)).toEqual(
          [],
        );
        expect(
          queuedJobsFor(jevByTitle.get('Silenced Important Jev Advisory')!),
        ).toEqual(['jev_process']);
      } finally {
        if (prevAiConfigured) {
          vi.mocked(aiRuntime.isAiProcessingConfigured).mockImplementation(
            prevAiConfigured,
          );
        } else {
          vi.mocked(aiRuntime.isAiProcessingConfigured).mockReset();
        }
      }
    } finally {
      if (prevJevApiKey === undefined) {
        delete process.env.JEV_API_KEY;
      } else {
        process.env.JEV_API_KEY = prevJevApiKey;
      }
    }
  });

  it('validates auto_tag_rules syntax, tag constraints, and shared 4000-character budget via PATCH /api/feeds/[id]', async () => {
    const db = testDb.db;
    const { PATCH } = await import('../../../routes/api/feeds/[id]/+server.ts');
    const feedId = insertTestFeed(db, {
      title: 'Security Engineering',
      url: 'https://example.com/sec-eng.xml',
    });

    const validRes = await PATCH({
      params: { id: feedId },
      request: new Request(`http://localhost/api/feeds/${feedId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          auto_tag_rules:
            '  security <= tag:cve \r\n\n must-read <= author:Jane Doe  ',
        }),
      }),
      locals: { sessionId: 'sess-1' },
    } as Parameters<typeof PATCH>[0]);
    expect(validRes.status).toBe(200);
    const validPayload = (await validRes.json()) as {
      feed: { auto_tag_rules: string };
    };
    expect(validPayload.feed.auto_tag_rules).toBe(
      'security <= tag:cve\nmust-read <= author:Jane Doe',
    );

    const invalidCases = [
      'missing-separator-rule',
      '<= title:no tag',
      `${'t'.repeat(51)} <= title:too long tag`,
      'security <=   ',
      'security <= tag:   ',
    ];
    for (const badRules of invalidCases) {
      const badRes = await PATCH({
        params: { id: feedId },
        request: new Request(`http://localhost/api/feeds/${feedId}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ auto_tag_rules: badRules }),
        }),
        locals: { sessionId: 'sess-1' },
      } as Parameters<typeof PATCH>[0]);
      expect(badRes.status).toBe(400);
      expect(await badRes.json()).toMatchObject({
        field: 'auto_tag_rules',
      });
    }

    const overBudget = parseFeedFilterRulesFields(
      {
        auto_tag_rules: `security <= ${'x'.repeat(2500)}`,
      },
      {
        blockRules: 'b'.repeat(1600),
        keepRules: '',
      },
    );
    expect(overBudget.valid).toBe(false);
    if (!overBudget.valid) {
      expect(overBudget.field).toBe('auto_tag_rules');
      expect(overBudget.error).toContain(String(MAX_FEED_FILTER_RULES_CHARS));
    }
  });

  it('applies per-feed and global auto_tag_rules during ingestFeed, skips hidden items, combines with auto-save/mark-read, deduplicates case-insensitively, and enforces MAX_ARTICLE_TAGS_PER_ARTICLE', async () => {
    const db = testDb.db;
    const now = Date.now();
    const feedId = insertTestFeed(db, {
      title: 'Auto-Tag Feed',
      url: 'https://example.com/auto-tag.xml',
      blockRules: 'title:Sponsored',
      autoSaveRules: 'tag:cve',
      markReadRules: 'title:Digest',
      autoTagRules: [
        'security <= tag:cve',
        'SECURITY <= title:Advisory',
        'digest <= title:Digest',
      ].join('\n'),
    });

    db.prepare(
      'INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)',
    ).run(
      GLOBAL_AUTO_TAG_RULES_SETTING_KEY,
      ['must-read <= author:Jane Doe', 'Security <= url:/advisory'].join('\n'),
      now,
    );

    commitFetchedFeedResult({
      feedId,
      fetchResult: {
        success: true,
        notModified: false,
        title: 'Auto-Tag Feed',
        description: 'Auto-tag test feed',
        items: [
          {
            guid: 'tag-1',
            title: 'Sponsored CVE Advisory',
            url: 'https://example.com/advisory/sponsored',
            author: 'Jane Doe',
            summary: 'Hidden item should not be tagged',
            content: '<p>Hidden item</p>',
            categories: ['cve'],
            publishedAt: new Date(now),
          },
          {
            guid: 'tag-2',
            title: 'Critical Advisory for OpenSSL',
            url: 'https://example.com/advisory/2',
            author: 'Jane Doe',
            summary: 'Important security release',
            content: '<p>Security release</p>',
            categories: ['cve'],
            publishedAt: new Date(now - 1000),
          },
          {
            guid: 'tag-3',
            title: 'Weekly Digest',
            url: 'https://example.com/digest/3',
            author: 'Bob',
            summary: 'Weekly summary',
            content: '<p>Weekly summary</p>',
            categories: [],
            publishedAt: new Date(now - 2000),
          },
        ],
      },
      now,
    });

    const rows = db
      .prepare(
        'SELECT id, title, hidden, saved, read FROM articles WHERE feed_id = ?',
      )
      .all(feedId) as Array<{
      id: string;
      title: string;
      hidden: number;
      saved: number;
      read: number;
    }>;
    const byTitle = new Map(rows.map((r) => [r.title, r]));

    const readTags = (articleId: string) =>
      (
        db
          .prepare(
            'SELECT tag FROM article_tags WHERE article_id = ? ORDER BY created_at ASC, tag ASC',
          )
          .all(articleId) as Array<{ tag: string }>
      ).map((r) => r.tag);

    // 1. Blocked article is hidden and receives zero auto-tags
    const hiddenArticle = byTitle.get('Sponsored CVE Advisory')!;
    expect(hiddenArticle.hidden).toBe(1);
    expect(readTags(hiddenArticle.id)).toEqual([]);

    // 2. Visible article receives BOTH auto-save and deduplicated feed+global tags
    const savedArticle = byTitle.get('Critical Advisory for OpenSSL')!;
    expect(savedArticle.hidden).toBe(0);
    expect(savedArticle.saved).toBe(1);
    expect(readTags(savedArticle.id)).toEqual(['security', 'must-read']);

    // 3. Visible article receives BOTH mark-read and auto-tag
    const readArticle = byTitle.get('Weekly Digest')!;
    expect(readArticle.hidden).toBe(0);
    expect(readArticle.read).toBe(1);
    expect(readTags(readArticle.id)).toEqual(['digest']);

    // 4. Enforce MAX_ARTICLE_TAGS_PER_ARTICLE (20) without failing ingestion or rolling back auto-save
    const capRules = Array.from(
      { length: 25 },
      (_, idx) => `tag-${idx + 1} <= title:CapTest`,
    ).join('\n');
    const capFeedId = insertTestFeed(db, {
      title: 'Cap Feed',
      url: 'https://example.com/cap.xml',
      autoSaveRules: 'title:CapTest',
      autoTagRules: capRules,
    });

    commitFetchedFeedResult({
      feedId: capFeedId,
      fetchResult: {
        success: true,
        notModified: false,
        title: 'Cap Feed',
        description: 'Cap test feed',
        items: [
          {
            guid: 'cap-1',
            title: 'CapTest Overflow Article',
            url: 'https://example.com/cap/1',
            summary: 'Triggers 25 auto-tag rules',
            content: '<p>Triggers 25 auto-tag rules</p>',
            categories: [],
            publishedAt: new Date(now),
          },
        ],
      },
      now,
    });

    const capArticle = db
      .prepare('SELECT id, saved FROM articles WHERE feed_id = ?')
      .get(capFeedId) as { id: string; saved: number };
    expect(capArticle.saved).toBe(1);
    expect(readTags(capArticle.id)).toHaveLength(20);
  });
});
