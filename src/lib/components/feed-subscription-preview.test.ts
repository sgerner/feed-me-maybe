import { ESLint } from 'eslint';
import { render } from 'svelte/server';
import { describe, expect, it } from 'vitest';
import {
  formatDisplaySiteUrl,
  formatPreviewPostDate,
  formatWeeklyPostRate,
  type FeedPreviewCandidate,
} from '#lib/feed-preview.ts';
import FeedSubscriptionForm from './FeedSubscriptionForm.svelte';

describe('feed-preview formatting helpers', () => {
  it('formats 30-day weekly post rates clearly across active, dormant, and undated feeds', () => {
    expect(
      formatWeeklyPostRate({
        totalItems: 10,
        postsPerWeek: 3.5,
        hasPublishDates: true,
      }),
    ).toBe('3.5 posts/wk (30d)');

    expect(
      formatWeeklyPostRate({
        totalItems: 5,
        postsPerWeek: 1,
        hasPublishDates: true,
      }),
    ).toBe('1 post/wk (30d)');

    expect(
      formatWeeklyPostRate({
        totalItems: 4,
        postsPerWeek: 0,
        hasPublishDates: true,
      }),
    ).toBe('0 posts/wk (30d)');

    expect(
      formatWeeklyPostRate({
        totalItems: 3,
        postsPerWeek: 0,
        hasPublishDates: false,
      }),
    ).toBe('Cadence unknown');
  });

  it('formats relative and calendar preview post dates and compact site URLs', () => {
    const nowMs = new Date('2026-12-01T12:00:00Z').getTime();
    expect(formatPreviewPostDate(null, nowMs)).toBe('No date');
    expect(formatPreviewPostDate(nowMs - 10 * 60_000, nowMs)).toBe('Just now');
    expect(formatPreviewPostDate(nowMs - 5 * 3_600_000, nowMs)).toBe('5h ago');
    expect(formatPreviewPostDate(nowMs - 3 * 86_400_000, nowMs)).toBe('3d ago');
    expect(
      formatPreviewPostDate(new Date('2024-05-14T00:00:00Z').getTime(), nowMs),
    ).toContain('2024');

    expect(formatDisplaySiteUrl('https://www.example.com/blog/')).toBe(
      'example.com/blog',
    );
  });
});

