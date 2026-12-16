import { describe, expect, it, vi } from 'vitest';
import {
  createOverflowMenuDismissalGuard,
  DEFAULT_OVERFLOW_MENU_GAP_PX,
  getOverflowFallbackMenuHeight,
  getThumbnailKey,
  hasSelectedText,
  isApplePlatform,
  isBrokenThumbnailElement,
  isCardControlTarget,
  isCardLinkTarget,
  MIN_OVERFLOW_MENU_MAX_HEIGHT_PX,
  openUrlInBackgroundTab,
  resolveCardBodyClickAction,
  resolveCardLinkClickAction,
  resolveOverflowMenuLayout,
  resolveOverflowMenuMaxHeight,
  resolveOverflowMenuPlacement,
  shouldPreventCardBodyMiddleMouseDown,
  shouldShowCardThumbnail,
  shouldStartCardSwipe,
} from './article-card';

function makeTarget(matchingSelectors: readonly string[] = []) {
  return {
    closest(selector: string) {
      const candidates = selector.split(',').map((part) => part.trim());
      return candidates.some((candidate) =>
        matchingSelectors.includes(candidate),
      )
        ? {}
        : null;
    },
  };
}

describe('shouldStartCardSwipe and target guards', () => {
  it('blocks mouse pointers and non-primary pointers while allowing touch and pen', () => {
    const bodyTarget = makeTarget();

    expect(
      shouldStartCardSwipe({
        isPrimary: true,
        pointerType: 'mouse',
        button: 0,
        target: bodyTarget,
      }),
    ).toBe(false);

    expect(
      shouldStartCardSwipe({
        isPrimary: false,
        pointerType: 'touch',
        button: 0,
        target: bodyTarget,
      }),
    ).toBe(false);

    expect(
      shouldStartCardSwipe({
        isPrimary: true,
        pointerType: 'touch',
        button: 0,
        target: bodyTarget,
      }),
    ).toBe(true);

    expect(
      shouldStartCardSwipe({
        isPrimary: true,
        pointerType: 'pen',
        target: bodyTarget,
      }),
    ).toBe(true);
  });

  it('excludes interactive card controls and text-node children', () => {
    expect(isCardControlTarget(makeTarget(['button']))).toBe(true);
    expect(isCardControlTarget(makeTarget(['summary']))).toBe(true);
    expect(isCardControlTarget(makeTarget(['[data-article-overflow]']))).toBe(
      true,
    );
    expect(isCardControlTarget(makeTarget(['[data-card-action]']))).toBe(true);

    const textNodeInsideButton = {
      parentElement: makeTarget(['button']),
    };
    expect(
      shouldStartCardSwipe({
        isPrimary: true,
        pointerType: 'touch',
        target: textNodeInsideButton,
      }),
    ).toBe(false);
  });
});

