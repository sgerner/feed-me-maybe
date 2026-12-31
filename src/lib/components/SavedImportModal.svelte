<script lang="ts">
  import { fetchWithCsrf } from '#lib/client/csrf.ts';
  import ModalHeader from '#lib/components/ModalHeader.svelte';
  import {
    formatSavedImportSizeLimit,
    formatSavedImportFormatLabel,
    MAX_SAVED_IMPORT_BYTES,
    MAX_SAVED_IMPORT_ITEMS,
    SAVED_IMPORT_ACCEPT,
    type SavedImportResult,
  } from '#lib/saved-import.ts';
  import {
    guardAriaDisabledClick,
    guardAriaDisabledKeydown,
  } from '#lib/utils/focus.ts';
  import { attachFocusTrap } from '#lib/utils/focus-trap.ts';

  type Props = {
    open: boolean;
    previouslyFocused?: HTMLElement | null;
    fallbackFocus?: HTMLElement | null;
    restoreFocus?: boolean;
    onClose: () => void;
    onImported?: (result: SavedImportResult) => void | Promise<void>;
    onSessionExpired?: () => void;
  };

  let {
    open,
    previouslyFocused = null,
    fallbackFocus = null,
    restoreFocus = true,
    onClose,
    onImported,
    onSessionExpired,
  }: Props = $props();

  let dialogEl = $state<HTMLDivElement | null>(null);
  let fileInputEl = $state<HTMLInputElement | null>(null);
  let selectedFile = $state<File | null>(null);
  let importing = $state(false);
  let errorMessage = $state('');
  let result = $state<SavedImportResult | null>(null);

  $effect(() => {
    if (!open) {
      selectedFile = null;
      importing = false;
      errorMessage = '';
      result = null;
      if (fileInputEl) {
        fileInputEl.value = '';
      }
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
        if (!importing) onClose();
      },
    });
  });

  const submitDisabled = $derived(importing || !selectedFile);
  const maxSizeLabel = formatSavedImportSizeLimit();
  const maxItemsLabel = MAX_SAVED_IMPORT_ITEMS.toLocaleString('en-US');

  function handleFileChange(
    event: Event & { currentTarget: HTMLInputElement },
  ): void {
    const file = event.currentTarget.files?.[0] ?? null;
    selectedFile = file;
    errorMessage = '';
    result = null;
    if (file && file.size > MAX_SAVED_IMPORT_BYTES) {
      errorMessage = `File exceeds the ${maxSizeLabel} upload limit.`;
      selectedFile = null;
    }
  }

  function handleCloseClick(
    event: MouseEvent & { currentTarget: HTMLButtonElement },
  ): void {
    if (guardAriaDisabledClick(event, importing)) return;
    onClose();
  }

  async function handleSubmit(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    if (importing || !selectedFile) return;

    importing = true;
    errorMessage = '';
    result = null;

    try {
      const formData = new FormData();
      formData.append('file', selectedFile, selectedFile.name);

      const response = await fetchWithCsrf('/api/saved/import', {
        method: 'POST',
        body: formData,
      });

      const payload = (await response.json().catch(() => null)) as
        (SavedImportResult & { error?: string }) | { error?: string } | null;

      if (response.status === 401) {
        onSessionExpired?.();
        errorMessage = 'Session expired — sign in again to import links.';
        return;
      }

      if (
        !response.ok ||
        !payload ||
        typeof payload !== 'object' ||
        !('imported' in payload)
      ) {
        errorMessage =
          (payload && 'error' in payload && typeof payload.error === 'string'
            ? payload.error
            : null) || 'Could not import this reading list file.';
        return;
      }

      result = payload;
      selectedFile = null;
      if (fileInputEl) {
        fileInputEl.value = '';
      }
      await onImported?.(payload);
    } catch {
      errorMessage = 'Network error while importing reading list.';
    } finally {
      importing = false;
    }
  }
</script>

