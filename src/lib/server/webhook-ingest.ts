import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import { getDb } from '#lib/server/db/index.ts';
import {
  attachLazySanitizedBodies,
  type FetchedItem,
  type FetchResult,
} from '#lib/server/feed/fetcher.ts';
import { redactUrlCredentials } from '#lib/server/feed-auth.ts';
import { stripHtml } from '#lib/server/normalization.ts';

export const WEBHOOK_SOURCE_TYPE = 'webhook';
export const WEBHOOK_FEED_URL_PREFIX = 'internal://webhook/';
export const WEBHOOK_TOKEN_SECRET_PREFIX = 'fmm_wh_';
const WEBHOOK_TOKEN_RANDOM_BYTES = 24;
const WEBHOOK_TOKEN_STORED_PREFIX_LENGTH = 14;
const MAX_WEBHOOK_TOKEN_LENGTH = 256;

export const MAX_WEBHOOK_FEED_TITLE_LENGTH = 200;
export const MAX_WEBHOOK_INGEST_BODY_BYTES = 256 * 1024;
export const MAX_WEBHOOK_ITEM_TITLE_LENGTH = 500;
export const MAX_WEBHOOK_ITEM_URL_LENGTH = 2048;
export const MAX_WEBHOOK_ITEM_AUTHOR_LENGTH = 512;
export const MAX_WEBHOOK_ITEM_GUID_LENGTH = 512;
export const MAX_WEBHOOK_ITEM_SUMMARY_LENGTH = 4000;
export const MAX_WEBHOOK_ITEM_CONTENT_LENGTH = 200 * 1024;
export const MAX_WEBHOOK_ITEM_TAGS = 25;
export const MAX_WEBHOOK_ITEM_TAG_LENGTH = 100;

export class WebhookIngestError extends Error {
  status: number;
  field?: string;

  constructor(message: string, status = 400, field?: string) {
    super(message);
    this.name = 'WebhookIngestError';
    this.status = status;
    this.field = field;
  }
}

export type WebhookFeedAuthRow = {
  id: string;
  url: string;
  title: string | null;
  custom_title: number;
  enabled: number;
  source_type: string | null;
  webhook_token_prefix: string | null;
  webhook_token_hash: string | null;
};

export type GeneratedWebhookToken = {
  secret: string;
  tokenPrefix: string;
  tokenHash: string;
};

const feedsHasSourceTypeCache = new WeakMap<Database.Database, boolean>();

function hasFeedsSourceTypeColumn(db: Database.Database): boolean {
  if (feedsHasSourceTypeCache.get(db)) {
    return true;
  }
  try {
    const columns = db.prepare('PRAGMA table_info(feeds)').all() as Array<{
      name?: string;
    }>;
    const hasColumn = columns.some((col) => col.name === 'source_type');
    if (hasColumn) {
      feedsHasSourceTypeCache.set(db, true);
    }
    return hasColumn;
  } catch {
    return false;
  }
}

export function buildWebhookFeedUrl(feedId: string): string {
  return `${WEBHOOK_FEED_URL_PREFIX}${feedId}`;
}

export function buildWebhookIngestPath(secret: string): string {
  return `/api/ingest/webhook/${encodeURIComponent(secret)}`;
}

export function buildWebhookIngestUrl(origin: string, secret: string): string {
  const cleanOrigin = origin.replace(/\/+$/, '');
  return `${cleanOrigin}${buildWebhookIngestPath(secret)}`;
}

export function isWebhookFeedRow(row: {
  source_type?: unknown;
  url?: unknown;
}): boolean {
  return (
    row.source_type === WEBHOOK_SOURCE_TYPE ||
    (typeof row.url === 'string' && row.url.startsWith(WEBHOOK_FEED_URL_PREFIX))
  );
}

