import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import AudioMiniPlayer from './AudioMiniPlayer.svelte';
import {
  readEnclosureResumePosition,
  writeEnclosureResumePosition,
} from '#lib/client/enclosure-playback.ts';
import {
  configureAudioPlayerForTests,
  getAudioPlayerState,
  loadAndPlayAudio,
  resetAudioPlayerForTests,
} from '#lib/stores/audio-player.svelte.ts';
import { setupDomTestEnv, type DomTestEnv } from '#lib/test-utils/dom.ts';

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
      return store.get(key) ?? null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, value);
    },
  };
}

function bindMediaProps(el: HTMLAudioElement, initialDuration = 1800) {
  let currentTime = 0;
  let playbackRate = 1;
  const playMock = vi.fn(() => Promise.resolve());
  const pauseMock = vi.fn();
  const loadMock = vi.fn();

  Object.defineProperty(el, 'duration', {
    configurable: true,
    get: () => initialDuration,
  });
  Object.defineProperty(el, 'currentTime', {
    configurable: true,
    get: () => currentTime,
    set: (value: number) => {
      currentTime = value;
    },
  });
  Object.defineProperty(el, 'playbackRate', {
    configurable: true,
    get: () => playbackRate,
    set: (value: number) => {
      playbackRate = value;
    },
  });
  Object.defineProperty(el, 'play', {
    configurable: true,
    value: playMock,
  });
  Object.defineProperty(el, 'pause', {
    configurable: true,
    value: pauseMock,
  });
  Object.defineProperty(el, 'load', {
    configurable: true,
    value: loadMock,
  });

  return {
    playMock,
    pauseMock,
    loadMock,
    getCurrentTime: () => currentTime,
    setCurrentTime: (value: number) => {
      currentTime = value;
    },
    getPlaybackRate: () => playbackRate,
  };
}

describe('AudioMiniPlayer component', () => {
  let env: DomTestEnv;
  let storage: Storage;
  let mounted: Record<string, unknown> | null = null;

  beforeEach(() => {
    env = setupDomTestEnv();
    storage = createMemoryStorage();
    resetAudioPlayerForTests();
    configureAudioPlayerForTests({
      storage,
      mediaSession: null,
      offline: false,
    });
  });

  afterEach(async () => {
    if (mounted) {
      await unmount(mounted);
      mounted = null;
    }
    resetAudioPlayerForTests();
    env.cleanup();
    vi.restoreAllMocks();
  });

  it('mounts persistent <audio> element when idle and renders docked mini-player controls when active', async () => {
    mounted = mount(AudioMiniPlayer, {
      target: env.container,
      props: { inert: false, offline: false },
    });
    flushSync();

    const audioEl = env.container.querySelector<HTMLAudioElement>(
      '#root-audio-player-element',
    )!;
    expect(audioEl).not.toBeNull();
    expect(env.container.querySelector('#audio-mini-player')).toBeNull();

    const media = bindMediaProps(audioEl, 1800);
    writeEnclosureResumePosition('ep-42', 120, 1800, storage);

    await loadAndPlayAudio({
      articleId: 'ep-42',
      articleTitle: 'Podcast Episode 42',
      feedTitle: 'Daily Dispatch',
      enclosureUrl: 'https://cdn.example.com/ep42.mp3',
      durationSeconds: 1800,
    });
    flushSync();

    const bar = env.container.querySelector('#audio-mini-player');
    expect(bar).not.toBeNull();

    const link = env.container.querySelector<HTMLAnchorElement>(
      '#audio-mini-player-link',
    )!;
    expect(link.getAttribute('href')).toBe('/articles/ep-42');
    expect(link.textContent?.trim()).toBe('Podcast Episode 42');

    // Before loadedmetadata, skip buttons are disabled.
    const skipBack = env.container.querySelector<HTMLButtonElement>(
      '#audio-mini-player-skip-back',
    )!;
    const skipForward = env.container.querySelector<HTMLButtonElement>(
      '#audio-mini-player-skip-forward',
    )!;
    expect(skipBack.disabled).toBe(true);
    expect(skipForward.disabled).toBe(true);

    audioEl.dispatchEvent(new env.window.Event('loadedmetadata'));
    flushSync();

    expect(skipBack.disabled).toBe(false);
    expect(skipForward.disabled).toBe(false);
    expect(media.getCurrentTime()).toBe(120);

    // Skip controls seek and persist resume position.
    skipForward.click();
    flushSync();
    expect(media.getCurrentTime()).toBe(150);
    expect(readEnclosureResumePosition('ep-42', storage)).toBe(150);

    skipBack.click();
    flushSync();
    expect(media.getCurrentTime()).toBe(135);

    // Speed selector updates playbackRate.
    const speedSelect = env.container.querySelector<HTMLSelectElement>(
      '#audio-mini-player-speed',
    )!;
    for (const option of Array.from(speedSelect.querySelectorAll('option'))) {
      if (option.value === '1.5') {
        option.setAttribute('selected', '');
      } else {
        option.removeAttribute('selected');
      }
    }
    speedSelect.dispatchEvent(
      new env.window.Event('change', { bubbles: true }),
    );
    flushSync();
    expect(media.getPlaybackRate()).toBe(1.5);
    expect(getAudioPlayerState().playbackRate).toBe(1.5);

    // Error event renders accessible alert and canplay clears it.
    audioEl.dispatchEvent(new env.window.Event('error'));
    flushSync();
    const errEl = env.container.querySelector('#audio-mini-player-error');
    expect(errEl).not.toBeNull();
    expect(errEl?.getAttribute('role')).toBe('alert');

    audioEl.dispatchEvent(new env.window.Event('canplay'));
    flushSync();
    expect(env.container.querySelector('#audio-mini-player-error')).toBeNull();

    // Dismiss button pauses, flushes resume position, and hides mini-player.
    media.setCurrentTime(222);
    const closeBtn = env.container.querySelector<HTMLButtonElement>(
      '#audio-mini-player-close',
    )!;
    closeBtn.click();
    flushSync();

    expect(media.pauseMock).toHaveBeenCalled();
    expect(readEnclosureResumePosition('ep-42', storage)).toBe(222);
    expect(env.container.querySelector('#audio-mini-player')).toBeNull();
  });
});
