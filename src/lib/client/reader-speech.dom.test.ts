import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  fetchWithCsrf: vi.fn(),
  browserReady: false,
  generate: vi.fn(async () => new Blob(['wav'])),
}));
vi.mock('./csrf.ts', () => ({ fetchWithCsrf: mocks.fetchWithCsrf }));
vi.mock('./browser-voice.ts', () => ({
  isBrowserVoiceReady: () => mocks.browserReady,
  generateBrowserSpeech: mocks.generate,
}));

class FakeAudio {
  static last: FakeAudio;
  private listeners = new Map<string, () => void>();
  src: string;
  paused = true;
  ended = false;
  playbackRate = 1;
  defaultPlaybackRate = 1;
  constructor(src: string) {
    this.src = src;
    FakeAudio.last = this;
  }
  play = vi.fn(async () => {
    this.paused = false;
  });
  pause = vi.fn(() => {
    this.paused = true;
  });
  finish() {
    this.ended = true;
    this.paused = true;
    this.listeners.get('ended')?.();
  }
  triggerExternalPause() {
    this.paused = true;
    this.listeners.get('pause')?.();
  }
  addEventListener(type: string, listener: () => void) {
    this.listeners.set(type, listener);
  }
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 5));

function utterance(text: string, lang = 'en') {
  return {
    text,
    lang,
    rate: 1.5,
    onstart: vi.fn(),
    onend: vi.fn(),
    onpause: vi.fn(),
    onerror: vi.fn(),
    onfallback: vi.fn(),
  } as never as import('./reader-speech.ts').ReaderUtterance;
}

