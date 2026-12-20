<script lang="ts">
  import { SvelteSet } from 'svelte/reactivity';
  import ModalHeader from '#lib/components/ModalHeader.svelte';
  import type { OpmlPreviewResult } from '#lib/feeds.ts';
  import {
    guardAriaDisabledClick,
    guardAriaDisabledKeydown,
  } from '#lib/utils/focus.ts';
  import { attachFocusTrap } from '#lib/utils/focus-trap.ts';

  type Props = {
    open: boolean;
    preview: OpmlPreviewResult | null;
    busy?: boolean;
    sourceLabel?: string;
    previouslyFocused?: HTMLElement | null;
    fallbackFocus?: HTMLElement | null;
    restoreFocus?: boolean;
    onConfirm: (selectedFeedUrls: string[]) => void | Promise<void>;
    onCancel: () => void;
  };

  let {
    open,
    preview,
    busy = false,
    sourceLabel = '',
    previouslyFocused = null,
    fallbackFocus = null,
    restoreFocus = false,
    onConfirm,
    onCancel,
  }: Props = $props();

  let dialogEl = $state<HTMLDivElement | null>(null);
  const selectedUrls = new SvelteSet<string>();

  $effect(() => {
    selectedUrls.clear();
    if (!open || !preview) return;
    for (const entry of preview.new) {
      selectedUrls.add(entry.url);
    }
  });

  $effect(() => {
    if (!open || !dialogEl) return;
    return attachFocusTrap({
      container: () => dialogEl,
      initialFocus: 'container',
      initialFocusTiming: 'tick',
      previouslyFocused,
      fallbackFocus: () => fallbackFocus,
      restoreFocus: () => restoreFocus,
      onEscape: () => {
        if (!busy) onCancel();
      },
    });
  });

  const selectableUrls = $derived.by(() => {
    if (!preview) return [] as string[];
    return [
      ...preview.new.map((entry) => entry.url),
      ...preview.existing.map((entry) => entry.url),
    ];
  });

  const selectedCount = $derived(selectedUrls.size);
  const allSelected = $derived(
    selectableUrls.length > 0 && selectedCount === selectableUrls.length,
  );
  const confirmDisabled = $derived(busy || selectedCount === 0);
  const selectAllDisabled = $derived(
    busy || selectableUrls.length === 0 || allSelected,
  );
  const deselectAllDisabled = $derived(busy || selectedCount === 0);

  function toggleUrl(url: string) {
    if (busy) return;
    if (selectedUrls.has(url)) {
      selectedUrls.delete(url);
    } else {
      selectedUrls.add(url);
    }
  }

  function handleSelectAll(
    event: MouseEvent & { currentTarget: HTMLButtonElement },
  ) {
    if (guardAriaDisabledClick(event, selectAllDisabled)) return;
    selectedUrls.clear();
    for (const url of selectableUrls) {
      selectedUrls.add(url);
    }
  }

  function handleDeselectAll(
    event: MouseEvent & { currentTarget: HTMLButtonElement },
  ) {
    if (guardAriaDisabledClick(event, deselectAllDisabled)) return;
    selectedUrls.clear();
  }

  function handleCancelClick(
    event: MouseEvent & { currentTarget: HTMLButtonElement },
  ) {
    if (guardAriaDisabledClick(event, busy)) return;
    onCancel();
  }

  function handleConfirmClick(
    event: MouseEvent & { currentTarget: HTMLButtonElement },
  ) {
    if (guardAriaDisabledClick(event, confirmDisabled)) return;
    void onConfirm([...selectedUrls]);
  }
</script>

