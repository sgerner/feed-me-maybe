import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createTestDb, type TestDbHandle } from '#lib/server/db/test-db.ts';
import { getDb } from '#lib/server/db/index.ts';
import {
  parseAndValidateFeedCustomHeaders,
  protectFeedCustomHeaders,
  revealFeedCustomHeaders,
} from '#lib/server/feed-auth.ts';
import {
  cacheDiscoveredFeedPreview,
  getCachedFeedPreview,
} from '#lib/server/feed-preview.ts';
import { ingestFeed } from '#lib/server/feed/ingester.ts';
import { importOpml } from '#lib/server/opml.ts';
import { tryDiscoverPlatformSource } from '#lib/server/sources/platforms.ts';

vi.mock('node:dns/promises', () => ({
  default: {
    lookup: vi
      .fn()
      .mockResolvedValue([{ address: '93.184.216.34', family: 4 }]),
  },
}));

describe('feed custom header handling', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-custom-headers-');
  });

  afterAll(() => {
    vi.unstubAllGlobals();
    testDb.cleanup();
  });

  it('rejects values that fetch would echo back in an error message', () => {
    expect(parseAndValidateFeedCustomHeaders('X-Key: abc€').valid).toBe(false);
  });

  it('sends custom headers to same-origin platform probes', async () => {
    const seen: Array<string | null> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((_input: unknown, init?: RequestInit) => {
        seen.push(new Headers(init?.headers).get('x-api-key'));
        return Promise.resolve(new Response('', { status: 404 }));
      }),
    );
    await tryDiscoverPlatformSource({
      url: 'https://bsky.app/profile/bsky.app',
      discover: true,
      overallDeadline: AbortSignal.timeout(10_000),
      requestedUseProxy: false,
      canFallbackToProxy: false,
      customHeaders: { 'X-API-Key': 'demo-key' },
    });
    expect(seen).toEqual(['demo-key']);
  });

  it('does not cache header-authenticated previews for anonymous lookups', () => {
    const url = 'https://private.example.com/feed.xml';
    cacheDiscoveredFeedPreview({
      requestedUrl: url,
      outboundHeaders: { customHeaders: { 'X-API-Key': 'demo-key' } },
      discovered: {
        ok: true,
        sourceType: 'rss',
        normalizedUrl: url,
        sourceMetadata: '{}',
        useProxy: false,
        autoEnabledProxy: false,
        usedHtmlDiscovery: false,
        defaultTitle: 'Private',
        fetchResult: { success: true, items: [] },
        candidates: [
          {
            url,
            title: 'Private',
            useProxy: false,
            autoEnabledProxy: false,
            fetchResult: { success: true, items: [] },
          },
        ],
      } as unknown as Parameters<
        typeof cacheDiscoveredFeedPreview
      >[0]['discovered'],
    });
    expect(getCachedFeedPreview(url)).toBeNull();
  });

  it('redacts header values that reach ingestion errors', async () => {
    const db = getDb();
    db.prepare(
      `INSERT INTO feeds (id, url, source_type, custom_headers, created_at, updated_at)
       VALUES ('redact', 'https://redact.example.com/feed.xml', 'rss', ?, 1, 1)`,
    ).run(protectFeedCustomHeaders({ 'X-API-Key': 'demo-key-leak' }));
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.reject(new Error('upstream saw demo-key-leak'))),
    );
    const result = await ingestFeed({ feedId: 'redact', force: true });
    expect(result.success).toBe(false);
    const stored = db
      .prepare(
        `SELECT f.last_error, l.error_message FROM feeds f
         JOIN feed_fetch_logs l ON l.feed_id = f.id WHERE f.id = 'redact'`,
      )
      .get() as { last_error: string; error_message: string };
    expect(stored.last_error).toContain('upstream saw');
    expect(JSON.stringify([result, stored])).not.toContain('demo-key-leak');
  });

  it('drops a stored Authorization header when OPML import adds Basic Auth', () => {
    const db = getDb();
    db.prepare(
      `INSERT INTO feeds (id, url, source_type, custom_headers, created_at, updated_at)
       VALUES ('opml', 'https://opml.example.com/feed.xml', 'rss', ?, 1, 1)`,
    ).run(
      protectFeedCustomHeaders({
        Authorization: 'Bearer demo-token',
        'X-Tenant': 'team',
      }),
    );
    importOpml(
      `<opml version="2.0"><body><outline type="rss" text="Feed" xmlUrl="https://alice:demo-password@opml.example.com/feed.xml"/></body></opml>`,
    );
    const stored = db
      .prepare(
        "SELECT auth_username, custom_headers FROM feeds WHERE id = 'opml'",
      )
      .get() as { auth_username: string; custom_headers: string };
    expect(stored.auth_username).toBe('alice');
    expect(revealFeedCustomHeaders(stored.custom_headers)).toEqual({
      'X-Tenant': 'team',
    });
  });
});
