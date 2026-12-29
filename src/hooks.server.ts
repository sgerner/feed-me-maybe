import type { Handle, HandleServerError } from '@sveltejs/kit/hooks';
import { redirect } from '@sveltejs/kit';
import { building, dev } from '$app/env';
import {
  initializeDatabase,
  runPendingRankingRepair,
} from '#lib/server/db/migrate.ts';
import { rebuildArticleHeuristicScores } from '#lib/server/preferences.ts';
import {
  validateSession,
  getSessionCookieName,
  getSessionCookieOptions,
  shouldUseSecureCookies,
} from '#lib/server/auth/session.ts';
import { buildLoginHref } from '#lib/server/auth/redirect.ts';
import { startPolling, stopPolling } from '#lib/server/poller.ts';
import { closeDb, getDb } from '#lib/server/db/index.ts';
import { excludeSavedPagesFeedSql } from '#lib/server/saved-pages.ts';
import { recordAppError } from '#lib/server/logging.ts';
import { closeRealtimeClients } from '#lib/server/realtime.ts';
import {
  CSRF_COOKIE_NAME,
  createCsrfToken,
  getCsrfCookieOptions,
  isCsrfProtectedMutation,
  isValidMutationCsrf,
  setCsrfCookie,
} from '#lib/server/auth/csrf.ts';
import {
  applyPrivateTokenHeaders,
  extractRequestTokenCredentials,
  isAllowlistedReadApiRoute,
  isReadOnlyHttpMethod,
  isSyndicationRoute,
  NO_REFERRER_POLICY,
  PRIVATE_NO_STORE_CACHE_CONTROL,
  validateReadToken,
} from '#lib/server/auth/tokens.ts';
import { isWebhookIngestRoute } from '#lib/server/webhook-ingest.ts';

if (!building) {
  initializeDatabase();
  runPendingRankingRepair(rebuildArticleHeuristicScores);
  startPolling();
  const beginShutdown = () => {
    stopPolling();
    closeRealtimeClients();
  };
  if (!dev) {
    process.once('SIGTERM', beginShutdown);
    process.once('SIGINT', beginShutdown);
  }
  process.once('sveltekit:shutdown', () => {
    beginShutdown();
    // Existing background requests may still need the database to finish.
    process.once('beforeExit', closeDb);
  });
}

/** Check if the user has completed onboarding */
function isSetupComplete(): boolean {
  try {
    const db = getDb();
    const row = db
      .prepare("SELECT value FROM app_settings WHERE key = 'setup_complete'")
      .get() as { value: string } | undefined;
    if (row?.value === 'true') return true;

    const feedRow = db
      .prepare(
        `SELECT COUNT(*) as count FROM feeds WHERE ${excludeSavedPagesFeedSql(undefined, db)}`,
      )
      .get() as { count: number } | undefined;
    return (feedRow?.count ?? 0) > 0;
  } catch {
    return false;
  }
}

function isOnboardingBypassPath(pathname: string): boolean {
  return (
    pathname === '/settings' ||
    pathname.startsWith('/settings/') ||
    pathname === '/api/settings' ||
    pathname.startsWith('/api/settings/') ||
    pathname === '/api/tokens' ||
    pathname.startsWith('/api/tokens/') ||
    pathname === '/api/feeds' ||
    pathname.startsWith('/api/feeds/') ||
    pathname === '/api/opml' ||
    pathname.startsWith('/api/opml/') ||
    pathname === '/api/speech' ||
    pathname.startsWith('/api/speech/') ||
    pathname === '/api/ai' ||
    pathname.startsWith('/api/ai/')
  );
}

function isPwaAssetPath(pathname: string): boolean {
  return (
    pathname === '/manifest.json' ||
    pathname === '/manifest.webmanifest' ||
    pathname === '/registerSW.js' ||
    pathname === '/sw.js' ||
    pathname === '/service-worker.js' ||
    pathname === '/offline' ||
    pathname === '/offline.html' ||
    pathname === '/offline.js' ||
    /^\/workbox-[\w.-]+\.js$/.test(pathname)
  );
}

