import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ENCLOSURE_PLAYBACK_RATES,
  ENCLOSURE_QUEUE_MAX_ENTRIES,
  ENCLOSURE_QUEUE_STORAGE_KEY,
  ENCLOSURE_RESUME_SAVE_INTERVAL_MS,
  readEnclosureAudioQueue,
  readEnclosureResumePosition,
  writeEnclosureAudioQueue,
  writeEnclosureResumePosition,
} from '#lib/client/enclosure-playback.ts';
import {
  attachAudioElement,
  clearAudioQueue,
  clearAudioSleepTimer,
  configureAudioPlayerForTests,
  enqueueAudioTrack,
  extendAudioSleepTimer,
  flushAudioResume,
  formatAudioTime,
  getAudioPlayerState,
  getAudioResumePosition,
  handleAudioCanPlayEvent,
  handleAudioEndedEvent,
  handleAudioErrorEvent,
  handleAudioLoadedMetadata,
  handleAudioPauseEvent,
  handleAudioPlayEvent,
  handleAudioSeekedEvent,
  handleAudioTimeUpdateEvent,
  isAudioTrackActive,
  loadAndPlayAudio,
  pauseAudio,
  playAudio,
  playNextQueuedAudio,
  playQueuedAudioTrack,
  removeQueuedAudioTrack,
  reorderAudioQueue,
  resetAudioPlayerForTests,
  seekAudioBy,
  seekAudioTo,
  setAudioPlaybackRate,
  setAudioSleepTimer,
  stopAndDismissAudio,
  syncAudioSleepTimer,
  toggleAudioPlayPause,
  type AudioTrack,
} from './audio-player.svelte.ts';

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

interface MockAudioHandle {
  el: HTMLAudioElement;
  playMock: ReturnType<typeof vi.fn>;
  pauseMock: ReturnType<typeof vi.fn>;
  loadMock: ReturnType<typeof vi.fn>;
  removeAttributeMock: ReturnType<typeof vi.fn>;
  setDuration: (value: number) => void;
  setCurrentTime: (value: number) => void;
  setError: (value: MediaError | null) => void;
  getCurrentTime: () => number;
  getPlaybackRate: () => number;
  getSrc: () => string;
  getError: () => MediaError | null;
}

function createMockAudioElement(
  initialDuration = 1800,
  options: { resolveSrc?: (value: string) => string } = {},
): MockAudioHandle {
  let src = '';
  let duration = initialDuration;
  let currentTime = 0;
  let playbackRate = 1;
  let error: MediaError | null = null;

  const playMock = vi.fn(() => Promise.resolve());
  const pauseMock = vi.fn();
  const loadMock = vi.fn(() => {
    error = null;
  });
  const removeAttributeMock = vi.fn((name: string) => {
    if (name === 'src') src = '';
  });

  const el = {
    get src() {
      return src;
    },
    set src(value: string) {
      src = options.resolveSrc ? options.resolveSrc(value) : value;
    },
    get duration() {
      return duration;
    },
    get currentTime() {
      return currentTime;
    },
    set currentTime(value: number) {
      currentTime = value;
    },
    get playbackRate() {
      return playbackRate;
    },
    set playbackRate(value: number) {
      playbackRate = value;
    },
    get error() {
      return error;
    },
    play: playMock,
    pause: pauseMock,
    load: loadMock,
    removeAttribute: removeAttributeMock,
  } as unknown as HTMLAudioElement;

  return {
    el,
    playMock,
    pauseMock,
    loadMock,
    removeAttributeMock,
    setDuration: (value: number) => {
      duration = value;
    },
    setCurrentTime: (value: number) => {
      currentTime = value;
    },
    setError: (value: MediaError | null) => {
      error = value;
    },
    getCurrentTime: () => currentTime,
    getPlaybackRate: () => playbackRate,
    getSrc: () => src,
    getError: () => error,
  };
}

interface MockMediaSessionHandle {
  session: MediaSession;
  handlers: Map<MediaSessionAction, MediaSessionActionHandler | null>;
  setPositionStateMock: ReturnType<typeof vi.fn>;
}

function createMockMediaSession(): MockMediaSessionHandle {
  const handlers = new Map<
    MediaSessionAction,
    MediaSessionActionHandler | null
  >();
  const setPositionStateMock = vi.fn();
  const session = {
    metadata: null as MediaMetadata | null,
    playbackState: 'none' as MediaSessionPlaybackState,
    setActionHandler(
      action: MediaSessionAction,
      handler: MediaSessionActionHandler | null,
    ) {
      handlers.set(action, handler);
    },
    setPositionState: setPositionStateMock,
  } as unknown as MediaSession;
  return { session, handlers, setPositionStateMock };
}

const EPISODE_1: AudioTrack = {
  articleId: 'ep-1',
  articleTitle: 'Episode One: Deep Dive',
  feedTitle: 'Tech Talk Podcast',
  enclosureUrl: 'https://cdn.example.com/ep1.mp3',
  durationSeconds: 1800,
};

const EPISODE_2: AudioTrack = {
  articleId: 'ep-2',
  articleTitle: 'Episode Two: Follow Up',
  feedTitle: 'Tech Talk Podcast',
  enclosureUrl: 'https://cdn.example.com/ep2.mp3',
  durationSeconds: 2400,
};

const EPISODE_3: AudioTrack = {
  articleId: 'ep-3',
  articleTitle: 'Episode Three: Wrap Up',
  feedTitle: 'Tech Talk Podcast',
  enclosureUrl: 'https://cdn.example.com/ep3.mp3',
  durationSeconds: 1500,
};

