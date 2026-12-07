import { parseHTML } from 'linkedom';
import { render } from 'svelte/server';
import { describe, expect, it } from 'vitest';
import ToggleButton from '#lib/components/ToggleButton.svelte';
import {
  createToggleLabelInvariant,
  hasExactVisibleLabelPrefix,
  resolveToggleButtonContract,
} from '#lib/utils/toggle-button.ts';

function renderToggleElement(props: Record<string, unknown>) {
  const { body } = render(ToggleButton, { props: props as any });
  const { document } = parseHTML(
    `<!doctype html><html><body>${body}</body></html>`,
  );
  const button = document.querySelector('button');
  expect(button).not.toBeNull();
  return button!;
}

describe('toggle-button accessible label contract', () => {
  it('resolves constant accessible and visible labels across pressed states', () => {
    const unsaved = resolveToggleButtonContract({
      pressed: false,
      label: 'Save',
      accessibleLabel: 'Save Rust 2026 Roadmap',
    });
    const saved = resolveToggleButtonContract({
      pressed: true,
      label: 'Save',
      accessibleLabel: 'Save Rust 2026 Roadmap',
    });

    expect(unsaved).toEqual({
      ariaPressed: 'false',
      ariaLabel: 'Save Rust 2026 Roadmap',
      visibleText: 'Save',
    });
    expect(saved).toEqual({
      ariaPressed: 'true',
      ariaLabel: 'Save Rust 2026 Roadmap',
      visibleText: 'Save',
    });
  });

  it('supports icon-only toggles with constant accessible names', () => {
    expect(
      resolveToggleButtonContract({
        pressed: true,
        label: 'Read article',
        iconOnly: true,
      }),
    ).toEqual({
      ariaPressed: 'true',
      ariaLabel: 'Read article',
      visibleText: null,
    });

    expect(
      resolveToggleButtonContract({
        pressed: false,
        label: 'Save article',
        iconOnly: true,
      }),
    ).toEqual({
      ariaPressed: 'false',
      ariaLabel: 'Save article',
      visibleText: null,
    });
  });

  it('enforces WCAG 2.5.3 exact visible-label prefix on word boundaries', () => {
    expect(hasExactVisibleLabelPrefix('Save', 'Save')).toBe(true);
    expect(hasExactVisibleLabelPrefix('Save My Article', 'Save')).toBe(true);
    expect(hasExactVisibleLabelPrefix('Listen to article', 'Listen')).toBe(
      true,
    );
    expect(
      hasExactVisibleLabelPrefix('Pin saved search AI Weekly', 'Pin'),
    ).toBe(true);

    // Opposite-verb, mismatched, or inflected prefixes must be rejected
    expect(hasExactVisibleLabelPrefix('Unsave My Article', 'Save')).toBe(false);
    expect(hasExactVisibleLabelPrefix('Saved My Article', 'Save')).toBe(false);
    expect(hasExactVisibleLabelPrefix('Remove like', 'Like')).toBe(false);
    expect(hasExactVisibleLabelPrefix('Remove like', 'Liked')).toBe(false);
    expect(hasExactVisibleLabelPrefix('Read article aloud', 'Listen')).toBe(
      false,
    );
    expect(
      hasExactVisibleLabelPrefix('Pin saved search AI Weekly', 'Pinned'),
    ).toBe(false);

    expect(() =>
      resolveToggleButtonContract({
        pressed: true,
        label: 'Save',
        accessibleLabel: 'Unsave My Article',
      }),
    ).toThrow(/must begin with exact visible label "Save"/);

    expect(() =>
      resolveToggleButtonContract({
        pressed: false,
        label: 'Listen',
        accessibleLabel: 'Read article aloud',
      }),
    ).toThrow(/must begin with exact visible label "Listen"/);

    expect(() =>
      resolveToggleButtonContract({
        pressed: true,
        label: 'Pinned',
        accessibleLabel: 'Pin saved search AI Weekly',
      }),
    ).toThrow(/must begin with exact visible label "Pinned"/);
  });

  it('rejects empty labels', () => {
    expect(() =>
      resolveToggleButtonContract({ pressed: false, label: '   ' }),
    ).toThrow(/non-empty constant label/);

    expect(() =>
      resolveToggleButtonContract({
        pressed: false,
        label: 'Save',
        accessibleLabel: '   ',
      }),
    ).toThrow(/accessibleLabel cannot be empty/);
  });

  it('enforces constant accessible names when pressed flips for the same context', () => {
    const check = createToggleLabelInvariant();

    check({
      pressed: false,
      ariaLabel: 'Save article',
      visibleText: null,
    });
    expect(() =>
      check({
        pressed: true,
        ariaLabel: 'Save article',
        visibleText: null,
      }),
    ).not.toThrow();

    expect(() =>
      check({
        pressed: false,
        ariaLabel: 'Unsave article',
        visibleText: null,
      }),
    ).toThrow(/must remain constant when pressed state changes/);
  });

  it('allows accessibleLabel updates when contextKey changes across distinct items', () => {
    const check = createToggleLabelInvariant();

    check({
      pressed: false,
      ariaLabel: 'Save First Story',
      visibleText: 'Save',
      contextKey: 'First Story',
    });
    expect(() =>
      check({
        pressed: true,
        ariaLabel: 'Save Updated Story Title',
        visibleText: 'Save',
        contextKey: 'Updated Story Title',
      }),
    ).not.toThrow();
  });

  it('renders native button elements with accurate aria-pressed, aria-label, and visible text', () => {
    const cardSavePressed = renderToggleElement({
      pressed: true,
      label: 'Save',
      accessibleLabel: 'Save Deep Dive',
      class: 'card-action-btn',
      pressedClass: 'card-action-btn-saved',
      labelClass: 'hidden md:inline',
      title: 'Remove from Saved (s)',
    });
    expect(cardSavePressed.getAttribute('type')).toBe('button');
    expect(cardSavePressed.getAttribute('aria-pressed')).toBe('true');
    expect(cardSavePressed.getAttribute('aria-label')).toBe('Save Deep Dive');
    expect(cardSavePressed.className).toContain('card-action-btn-saved');
    expect(cardSavePressed.textContent?.trim()).toBe('Save');

    const readerReadUnpressed = renderToggleElement({
      pressed: false,
      label: 'Read article',
      iconOnly: true,
      class: 'reader-bar-btn',
      pressedClass: 'reader-bar-btn-read',
    });
    expect(readerReadUnpressed.getAttribute('aria-pressed')).toBe('false');
    expect(readerReadUnpressed.getAttribute('aria-label')).toBe('Read article');
    expect(readerReadUnpressed.className).not.toContain('reader-bar-btn-read');
    expect(readerReadUnpressed.textContent?.trim()).toBe('');

    const readerReadPressed = renderToggleElement({
      pressed: true,
      label: 'Read article',
      iconOnly: true,
      class: 'reader-bar-btn',
      pressedClass: 'reader-bar-btn-read',
    });
    expect(readerReadPressed.getAttribute('aria-pressed')).toBe('true');
    expect(readerReadPressed.getAttribute('aria-label')).toBe('Read article');
    expect(readerReadPressed.className).toContain('reader-bar-btn-read');

    const readerListenPressed = renderToggleElement({
      pressed: true,
      label: 'Listen',
      accessibleLabel: 'Listen to article',
      labelClass: 'ml-1.5',
    });
    expect(readerListenPressed.getAttribute('aria-pressed')).toBe('true');
    expect(readerListenPressed.getAttribute('aria-label')).toBe(
      'Listen to article',
    );
    expect(readerListenPressed.getAttribute('aria-busy')).toBe('false');
    expect(readerListenPressed.getAttribute('aria-disabled')).toBe('false');
    expect(readerListenPressed.hasAttribute('disabled')).toBe(false);
    expect(readerListenPressed.textContent?.trim()).toBe('Listen');
  });

  it('renders aria-disabled and aria-busy instead of native disabled when busy or disabled', () => {
    const disabledToggle = renderToggleElement({
      pressed: false,
      label: 'Like',
      accessibleLabel: 'Like article',
      disabled: true,
    });
    expect(disabledToggle.hasAttribute('disabled')).toBe(false);
    expect(disabledToggle.getAttribute('aria-disabled')).toBe('true');
    expect(disabledToggle.getAttribute('aria-busy')).toBe('false');

    const busyToggle = renderToggleElement({
      pressed: true,
      label: 'Save article',
      iconOnly: true,
      busy: true,
    });
    expect(busyToggle.hasAttribute('disabled')).toBe(false);
    expect(busyToggle.getAttribute('aria-disabled')).toBe('true');
    expect(busyToggle.getAttribute('aria-busy')).toBe('true');

    const busyPinToggle = renderToggleElement({
      pressed: false,
      label: 'Pin',
      accessibleLabel: 'Pin saved search Systems',
      busy: true,
    });
    expect(busyPinToggle.getAttribute('aria-busy')).toBe('true');
    expect(busyPinToggle.getAttribute('aria-disabled')).toBe('true');
    expect(busyPinToggle.hasAttribute('disabled')).toBe(false);
  });
});
