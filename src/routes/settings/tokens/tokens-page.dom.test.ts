import { flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  setInputValue,
  setupDomTestEnv,
  type DomTestEnv,
} from '#lib/test-utils/dom.ts';
import { createReactiveBox } from '#lib/test-utils/reactive-props.svelte.ts';

type TokenFixture = {
  id: string;
  name: string;
  tokenPrefix: string;
  scope: 'feeds' | 'api';
  lastUsedAt: number | null;
  createdAt: number;
};

type SavedSearchFixture = {
  id: string;
  name: string;
  query: string;
  sort: 'recent' | 'oldest' | 'relevance';
};

type TokensPageData = {
  tokens: TokenFixture[];
  categories: string[];
  savedSearches: SavedSearchFixture[];
};

const mocks = vi.hoisted(() => ({
  refreshAll: vi.fn(async () => undefined),
  fetchWithCsrf: vi.fn(),
  addToast: vi.fn(),
  pageUrlGetter: () => new URL('http://localhost/settings/tokens'),
}));

vi.mock('svelte/transition', () => ({
  fly: () => ({ duration: 0 }),
}));

vi.mock('$app/navigation', () => ({
  refreshAll: () => mocks.refreshAll(),
}));

vi.mock('$app/state', () => ({
  page: {
    get url() {
      return mocks.pageUrlGetter();
    },
  },
}));

vi.mock('#lib/client/csrf.ts', () => ({
  fetchWithCsrf: (...args: unknown[]) => mocks.fetchWithCsrf(...args),
}));

vi.mock('#lib/stores/toast.svelte.ts', () => ({
  addToast: (...args: unknown[]) => mocks.addToast(...args),
}));

import TokensPage from './+page.svelte';

function setSelectValue(select: HTMLSelectElement, value: string): void {
  const options = Array.from(select.querySelectorAll('option'));
  for (const option of options) {
    option.selected = false;
  }
  const match = options.find((option) => option.value === value);
  if (match) {
    match.selected = true;
  }
  select.dispatchEvent(new Event('change', { bubbles: true }));
}

