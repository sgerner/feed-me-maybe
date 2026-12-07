import { fail, redirect } from '@sveltejs/kit';
import type { Actions, PageServerLoad } from './$types';
import { verifyPassword } from '#lib/server/auth/password.ts';
import {
  createSession,
  destroySession,
  getSessionCookieName,
  getSessionCookieOptions,
  markPostLoginReaderReturn,
  validateSession,
} from '#lib/server/auth/session.ts';
import {
  consumeLoginAttempt,
  getClientAddress as getSafeClientAddress,
  resetLoginAttempts,
} from '#lib/server/auth/rate-limit.ts';
import { withPostLoginReaderGate } from '#lib/redirect.ts';
import { safeReturnTo } from '#lib/server/auth/redirect.ts';

export const load: PageServerLoad = async ({ cookies, url, request }) => {
  const returnTo = safeReturnTo(url.searchParams.get('returnTo'));
  const sessionId = cookies.get(getSessionCookieName());
  if (sessionId) {
    const session = validateSession(sessionId);
    if (session) {
      if (session.renewed) {
        cookies.set(
          getSessionCookieName(),
          session.id,
          getSessionCookieOptions({ url, request }),
        );
      }
      markPostLoginReaderReturn(session.id, returnTo);
      throw redirect(302, withPostLoginReaderGate(returnTo));
    }
  }
  return { returnTo };
};

export const actions: Actions = {
  default: async ({ request, cookies, getClientAddress, url }) => {
    const address = getSafeClientAddress(getClientAddress);
    const rate = consumeLoginAttempt(address);
    if (!rate.allowed) {
      return fail(429, {
        error: 'Too many attempts. Try again later.',
        field: 'form',
        retryAfterSeconds: rate.retryAfterSeconds || 300,
      });
    }

    const data = await request.formData();
    const password = data.get('password');

    if (typeof password !== 'string' || password.length === 0) {
      return fail(400, { error: 'Password is required', field: 'password' });
    }

    if (!verifyPassword(password)) {
      return fail(401, { error: 'Invalid password', field: 'password' });
    }

    const previousSessionId = cookies?.get?.(getSessionCookieName());
    const session = createSession();
    if (previousSessionId && previousSessionId !== session.id) {
      destroySession(previousSessionId);
    }
    resetLoginAttempts(getSafeClientAddress(getClientAddress));
    cookies.set(
      getSessionCookieName(),
      session.id,
      getSessionCookieOptions({ url, request }),
    );

    const formReturnTo = data.get('returnTo');
    const returnTo = safeReturnTo(
      typeof formReturnTo === 'string' && formReturnTo.trim().length > 0
        ? formReturnTo
        : url.searchParams.get('returnTo'),
    );
    markPostLoginReaderReturn(session.id, returnTo);
    throw redirect(303, withPostLoginReaderGate(returnTo));
  },
};
