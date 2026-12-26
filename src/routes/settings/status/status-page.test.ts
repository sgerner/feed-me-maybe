import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
  mockGetDb,
  mockIsJevConfigured,
  mockIsRankingProviderConfigured,
  mockIsSubqConfigured,
  mockGetRankingProvider,
} = vi.hoisted(() => ({
  mockGetDb: vi.fn(),
  mockIsJevConfigured: vi.fn(),
  mockIsRankingProviderConfigured: vi.fn(),
  mockIsSubqConfigured: vi.fn(),
  mockGetRankingProvider: vi.fn(),
}));

vi.mock('#lib/server/db/index.ts', () => ({ getDb: mockGetDb }));
vi.mock('#lib/server/ai/jev.ts', () => ({
  isJevConfigured: mockIsJevConfigured,
  isRankingProviderConfigured: mockIsRankingProviderConfigured,
  isSubqConfigured: mockIsSubqConfigured,
}));
vi.mock('#lib/server/ranking-provider.ts', () => ({
  getRankingProvider: mockGetRankingProvider,
}));

import { load } from './+page.server';

function eventWithSession(sessionId: string | null) {
  return { locals: { sessionId } } as Parameters<typeof load>[0];
}

function createStatusDb() {
  const db = {
    prepare: vi.fn((sql: string) => ({
      get: vi.fn(() => {
        if (sql.includes('FROM feeds')) return { c: 2 };
        if (sql.includes('FROM articles')) {
          return sql.includes('total - missing AS scored')
            ? { total: 3, scored: 1, missing: 2 }
            : { c: 3 };
        }
        if (sql.includes("status = 'queued'")) return { c: 2 };
        return undefined;
      }),
      all: vi.fn(() => {
        if (sql.includes('GROUP BY status')) {
          return [
            { status: 'queued', count: 2 },
            { status: 'failed', count: 1 },
          ];
        }
        if (sql.includes('ORDER BY created_at DESC, id DESC')) {
          return [
            {
              id: 'jev-retried',
              status: 'queued',
              attempts: 2,
              max_attempts: 4,
              scheduled_at: 5000,
              error_message: 'Temporary provider error',
            },
            {
              id: 'jev-failed',
              status: 'failed',
              attempts: 4,
              max_attempts: 4,
              scheduled_at: null,
              error_message: 'Retry budget exhausted',
            },
          ];
        }
        return [];
      }),
    })),
  };

  return db;
}

