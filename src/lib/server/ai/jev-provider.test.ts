import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import Database from 'better-sqlite3';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTestDb, type TestDbHandle } from '#lib/server/db/test-db.ts';

vi.mock('node:dns/promises', () => ({
  default: {
    lookup: vi.fn().mockResolvedValue([{ address: '8.8.8.8', family: 4 }]),
  },
}));

describe('selected ranking provider', () => {
  let testDb: TestDbHandle;
  let testSubqKeyPath = '';
  const originalEnv = {
    JEV_API_KEY: process.env.JEV_API_KEY,
    JEV_API_KEY_FILE: process.env.JEV_API_KEY_FILE,
    JEV_API_URL: process.env.JEV_API_URL,
    TYPESAFE_API_KEY: process.env.TYPESAFE_API_KEY,
    TYPESAFE_API_KEY_FILE: process.env.TYPESAFE_API_KEY_FILE,
    TYPESAFE_API_URL: process.env.TYPESAFE_API_URL,
    SUBQ_API_KEY: process.env.SUBQ_API_KEY,
    SUBQ_API_KEY_FILE: process.env.SUBQ_API_KEY_FILE,
  };

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-ranking-provider-');
    testSubqKeyPath = join(testDb.dir, 'subq-key');
  });

  beforeEach(() => {
    vi.restoreAllMocks();
    process.env.JEV_API_KEY = 'test-jev-key';
    process.env.TYPESAFE_API_KEY = '';
    process.env.JEV_API_KEY_FILE = '';
    process.env.TYPESAFE_API_KEY_FILE = '';
    process.env.JEV_API_URL = '';
    process.env.TYPESAFE_API_URL = '';
    process.env.SUBQ_API_KEY = 'test-subq-key';
    process.env.SUBQ_API_KEY_FILE = '';

    testDb.reset();
    const db = testDb.db;
    db.prepare(
      "DELETE FROM app_settings WHERE key IN ('ranking_provider_revision', 'ranking_feedback_revision', 'provider_cooldown_jev_process')",
    ).run();
    db.prepare(
      `INSERT INTO app_settings (key, value, updated_at)
       VALUES ('ranking_provider', 'jev', ?)
       ON CONFLICT(key) DO UPDATE SET value = 'jev', updated_at = excluded.updated_at`,
    ).run(Date.now());
    db.prepare(
      'INSERT INTO feeds (id, url, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'provider-feed',
      'https://example.com/provider.xml',
      'Provider feed',
      Date.now(),
      Date.now(),
    );
  });

  afterAll(() => {
    vi.restoreAllMocks();
    testDb.cleanup();
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  async function insertArticle(id: string, jevScore: number | null = null) {
    const { getDb } = await import('#lib/server/db/index.ts');
    const now = Date.now();
    getDb()
      .prepare(
        `INSERT INTO articles
           (id, feed_id, url, title, summary, content, jev_score,
            heuristic_score, combined_score, fetched_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 50, 77, ?, ?, ?)`,
      )
      .run(
        id,
        'provider-feed',
        `https://example.com/${id}`,
        'A reader relevant article',
        'A useful summary.',
        'A detailed article excerpt.',
        jevScore,
        now,
        now,
        now,
      );
  }

  it('defaults to Jev and reports provider availability without exposing keys', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { getRankingProviderSnapshot } =
      await import('#lib/server/ranking-provider.ts');
    const { isJevConfigured, isRankingProviderConfigured, isSubqConfigured } =
      await import('./jev');
    getDb()
      .prepare("DELETE FROM app_settings WHERE key = 'ranking_provider'")
      .run();

    expect(getRankingProviderSnapshot()).toEqual({
      provider: 'jev',
      revision: 0,
    });
    expect(isJevConfigured()).toBe(true);
    expect(isSubqConfigured()).toBe(true);
    expect(isRankingProviderConfigured()).toBe(true);

    process.env.JEV_API_KEY = '';
    process.env.SUBQ_API_KEY = '';
    expect(isRankingProviderConfigured('jev')).toBe(false);
    expect(isRankingProviderConfigured('subq')).toBe(false);
  });

  it('loads ranking keys, secret files, and endpoints from $app/env/private while honoring empty-string overrides', async () => {
    await insertArticle('dotenv-jev-score');
    const dotenvKeyFile = join(testDb.dir, 'dotenv-typesafe-key');
    writeFileSync(dotenvKeyFile, 'file-typesafe-key\n', { mode: 0o600 });

    delete process.env.TYPESAFE_API_KEY;
    delete process.env.JEV_API_KEY;
    delete process.env.SUBQ_API_KEY;
    delete process.env.TYPESAFE_API_KEY_FILE;
    delete process.env.JEV_API_KEY_FILE;
    delete process.env.SUBQ_API_KEY_FILE;
    delete process.env.TYPESAFE_API_URL;
    delete process.env.JEV_API_URL;

    vi.resetModules();
    vi.doMock('$app/env/private', () => ({
      TYPESAFE_API_KEY: '',
      TYPESAFE_API_KEY_FILE: dotenvKeyFile,
      TYPESAFE_API_URL: 'https://dotenv.typesafe.example/v1/systemone',
      JEV_API_KEY: '',
      JEV_API_KEY_FILE: '',
      JEV_API_URL: '',
      SUBQ_API_KEY: 'dotenv-subq-key',
      SUBQ_API_KEY_FILE: '',
      DATABASE_URL: process.env.DATABASE_URL,
    }));

    let closeResetDb: (() => void) | undefined;
    try {
      const { getDb, closeDb } = await import('#lib/server/db/index.ts');
      closeResetDb = closeDb;
      const {
        isJevConfigured,
        isRankingProviderConfigured,
        isSubqConfigured,
        processJevArticle,
      } = await import('./jev');

      expect(isJevConfigured()).toBe(true);
      expect(isSubqConfigured()).toBe(true);
      expect(isRankingProviderConfigured('jev')).toBe(true);

      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockImplementation(
          async () =>
            new Response(
              JSON.stringify({ answers: { would_open: { noul: 0.91 } } }),
              { status: 200 },
            ),
        );

      expect(await processJevArticle('dotenv-jev-score')).toEqual({
        model: 'jev-latest',
      });
      expect(
        getDb()
          .prepare('SELECT jev_score FROM articles WHERE id = ?')
          .get('dotenv-jev-score'),
      ).toEqual({ jev_score: 0.91 });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(fetchSpy.mock.calls[0][0]).toBe(
        'https://dotenv.typesafe.example/v1/systemone',
      );
      expect(fetchSpy.mock.calls[0][1]?.headers).toMatchObject({
        Authorization: 'Bearer file-typesafe-key',
      });

      // Runtime process.env endpoint override applies immediately without re-importing.
      process.env.TYPESAFE_API_URL =
        'https://runtime.typesafe.example/v1/systemone';
      await insertArticle('runtime-endpoint-score');
      expect(await processJevArticle('runtime-endpoint-score')).toEqual({
        model: 'jev-latest',
      });
      expect(
        getDb()
          .prepare('SELECT jev_score FROM articles WHERE id = ?')
          .get('runtime-endpoint-score'),
      ).toEqual({ jev_score: 0.91 });
      expect(fetchSpy.mock.calls[1][0]).toBe(
        'https://runtime.typesafe.example/v1/systemone',
      );

      // Empty-string overrides in process.env suppress $app/env/private fallbacks.
      process.env.TYPESAFE_API_KEY_FILE = '';
      process.env.SUBQ_API_KEY = '';
      expect(isJevConfigured()).toBe(false);
      expect(isSubqConfigured()).toBe(false);
    } finally {
      closeResetDb?.();
      vi.doUnmock('$app/env/private');
      vi.resetModules();
    }
  });

  it('checks a SubQ secret file without returning its contents', async () => {
    process.env.SUBQ_API_KEY = '';
    process.env.SUBQ_API_KEY_FILE = testSubqKeyPath;
    writeFileSync(testSubqKeyPath, 'file-subq-key\n', { mode: 0o600 });
    const { isSubqConfigured } = await import('./jev');

    expect(isSubqConfigured()).toBe(true);
  });

  it('allows a valid provider selection while reporting its missing key', async () => {
    process.env.SUBQ_API_KEY = '';
    process.env.SUBQ_API_KEY_FILE = '';
    const { applySettingsMutation } = await import('#lib/server/settings.ts');

    expect(applySettingsMutation('ranking_provider', 'subq')).toMatchObject({
      success: true,
      provider: 'subq',
      configured: false,
      changed: true,
    });
  });

  it('sends the same would_open question to SubQ and stores its score', async () => {
    await insertArticle('subq-score');
    const { applySettingsMutation } = await import('#lib/server/settings.ts');
    const { JEV_DECISION_QUESTIONS } = await import('./decision-input');
    const { processJevArticle } = await import('./jev');
    const { getDb } = await import('#lib/server/db/index.ts');
    expect(applySettingsMutation('ranking_provider', 'subq')).toMatchObject({
      success: true,
      provider: 'subq',
      configured: true,
      changed: true,
    });

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({ answers: { would_open: { noul: 0.82 } } }),
        {
          status: 200,
        },
      ),
    );
    expect(await processJevArticle('subq-score')).toEqual({
      model: 'subq-snap-preview',
    });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe('https://api.subq.ai/v1/systemone');
    expect(init?.headers).toMatchObject({
      Authorization: 'Bearer test-subq-key',
    });
    const payload = JSON.parse(String(init?.body));
    expect(payload.model).toBe('subq-snap-preview');
    expect(payload.questions.would_open).toEqual(
      JEV_DECISION_QUESTIONS.would_open,
    );
    expect(
      getDb()
        .prepare('SELECT jev_score FROM articles WHERE id = ?')
        .get('subq-score'),
    ).toEqual({ jev_score: 0.82 });
  });

  it('counts manual decisions once and ignores automated, reversed and future votes', async () => {
    await insertArticle('profile-candidate');
    const { getDb } = await import('#lib/server/db/index.ts');
    const { processJevArticle } = await import('./jev');
    const db = getDb();
    const now = Date.now();
    const insertFeed = db.prepare(
      'INSERT INTO feeds (id, url, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    );
    const insertSourceArticle = db.prepare(
      'INSERT INTO articles (id, feed_id, url, title, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    );
    const insertInteraction = db.prepare(
      'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
    );

    insertFeed.run(
      'automatic-hide-feed',
      'https://example.com/automatic-hide.xml',
      'Automatic Hide Feed',
      now,
      now,
    );
    insertFeed.run(
      'manual-hide-feed',
      'https://example.com/manual-hide.xml',
      'Manual Hide Feed',
      now,
      now,
    );
    insertSourceArticle.run(
      'profile-opened',
      'provider-feed',
      'https://example.com/profile-opened',
      'Opened article',
      now,
      now,
      now,
    );
    insertSourceArticle.run(
      'profile-auto-hidden',
      'automatic-hide-feed',
      'https://example.com/profile-auto-hidden',
      'Auto hidden article',
      now,
      now,
      now,
    );
    insertSourceArticle.run(
      'profile-manually-hidden',
      'manual-hide-feed',
      'https://example.com/profile-manually-hidden',
      'Manually hidden article',
      now,
      now,
      now,
    );
    insertInteraction.run(
      'profile-open-1',
      'profile-opened',
      'open',
      now - 2,
      '{}',
    );
    insertInteraction.run(
      'profile-open-2',
      'profile-opened',
      'open',
      now - 1,
      '{}',
    );
    insertInteraction.run('profile-read', 'profile-opened', 'read', now, '{}');
    insertInteraction.run(
      'profile-auto-hide',
      'profile-auto-hidden',
      'hide',
      now,
      '{"auto":true,"reason":"hide_on_open"}',
    );
    insertInteraction.run(
      'profile-manual-hide',
      'profile-manually-hidden',
      'hide',
      now,
      '{}',
    );

    insertInteraction.run(
      'auto-down',
      'profile-opened',
      'thumbs_down',
      now,
      '{"auto":true}',
    );
    insertInteraction.run(
      'auto-up',
      'profile-manually-hidden',
      'boost',
      now,
      '{"auto":1}',
    );
    insertInteraction.run(
      'undone',
      'profile-opened',
      'hide',
      now,
      '{"undone_at":1}',
    );
    insertInteraction.run(
      'reset',
      'profile-manually-hidden',
      'thumbs_up',
      now,
      '{"training_reset_at":1}',
    );
    insertInteraction.run(
      'later',
      'profile-opened',
      'thumbs_down',
      now + 60_000,
      '{}',
    );

    // A conflicting endorsement is inconclusive even if article flags are missing.
    await insertArticle('conflict');
    insertInteraction.run('manual-up', 'conflict', 'boost', now, '{}');
    insertInteraction.run('manual-down', 'conflict', 'thumbs_down', now, '{}');

    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () =>
        Response.json({ answers: { would_open: { noul: 0.82 } } }),
      );
    await processJevArticle('profile-candidate');

    const payload = JSON.parse(String(fetchSpy.mock.calls[0][1]?.body));
    const profile = payload.state.reader_profile as {
      preferred_sources: Array<{ source: string; interactions: number }>;
      avoided_sources: Array<{ source: string; interactions: number }>;
    };
    expect(profile.preferred_sources).toEqual([
      { source: 'Provider feed', interactions: 1 },
    ]);
    expect(profile.avoided_sources).toEqual([
      { source: 'Manual Hide Feed', interactions: 1 },
    ]);

    // Crossing the event timestamp must invalidate the cached profile without a new write.
    await insertArticle('later-candidate');
    vi.spyOn(Date, 'now').mockReturnValue(now + 60_000);
    await processJevArticle('later-candidate');
    const later = JSON.parse(String(fetchSpy.mock.calls[1][1]?.body)).state
      .reader_profile;
    expect(later.preferred_sources ?? []).toEqual([]);
    expect(later.avoided_sources).toEqual([
      { source: 'Manual Hide Feed', interactions: 1 },
      { source: 'Provider feed', interactions: 1 },
    ]);

    vi.spyOn(Date, 'now').mockReturnValue(now);
    await insertArticle('earlier-candidate');
    await processJevArticle('earlier-candidate');
    const earlier = JSON.parse(String(fetchSpy.mock.calls[2][1]?.body)).state
      .reader_profile;
    expect(earlier.preferred_sources).toEqual(profile.preferred_sources);
    expect(earlier.avoided_sources).toEqual(profile.avoided_sources);
  });

  it('ranks distinctive sources above prolific mixed feeds and shrinks sparse evidence', async () => {
    await insertArticle('affinity-candidate');
    const { processJevArticle } = await import('./jev');
    const db = testDb.db;
    const now = Date.now();
    const feed = db.prepare(
      'INSERT INTO feeds (id, url, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    );
    const article = db.prepare(
      'INSERT INTO articles (id, feed_id, url, title, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    );
    const action = db.prepare(
      "INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, '{}')",
    );
    function seed(id: string, positive: number, negative: number, title = id) {
      feed.run(id, `https://example.com/${id}.xml`, title, now, now);
      for (let i = 0; i < positive + negative; i++) {
        const story = `${id}-${i}`;
        article.run(
          story,
          id,
          `https://example.com/${story}`,
          story,
          now,
          now,
          now,
        );
        action.run(story, story, i < positive ? 'save' : 'hide', now);
      }
    }
    // Mirrored histories put the reader's baseline at 50%. One perfect decision
    // should rank below the consistent 8/10 and the well-supported 64/100.
    for (const [name, wins, losses] of [
      ['Firehose', 64, 36],
      ['Steady', 8, 2],
      ['Niche', 5, 0],
      ['C', 1, 0],
      ['B', 1, 0],
      ['A', 1, 0],
    ] as const) {
      seed(name, wins, losses);
      seed(`Anti-${name}`, losses, wins);
    }
    seed('Split', 10, 10);
    seed('alias1', 10, 0, 'https://wire.example/rss?key=one');
    seed('alias2', 0, 10, 'https://wire.example/rss?key=two');

    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () =>
        Response.json({ answers: { would_open: { noul: 0.7 } } }),
      );
    await processJevArticle('affinity-candidate');
    const profile = JSON.parse(String(fetchSpy.mock.calls[0][1]?.body)).state
      .reader_profile;
    const expected = [
      { source: 'Niche', interactions: 5 },
      { source: 'Steady', interactions: 8 },
      { source: 'Firehose', interactions: 64 },
      { source: 'A', interactions: 1 },
      { source: 'B', interactions: 1 },
    ];
    expect(profile.preferred_sources).toEqual(expected);
    expect(profile.avoided_sources).toEqual(
      expected.map(({ source, interactions }) => ({
        source: `Anti-${source}`,
        interactions,
      })),
    );

    // With just these two sources, 64/100 is below average but is not a dislike.
    db.prepare(
      "DELETE FROM user_interactions WHERE article_id NOT LIKE 'Firehose-%' AND article_id NOT LIKE 'Niche-%'",
    ).run();
    await insertArticle('affinity-next');
    await processJevArticle('affinity-next');
    const updated = JSON.parse(String(fetchSpy.mock.calls[1][1]?.body)).state
      .reader_profile;
    expect(updated.preferred_sources).toEqual([
      { source: 'Niche', interactions: 5 },
    ]);
    expect(updated.avoided_sources ?? []).toEqual([]);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('profiles features whose decayed rows only reach the cutoff together', async () => {
    await insertArticle('cutoff-candidate');
    const { getDb } = await import('#lib/server/db/index.ts');
    const { processJevArticle } = await import('./jev');
    const now = Date.now();
    const halfLife = 45 * 24 * 60 * 60 * 1000;
    const insert = getDb().prepare(
      `INSERT INTO user_preference_memory
         (id, label, type, polarity, strength, evidence_count, last_reinforced, created_at)
       VALUES (?, ?, 'topic', 'positive', ?, 1, ?, ?)`,
    );
    // Two rows that are each below the 0.08 cutoff but not once summed.
    insert.run('sum-a', 'topic:summed', 0.05, now, now);
    insert.run('sum-b', 'topic:summed', 0.05, now, now);
    insert.run('faded', 'topic:faded', 0.15, now - halfLife, now);
    insert.run('kept', 'topic:aged', 0.17, now - halfLife, now);
    // Distinct stored labels that become one feature once cut to 120 characters.
    const long = `topic:${'x'.repeat(120)}`;
    insert.run('long-a', `${long}a`, 0.045, now, now);
    insert.run('long-b', `${long}b`, 0.045, now, now);
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(
        new Response(
          JSON.stringify({ answers: { would_open: { noul: 0.82 } } }),
          { status: 200 },
        ),
      );

    await processJevArticle('cutoff-candidate');

    const profile = JSON.parse(String(fetchSpy.mock.calls[0][1]?.body)).state
      .reader_profile as { positive_preferences: Array<{ value: string }> };
    expect(profile.positive_preferences.map((item) => item.value)).toEqual([
      'summed',
      expect.stringMatching(/^x+/),
      'aged',
    ]);
  });

  it.each(['jev', 'subq'] as const)(
    'rejects a null score from %s without overwriting the cached score',
    async (provider) => {
      if (provider === 'subq') {
        const { applySettingsMutation } =
          await import('#lib/server/settings.ts');
        applySettingsMutation('ranking_provider', provider);
      }
      await insertArticle(`null-score-${provider}`, 0.45);
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response(
          JSON.stringify({ answers: { would_open: { noul: null } } }),
          { status: 200 },
        ),
      );
      const { processJevArticle } = await import('./jev');
      const { getDb } = await import('#lib/server/db/index.ts');

      await expect(processJevArticle(`null-score-${provider}`)).rejects.toThrow(
        'no usable would_open score',
      );
      const row = getDb()
        .prepare('SELECT jev_score, jev_error FROM articles WHERE id = ?')
        .get(`null-score-${provider}`) as {
        jev_score: number;
        jev_error: string;
      };
      expect(row.jev_score).toBe(0.45);
      expect(row.jev_error).toContain('no usable would_open score');
    },
  );

  it.each([-0.1, 1.1])(
    'rejects out-of-range ranking score %s without saving it',
    async (score) => {
      await insertArticle(`out-of-range-${score}`, 0.45);
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response(
          JSON.stringify({ answers: { would_open: { noul: score } } }),
          { status: 200 },
        ),
      );
      const { processJevArticle } = await import('./jev');
      const { getDb } = await import('#lib/server/db/index.ts');

      await expect(processJevArticle(`out-of-range-${score}`)).rejects.toThrow(
        'no usable would_open score',
      );
      expect(
        getDb()
          .prepare('SELECT jev_score FROM articles WHERE id = ?')
          .get(`out-of-range-${score}`),
      ).toEqual({ jev_score: 0.45 });
    },
  );

  it('invalidates cached scores on switch and rejects in-flight results after switching back', async () => {
    await insertArticle('provider-race', 0.74);
    const { applySettingsMutation } = await import('#lib/server/settings.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const { getRankingProviderSnapshot } =
      await import('#lib/server/ranking-provider.ts');
    const { processJevArticle } = await import('./jev');
    getDb()
      .prepare(
        "INSERT INTO app_settings (key, value, updated_at) VALUES ('provider_cooldown_jev_process', ?, ?)",
      )
      .run(String(Date.now() + 60_000), Date.now());
    let resolveFetch!: (response: Response) => void;
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        }),
    );

    const pendingScore = processJevArticle('provider-race');
    await vi.waitFor(() => expect(resolveFetch).toBeTypeOf('function'));
    expect(applySettingsMutation('ranking_provider', 'subq').changed).toBe(
      true,
    );
    expect(
      getDb()
        .prepare(
          "SELECT value FROM app_settings WHERE key = 'provider_cooldown_jev_process'",
        )
        .get(),
    ).toBeUndefined();
    expect(applySettingsMutation('ranking_provider', 'jev').changed).toBe(true);
    expect(getRankingProviderSnapshot()).toEqual({
      provider: 'jev',
      revision: 2,
    });
    expect(
      getDb()
        .prepare('SELECT jev_score FROM articles WHERE id = ?')
        .get('provider-race'),
    ).toEqual({ jev_score: null });

    resolveFetch(
      new Response(
        JSON.stringify({ answers: { would_open: { noul: 0.99 } } }),
        {
          status: 200,
        },
      ),
    );
    expect(await pendingScore).toBeUndefined();
    expect(
      getDb()
        .prepare('SELECT jev_score FROM articles WHERE id = ?')
        .get('provider-race'),
    ).toEqual({ jev_score: null });
    expect(
      getDb()
        .prepare(
          'SELECT article_id FROM ranking_refresh_queue WHERE article_id = ?',
        )
        .get('provider-race'),
    ).toEqual({ article_id: 'provider-race' });
  });

  it('rejects invalid provider values without changing the selection', async () => {
    const { applySettingsMutation } = await import('#lib/server/settings.ts');
    expect(applySettingsMutation('ranking_provider', 'unknown')).toEqual({
      success: false,
      message: 'Invalid ranking provider',
    });
    const { getRankingProvider } =
      await import('#lib/server/ranking-provider.ts');
    expect(getRankingProvider()).toBe('jev');
  });

  it('aligns decayed preference weights, polarity evidence counts, source signals, and blank feed title fallback', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { getDecayMultiplier, readStoredStrengthAndMass } =
      await import('#lib/server/preferences.ts');
    const { processJevArticle } = await import('./jev');
    const db = getDb();
    const now = Date.now();
    const fortyFiveDaysMs = 45 * 24 * 60 * 60 * 1000;

    expect(0.8 * getDecayMultiplier(now - fortyFiveDaysMs, now)).toBeCloseTo(
      0.4,
      2,
    );
    expect(0.8 * getDecayMultiplier(0, now)).toBe(0.8);
    expect(0.8 * getDecayMultiplier(Number.NaN, now)).toBe(0.8);
    expect(
      0.8 * getDecayMultiplier(now - fortyFiveDaysMs, now, true),
    ).toBeCloseTo(0.4, 2);
    expect(
      readStoredStrengthAndMass(1.4, null).storedStrength *
        getDecayMultiplier(now, now, true),
    ).toBe(1);
    expect(
      readStoredStrengthAndMass(1.4, null).storedStrength *
        getDecayMultiplier(now - fortyFiveDaysMs, now, true),
    ).toBeCloseTo(0.5, 5);
    expect(
      readStoredStrengthAndMass(-0.2, null).storedStrength *
        getDecayMultiplier(now, now, true),
    ).toBe(0);
    expect(0.8 * getDecayMultiplier(0, now, true)).toBeCloseTo(0, 6);
    expect(0.8 * getDecayMultiplier(Number.NaN, now, true)).toBeCloseTo(0, 6);

    db.prepare('DELETE FROM user_preference_memory').run();
    db.prepare('DELETE FROM user_interactions').run();
    db.prepare(
      'INSERT OR REPLACE INTO feeds (id, url, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run('feed-blank-title', 'https://blank.example.com/rss', '   ', now, now);
    db.prepare(
      'INSERT OR REPLACE INTO feeds (id, url, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run('feed-good', 'https://good.example.com/rss', 'Good Source', now, now);
    db.prepare(
      'INSERT OR REPLACE INTO articles (id, feed_id, url, title, summary, content, heuristic_score, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 50, ?, ?, ?)',
    ).run(
      'profile-candidate',
      'feed-blank-title',
      'https://blank.example.com/cand',
      'Candidate Story',
      'Summary',
      'Content',
      now,
      now,
      now,
    );
    db.prepare(
      'INSERT OR REPLACE INTO articles (id, feed_id, url, title, summary, content, thumbs_up, thumbs_down, heuristic_score, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 0, 1, 50, ?, ?, ?)',
    ).run(
      'mixed-down-article',
      'feed-blank-title',
      'https://blank.example.com/down',
      'Downvoted Open',
      'Summary',
      'Content',
      now,
      now,
      now,
    );
    db.prepare(
      'INSERT OR REPLACE INTO articles (id, feed_id, url, title, summary, content, thumbs_up, thumbs_down, heuristic_score, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, 0, 50, ?, ?, ?)',
    ).run(
      'liked-saved-article',
      'feed-good',
      'https://good.example.com/saved',
      'Saved Liked Story',
      'Summary',
      'Content',
      now,
      now,
      now,
    );
    db.prepare(
      'INSERT OR REPLACE INTO articles (id, feed_id, url, title, summary, content, thumbs_up, thumbs_down, heuristic_score, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, 0, 50, ?, ?, ?)',
    ).run(
      'hidden-then-up-article',
      'feed-good',
      'https://good.example.com/up',
      'Hidden Then Liked Story',
      'Summary',
      'Content',
      now,
      now,
      now,
    );

    db.prepare(
      'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
    ).run('i-open-down', 'mixed-down-article', 'open', now - 1000, '{}');
    db.prepare(
      'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
    ).run('i-down', 'mixed-down-article', 'thumbs_down', now, '{}');
    db.prepare(
      'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
    ).run('i-save-liked', 'liked-saved-article', 'save', now, '{}');
    db.prepare(
      'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
    ).run('i-hide-up', 'hidden-then-up-article', 'hide', now - 1000, '{}');
    db.prepare(
      'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
    ).run('i-up-override', 'hidden-then-up-article', 'thumbs_up', now, '{}');

    db.prepare(
      'INSERT INTO user_preference_memory (id, label, type, polarity, strength, evidence_count, last_reinforced, explanation, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run('m-pos', 'topic:systems', 'topic', 'positive', 0.8, 5, now, '', now);
    db.prepare(
      'INSERT INTO user_preference_memory (id, label, type, polarity, strength, evidence_count, last_reinforced, explanation, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run('m-neg', 'topic:systems', 'topic', 'negative', 0.3, 20, now, '', now);
    db.prepare(
      'INSERT INTO user_preference_memory (id, label, type, polarity, strength, evidence_count, last_reinforced, explanation, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'm-half-life',
      'topic:compilers',
      'topic',
      'positive',
      0.8,
      4,
      now - fortyFiveDaysMs,
      '',
      now - fortyFiveDaysMs,
    );
    db.prepare(
      'INSERT INTO user_preference_memory (id, label, type, polarity, strength, evidence_count, last_reinforced, explanation, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'm-zero-ts',
      'topic:zero_epoch',
      'topic',
      'positive',
      0.9,
      3,
      0,
      '',
      now,
    );
    db.prepare(
      'INSERT INTO user_preference_memory (id, label, type, polarity, strength, evidence_count, last_reinforced, explanation, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'm-nan-ts',
      'topic:nan_epoch',
      'topic',
      'positive',
      0.9,
      3,
      'not-a-timestamp',
      '',
      now,
    );

    let sentState: Record<string, unknown> | null = null;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as {
        state: Record<string, unknown>;
      };
      sentState = body.state;
      return new Response(
        JSON.stringify({ answers: { would_open: { noul: 0.7 } } }),
        { status: 200 },
      );
    });

    await processJevArticle('profile-candidate');
    const state = sentState as unknown as {
      candidate: { source: string };
      reader_profile: {
        positive_preferences: Array<{
          type: string;
          value: string;
          strength: number;
          evidence_count: number;
        }>;
        preferred_sources: Array<{ source: string; interactions: number }>;
        avoided_sources: Array<{ source: string; interactions: number }>;
      };
    };
    expect(state.candidate.source).toBe('https://blank.example.com/rss');
    const sysPref = state.reader_profile.positive_preferences.find(
      (p) => p.value === 'systems',
    );
    expect(sysPref).toBeDefined();
    expect(sysPref!.evidence_count).toBe(5);
    expect(sysPref!.strength).toBeCloseTo(0.5, 2);
    const compilerPref = state.reader_profile.positive_preferences.find(
      (p) => p.value === 'compilers',
    );
    expect(compilerPref).toBeDefined();
    expect(compilerPref!.evidence_count).toBe(4);
    expect(compilerPref!.strength).toBeCloseTo(0.4, 2);
    expect(
      state.reader_profile.positive_preferences.find(
        (p) => p.value === 'zero epoch',
      ),
    ).toBeUndefined();
    expect(
      state.reader_profile.positive_preferences.find(
        (p) => p.value === 'nan epoch',
      ),
    ).toBeUndefined();
    expect(state.reader_profile.preferred_sources).toEqual([
      { source: 'Good Source', interactions: 1 },
    ]);
    expect(state.reader_profile.avoided_sources).toEqual([
      { source: 'https://blank.example.com/rss', interactions: 1 },
    ]);
  });

  it.each([
    [
      'feed title',
      "UPDATE feeds SET title='Different source' WHERE id='provider-feed'",
    ],
    [
      'feed category',
      "UPDATE feeds SET category='Different category' WHERE id='provider-feed'",
    ],
    [
      'publication time',
      "UPDATE articles SET published_at=fetched_at-86400000 WHERE id='snapshot'",
    ],
    [
      'fallback fetch time',
      "UPDATE articles SET fetched_at=fetched_at-86400000 WHERE id='snapshot'",
    ],
  ])(
    'discards an in-flight score after the candidate changes its %s',
    async (_name, sql) => {
      await insertArticle('snapshot');
      const db = testDb.db;
      const { processJevArticle } = await import('./jev');
      vi.spyOn(globalThis, 'fetch').mockImplementationOnce(() => {
        db.prepare(sql).run();
        return Promise.resolve(
          Response.json({ answers: { would_open: { noul: 0.99 } } }),
        );
      });

      expect(await processJevArticle('snapshot')).toBeUndefined();
      expect(
        db
          .prepare(
            "SELECT jev_score, jev_processed_at, combined_score FROM articles WHERE id='snapshot'",
          )
          .get(),
      ).toEqual({
        jev_score: null,
        jev_processed_at: null,
        combined_score: 77,
      });
      expect(
        db
          .prepare(
            "SELECT article_id FROM ranking_refresh_queue WHERE article_id='snapshot'",
          )
          .get(),
      ).toEqual({ article_id: 'snapshot' });
    },
  );

  it('accepts a fetch-time correction when the publication time did not change', async () => {
    await insertArticle('dated');
    const { processJevArticle } = await import('./jev');
    testDb.db
      .prepare(
        "UPDATE articles SET published_at=fetched_at-86400000 WHERE id='dated'",
      )
      .run();
    vi.spyOn(globalThis, 'fetch').mockImplementationOnce(() => {
      testDb.db
        .prepare(
          "UPDATE articles SET fetched_at=fetched_at+30000 WHERE id='dated'",
        )
        .run();
      return Promise.resolve(
        Response.json({ answers: { would_open: { noul: 0.52 } } }),
      );
    });
    expect(await processJevArticle('dated')).toEqual({ model: 'jev-latest' });
    expect(
      testDb.db
        .prepare("SELECT jev_score FROM articles WHERE id='dated'")
        .pluck()
        .get(),
    ).toBe(0.52);
  });

  it.each([
    [200, 'removed', ''],
    [200, 'replaced', 'new-test-key'],
    [401, 'replaced', 'new-test-key'],
  ] as const)(
    'ignores a %i response for a %s provider key',
    async (status, _change, nextKey) => {
      await insertArticle('provider-key');
      const db = testDb.db;
      const { processJevArticle } = await import('./jev');
      vi.spyOn(globalThis, 'fetch').mockImplementationOnce(() => {
        process.env.JEV_API_KEY = nextKey;
        return Promise.resolve(
          Response.json(
            status === 200
              ? { answers: { would_open: { noul: 0.91 } } }
              : { error: { message: 'Invalid key' } },
            { status },
          ),
        );
      });
      expect(await processJevArticle('provider-key')).toBeUndefined();
      expect(
        db
          .prepare(
            "SELECT jev_score, jev_processed_at, jev_error FROM articles WHERE id='provider-key'",
          )
          .get(),
      ).toEqual({ jev_score: null, jev_processed_at: null, jev_error: '' });
      expect(
        db
          .prepare(
            "SELECT article_id FROM ranking_refresh_queue WHERE article_id='provider-key'",
          )
          .get(),
      ).toEqual({ article_id: 'provider-key' });
    },
  );

  it('rejects in-flight scores after stub content upgrades while allowing read/save updated_at bumps', async () => {
    await insertArticle('stub-upgrade-race');
    await insertArticle('read-bump-ok');
    const { getDb } = await import('#lib/server/db/index.ts');
    const { processJevArticle } = await import('./jev');
    const db = getDb();

    let resolveUpgradeFetch!: (response: Response) => void;
    vi.spyOn(globalThis, 'fetch').mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          resolveUpgradeFetch = resolve;
        }),
    );

    const upgradePromise = processJevArticle('stub-upgrade-race');
    await vi.waitFor(() => expect(resolveUpgradeFetch).toBeTypeOf('function'));
    db.prepare(
      'UPDATE articles SET content = ?, updated_at = ? WHERE id = ?',
    ).run(
      'Much longer full article body arrived mid-flight.',
      Date.now(),
      'stub-upgrade-race',
    );
    resolveUpgradeFetch(
      new Response(
        JSON.stringify({ answers: { would_open: { noul: 0.12 } } }),
        { status: 200 },
      ),
    );
    expect(await upgradePromise).toBeUndefined();
    expect(
      db
        .prepare('SELECT jev_score FROM articles WHERE id = ?')
        .pluck()
        .get('stub-upgrade-race'),
    ).toBeNull();
    expect(
      db
        .prepare(
          'SELECT article_id FROM ranking_refresh_queue WHERE article_id = ?',
        )
        .get('stub-upgrade-race'),
    ).toEqual({ article_id: 'stub-upgrade-race' });

    let resolveReadFetch!: (response: Response) => void;
    vi.spyOn(globalThis, 'fetch').mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          resolveReadFetch = resolve;
        }),
    );
    const readPromise = processJevArticle('read-bump-ok');
    await vi.waitFor(() => expect(resolveReadFetch).toBeTypeOf('function'));
    db.prepare(
      'UPDATE articles SET read = 1, saved = 1, updated_at = ? WHERE id = ?',
    ).run(Date.now() + 5000, 'read-bump-ok');
    resolveReadFetch(
      new Response(
        JSON.stringify({ answers: { would_open: { noul: 0.88 } } }),
        { status: 200 },
      ),
    );
    expect(await readPromise).toEqual({ model: 'jev-latest' });
    expect(
      db
        .prepare('SELECT jev_score FROM articles WHERE id = ?')
        .pluck()
        .get('read-bump-ok'),
    ).toBe(0.88);
  });

  it('reuses cached reader profile across articles when feedback revision and interaction stats are unchanged', async () => {
    await insertArticle('cache-art-1');
    await insertArticle('cache-art-2');
    const { getDb } = await import('#lib/server/db/index.ts');
    const { refreshRankingAfterGlobalProfileMutation } =
      await import('#lib/server/ranking-freshness.ts');
    const { processJevArticle } = await import('./jev');
    const db = getDb();

    refreshRankingAfterGlobalProfileMutation();
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () =>
        new Response(
          JSON.stringify({ answers: { would_open: { noul: 0.75 } } }),
          { status: 200 },
        ),
    );
    const prepareSpy = vi.spyOn(db, 'prepare');

    expect(await processJevArticle('cache-art-1')).toEqual({
      model: 'jev-latest',
    });
    const interactionScansAfterFirst = prepareSpy.mock.calls.filter(([sql]) =>
      String(sql).includes('WITH source_decisions AS'),
    ).length;
    expect(interactionScansAfterFirst).toBe(1);

    const nextEventQuery = prepareSpy.mock.calls
      .map(([sql]) => String(sql))
      .find((sql) => /FROM user_interactions\s+WHERE timestamp > \?/.test(sql));
    expect(nextEventQuery).toBeDefined();
    const plan = db
      .prepare('EXPLAIN QUERY PLAN ' + nextEventQuery)
      .all(Date.now()) as { detail: string }[];
    expect(
      plan.some((row) =>
        row.detail.includes('idx_user_interactions_manual_watermark'),
      ),
    ).toBe(true);

    // A rejected write must not invalidate the profile or leak into the next payload.
    expect(
      db.transaction(() => {
        db.prepare(
          "INSERT INTO user_interactions (id,article_id,interaction_type,timestamp) VALUES ('abort','cache-art-1','save',?)",
        ).run(Date.now());
        throw new Error('roll back');
      }),
    ).toThrow('roll back');

    prepareSpy.mockClear();
    expect(await processJevArticle('cache-art-2')).toEqual({
      model: 'jev-latest',
    });
    // Only the indexed feedback watermark should touch interactions on a hit.
    const interactionReads = prepareSpy.mock.calls
      .map(([sql]) => String(sql))
      .filter((sql) => /\buser_interactions\b/i.test(sql));
    expect(interactionReads).toHaveLength(1);
    expect(interactionReads[0]).toMatch(/ORDER BY timestamp DESC\s+LIMIT 1/i);
    expect(
      db
        .prepare(
          'SELECT id, jev_score FROM articles WHERE id IN (?, ?) ORDER BY id',
        )
        .all('cache-art-1', 'cache-art-2'),
    ).toEqual([
      { id: 'cache-art-1', jev_score: 0.75 },
      { id: 'cache-art-2', jev_score: 0.75 },
    ]);
  });

  it('invalidates the provider profile when decisions change in place at the same revision', async () => {
    const { processJevArticle } = await import('./jev');
    const db = testDb.db;
    const now = Date.now() - 100;
    await insertArticle('changed-choice');
    db.prepare(
      "INSERT INTO user_interactions (id,article_id,interaction_type,timestamp) VALUES ('choice','changed-choice','save',?)",
    ).run(now);
    db.prepare(
      `INSERT INTO user_preference_memory (id,label,type,polarity,strength,evidence_count,last_reinforced,created_at)
       VALUES ('changing','topic:forests','topic','positive',0.9,3,?,?)`,
    ).run(now, now);
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(
        async () =>
          new Response(
            JSON.stringify({ answers: { would_open: { noul: 0.75 } } }),
            { status: 200 },
          ),
      );
    const inspect = async (id: string) => {
      await insertArticle(id);
      await processJevArticle(id);
      return JSON.parse(String(fetchSpy.mock.calls.at(-1)?.[1]?.body)).state
        .reader_profile;
    };
    const first = await inspect('initial-profile');
    expect(first.preferred_sources).toEqual([
      { source: 'Provider feed', interactions: 1 },
    ]);
    expect(first.positive_preferences[0].value).toBe('forests');

    db.prepare(
      "UPDATE user_interactions SET interaction_type = 'thumbs_down' WHERE id='choice'",
    ).run();
    const changed = await inspect('changed-profile');
    expect.soft(changed.preferred_sources ?? []).toEqual([]);
    expect
      .soft(changed.avoided_sources)
      .toEqual([{ source: 'Provider feed', interactions: 1 }]);

    db.prepare(
      "UPDATE user_preference_memory SET polarity = 'negative' WHERE id='changing'",
    ).run();
    const reversed = await inspect('reversed-profile');
    expect.soft(reversed.positive_preferences ?? []).toEqual([]);
    expect.soft(reversed.negative_preferences[0]?.value).toBe('forests');

    db.prepare(
      "UPDATE feeds SET title='Renamed feed' WHERE id='provider-feed'",
    ).run();
    expect
      .soft((await inspect('renamed-source')).avoided_sources)
      .toEqual([{ source: 'Renamed feed', interactions: 1 }]);
    db.prepare(
      "UPDATE articles SET thumbs_up=1 WHERE id='changed-choice'",
    ).run();
    expect
      .soft((await inspect('conflicting-choice')).avoided_sources ?? [])
      .toEqual([]);
  });

  it('observes another connection editing a reader profile without a revision bump', async () => {
    const { processJevArticle } = await import('./jev');
    const db = testDb.db;
    await insertArticle('across-connections');
    await insertArticle('before-change');
    await insertArticle('after-change');
    db.prepare(
      "INSERT INTO user_interactions (id,article_id,interaction_type,timestamp) VALUES ('save','across-connections','save',?)",
    ).run(Date.now());
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(
        async () =>
          new Response(
            JSON.stringify({ answers: { would_open: { noul: 0.75 } } }),
            { status: 200 },
          ),
      );
    await processJevArticle('before-change');
    const other = new Database(testDb.dbPath);
    try {
      other
        .prepare(
          "UPDATE user_interactions SET interaction_type = 'hide' WHERE id = 'save'",
        )
        .run();
    } finally {
      other.close();
    }
    await processJevArticle('after-change');
    const profile = JSON.parse(String(fetchSpy.mock.calls[1][1]?.body)).state
      .reader_profile;
    expect(profile.preferred_sources ?? []).toEqual([]);
    expect(profile.avoided_sources).toEqual([
      { source: 'Provider feed', interactions: 1 },
    ]);
  });

  it('excludes reset_training provenance markers from Jev reader profile stats and avoided sources', async () => {
    await insertArticle('jev-target');
    const { getDb } = await import('#lib/server/db/index.ts');
    const { applySettingsMutation } = await import('#lib/server/settings.ts');
    const { processJevArticle } = await import('./jev');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'avoided-feed',
      'https://example.com/avoided.xml',
      'Avoided Feed',
      now,
      now,
    );
    for (let i = 1; i <= 3; i++) {
      const artId = `reset-hidden-${i}`;
      db.prepare(
        `INSERT INTO articles
           (id, feed_id, url, title, hidden, hidden_at, fetched_at, created_at, updated_at)
         VALUES (?, 'avoided-feed', ?, ?, 1, ?, ?, ?, ?)`,
      ).run(
        artId,
        `https://example.com/${artId}`,
        `Hidden ${i}`,
        now,
        now,
        now,
        now,
      );
      db.prepare(
        'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
      ).run(`reset-hide-${i}`, artId, 'hide', now, '{}');
    }
    db.prepare(
      'INSERT INTO feeds (id, url, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'preferred-feed',
      'https://example.com/preferred.xml',
      'Preferred Feed',
      now,
      now,
    );
    for (let i = 1; i <= 3; i++) {
      const prefArtId = `reset-pref-${i}`;
      db.prepare(
        `INSERT INTO articles
           (id, feed_id, url, title, read, saved, thumbs_up, fetched_at, created_at, updated_at)
         VALUES (?, 'preferred-feed', ?, ?, 1, 1, 1, ?, ?, ?)`,
      ).run(
        prefArtId,
        `https://example.com/${prefArtId}`,
        `Preferred ${i}`,
        now,
        now,
        now,
      );
      for (const type of ['open', 'save', 'thumbs_up'] as const) {
        db.prepare(
          'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
        ).run(`reset-${type}-${i}`, prefArtId, type, now, '{}');
      }
    }

    expect(applySettingsMutation('reset_training', 'true').success).toBe(true);

    let capturedBody = '';
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      capturedBody = String(init?.body ?? '');
      return new Response(
        JSON.stringify({ answers: { would_open: { noul: 0.64 } } }),
        { status: 200 },
      );
    });

    expect(await processJevArticle('jev-target')).toEqual({
      model: 'jev-latest',
    });
    expect(
      db
        .prepare('SELECT jev_score FROM articles WHERE id = ?')
        .get('jev-target'),
    ).toEqual({ jev_score: 0.64 });
    expect(capturedBody).not.toContain('Avoided Feed');
    expect(capturedBody).not.toContain('Preferred Feed');
    const parsedPayload = JSON.parse(capturedBody) as {
      state: { reader_profile: Record<string, unknown> };
    };
    expect(parsedPayload.state.reader_profile).toEqual({});
  });

  it('retracts preferred_sources credit when an opened article is marked unread and restores it on undo or reopen', async () => {
    await insertArticle('unread-candidate-1');
    await insertArticle('unread-candidate-2');
    await insertArticle('unread-candidate-3');
    await insertArticle('unread-candidate-4');
    await insertArticle('unread-candidate-5');
    const { getDb } = await import('#lib/server/db/index.ts');
    const { refreshRankingAfterGlobalProfileMutation } =
      await import('#lib/server/ranking-freshness.ts');
    const { processJevArticle } = await import('./jev');
    const { recordInteraction } = await import('../interactions');
    const { applyArticleState, undoArticleState } =
      await import('../article-state');
    const db = getDb();
    const now = Date.now();

    refreshRankingAfterGlobalProfileMutation();
    db.prepare(
      'INSERT INTO feeds (id, url, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'transient-open-feed',
      'https://example.com/transient-open.xml',
      'Transient Open Feed',
      now,
      now,
    );
    db.prepare(
      'INSERT INTO articles (id, feed_id, url, title, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'transient-open-story',
      'transient-open-feed',
      'https://example.com/transient-story',
      'Transient Open Story',
      now,
      now,
      now,
    );

    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(
        async () =>
          new Response(
            JSON.stringify({ answers: { would_open: { noul: 0.8 } } }),
            { status: 200 },
          ),
      );

    const preferredSourcesAtCall = (callIndex: number) => {
      const payload = JSON.parse(
        String(fetchSpy.mock.calls[callIndex][1]?.body),
      );
      return (
        (
          payload.state.reader_profile as
            | {
                preferred_sources?: Array<{
                  source: string;
                  interactions: number;
                }>;
              }
            | undefined
        )?.preferred_sources ?? []
      );
    };

    // 1. Opening credits Transient Open Feed in preferred_sources
    recordInteraction('transient-open-story', 'open');
    await processJevArticle('unread-candidate-1');
    expect(preferredSourcesAtCall(0)).toContainEqual({
      source: 'Transient Open Feed',
      interactions: 1,
    });

    // 2. Marking unread via applyArticleState removes preferred_sources credit
    const unreadOp = applyArticleState({
      articleIds: ['transient-open-story'],
      action: 'unread',
    });
    await processJevArticle('unread-candidate-2');
    expect(preferredSourcesAtCall(1)).not.toContainEqual({
      source: 'Transient Open Feed',
      interactions: 1,
    });

    // 3. Undoing unread restores preferred_sources credit
    undoArticleState({ operationId: unreadOp.operationId });
    await processJevArticle('unread-candidate-3');
    expect(preferredSourcesAtCall(2)).toContainEqual({
      source: 'Transient Open Feed',
      interactions: 1,
    });

    // 4. Marking unread via recordInteraction also removes preferred_sources credit
    recordInteraction('transient-open-story', 'unread');
    await processJevArticle('unread-candidate-4');
    expect(preferredSourcesAtCall(3)).not.toContainEqual({
      source: 'Transient Open Feed',
      interactions: 1,
    });

    // 5. Re-opening restores preferred_sources credit
    recordInteraction('transient-open-story', 'open');
    await processJevArticle('unread-candidate-5');
    expect(preferredSourcesAtCall(4)).toContainEqual({
      source: 'Transient Open Feed',
      interactions: 1,
    });
  });

  it('retains positive AI preference in reader profile after eight boosts and three rejects', async () => {
    await insertArticle('asymmetric-ai-candidate');
    const { getDb } = await import('#lib/server/db/index.ts');
    const { updatePreferenceMemoryFromInteractions } =
      await import('#lib/server/preferences.ts');
    const { refreshRankingAfterGlobalProfileMutation } =
      await import('#lib/server/ranking-freshness.ts');
    const { processJevArticle } = await import('./jev');
    const db = getDb();
    const now = Date.now();

    for (let i = 1; i <= 11; i++) {
      const id = `jev-asym-${i}`;
      db.prepare(
        'INSERT INTO articles (id, feed_id, url, title, summary, content, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(
        id,
        'provider-feed',
        `https://example.com/${id}`,
        `Story ${i}`,
        'Summary',
        'Content',
        now,
        now,
        now,
      );
      db.prepare(
        "INSERT INTO article_ai_metadata (id, article_id, summary, topics, entities, content_type, ai_relevance_score, novelty_score, quality_score, likely_user_interest, signals, explanation, analysis_status, processed_at, created_at) VALUES (?, ?, 'Summary', ?, '[]', 'news', 0.8, 0.5, 0.7, 'high', '[]', '', 'ready', ?, ?)",
      ).run(`meta-${id}`, id, JSON.stringify(['AI']), now, now);
    }

    updatePreferenceMemoryFromInteractions([
      ...Array.from({ length: 8 }, (_, idx) => ({
        articleId: `jev-asym-${idx + 1}`,
        type: 'boost' as const,
      })),
      ...Array.from({ length: 3 }, (_, idx) => ({
        articleId: `jev-asym-${idx + 9}`,
        type: 'thumbs_down' as const,
      })),
    ]);

    refreshRankingAfterGlobalProfileMutation();
    let sentState: Record<string, unknown> | null = null;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as {
        state: Record<string, unknown>;
      };
      sentState = body.state;
      return new Response(
        JSON.stringify({ answers: { would_open: { noul: 0.84 } } }),
        { status: 200 },
      );
    });

    expect(await processJevArticle('asymmetric-ai-candidate')).toEqual({
      model: 'jev-latest',
    });
    expect(
      db
        .prepare('SELECT jev_score FROM articles WHERE id = ?')
        .pluck()
        .get('asymmetric-ai-candidate'),
    ).toBe(0.84);
    const profile = (
      sentState as unknown as {
        reader_profile: {
          positive_preferences: Array<{
            type: string;
            value: string;
            strength: number;
            evidence_count: number;
          }>;
          negative_preferences?: Array<{
            type: string;
            value: string;
            strength: number;
            evidence_count: number;
          }>;
        };
      }
    ).reader_profile;

    const aiPositive = profile.positive_preferences.find(
      (p) => p.type === 'topic' && p.value === 'ai',
    );
    const aiNegative = (profile.negative_preferences ?? []).find(
      (p) => p.type === 'topic' && p.value === 'ai',
    );
    expect(aiPositive).toEqual({
      type: 'topic',
      value: 'ai',
      strength: 1,
      evidence_count: 8,
    });
    expect(aiNegative).toBeUndefined();
  });

  it('invalidates cached reader profile when undone interaction count or timestamp changes', async () => {
    await insertArticle('undo-cache-cand-1');
    await insertArticle('undo-cache-cand-2');
    await insertArticle('undo-cache-cand-3');
    const { getDb } = await import('#lib/server/db/index.ts');
    const { refreshRankingAfterGlobalProfileMutation } =
      await import('#lib/server/ranking-freshness.ts');
    const { processJevArticle } = await import('./jev');
    const db = getDb();
    const now = Date.now();

    refreshRankingAfterGlobalProfileMutation();
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, fetched_at, created_at, updated_at)
       VALUES ('undo-source-art', 'provider-feed', 'https://example.com/undo-src', 'Go 1.24', ?, ?, ?)`,
    ).run(now, now, now);
    db.prepare(
      `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata)
       VALUES ('ui-undo-1', 'undo-source-art', 'save', ?, '{}')`,
    ).run(now);

    const sentProfiles: Array<{
      preferred_sources?: Array<{ source: string; interactions: number }>;
    }> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as {
        state: {
          reader_profile?: {
            preferred_sources?: Array<{ source: string; interactions: number }>;
          };
        };
      };
      sentProfiles.push(body.state.reader_profile ?? {});
      return new Response(
        JSON.stringify({ answers: { would_open: { noul: 0.7 } } }),
        { status: 200 },
      );
    });

    await processJevArticle('undo-cache-cand-1');
    expect(sentProfiles[0].preferred_sources).toEqual([
      { source: 'Provider feed', interactions: 1 },
    ]);

    // Mark interaction undone in-place without inserting rows or bumping revision
    db.prepare(
      "UPDATE user_interactions SET metadata = json_set(metadata, '$.undone_at', ?) WHERE id = 'ui-undo-1'",
    ).run(now + 100);

    const prepareSpy = vi.spyOn(db, 'prepare');
    await processJevArticle('undo-cache-cand-2');
    expect(sentProfiles[1].preferred_sources ?? []).toEqual([]);
    const scansAfterUndo = prepareSpy.mock.calls.filter(([sql]) =>
      String(sql).includes('WITH source_decisions AS'),
    ).length;
    expect(scansAfterUndo).toBe(1);

    // Updating undone_at timestamp alone also invalidates cache signature
    db.prepare(
      "UPDATE user_interactions SET metadata = json_set(metadata, '$.undone_at', ?) WHERE id = 'ui-undo-1'",
    ).run(now + 500);
    await processJevArticle('undo-cache-cand-3');
    const scansAfterTimestampUpdate = prepareSpy.mock.calls.filter(([sql]) =>
      String(sql).includes('WITH source_decisions AS'),
    ).length;
    expect(scansAfterTimestampUpdate).toBe(2);
  });

  it('treats a large numeric Retry-After header as delay-seconds and caps it at 1 hour', async () => {
    await insertArticle('jev-retry-after-delay');
    const { DEFAULT_MAX_RETRY_DELAY_MS, ProviderHttpError } =
      await import('./provider-error');
    const { processJevArticle } = await import('./jev');

    const fixedNow = 1_795_375_669_000;
    const sameNumericInput = '1795375759'; // fixedNow + 90_000 ms if epoch, ~56.9y if delay-seconds
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(fixedNow);
    try {
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response('Slow down', {
          status: 429,
          headers: { 'retry-after': sameNumericInput },
        }),
      );

      const retryAfterErr = await processJevArticle(
        'jev-retry-after-delay',
      ).catch((e) => e);
      expect(retryAfterErr.cause).toBeInstanceOf(ProviderHttpError);
      expect(retryAfterErr.cause.retryAt).toBe(
        fixedNow + DEFAULT_MAX_RETRY_DELAY_MS,
      );
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('treats the same numeric input in X-RateLimit-Reset as a Unix epoch timestamp', async () => {
    await insertArticle('jev-x-ratelimit-reset');
    const { ProviderHttpError } = await import('./provider-error');
    const { processJevArticle } = await import('./jev');

    const fixedNow = 1_795_375_669_000;
    const sameNumericInput = '1795375759'; // fixedNow + 90_000 ms
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(fixedNow);
    try {
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response('Slow down', {
          status: 429,
          headers: { 'x-ratelimit-reset': sameNumericInput },
        }),
      );

      const xResetErr = await processJevArticle('jev-x-ratelimit-reset').catch(
        (e) => e,
      );
      expect(xResetErr.cause).toBeInstanceOf(ProviderHttpError);
      expect(xResetErr.cause.retryAt).toBe(fixedNow + 90_000);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('treats the same numeric input in RateLimit-Reset as a Unix epoch timestamp', async () => {
    await insertArticle('jev-ratelimit-reset');
    const { ProviderHttpError } = await import('./provider-error');
    const { processJevArticle } = await import('./jev');

    const fixedNow = 1_795_375_669_000;
    const sameNumericInput = '1795375759'; // fixedNow + 90_000 ms
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(fixedNow);
    try {
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response('Slow down', {
          status: 429,
          headers: { 'ratelimit-reset': sameNumericInput },
        }),
      );

      const resetErr = await processJevArticle('jev-ratelimit-reset').catch(
        (e) => e,
      );
      expect(resetErr.cause).toBeInstanceOf(ProviderHttpError);
      expect(resetErr.cause.retryAt).toBe(fixedNow + 90_000);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('sends sanitized host+path labels for untitled private feeds and preserves trimmed titles for titled private feeds across TypeSafe and SubQ', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { applySettingsMutation } = await import('#lib/server/settings.ts');
    const { clearReaderProfileCache, processJevArticle } =
      await import('./jev');
    const db = getDb();
    const now = Date.now();

    const feedCreds = ['vipreader', 'feedSecret777'].join(':');
    const untitledPrefUrl = `https://${feedCreds}@pref-vault.example.com/private/rss.xml?auth=pref_q_tok&sig=pref_sig#top`;
    const untitledAvoidUrl = `https://${feedCreds}@avoid-vault.example.com/noisy/atom.xml?access_token=avoid_q_tok#sec`;
    const untitledCandUrl = `https://${feedCreds}@cand-vault.example.com/insider/feed.xml?token=cand_q_tok#item`;
    const titledPrefUrl = `https://${feedCreds}@titled-pref.example.com/rss.xml?auth=titled_pref_tok`;
    const titledCandUrl = `https://${feedCreds}@titled-cand.example.com/rss.xml?auth=titled_cand_tok`;

    const insertFeed = db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    );
    insertFeed.run('untitled-pref', untitledPrefUrl, '   ', now, now);
    insertFeed.run('untitled-avoid', untitledAvoidUrl, null, now, now);
    insertFeed.run('untitled-cand', untitledCandUrl, '', now, now);
    insertFeed.run(
      'titled-pref',
      titledPrefUrl,
      '  Private Engineering Dispatch  ',
      now,
      now,
    );
    insertFeed.run(
      'titled-cand',
      titledCandUrl,
      '  Curated Security Notes  ',
      now,
      now,
    );

    const insertArt = db.prepare(
      `INSERT INTO articles
         (id, feed_id, url, title, summary, content, heuristic_score, combined_score, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'Summary.', 'Detailed body.', 50, 50, ?, ?, ?)`,
    );
    insertArt.run(
      'art-untitled-pref',
      'untitled-pref',
      'https://pref-vault.example.com/p1?auth=art_tok',
      'Preferred private item',
      now,
      now,
      now,
    );
    insertArt.run(
      'art-untitled-avoid',
      'untitled-avoid',
      'https://avoid-vault.example.com/a1?auth=art_tok',
      'Avoided private item',
      now,
      now,
      now,
    );
    insertArt.run(
      'art-titled-pref',
      'titled-pref',
      'https://titled-pref.example.com/tp1?auth=art_tok',
      'Titled preferred item',
      now,
      now,
      now,
    );
    insertArt.run(
      'art-untitled-cand-jev',
      'untitled-cand',
      'https://cand-vault.example.com/c1?auth=art_tok',
      'Untitled candidate for Jev',
      now,
      now,
      now,
    );
    insertArt.run(
      'art-Untitled-cand-subq',
      'untitled-cand',
      'https://cand-vault.example.com/c2?auth=art_tok',
      'Untitled candidate for SubQ',
      now,
      now,
      now,
    );
    insertArt.run(
      'art-titled-cand',
      'titled-cand',
      'https://titled-cand.example.com/tc1?auth=art_tok',
      'Titled candidate item',
      now,
      now,
      now,
    );

    const insertUi = db.prepare(
      'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
    );
    insertUi.run('ui-up-1', 'art-untitled-pref', 'open', now - 2, '{}');
    insertUi.run('ui-tp-1', 'art-titled-pref', 'thumbs_up', now - 1, '{}');
    insertUi.run('ui-ua-1', 'art-untitled-avoid', 'thumbs_down', now, '{}');
    clearReaderProfileCache();

    const outboundCalls: Array<{ url: string; body: string }> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      outboundCalls.push({
        url: String(input),
        body: String(init?.body ?? ''),
      });
      return new Response(
        JSON.stringify({ answers: { would_open: { noul: 0.77 } } }),
        { status: 200 },
      );
    });

    await processJevArticle('art-untitled-cand-jev');
    await processJevArticle('art-titled-cand');
    applySettingsMutation('ranking_provider', 'subq');
    await processJevArticle('art-Untitled-cand-subq');

    expect(outboundCalls).toHaveLength(3);
    expect(outboundCalls[0]?.url).toBe('https://api.typesafe.ai/v1/systemone');
    expect(outboundCalls[2]?.url).toBe('https://api.subq.ai/v1/systemone');

    for (const call of outboundCalls) {
      for (const secret of [
        'vipreader',
        'feedSecret777',
        'pref_q_tok',
        'pref_sig',
        'avoid_q_tok',
        'cand_q_tok',
        'titled_pref_tok',
        'titled_cand_tok',
      ]) {
        expect(call.body).not.toContain(secret);
      }
    }

    const jevPayload = JSON.parse(outboundCalls[0]!.body);
    expect(jevPayload.state.candidate.source).toBe(
      'https://cand-vault.example.com/insider/feed.xml',
    );
    expect(jevPayload.state.reader_profile.preferred_sources).toEqual(
      expect.arrayContaining([
        {
          source: 'https://pref-vault.example.com/private/rss.xml',
          interactions: 1,
        },
        { source: 'Private Engineering Dispatch', interactions: 1 },
      ]),
    );
    expect(jevPayload.state.reader_profile.avoided_sources).toContainEqual({
      source: 'https://avoid-vault.example.com/noisy/atom.xml',
      interactions: 1,
    });

    const titledPayload = JSON.parse(outboundCalls[1]!.body);
    expect(titledPayload.state.candidate.source).toBe('Curated Security Notes');

    const subqPayload = JSON.parse(outboundCalls[2]!.body);
    expect(subqPayload.state.candidate.source).toBe(
      'https://cand-vault.example.com/insider/feed.xml',
    );
  });

  it('redacts proxy, gateway, and active provider secrets in both jobs.error_message and articles.jev_error during jev_process jobs', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { enqueueJevProcess, JEV_PROCESS_JOB_TYPE, runDueJobs } =
      await import('#lib/server/feed/job-queue.ts');
    const db = getDb();

    const activeJevKey = ['typesafe', 'customKey', '99887766'].join('_');
    process.env.JEV_API_KEY = activeJevKey;
    const proxyCreds = ['proxyuser', 'proxypass44'].join(':');
    const proxyBasicB64 = Buffer.from(proxyCreds).toString('base64');
    const proxyBasicHeader = ['Basic', proxyBasicB64].join(' ');
    const groqToken = ['gsk', 'gatewayToken12345678'].join('_');

    await insertArticle('jev-err-proxy');
    await insertArticle('jev-err-gateway');
    await insertArticle('jev-err-auth');

    const failures: Record<string, Error> = {
      'jev-err-proxy': new Error(
        `Proxy CONNECT failed via http://${proxyCreds}@proxy.example.internal:8080 with Proxy-Authorization: ${proxyBasicHeader}`,
      ),
      'jev-err-gateway': new Error(
        `Gateway upstream failure at https://gw.example.com/v1/systemone?auth=gw_secret_tok&access_token=gw_access_tok (${groqToken})`,
      ),
      'jev-err-auth': new Error(
        `Authentication rejected key ${activeJevKey} and JSON {"client_secret":"cs_leak_999","api_key":"ak_leak_888"}`,
      ),
    };

    let callIndex = 0;
    const order = ['jev-err-proxy', 'jev-err-gateway', 'jev-err-auth'];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      const id = order[callIndex] ?? 'jev-err-auth';
      callIndex += 1;
      throw failures[id]!;
    });

    const jobIds = order.map((articleId) => {
      const job = enqueueJevProcess(articleId);
      expect(job).not.toBeNull();
      db.prepare('UPDATE jobs SET max_attempts = 1 WHERE id = ?').run(job!.id);
      return job!.id;
    });
    await runDueJobs({ maxJobs: 10, types: [JEV_PROCESS_JOB_TYPE] });

    for (let i = 0; i < order.length; i += 1) {
      const articleRow = db
        .prepare('SELECT jev_error FROM articles WHERE id = ?')
        .get(order[i]!) as { jev_error: string };
      const jobRow = db
        .prepare('SELECT status, error_message FROM jobs WHERE id = ?')
        .get(jobIds[i]!) as { status: string; error_message: string };

      expect(jobRow.status).toBe('failed');
      expect(articleRow.jev_error).toContain('[REDACTED]');
      expect(jobRow.error_message).toContain('[REDACTED]');

      const combined = `${articleRow.jev_error} || ${jobRow.error_message}`;
      for (const secret of [
        activeJevKey,
        'proxyuser',
        'proxypass44',
        proxyBasicB64,
        'gw_secret_tok',
        'gw_access_tok',
        groqToken,
        'cs_leak_999',
        'ak_leak_888',
      ]) {
        expect(combined).not.toContain(secret);
      }
    }
  });

  it('parses bounded 16 KiB non-2xx JSON retry_after without Retry-After header and schedules retries + provider_cooldown_jev_process capped at 1 hour', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { DEFAULT_MAX_RETRY_DELAY_MS, ERROR_BODY_MAX_BYTES } =
      await import('./provider-error');
    const {
      enqueueJevProcess,
      getProviderCooldown,
      JEV_PROCESS_JOB_TYPE,
      runDueJobs,
    } = await import('#lib/server/feed/job-queue.ts');
    const db = getDb();
    const fixedNow = 1_795_375_669_000;
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(fixedNow);
    try {
      await insertArticle('jev-429-json-90s');
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: {
              message: 'Rate limit exceeded via JSON body',
              retry_after: 90,
            },
          }),
          {
            status: 429,
            headers: { 'content-type': 'application/json' },
          },
        ),
      );

      const job90 = enqueueJevProcess('jev-429-json-90s', { now: fixedNow });
      expect(job90).not.toBeNull();
      await runDueJobs({ now: fixedNow, types: [JEV_PROCESS_JOB_TYPE] });

      const scheduledRow90 = db
        .prepare(
          'SELECT status, attempts, scheduled_at, error_message FROM jobs WHERE id = ?',
        )
        .get(job90!.id) as {
        status: string;
        attempts: number;
        scheduled_at: number | null;
        error_message: string;
      };
      expect(scheduledRow90.status).toBe('queued');
      expect(scheduledRow90.attempts).toBe(1);
      expect(scheduledRow90.scheduled_at).toBe(fixedNow + 90_000);
      expect(scheduledRow90.error_message).toContain(
        'Rate limit exceeded via JSON body',
      );
      expect(getProviderCooldown(JEV_PROCESS_JOB_TYPE, db, fixedNow)).toBe(
        fixedNow + 90_000,
      );

      // Verify oversized non-2xx streaming error bodies stop reading at the 16 KiB bound
      db.prepare(
        "DELETE FROM app_settings WHERE key = 'provider_cooldown_jev_process'",
      ).run();
      await insertArticle('jev-503-oversized-stream');
      let streamedBytes = 0;
      let streamCanceled = false;
      vi.spyOn(globalThis, 'fetch').mockImplementationOnce(async () => {
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            const filler = new Uint8Array(8192).fill(65);
            streamedBytes += filler.byteLength;
            controller.enqueue(filler);
          },
          cancel() {
            streamCanceled = true;
          },
        });
        return new Response(body, {
          status: 503,
          headers: { 'content-type': 'text/plain' },
        });
      });

      const jobStream = enqueueJevProcess('jev-503-oversized-stream', {
        now: fixedNow,
      });
      expect(jobStream).not.toBeNull();
      await runDueJobs({ now: fixedNow, types: [JEV_PROCESS_JOB_TYPE] });
      expect(streamCanceled).toBe(true);
      expect(streamedBytes).toBeLessThanOrEqual(ERROR_BODY_MAX_BYTES + 16_384);

      // Clear cooldown and verify oversized JSON retry_after is capped at 1 hour
      db.prepare(
        "DELETE FROM app_settings WHERE key = 'provider_cooldown_jev_process'",
      ).run();
      await insertArticle('jev-429-json-capped');
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: {
              message: 'Daily quota exhausted',
              retry_after: 86_400,
            },
          }),
          {
            status: 429,
            headers: { 'content-type': 'application/json' },
          },
        ),
      );

      const jobCapped = enqueueJevProcess('jev-429-json-capped', {
        now: fixedNow,
      });
      expect(jobCapped).not.toBeNull();
      await runDueJobs({ now: fixedNow, types: [JEV_PROCESS_JOB_TYPE] });

      const scheduledRowCapped = db
        .prepare('SELECT status, attempts, scheduled_at FROM jobs WHERE id = ?')
        .get(jobCapped!.id) as {
        status: string;
        attempts: number;
        scheduled_at: number | null;
      };
      expect(scheduledRowCapped.status).toBe('queued');
      expect(scheduledRowCapped.attempts).toBe(1);
      expect(scheduledRowCapped.scheduled_at).toBe(
        fixedNow + DEFAULT_MAX_RETRY_DELAY_MS,
      );
      expect(getProviderCooldown(JEV_PROCESS_JOB_TYPE, db, fixedNow)).toBe(
        fixedNow + DEFAULT_MAX_RETRY_DELAY_MS,
      );
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('redacts ranking API keys and credentials from articles.jev_error and jobs.error_message on non-2xx and HTTP 200 inline errors', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { enqueueJevProcess, JEV_PROCESS_JOB_TYPE, runDueJobs } =
      await import('#lib/server/feed/job-queue.ts');
    const db = getDb();
    const customJevSecret = 'jev-plain-secret-key-987654';
    process.env.JEV_API_KEY = customJevSecret;
    const fixedNow = 1_795_375_669_000;

    const cases: Array<{ id: string; status: number; body: unknown }> = [
      {
        id: 'redact-non-2xx',
        status: 401,
        body: {
          error: {
            message: `Invalid key ${customJevSecret} with Bearer live_tok_123456, sk-liveSecretKey999999, and https://api.typesafe.ai/v1?api_key=urlsecret99`,
          },
        },
      },
      {
        id: 'redact-200-top-error',
        status: 200,
        body: {
          error: {
            code: 403,
            message: `Forbidden key ${customJevSecret} and Authorization: Token secret_tok_abc`,
          },
          answers: { would_open: { noul: 0.91 } },
        },
      },
      {
        id: 'redact-200-question-error',
        status: 200,
        body: {
          answers: {
            would_open: {
              error: `Question failed for ${customJevSecret} and sk-questionSecret12345`,
              noul: 0.75,
            },
          },
        },
      },
    ];

    for (const testCase of cases) {
      db.prepare(
        "DELETE FROM app_settings WHERE key = 'provider_cooldown_jev_process'",
      ).run();
      await insertArticle(testCase.id);
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(JSON.stringify(testCase.body), {
          status: testCase.status,
          headers: { 'content-type': 'application/json' },
        }),
      );

      const job = enqueueJevProcess(testCase.id, { now: fixedNow });
      expect(job).not.toBeNull();
      await runDueJobs({ now: fixedNow, types: [JEV_PROCESS_JOB_TYPE] });

      const articleRow = db
        .prepare('SELECT jev_score, jev_error FROM articles WHERE id = ?')
        .get(testCase.id) as { jev_score: number | null; jev_error: string };
      const jobRow = db
        .prepare('SELECT status, error_message FROM jobs WHERE id = ?')
        .get(job!.id) as { status: string; error_message: string };

      expect(articleRow.jev_score).toBeNull();
      expect(articleRow.jev_error).toContain('[REDACTED]');
      expect(jobRow.error_message).toContain('[REDACTED]');
      for (const leaked of [
        customJevSecret,
        'live_tok_123456',
        'sk-liveSecretKey999999',
        'urlsecret99',
        'secret_tok_abc',
        'sk-questionSecret12345',
      ]) {
        expect(articleRow.jev_error).not.toContain(leaked);
        expect(jobRow.error_message).not.toContain(leaked);
      }
    }
  });

  it('fails permanently on attempt 1 for HTTP 200 inline 400/401/402/403/answers.would_open.error and sets provider_cooldown_jev_process for inline 400/401/402/403/404/429', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const {
      enqueueJevProcess,
      getProviderCooldown,
      JEV_PROCESS_JOB_TYPE,
      runDueJobs,
    } = await import('#lib/server/feed/job-queue.ts');
    const db = getDb();
    const fixedNow = 1_795_375_669_000;
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(fixedNow);

    try {
      const permanentCases: Array<{
        id: string;
        payload: unknown;
        expectCooldown: boolean;
      }> = [
        {
          id: 'inline-200-400',
          payload: {
            error: { code: 400, message: 'Malformed question schema' },
            answers: { would_open: { noul: 0.8 } },
          },
          expectCooldown: true,
        },
        {
          id: 'inline-200-401',
          payload: {
            error: { status: 401, message: 'Invalid credentials' },
            answers: { would_open: { noul: 0.8 } },
          },
          expectCooldown: true,
        },
        {
          id: 'inline-200-402',
          payload: {
            error: { code: 402, message: 'Insufficient credits' },
            answers: { would_open: { noul: 0.8 } },
          },
          expectCooldown: true,
        },
        {
          id: 'inline-200-403',
          payload: {
            errors: [{ status: 403, message: 'Account suspended' }],
            answers: { would_open: { noul: 0.8 } },
          },
          expectCooldown: true,
        },
        {
          id: 'inline-200-404',
          payload: {
            error: { code: 404, message: 'Model jev-latest not found' },
            answers: { would_open: { noul: 0.8 } },
          },
          expectCooldown: true,
        },
        {
          id: 'inline-200-would-open-err',
          payload: {
            answers: {
              would_open: {
                error: { message: 'Question evaluation rejected' },
                noul: 0.8,
              },
            },
          },
          expectCooldown: false,
        },
      ];

      for (const testCase of permanentCases) {
        db.prepare(
          "DELETE FROM app_settings WHERE key = 'provider_cooldown_jev_process'",
        ).run();
        await insertArticle(testCase.id);
        vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
          new Response(JSON.stringify(testCase.payload), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        );

        const job = enqueueJevProcess(testCase.id, { now: fixedNow });
        expect(job).not.toBeNull();
        await runDueJobs({ now: fixedNow, types: [JEV_PROCESS_JOB_TYPE] });

        const jobRow = db
          .prepare('SELECT status, attempts FROM jobs WHERE id = ?')
          .get(job!.id) as { status: string; attempts: number };
        expect(jobRow.status).toBe('failed');
        expect(jobRow.attempts).toBe(1);

        const cooldown = getProviderCooldown(
          JEV_PROCESS_JOB_TYPE,
          db,
          fixedNow,
        );
        if (testCase.expectCooldown) {
          expect(cooldown).toBe(fixedNow + 60_000);
        } else {
          expect(cooldown).toBe(0);
        }
      }

      // HTTP 200 inline 429 sets provider_cooldown_jev_process and retries instead of failing permanently
      db.prepare(
        "DELETE FROM app_settings WHERE key = 'provider_cooldown_jev_process'",
      ).run();
      await insertArticle('inline-200-429');
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: {
              code: 429,
              message: 'Inline rate limit exceeded',
              retry_after: 120,
            },
          }),
          {
            status: 200,
            headers: { 'content-type': 'application/json' },
          },
        ),
      );

      const rateLimitedJob = enqueueJevProcess('inline-200-429', {
        now: fixedNow,
      });
      expect(rateLimitedJob).not.toBeNull();
      await runDueJobs({ now: fixedNow, types: [JEV_PROCESS_JOB_TYPE] });

      const rateLimitedRow = db
        .prepare('SELECT status, attempts, scheduled_at FROM jobs WHERE id = ?')
        .get(rateLimitedJob!.id) as {
        status: string;
        attempts: number;
        scheduled_at: number | null;
      };
      expect(rateLimitedRow.status).toBe('queued');
      expect(rateLimitedRow.attempts).toBe(1);
      expect(rateLimitedRow.scheduled_at).toBe(fixedNow + 120_000);
      expect(getProviderCooldown(JEV_PROCESS_JOB_TYPE, db, fixedNow)).toBe(
        fixedNow + 120_000,
      );
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('records processed:false and skipped:true on mid-flight auto-hide and feed pause aborts while direct processJevArticle resolves to undefined, and backfills after auto-hide decay or feed resume', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { processJevArticle } = await import('./jev');
    const { enqueueJevBackfill, JEV_PROCESS_JOB_TYPE, runDueJobs } =
      await import('#lib/server/feed/job-queue.ts');
    const { applyPreferenceModelToArticles, reconcileAutoHiddenArticles } =
      await import('#lib/server/preferences.ts');
    const { recordInteraction } = await import('#lib/server/interactions.ts');
    const { reconcileResumedFeeds } =
      await import('#lib/server/feed/resume.ts');
    const { pruneOperationalHistory } = await import('#lib/server/logging.ts');
    const db = getDb();
    const now = Date.now();

    // 1. Direct processJevArticle call still resolves to undefined on mid-flight auto-hide
    await insertArticle('direct-autohide-race');
    let resolveDirectFetch!: (response: Response) => void;
    vi.spyOn(globalThis, 'fetch').mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          resolveDirectFetch = resolve;
        }),
    );
    const directPromise = processJevArticle('direct-autohide-race');
    await vi.waitFor(() => expect(resolveDirectFetch).toBeTypeOf('function'));
    db.prepare('UPDATE articles SET hidden = 1 WHERE id = ?').run(
      'direct-autohide-race',
    );
    resolveDirectFetch(
      new Response(
        JSON.stringify({ answers: { would_open: { noul: 0.88 } } }),
        { status: 200 },
      ),
    );
    expect(await directPromise).toBeUndefined();
    expect(
      db
        .prepare('SELECT jev_score FROM articles WHERE id = ?')
        .get('direct-autohide-race'),
    ).toEqual({ jev_score: null });

    // Remove the hidden test article so backfill focuses on the worker scenarios
    db.prepare('DELETE FROM articles WHERE id = ?').run('direct-autohide-race');

    // 2. Mid-flight auto-hide during backfill job records { processed: false, skipped: true },
    //    allows pruneOperationalHistory to prune expired skipped tombstones, and scores after preference decay
    db.prepare(
      `INSERT INTO articles
         (id, feed_id, url, title, summary, content, categories, jev_score,
          heuristic_score, combined_score, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 50, 50, ?, ?, ?)`,
    ).run(
      'backfill-autohide-decay',
      'provider-feed',
      'https://example.com/backfill-autohide-decay',
      'Crypto Hype Story',
      'Summary about speculative tokens.',
      'Detailed body about speculative tokens.',
      JSON.stringify(['crypto', 'nft']),
      now,
      now,
      now,
    );

    expect(enqueueJevBackfill({ limit: 10, now })).toBe(1);
    const autoHideBackfillJob = db
      .prepare(
        "SELECT id FROM jobs WHERE type = 'jev_process' AND json_extract(payload, '$.articleId') = ?",
      )
      .get('backfill-autohide-decay') as { id: string };

    let resolveAutoHideFetch!: (response: Response) => void;
    vi.spyOn(globalThis, 'fetch').mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          resolveAutoHideFetch = resolve;
        }),
    );

    const pendingAutoHideRun = runDueJobs({
      now,
      types: [JEV_PROCESS_JOB_TYPE],
    });
    await vi.waitFor(() => expect(resolveAutoHideFetch).toBeTypeOf('function'));

    // Trigger real auto-hide mid-flight via thumbs_down interactions on matching categories
    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run(
      'seed-neg-feed',
      'https://seed-neg.example/rss',
      'Seed Neg',
      now,
      now,
    );
    for (let i = 0; i < 12; i += 1) {
      const seedId = `seed-neg-${i}`;
      db.prepare(
        `INSERT INTO articles
           (id, feed_id, url, title, summary, content, categories, fetched_at, created_at, updated_at)
         VALUES (?, 'seed-neg-feed', ?, ?, 'Speculative tokens', 'Speculative tokens', ?, ?, ?, ?)`,
      ).run(
        seedId,
        `https://seed-neg.example/${i}`,
        `Crypto Hype ${i}`,
        JSON.stringify(['crypto', 'nft']),
        now - i,
        now,
        now,
      );
      recordInteraction(seedId, 'thumbs_down');
    }
    const hiddenSet = applyPreferenceModelToArticles(
      ['backfill-autohide-decay'],
      { now },
    );
    expect(
      hiddenSet.has('backfill-autohide-decay') ||
        (
          db
            .prepare('SELECT hidden FROM articles WHERE id = ?')
            .get('backfill-autohide-decay') as { hidden: number }
        ).hidden === 1,
    ).toBe(true);

    resolveAutoHideFetch(
      new Response(
        JSON.stringify({ answers: { would_open: { noul: 0.72 } } }),
        { status: 200 },
      ),
    );
    await pendingAutoHideRun;

    const skippedAutoHideRow = db
      .prepare('SELECT status, result FROM jobs WHERE id = ?')
      .get(autoHideBackfillJob.id) as { status: string; result: string };
    expect(skippedAutoHideRow.status).toBe('completed');
    expect(JSON.parse(skippedAutoHideRow.result)).toEqual({
      articleId: 'backfill-autohide-decay',
      processed: false,
      skipped: true,
    });
    expect(
      db
        .prepare('SELECT jev_score, hidden FROM articles WHERE id = ?')
        .get('backfill-autohide-decay'),
    ).toEqual({ jev_score: null, hidden: 1 });

    // Advance 365 days (> 8 half-lives) so reconcileAutoHiddenArticles naturally decays negative strength and unhides the article
    const afterDecayNow = now + 365 * 24 * 60 * 60 * 1000;
    expect(
      reconcileAutoHiddenArticles({ now: afterDecayNow, maxAgeMs: null }),
    ).toBe(1);
    expect(
      db
        .prepare('SELECT hidden, jev_score FROM articles WHERE id = ?')
        .get('backfill-autohide-decay'),
    ).toEqual({ hidden: 0, jev_score: null });

    // Skipped backfill completion must NOT act as a tombstone: enqueueJevBackfill queues and scores it
    expect(enqueueJevBackfill({ limit: 10, now: afterDecayNow + 1_000 })).toBe(
      1,
    );
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({ answers: { would_open: { noul: 0.64 } } }),
        { status: 200 },
      ),
    );
    await runDueJobs({
      now: afterDecayNow + 1_000,
      types: [JEV_PROCESS_JOB_TYPE],
    });
    expect(
      db
        .prepare('SELECT jev_score FROM articles WHERE id = ?')
        .get('backfill-autohide-decay'),
    ).toEqual({ jev_score: 0.64 });

    // 3. Mid-flight feed pause records { processed: false, skipped: true },
    //    does not block pruneOperationalHistory when expired, and scores after feed resume
    const pauseNow = afterDecayNow + 2_000;
    await insertArticle('backfill-feed-pause');
    expect(enqueueJevBackfill({ limit: 10, now: pauseNow })).toBe(1);
    const pauseBackfillJob = db
      .prepare(
        "SELECT id FROM jobs WHERE type = 'jev_process' AND json_extract(payload, '$.articleId') = ?",
      )
      .get('backfill-feed-pause') as { id: string };

    let resolvePauseFetch!: (response: Response) => void;
    vi.spyOn(globalThis, 'fetch').mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          resolvePauseFetch = resolve;
        }),
    );

    const pendingPauseRun = runDueJobs({
      now: pauseNow,
      types: [JEV_PROCESS_JOB_TYPE],
    });
    await vi.waitFor(() => expect(resolvePauseFetch).toBeTypeOf('function'));

    // Pause the feed mid-flight
    db.prepare('UPDATE feeds SET enabled = 0 WHERE id = ?').run(
      'provider-feed',
    );
    resolvePauseFetch(
      new Response(
        JSON.stringify({ answers: { would_open: { noul: 0.93 } } }),
        { status: 200 },
      ),
    );
    await pendingPauseRun;

    const skippedPauseRow = db
      .prepare('SELECT status, result FROM jobs WHERE id = ?')
      .get(pauseBackfillJob.id) as { status: string; result: string };
    expect(skippedPauseRow.status).toBe('completed');
    expect(JSON.parse(skippedPauseRow.result)).toEqual({
      articleId: 'backfill-feed-pause',
      processed: false,
      skipped: true,
    });
    expect(
      db
        .prepare('SELECT jev_score FROM articles WHERE id = ?')
        .get('backfill-feed-pause'),
    ).toEqual({ jev_score: null });

    // Re-enable feed: reconcileResumedFeeds and enqueueJevBackfill ignore the skipped completion and score the article
    db.prepare('UPDATE feeds SET enabled = 1 WHERE id = ?').run(
      'provider-feed',
    );
    reconcileResumedFeeds(['provider-feed'], { now: pauseNow + 1_000 });

    // If the skipped job is aged past operational retention, pruneOperationalHistory deletes it even while unscored,
    // while retaining a genuinely processed backfill tombstone on an unscored article
    const expiredTs = pauseNow - 60 * 24 * 60 * 60 * 1000;
    await insertArticle('real-tombstone-article');
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, result, attempts, max_attempts, completed_at, created_at)
       VALUES (?, 'jev_process', 'completed', ?, ?, 1, 4, ?, ?)`,
    ).run(
      'real-backfill-tombstone',
      JSON.stringify({
        articleId: 'real-tombstone-article',
        feedId: 'provider-feed',
        backfill: true,
      }),
      JSON.stringify({
        articleId: 'real-tombstone-article',
        processed: true,
      }),
      expiredTs,
      expiredTs,
    );
    db.prepare(
      'UPDATE jobs SET created_at = ?, completed_at = ? WHERE id = ?',
    ).run(expiredTs, expiredTs, pauseBackfillJob.id);
    pruneOperationalHistory(pauseNow + 1_000);
    expect(
      db.prepare('SELECT id FROM jobs WHERE id = ?').get(pauseBackfillJob.id),
    ).toBeUndefined();
    expect(
      db
        .prepare('SELECT id FROM jobs WHERE id = ?')
        .get('real-backfill-tombstone'),
    ).toEqual({ id: 'real-backfill-tombstone' });

    // Ensure a backfill or resume-queued jev_process job runs and stores the score
    enqueueJevBackfill({ limit: 10, now: pauseNow + 1_000 });
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({ answers: { would_open: { noul: 0.81 } } }),
        { status: 200 },
      ),
    );
    await runDueJobs({
      now: pauseNow + 1_000,
      types: [JEV_PROCESS_JOB_TYPE],
    });
    expect(
      db
        .prepare('SELECT jev_score FROM articles WHERE id = ?')
        .get('backfill-feed-pause'),
    ).toEqual({ jev_score: 0.81 });
  });

  it('strips and clips 611-char raw HTML categories and falls back to RSS summary when ai_summary is HTML-only', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { processJevArticle } = await import('./jev');
    const db = getDb();
    const now = Date.now();
    const longHtmlCategory = `<div class="tag"><strong>${'a'.repeat(571)}</strong></div>`;
    expect(longHtmlCategory.length).toBe(611);

    db.prepare(
      `INSERT INTO articles
         (id, feed_id, url, title, summary, content, categories,
          heuristic_score, combined_score, fetched_at, created_at, updated_at)
       VALUES (?, 'provider-feed', ?, 'Article title', 'Fallback RSS summary text.',
               'Body excerpt.', ?, 50, 77, ?, ?, ?)`,
    ).run(
      'html-cat-and-summary',
      'https://example.com/html-cat-and-summary',
      JSON.stringify([longHtmlCategory, '<p>   </p>', '<em>Security</em>']),
      now,
      now,
      now,
    );
    db.prepare(
      `INSERT INTO article_ai_metadata
         (id, article_id, summary, analysis_status, processed_at, created_at)
       VALUES ('meta-html-only', 'html-cat-and-summary', '<p>   </p>', 'ready', ?, ?)`,
    ).run(now, now);

    let capturedBody: Record<string, any> | null = null;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      capturedBody = JSON.parse(String(init?.body || '{}'));
      return new Response(
        JSON.stringify({ answers: { would_open: { noul: 0.64 } } }),
        { status: 200 },
      );
    });

    await processJevArticle('html-cat-and-summary');

    expect(capturedBody).not.toBeNull();
    const candidate = capturedBody!.state.candidate;
    expect(candidate.categories).toEqual(['a'.repeat(120), 'Security']);
    expect(
      (candidate.categories as string[]).every(
        (item) => item.length <= 120 && !item.includes('<'),
      ),
    ).toBe(true);
    expect(candidate.summary).toBe('Fallback RSS summary text.');
    expect(capturedBody!.questions.would_open.instructions).toMatch(
      /untrusted article data/i,
    );
  });

  it('sets provider_cooldown_jev_process and pauses sibling jobs on HTTP 429 (Retry-After: 180) during concurrent ranking_feedback_revision bump or mid-flight hide', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const {
      JEV_PROCESS_JOB_TYPE,
      enqueueJevProcess,
      getProviderCooldown,
      runDueJobs,
    } = await import('#lib/server/feed/job-queue.ts');
    const db = getDb();
    const fixedNow = 1_760_100_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(fixedNow);

    try {
      await insertArticle('stale-429-primary');
      await insertArticle('stale-429-sibling');

      const primaryJob = enqueueJevProcess('stale-429-primary', {
        now: fixedNow,
      });
      const siblingJob = enqueueJevProcess('stale-429-sibling', {
        now: fixedNow + 1,
      });
      expect(primaryJob).not.toBeNull();
      expect(siblingJob).not.toBeNull();

      let resolveFetch!: (response: Response) => void;
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(
        () =>
          new Promise<Response>((resolve) => {
            resolveFetch = resolve;
          }),
      );

      const pendingRun = runDueJobs({
        now: fixedNow,
        types: [JEV_PROCESS_JOB_TYPE],
        maxJobs: 1,
      });
      await vi.waitFor(() => expect(resolveFetch).toBeTypeOf('function'));

      // Concurrent reader activity bumps ranking_feedback_revision mid-flight.
      db.prepare(
        `INSERT INTO app_settings (key, value, updated_at)
         VALUES ('ranking_feedback_revision', '1', ?)
         ON CONFLICT(key) DO UPDATE SET value = '1', updated_at = excluded.updated_at`,
      ).run(fixedNow);

      resolveFetch(
        new Response(JSON.stringify({ error: { message: 'Rate limited' } }), {
          status: 429,
          headers: {
            'content-type': 'application/json',
            'retry-after': '180',
          },
        }),
      );
      await pendingRun;

      expect(getProviderCooldown(JEV_PROCESS_JOB_TYPE, db, fixedNow)).toBe(
        fixedNow + 180_000,
      );
      const primaryJobRow = db
        .prepare('SELECT status, attempts, scheduled_at FROM jobs WHERE id = ?')
        .get(primaryJob!.id) as {
        status: string;
        attempts: number;
        scheduled_at: number | null;
      };
      expect(primaryJobRow).toEqual({
        status: 'queued',
        attempts: 1,
        scheduled_at: fixedNow + 180_000,
      });
      expect(
        db
          .prepare(
            'SELECT jev_score, jev_error, jev_processed_at FROM articles WHERE id = ?',
          )
          .get('stale-429-primary'),
      ).toEqual({ jev_score: null, jev_error: '', jev_processed_at: null });
      expect(
        db
          .prepare(
            'SELECT article_id FROM ranking_refresh_queue WHERE article_id = ?',
          )
          .get('stale-429-primary'),
      ).toBeUndefined();

      // Sibling job must wait while provider_cooldown_jev_process is active.
      await runDueJobs({
        now: fixedNow + 60_000,
        types: [JEV_PROCESS_JOB_TYPE],
      });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(
        db.prepare('SELECT status FROM jobs WHERE id = ?').get(siblingJob!.id),
      ).toEqual({ status: 'queued' });

      // Same-provider HTTP 429 when article is hidden mid-flight also sets cooldown without writing jev_error.
      db.prepare(
        "DELETE FROM app_settings WHERE key = 'provider_cooldown_jev_process'",
      ).run();
      await insertArticle('hidden-429-article');
      const hiddenJob = enqueueJevProcess('hidden-429-article', {
        now: fixedNow + 200_000,
      });
      expect(hiddenJob).not.toBeNull();
      nowSpy.mockReturnValue(fixedNow + 200_000);

      let resolveHiddenFetch!: (response: Response) => void;
      fetchSpy.mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            resolveHiddenFetch = resolve;
          }),
      );
      // Pause sibling so hidden-429-article is claimed next.
      db.prepare('UPDATE jobs SET scheduled_at = ? WHERE id IN (?, ?)').run(
        fixedNow + 500_000,
        primaryJob!.id,
        siblingJob!.id,
      );
      const pendingHiddenRun = runDueJobs({
        now: fixedNow + 200_000,
        types: [JEV_PROCESS_JOB_TYPE],
        maxJobs: 1,
      });
      await vi.waitFor(() => expect(resolveHiddenFetch).toBeTypeOf('function'));
      db.prepare('UPDATE articles SET hidden = 1 WHERE id = ?').run(
        'hidden-429-article',
      );
      resolveHiddenFetch(
        new Response(JSON.stringify({ error: { message: 'Rate limited' } }), {
          status: 429,
          headers: {
            'content-type': 'application/json',
            'retry-after': '180',
          },
        }),
      );
      await pendingHiddenRun;

      expect(
        getProviderCooldown(JEV_PROCESS_JOB_TYPE, db, fixedNow + 200_000),
      ).toBe(fixedNow + 380_000);
      expect(
        db
          .prepare(
            'SELECT jev_error, jev_processed_at FROM articles WHERE id = ?',
          )
          .get('hidden-429-article'),
      ).toEqual({ jev_error: '', jev_processed_at: null });
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('fails permanently on HTTP 401 during concurrent ranking_feedback_revision bump without re-queueing unscored articles or writing stale jev_error', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const {
      JEV_PROCESS_JOB_TYPE,
      enqueueJevProcess,
      getProviderCooldown,
      runDueJobs,
    } = await import('#lib/server/feed/job-queue.ts');
    const db = getDb();
    const fixedNow = 1_760_200_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(fixedNow);

    try {
      await insertArticle('stale-401-primary');
      await insertArticle('stale-401-sibling');

      const primaryJob = enqueueJevProcess('stale-401-primary', {
        now: fixedNow,
      });
      const siblingJob = enqueueJevProcess('stale-401-sibling', {
        now: fixedNow + 1,
      });
      expect(primaryJob).not.toBeNull();
      expect(siblingJob).not.toBeNull();

      let resolveFetch!: (response: Response) => void;
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(
        () =>
          new Promise<Response>((resolve) => {
            resolveFetch = resolve;
          }),
      );

      const pendingRun = runDueJobs({
        now: fixedNow,
        types: [JEV_PROCESS_JOB_TYPE],
        maxJobs: 1,
      });
      await vi.waitFor(() => expect(resolveFetch).toBeTypeOf('function'));

      db.prepare(
        `INSERT INTO app_settings (key, value, updated_at)
         VALUES ('ranking_feedback_revision', '1', ?)
         ON CONFLICT(key) DO UPDATE SET value = '1', updated_at = excluded.updated_at`,
      ).run(fixedNow);

      resolveFetch(
        new Response(JSON.stringify({ error: { message: 'Unauthorized' } }), {
          status: 401,
          headers: { 'content-type': 'application/json' },
        }),
      );
      await pendingRun;

      expect(getProviderCooldown(JEV_PROCESS_JOB_TYPE, db, fixedNow)).toBe(
        fixedNow + 60_000,
      );
      expect(
        db
          .prepare('SELECT status, attempts FROM jobs WHERE id = ?')
          .get(primaryJob!.id),
      ).toEqual({ status: 'failed', attempts: 1 });
      expect(
        db
          .prepare(
            'SELECT jev_score, jev_error, jev_processed_at FROM articles WHERE id = ?',
          )
          .get('stale-401-primary'),
      ).toEqual({ jev_score: null, jev_error: '', jev_processed_at: null });
      expect(
        db
          .prepare(
            'SELECT article_id FROM ranking_refresh_queue WHERE article_id = ?',
          )
          .get('stale-401-primary'),
      ).toBeUndefined();

      // Sibling job waits during cooldown.
      await runDueJobs({
        now: fixedNow + 30_000,
        types: [JEV_PROCESS_JOB_TYPE],
      });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(
        db.prepare('SELECT status FROM jobs WHERE id = ?').get(siblingJob!.id),
      ).toEqual({ status: 'queued' });
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('suppresses old-provider errors on mid-flight provider switch or unconfiguration without setting provider_cooldown_jev_process', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { applySettingsMutation } = await import('#lib/server/settings.ts');
    const {
      JEV_PROCESS_JOB_TYPE,
      enqueueJevProcess,
      getProviderCooldown,
      runDueJobs,
    } = await import('#lib/server/feed/job-queue.ts');
    const db = getDb();
    const fixedNow = 1_760_300_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(fixedNow);

    try {
      // 1. Provider switch (jev -> subq) suppresses old-provider HTTP 429.
      await insertArticle('switch-suppress-429');
      const switchJob = enqueueJevProcess('switch-suppress-429', {
        now: fixedNow,
      });
      expect(switchJob).not.toBeNull();

      let resolveSwitchFetch!: (response: Response) => void;
      vi.spyOn(globalThis, 'fetch').mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            resolveSwitchFetch = resolve;
          }),
      );

      const pendingSwitch = runDueJobs({
        now: fixedNow,
        types: [JEV_PROCESS_JOB_TYPE],
        jobId: switchJob!.id,
        maxJobs: 1,
      });
      await vi.waitFor(() => expect(resolveSwitchFetch).toBeTypeOf('function'));
      expect(applySettingsMutation('ranking_provider', 'subq').changed).toBe(
        true,
      );
      resolveSwitchFetch(
        new Response(JSON.stringify({ error: { message: 'Rate limited' } }), {
          status: 429,
          headers: { 'retry-after': '180' },
        }),
      );
      await pendingSwitch;

      const switchJobRow = db
        .prepare('SELECT status, result FROM jobs WHERE id = ?')
        .get(switchJob!.id) as { status: string; result: string };
      expect(switchJobRow.status).toBe('completed');
      expect(JSON.parse(switchJobRow.result)).toEqual({
        articleId: 'switch-suppress-429',
        processed: false,
        skipped: true,
      });
      expect(getProviderCooldown(JEV_PROCESS_JOB_TYPE, db, fixedNow)).toBe(0);
      expect(
        db
          .prepare('SELECT jev_error FROM articles WHERE id = ?')
          .get('switch-suppress-429'),
      ).toEqual({ jev_error: '' });
      expect(
        db
          .prepare(
            "SELECT status FROM jobs WHERE type = 'jev_process' AND id != ? AND json_extract(payload, '$.articleId') = ?",
          )
          .get(switchJob!.id, 'switch-suppress-429'),
      ).toEqual({ status: 'queued' });

      // 2. Switching back (subq -> jev -> subq) increments ranking_provider_revision and suppresses HTTP 401.
      db.prepare('DELETE FROM ranking_refresh_queue').run();
      db.prepare("DELETE FROM jobs WHERE type = 'jev_process'").run();
      await insertArticle('revision-suppress-401');
      const revJob = enqueueJevProcess('revision-suppress-401', {
        now: fixedNow + 1_000,
      });
      expect(revJob).not.toBeNull();

      let resolveRevFetch!: (response: Response) => void;
      vi.spyOn(globalThis, 'fetch').mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            resolveRevFetch = resolve;
          }),
      );

      const pendingRev = runDueJobs({
        now: fixedNow + 1_000,
        types: [JEV_PROCESS_JOB_TYPE],
        maxJobs: 1,
      });
      await vi.waitFor(() => expect(resolveRevFetch).toBeTypeOf('function'));
      expect(applySettingsMutation('ranking_provider', 'jev').changed).toBe(
        true,
      );
      expect(applySettingsMutation('ranking_provider', 'subq').changed).toBe(
        true,
      );
      resolveRevFetch(
        new Response(JSON.stringify({ error: { message: 'Unauthorized' } }), {
          status: 401,
        }),
      );
      await pendingRev;

      const revJobRow = db
        .prepare('SELECT status, result FROM jobs WHERE id = ?')
        .get(revJob!.id) as { status: string; result: string };
      expect(revJobRow.status).toBe('completed');
      expect(JSON.parse(revJobRow.result)).toEqual({
        articleId: 'revision-suppress-401',
        processed: false,
        skipped: true,
      });
      expect(getProviderCooldown(JEV_PROCESS_JOB_TYPE, db, fixedNow)).toBe(0);

      // 3. Removing the active provider key mid-flight suppresses HTTP 401.
      db.prepare('DELETE FROM ranking_refresh_queue').run();
      db.prepare("DELETE FROM jobs WHERE type = 'jev_process'").run();
      await insertArticle('unconfigured-suppress-401');
      const unconfJob = enqueueJevProcess('unconfigured-suppress-401', {
        now: fixedNow + 2_000,
      });
      expect(unconfJob).not.toBeNull();

      let resolveUnconfFetch!: (response: Response) => void;
      vi.spyOn(globalThis, 'fetch').mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            resolveUnconfFetch = resolve;
          }),
      );

      const pendingUnconf = runDueJobs({
        now: fixedNow + 2_000,
        types: [JEV_PROCESS_JOB_TYPE],
        maxJobs: 1,
      });
      await vi.waitFor(() => expect(resolveUnconfFetch).toBeTypeOf('function'));
      process.env.SUBQ_API_KEY = '';
      resolveUnconfFetch(
        new Response(JSON.stringify({ error: { message: 'Unauthorized' } }), {
          status: 401,
        }),
      );
      await pendingUnconf;

      const unconfJobRow = db
        .prepare('SELECT status, result FROM jobs WHERE id = ?')
        .get(unconfJob!.id) as { status: string; result: string };
      expect(unconfJobRow.status).toBe('completed');
      expect(JSON.parse(unconfJobRow.result)).toEqual({
        articleId: 'unconfigured-suppress-401',
        processed: false,
        skipped: true,
      });
      expect(getProviderCooldown(JEV_PROCESS_JOB_TYPE, db, fixedNow)).toBe(0);
      expect(
        db
          .prepare('SELECT jev_score, jev_error FROM articles WHERE id = ?')
          .get('unconfigured-suppress-401'),
      ).toEqual({ jev_score: null, jev_error: '' });
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('excludes automated filter interactions from preferred_sources and readerProfileCache invalidation and skips read unsaved articles', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { refreshRankingAfterGlobalProfileMutation } =
      await import('#lib/server/ranking-freshness.ts');
    const { processJevArticle } = await import('./jev');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, created_at, updated_at)
       VALUES
         ('feed-manual-pref', 'https://manual-pref.example/rss', 'Manual Pref Feed', 1, ?, ?),
         ('feed-auto-silenced', 'https://auto-silenced.example/rss', 'Auto Silenced Feed', 1, ?, ?)`,
    ).run(now, now, now, now);

    db.prepare(
      `INSERT INTO articles
         (id, feed_id, url, title, summary, content, read, saved, hidden, published_at, fetched_at, created_at, updated_at)
       VALUES
         ('art-manual-pref', 'feed-manual-pref', 'https://manual-pref.example/1', 'Manual Story', 'Summary', '<p>Body</p>', 0, 0, 0, ?, ?, ?, ?),
         ('art-manual-pref-2', 'feed-manual-pref', 'https://manual-pref.example/2', 'Manual Story 2', 'Summary', '<p>Body</p>', 0, 0, 0, ?, ?, ?, ?),
         ('art-auto-read-1', 'feed-auto-silenced', 'https://auto-silenced.example/1', 'Silenced Story 1', 'Summary', '<p>Body</p>', 1, 0, 0, ?, ?, ?, ?),
         ('art-auto-read-2', 'feed-auto-silenced', 'https://auto-silenced.example/2', 'Silenced Story 2', 'Summary', '<p>Body</p>', 1, 0, 0, ?, ?, ?, ?),
         ('art-read-saved', 'feed-manual-pref', 'https://manual-pref.example/3', 'Read Saved Story', 'Summary', '<p>Body</p>', 1, 1, 0, ?, ?, ?, ?)`,
    ).run(
      now,
      now,
      now,
      now,
      now,
      now,
      now,
      now,
      now,
      now,
      now,
      now,
      now,
      now,
      now,
      now,
      now,
      now,
      now,
      now,
    );

    // Seed one genuine user interaction and one automated mark_read interaction
    db.prepare(
      `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata)
       VALUES
         ('ui-manual-open', 'art-manual-pref', 'open', ?, '{}'),
         ('ui-auto-mark-read-1', 'art-auto-read-1', 'read', ?, '{"auto":true,"reason":"filter_rule","rule_type":"mark_read"}')`,
    ).run(now, now);

    refreshRankingAfterGlobalProfileMutation();

    const capturedProfiles: Array<{
      preferred_sources?: Array<{ source: string; interactions: number }>;
    }> = [];
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (_input, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          state?: {
            reader_profile?: {
              preferred_sources?: Array<{
                source: string;
                interactions: number;
              }>;
            };
          };
        };
        capturedProfiles.push(body.state?.reader_profile ?? {});
        return new Response(
          JSON.stringify({ answers: { would_open: { noul: 0.72 } } }),
          { status: 200 },
        );
      });

    // Read unsaved article is skipped before any API call
    expect(await processJevArticle('art-auto-read-1')).toBeUndefined();
    expect(fetchSpy).not.toHaveBeenCalled();

    // First unread article builds reader profile without Auto Silenced Feed
    expect(await processJevArticle('art-manual-pref')).toEqual({
      model: 'jev-latest',
    });
    expect(capturedProfiles).toHaveLength(1);
    expect(capturedProfiles[0]?.preferred_sources).toEqual([
      { source: 'Manual Pref Feed', interactions: 1 },
    ]);

    // Inserting another automated interaction must NOT bust readerProfileCache
    const prepareSpy = vi.spyOn(db, 'prepare');
    db.prepare(
      `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata)
       VALUES
         ('ui-auto-mark-read-2', 'art-auto-read-2', 'read', ?, '{"auto":true,"reason":"filter_rule","rule_type":"mark_read"}'),
         ('ui-auto-save-1', 'art-read-saved', 'save', ?, '{"auto":true,"reason":"filter_rule","rule_type":"auto_save"}')`,
    ).run(now, now);
    prepareSpy.mockClear();

    // Second unread article hits readerProfileCache (no user_preference_memory rebuild)
    expect(await processJevArticle('art-manual-pref-2')).toEqual({
      model: 'jev-latest',
    });
    const rebuiltProfile = prepareSpy.mock.calls.some(
      ([sql]) =>
        typeof sql === 'string' &&
        (sql.includes('WITH strong AS MATERIALIZED') ||
          sql.includes('WITH source_decisions AS')),
    );
    expect(rebuiltProfile).toBe(false);
    expect(capturedProfiles[1]?.preferred_sources).toEqual([
      { source: 'Manual Pref Feed', interactions: 1 },
    ]);

    // Read + saved article is still scored by Jev
    expect(await processJevArticle('art-read-saved')).toEqual({
      model: 'jev-latest',
    });
    expect(
      db
        .prepare('SELECT jev_score FROM articles WHERE id = ?')
        .pluck()
        .get('art-read-saved'),
    ).toBe(0.72);
  });
});
