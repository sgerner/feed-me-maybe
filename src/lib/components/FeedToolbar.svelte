<script lang="ts">
  import type { Snippet } from 'svelte';

  let {
    children,
    actions,
    filters,
    class: className = '',
  }: {
    children: Snippet;
    actions?: Snippet;
    filters?: Snippet;
    class?: string;
  } = $props();
</script>

<div class={`mb-3 flex flex-col gap-2.5 md:mb-5 ${className}`.trim()}>
  <div class="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
    <div class="flex min-w-0 flex-wrap items-center gap-2">
      {@render children()}
    </div>
    {#if actions}
      <div class="flex flex-wrap items-center gap-2 empty:hidden">
        {@render actions()}
      </div>
    {/if}
  </div>
  {#if filters}
    {@render filters()}
  {/if}
</div>
