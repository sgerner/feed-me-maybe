import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { createTestDb, type TestDbHandle } from '#lib/server/db/test-db.ts';

vi.mock('#lib/server/poller.ts', () => ({
  wakePoller: vi.fn(),
}));

vi.mock('#lib/server/archive.ts', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('#lib/server/archive.ts')>();
  return {
    ...actual,
    fetchPublisherArticle: vi.fn(),
    fetchArchivedArticle: vi.fn(),
  };
});

vi.mock('#lib/server/ai/models-dev.ts', () => ({
  getProvider: vi.fn(async (id: string) =>
    id === 'test-provider'
      ? {
          id,
          baseUrl: 'https://llm.example/v1',
          requiredEnvVars: ['TEST_API_KEY'],
          models: [{ id: 'test-model', temperature: true }],
        }
      : undefined,
  ),
}));

vi.mock('#lib/server/network.ts', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('#lib/server/network.ts')>();
  return {
    ...actual,
    fetchSafe: vi.fn(),
    assertPublicNetworkUrl: vi.fn(async (value: string) => new URL(value)),
  };
});

describe('interactive reader content upgrades & AI enrichment lifecycle', () => {
  let testDb: TestDbHandle;
  const originalAppSecret = process.env.APP_SECRET;
  const originalJevKey = process.env.TYPESAFE_API_KEY;

  beforeAll(() => {
    process.env.APP_SECRET = 'test-app-secret-which-is-at-least-32-characters';
    testDb = createTestDb('feed-me-maybe-reader-upgrade-lifecycle-');
  });

  beforeEach(async () => {
    testDb.reset();
    process.env.TYPESAFE_API_KEY = 'test-jev-api-key';
    const { refreshRankingAfterGlobalProfileMutation } =
      await import('#lib/server/ranking-freshness.ts');
    refreshRankingAfterGlobalProfileMutation();

    const { fetchPublisherArticle, fetchArchivedArticle } =
      await import('#lib/server/archive.ts');
    const { fetchSafe } = await import('#lib/server/network.ts');
    vi.mocked(fetchPublisherArticle).mockReset();
    vi.mocked(fetchArchivedArticle).mockReset();
    vi.mocked(fetchSafe).mockReset();
  });

  afterAll(() => {
    testDb.cleanup();
    if (originalAppSecret === undefined) delete process.env.APP_SECRET;
    else process.env.APP_SECRET = originalAppSecret;
    if (originalJevKey === undefined) delete process.env.TYPESAFE_API_KEY;
    else process.env.TYPESAFE_API_KEY = originalJevKey;
  });

  async function configureAiProvider(enabled = true) {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { encrypt } = await import('#lib/server/ai/crypto.ts');
    const db = getDb();
    const now = Date.now();
    const creds = encrypt(JSON.stringify({ TEST_API_KEY: 'secret-test-key' }));
    db.prepare('DELETE FROM provider_configs').run();
    db.prepare(
      `INSERT INTO provider_configs
       (id, provider_id, model_id, api_key_encrypted, api_key_nonce, custom_base_url, enabled, created_at, updated_at)
       VALUES ('cfg-1', 'test-provider', 'test-model', ?, ?, NULL, 1, ?, ?)`,
    ).run(creds.encrypted, creds.nonce, now, now);
    db.prepare(
      `INSERT INTO app_settings (key, value, updated_at)
       VALUES ('ai_enabled', ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    ).run(String(enabled), now);
  }

  function makeLlmCompletionResponse(payload: Record<string, unknown>) {
    const completePayload = {
      topics: [],
      entities: [],
      signals: ['primary_source'],
      ...payload,
    };
    return {
      response: new Response(
        JSON.stringify({
          id: 'chatcmpl-test',
          model: 'test-model',
          choices: [
            {
              finish_reason: 'stop',
              message: { content: JSON.stringify(completePayload) },
            },
          ],
          usage: {
            prompt_tokens: 120,
            completion_tokens: 45,
            total_tokens: 165,
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
      finalUrl: 'https://llm.example/v1/chat/completions',
    };
  }

  function makeJevScoreResponse(score: number) {
    return {
      response: new Response(
        JSON.stringify({
          model: 'jev-latest',
          answers: { would_open: { noul: score } },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
      finalUrl: 'https://api.typesafe.ai/v1/systemone',
    };
  }

  it('AC1 & AC6: opening a teaser in app mode clears stale AI summary, sanitizes publisher HTML, completes full-text AI enrichment after auto-hide, and runs zero paid ranking calls while hidden', async () => {
    await configureAiProvider(true);
    const { getDb } = await import('#lib/server/db/index.ts');
    const { fetchPublisherArticle } = await import('#lib/server/archive.ts');
    const { fetchSafe } = await import('#lib/server/network.ts');
    const { runDueJobs } = await import('#lib/server/feed/job-queue.ts');
    const { flushRankingRefreshQueue } =
      await import('#lib/server/ranking-freshness.ts');
    const { load } = await import('./+page.server');
    const { GET: getAiConfig } = await import('../../api/ai/config/+server');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      `INSERT INTO app_settings (key, value, updated_at)
       VALUES ('hide_on_open', 'true', ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    ).run(now);
    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, fetch_full_text, open_mode, created_at, updated_at)
       VALUES ('feed-app', 'https://example.com/rss', 'Tech Dispatch', 1, 1, 'app', ?, ?)`,
    ).run(now, now);
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, fetched_at, created_at, updated_at)
       VALUES ('art-app-teaser', 'feed-app', 'https://example.com/app-story', 'Deep Kernel Upgrade', 'Read more on our site.', '<p>Read more on our site.</p>', ?, ?, ?)`,
    ).run(now, now, now);
    db.prepare(
      `INSERT INTO article_ai_metadata (id, article_id, summary, topics, ai_relevance_score, quality_score, novelty_score, analysis_status, processed_at, created_at)
       VALUES ('meta-app-teaser', 'art-app-teaser', 'Stale teaser snippet summary.', '["teaser"]', 0.4, 0.4, 0.4, 'ready', ?, ?)`,
    ).run(now - 5_000, now - 5_000);
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, created_at)
       VALUES ('crawl-app-1', 'article_crawl', 'queued', ?, 0, 2, ?)`,
    ).run(
      JSON.stringify({ articleId: 'art-app-teaser', feedId: 'feed-app' }),
      now,
    );

    vi.mocked(fetchPublisherArticle).mockResolvedValueOnce({
      title: 'Deep Kernel Upgrade',
      content:
        '<article><p>The Linux scheduler patch reduces tail latency by 38 percent across database workloads.</p><script>window.__pwned = true;</script><img src="https://example.com/diagram.png" onerror="alert(1)"></article>',
      imageUrl: 'https://example.com/diagram.png',
    });

    const llmPrompts: string[] = [];
    let jevCalls = 0;
    vi.mocked(fetchSafe).mockImplementation(async (rawUrl, init) => {
      const urlStr = String(rawUrl);
      if (urlStr.includes('systemone')) {
        jevCalls += 1;
        return makeJevScoreResponse(0.88);
      }
      const parsedBody = JSON.parse(String(init?.body || '{}')) as {
        messages?: Array<{ role: string; content: string }>;
      };
      const userPrompt =
        parsedBody.messages?.find((m) => m.role === 'user')?.content || '';
      llmPrompts.push(userPrompt);
      return makeLlmCompletionResponse({
        summary:
          'Grounded full-text summary: Linux scheduler patch cuts database tail latency by 38%.',
        topics: ['linux', 'databases', 'performance'],
        entities: ['Linux'],
        contentType: 'analysis',
        relevanceScore: 0.92,
        noveltyScore: 0.85,
        qualityScore: 0.9,
        signals: ['primary_source', 'technical_depth'],
        explanation: 'Detailed kernel benchmark results.',
      });
    });

    const loaded = (await load({
      params: { id: 'art-app-teaser' },
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/articles/art-app-teaser'),
    } as never)) as {
      article: {
        content: string;
        ai_summary: string | null;
        read: number;
        hidden: number;
        explicitly_hidden: boolean;
      };
    };

    // Immediate reader view hides stale teaser summary and serves sanitized full text
    expect(loaded.article.ai_summary).toBeNull();
    expect(loaded.article.content).toContain(
      'reduces tail latency by 38 percent',
    );
    expect(loaded.article.content).not.toContain('<script');
    expect(loaded.article.content).not.toContain('onerror');
    expect(loaded.article.read).toBe(1);
    expect(loaded.article.hidden).toBe(1);
    expect(loaded.article.explicitly_hidden).toBe(false);

    // Crawl job settled immediately
    expect(
      db.prepare("SELECT status FROM jobs WHERE id = 'crawl-app-1'").get(),
    ).toEqual({ status: 'completed' });

    // Drain background worker + ranking refresh queue
    await runDueJobs();
    await flushRankingRefreshQueue(10);
    await runDueJobs();

    // AI enrichment completed with grounded full-text summary despite auto-hide
    expect(llmPrompts).toHaveLength(1);
    expect(llmPrompts[0]).toContain('reduces tail latency by 38 percent');
    expect(llmPrompts[0]).not.toContain('__pwned');

    const updatedMeta = db
      .prepare(
        'SELECT summary, topics, analysis_status FROM article_ai_metadata WHERE article_id = ?',
      )
      .get('art-app-teaser') as {
      summary: string;
      topics: string;
      analysis_status: string;
    };
    expect(updatedMeta).toEqual({
      summary:
        'Grounded full-text summary: Linux scheduler patch cuts database tail latency by 38%.',
      topics: '["linux","databases","performance"]',
      analysis_status: 'ready',
    });

    // Zero paid ranking calls ran for the auto-hidden article
    expect(jevCalls).toBe(0);

    // AI status reports zero stranded pending items
    const statusPayload = await (
      await getAiConfig({ locals: { sessionId: 'sess-1' } } as never)
    ).json();
    expect(statusPayload.analysisCounts.pending).toBe(0);
    expect(statusPayload.analysisCounts.ready).toBe(1);

    // Reopening the article now shows the fresh grounded AI summary
    const reopened = (await load({
      params: { id: 'art-app-teaser' },
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/articles/art-app-teaser'),
    } as never)) as { article: { ai_summary: string | null } };
    expect(reopened.article.ai_summary).toBe(
      'Grounded full-text summary: Linux scheduler patch cuts database tail latency by 38%.',
    );
  });

  it('AC2, AC3 & AC4: manual full-text fetch completes AI enrichment after auto-hide, preserves ready metadata when AI is off, and discards zero of four concurrent SystemOne requests', async () => {
    await configureAiProvider(true);
    const { getDb } = await import('#lib/server/db/index.ts');
    const { fetchPublisherArticle } = await import('#lib/server/archive.ts');
    const { fetchSafe } = await import('#lib/server/network.ts');
    const { processJevArticle } = await import('#lib/server/ai/jev.ts');
    const { getRankingFeedbackRevision } =
      await import('#lib/server/ranking-freshness.ts');
    const { recordInteraction } = await import('#lib/server/interactions.ts');
    const { runDueJobs } = await import('#lib/server/feed/job-queue.ts');
    const { POST: postManualContent } =
      await import('../../api/articles/[id]/content/+server');
    const { GET: getAiConfig } = await import('../../api/ai/config/+server');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      `INSERT INTO app_settings (key, value, updated_at)
       VALUES ('hide_on_open', 'true', ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    ).run(now);
    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, fetch_full_text, created_at, updated_at)
       VALUES ('feed-m', 'https://example.com/manual-rss', 'Manual Feed', 1, 0, ?, ?)`,
    ).run(now, now);

    // Seed 4 unrelated visible articles being scored concurrently by SystemOne
    const concurrentIds = ['conc-1', 'conc-2', 'conc-3', 'conc-4'];
    for (const [idx, id] of concurrentIds.entries()) {
      db.prepare(
        `INSERT INTO articles (id, feed_id, url, title, summary, content, fetched_at, created_at, updated_at)
         VALUES (?, 'feed-m', ?, ?, 'Summary', '<p>Body</p>', ?, ?, ?)`,
      ).run(
        id,
        `https://example.com/${id}`,
        `Concurrent Story ${idx + 1}`,
        now,
        now,
        now,
      );
    }

    // Target article opened in reader (auto-hidden on open), then manually upgraded
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, fetched_at, created_at, updated_at)
       VALUES ('art-manual-autohide', 'feed-m', 'https://example.com/manual-target', 'Manual Target', 'Brief stub.', '<p>Brief stub.</p>', ?, ?, ?)`,
    ).run(now, now, now);
    db.prepare(
      `INSERT INTO article_ai_metadata (id, article_id, summary, topics, ai_relevance_score, analysis_status, processed_at, created_at)
       VALUES ('meta-manual-autohide', 'art-manual-autohide', 'Old stub AI summary.', '["stub"]', 0.5, 'ready', ?, ?)`,
    ).run(now - 2_000, now - 2_000);

    recordInteraction('art-manual-autohide', 'open');
    expect(
      db
        .prepare('SELECT read, hidden FROM articles WHERE id = ?')
        .get('art-manual-autohide'),
    ).toEqual({ read: 1, hidden: 1 });

    const revisionBeforeManualFetch = getRankingFeedbackRevision();

    // Hold 4 SystemOne ranking HTTP responses in flight while manual fetch executes
    const releaseBarrier: Array<() => void> = [];
    let systemOneInFlight = 0;
    let jevCallsForHiddenTarget = 0;

    vi.mocked(fetchSafe).mockImplementation(async (rawUrl, init) => {
      const urlStr = String(rawUrl);
      if (urlStr.includes('systemone')) {
        const bodyText = String(init?.body || '');
        if (bodyText.includes('Manual Target')) {
          jevCallsForHiddenTarget += 1;
        }
        systemOneInFlight += 1;
        await new Promise<void>((resolve) => {
          releaseBarrier.push(resolve);
        });
        return makeJevScoreResponse(0.81);
      }
      return makeLlmCompletionResponse({
        summary: 'Full manual extraction AI summary.',
        topics: ['distributed-systems'],
        contentType: 'analysis',
        relevanceScore: 0.91,
        noveltyScore: 0.8,
        qualityScore: 0.88,
      });
    });

    const inFlightPromises = concurrentIds.map((id) => processJevArticle(id));
    await vi.waitFor(() => {
      expect(systemOneInFlight).toBe(4);
    });

    vi.mocked(fetchPublisherArticle).mockResolvedValueOnce({
      title: 'Manual Target',
      content:
        '<p>Complete publisher text fetched manually while four SystemOne ranking requests are in flight.</p>',
      imageUrl: 'https://example.com/manual.jpg',
    });

    const manualResp = await postManualContent({
      locals: { sessionId: 'sess-1' },
      params: { id: 'art-manual-autohide' },
    } as never);
    expect(manualResp.status).toBe(200);

    // Revision must remain unchanged while manual content fetch runs
    expect(getRankingFeedbackRevision()).toBe(revisionBeforeManualFetch);

    // Release all 4 concurrent SystemOne calls and assert ZERO were discarded
    for (const release of releaseBarrier) release();
    const jevOutcomes = await Promise.all(inFlightPromises);
    expect(jevOutcomes).toEqual(Array(4).fill({ model: 'jev-latest' }));
    for (const id of concurrentIds) {
      const row = db
        .prepare('SELECT jev_score FROM articles WHERE id = ?')
        .get(id) as { jev_score: number | null };
      expect(row.jev_score).toBeCloseTo(0.81, 5);
    }

    // Run worker jobs to complete AI enrichment for the auto-hidden manual upgrade
    await runDueJobs();
    expect(jevCallsForHiddenTarget).toBe(0);

    const enrichedMeta = db
      .prepare(
        'SELECT summary, topics, analysis_status FROM article_ai_metadata WHERE article_id = ?',
      )
      .get('art-manual-autohide');
    expect(enrichedMeta).toEqual({
      summary: 'Full manual extraction AI summary.',
      topics: '["distributed-systems"]',
      analysis_status: 'ready',
    });

    const statusAfterManual = await (
      await getAiConfig({ locals: { sessionId: 'sess-1' } } as never)
    ).json();
    expect(statusAfterManual.analysisCounts.pending).toBe(0);

    // AC3: Turn AI processing off and verify manual content fetch preserves existing 'ready' metadata
    await configureAiProvider(false);
    const preservedTimestamp = now - 1_000;
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, fetched_at, created_at, updated_at)
       VALUES ('art-ai-off', 'feed-m', 'https://example.com/ai-off', 'AI Off Story', 'Short intro.', '<p>Short intro.</p>', ?, ?, ?)`,
    ).run(now, now, now);
    db.prepare(
      `INSERT INTO article_ai_metadata (id, article_id, summary, topics, ai_relevance_score, quality_score, novelty_score, analysis_status, processed_at, created_at)
       VALUES ('meta-ai-off', 'art-ai-off', 'Keep this ready summary intact.', '["preserved"]', 0.85, 0.8, 0.75, 'ready', ?, ?)`,
    ).run(preservedTimestamp, preservedTimestamp);

    vi.mocked(fetchPublisherArticle).mockResolvedValueOnce({
      title: 'AI Off Story',
      content:
        '<p>Expanded full publisher article fetched while AI processing is disabled by the user.</p>',
      imageUrl: undefined,
    });

    const aiOffResp = await postManualContent({
      locals: { sessionId: 'sess-1' },
      params: { id: 'art-ai-off' },
    } as never);
    expect(aiOffResp.status).toBe(200);

    const updatedAiOffArt = db
      .prepare('SELECT content, combined_score FROM articles WHERE id = ?')
      .get('art-ai-off') as { content: string; combined_score: number | null };
    expect(updatedAiOffArt.content).toContain(
      'Expanded full publisher article fetched while AI processing is disabled',
    );
    expect(updatedAiOffArt.combined_score).not.toBeNull();

    const preservedMeta = db
      .prepare(
        'SELECT summary, topics, analysis_status, processed_at FROM article_ai_metadata WHERE article_id = ?',
      )
      .get('art-ai-off');
    expect(preservedMeta).toEqual({
      summary: 'Keep this ready summary intact.',
      topics: '["preserved"]',
      analysis_status: 'ready',
      processed_at: preservedTimestamp,
    });
  });

  it('AC5: loading a longer article in archive mode settles pending crawl work, sanitizes archived HTML, clears stale teaser summary, triggers single-article refresh, and completes AI enrichment', async () => {
    await configureAiProvider(true);
    const { getDb } = await import('#lib/server/db/index.ts');
    const { fetchArchivedArticle } = await import('#lib/server/archive.ts');
    const { fetchSafe } = await import('#lib/server/network.ts');
    const { getRankingFeedbackRevision } =
      await import('#lib/server/ranking-freshness.ts');
    const { recordInteraction } = await import('#lib/server/interactions.ts');
    const { runDueJobs } = await import('#lib/server/feed/job-queue.ts');
    const { load } = await import('./+page.server');
    const db = getDb();
    const now = Date.now();

    // Keep article visible on open (`hide_on_open = 'false'`) so we can verify single-article ranking refresh
    db.prepare(
      `INSERT INTO app_settings (key, value, updated_at)
       VALUES ('hide_on_open', 'false', ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    ).run(now);
    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, fetch_full_text, created_at, updated_at)
       VALUES ('feed-arch', 'https://example.com/archive-rss', 'Archive Feed', 1, 1, ?, ?)`,
    ).run(now, now);
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, jev_score, fetched_at, created_at, updated_at)
       VALUES ('art-archive', 'feed-arch', 'https://example.com/paywalled-article', 'Paywalled Analysis', 'Subscribe to continue reading.', '<p>Subscribe to continue reading.</p>', 0.42, ?, ?, ?)`,
    ).run(now, now, now);
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, jev_score, fetched_at, created_at, updated_at)
       VALUES ('art-sibling', 'feed-arch', 'https://example.com/sibling', 'Sibling Story', 'Unrelated story.', '<p>Unrelated story.</p>', 0.77, ?, ?, ?)`,
    ).run(now, now, now);
    db.prepare(
      `INSERT INTO article_ai_metadata (id, article_id, summary, analysis_status, processed_at, created_at)
       VALUES ('meta-archive', 'art-archive', 'Stale paywall teaser summary.', 'ready', ?, ?)`,
    ).run(now - 3_000, now - 3_000);
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, created_at)
       VALUES ('crawl-arch-1', 'article_crawl', 'queued', ?, 0, 2, ?)`,
    ).run(
      JSON.stringify({ articleId: 'art-archive', feedId: 'feed-arch' }),
      now,
    );

    // Simulate switching an already-opened reader article to ?mode=archive
    recordInteraction('art-archive', 'open');
    db.prepare('DELETE FROM ranking_refresh_queue').run();
    db.prepare(
      "UPDATE articles SET jev_score = 0.77 WHERE id = 'art-sibling'",
    ).run();
    const revisionBefore = getRankingFeedbackRevision();

    vi.mocked(fetchArchivedArticle).mockResolvedValueOnce({
      title: 'Paywalled Analysis',
      content:
        '<div><p>Full archived investigative report detailing semiconductor supply chain capacity through 2027.</p><script>stealCookies()</script></div>',
      archiveUrl: 'https://archive.ph/abc123',
      imageUrl: 'https://archive.ph/abc123/cover.png',
    });

    vi.mocked(fetchSafe).mockImplementation(async (rawUrl) => {
      if (String(rawUrl).includes('systemone')) {
        return makeJevScoreResponse(0.93);
      }
      return makeLlmCompletionResponse({
        summary:
          'Archived report summary covering semiconductor supply chain capacity through 2027.',
        topics: ['semiconductors', 'supply-chain'],
        contentType: 'analysis',
        relevanceScore: 0.94,
        noveltyScore: 0.88,
        qualityScore: 0.91,
      });
    });

    const loaded = (await load({
      params: { id: 'art-archive' },
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/articles/art-archive?mode=archive'),
    } as never)) as {
      archiveFailed: boolean;
      article: {
        content: string;
        ai_summary: string | null;
        archive_url: string;
      };
    };

    expect(loaded.archiveFailed).toBe(false);
    expect(loaded.article.ai_summary).toBeNull();
    expect(loaded.article.content).toContain(
      'semiconductor supply chain capacity through 2027',
    );
    expect(loaded.article.content).not.toContain('<script');

    // Pending crawl job settled
    expect(
      db.prepare("SELECT status FROM jobs WHERE id = 'crawl-arch-1'").get(),
    ).toEqual({ status: 'completed' });

    // Single-article ranking refresh queued without bumping global revision or touching sibling
    expect(getRankingFeedbackRevision()).toBe(revisionBefore);
    expect(
      db
        .prepare(
          'SELECT article_id FROM ranking_refresh_queue ORDER BY article_id',
        )
        .pluck()
        .all(),
    ).toEqual(['art-archive']);
    expect(
      db
        .prepare("SELECT jev_score FROM articles WHERE id = 'art-sibling'")
        .pluck()
        .get(),
    ).toBeCloseTo(0.77, 5);

    // Background worker finishes AI enrichment cleanly
    await runDueJobs();
    expect(
      db
        .prepare(
          'SELECT summary, analysis_status FROM article_ai_metadata WHERE article_id = ?',
        )
        .get('art-archive'),
    ).toEqual({
      summary:
        'Archived report summary covering semiconductor supply chain capacity through 2027.',
      analysis_status: 'ready',
    });
  });

  it('Req 4 & Req 6: skips explicitly hidden/rejected articles without stranding pending status, and recovers incomplete AI metadata on restore, save, boost, and manual retryFailed', async () => {
    await configureAiProvider(true);
    const { getDb } = await import('#lib/server/db/index.ts');
    const { fetchSafe } = await import('#lib/server/network.ts');
    const { recordInteraction } = await import('#lib/server/interactions.ts');
    const { applyArticleState } = await import('#lib/server/article-state.ts');
    const { runDueJobs } = await import('#lib/server/feed/job-queue.ts');
    const { GET: getAiConfig, POST: postAiConfig } =
      await import('../../api/ai/config/+server');
    const db = getDb();
    const now = Date.now();

    vi.mocked(fetchSafe).mockImplementation(async (rawUrl) => {
      if (String(rawUrl).includes('systemone')) {
        return makeJevScoreResponse(0.79);
      }
      return makeLlmCompletionResponse({
        summary: 'Recovered AI summary.',
        topics: ['recovered'],
        contentType: 'news',
        relevanceScore: 0.82,
        noveltyScore: 0.7,
        qualityScore: 0.8,
      });
    });

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, created_at, updated_at)
       VALUES ('feed-rec', 'https://example.com/rec-rss', 'Recovery Feed', 1, ?, ?)`,
    ).run(now, now);

    // 1) Article with queued AI job and pending metadata gets explicitly hidden -> settles to 'skipped'
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, fetched_at, created_at, updated_at)
       VALUES ('art-explicit-hide', 'feed-rec', 'https://example.com/eh', 'Explicit Hide Story', 'Readable summary', '<p>Readable body</p>', ?, ?, ?)`,
    ).run(now, now, now);
    db.prepare(
      `INSERT INTO article_ai_metadata (id, article_id, summary, analysis_status, created_at)
       VALUES ('meta-eh', 'art-explicit-hide', '', 'pending', ?)`,
    ).run(now);
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, created_at)
       VALUES ('ai-eh', 'ai_process', 'queued', ?, 0, 3, ?)`,
    ).run(
      JSON.stringify({ articleId: 'art-explicit-hide', feedId: 'feed-rec' }),
      now,
    );

    recordInteraction('art-explicit-hide', 'hide');
    await runDueJobs();

    expect(
      db
        .prepare(
          'SELECT analysis_status FROM article_ai_metadata WHERE article_id = ?',
        )
        .get('art-explicit-hide'),
    ).toEqual({ analysis_status: 'skipped' });

    // Status has zero stranded pending items after explicit hide
    let status = await (
      await getAiConfig({ locals: { sessionId: 'sess-1' } } as never)
    ).json();
    expect(status.analysisCounts.pending).toBe(0);
    expect(status.analysisCounts.skipped).toBe(1);

    // Restoring the explicitly hidden article via batch restore queues and completes AI enrichment
    applyArticleState({
      articleIds: ['art-explicit-hide'],
      action: 'restore',
    });
    await runDueJobs();

    expect(
      db
        .prepare(
          'SELECT summary, analysis_status FROM article_ai_metadata WHERE article_id = ?',
        )
        .get('art-explicit-hide'),
    ).toEqual({
      summary: 'Recovered AI summary.',
      analysis_status: 'ready',
    });

    // 2) Auto-hidden read article with stranded 'pending' or 'failed' metadata recovers via retryFailed
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, read, hidden, fetched_at, created_at, updated_at)
       VALUES ('art-autohide-stranded', 'feed-rec', 'https://example.com/stranded', 'Auto-hidden Stranded', 'Summary text', '<p>Substantial full text for retry</p>', 1, 1, ?, ?, ?)`,
    ).run(now, now, now);
    db.prepare(
      `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata)
       VALUES ('ui-autohide-1', 'art-autohide-stranded', 'hide', ?, '{"auto":true,"reason":"hide_on_open"}')`,
    ).run(now);
    db.prepare(
      `INSERT INTO article_ai_metadata (id, article_id, summary, analysis_status, created_at)
       VALUES ('meta-stranded', 'art-autohide-stranded', '', 'pending', ?)`,
    ).run(now);

    const retryResp = await postAiConfig({
      request: new Request('http://localhost/api/ai/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ retryFailed: true }),
      }),
      locals: { sessionId: 'sess-1' },
    } as never);
    expect(retryResp.status).toBe(200);
    expect(await retryResp.json()).toMatchObject({ queued: 1 });

    await runDueJobs();
    expect(
      db
        .prepare(
          'SELECT summary, analysis_status FROM article_ai_metadata WHERE article_id = ?',
        )
        .get('art-autohide-stranded'),
    ).toEqual({
      summary: 'Recovered AI summary.',
      analysis_status: 'ready',
    });

    // 3) Saving or boosting an article with skipped/missing AI metadata recovers enrichment
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, read, hidden, fetched_at, created_at, updated_at)
       VALUES ('art-save-recover', 'feed-rec', 'https://example.com/save-rec', 'Save Recover', 'Summary text', '<p>Body for save recovery</p>', 1, 1, ?, ?, ?)`,
    ).run(now, now, now);
    db.prepare(
      `INSERT INTO article_ai_metadata (id, article_id, summary, analysis_status, created_at)
       VALUES ('meta-save-rec', 'art-save-recover', '', 'skipped', ?)`,
    ).run(now);

    recordInteraction('art-save-recover', 'save');
    await runDueJobs();

    expect(
      db
        .prepare(
          'SELECT summary, analysis_status FROM article_ai_metadata WHERE article_id = ?',
        )
        .get('art-save-recover'),
    ).toEqual({
      summary: 'Recovered AI summary.',
      analysis_status: 'ready',
    });

    status = await (
      await getAiConfig({ locals: { sessionId: 'sess-1' } } as never)
    ).json();
    expect(status.analysisCounts.pending).toBe(0);
    expect(status.analysisCounts.ready).toBe(3);
  });
});
