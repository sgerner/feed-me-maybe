import dnsCallback from 'node:dns';
import dns from 'node:dns/promises';
import net from 'node:net';
import util from 'node:util';
import { parseHTML } from 'linkedom';
import { afterEach, vi } from 'vitest';

if (!('customElements' in globalThis)) {
  Object.defineProperty(globalThis, 'customElements', {
    configurable: true,
    value: parseHTML('<!doctype html><html></html>').window.customElements,
  });
}

type SocketConnectOptions = {
  host?: string;
  port?: number | string;
  path?: string | null;
  lookup?: net.LookupFunction;
  [key: string]: unknown;
};

function stripBrackets(hostname: string): string {
  return hostname
    .trim()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '');
}

function isLoopbackHost(hostname: string): boolean {
  const normalized = stripBrackets(hostname).toLowerCase();
  if (
    normalized === 'localhost' ||
    normalized === '::1' ||
    normalized === '::ffff:127.0.0.1'
  ) {
    return true;
  }
  return net.isIP(normalized) === 4 && normalized.startsWith('127.');
}

function createOfflineDnsError(hostname: string): NodeJS.ErrnoException {
  const error: NodeJS.ErrnoException = new Error(
    `Blocked live DNS lookup in tests: ${hostname}`,
  );
  error.code = 'ENOTFOUND';
  return error;
}

function createOfflineSocketError(
  target: string,
  port?: number | string,
): NodeJS.ErrnoException {
  const suffix = port !== undefined && port !== '' ? `:${port}` : '';
  const error: NodeJS.ErrnoException = new Error(
    `Blocked live network socket in tests: ${target}${suffix}`,
  );
  error.code = 'ENETUNREACH';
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

function wrapSocketLookup(
  lookup: net.LookupFunction,
  port?: number | string,
): net.LookupFunction {
  return ((
    hostname: string,
    options: dnsCallback.LookupOptions,
    callback: (
      err: NodeJS.ErrnoException | null,
      address: string | dnsCallback.LookupAddress[],
      family?: number,
    ) => void,
  ) => {
    lookup(
      hostname,
      options,
      (
        err: NodeJS.ErrnoException | null,
        address: string | dnsCallback.LookupAddress[],
        family?: number,
      ) => {
        if (err) {
          callback(err, address, family);
          return;
        }
        if (Array.isArray(address)) {
          const external = address.find(
            (entry) => !isLoopbackHost(entry.address),
          );
          if (external) {
            callback(
              createOfflineSocketError(external.address, port),
              [],
              undefined,
            );
            return;
          }
          callback(null, address, family);
          return;
        }
        if (typeof address === 'string' && !isLoopbackHost(address)) {
          callback(createOfflineSocketError(address, port), '', family);
          return;
        }
        callback(null, address, family);
      },
    );
  }) as net.LookupFunction;
}

const originalSocketConnect = net.Socket.prototype.connect;
const guardedSocketConnect = function (
  this: net.Socket,
  ...args: unknown[]
): net.Socket {
  let options: SocketConnectOptions | null = null;
  let connectListener: (() => void) | undefined;

  if (Array.isArray(args[0])) {
    const tuple = args[0] as [SocketConnectOptions, (() => void) | null];
    options = tuple[0];
    connectListener = typeof tuple[1] === 'function' ? tuple[1] : undefined;
  } else if (typeof args[0] === 'object' && args[0] !== null) {
    options = args[0] as SocketConnectOptions;
    connectListener =
      typeof args[1] === 'function' ? (args[1] as () => void) : undefined;
  } else if (typeof args[0] === 'string' && Number.isNaN(Number(args[0]))) {
    return originalSocketConnect.apply(
      this,
      args as unknown as Parameters<typeof originalSocketConnect>,
    );
  } else if (typeof args[0] === 'number' || typeof args[0] === 'string') {
    const hostArg = typeof args[1] === 'string' ? args[1] : undefined;
    const cbArg =
      typeof args[1] === 'function'
        ? (args[1] as () => void)
        : typeof args[2] === 'function'
          ? (args[2] as () => void)
          : undefined;
    options = { port: args[0], host: hostArg };
    connectListener = cbArg;
  }

  if (
    !options ||
    (typeof options.path === 'string' && options.path.length > 0)
  ) {
    return originalSocketConnect.apply(
      this,
      args as unknown as Parameters<typeof originalSocketConnect>,
    );
  }

  const rawHost =
    typeof options.host === 'string' && options.host.trim().length > 0
      ? options.host
      : 'localhost';
  const bareHost = stripBrackets(rawHost);

  if (net.isIP(bareHost) !== 0) {
    if (!isLoopbackHost(bareHost)) {
      const error = createOfflineSocketError(bareHost, options.port);
      queueMicrotask(() => {
        this.destroy(error);
      });
      return this;
    }
    return originalSocketConnect.apply(
      this,
      args as unknown as Parameters<typeof originalSocketConnect>,
    );
  }

  if (typeof options.lookup === 'function') {
    const patchedOptions = Object.assign(
      Object.create(Object.getPrototypeOf(options)),
      options,
      { lookup: wrapSocketLookup(options.lookup, options.port) },
    );
    const callArgs = connectListener
      ? [patchedOptions, connectListener]
      : [patchedOptions];
    return originalSocketConnect.apply(
      this,
      callArgs as unknown as Parameters<typeof originalSocketConnect>,
    );
  }

  if (!isLoopbackHost(bareHost)) {
    const error = createOfflineDnsError(bareHost);
    queueMicrotask(() => {
      this.destroy(error);
    });
    return this;
  }

  return originalSocketConnect.apply(
    this,
    args as unknown as Parameters<typeof originalSocketConnect>,
  );
} as typeof net.Socket.prototype.connect;

net.Socket.prototype.connect = guardedSocketConnect;

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
