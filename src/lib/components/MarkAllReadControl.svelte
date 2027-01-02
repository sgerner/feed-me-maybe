<script module lang="ts">
  import type { ScopedMarkReadOlderThanDays } from '#lib/client/triage.ts';

  export type PendingScopedMarkReadConfirm = {
    olderThanDays?: ScopedMarkReadOlderThanDays;
    matchingCount: number;
    heading: string;
    description: string;
  };
</script>

<script lang="ts">
  import { fromAction } from 'svelte/attachments';
  import { getContext, tick } from 'svelte';
  import { page as pageStore } from '$app/state';
  import { redirectToLoginOnUnauthorized } from '#lib/client/auth.ts';
  import {
    executeScopedMarkRead,
    formatScopedMarkReadEmptyMessage,
    SCOPED_MARK_READ_OFFLINE_MESSAGE,
    shouldConfirmScopedMarkRead,
    submitScopedMarkRead,
    type ScopedMarkReadResponse,
  } from '#lib/client/triage.ts';
  import { addToast } from '#lib/stores/toast.svelte.ts';
  import {
    closeDisclosureMenu,
    disclosureMenu,
  } from '#lib/utils/disclosure-menu.ts';
  import {
    createFocusGuard,
    guardAriaDisabledClick,
    guardAriaDisabledKeydown,
    handoffFocus,
    type FocusGuard,
  } from '#lib/utils/focus.ts';
  import {
    SHELL_FEED_STATE_CONTEXT_KEY,
    type ShellFeedStateContext,
  } from '#lib/utils/sidebar-state.ts';

  let {
    feedId = null,
    category = null,
    searchQuery = null,
    savedSearchId = null,
    scopeLabel = '',
    snapshotAt = undefined,
    getLoadedArticleIds = undefined,
    onApplied = undefined,
    onUndo = undefined,
    pendingConfirm = $bindable<PendingScopedMarkReadConfirm | null>(null),
    busy = $bindable(false),
  }: {
    feedId?: string | null;
    category?: string | null;
    searchQuery?: string | null;
    savedSearchId?: string | null;
    scopeLabel?: string;
    snapshotAt?: number;
    getLoadedArticleIds?: () => string[];
    onApplied?: (result: ScopedMarkReadResponse) => void | Promise<void>;
    onUndo?: (restoredArticleIds: string[]) => void | Promise<void>;
    pendingConfirm?: PendingScopedMarkReadConfirm | null;
    busy?: boolean;
  } = $props();

  const shellFeedState = getContext<ShellFeedStateContext | undefined>(
    SHELL_FEED_STATE_CONTEXT_KEY,
  );

  let controlEl = $state<HTMLDivElement | null>(null);
  let primaryButtonEl = $state<HTMLButtonElement | null>(null);
  let menuDetailsEl = $state<HTMLDetailsElement | null>(null);
  let optionsEl = $state<HTMLDivElement | null>(null);
  let alignMenuLeft = $state(false);
  let lastTriggerEl: HTMLElement | null = null;
  let lastScopeKey = '';

  const FALLBACK_MENU_WIDTH_PX = 176;

  function handleMenuOpenChange(open: boolean): void {
    if (!open) {
      alignMenuLeft = false;
      return;
    }
    if (!controlEl || typeof controlEl.getBoundingClientRect !== 'function') {
      alignMenuLeft = false;
      return;
    }
    const controlRect = controlEl.getBoundingClientRect();
    if (controlRect.width === 0 && controlRect.right === 0) {
      alignMenuLeft = false;
      return;
    }
    const mainEl =
      controlEl.closest('main') ??
      (typeof document !== 'undefined'
        ? document.getElementById('main-content')
        : null);
    const containerLeft =
      mainEl && typeof mainEl.getBoundingClientRect === 'function'
        ? mainEl.getBoundingClientRect().left
        : 0;
    const measuredMenuWidth =
      optionsEl && typeof optionsEl.getBoundingClientRect === 'function'
        ? optionsEl.getBoundingClientRect().width || optionsEl.offsetWidth
        : 0;
    const menuWidth = measuredMenuWidth || FALLBACK_MENU_WIDTH_PX;
    alignMenuLeft = controlRect.right - menuWidth < containerLeft;
  }

  const AGE_OPTIONS: ReadonlyArray<{
    days?: ScopedMarkReadOlderThanDays;
    label: string;
  }> = [
    { label: 'Mark all read' },
    { days: 1, label: 'Older than 1 day' },
    { days: 7, label: 'Older than 7 days' },
    { days: 30, label: 'Older than 30 days' },
  ];

  $effect(() => {
    const scopeKey = `${feedId ?? ''}:${category ?? ''}:${savedSearchId ?? ''}:${searchQuery ?? ''}`;
    if (lastScopeKey && lastScopeKey !== scopeKey) {
      pendingConfirm = null;
    }
    lastScopeKey = scopeKey;
  });

  function offlineScope(): string {
    return (
      shellFeedState?.getUserId() || String(pageStore.data?.userId || 'admin')
    );
  }

  function describeScope(): string {
    if (scopeLabel.trim()) return scopeLabel.trim();
    if (feedId) return 'this feed';
    if (category) return `“${category}”`;
    if (searchQuery?.trim()) return `“${searchQuery.trim()}”`;
    if (savedSearchId?.trim()) return 'this saved search';
    return 'all feeds';
  }

  function buildConfirmCopy(
    matchingCount: number,
    olderThanDays?: ScopedMarkReadOlderThanDays,
  ): { heading: string; description: string } {
    const scopeText = describeScope();
    const articleWord = matchingCount === 1 ? 'article' : 'articles';
    if (olderThanDays === 1) {
      return {
        heading: 'Confirm mark older as read',
        description: `Mark ${matchingCount} unread ${articleWord} older than 1 day in ${scopeText} as read? Saved bookmarks will stay saved, and you can undo this action.`,
      };
    }
    if (olderThanDays !== undefined) {
      return {
        heading: 'Confirm mark older as read',
        description: `Mark ${matchingCount} unread ${articleWord} older than ${olderThanDays} days in ${scopeText} as read? Saved bookmarks will stay saved, and you can undo this action.`,
      };
    }
    return {
      heading: 'Confirm mark all as read',
      description: `Mark all ${matchingCount} unread ${articleWord} in ${scopeText} as read? Saved bookmarks will stay saved, and you can undo this action.`,
    };
  }

  async function runMarkRead(
    olderThanDays?: ScopedMarkReadOlderThanDays,
    focusGuard?: FocusGuard,
  ): Promise<void> {
    if (busy) return;
    busy = true;
    try {
      const loadedIds = getLoadedArticleIds?.() ?? [];
      await executeScopedMarkRead({
        scope: offlineScope(),
        feedId,
        category,
        searchQuery,
        savedSearchId,
        olderThanDays,
        snapshotAt,
        loadedArticleIds: loadedIds,
        onApplied,
        onUndo,
      });
    } finally {
      busy = false;
      pendingConfirm = null;
      if (focusGuard) {
        await handoffFocus([lastTriggerEl, primaryButtonEl], {
          guard: focusGuard,
          flush: tick,
        });
      }
    }
  }

  async function requestMarkRead(
    olderThanDays?: ScopedMarkReadOlderThanDays,
    triggerEl?: HTMLElement | null,
  ): Promise<void> {
    if (busy) return;
    if (menuDetailsEl?.open) {
      closeDisclosureMenu(menuDetailsEl, { focusSummary: false });
    }
    lastTriggerEl = triggerEl ?? primaryButtonEl;

    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      addToast(SCOPED_MARK_READ_OFFLINE_MESSAGE, 'info');
      return;
    }

    busy = true;
    let dryRunMatchingCount: number;
    try {
      const dryRunTransport = await submitScopedMarkRead({
        scope: offlineScope(),
        feedId,
        category,
        searchQuery,
        savedSearchId,
        olderThanDays,
        snapshotAt,
        dryRun: true,
      });
      if (dryRunTransport.kind === 'unauthorized') {
        await redirectToLoginOnUnauthorized();
        return;
      }
      if (dryRunTransport.kind === 'transient') {
        addToast(SCOPED_MARK_READ_OFFLINE_MESSAGE, 'info');
        return;
      }
      if (dryRunTransport.kind === 'http_error') {
        addToast(
          dryRunTransport.message || 'Could not check unread articles',
          'error',
        );
        return;
      }
      dryRunMatchingCount = dryRunTransport.data.matchingCount;
    } finally {
      busy = false;
    }

    if (dryRunMatchingCount === 0) {
      pendingConfirm = null;
      addToast(formatScopedMarkReadEmptyMessage(olderThanDays), 'info');
      return;
    }

    if (
      shouldConfirmScopedMarkRead({
        matchingCount: dryRunMatchingCount,
        feedId,
        category,
        searchQuery,
        savedSearchId,
        olderThanDays,
      })
    ) {
      const copy = buildConfirmCopy(dryRunMatchingCount, olderThanDays);
      pendingConfirm = {
        olderThanDays,
        matchingCount: dryRunMatchingCount,
        heading: copy.heading,
        description: copy.description,
      };
      return;
    }

    await runMarkRead(olderThanDays);
  }

  export function triggerMarkAllRead(): void {
    void requestMarkRead(undefined, primaryButtonEl);
  }

  export async function confirmPending(
    triggerEl?: HTMLButtonElement | null,
    dialogEl?: HTMLElement | null,
  ): Promise<void> {
    if (!pendingConfirm || busy) return;
    const { olderThanDays } = pendingConfirm;
    const focusGuard = createFocusGuard([
      triggerEl,
      dialogEl,
      lastTriggerEl,
      primaryButtonEl,
    ]);
    await runMarkRead(olderThanDays, focusGuard);
  }

  export function cancelPending(): void {
    pendingConfirm = null;
    if (lastTriggerEl && lastTriggerEl.isConnected) {
      lastTriggerEl.focus();
    } else {
      primaryButtonEl?.focus();
    }
  }