{#if open && preview}
  <div
    class="fixed inset-0 z-[110] flex items-center justify-center bg-black/65 p-4 backdrop-blur-md"
    role="presentation"
    onclick={(event) => {
      if (event.target === event.currentTarget && !busy) {
        onCancel();
      }
    }}
  >
    <div
      bind:this={dialogEl}
      class="glass-card flex max-h-[88dvh] w-full max-w-2xl flex-col p-6 text-left shadow-2xl"
      role="dialog"
      aria-modal="true"
      aria-labelledby="opml-preview-title"
      aria-busy={busy ? 'true' : undefined}
      tabindex="-1"
    >
      <ModalHeader
        id="opml-preview-title"
        title="Preview OPML Import"
        closeDisabled={busy}
        onClose={() => {
          if (!busy) onCancel();
        }}
      />

      {#if sourceLabel}
        <p
          class="-mt-2 {preview.discoveredFromUrl &&
          preview.discoveredFromUrl !== sourceLabel
            ? 'mb-0.5'
            : 'mb-3'} truncate text-xs text-surface-300"
          title={sourceLabel}
        >
          {sourceLabel}
        </p>
      {/if}
      {#if preview.discoveredFromUrl && preview.discoveredFromUrl !== sourceLabel}
        <p
          class="mb-3 truncate text-[11px] text-surface-400"
          title="Discovered from {preview.discoveredFromUrl}"
        >
          Discovered from {preview.discoveredFromUrl}
        </p>
      {/if}

      <div
        class="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-white/10 bg-white/5 px-3.5 py-2.5 text-xs text-surface-200"
      >
        <p class="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span class="font-semibold text-success-300">
            {preview.summary.newCount} new
          </span>
          <span aria-hidden="true">·</span>
          <span class="text-surface-200">
            {preview.summary.existingCount} already subscribed
          </span>
          <span aria-hidden="true">·</span>
          <span
            class={preview.summary.invalidCount > 0
              ? 'font-semibold text-error-300'
              : 'text-surface-300'}
          >
            {preview.summary.invalidCount} invalid
          </span>
          {#if preview.summary.duplicateCount > 0}
            <span aria-hidden="true">·</span>
            <span class="text-warning-300">
              {preview.summary.duplicateCount}
              {preview.summary.duplicateCount === 1
                ? 'duplicate'
                : 'duplicates'} collapsed
            </span>
          {/if}
        </p>

        {#if selectableUrls.length > 0}
          <div class="flex items-center gap-2">
            <button
              type="button"
              class="btn preset-tonal min-h-7 px-2.5 py-1 text-xs"
              aria-disabled={selectAllDisabled ? 'true' : undefined}
              onclick={handleSelectAll}
              onkeydown={(event) =>
                guardAriaDisabledKeydown(event, selectAllDisabled)}
            >
              Select all
            </button>
            <button
              type="button"
              class="btn preset-tonal min-h-7 px-2.5 py-1 text-xs"
              aria-disabled={deselectAllDisabled ? 'true' : undefined}
              onclick={handleDeselectAll}
              onkeydown={(event) =>
                guardAriaDisabledKeydown(event, deselectAllDisabled)}
            >
              Deselect all
            </button>
          </div>
        {/if}
      </div>

      {#if preview.summary.newCount === 0 && preview.summary.existingCount > 0}
        <p
          class="mb-3 rounded-lg border border-white/10 bg-white/5 px-3 py-2 text-xs text-surface-200"
          role="status"
        >
          All valid feeds in this OPML are already subscribed. Select any
          existing feeds below if you want to update their settings, or cancel.
        </p>
      {/if}

      <div class="min-h-0 flex-1 space-y-4 overflow-y-auto pr-1">
        {#if preview.new.length > 0}
          <section aria-labelledby="opml-preview-new-heading">
            <h4
              id="opml-preview-new-heading"
              class="mb-2 text-xs font-semibold uppercase tracking-wide text-success-300"
            >
              New feeds ({preview.new.length})
            </h4>
            <ul class="space-y-1.5">
              {#each preview.new as entry (entry.url)}
                {@const checked = selectedUrls.has(entry.url)}
                <li
                  class="rounded-lg border border-white/10 bg-white/5 px-3 py-2"
                >
                  <label class="flex cursor-pointer items-start gap-3">
                    <input
                      type="checkbox"
                      class="checkbox mt-0.5 shrink-0"
                      {checked}
                      disabled={busy}
                      onchange={() => toggleUrl(entry.url)}
                    />
                    <span class="min-w-0 flex-1">
                      <span class="flex flex-wrap items-center gap-1.5">
                        <span class="text-sm font-medium text-surface-50">
                          {entry.title}
                        </span>
                        {#if entry.category}
                          <span
                            class="rounded-full border border-primary-400/30 bg-primary-500/15 px-2 py-0.5 text-[11px] font-medium text-primary-200"
                          >
                            {entry.category}
                          </span>
                        {/if}
                        {#if entry.duplicateCount > 0}
                          <span
                            class="rounded-full border border-warning-400/30 bg-warning-500/15 px-2 py-0.5 text-[11px] font-medium text-warning-200"
                          >
                            Duplicate in OPML (+{entry.duplicateCount})
                          </span>
                        {/if}
                      </span>
                      <span
                        class="mt-0.5 block truncate text-xs text-surface-300"
                      >
                        {entry.displayUrl}
                      </span>
                    </span>
                  </label>
                </li>
              {/each}
            </ul>
          </section>
        {/if}

        {#if preview.existing.length > 0}
          <section aria-labelledby="opml-preview-existing-heading">
            <h4
              id="opml-preview-existing-heading"
              class="mb-2 text-xs font-semibold uppercase tracking-wide text-surface-300"
            >
              Already subscribed ({preview.existing.length})
            </h4>
            <ul class="space-y-1.5">
              {#each preview.existing as entry (entry.url)}
                {@const checked = selectedUrls.has(entry.url)}
                <li
                  class="rounded-lg border border-white/10 bg-white/[0.03] px-3 py-2"
                >
                  <label class="flex cursor-pointer items-start gap-3">
                    <input
                      type="checkbox"
                      class="checkbox mt-0.5 shrink-0"
                      {checked}
                      disabled={busy}
                      onchange={() => toggleUrl(entry.url)}
                    />
                    <span class="min-w-0 flex-1">
                      <span class="flex flex-wrap items-center gap-1.5">
                        <span class="text-sm font-medium text-surface-100">
                          {entry.title}
                        </span>
                        <span
                          class="rounded-full border border-white/15 bg-white/10 px-2 py-0.5 text-[11px] text-surface-200"
                        >
                          Already subscribed
                        </span>
                        {#if entry.category}
                          <span
                            class="rounded-full border border-primary-400/30 bg-primary-500/15 px-2 py-0.5 text-[11px] font-medium text-primary-200"
                          >
                            {entry.category}
                          </span>
                        {/if}
                        {#if entry.duplicateCount > 0}
                          <span
                            class="rounded-full border border-warning-400/30 bg-warning-500/15 px-2 py-0.5 text-[11px] font-medium text-warning-200"
                          >
                            Duplicate in OPML (+{entry.duplicateCount})
                          </span>
                        {/if}
                      </span>
                      <span
                        class="mt-0.5 block truncate text-xs text-surface-300"
                      >
                        {entry.displayUrl}
                      </span>
                    </span>
                  </label>
                </li>
              {/each}
            </ul>
          </section>
        {/if}

        {#if preview.invalid.length > 0}
          <section aria-labelledby="opml-preview-invalid-heading">
            <h4
              id="opml-preview-invalid-heading"
              class="mb-2 text-xs font-semibold uppercase tracking-wide text-error-300"
            >
              Invalid outlines ({preview.invalid.length})
            </h4>
            <ul class="space-y-1.5">
              {#each preview.invalid as entry, idx (`${idx}:${entry.displayUrl}`)}
                <li
                  class="rounded-lg border border-error-500/25 bg-error-500/10 px-3 py-2 opacity-85"
                >
                  <div class="flex items-start gap-3">
                    <input
                      type="checkbox"
                      class="checkbox mt-0.5 shrink-0"
                      disabled
                      checked={false}
                      aria-label={`Invalid feed: ${entry.title || entry.displayUrl}`}
                    />
                    <div class="min-w-0 flex-1">
                      <div class="flex flex-wrap items-center gap-1.5">
                        <span class="text-sm font-medium text-surface-100">
                          {entry.title || entry.displayUrl}
                        </span>
                        <span
                          class="rounded-full border border-error-400/30 bg-error-500/20 px-2 py-0.5 text-[11px] font-medium text-error-200"
                        >
                          Invalid
                        </span>
                        {#if entry.category}
                          <span
                            class="rounded-full border border-primary-400/30 bg-primary-500/15 px-2 py-0.5 text-[11px] font-medium text-primary-200"
                          >
                            {entry.category}
                          </span>
                        {/if}
                      </div>
                      {#if entry.title && entry.displayUrl !== entry.title}
                        <p class="mt-0.5 truncate text-xs text-surface-300">
                          {entry.displayUrl}
                        </p>
                      {/if}
                      <p class="mt-1 text-xs text-error-200">
                        {entry.reason}
                      </p>
                    </div>
                  </div>
                </li>
              {/each}
            </ul>
          </section>
        {/if}
      </div>

      <div
        class="mt-5 flex flex-wrap items-center justify-end gap-2.5 border-t border-white/10 pt-4"
      >
        <button
          type="button"
          class="btn preset-tonal min-h-10 px-4 text-sm"
          aria-disabled={busy ? 'true' : undefined}
          onclick={handleCancelClick}
          onkeydown={(event) => guardAriaDisabledKeydown(event, busy)}
        >
          Cancel
        </button>
        <button
          type="button"
          class="btn preset-filled-primary-500 min-h-10 px-4 text-sm"
          aria-disabled={confirmDisabled ? 'true' : undefined}
          aria-busy={busy ? 'true' : undefined}
          onclick={handleConfirmClick}
          onkeydown={(event) =>
            guardAriaDisabledKeydown(event, confirmDisabled)}
        >
          {#if busy}
            Importing…
          {:else}
            Import {selectedCount} {selectedCount === 1 ? 'feed' : 'feeds'}
          {/if}
        </button>
      </div>
    </div>
  </div>
{/if}
