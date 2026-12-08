import {
  createRawSnippet,
  flushSync,
  getContext,
  mount,
  tick,
  unmount,
} from 'svelte';
import { SvelteMap } from 'svelte/reactivity';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setupDomTestEnv, type DomTestEnv } from '#lib/test-utils/dom.ts';
import { getToasts, removeToast } from '#lib/stores/toast.svelte.ts';
import {
  SPEECH_AUTO_ADVANCE_STORAGE_KEY,
  SPEECH_PREFERENCES_CHANGED_EVENT,
  SPEECH_RATE_STORAGE_KEY,
  SPEECH_VOICE_STORAGE_KEY,
} from '#lib/utils/reader-tts.ts';

const navMocks = vi.hoisted(() => ({
  afterNavigate: vi.fn(),
  beforeNavigate: vi.fn(),
  goto: vi.fn<(href: string | URL, opts?: unknown) => Promise<void>>(
    async () => undefined,
  ),
  invalidate: vi.fn(async () => undefined),
  refreshAll: vi.fn(async () => undefined),
}));

const csrfMocks = vi.hoisted(() => ({
  fetchWithCsrf: vi.fn(async () =>
    Response.json({ success: true }, { status: 200 }),
  ),
}));

const offlineMocks = vi.hoisted(() => ({
  activateOfflineUser: vi.fn(async (_scope: string) => 'admin'),
  applyMutationToArticle: vi.fn((a) => a),
  OFFLINE_OUTBOX_CHANGE_EVENT: 'feed-me-maybe:outbox-changed',
  OFFLINE_PRIVATE_DATA_CLEARED_EVENT: 'feed-me-maybe:private-data-cleared',
  dismissBlockedOfflineMutations: vi.fn(async () => ({
    dismissed: 0,
    remaining: 0,
    refreshed: false,
  })),
  clearOfflinePrivateData: vi.fn(async () => undefined),
  clearPrivateCacheStorage: vi.fn(async () => undefined),
  clearReaderWebStorage: vi.fn(() => undefined),
  enqueueOfflineMutation: vi.fn(async () => undefined),
  getOfflineMutations: vi.fn(async () => []),
  getOfflineSyncStatus: vi.fn(async () => ({
    pendingCount: 0,
    state: 'idle' as const,
    needsSignIn: false,
    lastSyncedAt: null as number | null,
    nextAttemptAt: null as number | null,
    lastError: null as string | null,
  })),
  getCachedArticles: vi.fn(async () => [] as Array<Record<string, unknown>>),
  installOfflineSync: vi.fn(() => () => undefined),
  replayOfflineMutations: vi.fn(async () => ({
    state: 'idle' as const,
    synced: 0,
    retried: 0,
    blocked: 0,
    conflicts: 0,
    remaining: 0,
    nextAttemptAt: null,
    lastError: null,
  })),
  retryBlockedOfflineMutations: vi.fn(async () => ({
    state: 'idle' as const,
    remaining: 0,
    retried: 0,
    blocked: 0,
    conflicts: 0,
    synced: 0,
    nextAttemptAt: null,
    lastError: null,
  })),
  reconcileCachedFeed: vi.fn(async () => undefined),
}));

