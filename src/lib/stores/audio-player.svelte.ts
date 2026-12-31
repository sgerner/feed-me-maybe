import {
  AUDIO_SKIP_SAFETY_MARGIN_SECS,
  isEnclosurePlaybackRate,
  normalizeAudioPlaybackRate,
  normalizeAudioSkipSeconds,
} from '#lib/constants/audio-playback.ts';
import {
  clearEnclosureResumePosition,
  ENCLOSURE_QUEUE_STORAGE_KEY,
  ENCLOSURE_PLAYBACK_RATES,
  ENCLOSURE_QUEUE_MAX_ENTRIES,
  ENCLOSURE_RESUME_SAVE_INTERVAL_MS,
  isNearEnclosureCompletion,
  readEnclosureAudioQueue,
  readEnclosureResumePosition,
  writeEnclosureAudioQueue,
  writeEnclosureResumePosition,
  type EnclosurePlaybackRate,
} from '#lib/client/enclosure-playback.ts';
import { parseEnclosureDuration } from '#lib/utils/enclosure.ts';
import {
  claimMediaSession,
  getMediaSessionOwner,
  notifyPlaybackStarted,
  registerPlaybackSource,
  releaseMediaSession,
  setMediaSessionActionSafely,
} from '#lib/utils/media-session.ts';

export interface AudioTrack {
  articleId: string;
  articleTitle: string;
  feedId?: string | null;
  feedTitle: string | null;
  enclosureUrl: string;
  durationSeconds: number | null;
  audioPlaybackRate?: EnclosurePlaybackRate | null;
  audioSkipIntroSecs?: number | null;
  audioSkipOutroSecs?: number | null;
}

export type AudioSleepTimerMode = 'off' | 'duration' | 'end_of_episode';

export type AudioSleepTimerConfig =
  { mode: 'duration'; durationSeconds: number } | { mode: 'end_of_episode' };

export interface AudioPlayerState {
  track: AudioTrack | null;
  queue: AudioTrack[];
  isPlaying: boolean;
  currentTime: number;
  duration: number | null;
  playbackRate: EnclosurePlaybackRate;
  isFeedPlaybackRateOverride: boolean;
  metadataReady: boolean;
  error: string | null;
  resumeVersion: number;
  sleepTimerMode: AudioSleepTimerMode;
  sleepTimerEndsAtMs: number | null;
  sleepTimerRemainingSeconds: number | null;
}

const DEFAULT_SKIP_BACK_SECONDS = 15;
const DEFAULT_SKIP_FORWARD_SECONDS = 30;
const SLEEP_TIMER_TICK_INTERVAL_MS = 1000;

const state = $state<AudioPlayerState>({
  track: null,
  queue: readEnclosureAudioQueue(),
  isPlaying: false,
  currentTime: 0,
  duration: null,
  playbackRate: 1,
  isFeedPlaybackRateOverride: false,
  metadataReady: false,
  error: null,
  resumeVersion: 0,
  sleepTimerMode: 'off',
  sleepTimerEndsAtMs: null,
  sleepTimerRemainingSeconds: null,
});

let audioEl: HTMLAudioElement | null = null;
let assignedAudioSrc: string | null = null;
let assignedAudioResolvedSrc: string | null = null;
let resumeRestoredTrackKey: string | null = null;
let pendingStartTimeSeconds: number | null = null;
let lastResumeSavedAt = 0;
let globalPlaybackRate: EnclosurePlaybackRate = 1;
let outroSkipSuppressedTrackKey: string | null = null;
let outroAutoEndedTrackKey: string | null = null;
let sleepTimerInterval: ReturnType<typeof setInterval> | null = null;
let storageOverride: Storage | null | undefined = undefined;
let mediaSessionOverride: MediaSession | null | undefined = undefined;
let offlineOverride: boolean | undefined = undefined;

function resolveTrackPlaybackRate(track: AudioTrack | null): {
  rate: EnclosurePlaybackRate;
  isOverride: boolean;
} {
  if (track && isEnclosurePlaybackRate(track.audioPlaybackRate)) {
    return { rate: track.audioPlaybackRate, isOverride: true };
  }
  return { rate: globalPlaybackRate, isOverride: false };
}

function applyResolvedPlaybackRate(track: AudioTrack | null): void {
  const { rate, isOverride } = resolveTrackPlaybackRate(track);
  state.playbackRate = rate;
  state.isFeedPlaybackRateOverride = isOverride;
  if (audioEl) {
    audioEl.playbackRate = rate;
  }
}

