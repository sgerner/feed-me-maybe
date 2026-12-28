import { createRawSnippet } from 'svelte';
import { render } from 'svelte/server';
import { parseHTML } from 'linkedom';
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import {
  createTestDb,
  insertTestArticle,
  insertTestFeed,
  type TestDbHandle,
} from '#lib/server/db/test-db.ts';
import { hasExactVisibleLabelPrefix } from '#lib/utils/toggle-button.ts';

const mockPage = vi.hoisted(() => ({
  url: new URL('http://localhost/settings/tokens'),
  state: {},
  data: {
    userId: 'admin',
    sessionId: 'test-session',
    feeds: [],
    pinnedSearches: [],
    savedSearches: [],
    globalSettings: { articleOpenMode: 'app', hideOnOpen: false },
  } as Record<string, unknown>,
}));

vi.mock('$app/state', () => ({
  page: mockPage,
}));

vi.mock('$app/navigation', () => ({
  afterNavigate: vi.fn(),
  beforeNavigate: vi.fn(),
  goto: vi.fn(),
  invalidate: vi.fn(),
  invalidateAll: vi.fn(),
  refreshAll: vi.fn(),
  replaceState: vi.fn(),
}));

import SettingsLayout from '../../settings/+layout.svelte';
import TokensPage from '../../settings/tokens/+page.svelte';
import SavedPage from '../../saved/+page.svelte';
import SearchPage from '../../search/+page.svelte';
import HomePage from '../../+page.svelte';
import DigestPage from '../../digest/+page.svelte';

function renderDom(component: any, props: Record<string, unknown> = {}) {
  const { body } = render(component, { props });
  const { document } = parseHTML(
    `<!doctype html><html><body>${body}</body></html>`,
  );
  return document;
}

function assertAllVisibleLabelsMatchAccessibleNames(root: Document) {
  for (const el of root.querySelectorAll('button, a, summary')) {
    const ariaLabel = el.getAttribute('aria-label');
    if (!ariaLabel) continue;
    const clone = el.cloneNode(true) as HTMLElement;
    for (const hidden of clone.querySelectorAll('[aria-hidden="true"]')) {
      hidden.remove();
    }
    const visibleText = (clone.textContent ?? '').replace(/\s+/g, ' ').trim();
    if (!visibleText) continue;
    expect(
      hasExactVisibleLabelPrefix(ariaLabel, visibleText),
      `Expected aria-label "${ariaLabel}" to start with exact visible text "${visibleText}"`,
    ).toBe(true);
  }
}