describe('reader speech', () => {
  let speech: typeof import('./reader-speech.ts');
  let device: Record<string, ReturnType<typeof vi.fn>>;

  beforeEach(async () => {
    vi.resetModules();
    mocks.browserReady = false;
    mocks.fetchWithCsrf.mockReset();
    mocks.fetchWithCsrf.mockImplementation(async () => new Response('mp3'));
    const stored = new Map<string, string>();
    device = {
      speak: vi.fn(),
      cancel: vi.fn(),
      pause: vi.fn(),
      resume: vi.fn(),
    };
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => stored.set(key, value),
      removeItem: (key: string) => stored.delete(key),
    });
    vi.stubGlobal('navigator', { onLine: true });
    vi.stubGlobal('Audio', FakeAudio);
    vi.stubGlobal('window', { speechSynthesis: device });
    vi.stubGlobal('SpeechSynthesisUtterance', class {});
    speech = await import('./reader-speech.ts');
  });

  afterEach(() => {
    speech.cancelReaderSpeech();
    vi.unstubAllGlobals();
  });

  const useServer = (model = 'kokoro') =>
    speech.configureReaderSpeech({
      available: true,
      defaultEngine: 'server',
      model,
    });

  const sent = () =>
    mocks.fetchWithCsrf.mock.calls.map(
      ([, init]) => JSON.parse(init.body) as { text: string; voice: string },
    );
  const requested = () => sent().map(({ text }) => text);

  it('follows the default, the saved choice, and availability', () => {
    expect(speech.getActiveSpeechEngine()).toBe('device');
    useServer();
    expect(speech.getActiveSpeechEngine()).toBe('server');
    speech.writeStoredSpeechEngine('device');
    expect(speech.getActiveSpeechEngine()).toBe('device');
    speech.writeStoredSpeechEngine('browser');
    expect(speech.getActiveSpeechEngine()).toBe('device');
    mocks.browserReady = true;
    expect(speech.getActiveSpeechEngine()).toBe('browser');
    speech.writeStoredSpeechEngine('');
    vi.stubGlobal('navigator', { onLine: false });
    expect(speech.getActiveSpeechEngine()).toBe('device');
  });

  it('plays server audio at the chosen speed and reports the end', async () => {
    useServer();
    const first = utterance('One.');
    speech.getReaderSpeech()!.speak(first);
    await flush();
    expect(FakeAudio.last.src).toMatch(/^blob:/);
    expect(FakeAudio.last.playbackRate).toBe(1.5);
    expect(first.onstart).toHaveBeenCalledOnce();
    FakeAudio.last.finish();
    expect(first.onend).toHaveBeenCalledOnce();
    expect(device.speak).not.toHaveBeenCalled();
  });

  it('reuses a prepared passage', async () => {
    useServer();
    speech.getReaderSpeech()!.speak(utterance('One.'));
    await speech.prepareReaderSpeech(['One.', 'Next.']);
    speech.getReaderSpeech()!.speak(utterance('Next.'));
    await flush();
    expect(requested()).toEqual(['One.', 'Next.']);
  });

  it('generates the whole article in order, one passage at a time', async () => {
    useServer();
    let active = 0;
    let mostActive = 0;
    mocks.fetchWithCsrf.mockImplementation(async () => {
      mostActive = Math.max(mostActive, ++active);
      await new Promise((resolve) => setTimeout(resolve, 1));
      active -= 1;
      return new Response('mp3');
    });
    const texts = Array.from({ length: 30 }, (_, index) => `Part ${index}.`);
    speech.getReaderSpeech()!.speak(utterance(texts[0]));
    await speech.prepareReaderSpeech(texts);
    expect(requested()).toEqual(texts);
    expect(mostActive).toBe(1);
  });

  it('stops generating the article when playback stops', async () => {
    useServer();
    speech.getReaderSpeech()!.speak(utterance('One.'));
    const run = speech.prepareReaderSpeech(['One.', 'Two.', 'Three.']);
    speech.cancelReaderSpeech();
    await run;
    expect(requested()).toEqual(['One.']);
  });

  it('does not generate articles that the device voice reads', async () => {
    useServer();
    speech.getReaderSpeech()!.speak(utterance('Bonjour.', 'fr'));
    await speech.prepareReaderSpeech(['Bonjour.', 'Merci.']);
    expect(mocks.fetchWithCsrf).not.toHaveBeenCalled();
  });

  it('sends the chosen voice only to models that have it', async () => {
    useServer();
    speech.writeStoredEnhancedVoice('bf_emma');
    speech.getReaderSpeech()!.speak(utterance('One.'));
    useServer('tts-1');
    speech.getReaderSpeech()!.speak(utterance('One.'));
    await flush();
    expect(sent().map(({ voice }) => voice)).toEqual(['bf_emma', '']);
  });

  it('keeps sentences whole when making short passages', async () => {
    const { splitTextIntoSpeechChunks } =
      await import('#lib/utils/reader-tts.ts');
    const long = `This ${'very '.repeat(50)}long sentence stays whole.`;
    expect(
      splitTextIntoSpeechChunks(`Short one. Short two. ${long} End.`, 400, 160),
    ).toEqual(['Short one. Short two.', long, 'End.']);
  });

  it('stays paused when audio arrives after pausing', async () => {
    useServer();
    const item = utterance('Slow.');
    const synth = speech.getReaderSpeech()!;
    synth.speak(item);
    synth.pause();
    await flush();
    expect(item.onstart).not.toHaveBeenCalled();
    synth.resume();
    await flush();
    expect(item.onstart).toHaveBeenCalledOnce();
  });

  it('never plays a passage that was cancelled while loading', async () => {
    useServer();
    const item = utterance('Gone.');
    speech.getReaderSpeech()!.speak(item);
    speech.cancelReaderSpeech();
    await flush();
    expect(item.onstart).not.toHaveBeenCalled();
    expect(FakeAudio.last.src).toMatch(/^data:/);
  });

  it('keeps controlling the audio after going offline', async () => {
    useServer();
    speech.getReaderSpeech()!.speak(utterance('Playing.'));
    await flush();
    vi.stubGlobal('navigator', { onLine: false });
    speech.getReaderSpeech()!.pause();
    expect(FakeAudio.last.paused).toBe(true);
    expect(device.pause).not.toHaveBeenCalled();
  });

  it('falls back to the device voice and stops retrying for a while', async () => {
    useServer();
    mocks.fetchWithCsrf.mockImplementation(
      async () => new Response('', { status: 502 }),
    );
    const first = utterance('One.');
    speech.getReaderSpeech()!.speak(first);
    await flush();
    expect(first.onfallback).toHaveBeenCalledOnce();
    expect(device.speak).toHaveBeenCalledWith(first);
    speech.getReaderSpeech()!.speak(utterance('Two.'));
    expect(device.speak).toHaveBeenCalledTimes(2);
    expect(mocks.fetchWithCsrf).toHaveBeenCalledOnce();
  });

  it('reads other languages with the device voice on English-only models', async () => {
    useServer();
    speech.getReaderSpeech()!.speak(utterance('Bonjour.', 'fr-FR'));
    expect(device.speak).toHaveBeenCalledOnce();
    useServer('gpt-4o-mini-tts');
    speech.getReaderSpeech()!.speak(utterance('Bonjour.', 'fr-FR'));
    await flush();
    expect(mocks.fetchWithCsrf).toHaveBeenCalledOnce();
  });

  it('cancels prepareReaderSpeech on pause and restarts it on resume', async () => {
    useServer();
    let resolveFirst!: (response: Response) => void;
    mocks.fetchWithCsrf.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          resolveFirst = resolve;
        }),
    );
    const synth = speech.getReaderSpeech()!;
    synth.speak(utterance('One.'));
    const run = speech.prepareReaderSpeech(['One.', 'Two.', 'Three.']);
    synth.pause();
    resolveFirst(new Response('mp3'));
    await run;
    await flush();
    expect(requested()).toEqual(['One.']);

    synth.resume();
    await flush();
    expect(requested()).toEqual(['One.', 'Two.', 'Three.']);
  });

  it('cancels prepareReaderSpeech on external audio pause events and resumes cleanly', async () => {
    useServer();
    let resolveSecond!: (response: Response) => void;
    mocks.fetchWithCsrf
      .mockImplementationOnce(async () => new Response('mp3'))
      .mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            resolveSecond = resolve;
          }),
      );
    const first = utterance('One.');
    const synth = speech.getReaderSpeech()!;
    synth.speak(first);
    await flush();
    const run = speech.prepareReaderSpeech(['One.', 'Two.', 'Three.']);
    await flush();
    FakeAudio.last.triggerExternalPause();
    expect(first.onpause).toHaveBeenCalledOnce();
    resolveSecond(new Response('mp3'));
    await run;
    await flush();
    expect(requested()).toEqual(['One.', 'Two.']);

    synth.resume();
    await flush();
    expect(requested()).toEqual(['One.', 'Two.', 'Three.']);
  });

  it('clears saved preparation passages when cancelled after pausing', async () => {
    useServer();
    let resolveFirst!: (response: Response) => void;
    mocks.fetchWithCsrf.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          resolveFirst = resolve;
        }),
    );
    const synth = speech.getReaderSpeech()!;
    synth.speak(utterance('One.'));
    const run = speech.prepareReaderSpeech(['One.', 'Two.', 'Three.']);
    synth.pause();
    speech.cancelReaderSpeech();
    resolveFirst(new Response('mp3'));
    await run;
    synth.resume();
    await flush();
    expect(requested()).toEqual(['One.']);
  });
});

