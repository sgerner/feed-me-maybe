export type SpeechEngine = 'device' | 'server' | 'browser';

export type SpeechServerInfo = {
  /** A speech server is configured. */
  available: boolean;
  /** Engine used by devices that have not chosen one. */
  defaultEngine: 'device' | 'server';
  /** The configured model only reads English well. */
  englishOnly: boolean;
};

/** Keep generated passages short so the first one is ready sooner. */
export const ENHANCED_SPEECH_CHUNK_LENGTH = 400;
export const MAX_SPEECH_INPUT_LENGTH = 2000;

export function isSpeechEngine(value: unknown): value is SpeechEngine {
  return value === 'device' || value === 'server' || value === 'browser';
}

export function isEnglishOnlySpeechModel(model: string): boolean {
  return /kokoro/i.test(model);
}

/** Unknown languages count as English, matching the document default. */
export function isEnglishSpeechLang(lang: string | null | undefined): boolean {
  return !lang?.trim() || /^en(?:$|[-_])/i.test(lang.trim());
}