export const handle: Handle = async ({ event, resolve }) => {
  const tokenCredentials = extractRequestTokenCredentials(
    event.request,
    event.url,
  );
  const hasTokenCredential = tokenCredentials.kind !== 'none';
  const syndicationPath = isSyndicationRoute(event.url.pathname);

  if (hasTokenCredential) {
    const buildTokenErrorResponse = (
      body: Record<string, string>,
      status: 401 | 403,
    ): Response =>
      new Response(JSON.stringify(body), {
        status,
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': PRIVATE_NO_STORE_CACHE_CONTROL,
          'Referrer-Policy': NO_REFERRER_POLICY,
        },
      });

    if (tokenCredentials.kind === 'invalid') {
      return buildTokenErrorResponse({ error: 'Unauthorized' }, 401);
    }

    // Query-string token auth is strictly restricted to outbound syndication feeds.
    if (tokenCredentials.usedQueryParam && !syndicationPath) {
      return buildTokenErrorResponse({ error: 'Unauthorized' }, 401);
    }

    const validatedToken = validateReadToken(tokenCredentials.secret, {
      source: tokenCredentials.source,
    });
    if (!validatedToken) {
      return buildTokenErrorResponse({ error: 'Unauthorized' }, 401);
    }

    // Reject all mutating HTTP methods (POST, PUT, PATCH, DELETE, etc.) using read tokens.
    if (!isReadOnlyHttpMethod(event.request.method)) {
      return buildTokenErrorResponse(
        { error: 'Read tokens only permit GET and HEAD requests' },
        403,
      );
    }

    if (syndicationPath) {
      if (validatedToken.scope !== 'feeds' && validatedToken.scope !== 'api') {
        return buildTokenErrorResponse(
          { error: 'Token scope does not permit feed access' },
          403,
        );
      }
    } else if (isAllowlistedReadApiRoute(event.url.pathname)) {
      if (validatedToken.scope !== 'api') {
        return buildTokenErrorResponse(
          { error: 'Token scope does not permit API access' },
          403,
        );
      }
    } else {
      return buildTokenErrorResponse(
        { error: 'Read tokens are not permitted on this endpoint' },
        403,
      );
    }

    event.locals.readToken = validatedToken;
    event.locals.userId = validatedToken.userId || 'admin';

    const tokenResponse = await resolve(event);
    return applyPrivateTokenHeaders(tokenResponse);
  }

  // Per-feed webhook push ingestion authenticates via its per-feed secret path
  // token and must not require session cookies, CSRF tokens, or onboarding.
  if (isWebhookIngestRoute(event.url.pathname)) {
    return resolve(event);
  }

  const secureCookie = shouldUseSecureCookies(event);
  const stagedSetCookies: string[] = [];
  const stageCookieHeader = (
    name: string,
    value: string,
    options: Parameters<typeof event.cookies.serialize>[2],
  ) => {
    if (typeof event.cookies.serialize === 'function') {
      stagedSetCookies.push(event.cookies.serialize(name, value, options));
    }
  };

  const isApiAuthEndpoint =
    event.url.pathname === '/api/login' || event.url.pathname === '/api/logout';
  const isLoginMutation =
    event.request.method === 'POST' &&
    (event.url.pathname === '/api/login' || event.url.pathname === '/login');

  const csrfCookieOptions = getCsrfCookieOptions(event);
  const existingCsrfCookie = event.cookies.get(CSRF_COOKIE_NAME);
  let csrfToken = existingCsrfCookie || createCsrfToken();
  const issueCsrfCookie = (
    token: string,
    persistOnEvent = !isApiAuthEndpoint && !syndicationPath,
  ) => {
    if (persistOnEvent) {
      event.cookies.set(CSRF_COOKIE_NAME, token, csrfCookieOptions);
    }
    if (event.url.pathname !== '/api/login' && !syndicationPath) {
      stageCookieHeader(CSRF_COOKIE_NAME, token, csrfCookieOptions);
    }
  };
  if (!existingCsrfCookie && !syndicationPath) {
    issueCsrfCookie(csrfToken);
  }

  // Session validation
  const sessionCookieName = getSessionCookieName();
  const sessionId = event.cookies.get(sessionCookieName);
  if (sessionId) {
    const session = validateSession(sessionId);
    if (session) {
      event.locals.sessionId = session.id;
      event.locals.userId = session.userId || 'admin';
      if (
        session.renewed &&
        !isLoginMutation &&
        event.url.pathname !== '/api/logout'
      ) {
        const sessionCookieOptions = getSessionCookieOptions(event);
        event.cookies.set(sessionCookieName, session.id, sessionCookieOptions);
        stageCookieHeader(sessionCookieName, session.id, sessionCookieOptions);
      }
    } else {
      const clearSessionOptions = {
        path: '/',
        httpOnly: true,
        sameSite: 'lax' as const,
        secure: secureCookie,
      };
      if (!isApiAuthEndpoint) {
        event.cookies.delete(sessionCookieName, clearSessionOptions);
      }
      if (event.url.pathname !== '/api/login') {
        stageCookieHeader(sessionCookieName, '', {
          ...clearSessionOptions,
          maxAge: 0,
        });
      }
      if (existingCsrfCookie && !syndicationPath) {
        csrfToken = createCsrfToken();
        issueCsrfCookie(csrfToken);
      }
    }
  }

  const buildAuthErrorResponse = (
    body: Record<string, string>,
    status: 401 | 403 | 409,
  ): Response => {
    const headers = new Headers({
      'Content-Type': 'application/json',
      'Cache-Control': syndicationPath
        ? PRIVATE_NO_STORE_CACHE_CONTROL
        : 'no-store',
      ...(syndicationPath ? { 'Referrer-Policy': NO_REFERRER_POLICY } : {}),
    });
    for (const cookieHeader of stagedSetCookies) {
      headers.append('Set-Cookie', cookieHeader);
    }
    return new Response(JSON.stringify(body), { status, headers });
  };

  // Mutations must originate from this app or carry the double-submit
  // token. Login is intentionally exempt because it creates the session.
  if (
    event.locals.sessionId &&
    isCsrfProtectedMutation(event.request) &&
    event.url.pathname !== '/api/login'
  ) {
    if (!isValidMutationCsrf(event.request, event.url.origin, csrfToken)) {
      return buildAuthErrorResponse({ error: 'CSRF validation failed' }, 403);
    }
  }

  // Auth guard for protected routes
  const publicPaths = new Set(['/login', '/api/login', '/api/logout']);
  const isPublicPath =
    publicPaths.has(event.url.pathname) || isPwaAssetPath(event.url.pathname);
  const isApiRoute = event.url.pathname.startsWith('/api/') || syndicationPath;

  if (!event.locals.sessionId && !isPublicPath) {
    if (isApiRoute) {
      return buildAuthErrorResponse({ error: 'Unauthorized' }, 401);
    }
    throw redirect(
      302,
      buildLoginHref(`${event.url.pathname}${event.url.search}`),
    );
  }

  // First-run detection: if logged in but setup not complete, redirect to onboarding
  if (event.locals.sessionId && !isPublicPath) {
    const setupComplete = isSetupComplete();
    if (
      !setupComplete &&
      event.url.pathname !== '/onboarding' &&
      !isOnboardingBypassPath(event.url.pathname)
    ) {
      if (isApiRoute) {
        return buildAuthErrorResponse(
          { error: 'Onboarding setup required' },
          409,
        );
      }
      throw redirect(302, '/onboarding');
    }
  }

  let response = await resolve(event);
  if (
    event.url.pathname === '/login' &&
    event.request.method === 'POST' &&
    response.status >= 300 &&
    response.status < 400 &&
    !response.headers
      .getSetCookie()
      .some((header) => header.startsWith(`${CSRF_COOKIE_NAME}=`))
  ) {
    const rotatedCsrf = setCsrfCookie(
      existingCsrfCookie ? createCsrfToken() : csrfToken,
      event,
    );
    try {
      response.headers.append('Set-Cookie', rotatedCsrf);
    } catch {
      const headers = new Headers(response.headers);
      headers.append('Set-Cookie', rotatedCsrf);
      response = new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    }
  }
  if (event.locals.sessionId && !isPwaAssetPath(event.url.pathname)) {
    const needsCacheControl = !response.headers.has('Cache-Control');
    const needsReferrerPolicy = !response.headers.has('Referrer-Policy');
    if (needsCacheControl || needsReferrerPolicy) {
      try {
        if (needsCacheControl) {
          response.headers.set('Cache-Control', PRIVATE_NO_STORE_CACHE_CONTROL);
        }
        if (needsReferrerPolicy) {
          response.headers.set('Referrer-Policy', 'no-referrer');
        }
      } catch {
        const headers = new Headers(response.headers);
        if (needsCacheControl) {
          headers.set('Cache-Control', PRIVATE_NO_STORE_CACHE_CONTROL);
        }
        if (needsReferrerPolicy) {
          headers.set('Referrer-Policy', 'no-referrer');
        }
        response = new Response(response.body, {
          status: response.status,
          statusText: response.statusText,
          headers,
        });
      }
    }
  }
  return response;
};

export const handleError: HandleServerError = ({ kind, error, event }) => {
  // SvelteKit 3 also reports expected errors raised with error(...). Only
  // unexpected and framework errors (such as 404s) belong in the error log.
  if (kind === 'app' || kind === 'validation') return;

  const status = kind === 'framework' ? error.status : 500;
  const message = kind === 'framework' ? error.message : 'Internal Error';
  recordAppError({
    source: 'handleError',
    error: kind === 'framework' ? error.message : error,
    details: { status, fallbackMessage: message },
    path: event.url.pathname,
    method: event.request.method,
  });
  // Returning nothing keeps SvelteKit's default safe message and status.
};
