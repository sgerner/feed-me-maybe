import { DOMParser } from 'linkedom';
import type {
  OpmlPreviewFeedEntry,
  OpmlPreviewInvalidEntry,
  OpmlPreviewResult,
} from '#lib/feeds.ts';
import { redactSecrets } from '#lib/server/ai/redact.ts';
import { getDb } from '#lib/server/db/index.ts';
import { redactUrlCredentials } from '#lib/server/feed-auth.ts';
import {
  discoverAndValidateFeedSource,
  normalizeFeedInputUrl,
  normalizeFeedUrl,
} from '#lib/server/feed-management.ts';
import {
  cacheDiscoveredFeedPreview,
  findExistingSubscribedFeedId,
} from '#lib/server/feed-preview.ts';
import {
  BROWSER_USER_AGENT,
  DEFAULT_MAX_REDIRECTS,
  fetchSafe,
  MAX_HTML_RESPONSE_BYTES,
  readResponseText,
  SafeFetchError,
  validatePublicUrl,
} from '#lib/server/network.ts';
import { coerceText } from '#lib/server/normalization.ts';
import { getConfiguredProxyBaseUrl } from '#lib/server/proxy.ts';

export const MAX_BATCH_DISCOVERY_URLS = 25;
export const BATCH_DISCOVERY_CONCURRENCY = 4;
export const BATCH_DISCOVERY_PER_URL_TIMEOUT_MS = 10_000;
const BLOGROLL_FETCH_TIMEOUT_MS = 10_000;
const MAX_BATCH_TEXT_BYTES = 512 * 1024;
const MAX_EXPLICIT_URLS_LENGTH = 500;

export class BatchDiscoveryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BatchDiscoveryError';
  }
}

export type BatchDiscoveryCandidate = {
  rawUrl: string;
  normalizedKey: string;
  hintTitle?: string;
  duplicateCount: number;
};

export type ParsedBatchCandidates = {
  candidates: BatchDiscoveryCandidate[];
  duplicateCount: number;
};

export type BatchDiscoveryOptions = {
  proxyBaseUrl?: string;
  maxUrls?: number;
  concurrency?: number;
  perUrlTimeoutMs?: number;
  nowMs?: number;
};

const HTTP_URL_PREFIX = /^https?:\/\//i;
const URL_SCHEME_PREFIX = /^[a-z][a-z0-9+.-]*:/i;
const PREFERRED_CSV_URL_HEADERS = [
  'xmlurl',
  'xml_url',
  'feedurl',
  'feed_url',
  'feed',
  'rssurl',
  'rss_url',
  'rss',
  'atomurl',
  'atom_url',
  'url',
  'link',
  'href',
];

function sanitizeTitle(value: string | null | undefined): string {
  if (!value) return '';
  return coerceText(redactSecrets(redactUrlCredentials(value)))
    .replace(/\s+/g, ' ')
    .trim();
}

function sanitizeDisplayUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return '(missing URL)';
  return redactSecrets(redactUrlCredentials(trimmed));
}

function sanitizeReason(reason: string): string {
  const cleaned = redactSecrets(redactUrlCredentials(reason)).trim();
  return cleaned || 'Could not discover a readable feed from this URL';
}

function buildCandidateKey(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      parsed.hash = '';
      return normalizeFeedUrl(parsed.href);
    }
    return parsed.href;
  } catch {
    return trimmed;
  }
}

function parseCsvRows(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field.trim());
      field = '';
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') {
        i += 1;
      }
      row.push(field.trim());
      field = '';
      rows.push(row);
      row = [];
    } else {
      field += ch;
    }
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field.trim());
    rows.push(row);
  }

  return rows;
}

function normalizeHeaderName(cell: string): string {
  return cell
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_');
}

