<script lang="ts">
  import { getContext, onMount, tick } from 'svelte';
  import { fly } from 'svelte/transition';
  import { getToasts } from '#lib/stores/toast.svelte.ts';
  import {
    createFocusGuard,
    findElementById,
    focusFirstConnected,
    type FocusGuard,
  } from '#lib/utils/focus.ts';
  import {
    hasShortcutModifiers,
    isModalTargetOrOpen,
    SHORTCUT_SHELL_CONTEXT_KEY,
    type ShortcutShellContext,
  } from '#lib/utils/keyboard-shortcuts.ts';

  let {
    inert = false,
    fallbackFocusTarget = null,
    suppressed = false,
    offline = false,
  }: {
    inert?: boolean;
    fallbackFocusTarget?: HTMLElement | null;
    suppressed?: boolean;
    offline?: boolean;
  } = $props();

  const toasts = getToasts();
  const shortcutShell = getContext<ShortcutShellContext | undefined>(
    SHORTCUT_SHELL_CONTEXT_KEY,
  );

  let showBanner = $state(false);
  let platform = $state<'ios' | 'android' | 'other'>('other');
  let deferredPrompt = $state<any>(null);
  let bannerEl = $state<HTMLDivElement | null>(null);

  const isVisible = $derived(showBanner && !suppressed && toasts.length === 0);

  function readDismissedFlag(): boolean {
    try {
      return (
        typeof localStorage !== 'undefined' &&
        Boolean(localStorage.getItem('pwa-banner-dismissed'))
      );
    } catch {
      return false;
    }
  }

  function persistDismissedFlag(): void {
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem('pwa-banner-dismissed', 'true');
      }
    } catch {
      // Ignore storage exceptions in private or sandboxed browser contexts.
    }
  }

  function prefersReducedMotion(): boolean {
    if (typeof window === 'undefined') return false;
    return Boolean(
      window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches,
    );
  }

  function getBannerTransitionParams(): { y: number; duration: number } {
    return prefersReducedMotion()
      ? { y: 0, duration: 0 }
      : { y: 100, duration: 500 };
  }

  onMount(() => {
    // Check if already dismissed
    if (readDismissedFlag()) return;

    // Check if already in standalone mode
    const isStandalone =
      Boolean(window.matchMedia?.('(display-mode: standalone)')?.matches) ||
      Boolean(
        (window.navigator as Navigator & { standalone?: boolean }).standalone,
      ) ||
      Boolean(document.referrer?.includes('android-app://'));

    if (isStandalone) return;

    // Detect platform
    const ua = navigator.userAgent;
    const isIOS = /iPad|iPhone|iPod/.test(ua);
    const isAndroid = /Android/.test(ua);

    let iosTimer: ReturnType<typeof setTimeout> | null = null;
    const handleBeforeInstallPrompt = (e: Event) => {
      // Prevent the mini-infobar from appearing on mobile
      e.preventDefault();
      // Stash the event so it can be triggered later.
      deferredPrompt = e;
      // Show our custom banner
      showBanner = true;
    };
    const handleAppInstalled = () => {
      if (iosTimer !== null) {
        clearTimeout(iosTimer);
        iosTimer = null;
      }
      deferredPrompt = null;
      dismiss();
    };

    window.addEventListener('appinstalled', handleAppInstalled);

    if (isIOS) {
      platform = 'ios';
      // Wait a bit before showing on iOS to not be too intrusive
      iosTimer = setTimeout(() => {
        iosTimer = null;
        showBanner = true;
      }, 3000);
    } else if (isAndroid) {
      platform = 'android';
      window.addEventListener('beforeinstallprompt', handleBeforeInstallPrompt);
    }

    return () => {
      if (iosTimer !== null) {
        clearTimeout(iosTimer);
        iosTimer = null;
      }
      window.removeEventListener('appinstalled', handleAppInstalled);
      window.removeEventListener(
        'beforeinstallprompt',
        handleBeforeInstallPrompt,
      );
    };
  });

  $effect(() => {
    if (!isVisible || inert || typeof document === 'undefined') return;

    const handleKeydown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (
        event.defaultPrevented ||
        event.repeat ||
        event.shiftKey ||
        hasShortcutModifiers(event)
      ) {
        return;
      }
      if (isModalTargetOrOpen(event.target, document)) return;

      event.preventDefault();
      dismiss();
    };

    document.addEventListener('keydown', handleKeydown);
    return () => {
      document.removeEventListener('keydown', handleKeydown);
    };
  });

  async function dismissBanner(
    guard: FocusGuard = createFocusGuard(() => bannerEl),
  ) {
    showBanner = false;
    persistDismissedFlag();
    if (!guard.hadFocus) {
      return;
    }
    if (
      inert ||
      (typeof document !== 'undefined' && isModalTargetOrOpen(null, document))
    ) {
      return;
    }
    await tick();
    if (
      inert ||
      !guard.shouldRestore() ||
      (typeof document !== 'undefined' && isModalTargetOrOpen(null, document))
    ) {
      return;
    }
    if (fallbackFocusTarget) {
      const focused = focusFirstConnected(
        [() => fallbackFocusTarget, () => findElementById('main-content')],
        { preventScroll: true },
      );
      if (focused) return;
    }
    if (shortcutShell) {
      shortcutShell.focusMainContent();
      return;
    }
    focusFirstConnected([() => findElementById('main-content')], {
      preventScroll: true,
    });
  }

  async function handleInstall() {
    const guard = createFocusGuard(() => bannerEl);
    if (platform === 'android' && deferredPrompt) {
      const promptEvent = deferredPrompt;
      try {
        await promptEvent.prompt();
        await promptEvent.userChoice;
      } catch {
        // Dismiss cleanly if the browser install prompt throws or rejects.
      } finally {
        deferredPrompt = null;
        await dismissBanner(guard);
      }
    } else {
      // For iOS or if prompt is missing, just dismiss (instructions already shown)
      await dismissBanner(guard);
    }
  }

  function dismiss() {
    void dismissBanner();
  }
