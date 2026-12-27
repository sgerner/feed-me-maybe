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
  import { onMount, type Snippet } from 'svelte';
  import { page as pageStore } from '$app/state';
  import FeedConfirmDialog from '#lib/components/FeedConfirmDialog.svelte';
  import MarkAllReadControl, {
    type PendingScopedMarkReadConfirm,
  } from '#lib/components/MarkAllReadControl.svelte';
  import ToggleButton from '#lib/components/ToggleButton.svelte';
  import {
    DEFAULT_STREAM_DENSITY,
    isStreamDensityStorageEvent,
    readStreamDensity,
    resolveStreamDensityFromEvent,
    STREAM_DENSITY_CHANGED_EVENT,
    STREAM_DENSITY_OPTIONS,
    writeStreamDensity,
    type StreamDensity,
  } from '#lib/stream-density.ts';

  let {
    children,
    actions,
    filters,
    markAllRead = undefined,
    showDensityToggle = true,
    showSelectToggle = true,
    selectMode = $bindable(false),
    class: className = '',
  }: {
    children: Snippet;
    actions?: Snippet;
    filters?: Snippet;
    markAllRead?: FeedToolbarMarkAllReadConfig;
    showDensityToggle?: boolean;
    showSelectToggle?: boolean;
    selectMode?: boolean;
    class?: string;
  } = $props();

  let streamDensity = $state<StreamDensity>(DEFAULT_STREAM_DENSITY);
  let lastSelectScopeKey = '';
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

  $effect(() => {
    const scopeKey = `${pageStore.url?.pathname ?? ''}${pageStore.url?.search ?? ''}`;
    if (lastSelectScopeKey && lastSelectScopeKey !== scopeKey && selectMode) {
      selectMode = false;
    }
    lastSelectScopeKey = scopeKey;
  });

  onMount(() => {
    streamDensity = readStreamDensity();
    const syncDensity = (event?: Event) => {
      if (!isStreamDensityStorageEvent(event)) return;
      streamDensity = resolveStreamDensityFromEvent(event);
    };
    window.addEventListener('storage', syncDensity);
    window.addEventListener(STREAM_DENSITY_CHANGED_EVENT, syncDensity);
    return () => {
      window.removeEventListener('storage', syncDensity);
      window.removeEventListener(STREAM_DENSITY_CHANGED_EVENT, syncDensity);
    };
  });

  function selectStreamDensity(next: StreamDensity): void {
    if (streamDensity === next) return;
    streamDensity = writeStreamDensity(next);
  }

  export function triggerMarkAllRead(): void {
    markAllReadRef?.triggerMarkAllRead();
  }
</script>

<div class={`mb-3 flex flex-col gap-2.5 md:mb-5 ${className}`.trim()}>
  <div class="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
    <div class="flex min-w-0 flex-wrap items-center gap-2">
      {@render children()}
    </div>
    {#if showDensityToggle || showSelectToggle || markAllRead || actions}
      <div class="flex flex-wrap items-center gap-2 empty:hidden">
        {#if showDensityToggle}
          <!-- Phones change density in Settings to keep this toolbar on one row. -->
          <div
            class="feed-sort-tabs max-md:hidden!"
            role="group"
            aria-label="Stream density"
            data-stream-density-toggle
          >
            {#each STREAM_DENSITY_OPTIONS as option (option.value)}
              <button
                type="button"
                class="feed-sort-tab"
                class:feed-sort-tab-active={streamDensity === option.value}
                aria-pressed={streamDensity === option.value}
                data-stream-density-option={option.value}
                onclick={() => selectStreamDensity(option.value)}
              >
                {option.label}
              </button>
            {/each}
          </div>
        {/if}
        {#if showSelectToggle}
          <ToggleButton
            pressed={selectMode}
            label="Select"
            data-select-mode-toggle
            class="btn preset-tonal inline-flex h-9 items-center gap-1.5 px-3 text-xs"
            pressedClass="border-[var(--fmm-accent-border)] bg-[var(--fmm-surface-active)] text-[var(--fmm-accent-fg)]"
            onclick={() => {
              selectMode = !selectMode;
            }}
          >
            {#snippet icon()}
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
                <rect x="3" y="5" width="6" height="6" rx="1" />
                <path d="m4 17 2 2 4-4" />
                <path d="M13 6h8" />
                <path d="M13 12h8" />
                <path d="M13 18h8" />
              </svg>
            {/snippet}
          </ToggleButton>
        {/if}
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