describe('audio-player store', () => {
  let storage: Storage;
  let mockAudio: MockAudioHandle;
  let mockMediaSession: MockMediaSessionHandle;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-01T12:00:00Z'));
    resetAudioPlayerForTests();
    storage = createMemoryStorage();
    mockAudio = createMockAudioElement(1800);
    mockMediaSession = createMockMediaSession();
    configureAudioPlayerForTests({
      storage,
      mediaSession: mockMediaSession.session,
      offline: false,
    });
    attachAudioElement(mockAudio.el);
  });

  afterEach(() => {
    resetAudioPlayerForTests();
    vi.useRealTimers();
  });

  it('formats audio timestamps cleanly for minutes and hours', () => {
    expect(formatAudioTime(0)).toBe('0:00');
    expect(formatAudioTime(65)).toBe('1:05');
    expect(formatAudioTime(3661)).toBe('1:01:01');
    expect(formatAudioTime(null)).toBe('0:00');
    expect(formatAudioTime(-5)).toBe('0:00');
  });

  it('restores saved resume position on loadedmetadata and clears near-completion timestamps', async () => {
    writeEnclosureResumePosition('ep-1', 245, 1800, storage);

    await loadAndPlayAudio(EPISODE_1);
    expect(isAudioTrackActive('ep-1', EPISODE_1.enclosureUrl)).toBe(true);
    expect(mockAudio.getSrc()).toBe(EPISODE_1.enclosureUrl);
    expect(mockAudio.playMock).toHaveBeenCalledTimes(1);

    // Pre-metadata flush must not overwrite saved resume timestamp.
    mockAudio.setCurrentTime(0);
    flushAudioResume(true);
    expect(readEnclosureResumePosition('ep-1', storage)).toBe(245);

    handleAudioLoadedMetadata();
    expect(getAudioPlayerState().metadataReady).toBe(true);
    expect(mockAudio.getCurrentTime()).toBe(245);
    expect(getAudioPlayerState().currentTime).toBe(245);

    // Near-completion saved position clears on metadata load.
    resetAudioPlayerForTests();
    configureAudioPlayerForTests({
      storage,
      mediaSession: mockMediaSession.session,
      offline: false,
    });
    attachAudioElement(mockAudio.el);
    writeEnclosureResumePosition('ep-1', 1700, 1800, storage);
    expect(readEnclosureResumePosition('ep-1', storage)).toBe(1700);
    mockAudio.setDuration(1710);
    await loadAndPlayAudio({ ...EPISODE_1, durationSeconds: 1710 });
    handleAudioLoadedMetadata();
    expect(readEnclosureResumePosition('ep-1', storage)).toBeNull();
  });

  it('applies playback speed changes across ENCLOSURE_PLAYBACK_RATES', async () => {
    await loadAndPlayAudio(EPISODE_1);
    handleAudioLoadedMetadata();

    for (const rate of ENCLOSURE_PLAYBACK_RATES) {
      setAudioPlaybackRate(rate);
      expect(getAudioPlayerState().playbackRate).toBe(rate);
      expect(mockAudio.getPlaybackRate()).toBe(rate);
    }
  });

  it('clamps skip (-15s / +30s) at 0 and duration and clears resume near completion', async () => {
    await loadAndPlayAudio(EPISODE_1);
    handleAudioLoadedMetadata();

    seekAudioTo(10);
    expect(getAudioPlayerState().currentTime).toBe(10);
    expect(readEnclosureResumePosition('ep-1', storage)).toBe(10);

    seekAudioBy(-15);
    expect(getAudioPlayerState().currentTime).toBe(0);
    expect(mockAudio.getCurrentTime()).toBe(0);

    seekAudioTo(1785);
    seekAudioBy(30);
    expect(getAudioPlayerState().currentTime).toBe(1800);
    expect(readEnclosureResumePosition('ep-1', storage)).toBeNull();
  });

  it('throttles timeupdate saves and flushes immediately on pause, seeked, and flushAudioResume', async () => {
    await loadAndPlayAudio(EPISODE_1);
    handleAudioLoadedMetadata();

    mockAudio.setCurrentTime(100);
    handleAudioTimeUpdateEvent();
    expect(readEnclosureResumePosition('ep-1', storage)).toBe(100);

    // Within throttle window: does not overwrite yet.
    vi.advanceTimersByTime(ENCLOSURE_RESUME_SAVE_INTERVAL_MS - 1000);
    mockAudio.setCurrentTime(104);
    handleAudioTimeUpdateEvent();
    expect(readEnclosureResumePosition('ep-1', storage)).toBe(100);

    // After throttle window: writes updated position.
    vi.advanceTimersByTime(1000);
    mockAudio.setCurrentTime(108);
    handleAudioTimeUpdateEvent();
    expect(readEnclosureResumePosition('ep-1', storage)).toBe(108);

    // Pause flushes immediately even inside throttle window.
    mockAudio.setCurrentTime(111);
    handleAudioPauseEvent();
    expect(readEnclosureResumePosition('ep-1', storage)).toBe(111);

    // Seeked flushes immediately.
    mockAudio.setCurrentTime(300);
    handleAudioSeekedEvent();
    expect(readEnclosureResumePosition('ep-1', storage)).toBe(300);

    // Ended clears resume position.
    handleAudioEndedEvent();
    expect(readEnclosureResumePosition('ep-1', storage)).toBeNull();
  });

  it('flushes previous track resume position when switching tracks', async () => {
    writeEnclosureResumePosition('ep-2', 520, 2400, storage);

    await loadAndPlayAudio(EPISODE_1);
    handleAudioLoadedMetadata();
    mockAudio.setCurrentTime(312);
    handleAudioPlayEvent();

    mockAudio.setDuration(2400);
    await loadAndPlayAudio(EPISODE_2);

    // Outgoing episode 1 resume was flushed before switching.
    expect(readEnclosureResumePosition('ep-1', storage)).toBe(312);
    expect(getAudioPlayerState().track?.articleId).toBe('ep-2');
    expect(mockAudio.getSrc()).toBe(EPISODE_2.enclosureUrl);

    handleAudioLoadedMetadata();
    expect(mockAudio.getCurrentTime()).toBe(520);
  });

  it('pauses, flushes resume position, clears track, and resets Media Session on stopAndDismissAudio', async () => {
    await loadAndPlayAudio(EPISODE_1);
    handleAudioLoadedMetadata();
    mockAudio.setCurrentTime(415);
    handleAudioPlayEvent();

    stopAndDismissAudio();

    expect(mockAudio.pauseMock).toHaveBeenCalled();
    expect(mockAudio.removeAttributeMock).toHaveBeenCalledWith('src');
    expect(readEnclosureResumePosition('ep-1', storage)).toBe(415);
    expect(getAudioPlayerState().track).toBeNull();
    expect(getAudioPlayerState().isPlaying).toBe(false);
    expect(mockMediaSession.session.playbackState).toBe('none');
    expect(mockMediaSession.session.metadata).toBeNull();
    expect(mockMediaSession.handlers.get('play')).toBeNull();
    expect(mockMediaSession.handlers.get('pause')).toBeNull();
  });

  it('syncs Media Session metadata and handles play, pause, seekbackward, seekforward, and seekto actions', async () => {
    await loadAndPlayAudio(EPISODE_1);
    handleAudioLoadedMetadata();
    handleAudioPlayEvent();

    expect(mockMediaSession.session.playbackState).toBe('playing');
    expect(mockMediaSession.session.metadata?.title).toBe(
      EPISODE_1.articleTitle,
    );
    expect(mockMediaSession.session.metadata?.artist).toBe(EPISODE_1.feedTitle);

    mockMediaSession.handlers.get('seekto')?.({
      action: 'seekto',
      seekTime: 200,
    });
    expect(getAudioPlayerState().currentTime).toBe(200);

    mockMediaSession.handlers.get('seekbackward')?.({
      action: 'seekbackward',
      seekOffset: 15,
    });
    expect(getAudioPlayerState().currentTime).toBe(185);

    mockMediaSession.handlers.get('seekforward')?.({
      action: 'seekforward',
      seekOffset: 30,
    });
    expect(getAudioPlayerState().currentTime).toBe(215);

    mockMediaSession.handlers.get('pause')?.({ action: 'pause' });
    expect(getAudioPlayerState().isPlaying).toBe(false);
    expect(mockMediaSession.session.playbackState).toBe('paused');

    mockMediaSession.handlers.get('play')?.({ action: 'play' });
    await vi.runAllTimersAsync();
    expect(getAudioPlayerState().isPlaying).toBe(true);
  });

  it('toggles play/pause and handles offline/network errors cleanly', async () => {
    await loadAndPlayAudio(EPISODE_1);
    expect(getAudioPlayerState().isPlaying).toBe(true);

    await toggleAudioPlayPause();
    expect(getAudioPlayerState().isPlaying).toBe(false);

    await toggleAudioPlayPause();
    expect(getAudioPlayerState().isPlaying).toBe(true);

    handleAudioErrorEvent();
    expect(getAudioPlayerState().isPlaying).toBe(false);
    expect(getAudioPlayerState().error).toContain('Unable to load this audio');

    handleAudioCanPlayEvent();
    expect(getAudioPlayerState().error).toBeNull();

    pauseAudio();
    expect(getAudioPlayerState().isPlaying).toBe(false);

    // Offline playback attempt sets clear offline error alert.
    configureAudioPlayerForTests({
      storage,
      mediaSession: mockMediaSession.session,
      offline: true,
    });
    await loadAndPlayAudio(EPISODE_2);
    expect(getAudioPlayerState().isPlaying).toBe(false);
    expect(getAudioPlayerState().error).toContain('while offline');
    expect(mockAudio.getSrc()).toBe('');
  });

  it('pauses and clears outgoing audio on offline track switch, ignores leaked timeupdate, and recovers on reconnect', async () => {
    writeEnclosureResumePosition('ep-2', 520, 2400, storage);

    await loadAndPlayAudio(EPISODE_1);
    handleAudioLoadedMetadata();
    mockAudio.setCurrentTime(312);
    handleAudioPlayEvent();

    mockAudio.pauseMock.mockClear();
    mockAudio.removeAttributeMock.mockClear();
    mockAudio.loadMock.mockClear();
    mockAudio.playMock.mockClear();

    // Go offline and switch to EPISODE_2 while EPISODE_1 was playing.
    configureAudioPlayerForTests({
      storage,
      mediaSession: mockMediaSession.session,
      offline: true,
    });
    await loadAndPlayAudio(EPISODE_2);

    expect(readEnclosureResumePosition('ep-1', storage)).toBe(312);
    expect(mockAudio.pauseMock).toHaveBeenCalledTimes(1);
    expect(mockAudio.removeAttributeMock).toHaveBeenCalledWith('src');
    expect(mockAudio.loadMock).toHaveBeenCalledTimes(1);
    expect(mockAudio.getSrc()).toBe('');
    expect(mockAudio.playMock).not.toHaveBeenCalled();
    expect(getAudioPlayerState().track?.articleId).toBe('ep-2');
    expect(getAudioPlayerState().isPlaying).toBe(false);
    expect(getAudioPlayerState().currentTime).toBe(520);
    expect(getAudioPlayerState().error).toContain('while offline');

    // Leaked timeupdate from empty or mismatched src must not overwrite EPISODE_2 currentTime.
    mockAudio.setCurrentTime(318);
    handleAudioTimeUpdateEvent();
    expect(getAudioPlayerState().currentTime).toBe(520);
    handleAudioSeekedEvent();
    expect(getAudioPlayerState().currentTime).toBe(520);
    expect(readEnclosureResumePosition('ep-2', storage)).toBe(520);

    mockAudio.el.src = EPISODE_1.enclosureUrl;
    mockAudio.setCurrentTime(325);
    handleAudioTimeUpdateEvent();
    expect(getAudioPlayerState().currentTime).toBe(520);
    handleAudioSeekedEvent();
    expect(getAudioPlayerState().currentTime).toBe(520);
    expect(readEnclosureResumePosition('ep-2', storage)).toBe(520);

    // Reconnect and retry via toggleAudioPlayPause(): resyncs src, reloads, and plays EPISODE_2.
    mockAudio.el.removeAttribute('src');
    mockAudio.loadMock.mockClear();
    mockAudio.playMock.mockClear();
    mockAudio.setDuration(2400);
    configureAudioPlayerForTests({
      storage,
      mediaSession: mockMediaSession.session,
      offline: false,
    });

    await toggleAudioPlayPause();

    expect(mockAudio.getSrc()).toBe(EPISODE_2.enclosureUrl);
    expect(mockAudio.loadMock).toHaveBeenCalledTimes(1);
    expect(mockAudio.playMock).toHaveBeenCalledTimes(1);
    expect(getAudioPlayerState().isPlaying).toBe(true);
    expect(getAudioPlayerState().error).toBeNull();
    expect(getAudioPlayerState().metadataReady).toBe(false);

    // Metadata load after reconnect restores EPISODE_2's saved resume position.
    mockAudio.setCurrentTime(0);
    handleAudioLoadedMetadata();
    expect(getAudioPlayerState().metadataReady).toBe(true);
    expect(mockAudio.getCurrentTime()).toBe(520);
    expect(getAudioPlayerState().currentTime).toBe(520);
  });

  it('recovers playback on reconnect after starting from idle while offline', async () => {
    configureAudioPlayerForTests({
      storage,
      mediaSession: mockMediaSession.session,
      offline: true,
    });

    await loadAndPlayAudio(EPISODE_1);
    expect(getAudioPlayerState().track?.articleId).toBe('ep-1');
    expect(getAudioPlayerState().isPlaying).toBe(false);
    expect(getAudioPlayerState().error).toContain('while offline');
    expect(mockAudio.getSrc()).toBe('');

    mockAudio.loadMock.mockClear();
    mockAudio.playMock.mockClear();

    configureAudioPlayerForTests({
      storage,
      mediaSession: mockMediaSession.session,
      offline: false,
    });

    await toggleAudioPlayPause();
    expect(mockAudio.getSrc()).toBe(EPISODE_1.enclosureUrl);
    expect(mockAudio.loadMock).toHaveBeenCalledTimes(1);
    expect(mockAudio.playMock).toHaveBeenCalledTimes(1);
    expect(getAudioPlayerState().isPlaying).toBe(true);
    expect(getAudioPlayerState().error).toBeNull();
  });

  it('preserves buffered playback, position, and resume state on offline same-track seek', async () => {
    await loadAndPlayAudio(EPISODE_1);
    handleAudioLoadedMetadata();
    mockAudio.setCurrentTime(312);
    handleAudioTimeUpdateEvent();
    handleAudioPlayEvent();
    flushAudioResume(true);
    expect(readEnclosureResumePosition('ep-1', storage)).toBe(312);

    mockAudio.playMock.mockClear();
    mockAudio.pauseMock.mockClear();
    mockAudio.loadMock.mockClear();

    configureAudioPlayerForTests({
      storage,
      mediaSession: mockMediaSession.session,
      offline: true,
    });

    await loadAndPlayAudio(EPISODE_1, { startSeconds: 600 });

    expect(mockAudio.getCurrentTime()).toBe(312);
    expect(getAudioPlayerState().currentTime).toBe(312);
    expect(getAudioPlayerState().isPlaying).toBe(true);
    expect(readEnclosureResumePosition('ep-1', storage)).toBe(312);
    expect(getAudioPlayerState().error).toContain('while offline');
    expect(mockAudio.playMock).not.toHaveBeenCalled();
    expect(mockAudio.pauseMock).not.toHaveBeenCalled();
    expect(mockAudio.loadMock).not.toHaveBeenCalled();
  });

  it('preserves active buffered playback on offline cross-track seek with startSeconds', async () => {
    writeEnclosureResumePosition('ep-2', 520, 2400, storage);

    await loadAndPlayAudio(EPISODE_1);
    handleAudioLoadedMetadata();
    mockAudio.setCurrentTime(312);
    handleAudioTimeUpdateEvent();
    handleAudioPlayEvent();
    flushAudioResume(true);

    mockAudio.pauseMock.mockClear();
    mockAudio.removeAttributeMock.mockClear();
    mockAudio.loadMock.mockClear();
    mockAudio.playMock.mockClear();

    configureAudioPlayerForTests({
      storage,
      mediaSession: mockMediaSession.session,
      offline: true,
    });

    await loadAndPlayAudio(EPISODE_2, { startSeconds: 900 });

    expect(getAudioPlayerState().track?.articleId).toBe('ep-1');
    expect(getAudioPlayerState().isPlaying).toBe(true);
    expect(getAudioPlayerState().currentTime).toBe(312);
    expect(mockAudio.getCurrentTime()).toBe(312);
    expect(mockAudio.getSrc()).toBe(EPISODE_1.enclosureUrl);
    expect(mockAudio.pauseMock).not.toHaveBeenCalled();
    expect(mockAudio.removeAttributeMock).not.toHaveBeenCalled();
    expect(mockAudio.loadMock).not.toHaveBeenCalled();
    expect(mockAudio.playMock).not.toHaveBeenCalled();
    expect(readEnclosureResumePosition('ep-1', storage)).toBe(312);
    expect(readEnclosureResumePosition('ep-2', storage)).toBe(520);
    expect(getAudioPlayerState().error).toContain('while offline');
  });

  it('preserves pending chapter seek target on offline idle load without overwriting resume storage and applies it on reconnect', async () => {
    writeEnclosureResumePosition('ep-1', 120, 1800, storage);

    configureAudioPlayerForTests({
      storage,
      mediaSession: mockMediaSession.session,
      offline: true,
    });

    await loadAndPlayAudio(EPISODE_1, { startSeconds: 450 });

    expect(getAudioPlayerState().track?.articleId).toBe('ep-1');
    expect(getAudioPlayerState().isPlaying).toBe(false);
    expect(getAudioPlayerState().currentTime).toBe(450);
    expect(getAudioPlayerState().error).toContain('while offline');
    expect(mockAudio.getSrc()).toBe('');
    expect(readEnclosureResumePosition('ep-1', storage)).toBe(120);

    mockAudio.loadMock.mockClear();
    mockAudio.playMock.mockClear();

    configureAudioPlayerForTests({
      storage,
      mediaSession: mockMediaSession.session,
      offline: false,
    });

    await toggleAudioPlayPause();
    expect(mockAudio.getSrc()).toBe(EPISODE_1.enclosureUrl);
    expect(mockAudio.loadMock).toHaveBeenCalledTimes(1);
    expect(mockAudio.playMock).toHaveBeenCalledTimes(1);
    expect(getAudioPlayerState().isPlaying).toBe(true);
    expect(getAudioPlayerState().error).toBeNull();

    mockAudio.setCurrentTime(0);
    handleAudioLoadedMetadata();
    expect(getAudioPlayerState().metadataReady).toBe(true);
    expect(mockAudio.getCurrentTime()).toBe(450);
    expect(getAudioPlayerState().currentTime).toBe(450);
    expect(readEnclosureResumePosition('ep-1', storage)).toBe(450);
  });

  it('preserves pending chapter seek target on offline cross-track load while paused and applies it on reconnect', async () => {
    writeEnclosureResumePosition('ep-2', 520, 2400, storage);

    await loadAndPlayAudio(EPISODE_1);
    handleAudioLoadedMetadata();
    mockAudio.setCurrentTime(200);
    pauseAudio();

    configureAudioPlayerForTests({
      storage,
      mediaSession: mockMediaSession.session,
      offline: true,
    });

    await loadAndPlayAudio(EPISODE_2, { startSeconds: 780 });

    expect(getAudioPlayerState().track?.articleId).toBe('ep-2');
    expect(getAudioPlayerState().isPlaying).toBe(false);
    expect(getAudioPlayerState().currentTime).toBe(780);
    expect(getAudioPlayerState().error).toContain('while offline');
    expect(readEnclosureResumePosition('ep-1', storage)).toBe(200);
    expect(readEnclosureResumePosition('ep-2', storage)).toBe(520);

    mockAudio.loadMock.mockClear();
    mockAudio.playMock.mockClear();
    mockAudio.setDuration(2400);

    configureAudioPlayerForTests({
      storage,
      mediaSession: mockMediaSession.session,
      offline: false,
    });

    await toggleAudioPlayPause();
    mockAudio.setCurrentTime(0);
    handleAudioLoadedMetadata();

    expect(getAudioPlayerState().isPlaying).toBe(true);
    expect(getAudioPlayerState().error).toBeNull();
    expect(mockAudio.getCurrentTime()).toBe(780);
    expect(getAudioPlayerState().currentTime).toBe(780);
    expect(readEnclosureResumePosition('ep-2', storage)).toBe(780);
  });

  it('reloads audio element and restores resume position when retrying after audioEl.error', async () => {
    await loadAndPlayAudio(EPISODE_1);
    handleAudioLoadedMetadata();
    mockAudio.setCurrentTime(180);
    handleAudioTimeUpdateEvent();
    expect(readEnclosureResumePosition('ep-1', storage)).toBe(180);

    // Simulate a transient media error on the audio element.
    mockAudio.setError({ code: 2, message: 'Network error' } as MediaError);
    handleAudioErrorEvent();
    expect(getAudioPlayerState().isPlaying).toBe(false);
    expect(getAudioPlayerState().error).toContain('Unable to load this audio');

    mockAudio.loadMock.mockClear();
    mockAudio.playMock.mockClear();

    await toggleAudioPlayPause();

    expect(mockAudio.getSrc()).toBe(EPISODE_1.enclosureUrl);
    expect(mockAudio.loadMock).toHaveBeenCalledTimes(1);
    expect(mockAudio.getError()).toBeNull();
    expect(mockAudio.playMock).toHaveBeenCalledTimes(1);
    expect(getAudioPlayerState().isPlaying).toBe(true);
    expect(getAudioPlayerState().error).toBeNull();
    expect(getAudioPlayerState().metadataReady).toBe(false);

    // Metadata reload restores the saved resume position.
    mockAudio.setCurrentTime(0);
    handleAudioLoadedMetadata();
    expect(getAudioPlayerState().metadataReady).toBe(true);
    expect(mockAudio.getCurrentTime()).toBe(180);
    expect(getAudioPlayerState().currentTime).toBe(180);
  });

  it('handles browser-normalized relative src without redundant reloads on pause and resume', async () => {
    const normalizedAudio = createMockAudioElement(1800, {
      resolveSrc: (value: string) =>
        value.startsWith('/') ? `https://app.example.com${value}` : value,
    });
    attachAudioElement(normalizedAudio.el);

    const relativeTrack: AudioTrack = {
      ...EPISODE_1,
      enclosureUrl: '/media/ep1.mp3',
    };

    await loadAndPlayAudio(relativeTrack);
    expect(normalizedAudio.getSrc()).toBe(
      'https://app.example.com/media/ep1.mp3',
    );
    expect(normalizedAudio.loadMock).toHaveBeenCalledTimes(1);
    handleAudioLoadedMetadata();

    normalizedAudio.setCurrentTime(42);
    handleAudioTimeUpdateEvent();
    expect(getAudioPlayerState().currentTime).toBe(42);

    pauseAudio();
    normalizedAudio.loadMock.mockClear();

    await playAudio();
    expect(normalizedAudio.loadMock).not.toHaveBeenCalled();
    expect(getAudioPlayerState().metadataReady).toBe(true);
    expect(getAudioPlayerState().isPlaying).toBe(true);
  });

  it('starts playback at an explicit startSeconds target without overwriting it with saved resume on loadedmetadata', async () => {
    writeEnclosureResumePosition('ep-1', 120, 1800, storage);

    await loadAndPlayAudio(EPISODE_1, { startSeconds: 754 });
    expect(getAudioPlayerState().track?.articleId).toBe('ep-1');
    expect(getAudioPlayerState().isPlaying).toBe(true);
    expect(getAudioPlayerState().currentTime).toBe(754);

    // Even if audio element resets currentTime to 0 before metadata arrives,
    // loadedmetadata applies the requested startSeconds instead of saved resume (120).
    mockAudio.setCurrentTime(0);
    handleAudioLoadedMetadata();
    expect(getAudioPlayerState().metadataReady).toBe(true);
    expect(mockAudio.getCurrentTime()).toBe(754);
    expect(getAudioPlayerState().currentTime).toBe(754);
    expect(readEnclosureResumePosition('ep-1', storage)).toBe(754);

    // Calling loadAndPlayAudio on the already-active track with a new startSeconds seeks directly.
    await loadAndPlayAudio(EPISODE_1, { startSeconds: 900 });
    expect(mockAudio.getCurrentTime()).toBe(900);
    expect(getAudioPlayerState().currentTime).toBe(900);
  });

  it('lets a second seek before loadedmetadata win over the first start target', async () => {
    await loadAndPlayAudio(EPISODE_1, { startSeconds: 754 });
    await loadAndPlayAudio(EPISODE_1, { startSeconds: 900 });
    handleAudioLoadedMetadata();
    expect(mockAudio.getCurrentTime()).toBe(900);
    expect(getAudioPlayerState().currentTime).toBe(900);
  });

  it('operates safely when Media Session is unavailable (SSR / unsupported browser)', async () => {
    configureAudioPlayerForTests({
      storage,
      mediaSession: null,
      offline: false,
    });
    await expect(loadAndPlayAudio(EPISODE_1)).resolves.toBeUndefined();
    expect(() => handleAudioLoadedMetadata()).not.toThrow();
    expect(() => seekAudioBy(30)).not.toThrow();
    expect(() => stopAndDismissAudio()).not.toThrow();
  });

  it('coordinates Media Session ownership with reader TTS and restores audio controls on TTS stop', async () => {
    const { clearReaderMediaSession, syncReaderMediaSession } =
      await import('#lib/utils/reader-tts.ts');
    const {
      getMediaSessionOwner,
      notifyPlaybackStarted,
      registerPlaybackSource,
    } = await import('#lib/utils/media-session.ts');

    const ttsPauseSpy = vi.fn();
    const unregisterTts = registerPlaybackSource('tts', {
      pause: ttsPauseSpy,
    });

    try {
      await loadAndPlayAudio(EPISODE_1);
      handleAudioLoadedMetadata();
      handleAudioPlayEvent();

      expect(getMediaSessionOwner(mockMediaSession.session)).toBe('audio');
      expect(mockMediaSession.session.playbackState).toBe('playing');
      expect(mockMediaSession.session.metadata?.title).toBe(
        EPISODE_1.articleTitle,
      );
      expect(mockMediaSession.handlers.get('seekto')).toBeTypeOf('function');

      // Idle TTS sync / clear must not wipe active audio Media Session controls.
      syncReaderMediaSession(
        { title: 'Another Article', feedTitle: 'Daily News' },
        'idle',
        {},
        mockMediaSession.session,
      );
      clearReaderMediaSession(mockMediaSession.session);
      expect(getMediaSessionOwner(mockMediaSession.session)).toBe('audio');
      expect(mockMediaSession.session.playbackState).toBe('playing');
      expect(mockMediaSession.session.metadata?.title).toBe(
        EPISODE_1.articleTitle,
      );
      expect(mockMediaSession.handlers.get('play')).toBeTypeOf('function');

      // Starting TTS pauses root audio and takes over Media Session ownership.
      notifyPlaybackStarted('tts');
      expect(getAudioPlayerState().isPlaying).toBe(false);
      syncReaderMediaSession(
        { title: 'Another Article', feedTitle: 'Daily News' },
        'speaking',
        { onPlay: vi.fn(), onPause: vi.fn(), onStop: vi.fn() },
        mockMediaSession.session,
      );
      expect(getMediaSessionOwner(mockMediaSession.session)).toBe('tts');
      expect(mockMediaSession.session.playbackState).toBe('playing');
      expect(mockMediaSession.session.metadata?.title).toBe('Another Article');
      expect(mockMediaSession.handlers.get('seekto')).toBeNull();
      expect(mockMediaSession.handlers.get('stop')).toBeTypeOf('function');

      // A delayed native audio pause event must not steal ownership from active TTS.
      handleAudioPauseEvent();
      expect(getMediaSessionOwner(mockMediaSession.session)).toBe('tts');
      expect(mockMediaSession.session.metadata?.title).toBe('Another Article');

      // Starting audio pauses TTS and reclaims ownership; paused TTS sync must not steal it back.
      ttsPauseSpy.mockClear();
      await playAudio();
      expect(ttsPauseSpy).toHaveBeenCalledTimes(1);
      expect(getMediaSessionOwner(mockMediaSession.session)).toBe('audio');
      expect(mockMediaSession.session.playbackState).toBe('playing');
      expect(mockMediaSession.session.metadata?.title).toBe(
        EPISODE_1.articleTitle,
      );
      expect(mockMediaSession.handlers.get('stop')).toBeNull();

      syncReaderMediaSession(
        { title: 'Another Article', feedTitle: 'Daily News' },
        'paused',
        { onPlay: vi.fn(), onPause: vi.fn(), onStop: vi.fn() },
        mockMediaSession.session,
      );
      expect(getMediaSessionOwner(mockMediaSession.session)).toBe('audio');
      expect(mockMediaSession.session.metadata?.title).toBe(
        EPISODE_1.articleTitle,
      );

      // Starting TTS again and then stopping it restores paused audio controls.
      notifyPlaybackStarted('tts');
      expect(getAudioPlayerState().isPlaying).toBe(false);
      syncReaderMediaSession(
        { title: 'Another Article', feedTitle: 'Daily News' },
        'speaking',
        { onPlay: vi.fn(), onPause: vi.fn(), onStop: vi.fn() },
        mockMediaSession.session,
      );
      expect(getMediaSessionOwner(mockMediaSession.session)).toBe('tts');

      clearReaderMediaSession(mockMediaSession.session);
      expect(getMediaSessionOwner(mockMediaSession.session)).toBe('audio');
      expect(mockMediaSession.session.playbackState).toBe('paused');
      expect(mockMediaSession.session.metadata?.title).toBe(
        EPISODE_1.articleTitle,
      );
      expect(mockMediaSession.handlers.get('play')).toBeTypeOf('function');
      expect(mockMediaSession.handlers.get('seekto')).toBeTypeOf('function');

      // Dismissing audio while TTS owns Media Session does not clear TTS controls.
      notifyPlaybackStarted('tts');
      syncReaderMediaSession(
        { title: 'Another Article', feedTitle: 'Daily News' },
        'speaking',
        { onPlay: vi.fn(), onPause: vi.fn(), onStop: vi.fn() },
        mockMediaSession.session,
      );
      mockAudio.setCurrentTime(310);
      stopAndDismissAudio();
      expect(getAudioResumePosition(EPISODE_1.articleId)).toBe(310);
      expect(getMediaSessionOwner(mockMediaSession.session)).toBe('tts');
      expect(mockMediaSession.session.metadata?.title).toBe('Another Article');

      // Stopping TTS now (with no audio track loaded) clears Media Session completely.
      clearReaderMediaSession(mockMediaSession.session);
      expect(getMediaSessionOwner(mockMediaSession.session)).toBeNull();
      expect(mockMediaSession.session.playbackState).toBe('none');
      expect(mockMediaSession.session.metadata).toBeNull();
    } finally {
      unregisterTts();
    }
  });

  it('restores paused TTS Media Session controls when audio is dismissed', async () => {
    const { syncReaderMediaSession } = await import('#lib/utils/reader-tts.ts');
    const { getMediaSessionOwner, registerPlaybackSource } =
      await import('#lib/utils/media-session.ts');

    const metadata = { title: 'Reader Article', feedTitle: 'Reader Feed' };
    const handlers = {
      onPlay: vi.fn(),
      onPause: vi.fn(),
      onStop: vi.fn(),
      onSeekBackward: vi.fn(),
      onSeekForward: vi.fn(),
    };
    let ttsState: 'speaking' | 'paused' = 'speaking';
    const ttsPauseSpy = vi.fn(() => {
      ttsState = 'paused';
    });
    const unregisterTts = registerPlaybackSource('tts', {
      pause: () => {
        if (ttsState === 'speaking') ttsPauseSpy();
      },
      restoreMediaSession: (session) => {
        if (ttsState === 'paused') {
          syncReaderMediaSession(metadata, ttsState, handlers, session);
        }
      },
    });

    try {
      syncReaderMediaSession(
        metadata,
        ttsState,
        handlers,
        mockMediaSession.session,
      );
      expect(getMediaSessionOwner(mockMediaSession.session)).toBe('tts');

      await loadAndPlayAudio(EPISODE_1);
      handleAudioLoadedMetadata();
      handleAudioPlayEvent();

      expect(ttsPauseSpy).toHaveBeenCalledTimes(1);
      expect(ttsState).toBe('paused');
      expect(getMediaSessionOwner(mockMediaSession.session)).toBe('audio');
      expect(mockMediaSession.session.metadata?.title).toBe(
        EPISODE_1.articleTitle,
      );

      stopAndDismissAudio();

      expect(getMediaSessionOwner(mockMediaSession.session)).toBe('tts');
      expect(mockMediaSession.session.playbackState).toBe('paused');
      expect(mockMediaSession.session.metadata?.title).toBe('Reader Article');
      expect(mockMediaSession.handlers.get('play')).toBeTypeOf('function');
      expect(mockMediaSession.handlers.get('pause')).toBeTypeOf('function');
      expect(mockMediaSession.handlers.get('stop')).toBeTypeOf('function');
      expect(mockMediaSession.handlers.get('seekbackward')).toBeTypeOf(
        'function',
      );
      expect(mockMediaSession.handlers.get('seekforward')).toBeTypeOf(
        'function',
      );
    } finally {
      unregisterTts();
    }
  });

  it('queues tracks with next/last positioning, deduplicates by moving, reorders, removes, and clears', () => {
    const EPISODE_3: AudioTrack = {
      articleId: 'ep-3',
      articleTitle: 'Episode Three: Finale',
      feedTitle: 'Tech Talk Podcast',
      enclosureUrl: 'https://cdn.example.com/ep3.mp3',
      durationSeconds: 1200,
    };

    enqueueAudioTrack(EPISODE_1, 'last');
    enqueueAudioTrack(EPISODE_2, 'last');
    enqueueAudioTrack(EPISODE_3, 'next');

    expect(getAudioPlayerState().queue.map((t) => t.articleId)).toEqual([
      'ep-3',
      'ep-1',
      'ep-2',
    ]);

    // Re-enqueueing an already queued track moves it instead of duplicating.
    enqueueAudioTrack(EPISODE_2, 'next');
    expect(getAudioPlayerState().queue.map((t) => t.articleId)).toEqual([
      'ep-2',
      'ep-3',
      'ep-1',
    ]);

    enqueueAudioTrack(EPISODE_2, 'last');
    expect(getAudioPlayerState().queue.map((t) => t.articleId)).toEqual([
      'ep-3',
      'ep-1',
      'ep-2',
    ]);

    // Reorder queue items and ignore out-of-bounds indices.
    reorderAudioQueue(2, 0);
    expect(getAudioPlayerState().queue.map((t) => t.articleId)).toEqual([
      'ep-2',
      'ep-3',
      'ep-1',
    ]);
    reorderAudioQueue(-1, 1);
    reorderAudioQueue(0, 99);
    expect(getAudioPlayerState().queue.map((t) => t.articleId)).toEqual([
      'ep-2',
      'ep-3',
      'ep-1',
    ]);

    // Remove a single track by articleId + enclosureUrl.
    removeQueuedAudioTrack(EPISODE_3.articleId, EPISODE_3.enclosureUrl);
    expect(getAudioPlayerState().queue.map((t) => t.articleId)).toEqual([
      'ep-2',
      'ep-1',
    ]);

    // Clear removes all items and clears persisted storage key.
    clearAudioQueue();
    expect(getAudioPlayerState().queue).toEqual([]);
    expect(storage.getItem(ENCLOSURE_QUEUE_STORAGE_KEY)).toBeNull();
  });

  it('persists Up Next queue across reloads, bounds size at 100, and handles malformed or throwing storage safely', () => {
    enqueueAudioTrack(EPISODE_1, 'last');
    enqueueAudioTrack(EPISODE_2, 'last');

    // Simulate page reload by resetting store and hydrating from the same storage.
    resetAudioPlayerForTests();
    configureAudioPlayerForTests({
      storage,
      mediaSession: mockMediaSession.session,
      offline: false,
    });
    expect(getAudioPlayerState().queue.map((t) => t.articleId)).toEqual([
      'ep-1',
      'ep-2',
    ]);

    // Malformed JSON returns empty queue without throwing.
    storage.setItem(ENCLOSURE_QUEUE_STORAGE_KEY, '{not-valid-json');
    expect(readEnclosureAudioQueue(storage)).toEqual([]);

    // Cap at ENCLOSURE_QUEUE_MAX_ENTRIES (100).
    const oversized: AudioTrack[] = Array.from(
      { length: ENCLOSURE_QUEUE_MAX_ENTRIES + 15 },
      (_, idx) => ({
        articleId: `ep-${idx}`,
        articleTitle: `Episode ${idx}`,
        feedTitle: 'Podcast',
        enclosureUrl: `https://cdn.example.com/ep-${idx}.mp3`,
        durationSeconds: 600,
      }),
    );
    writeEnclosureAudioQueue(oversized, storage);
    expect(readEnclosureAudioQueue(storage)).toHaveLength(
      ENCLOSURE_QUEUE_MAX_ENTRIES,
    );

    // Throwing storage does not crash reads or writes.
    const throwingStorage = {
      ...storage,
      getItem: () => {
        throw new Error('QuotaExceededError');
      },
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
      removeItem: () => {
        throw new Error('QuotaExceededError');
      },
    } as unknown as Storage;
    expect(() => readEnclosureAudioQueue(throwingStorage)).not.toThrow();
    expect(() =>
      writeEnclosureAudioQueue([EPISODE_1], throwingStorage),
    ).not.toThrow();
  });

  it('auto-advances to the next queued track on ended and clears completed resume position', async () => {
    await loadAndPlayAudio(EPISODE_1);
    handleAudioLoadedMetadata();
    mockAudio.setCurrentTime(420);
    handleAudioPauseEvent();
    expect(readEnclosureResumePosition('ep-1', storage)).toBe(420);

    enqueueAudioTrack(EPISODE_2, 'last');
    // At "ended" a media element sits at its duration.
    mockAudio.setCurrentTime(1800);

    handleAudioEndedEvent();
    mockAudio.setDuration(2400);
    await vi.runAllTimersAsync();

    // Completed episode resume position stays cleared and EPISODE_2 is now playing.
    expect(readEnclosureResumePosition('ep-1', storage)).toBeNull();
    expect(getAudioPlayerState().track?.articleId).toBe('ep-2');
    expect(getAudioPlayerState().isPlaying).toBe(true);
    expect(getAudioPlayerState().queue).toEqual([]);
    expect(mockAudio.getSrc()).toBe(EPISODE_2.enclosureUrl);
  });

  it('registers nexttrack Media Session handler when queue is non-empty and clears it when empty', async () => {
    await loadAndPlayAudio(EPISODE_1);
    handleAudioLoadedMetadata();
    handleAudioPlayEvent();

    expect(mockMediaSession.handlers.get('nexttrack')).toBeNull();

    enqueueAudioTrack(EPISODE_2, 'last');
    expect(mockMediaSession.handlers.get('nexttrack')).toBeTypeOf('function');

    // Triggering OS nexttrack advances to EPISODE_2 and clears nexttrack when queue empties.
    mockMediaSession.handlers.get('nexttrack')?.({ action: 'nexttrack' });
    await vi.runAllTimersAsync();

    expect(getAudioPlayerState().track?.articleId).toBe('ep-2');
    expect(getAudioPlayerState().queue).toEqual([]);
    expect(mockMediaSession.handlers.get('nexttrack')).toBeNull();
  });

  it('allows local queue management while offline and preserves queued episodes when advancing playback', async () => {
    configureAudioPlayerForTests({
      storage,
      mediaSession: mockMediaSession.session,
      offline: true,
    });

    enqueueAudioTrack(EPISODE_1, 'last');
    enqueueAudioTrack(EPISODE_2, 'next');
    expect(getAudioPlayerState().queue.map((t) => t.articleId)).toEqual([
      'ep-2',
      'ep-1',
    ]);

    reorderAudioQueue(0, 1);
    expect(getAudioPlayerState().queue.map((t) => t.articleId)).toEqual([
      'ep-1',
      'ep-2',
    ]);

    await playNextQueuedAudio();
    expect(getAudioPlayerState().track).toBeNull();
    expect(getAudioPlayerState().isPlaying).toBe(false);
    expect(getAudioPlayerState().error).toContain('while offline');
    expect(getAudioPlayerState().queue.map((t) => t.articleId)).toEqual([
      'ep-1',
      'ep-2',
    ]);
    expect(readEnclosureAudioQueue(storage).map((t) => t.articleId)).toEqual([
      'ep-1',
      'ep-2',
    ]);
  });

  it('preserves queued episodes in memory and storage on track end, MediaSession nexttrack, and playQueuedAudioTrack while offline', async () => {
    await loadAndPlayAudio(EPISODE_1);
    handleAudioLoadedMetadata();
    handleAudioPlayEvent();
    mockAudio.setCurrentTime(300);
    handleAudioPauseEvent();
    expect(readEnclosureResumePosition('ep-1', storage)).toBe(300);

    enqueueAudioTrack(EPISODE_2, 'last');
    enqueueAudioTrack(EPISODE_3, 'last');
    expect(mockMediaSession.handlers.get('nexttrack')).toBeTypeOf('function');

    // Simulate losing connectivity while a loaded episode is active.
    configureAudioPlayerForTests({
      storage,
      mediaSession: mockMediaSession.session,
      offline: true,
    });

    // MediaSession nexttrack while offline preserves queue and current track.
    mockMediaSession.handlers.get('nexttrack')?.({ action: 'nexttrack' });
    await vi.runAllTimersAsync();

    expect(getAudioPlayerState().track?.articleId).toBe('ep-1');
    expect(getAudioPlayerState().isPlaying).toBe(false);
    expect(getAudioPlayerState().error).toContain('while offline');
    expect(getAudioPlayerState().queue.map((t) => t.articleId)).toEqual([
      'ep-2',
      'ep-3',
    ]);
    expect(readEnclosureAudioQueue(storage).map((t) => t.articleId)).toEqual([
      'ep-2',
      'ep-3',
    ]);
    expect(mockMediaSession.handlers.get('nexttrack')).toBeTypeOf('function');

    // Play now on a queued episode while offline preserves queue and current track.
    await playQueuedAudioTrack(EPISODE_3);
    expect(getAudioPlayerState().track?.articleId).toBe('ep-1');
    expect(getAudioPlayerState().isPlaying).toBe(false);
    expect(getAudioPlayerState().error).toContain('while offline');
    expect(getAudioPlayerState().queue.map((t) => t.articleId)).toEqual([
      'ep-2',
      'ep-3',
    ]);
    expect(readEnclosureAudioQueue(storage).map((t) => t.articleId)).toEqual([
      'ep-2',
      'ep-3',
    ]);

    // Track end while offline clears completed track resume but preserves queue.
    handleAudioEndedEvent();
    await vi.runAllTimersAsync();

    expect(readEnclosureResumePosition('ep-1', storage)).toBeNull();
    expect(getAudioPlayerState().track?.articleId).toBe('ep-1');
    expect(getAudioPlayerState().isPlaying).toBe(false);
    expect(getAudioPlayerState().error).toContain('while offline');
    expect(getAudioPlayerState().queue.map((t) => t.articleId)).toEqual([
      'ep-2',
      'ep-3',
    ]);
    expect(readEnclosureAudioQueue(storage).map((t) => t.articleId)).toEqual([
      'ep-2',
      'ep-3',
    ]);

    // Reconnecting restores normal online dequeue behavior for playQueuedAudioTrack.
    configureAudioPlayerForTests({
      storage,
      mediaSession: mockMediaSession.session,
      offline: false,
    });
    await playQueuedAudioTrack(EPISODE_3);
    expect(getAudioPlayerState().track?.articleId).toBe('ep-3');
    expect(getAudioPlayerState().isPlaying).toBe(true);
    expect(getAudioPlayerState().error).toBeNull();
    expect(getAudioPlayerState().queue.map((t) => t.articleId)).toEqual([
      'ep-2',
    ]);
    expect(readEnclosureAudioQueue(storage).map((t) => t.articleId)).toEqual([
      'ep-2',
    ]);
  });

  it('leaves buffered playback running when next is pressed while offline', async () => {
    await loadAndPlayAudio(EPISODE_1);
    handleAudioPlayEvent();
    enqueueAudioTrack(EPISODE_2, 'last');
    configureAudioPlayerForTests({
      storage,
      mediaSession: mockMediaSession.session,
      offline: true,
    });

    await playNextQueuedAudio();
    await playQueuedAudioTrack(EPISODE_2);

    expect(getAudioPlayerState().isPlaying).toBe(true);
    expect(getAudioPlayerState().track?.articleId).toBe('ep-1');
    expect(getAudioPlayerState().queue.map((t) => t.articleId)).toEqual([
      'ep-2',
    ]);
  });

  it('keeps persisting the resume position when a finished episode is replayed', async () => {
    await loadAndPlayAudio(EPISODE_1);
    handleAudioLoadedMetadata();
    handleAudioEndedEvent();

    await playAudio();
    mockAudio.setCurrentTime(300);
    handleAudioPauseEvent();
    expect(readEnclosureResumePosition('ep-1', storage)).toBe(300);
  });

  it('never leaves the playing episode in Up Next', async () => {
    enqueueAudioTrack(EPISODE_1);
    enqueueAudioTrack(EPISODE_2);
    await loadAndPlayAudio(EPISODE_1);
    const queuedIds = () => getAudioPlayerState().queue.map((t) => t.articleId);
    expect(queuedIds()).toEqual(['ep-2']);
    expect(readEnclosureAudioQueue(storage)).toHaveLength(1);

    enqueueAudioTrack(EPISODE_1, 'next');
    expect(queuedIds()).toEqual(['ep-2']);

    // Once ended it can be queued to replay, and playing it dequeues it.
    clearAudioQueue();
    handleAudioEndedEvent();
    Object.defineProperty(mockAudio.el, 'ended', {
      configurable: true,
      value: true,
    });
    enqueueAudioTrack(EPISODE_1);
    expect(queuedIds()).toEqual(['ep-1']);
    await playAudio();
    expect(queuedIds()).toEqual([]);
  });

  it('follows queue changes from other tabs and drops the queue on private data clear', async () => {
    const target = new EventTarget();
    vi.stubGlobal('window', target);
    vi.resetModules();
    try {
      const player = await import('./audio-player.svelte.ts');
      player.configureAudioPlayerForTests({ storage, mediaSession: null });
      const queuedIds = () =>
        player.getAudioPlayerState().queue.map((t) => t.articleId);
      const emitStorage = (key: string | null) =>
        target.dispatchEvent(Object.assign(new Event('storage'), { key }));

      writeEnclosureAudioQueue([EPISODE_2], storage);
      emitStorage('unrelated');
      expect(queuedIds()).toEqual([]);
      emitStorage(ENCLOSURE_QUEUE_STORAGE_KEY);
      expect(queuedIds()).toEqual(['ep-2']);

      storage.clear();
      emitStorage(null);
      expect(queuedIds()).toEqual([]);

      player.enqueueAudioTrack(EPISODE_1);
      target.dispatchEvent(new Event('feed-me-maybe:private-data-cleared'));
      expect(queuedIds()).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('arms a duration sleep timer, counts down by wall clock, pauses on expiry, persists resume, and clears timer state', async () => {
    await loadAndPlayAudio(EPISODE_1);
    handleAudioLoadedMetadata();
    mockAudio.setCurrentTime(325);
    handleAudioPlayEvent();

    const startMs = Date.now();
    setAudioSleepTimer({ mode: 'duration', durationSeconds: 1800 });

    expect(getAudioPlayerState().sleepTimerMode).toBe('duration');
    expect(getAudioPlayerState().sleepTimerEndsAtMs).toBe(startMs + 1800_000);
    expect(getAudioPlayerState().sleepTimerRemainingSeconds).toBe(1800);

    vi.advanceTimersByTime(60_000);
    expect(getAudioPlayerState().sleepTimerRemainingSeconds).toBe(1740);
    expect(getAudioPlayerState().isPlaying).toBe(true);

    mockAudio.setCurrentTime(512);
    mockAudio.pauseMock.mockClear();

    // Advance to exact expiry deadline.
    vi.advanceTimersByTime(1740_000);

    expect(mockAudio.pauseMock).toHaveBeenCalledTimes(1);
    expect(getAudioPlayerState().isPlaying).toBe(false);
    expect(readEnclosureResumePosition('ep-1', storage)).toBe(512);
    expect(mockMediaSession.session.playbackState).toBe('paused');
    expect(getAudioPlayerState().sleepTimerMode).toBe('off');
    expect(getAudioPlayerState().sleepTimerEndsAtMs).toBeNull();
    expect(getAudioPlayerState().sleepTimerRemainingSeconds).toBeNull();
  });

  it('extends an active duration sleep timer immediately and ignores extend when off or end_of_episode', async () => {
    await loadAndPlayAudio(EPISODE_1);
    handleAudioLoadedMetadata();
    handleAudioPlayEvent();

    // No-op when timer is off.
    extendAudioSleepTimer(300);
    expect(getAudioPlayerState().sleepTimerMode).toBe('off');

    const startMs = Date.now();
    setAudioSleepTimer({ mode: 'duration', durationSeconds: 900 });
    vi.advanceTimersByTime(10_000);
    expect(getAudioPlayerState().sleepTimerRemainingSeconds).toBe(890);

    extendAudioSleepTimer(300);
    expect(getAudioPlayerState().sleepTimerEndsAtMs).toBe(
      startMs + (900 + 300) * 1000,
    );
    expect(getAudioPlayerState().sleepTimerRemainingSeconds).toBe(1190);

    // Original deadline passes without pausing playback.
    vi.advanceTimersByTime(890_000);
    expect(getAudioPlayerState().isPlaying).toBe(true);
    expect(getAudioPlayerState().sleepTimerRemainingSeconds).toBe(300);

    // Extended deadline pauses playback and clears state.
    vi.advanceTimersByTime(300_000);
    expect(getAudioPlayerState().isPlaying).toBe(false);
    expect(getAudioPlayerState().sleepTimerMode).toBe('off');

    // No-op when timer is end_of_episode.
    setAudioSleepTimer({ mode: 'end_of_episode' });
    extendAudioSleepTimer(300);
    expect(getAudioPlayerState().sleepTimerMode).toBe('end_of_episode');
    expect(getAudioPlayerState().sleepTimerEndsAtMs).toBeNull();
    expect(getAudioPlayerState().sleepTimerRemainingSeconds).toBeNull();
  });

  it('suppresses Up Next auto-advance on ended when end_of_episode sleep timer is armed', async () => {
    await loadAndPlayAudio(EPISODE_1);
    handleAudioLoadedMetadata();
    mockAudio.setCurrentTime(420);
    handleAudioPauseEvent();
    expect(readEnclosureResumePosition('ep-1', storage)).toBe(420);
    await playAudio();

    enqueueAudioTrack(EPISODE_2, 'last');
    enqueueAudioTrack(EPISODE_3, 'last');

    setAudioSleepTimer({ mode: 'end_of_episode' });
    expect(getAudioPlayerState().sleepTimerMode).toBe('end_of_episode');
    expect(getAudioPlayerState().sleepTimerEndsAtMs).toBeNull();
    expect(getAudioPlayerState().sleepTimerRemainingSeconds).toBeNull();

    mockAudio.setCurrentTime(1800);
    handleAudioEndedEvent();
    await vi.runAllTimersAsync();

    // Finished episode resume cleared, queue intact, no auto-advance, timer reset.
    expect(readEnclosureResumePosition('ep-1', storage)).toBeNull();
    expect(getAudioPlayerState().track?.articleId).toBe('ep-1');
    expect(getAudioPlayerState().isPlaying).toBe(false);
    expect(getAudioPlayerState().queue.map((t) => t.articleId)).toEqual([
      'ep-2',
      'ep-3',
    ]);
    expect(mockMediaSession.session.playbackState).toBe('paused');
    expect(getAudioPlayerState().sleepTimerMode).toBe('off');
    expect(getAudioPlayerState().sleepTimerEndsAtMs).toBeNull();
    expect(getAudioPlayerState().sleepTimerRemainingSeconds).toBeNull();
  });

  it('preserves active duration and end_of_episode sleep timers across track switches', async () => {
    await loadAndPlayAudio(EPISODE_1);
    handleAudioLoadedMetadata();
    handleAudioPlayEvent();

    setAudioSleepTimer({ mode: 'duration', durationSeconds: 900 });
    vi.advanceTimersByTime(60_000);
    expect(getAudioPlayerState().sleepTimerRemainingSeconds).toBe(840);

    mockAudio.setDuration(2400);
    await loadAndPlayAudio(EPISODE_2);
    expect(getAudioPlayerState().track?.articleId).toBe('ep-2');
    expect(getAudioPlayerState().sleepTimerMode).toBe('duration');
    expect(getAudioPlayerState().sleepTimerRemainingSeconds).toBe(840);

    // Duration countdown still expires on the newly active track.
    vi.advanceTimersByTime(840_000);
    expect(getAudioPlayerState().isPlaying).toBe(false);
    expect(getAudioPlayerState().sleepTimerMode).toBe('off');

    // End of episode stays armed across track switches until the new track ends.
    await playAudio();
    setAudioSleepTimer({ mode: 'end_of_episode' });
    await loadAndPlayAudio(EPISODE_3);
    expect(getAudioPlayerState().track?.articleId).toBe('ep-3');
    expect(getAudioPlayerState().sleepTimerMode).toBe('end_of_episode');
  });

  it('clears sleep timer and stops interval on clearAudioSleepTimer and stopAndDismissAudio', async () => {
    await loadAndPlayAudio(EPISODE_1);
    handleAudioLoadedMetadata();
    handleAudioPlayEvent();

    setAudioSleepTimer({ mode: 'duration', durationSeconds: 60 });
    clearAudioSleepTimer();

    expect(getAudioPlayerState().sleepTimerMode).toBe('off');
    expect(getAudioPlayerState().sleepTimerEndsAtMs).toBeNull();
    expect(getAudioPlayerState().sleepTimerRemainingSeconds).toBeNull();

    // Advancing past the old deadline does not pause playback.
    vi.advanceTimersByTime(120_000);
    expect(getAudioPlayerState().isPlaying).toBe(true);

    // Arm again and dismiss player: timer clears and no leaked interval pauses a later track.
    setAudioSleepTimer({ mode: 'duration', durationSeconds: 60 });
    stopAndDismissAudio();
    expect(getAudioPlayerState().sleepTimerMode).toBe('off');
    expect(getAudioPlayerState().sleepTimerEndsAtMs).toBeNull();
    expect(getAudioPlayerState().sleepTimerRemainingSeconds).toBeNull();

    await loadAndPlayAudio(EPISODE_2);
    handleAudioPlayEvent();
    vi.advanceTimersByTime(120_000);
    expect(getAudioPlayerState().isPlaying).toBe(true);
  });

  it('rejects invalid and sub-second durations in setAudioSleepTimer and extendAudioSleepTimer', async () => {
    await loadAndPlayAudio(EPISODE_1);
    handleAudioLoadedMetadata();
    handleAudioPlayEvent();

    for (const invalid of [0, -60, Number.NaN, Number.POSITIVE_INFINITY, 0.4]) {
      setAudioSleepTimer({ mode: 'duration', durationSeconds: invalid });
      expect(getAudioPlayerState().sleepTimerMode).toBe('off');
      expect(getAudioPlayerState().sleepTimerEndsAtMs).toBeNull();
      expect(getAudioPlayerState().sleepTimerRemainingSeconds).toBeNull();
    }

    // Arm a valid timer and ensure invalid/sub-second extensions leave it untouched.
    const startMs = Date.now();
    setAudioSleepTimer({ mode: 'duration', durationSeconds: 600 });
    const expectedEndsAt = startMs + 600_000;

    for (const invalid of [0, -60, Number.NaN, Number.POSITIVE_INFINITY, 0.4]) {
      extendAudioSleepTimer(invalid);
      expect(getAudioPlayerState().sleepTimerMode).toBe('duration');
      expect(getAudioPlayerState().sleepTimerEndsAtMs).toBe(expectedEndsAt);
      expect(getAudioPlayerState().sleepTimerRemainingSeconds).toBe(600);
    }
  });

  it('replaces consecutive sleep timers cleanly without leaving stale intervals behind', async () => {
    await loadAndPlayAudio(EPISODE_1);
    handleAudioLoadedMetadata();
    handleAudioPlayEvent();

    setAudioSleepTimer({ mode: 'duration', durationSeconds: 60 });
    setAudioSleepTimer({ mode: 'duration', durationSeconds: 300 });

    // Old 60s deadline passes without pausing playback.
    vi.advanceTimersByTime(60_000);
    expect(getAudioPlayerState().isPlaying).toBe(true);
    expect(getAudioPlayerState().sleepTimerMode).toBe('duration');
    expect(getAudioPlayerState().sleepTimerRemainingSeconds).toBe(240);

    // Replacing with end_of_episode stops the duration interval too.
    setAudioSleepTimer({ mode: 'end_of_episode' });
    vi.advanceTimersByTime(300_000);
    expect(getAudioPlayerState().isPlaying).toBe(true);
    expect(getAudioPlayerState().sleepTimerMode).toBe('end_of_episode');
  });

  it('syncs an overdue duration sleep timer immediately on syncAudioSleepTimer', async () => {
    await loadAndPlayAudio(EPISODE_1);
    handleAudioLoadedMetadata();
    handleAudioPlayEvent();

    const startMs = Date.now();
    setAudioSleepTimer({ mode: 'duration', durationSeconds: 120 });

    // Simulate a background-throttled tab where wall clock jumped past deadline without interval ticks.
    vi.setSystemTime(new Date(startMs + 125_000));
    syncAudioSleepTimer();

    expect(getAudioPlayerState().isPlaying).toBe(false);
    expect(getAudioPlayerState().sleepTimerMode).toBe('off');
    expect(getAudioPlayerState().sleepTimerEndsAtMs).toBeNull();
    expect(getAudioPlayerState().sleepTimerRemainingSeconds).toBeNull();
  });

  it('clears active sleep timer and interval on feed-me-maybe:private-data-cleared', async () => {
    const target = new EventTarget();
    vi.stubGlobal('window', target);
    vi.resetModules();
    try {
      const player = await import('./audio-player.svelte.ts');
      const isolatedAudio = createMockAudioElement(1800);
      player.configureAudioPlayerForTests({ storage, mediaSession: null });
      player.attachAudioElement(isolatedAudio.el);

      await player.loadAndPlayAudio(EPISODE_1);
      player.handleAudioPlayEvent();
      player.setAudioSleepTimer({ mode: 'duration', durationSeconds: 60 });
      expect(player.getAudioPlayerState().sleepTimerMode).toBe('duration');

      target.dispatchEvent(new Event('feed-me-maybe:private-data-cleared'));
      expect(player.getAudioPlayerState().sleepTimerMode).toBe('off');
      expect(player.getAudioPlayerState().sleepTimerEndsAtMs).toBeNull();
      expect(
        player.getAudioPlayerState().sleepTimerRemainingSeconds,
      ).toBeNull();

      // Advancing past the old deadline must not fire a leaked interval.
      vi.advanceTimersByTime(120_000);
      expect(player.getAudioPlayerState().isPlaying).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('per-feed audio speed and intro/outro skip preferences', () => {
  let storage: Storage;
  let mockAudio: MockAudioHandle;

  const INTERVIEW_EPISODE: AudioTrack = {
    articleId: 'interview-1',
    articleTitle: 'Long Interview Episode',
    feedId: 'feed-interview',
    feedTitle: 'Slow Interview Show',
    enclosureUrl: 'https://cdn.example.com/interview-1.mp3',
    durationSeconds: 1800,
    audioPlaybackRate: 1.5,
    audioSkipIntroSecs: 45,
    audioSkipOutroSecs: 30,
  };

  const NEWS_EPISODE: AudioTrack = {
    articleId: 'news-1',
    articleTitle: 'Daily News Brief',
    feedId: 'feed-news',
    feedTitle: 'Fast News Show',
    enclosureUrl: 'https://cdn.example.com/news-1.mp3',
    durationSeconds: 600,
  };

  beforeEach(() => {
    storage = createMemoryStorage();
    mockAudio = createMockAudioElement(1800);
    resetAudioPlayerForTests();
    configureAudioPlayerForTests({
      storage,
      mediaSession: null,
      offline: false,
    });
    attachAudioElement(mockAudio.el);
  });

  afterEach(() => {
    resetAudioPlayerForTests();
    vi.restoreAllMocks();
  });

  it('applies per-feed playback speed and intro skip on fresh episodes and switches back to global speed on queue advance', async () => {
    setAudioPlaybackRate(1.25);
    enqueueAudioTrack(NEWS_EPISODE);

    await loadAndPlayAudio(INTERVIEW_EPISODE);
    expect(getAudioPlayerState().playbackRate).toBe(1.5);
    expect(getAudioPlayerState().isFeedPlaybackRateOverride).toBe(true);
    expect(mockAudio.getPlaybackRate()).toBe(1.5);

    handleAudioLoadedMetadata();
    expect(mockAudio.getCurrentTime()).toBe(45);
    expect(getAudioPlayerState().currentTime).toBe(45);

    // Reaching outro threshold (1800 - 30 = 1770) finishes the episode and advances to news show
    mockAudio.setDuration(600);
    mockAudio.setCurrentTime(1770);
    // Keep duration 1800 while evaluating outro on interview episode
    mockAudio.setDuration(1800);
    handleAudioTimeUpdateEvent();
    await Promise.resolve();

    expect(getAudioPlayerState().track?.articleId).toBe('news-1');
    expect(getAudioPlayerState().playbackRate).toBe(1.25);
    expect(getAudioPlayerState().isFeedPlaybackRateOverride).toBe(false);
    expect(mockAudio.getPlaybackRate()).toBe(1.25);
    expect(readEnclosureResumePosition('interview-1', storage)).toBeNull();
  });

  it('does not apply intro skip when a saved resume position or explicit startSeconds exists', async () => {
    writeEnclosureResumePosition('interview-1', 320, 1800, storage, 1000);

    await loadAndPlayAudio(INTERVIEW_EPISODE);
    handleAudioLoadedMetadata();
    expect(mockAudio.getCurrentTime()).toBe(320);
    expect(getAudioPlayerState().currentTime).toBe(320);

    // Explicit startSeconds takes precedence over intro skip even with no resume position
    resetAudioPlayerForTests();
    configureAudioPlayerForTests({
      storage: createMemoryStorage(),
      mediaSession: null,
    });
    attachAudioElement(mockAudio.el);
    mockAudio.setCurrentTime(0);

    await loadAndPlayAudio(INTERVIEW_EPISODE, { startSeconds: 10 });
    handleAudioLoadedMetadata();
    expect(mockAudio.getCurrentTime()).toBe(10);
    expect(getAudioPlayerState().currentTime).toBe(10);
  });

  it('guards short episodes shorter than intro + outro + 10s safety margin so they play normally', async () => {
    const shortTrailer: AudioTrack = {
      ...INTERVIEW_EPISODE,
      articleId: 'trailer-1',
      enclosureUrl: 'https://cdn.example.com/trailer-1.mp3',
      durationSeconds: 40,
    };
    mockAudio.setDuration(40);

    await loadAndPlayAudio(shortTrailer);
    handleAudioLoadedMetadata();
    expect(mockAudio.getCurrentTime()).toBe(0);
    expect(getAudioPlayerState().currentTime).toBe(0);

    // Crossing 15s (which would be past 40 - 30 = 10s without guard) must not end playback
    mockAudio.setCurrentTime(25);
    handleAudioTimeUpdateEvent();
    expect(getAudioPlayerState().isPlaying).toBe(true);
    expect(getAudioPlayerState().track?.articleId).toBe('trailer-1');
  });

  it('honors end_of_episode sleep timer when outro skip completes an episode', async () => {
    enqueueAudioTrack(NEWS_EPISODE);
    await loadAndPlayAudio(INTERVIEW_EPISODE);
    handleAudioLoadedMetadata();
    handleAudioPlayEvent();
    writeEnclosureResumePosition('interview-1', 1200, 1800, storage, 1000);
    setAudioSleepTimer({ mode: 'end_of_episode' });

    mockAudio.setCurrentTime(1772);
    handleAudioTimeUpdateEvent();
    await Promise.resolve();

    expect(mockAudio.pauseMock).toHaveBeenCalled();
    expect(getAudioPlayerState().isPlaying).toBe(false);
    expect(getAudioPlayerState().sleepTimerMode).toBe('off');
    expect(getAudioPlayerState().track?.articleId).toBe('interview-1');
    expect(getAudioPlayerState().queue).toHaveLength(1);
    expect(readEnclosureResumePosition('interview-1', storage)).toBeNull();
  });

  it('suppresses automatic outro completion after manually seeking into the outro window', async () => {
    enqueueAudioTrack(NEWS_EPISODE);
    await loadAndPlayAudio(INTERVIEW_EPISODE);
    handleAudioLoadedMetadata();
    handleAudioPlayEvent();

    // Manually scrub into the outro (1775 >= 1800 - 30)
    seekAudioTo(1775);
    mockAudio.setCurrentTime(1780);
    handleAudioTimeUpdateEvent();
    await Promise.resolve();

    // Must keep playing through the outro instead of skipping to the next episode
    expect(getAudioPlayerState().isPlaying).toBe(true);
    expect(getAudioPlayerState().track?.articleId).toBe('interview-1');
    expect(getAudioPlayerState().queue).toHaveLength(1);
  });

  it('falls back to global playback rate and zero skips for legacy queued tracks without feedId', async () => {
    storage.setItem(
      ENCLOSURE_QUEUE_STORAGE_KEY,
      JSON.stringify([
        {
          articleId: 'legacy-1',
          articleTitle: 'Legacy Episode',
          feedTitle: 'Old Feed',
          enclosureUrl: 'https://cdn.example.com/legacy-1.mp3',
          durationSeconds: 1200,
        },
      ]),
    );
    configureAudioPlayerForTests({
      storage,
      mediaSession: null,
      offline: false,
    });
    setAudioPlaybackRate(1.75);

    mockAudio.setDuration(1200);
    await playNextQueuedAudio();
    handleAudioLoadedMetadata();

    expect(getAudioPlayerState().track?.articleId).toBe('legacy-1');
    expect(getAudioPlayerState().playbackRate).toBe(1.75);
    expect(getAudioPlayerState().isFeedPlaybackRateOverride).toBe(false);
    expect(mockAudio.getCurrentTime()).toBe(0);
  });

  async function finishInterviewByOutro(outroSecs: number) {
    await loadAndPlayAudio({
      ...INTERVIEW_EPISODE,
      audioSkipOutroSecs: outroSecs,
    });
    handleAudioLoadedMetadata();
    handleAudioPlayEvent();
    mockAudio.setCurrentTime(1800 - outroSecs);
    handleAudioTimeUpdateEvent();
  }

  it('does not re-save an outro-skipped episode on the late pause event or queue advance', async () => {
    // 300s from the end is well outside the near-completion window.
    await finishInterviewByOutro(300);
    handleAudioPauseEvent();
    expect(readEnclosureResumePosition('interview-1', storage)).toBeNull();

    enqueueAudioTrack(NEWS_EPISODE);
    await playNextQueuedAudio();
    expect(readEnclosureResumePosition('interview-1', storage)).toBeNull();

    resetAudioPlayerForTests();
    configureAudioPlayerForTests({ storage, mediaSession: null });
    attachAudioElement(mockAudio.el);
    enqueueAudioTrack(NEWS_EPISODE);
    await finishInterviewByOutro(300);
    await Promise.resolve();
    expect(getAudioPlayerState().track?.articleId).toBe('news-1');
    expect(readEnclosureResumePosition('interview-1', storage)).toBeNull();
  });

  it('replays an outro-skipped episode from the intro and allows queueing it again', async () => {
    await finishInterviewByOutro(300);
    enqueueAudioTrack(INTERVIEW_EPISODE);
    expect(getAudioPlayerState().queue).toHaveLength(1);

    await toggleAudioPlayPause();
    expect(mockAudio.getCurrentTime()).toBe(45);
    expect(getAudioPlayerState().queue).toHaveLength(0);
    handleAudioTimeUpdateEvent();
    expect(getAudioPlayerState().isPlaying).toBe(true);
  });

  it('re-arms the outro skip after seeking back out of the outro', async () => {
    await loadAndPlayAudio(INTERVIEW_EPISODE);
    handleAudioLoadedMetadata();
    handleAudioPlayEvent();
    seekAudioTo(1775);
    seekAudioTo(600);

    mockAudio.setCurrentTime(1771);
    handleAudioTimeUpdateEvent();
    expect(getAudioPlayerState().isPlaying).toBe(false);
  });

  it('plays through when the restored resume position is already inside the outro', async () => {
    writeEnclosureResumePosition('interview-1', 1600, 1800, storage, 1000);
    await loadAndPlayAudio({ ...INTERVIEW_EPISODE, audioSkipOutroSecs: 300 });
    handleAudioLoadedMetadata();
    handleAudioPlayEvent();

    handleAudioTimeUpdateEvent();
    expect(getAudioPlayerState().isPlaying).toBe(true);
  });

  it('keeps a manual speed change when the active episode is loaded again', async () => {
    await loadAndPlayAudio(INTERVIEW_EPISODE);
    setAudioPlaybackRate(2);
    await loadAndPlayAudio(INTERVIEW_EPISODE, { startSeconds: 100 });
    expect(getAudioPlayerState().playbackRate).toBe(2);

    await loadAndPlayAudio({ ...INTERVIEW_EPISODE, audioPlaybackRate: 1.25 });
    expect(getAudioPlayerState().playbackRate).toBe(1.25);
  });
});