function looksLikeCsvInput(text: string): boolean {
  const rows = parseCsvRows(text).filter((row) => {
    if (row.every((cell) => !cell)) return false;
    return !(row[0] ?? '').startsWith('#');
  });
  if (rows.length === 0) return false;
  if (isHeaderRow(rows[0])) return true;

  const hasQuotedCsvField = /(^|,)\s*"/m.test(text);

  return rows.some((row) => {
    const nonEmptyCells = row.filter((cell) => cell.trim().length > 0);
    const httpCellCount = nonEmptyCells.filter((cell) =>
      HTTP_URL_PREFIX.test(cell.trim()),
    ).length;

    // Multiple URL cells make a comma-separated URL row, while a quoted field
    // or non-URL metadata before a URL marks an ordinary CSV record.
    return (
      hasQuotedCsvField ||
      httpCellCount > 1 ||
      (httpCellCount > 0 &&
        !HTTP_URL_PREFIX.test((nonEmptyCells[0] ?? '').trim()))
    );
  });
}

function detectCsvUrlColumnIndex(headerRow: string[]): number {
  const normalized = headerRow.map(normalizeHeaderName);
  for (const preferred of PREFERRED_CSV_URL_HEADERS) {
    const idx = normalized.indexOf(preferred);
    if (idx !== -1) return idx;
  }
  return -1;
}

function detectCsvTitleColumnIndex(headerRow: string[]): number {
  const normalized = headerRow.map(normalizeHeaderName);
  for (const name of ['title', 'name', 'blog', 'site', 'feed_title']) {
    const idx = normalized.indexOf(name);
    if (idx !== -1) return idx;
  }
  return -1;
}

function isHeaderRow(row: string[]): boolean {
  if (row.length < 2) return false;
  if (row.some((cell) => HTTP_URL_PREFIX.test(cell.trim()))) return false;
  const normalized = row.map(normalizeHeaderName);
  return normalized.some(
    (cell) =>
      PREFERRED_CSV_URL_HEADERS.includes(cell) ||
      cell === 'title' ||
      cell === 'name' ||
      cell === 'category',
  );
}

function extractCsvCandidates(
  text: string,
): Array<{ rawUrl: string; hintTitle?: string }> {
  const rows = parseCsvRows(text).filter((row) => {
    if (row.length === 0) return false;
    const first = row[0] ?? '';
    if (row.every((cell) => !cell)) return false;
    if (first.startsWith('#')) return false;
    return true;
  });
  if (rows.length === 0) return [];

  let startIndex = 0;
  let preferredUrlCol = -1;
  let titleCol = -1;
  if (isHeaderRow(rows[0])) {
    preferredUrlCol = detectCsvUrlColumnIndex(rows[0]);
    titleCol = detectCsvTitleColumnIndex(rows[0]);
    startIndex = 1;
  }

  const extracted: Array<{ rawUrl: string; hintTitle?: string }> = [];
  for (let i = startIndex; i < rows.length; i += 1) {
    const row = rows[i];
    const hintTitle =
      titleCol >= 0 && titleCol < row.length && row[titleCol]
        ? row[titleCol].trim()
        : undefined;

    if (
      preferredUrlCol >= 0 &&
      preferredUrlCol < row.length &&
      HTTP_URL_PREFIX.test(row[preferredUrlCol].trim())
    ) {
      extracted.push({
        rawUrl: row[preferredUrlCol].trim(),
        ...(hintTitle ? { hintTitle } : {}),
      });
      continue;
    }

    const httpCells = row
      .map((cell) => cell.trim())
      .filter((cell) => HTTP_URL_PREFIX.test(cell));

    if (httpCells.length === 0) {
      // If a single-column or explicit non-http scheme entry exists in a preferred URL col, keep it for invalid reporting
      if (
        preferredUrlCol >= 0 &&
        preferredUrlCol < row.length &&
        URL_SCHEME_PREFIX.test(row[preferredUrlCol].trim())
      ) {
        extracted.push({
          rawUrl: row[preferredUrlCol].trim(),
          ...(hintTitle ? { hintTitle } : {}),
        });
      }
      continue;
    }

    // If every non-empty cell in the row is an HTTP(S) URL (e.g. comma-separated URLs), keep all of them.
    // Otherwise (e.g. title,feed_url,site_url), keep the first URL column to avoid doubling every row.
    const nonEmptyCells = row.filter((cell) => cell.trim().length > 0);
    if (httpCells.length === nonEmptyCells.length) {
      for (const cell of httpCells) {
        extracted.push({ rawUrl: cell });
      }
    } else {
      extracted.push({
        rawUrl: httpCells[0],
        ...(hintTitle ? { hintTitle } : {}),
      });
    }
  }

  return extracted;
}

