import { parseHTML } from 'linkedom';
import { describe, expect, it, vi } from 'vitest';
import {
  canSwipeCardLeft,
  clampCardSwipeOffset,
  closeOpenOverflowMenus,
  DEFAULT_OVERFLOW_MENU_HEIGHT,
  getCardSwipeIndicator,
  isWithinOverflowFocusScrollGuard,
  MAX_SWIPE_OFFSET,
  OVERFLOW_FOCUS_SCROLL_GUARD_MS,
  OVERFLOW_MENU_MARGIN,
  resolveCardSwipeAction,
  shouldFlipOverflowMenu,
  SWIPE_ACTION_THRESHOLD,
  SWIPE_LONG_LEFT_THRESHOLD,
  type OverflowMenuElementLike,
} from './article-card-ui';
import { disclosureMenu, isDisclosureOpen } from './disclosure-menu';

describe('article-card-ui utilities', () => {
  describe('shouldFlipOverflowMenu', () => {
    it('flips downward when an upward menu would clip inside #main-content and space exists below', () => {
      expect(
        shouldFlipOverflowMenu({
          triggerTop: 180,
          triggerBottom: 220,
          menuHeight: 152,
          containerTop: 56,
          containerBottom: 844,
          obstructionTop: 780,
        }),
      ).toBe(true);
    });

    it('keeps upward placement when enough room exists above the trigger', () => {
      expect(
        shouldFlipOverflowMenu({
          triggerTop: 220,
          triggerBottom: 260,
          menuHeight: 152,
          containerTop: 56,
          containerBottom: 844,
          obstructionTop: 780,
        }),
      ).toBe(false);
    });

    it('keeps upward placement near .mobile-core-nav at the bottom of #main-content', () => {
      expect(
        shouldFlipOverflowMenu({
          triggerTop: 720,
          triggerBottom: 760,
          menuHeight: 152,
          containerTop: 56,
          containerBottom: 844,
          obstructionTop: 780,
        }),
      ).toBe(false);

      // Even in a short viewport where both directions are tight, a trigger right above
      // .mobile-core-nav keeps upward placement when more space exists above than below.
      expect(
        shouldFlipOverflowMenu({
          triggerTop: 170,
          triggerBottom: 210,
          menuHeight: 152,
          containerTop: 56,
          containerBottom: 300,
          obstructionTop: 236,
        }),
      ).toBe(false);
    });

    it('falls back to default menu height, clamps negative containerTop, and ignores non-obstructing bounds', () => {
      // menuHeight <= 0 uses DEFAULT_OVERFLOW_MENU_HEIGHT (160) + OVERFLOW_MENU_MARGIN (8) = 168
      expect(
        shouldFlipOverflowMenu({
          triggerTop: DEFAULT_OVERFLOW_MENU_HEIGHT + OVERFLOW_MENU_MARGIN - 1,
          triggerBottom: 207,
          menuHeight: 0,
          containerTop: -24,
          containerBottom: 800,
          obstructionTop: null,
        }),
      ).toBe(true);

      expect(
        shouldFlipOverflowMenu({
          triggerTop: DEFAULT_OVERFLOW_MENU_HEIGHT + OVERFLOW_MENU_MARGIN,
          triggerBottom: 208,
          menuHeight: 0,
          containerTop: -24,
          containerBottom: 800,
          obstructionTop: 0,
        }),
      ).toBe(false);

      // Explicit custom margin and omitted containerTop
      expect(
        shouldFlipOverflowMenu({
          triggerTop: 109,
          triggerBottom: 149,
          menuHeight: 100,
          containerBottom: 600,
          margin: 12,
        }),
      ).toBe(true);
    });

    it('compares full <main> bounds in 360px-375px landscape viewports when unobstructed clearances are tight', () => {
      // 740x360 / 640x360 landscape: top space (140) < 162 and unobstructed bottom (296 - 184 = 112) < 162,
      // while full <main> bottom space (360 - 184 = 176) fits the 154px menu above .mobile-core-nav at z-index 35.
      expect(
        shouldFlipOverflowMenu({
          triggerTop: 140,
          triggerBottom: 184,
          menuHeight: 154,
          containerTop: 0,
          containerBottom: 360,
          obstructionTop: 296,
        }),
      ).toBe(true);

      // 667x375 landscape: top space (148) < 162, full <main> bottom space (375 - 192 = 183) >= 162.
      expect(
        shouldFlipOverflowMenu({
          triggerTop: 148,
          triggerBottom: 192,
          menuHeight: 154,
          containerTop: 0,
          containerBottom: 375,
          obstructionTop: 311,
        }),
      ).toBe(true);
    });
  });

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
    });

    it('resolves unhide/restore actions and primary Restore indicator on short left swipes of hidden or rejected cards', () => {
      expect(
        resolveCardSwipeAction({
          dx: -(SWIPE_ACTION_THRESHOLD + 1),
          dy: 5,
          swipeDirection: 'horizontal',
          hidden: true,
        }),
      ).toBe('unhide');

      expect(
        resolveCardSwipeAction({
          dx: -(SWIPE_ACTION_THRESHOLD + 1),
          dy: 5,
          swipeDirection: 'horizontal',
          hidden: true,
          rejected: true,
        }),
      ).toBe('restore');

      expect(
        resolveCardSwipeAction({
          dx: -(SWIPE_LONG_LEFT_THRESHOLD + 1),
          dy: 5,
          swipeDirection: 'horizontal',
          hidden: true,
          rejected: true,
        }),
      ).toBe('thumbs_down');

      expect(
        getCardSwipeIndicator({
          swipeOffset: -60,
          hidden: true,
        }),
      ).toEqual({
        direction: 'left',
        label: 'Restore',
        background: 'var(--color-primary-500)',
        willUnsave: false,
        opacity: 0.8,
      });

      expect(
        getCardSwipeIndicator({
          swipeOffset: -(SWIPE_LONG_LEFT_THRESHOLD + 1),
          rejected: true,
        }),
      ).toEqual({
        direction: 'left',
        label: 'Dislike + Hide',
        background: 'var(--color-error-500)',
        willUnsave: false,
        opacity: 0.8,
      });
    });
  });
});
