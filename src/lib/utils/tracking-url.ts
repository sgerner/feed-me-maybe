const OUTBOUND_TRACKING_PARAM_RE =
  /^(?:utm_|fbclid$|gclid$|dclid$|msclkid$|mc_cid$|mc_eid$)/i;

const TRACKING_PIXEL_DIMENSION_RE = /^\s*(0|1)\s*(?:px)?\s*$/i;

export function isOutboundTrackingParam(key: string): boolean {
  return OUTBOUND_TRACKING_PARAM_RE.test(key);
}

/**
 * Strips common marketing/click tracking query parameters from outbound HTTP(S)
 * URLs while preserving functional query parameters (such as `ref`, `source`,
 * `rss`, `feed`, and `id`). Returns the input unchanged when no tracking
 * parameters are present or the URL is not HTTP(S).
 */
export function stripTrackingParamsFromUrl(value: string): string {
  if (!value) return value;
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return value;
    }
    const keysToDelete: string[] = [];
    for (const key of url.searchParams.keys()) {
      if (isOutboundTrackingParam(key)) {
        keysToDelete.push(key);
      }
    }
    if (keysToDelete.length === 0) {
      return value;
    }
    for (const key of keysToDelete) {
      url.searchParams.delete(key);
    }
    return url.href;
  } catch {
    return value;
  }
}

function parseTrackingPixelDimension(
  value: string | null | undefined,
): number | null {
  if (typeof value !== 'string') return null;
  const match = TRACKING_PIXEL_DIMENSION_RE.exec(value);
  return match ? Number(match[1]) : null;
}

/**
 * Returns true when explicit HTML `width` and `height` attributes declare a
 * `0x0` or `1x1` tracking pixel (including `0px` and `1px` forms).
 */
export function isTrackingPixelDimensions(
  width: string | null | undefined,
  height: string | null | undefined,
): boolean {
  const parsedWidth = parseTrackingPixelDimension(width);
  const parsedHeight = parseTrackingPixelDimension(height);
  return (
    (parsedWidth === 0 && parsedHeight === 0) ||
    (parsedWidth === 1 && parsedHeight === 1)
  );
}