function parsePlainTextLine(
  line: string,
): { rawUrl: string; hintTitle?: string } | null {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith('#')) return null;

  // Newsboat `urls` files support: <url> [tag1 "tag 2" "~Custom Title"]
  // Split first whitespace-delimited token as the candidate URL.
  const firstSpace = trimmed.search(/\s/);
  const firstToken = firstSpace === -1 ? trimmed : trimmed.slice(0, firstSpace);
  const rest = firstSpace === -1 ? '' : trimmed.slice(firstSpace).trim();

  // Strip surrounding angle brackets or quotes if present
  const cleanedToken = firstToken.replace(/^[<"'`]+|[>"'`,;]+$/g, '');
  if (!cleanedToken) return null;

  // Extract Newsboat "~Title" hint if present
  let hintTitle: string | undefined;
  if (rest) {
    const newsboatTitleMatch = /"~([^"]+)"/.exec(rest);
    if (newsboatTitleMatch?.[1]?.trim()) {
      hintTitle = newsboatTitleMatch[1].trim();
    }
  }

  return {
    rawUrl: cleanedToken,
    ...(hintTitle ? { hintTitle } : {}),
  };
}

function deduplicateCandidates(
  rawEntries: ReadonlyArray<{ rawUrl: string; hintTitle?: string }>,
): ParsedBatchCandidates {
  const candidates: BatchDiscoveryCandidate[] = [];
  const byKey = new Map<string, BatchDiscoveryCandidate>();
  let duplicateCount = 0;

  for (const entry of rawEntries) {
    const trimmed = entry.rawUrl.trim();
    if (!trimmed) continue;

    // Normalize bare host/path only if no explicit scheme is present
    const normalizedInput = URL_SCHEME_PREFIX.test(trimmed)
      ? trimmed
      : normalizeFeedInputUrl(trimmed);
    const key = buildCandidateKey(normalizedInput);
    if (!key) continue;

    const existing = byKey.get(key);
    if (existing) {
      existing.duplicateCount += 1;
      duplicateCount += 1;
      continue;
    }

    const candidate: BatchDiscoveryCandidate = {
      rawUrl: normalizedInput,
      normalizedKey: key,
      ...(entry.hintTitle ? { hintTitle: entry.hintTitle } : {}),
      duplicateCount: 0,
    };
    byKey.set(key, candidate);
    candidates.push(candidate);
  }

  return { candidates, duplicateCount };
}

export function parseUrlListInput(text: string): ParsedBatchCandidates {
  const cleaned = text.replace(/^\uFEFF/, '');
  if (Buffer.byteLength(cleaned, 'utf8') > MAX_BATCH_TEXT_BYTES) {
    throw new BatchDiscoveryError(
      'URL list is too large. Paste up to 512 KB of URLs or CSV rows.',
    );
  }

  const rawLines = cleaned.split(/\r?\n/).map((line) => line.trim());
  const rawEntries = looksLikeCsvInput(cleaned)
    ? extractCsvCandidates(cleaned)
    : rawLines
        .map(parsePlainTextLine)
        .filter((entry): entry is { rawUrl: string; hintTitle?: string } =>
          Boolean(entry),
        );

  return deduplicateCandidates(rawEntries);
}

