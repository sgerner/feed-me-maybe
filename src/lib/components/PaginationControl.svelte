<script lang="ts">
  import {
    guardAriaDisabledClick,
    guardAriaDisabledKeydown,
  } from '#lib/utils/focus.ts';

  let {
    label = 'Load more',
    busyLabel = 'Loading…',
    busyAnnouncement = 'Loading more items.',
    busy = false,
    disabled = false,
    error = '',
    summary = '',
    buttonEl = $bindable<HTMLButtonElement | null>(null),
    onActivate,
  }: {
    label?: string;
    busyLabel?: string;
    busyAnnouncement?: string;
    busy?: boolean;
    disabled?: boolean;
    error?: string;
    summary?: string;
    buttonEl?: HTMLButtonElement | null;
    onActivate: (button: HTMLButtonElement) => void | Promise<void>;
  } = $props();

  const isInactive = $derived(busy || disabled);

  function handleClick(
    event: MouseEvent & { currentTarget: HTMLButtonElement },
  ) {
    if (guardAriaDisabledClick(event, isInactive)) {
      return;
    }
    void onActivate(event.currentTarget);
  }

  function handleKeydown(
    event: KeyboardEvent & { currentTarget: HTMLButtonElement },
  ) {
    guardAriaDisabledKeydown(event, isInactive);
  }
</script>

<div class="flex flex-col items-center gap-3 py-8">
  {#if summary}
    <p class="text-center text-xs text-[var(--fmm-ink-muted)]">
      {summary}
    </p>
  {/if}
  {#if error}
    <p
      class="text-center text-sm"
      style="color: var(--fmm-error-fg);"
      role="alert"
    >
      {error}
    </p>
  {/if}
  <button
    bind:this={buttonEl}
    type="button"
    class="btn preset-tonal {isInactive ? 'cursor-not-allowed' : ''}"
    aria-disabled={isInactive}
    aria-busy={busy}
    onclick={handleClick}
    onkeydown={handleKeydown}
  >
    <span class={isInactive ? 'opacity-65' : undefined}>
      {busy ? busyLabel : label}
    </span>
  </button>
  <span class="sr-only" role="status" aria-live="polite" aria-atomic="true">
    {busy ? busyAnnouncement : ''}
  </span>
</div>
