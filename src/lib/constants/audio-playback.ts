export const ENCLOSURE_PLAYBACK_RATES = [1, 1.25, 1.5, 1.75, 2] as const;
export type EnclosurePlaybackRate = (typeof ENCLOSURE_PLAYBACK_RATES)[number];

export const AUDIO_SKIP_MIN_SECS = 0;
export const AUDIO_SKIP_MAX_SECS = 600;
export const AUDIO_SKIP_SAFETY_MARGIN_SECS = 10;

export function isEnclosurePlaybackRate(
  value: unknown,
): value is EnclosurePlaybackRate {
  return (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    (ENCLOSURE_PLAYBACK_RATES as readonly number[]).includes(value)
  );
}

export function normalizeAudioPlaybackRate(
  value: unknown,
): EnclosurePlaybackRate | null {
  return isEnclosurePlaybackRate(value) ? value : null;
}

export function normalizeAudioSkipSeconds(value: unknown): number | null {
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < AUDIO_SKIP_MIN_SECS ||
    value > AUDIO_SKIP_MAX_SECS
  ) {
    return null;
  }
  return value;
}
