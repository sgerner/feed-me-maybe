import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTestDb } from '#lib/server/db/test-db.ts';
import { buildFeedPreviewCandidates } from '#lib/server/feed-preview.ts';
import { fetchFeed, type FetchResult } from '#lib/server/feed/fetcher.ts';

vi.mock('node:dns/promises', () => ({
  default: {
    lookup: vi
      .fn()
      .mockResolvedValue([{ address: '93.184.216.34', family: 4 }]),
  },
}));

describe('feed-preview derived headlines', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('shows derived opening-text headlines for titleless feed preview sample items', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(
          `<?xml version="1.0" encoding="UTF-8"?>
          <rss version="2.0" xmlns:dc="http://purl.org/dc/elements/1.1/">
            <channel>
              <title>@gargron</title>
              <link>https://mastodon.social/@gargron</link>
              <item>
                <guid>https://mastodon.social/@gargron/101</guid>
                <link>https://mastodon.social/@gargron/101</link>
                <pubDate>Sat, 12 Dec 2026 12:00:00 GMT</pubDate>
                <description><![CDATA[<p>We just shipped a faster timeline indexing pipeline for federated instances. Memory usage dropped significantly.</p>]]></description>
              </item>
              <item>
                <guid>https://mastodon.social/@gargron/100</guid>
                <link>https://mastodon.social/@gargron/100</link>
                <pubDate>Sat, 12 Dec 2026 11:00:00 GMT</pubDate>
                <dc:creator>@gargron</dc:creator>
                <description><![CDATA[<p><img src="https://cdn.mastodon.social/banner.png" /></p>]]></description>
              </item>
            </channel>
          </rss>`,
          { headers: { 'content-type': 'application/rss+xml' } },
        ),
      ),
    );

    const { db, cleanup } = createTestDb();
    try {
      const fetchResult = await fetchFeed(
        'https://mastodon.social/@gargron.rss',
      );
      expect(fetchResult.success).toBe(true);

      const candidates = buildFeedPreviewCandidates(
        {
          ok: true,
          sourceType: 'rss',
          normalizedUrl: 'https://mastodon.social/@gargron.rss',
          sourceMetadata: '{}',
          useProxy: false,
          autoEnabledProxy: false,
          fetchResult,
          defaultTitle: '@gargron',
          format: 'rss',
          candidates: [
            {
              url: 'https://mastodon.social/@gargron.rss',
              title: '@gargron',
              format: 'rss',
              type: 'rss',
              hasStreamTitle: true,
              useProxy: false,
              autoEnabledProxy: false,
              fetchResult,
            },
          ],
        },
        { db },
      );

      expect(candidates).toHaveLength(1);
      expect(candidates[0]?.sampleItems.map((s) => s.title)).toEqual([
        'We just shipped a faster timeline indexing pipeline for federated instances.',
        'Post by @gargron',
      ]);

      // Also verify direct fallback when sample items arrive with empty or 'Untitled' titles
      const fallbackFetchResult: FetchResult = {
        success: true,
        title: 'Micro Feed',
        items: [
          {
            url: 'https://micro.example/post/1',
            title: '',
            summary: '<p>Direct preview fallback headline. More details.</p>',
            categories: [],
            publishedAt: new Date('2026-12-12T12:00:00Z'),
          },
          {
            url: 'https://micro.example/post/2',
            title: 'Untitled',
            author: '@micro',
            summary: '<p><img src="https://micro.example/pic.jpg" /></p>',
            categories: [],
            publishedAt: new Date('2026-12-12T11:00:00Z'),
          },
        ],
      };

      const fallbackCandidates = buildFeedPreviewCandidates(
        {
          ok: true,
          sourceType: 'rss',
          normalizedUrl: 'https://micro.example/feed.xml',
          sourceMetadata: '{}',
          useProxy: false,
          autoEnabledProxy: false,
          fetchResult: fallbackFetchResult,
          defaultTitle: 'Micro Feed',
          format: 'rss',
          candidates: [
            {
              url: 'https://micro.example/feed.xml',
              title: 'Micro Feed',
              format: 'rss',
              type: 'rss',
              hasStreamTitle: true,
              useProxy: false,
              autoEnabledProxy: false,
              fetchResult: fallbackFetchResult,
            },
          ],
        },
        { db },
      );

      expect(fallbackCandidates[0]?.sampleItems.map((s) => s.title)).toEqual([
        'Direct preview fallback headline.',
        'Post by @micro',
      ]);
    } finally {
      cleanup();
    }
  });
});
