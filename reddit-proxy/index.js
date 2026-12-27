const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const MAX_RESPONSE_BYTES = 10 * 1024 * 1024;
const ALLOWED_CONTENT_TYPES = [
  'application/atom+xml',
  'application/feed+json',
  'application/json',
  'application/ld+json',
  'application/rss+xml',
  'application/rdf+xml',
  'application/octet-stream',
  'application/xml',
  'application/xhtml+xml',
  'image/avif',
  'image/gif',
  'image/jpeg',
  'image/png',
  'image/vnd.microsoft.icon',
  'image/webp',
  'image/x-icon',
  'text/atom',
  'text/html',
  'text/mf2+html',
  'text/plain',
  'text/rss',
  'text/xml',
];

const STRIP_HEADERS = new Set([
  'cf-connecting-ip',
  'cf-ipcountry',
  'cf-ray',
  'cf-visitor',
  'cf-worker',
  'connection',
  'content-encoding',
  'content-length',
  'cookie',
  'host',
  'origin',
  'authorization',
  'proxy-authorization',
  'referer',
  'set-cookie',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-real-ip',
  'x-api-key',
]);

/** @param {string} requestUrl */
function buildTargetUrl(requestUrl) {
  const incoming = new URL(requestUrl);
  const explicitTarget = incoming.searchParams.get('url');

  if (explicitTarget) {
    const explicitUrl = new URL(explicitTarget);
    if (!['http:', 'https:'].includes(explicitUrl.protocol)) {
      throw new Error('Unsupported target protocol');
    }
    return explicitUrl.href;
  }

  if (incoming.pathname === '/' && !incoming.search) {
    throw new Error('Missing url parameter');
  }

  // Legacy compatibility: treat path-based requests as Reddit paths.
  return new URL(`https://www.reddit.com${incoming.pathname}${incoming.search}`)
    .href;
}

/** @param {string} address */
function isPrivateIpv4(address) {
  const parts = address.split('.').map(Number);
  if (
    parts.length !== 4 ||
    parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)
  )
    return true;
  const [a, b, c] = parts;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113) ||
    a >= 224
  );
}

/** @param {string} address */
function parseIpv6Hextets(address) {
  let value = address.toLowerCase();
  if (value.includes('.')) {
    const lastColon = value.lastIndexOf(':');
    if (lastColon < 0) return null;
    const octets = value
      .slice(lastColon + 1)
      .split('.')
      .map((part) => (/^\d{1,3}$/.test(part) ? Number(part) : NaN));
    if (
      octets.length !== 4 ||
      octets.some((part) => !Number.isInteger(part) || part < 0 || part > 255)
    )
      return null;
    value = `${value.slice(0, lastColon)}:${((octets[0] << 8) | octets[1]).toString(16)}:${((octets[2] << 8) | octets[3]).toString(16)}`;
  }

  const halves = value.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  if ([...left, ...right].some((part) => !/^[0-9a-f]{1,4}$/.test(part)))
    return null;

  const missing = halves.length === 2 ? 8 - left.length - right.length : 0;
  if (
    missing < 0 ||
    (halves.length === 1 && left.length !== 8) ||
    (halves.length === 2 && missing < 1)
  )
    return null;
  return [
    ...left.map((part) => Number.parseInt(part, 16)),
    ...Array.from({ length: missing }, () => 0),
    ...right.map((part) => Number.parseInt(part, 16)),
  ];
}

/** @param {number[]} hextets */
function ipv4FromMappedIpv6(hextets) {
  if (!hextets.slice(0, 5).every((part) => part === 0) || hextets[5] !== 0xffff)
    return null;

  return `${hextets[6] >> 8}.${hextets[6] & 255}.${hextets[7] >> 8}.${hextets[7] & 255}`;
}

