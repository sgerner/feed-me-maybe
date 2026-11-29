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

vi.mock('node:dns/promises', () => ({
  default: {
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
  },
}));

vi.mock('#lib/server/ai/models-dev.ts', () => ({
  getProvider: async (id: string) =>
    id === 'test-openai'
      ? {
          id: 'test-openai',
          name: 'Test OpenAI',
          baseUrl: 'https://llm.example.com/v1',
          requiredEnvVars: ['OPENAI_API_KEY'],
          models: [
            { id: 'model-v1', name: 'Model V1', temperature: true },
            { id: 'model-v2', name: 'Model V2', temperature: true },
          ],
        }
      : undefined,
}));

vi.mock('#lib/server/webhooks.ts', () => ({
  dispatchWebhookEvent: async () => undefined,
}));

describe(
  'enrichment backfill convergence and SystemOne readiness gating',
  { timeout: 15_000 },
  () => {
    let testDb: TestDbHandle;
    const originalAppSecret = process.env.APP_SECRET;
    const originalJevKey = process.env.JEV_API_KEY;
    const originalTypesafeKey = process.env.TYPESAFE_API_KEY;
    const originalSubqKey = process.env.SUBQ_API_KEY;

    type SystemOneCall = {
      title: string;
      summary: string;
      contentExcerpt: string;
      topics: string[];
      contentType: string;
      signals: string[];
    };

    let llmCallsByTitle: Map<string, number>;
    let llmModelsByTitle: Map<string, string[]>;
    let systemOneCalls: SystemOneCall[];
    let truncateTitles: Set<string>;
    let transientFailTitles: Set<string>;

    beforeAll(() => {
      process.env.APP_SECRET =
        'convergence-test-secret-at-least-32-characters-long';
      testDb = createTestDb('feed-me-maybe-convergence-');
    });

    beforeEach(() => {
      vi.restoreAllMocks();
      process.env.JEV_API_KEY = 'test-systemone-key';
      process.env.TYPESAFE_API_KEY = '';
      process.env.SUBQ_API_KEY = '';

      testDb.reset();
      testDb.db
        .prepare(
          `DELETE FROM app_settings
         WHERE key IN (
           'ai_enabled',
           'ai_last_configured_model',
           'provider_cooldown_ai_process',
           'provider_cooldown_jev_process',
           'ranking_feedback_revision'
         )`,
        )
        .run();

      llmCallsByTitle = new Map();
      llmModelsByTitle = new Map();
      systemOneCalls = [];
      truncateTitles = new Set();
      transientFailTitles = new Set();

      vi.spyOn(globalThis, 'fetch').mockImplementation(
        async (input, init): Promise<Response> => {
          const url =
            typeof input === 'string'
              ? input
              : input instanceof URL
                ? input.href
                : input.url;
          const bodyText = typeof init?.body === 'string' ? init.body : '{}';
          const parsed = JSON.parse(bodyText) as Record<string, unknown>;

          if (url.startsWith('https://llm.example.com/v1')) {
            const model = String(parsed.model || '');
            const messages = (parsed.messages || []) as Array<{
              role: string;
              content: string;
            }>;
            const userMsg =
              messages.find((m) => m.role === 'user')?.content || '{}';
            const userRecord = JSON.parse(userMsg) as {
              title?: string;
              summary?: string;
              content?: string;
            };
            const title = String(userRecord.title || '');
            llmCallsByTitle.set(title, (llmCallsByTitle.get(title) ?? 0) + 1);
            const seenModels = llmModelsByTitle.get(title) ?? [];
            seenModels.push(model);
            llmModelsByTitle.set(title, seenModels);

            if (transientFailTitles.has(title)) {
              return new Response(
                JSON.stringify({
                  error: { message: 'Upstream gateway timeout' },
                }),
                {
                  status: 503,
                  headers: { 'Content-Type': 'application/json' },
                },
              );
            }

            if (truncateTitles.has(title)) {
              return new Response(
                JSON.stringify({
                  model,
                  choices: [
                    {
                      finish_reason: 'length',
                      message: { content: '{"summary":"Cut off mid-json' },
                    },
                  ],
                }),
                {
                  status: 200,
                  headers: { 'Content-Type': 'application/json' },
                },
              );
            }

            const hasCrawledText = String(userRecord.content || '').includes(
              'EXTRACTED_FULL_BODY',
            );
            return new Response(
              JSON.stringify({
                model,
                usage: { prompt_tokens: 120, completion_tokens: 60 },
                choices: [
                  {
                    finish_reason: 'stop',
                    message: {
                      content: JSON.stringify({
                        summary: `AI enriched summary for ${title}${hasCrawledText ? ' [from-full-text]' : ''}`,
                        topics: ['distributed_systems', 'databases'],
                        entities: ['SQLite'],
                        contentType: 'analysis',
                        relevanceScore: 0.85,
                        noveltyScore: 0.75,
                        qualityScore: 0.9,
                        signals: ['technical_depth', 'specific_details'],
                      }),
                    },
                  },
                ],
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            );
          }

          // SystemOne / Jev endpoint
          const state = (parsed.state || {}) as {
            candidate?: {
              title?: string;
              summary?: string;
              content_excerpt?: string;
              topics?: string[];
              content_type?: string;
              signals?: string[];
            };
          };
          const candidate = state.candidate || {};
          systemOneCalls.push({
            title: String(candidate.title || ''),
            summary: String(candidate.summary || ''),
            contentExcerpt: String(candidate.content_excerpt || ''),
            topics: Array.isArray(candidate.topics) ? candidate.topics : [],
            contentType: String(candidate.content_type || ''),
            signals: Array.isArray(candidate.signals) ? candidate.signals : [],
          });

          return new Response(
            JSON.stringify({
              model: 'jev-test',
              answers: { would_open: { noul: 0.82 } },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        },
      );
    });

    afterAll(async () => {
      const { stopPolling } = await import('#lib/server/poller.ts');
      stopPolling();
      vi.restoreAllMocks();
      testDb.cleanup();
      if (originalAppSecret === undefined) delete process.env.APP_SECRET;
      else process.env.APP_SECRET = originalAppSecret;
      if (originalJevKey === undefined) delete process.env.JEV_API_KEY;
      else process.env.JEV_API_KEY = originalJevKey;
      if (originalTypesafeKey === undefined)
        delete process.env.TYPESAFE_API_KEY;
      else process.env.TYPESAFE_API_KEY = originalTypesafeKey;
      if (originalSubqKey === undefined) delete process.env.SUBQ_API_KEY;
      else process.env.SUBQ_API_KEY = originalSubqKey;
    });

    async function postAiConfig(body: unknown) {
      const { POST } = await import('../../../routes/api/ai/config/+server');
      return POST({
        request: new Request('http://localhost/api/ai/config', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        }),
        locals: { sessionId: 'test-session' },
      } as Parameters<typeof POST>[0]);
    }

    it('enriches all 40 unread backlog articles across worker cycles, blocks truncation re-billing on toggles, and allows retry on model change or manual retryFailed', async () => {
      const { getDb } = await import('#lib/server/db/index.ts');
      const { getNextQueuedJobAt, runDueJobs } = await import('./job-queue');
      const db = getDb();
      const baseNow = Date.now();

      db.prepare(
        `INSERT INTO feeds (id, url, title, enabled, fetch_full_text, last_fetch_at, created_at, updated_at)
       VALUES ('feed-backlog', 'https://backlog.example/rss.xml', 'Backlog Feed', 1, 0, ?, ?, ?)`,
      ).run(baseNow, baseNow, baseNow);

      const insertArticle = db.prepare(
        `INSERT INTO articles (id, feed_id, guid, url, title, summary, content, fetched_at, created_at, updated_at)
       VALUES (?, 'feed-backlog', ?, ?, ?, ?, ?, ?, ?, ?)`,
      );

      for (let i = 1; i <= 40; i++) {
        const id = `backlog-art-${String(i).padStart(2, '0')}`;
        const title = `Backlog Story ${i}`;
        insertArticle.run(
          id,
          `guid-${i}`,
          `https://backlog.example/posts/${i}`,
          title,
          `Readable feed summary for backlog story ${i} with concrete details.`,
          `<p>Readable feed summary for backlog story ${i} with concrete details.</p>`,
          baseNow + i * 1000,
          baseNow,
          baseNow,
        );
      }

      // Mark 2 of the 40 unread articles to hit permanent output truncation on model-v1
      truncateTitles.add('Backlog Story 5');
      truncateTitles.add('Backlog Story 35');

      // Save AI config -> kicks off initial backfill (capped at 25), worker loop must drain all 40
      const saveRes = await postAiConfig({
        providerId: 'test-openai',
        modelId: 'model-v1',
        config: { OPENAI_API_KEY: 'sk-test-v1' },
      });
      expect(saveRes.status).toBe(200);

      // Run consecutive bounded worker cycles (without manual toggles!) until queue drains
      let cycleNow = baseNow + 60_000;
      for (let cycle = 0; cycle < 16; cycle++) {
        const res = await runDueJobs({ now: cycleNow, maxJobs: 12 });
        cycleNow += 1_000;
        if (
          res.processed === 0 &&
          (getNextQueuedJobAt(cycleNow) ?? Infinity) > cycleNow
        ) {
          break;
        }
      }

      const readyCount = (
        db
          .prepare(
            "SELECT COUNT(*) AS count FROM article_ai_metadata WHERE analysis_status = 'ready'",
          )
          .get() as { count: number }
      ).count;
      const failedCount = (
        db
          .prepare(
            "SELECT COUNT(*) AS count FROM article_ai_metadata WHERE analysis_status = 'failed'",
          )
          .get() as { count: number }
      ).count;
      const jevScoredCount = (
        db
          .prepare(
            'SELECT COUNT(*) AS count FROM articles WHERE feed_id = ? AND jev_score IS NOT NULL',
          )
          .get('feed-backlog') as { count: number }
      ).count;

      // All 38 non-truncated articles enriched, 2 truncated articles failed once
      expect(readyCount).toBe(38);
      expect(failedCount).toBe(2);
      // All 40 articles received SystemOne scores (38 after ready AI, 2 after terminal AI truncation failure)
      expect(jevScoredCount).toBe(40);

      // Every non-truncated SystemOne call had AI enrichment attached (zero unenriched calls while AI was pending)
      const nonTruncatedSystemOne = systemOneCalls.filter(
        (call) =>
          call.title !== 'Backlog Story 5' && call.title !== 'Backlog Story 35',
      );
      expect(nonTruncatedSystemOne).toHaveLength(38);
      for (const call of nonTruncatedSystemOne) {
        expect(call.summary).toContain('AI enriched summary for');
        expect(call.topics).toContain('distributed_systems');
        expect(call.contentType).toBe('analysis');
      }

      // Zero duplicate LLM calls for permanent truncation failures across automatic worker cycles
      expect(llmCallsByTitle.get('Backlog Story 5')).toBe(1);
      expect(llmCallsByTitle.get('Backlog Story 35')).toBe(1);

      // Toggling AI off and on without changing the model does NOT re-queue permanent truncation errors
      expect((await postAiConfig({ enabled: false })).status).toBe(200);
      expect((await postAiConfig({ enabled: true })).status).toBe(200);
      await runDueJobs({ now: cycleNow + 10_000, maxJobs: 12 });
      expect(llmCallsByTitle.get('Backlog Story 5')).toBe(1);
      expect(llmCallsByTitle.get('Backlog Story 35')).toBe(1);

      // Saving config with the SAME model also does NOT re-queue permanent truncation errors
      expect(
        (
          await postAiConfig({
            providerId: 'test-openai',
            modelId: 'model-v1',
            config: { OPENAI_API_KEY: 'sk-rotated-key' },
          })
        ).status,
      ).toBe(200);
      await runDueJobs({ now: cycleNow + 20_000, maxJobs: 12 });
      expect(llmCallsByTitle.get('Backlog Story 5')).toBe(1);
      expect(llmCallsByTitle.get('Backlog Story 35')).toBe(1);

      // Manual retryFailed allows Story 5 (if provider now succeeds) to run again while Story 35 truncates once more
      truncateTitles.delete('Backlog Story 5');
      const manualRetryRes = await postAiConfig({ retryFailed: true });
      expect(manualRetryRes.status).toBe(200);
      expect(await manualRetryRes.json()).toMatchObject({ queued: 2 });
      await runDueJobs({ now: cycleNow + 35_000, maxJobs: 12 });
      expect(llmCallsByTitle.get('Backlog Story 5')).toBe(2);
      expect(llmCallsByTitle.get('Backlog Story 35')).toBe(2);
      expect(
        (
          db
            .prepare(
              "SELECT COUNT(*) AS count FROM article_ai_metadata WHERE analysis_status = 'ready'",
            )
            .get() as { count: number }
        ).count,
      ).toBe(39);

      // Changing the configured AI model (model-v1 -> model-v2) allows Story 35 to run again automatically
      truncateTitles.delete('Backlog Story 35');
      const changeModelRes = await postAiConfig({
        providerId: 'test-openai',
        modelId: 'model-v2',
        config: {},
      });
      expect(changeModelRes.status).toBe(200);
      await runDueJobs({ now: cycleNow + 50_000, maxJobs: 12 });

      expect(llmCallsByTitle.get('Backlog Story 35')).toBe(3);
      expect(llmModelsByTitle.get('Backlog Story 35')).toEqual([
        'model-v1',
        'model-v1',
        'model-v2',
      ]);
      expect(
        (
          db
            .prepare(
              "SELECT COUNT(*) AS count FROM article_ai_metadata WHERE analysis_status = 'ready'",
            )
            .get() as { count: number }
        ).count,
      ).toBe(40);
    });

    it('applies retry cooldown to transient AI failures before automatic re-enrichment', async () => {
      const { getDb } = await import('#lib/server/db/index.ts');
      const { FAILED_AI_BACKFILL_COOLDOWN_MS, getRetryDelayMs, runDueJobs } =
        await import('./job-queue');
      const db = getDb();
      const now = Date.now();

      await postAiConfig({
        providerId: 'test-openai',
        modelId: 'model-v1',
        config: { OPENAI_API_KEY: 'sk-transient' },
      });

      db.prepare(
        `INSERT INTO feeds (id, url, title, enabled, last_fetch_at, created_at, updated_at)
       VALUES ('feed-transient', 'https://transient.example/rss', 'Transient Feed', 1, ?, ?, ?)`,
      ).run(now, now, now);
      db.prepare(
        `INSERT INTO articles (id, feed_id, url, title, summary, content, fetched_at, created_at, updated_at)
       VALUES ('art-transient', 'feed-transient', 'https://transient.example/1', 'Transient Story', 'Readable summary text.', '<p>Readable summary text.</p>', ?, ?, ?)`,
      ).run(now, now, now);

      transientFailTitles.add('Transient Story');

      // Exhaust all 3 attempts of the initial ai_process job across retry delays
      await runDueJobs({ now, maxJobs: 4 });
      const attempt2At = now + getRetryDelayMs(1) + 1;
      await runDueJobs({ now: attempt2At, maxJobs: 4 });
      const attempt3At = attempt2At + getRetryDelayMs(2) + 1;
      await runDueJobs({ now: attempt3At, maxJobs: 4 });
      expect(llmCallsByTitle.get('Transient Story')).toBe(3);

      // Terminal failed AI unblocks fallback SystemOne scoring on next cycle, but AI backfill stays in cooldown
      transientFailTitles.delete('Transient Story');
      await runDueJobs({ now: attempt3At + 5_000, maxJobs: 4 });
      expect(llmCallsByTitle.get('Transient Story')).toBe(3);
      expect(systemOneCalls).toHaveLength(1);

      // Still inside cooldown just before FAILED_AI_BACKFILL_COOLDOWN_MS elapses
      await runDueJobs({
        now: attempt3At + FAILED_AI_BACKFILL_COOLDOWN_MS - 1_000,
        maxJobs: 4,
      });
      expect(llmCallsByTitle.get('Transient Story')).toBe(3);

      // Once transient cooldown elapses, automatic backfill re-queues AI and refreshes SystemOne
      const afterCooldown = attempt3At + FAILED_AI_BACKFILL_COOLDOWN_MS + 1_000;
      await runDueJobs({ now: afterCooldown, maxJobs: 4 });
      await runDueJobs({ now: afterCooldown + 15_000, maxJobs: 4 });
      expect(llmCallsByTitle.get('Transient Story')).toBe(4);
      expect(
        db
          .prepare(
            'SELECT analysis_status FROM article_ai_metadata WHERE article_id = ?',
          )
          .get('art-transient'),
      ).toEqual({ analysis_status: 'ready' });
    });

    it('enriches articles whose publisher crawl finishes unchanged or fails before SystemOne scores them', async () => {
      const archiveMod = await import('#lib/server/archive.ts');
      const { getDb } = await import('#lib/server/db/index.ts');
      const { runDueJobs } = await import('./job-queue');
      const db = getDb();
      const now = Date.now();

      await postAiConfig({
        providerId: 'test-openai',
        modelId: 'model-v1',
        config: { OPENAI_API_KEY: 'sk-crawl' },
      });

      db.prepare(
        `INSERT INTO feeds (id, url, title, enabled, fetch_full_text, last_fetch_at, created_at, updated_at)
       VALUES ('feed-crawl-edge', 'https://crawl-edge.example/rss', 'Crawl Edge Feed', 1, 1, ?, ?, ?)`,
      ).run(now, now, now);

      db.prepare(
        `INSERT INTO articles (id, feed_id, url, title, summary, content, fetched_at, created_at, updated_at)
       VALUES
         ('art-unchanged', 'feed-crawl-edge', 'https://crawl-edge.example/unchanged', 'Unchanged Crawl Story', 'Substantial RSS summary that is longer than paywall stub.', '<p>Substantial RSS summary that is longer than paywall stub.</p>', ?, ?, ?),
         ('art-crawl-err', 'feed-crawl-edge', 'https://crawl-edge.example/error', 'Failed Crawl Story', 'Readable RSS summary preserved when publisher fails.', '<p>Readable RSS summary preserved when publisher fails.</p>', ?, ?, ?)`,
      ).run(now, now, now, now - 1000, now, now);

      vi.spyOn(archiveMod, 'fetchPublisherArticle').mockImplementation(
        async (url) => {
          if (url.endsWith('/unchanged')) {
            return {
              title: 'Unchanged Crawl Story',
              content: '<p>Tiny.</p>',
              imageUrl: undefined,
            };
          }
          return null;
        },
      );

      // Run worker cycles: worker discovers crawls, settles unchanged + failed, enriches both with AI, then scores with SystemOne
      await runDueJobs({ now, maxJobs: 8 });
      await runDueJobs({ now: now + 1_000, maxJobs: 8 });

      const statuses = db
        .prepare(
          'SELECT article_id, analysis_status FROM article_ai_metadata ORDER BY article_id',
        )
        .all();
      expect(statuses).toEqual([
        { article_id: 'art-crawl-err', analysis_status: 'ready' },
        { article_id: 'art-unchanged', analysis_status: 'ready' },
      ]);

      expect(systemOneCalls).toHaveLength(2);
      for (const call of systemOneCalls) {
        expect(call.summary).toContain('AI enriched summary for');
        expect(call.topics).toContain('distributed_systems');
        expect(call.contentType).toBe('analysis');
      }
    });

    it('pauses and re-enables feeds (single PATCH and batch POST) to crawl and enrich both current XML entries and older rotated-out unread articles before SystemOne scores them', async () => {
      const archiveMod = await import('#lib/server/archive.ts');
      const fetcherMod = await import('./fetcher');
      const pollerMod = await import('#lib/server/poller.ts');
      const { PATCH: patchFeed } =
        await import('../../../routes/api/feeds/[id]/+server');
      const { POST: batchFeeds } =
        await import('../../../routes/api/feeds/batch/+server');
      const { getDb } = await import('#lib/server/db/index.ts');
      const { runDueJobs } = await import('./job-queue');
      const db = getDb();
      const now = Date.now();

      await postAiConfig({
        providerId: 'test-openai',
        modelId: 'model-v1',
        config: { OPENAI_API_KEY: 'sk-resume' },
      });

      const wakeSpy = vi
        .spyOn(pollerMod, 'wakePoller')
        .mockImplementation(() => undefined);

      db.prepare(
        `INSERT INTO feeds (id, url, title, enabled, fetch_full_text, created_at, updated_at)
       VALUES
         ('feed-single', 'https://single.example/rss.xml', 'Single Resume Feed', 1, 1, ?, ?),
         ('feed-batch', 'https://batch.example/rss.xml', 'Batch Resume Feed', 1, 1, ?, ?),
         ('feed-stay-paused', 'https://paused.example/rss.xml', 'Stay Paused Feed', 0, 1, ?, ?)`,
      ).run(now, now, now, now, now, now);

      // Seed older unread articles that have already rotated out of the live RSS XML, plus excluded rows
      db.prepare(
        `INSERT INTO articles (id, feed_id, guid, url, title, summary, content, hidden, cleared_at, fetched_at, created_at, updated_at)
       VALUES
         ('old-single-unread', 'feed-single', 'g-old-1', 'https://single.example/old-1', 'Older Rotated Single Story', 'Short old teaser 1.', '<p>Short old teaser 1.</p>', 0, NULL, ?, ?, ?),
         ('old-batch-unread', 'feed-batch', 'g-old-2', 'https://batch.example/old-2', 'Older Rotated Batch Story', 'Short old teaser 2.', '<p>Short old teaser 2.</p>', 0, NULL, ?, ?, ?),
         ('cleared-single', 'feed-single', 'g-clr', 'https://single.example/cleared', 'Cleared Story', 'Cleared summary.', '<p>Cleared summary.</p>', 0, ?, ?, ?, ?),
         ('hidden-batch', 'feed-batch', 'g-hid', 'https://batch.example/hidden', 'Hidden Story', 'Hidden summary.', '<p>Hidden summary.</p>', 1, NULL, ?, ?, ?),
         ('stay-paused-art', 'feed-stay-paused', 'g-pau', 'https://paused.example/1', 'Paused Story', 'Paused summary.', '<p>Paused summary.</p>', 0, NULL, ?, ?, ?)`,
      ).run(
        now - 86_400_000,
        now - 86_400_000,
        now - 86_400_000,
        now - 86_400_000,
        now - 86_400_000,
        now - 86_400_000,
        now - 10_000,
        now - 86_400_000,
        now - 86_400_000,
        now - 86_400_000,
        now - 86_400_000,
        now - 86_400_000,
        now - 86_400_000,
        now - 86_400_000,
        now - 86_400_000,
        now - 86_400_000,
      );

      vi.spyOn(fetcherMod, 'fetchFeed').mockImplementation(async (url) => {
        if (url.includes('single.example')) {
          return {
            success: true,
            title: 'Single Resume Feed',
            items: [
              {
                guid: 'g-new-single',
                url: 'https://single.example/new-1',
                title: 'Current XML Single Story',
                summary: 'Short new teaser 1.',
                content: '<p>Short new teaser 1.</p>',
                categories: [],
              },
            ],
          };
        }
        return {
          success: true,
          title: 'Batch Resume Feed',
          items: [
            {
              guid: 'g-new-batch',
              url: 'https://batch.example/new-2',
              title: 'Current XML Batch Story',
              summary: 'Short new teaser 2.',
              content: '<p>Short new teaser 2.</p>',
              categories: [],
            },
          ],
        };
      });

      vi.spyOn(archiveMod, 'fetchPublisherArticle').mockImplementation(
        async (url) => ({
          title: 'Extracted',
          content: `<p>EXTRACTED_FULL_BODY from ${url} with detailed paragraphs exceeding any RSS summary length significantly.</p>`,
          imageUrl: undefined,
        }),
      );

      // Pause both feeds first (cancels any queued work)
      expect(
        (
          await patchFeed({
            params: { id: 'feed-single' },
            request: new Request('http://localhost/api/feeds/feed-single', {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ enabled: false }),
            }),
            locals: { sessionId: 'test-session' },
          } as never)
        ).status,
      ).toBe(200);

      expect(
        (
          await batchFeeds({
            request: new Request('http://localhost/api/feeds/batch', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                action: 'disable',
                feedIds: ['feed-batch'],
              }),
            }),
            locals: { sessionId: 'test-session' },
          } as never)
        ).status,
      ).toBe(200);

      wakeSpy.mockClear();

      // Re-enable single feed via PATCH and batch feed via POST /api/feeds/batch
      expect(
        (
          await patchFeed({
            params: { id: 'feed-single' },
            request: new Request('http://localhost/api/feeds/feed-single', {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ enabled: true }),
            }),
            locals: { sessionId: 'test-session' },
          } as never)
        ).status,
      ).toBe(200);
      expect(wakeSpy).toHaveBeenCalledTimes(1);

      expect(
        (
          await batchFeeds({
            request: new Request('http://localhost/api/feeds/batch', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                action: 'enable',
                feedIds: ['feed-batch'],
              }),
            }),
            locals: { sessionId: 'test-session' },
          } as never)
        ).status,
      ).toBe(200);
      expect(wakeSpy).toHaveBeenCalledTimes(2);

      // Drain worker cycles
      let stepNow = now + 5_000;
      for (let i = 0; i < 6; i++) {
        await runDueJobs({ now: stepNow, maxJobs: 16 });
        stepNow += 1_000;
      }

      // All 4 eligible articles (2 current XML + 2 older rotated-out) crawled, AI-enriched, and SystemOne-scored
      expect(systemOneCalls).toHaveLength(4);
      const scoredTitles = systemOneCalls.map((c) => c.title).sort();
      expect(scoredTitles).toEqual([
        'Current XML Batch Story',
        'Current XML Single Story',
        'Older Rotated Batch Story',
        'Older Rotated Single Story',
      ]);

      for (const call of systemOneCalls) {
        expect(call.contentExcerpt).toContain('EXTRACTED_FULL_BODY');
        expect(call.summary).toContain('[from-full-text]');
        expect(call.topics).toContain('distributed_systems');
      }

      // Excluded articles (paused feed, cleared, hidden) were never crawled, AI-enriched, or scored
      expect(llmCallsByTitle.has('Cleared Story')).toBe(false);
      expect(llmCallsByTitle.has('Hidden Story')).toBe(false);
      expect(llmCallsByTitle.has('Paused Story')).toBe(false);
    });

    it('wakes the worker and completes crawl + AI enrichment before SystemOne scores articles recovered via unhide, restore, unreject, boost, and undo', async () => {
      const archiveMod = await import('#lib/server/archive.ts');
      const pollerMod = await import('#lib/server/poller.ts');
      const { applyArticleState, undoArticleState } =
        await import('#lib/server/article-state.ts');
      const { recordInteraction } = await import('#lib/server/interactions.ts');
      const { getDb } = await import('#lib/server/db/index.ts');
      const { runDueJobs } = await import('./job-queue');
      const db = getDb();
      const now = Date.now();

      await postAiConfig({
        providerId: 'test-openai',
        modelId: 'model-v1',
        config: { OPENAI_API_KEY: 'sk-recover' },
      });

      const wakeSpy = vi
        .spyOn(pollerMod, 'wakePoller')
        .mockImplementation(() => undefined);

      vi.spyOn(archiveMod, 'fetchPublisherArticle').mockImplementation(
        async (url) => ({
          title: 'Recovered Full Text',
          content: `<p>EXTRACTED_FULL_BODY for recovered article ${url} with detailed analysis prose.</p>`,
          imageUrl: undefined,
        }),
      );

      db.prepare(
        `INSERT INTO feeds (id, url, title, enabled, fetch_full_text, last_fetch_at, created_at, updated_at)
       VALUES ('feed-recover', 'https://recover.example/rss', 'Recover Feed', 1, 1, ?, ?, ?)`,
      ).run(now, now, now);

      // Seed skipped hidden/rejected articles plus a visible article that will be hidden then undone
      const insertSkipped = db.prepare(
        `INSERT INTO articles (id, feed_id, url, title, summary, content, hidden, rejected, thumbs_down, fetched_at, created_at, updated_at)
       VALUES (?, 'feed-recover', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      insertSkipped.run(
        'rec-state-unhide',
        'https://recover.example/1',
        'Recovered State Unhide',
        'Teaser 1.',
        '<p>Teaser 1.</p>',
        1,
        0,
        0,
        now,
        now,
        now,
      );
      insertSkipped.run(
        'rec-state-restore',
        'https://recover.example/2',
        'Recovered State Restore',
        'Teaser 2.',
        '<p>Teaser 2.</p>',
        1,
        1,
        1,
        now,
        now,
        now,
      );
      insertSkipped.run(
        'rec-state-unreject',
        'https://recover.example/3',
        'Recovered State Unreject',
        'Teaser 3.',
        '<p>Teaser 3.</p>',
        1,
        1,
        1,
        now,
        now,
        now,
      );
      insertSkipped.run(
        'rec-state-boost',
        'https://recover.example/4',
        'Recovered State Boost',
        'Teaser 4.',
        '<p>Teaser 4.</p>',
        1,
        0,
        0,
        now,
        now,
        now,
      );
      insertSkipped.run(
        'rec-undo-hide',
        'https://recover.example/5',
        'Recovered Undo Hide',
        'Teaser 5.',
        '<p>Teaser 5.</p>',
        0,
        0,
        0,
        now,
        now,
        now,
      );
      insertSkipped.run(
        'rec-interaction-unhide',
        'https://recover.example/6',
        'Recovered Interaction Unhide',
        'Teaser 6.',
        '<p>Teaser 6.</p>',
        1,
        0,
        0,
        now,
        now,
        now,
      );
      insertSkipped.run(
        'rec-interaction-boost',
        'https://recover.example/7',
        'Recovered Interaction Boost',
        'Teaser 7.',
        '<p>Teaser 7.</p>',
        1,
        1,
        1,
        now,
        now,
        now,
      );

      // Hide rec-undo-hide first so we can test undoArticleState on it
      const hideOp = applyArticleState({
        articleIds: ['rec-undo-hide'],
        action: 'hide',
        idempotencyKey: 'hide-rec-5',
      });

      // Mark rec-interaction-unhide with an auto-hide interaction (reversing 0 explicit features)
      db.prepare(
        `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata)
       VALUES ('auto-hide-6', 'rec-interaction-unhide', 'hide', ?, '{"auto":true,"reason":"preference_model"}')`,
      ).run(now);

      wakeSpy.mockClear();

      // Perform all 7 recovery mutations and verify each one wakes the poller!
      applyArticleState({ articleIds: ['rec-state-unhide'], action: 'unhide' });
      expect(wakeSpy).toHaveBeenCalledTimes(1);

      applyArticleState({
        articleIds: ['rec-state-restore'],
        action: 'restore',
      });
      expect(wakeSpy).toHaveBeenCalledTimes(2);

      applyArticleState({
        articleIds: ['rec-state-unreject'],
        action: 'unreject',
      });
      expect(wakeSpy).toHaveBeenCalledTimes(3);

      applyArticleState({ articleIds: ['rec-state-boost'], action: 'boost' });
      expect(wakeSpy).toHaveBeenCalledTimes(4);

      undoArticleState({ operationId: hideOp.operationId });
      expect(wakeSpy).toHaveBeenCalledTimes(5);

      recordInteraction('rec-interaction-unhide', 'unhide');
      expect(wakeSpy).toHaveBeenCalledTimes(6);

      recordInteraction('rec-interaction-boost', 'boost');
      expect(wakeSpy).toHaveBeenCalledTimes(7);

      // Run worker cycles to converge crawl -> AI -> SystemOne across all 7 recovered articles
      let stepNow = now + 20_000;
      for (let i = 0; i < 6; i++) {
        await runDueJobs({ now: stepNow, maxJobs: 16 });
        stepNow += 1_000;
      }

      // Verify all 7 recovered articles received full-text crawl + AI enrichment BEFORE SystemOne scored them
      expect(systemOneCalls).toHaveLength(7);
      for (const call of systemOneCalls) {
        expect(call.contentExcerpt).toContain('EXTRACTED_FULL_BODY');
        expect(call.summary).toContain('[from-full-text]');
        expect(call.topics).toContain('distributed_systems');
        expect(call.contentType).toBe('analysis');
      }

      const scoredCount = (
        db
          .prepare(
            'SELECT COUNT(*) AS count FROM articles WHERE feed_id = ? AND jev_score IS NOT NULL',
          )
          .get('feed-recover') as { count: number }
      ).count;
      expect(scoredCount).toBe(7);
    });
  },
);
