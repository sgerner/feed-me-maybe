import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { variables } from '../../env.ts';
import { loadPrivateEnvModule, type PrivateEnvKey } from './env.ts';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');

const ALL_PRIVATE_KEYS: PrivateEnvKey[] = [
  'APP_PASSWORD',
  'APP_SECRET',
  'COOKIE_SECURE',
  'DATABASE_URL',
  'JEV_API_KEY',
  'JEV_API_KEY_FILE',
  'JEV_API_URL',
  'PROXY_BASE_URL',
  'REDDIT_BASE_URL',
  'REDDIT_USER_AGENT',
  'SUBQ_API_KEY',
  'SUBQ_API_KEY_FILE',
  'TTS_BASE_URL',
  'TYPESAFE_API_KEY',
  'TYPESAFE_API_KEY_FILE',
  'TYPESAFE_API_URL',
];

describe('private environment configuration and guarded loader', () => {
  const savedEnv = new Map<string, string | undefined>();

  function touchEnv(key: PrivateEnvKey, value: string | undefined): void {
    if (!savedEnv.has(key)) {
      savedEnv.set(key, process.env[key]);
    }
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }

  afterEach(() => {
    for (const [key, value] of savedEnv.entries()) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    savedEnv.clear();
    vi.doUnmock('$app/env/private');
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it('declares all optional ranking, Reddit, proxy, auth, and database keys in src/env.ts and .env.example', () => {
    expect(Object.keys(variables).sort()).toEqual([...ALL_PRIVATE_KEYS].sort());

    const dotenvExample = readFileSync(join(REPO_ROOT, '.env.example'), 'utf8');
    for (const key of ALL_PRIVATE_KEYS) {
      expect(dotenvExample).toMatch(new RegExp(`^#?\\s*${key}=`, 'm'));
    }
  });

  it('catches ERR_MODULE_NOT_FOUND and MODULE_NOT_FOUND while rethrowing unexpected errors', async () => {
    const esmMissing = Object.assign(new Error('Cannot find module'), {
      code: 'ERR_MODULE_NOT_FOUND',
    });
    const cjsMissing = Object.assign(new Error('Cannot find module'), {
      code: 'MODULE_NOT_FOUND',
    });

    await expect(
      loadPrivateEnvModule(async () => {
        throw esmMissing;
      }),
    ).resolves.toEqual({});

    await expect(
      loadPrivateEnvModule(async () => {
        throw cjsMissing;
      }),
    ).resolves.toEqual({});

    const unexpected = Object.assign(new SyntaxError('Broken env config'), {
      code: 'ERR_INVALID_PACKAGE_CONFIG',
    });
    await expect(
      loadPrivateEnvModule(async () => {
        throw unexpected;
      }),
    ).rejects.toThrow(unexpected);
  });

  it('falls back to $app/env/private and preserves runtime and empty-string overrides', async () => {
    touchEnv('JEV_API_KEY', undefined);
    touchEnv('REDDIT_USER_AGENT', undefined);

    vi.resetModules();
    vi.doMock('$app/env/private', () => ({
      JEV_API_KEY: 'dotenv-jev-key',
      REDDIT_USER_AGENT: 'dotenv-reddit-agent/1.0',
    }));

    const { readPrivateEnv } = await import('./env.ts');
    expect(readPrivateEnv('JEV_API_KEY')).toBe('dotenv-jev-key');
    expect(readPrivateEnv('REDDIT_USER_AGENT')).toBe('dotenv-reddit-agent/1.0');

    touchEnv('JEV_API_KEY', 'runtime-jev-key');
    expect(readPrivateEnv('JEV_API_KEY')).toBe('runtime-jev-key');

    // Empty-string overrides in Vitest must not fall back to $app/env/private.
    touchEnv('JEV_API_KEY', '');
    expect(readPrivateEnv('JEV_API_KEY')).toBe('');
  });

  it('applies runtime mutations immediately in password, session, proxy, and Reddit modules', async () => {
    touchEnv('APP_PASSWORD', undefined);
    touchEnv('COOKIE_SECURE', undefined);
    touchEnv('PROXY_BASE_URL', undefined);
    touchEnv('REDDIT_BASE_URL', undefined);
    touchEnv('REDDIT_USER_AGENT', undefined);

    vi.resetModules();
    vi.doMock('$app/env/private', () => ({
      APP_PASSWORD: 'dotenv-password',
      COOKIE_SECURE: 'true',
      PROXY_BASE_URL: 'https://dotenv-proxy.example.workers.dev',
      REDDIT_BASE_URL: '',
      REDDIT_USER_AGENT: 'dotenv-agent/2.0',
    }));

    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { verifyPassword } = await import('./auth/password.ts');
    const { shouldUseSecureCookies } = await import('./auth/session.ts');
    const { getConfiguredProxyBaseUrl, hasConfiguredProxy } =
      await import('./proxy.ts');

    expect(verifyPassword('dotenv-password')).toBe(true);
    expect(verifyPassword('wrong-password')).toBe(false);
    expect(
      shouldUseSecureCookies({ url: 'http://192.168.1.50:3000/login' }),
    ).toBe(true);
    expect(getConfiguredProxyBaseUrl()).toBe(
      'https://dotenv-proxy.example.workers.dev/',
    );
    expect(hasConfiguredProxy()).toBe(true);

    touchEnv('COOKIE_SECURE', 'false');
    expect(
      shouldUseSecureCookies({ url: 'https://feed.example.com/login' }),
    ).toBe(false);

    touchEnv('COOKIE_SECURE', '');
    expect(
      shouldUseSecureCookies({ url: 'http://192.168.1.50:3000/login' }),
    ).toBe(false);

    touchEnv('APP_PASSWORD', 'rotated-runtime-password');
    expect(verifyPassword('dotenv-password')).toBe(false);
    expect(verifyPassword('rotated-runtime-password')).toBe(true);

    touchEnv('APP_PASSWORD', '');
    expect(verifyPassword('rotated-runtime-password')).toBe(false);
    expect(verifyPassword('')).toBe(false);
    expect(errorSpy).toHaveBeenCalled();

    touchEnv('PROXY_BASE_URL', 'https://runtime-proxy.example.workers.dev');
    expect(getConfiguredProxyBaseUrl()).toBe(
      'https://runtime-proxy.example.workers.dev/',
    );
    expect(hasConfiguredProxy()).toBe(true);

    touchEnv('PROXY_BASE_URL', 'ftp://unsupported-scheme.example.com');
    touchEnv('REDDIT_BASE_URL', 'https://reddit-fallback.example.workers.dev');
    expect(getConfiguredProxyBaseUrl()).toBe(
      'https://reddit-fallback.example.workers.dev/',
    );
    expect(hasConfiguredProxy()).toBe(true);

    touchEnv('PROXY_BASE_URL', '');
    touchEnv('REDDIT_BASE_URL', 'not-a-valid-url');
    expect(getConfiguredProxyBaseUrl()).toBeUndefined();
    expect(hasConfiguredProxy()).toBe(false);
  });

  it('uses REDDIT_USER_AGENT from $app/env/private in Reddit source and comments fetches', async () => {
    touchEnv('REDDIT_USER_AGENT', undefined);
    touchEnv('PROXY_BASE_URL', '');
    touchEnv('REDDIT_BASE_URL', '');

    vi.resetModules();
    vi.doMock('node:dns/promises', () => ({
      default: {
        lookup: vi.fn().mockResolvedValue([{ address: '8.8.8.8', family: 4 }]),
      },
    }));
    vi.doMock('$app/env/private', () => ({
      REDDIT_USER_AGENT: 'custom:dotenv-reddit:v2.0 (by /u/tester)',
      PROXY_BASE_URL: '',
      REDDIT_BASE_URL: '',
    }));

    const fetchMock = vi.fn().mockImplementation(async (input: unknown) => {
      const url = String(input);
      if (url.includes('.rss')) {
        return new Response('blocked', {
          status: 403,
          headers: { 'content-type': 'text/html' },
        });
      }
      if (url.includes('/comments/')) {
        return new Response(JSON.stringify([{}, { data: { children: [] } }]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ data: { children: [] } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const { fetchRedditSource, normalizeRedditUrl } =
      await import('./sources/reddit.ts');
    const source = normalizeRedditUrl('https://www.reddit.com/r/sveltejs');
    await fetchRedditSource(source);

    const rssCall = fetchMock.mock.calls.find(([url]) =>
      String(url).includes('.rss'),
    );
    expect(rssCall?.[1]?.headers).toMatchObject({
      'User-Agent': 'custom:dotenv-reddit:v2.0 (by /u/tester)',
    });

    const jsonCall = fetchMock.mock.calls.find(([url]) =>
      String(url).includes('.json'),
    );
    expect(jsonCall?.[1]?.headers).toMatchObject({
      'User-Agent': 'custom:dotenv-reddit:v2.0 (by /u/tester)',
    });

    fetchMock.mockClear();
    await fetchRedditSource(source, {
      userAgent: '  per-feed:override:v3.0 (by /u/feedowner)  ',
    });
    const overrideRssCall = fetchMock.mock.calls.find(([url]) =>
      String(url).includes('.rss'),
    );
    const overrideJsonCall = fetchMock.mock.calls.find(([url]) =>
      String(url).includes('.json'),
    );
    expect(overrideRssCall?.[1]?.headers).toMatchObject({
      'User-Agent': 'per-feed:override:v3.0 (by /u/feedowner)',
    });
    expect(overrideJsonCall?.[1]?.headers).toMatchObject({
      'User-Agent': 'per-feed:override:v3.0 (by /u/feedowner)',
    });

    const { POST } =
      await import('../../routes/api/reddit/comments/+server.ts');
    const response = await POST({
      request: new Request('http://localhost/api/reddit/comments', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url: 'https://www.reddit.com/r/sveltejs/comments/abc123/topic/',
        }),
      }),
      locals: { sessionId: 'test-session' },
    } as Parameters<typeof POST>[0]);
    expect(response.status).toBe(200);
    const commentCall = fetchMock.mock.calls.find(([url]) =>
      String(url).includes('/comments/abc123/'),
    );
    expect(commentCall?.[1]?.headers).toMatchObject({
      'User-Agent': 'custom:dotenv-reddit:v2.0 (by /u/tester)',
    });
  });

  it('lets standalone Node CLI scripts import server modules and run outside Vite', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'feed-me-maybe-cli-env-'));
    try {
      const dbPath = join(tempDir, 'cli.db');
      const resultsPath = join(tempDir, 'results.jsonl');
      writeFileSync(resultsPath, '', 'utf8');

      const stripTypesProbe = `
        import { closeDb, getDb } from '#lib/server/db/index.ts';
        import { decrypt, encrypt } from '#lib/server/ai/crypto.ts';
        import { verifyPassword } from '#lib/server/auth/password.ts';
        import { shouldUseSecureCookies } from '#lib/server/auth/session.ts';
        import { getConfiguredProxyBaseUrl } from '#lib/server/proxy.ts';
        import { readPrivateEnv } from '#lib/server/env.ts';
        import { JEV_DECISION_QUESTIONS } from '#lib/server/ai/decision-input.ts';
        import { buildRankingPreferenceInput } from '#lib/server/ai/preference-input.ts';
        import { redactSecrets } from '#lib/server/ai/redact.ts';
        import { createAiClient } from '#lib/server/ai/client.ts';
        import { getAiConfigRevision } from '#lib/server/ai/runtime.ts';
        import { initializeDatabase } from '#lib/server/db/migrate.ts';
        import { sanitizeErrorDetails } from '#lib/server/logging.ts';
        import { validateCssSelector } from '#lib/server/archive.ts';
        import { listSavedSearches } from '#lib/server/saved-searches.ts';

        const db = getDb();
        const encrypted = encrypt('standalone-secret-payload');
        const roundTrip = decrypt(encrypted.encrypted, encrypted.nonce);
        const output = {
          dbOpen: db.open,
          roundTrip,
          passwordOk: verifyPassword('cli-password'),
          cookieSecureOverride: shouldUseSecureCookies({ url: 'https://example.com' }),
          proxyUrl: getConfiguredProxyBaseUrl(),
          redditUserAgent: readPrivateEnv('REDDIT_USER_AGENT'),
          hasWouldOpenQuestion: Boolean(JEV_DECISION_QUESTIONS.would_open),
          hasPreferenceHelper: typeof buildRankingPreferenceInput === 'function',
          hasRedactHelper: typeof redactSecrets === 'function',
          hasAiClientHelper: typeof createAiClient === 'function',
          hasAiRuntimeHelper: typeof getAiConfigRevision === 'function',
          hasMigrateHelper: typeof initializeDatabase === 'function',
          hasLoggingHelper: typeof sanitizeErrorDetails === 'function',
          hasArchiveHelper: typeof validateCssSelector === 'function',
          hasSavedSearchesHelper: typeof listSavedSearches === 'function',
        };
        closeDb();
        console.log(JSON.stringify(output));
      `;

      const cliEnv = {
        ...process.env,
        DATABASE_URL: dbPath,
        APP_SECRET: 'standalone-cli-secret-at-least-32-chars',
        APP_PASSWORD: 'cli-password',
        COOKIE_SECURE: 'false',
        PROXY_BASE_URL: 'https://cli-proxy.example.workers.dev',
        REDDIT_USER_AGENT: 'cli:feed-me-maybe:v1.0',
      };

      const rawOutput = execFileSync(
        process.execPath,
        [
          '--experimental-strip-types',
          '--input-type=module',
          '-e',
          stripTypesProbe,
        ],
        {
          cwd: REPO_ROOT,
          encoding: 'utf8',
          env: cliEnv,
        },
      );

      expect(JSON.parse(rawOutput.trim())).toEqual({
        dbOpen: true,
        roundTrip: 'standalone-secret-payload',
        passwordOk: true,
        cookieSecureOverride: false,
        proxyUrl: 'https://cli-proxy.example.workers.dev/',
        redditUserAgent: 'cli:feed-me-maybe:v1.0',
        hasWouldOpenQuestion: true,
        hasPreferenceHelper: true,
        hasRedactHelper: true,
        hasAiClientHelper: true,
        hasAiRuntimeHelper: true,
        hasMigrateHelper: true,
        hasLoggingHelper: true,
        hasArchiveHelper: true,
        hasSavedSearchesHelper: true,
      });

      const summaryOutput = execFileSync(
        process.execPath,
        [
          '--experimental-strip-types',
          'scripts/evaluate-decisions.ts',
          '--summarize',
          resultsPath,
        ],
        {
          cwd: REPO_ROOT,
          encoding: 'utf8',
        },
      );
      expect(JSON.parse(summaryOutput)).toMatchObject({
        callStats: {},
      });
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
