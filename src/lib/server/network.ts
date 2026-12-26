import dns from 'node:dns/promises';
import net from 'node:net';
import {
  Agent,
  fetch as undiciFetch,
  Response as UndiciResponse,
  type RequestInit as UndiciRequestInit,
} from 'undici';
import { buildProxyRequestUrl } from '#lib/proxy.ts';

export const MAX_FEED_RESPONSE_BYTES = 5 * 1024 * 1024;
export const MAX_HTML_RESPONSE_BYTES = 10 * 1024 * 1024;
export const MAX_JSON_RESPONSE_BYTES = 8 * 1024 * 1024;
export const DEFAULT_MAX_REDIRECTS = 4;
export const BROWSER_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

const HTTP_REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const PERMANENT_REDIRECT_STATUSES = new Set([301, 308]);
const BLOCKED_HOST_SUFFIXES = ['.localhost', '.local', '.internal', '.test'];

type SafeFetchErrorCode =
  | 'invalid_url'
  | 'private_network'
  | 'dns_failure'
  | 'too_many_redirects'
  | 'unsafe_redirect'
  | 'response_too_large'
  | 'unsupported_content_type';

const PROXY_ERROR_MESSAGES = {
  private_network: 'Private network URLs are not allowed',
  unsafe_redirect: 'Unsafe redirect target',
  response_too_large: 'Remote response is too large',
  unsupported_content_type: 'Remote response has an unsupported content type',
  too_many_redirects: 'Too many redirects',
} as const satisfies Partial<Record<SafeFetchErrorCode, string>>;

type ProxySafeFetchErrorCode = keyof typeof PROXY_ERROR_MESSAGES;

function parseProxyErrorCode(
  value: string | null,
): ProxySafeFetchErrorCode | null {
  if (!value) return null;
  const normalized = value.trim().toLowerCase();
  return Object.hasOwn(PROXY_ERROR_MESSAGES, normalized)
    ? (normalized as ProxySafeFetchErrorCode)
    : null;
}

export class SafeFetchError extends Error {
  readonly code: SafeFetchErrorCode;
  readonly finalUrl?: string;
  readonly permanentRedirect?: boolean;
  readonly permanentRedirectUrl?: string;

  constructor(
    message: string,
    code: SafeFetchErrorCode,
    details?: {
      finalUrl?: string;
      permanentRedirect?: boolean;
      permanentRedirectUrl?: string;
    },
  ) {
    super(message);
    this.code = code;
    this.name = 'SafeFetchError';
    if (details?.finalUrl !== undefined) {
      this.finalUrl = details.finalUrl;
    }
    if (details?.permanentRedirect !== undefined) {
      this.permanentRedirect = details.permanentRedirect;
    }
    if (details?.permanentRedirectUrl !== undefined) {
      this.permanentRedirectUrl = details.permanentRedirectUrl;
    }
  }
}

export function isPermanentSafeFetchError(err: unknown): err is SafeFetchError {
  return err instanceof SafeFetchError && err.code !== 'dns_failure';
}

const DUPLICATE_RETRY_AFTER_SPLIT =
  /(?<!\b(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)),/i;
const DATE_LIKE_RETRY_AFTER =
  /^(?:(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)[a-z]*,?\s|\d{1,2}\s+[A-Za-z]{3}\s+\d{2,4}\s+\d{2}:\d{2}|\d{4}-\d{2}-\d{2}(?:[T\s]|$))/i;

function parseSingleRetryAt(
  part: string,
  now: number,
  maxRetryAt: number | undefined,
): number | undefined {
  if (!part || part.startsWith('-') || part.startsWith('+')) return undefined;

  if (/^\d+(?:\.\d+)?$/.test(part)) {
    const numeric = Number(part);
    if (Number.isNaN(numeric) || numeric < 0) return undefined;
    if (maxRetryAt !== undefined) {
      return now + Math.min(Math.round(numeric * 1000), maxRetryAt - now);
    }
    const target = now + Math.round(numeric * 1000);
    return Number.isSafeInteger(target) ? target : undefined;
  }

  if (!DATE_LIKE_RETRY_AFTER.test(part)) return undefined;

  const parsed = Date.parse(part);
  if (!Number.isFinite(parsed) || parsed < now) return undefined;
  const rounded = Math.round(parsed);
  if (maxRetryAt !== undefined) {
    return Math.min(rounded, maxRetryAt);
  }
  return Number.isSafeInteger(rounded) ? rounded : undefined;
}

