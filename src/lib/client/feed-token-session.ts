import {
  isValidFeedTokenSecret,
  SESSION_FEED_TOKEN_STORAGE_KEY,
} from '#lib/syndication.ts';

function getSessionStorage(): Storage | null {
  try {
    if (typeof sessionStorage === 'undefined') return null;
    return sessionStorage;
  } catch {
    return null;
  }
}

export function readSessionFeedToken(): string {
  const storage = getSessionStorage();
  if (!storage) return '';
  try {
    const raw = storage.getItem(SESSION_FEED_TOKEN_STORAGE_KEY);
    if (!raw || !isValidFeedTokenSecret(raw)) return '';
    return raw.trim();
  } catch {
    return '';
  }
}

export function writeSessionFeedToken(secret: string): void {
  const storage = getSessionStorage();
  if (!storage) return;
  const trimmed = secret.trim();
  if (!isValidFeedTokenSecret(trimmed)) return;
  try {
    storage.setItem(SESSION_FEED_TOKEN_STORAGE_KEY, trimmed);
  } catch {
    // Ignore restricted sessionStorage errors.
  }
}

export function clearSessionFeedToken(): void {
  const storage = getSessionStorage();
  if (!storage) return;
  try {
    storage.removeItem(SESSION_FEED_TOKEN_STORAGE_KEY);
  } catch {
    // Ignore restricted sessionStorage errors.
  }
}
