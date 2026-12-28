import { mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setupDomTestEnv, type DomTestEnv } from '#lib/test-utils/dom.ts';
import { MAX_ARTICLE_TAG_LENGTH } from '#lib/article-tags.ts';
import { clearReaderSessionState } from '#lib/reader-queue.ts';
import { SESSION_FEED_TOKEN_STORAGE_KEY } from '#lib/syndication.ts';

async function flushDom(): Promise<void> {
  await tick();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await tick();
}

const mockState = vi.hoisted(() => ({
  url: new URL(
    'http://localhost/settings/tokens?stream=saved&format=rss&unread=1&sort=oldest',
  ),
  refreshAll: vi.fn(async () => undefined),
  addToast: vi.fn(),
  fetchWithCsrf: vi.fn(),
}));

vi.mock('$app/state', () => ({
  page: {
    get url() {
      return mockState.url;
    },
    state: {},
    data: { userId: 'admin', sessionId: 'sess-1' },
  },
}));

vi.mock('$app/navigation', () => ({
  refreshAll: mockState.refreshAll,
}));

vi.mock('#lib/client/csrf.ts', () => ({
  fetchWithCsrf: mockState.fetchWithCsrf,
}));

vi.mock('#lib/stores/toast.svelte.ts', () => ({
  addToast: mockState.addToast,
}));

import TokensPage from './+page.svelte';

class MemoryStorage implements Storage {
  private map = new Map<string, string>();

  get length(): number {
    return this.map.size;
  }

  clear(): void {
    this.map.clear();
  }

  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }

  key(index: number): string | null {
    return Array.from(this.map.keys())[index] ?? null;
  }

  removeItem(key: string): void {
    this.map.delete(key);
  }

  setItem(key: string, value: string): void {
    this.map.set(key, String(value));
  }
}