export function retryAtFromHeader(
  value: string | null | undefined,
  now = Date.now(),
  maxDelayMs?: number,
): number | undefined {
  if (
    !value ||
    !Number.isFinite(now) ||
    (maxDelayMs !== undefined && !Number.isFinite(maxDelayMs))
  ) {
    return undefined;
  }
  const trimmed = value.trim();
  if (!trimmed) return undefined;

  const maxRetryAt =
    maxDelayMs !== undefined
      ? now + Math.max(0, Math.round(maxDelayMs))
      : undefined;
  let latest: number | undefined;
  for (const rawPart of trimmed.split(DUPLICATE_RETRY_AFTER_SPLIT)) {
    const candidate = parseSingleRetryAt(rawPart.trim(), now, maxRetryAt);
    if (
      candidate !== undefined &&
      Number.isSafeInteger(candidate) &&
      candidate > 0
    ) {
      latest = latest === undefined ? candidate : Math.max(latest, candidate);
    }
  }
  return latest;
}

const PRIVATE_IP_BLOCKLIST = new net.BlockList();
// IPv4 non-public / reserved / test-net ranges
PRIVATE_IP_BLOCKLIST.addSubnet('0.0.0.0', 8, 'ipv4');
PRIVATE_IP_BLOCKLIST.addSubnet('10.0.0.0', 8, 'ipv4');
PRIVATE_IP_BLOCKLIST.addSubnet('100.64.0.0', 10, 'ipv4');
PRIVATE_IP_BLOCKLIST.addSubnet('127.0.0.0', 8, 'ipv4');
PRIVATE_IP_BLOCKLIST.addSubnet('169.254.0.0', 16, 'ipv4');
PRIVATE_IP_BLOCKLIST.addSubnet('172.16.0.0', 12, 'ipv4');
PRIVATE_IP_BLOCKLIST.addSubnet('192.0.0.0', 24, 'ipv4');
PRIVATE_IP_BLOCKLIST.addSubnet('192.0.2.0', 24, 'ipv4');
PRIVATE_IP_BLOCKLIST.addSubnet('192.168.0.0', 16, 'ipv4');
PRIVATE_IP_BLOCKLIST.addSubnet('198.18.0.0', 15, 'ipv4');
PRIVATE_IP_BLOCKLIST.addSubnet('198.51.100.0', 24, 'ipv4');
PRIVATE_IP_BLOCKLIST.addSubnet('203.0.113.0', 24, 'ipv4');
PRIVATE_IP_BLOCKLIST.addSubnet('224.0.0.0', 4, 'ipv4');
PRIVATE_IP_BLOCKLIST.addSubnet('240.0.0.0', 4, 'ipv4');
// IPv6 unspecified, loopback, IPv4-compatible, ULA, link-local, multicast, doc
PRIVATE_IP_BLOCKLIST.addSubnet('::', 96, 'ipv6');
PRIVATE_IP_BLOCKLIST.addSubnet('fc00::', 7, 'ipv6');
PRIVATE_IP_BLOCKLIST.addSubnet('fe80::', 10, 'ipv6');
PRIVATE_IP_BLOCKLIST.addSubnet('ff00::', 8, 'ipv6');
PRIVATE_IP_BLOCKLIST.addSubnet('2001:db8::', 32, 'ipv6');

const LOOPBACK_IP_ALLOWLIST = new net.BlockList();
LOOPBACK_IP_ALLOWLIST.addSubnet('127.0.0.0', 8, 'ipv4');
LOOPBACK_IP_ALLOWLIST.addAddress('::1', 'ipv6');

export function isPrivateIpAddress(address: string): boolean {
  const normalized = address.replace(/^\[|\]$/g, '').split('%')[0];
  const family = net.isIP(normalized);
  if (family === 0) return true;
  return PRIVATE_IP_BLOCKLIST.check(normalized, family === 4 ? 'ipv4' : 'ipv6');
}

export function isLoopbackIpAddress(address: string): boolean {
  const unbracketed = address.replace(/^\[|\]$/g, '');
  if (unbracketed.includes('%')) return false;
  const family = net.isIP(unbracketed);
  if (family === 0) return false;
  return LOOPBACK_IP_ALLOWLIST.check(
    unbracketed,
    family === 4 ? 'ipv4' : 'ipv6',
  );
}

function normalizeHostname(hostname: string): string {
  return hostname
    .replace(/^\[|\]$/g, '')
    .toLowerCase()
    .replace(/\.$/, '');
}

