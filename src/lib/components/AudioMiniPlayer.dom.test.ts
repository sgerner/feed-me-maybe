import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { flushSync, mount, unmount } from 'svelte';
import { SvelteMap } from 'svelte/reactivity';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import AudioMiniPlayer from './AudioMiniPlayer.svelte';
import {
  readEnclosureAudioQueue,
  readEnclosureResumePosition,
  writeEnclosureResumePosition,
} from '#lib/client/enclosure-playback.ts';
import {
  configureAudioPlayerForTests,
  enqueueAudioTrack,
  getAudioPlayerState,
  loadAndPlayAudio,
  resetAudioPlayerForTests,
  type AudioTrack,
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

  it('defines fixed-overlay offsets for .reader-return-pill and .app-toasts when .audio-mini-player is mounted', () => {
    const css = readFileSync(resolve(process.cwd(), 'src/app.css'), 'utf8');

    // Desktop (>=768px) return-pill and guarded toast offsets
    expect(css).toMatch(
      /body:has\(\.audio-mini-player\)\s+\.reader-return-pill\s*\{\s*bottom:\s*calc\(\s*var\(--fmm-mini-player-height\)\s*\+\s*var\(--fmm-reader-toast-bottom\)\s*-\s*0\.125rem\s*\);/,
    );
    expect(css).toMatch(
      /body:not\(:has\(\[data-reader-more\]\[open\]\)\):has\(\.audio-mini-player\):has\(\s*\.reader-action-bar\s*\):has\(\[data-reader-return-pill\]\)\s*\.app-toasts\s*\{\s*bottom:\s*calc\(\s*var\(--fmm-mini-player-height\)\s*\+\s*var\(--fmm-reader-toast-bottom\)\s*\+\s*3rem\s*\);/,
    );

    // Mobile (<=767px) return-pill offsets with and without .mobile-status-strip
    expect(css).toMatch(
      /body:has\(\.audio-mini-player\)\s+\.reader-return-pill\s*\{\s*bottom:\s*calc\(\s*var\(--fmm-reader-toast-bottom\)\s*\+\s*var\(--fmm-mini-player-height\)\s*-\s*0\.125rem\s*\);/,
    );
    expect(css).toMatch(
      /body:has\(\.audio-mini-player\):has\(\.mobile-status-strip\)\s+\.reader-return-pill\s*\{\s*bottom:\s*calc\(\s*var\(--fmm-reader-toast-bottom\)\s*\+\s*var\(--fmm-mobile-status-height\)\s*\+\s*var\(--fmm-mini-player-height\)\s*\);/,
    );

    // Mobile (<=767px) .app-toasts offsets combining .audio-mini-player with .mobile-status-strip, [data-reader-return-pill], and .reader-action-bar-tts
    expect(css).toMatch(
      /body:not\(:has\(\[data-reader-more\]\[open\]\)\):has\(\.audio-mini-player\):has\(\s*\.mobile-status-strip\s*\)\s*\.app-toasts\s*\{\s*bottom:\s*calc\(\s*var\(--fmm-mobile-nav-height\)\s*\+\s*var\(--fmm-mobile-status-height\)\s*\+\s*var\(--fmm-mini-player-height\)\s*\+\s*1\.25rem\s*\+\s*env\(safe-area-inset-bottom\)\s*\);/,
    );
    expect(css).toMatch(
      /body:not\(:has\(\[data-reader-more\]\[open\]\)\):has\(\.audio-mini-player\):has\(\s*\.reader-action-bar\s*\):has\(\[data-reader-return-pill\]\)\s*\.app-toasts\s*\{\s*bottom:\s*calc\(\s*var\(--fmm-reader-toast-bottom\)\s*\+\s*var\(--fmm-mini-player-height\)\s*\+\s*3rem\s*\);/,
    );
    expect(css).toMatch(
      /body:not\(:has\(\[data-reader-more\]\[open\]\)\):has\(\.audio-mini-player\):has\(\s*\.reader-action-bar\s*\):has\(\.mobile-status-strip\)\s*\.app-toasts\s*\{\s*bottom:\s*calc\(\s*var\(--fmm-reader-toast-bottom\)\s*\+\s*var\(--fmm-mobile-status-height\)\s*\+\s*var\(--fmm-mini-player-height\)\s*\);/,
    );
    expect(css).toMatch(
      /body:not\(:has\(\[data-reader-more\]\[open\]\)\):has\(\.audio-mini-player\):has\(\s*\.reader-action-bar\s*\):has\(\.mobile-status-strip\):has\(\[data-reader-return-pill\]\)\s*\.app-toasts\s*\{\s*bottom:\s*calc\(\s*var\(--fmm-reader-toast-bottom\)\s*\+\s*var\(--fmm-mobile-status-height\)\s*\+\s*var\(--fmm-mini-player-height\)\s*\+\s*3rem\s*\);/,
    );
    expect(css).toMatch(
      /body:not\(:has\(\[data-reader-more\]\[open\]\)\):has\(\.audio-mini-player\):has\(\s*\.reader-action-bar-tts\s*\):has\(\.mobile-status-strip\):has\(\[data-reader-return-pill\]\)\s*\.app-toasts\s*\{\s*bottom:\s*calc\(\s*var\(--fmm-reader-bar-height\)\s*\*\s*2\s*\+\s*var\(--fmm-mobile-status-height\)\s*\+\s*var\(--fmm-mini-player-height\)\s*\+\s*1rem\s*\+\s*3rem\s*\+\s*env\(safe-area-inset-bottom\)\s*\);/,
    );
  });

  it('wraps .audio-mini-player-controls on mobile, restores single-row layout on desktop, and enforces 44px coarse-pointer targets', () => {
    const css = readFileSync(resolve(process.cwd(), 'src/app.css'), 'utf8');

    // Mobile height token clears wrapped controls + coarse touch targets; desktop keeps 4.25rem
    expect(css).toMatch(/--fmm-mini-player-height:\s*7\.5rem;/);
    expect(css).toMatch(
      /@media\s*\(min-width:\s*768px\)\s*\{\s*:root\s*\{\s*--fmm-mini-player-height:\s*4\.25rem;/,
    );

    // Narrow-screen wrapping + full-width progress row
    expect(css).toMatch(
      /\.audio-mini-player-controls\s*\{[^}]*flex-wrap:\s*wrap;/,
    );
    expect(css).toMatch(
      /\.audio-mini-player-progress\s*\{[^}]*flex:\s*1 0 100%;[^}]*order:\s*1;/,
    );

    // Desktop (>=768px) restores single-row layout
    expect(css).toMatch(
      /@media\s*\(min-width:\s*768px\)\s*\{[\s\S]*?\.audio-mini-player-controls\s*\{[^}]*flex-wrap:\s*nowrap;[\s\S]*?\.audio-mini-player-progress\s*\{[^}]*flex:\s*1 1 auto;[^}]*order:\s*0;/,
    );

    // Coarse-pointer 44px (2.75rem) targets include mini-player controls and .reader-diff-toggle
    const coarseMatch = css.match(
      /@media\s*\(pointer:\s*coarse\)\s*\{([\s\S]*?)\n\}/,
    );
    expect(coarseMatch).not.toBeNull();
    const coarseBlock = coarseMatch![1];
    expect(coarseBlock).toContain('.audio-mini-player-btn');
    expect(coarseBlock).toContain('.audio-mini-player-speed');
    expect(coarseBlock).toContain('.reader-diff-toggle');
    expect(coarseBlock).toContain('min-width: 2.75rem;');
    expect(coarseBlock).toContain('min-height: 2.75rem;');

    // Cascade-safe coarse-pointer override appears after base .audio-mini-player-speed declaration
    const baseSpeedIdx = css.indexOf('.audio-mini-player-speed {');
    const trailingCoarseIdx = css.indexOf(
      '@media (pointer: coarse) {\n  .audio-mini-player-btn,\n  .audio-mini-player-speed {',
    );
    expect(baseSpeedIdx).toBeGreaterThan(-1);
    expect(trailingCoarseIdx).toBeGreaterThan(baseSpeedIdx);

    // Mobile (<768px) popover anchors to fixed .audio-mini-player bar within viewport margins
    expect(css).toMatch(
      /\.audio-mini-player-queue-wrap\s*\{[^}]*position:\s*static;/,
    );
    expect(css).toMatch(
      /\.audio-mini-player-queue-popover\s*\{[^}]*left:\s*0\.75rem;[^}]*right:\s*0\.75rem;[^}]*width:\s*auto;[^}]*max-width:\s*22rem;[^}]*margin-inline-start:\s*auto;/,
    );

    // Desktop (>=768px) restores popover anchoring to .audio-mini-player-queue-wrap
    expect(css).toMatch(
      /@media\s*\(min-width:\s*768px\)\s*\{[\s\S]*?\.audio-mini-player-queue-wrap\s*\{[^}]*position:\s*relative;[\s\S]*?\.audio-mini-player-queue-popover\s*\{[^}]*left:\s*auto;[^}]*right:\s*0;[^}]*width:\s*min\(22rem,\s*calc\(100vw - 1\.5rem\)\);/,
    );

    // Cascade-safe coarse-pointer 44px touch targets and wrapping for queue popover controls
    const baseClearIdx = css.indexOf('.audio-mini-player-queue-clear {');
    const baseActionIdx = css.indexOf('.audio-mini-player-queue-action-btn {');
    const queueCoarseIdx = css.indexOf(
      '@media (pointer: coarse) {\n  .audio-mini-player-queue-action-btn,\n  .audio-mini-player-queue-clear {',
    );
    expect(baseClearIdx).toBeGreaterThan(-1);
    expect(baseActionIdx).toBeGreaterThan(-1);
    expect(queueCoarseIdx).toBeGreaterThan(baseClearIdx);
    expect(queueCoarseIdx).toBeGreaterThan(baseActionIdx);

    const queueCoarseMatch = css
      .slice(queueCoarseIdx)
      .match(/@media\s*\(pointer:\s*coarse\)\s*\{([\s\S]*?)\n\}/);
    expect(queueCoarseMatch).not.toBeNull();
    const queueCoarseBlock = queueCoarseMatch![1];
    expect(queueCoarseBlock).toContain('min-width: 2.75rem;');
    expect(queueCoarseBlock).toContain('min-height: 2.75rem;');
    expect(queueCoarseBlock).toMatch(
      /\.audio-mini-player-queue-clear\s*\{[^}]*display:\s*inline-flex;[^}]*align-items:\s*center;[^}]*justify-content:\s*center;/,
    );
    expect(queueCoarseBlock).toMatch(
      /\.audio-mini-player-queue-item\s*\{[^}]*flex-wrap:\s*wrap;/,
    );
  });

  it('renders Next button and Up Next popover with play, reorder, remove, clear, and Escape dismissal', async () => {
    mounted = mount(AudioMiniPlayer, {
      target: env.container,
      props: { inert: false, offline: false },
    });
    flushSync();

    const audioEl = env.container.querySelector<HTMLAudioElement>(
      '#root-audio-player-element',
    )!;
    bindMediaProps(audioEl, 1800);

    await loadAndPlayAudio({
      articleId: 'ep-1',
      articleTitle: 'Episode One',
      feedTitle: 'Daily Dispatch',
      enclosureUrl: 'https://cdn.example.com/ep1.mp3',
      durationSeconds: 1800,
    });
    flushSync();

    const nextBtn = env.container.querySelector<HTMLButtonElement>(
      '#audio-mini-player-next',
    )!;
    const queueToggle = env.container.querySelector<HTMLButtonElement>(
      '#audio-mini-player-queue-toggle',
    )!;
    const queueCount = env.container.querySelector<HTMLElement>(
      '#audio-mini-player-queue-count',
    )!;

    expect(nextBtn.disabled).toBe(true);
    expect(queueCount.textContent?.trim()).toBe('0');
    expect(queueToggle.getAttribute('aria-expanded')).toBe('false');

    enqueueAudioTrack(
      {
        articleId: 'ep-2',
        articleTitle: 'Episode Two',
        feedTitle: 'Daily Dispatch',
        enclosureUrl: 'https://cdn.example.com/ep2.mp3',
        durationSeconds: 1200,
      },
      'last',
    );
    enqueueAudioTrack(
      {
        articleId: 'ep-3',
        articleTitle: 'Episode Three',
        feedTitle: 'Daily Dispatch',
        enclosureUrl: 'https://cdn.example.com/ep3.mp3',
        durationSeconds: 900,
      },
      'last',
    );
    flushSync();

    expect(nextBtn.disabled).toBe(false);
    expect(queueCount.textContent?.trim()).toBe('2');

    // Open Up Next popover
    queueToggle.click();
    flushSync();
    expect(queueToggle.getAttribute('aria-expanded')).toBe('true');
    expect(
      env.container.querySelector('#audio-mini-player-queue-popover'),
    ).not.toBeNull();

    const readOrder = () =>
      Array.from(
        env.container.querySelectorAll<HTMLElement>('[data-queue-item-id]'),
      ).map((el) => el.getAttribute('data-queue-item-id'));
    expect(readOrder()).toEqual(['ep-2', 'ep-3']);

    // Move second item up
    env.container
      .querySelector<HTMLButtonElement>(
        '[data-queue-item-id="ep-3"] [data-queue-move-up]',
      )!
      .click();
    flushSync();
    expect(readOrder()).toEqual(['ep-3', 'ep-2']);

    // Move first item down
    env.container
      .querySelector<HTMLButtonElement>(
        '[data-queue-item-id="ep-3"] [data-queue-move-down]',
      )!
      .click();
    flushSync();
    expect(readOrder()).toEqual(['ep-2', 'ep-3']);

    // Play Now on ep-3 starts playback and removes it from queue
    env.container
      .querySelector<HTMLButtonElement>(
        '[data-queue-item-id="ep-3"] [data-queue-play]',
      )!
      .click();
    await Promise.resolve();
    flushSync();
    expect(getAudioPlayerState().track?.articleId).toBe('ep-3');
    expect(readOrder()).toEqual(['ep-2']);

    // Add another episode and test Remove and Clear All
    enqueueAudioTrack(
      {
        articleId: 'ep-4',
        articleTitle: 'Episode Four',
        feedTitle: 'Daily Dispatch',
        enclosureUrl: 'https://cdn.example.com/ep4.mp3',
        durationSeconds: 600,
      },
      'last',
    );
    flushSync();
    expect(readOrder()).toEqual(['ep-2', 'ep-4']);

    env.container
      .querySelector<HTMLButtonElement>(
        '[data-queue-item-id="ep-2"] [data-queue-remove]',
      )!
      .click();
    flushSync();
    expect(readOrder()).toEqual(['ep-4']);

    // Next button plays ep-4 and empties queue
    nextBtn.click();
    await Promise.resolve();
    flushSync();
    expect(getAudioPlayerState().track?.articleId).toBe('ep-4');
    expect(nextBtn.disabled).toBe(true);
    expect(queueCount.textContent?.trim()).toBe('0');

    // Enqueue and Clear All
    enqueueAudioTrack(
      {
        articleId: 'ep-5',
        articleTitle: 'Episode Five',
        feedTitle: 'Daily Dispatch',
        enclosureUrl: 'https://cdn.example.com/ep5.mp3',
        durationSeconds: 600,
      },
      'last',
    );
    flushSync();
    env.container
      .querySelector<HTMLButtonElement>('#audio-mini-player-queue-clear')!
      .click();
    flushSync();
    expect(getAudioPlayerState().queue).toEqual([]);

    // Clearing the queue keeps the popover open; Escape closes it.
    const escape = new env.window.KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    });
    env.document.body.dispatchEvent(escape);
    flushSync();
    expect(escape.defaultPrevented).toBe(true);
    expect(env.document.activeElement).toBe(queueToggle);
    expect(queueToggle.getAttribute('aria-expanded')).toBe('false');
    expect(
      env.container.querySelector('#audio-mini-player-queue-popover'),
    ).toBeNull();
  });

  const queued: AudioTrack = {
    articleId: 'q-1',
    articleTitle: 'Queued Episode',
    feedTitle: null,
    enclosureUrl: 'https://cdn.example.com/q1.mp3',
    durationSeconds: 600,
  };
  const find = <T extends Element = HTMLButtonElement>(selector: string) =>
    env.container.querySelector<T>(selector);
  function render(offline = false) {
    mounted = mount(AudioMiniPlayer, {
      target: env.container,
      props: { offline },
    });
    flushSync();
  }
  function pressEscape(prevented = false) {
    const event = new env.window.KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    });
    if (prevented) event.preventDefault();
    env.document.body.dispatchEvent(event);
    flushSync();
    return event;
  }

  it('leaves Escape alone when already handled or a modal is open above the popover', () => {
    enqueueAudioTrack(queued);
    render();
    const toggle = find('#audio-mini-player-queue-toggle')!;
    toggle.click();
    flushSync();

    pressEscape(true);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');

    const modal = env.document.createElement('div');
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    env.document.body.append(modal);
    expect(pressEscape().defaultPrevented).toBe(false);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');

    modal.remove();
    expect(pressEscape().defaultPrevented).toBe(true);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
  });

  it('shows queue controls without a track and keeps the queue reachable after close', async () => {
    enqueueAudioTrack(queued);
    render();
    expect(find('.audio-mini-player-queue-only')).not.toBeNull();
    expect(find('#audio-mini-player-next')!.disabled).toBe(false);
    for (const id of ['link', 'toggle', 'seek', 'speed', 'close']) {
      expect(find(`#audio-mini-player-${id}`)).toBeNull();
    }
    find('#audio-mini-player-queue-toggle')!.click();
    flushSync();
    expect(find('#audio-mini-player-queue-popover')).not.toBeNull();

    find('#audio-mini-player-next')!.click();
    await Promise.resolve();
    flushSync();
    expect(getAudioPlayerState().track?.articleId).toBe('q-1');

    enqueueAudioTrack({ ...queued, articleId: 'q-2' });
    flushSync();
    find('#audio-mini-player-close')!.click();
    flushSync();
    expect(getAudioPlayerState().track).toBeNull();
    expect(find('#audio-mini-player-queue-toggle')).not.toBeNull();

    find('#audio-mini-player-queue-clear')!.click();
    flushSync();
    expect(find('#audio-mini-player')).toBeNull();
  });

  it('disables Next and Play now while offline', () => {
    enqueueAudioTrack(queued);
    render(true);
    expect(find('#audio-mini-player-next')!.disabled).toBe(true);
    find('#audio-mini-player-queue-toggle')!.click();
    flushSync();
    expect(find('[data-queue-play]')!.disabled).toBe(true);
  });

  it('preserves queued episode and shows offline error when Play now is clicked before offline prop updates', async () => {
    enqueueAudioTrack(queued);
    render(false);

    find('#audio-mini-player-queue-toggle')!.click();
    flushSync();

    // Browser goes offline before the component offline prop updates.
    configureAudioPlayerForTests({
      storage,
      mediaSession: null,
      offline: true,
    });

    const playNowBtn = find('[data-queue-play]')!;
    expect(playNowBtn.disabled).toBe(false);
    playNowBtn.click();
    await Promise.resolve();
    flushSync();

    expect(getAudioPlayerState().track).toBeNull();
    expect(getAudioPlayerState().isPlaying).toBe(false);
    expect(getAudioPlayerState().queue.map((t) => t.articleId)).toEqual([
      'q-1',
    ]);
    expect(readEnclosureAudioQueue(storage).map((t) => t.articleId)).toEqual([
      'q-1',
    ]);
    const errEl = find('#audio-mini-player-error');
    expect(errEl).not.toBeNull();
    expect(errEl?.textContent).toContain('while offline');
  });

  it('controls sleep timer popover, presets, +5m extension, End of episode, Cancel, dismissal, and Up Next mutual exclusion', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-01T12:00:00Z'));
    try {
      render();
      const audioEl = find<HTMLAudioElement>('#root-audio-player-element')!;
      bindMediaProps(audioEl, 1800);

      await loadAndPlayAudio({
        articleId: 'ep-sleep',
        articleTitle: 'Bedtime Episode',
        feedTitle: 'Nightly Show',
        enclosureUrl: 'https://cdn.example.com/sleep.mp3',
        durationSeconds: 1800,
      });
      flushSync();

      const sleepToggle = find('#audio-mini-player-sleep-toggle')!;
      const queueToggle = find('#audio-mini-player-queue-toggle')!;
      expect(sleepToggle).not.toBeNull();
      expect(sleepToggle.getAttribute('aria-expanded')).toBe('false');
      expect(find('#audio-mini-player-sleep-badge')).toBeNull();

      // Open Up Next first, then open Sleep timer: Up Next closes (mutual exclusion).
      queueToggle.click();
      flushSync();
      expect(queueToggle.getAttribute('aria-expanded')).toBe('true');
      expect(find('#audio-mini-player-queue-popover')).not.toBeNull();

      sleepToggle.click();
      flushSync();
      expect(sleepToggle.getAttribute('aria-expanded')).toBe('true');
      expect(find('#audio-mini-player-sleep-popover')).not.toBeNull();
      expect(queueToggle.getAttribute('aria-expanded')).toBe('false');
      expect(find('#audio-mini-player-queue-popover')).toBeNull();

      // Opening Up Next closes Sleep timer.
      queueToggle.click();
      flushSync();
      expect(queueToggle.getAttribute('aria-expanded')).toBe('true');
      expect(sleepToggle.getAttribute('aria-expanded')).toBe('false');
      expect(find('#audio-mini-player-sleep-popover')).toBeNull();

      // Reopen Sleep timer and verify presets (15m, 30m, 45m, 60m, End of episode) and no actions when off.
      sleepToggle.click();
      flushSync();
      expect(
        find('[data-sleep-preset="900"]')?.getAttribute('aria-label'),
      ).toBe('15 minutes');
      expect(
        find('[data-sleep-preset="1800"]')?.getAttribute('aria-label'),
      ).toBe('30 minutes');
      expect(
        find('[data-sleep-preset="2700"]')?.getAttribute('aria-label'),
      ).toBe('45 minutes');
      expect(
        find('[data-sleep-preset="3600"]')?.getAttribute('aria-label'),
      ).toBe('60 minutes');
      expect(find('#audio-mini-player-sleep-end-of-episode')).not.toBeNull();
      expect(find('#audio-mini-player-sleep-extend')).toBeNull();
      expect(find('#audio-mini-player-sleep-cancel')).toBeNull();

      // Select 30m preset: arms timer, closes popover, restores focus, shows 30:00 badge with aria-hidden.
      find('[data-sleep-preset="1800"]')!.click();
      flushSync();
      expect(find('#audio-mini-player-sleep-popover')).toBeNull();
      expect(env.document.activeElement).toBe(sleepToggle);
      const sleepBadge = find('#audio-mini-player-sleep-badge');
      expect(sleepBadge?.textContent?.trim()).toBe('30:00');
      expect(sleepBadge?.getAttribute('aria-hidden')).toBe('true');
      expect(getAudioPlayerState().sleepTimerMode).toBe('duration');

      // Reopen and click +5m: extends to 35:00 immediately.
      sleepToggle.click();
      flushSync();
      const extendBtn = find('#audio-mini-player-sleep-extend')!;
      expect(extendBtn).not.toBeNull();
      expect(find('#audio-mini-player-sleep-cancel')).not.toBeNull();
      extendBtn.click();
      flushSync();
      expect(find('#audio-mini-player-sleep-badge')?.textContent?.trim()).toBe(
        '35:00',
      );

      // Select 60m preset and +5m to verify >= 1h countdown formatting (1:00:00 / 1:05:00).
      find('[data-sleep-preset="3600"]')!.click();
      flushSync();
      expect(env.document.activeElement).toBe(sleepToggle);
      expect(find('#audio-mini-player-sleep-badge')?.textContent?.trim()).toBe(
        '1:00:00',
      );
      sleepToggle.click();
      flushSync();
      find('#audio-mini-player-sleep-extend')!.click();
      flushSync();
      expect(find('#audio-mini-player-sleep-badge')?.textContent?.trim()).toBe(
        '1:05:00',
      );

      // Escape respects defaultPrevented and open modal, then closes popover and returns focus.
      pressEscape(true);
      expect(sleepToggle.getAttribute('aria-expanded')).toBe('true');

      const modal = env.document.createElement('div');
      modal.setAttribute('role', 'dialog');
      modal.setAttribute('aria-modal', 'true');
      env.document.body.append(modal);
      expect(pressEscape().defaultPrevented).toBe(false);
      expect(sleepToggle.getAttribute('aria-expanded')).toBe('true');
      modal.remove();

      expect(pressEscape().defaultPrevented).toBe(true);
      expect(env.document.activeElement).toBe(sleepToggle);
      expect(sleepToggle.getAttribute('aria-expanded')).toBe('false');
      expect(find('#audio-mini-player-sleep-popover')).toBeNull();

      // Outside pointerdown closes popover.
      sleepToggle.click();
      flushSync();
      expect(find('#audio-mini-player-sleep-popover')).not.toBeNull();
      env.document.body.dispatchEvent(
        new env.window.Event('pointerdown', { bubbles: true }),
      );
      flushSync();
      expect(find('#audio-mini-player-sleep-popover')).toBeNull();

      // Select End of episode: displays End badge, restores focus, and shows Cancel without +5m.
      sleepToggle.click();
      flushSync();
      find('#audio-mini-player-sleep-end-of-episode')!.click();
      flushSync();
      expect(env.document.activeElement).toBe(sleepToggle);
      expect(find('#audio-mini-player-sleep-badge')?.textContent?.trim()).toBe(
        'End',
      );
      expect(getAudioPlayerState().sleepTimerMode).toBe('end_of_episode');

      sleepToggle.click();
      flushSync();
      expect(find('#audio-mini-player-sleep-extend')).toBeNull();
      const cancelBtn = find('#audio-mini-player-sleep-cancel')!;
      expect(cancelBtn).not.toBeNull();
      cancelBtn.click();
      flushSync();
      expect(env.document.activeElement).toBe(sleepToggle);
      expect(getAudioPlayerState().sleepTimerMode).toBe('off');
      expect(find('#audio-mini-player-sleep-badge')).toBeNull();
      expect(find('#audio-mini-player-sleep-popover')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('clears an active duration sleep timer on unmount without leaking intervals', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-01T12:00:00Z'));
    try {
      render();
      const audioEl = find<HTMLAudioElement>('#root-audio-player-element')!;
      const media = bindMediaProps(audioEl, 1800);

      await loadAndPlayAudio({
        articleId: 'ep-unmount',
        articleTitle: 'Unmount Episode',
        feedTitle: 'Nightly Show',
        enclosureUrl: 'https://cdn.example.com/unmount.mp3',
        durationSeconds: 1800,
      });
      flushSync();

      find('#audio-mini-player-sleep-toggle')!.click();
      flushSync();
      find('[data-sleep-preset="900"]')!.click();
      flushSync();
      expect(getAudioPlayerState().sleepTimerMode).toBe('duration');

      await unmount(mounted!);
      mounted = null;

      expect(getAudioPlayerState().sleepTimerMode).toBe('off');
      expect(getAudioPlayerState().sleepTimerEndsAtMs).toBeNull();

      media.pauseMock.mockClear();
      vi.advanceTimersByTime(1000_000);
      expect(media.pauseMock).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('closes open sleep timer and Up Next popovers when inert becomes true', async () => {
    const reactiveProps = new SvelteMap<string, boolean>([['inert', false]]);
    mounted = mount(AudioMiniPlayer, {
      target: env.container,
      props: {
        get inert() {
          return reactiveProps.get('inert') ?? false;
        },
        offline: false,
      },
    });
    flushSync();

    const audioEl = find<HTMLAudioElement>('#root-audio-player-element')!;
    bindMediaProps(audioEl, 1800);

    await loadAndPlayAudio({
      articleId: 'ep-inert',
      articleTitle: 'Inert Episode',
      feedTitle: 'Daily Dispatch',
      enclosureUrl: 'https://cdn.example.com/inert.mp3',
      durationSeconds: 1800,
    });
    flushSync();

    find('#audio-mini-player-sleep-toggle')!.click();
    flushSync();
    expect(find('#audio-mini-player-sleep-popover')).not.toBeNull();

    reactiveProps.set('inert', true);
    flushSync();
    expect(find('#audio-mini-player-sleep-popover')).toBeNull();

    reactiveProps.set('inert', false);
    flushSync();
    find('#audio-mini-player-queue-toggle')!.click();
    flushSync();
    expect(find('#audio-mini-player-queue-popover')).not.toBeNull();

    reactiveProps.set('inert', true);
    flushSync();
    expect(find('#audio-mini-player-queue-popover')).toBeNull();
  });

  it('defines responsive anchoring and cascade-safe 44px coarse-pointer CSS rules for sleep timer popover', () => {
    const css = readFileSync(resolve(process.cwd(), 'src/app.css'), 'utf8');

    expect(css).toMatch(
      /\.audio-mini-player-sleep-wrap\s*\{[^}]*position:\s*static;/,
    );
    expect(css).toMatch(
      /\.audio-mini-player-sleep-popover\s*\{[^}]*left:\s*0\.75rem;[^}]*right:\s*0\.75rem;[^}]*width:\s*auto;[^}]*max-width:\s*18rem;[^}]*margin-inline-start:\s*auto;/,
    );
    expect(css).toMatch(
      /@media\s*\(min-width:\s*768px\)\s*\{[\s\S]*?\.audio-mini-player-sleep-wrap\s*\{[^}]*position:\s*relative;[\s\S]*?\.audio-mini-player-sleep-popover\s*\{[^}]*left:\s*auto;[^}]*right:\s*0;[^}]*width:\s*min\(16rem,\s*calc\(100vw - 1\.5rem\)\);/,
    );

    const basePresetIdx = css.indexOf('.audio-mini-player-sleep-preset {');
    const baseActionIdx = css.indexOf('.audio-mini-player-sleep-action {');
    const sleepCoarseIdx = css.indexOf(
      '@media (pointer: coarse) {\n  .audio-mini-player-sleep-preset,\n  .audio-mini-player-sleep-action {',
    );
    expect(basePresetIdx).toBeGreaterThan(-1);
    expect(baseActionIdx).toBeGreaterThan(-1);
    expect(sleepCoarseIdx).toBeGreaterThan(basePresetIdx);
    expect(sleepCoarseIdx).toBeGreaterThan(baseActionIdx);

    const sleepCoarseMatch = css
      .slice(sleepCoarseIdx)
      .match(/@media\s*\(pointer:\s*coarse\)\s*\{([\s\S]*?)\n\}/);
    expect(sleepCoarseMatch).not.toBeNull();
    expect(sleepCoarseMatch![1]).toContain('min-width: 2.75rem;');
    expect(sleepCoarseMatch![1]).toContain('min-height: 2.75rem;');
  });

  it('syncs speed selector with active feed override and shows subtle override indicator', async () => {
    mounted = mount(AudioMiniPlayer, {
      target: env.container,
      props: { inert: false, offline: false },
    });
    flushSync();

    const audioEl = env.container.querySelector<HTMLAudioElement>(
      '#root-audio-player-element',
    )!;
    bindMediaProps(audioEl, 1800);

    await loadAndPlayAudio({
      articleId: 'ep-override',
      articleTitle: 'Interview Episode',
      feedId: 'feed-interview',
      feedTitle: 'Interview Podcast',
      enclosureUrl: 'https://cdn.example.com/interview.mp3',
      durationSeconds: 1800,
      audioPlaybackRate: 1.5,
    });
    flushSync();

    const speedSelect = env.container.querySelector<HTMLSelectElement>(
      '#audio-mini-player-speed',
    );
    expect(speedSelect).not.toBeNull();
    expect(speedSelect!.value).toBe('1.5');
    expect(speedSelect!.getAttribute('data-feed-speed-override')).toBe('true');
    expect(
      env.container
        .querySelector('#audio-mini-player-speed-override-badge')
        ?.textContent?.trim(),
    ).toBe('Feed');

    // Switching to a track without feed override clears indicator and reverts to global speed
    await loadAndPlayAudio({
      articleId: 'ep-default',
      articleTitle: 'News Episode',
      feedId: 'feed-news',
      feedTitle: 'News Podcast',
      enclosureUrl: 'https://cdn.example.com/news.mp3',
      durationSeconds: 600,
    });
    flushSync();

    expect(speedSelect!.value).toBe('1');
    expect(speedSelect!.getAttribute('data-feed-speed-override')).toBeNull();
    expect(
      env.container.querySelector('#audio-mini-player-speed-override-badge'),
    ).toBeNull();
  });
});
