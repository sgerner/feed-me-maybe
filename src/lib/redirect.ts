function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/** Accept only a same-origin path for post-login redirects. */
export function safeReturnTo(value: unknown): string {
  if (
    typeof value !== 'string' ||
    !value.startsWith('/') ||
    value.startsWith('//') ||
    value.includes('\\') ||
    hasControlChars(value)
  )
    return '/';

  try {
    const target = new URL(value, 'http://feed-me-maybe.local');
    if (
      target.origin !== 'http://feed-me-maybe.local' ||
      target.pathname.startsWith('//') ||
      target.pathname.includes('\\')
    )
      return '/';
    if (
      target.pathname === '/login' ||
      target.pathname.startsWith('/login/') ||
      target.pathname === '/api' ||
      target.pathname.startsWith('/api/')
    ) {
      return '/';
    }
    return `${target.pathname}${target.search}${target.hash}`;
  } catch {
    return '/';
  }
}

/** Build a /login URL carrying a sanitized same-origin returnTo parameter. */
export function buildLoginHref(returnTo?: unknown): string {
  const sanitized = safeReturnTo(returnTo);
  const loginUrl = new URL('/login', 'http://feed-me-maybe.local');
  loginUrl.searchParams.set('returnTo', sanitized);
  return `${loginUrl.pathname}${loginUrl.search}`;
}

/**
 * Append `skipOpen=1` when redirecting from `/login` back to `/articles/[id]`
 * so returning after re-authentication does not trigger a passive `open`
 * mutation over `unread` or `restore` state.
 */
export function withPostLoginReaderGate(returnTo: unknown): string {
  const sanitized = safeReturnTo(returnTo);
  try {
    const target = new URL(sanitized, 'http://feed-me-maybe.local');
    if (/^\/articles\/[^/]+$/.test(target.pathname)) {
      target.searchParams.set('skipOpen', '1');
      return `${target.pathname}${target.search}${target.hash}`;
    }
  } catch {
    // Fall back to the sanitized path below.
  }
  return sanitized;
}