export function isLoopbackUrl(input: string | URL | null | undefined): boolean {
  if (!input) return false;
  let parsed: URL;
  try {
    parsed = input instanceof URL ? new URL(input.href) : new URL(input);
  } catch {
    return false;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return false;
  }
  if (parsed.username || parsed.password) {
    return false;
  }

  const hostname = normalizeHostname(parsed.hostname);
  return hostname === 'localhost' || isLoopbackIpAddress(hostname);
}

function validateNetworkUrl(
  input: string | URL,
  options: { allowLoopback?: boolean } = {},
): URL {
  let parsed: URL;
  try {
    parsed = input instanceof URL ? new URL(input.href) : new URL(input);
  } catch {
    throw new SafeFetchError('Invalid URL', 'invalid_url');
  }

  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new SafeFetchError(
      'Only http/https URLs are supported',
      'invalid_url',
    );
  }
  if (parsed.username || parsed.password) {
    throw new SafeFetchError(
      'URLs with embedded credentials are not supported',
      'invalid_url',
    );
  }

  const hostname = normalizeHostname(parsed.hostname);
  const allowLoopback = options.allowLoopback === true;
  if (
    !hostname ||
    (hostname === 'localhost' && !allowLoopback) ||
    (net.isIP(hostname) === 0 &&
      BLOCKED_HOST_SUFFIXES.some((suffix) => hostname.endsWith(suffix)))
  ) {
    throw new SafeFetchError(
      'Private network URLs are not allowed',
      'private_network',
    );
  }
  if (
    net.isIP(hostname) !== 0 &&
    isPrivateIpAddress(hostname) &&
    !(allowLoopback && isLoopbackIpAddress(hostname))
  ) {
    throw new SafeFetchError(
      'Private network URLs are not allowed',
      'private_network',
    );
  }

  return parsed;
}

export function validatePublicUrl(input: string | URL): URL {
  return validateNetworkUrl(input);
}

export async function assertPublicNetworkUrl(
  input: string | URL,
): Promise<URL> {
  return (await resolvePublicNetworkUrl(input)).url;
}

type ResolvedPublicNetworkUrl = {
  url: URL;
  addresses: Array<{ address: string; family: 4 | 6 }>;
};

async function resolvePublicNetworkUrl(
  input: string | URL,
  options: { allowLoopback?: boolean } = {},
): Promise<ResolvedPublicNetworkUrl> {
  const allowLoopback = options.allowLoopback === true;
  const parsed = validateNetworkUrl(input, { allowLoopback });
  const hostname = normalizeHostname(parsed.hostname);
  const ipFamily = net.isIP(hostname);
  if (ipFamily !== 0) {
    return {
      url: parsed,
      addresses: [{ address: hostname, family: ipFamily as 4 | 6 }],
    };
  }

  let addresses: Array<{ address: string }>;
  try {
    addresses = await dns.lookup(hostname, { all: true, order: 'verbatim' });
  } catch {
    throw new SafeFetchError('Unable to resolve remote host', 'dns_failure');
  }
  const allowLoopbackAddresses = allowLoopback && hostname === 'localhost';
  if (allowLoopbackAddresses) {
    if (
      addresses.length === 0 ||
      !addresses.every(({ address }) => isLoopbackIpAddress(address))
    ) {
      throw new SafeFetchError(
        'Remote host resolves to a non-loopback network',
        'private_network',
      );
    }
  } else if (
    addresses.length === 0 ||
    addresses.some(({ address }) => isPrivateIpAddress(address))
  ) {
    throw new SafeFetchError(
      'Remote host resolves to a private network',
      'private_network',
    );
  }
  return {
    url: parsed,
    addresses: addresses.map(({ address }) => ({
      address,
      family: net.isIP(address) as 4 | 6,
    })),
  };
}

export function createPinnedLookup(
  resolved: string | Array<{ address: string; family: 4 | 6 }>,
  family?: 4 | 6,
) {
  const addresses =
    typeof resolved === 'string'
      ? [{ address: resolved, family: family ?? (net.isIP(resolved) as 4 | 6) }]
      : resolved;
  const first = addresses[0];
  if (!first) throw new Error('At least one resolved address is required');

  return (
    _hostname: string,
    options: number | { all?: boolean },
    callback: (...args: any[]) => void,
  ) => {
    if (typeof options === 'object' && options.all) {
      callback(null, addresses);
    } else {
      callback(null, first.address, first.family);
    }
  };
}

async function closeAgent(agent: Agent): Promise<void> {
  try {
    await agent.close();
  } catch {
    await agent.destroy();
  }
}

type MockCandidate = ((...args: never[]) => unknown) & {
  _isMockFunction?: boolean;
  mock?: unknown;
};

