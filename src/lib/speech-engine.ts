export type SpeechEngine = 'device' | 'server' | 'browser';

export type SpeechServerInfo = {
  /** A speech server is configured. */
  available: boolean;
  /** Engine used by devices that have not chosen one. */
  defaultEngine: 'device' | 'server';
  model: string;
};

/** Longest passage sent to a generated voice. */
export const ENHANCED_SPEECH_CHUNK_LENGTH = 400;
/** Sentences are grouped up to this length, so playback can start quickly. */
export const ENHANCED_SPEECH_TARGET_LENGTH = 160;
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

export type SpeechVoice = { id: string; name: string };
export type SpeechVoiceGroup = { label: string; voices: SpeechVoice[] };

function voiceGroup(label: string, prefix: string, names: string) {
  return {
    label,
    voices: names.split(' ').map((name) => ({
      id: prefix + name.toLowerCase(),
      name,
    })),
  };
}

/** English voices only, with the best-rated ones first in each group. */
export const KOKORO_VOICES: SpeechVoiceGroup[] = [
  voiceGroup(
    'American, female',
    'af_',
    'Heart Bella Nicole Aoede Kore Sarah Alloy Nova Sky Jessica River',
  ),
  voiceGroup(
    'American, male',
    'am_',
    'Fenrir Michael Puck Echo Eric Liam Onyx Santa Adam',
  ),
  voiceGroup('British, female', 'bf_', 'Emma Isabella Alice Lily'),
  voiceGroup('British, male', 'bm_', 'Fable George Lewis Daniel'),
];

const OPENAI_VOICES: SpeechVoiceGroup[] = [
  voiceGroup('OpenAI', '', 'Alloy Ash Coral Echo Fable Nova Onyx Sage Shimmer'),
];

/** Voices we can offer for a model. Empty when the model is unknown. */
export function getSpeechVoices(model: string): SpeechVoiceGroup[] {
  if (/kokoro/i.test(model)) return KOKORO_VOICES;
  if (/^(?:tts-1|gpt-4o-mini-tts)/i.test(model)) return OPENAI_VOICES;
  return [];
}

export function findSpeechVoice(
  model: string,
  id: string,
): SpeechVoice | undefined {
  return getSpeechVoices(model)
    .flatMap(({ voices }) => voices)
    .find((voice) => voice.id === id);
}