describe('/api/tokens CRUD, /settings/tokens server load, and UI syndication views', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-tokens-api-');
  });

  beforeEach(() => {
    testDb.reset();
    mockPage.url = new URL('http://localhost/settings/tokens');
  });

  afterAll(() => {
    testDb.cleanup();
  });

  it('manages read tokens via /api/tokens and /api/tokens/[id] only for authenticated admin sessions', async () => {
    const tokensApi = await import('./+server');
    const tokenByIdApi = await import('./[id]/+server');

    // Unauthenticated rejected with 401
    const unauthGet = await tokensApi.GET({ locals: {} } as never);
    expect(unauthGet.status).toBe(401);

    // Read-token access rejected with 403
    const tokenAuthGet = await tokensApi.GET({
      locals: {
        readToken: {
          id: 't1',
          userId: 'admin',
          name: 'Tok',
          tokenPrefix: 'fmm_12345678',
          scope: 'api',
          lastUsedAt: null,
          createdAt: 1,
          source: 'bearer',
        },
      },
    } as never);
    expect(tokenAuthGet.status).toBe(403);

    // Invalid JSON body rejected with 400
    const badJsonPost = await tokensApi.POST({
      locals: { sessionId: 'sess-1', userId: 'admin' },
      request: new Request('http://localhost/api/tokens', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{invalid',
      }),
    } as never);
    expect(badJsonPost.status).toBe(400);

    // Invalid scope rejected with 400 + field
    const badScopePost = await tokensApi.POST({
      locals: { sessionId: 'sess-1', userId: 'admin' },
      request: new Request('http://localhost/api/tokens', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Test', scope: 'write' }),
      }),
    } as never);
    expect(badScopePost.status).toBe(400);
    expect(await badScopePost.json()).toMatchObject({ field: 'scope' });

    // Valid token creation returns one-time secret (201)
    const createRes = await tokensApi.POST({
      locals: { sessionId: 'sess-1', userId: 'admin' },
      request: new Request('http://localhost/api/tokens', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Raycast Digest', scope: 'api' }),
      }),
    } as never);
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      token: { id: string; name: string; tokenPrefix: string; scope: string };
      secret: string;
    };
    expect(created.secret.startsWith('fmm_')).toBe(true);
    expect(created.token.tokenPrefix).toBe(created.secret.slice(0, 12));
    expect(created.token.scope).toBe('api');

    // Listing omits secret and returns public metadata
    const listRes = await tokensApi.GET({
      locals: { sessionId: 'sess-1', userId: 'admin' },
    } as never);
    expect(listRes.status).toBe(200);
    const listedText = await listRes.text();
    expect(listedText).not.toContain(created.secret);
    const listed = JSON.parse(listedText) as {
      tokens: Array<{ id: string; name: string }>;
    };
    expect(listed.tokens).toHaveLength(1);

    // Revoke via DELETE /api/tokens/[id]
    const deleteRes = await tokenByIdApi.DELETE({
      locals: { sessionId: 'sess-1', userId: 'admin' },
      params: { id: created.token.id },
    } as never);
    expect(deleteRes.status).toBe(200);

    const deleteMissingRes = await tokenByIdApi.DELETE({
      locals: { sessionId: 'sess-1', userId: 'admin' },
      params: { id: created.token.id },
    } as never);
    expect(deleteMissingRes.status).toBe(404);
  });

  it('loads tokens, distinct feed categories, saved searches, and tags for /settings/tokens', async () => {
    const { load } = await import('../../settings/tokens/+page.server');
    const { addArticleTag } = await import('#lib/server/article-tags.ts');
    const { createReadToken } = await import('#lib/server/auth/tokens.ts');
    const { createSavedSearch } = await import('#lib/server/saved-searches.ts');

    const unauth = await load({ locals: {} } as never);
    expect(unauth).toEqual({
      tokens: [],
      categories: [],
      savedSearches: [],
      tags: [],
    });

    const now = Date.now();
    const sysFeedId = insertTestFeed(testDb.db, {
      id: 'f-sys',
      title: 'Sys',
      category: 'Systems',
      now,
    });
    insertTestFeed(testDb.db, {
      id: 'f-ai',
      title: 'AI',
      category: 'AI Research',
      now,
    });
    const taggedArticleId = insertTestArticle(testDb.db, {
      id: 'art-settings-tag-1',
      feedId: sysFeedId,
      title: 'Tagged Article for Settings Load',
      now,
    });
    addArticleTag(taggedArticleId, 'read-later', testDb.db, now);
    createSavedSearch({ name: 'Database Watch', query: 'sqlite' });
    const { token, secret } = createReadToken({
      name: 'Reeder Mac',
      scope: 'feeds',
    });

    const loaded = (await load({
      locals: { sessionId: 'sess-1' },
    } as never)) as {
      tokens: Array<{ id: string; name: string }>;
      categories: string[];
      savedSearches: Array<{ name: string; query: string }>;
      tags: Array<{ tag: string; normalizedTag: string; count: number }>;
    };

    expect(JSON.stringify(loaded)).not.toContain(secret);
    expect(loaded.tokens.map((t) => t.id)).toEqual([token.id]);
    expect(loaded.categories).toEqual(['AI Research', 'Systems']);
    expect(loaded.savedSearches).toMatchObject([
      { name: 'Database Watch', query: 'sqlite' },
    ]);
    expect(loaded.tags).toEqual([
      { tag: 'read-later', normalizedTag: 'read-later', count: 1 },
    ]);
  });

  it('preserves existing Settings tabs intact while adding Tokens and renders accessible controls on /settings/tokens, /saved, and /search', () => {
    const children = createRawSnippet(() => ({
      render: () => '<div>Settings content</div>',
    }));
    const navDoc = renderDom(SettingsLayout, { children });
    assertAllVisibleLabelsMatchAccessibleNames(navDoc);
    const tabs = Array.from(navDoc.querySelectorAll('nav a.settings-tab')).map(
      (a) => ({
        label: a.textContent?.trim(),
        href: a.getAttribute('href'),
      }),
    );
    expect(tabs).toEqual([
      { label: 'General', href: '/settings' },
      { label: 'AI', href: '/settings/ai' },
      { label: 'Memory', href: '/settings/memory' },
      { label: 'Webhooks', href: '/settings/webhooks' },
      { label: 'Tokens', href: '/settings/tokens' },
      { label: 'System', href: '/settings/status' },
    ]);

    // /settings/tokens SSR with preselected search stream & active tokens
    mockPage.url = new URL(
      'http://localhost/settings/tokens?stream=search&format=atom&searchId=ss-1',
    );
    const tokensDoc = renderDom(TokensPage, {
      data: {
        tokens: [
          {
            id: 'tok-1',
            name: 'NetNewsWire Mac',
            tokenPrefix: 'fmm_abcd1234',
            scope: 'feeds',
            lastUsedAt: null,
            createdAt: 1_710_000_000_000,
          },
          {
            id: 'tok-2',
            name: 'Automation Script',
            tokenPrefix: 'fmm_efgh5678',
            scope: 'api',
            lastUsedAt: 1_710_050_000_000,
            createdAt: 1_710_000_000_000,
          },
        ],
        categories: ['Systems'],
        savedSearches: [
          {
            id: 'ss-1',
            name: 'Kernel Releases',
            query: 'linux kernel',
            sort: 'recent',
          },
        ],
      },
    });
    assertAllVisibleLabelsMatchAccessibleNames(tokensDoc);
    expect(
      tokensDoc.querySelector('[data-token-last-used="tok-1"]')?.textContent,
    ).toContain('Never');
    expect(
      tokensDoc.querySelector('[data-builder-feed-url]')?.getAttribute('value'),
    ).toBe('http://localhost/syndication/search/ss-1.atom');
    expect(
      tokensDoc
        .querySelector('[data-copy-builder-feed-url]')
        ?.hasAttribute('disabled'),
    ).toBe(true);
    expect(
      tokensDoc
        .querySelector('[data-builder-token-status]')
        ?.getAttribute('data-builder-token-status'),
    ).toBe('required');
    expect(
      tokensDoc.querySelector('[data-create-and-attach-token]'),
    ).not.toBeNull();

    // /settings/tokens pre-fills saved unread + oldest filters
    mockPage.url = new URL(
      'http://localhost/settings/tokens?stream=saved&format=rss&unread=1&sort=oldest',
    );
    const savedBuilderDoc = renderDom(TokensPage, {
      data: {
        tokens: [],
        categories: ['Systems'],
        savedSearches: [],
      },
    });
    assertAllVisibleLabelsMatchAccessibleNames(savedBuilderDoc);
    expect(
      savedBuilderDoc
        .querySelector('[data-builder-feed-url]')
        ?.getAttribute('value'),
    ).toBe('http://localhost/syndication/saved.rss?unread=1&sort=oldest');

    // /saved renders Get feed URL handoff + amber callout bar and omits unauthenticated Copy feed URL
    mockPage.url = new URL('http://localhost/saved?unread=1&sort=oldest');
    const savedDoc = renderDom(SavedPage, {
      data: {
        articles: [],
        page: 1,
        totalPages: 1,
        totalArticles: 3,
        initialHasMore: false,
        nextCursor: null,
        unreadOnly: true,
        sort: 'oldest',
        snapshotAt: 1_710_000_000_000,
      },
    });
    assertAllVisibleLabelsMatchAccessibleNames(savedDoc);
    expect(savedDoc.querySelector('[data-copy-saved-feed]')).toBeNull();
    expect(
      savedDoc.querySelector('[data-get-saved-feed-url]')?.getAttribute('href'),
    ).toBe('/settings/tokens?stream=saved&format=rss&unread=1&sort=oldest');
    expect(
      savedDoc.querySelector('[data-saved-feed-token-callout]')?.textContent,
    ).toContain('Open Feed URL Builder');

    // /saved?inProgress=1&tag=read-later reflects the active tag in the feed link label
    mockPage.url = new URL(
      'http://localhost/saved?inProgress=1&tag=read-later',
    );
    const savedInProgressTaggedDoc = renderDom(SavedPage, {
      data: {
        articles: [],
        page: 1,
        totalPages: 1,
        totalArticles: 1,
        initialHasMore: false,
        nextCursor: null,
        unreadOnly: false,
        inProgressOnly: true,
        activeTag: 'read-later',
        sort: 'newest',
        snapshotAt: 1_710_000_000_000,
      },
    });
    assertAllVisibleLabelsMatchAccessibleNames(savedInProgressTaggedDoc);
    expect(
      savedInProgressTaggedDoc
        .querySelector('[data-get-saved-feed-url]')
        ?.textContent?.trim(),
    ).toBe('Saved #read-later feed URL');

    // /search renders Get feed URL links without unauthenticated copy buttons
    mockPage.url = new URL('http://localhost/search');
    mockPage.data.savedSearches = [
      {
        id: 'ss-rust',
        name: 'Rust Compilers',
        query: 'rustc',
        sort: 'relevance',
        pinned: true,
        unreadCount: 2,
        totalCount: 5,
      },
    ];
    const searchDoc = renderDom(SearchPage);
    assertAllVisibleLabelsMatchAccessibleNames(searchDoc);
    expect(searchDoc.querySelector('[data-copy-search-feed]')).toBeNull();
    expect(
      searchDoc
        .querySelector('[data-get-search-feed-url]')
        ?.textContent?.trim(),
    ).toBe('Get feed URL');
    const rowFeedLink = searchDoc.querySelector(
      '[data-saved-search-feed="ss-rust"]',
    );
    expect(rowFeedLink?.tagName).toBe('A');
    expect(rowFeedLink?.getAttribute('href')).toBe(
      '/settings/tokens?stream=search&format=rss&searchId=ss-rust',
    );
    expect(rowFeedLink?.getAttribute('aria-label')).toBe(
      'Get feed URL for Rust Compilers',
    );

    // Category views (/ and /inbox) render Get feed URL links carrying category, sort, and unread
    mockPage.url = new URL('http://localhost/?category=Systems&sort=oldest');
    const homeCategoryDoc = renderDom(HomePage, {
      data: {
        category: 'Systems',
        sort: 'oldest',
        articles: [],
        initialHasMore: false,
        nextCursor: null,
        page: 1,
        snapshotAt: 1_710_000_000_000,
      },
    });
    assertAllVisibleLabelsMatchAccessibleNames(homeCategoryDoc);
    expect(
      homeCategoryDoc
        .querySelector('[data-get-category-feed-url]')
        ?.getAttribute('href'),
    ).toBe('/settings/tokens?stream=category&category=Systems&sort=oldest');

    // Briefing (/digest) renders Get feed URL link carrying days and category
    mockPage.url = new URL('http://localhost/digest?days=14&category=Systems');
    const digestDoc = renderDom(DigestPage, {
      data: {
        windowDays: 14,
        category: 'Systems',
      },
    });
    assertAllVisibleLabelsMatchAccessibleNames(digestDoc);
    expect(
      digestDoc
        .querySelector('[data-get-briefing-feed-url]')
        ?.getAttribute('href'),
    ).toBe('/settings/tokens?stream=briefing&category=Systems&days=14');
  });
});