function isMockedFunction(fn: unknown): boolean {
  if (typeof fn !== 'function') return false;
  const candidate = fn as MockCandidate;
  return (
    candidate._isMockFunction === true || typeof candidate.mock === 'object'
  );
}

let baselineGlobalFetch: typeof globalThis.fetch | undefined = isMockedFunction(
  globalThis.fetch,
)
  ? undefined
  : globalThis.fetch;

function isGlobalFetchMocked(): boolean {
  const current = globalThis.fetch;
  if (typeof current !== 'function') return false;
  if (isMockedFunction(current)) return true;
  if (baselineGlobalFetch === undefined) {
    baselineGlobalFetch = current;
    return false;
  }
  return current !== baselineGlobalFetch;
}

async function responseWithAgentCleanup(
  response: Response | UndiciResponse,
  agent: Agent,
): Promise<Response> {
  if (!response.body) {
    await closeAgent(agent);
    if (response instanceof Response || !(response instanceof UndiciResponse)) {
      return response as Response;
    }
    return new Response(null, {
      status: response.status,
      statusText: response.statusText,
      headers: Array.from(response.headers.entries()),
    });
  }

  const responseInit: ResponseInit = {
    status: response.status,
    statusText: response.statusText,
    headers: Array.from(response.headers.entries()),
  };

  const reader = (response.body as ReadableStream<Uint8Array>).getReader();
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await closeAgent(agent);
  };
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          controller.close();
          await close();
        } else {
          controller.enqueue(value);
        }
      } catch (error) {
        controller.error(error);
        await close();
      }
    },
    async cancel(reason) {
      try {
        await reader.cancel(reason);
      } finally {
        await close();
      }
    },
  });

  return new Response(body, responseInit);
}

export async function fetchPinned(
  url: URL,
  init: RequestInit,
  addresses: ResolvedPublicNetworkUrl['addresses'],
): Promise<Response> {
  if (addresses.length === 0) {
    throw new SafeFetchError('Unable to resolve remote host', 'dns_failure');
  }

  const agent = new Agent({
    connect: { lookup: createPinnedLookup(addresses) },
    connections: 1,
    pipelining: 0,
  });
  const requestInit = {
    ...init,
    redirect: 'manual',
    dispatcher: agent,
  };
  try {
    const response = isGlobalFetchMocked()
      ? await globalThis.fetch(url.href, requestInit as RequestInit)
      : await undiciFetch(url.href, requestInit as UndiciRequestInit);
    return await responseWithAgentCleanup(response, agent);
  } catch (error) {
    await closeAgent(agent);
    throw error;
  }
}

function mimeType(response: Response): string {
  return (response.headers.get('content-type') || '')
    .split(';', 1)[0]
    .trim()
    .toLowerCase();
}

export function hasAllowedContentType(
  response: Response,
  allowedContentTypes: readonly string[],
): boolean {
  const contentType = mimeType(response);
  return (
    !contentType ||
    allowedContentTypes.some((allowed) => contentType === allowed)
  );
}

export async function readResponseText(
  response: Response,
  maxBytes: number,
  decode = (bytes: Buffer) => bytes.toString('utf8'),
): Promise<string> {
  const declaredLength = Number(response.headers.get('content-length'));
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    throw new SafeFetchError(
      'Remote response is too large',
      'response_too_large',
    );
  }

  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new SafeFetchError(
        'Remote response is too large',
        'response_too_large',
      );
    }
    return text;
  }

  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel('response_too_large');
        throw new SafeFetchError(
          'Remote response is too large',
          'response_too_large',
        );
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return decode(Buffer.concat(chunks));
}

export type SafeFetchOptions = {
  proxyBaseUrl?: string;
  maxBytes?: number;
  maxRedirects?: number;
  allowedContentTypes?: readonly string[];
  allowLoopback?: boolean;
  sensitiveHeaders?: readonly string[];
};

function stripSensitiveAuthHeaders(
  init: RequestInit,
  extraSensitiveHeaders?: readonly string[],
): RequestInit {
  if (!init.headers) return init;
  const headers = new Headers(init.headers);
  const namesToStrip = [
    'authorization',
    'cookie',
    'proxy-authorization',
    ...(extraSensitiveHeaders ?? []),
  ];
  let modified = false;
  for (const name of namesToStrip) {
    if (name && headers.has(name)) {
      headers.delete(name);
      modified = true;
    }
  }
  if (!modified) {
    return init;
  }
  return { ...init, headers };
}

