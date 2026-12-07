import type { RequestHandler } from './$types';
import { verifyPassword } from '#lib/server/auth/password.ts';
import { createCsrfToken, setCsrfCookie } from '#lib/server/auth/csrf.ts';
import {
  createSession,
  destroySession,
  getSessionCookieName,
  markPostLoginReaderReturn,
  setSessionCookie,
} from '#lib/server/auth/session.ts';
import { withPostLoginReaderGate } from '#lib/redirect.ts';
import { safeReturnTo } from '#lib/server/auth/redirect.ts';
import {
  consumeLoginAttempt,
  getClientAddress as getSafeClientAddress,
  resetLoginAttempts,
} from '#lib/server/auth/rate-limit.ts';

export const POST: RequestHandler = async ({
  request,
  cookies,
  getClientAddress,
  url,
}) => {
  const address = getSafeClientAddress(getClientAddress);
  const rate = consumeLoginAttempt(address);
  if (!rate.allowed) {
    return Response.json(
      { error: 'Too many attempts. Try again later.' },
      {
        status: 429,
        headers: {
          'Cache-Control': 'no-store',
          'Retry-After': String(rate.retryAfterSeconds || 300),
        },
      },
    );
  }

  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: 'Invalid request body' }, { status: 400 });
  }
  const { password } = body;

  if (!password || typeof password !== 'string') {
    return Response.json({ error: 'Password is required' }, { status: 400 });
  }

  if (!verifyPassword(password)) {
    return Response.json({ error: 'Invalid password' }, { status: 401 });
  }

  const previousSessionId = cookies?.get?.(getSessionCookieName());
  const session = createSession();
  if (previousSessionId && previousSessionId !== session.id) {
    destroySession(previousSessionId);
  }
  resetLoginAttempts(getSafeClientAddress(getClientAddress));
  const sessionCookieHeader = setSessionCookie(session.id, { url, request });
  const csrfCookieHeader = setCsrfCookie(createCsrfToken(), { url, request });
  const rawReturnTo = safeReturnTo(
    body.returnTo ?? url.searchParams.get('returnTo'),
  );
  markPostLoginReaderReturn(session.id, rawReturnTo);
  const returnTo = withPostLoginReaderGate(rawReturnTo);
  const headers = new Headers({
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
  });
  headers.append('Set-Cookie', sessionCookieHeader);
  headers.append('Set-Cookie', csrfCookieHeader);

  return new Response(JSON.stringify({ success: true, returnTo }), {
    status: 200,
    headers,
  });
};