export function parseExplicitUrlArray(
  urls: ReadonlyArray<string>,
): ParsedBatchCandidates {
  if (urls.length > MAX_EXPLICIT_URLS_LENGTH) {
    throw new BatchDiscoveryError(
      `Too many URLs provided. Submit up to ${MAX_EXPLICIT_URLS_LENGTH} URLs per request.`,
    );
  }
  const rawEntries = urls
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((rawUrl) => ({ rawUrl }));
  return deduplicateCandidates(rawEntries);
}

export function extractOutboundBlogrollLinksFromHtml(
  html: string,
  pageUrl: string,
): ParsedBatchCandidates {
  const document = new DOMParser().parseFromString(
    html,
    'text/html',
  ) as unknown as Document;

  let pageOrigin: string;
  try {
    pageOrigin = new URL(pageUrl).origin;
  } catch {
    throw new BatchDiscoveryError('Invalid blogroll page URL');
  }

  let baseUrl = pageUrl;
  const rawBaseHref = document
    .querySelector('head base[href]')
    ?.getAttribute('href')
    ?.trim();
  if (rawBaseHref) {
    try {
      const resolvedBase = new URL(rawBaseHref, pageUrl);
      if (
        resolvedBase.protocol === 'http:' ||
        resolvedBase.protocol === 'https:'
      ) {
        baseUrl = resolvedBase.href;
      }
    } catch {
      // Fall back to pageUrl
    }
  }

  const rawEntries: Array<{ rawUrl: string; hintTitle?: string }> = [];
  for (const anchor of document.querySelectorAll('a[href]')) {
    const rawHref = anchor.getAttribute('href')?.trim() || '';
    if (!rawHref || rawHref.startsWith('#')) continue;

    let resolved: URL;
    try {
      resolved = new URL(rawHref, baseUrl);
    } catch {
      continue;
    }

    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') {
      continue;
    }

    // Drop same-origin navigation anchors
    if (resolved.origin === pageOrigin) {
      continue;
    }

    resolved.hash = '';
    const text = anchor.textContent?.replace(/\s+/g, ' ').trim();
    rawEntries.push({
      rawUrl: resolved.href,
      ...(text && text.length <= 160 ? { hintTitle: text } : {}),
    });
  }

  return deduplicateCandidates(rawEntries);
}

export async function fetchHtmlBlogrollCandidates(
  rawUrl: string,
  options: { proxyBaseUrl?: string; timeoutMs?: number } = {},
): Promise<{
  parsed: ParsedBatchCandidates;
  resolvedUrl: string;
  discoveredFromUrl: string;
}> {
  const normalizedInput = normalizeFeedInputUrl(rawUrl);
  let validatedUrl: URL;
  try {
    validatedUrl = validatePublicUrl(normalizedInput);
  } catch (err: unknown) {
    const message =
      err instanceof SafeFetchError
        ? err.message
        : 'Only public http/https URLs are supported';
    throw new BatchDiscoveryError(sanitizeReason(message));
  }

  const timeoutMs = options.timeoutMs ?? BLOGROLL_FETCH_TIMEOUT_MS;
  let response: Response;
  let finalUrl: string;
  try {
    const fetched = await fetchSafe(
      validatedUrl.href,
      {
        headers: {
          Accept:
            'text/html, application/xhtml+xml;q=0.9, text/plain;q=0.5, */*;q=0.2',
          'User-Agent': BROWSER_USER_AGENT,
        },
        signal: AbortSignal.timeout(timeoutMs),
      },
      {
        proxyBaseUrl: options.proxyBaseUrl,
        maxBytes: MAX_HTML_RESPONSE_BYTES,
        maxRedirects: DEFAULT_MAX_REDIRECTS,
      },
    );
    response = fetched.response;
    finalUrl = fetched.finalUrl || validatedUrl.href;
  } catch (err: unknown) {
    if (err instanceof SafeFetchError) {
      throw new BatchDiscoveryError(sanitizeReason(err.message));
    }
    const isTimeout =
      err instanceof Error &&
      (err.name === 'TimeoutError' || err.name === 'AbortError');
    throw new BatchDiscoveryError(
      isTimeout
        ? 'Timed out fetching the blogroll page.'
        : 'Could not fetch the blogroll page.',
    );
  }

  if (!response.ok) {
    await response.body?.cancel();
    throw new BatchDiscoveryError(
      `Blogroll page returned HTTP ${response.status}.`,
    );
  }

  let html: string;
  try {
    html = await readResponseText(response, MAX_HTML_RESPONSE_BYTES);
  } catch (err: unknown) {
    if (err instanceof SafeFetchError) {
      throw new BatchDiscoveryError(sanitizeReason(err.message));
    }
    throw new BatchDiscoveryError('Could not read the blogroll page.');
  }

  const safeFinalUrl = sanitizeDisplayUrl(finalUrl);
  const parsed = extractOutboundBlogrollLinksFromHtml(html, finalUrl);
  return {
    parsed,
    resolvedUrl: safeFinalUrl,
    discoveredFromUrl: safeFinalUrl,
  };
}

