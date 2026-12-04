import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('#lib/server/network.ts', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('#lib/server/network.ts')>();
  return {
    ...actual,
    fetchSafe: vi.fn(),
  };
});

vi.mock('#lib/server/proxy.ts', () => ({
  getConfiguredProxyBaseUrl: vi.fn(() => undefined),
}));

vi.mock('#lib/server/logging.ts', () => ({
  recordAppError: vi.fn(),
}));

import { fetchSafe, SafeFetchError } from '#lib/server/network.ts';
import { recordAppError } from '#lib/server/logging.ts';
import { GET } from './+server';

function callProxy(
  targetUrl: string | null = 'https://example.com/article',
  sessionId: string | null = 'sess-1',
) {
  const url = new URL('http://localhost/api/proxy');
  if (targetUrl !== null) {
    url.searchParams.set('url', targetUrl);
  }
  return GET({
    url,
    locals: { sessionId: sessionId ?? undefined },
  } as Parameters<typeof GET>[0]);
}

function mockUpstreamHtml(
  body: string,
  options: {
    status?: number;
    headers?: Record<string, string>;
    finalUrl?: string;
    permanentRedirect?: boolean;
  } = {},
) {
  const {
    status = 200,
    headers = {},
    finalUrl = 'https://example.com/article',
    permanentRedirect = false,
  } = options;
  vi.mocked(fetchSafe).mockResolvedValueOnce({
    response: new Response(body, {
      status,
      headers: {
        'content-type': 'text/html; charset=utf-8',
        ...headers,
      },
    }),
    finalUrl,
    permanentRedirect,
  });
}