const pageState = vi.hoisted(() => ({
  page: {
    url: new URL('http://localhost/articles/art-1'),
    params: { id: 'art-1' },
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
vi.mock('$app/forms', () => ({
  enhance: () => ({ destroy() {} }),
}));
vi.mock('#lib/client/csrf.ts', () => ({
  FEED_DISCOVERY_TIMEOUT_MS: 30_000,
  DEFAULT_CSRF_FETCH_TIMEOUT_MS: 15_000,
  fetchWithCsrf: csrfMocks.fetchWithCsrf,
}));
vi.mock('#lib/feeds.ts', () => ({
  syncFeeds: vi.fn(async () => undefined),
  importOpmlWithToasts: vi.fn(async () => null),
}));
vi.mock('#lib/offline/index.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('#lib/offline/index.ts')>();
  return {
    ...actual,
    ...offlineMocks,
  };
});
vi.mock('#lib/components/PWABanner.svelte', () => ({
  default: () => {},
}));
vi.mock('#lib/components/KeyboardShortcuts.svelte', () => ({
  default: () => {},
}));
vi.mock('#lib/components/ThemeChooser.svelte', () => ({
  default: () => {},
}));

import Layout from './+layout.svelte';
import ArticlePage from './articles/[id]/+page.svelte';
import SettingsPage from './settings/+page.svelte';

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.has(key) ? store.get(key)! : null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
  };
}

function selectOptionValue(selectEl: HTMLSelectElement, value: string): void {
  for (const opt of Array.from(selectEl.querySelectorAll('option'))) {
    opt.selected = opt.value === value;
  }
  try {
    selectEl.value = value;
  } catch {
    // LinkeDOM HTMLSelectElement.value is getter-only; option.selected updates it.
  }
  selectEl.dispatchEvent(new Event('change', { bubbles: true }));
}

type FakeVoice = {
  voiceURI: string;
  name: string;
  lang: string;
  localService: boolean;
  default: boolean;
};

type FakeUtterance = {
  text: string;
  rate: number;
  lang: string;
  voice: FakeVoice | null;
  onstart: (() => void) | null;
  onpause: (() => void) | null;
  onresume: (() => void) | null;
  onend: (() => void) | null;
  onerror: ((event?: { error?: string }) => void) | null;
};

function installSpeechAndMediaEnv(options: { onLine?: boolean } = {}) {
  const localStorage = createMemoryStorage();
  const sessionStorage = createMemoryStorage();

  const voices: FakeVoice[] = [
    {
      voiceURI: 'voice.en.samantha',
      name: 'Samantha',
      lang: 'en-US',
      localService: true,
      default: true,
    },
    {
      voiceURI: 'voice.fr.thomas',
      name: 'Thomas',
      lang: 'fr-FR',
      localService: true,
      default: false,
    },
    {
      voiceURI: 'voice.ja.kyoko',
      name: 'Kyoko',
      lang: 'ja-JP',
      localService: true,
      default: false,
    },
  ];

  const utterances: FakeUtterance[] = [];
  let synthSpeaking = false;
  let synthPaused = false;
  const voiceListeners = new Set<() => void>();

  class MockSpeechSynthesisUtterance {
    text: string;
    rate = 1;
    lang = '';
    voice: FakeVoice | null = null;
    onstart: (() => void) | null = null;
    onpause: (() => void) | null = null;
    onresume: (() => void) | null = null;
    onend: (() => void) | null = null;
    onerror: ((event?: { error?: string }) => void) | null = null;

    constructor(text = '') {
      this.text = text;
    }
  }

  const speechSynthesis = {
    get speaking() {
      return synthSpeaking;
    },
    get paused() {
      return synthPaused;
    },
    get pending() {
      return false;
    },
    getVoices: vi.fn(() => voices),
    cancel: vi.fn(() => {
      synthSpeaking = false;
      synthPaused = false;
    }),
    speak: vi.fn((utterance: FakeUtterance) => {
      utterances.push(utterance);
      synthSpeaking = true;
      synthPaused = false;
      utterance.onstart?.();
    }),
    pause: vi.fn(() => {
      synthPaused = true;
      utterances.at(-1)?.onpause?.();
    }),
    resume: vi.fn(() => {
      synthPaused = false;
      synthSpeaking = true;
      utterances.at(-1)?.onresume?.();
    }),
    addEventListener: vi.fn((type: string, cb: () => void) => {
      if (type === 'voiceschanged') voiceListeners.add(cb);
    }),
    removeEventListener: vi.fn((type: string, cb: () => void) => {
      if (type === 'voiceschanged') voiceListeners.delete(cb);
    }),
  };

  const mediaActions = new Map<string, (() => void) | null>();
  const mediaSession = {
    metadata: null as unknown,
    playbackState: 'none' as MediaSessionPlaybackState,
    setActionHandler: vi.fn((action: string, handler: (() => void) | null) => {
      mediaActions.set(action, handler);
    }),
  };

  class MockMediaMetadata {
    title: string;
    artist: string;
    album: string;
    artwork: MediaImage[];
    constructor(init: MediaMetadataInit) {
      this.title = init.title ?? '';
      this.artist = init.artist ?? '';
      this.album = init.album ?? '';
      this.artwork = [...(init.artwork ?? [])];
    }
  }

  const selectProto = globalThis.HTMLSelectElement?.prototype;
  if (selectProto) {
    const valDesc = Object.getOwnPropertyDescriptor(selectProto, 'value');
    if (valDesc?.get && !valDesc.set) {
      Object.defineProperty(selectProto, 'value', {
        configurable: true,
        get: valDesc.get,
        set(this: HTMLSelectElement, nextVal: string) {
          const str = String(nextVal ?? '');
          for (const opt of Array.from(this.querySelectorAll('option'))) {
            opt.selected = opt.value === str;
          }
        },
      });
    }
  }

  const dialogProto = (globalThis.HTMLDialogElement ?? globalThis.HTMLElement)
    .prototype as unknown as {
    showModal?: () => void;
    close?: () => void;
    open?: boolean;
  };
  dialogProto.showModal = function showModal(this: HTMLElement) {
    this.setAttribute('open', '');
    (this as unknown as { open: boolean }).open = true;
  };
  dialogProto.close = function close(this: HTMLElement) {
    this.removeAttribute('open');
    (this as unknown as { open: boolean }).open = false;
    this.dispatchEvent(new Event('close'));
  };
  (
    globalThis.HTMLElement.prototype as unknown as {
      scrollIntoView?: () => void;
      scrollTo?: () => void;
    }
  ).scrollIntoView ??= () => undefined;
  (
    globalThis.HTMLElement.prototype as unknown as {
      scrollTo?: () => void;
    }
  ).scrollTo ??= () => undefined;

  const loc = new URL('http://localhost/articles/art-1');

  Object.assign(window, {
    location: loc,
    localStorage,
    sessionStorage,
    speechSynthesis,
    SpeechSynthesisUtterance: MockSpeechSynthesisUtterance,
    MediaMetadata: MockMediaMetadata,
  });

  for (const [key, value] of Object.entries({
    location: loc,
    localStorage,
    sessionStorage,
    speechSynthesis,
    SpeechSynthesisUtterance: MockSpeechSynthesisUtterance,
    MediaMetadata: MockMediaMetadata,
    navigator: {
      userAgent: 'Linkedom',
      language: 'en-US',
      onLine: options.onLine ?? true,
      mediaSession,
      clipboard: { writeText: vi.fn() },
    },
  })) {
    Object.defineProperty(globalThis, key, {
      configurable: true,
      writable: true,
      value,
    });
  }

  return {
    localStorage,
    sessionStorage,
    voices,
    utterances,
    speechSynthesis,
    mediaSession,
    mediaActions,
    emitVoicesChanged() {
      for (const cb of voiceListeners) cb();
    },
  };
}

describe('Reader speech controls, Settings sync, MediaSession, paragraph tap, auto-advance, and cachedReader parity', () => {
  let domEnv: DomTestEnv;
  let mounted: Record<string, unknown> | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
    for (const toast of [...getToasts()]) {
      removeToast(toast.id);
    }
    domEnv = setupDomTestEnv();
  });

  afterEach(async () => {
    if (mounted) {
      await unmount(mounted);
      mounted = null;
    }
    domEnv.cleanup();
  });

  it('persists voice and auto-advance in /settings Reading section and syncs live to active speech', async () => {
    const env = installSpeechAndMediaEnv();
    pageState.page.url = new URL('http://localhost/settings');

    let prefEvents = 0;
    window.addEventListener(SPEECH_PREFERENCES_CHANGED_EVENT, () => {
      prefEvents += 1;
    });

    mounted = mount(SettingsPage, {
      target: domEnv.container,
      props: {
        data: {
          pollInterval: 30,
          articleOpenMode: 'app',
          hideOnOpen: false,
          rankingProvider: 'jev',
          rankingProviderConfigured: { jev: true, subq: false },
          feeds: [],
          totalFeeds: 0,
        } as never,
        form: null,
      },
    });
    flushSync();
    await tick();

    const voiceSelect = domEnv.container.querySelector<HTMLSelectElement>(
      '[data-settings-speech-voice]',
    )!;
    const autoAdvanceCheckbox =
      domEnv.container.querySelector<HTMLInputElement>(
        '[data-settings-speech-auto-advance]',
      )!;
    expect(voiceSelect).not.toBeNull();
    expect(autoAdvanceCheckbox).not.toBeNull();

    // Voices are grouped by language tag
    const optgroups = Array.from(voiceSelect.querySelectorAll('optgroup'));
    expect(optgroups.length).toBe(3);

    selectOptionValue(voiceSelect, 'voice.fr.thomas');
    flushSync();

    expect(env.localStorage.getItem(SPEECH_VOICE_STORAGE_KEY)).toBe(
      'voice.fr.thomas',
    );
    expect(prefEvents).toBeGreaterThanOrEqual(1);

    autoAdvanceCheckbox.checked = true;
    autoAdvanceCheckbox.dispatchEvent(new Event('change', { bubbles: true }));
    flushSync();

    expect(env.localStorage.getItem(SPEECH_AUTO_ADVANCE_STORAGE_KEY)).toBe(
      'true',
    );
  });

  it('supports grouped voices, immediate voice switch, MediaSession controls, paragraph tap-to-speak, and queue auto-advance on /articles/[id]', async () => {
    const env = installSpeechAndMediaEnv();
    pageState.page.url = new URL('http://localhost/articles/art-1');

    domEnv.document.body.innerHTML =
      '<main id="main-content"><div id="app"></div></main>';
    const appTarget = domEnv.document.getElementById('app') as HTMLDivElement;

    const propStore = new SvelteMap<string, unknown>([
      [
        'data',
        {
          article: {
            id: 'art-1',
            url: 'https://example.com/art-1',
            title: 'Calm Reader Speech',
            author: 'Donald Knuth',
            feed_title: 'Literate Programming',
            image_url: 'https://cdn.example.com/knuth.jpg',
            content:
              '<p>First prose paragraph.</p><p>Second prose paragraph with <a href="https://example.com/ref">reference link</a>.</p><p>Final prose paragraph.</p>',
            saved: false,
            read: false,
            thumbs_up: false,
            thumbs_down: false,
            hidden: false,
            explicitly_hidden: false,
          },
          neighbors: { previous: 'art-0', next: 'art-2' },
        },
      ],
    ]);
    const reactiveProps = {
      get data() {
        return propStore.get('data');
      },
    };

    navMocks.goto.mockImplementation(async (href: string | URL) => {
      const urlStr = String(href);
      if (urlStr.includes('/articles/art-2')) {
        pageState.page.url = new URL('http://localhost/articles/art-2');
        propStore.set('data', {
          article: {
            id: 'art-2',
            url: 'https://example.com/art-2',
            title: 'Next Queued Story',
            author: 'Barbara Liskov',
            feed_title: 'Literate Programming',
            image_url: null,
            content: '<p>Opening paragraph of next article.</p>',
            saved: false,
            read: false,
            thumbs_up: false,
            thumbs_down: false,
            hidden: false,
            explicitly_hidden: false,
          },
          neighbors: { previous: 'art-1', next: null },
        });
      }
    });

    mounted = mount(ArticlePage, {
      target: appTarget,
      props: reactiveProps as never,
    });
    flushSync();
    await tick();
    await new Promise((r) => setTimeout(r, 25));
    flushSync();

    // 1. Start speech -> populates MediaSession metadata & handlers
    const listenBtn = appTarget.querySelector<HTMLButtonElement>(
      '#reader-more-actions button[aria-label="Listen to article"]',
    )!;
    expect(listenBtn).not.toBeNull();
    listenBtn.click();
    flushSync();

    expect(env.utterances.length).toBe(1);
    expect(env.utterances[0]?.text).toBe('Calm Reader Speech');
    expect(env.utterances[0]?.voice?.name).toBe('Samantha');

    expect(env.mediaSession.playbackState).toBe('playing');
    expect(env.mediaSession.metadata).toMatchObject({
      title: 'Calm Reader Speech',
      artist: 'Donald Knuth',
      album: 'Literate Programming',
    });
    expect(
      (env.mediaSession.metadata as { artwork: MediaImage[] }).artwork[0]?.src,
    ).toBe('https://cdn.example.com/knuth.jpg');

    // MediaSession seekforward / pause / play
    env.mediaActions.get('seekforward')?.();
    flushSync();
    expect(env.utterances.at(-1)?.text).toBe('First prose paragraph.');

    env.mediaActions.get('pause')?.();
    flushSync();
    expect(env.mediaSession.playbackState).toBe('paused');

    env.mediaActions.get('play')?.();
    flushSync();
    expect(env.mediaSession.playbackState).toBe('playing');

    // 2. Increase rate and select a new voice in #reader-more-actions -> re-speaks immediately & persists
    appTarget
      .querySelector<HTMLButtonElement>(
        '#reader-more-actions button[aria-label="Faster speech speed"]',
      )!
      .click();
    flushSync();
    expect(env.localStorage.getItem(SPEECH_RATE_STORAGE_KEY)).toBe('1.25');

    const moreVoiceSelect = appTarget.querySelector<HTMLSelectElement>(
      '#reader-more-actions [data-reader-speech-voice]',
    )!;
    expect(moreVoiceSelect.querySelectorAll('optgroup').length).toBe(3);
    selectOptionValue(moreVoiceSelect, 'voice.ja.kyoko');
    flushSync();

    expect(env.localStorage.getItem(SPEECH_VOICE_STORAGE_KEY)).toBe(
      'voice.ja.kyoko',
    );
    expect(env.utterances.at(-1)?.voice?.name).toBe('Kyoko');
    expect(env.utterances.at(-1)?.rate).toBe(1.25);

    // 3. Clicking a link inside prose does NOT hijack speech, while tapping a paragraph jumps immediately
    const extLink = appTarget.querySelector<HTMLElement>(
      '.prose a[href="https://example.com/ref"]',
    )!;
    expect(extLink).not.toBeNull();
    const countBeforeLinkClick = env.utterances.length;
    const linkEv = new MouseEvent('click', { bubbles: true, cancelable: true });
    Object.defineProperty(linkEv, 'button', { value: 0 });
    extLink.dispatchEvent(linkEv);
    flushSync();
    expect(env.utterances.length).toBe(countBeforeLinkClick);

    const p3 = appTarget.querySelectorAll<HTMLElement>('.prose p')[2]!;
    expect(p3).toBeDefined();
    const paraEv = new MouseEvent('click', { bubbles: true, cancelable: true });
    Object.defineProperty(paraEv, 'button', { value: 0 });
    p3.dispatchEvent(paraEv);
    flushSync();

    expect(env.utterances.at(-1)?.text).toBe('Final prose paragraph.');
    expect(env.utterances.at(-1)?.rate).toBe(1.25);
    expect(env.utterances.at(-1)?.voice?.name).toBe('Kyoko');
    expect(p3.getAttribute('data-tts-active')).toBe('true');

    // 4. Enable Auto-advance and finish final block -> navigates to art-2 and starts speaking block 0
    appTarget
      .querySelector<HTMLButtonElement>(
        '#reader-more-actions [data-reader-speech-auto-advance]',
      )!
      .click();
    flushSync();
    expect(env.localStorage.getItem(SPEECH_AUTO_ADVANCE_STORAGE_KEY)).toBe(
      'true',
    );

    env.utterances.at(-1)?.onend?.();
    await vi.waitFor(() => {
      expect(navMocks.goto).toHaveBeenCalled();
    });
    flushSync();
    await tick();
    await new Promise((r) => setTimeout(r, 30));
    flushSync();

    expect(env.utterances.at(-1)?.text).toBe('Next Queued Story');
  });

  it('exposes collapsible Table of contents, local TTS controls, paragraph tap, auto-advance, and clean cancellation in offline cachedReader dialog', async () => {
    const env = installSpeechAndMediaEnv({ onLine: false });
    pageState.page.url = new URL('http://localhost/saved');
    pageState.page.data = {
      userId: 'admin',
      sessionId: 'sess-live',
      feeds: [],
      totalFeeds: 0,
      pausedFeeds: 0,
      feedCategories: [],
      pinnedSearches: [],
      globalSettings: { articleOpenMode: 'app', hideOnOpen: false },
    };

    env.sessionStorage.setItem(
      'feed-me-maybe:reader-queue',
      JSON.stringify({
        ids: ['cached-1', 'cached-2'],
        dismissedIds: [],
        source: '/saved',
        scope: 'admin',
      }),
    );

    const cachedRecords = [
      {
        id: 'cached-1',
        scope: 'admin',
        key: 'admin\u0000cached-1',
        cacheVersion: 'v1',
        cachedAt: 1000,
        updatedAt: 1000,
        url: 'https://example.com/cached-1',
        title: 'Cached Offline Deep Dive',
        author: 'Leslie Lamport',
        feed_title: 'Distributed Systems',
        image_url: 'https://cdn.example.com/paxos.png',
        content:
          '<h2>State Machines</h2><p id="cp-1">Logical clocks order distributed events.</p><h2>Consensus</h2><p id="cp-2">Quorums guarantee safety across replicas.</p>',
        read: false,
        saved: true,
        hidden: false,
      },
      {
        id: 'cached-2',
        scope: 'admin',
        key: 'admin\u0000cached-2',
        cacheVersion: 'v1',
        cachedAt: 900,
        updatedAt: 900,
        url: 'https://example.com/cached-2',
        title: 'Cached Followup Note',
        feed_title: 'Distributed Systems',
        content:
          '<p id="cp-next">Short followup without multiple headings.</p>',
        read: false,
        saved: true,
        hidden: false,
      },
    ];
    offlineMocks.getCachedArticles.mockResolvedValue(cachedRecords);

    let openCachedArticleFn:
      | ((
          article: Record<string, unknown>,
          options?: { origin?: string | null; autoStartSpeech?: boolean },
        ) => Promise<void>)
      | undefined;

    const children = createRawSnippet(() => {
      openCachedArticleFn = getContext('openCachedArticle');
      return {
        render: () => '<section id="saved-list">Saved Offline List</section>',
      };
    });

    mounted = mount(Layout, {
      target: domEnv.container,
      props: {
        data: pageState.page.data as never,
        children,
      },
    });
    flushSync();
    await tick();

    expect(openCachedArticleFn).toBeTypeOf('function');
    await openCachedArticleFn!(cachedRecords[0]!, { origin: '/saved' });
    flushSync();
    await tick();

    const dialog = domEnv.container.querySelector<HTMLDialogElement>(
      'dialog[aria-labelledby="offline-article-title"]',
    )!;
    expect(dialog).not.toBeNull();
    expect(dialog.hasAttribute('open')).toBe(true);
    expect(
      dialog.querySelector('#offline-article-title')?.textContent,
    ).toContain('Cached Offline Deep Dive');

    // 1. Collapsible Table of contents outline rendered for >= 2 headings
    const outlineNav = dialog.querySelector(
      'nav[aria-label="Table of contents"]',
    )!;
    expect(outlineNav).not.toBeNull();
    const outlineToggle = outlineNav.querySelector('button')!;
    expect(outlineToggle.getAttribute('aria-expanded')).toBe('false');
    outlineToggle.click();
    flushSync();
    expect(outlineToggle.getAttribute('aria-expanded')).toBe('true');
    expect(
      outlineNav.querySelectorAll('#cached-reader-outline-list a').length,
    ).toBe(2);

    // 2. Local TTS controls, voice selection, MediaSession, and paragraph tap
    const cachedListenBtn = dialog.querySelector<HTMLButtonElement>(
      'button[aria-label="Listen to offline article"]',
    )!;
    expect(cachedListenBtn).not.toBeNull();
    cachedListenBtn.click();
    flushSync();

    expect(env.utterances.at(-1)?.text).toBe('Cached Offline Deep Dive');
    expect(env.mediaSession.playbackState).toBe('playing');
    expect(env.mediaSession.metadata).toMatchObject({
      title: 'Cached Offline Deep Dive',
      artist: 'Leslie Lamport',
      album: 'Distributed Systems',
    });

    const cp2 = dialog.querySelectorAll<HTMLElement>('.prose-glass p')[1]!;
    expect(cp2).toBeDefined();
    const tapEv = new MouseEvent('click', { bubbles: true, cancelable: true });
    Object.defineProperty(tapEv, 'button', { value: 0 });
    cp2.dispatchEvent(tapEv);
    flushSync();

    expect(env.utterances.at(-1)?.text).toBe(
      'Quorums guarantee safety across replicas.',
    );
    expect(cp2.getAttribute('data-tts-active')).toBe('true');

    // 3. Auto-advance across cachedQueueNeighbors.next without network requests
    dialog
      .querySelector<HTMLButtonElement>(
        '[data-cached-reader-speech-auto-advance]',
      )!
      .click();
    flushSync();

    env.utterances.at(-1)?.onend?.();
    await vi.waitFor(() => {
      expect(
        dialog.querySelector('#offline-article-title')?.textContent,
      ).toContain('Cached Followup Note');
    });
    flushSync();
    await tick();
    await new Promise((r) => setTimeout(r, 20));
    flushSync();

    expect(env.utterances.at(-1)?.text).toBe('Cached Followup Note');
    // Followup has < 2 headings -> Table of contents omitted
    expect(
      dialog.querySelector('nav[aria-label="Table of contents"]'),
    ).toBeNull();
    expect(csrfMocks.fetchWithCsrf).not.toHaveBeenCalled();

    // 4. Closing cachedReader cancels active utterance and clears MediaSession
    env.speechSynthesis.cancel.mockClear();
    dialog.close();
    flushSync();

    expect(env.speechSynthesis.cancel).toHaveBeenCalled();
    expect(env.mediaSession.playbackState).toBe('none');
    expect(env.mediaSession.metadata).toBeNull();
  });

  it('preserves keyboard focus across cachedReader Listen/Pause/Resume toggle, Stop/onend teardown, and aria-disabled speech boundaries', async () => {
    const env = installSpeechAndMediaEnv({ onLine: false });
    pageState.page.url = new URL('http://localhost/saved');
    pageState.page.data = {
      userId: 'admin',
      sessionId: 'sess-live',
      feeds: [],
      totalFeeds: 0,
      pausedFeeds: 0,
      feedCategories: [],
      pinnedSearches: [],
      globalSettings: { articleOpenMode: 'app', hideOnOpen: false },
    };

    const cachedRecord = {
      id: 'cached-focus-1',
      scope: 'admin',
      key: 'admin\u0000cached-focus-1',
      cacheVersion: 'v1',
      cachedAt: 1000,
      updatedAt: 1000,
      url: 'https://example.com/cached-focus-1',
      title: 'Keyboard Focus Offline Story',
      feed_title: 'Accessibility Weekly',
      content: '<p id="cf-1">Single spoken paragraph for boundary checks.</p>',
      read: false,
      saved: true,
      hidden: false,
    };
    offlineMocks.getCachedArticles.mockResolvedValue([cachedRecord]);

    let openCachedArticleFn:
      | ((
          article: Record<string, unknown>,
          options?: { origin?: string | null; autoStartSpeech?: boolean },
        ) => Promise<void>)
      | undefined;

    const children = createRawSnippet(() => {
      openCachedArticleFn = getContext('openCachedArticle');
      return {
        render: () => '<section id="saved-list">Saved Offline List</section>',
      };
    });

    mounted = mount(Layout, {
      target: domEnv.container,
      props: {
        data: pageState.page.data as never,
        children,
      },
    });
    flushSync();
    await tick();

    await openCachedArticleFn!(cachedRecord, { origin: '/saved' });
    flushSync();
    await tick();

    const dialog = domEnv.container.querySelector<HTMLDialogElement>(
      'dialog[aria-labelledby="offline-article-title"]',
    )!;
    expect(dialog.hasAttribute('open')).toBe(true);

    // 1. Persistent Listen/Pause/Resume toggle keeps the exact same DOM node & focus
    const toggleBtn = dialog.querySelector<HTMLButtonElement>(
      'button[aria-label="Listen to offline article"]',
    )!;
    expect(toggleBtn).not.toBeNull();
    toggleBtn.focus();
    expect(document.activeElement).toBe(toggleBtn);

    toggleBtn.click();
    flushSync();
    expect(document.activeElement).toBe(toggleBtn);
    expect(toggleBtn.textContent?.trim()).toBe('Pause');
    expect(toggleBtn.getAttribute('aria-label')).toBe('Pause reading aloud');

    toggleBtn.click();
    flushSync();
    expect(document.activeElement).toBe(toggleBtn);
    expect(toggleBtn.textContent?.trim()).toBe('Resume');
    expect(toggleBtn.getAttribute('aria-label')).toBe('Resume reading aloud');

    toggleBtn.click();
    flushSync();
    expect(document.activeElement).toBe(toggleBtn);
    expect(toggleBtn.textContent?.trim()).toBe('Pause');

    // 2. Boundary buttons use aria-disabled="true" (never native disabled), retain focus, and block click/Enter/Space while allowing Tab/Escape
    const prevBlockBtn = dialog.querySelector<HTMLButtonElement>(
      'button[aria-label="Previous spoken block"]',
    )!;
    const nextBlockBtn = dialog.querySelector<HTMLButtonElement>(
      'button[aria-label="Next spoken block"]',
    )!;
    const slowerBtn = dialog.querySelector<HTMLButtonElement>(
      'button[aria-label="Slower speech speed"]',
    )!;
    const fasterBtn = dialog.querySelector<HTMLButtonElement>(
      'button[aria-label="Faster speech speed"]',
    )!;
    const stopBtn = dialog.querySelector<HTMLButtonElement>(
      'button[aria-label="Stop reading aloud"]',
    )!;

    expect(prevBlockBtn.disabled).toBe(false);
    expect(prevBlockBtn.getAttribute('aria-disabled')).toBe('true');
    expect(nextBlockBtn.disabled).toBe(false);
    expect(nextBlockBtn.getAttribute('aria-disabled')).toBe('false');

    prevBlockBtn.focus();
    const utteranceCountBefore = env.utterances.length;
    const prevClickEv = new MouseEvent('click', {
      bubbles: true,
      cancelable: true,
    });
    prevBlockBtn.dispatchEvent(prevClickEv);
    expect(prevClickEv.defaultPrevented).toBe(true);
    expect(env.utterances.length).toBe(utteranceCountBefore);
    expect(document.activeElement).toBe(prevBlockBtn);

    const prevEnterEv = new KeyboardEvent('keydown', {
      key: 'Enter',
      bubbles: true,
      cancelable: true,
    });
    prevBlockBtn.dispatchEvent(prevEnterEv);
    expect(prevEnterEv.defaultPrevented).toBe(true);

    const prevSpaceEv = new KeyboardEvent('keydown', {
      key: ' ',
      bubbles: true,
      cancelable: true,
    });
    prevBlockBtn.dispatchEvent(prevSpaceEv);
    expect(prevSpaceEv.defaultPrevented).toBe(true);

    const prevTabEv = new KeyboardEvent('keydown', {
      key: 'Tab',
      bubbles: true,
      cancelable: true,
    });
    prevBlockBtn.dispatchEvent(prevTabEv);
    expect(prevTabEv.defaultPrevented).toBe(false);

    // Advance to final block -> Next becomes aria-disabled="true" and retains focus
    nextBlockBtn.focus();
    nextBlockBtn.click();
    flushSync();
    expect(nextBlockBtn.disabled).toBe(false);
    expect(nextBlockBtn.getAttribute('aria-disabled')).toBe('true');
    expect(document.activeElement).toBe(nextBlockBtn);

    // Step Slower to MIN_SPEECH_RATE -> aria-disabled="true", retains focus, blocks repeat activation
    slowerBtn.focus();
    for (let step = 0; step < 8; step += 1) {
      if (slowerBtn.getAttribute('aria-disabled') === 'true') break;
      slowerBtn.click();
      flushSync();
    }
    expect(slowerBtn.disabled).toBe(false);
    expect(slowerBtn.getAttribute('aria-disabled')).toBe('true');
    expect(document.activeElement).toBe(slowerBtn);

    const slowerClickEv = new MouseEvent('click', {
      bubbles: true,
      cancelable: true,
    });
    slowerBtn.dispatchEvent(slowerClickEv);
    expect(slowerClickEv.defaultPrevented).toBe(true);

    // Step Faster to MAX_SPEECH_RATE -> aria-disabled="true", retains focus, blocks repeat activation
    fasterBtn.focus();
    for (let step = 0; step < 12; step += 1) {
      if (fasterBtn.getAttribute('aria-disabled') === 'true') break;
      fasterBtn.click();
      flushSync();
    }
    expect(fasterBtn.disabled).toBe(false);
    expect(fasterBtn.getAttribute('aria-disabled')).toBe('true');
    expect(document.activeElement).toBe(fasterBtn);

    // 3. Activating Stop moves focus to the persistent Listen toggle button (never BODY)
    stopBtn.focus();
    expect(document.activeElement).toBe(stopBtn);
    stopBtn.click();
    flushSync();
    await tick();

    expect(toggleBtn.textContent?.trim()).toBe('Listen');
    expect(document.activeElement).toBe(toggleBtn);
    expect(document.activeElement).not.toBe(document.body);

    // 4. Natural playback completion (onend on final block) while focused on Next moves focus to Listen toggle
    toggleBtn.click();
    flushSync();
    const activeNextBtn = dialog.querySelector<HTMLButtonElement>(
      'button[aria-label="Next spoken block"]',
    )!;
    activeNextBtn.focus();
    activeNextBtn.click();
    flushSync();
    expect(document.activeElement).toBe(activeNextBtn);

    env.utterances.at(-1)?.onend?.();
    flushSync();
    await tick();

    expect(toggleBtn.textContent?.trim()).toBe('Listen');
    expect(document.activeElement).toBe(toggleBtn);
    expect(document.activeElement).not.toBe(document.body);
  });

  it('reconciles paused storage sync, [ outline focus transfer, archive_url fragments, and safe cancel in cachedReader', async () => {
    const env = installSpeechAndMediaEnv({ onLine: false });
    pageState.page.url = new URL('http://localhost/saved');
    pageState.page.data = {
      userId: 'admin',
      sessionId: 'sess-live',
      feeds: [],
      totalFeeds: 0,
      pausedFeeds: 0,
      feedCategories: [],
      pinnedSearches: [],
      globalSettings: { articleOpenMode: 'app', hideOnOpen: false },
    };

    const cachedRecord = {
      id: 'cached-parity-1',
      scope: 'admin',
      key: 'admin\u0000cached-parity-1',
      cacheVersion: 'v1',
      cachedAt: 1000,
      updatedAt: 1000,
      url: 'https://example.com/original-post',
      archive_url: 'https://archive.example.org/snapshot-42',
      title: 'Offline Parity Verification',
      feed_title: 'Parity Journal',
      content:
        '<h2 id="intro">Intro</h2><p id="p-1">First paragraph <a id="archive-frag-link" href="https://archive.example.org/snapshot-42#deep-dive">jump via archive</a>.</p><h2 id="deep-dive">Deep Dive</h2><p id="p-2">Second paragraph body.</p>',
      read: false,
      saved: true,
      hidden: false,
    };
    offlineMocks.getCachedArticles.mockResolvedValue([cachedRecord]);

    let openCachedArticleFn:
      | ((
          article: Record<string, unknown>,
          options?: { origin?: string | null; autoStartSpeech?: boolean },
        ) => Promise<void>)
      | undefined;

    const children = createRawSnippet(() => {
      openCachedArticleFn = getContext('openCachedArticle');
      return {
        render: () => '<section id="saved-list">Saved Offline List</section>',
      };
    });

    mounted = mount(Layout, {
      target: domEnv.container,
      props: {
        data: pageState.page.data as never,
        children,
      },
    });
    flushSync();
    await tick();

    await openCachedArticleFn!(cachedRecord, { origin: '/saved' });
    flushSync();
    await tick();

    const dialog = domEnv.container.querySelector<HTMLDialogElement>(
      'dialog[aria-labelledby="offline-article-title"]',
    )!;
    expect(dialog.hasAttribute('open')).toBe(true);

    // 1. Pressing `[` opens #cached-reader-outline-list and transfers focus into the outline link
    const openOutlineEv = new KeyboardEvent('keydown', {
      key: '[',
      bubbles: true,
      cancelable: true,
    });
    dialog.dispatchEvent(openOutlineEv);
    expect(openOutlineEv.defaultPrevented).toBe(true);
    flushSync();
    await tick();

    const outlineLinks = dialog.querySelectorAll<HTMLAnchorElement>(
      '#cached-reader-outline-list a[href]',
    );
    expect(outlineLinks.length).toBe(2);
    expect(document.activeElement).toBe(outlineLinks[0]);

    // 2. Clicking a fragment link matching archive_url resolves and focuses the in-document heading
    const archiveLink = dialog.querySelector<HTMLAnchorElement>(
      '.prose-glass a[href*="archive.example.org"]',
    )!;
    expect(archiveLink).not.toBeNull();
    const clickEv = new MouseEvent('click', {
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(clickEv, 'button', { value: 0 });
    archiveLink.dispatchEvent(clickEv);
    expect(clickEv.defaultPrevented).toBe(true);
    expect(document.activeElement?.textContent?.trim()).toBe('Deep Dive');

    // 3. Paused offline speech cancels synthesis on cross-tab rate/voice storage update and resumes with new prefs
    const toggleBtn = dialog.querySelector<HTMLButtonElement>(
      'button[aria-label="Listen to offline article"]',
    )!;
    toggleBtn.click();
    flushSync();
    toggleBtn.click(); // Pause
    flushSync();
    expect(toggleBtn.textContent?.trim()).toBe('Resume');

    env.speechSynthesis.cancel.mockClear();
    env.localStorage.setItem('feed-me-maybe:speech-rate', '1.5');
    env.localStorage.setItem('feed-me-maybe:speech-voice', 'voice.fr.thomas');
    const storageEv = new Event('storage');
    Object.defineProperty(storageEv, 'key', {
      value: 'feed-me-maybe:speech-rate',
    });
    window.dispatchEvent(storageEv);
    flushSync();

    expect(env.speechSynthesis.cancel).toHaveBeenCalledTimes(1);

    // Resuming restarts utterance with updated rate and voice
    toggleBtn.click();
    flushSync();
    expect(env.utterances.at(-1)?.rate).toBe(1.5);
    expect(env.utterances.at(-1)?.voice?.voiceURI).toBe('voice.fr.thomas');

    // 4. Throwing speechSynthesis.cancel() during paused skip/rate/voice/storage updates does not crash
    toggleBtn.click(); // Pause again
    flushSync();
    env.speechSynthesis.cancel.mockImplementationOnce(() => {
      throw new Error('cancel failed');
    });
    const nextBlockBtn = dialog.querySelector<HTMLButtonElement>(
      'button[aria-label="Next spoken block"]',
    )!;
    expect(() => {
      nextBlockBtn.click();
      flushSync();
    }).not.toThrow();
  });
});
