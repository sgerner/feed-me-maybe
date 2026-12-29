import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseHTML } from 'linkedom';
import { flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getToasts, removeToast } from '#lib/stores/toast.svelte.ts';
import {
  attachAudioElement,
  configureAudioPlayerForTests,
  detachAudioElement,
  getAudioPlayerState,
  handleAudioLoadedMetadata,
  resetAudioPlayerForTests,
} from '#lib/stores/audio-player.svelte.ts';
import { writeEnclosureResumePosition } from '#lib/client/enclosure-playback.ts';
import { resetArticleNoteMemory } from '#lib/components/ArticleNoteEditor.svelte';
import { MAX_ARTICLE_NOTE_LENGTH } from '#lib/utils/article-note.ts';
import { createReactiveBox } from '#lib/test-utils/reactive-props.svelte.ts';
import { setupDomTestEnv, type DomTestEnv } from '#lib/test-utils/dom.ts';

const offlineDbMemory = vi.hoisted(() => {
  const stores = new Map<string, Map<string, unknown>>([
    ['articles', new Map()],
    ['digests', new Map()],
    ['outbox', new Map()],
  ]);
  const meta = new Map<string, string | number>();
  const keyFor = (record: unknown) => {
    const value = record as { key?: string; id?: string };
    return value.key ?? value.id ?? '';
  };
  return {
    stores,
    meta,
    reset() {
      for (const store of stores.values()) store.clear();
      meta.clear();
    },
    normalizeOfflineScope: (scope: string) => scope.trim(),
    scopedKey: (scope: string, id: string) => `${scope}\u0000${id}`,
    async getAllRecords(name: string) {
      return [...(stores.get(name)?.values() ?? [])];
    },
    async getMetaValue(key: string) {
      return meta.get(key);
    },
    async getMetaValues(keys: readonly string[]) {
      return new Map(keys.map((key) => [key, meta.get(key)]));
    },
    async putMetaValue(key: string, value: string | number) {
      meta.set(key, value);
    },
    async putMetaValues(
      entries: ReadonlyArray<readonly [string, string | number]>,
    ) {
      for (const [key, value] of entries) meta.set(key, value);
    },
    async updateMetaValues<T>(
      readKeys: readonly string[],
      compute: (values: ReadonlyMap<string, string | number | undefined>) => {
        writes?: ReadonlyArray<readonly [string, string | number]>;
        result: T;
      },
    ) {
      const snapshot = new Map(readKeys.map((key) => [key, meta.get(key)]));
      const { writes, result } = compute(snapshot);
      if (writes) {
        for (const [key, value] of writes) meta.set(key, value);
      }
      return result;
    },
    async clearOfflineStores() {
      for (const store of stores.values()) store.clear();
      meta.clear();
    },
    async putRecords(name: string, records: unknown[]) {
      const store = stores.get(name)!;
      for (const record of records) store.set(keyFor(record), record);
    },
    async replaceRecords(name: string, records: unknown[], removed: string[]) {
      const store = stores.get(name)!;
      for (const key of removed) store.delete(key);
      for (const record of records) store.set(keyFor(record), record);
    },
    async commitOutboxBatch(
      records: unknown[],
      removed: string[],
      sequenceKey: string,
      nextSequence: number,
    ) {
      const store = stores.get('outbox')!;
      for (const key of removed) store.delete(key);
      for (const record of records) store.set(keyFor(record), record);
      meta.set(sequenceKey, nextSequence);
    },
  };
});

vi.mock('#lib/offline/db.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('#lib/offline/db.ts')>();
  return Object.assign(offlineDbMemory, {
    MAX_QUOTA_EVICTION_PASSES: actual.MAX_QUOTA_EVICTION_PASSES,
    isQuotaExceededError: actual.isQuotaExceededError,
    withQuotaRecovery: actual.withQuotaRecovery,
  });
});

