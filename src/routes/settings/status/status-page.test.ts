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

  it('reports active processing crawl leases, crawl status counts, and recent crawl failures in load and UI', async () => {
    const { render } = await import('svelte/server');
    const { default: StatusPage } = await import('./+page.svelte');
    const startedAt = 1_700_000_000_000;

    mockGetDb.mockReturnValue({
      prepare: vi.fn((sql: string) => ({
        get: vi.fn(() => {
          if (sql.includes('FROM feeds')) return { c: 3 };
          if (sql.includes('COUNT(jev_score)')) {
            return { total: 10, scored: 8, missing: 2 };
          }
          if (sql.includes('FROM articles')) return { c: 10 };
          if (sql.includes("status = 'queued' OR status = 'processing'")) {
            return { c: 4 };
          }
          return undefined;
        }),
        all: vi.fn((param?: string) => {
          if (sql.includes('GROUP BY status') && param === 'article_crawl') {
            return [
              { status: 'processing', count: 1 },
              { status: 'queued', count: 3 },
              { status: 'completed', count: 12 },
              { status: 'failed', count: 2 },
            ];
          }
          if (
            sql.includes("j.status = 'processing'") &&
            param === 'article_crawl'
          ) {
            return [
              {
                id: 'crawl-lease-1',
                article_id: 'art-lease-1',
                article_title: 'In-Flight Publisher Story',
                feed_title: 'Systems Blog',
                attempts: 1,
                max_attempts: 2,
                started_at: startedAt,
              },
            ];
          }
          if (
            sql.includes("j.status = 'failed'") &&
            param === 'article_crawl'
          ) {
            return [
              {
                id: 'crawl-err-1',
                status: 'failed',
                article_id: 'art-err-1',
                article_title: 'Timed Out Story',
                feed_title: 'News Wire',
                attempts: 2,
                max_attempts: 2,
                scheduled_at: null,
                completed_at: startedAt - 5000,
                created_at: startedAt - 40_000,
                error_message: 'Publisher returned HTTP 503',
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

    const data = await load(eventWithSession('user-session'));
    expect(data).toMatchObject({
      jobCount: 4,
      crawl: {
        processingCount: 1,
        queuedCount: 3,
        completedCount: 12,
        failedCount: 2,
        activeLeases: [
          {
            id: 'crawl-lease-1',
            article_id: 'art-lease-1',
            article_title: 'In-Flight Publisher Story',
            feed_title: 'Systems Blog',
            attempts: 1,
            max_attempts: 2,
            started_at: startedAt,
            lease_expires_at: startedAt + 120_000,
          },
        ],
        recentFailures: [
          expect.objectContaining({
            id: 'crawl-err-1',
            article_title: 'Timed Out Story',
            error_message: 'Publisher returned HTTP 503',
          }),
        ],
      },
    });

    const rendered = render(StatusPage, { props: { data: data as never } });
    expect(rendered.body).toContain('Full-Text Extraction');
    expect(rendered.body).toContain('1 active crawl lease');
    expect(rendered.body).toContain('In-Flight Publisher Story');
    expect(rendered.body).toContain('Publisher returned HTTP 503');
    expect(rendered.body).toContain('Retry failed crawls');
  });
});
