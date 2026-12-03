import { error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getConfiguredProxyBaseUrl } from '#lib/server/proxy.ts';
import { recordAppError } from '#lib/server/logging.ts';
import { decodeHtmlEntities, sanitizeHtml } from '#lib/utils/format.ts';
import {
  MAX_HTML_RESPONSE_BYTES,
  SafeFetchError,
  fetchSafe,
  readResponseText,
} from '#lib/server/network.ts';

const BCP47_TAG_RE = /^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{1,8})*$/;
const NON_SPECIFIC_LANGUAGE_SUBTAGS = new Set(['und', 'mul', 'mis', 'zxx']);
const PRIVATE_USE_PRIMARY_RE = /^q[a-t][a-z]$/i;
const MAX_LANGUAGE_TAG_LENGTH = 64;

function safeOrigin(value: string): string {
  try {
    return new URL(value).origin;
  } catch {
    return 'invalid';
  }
}

function escapeHtmlAttribute(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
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

function normalizeBcp47Tag(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.length > MAX_LANGUAGE_TAG_LENGTH ||
    !BCP47_TAG_RE.test(trimmed)
  ) {
    return null;
  }

  try {
    const [canonical] = Intl.getCanonicalLocales(trimmed);
    if (
      !canonical ||
      canonical.length > MAX_LANGUAGE_TAG_LENGTH ||
      !BCP47_TAG_RE.test(canonical)
    ) {
      return null;
    }

    const primary = canonical.split('-', 1)[0].toLowerCase();
    if (
      NON_SPECIFIC_LANGUAGE_SUBTAGS.has(primary) ||
      PRIVATE_USE_PRIMARY_RE.test(primary)
    ) {
      return null;
    }

    return canonical;
  } catch {
    return null;
  }
}

function findTagEnd(html: string, startIndex: number): number {
  let quote: '"' | "'" | null = null;
  for (let i = startIndex; i < html.length; i++) {
    const ch = html[i];
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '>') {
      return i;
    }
  }
  return -1;
}

function findDoctypeEnd(html: string, startIndex: number): number {
  let quote: '"' | "'" | null = null;
  let bracketDepth = 0;
  for (let i = startIndex; i < html.length; i++) {
    const ch = html[i];
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '[') {
      bracketDepth++;
    } else if (ch === ']' && bracketDepth > 0) {
      bracketDepth--;
    } else if (ch === '>' && bracketDepth === 0) {
      return i;
    }
  }
  return -1;
}

function parseOpeningTagAttributes(attrSource: string): Record<string, string> {
  const cleaned = attrSource.replace(/\/\s*$/, '');
  const attrs: Record<string, string> = {};
  let i = 0;

  while (i < cleaned.length) {
    while (i < cleaned.length && /\s/.test(cleaned[i])) {
      i++;
    }
    if (i >= cleaned.length) break;

    const firstChar = cleaned[i];
    if (firstChar === '"' || firstChar === "'") {
      const closeQuote = cleaned.indexOf(firstChar, i + 1);
      i = closeQuote === -1 ? cleaned.length : closeQuote + 1;
      continue;
    }
    if (firstChar === '=' || firstChar === '/' || firstChar === '>') {
      i++;
      continue;
    }

    const nameStart = i;
    while (i < cleaned.length && !/[\s=/>"']/.test(cleaned[i])) {
      i++;
    }
    const name = cleaned.slice(nameStart, i).toLowerCase();

    while (i < cleaned.length && /\s/.test(cleaned[i])) {
      i++;
    }

    let rawValue = '';
    if (i < cleaned.length && cleaned[i] === '=') {
      i++;
      while (i < cleaned.length && /\s/.test(cleaned[i])) {
        i++;
      }
      if (i < cleaned.length && (cleaned[i] === '"' || cleaned[i] === "'")) {
        const quote = cleaned[i];
        i++;
        const valueStart = i;
        const closeQuote = cleaned.indexOf(quote, i);
        if (closeQuote === -1) {
          rawValue = cleaned.slice(valueStart);
          i = cleaned.length;
        } else {
          rawValue = cleaned.slice(valueStart, closeQuote);
          i = closeQuote + 1;
        }
      } else {
        const valueStart = i;
        while (i < cleaned.length && !/\s/.test(cleaned[i])) {
          i++;
        }
        rawValue = cleaned.slice(valueStart, i);
      }
    }

    if (name && !(name in attrs)) {
      attrs[name] = decodeHtmlEntities(rawValue);
    }
  }

  return attrs;
}

function extractRootHtmlLang(rawHtml: string): string | null {
  let i = rawHtml.charCodeAt(0) === 0xfeff ? 1 : 0;

  while (i < rawHtml.length) {
    while (i < rawHtml.length && /\s/.test(rawHtml[i])) {
      i++;
    }
    if (i >= rawHtml.length) return null;

    if (rawHtml.startsWith('<!--', i)) {
      const commentEnd = rawHtml.indexOf('-->', i + 4);
      if (commentEnd === -1) return null;
      i = commentEnd + 3;
      continue;
    }

    if (rawHtml.startsWith('<?', i)) {
      const piEnd = rawHtml.indexOf('?>', i + 2);
      if (piEnd === -1) return null;
      i = piEnd + 2;
      continue;
    }

    if (/^<!doctype(?=[\s>])/i.test(rawHtml.slice(i, i + 10))) {
      const doctypeEnd = findDoctypeEnd(rawHtml, i + 9);
      if (doctypeEnd === -1) return null;
      i = doctypeEnd + 1;
      continue;
    }

    break;
  }

  if (!/^<html(?=[\s/>])/i.test(rawHtml.slice(i, i + 6))) {
    return null;
  }

  const tagEnd = findTagEnd(rawHtml, i + 5);
  if (tagEnd === -1) return null;

  const attrs = parseOpeningTagAttributes(rawHtml.slice(i + 5, tagEnd));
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
