import { parseHTML } from 'linkedom';
import { flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getToasts, removeToast } from '#lib/stores/toast.svelte.ts';
import { setupDomTestEnv, type DomTestEnv } from '#lib/test-utils/dom.ts';

const navMocks = vi.hoisted(() => ({
  afterNavigate: vi.fn(),
  beforeNavigate: vi.fn(),
  goto: vi.fn(async () => undefined),
  invalidate: vi.fn(async () => undefined),
  refreshAll: vi.fn(async () => undefined),
}));

const pageState = vi.hoisted(() => ({
  page: {
    url: new URL('http://localhost/articles/art-note-1'),
    params: { id: 'art-note-1' },
    data: {
      userId: 'admin',
      sessionId: 'sess-live',
      feeds: [],
      pinnedSearches: [],
      globalSettings: { articleOpenMode: 'app', hideOnOpen: false },
    } as Record<string, unknown>,
  },
  navigating: { to: null },
}));

vi.mock('$app/navigation', () => navMocks);
vi.mock('$app/state', () => pageState);

import ArticlePage from './+page.svelte';

function makeArticleData(
  articleOverrides: Record<string, unknown> = {},
  dataOverrides: Record<string, unknown> = {},
) {
  return {
    article: {
      id: 'art-note-1',
      url: 'https://example.com/posts/reader-note',
      title: 'Reader Note Article',
      author: 'Grace Hopper',
      feed_title: 'Engineering Notes',
      published_at: Date.UTC(2026, 4, 10, 12, 0, 0),
      image_url: null,
      summary: 'Fallback summary.',
      content: '<p>Article body paragraph.</p>',
      full_text: null,
      archive_content: null,
      note: '',
      note_updated_at: null,
      saved: false,
      read: false,
      thumbs_up: false,
      thumbs_down: false,
      hidden: false,
      explicitly_hidden: false,
      ...articleOverrides,
    },
    neighbors: { previous: null, next: null },
    mode: 'app',
    isOffline: false,
    ...dataOverrides,
  };
}

function clearAllToasts(): void {
  for (const toast of [...getToasts()]) {
    removeToast(toast.id);
  }
}

