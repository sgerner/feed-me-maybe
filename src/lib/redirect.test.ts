import { describe, expect, it } from 'vitest';
import { buildLoginHref, safeReturnTo } from './redirect';
import { safeReturnTo as serverSafeReturnTo } from '#lib/server/auth/redirect.ts';

describe('safeReturnTo and buildLoginHref', () => {
  it('preserves valid same-origin paths, query strings, and hashes', () => {
    expect(safeReturnTo('/saved?page=2#top')).toBe('/saved?page=2#top');
    expect(serverSafeReturnTo('/inbox?category=Tech')).toBe(
      '/inbox?category=Tech',
    );
    expect(buildLoginHref('/articles/a-1?from=%2Finbox')).toBe(
      '/login?returnTo=%2Farticles%2Fa-1%3Ffrom%3D%252Finbox',
    );
  });

  it('blocks external URLs, protocol-relative URLs, backslashes, /login, and /api/ loops', () => {
    expect(safeReturnTo('https://evil.example/steal')).toBe('/');
    expect(safeReturnTo('//evil.example/steal')).toBe('/');
    expect(safeReturnTo('/\\evil.example')).toBe('/');
    expect(safeReturnTo('/login')).toBe('/');
    expect(safeReturnTo('/login?returnTo=%2Fsaved')).toBe('/');
    expect(safeReturnTo('/api/events')).toBe('/');
    expect(safeReturnTo('/api/login')).toBe('/');
    expect(safeReturnTo(undefined)).toBe('/');
    expect(buildLoginHref('//evil.example')).toBe('/login?returnTo=%2F');
    expect(buildLoginHref('/login')).toBe('/login?returnTo=%2F');
  });
});
