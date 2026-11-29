<script lang="ts">
  import type { Snippet } from 'svelte';
  import type { HTMLButtonAttributes } from 'svelte/elements';

  type Props = Omit<HTMLButtonAttributes, 'children' | 'class'> & {
    busy?: boolean;
    label?: string;
    busyLabel?: string;
    class?: string;
    children?: Snippet;
  };

  let {
    type = 'button',
    busy = false,
    disabled = false,
    label = '',
    busyLabel,
    class: className = '',
    children,
    ...restProps
  }: Props = $props();
</script>

<button
  {type}
  class="btn preset-filled-primary-500 inline-flex min-h-11 items-center justify-center gap-2{className
    ? ` ${className}`
    : ''}"
  disabled={busy || Boolean(disabled)}
  aria-busy={busy ? 'true' : undefined}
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
