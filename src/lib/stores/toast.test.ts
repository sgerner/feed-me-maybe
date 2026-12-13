import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  addToast,
  getToasts,
  pauseToast,
  removeToast,
  resumeToast,
} from './toast.svelte.ts';

describe('toast store public entrypoints', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    while (getToasts().length > 0) {
      removeToast(getToasts()[0].id);
    }
  });

  afterEach(() => {
    while (getToasts().length > 0) {
      removeToast(getToasts()[0].id);
    }
    vi.useRealTimers();
  });

  it('adds toasts with default and custom durations and auto-dismisses on expiry', () => {
    addToast('Saved article');
    addToast('Sync warning', 'warning', 1200);

    expect(
      getToasts().map((t) => ({ message: t.message, type: t.type })),
    ).toEqual([
      { message: 'Saved article', type: 'info' },
      { message: 'Sync warning', type: 'warning' },
    ]);

    vi.advanceTimersByTime(1199);
    expect(getToasts()).toHaveLength(2);

    vi.advanceTimersByTime(1);
    expect(getToasts().map((t) => t.message)).toEqual(['Saved article']);

    vi.advanceTimersByTime(1800);
    expect(getToasts()).toHaveLength(0);
  });

  it('uses a 5000ms timer for action toasts and evicts non-action toasts first at capacity', () => {
    const undo = vi.fn();
    addToast('Hidden article', 'info', 1000, { label: 'Undo', run: undo });
    addToast('Copied link', 'success', 3000);
    addToast('Refreshed feeds', 'info', 3000);

    // Non-action "Copied link" is evicted so the undo action toast stays visible.
    expect(getToasts().map((t) => t.message)).toEqual([
      'Hidden article',
      'Refreshed feeds',
    ]);

    vi.advanceTimersByTime(3000);
    expect(getToasts().map((t) => t.message)).toEqual(['Hidden article']);

    vi.advanceTimersByTime(1999);
    expect(getToasts()).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(getToasts()).toHaveLength(0);
  });

  it('evicts the oldest toast when all visible toasts carry actions', () => {
    const noop = () => {};
    addToast('First undo', 'info', 3000, { label: 'Undo', run: noop });
    addToast('Second undo', 'info', 3000, { label: 'Undo', run: noop });
    addToast('Third undo', 'info', 3000, { label: 'Undo', run: noop });

    expect(getToasts().map((t) => t.message)).toEqual([
      'Second undo',
      'Third undo',
    ]);
  });

  it('pauses and resumes timers across overlapping hover and focus reasons and supports manual removal', () => {
    addToast('Pausable toast', 'error', 3000);
    const id = getToasts()[0].id;

    vi.advanceTimersByTime(1200);
    pauseToast(id, 'hover');
    pauseToast(id, 'focus');

    vi.advanceTimersByTime(5000);
    expect(getToasts()).toHaveLength(1);

    // Clearing one pause reason keeps the timer paused while the other remains active.
    resumeToast(id, 'hover');
    vi.advanceTimersByTime(5000);
    expect(getToasts()).toHaveLength(1);

    // Clearing the final pause reason resumes the remaining 1800ms countdown.
    resumeToast(id, 'focus');
    vi.advanceTimersByTime(1799);
    expect(getToasts()).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(getToasts()).toHaveLength(0);

    addToast('Manual close', 'info', 3000);
    removeToast(getToasts()[0].id);
    expect(getToasts()).toHaveLength(0);
  });

  it('keeps persistent toasts without auto-dismissing and protects them from MAX_VISIBLE_TOASTS eviction', () => {
    const reload = vi.fn();
    const undo = vi.fn();
    const updateId = addToast(
      'Update available',
      'info',
      0,
      { label: 'Reload', run: reload },
      { persistent: true },
    );

    vi.advanceTimersByTime(60_000);
    expect(getToasts().map((t) => t.message)).toEqual(['Update available']);
    expect(getToasts()[0]?.persistent).toBe(true);

    // Pause/resume on persistent toasts are safe no-ops.
    pauseToast(updateId, 'hover');
    resumeToast(updateId, 'hover');
    vi.advanceTimersByTime(10_000);
    expect(getToasts()).toHaveLength(1);

    // Routine info and action toasts evict each other rather than the persistent toast.
    addToast('Synced feeds', 'success', 3000);
    addToast('Copied link', 'info', 3000);
    expect(getToasts().map((t) => t.message)).toEqual([
      'Update available',
      'Copied link',
    ]);

    addToast('Hidden article', 'info', 1000, { label: 'Undo', run: undo });
    expect(getToasts().map((t) => t.message)).toEqual([
      'Update available',
      'Hidden article',
    ]);

    addToast('Queued action', 'info', 3000);
    expect(getToasts().map((t) => t.message)).toEqual([
      'Update available',
      'Queued action',
    ]);

    // Routine toast still auto-dismisses while persistent toast remains.
    vi.advanceTimersByTime(3000);
    expect(getToasts().map((t) => t.message)).toEqual(['Update available']);

    // Manual removal clears the persistent toast.
    removeToast(updateId);
    expect(getToasts()).toHaveLength(0);
  });
});
