import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import { getDb } from '#lib/server/db/index.ts';
import type { ReadTokenScope } from '#lib/syndication.ts';

export type { ReadTokenScope };

export const TOKEN_SECRET_PREFIX = 'fmm_';
const TOKEN_RANDOM_BYTES = 24;
const TOKEN_STORED_PREFIX_LENGTH = 12;
const MAX_TOKEN_SECRET_LENGTH = 256;
const MAX_TOKEN_NAME_LENGTH = 120;

export const PRIVATE_NO_STORE_CACHE_CONTROL = 'private, no-store';
export const NO_REFERRER_POLICY = 'no-referrer';

const ALLOWLISTED_READ_API_PATHS = new Set<string>([
  '/api/articles',
  '/api/search',
  '/api/searches',
  '/api/digest',
]);

export type ReadTokenField = 'name' | 'scope';

export class ReadTokenError extends Error {
  status: number;
  field?: ReadTokenField;

  constructor(message: string, status = 400, field?: ReadTokenField) {
    super(message);
    this.name = 'ReadTokenError';
    this.status = status;
    this.field = field;
  }
}

export interface PublicReadToken {
  id: string;
  userId: string;
  name: string;
  tokenPrefix: string;
  scope: ReadTokenScope;
  lastUsedAt: number | null;
  createdAt: number;
}

export interface ValidatedReadToken extends PublicReadToken {
  source: 'bearer' | 'header' | 'query';
}

type ReadTokenRow = {
  id: string;
  user_id: string;
  name: string;
  token_prefix: string;
  token_hash?: string;
  scope: string;
  last_used_at: number | null;
  created_at: number;
};

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export function normalizeReadTokenName(rawName: unknown): string {
  if (typeof rawName !== 'string') {
    throw new ReadTokenError('name must be a string', 400, 'name');
  }
  const normalized = rawName.trim();
  if (
    !normalized ||
    normalized.length > MAX_TOKEN_NAME_LENGTH ||
    hasControlChars(normalized)
  ) {
    throw new ReadTokenError(
      `name must be between 1 and ${MAX_TOKEN_NAME_LENGTH} printable characters`,
      400,
      'name',
    );
  }
  return normalized;
}

export function normalizeReadTokenScope(rawScope: unknown): ReadTokenScope {
  if (rawScope === undefined) {
    return 'feeds';
  }
  if (rawScope === 'feeds' || rawScope === 'api') {
    return rawScope;
  }
  throw new ReadTokenError('scope must be feeds or api', 400, 'scope');
}

export function hashReadTokenSecret(secret: string): string {
  return crypto.createHash('sha256').update(secret, 'utf8').digest('hex');
}

function toPublicReadToken(row: ReadTokenRow): PublicReadToken {
  const scope: ReadTokenScope = row.scope === 'api' ? 'api' : 'feeds';
  return {
    id: row.id,
    userId: row.user_id || 'admin',
    name: row.name,
    tokenPrefix: row.token_prefix,
    scope,
    lastUsedAt:
      typeof row.last_used_at === 'number' && Number.isFinite(row.last_used_at)
        ? row.last_used_at
        : null,
    createdAt: Number(row.created_at),
  };
}

export function createReadToken(
  input: {
    name: unknown;
    scope?: unknown;
    userId?: string;
    nowMs?: number;
  },
  db: Database.Database = getDb(),
): { token: PublicReadToken; secret: string } {
  const name = normalizeReadTokenName(input.name);
  const scope = normalizeReadTokenScope(input.scope);
  const userId = (input.userId ?? 'admin').trim() || 'admin';
  const nowMs = input.nowMs ?? Date.now();
  const id = crypto.randomUUID();
  const secret = `${TOKEN_SECRET_PREFIX}${crypto.randomBytes(TOKEN_RANDOM_BYTES).toString('base64url')}`;
  const tokenPrefix = secret.slice(0, TOKEN_STORED_PREFIX_LENGTH);
  const tokenHash = hashReadTokenSecret(secret);

  db.prepare(
    `INSERT INTO read_tokens (
      id, user_id, name, token_prefix, token_hash, scope, last_used_at, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?)`,
  ).run(id, userId, name, tokenPrefix, tokenHash, scope, nowMs);

  return {
    token: {
      id,
      userId,
      name,
      tokenPrefix,
      scope,
      lastUsedAt: null,
      createdAt: nowMs,
    },
    secret,
  };
}

export function listReadTokens(
  db: Database.Database = getDb(),
): PublicReadToken[] {
  const rows = db
    .prepare(
      `SELECT id, user_id, name, token_prefix, scope, last_used_at, created_at
       FROM read_tokens
       ORDER BY created_at DESC, id DESC`,
    )
    .all() as ReadTokenRow[];
  return rows.map(toPublicReadToken);
}

export function revokeReadToken(
  id: string,
  db: Database.Database = getDb(),
): boolean {
  const trimmed = id.trim();
  if (!trimmed) return false;
  const result = db
    .prepare('DELETE FROM read_tokens WHERE id = ?')
    .run(trimmed);
  return result.changes > 0;
}

function isWellFormedTokenCandidate(secret: string): boolean {
  if (
    !secret ||
    secret.length < TOKEN_STORED_PREFIX_LENGTH ||
    secret.length > MAX_TOKEN_SECRET_LENGTH
  ) {
    return false;
  }
  return /^fmm_[A-Za-z0-9_-]+$/.test(secret);
}

