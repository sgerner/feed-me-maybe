import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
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

  it('deduplicates source preferences and ignores automatic hides', async () => {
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
      now,
      '{}',
    );
    insertInteraction.run(
      'profile-open-2',
      'profile-opened',
      'open',
      now + 1,
      '{}',
    );
    insertInteraction.run(
      'profile-read',
      'profile-opened',
      'read',
      now + 2,
      '{}',
    );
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

    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(
        new Response(
          JSON.stringify({ answers: { would_open: { noul: 0.82 } } }),
          { status: 200 },
        ),
      );
    await processJevArticle('profile-candidate');

    const payload = JSON.parse(String(fetchSpy.mock.calls[0][1]?.body));
    const profile = payload.state.reader_profile as {
      preferred_sources: Array<{ source: string; interactions: number }>;
      avoided_sources: Array<{ source: string; interactions: number }>;
    };
    expect(profile.preferred_sources).toContainEqual({
      source: 'Provider feed',
      interactions: 1,
    });
    expect(profile.avoided_sources).not.toContainEqual({
      source: 'Automatic Hide Feed',
      interactions: 1,
    });
    expect(profile.avoided_sources).toContainEqual({
      source: 'Manual Hide Feed',
      interactions: 1,
    });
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
    const { getDecayedStrength } = await import('#lib/server/preferences.ts');
    const { processJevArticle } = await import('./jev');
    const db = getDb();
    const now = Date.now();
    const fortyFiveDaysMs = 45 * 24 * 60 * 60 * 1000;

    expect(getDecayedStrength(0.8, now - fortyFiveDaysMs)).toBeCloseTo(0.4, 2);
    expect(getDecayedStrength(0.8, 0)).toBe(0.8);
    expect(getDecayedStrength(0.8, Number.NaN)).toBe(0.8);
    expect(
      getDecayedStrength(0.8, now - fortyFiveDaysMs, {
        decayMissingFromEpoch: true,
      }),
    ).toBeCloseTo(0.4, 2);
    expect(
      getDecayedStrength(1.4, now, { now, decayMissingFromEpoch: true }),
    ).toBe(1);
    expect(
      getDecayedStrength(1.4, now - fortyFiveDaysMs, {
        now,
        decayMissingFromEpoch: true,
      }),
    ).toBeCloseTo(0.5, 5);
    expect(getDecayedStrength(-0.2, now, { decayMissingFromEpoch: true })).toBe(
      0,
    );
    expect(
      getDecayedStrength(0.8, 0, { decayMissingFromEpoch: true }),
    ).toBeCloseTo(0, 6);
    expect(
      getDecayedStrength(0.8, Number.NaN, { decayMissingFromEpoch: true }),
    ).toBeCloseTo(0, 6);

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
      String(sql).includes('COUNT(DISTINCT a.id) AS interaction_count'),
    ).length;
    expect(interactionScansAfterFirst).toBe(2);

    expect(await processJevArticle('cache-art-2')).toEqual({
      model: 'jev-latest',
    });
    const interactionScansAfterSecond = prepareSpy.mock.calls.filter(([sql]) =>
      String(sql).includes('COUNT(DISTINCT a.id) AS interaction_count'),
    ).length;
    // Cached profile must not re-run the two user_interactions GROUP BY scans
    expect(interactionScansAfterSecond).toBe(2);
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
    const { updatePreferenceMemoryFromInteraction } =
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

    for (let i = 1; i <= 8; i++) {
      updatePreferenceMemoryFromInteraction(`jev-asym-${i}`, 'boost');
    }
    for (let i = 9; i <= 11; i++) {
      updatePreferenceMemoryFromInteraction(`jev-asym-${i}`, 'thumbs_down');
    }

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
      String(sql).includes('COUNT(DISTINCT a.id) AS interaction_count'),
    ).length;
    expect(scansAfterUndo).toBe(2);

    // Updating undone_at timestamp alone also invalidates cache signature
    db.prepare(
      "UPDATE user_interactions SET metadata = json_set(metadata, '$.undone_at', ?) WHERE id = 'ui-undo-1'",
    ).run(now + 500);
    await processJevArticle('undo-cache-cand-3');
    const scansAfterTimestampUpdate = prepareSpy.mock.calls.filter(([sql]) =>
      String(sql).includes('COUNT(DISTINCT a.id) AS interaction_count'),
    ).length;
    expect(scansAfterTimestampUpdate).toBe(4);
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
    insertUi.run('ui-up-1', 'art-untitled-pref', 'open', now, '{}');
    insertUi.run('ui-tp-1', 'art-titled-pref', 'thumbs_up', now + 1, '{}');
    insertUi.run('ui-ua-1', 'art-untitled-avoid', 'thumbs_down', now + 2, '{}');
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
});
