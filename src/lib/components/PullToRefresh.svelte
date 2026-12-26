<script lang="ts">
  import type { Snippet } from 'svelte';
  import { getFeedSyncAnnouncement, type FeedSyncOutcome } from '#lib/feeds.ts';
  import { addToast } from '#lib/stores/toast.svelte.ts';
  import {
    SWIPE_DIRECTION_RATIO,
    SWIPE_INTENT_THRESHOLD,
  } from '#lib/utils/article-card-ui.ts';

  let {
    onSync,
    syncing,
    disabled = false,
    statusMessage = '',
    mobileOnly = false,
    children,
  }: {
    onSync: () => Promise<FeedSyncOutcome | boolean | void>;
    syncing: boolean;
    disabled?: boolean;
    statusMessage?: string;
    mobileOnly?: boolean;
    children: Snippet;
  } = $props();

  let containerEl: HTMLDivElement | null = null;
  let pullDistance = $state(0);
  let isPulling = $state(false);
  let pullSyncing = $state(false);
  let browserOffline = $state(
    typeof navigator !== 'undefined' && navigator.onLine === false,
  );
  let syncAnnouncement = $state('');
  let touchStartX = 0;
  let touchStartY = 0;
  let touchStartedAtTop = false;
  let activeSyncRunId = 0;

  const isSyncing = $derived(syncing || pullSyncing);
  const bannerHeight = $derived(isSyncing ? 48 : pullDistance);
  const bannerOpacity = $derived(
    isSyncing ? 1 : Math.min(pullDistance / 60, 1),
  );
  const liveAnnouncement = $derived(statusMessage || syncAnnouncement);

  $effect(() => {
    if (disabled) {
      activeSyncRunId += 1;
      pullSyncing = false;
    }
  });

  $effect(() => {
    if (
      typeof window === 'undefined' ||
      typeof window.addEventListener !== 'function'
    ) {
      return;
    }
    const syncOnlineState = () => {
      browserOffline =
        typeof navigator !== 'undefined' && navigator.onLine === false;
    };
    syncOnlineState();
    window.addEventListener('online', syncOnlineState);
    window.addEventListener('offline', syncOnlineState);
    return () => {
      window.removeEventListener('online', syncOnlineState);
      window.removeEventListener('offline', syncOnlineState);
    };
  });

  function checkOffline() {
    const offline =
      typeof navigator !== 'undefined' && navigator.onLine === false;
    browserOffline = offline;
    return offline;
  }

  function isAtTop() {
    return (document.querySelector('main')?.scrollTop ?? 0) <= 0;
  }

  function isViewportZoomed() {
    if (typeof window === 'undefined') return false;
    const viewport = window.visualViewport;
    if (!viewport) return false;
    return (viewport.scale ?? 1) > 1.02 || (viewport.offsetTop ?? 0) > 0;
  }

  function isArticleSwiping(target: EventTarget | null) {
    if (
      target &&
      typeof (target as Element).closest === 'function' &&
      (target as Element).closest('.article-swiping')
    ) {
      return true;
    }
    if (containerEl?.querySelector?.('.article-swiping')) {
      return true;
    }
    return Boolean(
      typeof document !== 'undefined' &&
      document.querySelector?.('.article-swiping'),
    );
  }

  function readTouchCoords(e: TouchEvent): { x: number; y: number } | null {
    const touch = e.changedTouches?.[0] ?? e.touches?.[0];
    if (!touch) return null;
    return {
      x: touch.screenX ?? touch.clientX ?? 0,
      y: touch.screenY ?? touch.clientY ?? 0,
    };
  }

  async function sync() {
    if (disabled) {
      syncAnnouncement = 'Feed is paused. Enable it to sync.';
      return;
    }
    if (isSyncing) return;
    const offline = checkOffline();
    const runId = ++activeSyncRunId;
    if (!offline) {
      pullSyncing = true;
      syncAnnouncement = 'Syncing feeds.';
    }
    try {
      const outcome = await onSync();
      if (runId !== activeSyncRunId || outcome === 'canceled') return;
      syncAnnouncement = getFeedSyncAnnouncement(outcome);
    } catch {
      if (runId !== activeSyncRunId) return;
      syncAnnouncement = 'Feed sync failed.';
      addToast('Sync failed', 'error');
    } finally {
      if (runId === activeSyncRunId) {
        pullSyncing = false;
      }
    }
  }

  function handleTouchStart(e: TouchEvent) {
    checkOffline();
    if (
      disabled ||
      isSyncing ||
      isArticleSwiping(e.target) ||
      (e.touches?.length ?? 0) > 1 ||
      isViewportZoomed()
    ) {
      resetPull();
      return;
    }
    if (
      mobileOnly &&
      typeof window !== 'undefined' &&
      window.matchMedia?.('(min-width: 768px)').matches
    ) {
      resetPull();
      return;
    }
    const coords = readTouchCoords(e);
    if (!coords) {
      resetPull();
      return;
    }
    touchStartedAtTop = isAtTop();
    touchStartX = coords.x;
    touchStartY = coords.y;
    isPulling = false;
    pullDistance = 0;
  }

  function handleTouchMove(e: TouchEvent) {
    checkOffline();
    if (
      disabled ||
      isSyncing ||
      !touchStartedAtTop ||
      !isAtTop() ||
      isArticleSwiping(e.target) ||
      (e.touches?.length ?? 0) > 1 ||
      isViewportZoomed()
    ) {
      if (isPulling || pullDistance > 0 || touchStartedAtTop) resetPull();
      return;
    }

    const coords = readTouchCoords(e);
    if (!coords) return;

    const dx = coords.x - touchStartX;
    const dy = coords.y - touchStartY;
    const absX = Math.abs(dx);
    const absY = Math.abs(dy);

    if (
      absX >= SWIPE_INTENT_THRESHOLD &&
      absX >= absY * SWIPE_DIRECTION_RATIO
    ) {
      resetPull();
      return;
    }

    if (dy <= 0) {
      pullDistance = 0;
      isPulling = false;
      return;
    }

    if (dy < 12 && !isPulling) return;

    if (!isPulling) {
      isPulling = true;
    }

    e.preventDefault();
    pullDistance = Math.min(dy * 0.4, 80);
  }

  function handleTouchEnd(e: TouchEvent) {
    if (
      !disabled &&
      !isArticleSwiping(e.target) &&
      (e.touches?.length ?? 0) === 0 &&
      !isViewportZoomed() &&
      isPulling &&
      pullDistance >= 60
    ) {
      void sync();
    }
    resetPull();
  }

  function resetPull() {
    pullDistance = 0;
    isPulling = false;
    touchStartedAtTop = false;
  }
