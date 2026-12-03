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

  it('discards late responses and stale errors when ai_config_revision advances mid-flight', async () => {
    const { getConfiguredAiClient } = await import('./runtime');
    const { advanceAiConfigRevision } = await import('./config-revision');
    const { processArticle } = await import('./processor');
    const db = testDb.db;
    const now = Date.now();

    insertTestFeed(db, {
      id: 'feed-rev',
      url: 'https://example.com/rev',
      enabled: true,
      now,
    });
    insertTestArticle(db, {
      id: 'late-success',
      feedId: 'feed-rev',
      url: 'https://example.com/late-success',
      title: 'Late Success',
      content: 'Readable body text for revision guard test',
      now,
    });
    insertTestArticle(db, {
      id: 'late-error',
      feedId: 'feed-rev',
      url: 'https://example.com/late-error',
      title: 'Late Error',
      content: 'Readable body text for stale error test',
      now,
    });

    vi.mocked(getConfiguredAiClient).mockResolvedValueOnce({
      analyzeArticle: async () => {
        advanceAiConfigRevision(now, db);
        return {
          summary: 'Stale provider summary',
          relevanceScore: 0.9,
        };
      },
    } as never);

    await processArticle('late-success');
    expect(
      db
        .prepare(
          "SELECT COUNT(*) FROM article_ai_metadata WHERE article_id = 'late-success'",
        )
        .pluck()
        .get(),
    ).toBe(0);

    vi.mocked(getConfiguredAiClient).mockResolvedValueOnce({
      analyzeArticle: async () => {
        advanceAiConfigRevision(now + 1, db);
        throw new Error('AI provider returned HTTP 401');
      },
    } as never);

    await expect(processArticle('late-error')).resolves.toBeUndefined();
    expect(
      db
        .prepare(
          "SELECT COUNT(*) FROM article_ai_metadata WHERE article_id = 'late-error'",
        )
        .pluck()
        .get(),
    ).toBe(0);
  });

  it('normalizes prompt and ranking equivalence across HTML wrappers, entities, summary prefixes, and window caps', async () => {
    const {
      areArticlePromptInputsEquivalent,
      areArticleRankingInputsEquivalent,
      areRankingExcerptsEquivalent,
    } = await import('./prompts');

    const longBodyA = `${'Detailed opening analysis paragraph with technical substance. '.repeat(38)}Tail version one.`;
    const longBodyB = `${'Detailed opening analysis paragraph with technical substance. '.repeat(38)}Tail version two.`;
    expect(longBodyA.length).toBeGreaterThan(2300);

    // Cosmetic HTML wrappers, entities, duplicated >=1600-char summary prefix, and >2200-char tail changes are equivalent.
    expect(
      areArticlePromptInputsEquivalent(
        {
          title: 'Deep\u00a0Dive &amp; Notes',
          summary: `<p>${longBodyA}</p>`,
          content: `<p>${longBodyA}</p>`,
        },
        {
          title: 'Deep Dive & Notes',
          summary: '',
          content: `<article><div class="prose"><p>${longBodyB}</p></div></article>`,
        },
      ),
    ).toBe(true);

    expect(
      areRankingExcerptsEquivalent(
        {
          summary:
            'Detailed opening analysis paragraph with technical substance.',
          content: `<p>${longBodyA}</p>`,
        },
        {
          summary: '',
          content: `<article><p>${longBodyB}</p></article>`,
        },
      ),
    ).toBe(true);

    // Substantive edits inside the 1600-char / 2200-char windows or category changes are NOT equivalent.
    expect(
      areArticlePromptInputsEquivalent(
        {
          title: 'Story',
          summary: 'Original lead',
          content: '<p>Original lead and details.</p>',
        },
        {
          title: 'Story',
          summary: 'Revised lead',
          content: '<p>Revised lead and new findings.</p>',
        },
      ),
    ).toBe(false);

    expect(
      areArticleRankingInputsEquivalent(
        {
          title: 'Story',
          summary: 'Lead',
          content: '<p>Lead body</p>',
          categories: ['ai', 'systems'],
        },
        {
          title: 'Story',
          summary: 'Lead',
          content: '<p>Lead body</p>',
          categories: ['finance'],
        },
      ),
    ).toBe(false);
  });

  it('reuses persisted prompt-verified metadata without wiping jev_score, refuses unverified self-reuse, preserves ready status on transient re-analysis errors, and enriches read=1 items', async () => {
    const { getConfiguredAiClient } = await import('./runtime');
    const { processArticle } = await import('./processor');
    const { readAnalyzedPromptSnapshots, deleteAnalyzedPromptSnapshot } =
      await import('./prompt-snapshots');
    const db = testDb.db;
    const now = Date.now();

    insertTestFeed(db, {
      id: 'feed-snap',
      url: 'https://example.com/snap',
      title: 'Snapshot Feed',
      enabled: true,
      now,
    });
    insertTestArticle(db, {
      id: 'snap-story',
      feedId: 'feed-snap',
      url: 'https://example.com/snap/1',
      title: 'Verified Self Reuse Story',
      summary: 'Concrete details for persisted prompt snapshot verification.',
      content:
        '<p>Concrete details for persisted prompt snapshot verification.</p>',
      jevScore: 0.88,
      now,
    });

    const analyzeMock = vi.fn(async () => ({
      summary: 'Initial LLM summary',
      topics: ['verification'],
      relevanceScore: 0.85,
    }));
    vi.mocked(getConfiguredAiClient).mockResolvedValue({
      analyzeArticle: analyzeMock,
    } as never);

    // 1. Initial analysis calls LLM and persists cryptographic prompt snapshot.
    await processArticle('snap-story');
    expect(analyzeMock).toHaveBeenCalledTimes(1);
    expect(readAnalyzedPromptSnapshots(db)['snap-story']).toBeDefined();

    // Restore a fresh Jev score and simulate a cosmetic HTML edit + pending reset (e.g., across process restart).
    db.prepare(
      'UPDATE articles SET content = ?, jev_score = 0.92 WHERE id = ?',
    ).run(
      '<article><div><p>Concrete   details for persisted prompt snapshot verification.</p></div></article>',
      'snap-story',
    );
    db.prepare(
      "UPDATE article_ai_metadata SET analysis_status = 'pending' WHERE article_id = ?",
    ).run('snap-story');

    const reused = await processArticle('snap-story');
    expect(reused).toEqual({ cached: true });
    expect(analyzeMock).toHaveBeenCalledTimes(1);
    expect(
      db
        .prepare('SELECT jev_score FROM articles WHERE id = ?')
        .pluck()
        .get('snap-story'),
    ).toBe(0.92);

    // 2. Without persisted prompt-match evidence (even when analysis_status = 'ready' and processed_at IS NOT NULL after restart),
    // processor refuses self-reuse instead of trusting an unverified row!
    deleteAnalyzedPromptSnapshot('snap-story', db, now + 1);
    analyzeMock.mockResolvedValueOnce({
      summary: 'Re-verified after missing prompt snapshot',
      topics: ['verified'],
      relevanceScore: 0.87,
    });
    const reanalyzedWithoutSnapshot = await processArticle('snap-story');
    expect(reanalyzedWithoutSnapshot?.cached).toBeUndefined();
    expect(analyzeMock).toHaveBeenCalledTimes(2);

    // Also after an AI-disabled edit with processed_at = NULL and missing snapshot,
    // processor refuses self-reuse AND preserves last-good 'ready' status on transient errors.
    deleteAnalyzedPromptSnapshot('snap-story', db, now + 2);
    db.prepare('UPDATE articles SET content = ?, summary = ? WHERE id = ?').run(
      '<p>Substantially updated story body written while AI was disabled.</p>',
      'Substantially updated story body written while AI was disabled.',
      'snap-story',
    );
    db.prepare(
      "UPDATE article_ai_metadata SET analysis_status = 'ready', processed_at = NULL WHERE article_id = ?",
    ).run('snap-story');

    // Simulate transient provider failure during re-analysis: processArticle catch path keeps 'ready' metadata intact!
    analyzeMock.mockRejectedValueOnce(
      new Error('AI provider returned HTTP 503'),
    );
    await expect(processArticle('snap-story')).rejects.toThrow('HTTP 503');
    expect(
      db
        .prepare(
          'SELECT analysis_status, summary FROM article_ai_metadata WHERE article_id = ?',
        )
        .get('snap-story'),
    ).toEqual({
      analysis_status: 'ready',
      summary: 'Re-verified after missing prompt snapshot',
    });

    analyzeMock.mockResolvedValueOnce({
      summary: 'Refreshed summary after body edit',
      topics: ['refreshed'],
      relevanceScore: 0.9,
    });
    const refreshed = await processArticle('snap-story');
    expect(refreshed?.cached).toBeUndefined();
    expect(analyzeMock).toHaveBeenCalledTimes(4);
    expect(
      db
        .prepare(
          'SELECT analysis_status, summary, processed_at IS NOT NULL AS has_processed_at FROM article_ai_metadata WHERE article_id = ?',
        )
        .get('snap-story'),
    ).toEqual({
      analysis_status: 'ready',
      summary: 'Refreshed summary after body edit',
      has_processed_at: 1,
    });

    // 3. Read articles (read=1, hidden=0) still enrich normally via processArticle when queued interactively or before opening.
    insertTestArticle(db, {
      id: 'read-interactive',
      feedId: 'feed-snap',
      url: 'https://example.com/snap/read-open',
      title: 'Read Article Enrichment',
      content:
        '<p>Opened by reader and still enriched without a blanket read gate.</p>',
      read: true,
      hidden: false,
      now,
    });
    analyzeMock.mockResolvedValueOnce({
      summary: 'Interactive read article summary',
      topics: ['reader'],
      relevanceScore: 0.75,
    });
    await processArticle('read-interactive');
    expect(
      db
        .prepare(
          'SELECT analysis_status, summary FROM article_ai_metadata WHERE article_id = ?',
        )
        .get('read-interactive'),
    ).toEqual({
      analysis_status: 'ready',
      summary: 'Interactive read article summary',
    });

    // 4. Direct content edit while AI was disabled is detected by enqueueAiBackfill via tracked prompt snapshots
    // while keeping analysis_status = 'ready' readable until replacement succeeds.
    db.prepare('UPDATE articles SET content = ?, summary = ? WHERE id = ?').run(
      '<p>Direct SQLite content edit while AI was disabled.</p>',
      'Direct SQLite content edit while AI was disabled.',
      'snap-story',
    );
    const { enqueueAiBackfill, enqueueAiProcess, settleArticleCrawlJob } =
      await import('#lib/server/feed/job-queue.ts');
    const { recordInteraction } = await import('#lib/server/interactions.ts');

    const backfilledCount = enqueueAiBackfill({ limit: 10 });
    expect(backfilledCount).toBeGreaterThanOrEqual(1);
    expect(
      db
        .prepare(
          'SELECT analysis_status, summary, processed_at FROM article_ai_metadata WHERE article_id = ?',
        )
        .get('snap-story'),
    ).toEqual({
      analysis_status: 'ready',
      summary: 'Refreshed summary after body edit',
      processed_at: null,
    });
    expect(
      db
        .prepare(
          "SELECT json_extract(payload, '$.articleId') FROM jobs WHERE type = 'ai_process'",
        )
        .pluck()
        .all(),
    ).toContain('snap-story');

    // 5. Interactive reader open with hide_on_open = 'true' completes initial AI enrichment, while explicit hide settles pending as skipped.
    db.prepare(
      "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('hide_on_open', 'true', ?)",
    ).run(now);
    insertTestArticle(db, {
      id: 'hide-on-open-reader',
      feedId: 'feed-snap',
      url: 'https://example.com/snap/hide-on-open',
      title: 'Hide On Open Reader Story',
      content:
        '<p>Opened interactively with hide-on-open enabled so initial enrichment should finish.</p>',
      jevScore: 0.84,
      read: false,
      hidden: false,
      now,
    });

    recordInteraction('hide-on-open-reader', 'open');
    db.prepare('UPDATE articles SET jev_score = 0.84 WHERE id = ?').run(
      'hide-on-open-reader',
    );
    settleArticleCrawlJob('hide-on-open-reader', 'completed', {
      result: { upgraded: true, source: 'app_open' },
      recordIfMissing: true,
    });
    const readerJob = enqueueAiProcess('hide-on-open-reader', {
      feedId: 'feed-snap',
    });
    expect(readerJob).not.toBeNull();

    analyzeMock.mockResolvedValueOnce({
      summary: 'Summary for hide-on-open reader story',
      topics: ['reader'],
      relevanceScore: 0.8,
    });
    await processArticle('hide-on-open-reader');
    expect(
      db
        .prepare(
          'SELECT analysis_status, summary FROM article_ai_metadata WHERE article_id = ?',
        )
        .get('hide-on-open-reader'),
    ).toEqual({
      analysis_status: 'ready',
      summary: 'Summary for hide-on-open reader story',
    });
    expect(
      db
        .prepare('SELECT hidden, jev_score FROM articles WHERE id = ?')
        .get('hide-on-open-reader'),
    ).toEqual({ hidden: 1, jev_score: 0.84 });

    // Explicit manual hide blocks enrichment, removes queued ai_process jobs, and settles pending metadata as skipped.
    insertTestArticle(db, {
      id: 'explicit-hide-story',
      feedId: 'feed-snap',
      url: 'https://example.com/snap/explicit-hide',
      title: 'Explicitly Hidden Story',
      content: '<p>Explicitly dismissed by the user.</p>',
      now,
    });
    db.prepare(
      `INSERT INTO article_ai_metadata (id, article_id, summary, analysis_status, analysis_error, created_at)
       VALUES ('meta-explicit-hide', 'explicit-hide-story', '', 'pending', '', ?)`,
    ).run(now);
    enqueueAiProcess('explicit-hide-story', { feedId: 'feed-snap' });
    recordInteraction('explicit-hide-story', 'hide');
    expect(
      db
        .prepare(
          'SELECT analysis_status FROM article_ai_metadata WHERE article_id = ?',
        )
        .pluck()
        .get('explicit-hide-story'),
    ).toBe('skipped');
    expect(
      db
        .prepare(
          "SELECT COUNT(*) FROM jobs WHERE type = 'ai_process' AND json_extract(payload, '$.articleId') = ?",
        )
        .pluck()
        .get('explicit-hide-story'),
    ).toBe(0);
  });
});