describe('Feed URL Builder interactive token minting, copy guard, and sessionStorage cleanup', () => {
  let dom: DomTestEnv;
  let storage: MemoryStorage;
  let mounted: ReturnType<typeof mount> | null = null;

  beforeEach(() => {
    dom = setupDomTestEnv();
    storage = new MemoryStorage();
    vi.stubGlobal('sessionStorage', storage);
    Object.defineProperty(dom.window, 'sessionStorage', {
      value: storage,
      configurable: true,
    });
    mockState.url = new URL(
      'http://localhost/settings/tokens?stream=saved&format=rss&unread=1&sort=oldest',
    );
    mockState.refreshAll.mockReset().mockResolvedValue(undefined);
    mockState.addToast.mockReset();
    mockState.fetchWithCsrf.mockReset();
  });

  afterEach(() => {
    if (mounted) {
      void unmount(mounted);
      mounted = null;
    }
    vi.unstubAllGlobals();
    dom.cleanup();
  });

  it('disables Copy feed URL until a feeds token is created inline or pasted, caches it in sessionStorage, and clears it on logout', async () => {
    const mintedSecret = 'fmm_live_builder_token_123456';
    mockState.fetchWithCsrf.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          secret: mintedSecret,
          token: {
            id: 'tok-inline-1',
            name: 'RSS Reader (Saved)',
            tokenPrefix: 'fmm_live_bui',
            scope: 'feeds',
            lastUsedAt: null,
            createdAt: 1_710_000_000_000,
          },
        }),
        { status: 201, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const target = dom.document.createElement('div');
    dom.document.body.appendChild(target);
    mounted = mount(TokensPage, {
      target,
      props: {
        data: {
          tokens: [],
          categories: ['Systems'],
          savedSearches: [],
        },
      },
    });
    await flushDom();

    const copyBtn = target.querySelector<HTMLButtonElement>(
      '[data-copy-builder-feed-url]',
    )!;
    const statusBadge = target.querySelector<HTMLElement>(
      '[data-builder-token-status]',
    )!;
    const urlInput = target.querySelector<HTMLInputElement>(
      '[data-builder-feed-url]',
    )!;
    const createAttachBtn = target.querySelector<HTMLButtonElement>(
      '[data-create-and-attach-token]',
    )!;

    expect(copyBtn.disabled).toBe(true);
    expect(statusBadge.getAttribute('data-builder-token-status')).toBe(
      'required',
    );
    expect(statusBadge.textContent?.trim()).toBe(
      'Token required for external readers',
    );
    expect(urlInput.value).toBe(
      'http://localhost/syndication/saved.rss?unread=1&sort=oldest',
    );

    // Click inline "Create and attach feeds token"
    createAttachBtn.click();
    await flushDom();
    await flushDom();

    expect(mockState.fetchWithCsrf).toHaveBeenCalledTimes(1);
    const [endpoint, init] = mockState.fetchWithCsrf.mock.calls[0] as [
      string,
      RequestInit,
    ];
    expect(endpoint).toBe('/api/tokens');
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toEqual({
      name: 'RSS Reader (Saved)',
      scope: 'feeds',
    });

    expect(copyBtn.disabled).toBe(false);
    expect(statusBadge.getAttribute('data-builder-token-status')).toBe(
      'attached',
    );
    expect(statusBadge.textContent?.trim()).toBe('Token attached');
    expect(urlInput.value).toBe(
      `http://localhost/syndication/saved.rss?unread=1&sort=oldest&token=${mintedSecret}`,
    );
    expect(storage.getItem(SESSION_FEED_TOKEN_STORAGE_KEY)).toBe(mintedSecret);

    // Logout cleanup clears sessionStorage cached token
    clearReaderSessionState(storage);
    expect(storage.getItem(SESSION_FEED_TOKEN_STORAGE_KEY)).toBeNull();
  });

  it('auto-hydrates builderToken from sessionStorage when already minted in this tab', async () => {
    const cachedSecret = 'fmm_cached_tab_token_999';
    storage.setItem(SESSION_FEED_TOKEN_STORAGE_KEY, cachedSecret);

    const target = dom.document.createElement('div');
    dom.document.body.appendChild(target);
    mounted = mount(TokensPage, {
      target,
      props: {
        data: {
          tokens: [],
          categories: ['Systems'],
          savedSearches: [],
        },
      },
    });
    await flushDom();

    const copyBtn = target.querySelector<HTMLButtonElement>(
      '[data-copy-builder-feed-url]',
    )!;
    const urlInput = target.querySelector<HTMLInputElement>(
      '[data-builder-feed-url]',
    )!;
    expect(copyBtn.disabled).toBe(false);
    expect(urlInput.value).toBe(
      `http://localhost/syndication/saved.rss?unread=1&sort=oldest&token=${cachedSecret}`,
    );
  });

  it('pre-fills Tag Stream from ?stream=tag&tag=... and Saved tag filter from ?stream=saved&tag=...', async () => {
    const cachedSecret = 'fmm_tag_builder_token_777';
    storage.setItem(SESSION_FEED_TOKEN_STORAGE_KEY, cachedSecret);
    mockState.url = new URL(
      'http://localhost/settings/tokens?stream=tag&format=atom&tag=systems&unread=1&sort=oldest',
    );

    const target = dom.document.createElement('div');
    dom.document.body.appendChild(target);
    mounted = mount(TokensPage, {
      target,
      props: {
        data: {
          tokens: [],
          categories: ['Systems'],
          savedSearches: [],
          tags: [
            { tag: 'systems', normalizedTag: 'systems', count: 5 },
            { tag: 'read-later', normalizedTag: 'read-later', count: 2 },
          ],
        },
      },
    });
    await flushDom();

    const streamSelect =
      target.querySelector<HTMLSelectElement>('#builder-stream')!;
    const tagInput = target.querySelector<HTMLInputElement>('#builder-tag')!;
    const urlInput = target.querySelector<HTMLInputElement>(
      '[data-builder-feed-url]',
    )!;
    expect(streamSelect.value).toBe('tag');
    expect(tagInput.value).toBe('systems');
    expect(tagInput.getAttribute('maxlength')).toBe(
      String(MAX_ARTICLE_TAG_LENGTH),
    );
    expect(urlInput.value).toBe(
      `http://localhost/syndication/tag/systems.atom?unread=1&sort=oldest&token=${cachedSecret}`,
    );

    await unmount(mounted);
    mounted = null;
    target.innerHTML = '';

    mockState.url = new URL(
      'http://localhost/settings/tokens?stream=saved&format=rss&tag=read-later',
    );
    mounted = mount(TokensPage, {
      target,
      props: {
        data: {
          tokens: [],
          categories: ['Systems'],
          savedSearches: [],
          tags: [
            { tag: 'systems', normalizedTag: 'systems', count: 5 },
            { tag: 'read-later', normalizedTag: 'read-later', count: 2 },
          ],
        },
      },
    });
    await flushDom();

    const savedTagInput =
      target.querySelector<HTMLInputElement>('#builder-saved-tag')!;
    const savedUrlInput = target.querySelector<HTMLInputElement>(
      '[data-builder-feed-url]',
    )!;
    expect(savedTagInput.value).toBe('read-later');
    expect(savedTagInput.getAttribute('maxlength')).toBe(
      String(MAX_ARTICLE_TAG_LENGTH),
    );
    expect(savedUrlInput.value).toBe(
      `http://localhost/syndication/saved.rss?tag=read-later&token=${cachedSecret}`,
    );
  });
});
