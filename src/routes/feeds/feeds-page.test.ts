import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { transform as esbuildTransform } from 'esbuild';
import { parseHTML } from 'linkedom';
import { compile, preprocess } from 'svelte/compiler';
import { render } from 'svelte/server';
import { vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from 'vitest';
import { createTestDb, type TestDbHandle } from '#lib/server/db/test-db.ts';
import {
  hasShortcutModifiers,
  isEditableTarget,
  isModalTargetOrOpen,
} from '#lib/utils/keyboard-shortcuts.ts';
import { isBrokenThumbnailElement } from '#lib/client/article-card.ts';
import {
  buildOpmlExportHref,
  formatSavedBookmarkDeleteWarning,
  isErroredFeed,
  resolveFeedDisplayStatus,
} from '#lib/feeds.ts';
import { hasSyntheticOfflineFallback } from '#lib/offline/state.ts';
import { load } from './+page.server';
import {
  applyFeedStateMutationToFeeds,
  completeFeedStateMutation,
  emitFeedStateMutation,
  previewClearCategorySavedSearches,
  removeSidebarCategory,
  renameSidebarCategory,
  SHELL_FEED_STATE_CONTEXT_KEY,
} from '#lib/utils/sidebar-state.ts';
import FeedsPage from './+page.svelte';

describe('/feeds +page.server load', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-feeds-page-');
  });

  beforeEach(() => {
    testDb.reset();
  });

  afterAll(() => {
    testDb.cleanup();
  });

  it('exposes lifecycle columns, suspended health_status, and MAX(a.published_at) as last_published_at while preserving unread counts on suspended feeds', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();
    const olderPostAt = now - 90 * 86_400_000;
    const latestPostAt = now - 2 * 86_400_000;

    db.prepare(
      `INSERT INTO feeds (
        id, url, title, category, enabled, error_count,
        poll_suspended_reason, last_http_status, redirected_from_url,
        last_fetch_status, last_fetch_at, last_error, created_at, updated_at
      ) VALUES
        ('f-active', 'https://canonical.example/rss', 'Active Migrated', 'Tech', 1, 0, NULL, 200, 'https://old.example/rss', 'success', ?, '', ?, ?),
        ('f-410', 'https://retired.example/rss', 'Retired Blog', 'Essays', 1, 1, 'gone_410', 410, NULL, 'error', ?, 'HTTP error 410 (Gone)', ?, ?),
        ('f-paused', 'https://paused.example/rss', 'User Paused', 'Archive', 0, 0, NULL, NULL, NULL, 'never', NULL, '', ?, ?)`,
    ).run(now, now, now, now, now, now, now, now);

    db.prepare(
      `INSERT INTO articles (
        id, feed_id, guid, url, title, published_at, read, hidden, rejected, thumbs_down, fetched_at, created_at, updated_at
      ) VALUES
        ('a-1', 'f-active', 'g1', 'https://canonical.example/1', 'Old Post', ?, 1, 0, 0, 0, ?, ?, ?),
        ('a-2', 'f-active', 'g2', 'https://canonical.example/2', 'Recent Post', ?, 0, 0, 0, 0, ?, ?, ?),
        ('a-3', 'f-410', 'g3', 'https://retired.example/farewell', 'Farewell Unread', ?, 0, 0, 0, 0, ?, ?, ?),
        ('a-4', 'f-paused', 'g4', 'https://paused.example/1', 'Paused Unread', ?, 0, 0, 0, 0, ?, ?, ?)`,
    ).run(
      olderPostAt,
      now,
      now,
      now,
      latestPostAt,
      now,
      now,
      now,
      olderPostAt,
      now,
      now,
      now,
      olderPostAt,
      now,
      now,
      now,
    );

    const data = (await load({
      locals: { sessionId: 'sess-1' },
    } as Parameters<typeof load>[0])) as {
      feeds: Array<{
        id: string;
        enabled: number;
        poll_suspended_reason: string | null;
        last_http_status: number | null;
        redirected_from_url: string | null;
        last_published_at: number | null;
        unread_count: number;
        health_status: string;
      }>;
    };

    const active = data.feeds.find((f) => f.id === 'f-active')!;
    expect(active).toMatchObject({
      enabled: 1,
      poll_suspended_reason: null,
      last_http_status: 200,
      redirected_from_url: 'https://old.example/rss',
      last_published_at: latestPostAt,
      unread_count: 1,
      health_status: 'healthy',
    });

    const retired = data.feeds.find((f) => f.id === 'f-410')!;
    expect(retired).toMatchObject({
      enabled: 1,
      poll_suspended_reason: 'gone_410',
      last_http_status: 410,
      redirected_from_url: null,
      last_published_at: olderPostAt,
      unread_count: 1,
      health_status: 'suspended',
    });

    // Suspended feed retains enabled=1 so its unread story counts toward totalUnread, while user-paused (enabled=0) does not
    const totalUnread = data.feeds.reduce(
      (sum, feed) =>
        feed.enabled ? sum + Number(feed.unread_count || 0) : sum,
      0,
    );
    expect(totalUnread).toBe(2);
  });

  it('verifies stored credential decryption at runtime in /feeds load under matching and mismatched APP_SECRET', async () => {
    const originalSecret = process.env.APP_SECRET;
    process.env.APP_SECRET =
      'feeds-page-secret-alpha-at-least-thirty-two-chars!';
    const { getDb } = await import('#lib/server/db/index.ts');
    const { protectFeedSecret } = await import('#lib/server/feed-auth.ts');
    const db = getDb();
    const now = Date.now();

    try {
      const encPw = protectFeedSecret('top-secret-pw');
      const encCookie = protectFeedSecret('sid=top-secret-cookie');
      db.prepare(
        `INSERT INTO feeds (
          id, url, title, enabled, auth_username, auth_password, cookie_header, created_at, updated_at
        ) VALUES ('f-secret', 'https://private.example/rss', 'Private Feed', 1, 'alice', ?, ?, ?, ?)`,
      ).run(encPw, encCookie, now, now);

      const matchingLoad = (await load({
        locals: { sessionId: 'sess-1' },
      } as Parameters<typeof load>[0])) as {
        feeds: Array<Record<string, unknown>>;
      };
      expect(matchingLoad.feeds[0]).toMatchObject({
        id: 'f-secret',
        has_auth_password: true,
        auth_password_unreadable: false,
        has_cookie_header: true,
        cookie_header_unreadable: false,
      });

      process.env.APP_SECRET =
        'feeds-page-secret-bravo-at-least-thirty-two-chars!';
      const mismatchedLoad = (await load({
        locals: { sessionId: 'sess-1' },
      } as Parameters<typeof load>[0])) as {
        feeds: Array<Record<string, unknown>>;
      };
      expect(mismatchedLoad.feeds[0]).toMatchObject({
        id: 'f-secret',
        has_auth_password: false,
        auth_password_unreadable: true,
        has_cookie_header: false,
        cookie_header_unreadable: true,
      });
      expect(JSON.stringify(mismatchedLoad)).not.toContain(encPw);
      expect(JSON.stringify(mismatchedLoad)).not.toContain('top-secret-pw');
    } finally {
      if (originalSecret === undefined) delete process.env.APP_SECRET;
      else process.env.APP_SECRET = originalSecret;
    }
  });

  it('computes undated fetched_at activity fallback, 30-day cadence/read/hidden metrics, dormancy, quiet-poll backoff, and dormant batch filter actions', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { POST: batchPost } = await import('../api/feeds/batch/+server.ts');
    const db = getDb();
    const now = Date.now();
    const dayMs = 24 * 60 * 60 * 1000;

    db.prepare(
      `INSERT INTO feeds (
        id, url, title, category, enabled, poll_interval_mins, fetch_count_since_change,
        error_count, last_fetch_status, last_fetch_at, last_error, created_at, updated_at
      ) VALUES
        ('f-noisy', 'https://noisy.example/rss', 'Noisy Wire', 'News', 1, 30, 15, 0, 'success', ?, '', ?, ?),
        ('f-undated', 'https://undated.example/rss', 'Undated Digest', 'Tech', 1, 30, 0, 0, 'success', ?, '', ?, ?),
        ('f-dormant-empty', 'https://empty.example/rss', 'Silent Launch', 'Tech', 1, 30, 55, 0, 'success', ?, '', ?, ?),
        ('f-dormant-old', 'https://archive.example/rss', 'Quarterly Notes', 'Essays', 1, 30, 20, 0, 'success', ?, '', ?, ?)`,
    ).run(
      now - 5 * 60_000,
      now - 60 * dayMs,
      now,
      now - 5 * 60_000,
      now - 20 * dayMs,
      now,
      now - 5 * 60_000,
      now - 45 * dayMs,
      now,
      now - 5 * 60_000,
      now - 180 * dayMs,
      now,
    );

    const insertArt = db.prepare(
      `INSERT INTO articles (
        id, feed_id, guid, url, title, published_at, read, hidden, rejected, thumbs_down, fetched_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?)`,
    );

    // f-noisy: 10 articles in 30d window (6 hidden = 60%, 3 read)
    for (let i = 1; i <= 10; i += 1) {
      const ts = now - i * dayMs;
      insertArt.run(
        `noisy-${i}`,
        'f-noisy',
        `g-noisy-${i}`,
        `https://noisy.example/${i}`,
        `Noisy ${i}`,
        ts,
        i <= 3 ? 1 : 0,
        i <= 6 ? 1 : 0,
        ts,
        ts,
        ts,
      );
    }

    // f-undated: published_at IS NULL, fetched 2 days ago
    const undatedFetchedAt = now - 2 * dayMs;
    insertArt.run(
      'undated-1',
      'f-undated',
      'g-undated-1',
      'https://undated.example/1',
      'Undated Entry',
      null,
      1,
      0,
      undatedFetchedAt,
      undatedFetchedAt,
      undatedFetchedAt,
    );

    // f-dormant-old: last post 120 days ago (> 90 days)
    const dormantOldAt = now - 120 * dayMs;
    insertArt.run(
      'old-1',
      'f-dormant-old',
      'g-old-1',
      'https://archive.example/1',
      'Old Essay',
      dormantOldAt,
      1,
      0,
      dormantOldAt,
      dormantOldAt,
      dormantOldAt,
    );

    const data = (await load({
      locals: { sessionId: 'sess-hygiene' },
    } as Parameters<typeof load>[0])) as {
      feeds: Array<Record<string, unknown>>;
    };

    const byId = new Map(data.feeds.map((f) => [f.id as string, f]));
    expect(byId.get('f-noisy')).toMatchObject({
      health_status: 'healthy',
      is_dormant: false,
      posts_30d: 10,
      posts_per_week: 2.3,
      read_count_30d: 3,
      hidden_count_30d: 6,
      hidden_rate_30d: 60,
      effective_poll_interval_mins: 60,
      quiet_backoff_multiplier: 2,
    });
    expect(byId.get('f-undated')).toMatchObject({
      health_status: 'healthy',
      is_dormant: false,
      last_published_at: null,
      last_activity_at: undatedFetchedAt,
      last_activity_undated: true,
      posts_30d: 1,
      read_count_30d: 1,
    });
    expect(byId.get('f-dormant-empty')).toMatchObject({
      health_status: 'dormant',
      is_dormant: true,
      unread_count: 0,
      visible_count: 0,
      total_items: 0,
      last_activity_at: null,
      effective_poll_interval_mins: 120,
      quiet_backoff_multiplier: 4,
    });
    expect(byId.get('f-dormant-old')).toMatchObject({
      health_status: 'dormant',
      is_dormant: true,
      total_items: 1,
      last_activity_at: dormantOldAt,
      last_activity_undated: false,
    });

    // Server-side batch endpoint supports statusFilter: 'dormant'
    const batchRes = await batchPost({
      locals: { sessionId: 'sess-hygiene' },
      request: new Request('http://localhost/api/feeds/batch', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          action: 'disable',
          statusFilter: 'dormant',
        }),
      }),
    } as unknown as Parameters<typeof batchPost>[0]);
    expect(batchRes.status).toBe(200);
    const batchJson = (await batchRes.json()) as { updated: number };
    expect(batchJson.updated).toBe(2);

    const enabledRows = db
      .prepare('SELECT id, enabled FROM feeds ORDER BY id ASC')
      .all() as Array<{ id: string; enabled: number }>;
    expect(enabledRows).toEqual([
      { id: 'f-dormant-empty', enabled: 0 },
      { id: 'f-dormant-old', enabled: 0 },
      { id: 'f-noisy', enabled: 1 },
      { id: 'f-undated', enabled: 1 },
    ]);
  });
});

type TestFeed = {
  id: string;
  url: string;
  title?: string | null;
  category?: string | null;
  icon_url?: string | null;
  enabled: boolean | number;
  error_count: number;
  poll_suspended_reason?: string | null;
  last_http_status?: number | null;
  redirected_from_url?: string | null;
  last_fetch_status?: string | null;
  last_fetch_at?: number | null;
  last_error?: string | null;
  health_status?: string;
  health_stale?: boolean;
  crawl_failure_count?: number;
  last_crawl_error?: string | null;
  unread_count: number;
  saved_count?: number;
  visible_count: number;
  total_items?: number;
  last_published_at?: number | null;
  last_activity_at?: number | null;
  last_activity_undated?: boolean;
  posts_30d?: number;
  posts_per_week?: number;
  read_count_30d?: number;
  hidden_count_30d?: number;
  hidden_rate_30d?: number;
  is_dormant?: boolean;
  effective_poll_interval_mins?: number;
  quiet_backoff_multiplier?: number;
};

type FeedsPageMocks = {
  refreshAll: Mock<(...args: any[]) => any>;
  fetchWithCsrf: Mock<(...args: any[]) => any>;
  importOpmlWithToasts: Mock<(...args: any[]) => any>;
  importOpmlUrlWithToasts: Mock<(...args: any[]) => any>;
  buildOpmlExportHref: typeof buildOpmlExportHref;
  cancelFeedSync: Mock<(...args: any[]) => any>;
  retryFailedCrawls: Mock<(...args: any[]) => any>;
  getCachedArticles: Mock<(...args: any[]) => any>;
  getCachedLayoutFeedSummary: Mock<(...args: any[]) => any>;
  hasSyntheticOfflineFallback: typeof hasSyntheticOfflineFallback;
  syncOfflineFeedAction: Mock<(...args: any[]) => any>;
  addToast: Mock<(...args: any[]) => any>;
  openAddFeed: Mock<(...args: any[]) => any>;
  hasShortcutModifiers: typeof hasShortcutModifiers;
  isEditableTarget: typeof isEditableTarget;
  isModalTargetOrOpen: typeof isModalTargetOrOpen;
  isBrokenThumbnailElement: typeof isBrokenThumbnailElement;
  formatSavedBookmarkDeleteWarning: typeof formatSavedBookmarkDeleteWarning;
  isErroredFeed: typeof isErroredFeed;
  resolveFeedDisplayStatus: typeof resolveFeedDisplayStatus;
  removeSidebarCategory: typeof removeSidebarCategory;
  renameSidebarCategory: typeof renameSidebarCategory;
  applyFeedStateMutationToFeeds: typeof applyFeedStateMutationToFeeds;
  completeFeedStateMutation: typeof completeFeedStateMutation;
  emitFeedStateMutation: typeof emitFeedStateMutation;
  previewClearCategorySavedSearches: typeof previewClearCategorySavedSearches;
};

declare global {
  var __feedsPageTestMocks: FeedsPageMocks | undefined;
}

const repoRoot = process.cwd();
let tempDir = '';
let svelteClient: typeof import('svelte');
let FeedsPageComponent: Parameters<typeof import('svelte').mount>[0];
let FeedIconComponent: Parameters<typeof import('svelte').mount>[0];
let resetActiveElement: () => void = () => {};

function makeFeedsFixture() {
  const now = Date.now();
  return [
    {
      id: 'feed-healthy',
      url: 'https://healthy.example.com/rss.xml',
      title: 'Healthy Engineering Weekly',
      category: 'Distributed Systems & Infrastructure Architecture',
      icon_url: null,
      enabled: 1,
      error_count: 0,
      last_fetch_status: 'success',
      last_fetch_at: now - 5 * 60_000,
      last_error: null,
      health_status: 'healthy',
      health_stale: false,
      unread_count: 12,
      saved_count: 4,
      visible_count: 28,
    },
    {
      id: 'feed-never-synced',
      url: 'https://neversynced.example.com/atom.xml',
      title: 'Pending First Sync Feed',
      category: null,
      icon_url: null,
      enabled: 1,
      error_count: 0,
      last_fetch_status: null,
      last_fetch_at: null,
      last_error: null,
      health_status: 'never',
      health_stale: false,
      unread_count: 0,
      saved_count: 0,
      visible_count: 0,
    },
    {
      id: 'feed-errored',
      url: 'https://broken.example.com/feed.xml',
      title: 'Broken Upstream Feed',
      category: 'Operations',
      icon_url: null,
      enabled: 1,
      error_count: 3,
      last_fetch_status: 'error',
      last_fetch_at: now - 45 * 60_000,
      last_error:
        'Upstream HTTP 503 Service Unavailable while fetching XML feed payload from origin server',
      health_status: 'error',
      health_stale: false,
      unread_count: 2,
      saved_count: 1,
      visible_count: 9,
    },
  ];
}