describe('FeedSubscriptionForm SSR preview states and ESLint accessibility', () => {
  it('renders URL entry state with Preview feed CTA and optional add-another checkbox', () => {
    const { body } = render(FeedSubscriptionForm, {
      props: {
        idPrefix: 'modal-feed',
        categories: ['Engineering', 'News'],
        allowAddAnother: true,
      },
    });

    expect(body).toContain('Feed URL');
    expect(body).toContain('Preview feed');
    expect(body).toContain('GitHub');
    expect(body).toContain('YouTube');
    expect(body).toContain('@user@domain');
    expect(body).toContain('Bluesky');
    expect(body).toContain('@handle.bsky.social');
    expect(body).toContain('feed://');
    expect(body).toContain('Full-text extraction');
    expect(body).toContain('id="modal-feed-extraction-toggle"');
    expect(body).not.toContain('id="modal-feed-extraction-options"');
    expect(body).not.toContain('CSS selector');
    expect(body).not.toContain('Remove elements selector');
    expect(body).toContain('Add another feed after subscribing');
    expect(body).toContain('Authentication &amp; headers');
    expect(body).toContain('https://user:pass@host/feed.xml');
  });

  it('renders single-stream dormant preview warning, status badge, site link, and headlines', () => {
    const dormantCandidate: FeedPreviewCandidate = {
      url: 'https://dormant.example.com/feed.xml',
      title: 'Quiet Systems Blog',
      description: 'Occasional systems notes.',
      siteUrl: 'https://dormant.example.com',
      format: 'rss',
      type: 'rss',
      streamLabel: 'User activity',
      alreadySubscribed: false,
      totalItems: 2,
      latestPostAt: new Date('2025-01-10T00:00:00Z').getTime(),
      recentPostCount30d: 0,
      postsPerWeek: 0,
      hasPublishDates: true,
      isDormant: true,
      sampleItems: [
        {
          title: 'Last Post From 2025',
          url: 'https://dormant.example.com/last-post',
          publishedAt: new Date('2025-01-10T00:00:00Z').getTime(),
        },
      ],
    };

    const { body } = render(FeedSubscriptionForm, {
      props: {
        idPrefix: 'onboarding-feed',
        initialPreviewUrl: 'https://dormant.example.com',
        initialPreviewCandidates: [dormantCandidate],
      },
    });

    expect(body).toContain('Quiet Systems Blog');
    expect(body).toContain('User activity');
    expect(body).toContain('Not subscribed');
    expect(body).toContain('0 posts/wk (30d)');
    expect(body).toContain('Dormant source');
    expect(body).toContain('Occasional systems notes.');
    expect(body).toContain('dormant.example.com');
    expect(body).toContain('Last Post From 2025');
    expect(body).toContain('Change URL');
    expect(body).toContain('Cancel');
  });

  it('renders multi-stream checkboxes and disables already-subscribed streams while keeping their metadata visible', () => {
    const candidates: FeedPreviewCandidate[] = [
      {
        url: 'https://pub.example.com/essays.xml',
        title: 'Essays',
        description: 'Weekly essays',
        siteUrl: 'https://pub.example.com/essays',
        format: 'rss',
        type: 'rss',
        streamLabel: 'Videos (no Shorts)',
        alreadySubscribed: false,
        totalItems: 5,
        latestPostAt: Date.now() - 86_400_000,
        recentPostCount30d: 4,
        postsPerWeek: 0.9,
        hasPublishDates: true,
        isDormant: false,
        sampleItems: [
          {
            title: 'Essay One',
            url: 'https://pub.example.com/essays/1',
            publishedAt: Date.now() - 86_400_000,
          },
        ],
      },
      {
        url: 'https://pub.example.com/firehose.atom',
        title: 'Firehose Links',
        description: 'Hourly link stream',
        siteUrl: 'https://pub.example.com/links',
        format: 'atom',
        type: 'atom',
        streamLabel: 'Shorts',
        alreadySubscribed: true,
        totalItems: 30,
        latestPostAt: Date.now() - 3_600_000,
        recentPostCount30d: 30,
        postsPerWeek: 7,
        hasPublishDates: true,
        isDormant: false,
        sampleItems: [
          {
            title: 'Link Roundup',
            url: 'https://pub.example.com/links/1',
            publishedAt: Date.now() - 3_600_000,
          },
        ],
      },
    ];

    const { body } = render(FeedSubscriptionForm, {
      props: {
        idPrefix: 'multi-feed',
        initialPreviewUrl: 'https://pub.example.com',
        initialPreviewCandidates: candidates,
      },
    });

    expect(body).toContain('Multiple feeds found (2)');
    expect(body).toContain('Select streams to follow');
    expect(body).toContain('type="checkbox"');
    expect(body).toContain('Essays');
    expect(body).toContain('Videos (no Shorts)');
    expect(body).toContain('Weekly essays');
    // Already-subscribed stream still displays its metadata and Subscribed status while checkbox is disabled
    expect(body).toContain('Firehose Links');
    expect(body).toContain('Shorts');
    expect(body).toContain('Hourly link stream');
    expect(body).toContain('7 posts/wk (30d)');
    expect(body).toContain('Subscribed');
    expect(body).toMatch(/id="multi-feed-candidate-1"[^>]*disabled/);
  });

  it('passes ESLint rules cleanly across all modified Svelte and TypeScript files', async () => {
    const eslint = new ESLint({ cwd: process.cwd() });
    const results = await eslint.lintFiles([
      'src/lib/feed-preview.ts',
      'src/lib/server/feed-preview.ts',
      'src/lib/server/source-url.ts',
      'src/lib/server/feed/fetcher.ts',
      'src/lib/server/feed-management.ts',
      'src/lib/server/sources/platforms.ts',
      'src/lib/server/opml.ts',
      'src/routes/api/feeds/preview/+server.ts',
      'src/routes/api/feeds/+server.ts',
      'src/routes/api/feeds/[id]/+server.ts',
      'src/routes/api/feeds/[id]/preview-selector/+server.ts',
      'src/lib/components/FeedSubscriptionForm.svelte',
      'src/routes/feeds/[id]/+page.svelte',
      'src/routes/onboarding/+page.svelte',
      'src/routes/+layout.svelte',
    ]);

    const messages = results.flatMap((result) =>
      result.messages.map((m) => `${result.filePath}:${m.line} ${m.message}`),
    );
    expect(messages).toEqual([]);
  }, 20_000);
});