/** @param {number[]} hextets */
function isPrivateIpv6(hextets) {
  return (
    hextets.slice(0, 6).every((part) => part === 0) ||
    (hextets[0] & 0xfe00) === 0xfc00 ||
    (hextets[0] & 0xffc0) === 0xfe80 ||
    (hextets[0] & 0xff00) === 0xff00 ||
    (hextets[0] === 0x2001 && hextets[1] === 0x0db8)
  );
}

export const isSafeTargetUrl =
  /** @satisfies {typeof import('./index.d.ts').isSafeTargetUrl} */ (
    /** @param {string} value */
    function isSafeTargetUrl(value) {
      let parsed;
      try {
        parsed = new URL(value);
      } catch {
        return false;
      }
      if (
        !['http:', 'https:'].includes(parsed.protocol) ||
        parsed.username ||
        parsed.password
      )
        return false;
      const hostname = parsed.hostname
        .replace(/^\[|\]$/g, '')
        .toLowerCase()
        .replace(/\.$/, '');
      if (
        !hostname ||
        hostname === 'localhost' ||
        /\.(localhost|local|internal|test)$/.test(hostname)
      )
        return false;
      if (/^\d+(?:\.\d+){3}$/.test(hostname) && isPrivateIpv4(hostname))
        return false;
      if (hostname.includes(':')) {
        const hextets = parseIpv6Hextets(hostname);
        if (!hextets) return false;
        const mappedIpv4 = ipv4FromMappedIpv6(hextets);
        if (mappedIpv4 !== null) return !isPrivateIpv4(mappedIpv4);
        return !isPrivateIpv6(hextets);
      }
      return true;
    }
  );

/** @param {Response} response */
function contentTypeIsAllowed(response) {
  const contentType = (response.headers.get('content-type') || '')
    .split(';', 1)[0]
    .trim()
    .toLowerCase();
  return !contentType || ALLOWED_CONTENT_TYPES.includes(contentType);
}

class ProxyError extends Error {
  /**
   * @param {string} message
   * @param {number} status
   * @param {string} code
   * @param {ErrorOptions} [options]
   */
  constructor(message, status, code, options) {
    super(message, options);
    this.name = 'ProxyError';
    this.status = status;
    this.code = code;
  }
}

/** @param {string} targetUrl @param {Request} request */
async function fetchTarget(targetUrl, request) {
  if (!isSafeTargetUrl(targetUrl)) {
    throw new ProxyError('Unsafe target URL', 403, 'private_network');
  }

  const response = await fetch(targetUrl, {
    method: request.method,
    headers: buildForwardHeaders(request),
    redirect: 'manual',
    signal: AbortSignal.timeout(15000),
  });

  if ([301, 302, 303, 307, 308].includes(response.status)) {
    await response.body?.cancel();
    const location = response.headers.get('location')?.trim();
    if (!location) {
      throw new ProxyError(
        'Redirect did not include a location',
        403,
        'unsafe_redirect',
      );
    }
    let nextUrl;
    try {
      nextUrl = new URL(location, targetUrl).href;
    } catch (err) {
      throw new ProxyError('Unsafe redirect target', 403, 'unsafe_redirect', {
        cause: err,
      });
    }
    if (!isSafeTargetUrl(nextUrl)) {
      throw new ProxyError('Unsafe redirect target', 403, 'unsafe_redirect');
    }
    return { response, redirectLocation: nextUrl };
  }

  const contentLength = Number(response.headers.get('content-length'));
  if (Number.isFinite(contentLength) && contentLength > MAX_RESPONSE_BYTES) {
    await response.body?.cancel();
    throw new ProxyError('Response too large', 413, 'response_too_large');
  }
  if (!contentTypeIsAllowed(response)) {
    await response.body?.cancel();
    throw new ProxyError(
      'Unsupported content type',
      415,
      'unsupported_content_type',
    );
  }
  return { response, redirectLocation: null };
}

/** @param {ReadableStream<Uint8Array> | null} body */
function limitResponseBody(body) {
  if (!body) return body;
  let total = 0;
  return body.pipeThrough(
    new TransformStream({
      transform(chunk, controller) {
        total += chunk.byteLength;
        if (total > MAX_RESPONSE_BYTES) {
          controller.error(new Error('Response too large'));
          return;
        }
        controller.enqueue(chunk);
      },
    }),
  );
}

