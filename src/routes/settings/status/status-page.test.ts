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

  it('exposes article_crawl counts, retryableFailedCount, active leases, and recent failure diagnostics', async () => {
    const startedAt = Date.now() - 5_000;
    const cooldownUntil = Date.now() + 600_000;
    mockGetDb.mockReturnValue({
      prepare: vi.fn((sql: string) => ({
        get: vi.fn(() => {
          if (sql.includes('retryable_count')) return { retryable_count: 2 };
          if (sql.includes('FROM feeds')) return { c: 3 };
          if (sql.includes('COUNT(jev_score)')) {
            return { total: 4, scored: 4, missing: 0 };
          }
          if (sql.includes('FROM articles')) return { c: 4 };
          if (sql.includes("status = 'queued' OR status = 'processing'")) {
            return { c: 5 };
          }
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
              { status: 'completed', count: 10 },
              { status: 'failed', count: 2 },
            ];
          }
          if (sql.includes("AND j.status = 'processing'")) {
            return [
              {
                id: 'crawl-lease-1',
                attempts: 1,
                max_attempts: 3,
                started_at: startedAt,
                created_at: startedAt - 1000,
                payload: JSON.stringify({
                  articleId: 'art-live',
                  feedId: 'feed-live',
                }),
                article_id: 'art-live',
                article_title: 'Live Extraction',
                feed_id: 'feed-live',
                feed_title: 'Engineering Blog',
              },
            ];
          }
          if (sql.includes("WHERE j.type = 'article_crawl'")) {
            return [
              {
                id: 'crawl-fail-1',
                status: 'failed',
                attempts: 3,
                max_attempts: 3,
                scheduled_at: null,
                completed_at: startedAt,
                created_at: startedAt - 2000,
                error_message: 'HTTP 429 rate limited',
                payload: JSON.stringify({
                  articleId: 'art-fail',
                  feedId: 'feed-live',
                }),
                result: JSON.stringify({
                  httpStatus: 429,
                  retryable: true,
                  cooldownUntil,
                }),
                article_id: 'art-fail',
                article_title: 'Rate Limited Story',
                feed_id: 'feed-live',
                feed_title: 'Engineering Blog',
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
      jobCount: 5,
      crawl: {
        counts: {
          queued: 1,
          processing: 1,
          completed: 10,
          failed: 2,
        },
        retryableFailedCount: 2,
        activeLeases: [
          expect.objectContaining({
            id: 'crawl-lease-1',
            articleId: 'art-live',
            articleTitle: 'Live Extraction',
            feedTitle: 'Engineering Blog',
            startedAt,
          }),
        ],
        recentFailures: [
          expect.objectContaining({
            id: 'crawl-fail-1',
            articleId: 'art-fail',
            httpStatus: 429,
            retryable: true,
            cooldownUntil,
          }),
        ],
      },
    });
  });
});