</script>

{#if isVisible}
  <div
    bind:this={bannerEl}
    data-pwa-banner
    role="region"
    aria-label="Install Feed Me Maybe"
    inert={inert || undefined}
    class="fixed left-4 right-4 z-40 md:bottom-8 md:left-auto md:right-8 md:max-w-sm {offline
      ? 'bottom-[calc(var(--fmm-mobile-nav-height)+var(--fmm-mobile-status-height)+1rem+env(safe-area-inset-bottom))]'
      : 'bottom-[calc(var(--fmm-mobile-nav-height)+1rem+env(safe-area-inset-bottom))]'}"
    transition:fly={getBannerTransitionParams()}
  >
    <div
      class="glass-card flex flex-col gap-4 border-[var(--fmm-rule-strong)] p-5"
    >
      <div class="flex items-start justify-between">
        <div class="flex items-center gap-3">
          <div
            class="flex h-10 w-10 shrink-0 items-center justify-center border border-[var(--fmm-accent-border)] bg-[var(--fmm-surface-active)] text-[var(--fmm-accent-fg)]"
          >
            <svg
              xmlns="http://www.w3.org/2000/svg"
              width="24"
              height="24"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
              stroke-linejoin="round"
            >
              <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" /><polyline
                points="7 10 12 15 17 10"
              /><line x1="12" y1="15" x2="12" y2="3" />
            </svg>
          </div>
          <div>
            <h3 class="text-sm font-bold text-[var(--fmm-ink)]">
              Install Feed Me Maybe
            </h3>
            <p class="text-xs text-[var(--fmm-ink-muted)]">
              Add to your home screen for the best experience.
            </p>
          </div>
        </div>
        <button
          type="button"
          class="btn-icon -mr-2 -mt-2 text-[var(--fmm-ink-muted)] hover:text-[var(--fmm-ink)]"
          onclick={dismiss}
          aria-label="Dismiss"
        >
          <svg
            xmlns="http://www.w3.org/2000/svg"
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
          >
            <path d="M18 6 6 18M6 6l12 12" />
          </svg>
        </button>
      </div>

      <div
        class="fmm-callout p-3 text-xs leading-relaxed text-[var(--fmm-ink-secondary)]"
      >
        {#if platform === 'ios'}
          <p>
            Tap the <span
              class="mx-1 inline-flex items-center border border-[var(--fmm-rule)] bg-[var(--fmm-canvas)] px-1 py-0.5"
            >
              <svg
                xmlns="http://www.w3.org/2000/svg"
                width="12"
                height="12"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
              >
                <path d="M4 12v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8" /><polyline
                  points="16 6 12 2 8 6"
                /><line x1="12" y1="2" x2="12" y2="15" />
              </svg> share button
            </span>
            in your browser's toolbar, then scroll down and select
            <span class="font-bold text-[var(--fmm-accent-fg)]">
              "Add to Home Screen"
            </span>.
          </p>
        {:else if platform === 'android' && !deferredPrompt}
          <p>
            Tap the <span
              class="mx-1 inline-flex items-center border border-[var(--fmm-rule)] bg-[var(--fmm-canvas)] px-1 py-0.5"
            >
              <svg
                xmlns="http://www.w3.org/2000/svg"
                width="12"
                height="12"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
              >
                <circle cx="12" cy="12" r="1" /><circle
                  cx="12"
                  cy="5"
                  r="1"
                /><circle cx="12" cy="19" r="1" />
              </svg> menu icon
            </span>
            and select
            <span class="font-bold text-[var(--fmm-accent-fg)]">
              "Install app"
            </span>
            or
            <span class="font-bold text-[var(--fmm-accent-fg)]">
              "Add to Home screen"
            </span>.
          </p>
        {:else if platform === 'android' && deferredPrompt}
          <p>
            Click the button below to install the app directly on your device.
          </p>
        {:else}
          <p>
            Open your browser menu and select <span
              class="font-bold text-[var(--fmm-accent-fg)]"
            >
              "Install"
            </span>
            or
            <span class="font-bold text-[var(--fmm-accent-fg)]">
              "Add to Home screen"
            </span>.
          </p>
        {/if}
      </div>

      <button
        type="button"
        class="btn preset-filled-primary-500 w-full text-xs font-bold"
        onclick={handleInstall}
      >
        {#if platform === 'android' && deferredPrompt}
          Install Now
        {:else}
          Got it
        {/if}
      </button>
    </div>
  </div>
{/if}