</script>

<p class="sr-only" role="status" aria-live="polite" aria-atomic="true">
  {liveAnnouncement}
</p>

<div
  bind:this={containerEl}
  class="mx-auto max-w-7xl"
  role="presentation"
  style="overscroll-behavior-y: contain; touch-action: pan-y pinch-zoom;"
  ontouchstart={handleTouchStart}
  ontouchmove={handleTouchMove}
  ontouchend={handleTouchEnd}
  ontouchcancel={resetPull}
>
  <div
    class={'flex items-center justify-center overflow-hidden transition-all duration-200' +
      (bannerHeight > 0 ? ' border-b border-[var(--fmm-rule)]' : '') +
      (mobileOnly ? ' md:hidden' : '')}
    aria-hidden="true"
    style="height: {bannerHeight}px; opacity: {bannerOpacity};"
  >
    <div
      class="flex items-center gap-2.5"
      style={browserOffline && !isSyncing
        ? 'color: var(--fmm-warning-fg);'
        : 'color: var(--fmm-ink-secondary);'}
    >
      {#if isSyncing}
        <svg
          xmlns="http://www.w3.org/2000/svg"
          width="16"
          height="16"
          viewBox="0 0 24 24"
          fill="none"
          class="animate-spin text-primary-500"
          aria-hidden="true"
        >
          <circle
            class="opacity-25"
            cx="12"
            cy="12"
            r="10"
            stroke="currentColor"
            stroke-width="3"
          />
          <path
            class="opacity-95"
            fill="currentColor"
            d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"
          />
        </svg>
      {:else}
        <svg
          xmlns="http://www.w3.org/2000/svg"
          width="18"
          height="18"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2.25"
          class={browserOffline
            ? 'text-warning-400'
            : 'text-primary-400 ' + (pullDistance >= 60 ? 'rotate-180' : '')}
          style="transition: transform 0.2s;"
          aria-hidden="true"
        >
          {#if browserOffline}
            <path
              d="M2 2l20 20M8.5 16.5a5 5 0 0 1 7 0M5 12.86a10 10 0 0 1 5.17-2.69M19 12.86a10 10 0 0 0-2.01-1.52M2 8.82a15 15 0 0 1 4.17-2.65M10.66 5c4.01-.36 8.14.9 11.34 3.76M12 20h.01"
              stroke-linecap="round"
              stroke-linejoin="round"
            />
          {:else}
            <path d="M12 5v14M19 12l-7 7-7-7" />
          {/if}
        </svg>
      {/if}
      <span class="text-[11px] font-bold uppercase tracking-[0.14em]">
        {isSyncing
          ? 'Syncing...'
          : browserOffline
            ? 'Offline'
            : pullDistance >= 60
              ? 'Release to sync'
              : 'Pull to sync'}
      </span>
    </div>
  </div>

  {@render children()}
</div>