describe('settings status page load', () => {
  beforeEach(() => {
    mockGetDb.mockReset();
    mockIsJevConfigured.mockReset();
    mockIsRankingProviderConfigured.mockReset();
    mockIsSubqConfigured.mockReset();
    mockGetRankingProvider.mockReset();
  });

  it('does not load status data without an authenticated session', async () => {
    const result = await load(eventWithSession(null));

    expect(result).toEqual({});
    expect(mockGetDb).not.toHaveBeenCalled();
    expect(mockIsJevConfigured).not.toHaveBeenCalled();
  });

  it('exposes Jev score totals and queued retry and failed job details', async () => {
    const db = createStatusDb();
    mockGetDb.mockReturnValue(db);
    mockIsJevConfigured.mockReturnValue(true);
    mockIsRankingProviderConfigured.mockReturnValue(true);
    mockIsSubqConfigured.mockReturnValue(false);
    mockGetRankingProvider.mockReturnValue('jev');

    const result = await load(eventWithSession('user-session'));

    expect(result).toMatchObject({
      feedCount: 2,
      articleCount: 3,
      jobCount: 2,
      jev: {
        configured: true,
        total: 3,
        scored: 1,
        missing: 2,
        jobs: [
          { status: 'queued', count: 2 },
          { status: 'failed', count: 1 },
        ],
        recentJobs: [
          {
            id: 'jev-retried',
            status: 'queued',
            attempts: 2,
            max_attempts: 4,
            scheduled_at: 5000,
            error_message: 'Temporary provider error',
          },
          {
            id: 'jev-failed',
            status: 'failed',
            attempts: 4,
            max_attempts: 4,
            scheduled_at: null,
            error_message: 'Retry budget exhausted',
          },
        ],
      },
      recentJobs: [],
      recentErrors: [],
    });
    expect(mockGetDb).toHaveBeenCalledOnce();
    expect(mockIsJevConfigured).toHaveBeenCalledOnce();
  });

  it('surfaces active cooldowns and article jev_error rows', async () => {
    const futureCooldown = Date.now() + 120_000;
    mockGetDb.mockReturnValue({
      prepare: vi.fn((sql: string) => ({
        get: vi.fn((param?: string) => {
          if (
            sql.includes('app_settings') &&
            param === 'provider_cooldown_jev_process'
          ) {
            return { due: futureCooldown };
          }
          if (sql.includes('FROM feeds')) return { c: 1 };
          if (sql.includes('total - missing AS scored')) {
            return { total: 1, scored: 0, missing: 1 };
          }
          if (sql.includes('FROM articles')) return { c: 1 };
          if (sql.includes('MIN(created_at)')) return { oldest: 42_000 };
          if (sql.includes("status = 'queued'")) return { c: 1 };
          return undefined;
        }),
        all: vi.fn(() => {
          if (sql.includes('jev_error')) {
            return [
              {
                id: 'err-art',
                title: 'Errored Story',
                jev_error: 'HTTP 429 rate limited',
                jev_processed_at: 50_000,
              },
            ];
          }
          return [];
        }),
      })),
    });
    mockIsJevConfigured.mockReturnValue(true);
    mockIsRankingProviderConfigured.mockReturnValue(true);
    mockIsSubqConfigured.mockReturnValue(false);
    mockGetRankingProvider.mockReturnValue('jev');

    const result = await load(eventWithSession('user-session'));
    expect(result).toMatchObject({
      aiCooldownUntil: null,
      jev: {
        cooldownUntil: futureCooldown,
        oldestQueuedJobAt: 42_000,
        errors: [
          {
            id: 'err-art',
            title: 'Errored Story',
            jev_error: 'HTTP 429 rate limited',
          },
        ],
      },
      oldestQueuedJobAt: 42_000,
    });
  });

  it('returns aiCooldownUntil null when only provider_cooldown_ai_digest is active', async () => {
    const futureCooldown = Date.now() + 15 * 60 * 1000;
    mockGetDb.mockReturnValue({
      prepare: vi.fn((sql: string) => ({
        get: vi.fn((param?: string) => {
          if (
            sql.includes('app_settings') &&
            param === 'provider_cooldown_ai_digest'
          ) {
            return { due: futureCooldown };
          }
          if (sql.includes('FROM feeds')) return { c: 1 };
          if (sql.includes('total - missing AS scored')) {
            return { total: 1, scored: 1, missing: 0 };
          }
          if (sql.includes('FROM articles')) return { c: 1 };
          if (sql.includes('MIN(created_at)')) return { oldest: null };
          if (sql.includes("status = 'queued'")) return { c: 0 };
          return undefined;
        }),
        all: vi.fn(() => []),
      })),
    });
    mockIsJevConfigured.mockReturnValue(false);
    mockIsRankingProviderConfigured.mockReturnValue(false);
    mockIsSubqConfigured.mockReturnValue(false);
    mockGetRankingProvider.mockReturnValue('heuristic');

    const result = await load(eventWithSession('user-session'));
    expect(result).toMatchObject({ aiCooldownUntil: null });
  });

  it('isolates jev.oldestQueuedJobAt from queued webhook jobs and exposes webhook delivery counts and active failures', async () => {
    mockGetDb.mockReturnValue({
      prepare: vi.fn((sql: string) => ({
        get: vi.fn((param?: string) => {
          if (sql.includes('FROM feeds')) return { c: 3 };
          if (sql.includes('total - missing AS scored')) {
            return { total: 6, scored: 6, missing: 0 };
          }
          if (sql.includes('FROM articles')) return { c: 6 };
          if (
            sql.includes('MIN(created_at)') &&
            sql.includes("type = 'jev_process'")
          ) {
            return { oldest: null };
          }
          if (
            sql.includes('MIN(created_at)') &&
            sql.includes('type = ?') &&
            param === 'webhook_deliver'
          ) {
            return { oldest: 88_000 };
          }
          if (sql.includes('MIN(created_at)')) {
            return { oldest: 88_000 };
          }
          if (
            sql.includes('FROM webhook_deliveries') &&
            sql.includes('SUM(CASE')
          ) {
            return {
              queued: 1,
              processing: 0,
              retrying: 1,
              delivered: 4,
              failed: 1,
            };
          }
          if (
            sql.includes('FROM webhook_deliveries') &&
            sql.includes("status IN ('delivered', 'retrying', 'failed')")
          ) {
            if (param === 'hook-failed') {
              return {
                id: 'del-failed',
                webhook_id: 'hook-failed',
                event_type: 'article.saved',
                payload: '{}',
                status: 'failed',
                attempts: 4,
                max_attempts: 4,
                response_status: null,
                duration_ms: null,
                error_message:
                  'Recovered abandoned webhook_deliver job after its lease expired',
                next_retry_at: null,
                completed_at: 95_000,
                created_at: 80_000,
                updated_at: 95_000,
              };
            }
            if (param === 'hook-disabled') {
              return {
                id: 'del-disabled',
                webhook_id: 'hook-disabled',
                event_type: 'article.saved',
                payload: '{}',
                status: 'failed',
                attempts: 1,
                max_attempts: 4,
                response_status: 500,
                duration_ms: 40,
                error_message: 'HTTP 500: Internal Server Error',
                next_retry_at: null,
                completed_at: 70_000,
                created_at: 70_000,
                updated_at: 70_000,
              };
            }
            return undefined;
          }
          if (
            sql.includes('FROM webhook_deliveries') &&
            sql.includes('COUNT(*) AS count')
          ) {
            return { count: param === 'hook-failed' ? 1 : 0 };
          }
          if (sql.includes("status = 'queued'")) return { c: 2 };
          return undefined;
        }),
        all: vi.fn((param?: string) => {
          if (sql.includes('FROM webhooks ORDER BY created_at DESC')) {
            return [
              {
                id: 'hook-failed',
                name: 'Linkding Manual Save',
                url: 'https://linkding.example/api/bookmarks/',
                preset: 'linkding',
                events: JSON.stringify(['article.saved']),
                secret: null,
                headers: null,
                enabled: 1,
                created_at: 50_000,
                updated_at: 50_000,
              },
              {
                id: 'hook-disabled',
                name: 'Paused Hook',
                url: 'https://paused.example/webhook',
                preset: 'json',
                events: JSON.stringify(['article.saved']),
                secret: null,
                headers: null,
                enabled: 0,
                created_at: 40_000,
                updated_at: 40_000,
              },
            ];
          }
          if (
            sql.includes('FROM webhook_deliveries') &&
            sql.includes('LIMIT ?') &&
            param === 'hook-failed'
          ) {
            return [
              {
                id: 'del-queued-newer',
                webhook_id: 'hook-failed',
                event_type: 'article.saved',
                payload: '{}',
                status: 'queued',
                attempts: 0,
                max_attempts: 4,
                response_status: null,
                duration_ms: null,
                error_message: '',
                next_retry_at: null,
                completed_at: null,
                created_at: 99_000,
                updated_at: 99_000,
              },
            ];
          }
          return [];
        }),
      })),
    });
    mockIsJevConfigured.mockReturnValue(true);
    mockIsRankingProviderConfigured.mockReturnValue(true);
    mockIsSubqConfigured.mockReturnValue(false);
    mockGetRankingProvider.mockReturnValue('jev');

    const result = await load(eventWithSession('user-session'));
    expect(result).toMatchObject({
      jobCount: 2,
      oldestQueuedJobAt: 88_000,
      jev: {
        oldestQueuedJobAt: null,
      },
      webhooks: {
        counts: {
          queued: 1,
          processing: 0,
          retrying: 1,
          delivered: 4,
          failed: 1,
        },
        oldestQueuedJobAt: 88_000,
        activeFailures: [
          {
            id: 'hook-failed',
            name: 'Linkding Manual Save',
            status: 'failed',
            attempts: 4,
            maxAttempts: 4,
            responseStatus: null,
            nextRetryAt: null,
            event: 'article.saved',
            errorMessage:
              'Recovered abandoned webhook_deliver job after its lease expired',
            failedAt: 95_000,
          },
        ],
      },
    });
  });

  it('includes enabled feeds with last_fetch_status = error in failingFeeds', async () => {
    const capturedQueries: string[] = [];
    mockGetDb.mockReturnValue({
      prepare: vi.fn((sql: string) => {
        capturedQueries.push(sql);
        return {
          get: vi.fn(() => {
            if (sql.includes('FROM feeds')) return { c: 1 };
            if (sql.includes('total - missing AS scored')) {
              return { total: 0, scored: 0, missing: 0 };
            }
            if (sql.includes('FROM articles')) return { c: 0 };
            if (sql.includes("status = 'queued'")) return { c: 0 };
            return undefined;
          }),
          all: vi.fn(() => {
            if (sql.includes("last_fetch_status = 'error'")) {
              return [
                {
                  id: 'feed-err-status',
                  title: 'Status Error Feed',
                  last_error: 'HTTP error 502',
                  error_count: 0,
                },
              ];
            }
            return [];
          }),
        };
      }),
    });
    mockIsJevConfigured.mockReturnValue(false);
    mockIsRankingProviderConfigured.mockReturnValue(false);
    mockIsSubqConfigured.mockReturnValue(false);
    mockGetRankingProvider.mockReturnValue('jev');

    const result = await load(eventWithSession('user-session'));
    expect(
      capturedQueries.some(
        (sql) =>
          sql.includes('FROM feeds') &&
          sql.includes("last_fetch_status = 'error'"),
      ),
    ).toBe(true);
    expect(result).toMatchObject({
      failingFeeds: [
        {
          id: 'feed-err-status',
          title: 'Status Error Feed',
          last_error: 'HTTP error 502',
          error_count: 0,
        },
      ],
    });
  });

  it('exposes article_crawl counts, retryableFailedCount, and recentFailures for status controls (#215)', async () => {
    const futureCooldown = Date.now() + 90_000;
    mockGetDb.mockReturnValue({
      prepare: vi.fn((sql: string) => ({
        get: vi.fn((param?: string) => {
          if (
            sql.includes("WHERE type = 'article_crawl'") &&
            sql.includes('SUM(CASE')
          ) {
            return { queued: 3, processing: 1, completed: 18, failed: 2 };
          }
          if (param === 'article_crawl' && sql.includes('AS count')) {
            return { count: 1 };
          }
          if (sql.includes('FROM feeds')) return { c: 4 };
          if (sql.includes('total - missing AS scored')) {
            return { total: 10, scored: 10, missing: 0 };
          }
          if (sql.includes('FROM articles')) return { c: 10 };
          if (sql.includes("status = 'queued'")) return { c: 4 };
          return undefined;
        }),
        all: vi.fn((param?: string) => {
          if (param === 'article_crawl') {
            return [
              {
                id: 'crawl-fail-429',
                status: 'failed',
                payload: JSON.stringify({
                  articleId: 'art-429',
                  feedId: 'feed-1',
                }),
                result: JSON.stringify({
                  retryable: true,
                  httpStatus: 429,
                  cooldownUntil: futureCooldown,
                }),
                attempts: 3,
                max_attempts: 3,
                scheduled_at: null,
                completed_at: 80_000,
                created_at: 70_000,
                error_message: 'Publisher rate limited requests (HTTP 429)',
                article_id: 'art-429',
                article_title: 'Rate Limited Story',
                feed_id: 'feed-1',
                feed_title: 'Systems Dispatch',
              },
            ];
          }
          return [];
        }),
      })),
    });
    mockIsJevConfigured.mockReturnValue(false);
    mockIsRankingProviderConfigured.mockReturnValue(false);
    mockIsSubqConfigured.mockReturnValue(false);
    mockGetRankingProvider.mockReturnValue('jev');

    const result = await load(eventWithSession('user-session'));
    expect(result).toMatchObject({
      jobCount: 4,
      crawl: {
        counts: { queued: 3, processing: 1, completed: 18, failed: 2 },
        retryableFailedCount: 1,
        recentFailures: [
          {
            id: 'crawl-fail-429',
            status: 'failed',
            httpStatus: 429,
            retryable: true,
            cooldownUntil: futureCooldown,
            articleId: 'art-429',
            articleTitle: 'Rate Limited Story',
            feedTitle: 'Systems Dispatch',
          },
        ],
      },
    });
  });
  it('separates suspendedFeeds from active failingFeeds', async () => {
    const queries: string[] = [];
    mockGetDb.mockReturnValue({
      prepare: vi.fn((sql: string) => {
        queries.push(sql);
        return {
          get: vi.fn(() => {
            if (sql.includes('FROM feeds')) return { c: 3 };
            if (sql.includes('total - missing AS scored')) {
              return { total: 0, scored: 0, missing: 0 };
            }
            if (sql.includes('FROM articles')) return { c: 0 };
            if (sql.includes("status = 'queued'")) return { c: 0 };
            return undefined;
          }),
          all: vi.fn(() => {
            if (
              sql.includes('FROM feeds') &&
              sql.includes("COALESCE(poll_suspended_reason, '') = ''")
            ) {
              return [
                {
                  id: 'active-err',
                  title: 'Transient 503 Feed',
                  last_error: 'HTTP error 503',
                  error_count: 2,
                  last_http_status: 503,
                },
              ];
            }
            if (
              sql.includes('FROM feeds') &&
              sql.includes("COALESCE(poll_suspended_reason, '') != ''")
            ) {
              return [
                {
                  id: 'susp-410',
                  title: 'Retired Feed',
                  url: 'https://retired.example/rss',
                  last_error: 'HTTP error 410 (Gone)',
                  error_count: 1,
                  poll_suspended_reason: 'gone_410',
                  last_http_status: 410,
                  redirected_from_url: null,
                },
              ];
            }
            return [];
          }),
        };
      }),
    });
    mockIsJevConfigured.mockReturnValue(false);
    mockIsRankingProviderConfigured.mockReturnValue(false);
    mockIsSubqConfigured.mockReturnValue(false);
    mockGetRankingProvider.mockReturnValue('none');

    const result = await load(eventWithSession('user-session'));
    expect(result).toMatchObject({
      failingFeeds: [
        {
          id: 'active-err',
          title: 'Transient 503 Feed',
          error_count: 2,
          last_http_status: 503,
        },
      ],
      suspendedFeeds: [
        {
          id: 'susp-410',
          title: 'Retired Feed',
          poll_suspended_reason: 'gone_410',
          last_http_status: 410,
        },
      ],
    });
  });

  it('reports unreadableCredentialFeeds under mismatched APP_SECRET without leaking secrets and renders warning badges on /settings/status', async () => {
    const originalSecret = process.env.APP_SECRET;
    process.env.APP_SECRET =
      'status-page-secret-alpha-at-least-thirty-two-chars!';
    const { protectFeedSecret } = await import('#lib/server/feed-auth.ts');
    const { render } = await import('svelte/server');
    const { default: StatusPage } = await import('./+page.svelte');

    try {
      const encPw = protectFeedSecret('status-secret-pw');
      const encCookie = protectFeedSecret('sid=status-secret-cookie');
      process.env.APP_SECRET =
        'status-page-secret-bravo-at-least-thirty-two-chars!';

      mockGetDb.mockReturnValue({
        prepare: vi.fn((sql: string) => ({
          get: vi.fn(() => {
            if (sql.includes('FROM feeds')) return { c: 1 };
            if (sql.includes('total - missing AS scored')) {
              return { total: 0, scored: 0, missing: 0 };
            }
            if (sql.includes('FROM articles')) return { c: 0 };
            if (sql.includes("status = 'queued'")) return { c: 0 };
            return undefined;
          }),
          all: vi.fn(() => {
            if (
              sql.includes('auth_password') &&
              sql.includes('cookie_header')
            ) {
              return [
                {
                  id: 'feed-unreadable-status',
                  title: 'Private Status Feed',
                  url: 'https://private.example/rss',
                  enabled: 1,
                  poll_suspended_reason: 'credentials_unreadable',
                  auth_password: encPw,
                  cookie_header: encCookie,
                },
              ];
            }
            if (
              sql.includes('FROM feeds') &&
              sql.includes("COALESCE(poll_suspended_reason, '') != ''")
            ) {
              return [
                {
                  id: 'feed-unreadable-status',
                  title: 'Private Status Feed',
                  url: 'https://private.example/rss',
                  last_error:
                    'Stored feed credentials cannot be decrypted with current APP_SECRET',
                  error_count: 0,
                  poll_suspended_reason: 'credentials_unreadable',
                  last_http_status: null,
                  redirected_from_url: null,
                },
              ];
            }
            return [];
          }),
        })),
      });
      mockIsJevConfigured.mockReturnValue(false);
      mockIsRankingProviderConfigured.mockReturnValue(false);
      mockIsSubqConfigured.mockReturnValue(false);
      mockGetRankingProvider.mockReturnValue('none');

      const result = (await load(eventWithSession('user-session'))) as Exclude<
        Awaited<ReturnType<typeof load>>,
        void
      > &
        import('svelte').ComponentProps<typeof StatusPage>['data'];
      expect(result.unreadableCredentialFeeds).toEqual([
        {
          id: 'feed-unreadable-status',
          title: 'Private Status Feed',
          enabled: true,
          poll_suspended_reason: 'credentials_unreadable',
          auth_password_unreadable: true,
          cookie_header_unreadable: true,
          custom_headers_unreadable: false,
          error:
            'Feed Basic Auth password is unreadable. Restore APP_SECRET or replace the password.',
        },
      ]);
      expect(JSON.stringify(result)).not.toContain(encPw);
      expect(JSON.stringify(result)).not.toContain('status-secret-pw');

      const rendered = render(StatusPage, { props: { data: result } });
      expect(rendered.body).toContain('Unreadable feed credentials');
      expect(rendered.body).toContain('Private Status Feed');
      expect(rendered.body).toContain('Password unreadable');
      expect(rendered.body).toContain('Cookie unreadable');
      expect(rendered.body).toContain('Credentials unreadable');
      expect(rendered.body).not.toContain(encPw);
      expect(rendered.body).not.toContain('status-secret-pw');
    } finally {
      if (originalSecret === undefined) delete process.env.APP_SECRET;
      else process.env.APP_SECRET = originalSecret;
    }
  });

  it('joins feeds onto Recent Fetches, links Article Ranking jobs with manual retry, and renders Recent Errors with entity links, badges, redacted secrets, and collapsed diagnostics', async () => {
    const { sanitizeErrorDetails } = await import('#lib/server/logging.ts');
    const { render } = await import('svelte/server');
    const { default: StatusPage } = await import('./+page.svelte');

    // Construct sensitive test values dynamically so secret scanners never flag static literals.
    const dynamicApiToken = ['sk', 'live', 'redacted987654321'].join('-');
    const dynamicWebhookSecret = ['whsec', 'secret', 'val123456'].join('_');
    const dynamicCookieVal = ['session_id', 'supersecretcookie'].join('=');
    const dynamicUrlWithAuth = `https://${['feeduser', 'feedpass123'].join(':')}@feeds.example.com/rss`;

    const sanitized = sanitizeErrorDetails({
      feedId: 'feed-42',
      apiKey: dynamicApiToken,
      cookieHeader: dynamicCookieVal,
      upstreamUrl: dynamicUrlWithAuth,
      nested: {
        webhookSecret: dynamicWebhookSecret,
        attempt: 2,
      },
    });
    expect(JSON.stringify(sanitized)).not.toContain(dynamicApiToken);
    expect(JSON.stringify(sanitized)).not.toContain(dynamicWebhookSecret);
    expect(JSON.stringify(sanitized)).not.toContain(dynamicCookieVal);
    expect(JSON.stringify(sanitized)).not.toContain('feedpass123');
    expect(sanitized).toMatchObject({
      feedId: 'feed-42',
      apiKey: '[REDACTED]',
      cookieHeader: '[REDACTED]',
      nested: {
        webhookSecret: '[REDACTED]',
        attempt: 2,
      },
    });

    mockGetDb.mockReturnValue({
      prepare: vi.fn((sql: string) => ({
        get: vi.fn(() => {
          if (sql.includes('AS retryable_count')) {
            return { retryable_count: 2 };
          }
          if (sql.includes('FROM feeds')) return { c: 3 };
          if (sql.includes('total - missing AS scored')) {
            return { total: 10, scored: 8, missing: 2 };
          }
          if (sql.includes('FROM articles')) return { c: 10 };
          if (sql.includes("status = 'queued'")) return { c: 1 };
          return undefined;
        }),
        all: vi.fn(() => {
          if (sql.includes('FROM feed_fetch_logs')) {
            expect(sql).toContain('LEFT JOIN feeds');
            return [
              {
                id: 'fetch-log-err-1',
                feed_id: 'feed-42',
                feed_title: 'Systems Weekly',
                status: 'error',
                articles_found: 0,
                articles_new: 0,
                error_message: 'Upstream TLS handshake timed out',
                created_at: 95_000,
              },
            ];
          }
          if (
            sql.includes("WHERE type = 'jev_process'") &&
            sql.includes('GROUP BY status')
          ) {
            return [{ status: 'failed', count: 2 }];
          }
          if (
            sql.includes("WHERE type = 'jev_process'") &&
            sql.includes('LEFT JOIN articles')
          ) {
            return [
              {
                id: 'jev-job-99',
                status: 'failed',
                attempts: 3,
                max_attempts: 3,
                scheduled_at: null,
                error_message: 'Ranking gateway HTTP 502',
                article_id: 'art-77',
                article_title: 'Understanding SQLite WAL Checkpoints',
              },
            ];
          }
          if (sql.includes('FROM app_error_logs')) {
            return [
              {
                id: 501,
                source: 'webhook.delivery',
                message: 'Webhook endpoint returned HTTP 500',
                path: '/api/webhooks/test',
                method: 'POST',
                details: JSON.stringify({
                  feedId: 'feed-42',
                  articleId: 'art-77',
                  webhookId: 'wh-9',
                  statusCode: 500,
                  attempt: 3,
                  apiKey: dynamicApiToken,
                  upstreamUrl: dynamicUrlWithAuth,
                }),
                created_at: 96_000,
              },
            ];
          }
          if (sql.includes('SELECT id, title FROM feeds WHERE id IN')) {
            return [{ id: 'feed-42', title: 'Systems Weekly' }];
          }
          if (sql.includes('SELECT id, title FROM articles WHERE id IN')) {
            return [
              {
                id: 'art-77',
                title: 'Understanding SQLite WAL Checkpoints',
              },
            ];
          }
          if (sql.includes('SELECT id, name FROM webhooks WHERE id IN')) {
            return [{ id: 'wh-9', name: 'Ops Pager Webhook' }];
          }
          return [];
        }),
      })),
    });
    mockIsJevConfigured.mockReturnValue(true);
    mockIsRankingProviderConfigured.mockReturnValue(true);
    mockIsSubqConfigured.mockReturnValue(false);
    mockGetRankingProvider.mockReturnValue('jev');

    const result = (await load(eventWithSession('user-session'))) as Exclude<
      Awaited<ReturnType<typeof load>>,
      void
    > &
      import('svelte').ComponentProps<typeof StatusPage>['data'];

    expect(result.jev?.retryableFailedCount).toBe(2);
    expect(result.jev?.recentJobs[0]).toMatchObject({
      id: 'jev-job-99',
      article_id: 'art-77',
      article_title: 'Understanding SQLite WAL Checkpoints',
    });
    expect(result.recentJobs?.[0]).toMatchObject({
      feed_id: 'feed-42',
      feed_title: 'Systems Weekly',
      error_message: 'Upstream TLS handshake timed out',
    });
    expect(result.recentErrors?.[0]?.context).toMatchObject({
      feed: { id: 'feed-42', title: 'Systems Weekly', linked: true },
      article: {
        id: 'art-77',
        title: 'Understanding SQLite WAL Checkpoints',
        linked: true,
      },
      webhook: { id: 'wh-9', name: 'Ops Pager Webhook', linked: true },
      badges: ['HTTP 500', '3 attempts'],
    });
    expect(JSON.stringify(result)).not.toContain(dynamicApiToken);
    expect(JSON.stringify(result)).not.toContain('feedpass123');

    const rendered = render(StatusPage, { props: { data: result } });
    // Recent Fetches linked feed title + error_message
    expect(rendered.body).toContain('href="/feeds/feed-42"');
    expect(rendered.body).toContain('Systems Weekly');
    expect(rendered.body).toContain('Upstream TLS handshake timed out');

    // Article Ranking manual retry button + article link
    expect(rendered.body).toContain('id="retry-failed-jev-jobs"');
    expect(rendered.body).toContain('href="/articles/art-77"');
    expect(rendered.body).toContain('Understanding SQLite WAL Checkpoints');

    // Recent Errors entity links, readable badges, collapsed <details> diagnostics, no raw JSON <pre> dump or leaked secrets
    expect(rendered.body).toContain('href="/settings/webhooks"');
    expect(rendered.body).toContain('Ops Pager Webhook');
    expect(rendered.body).toContain('HTTP 500');
    expect(rendered.body).toContain('3 attempts');
    expect(rendered.body).toContain('Diagnostic details');
    expect(rendered.body).not.toContain('<pre');
    expect(rendered.body).not.toContain(dynamicApiToken);
    expect(rendered.body).not.toContain('feedpass123');
  });

  it('counts failed full-body crawls on remove_selector feeds in retryableFailedCount and enables manual retry', async () => {
    const Database = (await import('better-sqlite3')).default;
    const { render } = await import('svelte/server');
    const { default: StatusPage } = await import('./+page.svelte');
    const memDb = new Database(':memory:');
    memDb.function('strip_html', (value: unknown) =>
      String(value ?? '').replace(/<[^>]*>/g, ''),
    );

    try {
      memDb.exec(`
        CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT);
        CREATE TABLE feeds (
          id TEXT PRIMARY KEY,
          title TEXT,
          url TEXT NOT NULL,
          enabled INTEGER DEFAULT 1,
          fetch_full_text INTEGER DEFAULT 0,
          css_selector TEXT DEFAULT '',
          remove_selector TEXT DEFAULT '',
          last_error TEXT DEFAULT '',
          error_count INTEGER DEFAULT 0,
          last_fetch_status TEXT,
          last_http_status INTEGER,
          poll_suspended_reason TEXT,
          redirected_from_url TEXT,
          source_metadata TEXT,
          auth_password TEXT,
          cookie_header TEXT,
          custom_headers TEXT DEFAULT '',
          updated_at INTEGER DEFAULT 0
        );
        CREATE TABLE articles (
          id TEXT PRIMARY KEY,
          feed_id TEXT NOT NULL,
          title TEXT NOT NULL,
          summary TEXT DEFAULT '',
          content TEXT DEFAULT '',
          body_origin TEXT DEFAULT 'empty',
          read INTEGER DEFAULT 0,
          saved INTEGER DEFAULT 0,
          hidden INTEGER DEFAULT 0,
          rejected INTEGER DEFAULT 0,
          thumbs_down INTEGER DEFAULT 0,
          cleared_at INTEGER,
          jev_score REAL,
          jev_error TEXT,
          jev_processed_at INTEGER
        );
        CREATE INDEX idx_articles_visible_order ON articles (id) WHERE hidden = 0;
        CREATE TABLE jobs (
          id TEXT PRIMARY KEY,
          type TEXT NOT NULL,
          status TEXT NOT NULL,
          payload TEXT,
          result TEXT,
          attempts INTEGER DEFAULT 0,
          max_attempts INTEGER DEFAULT 3,
          scheduled_at INTEGER,
          started_at INTEGER,
          completed_at INTEGER,
          created_at INTEGER NOT NULL,
          error_message TEXT
        );
        CREATE TABLE user_interactions (
          article_id TEXT,
          interaction_type TEXT,
          metadata TEXT,
          timestamp INTEGER
        );
        CREATE TABLE feed_fetch_logs (
          id TEXT PRIMARY KEY,
          feed_id TEXT,
          status TEXT,
          articles_found INTEGER,
          articles_new INTEGER,
          error_message TEXT,
          started_at INTEGER,
          completed_at INTEGER,
          created_at INTEGER
        );
        CREATE TABLE app_error_logs (
          id TEXT PRIMARY KEY,
          source TEXT,
          message TEXT,
          details TEXT,
          path TEXT,
          method TEXT,
          created_at INTEGER
        );
        CREATE TABLE webhooks (
          id TEXT PRIMARY KEY,
          name TEXT,
          url TEXT,
          preset TEXT,
          events TEXT,
          secret TEXT,
          headers TEXT,
          enabled INTEGER DEFAULT 1,
          created_at INTEGER,
          updated_at INTEGER
        );
        CREATE TABLE webhook_deliveries (
          id TEXT PRIMARY KEY,
          webhook_id TEXT,
          event_type TEXT,
          payload TEXT,
          status TEXT,
          attempts INTEGER,
          max_attempts INTEGER,
          response_status INTEGER,
          duration_ms INTEGER,
          error_message TEXT,
          next_retry_at INTEGER,
          completed_at INTEGER,
          created_at INTEGER,
          updated_at INTEGER
        );
      `);

      const now = 100_000;
      memDb
        .prepare(
          `INSERT INTO feeds (id, title, url, enabled, fetch_full_text, css_selector, remove_selector, updated_at)
           VALUES
             ('feed-rm-status', 'Remove Selector Feed', 'https://rm-status.example/rss', 1, 1, '', ' .ad-banner ', ?),
             ('feed-plain-status', 'Plain Full Feed', 'https://plain-status.example/rss', 1, 1, '', '', ?)`,
        )
        .run(now, now);
      memDb
        .prepare(
          `INSERT INTO articles (id, feed_id, title, content, body_origin, read, saved, hidden, rejected, thumbs_down)
           VALUES
             ('art-rm-full', 'feed-rm-status', 'Uncleaned Full Story', '<p>Full body</p>', 'full', 0, 0, 0, 0, 0),
             ('art-rm-saved', 'feed-rm-status', 'Saved Full Snapshot', '<p>Saved snapshot body</p>', 'full', 0, 1, 0, 0, 0),
             ('art-plain-full', 'feed-plain-status', 'Already Full Without Selector', '<p>Full body</p>', 'full', 0, 0, 0, 0, 0)`,
        )
        .run();
      memDb
        .prepare(
          `INSERT INTO jobs (id, type, status, payload, result, attempts, max_attempts, completed_at, created_at, error_message)
           VALUES
             ('job-fail-rm', 'article_crawl', 'failed', '{"articleId":"art-rm-full","feedId":"feed-rm-status"}', '{"retryable":true}', 3, 3, ?, ?, 'HTTP 502'),
             ('job-fail-saved', 'article_crawl', 'failed', '{"articleId":"art-rm-saved","feedId":"feed-rm-status"}', '{"retryable":true}', 3, 3, ?, ?, 'HTTP 502'),
             ('job-fail-plain', 'article_crawl', 'failed', '{"articleId":"art-plain-full","feedId":"feed-plain-status"}', '{"retryable":true}', 3, 3, ?, ?, 'HTTP 502')`,
        )
        .run(now, now - 1000, now, now - 1000, now, now - 1000);

      mockGetDb.mockReturnValue(memDb);
      mockIsJevConfigured.mockReturnValue(false);
      mockIsRankingProviderConfigured.mockReturnValue(false);
      mockIsSubqConfigured.mockReturnValue(false);
      mockGetRankingProvider.mockReturnValue('none');

      const result = (await load(eventWithSession('user-session'))) as Exclude<
        Awaited<ReturnType<typeof load>>,
        void
      > &
        import('svelte').ComponentProps<typeof StatusPage>['data'];

      // Only the unsaved unread 'full' article on the remove_selector feed is retryable
      expect(result.crawl?.counts.failed).toBe(3);
      expect(result.crawl?.retryableFailedCount).toBe(1);

      const rendered = render(StatusPage, { props: { data: result } });
      expect(rendered.body).toContain('Retry failed crawls (1)');
      expect(rendered.body).not.toMatch(
        /<button[^>]*disabled[^>]*>\s*Retry failed crawls \(1\)/,
      );
    } finally {
      memDb.close();
    }
  });

  it('derives colliding_feed for redirect-suspended feeds and renders settings/duplicate links instead of Retry for config-suspended reasons', async () => {
    const { render } = await import('svelte/server');
    const { default: StatusPage } = await import('./+page.svelte');

    mockGetDb.mockReturnValue({
      prepare: vi.fn((sql: string) => ({
        get: vi.fn(() => {
          if (sql.includes('FROM feeds')) return { c: 5 };
          if (sql.includes('total - missing AS scored')) {
            return { total: 0, scored: 0, missing: 0 };
          }
          if (sql.includes('FROM articles')) return { c: 0 };
          if (sql.includes("status = 'queued'")) return { c: 0 };
          return undefined;
        }),
        all: vi.fn(() => {
          if (
            sql.includes('FROM feeds') &&
            sql.includes("COALESCE(poll_suspended_reason, '') != ''")
          ) {
            return [
              {
                id: 'susp-410',
                title: 'Retired Blog',
                url: 'https://retired.example/rss',
                last_error: 'HTTP error 410 (Gone)',
                error_count: 1,
                poll_suspended_reason: 'gone_410',
                last_http_status: 410,
                redirected_from_url: null,
              },
              {
                id: 'susp-dup',
                title: 'Legacy Duplicate Blog',
                url: 'https://legacy.example/rss',
                last_error:
                  'Permanent redirect target https://canonical.example/feed.xml is already subscribed.',
                error_count: 1,
                poll_suspended_reason: 'duplicate_redirect',
                last_http_status: 301,
                redirected_from_url: null,
              },
              {
                id: 'susp-err-limit',
                title: 'Transient Timeout Blog',
                url: 'https://timeout.example/rss',
                last_error: 'HTTP error 503',
                error_count: 5,
                poll_suspended_reason: 'error_limit',
                last_http_status: 503,
                redirected_from_url: null,
              },
            ];
          }
          if (sql.includes('redirected_from_url IN')) {
            return [
              {
                id: 'canonical-feed',
                title: 'Canonical Blog',
                url: 'https://canonical.example/feed.xml',
                redirected_from_url: null,
              },
            ];
          }
          return [];
        }),
      })),
    });
    mockIsJevConfigured.mockReturnValue(false);
    mockIsRankingProviderConfigured.mockReturnValue(false);
    mockIsSubqConfigured.mockReturnValue(false);
    mockGetRankingProvider.mockReturnValue('none');

    const result = (await load(eventWithSession('user-session'))) as Exclude<
      Awaited<ReturnType<typeof load>>,
      void
    > &
      import('svelte').ComponentProps<typeof StatusPage>['data'];

    expect(result.suspendedFeeds).toEqual([
      expect.objectContaining({
        id: 'susp-410',
        poll_suspended_reason: 'gone_410',
        colliding_feed: null,
      }),
      expect.objectContaining({
        id: 'susp-dup',
        poll_suspended_reason: 'duplicate_redirect',
        redirect_target_url: 'https://canonical.example/feed.xml',
        colliding_feed: {
          id: 'canonical-feed',
          title: 'Canonical Blog',
          url: 'https://canonical.example/feed.xml',
        },
      }),
      expect.objectContaining({
        id: 'susp-err-limit',
        poll_suspended_reason: 'error_limit',
        colliding_feed: null,
      }),
    ]);

    const rendered = render(StatusPage, { props: { data: result } });
    expect(rendered.body).toContain('href="/feeds/susp-410?settings=1"');
    expect(rendered.body).toContain('href="/feeds/susp-dup?settings=1"');
    expect(rendered.body).toContain('href="/feeds/canonical-feed"');
    expect(rendered.body).toContain('Canonical Blog');
    expect(rendered.body).toContain(
      'aria-label="Retry Transient Timeout Blog"',
    );
    expect(rendered.body).not.toContain('aria-label="Retry Retired Blog"');
    expect(rendered.body).not.toContain(
      'aria-label="Retry Legacy Duplicate Blog"',
    );
  });

  it('redacts pre-existing plain-text secrets in jev.errors, jev.recentJobs, recentJobs, and recentErrors on load and SSR render', async () => {
    const { render } = await import('svelte/server');
    const { default: StatusPage } = await import('./+page.svelte');

    const urlCreds = ['legacyuser', 'legacypass88'].join(':');
    const groqKey = ['gsk', 'legacyGroqSecret12345'].join('_');
    const hfKey = ['hf', 'legacyHfSecret67890'].join('_');
    const pplxKey = ['pplx', 'legacyPplxSecret112233'].join('-');
    const xaiKey = ['xai', 'legacyXaiSecret445566'].join('-');

    mockGetDb.mockReturnValue({
      prepare: vi.fn((sql: string) => ({
        get: vi.fn(() => {
          if (sql.includes('AS retryable_count')) return { retryable_count: 1 };
          if (sql.includes('FROM feeds')) return { c: 2 };
          if (sql.includes('total - missing AS scored')) {
            return { total: 4, scored: 3, missing: 1 };
          }
          if (sql.includes('FROM articles')) return { c: 4 };
          if (sql.includes("status = 'queued'")) return { c: 0 };
          return undefined;
        }),
        all: vi.fn((param?: string) => {
          if (param === 'article_crawl') {
            return [
              {
                id: 'crawl-legacy-1',
                status: 'failed',
                payload: '{"articleId":"art-legacy-1"}',
                result: '{"httpStatus":403,"retryable":false}',
                attempts: 2,
                max_attempts: 2,
                scheduled_at: null,
                completed_at: 90_000,
                created_at: 85_000,
                error_message: `HTTP 403 at https://${urlCreds}@crawl.example/post?auth=crawl_auth_99`,
                article_id: 'art-legacy-1',
                article_title: 'Legacy Crawl Item',
                feed_id: 'feed-legacy-1',
                feed_title: 'Legacy Feed',
              },
            ];
          }
          if (sql.includes('SELECT id, title, jev_error')) {
            return [
              {
                id: 'art-legacy-1',
                title: 'Legacy Ranking Error Story',
                jev_error: `TypeSafe HTTP 401 with ${groqKey} and https://gw.example/v1?auth=jev_err_auth&access_token=jev_err_at`,
                jev_processed_at: 91_000,
              },
            ];
          }
          if (
            sql.includes("WHERE type = 'jev_process'") &&
            sql.includes('LEFT JOIN articles')
          ) {
            return [
              {
                id: 'jev-job-legacy-1',
                status: 'failed',
                attempts: 3,
                max_attempts: 3,
                scheduled_at: null,
                error_message: `SubQ HTTP 502 with ${hfKey} and {"client_secret":"jev_job_cs"}`,
                article_id: 'art-legacy-1',
                article_title: 'Legacy Ranking Error Story',
              },
            ];
          }
          if (sql.includes('FROM feed_fetch_logs')) {
            return [
              {
                id: 'fetch-legacy-1',
                feed_id: 'feed-legacy-1',
                feed_title: 'Legacy Feed',
                status: 'error',
                articles_found: 0,
                articles_new: 0,
                error_message: `Feed HTTP 401 at https://${urlCreds}@feeds.example/rss?sig=fetch_sig_77 (${pplxKey})`,
                created_at: 92_000,
              },
            ];
          }
          if (sql.includes('FROM app_error_logs')) {
            return [
              {
                id: 'app-err-legacy-1',
                source: 'ai.gateway',
                message: `Provider HTTP 429 for ${xaiKey} at https://llm.example/v1?refresh_token=app_rt_66`,
                path: '/api/digest?auth=app_path_auth_55',
                method: 'GET',
                details: JSON.stringify({
                  httpStatus: 429,
                  client_secret: 'app_detail_cs_44',
                }),
                created_at: 93_000,
              },
            ];
          }
          return [];
        }),
      })),
    });
    mockIsJevConfigured.mockReturnValue(true);
    mockIsRankingProviderConfigured.mockReturnValue(true);
    mockIsSubqConfigured.mockReturnValue(true);
    mockGetRankingProvider.mockReturnValue('jev');

    const result = (await load(eventWithSession('user-session'))) as Exclude<
      Awaited<ReturnType<typeof load>>,
      void
    > &
      import('svelte').ComponentProps<typeof StatusPage>['data'];

    expect(result.jev?.errors?.[0]?.jev_error).toContain('TypeSafe HTTP 401');
    expect(result.jev?.errors?.[0]?.jev_error).toContain('[REDACTED]');
    expect(result.jev?.recentJobs?.[0]?.error_message).toContain(
      'SubQ HTTP 502',
    );
    expect(result.jev?.recentJobs?.[0]?.error_message).toContain('[REDACTED]');
    expect(result.recentJobs?.[0]?.error_message).toContain('[REDACTED]');
    expect(result.recentErrors?.[0]?.message).toContain('[REDACTED]');
    expect(result.crawl?.recentFailures?.[0]?.errorMessage).toContain(
      '[REDACTED]',
    );

    const rendered = render(StatusPage, { props: { data: result } });
    const fullOutput = `${JSON.stringify(result)} || ${rendered.body}`;
    expect(rendered.body).toContain('TypeSafe HTTP 401');
    expect(rendered.body).toContain('SubQ HTTP 502');
    expect(rendered.body).toContain('[REDACTED]');

    for (const secret of [
      'legacyuser',
      'legacypass88',
      'crawl_auth_99',
      groqKey,
      'jev_err_auth',
      'jev_err_at',
      hfKey,
      'jev_job_cs',
      'fetch_sig_77',
      pplxKey,
      xaiKey,
      'app_rt_66',
      'app_path_auth_55',
      'app_detail_cs_44',
    ]) {
      expect(fullOutput).not.toContain(secret);
    }
  });

  it('prefers source_metadata.pendingRedirectUrl over truncated last_error, matches migrated duplicates, falls back on null metadata, and omits source_metadata from suspendedFeeds', async () => {
    const longTargetUrl = `https://canonical.example/feeds/${'segment-'.repeat(130)}atom.xml`;
    const truncatedLastError = `Permanent redirect target ${longTargetUrl.slice(0, 950)}...`;
    let suspendedQuerySql = '';
    const collidingLookupArgs: unknown[][] = [];

    mockGetDb.mockReturnValue({
      prepare: vi.fn((sql: string) => ({
        get: vi.fn(() => {
          if (sql.includes('FROM feeds')) return { c: 4 };
          if (sql.includes('total - missing AS scored')) {
            return { total: 0, scored: 0, missing: 0 };
          }
          if (sql.includes('FROM articles')) return { c: 0 };
          if (sql.includes("status = 'queued'")) return { c: 0 };
          return undefined;
        }),
        all: vi.fn((...args: unknown[]) => {
          if (
            sql.includes('FROM feeds') &&
            sql.includes("COALESCE(poll_suspended_reason, '') != ''")
          ) {
            suspendedQuerySql = sql;
            return [
              {
                id: 'susp-truncated',
                title: 'Truncated Redirect Feed',
                url: 'https://legacy-long.example/rss',
                last_error: truncatedLastError,
                error_count: 1,
                poll_suspended_reason: 'duplicate_redirect',
                last_http_status: 301,
                redirected_from_url: null,
                source_metadata: JSON.stringify({
                  pendingRedirectUrl: longTargetUrl,
                  internalNote: 'must-not-leak',
                }),
              },
              {
                id: 'susp-null-meta',
                title: 'Legacy Fallback Feed',
                url: 'https://legacy-fallback.example/rss',
                last_error:
                  'Permanent redirect target https://fallback-target.example/feed.xml is already subscribed.',
                error_count: 1,
                poll_suspended_reason: 'duplicate_redirect',
                last_http_status: 301,
                redirected_from_url: null,
                source_metadata: null,
              },
              {
                id: 'susp-bad-meta',
                title: 'Malformed Metadata Feed',
                url: 'https://legacy-bad-meta.example/rss',
                last_error:
                  'Cross-origin permanent redirect to https://malformed-fallback.example/rss.xml paused.',
                error_count: 1,
                poll_suspended_reason: 'auth_redirect',
                last_http_status: 308,
                redirected_from_url: null,
                source_metadata: '{not valid json',
              },
            ];
          }
          if (sql.includes('redirected_from_url IN')) {
            collidingLookupArgs.push(args);
            return [
              {
                id: 'migrated-duplicate',
                title: 'Migrated Canonical Feed',
                url: 'https://newest.example/feed.xml',
                redirected_from_url: longTargetUrl,
              },
            ];
          }
          return [];
        }),
      })),
    });
    mockIsJevConfigured.mockReturnValue(false);
    mockIsRankingProviderConfigured.mockReturnValue(false);
    mockIsSubqConfigured.mockReturnValue(false);
    mockGetRankingProvider.mockReturnValue('none');

    const result = (await load(eventWithSession('user-session'))) as Exclude<
      Awaited<ReturnType<typeof load>>,
      void
    >;

    expect(suspendedQuerySql).toContain('source_metadata');
    expect(collidingLookupArgs).toHaveLength(1);
    expect(collidingLookupArgs[0]).toContain(longTargetUrl);
    expect(collidingLookupArgs[0]).toContain(
      'https://fallback-target.example/feed.xml',
    );
    expect(collidingLookupArgs[0]).toContain(
      'https://malformed-fallback.example/rss.xml',
    );

    expect(result.suspendedFeeds).toHaveLength(3);
    expect(result.suspendedFeeds?.[0]).toEqual(
      expect.objectContaining({
        id: 'susp-truncated',
        redirect_target_url: longTargetUrl,
        colliding_feed: {
          id: 'migrated-duplicate',
          title: 'Migrated Canonical Feed',
          url: 'https://newest.example/feed.xml',
        },
      }),
    );
    expect(result.suspendedFeeds?.[1]).toEqual(
      expect.objectContaining({
        id: 'susp-null-meta',
        redirect_target_url: 'https://fallback-target.example/feed.xml',
        colliding_feed: null,
      }),
    );
    expect(result.suspendedFeeds?.[2]).toEqual(
      expect.objectContaining({
        id: 'susp-bad-meta',
        redirect_target_url: 'https://malformed-fallback.example/rss.xml',
        colliding_feed: null,
      }),
    );

    for (const feed of result.suspendedFeeds ?? []) {
      expect('source_metadata' in feed).toBe(false);
    }
    expect(JSON.stringify(result.suspendedFeeds)).not.toContain(
      'must-not-leak',
    );
  });

  it('clears stale unreadable-secret webhook.test failures from activeWebhookFailures once APP_SECRET recovers', async () => {
    const originalSecret = process.env.APP_SECRET;
    process.env.APP_SECRET = 'c'.repeat(32);
    const { protectSecretEnvelope } = await import('#lib/server/ai/crypto.ts');
    const { UNREADABLE_SECRET_ERROR } =
      await import('#lib/server/webhook-credentials.ts');

    try {
      const encryptedSecret = protectSecretEnvelope('status-webhook-secret');
      const now = 1_700_600_000_000;

      mockGetDb.mockReturnValue({
        prepare: vi.fn((sql: string) => ({
          get: vi.fn(() => {
            if (sql.includes('FROM feeds')) return { c: 0 };
            if (sql.includes('total - missing AS scored')) {
              return { total: 0, scored: 0, missing: 0 };
            }
            if (sql.includes('FROM articles')) return { c: 0 };
            if (sql.includes('FROM webhook_deliveries')) {
              if (
                sql.includes("status IN ('delivered', 'retrying', 'failed')")
              ) {
                return {
                  id: 'test-del-1',
                  webhook_id: 'hook-recovered',
                  event_type: 'webhook.test',
                  status: 'failed',
                  attempts: 0,
                  max_attempts: 1,
                  response_status: null,
                  duration_ms: 0,
                  error_message: UNREADABLE_SECRET_ERROR,
                  next_retry_at: null,
                  completed_at: now + 10,
                  created_at: now + 10,
                  updated_at: now + 10,
                };
              }
              if (sql.includes('COUNT(*) AS count')) {
                return { count: 0 };
              }
              if (sql.includes('ORDER BY updated_at DESC')) {
                return undefined;
              }
              return {
                queued: 0,
                processing: 0,
                retrying: 0,
                delivered: 0,
                failed: 1,
              };
            }
            if (sql.includes("status = 'queued'")) return { c: 0 };
            return undefined;
          }),
          all: vi.fn(() => {
            if (sql.includes('FROM webhooks')) {
              return [
                {
                  id: 'hook-recovered',
                  name: 'Recovered Webhook',
                  url: 'https://hooks.example/recovered',
                  preset: 'json',
                  events: JSON.stringify(['article.saved']),
                  secret: encryptedSecret,
                  headers: null,
                  enabled: 1,
                  created_at: now,
                  updated_at: now,
                },
              ];
            }
            if (sql.includes('FROM app_error_logs')) {
              return [
                {
                  message: UNREADABLE_SECRET_ERROR,
                  details: JSON.stringify({
                    webhookId: 'hook-recovered',
                    deliveryId: 'test-del-1',
                    event: 'webhook.test',
                  }),
                  created_at: now + 10,
                },
              ];
            }
            return [];
          }),
        })),
      });
      mockIsJevConfigured.mockReturnValue(false);
      mockIsRankingProviderConfigured.mockReturnValue(false);
      mockIsSubqConfigured.mockReturnValue(false);
      mockGetRankingProvider.mockReturnValue('none');

      // Under mismatched APP_SECRET, status page surfaces the active webhook failure
      process.env.APP_SECRET = 'd'.repeat(32);
      const mismatchedResult = (await load(
        eventWithSession('user-session'),
      )) as Exclude<Awaited<ReturnType<typeof load>>, void>;
      expect(mismatchedResult.webhooks?.activeFailures).toHaveLength(1);
      expect(mismatchedResult.webhooks?.activeFailures?.[0]).toMatchObject({
        id: 'hook-recovered',
        errorMessage: UNREADABLE_SECRET_ERROR,
      });

      // After restoring APP_SECRET, activeWebhookFailures is empty for the recovered webhook
      process.env.APP_SECRET = 'c'.repeat(32);
      const recoveredResult = (await load(
        eventWithSession('user-session'),
      )) as Exclude<Awaited<ReturnType<typeof load>>, void>;
      expect(recoveredResult.webhooks?.activeFailures).toEqual([]);
    } finally {
      process.env.APP_SECRET = originalSecret;
    }
  });

  it('renders Retry all failing and Retry all suspended with retryable counts and hides Retry all suspended when all suspended feeds are config-suspended', async () => {
    const { render } = await import('svelte/server');
    const { default: StatusPage } = await import('./+page.svelte');

    const mixedRendered = render(StatusPage, {
      props: {
        data: {
          feedCount: 6,
          articleCount: 20,
          jobCount: 1,
          failingFeeds: [
            {
              id: 'f-1',
              title: 'Lobsters',
              last_error: 'HTTP 503',
              error_count: 3,
            },
            {
              id: 'f-2',
              title: 'Daring Fireball',
              last_error: 'Timeout',
              error_count: 1,
            },
          ],
          suspendedFeeds: [
            {
              id: 's-retry',
              title: 'Stratechery',
              last_error: 'HTTP 502',
              error_count: 6,
              poll_suspended_reason: 'error_limit',
            },
            {
              id: 's-auth',
              title: 'Private Newsletter',
              last_error: 'Cross-origin redirect',
              error_count: 1,
              poll_suspended_reason: 'auth_redirect',
            },
            {
              id: 's-410',
              title: 'Old Tech Blog',
              last_error: 'HTTP 410 Gone',
              error_count: 1,
              poll_suspended_reason: 'gone_410',
            },
          ],
        },
      },
    });

    expect(mixedRendered.body).toContain('Retry all failing (2)');
    expect(mixedRendered.body).toContain('Retry all suspended (1)');

    const configOnlyRendered = render(StatusPage, {
      props: {
        data: {
          feedCount: 2,
          articleCount: 5,
          jobCount: 0,
          failingFeeds: [],
          suspendedFeeds: [
            {
              id: 's-auth',
              title: 'Private Newsletter',
              last_error: 'Cross-origin redirect',
              error_count: 1,
              poll_suspended_reason: 'auth_redirect',
            },
            {
              id: 's-creds',
              title: 'Protected Feed',
              last_error: 'Credentials unreadable',
              error_count: 1,
              poll_suspended_reason: 'credentials_unreadable',
            },
          ],
        },
      },
    });

    expect(configOnlyRendered.body).not.toContain('Retry all failing');
    expect(configOnlyRendered.body).not.toContain('Retry all suspended');
  });
});
