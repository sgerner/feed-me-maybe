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

  const useServer = (englishOnly = true) =>
    speech.configureReaderSpeech({
      available: true,
      defaultEngine: 'server',
      englishOnly,
    });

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
    speech.prepareReaderSpeech('Next.');
    speech.getReaderSpeech()!.speak(utterance('Next.'));
    await flush();
    expect(mocks.fetchWithCsrf).toHaveBeenCalledOnce();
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
    useServer(false);
    speech.getReaderSpeech()!.speak(utterance('Bonjour.', 'fr-FR'));
    await flush();
    expect(mocks.fetchWithCsrf).toHaveBeenCalledOnce();
  });
});
