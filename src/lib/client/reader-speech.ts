import { generateBrowserSpeech, isBrowserVoiceReady } from './browser-voice.ts';
import { fetchWithCsrf } from './csrf.ts';
import {
  ENHANCED_SPEECH_CHUNK_LENGTH,
  isEnglishSpeechLang,
  isSpeechEngine,
  type SpeechEngine,
  type SpeechServerInfo,
} from '#lib/speech-engine.ts';
import {
  cancelSpeechSynthesisSafely,
  MAX_SPEECH_CHUNK_LENGTH,
} from '#lib/utils/reader-tts.ts';

export const SPEECH_ENGINE_STORAGE_KEY = 'feed-me-maybe:speech-engine';

const SERVER_TIMEOUT_MS = 95_000;
const MAX_CACHED_PASSAGES = 6;
const LOADING_NOTICE_DELAY_MS = 400;
// After a failure, stay on the device voice instead of stalling every passage.
const FAILURE_COOLDOWN_MS = 60_000;
// Two silent samples. Playing this during a tap lets iOS play later audio.
const SILENT_AUDIO =
  'data:audio/wav;base64,UklGRigAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YQQAAAAAAAAA';

export type ReaderUtterance = SpeechSynthesisUtterance & {
  /** The passage is still being generated. */
  onloading?: (() => void) | null;
  /** The enhanced voice failed, so the device voice is reading instead. */
  onfallback?: (() => void) | null;
};

type ReaderSpeech = Pick<
  SpeechSynthesis,
  'speaking' | 'paused' | 'pending' | 'pause' | 'resume' | 'cancel'
> & { speak: (utterance: ReaderUtterance) => void };

let server: SpeechServerInfo = {
  available: false,
  defaultEngine: 'device',
  englishOnly: false,
};

export function configureReaderSpeech(
  info: SpeechServerInfo | null | undefined,
): void {
  if (info) server = info;
}

/** The saved choice, or '' to follow the server's default. */
export function readStoredSpeechEngine(): SpeechEngine | '' {
  try {
    const value = localStorage.getItem(SPEECH_ENGINE_STORAGE_KEY);
    return isSpeechEngine(value) ? value : '';
  } catch {
    return '';
  }
}

export function writeStoredSpeechEngine(engine: SpeechEngine | ''): void {
  try {
    if (engine) localStorage.setItem(SPEECH_ENGINE_STORAGE_KEY, engine);
    else localStorage.removeItem(SPEECH_ENGINE_STORAGE_KEY);
  } catch {
    // Storage may be unavailable in private contexts.
  }
}

export function getActiveSpeechEngine(): SpeechEngine {
  if (typeof window === 'undefined' || typeof Audio === 'undefined') {
    return 'device';
  }
  const engine = readStoredSpeechEngine() || server.defaultEngine;
  if (engine === 'browser') return isBrowserVoiceReady() ? engine : 'device';
  if (engine === 'server') {
    return server.available && navigator.onLine !== false ? engine : 'device';
  }
  return 'device';
}

function getDeviceSpeech(): SpeechSynthesis | null {
  return typeof window !== 'undefined' &&
    'speechSynthesis' in window &&
    typeof SpeechSynthesisUtterance !== 'undefined'
    ? window.speechSynthesis
    : null;
}

async function requestServerSpeech(text: string): Promise<Blob> {
  const response = await fetchWithCsrf('/api/speech', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text }),
    timeoutMs: SERVER_TIMEOUT_MS,
  });
  if (!response.ok) throw new Error(`Speech request: HTTP ${response.status}`);
  return response.blob();
}

const passages = new Map<string, Promise<Blob>>();

function loadPassage(engine: SpeechEngine, text: string): Promise<Blob> {
  const key = `${engine}:${text}`;
  let passage = passages.get(key);
  if (!passage) {
    passage =
      engine === 'browser'
        ? generateBrowserSpeech(text)
        : requestServerSpeech(text);
    passage.catch(() => passages.delete(key));
  }
  passages.delete(key);
  passages.set(key, passage);
  for (const oldest of passages.keys()) {
    if (passages.size <= MAX_CACHED_PASSAGES) break;
    passages.delete(oldest);
  }
  return passage;
}

/** Plays generated audio through the same interface as `speechSynthesis`. */
class EnhancedSpeech implements ReaderSpeech {
  speaking = false;
  paused = false;
  readonly pending = false;

  private audio: HTMLAudioElement | null = null;
  private audioUrl = '';
  private current: ReaderUtterance | null = null;
  private audioReady = false;
  private usingDevice = false;
  private retryAt = 0;

  speak(utterance: ReaderUtterance): void {
    this.cancel();
    this.current = utterance;
    this.speaking = true;
    const engine = getActiveSpeechEngine();
    const englishOnly = engine === 'browser' || server.englishOnly;
    if (
      engine === 'device' ||
      Date.now() < this.retryAt ||
      (englishOnly && !isEnglishSpeechLang(utterance.lang))
    ) {
      this.speakWithDevice(utterance);
      return;
    }
    const audio = this.getAudio();
    void this.play(utterance, audio, loadPassage(engine, utterance.text));
  }

