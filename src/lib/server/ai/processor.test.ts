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
});