describe('/feeds +page.svelte category button target sizing and spacing', () => {
  it('renders Edit category with .btn and 24x24px minimum target utilities across healthy, Never synced, and last_error cards', () => {
    const feeds = makeFeedsFixture();
    const { body } = render(FeedsPage, {
      props: {
        data: {
          feeds,
        },
      },
      context: new Map([['openAddFeed', () => undefined]]),
    });

    const { document } = parseHTML(
      `<!doctype html><html><body>${body}</body></html>`,
    );

    expect(document.body.textContent).toContain('Healthy');
    expect(document.body.textContent).toContain('Never synced');
    expect(document.body.textContent).toContain(
      'Upstream HTTP 503 Service Unavailable',
    );

    const editButtons = Array.from(document.querySelectorAll('button')).filter(
      (btn) => btn.textContent?.trim() === 'Edit category',
    );
    expect(editButtons).toHaveLength(3);

    for (const button of editButtons) {
      expect(button.getAttribute('type')).toBe('button');
      const classes = new Set(
        (button.getAttribute('class') ?? '').split(/\s+/).filter(Boolean),
      );
      for (const expectedClass of [
        'btn',
        'preset-tonal',
        'inline-flex',
        'min-h-6',
        'min-w-6',
        'shrink-0',
        'items-center',
        'justify-center',
        'px-2.5',
        'py-1',
        'text-xs',
      ]) {
        expect(classes.has(expectedClass)).toBe(true);
      }
      expect(classes.has('hover:underline')).toBe(false);

      const row = button.parentElement;
      expect(row).not.toBeNull();
      const rowClasses = new Set(
        (row?.getAttribute('class') ?? '').split(/\s+/).filter(Boolean),
      );
      expect(rowClasses.has('flex')).toBe(true);
      expect(rowClasses.has('items-center')).toBe(true);
      expect(rowClasses.has('justify-between')).toBe(true);
      expect(rowClasses.has('gap-2')).toBe(true);

      const labelSpan = row?.querySelector('span');
      expect(labelSpan).not.toBeNull();
      const labelClasses = new Set(
        (labelSpan?.getAttribute('class') ?? '').split(/\s+/).filter(Boolean),
      );
      expect(labelClasses.has('min-w-0')).toBe(true);
      expect(labelClasses.has('truncate')).toBe(true);

      const wrapper = row?.parentElement;
      expect(wrapper).not.toBeNull();
      const wrapperClasses = new Set(
        (wrapper?.getAttribute('class') ?? '').split(/\s+/).filter(Boolean),
      );
      expect(wrapperClasses.has('my-3')).toBe(true);
      expect(wrapperClasses.has('mt-3')).toBe(false);

      const card = wrapper?.parentElement;
      expect(card).not.toBeNull();
      const cardClasses = new Set(
        (card?.getAttribute('class') ?? '').split(/\s+/).filter(Boolean),
      );
      expect(cardClasses.has('min-w-0')).toBe(true);

      const statsLink = wrapper?.nextElementSibling;
      expect(statsLink?.tagName.toLowerCase()).toBe('a');
      expect(statsLink?.getAttribute('href')).toMatch(/^\/feeds\/feed-/);
      const statsClasses = new Set(
        (statsLink?.getAttribute('class') ?? '').split(/\s+/).filter(Boolean),
      );
      expect(statsClasses.has('mt-auto')).toBe(true);
    }
  });

  it('keeps min-h-6 and min-w-6 on inline category Save and Cancel buttons', () => {
    const template = fs.readFileSync(
      path.join(repoRoot, 'src/routes/feeds/+page.svelte'),
      'utf8',
    );
    const saveMatch = template.match(
      /<button\s+type="submit"\s+class="([^"]+)"\s+aria-disabled=\{savingCategory\}[\s\S]*?>\s*Save\s*<\/button>/,
    );
    const cancelMatch = template.match(
      /<button\s+type="button"\s+class="([^"]+)"\s+aria-disabled=\{savingCategory\}[\s\S]*?cancelCategoryEdit\(\)[\s\S]*?>\s*Cancel\s*<\/button>/,
    );

    expect(saveMatch).not.toBeNull();
    expect(cancelMatch).not.toBeNull();

    const saveClasses = new Set(saveMatch![1].split(/\s+/).filter(Boolean));
    expect(saveClasses.has('btn')).toBe(true);
    expect(saveClasses.has('min-h-6')).toBe(true);
    expect(saveClasses.has('min-w-6')).toBe(true);

    const cancelClasses = new Set(cancelMatch![1].split(/\s+/).filter(Boolean));
    expect(cancelClasses.has('btn')).toBe(true);
    expect(cancelClasses.has('min-h-6')).toBe(true);
    expect(cancelClasses.has('min-w-6')).toBe(true);
  });
});

function createDomEnvironment() {
  const dom = parseHTML(
    '<!doctype html><html><head></head><body><div id="app"></div></body></html>',
  );
  let activeEl: Element | null = dom.document.body;

  resetActiveElement = () => {
    activeEl = dom.document.body;
  };

  // Svelte 5 caches firstChild/nextSibling getters from Node.prototype, while
  // linkedom defines them on ParentNode/ChildNode subclasses.
  const nodeProto = dom.Node.prototype;
  for (const prop of ['firstChild', 'nextSibling'] as const) {
    const getterCache = new Map<object, (() => Node | null) | null>();
    const resolveSubclassGetter = (
      proto: object | null,
    ): (() => Node | null) | null => {
      let current = proto;
      while (current && current !== nodeProto) {
        const desc = Object.getOwnPropertyDescriptor(current, prop);
        if (desc?.get) return desc.get;
        current = Object.getPrototypeOf(current);
      }
      return null;
    };

    Object.defineProperty(nodeProto, prop, {
      get(this: Node) {
        const proto = Object.getPrototypeOf(this) as object | null;
        if (!proto) return null;
        let getter = getterCache.get(proto);
        if (getter === undefined) {
          getter = resolveSubclassGetter(proto);
          getterCache.set(proto, getter);
        }
        return getter ? getter.call(this) : null;
      },
      configurable: true,
    });
  }

  Object.defineProperty(dom.document, 'activeElement', {
    get() {
      return activeEl;
    },
    configurable: true,
  });

  const setActiveElement = (el: Element | null) => {
    activeEl = el;
  };

  dom.HTMLElement.prototype.focus = function (this: HTMLElement) {
    const isDisabled =
      (this as unknown as { disabled?: boolean }).disabled === true ||
      this.hasAttribute('disabled');
    if (isDisabled || !this.isConnected) return;
    setActiveElement(this);
  };

  dom.HTMLElement.prototype.blur = function (this: HTMLElement) {
    if (activeEl === this) {
      setActiveElement(dom.document.body);
    }
  };

  dom.HTMLElement.prototype.click = function (this: HTMLElement) {
    const isDisabled =
      (this as unknown as { disabled?: boolean }).disabled === true ||
      this.hasAttribute('disabled');
    if (isDisabled || !this.isConnected) return;

    const clickEvent = new dom.Event('click', {
      bubbles: true,
      cancelable: true,
    }) as MouseEvent;
    Object.assign(clickEvent, { button: 0 });
    this.dispatchEvent(clickEvent);

    if (
      !clickEvent.defaultPrevented &&
      this.tagName.toUpperCase() === 'BUTTON' &&
      (this.getAttribute('type') ?? 'submit').toLowerCase() === 'submit'
    ) {
      const form = this.closest('form');
      if (form) {
        const submitEvent = new dom.Event('submit', {
          bubbles: true,
          cancelable: true,
        });
        Object.assign(submitEvent, { submitter: this });
        form.dispatchEvent(submitEvent);
      }
    }
  };

  // linkedom invokes bubbling listeners with `this` set to event.target rather
  // than the registered EventTarget, whereas Svelte 5's delegated listener
  // reads `this` as the delegation root.
  const eventTargetProto = Object.getPrototypeOf(dom.Node.prototype) as {
    addEventListener: typeof EventTarget.prototype.addEventListener;
    removeEventListener: typeof EventTarget.prototype.removeEventListener;
  };
  const origAdd = eventTargetProto.addEventListener;
  const origRemove = eventTargetProto.removeEventListener;
  const boundListeners = new WeakMap<
    object,
    Map<string, WeakMap<EventListener, EventListener>>
  >();

  eventTargetProto.addEventListener = function (
    this: EventTarget,
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions,
  ) {
    if (typeof listener !== 'function') {
      return origAdd.call(this, type, listener, options);
    }
    let byType = boundListeners.get(this);
    if (!byType) {
      byType = new Map();
      boundListeners.set(this, byType);
    }
    let byFn = byType.get(type);
    if (!byFn) {
      byFn = new WeakMap();
      byType.set(type, byFn);
    }
    let bound = byFn.get(listener);
    if (!bound) {
      bound = listener.bind(this);
      byFn.set(listener, bound);
    }
    return origAdd.call(this, type, bound, options);
  };

  eventTargetProto.removeEventListener = function (
    this: EventTarget,
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | EventListenerOptions,
  ) {
    if (typeof listener !== 'function') {
      return origRemove.call(this, type, listener, options);
    }
    const bound =
      boundListeners.get(this)?.get(type)?.get(listener) ?? listener;
    return origRemove.call(this, type, bound, options);
  };

  if (
    typeof (dom.Element.prototype as unknown as { animate?: unknown })
      .animate !== 'function'
  ) {
    (dom.Element.prototype as unknown as { animate: unknown }).animate = () => {
      const anim = {
        onfinish: null as null | (() => void),
        cancel() {},
        finish() {
          anim.onfinish?.();
        },
      };
      queueMicrotask(() => anim.onfinish?.());
      return anim;
    };
  }

  return dom;
}

function stubDomGlobals(dom: ReturnType<typeof parseHTML>) {
  class StubMediaElement {}
  const globalsToStub: Record<string, unknown> = {
    window: dom.window,
    document: dom.document,
    navigator: dom.window.navigator ?? { userAgent: 'node' },
    HTMLElement: dom.HTMLElement,
    HTMLButtonElement: dom.HTMLButtonElement ?? dom.HTMLElement,
    HTMLHeadingElement: dom.HTMLHeadingElement ?? dom.HTMLElement,
    HTMLInputElement: dom.HTMLInputElement ?? dom.HTMLElement,
    HTMLMediaElement:
      (dom as unknown as { HTMLMediaElement?: unknown }).HTMLMediaElement ??
      StubMediaElement,
    Element: dom.Element,
    Node: dom.Node,
    Text: dom.Text,
    Comment: dom.Comment,
    DocumentFragment: dom.DocumentFragment,
    Event: dom.Event,
    CustomEvent: dom.CustomEvent,
    KeyboardEvent: dom.KeyboardEvent ?? dom.Event,
    MouseEvent: dom.MouseEvent ?? dom.Event,
    MutationObserver: dom.MutationObserver,
    requestAnimationFrame: (cb: FrameRequestCallback) =>
      setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) =>
      clearTimeout(id),
  };

  for (const [key, value] of Object.entries(globalsToStub)) {
    vi.stubGlobal(key, value);
  }
}

function sampleFeeds(
  overrides: Array<Partial<TestFeed> & Pick<TestFeed, 'id' | 'url'>> = [],
): TestFeed[] {
  const defaults: TestFeed[] = [
    {
      id: 'feed-1',
      url: 'https://alpha.example.com/rss.xml',
      title: 'Alpha News',
      category: 'Tech',
      enabled: 1,
      error_count: 0,
      health_status: 'healthy',
      unread_count: 4,
      saved_count: 0,
      visible_count: 10,
    },
    {
      id: 'feed-2',
      url: 'https://beta.example.com/feed.xml',
      title: 'Beta Dispatch',
      category: 'Tech',
      enabled: 1,
      error_count: 0,
      health_status: 'healthy',
      unread_count: 2,
      saved_count: 3,
      visible_count: 8,
    },
  ];

  if (overrides.length === 0) return defaults;
  return overrides.map((item, idx) => ({
    id: item.id,
    url: item.url,
    title: item.title ?? `Feed ${idx + 1}`,
    category: item.category === undefined ? 'Tech' : item.category,
    icon_url: item.icon_url ?? null,
    enabled: item.enabled ?? 1,
    error_count: item.error_count ?? 0,
    last_fetch_status: item.last_fetch_status ?? null,
    last_fetch_at: item.last_fetch_at ?? null,
    last_error: item.last_error ?? null,
    poll_suspended_reason: item.poll_suspended_reason ?? null,
    last_http_status: item.last_http_status ?? null,
    redirected_from_url: item.redirected_from_url ?? null,
    crawl_failure_count: item.crawl_failure_count ?? 0,
    last_crawl_error: item.last_crawl_error ?? null,
    health_status: item.health_status ?? 'healthy',
    unread_count: item.unread_count ?? 1,
    saved_count: item.saved_count ?? 0,
    visible_count: item.visible_count ?? 5,
    ...(item.total_items !== undefined
      ? { total_items: item.total_items }
      : {}),
    ...(item.last_published_at !== undefined
      ? { last_published_at: item.last_published_at }
      : {}),
    ...(item.last_activity_at !== undefined
      ? { last_activity_at: item.last_activity_at }
      : {}),
    ...(item.last_activity_undated !== undefined
      ? { last_activity_undated: item.last_activity_undated }
      : {}),
    ...(item.posts_30d !== undefined ? { posts_30d: item.posts_30d } : {}),
    ...(item.posts_per_week !== undefined
      ? { posts_per_week: item.posts_per_week }
      : {}),
    ...(item.read_count_30d !== undefined
      ? { read_count_30d: item.read_count_30d }
      : {}),
    ...(item.hidden_count_30d !== undefined
      ? { hidden_count_30d: item.hidden_count_30d }
      : {}),
    ...(item.hidden_rate_30d !== undefined
      ? { hidden_rate_30d: item.hidden_rate_30d }
      : {}),
    ...(item.is_dormant !== undefined ? { is_dormant: item.is_dormant } : {}),
    ...(item.effective_poll_interval_mins !== undefined
      ? { effective_poll_interval_mins: item.effective_poll_interval_mins }
      : {}),
    ...(item.quiet_backoff_multiplier !== undefined
      ? { quiet_backoff_multiplier: item.quiet_backoff_multiplier }
      : {}),
  }));
}

function findButtonByText(root: ParentNode, label: string): HTMLButtonElement {
  const buttons = Array.from(root.querySelectorAll('button'));
  const match = buttons.find(
    (btn) => btn.textContent?.replace(/\s+/g, ' ').trim() === label,
  );
  if (!match) {
    throw new Error(`Button with text "${label}" not found`);
  }
  return match as HTMLButtonElement;
}

