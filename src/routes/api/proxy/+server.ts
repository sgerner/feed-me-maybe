import { error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getConfiguredProxyBaseUrl } from '#lib/server/proxy.ts';
import { recordAppError } from '#lib/server/logging.ts';
import {
  escapeHtmlAttribute,
  findTagEnd,
  parseOpeningTagAttributes,
  sanitizeHtml,
  skipHtmlProlog,
} from '#lib/utils/format.ts';
import {
  MAX_HTML_RESPONSE_BYTES,
  SafeFetchError,
  fetchSafe,
  readResponseText,
} from '#lib/server/network.ts';
import { normalizeBcp47Tag } from '#lib/utils/language.ts';

function safeOrigin(value: string): string {
  try {
    return new URL(value).origin;
  } catch {
    return 'invalid';
  }
}

const PROXY_SHELL_STYLES = [
  ':root, html { color-scheme: dark; background-color: #09090b; color: #e4e4e7; }',
  '*, *::before, *::after { box-sizing: border-box; }',
  "body { margin: 0 auto; max-width: 48rem; padding: 1rem 1rem calc(1.5rem + env(safe-area-inset-bottom)); background-color: #09090b; color: #e4e4e7; font-family: system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; font-size: 1rem; line-height: 1.65; overflow-wrap: break-word; word-break: break-word; }",
  '@media (min-width: 768px) { body { padding: 2rem; } }',
  'h1, h2, h3, h4, h5, h6 { color: #fafafa; line-height: 1.3; }',
  'a { color: #7dd3fc; }',
  'a:visited { color: #c4b5fd; }',
  'img, picture, video, canvas, svg { display: block; max-width: 100%; height: auto; }',
  'figure { margin-inline: 0; max-width: 100%; }',
  'pre, table { display: block; max-width: 100%; overflow-x: auto; -webkit-overflow-scrolling: touch; }',
  'code, pre { font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; font-size: 0.9em; }',
  'blockquote { margin-inline: 0; padding-left: 1rem; border-left: 3px solid #3f3f46; color: #d4d4d8; }',
  'hr { border: 0; border-top: 1px solid #27272a; margin: 1.5rem 0; }',
].join(' ');

function buildProxyHtmlDocument(
  bodyHtml: string,
  options: { baseUrl?: string; lang?: string } = {},
): string {
  const langAttr = escapeHtmlAttribute(options.lang ?? 'en');
  const baseTag = options.baseUrl
    ? `<base href="${escapeHtmlAttribute(options.baseUrl)}">`
    : '';
  return [
    '<!doctype html>',
    `<html lang="${langAttr}">`,
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">',
    '<meta name="color-scheme" content="dark">',
    '<meta name="theme-color" content="#0f172a">',
    '<meta name="apple-mobile-web-app-capable" content="yes">',
    '<meta name="mobile-web-app-capable" content="yes">',
    '<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">',
    baseTag,
    `<style>${PROXY_SHELL_STYLES}</style>`,
    '</head>',
    `<body>${bodyHtml}</body>`,
    '</html>',
  ].join('');
}

function extractRootHtmlLang(rawHtml: string): string | null {
  const tagStart = skipHtmlProlog(rawHtml);
  if (
    tagStart === -1 ||
    !/^<html(?=[\s/>])/i.test(rawHtml.slice(tagStart, tagStart + 6))
  ) {
    return null;
  }

  const tagEnd = findTagEnd(rawHtml, tagStart + 5);
  if (tagEnd === -1) return null;

  const attrs = parseOpeningTagAttributes(rawHtml.slice(tagStart + 5, tagEnd));
  return normalizeBcp47Tag(attrs.lang) ?? normalizeBcp47Tag(attrs['xml:lang']);
}

function extractContentLanguage(headerValue: string | null): string | null {
  if (!headerValue) return null;
  const firstToken = headerValue.split(',', 1)[0];
  return normalizeBcp47Tag(firstToken);
}

function resolveProxyDocumentLanguage(
  rawHtml: string,
  contentLanguage: string | null,
): string {
  return (
    extractRootHtmlLang(rawHtml) ??
    extractContentLanguage(contentLanguage) ??
    'en'
  );
}

export const GET: RequestHandler = async ({ url, locals }) => {
  if (!locals.sessionId) {
    throw error(401, 'Unauthorized');
  }

  const targetUrl = url.searchParams.get('url');
  if (!targetUrl) {
    throw error(400, 'Missing url parameter');
  }

  const proxyBaseUrl = getConfiguredProxyBaseUrl();
  try {
    const { response, finalUrl } = await fetchSafe(
      targetUrl,
      {
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
          Accept: 'text/html,application/xhtml+xml',
          'Accept-Language': 'en-US,en;q=0.9',
          'Cache-Control': 'no-cache',
          Pragma: 'no-cache',
        },
        signal: AbortSignal.timeout(20000),
      },
      {
        proxyBaseUrl,
        maxBytes: MAX_HTML_RESPONSE_BYTES,
        allowedContentTypes: ['text/html', 'application/xhtml+xml'],
      },
    );

    if (!response.ok) {
      await response.body?.cancel();
      recordAppError({
        source: 'api.proxy',
        error: new Error(`Proxy access denied (${response.status})`),
        details: {
          targetOrigin: safeOrigin(targetUrl),
          proxyOrigin: proxyBaseUrl ? safeOrigin(proxyBaseUrl) : null,
        },
        path: '/api/proxy',
        method: 'GET',
      });
      return new Response(
        buildProxyHtmlDocument(
          `<h2>Proxy Access Denied (${response.status})</h2><p>This website is actively blocking automated access.</p><p>Try Reader mode or open the source directly.</p>`,
        ),
        {
          status: 200,
          headers: {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'private, no-store',
            'Content-Security-Policy':
              "default-src 'none'; style-src 'unsafe-inline'; script-src 'none'; object-src 'none'; form-action 'none'",
            'X-Content-Type-Options': 'nosniff',
          },
        },
      );
    }

    const rawHtml = await readResponseText(response, MAX_HTML_RESPONSE_BYTES);
    const docLang = resolveProxyDocumentLanguage(
      rawHtml,
      response.headers.get('content-language'),
    );
    const html = sanitizeHtml(rawHtml);
    const safeDocument = buildProxyHtmlDocument(html, {
      baseUrl: finalUrl,
      lang: docLang,
    });

    return new Response(safeDocument, {
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'private, no-store',
        'Content-Security-Policy':
          "default-src 'none'; img-src http: https:; style-src 'unsafe-inline'; font-src https:; script-src 'none'; object-src 'none'; frame-src 'none'; form-action 'none'; base-uri http: https:",
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        Vary: 'Cookie',
      },
    });
  } catch (err) {
    if (err instanceof SafeFetchError) {
      const status =
        err.code === 'invalid_url' || err.code === 'private_network'
          ? 400
          : err.code === 'unsupported_content_type' ||
              err.code === 'response_too_large'
            ? 415
            : 502;
      throw error(status, err.message);
    }

    recordAppError({
      source: 'api.proxy',
      error: err,
      details: {
        targetOrigin: safeOrigin(targetUrl),
        proxyOrigin: proxyBaseUrl ? safeOrigin(proxyBaseUrl) : null,
      },
      path: '/api/proxy',
      method: 'GET',
    });
    throw error(500, 'Failed to proxy request');
  }
};
