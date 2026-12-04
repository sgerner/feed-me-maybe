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
        jev_score: number | null;
        combined_score: number | null;
        read: number;
        hidden: number;
      };
    };

    expect(readyLoaded.neighbors.next).toBe('art-app-teaser');
    expect(readyLoaded.article.read).toBe(1);
    expect(readyLoaded.article.hidden).toBe(1);
    expect(readyLoaded.article.ai_summary).toBe('Preserved ready AI summary.');
    expect(readyLoaded.article.jev_score).toBe(0.9);
    expect(readyLoaded.article.combined_score).toBeGreaterThanOrEqual(80);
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

    // Only the unanalyzed hide_on_open article invoked LLM; zero paid ranking calls ran
    expect(llmPrompts).toHaveLength(1);
    expect(llmPrompts[0]).toContain('reduces tail latency by 38 percent');
    expect(llmPrompts[0]).not.toContain('__pwned');
    expect(jevCalls).toBe(0);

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

  it('invalidates stale teaser AI metadata on visible manual upgrades, exempts opened articles from preference auto-hide, preserves ready metadata when AI is off, and discards zero of four concurrent SystemOne requests', async () => {
    await configureAiProvider(true);
    const { getDb } = await import('#lib/server/db/index.ts');
    const { fetchPublisherArticle } = await import('#lib/server/archive.ts');
    const { fetchSafe } = await import('#lib/server/network.ts');
    const { processJevArticle } = await import('#lib/server/ai/jev.ts');
    const { getRankingFeedbackRevision } =
      await import('#lib/server/ranking-freshness.ts');
    const { recordInteraction } = await import('#lib/server/interactions.ts');
    const { applyPreferenceModelToArticle } =
      await import('#lib/server/preferences.ts');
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

    // Seed strong negative topic evidence so unread stories on this topic would auto-hide,
    // verifying opened stories (`read = 1`) remain exempt from preference_model auto-hide.
    db.prepare(
      `INSERT INTO user_preference_memory (id, label, type, polarity, strength, evidence_count, last_reinforced, created_at)
       VALUES ('pref-neg-ds', 'distributed-systems', 'topic', 'negative', 25, 8, ?, ?)`,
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
        systemOneInFlight += 1;
        if (holdSystemOne) {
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
    applyPreferenceModelToArticle('art-manual-visible');

    // Opened story (`read = 1`) must NOT be auto-hidden by negative topic preferences (#221 guard)
    expect(
      db
        .prepare('SELECT read, hidden FROM articles WHERE id = ?')
        .get('art-manual-visible'),
    ).toEqual({ read: 1, hidden: 0 });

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
    const { runDueJobs } = await import('#lib/server/feed/job-queue.ts');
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
      "UPDATE articles SET jev_score = CASE WHEN id = 'art-archive' THEN 0.42 ELSE 0.77 END WHERE id IN ('art-archive', 'art-sibling')",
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

    expect(fetchArchivedArticle).toHaveBeenCalledWith(
      'https://example.com/paywalled-article',
      'Paywalled Analysis',
      undefined,
      '.archive-body',
    );
    expect(loaded.archiveFailed).toBe(false);
    expect(loaded.article.ai_summary).toBe('Stale paywall teaser summary.');
    expect(loaded.article.content).toContain(
      'semiconductor supply chain capacity through 2027',
    );
    expect(loaded.article.content).not.toContain('<script');

    expect(
      db.prepare("SELECT status FROM jobs WHERE id = 'crawl-arch-1'").get(),
    ).toEqual({ status: 'completed' });
    expect(
      db
        .prepare("SELECT jev_score FROM articles WHERE id = 'art-archive'")
        .pluck()
        .get(),
    ).toBeCloseTo(0.42, 5);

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
        .prepare("SELECT jev_score FROM articles WHERE id = 'art-sibling'")
        .pluck()
        .get(),
    ).toBeCloseTo(0.77, 5);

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

    // Revisit in archive mode reuses stored full text with zero mirror calls
    vi.mocked(fetchArchivedArticle).mockClear();
    const revisited = (await load({
      params: { id: 'art-archive' },
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/articles/art-archive?mode=archive'),
    } as never)) as {
      archiveFailed: boolean;
      article: { content: string; ai_summary: string | null };
    };
    expect(fetchArchivedArticle).not.toHaveBeenCalled();
    expect(revisited.archiveFailed).toBe(false);
    expect(revisited.article.ai_summary).toBe(
      'Archived report summary covering semiconductor supply chain capacity through 2027.',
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

  it('coordinates with body_origin provenance, saved-article protection, and settings-keyed crawl tombstones across app and archive modes', async () => {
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

    // Saved articles with stored text are protected from automatic app-mode extraction
    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, fetch_full_text, css_selector, open_mode, created_at, updated_at)
       VALUES ('feed-settings', 'https://example.com/settings-rss', 'Settings Feed', 1, 1, '', 'app', ?, ?)`,
    ).run(now, now);
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, saved, fetched_at, created_at, updated_at)
       VALUES ('art-saved-guard', 'feed-settings', 'https://example.com/saved-post', 'Saved Story', 'Saved stub.', '<p>Saved stub.</p>', 1, ?, ?, ?)`,
    ).run(now, now, now);
    await load({
      params: { id: 'art-saved-guard' },
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/articles/art-saved-guard?mode=app'),
    } as never);
    expect(fetchPublisherArticle).not.toHaveBeenCalled();

    // Settings-keyed crawl tombstones allow re-extraction when feed css_selector changes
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

    // `articles.body_origin` is present in schema (#188); verify upgrades persist `'crawled'`
    expect(
      db
        .prepare("SELECT body_origin FROM articles WHERE id = 'art-settings'")
        .get(),
    ).toEqual({ body_origin: '' });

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
    } as never)) as { article: { content: string; body_origin?: string } };
    expect(fetchPublisherArticle).toHaveBeenCalledTimes(2);
    expect(retried.article.content).toContain(
      'Recovered full article body after configuring custom CSS selector',
    );
    expect(retried.article.body_origin).toBe('crawled');
    expect(
      db
        .prepare("SELECT body_origin FROM articles WHERE id = 'art-settings'")
        .get(),
    ).toEqual({ body_origin: 'crawled' });
  });

  it('recovers initial AI enrichment when opening unanalyzed hide_on_open full-RSS articles, supports forced shorter CSS-selector replacements, and protects saved rich-media bodies', async () => {
    await configureAiProvider(true);
    const { getDb } = await import('#lib/server/db/index.ts');
    const { fetchPublisherArticle } = await import('#lib/server/archive.ts');
    const { fetchSafe } = await import('#lib/server/network.ts');
    const { crawlAndSaveArticleFullText } =
      await import('#lib/server/feed/article-crawl.ts');
    const { enqueueArticleCrawl, runDueJobs } =
      await import('#lib/server/feed/job-queue.ts');
    const { load } = await import('./+page.server');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      `INSERT INTO app_settings (key, value, updated_at)
       VALUES ('hide_on_open', 'true', ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    ).run(now);
    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, fetch_full_text, open_mode, created_at, updated_at)
       VALUES ('feed-inline-full', 'https://example.com/inline-rss', 'Inline Full Feed', 1, 1, 'app', ?, ?)`,
    ).run(now, now);

    const inlineFullHtml = `<p>Lead paragraph.</p><p>${'Comprehensive inline RSS article body that already has full provenance without needing any publisher extraction. '.repeat(6)}</p>`;

    // 1) Unanalyzed hide_on_open article with already-full RSS body queues 1 initial ai_process job and 0 jev_process jobs
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, jev_score, combined_score, fetched_at, created_at, updated_at)
       VALUES ('art-hoo-inline-unanalyzed', 'feed-inline-full', 'https://example.com/inline-1', 'Inline Unanalyzed', 'Lead paragraph.', ?, 0.83, 81, ?, ?, ?)`,
    ).run(inlineFullHtml, now, now, now);

    // 2) Already-ready hide_on_open article with full RSS body queues 0 jobs and preserves scores/summary
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, heuristic_score, jev_score, combined_score, fetched_at, created_at, updated_at)
       VALUES ('art-hoo-inline-ready', 'feed-inline-full', 'https://example.com/inline-2', 'Inline Ready', 'Lead paragraph.', ?, 72, 0.92, 89, ?, ?, ?)`,
    ).run(inlineFullHtml, now, now, now);
    db.prepare(
      `INSERT INTO article_ai_metadata (id, article_id, summary, topics, ai_relevance_score, novelty_score, quality_score, analysis_status, processed_at, created_at)
       VALUES ('meta-inline-ready', 'art-hoo-inline-ready', 'Preserved inline ready summary.', '["systems"]', 0.9, 0.85, 0.9, 'ready', ?, ?)`,
    ).run(now - 2_000, now - 2_000);

    let llmCalls = 0;
    let jevCalls = 0;
    vi.mocked(fetchSafe).mockImplementation(async (rawUrl) => {
      if (String(rawUrl).includes('systemone')) {
        jevCalls += 1;
        return makeJevScoreResponse(0.75);
      }
      llmCalls += 1;
      return makeLlmCompletionResponse({
        summary: 'Generated summary for opened full-RSS hide_on_open article.',
        topics: ['distributed-systems'],
        contentType: 'analysis',
        relevanceScore: 0.89,
        noveltyScore: 0.81,
        qualityScore: 0.87,
      });
    });

    await load({
      params: { id: 'art-hoo-inline-ready' },
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/articles/art-hoo-inline-ready?mode=app'),
    } as never);
    expect(fetchPublisherArticle).not.toHaveBeenCalled();
    expect(
      db
        .prepare(
          "SELECT COUNT(*) AS count FROM jobs WHERE type IN ('ai_process', 'jev_process')",
        )
        .get(),
    ).toEqual({ count: 0 });

    await load({
      params: { id: 'art-hoo-inline-unanalyzed' },
      locals: { sessionId: 'sess-1' },
      url: new URL(
        'http://localhost/articles/art-hoo-inline-unanalyzed?mode=app',
      ),
    } as never);
    expect(fetchPublisherArticle).not.toHaveBeenCalled();

    await runDueJobs();
    expect(llmCalls).toBe(1);
    expect(jevCalls).toBe(0);
    expect(
      db
        .prepare(
          'SELECT summary, analysis_status FROM article_ai_metadata WHERE article_id = ?',
        )
        .get('art-hoo-inline-unanalyzed'),
    ).toEqual({
      summary: 'Generated summary for opened full-RSS hide_on_open article.',
      analysis_status: 'ready',
    });
    expect(
      db
        .prepare('SELECT jev_score FROM articles WHERE id = ?')
        .get('art-hoo-inline-unanalyzed'),
    ).toEqual({ jev_score: 0.83 });

    // 3) Saved media-only post is protected from non-forced background crawl queueing
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, saved, fetched_at, created_at, updated_at)
       VALUES ('art-saved-comic', 'feed-inline-full', 'https://example.com/comic', 'Saved Webcomic', '', '<figure><img src="https://example.com/strip.png" alt=""></figure>', 1, ?, ?, ?)`,
    ).run(now, now, now);
    expect(enqueueArticleCrawl('art-saved-comic', { now })).toBeNull();

    // 4) Forced crawl (`force: true`) replaces bloated boilerplate with a shorter clean body and refreshes visible ready AI metadata
    const bloatedBody = `<div class="nav-cruft">${'Navigation sidebar links and newsletter signup boilerplate text. '.repeat(12)}</div><p>Core technical note.</p>`;
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, hidden, read, fetched_at, created_at, updated_at)
       VALUES ('art-force-clean', 'feed-inline-full', 'https://example.com/force-clean', 'Clean Selector Story', 'Short summary.', ?, 0, 0, ?, ?, ?)`,
    ).run(bloatedBody, now, now, now);
    db.prepare(
      `INSERT INTO article_ai_metadata (id, article_id, summary, analysis_status, processed_at, created_at)
       VALUES ('meta-force-clean', 'art-force-clean', 'Boilerplate-polluted summary.', 'ready', ?, ?)`,
    ).run(now - 1_000, now - 1_000);

    vi.mocked(fetchPublisherArticle).mockResolvedValueOnce({
      title: 'Clean Selector Story',
      content:
        '<article><p>Concise clean selector-extracted article body without site navigation clutter.</p></article>',
      imageUrl: undefined,
    });

    const forcedOutcome = await crawlAndSaveArticleFullText('art-force-clean', {
      force: true,
      now,
    });
    expect(forcedOutcome).toMatchObject({
      status: 'upgraded',
      upgraded: true,
    });
    expect(
      db
        .prepare(
          'SELECT analysis_status, processed_at FROM article_ai_metadata WHERE article_id = ?',
        )
        .get('art-force-clean'),
    ).toEqual({ analysis_status: 'ready', processed_at: null });

    // 5) Revisiting a previously hide_on_open-hidden article with failed AI metadata in ?mode=iframe queues 1 initial interactive ai_process job while preserving jev_score
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, read, hidden, jev_score, combined_score, fetched_at, created_at, updated_at)
       VALUES ('art-hoo-iframe-failed', 'feed-inline-full', 'https://example.com/iframe-failed', 'Iframe Failed Recovery', 'Lead paragraph.', ?, 1, 1, 0.85, 82, ?, ?, ?)`,
    ).run(inlineFullHtml, now, now, now);
    db.prepare(
      `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata)
       VALUES ('ui-hoo-iframe', 'art-hoo-iframe-failed', 'hide', ?, '{"auto":true,"reason":"hide_on_open"}')`,
    ).run(now - 500);
    db.prepare(
      `INSERT INTO article_ai_metadata (id, article_id, summary, analysis_status, analysis_error, created_at)
       VALUES ('meta-hoo-iframe', 'art-hoo-iframe-failed', '', 'failed', 'Transient provider timeout', ?)`,
    ).run(now - 500);

    await load({
      params: { id: 'art-hoo-iframe-failed' },
      locals: { sessionId: 'sess-1' },
      url: new URL(
        'http://localhost/articles/art-hoo-iframe-failed?mode=iframe',
      ),
    } as never);
    expect(
      db
        .prepare(
          'SELECT analysis_status, analysis_error FROM article_ai_metadata WHERE article_id = ?',
        )
        .get('art-hoo-iframe-failed'),
    ).toEqual({ analysis_status: 'pending', analysis_error: '' });
    expect(
      db
        .prepare(
          "SELECT status, json_extract(payload, '$.interactive') AS interactive FROM jobs WHERE type = 'ai_process' AND json_extract(payload, '$.articleId') = 'art-hoo-iframe-failed'",
        )
        .get(),
    ).toEqual({ status: 'queued', interactive: 1 });
    await runDueJobs();
    await runDueJobs();
    expect(
      db
        .prepare(
          'SELECT analysis_status FROM article_ai_metadata WHERE article_id = ?',
        )
        .get('art-hoo-iframe-failed'),
    ).toEqual({ analysis_status: 'ready' });
    expect(
      db
        .prepare('SELECT jev_score FROM articles WHERE id = ?')
        .get('art-hoo-iframe-failed'),
    ).toEqual({ jev_score: 0.85 });

    // 6) Opening an unanalyzed hide_on_open stub during active Retry-After crawl cooldown promotes crawl without premature stub AI, then runs 1 full-text AI enrichment after cooldown
    const cooldownRetryAt = now + 60_000;
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, jev_score, combined_score, fetched_at, created_at, updated_at)
       VALUES ('art-hoo-cooldown', 'feed-inline-full', 'https://example.com/hoo-cooldown', 'Cooldown Hidden Story', 'Short teaser.', '<p>Short teaser.</p>', 0.86, 84, ?, ?, ?)`,
    ).run(now, now, now);
    enqueueArticleCrawl('art-hoo-cooldown', {
      feedId: 'feed-inline-full',
      now,
      scheduledAt: cooldownRetryAt,
      retryAt: cooldownRetryAt,
    });

    vi.mocked(fetchPublisherArticle).mockClear();
    await load({
      params: { id: 'art-hoo-cooldown' },
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/articles/art-hoo-cooldown?mode=app'),
    } as never);
    expect(fetchPublisherArticle).not.toHaveBeenCalled();
    expect(
      db
        .prepare(
          "SELECT COUNT(*) AS count FROM jobs WHERE type = 'ai_process' AND json_extract(payload, '$.articleId') = 'art-hoo-cooldown'",
        )
        .get(),
    ).toEqual({ count: 0 });

    vi.mocked(fetchPublisherArticle).mockResolvedValueOnce({
      title: 'Cooldown Hidden Story',
      content:
        '<article><p>Full publisher story extracted after Retry-After cooldown elapsed for a hide_on_open article.</p></article>',
      imageUrl: undefined,
    });
    const llmCallsBeforeCooldown = llmCalls;
    const jevCallsBeforeCooldown = jevCalls;
    await runDueJobs({ now: cooldownRetryAt + 1 });
    await runDueJobs({ now: cooldownRetryAt + 2 });
    expect(llmCalls - llmCallsBeforeCooldown).toBe(1);
    expect(jevCalls - jevCallsBeforeCooldown).toBe(0);
    expect(
      db
        .prepare('SELECT jev_score FROM articles WHERE id = ?')
        .get('art-hoo-cooldown'),
    ).toEqual({ jev_score: 0.86 });
  });
});