</script>

<div
  bind:this={controlEl}
  class="relative inline-flex h-9 items-stretch"
  role="group"
  aria-label="Mark articles as read"
  data-mark-all-read-control
>
  <button
    bind:this={primaryButtonEl}
    type="button"
    data-mark-all-read-trigger
    class="btn preset-tonal inline-flex h-9 items-center gap-1.5 rounded-none border-r border-[var(--fmm-rule)] px-3 text-xs font-medium whitespace-nowrap"
    aria-disabled={busy}
    aria-busy={busy}
    title="Mark all unread as read (Shift+A)"
    onclick={(event) => {
      if (guardAriaDisabledClick(event, busy)) return;
      void requestMarkRead(undefined, event.currentTarget);
    }}
    onkeydown={(event) => guardAriaDisabledKeydown(event, busy)}
  >
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <path d="M18 6 7 17l-5-5" />
      <path d="m22 10-7.5 7.5L13 16" />
    </svg>
    <span class="max-md:sr-only">{busy ? 'Marking...' : 'Mark all read'}</span>
  </button>
  <details
    bind:this={menuDetailsEl}
    data-mark-all-read-menu
    {@attach fromAction(disclosureMenu, () => ({
      groupSelector: '[data-mark-all-read-menu]',
      onOpenChange: handleMenuOpenChange,
    }))}
  >
    <summary
      class="btn preset-tonal inline-flex h-9 list-none items-center justify-center rounded-none px-2 text-xs"
      aria-label="Mark read age options"
      title="Mark older articles as read"
    >
      <svg
        xmlns="http://www.w3.org/2000/svg"
        width="14"
        height="14"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
      >
        <path d="m6 9 6 6 6-6" />
      </svg>
    </summary>
    <div
      bind:this={optionsEl}
      data-mark-all-read-options
      class="absolute top-full z-40 mt-1 flex min-w-44 flex-col gap-0.5 border border-[var(--fmm-rule-strong)] bg-[var(--fmm-surface)] p-1 whitespace-nowrap shadow-md {alignMenuLeft
        ? 'left-0'
        : 'right-0'}"
      role="group"
      aria-label="Mark as read options"
    >
      {#each AGE_OPTIONS as option (option.label)}
        <button
          type="button"
          class="article-menu-item w-full justify-start text-left"
          data-mark-read-option={option.days ?? 'all'}
          aria-disabled={busy}
          onclick={(event) => {
            if (guardAriaDisabledClick(event, busy)) return;
            closeDisclosureMenu(event.currentTarget, { focusSummary: false });
            void requestMarkRead(option.days, primaryButtonEl);
          }}
          onkeydown={(event) => guardAriaDisabledKeydown(event, busy)}
        >
          {option.label}
        </button>
      {/each}
    </div>
  </details>
</div>
