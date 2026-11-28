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

  beforeEach(() => {
    testDb.reset();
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
      title: 'Story copy',
      content: 'Full body text',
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

    // Older URL match vs newer normalized-title + content match (and a newer failed row to ignore)
    insertTestArticle(db, {
      id: 'older-url-hit',
      feedId: 'feed-1',
      url: 'https://syndicated.example/item',
      title: 'Different Syndicated Headline',
      content: 'Older body text',
      now: now - 5_000,
    });
    insertTestArticle(db, {
      id: 'newer-title-content-hit',
      feedId: 'feed-2',
      url: 'https://mirror.example/item-v2',
      title: '  Breaking: Deep Dive Report  ',
      content: longBody,
      now: now - 2_000,
    });
    insertTestArticle(db, {
      id: 'tie-created-winner',
      feedId: 'feed-3',
      guid: 'guid-tie-winner',
      url: 'https://syndicated.example/item',
      title: 'Different Headline Tie',
      content: 'Another body',
      now: now - 1_000,
    });
    insertTestArticle(db, {
      id: 'failed-newest',
      feedId: 'feed-3',
      guid: 'guid-failed-newest',
      url: 'https://syndicated.example/item',
      title: 'breaking: deep dive report',
      content: longBody,
      now,
    });
    insertTestArticle(db, {
      id: 'candidate-union',
      feedId: 'feed-3',
      guid: 'guid-candidate-union',
      url: 'https://syndicated.example/item',
      title: 'breaking: deep dive report',
      content: longBody,
      now,
    });
    insertTestArticle(db, {
      id: 'title-only-candidate',
      feedId: 'feed-1',
      url: 'https://unique-url.example/story',
      title: 'breaking: deep dive report',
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

    const unionQuery = buildReusableAnalysisQuery('candidate-union', {
      url: 'https://syndicated.example/item',
      title: 'breaking: deep dive report',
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
});
