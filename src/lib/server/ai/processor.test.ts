import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import {
  createTestDb,
  insertTestArticle,
  insertTestFeed,
  type TestDbHandle,
} from '#lib/server/db/test-db.ts';

vi.mock('./runtime', () => ({
  isAiProcessingConfigured: vi.fn(() => true),
  getConfiguredAiModelScope: vi.fn(() => ({
    providerId: '',
    modelId: '',
    customBaseUrl: '',
  })),
  getConfiguredAiClient: vi.fn(async () => ({
    analyzeArticle: async () => ({
      summary: 'Enriched summary',
      relevanceScore: 0.8,
    }),
  })),
}));
vi.mock('./jev', () => ({ isRankingProviderConfigured: () => true }));

describe('article enrichment', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-ai-processor-');
  });

  beforeEach(async () => {
    testDb.reset();
    testDb.db
      .prepare("DELETE FROM app_settings WHERE key = 'ai_config_revision'")
      .run();
    const { resetInMemoryPromptSnapshots } = await import('./prompt-snapshots');
    resetInMemoryPromptSnapshots();
    const runtime = await import('./runtime');
    vi.mocked(runtime.isAiProcessingConfigured).mockReturnValue(true);
    vi.mocked(runtime.getConfiguredAiModelScope).mockReturnValue({
      providerId: '',
      modelId: '',
      customBaseUrl: '',
    });
    vi.mocked(runtime.getConfiguredAiClient).mockImplementation(
      async () =>
        ({
          analyzeArticle: async () => ({
            summary: 'Enriched summary',
            relevanceScore: 0.8,
          }),
        }) as never,
    );
  });

  afterAll(() => {
    testDb.cleanup();
  });

  it('commits score refresh intent even when all ranking jobs are occupied', async () => {
    const { processArticle } = await import('./processor');
    const db = testDb.db;
    const now = Date.now();

    insertTestFeed(db, { id: 'feed', url: 'https://example.com/feed', now });
    insertTestArticle(db, {
      id: 'story',
      feedId: 'feed',
      url: 'https://example.com/story',
      title: 'Story',
      content: 'Now has full text',
      jevScore: 0.6,
      now,
    });
    const enqueue = db.prepare(
      "INSERT INTO jobs (id, type, status, payload, created_at) VALUES (?, 'jev_process', 'queued', '{}', ?)",
    );
    for (let index = 1; index <= 4; index += 1)
      enqueue.run(`job-${index}`, now);

    await processArticle('story');

    expect(
      db.prepare('SELECT article_id FROM ranking_refresh_queue').pluck().all(),
    ).toEqual(['story']);
    expect(
      db
        .prepare(
          "SELECT summary FROM article_ai_metadata WHERE article_id = 'story'",
        )
        .pluck()
        .get(),
    ).toBe('Enriched summary');
    expect(
      db
        .prepare("SELECT jev_score FROM articles WHERE id = 'story'")
        .pluck()
        .get(),
    ).toBeNull();
    expect(
      db
        .prepare("SELECT COUNT(*) FROM jobs WHERE type = 'jev_process'")
        .pluck()
        .get(),
    ).toBe(4);
  });

  it('reuses canonical URL AI metadata, skips hidden items, and aborts commit when paused mid-flight', async () => {
    const { getConfiguredAiClient, isAiProcessingConfigured } =
      await import('./runtime');
    const { processArticle } = await import('./processor');
    const db = testDb.db;
    const now = Date.now();

    insertTestFeed(db, { id: 'feed-a', url: 'https://example.com/a', now });
    insertTestFeed(db, { id: 'feed-b', url: 'https://example.com/b', now });
    insertTestArticle(db, {
      id: 'orig',
      feedId: 'feed-a',
      url: 'https://shared.example/story',
      title: 'Story',
      content: 'Full body text',
      now,
    });
    insertTestArticle(db, {
      id: 'copy',
      feedId: 'feed-b',
      url: 'https://shared.example/story',
      title: '  <h1>story</h1>  ',
      content: '<p>Full body text</p>',
      now,
    });
    insertTestArticle(db, {
      id: 'hidden-item',
      feedId: 'feed-a',
      url: 'https://hidden.example/story',
      title: 'Hidden',
      content: 'Full body text',
      hidden: true,
      now,
    });
    insertTestArticle(db, {
      id: 'paused-item',
      feedId: 'feed-a',
      url: 'https://paused.example/story',
      title: 'Paused',
      content: 'Full body text',
      now,
    });
    db.prepare(
      `INSERT INTO article_ai_metadata
       (id, article_id, summary, topics, entities, content_type, ai_relevance_score, novelty_score, quality_score, signals, analysis_status, processed_at, created_at)
       VALUES ('meta-orig', 'orig', 'Cached summary', '["ai"]', '[]', 'news', 0.9, 0.8, 0.8, '["primary_source"]', 'ready', ?, ?)`,
    ).run(now, now);

    const analyzeMock = vi.fn(async () => {
      vi.mocked(isAiProcessingConfigured).mockReturnValue(false);
      return { summary: 'Should not persist', relevanceScore: 0.7 };
    });
    vi.mocked(getConfiguredAiClient).mockResolvedValue({
      analyzeArticle: analyzeMock,
    } as never);

    const reused = await processArticle('copy');
    expect(reused).toEqual({ cached: true });
    expect(analyzeMock).not.toHaveBeenCalled();
    expect(
      db
        .prepare(
          "SELECT summary FROM article_ai_metadata WHERE article_id = 'copy'",
        )
        .pluck()
        .get(),
    ).toBe('Cached summary');

    await processArticle('hidden-item');
    expect(analyzeMock).not.toHaveBeenCalled();

    await processArticle('paused-item');
    expect(analyzeMock).toHaveBeenCalledOnce();
    expect(
      db
        .prepare(
          "SELECT COUNT(*) FROM article_ai_metadata WHERE article_id = 'paused-item'",
        )
        .pluck()
        .get(),
    ).toBe(0);
    vi.mocked(isAiProcessingConfigured).mockReturnValue(true);
  });

  it('reuses normalized title + long content matches, respects recency tie-breaking, and uses index searches in EXPLAIN QUERY PLAN', async () => {
    const { getConfiguredAiClient } = await import('./runtime');
    const { buildReusableAnalysisQuery, processArticle } =
      await import('./processor');
    const db = testDb.db;
    const now = Date.now();
    const longBody = `${'Detailed investigative report body. '.repeat(4)}end`;
    const shortBody = 'Short blurb under 100 characters.';

    insertTestFeed(db, { id: 'feed-1', url: 'https://example.com/1', now });
    insertTestFeed(db, { id: 'feed-2', url: 'https://example.com/2', now });
    insertTestFeed(db, { id: 'feed-3', url: 'https://example.com/3', now });
    insertTestFeed(db, { id: 'feed-4', url: 'https://example.com/4', now });
    insertTestFeed(db, { id: 'feed-5', url: 'https://example.com/5', now });

    // Older URL match vs newer normalized-title + content match vs tied created_at URL-branch winner (and a newer failed row to ignore)
    insertTestArticle(db, {
      id: 'older-url-hit',
      feedId: 'feed-1',
      url: 'https://syndicated.example/item',
      title: 'Breaking: Édition Report',
      content: longBody,
      now: now - 5_000,
    });
    insertTestArticle(db, {
      id: 'newer-title-content-hit',
      feedId: 'feed-2',
      url: 'https://mirror.example/item-v2',
      title: '  <h1>breaking: édition report</h1>  ',
      content: `<article>${longBody}</article>`,
      now: now - 2_000,
    });
    insertTestArticle(db, {
      id: 'tie-created-winner',
      feedId: 'feed-4',
      guid: 'guid-tie-winner',
      url: 'https://syndicated.example/item',
      title: '<h2>Breaking: Édition Report</h2>',
      content: `<div>${longBody}</div>`,
      now: now - 1_000,
    });
    insertTestArticle(db, {
      id: 'failed-newest',
      feedId: 'feed-5',
      guid: 'guid-failed-newest',
      url: 'https://syndicated.example/item',
      title: 'breaking: édition report',
      content: longBody,
      now,
    });
    insertTestArticle(db, {
      id: 'candidate-union',
      feedId: 'feed-3',
      guid: 'guid-candidate-union',
      url: 'https://syndicated.example/item',
      title: 'breaking: édition report',
      content: longBody,
      now,
    });
    insertTestArticle(db, {
      id: 'title-only-candidate',
      feedId: 'feed-1',
      url: 'https://unique-url.example/story',
      title: 'breaking: édition report',
      content: longBody,
      now,
    });
    insertTestArticle(db, {
      id: 'short-source',
      feedId: 'feed-1',
      url: 'https://short-a.example/item',
      title: 'Short Shared Title',
      content: shortBody,
      now,
    });
    insertTestArticle(db, {
      id: 'short-candidate',
      feedId: 'feed-2',
      url: 'https://short-b.example/item',
      title: '  short shared title ',
      content: shortBody,
      now,
    });

    const insertMeta = db.prepare(
      `INSERT INTO article_ai_metadata
       (id, article_id, summary, topics, entities, content_type, ai_relevance_score, novelty_score, quality_score, signals, analysis_status, processed_at, created_at)
       VALUES (?, ?, ?, '["tech"]', '[]', 'analysis', 0.85, 0.7, 0.9, '["depth"]', ?, ?, ?)`,
    );
    insertMeta.run(
      'meta-older-url',
      'older-url-hit',
      'Older URL summary',
      'ready',
      now - 5_000,
      now - 5_000,
    );
    insertMeta.run(
      'meta-newer-title',
      'newer-title-content-hit',
      'Newer title+content summary',
      'ready',
      now - 2_000,
      now - 2_000,
    );
    // Same processed_at as newer-title-content-hit, but newer created_at -> wins tie-break
    insertMeta.run(
      'meta-tie-created',
      'tie-created-winner',
      'Tie-break created_at summary',
      'ready',
      now - 2_000,
      now - 1_000,
    );
    insertMeta.run(
      'meta-failed-newest',
      'failed-newest',
      'Failed summary should not be reused',
      'failed',
      now,
      now,
    );
    insertMeta.run(
      'meta-short-source',
      'short-source',
      'Short content summary',
      'ready',
      now,
      now,
    );
    // Pre-existing self row on short-candidate must be excluded via a.id != ?
    insertMeta.run(
      'meta-short-self',
      'short-candidate',
      'Self summary should not match itself',
      'ready',
      now,
      now,
    );

    const analyzeMock = vi.fn(async () => ({
      summary: 'Fresh LLM summary',
      relevanceScore: 0.6,
    }));
    vi.mocked(getConfiguredAiClient).mockResolvedValue({
      analyzeArticle: analyzeMock,
    } as never);

    // 1. Title + long content hit across distinct URLs
    const titleHit = await processArticle('title-only-candidate');
    expect(titleHit).toEqual({ cached: true });
    expect(
      db
        .prepare(
          "SELECT summary FROM article_ai_metadata WHERE article_id = 'title-only-candidate'",
        )
        .pluck()
        .get(),
    ).toBe('Newer title+content summary');
    expect(analyzeMock).not.toHaveBeenCalled();

    // Update title-only-candidate processed_at back so tie-created-winner remains the newest ready match for candidate-union
    db.prepare(
      "UPDATE article_ai_metadata SET processed_at = ?, created_at = ? WHERE article_id = 'title-only-candidate'",
    ).run(now - 3_000, now - 3_000);

    // 2. Recency tie-breaking across URL and title+content UNION ALL branches
    const unionHit = await processArticle('candidate-union');
    expect(unionHit).toEqual({ cached: true });
    expect(
      db
        .prepare(
          "SELECT summary FROM article_ai_metadata WHERE article_id = 'candidate-union'",
        )
        .pluck()
        .get(),
    ).toBe('Tie-break created_at summary');
    expect(analyzeMock).not.toHaveBeenCalled();

    // 3. Short content (<= 100 trimmed chars) skips title+content branch and excludes self-matches
    const shortResult = await processArticle('short-candidate');
    expect(shortResult).toBeUndefined();
    expect(analyzeMock).toHaveBeenCalledOnce();
    expect(
      db
        .prepare(
          "SELECT summary FROM article_ai_metadata WHERE article_id = 'short-candidate'",
        )
        .pluck()
        .get(),
    ).toBe('Fresh LLM summary');

    // 4. Verify EXPLAIN QUERY PLAN uses indexed B-tree SEARCH and zero full-table SCANs
    const urlOnlyQuery = buildReusableAnalysisQuery('short-candidate', {
      url: 'https://short-b.example/item',
      title: 'Short Shared Title',
      content: shortBody,
    });
    const urlOnlyPlan = (
      db
        .prepare(`EXPLAIN QUERY PLAN ${urlOnlyQuery.sql}`)
        .all(...urlOnlyQuery.params) as Array<{ detail: string }>
    ).map((row) => row.detail);
    expect(
      urlOnlyPlan.some((d) =>
        d.includes('SEARCH a USING INDEX idx_articles_url'),
      ),
    ).toBe(true);
    expect(urlOnlyPlan.some((d) => d.startsWith('SCAN '))).toBe(false);

    const emptyUrlShortQuery = buildReusableAnalysisQuery('short-candidate', {
      url: '',
      title: 'Short Shared Title',
      content: shortBody,
    });
    expect(emptyUrlShortQuery).toEqual({ sql: '', params: [] });

    const titleOnlyQuery = buildReusableAnalysisQuery('title-only-candidate', {
      url: '',
      title: 'breaking: édition report',
      content: longBody,
    });
    const titleOnlyPlan = (
      db
        .prepare(`EXPLAIN QUERY PLAN ${titleOnlyQuery.sql}`)
        .all(...titleOnlyQuery.params) as Array<{ detail: string }>
    ).map((row) => row.detail);
    expect(
      titleOnlyPlan.some((d) =>
        d.includes('SEARCH a USING INDEX idx_articles_normalized_title'),
      ),
    ).toBe(true);
    expect(titleOnlyPlan.some((d) => d.startsWith('SCAN '))).toBe(false);

    const unionQuery = buildReusableAnalysisQuery('candidate-union', {
      url: 'https://syndicated.example/item',
      title: 'breaking: édition report',
      content: longBody,
    });
    const unionPlan = (
      db
        .prepare(`EXPLAIN QUERY PLAN ${unionQuery.sql}`)
        .all(...unionQuery.params) as Array<{ detail: string }>
    ).map((row) => row.detail);
    expect(
      unionPlan.some((d) =>
        d.includes('SEARCH a USING INDEX idx_articles_url'),
      ),
    ).toBe(true);
    expect(
      unionPlan.some((d) =>
        d.includes('SEARCH a USING INDEX idx_articles_normalized_title'),
      ),
    ).toBe(true);
    expect(unionPlan.some((d) => d.startsWith('SCAN '))).toBe(false);

    const failuresPlan = (
      db
        .prepare(
          `EXPLAIN QUERY PLAN
           SELECT am.article_id
           FROM article_ai_metadata am
           WHERE am.analysis_status IN ('failed', 'skipped')
           ORDER BY COALESCE(am.processed_at, am.created_at) DESC
           LIMIT 12`,
        )
        .all() as Array<{ detail: string }>
    ).map((row) => row.detail);
    expect(
      failuresPlan.some((d) =>
        d.includes('idx_article_ai_metadata_status_recency'),
      ),
    ).toBe(true);
    expect(failuresPlan.some((d) => d.startsWith('SCAN '))).toBe(false);
  });

  it('does not re-auto-hide restored, thumbs-upped, or saved articles and bumps state_version on auto-hide', async () => {
    const { getConfiguredAiClient } = await import('./runtime');
    const { processArticle } = await import('./processor');
    const db = testDb.db;
    const now = Date.now();

    vi.mocked(getConfiguredAiClient).mockResolvedValue({
      analyzeArticle: async () => ({
        summary: 'Obituary coverage',
        topics: ['obituary'],
        contentType: 'obituary',
        relevanceScore: 0.1,
      }),
    } as never);

    insertTestFeed(db, {
      id: 'feed-guard',
      url: 'https://example.com/guard',
      now,
    });
    insertTestArticle(db, {
      id: 'restored-item',
      feedId: 'feed-guard',
      url: 'https://example.com/r',
      title: 'Restored',
      content: 'Obituary body text',
      stateVersion: 2,
      now,
    });
    insertTestArticle(db, {
      id: 'liked-item',
      feedId: 'feed-guard',
      url: 'https://example.com/l',
      title: 'Liked',
      content: 'Obituary body text',
      thumbsUp: true,
      stateVersion: 1,
      now,
    });
    insertTestArticle(db, {
      id: 'read-item',
      feedId: 'feed-guard',
      url: 'https://example.com/read-exempt',
      title: 'Read Exempt',
      content: 'Obituary body text',
      read: true,
      stateVersion: 3,
      now,
    });
    insertTestArticle(db, {
      id: 'fresh-item',
      feedId: 'feed-guard',
      url: 'https://example.com/f',
      title: 'Fresh',
      content: 'Obituary body text',
      now,
    });
    db.prepare(
      'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
    ).run('i-restore', 'restored-item', 'restore', now, '{}');
    db.prepare(
      'INSERT INTO user_preference_memory (id, label, type, polarity, strength, evidence_count, last_reinforced, explanation, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'neg-obit',
      'negative_filter:obituary',
      'negative_filter',
      'negative',
      1.0,
      4,
      now,
      '',
      now,
    );

    await processArticle('restored-item');
    await processArticle('liked-item');
    await processArticle('read-item');
    await processArticle('fresh-item');

    expect(
      db
        .prepare('SELECT hidden, state_version FROM articles WHERE id = ?')
        .get('restored-item'),
    ).toEqual({ hidden: 0, state_version: 2 });
    expect(
      db
        .prepare('SELECT hidden, state_version FROM articles WHERE id = ?')
        .get('liked-item'),
    ).toEqual({ hidden: 0, state_version: 1 });
    expect(
      db
        .prepare('SELECT hidden, state_version FROM articles WHERE id = ?')
        .get('read-item'),
    ).toEqual({ hidden: 0, state_version: 3 });
    expect(
      db
        .prepare('SELECT hidden, state_version FROM articles WHERE id = ?')
        .get('fresh-item'),
    ).toEqual({ hidden: 1, state_version: 1 });
  });

  it('skips articles in paused feeds or cleared articles before calling LLM and before committing', async () => {
    const { getConfiguredAiClient } = await import('./runtime');
    const { processArticle } = await import('./processor');
    const db = testDb.db;
    const now = Date.now();

    insertTestFeed(db, {
      id: 'feed-paused',
      url: 'https://example.com/paused',
      enabled: false,
      now,
    });
    insertTestFeed(db, {
      id: 'feed-active',
      url: 'https://example.com/active',
      enabled: true,
      now,
    });
    insertTestArticle(db, {
      id: 'paused-feed-art',
      feedId: 'feed-paused',
      url: 'https://example.com/pf',
      title: 'Paused Feed Story',
      content: 'Readable body text',
      now,
    });
    insertTestArticle(db, {
      id: 'cleared-art',
      feedId: 'feed-active',
      url: 'https://example.com/cl',
      title: 'Cleared Story',
      content: 'Readable body text',
      clearedAt: now,
      now,
    });
    insertTestArticle(db, {
      id: 'cleared-midflight',
      feedId: 'feed-active',
      url: 'https://example.com/cm',
      title: 'Cleared Midflight',
      content: 'Readable body text',
      now,
    });

    const analyzeMock = vi.fn(async () => {
      db.prepare('UPDATE articles SET cleared_at = ? WHERE id = ?').run(
        now,
        'cleared-midflight',
      );
      return { summary: 'Should not commit', relevanceScore: 0.9 };
    });
    vi.mocked(getConfiguredAiClient).mockResolvedValue({
      analyzeArticle: analyzeMock,
    } as never);

    await processArticle('paused-feed-art');
    await processArticle('cleared-art');
    expect(analyzeMock).not.toHaveBeenCalled();

    await processArticle('cleared-midflight');
    expect(analyzeMock).toHaveBeenCalledOnce();
    expect(
      db
        .prepare(
          "SELECT COUNT(*) FROM article_ai_metadata WHERE article_id = 'cleared-midflight'",
        )
        .pluck()
        .get(),
    ).toBe(0);
  });

  it('analyzes hide_on_open articles only when missing ready metadata and exempts read=1 rows from auto-hide', async () => {
    const { getConfiguredAiClient } = await import('./runtime');
    const { processArticle } = await import('./processor');
    const { applySettingsMutation } = await import('#lib/server/settings.ts');
    const db = testDb.db;
    const now = Date.now();

    applySettingsMutation('auto_hide_low_affinity', 'true');
    applySettingsMutation('auto_hide_threshold', '0.9');

    insertTestFeed(db, {
      id: 'feed-hide-open',
      url: 'https://example.com/hide-open',
      enabled: true,
      now,
    });

    // 1. Unanalyzed hide_on_open article: runs once, gets ready metadata, and is NOT auto-hidden
    insertTestArticle(db, {
      id: 'hide-open-missing-ai',
      feedId: 'feed-hide-open',
      url: 'https://example.com/hide-open-1',
      title: 'Hide On Open Missing AI',
      content: 'Full readable body extracted on open',
      read: true,
      hidden: true,
      now,
    });
    db.prepare(
      `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata)
       VALUES
         ('int-open-1', 'hide-open-missing-ai', 'open', ?, '{}'),
         ('int-auto-hide-1', 'hide-open-missing-ai', 'hide', ?, '{"auto":true,"reason":"hide_on_open"}')`,
    ).run(now, now);

    // 2. hide_on_open article that already has ready AI metadata: skipped
    insertTestArticle(db, {
      id: 'hide-open-ready-ai',
      feedId: 'feed-hide-open',
      url: 'https://example.com/hide-open-2',
      title: 'Hide On Open Ready AI',
      content: 'Full readable body extracted on open',
      read: true,
      hidden: true,
      now,
    });
    db.prepare(
      `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata)
       VALUES
         ('int-open-2', 'hide-open-ready-ai', 'open', ?, '{}'),
         ('int-auto-hide-2', 'hide-open-ready-ai', 'hide', ?, '{"auto":true,"reason":"hide_on_open"}')`,
    ).run(now, now);
    db.prepare(
      `INSERT INTO article_ai_metadata
         (id, article_id, summary, topics, entities, ai_relevance_score, analysis_status, processed_at, created_at)
       VALUES ('meta-ready-1', 'hide-open-ready-ai', 'Existing ready summary', '["tech"]', '["Svelte"]', 0.72, 'ready', ?, ?)`,
    ).run(now, now);

    // 3. Explicit manual hide on read article without AI metadata: skipped
    insertTestArticle(db, {
      id: 'manual-hide-read',
      feedId: 'feed-hide-open',
      url: 'https://example.com/manual-hide',
      title: 'Manual Hide Read',
      content: 'Full readable body',
      read: true,
      hidden: true,
      now,
    });
    db.prepare(
      `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp)
       VALUES ('int-hide-1', 'manual-hide-read', 'hide', ?)`,
    ).run(now);

    const analyzeMock = vi.fn(async () => ({
      summary: 'Initial AI enrichment on hide_on_open',
      topics: ['systems'],
      entities: ['SQLite'],
      aiRelevanceScore: 0.1,
    }));
    vi.mocked(getConfiguredAiClient).mockResolvedValue({
      analyzeArticle: analyzeMock,
    } as never);

    try {
      await processArticle('hide-open-missing-ai');
      expect(analyzeMock).toHaveBeenCalledTimes(0);

      await processArticle('hide-open-missing-ai', { interactive: true });
      expect(analyzeMock).toHaveBeenCalledTimes(1);
      expect(
        db
          .prepare(
            "SELECT summary, analysis_status FROM article_ai_metadata WHERE article_id = 'hide-open-missing-ai'",
          )
          .get(),
      ).toEqual({
        summary: 'Initial AI enrichment on hide_on_open',
        analysis_status: 'ready',
      });
      expect(
        db
          .prepare(
            "SELECT COUNT(*) FROM user_interactions WHERE article_id = 'hide-open-missing-ai' AND interaction_type = 'hide' AND COALESCE(json_extract(metadata, '$.reason'), '') != 'hide_on_open'",
          )
          .pluck()
          .get(),
      ).toBe(0);

      await processArticle('hide-open-ready-ai', { interactive: true });
      await processArticle('manual-hide-read', { interactive: true });
      expect(analyzeMock).toHaveBeenCalledTimes(1);
    } finally {
      applySettingsMutation('auto_hide_low_affinity', 'false');
    }
  });

  it('enriches saved bookmarks and interactive extractions under hide_on_open while keeping ready metadata intact on failure', async () => {
    const { getConfiguredAiClient } = await import('./runtime');
    const { processArticle } = await import('./processor');
    const db = testDb.db;
    const now = Date.now();

    insertTestFeed(db, {
      id: 'feed-ho',
      url: 'https://example.com/ho',
      enabled: true,
      now,
    });
    insertTestFeed(db, {
      id: 'feed-ho-mirror',
      url: 'https://example.com/ho-mirror',
      enabled: true,
      now,
    });
    insertTestArticle(db, {
      id: 'saved-hidden-bookmark',
      feedId: 'feed-ho',
      url: 'https://example.com/saved-hidden',
      title: 'Saved Hidden Bookmark',
      content: 'Full extracted body for saved bookmark',
      saved: true,
      hidden: true,
      now,
    });
    db.prepare(
      `INSERT INTO article_ai_metadata
       (id, article_id, summary, topics, ai_relevance_score, analysis_status, processed_at, created_at)
       VALUES ('meta-saved-ho', 'saved-hidden-bookmark', 'Pre-upgrade summary', '["old-topic"]', 0.5, 'ready', NULL, ?)`,
    ).run(now);

    // Sibling with identical upgraded full text must NOT reuse stale ready metadata (processed_at = NULL)
    insertTestArticle(db, {
      id: 'sibling-of-stale-ready',
      feedId: 'feed-ho-mirror',
      url: 'https://example.com/saved-hidden',
      title: 'Saved Hidden Bookmark',
      content: 'Full extracted body for saved bookmark',
      now,
    });

    insertTestArticle(db, {
      id: 'interactive-hidden-open',
      feedId: 'feed-ho',
      url: 'https://example.com/interactive-hidden',
      title: 'Interactive Hidden Open',
      content: 'Full extracted body from interactive crawl',
      saved: false,
      hidden: true,
      now,
    });

    insertTestArticle(db, {
      id: 'passive-hidden-open',
      feedId: 'feed-ho',
      url: 'https://example.com/passive-hidden',
      title: 'Passive Hidden Open',
      content: 'Teaser body',
      saved: false,
      hidden: true,
      now,
    });

    insertTestArticle(db, {
      id: 'ready-fail-midflight',
      feedId: 'feed-ho',
      url: 'https://example.com/ready-fail',
      title: 'Ready Fail Midflight',
      content: 'Upgraded body text',
      saved: true,
      hidden: true,
      now,
    });
    db.prepare(
      `INSERT INTO article_ai_metadata
       (id, article_id, summary, topics, ai_relevance_score, analysis_status, processed_at, created_at)
       VALUES ('meta-ready-fail', 'ready-fail-midflight', 'Keep this ready summary', '["preserved"]', 0.9, 'ready', NULL, ?)`,
    ).run(now);

    const analyzeMock = vi.fn(async (input: { title: string }) => {
      if (input.title === 'Ready Fail Midflight') {
        throw new Error('Transient provider timeout');
      }
      return {
        summary: `Updated summary for ${input.title}`,
        topics: ['fresh-topic'],
        relevanceScore: 0.95,
      };
    });
    vi.mocked(getConfiguredAiClient).mockResolvedValue({
      analyzeArticle: analyzeMock,
    } as never);

    const siblingRes = await processArticle('sibling-of-stale-ready');
    expect(siblingRes?.cached).toBeUndefined();
    expect(analyzeMock).toHaveBeenCalledTimes(1);

    await processArticle('saved-hidden-bookmark');
    const savedMeta = db
      .prepare(
        'SELECT summary, topics, analysis_status, processed_at FROM article_ai_metadata WHERE article_id = ?',
      )
      .get('saved-hidden-bookmark') as {
      summary: string;
      topics: string;
      analysis_status: string;
      processed_at: number | null;
    };
    expect(savedMeta.summary).toBe('Updated summary for Saved Hidden Bookmark');
    expect(savedMeta.topics).toBe('["fresh-topic"]');
    expect(savedMeta.analysis_status).toBe('ready');
    expect(savedMeta.processed_at).toBeTypeOf('number');

    await processArticle('interactive-hidden-open', { interactive: true });
    expect(
      db
        .prepare(
          'SELECT summary, analysis_status FROM article_ai_metadata WHERE article_id = ?',
        )
        .get('interactive-hidden-open'),
    ).toEqual({
      summary: 'Updated summary for Interactive Hidden Open',
      analysis_status: 'ready',
    });

    analyzeMock.mockClear();
    await processArticle('passive-hidden-open');
    expect(analyzeMock).not.toHaveBeenCalled();

    await expect(processArticle('ready-fail-midflight')).rejects.toThrow(
      'Transient provider timeout',
    );
    expect(
      db
        .prepare(
          'SELECT summary, topics, analysis_status, processed_at FROM article_ai_metadata WHERE article_id = ?',
        )
        .get('ready-fail-midflight'),
    ).toEqual({
      summary: 'Keep this ready summary',
      topics: '["preserved"]',
      analysis_status: 'ready',
      processed_at: null,
    });
  });

  it('redacts Bearer tokens, API keys, and query secrets before persisting analysis_error', async () => {
    const { getConfiguredAiClient } = await import('./runtime');
    const { processArticle } = await import('./processor');
    const { ProviderHttpError } = await import('./provider-error');
    const db = testDb.db;
    const now = Date.now();

    insertTestFeed(db, {
      id: 'feed-err',
      url: 'https://example.com/err',
      enabled: true,
      now,
    });
    insertTestArticle(db, {
      id: 'err-art',
      feedId: 'feed-err',
      url: 'https://example.com/err-art',
      title: 'Error Article',
      content: 'Readable body text for enrichment',
      now,
    });

    vi.mocked(getConfiguredAiClient).mockResolvedValue({
      analyzeArticleWithMeta: async () => {
        throw new ProviderHttpError(
          'Upstream failed with Bearer secret_tok_999 and sk-or-v1-1234567890 and https://api.example/v1?api_key=leak123',
          401,
        );
      },
    } as never);

    const thrown = await processArticle('err-art').catch((e) => e);
    expect(thrown).toBeInstanceOf(Error);
    expect(thrown.cause).toBeInstanceOf(ProviderHttpError);
    expect(thrown.message).not.toContain('secret_tok_999');
    expect(thrown.message).not.toContain('sk-or-v1-1234567890');
    expect(thrown.message).not.toContain('leak123');

    const persistedError = db
      .prepare(
        "SELECT analysis_error FROM article_ai_metadata WHERE article_id = 'err-art'",
      )
      .pluck()
      .get() as string;
    expect(persistedError).toContain('[REDACTED]');
    expect(persistedError).not.toContain('secret_tok_999');
    expect(persistedError).not.toContain('sk-or-v1-1234567890');
    expect(persistedError).not.toContain('leak123');
  });

  it('normalizes plain text for analysis equivalence with HTML stripping, summary deduplication, and prompt limits', async () => {
    const { normalizeArticleAnalysisText } = await import('./prompts');

    expect(
      normalizeArticleAnalysisText({
        title: '  <h1>Release &amp; Notes</h1> ',
        summary: '<p>Same intro</p>',
        content: '<div>Same   intro</div>',
      }),
    ).toEqual({
      title: 'release & notes',
      summary: '',
      content: 'Same intro',
    });

    const longTitle = `<b>${'T'.repeat(260)}</b>`;
    const longSummary = `<p>${'S'.repeat(550)}</p>`;
    const longContent = `<article>${'C'.repeat(1700)}</article>`;
    const normalized = normalizeArticleAnalysisText({
      title: longTitle,
      summary: longSummary,
      content: longContent,
    });

    expect(normalized.title).toHaveLength(240);
    expect(normalized.title.startsWith('t'.repeat(239))).toBe(true);
    expect(normalized.summary).toHaveLength(520);
    expect(normalized.content).toHaveLength(1600);
  });

  it('does not reuse metadata across same-feed distinct GUIDs, mismatched summaries, or crawled full-text upgrades', async () => {
    const { getConfiguredAiClient } = await import('./runtime');
    const { processArticle } = await import('./processor');
    const db = testDb.db;
    const now = Date.now();

    insertTestFeed(db, {
      id: 'feed-changelog',
      url: 'https://example.com/changelog.xml',
      now,
    });
    insertTestFeed(db, {
      id: 'feed-mirror-a',
      url: 'https://example.com/mirror-a.xml',
      now,
    });
    insertTestFeed(db, {
      id: 'feed-mirror-b',
      url: 'https://example.com/mirror-b.xml',
      now,
    });

    // 1. Same feed, shared canonical URL, distinct non-empty GUIDs (even with identical text)
    insertTestArticle(db, {
      id: 'guid-v1',
      feedId: 'feed-changelog',
      guid: 'release-1.0',
      url: 'https://example.com/changelog',
      title: 'Changelog',
      summary: 'Recurring release summary',
      content: 'Recurring release body',
      now,
    });
    insertTestArticle(db, {
      id: 'guid-v2',
      feedId: 'feed-changelog',
      guid: 'release-2.0',
      url: 'https://example.com/changelog',
      title: 'Changelog',
      summary: 'Recurring release summary',
      content: 'Recurring release body',
      now,
    });
    db.prepare(
      `INSERT INTO article_ai_metadata
       (id, article_id, summary, topics, entities, content_type, ai_relevance_score, novelty_score, quality_score, signals, analysis_status, processed_at, created_at)
       VALUES ('meta-guid-v1', 'guid-v1', 'v1 summary', '["release"]', '[]', 'release_note', 0.8, 0.7, 0.8, '["concrete_update"]', 'ready', ?, ?)`,
    ).run(now, now);

    // 2. Shared URL with differing summary
    insertTestArticle(db, {
      id: 'summary-a',
      feedId: 'feed-mirror-a',
      url: 'https://example.com/brief',
      title: 'Daily Brief',
      summary: 'Morning edition focus on databases.',
      content: '',
      now,
    });
    insertTestArticle(db, {
      id: 'summary-b',
      feedId: 'feed-mirror-b',
      url: 'https://example.com/brief',
      title: 'Daily Brief',
      summary: 'Evening edition focus on compilers.',
      content: '',
      now,
    });
    db.prepare(
      `INSERT INTO article_ai_metadata
       (id, article_id, summary, topics, entities, content_type, ai_relevance_score, novelty_score, quality_score, signals, analysis_status, processed_at, created_at)
       VALUES ('meta-summary-a', 'summary-a', 'Database brief', '["databases"]', '[]', 'news', 0.7, 0.6, 0.7, '["specific_details"]', 'ready', ?, ?)`,
    ).run(now, now);

    // 3. Crawled full-text upgrade on one row while sibling feed still holds ready stub metadata
    insertTestArticle(db, {
      id: 'crawled-target',
      feedId: 'feed-mirror-a',
      url: 'https://example.com/deep-dive',
      title: 'Deep Dive',
      summary: 'Read the full story on our site.',
      content: 'Read the full story on our site.',
      now,
    });
    insertTestArticle(db, {
      id: 'sibling-stub',
      feedId: 'feed-mirror-b',
      url: 'https://example.com/deep-dive',
      title: 'Deep Dive',
      summary: 'Read the full story on our site.',
      content: 'Read the full story on our site.',
      now,
    });
    db.prepare(
      `INSERT INTO article_ai_metadata
       (id, article_id, summary, topics, entities, content_type, ai_relevance_score, novelty_score, quality_score, signals, analysis_status, processed_at, created_at)
       VALUES
       ('meta-crawled', 'crawled-target', 'Stub summary', '["stub"]', '[]', 'other', 0.2, 0.2, 0.2, '["thin_rewrite"]', 'ready', ?, ?),
       ('meta-sibling', 'sibling-stub', 'Stub summary', '["stub"]', '[]', 'other', 0.2, 0.2, 0.2, '["thin_rewrite"]', 'ready', ?, ?)`,
    ).run(now, now, now + 100, now + 100);

    // Simulate single-row full-text crawl upgrade resetting only crawled-target
    db.prepare('UPDATE articles SET content = ? WHERE id = ?').run(
      '<article><p>Read the full story on our site.</p><p>Here is the complete 500-word technical benchmark with latency tables and profiling traces.</p></article>',
      'crawled-target',
    );
    db.prepare(
      "UPDATE article_ai_metadata SET analysis_status = 'pending', analysis_error = '', processed_at = NULL WHERE article_id = 'crawled-target'",
    ).run();

    const analyzeMock = vi.fn(async (input: { title: string }) => ({
      summary: `Fresh AI summary for ${input.title}`,
      topics: ['fresh'],
      contentType: 'analysis',
      relevanceScore: 0.91,
      noveltyScore: 0.82,
      qualityScore: 0.88,
      signals: ['technical_depth'],
    }));
    vi.mocked(getConfiguredAiClient).mockResolvedValue({
      analyzeArticle: analyzeMock,
    } as never);

    const guidResult = await processArticle('guid-v2');
    expect(guidResult?.cached).toBeUndefined();
    expect(analyzeMock).toHaveBeenCalledTimes(1);
    expect(
      db
        .prepare(
          "SELECT summary FROM article_ai_metadata WHERE article_id = 'guid-v2'",
        )
        .pluck()
        .get(),
    ).toBe('Fresh AI summary for Changelog');

    const summaryResult = await processArticle('summary-b');
    expect(summaryResult?.cached).toBeUndefined();
    expect(analyzeMock).toHaveBeenCalledTimes(2);
    expect(
      db
        .prepare(
          "SELECT summary FROM article_ai_metadata WHERE article_id = 'summary-b'",
        )
        .pluck()
        .get(),
    ).toBe('Fresh AI summary for Daily Brief');

    const crawledResult = await processArticle('crawled-target');
    expect(crawledResult?.cached).toBeUndefined();
    expect(analyzeMock).toHaveBeenCalledTimes(3);
    expect(
      db
        .prepare(
          "SELECT summary, topics FROM article_ai_metadata WHERE article_id = 'crawled-target'",
        )
        .get(),
    ).toEqual({
      summary: 'Fresh AI summary for Deep Dive',
      topics: '["fresh"]',
    });
  });

  it('reuses equivalent plain-text analyses across feeds, HTML wrappers, newer stubs, and >1600-char tails while gating cross-URL fallback on stripped length', async () => {
    const { getConfiguredAiClient } = await import('./runtime');
    const { processArticle } = await import('./processor');
    const db = testDb.db;
    const now = Date.now();

    insertTestFeed(db, { id: 'feed-1', url: 'https://example.com/1.xml', now });
    insertTestFeed(db, { id: 'feed-2', url: 'https://example.com/2.xml', now });
    insertTestFeed(db, { id: 'feed-3', url: 'https://example.com/3.xml', now });

    const sharedPlainBody =
      'Kernel scheduler benchmark results across server workloads showing tail latency improvements and power efficiency gains. '.repeat(
        15,
      );
    expect(sharedPlainBody.length).toBeGreaterThan(1600);

    // Older full-text analysis on feed-1
    insertTestArticle(db, {
      id: 'full-orig',
      feedId: 'feed-1',
      guid: 'feed-1-guid-abc',
      url: 'https://canonical.example/scheduler',
      title: 'Scheduler &amp; Latency Report',
      summary: `<p>${sharedPlainBody} Trailing footer A</p>`,
      content: `<div class="post"><p>${sharedPlainBody} Trailing footer A</p></div>`,
      now,
    });
    db.prepare(
      `INSERT INTO article_ai_metadata
       (id, article_id, summary, topics, entities, content_type, ai_relevance_score, novelty_score, quality_score, signals, analysis_status, processed_at, created_at)
       VALUES ('meta-full-orig', 'full-orig', 'Cached full-text report', '["kernel"]', '["Linux"]', 'analysis', 0.95, 0.85, 0.92, '["data_driven"]', 'ready', ?, ?)`,
    ).run(now - 5000, now - 5000);

    // Newer stub analysis on the SAME URL in feed-2 (must NOT shadow older full-text match)
    insertTestArticle(db, {
      id: 'newer-stub',
      feedId: 'feed-2',
      guid: 'feed-2-guid-stub',
      url: 'https://canonical.example/scheduler',
      title: 'Scheduler & Latency Report',
      summary: 'Teaser only.',
      content: 'Teaser only.',
      now,
    });
    db.prepare(
      `INSERT INTO article_ai_metadata
       (id, article_id, summary, topics, entities, content_type, ai_relevance_score, novelty_score, quality_score, signals, analysis_status, processed_at, created_at)
       VALUES ('meta-newer-stub', 'newer-stub', 'Cached stub teaser', '["teaser"]', '[]', 'other', 0.2, 0.1, 0.2, '["thin_rewrite"]', 'ready', ?, ?)`,
    ).run(now, now);

    // Cross-feed syndicated copy on same URL with distinct feed GUID, empty duplicate summary, different HTML wrapper, and different tail past 1600 chars
    insertTestArticle(db, {
      id: 'full-syndicated',
      feedId: 'feed-3',
      guid: 'feed-3-guid-xyz',
      url: 'https://canonical.example/scheduler',
      title: '  <h2>scheduler & latency report</h2> ',
      summary: '',
      content: `<article><section>${sharedPlainBody} Completely different footer B</section></article>`,
      now,
    });

    // Cross-URL mirror with >100 stripped plain-text chars and different HTML wrapper
    insertTestArticle(db, {
      id: 'cross-url-mirror',
      feedId: 'feed-3',
      url: 'https://mirror.example/posts/scheduler-report',
      title: 'Scheduler & Latency Report',
      summary: '',
      content: `<main><p>${sharedPlainBody} Mirror footer C</p></main>`,
      now,
    });

    // Cross-URL short plain-text item wrapped in >100 chars of raw HTML markup (must NOT match cross-URL fallback)
    const bloatedShortHtml =
      '<div class="article-card-wrapper" data-tracking-context="homepage-featured-slot"><p class="lead-snippet">Short blurb.</p></div>';
    expect(bloatedShortHtml.length).toBeGreaterThan(100);
    insertTestArticle(db, {
      id: 'short-html-orig',
      feedId: 'feed-1',
      url: 'https://one.example/blurb',
      title: 'Brief Update',
      content: bloatedShortHtml,
      now,
    });
    db.prepare(
      `INSERT INTO article_ai_metadata
       (id, article_id, summary, topics, entities, content_type, ai_relevance_score, novelty_score, quality_score, signals, analysis_status, processed_at, created_at)
       VALUES ('meta-short-html', 'short-html-orig', 'Short cached', '["brief"]', '[]', 'news', 0.5, 0.5, 0.5, '["concrete_update"]', 'ready', ?, ?)`,
    ).run(now, now);
    insertTestArticle(db, {
      id: 'short-html-other-url',
      feedId: 'feed-2',
      url: 'https://two.example/blurb',
      title: 'Brief Update',
      content: bloatedShortHtml,
      now,
    });

    const analyzeMock = vi.fn(async () => ({
      summary: 'Freshly analyzed short blurb',
      relevanceScore: 0.6,
    }));
    vi.mocked(getConfiguredAiClient).mockResolvedValue({
      analyzeArticle: analyzeMock,
    } as never);

    const syndicatedTelemetry = await processArticle('full-syndicated');
    expect(syndicatedTelemetry).toEqual({ cached: true });
    expect(
      db
        .prepare(
          "SELECT summary FROM article_ai_metadata WHERE article_id = 'full-syndicated'",
        )
        .pluck()
        .get(),
    ).toBe('Cached full-text report');

    const mirrorTelemetry = await processArticle('cross-url-mirror');
    expect(mirrorTelemetry).toEqual({ cached: true });
    expect(
      db
        .prepare(
          "SELECT summary FROM article_ai_metadata WHERE article_id = 'cross-url-mirror'",
        )
        .pluck()
        .get(),
    ).toBe('Cached full-text report');
    expect(analyzeMock).not.toHaveBeenCalled();

    const shortCrossUrlTelemetry = await processArticle('short-html-other-url');
    expect(shortCrossUrlTelemetry?.cached).toBeUndefined();
    expect(analyzeMock).toHaveBeenCalledOnce();
    expect(
      db
        .prepare(
          "SELECT summary FROM article_ai_metadata WHERE article_id = 'short-html-other-url'",
        )
        .pluck()
        .get(),
    ).toBe('Freshly analyzed short blurb');
  });

  it('compares normalized AI prompt inputs and 2,200-character ranking excerpts across case, HTML wrappers, and truncation bounds', async () => {
    const {
      MAX_RANKING_EXCERPT_CHARS,
      areArticlePromptInputsEquivalent,
      areArticleRankingInputsEquivalent,
      areRankingExcerptsEquivalent,
    } = await import('./prompts');

    expect(MAX_RANKING_EXCERPT_CHARS).toBe(2200);

    const lead1600 = 'Lead paragraph word '.repeat(82).slice(0, 1600);
    const mid600 = 'Middle section detail '.repeat(30).slice(0, 600);
    expect(lead1600).toHaveLength(1600);
    expect(mid600).toHaveLength(600);

    expect(
      areArticlePromptInputsEquivalent(
        {
          title: '  <h1>Breaking: Systems &amp; Compilers</h1> ',
          author: '<b>Jane Doe</b>',
          publishedAge: 'today',
          categories: ['Systems', 'Compilers'],
          summary: '<p>Concise summary</p>',
          content: `<div class="rss-excerpt">${lead1600} Rss tail A</div>`,
        },
        {
          title: 'breaking: systems & compilers',
          author: 'Jane Doe',
          publishedAge: 'today',
          categories: JSON.stringify(['Systems', 'Compilers']),
          summary: '<span>Concise   summary</span>',
          content: `<article><section>${lead1600}${mid600} Crawled publisher tail B</section></article>`,
        },
      ),
    ).toBe(true);

    // Substantive change inside 1,600-character window is detected
    expect(
      areArticlePromptInputsEquivalent(
        {
          title: 'Systems Report',
          summary: 'Stub',
          content: 'Read more on our website.',
        },
        {
          title: 'Systems Report',
          summary: 'Stub',
          content: `${lead1600} Full article body`,
        },
      ),
    ).toBe(false);

    // Ranking excerpt compares 2,200-char plain-text prefix
    expect(
      areRankingExcerptsEquivalent(
        `<p>${lead1600}${mid600} Tail version 1</p>`,
        `<article>${lead1600}${mid600} Tail version 2 with footnotes</article>`,
      ),
    ).toBe(true);
    expect(
      areRankingExcerptsEquivalent(
        `<p>${lead1600}</p>`,
        `<article>${lead1600}${mid600}</article>`,
      ),
    ).toBe(false);
    expect(
      areArticleRankingInputsEquivalent(
        {
          title: 'TITLE CASE',
          summary: 'Raw summary version 1',
          aiSummary: 'Stable AI summary',
          content: `${lead1600}${mid600} Tail A`,
        },
        {
          title: 'title case',
          summary: 'Raw summary version 2',
          aiSummary: 'Stable AI summary',
          content: `${lead1600}${mid600} Tail B`,
        },
      ),
    ).toBe(true);
  });

  it('reuses an article own analysis before calling analyzeArticleWithMeta and skips LLM calls and jev_score resets on read items', async () => {
    const { getConfiguredAiClient } = await import('./runtime');
    const { processArticle } = await import('./processor');
    const db = testDb.db;
    const now = Date.now();

    insertTestFeed(db, {
      id: 'feed-self',
      url: 'https://example.com/self.xml',
      now,
    });

    const body2400 =
      'Detailed kernel memory allocator benchmark analysis. '.repeat(50);
    expect(body2400.length).toBeGreaterThan(2200);

    insertTestArticle(db, {
      id: 'self-art',
      feedId: 'feed-self',
      url: 'https://example.com/self-art',
      title: 'Allocator Benchmarks',
      summary: 'Benchmark overview',
      content: `<p>${body2400} Initial tail</p>`,
      now,
    });

    const analyzeWithMetaMock = vi.fn(async (input: { title: string }) => ({
      analysis: {
        summary: `LLM summary for ${input.title}`,
        topics: ['memory'],
        entities: ['Linux'],
        contentType: 'analysis',
        relevanceScore: 0.9,
        noveltyScore: 0.8,
        qualityScore: 0.85,
        signals: ['data_driven'],
      },
      model: 'mock-gpt',
      usage: { total_tokens: 120 },
    }));
    vi.mocked(getConfiguredAiClient).mockResolvedValue({
      analyzeArticle: vi.fn(),
      analyzeArticleWithMeta: analyzeWithMetaMock,
    } as never);

    // 1. Initial analysis calls analyzeArticleWithMeta once
    const firstRun = await processArticle('self-art');
    expect(firstRun).toMatchObject({ model: 'mock-gpt' });
    expect(analyzeWithMetaMock).toHaveBeenCalledTimes(1);

    // Simulate Jev scoring completing
    db.prepare(
      'UPDATE articles SET jev_score = 0.88, ranking_refreshed_at = ? WHERE id = ?',
    ).run(now, 'self-art');
    db.prepare('DELETE FROM ranking_refresh_queue WHERE article_id = ?').run(
      'self-art',
    );

    // 2. Re-running on ready status or after reset to pending with equivalent prompt self-reuses without calling LLM or clearing jev_score
    db.prepare(
      `UPDATE articles SET title = ?, content = ? WHERE id = 'self-art'`,
    ).run(
      '  <h1>allocator benchmarks</h1> ',
      `<article><div>${body2400} Expanded tail past 2200 chars</div></article>`,
    );
    db.prepare(
      `UPDATE article_ai_metadata SET analysis_status = 'pending', processed_at = NULL WHERE article_id = 'self-art'`,
    ).run();

    const secondRun = await processArticle('self-art');
    expect(secondRun).toEqual({ cached: true });
    expect(analyzeWithMetaMock).toHaveBeenCalledTimes(1);
    expect(
      db
        .prepare(
          "SELECT analysis_status, summary FROM article_ai_metadata WHERE article_id = 'self-art'",
        )
        .get(),
    ).toEqual({
      analysis_status: 'ready',
      summary: 'LLM summary for Allocator Benchmarks',
    });
    expect(
      db
        .prepare("SELECT jev_score FROM articles WHERE id = 'self-art'")
        .pluck()
        .get(),
    ).toBe(0.88);
    expect(
      db
        .prepare(
          "SELECT COUNT(*) FROM ranking_refresh_queue WHERE article_id = 'self-art'",
        )
        .pluck()
        .get(),
    ).toBe(0);

    // 3. Visible read and interactive hide_on_open articles enrich without resetting jev_score, while passive hidden or explicit manual_hide articles skip LLM calls
    insertTestArticle(db, {
      id: 'already-read-art',
      feedId: 'feed-self',
      url: 'https://example.com/already-read',
      title: 'Already Read',
      content: 'Readable body text for already-read item.',
      read: true,
      jevScore: 0.75,
      now,
    });
    await processArticle('already-read-art');
    expect(analyzeWithMetaMock).toHaveBeenCalledTimes(1);
    await processArticle('already-read-art', { interactive: true });
    expect(analyzeWithMetaMock).toHaveBeenCalledTimes(2);
    expect(
      db
        .prepare(
          "SELECT analysis_status, summary FROM article_ai_metadata WHERE article_id = 'already-read-art'",
        )
        .get(),
    ).toEqual({
      analysis_status: 'ready',
      summary: 'LLM summary for Already Read',
    });
    expect(
      db
        .prepare("SELECT jev_score FROM articles WHERE id = 'already-read-art'")
        .pluck()
        .get(),
    ).toBe(0.75);

    insertTestArticle(db, {
      id: 'hide-on-open-art',
      feedId: 'feed-self',
      url: 'https://example.com/hide-on-open',
      title: 'Hide On Open Story',
      content: 'Readable body text for hide_on_open item.',
      read: true,
      hidden: true,
      jevScore: 0.79,
      now,
    });
    await processArticle('hide-on-open-art', { interactive: true });
    expect(analyzeWithMetaMock).toHaveBeenCalledTimes(3);
    expect(
      db
        .prepare(
          "SELECT analysis_status, summary FROM article_ai_metadata WHERE article_id = 'hide-on-open-art'",
        )
        .get(),
    ).toEqual({
      analysis_status: 'ready',
      summary: 'LLM summary for Hide On Open Story',
    });
    expect(
      db
        .prepare("SELECT jev_score FROM articles WHERE id = 'hide-on-open-art'")
        .pluck()
        .get(),
    ).toBe(0.79);

    insertTestArticle(db, {
      id: 'passive-hidden-art',
      feedId: 'feed-self',
      url: 'https://example.com/passive-hidden',
      title: 'Passive Hidden Story',
      content: 'Readable body text for passive hidden item.',
      read: false,
      hidden: true,
      now,
    });
    db.prepare(
      `INSERT INTO article_ai_metadata (id, article_id, analysis_status, created_at)
       VALUES ('meta-passive-hidden', 'passive-hidden-art', 'pending', ?)`,
    ).run(now);
    await processArticle('passive-hidden-art');
    expect(analyzeWithMetaMock).toHaveBeenCalledTimes(3);
    expect(
      db
        .prepare(
          "SELECT analysis_status FROM article_ai_metadata WHERE article_id = 'passive-hidden-art'",
        )
        .pluck()
        .get(),
    ).toBe('skipped');

    insertTestArticle(db, {
      id: 'explicit-hide-art',
      feedId: 'feed-self',
      url: 'https://example.com/explicit-hide',
      title: 'Explicit Hide Story',
      content: 'Readable body text for explicit hide item.',
      read: true,
      hidden: true,
      now,
    });
    db.prepare(
      `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp)
       VALUES ('ui-explicit-hide', 'explicit-hide-art', 'hide', ?)`,
    ).run(now);
    db.prepare(
      `INSERT INTO article_ai_metadata (id, article_id, analysis_status, created_at)
       VALUES ('meta-explicit-hide', 'explicit-hide-art', 'pending', ?)`,
    ).run(now);
    await processArticle('explicit-hide-art', { interactive: true });
    expect(analyzeWithMetaMock).toHaveBeenCalledTimes(3);
    expect(
      db
        .prepare(
          "SELECT analysis_status FROM article_ai_metadata WHERE article_id = 'explicit-hide-art'",
        )
        .pluck()
        .get(),
    ).toBe('skipped');

    // 4. Mid-flight read article commits AI metadata without resetting jev_score or queueing ranking refresh
    insertTestArticle(db, {
      id: 'midflight-read-art',
      feedId: 'feed-self',
      url: 'https://example.com/midflight-read',
      title: 'Midflight Read',
      content: 'Readable body text for midflight read item.',
      jevScore: 0.81,
      now,
    });
    analyzeWithMetaMock.mockImplementationOnce(async () => {
      db.prepare('UPDATE articles SET read = 1 WHERE id = ?').run(
        'midflight-read-art',
      );
      return {
        analysis: {
          summary: 'Midflight summary',
          topics: ['systems'],
          entities: ['Linux'],
          contentType: 'news',
          relevanceScore: 0.7,
          noveltyScore: 0.65,
          qualityScore: 0.8,
          signals: ['technical_depth'],
        },
        model: 'mock-gpt',
        usage: { total_tokens: 130 },
      };
    });

    await processArticle('midflight-read-art');
    expect(analyzeWithMetaMock).toHaveBeenCalledTimes(4);
    expect(
      db
        .prepare(
          "SELECT analysis_status, summary FROM article_ai_metadata WHERE article_id = 'midflight-read-art'",
        )
        .get(),
    ).toEqual({
      analysis_status: 'ready',
      summary: 'Midflight summary',
    });
    expect(
      db
        .prepare(
          "SELECT jev_score FROM articles WHERE id = 'midflight-read-art'",
        )
        .pluck()
        .get(),
    ).toBe(0.81);
    expect(
      db
        .prepare(
          "SELECT COUNT(*) FROM ranking_refresh_queue WHERE article_id = 'midflight-read-art'",
        )
        .pluck()
        .get(),
    ).toBe(0);
  });

  it('discards stale 200 OK and 401 responses when ai_config_revision advances mid-flight and invalidates non-ready prompt snapshots', async () => {
    const { advanceAiConfigRevision } = await import('./config-revision');
    const { getConfiguredAiClient } = await import('./runtime');
    const { ProviderHttpError } = await import('./provider-error');
    const { processArticle } = await import('./processor');
    const db = testDb.db;
    const now = Date.now();

    insertTestFeed(db, {
      id: 'feed-rev',
      url: 'https://example.com/rev.xml',
      now,
    });
    insertTestArticle(db, {
      id: 'stale-ok-art',
      feedId: 'feed-rev',
      url: 'https://example.com/stale-ok',
      title: 'Stale Success Story',
      content: 'Readable body text for stale success.',
      now,
    });
    insertTestArticle(db, {
      id: 'stale-err-art',
      feedId: 'feed-rev',
      url: 'https://example.com/stale-err',
      title: 'Stale Error Story',
      content: 'Readable body text for stale error.',
      now,
    });
    insertTestArticle(db, {
      id: 'snapshot-rev-art',
      feedId: 'feed-rev',
      url: 'https://example.com/snapshot-rev',
      title: 'Snapshot Revision Story',
      content: 'Readable body text for snapshot revision check.',
      now,
    });

    // 1. Late 200 OK from old revision is discarded without persisting ready metadata
    vi.mocked(getConfiguredAiClient).mockResolvedValueOnce({
      analyzeArticleWithMeta: async () => {
        advanceAiConfigRevision(now + 10, db);
        return {
          analysis: {
            summary: 'Stale Provider A summary',
            relevanceScore: 0.9,
          },
          model: 'provider-a-model',
        };
      },
    } as never);

    const staleOkResult = await processArticle('stale-ok-art');
    expect(staleOkResult).toBeUndefined();
    expect(
      db
        .prepare(
          "SELECT COUNT(*) FROM article_ai_metadata WHERE article_id = 'stale-ok-art'",
        )
        .pluck()
        .get(),
    ).toBe(0);

    // 2. Late 401 failure from old revision does not mark pending metadata failed
    db.prepare(
      `INSERT INTO article_ai_metadata (id, article_id, analysis_status, analysis_error, created_at)
       VALUES ('meta-stale-err', 'stale-err-art', 'pending', '', ?)`,
    ).run(now);

    vi.mocked(getConfiguredAiClient).mockResolvedValueOnce({
      analyzeArticleWithMeta: async () => {
        advanceAiConfigRevision(now + 20, db);
        throw new ProviderHttpError('Old provider unauthorized', 401);
      },
    } as never);

    await expect(processArticle('stale-err-art')).resolves.toBeUndefined();
    expect(
      db
        .prepare(
          "SELECT analysis_status, analysis_error FROM article_ai_metadata WHERE article_id = 'stale-err-art'",
        )
        .get(),
    ).toEqual({
      analysis_status: 'pending',
      analysis_error: '',
    });

    // 3. Advancing ai_config_revision invalidates analyzedPromptSnapshots for non-ready retries
    const providerCalls: string[] = [];
    vi.mocked(getConfiguredAiClient).mockImplementation(async () => {
      const callNum = providerCalls.length + 1;
      return {
        analyzeArticleWithMeta: async () => {
          providerCalls.push(`provider-${callNum}`);
          return {
            analysis: {
              summary: `Summary from provider ${callNum}`,
              relevanceScore: 0.85,
            },
            model: `model-${callNum}`,
          };
        },
      } as never;
    });

    await processArticle('snapshot-rev-art');
    expect(providerCalls).toEqual(['provider-1']);

    // Simulate failed/pending reset followed by provider config revision bump
    db.prepare(
      "UPDATE article_ai_metadata SET analysis_status = 'failed' WHERE article_id = 'snapshot-rev-art'",
    ).run();
    advanceAiConfigRevision(now + 30, db);

    await processArticle('snapshot-rev-art');
    expect(providerCalls).toEqual(['provider-1', 'provider-2']);
    expect(
      db
        .prepare(
          "SELECT analysis_status, summary FROM article_ai_metadata WHERE article_id = 'snapshot-rev-art'",
        )
        .get(),
    ).toEqual({
      analysis_status: 'ready',
      summary: 'Summary from provider 2',
    });

    // Advancing ai_config_revision also prevents cross-article reuse from older-revision snapshot rows
    advanceAiConfigRevision(now + 40, db);
    insertTestFeed(db, {
      id: 'feed-rev-mirror',
      url: 'https://example.com/rev-mirror.xml',
      now,
    });
    insertTestArticle(db, {
      id: 'snapshot-rev-mirror-art',
      feedId: 'feed-rev-mirror',
      url: 'https://example.com/snapshot-rev',
      title: 'Snapshot Revision Story',
      content: 'Readable body text for snapshot revision check.',
      now,
    });
    await processArticle('snapshot-rev-mirror-art');
    expect(providerCalls).toEqual(['provider-1', 'provider-2', 'provider-3']);
  });

  it('preserves last-good ready metadata when replacement fails or skips', async () => {
    const { getConfiguredAiClient } = await import('./runtime');
    const { ProviderHttpError } = await import('./provider-error');
    const { processArticle } = await import('./processor');
    const db = testDb.db;
    const now = Date.now();

    insertTestFeed(db, {
      id: 'feed-preserve',
      url: 'https://example.com/preserve.xml',
      now,
    });
    insertTestArticle(db, {
      id: 'preserve-ready-art',
      feedId: 'feed-preserve',
      url: 'https://example.com/preserve-ready',
      title: 'Updated Headline Needing Replacement',
      content: 'Updated full article text awaiting AI replacement.',
      now,
    });
    db.prepare(
      `INSERT INTO article_ai_metadata (id, article_id, summary, ai_relevance_score, analysis_status, processed_at, created_at)
       VALUES ('meta-preserve', 'preserve-ready-art', 'Last good summary', 0.86, 'ready', NULL, ?)`,
    ).run(now);

    // 1. Upstream 503 failure throws for retry without overwriting ready metadata
    vi.mocked(getConfiguredAiClient).mockResolvedValueOnce({
      analyzeArticleWithMeta: async () => {
        throw new ProviderHttpError('Service unavailable', 503);
      },
    } as never);

    await expect(processArticle('preserve-ready-art')).rejects.toThrow(
      'Service unavailable',
    );
    expect(
      db
        .prepare(
          "SELECT analysis_status, summary, ai_relevance_score FROM article_ai_metadata WHERE article_id = 'preserve-ready-art'",
        )
        .get(),
    ).toEqual({
      analysis_status: 'ready',
      summary: 'Last good summary',
      ai_relevance_score: 0.86,
    });

    // 2. Empty/whitespace LLM summary rejects without overwriting last-good ready metadata
    vi.mocked(getConfiguredAiClient).mockResolvedValueOnce({
      analyzeArticleWithMeta: async () => ({
        analysis: { summary: '   ' },
        model: 'mock-gpt',
      }),
    } as never);

    await expect(processArticle('preserve-ready-art')).rejects.toThrow(
      'AI provider returned no usable article analysis',
    );
    expect(
      db
        .prepare(
          "SELECT analysis_status, summary, ai_relevance_score FROM article_ai_metadata WHERE article_id = 'preserve-ready-art'",
        )
        .get(),
    ).toEqual({
      analysis_status: 'ready',
      summary: 'Last good summary',
      ai_relevance_score: 0.86,
    });

    // 3. Skipped replacement (incomplete provider config) also leaves last-good ready metadata intact
    vi.mocked(getConfiguredAiClient).mockResolvedValueOnce(null);
    await expect(processArticle('preserve-ready-art')).resolves.toBeUndefined();
    expect(
      db
        .prepare(
          "SELECT analysis_status, summary, ai_relevance_score FROM article_ai_metadata WHERE article_id = 'preserve-ready-art'",
        )
        .get(),
    ).toEqual({
      analysis_status: 'ready',
      summary: 'Last good summary',
      ai_relevance_score: 0.86,
    });
  });

  it('requires durable prompt-match evidence for self-reuse across process restarts and after content edits while AI is disabled', async () => {
    const { getConfiguredAiClient } = await import('./runtime');
    const { processArticle } = await import('./processor');
    const { resetInMemoryPromptSnapshots } = await import('./prompt-snapshots');
    const { enqueueAiBackfill } = await import('#lib/server/feed/job-queue.ts');
    const db = testDb.db;
    const now = Date.now();

    const llmInputs: Array<{ title?: string; content?: string }> = [];
    vi.mocked(getConfiguredAiClient).mockImplementation(
      async () =>
        ({
          analyzeArticleWithMeta: async (input: {
            title?: string;
            content?: string;
          }) => {
            llmInputs.push(input);
            return {
              analysis: {
                summary: `Fresh summary #${llmInputs.length}: ${input.title}`,
                topics: ['storage'],
                entities: ['SQLite'],
                contentType: 'analysis',
                relevanceScore: 0.85,
                noveltyScore: 0.75,
                qualityScore: 0.9,
                signals: ['technical_depth'],
              },
              model: 'mock-gpt',
              usage: { total_tokens: 110 },
            };
          },
        }) as never,
    );

    insertTestFeed(db, {
      id: 'feed-restart',
      url: 'https://example.com/restart.xml',
      now,
    });

    // 1. Analyzed article with matching persisted prompt snapshot self-reuses across process restart with 0 LLM calls
    insertTestArticle(db, {
      id: 'restart-match-art',
      feedId: 'feed-restart',
      url: 'https://example.com/restart-match',
      title: 'Snapshot Verified Story',
      content: 'Unchanged body text verified by persisted prompt snapshot.',
      now,
    });
    await processArticle('restart-match-art');
    expect(llmInputs).toHaveLength(1);

    resetInMemoryPromptSnapshots();
    await processArticle('restart-match-art');
    expect(llmInputs).toHaveLength(1);

    // 2. A ready row without prompt-match evidence (e.g. pre-existing row before restart) does NOT blindly self-reuse
    insertTestArticle(db, {
      id: 'restart-unverified-art',
      feedId: 'feed-restart',
      url: 'https://example.com/restart-unverified',
      title: 'Unverified Legacy Ready Row',
      content:
        'Body text whose ready row has no persisted prompt hash evidence.',
      now,
    });
    db.prepare(
      `INSERT INTO article_ai_metadata (id, article_id, summary, ai_relevance_score, analysis_status, processed_at, created_at)
       VALUES ('meta-unverified', 'restart-unverified-art', 'Unverified cached summary', 0.5, 'ready', ?, ?)`,
    ).run(now, now);

    resetInMemoryPromptSnapshots();
    await processArticle('restart-unverified-art');
    expect(llmInputs).toHaveLength(2);
    expect(
      db
        .prepare(
          "SELECT analysis_status, summary FROM article_ai_metadata WHERE article_id = 'restart-unverified-art'",
        )
        .get(),
    ).toEqual({
      analysis_status: 'ready',
      summary: 'Fresh summary #2: Unverified Legacy Ready Row',
    });

    // 3. Content edited while AI is disabled + process restart: ready row alone is insufficient for self-reuse or cross-article reuse
    insertTestArticle(db, {
      id: 'disabled-edit-art',
      feedId: 'feed-restart',
      url: 'https://example.com/disabled-edit',
      title: 'Story Edited While AI Disabled',
      content: 'Initial short teaser analyzed before AI was turned off.',
      now,
    });
    await processArticle('disabled-edit-art');
    expect(llmInputs).toHaveLength(3);

    // Turn AI off, edit article content while leaving ready row & processed_at untouched, then restart process
    db.prepare(
      `INSERT INTO app_settings (key, value, updated_at)
       VALUES ('ai_enabled', 'false', ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    ).run(now + 10);
    db.prepare(
      `UPDATE articles
       SET title = 'Story Edited While AI Disabled (Full Postmortem)',
           content = 'Completely rewritten postmortem body edited while AI was disabled.'
       WHERE id = 'disabled-edit-art'`,
    ).run();

    resetInMemoryPromptSnapshots();

    // Re-enable AI and run backfill: stale prompt snapshot marks processed_at = NULL while keeping last-good summary readable, and queues ai_process
    db.prepare(
      "UPDATE app_settings SET value = 'true', updated_at = ? WHERE key = 'ai_enabled'",
    ).run(now + 20);
    enqueueAiBackfill({ now: now + 30 });

    expect(
      db
        .prepare(
          "SELECT analysis_status, summary, processed_at FROM article_ai_metadata WHERE article_id = 'disabled-edit-art'",
        )
        .get(),
    ).toEqual({
      analysis_status: 'ready',
      summary: 'Fresh summary #3: Story Edited While AI Disabled',
      processed_at: null,
    });
    expect(
      db
        .prepare(
          "SELECT status FROM jobs WHERE type = 'ai_process' AND json_extract(payload, '$.articleId') = 'disabled-edit-art'",
        )
        .get(),
    ).toEqual({ status: 'queued' });

    // Running processArticle rejects stale self-reuse and replaces metadata with fresh LLM analysis of edited content
    await processArticle('disabled-edit-art');
    expect(llmInputs).toHaveLength(4);
    expect(llmInputs[3]?.content).toContain(
      'Completely rewritten postmortem body',
    );
    expect(
      db
        .prepare(
          "SELECT analysis_status, summary FROM article_ai_metadata WHERE article_id = 'disabled-edit-art'",
        )
        .get(),
    ).toEqual({
      analysis_status: 'ready',
      summary:
        'Fresh summary #4: Story Edited While AI Disabled (Full Postmortem)',
    });
  });

  it('splits buildReusableAnalysisQuery branches cleanly for #92 index compatibility and isolates cache reuse across provider, model, custom_base_url, and unattributed rows while preserving same-scope credential rotations', async () => {
    const { advanceAiConfigRevision } = await import('./config-revision');
    const { getConfiguredAiClient, getConfiguredAiModelScope } =
      await import('./runtime');
    const { buildReusableAnalysisQuery, processArticle } =
      await import('./processor');
    const db = testDb.db;
    const now = Date.now();

    const urlOnlyQuery = buildReusableAnalysisQuery('target-art', {
      url: 'https://shared.example/post',
      title: 'Short Item',
      content: 'Short teaser under 100 chars',
    });
    expect(urlOnlyQuery.sql).toContain('WHERE a.url = ?');
    expect(urlOnlyQuery.sql).not.toContain('UNION ALL');
    expect(urlOnlyQuery.sql).not.toContain('strip_html');
    expect(urlOnlyQuery.params).toEqual([
      'https://shared.example/post',
      'target-art',
    ]);

    const contentOnlyQuery = buildReusableAnalysisQuery('content-only-art', {
      url: '',
      title: 'Long Item',
      content: 'x'.repeat(120),
    });
    expect(contentOnlyQuery.sql).not.toContain('WHERE a.url = ?');
    expect(contentOnlyQuery.sql).not.toContain('UNION ALL');
    expect(contentOnlyQuery.sql).toContain(
      'a.normalized_title = LOWER(SUBSTR(?, 1, 239))',
    );
    expect(contentOnlyQuery.sql).not.toContain('strip_html');
    expect(contentOnlyQuery.params).toEqual(['Long Item', 'content-only-art']);

    const unionQuery = buildReusableAnalysisQuery('both-art', {
      url: 'https://shared.example/both',
      title: 'Both Item',
      content: 'x'.repeat(120),
    });
    expect(unionQuery.sql).toContain('UNION ALL');
    expect(unionQuery.params).toEqual([
      'https://shared.example/both',
      'both-art',
      'Both Item',
      'both-art',
    ]);

    expect(
      buildReusableAnalysisQuery('empty-art', {
        url: '',
        title: 'Short',
        content: 'Too short for content match',
      }),
    ).toEqual({ sql: '', params: [] });

    insertTestFeed(db, {
      id: 'feed-scope-a',
      url: 'https://example.com/scope-a.xml',
      now,
    });
    insertTestFeed(db, {
      id: 'feed-scope-b',
      url: 'https://example.com/scope-b.xml',
      now,
    });

    // Unattributed legacy row is not reused when a concrete modelScope is active
    insertTestArticle(db, {
      id: 'legacy-unattributed',
      feedId: 'feed-scope-a',
      url: 'https://shared.example/scoped-story',
      title: 'Scoped Story',
      content:
        'Long body text exceeding one hundred characters so both URL and content branches participate in reusable lookup.',
      now,
    });
    db.prepare(
      `INSERT INTO article_ai_metadata
       (id, article_id, summary, ai_relevance_score, analysis_status, processed_at, created_at)
       VALUES ('meta-legacy', 'legacy-unattributed', 'Unattributed summary', 0.4, 'ready', ?, ?)`,
    ).run(now - 5000, now - 5000);

    let activeScope = {
      providerId: 'openai',
      modelId: 'gpt-4o-mini',
      customBaseUrl: '',
    };
    vi.mocked(getConfiguredAiModelScope).mockImplementation(() => activeScope);

    const calls: string[] = [];
    vi.mocked(getConfiguredAiClient).mockImplementation(
      async () =>
        ({
          analyzeArticleWithMeta: async () => {
            const tag = `${activeScope.providerId}:${activeScope.modelId}:${activeScope.customBaseUrl}`;
            calls.push(tag);
            return {
              analysis: {
                summary: `Summary from ${tag}`,
                relevanceScore: 0.88,
              },
              model: activeScope.modelId,
            };
          },
        }) as never,
    );

    insertTestArticle(db, {
      id: 'scoped-art-1',
      feedId: 'feed-scope-b',
      url: 'https://shared.example/scoped-story',
      title: 'Scoped Story',
      content:
        'Long body text exceeding one hundred characters so both URL and content branches participate in reusable lookup.',
      now,
    });
    await processArticle('scoped-art-1');
    expect(calls).toEqual(['openai:gpt-4o-mini:']);
    expect(
      db
        .prepare(
          "SELECT provider_id, model_id, custom_base_url FROM article_ai_metadata WHERE article_id = 'scoped-art-1'",
        )
        .get(),
    ).toEqual({
      provider_id: 'openai',
      model_id: 'gpt-4o-mini',
      custom_base_url: '',
    });

    // Credential rotation on the SAME (providerId, modelId, customBaseUrl) reuses ready analysis across revision bump
    advanceAiConfigRevision(now + 10, db);
    insertTestFeed(db, {
      id: 'feed-scope-c',
      url: 'https://example.com/scope-c.xml',
      now,
    });
    insertTestArticle(db, {
      id: 'scoped-art-same-model',
      feedId: 'feed-scope-c',
      url: 'https://shared.example/scoped-story',
      title: 'Scoped Story',
      content:
        'Long body text exceeding one hundred characters so both URL and content branches participate in reusable lookup.',
      now,
    });
    const sameModelResult = await processArticle('scoped-art-same-model');
    expect(sameModelResult).toEqual({ cached: true });
    expect(calls).toEqual(['openai:gpt-4o-mini:']);

    // Switching modelId isolates both self-reuse and cross-article cache reuse even without bumping ai_config_revision
    activeScope = {
      providerId: 'openai',
      modelId: 'gpt-4.1',
      customBaseUrl: '',
    };
    await processArticle('scoped-art-1');
    expect(calls).toEqual(['openai:gpt-4o-mini:', 'openai:gpt-4.1:']);

    // Switching customBaseUrl also isolates cache reuse, while trailing slashes match the same normalized scope
    activeScope = {
      providerId: 'openai',
      modelId: 'gpt-4.1',
      customBaseUrl: 'http://127.0.0.1:11434/v1',
    };
    await processArticle('scoped-art-same-model');
    expect(calls).toEqual([
      'openai:gpt-4o-mini:',
      'openai:gpt-4.1:',
      'openai:gpt-4.1:http://127.0.0.1:11434/v1',
    ]);

    activeScope = {
      providerId: 'openai',
      modelId: 'gpt-4.1',
      customBaseUrl: 'http://127.0.0.1:11434/v1/',
    };
    await processArticle('scoped-art-same-model');
    expect(calls).toHaveLength(3);

    const v23UnionQuery = buildReusableAnalysisQuery(
      'probe-id',
      {
        url: 'https://shared.example/scoped-story',
        title: 'Scoped Story',
        content: 'x'.repeat(120),
      },
      {
        providerId: 'openai',
        modelId: 'gpt-4.1',
        customBaseUrl: 'http://127.0.0.1:11434/v1///',
      },
    );
    expect(v23UnionQuery.params).toEqual([
      'https://shared.example/scoped-story',
      'probe-id',
      'openai',
      'gpt-4.1',
      'http://127.0.0.1:11434/v1',
      'Scoped Story',
      'probe-id',
      'openai',
      'gpt-4.1',
      'http://127.0.0.1:11434/v1',
    ]);
    const v23Plan = (
      db
        .prepare(`EXPLAIN QUERY PLAN ${v23UnionQuery.sql}`)
        .all(...v23UnionQuery.params) as Array<{ detail: string }>
    ).map((row) => row.detail);
    expect(
      v23Plan.some((d) => d.includes('SEARCH a USING INDEX idx_articles_url')),
    ).toBe(true);
    expect(
      v23Plan.some((d) =>
        d.includes('SEARCH a USING INDEX idx_articles_normalized_title'),
      ),
    ).toBe(true);
    expect(v23Plan.some((d) => d.startsWith('SCAN '))).toBe(false);
  });

  it('isolates reusable analysis cache across provider, model, custom base URL, and unattributed legacy rows while preserving hits across credential rotations', async () => {
    const { advanceAiConfigRevision } = await import('./config-revision');
    const { getConfiguredAiClient, getConfiguredAiModelScope } =
      await import('./runtime');
    const { processArticle } = await import('./processor');
    const db = testDb.db;
    const now = Date.now();
    const longBody =
      'Comprehensive compiler optimization writeup with register allocation benchmarks and loop vectorization numbers. '.repeat(
        4,
      );

    insertTestFeed(db, {
      id: 'feed-iso-legacy',
      url: 'https://example.com/iso-legacy.xml',
      now,
    });
    insertTestFeed(db, {
      id: 'feed-iso-a',
      url: 'https://example.com/iso-a.xml',
      now,
    });
    insertTestFeed(db, {
      id: 'feed-iso-b',
      url: 'https://example.com/iso-b.xml',
      now,
    });

    let currentConfig = {
      providerId: 'openrouter',
      modelId: 'deepseek/deepseek-chat',
      rawCustomBaseUrl: 'https://gateway-a.example/v1/',
    };

    const setActiveScope = (opts: {
      providerId: string;
      modelId: string;
      customBaseUrl?: string | null;
    }) => {
      currentConfig = {
        providerId: opts.providerId,
        modelId: opts.modelId,
        rawCustomBaseUrl: opts.customBaseUrl ?? '',
      };
      vi.mocked(getConfiguredAiModelScope).mockReturnValue({
        providerId: opts.providerId.trim(),
        modelId: opts.modelId.trim(),
        customBaseUrl: (opts.customBaseUrl ?? '').trim().replace(/\/+$/, ''),
      });
    };

    // 0. Pre-upgrade legacy ready row with unattributed ('', '', '') scope must not be reused once a concrete model is active
    insertTestArticle(db, {
      id: 'iso-legacy-unattributed',
      feedId: 'feed-iso-legacy',
      guid: 'g-iso-0',
      url: 'https://shared.example/compiler-post',
      title: 'Compiler Vectorization Deep Dive',
      content: longBody,
      now: now - 100,
    });
    db.prepare(
      `INSERT INTO article_ai_metadata
       (id, article_id, summary, provider_id, model_id, custom_base_url, analysis_status, analysis_error, processed_at, created_at)
       VALUES ('meta-legacy-0', 'iso-legacy-unattributed', 'Unattributed legacy summary', '', '', '', 'ready', '', ?, ?)`,
    ).run(now - 100, now - 100);

    // 0b. Pre-v23 #266-evidenced ready row (provider_id/model_id/custom_base_url = '', but valid persisted prompt snapshot)
    //     is reused when active modelScope matches its snapshot, and isolated when modelScope differs
    const { normalizeArticlePromptInput, normalizeArticleRankingInput } =
      await import('./prompts');
    const { recordPromptSnapshot, resetInMemoryPromptSnapshots } =
      await import('./prompt-snapshots');
    insertTestArticle(db, {
      id: 'iso-pre-v23-snapshot',
      feedId: 'feed-iso-legacy',
      guid: 'g-iso-0b',
      url: 'https://shared.example/pre-v23-post',
      title: 'Pre-v23 Snapshot Story',
      content: longBody,
      now: now - 50,
    });
    db.prepare(
      `INSERT INTO article_ai_metadata
       (id, article_id, summary, provider_id, model_id, custom_base_url, analysis_status, analysis_error, processed_at, created_at)
       VALUES ('meta-pre-v23', 'iso-pre-v23-snapshot', 'Summary from pre-v23 #266 snapshot', '', '', '', 'ready', '', ?, ?)`,
    ).run(now - 50, now - 50);
    recordPromptSnapshot(
      db,
      'iso-pre-v23-snapshot',
      {
        metadataId: 'meta-pre-v23',
        createdAt: now - 50,
        revision: 0,
        promptInput: normalizeArticlePromptInput({
          title: 'Pre-v23 Snapshot Story',
          author: '',
          categories: [],
          summary: '',
          content: longBody,
        }),
        rankingInput: normalizeArticleRankingInput({
          title: 'Pre-v23 Snapshot Story',
          author: '',
          categories: [],
          summary: '',
          aiSummary: 'Summary from pre-v23 #266 snapshot',
          content: longBody,
        }),
        modelScope: {
          providerId: 'openrouter',
          modelId: 'deepseek/deepseek-chat',
          customBaseUrl: 'https://gateway-a.example/v1/',
        },
      },
      now - 50,
    );
    resetInMemoryPromptSnapshots();

    // 1. Analyze original article under openrouter / deepseek-chat / gateway-a
    setActiveScope({
      providerId: 'openrouter',
      modelId: 'deepseek/deepseek-chat',
      customBaseUrl: 'https://gateway-a.example/v1/',
    });

    insertTestArticle(db, {
      id: 'iso-orig',
      feedId: 'feed-iso-a',
      guid: 'g-iso-1',
      url: 'https://shared.example/compiler-post',
      title: 'Compiler Vectorization Deep Dive',
      content: longBody,
      now,
    });

    let llmCallCount = 0;
    vi.mocked(getConfiguredAiClient).mockImplementation(
      async () =>
        ({
          analyzeArticleWithMeta: async () => {
            llmCallCount += 1;
            return {
              analysis: {
                summary: `Summary from ${currentConfig.providerId}:${currentConfig.modelId}@${currentConfig.rawCustomBaseUrl || 'default'}`,
                topics: ['compilers'],
                relevanceScore: 0.88,
                noveltyScore: 0.77,
                qualityScore: 0.91,
                signals: ['technical_depth'],
              },
              model: `${currentConfig.modelId}-20261101`,
              usage: { total_tokens: 150 },
            };
          },
        }) as never,
    );

    const firstTelemetry = await processArticle('iso-orig');
    expect(firstTelemetry?.cached).toBeUndefined();
    expect(llmCallCount).toBe(1);
    expect(
      db
        .prepare(
          "SELECT provider_id, model_id, custom_base_url, summary FROM article_ai_metadata WHERE article_id = 'iso-orig'",
        )
        .get(),
    ).toEqual({
      provider_id: 'openrouter',
      model_id: 'deepseek/deepseek-chat',
      custom_base_url: 'https://gateway-a.example/v1',
      summary:
        'Summary from openrouter:deepseek/deepseek-chat@https://gateway-a.example/v1/',
    });

    // 2. Credential rotation (advancing ai_config_revision) on the SAME provider/model/base URL still reuses cache
    advanceAiConfigRevision(now + 5, db);
    setActiveScope({
      providerId: 'openrouter',
      modelId: 'deepseek/deepseek-chat',
      customBaseUrl: 'https://gateway-a.example/v1',
    });
    insertTestArticle(db, {
      id: 'iso-same-scope-hit',
      feedId: 'feed-iso-b',
      guid: 'g-iso-2',
      url: 'https://mirror.example/compiler-post',
      title: '  <h1>compiler vectorization deep dive</h1> ',
      content: `<article>${longBody}</article>`,
      now: now + 10,
    });
    const rotatedKeyHit = await processArticle('iso-same-scope-hit');
    expect(rotatedKeyHit).toEqual({ cached: true });
    expect(llmCallCount).toBe(1);

    // 3. Switching model_id within same provider isolates cache -> calls new model
    advanceAiConfigRevision(now + 15, db);
    setActiveScope({
      providerId: 'openrouter',
      modelId: 'anthropic/claude-3.5-sonnet',
      customBaseUrl: 'https://gateway-a.example/v1',
    });
    insertTestArticle(db, {
      id: 'iso-diff-model',
      feedId: 'feed-iso-b',
      guid: 'g-iso-3',
      url: 'https://shared.example/compiler-post',
      title: 'Compiler Vectorization Deep Dive',
      content: longBody,
      now: now + 20,
    });
    const diffModelRes = await processArticle('iso-diff-model');
    expect(diffModelRes?.cached).toBeUndefined();
    expect(llmCallCount).toBe(2);

    // 4. Switching provider_id isolates cache -> calls new provider
    advanceAiConfigRevision(now + 25, db);
    setActiveScope({
      providerId: 'openai',
      modelId: 'gpt-4o-mini',
      customBaseUrl: null,
    });
    insertTestArticle(db, {
      id: 'iso-diff-provider',
      feedId: 'feed-iso-b',
      guid: 'g-iso-4',
      url: 'https://shared.example/compiler-post',
      title: 'Compiler Vectorization Deep Dive',
      content: longBody,
      now: now + 30,
    });
    const diffProviderRes = await processArticle('iso-diff-provider');
    expect(diffProviderRes?.cached).toBeUndefined();
    expect(llmCallCount).toBe(3);

    // 5. Switching custom_base_url on same provider+model isolates cache
    advanceAiConfigRevision(now + 35, db);
    setActiveScope({
      providerId: 'openai',
      modelId: 'gpt-4o-mini',
      customBaseUrl: 'https://custom-proxy.example/v1',
    });
    insertTestArticle(db, {
      id: 'iso-diff-baseurl',
      feedId: 'feed-iso-b',
      guid: 'g-iso-5',
      url: 'https://shared.example/compiler-post',
      title: 'Compiler Vectorization Deep Dive',
      content: longBody,
      now: now + 40,
    });
    const diffBaseRes = await processArticle('iso-diff-baseurl');
    expect(diffBaseRes?.cached).toBeUndefined();
    expect(llmCallCount).toBe(4);

    // 6. Switching back to original openrouter/deepseek-chat/gateway-a skips newer entries from other models and reuses matching entry
    advanceAiConfigRevision(now + 45, db);
    setActiveScope({
      providerId: 'openrouter',
      modelId: 'deepseek/deepseek-chat',
      customBaseUrl: 'https://gateway-a.example/v1',
    });
    insertTestArticle(db, {
      id: 'iso-return-original',
      feedId: 'feed-iso-b',
      guid: 'g-iso-6',
      url: 'https://shared.example/compiler-post',
      title: 'Compiler Vectorization Deep Dive',
      content: longBody,
      now: now + 50,
    });
    const returnRes = await processArticle('iso-return-original');
    expect(returnRes).toEqual({ cached: true });
    expect(llmCallCount).toBe(4);
    expect(
      db
        .prepare(
          "SELECT summary, provider_id, model_id FROM article_ai_metadata WHERE article_id = 'iso-return-original'",
        )
        .get(),
    ).toEqual({
      summary:
        'Summary from openrouter:deepseek/deepseek-chat@https://gateway-a.example/v1/',
      provider_id: 'openrouter',
      model_id: 'deepseek/deepseek-chat',
    });

    // 7. Pre-v23 #266 snapshot-evidenced row (provider_id/model_id/custom_base_url = '') reuses on matching scope
    //    even after revision bumps, and does NOT reuse when switched to a different model scope
    insertTestArticle(db, {
      id: 'iso-pre-v23-hit',
      feedId: 'feed-iso-b',
      guid: 'g-iso-7',
      url: 'https://shared.example/pre-v23-post',
      title: 'Pre-v23 Snapshot Story',
      content: longBody,
      now: now + 60,
    });
    const preV23Hit = await processArticle('iso-pre-v23-hit');
    expect(preV23Hit).toEqual({ cached: true });
    expect(llmCallCount).toBe(4);
    expect(
      db
        .prepare(
          "SELECT summary, provider_id, model_id, custom_base_url FROM article_ai_metadata WHERE article_id = 'iso-pre-v23-hit'",
        )
        .get(),
    ).toEqual({
      summary: 'Summary from pre-v23 #266 snapshot',
      provider_id: 'openrouter',
      model_id: 'deepseek/deepseek-chat',
      custom_base_url: 'https://gateway-a.example/v1',
    });

    // Switching to openai/gpt-4o-mini must NOT reuse a pre-v23 row whose #266 snapshot belonged to another model
    insertTestArticle(db, {
      id: 'iso-pre-v23-other-model-source',
      feedId: 'feed-iso-legacy',
      guid: 'g-iso-8-src',
      url: 'https://shared.example/pre-v23-mismatch',
      title: 'Pre-v23 Mismatched Scope Story',
      content: longBody,
      now: now - 40,
    });
    db.prepare(
      `INSERT INTO article_ai_metadata
       (id, article_id, summary, provider_id, model_id, custom_base_url, analysis_status, analysis_error, processed_at, created_at)
       VALUES ('meta-pre-v23-mismatch', 'iso-pre-v23-other-model-source', 'Anthropic pre-v23 summary', '', '', '', 'ready', '', ?, ?)`,
    ).run(now - 40, now - 40);
    recordPromptSnapshot(
      db,
      'iso-pre-v23-other-model-source',
      {
        metadataId: 'meta-pre-v23-mismatch',
        createdAt: now - 40,
        revision: 0,
        promptInput: normalizeArticlePromptInput({
          title: 'Pre-v23 Mismatched Scope Story',
          author: '',
          categories: [],
          summary: '',
          content: longBody,
        }),
        rankingInput: normalizeArticleRankingInput({
          title: 'Pre-v23 Mismatched Scope Story',
          author: '',
          categories: [],
          summary: '',
          aiSummary: 'Anthropic pre-v23 summary',
          content: longBody,
        }),
        modelScope: {
          providerId: 'anthropic',
          modelId: 'claude-3-5-sonnet',
          customBaseUrl: '',
        },
      },
      now - 40,
    );
    resetInMemoryPromptSnapshots();
    setActiveScope({
      providerId: 'openai',
      modelId: 'gpt-4o-mini',
      customBaseUrl: null,
    });
    insertTestArticle(db, {
      id: 'iso-pre-v23-other-model-target',
      feedId: 'feed-iso-b',
      guid: 'g-iso-8-dst',
      url: 'https://shared.example/pre-v23-mismatch',
      title: 'Pre-v23 Mismatched Scope Story',
      content: longBody,
      now: now + 70,
    });
    const preV23Mismatch = await processArticle(
      'iso-pre-v23-other-model-target',
    );
    expect(preV23Mismatch?.cached).toBeUndefined();
    expect(llmCallCount).toBe(5);
  });

  it('maintains indexed B-tree SEARCH plans with zero table SCANs on a populated ANALYZEd database', async () => {
    const { buildReusableAnalysisQuery } = await import('./processor');
    const db = testDb.db;
    const now = Date.now();
    const longBody = `${'Populated benchmark article body text for SQLite planner verification. '.repeat(3)}end`;

    db.transaction(() => {
      for (let f = 1; f <= 5; f += 1) {
        insertTestFeed(db, {
          id: `pop-feed-${f}`,
          url: `https://example.com/pop-${f}.xml`,
          title: `Populated Feed ${f}`,
          now,
        });
      }

      const insertArt = db.prepare(
        `INSERT INTO articles
         (id, feed_id, guid, url, title, summary, content, fetched_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const insertMeta = db.prepare(
        `INSERT INTO article_ai_metadata
         (id, article_id, summary, provider_id, model_id, custom_base_url, analysis_status, analysis_error, processed_at, created_at)
         VALUES (?, ?, ?, ?, ?, '', ?, ?, ?, ?)`,
      );

      // 1,500 articles where ~96% share the active ('openai', 'gpt-4o-mini') 'ready' scope
      for (let i = 0; i < 1500; i += 1) {
        const id = `pop-art-${i}`;
        const feedId = `pop-feed-${(i % 5) + 1}`;
        const isFailure = i % 25 === 0;
        const status = isFailure
          ? i % 50 === 0
            ? 'failed'
            : 'skipped'
          : 'ready';
        const ts = now - i * 1000;
        insertArt.run(
          id,
          feedId,
          `guid-${i}`,
          `https://articles.example/story-${i}`,
          `Article Headline Number ${i} — Systems Report`,
          'Summary snippet',
          longBody,
          ts,
          ts,
          ts,
        );
        insertMeta.run(
          `pop-meta-${i}`,
          id,
          isFailure ? '' : `Summary ${i}`,
          'openai',
          'gpt-4o-mini',
          status,
          isFailure ? 'Upstream timeout' : '',
          ts,
          ts,
        );
      }
    })();

    // Populate sqlite_stat1 so SQLite knows 96% of article_ai_metadata rows match ('ready', 'openai', 'gpt-4o-mini')
    db.exec('ANALYZE');

    const activeScope = {
      providerId: 'openai',
      modelId: 'gpt-4o-mini',
      customBaseUrl: '',
    };

    const urlOnly = buildReusableAnalysisQuery(
      'probe-id',
      {
        url: 'https://articles.example/story-42',
        title: 'Article Headline Number 42 — Systems Report',
        content: 'Short body',
      },
      activeScope,
    );
    const urlPlan = (
      db
        .prepare(`EXPLAIN QUERY PLAN ${urlOnly.sql}`)
        .all(...urlOnly.params) as Array<{ detail: string }>
    ).map((r) => r.detail);
    expect(
      urlPlan.some((d) => d.includes('SEARCH a USING INDEX idx_articles_url')),
    ).toBe(true);
    expect(urlPlan.some((d) => d.startsWith('SCAN '))).toBe(false);

    const titleOnly = buildReusableAnalysisQuery(
      'probe-id',
      {
        url: '',
        title: 'Article Headline Number 42 — Systems Report',
        content: longBody,
      },
      activeScope,
    );
    const titlePlan = (
      db
        .prepare(`EXPLAIN QUERY PLAN ${titleOnly.sql}`)
        .all(...titleOnly.params) as Array<{ detail: string }>
    ).map((r) => r.detail);
    expect(
      titlePlan.some((d) =>
        d.includes('SEARCH a USING INDEX idx_articles_normalized_title'),
      ),
    ).toBe(true);
    expect(titlePlan.some((d) => d.startsWith('SCAN '))).toBe(false);

    const unionBoth = buildReusableAnalysisQuery(
      'probe-id',
      {
        url: 'https://articles.example/story-42',
        title: 'Article Headline Number 42 — Systems Report',
        content: longBody,
      },
      activeScope,
    );
    const unionPlan = (
      db
        .prepare(`EXPLAIN QUERY PLAN ${unionBoth.sql}`)
        .all(...unionBoth.params) as Array<{ detail: string }>
    ).map((r) => r.detail);
    expect(
      unionPlan.some((d) =>
        d.includes('SEARCH a USING INDEX idx_articles_url'),
      ),
    ).toBe(true);
    expect(
      unionPlan.some((d) =>
        d.includes('SEARCH a USING INDEX idx_articles_normalized_title'),
      ),
    ).toBe(true);
    expect(unionPlan.some((d) => d.startsWith('SCAN '))).toBe(false);

    // Status count query from GET /api/ai/config uses covering index
    const statusGroupPlan = (
      db
        .prepare(
          `EXPLAIN QUERY PLAN
           SELECT analysis_status, COUNT(*) AS count
           FROM article_ai_metadata
           GROUP BY analysis_status`,
        )
        .all() as Array<{ detail: string }>
    ).map((r) => r.detail);
    expect(
      statusGroupPlan.some((d) =>
        d.includes(
          'USING COVERING INDEX idx_article_ai_metadata_status_recency',
        ),
      ),
    ).toBe(true);

    // Recent failures 3-table join query from GET /api/ai/config uses status+recency index with zero table SCANs
    const recentFailuresPlan = (
      db
        .prepare(
          `EXPLAIN QUERY PLAN
           SELECT am.article_id, a.title, f.title AS feed_title,
                  am.analysis_status, am.analysis_error, am.processed_at
           FROM article_ai_metadata am
           JOIN articles a ON a.id = am.article_id
           JOIN feeds f ON f.id = a.feed_id
           WHERE am.analysis_status IN ('failed', 'skipped')
             AND COALESCE(am.analysis_error, '') != ''
           ORDER BY COALESCE(am.processed_at, am.created_at) DESC
           LIMIT 12`,
        )
        .all() as Array<{ detail: string }>
    ).map((r) => r.detail);
    expect(
      recentFailuresPlan.some((d) =>
        d.includes('idx_article_ai_metadata_status_recency'),
      ),
    ).toBe(true);
    expect(recentFailuresPlan.some((d) => d.startsWith('SCAN '))).toBe(false);
  });

  it('refreshes stale ready summaries across interactive hide_on_open crawls while preserving last-good summaries and skipping unupgraded opens', async () => {
    const { getConfiguredAiClient } = await import('./runtime');
    const { applyArticleContentUpgrade } =
      await import('#lib/server/feed/article-crawl.ts');
    const { applyArticleState } = await import('#lib/server/article-state.ts');
    const { runDueJobs } = await import('#lib/server/feed/job-queue.ts');
    const { canAnalyzeExistingArticle } = await import('./eligibility');
    const db = testDb.db;
    const now = Date.now();

    db.prepare(
      `INSERT INTO app_settings (key, value, updated_at)
       VALUES ('hide_on_open', 'true', ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    ).run(now);

    insertTestFeed(db, {
      id: 'feed-hoo-sources',
      url: 'https://example.com/hoo-sources.xml',
      enabled: true,
      now,
    });

    const sources = ['app_open', 'manual', 'archive'] as const;
    for (const source of sources) {
      const id = `hoo-${source}`;
      insertTestArticle(db, {
        id,
        feedId: 'feed-hoo-sources',
        url: `https://example.com/${id}`,
        title: `Teaser ${source}`,
        summary: 'Brief RSS teaser.',
        content: '<p>Brief RSS teaser.</p>',
        jevScore: 0.84,
        now,
      });
      db.prepare(
        `INSERT INTO article_ai_metadata
         (id, article_id, summary, topics, ai_relevance_score, analysis_status, processed_at, created_at)
         VALUES (?, ?, ?, '["teaser"]', 0.6, 'ready', ?, ?)`,
      ).run(
        `meta-${id}`,
        id,
        `Teaser AI summary (${source})`,
        now - 5_000,
        now - 5_000,
      );

      applyArticleState({ articleIds: [id], action: 'open' });
      expect(
        db
          .prepare('SELECT read, hidden, saved FROM articles WHERE id = ?')
          .get(id),
      ).toEqual({ read: 1, hidden: 1, saved: 0 });
      // Before crawl upgrade, settled ready hide_on_open row stays ineligible
      expect(canAnalyzeExistingArticle(id, { interactive: true, db })).toBe(
        false,
      );

      const outcome = applyArticleContentUpgrade(id, {
        content: `<article><p>Full extracted ${source} investigation body with concrete benchmark findings.</p></article>`,
        source,
        now: now + 100,
      });
      expect(outcome.status).toBe('upgraded');
      expect(outcome.queuedWork).toBe(true);

      // Last-good summary and jev_score remain intact while processed_at is null and interactive job is queued
      expect(
        db
          .prepare(
            'SELECT summary, analysis_status, processed_at FROM article_ai_metadata WHERE article_id = ?',
          )
          .get(id),
      ).toEqual({
        summary: `Teaser AI summary (${source})`,
        analysis_status: 'ready',
        processed_at: null,
      });
      expect(
        db
          .prepare('SELECT jev_score FROM articles WHERE id = ?')
          .pluck()
          .get(id),
      ).toBe(0.84);
      expect(
        db
          .prepare(
            "SELECT status, json_extract(payload, '$.interactive') AS interactive FROM jobs WHERE type = 'ai_process' AND json_extract(payload, '$.articleId') = ?",
          )
          .all(id),
      ).toEqual([{ status: 'queued', interactive: 1 }]);
    }

    // Unupgraded ready article opened under hide_on_open keeps processed_at set and queues 0 AI jobs
    insertTestArticle(db, {
      id: 'hoo-no-crawl',
      feedId: 'feed-hoo-sources',
      url: 'https://example.com/hoo-no-crawl',
      title: 'Already Full Story',
      summary: 'Summary',
      content: '<p>Full inline RSS body that does not run a crawl upgrade.</p>',
      jevScore: 0.79,
      now,
    });
    db.prepare(
      `INSERT INTO article_ai_metadata
       (id, article_id, summary, analysis_status, processed_at, created_at)
       VALUES ('meta-hoo-no-crawl', 'hoo-no-crawl', 'Settled summary', 'ready', ?, ?)`,
    ).run(now - 2_000, now - 2_000);
    applyArticleState({ articleIds: ['hoo-no-crawl'], action: 'open' });
    expect(
      canAnalyzeExistingArticle('hoo-no-crawl', { interactive: true, db }),
    ).toBe(false);

    const analyzeMock = vi.fn(
      async (input: { title: string; content: string }) => ({
        summary: `Grounded summary for ${input.title}: ${input.content.slice(0, 32)}`,
        topics: ['full-text'],
        relevanceScore: 0.91,
      }),
    );
    vi.mocked(getConfiguredAiClient).mockResolvedValue({
      analyzeArticle: analyzeMock,
    } as never);

    await runDueJobs({ now: now + 500, maxJobs: 10 });
    expect(analyzeMock).toHaveBeenCalledTimes(3);

    for (const source of sources) {
      const id = `hoo-${source}`;
      const refreshed = db
        .prepare(
          'SELECT summary, analysis_status, processed_at FROM article_ai_metadata WHERE article_id = ?',
        )
        .get(id) as {
        summary: string;
        analysis_status: string;
        processed_at: number | null;
      };
      expect(refreshed.analysis_status).toBe('ready');
      expect(refreshed.summary).toContain(
        `Grounded summary for Teaser ${source}`,
      );
      expect(refreshed.processed_at).toBeTypeOf('number');
      expect(
        db
          .prepare('SELECT jev_score FROM articles WHERE id = ?')
          .pluck()
          .get(id),
      ).toBe(0.84);
      // Settled again after refresh: no repeat eligibility without another upgrade
      expect(canAnalyzeExistingArticle(id, { interactive: true, db })).toBe(
        false,
      );
    }
  });

  it('recovers unhidden or restored read items and older untracked bookmarks while skipping unchanged 1,600-character prefixes', async () => {
    const { getConfiguredAiClient } = await import('./runtime');
    const { processArticle } = await import('./processor');
    const { applyArticleState } = await import('#lib/server/article-state.ts');
    const { enqueueAiBackfill, runDueJobs } =
      await import('#lib/server/feed/job-queue.ts');
    const db = testDb.db;
    const now = Date.now();

    insertTestFeed(db, {
      id: 'feed-recover',
      url: 'https://example.com/recover.xml',
      enabled: true,
      now,
    });

    let callIndex = 0;
    const analyzeMock = vi.fn(async (input: { title: string }) => {
      callIndex += 1;
      return {
        summary: `Summary #${callIndex} for ${input.title}`,
        topics: ['recovered'],
        relevanceScore: 0.85,
      };
    });
    vi.mocked(getConfiguredAiClient).mockResolvedValue({
      analyzeArticle: analyzeMock,
    } as never);

    // 1. Tracked teaser articles later hidden on open and upgraded without clearing processed_at -> recovered on unhide and restore
    for (const [id, action] of [
      ['art-unhide-read', 'unhide'],
      ['art-restore-read', 'restore'],
    ] as const) {
      insertTestArticle(db, {
        id,
        feedId: 'feed-recover',
        url: `https://example.com/${id}`,
        title: `Read ${action}`,
        summary: 'Initial short teaser.',
        content: '<p>Initial short teaser.</p>',
        now: now - 10_000,
      });
      await processArticle(id);
      applyArticleState({ articleIds: [id], action: 'open' });
      applyArticleState({ articleIds: [id], action: 'hide' });
      // Simulate body upgraded while hidden with processed_at still non-null
      db.prepare(
        'UPDATE articles SET content = ?, updated_at = ? WHERE id = ?',
      ).run(
        `<p>Expanded full body text for ${id} after reader extraction.</p>`,
        now - 6_000,
        id,
      );

      applyArticleState({ articleIds: [id], action });
      expect(
        db
          .prepare(
            'SELECT analysis_status, processed_at FROM article_ai_metadata WHERE article_id = ?',
          )
          .get(id),
      ).toEqual({
        analysis_status: 'ready',
        processed_at: null,
      });
      expect(
        db
          .prepare(
            "SELECT status FROM jobs WHERE type = 'ai_process' AND status = 'queued' AND json_extract(payload, '$.articleId') = ?",
          )
          .get(id),
      ).toEqual({ status: 'queued' });
    }

    // 2. Pre-#266 untracked articles (absent from ai_prompt_snapshots) with newer upgraded article_crawl:
    //    (a) recovered when user saves bookmark, (b) recovered by enqueueAiBackfill when already saved
    insertTestArticle(db, {
      id: 'art-untracked-save',
      feedId: 'feed-recover',
      url: 'https://example.com/untracked-save',
      title: 'Untracked Save Bookmark',
      summary: 'Old teaser',
      content: '<p>Full crawled text for untracked bookmark saved later.</p>',
      read: true,
      hidden: true,
      saved: false,
      now: now - 10_000,
    });
    db.prepare(
      `INSERT INTO article_ai_metadata
       (id, article_id, summary, analysis_status, processed_at, created_at)
       VALUES ('meta-untracked-save', 'art-untracked-save', 'Legacy teaser summary', 'ready', ?, ?)`,
    ).run(now - 9_000, now - 9_000);
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, result, completed_at, created_at)
       VALUES ('crawl-untracked-save', 'article_crawl', 'completed', ?, ?, ?, ?)`,
    ).run(
      JSON.stringify({
        articleId: 'art-untracked-save',
        feedId: 'feed-recover',
      }),
      JSON.stringify({
        upgraded: true,
        status: 'upgraded',
        source: 'app_open',
      }),
      now - 4_000,
      now - 4_000,
    );

    applyArticleState({
      articleIds: ['art-untracked-save'],
      action: 'save',
    });
    expect(
      db
        .prepare(
          'SELECT summary, analysis_status, processed_at FROM article_ai_metadata WHERE article_id = ?',
        )
        .get('art-untracked-save'),
    ).toEqual({
      summary: 'Legacy teaser summary',
      analysis_status: 'ready',
      processed_at: null,
    });

    insertTestArticle(db, {
      id: 'art-untracked-older-bookmark',
      feedId: 'feed-recover',
      url: 'https://example.com/untracked-older',
      title: 'Older Saved Bookmark',
      summary: 'Old teaser',
      content:
        '<p>Full crawled text for older pre-snapshot saved bookmark.</p>',
      read: true,
      hidden: true,
      saved: true,
      now: now - 10_000,
    });
    db.prepare(
      `INSERT INTO article_ai_metadata
       (id, article_id, summary, analysis_status, processed_at, created_at)
       VALUES ('meta-untracked-older', 'art-untracked-older-bookmark', 'Older bookmark teaser summary', 'ready', ?, ?)`,
    ).run(now - 9_000, now - 9_000);
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, result, completed_at, created_at)
       VALUES ('crawl-untracked-older', 'article_crawl', 'completed', ?, ?, ?, ?)`,
    ).run(
      JSON.stringify({
        articleId: 'art-untracked-older-bookmark',
        feedId: 'feed-recover',
      }),
      JSON.stringify({ upgraded: true, status: 'upgraded', source: 'manual' }),
      now - 4_000,
      now - 4_000,
    );

    // 3. Tracked bookmark with unchanged 1,600-character prefix and newer crawl upgrade skips re-analysis
    const prefix1700 =
      'Deterministic compiler optimization pass analysis. '.repeat(36);
    expect(prefix1700.length).toBeGreaterThan(1650);
    insertTestArticle(db, {
      id: 'art-tracked-1600-same',
      feedId: 'feed-recover',
      url: 'https://example.com/tracked-1600',
      title: 'Compiler Pass Notes',
      summary: 'Short summary',
      content: `<p>${prefix1700}</p>`,
      saved: true,
      now: now - 10_000,
    });
    await processArticle('art-tracked-1600-same');
    const settled1600ProcessedAt = db
      .prepare(
        'SELECT processed_at FROM article_ai_metadata WHERE article_id = ?',
      )
      .pluck()
      .get('art-tracked-1600-same') as number;
    db.prepare(
      'UPDATE articles SET content = ?, updated_at = ? WHERE id = ?',
    ).run(
      `<p>${prefix1700} Tail appendix after character 1700 that does not alter prompt input.</p>`,
      now + 1_000,
      'art-tracked-1600-same',
    );
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, result, completed_at, created_at)
       VALUES ('crawl-tracked-1600', 'article_crawl', 'completed', ?, ?, ?, ?)`,
    ).run(
      JSON.stringify({
        articleId: 'art-tracked-1600-same',
        feedId: 'feed-recover',
      }),
      JSON.stringify({ upgraded: true, status: 'upgraded', source: 'manual' }),
      settled1600ProcessedAt + 5_000,
      settled1600ProcessedAt + 5_000,
    );

    analyzeMock.mockClear();
    expect(enqueueAiBackfill({ now: settled1600ProcessedAt + 6_000 })).toBe(1);
    expect(
      db
        .prepare(
          'SELECT processed_at FROM article_ai_metadata WHERE article_id = ?',
        )
        .pluck()
        .get('art-tracked-1600-same'),
    ).toBe(settled1600ProcessedAt);

    await runDueJobs({ now: settled1600ProcessedAt + 7_000, maxJobs: 10 });
    expect(analyzeMock).toHaveBeenCalledTimes(4);
    for (const id of [
      'art-unhide-read',
      'art-restore-read',
      'art-untracked-save',
      'art-untracked-older-bookmark',
    ]) {
      const meta = db
        .prepare(
          'SELECT summary, analysis_status, processed_at FROM article_ai_metadata WHERE article_id = ?',
        )
        .get(id) as {
        summary: string;
        analysis_status: string;
        processed_at: number | null;
      };
      expect(meta.analysis_status).toBe('ready');
      expect(meta.processed_at).toBeTypeOf('number');
      expect(meta.summary).toMatch(/^Summary #\d+ for /);
    }
  });

  it('settles processed_at when skipping textless stale ready rows and keeps processed_at set on textless feed updates', async () => {
    const { processArticle } = await import('./processor');
    const { enqueueAiBackfill } = await import('#lib/server/feed/job-queue.ts');
    const fetcherMod = await import('#lib/server/feed/fetcher.ts');
    const { ingestFeed } = await import('#lib/server/feed/ingester.ts');
    const db = testDb.db;
    const now = Date.now();

    insertTestFeed(db, {
      id: 'feed-textless-ready',
      url: 'https://example.com/textless-ready.xml',
      enabled: true,
      now,
    });

    // 1. Stale ready row (processed_at = NULL) with HTML-only markup settles processed_at on skip while preserving ready summary
    insertTestArticle(db, {
      id: 'art-stale-textless-ready',
      feedId: 'feed-textless-ready',
      url: 'https://example.com/photo-1',
      title: 'Photo Post',
      summary: '',
      content: '<figure><img src="https://example.com/photo.jpg"></figure>',
      now,
    });
    db.prepare(
      `INSERT INTO article_ai_metadata
       (id, article_id, summary, analysis_status, processed_at, created_at)
       VALUES ('meta-stale-textless', 'art-stale-textless-ready', 'Preserved photo summary', 'ready', NULL, ?)`,
    ).run(now - 5_000);

    await processArticle('art-stale-textless-ready');
    const settledMeta = db
      .prepare(
        'SELECT summary, analysis_status, analysis_error, processed_at FROM article_ai_metadata WHERE article_id = ?',
      )
      .get('art-stale-textless-ready') as {
      summary: string;
      analysis_status: string;
      analysis_error: string;
      processed_at: number | null;
    };
    expect(settledMeta.analysis_status).toBe('ready');
    expect(settledMeta.summary).toBe('Preserved photo summary');
    expect(settledMeta.analysis_error).toBe('');
    expect(settledMeta.processed_at).toBeTypeOf('number');
    expect(enqueueAiBackfill({ now: now + 1_000 })).toBe(0);

    // 2. Feed update that mutates title/markup on a ready article with zero readable text does NOT clear processed_at
    const initialProcessedAt = now - 2_000;
    db.prepare(
      `INSERT INTO articles
       (id, feed_id, guid, url, title, summary, content, fetched_at, created_at, updated_at)
       VALUES ('art-feed-textless-update', 'feed-textless-ready', 'guid-photo-2', 'https://example.com/photo-2', 'Original Gallery Title', '', '<div><img src="https://example.com/one.jpg"></div>', ?, ?, ?)`,
    ).run(now - 3_000, now - 3_000, now - 3_000);
    db.prepare(
      `INSERT INTO article_ai_metadata
       (id, article_id, summary, analysis_status, processed_at, created_at)
       VALUES ('meta-feed-textless', 'art-feed-textless-update', 'Keep gallery summary', 'ready', ?, ?)`,
    ).run(initialProcessedAt, initialProcessedAt);

    const fetchFeedSpy = vi
      .spyOn(fetcherMod, 'fetchFeed')
      .mockResolvedValueOnce({
        status: 'ok',
        feed: {
          title: 'Gallery Feed',
          description: '',
          siteUrl: 'https://example.com',
          items: [
            {
              guid: 'guid-photo-2',
              title: 'Updated Gallery Title Without Body Text',
              url: 'https://example.com/photo-2',
              summary: '',
              content: '<div><img src="https://example.com/two.jpg"></div>',
              author: '',
              publishedAt: now - 3_000,
              categories: [],
            },
          ],
        },
      } as never);
    try {
      await ingestFeed({ feedId: 'feed-textless-ready', now: now + 2_000 });
    } finally {
      fetchFeedSpy.mockRestore();
    }

    expect(
      db
        .prepare(
          'SELECT summary, analysis_status, processed_at FROM article_ai_metadata WHERE article_id = ?',
        )
        .get('art-feed-textless-update'),
    ).toEqual({
      summary: 'Keep gallery summary',
      analysis_status: 'ready',
      processed_at: initialProcessedAt,
    });
  });

  it('skips redundant app_settings writes on self-reused analyses and compacts incremental deltas losslessly across restarts', async () => {
    const { processArticle } = await import('./processor');
    const {
      AI_PROMPT_SNAPSHOTS_SETTING,
      AI_PROMPT_SNAPSHOT_DELTA_PREFIX,
      clearPersistedPromptSnapshots,
      readPersistedPromptSnapshotForRow,
      resetInMemoryPromptSnapshots,
    } = await import('./prompt-snapshots');
    const runtime = await import('./runtime');
    const db = testDb.db;
    const now = Date.now();

    vi.mocked(runtime.getConfiguredAiModelScope).mockReturnValue({
      providerId: 'openai',
      modelId: 'gpt-4o-mini',
      customBaseUrl: 'https://api.openai.com/v1',
    });
    db.prepare(
      `INSERT INTO app_settings (key, value, updated_at)
       VALUES ('ai_config_revision', '4', ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    ).run(now);

    insertTestFeed(db, {
      id: 'feed-delta-compact',
      url: 'https://example.com/delta-compact.xml',
      now,
    });

    // Process 70 distinct articles so incremental deltas exceed the 64-delta compaction threshold
    for (let i = 0; i < 70; i += 1) {
      insertTestArticle(db, {
        id: `delta-art-${i}`,
        feedId: 'feed-delta-compact',
        url: `https://example.com/delta-art-${i}`,
        title: `Delta Story ${i}`,
        content: `<p>Unique technical body content for delta compaction story ${i}.</p>`,
        now: now - (100 - i),
      });
      await processArticle(`delta-art-${i}`);
    }

    const deltaRowsAfter70 = Number(
      db
        .prepare('SELECT COUNT(*) FROM app_settings WHERE key LIKE ?')
        .pluck()
        .get(`${AI_PROMPT_SNAPSHOT_DELTA_PREFIX}%`) ?? 0,
    );
    // 65th write compacted into base 'ai_prompt_snapshots'; writes 66..70 left 5 small deltas
    expect(deltaRowsAfter70).toBeLessThan(10);
    expect(
      db
        .prepare('SELECT value FROM app_settings WHERE key = ?')
        .pluck()
        .get(AI_PROMPT_SNAPSHOTS_SETTING),
    ).toBeTypeOf('string');

    // Simulate restart and verify all 70 snapshots (both compacted base and trailing deltas) hydrate losslessly
    resetInMemoryPromptSnapshots();
    for (const checkIdx of [0, 32, 63, 64, 69]) {
      const meta = db
        .prepare(
          'SELECT id, created_at FROM article_ai_metadata WHERE article_id = ?',
        )
        .get(`delta-art-${checkIdx}`) as { id: string; created_at: number };
      expect(
        readPersistedPromptSnapshotForRow(db, `delta-art-${checkIdx}`, {
          metadataId: meta.id,
          createdAt: meta.created_at,
        }),
      ).toMatchObject({
        m: meta.id,
        c: meta.created_at,
        r: 4,
      });
    }

    // Self-reuse when hashes, scope, and revision match performs 0 app_settings writes
    db.prepare(
      "UPDATE article_ai_metadata SET processed_at = NULL WHERE article_id = 'delta-art-69'",
    ).run();

    let snapshotWrites = 0;
    const origPrepare = db.prepare.bind(db);
    const prepareSpy = vi.spyOn(db, 'prepare').mockImplementation(((
      sql: string,
    ) => {
      const stmt = origPrepare(sql);
      if (!sql.includes('INSERT INTO app_settings')) return stmt;
      return new Proxy(stmt, {
        get(target, prop, receiver) {
          const orig = Reflect.get(target, prop, receiver);
          if (prop === 'run' && typeof orig === 'function') {
            return (...args: unknown[]) => {
              if (String(args[0] ?? '').startsWith('ai_prompt_snapshots')) {
                snapshotWrites += 1;
              }
              return orig.apply(target, args);
            };
          }
          return typeof orig === 'function' ? orig.bind(target) : orig;
        },
      });
    }) as typeof db.prepare);

    try {
      await processArticle('delta-art-69');
      expect(snapshotWrites).toBe(0);
    } finally {
      prepareSpy.mockRestore();
    }

    clearPersistedPromptSnapshots(db);
    expect(
      Number(
        db
          .prepare(
            'SELECT COUNT(*) FROM app_settings WHERE key = ? OR key LIKE ?',
          )
          .pluck()
          .get(
            AI_PROMPT_SNAPSHOTS_SETTING,
            `${AI_PROMPT_SNAPSHOT_DELTA_PREFIX}%`,
          ) ?? 0,
      ),
    ).toBe(0);
  });

  it('skips summary and content reads on steady-state backfill waves when updated_at <= processed_at while catching post-restart offline edits', async () => {
    const { processArticle } = await import('./processor');
    const { resetInMemoryPromptSnapshots } = await import('./prompt-snapshots');
    const { enqueueAiBackfill } = await import('#lib/server/feed/job-queue.ts');
    const db = testDb.db;
    const now = Date.now();

    insertTestFeed(db, {
      id: 'feed-two-phase',
      url: 'https://example.com/two-phase.xml',
      now,
    });
    for (let i = 0; i < 3; i += 1) {
      insertTestArticle(db, {
        id: `tp-art-${i}`,
        feedId: 'feed-two-phase',
        url: `https://example.com/tp-${i}`,
        title: `Steady Article ${i}`,
        content: `<p>Full analyzed body for steady article ${i}.</p>`,
        now: now - 5_000,
      });
      await processArticle(`tp-art-${i}`);
    }

    // Steady-state wave: all 3 rows are verified in memory and updated_at <= processed_at -> 0 Phase-2 HTML reads
    let phase2HtmlQueries = 0;
    const origPrepare = db.prepare.bind(db);
    const prepareSpy = vi.spyOn(db, 'prepare').mockImplementation(((
      sql: string,
    ) => {
      if (
        sql.includes('a.summary') &&
        sql.includes('a.content') &&
        sql.includes('json_each') &&
        !sql.includes('ROW_NUMBER()')
      ) {
        phase2HtmlQueries += 1;
      }
      return origPrepare(sql);
    }) as typeof db.prepare);

    try {
      expect(enqueueAiBackfill({ now: now + 100 })).toBe(0);
      expect(phase2HtmlQueries).toBe(0);

      // Simulate offline SQL edit while AI is disabled WITHOUT bumping updated_at, followed by process restart
      origPrepare(
        "UPDATE articles SET content = '<p>Offline edited body while AI stayed off.</p>' WHERE id = 'tp-art-1'",
      ).run();
      resetInMemoryPromptSnapshots();

      // First backfill wave after restart verifies hydrated snapshots once and marks tp-art-1 processed_at = NULL while keeping analysis_status = 'ready'
      phase2HtmlQueries = 0;
      expect(enqueueAiBackfill({ now: now + 200 })).toBe(1);
      expect(phase2HtmlQueries).toBe(1);
      expect(
        origPrepare(
          "SELECT analysis_status, processed_at FROM article_ai_metadata WHERE article_id = 'tp-art-1'",
        ).get(),
      ).toEqual({
        analysis_status: 'ready',
        processed_at: null,
      });

      // Clear the queued job on tp-art-1 and settle it, then confirm the next wave skips Phase-2 HTML reads for tp-art-0 and tp-art-2
      origPrepare("DELETE FROM jobs WHERE type = 'ai_process'").run();
      await processArticle('tp-art-1');

      phase2HtmlQueries = 0;
      expect(enqueueAiBackfill({ now: now + 300 })).toBe(0);
      expect(phase2HtmlQueries).toBe(0);
    } finally {
      prepareSpy.mockRestore();
    }
  });

  it('settles failed ready refreshes in place across truncation, refusal, HTTP 400, and exhausted HTTP 503 while holding transient retries', async () => {
    const { AiRefusalError, AiTruncationError } = await import('./client');
    const { ProviderHttpError } = await import('./provider-error');
    const { getConfiguredAiClient, getConfiguredAiModelScope } =
      await import('./runtime');
    const {
      sqlArticleAiWaveHeld,
      sqlArticlePendingAiEnrichment,
      sqlHasPermanentTruncationFailure,
    } = await import('#lib/server/feed/enrichment-sql.ts');
    const {
      enqueueAiBackfill,
      enqueueAiProcess,
      getJob,
      isArticleReadyForRanking,
      runDueJobs,
    } = await import('#lib/server/feed/job-queue.ts');
    const { reconcileResumedFeeds } =
      await import('#lib/server/feed/resume.ts');
    const db = testDb.db;
    const now = Date.now();

    vi.mocked(getConfiguredAiModelScope).mockReturnValue({
      providerId: 'openai',
      modelId: 'gpt-4o-mini',
      customBaseUrl: 'https://gateway.example/v1',
    });

    insertTestFeed(db, {
      id: 'feed-ready-settle',
      url: 'https://example.com/ready-settle.xml',
      now,
    });

    const cases = [
      'art-ready-trunc',
      'art-ready-refusal',
      'art-ready-400',
      'art-ready-503',
    ] as const;

    for (const id of cases) {
      insertTestArticle(db, {
        id,
        feedId: 'feed-ready-settle',
        url: `https://example.com/${id}`,
        title: `Story ${id}`,
        summary: 'Teaser summary',
        content: '<p>Upgraded full-text article body after crawl.</p>',
        now,
      });
      db.prepare(
        `INSERT INTO article_ai_metadata
         (id, article_id, summary, topics, entities, content_type,
          ai_relevance_score, novelty_score, quality_score, likely_user_interest,
          signals, explanation, provider_id, model_id, custom_base_url,
          analysis_status, analysis_error, processed_at, created_at)
         VALUES (?, ?, ?, ?, ?, 'deep_dive', 0.91, 0.77, 0.88, 'high', ?, ?,
                 'openai', 'gpt-4o-mini', 'https://gateway.example/v1',
                 'ready', '', NULL, ?)`,
      ).run(
        `meta-${id}`,
        id,
        `Preserved summary for ${id}`,
        JSON.stringify(['rust', 'sqlite']),
        JSON.stringify(['SQLite']),
        JSON.stringify(['primary-source']),
        `Preserved explanation for ${id}`,
        now - 10_000,
      );
    }

    vi.mocked(getConfiguredAiClient).mockImplementation(
      async () =>
        ({
          analyzeArticleWithMeta: async (input: { title: string }) => {
            if (input.title.includes('art-ready-trunc')) {
              throw new AiTruncationError(
                `Output limit reached with Bearer sk-proj-secret1234567890abcdef ${'z'.repeat(560)}`,
              );
            }
            if (input.title.includes('art-ready-refusal')) {
              throw new AiRefusalError(
                'Model refused safety check at https://api.example/v1?api_key=secret_refusal_token_987654321',
              );
            }
            if (input.title.includes('art-ready-400')) {
              throw new ProviderHttpError(
                'HTTP 400 invalid request x-api-key: secret_400_key_abcdef123456',
                400,
              );
            }
            throw new ProviderHttpError(
              'HTTP 503 upstream overloaded sk-live-503secret9876543210abcdef',
              503,
            );
          },
        }) as never,
    );

    const readPredicates = (id: string) =>
      db
        .prepare(
          `SELECT ${sqlArticlePendingAiEnrichment('a')} AS pending_ai,
                  ${sqlArticleAiWaveHeld('a')} AS wave_held,
                  ${sqlHasPermanentTruncationFailure('a', 'am')} AS perm_trunc
           FROM articles a
           LEFT JOIN article_ai_metadata am ON am.article_id = a.id
           WHERE a.id = ?`,
        )
        .get(id) as {
        pending_ai: number;
        wave_held: number;
        perm_trunc: number;
      };

    const job503 = enqueueAiProcess('art-ready-503', {
      feedId: 'feed-ready-settle',
      now,
    })!;
    await runDueJobs({ now: now + 100, maxJobs: 1, jobId: job503.id });

    // Transient HTTP 503 retry stays queued and keeps holding sqlArticleAiWaveHeld
    expect(getJob(job503.id)?.status).toBe('queued');
    expect(readPredicates('art-ready-503')).toMatchObject({
      pending_ai: 1,
      wave_held: 1,
    });
    expect(isArticleReadyForRanking('art-ready-503', { waveAware: true })).toBe(
      false,
    );

    // Enqueue remaining 3 permanent failures and exhaust HTTP 503 retries
    const jobTrunc = enqueueAiProcess('art-ready-trunc', {
      feedId: 'feed-ready-settle',
      now: now + 200,
    })!;
    const jobRefusal = enqueueAiProcess('art-ready-refusal', {
      feedId: 'feed-ready-settle',
      now: now + 200,
    })!;
    const job400 = enqueueAiProcess('art-ready-400', {
      feedId: 'feed-ready-settle',
      now: now + 200,
    })!;

    let tick = now + 120_000;
    for (let step = 0; step < 6; step += 1) {
      db.prepare(
        "DELETE FROM app_settings WHERE key = 'provider_cooldown_ai_process'",
      ).run();
      await runDueJobs({ now: tick, maxJobs: 10 });
      tick += 120_000;
    }

    for (const [id, jobId] of [
      ['art-ready-trunc', jobTrunc.id],
      ['art-ready-refusal', jobRefusal.id],
      ['art-ready-400', job400.id],
      ['art-ready-503', job503.id],
    ] as const) {
      expect(getJob(jobId)?.status).toBe('failed');
      expect(readPredicates(id)).toMatchObject({
        pending_ai: 0,
        wave_held: 0,
      });
      expect(isArticleReadyForRanking(id, { waveAware: true })).toBe(true);
      expect(isArticleReadyForRanking(id)).toBe(true);

      const meta = db
        .prepare(
          `SELECT summary, topics, entities, signals, ai_relevance_score,
                  novelty_score, quality_score, explanation, provider_id,
                  model_id, custom_base_url, analysis_status, analysis_error,
                  processed_at
           FROM article_ai_metadata
           WHERE article_id = ?`,
        )
        .get(id) as Record<string, unknown>;

      expect(meta).toMatchObject({
        summary: `Preserved summary for ${id}`,
        topics: JSON.stringify(['rust', 'sqlite']),
        entities: JSON.stringify(['SQLite']),
        signals: JSON.stringify(['primary-source']),
        ai_relevance_score: 0.91,
        novelty_score: 0.77,
        quality_score: 0.88,
        explanation: `Preserved explanation for ${id}`,
        provider_id: 'openai',
        model_id: 'gpt-4o-mini',
        custom_base_url: 'https://gateway.example/v1',
        analysis_status: 'ready',
        processed_at: null,
      });
      const errText = String(meta.analysis_error || '');
      expect(errText.length).toBeGreaterThan(0);
      expect(errText.length).toBeLessThanOrEqual(500);
      expect(errText).not.toMatch(
        /sk-proj-secret|secret_refusal_token|secret_400_key|sk-live-503secret/,
      );
    }

    // Permanent truncation on 'ready' row blocks automatic backfill and resume loops even if failed job row is pruned
    expect(readPredicates('art-ready-trunc').perm_trunc).toBe(1);
    db.prepare('DELETE FROM jobs WHERE id = ?').run(jobTrunc.id);
    expect(readPredicates('art-ready-trunc').perm_trunc).toBe(1);
    expect(
      enqueueAiBackfill({
        now: tick + 600_000,
        includeFailed: true,
        respectFailureCooldown: false,
      }),
    ).toBe(3);
    const backfilledIds = db
      .prepare(
        `SELECT json_extract(payload, '$.articleId')
         FROM jobs
         WHERE type = 'ai_process' AND status = 'queued'
         ORDER BY 1`,
      )
      .pluck()
      .all();
    expect(backfilledIds).toEqual([
      'art-ready-400',
      'art-ready-503',
      'art-ready-refusal',
    ]);

    db.prepare("DELETE FROM jobs WHERE type = 'ai_process'").run();
    reconcileResumedFeeds(['feed-ready-settle'], {
      now: tick + 700_000,
      enqueueFetch: false,
      db,
    });
    const resumedAiIds = db
      .prepare(
        `SELECT json_extract(payload, '$.articleId')
         FROM jobs
         WHERE type = 'ai_process' AND status = 'queued'`,
      )
      .pluck()
      .all();
    expect(resumedAiIds).not.toContain('art-ready-trunc');
  });

  it('commits on the first LLM completion across mid-flight summary churn, HTML wrapper edits, and >1,600-character tail expansions while aligning ai_prompt_snapshots with the live row', async () => {
    const { getConfiguredAiClient } = await import('./runtime');
    const { processArticle } = await import('./processor');
    const {
      hashNormalizedRankingInput,
      hashPromptEquivalenceInput,
      markTrackedReadyRowsWithChangedPromptsStale,
      readPersistedPromptSnapshotForRow,
      resetInMemoryPromptSnapshots,
    } = await import('./prompt-snapshots');
    const { normalizeArticleRankingInput } = await import('./prompts');
    const { enqueueAiBackfill } = await import('#lib/server/feed/job-queue.ts');
    const db = testDb.db;
    const now = Date.now();

    insertTestFeed(db, {
      id: 'feed-midflight-eq',
      url: 'https://example.com/midflight-eq.xml',
      enabled: true,
      now,
    });

    // 1. Full-body article with aggregator score/comment summary churn mid-flight
    const fullBody =
      '<article><p>Detailed storage engine writeup explaining WAL frame batching, reader snapshots, and lock-free page cache lookups across concurrent workers.</p></article>';
    insertTestArticle(db, {
      id: 'art-summary-churn',
      feedId: 'feed-midflight-eq',
      url: 'https://example.com/summary-churn',
      title: 'WAL Frame Batching Deep Dive',
      summary: 'Points: 12 | Comments: 3',
      content: fullBody,
      now,
    });
    db.prepare(
      "UPDATE articles SET body_origin = 'full' WHERE id = 'art-summary-churn'",
    ).run();

    // 2. Self-post where initial summary equals content and mid-flight poll appends Top comments
    const selfPostBody =
      'We migrated our background job queue to single-process SQLite WAL and cut p99 latency by 64%.';
    insertTestArticle(db, {
      id: 'art-top-comments-churn',
      feedId: 'feed-midflight-eq',
      url: 'https://example.com/top-comments-churn',
      title: 'Show Discussion: SQLite WAL Job Queue',
      summary: `<p>${selfPostBody}</p>`,
      content: `<p>${selfPostBody}</p>`,
      now,
    });

    // 3. Mid-flight HTML wrapper edits and >1,600-character tail expansion (including 1,601..2,200 ranking window)
    const lead1650 =
      'Deterministic compiler vectorization pass benchmark analysis across server workloads. '.repeat(
        20,
      );
    expect(lead1650.length).toBeGreaterThan(1600);
    expect(lead1650.length).toBeLessThan(1800);
    const liveExpandedHtml = `<main><section>${lead1650} Newly appended ranking-window appendix between 1700 and 2150 chars plus trailing footer.</section></main>`;

    insertTestArticle(db, {
      id: 'art-wrapper-and-tail',
      feedId: 'feed-midflight-eq',
      url: 'https://example.com/wrapper-and-tail',
      title: 'Compiler Vectorization Pass Notes',
      summary: '<p>Concise vectorization overview</p>',
      content: `<div class="rss-body"><p>${lead1650} Initial feed footer</p></div>`,
      now,
    });

    let llmCalls = 0;
    vi.mocked(getConfiguredAiClient).mockImplementation(
      async () =>
        ({
          analyzeArticleWithMeta: async (input: { title: string }) => {
            llmCalls += 1;
            if (input.title === 'WAL Frame Batching Deep Dive') {
              db.prepare(
                'UPDATE articles SET summary = ?, updated_at = ? WHERE id = ?',
              ).run(
                'Points: 184 | Comments: 79',
                now + 1_000,
                'art-summary-churn',
              );
            } else if (
              input.title === 'Show Discussion: SQLite WAL Job Queue'
            ) {
              db.prepare(
                'UPDATE articles SET summary = ?, updated_at = ? WHERE id = ?',
              ).run(
                `<p>${selfPostBody}</p><p>Top comments: Great writeup on busy_timeout tuning.</p>`,
                now + 1_500,
                'art-top-comments-churn',
              );
            } else if (input.title === 'Compiler Vectorization Pass Notes') {
              db.prepare(
                'UPDATE articles SET title = ?, summary = ?, content = ?, updated_at = ? WHERE id = ?',
              ).run(
                '  <h1>compiler vectorization pass notes</h1> ',
                '<span>Concise   vectorization overview</span>',
                liveExpandedHtml,
                now + 2_000,
                'art-wrapper-and-tail',
              );
            }
            return {
              analysis: {
                summary: `Committed AI summary for ${input.title}`,
                topics: ['systems'],
                entities: ['SQLite'],
                contentType: 'analysis',
                relevanceScore: 0.91,
                noveltyScore: 0.82,
                qualityScore: 0.89,
                signals: ['technical_depth'],
              },
              model: 'mock-gpt',
              usage: { total_tokens: 140 },
            };
          },
        }) as never,
    );

    await expect(processArticle('art-summary-churn')).resolves.toMatchObject({
      model: 'mock-gpt',
    });
    await expect(
      processArticle('art-top-comments-churn'),
    ).resolves.toMatchObject({
      model: 'mock-gpt',
    });
    await expect(processArticle('art-wrapper-and-tail')).resolves.toMatchObject(
      {
        model: 'mock-gpt',
      },
    );
    expect(llmCalls).toBe(3);

    for (const articleId of [
      'art-summary-churn',
      'art-top-comments-churn',
      'art-wrapper-and-tail',
    ]) {
      const liveArticle = db
        .prepare(
          'SELECT title, author, categories, summary, content FROM articles WHERE id = ?',
        )
        .get(articleId) as {
        title: string;
        author: string;
        categories: string;
        summary: string;
        content: string;
      };
      const meta = db
        .prepare(
          'SELECT id, created_at, summary, analysis_status, processed_at FROM article_ai_metadata WHERE article_id = ?',
        )
        .get(articleId) as {
        id: string;
        created_at: number;
        summary: string;
        analysis_status: string;
        processed_at: number | null;
      };
      expect(meta.analysis_status).toBe('ready');
      expect(meta.processed_at).toBeTypeOf('number');

      const snapshot = readPersistedPromptSnapshotForRow(db, articleId, {
        metadataId: meta.id,
        createdAt: meta.created_at,
      });
      expect(snapshot).not.toBeNull();
      expect(snapshot?.p).toBe(
        hashPromptEquivalenceInput({
          title: liveArticle.title,
          author: liveArticle.author,
          categories: liveArticle.categories,
          summary: liveArticle.summary,
          content: liveArticle.content,
        }),
      );
      expect(snapshot?.k).toBe(
        hashNormalizedRankingInput(
          normalizeArticleRankingInput({
            title: liveArticle.title,
            author: liveArticle.author,
            categories: liveArticle.categories,
            summary: liveArticle.summary,
            aiSummary: meta.summary,
            content: liveArticle.content,
          }),
        ),
      );
    }

    // Simulated restart confirms persisted snapshots match the live updated rows with zero stale resets or re-queues
    resetInMemoryPromptSnapshots();
    expect(markTrackedReadyRowsWithChangedPromptsStale(db, now + 3_000)).toBe(
      0,
    );
    expect(enqueueAiBackfill({ now: now + 3_500 })).toBe(0);
    expect(llmCalls).toBe(3);
  });

  it('settles mid-flight prompt mismatches through markAnalysisFailed on direct calls and exhausted worker retries leaving sqlArticleAiWaveHeld equal to 0', async () => {
    const { getConfiguredAiClient } = await import('./runtime');
    const { processArticle } = await import('./processor');
    const { sqlArticleAiWaveHeld } =
      await import('#lib/server/feed/enrichment-sql.ts');
    const { enqueueAiProcess, getRetryDelayMs, runDueJobs } =
      await import('#lib/server/feed/job-queue.ts');
    const { markTrackedReadyRowsWithChangedPromptsStale } =
      await import('./prompt-snapshots');
    const db = testDb.db;
    const now = Date.now();

    insertTestFeed(db, {
      id: 'feed-midflight-fail',
      url: 'https://example.com/midflight-fail.xml',
      enabled: true,
      now,
    });

    const readAiWaveHeld = (articleId: string): number =>
      Number(
        db
          .prepare(
            `SELECT ${sqlArticleAiWaveHeld('a')} FROM articles a WHERE a.id = ?`,
          )
          .pluck()
          .get(articleId) ?? 0,
      );

    // 1a. Direct processArticle call on an article with 'pending' metadata transitions to 'failed' with non-empty error
    insertTestArticle(db, {
      id: 'direct-pending-mismatch',
      feedId: 'feed-midflight-fail',
      url: 'https://example.com/direct-pending',
      title: 'Direct Pending Stub',
      summary: 'Short stub teaser.',
      content: '<p>Short stub teaser.</p>',
      now,
    });
    db.prepare(
      `INSERT INTO article_ai_metadata (id, article_id, analysis_status, analysis_error, processed_at, created_at)
       VALUES ('meta-direct-pending', 'direct-pending-mismatch', 'pending', '', NULL, ?)`,
    ).run(now);

    // 1b. Direct processArticle call on a summary-only article (empty content) when summary changes mid-flight
    insertTestArticle(db, {
      id: 'direct-summary-only-mismatch',
      feedId: 'feed-midflight-fail',
      url: 'https://example.com/direct-summary-only',
      title: 'Summary Only Story',
      summary: 'Initial morning brief focusing on kernel scheduling.',
      content: '',
      now,
    });

    vi.mocked(getConfiguredAiClient).mockImplementation(
      async () =>
        ({
          analyzeArticle: async (input: { title: string }) => {
            if (input.title === 'Direct Pending Stub') {
              db.prepare(
                'UPDATE articles SET content = ?, body_origin = ?, updated_at = ? WHERE id = ?',
              ).run(
                '<article><p>Substantive full publisher investigation arriving mid-flight within the first 1,600 characters.</p></article>',
                'crawled',
                now + 500,
                'direct-pending-mismatch',
              );
            } else if (input.title === 'Summary Only Story') {
              db.prepare(
                'UPDATE articles SET summary = ?, updated_at = ? WHERE id = ?',
              ).run(
                'Completely rewritten evening brief focusing on distributed consensus.',
                now + 600,
                'direct-summary-only-mismatch',
              );
            }
            return {
              summary: 'Stale completion from outdated prompt',
              relevanceScore: 0.75,
            };
          },
        }) as never,
    );

    await expect(processArticle('direct-pending-mismatch')).rejects.toThrow(
      'Article content changed while AI analysis was running',
    );
    const directPendingMeta = db
      .prepare(
        'SELECT analysis_status, analysis_error, processed_at, summary FROM article_ai_metadata WHERE article_id = ?',
      )
      .get('direct-pending-mismatch') as {
      analysis_status: string;
      analysis_error: string;
      processed_at: number | null;
      summary: string;
    };
    expect(directPendingMeta.analysis_status).toBe('failed');
    expect(directPendingMeta.analysis_error).toContain(
      'Article content changed while AI analysis was running',
    );
    expect(directPendingMeta.processed_at).toBeTypeOf('number');
    expect(directPendingMeta.summary).toBe('');
    expect(readAiWaveHeld('direct-pending-mismatch')).toBe(0);

    await expect(
      processArticle('direct-summary-only-mismatch'),
    ).rejects.toThrow('Article content changed while AI analysis was running');
    const summaryOnlyMeta = db
      .prepare(
        'SELECT analysis_status, analysis_error, processed_at FROM article_ai_metadata WHERE article_id = ?',
      )
      .get('direct-summary-only-mismatch') as {
      analysis_status: string;
      analysis_error: string;
      processed_at: number | null;
    };
    expect(summaryOnlyMeta.analysis_status).toBe('failed');
    expect(summaryOnlyMeta.analysis_error.length).toBeGreaterThan(0);
    expect(summaryOnlyMeta.processed_at).toBeTypeOf('number');
    expect(readAiWaveHeld('direct-summary-only-mismatch')).toBe(0);

    // 2. Exhausted worker retries (3 attempts with 30s / 60s delays) on both a new article and a tracked stale 'ready' article
    insertTestArticle(db, {
      id: 'worker-new-exhausted',
      feedId: 'feed-midflight-fail',
      url: 'https://example.com/worker-new-exhausted',
      title: 'Worker New Exhausted',
      summary: 'Initial stub',
      content: '<p>Initial stub v0</p>',
      now,
    });

    insertTestArticle(db, {
      id: 'worker-stale-ready-exhausted',
      feedId: 'feed-midflight-fail',
      url: 'https://example.com/worker-stale-ready',
      title: 'Worker Stale Ready Exhausted',
      summary: 'Initial teaser',
      content: '<p>Initial teaser before crawl upgrade</p>',
      saved: true,
      now,
    });
    vi.mocked(getConfiguredAiClient).mockResolvedValueOnce({
      analyzeArticle: async () => ({
        summary: 'Preserved prior ready summary',
        topics: ['databases'],
        relevanceScore: 0.88,
      }),
    } as never);
    await processArticle('worker-stale-ready-exhausted');

    // Simulate substantive upgrade marking the tracked 'ready' row stale (processed_at = NULL)
    db.prepare(
      'UPDATE articles SET content = ?, updated_at = ? WHERE id = ?',
    ).run(
      '<article><p>Upgraded body v0 awaiting re-enrichment.</p></article>',
      now + 1_000,
      'worker-stale-ready-exhausted',
    );
    db.prepare(
      "UPDATE article_ai_metadata SET analysis_error = '', processed_at = NULL WHERE article_id = 'worker-stale-ready-exhausted'",
    ).run();

    enqueueAiProcess('worker-new-exhausted', {
      feedId: 'feed-midflight-fail',
      now: now + 1_000,
    });
    enqueueAiProcess('worker-stale-ready-exhausted', {
      feedId: 'feed-midflight-fail',
      now: now + 1_000,
    });
    expect(readAiWaveHeld('worker-new-exhausted')).toBe(1);
    expect(readAiWaveHeld('worker-stale-ready-exhausted')).toBe(1);

    let attemptCounter = 0;
    vi.mocked(getConfiguredAiClient).mockImplementation(
      async () =>
        ({
          analyzeArticle: async (input: { title: string }) => {
            attemptCounter += 1;
            const targetId =
              input.title === 'Worker New Exhausted'
                ? 'worker-new-exhausted'
                : 'worker-stale-ready-exhausted';
            db.prepare(
              'UPDATE articles SET content = ?, updated_at = ? WHERE id = ?',
            ).run(
              `<article><p>Mid-flight rewritten lead paragraph #${attemptCounter} within first 1,600 chars.</p></article>`,
              now + 2_000 + attemptCounter * 1_000,
              targetId,
            );
            return {
              summary: `Discarded stale summary #${attemptCounter}`,
              relevanceScore: 0.5,
            };
          },
        }) as never,
    );

    const t1 = now + 2_000;
    await runDueJobs({ now: t1, maxJobs: 10, types: ['ai_process'] });
    const afterAttempt1 = db
      .prepare(
        "SELECT attempts, status, scheduled_at FROM jobs WHERE type = 'ai_process' AND json_extract(payload, '$.articleId') = 'worker-new-exhausted'",
      )
      .get() as {
      attempts: number;
      status: string;
      scheduled_at: number | null;
    };
    expect(afterAttempt1).toEqual({
      attempts: 1,
      status: 'queued',
      scheduled_at: t1 + getRetryDelayMs(1),
    });

    const t2 = t1 + getRetryDelayMs(1);
    await runDueJobs({ now: t2, maxJobs: 10, types: ['ai_process'] });
    const afterAttempt2 = db
      .prepare(
        "SELECT attempts, status, scheduled_at FROM jobs WHERE type = 'ai_process' AND json_extract(payload, '$.articleId') = 'worker-new-exhausted'",
      )
      .get() as {
      attempts: number;
      status: string;
      scheduled_at: number | null;
    };
    expect(afterAttempt2).toEqual({
      attempts: 2,
      status: 'queued',
      scheduled_at: t2 + getRetryDelayMs(2),
    });

    const t3 = t2 + getRetryDelayMs(2);
    await runDueJobs({ now: t3, maxJobs: 10, types: ['ai_process'] });

    expect(
      db
        .prepare(
          "SELECT attempts, status FROM jobs WHERE type = 'ai_process' AND json_extract(payload, '$.articleId') = 'worker-new-exhausted'",
        )
        .get(),
    ).toEqual({ attempts: 3, status: 'failed' });
    expect(
      db
        .prepare(
          "SELECT attempts, status FROM jobs WHERE type = 'ai_process' AND json_extract(payload, '$.articleId') = 'worker-stale-ready-exhausted'",
        )
        .get(),
    ).toEqual({ attempts: 3, status: 'failed' });

    const newExhaustedMeta = db
      .prepare(
        'SELECT analysis_status, analysis_error, processed_at FROM article_ai_metadata WHERE article_id = ?',
      )
      .get('worker-new-exhausted') as {
      analysis_status: string;
      analysis_error: string;
      processed_at: number | null;
    };
    expect(newExhaustedMeta.analysis_status).toBe('failed');
    expect(newExhaustedMeta.analysis_error).toContain(
      'Article content changed while AI analysis was running',
    );
    expect(newExhaustedMeta.processed_at).toBeTypeOf('number');
    expect(readAiWaveHeld('worker-new-exhausted')).toBe(0);

    const staleReadyExhaustedMeta = db
      .prepare(
        'SELECT summary, topics, ai_relevance_score, analysis_status, processed_at FROM article_ai_metadata WHERE article_id = ?',
      )
      .get('worker-stale-ready-exhausted') as {
      summary: string;
      topics: string;
      ai_relevance_score: number;
      analysis_status: string;
      processed_at: number | null;
    };
    expect(staleReadyExhaustedMeta).toEqual({
      summary: 'Preserved prior ready summary',
      topics: '["databases"]',
      ai_relevance_score: 0.88,
      analysis_status: 'ready',
      processed_at: expect.any(Number),
    });
    expect(readAiWaveHeld('worker-stale-ready-exhausted')).toBe(0);

    const terminalMismatchAt = db
      .prepare(
        `SELECT MAX(COALESCE(completed_at, created_at))
         FROM jobs
         WHERE type = 'ai_process'
           AND status = 'failed'
           AND json_extract(payload, '$.articleId') = ?`,
      )
      .pluck()
      .get('worker-stale-ready-exhausted') as number;
    db.prepare(
      'UPDATE articles SET content = ?, updated_at = ? WHERE id = ?',
    ).run(
      '<article><p>A later publisher correction after the exhausted mismatch.</p></article>',
      terminalMismatchAt + 1,
      'worker-stale-ready-exhausted',
    );
    expect(
      markTrackedReadyRowsWithChangedPromptsStale(db, terminalMismatchAt + 2, [
        'worker-stale-ready-exhausted',
      ]),
    ).toBe(1);
    expect(
      db
        .prepare(
          'SELECT analysis_status, processed_at FROM article_ai_metadata WHERE article_id = ?',
        )
        .get('worker-stale-ready-exhausted'),
    ).toEqual({ analysis_status: 'ready', processed_at: null });
  });

  it('queries a single row on Save or Like among 2,000 tracked 31 KB HTML articles and reads zero content bodies across two idle refillAiBackfillWave calls when updated_at matches snapshot.u', async () => {
    const { applyArticleState } = await import('#lib/server/article-state.ts');
    const { refillAiBackfillWave } =
      await import('#lib/server/feed/job-queue.ts');
    const {
      markTrackedReadyRowsWithChangedPromptsStale,
      recordPromptSnapshot,
      resetInMemoryPromptSnapshots,
    } = await import('./prompt-snapshots');
    const { normalizeArticlePromptInput, normalizeArticleRankingInput } =
      await import('./prompts');
    const db = testDb.db;
    const now = Date.now();

    insertTestFeed(db, {
      id: 'feed-2k',
      url: 'https://example.com/2k.xml',
      now,
    });

    const html31k = `<article><p>${'Long analytical paragraph with <code>&amp;</code> entities. '.repeat(540)}</p></article>`;
    expect(html31k.length).toBeGreaterThanOrEqual(31_000);

    const insertArt = db.prepare(
      `INSERT INTO articles (id, feed_id, guid, url, title, summary, content, read, saved, hidden, fetched_at, created_at, updated_at)
       VALUES (?, 'feed-2k', ?, ?, ?, '', ?, 0, 0, 0, ?, ?, ?)`,
    );
    const insertMeta = db.prepare(
      `INSERT INTO article_ai_metadata (id, article_id, summary, analysis_status, processed_at, created_at)
       VALUES (?, ?, 'Ready summary', 'ready', ?, ?)`,
    );

    const sharedPrompt = normalizeArticlePromptInput({
      title: 'Tracked Article',
      summary: '',
      content: html31k,
    });
    const sharedRanking = normalizeArticleRankingInput({
      title: 'Tracked Article',
      summary: '',
      aiSummary: 'Ready summary',
      content: html31k,
    });

    db.transaction(() => {
      for (let i = 0; i < 2_000; i += 1) {
        const id = `art-2k-${String(i).padStart(4, '0')}`;
        const ts = now - 10_000 + i;
        insertArt.run(
          id,
          `guid-${i}`,
          `https://example.com/2k/${i}`,
          'Tracked Article',
          html31k,
          ts,
          ts,
          ts,
        );
        insertMeta.run(`meta-${id}`, id, ts + 5, ts + 5);
        recordPromptSnapshot(
          db,
          id,
          {
            metadataId: `meta-${id}`,
            createdAt: ts + 5,
            revision: 0,
            promptInput: sharedPrompt,
            rankingInput: sharedRanking,
            verifiedArticleUpdatedAt: ts,
          },
          ts + 5,
        );
      }
    })();

    // Verify persisted snapshot JSON includes numeric `u` watermark and remains backward-compatible when `u` is omitted
    const rawSetting = db
      .prepare(
        "SELECT value FROM app_settings WHERE key = 'ai_prompt_snapshots'",
      )
      .pluck()
      .get() as string;
    const parsedStore = JSON.parse(rawSetting) as Record<
      string,
      Record<string, unknown>
    >;
    expect(typeof parsedStore['art-2k-0042']?.u).toBe('number');

    const snapshotQueryBoundLengths: number[] = [];
    let contentColumnReads = 0;
    const origPrepare = db.prepare.bind(db);
    const prepareSpy = vi.spyOn(db, 'prepare').mockImplementation(((
      sql: string,
    ) => {
      const stmt = origPrepare(sql);
      const isSnapshotTableScan =
        sql.includes('a.id AS article_id') &&
        sql.includes('WHERE a.id IN (SELECT value FROM json_each(?))');
      if (!isSnapshotTableScan) {
        return stmt;
      }
      const readsHtmlBodies =
        sql.includes('a.summary') && sql.includes('a.content');
      const origAll = stmt.all.bind(stmt);
      stmt.all = ((...args: unknown[]) => {
        if (typeof args[0] === 'string') {
          const ids = JSON.parse(args[0]) as string[];
          snapshotQueryBoundLengths.push(ids.length);
          if (readsHtmlBodies) {
            contentColumnReads += ids.length;
          }
        }
        return origAll(...args);
      }) as typeof stmt.all;
      return stmt;
    }) as typeof db.prepare);

    try {
      // 1. Saving one item among 2,000 tracked 31 KB rows queries exactly 1 row in prompt-snapshots.ts
      applyArticleState({
        articleIds: ['art-2k-0042'],
        action: 'save',
      });
      expect(snapshotQueryBoundLengths).toEqual([1]);

      // 2. Liking one item among 2,000 tracked 31 KB rows also queries exactly 1 row in prompt-snapshots.ts
      snapshotQueryBoundLengths.length = 0;
      applyArticleState({
        articleIds: ['art-2k-0099'],
        action: 'thumbs_up',
      });
      expect(snapshotQueryBoundLengths).toEqual([1]);

      // Align snapshot.u for the two mutated articles (whose updated_at advanced on Save/Like) via scoped check
      markTrackedReadyRowsWithChangedPromptsStale(db, now + 50, [
        'art-2k-0042',
        'art-2k-0099',
      ]);

      // 3. Two idle refillAiBackfillWave calls read zero articles.content bodies when articles.updated_at matches snapshot.u
      contentColumnReads = 0;
      expect(refillAiBackfillWave({ now: now + 100 })).toBe(0);
      expect(refillAiBackfillWave({ now: now + 200 })).toBe(0);
      expect(contentColumnReads).toBe(0);

      // 4. Legacy ai_prompt_snapshots records omitting `u` remain valid in isValidSnapshotRecord across hydration
      delete parsedStore['art-2k-0000'].u;
      origPrepare(
        `UPDATE app_settings SET value = ?, updated_at = ? WHERE key = 'ai_prompt_snapshots'`,
      ).run(JSON.stringify(parsedStore), now + 250);
      origPrepare(
        "DELETE FROM app_settings WHERE key LIKE 'ai_prompt_snapshots:delta:%'",
      ).run();
      resetInMemoryPromptSnapshots();
      expect(
        markTrackedReadyRowsWithChangedPromptsStale(db, now + 300, [
          'art-2k-0000',
        ]),
      ).toBe(0);
    } finally {
      prepareSpy.mockRestore();
    }
  });

  it('preserves cross-article syndication reuse and unchanged post-crawl ready rows after FIFO eviction past MAX_PROMPT_SNAPSHOTS', async () => {
    const runtime = await import('./runtime');
    const { advanceAiConfigRevision } = await import('./config-revision');
    const { processArticle } = await import('./processor');
    const { recordPromptSnapshot } = await import('./prompt-snapshots');
    const { normalizeArticlePromptInput, normalizeArticleRankingInput } =
      await import('./prompts');
    const { applyArticleContentUpgrade } =
      await import('#lib/server/feed/article-crawl.ts');
    const {
      enqueueAiBackfill,
      enqueueAiForEligibleArticles,
      refillAiBackfillWave,
    } = await import('#lib/server/feed/job-queue.ts');
    const db = testDb.db;
    const now = Date.now();

    const activeScope = {
      providerId: 'openai',
      modelId: 'gpt-4o-mini',
      customBaseUrl: 'https://llm.example.com/v1',
    };
    vi.mocked(runtime.getConfiguredAiModelScope).mockReturnValue(activeScope);
    const rev = advanceAiConfigRevision(now, db);

    let llmCalls = 0;
    vi.mocked(runtime.getConfiguredAiClient).mockImplementation(
      async () =>
        ({
          analyzeArticleWithMeta: async () => {
            llmCalls += 1;
            return {
              analysis: {
                summary: `Scoped analysis #${llmCalls}`,
                topics: ['systems'],
                entities: ['SQLite'],
                contentType: 'news',
                relevanceScore: 0.85,
                noveltyScore: 0.7,
                qualityScore: 0.9,
                signals: ['original_reporting'],
              },
              providerId: activeScope.providerId,
              modelId: activeScope.modelId,
            };
          },
        }) as never,
    );

    insertTestFeed(db, {
      id: 'feed-origin',
      url: 'https://origin.example.com/rss.xml',
      now,
    });
    db.prepare('UPDATE feeds SET fetch_full_text = 1 WHERE id = ?').run(
      'feed-origin',
    );
    insertTestFeed(db, {
      id: 'feed-syndicated',
      url: 'https://syndicated.example.com/rss.xml',
      now,
    });

    const sharedPrefix = 'Canonical investigative body paragraph. '.repeat(45); // 1,800 chars (>1,600)
    const canonicalUrl = 'https://publisher.example.com/shared-story';

    // Seed & analyze original syndicated article + crawled article
    insertTestArticle(db, {
      id: 'evicted-synd-source',
      feedId: 'feed-origin',
      url: canonicalUrl,
      title: 'Shared Syndicated Story',
      summary: sharedPrefix.slice(0, 300),
      content: `<p>${sharedPrefix} Initial tail A.</p>`,
      now: now - 20_000,
    });
    await processArticle('evicted-synd-source');
    expect(llmCalls).toBe(1);

    insertTestArticle(db, {
      id: 'evicted-crawl-unchanged',
      feedId: 'feed-origin',
      url: 'https://publisher.example.com/crawled-story',
      title: 'Crawled Story With Stable Prompt Input',
      summary: '',
      content: `<p>${'Stable full article text for crawl test. '.repeat(350)}</p>`,
      now: now - 19_000,
    });
    await processArticle('evicted-crawl-unchanged');
    expect(llmCalls).toBe(2);

    // Upgrade crawled body with extra whitespace/formatting wrapper that leaves normalized prompt input unchanged (<=12,000 chars identical plain text, longer extracted plain text NOT needed if selectorMatched/force or formatting upgrade; test genuine body upgrade beyond 12,000-char prompt cap!)
    const base12k = 'D'.repeat(12_100);
    db.prepare(
      'UPDATE articles SET content = ?, updated_at = ? WHERE id = ?',
    ).run(`<p>${base12k}</p>`, now - 18_000, 'evicted-crawl-unchanged');
    await processArticle('evicted-crawl-unchanged');
    expect(llmCalls).toBe(3);

    const crawlOutcome = applyArticleContentUpgrade('evicted-crawl-unchanged', {
      content: `<article><p>${base12k} Extended appendix beyond the 12,000-character prompt window that adds 600 chars of publisher footnotes. ${'Footnote detail. '.repeat(40)}</p></article>`,
      source: 'background_crawl',
      settleCrawlJob: true,
      now: now + 5_000,
    });
    expect(crawlOutcome.status).toBe('upgraded');
    if (crawlOutcome.status === 'upgraded') {
      expect(crawlOutcome.promptUnchanged).toBe(true);
    }

    const crawlJobRow = db
      .prepare(
        `SELECT result FROM jobs
         WHERE type = 'article_crawl'
           AND json_extract(payload, '$.articleId') = 'evicted-crawl-unchanged'`,
      )
      .get() as { result: string };
    expect(JSON.parse(crawlJobRow.result)).toMatchObject({
      upgraded: true,
      promptUnchanged: true,
    });

    // FIFO-evict both entries by recording 2,005 newer snapshots
    const dummyPrompt = normalizeArticlePromptInput({
      title: 'Filler',
      content: 'Filler body',
    });
    const dummyRanking = normalizeArticleRankingInput({
      title: 'Filler',
      content: 'Filler body',
    });
    for (let i = 0; i < 2_005; i += 1) {
      recordPromptSnapshot(
        db,
        `filler-${i}`,
        {
          metadataId: `meta-filler-${i}`,
          createdAt: now + i,
          revision: rev,
          promptInput: dummyPrompt,
          rankingInput: dummyRanking,
          modelScope: activeScope,
          verifiedArticleUpdatedAt: now + i,
        },
        now + 6_000,
      );
    }

    // 1. Unchanged post-crawl ready row remains ready with non-null processed_at and zero queued jobs despite snapshot eviction
    expect(
      enqueueAiForEligibleArticles(['evicted-crawl-unchanged'], {
        now: now + 7_000,
      }),
    ).toBe(0);
    expect(refillAiBackfillWave({ now: now + 7_100 })).toBe(0);
    expect(enqueueAiBackfill({ now: now + 7_200, includeFailed: false })).toBe(
      0,
    );
    const crawlMeta = db
      .prepare(
        "SELECT analysis_status, processed_at FROM article_ai_metadata WHERE article_id = 'evicted-crawl-unchanged'",
      )
      .get() as { analysis_status: string; processed_at: number | null };
    expect(crawlMeta.analysis_status).toBe('ready');
    expect(crawlMeta.processed_at).not.toBeNull();

    // 2. Syndicated article on another feed reuses evicted source metadata via matching (provider_id, model_id, custom_base_url) with 0 new LLM calls
    insertTestArticle(db, {
      id: 'syndicated-copy-same-scope',
      feedId: 'feed-syndicated',
      url: canonicalUrl,
      title: 'Shared Syndicated Story',
      summary: sharedPrefix.slice(0, 300),
      content: `<div>${sharedPrefix} Tail beyond 1600 chars? Wait: exact same text within 12k: Initial tail A.</div>`,
      now: now + 8_000,
    });
    db.prepare('UPDATE articles SET content = ? WHERE id = ?').run(
      `<div>${sharedPrefix} Initial tail A.</div>`,
      'syndicated-copy-same-scope',
    );
    await processArticle('syndicated-copy-same-scope');
    expect(llmCalls).toBe(3);
    expect(
      db
        .prepare(
          "SELECT analysis_status, summary FROM article_ai_metadata WHERE article_id = 'syndicated-copy-same-scope'",
        )
        .get(),
    ).toEqual({
      analysis_status: 'ready',
      summary: 'Scoped analysis #1',
    });

    // 3. Mismatched model scope or empty/unattributed metadata never reuses evicted candidate
    vi.mocked(runtime.getConfiguredAiModelScope).mockReturnValue({
      ...activeScope,
      modelId: 'gpt-4.1-mini',
    });
    insertTestArticle(db, {
      id: 'syndicated-copy-different-model',
      feedId: 'feed-syndicated',
      url: 'https://publisher.example.com/shared-story?utm_source=rss2',
      externalUrl: canonicalUrl,
      title: 'Shared Syndicated Story',
      summary: sharedPrefix.slice(0, 300),
      content: `<p>${sharedPrefix} Initial tail A.</p>`,
      now: now + 9_000,
    });
    await processArticle('syndicated-copy-different-model');
    expect(llmCalls).toBe(4);

    // 4. Subsequent crawl that DOES change the prompt prefix clears promptUnchanged and marks ready metadata stale
    const changedCrawl = applyArticleContentUpgrade('evicted-crawl-unchanged', {
      content: `<article><p>Completely rewritten lead paragraph from publisher correction. ${'E'.repeat(14_000)}</p></article>`,
      source: 'manual',
      force: true,
      now: now + 10_000,
    });
    expect(changedCrawl.status).toBe('upgraded');
    const updatedCrawlJob = db
      .prepare(
        `SELECT result FROM jobs
         WHERE type = 'article_crawl'
           AND json_extract(payload, '$.articleId') = 'evicted-crawl-unchanged'`,
      )
      .get() as { result: string };
    expect(JSON.parse(updatedCrawlJob.result).promptUnchanged).toBeUndefined();

    // 5. End-to-end read unsaved Reddit Top comments: churn followed by applyArticleState({ action: 'save' }) triggers zero duplicate LLM calls
    const { commitFetchedFeedResult } =
      await import('#lib/server/feed/ingester.ts');
    const { applyArticleState } = await import('#lib/server/article-state.ts');
    insertTestFeed(db, {
      id: 'feed-reddit-e2e',
      url: 'https://www.reddit.com/r/programming/.json',
      now,
    });
    commitFetchedFeedResult({
      feedId: 'feed-reddit-e2e',
      now: now + 11_000,
      fetchResult: {
        success: true,
        items: [
          {
            guid: 't3_reddit_e2e',
            url: 'https://www.reddit.com/r/programming/comments/e2e1/post/',
            title: 'End-to-end Reddit Save After Comment Churn',
            author: '/u/e2e',
            categories: ['r/programming'],
            summary: 'Self post body text. Top comments: /u/a: Initial comment',
            content:
              '<p>Self post body text with full detailed technical writeup.</p>',
            bodyOrigin: 'full',
          },
        ],
      },
    });
    const redditArticleId = db
      .prepare("SELECT id FROM articles WHERE guid = 't3_reddit_e2e'")
      .pluck()
      .get() as string;
    db.prepare("DELETE FROM jobs WHERE type = 'ai_process'").run();
    const callsBeforeReddit = llmCalls;
    await processArticle(redditArticleId);
    expect(llmCalls).toBe(callsBeforeReddit + 1);

    applyArticleState({ articleIds: [redditArticleId], action: 'read' });
    commitFetchedFeedResult({
      feedId: 'feed-reddit-e2e',
      now: now + 12_000,
      fetchResult: {
        success: true,
        items: [
          {
            guid: 't3_reddit_e2e',
            url: 'https://www.reddit.com/r/programming/comments/e2e1/post/',
            title: 'End-to-end Reddit Save After Comment Churn',
            author: '/u/e2e',
            categories: ['r/programming'],
            summary:
              'Self post body text. Top comments: /u/b: Updated top comment thread!',
            content:
              '<p>Self post body text with full detailed technical writeup.</p>',
            bodyOrigin: 'full',
          },
        ],
      },
    });
    applyArticleState({ articleIds: [redditArticleId], action: 'save' });
    expect(
      db
        .prepare(
          "SELECT COUNT(*) FROM jobs WHERE type = 'ai_process' AND json_extract(payload, '$.articleId') = ?",
        )
        .pluck()
        .get(redditArticleId),
    ).toBe(0);
    await processArticle(redditArticleId);
    expect(llmCalls).toBe(callsBeforeReddit + 1);
  });

  it('attaches pre-call request identity on provider errors, omits identity on pre-call client errors, and preserves ready refreshes across mid-flight drift', async () => {
    const { AiTruncationError } = await import('./client');
    const { extractAiAttemptRequestIdentity, ProviderHttpError } =
      await import('./provider-error');
    const { hashPromptEquivalenceInput } = await import('./prompts');
    const { serializePromptSnapshotModelScope } =
      await import('./prompt-snapshots');
    const runtime = await import('./runtime');
    const { processArticle } = await import('./processor');
    const { enqueueAiProcess, isArticleReadyForRanking, runDueJobs } =
      await import('#lib/server/feed/job-queue.ts');
    const db = testDb.db;
    const now = Date.now();

    let activeScope = {
      providerId: 'openai',
      modelId: 'gpt-4o-mini',
      customBaseUrl: '',
    };
    vi.mocked(runtime.getConfiguredAiModelScope).mockImplementation(
      () => activeScope,
    );

    insertTestFeed(db, {
      id: 'feed-precall-identity',
      url: 'https://example.com/precall-identity.xml',
      now,
    });
    insertTestArticle(db, {
      id: 'art-precall-identity',
      feedId: 'feed-precall-identity',
      url: 'https://example.com/precall-identity',
      title: 'Pre-call Request Identity Story',
      summary: 'Initial summary v1',
      content: '<p>Initial body v1 analyzed cleanly.</p>',
      now,
    });

    vi.mocked(runtime.getConfiguredAiClient).mockResolvedValueOnce({
      analyzeArticleWithMeta: async () => ({
        analysis: {
          summary: 'Preserved ready summary v1',
          topics: ['systems'],
          relevanceScore: 0.86,
        },
        model: 'gpt-4o-mini',
      }),
    } as never);
    await processArticle('art-precall-identity');

    // Upgrade to v2 so the ready row needs a refresh
    db.prepare(
      'UPDATE articles SET content = ?, updated_at = ? WHERE id = ?',
    ).run(
      '<p>Upgraded body v2 entering in-flight provider call.</p>',
      now + 1_000,
      'art-precall-identity',
    );
    db.prepare(
      "UPDATE article_ai_metadata SET processed_at = NULL, analysis_error = '' WHERE article_id = 'art-precall-identity'",
    ).run();
    const expectedV2Hash = hashPromptEquivalenceInput(
      db
        .prepare(
          "SELECT title, author, categories, summary, content FROM articles WHERE id = 'art-precall-identity'",
        )
        .get() as {
        title: string;
        author: string | null;
        categories: string | null;
        summary: string | null;
        content: string | null;
      },
    );

    // 1. Mid-flight article edit + terminal truncation error -> carries v2 promptHash and leaves analysis_error empty
    vi.mocked(runtime.getConfiguredAiClient).mockResolvedValueOnce({
      analyzeArticleWithMeta: async () => {
        db.prepare(
          'UPDATE articles SET content = ?, updated_at = ? WHERE id = ?',
        ).run(
          '<p>Edited body v3 while v2 provider call was running.</p>',
          now + 1_500,
          'art-precall-identity',
        );
        throw new AiTruncationError('Truncated v2 response');
      },
    } as never);

    let caughtEditErr: unknown;
    try {
      await processArticle('art-precall-identity');
    } catch (err) {
      caughtEditErr = err;
    }
    expect(caughtEditErr).toBeInstanceOf(Error);
    expect(
      extractAiAttemptRequestIdentity(caughtEditErr, 'art-precall-identity'),
    ).toEqual({
      articleId: 'art-precall-identity',
      promptHash: expectedV2Hash,
      modelScope: serializePromptSnapshotModelScope({
        providerId: 'openai',
        modelId: 'gpt-4o-mini',
        customBaseUrl: '',
      }),
      configRevision: expect.any(Number),
    });
    expect(
      db
        .prepare(
          "SELECT analysis_status, summary, analysis_error, processed_at FROM article_ai_metadata WHERE article_id = 'art-precall-identity'",
        )
        .get(),
    ).toEqual({
      analysis_status: 'ready',
      summary: 'Preserved ready summary v1',
      analysis_error: '',
      processed_at: null,
    });

    // 2. Mid-flight model-scope switch + terminal ProviderHttpError(400) -> carries started modelScope and leaves analysis_error empty
    const expectedV3Hash = hashPromptEquivalenceInput(
      db
        .prepare(
          "SELECT title, author, categories, summary, content FROM articles WHERE id = 'art-precall-identity'",
        )
        .get() as {
        title: string;
        author: string | null;
        categories: string | null;
        summary: string | null;
        content: string | null;
      },
    );
    vi.mocked(runtime.getConfiguredAiClient).mockResolvedValueOnce({
      analyzeArticleWithMeta: async () => {
        activeScope = {
          providerId: 'openai',
          modelId: 'gpt-4.1',
          customBaseUrl: '',
        };
        throw new ProviderHttpError('HTTP 400 on gpt-4o-mini', 400);
      },
    } as never);

    let caughtModelErr: unknown;
    try {
      await processArticle('art-precall-identity');
    } catch (err) {
      caughtModelErr = err;
    }
    expect(
      extractAiAttemptRequestIdentity(caughtModelErr, 'art-precall-identity'),
    ).toEqual({
      articleId: 'art-precall-identity',
      promptHash: expectedV3Hash,
      modelScope: serializePromptSnapshotModelScope({
        providerId: 'openai',
        modelId: 'gpt-4o-mini',
        customBaseUrl: '',
      }),
      configRevision: expect.any(Number),
    });
    expect(
      db
        .prepare(
          "SELECT analysis_error, processed_at FROM article_ai_metadata WHERE article_id = 'art-precall-identity'",
        )
        .get(),
    ).toEqual({
      analysis_error: '',
      processed_at: null,
    });

    // 3. Error before provider call (getConfiguredAiClient throws permanent 400) -> active identityUnavailable failure records analysis_error and unblocks ranking
    vi.mocked(runtime.getConfiguredAiClient).mockRejectedValueOnce(
      new ProviderHttpError('Pre-call client initialization failure', 400),
    );
    enqueueAiProcess('art-precall-identity', {
      feedId: 'feed-precall-identity',
      now: now + 2_000,
    });
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, scheduled_at, created_at)
       VALUES ('job-precall-idle-hold', 'ai_process', 'queued', '{"articleId":"hold"}', 0, 3, ?, ?)`,
    ).run(now + 3_600_000, now + 2_000);

    await runDueJobs({
      now: now + 2_500,
      maxJobs: 1,
      types: ['ai_process'],
    });
    db.prepare("DELETE FROM jobs WHERE id = 'job-precall-idle-hold'").run();

    const preCallFailedJob = db
      .prepare(
        "SELECT status, result FROM jobs WHERE type = 'ai_process' AND json_extract(payload, '$.articleId') = 'art-precall-identity'",
      )
      .get() as { status: string; result: string };
    expect(preCallFailedJob.status).toBe('failed');
    const preCallResult = JSON.parse(preCallFailedJob.result) as Record<
      string,
      unknown
    >;
    expect(preCallResult.identityUnavailable).toBe(true);
    expect(preCallResult.promptHash).toBeUndefined();
    expect(preCallResult.modelScope).toBeUndefined();
    expect(
      db
        .prepare(
          "SELECT analysis_error, processed_at FROM article_ai_metadata WHERE article_id = 'art-precall-identity'",
        )
        .get(),
    ).toEqual({
      analysis_error:
        'AI analysis failed for art-precall-identity: Pre-call client initialization failure',
      processed_at: null,
    });
    expect(
      isArticleReadyForRanking('art-precall-identity', { waveAware: true }),
    ).toBe(true);
  });

  it('rejects empty, whitespace-only, and HTML-only summaries in processArticle even when contentType and scores are populated', async () => {
    const { getConfiguredAiClient } = await import('./runtime');
    const { processArticle } = await import('./processor');
    const db = testDb.db;
    const now = Date.now();

    db.prepare(
      `INSERT INTO feeds (id, url, title, created_at, updated_at)
       VALUES ('feed-blank-summary', 'https://example.com/blank.xml', 'Blank Feed', ?, ?)`,
    ).run(now, now);

    const cases = [
      { id: 'art-empty-summary', summary: '' },
      { id: 'art-whitespace-summary', summary: '   \n\t  ' },
      { id: 'art-html-only-summary', summary: '<p>   </p>' },
    ];

    for (const { id, summary } of cases) {
      db.prepare(
        `INSERT INTO articles (id, feed_id, url, title, summary, content, fetched_at, created_at, updated_at)
         VALUES (?, 'feed-blank-summary', ?, 'Grounded title', 'RSS summary', 'Detailed body content.', ?, ?, ?)`,
      ).run(id, `https://example.com/${id}`, now, now, now);

      vi.mocked(getConfiguredAiClient).mockResolvedValueOnce({
        analyzeArticleWithMeta: async () => ({
          analysis: {
            summary,
            contentType: 'news',
            topics: ['security'],
            entities: ['Example'],
            signals: ['specific_details'],
            relevanceScore: 0.8,
            noveltyScore: 0.7,
            qualityScore: 0.9,
          },
          model: 'mock-gpt',
        }),
      } as never);

      await expect(processArticle(id)).rejects.toThrow(
        'AI provider returned no usable article analysis',
      );
      expect(
        db
          .prepare(
            'SELECT analysis_status, summary FROM article_ai_metadata WHERE article_id = ?',
          )
          .get(id),
      ).toEqual({
        analysis_status: 'failed',
        summary: '',
      });
    }
  });

  it('marks mid-flight aborted ai_process runs as skipped and defers ready prompt_changed settlement until final attempt exhaustion', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    db.prepare(
      "DELETE FROM app_settings WHERE key LIKE 'provider_cooldown_%'",
    ).run();
    const { enqueueAiBackfill, enqueueAiProcess, getJob, runDueJobs } =
      await import('#lib/server/feed/job-queue.ts');
    const runtime = await import('./runtime');
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, title, url, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run(
      'feed-contract-align',
      'Contract Align Feed',
      'https://align.example/rss',
      now,
      now,
    );

    // 1. Mid-flight feed disable during executeJob completes with skipped: true,
    //    and re-enabling the feed allows enqueueAiBackfill to queue the article again.
    db.prepare(
      `INSERT INTO articles (id, feed_id, guid, title, url, summary, content, published_at, fetched_at, updated_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'art-midflight-disable',
      'feed-contract-align',
      'guid-midflight-disable',
      'Mid-flight Disable Article',
      'https://align.example/midflight-disable',
      'Readable summary for mid-flight disable test.',
      '<p>Readable article body for mid-flight disable test.</p>',
      now,
      now,
      now,
      now,
    );

    vi.mocked(runtime.getConfiguredAiClient).mockResolvedValueOnce({
      analyzeArticleWithMeta: async () => {
        db.prepare('UPDATE feeds SET enabled = 0 WHERE id = ?').run(
          'feed-contract-align',
        );
        return {
          analysis: {
            summary: 'Should not commit while feed disabled',
            topics: ['tech'],
            relevanceScore: 0.7,
            noveltyScore: 0.6,
            qualityScore: 0.8,
            signals: [],
          },
          model: 'test-model',
          usage: { total_tokens: 42 },
        };
      },
    } as never);

    const disableJob = enqueueAiProcess('art-midflight-disable', {
      feedId: 'feed-contract-align',
      now,
    })!;
    await runDueJobs({ now: now + 10, maxJobs: 1, types: ['ai_process'] });

    const settledDisableJob = getJob(disableJob.id);
    expect(settledDisableJob?.status).toBe('completed');
    expect(settledDisableJob?.result).toEqual({
      articleId: 'art-midflight-disable',
      aborted: true,
      processed: false,
      skipped: true,
    });
    expect(
      db
        .prepare('SELECT 1 FROM article_ai_metadata WHERE article_id = ?')
        .get('art-midflight-disable'),
    ).toBeUndefined();

    // Re-enable the feed: backfill must enqueue the article instead of treating it as tombstoned.
    db.prepare('UPDATE feeds SET enabled = 1 WHERE id = ?').run(
      'feed-contract-align',
    );
    expect(
      enqueueAiBackfill({
        now: now + 1_000,
        limit: 5,
        includeFailed: false,
      }),
    ).toBe(1);
    const reQueuedJob = db
      .prepare(
        `SELECT status FROM jobs
         WHERE type = 'ai_process' AND status = 'queued'
           AND json_extract(payload, '$.articleId') = 'art-midflight-disable'`,
      )
      .get() as { status: string } | undefined;
    expect(reQueuedJob?.status).toBe('queued');
    db.prepare(
      "DELETE FROM jobs WHERE type = 'ai_process' AND json_extract(payload, '$.articleId') = 'art-midflight-disable'",
    ).run();
    db.prepare("DELETE FROM articles WHERE id = 'art-midflight-disable'").run();

    // 2. Attempt 1 of a retryable prompt_changed failure keeps processed_at NULL on a ready row,
    //    and attempt 2 refreshes the summary even after the article is marked read during backoff.
    db.prepare(
      `INSERT INTO articles (id, feed_id, guid, title, url, summary, content, read, saved, hidden, published_at, fetched_at, updated_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, 0, ?, ?, ?, ?)`,
    ).run(
      'art-mismatch-retry',
      'feed-contract-align',
      'guid-mismatch-retry',
      'Retryable Mismatch Article',
      'https://align.example/mismatch-retry',
      'Initial teaser summary.',
      '<p>Initial article content version 1.</p>',
      now,
      now,
      now,
      now,
    );
    db.prepare(
      `INSERT INTO article_ai_metadata (id, article_id, summary, analysis_status, analysis_error, processed_at, created_at)
       VALUES ('meta-mismatch-retry', 'art-mismatch-retry', 'Old ready summary', 'ready', '', NULL, ?)`,
    ).run(now);

    vi.mocked(runtime.getConfiguredAiClient).mockResolvedValueOnce({
      analyzeArticleWithMeta: async () => {
        db.prepare(
          'UPDATE articles SET content = ?, updated_at = ? WHERE id = ?',
        ).run(
          '<p>Upgraded full article content version 2.</p>',
          now + 2_000,
          'art-mismatch-retry',
        );
        return {
          analysis: {
            summary: 'Stale v1 summary',
            topics: ['tech'],
            relevanceScore: 0.7,
            noveltyScore: 0.6,
            qualityScore: 0.8,
            signals: [],
          },
          model: 'test-model',
          usage: { total_tokens: 50 },
        };
      },
    } as never);

    const retryJob = enqueueAiProcess('art-mismatch-retry', {
      feedId: 'feed-contract-align',
      now: now + 2_000,
    })!;
    await runDueJobs({ now: now + 2_100, maxJobs: 1, types: ['ai_process'] });

    expect(getJob(retryJob.id)).toMatchObject({
      status: 'queued',
      attempts: 1,
    });
    const afterAttempt1 = db
      .prepare(
        "SELECT summary, analysis_status, analysis_error, processed_at FROM article_ai_metadata WHERE article_id = 'art-mismatch-retry'",
      )
      .get() as {
      summary: string;
      analysis_status: string;
      analysis_error: string;
      processed_at: number | null;
    };
    expect(afterAttempt1.summary).toBe('Old ready summary');
    expect(afterAttempt1.analysis_status).toBe('ready');
    expect(afterAttempt1.processed_at).toBeNull();
    expect(afterAttempt1.analysis_error).toContain(
      'Article content changed while AI analysis was running',
    );

    // User reads the article during retry backoff; attempt 2 must still refresh the summary.
    db.prepare('UPDATE articles SET read = 1, read_at = ? WHERE id = ?').run(
      now + 2_500,
      'art-mismatch-retry',
    );
    vi.mocked(runtime.getConfiguredAiClient).mockResolvedValueOnce({
      analyzeArticleWithMeta: async () => ({
        analysis: {
          summary: 'Refreshed v2 summary after read',
          topics: ['tech'],
          relevanceScore: 0.9,
          noveltyScore: 0.8,
          qualityScore: 0.9,
          signals: [],
        },
        model: 'test-model',
        usage: { total_tokens: 60 },
      }),
    } as never);

    const nextRetryAt = getJob(retryJob.id)!.scheduledAt ?? now + 60_000;
    await runDueJobs({
      now: nextRetryAt + 100,
      maxJobs: 1,
      types: ['ai_process'],
    });

    expect(getJob(retryJob.id)?.status).toBe('completed');
    const afterAttempt2 = db
      .prepare(
        "SELECT summary, analysis_status, analysis_error, processed_at FROM article_ai_metadata WHERE article_id = 'art-mismatch-retry'",
      )
      .get() as {
      summary: string;
      analysis_status: string;
      analysis_error: string;
      processed_at: number | null;
    };
    expect(afterAttempt2.summary).toBe('Refreshed v2 summary after read');
    expect(afterAttempt2.analysis_status).toBe('ready');
    expect(afterAttempt2.analysis_error).toBe('');
    expect(afterAttempt2.processed_at).not.toBeNull();

    // 3. Final attempt exhaustion of prompt_changed stamps processed_at and clears analysis_error.
    db.prepare(
      `INSERT INTO articles (id, feed_id, guid, title, url, summary, content, published_at, fetched_at, updated_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'art-mismatch-exhaust',
      'feed-contract-align',
      'guid-mismatch-exhaust',
      'Exhausted Mismatch Article',
      'https://align.example/mismatch-exhaust',
      'Initial summary.',
      '<p>Initial body 0.</p>',
      now,
      now,
      now,
      now,
    );
    db.prepare(
      `INSERT INTO article_ai_metadata (id, article_id, summary, analysis_status, analysis_error, processed_at, created_at)
       VALUES ('meta-mismatch-exhaust', 'art-mismatch-exhaust', 'Preserved ready summary', 'ready', '', NULL, ?)`,
    ).run(now);

    let mutationVersion = 0;
    vi.mocked(runtime.getConfiguredAiClient).mockImplementation(
      async () =>
        ({
          analyzeArticleWithMeta: async () => {
            mutationVersion += 1;
            db.prepare(
              'UPDATE articles SET content = ?, updated_at = ? WHERE id = ?',
            ).run(
              `<p>Mutated body version ${mutationVersion}.</p>`,
              now + 10_000 + mutationVersion * 100,
              'art-mismatch-exhaust',
            );
            return {
              analysis: {
                summary: `Stale summary v${mutationVersion}`,
                topics: ['tech'],
                relevanceScore: 0.7,
                noveltyScore: 0.6,
                qualityScore: 0.8,
                signals: [],
              },
              model: 'test-model',
              usage: { total_tokens: 45 },
            };
          },
        }) as never,
    );

    const exhaustJob = enqueueAiProcess('art-mismatch-exhaust', {
      feedId: 'feed-contract-align',
      now: now + 10_000,
    })!;

    // Attempts 1 and 2 leave processed_at NULL.
    let runNow = now + 10_100;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      await runDueJobs({ now: runNow, maxJobs: 1, types: ['ai_process'] });
      const jobState = getJob(exhaustJob.id)!;
      expect(jobState.status).toBe('queued');
      expect(jobState.attempts).toBe(attempt);
      expect(
        db
          .prepare(
            "SELECT processed_at FROM article_ai_metadata WHERE article_id = 'art-mismatch-exhaust'",
          )
          .get(),
      ).toEqual({ processed_at: null });
      runNow = (jobState.scheduledAt ?? runNow + 60_000) + 100;
    }

    // Attempt 3 (final attempt) settles the ready row: stamps processed_at and clears analysis_error.
    await runDueJobs({ now: runNow, maxJobs: 1, types: ['ai_process'] });
    expect(getJob(exhaustJob.id)).toMatchObject({
      status: 'failed',
      attempts: 3,
    });
    const afterFinalAttempt = db
      .prepare(
        "SELECT summary, analysis_status, analysis_error, processed_at FROM article_ai_metadata WHERE article_id = 'art-mismatch-exhaust'",
      )
      .get() as {
      summary: string;
      analysis_status: string;
      analysis_error: string;
      processed_at: number | null;
    };
    expect(afterFinalAttempt.summary).toBe('Preserved ready summary');
    expect(afterFinalAttempt.analysis_status).toBe('ready');
    expect(afterFinalAttempt.analysis_error).toBe('');
    expect(afterFinalAttempt.processed_at).not.toBeNull();
  });

  it('forwards AbortSignal from processArticle to analyzeArticleWithMeta and preserves ready metadata without marking failed on abort', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();
    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, created_at, updated_at)
       VALUES ('feed-abort-test', 'https://abort.example/rss', 'Abort Feed', 1, ?, ?)`,
    ).run(now, now);
    db.prepare(
      `INSERT INTO articles (id, feed_id, guid, title, url, summary, content, published_at, fetched_at, updated_at, created_at)
       VALUES ('art-abort-test', 'feed-abort-test', 'guid-abort-test', 'Abortable Article', 'https://abort.example/post', 'Short summary.', '<p>Readable body text.</p>', ?, ?, ?, ?)`,
    ).run(now, now, now, now);
    db.prepare(
      `INSERT INTO article_ai_metadata (id, article_id, summary, analysis_status, analysis_error, processed_at, created_at)
       VALUES ('meta-abort-test', 'art-abort-test', 'Existing ready summary.', 'ready', '', ?, ?)`,
    ).run(now, now);

    const runtime = await import('./runtime');
    const { observeAiArticleRun, processArticle } = await import('./processor');

    let receivedSignal: AbortSignal | undefined;
    const controller = new AbortController();
    vi.mocked(runtime.getConfiguredAiClient).mockResolvedValueOnce({
      analyzeArticleWithMeta: async (
        _input: unknown,
        options?: { signal?: AbortSignal },
      ) => {
        receivedSignal = options?.signal;
        controller.abort();
        throw new DOMException('Aborted', 'AbortError');
      },
    } as never);

    const observed = await observeAiArticleRun(() =>
      processArticle('art-abort-test', {
        force: true,
        signal: controller.signal,
      }),
    );

    expect(receivedSignal).toBe(controller.signal);
    expect(observed.entered).toBe(true);
    expect(observed.committed).toBe(false);
    expect(observed.value).toBeUndefined();

    const row = db
      .prepare(
        "SELECT summary, analysis_status, analysis_error FROM article_ai_metadata WHERE article_id = 'art-abort-test'",
      )
      .get() as {
      summary: string;
      analysis_status: string;
      analysis_error: string;
    };
    expect(row).toEqual({
      summary: 'Existing ready summary.',
      analysis_status: 'ready',
      analysis_error: '',
    });
  });
});
