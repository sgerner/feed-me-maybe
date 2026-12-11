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
    const { wakePoller } = await import('#lib/server/poller.ts');
    vi.mocked(fetchPublisherArticle).mockReset();
    vi.mocked(fetchArchivedArticle).mockReset();
    vi.mocked(fetchSafe).mockReset();
    vi.mocked(wakePoller).mockClear();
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
      permanentRedirect: false,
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
      permanentRedirect: false,
    };
  }

  it('preserves ready AI metadata and cached scores on hide_on_open upgrades while completing initial AI enrichment on unanalyzed hide_on_open teasers', async () => {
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

    // 1) Already-analyzed hide_on_open article preserves ready AI metadata, jev_score, and combined_score
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, heuristic_score, jev_score, combined_score, published_at, fetched_at, created_at, updated_at)
       VALUES ('art-hoo-ready', 'feed-app', 'https://example.com/ready-story', 'Scored Kernel Story', 'Short summary.', '<p>Short summary.</p>', 70, 0.9, 87, ?, ?, ?, ?)`,
    ).run(now - 1_000, now - 1_000, now, now);
    db.prepare(
      `INSERT INTO article_ai_metadata (id, article_id, summary, topics, entities, signals, ai_relevance_score, quality_score, novelty_score, analysis_status, processed_at, created_at)
       VALUES ('meta-hoo-ready', 'art-hoo-ready', 'Preserved ready AI summary.', '["linux"]', '["kernel"]', '["deep_dive"]', 0.9, 0.88, 0.84, 'ready', ?, ?)`,
    ).run(now - 5_000, now - 5_000);

    // 2) Unanalyzed hide_on_open teaser runs one initial full-text AI enrichment after open
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, published_at, fetched_at, created_at, updated_at)
       VALUES ('art-app-teaser', 'feed-app', 'https://example.com/app-story', 'Deep Kernel Upgrade', 'Read more on our site.', '<p>Read more on our site.</p>', ?, ?, ?, ?)`,
    ).run(now - 2_000, now - 2_000, now, now);
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, created_at)
       VALUES ('crawl-app-1', 'article_crawl', 'queued', ?, 0, 2, ?)`,
    ).run(
      JSON.stringify({ articleId: 'art-app-teaser', feedId: 'feed-app' }),
      now,
    );

    vi.mocked(fetchPublisherArticle).mockImplementation(async (targetUrl) => ({
      title: targetUrl.includes('ready-story')
        ? 'Scored Kernel Story'
        : 'Deep Kernel Upgrade',
      content:
        '<article><p>The Linux scheduler patch reduces tail latency by 38 percent across database workloads.</p><script>window.__pwned = true;</script><img src="https://example.com/diagram.png" onerror="alert(1)"></article>',
      imageUrl: 'https://example.com/diagram.png',
    }));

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

    const readyLoaded = (await load({
      params: { id: 'art-hoo-ready' },
      locals: { sessionId: 'sess-1' },
      url: new URL(
        'http://localhost/articles/art-hoo-ready?mode=app&from=%2Finbox',
      ),
    } as never)) as {
      neighbors: { next: string | null };
      article: {
        content: string;
        ai_summary: string | null;
        read: number;
        hidden: number;
      };
    };

    expect(readyLoaded.neighbors.next).toBe('art-app-teaser');
    expect(readyLoaded.article.read).toBe(1);
    expect(readyLoaded.article.hidden).toBe(1);
    expect(readyLoaded.article.ai_summary).toBe('Preserved ready AI summary.');
    const readyScores = db
      .prepare('SELECT jev_score, combined_score FROM articles WHERE id = ?')
      .get('art-hoo-ready') as {
      jev_score: number | null;
      combined_score: number | null;
    };
    expect(readyScores.jev_score).toBe(0.9);
    expect(readyScores.combined_score).toBeGreaterThanOrEqual(80);
    expect(readyLoaded.article.content).not.toContain('<script');
    expect(readyLoaded.article.content).not.toContain('onerror');

    const unanalyzedLoaded = (await load({
      params: { id: 'art-app-teaser' },
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/articles/art-app-teaser?mode=app'),
    } as never)) as {
      article: {
        content: string;
        ai_summary: string | null;
        read: number;
        hidden: number;
        explicitly_hidden: boolean;
      };
    };

    expect(unanalyzedLoaded.article.ai_summary).toBeNull();
    expect(unanalyzedLoaded.article.content).toContain(
      'reduces tail latency by 38 percent',
    );
    expect(unanalyzedLoaded.article.read).toBe(1);
    expect(unanalyzedLoaded.article.hidden).toBe(1);
    expect(unanalyzedLoaded.article.explicitly_hidden).toBe(false);
    expect(
      db.prepare("SELECT status FROM jobs WHERE id = 'crawl-app-1'").get(),
    ).toEqual({ status: 'completed' });

    await runDueJobs();
    await flushRankingRefreshQueue(10);
    await runDueJobs();

    // Both upgraded hide_on_open articles refreshed AI summaries on full text; zero paid ranking calls ran
    expect(llmPrompts).toHaveLength(2);
    expect(llmPrompts[0]).toContain('reduces tail latency by 38 percent');
    expect(llmPrompts[0]).not.toContain('__pwned');
    expect(llmPrompts[1]).toContain('reduces tail latency by 38 percent');
    expect(llmPrompts[1]).not.toContain('__pwned');
    expect(jevCalls).toBe(0);

    expect(
      db
        .prepare(
          'SELECT summary, topics, analysis_status, processed_at IS NOT NULL AS settled FROM article_ai_metadata WHERE article_id = ?',
        )
        .get('art-hoo-ready'),
    ).toEqual({
      summary:
        'Grounded full-text summary: Linux scheduler patch cuts database tail latency by 38%.',
      topics: '["linux","databases","performance"]',
      analysis_status: 'ready',
      settled: 1,
    });
    expect(
      db
        .prepare(
          'SELECT summary, topics, analysis_status FROM article_ai_metadata WHERE article_id = ?',
        )
        .get('art-app-teaser'),
    ).toEqual({
      summary:
        'Grounded full-text summary: Linux scheduler patch cuts database tail latency by 38%.',
      topics: '["linux","databases","performance"]',
      analysis_status: 'ready',
    });

    const statusPayload = await (
      await getAiConfig({ locals: { sessionId: 'sess-1' } } as never)
    ).json();
    expect(statusPayload.analysisCounts.pending).toBe(0);
    expect(statusPayload.analysisCounts.ready).toBe(2);

    const reopened = (await load({
      params: { id: 'art-app-teaser' },
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/articles/art-app-teaser'),
    } as never)) as { article: { ai_summary: string | null } };
    expect(reopened.article.ai_summary).toBe(
      'Grounded full-text summary: Linux scheduler patch cuts database tail latency by 38%.',
    );
  });

  it('invalidates stale teaser AI metadata on visible manual upgrades, preserves ready metadata when AI is off or hide_on_open is active, and discards zero of four concurrent SystemOne requests', async () => {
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
       VALUES ('hide_on_open', 'false', ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    ).run(now);
    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, fetch_full_text, created_at, updated_at)
       VALUES ('feed-m', 'https://example.com/manual-rss', 'Manual Feed', 1, 0, ?, ?)`,
    ).run(now, now);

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

    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, fetched_at, created_at, updated_at)
       VALUES ('art-manual-visible', 'feed-m', 'https://example.com/manual-target', 'Manual Target', 'Brief stub.', '<p>Brief stub.</p>', ?, ?, ?)`,
    ).run(now, now, now);
    db.prepare(
      `INSERT INTO article_ai_metadata (id, article_id, summary, topics, ai_relevance_score, analysis_status, processed_at, created_at)
       VALUES ('meta-manual-visible', 'art-manual-visible', 'Old stub AI summary.', '["stub"]', 0.5, 'ready', ?, ?)`,
    ).run(now - 2_000, now - 2_000);

    recordInteraction('art-manual-visible', 'open');
    expect(
      db
        .prepare('SELECT read, hidden FROM articles WHERE id = ?')
        .get('art-manual-visible'),
    ).toEqual({ read: 1, hidden: 0 });

    const revisionBeforeManualFetch = getRankingFeedbackRevision();

    const releaseBarrier: Array<() => void> = [];
    let holdSystemOne = true;
    let systemOneInFlight = 0;

    vi.mocked(fetchSafe).mockImplementation(async (rawUrl) => {
      const urlStr = String(rawUrl);
      if (urlStr.includes('systemone')) {
        if (holdSystemOne) {
          systemOneInFlight += 1;
          await new Promise<void>((resolve) => {
            releaseBarrier.push(resolve);
          });
        }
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
      params: { id: 'art-manual-visible' },
    } as never);
    expect(manualResp.status).toBe(200);
    const manualBody = (await manualResp.json()) as {
      content: string;
      ai_summary: string | null;
    };
    expect(manualBody.ai_summary).toBe('Old stub AI summary.');

    // Revision must remain unchanged while manual content fetch runs
    expect(getRankingFeedbackRevision()).toBe(revisionBeforeManualFetch);

    // Release all 4 concurrent SystemOne calls and assert ZERO were discarded
    holdSystemOne = false;
    for (const release of releaseBarrier) release();
    const jevOutcomes = await Promise.all(inFlightPromises);
    expect(jevOutcomes).toEqual(Array(4).fill({ model: 'jev-latest' }));
    for (const id of concurrentIds) {
      const row = db
        .prepare('SELECT jev_score FROM articles WHERE id = ?')
        .get(id) as { jev_score: number | null };
      expect(row.jev_score).toBeCloseTo(0.81, 5);
    }

    await runDueJobs();

    const enrichedMeta = db
      .prepare(
        'SELECT summary, topics, analysis_status FROM article_ai_metadata WHERE article_id = ?',
      )
      .get('art-manual-visible');
    expect(enrichedMeta).toEqual({
      summary: 'Full manual extraction AI summary.',
      topics: '["distributed-systems"]',
      analysis_status: 'ready',
    });

    const statusAfterManual = await (
      await getAiConfig({ locals: { sessionId: 'sess-1' } } as never)
    ).json();
    expect(statusAfterManual.analysisCounts.pending).toBe(0);

    // Turn AI processing off and verify manual content fetch preserves existing 'ready' metadata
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
    expect(await aiOffResp.json()).toMatchObject({
      ai_summary: 'Keep this ready summary intact.',
    });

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
      processed_at: null,
    });
  });

  it('loading a longer article in archive mode settles pending crawl work, sanitizes archived HTML, clears stale teaser summary on visible articles, reuses cached full text on revisit, and completes AI enrichment', async () => {
    await configureAiProvider(true);
    const { getDb } = await import('#lib/server/db/index.ts');
    const { fetchArchivedArticle } = await import('#lib/server/archive.ts');
    const { fetchSafe } = await import('#lib/server/network.ts');
    const { getRankingFeedbackRevision } =
      await import('#lib/server/ranking-freshness.ts');
    const { recordInteraction } = await import('#lib/server/interactions.ts');
    const { load } = await import('./+page.server');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      `INSERT INTO app_settings (key, value, updated_at)
       VALUES ('hide_on_open', 'false', ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    ).run(now);
    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, fetch_full_text, css_selector, created_at, updated_at)
       VALUES ('feed-arch', 'https://example.com/archive-rss', 'Archive Feed', 1, 1, '.archive-body', ?, ?)`,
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

    recordInteraction('art-archive', 'open');
    db.prepare('DELETE FROM ranking_refresh_queue').run();
    db.prepare(
      "UPDATE articles SET jev_score = 0.42 WHERE id = 'art-archive'",
    ).run();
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
        archive_content?: string | null;
        ai_summary: string | null;
        archive_url: string;
      };
    };

    expect(fetchArchivedArticle).toHaveBeenCalledWith(
      'https://example.com/paywalled-article',
      'Paywalled Analysis',
      undefined,
      '.archive-body',
    );
    expect(loaded.archiveFailed).toBe(false);
    expect(loaded.article.ai_summary).toBe('Stale paywall teaser summary.');
    expect(loaded.article.archive_content).toContain(
      'semiconductor supply chain capacity through 2027',
    );
    expect(loaded.article.archive_content).not.toContain('<script');
    expect(loaded.article.content).toBe(
      '<p>Subscribe to continue reading.</p>',
    );
    expect(loaded.article.archive_url).toBe('https://archive.ph/abc123');

    expect(
      db.prepare("SELECT status FROM jobs WHERE id = 'crawl-arch-1'").get(),
    ).toEqual({ status: 'queued' });

    expect(getRankingFeedbackRevision()).toBe(revisionBefore);
    expect(
      db
        .prepare(
          'SELECT article_id FROM ranking_refresh_queue ORDER BY article_id',
        )
        .pluck()
        .all(),
    ).toEqual([]);
    expect(
      db
        .prepare("SELECT jev_score FROM articles WHERE id = 'art-archive'")
        .pluck()
        .get(),
    ).toBeCloseTo(0.42, 5);
    expect(
      db
        .prepare("SELECT jev_score FROM articles WHERE id = 'art-sibling'")
        .pluck()
        .get(),
    ).toBeCloseTo(0.77, 5);

    // Revisit in archive mode reuses stored archive_content with zero mirror calls
    vi.mocked(fetchArchivedArticle).mockClear();
    const revisited = (await load({
      params: { id: 'art-archive' },
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/articles/art-archive?mode=archive'),
    } as never)) as {
      archiveFailed: boolean;
      article: {
        content: string;
        archive_content?: string | null;
        ai_summary: string | null;
        archive_url?: string;
      };
    };
    expect(fetchArchivedArticle).not.toHaveBeenCalled();
    expect(revisited.archiveFailed).toBe(false);
    expect(revisited.article.archive_content).toContain(
      'semiconductor supply chain capacity through 2027',
    );
    expect(revisited.article.archive_url).toBe('https://archive.ph/abc123');
    expect(revisited.article.content).toBe(
      '<p>Subscribe to continue reading.</p>',
    );
  });

  it('skips explicitly hidden/rejected articles without stranding pending status, and recovers incomplete AI metadata on restore, save, boost, and manual retryFailed', async () => {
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

    let status = await (
      await getAiConfig({ locals: { sessionId: 'sess-1' } } as never)
    ).json();
    expect(status.analysisCounts.pending).toBe(0);
    expect(status.analysisCounts.skipped).toBe(1);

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

  it('coordinates with body_origin provenance and settings-keyed crawl tombstones across app and archive modes', async () => {
    const { hasStoredFullArticleText, shouldExtractArticleFullText } =
      await import('#lib/server/feed/article-crawl.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const { fetchPublisherArticle } = await import('#lib/server/archive.ts');
    const { load } = await import('./+page.server');
    const db = getDb();
    const now = Date.now();

    const longTeaser =
      'Long editorial feed summary exceeding five hundred characters without inline body. '.repeat(
        8,
      );
    expect(longTeaser.length).toBeGreaterThan(500);

    // body_origin='summary' treats mirrored long teasers as non-full-text
    expect(
      hasStoredFullArticleText({
        body_origin: 'summary',
        summary: longTeaser.slice(0, 500),
        content: `<p>${longTeaser}</p>`,
      }),
    ).toBe(false);
    expect(
      shouldExtractArticleFullText({
        body_origin: 'summary',
        summary: longTeaser.slice(0, 500),
        content: `<p>${longTeaser}</p>`,
      }),
    ).toBe(true);

    // body_origin='full' skips automatic extraction unless custom css_selector is configured
    expect(
      hasStoredFullArticleText({
        body_origin: 'full',
        summary: 'Short intro',
        content: '<p>Full inline RSS body.</p>',
      }),
    ).toBe(true);
    expect(
      shouldExtractArticleFullText({
        body_origin: 'full',
        summary: 'Short intro',
        content: '<p>Full inline RSS body.</p>',
        feed_css_selector: '',
      }),
    ).toBe(false);
    expect(
      shouldExtractArticleFullText({
        body_origin: 'full',
        summary: 'Short intro',
        content: '<p>Full inline RSS body.</p>',
        feed_css_selector: 'article.clean',
      }),
    ).toBe(true);

    // Rich-media full/crawled bodies and saved rich-media snapshots (0 plain text) are preserved,
    // while <1200-char single-block ellipsis teasers still extract full text
    expect(
      hasStoredFullArticleText({
        body_origin: 'full',
        summary: '',
        content:
          '<figure><img src="https://example.com/comic.png" alt="Comic"></figure>',
      }),
    ).toBe(true);
    expect(
      hasStoredFullArticleText({
        summary: '',
        content:
          '<figure><img src="https://example.com/comic.png" alt="Comic"></figure>',
      }),
    ).toBe(true);
    expect(
      shouldExtractArticleFullText({
        saved: 1,
        summary: '',
        content:
          '<figure><img src="https://example.com/comic.png" alt="Comic"></figure>',
      }),
    ).toBe(false);
    const ellipsisTeaser = `${'Extended publisher teaser paragraph over four hundred eighty characters that cuts off mid-thought'.repeat(6)}…`;
    expect(
      hasStoredFullArticleText({
        summary: '',
        content: `<p>${ellipsisTeaser}</p>`,
      }),
    ).toBe(false);
    expect(
      shouldExtractArticleFullText({
        summary: '',
        content: `<p>${ellipsisTeaser}</p>`,
      }),
    ).toBe(true);

    // Settings-keyed crawl tombstones allow re-extraction when feed css_selector changes
    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, fetch_full_text, css_selector, open_mode, created_at, updated_at)
       VALUES ('feed-settings', 'https://example.com/settings-rss', 'Settings Feed', 1, 1, '', 'app', ?, ?)`,
    ).run(now, now);
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, fetched_at, created_at, updated_at)
       VALUES ('art-settings', 'feed-settings', 'https://example.com/settings-post', 'Settings Story', 'Stub.', '<p>Stub.</p>', ?, ?, ?)`,
    ).run(now, now, now);

    vi.mocked(fetchPublisherArticle).mockResolvedValueOnce(null);
    await load({
      params: { id: 'art-settings' },
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/articles/art-settings?mode=app'),
    } as never);
    expect(fetchPublisherArticle).toHaveBeenCalledTimes(1);

    // Same feed settings -> blocked by failed tombstone
    await load({
      params: { id: 'art-settings' },
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/articles/art-settings?mode=app'),
    } as never);
    expect(fetchPublisherArticle).toHaveBeenCalledTimes(1);

    // Updating feed css_selector invalidates old crawl tombstone settings and retries extraction
    db.prepare(
      "UPDATE feeds SET css_selector = '.paywall-body' WHERE id = 'feed-settings'",
    ).run();
    vi.mocked(fetchPublisherArticle).mockResolvedValueOnce({
      title: 'Settings Story',
      content:
        '<p>Recovered full article body after configuring custom CSS selector on the feed.</p>',
      imageUrl: undefined,
    });
    const retried = (await load({
      params: { id: 'art-settings' },
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/articles/art-settings?mode=app'),
    } as never)) as { article: { content: string } };
    expect(fetchPublisherArticle).toHaveBeenCalledTimes(2);
    expect(retried.article.content).toContain(
      'Recovered full article body after configuring custom CSS selector',
    );

    // Dynamic articles.body_origin column coordination (#188): upgrades write body_origin='crawled'
    // when articles.body_origin is present
    const {
      applyArticleContentUpgrade,
      hasArticleBodyOriginColumn,
      updateArticleExtractedContent,
    } = await import('#lib/server/feed/article-crawl.ts');
    const Database = (await import('better-sqlite3')).default;
    const memDb = new Database(':memory:');
    try {
      memDb.exec(`
        CREATE TABLE articles (
          id TEXT PRIMARY KEY,
          content TEXT,
          body_origin TEXT NOT NULL DEFAULT 'summary',
          image_url TEXT,
          jev_score REAL,
          jev_processed_at INTEGER,
          jev_error TEXT,
          updated_at INTEGER
        );
        INSERT INTO articles (id, content, body_origin, updated_at)
        VALUES ('bo-1', '<p>Teaser</p>', 'summary', 1);
      `);
      expect(hasArticleBodyOriginColumn(memDb)).toBe(true);
      expect(
        updateArticleExtractedContent(
          'bo-1',
          { content: '<p>Full crawled text</p>', now: 2 },
          memDb,
        ),
      ).toBe(true);
      expect(
        memDb
          .prepare('SELECT body_origin, content FROM articles WHERE id = ?')
          .get('bo-1'),
      ).toEqual({
        body_origin: 'crawled',
        content: '<p>Full crawled text</p>',
      });
    } finally {
      memDb.close();
    }

    // Also verify 1,600-char prompt equivalence vs 2,200-char ranking excerpt window on unread visible upgrades:
    // keeping chars 1..1,600 identical while expanding chars 1,601..2,200 preserves ready AI metadata
    // while refreshing ranking without bumping ranking_feedback_revision
    await configureAiProvider(true);
    const { getRankingFeedbackRevision } =
      await import('#lib/server/ranking-freshness.ts');
    const prefix1700 = 'Kernel memory allocator benchmark observation. '.repeat(
      38,
    );
    expect(prefix1700.length).toBeGreaterThan(1650);
    expect(prefix1700.length).toBeLessThan(1900);
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, jev_score, combined_score, fetched_at, created_at, updated_at)
       VALUES ('art-1600-window', 'feed-settings', 'https://example.com/1600-win', 'Allocator Study', 'Short summary.', ?, 0.75, 81, ?, ?, ?)`,
    ).run(`<p>${prefix1700}</p>`, now, now, now);
    db.prepare(
      `INSERT INTO article_ai_metadata (id, article_id, summary, topics, ai_relevance_score, quality_score, novelty_score, analysis_status, processed_at, created_at)
       VALUES ('meta-1600-win', 'art-1600-window', 'Preserved 1600-char summary.', '["kernel"]', 0.88, 0.85, 0.8, 'ready', ?, ?)`,
    ).run(now - 3_000, now - 3_000);

    const revBefore1600 = getRankingFeedbackRevision();
    const winOutcome = applyArticleContentUpgrade('art-1600-window', {
      content: `<p>${prefix1700} Newly extracted benchmark results in characters 1700 through 2150 that affect ranking excerpt.</p>`,
      source: 'manual',
      now,
    });
    expect(winOutcome.status).toBe('upgraded');
    expect(getRankingFeedbackRevision()).toBe(revBefore1600);
    expect(
      db
        .prepare(
          'SELECT analysis_status, summary, processed_at FROM article_ai_metadata WHERE article_id = ?',
        )
        .get('art-1600-window'),
    ).toEqual({
      analysis_status: 'ready',
      summary: 'Preserved 1600-char summary.',
      processed_at: now - 3_000,
    });
    expect(
      db
        .prepare('SELECT jev_score FROM articles WHERE id = ?')
        .get('art-1600-window'),
    ).toEqual({ jev_score: null });
    expect(
      db
        .prepare(
          "SELECT article_id FROM ranking_refresh_queue WHERE article_id = 'art-1600-window'",
        )
        .get(),
    ).toEqual({ article_id: 'art-1600-window' });
    expect(
      db
        .prepare(
          "SELECT COUNT(*) AS count FROM jobs WHERE type = 'ai_process' AND json_extract(payload, '$.articleId') = 'art-1600-window'",
        )
        .get(),
    ).toEqual({ count: 0 });

    // Contrast with an unanalyzed article whose >2,200-char lead is identical and only the tail expands:
    // even when both the 1,600-char prompt window and 2,200-char ranking excerpt are unchanged,
    // an unanalyzed article still queues 1 initial ai_process enrichment run (#221 + #266 policy).
    const prefix2300 =
      'Distributed consensus latency trace measurement. '.repeat(48);
    expect(prefix2300.length).toBeGreaterThan(2250);
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, jev_score, combined_score, fetched_at, created_at, updated_at)
       VALUES ('art-2300-unanalyzed', 'feed-settings', 'https://example.com/2300-un', 'Consensus Trace', 'Short summary.', ?, 0.72, 79, ?, ?, ?)`,
    ).run(`<p>${prefix2300}</p>`, now, now, now);
    const unanalyzedTailOutcome = applyArticleContentUpgrade(
      'art-2300-unanalyzed',
      {
        content: `<p>${prefix2300} Tail appendix beyond character 2300 with methodology notes.</p>`,
        source: 'manual',
        now,
      },
    );
    expect(unanalyzedTailOutcome.status).toBe('upgraded');
    expect(unanalyzedTailOutcome.queuedWork).toBe(true);
    expect(
      db
        .prepare(
          "SELECT analysis_status FROM article_ai_metadata WHERE article_id = 'art-2300-unanalyzed'",
        )
        .get(),
    ).toBeUndefined();
    expect(
      db
        .prepare(
          "SELECT COUNT(*) AS count FROM jobs WHERE type = 'ai_process' AND status = 'queued' AND json_extract(payload, '$.articleId') = 'art-2300-unanalyzed'",
        )
        .get(),
    ).toEqual({ count: 1 });
  });

  it('triggers exactly one initial AI enrichment for a previously unanalyzed hidden open without re-analyzing once ready or bypassing publisher Retry-After', async () => {
    await configureAiProvider(true);
    const { getDb } = await import('#lib/server/db/index.ts');
    const { fetchPublisherArticle } = await import('#lib/server/archive.ts');
    const { fetchSafe } = await import('#lib/server/network.ts');
    const { runDueJobs } = await import('#lib/server/feed/job-queue.ts');
    const { load } = await import('./+page.server');
    const { GET: getAiConfig } = await import('../../api/ai/config/+server');
    const db = getDb();
    const now = Date.now();

    let llmCalls = 0;
    let jevCalls = 0;
    vi.mocked(fetchSafe).mockImplementation(async (rawUrl) => {
      if (String(rawUrl).includes('systemone')) {
        jevCalls += 1;
        return makeJevScoreResponse(0.88);
      }
      llmCalls += 1;
      return makeLlmCompletionResponse({
        summary: `Initial hidden-open summary #${llmCalls}.`,
        topics: ['reader-lifecycle', 'hide-on-open'],
        contentType: 'analysis',
        relevanceScore: 0.87,
        noveltyScore: 0.79,
        qualityScore: 0.85,
      });
    });

    db.prepare(
      `INSERT INTO app_settings (key, value, updated_at)
       VALUES ('hide_on_open', 'true', ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    ).run(now);
    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, fetch_full_text, open_mode, created_at, updated_at)
       VALUES
         ('feed-full-rss', 'https://example.com/full-rss', 'Full RSS Feed', 1, 0, 'app', ?, ?),
         ('feed-backoff', 'https://example.com/backoff-rss', 'Backoff Feed', 1, 1, 'app', ?, ?)`,
    ).run(now, now, now, now);

    // 1. Unanalyzed inline full-text article opened under hide_on_open='true' (no content upgrade)
    const fullInlineBody =
      '<p>Complete inline RSS article body ingested while AI enrichment was previously disabled, with plenty of analytical detail.</p>';
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, jev_score, fetched_at, created_at, updated_at)
       VALUES ('art-hidden-open-full', 'feed-full-rss', 'https://example.com/full-1', 'Full Inline Story', 'Short summary.', ?, 0.64, ?, ?, ?)`,
    ).run(fullInlineBody, now, now, now);

    const firstOpen = (await load({
      params: { id: 'art-hidden-open-full' },
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/articles/art-hidden-open-full?mode=app'),
    } as never)) as {
      article: { read: number; hidden: number; ai_summary: string | null };
    };
    expect(firstOpen.article.read).toBe(1);
    expect(firstOpen.article.hidden).toBe(1);
    expect(firstOpen.article.ai_summary).toBeNull();
    expect(fetchPublisherArticle).not.toHaveBeenCalled();

    expect(
      db
        .prepare(
          `SELECT status FROM jobs
           WHERE type = 'ai_process'
             AND json_extract(payload, '$.articleId') = ?`,
        )
        .get('art-hidden-open-full'),
    ).toEqual({ status: 'queued' });
    const pendingConfig = await (
      await getAiConfig({ locals: { sessionId: 'sess-1' } } as never)
    ).json();
    expect(pendingConfig.analysisCounts.pending).toBe(1);

    await runDueJobs();
    expect(llmCalls).toBe(1);
    expect(jevCalls).toBe(0);
    expect(
      db
        .prepare(
          'SELECT summary, analysis_status FROM article_ai_metadata WHERE article_id = ?',
        )
        .get('art-hidden-open-full'),
    ).toEqual({
      summary: 'Initial hidden-open summary #1.',
      analysis_status: 'ready',
    });

    // Subsequent re-opens in app and archive modes keep ready summary and trigger zero repeat AI jobs
    const secondOpen = (await load({
      params: { id: 'art-hidden-open-full' },
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/articles/art-hidden-open-full?mode=app'),
    } as never)) as { article: { ai_summary: string | null } };
    expect(secondOpen.article.ai_summary).toBe(
      'Initial hidden-open summary #1.',
    );
    await runDueJobs();
    expect(llmCalls).toBe(1);
    expect(jevCalls).toBe(0);

    // 2. Previously hidden-on-open article with failed/incomplete AI metadata opened in iframe mode
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, read, hidden, fetched_at, created_at, updated_at)
       VALUES ('art-prior-hidden-open', 'feed-full-rss', 'https://example.com/full-2', 'Prior Hidden Open', 'Readable summary', ?, 1, 1, ?, ?, ?)`,
    ).run(fullInlineBody, now, now, now);
    db.prepare(
      `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata)
       VALUES
         ('ui-prior-open', 'art-prior-hidden-open', 'open', ?, NULL),
         ('ui-prior-hide', 'art-prior-hidden-open', 'hide', ?, '{"auto":true,"reason":"hide_on_open"}')`,
    ).run(now, now);
    db.prepare(
      `INSERT INTO article_ai_metadata (id, article_id, summary, analysis_status, analysis_error, processed_at, created_at)
       VALUES ('meta-prior-failed', 'art-prior-hidden-open', '', 'failed', 'Transient 503', ?, ?)`,
    ).run(now - 5_000, now - 5_000);

    await load({
      params: { id: 'art-prior-hidden-open' },
      locals: { sessionId: 'sess-1' },
      url: new URL(
        'http://localhost/articles/art-prior-hidden-open?mode=iframe',
      ),
    } as never);
    expect(
      db
        .prepare(
          'SELECT analysis_status, analysis_error, processed_at FROM article_ai_metadata WHERE article_id = ?',
        )
        .get('art-prior-hidden-open'),
    ).toEqual({
      analysis_status: 'pending',
      analysis_error: '',
      processed_at: null,
    });

    await runDueJobs();
    expect(llmCalls).toBe(2);
    expect(jevCalls).toBe(0);
    expect(
      db
        .prepare(
          'SELECT summary, analysis_status FROM article_ai_metadata WHERE article_id = ?',
        )
        .get('art-prior-hidden-open'),
    ).toEqual({
      summary: 'Initial hidden-open summary #2.',
      analysis_status: 'ready',
    });

    // 3. Deferred Retry-After crawl on a hidden open preserves publisher deadline and runs one initial AI enrichment after crawl completes
    const retryDeadline = now + 2 * 60 * 60_000;
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, fetched_at, created_at, updated_at)
       VALUES ('art-hidden-backoff', 'feed-backoff', 'https://example.com/backoff-1', 'Rate Limited Teaser', 'Teaser intro.', '<p>Teaser intro.</p>', ?, ?, ?)`,
    ).run(now, now, now);
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, result, attempts, max_attempts, scheduled_at, created_at)
       VALUES ('crawl-backoff-1', 'article_crawl', 'queued', ?, ?, 1, 3, ?, ?)`,
    ).run(
      JSON.stringify({
        articleId: 'art-hidden-backoff',
        feedId: 'feed-backoff',
        cssSelector: '',
        useProxy: false,
      }),
      JSON.stringify({ retryAt: retryDeadline }),
      retryDeadline,
      now,
    );

    await load({
      params: { id: 'art-hidden-backoff' },
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/articles/art-hidden-backoff?mode=app'),
    } as never);
    // Publisher Retry-After is respected; crawl job stays deferred with interactive=true
    expect(fetchPublisherArticle).not.toHaveBeenCalled();
    const deferredCrawl = db
      .prepare('SELECT status, scheduled_at, payload FROM jobs WHERE id = ?')
      .get('crawl-backoff-1') as {
      status: string;
      scheduled_at: number;
      payload: string;
    };
    expect(deferredCrawl.status).toBe('queued');
    expect(deferredCrawl.scheduled_at).toBe(retryDeadline);
    expect(JSON.parse(deferredCrawl.payload)).toMatchObject({
      interactive: true,
    });
    expect(llmCalls).toBe(2);

    vi.mocked(fetchPublisherArticle).mockResolvedValueOnce({
      title: 'Rate Limited Teaser',
      content:
        '<p>Full publisher article extracted once the Retry-After window elapsed for the hidden open.</p>',
      imageUrl: undefined,
    });
    await runDueJobs({ now: retryDeadline, maxJobs: 5 });
    expect(fetchPublisherArticle).toHaveBeenCalledTimes(1);
    expect(llmCalls).toBe(3);
    expect(jevCalls).toBe(0);
    expect(
      db
        .prepare(
          'SELECT summary, analysis_status FROM article_ai_metadata WHERE article_id = ?',
        )
        .get('art-hidden-backoff'),
    ).toEqual({
      summary: 'Initial hidden-open summary #3.',
      analysis_status: 'ready',
    });
  });

  it('queues one interactive ai_process job on older unhidden read reader opens and content upgrades while preserving last-good ready summaries', async () => {
    await configureAiProvider(true);
    const { getDb } = await import('#lib/server/db/index.ts');
    const { fetchPublisherArticle } = await import('#lib/server/archive.ts');
    const { fetchSafe } = await import('#lib/server/network.ts');
    const { runDueJobs } = await import('#lib/server/feed/job-queue.ts');
    const { load } = await import('./+page.server');
    const { POST: postManualContent } =
      await import('../../api/articles/[id]/content/+server');
    const db = getDb();
    const now = Date.now();
    const fortyFiveDaysAgo = now - 45 * 24 * 60 * 60 * 1000;

    db.prepare(
      `INSERT INTO app_settings (key, value, updated_at)
       VALUES ('hide_on_open', 'false', ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    ).run(now);
    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, fetch_full_text, created_at, updated_at)
       VALUES ('feed-older-reader', 'https://example.com/older.xml', 'Older Archive Feed', 1, 0, ?, ?)`,
    ).run(now, now);

    // 1. Older unhidden read article without settled ready metadata -> reader open queues 1 interactive ai_process job
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, read, saved, hidden, published_at, fetched_at, created_at, updated_at)
       VALUES ('older-read-unsettled', 'feed-older-reader', 'https://example.com/older-1', 'Older Unanalyzed Read Story', 'Summary text.', '<p>Older unanalyzed read story full text.</p>', 1, 0, 0, ?, ?, ?, ?)`,
    ).run(
      fortyFiveDaysAgo,
      fortyFiveDaysAgo,
      fortyFiveDaysAgo,
      fortyFiveDaysAgo,
    );
    db.prepare(
      `INSERT INTO article_ai_metadata (id, article_id, summary, analysis_status, processed_at, created_at)
       VALUES ('meta-older-1', 'older-read-unsettled', '', 'skipped', ?, ?)`,
    ).run(fortyFiveDaysAgo, fortyFiveDaysAgo);

    // 2. Older unhidden read article with settled 'ready' summary -> reader open preserves summary with 0 jobs, manual upgrade queues 1 interactive job while preserving last-good summary
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, read, saved, hidden, published_at, fetched_at, created_at, updated_at)
       VALUES ('older-read-settled', 'feed-older-reader', 'https://example.com/older-2', 'Older Settled Read Story', 'Brief teaser.', '<p>Brief teaser.</p>', 1, 0, 0, ?, ?, ?, ?)`,
    ).run(
      fortyFiveDaysAgo,
      fortyFiveDaysAgo,
      fortyFiveDaysAgo,
      fortyFiveDaysAgo,
    );
    db.prepare(
      `INSERT INTO article_ai_metadata (id, article_id, summary, topics, ai_relevance_score, analysis_status, processed_at, created_at)
       VALUES ('meta-older-2', 'older-read-settled', 'Last-good settled summary.', '["history"]', 0.8, 'ready', ?, ?)`,
    ).run(fortyFiveDaysAgo, fortyFiveDaysAgo);

    let llmCalls = 0;
    vi.mocked(fetchSafe).mockImplementation(async (rawUrl) => {
      if (String(rawUrl).includes('systemone')) {
        return makeJevScoreResponse(0.75);
      }
      llmCalls += 1;
      return makeLlmCompletionResponse({
        summary: `On-demand interactive summary #${llmCalls}.`,
        topics: ['deep-dive'],
        contentType: 'analysis',
        relevanceScore: 0.9,
        noveltyScore: 0.8,
        qualityScore: 0.88,
      });
    });

    await load({
      params: { id: 'older-read-unsettled' },
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/articles/older-read-unsettled'),
    } as never);

    const openJobs = db
      .prepare(
        "SELECT payload FROM jobs WHERE type = 'ai_process' AND status = 'queued'",
      )
      .pluck()
      .all() as string[];
    expect(openJobs).toHaveLength(1);
    expect(JSON.parse(openJobs[0])).toMatchObject({
      articleId: 'older-read-unsettled',
      interactive: true,
    });

    await runDueJobs({ maxJobs: 5 });
    expect(llmCalls).toBe(1);
    expect(
      db
        .prepare(
          'SELECT summary, analysis_status FROM article_ai_metadata WHERE article_id = ?',
        )
        .get('older-read-unsettled'),
    ).toEqual({
      summary: 'On-demand interactive summary #1.',
      analysis_status: 'ready',
    });

    // Opening already-settled 'ready' read article without content upgrade queues 0 jobs
    const settledLoaded = (await load({
      params: { id: 'older-read-settled' },
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/articles/older-read-settled'),
    } as never)) as { article: { ai_summary: string | null } };
    expect(settledLoaded.article.ai_summary).toBe('Last-good settled summary.');
    expect(
      db
        .prepare(
          "SELECT COUNT(*) FROM jobs WHERE type = 'ai_process' AND status IN ('queued', 'processing')",
        )
        .pluck()
        .get(),
    ).toBe(0);

    // Triggering interactive full-text upgrade queues 1 ai_process job while preserving last-good 'ready' summary
    vi.mocked(fetchPublisherArticle).mockResolvedValueOnce({
      title: 'Older Settled Read Story',
      content:
        '<article><p>Expanded archival full text extracted on demand for older read article.</p></article>',
      imageUrl: undefined,
    });
    const upgradeResp = await postManualContent({
      locals: { sessionId: 'sess-1' },
      params: { id: 'older-read-settled' },
    } as never);
    expect(upgradeResp.status).toBe(200);
    expect(await upgradeResp.json()).toMatchObject({
      ai_summary: 'Last-good settled summary.',
    });

    const upgradeJobs = db
      .prepare(
        "SELECT payload FROM jobs WHERE type = 'ai_process' AND status = 'queued'",
      )
      .pluck()
      .all() as string[];
    expect(upgradeJobs).toHaveLength(1);
    expect(JSON.parse(upgradeJobs[0])).toMatchObject({
      articleId: 'older-read-settled',
      interactive: true,
    });
    expect(
      db
        .prepare(
          'SELECT summary, analysis_status, processed_at FROM article_ai_metadata WHERE article_id = ?',
        )
        .get('older-read-settled'),
    ).toEqual({
      summary: 'Last-good settled summary.',
      analysis_status: 'ready',
      processed_at: null,
    });

    await runDueJobs({ maxJobs: 5 });
    expect(llmCalls).toBe(2);
    expect(
      db
        .prepare(
          'SELECT summary, analysis_status, processed_at IS NOT NULL AS settled FROM article_ai_metadata WHERE article_id = ?',
        )
        .get('older-read-settled'),
    ).toEqual({
      summary: 'On-demand interactive summary #2.',
      analysis_status: 'ready',
      settled: 1,
    });
  });
});