{#if open}
  <div
    data-saved-import-backdrop
    class="fixed inset-0 z-[110] flex items-center justify-center bg-black/55 p-4"
    role="presentation"
    onclick={(event) => {
      if (event.target === event.currentTarget && !importing) {
        onClose();
      }
    }}
  >
    <div
      bind:this={dialogEl}
      data-saved-import-modal
      class="glass-card flex max-h-[88dvh] w-full max-w-lg flex-col border-[var(--fmm-rule-strong)] p-6 text-left"
      role="dialog"
      aria-modal="true"
      aria-labelledby="saved-import-title"
      aria-busy={importing ? 'true' : undefined}
      tabindex="-1"
    >
      <ModalHeader
        id="saved-import-title"
        title="Import Saved Links"
        closeDisabled={importing}
        onClose={() => {
          if (!importing) onClose();
        }}
      />

      <p class="mb-4 text-xs leading-relaxed text-[var(--fmm-ink-secondary)]">
        Upload a Netscape Bookmark HTML file (Pocket, browsers, or Feed Me Maybe
        export), a CSV file (Pocket, Instapaper, Raindrop, or Readwise), or a
        Feed Me Maybe Saved JSON backup. Up to {maxSizeLabel} and {maxItemsLabel}
        links per upload.
      </p>

      <form
        data-saved-import-form
        onsubmit={(event) => void handleSubmit(event)}
        class="flex min-h-0 flex-1 flex-col gap-4"
      >
        <div class="flex flex-col gap-1.5">
          <label
            for="saved-import-file-input"
            class="text-xs font-medium text-[var(--fmm-ink)]"
          >
            Reading list file (.html, .csv, .json)
          </label>
          <input
            bind:this={fileInputEl}
            id="saved-import-file-input"
            data-saved-import-file-input
            type="file"
            accept={SAVED_IMPORT_ACCEPT}
            disabled={importing}
            onchange={handleFileChange}
            class="block w-full rounded-none border border-[var(--fmm-rule)] bg-[var(--fmm-surface)] px-3 py-2 text-xs text-[var(--fmm-ink)] file:mr-3 file:rounded-none file:border-0 file:bg-[var(--fmm-surface-hover)] file:px-2.5 file:py-1 file:text-xs file:font-medium file:text-[var(--fmm-ink)] focus:border-primary-400 focus:outline-none disabled:opacity-60"
          />
          {#if selectedFile}
            <p
              data-saved-import-selected-file
              class="truncate text-[11px] text-[var(--fmm-ink-muted)]"
              title={selectedFile.name}
            >
              Selected: {selectedFile.name}
            </p>
          {/if}
        </div>

        {#if importing}
          <p
            data-saved-import-progress
            role="status"
            aria-live="polite"
            class="text-xs text-[var(--fmm-ink-secondary)]"
          >
            Importing links and queuing background full-text extraction…
          </p>
        {/if}

        {#if errorMessage}
          <p
            data-saved-import-error
            role="alert"
            class="border border-[var(--fmm-error-fg)]/30 bg-[var(--fmm-surface)] px-3 py-2 text-xs text-[var(--fmm-error-fg)]"
          >
            {errorMessage}
          </p>
        {/if}

        {#if result}
          <div
            data-saved-import-summary
            role="status"
            aria-live="polite"
            class="min-h-0 space-y-2.5 overflow-y-auto border border-[var(--fmm-rule)] bg-[var(--fmm-surface)] p-3 text-xs"
          >
            <div class="flex flex-wrap items-center justify-between gap-2">
              <span class="font-semibold text-[var(--fmm-ink)]">
                Import complete
              </span>
              <span class="text-[11px] text-[var(--fmm-ink-muted)]">
                Detected: {formatSavedImportFormatLabel(result.format)}
              </span>
            </div>

            <p class="flex flex-wrap items-center gap-x-2 gap-y-1 tabular-nums">
              <span
                data-saved-import-count="imported"
                class="font-semibold text-[var(--fmm-success-fg)]"
              >
                {result.imported} imported
              </span>
              <span aria-hidden="true">·</span>
              <span
                data-saved-import-count="already-saved"
                class="text-[var(--fmm-ink-secondary)]"
              >
                {result.alreadySaved} already saved
              </span>
              <span aria-hidden="true">·</span>
              <span
                data-saved-import-count="skipped"
                class={result.skipped > 0
                  ? 'font-semibold text-[var(--fmm-error-fg)]'
                  : 'text-[var(--fmm-ink-muted)]'}
              >
                {result.skipped} skipped
              </span>
            </p>

            {#if result.queuedCrawls > 0}
              <p
                data-saved-import-queued
                class="text-[11px] text-[var(--fmm-ink-muted)]"
              >
                Queued {result.queuedCrawls}
                {result.queuedCrawls === 1 ? 'article' : 'articles'} for background
                full-text extraction.
              </p>
            {/if}

            {#if result.skippedItems.length > 0}
              <div class="border-t border-[var(--fmm-rule)] pt-2">
                <p
                  class="mb-1 text-[11px] font-medium text-[var(--fmm-ink-secondary)]"
                >
                  Skipped entries
                </p>
                <ul
                  data-saved-import-skipped-list
                  class="max-h-36 space-y-1 overflow-y-auto text-[11px] text-[var(--fmm-ink-muted)]"
                >
                  {#each result.skippedItems as entry, idx (`${idx}-${entry.url}`)}
                    <li class="flex flex-col">
                      <span class="truncate text-[var(--fmm-ink)]">
                        {entry.url || '(missing URL)'}
                      </span>
                      <span>{entry.reason}</span>
                    </li>
                  {/each}
                </ul>
                {#if result.skipped > result.skippedItems.length}
                  <p class="mt-1 text-[11px] text-[var(--fmm-ink-muted)]">
                    And {result.skipped - result.skippedItems.length} more skipped
                    entries.
                  </p>
                {/if}
              </div>
            {/if}
          </div>
        {/if}

        <div class="mt-1 flex items-center justify-end gap-2">
          <button
            type="button"
            data-saved-import-close
            class="btn preset-tonal h-9 px-3.5 text-xs"
            aria-disabled={importing ? 'true' : undefined}
            onclick={handleCloseClick}
            onkeydown={(event) => guardAriaDisabledKeydown(event, importing)}
          >
            {result ? 'Done' : 'Cancel'}
          </button>
          <button
            type="submit"
            data-saved-import-submit
            class="btn preset-filled-primary-500 h-9 px-3.5 text-xs font-medium disabled:opacity-50"
            disabled={submitDisabled}
          >
            {importing ? 'Importing…' : 'Import links'}
          </button>
        </div>
      </form>
    </div>
  </div>
{/if}