export function excludeWebhookFeedSql(
  alias?: string,
  db: Database.Database = getDb(),
): string {
  const urlCol = alias ? `${alias}.url` : 'url';
  if (!hasFeedsSourceTypeColumn(db)) {
    return `COALESCE(${urlCol}, '') NOT LIKE '${WEBHOOK_FEED_URL_PREFIX}%'`;
  }
  const sourceTypeCol = alias ? `${alias}.source_type` : 'source_type';
  return `(COALESCE(${sourceTypeCol}, 'rss') != '${WEBHOOK_SOURCE_TYPE}' AND COALESCE(${urlCol}, '') NOT LIKE '${WEBHOOK_FEED_URL_PREFIX}%')`;
}

export function isWebhookIngestRoute(pathname: string): boolean {
  return (
    pathname.startsWith('/api/ingest/webhook/') &&
    pathname.length > '/api/ingest/webhook/'.length
  );
}

export function hashWebhookTokenSecret(secret: string): string {
  return crypto.createHash('sha256').update(secret, 'utf8').digest('hex');
}

export function generateWebhookIngestToken(): GeneratedWebhookToken {
  const secret = `${WEBHOOK_TOKEN_SECRET_PREFIX}${crypto.randomBytes(WEBHOOK_TOKEN_RANDOM_BYTES).toString('base64url')}`;
  const tokenPrefix = secret.slice(0, WEBHOOK_TOKEN_STORED_PREFIX_LENGTH);
  const tokenHash = hashWebhookTokenSecret(secret);
  return { secret, tokenPrefix, tokenHash };
}

function isWellFormedWebhookToken(secret: string): boolean {
  if (
    !secret ||
    secret.length < WEBHOOK_TOKEN_STORED_PREFIX_LENGTH ||
    secret.length > MAX_WEBHOOK_TOKEN_LENGTH
  ) {
    return false;
  }
  return /^fmm_wh_[A-Za-z0-9_-]+$/.test(secret);
}

export function findWebhookFeedByToken(
  rawSecret: string,
  db: Database.Database = getDb(),
): WebhookFeedAuthRow | null {
  const secret = rawSecret.trim();
  if (!isWellFormedWebhookToken(secret)) {
    return null;
  }

  const candidateHash = hashWebhookTokenSecret(secret);
  const row = db
    .prepare(
      `SELECT id, url, title, custom_title, enabled, source_type,
              webhook_token_prefix, webhook_token_hash
       FROM feeds
       WHERE webhook_token_hash = ?
         AND source_type = ?
       LIMIT 1`,
    )
    .get(candidateHash, WEBHOOK_SOURCE_TYPE) as WebhookFeedAuthRow | undefined;

  if (!row || typeof row.webhook_token_hash !== 'string') {
    return null;
  }

  const storedBuf = Buffer.from(row.webhook_token_hash, 'hex');
  const candidateBuf = Buffer.from(candidateHash, 'hex');
  if (
    storedBuf.length === 0 ||
    storedBuf.length !== candidateBuf.length ||
    !crypto.timingSafeEqual(storedBuf, candidateBuf)
  ) {
    return null;
  }

  return row;
}

function hasControlChars(value: string, allowWhitespace = false): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (allowWhitespace && (code === 0x09 || code === 0x0a || code === 0x0d)) {
      continue;
    }
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function plainTextToSafeHtml(text: string): string {
  const normalized = text.replace(/\r\n?/g, '\n').trim();
  if (!normalized) return '';
  const paragraphs = normalized.split(/\n{2,}/);
  return paragraphs
    .map((paragraph) => {
      const escaped = escapeHtml(paragraph).replace(/\n/g, '<br>');
      return `<p>${escaped}</p>`;
    })
    .join('\n');
}