describe('browser voice caching', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('warms the selected Kokoro voice in downloadBrowserVoice', async () => {
    vi.resetModules();
    const sentMessages: Array<{ type: string; voice?: string; text?: string }> =
      [];
    class FakeWorker {
      onmessage: ((event: MessageEvent) => void) | null = null;
      onerror: (() => void) | null = null;
      postMessage(data: {
        id: number;
        type: string;
        voice?: string;
        text?: string;
      }) {
        sentMessages.push(data);
        queueMicrotask(() => {
          this.onmessage?.({
            data:
              data.type === 'generate'
                ? { id: data.id, type: 'done', seconds: 2 }
                : { id: data.id, type: 'done' },
          } as MessageEvent);
        });
      }
      terminate = vi.fn();
    }
    const stored = new Map<string, string>();
    vi.stubGlobal('Worker', FakeWorker);
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => stored.set(key, value),
      removeItem: (key: string) => stored.delete(key),
    });

    const browserVoice =
      await vi.importActual<typeof import('./browser-voice.ts')>(
        './browser-voice.ts',
      );
    await browserVoice.downloadBrowserVoice('webgpu', vi.fn(), 'bf_emma');
    expect(
      sentMessages
        .filter((msg) => msg.type === 'generate')
        .map((msg) => msg.voice),
    ).toEqual(['bf_emma', 'bf_emma']);

    sentMessages.length = 0;
    await browserVoice.downloadBrowserVoice('webgpu', vi.fn());
    expect(
      sentMessages
        .filter((msg) => msg.type === 'generate')
        .map((msg) => msg.voice),
    ).toEqual(['af_heart', 'af_heart']);
  });

  it('checks kokoro-voices Cache Storage entries with isBrowserVoiceCached', async () => {
    const entries = new Map<string, Response>([
      [
        'https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX/resolve/main/voices/bf_emma.bin',
        new Response('bin'),
      ],
    ]);
    vi.stubGlobal('caches', {
      has: vi.fn(async (name: string) => name === 'kokoro-voices'),
      open: vi.fn(async () => ({
        match: vi.fn(async (url: string) => entries.get(url)),
      })),
    });

    const browserVoice =
      await vi.importActual<typeof import('./browser-voice.ts')>(
        './browser-voice.ts',
      );
    await expect(browserVoice.isBrowserVoiceCached('bf_emma')).resolves.toBe(
      true,
    );
    await expect(browserVoice.isBrowserVoiceCached('bm_george')).resolves.toBe(
      false,
    );
    await expect(browserVoice.isBrowserVoiceCached()).resolves.toBe(false);

    entries.set(
      'https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX/resolve/main/voices/af_heart.bin',
      new Response('bin'),
    );
    await expect(browserVoice.isBrowserVoiceCached()).resolves.toBe(true);
  });
});
