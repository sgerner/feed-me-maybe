import dnsCallback from 'node:dns';
import dns from 'node:dns/promises';
import util from 'node:util';
import { afterEach, vi } from 'vitest';

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

function isLoopbackHost(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase().replace(/\.$/, '');
  return LOOPBACK_HOSTS.has(normalized);
}

function createOfflineDnsError(hostname: string): NodeJS.ErrnoException {
  const error: NodeJS.ErrnoException = new Error(
    `Blocked live DNS lookup in tests: ${hostname}`,
  );
  error.code = 'ENOTFOUND';
  return error;
}

function resolveFetchUrl(input: Parameters<typeof fetch>[0]): URL | null {
  if (input instanceof URL) return input;
  const raw = typeof input === 'string' ? input : input.url;
  try {
    return new URL(raw);
  } catch {
    return null;
  }
}

const originalFetch = globalThis.fetch.bind(globalThis);
const guardedFetch: typeof fetch = async (
  input: Parameters<typeof fetch>[0],
  init?: Parameters<typeof fetch>[1],
): Promise<Response> => {
  const parsedUrl = resolveFetchUrl(input);
  if (!parsedUrl) {
    return originalFetch(input, init);
  }
  if (
    parsedUrl.protocol === 'data:' ||
    parsedUrl.protocol === 'blob:' ||
    isLoopbackHost(parsedUrl.hostname)
  ) {
    return originalFetch(input, init);
  }
  throw new Error(`Blocked live network fetch in tests: ${parsedUrl.href}`);
};

globalThis.fetch = guardedFetch;

const originalDnsLookup = dns.lookup.bind(dns);
const guardedDnsLookup = ((
  hostname: string,
  options?: number | dnsCallback.LookupOptions,
) => {
  if (!isLoopbackHost(hostname)) {
    return Promise.reject(createOfflineDnsError(hostname));
  }
  return originalDnsLookup(hostname, options as never);
}) as typeof dns.lookup;

dns.lookup = guardedDnsLookup;

const originalDnsCallbackLookup = dnsCallback.lookup.bind(dnsCallback);
const guardedDnsCallbackLookup = ((
  hostname: string,
  optionsOrCallback: unknown,
  maybeCallback?: unknown,
) => {
  const callback =
    typeof optionsOrCallback === 'function' ? optionsOrCallback : maybeCallback;
  if (!isLoopbackHost(hostname)) {
    if (typeof callback === 'function') {
      queueMicrotask(() => {
        (callback as (err: NodeJS.ErrnoException) => void)(
          createOfflineDnsError(hostname),
        );
      });
      return;
    }
    throw createOfflineDnsError(hostname);
  }
  if (typeof optionsOrCallback === 'function') {
    return (
      originalDnsCallbackLookup as (
        host: string,
        cb: typeof optionsOrCallback,
      ) => void
    )(hostname, optionsOrCallback);
  }
  return (
    originalDnsCallbackLookup as (
      host: string,
      opts: unknown,
      cb: unknown,
    ) => void
  )(hostname, optionsOrCallback, maybeCallback);
}) as typeof dnsCallback.lookup;

Object.defineProperty(guardedDnsCallbackLookup, util.promisify.custom, {
  value: guardedDnsLookup,
  configurable: true,
});

dnsCallback.lookup = guardedDnsCallbackLookup;

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
