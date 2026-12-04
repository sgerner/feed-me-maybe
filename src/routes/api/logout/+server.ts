import type { RequestHandler } from './$types';
import { clearCsrfCookie } from '#lib/server/auth/csrf.ts';
import {
  destroySession,
  clearSessionCookie,
  getSessionCookieName,
} from '#lib/server/auth/session.ts';

export const POST: RequestHandler = async ({ cookies, url, request }) => {
  const sessionId = cookies.get(getSessionCookieName());

  if (sessionId) {
    destroySession(sessionId);
  }

  const headers = new Headers({
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
  });
  headers.append('Set-Cookie', clearSessionCookie({ url, request }));
  headers.append('Set-Cookie', clearCsrfCookie({ url, request }));

  return new Response(JSON.stringify({ success: true }), {
    status: 200,
    headers,
  });
};
