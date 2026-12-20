<script module lang="ts">
  import type { ScopedMarkReadResponse } from '#lib/client/triage.ts';

  export type FeedToolbarMarkAllReadConfig = {
    feedId?: string | null;
    category?: string | null;
    scopeLabel?: string;
    snapshotAt?: number;
    getLoadedArticleIds?: () => string[];
    onApplied?: (result: ScopedMarkReadResponse) => void | Promise<void>;
    onUndo?: (restoredArticleIds: string[]) => void | Promise<void>;
  };
</script>

<script lang="ts">
  import { getContext, type Snippet } from 'svelte';
  import FeedConfirmDialog from '#lib/components/FeedConfirmDialog.svelte';
  import MarkAllReadControl, {
    type PendingScopedMarkReadConfirm,
  } from '#lib/components/MarkAllReadControl.svelte';

  let {
    children,
    actions,
    filters,
    markAllRead = undefined,
    showQuickJump = true,
    class: className = '',
  }: {
    children: Snippet;
    actions?: Snippet;
    filters?: Snippet;
    markAllRead?: FeedToolbarMarkAllReadConfig;
    showQuickJump?: boolean;
    class?: string;
  } = $props();

  const openQuickJump = getContext<(() => void) | undefined>('openQuickJump');
  let markAllReadRef = $state<{
    triggerMarkAllRead: () => void;
    confirmPending: (
      triggerEl?: HTMLButtonElement | null,
      dialogEl?: HTMLElement | null,
    ) => Promise<void>;
    cancelPending: () => void;
  } | null>(null);
  let confirmDialogEl = $state<HTMLDivElement | null>(null);
  let pendingMarkReadConfirm = $state<PendingScopedMarkReadConfirm | null>(
    null,
  );
  let markReadBusy = $state(false);

  export function triggerMarkAllRead(): void {
    markAllReadRef?.triggerMarkAllRead();
  }
</script>

<div class={`mb-3 flex flex-col gap-2.5 md:mb-5 ${className}`.trim()}>
  <div class="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
    <div class="flex min-w-0 flex-wrap items-center gap-2">
      {@render children()}
    </div>
    {#if markAllRead || actions || (showQuickJump && openQuickJump)}
      <div class="flex flex-wrap items-center gap-2 empty:hidden">
        {#if markAllRead}
          <MarkAllReadControl
            bind:this={markAllReadRef}
            bind:pendingConfirm={pendingMarkReadConfirm}
            bind:busy={markReadBusy}
            feedId={markAllRead.feedId}
            category={markAllRead.category}
            scopeLabel={markAllRead.scopeLabel}
            snapshotAt={markAllRead.snapshotAt}
            getLoadedArticleIds={markAllRead.getLoadedArticleIds}
            onApplied={markAllRead.onApplied}
            onUndo={markAllRead.onUndo}
          />
        {/if}
        {#if actions}
          {@render actions()}
        {/if}
        {#if showQuickJump && openQuickJump}
          <button
            type="button"
            data-quick-jump-trigger
            aria-haspopup="dialog"
            class="btn preset-tonal inline-flex h-9 items-center gap-1.5 rounded-full px-3 text-xs font-medium md:hidden"
            onclick={() => openQuickJump()}
            title="Quick jump (⌘K)"
          >
            <svg
              xmlns="http://www.w3.org/2000/svg"
              width="15"
              height="15"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              aria-hidden="true"
            >
              <circle cx="11" cy="11" r="7" />
              <path d="m20 20-4-4" />
            </svg>
            <span>Jump</span>
          </button>
        {/if}
      </div>
    {/if}
  </div>
  {#if pendingMarkReadConfirm}
    <FeedConfirmDialog
      bind:element={confirmDialogEl}
      idPrefix="confirm-scoped-mark-read"
      tone="warning"
      class="mb-0"
      heading={pendingMarkReadConfirm.heading}
      description={pendingMarkReadConfirm.description}
      confirmLabel="Mark as read"
      busyLabel="Marking..."
      busy={markReadBusy}
      onConfirm={(triggerEl) =>
        markAllReadRef?.confirmPending(triggerEl, confirmDialogEl)}
      onCancel={() => markAllReadRef?.cancelPending()}
    />
  {/if}
  {#if filters}
    {@render filters()}
  {/if}
</div>
