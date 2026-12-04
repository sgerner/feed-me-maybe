import { getDb } from '#lib/server/db/index.ts';
import { readPrivateEnv } from '#lib/server/env.ts';
import crypto from 'node:crypto';

const SESSION_COOKIE_NAME = 'feed-me-maybe-session';
export const SESSION_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
export const SESSION_RENEWAL_INTERVAL_MS = 24 * 60 * 60 * 1000;

export interface CookieSecurityContext {
  url?: URL | string;
  request?: Request;
  secure?: boolean;
}

function parseBooleanEnv(value: string | undefined): boolean | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim().toLowerCase();
  if (!normalized) return undefined;
  if (
    normalized === 'true' ||
    normalized === '1' ||
    normalized === 'yes' ||
    normalized === 'on'
  ) {
    return true;
  }
  if (
    normalized === 'false' ||
    normalized === '0' ||
    normalized === 'no' ||
    normalized === 'off'
  ) {
    return false;
  }
  return undefined;
}

export function shouldUseSecureCookies(
  context: CookieSecurityContext = {},
): boolean {
  const envOverride = parseBooleanEnv(readPrivateEnv('COOKIE_SECURE'));
  if (envOverride !== undefined) {
    return envOverride;
  }

  if (typeof context.secure === 'boolean') {
    return context.secure;
  }

  if (context.url) {
    try {
      const parsed =
        context.url instanceof URL ? context.url : new URL(context.url);
      if (parsed.protocol === 'https:') {
        return true;
      }
    } catch {
      // Ignore malformed URLs and inspect forwarded protocol headers next.
    }
  }

  const protoHeader = (process.env.PROTOCOL_HEADER || 'x-forwarded-proto')
    .trim()
    .toLowerCase();
  if (protoHeader && context.request) {
    const forwardedProto = context.request.headers
      .get(protoHeader)
      ?.split(',')[0]
      ?.trim()
      .toLowerCase();
    if (forwardedProto === 'https') {
      return true;
    }
  }

  return false;
}

export function getSessionCookieOptions(context: CookieSecurityContext = {}) {
  return {
    path: '/',
    httpOnly: true,
    sameSite: 'lax' as const,
    maxAge: SESSION_MAX_AGE_MS / 1000,
    secure: shouldUseSecureCookies(context),
  };
}

export interface Session {
  id: string;
  userId: string;
  createdAt: Date;
  expiresAt: Date;
  renewed?: boolean;
}

export function createSession(nowMs = Date.now(), userId = 'admin'): Session {
  const db = getDb();
  const id = crypto.randomUUID();
  const now = new Date(nowMs);
  const expiresAt = new Date(nowMs + SESSION_MAX_AGE_MS);
  const effectiveUserId = userId.trim() || 'admin';

  db.prepare(
    'INSERT INTO sessions (id, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)',
  ).run(id, effectiveUserId, now.getTime(), expiresAt.getTime());

  return {
    id,
    userId: effectiveUserId,
    createdAt: now,
    expiresAt,
    renewed: false,
  };
}

export function validateSession(
  sessionId: string,
  now = Date.now(),
): Session | null {
  const db = getDb();
  const row = db
    .prepare('SELECT * FROM sessions WHERE id = ?')
    .get(sessionId) as Record<string, unknown> | undefined;

  if (!row) return null;

  const expiresAtMs = Number(row.expires_at);
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= now) {
    db.prepare('DELETE FROM sessions WHERE id = ?').run(row.id as string);
    return null;
  }

  const session: Session = {
    id: row.id as string,
    userId: row.user_id as string,
    createdAt: new Date(row.created_at as number),
    expiresAt: new Date(expiresAtMs),
    renewed: false,
  };

  if (expiresAtMs - now <= SESSION_MAX_AGE_MS - SESSION_RENEWAL_INTERVAL_MS) {
    const nextExpiresAtMs = now + SESSION_MAX_AGE_MS;
    const updated = db
      .prepare(
        'UPDATE sessions SET expires_at = ? WHERE id = ? AND expires_at > ?',
      )
      .run(nextExpiresAtMs, session.id, now);
    if (updated.changes === 0) {
      return null;
    }
    session.expiresAt = new Date(nextExpiresAtMs);
    session.renewed = true;
  }

  return session;
}

export function destroySession(sessionId: string): void {
  const db = getDb();
  db.prepare('DELETE FROM sessions WHERE id = ?').run(sessionId);
}

export function getSessionCookieName(): string {
  return SESSION_COOKIE_NAME;
}

export function setSessionCookie(
  sessionId: string,
  context?: CookieSecurityContext | boolean,
): string {
  const secure =
    typeof context === 'boolean'
      ? shouldUseSecureCookies({ secure: context })
      : shouldUseSecureCookies(context);
  return `${SESSION_COOKIE_NAME}=${sessionId}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${SESSION_MAX_AGE_MS / 1000}${secure ? '; Secure' : ''}`;
}

export function clearSessionCookie(
  context?: CookieSecurityContext | boolean,
): string {
  const secure =
    typeof context === 'boolean'
      ? shouldUseSecureCookies({ secure: context })
      : shouldUseSecureCookies(context);
  return `${SESSION_COOKIE_NAME}=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0${secure ? '; Secure' : ''}`;
}
