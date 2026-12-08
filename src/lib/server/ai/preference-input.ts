import type { DecisionState } from './decision-input.ts';

export type PreferenceInputTransformOptions = {
  stripTypePrefix?: boolean;
  roundStrength?: boolean;
  omitEvidenceCount?: boolean;
  positivePreferenceLimit?: number;
  replaceUnderscoresWithSpaces?: boolean;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function roundedStrength(value: unknown): unknown {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    Math.abs(value) < 0.01
  ) {
    return value;
  }

  return Number(value.toFixed(2));
}

function transformRows(
  value: unknown,
  options: PreferenceInputTransformOptions,
): unknown {
  if (!Array.isArray(value)) return structuredClone(value);

  return value.map((row) => {
    if (!isRecord(row)) return structuredClone(row);
    const transformed = structuredClone(row);

    if (
      options.stripTypePrefix &&
      typeof transformed.type === 'string' &&
      typeof transformed.value === 'string'
    ) {
      let normalizedValue = transformed.value;
      const prefix = `${transformed.type}:`;
      if (
        normalizedValue.startsWith(prefix) &&
        normalizedValue.length > prefix.length
      ) {
        normalizedValue = normalizedValue.slice(prefix.length);
      }
      if (options.replaceUnderscoresWithSpaces) {
        normalizedValue = normalizedValue
          .replace(/_/g, ' ')
          .replace(/\s+/g, ' ')
          .trim();
      }
      transformed.value = normalizedValue;
    }

    if (options.roundStrength && 'strength' in transformed) {
      transformed.strength = roundedStrength(transformed.strength);
    }

    if (options.omitEvidenceCount) delete transformed.evidence_count;
    return transformed;
  });
}

/**
 * Clone a full decision state and apply only the requested preference-row
 * reductions. Candidate data, preference ordering, and unselected profile
 * fields are preserved.
 */
export function transformPreferenceInput(
  state: DecisionState,
  options: PreferenceInputTransformOptions,
): DecisionState {
  const transformed = structuredClone(state);
  const profile = transformed.reader_profile;

  if ('positive_preferences' in profile) {
    const positives = transformRows(profile.positive_preferences, options);
    profile.positive_preferences =
      typeof options.positivePreferenceLimit === 'number' &&
      Array.isArray(positives)
        ? positives.slice(
            0,
            Math.max(0, Math.floor(options.positivePreferenceLimit)),
          )
        : positives;
  }

  if ('negative_preferences' in profile) {
    profile.negative_preferences = transformRows(
      profile.negative_preferences,
      options,
    );
  }

  return transformed;
}

/** Preserve every preference and evidence count; round only ordinary strengths. */
export function buildRankingPreferenceInput(
  state: DecisionState,
): DecisionState {
  return transformPreferenceInput(state, {
    stripTypePrefix: true,
    roundStrength: true,
    replaceUnderscoresWithSpaces: true,
  });
}