export async function fetchSafe(
  targetUrl: string,
  init: RequestInit = {},
  options: SafeFetchOptions = {},
): Promise<{
  response: Response;
  finalUrl: string;
  permanentRedirect: boolean;
  permanentRedirectUrl?: string;
}> {
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const allowLoopback = options.allowLoopback === true && !options.proxyBaseUrl;
  let target = await resolvePublicNetworkUrl(targetUrl, { allowLoopback });
  const proxyUrl = options.proxyBaseUrl
    ? validatePublicUrl(options.proxyBaseUrl)
    : undefined;
  let requestInit =
    proxyUrl && proxyUrl.origin !== target.url.origin
      ? stripSensitiveAuthHeaders(init, options.sensitiveHeaders)
      : init;
  let allPermanentRedirects = true;
  let permanentRedirectUrl: string | undefined;
  const visitedUrls = new Set<string>([target.url.href]);

  for (let redirectCount = 0; ; redirectCount += 1) {
    const request = proxyUrl
      ? await resolvePublicNetworkUrl(
          buildProxyRequestUrl(proxyUrl.href, target.url.href),
        )
      : target;
    const effectiveInit =
      request.url.origin !== target.url.origin
        ? stripSensitiveAuthHeaders(requestInit, options.sensitiveHeaders)
        : requestInit;
    const response = await fetchPinned(
      request.url,
      effectiveInit,
      request.addresses,
    );

    if (HTTP_REDIRECT_STATUSES.has(response.status)) {
      await response.body?.cancel();
      if (redirectCount >= maxRedirects) {
        throw new SafeFetchError('Too many redirects', 'too_many_redirects', {
          finalUrl: target.url.href,
          permanentRedirect: redirectCount > 0 && allPermanentRedirects,
          ...(permanentRedirectUrl ? { permanentRedirectUrl } : {}),
        });
      }
      const isPermanentHop = PERMANENT_REDIRECT_STATUSES.has(response.status);
      if (!isPermanentHop) {
        allPermanentRedirects = false;
      }
      const location = response.headers.get('location');
      if (!location) {
        throw new SafeFetchError(
          'Redirect did not include a location',
          'unsafe_redirect',
          {
            finalUrl: target.url.href,
            permanentRedirect: redirectCount > 0 && allPermanentRedirects,
            ...(permanentRedirectUrl ? { permanentRedirectUrl } : {}),
          },
        );
      }
      const nextTarget = await resolvePublicNetworkUrl(
        new URL(location, target.url),
        { allowLoopback: allowLoopback && isLoopbackUrl(target.url) },
      );
      if (visitedUrls.has(nextTarget.url.href)) {
        throw new SafeFetchError(
          'Redirect loop detected',
          'too_many_redirects',
          {
            finalUrl: target.url.href,
            permanentRedirect: redirectCount > 0 && allPermanentRedirects,
            ...(permanentRedirectUrl ? { permanentRedirectUrl } : {}),
          },
        );
      }
      visitedUrls.add(nextTarget.url.href);
      if (isPermanentHop && allPermanentRedirects) {
        permanentRedirectUrl = nextTarget.url.href;
      }
      if (target.url.origin !== nextTarget.url.origin) {
        requestInit = stripSensitiveAuthHeaders(
          requestInit,
          options.sensitiveHeaders,
        );
      }
      target = nextTarget;
      continue;
    }

    const redirectDetails = {
      finalUrl: target.url.href,
      permanentRedirect: redirectCount > 0 && allPermanentRedirects,
      ...(permanentRedirectUrl ? { permanentRedirectUrl } : {}),
    };
    if (proxyUrl && !response.ok) {
      const proxyErrorCode = parseProxyErrorCode(
        response.headers.get('x-proxy-error-code'),
      );
      if (proxyErrorCode) {
        await response.body?.cancel();
        throw new SafeFetchError(
          PROXY_ERROR_MESSAGES[proxyErrorCode],
          proxyErrorCode,
          redirectDetails,
        );
      }
    }
    if (
      response.ok &&
      options.allowedContentTypes &&
      !hasAllowedContentType(response, options.allowedContentTypes)
    ) {
      await response.body?.cancel();
      throw new SafeFetchError(
        'Remote response has an unsupported content type',
        'unsupported_content_type',
        redirectDetails,
      );
    }
    const declaredLength = Number(response.headers.get('content-length'));
    if (
      options.maxBytes &&
      Number.isFinite(declaredLength) &&
      declaredLength > options.maxBytes
    ) {
      await response.body?.cancel();
      throw new SafeFetchError(
        'Remote response is too large',
        'response_too_large',
        redirectDetails,
      );
    }
    return {
      response,
      ...redirectDetails,
    };
  }
}
