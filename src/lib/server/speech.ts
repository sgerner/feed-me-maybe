import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  protectSecretEnvelope,
  revealSecretEnvelope,
} from '#lib/server/ai/crypto.ts';
import { redactBoundedSecrets } from '#lib/server/ai/redact.ts';
import { getDb } from '#lib/server/db/index.ts';
import { readPrivateEnv } from '#lib/server/env.ts';
import {
  fetchSafe,
  isLoopbackUrl,
  validatePublicUrl,
} from '#lib/server/network.ts';
import { findSpeechVoice, type SpeechServerInfo } from '#lib/speech-engine.ts';

const SPEECH_CONFIG_SETTING = 'speech_config';
const SPEECH_TIMEOUT_MS = 90_000;
const MAX_AUDIO_BYTES = 20 * 1024 * 1024;
const MAX_CACHE_BYTES = 256 * 1024 * 1024;

export const DEFAULT_SPEECH_MODEL = 'kokoro';
export const DEFAULT_SPEECH_VOICE = 'af_heart';

type SpeechConfig = {
  defaultEngine: 'device' | 'server';
  baseUrl: string;
  model: string;
  voice: string;
  /** Encrypted with APP_SECRET. */
  apiKey: string;
};

export type PublicSpeechConfig = Omit<SpeechConfig, 'apiKey'> & {
  hasApiKey: boolean;
  /** Address supplied by the operator through TTS_BASE_URL. */
  managedBaseUrl: string;
};

export class SpeechError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

function normalizeBaseUrl(value: string): string {
  return value.trim().replace(/\/+$/, '');
}

function getManagedBaseUrl(): string {
  return normalizeBaseUrl(readPrivateEnv('TTS_BASE_URL') ?? '');
}

function readConfig(): SpeechConfig {
  const managedBaseUrl = getManagedBaseUrl();
  const defaults: SpeechConfig = {
    defaultEngine: managedBaseUrl ? 'server' : 'device',
    baseUrl: managedBaseUrl,
    model: DEFAULT_SPEECH_MODEL,
    voice: DEFAULT_SPEECH_VOICE,
    apiKey: '',
  };
  const row = getDb()
    .prepare('SELECT value FROM app_settings WHERE key = ?')
    .get(SPEECH_CONFIG_SETTING) as { value: string } | undefined;
  if (!row) return defaults;
  try {
    return { ...defaults, ...(JSON.parse(row.value) as SpeechConfig) };
  } catch {
    return defaults;
  }
}

export function getPublicSpeechConfig(): PublicSpeechConfig {
  const { apiKey, ...config } = readConfig();
  return {
    ...config,
    hasApiKey: Boolean(apiKey),
    managedBaseUrl: getManagedBaseUrl(),
  };
}

export function getSpeechServerInfo(): SpeechServerInfo {
  const config = readConfig();
  return {
    available: Boolean(config.baseUrl),
    defaultEngine: config.baseUrl ? config.defaultEngine : 'device',
    model: config.model,
  };
}

function readField(
  input: Record<string, unknown>,
  key: string,
  maxLength: number,
): string {
  const value = input[key] ?? '';
  if (typeof value !== 'string' || value.trim().length > maxLength) {
    throw new SpeechError(`Enter a valid ${key}.`, 400);
  }
  return value.trim();
}

function assertAllowedBaseUrl(baseUrl: string): void {
  // The operator's own address may be private, e.g. a neighbouring container.
  if (baseUrl === getManagedBaseUrl() || isLoopbackUrl(baseUrl)) return;
  let url: URL;
  try {
    url = validatePublicUrl(baseUrl);
  } catch {
    throw new SpeechError(
      'Enter a public https:// address. For a private server, set TTS_BASE_URL.',
      400,
    );
  }
  if (url.protocol !== 'https:') {
    throw new SpeechError('The speech server address must use https://.', 400);
  }
}

export function saveSpeechConfig(
  input: Record<string, unknown>,
): PublicSpeechConfig {
  const { defaultEngine } = input;
  if (defaultEngine !== 'device' && defaultEngine !== 'server') {
    throw new SpeechError('Choose a default voice.', 400);
  }
  const baseUrl = normalizeBaseUrl(readField(input, 'baseUrl', 2048));
  const model = readField(input, 'model', 200);
  const voice = readField(input, 'voice', 200);
  const newKey = readField(input, 'apiKey', 4096);
  if (baseUrl) {
    assertAllowedBaseUrl(baseUrl);
    if (!model || !voice) {
      throw new SpeechError('Enter a model and a voice.', 400);
    }
  } else if (defaultEngine === 'server') {
    throw new SpeechError('Enter a speech server address first.', 400);
  }

  const previous = readConfig();
  // Never send a saved key to a different server.
  const keepKey = previous.baseUrl === baseUrl && input.clearApiKey !== true;
  let apiKey = keepKey ? previous.apiKey : '';
  if (newKey) {
    try {
      apiKey = protectSecretEnvelope(newKey);
    } catch {
      throw new SpeechError(
        'Set APP_SECRET (32+ characters) before saving an API key.',
        400,
      );
    }
  }

  const config: SpeechConfig = {
    defaultEngine,
    baseUrl,
    model: model || DEFAULT_SPEECH_MODEL,
    voice: voice || DEFAULT_SPEECH_VOICE,
    apiKey,
  };
  getDb()
    .prepare(
      `INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE
       SET value = excluded.value, updated_at = excluded.updated_at`,
    )
    .run(SPEECH_CONFIG_SETTING, JSON.stringify(config), Date.now());
  return getPublicSpeechConfig();
}