import { cacheArticles, getCachedArticleById } from '#lib/offline/store.ts';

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
  let audioStorage: Storage;

  function createMemoryStorage(): Storage {
    const map = new Map<string, string>();
    return {
      get length() {
        return map.size;
      },
      clear: () => map.clear(),
      getItem: (key: string) => map.get(key) ?? null,
      key: (index: number) => Array.from(map.keys())[index] ?? null,
      removeItem: (key: string) => {
        map.delete(key);
      },
      setItem: (key: string, value: string) => {
        map.set(key, value);
      },
    };
  }

  beforeEach(() => {
    domEnv = setupDomTestEnv();
    offlineDbMemory.reset();
    clearAllToasts();
    resetArticleNoteMemory();
    audioStorage = createMemoryStorage();
    resetAudioPlayerForTests();
    configureAudioPlayerForTests({
      storage: audioStorage,
      mediaSession: null,
      offline: false,
    });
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

  it('hydrates cached note from IndexedDB offline, keeps toggle enabled read-only, and includes note in offline Markdown export', async () => {
    const writeText = vi.fn(async (_text: string) => undefined);
    vi.stubGlobal('navigator', {
      ...domEnv.window.navigator,
      onLine: false,
      clipboard: { writeText },
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
      ),
    );

    await cacheArticles('admin', [
      {
        id: 'art-note-1',
        url: 'https://example.com/posts/reader-note',
        title: 'Reader Note Article',
        author: 'Grace Hopper',
        feed_title: 'Engineering Notes',
        published_at: Date.UTC(2026, 4, 10, 12, 0, 0),
        summary: 'Fallback summary.',
        content: '<p>Cached article body paragraph.</p>',
        note: 'Offline cached takeaway',
        note_updated_at: '2026-05-10T14:00:00.000Z',
        saved: true,
        read: false,
        hidden: false,
      },
    ]);

    mounted = mount(ArticlePage, {
      target: domEnv.container,
      props: {
        data: makeArticleData(
          { note: undefined, note_updated_at: undefined },
          { isOffline: true, offlineFallback: true },
        ) as never,
      },
    });
    flushSync();
    await tick();
    await new Promise((resolve) => setTimeout(resolve, 20));
    flushSync();

    const toggle = domEnv.container.querySelector(
      '[data-article-note-toggle]',
    ) as HTMLButtonElement | null;
    const textarea = domEnv.container.querySelector(
      '[data-article-note-input]',
    ) as HTMLTextAreaElement | null;
    const saveBtn = domEnv.container.querySelector(
      '[data-article-note-save]',
    ) as HTMLButtonElement | null;
    const clearBtn = domEnv.container.querySelector(
      '[data-article-note-clear]',
    ) as HTMLButtonElement | null;

    expect(toggle?.disabled).toBe(false);
    expect(textarea?.value).toBe('Offline cached takeaway');
    expect(textarea?.disabled).toBe(true);
    expect(saveBtn?.disabled).toBe(true);
    expect(clearBtn?.disabled).toBe(true);

    // Offline Markdown export includes the cached note.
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
    expect(writeText.mock.calls[0]?.[0]).toContain(
      '## Note\n\nOffline cached takeaway',
    );
  });

  it('refreshes IndexedDB cache when saving or clearing a note online', async () => {
    const { requests } = setupDeferred(
      makeArticleData({ note: '', note_updated_at: null }),
    );
    query('[data-article-note-toggle]').click();
    flushSync();

    type('Fresh online note');
    query('[data-article-note-save]').click();
    await requests[0].respond(200);
    await new Promise((resolve) => setTimeout(resolve, 20));

    const afterSave = await getCachedArticleById('admin', 'art-note-1');
    expect(afterSave?.note).toBe('Fresh online note');
    expect(afterSave?.note_updated_at).toBe('2026-05-11T00:00:00.000Z');

    query('[data-article-note-clear]').click();
    await requests[1].respond(200);
    await new Promise((resolve) => setTimeout(resolve, 20));

    const afterClear = await getCachedArticleById('admin', 'art-note-1');
    expect(afterClear?.note).toBe('');
    expect(afterClear?.note_updated_at).toBeNull();
  });

  it('updates the cached note when a save settles after navigating away', async () => {
    const { requests, show } = setupDeferred(first());

    type('Saved after leaving');
    query('[data-article-note-save]').click();
    await show(second());
    await requests[0].respond(200);
    await new Promise((resolve) => setTimeout(resolve, 20));

    const cached = await getCachedArticleById('admin', 'art-note-1');
    expect(cached?.note).toBe('Saved after leaving');
    expect(cached?.note_updated_at).toBe('2026-05-11T00:00:00.000Z');
    expect(cached?.title).toBe('Reader Note Article');
    expect(input().value).toBe('Other');
  });

  it('uses shrinkable narrow-screen layout classes on collapsed toggle and includes all three note buttons in coarse-pointer CSS', () => {
    setupDeferred(
      makeArticleData({
        note: 'A very long saved article note preview that should truncate cleanly on 320px and 375px mobile screens',
        note_updated_at: '2026-05-10T14:00:00.000Z',
      }),
    );

    const toggle = query<HTMLButtonElement>('[data-article-note-toggle]');
    toggle.click();
    flushSync();
    expect(toggle.getAttribute('aria-expanded')).toBe('false');

    const leftContainer = toggle.children[0] as HTMLElement | undefined;
    const statusBadge = toggle.children[1] as HTMLElement | undefined;
    expect(leftContainer?.className).toContain('min-w-0');
    expect(leftContainer?.className).toContain('flex-1');
    expect(leftContainer?.className).toContain('overflow-hidden');
    expect(statusBadge?.className).toContain('shrink-0');

    const previewSpan = leftContainer?.querySelector('.truncate');
    expect(previewSpan?.className).toContain('min-w-0');
    expect(previewSpan?.className).toContain('flex-1');
    expect(previewSpan?.textContent).toContain(
      'A very long saved article note',
    );

    const appCss = readFileSync(resolve(process.cwd(), 'src/app.css'), 'utf8');
    const coarseMatch = appCss.match(
      /@media \(pointer: coarse\)\s*\{([\s\S]*?)\n\}/,
    );
    expect(coarseMatch?.[1]).toContain('[data-article-note-toggle]');
    expect(coarseMatch?.[1]).toContain('[data-article-note-clear]');
    expect(coarseMatch?.[1]).toContain('[data-article-note-save]');
    expect(coarseMatch?.[1]).toContain('min-height: 2.75rem');
  });

  const settle = async () => {
    await tick();
    await new Promise((resolve) => setTimeout(resolve, 0));
    flushSync();
  };
  const query = <T extends Element = HTMLButtonElement>(selector: string) =>
    domEnv.container.querySelector(selector) as unknown as T;
  const input = () => query<HTMLTextAreaElement>('[data-article-note-input]');
  const type = (value: string) => {
    input().value = value;
    input().dispatchEvent(
      new domEnv.window.Event('input', { bubbles: true }) as unknown as Event,
    );
    flushSync();
  };

  /** Note PATCHes stay pending until the test answers them. */
  function setupDeferred(initial: ReturnType<typeof makeArticleData>) {
    vi.stubGlobal('navigator', { ...domEnv.window.navigator, onLine: true });
    const requests: {
      url: string;
      note: string;
      respond: (status?: number) => Promise<void>;
    }[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((target: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method !== 'PATCH') {
          return Promise.resolve(new Response('{}', { status: 200 }));
        }
        const { note } = JSON.parse(String(init.body)) as { note: string };
        return new Promise<Response>((resolve) => {
          requests.push({
            url: String(target),
            note,
            respond: async (status = 200) => {
              resolve(
                new Response(
                  JSON.stringify(
                    status === 200
                      ? {
                          note,
                          noteUpdatedAt: note
                            ? '2026-05-11T00:00:00.000Z'
                            : null,
                        }
                      : { error: 'Save exploded' },
                  ),
                  { status },
                ),
              );
              await settle();
              await settle();
            },
          });
        });
      }),
    );
    const box = createReactiveBox(initial);
    mounted = mount(ArticlePage, {
      target: domEnv.container,
      props: {
        get data() {
          return box.current as never;
        },
      },
    });
    flushSync();
    const show = async (next: ReturnType<typeof makeArticleData>) => {
      box.current = next;
      await settle();
    };
    return { requests, show };
  }

  const first = (overrides: Record<string, unknown> = {}) =>
    makeArticleData({ note: 'Stored', ...overrides });
  const second = () => makeArticleData({ id: 'art-note-2', note: 'Other' });

  it('is disabled while the note is unknown and adopts it when server data arrives', async () => {
    const { requests, show } = setupDeferred(
      makeArticleData({ note: undefined }),
    );
    expect(query('[data-article-note-toggle]').disabled).toBe(true);
    expect(input()).toBeNull();

    await show(first());
    expect(input().value).toBe('Stored');
    expect(input().disabled).toBe(false);
    expect(requests).toHaveLength(0);
  });

  it('adopts a changed note for the same article only while the draft is clean', async () => {
    const { show } = setupDeferred(first());
    await show(first({ note: 'Changed elsewhere' }));
    expect(input().value).toBe('Changed elsewhere');

    type('My edit');
    await show(first({ note: 'Changed again' }));
    expect(input().value).toBe('My edit');
  });

  it('does not let stale article data replace a note just saved', async () => {
    const { requests, show } = setupDeferred(first());
    type('Saved locally');
    query('[data-article-note-save]').click();
    await requests[0].respond();

    await show(first());
    expect(input().value).toBe('Saved locally');
  });

  it('reports a save that fails after navigating away and restores the draft', async () => {
    const { requests, show } = setupDeferred(first());
    type('Precious text');
    query('[data-article-note-save]').click();
    await show(second());
    expect(input().value).toBe('Other');

    await requests[0].respond(500);
    expect(getToasts().map((toast) => toast.message)).toContain(
      'Save exploded. Reopen that article to retry.',
    );
    expect(input().value).toBe('Other');

    await show(first());
    expect(input().value).toBe('Precious text');
    expect(query('[data-article-note-save]').disabled).toBe(false);
  });

  it('saves a dirty draft to the old article when it changes without a blur', async () => {
    const { requests, show } = setupDeferred(first());
    type('Typed then pressed Back');
    await show(second());

    expect(requests.map(({ url, note }) => [url, note])).toEqual([
      ['/api/articles/art-note-1/note', 'Typed then pressed Back'],
    ]);
    expect(input().value).toBe('Other');
  });

  it('saves a dirty draft when the reader is destroyed', async () => {
    const { requests } = setupDeferred(first());
    type('Leaving the reader');
    await unmount(mounted!);
    mounted = null;
    expect(requests.map(({ note }) => note)).toEqual(['Leaving the reader']);
  });

  it('stays editable during a save and keeps text typed meanwhile', async () => {
    const { requests } = setupDeferred(first());
    type('First');
    query('[data-article-note-save]').click();
    flushSync();
    expect(input().disabled).toBe(false);

    type('First and more');
    await requests[0].respond();
    expect(input().value).toBe('First and more');
    expect(query('[data-article-note-save]').disabled).toBe(false);
  });

  it('keeps textarea focus when pressing Save or Clear', () => {
    setupDeferred(first());
    type('Edited');
    for (const selector of [
      '[data-article-note-save]',
      '[data-article-note-clear]',
    ]) {
      const event = new domEnv.window.Event('mousedown', {
        bubbles: true,
        cancelable: true,
      }) as unknown as Event;
      query(selector).dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
    }
  });

  it('exports the current draft as Markdown', async () => {
    setupDeferred(first());
    const writeText = vi.fn(async (_text: string) => undefined);
    vi.stubGlobal('navigator', {
      ...domEnv.window.navigator,
      onLine: true,
      clipboard: { writeText },
    });
    type('Just typed');
    query<HTMLDetailsElement>('[data-reader-more]').open = true;
    query('[data-reader-copy-markdown]').click();
    await settle();
    expect(writeText.mock.calls[0]?.[0]).toContain('## Note\n\nJust typed');
  });

  function makeAudioArticleData(
    articleOverrides: Record<string, unknown> = {},
    dataOverrides: Record<string, unknown> = {},
  ) {
    return makeArticleData(
      {
        enclosure_url: 'https://cdn.example.com/episodes/podcast-ep1.mp3',
        enclosure_type: 'audio/mpeg',
        enclosure_kind: 'audio',
        enclosure_duration_seconds: 5400,
        ...articleOverrides,
      },
      dataOverrides,
    );
  }

  function attachSyntheticAudio(duration = 5400) {
    const audioEl = domEnv.document.createElement(
      'audio',
    ) as unknown as HTMLAudioElement;
    let currentTime = 0;
    let playbackRate = 1;
    let paused = true;
    Object.defineProperty(audioEl, 'duration', {
      configurable: true,
      get: () => duration,
    });
    Object.defineProperty(audioEl, 'currentTime', {
      configurable: true,
      get: () => currentTime,
      set: (value: number) => {
        currentTime = value;
      },
    });
    Object.defineProperty(audioEl, 'playbackRate', {
      configurable: true,
      get: () => playbackRate,
      set: (value: number) => {
        playbackRate = value;
      },
    });
    Object.defineProperty(audioEl, 'paused', {
      configurable: true,
      get: () => paused,
    });
    Object.defineProperty(audioEl, 'readyState', {
      configurable: true,
      get: () => 4,
    });
    const playSpy = vi.fn(async () => {
      paused = false;
    });
    const pauseSpy = vi.fn(() => {
      paused = true;
    });
    Object.defineProperty(audioEl, 'play', {
      configurable: true,
      value: playSpy,
    });
    Object.defineProperty(audioEl, 'pause', {
      configurable: true,
      value: pauseSpy,
    });
    attachAudioElement(audioEl);
    return {
      audioEl,
      playSpy,
      pauseSpy,
      getCurrentTime: () => currentTime,
      detach: () => detachAudioElement(audioEl),
    };
  }

  it('bookmarks saved resume position from #reader-enclosure-player before first play, expands the note editor, and focuses the textarea', async () => {
    writeEnclosureResumePosition('art-note-1', 872, 5400, audioStorage);
    setupDeferred(makeAudioArticleData({ note: '' }));

    const toggle = query<HTMLButtonElement>('[data-article-note-toggle]');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');

    const bookmarkBtn = query<HTMLButtonElement>(
      '#reader-enclosure-bookmark-timestamp',
    );
    expect(bookmarkBtn).not.toBeNull();
    expect(bookmarkBtn.textContent?.trim()).toBe('Bookmark 14:32');

    bookmarkBtn.click();
    await settle();

    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    const textarea = input();
    expect(textarea).not.toBeNull();
    expect(textarea.value).toBe('[14:32] ');
    expect(domEnv.document.activeElement).toBe(textarea);

    const chips = Array.from(
      domEnv.container.querySelectorAll('[data-article-note-timestamp-chip]'),
    );
    expect(chips.map((el) => el.textContent?.trim())).toEqual(['14:32']);
  });

  it('inserts timestamp at cursor from inside ArticleNoteEditor without triggering premature blur autosave', async () => {
    writeEnclosureResumePosition('art-note-1', 255, 5400, audioStorage);
    const { requests } = setupDeferred(
      makeAudioArticleData({ note: 'First second' }),
    );

    const insertBtn = query<HTMLButtonElement>('[data-article-note-timestamp]');
    expect(insertBtn).not.toBeNull();
    expect(insertBtn.textContent?.trim()).toBe('Insert 4:15');

    // Mousedown is prevented so focus stays on the textarea
    const mousedown = new domEnv.window.Event('mousedown', {
      bubbles: true,
      cancelable: true,
    }) as unknown as Event;
    insertBtn.dispatchEvent(mousedown);
    expect(mousedown.defaultPrevented).toBe(true);

    // Blur with relatedTarget set to the Insert timestamp button does not autosave
    const textarea = input();
    textarea.value = 'First second!';
    textarea.dispatchEvent(
      new domEnv.window.Event('input', { bubbles: true }) as unknown as Event,
    );
    flushSync();
    const blurEvent = new domEnv.window.Event('blur', {
      bubbles: true,
    }) as unknown as FocusEvent;
    Object.defineProperty(blurEvent, 'relatedTarget', { value: insertBtn });
    textarea.dispatchEvent(blurEvent);
    await settle();
    expect(requests).toHaveLength(0);

    // Place caret between "First" and " second!" and insert timestamp
    textarea.selectionStart = 5;
    textarea.selectionEnd = 5;
    insertBtn.click();
    await settle();

    expect(textarea.value).toBe('First [4:15] second!');
    expect(domEnv.document.activeElement).toBe(textarea);
    expect(requests).toHaveLength(0);
  });

  it('renders clickable seek chips for valid audio timestamps only, ignores clock times and out-of-duration times, and seeks playback on click', async () => {
    const audio = attachSyntheticAudio(5400);
    try {
      setupDeferred(
        makeAudioArticleData({
          enclosure_duration_seconds: 5400,
          note: 'Intro [4:15], deep dive [1:02:30], repeat 4:15, live at 3:30 pm, too late [2:00:00]',
        }),
      );

      const chips = Array.from(
        domEnv.container.querySelectorAll<HTMLButtonElement>(
          '[data-article-note-timestamp-chip]',
        ),
      );
      expect(
        chips.map((chip) => [
          chip.textContent?.trim(),
          chip.getAttribute('data-audio-seek-seconds'),
        ]),
      ).toEqual([
        ['4:15', '255'],
        ['1:02:30', '3750'],
      ]);

      // Clicking a chip loads and seeks audio playback even when mini player was inactive
      chips[1].click();
      handleAudioLoadedMetadata();
      await settle();

      expect(getAudioPlayerState().track?.articleId).toBe('art-note-1');
      expect(audio.getCurrentTime()).toBe(3750);
      expect(audio.playSpy).toHaveBeenCalled();

      // Saved note with timestamps exports cleanly in Markdown
      const writeText = vi.fn(async (_text: string) => undefined);
      vi.stubGlobal('navigator', {
        ...domEnv.window.navigator,
        onLine: true,
        clipboard: { writeText },
      });
      query<HTMLDetailsElement>('[data-reader-more]').open = true;
      query('[data-reader-copy-markdown]').click();
      await settle();
      expect(writeText.mock.calls[0]?.[0]).toContain(
        '## Note\n\nIntro [4:15], deep dive [1:02:30]',
      );
    } finally {
      audio.detach();
    }
  });

  it('does not render timestamp insert button or seek chips for non-audio articles', () => {
    setupDeferred(makeArticleData({ note: 'Meeting at [4:15] and [1:02:30]' }));

    expect(query('#reader-enclosure-bookmark-timestamp')).toBeNull();
    expect(query('[data-article-note-timestamp]')).toBeNull();
    expect(query('[data-article-note-timestamps]')).toBeNull();
  });

  it('hides player bookmark button and disables editor timestamp insertion when offline', () => {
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
        data: makeAudioArticleData(
          { note: '[4:15] Offline note' },
          { isOffline: true },
        ) as never,
      },
    });
    flushSync();

    expect(query('#reader-enclosure-bookmark-timestamp')).toBeNull();
    const insertBtn = query<HTMLButtonElement>('[data-article-note-timestamp]');
    expect(insertBtn).not.toBeNull();
    expect(insertBtn.disabled).toBe(true);
  });

  it('prevents timestamp insertion from exceeding MAX_ARTICLE_NOTE_LENGTH and reports an error', async () => {
    writeEnclosureResumePosition('art-note-1', 872, 5400, audioStorage);
    const maxNote = 'x'.repeat(MAX_ARTICLE_NOTE_LENGTH - 3);
    setupDeferred(makeAudioArticleData({ note: maxNote }));

    const insertBtn = query<HTMLButtonElement>('[data-article-note-timestamp]');
    insertBtn.click();
    await settle();

    expect(input().value).toBe(maxNote);
    const errorEl = query('[data-article-note-error]');
    expect(errorEl?.textContent).toContain(
      `Note must be ${MAX_ARTICLE_NOTE_LENGTH} characters or fewer`,
    );

    // Coarse-pointer CSS includes the new timestamp button and chip selectors
    const appCss = readFileSync(resolve(process.cwd(), 'src/app.css'), 'utf8');
    const coarseMatch = appCss.match(
      /@media \(pointer: coarse\)\s*\{([\s\S]*?)\n\}/,
    );
    expect(coarseMatch?.[1]).toContain('[data-article-note-timestamp]');
    expect(coarseMatch?.[1]).toContain('[data-article-note-timestamp-chip]');
  });
});