function resolveSafeSkipWindow(
  track: AudioTrack | null,
  durationSeconds: number | null,
): { introSecs: number; outroSecs: number } {
  const rawIntro = normalizeAudioSkipSeconds(track?.audioSkipIntroSecs) ?? 0;
  const rawOutro = normalizeAudioSkipSeconds(track?.audioSkipOutroSecs) ?? 0;
  if (rawIntro === 0 && rawOutro === 0) {
    return { introSecs: 0, outroSecs: 0 };
  }
  if (
    durationSeconds === null ||
    !Number.isFinite(durationSeconds) ||
    durationSeconds <= 0
  ) {
    return { introSecs: 0, outroSecs: 0 };
  }
  if (durationSeconds < rawIntro + rawOutro + AUDIO_SKIP_SAFETY_MARGIN_SECS) {
    return { introSecs: 0, outroSecs: 0 };
  }
  return { introSecs: rawIntro, outroSecs: rawOutro };
}

function getTrackKey(track: AudioTrack | null): string | null {
  if (!track || !track.articleId || !track.enclosureUrl) return null;
  return `${track.articleId}:${track.enclosureUrl}`;
}

// A position deliberately chosen (or restored) inside the outro must play through.
function syncOutroSkipSuppression(
  track: AudioTrack,
  positionSeconds: number,
  durationSeconds: number | null,
): void {
  const { outroSecs } = resolveSafeSkipWindow(track, durationSeconds);
  outroSkipSuppressedTrackKey =
    durationSeconds !== null &&
    outroSecs > 0 &&
    positionSeconds >= durationSeconds - outroSecs
      ? getTrackKey(track)
      : null;
}

function isBrowserOffline(): boolean {
  if (offlineOverride !== undefined) return offlineOverride;
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}

function resolveMediaSession(): MediaSession | null {
  if (mediaSessionOverride !== undefined) return mediaSessionOverride;
  if (typeof navigator !== 'undefined' && 'mediaSession' in navigator) {
    return navigator.mediaSession ?? null;
  }
  return null;
}

function updateMediaSessionPositionState(): void {
  const session = resolveMediaSession();
  if (!session || typeof session.setPositionState !== 'function') return;
  if (!state.track || getMediaSessionOwner(session) !== 'audio') return;
  const duration = getEffectiveDuration();
  if (duration === null || !Number.isFinite(duration) || duration <= 0) return;
  const position = Math.min(duration, Math.max(0, state.currentTime));
  try {
    session.setPositionState({
      duration,
      playbackRate: state.playbackRate,
      position,
    });
  } catch {
    // Ignore browsers that reject position state updates.
  }
}

function clearAudioMediaSession(): void {
  const session = resolveMediaSession();
  if (!session) return;
  releaseMediaSession('audio', session);
}

function syncAudioMediaSession(options: { force?: boolean } = {}): void {
  const session = resolveMediaSession();
  if (!session) return;
  const track = state.track;
  if (!track) {
    clearAudioMediaSession();
    return;
  }

  const claimed = claimMediaSession('audio', session, {
    force: options.force ?? state.isPlaying,
  });
  if (!claimed) {
    return;
  }

  const title = track.articleTitle.trim() || 'Untitled episode';
  const feedTitle = track.feedTitle?.trim() || '';
  const artist = feedTitle || 'Feed Me Maybe';
  const album = feedTitle || 'Feed Me Maybe';
  const metadataInit: MediaMetadataInit = {
    title,
    artist,
    album,
  };

  try {
    session.metadata =
      typeof MediaMetadata === 'function'
        ? new MediaMetadata(metadataInit)
        : (metadataInit as unknown as MediaMetadata);
  } catch {
    // Ignore MediaMetadata construction errors on non-standard browsers.
  }

  try {
    session.playbackState = state.isPlaying ? 'playing' : 'paused';
  } catch {
    // Ignore read-only playbackState implementations.
  }

  setMediaSessionActionSafely(session, 'play', () => {
    void playAudio();
  });
  setMediaSessionActionSafely(session, 'pause', () => {
    pauseAudio();
  });
  setMediaSessionActionSafely(session, 'seekbackward', (details) => {
    const offset =
      typeof details?.seekOffset === 'number' &&
      Number.isFinite(details.seekOffset) &&
      details.seekOffset > 0
        ? details.seekOffset
        : DEFAULT_SKIP_BACK_SECONDS;
    seekAudioBy(-offset);
  });
  setMediaSessionActionSafely(session, 'seekforward', (details) => {
    const offset =
      typeof details?.seekOffset === 'number' &&
      Number.isFinite(details.seekOffset) &&
      details.seekOffset > 0
        ? details.seekOffset
        : DEFAULT_SKIP_FORWARD_SECONDS;
    seekAudioBy(offset);
  });
  setMediaSessionActionSafely(session, 'seekto', (details) => {
    if (
      typeof details?.seekTime === 'number' &&
      Number.isFinite(details.seekTime)
    ) {
      seekAudioTo(details.seekTime);
    }
  });
  setMediaSessionActionSafely(
    session,
    'nexttrack',
    state.queue.length > 0
      ? () => {
          void playNextQueuedAudio();
        }
      : null,
  );

  updateMediaSessionPositionState();
}

