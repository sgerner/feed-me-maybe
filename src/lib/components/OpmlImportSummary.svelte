<script lang="ts">
  import type { OpmlImportResult } from '#lib/feeds.ts';

  type Props = {
    result: OpmlImportResult | null;
    errorMessage?: string;
    errorsOpen?: boolean;
    detailsEl?: HTMLDetailsElement | null;
    onDismiss?: (trigger?: HTMLElement | null) => void;
    class?: string;
  };

  let {
    result,
    errorMessage = '',
    errorsOpen = $bindable(false),
    detailsEl = $bindable(null),
    onDismiss,
    class: className = 'mt-4',
  }: Props = $props();

  const failedCount = $derived(result ? result.errors.length : 0);
  const warningCount = $derived(result?.warnings?.length ?? 0);
  const changedCount = $derived(result ? result.added + result.updated : 0);
  const isAlert = $derived(Boolean(errorMessage) || failedCount > 0);
</script>

{#if errorMessage}
  <div
    class="rounded-lg border border-error-500/30 bg-error-500/10 p-3 text-left text-xs text-error-200 {className}"
    role="alert"
  >
    <div class="flex items-start justify-between gap-3">
      <p class="leading-5">{errorMessage}</p>
      {#if onDismiss}
        <button
          type="button"
          class="btn preset-tonal min-h-6 min-w-6 shrink-0 px-2 py-1 text-xs"
          onclick={(event) => onDismiss(event.currentTarget)}
        >
          Dismiss
        </button>
      {/if}
    </div>
  </div>
{:else if result}
  <div
    class="rounded-lg border p-3.5 text-left text-xs {failedCount > 0 &&
    changedCount === 0
      ? 'border-error-500/30 bg-error-500/10 text-surface-100'
      : failedCount > 0 || warningCount > 0
        ? 'border-warning-500/30 bg-warning-500/10 text-surface-100'
        : 'border-white/10 bg-white/5 text-surface-100'} {className}"
    role={isAlert ? 'alert' : 'status'}
  >
    <div class="flex flex-wrap items-center justify-between gap-2">
      <p class="font-semibold text-surface-50">
        {#if failedCount > 0 && changedCount > 0}
          OPML import partially completed
        {:else if failedCount > 0}
          OPML import could not add subscriptions
        {:else if changedCount > 0}
          OPML import summary
        {:else}
          All OPML subscriptions already up to date
        {/if}
      </p>
      {#if onDismiss}
        <button
          type="button"
          class="btn preset-tonal min-h-6 min-w-6 shrink-0 px-2 py-1 text-xs"
          onclick={(event) => onDismiss(event.currentTarget)}
        >
          Dismiss
        </button>
      {/if}
    </div>

    <p class="mt-1.5 text-surface-200">
      <span>{result.added} added</span>
      <span aria-hidden="true"> · </span>
      <span>{result.updated} updated</span>
      <span aria-hidden="true"> · </span>
      <span>{result.unchanged} unchanged</span>
      <span aria-hidden="true"> · </span>
      <span class={failedCount > 0 ? 'font-semibold text-error-300' : ''}>
        {failedCount} failed
      </span>
    </p>

    {#if warningCount > 0 && result.warnings}
      <ul class="mt-2 list-disc space-y-1 pl-5 text-warning-200">
        {#each result.warnings as warn, idx (`${idx}:${warn}`)}
          <li class="break-words leading-5">{warn}</li>
        {/each}
      </ul>
    {/if}

    {#if failedCount > 0}
      <details
        bind:this={detailsEl}
        bind:open={errorsOpen}
        class="mt-3 rounded border border-white/10 bg-black/20 p-2.5"
      >
        <summary
          class="flex min-h-6 cursor-pointer items-center justify-between gap-2 font-medium text-surface-100"
        >
          <span>
            {failedCount} failed {failedCount === 1
              ? 'subscription'
              : 'subscriptions'} — view error details
          </span>
        </summary>
        <ul class="mt-2 list-disc space-y-1.5 pl-5 text-surface-200">
          {#each result.errors as err, idx (`${idx}:${err}`)}
            <li class="break-words leading-5">{err}</li>
          {/each}
        </ul>
      </details>
    {/if}
  </div>
{/if}