function getCacheDir(): string {
  const dbPath = readPrivateEnv('DATABASE_URL') || './data/feed-me-maybe.db';
  return path.join(path.dirname(dbPath), 'speech-cache');
}

async function pruneCache(dir: string): Promise<void> {
  const files = await Promise.all(
    (await fs.readdir(dir)).map(async (name) => {
      const file = path.join(dir, name);
      const stat = await fs.stat(file);
      return { file, size: stat.size, usedAt: stat.mtimeMs };
    }),
  );
  let total = files.reduce((sum, { size }) => sum + size, 0);
  files.sort((a, b) => a.usedAt - b.usedAt);
  for (const { file, size } of files) {
    if (total <= MAX_CACHE_BYTES) break;
    await fs.rm(file, { force: true });
    total -= size;
  }
}

async function writeCache(file: string, audio: Buffer): Promise<void> {
  const dir = path.dirname(file);
  await fs.mkdir(dir, { recursive: true });
  const partial = `${file}.${crypto.randomUUID()}.tmp`;
  await fs.writeFile(partial, audio);
  await fs.rename(partial, file);
  await pruneCache(dir);
}

async function readAudio(response: Response): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  if (response.body) {
    const reader = response.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_AUDIO_BYTES) {
        await reader.cancel();
        throw new SpeechError('The speech server sent too much audio.', 502);
      }
      chunks.push(value);
    }
  }
  if (total === 0) {
    throw new SpeechError('The speech server sent no audio.', 502);
  }
  return Buffer.concat(chunks);
}

async function requestSpeech(
  config: SpeechConfig,
  text: string,
): Promise<Buffer> {
  assertAllowedBaseUrl(config.baseUrl);
  const apiKey = revealSecretEnvelope(config.apiKey);
  if (config.apiKey && !apiKey) {
    throw new SpeechError(
      'The saved speech API key is unreadable. Enter it again in Settings.',
      502,
    );
  }
  const url = `${config.baseUrl}/audio/speech`;
  const init: RequestInit = {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
    },
    body: JSON.stringify({
      model: config.model,
      voice: config.voice,
      input: text,
      response_format: 'mp3',
    }),
    signal: AbortSignal.timeout(SPEECH_TIMEOUT_MS),
  };
  try {
    const response =
      config.baseUrl === getManagedBaseUrl()
        ? await fetch(url, { ...init, redirect: 'error' })
        : (
            await fetchSafe(url, init, {
              allowLoopback: isLoopbackUrl(config.baseUrl),
              maxBytes: MAX_AUDIO_BYTES,
              maxRedirects: 0,
            })
          ).response;
    const contentType = response.headers.get('content-type') ?? '';
    if (!response.ok || /json|text\//i.test(contentType)) {
      await response.body?.cancel();
      throw new SpeechError(
        response.ok
          ? 'The speech server did not return audio.'
          : `The speech server returned HTTP ${response.status}.`,
        502,
      );
    }
    return await readAudio(response);
  } catch (error) {
    if (error instanceof SpeechError) throw error;
    const timedOut = error instanceof Error && error.name === 'TimeoutError';
    const detail = error instanceof Error ? error.message : 'Unknown error';
    throw new SpeechError(
      timedOut
        ? 'The speech server took too long to respond.'
        : `Could not reach the speech server: ${redactBoundedSecrets(detail, 200, [apiKey])}`,
      502,
    );
  }
}

const inFlight = new Map<string, Promise<Buffer>>();

async function loadOrRequestSpeech(
  config: SpeechConfig,
  text: string,
  file: string,
): Promise<Buffer> {
  try {
    const cached = await fs.readFile(file);
    const now = new Date();
    await fs.utimes(file, now, now).catch(() => {});
    return cached;
  } catch {
    // Not generated yet.
  }
  const audio = await requestSpeech(config, text);
  // A full or read-only disk must not stop playback.
  await writeCache(file, audio).catch(() => {});
  return audio;
}

export async function synthesizeSpeech(
  text: string,
  voice = '',
): Promise<Buffer> {
  const config = readConfig();
  if (!config.baseUrl) {
    throw new SpeechError('No speech server is configured.', 409);
  }
  if (voice) {
    if (!findSpeechVoice(config.model, voice)) {
      throw new SpeechError('Unknown voice.', 400);
    }
    config.voice = voice;
  }
  const key = crypto
    .createHash('sha256')
    .update(JSON.stringify([config.baseUrl, config.model, config.voice, text]))
    .digest('hex');
  const existing = inFlight.get(key);
  if (existing) return existing;
  const file = path.join(getCacheDir(), `${key}.mp3`);
  const pending = loadOrRequestSpeech(config, text, file).finally(() => {
    inFlight.delete(key);
  });
  inFlight.set(key, pending);
  return pending;
}
