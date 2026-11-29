<script lang="ts">
  import type { Snippet } from 'svelte';

  let {
    label,
    announce = true,
    class: className = '',
    contentClass = '',
    children,
  }: {
    label: string;
    announce?: boolean;
    class?: string;
    contentClass?: string;
    children?: Snippet;
  } = $props();
</script>

<div
  role="status"
  aria-live={announce ? 'polite' : 'off'}
  aria-busy="true"
  class={className || undefined}
>
  <span class="sr-only">{label}</span>
  {#if children}
    <div class={contentClass || undefined} aria-hidden="true">
      {@render children()}
    </div>
  {/if}
</div>