describe('selection-aware and modified card body clicks', () => {
  it('detects active non-empty text selections', () => {
    expect(hasSelectedText(null)).toBe(false);
    expect(
      hasSelectedText({
        isCollapsed: true,
        rangeCount: 1,
        toString: () => 'ignored when collapsed',
      }),
    ).toBe(false);
    expect(
      hasSelectedText({
        isCollapsed: false,
        rangeCount: 0,
        toString: () => 'no ranges',
      }),
    ).toBe(false);
    expect(
      hasSelectedText({
        isCollapsed: false,
        rangeCount: 1,
        toString: () => '   ',
      }),
    ).toBe(false);
    expect(
      hasSelectedText({
        isCollapsed: false,
        rangeCount: 1,
        toString: () => 'Selected summary phrase',
      }),
    ).toBe(true);
  });

  it('opens article on unmodified empty-selection primary clicks', () => {
    expect(
      resolveCardBodyClickAction(
        { button: 0, type: 'click', target: makeTarget() },
        {
          selection: { isCollapsed: true, rangeCount: 0, toString: () => '' },
          now: 5000,
          lastSwipeTime: 1000,
          articleOpenMode: 'app',
        },
      ),
    ).toEqual({ action: 'open-article' });
  });

  it('ignores body clicks when text is selected, target is a.article-card-link or [data-card-action], or within swipe cooldown', () => {
    const linkTarget = makeTarget(['a.article-card-link']);
    const actionLinkTarget = makeTarget(['[data-card-action]']);
    expect(isCardLinkTarget(linkTarget)).toBe(true);
    expect(isCardLinkTarget(actionLinkTarget)).toBe(true);

    expect(
      resolveCardBodyClickAction({
        button: 0,
        type: 'click',
        target: linkTarget,
      }),
    ).toEqual({ action: 'ignore' });
    expect(
      resolveCardBodyClickAction({
        button: 0,
        type: 'click',
        target: actionLinkTarget,
      }),
    ).toEqual({ action: 'ignore' });

    expect(
      resolveCardBodyClickAction(
        { button: 0, type: 'click', target: makeTarget() },
        {
          selection: {
            isCollapsed: false,
            rangeCount: 1,
            toString: () => 'selected text',
          },
        },
      ),
    ).toEqual({ action: 'ignore' });

    expect(
      resolveCardBodyClickAction(
        { button: 0, type: 'click', target: makeTarget() },
        { now: 1200, lastSwipeTime: 1000, swipeCooldownMs: 300 },
      ),
    ).toEqual({ action: 'ignore' });

    expect(
      resolveCardBodyClickAction({
        button: 0,
        type: 'click',
        defaultPrevented: true,
        target: makeTarget(),
      }),
    ).toEqual({ action: 'ignore' });
  });

  it('opens new tab with queue or external-open tracking on Cmd/Ctrl/Shift clicks and middle-button auxclick', () => {
    expect(
      resolveCardBodyClickAction(
        { button: 0, metaKey: true, type: 'click', target: makeTarget() },
        { articleOpenMode: 'app' },
      ),
    ).toEqual({
      action: 'open-new-tab',
      writeQueue: true,
      recordExternalOpen: false,
    });

    expect(
      resolveCardBodyClickAction(
        { button: 0, metaKey: true, type: 'click', target: makeTarget() },
        { articleOpenMode: 'tab' },
      ),
    ).toEqual({
      action: 'open-new-tab',
      writeQueue: false,
      recordExternalOpen: true,
    });

    expect(
      resolveCardBodyClickAction(
        { button: 0, ctrlKey: true, type: 'click', target: makeTarget() },
        { articleOpenMode: 'tab' },
      ),
    ).toEqual({
      action: 'open-new-tab',
      writeQueue: false,
      recordExternalOpen: true,
    });

    expect(
      resolveCardBodyClickAction(
        { button: 0, shiftKey: true, type: 'click', target: makeTarget() },
        { articleOpenMode: 'archive' },
      ),
    ).toEqual({
      action: 'open-new-tab',
      writeQueue: true,
      recordExternalOpen: false,
    });

    expect(
      resolveCardBodyClickAction(
        { button: 0, shiftKey: true, type: 'click', target: makeTarget() },
        { articleOpenMode: 'tab' },
      ),
    ).toEqual({
      action: 'open-new-tab',
      writeQueue: false,
      recordExternalOpen: true,
    });

    expect(
      resolveCardBodyClickAction(
        { button: 1, type: 'auxclick', target: makeTarget() },
        { articleOpenMode: 'app' },
      ),
    ).toEqual({
      action: 'open-new-tab',
      writeQueue: true,
      recordExternalOpen: false,
    });

    expect(
      resolveCardBodyClickAction(
        { button: 1, type: 'auxclick', target: makeTarget() },
        { articleOpenMode: 'tab' },
      ),
    ).toEqual({
      action: 'open-new-tab',
      writeQueue: false,
      recordExternalOpen: true,
    });

    // Right-click auxclick and Alt clicks (including Alt+Shift/Ctrl) are ignored.
    expect(
      resolveCardBodyClickAction({
        button: 2,
        type: 'auxclick',
        target: makeTarget(),
      }),
    ).toEqual({ action: 'ignore' });

    expect(
      resolveCardBodyClickAction({
        button: 0,
        altKey: true,
        type: 'click',
        target: makeTarget(),
      }),
    ).toEqual({ action: 'ignore' });

    expect(
      resolveCardBodyClickAction(
        {
          button: 0,
          altKey: true,
          shiftKey: true,
          type: 'click',
          target: makeTarget(),
        },
        { articleOpenMode: 'tab' },
      ),
    ).toEqual({ action: 'ignore' });
  });

  it('classifies a.article-card-link modified and middle clicks for external open tracking while ignoring right clicks, Alt clicks, selections, and swipe cooldowns', () => {
    const linkTarget = makeTarget(['a.article-card-link']);

    // Unmodified primary click and keyboard activation (detail === 0)
    expect(
      resolveCardLinkClickAction(
        { button: 0, detail: 1, type: 'click', target: linkTarget },
        { articleOpenMode: 'tab' },
      ),
    ).toEqual({ action: 'open-article' });

    expect(
      resolveCardLinkClickAction(
        { button: 0, detail: 0, type: 'click', target: linkTarget },
        {
          articleOpenMode: 'tab',
          selection: {
            isCollapsed: false,
            rangeCount: 1,
            toString: () => 'elsewhere selected',
          },
        },
      ),
    ).toEqual({ action: 'open-article' });

    // Modified primary clicks and middle auxclick in tab mode record external open
    for (const event of [
      { button: 0, metaKey: true, type: 'click' },
      { button: 0, ctrlKey: true, type: 'click' },
      { button: 0, shiftKey: true, type: 'click' },
      { button: 1, type: 'auxclick' },
    ]) {
      expect(
        resolveCardLinkClickAction(
          { ...event, target: linkTarget },
          { articleOpenMode: 'tab' },
        ),
      ).toEqual({
        action: 'allow-new-tab',
        writeQueue: false,
        recordExternalOpen: true,
      });

      expect(
        resolveCardLinkClickAction(
          { ...event, target: linkTarget },
          { articleOpenMode: 'app' },
        ),
      ).toEqual({
        action: 'allow-new-tab',
        writeQueue: true,
        recordExternalOpen: false,
      });
    }

    // Right clicks and Alt clicks keep native browser behavior without recording open
    expect(
      resolveCardLinkClickAction(
        { button: 2, type: 'auxclick', target: linkTarget },
        { articleOpenMode: 'tab' },
      ),
    ).toEqual({ action: 'ignore' });

    expect(
      resolveCardLinkClickAction(
        { button: 2, type: 'click', target: linkTarget },
        { articleOpenMode: 'tab' },
      ),
    ).toEqual({ action: 'ignore' });

    expect(
      resolveCardLinkClickAction(
        { button: 0, altKey: true, type: 'click', target: linkTarget },
        { articleOpenMode: 'tab' },
      ),
    ).toEqual({ action: 'ignore' });

    expect(
      resolveCardLinkClickAction(
        { button: 1, altKey: true, type: 'auxclick', target: linkTarget },
        { articleOpenMode: 'tab' },
      ),
    ).toEqual({ action: 'ignore' });

    // Active pointer text selection and post-swipe cooldown prevent navigation and skip open recording
    const activeSelection = {
      isCollapsed: false,
      rangeCount: 1,
      toString: () => 'selected headline',
    };
    expect(
      resolveCardLinkClickAction(
        {
          button: 0,
          detail: 1,
          metaKey: true,
          type: 'click',
          target: linkTarget,
        },
        { selection: activeSelection, articleOpenMode: 'tab' },
      ),
    ).toEqual({ action: 'prevent-default' });

    expect(
      resolveCardLinkClickAction(
        { button: 1, type: 'auxclick', target: linkTarget },
        { selection: activeSelection, articleOpenMode: 'tab' },
      ),
    ).toEqual({ action: 'prevent-default' });

    expect(
      resolveCardLinkClickAction(
        { button: 0, ctrlKey: true, type: 'click', target: linkTarget },
        {
          now: 1150,
          lastSwipeTime: 1000,
          swipeCooldownMs: 300,
          articleOpenMode: 'tab',
        },
      ),
    ).toEqual({ action: 'prevent-default' });

    expect(
      resolveCardLinkClickAction(
        { button: 1, type: 'auxclick', target: linkTarget },
        {
          now: 1150,
          lastSwipeTime: 1000,
          swipeCooldownMs: 300,
          articleOpenMode: 'tab',
        },
      ),
    ).toEqual({ action: 'prevent-default' });
  });

  it('prevents mousedown autoscroll only on middle-click outside card link', () => {
    expect(
      shouldPreventCardBodyMiddleMouseDown({
        button: 1,
        target: makeTarget(),
      }),
    ).toBe(true);

    expect(
      shouldPreventCardBodyMiddleMouseDown({
        button: 0,
        target: makeTarget(),
      }),
    ).toBe(false);

    expect(
      shouldPreventCardBodyMiddleMouseDown({
        button: 1,
        target: makeTarget(['a.article-card-link']),
      }),
    ).toBe(false);

    expect(
      shouldPreventCardBodyMiddleMouseDown({
        button: 1,
        defaultPrevented: true,
        target: makeTarget(),
      }),
    ).toBe(false);
  });
});

