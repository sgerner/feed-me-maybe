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
  import { getContext } from 'svelte';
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
    guardAriaDisabledClick,
    guardAriaDisabledKeydown,
  } from '#lib/utils/focus.ts';
  import {
    SHELL_FEED_STATE_CONTEXT_KEY,
    type ShellFeedStateContext,
  } from '#lib/utils/sidebar-state.ts';

  let {
    feedId = null,
    category = null,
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

  let primaryButtonEl = $state<HTMLButtonElement | null>(null);
  let menuDetailsEl = $state<HTMLDetailsElement | null>(null);
  let lastTriggerEl: HTMLElement | null = null;
  let lastScopeKey = '';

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
    const scopeKey = `${feedId ?? ''}:${category ?? ''}`;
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
  ): Promise<void> {
    if (busy) return;
    busy = true;
    try {
      const loadedIds = getLoadedArticleIds?.() ?? [];
      await executeScopedMarkRead({
        scope: offlineScope(),
        feedId,
        category,
        olderThanDays,
        snapshotAt,
        loadedArticleIds: loadedIds,
        onApplied,
        onUndo,
      });
    } finally {
      busy = false;
      pendingConfirm = null;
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

  export async function confirmPending(): Promise<void> {
    if (!pendingConfirm || busy) return;
    const { olderThanDays } = pendingConfirm;
    await runMarkRead(olderThanDays);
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
  class="inline-flex h-9 items-stretch"
  role="group"
  aria-label="Mark articles as read"
  data-mark-all-read-control
>
  <button
    bind:this={primaryButtonEl}
    type="button"
    data-mark-all-read-trigger
    class="btn preset-tonal inline-flex h-9 items-center gap-1.5 rounded-r-none border-r border-surface-100/15 px-3 text-xs font-medium whitespace-nowrap"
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
    <span>{busy ? 'Marking...' : 'Mark all read'}</span>
  </button>
  <details
    bind:this={menuDetailsEl}
    class="relative"
    data-mark-all-read-menu
    use:disclosureMenu={{ groupSelector: '[data-mark-all-read-menu]' }}
  >
    <summary
      class="btn preset-tonal inline-flex h-9 list-none items-center justify-center rounded-l-none px-2 text-xs"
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
      data-mark-all-read-options
      class="absolute top-full right-0 z-40 mt-1.5 flex min-w-44 flex-col gap-1 rounded-sm border p-1.5 whitespace-nowrap shadow-2xl backdrop-blur-xl"
      role="group"
      aria-label="Mark as read options"
      style="background: color-mix(in oklch, var(--color-surface-900) 94%, transparent); border-color: color-mix(in oklch, var(--color-surface-100) 15%, transparent);"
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