export async function readBoundedJsonObject(
  request: Request,
  maxBytes = MAX_WEBHOOK_INGEST_BODY_BYTES,
): Promise<Record<string, unknown>> {
  const contentLengthHeader = request.headers.get('content-length');
  if (contentLengthHeader !== null) {
    const declaredBytes = Number(contentLengthHeader.trim());
    if (Number.isFinite(declaredBytes) && declaredBytes > maxBytes) {
      throw new WebhookIngestError(
        `Request payload exceeds maximum size of ${maxBytes} bytes`,
        413,
      );
    }
  }

  let rawBytes: Uint8Array;
  if (request.body) {
    const reader = request.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new WebhookIngestError(
            `Request payload exceeds maximum size of ${maxBytes} bytes`,
            413,
          );
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    rawBytes = Buffer.concat(chunks, totalBytes);
  } else {
    const buf = new Uint8Array(await request.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      throw new WebhookIngestError(
        `Request payload exceeds maximum size of ${maxBytes} bytes`,
        413,
      );
    }
    rawBytes = buf;
  }

  const text = Buffer.from(rawBytes).toString('utf8').trim();
  if (!text) {
    throw new WebhookIngestError('Request body must be a JSON object', 400);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new WebhookIngestError('Request body must be valid JSON', 400);
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new WebhookIngestError('Request body must be a JSON object', 400);
  }

  return parsed as Record<string, unknown>;
}

function validateSafeHttpItemUrl(rawUrl: unknown): string | null {
  if (rawUrl === undefined || rawUrl === null) {
    return null;
  }
  if (typeof rawUrl !== 'string') {
    throw new WebhookIngestError('url must be a string', 400, 'url');
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return null;
  }
  if (
    trimmed.length > MAX_WEBHOOK_ITEM_URL_LENGTH ||
    hasControlChars(trimmed)
  ) {
    throw new WebhookIngestError(
      'url must be a valid HTTP or HTTPS URL',
      400,
      'url',
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new WebhookIngestError(
      'url must be a valid HTTP or HTTPS URL',
      400,
      'url',
    );
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new WebhookIngestError(
      'url must use http or https scheme',
      400,
      'url',
    );
  }
  if (!parsed.hostname) {
    throw new WebhookIngestError(
      'url must include a valid hostname',
      400,
      'url',
    );
  }
  return redactUrlCredentials(parsed.href);
}

function parsePublishedAt(rawValue: unknown, nowMs: number): Date {
  if (rawValue === undefined || rawValue === null || rawValue === '') {
    return new Date(nowMs);
  }
  if (typeof rawValue === 'number') {
    if (!Number.isFinite(rawValue)) {
      throw new WebhookIngestError(
        'published_at must be a valid ISO date or timestamp',
        400,
        'published_at',
      );
    }
    // Accept both Unix seconds and milliseconds.
    const ms = Math.abs(rawValue) < 1e11 ? rawValue * 1000 : rawValue;
    const date = new Date(ms);
    if (Number.isNaN(date.getTime())) {
      throw new WebhookIngestError(
        'published_at must be a valid ISO date or timestamp',
        400,
        'published_at',
      );
    }
    return date;
  }
  if (typeof rawValue === 'string') {
    const trimmed = rawValue.trim();
    if (!trimmed) {
      return new Date(nowMs);
    }
    const parsedMs = Date.parse(trimmed);
    if (Number.isNaN(parsedMs)) {
      throw new WebhookIngestError(
        'published_at must be a valid ISO date or timestamp',
        400,
        'published_at',
      );
    }
    return new Date(parsedMs);
  }
  throw new WebhookIngestError(
    'published_at must be a valid ISO date or timestamp',
    400,
    'published_at',
  );
}

function parseTags(rawTags: unknown): string[] {
  if (rawTags === undefined || rawTags === null) {
    return [];
  }
  if (!Array.isArray(rawTags)) {
    throw new WebhookIngestError(
      'tags must be an array of strings',
      400,
      'tags',
    );
  }
  if (rawTags.length > MAX_WEBHOOK_ITEM_TAGS) {
    throw new WebhookIngestError(
      `tags may contain at most ${MAX_WEBHOOK_ITEM_TAGS} items`,
      400,
      'tags',
    );
  }
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const entry of rawTags) {
    if (typeof entry !== 'string') {
      throw new WebhookIngestError(
        'tags must be an array of strings',
        400,
        'tags',
      );
    }
    const tag = entry.trim();
    if (!tag) continue;
    if (tag.length > MAX_WEBHOOK_ITEM_TAG_LENGTH || hasControlChars(tag)) {
      throw new WebhookIngestError(
        `Each tag must be at most ${MAX_WEBHOOK_ITEM_TAG_LENGTH} printable characters`,
        400,
        'tags',
      );
    }
    const key = tag.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      normalized.push(tag);
    }
  }
  return normalized;
}

