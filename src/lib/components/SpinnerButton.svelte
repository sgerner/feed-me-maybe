<script lang="ts">
  import type { Snippet } from 'svelte';
  import type { HTMLButtonAttributes } from 'svelte/elements';
  import { guardAriaDisabled } from '#lib/utils/focus.ts';

  type Props = Omit<HTMLButtonAttributes, 'children' | 'class'> & {
    busy?: boolean;
    ariaDisabled?: boolean;
    buttonEl?: HTMLButtonElement | null;
    label?: string;
    busyLabel?: string;
    class?: string;
    children?: Snippet;
  };

  let {
    type = 'button',
    busy = false,
    disabled = false,
    ariaDisabled = false,
    buttonEl = $bindable(null),
    label = '',
    busyLabel,
    class: className = '',
    onclick,
    children,
    ...restProps
  }: Props = $props();

  const isAriaDisabled = $derived(!disabled && (busy || Boolean(ariaDisabled)));
</script>

<button
  bind:this={buttonEl}
  {type}
  class="btn preset-filled-primary-500 inline-flex min-h-11 items-center justify-center gap-2{className
    ? ` ${className}`
    : ''}"
  disabled={Boolean(disabled)}
  aria-disabled={isAriaDisabled ? 'true' : undefined}
  aria-busy={busy ? 'true' : undefined}
  onclick={(event) => {
    if (guardAriaDisabled(event, busy)) return;
    onclick?.(event);
  }}
  {...restProps}
>
  {#if busy}
    <svg
      class="animate-spin"
      xmlns="http://www.w3.org/2000/svg"
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      aria-hidden="true"><path d="M21 12a9 9 0 1 1-6.219-8.56" /></svg
    >
    {busyLabel ?? label}
  {:else if children}
    {@render children()}
  {:else}
    {label}
  {/if}
</button>