describe('/settings/tokens Feed URL Builder, revocation, query sync, and focus parity', () => {
  let domEnv: DomTestEnv;
  let mounted: Record<string, unknown> | null = null;
  let pageUrlBox: { current: URL };
  let dataBox: { current: TokensPageData };
  let writeTextMock: ReturnType<typeof vi.fn>;

  function mountPage(
    initialUrl = 'http://localhost/settings/tokens',
    initialData: Partial<TokensPageData> = {},
  ) {
    pageUrlBox = createReactiveBox(new URL(initialUrl));
    mocks.pageUrlGetter = () => pageUrlBox.current;
    dataBox = createReactiveBox<TokensPageData>({
      tokens: initialData.tokens ?? [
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
          name: 'Raycast Digest',
          tokenPrefix: 'fmm_efgh5678',
          scope: 'api',
          lastUsedAt: 1_710_050_000_000,
          createdAt: 1_710_000_000_000,
        },
      ],
      categories: initialData.categories ?? ['AI Research', 'Systems'],
      savedSearches: initialData.savedSearches ?? [
        {
          id: 'ss-1',
          name: 'Kernel Releases',
          query: 'linux kernel',
          sort: 'recent',
        },
      ],
    });

    mounted = mount(TokensPage, {
      target: domEnv.container,
      props: {
        get data() {
          return dataBox.current;
        },
      },
    });
    flushSync();
  }

  beforeEach(() => {
    domEnv = setupDomTestEnv();
    mocks.refreshAll.mockReset();
    mocks.refreshAll.mockImplementation(async () => undefined);
    mocks.fetchWithCsrf.mockReset();
    mocks.addToast.mockReset();

    writeTextMock = vi.fn(async () => undefined);
    Object.defineProperty(globalThis.navigator, 'clipboard', {
      configurable: true,
      writable: true,
      value: { writeText: writeTextMock },
    });
  });

  afterEach(async () => {
    if (mounted) {
      await unmount(mounted);
      mounted = null;
    }
    domEnv.cleanup();
  });

  it('blocks copying unauthenticated or incomplete URLs without fabricating Tech or is:saved', async () => {
    mountPage('http://localhost/settings/tokens?stream=category', {
      categories: [],
      savedSearches: [],
    });

    const urlInput = domEnv.document.getElementById(
      'builder-feed-url',
    ) as HTMLInputElement;
    const copyBtn = domEnv.container.querySelector(
      '[data-builder-copy-url]',
    ) as HTMLButtonElement;
    const statusEl = domEnv.document.getElementById('builder-url-status');

    // Empty category + empty token -> no 'Tech', copy disabled
    expect(urlInput.value).toBe('http://localhost/syndication/category.rss');
    expect(urlInput.value).not.toContain('Tech');
    expect(copyBtn.getAttribute('aria-disabled')).toBe('true');
    expect(copyBtn.getAttribute('aria-describedby')).toBe('builder-url-status');
    expect(statusEl?.textContent).toContain('category name');
    expect(statusEl?.textContent).toContain('read token secret');

    copyBtn.click();
    await tick();
    expect(writeTextMock).not.toHaveBeenCalled();
    expect(mocks.addToast).not.toHaveBeenCalled();

    // Enter token but leave category empty -> still blocked
    const tokenInput = domEnv.document.getElementById(
      'builder-token',
    ) as HTMLInputElement;
    setInputValue(tokenInput, 'fmm_secret_123456');
    flushSync();
    expect(copyBtn.getAttribute('aria-disabled')).toBe('true');
    copyBtn.click();
    await tick();
    expect(writeTextMock).not.toHaveBeenCalled();

    // Switch to Search -> Saved Search mode (empty) -> no 'is:saved', blocked
    const streamSelect = domEnv.document.getElementById(
      'builder-stream',
    ) as HTMLSelectElement;
    setSelectValue(streamSelect, 'search');
    flushSync();

    // With savedSearches empty, default search mode is 'query' with empty query
    expect(urlInput.value).toBe(
      'http://localhost/syndication/search.rss?sort=recent&token=••••••••',
    );
    expect(copyBtn.getAttribute('aria-disabled')).toBe('true');
    expect(statusEl?.textContent).toContain('search query');

    // Switch explicitly to Saved search mode -> still no 'is:saved', blocked
    const savedModeBtn = Array.from(
      domEnv.container.querySelectorAll('button'),
    ).find(
      (b) => b.textContent?.trim() === 'Saved search',
    ) as HTMLButtonElement;
    savedModeBtn.click();
    flushSync();
    expect(urlInput.value).not.toContain('is:saved');
    expect(copyBtn.getAttribute('aria-disabled')).toBe('true');
    expect(statusEl?.textContent).toContain('saved search');

    copyBtn.click();
    await tick();
    expect(writeTextMock).not.toHaveBeenCalled();
  });

  it('masks ?token= by default, toggles Show/Hide, and copies the full authenticated URL', async () => {
    mountPage(
      'http://localhost/settings/tokens?stream=category&category=Systems',
    );

    const tokenInput = domEnv.document.getElementById(
      'builder-token',
    ) as HTMLInputElement;
    const urlInput = domEnv.document.getElementById(
      'builder-feed-url',
    ) as HTMLInputElement;
    const toggleBtn = domEnv.container.querySelector(
      '[data-builder-toggle-secret]',
    ) as HTMLButtonElement;
    const copyBtn = domEnv.container.querySelector(
      '[data-builder-copy-url]',
    ) as HTMLButtonElement;

    const secret = 'fmm_abcd1234_real_secret';
    setInputValue(tokenInput, secret);
    flushSync();

    expect(copyBtn.getAttribute('aria-disabled')).toBe('false');
    expect(toggleBtn.getAttribute('aria-disabled')).toBe('false');
    expect(toggleBtn.textContent?.trim()).toBe('Show');
    expect(urlInput.value).toBe(
      'http://localhost/syndication/category.rss?category=Systems&token=••••••••',
    );
    expect(urlInput.value).not.toContain(secret);

    // Clicking Copy while masked copies the full authenticated URL
    copyBtn.click();
    await tick();
    expect(writeTextMock).toHaveBeenCalledWith(
      `http://localhost/syndication/category.rss?category=Systems&token=${secret}`,
    );
    expect(mocks.addToast).toHaveBeenCalledWith(
      'Copied outbound feed URL to clipboard',
      'success',
    );

    // Clicking Show reveals the cleartext token
    toggleBtn.click();
    flushSync();
    expect(toggleBtn.textContent?.trim()).toBe('Hide');
    expect(toggleBtn.getAttribute('aria-pressed')).toBe('true');
    expect(urlInput.value).toBe(
      `http://localhost/syndication/category.rss?category=Systems&token=${secret}`,
    );

    // Clicking Hide masks it again
    toggleBtn.click();
    flushSync();
    expect(toggleBtn.textContent?.trim()).toBe('Show');
    expect(toggleBtn.getAttribute('aria-pressed')).toBe('false');
    expect(urlInput.value).toBe(
      'http://localhost/syndication/category.rss?category=Systems&token=••••••••',
    );
  });

  it('clears builderToken when revoking a token even after dismissing the one-time secret banner', async () => {
    const createdSecret = 'fmm_newtoken_9876543210';
    const createdRecord: TokenFixture = {
      id: 'tok-new',
      name: 'Fresh Reader',
      tokenPrefix: 'fmm_newtoken',
      scope: 'feeds',
      lastUsedAt: null,
      createdAt: 1_710_100_000_000,
    };

    mocks.fetchWithCsrf.mockImplementation(
      async (url: string, init?: RequestInit) => {
        if (url === '/api/tokens' && init?.method === 'POST') {
          return new Response(
            JSON.stringify({ token: createdRecord, secret: createdSecret }),
            { status: 201, headers: { 'content-type': 'application/json' } },
          );
        }
        if (url === '/api/tokens/tok-new' && init?.method === 'DELETE') {
          return new Response(JSON.stringify({ success: true }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ error: 'unexpected' }), {
          status: 500,
        });
      },
    );

    mocks.refreshAll.mockImplementation(async () => {
      if (!dataBox.current.tokens.some((t) => t.id === 'tok-new')) {
        dataBox.current = {
          ...dataBox.current,
          tokens: [createdRecord, ...dataBox.current.tokens],
        };
      } else {
        dataBox.current = {
          ...dataBox.current,
          tokens: dataBox.current.tokens.filter((t) => t.id !== 'tok-new'),
        };
      }
      flushSync();
    });

    mountPage('http://localhost/settings/tokens?stream=saved');

    // Create token
    const nameInput = domEnv.document.getElementById(
      'token-name',
    ) as HTMLInputElement;
    setInputValue(nameInput, 'Fresh Reader');
    const createBtn = domEnv.document.getElementById(
      'token-create-submit',
    ) as HTMLButtonElement;
    createBtn.focus();
    createBtn.click();
    await tick();
    await new Promise((r) => setTimeout(r, 0));
    flushSync();

    const tokenInput = domEnv.document.getElementById(
      'builder-token',
    ) as HTMLInputElement;
    const urlInput = domEnv.document.getElementById(
      'builder-feed-url',
    ) as HTMLInputElement;
    const copyBtn = domEnv.container.querySelector(
      '[data-builder-copy-url]',
    ) as HTMLButtonElement;

    expect(tokenInput.value).toBe(createdSecret);
    expect(urlInput.value).toBe(
      'http://localhost/syndication/saved.rss?token=••••••••',
    );
    expect(copyBtn.getAttribute('aria-disabled')).toBe('false');

    // Dismiss one-time secret banner
    const dismissBtn = Array.from(
      domEnv.container.querySelectorAll('button'),
    ).find((b) => b.textContent?.trim() === 'Dismiss') as HTMLButtonElement;
    expect(dismissBtn).toBeDefined();
    dismissBtn.click();
    flushSync();
    expect(
      domEnv.document.getElementById('created-token-secret-heading'),
    ).toBeNull();
    // Builder still holds the token until revoked
    expect(tokenInput.value).toBe(createdSecret);

    // Revoke the newly created token
    const revokeBtn = domEnv.container.querySelector(
      '[data-token-revoke="tok-new"]',
    ) as HTMLButtonElement;
    revokeBtn.focus();
    revokeBtn.click();
    await tick();
    flushSync();

    const confirmBtn = domEnv.container.querySelector(
      '[data-token-confirm-revoke="tok-new"]',
    ) as HTMLButtonElement;
    confirmBtn.click();
    await tick();
    await new Promise((r) => setTimeout(r, 0));
    flushSync();

    // builderToken is cleared and preview returns to unauthenticated state
    expect(tokenInput.value).toBe('');
    expect(urlInput.value).toBe('http://localhost/syndication/saved.rss');
    expect(copyBtn.getAttribute('aria-disabled')).toBe('true');
  });

  it('clears manually pasted builderToken matching a revoked token prefix', async () => {
    mocks.fetchWithCsrf.mockResolvedValueOnce(
      new Response(JSON.stringify({ success: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );

    mountPage('http://localhost/settings/tokens?stream=saved');

    const tokenInput = domEnv.document.getElementById(
      'builder-token',
    ) as HTMLInputElement;
    setInputValue(tokenInput, 'fmm_abcd1234_manual_paste');
    flushSync();

    const revokeBtn = domEnv.container.querySelector(
      '[data-token-revoke="tok-1"]',
    ) as HTMLButtonElement;
    revokeBtn.click();
    await tick();
    flushSync();

    const confirmBtn = domEnv.container.querySelector(
      '[data-token-confirm-revoke="tok-1"]',
    ) as HTMLButtonElement;
    confirmBtn.click();
    await tick();
    await new Promise((r) => setTimeout(r, 0));
    flushSync();

    expect(tokenInput.value).toBe('');
  });

  it('renders datalist#builder-category-options when Curated Stream is Weekly Digest / Briefing', () => {
    mountPage('http://localhost/settings/tokens?stream=saved', {
      categories: ['AI Research', 'Systems', 'Security'],
    });

    const streamSelect = domEnv.document.getElementById(
      'builder-stream',
    ) as HTMLSelectElement;
    setSelectValue(streamSelect, 'briefing');
    flushSync();

    const briefingCategoryInput = domEnv.document.getElementById(
      'builder-briefing-category',
    ) as HTMLInputElement;
    expect(briefingCategoryInput).not.toBeNull();
    expect(briefingCategoryInput.getAttribute('list')).toBe(
      'builder-category-options',
    );

    const datalist = domEnv.document.getElementById('builder-category-options');
    expect(datalist).not.toBeNull();
    const options = Array.from(datalist?.querySelectorAll('option') ?? []).map(
      (opt) => opt.getAttribute('value'),
    );
    expect(options).toEqual(['AI Research', 'Systems', 'Security']);
  });

  it('reactively syncs builder inputs on client-side query changes without overwriting manual edits on the same URL', () => {
    mountPage('http://localhost/settings/tokens?stream=saved');

    const streamSelect = domEnv.document.getElementById(
      'builder-stream',
    ) as HTMLSelectElement;
    const formatSelect = domEnv.document.getElementById(
      'builder-format',
    ) as HTMLSelectElement;
    const urlInput = domEnv.document.getElementById(
      'builder-feed-url',
    ) as HTMLInputElement;

    expect(streamSelect.value).toBe('saved');
    expect(formatSelect.value).toBe('rss');

    // Manual edit on the same URL
    setSelectValue(formatSelect, 'json');
    flushSync();
    expect(formatSelect.value).toBe('json');

    // Data refresh on the same URL must NOT overwrite manual edit
    dataBox.current = { ...dataBox.current };
    flushSync();
    expect(formatSelect.value).toBe('json');

    // Client-side navigation to a new query string updates selects immediately
    pageUrlBox.current = new URL(
      'http://localhost/settings/tokens?stream=search&format=atom&searchId=ss-1',
    );
    flushSync();

    expect(streamSelect.value).toBe('search');
    expect(formatSelect.value).toBe('atom');
    const savedSearchSelect = domEnv.document.getElementById(
      'builder-saved-search',
    ) as HTMLSelectElement;
    expect(savedSearchSelect.value).toBe('ss-1');
    expect(urlInput.value).toBe(
      'http://localhost/syndication/search/ss-1.atom',
    );
  });

  it('cancels inline revoke confirmation on Escape and preserves focus on failed create and revoke requests', async () => {
    mountPage('http://localhost/settings/tokens');

    // 1. Escape cancels inline revoke confirmation and restores focus to Revoke button
    const revokeBtn = domEnv.container.querySelector(
      '[data-token-revoke="tok-1"]',
    ) as HTMLButtonElement;
    revokeBtn.focus();
    revokeBtn.click();
    await tick();
    flushSync();

    const confirmBtn = domEnv.container.querySelector(
      '[data-token-confirm-revoke="tok-1"]',
    ) as HTMLButtonElement;
    expect(confirmBtn).not.toBeNull();
    expect(domEnv.document.activeElement).toBe(confirmBtn);

    confirmBtn.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      }),
    );
    await tick();
    flushSync();

    expect(
      domEnv.container.querySelector('[data-token-confirm-revoke="tok-1"]'),
    ).toBeNull();
    const restoredRevokeBtn = domEnv.container.querySelector(
      '[data-token-revoke="tok-1"]',
    ) as HTMLButtonElement;
    expect(domEnv.document.activeElement).toBe(restoredRevokeBtn);

    // 2. Failed revoke request preserves keyboard focus on Confirm revoke button
    mocks.fetchWithCsrf.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'Revoke failed' }), {
        status: 500,
        headers: { 'content-type': 'application/json' },
      }),
    );
    restoredRevokeBtn.click();
    await tick();
    flushSync();

    const confirmBtn2 = domEnv.container.querySelector(
      '[data-token-confirm-revoke="tok-1"]',
    ) as HTMLButtonElement;
    confirmBtn2.focus();
    confirmBtn2.click();
    await tick();
    await new Promise((r) => setTimeout(r, 0));
    flushSync();

    expect(domEnv.document.activeElement).toBe(confirmBtn2);
    expect(confirmBtn2.getAttribute('aria-disabled')).toBe('false');

    // 3. Failed create token request preserves keyboard focus on Create token button
    mocks.fetchWithCsrf.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'Server error' }), {
        status: 500,
        headers: { 'content-type': 'application/json' },
      }),
    );

    const nameInput = domEnv.document.getElementById(
      'token-name',
    ) as HTMLInputElement;
    setInputValue(nameInput, 'Broken Token');
    const createBtn = domEnv.document.getElementById(
      'token-create-submit',
    ) as HTMLButtonElement;
    createBtn.focus();
    createBtn.click();
    await tick();
    await new Promise((r) => setTimeout(r, 0));
    flushSync();

    expect(domEnv.document.activeElement).toBe(createBtn);
    expect(createBtn.getAttribute('aria-disabled')).toBe('false');
  });
});