export function validateReadToken(
  rawSecret: string,
  options: {
    source?: 'bearer' | 'header' | 'query';
    touchLastUsed?: boolean;
    nowMs?: number;
    db?: Database.Database;
  } = {},
): ValidatedReadToken | null {
  const secret = rawSecret.trim();
  if (!isWellFormedTokenCandidate(secret)) {
    return null;
  }

  const db = options.db ?? getDb();
  const candidateHash = hashReadTokenSecret(secret);
  const row = db
    .prepare(
      `SELECT id, user_id, name, token_prefix, token_hash, scope, last_used_at, created_at
       FROM read_tokens
       WHERE token_hash = ?`,
    )
    .get(candidateHash) as ReadTokenRow | undefined;

  if (!row || typeof row.token_hash !== 'string') {
    return null;
  }

  const storedBuf = Buffer.from(row.token_hash, 'hex');
  const candidateBuf = Buffer.from(candidateHash, 'hex');
  if (
    storedBuf.length === 0 ||
    storedBuf.length !== candidateBuf.length ||
    !crypto.timingSafeEqual(storedBuf, candidateBuf)
  ) {
    return null;
  }

  const nowMs = options.nowMs ?? Date.now();
  let lastUsedAt = row.last_used_at;
  if (options.touchLastUsed !== false) {
    db.prepare('UPDATE read_tokens SET last_used_at = ? WHERE id = ?').run(
      nowMs,
      row.id,
    );
    lastUsedAt = nowMs;
  }

  return {
    ...toPublicReadToken({ ...row, last_used_at: lastUsedAt }),
    source: options.source ?? 'header',
  };
}

export type ExtractedTokenCredentials =
  | { kind: 'none' }
  | { kind: 'invalid' }
  | {
      kind: 'present';
      secret: string;
      source: 'bearer' | 'header' | 'query';
      usedQueryParam: boolean;
    };

export function extractRequestTokenCredentials(
  request: Request,
  url: URL,
): ExtractedTokenCredentials {
  const rawAuthHeader = request.headers.get('authorization');
  const rawXAuthHeader = request.headers.get('x-auth-token');
  const hasQueryToken = url.searchParams.has('token');
  const rawQueryToken = url.searchParams.get('token');

  if (rawAuthHeader === null && rawXAuthHeader === null && !hasQueryToken) {
    return { kind: 'none' };
  }

  let bearerSecret: string | null = null;
  if (rawAuthHeader !== null) {
    const trimmedAuth = rawAuthHeader.trim();
    const match = /^Bearer\s+(\S+)$/i.exec(trimmedAuth);
    if (!match || !match[1]) {
      return { kind: 'invalid' };
    }
    bearerSecret = match[1].trim();
  }

  let xAuthSecret: string | null = null;
  if (rawXAuthHeader !== null) {
    const trimmedXAuth = rawXAuthHeader.trim();
    if (!trimmedXAuth || /\s/.test(trimmedXAuth)) {
      return { kind: 'invalid' };
    }
    xAuthSecret = trimmedXAuth;
  }

  if (
    bearerSecret !== null &&
    xAuthSecret !== null &&
    bearerSecret !== xAuthSecret
  ) {
    return { kind: 'invalid' };
  }

  const headerSecret = bearerSecret ?? xAuthSecret;
  const headerSource: 'bearer' | 'header' =
    bearerSecret !== null ? 'bearer' : 'header';

  let querySecret: string | null = null;
  if (hasQueryToken) {
    const trimmedQuery = (rawQueryToken ?? '').trim();
    if (!trimmedQuery || /\s/.test(trimmedQuery)) {
      return { kind: 'invalid' };
    }
    querySecret = trimmedQuery;
  }

  if (
    headerSecret !== null &&
    querySecret !== null &&
    headerSecret !== querySecret
  ) {
    return { kind: 'invalid' };
  }

  if (querySecret !== null) {
    return {
      kind: 'present',
      secret: querySecret,
      source: headerSecret !== null ? headerSource : 'query',
      usedQueryParam: true,
    };
  }

  return {
    kind: 'present',
    secret: headerSecret!,
    source: headerSource,
    usedQueryParam: false,
  };
}

export function isSyndicationRoute(pathname: string): boolean {
  return pathname === '/syndication' || pathname.startsWith('/syndication/');
}

export function isAllowlistedReadApiRoute(pathname: string): boolean {
  return ALLOWLISTED_READ_API_PATHS.has(pathname);
}

export function isReadOnlyHttpMethod(method: string): boolean {
  return method === 'GET' || method === 'HEAD';
}

export function hasReadApiAuth(locals: {
  sessionId?: string;
  readToken?: ValidatedReadToken;
}): boolean {
  if (locals.readToken) {
    return locals.readToken.scope === 'api';
  }
  return Boolean(locals.sessionId);
}

export function hasSyndicationAuth(locals: {
  sessionId?: string;
  readToken?: ValidatedReadToken;
}): boolean {
  if (locals.readToken) {
    return (
      locals.readToken.scope === 'feeds' || locals.readToken.scope === 'api'
    );
  }
  return Boolean(locals.sessionId);
}

export function applyPrivateTokenHeaders(response: Response): Response {
  try {
    response.headers.set('Cache-Control', PRIVATE_NO_STORE_CACHE_CONTROL);
    response.headers.set('Referrer-Policy', NO_REFERRER_POLICY);
    return response;
  } catch {
    const headers = new Headers(response.headers);
    headers.set('Cache-Control', PRIVATE_NO_STORE_CACHE_CONTROL);
    headers.set('Referrer-Policy', NO_REFERRER_POLICY);
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }
}