async function runWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  const workerCount = Math.max(1, Math.min(concurrency, items.length));
  let nextIndex = 0;

  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (true) {
        const current = nextIndex;
        nextIndex += 1;
        if (current >= items.length) return;
        results[current] = await worker(items[current], current);
      }
    }),
  );

  return results;
}

type CandidateDiscoveryOutcome =
  | {
      ok: true;
      canonicalUrl: string;
      redirectedFromUrl: string | null;
      title: string;
      duplicateCount: number;
    }
  | {
      ok: false;
      displayUrl: string;
      title: string;
      reason: string;
    };

export async function discoverBatchFeeds(
  parsed: ParsedBatchCandidates,
  options: BatchDiscoveryOptions & {
    resolvedUrl?: string;
    discoveredFromUrl?: string;
  } = {},
): Promise<OpmlPreviewResult> {
  const maxUrls = options.maxUrls ?? MAX_BATCH_DISCOVERY_URLS;
  const concurrency = options.concurrency ?? BATCH_DISCOVERY_CONCURRENCY;
  const perUrlTimeoutMs =
    options.perUrlTimeoutMs ?? BATCH_DISCOVERY_PER_URL_TIMEOUT_MS;
  const nowMs = options.nowMs ?? Date.now();
  const proxyBaseUrl =
    options.proxyBaseUrl !== undefined
      ? options.proxyBaseUrl
      : getConfiguredProxyBaseUrl();

  const totalUnique = parsed.candidates.length;
  const boundedCandidates = parsed.candidates.slice(0, maxUrls);
  const truncatedCount = Math.max(0, totalUnique - boundedCandidates.length);

  const outcomes = await runWithConcurrency(
    boundedCandidates,
    concurrency,
    async (candidate): Promise<CandidateDiscoveryOutcome> => {
      const displayUrl = sanitizeDisplayUrl(candidate.rawUrl);
      const hintTitle = sanitizeTitle(candidate.hintTitle);

      let validatedUrl: URL;
      try {
        validatedUrl = validatePublicUrl(candidate.rawUrl);
      } catch (err: unknown) {
        const reason =
          err instanceof SafeFetchError
            ? err.message
            : 'Only public http/https URLs are supported';
        return {
          ok: false,
          displayUrl,
          title: hintTitle,
          reason: sanitizeReason(reason),
        };
      }

      try {
        const discovered = await discoverAndValidateFeedSource({
          url: validatedUrl.href,
          proxyBaseUrl,
          discover: true,
          discoverFallbackIcon: false,
          overallTimeoutMs: perUrlTimeoutMs,
        });

        if (!discovered.ok) {
          return {
            ok: false,
            displayUrl,
            title: hintTitle,
            reason: sanitizeReason(
              discovered.error || 'No readable feed found at this URL',
            ),
          };
        }

        cacheDiscoveredFeedPreview({
          requestedUrl: validatedUrl.href,
          discovered,
          proxyBaseUrl,
          nowMs,
        });

        const redirectedFromUrl =
          discovered.sourceType === 'rss'
            ? (discovered.candidates[0]?.redirectedFromUrl ?? null)
            : null;
        const resolvedTitle =
          sanitizeTitle(discovered.defaultTitle) ||
          sanitizeTitle(discovered.fetchResult.title) ||
          hintTitle ||
          sanitizeDisplayUrl(discovered.normalizedUrl);

        return {
          ok: true,
          canonicalUrl: redactUrlCredentials(discovered.normalizedUrl),
          redirectedFromUrl,
          title: resolvedTitle,
          duplicateCount: candidate.duplicateCount,
        };
      } catch (err: unknown) {
        const rawReason =
          err instanceof SafeFetchError
            ? err.message
            : err instanceof Error &&
                (err.name === 'TimeoutError' || err.name === 'AbortError')
              ? 'Timed out while discovering feed'
              : 'Could not discover a readable feed from this URL';
        return {
          ok: false,
          displayUrl,
          title: hintTitle,
          reason: sanitizeReason(rawReason),
        };
      }
    },
  );

  const db = getDb();
  const newEntries: OpmlPreviewFeedEntry[] = [];
  const existingEntries: OpmlPreviewFeedEntry[] = [];
  const invalidEntries: OpmlPreviewInvalidEntry[] = [];
  const seenDiscoveredByUrl = new Map<string, OpmlPreviewFeedEntry>();

  let totalDuplicateCount = parsed.duplicateCount;

  const existingTitleStmt = db.prepare('SELECT title FROM feeds WHERE id = ?');

  for (const outcome of outcomes) {
    if (!outcome.ok) {
      invalidEntries.push({
        status: 'invalid',
        displayUrl: outcome.displayUrl,
        title: outcome.title,
        category: '',
        reason: outcome.reason,
      });
      continue;
    }

    const existingPreviewEntry = seenDiscoveredByUrl.get(outcome.canonicalUrl);
    if (existingPreviewEntry) {
      existingPreviewEntry.duplicateCount += 1 + outcome.duplicateCount;
      totalDuplicateCount += 1;
      continue;
    }

    const existingFeedId = findExistingSubscribedFeedId(
      outcome.canonicalUrl,
      db,
      { redirectedFromUrl: outcome.redirectedFromUrl },
    );

    if (existingFeedId) {
      const row = existingTitleStmt.get(existingFeedId) as
        { title: string | null } | undefined;
      const existingTitle = sanitizeTitle(row?.title);
      const entry: OpmlPreviewFeedEntry = {
        status: 'existing',
        url: outcome.canonicalUrl,
        displayUrl: outcome.canonicalUrl,
        title: existingTitle || outcome.title || outcome.canonicalUrl,
        category: '',
        duplicateCount: outcome.duplicateCount,
        existingFeedId,
        ...(existingTitle ? { existingTitle } : {}),
      };
      seenDiscoveredByUrl.set(outcome.canonicalUrl, entry);
      existingEntries.push(entry);
    } else {
      const entry: OpmlPreviewFeedEntry = {
        status: 'new',
        url: outcome.canonicalUrl,
        displayUrl: outcome.canonicalUrl,
        title: outcome.title || outcome.canonicalUrl,
        category: '',
        duplicateCount: outcome.duplicateCount,
      };
      seenDiscoveredByUrl.set(outcome.canonicalUrl, entry);
      newEntries.push(entry);
    }
  }

  return {
    new: newEntries,
    existing: existingEntries,
    invalid: invalidEntries,
    summary: {
      total: newEntries.length + existingEntries.length + invalidEntries.length,
      newCount: newEntries.length,
      existingCount: existingEntries.length,
      invalidCount: invalidEntries.length,
      duplicateCount: totalDuplicateCount,
      ...(truncatedCount > 0 ? { truncatedCount } : {}),
    },
    ...(truncatedCount > 0 ? { truncatedCount } : {}),
    ...(options.resolvedUrl ? { resolvedUrl: options.resolvedUrl } : {}),
    ...(options.discoveredFromUrl
      ? { discoveredFromUrl: options.discoveredFromUrl }
      : {}),
  };
}
