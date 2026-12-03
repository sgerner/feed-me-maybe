import {
  afterAll,
  afterEach,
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
    lookup: vi
      .fn()
      .mockResolvedValue([{ address: '93.184.216.34', family: 4 }]),
  },
}));
vi.mock('#lib/server/webhooks.ts', () => ({
  dispatchWebhookEvent: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('#lib/server/realtime.ts', () => ({
  broadcast: vi.fn(),
}));
vi.mock('#lib/server/poller.ts', () => ({
  wakePoller: vi.fn(),
}));

describe('end-to-end feed poll, crawl, and prompt equivalence billing guardrails', () => {
  let testDb: TestDbHandle;
  const origJevKey = process.env.JEV_API_KEY;
  const origTypesafeKey = process.env.TYPESAFE_API_KEY;
  const origSubqKey = process.env.SUBQ_API_KEY;

  let llmCalls: Array<{ prompt: string }>;
  let systemOneCalls: Array<{ title: string; excerptLength: number }>;
  let feedResponses: Map<
    string,
    () => { body: string; contentType: string; status?: number }
  >;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-poll-churn-');
  });

  beforeEach(async () => {
    testDb.reset();
    llmCalls = [];
    systemOneCalls = [];
    feedResponses = new Map();

    process.env.JEV_API_KEY = 'test-systemone-key';
    process.env.TYPESAFE_API_KEY = '';
    process.env.SUBQ_API_KEY = '';

    const { encrypt } = await import('#lib/server/ai/crypto.ts');
    const { clearReaderProfileCache } = await import('#lib/server/ai/jev.ts');
    clearReaderProfileCache();

    const db = testDb.db;
    const now = Date.now();
    const creds = encrypt(
      JSON.stringify({
        apiKey: 'test-llm-key',
      }),
    );
    db.prepare(
      `INSERT INTO provider_configs (id, provider_id, model_id, api_key_encrypted, api_key_nonce, custom_base_url, enabled, created_at, updated_at)
       VALUES ('e2e-llm', 'custom-openai', 'gpt-4o-mini', ?, ?, 'https://llm.example/v1', 1, ?, ?)`,
    ).run(creds.encrypted, creds.nonce, now, now);

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.href
              : input.url;

        if (url === 'https://llm.example/v1/chat/completions') {
          const parsed = JSON.parse(String(init?.body || '{}')) as {
            messages?: Array<{ role: string; content: string }>;
          };
          const userPrompt =
            parsed.messages?.find((m) => m.role === 'user')?.content || '';
          llmCalls.push({ prompt: userPrompt });
          const userRecord = JSON.parse(userPrompt || '{}') as {
            title?: string;
          };
          return new Response(
            JSON.stringify({
              model: 'gpt-4o-mini',
              usage: { prompt_tokens: 180, completion_tokens: 45 },
              choices: [
                {
                  finish_reason: 'stop',
                  message: {
                    content: JSON.stringify({
                      summary: `AI summary: ${userRecord.title || 'story'}`,
                      topics: ['systems', 'compilers'],
                      entities: ['Linux'],
                      contentType: 'analysis',
                      relevanceScore: 0.88,
                      noveltyScore: 0.76,
                      qualityScore: 0.9,
                      signals: ['technical_depth'],
                    }),
                  },
                },
              ],
            }),
            {
              status: 200,
              headers: { 'content-type': 'application/json' },
            },
          );
        }

        if (url === 'https://api.typesafe.ai/v1/systemone') {
          const parsed = JSON.parse(String(init?.body || '{}')) as {
            state?: {
              candidate?: { title?: string; content_excerpt?: string };
            };
          };
          systemOneCalls.push({
            title: parsed.state?.candidate?.title || '',
            excerptLength: (parsed.state?.candidate?.content_excerpt || '')
              .length,
          });
          return new Response(
            JSON.stringify({
              model: 'jev-latest',
              answers: { would_open: { noul: 0.84 } },
            }),
            {
              status: 200,
              headers: { 'content-type': 'application/json' },
            },
          );
        }

        const handler = feedResponses.get(url);
        if (handler) {
          const out = handler();
          return new Response(out.body, {
            status: out.status ?? 200,
            headers: { 'content-type': out.contentType },
          });
        }

        return new Response('Not found', { status: 404 });
      }),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  afterAll(() => {
    testDb.cleanup();
    if (origJevKey === undefined) delete process.env.JEV_API_KEY;
    else process.env.JEV_API_KEY = origJevKey;
    if (origTypesafeKey === undefined) delete process.env.TYPESAFE_API_KEY;
    else process.env.TYPESAFE_API_KEY = origTypesafeKey;
    if (origSubqKey === undefined) delete process.env.SUBQ_API_KEY;
    else process.env.SUBQ_API_KEY = origSubqKey;
  });

  it('makes 1.0x LLM and 1.0x SystemOne calls across aggregator polls after full-text crawl and after reading', async () => {
    const { ingestFeed } = await import('./ingester');
    const { runDueJobs } = await import('./job-queue');
    const db = testDb.db;
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, source_type, enabled, fetch_full_text, created_at, updated_at) VALUES (?, ?, ?, 1, 1, ?, ?)',
    ).run('hn-feed', 'https://hn.example/rss.xml', 'rss', now, now);

    let points = 14;
    let comments = 3;
    feedResponses.set('https://hn.example/rss.xml', () => ({
      contentType: 'application/rss+xml',
      body: `<?xml version="1.0" encoding="utf-8"?>
        <rss version="2.0">
          <channel>
            <title>Aggregator</title>
            <item>
              <guid>hn-item-1</guid>
              <title>Zero-Copy SQLite Page Cache Architecture</title>
              <link>https://publisher.example/sqlite-zero-copy</link>
              <comments>https://hn.example/item?id=1</comments>
              <description><![CDATA[<p>Article URL: https://publisher.example/sqlite-zero-copy</p><p>Points: ${points} | # Comments: ${comments}</p>]]></description>
            </item>
          </channel>
        </rss>`,
    }));
    feedResponses.set('https://publisher.example/sqlite-zero-copy', () => ({
      contentType: 'text/html; charset=utf-8',
      body: `<!doctype html><html><head><title>Zero-Copy SQLite Page Cache Architecture</title></head>
        <body><article><h1>Zero-Copy SQLite Page Cache Architecture</h1>
        <p>${'Detailed page cache benchmark measurements and kernel mmap tradeoffs across NVMe storage devices. '.repeat(25)}</p>
        </article></body></html>`,
    }));

    let cursorNow = now;
    // Poll 1: initial ingest + full-text crawl + AI + SystemOne
    await ingestFeed({ feedId: 'hn-feed' });
    await runDueJobs({ now: (cursorNow += 20_000), maxJobs: 10 });
    expect(llmCalls).toHaveLength(1);
    expect(systemOneCalls).toHaveLength(1);

    // Polls 2..4: live score and comment churn on unread crawled item -> still 1.0x calls
    for (const [nextPts, nextCom] of [
      [82, 31],
      [245, 118],
      [610, 294],
    ]) {
      points = nextPts;
      comments = nextCom;
      await ingestFeed({ feedId: 'hn-feed' });
      await runDueJobs({ now: (cursorNow += 20_000), maxJobs: 10 });
    }

    expect(llmCalls).toHaveLength(1);
    expect(systemOneCalls).toHaveLength(1);
    expect(
      db
        .prepare('SELECT summary, jev_score FROM articles WHERE feed_id = ?')
        .get('hn-feed'),
    ).toEqual({
      summary:
        '<p>Article URL: https://publisher.example/sqlite-zero-copy</p><p>Points: 610 | # Comments: 294</p>',
      jev_score: 0.84,
    });

    // Mark read and poll again with further churn -> still 1.0x calls
    db.prepare('UPDATE articles SET read = 1 WHERE feed_id = ?').run('hn-feed');
    points = 950;
    comments = 412;
    await ingestFeed({ feedId: 'hn-feed' });
    await runDueJobs({ now: cursorNow + 20_000, maxJobs: 10 });

    expect(llmCalls).toHaveLength(1);
    expect(systemOneCalls).toHaveLength(1);
  });

  it('makes 1.0x LLM and 1.0x SystemOne calls across Reddit comments polls and read-article polls', async () => {
    const { ingestFeed } = await import('./ingester');
    const { runDueJobs } = await import('./job-queue');
    const db = testDb.db;
    const now = Date.now();

    const redditUrl =
      'https://www.reddit.com/r/systems/comments/r1/self_hosted_sqlite_tips';
    db.prepare(
      'INSERT INTO feeds (id, url, source_type, source_metadata, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)',
    ).run(
      'reddit-comments-feed',
      redditUrl,
      'reddit',
      JSON.stringify({ originalUrl: redditUrl }),
      now,
      now,
    );

    // Force RSS 404 so Reddit JSON comments endpoint runs with live Top comments
    feedResponses.set(`${redditUrl}.rss`, () => ({
      status: 404,
      contentType: 'text/plain',
      body: 'RSS unavailable',
    }));

    let topCommentBody = 'Initial top comment with 5 upvotes';
    feedResponses.set(`${redditUrl}.json?raw_json=1`, () => ({
      contentType: 'application/json',
      body: JSON.stringify([
        {
          data: {
            children: [
              {
                data: {
                  id: 'r1',
                  title: 'Self-hosted SQLite WAL tuning guide',
                  permalink: '/r/systems/comments/r1/self_hosted_sqlite_tips/',
                  author: 'alice',
                  selftext:
                    'Complete walkthrough of WAL checkpoint intervals, mmap_size settings, and busy_timeout tuning.',
                  is_self: true,
                  created_utc: 1710000000,
                  subreddit: 'systems',
                },
              },
            ],
          },
        },
        {
          data: {
            children: [
              {
                data: {
                  id: 'c1',
                  author: 'bob',
                  body: topCommentBody,
                  score: 42,
                  created_utc: 1710000100,
                },
              },
            ],
          },
        },
      ]),
    }));

    let cursorNow = now;
    await ingestFeed({ feedId: 'reddit-comments-feed' });
    await runDueJobs({ now: (cursorNow += 20_000), maxJobs: 10 });
    expect(llmCalls).toHaveLength(1);
    expect(systemOneCalls).toHaveLength(1);

    // Subsequent polls with changing top comments over selftext body -> still 1.0x
    for (const nextComment of [
      'Second poll new top comment with 120 upvotes',
      'Third poll another top comment with 450 upvotes',
    ]) {
      topCommentBody = nextComment;
      await ingestFeed({ feedId: 'reddit-comments-feed' });
      await runDueJobs({ now: (cursorNow += 20_000), maxJobs: 10 });
    }
    expect(llmCalls).toHaveLength(1);
    expect(systemOneCalls).toHaveLength(1);
    expect(
      db
        .prepare('SELECT summary FROM articles WHERE feed_id = ?')
        .pluck()
        .get('reddit-comments-feed'),
    ).toContain('Third poll another top comment');

    // Mark read and poll with edited selftext -> still 1.0x
    db.prepare('UPDATE articles SET read = 1 WHERE feed_id = ?').run(
      'reddit-comments-feed',
    );
    topCommentBody = 'Fourth poll after reading';
    await ingestFeed({ feedId: 'reddit-comments-feed' });
    await runDueJobs({ now: cursorNow + 20_000, maxJobs: 10 });
    expect(llmCalls).toHaveLength(1);
    expect(systemOneCalls).toHaveLength(1);
  });

  it('triggers zero extra LLM calls on automatic and manual crawls with unchanged 1,600-char prefixes, zero extra jobs on case/HTML/tail edits, and refreshes unread substantive updates', async () => {
    const { ingestFeed } = await import('./ingester');
    const { crawlAndSaveArticleFullText } = await import('./article-crawl');
    const { runDueJobs } = await import('./job-queue');
    const { POST: manualContentPost } =
      await import('../../../routes/api/articles/[id]/content/+server');
    const db = testDb.db;
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, source_type, enabled, fetch_full_text, created_at, updated_at) VALUES (?, ?, ?, 1, 0, ?, ?)',
    ).run('blog-feed', 'https://blog.example/feed.xml', 'rss', now, now);

    const sharedLead2300 =
      'Modern distributed storage engines rely on deterministic simulation testing to uncover subtle consensus bugs under network partitions. '.repeat(
        18,
      );
    expect(sharedLead2300.length).toBeGreaterThan(2200);

    let itemTitle = 'Deterministic Simulation Testing in Storage Engines';
    let itemBody = `<p>${sharedLead2300}</p>`;
    let stubTitle = 'Breaking: Compiler Release Stub';
    let stubBody = '<p>Short initial stub notice.</p>';

    feedResponses.set('https://blog.example/feed.xml', () => ({
      contentType: 'application/rss+xml',
      body: `<?xml version="1.0" encoding="utf-8"?>
        <rss version="2.0">
          <channel>
            <title>Engineering Blog</title>
            <item>
              <guid>post-long-lead</guid>
              <title>${itemTitle}</title>
              <link>https://blog.example/simulation-testing</link>
              <description><![CDATA[${itemBody}]]></description>
            </item>
            <item>
              <guid>post-unread-stub</guid>
              <title>${stubTitle}</title>
              <link>https://blog.example/compiler-release</link>
              <description><![CDATA[${stubBody}]]></description>
            </item>
          </channel>
        </rss>`,
    }));

    feedResponses.set('https://blog.example/simulation-testing', () => ({
      contentType: 'text/html; charset=utf-8',
      body: `<!doctype html><html><head><title>${itemTitle}</title></head>
        <body><article><h1>${itemTitle}</h1>
        <p>${sharedLead2300}</p>
        <p>${'Full publisher appendix with 2,000 more characters of implementation benchmarks and Jepsen fault schedules. '.repeat(18)}</p>
        </article></body></html>`,
    }));

    let cursorNow = now;
    await ingestFeed({ feedId: 'blog-feed' });
    await runDueJobs({ now: (cursorNow += 20_000), maxJobs: 10 });
    expect(llmCalls).toHaveLength(2);
    expect(systemOneCalls).toHaveLength(2);

    const longLeadId = db
      .prepare("SELECT id FROM articles WHERE guid = 'post-long-lead'")
      .pluck()
      .get() as string;

    // Manual extraction on >=2,200-char lead excerpt with unchanged 1,600 & 2,200 prefixes -> 0 extra LLM or SystemOne calls
    const manualRes = await manualContentPost({
      locals: { sessionId: 'sess-e2e' },
      params: { id: longLeadId },
    } as Parameters<typeof manualContentPost>[0]);
    expect(manualRes.status).toBe(200);
    await runDueJobs({ now: (cursorNow += 20_000), maxJobs: 10 });
    expect(llmCalls).toHaveLength(2);
    expect(systemOneCalls).toHaveLength(2);

    // Enable fetch_full_text and run automatic crawl with even longer publisher page sharing the same 2,300-char lead -> 0 extra calls
    db.prepare('UPDATE feeds SET fetch_full_text = 1 WHERE id = ?').run(
      'blog-feed',
    );
    feedResponses.set('https://blog.example/simulation-testing', () => ({
      contentType: 'text/html; charset=utf-8',
      body: `<!doctype html><html><head><title>${itemTitle}</title></head>
        <body><article><h1>${itemTitle}</h1>
        <p>${sharedLead2300}</p>
        <p>${'Expanded publisher appendix with 4,000 characters of follow-up benchmarks and production postmortem notes. '.repeat(35)}</p>
        </article></body></html>`,
    }));
    const autoOutcome = await crawlAndSaveArticleFullText(longLeadId, {
      now: (cursorNow += 20_000),
    });
    expect(autoOutcome.upgraded).toBe(true);
    await runDueJobs({ now: (cursorNow += 20_000), maxJobs: 10 });
    expect(llmCalls).toHaveLength(2);
    expect(systemOneCalls).toHaveLength(2);

    // Poll with title-case edit + HTML wrapper edit + tail edit past caps on post-long-lead -> 0 extra calls
    itemTitle = 'deterministic simulation testing in storage engines';
    itemBody = `<div class="entry-wrap"><section>${sharedLead2300}</section><footer>Updated RSS footer past prompt and ranking caps.</footer></div>`;
    await ingestFeed({ feedId: 'blog-feed' });
    await runDueJobs({ now: (cursorNow += 20_000), maxJobs: 10 });
    expect(llmCalls).toHaveLength(2);
    expect(systemOneCalls).toHaveLength(2);

    // Substantive headline + body update on unread post-unread-stub -> triggers 1 fresh LLM + 1 fresh SystemOne call
    stubTitle = 'Compiler 5.0 Released With Incremental Cranelift Backend';
    stubBody =
      '<p>Full release announcement detailing 40% faster debug builds, new SIMD intrinsics, and migration steps for workspace builds.</p>';
    await ingestFeed({ feedId: 'blog-feed' });
    await runDueJobs({ now: cursorNow + 20_000, maxJobs: 10 });
    expect(llmCalls).toHaveLength(3);
    expect(systemOneCalls).toHaveLength(3);
  });

  it('skips ordinary read archives, refreshes saved bookmarks, and enriches interactive hide_on_open opens while preserving last-good metadata until replacement succeeds', async () => {
    const { ingestFeed } = await import('./ingester');
    const { crawlAndSaveArticleFullText } = await import('./article-crawl');
    const { enqueueAiBackfill, runDueJobs } = await import('./job-queue');
    const { reconcileResumedFeeds } = await import('./resume');
    const { load: readerLoad } =
      await import('../../../routes/articles/[id]/+page.server');
    const db = testDb.db;
    const now = Date.now();

    db.prepare(
      `INSERT INTO app_settings (key, value, updated_at)
       VALUES ('hide_on_open', 'true', ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    ).run(now);

    db.prepare(
      'INSERT INTO feeds (id, url, source_type, enabled, fetch_full_text, open_mode, created_at, updated_at) VALUES (?, ?, ?, 1, 0, ?, ?, ?)',
    ).run(
      'mixed-feed',
      'https://mixed.example/feed.xml',
      'rss',
      'app',
      now,
      now,
    );

    let archiveBody = '<p>Initial ordinary archive summary text.</p>';
    let savedBody = '<p>Initial saved bookmark summary text.</p>';
    const hideOpenStub = '<p>Short teaser before opening in reader.</p>';

    feedResponses.set('https://mixed.example/feed.xml', () => ({
      contentType: 'application/rss+xml',
      body: `<?xml version="1.0" encoding="utf-8"?>
        <rss version="2.0">
          <channel>
            <title>Mixed Feed</title>
            <item>
              <guid>item-read-archive</guid>
              <title>Ordinary Read Archive Item</title>
              <link>https://mixed.example/read-archive</link>
              <description><![CDATA[${archiveBody}]]></description>
            </item>
            <item>
              <guid>item-saved-bookmark</guid>
              <title>Saved Bookmark Item</title>
              <link>https://mixed.example/saved-bookmark</link>
              <description><![CDATA[${savedBody}]]></description>
            </item>
            <item>
              <guid>item-hide-on-open</guid>
              <title>Interactive Hide On Open Item</title>
              <link>https://mixed.example/hide-on-open</link>
              <description><![CDATA[${hideOpenStub}]]></description>
            </item>
          </channel>
        </rss>`,
    }));

    feedResponses.set('https://mixed.example/read-archive', () => ({
      contentType: 'text/html; charset=utf-8',
      body: `<!doctype html><html><body><article><h1>Ordinary Read Archive Item</h1>
        <p>${'Expanded publisher body for ordinary read archive item that should not re-trigger background AI. '.repeat(12)}</p>
        </article></body></html>`,
    }));
    feedResponses.set('https://mixed.example/hide-on-open', () => ({
      contentType: 'text/html; charset=utf-8',
      body: `<!doctype html><html><body><article><h1>Interactive Hide On Open Item</h1>
        <p>${'Complete full-text publisher investigation loaded interactively on reader open with hide_on_open enabled. '.repeat(12)}</p>
        </article></body></html>`,
    }));

    let cursorNow = now;
    await ingestFeed({ feedId: 'mixed-feed' });
    await runDueJobs({ now: (cursorNow += 20_000), maxJobs: 20 });
    expect(llmCalls).toHaveLength(3);
    expect(systemOneCalls).toHaveLength(3);

    const archiveId = db
      .prepare("SELECT id FROM articles WHERE guid = 'item-read-archive'")
      .pluck()
      .get() as string;
    const savedId = db
      .prepare("SELECT id FROM articles WHERE guid = 'item-saved-bookmark'")
      .pluck()
      .get() as string;
    const hideOpenId = db
      .prepare("SELECT id FROM articles WHERE guid = 'item-hide-on-open'")
      .pluck()
      .get() as string;

    // Mark archiveId as ordinary read archive (read = 1, saved = 0), and savedId as read + saved bookmark (read = 1, saved = 1)
    db.prepare('UPDATE articles SET read = 1, saved = 0 WHERE id = ?').run(
      archiveId,
    );
    db.prepare('UPDATE articles SET read = 1, saved = 1 WHERE id = ?').run(
      savedId,
    );

    // Substantive feed update on BOTH items: ordinary read archive is skipped, saved bookmark preserves last-good summary until worker replaces it
    archiveBody =
      '<p>Substantively rewritten ordinary archive body that must not re-run AI in background polls.</p>';
    savedBody =
      '<p>Substantively expanded saved bookmark edition with new benchmark results and production analysis.</p>';
    await ingestFeed({ feedId: 'mixed-feed' });

    expect(
      db
        .prepare(
          'SELECT analysis_status, summary, processed_at FROM article_ai_metadata WHERE article_id = ?',
        )
        .get(savedId),
    ).toEqual({
      analysis_status: 'ready',
      summary: 'AI summary: Saved Bookmark Item',
      processed_at: null,
    });

    // Non-interactive crawl, backfill (even with stranded pending metadata on an ordinary read archive), and resume reconciliation skip ordinary read archives
    db.prepare(
      `INSERT INTO articles (id, feed_id, guid, url, title, summary, content, read, saved, hidden, jev_score, fetched_at, created_at, updated_at)
       VALUES ('art-ordinary-pending', 'mixed-feed', 'item-ordinary-pending', 'https://mixed.example/ordinary-pending', 'Ordinary Pending Read Archive', 'Summary text.', '<p>Ordinary read archive body text.</p>', 1, 0, 0, 0.75, ?, ?, ?)`,
    ).run(cursorNow, cursorNow, cursorNow);
    db.prepare(
      `INSERT INTO article_ai_metadata (id, article_id, analysis_status, created_at)
       VALUES ('meta-ordinary-pending', 'art-ordinary-pending', 'pending', ?)`,
    ).run(cursorNow);

    await crawlAndSaveArticleFullText(archiveId, {
      now: (cursorNow += 5_000),
    });
    enqueueAiBackfill({ now: (cursorNow += 5_000) });
    reconcileResumedFeeds(['mixed-feed'], { now: (cursorNow += 5_000) });

    await runDueJobs({ now: (cursorNow += 20_000), maxJobs: 20 });
    // Only savedId ran 1 fresh LLM call; 0 SystemOne calls since savedId is read = 1
    expect(llmCalls).toHaveLength(4);
    expect(systemOneCalls).toHaveLength(3);

    // Unanalyzed full-RSS-body item opened in reader while fetch_full_text = 0 and hide_on_open = 'true' still queues initial interactive AI enrichment
    db.prepare(
      `INSERT INTO articles (id, feed_id, guid, url, title, summary, content, fetched_at, created_at, updated_at)
       VALUES ('art-hoo-fullrss', 'mixed-feed', 'item-hoo-fullrss', 'https://mixed.example/hoo-fullrss', 'Full RSS Hide On Open Item', 'Short summary.', '<article><p>Complete full RSS body text already stored without needing publisher crawl.</p></article>', ?, ?, ?)`,
    ).run(cursorNow, cursorNow, cursorNow);
    const fullRssHideOpenPage = (await readerLoad({
      params: { id: 'art-hoo-fullrss' },
      locals: { sessionId: 'sess-reader' },
      url: new URL('http://localhost/articles/art-hoo-fullrss'),
    } as Parameters<typeof readerLoad>[0])) as {
      article: { read: number; hidden: number };
    };
    expect(fullRssHideOpenPage.article).toMatchObject({ read: 1, hidden: 1 });
    await runDueJobs({ now: (cursorNow += 20_000), maxJobs: 20 });
    expect(llmCalls).toHaveLength(5);
    expect(systemOneCalls).toHaveLength(3);
    expect(
      db
        .prepare(
          "SELECT analysis_status, summary FROM article_ai_metadata WHERE article_id = 'art-hoo-fullrss'",
        )
        .get(),
    ).toEqual({
      analysis_status: 'ready',
      summary: 'AI summary: Full RSS Hide On Open Item',
    });

    // Enable fetch_full_text and open hideOpenId (already analyzed) + unanalyzedHideOpenId in the reader with hide_on_open = 'true'
    db.prepare('UPDATE feeds SET fetch_full_text = 1 WHERE id = ?').run(
      'mixed-feed',
    );

    await expect(
      readerLoad({
        params: { id: hideOpenId },
        locals: {},
        url: new URL(`http://localhost/articles/${hideOpenId}`),
      } as Parameters<typeof readerLoad>[0]),
    ).rejects.toMatchObject({ status: 401 });

    const readyHideOpenPage = (await readerLoad({
      params: { id: hideOpenId },
      locals: { sessionId: 'sess-reader' },
      url: new URL(`http://localhost/articles/${hideOpenId}`),
    } as Parameters<typeof readerLoad>[0])) as {
      article: {
        read: number;
        hidden: number;
        ai_summary: string | null;
        combined_score: number | null;
      };
    };

    // 1. Already-ready hide_on_open article (#219/#221) preserves ready AI metadata and combined_score with 0 extra LLM/SystemOne calls
    expect(readyHideOpenPage.article.read).toBe(1);
    expect(readyHideOpenPage.article.hidden).toBe(1);
    expect(readyHideOpenPage.article.ai_summary).toBe(
      'AI summary: Interactive Hide On Open Item',
    );
    expect(readyHideOpenPage.article.combined_score).not.toBeNull();
    expect(
      db
        .prepare(
          'SELECT analysis_status, processed_at IS NOT NULL as hasProcessedAt FROM article_ai_metadata WHERE article_id = ?',
        )
        .get(hideOpenId),
    ).toEqual({
      analysis_status: 'ready',
      hasProcessedAt: 1,
    });
    await runDueJobs({ now: (cursorNow += 20_000), maxJobs: 20 });
    enqueueAiBackfill({ now: (cursorNow += 5_000) });
    await runDueJobs({ now: (cursorNow += 20_000), maxJobs: 20 });
    expect(
      db
        .prepare(
          'SELECT analysis_status, processed_at IS NOT NULL as hasProcessedAt FROM article_ai_metadata WHERE article_id = ?',
        )
        .get(hideOpenId),
    ).toEqual({
      analysis_status: 'ready',
      hasProcessedAt: 1,
    });
    expect(llmCalls).toHaveLength(5);
    expect(systemOneCalls).toHaveLength(3);

    // 2. Unanalyzed hide_on_open teaser opened in reader runs initial full-text AI enrichment with 0 SystemOne calls
    db.prepare(
      `INSERT INTO articles (id, feed_id, guid, url, title, summary, content, fetched_at, created_at, updated_at)
       VALUES ('art-hoo-unanalyzed', 'mixed-feed', 'item-hoo-unanalyzed', 'https://mixed.example/hide-on-open', 'Unanalyzed Hide On Open Item', 'Short teaser.', '<p>Short teaser.</p>', ?, ?, ?)`,
    ).run(cursorNow, cursorNow, cursorNow);

    const unanalyzedPage = (await readerLoad({
      params: { id: 'art-hoo-unanalyzed' },
      locals: { sessionId: 'sess-reader' },
      url: new URL('http://localhost/articles/art-hoo-unanalyzed'),
    } as Parameters<typeof readerLoad>[0])) as {
      article: { read: number; hidden: number; ai_summary: string | null };
    };
    expect(unanalyzedPage.article.read).toBe(1);
    expect(unanalyzedPage.article.hidden).toBe(1);
    expect(unanalyzedPage.article.ai_summary).toBeNull();

    await runDueJobs({ now: (cursorNow += 20_000), maxJobs: 20 });
    expect(llmCalls).toHaveLength(6);
    expect(systemOneCalls).toHaveLength(3);
    expect(llmCalls[5]?.prompt).toContain(
      'Complete full-text publisher investigation loaded interactively on reader open',
    );
    expect(
      db
        .prepare(
          'SELECT analysis_status, processed_at IS NOT NULL as hasProcessedAt FROM article_ai_metadata WHERE article_id = ?',
        )
        .get('art-hoo-unanalyzed'),
    ).toEqual({
      analysis_status: 'ready',
      hasProcessedAt: 1,
    });

    // 3. Visible reader open (hide_on_open = 'false') on an already-read, already-ready teaser preserves last-good summary and jev_score with 0 SystemOne calls until replacement succeeds
    db.prepare(
      "UPDATE app_settings SET value = 'false', updated_at = ? WHERE key = 'hide_on_open'",
    ).run(cursorNow);
    db.prepare(
      `INSERT INTO articles (id, feed_id, guid, url, title, summary, content, read, read_at, jev_score, fetched_at, created_at, updated_at)
       VALUES ('art-visible-reader', 'mixed-feed', 'item-visible-reader', 'https://mixed.example/hide-on-open', 'Visible Reader Upgrade Item', 'Short teaser.', '<p>Short teaser.</p>', 1, ?, 0.85, ?, ?, ?)`,
    ).run(cursorNow, cursorNow, cursorNow, cursorNow);
    db.prepare(
      `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp)
       VALUES ('open-visible-reader', 'art-visible-reader', 'open', ?)`,
    ).run(cursorNow);
    db.prepare(
      `INSERT INTO article_ai_metadata (id, article_id, summary, analysis_status, processed_at, created_at)
       VALUES ('meta-visible-reader', 'art-visible-reader', 'Last-good teaser summary', 'ready', ?, ?)`,
    ).run(cursorNow, cursorNow);

    const visibleReaderPage = (await readerLoad({
      params: { id: 'art-visible-reader' },
      locals: { sessionId: 'sess-reader' },
      url: new URL('http://localhost/articles/art-visible-reader'),
    } as Parameters<typeof readerLoad>[0])) as {
      crawlStatus: string | null;
      article: {
        read: number;
        hidden: number;
        ai_summary: string | null;
        jev_score: number | null;
      };
    };
    expect(visibleReaderPage.crawlStatus).toBe('pending');
    expect(visibleReaderPage.article.read).toBe(1);
    expect(visibleReaderPage.article.hidden).toBe(0);
    expect(visibleReaderPage.article.jev_score).toBe(0.85);
    expect(visibleReaderPage.article.ai_summary).toBe(
      'Last-good teaser summary',
    );
    expect(
      db
        .prepare(
          'SELECT analysis_status, summary, processed_at IS NOT NULL as hasProcessedAt FROM article_ai_metadata WHERE article_id = ?',
        )
        .get('art-visible-reader'),
    ).toEqual({
      analysis_status: 'ready',
      summary: 'Last-good teaser summary',
      hasProcessedAt: 1,
    });

    db.prepare(
      `INSERT OR REPLACE INTO app_settings (key, value, updated_at)
       VALUES ('provider_cooldown_ai_process', ?, ?)`,
    ).run(String(cursorNow + 15_000), cursorNow);
    await runDueJobs({ now: cursorNow + 10_000, maxJobs: 20 });
    expect(
      db
        .prepare(
          'SELECT analysis_status, summary, processed_at FROM article_ai_metadata WHERE article_id = ?',
        )
        .get('art-visible-reader'),
    ).toEqual({
      analysis_status: 'ready',
      summary: 'Last-good teaser summary',
      processed_at: null,
    });

    await runDueJobs({ now: cursorNow + 20_000, maxJobs: 20 });
    expect(llmCalls).toHaveLength(7);
    expect(systemOneCalls).toHaveLength(3);
    expect(
      db
        .prepare('SELECT jev_score FROM articles WHERE id = ?')
        .get('art-visible-reader'),
    ).toEqual({ jev_score: 0.85 });
    expect(
      db
        .prepare(
          'SELECT analysis_status, summary, processed_at IS NOT NULL as hasProcessedAt FROM article_ai_metadata WHERE article_id = ?',
        )
        .get('art-visible-reader'),
    ).toEqual({
      analysis_status: 'ready',
      summary: 'AI summary: Visible Reader Upgrade Item',
      hasProcessedAt: 1,
    });
  });
});