function getEffectiveDuration(): number | null {
  if (audioEl && Number.isFinite(audioEl.duration) && audioEl.duration > 0) {
    return audioEl.duration;
  }
  if (
    typeof state.duration === 'number' &&
    Number.isFinite(state.duration) &&
    state.duration > 0
  ) {
    return state.duration;
  }
  return parseEnclosureDuration(state.track?.durationSeconds);
}

function formatPlaybackErrorMessage(offline = isBrowserOffline()): string {
  return offline
    ? 'Unable to play this audio while offline. Reconnect and try again, or use the download link when online.'
    : 'Unable to load this audio. Check your connection and try again, or use the download link.';
}

function persistResumePosition(force: boolean): void {
  const track = state.track;
  const activeKey = getTrackKey(track);
  if (!track || !activeKey || resumeRestoredTrackKey !== activeKey) {
    return;
  }
  // An outro-skipped episode is finished; late flushes must not save it again.
  if (outroAutoEndedTrackKey === activeKey) return;
  const current =
    audioEl && Number.isFinite(audioEl.currentTime)
      ? audioEl.currentTime
      : state.currentTime;
  if (!Number.isFinite(current)) return;

  const duration = getEffectiveDuration();
  if (isNearEnclosureCompletion(current, duration)) {
    clearEnclosureResumePosition(track.articleId, storageOverride);
    state.resumeVersion += 1;
    lastResumeSavedAt = Date.now();
    return;
  }

  const now = Date.now();
  if (!force && now - lastResumeSavedAt < ENCLOSURE_RESUME_SAVE_INTERVAL_MS) {
    return;
  }
  lastResumeSavedAt = now;
  writeEnclosureResumePosition(
    track.articleId,
    current,
    duration,
    storageOverride,
    now,
  );
  state.resumeVersion += 1;
}

registerPlaybackSource('audio', {
  pause: () => {
    if (state.isPlaying) {
      pauseAudio();
    }
  },
  restoreMediaSession: (session) => {
    if (!state.track || resolveMediaSession() !== session) return;
    syncAudioMediaSession();
  },
});

// Module-level so these apply even while the mini-player is not mounted.
if (
  typeof window !== 'undefined' &&
  typeof window.addEventListener === 'function'
) {
  // Another tab changed the queue (key is null when storage was cleared).
  window.addEventListener('storage', (event: StorageEvent) => {
    if (event.key !== null && event.key !== ENCLOSURE_QUEUE_STORAGE_KEY) return;
    state.queue = readEnclosureAudioQueue(storageOverride);
    if (state.track) {
      syncAudioMediaSession();
    }
  });
  // Dispatched on logout; queued podcast URLs can contain private tokens.
  window.addEventListener('feed-me-maybe:private-data-cleared', () => {
    clearAudioSleepTimer();
    state.queue = [];
    if (state.track) {
      syncAudioMediaSession();
    }
  });
}

