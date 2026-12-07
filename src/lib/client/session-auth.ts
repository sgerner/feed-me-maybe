export const SESSION_AUTH_CHANGE_EVENT = 'feed-me-maybe:session-auth-change';

export type SessionAuthChangeDetail = {
  expired: boolean;
};

type SessionAuthListener = (expired: boolean) => void;

let sessionExpiredState = false;
const listeners = new Set<SessionAuthListener>();

function setSessionExpiredState(next: boolean): void {
  const changed = sessionExpiredState !== next;
  sessionExpiredState = next;
  if (!changed) return;
  for (const listener of [...listeners]) {
    try {
      listener(next);
    } catch {
      // Never let one subscriber break auth state coordination.
    }
  }
}

export function isSessionExpired(): boolean {
  return sessionExpiredState;
}

export function markSessionExpired(): void {
  setSessionExpiredState(true);
}

export function clearSessionExpired(): void {
  setSessionExpiredState(false);
}

export function subscribeSessionAuth(
  listener: SessionAuthListener,
): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
