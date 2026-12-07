import {
  assertPublicNetworkUrl,
  isLoopbackUrl,
  SafeFetchError,
} from '#lib/server/network.ts';

export const CUSTOM_AI_PROVIDER_ID = 'custom';

export function isCustomAiProviderId(
  value: string | null | undefined,
): boolean {
  return value?.trim() === CUSTOM_AI_PROVIDER_ID;
}

export function isValidCustomModelId(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= 200 &&
    ![...value].some((character) => {
      const code = character.charCodeAt(0);
      return code <= 0x20 || code === 0x7f;
    })
  );
}

export function normalizeComparableBaseUrl(
  value: string | null | undefined,
): string {
  return (value ?? '').trim().replace(/\/+$/, '');
}

export async function validateCustomBaseUrl(
  rawUrl: string,
): Promise<{ ok: true; url: string } | { ok: false; error: string }> {
  let parsedCustomUrl: URL;
  try {
    parsedCustomUrl = new URL(rawUrl);
  } catch {
    return {
      ok: false,
      error: 'Custom base URL must be a valid HTTPS or loopback URL',
    };
  }

  const isLoopback = isLoopbackUrl(parsedCustomUrl);
  if (
    parsedCustomUrl.username ||
    parsedCustomUrl.password ||
    parsedCustomUrl.search ||
    parsedCustomUrl.hash ||
    (parsedCustomUrl.protocol !== 'https:' && !isLoopback)
  ) {
    return {
      ok: false,
      error:
        'Custom base URL must use HTTPS or a loopback URL (localhost, 127.0.0.1, or ::1) without credentials, query strings, or fragments',
    };
  }

  if (isLoopback) {
    return { ok: true, url: parsedCustomUrl.href.replace(/\/+$/, '') };
  }

  try {
    const resolved = await assertPublicNetworkUrl(parsedCustomUrl.href);
    return { ok: true, url: resolved.href.replace(/\/+$/, '') };
  } catch (err) {
    if (err instanceof SafeFetchError) {
      return {
        ok: false,
        error: 'Custom base URL must resolve to a public HTTPS host',
      };
    }
    throw err;
  }
}
