export type MediaSessionOwner = 'audio' | 'tts';

export const ALL_MEDIA_SESSION_ACTIONS: readonly MediaSessionAction[] = [
  'play',
  'pause',
  'stop',
  'seekbackward',
  'seekforward',
  'seekto',
  'previoustrack',
  'nexttrack',
];

export interface PlaybackSourceHooks {
  pause?: () => void;
  restoreMediaSession?: (session: MediaSession) => void;
}

const sessionOwners = new WeakMap<MediaSession, MediaSessionOwner>();
const playbackSources = new Map<MediaSessionOwner, Set<PlaybackSourceHooks>>();

export function setMediaSessionActionSafely(
  session: MediaSession,
  action: MediaSessionAction,
  handler: MediaSessionActionHandler | null,
): void {
  if (typeof session.setActionHandler !== 'function') return;
  try {
    session.setActionHandler(action, handler);
  } catch {
    // Ignore actions unsupported by the current user agent.
  }
}

export function getMediaSessionOwner(
  session: MediaSession | null | undefined,
): MediaSessionOwner | null {
  if (!session) return null;
  return sessionOwners.get(session) ?? null;
}

export function claimMediaSession(
  owner: MediaSessionOwner,
  session: MediaSession,
  options: { force?: boolean } = {},
): boolean {
  const currentOwner = sessionOwners.get(session) ?? null;
  if (!options.force && currentOwner !== null && currentOwner !== owner) {
    return false;
  }
  if (currentOwner !== owner) {
    for (const action of ALL_MEDIA_SESSION_ACTIONS) {
      setMediaSessionActionSafely(session, action, null);
    }
    sessionOwners.set(session, owner);
  }
  return true;
}

export function releaseMediaSession(
  owner: MediaSessionOwner,
  session: MediaSession,
): boolean {
  const currentOwner = sessionOwners.get(session) ?? null;
  if (currentOwner !== owner) {
    return false;
  }
  for (const action of ALL_MEDIA_SESSION_ACTIONS) {
    setMediaSessionActionSafely(session, action, null);
  }
  try {
    session.playbackState = 'none';
  } catch {
    // Ignore read-only implementations.
  }
  try {
    session.metadata = null;
  } catch {
    // Ignore read-only implementations.
  }
  sessionOwners.delete(session);

  for (const [candidateOwner, sources] of playbackSources.entries()) {
    if (candidateOwner === owner) continue;
    for (const source of Array.from(sources)) {
      source.restoreMediaSession?.(session);
      if (sessionOwners.has(session)) {
        return true;
      }
    }
  }
  return true;
}

export function registerPlaybackSource(
  owner: MediaSessionOwner,
  hooks: PlaybackSourceHooks,
): () => void {
  let set = playbackSources.get(owner);
  if (!set) {
    set = new Set();
    playbackSources.set(owner, set);
  }
  set.add(hooks);
  return () => {
    set.delete(hooks);
    if (set.size === 0) {
      playbackSources.delete(owner);
    }
  };
}

export function notifyPlaybackStarted(owner: MediaSessionOwner): void {
  for (const [candidateOwner, sources] of playbackSources.entries()) {
    if (candidateOwner === owner) continue;
    for (const source of Array.from(sources)) {
      source.pause?.();
    }
  }
}