export function formatAudioTime(seconds: number | null | undefined): string {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) {
    return '0:00';
  }
  const totalSeconds = Math.floor(seconds);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const secs = totalSeconds % 60;
  const paddedSecs = String(secs).padStart(2, '0');
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, '0')}:${paddedSecs}`;
  }
  return `${minutes}:${paddedSecs}`;
}

export function getAudioPlayerState(): AudioPlayerState {
  return state;
}

export function getAudioResumePosition(
  articleId: string | null | undefined,
): number | null {
  // Depend on resumeVersion so reactive Svelte callers update after pause/dismiss/clear.
  void state.resumeVersion;
  if (!articleId) return null;
  return readEnclosureResumePosition(articleId, storageOverride);
}

export function isAudioTrackActive(
  articleId: string | null | undefined,
  enclosureUrl: string | null | undefined,
): boolean {
  if (!articleId || !enclosureUrl || !state.track) return false;
  return (
    state.track.articleId === articleId &&
    state.track.enclosureUrl === enclosureUrl
  );
}

function loadAudioElementSafely(el: HTMLAudioElement): void {
  if (typeof el.load === 'function') {
    try {
      el.load();
    } catch {
      // Ignore synthetic element load failures.
    }
  }
}

function syncAudioElementSource(url: string): void {
  if (!audioEl) return;
  audioEl.src = url;
  assignedAudioSrc = url;
  assignedAudioResolvedSrc = audioEl.src || url;
}

function isAudioElementSourceSynced(
  el: HTMLAudioElement,
  track: AudioTrack,
): boolean {
  const currentSrc = el.src;
  if (!currentSrc) return false;
  if (currentSrc === track.enclosureUrl) return true;
  return (
    assignedAudioSrc === track.enclosureUrl &&
    assignedAudioResolvedSrc === currentSrc
  );
}

function clearAudioElement(): void {
  assignedAudioSrc = null;
  assignedAudioResolvedSrc = null;
  if (!audioEl) return;
  if (typeof audioEl.pause === 'function') {
    try {
      audioEl.pause();
    } catch {
      // Ignore synthetic element pause failures.
    }
  }
  try {
    audioEl.removeAttribute('src');
    loadAudioElementSafely(audioEl);
  } catch {
    // Ignore synthetic element cleanup failures.
  }
}

export function attachAudioElement(el: HTMLAudioElement): void {
  audioEl = el;
  assignedAudioSrc = null;
  assignedAudioResolvedSrc = null;
  audioEl.playbackRate = state.playbackRate;
  if (state.track) {
    if (isBrowserOffline()) {
      clearAudioElement();
    } else if (!isAudioElementSourceSynced(audioEl, state.track)) {
      syncAudioElementSource(state.track.enclosureUrl);
    } else {
      assignedAudioSrc = state.track.enclosureUrl;
      assignedAudioResolvedSrc = audioEl.src || state.track.enclosureUrl;
    }
  }
}

export function detachAudioElement(el: HTMLAudioElement): void {
  if (audioEl === el) {
    audioEl = null;
    assignedAudioSrc = null;
    assignedAudioResolvedSrc = null;
  }
}

export function flushAudioResume(force = true): void {
  persistResumePosition(force);
}

export async function playAudio(): Promise<void> {
  if (!state.track) return;
  if (isBrowserOffline()) {
    state.isPlaying = false;
    state.error = formatPlaybackErrorMessage(true);
    syncAudioMediaSession();
    return;
  }
  // A playing episode must not also wait in Up Next.
  removeQueuedAudioTrack(state.track.articleId, state.track.enclosureUrl);
  // Replaying an outro-skipped episode starts over, like a naturally ended one.
  if (outroAutoEndedTrackKey === getTrackKey(state.track)) {
    seekAudioTo(
      resolveSafeSkipWindow(state.track, getEffectiveDuration()).introSecs,
    );
  }
  if (!audioEl) {
    notifyPlaybackStarted('audio');
    state.isPlaying = true;
    state.error = null;
    syncAudioMediaSession({ force: true });
    return;
  }
  const needsSourceReload =
    !isAudioElementSourceSynced(audioEl, state.track) || Boolean(audioEl.error);
  if (needsSourceReload) {
    syncAudioElementSource(state.track.enclosureUrl);
    state.metadataReady = false;
    resumeRestoredTrackKey = null;
    loadAudioElementSafely(audioEl);
  }
  audioEl.playbackRate = state.playbackRate;
  state.error = null;
  notifyPlaybackStarted('audio');
  try {
    await audioEl.play();
    state.isPlaying = true;
    syncAudioMediaSession({ force: true });
  } catch (err) {
    const errName = err instanceof Error ? err.name : '';
    state.isPlaying = false;
    if (errName !== 'AbortError' && errName !== 'NotAllowedError') {
      state.error = formatPlaybackErrorMessage();
    }
    syncAudioMediaSession();
  }
}

export function pauseAudio(): void {
  if (!state.track) return;
  if (audioEl && typeof audioEl.pause === 'function') {
    try {
      audioEl.pause();
    } catch {
      // Ignore synthetic element pause failures.
    }
  }
  state.isPlaying = false;
  persistResumePosition(true);
  syncAudioMediaSession();
}

export async function loadAndPlayAudio(
  track: AudioTrack,
  options?: { startSeconds?: number },
): Promise<void> {
  const nextKey = getTrackKey(track);
  if (!nextKey) return;

  const requestedStartSeconds =
    typeof options?.startSeconds === 'number' &&
    Number.isFinite(options.startSeconds) &&
    options.startSeconds >= 0
      ? options.startSeconds
      : null;

  const currentKey = getTrackKey(state.track);
  if (currentKey === nextKey) {
    if (isBrowserOffline()) {
      state.error = formatPlaybackErrorMessage(true);
      syncAudioMediaSession();
      return;
    }
    const previousFeedRate = normalizeAudioPlaybackRate(
      state.track?.audioPlaybackRate,
    );
    state.track = { ...track };
    // Keep a manual speed change unless the feed preference itself changed.
    if (
      normalizeAudioPlaybackRate(track.audioPlaybackRate) !== previousFeedRate
    ) {
      applyResolvedPlaybackRate(state.track);
    }
    if (requestedStartSeconds !== null) {
      seekAudioTo(requestedStartSeconds);
    }
    await playAudio();
    return;
  }

  if (isBrowserOffline() && requestedStartSeconds !== null && state.isPlaying) {
    state.error = formatPlaybackErrorMessage(true);
    syncAudioMediaSession();
    return;
  }

  // Flush the outgoing track's resume position before switching.
  if (state.track) {
    persistResumePosition(true);
  }

  const parsedDuration = parseEnclosureDuration(track.durationSeconds);
  let initialPosition: number;
  if (requestedStartSeconds !== null) {
    initialPosition =
      parsedDuration !== null && parsedDuration > 0
        ? Math.min(requestedStartSeconds, parsedDuration)
        : requestedStartSeconds;
    pendingStartTimeSeconds = initialPosition;
  } else {
    pendingStartTimeSeconds = null;
    const savedPosition = readEnclosureResumePosition(
      track.articleId,
      storageOverride,
    );
    initialPosition =
      savedPosition !== null &&
      !isNearEnclosureCompletion(savedPosition, parsedDuration)
        ? parsedDuration !== null && parsedDuration > 0
          ? Math.min(savedPosition, Math.max(0, parsedDuration - 1))
          : savedPosition
        : 0;
  }

  state.track = { ...track };
  applyResolvedPlaybackRate(state.track);
  state.isPlaying = false;
  state.currentTime =
    requestedStartSeconds !== null
      ? initialPosition
      : initialPosition >= 1
        ? initialPosition
        : 0;
  state.duration = parsedDuration;
  state.metadataReady = false;
  state.error = null;
  resumeRestoredTrackKey = null;
  lastResumeSavedAt = 0;
  outroSkipSuppressedTrackKey = null;
  outroAutoEndedTrackKey = null;
  if (requestedStartSeconds !== null) {
    syncOutroSkipSuppression(state.track, initialPosition, parsedDuration);
  }

  if (isBrowserOffline()) {
    clearAudioElement();
    state.error = formatPlaybackErrorMessage(true);
    syncAudioMediaSession();
    return;
  }

  if (audioEl) {
    syncAudioElementSource(track.enclosureUrl);
    audioEl.playbackRate = state.playbackRate;
    loadAudioElementSafely(audioEl);
    if (requestedStartSeconds !== null) {
      try {
        audioEl.currentTime = initialPosition;
      } catch {
        // Ignore browsers that reject currentTime assignment before loadedmetadata.
      }
    }
  }

  syncAudioMediaSession();
  await playAudio();
}

export async function toggleAudioPlayPause(): Promise<void> {
  if (!state.track) return;
  if (state.isPlaying) {
    pauseAudio();
  } else {
    await playAudio();
  }
}

export function seekAudioTo(seconds: number): void {
  if (!state.track || !Number.isFinite(seconds)) return;
  const effectiveDuration = getEffectiveDuration();
  const clamped =
    effectiveDuration !== null && effectiveDuration > 0
      ? Math.min(effectiveDuration, Math.max(0, seconds))
      : Math.max(0, seconds);
  if (audioEl) {
    audioEl.currentTime = clamped;
  }
  state.currentTime = clamped;
  const activeKey = getTrackKey(state.track);
  outroAutoEndedTrackKey = null;
  syncOutroSkipSuppression(state.track, clamped, effectiveDuration);
  // Before metadata arrives, this target must win over the earlier start/resume position.
  if (resumeRestoredTrackKey !== activeKey) {
    pendingStartTimeSeconds = clamped;
  }
  persistResumePosition(true);
  updateMediaSessionPositionState();
}

export function seekAudioBy(deltaSeconds: number): void {
  if (!state.track || !Number.isFinite(deltaSeconds)) return;
  const current =
    audioEl && Number.isFinite(audioEl.currentTime)
      ? audioEl.currentTime
      : state.currentTime;
  seekAudioTo(current + deltaSeconds);
}

export function setAudioPlaybackRate(rate: EnclosurePlaybackRate): void {
  if (!ENCLOSURE_PLAYBACK_RATES.includes(rate)) return;
  const trackFeedRate = normalizeAudioPlaybackRate(
    state.track?.audioPlaybackRate,
  );
  if (trackFeedRate === null) {
    globalPlaybackRate = rate;
    state.isFeedPlaybackRateOverride = false;
  } else {
    state.isFeedPlaybackRateOverride = rate === trackFeedRate;
  }
  state.playbackRate = rate;
  if (audioEl) {
    audioEl.playbackRate = rate;
  }
  updateMediaSessionPositionState();
}

function clearSleepTimerInterval(): void {
  if (sleepTimerInterval !== null) {
    clearInterval(sleepTimerInterval);
    sleepTimerInterval = null;
  }
}

function computeSleepTimerRemainingSeconds(
  endsAtMs: number,
  now = Date.now(),
): number {
  return Math.max(0, Math.ceil((endsAtMs - now) / 1000));
}

function tickSleepTimer(): void {
  if (
    state.sleepTimerMode !== 'duration' ||
    state.sleepTimerEndsAtMs === null
  ) {
    clearSleepTimerInterval();
    return;
  }
  const now = Date.now();
  if (now >= state.sleepTimerEndsAtMs) {
    clearAudioSleepTimer();
    pauseAudio();
    return;
  }
  state.sleepTimerRemainingSeconds = computeSleepTimerRemainingSeconds(
    state.sleepTimerEndsAtMs,
    now,
  );
}

export function syncAudioSleepTimer(): void {
  if (state.sleepTimerMode !== 'duration') return;
  tickSleepTimer();
}

export function clearAudioSleepTimer(): void {
  clearSleepTimerInterval();
  state.sleepTimerMode = 'off';
  state.sleepTimerEndsAtMs = null;
  state.sleepTimerRemainingSeconds = null;
}

export function setAudioSleepTimer(config: AudioSleepTimerConfig): void {
  if (config.mode === 'end_of_episode') {
    clearSleepTimerInterval();
    state.sleepTimerMode = 'end_of_episode';
    state.sleepTimerEndsAtMs = null;
    state.sleepTimerRemainingSeconds = null;
    return;
  }

  if (!Number.isFinite(config.durationSeconds)) {
    return;
  }
  const roundedSeconds = Math.round(config.durationSeconds);
  if (roundedSeconds <= 0) {
    return;
  }

  clearSleepTimerInterval();
  const now = Date.now();
  const endsAtMs = now + roundedSeconds * 1000;
  state.sleepTimerMode = 'duration';
  state.sleepTimerEndsAtMs = endsAtMs;
  state.sleepTimerRemainingSeconds = computeSleepTimerRemainingSeconds(
    endsAtMs,
    now,
  );
  sleepTimerInterval = setInterval(
    tickSleepTimer,
    SLEEP_TIMER_TICK_INTERVAL_MS,
  );
}

export function extendAudioSleepTimer(extraSeconds: number): void {
  if (
    state.sleepTimerMode !== 'duration' ||
    state.sleepTimerEndsAtMs === null
  ) {
    return;
  }
  if (!Number.isFinite(extraSeconds)) {
    return;
  }
  const roundedSeconds = Math.round(extraSeconds);
  if (roundedSeconds <= 0) {
    return;
  }
  const now = Date.now();
  const baseMs = Math.max(now, state.sleepTimerEndsAtMs);
  const nextEndsAtMs = baseMs + roundedSeconds * 1000;
  state.sleepTimerEndsAtMs = nextEndsAtMs;
  state.sleepTimerRemainingSeconds = computeSleepTimerRemainingSeconds(
    nextEndsAtMs,
    now,
  );
  if (sleepTimerInterval === null) {
    sleepTimerInterval = setInterval(
      tickSleepTimer,
      SLEEP_TIMER_TICK_INTERVAL_MS,
    );
  }
}

function normalizeQueuedTrack(track: AudioTrack): AudioTrack | null {
  if (!getTrackKey(track)) return null;
  const normalized: AudioTrack = {
    articleId: track.articleId,
    articleTitle: track.articleTitle,
    feedTitle: track.feedTitle ?? null,
    enclosureUrl: track.enclosureUrl,
    durationSeconds: parseEnclosureDuration(track.durationSeconds),
  };
  if (typeof track.feedId === 'string' && track.feedId.trim()) {
    normalized.feedId = track.feedId.trim();
  }
  const playbackRate = normalizeAudioPlaybackRate(track.audioPlaybackRate);
  if (playbackRate !== null) {
    normalized.audioPlaybackRate = playbackRate;
  }
  const skipIntro = normalizeAudioSkipSeconds(track.audioSkipIntroSecs);
  if (skipIntro !== null) {
    normalized.audioSkipIntroSecs = skipIntro;
  }
  const skipOutro = normalizeAudioSkipSeconds(track.audioSkipOutroSecs);
  if (skipOutro !== null) {
    normalized.audioSkipOutroSecs = skipOutro;
  }
  return normalized;
}

function persistAudioQueue(): void {
  writeEnclosureAudioQueue(state.queue, storageOverride);
}

export function enqueueAudioTrack(
  track: AudioTrack,
  position: 'next' | 'last' = 'last',
): void {
  const normalized = normalizeQueuedTrack(track);
  if (!normalized) return;
  const targetKey = getTrackKey(normalized);
  // The loaded episode is only worth queueing (to replay) once it has ended.
  if (
    targetKey === getTrackKey(state.track) &&
    !audioEl?.ended &&
    targetKey !== outroAutoEndedTrackKey
  ) {
    return;
  }
  const filtered = state.queue.filter(
    (item) => getTrackKey(item) !== targetKey,
  );
  const updated =
    position === 'next' ? [normalized, ...filtered] : [...filtered, normalized];
  state.queue = updated.slice(0, ENCLOSURE_QUEUE_MAX_ENTRIES);
  persistAudioQueue();
  if (state.track) {
    syncAudioMediaSession();
  }
}

export async function playNextQueuedAudio(): Promise<void> {
  if (state.queue.length === 0) return;
  if (isBrowserOffline()) {
    state.error = formatPlaybackErrorMessage(true);
    syncAudioMediaSession();
    return;
  }
  const [nextTrack, ...rest] = state.queue;
  state.queue = rest;
  persistAudioQueue();
  await loadAndPlayAudio(nextTrack);
}

export async function playQueuedAudioTrack(track: AudioTrack): Promise<void> {
  if (!getTrackKey(track)) return;
  if (isBrowserOffline()) {
    state.error = formatPlaybackErrorMessage(true);
    syncAudioMediaSession();
    return;
  }
  removeQueuedAudioTrack(track.articleId, track.enclosureUrl);
  await loadAndPlayAudio(track);
}

export function removeQueuedAudioTrack(
  articleId: string,
  enclosureUrl: string,
): void {
  if (!articleId || !enclosureUrl) return;
  const targetKey = `${articleId}:${enclosureUrl}`;
  const nextQueue = state.queue.filter(
    (item) => getTrackKey(item) !== targetKey,
  );
  if (nextQueue.length === state.queue.length) return;
  state.queue = nextQueue;
  persistAudioQueue();
  if (state.track) {
    syncAudioMediaSession();
  }
}

export function reorderAudioQueue(fromIndex: number, toIndex: number): void {
  if (
    !Number.isInteger(fromIndex) ||
    !Number.isInteger(toIndex) ||
    fromIndex < 0 ||
    toIndex < 0 ||
    fromIndex >= state.queue.length ||
    toIndex >= state.queue.length ||
    fromIndex === toIndex
  ) {
    return;
  }
  const nextQueue = [...state.queue];
  const [moved] = nextQueue.splice(fromIndex, 1);
  nextQueue.splice(toIndex, 0, moved);
  state.queue = nextQueue;
  persistAudioQueue();
}

export function clearAudioQueue(): void {
  if (state.queue.length === 0) return;
  state.queue = [];
  persistAudioQueue();
  if (state.track) {
    syncAudioMediaSession();
  }
}

export function stopAndDismissAudio(): void {
  if (state.track) {
    persistResumePosition(true);
  }
  clearAudioSleepTimer();
  clearAudioElement();
  state.track = null;
  state.isPlaying = false;
  state.currentTime = 0;
  state.duration = null;
  state.playbackRate = globalPlaybackRate;
  state.isFeedPlaybackRateOverride = false;
  state.metadataReady = false;
  state.error = null;
  resumeRestoredTrackKey = null;
  pendingStartTimeSeconds = null;
  lastResumeSavedAt = 0;
  outroSkipSuppressedTrackKey = null;
  outroAutoEndedTrackKey = null;
  clearAudioMediaSession();
}

// ── Audio element event handlers (called by AudioMiniPlayer.svelte) ──

export function handleAudioLoadedMetadata(): void {
  const track = state.track;
  const activeKey = getTrackKey(track);
  if (!track || !activeKey) return;

  if (audioEl) {
    audioEl.playbackRate = state.playbackRate;
    const mediaDuration = parseEnclosureDuration(audioEl.duration);
    if (mediaDuration !== null) {
      state.duration = mediaDuration;
    }
  }

  state.metadataReady = true;

  if (resumeRestoredTrackKey !== activeKey) {
    resumeRestoredTrackKey = activeKey;
    const effectiveDuration = getEffectiveDuration();
    if (pendingStartTimeSeconds !== null) {
      const targetSeconds = pendingStartTimeSeconds;
      pendingStartTimeSeconds = null;
      const clamped =
        effectiveDuration !== null && effectiveDuration > 0
          ? Math.min(effectiveDuration, Math.max(0, targetSeconds))
          : Math.max(0, targetSeconds);
      if (audioEl) {
        audioEl.currentTime = clamped;
      }
      state.currentTime = clamped;
      syncOutroSkipSuppression(track, clamped, effectiveDuration);
      persistResumePosition(true);
    } else {
      const savedPosition = readEnclosureResumePosition(
        track.articleId,
        storageOverride,
      );
      let restoredPosition = false;
      if (savedPosition !== null) {
        if (isNearEnclosureCompletion(savedPosition, effectiveDuration)) {
          clearEnclosureResumePosition(track.articleId, storageOverride);
          state.resumeVersion += 1;
        } else {
          const clamped =
            effectiveDuration !== null && effectiveDuration > 0
              ? Math.min(savedPosition, Math.max(0, effectiveDuration - 1))
              : savedPosition;
          if (clamped >= 1) {
            if (audioEl) {
              audioEl.currentTime = clamped;
            }
            state.currentTime = clamped;
            restoredPosition = true;
            syncOutroSkipSuppression(track, clamped, effectiveDuration);
          }
        }
      }
      if (!restoredPosition) {
        const { introSecs } = resolveSafeSkipWindow(track, effectiveDuration);
        if (introSecs > 0) {
          if (audioEl) {
            audioEl.currentTime = introSecs;
          }
          state.currentTime = introSecs;
        }
      }
    }
  }

  updateMediaSessionPositionState();
}

export function handleAudioPlayEvent(): void {
  if (!state.track) return;
  notifyPlaybackStarted('audio');
  if (audioEl) {
    audioEl.playbackRate = state.playbackRate;
  }
  state.isPlaying = true;
  state.error = null;
  syncAudioMediaSession({ force: true });
}

export function handleAudioPauseEvent(): void {
  if (!state.track) return;
  state.isPlaying = false;
  if (
    audioEl &&
    isAudioElementSourceSynced(audioEl, state.track) &&
    Number.isFinite(audioEl.currentTime)
  ) {
    state.currentTime = audioEl.currentTime;
  }
  persistResumePosition(true);
  syncAudioMediaSession();
}

export function handleAudioTimeUpdateEvent(): void {
  const track = state.track;
  if (!track) return;
  if (audioEl && !isAudioElementSourceSynced(audioEl, track)) {
    return;
  }
  if (audioEl && Number.isFinite(audioEl.currentTime)) {
    state.currentTime = audioEl.currentTime;
  }
  const activeKey = getTrackKey(track);
  const effectiveDuration = getEffectiveDuration();
  const { outroSecs } = resolveSafeSkipWindow(track, effectiveDuration);
  if (
    outroSecs > 0 &&
    activeKey &&
    effectiveDuration !== null &&
    outroSkipSuppressedTrackKey !== activeKey &&
    outroAutoEndedTrackKey !== activeKey &&
    state.currentTime >= effectiveDuration - outroSecs
  ) {
    outroAutoEndedTrackKey = activeKey;
    if (audioEl && typeof audioEl.pause === 'function') {
      try {
        audioEl.pause();
      } catch {
        // Ignore synthetic element pause failures.
      }
    }
    handleAudioEndedEvent();
    return;
  }
  persistResumePosition(false);
}

export function handleAudioSeekedEvent(): void {
  if (!state.track) return;
  if (audioEl && !isAudioElementSourceSynced(audioEl, state.track)) {
    return;
  }
  if (audioEl && Number.isFinite(audioEl.currentTime)) {
    state.currentTime = audioEl.currentTime;
  }
  persistResumePosition(true);
  updateMediaSessionPositionState();
}

export function handleAudioEndedEvent(): void {
  const track = state.track;
  if (!track) return;
  state.isPlaying = false;
  clearEnclosureResumePosition(track.articleId, storageOverride);
  state.resumeVersion += 1;
  lastResumeSavedAt = Date.now();
  if (state.sleepTimerMode === 'end_of_episode') {
    clearAudioSleepTimer();
    syncAudioMediaSession();
    return;
  }
  if (state.queue.length > 0) {
    void playNextQueuedAudio();
    return;
  }
  syncAudioMediaSession();
}

export function handleAudioErrorEvent(): void {
  if (!state.track) return;
  state.isPlaying = false;
  state.error = formatPlaybackErrorMessage();
  syncAudioMediaSession();
}

export function handleAudioCanPlayEvent(): void {
  if (!state.track) return;
  if (state.error) {
    state.error = null;
  }
}

// ── Test helpers ──

export function configureAudioPlayerForTests(options: {
  storage?: Storage | null;
  mediaSession?: MediaSession | null;
  offline?: boolean;
}): void {
  storageOverride = options.storage;
  mediaSessionOverride = options.mediaSession;
  offlineOverride = options.offline;
  if (options.storage !== undefined) {
    state.queue = readEnclosureAudioQueue(storageOverride);
  }
}

export function resetAudioPlayerForTests(): void {
  stopAndDismissAudio();
  state.queue = [];
  globalPlaybackRate = 1;
  state.playbackRate = 1;
  state.isFeedPlaybackRateOverride = false;
  outroSkipSuppressedTrackKey = null;
  outroAutoEndedTrackKey = null;
  audioEl = null;
  storageOverride = undefined;
  mediaSessionOverride = undefined;
  offlineOverride = undefined;
}