/** @param {Request} request */
function buildForwardHeaders(request) {
  const headers = new Headers();

  for (const [key, value] of request.headers.entries()) {
    if (STRIP_HEADERS.has(key.toLowerCase())) continue;
    headers.set(key, value);
  }

  // Use the incoming User-Agent if provided, otherwise fallback to BROWSER_UA
  if (!headers.has('User-Agent')) {
    headers.set('User-Agent', BROWSER_UA);
  }

  if (!headers.has('Accept-Language')) {
    headers.set('Accept-Language', 'en-US,en;q=0.9');
  }

  return headers;
}

const SAFE_RESPONSE_HEADERS = [
  'cache-control',
  'cf-mitigated',
  'content-length',
  'content-type',
  'etag',
  'expires',
  'last-modified',
  'link',
  'retry-after',
  'x-ratelimit-remaining',
  'x-ratelimit-reset',
  'x-ratelimit-used',
];

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "sandbox; default-src 'none'",
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'cross-origin',
};

function buildCorsHeaders() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET,HEAD,POST,PUT,PATCH,DELETE,OPTIONS',
    'Access-Control-Allow-Headers':
      'Accept,Accept-Language,Authorization,Content-Type,If-Modified-Since,If-None-Match,Range,X-Requested-With',
    Vary: 'Origin',
    ...SECURITY_HEADERS,
  };
}

/** @param {Headers} upstreamHeaders */
function buildResponseHeaders(upstreamHeaders) {
  const headers = new Headers();
  for (const name of SAFE_RESPONSE_HEADERS) {
    const value = upstreamHeaders.get(name);
    if (value !== null) {
      headers.set(name, value);
    }
  }
  for (const [key, value] of Object.entries(buildCorsHeaders())) {
    headers.set(key, value);
  }
  return headers;
}

const worker = /** @satisfies {typeof import('./index.d.ts').default} */ ({
  async fetch(/** @type {Request} */ request) {
    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: buildCorsHeaders(),
      });
    }

    if (!['GET', 'HEAD'].includes(request.method)) {
      return new Response('Method Not Allowed', {
        status: 405,
        headers: { ...buildCorsHeaders(), Allow: 'GET, HEAD, OPTIONS' },
      });
    }

    let targetUrl;
    try {
      targetUrl = buildTargetUrl(request.url);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return new Response(`Proxy Error: ${message}`, {
        status: 400,
        headers: buildCorsHeaders(),
      });
    }

    try {
      const { response, redirectLocation } = await fetchTarget(
        targetUrl,
        request,
      );
      const responseHeaders = buildResponseHeaders(response.headers);

      if (redirectLocation) {
        responseHeaders.delete('content-length');
        responseHeaders.set('location', redirectLocation);
        return new Response(null, {
          status: response.status,
          statusText: response.statusText,
          headers: responseHeaders,
        });
      }

      return new Response(limitResponseBody(response.body), {
        status: response.status,
        statusText: response.statusText,
        headers: responseHeaders,
      });
    } catch (err) {
      if (err instanceof ProxyError) {
        return new Response(`Proxy Error: ${err.message}`, {
          status: err.status,
          headers: {
            ...buildCorsHeaders(),
            'X-Proxy-Error-Code': err.code,
          },
        });
      }
      const isTimeout =
        (err instanceof DOMException || err instanceof Error) &&
        (err.name === 'TimeoutError' || err.name === 'AbortError');
      const message = err instanceof Error ? err.message : String(err);
      return new Response(`Proxy Error: ${message}`, {
        status: isTimeout ? 504 : 502,
        headers: buildCorsHeaders(),
      });
    }
  },
});

void (
  /** @satisfies {typeof import('./index.d.ts')} */ ({
    default: worker,
    isSafeTargetUrl,
  })
);

export default worker;