describe('createOverflowMenuDismissalGuard', () => {
  it('closes open menus on outside pointerdown and blocks the next click or auxclick once', () => {
    vi.useFakeTimers();
    try {
      const guard = createOverflowMenuDismissalGuard();
      const menu = { open: true };

      const dismissed = guard.handlePointerDown({ target: makeTarget() }, [
        menu,
      ]);
      expect(dismissed).toBe(true);
      expect(menu.open).toBe(false);
      expect(guard.isArmed()).toBe(true);

      const preventDefault = vi.fn();
      const stopPropagation = vi.fn();
      const stopImmediatePropagation = vi.fn();

      expect(
        guard.shouldSuppressClick({
          preventDefault,
          stopPropagation,
          stopImmediatePropagation,
        }),
      ).toBe(true);
      expect(preventDefault).toHaveBeenCalledOnce();
      expect(stopPropagation).toHaveBeenCalledOnce();
      expect(stopImmediatePropagation).toHaveBeenCalledOnce();
      expect(guard.isArmed()).toBe(false);

      // Subsequent click is not suppressed.
      expect(
        guard.shouldSuppressClick({
          preventDefault,
          stopPropagation,
          stopImmediatePropagation,
        }),
      ).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('ignores pointerdown when no menu is open or target is inside the open menu', () => {
    const guard = createOverflowMenuDismissalGuard();
    const closedMenu = { open: false };
    expect(
      guard.handlePointerDown({ target: makeTarget() }, [closedMenu]),
    ).toBe(false);
    expect(guard.isArmed()).toBe(false);

    const openMenu = { open: true };
    const insideTarget = makeTarget(['[data-article-overflow][open]']);
    expect(guard.handlePointerDown({ target: insideTarget }, [openMenu])).toBe(
      false,
    );
    expect(openMenu.open).toBe(true);
    expect(guard.isArmed()).toBe(false);

    // Tapping a peer closed [data-article-overflow] trigger closes the open menu
    // without arming click suppression so the peer menu opens on the first tap.
    const peerTriggerTarget = makeTarget(['[data-article-overflow]']);
    expect(
      guard.handlePointerDown({ target: peerTriggerTarget }, [openMenu]),
    ).toBe(true);
    expect(openMenu.open).toBe(false);
    expect(guard.isArmed()).toBe(false);
    expect(guard.shouldSuppressClick({})).toBe(false);
  });

  it('clears armed click suppression on pointercancel or after timeout', () => {
    vi.useFakeTimers();
    try {
      let currentNow = 1000;
      const guard = createOverflowMenuDismissalGuard({
        now: () => currentNow,
        suppressTimeoutMs: 400,
        postPointerUpWindowMs: 80,
      });

      const menuA = { open: true };
      guard.handlePointerDown({ target: makeTarget() }, [menuA]);
      expect(guard.isArmed()).toBe(true);

      // Aborted touch scroll fires pointercancel -> disarms immediately.
      guard.handlePointerCancel();
      expect(guard.isArmed()).toBe(false);
      expect(guard.shouldSuppressClick({})).toBe(false);

      // Gesture without click expires after timeout so next tap works.
      const menuB = { open: true };
      guard.handlePointerDown({ target: makeTarget() }, [menuB]);
      expect(guard.isArmed()).toBe(true);

      guard.handlePointerUp();
      currentNow += 90;
      vi.advanceTimersByTime(90);

      expect(guard.isArmed()).toBe(false);
      expect(guard.shouldSuppressClick({})).toBe(false);

      // Clickless gesture (e.g. context-menu or cross-element drag) followed
      // immediately by a fresh primary tap when no menu is open disarms on pointerdown.
      const menuC = { open: true };
      guard.handlePointerDown({ target: makeTarget(), isPrimary: true }, [
        menuC,
      ]);
      expect(menuC.open).toBe(false);
      expect(guard.isArmed()).toBe(true);

      expect(
        guard.handlePointerDown(
          { target: makeTarget(['[data-article-overflow]']), isPrimary: true },
          [menuC],
        ),
      ).toBe(false);
      expect(guard.isArmed()).toBe(false);
      expect(guard.shouldSuppressClick({})).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('resolveOverflowMenuPlacement and resolveOverflowMenuLayout', () => {
  it('keeps bottom-full ("up") when #main-content top clearance fits the menu', () => {
    expect(
      resolveOverflowMenuPlacement({
        triggerTop: 320,
        triggerBottom: 364,
        menuHeight: 152,
        containerTop: 56,
        containerBottom: 844,
        viewportHeight: 844,
        mobileNavHeight: 64,
      }),
    ).toBe('up');

    expect(
      resolveOverflowMenuLayout({
        triggerTop: 220,
        triggerBottom: 260,
        menuHeight: 152,
        containerTop: 56,
        containerBottom: 844,
        viewportHeight: 844,
        mobileNavHeight: 64,
      }),
    ).toEqual({
      placement: 'up',
      maxHeight: 156,
    });
  });

  it('flips to top-full ("down") when clipped by #main-content top edge even if viewport top would fit', () => {
    expect(
      resolveOverflowMenuPlacement({
        triggerTop: 150,
        triggerBottom: 194,
        menuHeight: 152,
        containerTop: 56,
        containerBottom: 800,
        viewportHeight: 800,
        mobileNavHeight: 64,
      }),
    ).toBe('down');

    // triggerTop (180) >= 160 would fit against viewport top (0), so containerTop (56) drives the flip.
    expect(
      resolveOverflowMenuLayout({
        triggerTop: 180,
        triggerBottom: 220,
        menuHeight: 152,
        containerTop: 56,
        containerBottom: 844,
        viewportHeight: 844,
        mobileNavHeight: 64,
      }),
    ).toEqual({
      placement: 'down',
      maxHeight: 616,
    });
  });

  it('subtracts .mobile-core-nav height from bottom clearance so menus stay above mobile nav', () => {
    expect(
      resolveOverflowMenuLayout({
        triggerTop: 720,
        triggerBottom: 760,
        menuHeight: 152,
        containerTop: 56,
        containerBottom: 844,
        viewportHeight: 844,
        mobileNavHeight: 64,
      }),
    ).toEqual({
      placement: 'up',
      maxHeight: 656,
    });

    // Without subtracting mobileNavHeight (64), bottom clearance would be 150 > topClearance (130),
    // which would overlap .mobile-core-nav. With mobileNavHeight subtracted, bottomClearance is 86 < 130.
    expect(
      resolveOverflowMenuPlacement({
        triggerTop: 186,
        triggerBottom: 650,
        menuHeight: 152,
        containerTop: 56,
        containerBottom: 800,
        viewportHeight: 800,
        mobileNavHeight: 64,
      }),
    ).toBe('up');
  });

  it('clamps negative bounds and non-positive menu heights, applies default and custom gaps, and breaks tight-viewport ties', () => {
    expect(
      resolveOverflowMenuPlacement({
        triggerTop: 100 + DEFAULT_OVERFLOW_MENU_GAP_PX - 1,
        triggerBottom: 147,
        menuHeight: 100,
        containerTop: -24,
        viewportHeight: 800,
      }),
    ).toBe('down');

    expect(
      resolveOverflowMenuPlacement({
        triggerTop: 100 + DEFAULT_OVERFLOW_MENU_GAP_PX,
        triggerBottom: 148,
        menuHeight: 100,
        containerTop: -24,
        viewportHeight: 800,
      }),
    ).toBe('up');

    // Non-positive menuHeight and mobileNavHeight clamp cleanly at 0.
    expect(
      resolveOverflowMenuPlacement({
        triggerTop: DEFAULT_OVERFLOW_MENU_GAP_PX - 1,
        triggerBottom: 47,
        menuHeight: 0,
        containerTop: -24,
        viewportHeight: 800,
        mobileNavHeight: 0,
      }),
    ).toBe('down');

    expect(
      resolveOverflowMenuPlacement({
        triggerTop: DEFAULT_OVERFLOW_MENU_GAP_PX,
        triggerBottom: 48,
        menuHeight: -10,
        containerTop: -24,
        viewportHeight: 800,
        mobileNavHeight: -20,
      }),
    ).toBe('up');

    expect(
      resolveOverflowMenuPlacement({
        triggerTop: 111,
        triggerBottom: 151,
        menuHeight: 100,
        viewportHeight: 600,
        gap: 12,
      }),
    ).toBe('down');

    expect(
      resolveOverflowMenuPlacement({
        triggerTop: 112,
        triggerBottom: 152,
        menuHeight: 100,
        viewportHeight: 600,
        gap: 12,
      }),
    ).toBe('up');

    // Tight viewport where neither side fits: chooses "down" only when bottom clearance > topClearance
    expect(
      resolveOverflowMenuPlacement({
        triggerTop: 120,
        triggerBottom: 160,
        menuHeight: 152,
        containerTop: 56,
        containerBottom: 300,
        viewportHeight: 300,
        mobileNavHeight: 64,
      }),
    ).toBe('down');

    expect(
      resolveOverflowMenuLayout({
        triggerTop: 170,
        triggerBottom: 210,
        menuHeight: 152,
        containerTop: 56,
        containerBottom: 300,
        viewportHeight: 300,
        mobileNavHeight: 64,
      }),
    ).toEqual({
      placement: 'up',
      maxHeight: 106,
    });
  });

  it('uses full <main> bounds and computes unclipped maxHeight across 360px-375px landscape viewports', () => {
    // 667x375 landscape: mid-viewport trigger flips downward over .mobile-core-nav (z-index 35 > 30)
    // where full <main> clearance fits all three 44px items (154px).
    const landscape375 = resolveOverflowMenuLayout({
      triggerTop: 148,
      triggerBottom: 192,
      menuHeight: 154,
      containerTop: 0,
      containerBottom: 375,
      viewportHeight: 375,
      mobileNavHeight: 64,
    });
    expect(landscape375).toEqual({
      placement: 'down',
      maxHeight: 175,
    });

    // 740x360 and 640x360 landscape: mid-viewport trigger flips downward with 168px maxHeight (>= 154px).
    const landscape360Down = resolveOverflowMenuLayout({
      triggerTop: 140,
      triggerBottom: 184,
      menuHeight: 154,
      containerTop: 0,
      containerBottom: 360,
      viewportHeight: 360,
      mobileNavHeight: 64,
    });
    expect(landscape360Down).toEqual({
      placement: 'down',
      maxHeight: 168,
    });

    // Lower trigger on 640x360 opens upward with enough room above for all three 44px buttons.
    const landscape360Up = resolveOverflowMenuLayout({
      triggerTop: 220,
      triggerBottom: 264,
      menuHeight: 154,
      containerTop: 0,
      containerBottom: 360,
      viewportHeight: 360,
      mobileNavHeight: 64,
    });
    expect(landscape360Up).toEqual({
      placement: 'up',
      maxHeight: 212,
    });

    // Sub-320px ultra-short viewport bounds maxHeight inside <main> while keeping >= 1 full 44px button floor.
    const ultraShort = resolveOverflowMenuLayout({
      triggerTop: 96,
      triggerBottom: 140,
      menuHeight: 154,
      containerTop: 0,
      containerBottom: 280,
      viewportHeight: 280,
      mobileNavHeight: 64,
    });
    expect(ultraShort).toEqual({
      placement: 'down',
      maxHeight: 132,
    });

    expect(
      resolveOverflowMenuMaxHeight(
        {
          triggerTop: 20,
          triggerBottom: 64,
          menuHeight: 154,
          viewportHeight: 90,
        },
        'down',
      ),
    ).toBe(MIN_OVERFLOW_MENU_MAX_HEIGHT_PX);
  });

  it('accounts for combined 100px mobile chrome (.mobile-core-nav + .mobile-status-strip) and tight landscape fallback', () => {
    // Portrait mobile with visible .mobile-status-strip (64px nav + 36px strip = 100px):
    // mid-lower trigger opens upward above the status strip when top clearance fits.
    expect(
      resolveOverflowMenuLayout({
        triggerTop: 220,
        triggerBottom: 264,
        menuHeight: 154,
        containerTop: 0,
        containerBottom: 667,
        viewportHeight: 667,
        mobileNavHeight: 100,
      }),
    ).toEqual({
      placement: 'up',
      maxHeight: 212,
    });

    // Near-top trigger flips downward within unobstructed clearance above the 100px chrome.
    expect(
      resolveOverflowMenuLayout({
        triggerTop: 120,
        triggerBottom: 164,
        menuHeight: 154,
        containerTop: 0,
        containerBottom: 667,
        viewportHeight: 667,
        mobileNavHeight: 100,
      }),
    ).toEqual({
      placement: 'down',
      maxHeight: 495,
    });

    // Tight 667x375 landscape with visible .mobile-status-strip (100px chrome):
    // unobstructed clearance is tight, so it falls back to downward over both
    // bars (open card z-index 38 > .mobile-status-strip 35 > .mobile-core-nav 30).
    expect(
      resolveOverflowMenuLayout({
        triggerTop: 148,
        triggerBottom: 192,
        menuHeight: 154,
        containerTop: 0,
        containerBottom: 375,
        viewportHeight: 375,
        mobileNavHeight: 100,
      }),
    ).toEqual({
      placement: 'down',
      maxHeight: 175,
    });

    // Tight 640x320 landscape with 100px chrome where neither top nor full bottom
    // fits 154px + gap: tight-container fallback picks the larger full-bottom clearance.
    expect(
      resolveOverflowMenuLayout({
        triggerTop: 120,
        triggerBottom: 164,
        menuHeight: 154,
        containerTop: 0,
        containerBottom: 320,
        viewportHeight: 320,
        mobileNavHeight: 100,
      }),
    ).toEqual({
      placement: 'down',
      maxHeight: 148,
    });
  });

  it('accounts for the Open in reader menu item in fallbackMenuHeight and resolveOverflowMenuLayout', () => {
    expect(
      getOverflowFallbackMenuHeight({
        savedOnly: false,
        isDesktop: true,
        includeReaderLink: false,
      }),
    ).toBe(106);
    expect(
      getOverflowFallbackMenuHeight({
        savedOnly: false,
        isDesktop: true,
        includeReaderLink: true,
      }),
    ).toBe(154);
    expect(
      getOverflowFallbackMenuHeight({
        savedOnly: false,
        isDesktop: false,
        includeReaderLink: false,
      }),
    ).toBe(154);
    expect(
      getOverflowFallbackMenuHeight({
        savedOnly: false,
        isDesktop: false,
        includeReaderLink: true,
      }),
    ).toBe(202);
    expect(
      getOverflowFallbackMenuHeight({
        savedOnly: true,
        isDesktop: false,
        includeReaderLink: true,
      }),
    ).toBe(154);

    // Top clearance is 190 - 56 = 134px: fits 106px + 8px gap ('up'), but flips to 'down'
    // when includeReaderLink raises desktop fallbackMenuHeight to 154px + 8px = 162px.
    expect(
      resolveOverflowMenuPlacement({
        triggerTop: 190,
        triggerBottom: 234,
        menuHeight: getOverflowFallbackMenuHeight({
          isDesktop: true,
          includeReaderLink: false,
        }),
        containerTop: 56,
        containerBottom: 800,
        viewportHeight: 800,
      }),
    ).toBe('up');

    expect(
      resolveOverflowMenuPlacement({
        triggerTop: 190,
        triggerBottom: 234,
        menuHeight: getOverflowFallbackMenuHeight({
          isDesktop: true,
          includeReaderLink: true,
        }),
        containerTop: 56,
        containerBottom: 800,
        viewportHeight: 800,
      }),
    ).toBe('down');

    // Combined landscape layout + 4-item mobile tab-mode menu (202px):
    // chooses the larger <main> side and bounds maxHeight inside <main> so items scroll cleanly without clipping.
    const tabMobileLandscape = resolveOverflowMenuLayout({
      triggerTop: 140,
      triggerBottom: 184,
      menuHeight: getOverflowFallbackMenuHeight({
        savedOnly: false,
        isDesktop: false,
        includeReaderLink: true,
      }),
      containerTop: 0,
      containerBottom: 375,
      viewportHeight: 375,
      mobileNavHeight: 64,
    });
    expect(tabMobileLandscape).toEqual({
      placement: 'down',
      maxHeight: 183,
    });
  });
});

describe('openUrlInBackgroundTab', () => {
  it('dispatches Ctrl+click on non-Apple platforms and Cmd+click on Apple platforms while cleaning up the temporary anchor', () => {
    expect(isApplePlatform('MacIntel')).toBe(true);
    expect(isApplePlatform('iPhone')).toBe(true);
    expect(isApplePlatform('Linux x86_64')).toBe(false);

    const capturedInits: MouseEventInit[] = [];
    const appendChild = vi.fn();
    const remove = vi.fn();
    let createdAnchor: {
      href: string;
      target: string;
      rel: string;
      style: { display?: string };
      dispatchEvent: (_event: MouseEvent) => boolean;
      remove: () => void;
    } | null = null;

    const doc = {
      body: { appendChild },
      createElement: vi.fn(() => {
        createdAnchor = {
          href: '',
          target: '',
          rel: '',
          style: {},
          dispatchEvent: vi.fn(() => true),
          remove,
        };
        return createdAnchor;
      }),
    };
    const winOpen = vi.fn();

    const linuxResult = openUrlInBackgroundTab('https://example.com/story', {
      doc,
      win: { open: winOpen, navigator: { platform: 'Linux x86_64' } },
      createClickEvent: (init) => {
        capturedInits.push(init);
        return init as unknown as MouseEvent;
      },
    });

    expect(linuxResult).toBe('synthetic-click');
    expect(createdAnchor).toMatchObject({
      href: 'https://example.com/story',
      target: '_blank',
      rel: 'noopener noreferrer',
      style: { display: 'none' },
    });
    expect(appendChild).toHaveBeenCalledOnce();
    expect(remove).toHaveBeenCalledOnce();
    expect(capturedInits[0]).toMatchObject({
      bubbles: true,
      cancelable: true,
      button: 0,
      ctrlKey: true,
      metaKey: false,
    });
    expect(winOpen).not.toHaveBeenCalled();

    const macResult = openUrlInBackgroundTab('https://example.com/mac-story', {
      doc,
      win: { open: winOpen, navigator: { platform: 'MacIntel' } },
      createClickEvent: (init) => {
        capturedInits.push(init);
        return init as unknown as MouseEvent;
      },
    });

    expect(macResult).toBe('synthetic-click');
    expect(capturedInits[1]).toMatchObject({
      ctrlKey: false,
      metaKey: true,
    });
    expect(winOpen).not.toHaveBeenCalled();
  });

  it('falls back to window.open when synthetic click is cancelled or throws and ignores blank URLs', () => {
    const removeOnCancel = vi.fn();
    const winOpen = vi.fn();

    // Cancelled dispatchEvent -> window.open fallback
    const cancelledResult = openUrlInBackgroundTab(
      'https://example.com/cancelled',
      {
        doc: {
          body: { appendChild: vi.fn() },
          createElement: () => ({
            href: '',
            target: '',
            rel: '',
            dispatchEvent: () => false,
            remove: removeOnCancel,
          }),
        },
        win: { open: winOpen },
        createClickEvent: (init) => init as unknown as MouseEvent,
      },
    );
    expect(cancelledResult).toBe('window-open');
    expect(removeOnCancel).toHaveBeenCalledOnce();
    expect(winOpen).toHaveBeenCalledWith(
      'https://example.com/cancelled',
      '_blank',
      'noopener,noreferrer',
    );

    // Throwing dispatchEvent -> window.open fallback
    winOpen.mockClear();
    const removeOnThrow = vi.fn();
    const thrownResult = openUrlInBackgroundTab('https://example.com/throws', {
      doc: {
        body: { appendChild: vi.fn() },
        createElement: () => ({
          href: '',
          target: '',
          rel: '',
          dispatchEvent: () => {
            throw new Error('Blocked synthetic click');
          },
          remove: removeOnThrow,
        }),
      },
      win: { open: winOpen },
      createClickEvent: (init) => init as unknown as MouseEvent,
    });
    expect(thrownResult).toBe('window-open');
    expect(removeOnThrow).toHaveBeenCalledOnce();
    expect(winOpen).toHaveBeenCalledWith(
      'https://example.com/throws',
      '_blank',
      'noopener,noreferrer',
    );

    expect(openUrlInBackgroundTab('   ', { win: { open: winOpen } })).toBe(
      'ignored',
    );
  });
});

describe('broken thumbnail helpers', () => {
  it('keys broken thumbnails by article ID and image_url and resets when URL changes', () => {
    const broken = new Set<string>();
    const key1 = getThumbnailKey('art-1', 'https://cdn.example.com/404.jpg');
    expect(key1).not.toBeNull();
    if (key1) broken.add(key1);

    expect(
      shouldShowCardThumbnail(
        { id: 'art-1', image_url: 'https://cdn.example.com/404.jpg' },
        broken,
      ),
    ).toBe(false);

    // Different article with same URL or same article with updated URL still renders.
    expect(
      shouldShowCardThumbnail(
        { id: 'art-2', image_url: 'https://cdn.example.com/404.jpg' },
        broken,
      ),
    ).toBe(true);
    expect(
      shouldShowCardThumbnail(
        { id: 'art-1', image_url: 'https://cdn.example.com/valid.jpg' },
        broken,
      ),
    ).toBe(true);
    expect(
      shouldShowCardThumbnail({ id: 'art-1', image_url: null }, broken),
    ).toBe(false);
  });

  it('detects pre-hydration broken images without false-flagging pending lazy images', () => {
    // Pre-hydration 404: complete === true && naturalWidth === 0
    expect(isBrokenThumbnailElement({ complete: true, naturalWidth: 0 })).toBe(
      true,
    );
    // Loaded valid image
    expect(
      isBrokenThumbnailElement({ complete: true, naturalWidth: 640 }),
    ).toBe(false);
    // Unstarted lazy-loaded image: complete === false && naturalWidth === 0
    expect(isBrokenThumbnailElement({ complete: false, naturalWidth: 0 })).toBe(
      false,
    );
    expect(isBrokenThumbnailElement(null)).toBe(false);
  });
});
