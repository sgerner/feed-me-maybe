import { describe, expect, it, vi } from 'vitest';
import {
  focusFirstConnected,
  guardAriaDisabled,
  handoffFocus,
  isConnectedFocusable,
  runWithFocusHandoff,
  type FocusDocumentLike,
  type FocusTarget,
} from './focus';

function createMockTarget(
  overrides: Partial<FocusTarget> & { ariaDisabled?: boolean } = {},
): FocusTarget & { focusMock: ReturnType<typeof vi.fn> } {
  const { ariaDisabled = false, ...rest } = overrides;
  const focusMock = vi.fn();
  return {
    isConnected: true,
    disabled: false,
    focus: focusMock,
    focusMock,
    getAttribute: (name: string) => {
      if (name === 'disabled' && rest.disabled) return '';
      if (name === 'aria-disabled' && ariaDisabled) return 'true';
      return null;
    },
    ...rest,
  };
}

describe('focus handoff utilities', () => {
  it('treats connected aria-disabled controls as focusable while rejecting disconnected or natively disabled elements', () => {
    const enabled = createMockTarget();
    const ariaDisabled = createMockTarget({ ariaDisabled: true });
    const nativelyDisabled = createMockTarget({ disabled: true });
    const disconnected = createMockTarget({ isConnected: false });

    expect(isConnectedFocusable(enabled)).toBe(true);
    expect(isConnectedFocusable(ariaDisabled)).toBe(true);
    expect(isConnectedFocusable(nativelyDisabled)).toBe(false);
    expect(isConnectedFocusable(disconnected)).toBe(false);
    expect(isConnectedFocusable(null)).toBe(false);
  });

  it('guards aria-disabled activations by preventing default only when disabled', () => {
    const blockedEvent = { preventDefault: vi.fn() };
    expect(guardAriaDisabled(blockedEvent, true)).toBe(true);
    expect(blockedEvent.preventDefault).toHaveBeenCalledOnce();

    const allowedEvent = { preventDefault: vi.fn() };
    expect(guardAriaDisabled(allowedEvent, false)).toBe(false);
    expect(allowedEvent.preventDefault).not.toHaveBeenCalled();
  });

  it('focuses the first connected candidate and falls back when an opener was unmounted', () => {
    const unmountedOpener = createMockTarget({ isConnected: false });
    const disabledControl = createMockTarget({ disabled: true });
    const mainLandmark = createMockTarget();

    const focused = focusFirstConnected([
      unmountedOpener,
      disabledControl,
      () => mainLandmark,
    ]);

    expect(focused).toBe(mainLandmark);
    expect(unmountedOpener.focusMock).not.toHaveBeenCalled();
    expect(disabledControl.focusMock).not.toHaveBeenCalled();
    expect(mainLandmark.focusMock).toHaveBeenCalledOnce();
  });

  it('preserves focus when activeElement remains connected inside preserveWithin', async () => {
    const activeRadio = createMockTarget();
    const fallbackButton = createMockTarget();
    const formContainer = {
      contains: (node: unknown) => node === activeRadio,
    };
    const doc: FocusDocumentLike = {
      activeElement: activeRadio,
      body: {},
      documentElement: {},
    };

    const result = await handoffFocus([fallbackButton], {
      flush: async () => undefined,
      preserveWithin: formContainer,
      doc,
    });

    expect(result).toBe(activeRadio);
    expect(activeRadio.focusMock).not.toHaveBeenCalled();
    expect(fallbackButton.focusMock).not.toHaveBeenCalled();
  });

  it('falls back to candidates when activeElement dropped to document.body', async () => {
    const body = {};
    const urlInput = createMockTarget();
    const formContainer = {
      contains: () => false,
    };
    const doc: FocusDocumentLike = {
      activeElement: body,
      body,
      documentElement: {},
    };

    const result = await handoffFocus([() => urlInput], {
      flush: async () => undefined,
      preserveWithin: formContainer,
      doc,
    });

    expect(result).toBe(urlInput);
    expect(urlInput.focusMock).toHaveBeenCalledOnce();
  });

  it('waits for async stream updates to unmount empty-state triggers before restoring focus', async () => {
    const emptyStateCta = createMockTarget({ isConnected: true });
    const mainContent = createMockTarget({ isConnected: true });
    let step2Button: ReturnType<typeof createMockTarget> | null = null;

    const restored = await runWithFocusHandoff(
      async () => {
        // Simulate refreshAll() unmounting the empty-state Add feed button.
        emptyStateCta.isConnected = false;
      },
      [emptyStateCta, () => mainContent],
      { flush: async () => undefined },
    );

    expect(restored).toBe(mainContent);
    expect(emptyStateCta.focusMock).not.toHaveBeenCalled();
    expect(mainContent.focusMock).toHaveBeenCalledOnce();

    const stepFocused = await runWithFocusHandoff(
      () => {
        step2Button = createMockTarget({ isConnected: true });
      },
      [() => step2Button],
      { flush: async () => undefined },
    );

    expect(stepFocused).toBe(step2Button);
    expect(step2Button!.focusMock).toHaveBeenCalledOnce();
  });
});
