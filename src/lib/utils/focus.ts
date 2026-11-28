import { tick } from 'svelte';

export type FocusTarget = {
  isConnected?: boolean;
  disabled?: boolean;
  focus: (options?: FocusOptions) => void;
  getAttribute?: (name: string) => string | null;
};

export type FocusContainerLike = {
  contains: (other: Node | null) => boolean;
};

export type FocusCandidate =
  FocusTarget | (() => FocusTarget | null | undefined) | null | undefined;

export type FocusDocumentLike = {
  activeElement?: unknown;
  body?: unknown;
  documentElement?: unknown;
};

export type HandoffFocusOptions = FocusOptions & {
  flush?: () => Promise<void>;
  preserveWithin?: FocusContainerLike | null;
  doc?: FocusDocumentLike | null;
};

function resolveCandidate(candidate: FocusCandidate): FocusTarget | null {
  const value = typeof candidate === 'function' ? candidate() : candidate;
  return value ?? null;
}

function isNativelyDisabled(target: FocusTarget): boolean {
  if (target.disabled === true) return true;
  if (typeof target.getAttribute === 'function') {
    return target.getAttribute('disabled') !== null;
  }
  return false;
}

export function isConnectedFocusable(
  target: FocusTarget | null | undefined,
): target is FocusTarget {
  if (!target || typeof target.focus !== 'function') return false;
  if (target.isConnected === false) return false;
  if (isNativelyDisabled(target)) return false;
  return true;
}

export function guardAriaDisabled(
  event: { preventDefault: () => void },
  disabled: boolean,
): boolean {
  if (!disabled) return false;
  event.preventDefault();
  return true;
}

export function focusFirstConnected(
  candidates: readonly FocusCandidate[],
  options?: FocusOptions,
): FocusTarget | null {
  for (const candidate of candidates) {
    const resolved = resolveCandidate(candidate);
    if (isConnectedFocusable(resolved)) {
      resolved.focus(options);
      return resolved;
    }
  }
  return null;
}

export async function handoffFocus(
  candidates: readonly FocusCandidate[],
  options: HandoffFocusOptions = {},
): Promise<FocusTarget | null> {
  const {
    flush = tick,
    preserveWithin,
    doc: providedDoc,
    ...focusOptions
  } = options;
  await flush();

  const doc =
    providedDoc !== undefined
      ? providedDoc
      : typeof document !== 'undefined'
        ? (document as unknown as FocusDocumentLike)
        : null;

  if (preserveWithin && typeof preserveWithin.contains === 'function' && doc) {
    const active = doc.activeElement as FocusTarget | null | undefined;
    if (
      active &&
      active !== doc.body &&
      active !== doc.documentElement &&
      isConnectedFocusable(active) &&
      preserveWithin.contains(active as unknown as Node)
    ) {
      return active;
    }
  }

  return focusFirstConnected(candidates, focusOptions);
}

export async function runWithFocusHandoff(
  action: () => void | Promise<void>,
  candidates: readonly FocusCandidate[],
  options: HandoffFocusOptions = {},
): Promise<FocusTarget | null> {
  const flush = options.flush ?? tick;
  await action();
  // Flush intermediate reactive effects (such as child stream state updates)
  // before handoffFocus flushes the resulting DOM updates and resolves targets.
  await flush();
  return handoffFocus(candidates, options);
}
