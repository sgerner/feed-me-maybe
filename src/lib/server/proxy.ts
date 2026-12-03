import { readPrivateEnv } from '#lib/server/env.ts';

const PROXY_ENV_KEYS = ['PROXY_BASE_URL', 'REDDIT_BASE_URL'] as const;

export function getConfiguredProxyBaseUrl(): string | undefined {
  for (const key of PROXY_ENV_KEYS) {
    const value = readPrivateEnv(key);
    if (!value) continue;
    try {
      const parsed = new URL(value);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return parsed.href;
      }
    } catch {
      continue;
    }
  }
  return undefined;
}

export function hasConfiguredProxy(): boolean {
  return Boolean(getConfiguredProxyBaseUrl());
}