  pause(): void {
    if (!this.speaking || this.paused) return;
    this.paused = true;
    if (this.usingDevice) getDeviceSpeech()?.pause();
    else this.audio?.pause();
  }

  resume(): void {
    if (!this.paused) return;
    this.paused = false;
    if (this.usingDevice) getDeviceSpeech()?.resume();
    else if (this.audioReady && this.current) this.start(this.current);
  }

  cancel(): void {
    this.current = null;
    this.speaking = false;
    this.paused = false;
    this.audioReady = false;
    this.usingDevice = false;
    this.audio?.pause();
    if (this.audioUrl) URL.revokeObjectURL(this.audioUrl);
    this.audioUrl = '';
  }

  private getAudio(): HTMLAudioElement {
    if (this.audio) return this.audio;
    const audio = new Audio(SILENT_AUDIO);
    this.audio = audio;
    audio.addEventListener('ended', () => {
      const utterance = this.current;
      if (!utterance || !this.audioReady) return;
      this.cancel();
      utterance.onend?.({} as SpeechSynthesisEvent);
    });
    audio.addEventListener('pause', () => {
      // A call or another app can pause playback outside our controls.
      if (!this.audioReady || this.paused || audio.ended || !audio.paused) {
        return;
      }
      this.paused = true;
      this.current?.onpause?.({} as SpeechSynthesisEvent);
    });
    audio.addEventListener('error', () => {
      if (this.current && this.audioReady) this.fallBack(this.current);
    });
    audio.play().catch(() => {});
    return audio;
  }

  private async play(
    utterance: ReaderUtterance,
    audio: HTMLAudioElement,
    passage: Promise<Blob>,
  ): Promise<void> {
    const notice = setTimeout(() => {
      if (this.current === utterance) utterance.onloading?.();
    }, LOADING_NOTICE_DELAY_MS);
    let blob: Blob;
    try {
      blob = await passage;
    } catch {
      if (this.current === utterance) this.fallBack(utterance);
      return;
    } finally {
      clearTimeout(notice);
    }
    if (this.current !== utterance) return;
    this.audioUrl = URL.createObjectURL(blob);
    audio.src = this.audioUrl;
    audio.defaultPlaybackRate = utterance.rate;
    audio.playbackRate = utterance.rate;
    this.audioReady = true;
    if (!this.paused) this.start(utterance);
  }

  private start(utterance: ReaderUtterance): void {
    this.audio?.play().then(
      () => {
        if (this.current === utterance && !this.paused) {
          utterance.onstart?.({} as SpeechSynthesisEvent);
        }
      },
      () => {
        // Pausing before playback begins also rejects play().
        if (this.current === utterance && !this.paused) {
          this.fallBack(utterance);
        }
      },
    );
  }

  private fallBack(utterance: ReaderUtterance): void {
    const wasPaused = this.paused;
    this.retryAt = Date.now() + FAILURE_COOLDOWN_MS;
    this.cancel();
    if (wasPaused) {
      // Resuming starts this passage again.
      return;
    }
    this.current = utterance;
    this.speaking = true;
    utterance.onfallback?.();
    this.speakWithDevice(utterance);
  }

  private speakWithDevice(utterance: ReaderUtterance): void {
    const device = getDeviceSpeech();
    if (!device) {
      this.cancel();
      utterance.onerror?.({
        error: 'synthesis-unavailable',
      } as SpeechSynthesisErrorEvent);
      return;
    }
    this.usingDevice = true;
    const { onend } = utterance;
    utterance.onend = (event) => {
      if (this.current === utterance) this.cancel();
      onend?.call(utterance, event);
    };
    device.cancel();
    device.speak(utterance);
  }
}

const enhancedSpeech = new EnhancedSpeech();

export function getReaderSpeech(): ReaderSpeech | null {
  // Going offline mid-passage must not detach the controls from the audio.
  return enhancedSpeech.speaking || getActiveSpeechEngine() !== 'device'
    ? enhancedSpeech
    : getDeviceSpeech();
}

export function getSpeechChunkLength(): number {
  return getActiveSpeechEngine() === 'device'
    ? MAX_SPEECH_CHUNK_LENGTH
    : ENHANCED_SPEECH_CHUNK_LENGTH;
}

export function isReaderSpeechSupported(): boolean {
  return getReaderSpeech() !== null;
}

export function cancelReaderSpeech(): void {
  enhancedSpeech.cancel();
  cancelSpeechSynthesisSafely();
}

/** Generates the next passage early so playback does not pause between them. */
export function prepareReaderSpeech(text: string | undefined): void {
  const engine = getActiveSpeechEngine();
  if (text && engine !== 'device') void loadPassage(engine, text);
}