describe('reader document note editor', () => {
  let domEnv: DomTestEnv;
  let mounted: Record<string, unknown> | null = null;
  let originalDomParser: typeof globalThis.DOMParser | undefined;

  beforeEach(() => {
    domEnv = setupDomTestEnv();
    clearAllToasts();
    originalDomParser = globalThis.DOMParser;
    class LinkedomDOMParser {
      parseFromString(html: string): Document {
        return parseHTML(html).document as unknown as Document;
      }
    }
    vi.stubGlobal(
      'DOMParser',
      LinkedomDOMParser as unknown as typeof globalThis.DOMParser,
    );
  });

  afterEach(async () => {
    if (mounted) {
      await unmount(mounted);
      mounted = null;
    }
    clearAllToasts();
    if (originalDomParser) {
      vi.stubGlobal('DOMParser', originalDomParser);
    }
    domEnv.cleanup();
  });

  it('starts collapsed when empty, expands to save a note, and includes it in Markdown export', async () => {
    const writeText = vi.fn(async (_text: string) => undefined);
    vi.stubGlobal('navigator', {
      ...domEnv.window.navigator,
      onLine: true,
      clipboard: { writeText },
    });

    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (
          url.endsWith('/api/articles/art-note-1/note') &&
          init?.method === 'PATCH'
        ) {
          const payload = JSON.parse(String(init.body ?? '{}')) as {
            note?: string;
          };
          const note = (payload.note ?? '').trim();
          return new Response(
            JSON.stringify({
              articleId: 'art-note-1',
              note,
              noteUpdatedAt: note ? '2026-05-10T15:00:00.000Z' : null,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    );
    vi.stubGlobal('fetch', fetchMock);

    mounted = mount(ArticlePage, {
      target: domEnv.container,
      props: { data: makeArticleData() as never },
    });
    flushSync();

    const toggle = domEnv.container.querySelector(
      '[data-article-note-toggle]',
    ) as HTMLButtonElement | null;
    expect(toggle).not.toBeNull();
    expect(toggle?.getAttribute('aria-expanded')).toBe('false');
    expect(
      domEnv.container.querySelector('[data-article-note-input]'),
    ).toBeNull();

    toggle?.click();
    flushSync();
    await tick();

    expect(toggle?.getAttribute('aria-expanded')).toBe('true');
    const textarea = domEnv.container.querySelector(
      '[data-article-note-input]',
    ) as HTMLTextAreaElement | null;
    expect(textarea).not.toBeNull();

    textarea!.value = 'Key takeaway: <use WAL mode>';
    textarea!.dispatchEvent(
      new domEnv.window.Event('input', { bubbles: true }),
    );
    flushSync();

    const saveBtn = domEnv.container.querySelector(
      '[data-article-note-save]',
    ) as HTMLButtonElement | null;
    expect(saveBtn?.disabled).toBe(false);
    saveBtn?.click();
    await tick();
    await new Promise((resolve) => setTimeout(resolve, 0));
    flushSync();

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/articles/art-note-1/note',
      expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({ note: 'Key takeaway: <use WAL mode>' }),
      }),
    );

    const status = domEnv.container.querySelector('[data-article-note-status]');
    expect(status?.textContent?.trim()).toBe('Saved');

    // Trigger Markdown copy and verify ## Note is included before body
    const moreDetails =
      domEnv.container.querySelector<HTMLDetailsElement>('[data-reader-more]');
    expect(moreDetails).not.toBeNull();
    moreDetails!.open = true;
    const copyMdBtn = domEnv.container.querySelector<HTMLButtonElement>(
      '[data-reader-copy-markdown]',
    );
    expect(copyMdBtn).not.toBeNull();
    copyMdBtn?.click();
    await tick();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(writeText).toHaveBeenCalledTimes(1);
    const copied = writeText.mock.calls[0]?.[0] as string;
    expect(copied).toContain(
      '## Note\n\nKey takeaway: &lt;use WAL mode&gt;\n\nArticle body paragraph.',
    );
  });

  it('starts expanded when a note exists, saves on blur when modified, and supports clearing', async () => {
    vi.stubGlobal('navigator', {
      ...domEnv.window.navigator,
      onLine: true,
    });

    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (
          url.endsWith('/api/articles/art-note-1/note') &&
          init?.method === 'PATCH'
        ) {
          const payload = JSON.parse(String(init.body ?? '{}')) as {
            note?: string;
          };
          const note = (payload.note ?? '').trim();
          return new Response(
            JSON.stringify({
              articleId: 'art-note-1',
              note,
              noteUpdatedAt: note ? '2026-05-10T16:00:00.000Z' : null,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    );
    vi.stubGlobal('fetch', fetchMock);

    mounted = mount(ArticlePage, {
      target: domEnv.container,
      props: {
        data: makeArticleData({
          note: 'Initial takeaway',
          note_updated_at: '2026-05-10T14:00:00.000Z',
        }) as never,
      },
    });
    flushSync();

    const toggle = domEnv.container.querySelector(
      '[data-article-note-toggle]',
    ) as HTMLButtonElement | null;
    expect(toggle?.getAttribute('aria-expanded')).toBe('true');

    const textarea = domEnv.container.querySelector(
      '[data-article-note-input]',
    ) as HTMLTextAreaElement | null;
    expect(textarea?.value).toBe('Initial takeaway');

    // Modify and blur -> triggers PATCH
    textarea!.value = 'Updated takeaway on blur';
    textarea!.dispatchEvent(
      new domEnv.window.Event('input', { bubbles: true }),
    );
    flushSync();
    textarea!.dispatchEvent(new domEnv.window.Event('blur', { bubbles: true }));
    await tick();
    await new Promise((resolve) => setTimeout(resolve, 0));
    flushSync();

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/articles/art-note-1/note',
      expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({ note: 'Updated takeaway on blur' }),
      }),
    );

    // Clear existing note
    const clearBtn = domEnv.container.querySelector(
      '[data-article-note-clear]',
    ) as HTMLButtonElement | null;
    expect(clearBtn).not.toBeNull();
    clearBtn?.click();
    await tick();
    await new Promise((resolve) => setTimeout(resolve, 0));
    flushSync();

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/articles/art-note-1/note',
      expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({ note: '' }),
      }),
    );
    expect(textarea?.value).toBe('');
  });

  it('disables the document note editor when isOfflineReader is true', async () => {
    vi.stubGlobal('navigator', {
      ...domEnv.window.navigator,
      onLine: false,
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
      ),
    );

    mounted = mount(ArticlePage, {
      target: domEnv.container,
      props: {
        data: makeArticleData(
          { note: 'Cached note', note_updated_at: '2026-05-10T14:00:00.000Z' },
          { isOffline: true },
        ) as never,
      },
    });
    flushSync();

    const textarea = domEnv.container.querySelector(
      '[data-article-note-input]',
    ) as HTMLTextAreaElement | null;
    const saveBtn = domEnv.container.querySelector(
      '[data-article-note-save]',
    ) as HTMLButtonElement | null;
    const clearBtn = domEnv.container.querySelector(
      '[data-article-note-clear]',
    ) as HTMLButtonElement | null;

    expect(textarea?.disabled).toBe(true);
    expect(saveBtn?.disabled).toBe(true);
    expect(clearBtn?.disabled).toBe(true);
  });
});
