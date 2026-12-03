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

describe('consolidated reader upgrade, AI eligibility, score preservation, and body provenance lifecycle', () => {
  let testDb: TestDbHandle;
  const originalJevKey = process.env.JEV_API_KEY;
  const originalAppSecret = process.env.APP_SECRET;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-reader-lifecycle-');
  });

  beforeEach(() => {
    vi.restoreAllMocks();
    process.env.JEV_API_KEY = 'test-jev-key';
    process.env.APP_SECRET = 'ci-only-test-key-not-for-production';
    testDb.reset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(() => {
    testDb.cleanup();
    if (originalJevKey === undefined) delete process.env.JEV_API_KEY;
    else process.env.JEV_API_KEY = originalJevKey;
    if (originalAppSecret === undefined) delete process.env.APP_SECRET;
    else process.env.APP_SECRET = originalAppSecret;
  });

  async function enableAi(db: typeof testDb.db, now: number) {
    const { encrypt } = await import('#lib/server/ai/crypto.ts');
    const { encrypted, nonce } = encrypt(
      JSON.stringify({ apiKey: 'sk-test-key' }),
    );
    db.prepare(
      `INSERT INTO app_settings (key, value, updated_at)
       VALUES ('ai_enabled', 'true', ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    ).run(now);
    db.prepare(
      `INSERT INTO provider_configs (id, provider_id, model_id, api_key_encrypted, api_key_nonce, enabled, created_at, updated_at)
       VALUES ('cfg-lc-ai', 'openai', 'gpt-4o-mini', ?, ?, 1, ?, ?)
       ON CONFLICT(id) DO UPDATE SET api_key_encrypted = excluded.api_key_encrypted, api_key_nonce = excluded.api_key_nonce, enabled = 1, updated_at = excluded.updated_at`,
    ).run(encrypted, nonce, now, now);
  }

  function setHideOnOpen(db: typeof testDb.db, enabled: boolean, now: number) {
    db.prepare(
      `INSERT INTO app_settings (key, value, updated_at)
       VALUES ('hide_on_open', ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    ).run(enabled ? 'true' : 'false', now);
  }

  it('resolves inbox neighbors before open, then runs app_open upgrade preserving hide_on_open ready AI metadata, preference learning, and cached scores', async () => {
    const archiveMod = await import('#lib/server/archive.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const { recordInteraction } = await import('#lib/server/interactions.ts');
    const { load } = await import('./+page.server');
    const db = getDb();
    const now = Date.now();

    await enableAi(db, now);
    setHideOnOpen(db, true, now);

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, fetch_full_text, created_at, updated_at)
       VALUES ('feed-lc-1', 'https://example.com/rss', 'Compiler Weekly', 1, 1, ?, ?)`,
    ).run(now, now);

    const insertArticle = db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, heuristic_score, jev_score, combined_score, published_at, fetched_at, created_at, updated_at)
       VALUES (?, 'feed-lc-1', ?, ?, ?, ?, 55, 0.84, 82, ?, ?, ?, ?)`,
    );
    insertArticle.run(
      'art-prev',
      'https://example.com/prev',
      'Previous Unread Story',
      'Prev summary',
      '<p>Prev summary</p>',
      now - 1000,
      now - 1000,
      now,
      now,
    );
    insertArticle.run(
      'art-current',
      'https://example.com/current',
      'Current Compiler Story',
      'Short teaser summary',
      '<p>Short teaser summary</p>',
      now - 2000,
      now - 2000,
      now,
      now,
    );
    insertArticle.run(
      'art-next',
      'https://example.com/next',
      'Next Unread Story',
      'Next summary',
      '<p>Next summary</p>',
      now - 3000,
      now - 3000,
      now,
      now,
    );

    db.prepare(
      `INSERT INTO article_ai_metadata (id, article_id, summary, topics, entities, ai_relevance_score, analysis_status, processed_at, created_at)
       VALUES ('meta-current', 'art-current', 'Ready AI summary of compiler story', '["wasm-gc"]', '["WebAssembly"]', 0.92, 'ready', ?, ?)`,
    ).run(now, now);

    vi.spyOn(archiveMod, 'fetchPublisherArticle').mockResolvedValueOnce({
      title: 'Current Compiler Story',
      content:
        '<p>Complete extracted publisher body detailing WebAssembly garbage collection optimizations and benchmarks across runtimes.</p>',
      imageUrl: 'https://example.com/wasm.png',
    });

    const loaded = (await load({
      params: { id: 'art-current' },
      locals: { sessionId: 'sess-1' },
      url: new URL(
        'http://localhost/articles/art-current?mode=app&from=%2Finbox',
      ),
    } as never)) as {
      article: Record<string, unknown>;
      neighbors: { previous: string | null; next: string | null };
      returnPath: string;
    };

    expect(loaded.returnPath).toBe('/inbox');
    expect(loaded.neighbors).toEqual({
      previous: 'art-prev',
      next: 'art-next',
    });
    expect(loaded.article.read).toBe(1);
    expect(loaded.article.hidden).toBe(1);
    expect(loaded.article.explicitly_hidden).toBe(false);
    expect(loaded.article.content).toContain(
      'Complete extracted publisher body detailing WebAssembly',
    );
    expect(loaded.article.ai_summary).toBe(
      'Ready AI summary of compiler story',
    );
    expect(loaded.article.jev_score).toBe(0.84);

    // Ready AI metadata and cached jev_score remain intact in SQLite, with no
    // dead ranking_refresh_queue or duplicate ai_process work queued.
    expect(
      db
        .prepare(
          'SELECT analysis_status, summary FROM article_ai_metadata WHERE article_id = ?',
        )
        .get('art-current'),
    ).toEqual({
      analysis_status: 'ready',
      summary: 'Ready AI summary of compiler story',
    });
    expect(
      db
        .prepare(
          'SELECT article_id FROM ranking_refresh_queue WHERE article_id = ?',
        )
        .get('art-current'),
    ).toBeUndefined();
    expect(
      db
        .prepare(
          "SELECT COUNT(*) AS c FROM jobs WHERE type = 'ai_process' AND json_extract(payload, '$.articleId') = 'art-current'",
        )
        .get(),
    ).toEqual({ c: 0 });

    // Subsequent reader feedback (save / thumbs_up) still learns from the preserved AI topics & entities.
    recordInteraction('art-current', 'thumbs_up');
    const learnedLabels = (
      db.prepare('SELECT label FROM user_preference_memory').all() as Array<{
        label: string;
      }>
    ).map((r) => r.label);
    expect(learnedLabels).toContain('topic:wasm_gc');
    expect(learnedLabels).toContain('entity:webassembly');
  });

  it('completes one initial AI enrichment pass for an unanalyzed hide_on_open article upgraded on open without wiping jev_score', async () => {
    const archiveMod = await import('#lib/server/archive.ts');
    const runtimeMod = await import('#lib/server/ai/runtime.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const { runDueJobs } = await import('#lib/server/feed/job-queue.ts');
    const { load } = await import('./+page.server');
    const db = getDb();
    const now = Date.now();

    await enableAi(db, now);
    setHideOnOpen(db, true, now);

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, fetch_full_text, created_at, updated_at)
       VALUES ('feed-lc-2', 'https://example.com/rss2', 'Systems Feed', 1, 1, ?, ?)`,
    ).run(now, now);
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, heuristic_score, jev_score, combined_score, fetched_at, created_at, updated_at)
       VALUES ('art-unanalyzed-open', 'feed-lc-2', 'https://example.com/unanalyzed', 'Kernel Scheduler Post', 'Short stub', '<p>Short stub</p>', 50, 0.79, 76, ?, ?, ?)`,
    ).run(now, now, now);

    vi.spyOn(archiveMod, 'fetchPublisherArticle').mockResolvedValueOnce({
      title: 'Kernel Scheduler Post',
      content:
        '<p>Full extracted technical deep dive on EEVDF scheduling latency guarantees and cgroup fairness.</p>',
      imageUrl: undefined,
    });
    vi.spyOn(runtimeMod, 'getConfiguredAiClient').mockResolvedValue({
      analyzeArticle: vi.fn().mockResolvedValue({
        summary: 'Initial full-text AI summary after hide_on_open upgrade.',
        topics: ['linux-kernel', 'scheduling'],
        entities: ['EEVDF'],
        contentType: 'deep_dive',
        relevanceScore: 0.88,
        noveltyScore: 0.8,
        qualityScore: 0.9,
        likelyUserInterest: 'high',
        signals: ['benchmarks'],
        explanation: 'Detailed kernel scheduler analysis.',
      }),
    } as never);

    await load({
      params: { id: 'art-unanalyzed-open' },
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/articles/art-unanalyzed-open?mode=app'),
    } as never);

    expect(
      db
        .prepare(
          "SELECT status FROM jobs WHERE type = 'ai_process' AND json_extract(payload, '$.articleId') = 'art-unanalyzed-open'",
        )
        .get(),
    ).toEqual({ status: 'queued' });

    await runDueJobs({ maxJobs: 4 });

    expect(
      db
        .prepare(
          'SELECT analysis_status, summary FROM article_ai_metadata WHERE article_id = ?',
        )
        .get('art-unanalyzed-open'),
    ).toEqual({
      analysis_status: 'ready',
      summary: 'Initial full-text AI summary after hide_on_open upgrade.',
    });
    expect(
      db
        .prepare('SELECT hidden, jev_score FROM articles WHERE id = ?')
        .get('art-unanalyzed-open'),
    ).toEqual({ hidden: 1, jev_score: 0.79 });
  });

  it('hides stale AI summary on visible app/archive upgrades without bumping global feedback revision beyond open, and exempts read=1 articles from auto-hide', async () => {
    const archiveMod = await import('#lib/server/archive.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const { applyPreferenceModelToArticle } =
      await import('#lib/server/preferences.ts');
    const { flushRankingRefreshQueue, getRankingFeedbackRevision } =
      await import('#lib/server/ranking-freshness.ts');
    const { load } = await import('./+page.server');
    const db = getDb();
    const now = Date.now();

    await enableAi(db, now);
    setHideOnOpen(db, false, now);

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, fetch_full_text, created_at, updated_at)
       VALUES ('feed-lc-vis', 'https://example.com/vis-rss', 'Visible Feed', 1, 1, ?, ?)`,
    ).run(now, now);
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, heuristic_score, jev_score, combined_score, fetched_at, created_at, updated_at)
       VALUES ('art-vis-app', 'feed-lc-vis', 'https://example.com/vis-app', 'Visible App Upgrade', 'Teaser only', '<p>Teaser only</p>', 52, 0.75, 74, ?, ?, ?)`,
    ).run(now, now, now);
    db.prepare(
      `INSERT INTO article_ai_metadata (id, article_id, summary, topics, ai_relevance_score, analysis_status, processed_at, created_at)
       VALUES ('meta-vis-app', 'art-vis-app', 'Stale teaser AI summary', '["noisy-topic"]', 0.4, 'ready', ?, ?)`,
    ).run(now, now);

    // Seed strong negative preference + auto-hide model so an unread article would be auto-hidden
    db.prepare(
      `INSERT INTO app_settings (key, value, updated_at)
       VALUES ('auto_hide_low_relevance', 'true', ?)
       ON CONFLICT(key) DO UPDATE SET value = 'true', updated_at = excluded.updated_at`,
    ).run(now);
    db.prepare(
      `INSERT INTO user_preference_memory (id, label, type, polarity, strength, evidence_count, last_reinforced, explanation, created_at)
       VALUES ('neg-1', 'topic:noisy_topic', 'topic', 'negative', 1.0, 12, ?, '', ?)`,
    ).run(now, now);

    vi.spyOn(archiveMod, 'fetchPublisherArticle').mockResolvedValueOnce({
      title: 'Visible App Upgrade',
      content:
        '<p><script>alert(1)</script>Expanded full article text on visible reader open when hide_on_open is disabled.</p>',
      imageUrl: undefined,
    });

    const revBefore = getRankingFeedbackRevision();
    const loaded = (await load({
      params: { id: 'art-vis-app' },
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/articles/art-vis-app?mode=app'),
    } as never)) as { article: Record<string, unknown> };

    // `open` advances revision once for implicit profile mutation, while the
    // content upgrade itself does NOT advance global feedback revision again.
    expect(getRankingFeedbackRevision()).toBe(revBefore + 1);
    expect(loaded.article.hidden).toBe(0);
    expect(loaded.article.read).toBe(1);
    expect(loaded.article.ai_summary).toBeNull();
    expect(loaded.article.content).not.toContain('<script>');

    // Even if preference model runs against a read=1 article, it is exempt from auto-hide.
    applyPreferenceModelToArticle('art-vis-app');
    expect(
      db.prepare('SELECT hidden FROM articles WHERE id = ?').get('art-vis-app'),
    ).toEqual({ hidden: 0 });

    // Ranking refresh stays held behind the queued ai_process job.
    db.prepare(
      'UPDATE ranking_refresh_queue SET not_before = ? WHERE article_id = ?',
    ).run(now - 1000, 'art-vis-app');
    expect(await flushRankingRefreshQueue(now)).toBe(0);
  });

  it('protects saved articles from automatic crawl overwrite and re-extracts when feed css_selector or use_proxy changes', async () => {
    const archiveMod = await import('#lib/server/archive.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const { enqueueArticleCrawl } =
      await import('#lib/server/feed/job-queue.ts');
    const { load } = await import('./+page.server');
    const { POST: contentPost } =
      await import('../../api/articles/[id]/content/+server');
    const db = getDb();
    const now = Date.now();

    setHideOnOpen(db, false, now);

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, fetch_full_text, css_selector, use_proxy, created_at, updated_at)
       VALUES ('feed-settings', 'https://example.com/settings-rss', 'Settings Feed', 1, 1, '', 0, ?, ?)`,
    ).run(now, now);

    // 1. Saved article with non-empty text skips enqueueArticleCrawl & app_open crawl,
    //    but explicit manual POST /api/articles/[id]/content still upgrades it.
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, saved, fetched_at, created_at, updated_at)
       VALUES ('art-saved-guard', 'feed-settings', 'https://example.com/saved', 'Saved Story', 'Saved summary', '<p>Saved summary</p>', 1, ?, ?, ?)`,
    ).run(now, now, now);

    expect(enqueueArticleCrawl('art-saved-guard')).toBeNull();

    const pubSpy = vi.spyOn(archiveMod, 'fetchPublisherArticle');
    await load({
      params: { id: 'art-saved-guard' },
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/articles/art-saved-guard?mode=app'),
    } as never);
    expect(pubSpy).not.toHaveBeenCalled();

    pubSpy.mockResolvedValueOnce({
      title: 'Saved Story',
      content:
        '<p>Explicitly requested manual full text for a saved bookmark.</p>',
      imageUrl: undefined,
    });
    const manualRes = await contentPost({
      locals: { sessionId: 'sess-1' },
      params: { id: 'art-saved-guard' },
    } as never);
    expect(manualRes.status).toBe(200);

    // 2. Settings-aware crawl tombstones: failed crawl blocks repeat app_open under
    //    identical settings, then re-runs once feed css_selector changes.
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, saved, fetched_at, created_at, updated_at)
       VALUES ('art-tombstone', 'feed-settings', 'https://example.com/tombstone', 'Tombstone Story', 'Teaser', '<p>Teaser</p>', 0, ?, ?, ?)`,
    ).run(now, now, now);

    pubSpy.mockReset();
    pubSpy.mockResolvedValueOnce(null);

    await load({
      params: { id: 'art-tombstone' },
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/articles/art-tombstone?mode=app'),
    } as never);
    expect(pubSpy).toHaveBeenCalledTimes(1);

    // Second open with unchanged feed settings does NOT re-crawl.
    pubSpy.mockClear();
    await load({
      params: { id: 'art-tombstone' },
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/articles/art-tombstone?mode=app'),
    } as never);
    expect(pubSpy).not.toHaveBeenCalled();

    // Updating feed css_selector invalidates the stale crawl tombstone and re-extracts!
    db.prepare('UPDATE feeds SET css_selector = ? WHERE id = ?').run(
      '.article-prose',
      'feed-settings',
    );
    pubSpy.mockResolvedValueOnce({
      title: 'Tombstone Story',
      content:
        '<p>Recovered full article prose after configuring a feed CSS selector.</p>',
      imageUrl: undefined,
    });

    const reloaded = (await load({
      params: { id: 'art-tombstone' },
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/articles/art-tombstone?mode=app'),
    } as never)) as { article: { content: string } };
    expect(pubSpy).toHaveBeenCalledWith(
      'https://example.com/tombstone',
      undefined,
      '.article-prose',
    );
    expect(reloaded.article.content).toContain(
      'Recovered full article prose after configuring a feed CSS selector.',
    );
  });

  it('settles pending AI metadata to skipped on hide/reject/pause/clear and recovers incomplete AI metadata on restore/unhide/save/undo', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { applyArticleState, undoArticleState } =
      await import('#lib/server/article-state.ts');
    const {
      cancelQueuedArticleWorkForFeeds,
      cancelQueuedWorkForClearedArticles,
    } = await import('#lib/server/feed/job-queue.ts');
    const db = getDb();
    const now = Date.now();

    await enableAi(db, now);

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, created_at, updated_at)
       VALUES ('feed-settle', 'https://example.com/settle-rss', 'Settle Feed', 1, ?, ?)`,
    ).run(now, now);

    for (const id of ['art-hide-recover', 'art-pause', 'art-clear']) {
      db.prepare(
        `INSERT INTO articles (id, feed_id, url, title, summary, content, fetched_at, created_at, updated_at)
         VALUES (?, 'feed-settle', ?, 'Pending AI Story', 'Substantial summary for AI enrichment', '<p>Substantial summary for AI enrichment</p>', ?, ?, ?)`,
      ).run(id, `https://example.com/${id}`, now, now, now);
      db.prepare(
        `INSERT INTO article_ai_metadata (id, article_id, analysis_status, created_at)
         VALUES (?, ?, 'pending', ?)`,
      ).run(`meta-${id}`, id, now);
      db.prepare(
        `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, created_at)
         VALUES (?, 'ai_process', 'queued', ?, 0, 3, ?)`,
      ).run(
        `job-${id}`,
        JSON.stringify({ articleId: id, feedId: 'feed-settle' }),
        now,
      );
    }

    // 1. Explicit hide settles pending -> skipped, and undo recovers -> pending + queued ai_process
    const hideOp = applyArticleState({
      articleIds: ['art-hide-recover'],
      action: 'hide',
      idempotencyKey: 'settle-hide-1',
    });
    expect(
      db
        .prepare(
          'SELECT analysis_status FROM article_ai_metadata WHERE article_id = ?',
        )
        .get('art-hide-recover'),
    ).toEqual({ analysis_status: 'skipped' });

    undoArticleState({ operationId: hideOp.operationId });
    expect(
      db
        .prepare(
          'SELECT analysis_status FROM article_ai_metadata WHERE article_id = ?',
        )
        .get('art-hide-recover'),
    ).toEqual({ analysis_status: 'pending' });
    expect(
      db
        .prepare(
          "SELECT status FROM jobs WHERE type = 'ai_process' AND status = 'queued' AND json_extract(payload, '$.articleId') = 'art-hide-recover'",
        )
        .get(),
    ).toEqual({ status: 'queued' });

    // 2. Reject settles pending -> skipped, and restore recovers -> pending + queued ai_process
    applyArticleState({
      articleIds: ['art-hide-recover'],
      action: 'reject',
      idempotencyKey: 'settle-reject-1',
    });
    expect(
      db
        .prepare(
          'SELECT analysis_status FROM article_ai_metadata WHERE article_id = ?',
        )
        .get('art-hide-recover'),
    ).toEqual({ analysis_status: 'skipped' });

    applyArticleState({
      articleIds: ['art-hide-recover'],
      action: 'restore',
      idempotencyKey: 'settle-restore-1',
    });
    expect(
      db
        .prepare(
          'SELECT analysis_status FROM article_ai_metadata WHERE article_id = ?',
        )
        .get('art-hide-recover'),
    ).toEqual({ analysis_status: 'pending' });

    // 3. Feed pause cancels queued AI work and settles pending -> skipped
    db.prepare('UPDATE feeds SET enabled = 0 WHERE id = ?').run('feed-settle');
    cancelQueuedArticleWorkForFeeds(['feed-settle']);
    expect(
      db
        .prepare(
          'SELECT analysis_status FROM article_ai_metadata WHERE article_id = ?',
        )
        .get('art-pause'),
    ).toEqual({ analysis_status: 'skipped' });

    // 4. Clearing older articles settles pending -> skipped
    db.prepare('UPDATE feeds SET enabled = 1 WHERE id = ?').run('feed-settle');
    db.prepare('UPDATE articles SET cleared_at = ? WHERE id = ?').run(
      now,
      'art-clear',
    );
    cancelQueuedWorkForClearedArticles('feed-settle');
    expect(
      db
        .prepare(
          'SELECT analysis_status FROM article_ai_metadata WHERE article_id = ?',
        )
        .get('art-clear'),
    ).toEqual({ analysis_status: 'skipped' });
  });
});
