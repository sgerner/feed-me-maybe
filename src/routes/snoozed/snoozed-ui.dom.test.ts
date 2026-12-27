import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setupDomTestEnv, type DomTestEnv } from '#lib/test-utils/dom.ts';

const mockPage = vi.hoisted(() => ({
  url: new URL('http://localhost/snoozed'),
  params: {} as Record<string, string>,
  data: { userId: 'admin', sessionId: 'sess-dom' } as Record<string, unknown>,
}));

const csrfMocks = vi.hoisted(() => ({
  fetchWithCsrf: vi.fn(),
}));

vi.mock('$app/state', () => ({
  page: mockPage,
  navigating: { to: null },
}));

vi.mock('$app/navigation', () => ({
  afterNavigate: vi.fn(),
  beforeNavigate: vi.fn(),
  goto: vi.fn(async () => undefined),
  invalidate: vi.fn(async () => undefined),
  invalidateAll: vi.fn(async () => undefined),
  refreshAll: vi.fn(async () => undefined),
}));

vi.mock('#lib/client/csrf.ts', () => ({
  fetchWithCsrf: csrfMocks.fetchWithCsrf,
}));

import ArticleList from '#lib/components/ArticleList.svelte';
import SnoozedPage from './+page.svelte';

describe('article snooze UI (Snoozed view and card overflow menu)', () => {
  let env: DomTestEnv;

  beforeEach(() => {
    env = setupDomTestEnv();
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    csrfMocks.fetchWithCsrf.mockReset();
    mockPage.url = new URL('http://localhost/snoozed');
    mockPage.data = { userId: 'admin', sessionId: 'sess-dom' };
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    env.cleanup();
  });

  it('lists snoozed articles with return times on /snoozed and removes an item immediately on Unsnooze', async () => {
    const now = Date.now();
    const soonTs = now + 2 * 60 * 60 * 1000;
    const laterTs = now + 48 * 60 * 60 * 1000;

    csrfMocks.fetchWithCsrf.mockResolvedValue(
      new Response(
        JSON.stringify({
          operationId: 'op-unsnooze-1',
          idempotencyKey: 'idem-1',
          idempotent: false,
          serverRevision: 2,
          previousServerStateAt: now,
          serverStateAt: now + 10,
          changes: [
            {
              articleId: 'art-1',
              action: 'unsnooze',
              changed: true,
              before: {
                read: false,
                saved: false,
                hidden: false,
                snoozedUntil: soonTs,
                thumbsUp: false,
                thumbsDown: false,
              },
              after: {
                read: false,
                saved: false,
                hidden: false,
                snoozedUntil: null,
                thumbsUp: false,
                thumbsDown: false,
              },
              createdAt: now + 10,
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const component = mount(SnoozedPage, {
      target: env.container,
      props: {
        data: {
          articles: [
            {
              id: 'art-1',
              feed_id: 'feed-1',
              url: 'https://example.com/1',
              title: 'Deep Technical Post',
              author: 'Ada',
              summary: 'Long-form systems analysis',
              published_at: now - 3600_000,
              fetched_at: now - 3600_000,
              read: 0,
              saved: 0,
              hidden: 0,
              snoozed_until: soonTs,
              reading_time_minutes: 12,
              feed_title: 'Systems Blog',
              feed_category: 'Tech',
              feed_url: 'https://example.com/rss',
            },
            {
              id: 'art-2',
              feed_id: 'feed-1',
              url: 'https://example.com/2',
              title: 'Weekend Essay',
              author: 'Grace',
              summary: null,
              published_at: now - 7200_000,
              fetched_at: now - 7200_000,
              read: 0,
              saved: 0,
              hidden: 0,
              snoozed_until: laterTs,
              reading_time_minutes: 8,
              feed_title: 'Systems Blog',
              feed_category: 'Tech',
              feed_url: 'https://example.com/rss',
            },
          ],
          total: 2,
          snapshotAt: now,
        },
      },
    });
    flushSync();

    expect(
      env.container.querySelectorAll('[data-snoozed-article]').length,
    ).toBe(2);
    expect(
      env.container.querySelector('[data-snoozed-return-time]')?.textContent,
    ).toContain('Returns');

    const unsnoozeBtn = env.container.querySelector(
      '[data-unsnooze-btn="art-1"]',
    ) as HTMLButtonElement | null;
    expect(unsnoozeBtn).not.toBeNull();
    unsnoozeBtn!.click();
    flushSync();

    // Removed immediately from the Snoozed view
    expect(
      env.container.querySelector('[data-snoozed-article="art-1"]'),
    ).toBeNull();
    expect(
      env.container.querySelectorAll('[data-snoozed-article]').length,
    ).toBe(1);

    await vi.waitFor(() => {
      expect(csrfMocks.fetchWithCsrf).toHaveBeenCalledTimes(1);
    });
    const [url, init] = csrfMocks.fetchWithCsrf.mock.calls[0] as [
      string,
      RequestInit,
    ];
    expect(url).toBe('/api/article-state');
    const payload = JSON.parse(String(init.body)) as {
      articleId: string;
      action: string;
    };
    expect(payload.articleId).toBe('art-1');
    expect(payload.action).toBe('unsnooze');

    await unmount(component);
  });

  it('exposes Snooze presets and Unsnooze in the ArticleList card overflow menu and removes snoozed cards from /inbox', async () => {
    const now = Date.now();
    const futureTs = now + 24 * 60 * 60 * 1000;
    mockPage.url = new URL('http://localhost/inbox');

    csrfMocks.fetchWithCsrf.mockResolvedValue(
      new Response(
        JSON.stringify({
          operationId: 'op-snooze-card',
          idempotencyKey: 'idem-card',
          idempotent: false,
          serverRevision: 3,
          previousServerStateAt: now,
          serverStateAt: now + 10,
          changes: [
            {
              articleId: 'card-1',
              action: 'snooze',
              changed: true,
              before: {
                read: false,
                saved: false,
                hidden: false,
                snoozedUntil: null,
                thumbsUp: false,
                thumbsDown: false,
              },
              after: {
                read: false,
                saved: false,
                hidden: false,
                snoozedUntil: futureTs,
                thumbsUp: false,
                thumbsDown: false,
              },
              createdAt: now + 10,
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const component = mount(ArticleList, {
      target: env.container,
      props: {
        articles: [
          {
            id: 'card-1',
            url: 'https://example.com/card-1',
            title: 'Inbox Story',
            summary: 'Defer me until tomorrow',
            published_at: now - 1000,
            fetched_at: now - 1000,
            feed_id: 'feed-1',
            feed_title: 'Tech Daily',
            read: false,
            saved: false,
            hidden: false,
            snoozed_until: null,
          },
          {
            id: 'card-2',
            url: 'https://example.com/card-2',
            title: 'Already Snoozed Story',
            summary: 'Has active snooze',
            published_at: now - 2000,
            fetched_at: now - 2000,
            feed_id: 'feed-1',
            feed_title: 'Tech Daily',
            read: false,
            saved: true,
            hidden: false,
            snoozed_until: futureTs,
          },
        ],
        unreadOnly: true,
      },
    });
    flushSync();

    // Verify all 4 presets appear in card-1's overflow menu
    const card1 = env.container.querySelector('#article-card-1');
    expect(card1).not.toBeNull();
    const presetButtons = Array.from(
      card1!.querySelectorAll('[data-article-snooze-preset]'),
    ).map((el) => el.getAttribute('data-article-snooze-preset'));
    expect(presetButtons).toEqual([
      'later_today',
      'tomorrow',
      'this_weekend',
      'next_week',
    ]);

    // Verify Unsnooze appears on card-2 which has an active snooze
    const card2 = env.container.querySelector('#article-card-2');
    expect(
      card2?.querySelector(
        'button[aria-label="Unsnooze Already Snoozed Story"]',
      ),
    ).not.toBeNull();

    // Click "Tomorrow" preset on card-1
    const tomorrowBtn = card1!.querySelector(
      '[data-article-snooze-preset="tomorrow"]',
    ) as HTMLButtonElement;
    tomorrowBtn.click();
    flushSync();

    // Card-1 leaves /inbox immediately
    expect(env.container.querySelector('#article-card-1')).toBeNull();

    await vi.waitFor(() => {
      expect(csrfMocks.fetchWithCsrf).toHaveBeenCalledTimes(1);
    });
    const [url, init] = csrfMocks.fetchWithCsrf.mock.calls[0] as [
      string,
      RequestInit,
    ];
    expect(url).toBe('/api/article-state');
    const payload = JSON.parse(String(init.body)) as {
      articleId: string;
      action: string;
      snoozed_until: number;
    };
    expect(payload.articleId).toBe('card-1');
    expect(payload.action).toBe('snooze');
    expect(payload.snoozed_until).toBeGreaterThan(now);

    await unmount(component);
  });

  it('appends ?from=/snoozed to article links, hands keyboard focus across rows to empty state on unsnooze, renders offlineFallback notice, and enforces 44px coarse-pointer touch targets', async () => {
    const { readFileSync } = await import('node:fs');
    const now = Date.now();
    const soonTs = now + 2 * 60 * 60 * 1000;
    const laterTs = now + 48 * 60 * 60 * 1000;

    csrfMocks.fetchWithCsrf.mockImplementation(async () =>
      Response.json({
        operationId: 'op-unsnooze-focus',
        changes: [
          {
            articleId: 'art-1',
            action: 'unsnooze',
            changed: true,
          },
        ],
      }),
    );

    const component = mount(SnoozedPage, {
      target: env.container,
      props: {
        data: {
          articles: [
            {
              id: 'art-1',
              feed_id: 'feed-1',
              url: 'https://example.com/1',
              title: 'First Snoozed',
              author: 'Ada',
              summary: null,
              published_at: now - 3600_000,
              fetched_at: now - 3600_000,
              read: 0,
              saved: 0,
              hidden: 0,
              snoozed_until: soonTs,
              reading_time_minutes: 5,
              feed_title: 'Systems Blog',
              feed_category: 'Tech',
              feed_url: 'https://example.com/rss',
            },
            {
              id: 'art-2',
              feed_id: 'feed-1',
              url: 'https://example.com/2',
              title: 'Second Snoozed',
              author: 'Grace',
              summary: null,
              published_at: now - 7200_000,
              fetched_at: now - 7200_000,
              read: 0,
              saved: 0,
              hidden: 0,
              snoozed_until: laterTs,
              reading_time_minutes: 8,
              feed_title: 'Systems Blog',
              feed_category: 'Tech',
              feed_url: 'https://example.com/rss',
            },
          ],
          total: 2,
          snapshotAt: now,
        },
      },
    });
    flushSync();

    // Return-path contract: article links include ?from=/snoozed
    const links = Array.from(env.container.querySelectorAll('h2 a')).map((a) =>
      a.getAttribute('href'),
    );
    expect(links).toEqual([
      '/articles/art-1?from=/snoozed',
      '/articles/art-2?from=/snoozed',
    ]);

    // Keyboard focus handoff: unsnoozing first row moves focus to next row's unsnooze button
    const firstBtn = env.container.querySelector(
      '[data-unsnooze-btn="art-1"]',
    ) as HTMLButtonElement;
    firstBtn.focus();
    expect(document.activeElement).toBe(firstBtn);
    firstBtn.click();
    flushSync();

    await vi.waitFor(() => {
      const secondBtn = env.container.querySelector(
        '[data-unsnooze-btn="art-2"]',
      ) as HTMLButtonElement | null;
      expect(secondBtn).not.toBeNull();
      expect(document.activeElement).toBe(secondBtn);
    });

    // Unsnoozing the last remaining row moves focus to the empty state container
    const secondBtn = env.container.querySelector(
      '[data-unsnooze-btn="art-2"]',
    ) as HTMLButtonElement;
    secondBtn.click();
    flushSync();

    await vi.waitFor(() => {
      const emptyEl = env.container.querySelector('[data-snoozed-empty]');
      expect(emptyEl).not.toBeNull();
      expect(document.activeElement).toBe(emptyEl);
    });

    await unmount(component);

    // Offline fallback notice renders when data.offlineFallback is true
    const offlineComponent = mount(SnoozedPage, {
      target: env.container,
      props: {
        data: {
          articles: [],
          total: 0,
          snapshotAt: now,
          offlineFallback: true,
        },
      },
    });
    flushSync();
    expect(
      env.container.querySelector('[data-snoozed-offline-notice]')?.textContent,
    ).toContain('Snoozed articles unavailable offline');
    await unmount(offlineComponent);

    // Coarse-pointer 44px touch target rule covers [data-unsnooze-btn]
    const appCss = readFileSync('src/app.css', 'utf8');
    const coarseMatch = appCss.match(
      /@media\s*\(pointer:\s*coarse\)\s*\{[\s\S]*?\[data-unsnooze-btn\][\s\S]*?min-width:\s*2\.75rem;[\s\S]*?min-height:\s*2\.75rem;/,
    );
    expect(coarseMatch).not.toBeNull();
  });
});
