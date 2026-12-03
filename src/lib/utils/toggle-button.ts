export interface ToggleButtonContractInput {
  pressed: boolean;
  label: string;
  accessibleLabel?: string;
  iconOnly?: boolean;
}

export interface ResolvedToggleButtonContract {
  ariaPressed: 'true' | 'false';
  ariaLabel: string;
  visibleText: string | null;
}

export interface ToggleLabelSnapshot {
  pressed: boolean;
  ariaLabel: string;
  visibleText: string | null;
  contextKey?: unknown;
}

const WORD_OR_NUMBER_CHAR = /[\p{L}\p{N}]/u;

export function hasExactVisibleLabelPrefix(
  accessibleName: string,
  visibleLabel: string,
): boolean {
  if (accessibleName === visibleLabel) return true;
  if (!accessibleName.startsWith(visibleLabel)) return false;
  const boundaryChar = accessibleName.slice(
    visibleLabel.length,
    visibleLabel.length + 1,
  );
  return !WORD_OR_NUMBER_CHAR.test(boundaryChar);
}

export function resolveToggleButtonContract(
  input: ToggleButtonContractInput,
): ResolvedToggleButtonContract {
  const normalizedLabel = input.label.trim();
  if (!normalizedLabel) {
    throw new Error('ToggleButton requires a non-empty constant label.');
  }

  const iconOnly = Boolean(input.iconOnly);
  const visibleText = iconOnly ? null : normalizedLabel;
  const normalizedAccessible =
    input.accessibleLabel !== undefined
      ? input.accessibleLabel.trim()
      : normalizedLabel;

  if (!normalizedAccessible) {
    throw new Error('ToggleButton accessibleLabel cannot be empty.');
  }

  if (
    visibleText !== null &&
    !hasExactVisibleLabelPrefix(normalizedAccessible, visibleText)
  ) {
    throw new Error(
      `ToggleButton accessibleLabel "${normalizedAccessible}" must begin with exact visible label "${visibleText}".`,
    );
  }

  return {
    ariaPressed: input.pressed ? 'true' : 'false',
    ariaLabel: normalizedAccessible,
    visibleText,
  };
}

export function createToggleLabelInvariant(): (
  snapshot: ToggleLabelSnapshot,
) => void {
  let previous: ToggleLabelSnapshot | null = null;

  return (next: ToggleLabelSnapshot) => {
    if (
      previous !== null &&
      Object.is(previous.contextKey, next.contextKey) &&
      previous.pressed !== next.pressed &&
      (previous.ariaLabel !== next.ariaLabel ||
        previous.visibleText !== next.visibleText)
    ) {
      throw new Error(
        `ToggleButton accessible name must remain constant when pressed state changes (was "${previous.ariaLabel}", got "${next.ariaLabel}").`,
      );
    }

    previous = {
      pressed: next.pressed,
      ariaLabel: next.ariaLabel,
      visibleText: next.visibleText,
      contextKey: next.contextKey,
    };
  };
}
