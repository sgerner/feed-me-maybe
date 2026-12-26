import { existsSync, readdirSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDb, type TestDbHandle } from '#lib/server/db/test-db.ts';
import {
  getPublicSpeechConfig,
  getSpeechServerInfo,
  saveSpeechConfig,
  synthesizeSpeech,
} from './speech.ts';
import { POST } from '../../routes/api/speech/+server.ts';
import { POST as saveConfig } from '../../routes/api/speech/config/+server.ts';

type Seen = { url?: string; authorization?: string; body: unknown };

describe('speech server', () => {
  let testDb: TestDbHandle;
  let server: Server;
  let baseUrl: string;
  let seen: Seen[];
  let reply: { status: number; type: string; body: string };

  beforeEach(async () => {
    vi.stubEnv('APP_SECRET', 'speech-test-secret-of-at-least-32-chars');
    vi.stubEnv('TTS_BASE_URL', '');
    testDb = createTestDb('feed-me-maybe-speech-');
    seen = [];
    reply = { status: 200, type: 'audio/mpeg', body: 'audio-bytes' };
    server = createServer((request, response) => {
      let raw = '';
      request.on('data', (chunk) => (raw += chunk));
      request.on('end', () => {
        seen.push({
          url: request.url,
          authorization: request.headers.authorization,
          body: JSON.parse(raw),
        });
        response.writeHead(reply.status, { 'Content-Type': reply.type });
        response.end(reply.body);
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  });

  afterEach(async () => {
    await new Promise((resolve) => server.close(resolve));
    testDb.cleanup();
    vi.unstubAllEnvs();
  });

  const save = (overrides: Record<string, unknown> = {}) =>
    saveSpeechConfig({
      defaultEngine: 'server',
      baseUrl,
      model: 'kokoro',
      voice: 'af_heart',
      ...overrides,
    });

  it('uses the device voice until a server is configured', async () => {
    expect(getSpeechServerInfo()).toEqual({
      available: false,
      defaultEngine: 'device',
      model: 'kokoro',
    });
    await expect(synthesizeSpeech('Hi')).rejects.toMatchObject({ status: 409 });
  });

  it('defaults to the operator server when TTS_BASE_URL is set', () => {
    vi.stubEnv('TTS_BASE_URL', 'http://srv-captain--kokoro:8880/v1/');
    expect(getSpeechServerInfo()).toMatchObject({
      available: true,
      defaultEngine: 'server',
    });
    expect(
      save({ baseUrl: 'http://srv-captain--kokoro:8880/v1' }).baseUrl,
    ).toBe('http://srv-captain--kokoro:8880/v1');
  });

  it('rejects private and unencrypted addresses the operator did not set', () => {
    for (const address of [
      'http://10.0.0.5:8880/v1',
      'http://169.254.169.254/v1',
      'http://example.com/v1',
      'file:///etc/passwd',
    ]) {
      expect(() => save({ baseUrl: address }), address).toThrow();
    }
  });

  it('requests speech once and then serves it from the cache', async () => {
    save({ apiKey: 'secret-key' });
    const [first, second] = await Promise.all([
      synthesizeSpeech('Hello.'),
      synthesizeSpeech('Hello.'),
    ]);
    const third = await synthesizeSpeech('Hello.');
    for (const audio of [first, second, third]) {
      expect(audio.toString()).toBe('audio-bytes');
    }
    expect(seen).toEqual([
      {
        url: '/v1/audio/speech',
        authorization: 'Bearer secret-key',
        body: {
          model: 'kokoro',
          voice: 'af_heart',
          input: 'Hello.',
          response_format: 'mp3',
        },
      },
    ]);
    expect(readdirSync(join(testDb.dir, 'speech-cache'))).toHaveLength(1);
  });

  it('uses a chosen voice, caches it separately, and rejects unknown ones', async () => {
    save();
    await synthesizeSpeech('Hello.');
    await synthesizeSpeech('Hello.', 'bm_george');
    expect(seen.map(({ body }) => (body as { voice: string }).voice)).toEqual([
      'af_heart',
      'bm_george',
    ]);
    await expect(synthesizeSpeech('Hello.', 'alloy')).rejects.toMatchObject({
      status: 400,
    });
  });

  it('encrypts the key, hides it, and drops it when the address changes', () => {
    save({ apiKey: 'secret-key' });
    const row = testDb.db
      .prepare("SELECT value FROM app_settings WHERE key = 'speech_config'")
      .get() as { value: string };
    expect(row.value).not.toContain('secret-key');
    expect(JSON.stringify(getPublicSpeechConfig())).not.toContain('v1:');
    expect(save().hasApiKey).toBe(true);
    expect(save({ baseUrl: 'https://example.com/v1' }).hasApiKey).toBe(false);
  });

  it.each([
    [{ status: 401, type: 'application/json', body: '{}' }],
    [{ status: 200, type: 'application/json', body: '{"error":"x"}' }],
    [{ status: 200, type: 'audio/mpeg', body: '' }],
    [{ status: 302, type: 'audio/mpeg', body: 'x' }],
  ])('does not cache a bad reply: %j', async (badReply) => {
    save();
    reply = badReply;
    await expect(synthesizeSpeech('Bad.')).rejects.toMatchObject({
      status: 502,
    });
    expect(existsSync(join(testDb.dir, 'speech-cache'))).toBe(false);
    reply = { status: 200, type: 'audio/mpeg', body: 'recovered' };
    expect((await synthesizeSpeech('Bad.')).toString()).toBe('recovered');
  });

  const call = (handler: unknown, body: unknown, sessionId?: string) =>
    (handler as (event: unknown) => Promise<Response>)({
      locals: { sessionId },
      request: new Request('http://localhost/api/speech', {
        method: 'POST',
        body: JSON.stringify(body),
      }),
    });

  it('protects both routes and validates their input', async () => {
    expect((await call(POST, { text: 'Hi' })).status).toBe(401);
    expect((await call(saveConfig, {})).status).toBe(401);
    expect((await call(POST, { text: ' ' }, 's')).status).toBe(400);
    expect((await call(POST, { text: 'a'.repeat(2001) }, 's')).status).toBe(
      400,
    );
    expect((await call(saveConfig, { defaultEngine: 'x' }, 's')).status).toBe(
      400,
    );
    save();
    const response = await call(POST, { text: 'Hi' }, 's');
    expect(response.headers.get('content-type')).toBe('audio/mpeg');
    expect(await response.text()).toBe('audio-bytes');
  });
});