function toggleCheckbox(input: HTMLInputElement, checked: boolean) {
  input.checked = checked;
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

function setInputValue(input: HTMLInputElement, value: string) {
  input.value = value;
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function dispatchEnterSubmit(input: HTMLElement) {
  const keydownEvent = new Event('keydown', {
    bubbles: true,
    cancelable: true,
  }) as KeyboardEvent;
  Object.assign(keydownEvent, {
    key: 'Enter',
    shiftKey: false,
    ctrlKey: false,
    altKey: false,
    metaKey: false,
    isComposing: false,
    repeat: false,
  });
  input.dispatchEvent(keydownEvent);
  if (!keydownEvent.defaultPrevented) {
    const form = input.closest('form');
    if (form) {
      const submitEvent = new Event('submit', {
        bubbles: true,
        cancelable: true,
      });
      Object.assign(submitEvent, {
        submitter: form.querySelector('button[type="submit"]'),
      });
      form.dispatchEvent(submitEvent);
    }
  }
  return keydownEvent;
}

function dispatchEscape(
  target: EventTarget = document.activeElement ?? document.body,
  extra: Partial<{
    ctrlKey: boolean;
    altKey: boolean;
    metaKey: boolean;
    shiftKey: boolean;
  }> = {},
) {
  const event = new Event('keydown', {
    bubbles: true,
    cancelable: true,
  }) as KeyboardEvent;
  Object.assign(event, {
    key: 'Escape',
    shiftKey: extra.shiftKey ?? false,
    ctrlKey: extra.ctrlKey ?? false,
    altKey: extra.altKey ?? false,
    metaKey: extra.metaKey ?? false,
    isComposing: false,
    repeat: false,
  });
  target.dispatchEvent(event);
  return event;
}

describe('feeds page batch delete alertdialog accessibility', () => {
  let dom: ReturnType<typeof parseHTML>;
  let mountedInstance: Record<string, unknown> | null = null;
  let mocks: FeedsPageMocks;

  beforeAll(async () => {
    dom = createDomEnvironment();
    stubDomGlobals(dom);

    const svelteClientUrl = pathToFileURL(
      path.join(repoRoot, 'node_modules/svelte/src/index-client.js'),
    ).href;
    const svelteInternalClientUrl = pathToFileURL(
      path.join(repoRoot, 'node_modules/svelte/src/internal/client/index.js'),
    ).href;
    const svelteInitOpsUrl = pathToFileURL(
      path.join(
        repoRoot,
        'node_modules/svelte/src/internal/init-operations.js',
      ),
    ).href;
    const svelteDiscloseUrl = pathToFileURL(
      path.join(
        repoRoot,
        'node_modules/svelte/src/internal/disclose-version.js',
      ),
    ).href;
    const svelteReactivityUrl = pathToFileURL(
      path.join(repoRoot, 'node_modules/svelte/src/reactivity/index-client.js'),
    ).href;
    const categoryModuleUrl = pathToFileURL(
      path.join(repoRoot, 'src/lib/category.ts'),
    ).href;
    const redirectBannerModuleUrl = pathToFileURL(
      path.join(repoRoot, 'src/lib/redirect-banner.ts'),
    ).href;
    const focusModuleUrl = pathToFileURL(
      path.join(repoRoot, 'src/lib/utils/focus.ts'),
    ).href;
    const sessionAuthModuleUrl = pathToFileURL(
      path.join(repoRoot, 'src/lib/client/session-auth.ts'),
    ).href;
    const redirectModuleUrl = pathToFileURL(
      path.join(repoRoot, 'src/lib/redirect.ts'),
    ).href;

    svelteClient = (await import(svelteClientUrl)) as typeof import('svelte');

    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'feeds-page-test-'));
    const stubsPath = path.join(tempDir, 'stubs.mjs');
    fs.writeFileSync(
      stubsPath,
      [
        'export const fade = () => ({ duration: 0 });',
        'export const fly = () => ({ duration: 0 });',
        'export const page = { data: { userId: "admin" } };',
        'export const refreshAll = (...args) => globalThis.__feedsPageTestMocks.refreshAll(...args);',
        'export const fetchWithCsrf = (...args) => globalThis.__feedsPageTestMocks.fetchWithCsrf(...args);',
        'export const importOpmlWithToasts = (...args) => globalThis.__feedsPageTestMocks.importOpmlWithToasts(...args);',
        'export const importOpmlUrlWithToasts = (...args) => globalThis.__feedsPageTestMocks.importOpmlUrlWithToasts(...args);',
        'export const buildOpmlExportHref = (...args) => globalThis.__feedsPageTestMocks.buildOpmlExportHref(...args);',
        'export const cancelFeedSync = (...args) => globalThis.__feedsPageTestMocks.cancelFeedSync(...args);',
        'export const retryFailedCrawls = (...args) => globalThis.__feedsPageTestMocks.retryFailedCrawls(...args);',
        'export const getCachedArticles = (...args) => globalThis.__feedsPageTestMocks.getCachedArticles(...args);',
        'export const getCachedLayoutFeedSummary = (...args) => globalThis.__feedsPageTestMocks.getCachedLayoutFeedSummary(...args);',
        'export const hasSyntheticOfflineFallback = (...args) => globalThis.__feedsPageTestMocks.hasSyntheticOfflineFallback(...args);',
        'export const syncOfflineFeedAction = (...args) => globalThis.__feedsPageTestMocks.syncOfflineFeedAction(...args);',
        'export const addToast = (...args) => globalThis.__feedsPageTestMocks.addToast(...args);',
        'export const hasShortcutModifiers = (...args) => globalThis.__feedsPageTestMocks.hasShortcutModifiers(...args);',
        'export const isEditableTarget = (...args) => globalThis.__feedsPageTestMocks.isEditableTarget(...args);',
        'export const isModalTargetOrOpen = (...args) => globalThis.__feedsPageTestMocks.isModalTargetOrOpen(...args);',
        'export const isBrokenThumbnailElement = (...args) => globalThis.__feedsPageTestMocks.isBrokenThumbnailElement(...args);',
        'export const formatSavedBookmarkDeleteWarning = (...args) => globalThis.__feedsPageTestMocks.formatSavedBookmarkDeleteWarning(...args);',
        'export const isErroredFeed = (...args) => globalThis.__feedsPageTestMocks.isErroredFeed(...args);',
        'export const resolveFeedDisplayStatus = (...args) => globalThis.__feedsPageTestMocks.resolveFeedDisplayStatus(...args);',
        `export const SHELL_FEED_STATE_CONTEXT_KEY = ${JSON.stringify(SHELL_FEED_STATE_CONTEXT_KEY)};`,
        'export const removeSidebarCategory = (...args) => globalThis.__feedsPageTestMocks.removeSidebarCategory(...args);',
        'export const renameSidebarCategory = (...args) => globalThis.__feedsPageTestMocks.renameSidebarCategory(...args);',
        'export const applyFeedStateMutationToFeeds = (...args) => globalThis.__feedsPageTestMocks.applyFeedStateMutationToFeeds(...args);',
        'export const completeFeedStateMutation = (...args) => globalThis.__feedsPageTestMocks.completeFeedStateMutation(...args);',
        'export const emitFeedStateMutation = (...args) => globalThis.__feedsPageTestMocks.emitFeedStateMutation(...args);',
        'export const previewClearCategorySavedSearches = (...args) => globalThis.__feedsPageTestMocks.previewClearCategorySavedSearches(...args);',
      ].join('\n'),
      'utf8',
    );
    const stubsUrl = pathToFileURL(stubsPath).href;

    const compileSvelteToMjs = async (
      relPath: string,
      outFile: string,
      extraRewrites: Record<string, string> = {},
    ) => {
      const fullPath = path.join(repoRoot, relPath);
      const rawSource = fs.readFileSync(fullPath, 'utf8');
      const preprocessed = await preprocess(rawSource, vitePreprocess(), {
        filename: fullPath,
      });
      const compiled = compile(preprocessed.code, {
        filename: fullPath,
        generate: 'client',
      });

      let rewrittenCode = compiled.js.code
        .replace(
          /from\s+['"]svelte\/internal\/init-operations['"]/g,
          `from ${JSON.stringify(svelteInitOpsUrl)}`,
        )
        .replace(
          /import\s+['"]svelte\/internal\/init-operations['"]/g,
          `import ${JSON.stringify(svelteInitOpsUrl)}`,
        )
        .replace(
          /import\s+['"]svelte\/internal\/disclose-version['"]/g,
          `import ${JSON.stringify(svelteDiscloseUrl)}`,
        )
        .replace(
          /from\s+['"]svelte\/internal\/client['"]/g,
          `from ${JSON.stringify(svelteInternalClientUrl)}`,
        )
        .replace(
          /from\s+['"]svelte['"]/g,
          `from ${JSON.stringify(svelteClientUrl)}`,
        )
        .replace(
          /from\s+['"]svelte\/reactivity['"]/g,
          `from ${JSON.stringify(svelteReactivityUrl)}`,
        )
        .replace(
          /from\s+['"]svelte\/transition['"]/g,
          `from ${JSON.stringify(stubsUrl)}`,
        )
        .replace(
          /from\s+['"]\$app\/navigation['"]/g,
          `from ${JSON.stringify(stubsUrl)}`,
        )
        .replace(
          /from\s+['"]#lib\/category\.ts['"]/g,
          `from ${JSON.stringify(categoryModuleUrl)}`,
        )
        .replace(
          /from\s+['"]#lib\/redirect-banner\.ts['"]/g,
          `from ${JSON.stringify(redirectBannerModuleUrl)}`,
        )
        .replace(
          /from\s+['"]#lib\/client\/csrf\.ts['"]/g,
          `from ${JSON.stringify(stubsUrl)}`,
        )
        .replace(
          /from\s+['"]#lib\/client\/session-auth\.ts['"]/g,
          `from ${JSON.stringify(sessionAuthModuleUrl)}`,
        )
        .replace(
          /from\s+['"]#lib\/redirect\.ts['"]/g,
          `from ${JSON.stringify(redirectModuleUrl)}`,
        )
        .replace(
          /from\s+['"]#lib\/client\/article-card\.ts['"]/g,
          `from ${JSON.stringify(stubsUrl)}`,
        )
        .replace(
          /from\s+['"]#lib\/feeds\.ts['"]/g,
          `from ${JSON.stringify(stubsUrl)}`,
        )
        .replace(
          /from\s+['"]#lib\/offline\/index\.ts['"]/g,
          `from ${JSON.stringify(stubsUrl)}`,
        )
        .replace(
          /from\s+['"]#lib\/stores\/toast\.svelte\.ts['"]/g,
          `from ${JSON.stringify(stubsUrl)}`,
        )
        .replace(
          /from\s+['"]#lib\/utils\/focus\.ts['"]/g,
          `from ${JSON.stringify(focusModuleUrl)}`,
        )
        .replace(
          /from\s+['"]#lib\/utils\/keyboard-shortcuts\.ts['"]/g,
          `from ${JSON.stringify(stubsUrl)}`,
        )
        .replace(
          /from\s+['"]#lib\/utils\/sidebar-state\.ts['"]/g,
          `from ${JSON.stringify(stubsUrl)}`,
        );

      for (const [specifier, targetUrl] of Object.entries(extraRewrites)) {
        const escaped = specifier.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        rewrittenCode = rewrittenCode.replace(
          new RegExp(`from\\s+['"]${escaped}['"]`, 'g'),
          `from ${JSON.stringify(targetUrl)}`,
        );
      }

      const compiledPath = path.join(tempDir, outFile);
      fs.writeFileSync(compiledPath, rewrittenCode, 'utf8');
      return pathToFileURL(compiledPath).href;
    };

    const compileTsToMjs = async (relPath: string, outFile: string) => {
      const fullPath = path.join(repoRoot, relPath);
      const rawSource = fs.readFileSync(fullPath, 'utf8');
      const transformed = await esbuildTransform(rawSource, {
        loader: 'ts',
        format: 'esm',
        sourcefile: fullPath,
      });
      const rewrittenCode = transformed.code
        .replace(
          /from\s+['"]svelte['"]/g,
          `from ${JSON.stringify(svelteClientUrl)}`,
        )
        .replace(
          /from\s+['"]\$app\/navigation['"]/g,
          `from ${JSON.stringify(stubsUrl)}`,
        )
        .replace(
          /from\s+['"]#lib\/feeds\.ts['"]/g,
          `from ${JSON.stringify(stubsUrl)}`,
        )
        .replace(
          /from\s+['"]#lib\/utils\/focus\.ts['"]/g,
          `from ${JSON.stringify(focusModuleUrl)}`,
        );
      const compiledPath = path.join(tempDir, outFile);
      fs.writeFileSync(compiledPath, rewrittenCode, 'utf8');
      return pathToFileURL(compiledPath).href;
    };

    const opmlImportModuleUrl = await compileTsToMjs(
      'src/lib/client/opml-import.ts',
      'opml-import.mjs',
    );
    const feedConfirmDialogUrl = await compileSvelteToMjs(
      'src/lib/components/FeedConfirmDialog.svelte',
      'FeedConfirmDialog.mjs',
    );
    const feedIconUrl = await compileSvelteToMjs(
      'src/lib/components/FeedIcon.svelte',
      'FeedIcon.mjs',
    );
    const opmlImportSummaryUrl = await compileSvelteToMjs(
      'src/lib/components/OpmlImportSummary.svelte',
      'OpmlImportSummary.mjs',
    );
    const streamHeaderUrl = await compileSvelteToMjs(
      'src/lib/components/StreamHeader.svelte',
      'StreamHeader.mjs',
    );
    const feedsPageUrl = await compileSvelteToMjs(
      'src/routes/feeds/+page.svelte',
      'FeedsPage.mjs',
      {
        '#lib/client/opml-import.ts': opmlImportModuleUrl,
        '#lib/components/FeedConfirmDialog.svelte': feedConfirmDialogUrl,
        '#lib/components/FeedIcon.svelte': feedIconUrl,
        '#lib/components/OpmlImportSummary.svelte': opmlImportSummaryUrl,
        '#lib/components/StreamHeader.svelte': streamHeaderUrl,
      },
    );

    const iconMod = (await import(feedIconUrl)) as {
      default: Parameters<typeof import('svelte').mount>[0];
    };
    FeedIconComponent = iconMod.default;

    const mod = (await import(feedsPageUrl)) as {
      default: Parameters<typeof import('svelte').mount>[0];
    };
    FeedsPageComponent = mod.default;
  });

  afterAll(() => {
    if (tempDir) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
    globalThis.__feedsPageTestMocks = undefined;
    vi.unstubAllGlobals();
  });

  beforeEach(() => {
    stubDomGlobals(dom);
    dom.document.head.innerHTML = '';
    dom.document.body.innerHTML = '<div id="app"></div>';
    resetActiveElement();
    mocks = {
      refreshAll: vi.fn().mockResolvedValue(undefined),
      fetchWithCsrf: vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ updated: 1 }),
      }),
      importOpmlWithToasts: vi.fn(),
      importOpmlUrlWithToasts: vi.fn().mockResolvedValue(undefined),
      buildOpmlExportHref,
      cancelFeedSync: vi.fn(),
      retryFailedCrawls: vi.fn().mockResolvedValue(true),
      getCachedArticles: vi.fn().mockResolvedValue([]),
      getCachedLayoutFeedSummary: vi.fn().mockResolvedValue(null),
      hasSyntheticOfflineFallback,
      syncOfflineFeedAction: vi.fn().mockResolvedValue(undefined),
      addToast: vi.fn(),
      openAddFeed: vi.fn(),
      hasShortcutModifiers,
      isEditableTarget,
      isModalTargetOrOpen,
      isBrokenThumbnailElement,
      formatSavedBookmarkDeleteWarning,
      isErroredFeed,
      resolveFeedDisplayStatus,
      removeSidebarCategory,
      renameSidebarCategory,
      applyFeedStateMutationToFeeds,
      completeFeedStateMutation,
      emitFeedStateMutation,
      previewClearCategorySavedSearches,
    };
    globalThis.__feedsPageTestMocks = mocks;
  });

  afterEach(async () => {
    if (mountedInstance) {
      await svelteClient.unmount(mountedInstance);
      mountedInstance = null;
    }
    vi.unstubAllGlobals();
  });

  function mountFeedsPage(feeds: TestFeed[] = sampleFeeds()) {
    const target = document.getElementById('app') as HTMLElement;
    mountedInstance = svelteClient.mount(FeedsPageComponent, {
      target,
      props: { data: { feeds } },
      context: new Map([['openAddFeed', mocks.openAddFeed]]),
    });
    svelteClient.flushSync();
    return target;
  }

  async function flushUi() {
    svelteClient.flushSync();
    for (let i = 0; i < 6; i++) {
      await svelteClient.tick();
      await Promise.resolve();
    }
    svelteClient.flushSync();
  }

  it('focuses Cancel on open and wires aria-labelledby and aria-describedby without bookmark warning when saved_count is 0', async () => {
    const target = mountFeedsPage();

    const alphaCheckbox = target.querySelector(
      'input[aria-label="Select Alpha News"]',
    ) as HTMLInputElement;
    toggleCheckbox(alphaCheckbox, true);
    await flushUi();

    const deleteButton = findButtonByText(target, 'Delete');
    deleteButton.focus();
    expect(document.activeElement).toBe(deleteButton);

    deleteButton.click();
    await flushUi();

    const alertdialog = target.querySelector(
      '[role="alertdialog"]',
    ) as HTMLElement | null;
    expect(alertdialog).not.toBeNull();
    expect(alertdialog?.hasAttribute('aria-label')).toBe(false);

    const labelledBy = alertdialog?.getAttribute('aria-labelledby') ?? '';
    expect(labelledBy).toBe('confirm-batch-delete-heading');
    const headingEl = document.getElementById(labelledBy);
    expect(headingEl?.tagName.toUpperCase()).toBe('H2');
    expect(headingEl?.textContent?.trim()).toBe('Confirm feed deletion');

    const describedByIds = (alertdialog?.getAttribute('aria-describedby') ?? '')
      .split(/\s+/)
      .filter(Boolean);
    expect(describedByIds).toEqual(['confirm-batch-delete-description']);
    expect(describedByIds).not.toContain(labelledBy);

    const descriptionEl = document.getElementById(describedByIds[0]);
    expect(descriptionEl?.textContent?.replace(/\s+/g, ' ').trim()).toContain(
      'Delete 1 selected feed? All of their articles will be removed.',
    );
    expect(document.getElementById('confirm-batch-delete-warning')).toBeNull();

    const cancelButton = findButtonByText(alertdialog!, 'Cancel');
    expect(document.activeElement).toBe(cancelButton);
  });

  it('includes the saved-bookmark warning ID in aria-describedby when selectedSavedCount > 0', async () => {
    const target = mountFeedsPage();

    const selectShownButton = findButtonByText(target, 'Select shown');
    selectShownButton.click();
    await flushUi();

    const deleteButton = findButtonByText(target, 'Delete');
    deleteButton.click();
    await flushUi();

    const alertdialog = target.querySelector(
      '[role="alertdialog"]',
    ) as HTMLElement;
    const describedByIds = (alertdialog.getAttribute('aria-describedby') ?? '')
      .split(/\s+/)
      .filter(Boolean);

    expect(describedByIds).toEqual([
      'confirm-batch-delete-description',
      'confirm-batch-delete-warning',
    ]);

    for (const id of describedByIds) {
      const node = document.getElementById(id);
      expect(node).not.toBeNull();
      expect(node?.textContent?.trim().length).toBeGreaterThan(0);
    }

    expect(
      document
        .getElementById('confirm-batch-delete-warning')
        ?.textContent?.replace(/\s+/g, ' ')
        .trim(),
    ).toContain(
      'Warning: This will permanently delete 3 saved bookmarks stored in these feeds.',
    );
  });

  it('restores focus to Delete when clicking Cancel or pressing Escape', async () => {
    const target = mountFeedsPage();

    const alphaCheckbox = target.querySelector(
      'input[aria-label="Select Alpha News"]',
    ) as HTMLInputElement;
    toggleCheckbox(alphaCheckbox, true);
    await flushUi();

    const deleteButton = findButtonByText(target, 'Delete');
    deleteButton.click();
    await flushUi();

    const cancelButton = findButtonByText(target, 'Cancel');
    expect(document.activeElement).toBe(cancelButton);

    // Dismiss via Cancel button
    cancelButton.click();
    await flushUi();

    expect(target.querySelector('[role="alertdialog"]')).toBeNull();
    expect(document.activeElement).toBe(deleteButton);

    // Reopen and dismiss via Escape key
    deleteButton.click();
    await flushUi();
    expect(target.querySelector('[role="alertdialog"]')).not.toBeNull();

    const escapeEvent = dispatchEscape();
    await flushUi();

    expect(escapeEvent.defaultPrevented).toBe(true);
    expect(target.querySelector('[role="alertdialog"]')).toBeNull();
    expect(document.activeElement).toBe(deleteButton);
  });

  it('ignores Escape when an aria-modal or open dialog overlay is active or while batchPending is true', async () => {
    const target = mountFeedsPage();

    const alphaCheckbox = target.querySelector(
      'input[aria-label="Select Alpha News"]',
    ) as HTMLInputElement;
    toggleCheckbox(alphaCheckbox, true);
    await flushUi();

    const deleteButton = findButtonByText(target, 'Delete');
    deleteButton.click();
    await flushUi();

    // 1. Active aria-modal="true" overlay (e.g., Add Feed or KeyboardShortcuts)
    const modalOverlay = document.createElement('div');
    modalOverlay.setAttribute('role', 'dialog');
    modalOverlay.setAttribute('aria-modal', 'true');
    document.body.appendChild(modalOverlay);

    const modalEscape = dispatchEscape(modalOverlay);
    await flushUi();
    expect(modalEscape.defaultPrevented).toBe(false);
    expect(target.querySelector('[role="alertdialog"]')).not.toBeNull();
    modalOverlay.remove();

    // 2. Open native <dialog open> overlay (e.g., Offline article reader)
    const nativeDialog = document.createElement('dialog');
    nativeDialog.setAttribute('open', '');
    document.body.appendChild(nativeDialog);

    const dialogEscape = dispatchEscape(document.body);
    await flushUi();
    expect(dialogEscape.defaultPrevented).toBe(false);
    expect(target.querySelector('[role="alertdialog"]')).not.toBeNull();
    nativeDialog.remove();

    // 3. While batchPending is true (e.g., an in-flight batch mutation)
    let resolveFetch!: (value: unknown) => void;
    mocks.fetchWithCsrf.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveFetch = resolve;
        }),
    );

    const pauseButton = findButtonByText(target, 'Pause');
    pauseButton.click();
    await flushUi();

    // Even if Escape is pressed while batchPending is true, nothing throws or steals focus
    const pendingEscape = dispatchEscape(document.body);
    expect(pendingEscape.defaultPrevented).toBe(false);

    resolveFetch({ ok: true, json: async () => ({ updated: 1 }) });
    await flushUi();
  });

  it('moves focus to the Feeds heading when Confirm delete clears selectedIds and unmounts the bulk toolbar', async () => {
    const target = mountFeedsPage();

    const alphaCheckbox = target.querySelector(
      'input[aria-label="Select Alpha News"]',
    ) as HTMLInputElement;
    toggleCheckbox(alphaCheckbox, true);
    await flushUi();

    const deleteButton = findButtonByText(target, 'Delete');
    deleteButton.click();
    await flushUi();

    const confirmDeleteButton = findButtonByText(target, 'Confirm delete');
    confirmDeleteButton.click();
    await flushUi();

    expect(mocks.fetchWithCsrf).toHaveBeenCalledWith(
      '/api/feeds/batch',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ feedIds: ['feed-1'], action: 'delete' }),
      }),
    );
    expect(target.querySelector('[role="alertdialog"]')).toBeNull();
    expect(
      target.querySelector('[role="region"][aria-label="Bulk feed actions"]'),
    ).toBeNull();

    const feedsHeading = document.getElementById('feeds-heading');
    expect(feedsHeading).not.toBeNull();
    expect(document.activeElement).toBe(feedsHeading);
    expect(mocks.syncOfflineFeedAction).toHaveBeenCalledWith(
      'admin',
      ['feed-1'],
      { type: 'delete' },
      { resumed: false },
    );
  });

  it('restores focus to Delete when a batch delete request fails and keeps selection intact', async () => {
    mocks.fetchWithCsrf.mockResolvedValueOnce({
      ok: false,
      json: async () => ({ error: 'Server busy' }),
    });

    const target = mountFeedsPage();

    const alphaCheckbox = target.querySelector(
      'input[aria-label="Select Alpha News"]',
    ) as HTMLInputElement;
    toggleCheckbox(alphaCheckbox, true);
    await flushUi();

    const deleteButton = findButtonByText(target, 'Delete');
    deleteButton.click();
    await flushUi();

    const confirmDeleteButton = findButtonByText(target, 'Confirm delete');
    confirmDeleteButton.click();
    await flushUi();

    expect(mocks.addToast).toHaveBeenCalledWith('Server busy', 'error');
    expect(target.querySelector('[role="alertdialog"]')).toBeNull();
    expect(deleteButton.disabled).toBe(false);
    expect(document.activeElement).toBe(deleteButton);
  });

  it('reconciles offline cache in one batch pass across enable, disable, set_category, and delete and isolates refreshAll rejections', async () => {
    const target = mountFeedsPage(
      sampleFeeds([
        { id: 'feed-paused', url: 'https://p.example/rss', enabled: 0 },
        { id: 'feed-active', url: 'https://a.example/rss', enabled: 1 },
      ]),
    );

    const selectShown = findButtonByText(target, 'Select shown');
    selectShown.click();
    await flushUi();

    // 1. Batch enable (one selected feed was paused -> resumed: true)
    mocks.refreshAll.mockRejectedValueOnce(
      new Error('transient refresh error'),
    );
    findButtonByText(target, 'Enable').click();
    await flushUi();

    expect(mocks.syncOfflineFeedAction).toHaveBeenCalledTimes(1);
    expect(mocks.syncOfflineFeedAction).toHaveBeenLastCalledWith(
      'admin',
      ['feed-paused', 'feed-active'],
      { type: 'update', enabled: true },
      { resumed: true },
    );
    expect(mocks.addToast).toHaveBeenLastCalledWith(
      'Enabled 1 feed',
      'success',
    );
    expect(mocks.addToast).not.toHaveBeenCalledWith(expect.anything(), 'error');

    // 2. Batch disable
    findButtonByText(target, 'Select shown').click();
    await flushUi();
    findButtonByText(target, 'Pause').click();
    await flushUi();

    expect(mocks.syncOfflineFeedAction).toHaveBeenCalledTimes(2);
    expect(mocks.syncOfflineFeedAction).toHaveBeenLastCalledWith(
      'admin',
      ['feed-paused', 'feed-active'],
      { type: 'update', enabled: false },
      { resumed: false },
    );

    // 3. Batch set_category
    findButtonByText(target, 'Select shown').click();
    await flushUi();
    const batchCategoryInput = target.querySelector(
      'input[aria-label="Category for selected feeds"]',
    ) as HTMLInputElement;
    batchCategoryInput.value = 'Security';
    batchCategoryInput.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();

    const batchForm = batchCategoryInput.closest('form') as HTMLFormElement;
    batchForm.dispatchEvent(
      new Event('submit', { bubbles: true, cancelable: true }),
    );
    await flushUi();

    expect(mocks.syncOfflineFeedAction).toHaveBeenCalledTimes(3);
    expect(mocks.syncOfflineFeedAction).toHaveBeenLastCalledWith(
      'admin',
      ['feed-paused', 'feed-active'],
      { type: 'update', category: 'Security' },
      { resumed: false },
    );

    // 4. Batch delete
    findButtonByText(target, 'Select shown').click();
    await flushUi();
    findButtonByText(target, 'Delete').click();
    await flushUi();
    findButtonByText(target, 'Confirm delete').click();
    await flushUi();

    expect(mocks.syncOfflineFeedAction).toHaveBeenCalledTimes(4);
    expect(mocks.syncOfflineFeedAction).toHaveBeenLastCalledWith(
      'admin',
      ['feed-paused', 'feed-active'],
      { type: 'delete' },
      { resumed: false },
    );
  });

  it('requires Boolean(feed.enabled) for Errored filter counts and card last_error display', async () => {
    const target = mountFeedsPage(
      sampleFeeds([
        {
          id: 'paused-err',
          url: 'https://paused.example/rss',
          title: 'Paused Stale Error Feed',
          enabled: 0,
          error_count: 4,
          health_status: 'error',
          last_fetch_status: 'error',
          last_error: 'Stale paused upstream 502 error',
        },
        {
          id: 'active-err',
          url: 'https://active.example/rss',
          title: 'Active Errored Feed',
          enabled: 1,
          error_count: 2,
          health_status: 'error',
          last_fetch_status: 'error',
          last_error: 'Live upstream 500 error',
        },
      ]),
    );

    expect(target.textContent).not.toContain('Stale paused upstream 502 error');
    expect(target.textContent).toContain('Live upstream 500 error');

    const erroredTab = Array.from(target.querySelectorAll('button')).find(
      (btn) => btn.textContent?.replace(/\s+/g, ' ').includes('Errored'),
    ) as HTMLButtonElement;
    expect(erroredTab.textContent?.replace(/\s+/g, ' ').trim()).toBe(
      'Errored (1)',
    );

    erroredTab.click();
    await flushUi();

    expect(target.textContent).toContain('Active Errored Feed');
    expect(target.textContent).not.toContain('Paused Stale Error Feed');
  });

  it('replaces broken or zero-width feed icons with fallback glyph in cards and RSS icon in sidebar', async () => {
    const target = mountFeedsPage(
      sampleFeeds([
        {
          id: 'icon-err',
          url: 'https://icon-err.example/rss',
          title: 'Broken Icon Feed',
          icon_url: 'https://icon-err.example/favicon.ico',
        },
        {
          id: 'icon-zero',
          url: 'https://icon-zero.example/rss',
          title: 'Zero Width Icon Feed',
          icon_url: 'https://icon-zero.example/empty.png',
        },
      ]),
    );

    const imgs = Array.from(target.querySelectorAll('img'));
    expect(imgs).toHaveLength(2);

    // Trigger onerror on first feed icon
    imgs[0].dispatchEvent(new Event('error'));
    // Trigger onload with naturalWidth === 0 on second feed icon
    Object.defineProperty(imgs[1], 'naturalWidth', {
      value: 0,
      configurable: true,
    });
    imgs[1].dispatchEvent(new Event('load'));
    await flushUi();

    expect(target.querySelectorAll('img')).toHaveLength(0);
    expect(
      Array.from(target.querySelectorAll('span[aria-hidden="true"]')).filter(
        (el) => el.textContent === '✦',
      ),
    ).toHaveLength(2);

    // Also verify sidebar variant renders RSS SVG on zero-width/broken icon
    await svelteClient.unmount(mountedInstance!);
    mountedInstance = null;
    target.innerHTML = '';

    mountedInstance = svelteClient.mount(FeedIconComponent, {
      target,
      props: {
        src: 'https://sidebar.example/broken.ico',
        variant: 'sidebar',
      },
    });
    svelteClient.flushSync();

    const sidebarImg = target.querySelector('img') as HTMLImageElement;
    expect(sidebarImg).not.toBeNull();
    sidebarImg.dispatchEvent(new Event('error'));
    await flushUi();

    expect(target.querySelector('img')).toBeNull();
    expect(target.querySelector('svg')).not.toBeNull();
  });

  it('groups feeds with cleared empty category under Unsorted and renders full OPML import counts and expandable error disclosure', async () => {
    const target = mountFeedsPage(
      sampleFeeds([
        {
          id: 'feed-curated',
          url: 'https://curated.example/rss',
          title: 'Curated Tech Feed',
          category: 'Engineering',
        },
        {
          id: 'feed-cleared-fmm',
          url: 'https://unsorted.example/rss',
          title: 'Restored Top-Level Backup Feed',
          category: '',
        },
      ]),
    );

    const headings = Array.from(target.querySelectorAll('h2')).map((h) =>
      h.textContent?.trim(),
    );
    expect(headings).toContain('Engineering');
    expect(headings).toContain('Unsorted');

    const unsortedSection = Array.from(target.querySelectorAll('section')).find(
      (sec) => sec.querySelector('h2')?.textContent?.trim() === 'Unsorted',
    );
    expect(unsortedSection?.textContent).toContain(
      'Restored Top-Level Backup Feed',
    );

    const importButton = findButtonByText(target, 'Import OPML');
    importButton.click();
    await flushUi();

    expect(mocks.importOpmlWithToasts).toHaveBeenCalledTimes(1);
    const callOptions = mocks.importOpmlWithToasts.mock.calls[0]?.[0] as {
      userScope?: string;
      onStart?: () => void;
      onResult?: (result: {
        imported: number;
        added: number;
        updated: number;
        unchanged: number;
        errors: string[];
      }) => void;
      onError?: (message: string) => void;
      onInspectErrors?: () => Promise<void>;
      onImported?: () => Promise<void>;
    };
    expect(callOptions.userScope).toBe('admin');
    await callOptions.onImported?.();
    expect(mocks.refreshAll).toHaveBeenCalledTimes(1);

    const allErrors = [
      'Error importing https://bad-one.example/rss: Feed URL must use http or https',
      'Error importing http://127.0.0.1/feed.xml: Blocked private address',
      'Error importing https://bad-three.example/rss: Invalid hostname',
    ];
    callOptions.onStart?.();
    callOptions.onResult?.({
      imported: 3,
      added: 2,
      updated: 1,
      unchanged: 4,
      errors: allErrors,
    });
    await flushUi();

    expect(target.textContent).toContain('2 added');
    expect(target.textContent).toContain('1 updated');
    expect(target.textContent).toContain('4 unchanged');
    expect(target.textContent).toContain('3 failed');

    const detailsEl = target.querySelector(
      'details',
    ) as HTMLDetailsElement | null;
    expect(detailsEl).not.toBeNull();
    expect(detailsEl?.textContent).toContain(
      '3 failed subscriptions — view error details',
    );

    const errorItems = Array.from(detailsEl!.querySelectorAll('li')).map((li) =>
      li.textContent?.trim(),
    );
    expect(errorItems).toEqual(allErrors);

    await callOptions.onInspectErrors?.();
    await flushUi();
    expect(Boolean(detailsEl?.open || detailsEl?.hasAttribute('open'))).toBe(
      true,
    );
    expect(document.activeElement).toBe(detailsEl?.querySelector('summary'));

    // Refresh failure during onImported does not throw or wipe structured OPML summary and error disclosure
    mocks.refreshAll.mockRejectedValueOnce(new Error('Refresh failed'));
    await expect(callOptions.onImported?.()).resolves.toBeUndefined();
    await flushUi();
    expect(target.textContent).toContain('2 added');
    expect(target.textContent).toContain('3 failed');
    expect(
      Array.from(detailsEl!.querySelectorAll('li')).map((li) =>
        li.textContent?.trim(),
      ),
    ).toEqual(allErrors);

    // Dismissing the OPML summary card clears it and restores focus to Import OPML
    const dismissButton = findButtonByText(target, 'Dismiss');
    dismissButton.focus();
    dismissButton.click();
    await flushUi();
    expect(target.querySelector('details')).toBeNull();
    expect(document.activeElement).toBe(importButton);
  });

  it('manages focus and offline reconciliation across inline category Edit, Cancel, Escape, Save, Enter, and filter-hidden fallbacks', async () => {
    const target = mountFeedsPage();

    const editButton = document.getElementById(
      'feed-edit-category-feed-1',
    ) as HTMLButtonElement;
    expect(editButton).not.toBeNull();
    editButton.focus();
    editButton.click();
    await flushUi();

    // Opening category edit focuses #feed-category-input-feed-1
    let categoryInput = document.getElementById(
      'feed-category-input-feed-1',
    ) as HTMLInputElement;
    expect(categoryInput).not.toBeNull();
    expect(document.activeElement).toBe(categoryInput);

    // Dismissing via Cancel restores focus to #feed-edit-category-feed-1
    const cancelBtn = findButtonByText(target, 'Cancel');
    cancelBtn.focus();
    cancelBtn.click();
    await flushUi();

    expect(document.getElementById('feed-category-input-feed-1')).toBeNull();
    const restoredAfterCancel = document.getElementById(
      'feed-edit-category-feed-1',
    ) as HTMLButtonElement;
    expect(document.activeElement).toBe(restoredAfterCancel);

    // Reopen and dismiss via Escape from inside the category input
    restoredAfterCancel.click();
    await flushUi();
    categoryInput = document.getElementById(
      'feed-category-input-feed-1',
    ) as HTMLInputElement;
    expect(document.activeElement).toBe(categoryInput);

    const escapeFromInput = dispatchEscape(categoryInput);
    await flushUi();
    expect(escapeFromInput.defaultPrevented).toBe(true);
    expect(document.getElementById('feed-category-input-feed-1')).toBeNull();
    const restoredAfterEscape = document.getElementById(
      'feed-edit-category-feed-1',
    ) as HTMLButtonElement;
    expect(document.activeElement).toBe(restoredAfterEscape);

    // Save button submits PATCH, reconciles offline cache, and restores focus to Edit category (even if refreshAll rejects)
    mocks.refreshAll.mockRejectedValueOnce(new Error('Refresh failed'));
    restoredAfterEscape.click();
    await flushUi();
    categoryInput = document.getElementById(
      'feed-category-input-feed-1',
    ) as HTMLInputElement;
    setInputValue(categoryInput, 'Security');
    await flushUi();

    const saveBtn = findButtonByText(target, 'Save');
    saveBtn.focus();
    saveBtn.click();
    await flushUi();

    expect(mocks.fetchWithCsrf).toHaveBeenCalledWith(
      '/api/feeds/feed-1',
      expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({ category: 'Security' }),
      }),
    );
    expect(mocks.syncOfflineFeedAction).toHaveBeenCalledWith(
      'admin',
      ['feed-1'],
      { type: 'update', category: 'Security' },
    );
    expect(mocks.addToast).toHaveBeenCalledWith('Category updated', 'success');
    const restoredAfterSave = document.getElementById(
      'feed-edit-category-feed-1',
    ) as HTMLButtonElement;
    expect(document.activeElement).toBe(restoredAfterSave);

    // Enter key submits PATCH, reconciles offline cache, and restores focus to Edit category
    restoredAfterSave.click();
    await flushUi();
    categoryInput = document.getElementById(
      'feed-category-input-feed-1',
    ) as HTMLInputElement;
    setInputValue(categoryInput, 'Systems');
    await flushUi();

    dispatchEnterSubmit(categoryInput);
    await flushUi();

    expect(mocks.fetchWithCsrf).toHaveBeenLastCalledWith(
      '/api/feeds/feed-1',
      expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({ category: 'Systems' }),
      }),
    );
    expect(mocks.syncOfflineFeedAction).toHaveBeenLastCalledWith(
      'admin',
      ['feed-1'],
      { type: 'update', category: 'Systems' },
    );
    const restoredAfterEnter = document.getElementById(
      'feed-edit-category-feed-1',
    ) as HTMLButtonElement;
    expect(document.activeElement).toBe(restoredAfterEnter);

    // Falls back to Search feeds when an active query hides the card before save completes
    restoredAfterEnter.click();
    await flushUi();
    categoryInput = document.getElementById(
      'feed-category-input-feed-1',
    ) as HTMLInputElement;

    let resolveFilteredSave!: (value: unknown) => void;
    mocks.fetchWithCsrf.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveFilteredSave = resolve;
        }),
    );
    dispatchEnterSubmit(categoryInput);
    await flushUi();

    const searchInput = target.querySelector(
      'input[placeholder="Search feeds"]',
    ) as HTMLInputElement;
    setInputValue(searchInput, 'Beta Dispatch');
    await flushUi();

    resolveFilteredSave({ ok: true, json: async () => ({ ok: true }) });
    await flushUi();
    expect(document.getElementById('feed-edit-category-feed-1')).toBeNull();
    expect(document.activeElement).toBe(searchInput);
  });

  it('coordinates Escape dismissal when FeedConfirmDialog and inline category editing are simultaneously open', async () => {
    const target = mountFeedsPage();

    // Open inline category edit first
    const editButton = document.getElementById(
      'feed-edit-category-feed-1',
    ) as HTMLButtonElement;
    editButton.click();
    await flushUi();

    // Select feed and open batch delete FeedConfirmDialog second
    const alphaCheckbox = target.querySelector(
      'input[aria-label="Select Alpha News"]',
    ) as HTMLInputElement;
    toggleCheckbox(alphaCheckbox, true);
    await flushUi();
    const deleteButton = findButtonByText(target, 'Delete');
    deleteButton.click();
    await flushUi();

    expect(target.querySelector('[role="alertdialog"]')).not.toBeNull();
    const categoryInput = document.getElementById(
      'feed-category-input-feed-1',
    ) as HTMLInputElement;
    expect(categoryInput).not.toBeNull();

    // 1. Escape in Search feeds dismisses neither dialog nor inline category edit
    const searchInput = target.querySelector(
      'input[placeholder="Search feeds"]',
    ) as HTMLInputElement;
    searchInput.focus();
    const searchEsc = dispatchEscape(searchInput);
    await flushUi();
    expect(searchEsc.defaultPrevented).toBe(false);
    expect(target.querySelector('[role="alertdialog"]')).not.toBeNull();
    expect(
      document.getElementById('feed-category-input-feed-1'),
    ).not.toBeNull();

    // 2. Escape inside #feed-category-input-feed-1 cancels ONLY the inline category edit
    categoryInput.focus();
    const categoryEsc = dispatchEscape(categoryInput);
    await flushUi();
    expect(categoryEsc.defaultPrevented).toBe(true);
    expect(document.getElementById('feed-category-input-feed-1')).toBeNull();
    expect(target.querySelector('[role="alertdialog"]')).not.toBeNull();

    // 3. Reopen inline category edit, focus Cancel on FeedConfirmDialog, and press Escape -> dismisses ONLY FeedConfirmDialog
    (
      document.getElementById('feed-edit-category-feed-1') as HTMLButtonElement
    ).click();
    await flushUi();
    const alertdialog = target.querySelector(
      '[role="alertdialog"]',
    ) as HTMLElement;
    const dialogCancel = findButtonByText(alertdialog, 'Cancel');
    dialogCancel.focus();

    const dialogEsc = dispatchEscape(dialogCancel);
    await flushUi();
    expect(dialogEsc.defaultPrevented).toBe(true);
    expect(target.querySelector('[role="alertdialog"]')).toBeNull();
    expect(
      document.getElementById('feed-category-input-feed-1'),
    ).not.toBeNull();
    expect(document.activeElement).toBe(deleteButton);
  });

  it('restores the active control on 400 category errors, respects user focus navigation, and guards Escape against modals and Search feeds', async () => {
    const target = mountFeedsPage();

    const editButton = document.getElementById(
      'feed-edit-category-feed-1',
    ) as HTMLButtonElement;
    editButton.focus();
    editButton.click();
    await flushUi();

    const categoryInput = document.getElementById(
      'feed-category-input-feed-1',
    ) as HTMLInputElement;
    expect(document.activeElement).toBe(categoryInput);

    // 1. Escape guards: modal overlays, Search feeds input, and savingCategory=true
    const modalOverlay = document.createElement('div');
    modalOverlay.setAttribute('role', 'dialog');
    modalOverlay.setAttribute('aria-modal', 'true');
    document.body.appendChild(modalOverlay);
    const modalEscape = dispatchEscape(categoryInput);
    await flushUi();
    expect(modalEscape.defaultPrevented).toBe(false);
    expect(
      document.getElementById('feed-category-input-feed-1'),
    ).not.toBeNull();
    modalOverlay.remove();

    const nativeDialog = document.createElement('dialog');
    nativeDialog.setAttribute('open', '');
    document.body.appendChild(nativeDialog);
    const dialogEscape = dispatchEscape(categoryInput);
    await flushUi();
    expect(dialogEscape.defaultPrevented).toBe(false);
    expect(
      document.getElementById('feed-category-input-feed-1'),
    ).not.toBeNull();
    nativeDialog.remove();

    const searchInput = target.querySelector(
      'input[placeholder="Search feeds"]',
    ) as HTMLInputElement;
    searchInput.focus();
    const searchEscape = dispatchEscape(searchInput);
    await flushUi();
    expect(searchEscape.defaultPrevented).toBe(false);
    expect(
      document.getElementById('feed-category-input-feed-1'),
    ).not.toBeNull();
    expect(document.activeElement).toBe(searchInput);

    // 2. 400 error via Enter restores focus to categoryInput (even after browser disabled blur)
    categoryInput.focus();
    let resolveEnter400!: (value: unknown) => void;
    mocks.fetchWithCsrf.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveEnter400 = resolve;
        }),
    );
    dispatchEnterSubmit(categoryInput);
    await flushUi();

    // While savingCategory is true, Escape does not cancel the edit and input stays focus-safe (readonly + aria-disabled)
    expect(categoryInput.disabled).toBe(false);
    expect(categoryInput.readOnly).toBe(true);
    expect(categoryInput.getAttribute('aria-disabled')).toBe('true');
    const savingEscape = dispatchEscape(categoryInput);
    expect(savingEscape.defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(categoryInput);

    resolveEnter400({
      ok: false,
      status: 400,
      json: async () => ({ error: 'Category too long' }),
    });
    await flushUi();

    expect(mocks.addToast).toHaveBeenCalledWith('Category too long', 'error');
    expect(categoryInput.disabled).toBe(false);
    expect(categoryInput.readOnly).toBe(false);
    expect(categoryInput.getAttribute('aria-disabled')).toBeNull();
    expect(document.activeElement).toBe(categoryInput);

    // 3. 400 error via Save button restores focus to Save button
    const saveButton = findButtonByText(target, 'Save');
    saveButton.focus();
    let resolveSave400!: (value: unknown) => void;
    mocks.fetchWithCsrf.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSave400 = resolve;
        }),
    );
    saveButton.click();
    await flushUi();
    saveButton.blur();

    resolveSave400({
      ok: false,
      status: 400,
      json: async () => ({ error: 'Invalid category name' }),
    });
    await flushUi();

    expect(saveButton.disabled).toBe(false);
    expect(document.activeElement).toBe(saveButton);

    // 4. User tabbing to Add feed during in-flight save keeps focus on Add feed
    const addFeedButton = findButtonByText(target, 'Add feed');
    let resolveNavigatedSave!: (value: unknown) => void;
    mocks.fetchWithCsrf.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveNavigatedSave = resolve;
        }),
    );
    saveButton.click();
    await flushUi();
    addFeedButton.focus();

    resolveNavigatedSave({ ok: true, json: async () => ({ ok: true }) });
    await flushUi();
    expect(document.activeElement).toBe(addFeedButton);
  });

  it('restores focus across Clear, Retry, Enable, Pause, Set category, 500 batch errors, Clear filters, and aria-disabled Import OPML', async () => {
    const target = mountFeedsPage(
      sampleFeeds([
        {
          id: 'feed-1',
          url: 'https://alpha.example.com/rss.xml',
          title: 'Alpha News',
          enabled: 1,
        },
        {
          id: 'feed-2',
          url: 'https://beta.example.com/feed.xml',
          title: 'Beta Dispatch',
          enabled: 0,
          health_status: 'disabled',
        },
      ]),
    );
    const alphaCheckbox = target.querySelector(
      'input[aria-label="Select Alpha News"]',
    ) as HTMLInputElement;
    const betaCheckbox = target.querySelector(
      'input[aria-label="Select Beta Dispatch"]',
    ) as HTMLInputElement;
    const feedsHeading = document.getElementById(
      'feeds-heading',
    ) as HTMLElement;
    const searchInput = target.querySelector(
      'input[placeholder="Search feeds"]',
    ) as HTMLInputElement;

    // 1. Clear restores Select shown
    toggleCheckbox(alphaCheckbox, true);
    await flushUi();
    const clearButton = findButtonByText(target, 'Clear');
    clearButton.focus();
    clearButton.click();
    await flushUi();

    const selectShownButton = findButtonByText(target, 'Select shown');
    expect(document.activeElement).toBe(selectShownButton);

    // 2a. Retry 500 error restores Retry (while Enable is disabled for active-only selection); Retry success focuses Feeds heading
    toggleCheckbox(alphaCheckbox, true);
    await flushUi();
    expect(
      findButtonByText(target, 'Enable').getAttribute('aria-disabled'),
    ).toBe('true');
    const retryButton = findButtonByText(target, 'Retry');
    expect(retryButton.getAttribute('aria-disabled')).toBe('false');
    retryButton.focus();
    mocks.fetchWithCsrf.mockResolvedValueOnce({
      ok: false,
      status: 500,
      json: async () => ({ error: 'Retry failed' }),
    });
    retryButton.click();
    retryButton.blur();
    await flushUi();
    expect(retryButton.disabled).toBe(false);
    expect(document.activeElement).toBe(retryButton);

    mocks.fetchWithCsrf.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ updated: 1, queued: 1 }),
    });
    retryButton.click();
    await flushUi();
    expect(mocks.addToast).toHaveBeenCalledWith(
      'Queued retry for 1 feed',
      'success',
    );
    expect(document.activeElement).toBe(feedsHeading);

    // 2b. Enable 500 error restores Enable on paused selection (while Retry/Pause are disabled); Enable success focuses Feeds heading
    toggleCheckbox(betaCheckbox, true);
    await flushUi();
    expect(
      findButtonByText(target, 'Retry').getAttribute('aria-disabled'),
    ).toBe('true');
    expect(
      findButtonByText(target, 'Pause').getAttribute('aria-disabled'),
    ).toBe('true');
    const enableButton = findButtonByText(target, 'Enable');
    enableButton.focus();
    mocks.fetchWithCsrf.mockResolvedValueOnce({
      ok: false,
      status: 500,
      json: async () => ({ error: 'Enable failed' }),
    });
    enableButton.click();
    enableButton.blur();
    await flushUi();
    expect(enableButton.disabled).toBe(false);
    expect(document.activeElement).toBe(enableButton);

    enableButton.click();
    await flushUi();
    expect(document.activeElement).toBe(feedsHeading);

    // 3. Pause 500 error restores Pause; Pause success focuses Feeds heading (even if refreshAll rejects)
    toggleCheckbox(alphaCheckbox, true);
    await flushUi();
    const pauseButton = findButtonByText(target, 'Pause');
    pauseButton.focus();
    mocks.fetchWithCsrf.mockResolvedValueOnce({
      ok: false,
      status: 500,
      json: async () => ({ error: 'Pause failed' }),
    });
    pauseButton.click();
    pauseButton.blur();
    await flushUi();
    expect(pauseButton.disabled).toBe(false);
    expect(document.activeElement).toBe(pauseButton);

    mocks.refreshAll.mockRejectedValueOnce(new Error('Refresh error'));
    pauseButton.click();
    await flushUi();
    expect(document.activeElement).toBe(feedsHeading);

    // 4. Set category 500 error restores Set category; Set category success focuses Feeds heading
    toggleCheckbox(alphaCheckbox, true);
    await flushUi();
    const batchCategoryInput = target.querySelector(
      'input[aria-label="Category for selected feeds"]',
    ) as HTMLInputElement;
    setInputValue(batchCategoryInput, 'Infra');
    await flushUi();

    const setCategoryButton = findButtonByText(target, 'Set category');
    setCategoryButton.focus();
    mocks.fetchWithCsrf.mockResolvedValueOnce({
      ok: false,
      status: 500,
      json: async () => ({ error: 'Category batch failed' }),
    });
    setCategoryButton.click();
    setCategoryButton.blur();
    await flushUi();
    expect(setCategoryButton.disabled).toBe(false);
    expect(document.activeElement).toBe(setCategoryButton);

    setCategoryButton.click();
    await flushUi();
    expect(mocks.fetchWithCsrf).toHaveBeenLastCalledWith(
      '/api/feeds/batch',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          feedIds: ['feed-1'],
          action: 'set_category',
          category: 'Infra',
        }),
      }),
    );
    expect(document.activeElement).toBe(feedsHeading);

    // 5. Clear filters restores Search feeds
    setInputValue(searchInput, 'no-matching-feed-anywhere');
    await flushUi();
    const clearFiltersButton = findButtonByText(target, 'Clear filters');
    clearFiltersButton.focus();
    clearFiltersButton.click();
    await flushUi();
    expect(searchInput.value).toBe('');
    expect(document.activeElement).toBe(searchInput);

    // 6. Import OPML uses aria-disabled instead of disabled, keeps focus, and blocks duplicate clicks while busy
    let capturedSetBusy: ((busy: boolean) => void) | undefined;
    mocks.importOpmlWithToasts.mockImplementationOnce(
      (opts: {
        setBusy?: (busy: boolean) => void;
        trigger?: () => unknown;
        fallbackFocus?: Array<() => unknown>;
      }) => {
        capturedSetBusy = opts.setBusy;
        expect(opts.trigger?.()).toBe(importOpmlButton);
        expect(opts.fallbackFocus?.map((fn) => fn())).toEqual([
          searchInput,
          feedsHeading,
        ]);
        opts.setBusy?.(true);
      },
    );

    const importOpmlButton = findButtonByText(target, 'Import OPML');
    expect(importOpmlButton.hasAttribute('disabled')).toBe(false);
    expect(importOpmlButton.getAttribute('aria-disabled')).toBe('false');
    importOpmlButton.focus();
    importOpmlButton.click();
    await flushUi();

    expect(mocks.importOpmlWithToasts).toHaveBeenCalledTimes(1);
    expect(importOpmlButton.hasAttribute('disabled')).toBe(false);
    expect(importOpmlButton.getAttribute('aria-disabled')).toBe('true');
    expect(importOpmlButton.getAttribute('aria-busy')).toBe('true');
    expect(document.activeElement).toBe(importOpmlButton);

    // Duplicate click while aria-disabled="true" is ignored
    importOpmlButton.click();
    expect(mocks.importOpmlWithToasts).toHaveBeenCalledTimes(1);

    capturedSetBusy?.(false);
    await flushUi();
    expect(importOpmlButton.getAttribute('aria-disabled')).toBe('false');
    expect(importOpmlButton.getAttribute('aria-busy')).toBe('false');
  });

  it('matches redirected_from_url in feed search and renders migration provenance and Reauth needed status badges', async () => {
    const target = mountFeedsPage([
      {
        id: 'feed-migrated',
        url: 'https://new-publisher.example/feed.xml',
        redirected_from_url: 'https://legacy-publisher.example/rss.xml',
        title: 'Publisher Dispatch',
        category: 'Tech',
        enabled: 1,
        error_count: 0,
        last_fetch_status: 'success',
        health_status: 'healthy',
        unread_count: 4,
        saved_count: 0,
        visible_count: 10,
      },
      {
        id: 'feed-reauth',
        url: 'https://private-origin.example/member.xml',
        title: 'Private Dispatch',
        category: 'Tech',
        enabled: 1,
        error_count: 1,
        poll_suspended_reason: 'auth_redirect',
        last_fetch_status: 'error',
        last_error: 'Feed permanently redirects to a new origin',
        health_status: 'suspended',
        unread_count: 1,
        saved_count: 0,
        visible_count: 3,
      },
    ]);

    expect(target.textContent).toContain(
      'Migrated from legacy-publisher.example',
    );
    expect(target.textContent).toContain('Reauth needed');

    const searchInput = target.querySelector(
      'input[type="search"]',
    ) as HTMLInputElement;
    setInputValue(searchInput, 'legacy-publisher.example');
    await flushUi();

    expect(target.textContent).toContain('Publisher Dispatch');
    expect(target.textContent).not.toContain('Private Dispatch');
  });

  it('synchronizes offline feed state and sidebar folders on category rename and ungroup and survives mid-edit or failing feed-state refreshes', async () => {
    const renameSpy = vi.fn();
    const removeSpy = vi.fn();
    mocks.renameSidebarCategory = renameSpy;
    mocks.removeSidebarCategory = removeSpy;

    const reactiveProps = svelteClient
      ? (() => {
          const target = document.getElementById('app') as HTMLElement;
          let currentFeeds = sampleFeeds();
          const stateWrapper = {
            get feeds() {
              return currentFeeds;
            },
            set feeds(next: TestFeed[]) {
              currentFeeds = next;
            },
            userId: 'reader-scope',
          };
          mountedInstance = svelteClient.mount(FeedsPageComponent, {
            target,
            props: { data: stateWrapper },
            context: new Map([['openAddFeed', mocks.openAddFeed]]),
          });
          svelteClient.flushSync();
          return { target };
        })()
      : { target: mountFeedsPage() };
    const { target } = reactiveProps;

    const renameBtn = document.getElementById(
      'feed-group-rename-btn-Tech',
    ) as HTMLButtonElement;
    expect(renameBtn).not.toBeNull();
    renameBtn.focus();
    renameBtn.click();
    await flushUi();

    let renameInput = document.getElementById(
      'feed-group-rename-input-Tech',
    ) as HTMLInputElement;
    expect(renameInput).not.toBeNull();
    expect(document.activeElement).toBe(renameInput);

    // Escape cancels group rename and restores focus to Rename button
    const escCancel = dispatchEscape(renameInput);
    await flushUi();
    expect(escCancel.defaultPrevented).toBe(true);
    expect(document.getElementById('feed-group-rename-input-Tech')).toBeNull();
    expect(document.getElementById('feed-group-rename-btn-Tech')).toBe(
      document.activeElement,
    );

    // Reopen, type new name, and submit while refreshAll rejects (simulating concurrent/failing feed-state refresh)
    const reopenedRenameBtn = document.getElementById(
      'feed-group-rename-btn-Tech',
    ) as HTMLButtonElement;
    reopenedRenameBtn.click();
    await flushUi();
    renameInput = document.getElementById(
      'feed-group-rename-input-Tech',
    ) as HTMLInputElement;
    setInputValue(renameInput, 'Engineering');
    await flushUi();

    mocks.fetchWithCsrf.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        success: true,
        action: 'rename_category',
        updated: 2,
        category: 'Engineering',
        feedIds: ['feed-1', 'feed-2'],
      }),
    });
    mocks.refreshAll.mockRejectedValueOnce(new Error('Refresh interrupted'));

    dispatchEnterSubmit(renameInput);
    await flushUi();

    expect(mocks.fetchWithCsrf).toHaveBeenCalledWith(
      '/api/feeds/batch',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          action: 'rename_category',
          category: 'Tech',
          nextCategory: 'Engineering',
        }),
      }),
    );
    expect(mocks.syncOfflineFeedAction).toHaveBeenCalledWith(
      'reader-scope',
      ['feed-1', 'feed-2'],
      { type: 'update', category: 'Engineering' },
    );
    expect(renameSpy).toHaveBeenCalledWith('Tech', 'Engineering');
    expect(mocks.addToast).toHaveBeenCalledWith(
      'Renamed Tech to Engineering (2 feeds)',
      'success',
    );
    expect(mocks.addToast).not.toHaveBeenCalledWith(
      expect.any(String),
      'error',
    );
    expect(document.getElementById('feed-group-rename-input-Tech')).toBeNull();
    // Renamed category renders immediately and restores focus to the new Rename button even when refreshAll failed
    const renamedBtn = document.getElementById(
      'feed-group-rename-btn-Engineering',
    ) as HTMLButtonElement;
    expect(renamedBtn).not.toBeNull();
    expect(document.activeElement).toBe(renamedBtn);

    // Ungroup syncs empty category to offline cache, clears sidebar folder, and focuses #feeds-heading
    const ungroupBtn = document.getElementById(
      'feed-group-ungroup-btn-Engineering',
    ) as HTMLButtonElement;
    expect(ungroupBtn).not.toBeNull();
    ungroupBtn.focus();
    mocks.fetchWithCsrf.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        success: true,
        action: 'clear_category',
        updated: 2,
        category: '',
        feedIds: ['feed-1', 'feed-2'],
      }),
    });
    ungroupBtn.click();
    await flushUi();

    expect(mocks.syncOfflineFeedAction).toHaveBeenLastCalledWith(
      'reader-scope',
      ['feed-1', 'feed-2'],
      { type: 'update', category: '' },
    );
    expect(removeSpy).toHaveBeenCalledWith('Engineering');
    expect(document.activeElement).toBe(target.querySelector('#feeds-heading'));
  });

  it('keeps renamed category during a concurrent stale feed-state refresh and restores focus if external refresh removes an active rename group', async () => {
    const target = document.getElementById('app') as HTMLElement;
    const svelteReactivityUrl = pathToFileURL(
      path.join(repoRoot, 'node_modules/svelte/src/reactivity/index-client.js'),
    ).href;
    await import(svelteReactivityUrl);

    // Compile a tiny reactive state holder using Svelte's internal signal primitives via component props getter
    const internalClientUrl = pathToFileURL(
      path.join(repoRoot, 'node_modules/svelte/src/internal/client/index.js'),
    ).href;
    const internalClient = (await import(internalClientUrl)) as {
      state: <T>(v: T) => { v: T };
      get: <T>(s: { v: T }) => T;
      set: <T>(s: { v: T }, v: T) => void;
    };
    const feedsSignal = internalClient.state(sampleFeeds());

    mountedInstance = svelteClient.mount(FeedsPageComponent, {
      target,
      props: {
        get data() {
          return {
            feeds: internalClient.get(feedsSignal),
            userId: 'reader-scope',
          };
        },
      },
      context: new Map([['openAddFeed', mocks.openAddFeed]]),
    });
    svelteClient.flushSync();

    // 1. Start renaming Tech -> Systems while refreshAll is still pending and a stale refresh arrives mid-flight
    const renameBtn = document.getElementById(
      'feed-group-rename-btn-Tech',
    ) as HTMLButtonElement;
    renameBtn.focus();
    renameBtn.click();
    await flushUi();

    const renameInput = document.getElementById(
      'feed-group-rename-input-Tech',
    ) as HTMLInputElement;
    setInputValue(renameInput, 'Systems');
    await flushUi();

    let resolveRefresh!: () => void;
    mocks.refreshAll.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveRefresh = resolve;
        }),
    );
    mocks.fetchWithCsrf.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        success: true,
        action: 'rename_category',
        updated: 2,
        category: 'Systems',
        feedIds: ['feed-1', 'feed-2'],
      }),
    });

    dispatchEnterSubmit(renameInput);
    await flushUi();

    // Even before refreshAll settles, Systems is rendered
    expect(
      document.getElementById('feed-group-rename-btn-Systems'),
    ).not.toBeNull();

    // Simulate an older in-flight feed-state refresh arriving with stale 'Tech' feeds!
    internalClient.set(feedsSignal, sampleFeeds());
    await flushUi();
    expect(
      document.getElementById('feed-group-rename-btn-Systems'),
    ).not.toBeNull();
    expect(document.getElementById('feed-group-rename-btn-Tech')).toBeNull();

    // Now the post-rename refreshAll delivers the fresh server feeds ('Systems') and resolves
    internalClient.set(
      feedsSignal,
      sampleFeeds().map((feed) =>
        feed.category === 'Tech' ? { ...feed, category: 'Systems' } : feed,
      ),
    );
    resolveRefresh();
    await flushUi();
    expect(document.activeElement).toBe(
      document.getElementById('feed-group-rename-btn-Systems'),
    );

    // 2. Open rename on 'Systems', then simulate an external feed-state refresh removing 'Systems' while input is focused
    const systemsRenameBtn = document.getElementById(
      'feed-group-rename-btn-Systems',
    ) as HTMLButtonElement;
    systemsRenameBtn.click();
    await flushUi();
    const systemsInput = document.getElementById(
      'feed-group-rename-input-Systems',
    ) as HTMLInputElement;
    expect(document.activeElement).toBe(systemsInput);

    internalClient.set(
      feedsSignal,
      sampleFeeds().map((feed) =>
        feed.category === 'Tech' ? { ...feed, category: 'Platform' } : feed,
      ),
    );
    await flushUi();

    expect(
      document.getElementById('feed-group-rename-input-Systems'),
    ).toBeNull();
    expect(
      document.getElementById('feed-group-rename-btn-Platform'),
    ).not.toBeNull();
    // Focus must NOT fall to document.body when the active rename form is pruned externally
    expect(document.activeElement).not.toBe(document.body);
    expect([
      target.querySelector('input[type="search"]'),
      target.querySelector('#feeds-heading'),
    ]).toContain(document.activeElement);
  });

  it('blocks category rename and ungroup while offline without corrupting input, sidebar state, or offline cache', async () => {
    const renameSpy = vi.fn();
    const removeSpy = vi.fn();
    mocks.renameSidebarCategory = renameSpy;
    mocks.removeSidebarCategory = removeSpy;
    vi.stubGlobal('navigator', { userAgent: 'node', onLine: false });

    mountFeedsPage();

    const renameBtn = document.getElementById(
      'feed-group-rename-btn-Tech',
    ) as HTMLButtonElement;
    renameBtn.focus();
    renameBtn.click();
    await flushUi();

    const renameInput = document.getElementById(
      'feed-group-rename-input-Tech',
    ) as HTMLInputElement;
    setInputValue(renameInput, 'Offline Attempt');
    await flushUi();

    dispatchEnterSubmit(renameInput);
    await flushUi();

    expect(mocks.fetchWithCsrf).not.toHaveBeenCalled();
    expect(mocks.syncOfflineFeedAction).not.toHaveBeenCalled();
    expect(renameSpy).not.toHaveBeenCalled();
    expect(mocks.addToast).toHaveBeenCalledWith(
      'Cannot rename category while offline. Reconnect and try again.',
      'error',
    );
    // Input stays mounted with the user's draft value
    const keptInput = document.getElementById(
      'feed-group-rename-input-Tech',
    ) as HTMLInputElement;
    expect(keptInput).not.toBeNull();
    expect(keptInput.value).toBe('Offline Attempt');

    // Cancel rename and verify Ungroup is also safely blocked while offline
    dispatchEscape(keptInput);
    await flushUi();

    const ungroupBtn = document.getElementById(
      'feed-group-ungroup-btn-Tech',
    ) as HTMLButtonElement;
    ungroupBtn.focus();
    ungroupBtn.click();
    await flushUi();

    expect(mocks.fetchWithCsrf).not.toHaveBeenCalled();
    expect(removeSpy).not.toHaveBeenCalled();
    expect(mocks.syncOfflineFeedAction).not.toHaveBeenCalled();
    expect(mocks.addToast).toHaveBeenLastCalledWith(
      'Cannot ungroup category while offline. Reconnect and try again.',
      'error',
    );
    expect(document.activeElement).toBe(ungroupBtn);
  });

  it('groups legacy feeds with non-ASCII whitespace under one category and accurately reports updated vs zero-row rename outcomes', async () => {
    const renameSpy = vi.fn();
    const removeSpy = vi.fn();
    mocks.renameSidebarCategory = renameSpy;
    mocks.removeSidebarCategory = removeSpy;

    const target = mountFeedsPage(
      sampleFeeds([
        {
          id: 'legacy-1',
          url: 'https://legacy1.example.com/rss.xml',
          title: 'Legacy One',
          category: '\u00a0Legacy\u3000',
          enabled: 1,
        },
        {
          id: 'legacy-2',
          url: 'https://legacy2.example.com/rss.xml',
          title: 'Legacy Two',
          category: '\u2003Legacy\u202f',
          enabled: 0,
        },
      ]),
    );

    const renameBtn = document.getElementById(
      'feed-group-rename-btn-Legacy',
    ) as HTMLButtonElement;
    expect(renameBtn).not.toBeNull();
    renameBtn.focus();
    renameBtn.click();
    await flushUi();

    const renameInput = document.getElementById(
      'feed-group-rename-input-Legacy',
    ) as HTMLInputElement;
    setInputValue(renameInput, '\u00a0Curated\u3000');
    await flushUi();

    mocks.fetchWithCsrf.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        success: true,
        action: 'rename_category',
        updated: 2,
        category: 'Curated',
        feedIds: ['legacy-1', 'legacy-2'],
      }),
    });
    dispatchEnterSubmit(renameInput);
    await flushUi();

    expect(mocks.fetchWithCsrf).toHaveBeenCalledWith(
      '/api/feeds/batch',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          action: 'rename_category',
          category: 'Legacy',
          nextCategory: 'Curated',
        }),
      }),
    );
    expect(mocks.syncOfflineFeedAction).toHaveBeenCalledWith(
      'admin',
      ['legacy-1', 'legacy-2'],
      { type: 'update', category: 'Curated' },
    );
    expect(renameSpy).toHaveBeenCalledWith('Legacy', 'Curated');
    expect(mocks.addToast).toHaveBeenCalledWith(
      'Renamed Legacy to Curated (2 feeds)',
      'success',
    );

    // If a subsequent rename finds 0 matching rows on the server (e.g. modified in another tab),
    // do not apply a false success toast or mutate sidebar/offline state.
    mocks.syncOfflineFeedAction.mockClear();
    renameSpy.mockClear();
    mocks.addToast.mockClear();

    const curatedRenameBtn = target.querySelector(
      '#feed-group-rename-btn-Curated',
    ) as HTMLButtonElement;
    expect(
      curatedRenameBtn,
      Array.from(target.querySelectorAll('[id^="feed-group-"]'))
        .map((el) => el.id)
        .join(', '),
    ).not.toBeNull();
    curatedRenameBtn.click();
    await flushUi();

    const curatedInput = document.getElementById(
      'feed-group-rename-input-Curated',
    ) as HTMLInputElement;
    setInputValue(curatedInput, 'Stale Target');
    await flushUi();

    mocks.fetchWithCsrf.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        success: true,
        action: 'rename_category',
        updated: 0,
        category: 'Stale Target',
        feedIds: [],
      }),
    });
    dispatchEnterSubmit(curatedInput);
    await flushUi();

    expect(mocks.syncOfflineFeedAction).not.toHaveBeenCalled();
    expect(renameSpy).not.toHaveBeenCalled();
    expect(mocks.addToast).toHaveBeenCalledWith(
      'No feeds found in Curated to rename.',
      'info',
    );
  });

  it('hydrates /feeds from ShellFeedStateContext when offline navigation returns empty server feeds without throwing on missing feed URLs', async () => {
    vi.stubGlobal('navigator', { userAgent: 'node', onLine: false });
    const target = document.getElementById('app') as HTMLElement;
    mountedInstance = svelteClient.mount(FeedsPageComponent, {
      target,
      props: { data: { feeds: [], userId: 'offline-reader' } },
      context: new Map<string, unknown>([
        ['openAddFeed', mocks.openAddFeed],
        [
          SHELL_FEED_STATE_CONTEXT_KEY,
          {
            getFeeds: () => [
              {
                id: 'shell-feed-1',
                title: 'Offline Systems Digest',
                category: 'Systems',
                icon_url: null,
                unread_count: 5,
              },
            ],
            getFeedCategories: () => ['Systems'],
            getSavedSearches: () => [],
            getUserId: () => 'offline-reader',
            getTotalFeeds: () => 1,
            getPausedFeeds: () => 0,
          },
        ],
      ]),
    });
    svelteClient.flushSync();
    await flushUi();

    expect(target.textContent).toContain('Offline Systems Digest');
    expect(target.textContent).toContain('1 feeds · 5 unread stories.');
    expect(
      target.querySelector('[data-feed-category-section="Systems"]'),
    ).not.toBeNull();
    expect(
      target.querySelector('a[href="/?category=Systems"]')?.textContent,
    ).toBe('Systems');
  });

  it('renders per-card Retry crawls inside feedCard across category and flat sort views and triggers retryFailedCrawls', async () => {
    const target = mountFeedsPage([
      {
        id: 'feed-crawl-err',
        url: 'https://crawl.example/rss.xml',
        title: 'Crawl Failure Dispatch',
        category: 'Tech',
        enabled: 1,
        error_count: 0,
        crawl_failure_count: 2,
        last_crawl_error: 'Publisher rate limited requests (HTTP 429)',
        health_status: 'healthy',
        unread_count: 3,
        saved_count: 0,
        visible_count: 6,
      },
    ]);

    expect(target.textContent).toContain(
      '2 failed crawls · Publisher rate limited requests (HTTP 429)',
    );
    const retryBtn = findButtonByText(target, 'Retry crawls');
    expect(retryBtn.getAttribute('aria-label')).toBe(
      'Retry crawls for Crawl Failure Dispatch',
    );
    retryBtn.click();
    await flushUi();

    expect(mocks.retryFailedCrawls).toHaveBeenCalledWith({
      feedId: 'feed-crawl-err',
    });
    expect(mocks.refreshAll).toHaveBeenCalledTimes(1);

    // Switch to flat Errors sort and verify feedCard still renders Retry crawls
    findButtonByText(target, 'Errors').click();
    await flushUi();

    expect(findButtonByText(target, 'Retry crawls')).not.toBeNull();
  });

  it('renders Credentials unreadable, Password unreadable, and Cookie unreadable warning badges on /feeds cards without Saved badges', async () => {
    const target = mountFeedsPage([
      {
        id: 'feed-unreadable-card',
        url: 'https://private.example/rss.xml',
        title: 'Encrypted Newsletter',
        category: 'Private',
        enabled: 1,
        error_count: 0,
        poll_suspended_reason: 'credentials_unreadable',
        last_error:
          'Stored feed credentials cannot be decrypted with current APP_SECRET',
        health_status: 'suspended',
        unread_count: 2,
        saved_count: 0,
        visible_count: 2,
        has_auth_password: false,
        auth_password_unreadable: true,
        has_cookie_header: false,
        cookie_header_unreadable: true,
      } as TestFeed,
    ]);

    expect(target.textContent).toContain('Credentials unreadable');
    expect(target.textContent).toContain('Password unreadable');
    expect(target.textContent).toContain('Cookie unreadable');
    expect(target.textContent).not.toContain('Saved ••••••••');
  });

  it('hydrates cached active and paused feeds when /feeds/__data.json returns offlineFallback: true while navigator.onLine is true', async () => {
    vi.stubGlobal('navigator', { userAgent: 'node', onLine: true });
    const target = document.getElementById('app') as HTMLElement;
    mountedInstance = svelteClient.mount(FeedsPageComponent, {
      target,
      props: {
        data: {
          feeds: [],
          userId: 'reader',
          offlineFallback: true,
        },
      },
      context: new Map<string, unknown>([
        ['openAddFeed', mocks.openAddFeed],
        [
          SHELL_FEED_STATE_CONTEXT_KEY,
          {
            getFeeds: () => [
              {
                id: 'feed-active-1',
                url: 'https://active.example/rss.xml',
                title: 'Active Engineering Blog',
                category: 'Engineering',
                enabled: 1,
                unread_count: 3,
              },
              {
                id: 'feed-paused-1',
                url: 'https://paused.example/rss.xml',
                title: 'Paused Archive Feed',
                category: 'Archive',
                enabled: 0,
                unread_count: 2,
              },
            ],
            getFeedCategories: () => ['Archive', 'Engineering'],
            getSavedSearches: () => [],
            getUserId: () => 'reader',
            getTotalFeeds: () => 2,
            getPausedFeeds: () => 1,
          },
        ],
      ]),
    });
    svelteClient.flushSync();
    await flushUi();

    expect(target.textContent).toContain('Active Engineering Blog');
    expect(target.textContent).toContain('Paused Archive Feed');

    // Filter to Paused status pill -> preserves paused feed
    findButtonByText(target, 'Paused (1)').click();
    await flushUi();
    expect(target.textContent).toContain('Paused Archive Feed');
    expect(target.textContent).not.toContain('Active Engineering Blog');
  });

  it('surfaces 30d cadence/read/hidden metrics, undated fallback, quiet backoff, Dormant filter batch Pause, and Volume/Noise/null-first Oldest post sorts', async () => {
    const now = Date.now();
    const dayMs = 24 * 60 * 60 * 1000;
    mocks.fetchWithCsrf.mockResolvedValue({
      ok: true,
      json: async () => ({ updated: 2 }),
    });

    const target = mountFeedsPage(
      sampleFeeds([
        {
          id: 'f-high-vol',
          url: 'https://highvol.example/rss',
          title: 'High Volume Wire',
          category: 'News',
          enabled: 1,
          error_count: 0,
          health_status: 'healthy',
          unread_count: 8,
          visible_count: 40,
          total_items: 40,
          last_published_at: now - 1 * dayMs,
          last_activity_at: now - 1 * dayMs,
          last_activity_undated: false,
          posts_30d: 60,
          posts_per_week: 14,
          read_count_30d: 12,
          hidden_count_30d: 6,
          hidden_rate_30d: 10,
          quiet_backoff_multiplier: 1,
        },
        {
          id: 'f-noisy-undated',
          url: 'https://noisy.example/rss',
          title: 'Noisy Undated Feed',
          category: 'Tech',
          enabled: 1,
          error_count: 0,
          health_status: 'healthy',
          unread_count: 3,
          visible_count: 10,
          total_items: 10,
          last_published_at: null,
          last_activity_at: now - 5 * dayMs,
          last_activity_undated: true,
          posts_30d: 10,
          posts_per_week: 2.3,
          read_count_30d: 1,
          hidden_count_30d: 8,
          hidden_rate_30d: 80,
          quiet_backoff_multiplier: 2,
          effective_poll_interval_mins: 60,
        },
        {
          id: 'f-dormant-zero',
          url: 'https://zero.example/rss',
          title: 'Zero Item Dormant',
          category: 'Archive',
          enabled: 1,
          error_count: 0,
          health_status: 'dormant',
          is_dormant: true,
          unread_count: 0,
          visible_count: 0,
          total_items: 0,
          last_published_at: null,
          last_activity_at: null,
          last_activity_undated: false,
          posts_30d: 0,
          posts_per_week: 0,
          read_count_30d: 0,
          hidden_count_30d: 0,
          hidden_rate_30d: null as unknown as undefined,
          quiet_backoff_multiplier: 4,
          effective_poll_interval_mins: 120,
        },
        {
          id: 'f-dormant-old',
          url: 'https://old.example/rss',
          title: 'Ancient Essay Dormant',
          category: 'Essays',
          enabled: 1,
          error_count: 0,
          health_status: 'dormant',
          is_dormant: true,
          unread_count: 0,
          visible_count: 4,
          total_items: 4,
          last_published_at: now - 150 * dayMs,
          last_activity_at: now - 150 * dayMs,
          last_activity_undated: false,
          posts_30d: 0,
          posts_per_week: 0,
          read_count_30d: 0,
          hidden_count_30d: 0,
          quiet_backoff_multiplier: 2,
          effective_poll_interval_mins: 60,
        },
      ]),
    );
    await flushUi();

    // Verify 30d metrics, undated fallback, Dormant badge, and quiet-poll backoff badges render
    expect(target.textContent).toContain('30d: 14/wk · 12 read · 10% hidden');
    expect(target.textContent).toContain('30d: 2.3/wk · 1 read · 80% hidden');
    expect(target.textContent).toContain('(undated)');
    expect(target.textContent).toContain('2x quiet backoff');
    expect(target.textContent).toContain('4x quiet backoff');
    expect(target.textContent).toContain('Dormant (2)');

    const cardTitlesInOrder = () =>
      Array.from(target.querySelectorAll('h3')).map((el) =>
        el.textContent?.trim(),
      );

    // Null-first Oldest post sort: zero-item feed comes before 150d-old, 5d-old (undated), and 1d-old feeds
    findButtonByText(target, 'Oldest post').click();
    await flushUi();
    expect(cardTitlesInOrder()).toEqual([
      'Zero Item Dormant',
      'Ancient Essay Dormant',
      'Noisy Undated Feed',
      'High Volume Wire',
    ]);

    // Volume sort: descending posts_per_week
    findButtonByText(target, 'Volume').click();
    await flushUi();
    expect(cardTitlesInOrder().slice(0, 2)).toEqual([
      'High Volume Wire',
      'Noisy Undated Feed',
    ]);

    // Noise sort: descending hidden_rate_30d
    findButtonByText(target, 'Noise').click();
    await flushUi();
    expect(cardTitlesInOrder().slice(0, 2)).toEqual([
      'Noisy Undated Feed',
      'High Volume Wire',
    ]);

    // Dormant filter + 2-click Select shown -> Pause
    findButtonByText(target, 'Dormant (2)').click();
    await flushUi();
    expect(cardTitlesInOrder()).toEqual([
      'Ancient Essay Dormant',
      'Zero Item Dormant',
    ]);

    findButtonByText(target, 'Select shown').click();
    await flushUi();
    findButtonByText(target, 'Pause').click();
    await flushUi();

    expect(mocks.fetchWithCsrf).toHaveBeenCalledWith(
      '/api/feeds/batch',
      expect.objectContaining({ method: 'POST' }),
    );
    const batchCall = mocks.fetchWithCsrf.mock.calls.find(
      (call) => call[0] === '/api/feeds/batch',
    );
    const parsedBatch = JSON.parse(
      (batchCall?.[1] as { body?: string })?.body ?? '{}',
    ) as { action: string; feedIds: string[] };
    expect(parsedBatch.action).toBe('disable');
    expect([...parsedBatch.feedIds].sort()).toEqual([
      'f-dormant-old',
      'f-dormant-zero',
    ]);
  });

  it('preserves offline shell fallback rendering when optional 30-day cadence, noise, and backoff fields are absent', async () => {
    vi.stubGlobal('navigator', { userAgent: 'node', onLine: false });
    const target = document.getElementById('app') as HTMLElement;
    mountedInstance = svelteClient.mount(FeedsPageComponent, {
      target,
      props: { data: { feeds: [] } },
      context: new Map<unknown, unknown>([
        ['openAddFeed', mocks.openAddFeed],
        [
          SHELL_FEED_STATE_CONTEXT_KEY,
          {
            getUserId: () => 'admin',
            getFeeds: () => [
              {
                id: 'offline-feed-1',
                title: 'Cached Offline Reader Feed',
                url: 'https://offline.example/rss.xml',
                icon_url: null,
                category: 'Offline',
                enabled: 1,
                unread_count: 3,
                error_count: 0,
                health_status: 'healthy',
              },
            ],
          },
        ],
      ]),
    });
    svelteClient.flushSync();
    await flushUi();

    const normalizedText = target.textContent?.replace(/\s+/g, ' ') ?? '';
    expect(normalizedText).toContain('Cached Offline Reader Feed');
    expect(normalizedText).toContain('Last post: None');
    expect(normalizedText).not.toContain('30d:');
    expect(normalizedText).not.toContain('quiet backoff');
    expect(normalizedText).not.toContain('NaN');
    expect(normalizedText).not.toContain('undefined');
  });

  it('previews affected saved searches in a confirmation dialog before ungrouping, restores focus on Escape/Cancel, and executes clear_category on Confirm', async () => {
    mocks.fetchWithCsrf = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        success: true,
        action: 'clear_category',
        updated: 2,
        category: '',
        feedIds: ['feed-1', 'feed-2'],
      }),
    });

    const target = document.getElementById('app') as HTMLElement;
    mountedInstance = svelteClient.mount(FeedsPageComponent, {
      target,
      props: {
        data: {
          feeds: sampleFeeds(),
          savedSearches: [
            {
              id: 's-multi',
              name: 'Tech Rust',
              query: 'rust category:Tech',
              sort: 'relevance' as const,
              pinned: true,
            },
            {
              id: 's-pure',
              name: 'Pure Tech',
              query: 'category:Tech',
              sort: 'recent' as const,
              pinned: true,
            },
          ],
        },
      },
      context: new Map([['openAddFeed', mocks.openAddFeed]]),
    });
    svelteClient.flushSync();
    await flushUi();

    const ungroupBtn = target.querySelector(
      '[aria-label="Ungroup Tech"]',
    ) as HTMLButtonElement;
    expect(ungroupBtn).not.toBeNull();
    ungroupBtn.focus();
    ungroupBtn.click();
    await flushUi();

    // Batch API should not have been called yet
    expect(mocks.fetchWithCsrf).not.toHaveBeenCalled();

    const dialog = target.querySelector('[role="alertdialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain('Confirm ungrouping Tech');
    expect(dialog?.textContent).toContain('"Tech Rust" → rust');
    expect(dialog?.textContent).toContain('"Pure Tech"');

    // Escape closes dialog and restores focus to Ungroup Tech button
    dispatchEscape();
    await flushUi();
    expect(target.querySelector('[role="alertdialog"]')).toBeNull();
    expect(document.activeElement).toBe(ungroupBtn);

    // Reopen and confirm ungroup
    ungroupBtn.click();
    await flushUi();
    const confirmBtn = findButtonByText(target, 'Confirm ungroup');
    confirmBtn.click();
    await flushUi();

    expect(mocks.fetchWithCsrf).toHaveBeenCalledWith(
      '/api/feeds/batch',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          action: 'clear_category',
          category: 'Tech',
        }),
      }),
    );
    expect(target.querySelector('[role="alertdialog"]')).toBeNull();
    expect(document.activeElement?.id).toBe('feeds-heading');
  });

  it('keeps category Rename and Ungroup controls accessible across Errors, Oldest post, and Last sync sorts', async () => {
    mocks.fetchWithCsrf = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        success: true,
        action: 'rename_category',
        updated: 2,
        category: 'Systems',
        feedIds: ['feed-1', 'feed-2'],
      }),
    });

    const target = mountFeedsPage(sampleFeeds());

    for (const sortLabel of ['Errors', 'Oldest post', 'Last sync']) {
      findButtonByText(target, sortLabel).click();
      await flushUi();

      expect(
        target.querySelector('section[aria-label="Categories"]'),
      ).not.toBeNull();
      expect(target.querySelector('[aria-label="Rename Tech"]')).not.toBeNull();
      expect(
        target.querySelector('[aria-label="Ungroup Tech"]'),
      ).not.toBeNull();
    }

    // Rename Tech -> Systems directly while in Last sync sort
    const renameBtn = target.querySelector(
      '[aria-label="Rename Tech"]',
    ) as HTMLButtonElement;
    renameBtn.click();
    await flushUi();

    const renameInput = target.querySelector(
      'input[aria-label="Category name for Tech"]',
    ) as HTMLInputElement;
    expect(renameInput).not.toBeNull();
    renameInput.value = 'Systems';
    renameInput.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();

    findButtonByText(target, 'Save').click();
    await flushUi();

    expect(mocks.fetchWithCsrf).toHaveBeenCalledWith(
      '/api/feeds/batch',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          action: 'rename_category',
          category: 'Tech',
          nextCategory: 'Systems',
        }),
      }),
    );
    expect(
      target.querySelector('[aria-label="Rename Systems"]'),
    ).not.toBeNull();
  });

  it('prevents Retry, Enable, and Pause bulk button conflicts across active, paused, error_limit, and config-suspended selections and renders OPML warnings', async () => {
    const target = mountFeedsPage([
      {
        id: 'feed-active',
        url: 'https://active.example/rss',
        title: 'Active Dispatch',
        category: 'Ops',
        enabled: 1,
        error_count: 0,
        unread_count: 1,
        visible_count: 1,
      },
      {
        id: 'feed-paused',
        url: 'https://paused.example/rss',
        title: 'Paused Dispatch',
        category: 'Ops',
        enabled: 0,
        error_count: 0,
        unread_count: 0,
        visible_count: 0,
      },
      {
        id: 'feed-err-limit',
        url: 'https://err.example/rss',
        title: 'Retryable Suspended Dispatch',
        category: 'Ops',
        enabled: 1,
        error_count: 5,
        poll_suspended_reason: 'error_limit',
        last_error: 'HTTP 503',
        unread_count: 0,
        visible_count: 1,
      },
      {
        id: 'feed-gone-410',
        url: 'https://gone.example/rss',
        title: 'Retired Dispatch',
        category: 'Ops',
        enabled: 1,
        error_count: 1,
        poll_suspended_reason: 'gone_410',
        last_error: 'HTTP 410 Gone',
        unread_count: 0,
        visible_count: 1,
      },
    ]);

    const checkboxFor = (label: string) =>
      target.querySelector(
        `input[type="checkbox"][aria-label="Select ${label}"]`,
      ) as HTMLInputElement;

    // 1. Retryable-suspended (error_limit): Retry + Pause enabled, Enable disabled (never conflicting)
    toggleCheckbox(checkboxFor('Retryable Suspended Dispatch'), true);
    await flushUi();
    const bulkRegion = () =>
      target.querySelector(
        '[role="region"][aria-label="Bulk feed actions"]',
      ) as HTMLElement;
    expect(
      findButtonByText(bulkRegion(), 'Retry').getAttribute('aria-disabled'),
    ).toBe('false');
    expect(
      findButtonByText(bulkRegion(), 'Enable').getAttribute('aria-disabled'),
    ).toBe('true');
    expect(
      findButtonByText(bulkRegion(), 'Pause').getAttribute('aria-disabled'),
    ).toBe('false');

    // 2. Config-suspended (gone_410): Retry disabled, Enable disabled, Pause enabled, settings recovery link shown
    toggleCheckbox(checkboxFor('Retryable Suspended Dispatch'), false);
    toggleCheckbox(checkboxFor('Retired Dispatch'), true);
    await flushUi();
    expect(
      findButtonByText(bulkRegion(), 'Retry').getAttribute('aria-disabled'),
    ).toBe('true');
    expect(
      findButtonByText(bulkRegion(), 'Enable').getAttribute('aria-disabled'),
    ).toBe('true');
    expect(
      findButtonByText(bulkRegion(), 'Pause').getAttribute('aria-disabled'),
    ).toBe('false');
    expect(
      bulkRegion().querySelector('a[href="/feeds/feed-gone-410?settings=1"]'),
    ).not.toBeNull();

    // 3. Paused: Enable enabled, Retry + Pause disabled
    toggleCheckbox(checkboxFor('Retired Dispatch'), false);
    toggleCheckbox(checkboxFor('Paused Dispatch'), true);
    await flushUi();
    expect(
      findButtonByText(bulkRegion(), 'Retry').getAttribute('aria-disabled'),
    ).toBe('true');
    expect(
      findButtonByText(bulkRegion(), 'Enable').getAttribute('aria-disabled'),
    ).toBe('false');
    expect(
      findButtonByText(bulkRegion(), 'Pause').getAttribute('aria-disabled'),
    ).toBe('true');

    // 4. OPML import renders stripped-selector warnings via shared OpmlImportSummary
    findButtonByText(target, 'Import OPML').click();
    await flushUi();
    const callOptions = mocks.importOpmlWithToasts.mock.calls.at(-1)?.[0] as {
      onResult?: (result: {
        imported: number;
        added: number;
        updated: number;
        unchanged: number;
        errors: string[];
        warnings?: string[];
      }) => void;
    };
    callOptions.onResult?.({
      imported: 1,
      added: 1,
      updated: 0,
      unchanged: 0,
      errors: [],
      warnings: [
        'Stripped invalid cssSelector on Active Dispatch: unsupported combinator',
      ],
    });
    await flushUi();
    expect(target.textContent).toContain(
      'Stripped invalid cssSelector on Active Dispatch: unsupported combinator',
    );
  });

  it('renders paused and suspended feeds offline from SHELL_FEED_STATE_CONTEXT_KEY with accurate statusCounts, lifecycle badges, and mobile Jump button', async () => {
    vi.stubGlobal('navigator', { userAgent: 'node', onLine: false });
    const openQuickJump = vi.fn();
    const target = document.getElementById('app') as HTMLElement;
    mountedInstance = svelteClient.mount(FeedsPageComponent, {
      target,
      props: { data: { feeds: [], userId: 'offline-admin' } },
      context: new Map<unknown, unknown>([
        ['openAddFeed', mocks.openAddFeed],
        ['openQuickJump', openQuickJump],
        [
          SHELL_FEED_STATE_CONTEXT_KEY,
          {
            getFeeds: () => [
              {
                id: 'f-migrated',
                url: 'https://new.example/rss.xml',
                title: 'Migrated Feed',
                category: 'Tech',
                enabled: 1,
                redirected_from_url: 'https://old.example/rss.xml',
                error_count: 0,
                last_fetch_status: 'success',
                unread_count: 3,
                saved_count: 0,
                visible_count: 5,
              },
              {
                id: 'f-reauth',
                url: 'https://private.example/rss.xml',
                title: 'Suspended Auth Feed',
                category: 'Tech',
                enabled: 1,
                poll_suspended_reason: 'auth_redirect',
                error_count: 1,
                last_error: 'Cross-origin redirect requires authorization',
                unread_count: 1,
                saved_count: 0,
                visible_count: 2,
              },
              {
                id: 'f-errored',
                url: 'https://flaky.example/rss.xml',
                title: 'Flaky Active Feed',
                category: 'News',
                enabled: 1,
                error_count: 3,
                last_fetch_status: 'error',
                last_error: 'HTTP 502 Bad Gateway',
                unread_count: 0,
                saved_count: 0,
                visible_count: 1,
              },
              {
                id: 'f-retired',
                url: 'https://gone.example/rss.xml',
                title: 'Retired Feed',
                category: 'Archive',
                enabled: 1,
                poll_suspended_reason: 'gone_410',
                last_http_status: 410,
                error_count: 0,
                unread_count: 0,
                saved_count: 2,
                visible_count: 2,
              },
              {
                id: 'f-autopaused',
                url: 'https://dead.example/rss.xml',
                title: 'Auto Paused Feed',
                category: 'Archive',
                enabled: 1,
                poll_suspended_reason: 'error_threshold',
                error_count: 12,
                last_error: 'Repeated upstream timeouts',
                unread_count: 0,
                saved_count: 0,
                visible_count: 1,
              },
              {
                id: 'f-manual-paused',
                url: 'https://paused.example/rss.xml',
                title: 'Manually Paused Feed',
                category: 'Archive',
                enabled: 0,
                error_count: 0,
                unread_count: 0,
                saved_count: 1,
                visible_count: 1,
              },
            ],
            getFeedCategories: () => ['Tech', 'News', 'Archive'],
            getSavedSearches: () => [],
            getUserId: () => 'offline-admin',
            getTotalFeeds: () => 6,
            getPausedFeeds: () => 1,
          },
        ],
      ]),
    });
    svelteClient.flushSync();
    await flushUi();

    // Verify statusCounts: All (6), Active (2), Suspended (3), Paused (1), Errored (1)
    expect(findButtonByText(target, 'All (6)')).toBeDefined();
    expect(findButtonByText(target, 'Active (2)')).toBeDefined();
    expect(findButtonByText(target, 'Suspended (3)')).toBeDefined();
    expect(findButtonByText(target, 'Paused (1)')).toBeDefined();
    expect(findButtonByText(target, 'Errored (1)')).toBeDefined();

    // Verify lifecycle, suspension, paused, and redirect badges
    expect(target.textContent).toContain('Migrated from old.example');
    expect(target.textContent).toContain('Reauth needed');
    expect(target.textContent).toContain('Retired (410)');
    expect(target.textContent).toContain('Auto-paused');
    expect(target.textContent).toContain('Manually Paused Feed');

    // Verify mobile Jump button in StreamHeader invokes openQuickJump
    const jumpBtn = target.querySelector<HTMLButtonElement>(
      '[data-quick-jump-trigger]',
    );
    expect(jumpBtn).not.toBeNull();
    jumpBtn!.click();
    expect(openQuickJump).toHaveBeenCalledTimes(1);
  });
  it('displays per-outline OPML warnings inside OpmlImportSummary, imports remote OPML URLs inline, and supports inline + bulk Export OPML filters on /feeds', async () => {
    const target = mountFeedsPage([
      {
        id: 'feed-active-tech',
        url: 'https://tech.example/rss.xml',
        title: 'Tech Active',
        category: 'Tech',
        enabled: 1,
        error_count: 0,
        health_status: 'healthy',
        unread_count: 4,
        saved_count: 0,
        visible_count: 10,
      },
      {
        id: 'feed-paused-tech',
        url: 'https://paused.example/rss.xml',
        title: 'Tech Paused',
        category: 'Tech',
        enabled: 0,
        error_count: 0,
        health_status: 'disabled',
        unread_count: 0,
        saved_count: 0,
        visible_count: 2,
      },
      {
        id: 'feed-410-news',
        url: 'https://retired.example/rss.xml',
        title: 'Retired News',
        category: 'News',
        enabled: 1,
        poll_suspended_reason: 'gone_410',
        error_count: 1,
        health_status: 'suspended',
        unread_count: 1,
        saved_count: 0,
        visible_count: 3,
      } as TestFeed,
    ]);

    // 1. Inline remote OPML URL submission surfaces invalid fmmCssSelector warning via OpmlImportSummary.svelte
    const urlInput = document.getElementById(
      'feeds-remote-opml-url',
    ) as HTMLInputElement;
    expect(urlInput).not.toBeNull();
    urlInput.value = 'https://example.org/team-feeds.opml';
    urlInput.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();

    const importUrlBtn = findButtonByText(target, 'Import URL');
    expect(importUrlBtn.getAttribute('aria-disabled')).not.toBe('true');
    importUrlBtn.click();
    await flushUi();

    expect(mocks.importOpmlUrlWithToasts).toHaveBeenCalledTimes(1);
    expect(mocks.importOpmlUrlWithToasts.mock.calls[0]?.[0]).toBe(
      'https://example.org/team-feeds.opml',
    );
    const remoteCallOpts = mocks.importOpmlUrlWithToasts.mock.calls[0]?.[1] as {
      onStart?: () => void;
      onResult?: (res: {
        imported: number;
        added: number;
        updated: number;
        unchanged: number;
        errors: string[];
        warnings?: string[];
      }) => void;
    };
    remoteCallOpts.onStart?.();
    remoteCallOpts.onResult?.({
      imported: 1,
      added: 1,
      updated: 0,
      unchanged: 0,
      errors: [],
      warnings: [
        'Ignored invalid fmmCssSelector "div[" on https://tech.example/rss.xml; imported subscription without custom selector.',
      ],
    });
    await flushUi();

    expect(target.textContent).toContain('OPML import summary');
    expect(target.textContent).toContain(
      'Ignored invalid fmmCssSelector "div[" on https://tech.example/rss.xml',
    );
    findButtonByText(target, 'Dismiss').click();
    await flushUi();

    // 2. Inline Export OPML menu exposes Active only, All subscriptions, and category filters in <= 2 clicks
    const exportTrigger = document.getElementById(
      'feeds-export-opml-trigger',
    ) as HTMLButtonElement;
    expect(exportTrigger).not.toBeNull();
    expect(exportTrigger.getAttribute('aria-expanded')).toBe('false');
    exportTrigger.click();
    await flushUi();

    expect(exportTrigger.getAttribute('aria-expanded')).toBe('true');
    const exportMenu = document.getElementById('feeds-export-opml-menu');
    expect(exportMenu).not.toBeNull();
    const menuHrefs = Array.from(exportMenu!.querySelectorAll('a')).map((a) =>
      a.getAttribute('href'),
    );
    expect(menuHrefs).toContain('/api/opml/export?status=active');
    expect(menuHrefs).toContain('/api/opml/export?status=all');
    expect(menuHrefs).toContain('/api/opml/export?status=active&category=Tech');

    // Pressing Escape closes the menu and restores focus to Export OPML trigger
    dispatchEscape(exportMenu!);
    await flushUi();
    expect(document.getElementById('feeds-export-opml-menu')).toBeNull();
    expect(document.activeElement).toBe(exportTrigger);

    // 3. Selecting feeds exposes Export OPML in bulk selection actions
    findButtonByText(target, 'Select shown').click();
    await flushUi();

    const bulkRegion = target.querySelector('[aria-label="Bulk feed actions"]');
    expect(bulkRegion).not.toBeNull();
    const bulkExportLink = Array.from(bulkRegion!.querySelectorAll('a')).find(
      (a) => a.textContent?.trim() === 'Export OPML',
    );
    expect(bulkExportLink).not.toBeUndefined();
    expect(bulkExportLink?.getAttribute('href')).toBe(
      '/api/opml/export?status=active&id=feed-active-tech&id=feed-paused-tech&id=feed-410-news',
    );
  });

  it('blocks batch and single-feed category mutations while offline and prevents concurrent batch actions while category save is pending', async () => {
    const target = mountFeedsPage([
      {
        id: 'feed-1',
        url: 'https://alpha.example/rss.xml',
        title: 'Alpha Feed',
        category: 'Tech',
        enabled: true,
        error_count: 0,
        unread_count: 2,
        visible_count: 2,
      },
    ]);
    await flushUi();

    const originalOnLine = navigator.onLine;
    Object.defineProperty(navigator, 'onLine', {
      configurable: true,
      get: () => false,
    });

    try {
      // 1. Offline single-feed category edit is blocked without network call and restores focus
      const editBtn = document.getElementById(
        'feed-edit-category-feed-1',
      ) as HTMLButtonElement;
      editBtn.click();
      await flushUi();

      const catInput = document.getElementById(
        'feed-category-input-feed-1',
      ) as HTMLInputElement;
      catInput.focus();
      catInput.value = 'Security';
      catInput.dispatchEvent(new Event('input', { bubbles: true }));
      await flushUi();

      catInput
        .closest('form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        );
      await flushUi();

      expect(mocks.fetchWithCsrf).not.toHaveBeenCalled();
      expect(mocks.addToast).toHaveBeenCalledWith(
        'Cannot update category while offline. Reconnect and try again.',
        'error',
      );
      expect(document.activeElement).toBe(catInput);

      // Cancel inline edit so we can test offline batch action
      findButtonByText(catInput.closest('form')!, 'Cancel').click();
      await flushUi();

      // 2. Offline batch action is blocked without network call and preserves selection
      findButtonByText(target, 'Select shown').click();
      await flushUi();
      const bulkRegion = target.querySelector(
        '[aria-label="Bulk feed actions"]',
      ) as HTMLElement;
      const pauseBtn = findButtonByText(bulkRegion, 'Pause');
      pauseBtn.focus();
      pauseBtn.click();
      await flushUi();

      expect(mocks.fetchWithCsrf).not.toHaveBeenCalled();
      expect(mocks.addToast).toHaveBeenCalledWith(
        'Cannot update feeds while offline. Reconnect and try again.',
        'error',
      );
      expect(document.activeElement).toBe(pauseBtn);
    } finally {
      Object.defineProperty(navigator, 'onLine', {
        configurable: true,
        get: () => originalOnLine,
      });
    }

    // 3. Concurrent batch action is blocked while a single-feed category save is in flight
    let resolvePatch!: (value: unknown) => void;
    mocks.fetchWithCsrf.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolvePatch = resolve;
        }),
    );

    const editBtn = document.getElementById(
      'feed-edit-category-feed-1',
    ) as HTMLButtonElement;
    editBtn.click();
    await flushUi();
    const catInput = document.getElementById(
      'feed-category-input-feed-1',
    ) as HTMLInputElement;
    catInput.value = 'Engineering';
    catInput.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();

    catInput
      .closest('form')!
      .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await flushUi();
    expect(mocks.fetchWithCsrf).toHaveBeenCalledTimes(1);

    // Attempt batch Pause while savingCategory is true -> must be ignored
    const bulkRegion = target.querySelector(
      '[aria-label="Bulk feed actions"]',
    ) as HTMLElement;
    findButtonByText(bulkRegion, 'Pause').click();
    await flushUi();
    expect(mocks.fetchWithCsrf).toHaveBeenCalledTimes(1);

    resolvePatch({
      ok: true,
      status: 200,
      json: async () => ({ success: true }),
    });
    await flushUi();
  });
});
