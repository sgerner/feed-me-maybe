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
          return sql.includes('COUNT(jev_score)')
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
          if (sql.includes('COUNT(jev_score)')) {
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
      jev: {
        cooldownUntil: futureCooldown,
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

  it('exposes article_crawl counts, retryableFailedCount, and recent crawl failure metadata', async () => {
    const cooldownUntil = Date.now() + 300_000;
    mockGetDb.mockReturnValue({
      prepare: vi.fn((sql: string) => ({
        get: vi.fn(() => {
          if (sql.includes('retryable_count')) {
            expect(sql).toContain("json_extract(j.result, '$.ssrfBlocked')");
            return { retryable_count: 2 };
          }
          if (sql.includes('FROM feeds')) return { c: 2 };
          if (sql.includes('COUNT(jev_score)')) {
            return { total: 4, scored: 2, missing: 2 };
          }
          if (sql.includes('FROM articles')) return { c: 4 };
          if (sql.includes("status = 'queued'")) return { c: 1 };
          return undefined;
        }),
        all: vi.fn(() => {
          if (
            sql.includes("WHERE type = 'article_crawl'") &&
            sql.includes('GROUP BY status')
          ) {
            return [
              { status: 'queued', count: 1 },
              { status: 'processing', count: 1 },
              { status: 'completed', count: 8 },
              { status: 'failed', count: 2 },
            ];
          }
          if (sql.includes('COALESCE(j.completed_at, j.created_at) DESC')) {
            return [
              {
                id: 'crawl-fail-429',
                status: 'failed',
                attempts: 3,
                max_attempts: 3,
                scheduled_at: null,
                completed_at: 80_000,
                created_at: 70_000,
                error_message: 'HTTP error 429',
                payload: JSON.stringify({
                  articleId: 'art-429',
                  feedId: 'feed-tech',
                }),
                result: JSON.stringify({
                  retryable: true,
                  httpStatus: 429,
                  cooldownUntil,
                }),
                article_id: 'art-429',
                article_title: 'Rate Limited Deep Dive',
                feed_id: 'feed-tech',
                feed_title: 'Tech Blog',
              },
              {
                id: 'crawl-fail-404',
                status: 'failed',
                attempts: 1,
                max_attempts: 3,
                scheduled_at: null,
                completed_at: 75_000,
                created_at: 74_000,
                error_message: 'HTTP error 404',
                payload: JSON.stringify({
                  articleId: 'art-404',
                  feedId: 'feed-news',
                }),
                result: JSON.stringify({
                  retryable: false,
                  permanent: true,
                  httpStatus: 404,
                  cooldownUntil: null,
                }),
                article_id: 'art-404',
                article_title: 'Deleted Publisher Page',
                feed_id: 'feed-news',
                feed_title: 'Daily News',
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
      crawl: {
        counts: {
          queued: 1,
          processing: 1,
          completed: 8,
          failed: 2,
        },
        retryableFailedCount: 2,
        recentFailures: [
          {
            id: 'crawl-fail-429',
            status: 'failed',
            articleId: 'art-429',
            articleTitle: 'Rate Limited Deep Dive',
            feedId: 'feed-tech',
            feedTitle: 'Tech Blog',
            attempts: 3,
            maxAttempts: 3,
            errorMessage: 'HTTP error 429',
            httpStatus: 429,
            retryable: true,
            cooldownUntil,
          },
          {
            id: 'crawl-fail-404',
            status: 'failed',
            articleId: 'art-404',
            articleTitle: 'Deleted Publisher Page',
            feedId: 'feed-news',
            feedTitle: 'Daily News',
            attempts: 1,
            maxAttempts: 3,
            errorMessage: 'HTTP error 404',
            httpStatus: 404,
            retryable: false,
            cooldownUntil: null,
          },
        ],
      },
    });
  });

  it('renders Full-Text Crawling counts, failure links, and batch retry button state on /settings/status', async () => {
    const { render } = await import('svelte/server');
    const StatusPage = (await import('./+page.svelte')).default;

    const withFailures = render(StatusPage, {
      props: {
        data: {
          feedCount: 3,
          articleCount: 12,
          jobCount: 1,
          crawl: {
            jobs: [
              { status: 'queued', count: 1 },
              { status: 'completed', count: 9 },
              { status: 'failed', count: 2 },
            ],
            counts: {
              queued: 1,
              processing: 0,
              completed: 9,
              failed: 2,
            },
            retryableFailedCount: 2,
            recentFailures: [
              {
                id: 'crawl-fail-1',
                status: 'failed',
                articleId: 'art-429',
                articleTitle: 'Rate Limited Deep Dive',
                feedId: 'feed-tech',
                feedTitle: 'Tech Blog',
                attempts: 3,
                maxAttempts: 3,
                errorMessage: 'HTTP error 429',
                httpStatus: 429,
                retryable: true,
                cooldownUntil: 1_700_000_300_000,
                scheduledAt: null,
                failedAt: 1_700_000_000_000,
              },
            ],
          },
        },
      },
    });

    expect(withFailures.body).toContain('Full-Text Crawling');
    expect(withFailures.body).toContain('1 queued');
    expect(withFailures.body).toContain('9 completed');
    expect(withFailures.body).toContain('2 failed');
    expect(withFailures.body).toContain('/articles/art-429');
    expect(withFailures.body).toContain('Rate Limited Deep Dive');
    expect(withFailures.body).toContain('/feeds/feed-tech');
    expect(withFailures.body).toContain('HTTP 429');
    expect(withFailures.body).toContain('transient');
    expect(withFailures.body).toContain('Retry failed crawls');
    expect(withFailures.body).not.toMatch(
      /disabled[^>]*>\s*Retry failed crawls/,
    );

    const withoutRetryable = render(StatusPage, {
      props: {
        data: {
          feedCount: 1,
          articleCount: 4,
          jobCount: 0,
          crawl: {
            jobs: [],
            counts: { queued: 0, processing: 0, completed: 4, failed: 0 },
            retryableFailedCount: 0,
            recentFailures: [],
          },
        },
      },
    });
    expect(withoutRetryable.body).toMatch(
      /disabled[^>]*>\s*Retry failed crawls/,
    );
  });
});