function parseOptionalBoundedString(
  rawValue: unknown,
  field: string,
  maxLength: number,
  allowWhitespace = false,
): string {
  if (rawValue === undefined || rawValue === null) {
    return '';
  }
  if (typeof rawValue !== 'string') {
    throw new WebhookIngestError(`${field} must be a string`, 400, field);
  }
  const value = allowWhitespace ? rawValue : rawValue.trim();
  if (value.length > maxLength) {
    throw new WebhookIngestError(
      `${field} must be at most ${maxLength} characters`,
      400,
      field,
    );
  }
  if (hasControlChars(value, allowWhitespace)) {
    throw new WebhookIngestError(
      `${field} contains invalid control characters`,
      400,
      field,
    );
  }
  return value;
}

export function parseWebhookIngestPayload(
  body: Record<string, unknown>,
  feedId: string,
  nowMs = Date.now(),
): { fetchResult: FetchResult; item: FetchedItem } {
  const title = parseOptionalBoundedString(
    body.title,
    'title',
    MAX_WEBHOOK_ITEM_TITLE_LENGTH,
  );
  if (!title) {
    throw new WebhookIngestError('title is required', 400, 'title');
  }

  const validatedUrl = validateSafeHttpItemUrl(body.url);
  const contentHtml = parseOptionalBoundedString(
    body.content_html,
    'content_html',
    MAX_WEBHOOK_ITEM_CONTENT_LENGTH,
    true,
  );
  const contentText = parseOptionalBoundedString(
    body.content_text,
    'content_text',
    MAX_WEBHOOK_ITEM_CONTENT_LENGTH,
    true,
  );
  const rawSummaryInput = parseOptionalBoundedString(
    body.summary,
    'summary',
    MAX_WEBHOOK_ITEM_SUMMARY_LENGTH,
    true,
  );
  const author = parseOptionalBoundedString(
    body.author,
    'author',
    MAX_WEBHOOK_ITEM_AUTHOR_LENGTH,
  );
  const guidInput = parseOptionalBoundedString(
    body.guid,
    'guid',
    MAX_WEBHOOK_ITEM_GUID_LENGTH,
  );
  const publishedAt = parsePublishedAt(body.published_at, nowMs);
  const tags = parseTags(body.tags);

  const rawContent = contentHtml.trim()
    ? contentHtml
    : contentText.trim()
      ? plainTextToSafeHtml(contentText)
      : '';

  const rawSummary = rawSummaryInput.trim()
    ? rawSummaryInput.trim()
    : contentText.trim()
      ? contentText.trim().slice(0, 500)
      : rawContent
        ? stripHtml(rawContent).slice(0, 500)
        : '';

  const deterministicFallbackHash = crypto
    .createHash('sha256')
    .update(
      JSON.stringify([
        feedId,
        guidInput || null,
        title,
        rawContent || rawSummary,
        body.published_at ?? null,
      ]),
      'utf8',
    )
    .digest('hex')
    .slice(0, 32);

  const effectiveUrl =
    validatedUrl ??
    `${WEBHOOK_FEED_URL_PREFIX}${feedId}/items/${encodeURIComponent(guidInput || deterministicFallbackHash)}`;
  const effectiveGuid =
    guidInput ||
    (validatedUrl ? undefined : `webhook:${deterministicFallbackHash}`);
  const contentBase = validatedUrl ?? '';

  const item = attachLazySanitizedBodies(
    {
      guid: effectiveGuid,
      url: effectiveUrl,
      title,
      author: author || undefined,
      categories: tags,
      publishedAt,
    },
    {
      rawSummary,
      summaryBase: contentBase,
      rawContent,
      contentBase,
    },
  );

  return {
    item,
    fetchResult: {
      success: true,
      items: [item],
    },
  };
}