describe('GET /api/proxy', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('wraps sanitized HTML with mobile viewport metadata, dark color-scheme, padding, media sizing, and strict CSP', async () => {
    mockUpstreamHtml(
      '<html><head><script>alert(1)</script></head><body><h1>Proxied Story</h1><p>Body paragraph.</p><img src="/hero.jpg" alt="Hero"></body></html>',
      { finalUrl: 'https://example.com/articles/story' },
    );

    const response = await callProxy('https://example.com/articles/story');

    expect(response.status).toBe(200);
    const csp = response.headers.get('Content-Security-Policy') || '';
    expect(csp).toContain("script-src 'none'");
    expect(csp).toContain("style-src 'unsafe-inline'");
    expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');

    const html = await response.text();
    expect(html).not.toContain('<script');
    expect(html).toMatch(/^<!doctype html><html lang="en"><head>/);
    expect(html).toContain(
      '<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">',
    );
    expect(html).toContain('<meta name="color-scheme" content="dark">');
    expect(html).toContain('<meta name="theme-color" content="#0f172a">');
    expect(html).toContain('<base href="https://example.com/articles/story">');
    expect(html).toContain('color-scheme: dark');
    expect(html).toContain('padding: 1rem');
    expect(html).toContain('max-width: 100%; height: auto');
    expect(html).toContain('Proxied Story');
  });

  it('preserves and canonicalizes valid <html lang> tags on proxied documents', async () => {
    mockUpstreamHtml(
      '<!DOCTYPE html><html lang="zh-hans-cn"><head><title>Story</title></head><body><p>你好世界</p></body></html>',
    );

    const response = await callProxy();

    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).toMatch(/^<!doctype html><html lang="zh-Hans-CN"><head>/);
    expect(text).toContain('<base href="https://example.com/article">');
    expect(text).toContain('</head><body>');
    expect(text).toContain('<p>你好世界</p>');
  });

  it('extracts xml:lang when lang is absent or empty, while preferring valid lang', async () => {
    mockUpstreamHtml(
      '<?xml version="1.0" encoding="utf-8"?>\n<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Strict//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-strict.dtd">\n<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="fr-ca"><body><p>Bonjour</p></body></html>',
    );
    const xhtmlResponse = await callProxy();
    expect(await xhtmlResponse.text()).toContain(
      '<!doctype html><html lang="fr-CA">',
    );

    mockUpstreamHtml(
      '<html lang="" xml:lang="de-DE"><body><p>Hallo</p></body></html>',
    );
    const emptyLangResponse = await callProxy();
    expect(await emptyLangResponse.text()).toContain(
      '<!doctype html><html lang="de-DE">',
    );

    mockUpstreamHtml(
      '<html xml:lang="fr" lang="es-419"><body><p>Hola</p></body></html>',
    );
    const bothAttrsResponse = await callProxy();
    expect(await bothAttrsResponse.text()).toContain(
      '<!doctype html><html lang="es-419">',
    );
  });

  it('skips leading BOM, HTML comments, XML instructions, DOCTYPEs, and > inside quoted attributes', async () => {
    mockUpstreamHtml(
      '\uFEFF<!-- <html lang="ru"> -->\n<?xml version="1.0"?>\n<!DOCTYPE html [ <!ENTITY test "a > b"> ]>\n<!-- second comment -->\n<HTML ⚡ data-guard="1 > 2" title=\'lang="ru"\' lang="ja-jp"><body><p>記事</p></body></HTML>',
    );

    const response = await callProxy();
    const text = await response.text();

    expect(text).toContain('<!doctype html><html lang="ja-JP">');
    expect(text).toContain('<p>記事</p>');
  });

  it('preserves first-wins duplicate attributes, quoted >, and strips incomplete DOCTYPE subsets through GET /api/proxy', async () => {
    mockUpstreamHtml(
      '<!DOCTYPE html [ <!ENTITY cmp "a > b"> <!ENTITY cmt "<!--"> ]>' +
        '<html data-cmp="2 > 1\n3 < 4=" data-x=1"2 3" lang="fr-CA" lang="de-DE">' +
        '<body><p><a data-cmp="3 > 2\n4 < 5=" href="https://example.com/first" href="https://example.com/second">Read</a></p></body></html>',
    );
    const dupResponse = await callProxy();
    const dupText = await dupResponse.text();
    expect(dupText).toContain('<!doctype html><html lang="fr-CA">');
    expect(dupText).toContain('href="https://example.com/first"');
    expect(dupText).not.toContain('https://example.com/second');

    // Unclosed internal DOCTYPE subset must not leak inner <html lang="ru"> or spoofed markup
    mockUpstreamHtml(
      '<!DOCTYPE html [ <!ENTITY test "a > b"> <html lang="ru"><body><p>Spoofed</p></body></html>',
      { headers: { 'content-language': 'de-DE' } },
    );
    const unclosedWithHeader = await (await callProxy()).text();
    expect(unclosedWithHeader).toContain('<!doctype html><html lang="de-DE">');
    expect(unclosedWithHeader).not.toContain('Spoofed');

    mockUpstreamHtml(
      '<!DOCTYPE html [ <!ENTITY test "a > b"> <html lang="ru"><body><p>Spoofed</p></body></html>',
    );
    const unclosedFallback = await (await callProxy()).text();
    expect(unclosedFallback).toContain('<!doctype html><html lang="en">');
    expect(unclosedFallback).not.toContain('Spoofed');
  });

  it('ignores <html lang> tokens inside <pre>, <script>, or non-root body fragments', async () => {
    mockUpstreamHtml(
      '<div><pre>&lt;html lang="ru"&gt;</pre><script>const tpl = "<html lang=\\"de\\">";</script><html lang="ja"></div>',
    );

    const response = await callProxy();
    const text = await response.text();

    expect(text).toContain('<!doctype html><html lang="en">');
  });

  it('falls back to Content-Language (including multi-value headers) and preserves inline lang switches', async () => {
    mockUpstreamHtml(
      '<!doctype html><html><body><p>Bonjour <span lang="en">friend</span></p></body></html>',
      { headers: { 'content-language': 'fr-CA, en' } },
    );

    const response = await callProxy();
    const text = await response.text();

    expect(text).toContain('<!doctype html><html lang="fr-CA">');
    expect(text).toContain('<span lang="en">friend</span>');

    mockUpstreamHtml(
      '<html lang="en&#45;gb"><body><p>Decoded entity</p></body></html>',
    );
    expect(await (await callProxy()).text()).toContain(
      '<!doctype html><html lang="en-GB">',
    );

    mockUpstreamHtml('<html lang="not_a_tag"><body><p>Olá</p></body></html>', {
      headers: { 'content-language': 'pt-br' },
    });
    expect(await (await callProxy()).text()).toContain(
      '<!doctype html><html lang="pt-BR">',
    );
  });

  it.each([
    [
      'missing lang and Content-Language',
      '<html><body><p>Hello</p></body></html>',
      undefined,
    ],
    [
      'empty lang attribute',
      '<html lang="   "><body><p>Hello</p></body></html>',
      undefined,
    ],
    [
      'attribute injection payload',
      '<html lang=\'en" onload="alert(1)\'><body><p>Hello</p></body></html>',
      undefined,
    ],
    [
      'entity-encoded quote injection payload',
      '<html lang="en&quot; onload=&quot;alert(1)"><body><p>Hello</p></body></html>',
      undefined,
    ],
    [
      'angle-bracket payload',
      '<html lang="en><script>alert(1)</script>"><body><p>Hello</p></body></html>',
      undefined,
    ],
    [
      'POSIX underscore locale',
      '<html lang="en_US"><body><p>Hello</p></body></html>',
      undefined,
    ],
    [
      'arbitrary non-BCP47 word',
      '<html lang="invalid"><body><p>Hello</p></body></html>',
      undefined,
    ],
    [
      'undetermined ISO 639-2 code',
      '<html lang="und"><body><p>Hello</p></body></html>',
      undefined,
    ],
    [
      'Content-Language with quality weight',
      '<html><body><p>Hello</p></body></html>',
      'fr-CA;q=0.9',
    ],
    [
      'Content-Language wildcard',
      '<html><body><p>Hello</p></body></html>',
      '*',
    ],
  ])(
    'falls back cleanly to "en" on %s',
    async (_label, markup, contentLanguage) => {
      mockUpstreamHtml(markup, {
        headers: contentLanguage ? { 'content-language': contentLanguage } : {},
      });

      const response = await callProxy();
      const text = await response.text();

      expect(text).toMatch(/^<!doctype html><html lang="en"><head>/);
    },
  );

  it('declares <!doctype html><html lang="en"> and wraps non-OK upstream denial responses in the mobile dark shell and strict CSP', async () => {
    mockUpstreamHtml('Forbidden', { status: 403 });

    const response = await callProxy('https://publisher.example/blocked');
    const csp = response.headers.get('Content-Security-Policy') || '';
    const text = await response.text();

    expect(response.status).toBe(200);
    expect(csp).toContain("script-src 'none'");
    expect(csp).toContain("style-src 'unsafe-inline'");
    expect(text).toMatch(/^<!doctype html><html lang="en"><head>/);
    expect(text).toContain(
      '<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">',
    );
    expect(text).toContain('<meta name="color-scheme" content="dark">');
    expect(text).toContain('color-scheme: dark');
    expect(text).toContain('padding: 1rem');
    expect(text).toContain(
      '<body><h2>Proxy Access Denied (403)</h2><p>This website is actively blocking automated access.</p><p>Try Reader mode or open the source directly.</p></body></html>',
    );
    expect(recordAppError).toHaveBeenCalledOnce();
  });

  it('preserves authentication and SafeFetchError status handling', async () => {
    await expect(
      callProxy('https://example.com/article', null),
    ).rejects.toMatchObject({ status: 401 });

    await expect(callProxy(null, 'sess-1')).rejects.toMatchObject({
      status: 400,
    });

    const actualNetwork = await vi.importActual<
      typeof import('#lib/server/network.ts')
    >('#lib/server/network.ts');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    vi.mocked(fetchSafe).mockImplementationOnce(actualNetwork.fetchSafe);
    await expect(
      callProxy('http://127.0.0.1:8080/internal', 'sess-1'),
    ).rejects.toMatchObject({ status: 400 });
    expect(fetchMock).not.toHaveBeenCalled();

    vi.mocked(fetchSafe).mockRejectedValueOnce(
      new SafeFetchError(
        'Remote response has an unsupported content type',
        'unsupported_content_type',
      ),
    );
    await expect(
      callProxy('https://example.com/file.pdf', 'sess-1'),
    ).rejects.toMatchObject({ status: 415 });

    vi.mocked(fetchSafe).mockRejectedValueOnce(
      new SafeFetchError('Unable to resolve remote host', 'dns_failure'),
    );
    await expect(
      callProxy('https://missing.example/story', 'sess-1'),
    ).rejects.toMatchObject({ status: 502 });
  });
});
