import { parseHTML } from 'linkedom';
import { describe, expect, it, vi } from 'vitest';
import {
  canSwipeCardLeft,
  clampCardSwipeOffset,
  closeOpenOverflowMenus,
  getCardSwipeIndicator,
  isWithinOverflowFocusScrollGuard,
  MAX_SWIPE_OFFSET,
  OVERFLOW_FOCUS_SCROLL_GUARD_MS,
  resolveCardSwipeAction,
  SWIPE_ACTION_THRESHOLD,
  SWIPE_LONG_LEFT_THRESHOLD,
  type OverflowMenuElementLike,
} from './article-card-ui';
import { disclosureMenu, isDisclosureOpen } from './disclosure-menu';

describe('article-card-ui utilities', () => {
  describe('closeOpenOverflowMenus', () => {
    it('closes all open menus except the excluded menu', () => {
      const peerA: OverflowMenuElementLike = { open: true };
      const active: OverflowMenuElementLike = { open: true };
      const alreadyClosed: OverflowMenuElementLike = { open: false };
      const root = {
        querySelectorAll: vi.fn(() => [peerA, active, alreadyClosed]),
      };

      const closed = closeOpenOverflowMenus(root, { except: active });
      expect(closed).toBe(1);
      expect(root.querySelectorAll).toHaveBeenCalledWith(
        '[data-article-overflow][open]',
      );
      expect(peerA.open).toBe(false);
      expect(active.open).toBe(true);
      expect(alreadyClosed.open).toBe(false);
    });

    it('skips closing menus when root is missing or isRestoringScroll holds', () => {
      const openMenu: OverflowMenuElementLike = { open: true };
      const root = {
        querySelectorAll: vi.fn(() => [openMenu]),
      };

      expect(closeOpenOverflowMenus(null)).toBe(0);
      expect(closeOpenOverflowMenus(undefined)).toBe(0);
      expect(closeOpenOverflowMenus(root, { isRestoringScroll: true })).toBe(0);
      expect(root.querySelectorAll).not.toHaveBeenCalled();
      expect(openMenu.open).toBe(true);

      expect(closeOpenOverflowMenus(root, { isRestoringScroll: false })).toBe(
        1,
      );
      expect(openMenu.open).toBe(false);
    });

    it('keeps a focused menu open during the Tab focus-scroll guard window while closing unfocused peer menus', () => {
      const { document } = parseHTML(`<!doctype html><html><body>
        <details id="peer-menu" data-article-overflow open>
          <summary id="peer-summary">Peer more</summary>
          <button id="peer-share" type="button">Share</button>
        </details>
        <details id="focused-menu" data-article-overflow open>
          <summary id="focused-summary">More actions</summary>
          <div role="group">
            <button id="focused-hide" type="button">Hide</button>
            <button id="focused-share" type="button">Share</button>
          </div>
        </details>
      </body></html>`);

      const peerMenu = document.getElementById(
        'peer-menu',
      ) as HTMLDetailsElement;
      const focusedMenu = document.getElementById(
        'focused-menu',
      ) as HTMLDetailsElement;
      const focusedShare = document.getElementById(
        'focused-share',
      ) as HTMLElement;

      expect(
        isWithinOverflowFocusScrollGuard({
          focusScrollGuardArmedAt: 1000,
          now: 1000 + OVERFLOW_FOCUS_SCROLL_GUARD_MS - 1,
        }),
      ).toBe(true);
      expect(
        isWithinOverflowFocusScrollGuard({
          focusScrollGuardArmedAt: 1000,
          now: 1000 + OVERFLOW_FOCUS_SCROLL_GUARD_MS,
        }),
      ).toBe(false);

      const closed = closeOpenOverflowMenus(document, {
        activeElement: focusedShare,
        focusScrollGuardArmedAt: 1000,
        now: 1040,
      });

      expect(closed).toBe(1);
      expect(isDisclosureOpen(peerMenu)).toBe(false);
      expect(isDisclosureOpen(focusedMenu)).toBe(true);
    });

    it('restores <summary> focus with preventScroll when user scrolling closes a focused menu', () => {
      const onOpenChange = vi.fn();
      const { document } = parseHTML(`<!doctype html><html><body>
        <details id="focused-menu" data-article-overflow open>
          <summary id="focused-summary">More actions</summary>
          <div role="group">
            <button id="focused-hide" type="button">Hide</button>
          </div>
        </details>
        <details id="unfocused-menu" data-article-overflow open>
          <summary id="unfocused-summary">Other actions</summary>
          <div role="group">
            <button id="unfocused-hide" type="button">Hide</button>
          </div>
        </details>
      </body></html>`);

      let currentActive: Element | null = document.getElementById(
        'focused-hide',
      ) as HTMLElement;
      Object.defineProperty(document, 'activeElement', {
        configurable: true,
        get: () => currentActive,
      });

      const focusedMenu = document.getElementById(
        'focused-menu',
      ) as HTMLDetailsElement;
      const focusedSummary = document.getElementById(
        'focused-summary',
      ) as HTMLElement;
      const unfocusedMenu = document.getElementById(
        'unfocused-menu',
      ) as HTMLDetailsElement;
      const unfocusedSummary = document.getElementById(
        'unfocused-summary',
      ) as HTMLElement;

      focusedSummary.focus = vi.fn(() => {
        currentActive = focusedSummary;
      });
      unfocusedSummary.focus = vi.fn(() => {
        currentActive = unfocusedSummary;
      });

      const action = disclosureMenu(focusedMenu, {
        onOpenChange,
        doc: document as unknown as Document,
      });

      const closed = closeOpenOverflowMenus(document, {
        focusScrollGuardArmedAt: 1000,
        now: 1000 + OVERFLOW_FOCUS_SCROLL_GUARD_MS + 50,
      });

      expect(closed).toBe(2);
      expect(focusedMenu.open).toBe(false);
      expect(unfocusedMenu.open).toBe(false);
      expect(onOpenChange).toHaveBeenCalledWith(false);
      expect(focusedSummary.focus).toHaveBeenCalledOnce();
      expect(focusedSummary.focus).toHaveBeenCalledWith({
        preventScroll: true,
      });
      expect(unfocusedSummary.focus).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(focusedSummary);

      action.destroy();
    });

    it('closes detached and BODY-orphaned menus while preserving an actively focused menu when preserveFocusedMenu is set', () => {
      const { document } = parseHTML(`<!doctype html><html><body>
        <details id="orphaned-menu" data-article-overflow open>
          <summary id="orphaned-summary">Orphaned more</summary>
          <div role="group">
            <button id="orphaned-share" type="button">Share</button>
          </div>
        </details>
        <details id="focused-menu" data-article-overflow open>
          <summary id="focused-summary">Focused more</summary>
          <div role="group">
            <button id="focused-share" type="button">Share</button>
          </div>
        </details>
      </body></html>`);

      const orphanedMenu = document.getElementById(
        'orphaned-menu',
      ) as HTMLDetailsElement;
      const focusedMenu = document.getElementById(
        'focused-menu',
      ) as HTMLDetailsElement;
      const focusedShare = document.getElementById(
        'focused-share',
      ) as HTMLElement;
      const detachedSummaryFocus = vi.fn();
      const detachedMenu: OverflowMenuElementLike = {
        open: true,
        isConnected: false,
        removeAttribute: vi.fn(),
        querySelector: () => ({
          isConnected: false,
          focus: detachedSummaryFocus,
        }),
      };

      const closedWhileFocused = closeOpenOverflowMenus(
        {
          activeElement: focusedShare,
          querySelectorAll: () => [
            orphanedMenu as unknown as OverflowMenuElementLike,
            focusedMenu as unknown as OverflowMenuElementLike,
            detachedMenu,
          ],
        },
        {
          preserveFocusedMenu: true,
        },
      );

      expect(closedWhileFocused).toBe(2);
      expect(isDisclosureOpen(orphanedMenu)).toBe(false);
      expect(detachedMenu.open).toBe(false);
      expect(detachedSummaryFocus).not.toHaveBeenCalled();
      expect(isDisclosureOpen(focusedMenu)).toBe(true);

      // If focus drops to BODY, preserveFocusedMenu closes the remaining orphaned menu too
      const closedAfterBodyDrop = closeOpenOverflowMenus(document, {
        activeElement: document.body,
        preserveFocusedMenu: true,
      });
      expect(closedAfterBodyDrop).toBe(1);
      expect(isDisclosureOpen(focusedMenu)).toBe(false);
    });
  });

  describe('canSwipeCardLeft and clampCardSwipeOffset', () => {
    it('allows left swipes only when neither savedOnly nor isBoostReview holds', () => {
      expect(canSwipeCardLeft()).toBe(true);
      expect(canSwipeCardLeft({ savedOnly: false, isBoostReview: false })).toBe(
        true,
      );
      expect(canSwipeCardLeft({ savedOnly: true })).toBe(false);
      expect(canSwipeCardLeft({ isBoostReview: true })).toBe(false);
      expect(canSwipeCardLeft({ savedOnly: true, isBoostReview: true })).toBe(
        false,
      );
    });

    it('damps and clamps standard horizontal offsets while blocking negative offsets on savedOnly and boost cards', () => {
      expect(clampCardSwipeOffset(100)).toBe(80);
      expect(clampCardSwipeOffset(300)).toBe(MAX_SWIPE_OFFSET);
      expect(clampCardSwipeOffset(-100)).toBe(-80);
      expect(clampCardSwipeOffset(-300)).toBe(-MAX_SWIPE_OFFSET);

      expect(clampCardSwipeOffset(-90, { savedOnly: true })).toBe(0);
      expect(clampCardSwipeOffset(0, { savedOnly: true })).toBe(0);
      expect(clampCardSwipeOffset(100, { savedOnly: true })).toBe(80);

      expect(clampCardSwipeOffset(-90, { isBoostReview: true })).toBe(0);
      expect(clampCardSwipeOffset(100, { isBoostReview: true })).toBe(80);
    });
  });

  describe('resolveCardSwipeAction', () => {
    it('resolves save, hide, and thumbs_down on standard cards when horizontal threshold is exceeded', () => {
      expect(
        resolveCardSwipeAction({
          dx: SWIPE_ACTION_THRESHOLD + 1,
          dy: 10,
          swipeDirection: 'horizontal',
        }),
      ).toBe('save');

      expect(
        resolveCardSwipeAction({
          dx: -(SWIPE_ACTION_THRESHOLD + 1),
          dy: 10,
          swipeDirection: 'horizontal',
        }),
      ).toBe('hide');

      expect(
        resolveCardSwipeAction({
          dx: -(SWIPE_LONG_LEFT_THRESHOLD + 1),
          dy: 10,
          swipeDirection: 'horizontal',
        }),
      ).toBe('thumbs_down');
    });

    it('disables left-swipe hide and thumbs_down when savedOnly or isBoostReview holds while keeping right-swipe save/unsave', () => {
      expect(
        resolveCardSwipeAction({
          dx: -80,
          dy: 5,
          swipeDirection: 'horizontal',
          savedOnly: true,
        }),
      ).toBeNull();

      expect(
        resolveCardSwipeAction({
          dx: -180,
          dy: 5,
          swipeDirection: 'horizontal',
          savedOnly: true,
        }),
      ).toBeNull();

      expect(
        resolveCardSwipeAction({
          dx: 80,
          dy: 5,
          swipeDirection: 'horizontal',
          savedOnly: true,
        }),
      ).toBe('save');

      expect(
        resolveCardSwipeAction({
          dx: -160,
          dy: 5,
          swipeDirection: 'horizontal',
          isBoostReview: true,
        }),
      ).toBeNull();
    });

    it('returns null for non-horizontal gestures, diagonal-vertical gestures, or sub-threshold swipes', () => {
      expect(
        resolveCardSwipeAction({
          dx: 100,
          dy: 5,
          swipeDirection: 'vertical',
        }),
      ).toBeNull();

      expect(
        resolveCardSwipeAction({
          dx: 80,
          dy: 80,
          swipeDirection: 'horizontal',
        }),
      ).toBeNull();

      expect(
        resolveCardSwipeAction({
          dx: SWIPE_ACTION_THRESHOLD,
          dy: 0,
          swipeDirection: 'horizontal',
        }),
      ).toBeNull();

      expect(
        resolveCardSwipeAction({
          dx: -SWIPE_ACTION_THRESHOLD,
          dy: 0,
          swipeDirection: 'horizontal',
        }),
      ).toBeNull();
    });
  });

  describe('getCardSwipeIndicator', () => {
    it('shows green Save for unsaved right swipes and warning Unsave when savedOnly or article.saved holds', () => {
      expect(getCardSwipeIndicator({ swipeOffset: 0 })).toBeNull();

      expect(
        getCardSwipeIndicator({
          swipeOffset: 30,
          saved: false,
          savedOnly: false,
        }),
      ).toEqual({
        direction: 'right',
        label: 'Save',
        background: 'var(--color-success-500)',
        willUnsave: false,
        opacity: 0.5,
      });

      // Saved card on / or /inbox
      expect(
        getCardSwipeIndicator({
          swipeOffset: 90,
          saved: true,
          savedOnly: false,
        }),
      ).toEqual({
        direction: 'right',
        label: 'Unsave',
        background: 'var(--color-warning-500)',
        willUnsave: true,
        opacity: 0.8,
      });

      // SQLite numeric flag or /saved route (savedOnly: true)
      expect(
        getCardSwipeIndicator({
          swipeOffset: 60,
          saved: 0,
          savedOnly: true,
        }),
      ).toEqual({
        direction: 'right',
        label: 'Unsave',
        background: 'var(--color-warning-500)',
        willUnsave: true,
        opacity: 0.8,
      });
    });

    it('shows Hide or Dislike + Hide on standard left swipes and returns null when savedOnly or isBoostReview holds', () => {
      expect(
        getCardSwipeIndicator({
          swipeOffset: -45,
        }),
      ).toEqual({
        direction: 'left',
        label: 'Hide',
        background: 'var(--color-error-500)',
        willUnsave: false,
        opacity: 0.75,
      });

      expect(
        getCardSwipeIndicator({
          swipeOffset: -(SWIPE_LONG_LEFT_THRESHOLD + 1),
        }),
      ).toEqual({
        direction: 'left',
        label: 'Dislike + Hide',
        background: 'var(--color-error-500)',
        willUnsave: false,
        opacity: 0.8,
      });

      expect(
        getCardSwipeIndicator({
          swipeOffset: -80,
          savedOnly: true,
        }),
      ).toBeNull();

      expect(
        getCardSwipeIndicator({
          swipeOffset: -80,
          isBoostReview: true,
        }),
      ).toBeNull();

      expect(canSwipeCardLeft({ canHide: false })).toBe(false);
      expect(clampCardSwipeOffset(-90, { canHide: false })).toBe(0);
      expect(clampCardSwipeOffset(100, { canHide: false })).toBe(80);
      expect(
        resolveCardSwipeAction({
          dx: -160,
          dy: 5,
          swipeDirection: 'horizontal',
          canHide: false,
        }),
      ).toBeNull();
      expect(
        resolveCardSwipeAction({
          dx: -(SWIPE_LONG_LEFT_THRESHOLD + 1),
          dy: 5,
          swipeDirection: 'horizontal',
          canHide: true,
          canDislike: false,
        }),
      ).toBe('hide');
      expect(
        getCardSwipeIndicator({
          swipeOffset: -80,
          canHide: false,
        }),
      ).toBeNull();
      expect(
        getCardSwipeIndicator({
          swipeOffset: -(SWIPE_LONG_LEFT_THRESHOLD + 1),
          canHide: true,
          canDislike: false,
        })?.label,
      ).toBe('Hide');
    });

    it('resolves unhide/restore actions and Restore indicator on right swipes of hidden or rejected cards while disabling left swipes', () => {
      expect(
        resolveCardSwipeAction({
          dx: SWIPE_ACTION_THRESHOLD + 1,
          dy: 5,
          swipeDirection: 'horizontal',
          isHiddenCard: true,
        }),
      ).toBe('unhide');

      expect(
        resolveCardSwipeAction({
          dx: SWIPE_ACTION_THRESHOLD + 1,
          dy: 5,
          swipeDirection: 'horizontal',
          isHiddenCard: true,
          isRejectedCard: true,
        }),
      ).toBe('restore');

      expect(
        resolveCardSwipeAction({
          dx: -(SWIPE_ACTION_THRESHOLD + 1),
          dy: 5,
          swipeDirection: 'horizontal',
          isHiddenCard: true,
        }),
      ).toBeNull();

      expect(
        getCardSwipeIndicator({
          swipeOffset: SWIPE_ACTION_THRESHOLD,
          isHiddenCard: true,
        }),
      ).toEqual({
        direction: 'right',
        label: 'Restore',
        background: 'var(--color-success-500)',
        willUnsave: false,
        opacity: 0.8,
      });

      expect(
        getCardSwipeIndicator({
          swipeOffset: -80,
          isHiddenCard: true,
        }),
      ).toBeNull();
    });
  });
});
