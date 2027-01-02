<script module lang="ts">
  import type { ScopedMarkReadResponse } from '#lib/client/triage.ts';

  export type FeedToolbarMarkAllReadConfig = {
    feedId?: string | null;
    category?: string | null;
    searchQuery?: string | null;
    savedSearchId?: string | null;
    scopeLabel?: string;
    snapshotAt?: number;
    getLoadedArticleIds?: () => string[];
    onApplied?: (result: ScopedMarkReadResponse) => void | Promise<void>;
    onUndo?: (restoredArticleIds: string[]) => void | Promise<void>;
  };
</script>

<script lang="ts">
  import { onMount, type Snippet } from 'svelte';
  import FeedConfirmDialog from '#lib/components/FeedConfirmDialog.svelte';
  import MarkAllReadControl, {
    type PendingScopedMarkReadConfirm,
  } from '#lib/components/MarkAllReadControl.svelte';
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
    sort,
    actions,
    filters,
    markAllRead = undefined,
    showDensityToggle = true,
    class: className = '',
  }: {
    children?: Snippet;
    sort?: Snippet;
    actions?: Snippet;
    filters?: Snippet;
    markAllRead?: FeedToolbarMarkAllReadConfig;
    showDensityToggle?: boolean;
    class?: string;
  } = $props();

  let streamDensity = $state<StreamDensity>(DEFAULT_STREAM_DENSITY);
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

{#snippet viewControls()}
  {#if showDensityToggle}
    <!-- Narrow screens change density in Settings to keep this toolbar on one row. -->
    <div
      class={['feed-sort-tabs', sort ? 'max-lg:hidden!' : 'max-md:hidden!']}
      role="group"
      aria-label="Stream density"
      data-stream-density-toggle
    >
      {#each STREAM_DENSITY_OPTIONS as option (option.value)}
        <button
          type="button"
          class={[
            'feed-sort-tab',
            { 'feed-sort-tab-active': streamDensity === option.value },
          ]}
          aria-pressed={streamDensity === option.value}
          data-stream-density-option={option.value}
          onclick={() => selectStreamDensity(option.value)}
        >
          {option.label}
        </button>
      {/each}
    </div>
  {/if}
  {#if markAllRead}
    <MarkAllReadControl
      bind:this={markAllReadRef}
      bind:pendingConfirm={pendingMarkReadConfirm}
      bind:busy={markReadBusy}
      feedId={markAllRead.feedId}
      category={markAllRead.category}
      searchQuery={markAllRead.searchQuery}
      savedSearchId={markAllRead.savedSearchId}
      scopeLabel={markAllRead.scopeLabel}
      snapshotAt={markAllRead.snapshotAt}
      getLoadedArticleIds={markAllRead.getLoadedArticleIds}
      onApplied={markAllRead.onApplied}
      onUndo={markAllRead.onUndo}
    />
  {/if}
{/snippet}

<div class={`mb-3 flex flex-col gap-2.5 md:mb-5 ${className}`.trim()}>
  <div class="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
    <div class="flex min-w-0 flex-wrap items-center gap-2 empty:hidden">
      {@render children?.()}
      {#if sort}
        {@render actions?.()}
      {/if}
    </div>
    {#if sort}
      <!-- Sort and mark read never wrap apart. Anything else gets its own row. -->
      <div
        class="stream-sort-row flex grow items-center justify-between gap-2"
        data-stream-sort-row
      >
        <div class="flex items-center gap-2">
          {@render sort()}
        </div>
        <div class="flex shrink-0 items-center gap-2 empty:hidden">
          {@render viewControls()}
        </div>
      </div>
    {:else if showDensityToggle || markAllRead || actions}
      <div class="flex flex-wrap items-center gap-2 empty:hidden">
        {@render viewControls()}
        {@render actions?.()}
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
