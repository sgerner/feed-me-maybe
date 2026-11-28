import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchWithCsrf, getCsrfToken } from './csrf';

describe('client fetchWithCsrf helper', () => {
  let cookieHeader = '';

  beforeEach(() => {
    vi.restoreAllMocks();
    cookieHeader = '';
    vi.stubGlobal('document', {
      get cookie() {
        return cookieHeader;
      },
      set cookie(value: string) {
        cookieHeader = value;
      },
    });
  });

  it('retries 403 once when document.cookie exposes a refreshed feed-me-maybe-csrf token', async () => {
    cookieHeader = 'other=1';
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockImplementationOnce(async (_input, init) => {
        const headers = new Headers(init?.headers);
        expect(headers.get('x-csrf-token')).toBeNull();
        cookieHeader = 'other=1; feed-me-maybe-csrf=fresh-token-123';
        return new Response(
          JSON.stringify({ error: 'CSRF validation failed' }),
          { status: 403 },
        );
      })
      .mockImplementationOnce(async (_input, init) => {
        const headers = new Headers(init?.headers);
        expect(headers.get('x-csrf-token')).toBe('fresh-token-123');
        return Response.json({ ok: true });
      });
    vi.stubGlobal('fetch', fetchMock);

    expect(getCsrfToken()).toBeNull();
    const res = await fetchWithCsrf('/api/article-state', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ articleId: 'a-1', action: 'save' }),
    });

    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does not retry 403 when feed-me-maybe-csrf token did not change', async () => {
    cookieHeader = 'feed-me-maybe-csrf=unchanged-token';
    const fetchMock = vi.fn<typeof fetch>(
      async () =>
        new Response(JSON.stringify({ error: 'CSRF validation failed' }), {
          status: 403,
        }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const res = await fetchWithCsrf('/api/logout', { method: 'POST' });

    expect(res.status).toBe(403);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('retries at most once even if a second 403 mutates the cookie again', async () => {
    cookieHeader = 'feed-me-maybe-csrf=token-1';
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockImplementationOnce(async () => {
        cookieHeader = 'feed-me-maybe-csrf=token-2';
        return new Response('Forbidden 1', { status: 403 });
      })
      .mockImplementationOnce(async () => {
        cookieHeader = 'feed-me-maybe-csrf=token-3';
        return new Response('Forbidden 2', { status: 403 });
      });
    vi.stubGlobal('fetch', fetchMock);

    const res = await fetchWithCsrf('/api/logout', { method: 'POST' });

    expect(res.status).toBe(403);
    expect(await res.text()).toBe('Forbidden 2');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
